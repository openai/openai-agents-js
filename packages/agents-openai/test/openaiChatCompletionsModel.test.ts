import { z } from 'zod';
import OpenAI from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  ModelBehaviorError,
  UserError,
  Runner,
  RunContext,
  Span,
  Trace,
  setTraceProcessors,
  withTrace,
  setTracingDisabled,
  tool,
  type RetryPolicyContext,
  type TracingProcessor,
} from '@openai/agents-core';
import { OpenAIChatCompletionsModel } from '../src/openaiChatCompletionsModel';
import { HEADERS } from '../src/defaults';
import * as defaults from '../src/defaults';
import { OpenAIProvider } from '../src/openaiProvider';
import logger from '../src/logger';

vi.mock('../src/openaiChatCompletionsStreaming', () => {
  return {
    convertChatCompletionsStreamToResponses: vi.fn(async function* () {
      yield { type: 'first' } as any;
      yield { type: 'second' } as any;
    }),
  };
});

vi.mock('openai/helpers/zod', async () => {
  const actual: any = await vi.importActual('openai/helpers/zod');
  return {
    ...actual,
    zodResponseFormat: vi.fn(actual.zodResponseFormat),
  };
});

import { convertChatCompletionsStreamToResponses } from '../src/openaiChatCompletionsStreaming';
import type { SerializedOutputType } from '@openai/agents-core';

class FakeClient {
  chat = { completions: { create: vi.fn() } };
  baseURL = 'base';
}

class RecordingProcessor implements TracingProcessor {
  readonly spansEnded: Span<any>[] = [];

  async onTraceStart(_trace: Trace): Promise<void> {}
  async onTraceEnd(_trace: Trace): Promise<void> {}
  async onSpanStart(_span: Span<any>): Promise<void> {}
  async onSpanEnd(span: Span<any>): Promise<void> {
    this.spansEnded.push(span);
  }
  async shutdown(): Promise<void> {}
  async forceFlush(): Promise<void> {}
}

type ChatCompletionsRequestMode = 'non-streaming' | 'streaming';

async function callModel(
  model: OpenAIChatCompletionsModel,
  request: any,
  mode: ChatCompletionsRequestMode,
): Promise<void> {
  if (mode === 'non-streaming') {
    await withTrace('test', () => model.getResponse(request));
    return;
  }

  await withTrace('test', async () => {
    for await (const event of model.getStreamedResponse(request)) {
      void event;
    }
  });
}

const parallelToolCallRequestCases = (
  ['non-streaming', 'streaming'] as const
).flatMap((mode) =>
  (['none', 'function', 'handoff'] as const).flatMap((toolSource) =>
    ([true, false, undefined] as const).map((parallelToolCalls) => ({
      mode,
      toolSource,
      parallelToolCalls,
    })),
  ),
);

const functionTool = {
  type: 'function',
  name: 'lookup',
  description: 'Look up a record.',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  },
  strict: true,
};

const handoffTool = {
  toolName: 'transfer_to_specialist',
  toolDescription: 'Transfer to a specialist.',
  inputJsonSchema: {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  },
};

describe('OpenAIChatCompletionsModel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setTracingDisabled(true);
  });

  afterEach(() => {
    setTracingDisabled(true);
    setTraceProcessors([]);
  });

  it.each(['non-streaming', 'streaming'] as const)(
    'captures the offered definitions before the %s client can mutate them',
    async (mode) => {
      const processor = new RecordingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const client = new FakeClient();
      const tool = structuredClone(functionTool);
      const expected = [
        {
          type: 'function',
          function: {
            name: 'lookup',
            description: 'Look up a record.',
            parameters: structuredClone(tool.parameters),
            strict: true,
          },
        },
        {
          type: 'function',
          function: {
            name: 'transfer_to_specialist',
            description: 'Transfer to a specialist.',
            parameters: handoffTool.inputJsonSchema,
          },
        },
      ];
      client.chat.completions.create.mockImplementation(async (params) => {
        expect(params.tools).toEqual(expected);
        params.tools[0].function.parameters.required.push('provider-change');
        return { id: 'r', choices: [{ message: { content: 'hi' } }] };
      });
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
      await callModel(
        model,
        {
          input: 'hello',
          modelSettings: {},
          outputType: 'text',
          tools: [tool],
          handoffs: [handoffTool],
          tracing: true,
        },
        mode,
      );
      expect(processor.spansEnded).toHaveLength(1);
      expect(processor.spansEnded[0].spanData.tools).toEqual(expected);
    },
  );

  it('captures the final tools override only on generations that offer tools', async () => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const client = new FakeClient();
    client.chat.completions.create.mockResolvedValue({
      id: 'r',
      choices: [{ message: { role: 'assistant', content: 'hi' } }],
    });
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const override = [{ type: 'function', function: { name: 'replacement' } }];
    for (const tools of [override, []]) {
      await callModel(
        model,
        {
          input: 'hello',
          modelSettings: { providerData: { tools } },
          outputType: 'text',
          tools: [functionTool],
          handoffs: [],
          tracing: true,
        },
        'non-streaming',
      );
    }
    expect(processor.spansEnded).toHaveLength(2);
    expect(processor.spansEnded[0].spanData.tools).toEqual(override);
    expect(processor.spansEnded[1].spanData).not.toHaveProperty('tools');
  });

  it.each(['non-streaming', 'streaming'] as const)(
    'keeps schemas out of %s spans with sensitive capture disabled',
    async (mode) => {
      const processor = new RecordingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const client = new FakeClient();
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
      const marker = 'synthetic-private-schema';
      const error = new Error();
      const request = {
        input: 'hello',
        modelSettings: {},
        outputType: 'text',
        tools: [{ ...functionTool, description: marker }],
        handoffs: [],
        tracing: 'enabled_without_data',
      };
      client.chat.completions.create.mockResolvedValueOnce({
        id: 'r',
        choices: [{ message: { role: 'assistant', content: 'hi' } }],
      });
      await callModel(model, request, mode);
      client.chat.completions.create.mockImplementation(async (params) => {
        error.message = params.tools[0].function.description;
        throw error;
      });
      await expect(callModel(model, request, mode)).rejects.toBe(error);
      expect(processor.spansEnded).toHaveLength(2);
      await expect(
        callModel(model, { ...request, tracing: false }, mode),
      ).rejects.toBe(error);
      for (const span of processor.spansEnded) {
        expect(span.spanData).not.toHaveProperty('tools');
        expect(JSON.stringify(span)).not.toContain(marker);
      }
    },
  );

  it('handles text message output', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(client.chat.completions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt',
        messages: [{ role: 'user', content: 'u' }],
      }),
      { headers: HEADERS, signal: undefined },
    );
    expect(result.output).toEqual([
      {
        id: 'r',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'hi',
            providerData: {},
          },
        ],
      },
    ]);
    expect(result.rawUsage).toBeUndefined();
    expect(result.requestId).toBeUndefined();
  });

  it('propagates the request ID in a non-streamed response', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    Object.defineProperty(response, '_request_id', {
      value: 'req_nonstreamed_123',
      enumerable: false,
    });
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(result.requestId).toBe('req_nonstreamed_123');
    expect(result.providerData).toBe(response);
  });

  it('preserves raw usage field presence before normalization when enabled', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
      usage: {
        prompt_tokens: 3,
        completion_tokens: 2,
        total_tokens: 5,
        prompt_tokens_details: {
          cached_tokens: 0,
          provider_metric: null,
        },
      },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const result = await withTrace('t', () =>
      model.getResponse({
        input: 'u',
        modelSettings: { preserveRawUsage: true },
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      } as any),
    );

    response.usage.prompt_tokens_details.cached_tokens = 9;

    expect(result.rawUsage).toEqual({
      prompt_tokens: 3,
      completion_tokens: 2,
      total_tokens: 5,
      prompt_tokens_details: {
        cached_tokens: 0,
        provider_metric: null,
      },
    });
    expect(result.rawUsage?.prompt_tokens_details).not.toHaveProperty(
      'cache_write_tokens',
    );
    expect(result.usage.inputTokensDetails).toEqual([{ cached_tokens: 0 }]);
  });

  it('captures raw and normalized usage before tracing processors can mutate it', async () => {
    const client = new FakeClient();
    client.chat.completions.create.mockResolvedValue({
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    } as any);
    const processor = new RecordingProcessor();
    processor.onSpanEnd = async (span) => {
      const response = span.spanData.output?.[0] as any;
      if (response?.usage) {
        response.usage.prompt_tokens = 99;
      }
      processor.spansEnded.push(span);
    };
    setTracingDisabled(false);
    setTraceProcessors([processor]);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const result = await withTrace('t', () =>
      model.getResponse({
        input: 'u',
        modelSettings: { preserveRawUsage: true },
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: true,
      } as any),
    );

    expect(result.rawUsage).toEqual({
      prompt_tokens: 3,
      completion_tokens: 2,
      total_tokens: 5,
    });
    expect(result.usage.inputTokens).toBe(3);
    const generationSpan = processor.spansEnded.find(
      (span) => span.spanData.type === 'generation',
    );
    expect(generationSpan?.spanData.usage).toBeUndefined();
  });

  it('counts the request when the provider omits usage', async () => {
    const client = new FakeClient();
    client.chat.completions.create.mockResolvedValue({
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
    } as any);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const result = await withTrace('t', () =>
      model.getResponse({
        input: 'u',
        modelSettings: { preserveRawUsage: true },
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      } as any),
    );

    expect(result.rawUsage).toBeUndefined();
    expect(result.usage.requests).toBe(1);
    expect(result.usage.totalTokens).toBe(0);
  });

  it('sends placeholder for non-text-only tool output by default', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: [
        {
          type: 'function_call_result',
          id: '2',
          callId: 'call_image',
          name: 'f',
          status: 'completed',
          output: [
            {
              type: 'input_image',
              image: 'https://example.com/image.png',
            },
          ],
        },
      ],
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('t', () => model.getResponse(req));

    expect(client.chat.completions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: 'tool',
            tool_call_id: 'call_image',
            content: '[tool output omitted]',
          },
        ],
      }),
      { headers: HEADERS, signal: undefined },
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Replacing the tool output with a placeholder'),
    );
    warnSpy.mockRestore();
  });

  it('rejects non-text-only tool output in strict mode before sending a request', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt', {
      strictFeatureValidation: true,
    });
    const req: any = {
      input: [
        {
          type: 'function_call_result',
          id: '2',
          callId: 'call_image',
          name: 'f',
          status: 'completed',
          output: [
            {
              type: 'input_image',
              image: 'https://example.com/image.png',
            },
          ],
        },
      ],
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      /cannot be empty or contain only non-text content/,
    );
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it.each(['non-streaming', 'streaming'] as const)(
    'omits mixed tool output from strict errors and traces (%s)',
    async (mode) => {
      setTracingDisabled(false);
      const processor = new RecordingProcessor();
      setTraceProcessors([processor]);
      const client = new FakeClient();
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt', {
        strictFeatureValidation: true,
      });
      const request = {
        input: [
          {
            type: 'function_call_result',
            callId: 'call_mixed',
            name: 'lookup',
            status: 'completed',
            output: [
              { type: 'input_text', text: 'SYNTHETIC_PRIVATE_TOOL_TEXT' },
              {
                type: 'input_image',
                image: 'https://example.com/SYNTHETIC_PRIVATE_IMAGE',
              },
            ],
          },
        ],
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: 'enabled_without_data',
      };

      await expect(callModel(model, request, mode)).rejects.toThrow(
        new UserError(
          'Only text tool outputs are supported for chat completions.',
        ),
      );
      expect(client.chat.completions.create).not.toHaveBeenCalled();
      const generation = processor.spansEnded.find(
        (span) => span.spanData.type === 'generation',
      );
      expect(generation).toBeDefined();
      expect(generation?.error).toBeDefined();
      expect(JSON.stringify(generation?.toJSON())).not.toContain(
        'SYNTHETIC_PRIVATE',
      );
    },
  );

  it('warns and ignores server-managed conversation state by default', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      previousResponseId: 'resp_123',
      conversationId: 'conv_123',
    };

    await withTrace('t', () => model.getResponse(req));
    await withTrace('t', () => model.getResponse(req));

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'server-managed conversation state',
    );
    expect(warnSpy.mock.calls[0]?.[0]).toContain('previousResponseId');
    expect(warnSpy.mock.calls[0]?.[0]).toContain('conversationId');
    expect(client.chat.completions.create).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it('throws for server-managed conversation state in strict mode', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt', {
      strictFeatureValidation: true,
    });
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      previousResponseId: 'resp_123',
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      'server-managed conversation state',
    );
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it('warns and ignores reusable prompts by default', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      prompt: { promptId: 'pmpt_123' },
    };

    await withTrace('t', () => model.getResponse(req));
    await withTrace('t', () => model.getResponse(req));

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('saved_prompts_deprecated');
    expect(warnSpy.mock.calls[0]?.[0]).toContain('Remove `prompt`');
    expect(
      client.chat.completions.create.mock.calls[0]?.[0],
    ).not.toHaveProperty('prompt');
    expect(client.chat.completions.create).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it('throws for reusable prompts in strict mode', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt', {
      strictFeatureValidation: true,
    });
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      prompt: { promptId: 'pmpt_123' },
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      /Reusable prompts.*saved_prompts_deprecated/,
    );
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it('preserves SDK retries for direct callers when no runner retry policy is configured', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r-default-retries',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('t', () => model.getResponse(req));

    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(client.chat.completions.create.mock.calls[0]?.[1]).toEqual({
      headers: HEADERS,
      signal: undefined,
    });
  });

  it('preserves SDK retries for direct callers when a retry policy is present', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r-policy-no-runner-retries',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {
        retry: {
          policy: () => true,
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('t', () => model.getResponse(req));

    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(client.chat.completions.create.mock.calls[0]?.[1]).toEqual({
      headers: HEADERS,
      signal: undefined,
    });
  });

  it('preserves SDK retries for direct callers when maxRetries is configured', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r-max-retries-no-policy',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {
        retry: {
          maxRetries: 2,
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('t', () => model.getResponse(req));

    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(client.chat.completions.create.mock.calls[0]?.[1]).toEqual({
      headers: HEADERS,
      signal: undefined,
    });
  });

  it('disables SDK retries when runner retries are enabled', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r-runner-retries',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {
        retry: {
          maxRetries: 2,
          policy: () => true,
        },
      },
      _internal: {
        runnerManagedRetry: true,
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('t', () => model.getResponse(req));

    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(client.chat.completions.create.mock.calls[0]?.[1]).toEqual({
      headers: HEADERS,
      maxRetries: 0,
      signal: undefined,
    });
  });

  it('parses usage tokens from snake_case fields', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(result.usage.inputTokens).toBe(11);
    expect(result.usage.outputTokens).toBe(7);
    expect(result.usage.totalTokens).toBe(18);
  });

  // Use the real client to exercise HTTP 200 payload conversion at the provider boundary.
  it.each([
    [
      'missing',
      { error: { message: 'private provider diagnostic', code: 502 } },
      0,
      0,
    ],
    [
      'empty',
      {
        id: 'r',
        choices: [],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      },
      11,
      7,
    ],
  ])(
    'rejects %s choices once and retains known usage despite a retry policy',
    async (_label, payload, inputTokens, outputTokens) => {
      const processor = new RecordingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const fetch = vi.fn(
        async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
      const model = new OpenAIChatCompletionsModel(
        new OpenAI({ apiKey: 'test-key', fetch }),
        'gpt',
      );
      const policy = vi.fn((_context: RetryPolicyContext) => true);
      const runner = new Runner({
        model,
        traceIncludeSensitiveData: false,
        modelSettings: {
          retry: {
            maxRetries: 1,
            policy,
            backoff: { initialDelayMs: 0, jitter: false },
          },
        },
      });
      const context = new RunContext();

      const error = await runner
        .run(new Agent({ name: 'Test' }), 'hello', {
          maxTurns: 3,
          context,
        })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ModelBehaviorError);
      expect(error).toMatchObject({
        message: 'Chat Completions response has no choices.',
        unsafeToReplay: true,
        responseStarted: true,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(policy).toHaveBeenCalledTimes(1);
      expect(policy.mock.calls[0]?.[0]).toMatchObject({
        replaySafety: 'unsafe',
        responseStarted: true,
      });
      expect(context.usage).toMatchObject({
        requests: 1,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      });
      const generation = processor.spansEnded.find(
        (span) => span.spanData.type === 'generation',
      );
      expect(generation?.spanData.usage).toMatchObject({
        requests: 1,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
      });
      expect(generation?.spanData).not.toHaveProperty('output');
      expect(generation?.error?.message).toBe(
        'Chat Completions response has no choices.',
      );
    },
  );

  it.each([true, false])(
    'preserves structured empty-choice recovery (handler: %s)',
    async (useHandler) => {
      const client = new FakeClient();
      client.chat.completions.create.mockResolvedValueOnce({
        id: 'empty',
        choices: [],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      });
      client.chat.completions.create.mockResolvedValueOnce({
        id: 'valid',
        choices: [{ message: { content: '{"summary":"model recovered"}' } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      });
      const handler = vi.fn(({ context, runData }: any) => {
        expect(context.usage.totalTokens).toBe(18);
        expect(runData.rawResponses).toHaveLength(1);
        expect(runData.rawResponses[0]).toMatchObject({
          responseId: 'empty',
          output: [],
        });
        return { finalOutput: { summary: 'handler recovered' } };
      });
      const context = new RunContext();
      const runner = new Runner({
        model: new OpenAIChatCompletionsModel(client as any, 'gpt'),
      });

      const result = await runner.run(
        new Agent({
          name: 'Test',
          outputType: z.object({ summary: z.string() }),
        }),
        'hello',
        {
          context,
          maxTurns: 2,
          ...(useHandler
            ? { errorHandlers: { invalidFinalOutput: handler } }
            : {}),
        },
      );

      expect(result.finalOutput).toEqual({
        summary: useHandler ? 'handler recovered' : 'model recovered',
      });
      expect(handler).toHaveBeenCalledTimes(useHandler ? 1 : 0);
      expect(client.chat.completions.create).toHaveBeenCalledTimes(
        useHandler ? 1 : 2,
      );
      expect(context.usage.totalTokens).toBe(useHandler ? 18 : 23);
    },
  );

  it('outputs message when content is empty string', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: '' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(result.output).toEqual([
      {
        id: 'r',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: '', providerData: {} }],
      },
    ]);
  });

  it.each([null, ''])(
    'rejects a truncated empty message (content: %j)',
    async (content) => {
      const client = new FakeClient();
      client.chat.completions.create.mockResolvedValue({
        id: 'truncated-response',
        choices: [
          {
            finish_reason: 'length',
            message: { role: 'assistant', content },
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      } as any);

      const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
      await expect(
        withTrace('truncated-empty', () =>
          model.getResponse({
            input: 'u',
            modelSettings: {},
            tools: [],
            outputType: 'text',
            handoffs: [],
            tracing: false,
          } as any),
        ),
      ).rejects.toThrow(ModelBehaviorError);
    },
  );

  it.each([
    ['text', { role: 'assistant', content: 'partial' }],
    ['whitespace text', { role: 'assistant', content: ' ' }],
    [
      'refusal',
      { role: 'assistant', content: null, refusal: 'provider refusal' },
    ],
    ['audio', { role: 'assistant', content: null, audio: { data: 'abc' } }],
    [
      'reasoning',
      { role: 'assistant', content: null, reasoning: 'partial reasoning' },
    ],
    [
      'function call',
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'lookup', arguments: '{}' },
          },
        ],
      },
    ],
  ])('preserves truncated output containing %s', async (_label, message) => {
    const client = new FakeClient();
    const response = {
      id: 'partial-response',
      choices: [{ finish_reason: 'length', message }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    } as any;
    Object.defineProperty(response, '_request_id', {
      value: 'req_partial_123',
      enumerable: false,
    });
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const result = await withTrace('truncated-partial', () =>
      model.getResponse({
        input: 'u',
        modelSettings: { preserveRawUsage: true },
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      } as any),
    );

    expect(result.output).toHaveLength(1);
    expect(result.providerData).toBe(response);
    expect(result.requestId).toBe('req_partial_123');
    expect(result.rawUsage).toEqual({
      prompt_tokens: 3,
      completion_tokens: 4,
      total_tokens: 7,
    });
  });

  it('records response, usage, and error evidence for a truncated empty message', async () => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);

    const client = new FakeClient();
    const response = {
      id: 'truncated-response',
      choices: [
        {
          finish_reason: 'length',
          message: { role: 'assistant', content: null },
        },
      ],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 6 },
      },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const error = await withTrace('truncated-empty-trace', () =>
      model.getResponse({
        input: 'u',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: true,
      } as any),
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ModelBehaviorError);
    expect(error).toMatchObject({
      unsafeToReplay: true,
      responseStarted: true,
    });
    const generationSpan = processor.spansEnded.find(
      (span) => span.spanData.type === 'generation',
    );
    expect(generationSpan?.spanData.output).toEqual([response]);
    expect(response.usage).not.toHaveProperty('total_tokens');
    expect(generationSpan?.spanData.usage).toEqual({
      requests: 1,
      input_tokens: 11,
      output_tokens: 7,
      total_tokens: 18,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 6 },
    });
    expect(generationSpan?.error?.message).toContain("finish_reason='length'");
  });

  it.each([
    [
      'reported',
      { prompt_tokens: 11, completion_tokens: 7, total_tokens: 20 },
      { requests: 1, input_tokens: 11, output_tokens: 7, total_tokens: 20 },
    ],
    [
      'missing the total',
      { prompt_tokens: 11, completion_tokens: 7 },
      { requests: 1, input_tokens: 11, output_tokens: 7, total_tokens: 18 },
    ],
    [
      'explicitly zero in total',
      { prompt_tokens: 11, completion_tokens: 7, total_tokens: 0 },
      { requests: 1, input_tokens: 11, output_tokens: 7, total_tokens: 0 },
    ],
    [
      'omitted',
      undefined,
      { requests: 1, input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    ],
  ])(
    'vetoes replay and records failed response usage when usage is %s',
    async (_label, usage, expectedUsage) => {
      const processor = new RecordingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);

      const client = new FakeClient();
      client.chat.completions.create.mockResolvedValue({
        id: 'truncated-response',
        choices: [
          {
            finish_reason: 'length',
            message: { role: 'assistant', content: null },
          },
        ],
        usage,
      } as any);
      const retryPolicy = vi.fn((_context: RetryPolicyContext) => true);
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
      const runner = new Runner({
        model: 'gpt',
        modelProvider: { getModel: () => model },
        modelSettings: {
          retry: {
            maxRetries: 1,
            policy: retryPolicy,
            backoff: { initialDelayMs: 0, jitter: false },
          },
        },
      });

      const error = await runner
        .run(new Agent({ name: 'Truncated response agent' }), 'hello')
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ModelBehaviorError);
      expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
      expect(retryPolicy).toHaveBeenCalledTimes(1);
      expect(retryPolicy.mock.calls[0]?.[0]).toMatchObject({
        replaySafety: 'unsafe',
        responseStarted: true,
      });
      const generationSpan = processor.spansEnded.find(
        (candidate) => candidate.spanData.type === 'generation',
      );
      expect(generationSpan?.spanData.usage).toMatchObject(expectedUsage);
      const taskSpan = processor.spansEnded.find(
        (candidate) => candidate.spanData.type === 'task',
      );
      expect(taskSpan?.spanData.usage).toMatchObject(expectedUsage);
      const turnSpan = processor.spansEnded.find(
        (candidate) => candidate.spanData.type === 'turn',
      );
      expect(turnSpan?.spanData.usage).toMatchObject({
        input_tokens: expectedUsage.input_tokens,
        output_tokens: expectedUsage.output_tokens,
      });
    },
  );

  it.each([null, ''])(
    'surfaces an empty content-filtered message as a refusal (content: %j)',
    async (content) => {
      const client = new FakeClient();
      const response = {
        id: 'r',
        choices: [
          {
            finish_reason: 'content_filter',
            message: {
              role: 'assistant',
              content,
              refusal: '',
              tool_calls: [],
            },
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      } as any;
      client.chat.completions.create.mockResolvedValue(response);

      const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
      const req: any = {
        input: 'u',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      };

      const result = await withTrace('t', () => model.getResponse(req));

      expect(result.output).toEqual([
        {
          id: 'r',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'refusal',
              refusal: "Response withheld by the provider's content filter.",
              providerData: {
                role: 'assistant',
                content: null,
                tool_calls: [],
              },
            },
          ],
        },
      ]);
    },
  );

  it('preserves content, provider refusals, and tool calls from content-filtered messages', async () => {
    const client = new FakeClient();
    client.chat.completions.create
      .mockResolvedValueOnce({
        id: 'content-response',
        choices: [
          {
            finish_reason: 'content_filter',
            message: { content: 'partial' },
          },
        ],
      })
      .mockResolvedValueOnce({
        id: 'refusal-response',
        choices: [
          {
            finish_reason: 'content_filter',
            message: { content: null, refusal: 'provider refusal' },
          },
        ],
      })
      .mockResolvedValueOnce({
        id: 'tool-response',
        choices: [
          {
            finish_reason: 'content_filter',
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call-1',
                  type: 'function',
                  function: { name: 'lookup', arguments: '{}' },
                },
              ],
            },
          },
        ],
      });

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const contentResult = await withTrace('content', () =>
      model.getResponse(req),
    );
    const refusalResult = await withTrace('refusal', () =>
      model.getResponse(req),
    );
    const toolResult = await withTrace('tool', () => model.getResponse(req));

    expect(contentResult.output[0]).toMatchObject({
      type: 'message',
      content: [{ type: 'output_text', text: 'partial' }],
    });
    expect(refusalResult.output[0]).toMatchObject({
      type: 'message',
      content: [{ type: 'refusal', refusal: 'provider refusal' }],
    });
    expect(toolResult.output).toMatchObject([
      {
        id: 'tool-response',
        type: 'function_call',
        arguments: '{}',
        name: 'lookup',
        callId: 'call-1',
        status: 'completed',
      },
    ]);
  });

  it('does not synthesize a refusal for other finish reasons', async () => {
    const client = new FakeClient();
    client.chat.completions.create.mockResolvedValue({
      id: 'r',
      choices: [
        {
          finish_reason: 'stop',
          message: { content: null },
        },
      ],
    });

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const result = await withTrace('t', () =>
      model.getResponse({
        input: 'u',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      }),
    );

    expect(result.output).toEqual([]);
  });

  it('keeps untrusted filter reasons out of logs, traces and handler data', async () => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const client = new FakeClient();
    const reason = 'content_filter: SAFETY\nprivate-detail';
    const response = {
      choices: [
        { index: 0, finish_reason: reason },
        { index: 1, finish_reason: 'content_filter: private-detail' },
      ],
    };
    client.chat.completions.create.mockResolvedValue(response);
    const model = new OpenAIChatCompletionsModel(client as any, 'example', {
      recognizeExtendedContentFilter: true,
    });
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    try {
      const result = await new Runner({ traceIncludeSensitiveData: true }).run(
        new Agent({ name: 'Filtered', model }),
        'hello',
        {
          errorHandlers: {
            modelRefusal: ({ error, runData }) => {
              expect(error).toMatchObject({
                refusal: "Response withheld by the provider's content filter.",
              });
              expect(
                JSON.stringify([error.message, runData.rawResponses]),
              ).not.toContain('private-detail');
              return { finalOutput: 'fallback' };
            },
          },
        },
      );
      expect(result.finalOutput).toBe('fallback');
      expect(result.rawResponses[0].providerData?.choices).toEqual([
        { index: 0, finish_reason: 'content_filter' },
        { index: 1, finish_reason: 'content_filter' },
      ]);
      expect(response.choices[0]).toEqual({ index: 0, finish_reason: reason });
      expect(
        client.chat.completions.create.mock.calls[0][0],
      ).not.toHaveProperty('recognizeExtendedContentFilter');
      const span = processor.spansEnded.find(
        (s) => s.spanData.type === 'generation',
      );
      expect(span?.spanData.output).toBeDefined();
      expect(
        JSON.stringify([
          result.history,
          span?.spanData.output,
          debug.mock.calls,
        ]),
      ).not.toContain('private-detail');
    } finally {
      debug.mockRestore();
    }
  });

  it('traces the synthesized refusal without mutating raw provider data', async () => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);

    const client = new FakeClient();
    const rawResponse = {
      id: 'r',
      choices: [
        {
          finish_reason: 'content_filter',
          message: { role: 'assistant', content: null },
        },
      ],
    };
    client.chat.completions.create.mockResolvedValue(rawResponse);
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');

    const result = await withTrace('content-filter-refusal', () =>
      model.getResponse({
        input: 'u',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: true,
      }),
    );

    expect(result.providerData).toBe(rawResponse);
    expect(rawResponse.choices[0].message).toEqual({
      role: 'assistant',
      content: null,
    });

    const generationSpan = processor.spansEnded.find(
      (span) => span.spanData.type === 'generation',
    );
    expect(generationSpan?.spanData.output).toEqual([
      expect.objectContaining({
        choices: [
          expect.objectContaining({
            message: expect.objectContaining({
              refusal: "Response withheld by the provider's content filter.",
            }),
          }),
        ],
      }),
    ]);
  });

  it('sends prompt cache controls when provided', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'cached' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {
        promptCacheRetention: 'in-memory',
        promptCacheOptions: { mode: 'explicit', ttl: '30m' },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('t', () => model.getResponse(req));

    expect(client.chat.completions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt_cache_retention: 'in_memory',
        prompt_cache_options: { mode: 'explicit', ttl: '30m' },
      }),
      { headers: HEADERS, signal: undefined },
    );
  });

  it('warns once for Responses-only reasoning settings', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-5.6');
    const req: any = {
      input: 'u',
      modelSettings: {
        reasoning: { mode: 'pro', effort: 'max', context: 'all_turns' },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('t', () => model.getResponse(req));
    await withTrace('t', () => model.getResponse(req));

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('reasoning.mode');
    expect(warnSpy.mock.calls[0]?.[0]).toContain('reasoning.context');
    expect(client.chat.completions.create.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ reasoning_effort: 'max' }),
    );
    expect(
      client.chat.completions.create.mock.calls[0]?.[0],
    ).not.toHaveProperty('reasoning');
    warnSpy.mockRestore();
  });

  it('rejects Responses-only reasoning settings in strict mode', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-5.6', {
      strictFeatureValidation: true,
    });
    const req: any = {
      input: 'u',
      modelSettings: { reasoning: { mode: 'pro', context: 'all_turns' } },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      /reasoning\.mode.*reasoning\.context/,
    );
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it('handles refusal message', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { refusal: 'no' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(result.output).toEqual([
      {
        id: 'r',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'refusal', refusal: 'no', providerData: {} }],
      },
    ]);
  });

  it('preserves audio from a content-filtered message', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [
        {
          finish_reason: 'content_filter',
          message: {
            content: null,
            refusal: null,
            tool_calls: [],
            audio: { data: 'zzz', format: 'mp3' },
          },
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(result.output).toEqual([
      {
        id: 'r',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          { type: 'audio', audio: 'zzz', providerData: { format: 'mp3' } },
        ],
      },
    ]);
  });

  it('handles reasoning messages from third-party providers', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [
        {
          message: { reasoning: 'because', content: 'hi' },
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(result.output).toEqual([
      {
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: 'because' }],
      },
      {
        id: 'r',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'hi',
            providerData: { reasoning: 'because' },
          },
        ],
      },
    ]);
  });

  it('merges top-level reasoning and text settings into chat completions request payload', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {
        reasoning: { effort: 'high' },
        text: { verbosity: 'medium' },
        providerData: { customOption: 'keep' },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('t', () => model.getResponse(req));

    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
    const [args, options] = client.chat.completions.create.mock.calls[0];
    expect(args.reasoning_effort).toBe('high');
    expect(args.verbosity).toBe('medium');
    expect(args.customOption).toBe('keep');
    expect(options).toEqual({
      headers: HEADERS,
      signal: undefined,
    });
  });

  it('passes none reasoning effort through to chat completions payloads', async () => {
    const client = new FakeClient();
    const response = {
      id: 'gpt-5.1-response',
      choices: [{ message: { content: 'done' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-5.1');
    const req: any = {
      input: 'prompt',
      modelSettings: {
        reasoning: { effort: 'none' },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('gpt-5.1 none', () => model.getResponse(req));

    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
    const [args, options] = client.chat.completions.create.mock.calls[0];
    expect(args.reasoning_effort).toBe('none');
    expect(options).toEqual({
      headers: HEADERS,
      signal: undefined,
    });
  });

  it.each([
    { selectedModel: 'gpt-6-sol', expected: 'none' },
    { selectedModel: 'gpt-6-astra', expected: 'none' },
    {
      selectedModel: 'assistant-fast',
      modelSettings: { providerData: { reasoning_effort: 'high' } },
      expected: undefined,
    },
  ])(
    'respects runner effort settings for $selectedModel routed to gpt-6-sol',
    async ({ selectedModel, modelSettings, expected }) => {
      const client = new FakeClient();
      client.baseURL = 'https://api.openai.com/v1';
      client.chat.completions.create.mockResolvedValue({
        id: 'r',
        choices: [{ message: { content: 'done' } }],
      });
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt-6-sol');
      const runner = new Runner({
        model: selectedModel,
        modelSettings,
        modelProvider: { getModel: () => model },
        tracingDisabled: true,
      });
      const lookup = tool({
        name: 'lookup',
        description: 'Look up a record.',
        parameters: z.object({}),
        execute: async () => 'done',
      });

      await runner.run(
        new Agent({ name: 'Assistant', tools: [lookup] }),
        'hello',
      );

      const [body] = client.chat.completions.create.mock.calls[0];
      expect(body.model).toBe('gpt-6-sol');
      expect(body.tools).toMatchObject([
        { type: 'function', function: { name: 'lookup' } },
      ]);
      expect(body.reasoning_effort).toBe(expected);
    },
  );

  it('defaults gpt-6-luna effort for a streamed handoff', async () => {
    const client = new FakeClient();
    client.baseURL = 'https://api.openai.com/v1';
    client.chat.completions.create.mockResolvedValue([]);
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-6-luna');

    await callModel(
      model,
      {
        input: 'hello',
        modelSettings: {},
        outputType: 'text',
        tools: [],
        handoffs: [handoffTool],
        tracing: false,
      },
      'streaming',
    );

    const [body] = client.chat.completions.create.mock.calls[0];
    expect(body.tools).toMatchObject([
      { type: 'function', function: { name: handoffTool.toolName } },
    ]);
    expect(body.reasoning_effort).toBe('none');
  });

  it.each([
    {
      label: 'explicit effort',
      modelSettings: { reasoning: { effort: 'low' } },
      expected: 'low',
    },
    {
      label: 'explicit null effort',
      modelSettings: { reasoning: { effort: null } },
    },
    {
      label: 'provider effort',
      modelSettings: { providerData: { reasoning_effort: 'medium' } },
      expected: 'medium',
    },
    { label: 'no tools', hasTools: false },
    { label: 'custom endpoint', baseURL: 'https://compatible.example/v1' },
    { label: 'snapshot', model: 'gpt-6-sol-2026-10-01' },
    {
      label: 'overridden wire model',
      modelSettings: { providerData: { model: 'gpt-6-astra' } },
    },
    {
      label: 'overridden wire tools',
      modelSettings: { providerData: { tools: [] } },
    },
  ])(
    'preserves Chat Completions effort for $label',
    async ({
      model: modelName = 'gpt-6-sol',
      modelSettings = {},
      baseURL = 'https://api.openai.com/v1',
      hasTools = true,
      expected,
    }) => {
      const client = new FakeClient();
      client.baseURL = baseURL;
      client.chat.completions.create.mockResolvedValue({
        id: 'r',
        choices: [{ message: { content: 'done' } }],
      });
      const model = new OpenAIChatCompletionsModel(client as any, modelName);

      await callModel(
        model,
        {
          input: 'hello',
          modelSettings,
          outputType: 'text',
          tools: hasTools ? [functionTool] : [],
          handoffs: [],
          tracing: false,
        },
        'non-streaming',
      );

      const [body] = client.chat.completions.create.mock.calls[0];
      expect(body.reasoning_effort).toBe(expected);
    },
  );

  it.each([
    {
      label: 'the official endpoint',
      maxTokens: 128,
      expected: { max_completion_tokens: 128 },
    },
    {
      label: 'a streamed zero limit',
      stream: true,
      maxTokens: 0,
      expected: { max_completion_tokens: 0 },
    },
    {
      label: 'a compatible endpoint',
      baseURL: 'https://compatible.example/v1',
      maxTokens: 128,
      expected: { max_tokens: 128 },
    },
    {
      label: 'an explicit max_tokens',
      maxTokens: 128,
      providerData: { max_tokens: null },
      expected: { max_tokens: null },
    },
    {
      label: 'an explicit max_completion_tokens',
      maxTokens: 128,
      providerData: { max_completion_tokens: 32 },
      expected: { max_tokens: 128, max_completion_tokens: 32 },
    },
    {
      label: 'an explicit undefined max_completion_tokens',
      maxTokens: 128,
      providerData: { max_completion_tokens: undefined },
      expected: { max_tokens: 128, max_completion_tokens: undefined },
    },
    {
      label: 'predicted outputs',
      maxTokens: 128,
      providerData: { prediction: { type: 'content', content: 'x' } },
      expected: { max_tokens: 128 },
    },
    ...['predictive_response', 'speculative_completion'].flatMap((key) =>
      [false, true].map((stream) => ({
        label: `${key} with stream=${stream}`,
        baseURL: 'https://api.openai.com/v1',
        stream,
        maxTokens: 128,
        providerData: {
          [key]: { type: 'static_content', static_content: { content: 'ok' } },
        },
        expected: { max_tokens: 128 },
      })),
    ),
    { label: 'no limit', expected: { max_tokens: undefined } },
  ])(
    'sends the token limit for $label',
    async ({
      baseURL = 'https://api.openai.com/v1',
      stream = false,
      maxTokens,
      providerData,
      expected,
    }) => {
      const client = new FakeClient();
      client.baseURL = baseURL;
      client.chat.completions.create.mockResolvedValue(
        stream ? [] : { id: 'r', choices: [{ message: { content: 'done' } }] },
      );
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt-4o');

      await callModel(
        model,
        {
          input: 'hello',
          modelSettings: { maxTokens, providerData },
          outputType: 'text',
          tools: [],
          handoffs: [],
          tracing: false,
        },
        stream ? 'streaming' : 'non-streaming',
      );

      expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
      const [body] = client.chat.completions.create.mock.calls[0];
      expect(body).toEqual(
        expect.objectContaining({ stream, ...providerData }),
      );
      expect(
        Object.fromEntries(
          Object.entries(body).filter(
            ([key]) => key === 'max_tokens' || key === 'max_completion_tokens',
          ),
        ),
      ).toStrictEqual(expected);
    },
  );

  describe('regional Chat Completions token limits', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it.each([
      { baseURL: 'https://us.api.openai.com/v1', completion: true },
      { baseURL: 'https://eu.api.openai.com/v1', completion: true },
      { baseURL: 'https://ae.api.openai.com/v1', completion: true },
      { baseURL: 'https://au.api.openai.com/v1', completion: true },
      { baseURL: 'https://in.api.openai.com/v1', completion: true },
      {
        baseURL: 'https://jp.api.openai.com/v1/',
        completion: true,
        effort: 'high' as const,
      },
      { baseURL: 'https://api.openai.com/v1', completion: true },
      { baseURL: 'https://eu.api.openai.com.example.org/v1' },
      { baseURL: 'https://eu.api.openai.com/private/v1' },
      { baseURL: 'https://eu.api.openai.com:8443/v1' },
      { baseURL: 'http://eu.api.openai.com/v1' },
      { model: 'custom' },
      { providerData: { model: 'custom' } },
      { providerData: { prediction: { type: 'content', content: 'x' } } },
      { providerData: { max_tokens: 32 } },
      { supplied: 'injected' },
      { supplied: 'default' },
    ])(
      'serializes a handoff with %o',
      async ({
        baseURL = 'https://eu.api.openai.com/v1',
        model,
        effort,
        providerData,
        supplied,
        completion,
      }) => {
        vi.stubEnv('OPENAI_DEFAULT_MODEL', undefined);
        // Intercept fetch to check the URL and body after the OpenAI client serializes the request.
        const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
          Response.json({
            id: 'r',
            choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
          }),
        );
        vi.stubGlobal('fetch', fetch);
        const options = { apiKey: 'test-key', baseURL };
        const client = supplied ? new OpenAI(options) : undefined;
        if (supplied === 'default') {
          vi.spyOn(defaults, 'getDefaultOpenAIClient').mockReturnValue(client);
        }
        const runner = new Runner({
          modelProvider: new OpenAIProvider({
            useResponses: false,
            ...(supplied ? {} : options),
            openAIClient: supplied === 'injected' ? client : undefined,
          }),
          tracingDisabled: true,
        });
        await runner.run(
          new Agent({
            name: 'Agent',
            model,
            modelSettings: {
              maxTokens: 23,
              parallelToolCalls: false,
              ...(effort && { reasoning: { effort } }),
              providerData,
            },
            handoffs: [new Agent({ name: 'Other' })],
          }),
          'delegate',
        );

        expect(fetch).toHaveBeenCalledTimes(1);
        const [url, init] = fetch.mock.calls[0];
        expect(String(url)).toBe(
          baseURL.replace(/\/$/, '') + '/chat/completions',
        );
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({
          model: model ?? defaults.DEFAULT_OPENAI_MODEL,
          parallel_tool_calls: false,
          tools: [
            { type: 'function', function: { name: 'transfer_to_Other' } },
          ],
          ...providerData,
        });
        expect(body.reasoning_effort).toBe(effort);
        expect(body.max_completion_tokens).toBe(completion ? 23 : undefined);
        expect(body.max_tokens).toBe(
          completion ? undefined : (providerData?.max_tokens ?? 23),
        );
      },
    );
  });

  it.each(['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])(
    'omits implicit reasoning effort for %s function tools',
    async (modelName) => {
      const client = new FakeClient();
      const response = {
        id: 'gpt-5.6-tool-response',
        choices: [{ message: { content: 'done' } }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      } as any;
      client.chat.completions.create.mockResolvedValue(response);

      const model = new OpenAIChatCompletionsModel(client as any, modelName);
      const req: any = {
        input: 'prompt',
        modelSettings: {
          reasoning: { effort: 'none' },
          text: { verbosity: 'low' },
        },
        _internal: {
          reasoningEffortImplicit: true,
        },
        tools: [
          {
            type: 'function',
            name: 'lookup',
            description: 'Look up a value.',
            parameters: { type: 'object', properties: {}, required: [] },
            strict: true,
          },
        ],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      };

      await withTrace(`${modelName} implicit reasoning`, () =>
        model.getResponse(req),
      );

      const [args] = client.chat.completions.create.mock.calls[0];
      expect(args.reasoning_effort).toBeUndefined();
      expect(args.verbosity).toBe('low');
      expect(args.tools).toHaveLength(1);
    },
  );

  it('preserves explicit GPT-5.6 reasoning effort with function tools', async () => {
    const client = new FakeClient();
    const response = {
      id: 'gpt-5.6-explicit-tool-response',
      choices: [{ message: { content: 'done' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-5.6-sol');
    const req: any = {
      input: 'prompt',
      modelSettings: {
        reasoning: { effort: 'low' },
      },
      _internal: {
        reasoningEffortImplicit: false,
      },
      tools: [
        {
          type: 'function',
          name: 'lookup',
          description: 'Look up a value.',
          parameters: { type: 'object', properties: {}, required: [] },
          strict: true,
        },
      ],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('gpt-5.6 explicit reasoning', () => model.getResponse(req));

    const [args] = client.chat.completions.create.mock.calls[0];
    expect(args.reasoning_effort).toBe('low');
  });

  it('preserves explicit provider reasoning effort over implicit defaults', async () => {
    const client = new FakeClient();
    client.chat.completions.create.mockResolvedValue({
      id: 'gpt-5.6-provider-reasoning-response',
      choices: [{ message: { content: 'done' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-5.6-sol');
    const providerData = { reasoning_effort: 'low' };
    const runner = new Runner({
      model: 'gpt-5.6-sol',
      modelProvider: { getModel: () => model },
      modelSettings: { providerData },
      tracingDisabled: true,
    });

    await runner.run(
      new Agent({
        name: 'Handoff agent',
        handoffs: [new Agent({ name: 'Specialist' })],
      }),
      'delegate this',
    );

    const [request] = client.chat.completions.create.mock.calls[0];
    expect(request.reasoning_effort).toBe('low');
    expect(providerData).toEqual({ reasoning_effort: 'low' });
  });

  it('preserves implicit GPT-5.6 reasoning effort without tools', async () => {
    const client = new FakeClient();
    const response = {
      id: 'gpt-5.6-text-response',
      choices: [{ message: { content: 'done' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-5.6-sol');
    const req: any = {
      input: 'prompt',
      modelSettings: {
        reasoning: { effort: 'none' },
      },
      _internal: {
        reasoningEffortImplicit: true,
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('gpt-5.6 implicit text reasoning', () =>
      model.getResponse(req),
    );

    const [args] = client.chat.completions.create.mock.calls[0];
    expect(args.reasoning_effort).toBe('none');
  });

  it('does not persist implicit reasoning effort across runner calls', async () => {
    const client = new FakeClient();
    client.chat.completions.create
      .mockResolvedValueOnce({
        id: 'gpt-5.6-text-response',
        choices: [{ message: { content: 'first' } }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })
      .mockResolvedValueOnce({
        id: 'gpt-5.6-tool-response',
        choices: [{ message: { content: 'second' } }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt-5.6');
    const providerData = { customOption: 'keep' };
    const runner = new Runner({
      model: 'gpt-5.6',
      modelProvider: { getModel: () => model },
      modelSettings: { providerData },
      tracingDisabled: true,
    });

    await runner.run(new Agent({ name: 'Text agent' }), 'hello');
    await runner.run(
      new Agent({
        name: 'Handoff agent',
        handoffs: [new Agent({ name: 'Specialist' })],
      }),
      'delegate this',
    );

    const [textRequest] = client.chat.completions.create.mock.calls[0];
    const [toolRequest] = client.chat.completions.create.mock.calls[1];
    expect(textRequest.reasoning_effort).toBe('none');
    expect(toolRequest.reasoning_effort).toBeUndefined();
    expect(textRequest.customOption).toBe('keep');
    expect(toolRequest.customOption).toBe('keep');
    expect(providerData).toEqual({ customOption: 'keep' });
  });

  it('handles function tool calls', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [
        {
          message: {
            tool_calls: [
              {
                id: 'call1',
                type: 'function',
                some: 'x',
                function: { name: 'do', arguments: '{"a":1}', extra: 'y' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(result.output).toEqual([
      {
        id: 'r',
        type: 'function_call',
        arguments: '{"a":1}',
        name: 'do',
        callId: 'call1',
        status: 'completed',
        providerData: {
          type: 'function',
          some: 'x',
          function: { name: 'do', arguments: '{"a":1}', extra: 'y' },
          extra: 'y',
        },
      },
    ]);
  });

  it('ignores custom tool calls by default', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [
        {
          message: {
            tool_calls: [
              {
                id: 'call1',
                type: 'custom',
                custom: { name: 'raw_tool', input: 'payload' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(result.output).toEqual([]);
  });

  it('rejects a truncated message containing only an ignored custom tool call', async () => {
    const client = new FakeClient();
    client.chat.completions.create.mockResolvedValue({
      id: 'r',
      choices: [
        {
          finish_reason: 'length',
          message: {
            tool_calls: [
              {
                id: 'call1',
                type: 'custom',
                custom: { name: 'raw_tool', input: 'payload' },
              },
            ],
          },
        },
      ],
    } as any);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    await expect(
      withTrace('truncated-custom', () =>
        model.getResponse({
          input: 'u',
          modelSettings: {},
          tools: [],
          outputType: 'text',
          handoffs: [],
          tracing: false,
        } as any),
      ),
    ).rejects.toThrow(ModelBehaviorError);
  });

  it('rejects custom tool calls in strict mode', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [
        {
          finish_reason: 'length',
          message: {
            tool_calls: [
              {
                id: 'call1',
                type: 'custom',
                custom: { name: 'raw_tool', input: 'payload' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt', {
      strictFeatureValidation: true,
    });
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      'Custom tool calls are not supported',
    );
  });

  it('rejects namespaced function tools before sending a request', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [
        {
          type: 'function',
          name: 'lookup_account',
          description: 'Look up CRM accounts.',
          parameters: { type: 'object', properties: {}, required: [] },
          strict: true,
          namespace: 'crm',
          namespaceDescription: 'CRM tools',
        },
        {
          type: 'function',
          name: 'lookup_account',
          description: 'Look up billing accounts.',
          parameters: { type: 'object', properties: {}, required: [] },
          strict: true,
          namespace: 'billing',
          namespaceDescription: 'Billing tools',
        },
      ],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      'Namespaced function tools created with toolNamespace() are only supported with the Responses API.',
    );
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it('rejects deferred function tools before sending a request', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [
        {
          type: 'function',
          name: 'lookup_account',
          description: 'Look up an account.',
          parameters: { type: 'object', properties: {}, required: [] },
          strict: true,
          deferLoading: true,
        },
      ],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      'Function tools with deferLoading: true are only supported with the Responses API.',
    );
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it.each(['non-streaming', 'streaming'] as const)(
    'omits hosted tool credentials from %s failures and traces',
    async (mode) => {
      const processor = new RecordingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const client = new FakeClient();
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
      const request = {
        input: 'u',
        modelSettings: {},
        outputType: 'text',
        handoffs: [],
        tracing: true,
        tools: [
          {
            type: 'hosted_tool',
            name: 'hosted_mcp',
            providerData: {
              type: 'mcp',
              server_label: 'weather',
              server_url: 'https://weather.example',
              authorization: 'synthetic-private-value',
            },
          },
        ],
      };
      const result = callModel(model, request, mode);
      await expect(result).rejects.toThrow(/Hosted tools are not supported/);
      await expect(result).rejects.not.toThrow(/synthetic-private-value/);
      expect(client.chat.completions.create).not.toHaveBeenCalled();
      expect(
        JSON.stringify(processor.spansEnded.map((span) => span.toJSON())),
      ).not.toContain('synthetic-private-value');
    },
  );

  it('rejects Programmatic Tool Calling before sending a request', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [
        {
          type: 'hosted_tool',
          name: 'programmatic_tool_calling',
          providerData: { type: 'programmatic_tool_calling' },
        },
      ],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      'Programmatic Tool Calling is only supported with the Responses API.',
    );
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it('rejects required toolChoice when no tools are available', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: { toolChoice: 'required' },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      'modelSettings.toolChoice="required" requires at least one available tool in Chat Completions mode.',
    );
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it('rejects named toolChoice when the tool is unavailable', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: { toolChoice: 'missing_tool' },
      tools: [
        {
          type: 'function',
          name: 'available_tool',
          description: 'Available tool.',
          parameters: { type: 'object', properties: {}, required: [] },
          strict: true,
        },
      ],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await expect(withTrace('t', () => model.getResponse(req))).rejects.toThrow(
      'modelSettings.toolChoice="missing_tool" does not match any available tool or handoff in Chat Completions mode.',
    );
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it('handles content and tool calls in the same message', async () => {
    const client = new FakeClient();
    const response = {
      id: 'r',
      choices: [
        {
          message: {
            content: 'hi',
            tool_calls: [
              {
                id: 'call1',
                type: 'function',
                function: { name: 'do', arguments: '{"a":1}' },
                extra: 'y',
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(response);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'u',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const result = await withTrace('t', () => model.getResponse(req));

    expect(result.output).toEqual([
      {
        id: 'r',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'hi',
            providerData: {
              tool_calls: [
                {
                  id: 'call1',
                  type: 'function',
                  function: { name: 'do', arguments: '{"a":1}' },
                  extra: 'y',
                },
              ],
            },
          },
        ],
      },
      {
        id: 'r',
        type: 'function_call',
        arguments: '{"a":1}',
        name: 'do',
        callId: 'call1',
        status: 'completed',
        providerData: {
          type: 'function',
          function: { name: 'do', arguments: '{"a":1}' },
          extra: 'y',
        },
      },
    ]);
  });

  it('uses correct response_format for different output types', async () => {
    const client = new FakeClient();
    const emptyResp = {
      id: 'r',
      choices: [{ message: {} }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as any;
    client.chat.completions.create.mockResolvedValue(emptyResp);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');

    // text
    await withTrace('t', () =>
      model.getResponse({
        input: 'u',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      } as any),
    );
    expect(
      client.chat.completions.create.mock.calls[0][0].response_format,
    ).toBeUndefined();

    const schema: SerializedOutputType = {
      type: 'json_schema',
      name: 'output',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          foo: { type: 'string' },
        },
        required: ['foo'],
        additionalProperties: false,
      },
    };
    await withTrace('t', () =>
      model.getResponse({
        input: 'u',
        modelSettings: {},
        tools: [],
        outputType: schema,
        handoffs: [],
        tracing: false,
      }),
    );
    expect(
      client.chat.completions.create.mock.calls[1][0].response_format,
    ).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'output',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            foo: { type: 'string' },
          },
          required: ['foo'],
          additionalProperties: false,
        },
      },
    });

    // json object via JsonSchemaDefinition
    const jsonOutput = {
      type: 'json_schema',
      name: 'o',
      strict: true,
      schema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    } as any;
    await withTrace('t', () =>
      model.getResponse({
        input: 'u',
        modelSettings: {},
        tools: [],
        outputType: jsonOutput,
        handoffs: [],
        tracing: false,
      } as any),
    );
    expect(
      client.chat.completions.create.mock.calls[2][0].response_format,
    ).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'o',
        strict: true,
        schema: jsonOutput.schema,
      },
    });
  });

  it.each(parallelToolCallRequestCases)(
    '$mode request with $toolSource tools and parallelToolCalls=$parallelToolCalls',
    async ({ mode, toolSource, parallelToolCalls }) => {
      const client = new FakeClient();
      const response = {
        id: 'r',
        choices: [{ message: { content: 'done' } }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      } as any;
      client.chat.completions.create.mockResolvedValue(
        mode === 'streaming'
          ? (async function* () {
              yield { id: 'c' } as any;
            })()
          : response,
      );

      const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
      const modelSettings =
        parallelToolCalls === undefined ? {} : { parallelToolCalls };
      const request: any = {
        input: 'u',
        modelSettings,
        tools: toolSource === 'function' ? [functionTool] : [],
        outputType: 'text',
        handoffs: toolSource === 'handoff' ? [handoffTool] : [],
        tracing: false,
      };

      await callModel(model, request, mode);

      expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
      const [requestData] = client.chat.completions.create.mock.calls[0];
      if (toolSource === 'none' || parallelToolCalls === undefined) {
        expect(requestData).not.toHaveProperty('parallel_tool_calls');
      } else {
        expect(requestData.parallel_tool_calls).toBe(parallelToolCalls);
      }
      if (toolSource === 'none') {
        expect(requestData.tools).toBeUndefined();
      } else {
        expect(requestData.tools).toHaveLength(1);
      }
    },
  );

  it.each(['non-streaming', 'streaming'] as const)(
    'omits providerData parallel_tool_calls without tools for %s requests',
    async (mode) => {
      const client = new FakeClient();
      const response = {
        id: 'r',
        choices: [{ message: { content: 'done' } }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      } as any;
      client.chat.completions.create.mockResolvedValue(
        mode === 'streaming'
          ? (async function* () {
              yield { id: 'c' } as any;
            })()
          : response,
      );

      const providerData = {
        parallel_tool_calls: true,
        custom_option: 'keep',
      };
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
      await callModel(
        model,
        {
          input: 'u',
          modelSettings: { providerData },
          tools: [],
          outputType: 'text',
          handoffs: [],
          tracing: false,
        },
        mode,
      );

      const [requestData] = client.chat.completions.create.mock.calls[0];
      expect(requestData).not.toHaveProperty('parallel_tool_calls');
      expect(requestData.custom_option).toBe('keep');
      expect(providerData).toEqual({
        parallel_tool_calls: true,
        custom_option: 'keep',
      });
    },
  );

  it.each(['non-streaming', 'streaming'] as const)(
    'preserves providerData parallel_tool_calls with providerData tools for %s requests',
    async (mode) => {
      const client = new FakeClient();
      const response = {
        id: 'r',
        choices: [{ message: { content: 'done' } }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      } as any;
      client.chat.completions.create.mockResolvedValue(
        mode === 'streaming'
          ? (async function* () {
              yield { id: 'c' } as any;
            })()
          : response,
      );

      const rawTools = [
        {
          type: 'function',
          function: {
            name: 'raw_lookup',
            description: 'Look up a record.',
            parameters: { type: 'object', properties: {} },
          },
        },
      ];
      const providerData = {
        tools: rawTools,
        parallel_tool_calls: true,
      };
      const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
      await callModel(
        model,
        {
          input: 'u',
          modelSettings: { providerData },
          tools: [],
          outputType: 'text',
          handoffs: [],
          tracing: false,
        },
        mode,
      );

      const [requestData] = client.chat.completions.create.mock.calls[0];
      expect(requestData.tools).toEqual(rawTools);
      expect(requestData.parallel_tool_calls).toBe(true);
      expect(providerData).toEqual({
        tools: rawTools,
        parallel_tool_calls: true,
      });
    },
  );

  it('preserves providerData parallel_tool_calls precedence with tools', async () => {
    const client = new FakeClient();
    client.chat.completions.create.mockResolvedValue({
      id: 'r',
      choices: [{ message: { content: 'done' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
    const providerData = { parallel_tool_calls: true };
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');

    await callModel(
      model,
      {
        input: 'u',
        modelSettings: { parallelToolCalls: false, providerData },
        tools: [functionTool],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      },
      'non-streaming',
    );

    const [requestData] = client.chat.completions.create.mock.calls[0];
    expect(requestData.parallel_tool_calls).toBe(true);
    expect(providerData).toEqual({ parallel_tool_calls: true });
  });

  it('getStreamedResponse propagates streamed events', async () => {
    const client = new FakeClient();
    async function* fakeStream() {
      yield { id: 'c' } as any;
    }
    client.chat.completions.create.mockResolvedValue(fakeStream());

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'hi',
      modelSettings: { preserveRawUsage: true },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };
    const events: any[] = [];
    await withTrace('t', async () => {
      for await (const e of model.getStreamedResponse(req)) {
        events.push(e);
      }
    });

    expect(client.chat.completions.create).toHaveBeenCalledWith(
      expect.objectContaining({ stream: true }),
      { headers: HEADERS, signal: undefined },
    );
    expect(convertChatCompletionsStreamToResponses).toHaveBeenCalled();
    expect(
      vi.mocked(convertChatCompletionsStreamToResponses).mock.calls[0]?.[2],
    ).toMatchObject({ strictFeatureValidation: false, preserveRawUsage: true });
    expect(events).toEqual([{ type: 'first' }, { type: 'second' }]);
  });

  it('propagates the request ID in a streamed response', async () => {
    vi.mocked(convertChatCompletionsStreamToResponses).mockImplementationOnce(
      async function* () {
        yield {
          type: 'response_done',
          response: {
            id: 'r',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            output: [],
          },
        } as any;
      },
    );

    const client = new FakeClient();
    async function* fakeStream() {
      yield { id: 'c' } as any;
    }
    const stream = fakeStream();
    const completionPromise = Promise.resolve(stream);
    const withResponse = vi.fn().mockResolvedValue({
      data: stream,
      request_id: 'req_streamed_456',
    });
    Object.assign(completionPromise, { withResponse });
    client.chat.completions.create.mockReturnValue(completionPromise);

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'hi',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };
    const events: any[] = [];

    await withTrace('t', async () => {
      for await (const event of model.getStreamedResponse(req)) {
        events.push(event);
      }
    });

    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(withResponse).toHaveBeenCalledTimes(1);
    const responseDone = events.find((event) => event.type === 'response_done');
    expect(responseDone?.response.requestId).toBe('req_streamed_456');
  });

  it('passes strict feature validation to the stream converter', async () => {
    const client = new FakeClient();
    async function* fakeStream() {
      yield { id: 'c' } as any;
    }
    client.chat.completions.create.mockResolvedValue(fakeStream());

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt', {
      strictFeatureValidation: true,
    });
    const req: any = {
      input: 'hi',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    await withTrace('t', async () => {
      for await (const _event of model.getStreamedResponse(req)) {
        // Consume the stream.
      }
    });

    expect(
      vi.mocked(convertChatCompletionsStreamToResponses).mock.calls[0]?.[2],
    ).toMatchObject({ strictFeatureValidation: true });
  });

  it('warns and ignores unsupported stream response features by default', async () => {
    const client = new FakeClient();
    async function* fakeStream() {
      yield { id: 'c' } as any;
    }
    client.chat.completions.create.mockResolvedValue(fakeStream());
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'hi',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      previousResponseId: 'resp_123',
      prompt: { promptId: 'pmpt_123' },
    };

    await withTrace('t', async () => {
      for await (const _event of model.getStreamedResponse(req)) {
        // Consume the stream.
      }
    });

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'server-managed conversation state',
    );
    expect(warnSpy.mock.calls[1]?.[0]).toContain('saved_prompts_deprecated');
    expect(
      client.chat.completions.create.mock.calls[0]?.[0],
    ).not.toHaveProperty('prompt');
    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('throws for unsupported stream response features in strict mode', async () => {
    const client = new FakeClient();
    const model = new OpenAIChatCompletionsModel(client as any, 'gpt', {
      strictFeatureValidation: true,
    });
    const req: any = {
      input: 'hi',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      conversationId: 'conv_123',
    };

    await expect(
      withTrace('t', async () => {
        for await (const _event of model.getStreamedResponse(req)) {
          // Consume the stream.
        }
      }),
    ).rejects.toThrow('server-managed conversation state');
    expect(client.chat.completions.create).not.toHaveBeenCalled();
  });

  it('populates usage from response_done event when initial usage is zero', async () => {
    // override the original implementation to add the response_done event.
    vi.mocked(convertChatCompletionsStreamToResponses).mockImplementationOnce(
      async function* () {
        yield { type: 'first' } as any;
        yield { type: 'second' } as any;
        yield {
          type: 'response_done',
          response: {
            usage: {
              inputTokens: 10,
              outputTokens: 5,
              totalTokens: 15,
              inputTokensDetails: { cached_tokens: 2 },
              outputTokensDetails: { reasoning_tokens: 3 },
            },
          },
        } as any;
      },
    );

    const client = new FakeClient();
    async function* fakeStream() {
      yield { id: 'c' } as any;
    }
    client.chat.completions.create.mockResolvedValue(fakeStream());

    const model = new OpenAIChatCompletionsModel(client as any, 'gpt');
    const req: any = {
      input: 'hi',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };
    const events: any[] = [];
    await withTrace('t', async () => {
      for await (const e of model.getStreamedResponse(req)) {
        events.push(e);
      }
    });

    expect(client.chat.completions.create).toHaveBeenCalledWith(
      expect.objectContaining({ stream: true }),
      { headers: HEADERS, signal: undefined },
    );
    expect(convertChatCompletionsStreamToResponses).toHaveBeenCalled();
    const responseDone = events.find((e) => e.type === 'response_done');
    expect(responseDone).toBeDefined();
    expect(responseDone.response.usage.totalTokens).toBe(15);
    expect(responseDone.response.requestId).toBeUndefined();
    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
  });
});
