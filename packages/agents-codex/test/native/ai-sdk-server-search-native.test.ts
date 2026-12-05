import { createOpenAI } from '@ai-sdk/openai';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { JsonObject } from '../../src/runtime/binding';
import {
  Agent,
  AiSdkModel,
  NativeProvider,
  applyPatchTool,
  tool,
  toolSearch,
} from '../../src';

const definition = { id: 'anthropic.tool_search_regex_20251119', args: {} };
const reference = { type: 'tool_reference', toolName: 'lookup' };
const call = {
  type: 'tool-call',
  toolName: 'tool_search',
  toolCallId: 'search_1',
  providerExecuted: true,
  input: '{"pattern":"look"}',
};
const result = {
  type: 'tool-result',
  toolName: 'tool_search',
  toolCallId: 'search_1',
  result: [reference],
};

for (const specificationVersion of ['v2', 'v3', 'v4'] as const) {
  it.each([false, true])(
    'preserves ' +
      specificationVersion +
      ' provider search and replays it through a real tool continuation (stream=%s)',
    async (stream) => {
      const generate = vi
        .fn()
        .mockReturnValueOnce({
          content: [
            call,
            result,
            {
              type: 'tool-call',
              toolCallId: 'local',
              toolName: 'lookup',
              input: '{}',
            },
          ],
          finishReason: 'tool-calls',
        })
        .mockReturnValueOnce({
          content: [{ type: 'text', text: 'raw' }],
          finishReason: 'stop',
        });
      const transformOutputText = vi.fn((text: string) => text.toUpperCase());
      const adapter = new AiSdkModel(
        {
          specificationVersion,
          modelId: 'fixture',
          provider: 'fixture',
          doGenerate: generate,
          doStream(options) {
            const response = generate(options);
            return {
              stream: new ReadableStream({
                start(c) {
                  for (const part of response.content)
                    c.enqueue(
                      part.type === 'text'
                        ? { type: 'text-delta', id: 'answer', delta: part.text }
                        : part,
                    );
                  c.enqueue({
                    type: 'finish',
                    finishReason: response.finishReason,
                  });
                  c.close();
                },
              }),
            };
          },
        },
        {},
        {
          stream,
          transformOutputText,
          toolProviderOptions: {
            lookup: { anthropic: { deferLoading: true } },
          },
        },
      );
      await using provider = new NativeProvider({ modelBackend: adapter });
      const execute = vi.fn(() => 'found');
      const agent = new Agent({
        instructions: 'Answer.',
        model: 'fixture',
        provider,
        tools: [
          toolSearch({
            execution: 'server',
            providerData: { aiSdkProviderTool: definition },
          }),
          tool({ name: 'lookup', parameters: z.object({}), execute }),
        ],
      });
      await using session = await agent.session();
      const turn = await session.submit('begin');
      const observations = Array.fromAsync(
        turn.events({ includeExecutionDetails: true }),
      );
      expect((await turn.wait()).finalOutput).toBe('RAW');
      const events = await observations;
      expect(execute).toHaveBeenCalledOnce();
      expect(generate).toHaveBeenCalledTimes(2);
      expect(transformOutputText).toHaveBeenCalledExactlyOnceWith(
        'raw',
        expect.objectContaining({ stream, specificationVersion }),
      );
      if (stream)
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'output_text_delta', delta: 'raw' }),
        );
      expect(generate.mock.calls[0][0].tools).toEqual(
        expect.arrayContaining([
          {
            type:
              specificationVersion === 'v2' ? 'provider-defined' : 'provider',
            name: 'tool_search',
            ...definition,
          },
          expect.objectContaining({
            type: 'function',
            name: 'lookup',
            providerOptions: { anthropic: { deferLoading: true } },
          }),
        ]),
      );
      const items = events
        .filter((e) => e.type === 'hosted_tool_item_completed')
        .map((e) => e.item);
      expect(items).toMatchObject([
        {
          type: 'tool_search_call',
          callId: 'search_1',
          execution: 'server',
          arguments: { pattern: 'look' },
        },
        {
          type: 'tool_search_output',
          callId: 'search_1',
          execution: 'server',
          tools: [reference],
        },
      ]);
      const parts = generate.mock.calls[1][0].prompt
        .filter((entry: any) => entry.role === 'assistant')
        .flatMap((entry: any) => entry.content);
      expect(parts).toMatchObject([
        { ...call, input: { pattern: 'look' } },
        {
          type: 'tool-result',
          toolName: 'tool_search',
          toolCallId: 'search_1',
          output: { type: 'json', value: [reference] },
        },
        { type: 'tool-call', toolName: 'lookup', toolCallId: 'local' },
      ]);
    },
  );
}

const openaiSearch = {
  id: 'openai.tool_search',
  args: { execution: 'server' },
};
const searchItems: JsonObject[] = [
  {
    type: 'tool_search_call',
    id: 'tsc_1',
    execution: 'server',
    call_id: null,
    status: 'completed',
    arguments: { query: 'lookup' },
  },
  {
    type: 'tool_search_output',
    id: 'tso_1',
    execution: 'server',
    call_id: null,
    status: 'completed',
    tools: [{ type: 'function', name: 'lookup' }],
  },
];
const [firstCall, firstResult] = searchItems;
const secondCall = { ...firstCall, id: 'tsc_2' };
const orderedSearch: JsonObject[] = [
  firstCall,
  secondCall,
  firstResult,
  { ...firstResult, id: 'tso_2' },
];

function reply(initial: boolean, stream: boolean, pairs = orderedSearch) {
  const text = { type: 'output_text', text: 'done', annotations: [] };
  const output = initial
    ? [
        ...pairs,
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'lookup',
          arguments: '{}',
          status: 'completed',
        },
      ]
    : [
        {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          status: 'completed',
          content: [text],
        },
      ];
  const response = {
    id: initial ? 'resp_1' : 'resp_2',
    object: 'response',
    created_at: 1,
    model: 'gpt-5.5',
    status: 'completed',
    output,
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
  if (!stream) return Response.json(response);
  const frames = [
    { type: 'response.created', response },
    ...output.flatMap((item, output_index) => [
      {
        type: 'response.output_item.added',
        item: { ...item, status: 'in_progress' },
        output_index,
      },
      ...(item.type === 'message'
        ? [
            {
              type: 'response.output_text.delta',
              item_id: item.id,
              output_index,
              content_index: 0,
              delta: text.text,
            },
          ]
        : []),
      { type: 'response.output_item.done', item, output_index },
    ]),
    { type: 'response.completed', response },
  ];
  return new Response(
    frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

it.each([false, true])(
  'retains OpenAI Responses search item IDs and envelopes on continuation (stream=%s)',
  async (stream) => {
    const requests: any[] = [];
    const client = createOpenAI({
      apiKey: 'synthetic',
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        requests.push(body);
        return reply(requests.length === 1, stream);
      },
    });
    await using provider = new NativeProvider({
      modelBackend: new AiSdkModel(
        client.responses('gpt-5.5'),
        {},
        {
          stream,
          toolProviderOptions: {
            apply_patch: { openai: { allowedCallers: ['direct'] } },
          },
        },
      ),
    });
    const execute = vi.fn(() => 'found');
    const edit = vi.fn(() => ({
      status: 'completed' as const,
      output: 'edited',
    }));
    const agent = new Agent({
      instructions: 'Answer.',
      model: 'gpt-5.5',
      provider,
      tools: [
        toolSearch({
          execution: 'server',
          providerData: { aiSdkProviderTool: openaiSearch },
        }),
        tool({ name: 'lookup', parameters: z.object({}), execute }),
        applyPatchTool({
          editor: { createFile: edit, updateFile: edit, deleteFile: edit },
        }),
      ],
    });
    await using session = await agent.session({ observationRetention: 'all' });
    const turn = await session.submit('Begin');
    expect((await turn.wait()).finalOutput).toBe('done');
    const events = await Array.fromAsync(
      turn.events({ includeExecutionDetails: true }),
    );
    expect(events.some((event) => event.type === 'raw_provider_event')).toBe(
      false,
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(2);
    expect(edit).not.toHaveBeenCalled();
    expect(requests[0].tools).toContainEqual(
      expect.objectContaining({
        type: 'function',
        name: 'apply_patch',
        allowed_callers: ['direct'],
      }),
    );
    expect(requests[0].tools).toContainEqual({
      type: 'tool_search',
      execution: 'server',
    });
    expect(
      requests[1].input.filter((item: any) =>
        item.type?.startsWith('tool_search_'),
      ),
    ).toEqual(orderedSearch);
  },
);

it.each([false, true])(
  'rejects invalid OpenAI search before dispatching a local call (stream=%s)',
  async (stream) => {
    for (const pairs of [
      [firstCall],
      [firstCall, { ...firstResult, status: 'incomplete' }],
      [firstCall, { ...firstResult, execution: 'client' }],
      [firstCall, { ...firstResult, id: firstCall.id }],
      [firstCall, { ...firstResult, id: 'fc_1' }],
      [...searchItems, ...searchItems],
      [firstCall, secondCall, firstResult, firstResult],
    ]) {
      const fetch = vi.fn(async (): Promise<Response> =>
        reply(fetch.mock.calls.length === 1, stream, pairs),
      );
      const client = createOpenAI({ apiKey: 'synthetic', fetch });
      await using provider = new NativeProvider({
        modelBackend: new AiSdkModel(
          client.responses('gpt-5.5'),
          {},
          { stream },
        ),
      });
      const execute = vi.fn(() => 'found');
      const agent = new Agent({
        instructions: 'Answer.',
        model: 'gpt-5.5',
        provider,
        tools: [
          toolSearch({
            execution: 'server',
            providerData: { aiSdkProviderTool: openaiSearch },
          }),
          tool({ name: 'lookup', parameters: z.object({}), execute }),
        ],
      });
      await expect(agent.run('Begin')).rejects.toThrow('AiSdkModel');
      expect(fetch).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    }
  },
);

it('preserves both OpenAI item IDs when replaying explicit search history', async () => {
  const inputs: unknown[] = [];
  const client = createOpenAI({
    apiKey: 'synthetic',
    fetch: async (_url, init) => {
      inputs.push(JSON.parse(String(init?.body)).input);
      return reply(false, false);
    },
  });
  const model = new AiSdkModel(client.responses('gpt-5.5'));
  const request = {
    body: {
      model: 'gpt-5.5',
      input: searchItems,
      tools: [
        {
          type: 'tool_search',
          execution: 'server',
          aiSdkProviderTool: openaiSearch,
        },
      ],
    },
    sessionId: 'session',
    turnId: 'turn',
    context: undefined,
    signal: new AbortController().signal,
  };
  await model.complete(request);
  expect(inputs).toEqual([searchItems]);
  request.body.input = [...searchItems, ...searchItems];
  await expect(model.complete(request)).rejects.toThrow('AiSdkModel');
  expect(inputs).toHaveLength(1);
});
