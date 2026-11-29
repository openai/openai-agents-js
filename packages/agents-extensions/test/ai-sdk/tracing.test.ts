import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ReadableStream } from 'node:stream/web';
import type { LanguageModelV2CallOptions } from '@ai-sdk/provider';
import { z } from 'zod';
import {
  Agent,
  Runner,
  tool,
  setTraceProcessors,
  setTracingDisabled,
  withTrace,
  type Span,
  type Trace,
  type TracingProcessor,
  type ModelRequest,
  type ModelResponse,
} from '@openai/agents-core';
import { OpenAITracingExporter } from '@openai/agents';
import { AiSdkModel, aisdk } from '../../src/ai-sdk';
import { stubModel } from './fixtures';

class RecordingProcessor implements TracingProcessor {
  spans: Span<any>[] = [];
  async onTraceStart(_trace: Trace) {}
  async onTraceEnd(_trace: Trace) {}
  async onSpanStart(_span: Span<any>) {}
  async onSpanEnd(span: Span<any>) {
    this.spans.push(span);
  }
  async shutdown() {}
  async forceFlush() {}
}

beforeEach(() => {
  setTracingDisabled(false);
});
afterEach(() => {
  setTraceProcessors([]);
  setTracingDisabled(true);
  vi.unstubAllGlobals();
});

test.each([false, true])(
  'retains AI SDK reasoning for results and processors but omits it from OpenAI export (stream: %s)',
  async (stream) => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const model = new AiSdkModel(
      stubModel({
        async doGenerate() {
          return {
            content: [
              { type: 'reasoning', text: 'synthetic-output-thought' },
              { type: 'text', text: 'ordinary answer' },
            ],
            usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
            finishReason: 'stop',
            warnings: [],
          };
        },
        async doStream() {
          return {
            stream: ReadableStream.from([
              { type: 'reasoning-start', id: 'r1' },
              {
                type: 'reasoning-delta',
                id: 'r1',
                delta: 'synthetic-output-thought',
              },
              { type: 'reasoning-end', id: 'r1' },
              { type: 'text-start', id: 'text1' },
              { type: 'text-delta', id: 'text1', delta: 'ordinary answer' },
              { type: 'text-end', id: 'text1' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
              },
            ]),
          } as any;
        },
      }),
    );
    const request: ModelRequest = {
      input: [
        {
          type: 'reasoning',
          content: [{ type: 'input_text', text: 'synthetic-input-thought' }],
        },
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'ordinary prior answer' }],
        },
      ],
      modelSettings: {},
      tools: [],
      handoffs: [],
      outputType: 'text',
      tracing: true,
    };
    let output: ModelResponse['output'] | undefined;
    await withTrace('synthetic-ai-sdk', async () => {
      if (stream) {
        for await (const event of model.getStreamedResponse(request)) {
          if (event.type === 'response_done') output = event.response.output;
        }
      } else output = (await model.getResponse(request)).output;
    });
    const span = processor.spans.find(
      (item) => item.spanData.type === 'generation',
    )!;
    expect(span).toBeDefined();
    expect(span.spanData.tools).toBeUndefined();
    const before = structuredClone(span.toJSON());
    const originalOutput = structuredClone(output);
    expect(output?.map((item) => item.type)).toEqual(['reasoning', 'message']);
    expect(JSON.stringify(span.spanData.input)).toContain(
      'synthetic-input-thought',
    );
    expect(JSON.stringify(span.spanData.output)).toContain(
      'synthetic-output-thought',
    );
    await new OpenAITracingExporter({ apiKey: 'synthetic-key' }).export([span]);
    const body = fetchMock.mock.calls[0][1].body;
    expect(body).not.toContain('synthetic-input-thought');
    expect(body).not.toContain('synthetic-output-thought');
    const sent = JSON.parse(body).data[0].span_data;
    expect(sent.output.map((item: any) => item.type)).toEqual(['message']);
    expect(body).toContain('ordinary prior answer');
    expect(body).toContain('ordinary answer');
    expect(sent.usage).toMatchObject({ input_tokens: 2, output_tokens: 3 });
    expect(span.toJSON()).toEqual(before);
    expect(output).toEqual(originalOutput);
    await new OpenAITracingExporter({
      apiKey: 'synthetic-key',
      endpoint: 'https://example.test/ingest',
    }).export([span]);
    expect(fetchMock.mock.calls[1][1].body).toContain(
      'synthetic-input-thought',
    );
    expect(fetchMock.mock.calls[1][1].body).toContain(
      'synthetic-output-thought',
    );
  },
);

test.each([
  [false, 'full'],
  [true, 'full'],
  [false, 'redacted'],
  [true, 'redacted'],
  [false, 'disabled'],
  [true, 'disabled'],
] as const)(
  'captures the tools offered by aisdk() only with sensitive tracing (stream: %s, tracing: %s)',
  async (stream, tracing) => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    let offered: LanguageModelV2CallOptions['tools'];
    // Capture the provider boundary, including changes a provider can make in place.
    const receive = ({ tools }: LanguageModelV2CallOptions) => {
      offered = structuredClone(tools);
      const weather = tools?.[0];
      if (weather?.type === 'function') weather.inputSchema.properties = {};
    };
    const model = aisdk(
      stubModel({
        async doGenerate(options) {
          receive(options);
          return {
            content: [{ type: 'text', text: 'ok' }],
            usage,
            finishReason: 'stop',
            warnings: [],
          };
        },
        async doStream(options) {
          receive(options);
          return {
            stream: ReadableStream.from([
              { type: 'text-start', id: 't1' },
              { type: 'text-delta', id: 't1', delta: 'ok' },
              { type: 'text-end', id: 't1' },
              { type: 'finish', finishReason: 'stop', usage },
            ]),
          } as any;
        },
      }),
    );
    const agent = new Agent({
      name: 'Weather',
      model,
      tools: [
        tool({
          name: 'get_weather',
          description: 'synthetic-tool-description',
          parameters: z.object({ city: z.string() }),
          execute: async () => 'sunny',
        }),
      ],
      handoffs: [new Agent({ name: 'billing', model })],
    });
    const runner = new Runner({
      tracingDisabled: tracing === 'disabled',
      traceIncludeSensitiveData: tracing !== 'redacted',
    });
    if (stream) {
      const result = await runner.run(agent, 'hi', { stream: true });
      await result.completed;
    } else await runner.run(agent, 'hi');
    expect(offered).toMatchObject([
      { name: 'get_weather', inputSchema: { required: ['city'] } },
      { name: 'transfer_to_billing' },
    ]);
    if (tracing === 'disabled') {
      expect(processor.spans).toHaveLength(0);
      return;
    }
    const span = processor.spans.find(
      (item) => item.spanData.type === 'generation',
    )!;
    const expected = tracing === 'full' ? offered : undefined;
    expect(span.spanData.tools).toEqual(expected);

    await new OpenAITracingExporter({ apiKey: 'synthetic-key' }).export([span]);
    const hosted = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(hosted.data[0].span_data).not.toHaveProperty('tools');
    await new OpenAITracingExporter({
      apiKey: 'synthetic-key',
      endpoint: 'https://example.test/ingest',
    }).export([span]);
    const custom = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(custom.data[0].span_data.tools).toEqual(expected);
  },
);

test.each([false, true])(
  'records the final providerData tools even if dispatch fails (stream: %s)',
  async (stream) => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    const error = new Error('synthetic provider failure');
    const fail = async () => {
      throw error;
    };
    const model = aisdk(stubModel({ doGenerate: fail, doStream: fail }));
    const tools = [
      {
        type: 'function',
        name: 'override',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
    const agent = new Agent({
      name: 'Weather',
      model,
      modelSettings: { providerData: { tools } },
    });
    const runner = new Runner();
    if (stream) {
      const result = await runner.run(agent, 'hi', { stream: true });
      await expect(result.completed).rejects.toBe(error);
    } else {
      await expect(runner.run(agent, 'hi')).rejects.toBe(error);
    }
    const span = processor.spans.find(
      (item) => item.spanData.type === 'generation',
    )!;
    expect(span.spanData.tools).toEqual(tools);
  },
);

test('keeps tools off globally disabled spans across SDK copies in both call modes', async () => {
  setTracingDisabled(true);
  // Reload the adapter and its core classes while retaining the shared trace provider.
  vi.resetModules();
  const { aisdk: freshAisdk } = await import('../../src/ai-sdk');
  const { getCurrentSpan } = await import('@openai/agents-core');
  const observed: unknown[] = [];
  const inspect = () => {
    const span = getCurrentSpan();
    expect(span?.toJSON()).toBeNull();
    observed.push(span?.spanData.tools);
  };
  const model = freshAisdk(
    stubModel({
      async doGenerate() {
        inspect();
        return {
          content: [],
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          finishReason: 'stop',
          warnings: [],
        };
      },
      async doStream() {
        inspect();
        return { stream: ReadableStream.from([]) } as any;
      },
    }),
  );
  const request: ModelRequest = {
    input: 'hi',
    modelSettings: {
      providerData: {
        tools: [
          {
            type: 'function',
            name: 'private_tool',
            inputSchema: { type: 'object' },
          },
        ],
      },
    },
    tools: [],
    handoffs: [],
    outputType: 'text',
    tracing: true,
  };
  await withTrace('disabled', async () => {
    await model.getResponse(request);
    for await (const _ of model.getStreamedResponse(request)) {
      // Drain the stream.
    }
  });
  expect(observed).toEqual([undefined, undefined]);
});
