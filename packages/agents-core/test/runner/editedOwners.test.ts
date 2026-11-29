import { createHook } from 'node:async_hooks';
import * as workers from 'node:worker_threads';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, Runner, tool } from '../../src';
import type { AgentInputItem } from '../../src/types';
import { matchesOrderedInput } from '../../src/runner/orderedInput';
import {
  assistantMessage,
  functionCall,
  ScriptedModel,
} from '../../src/testing';

function history() {
  return Array.from({ length: 48 }, (_, index) => ({
    role: 'user' as const,
    content: `row-${index}`,
  }));
}

it.each([
  'unique',
  'duplicates',
  'original collision',
  'prepared collision',
  'same JSON',
] as const)('keeps sparse ownership unambiguous: %s', (mode) => {
  const original = history();
  const prepared = structuredClone(original);
  if (mode === 'duplicates') {
    original[11].content = prepared[11].content = original[9].content;
  }
  original[35].content =
    mode === 'original collision' ? original[9].content : 'changed';
  if (mode === 'prepared collision') prepared[35].content = prepared[9].content;
  if (mode === 'same JSON') {
    original[35].content = prepared[35].content;
    Object.assign(original[35], { id: undefined });
  }
  const owners = matchesOrderedInput(
    original,
    prepared,
    prepared,
    original.length,
  );
  if (mode !== 'unique' && mode !== 'duplicates') {
    expect(owners).toBe(false);
    return;
  }
  expect(owners).toEqual(
    original.map((_, index) => index).filter((index) => index !== 35),
  );
});

it('declines hidden Buffer getters before serializing an edited row', () => {
  const original = history();
  const prepared = structuredClone(original);
  let reads = 0;
  Object.defineProperty(original[35], 'type', {
    configurable: true,
    get() {
      reads++;
      return 'Buffer';
    },
  });
  expect(
    matchesOrderedInput(original, prepared, prepared, original.length),
  ).toBe(false);
  expect(reads).toBe(0);
});

it('declines inherited enumerable fields on the sparse path', () => {
  const original = history();
  const prepared = structuredClone(original);
  original[35].content = 'changed';
  const prior = Object.getOwnPropertyDescriptor(
    Object.prototype,
    'editedOwner',
  );
  let owners: ReturnType<typeof matchesOrderedInput>;
  try {
    Object.defineProperty(Object.prototype, 'editedOwner', {
      configurable: true,
      enumerable: true,
      value: 'inherited',
    });
    owners = matchesOrderedInput(original, prepared, prepared, original.length);
  } finally {
    if (prior) Object.defineProperty(Object.prototype, 'editedOwner', prior);
    else Reflect.deleteProperty(Object.prototype, 'editedOwner');
  }
  expect(owners!).toBe(false);
});

it.each([false, true])(
  'keeps two-step recovery owner indices (stream: %s)',
  async (stream) => {
    for (const mode of ['unique', 'duplicates', 'collision'] as const) {
      const input = history();
      if (mode === 'duplicates') input[11].content = input[9].content;
      const expected = structuredClone(input);
      const pending = new Map<number, string>();
      const runner = new Runner({ tracingDisabled: true });
      let starts = 0;
      runner.on('agent_start', () => {
        if (starts++ !== 0) return;
        pending.set(35, input[35].content);
        input[35].content =
          mode === 'collision' ? input[9].content : 'first edit';
      });
      const edit = tool({
        name: 'edit',
        description: 'Edit the next caller owner',
        parameters: z.object({}),
        execute: async () => {
          pending.set(36, input[36].content);
          input[36].content = 'later edit';
          return 'ok';
        },
      });
      const model = new ScriptedModel([
        [functionCall('edit', {}, { callId: 'edited-owner-call' })],
        [assistantMessage('done')],
      ]);
      const agent = new Agent({
        name: 'Edited owners',
        model,
        tools: [edit],
        instructions: () => {
          for (const [index, text] of pending) input[index].content = text;
          pending.clear();
          return 'Reply';
        },
      });
      const result = stream
        ? await runner.run(agent, input, { stream: true })
        : await runner.run(agent, input);
      if ('completed' in result) {
        for await (const event of result) void event;
        await result.completed;
      }
      expect(result.finalOutput).toBe('done');
      expect(model.calls).toHaveLength(2);
      for (const call of model.calls) {
        expect(Array.isArray(call.request.input)).toBe(true);
        if (typeof call.request.input === 'string')
          throw new Error('Unexpected string input');
        expect(call.request.input.slice(0, input.length)).toEqual(expected);
      }
      expect(result.input).toEqual(expected);
      expect(input).toEqual(expected);
      // Owner36 has been surviving the next unmatched edit under its original index.
      expect(
        result.state._currentTurnSessionHistoryTransactionInputItems,
      ).toEqual([expected[36], ...expected.filter((_, index) => index !== 36)]);
    }
  },
);

it('keeps late native rejection after sparse matching', async () => {
  const input = history();
  const runner = new Runner({ tracingDisabled: true });
  let editable: AgentInputItem[] = [];
  runner.on('agent_start', (_context, _agent, items) => {
    if (!items) throw new Error('Missing editable input');
    editable = items;
    input[35].content = 'changed';
  });
  const model = new ScriptedModel([[assistantMessage('unreached')]]);
  const agent = new Agent({
    name: 'Late edited owner mark',
    model,
    instructions: () => {
      input[35].content = 'row-35';
      workers.markAsUncloneable(editable[37]);
      return 'Reply';
    },
  });
  await expect(runner.run(agent, input)).rejects.toThrow(/clone/i);
  expect(model.calls).toHaveLength(0);
  expect(() => structuredClone(input)).not.toThrow();
});

it.each([
  ['aligned', 'edit'],
  ['aligned', 'mark'],
  ['edited', 'edit'],
  ['edited', 'mark'],
  ['edited', 'unowned mark'],
] as const)(
  'preserves %s pre-capture data-descriptor observers: %s',
  async (mode, action) => {
    const input = history();
    const expected = structuredClone(input);
    const runner = new Runner({ tracingDisabled: true });
    runner.on('agent_start', () => {
      if (mode === 'edited') input[35].content = 'temporary caller edit';
    });
    const model = new ScriptedModel([[assistantMessage('done')]]);
    const agent = new Agent({
      name: 'Edited descriptor observer',
      model,
      instructions: () => {
        input[35].content = 'row-35';
        return 'Reply';
      },
    });
    const then = Promise.prototype.then;
    const seen = new WeakSet<object>();
    let busy = false;
    let captures = 0;
    let observerError: unknown;
    let descriptor:
      | {
          data: boolean;
          writable: boolean;
          enumerable: boolean;
          configurable: boolean;
        }
      | undefined;
    const hook = createHook({
      init(_id, type, _trigger, resource) {
        if (type !== 'PROMISE' || busy) return;
        busy = true;
        then.call(
          resource,
          (value: unknown) => {
            try {
              if (
                !value ||
                typeof value !== 'object' ||
                !Object.prototype.hasOwnProperty.call(
                  value,
                  'persistedItems',
                ) ||
                !Object.prototype.hasOwnProperty.call(value, 'modelInput') ||
                Object.prototype.hasOwnProperty.call(value, 'model') ||
                seen.has(value)
              )
                return;
              seen.add(value);
              captures++;
              const field = Object.getOwnPropertyDescriptor(
                value,
                'persistedItems',
              )!;
              descriptor = {
                data: 'value' in field,
                writable: field.writable === true,
                enumerable: field.enumerable === true,
                configurable: field.configurable === true,
              };
              if (!Array.isArray(field.value))
                throw new Error('Missing persistedItems data array');
              const first = field.value[action === 'unowned mark' ? 35 : 0] as {
                role: 'user';
                content: string;
              };
              if (action === 'edit') first.content = 'descriptor saved edit';
              else workers.markAsUncloneable(first);
            } catch (error) {
              observerError = error;
            }
          },
          () => {},
        );
        busy = false;
      },
    });
    let failure: unknown;
    let saved: AgentInputItem[] | undefined;
    let finalOutput: unknown;
    hook.enable();
    try {
      const result = await runner.run(agent, input, { stream: true });
      const completed = result.completed.then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        for await (const event of result) void event;
      } catch (error) {
        failure = error;
      }
      failure ??= await completed;
      saved = result.state._currentTurnSessionHistoryTransactionInputItems;
      if (failure === undefined) finalOutput = result.finalOutput;
    } catch (error) {
      failure = error;
    } finally {
      hook.disable();
    }
    expect(observerError).toBeUndefined();
    expect(captures).toBe(1);
    expect(descriptor).toEqual({
      data: true,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    if (action === 'mark') {
      expect(String(failure)).toMatch(/clone/i);
      expect(model.calls).toHaveLength(0);
    } else {
      expect(failure).toBeUndefined();
      expect(finalOutput).toBe('done');
      expect(model.calls).toHaveLength(1);
      expect(model.calls[0].request.input).toEqual(expected);
      const recovery = expected.filter(
        (_, index) => mode === 'aligned' || index !== 35,
      );
      if (action === 'edit')
        recovery[0] = { ...recovery[0], content: 'descriptor saved edit' };
      expect(saved).toEqual(recovery);
    }
    expect(input).toEqual(expected);
  },
);

it('does not read Set.size while matching a sparse edit', () => {
  const original = history();
  const prepared = structuredClone(original);
  original[35].content = 'changed';
  const expected = original
    .map((_, index) => index)
    .filter((index) => index !== 35);
  const prior = Object.getOwnPropertyDescriptor(Set.prototype, 'size')!;
  let reads = 0;
  let owners: ReturnType<typeof matchesOrderedInput> = false;
  try {
    Object.defineProperty(Set.prototype, 'size', {
      configurable: true,
      get() {
        reads++;
        throw new Error('Unexpected Set.size read');
      },
    });
    owners = matchesOrderedInput(original, prepared, prepared, original.length);
  } finally {
    Object.defineProperty(Set.prototype, 'size', prior);
  }
  expect(reads).toBe(0);
  expect(owners).toEqual(expected);
});

it('declines a replaced Buffer accessor without invoking it', () => {
  const input = history();
  const prepared = structuredClone(input);
  const binding = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
  const replacement = runInNewContext(
    '({ get() {\n      return _Buffer;\n    }, set(value) {\n      _Buffer = value;\n    }})',
    {
      get _Buffer() {
        throw new Error('Optimization invoked replacement');
      },
    },
  );
  let owners: ReturnType<typeof matchesOrderedInput>;
  try {
    Object.defineProperty(globalThis, 'Buffer', {
      configurable: true,
      get: replacement.get,
      set: replacement.set,
    });
    owners = matchesOrderedInput(input, prepared, prepared, input.length);
  } finally {
    if (binding) Object.defineProperty(globalThis, 'Buffer', binding);
    else Reflect.deleteProperty(globalThis, 'Buffer');
  }
  expect(owners!).toBe(false);
});

it.each(['isBuffer', 'structuredClone'] as const)(
  'declines a replaced %s wrapper without invoking it',
  (name) => {
    const input = history();
    const prepared = structuredClone(input);
    const owner = name === 'isBuffer' ? Buffer : globalThis;
    const binding = Object.getOwnPropertyDescriptor(owner, name);
    const original = name === 'isBuffer' ? Buffer.isBuffer : structuredClone;
    const replacement = runInNewContext(
      `(${Function.prototype.toString.call(original)})`,
      {},
    );
    let owners: ReturnType<typeof matchesOrderedInput>;
    try {
      Object.defineProperty(owner, name, {
        configurable: true,
        value: replacement,
      });
      owners = matchesOrderedInput(input, prepared, prepared, input.length);
    } finally {
      if (binding) Object.defineProperty(owner, name, binding);
      else Reflect.deleteProperty(owner, name);
    }
    expect(owners!).toBe(false);
  },
);

it('honors the original Buffer constructor behind a borrowed predicate', async () => {
  const module = process.getBuiltinModule(
    'node:buffer',
  ) as typeof import('node:buffer');
  const Native = module.Buffer;
  const globalBinding = Object.getOwnPropertyDescriptor(globalThis, 'Buffer')!;
  const moduleBinding = Object.getOwnPropertyDescriptor(module, 'Buffer')!;
  const instanceBinding = Object.getOwnPropertyDescriptor(
    Native,
    Symbol.hasInstance,
  );
  const hasInstance = Function.prototype[Symbol.hasInstance];
  class BorrowedBuffer extends Uint8Array {}
  Object.defineProperty(BorrowedBuffer, 'isBuffer', { value: Native.isBuffer });
  const input = history();
  const expected = structuredClone(input);
  const runner = new Runner({ tracingDisabled: true });
  let installed = false;
  const restore = () => {
    if (!installed) return;
    installed = false;
    if (instanceBinding)
      Object.defineProperty(Native, Symbol.hasInstance, instanceBinding);
    else Reflect.deleteProperty(Native, Symbol.hasInstance);
    Object.defineProperty(module, 'Buffer', moduleBinding);
    if (globalBinding.set)
      Reflect.apply(globalBinding.set, globalThis, [Native]);
    else Object.defineProperty(globalThis, 'Buffer', globalBinding);
  };
  runner.on('agent_start', (_context, _agent, items) => {
    if (!items) throw new Error('Missing editable input');
    installed = true;
    Object.defineProperty(Native, Symbol.hasInstance, {
      configurable: true,
      value(value: unknown) {
        (items[0] as { content: string }).content = 'constructor callback edit';
        return Reflect.apply(hasInstance, Native, [value]);
      },
    });
    Object.defineProperty(module, 'Buffer', {
      ...moduleBinding,
      value: BorrowedBuffer,
    });
    if (globalBinding.set)
      Reflect.apply(globalBinding.set, globalThis, [BorrowedBuffer]);
    else
      Object.defineProperty(globalThis, 'Buffer', {
        configurable: true,
        value: BorrowedBuffer,
      });
  });
  const model = new ScriptedModel([[assistantMessage('done')]]);
  const agent = new Agent({
    name: 'Constructor callbacks',
    model,
    instructions: () => {
      restore();
      return 'Reply';
    },
  });
  try {
    const result = await runner.run(agent, input);
    expect(result.finalOutput).toBe('done');
    expect(model.calls).toHaveLength(1);
    const edited = [
      { ...expected[0], content: 'constructor callback edit' },
      ...expected.slice(1),
    ];
    expect(model.calls[0].request.input).toEqual(edited);
    expect(result.input).toEqual(edited);
    expect(
      result.state._currentTurnSessionHistoryTransactionInputItems,
    ).toEqual(expected.slice(1));
    expect(input).toEqual(expected);
  } finally {
    restore();
  }
});
