import util from 'node:util';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as workers from 'node:worker_threads';
import {
  Agent,
  MemorySession,
  Runner,
  assistant,
  system,
  user,
  setTracingDisabled,
  type AgentInputItem,
  type ModelRequest,
} from '../src';
import { assistantMessage, ScriptedModel } from '../src/testing';

beforeAll(() => setTracingDisabled(true));

it.each(
  ['function_call', 'tool_search_call', 'message'].flatMap((type) =>
    [false, true].map((stream) => [type, stream] as const),
  ),
)(
  'normalizes nested %s IDs without sharing requests or recoveries (stream=%s)',
  async (type, stream) => {
    const input = history();
    input[3] = {
      type: 'message',
      role: 'assistant',
      id: 'outer-message',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Earlier' }],
      providerData: { nested: { type, id: 'inner', callId: 'call-123' } },
    };
    const runner = new Runner({ tracingDisabled: true });
    const firstModel = new ObservedModel([[assistantMessage('first')]]);
    const first = await complete(
      runner,
      new Agent({ name: 'First history', model: firstModel }),
      input,
      stream,
    );
    const secondModel = new ObservedModel([[assistantMessage('second')]]);
    const second = await complete(
      runner,
      new Agent({ name: 'Second history', model: secondModel }),
      input,
      stream,
    );
    const nested = (items: ModelRequest['input'] | undefined) =>
      (
        (items as AgentInputItem[])[3] as unknown as {
          providerData: {
            nested: { type: string; id?: string; callId: string };
          };
        }
      ).providerData.nested;
    const recoveries = [
      first.state._currentTurnSessionHistoryTransactionInputItems,
      second.state._currentTurnSessionHistoryTransactionInputItems,
    ];
    const requests = [firstModel.input, secondModel.input];
    for (const items of [input, ...requests])
      expect(nested(items).id).toBe('inner');
    for (const items of recoveries) {
      expect((items![3] as { id?: string }).id).toBe('outer-message');
      expect(nested(items).id).toBe(type === 'message' ? 'inner' : undefined);
    }
    expect(new Set([input, ...requests, ...recoveries].map(nested)).size).toBe(
      5,
    );
    nested(requests[0]).callId = 'model edit';
    nested(recoveries[0]).callId = 'recovery edit';
    for (const items of [input, requests[1], recoveries[1]])
      expect(nested(items).callId).toBe('call-123');
  },
);

function assistantRow(text: string) {
  return {
    role: 'assistant' as const,
    content: [{ type: 'output_text' as const, text, annotations: [] }],
    status: 'completed' as const,
  };
}

function history(helpers = false): AgentInputItem[] {
  return Array.from({ length: 40 }, (_, index) => {
    const text = `row-${index}`;
    if (!helpers)
      return index % 2 ? assistantRow(text) : { role: 'user', content: text };
    const make = [user, assistant, system][index % 3]!;
    const row = make(text);
    if (index % 4 === 0) return JSON.parse(JSON.stringify(row));
    if (index % 4 !== 1) return row;
    const reordered = Object.fromEntries(Object.entries(row).reverse());
    if (Array.isArray(reordered.content))
      reordered.content = reordered.content.map((part) =>
        Object.fromEntries(Object.entries(part).reverse()),
      );
    return reordered as AgentInputItem;
  });
}

type SnapshotRow = ReturnType<typeof assistantRow> & { providerData?: unknown };

function assistantAt(items: ModelRequest['input'] | undefined, index = 1) {
  expect(Array.isArray(items)).toBe(true);
  return (items as AgentInputItem[])[index] as SnapshotRow;
}

// Observe the actual model input, before ScriptedModel freezes its call snapshot.
class ObservedModel extends ScriptedModel {
  input: ModelRequest['input'] | undefined;
  override getResponse(request: ModelRequest) {
    this.input = request.input;
    return super.getResponse(request);
  }
  override getStreamedResponse(request: ModelRequest) {
    this.input = request.input;
    return super.getStreamedResponse(request);
  }
}

async function complete(
  runner: Runner,
  agent: Agent,
  input: AgentInputItem[],
  stream: boolean,
) {
  if (!stream) return runner.run(agent, input);
  const result = await runner.run(agent, input, { stream: true });
  const done = result.completed;
  void done.catch(() => undefined);
  for await (const event of result) void event;
  await done;
  return result;
}

describe('long text history isolation', () => {
  it.each([
    ['literal', false],
    ['literal', true],
    ['helpers', false],
    ['helpers', true],
    ['returned', false],
    ['returned', true],
  ] as const)(
    'keeps layouts and owners separate (%s, stream=%s)',
    async (kind, stream) => {
      const helpers = kind === 'helpers';
      const input = history(helpers);
      if (kind === 'returned') {
        const output = assistantMessage('first', {
          id: 'returned-reply',
          phase: 'final_answer',
          providerData: { phase: 'final_answer' },
        });
        output.content.push({ type: 'output_text', text: 'second' });
        for (const part of output.content)
          part.providerData = { annotations: [], logprobs: [] };
        const tagged = assistantMessage('single', {
          id: 'tagged-reply',
          phase: 'commentary',
          providerData: { phase: 'commentary' },
        });
        const prior = await complete(
          new Runner({ tracingDisabled: true }),
          new Agent({
            name: 'Returned reply',
            model: new ScriptedModel([[tagged, output]]),
          }),
          [user('seed')],
          stream,
        );
        input[7] = structuredClone(prior.history[prior.history.length - 2]!);
        input[39] = structuredClone(prior.history[prior.history.length - 1]!);
        input.push(user('follow up'));
      }
      const model = new ObservedModel([[assistantMessage('done')]]);
      const result = await complete(
        new Runner({ tracingDisabled: true }),
        new Agent({ name: 'History', model }),
        input,
        stream,
      );
      const recovery =
        result.state._currentTurnSessionHistoryTransactionInputItems;
      expect(result.finalOutput).toBe('done');
      expect(result.history).toHaveLength(input.length + 1);
      expect(recovery).toHaveLength(input.length);
      for (const items of [result.input, model.input, recovery]) {
        expect(items).toEqual(input);
        for (let index = 0; index < input.length; index++) {
          const expected = input[index] as { content: string | object[] };
          const copy = (items as typeof input)[index] as typeof expected;
          expect(Object.keys(copy)).toEqual(Object.keys(expected));
          if (Array.isArray(copy.content) && Array.isArray(expected.content)) {
            expect(copy.content).not.toBe(expected.content);
            for (let part = 0; part < copy.content.length; part++) {
              expect(Object.keys(copy.content[part])).toEqual(
                Object.keys(expected.content[part]),
              );
              expect(copy.content[part]).not.toBe(expected.content[part]);
            }
          }
        }
      }
      if (kind === 'returned') {
        type Returned = {
          providerData: { phase: string };
          content: {
            text: string;
            providerData: { annotations: unknown[] };
          }[];
        };
        const [caller, state, sent, saved] = [
          input,
          result.input,
          model.input,
          recovery,
        ].map(
          (items) => (items as AgentInputItem[])[39] as unknown as Returned,
        );
        const owners = [caller, state, sent, saved];
        expect(new Set(owners.map((row) => row.providerData)).size).toBe(4);
        for (let part = 0; part < 2; part++)
          expect(
            new Set(owners.map((row) => row.content[part].providerData)).size,
          ).toBe(4);
        caller.content[1].text = 'caller edit';
        sent.providerData.phase = 'model edit';
        saved.content[1].text = 'saved edit';
        sent.content[1].providerData.annotations.push('model annotation');
        expect(state.content[1].text).toBe('second');
        expect(sent.content[1].text).toBe('second');
        expect(saved.providerData.phase).toBe('final_answer');
        expect(caller.providerData.phase).toBe('final_answer');
        for (const copy of [caller, state, saved])
          expect(copy.content[1].providerData.annotations).toEqual([]);
      }
      const index = helpers ? 7 : 1;
      const text = `row-${index}`;
      const caller = assistantAt(input, index);
      const state = assistantAt(result.input, index);
      const sent = assistantAt(model.input, index);
      const saved = assistantAt(recovery, index);
      expect(sent.content[0].text).toBe(text);
      if (helpers) {
        caller.providerData = { caller: true };
        for (const row of [state, sent, saved])
          expect(row.providerData).toBeUndefined();
      }
      caller.content[0].text = 'caller edit';
      expect(sent.content[0].text).toBe(text);
      expect(saved.content[0].text).toBe(text);
      sent.content[0].text = 'model edit';
      expect(caller.content[0].text).toBe('caller edit');
      expect(saved.content[0].text).toBe(text);
      saved.content[0].text = 'recovery edit';
      expect(state.content[0].text).toBe(text);
      expect(sent.content[0].text).toBe('model edit');
      expect(saved.content[0].text).toBe('recovery edit');
      if (helpers) {
        saved.providerData = { recovery: true };
        expect(sent.providerData).toBeUndefined();
        expect(state.providerData).toBeUndefined();
      } else {
        expect(state.content[0].annotations).not.toBe(
          sent.content[0].annotations,
        );
        expect(sent.content[0].annotations).not.toBe(
          saved.content[0].annotations,
        );
      }
    },
  );

  it.each(['ordinary', 'layout', 'multipart'] as const)(
    'keeps earlier results isolated after a later %s text edit',
    async (kind) => {
      const input = history();
      const part = kind === 'multipart' ? 1 : 0;
      const originalText = kind === 'multipart' ? 'second' : 'row-1';
      if (kind === 'multipart') {
        const output = assistantMessage('first');
        output.content.push({ type: 'output_text', text: 'second' });
        const seed = await new Runner({ tracingDisabled: true }).run(
          new Agent({
            name: 'Seed reply',
            model: new ScriptedModel([[output]]),
          }),
          [user('seed')],
        );
        input[1] = seed.history[seed.history.length - 1]!;
      }
      const firstModel = new ObservedModel([[assistantMessage('first run')]]);
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(
        new Agent({ name: 'First history', model: firstModel }),
        input,
      );
      const nextText = kind === 'layout' ? originalText : 'next text';
      if (kind === 'layout') {
        const row = assistantAt(input);
        input[1] = { status: row.status, content: row.content, role: row.role };
      } else assistantAt(input).content[part].text = nextText;
      const secondModel = new ObservedModel([[assistantMessage('second run')]]);
      const second = await runner.run(
        new Agent({ name: 'Second history', model: secondModel }),
        input,
      );
      const firstSaved =
        first.state._currentTurnSessionHistoryTransactionInputItems;
      const secondSaved =
        second.state._currentTurnSessionHistoryTransactionInputItems;
      const held = first.history;
      if (kind === 'layout') {
        expect(Object.keys(assistantAt(held))).toEqual([
          'role',
          'content',
          'status',
        ]);
        expect(Object.keys(assistantAt(second.input))).toEqual([
          'status',
          'content',
          'role',
        ]);
      }
      for (const items of [first.input, firstModel.input, firstSaved, held])
        expect(assistantAt(items).content[part].text).toBe(originalText);
      for (const items of [second.input, secondModel.input, secondSaved])
        expect(assistantAt(items).content[part].text).toBe(nextText);

      assistantAt(held).content[part].text = 'held history edit';
      assistantAt(firstModel.input).content[part].text = 'first model edit';
      expect(assistantAt(firstSaved).content[part].text).toBe(originalText);
      for (const items of [
        input,
        second.history,
        secondModel.input,
        secondSaved,
      ])
        expect(assistantAt(items).content[part].text).toBe(nextText);
    },
  );

  it.each(
    ['root', 'part', 'annotations'].flatMap((kind) =>
      [false, true].map((stream) => [kind, stream] as const),
    ),
  )(
    'preserves shared %s in state and isolates model/recovery owners (stream=%s)',
    async (kind, stream) => {
      const input = history();
      const first = assistantAt(input);
      const last = assistantAt(input, 39);
      if (kind === 'root') input[39] = input[1];
      else if (kind === 'part') last.content[0] = first.content[0];
      else last.content[0].annotations = first.content[0].annotations;
      const shared = (items: ModelRequest['input'] | undefined, index = 1) => {
        const row = assistantAt(items, index);
        return kind === 'root'
          ? row
          : kind === 'part'
            ? row.content[0]
            : row.content[0].annotations;
      };
      const model = new ObservedModel([[assistantMessage('done')]]);
      const runner = new Runner({ tracingDisabled: true });
      runner.on('agent_start', (_context, _agent, items) => {
        expect(shared(items)).toBe(shared(items, 39));
        assistantAt(items).content[0].text = 'application edit';
      });
      const result = await complete(
        runner,
        new Agent({ name: 'Aliases', model }),
        input,
        stream,
      );
      expect(assistantAt(input).content[0].text).toBe('row-1');
      expect(shared(result.input)).toBe(shared(result.input, 39));
      const sent = assistantAt(model.input);
      const repeated = assistantAt(model.input, 39);
      const recovery =
        result.state._currentTurnSessionHistoryTransactionInputItems;
      expect(sent.content[0].text).toBe('application edit');
      expect(repeated.content[0].text).toBe(
        kind === 'annotations' ? 'row-39' : 'application edit',
      );
      expect(sent).not.toBe(repeated);
      expect(sent.content[0]).not.toBe(repeated.content[0]);
      expect(sent.content[0].annotations).not.toBe(
        repeated.content[0].annotations,
      );
      const savedBefore = structuredClone(recovery);
      (sent.content[0].annotations as unknown[]).push({
        type: 'file_citation',
        file_id: 'file',
        index: 0,
        filename: 'notes.txt',
      });
      for (const row of [first, repeated, assistantAt(result.input)])
        expect(row.content[0].annotations).toEqual([]);
      expect(recovery).toEqual(savedBefore);
      recovery!.push(user('recovery edit'));
      for (const items of [input, result.input, model.input])
        expect(items).toHaveLength(40);
    },
  );

  it
    .skipIf(typeof workers.markAsUncloneable !== 'function')
    .each([false, true])(
    'rejects a clone mark applied after turn preparation (stream=%s)',
    async (stream) => {
      const model = new ObservedModel([[assistantMessage('unused')]]);
      const runner = new Runner({ tracingDisabled: true });
      let part: object | undefined;
      runner.on('agent_start', (_context, _agent, items) => {
        part = assistantAt(items).content[0];
      });
      const agent = new Agent({
        name: 'Late clone mark',
        model,
        instructions() {
          workers.markAsUncloneable(part!);
          return 'Reply';
        },
      });
      await expect(
        complete(runner, agent, history(), stream),
      ).rejects.toMatchObject({ name: 'DataCloneError' });
      expect(model.calls).toHaveLength(0);
    },
  );

  it.each([false, true])(
    'uses one current session value for handled stream persistence (first truthy=%s)',
    async (firstTruthy) => {
      const previous = Object.getOwnPropertyDescriptor(
        Object.prototype,
        'session',
      );
      const session = new MemorySession();
      let armed = false,
        reads = 0;
      Object.defineProperty(Object.prototype, 'session', {
        configurable: true,
        get(this: Record<string, unknown>) {
          if (
            !armed ||
            this.stream !== true ||
            !Object.prototype.hasOwnProperty.call(this, 'callModelInputFilter')
          )
            return undefined;
          return (++reads === 1) === firstTruthy ? session : undefined;
        },
        set(value: unknown) {
          Object.defineProperty(this, 'session', {
            value,
            configurable: true,
            enumerable: true,
            writable: true,
          });
        },
      });
      try {
        const model = new ObservedModel([[assistantMessage('unused')]]);
        const result = await new Runner({ tracingDisabled: true }).run(
          new Agent({ name: 'Handled limit', model }),
          history(),
          {
            stream: true,
            maxTurns: 0,
            errorHandlers: {
              maxTurns() {
                armed = true;
                return { finalOutput: 'handled' };
              },
            },
          },
        );
        const done = result.completed;
        void done.catch(() => undefined);
        for await (const event of result) void event;
        await done;
        expect(result.finalOutput).toBe('handled');
        expect(model.calls).toHaveLength(0);
        expect(reads).toBe(1);
        const saved = await session.getItems();
        expect(saved).toHaveLength(firstTruthy ? 41 : 0);
        if (firstTruthy)
          expect(saved[0]).toMatchObject({ role: 'user', content: 'row-0' });
      } finally {
        if (previous)
          Object.defineProperty(Object.prototype, 'session', previous);
        else Reflect.deleteProperty(Object.prototype, 'session');
      }
    },
  );
  it('captures edited helper fields after an earlier layout has been used', async () => {
    const priorModel = new ScriptedModel([[assistantMessage('prior')]]);
    const prior = await new Runner({ tracingDisabled: true }).run(
      new Agent({ name: 'Prior helpers', model: priorModel }),
      history(true),
    );
    const input = history(true);
    const model = new ObservedModel([[assistantMessage('done')]]);
    const runner = new Runner({ tracingDisabled: true });
    runner.on('agent_start', (_context, _agent, items) => {
      const edited = assistantAt(items, 7);
      edited.providerData = { edited: true };
      edited.content[0].text = 'current text';
    });
    const result = await runner.run(
      new Agent({ name: 'Edited helpers', model }),
      input,
    );
    const state = assistantAt(result.input, 7);
    const sent = assistantAt(model.input, 7);
    expect(sent.providerData).toEqual({ edited: true });
    expect(sent.providerData).not.toBe(state.providerData);
    expect(sent.content[0].text).toBe('current text');
    expect(assistantAt(input, 7).content[0].text).toBe('row-7');
    expect(assistantAt(prior.input, 7).content[0].text).toBe('row-7');
  });
});

it.each(['function', 'method', 'accessor'] as const)(
  'declines a pre-import %s formatter without invoking it',
  async (style) => {
    const before = Object.getOwnPropertyDescriptor(
      Function.prototype,
      'toString',
    )!;
    const original = Function.prototype.toString;
    const invoke = Reflect.apply;
    let selfCalls = 0;
    let bindingReads = 0;
    const observe = (receiver: unknown) => {
      if (receiver === formatter) selfCalls++;
    };
    const formatter =
      style === 'method'
        ? {
            toString(this: unknown) {
              observe(this);
              return invoke(original, this, []);
            },
          }.toString
        : function toString(this: unknown) {
            observe(this);
            return invoke(original, this, []);
          };
    vi.resetModules();
    Object.defineProperty(
      Function.prototype,
      'toString',
      style === 'accessor'
        ? {
            configurable: true,
            get() {
              if (this === Function.prototype) bindingReads++;
              return original;
            },
          }
        : { ...before, value: formatter },
    );
    try {
      const { matchingRuntime } = await import('../src/shims/matching-node');
      expect(matchingRuntime()).toBeUndefined();
      expect(selfCalls).toBe(0);
      expect(bindingReads).toBe(0);
    } finally {
      Object.defineProperty(Function.prototype, 'toString', before);
      vi.resetModules();
    }
  },
);

it('does not read an executable path accessor during matching admission', async () => {
  const before = Object.getOwnPropertyDescriptor(process, 'execPath')!;
  let reads = 0;
  vi.resetModules();
  Object.defineProperty(process, 'execPath', {
    configurable: true,
    get() {
      reads++;
      return before.value;
    },
  });
  try {
    const { matchingRuntime } = await import('../src/shims/matching-node');
    expect(matchingRuntime()).toBeDefined();
    expect(reads).toBe(0);
  } finally {
    Object.defineProperty(process, 'execPath', before);
    vi.resetModules();
  }
});

describe.each([
  'isProxy',
  'isBoxedPrimitive',
  'isMap',
  'isSet',
  'isNativeError',
] as const)('anonymous %s predicate admission', (name) => {
  it.each(['before import', 'after import'] as const)(
    'declines a bound JavaScript forwarder %s without invoking it',
    async (when) => {
      const before = Object.getOwnPropertyDescriptor(util.types, name)!;
      const original = before.value;
      let calls = 0;
      const forward = function (this: unknown, ...args: unknown[]) {
        calls++;
        return Reflect.apply(original, this, args);
      }.bind(null);
      Object.defineProperty(forward, 'name', { configurable: true, value: '' });
      vi.resetModules();
      try {
        if (when === 'before import')
          Object.defineProperty(util.types, name, {
            ...before,
            value: forward,
          });
        const { matchingRuntime } = await import('../src/shims/matching-node');
        if (when === 'after import') {
          expect(matchingRuntime()).toBeDefined();
          Object.defineProperty(util.types, name, {
            ...before,
            value: forward,
          });
        }
        expect(matchingRuntime()).toBeUndefined();
        expect(calls).toBe(0);
      } finally {
        Object.defineProperty(util.types, name, before);
        vi.resetModules();
      }
    },
  );
});

it.each([
  'isProxy',
  'isBoxedPrimitive',
  'isMap',
  'isSet',
  'isNativeError',
] as const)(
  'declines a swapped native %s predicate before reading caller data',
  async (name) => {
    const before = Object.getOwnPropertyDescriptor(util.types, name)!;
    vi.resetModules();
    Object.defineProperty(util.types, name, {
      ...before,
      value: util.types[name === 'isMap' ? 'isProxy' : 'isMap'],
    });
    try {
      const { Runner } = await import('../src/run');
      const { Agent } = await import('../src/agent');
      const { ScriptedModel, assistantMessage } =
        await import('../src/testing');
      const input = history();
      let reads = 0;
      assistantAt(input).content[0] = new Proxy(assistantAt(input).content[0], {
        getPrototypeOf(value) {
          reads++;
          (input[0] as { content: string }).content = 'caller edit';
          return Reflect.getPrototypeOf(value);
        },
      });
      const model = new ScriptedModel([[assistantMessage('unused')]]);
      await expect(
        new Runner({ tracingDisabled: true }).run(
          new Agent({ name: 'Native predicate', model }),
          input,
        ),
      ).rejects.toMatchObject({ name: 'DataCloneError' });
      expect(reads).toBe(0);
      expect((input[0] as { content: string }).content).toBe('row-0');
      expect(model.calls).toHaveLength(0);
    } finally {
      Object.defineProperty(util.types, name, before);
      vi.resetModules();
    }
  },
);

it.each([false, true])(
  'declines a detector Proxy before traps (revoked=%s)',
  async (revoked) => {
    const before = Object.getOwnPropertyDescriptor(util.types, 'isProxy')!;
    let calls = 0;
    const trap = () => {
      calls++;
      throw new Error('Unexpected detector trap');
    };
    const pair = Proxy.revocable(before.value, {
      getPrototypeOf: trap,
      getOwnPropertyDescriptor: trap,
      has: trap,
    });
    if (revoked) pair.revoke();
    vi.resetModules();
    try {
      Object.defineProperty(util.types, 'isProxy', {
        ...before,
        value: pair.proxy,
      });
      const { matchingRuntime } = await import('../src/shims/matching-node');
      expect(matchingRuntime()).toBeUndefined();
      expect(calls).toBe(0);
    } finally {
      Object.defineProperty(util.types, 'isProxy', before);
      vi.resetModules();
    }
  },
);

describe('mixed multipart text histories', () => {
  it.each([false, true])(
    'keeps returned messages and shared metadata isolated (stream=%s)',
    async (stream) => {
      const returned = Array.from({ length: 5 }, (_, index) => {
        const row = assistantMessage(`first-${index}`, {
          id: `reply-${index}`,
          providerData: { score: 0.5 },
        });
        row.content.push({ type: 'output_text', text: `second-${index}` });
        return row;
      });
      const prior = await complete(
        new Runner({ tracingDisabled: true }),
        new Agent({ name: 'Prior', model: new ScriptedModel([returned]) }),
        [user('seed')],
        stream,
      );
      const input = history();
      for (let index = 0; index < returned.length; index++)
        input[31 + index * 2] = structuredClone(prior.history[index + 1]!);
      const left = input[37] as SnapshotRow;
      const right = input[39] as SnapshotRow;
      right.providerData = left.providerData;
      input.push({
        role: 'user',
        content: [
          { type: 'input_text', text: 'follow' },
          { type: 'input_text', text: 'up' },
        ],
      });
      const model = new ObservedModel([[assistantMessage('done')]]);
      const result = await complete(
        new Runner({ tracingDisabled: true }),
        new Agent({ name: 'Follow up', model }),
        input,
        stream,
      );
      const recovery =
        result.state._currentTurnSessionHistoryTransactionInputItems;
      expect(result.finalOutput).toBe('done');
      for (const copy of [result.input, model.input, recovery]) {
        expect(copy).toEqual(input);
        expect(copy).not.toBe(input);
        expect((copy as AgentInputItem[])[39]).not.toBe(right);
      }
      const state = result.input as AgentInputItem[];
      expect((state[37] as SnapshotRow).providerData).toBe(
        (state[39] as SnapshotRow).providerData,
      );
      (right.providerData as { score: number }).score = 1;
      expect((state[39] as SnapshotRow).providerData).toEqual({ score: 0.5 });
      expect(assistantAt(model.input, 39).providerData).toEqual({ score: 0.5 });
    },
  );

  it.skipIf(typeof workers.markAsUncloneable !== 'function')(
    'preserves native refusal in a mixed multipart history',
    async () => {
      const input = history();
      for (let index = 0; index < 5; index++)
        input[31 + index * 2] = assistantMessage('reply', {
          id: `reply-${index}`,
          providerData: { score: 0.5 },
        });
      workers.markAsUncloneable(input[39] as object);
      const runner = new Runner({ tracingDisabled: true });
      const agent = new Agent({
        name: 'Refusal',
        model: new ScriptedModel([[assistantMessage('unreachable')]]),
      });
      await expect(runner.run(agent, input)).rejects.toMatchObject({
        name: 'DataCloneError',
      });
    },
  );
});
