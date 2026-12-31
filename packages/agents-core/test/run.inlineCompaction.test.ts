import { z } from 'zod';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  Agent,
  type AgentInputItem,
  type RunContext,
  type Session,
  type SessionHistoryTransactionArgs,
  MemorySession,
  RunInputQueue,
  Runner,
  RunState,
  shellTool,
  tool,
  user,
} from '../src';
import {
  assistantMessage,
  functionCall,
  modelResponder,
  ScriptedModel,
} from '../src/testing';
import { FakeShell } from './stubs';
import {
  createApprovalRun,
  UncertainAppendSession,
} from './fixtures/sessionWriteRecovery';

const marker = { type: 'compaction', encrypted_content: 'opaque' } as const;

it.each([false, true])(
  'keeps a turn committed after the compacting request started (stream=%s)',
  async (stream) => {
    const runner = new Runner({ tracingDisabled: true });
    const session = new MemorySession();
    const first = assistantMessage('First answer');
    const second = assistantMessage('Second answer');
    const model = new ScriptedModel([
      modelResponder(async () => {
        const other = new Agent({
          name: 'Other',
          model: new ScriptedModel([[first]]),
        });
        await runner.run(other, [user('first')], { session });
        return [marker, second];
      }),
      [marker, assistantMessage('Next answer')],
    ]);
    const agent = new Agent({ name: 'Compacting', model });

    if (stream) {
      const result = await runner.run(agent, [user('second')], {
        session,
        stream: true,
      });
      await result.completed;
    } else {
      await runner.run(agent, [user('second')], { session });
    }

    const history = [user('first'), first, user('second'), second];
    expect(await session.getItems()).toEqual(history);
    await runner.run(agent, [user('next')], { session });
    expect(model.calls[1].request.input).toEqual([...history, user('next')]);
    expect(await session.getItems()).toEqual([
      marker,
      assistantMessage('Next answer'),
    ]);
  },
);

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}

it.each([false, true])(
  'keeps a competing append through replacement or rollback (fail=%s)',
  async (fail) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warning.mockRestore());
    const requested = gate();
    const clearing = gate();
    const proceed = gate();
    const original = user('original');
    const first = assistantMessage('First answer');
    const second = assistantMessage('Second answer');
    class PausedSession extends MemorySession {
      private failOnce = fail;
      override async clearSession() {
        clearing.open();
        await proceed.ready;
        await super.clearSession();
        if (this.failOnce) {
          this.failOnce = false;
          throw new Error('clear failed');
        }
      }
    }
    const session = new PausedSession({ initialItems: [original] });
    const runner = new Runner({ tracingDisabled: true });
    const other = new Agent({
      name: 'Other',
      model: new ScriptedModel([
        modelResponder(async () => {
          requested.open();
          await clearing.ready;
          return [second];
        }),
      ]),
    });
    const appending = runner.run(other, [user('second')], { session });
    await requested.ready;
    const agent = new Agent({
      name: 'Compacting',
      model: new ScriptedModel([[marker, first]]),
    });
    const replacing = runner.run(agent, [user('first')], { session });
    await clearing.ready;
    // Let the already running request reach persistence while clear is suspended.
    await new Promise<void>((resolve) => setImmediate(resolve));
    proceed.open();
    if (fail) await expect(replacing).rejects.toThrow('clear failed');
    else await replacing;
    await appending;
    expect(warning).toHaveBeenCalledTimes(fail ? 1 : 0);
    expect(await session.getItems()).toEqual([
      ...(fail ? [original] : [marker, first]),
      user('second'),
      second,
    ]);
  },
);

it.each(['before', 'after'] as const)(
  'recovers an approved append rejected %s commit after waiting for an input marker',
  async (failure) => {
    const runner = new Runner({ tracingDisabled: true });
    const session = new UncertainAppendSession();
    const { agent, execute, model } = createApprovalRun();
    const requested = gate();
    const respond = gate();
    const replacing = gate();
    const finish = gate();
    const answer = assistantMessage('Peer answer');
    const peer = new Agent({
      name: 'Peer',
      model: new ScriptedModel([
        modelResponder(async () => {
          requested.open();
          await respond.ready;
          return [answer];
        }),
      ]),
    });
    // The caller marker predates the pause, so replacement retains the new call.
    const publisher = runner.run(peer, [marker, user('peer')], { session });
    await requested.ready;
    const paused = await runner.run(agent, [user('task')], { session });
    paused.state.approve(paused.interruptions[0]!);
    const append = session.addItems.bind(session);
    vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
      replacing.open();
      await finish.ready;
      await append(items);
      session.failNextAppend(failure);
    });
    respond.open();
    await replacing.ready;
    const read = session.getItems.bind(session);
    vi.spyOn(session, 'getItems').mockImplementationOnce(async () => {
      const snapshot = await read();
      // Release the replacement only after the resume has read the old history.
      setImmediate(finish.open);
      return snapshot;
    });
    const failed = await runner.run(agent, paused.state, {
      session,
      stream: true,
    });
    await expect(failed.completed).rejects.toThrow(
      failure === 'before' ? /before commit/ : /acknowledgement lost/,
    );
    await publisher;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
    const state = await RunState.fromString(agent, failed.state.toString());
    const resumed = await runner.run(agent, state, { session });
    expect(resumed.finalOutput).toBe('done');
    expect(resumed.state._pendingSessionWrite).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    const expected = [
      marker,
      user('task'),
      expect.objectContaining({
        type: 'function_call',
        callId: 'approval-call',
      }),
      user('peer'),
      answer,
      expect.objectContaining({
        type: 'function_call_result',
        callId: 'approval-call',
      }),
      expect.objectContaining({ role: 'assistant' }),
    ];
    expect(await session.getItems()).toEqual(expected);
    model.enqueue([assistantMessage('Next answer')]);
    await runner.run(agent, [user('next')], { session });
    expect(model.calls[2].request.input).toEqual([...expected, user('next')]);
  },
);

it('refreshes a restored prepared append when a peer finishes during the history read', async () => {
  const runner = new Runner({ tracingDisabled: true });
  const session = new UncertainAppendSession();
  const shell = new FakeShell();
  const call = {
    type: 'shell_call' as const,
    callId: 'approval-call',
    status: 'in_progress' as const,
    action: { commands: ['pwd'] },
  };
  const model = new ScriptedModel([[call], [assistantMessage('done')]]);
  const agent = new Agent({
    name: 'Local',
    tools: [shellTool({ shell, needsApproval: true })],
    model,
  });
  const writing = gate();
  const committed = gate();
  const finish = gate();
  const answer = assistantMessage('Peer answer');
  const peer = new Agent({
    name: 'Peer',
    model: new ScriptedModel([[answer]]),
  });
  const append = session.addItems.bind(session);
  vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
    writing.open();
    await finish.ready;
    await append(items);
    committed.open();
  });
  const publisher = runner.run(peer, [user('peer')], { session });
  await writing.ready;
  const paused = await runner.run(agent, [user('task')], { session });
  paused.state.approve(paused.interruptions[0]!);
  session.failNextItemsRead();
  await expect(runner.run(agent, paused.state, { session })).rejects.toThrow(
    'history read rejected',
  );
  const prepared = await RunState.fromString(agent, paused.state.toString());
  const read = session.getItems.bind(session);
  vi.spyOn(session, 'getItems')
    .mockImplementationOnce(async () => {
      const snapshot = await read();
      finish.open();
      await committed.ready;
      session.failNextAppend('after');
      return snapshot;
    })
    .mockImplementationOnce(async () => {
      // The storage call settled during the first read. The peer finishes
      // its remaining bookkeeping during the refresh, before our dispatch.
      const snapshot = await read();
      await publisher;
      return snapshot;
    });
  await expect(runner.run(agent, prepared, { session })).rejects.toThrow(
    'acknowledgement lost',
  );
  await publisher;
  expect(model.calls).toHaveLength(1);
  const resumed = await runner.run(agent, prepared, { session });
  expect(resumed.finalOutput).toBe('done');
  expect(shell.calls).toHaveLength(1);
  expect(await session.getItems()).toEqual([
    user('task'),
    expect.objectContaining(call),
    user('peer'),
    answer,
    expect.objectContaining({
      type: 'shell_call_output',
      callId: 'approval-call',
    }),
    expect.objectContaining({ role: 'assistant' }),
  ]);
});

it('keeps an already saved input queue turn once when a later response loses ownership', async () => {
  const runner = new Runner({ tracingDisabled: true });
  const session = new MemorySession();
  const inputQueue = new RunInputQueue();
  inputQueue.addInput('detail');
  const other = new Agent({
    name: 'Other',
    model: new ScriptedModel([[assistantMessage('Other answer')]]),
  });
  const agent = new Agent({
    name: 'Compacting',
    model: new ScriptedModel([
      [assistantMessage('Draft')],
      modelResponder(async () => {
        await runner.run(other, 'other', { session });
        return [marker, assistantMessage('Done')];
      }),
    ]),
  });
  await runner.run(agent, 'task', { session, inputQueue });
  expect(await session.getItems()).toMatchObject([
    { content: 'task' },
    assistantMessage('Draft'),
    { content: 'detail' },
    { content: 'other' },
    assistantMessage('Other answer'),
    assistantMessage('Done'),
  ]);
});

it('detects a competing write while the initial history read is suspended', async () => {
  const reading = gate();
  const proceed = gate();
  class PausedReadSession extends MemorySession {
    private pause = true;
    override async getItems(limit?: number) {
      const items = await super.getItems(limit);
      if (this.pause) {
        this.pause = false;
        reading.open();
        await proceed.ready;
      }
      return items;
    }
  }
  const session = new PausedReadSession();
  const runner = new Runner({ tracingDisabled: true });
  const first = assistantMessage('First answer');
  const second = assistantMessage('Second answer');
  const agent = new Agent({
    name: 'Compacting',
    model: new ScriptedModel([
      [marker, first],
      [marker, second],
    ]),
  });
  const pending = runner.run(agent, [user('second')], { session });
  await reading.ready;
  await runner.run(agent, [user('first')], { session });
  proceed.open();
  await pending;
  expect(await session.getItems()).toEqual([
    marker,
    first,
    user('second'),
    second,
  ]);
});

it('preserves injected live input when a competing turn invalidates the marker', async () => {
  const session = new MemorySession();
  const runner = new Runner({ tracingDisabled: true });
  const guidance = {
    type: 'message',
    role: 'system',
    content: 'brief',
  } as const;
  const answer = assistantMessage('Answer');
  const other = new Agent({
    name: 'Other',
    model: new ScriptedModel([[answer]]),
  });
  const model = new ScriptedModel([
    modelResponder(async () => {
      await runner.run(other, [user('other')], { session });
      return [marker, answer];
    }),
    [answer],
  ]);
  const agent = new Agent({ name: 'Compacting', model });
  await runner.run(agent, [user('task')], {
    session,
    inputQueue: new RunInputQueue(),
    callModelInputFilter: ({ modelData }) => ({
      input: [guidance, ...modelData.input],
    }),
  });
  const history = [user('other'), answer, guidance, user('task'), answer];
  expect(await session.getItems()).toEqual(history);
  await runner.run(agent, [user('next')], { session });
  expect(model.calls[1].request.input).toEqual([...history, user('next')]);
});

it.each([false, true])(
  'keeps leading guidance through a tool continuation only when the marker is discarded (overlap=%s)',
  async (overlap) => {
    const session = new MemorySession();
    const runner = new Runner({ tracingDisabled: true });
    const guidance = {
      type: 'message',
      role: 'system',
      content: 'brief',
    } as const;
    const first = assistantMessage('First');
    const other = new Agent({
      name: 'Other',
      model: new ScriptedModel([[first]]),
    });
    const answer = assistantMessage('Answer');
    const call = functionCall('lookup', {}, { callId: 'lookup' });
    const model = new ScriptedModel([
      modelResponder(async () => {
        if (overlap) await runner.run(other, [user('other')], { session });
        return [marker, call];
      }),
      [answer],
      [assistantMessage('Next')],
    ]);
    const agent = new Agent({
      name: 'Compacting',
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
    await runner.run(agent, [user('task')], {
      session,
      inputQueue: new RunInputQueue(),
      callModelInputFilter: ({ modelData }) => ({
        input: [guidance, ...modelData.input],
      }),
    });
    expect(model.calls[1].request.input).toMatchObject([
      guidance,
      marker,
      { type: 'function_call' },
      { type: 'function_call_result' },
    ]);
    const history = [
      ...(overlap
        ? [
            user('other'),
            first,
            { role: 'user', content: user('task').content },
            guidance,
          ]
        : [marker]),
      { type: 'function_call', callId: 'lookup' },
      { type: 'function_call_result', callId: 'lookup' },
      answer,
    ];
    expect(await session.getItems()).toMatchObject(history);
    await runner.run(agent, [user('next')], { session });
    expect(model.calls[2].request.input).toMatchObject([
      ...history,
      user('next'),
    ]);
  },
);

function approvalAgent(model: ScriptedModel) {
  return new Agent({
    name: 'Compacting',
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
}

it.each(['live', 'restored', 'restored stream', 'competing marker'] as const)(
  'only compacts a paused turn with its original live history binding (%s)',
  async (mode) => {
    const runner = new Runner({ tracingDisabled: true });
    const session = new MemorySession();
    const answer = assistantMessage('Task answer');
    const otherAnswer = assistantMessage('Other answer');
    const model = new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'lookup' })],
      [marker, answer],
      [assistantMessage('Next answer')],
    ]);
    const agent = approvalAgent(model);
    const paused = await runner.run(agent, [user('task')], { session });
    let state = paused.state;
    if (mode !== 'live') {
      const snapshot = state.toString();
      const other = new Agent({
        name: 'Other',
        model: new ScriptedModel([
          mode === 'competing marker' ? [marker, otherAnswer] : [otherAnswer],
        ]),
      });
      await runner.run(other, [user('other')], { session });
      state = await RunState.fromString(agent, snapshot);
    }
    state.approve(state.getInterruptions()[0]!);
    if (mode === 'restored stream') {
      const result = await runner.run(agent, state, { session, stream: true });
      await result.completed;
    } else {
      await runner.run(agent, state, { session });
    }

    const expected =
      mode === 'live'
        ? [marker, answer]
        : [
            user('task'),
            expect.objectContaining({
              type: 'function_call',
              callId: 'lookup',
            }),
            user('other'),
            otherAnswer,
            expect.objectContaining({
              type: 'function_call_result',
              callId: 'lookup',
            }),
            answer,
          ];
    expect(await session.getItems()).toEqual(expected);
    await runner.run(agent, [user('next')], { session });
    expect(model.calls[2].request.input).toEqual([...expected, user('next')]);
  },
);

it.each(['local shell', 'limited history'] as const)(
  'keeps the pending approval pair through competing compaction (%s)',
  async (scenario) => {
    const runner = new Runner({ tracingDisabled: true });
    const local = scenario === 'local shell';
    class WindowedSession extends MemorySession {
      limit = local ? Number.MAX_SAFE_INTEGER : 2;
      override getItems(limit = this.limit) {
        return super.getItems(limit);
      }
    }
    const session = new WindowedSession();
    const call = local
      ? {
          type: 'shell_call' as const,
          callId: 'lookup',
          status: 'completed' as const,
          action: { commands: ['pwd'] },
        }
      : functionCall('lookup', {}, { callId: 'lookup' });
    const answer = assistantMessage('Task answer');
    const next = assistantMessage('Next answer');
    const model = new ScriptedModel([[call], [marker, answer], [marker, next]]);
    const agent = local
      ? new Agent({
          name: 'Local',
          model,
          tools: [shellTool({ shell: new FakeShell(), needsApproval: true })],
        })
      : approvalAgent(model);
    const paused = await runner.run(agent, [user('task')], { session });
    const saved = paused.state.toString();

    const first = assistantMessage('First answer');
    const second = assistantMessage('Second answer');
    const otherModel = new ScriptedModel([[first], [marker, second]]);
    const other = new Agent({ name: 'Other', model: otherModel });
    await runner.run(other, [user('first')], { session });
    await runner.run(other, [user('second')], { session });
    if (!local) {
      expect(otherModel.calls[1].request.input).toEqual([
        user('first'),
        first,
        user('second'),
      ]);
    }

    const restored = await RunState.fromString(agent, saved);
    restored.approve(restored.getInterruptions()[0]!);
    await runner.run(agent, restored, { session });
    session.limit = Number.MAX_SAFE_INTEGER;
    const history = [
      user('task'),
      expect.objectContaining({ type: call.type, callId: 'lookup' }),
      user('first'),
      first,
      user('second'),
      second,
      expect.objectContaining({
        type: local ? 'shell_call_output' : 'function_call_result',
        callId: 'lookup',
      }),
      answer,
    ];
    expect(await session.getItems()).toEqual(history);
    await runner.run(agent, [user('next')], { session });
    expect(model.calls[2].request.input).toEqual([...history, user('next')]);
    expect(await session.getItems()).toEqual([marker, next]);
  },
);

it.each([
  'append',
  'replace',
  'identical pause',
  'overlapping pause',
  'delayed acknowledgement',
  'lost acknowledgement',
] as const)(
  'checks ownership of a streamed shell call on retry (%s)',
  async (operation) => {
    let committed!: () => void;
    let acknowledge!: () => void;
    const stored = new Promise<void>((resolve) => {
      committed = resolve;
    });
    const released = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    class RejectOnce extends MemorySession {
      beforeRejection?: () => Promise<void>;
      failed = false;
      override async addItems(items: AgentInputItem[]) {
        if (!this.failed && items.some((item) => item.type === 'shell_call')) {
          this.failed = true;
          if (operation === 'lost acknowledgement') await super.addItems(items);
          await this.beforeRejection?.();
          throw new Error('save failed');
        }
        await super.addItems(items);
        if (
          operation === 'delayed acknowledgement' &&
          items.some((item) => item.type === 'shell_call')
        ) {
          committed();
          await released;
        }
      }
    }
    const runner = new Runner({ tracingDisabled: true });
    const shell = new FakeShell();
    const answer = assistantMessage('done');
    const waiting = assistantMessage('waiting');
    const next = assistantMessage('next answer');
    const otherModel = new ScriptedModel([
      [marker, waiting],
      [marker, next],
    ]);
    const other = new Agent({ name: 'Other', model: otherModel });
    const call = {
      type: 'shell_call' as const,
      callId: 'pending',
      status: 'in_progress' as const,
      action: { commands: ['pwd'] },
    };
    // An older hosted occurrence can share the same provider ID.
    const earlier = operation === 'overlapping pause' ? [call] : [];
    const session = new RejectOnce({ initialItems: earlier });
    // Suspend the approved execution until the competing turn has saved.
    vi.spyOn(shell, 'run').mockImplementation(async () => {
      await runner.run(other, [user('other')], { session });
      return shell.result;
    });
    const prefix = operation === 'replace' ? [marker] : [];
    const local = new Agent({
      name: 'Local',
      model: new ScriptedModel([[...prefix, call], [answer]]),
      tools: [shellTool({ shell, needsApproval: true })],
    });
    const competing = local.clone({
      model: new ScriptedModel([[call], [answer]]),
    });
    const saveCompetingPause = async () => {
      const survivor = await runner.run(competing, [user('local')], {
        session,
      });
      expect(survivor.interruptions).toHaveLength(1);
      return survivor;
    };
    let competingRun: ReturnType<typeof saveCompetingPause> | undefined;
    if (
      operation === 'overlapping pause' ||
      operation === 'delayed acknowledgement'
    ) {
      session.beforeRejection = async () => {
        competingRun = saveCompetingPause();
        await (operation === 'delayed acknowledgement' ? stored : competingRun);
      };
    }
    const paused = await runner.run(local, [user('local')], {
      session,
      stream: true,
    });
    await expect(paused.completed).rejects.toThrow('save failed');
    paused.state.approve(paused.interruptions[0]!);
    if (operation === 'lost acknowledgement') {
      vi.spyOn(session, 'getItems').mockRejectedValueOnce(
        new Error('read failed'),
      );
      await expect(
        runner.run(local, paused.state, { session }),
      ).rejects.toThrow('read failed');
    }
    acknowledge();
    if (operation === 'identical pause') competingRun = saveCompetingPause();
    if (competingRun) {
      const survivor = await competingRun;
      await expect(
        runner.run(local, paused.state, { session }),
      ).rejects.toThrow('Session history changed');
      expect(shell.run).not.toHaveBeenCalled();
      expect(await session.getItems()).toEqual([
        ...earlier,
        user('local'),
        call,
      ]);
      survivor.state.approve(survivor.interruptions[0]!);
      await runner.run(competing, survivor.state, { session });
    } else {
      await runner.run(local, paused.state, { session });
    }
    expect(shell.run).toHaveBeenCalledTimes(1);
    const history = [
      operation === 'replace' ? marker : user('local'),
      call,
      user('other'),
      waiting,
      expect.objectContaining({ type: 'shell_call_output', callId: 'pending' }),
      answer,
    ];
    expect(await session.getItems()).toEqual([...earlier, ...history]);
    await runner.run(other, [user('next')], { session });
    // Replay deduplicates provider call IDs, retaining the first occurrence.
    const replay = earlier.length
      ? [call, history[0], ...history.slice(2)]
      : history;
    expect(otherModel.calls[1].request.input).toEqual([
      ...replay,
      user('next'),
    ]);
    expect(await session.getItems()).toEqual([marker, next]);
  },
);

function sharedShellCall() {
  const runner = new Runner({ tracingDisabled: true });
  const shell = new FakeShell();
  const call = {
    type: 'shell_call' as const,
    callId: 'same',
    status: 'in_progress' as const,
    action: { commands: ['pwd'] },
  };
  const output = {
    type: 'shell_call_output' as const,
    callId: call.callId,
    output: [
      {
        stdout: 'hosted',
        stderr: '',
        outcome: { type: 'exit' as const, exitCode: 0 },
      },
    ],
  };
  const hosted = new Agent({
    name: 'Hosted',
    tools: [shellTool({ environment: { type: 'container_auto' } })],
    model: new ScriptedModel([[call, output], [assistantMessage('hosted')]]),
  });
  const local = new Agent({
    name: 'Local',
    tools: [shellTool({ shell, needsApproval: true })],
    model: new ScriptedModel([[call]]),
  });
  return { runner, shell, call, output, hosted, local };
}

it.each(['retry read', 'replay', 'guarded replay'] as const)(
  'compacts after a failed shell save overlaps a hosted call in a %s',
  async (source) => {
    const { runner, shell, call, output, hosted, local } = sharedShellCall();
    const session = new MemorySession();
    // Delay the local append or recovery read until the peer has committed.
    const add = vi
      .spyOn(session, 'addItems')
      .mockImplementationOnce(async () => {
        if (source !== 'retry read') {
          const result = await runner.run(hosted, 'previous');
          const peer = new Agent({
            name: 'Replay',
            model: new ScriptedModel([[assistantMessage('replayed')]]),
            outputGuardrails:
              source === 'guarded replay'
                ? [
                    {
                      name: 'hold',
                      execute: async () => {
                        throw new Error('guard failed');
                      },
                    },
                  ]
                : [],
          });
          const input = [...result.history, user('continue')];
          if (source === 'guarded replay') {
            const stream = await runner.run(peer, input, {
              session,
              stream: true,
            });
            await expect(stream.completed).rejects.toThrow('guard failed');
          } else {
            await runner.run(peer, input, { session });
          }
        }
        throw new Error('local save failed');
      });
    const paused = await runner.run(local, 'local', { session, stream: true });
    await expect(paused.completed).rejects.toThrow('local save failed');
    if (source === 'retry read') {
      paused.state.approve(paused.interruptions[0]!);
      const read = session.getItems.bind(session);
      vi.spyOn(session, 'getItems').mockImplementationOnce(async (limit) => {
        const snapshot = await read(limit);
        await runner.run(hosted, 'other', { session });
        add.mockRejectedValueOnce(new Error('unexpected retry'));
        return snapshot;
      });
      await expect(
        runner.run(local, paused.state, { session }),
      ).rejects.toThrow('Session history changed');
      add.mockRestore();
    }
    expect(shell.calls).toHaveLength(0);
    const stored = await session.getItems();
    expect(stored.filter((item) => item.type === 'shell_call')).toEqual([call]);
    expect(stored).toContainEqual(output);
    const done = assistantMessage('done');
    const agent = new Agent({
      name: 'Next',
      model: new ScriptedModel([[marker, done]]),
    });
    await runner.run(agent, 'next', { session });
    expect(await session.getItems()).toEqual([marker, done]);
  },
);

it.each(['short first', 'long first'])(
  'compacts after overlapping shell saves with a shared prefix (%s)',
  async (order) => {
    const { runner, local, call } = sharedShellCall();
    const session = new MemorySession();
    const peer = sharedShellCall();
    const waiting = assistantMessage('waiting');
    peer.local.model = new ScriptedModel([
      [call],
      [assistantMessage('approved')],
    ]);
    peer.hosted.model = new ScriptedModel([[call], [waiting]]);

    // Admit the shorter pause first. Both peers read the same empty history.
    const append = session.addItems.bind(session);
    const failing = gate();
    const finish = gate();
    const entered = gate();
    const proceed = gate();
    const hostedEntered = gate();
    const hostedProceed = gate();
    vi.spyOn(session, 'addItems')
      .mockImplementationOnce(async () => {
        failing.open();
        await finish.ready;
        throw new Error('pause not saved');
      })
      .mockImplementationOnce(async (items) => {
        entered.open();
        await proceed.ready;
        await append(items);
      })
      .mockImplementationOnce(async (items) => {
        hostedEntered.open();
        await hostedProceed.ready;
        await append(items);
      });
    const failed = await runner.run(local, 'failed', { session, stream: true });
    await failing.ready;
    const short = runner.run(peer.local, [user('task')], { session });
    await entered.ready;
    const long = runner.run(peer.hosted, [user('task')], { session });
    await hostedEntered.ready;
    if (order === 'long first') {
      hostedProceed.open();
      await long;
    }
    proceed.open();
    const paused = await short;
    hostedProceed.open();
    await long;
    finish.open();
    await expect(failed.completed).rejects.toThrow('pause not saved');
    const prefix = [user('task'), call];
    expect(await session.getItems()).toEqual(
      order === 'long first'
        ? [...prefix, waiting, ...prefix]
        : [...prefix, ...prefix, waiting],
    );

    paused.state.approve(paused.interruptions[0]!);
    await runner.run(peer.local, paused.state, { session });
    expect(peer.shell.calls).toHaveLength(1);
    const done = assistantMessage('done');
    const model = new ScriptedModel([[marker, done], [done]]);
    const next = new Agent({ name: 'Next', model });
    await runner.run(next, 'next', { session });
    expect(await session.getItems()).toEqual([marker, done]);
    await runner.run(next, [user('again')], { session });
    expect(model.calls[1].request.input).toEqual([marker, done, user('again')]);
  },
);

it('keeps an unacknowledged pause when a peer retries an already stored transaction', async () => {
  const { runner, call, hosted, local } = sharedShellCall();
  const session = new MemorySession();
  const previous = await runner.run(hosted, 'previous');
  const peer = new Agent({
    name: 'Replay',
    model: new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'lookup' })],
      [assistantMessage('held')],
    ]),
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        execute: () => 'ok',
      }),
    ],
    outputGuardrails: [
      {
        name: 'hold',
        execute: async () => {
          throw new Error('guard failed');
        },
      },
    ],
  });
  const apply = session.applyHistoryTransaction.bind(session);
  const transactions = vi
    .spyOn(session, 'applyHistoryTransaction')
    .mockImplementationOnce(async (args) => {
      await apply(args);
      throw new Error('transaction acknowledgement lost');
    });
  const blocked = await runner.run(
    peer,
    [...previous.history, user('continue')],
    { session, stream: true },
  );
  await expect(blocked.completed).rejects.toThrow();
  expect(transactions).toHaveBeenCalledTimes(1);
  expect(await session.getItems()).toContainEqual(call);

  // Only the local call is added. Retrying the committed transaction is a no-op.
  const append = session.addItems.bind(session);
  vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
    await append(items);
    await expect(runner.run(peer, blocked.state, { session })).rejects.toThrow(
      'suffix',
    );
    throw new Error('local acknowledgement lost');
  });
  const paused = await runner.run(local, 'local', { session, stream: true });
  await expect(paused.completed).rejects.toThrow('local acknowledgement lost');
  expect(transactions).toHaveBeenCalledTimes(2);
  const before = await session.getItems();
  expect(before.filter((item) => item.type === 'shell_call')).toHaveLength(2);
  const done = assistantMessage('done');
  const next = new Agent({
    name: 'Next',
    model: new ScriptedModel([[marker, done]]),
  });
  await runner.run(next, [user('next')], { session });
  expect(await session.getItems()).toEqual([...before, user('next'), done]);
});

it.each(['a', 'b'])(
  'checks a failed shell save in its own tenant when %s finishes last',
  async (tenant) => {
    const { runner, local, call } = sharedShellCall();
    const saved = gate(),
      reject = gate(),
      peerSaved = gate(),
      finish = gate();
    const a: AgentInputItem[] = [],
      b: AgentInputItem[] = [];
    const rows = (ctx?: RunContext<{ tenant: string }>) =>
      ctx?.context.tenant === 'a' ? a : b;
    const session = {
      acceptsRunContext: true as const,
      async getSessionId() {
        return 'shared';
      },
      async getItems(_limit?: number, ctx?: RunContext<{ tenant: string }>) {
        return rows(ctx).slice();
      },
      async clearSession(ctx?: RunContext<{ tenant: string }>) {
        rows(ctx).length = 0;
      },
      async popItem(ctx?: RunContext<{ tenant: string }>) {
        return rows(ctx).pop();
      },
      async addItems(
        items: AgentInputItem[],
        ctx?: RunContext<{ tenant: string }>,
      ) {
        rows(ctx).push(...items);
        if (items.some((item) => item.type === 'shell_call')) {
          saved.open();
          await reject.ready;
          throw new Error('acknowledgement lost');
        }
        peerSaved.open();
        await finish.ready;
      },
    };
    const context = { tenant: 'a' };
    const paused = await runner.run(local, [user('task')], {
      session,
      context,
      stream: true,
    });
    await saved.ready;
    const answer = assistantMessage('ok');
    const model = new ScriptedModel([[answer], [marker, answer], [answer]]);
    const agent = new Agent({ name: 'Other', model });
    const other = runner.run(agent, [user('peer')], {
      session,
      context: { tenant },
    });
    await peerSaved.ready;
    reject.open();
    await expect(paused.completed).rejects.toThrow('acknowledgement lost');
    finish.open();
    await other;
    const peer = [user('peer'), answer];
    const expected = [
      user('task'),
      call,
      ...(tenant === 'a' ? peer : []),
      user('compact'),
      answer,
    ];
    await runner.run(agent, [user('compact')], { session, context });
    expect(a).toEqual(expected);
    expect(b).toEqual(tenant === 'b' ? peer : []);
    await runner.run(agent, [user('next')], { session, context });
    expect(model.calls[2].request.input).toEqual([...expected, user('next')]);
  },
);

// A forwarding store only exposes the public void transaction contract.
function forwardingSession(store: MemorySession) {
  return {
    getSessionId: store.getSessionId.bind(store),
    getItems: store.getItems.bind(store),
    addItems: store.addItems.bind(store),
    popItem: store.popItem.bind(store),
    clearSession: store.clearSession.bind(store),
    applyHistoryTransaction: store.applyHistoryTransaction.bind(store),
  };
}

// Blocking a mixed terminal response persists only the original input.
function guardedReplay(intervene?: () => Promise<void>) {
  return new Agent({
    name: 'Replay',
    model: new ScriptedModel([
      modelResponder(async () => {
        await intervene?.();
        return [
          assistantMessage('held'),
          functionCall('lookup', {}, { callId: 'lookup' }),
        ];
      }),
    ]),
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        execute: () => 'ok',
      }),
    ],
    toolUseBehavior: 'stop_on_first_tool',
    outputGuardrails: [
      {
        name: 'hold',
        execute: async () => ({
          outputInfo: undefined,
          tripwireTriggered: true,
        }),
      },
    ],
  });
}

it.each(['before', 'after', 'overlapping peer'] as const)(
  'protects a local shell interleaved with an ordinary append (%s)',
  async (timing) => {
    const { runner, call, hosted, local } = sharedShellCall();
    const waiting = assistantMessage('waiting');
    hosted.model = new ScriptedModel([[call], [waiting]]);
    const input = (await runner.run(hosted, [user('task')])).history;
    const previous = [user('peer'), waiting];
    const store = new MemorySession({ initialItems: previous });
    const visible = gate();
    const proceed = gate();
    const session = forwardingSession(store);
    // The peer preserves order but yields between rows of one append.
    const append = session.addItems;
    const split = async (items: AgentInputItem[]) => {
      await append(items.slice(0, 1));
      visible.open();
      await proceed.ready;
      await append(items.slice(1));
    };
    const peer = guardedReplay();
    const apply = session.applyHistoryTransaction.bind(session);
    const transactions = vi
      .spyOn(session, 'applyHistoryTransaction')
      .mockImplementationOnce(async (args) => {
        await apply(args);
        throw new Error('transaction failed');
      });
    const blocked = await runner.run(peer, input, { session, stream: true });
    await expect(blocked.completed).rejects.toThrow();
    expect(transactions).toHaveBeenCalledTimes(1);
    expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toEqual([
      ...previous,
      ...input,
    ]);

    const writer = new Agent({
      name: 'Writer',
      model: new ScriptedModel([[waiting]]),
    });
    let other: Promise<unknown> | undefined;
    const begin = async () => {
      vi.spyOn(session, 'addItems').mockImplementationOnce(split);
      other = runner.run(writer, [user('peer')], { session });
      await visible.ready;
    };
    if (timing !== 'after') await begin();
    const prefix = [...previous, ...input, user('peer')];
    if (timing === 'overlapping peer') {
      // The baseline looks complete, but a third writer supplied this reply.
      const intervening = new Agent({
        name: 'Intervening',
        model: new ScriptedModel([[waiting]]),
      });
      await runner.run(intervening, [], { session });
      prefix.push(waiting);
      expect(await session.getItems()).toEqual(prefix);
    }

    vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
      if (!other) await begin();
      await append(items);
      proceed.open();
      await other;
      await expect(
        runner.run(peer, blocked.state, { session }),
      ).rejects.toThrow();
      throw new Error('local acknowledgement lost');
    });
    const paused = await runner.run(local, [user('task')], {
      session,
      stream: true,
    });
    await expect(paused.completed).rejects.toThrow(
      'local acknowledgement lost',
    );
    expect(transactions).toHaveBeenCalledTimes(2);
    const history = [...prefix, user('task'), call, waiting];
    expect(await session.getItems()).toEqual(history);
    const done = assistantMessage('done');
    const model = new ScriptedModel([[marker, done], [done]]);
    const next = new Agent({ name: 'Next', model });
    await runner.run(next, [user('next')], { session });
    expect(await session.getItems()).toEqual([...history, user('next'), done]);
    await runner.run(next, [user('again')], { session });
    expect(model.calls[1].request.input).toEqual(
      expect.arrayContaining([call, user('task'), user('next'), user('again')]),
    );
  },
);

it.each([
  'duplicate',
  'replaced',
  'new hosted',
  'replayed',
  'compacted',
  'rolled back',
  'retry twice',
  'delayed peer',
  'reordered input',
  'repeated input',
  'shared reply',
  'two failed writes',
  'shared order',
  'identical pauses',
  'identical retry',
  'rejected recovery',
] as const)(
  'accounts for a retried input-only guardrail transaction (%s)',
  async (retry) => {
    const { runner, call, hosted, local } = sharedShellCall();
    const duplicate = retry === 'duplicate' || retry === 'replaced';
    const delayed = retry === 'delayed peer';
    const twice = retry === 'retry twice';
    const shared = retry === 'shared reply';
    const sharedOrder = retry === 'shared order';
    const twins = retry === 'identical pauses';
    const identical = retry === 'identical retry';
    const bothFailed = retry === 'two failed writes' || sharedOrder || twins;
    const reordered =
      bothFailed ||
      shared ||
      retry === 'reordered input' ||
      retry === 'repeated input';
    const recover = retry === 'rejected recovery';
    const cleared =
      identical ||
      reordered ||
      recover ||
      retry === 'compacted' ||
      retry === 'rolled back' ||
      twice ||
      delayed;
    const waiting = assistantMessage('waiting');
    const middle = user('middle');
    const replayedMessages = sharedOrder
      ? [middle, waiting]
      : shared || retry === 'repeated input'
        ? [waiting, waiting]
        : [waiting];
    if (delayed || reordered)
      hosted.model = new ScriptedModel([[call], [waiting]]);
    const committed = duplicate || cleared;
    const task = [user('task')];
    const replayInput: AgentInputItem[] = [...task];
    if (bothFailed && !twins) replayInput.push(waiting, middle);
    if (sharedOrder) replayInput.push(middle);
    const previous =
      duplicate || identical
        ? await runner.run(sharedShellCall().local, [user('task')])
        : await runner.run(hosted, replayInput);
    const input = twins ? [...previous.history, waiting] : previous.history;
    expect(input).toContainEqual(call);
    // An older copy of the hosted batch predates the transaction.
    const earlier = retry === 'new hosted' ? [...input, user('earlier')] : [];
    class WindowedSession extends MemorySession {
      override applyHistoryTransaction(args: SessionHistoryTransactionArgs) {
        return super.applyHistoryTransaction(structuredClone(args));
      }
      override getItems(
        limit = reordered || identical ? Number.MAX_SAFE_INTEGER : 1,
      ) {
        return super.getItems(limit);
      }
    }
    const store = new WindowedSession({ initialItems: earlier });
    const session =
      sharedOrder || twins || delayed ? forwardingSession(store) : store;
    const peer = guardedReplay();
    const apply = session.applyHistoryTransaction.bind(session);
    const transactions = vi
      .spyOn(session, 'applyHistoryTransaction')
      .mockImplementationOnce(async (args) => {
        if (committed) await apply(args);
        throw new Error('transaction failed');
      });
    const blocked = await runner.run(peer, input, { session, stream: true });
    await expect(blocked.completed).rejects.toThrow();
    expect(transactions).toHaveBeenCalledTimes(1);
    expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toEqual(
      committed ? input : earlier,
    );

    const answer = assistantMessage('earlier');
    const other = new Agent({
      name: 'Other',
      model: new ScriptedModel([[answer]]),
    });
    if (retry === 'replaced') {
      // A suffix replacement removes rows but keeps committed operation IDs.
      const replacing = guardedReplay(async () => {
        await runner.run(other, [user('peer')], { session });
      });
      const held = await runner.run(replacing, [marker, user('replacement')], {
        session,
        stream: true,
      });
      await expect(held.completed).rejects.toThrow();
      expect(transactions.mock.calls[1][0].transaction.type).toBe(
        'replace_suffix',
      );
    } else if (retry === 'replayed') {
      // This copy belongs to an independent turn after the first failure.
      await runner.run(other, [...input, user('earlier')], { session });
    }
    if (cleared) {
      // Clearing resets transaction IDs, even when recovery restores the rows.
      const compactor = new Agent({
        name: 'Compact',
        model: new ScriptedModel([[marker, answer]]),
      });
      if (retry === 'rolled back') {
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
        onTestFinished(() => warning.mockRestore());
        vi.spyOn(session, 'addItems').mockRejectedValueOnce(
          new Error('replacement failed'),
        );
        await expect(
          runner.run(compactor, [user('compact')], { session }),
        ).rejects.toThrow('replacement failed');
      } else {
        await runner.run(compactor, [user('compact')], { session });
      }
    }
    const prefix = await session.getItems(Number.MAX_SAFE_INTEGER);
    if (retry === 'replaced')
      expect(prefix).toEqual([
        marker,
        user('peer'),
        answer,
        user('replacement'),
      ]);
    if (retry === 'replayed')
      expect(prefix).toEqual([...input, user('earlier'), answer]);

    if (cleared)
      expect(prefix).toEqual(
        retry === 'rolled back' ? input : [marker, answer],
      );

    const append = session.addItems.bind(session);
    const visible = gate();
    const acknowledge = gate();
    let peerSave: Promise<unknown> | undefined;
    if (delayed) {
      // The peer's answer is identical to the last row of the hosted replay.
      vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
        await append(items);
        visible.open();
        await acknowledge.ready;
      });
      const writer = new Agent({
        name: 'Writer',
        model: new ScriptedModel([[waiting]]),
      });
      peerSave = runner.run(writer, [user('peer')], { session });
      await visible.ready;
      prefix.push(user('peer'), waiting);
      expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toEqual(prefix);
    }
    if (twice) {
      transactions.mockImplementationOnce(async (args) => {
        await apply(args);
        throw new Error('retry acknowledgement lost');
      });
    }
    let retryResult: Promise<void> | undefined;
    if (recover) {
      transactions.mockImplementationOnce(async (args) => {
        await apply(args);
        visible.open();
        await acknowledge.ready;
      });
    }
    vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
      if (reordered)
        expect(items).toEqual([user('task'), ...replayedMessages, call]);
      if (recover) {
        retryResult = expect(
          runner.run(peer, blocked.state, { session }),
        ).rejects.toThrow();
        await visible.ready;
        throw new Error('local save failed');
      }
      if (shared) {
        // Another writer supplies the same reply before the retried batch.
        const writer = new Agent({
          name: 'Writer',
          model: new ScriptedModel([[waiting]]),
        });
        await runner.run(writer, [user('peer')], { session });
        prefix.push(user('peer'), waiting);
      }
      if (bothFailed) {
        // Neither attempted ordering can supply the two stored replies.
        const writer = twins ? sharedShellCall().local : other;
        if (sharedOrder) writer.model = new ScriptedModel([[waiting]]);
        const peerInput = twins
          ? [...task, waiting]
          : sharedOrder
            ? [...task, middle]
            : replayInput;
        vi.spyOn(session, 'addItems').mockImplementationOnce(async (batch) => {
          expect(batch).toEqual([
            ...peerInput,
            twins ? call : sharedOrder ? waiting : answer,
          ]);
          throw new Error('peer save failed');
        });
        await expect(
          runner.run(writer, peerInput, { session }),
        ).rejects.toThrow('peer save failed');
      }
      if (duplicate) await append(items);
      acknowledge.open();
      await peerSave;
      if (twice)
        await expect(
          runner.run(peer, blocked.state, { session }),
        ).rejects.toThrow('retry acknowledgement lost');
      await expect(
        runner.run(peer, blocked.state, { session }),
      ).rejects.toThrow();
      throw new Error('local save failed');
    });
    const paused = await runner.run(
      local,
      reordered
        ? [user('task'), ...replayedMessages]
        : [user(retry === 'compacted' ? 'local only' : 'task')],
      {
        session,
        stream: true,
      },
    );
    await expect(paused.completed).rejects.toThrow('local save failed');
    if (recover) {
      // A rejected recovery only reads the newly committed hosted batch.
      paused.state.approve(paused.interruptions[0]!);
      try {
        await expect(
          runner.run(local, paused.state, { session }),
        ).rejects.toThrow('Session history changed');
      } finally {
        acknowledge.open();
        await retryResult;
      }
    }
    expect(transactions).toHaveBeenCalledTimes(
      retry === 'replaced' || twice ? 3 : 2,
    );
    expect(transactions.mock.calls[0][0]).toEqual(
      transactions.mock.calls.at(-1)![0],
    );
    const before = await session.getItems(Number.MAX_SAFE_INTEGER);
    expect(before).toEqual([...prefix, ...input]);
    const done = assistantMessage('done');
    const model = new ScriptedModel([[marker, done], [done]]);
    const next = new Agent({ name: 'Next', model });
    await runner.run(next, [user('next')], { session });
    expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toEqual(
      duplicate ? [...before, user('next'), done] : [marker, done],
    );
    if (reordered || identical) {
      await runner.run(next, [user('again')], { session });
      expect(model.calls[1].request.input).toEqual([
        marker,
        done,
        user('again'),
      ]);
    }
  },
);

it('allows inline compaction after a hosted shell call with no local approval', async () => {
  const runner = new Runner({ tracingDisabled: true });
  const session = new MemorySession();
  const answer = assistantMessage('Done');
  const agent = new Agent({
    name: 'Hosted',
    tools: [shellTool({ environment: { type: 'container_auto' } })],
    model: new ScriptedModel([
      [
        {
          type: 'shell_call',
          callId: 'hosted',
          status: 'in_progress',
          action: { commands: ['pwd'] },
        },
      ],
      [assistantMessage('Waiting')],
      [marker, answer],
    ]),
  });
  await runner.run(agent, 'start', { session });
  expect(await session.getItems()).toContainEqual(
    expect.objectContaining({ type: 'shell_call' }),
  );
  await runner.run(agent, 'continue', { session });
  expect(await session.getItems()).toEqual([marker, answer]);
});

it('retains the active binding when a competing resume is rejected', async () => {
  const runner = new Runner({ tracingDisabled: true });
  const session = new MemorySession();
  const answer = assistantMessage('Answer');
  const other = new Agent({
    name: 'Other',
    model: new ScriptedModel([[answer]]),
  });
  const started = gate();
  const proceed = gate();
  const model = new ScriptedModel([
    [functionCall('lookup', {}, { callId: 'lookup' })],
    modelResponder(async () => {
      started.open();
      await proceed.ready;
      return [marker, answer];
    }),
    [answer],
  ]);
  const agent = approvalAgent(model);
  const paused = await runner.run(agent, 'task', { session });
  paused.state.approve(paused.interruptions[0]!);
  const resumed = runner.run(agent, paused.state, { session });
  await started.ready;
  try {
    await runner.run(other, [user('other')], { session });
    await expect(
      runner.run(agent, paused.state, { session: new MemorySession() }),
    ).rejects.toThrow('concurrently');
  } finally {
    proceed.open();
  }
  await resumed;
  expect(await session.getItems()).toContainEqual(user('other'));
  await runner.run(agent, [user('next')], { session });
  expect(model.calls[2].request.input).toContainEqual(user('other'));
});

it('shares Session write authority with another loaded copy of the runner', async () => {
  const session = new MemorySession();
  const runner = new Runner({ tracingDisabled: true });
  const answer = assistantMessage('Answer');
  vi.resetModules();
  const core = await import('../src');
  const testing = await import('../src/testing');
  const other = new core.Agent({
    name: 'Other',
    model: new testing.ScriptedModel([[answer]]),
  });
  const model = new ScriptedModel([
    modelResponder(async () => {
      await new core.Runner({ tracingDisabled: true }).run(
        other,
        [user('other')],
        { session },
      );
      return [marker, answer];
    }),
  ]);
  await runner.run(new Agent({ name: 'Compacting', model }), [user('task')], {
    session,
  });
  expect(await session.getItems()).toEqual([
    user('other'),
    answer,
    user('task'),
    answer,
  ]);
});

it.each(['before commit', 'after commit', 'uncontested'])(
  'verifies the original guardrail suffix before retrying a generated marker (%s)',
  async (mode) => {
    const runner = new Runner({ tracingDisabled: true });
    const session = new MemorySession();
    const fn = tool({
      name: 'lookup',
      description: 'look up',
      parameters: z.object({}),
      execute: () => 'ok',
    });
    const call = functionCall('lookup', {}, { callId: 'lookup' });
    let blocked = true;
    const agent = new Agent({
      name: 'Agent',
      tools: [fn],
      model: new ScriptedModel([
        [marker, call],
        [assistantMessage('answer')],
        [assistantMessage('accepted')],
      ]),
      outputGuardrails: [
        {
          name: 'guard',
          execute: async () => {
            if (blocked) {
              blocked = false;
              throw new Error('guard failed');
            }
            return { tripwireTriggered: false, outputInfo: undefined };
          },
        },
      ],
    });
    const paused = await runner.run(agent, [user('task')], {
      session,
      stream: true,
    });
    await expect(paused.completed).rejects.toThrow('guard failed');
    const saved = await session.getItems();
    expect(saved).toMatchObject([
      { role: 'user' },
      { type: 'function_call' },
      { type: 'function_call_result' },
    ]);
    const apply = session.applyHistoryTransaction.bind(session);

    vi.spyOn(session, 'applyHistoryTransaction').mockImplementationOnce(
      async (args) => {
        expect(args.transaction).toMatchObject({
          type: 'replace_suffix',
          replacement: expect.arrayContaining([marker]),
        });
        if (mode === 'after commit') await apply(args);
        throw new Error('transaction failed');
      },
    );
    await expect(runner.run(agent, paused.state, { session })).rejects.toThrow(
      'transaction failed',
    );
    if (mode !== 'uncontested') {
      const peer = new Agent({
        name: 'Peer',
        tools: [fn],
        model: new ScriptedModel([[call], [assistantMessage('peer')]]),
        outputGuardrails: [
          {
            name: 'hold',
            execute: async () => {
              throw new Error('held');
            },
          },
        ],
      });
      const other = await runner.run(peer, [user('other')], {
        session,
        stream: true,
      });
      await expect(other.completed).rejects.toThrow('held');
    }
    const before = await session.getItems();
    expect(before.slice(-2)).toStrictEqual(saved.slice(-2));
    const retry = runner.run(agent, paused.state, { session });
    if (mode === 'before commit')
      await expect(retry).rejects.toThrow('Session history changed');
    else await retry;
    const now = await session.getItems();
    if (mode === 'uncontested') expect(now).toContainEqual(marker);
    else {
      expect(now).toEqual(before);
      const model = new ScriptedModel([[assistantMessage('next answer')]]);
      await runner.run(new Agent({ name: 'Next', model }), [user('next')], {
        session,
      });
      expect(model.calls[0].request.input).toContainEqual(user('other'));
    }
  },
);

it.each([
  'no marker',
  'marker',
  'before commit',
  'after commit',
  'failed competing append',
  'lost replacement acknowledgement',
  'rollback after lost acknowledgement',
] as const)(
  'keeps the competing turn when a guardrail accepts a previously blocked suffix (%s)',
  async (timing) => {
    const failedAppend = timing === 'failed competing append';
    const late =
      timing === 'before commit' || timing === 'after commit' || failedAppend;
    const rollback = timing === 'rollback after lost acknowledgement';
    const failOnce =
      late || timing === 'lost replacement acknowledgement' || rollback;
    class GuardrailSession extends MemorySession {
      attempted = false;
      override async applyHistoryTransaction(
        args: SessionHistoryTransactionArgs,
      ) {
        const fail = failOnce && !this.attempted;
        this.attempted = true;
        if (fail && timing === 'before commit')
          throw new Error('transaction unavailable');
        await super.applyHistoryTransaction(args);
        if (fail) throw new Error('acknowledgement lost');
      }
    }
    const session = new GuardrailSession();
    const runner = new Runner({ tracingDisabled: true });
    const answer = assistantMessage('Answer');
    const other = new Agent({
      name: 'Other',
      model: new ScriptedModel([[answer]]),
    });
    const model = new ScriptedModel([
      modelResponder(async () => {
        if (!late) await runner.run(other, [user('other')], { session });
        return [marker, functionCall('lookup', {}, { callId: 'lookup' })];
      }),
      [answer],
      [answer],
    ]);
    let failed = false;
    const agent = new Agent({
      name: 'Compacting',
      model,
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up.',
          parameters: z.object({}),
          execute: () => 'ok',
        }),
      ],
      outputGuardrails: [
        {
          name: 'guard',
          execute: async () => {
            if (!failed) {
              failed = true;
              throw new Error('unavailable');
            }
            return { tripwireTriggered: false, outputInfo: undefined };
          },
        },
      ],
    });
    const prefix =
      timing !== 'no marker'
        ? [{ ...marker, encrypted_content: 'previous context' }]
        : [];
    const result = await runner.run(agent, [...prefix, user('task')], {
      session,
      stream: true,
    });
    await expect(result.completed).rejects.toThrow();
    const held = await session.getItems();
    if (rollback) {
      // A failed replacement restores the records but clearSession resets
      // the operation IDs that would have deduplicated another attempt.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const failure = new Error('replacement failed');
      vi.spyOn(session, 'addItems').mockRejectedValueOnce(failure);
      const competing = new Agent({
        name: 'Competing',
        model: new ScriptedModel([[marker, assistantMessage('Discarded')]]),
      });
      await expect(runner.run(competing, 'replace', { session })).rejects.toBe(
        failure,
      );
      expect(await session.getItems()).toEqual(held);
    } else if (failedAppend) {
      const failure = new Error('append failed');
      vi.spyOn(session, 'addItems').mockRejectedValueOnce(failure);
      await expect(
        runner.run(other, [user('other')], { session }),
      ).rejects.toBe(failure);
    } else if (late) {
      await runner.run(other, [user('other')], { session });
    }
    const resume = runner.run(agent, result.state, { session });
    if (timing === 'after commit') {
      // A subsequent turn means the blocked pair is no longer the suffix.
      await expect(resume).rejects.toThrow(
        'independent Session compaction markers',
      );
      const history = await session.getItems();
      expect(history).toMatchObject([
        ...prefix,
        { role: 'user' },
        { type: 'function_call' },
        { type: 'function_call_result' },
        user('other'),
        answer,
      ]);
      await runner.run(agent, [user('next')], { session });
      expect(model.calls.at(-1)!.request.input).toEqual([
        ...history,
        user('next'),
      ]);
      return;
    }
    await resume;
    const history = await session.getItems();
    if (timing !== 'before commit') expect(history).toEqual([...held, answer]);
    expect(history).toMatchObject([
      ...prefix,
      ...(failedAppend ? [] : [user('other'), answer]),
      { role: 'user' },
      { type: 'function_call' },
      { type: 'function_call_result' },
      answer,
    ]);
    await runner.run(agent, [user('next')], { session });
    expect(model.calls.at(-1)!.request.input).toEqual([
      ...history,
      user('next'),
    ]);
  },
);

it.each(['ordinary', 'stream', 'callback', 'filter'] as const)(
  'keeps the caller marker and the overlapping turn on replay (%s)',
  async (source) => {
    const runner = new Runner({ tracingDisabled: true });
    const session = new MemorySession();
    const oldMarker = { ...marker, encrypted_content: 'previous context' };
    const first = assistantMessage('First answer');
    const answer = assistantMessage('Task answer');
    const other = new Agent({
      name: 'Other',
      model: new ScriptedModel([[first]]),
    });
    const model = new ScriptedModel([
      modelResponder(async () => {
        await runner.run(other, [user('other')], { session });
        return [marker, answer];
      }),
      [assistantMessage('Next answer')],
    ]);
    const agent = new Agent({ name: 'Compacting', model });
    const input = [oldMarker, user('task')];
    if (source === 'filter') {
      await runner.run(agent, [user('task')], {
        session,
        callModelInputFilter: ({ modelData }) => ({
          input: [oldMarker, ...modelData.input],
        }),
      });
    } else if (source === 'callback') {
      const result = await runner.run(agent, [user('task')], {
        session,
        stream: true,
        sessionInputCallback: (_, items) => [oldMarker, ...items],
      });
      await result.completed;
    } else if (source === 'stream') {
      const result = await runner.run(agent, input, { session, stream: true });
      await result.completed;
    } else {
      await runner.run(agent, input, { session });
    }
    expect(model.calls[0].request.input).toEqual(input);
    const history = [oldMarker, user('other'), first, user('task'), answer];
    expect(await session.getItems()).toEqual(history);
    await runner.run(agent, [user('next')], { session });
    expect(model.calls[1].request.input).toEqual([...history, user('next')]);
  },
);

it('replays only concurrent additions after a supplied marker on an append-backed session', async () => {
  class NativeSession extends MemorySession {
    async replaceHistoryWithCompaction(
      items: Parameters<MemorySession['addItems']>[0],
    ) {
      await this.addItems(items);
    }
  }
  const runner = new Runner({ tracingDisabled: true });
  const session = new NativeSession({
    initialItems: [user('already summarized')],
  });
  const oldMarker = { ...marker, encrypted_content: 'previous context' };
  const first = assistantMessage('First');
  const answer = assistantMessage('Done');
  const other = new Agent({
    name: 'Other',
    model: new ScriptedModel([[first]]),
  });
  const model = new ScriptedModel([
    modelResponder(async () => {
      await runner.run(other, [user('other')], { session });
      return [marker, answer];
    }),
    [answer],
  ]);
  const agent = new Agent({ name: 'Compacting', model });
  await runner.run(agent, [oldMarker, user('task')], { session });
  await runner.run(agent, [user('next')], { session });
  expect(model.calls[1].request.input).toEqual([
    oldMarker,
    user('other'),
    first,
    user('task'),
    answer,
    user('next'),
  ]);
});

it('leaves an independently compacted turn intact when input markers cannot be reconciled', async () => {
  const store = new MemorySession();
  // A plain Session does not have a guardrail transaction snapshot.
  const session: Session = {
    getSessionId: () => store.getSessionId(),
    getItems: (limit) => store.getItems(limit),
    addItems: (items) => store.addItems(items),
    popItem: () => store.popItem(),
    clearSession: () => store.clearSession(),
  };
  const runner = new Runner({ tracingDisabled: true });
  const first = assistantMessage('First');
  const otherMarker = { ...marker, encrypted_content: 'independent context' };
  const other = new Agent({
    name: 'Other',
    model: new ScriptedModel([[otherMarker, first]]),
  });
  const agent = new Agent({
    name: 'Compacting',
    model: new ScriptedModel([
      modelResponder(async () => {
        await runner.run(other, 'other', { session });
        return [marker, assistantMessage('Answer')];
      }),
    ]),
  });
  const result = await runner.run(
    agent,
    [{ ...marker, encrypted_content: 'previous context' }, user('task')],
    { session, stream: true },
  );
  await expect(result.completed).rejects.toThrow(
    'independent Session compaction markers',
  );
  await expect(runner.run(agent, result.state, { session })).rejects.toThrow(
    'Cannot verify Session history',
  );
  expect(await session.getItems()).toEqual([otherMarker, first]);
});

it('restores a competing turn when in-place replacement fails after clear', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const failure = new Error('write failed');
  const items: AgentInputItem[] = [user('original')];
  const session: Session = {
    getSessionId: async () => 'in-place',
    getItems: async () => items,
    addItems: async (batch) => {
      if (batch[0]?.type === 'compaction') throw failure;
      items.push(...batch);
    },
    popItem: async () => items.pop(),
    clearSession: async () => {
      items.length = 0;
    },
  };
  const runner = new Runner({ tracingDisabled: true });
  const first = assistantMessage('First');
  const other = new Agent({
    name: 'Other',
    model: new ScriptedModel([[first]]),
  });
  const model = new ScriptedModel([
    modelResponder(async () => {
      await runner.run(other, [user('other')], { session });
      return [marker, assistantMessage('Task answer')];
    }),
    [assistantMessage('Next answer')],
  ]);
  const agent = new Agent({ name: 'Compacting', model });
  await expect(
    runner.run(
      agent,
      [{ ...marker, encrypted_content: 'previous context' }, user('task')],
      { session },
    ),
  ).rejects.toBe(failure);
  const history = [user('original'), user('other'), first];
  expect(await session.getItems()).toEqual(history);
  await runner.run(agent, [user('next')], { session });
  expect(model.calls[1].request.input).toEqual([...history, user('next')]);
});

it('leaves the entire windowed history untouched when clear rejects before mutation', async () => {
  class WindowedSession extends MemorySession {
    clears = 0;
    override getItems(limit = 1) {
      return super.getItems(limit);
    }
    override async clearSession() {
      if (++this.clears === 1) throw new Error('clear refused');
      await super.clearSession();
    }
    override async addItems() {
      throw new Error('restore unavailable');
    }
  }
  const history = [user('original'), assistantMessage('previous answer')];
  const session = new WindowedSession({ initialItems: history });
  const runner = new Runner({ tracingDisabled: true });
  const agent = new Agent({
    name: 'Compacting',
    model: new ScriptedModel([[marker, assistantMessage('next answer')]]),
  });
  await expect(runner.run(agent, 'next', { session })).rejects.toThrow(
    'clear refused',
  );
  expect(session.clears).toBe(1);
  expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toEqual(history);
});

it.each([
  'none',
  'same calls after',
  'pending before',
  'completed before',
] as const)(
  'repairs only unambiguous legacy interruption history (peer=%s)',
  async (peer) => {
    class WindowedSession extends MemorySession {
      override getItems(limit = 1) {
        return super.getItems(limit);
      }
    }
    const session = new WindowedSession();
    const runner = new Runner({ tracingDisabled: true });
    const calls = ['one', 'two'].map((callId) =>
      functionCall('lookup', {}, { callId }),
    );
    const tools = [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        needsApproval: true,
        execute: () => 'ok',
      }),
    ];
    const agent = new Agent({
      name: 'Lookup',
      tools,
      model: new ScriptedModel([
        modelResponder(async () => {
          if (peer === 'pending before' || peer === 'completed before') {
            const output =
              peer === 'pending before'
                ? functionCall('lookup', {}, { callId: 'other' })
                : assistantMessage('Other answer');
            const other = new Agent({
              name: 'Other',
              tools,
              model: new ScriptedModel([[output]]),
            });
            await runner.run(other, [user('peer')], { session });
          }
          return calls;
        }),
        calls,
      ]),
    });
    const paused = await runner.run(agent, [user('first')], { session });
    // Schema 1.15 kept the compaction marker only in raw model responses.
    const snapshot = JSON.parse(paused.state.toString());
    snapshot.$schemaVersion = '1.15';
    delete snapshot.currentResponseGeneratedItemOwnership;
    snapshot.modelResponses[0].output.unshift(marker);
    snapshot.lastModelResponse.output.unshift(marker);
    if (peer === 'same calls after') {
      const other = await runner.run(agent, [user('peer')], { session });
      expect(other.interruptions).toHaveLength(2);
    }
    const restored = await RunState.fromString(agent, JSON.stringify(snapshot));
    const before = await session.getItems(Number.MAX_SAFE_INTEGER);
    if (peer !== 'none') expect(before).toContainEqual(user('peer'));
    const resumed = runner.run(agent, restored, { session });
    if (peer === 'none') {
      await resumed;
      expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toEqual([
        marker,
        ...before.slice(1),
      ]);
    } else {
      await expect(resumed).rejects.toThrow('cannot safely reconcile');
      expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toEqual(before);
    }
  },
);

it('keeps the default history window separate from the full marker baseline', async () => {
  class WindowedSession extends MemorySession {
    override getItems(limit = 2) {
      return super.getItems(limit);
    }
  }
  const repeated = [user('repeat'), assistantMessage('same answer')];
  const session = new WindowedSession({
    initialItems: [
      ...repeated,
      user('middle'),
      assistantMessage('middle answer'),
      ...repeated,
    ],
  });
  const runner = new Runner({ tracingDisabled: true });
  const first = assistantMessage('First');
  const other = new Agent({
    name: 'Other',
    model: new ScriptedModel([[first]]),
  });
  const oldMarker = { ...marker, encrypted_content: 'previous context' };
  const answer = assistantMessage('Done');
  const agent = new Agent({
    name: 'Compacting',
    model: new ScriptedModel([
      modelResponder(async () => {
        await runner.run(other, [user('other')], { session });
        return [marker, answer];
      }),
    ]),
  });
  await runner.run(agent, [oldMarker, user('task')], {
    session,
    sessionInputCallback: (history, items) => {
      expect(history).toEqual(repeated);
      return items;
    },
  });
  expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toEqual([
    oldMarker,
    user('other'),
    first,
    user('task'),
    answer,
  ]);
});

it.each(['model error', 'completed response'] as const)(
  'recovers marker input when a pending append blocks a stream save (%s)',
  async (exit) => {
    const completed = exit === 'completed response';
    const writing = gate();
    const release = gate();
    const items: AgentInputItem[] = [];
    // A plain Session has no transaction snapshot to recover the failed input.
    const session: Session = {
      getSessionId: async () => 'pending-append',
      getItems: async () => structuredClone(items),
      addItems: async (batch) => {
        writing.open();
        await release.ready;
        items.push(...batch);
      },
      popItem: async () => items.pop(),
      clearSession: async () => {
        items.length = 0;
      },
    };
    const runner = new Runner({ tracingDisabled: true });
    const first = assistantMessage('Other answer');
    const other = new Agent({
      name: 'Other',
      model: new ScriptedModel([[first]]),
    });
    const requested = gate();
    const failure = new Error('model failed');
    const answer = assistantMessage('Recovered');
    const model = new ScriptedModel([
      modelResponder(async () => {
        requested.open();
        await writing.ready;
        if (!completed) throw failure;
        return [{ ...marker, encrypted_content: 'new summary' }, answer];
      }),
      ...(completed ? [] : [[answer]]),
      [assistantMessage('Next answer')],
    ]);
    const checkOutput = vi.fn(async () => ({
      tripwireTriggered: false,
      outputInfo: undefined,
    }));
    const agent = new Agent({
      name: 'Compacting',
      model,
      outputGuardrails: [{ name: 'guard', execute: checkOutput }],
    });
    const result = await runner.run(agent, [marker, user('task')], {
      session,
      stream: true,
    });
    await requested.ready;
    const saving = runner.run(other, [user('other')], { session });
    try {
      if (completed) {
        await expect(result.completed).rejects.toThrow(
          'Session write is in progress',
        );
      } else {
        await expect(result.completed).rejects.toBe(failure);
      }
      expect(() => result.state.toString()).toThrow('streamed input');
      await expect(
        runner.run(agent, result.state, { session }),
      ).rejects.toThrow('Session write is in progress');
    } finally {
      release.open();
      await saving;
    }
    await expect(
      runner.run(agent, result.state, { session: { ...session } }),
    ).rejects.toThrow('original Session instance');
    expect(model.calls).toHaveLength(1);
    expect(await session.getItems()).toEqual([user('other'), first]);
    const resumed = await runner.run(agent, result.state, { session });
    expect(resumed.finalOutput).toBe('Recovered');
    expect(checkOutput).toHaveBeenCalledTimes(completed ? 2 : 1);
    expect(model.calls).toHaveLength(completed ? 1 : 2);
    const history = [marker, user('other'), first, user('task'), answer];
    expect(await session.getItems()).toEqual(history);
    await runner.run(agent, [user('next')], { session });
    expect(model.calls.at(-1)!.request.input).toEqual([
      ...history,
      user('next'),
    ]);
  },
);
