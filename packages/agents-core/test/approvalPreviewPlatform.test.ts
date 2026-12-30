import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent, Runner, tool } from '../src';
import { ScriptedModel, modelResponder } from '../src/testing';

// Match the browser, React Native and workerd proxy detection capability.
vi.mock('@openai/agents-core/_shims', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@openai/agents-core/_shims')>()),
  isProxy: undefined,
}));

it('skips preview inspection without proxy detection while preserving conditional decisions', async () => {
  const inspectNamespace = vi.fn();
  const call = (id: string) => ({
    type: 'function_call' as const,
    callId: id,
    name: 'review',
    arguments: JSON.stringify({ id }),
  });
  const automatic = new Proxy(call('automatic'), {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'namespace') inspectNamespace();
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const execute = vi.fn(async ({ id }: { id: string }) => id);
  const agent = new Agent({
    name: 'Review',
    tools: [
      tool({
        name: 'review',
        description: 'Review one record.',
        parameters: z.object({ id: z.string() }),
        needsApproval: async (_, input) => input.id === 'manual',
        execute,
      }),
    ],
    model: new ScriptedModel([
      modelResponder(() => [automatic, call('manual')]),
    ]),
  });
  const pending = await new Runner({ tracingDisabled: true }).run(
    agent,
    'start',
  );
  expect(inspectNamespace).not.toHaveBeenCalled();
  expect(execute.mock.calls.map(([input]) => input.id)).toEqual(['automatic']);
  expect(pending.interruptions).toHaveLength(1);
  expect(pending.interruptions[0].arguments).toBe('{"id":"manual"}');
  expect(pending.interruptions[0].getPreparedArguments()).toBeUndefined();
});
