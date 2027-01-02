import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  ModelRefusalError,
  Runner,
  setTracingDisabled,
  withTrace,
} from '@openai/agents-core';
import { z } from 'zod';
import OpenAI from 'openai';
import * as AgentsCore from '@openai/agents-core';
import { OpenAIChatCompletionsModel } from '../src/openaiChatCompletionsModel';
import { CHAT_COMPLETIONS_EMPTY_TRUNCATION_ERROR } from '../src/openaiChatCompletionsTruncation';
import { OpenAIProvider } from '../src/openaiProvider';
import { HEADERS } from '../src/defaults';

type ChunkDelta = {
  role?: 'assistant';
  content?: string;
  refusal?: string;
  reasoning?: string;
  tool_calls?: Array<{
    index: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
};

function makeChunk(delta: ChunkDelta, usage?: any) {
  return {
    id: 'res-stream',
    created: 0,
    model: 'gpt-stream',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: null }],
    usage,
  } as any;
}

describe('regional Chat Completions handoffs', () => {
  it.each([
    ['https://JP.api.openai.com:443/v1/', undefined, 'none'],
    ['https://eu.api.openai.com/v1', 'low', 'low'],
    ['https://eu.api.openai.com.example.test/v1', undefined, undefined],
  ] as const)(
    'serializes default-model effort on %s',
    async (baseURL, effort, expected) => {
      vi.stubEnv('OPENAI_DEFAULT_MODEL', undefined);
      // Intercept the serialized request after the provider selects the default model.
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        Response.json({
          id: 'r',
          choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
        }),
      );
      vi.stubGlobal('fetch', fetch);
      try {
        const runner = new Runner({
          modelProvider: new OpenAIProvider({
            apiKey: 'test',
            baseURL,
            useResponses: false,
          }),
          tracingDisabled: true,
        });
        await runner.run(
          new Agent({
            name: 'Assistant',
            handoffs: [new Agent({ name: 'Other' })],
            modelSettings: effort && { reasoning: { effort } },
          }),
          'hello',
        );
        const [url, init] = fetch.mock.calls[0];
        expect(String(url)).toBe(
          new URL(baseURL).origin + '/v1/chat/completions',
        );
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe('gpt-6-luna');
        expect(body.tools).toMatchObject([
          { type: 'function', function: { name: 'transfer_to_Other' } },
        ]);
        expect(body.reasoning_effort).toBe(expected);
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    },
  );
});

describe('OpenAIChatCompletionsModel streaming scenarios', () => {
  beforeEach(() => {
    setTracingDisabled(true);
  });

  const officialBaseURL = 'https://api.openai.com/v1';
  const streamedRequest: AgentsCore.ModelRequest = {
    input: 'hello',
    modelSettings: {},
    tools: [],
    handoffs: [],
    outputType: 'text',
    tracing: false,
  };
  const toolDelta = {
    tool_calls: [
      { index: 0, id: 'call-1', function: { name: 'lookup', arguments: '{}' } },
    ],
  };

  // Supply provider chunks directly to control EOF independently of the finish reason.
  function streamedModel(chunks: Iterable<ReturnType<typeof makeChunk>>) {
    const create = vi.fn().mockResolvedValue(chunks);
    return new OpenAIChatCompletionsModel(
      { baseURL: officialBaseURL, chat: { completions: { create } } } as any,
      'gpt-stream',
    );
  }

  it.each([
    { delta: { content: 'finished' }, reason: 'stop', outputType: 'message' },
    { delta: toolDelta, reason: 'tool_calls', outputType: 'function_call' },
  ])(
    'finishes an official stream with $reason and trailing usage',
    async ({ delta, reason, outputType }) => {
      const terminal = makeChunk({});
      terminal.choices[0].finish_reason = reason;
      const model = streamedModel([
        makeChunk(delta),
        terminal,
        {
          ...makeChunk(
            {},
            { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          ),
          choices: [],
        },
      ]);
      const events = [];
      for await (const event of model.getStreamedResponse(streamedRequest)) {
        events.push(event);
      }
      expect(events.at(-1)).toMatchObject({
        type: 'response_done',
        response: { output: [{ type: outputType }], usage: { totalTokens: 3 } },
      });
    },
  );

  it.each([
    { stopAt: 'response_done', tracing: true, expectOutput: true },
    {
      stopAt: 'response_done',
      tracing: 'enabled_without_data',
      expectOutput: false,
    },
    { stopAt: 'output_text_delta', tracing: true, expectOutput: false },
  ] as const)(
    'records generation output on close at $stopAt with tracing=$tracing',
    async ({ stopAt, tracing, expectOutput }) => {
      const usage = {
        prompt_tokens: 7,
        completion_tokens: 5,
        total_tokens: 12,
      };
      // Only the initial role chunk identifies the model behind the requested alias.
      const terminal = makeChunk({});
      terminal.model = '';
      terminal.choices[0].finish_reason = 'stop';
      const model = streamedModel([
        { ...makeChunk({ role: 'assistant' }), model: 'served-model' },
        { ...makeChunk({ content: 'Hello' }), model: '' },
        terminal,
        { ...makeChunk({}, usage), choices: [], model: '' },
      ]);
      const generations: AgentsCore.GenerationSpanData[] = [];
      const processor: AgentsCore.TracingProcessor = {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {},
        async onSpanEnd(span) {
          if (span.spanData.type === 'generation') {
            generations.push(span.spanData);
          }
        },
        async forceFlush() {},
        async shutdown() {},
      };
      AgentsCore.addTraceProcessor(processor);
      setTracingDisabled(false);
      try {
        await withTrace('stream-close', async () => {
          for await (const event of model.getStreamedResponse({
            ...streamedRequest,
            tracing,
          })) {
            if (event.type === 'model') {
              event.event.model = 'edited-by-consumer';
            }
            if (event.type === stopAt) return;
          }
          throw new Error(`Missing ${stopAt}`);
        });
      } finally {
        setTracingDisabled(true);
        AgentsCore.removeTraceProcessor(processor);
      }
      expect(generations).toHaveLength(1);
      expect(generations[0].model).toBe('gpt-stream');
      if (expectOutput) {
        expect(generations[0].output).toMatchObject([
          {
            model: 'served-model',
            choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
            usage,
          },
        ]);
      } else {
        expect(generations[0].output).toBeUndefined();
      }
    },
  );

  it('exposes partial text but rejects an official stream without a received finish reason', async () => {
    const model = streamedModel([makeChunk({ content: 'partial' })]);
    const kinds: string[] = [];
    const consume = async () => {
      for await (const event of model.getStreamedResponse(streamedRequest)) {
        kinds.push(event.type);
        if (event.type === 'model') {
          event.event.choices[0].finish_reason = 'stop';
        }
      }
    };
    await expect(consume()).rejects.toThrow('finish_reason for choice 0');
    expect(kinds).toEqual(['response_started', 'model', 'output_text_delta']);
  });

  it.each([
    { label: 'empty', chunks: [], totalTokens: 0 },
    {
      label: 'buffered tool',
      chunks: [
        makeChunk(toolDelta, {
          prompt_tokens: 2,
          completion_tokens: 1,
          total_tokens: 3,
        }),
      ],
      totalTokens: 3,
    },
  ])(
    'accounts for an unfinished $label stream without dispatching tools',
    async ({ chunks, totalTokens }) => {
      const execute = vi.fn(async () => 'unexpected');
      const agent = new Agent({
        name: 'Incomplete stream',
        model: streamedModel(chunks),
        tools: [
          AgentsCore.tool({
            name: 'lookup',
            description: 'Look up a record.',
            parameters: z.object({}),
            execute,
          }),
        ],
      });
      const result = await new Runner().run(agent, 'hello', { stream: true });
      await expect(result.completed).rejects.toMatchObject({
        name: 'ModelBehaviorError',
        message: expect.stringContaining('finish_reason for choice 0'),
      });
      expect(result.state.usage).toMatchObject({ requests: 1, totalTokens });
      expect(execute).not.toHaveBeenCalled();
    },
  );

  // A synthetic fetch response needs an explicit URL to model the final HTTP destination.
  function interruptedResponse(url: string, delta: ChunkDelta) {
    const chunk = makeChunk(delta, {
      prompt_tokens: 2,
      completion_tokens: 1,
      total_tokens: 3,
    });
    const response = new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
    return Object.defineProperty(response, 'url', { value: url });
  }

  it('rejects an unfinished regional tool call even if the client changes before headers arrive', async () => {
    const execute = vi.fn(async () => 'unexpected');
    const requests: unknown[] = [];
    const client = new OpenAI({
      apiKey: 'test',
      baseURL: 'https://eu.api.openai.com/v1',
      fetch: async (url, init) => {
        requests.push({
          url: String(url),
          body: JSON.parse(String(init?.body)),
        });
        client.baseURL = 'https://example.test/v1';
        return interruptedResponse(String(url), toolDelta);
      },
    });
    const agent = new Agent({
      name: 'Regional stream',
      modelSettings: { maxTokens: 128 },
      model: new OpenAIChatCompletionsModel(client, 'gpt-6-luna'),
      tools: [
        AgentsCore.tool({
          name: 'lookup',
          description: 'Look up a record.',
          parameters: z.object({}),
          execute,
        }),
      ],
    });
    const result = await new Runner().run(agent, 'hello', { stream: true });
    await expect(result.completed).rejects.toMatchObject({
      name: 'ModelBehaviorError',
      message: expect.stringContaining('finish_reason for choice 0'),
      unsafeToReplay: true,
    });
    expect(requests).toMatchObject([
      {
        url: 'https://eu.api.openai.com/v1/chat/completions',
        body: { max_tokens: 128, stream_options: { include_usage: true } },
      },
    ]);
    expect(requests[0]).toHaveProperty('body.reasoning_effort', 'none');
    expect(requests[0]).not.toHaveProperty('body.store');
    expect(result.state.usage).toMatchObject({ requests: 1, totalTokens: 3 });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['https://ca.api.openai.com', true],
    ['https://eu.api.openai.com.example.test', false],
    ['https://eu.api.openai.com:8443', false],
    ['http://eu.api.openai.com', false],
    ['https://unknown.api.openai.com', false],
    ['', false],
  ] as const)(
    'uses the final response URL for regional EOF checks (%s)',
    async (origin, strict) => {
      const client = new OpenAI({
        apiKey: 'test',
        baseURL: 'https://jp.api.openai.com/v1',
        fetch: async () =>
          interruptedResponse(origin && origin + '/v1/chat/completions', {
            content: 'partial',
          }),
      });
      const model = new OpenAIChatCompletionsModel(client, 'gpt-stream');
      const consume = async () => {
        for await (const event of model.getStreamedResponse(streamedRequest)) {
          if (event.type === 'response_done') return event.response.output;
        }
      };
      if (strict) {
        await expect(consume()).rejects.toThrow('finish_reason for choice 0');
      } else {
        await expect(consume()).resolves.toMatchObject([{ type: 'message' }]);
      }
    },
  );

  it('preserves compatible EOF after a regional request retries on a different host', async () => {
    const regional = 'https://eu.api.openai.com/v1';
    const compatible = 'https://example.test/v1';
    const requests: string[] = [];
    const client = new OpenAI({
      apiKey: 'test',
      baseURL: regional,
      maxRetries: 1,
      fetch: async (url) => {
        requests.push(String(url));
        if (requests.length === 1) {
          client.baseURL = compatible;
          return new Response(null, {
            status: 429,
            headers: { 'retry-after-ms': '1' },
          });
        }
        client.baseURL = regional;
        return interruptedResponse(String(url), { content: 'done' });
      },
    });
    const model = new OpenAIChatCompletionsModel(client, 'gpt-stream');
    const result = await new Runner().run(
      new Agent({ name: 'Retry', model }),
      'hello',
      { stream: true },
    );
    await result.completed;
    expect(requests).toEqual([
      `${regional}/chat/completions`,
      `${compatible}/chat/completions`,
    ]);
    expect(result.finalOutput).toBe('done');
  });

  it('preserves runner cancellation when the provider stream ends quietly', async () => {
    const controller = new AbortController();
    const model = streamedModel(
      (function* () {
        yield makeChunk({ content: 'partial' });
        controller.abort('stop');
      })(),
    );
    const agent = new Agent({ name: 'Cancelled stream', model });
    const result = await new Runner().run(agent, 'hello', {
      stream: true,
      signal: controller.signal,
    });
    await expect(result.completed).resolves.toBeUndefined();
    expect(result.cancelled).toBe(true);
  });

  it('streams mixed deltas into a combined response with usage', async () => {
    const stream = {
      async *[Symbol.asyncIterator]() {
        yield makeChunk({ content: 'Hello ', reasoning: 'Step 1' });
        yield makeChunk({ refusal: 'No thanks' });
        yield makeChunk({
          content: 'world',
          tool_calls: [
            {
              index: 0,
              id: 'call-1',
              function: { name: 'lookup', arguments: '{"zip":' },
            },
          ],
        });
        yield makeChunk(
          {
            reasoning: ' continued',
            tool_calls: [{ index: 0, function: { arguments: '"94107"}' } }],
          },
          {
            prompt_tokens: 9,
            completion_tokens: 13,
            total_tokens: 22,
            prompt_tokens_details: { cached_tokens: 4 },
            completion_tokens_details: { reasoning_tokens: 6 },
          },
        );
      },
    };

    const create = vi.fn().mockResolvedValue(stream);
    const client = {
      chat: { completions: { create } },
      baseURL: 'https://example',
    };

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-stream');
    const events: any[] = [];

    const request: any = {
      input: 'hi there',
      modelSettings: {
        reasoning: { effort: 'medium' },
        text: { verbosity: 'high' },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const event of model.getStreamedResponse(request)) {
      events.push(event);
    }

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-stream',
        stream: true,
        messages: [
          {
            role: 'user',
            content: 'hi there',
          },
        ],
        reasoning_effort: 'medium',
        verbosity: 'high',
      }),
      { headers: HEADERS, signal: undefined },
    );

    const finalEvent = events.find((ev) => ev.type === 'response_done');
    expect(finalEvent).toBeDefined();
    expect(finalEvent.response.output).toEqual([
      {
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: 'Step 1 continued' }],
      },
      {
        id: 'res-stream',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'Hello world',
            providerData: { annotations: [] },
          },
          { type: 'refusal', refusal: 'No thanks' },
        ],
      },
      {
        id: 'res-stream',
        type: 'function_call',
        name: 'lookup',
        callId: 'call-1',
        arguments: '{"zip":"94107"}',
      },
    ]);
    expect(finalEvent.response.usage).toEqual({
      inputTokens: 9,
      outputTokens: 13,
      totalTokens: 22,
      inputTokensDetails: { cached_tokens: 4 },
      outputTokensDetails: { reasoning_tokens: 6 },
    });
  });

  it.each([false, true])(
    'keeps standalone reasoning separate from later calls and answers (stream=%s)',
    async (stream) => {
      const calls = ['a', 'b'].map((id) => ({
        id,
        type: 'function',
        function: { name: 'lookup', arguments: '{}' },
      }));
      const replies = [
        { content: null, reasoning: 'before calls' },
        { content: null, tool_calls: calls },
        { content: null, reasoning: 'before answer' },
        { content: 'done' },
        { content: 'next' },
      ];
      // Capture the serialized request after the runner flattens each response.
      const requests: OpenAI.Chat.ChatCompletionMessageParam[][] = [];
      const client = new OpenAI({
        apiKey: 'test',
        baseURL: 'https://example.test/v1',
        fetch: async (_, init) => {
          const reply = replies[requests.length];
          const body = JSON.parse(String(init?.body));
          requests.push(body.messages);
          const id = 'response-' + requests.length;
          const finish_reason = reply.tool_calls
            ? 'tool_calls'
            : reply.reasoning
              ? 'length'
              : 'stop';
          const message = { role: 'assistant', ...reply };
          if (!body.stream) {
            return Response.json({
              id,
              choices: [{ index: 0, message, finish_reason }],
            });
          }
          const delta = {
            ...message,
            tool_calls: reply.tool_calls?.map((call, index) => ({
              ...call,
              index,
            })),
          };
          const chunk = { id, choices: [{ index: 0, delta, finish_reason }] };
          return new Response(
            `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
            {
              headers: { 'content-type': 'text/event-stream' },
            },
          );
        },
      });
      const agent = new Agent({
        name: 'Lookup',
        model: new OpenAIChatCompletionsModel(client, 'compatible'),
        tools: [
          AgentsCore.tool({
            name: 'lookup',
            description: 'Look up a record.',
            parameters: z.object({}),
            execute: async () => 'found',
          }),
        ],
      });
      const runner = new Runner();
      const session = new AgentsCore.MemorySession();
      const result = stream
        ? await runner.run(agent, 'start', { stream: true, session })
        : await runner.run(agent, 'start');
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      if (stream) {
        await runner.run(agent, 'continue', { session });
      } else {
        await runner.run(agent, [
          ...result.history,
          AgentsCore.user('continue'),
        ]);
      }

      const toolTurn = [
        { role: 'assistant', content: null, reasoning: 'before calls' },
        { role: 'assistant', content: null, tool_calls: calls },
        ...calls.map(({ id }) => ({
          role: 'tool',
          tool_call_id: id,
          content: 'found',
        })),
      ];
      expect(requests[2].slice(1)).toEqual(toolTurn);
      const replay = requests[4].slice(1, -1);
      expect(replay.slice(0, -1)).toEqual([
        ...toolTurn,
        { role: 'assistant', content: null, reasoning: 'before answer' },
      ]);
      expect(replay.at(-1)).toMatchObject({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
      });
      expect(replay.at(-1)).not.toHaveProperty('reasoning');
    },
  );

  it.each([false, true])(
    'handles a filtered choice without a message or delta in one request (stream=%s)',
    async (stream) => {
      // Exercise the actual client parser with a compatible endpoint's wire format.
      const choices = [{ index: 0, finish_reason: 'content_filter: OTHER' }];
      const usage = {
        prompt_tokens: 14,
        completion_tokens: 0,
        total_tokens: 14,
      };
      const fetch = vi.fn(async () => {
        const headers = { 'x-request-id': 'req-filter' };
        if (!stream) return Response.json({ choices, usage }, { headers });
        return new Response(
          [{ choices }, { choices: [], usage }]
            .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
            .join('') + 'data: [DONE]\n\n',
          { headers: { ...headers, 'content-type': 'text/event-stream' } },
        );
      });
      const client = new OpenAI({
        apiKey: 'test',
        baseURL: 'https://example.test/v1',
        fetch,
      });
      const model = new OpenAIChatCompletionsModel(client, 'gemini', {
        recognizeExtendedContentFilter: true,
      });
      const agent = new Agent({ name: 'Filtered', model });
      const modelRefusal = vi.fn(() => ({ finalOutput: 'fallback' }));
      const options = { maxTurns: 2, errorHandlers: { modelRefusal } };
      const runner = new Runner();
      const result = stream
        ? await runner.run(agent, 'hello', { ...options, stream: true })
        : await runner.run(agent, 'hello', options);
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('fallback');
      expect(modelRefusal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          error: expect.objectContaining({
            refusal:
              "Response withheld by the provider's content filter (OTHER).",
          }),
        }),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(result.rawResponses).toMatchObject([
        {
          requestId: 'req-filter',
          usage: { requests: 1, inputTokens: 14 },
        },
      ]);
    },
  );

  it.each([
    [undefined, 'content_filter: OTHER'],
    [false, 'content_filter: OTHER'],
    [true, 'content_filtered'],
  ] as const)(
    'leaves unrecognized finishes alone (opt-in=%s, reason=%s)',
    async (enabled, finish_reason) => {
      const choice = {
        index: 0,
        finish_reason,
        message: { content: null },
        delta: {},
      };
      const completion = { choices: [choice] };
      const create = vi
        .fn()
        .mockResolvedValueOnce(completion)
        .mockResolvedValueOnce([completion]);
      const model = new OpenAIChatCompletionsModel(
        { chat: { completions: { create } } } as any,
        'example',
        enabled === undefined
          ? {}
          : { recognizeExtendedContentFilter: enabled },
      );
      const result = await withTrace('unrecognized', () =>
        model.getResponse(streamedRequest),
      );
      expect(result.output).toEqual([]);
      expect(result.providerData).toBe(completion);
      const events = [];
      for await (const event of model.getStreamedResponse(streamedRequest)) {
        events.push(event);
      }
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'model', event: completion }),
      );
      expect(events.at(-1)).toMatchObject({
        type: 'response_done',
        response: { output: [] },
      });
    },
  );

  it.each([
    [
      'content_filter',
      undefined,
      "Response withheld by the provider's content filter.",
    ],
    [
      'content_filter:SAFETY',
      { content: '' },
      "Response withheld by the provider's content filter (SAFETY).",
    ],
    [
      'content_filter: OTHER',
      { content: '', refusal: 'provider refusal' },
      'provider refusal',
    ],
  ] as const)(
    'raises the original or safe refusal for %s',
    async (finish_reason, message, refusal) => {
      const create = vi
        .fn()
        .mockResolvedValue({ choices: [{ index: 0, finish_reason, message }] });
      const model = new OpenAIChatCompletionsModel(
        { chat: { completions: { create } } } as any,
        'example',
        { recognizeExtendedContentFilter: true },
      );
      const agent = new Agent({ name: 'Filtered', model });
      await expect(new Runner().run(agent, 'hello')).rejects.toMatchObject({
        name: 'ModelRefusalError',
        refusal,
      });
      expect(create).toHaveBeenCalledTimes(1);
    },
  );

  it('surfaces an empty content-filter terminal to the runner as a refusal', async () => {
    const create = vi.fn().mockImplementation(async () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'filtered-response',
          created: 0,
          model: 'gpt-stream',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }],
        } as any;
      },
    }));
    const client = {
      chat: { completions: { create } },
      baseURL: 'https://example',
    };
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-stream');
    const agent = new Agent({ name: 'Filtered agent', model });

    const result = await new Runner().run(agent, 'hello', {
      stream: true,
      maxTurns: 2,
    });
    const consume = async () => {
      for await (const _event of result) {
        // Consume the stream.
      }
    };

    const error = await consume().then(
      () => undefined,
      (caught) => caught,
    );
    expect(error).toBeInstanceOf(ModelRefusalError);
    expect(error).toMatchObject({
      refusal: "Response withheld by the provider's content filter.",
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('derives a missing streamed total without changing raw usage', async () => {
    const usage = { prompt_tokens: 11, completion_tokens: 7 };
    const terminal = makeChunk({ content: 'done' }, usage);
    terminal.choices[0].finish_reason = 'stop';
    const agent = new Agent({
      name: 'Usage',
      model: streamedModel([terminal]),
      modelSettings: { preserveRawUsage: true },
    });

    const result = await new Runner().run(agent, 'hello', { stream: true });
    await result.completed;

    expect(result.rawResponses[0].rawUsage).toEqual({
      prompt_tokens: 11,
      completion_tokens: 7,
    });
    expect(result.runContext.usage).toMatchObject({
      requests: 1,
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      requestUsageEntries: [{ totalTokens: 18 }],
    });
  });

  it('preserves usage reported on a non-final chunk when the terminal chunk has no usage', async () => {
    // Some OpenAI-compatible providers or gateways may emit a later chunk
    // without usage after reporting usage: usage arrives on a non-final
    // chunk and the terminal chunk carries no usage of its own.
    const stream = {
      async *[Symbol.asyncIterator]() {
        yield makeChunk({ content: 'Hello' });
        yield makeChunk(
          { content: ' world' },
          {
            prompt_tokens: 17,
            completion_tokens: 4,
            total_tokens: 21,
          },
        );
        // Terminal chunk: finish_reason is set but there is no usage field.
        yield {
          id: 'res-stream',
          created: 0,
          model: 'gpt-stream',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        } as any;
      },
    };

    const create = vi.fn().mockResolvedValue(stream);
    const client = {
      chat: { completions: { create } },
      baseURL: 'https://openai-compatible.example/v1',
    };

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-stream');
    const events: any[] = [];

    const request: any = {
      input: 'hi there',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const event of model.getStreamedResponse(request)) {
      events.push(event);
    }

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: true,
        stream_options: { include_usage: true },
      }),
      { headers: HEADERS, signal: undefined },
    );

    const finalEvent = events.find((ev) => ev.type === 'response_done');
    expect(finalEvent).toBeDefined();
    // The usage reported mid-stream must survive the terminal usage-less
    // chunk instead of being reset to zero.
    expect(finalEvent.response.usage).toEqual({
      inputTokens: 17,
      outputTokens: 4,
      totalTokens: 21,
      inputTokensDetails: { cached_tokens: 0 },
      outputTokensDetails: { reasoning_tokens: 0 },
    });
  });

  it('stores a chat-completion shaped choice in generation spans for streaming traces', async () => {
    setTracingDisabled(false);
    const createGenerationSpanSpy = vi.spyOn(
      AgentsCore,
      'createGenerationSpan',
    );

    try {
      const stream = {
        async *[Symbol.asyncIterator]() {
          yield makeChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call-weather',
                function: { name: 'weather', arguments: '{"city":' },
              },
              {
                index: 1,
                id: 'call-timezone',
                function: { name: 'timezone', arguments: '{"city":"Tokyo"}' },
              },
            ],
          });
          yield {
            ...makeChunk(
              {
                tool_calls: [{ index: 0, function: { arguments: '"Tokyo"}' } }],
              },
              {
                prompt_tokens: 3,
                completion_tokens: 6,
                total_tokens: 9,
              },
            ),
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: '"Tokyo"}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          } as any;
        },
      };

      const create = vi.fn().mockResolvedValue(stream);
      const client = {
        chat: { completions: { create } },
        baseURL: 'https://example',
      };

      const model = new OpenAIChatCompletionsModel(client as any, 'gpt-stream');
      const request: any = {
        input: 'find weather in Tokyo',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: true,
        signal: undefined,
      };

      await withTrace('stream-trace', async () => {
        for await (const _event of model.getStreamedResponse(request)) {
          // Drain.
        }
      });

      const generationSpan = createGenerationSpanSpy.mock.results
        .map((result) => result.value as { spanData?: Record<string, any> })
        .find((span) => span?.spanData?.type === 'generation');
      expect(generationSpan).toBeDefined();
      if (!generationSpan?.spanData) {
        throw new Error('Expected generation span data to exist');
      }

      const tracedOutput = generationSpan.spanData.output?.[0];
      expect(tracedOutput.choices).toEqual([
        {
          index: 0,
          finish_reason: 'tool_calls',
          logprobs: null,
          message: {
            role: 'assistant',
            content: null,
            refusal: null,
            tool_calls: [
              {
                id: 'call-weather',
                type: 'function',
                function: {
                  name: 'weather',
                  arguments: '{"city":"Tokyo"}',
                },
              },
              {
                id: 'call-timezone',
                type: 'function',
                function: {
                  name: 'timezone',
                  arguments: '{"city":"Tokyo"}',
                },
              },
            ],
          },
        },
      ]);
      expect(tracedOutput.usage).toMatchObject({
        prompt_tokens: 3,
        completion_tokens: 6,
        total_tokens: 9,
      });
    } finally {
      createGenerationSpanSpy.mockRestore();
      setTracingDisabled(true);
    }
  });

  it.each([
    { finishReason: 'length', expectedError: "finish_reason='length'" },
    { finishReason: null, expectedError: 'finish_reason for choice 0' },
  ])(
    'traces a truncated stream with finish_reason=$finishReason',
    async ({ finishReason, expectedError }) => {
      setTracingDisabled(false);
      const createGenerationSpanSpy = vi.spyOn(
        AgentsCore,
        'createGenerationSpan',
      );

      try {
        const stream = {
          async *[Symbol.asyncIterator]() {
            yield makeChunk(
              {},
              {
                prompt_tokens: 11,
                completion_tokens: 7,
                total_tokens: 18,
                prompt_tokens_details: { cached_tokens: 2 },
                completion_tokens_details: { reasoning_tokens: 6 },
              },
            );
            yield {
              ...makeChunk({}),
              choices: [
                {
                  index: 0,
                  delta: finishReason ? {} : { content: 'partial' },
                  finish_reason: finishReason,
                },
              ],
            } as any;
          },
        };

        const create = vi.fn().mockResolvedValue(stream);
        const client = {
          chat: { completions: { create } },
          baseURL: officialBaseURL,
        };
        const model = new OpenAIChatCompletionsModel(
          client as any,
          'requested-alias',
        );
        const request: any = {
          input: 'hello',
          modelSettings: {},
          tools: [],
          outputType: 'text',
          handoffs: [],
          tracing: true,
          signal: undefined,
        };

        const error = await withTrace('truncated-stream-trace', async () => {
          for await (const _event of model.getStreamedResponse(request)) {
            // Drain.
          }
        }).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(AgentsCore.ModelBehaviorError);
        expect(error).toMatchObject({
          unsafeToReplay: true,
          responseStarted: true,
        });
        const generationSpan = createGenerationSpanSpy.mock.results
          .map((result) => result.value as AgentsCore.Span<any>)
          .find((span) => span?.spanData?.type === 'generation');
        expect(generationSpan?.spanData.output?.[0]).toMatchObject({
          model: 'gpt-stream',
          choices: [],
          usage: {
            prompt_tokens: 11,
            completion_tokens: 7,
            total_tokens: 18,
          },
        });
        expect(generationSpan?.spanData.usage).toEqual({
          requests: 1,
          input_tokens: 11,
          output_tokens: 7,
          total_tokens: 18,
          input_tokens_details: { cached_tokens: 2 },
          output_tokens_details: { reasoning_tokens: 6 },
        });
        expect(generationSpan?.error).toMatchObject({
          message: 'Error streaming response',
          data: { error: expect.stringContaining(expectedError) },
        });
      } finally {
        createGenerationSpanSpy.mockRestore();
        setTracingDisabled(true);
      }
    },
  );

  it.each([
    [
      'reported',
      { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      { requests: 1, inputTokens: 11, outputTokens: 7, totalTokens: 18 },
    ],
    [
      'missing the total',
      { prompt_tokens: 11, completion_tokens: 7 },
      { requests: 1, inputTokens: 11, outputTokens: 7, totalTokens: 18 },
    ],
    [
      'explicitly zero in total',
      { prompt_tokens: 11, completion_tokens: 7, total_tokens: 0 },
      { requests: 1, inputTokens: 11, outputTokens: 7, totalTokens: 0 },
    ],
    [
      'omitted',
      undefined,
      { requests: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ],
  ])(
    'records failed usage when streamed usage is %s',
    async (_label, usage, expectedUsage) => {
      const stream = {
        async *[Symbol.asyncIterator]() {
          yield makeChunk({}, usage);
          yield {
            ...makeChunk({}),
            choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
          } as any;
        },
      };
      const create = vi.fn().mockResolvedValue(stream);
      const model = new OpenAIChatCompletionsModel(
        {
          chat: { completions: { create } },
          baseURL: 'https://example',
        } as any,
        'gpt-stream',
      );
      const agent = new Agent({ name: 'Truncated stream agent', model });
      const result = await new Runner().run(agent, 'hello', { stream: true });

      const error = await (async () => {
        try {
          for await (const _event of result) {
            // Consume the stream.
          }
        } catch (caught) {
          return caught;
        }
        return undefined;
      })();

      expect(error).toBeInstanceOf(AgentsCore.ModelBehaviorError);
      expect(result.state.usage).toMatchObject(expectedUsage);
      expect(create).toHaveBeenCalledTimes(1);
    },
  );

  it('does not classify a same-message iterator error as terminal truncation', async () => {
    setTracingDisabled(false);
    const createGenerationSpanSpy = vi.spyOn(
      AgentsCore,
      'createGenerationSpan',
    );

    try {
      const iteratorError = new AgentsCore.ModelBehaviorError(
        CHAT_COMPLETIONS_EMPTY_TRUNCATION_ERROR,
      );
      const stream = {
        async *[Symbol.asyncIterator]() {
          yield makeChunk(
            {},
            {
              prompt_tokens: 11,
              completion_tokens: 7,
              total_tokens: 18,
            },
          );
          yield {
            ...makeChunk({}),
            choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
          } as any;
          throw iteratorError;
        },
      };
      const create = vi.fn().mockResolvedValue(stream);
      const model = new OpenAIChatCompletionsModel(
        {
          chat: { completions: { create } },
          baseURL: 'https://example',
        } as any,
        'gpt-stream',
      );
      const request: any = {
        input: 'hello',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: true,
        signal: undefined,
      };

      const error = await withTrace('same-message-iterator-error', async () => {
        for await (const _event of model.getStreamedResponse(request)) {
          // Drain.
        }
      }).catch((caught: unknown) => caught);

      expect(error).toBe(iteratorError);
      expect(error).not.toHaveProperty('unsafeToReplay');
      expect(error).not.toHaveProperty('responseStarted');
      const generationSpan = createGenerationSpanSpy.mock.results
        .map((result) => result.value as AgentsCore.Span<any>)
        .find((span) => span?.spanData?.type === 'generation');
      expect(generationSpan?.spanData.output).toBeUndefined();
      expect(generationSpan?.spanData.usage).toBeUndefined();
    } finally {
      createGenerationSpanSpy.mockRestore();
      setTracingDisabled(true);
    }
  });

  it('does not synthesize terminal trace evidence for malformed streamed audio', async () => {
    setTracingDisabled(false);
    const createGenerationSpanSpy = vi.spyOn(
      AgentsCore,
      'createGenerationSpan',
    );

    try {
      const stream = {
        async *[Symbol.asyncIterator]() {
          yield {
            ...makeChunk({}),
            choices: [
              {
                index: 0,
                delta: { audio: 'not-an-object' },
                finish_reason: null,
              },
            ],
            usage: {
              prompt_tokens: 11,
              completion_tokens: 7,
              total_tokens: 18,
            },
          } as any;
        },
      };

      const create = vi.fn().mockResolvedValue(stream);
      const client = {
        chat: { completions: { create } },
        baseURL: 'https://example',
      };
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt-stream');
      const request: any = {
        input: 'hello',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: true,
        signal: undefined,
      };

      const error = await withTrace('malformed-audio-trace', async () => {
        for await (const _event of model.getStreamedResponse(request)) {
          // Drain.
        }
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(AgentsCore.ModelBehaviorError);
      expect((error as Error).message).toContain(
        'expected delta.audio to be an object',
      );
      const generationSpan = createGenerationSpanSpy.mock.results
        .map((result) => result.value as AgentsCore.Span<any>)
        .find((span) => span?.spanData?.type === 'generation');
      expect(generationSpan?.spanData.output).toBeUndefined();
      expect(generationSpan?.spanData.usage).toBeUndefined();
      expect(generationSpan?.error).toMatchObject({
        message: 'Error streaming response',
        data: {
          error: expect.stringContaining(
            'expected delta.audio to be an object',
          ),
        },
      });
    } finally {
      createGenerationSpanSpy.mockRestore();
      setTracingDisabled(true);
    }
  });

  it('populates model and model_config on generation span in streaming mode', async () => {
    setTracingDisabled(false);
    const createGenerationSpanSpy = vi.spyOn(
      AgentsCore,
      'createGenerationSpan',
    );

    try {
      const stream = {
        async *[Symbol.asyncIterator]() {
          yield makeChunk({ content: 'hi' });
        },
      };

      const create = vi.fn().mockResolvedValue(stream);
      const client = {
        chat: { completions: { create } },
        baseURL: 'https://example.com',
      };

      const model = new OpenAIChatCompletionsModel(
        client as any,
        'my-model-id',
      );
      const request: any = {
        input: 'hello',
        modelSettings: {
          temperature: 0.7,
          topP: 0.9,
        },
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: 'enabled_without_data',
        signal: undefined,
      };

      await withTrace('model-trace', async () => {
        for await (const _event of model.getStreamedResponse(request)) {
          // Drain.
        }
      });

      const generationSpan = createGenerationSpanSpy.mock.results
        .map((result) => result.value as { spanData?: Record<string, any> })
        .find((span) => span?.spanData?.type === 'generation');
      expect(generationSpan).toBeDefined();
      if (!generationSpan?.spanData) {
        throw new Error('Expected generation span data to exist');
      }

      expect(generationSpan.spanData.model).toBe('my-model-id');
      expect(generationSpan.spanData.model_config).toMatchObject({
        temperature: 0.7,
        top_p: 0.9,
      });
    } finally {
      createGenerationSpanSpy.mockRestore();
      setTracingDisabled(true);
    }
  });
});
