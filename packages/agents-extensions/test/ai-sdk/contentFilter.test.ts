import { describe, expect, test } from 'vitest';
import { Agent, ModelRefusalError, Runner } from '@openai/agents';
import { ReadableStream } from 'node:stream/web';
import { AiSdkModel } from '../../src/ai-sdk/index';
import { stubModel } from './fixtures';

// Anthropic on Amazon Bedrock reports a safety block only through the finish reason.
const VERSIONS = {
  v2: {
    finishReason: 'content-filter',
    usage: { inputTokens: 3, outputTokens: 0, totalTokens: 3 },
  },
  v3: {
    finishReason: { unified: 'content-filter', raw: 'content_filtered' },
    usage: {
      inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    },
  },
} as const;

function contentFilterModel(
  version: keyof typeof VERSIONS,
  { text, reasoning }: { text?: string; reasoning?: string } = {},
) {
  const { finishReason, usage } = VERSIONS[version];
  let calls = 0;
  const model = new AiSdkModel(
    stubModel(
      {
        async doGenerate() {
          calls++;
          return {
            content: [
              ...(reasoning ? [{ type: 'reasoning', text: reasoning }] : []),
              ...(text !== undefined ? [{ type: 'text', text }] : []),
            ],
            finishReason,
            usage,
            response: { id: `resp_${calls}` },
            providerMetadata: {},
            warnings: [],
          } as any;
        },
        async doStream() {
          calls++;
          const parts = [
            ...(reasoning
              ? [
                  { type: 'reasoning-start', id: 'r0' },
                  { type: 'reasoning-delta', id: 'r0', delta: reasoning },
                  { type: 'reasoning-end', id: 'r0' },
                ]
              : []),
            ...(text !== undefined
              ? [{ type: 'text-delta', id: '0', delta: text }]
              : []),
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
  );
  return { model, calls: () => calls };
}

async function runAgent(model: AiSdkModel, stream: boolean) {
  const agent = new Agent({ name: 'Filtered', model });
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
  ] as const)(
    'ends an empty content-filtered turn with a refusal (%s, stream=%s)',
    async (version, stream) => {
      const { model, calls } = contentFilterModel(version);

      await expect(runAgent(model, stream)).rejects.toThrow(
        new ModelRefusalError(
          "Response withheld by the provider's content filter.",
        ).message,
      );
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

  test('replaces the empty first text delta that OpenAI chat models stream', async () => {
    const { model, calls } = contentFilterModel('v3', { text: '' });
    let refusedOutput: unknown[] = [];
    const result = await new Runner({ tracingDisabled: true }).run(
      new Agent({ name: 'Filtered', model }),
      'Tell me something.',
      {
        stream: true,
        errorHandlers: {
          modelRefusal: ({ runData }) => {
            refusedOutput = runData.output;
            return { finalOutput: 'Blocked.' };
          },
        },
      },
    );
    for await (const _event of result.toStream()) {
      // Drain the stream so the run finishes.
    }
    await result.completed;

    expect(result.finalOutput).toBe('Blocked.');
    expect(refusedOutput).toEqual([
      expect.objectContaining({
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'refusal',
            refusal: "Response withheld by the provider's content filter.",
          },
        ],
      }),
    ]);
    expect(calls()).toBe(1);
  });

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
});
