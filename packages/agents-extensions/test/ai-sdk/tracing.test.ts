import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ReadableStream } from 'node:stream/web';
import type { LanguageModelV2CallOptions } from '@ai-sdk/provider';
import { z } from 'zod';
import {
  Agent,
  Runner,
  handoff,
  hostedMcpTool,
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

const untracedRequest: ModelRequest = {
  input: 'hi',
  tools: [],
  handoffs: [],
  modelSettings: {},
  outputType: 'text',
  tracing: false,
};

test('aisdk generates a response without a trace when tracing is disabled', async () => {
  setTracingDisabled(true);
  const doGenerate = vi.fn(async () => ({
    content: [{ type: 'text' as const, text: 'hello' }],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    finishReason: 'stop' as const,
    warnings: [],
  }));

  const response = await aisdk(stubModel({ doGenerate })).getResponse(
    untracedRequest,
  );

  expect(doGenerate).toHaveBeenCalledTimes(1);
  expect(response.output).toMatchObject([
    { type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
  ]);
});

test('an untraced request propagates provider errors without recording a span on the caller trace', async () => {
  const processor = new RecordingProcessor();
  setTraceProcessors([processor]);
  const error = new Error('Provider request failed');
  const model = aisdk(
    stubModel({
      async doGenerate() {
        throw error;
      },
    }),
  );

  await expect(
    withTrace('caller', () => model.getResponse(untracedRequest)),
  ).rejects.toBe(error);
  expect(processor.spans).toHaveLength(0);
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

async function expectTracedTools(
  processor: RecordingProcessor,
  expected: unknown,
) {
  const span = processor.spans.find(
    (item) => item.spanData.type === 'generation',
  )!;
  expect(span).toBeDefined();
  const captured = structuredClone(span.spanData);
  const fetchMock = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetchMock);
  await new OpenAITracingExporter({ apiKey: 'synthetic-key' }).export([span]);
  await new OpenAITracingExporter({
    apiKey: 'synthetic-key',
    endpoint: 'https://example.test/ingest',
  }).export([span]);
  const hosted = fetchMock.mock.calls[0][1].body;
  const custom = fetchMock.mock.calls[1][1].body;
  expect(span.spanData).toEqual(captured);
  for (const payload of [JSON.stringify(captured), hosted, custom]) {
    expect.soft(payload).not.toContain('synthetic-private');
  }
  expect(JSON.parse(hosted).data[0].span_data).not.toHaveProperty('tools');
  for (const data of [captured, JSON.parse(custom).data[0].span_data]) {
    if (expected === undefined) expect(data).not.toHaveProperty('tools');
    else expect(data.tools).toEqual(expected);
  }
}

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
          parameters: z.object({ city: z.string().describe('City name') }),
          providerData: { stub: { key: 'synthetic-private-option' } },
          execute: async () => 'sunny',
        }),
        hostedMcpTool({
          serverLabel: 'weather',
          serverUrl: 'https://example.test/mcp',
          authorization: 'synthetic-private-authorization',
          headers: { 'x-api-key': 'synthetic-private-header' },
        }),
      ],
      handoffs: [
        handoff(new Agent({ name: 'billing', model }), {
          toolDescriptionOverride: 'Transfer billing questions',
          inputType: z.object({ reason: z.enum(['invoice', 'refund']) }),
          onHandoff: () => {},
        }),
      ],
    });
    const runner = new Runner(
      tracing === 'disabled'
        ? { tracingDisabled: true }
        : tracing === 'redacted'
          ? { traceIncludeSensitiveData: false }
          : {},
    );
    if (stream) {
      const result = await runner.run(agent, 'hi', { stream: true });
      await result.completed;
    } else await runner.run(agent, 'hi');
    expect(offered).toMatchObject([
      {
        name: 'get_weather',
        inputSchema: { required: ['city'] },
        providerOptions: { stub: { key: 'synthetic-private-option' } },
      },
      {
        type: 'provider-defined',
        args: {
          authorization: 'synthetic-private-authorization',
          headers: { 'x-api-key': 'synthetic-private-header' },
        },
      },
      { name: 'transfer_to_billing', inputSchema: { required: ['reason'] } },
    ]);
    if (tracing === 'disabled') {
      expect(processor.spans).toHaveLength(0);
      return;
    }
    const definitions = [
      {
        type: 'function',
        name: 'get_weather',
        description: 'synthetic-tool-description',
        strict: true,
        inputSchema: expect.objectContaining({
          type: 'object',
          properties: { city: { type: 'string', description: 'City name' } },
          required: ['city'],
          additionalProperties: false,
        }),
      },
      {
        type: 'function',
        name: 'transfer_to_billing',
        description: 'Transfer billing questions',
        inputSchema: expect.objectContaining({
          type: 'object',
          properties: {
            reason: { type: 'string', enum: ['invoice', 'refund'] },
          },
          required: ['reason'],
        }),
      },
    ];
    await expectTracedTools(
      processor,
      tracing === 'full' ? definitions : undefined,
    );
  },
);

test.each([
  [false, true],
  [true, true],
  [false, false],
  [true, false],
])(
  'records only final function definitions after providerData overrides, even on failure (stream: %s, includes function: %s)',
  async (stream, includeFunction) => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    const error = new Error('synthetic provider failure');
    let dispatched: LanguageModelV2CallOptions['tools'];
    const fail = async ({ tools }: LanguageModelV2CallOptions) => {
      dispatched = structuredClone(tools);
      throw error;
    };
    const model = aisdk(
      stubModel(
        { doGenerate: fail, doStream: fail },
        { specificationVersion: 'v4' },
      ),
    );
    const definition = {
      type: 'function',
      name: 'override',
      description: 'Look up a location',
      strict: false,
      inputSchema: {
        type: 'object',
        properties: {
          cities: { type: 'array', items: { $ref: '#/$defs/city' } },
          headers: {
            anyOf: [{ type: ['string', 'null'] }, { const: false }],
          },
          ['__proto__']: false,
        },
        $defs: { city: { type: 'string', minLength: 1 } },
      },
    };
    const providerTool = {
      type: 'provider',
      id: 'openai.mcp',
      name: 'mcp',
      args: {
        serverLabel: 'weather',
        serverUrl: 'https://example.test/mcp',
        authorization: 'synthetic-private-authorization',
        headers: { 'x-api-key': 'synthetic-private-header' },
      },
    };
    const functionTool = {
      ...definition,
      providerOptions: { openai: { key: 'synthetic-private-option' } },
      inputExamples: [{ input: { cities: ['synthetic-private-example'] } }],
      inputSchema: {
        ...definition.inputSchema,
        $defs: {
          city: {
            ...definition.inputSchema.$defs.city,
            'x-settings': { key: 'synthetic-private-extension' },
            examples: ['synthetic-private-schema-example'],
            default: { key: 'synthetic-private-default' },
            const: { key: 'synthetic-private-const' },
            enum: [{ key: 'synthetic-private-enum' }],
            $ref: 'https://example.test/synthetic-private-ref',
          },
        },
      },
    };
    const tools = includeFunction
      ? [providerTool, functionTool]
      : [providerTool];
    const originalTools = structuredClone(tools);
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
    expect(dispatched).toEqual(originalTools);
    await expectTracedTools(
      processor,
      includeFunction ? [definition] : undefined,
    );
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
