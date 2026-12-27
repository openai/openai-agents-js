import { z } from 'zod';
import { describe, it, expect } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import {
  RemoteRunInputQueue,
  InMemoryRunInputQueue,
  RunInputQueue,
} from '../src';

class Store extends RemoteRunInputQueue {
  reads: string[][] = [];
  lose = false;
  constructor(readonly data = new Map<string, Uint8Array>()) {
    super({ pollIntervalMs: 5 });
  }
  async readFields(names: readonly string[]) {
    this.reads.push([...names]);
    return new Map(
      names.flatMap((n) =>
        this.data.has(n) ? [[n, this.data.get(n)!] as const] : [],
      ),
    );
  }
  async commit(
    head: Uint8Array | undefined,
    changes: ReadonlyMap<string, Uint8Array | null>,
  ) {
    if (this.data.get('head') !== head) return false;
    for (const [key, value] of changes)
      if (value) this.data.set(key, value);
      else this.data.delete(key);
    if (this.lose) throw Error('private backend detail');
    return true;
  }
}
describe('remote submissions', () => {
  it('orders concurrent producers, deduplicates before quota and transfers an exact prefix', async () => {
    expect(InMemoryRunInputQueue).toBe(RunInputQueue);
    const a = new Store(),
      b = new Store(a.data);
    const send = (q: Store, id: string) =>
      q.addInput('same', { messageId: id });
    await Promise.all([send(a, 'a'), send(b, 'b'), send(b, 'b')]);
    expect(b.reads.flat().some((field) => field.startsWith('text:'))).toBe(
      false,
    );
    const list = await a.getPendingInput();
    expect(list.map((m) => m.sequence)).toEqual([1, 2]);
    expect(new Set(list.map((m) => m.id))).toEqual(new Set(['a', 'b']));
    await expect(b.confirmTransfer([list[1].id])).rejects.toThrow();
    await a.confirmTransfer([list[0].id]);
    b.lose = true;
    await b.steer('more', { messageId: 'c' });
    await send(b, list[0].id);
    await expect(b.steer('same', { messageId: 'a' })).rejects.toThrow(
      /different/,
    );
    expect(await b.takePendingInput()).toEqual([
      list[1],
      { id: 'c', sequence: 3, kind: 'steer', text: 'more' },
    ]);
    expect(await a.getPendingInput()).toEqual([]);
  });
  it('enforces the shared byte budget and rejects stale operator decisions', async () => {
    const q = new Store();
    const before = await q.inspectRecovery();
    const text = 'é'.repeat(32768);
    const writes = await Promise.allSettled(
      ['a', 'b'].map((messageId) => q.addInput(text, { messageId })),
    );
    expect(writes.filter((w) => w.status === 'fulfilled')).toHaveLength(1);
    const [msg] = await q.getPendingInput();
    expect(await q.addInput(text, { messageId: msg.id })).toBe(msg.id);
    await expect(
      q.recover({ ...before, dispositions: new Map() }),
    ).rejects.toThrow();
    q.data.set('text:' + msg.id, new Uint8Array([255]));
    await expect(q.getPendingInput()).rejects.toThrow(/record format/);
  });
});

import {
  Agent,
  Runner,
  InputGuardrailTripwireTriggered,
  GuardrailExecutionError,
  tool,
  MemorySession,
  ModelTimeoutError,
} from '../src';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  modelResponder,
} from '../src/testing';

class Interruptible extends ScriptedModel {
  getLiveInputMode() {
    return 'steer' as const;
  }
}
for (const stream of [false, true]) {
  for (const remote of [false, true]) {
    it(`steers only the open request and keeps the run alive (remote=${remote}, stream=${stream})`, async () => {
      const q = remote ? new Store() : new RunInputQueue();
      const producer = q instanceof Store ? new Store(q.data) : q;
      const session = new MemorySession();
      const model = new Interruptible([
        modelResponder(async ({ request }) => {
          const signal = request.signal!;
          const stopped = new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          );
          await producer.steer('change the time');
          await stopped;
          signal.throwIfAborted();
          return [];
        }),
        [assistantMessage('corrected')],
      ]);
      const runner = new Runner({ tracingDisabled: true });
      let starts = 0;
      runner.on('agent_start', () => starts++);
      const agent = new Agent({ name: 'editor', model });
      const opts = { inputQueue: q, session };
      const result = stream
        ? await runner.run(agent, 'draft', { ...opts, stream: true })
        : await runner.run(agent, 'draft', opts);
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('corrected');
      // The interrupted request was already dispatched and counts toward the budget.
      expect(result.state._currentTurn).toBe(2);
      expect(starts).toBe(1);
      expect(model.calls[1].request.input).toMatchObject([
        { content: 'draft' },
        { content: 'change the time' },
      ]);
      expect(await session.getItems()).toMatchObject([
        { content: 'draft' },
        { content: 'change the time' },
        { role: 'assistant' },
      ]);
      expect(await q.takePendingInput()).toEqual([]);
    });
  }

  it(`keeps one remote owner and defers corrections on a queue-only model (stream=${stream})`, async () => {
    const a = new Store(),
      b = new Store(a.data);
    const runner = new Runner({ tracingDisabled: true });
    const model = new ScriptedModel([
      modelResponder(async ({ request }) => {
        await b.steer('first');
        await expect(
          runner.run(
            new Agent({ name: 'other', model: new ScriptedModel() }),
            'no',
            { inputQueue: b },
          ),
        ).rejects.toThrow(/owner/);
        await expect(b.takePendingInput()).rejects.toThrow();
        expect(request.signal?.aborted).toBeFalsy();
        return [assistantMessage('original')];
      }),
      [assistantMessage('replacement')],
    ]);
    const agent = new Agent({ name: 'writer', model });
    const result = stream
      ? await runner.run(agent, 'task', { inputQueue: a, stream: true })
      : await runner.run(agent, 'task', { inputQueue: a });
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toBe('replacement');
    expect(model.calls[1].request.input).toMatchObject([
      { content: 'task' },
      { role: 'assistant' },
      { content: 'first' },
    ]);
    expect(await b.inspectRecovery()).toMatchObject({
      active: false,
      pending: [],
      applying: [],
    });
  });

  it(`retains a rejected remote batch before later arrivals (stream=${stream})`, async () => {
    const q = new Store();
    await q.addInput('A');
    await q.addInput('B');
    const agent = new Agent({
      name: 'writer',
      model: new ScriptedModel([[assistantMessage('ok')]]),
      inputGuardrails: [
        {
          name: 'check',
          execute: async ({ input }) => {
            if (input === 'B') await q.addInput('C');
            return { tripwireTriggered: input === 'B', outputInfo: undefined };
          },
        },
      ],
    });
    const runner = new Runner({ tracingDisabled: true });
    await expect(
      stream
        ? (await runner.run(agent, 'task', { inputQueue: q, stream: true }))
            .completed
        : runner.run(agent, 'task', { inputQueue: q }),
    ).rejects.toBeInstanceOf(InputGuardrailTripwireTriggered);
    expect((await q.takePendingInput()).map((m) => m.text)).toEqual([
      'A',
      'B',
      'C',
    ]);
  });
}

it('invalidates delayed consumer work and requires an explicit disposition per applying ID', async () => {
  const worker = new Store(),
    operator = new Store(worker.data);
  await operator.addInput('keep', { messageId: 'one' });
  const runner = new Runner({ tracingDisabled: true });
  const model = new ScriptedModel([
    [assistantMessage('first')],
    modelResponder(async () => {
      const snapshot = await operator.inspectRecovery();
      expect(snapshot.applying.map((m) => m.id)).toEqual(['one']);
      await expect(
        operator.recover({ ...snapshot, dispositions: new Map() }),
      ).rejects.toThrow();
      await operator.recover({
        ...snapshot,
        dispositions: new Map([['one', 'retry']]),
      });
      await operator.addInput('later');
      return [assistantMessage('stale')];
    }),
  ]);
  await expect(
    runner.run(new Agent({ name: 'old', model }), 'task', {
      inputQueue: worker,
    }),
  ).rejects.toThrow(/ownership/);
  expect((await operator.takePendingInput()).map((m) => m.text)).toEqual([
    'keep',
    'later',
  ]);
});

it('does not let a delayed steering retry interrupt the replacement request', async () => {
  const consumer = new Store();
  const runner = new Runner({ tracingDisabled: true });
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached!: () => void;
  const blocked = new Promise<void>((resolve) => {
    reached = resolve;
  });
  class Delayed extends Store {
    override async commit(...args: Parameters<Store['commit']>) {
      reached();
      await barrier;
      return super.commit(...args);
    }
  }
  const producer = new Delayed(consumer.data);
  let send: Promise<string>;
  const model = new Interruptible([
    modelResponder(async () => {
      send = producer.steer('late');
      await blocked;
      await consumer.addInput('next');
      return [assistantMessage('first')];
    }),
    modelResponder(async ({ request }) => {
      release();
      await send;
      expect(request.signal?.aborted).toBe(false);
      return [assistantMessage('second')];
    }),
    [assistantMessage('last')],
  ]);
  const result = await runner.run(
    new Agent({ name: 'worker', model }),
    'draft',
    { inputQueue: consumer },
  );
  expect(result.finalOutput).toBe('last');
  expect(model.calls[2].request.input).toMatchObject([
    { content: 'draft' },
    { role: 'assistant' },
    { content: 'next' },
    { role: 'assistant' },
    { content: 'late' },
  ]);
});

it('resolves a correction during preparation before charging a turn', async () => {
  const q = new RunInputQueue();
  const model = new Interruptible([[assistantMessage('only answer')]]);
  let first = true;
  const runner = new Runner({ tracingDisabled: true });
  const result = await runner.run(
    new Agent({ name: 'writer', model }),
    'draft',
    {
      inputQueue: q,
      maxTurns: 1,
      callModelInputFilter: ({ modelData }) => {
        if (first) {
          first = false;
          q.steer('corrected');
        }
        return modelData;
      },
    },
  );
  expect(result.finalOutput).toBe('only answer');
  expect(model.calls[0].request.input).toMatchObject([
    { content: 'draft' },
    { content: 'corrected' },
  ]);
});

it('does not replay input saved by a Session when dispatch fails', async () => {
  const q = new Store(),
    session = new MemorySession();
  await q.addInput('saved');
  const model = new ScriptedModel([
    [assistantMessage('first')],
    modelResponder(() => {
      throw Error('dispatch failed');
    }),
  ]);
  await expect(
    new Runner({ tracingDisabled: true }).run(
      new Agent({ name: 'worker', model }),
      'task',
      { inputQueue: q, session },
    ),
  ).rejects.toThrow('dispatch failed');
  expect(await session.getItems()).toMatchObject([
    { content: 'task' },
    { role: 'assistant' },
    { content: 'saved' },
  ]);
  expect(await q.takePendingInput()).toEqual([]);
});

it('does not expose backend details or treat a failed watcher as a correction', async () => {
  class Broken extends Store {
    override async *watchChanges(): AsyncGenerator<void> {
      yield;
      throw Error('private backend detail');
    }
  }
  const q = new Broken();
  const model = new Interruptible([
    modelResponder(async ({ request }) => {
      const signal = request.signal!;
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
      signal.throwIfAborted();
      return [];
    }),
  ]);
  await expect(
    new Runner({ tracingDisabled: true }).run(
      new Agent({ name: 'worker', model }),
      'draft',
      { inputQueue: q },
    ),
  ).rejects.toThrow('Remote input watcher failed.');
  expect(await q.inspectRecovery()).toMatchObject({ active: false });
});

it.each([false, true])(
  'settles both admissions on a replacement before the next end hook (stream=%s)',
  async (stream) => {
    const q = new Store();
    await q.addInput('before');
    const model = new Interruptible([
      [assistantMessage('original')],
      modelResponder(async ({ request }) => {
        const stopped = delay(3000, undefined, { signal: request.signal });
        await q.steer('after');
        await stopped;
        return [];
      }),
      [assistantMessage('accepted')],
    ]);
    const agent = new Agent({ name: 'editor', model });
    const runner = new Runner({ tracingDisabled: true });
    let starts = 0;
    runner.on('agent_start', () => starts++);
    runner.on('agent_end', (_context, _agent, answer) => {
      if (answer === 'accepted') throw Error('end failed');
    });
    await expect(
      stream
        ? (await runner.run(agent, 'first', { inputQueue: q, stream: true }))
            .completed
        : runner.run(agent, 'first', { inputQueue: q }),
    ).rejects.toThrow('end failed');
    expect(model.calls[2].request.input).toMatchObject([
      { content: 'first' },
      { role: 'assistant' },
      { content: 'before' },
      { content: 'after' },
    ]);
    expect(starts).toBe(1);
    expect(await q.inspectRecovery()).toMatchObject({
      pending: [],
      applying: [],
      active: false,
    });
  },
);
it('joins a custom watcher whose cancellable wait rejects on normal shutdown', async () => {
  class Waiting extends Store {
    override async *watchChanges(signal: AbortSignal) {
      await delay(5000, undefined, { signal });
      yield;
    }
  }
  const q = new Waiting();
  const agent = new Agent({
    name: 'editor',
    model: new Interruptible([[assistantMessage('done')]]),
  });
  const result = await new Runner({ tracingDisabled: true }).run(
    agent,
    'first',
    { inputQueue: q },
  );
  expect(result.finalOutput).toBe('done');
});

it('exposes the staged state if a successful final transfer loses its reply and reconciliation fails', async () => {
  class Outage extends Store {
    offline = false;
    override async readFields(names: readonly string[]) {
      if (this.offline) throw Error('private read error');
      return super.readFields(names);
    }
    override async commit(...args: Parameters<Store['commit']>) {
      const ok = await super.commit(...args);
      if (ok && args[1].has('receipt:withheld')) {
        this.offline = true;
        throw Error('private write error');
      }
      return ok;
    }
  }
  const q = new Outage();
  await q.addInput('withheld', { messageId: 'withheld' });
  const model = new ScriptedModel([
    [assistantMessage('draft')],
    [assistantMessage('final')],
  ]);
  const agent = new Agent({ name: 'editor', model });
  const error = await new Runner({ tracingDisabled: true })
    .run(agent, 'task', {
      inputQueue: q,
      callModelInputFilter: ({ modelData }) => ({
        input: modelData.input.filter(
          (i) => !('content' in i && i.content === 'withheld'),
        ),
      }),
    })
    .then(
      () => undefined,
      (error) => error,
    );
  expect(error?.state?.pendingInput).toMatchObject([{ content: 'withheld' }]);
  q.offline = false;
  expect(await q.getPendingInput()).toEqual([]);
});

for (const stream of [false, true]) {
  it.each(['prepare', 'dispatch'])(
    'keeps omitted input recoverable after a %s correction (stream=' +
      stream +
      ')',
    async (phase) => {
      const q = new Store();
      await q.addInput('omit');
      let corrected = false;
      const model = new Interruptible([
        [assistantMessage('draft')],
        ...(phase === 'dispatch'
          ? [
              modelResponder(async ({ request }) => {
                corrected = true;
                const wait = delay(3000, undefined, { signal: request.signal });
                await q.steer('send');
                await wait;
                return [];
              }),
            ]
          : []),
        [assistantMessage('accepted')],
      ]);
      const agent = new Agent({ name: 'editor', model });
      const runner = new Runner({
        tracingDisabled: true,
        callModelInputFilter: async ({ modelData }) => {
          if (corrected)
            return {
              input: modelData.input.filter(
                (i) => !('content' in i && i.content === 'omit'),
              ),
            };
          if (
            phase === 'prepare' &&
            modelData.input.some((i) => 'content' in i && i.content === 'omit')
          ) {
            corrected = true;
            await q.steer('send');
          }
          return modelData;
        },
      });
      runner.on('agent_end', (_ctx, _agent, output) => {
        if (output === 'accepted') throw Error('hook failed');
      });
      if (stream) {
        const result = await runner.run(agent, 'start', {
          stream: true,
          inputQueue: q,
        });
        await expect(result.completed).rejects.toThrow('hook failed');
        expect(result.state.pendingInput).toMatchObject([{ content: 'omit' }]);
      } else {
        await expect(
          runner.run(agent, 'start', { inputQueue: q }),
        ).rejects.toThrow('hook failed');
        expect(await q.getPendingInput()).toMatchObject([{ text: 'omit' }]);
      }
      expect(model.calls.at(-1)?.request.input).toMatchObject([
        { content: 'start' },
        { role: 'assistant' },
        { content: 'send' },
      ]);
    },
  );
  it(
    'cancels during the last remote read without starting another turn (stream=' +
      stream +
      ')',
    async () => {
      const controller = new AbortController();
      let cancel = false;
      class Cancelling extends Store {
        override async readFields(names: readonly string[]) {
          const fields = await super.readFields(names);
          if (cancel) controller.abort();
          return fields;
        }
      }
      const q = new Cancelling();
      await q.addInput('more');
      const model = new Interruptible([
        [assistantMessage('draft')],
        [assistantMessage('later')],
      ]);
      const runner = new Runner({
        tracingDisabled: true,
        callModelInputFilter: ({ modelData }) => {
          cancel = modelData.input.some(
            (i) => 'content' in i && i.content === 'more',
          );
          return modelData;
        },
      });
      const agent = new Agent({ name: 'editor', model });
      const opts = { inputQueue: q, signal: controller.signal };
      if (stream) {
        const result = await runner.run(agent, 'start', {
          ...opts,
          stream: true,
        });
        await result.completed;
        expect(result.state._currentTurn).toBe(1);
        expect(model.calls).toHaveLength(1);
        const resumed = await runner.run(agent, result.state, {
          inputQueue: q,
        });
        expect(resumed.finalOutput).toBe('later');
        expect(model.calls[1].request.input).toMatchObject([
          { content: 'start' },
          { role: 'assistant' },
          { content: 'more' },
        ]);
      } else {
        await expect(
          runner.run(agent, 'start', {
            ...opts,
            cooperativeCancellation: true,
          }),
        ).rejects.toThrow();
        expect(model.calls).toHaveLength(1);
      }
      expect(await q.inspectRecovery()).toMatchObject({ active: false });
    },
  );
}

it('reconciles a lost submission reply after a worker already settled the ID', async () => {
  class Delayed extends Store {
    override async commit(
      ...args: Parameters<Store['commit']>
    ): Promise<boolean> {
      if (!(await super.commit(...args))) return false;
      await new Store(this.data).takePendingInput();
      throw Error('reply lost');
    }
  }
  const q = new Delayed();
  const submit = () => q.addInput('follow', { messageId: 'm1' });
  expect(await submit()).toBe('m1');
  expect(await submit()).toBe('m1');
  expect(await q.getPendingInput()).toEqual([]);
  await expect(q.steer('follow', { messageId: 'm1' })).rejects.toThrow(
    /different/,
  );
});
it.each([false, true])(
  'preserves the original timeout if watcher cleanup fails (stream=%s)',
  async (stream) => {
    class Broken extends Store {
      override async *watchChanges(signal: AbortSignal): AsyncGenerator<void> {
        yield* super.watchChanges(signal);
        throw Error('private shutdown');
      }
    }
    const timeout = new ModelTimeoutError({ timeoutMs: 1200 });
    const model = new Interruptible([
      modelResponder(async () => {
        throw timeout;
      }),
    ]);
    const runner = new Runner({ tracingDisabled: true });
    const agent = new Agent({ name: 'editor', model });
    const inputQueue = new Broken();
    await expect(
      stream
        ? (await runner.run(agent, 'start', { inputQueue, stream: true }))
            .completed
        : runner.run(agent, 'start', { inputQueue }),
    ).rejects.toBe(timeout);
    expect(timeout.state).toBeDefined();
    expect(await inputQueue.inspectRecovery()).toMatchObject({ active: false });
  },
);

it.each([
  { stream: true },
  { stream: true, timeoutMs: 30000 },
  { stream: false, timeoutMs: 30000 },
])(
  'records the terminal model failure if a correction arrives during retry advice (stream=$stream, timeout=$timeoutMs)',
  async ({ stream, timeoutMs }) => {
    const inputQueue = new RunInputQueue();
    class Failing extends Interruptible {
      override async getRetryAdvice() {
        inputQueue.steer('correction');
        return undefined;
      }
    }
    const failure = Error('transport');
    const model = new Failing([
      modelResponder(async () => {
        throw failure;
      }),
      [assistantMessage('unexpected')],
    ]);
    const runner = new Runner({ tracingDisabled: true });
    const agent = new Agent({
      name: 'writer',
      model,
      modelSettings: { timeoutMs },
    });
    if (stream) {
      const result = await runner.run(agent, 'task', {
        inputQueue,
        stream: true,
      });
      await expect(result.completed).rejects.toBe(failure);
      expect(result.failureStage).toBe('model');
    } else
      await expect(runner.run(agent, 'task', { inputQueue })).rejects.toBe(
        failure,
      );
    expect(model.calls).toHaveLength(1);
    expect(inputQueue.takePendingInput()).toEqual(['correction']);
  },
);

it.each([false, true])(
  'applies a correction before an authorized retry (stream=%s)',
  async (stream) => {
    const inputQueue = new RunInputQueue();
    const model = new Interruptible([
      modelResponder(async () => {
        throw Error('transport');
      }),
      [assistantMessage('updated')],
    ]);
    const agent = new Agent({
      name: 'writer',
      model,
      modelSettings: {
        timeoutMs: 30000,
        retry: {
          maxRetries: 1,
          policy: () => {
            inputQueue.steer('correction');
            return { retry: true, delayMs: 30000 };
          },
        },
      },
    });
    const runner = new Runner({ tracingDisabled: true });
    const result = stream
      ? await runner.run(agent, 'task', { inputQueue, stream: true })
      : await runner.run(agent, 'task', { inputQueue });
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toBe('updated');
    expect(model.calls).toHaveLength(2);
    expect(model.calls[1].request.input).toMatchObject([
      { content: 'task' },
      { content: 'correction' },
    ]);
  },
);

it.each([false, true])(
  'keeps the timeout and the unread correction during transport cleanup (stream=%s)',
  async (stream) => {
    const inputQueue = new RunInputQueue();
    const model = new Interruptible([
      modelResponder(async ({ request }) => {
        const signal = request.signal!;
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        inputQueue.steer('correction');
        throw signal.reason;
      }),
      [assistantMessage('unexpected')],
    ]);
    const runner = new Runner({ tracingDisabled: true });
    const agent = new Agent({
      name: 'writer',
      model,
      modelSettings: { timeoutMs: 25 },
    });
    const outcome = stream
      ? (await runner.run(agent, 'task', { inputQueue, stream: true }))
          .completed
      : runner.run(agent, 'task', { inputQueue });
    const failure = await outcome.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      code: 'ETIMEDOUT',
      state: expect.anything(),
    });
    expect(model.calls).toHaveLength(1);
    expect(inputQueue.takePendingInput()).toEqual(['correction']);
  },
);

it.each([false, true])(
  'handles rejected retry advice after interrupting a timed request (stream=%s)',
  async (stream) => {
    const inputQueue = new RunInputQueue();
    class Checking extends Interruptible {
      override async getRetryAdvice({
        request,
      }: Parameters<ScriptedModel['getRetryAdvice']>[0]) {
        if (request.signal?.aborted) throw Error('advice cancelled');
        return undefined;
      }
    }
    const model = new Checking([
      modelResponder(async ({ request }) => {
        inputQueue.steer('correction');
        request.signal!.throwIfAborted();
        return [];
      }),
      [assistantMessage('updated')],
    ]);
    const runner = new Runner({ tracingDisabled: true });
    const agent = new Agent({
      name: 'writer',
      model,
      modelSettings: { timeoutMs: 30000 },
    });
    const result = stream
      ? await runner.run(agent, 'task', { inputQueue, stream: true })
      : await runner.run(agent, 'task', { inputQueue });
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toBe('updated');
    expect(model.calls).toHaveLength(2);
    // Allow Vitest to observe any unhandled advice rejection.
    await delay(0);
  },
);

for (const stream of [false, true]) {
  it.each(['tripwire', 'error', 'pending'] as const)(
    `checks parallel guardrails after the remote preflight (%s, stream=${stream})`,
    async (status) => {
      let preflight = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      class Preflight extends Store {
        override async readFields(names: readonly string[]) {
          if (preflight && names.length === 1 && names[0] === 'head') {
            preflight = false;
            if (status !== 'pending') {
              release();
              // Let the guardrail settle while the head read is still pending.
              await delay(0);
            }
          }
          return super.readFields(names);
        }
      }
      const inputQueue = new Preflight();
      const model = new Interruptible([
        modelResponder(async () => {
          // A healthy check may still be running at dispatch.
          release();
          return [assistantMessage('done')];
        }),
      ]);
      const agent = new Agent({
        name: 'editor',
        model,
        inputGuardrails: [
          {
            name: 'check',
            runInParallel: true,
            execute: async () => {
              await gate;
              if (status === 'error') throw Error('guard failed');
              return {
                tripwireTriggered: status === 'tripwire',
                outputInfo: null,
              };
            },
          },
        ],
      });
      const runner = new Runner({
        tracingDisabled: true,
        callModelInputFilter: ({ modelData }) => {
          preflight = true;
          return modelData;
        },
      });
      const result = stream
        ? await runner.run(agent, 'task', { inputQueue, stream: true })
        : undefined;
      const finished = result
        ? result.completed
        : runner.run(agent, 'task', { inputQueue });
      if (status === 'pending') {
        await finished;
        expect(model.calls).toHaveLength(1);
      } else {
        await expect(finished).rejects.toBeInstanceOf(
          status === 'error'
            ? GuardrailExecutionError
            : InputGuardrailTripwireTriggered,
        );
        expect(model.calls).toHaveLength(0);
        if (result) expect(result.state._currentTurn).toBe(0);
      }
      expect(await inputQueue.inspectRecovery()).toMatchObject({
        active: false,
      });
    },
  );
}

for (const stream of [false, true]) {
  it.each([false, true])(
    `prevents server replay after a failed post-response read (tool=%s, stream=${stream})`,
    async (useTool) => {
      let fail = false;
      class Once extends Store {
        override async readFields(names: readonly string[]) {
          if (fail && names.includes('head')) {
            fail = false;
            throw Error('temporarily unavailable');
          }
          return super.readFields(names);
        }
      }
      const inputQueue = new Once();
      const model = new ScriptedModel([
        ...(useTool
          ? [[functionCall('lookup', {}, { callId: 'lookup' })]]
          : []),
        modelResponder(() => {
          fail = true;
          return [assistantMessage('accepted')];
        }),
        [assistantMessage('unexpected replay')],
      ]);
      const agent = new Agent({
        name: 'editor',
        model,
        tools: [
          tool({
            name: 'lookup',
            description: 'Look up.',
            parameters: z.object({}),
            execute: () => 'ok',
          }),
        ],
      });
      const options = { inputQueue, conversationId: 'conv' };
      const runner = new Runner({ tracingDisabled: true });
      const result = stream
        ? await runner.run(agent, 'draft', { ...options, stream: true })
        : undefined;
      const finished = result
        ? result.completed
        : runner.run(agent, 'draft', options);
      await expect(finished).rejects.toThrow(/Cannot read remote input/);
      const state =
        result?.state ?? (await finished.catch((error) => error.state));
      expect(await inputQueue.inspectRecovery()).toMatchObject({
        active: false,
      });
      await expect(runner.run(agent, state, options)).rejects.toThrow(
        /accepted model response could not be processed/i,
      );
      expect(model.calls).toHaveLength(useTool ? 2 : 1);
    },
  );
}

it('reconciles a Session abort independently of an interrupted model', async () => {
  const inputQueue = new RunInputQueue();
  const failure = new DOMException('Session reply lost', 'AbortError');
  class Session extends MemorySession {
    fail = true;
    override async addItems(items: Parameters<MemorySession['addItems']>[0]) {
      await super.addItems(items);
      if (
        this.fail &&
        items.some((i) => 'content' in i && i.content === 'detail')
      ) {
        this.fail = false;
        inputQueue.steer('correction');
        throw failure;
      }
    }
  }
  const session = new Session();
  let started!: () => void;
  const modelStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const model = new Interruptible([
    [functionCall('lookup', {}, { callId: 'lookup' })],
    modelResponder(async ({ request }) => {
      started();
      const signal = request.signal!;
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      signal.throwIfAborted();
      return [];
    }),
    [assistantMessage('done')],
  ]);
  const agent = new Agent({
    name: 'editor',
    model,
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        needsApproval: true,
        execute: () => 'ok',
      }),
    ],
  });
  const runner = new Runner({ tracingDisabled: true });
  const { state, interruptions } = await runner.run(agent, 'task', { session });
  state.addInput('detail');
  state.approve(interruptions[0]);
  const resume = new Runner({
    tracingDisabled: true,
    inputGuardrails: [
      {
        name: 'parallel',
        execute: async () => {
          await modelStarted;
          return { tripwireTriggered: false, outputInfo: null };
        },
      },
    ],
  });
  await expect(resume.run(agent, state, { session, inputQueue })).rejects.toBe(
    failure,
  );
  expect(model.calls).toHaveLength(2);
  expect(inputQueue.pendingInput).toEqual(['correction']);
  expect(
    (await resume.run(agent, state, { session, inputQueue })).finalOutput,
  ).toBe('done');
  expect(
    (await session.getItems()).filter((i) => 'role' in i && i.role === 'user'),
  ).toMatchObject([
    { content: 'task' },
    { content: 'detail' },
    { content: 'correction' },
  ]);
});
