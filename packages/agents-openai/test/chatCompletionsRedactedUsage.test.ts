import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OpenAI from 'openai';
import {
  Agent,
  ModelBehaviorError,
  RunContext,
  Runner,
  setTraceProcessors,
  setTracingDisabled,
  type Span,
  type TracingProcessor,
} from '@openai/agents-core';
import { OpenAIChatCompletionsModel } from '../src/openaiChatCompletionsModel';
import { OpenAITracingExporter } from '../src/openaiTracingExporter';

const privateDetail = 'synthetic-private-token-detail';
const privateTotal = 'synthetic-private-token-total';
const usageWithoutTotal = {
  prompt_tokens: 11,
  completion_tokens: 7,
  prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 4 },
  completion_tokens_details: { reasoning_tokens: 2 },
};
const usages = [
  { name: 'missing total', value: usageWithoutTotal },
  {
    name: 'nonnumeric details',
    value: {
      ...usageWithoutTotal,
      total_tokens: 18,
      prompt_tokens_details: {
        cached_tokens: { note: privateDetail },
        cache_write_tokens: 4,
      },
      completion_tokens_details: { reasoning_tokens: privateDetail },
    },
  },
  {
    name: 'nonnumeric total',
    value: { ...usageWithoutTotal, total_tokens: privateTotal },
  },
];
const scenarios = [
  { name: 'response', stream: false, failure: false, empty: false },
  { name: 'no choices', stream: false, failure: true, empty: true },
  { name: 'truncated response', stream: false, failure: true, empty: false },
  { name: 'stream', stream: true, failure: false, empty: false },
  { name: 'truncated stream', stream: true, failure: true, empty: false },
];

describe('Chat Completions usage privacy through the stock exporter', () => {
  beforeEach(() => {
    setTraceProcessors([]);
    setTracingDisabled(false);
  });
  afterEach(() => {
    setTraceProcessors([]);
    setTracingDisabled(true);
    vi.unstubAllGlobals();
  });

  for (const scenario of scenarios) {
    for (const usage of usages) {
      it.each([false, true, 'disabled'] as const)(
        `${scenario.name}, ${usage.name}, capture=%s`,
        async (capture) => {
          const spans: Span<any>[] = [];
          const processor: TracingProcessor = {
            async onTraceStart() {},
            async onTraceEnd() {},
            async onSpanStart() {},
            async onSpanEnd(span) {
              spans.push(span);
            },
            async shutdown() {},
            async forceFlush() {},
          };
          setTraceProcessors([processor]);

          // Serve JSON/SSE to the real OpenAI client; no model/converter mocks.
          const message = {
            role: 'assistant',
            content: scenario.failure ? null : 'ordinary answer',
          };
          const finishReason = scenario.failure ? 'length' : 'stop';
          const modelFetch = vi.fn(async () => {
            if (!scenario.stream) {
              return Response.json({
                id: 'synthetic-completion',
                object: 'chat.completion',
                created: 0,
                model: 'synthetic-model',
                choices: scenario.empty
                  ? []
                  : [{ index: 0, message, finish_reason: finishReason }],
                usage: usage.value,
              });
            }
            const chunks = [
              { choices: [{ index: 0, delta: message }] },
              {
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
              },
              { choices: [], usage: usage.value },
            ];
            const body = chunks
              .map(
                (chunk) =>
                  `data: ${JSON.stringify({
                    id: 'synthetic-completion',
                    object: 'chat.completion.chunk',
                    created: 0,
                    model: 'synthetic-model',
                    ...chunk,
                  })}\n\n`,
              )
              .join('');
            return new Response(`${body}data: [DONE]\n\n`, {
              headers: { 'content-type': 'text/event-stream' },
            });
          });
          const exporterFetch = vi.fn(async () => new Response(null));
          vi.stubGlobal('fetch', exporterFetch);
          const context = new RunContext();
          const runner = new Runner({
            model: new OpenAIChatCompletionsModel(
              new OpenAI({ apiKey: 'synthetic-key', fetch: modelFetch }),
              'synthetic-model',
            ),
            modelSettings: { preserveRawUsage: true },
            traceIncludeSensitiveData: capture === true,
            tracingDisabled: capture === 'disabled',
          });
          const agent = new Agent({ name: 'Synthetic' });
          const run = async () => {
            if (scenario.stream) {
              const result = await runner.run(agent, 'ordinary prompt', {
                context,
                stream: true,
              });
              await result.completed;
              return result.finalOutput;
            }
            return (await runner.run(agent, 'ordinary prompt', { context }))
              .finalOutput;
          };
          const invalidStream =
            scenario.name === 'stream' && usage.name === 'nonnumeric total';
          if (invalidStream) {
            // Completed stream usage already requires numeric totals on main.
            await expect(run()).rejects.toHaveProperty('name', 'ZodError');
          } else if (scenario.failure) {
            await expect(run()).rejects.toBeInstanceOf(ModelBehaviorError);
          } else {
            await expect(run()).resolves.toBe('ordinary answer');
          }
          expect(modelFetch).toHaveBeenCalledTimes(1);
          // Assert original accounting independently of the trace-only filter.
          expect(context.usage).toMatchObject(
            invalidStream
              ? {
                  requests: 0,
                  inputTokens: 0,
                  outputTokens: 0,
                  totalTokens: 0,
                  inputTokensDetails: [],
                  outputTokensDetails: [],
                }
              : {
                  requests: 1,
                  inputTokens: 11,
                  outputTokens: 7,
                  totalTokens:
                    usage.name === 'nonnumeric total' ? `0${privateTotal}` : 18,
                  inputTokensDetails: [usage.value.prompt_tokens_details],
                  outputTokensDetails: [usage.value.completion_tokens_details],
                },
          );
          const generation = spans.find(
            (span) => span.spanData.type === 'generation',
          );
          if (capture === 'disabled') {
            expect(spans).toEqual([]);
          } else {
            expect(generation).toBeDefined();
          }
          const beforeExport = structuredClone(
            spans.map((span) => span.toJSON()),
          );
          await new OpenAITracingExporter({ apiKey: 'synthetic-key' }).export(
            spans,
          );
          expect(spans.map((span) => span.toJSON())).toEqual(beforeExport);
          if (capture === 'disabled') {
            expect(exporterFetch).not.toHaveBeenCalled();
            return;
          }
          expect(exporterFetch).toHaveBeenCalledTimes(1);
          const [, init] = exporterFetch.mock.calls[0] as unknown as [
            string,
            RequestInit,
          ];
          const wire = JSON.parse(init.body as string);
          const sent = wire.data.find(
            (item: any) => item.id === generation!.spanId,
          );
          expect(sent).toBeDefined();
          const task = wire.data.find(
            (item: any) => item.span_data.data?.sdk_span_type === 'task',
          );
          if (!invalidStream) {
            expect(task.span_data.data.usage).toMatchObject({
              input_tokens: 11,
              output_tokens: 7,
              requests: 1,
              cached_input_tokens: usage.name === 'nonnumeric details' ? 0 : 3,
              cache_write_input_tokens: 4,
            });
            if (usage.name === 'nonnumeric total') {
              expect(task.span_data.data.usage).not.toHaveProperty(
                'total_tokens',
              );
            } else {
              expect(task.span_data.data.usage.total_tokens).toBe(18);
            }
          }
          if (capture === false) {
            expect(JSON.stringify(wire)).not.toContain(privateDetail);
            expect(JSON.stringify(wire)).not.toContain(privateTotal);
            expect(sent.span_data).not.toHaveProperty('input');
            expect(sent.span_data).not.toHaveProperty('output');
          } else {
            expect(sent.span_data).toHaveProperty('input');
            if (!invalidStream && usage.name === 'nonnumeric details') {
              expect(JSON.stringify(wire)).toContain(privateDetail);
            }
            if (!invalidStream && usage.name === 'nonnumeric total') {
              expect(JSON.stringify(wire)).toContain(privateTotal);
            }
          }
          if (scenario.failure) {
            expect(sent.span_data.usage).toMatchObject({
              input_tokens: 11,
              output_tokens: 7,
              details: { requests: 1 },
            });
            const details = sent.span_data.usage.details;
            if (usage.name !== 'nonnumeric total' || capture === true) {
              const expectedTotal =
                usage.name === 'nonnumeric total' ? privateTotal : 18;
              expect(generation?.spanData.usage.total_tokens).toEqual(
                expectedTotal,
              );
              expect(details.total_tokens).toEqual(expectedTotal);
            } else {
              expect(details).not.toHaveProperty('total_tokens');
            }
            expect(details.input_tokens_details).toEqual(
              capture === false && usage.name === 'nonnumeric details'
                ? { cache_write_tokens: 4 }
                : usage.value.prompt_tokens_details,
            );
            expect(details.output_tokens_details).toEqual(
              capture === false && usage.name === 'nonnumeric details'
                ? {}
                : usage.value.completion_tokens_details,
            );
          }
        },
      );
    }
  }
});
