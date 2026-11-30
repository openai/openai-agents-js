import { describe, expect, test, vi } from 'vitest';
import {
  Agent,
  MaxTurnsExceededError,
  ModelRefusalError,
  Runner,
  type RunErrorHandlers,
  tool,
} from '@openai/agents';
import { ReadableStream } from 'node:stream/web';
import { AiSdkModel, type AiSdkModelOptions } from '../../src/ai-sdk/index';
import { stubModel } from './fixtures';
import { z } from 'zod';

// Anthropic on Amazon Bedrock reports a safety block only through the finish reason.
const unified = {
  finishReason: { unified: 'content-filter', raw: 'content_filtered' },
  usage: {
    inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  },
} as const;
const VERSIONS = {
  v2: {
    finishReason: 'content-filter',
    usage: { inputTokens: 3, outputTokens: 0, totalTokens: 3 },
  },
  v3: unified,
  v4: unified,
} as const;

const providerMetadata = { stub: { traceId: 'trace_1' } };
const refusal = "Response withheld by the provider's content filter.";

function contentFilterModel(
  version: keyof typeof VERSIONS,
  {
    text,
    reasoning,
    toolCall = false,
    finishReason = VERSIONS[version].finishReason,
    transformOutputText,
  }: {
    text?: string;
    reasoning?: string;
    toolCall?: boolean;
    finishReason?: string | { unified: string; raw: string };
  } & AiSdkModelOptions = {},
) {
  const { usage } = VERSIONS[version];
  let calls = 0;
  const call = {
    type: 'tool-call',
    toolCallId: 'call_1',
    toolName: 'lookup',
    input: '{}',
  };
  function nextTurn() {
    calls++;
    const useTool = toolCall && calls === 1;
    return {
      responseText: toolCall && !useTool ? 'Done.' : text,
      toolCalls: useTool ? [call] : [],
    };
  }
  const model = new AiSdkModel(
    stubModel(
      {
        async doGenerate() {
          const { responseText, toolCalls } = nextTurn();
          return {
            content: [
              ...(reasoning ? [{ type: 'reasoning', text: reasoning }] : []),
              ...(responseText !== undefined
                ? [{ type: 'text', text: responseText }]
                : []),
              ...toolCalls,
            ],
            finishReason,
            usage,
            response: { id: `resp_${calls}` },
            providerMetadata,
            warnings: [],
          } as any;
        },
        async doStream() {
          const { responseText, toolCalls } = nextTurn();
          const parts = [
            ...(reasoning
              ? [
                  { type: 'reasoning-start', id: 'r0' },
                  { type: 'reasoning-delta', id: 'r0', delta: reasoning },
                  { type: 'reasoning-end', id: 'r0' },
                ]
              : []),
            ...(responseText !== undefined
              ? [{ type: 'text-delta', id: '0', delta: responseText }]
              : []),
            ...toolCalls,
            { type: 'response-metadata', id: `resp_${calls}` },
            { type: 'finish', finishReason, usage },
          ];
          return {
            stream: ReadableStream.from(
              (async function* () {
                yield* parts;
              })(),
            ),
          } as any;
        },
      },
      { specificationVersion: version },
    ),
    { transformOutputText },
  );
  return { model, calls: () => calls };
}

async function runAgent(
  model: AiSdkModel,
  stream: boolean,
  tools: ReturnType<typeof tool>[] = [],
) {
  const agent = new Agent({ name: 'Filtered', model, tools });
  const runner = new Runner({ tracingDisabled: true });
  if (!stream) {
    return await runner.run(agent, 'Tell me something.');
  }
  const result = await runner.run(agent, 'Tell me something.', {
    stream: true,
  });
  for await (const _event of result.toStream()) {
    // Drain the stream so the run finishes.
  }
  await result.completed;
  if (result.error) {
    throw result.error;
  }
  return result;
}

describe('AI SDK content-filter finish reason', () => {
  test.each([
    ['v2', false],
    ['v2', true],
    ['v3', false],
    ['v3', true],
    ['v4', false],
    ['v4', true],
  ] as const)(
    'ends an empty content-filtered turn with a refusal (%s, stream=%s)',
    async (version, stream) => {
      const { model, calls } = contentFilterModel(version);

      const run = runAgent(model, stream);
      await expect(run).rejects.toBeInstanceOf(ModelRefusalError);
      await expect(run).rejects.toMatchObject({
        refusal,
        state: {
          usage: {
            requests: 1,
            inputTokens: 3,
            outputTokens: 0,
            totalTokens: 3,
          },
        },
      });
      expect(calls()).toBe(1);
    },
  );

  test.each([false, true])(
    'ends a content-filtered turn that only reasoned with a refusal (stream=%s)',
    async (stream) => {
      const { model, calls } = contentFilterModel('v3', {
        reasoning: 'Thinking about the request.',
      });

      await expect(runAgent(model, stream)).rejects.toBeInstanceOf(
        ModelRefusalError,
      );
      expect(calls()).toBe(1);
    },
  );

  test.each([false, true])(
    'routes empty text to the refusal handler and preserves reasoning and message metadata (stream=%s)',
    async (stream) => {
      const reasoning = 'Thinking about the request.';
      const { model, calls } = contentFilterModel('v3', {
        text: '',
        reasoning,
      });
      const agent = new Agent({
        name: 'Filtered',
        model,
        outputType: z.object({ answer: z.string() }),
      });
      const runner = new Runner({ tracingDisabled: true });
      let refusedOutput: unknown[] = [];
      const invalidFinalOutput = vi.fn(() => ({
        finalOutput: { answer: 'Invalid.' },
      }));
      const errorHandlers: RunErrorHandlers<undefined, typeof agent> = {
        modelRefusal: ({ runData }) => {
          refusedOutput = runData.output;
          return { finalOutput: { answer: 'Blocked.' } };
        },
        invalidFinalOutput,
      };
      const result = stream
        ? await runner.run(agent, 'Tell me something.', {
            stream: true,
            errorHandlers,
          })
        : await runner.run(agent, 'Tell me something.', { errorHandlers });
      if ('toStream' in result) {
        const rawParts = [];
        for await (const event of result.toStream()) {
          if (
            event.type === 'raw_model_stream_event' &&
            event.data.type === 'model'
          ) {
            rawParts.push(event.data.event);
          }
        }
        await result.completed;
        expect(rawParts).toContainEqual({ type: 'finish', ...unified });
      }

      expect(result.finalOutput).toEqual({ answer: 'Blocked.' });
      expect(invalidFinalOutput).not.toHaveBeenCalled();
      expect(refusedOutput).toMatchObject([
        {
          type: 'reasoning',
          content: [{ type: 'input_text', text: reasoning }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'refusal', refusal }],
          ...(stream ? { id: '0' } : {}),
          providerData: {
            responseId: 'resp_1',
            ...(stream ? {} : providerMetadata),
          },
        },
      ]);
      expect(calls()).toBe(1);
    },
  );

  test('keeps the generated finish reason across an async text transform', async () => {
    const finishReason = { unified: 'content-filter', raw: 'blocked' };
    const { model, calls } = contentFilterModel('v3', {
      text: '',
      finishReason,
      async transformOutputText(text) {
        await Promise.resolve();
        finishReason.unified = 'stop';
        return text;
      },
    });

    await expect(runAgent(model, false)).rejects.toBeInstanceOf(
      ModelRefusalError,
    );
    expect(calls()).toBe(1);
  });

  test.each([false, true])(
    'keeps usable output transformed from empty text (stream=%s)',
    async (stream) => {
      const { model, calls } = contentFilterModel('v3', {
        text: '',
        transformOutputText: (text) => text || 'Fallback answer.',
      });

      const result = await runAgent(model, stream);

      expect(result.finalOutput).toBe('Fallback answer.');
      expect(calls()).toBe(1);
    },
  );

  test.each([false, true])(
    'keeps text that a content-filtered turn still produced (stream=%s)',
    async (stream) => {
      const { model, calls } = contentFilterModel('v2', {
        text: 'Partial answer.',
      });

      const result = await runAgent(model, stream);

      expect(result.finalOutput).toBe('Partial answer.');
      expect(calls()).toBe(1);
    },
  );

  test.each([false, true])(
    'keeps tool calls from a content-filtered turn (stream=%s)',
    async (stream) => {
      const { model, calls } = contentFilterModel('v4', { toolCall: true });
      const execute = vi.fn(async () => 'Found.');
      const result = await runAgent(model, stream, [
        tool({
          name: 'lookup',
          description: 'Look up a value.',
          parameters: z.object({}),
          execute,
        }),
      ]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(result.finalOutput).toBe('Done.');
      expect(calls()).toBe(2);
    },
  );

  test.each([false, true])(
    'keeps existing behavior for empty length-limited turns (stream=%s)',
    async (stream) => {
      const { model, calls } = contentFilterModel('v4', {
        finishReason: { unified: 'length', raw: 'max_tokens' },
      });
      await expect(runAgent(model, stream)).rejects.toBeInstanceOf(
        MaxTurnsExceededError,
      );
      expect(calls()).toBe(10);
    },
  );
});
