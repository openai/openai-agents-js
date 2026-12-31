import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  InputGuardrailTripwireTriggered,
  MemorySession,
  Runner,
  setTracingDisabled,
  user,
  type InputGuardrail,
} from '../src';
import { SandboxAgent } from '../src/sandbox';
import {
  assistantMessage,
  scriptedSandboxSession,
  ScriptedModel,
} from '../src/testing';

beforeAll(() => setTracingDisabled(true));

const items = [{ type: 'message', role: 'user', content: 'hello' }];
const reportInput: InputGuardrail['execute'] = async ({ input }) => ({
  tripwireTriggered: false,
  outputInfo: input,
});

describe.each([false, true])(
  'initial guardrail input (stream=%s)',
  (stream) => {
    it.each([
      { format: undefined, expected: 'hello' },
      { format: 'preserve', expected: 'hello' },
      { format: 'input_items', expected: items },
    ] as const)(
      'passes $format input to runner and agent checks',
      async ({ format, expected }) => {
        const model = new ScriptedModel([[assistantMessage('done')]]);
        const agent = new Agent({
          name: 'Agent',
          model,
          inputGuardrails: [{ name: 'parallel', execute: reportInput }],
        });
        const runner = new Runner({
          inputGuardrailInputFormat: format,
          inputGuardrails: [
            { name: 'blocking', runInParallel: false, execute: reportInput },
            {
              name: 'consume local copy',
              execute: async ({ input }) => {
                if (Array.isArray(input)) input.pop();
                return { tripwireTriggered: false, outputInfo: input };
              },
            },
          ],
        });
        const result = await (stream
          ? runner.run(agent, 'hello', { stream: true })
          : runner.run(agent, 'hello'));
        if ('completed' in result) await result.completed;

        expect(
          result.inputGuardrailResults.map((r) => r.output.outputInfo),
        ).toEqual([
          expected,
          format === 'input_items' ? [] : expected,
          expected,
        ]);
        expect(result.input).toBe('hello');
        expect(model.calls[0].request.input).toEqual(items);
      },
    );

    it.each([false, true])(
      'isolates converted messages across guardrails (parallel=%s)',
      async (runInParallel) => {
        let edited!: () => void;
        const editComplete = new Promise<void>((resolve) => {
          edited = resolve;
        });
        const model = new ScriptedModel([[assistantMessage('done')]]);
        const runner = new Runner({
          inputGuardrailInputFormat: 'input_items',
          inputGuardrails: [
            {
              name: 'redact for local inspection',
              runInParallel,
              execute: async ({ input }) => {
                const item = Array.isArray(input) ? input[0] : undefined;
                if (item?.type === 'message' && item.role === 'user') {
                  item.content = 'redacted';
                }
                edited();
                return { tripwireTriggered: false, outputInfo: null };
              },
            },
          ],
        });
        const agent = new Agent({
          name: 'Agent',
          model,
          inputGuardrails: [
            {
              name: 'reject restricted content',
              runInParallel,
              execute: async ({ input }) => {
                await editComplete;
                const item = Array.isArray(input) ? input[0] : undefined;
                return {
                  tripwireTriggered:
                    item?.type === 'message' && item.content === 'restricted',
                  outputInfo: null,
                };
              },
            },
          ],
        });

        const invoke = async () => {
          const result = stream
            ? await runner.run(agent, 'restricted', { stream: true })
            : await runner.run(agent, 'restricted');
          if ('completed' in result) await result.completed;
        };
        await expect(invoke()).rejects.toBeInstanceOf(
          InputGuardrailTripwireTriggered,
        );
        if (!runInParallel) expect(model.calls).toHaveLength(0);
      },
    );

    it('blocks sandbox creation when a guardrail rejects the converted input', async () => {
      const create = vi.fn(async () => scriptedSandboxSession());
      const model = new ScriptedModel([[assistantMessage('done')]]);
      const agent = new SandboxAgent({
        name: 'Sandbox',
        capabilities: [],
        model,
        inputGuardrails: [
          {
            name: 'reject items',
            runInParallel: false,
            execute: async ({ input }) => ({
              tripwireTriggered: Array.isArray(input),
              outputInfo: null,
            }),
          },
        ],
      });
      const runner = new Runner({
        inputGuardrailInputFormat: 'input_items',
        sandbox: {
          client: {
            backendId: 'test',
            create,
            resume: async () => scriptedSandboxSession(),
          },
        },
      });
      const invoke = async () => {
        const result = await (stream
          ? runner.run(agent, 'hello', { stream: true })
          : runner.run(agent, 'hello'));
        if ('completed' in result) await result.completed;
      };
      await expect(invoke()).rejects.toBeInstanceOf(
        InputGuardrailTripwireTriggered,
      );
      expect(create).not.toHaveBeenCalled();
      expect(model.calls).toHaveLength(0);
    });
  },
);

it('preserves explicit input items and prepared session history', async () => {
  const agent = new Agent({
    name: 'Agent',
    model: new ScriptedModel([
      [assistantMessage('done')],
      [assistantMessage('done')],
    ]),
    inputGuardrails: [{ name: 'check', execute: reportInput }],
  });
  const previous = user('previous');
  const explicit = await new Runner({
    inputGuardrailInputFormat: 'input_items',
  }).run(agent, [previous]);
  expect(explicit.inputGuardrailResults[0].output.outputInfo).toEqual([
    previous,
  ]);

  const session = new MemorySession({ initialItems: [previous] });
  const result = await new Runner({
    inputGuardrailInputFormat: 'preserve',
  }).run(agent, 'hello', { session });
  expect(result.inputGuardrailResults[0].output.outputInfo).toEqual([
    previous,
    ...items,
  ]);
  expect((await session.getItems()).slice(0, 2)).toEqual([previous, ...items]);
});
