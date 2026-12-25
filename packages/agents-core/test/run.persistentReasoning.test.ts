import { z } from 'zod';
import { FakeComputer } from './stubs';
import {
  computerTool,
  handoff,
  toolNamespace,
  user,
  RunContext,
  Runner,
  tool,
  shellTool,
  hostedMcpTool,
} from '../src';
import { removeAllTools } from '../src/extensions';
import { expect, it } from 'vitest';
import { Agent, run, RunState, Usage, MemorySession } from '../src';
import {
  ScriptedModel,
  assistantMessage,
  modelResponse,
  functionCall,
} from '../src/testing';

const step = (
  text: string,
  decision: { checkpointReason?: string; endTurn?: boolean } = {},
) =>
  modelResponse({
    output: [assistantMessage(text)],
    usage: new Usage({ requests: 1 }),
    ...decision,
  });
it.each([
  { filtered: true, stream: false, expired: false },
  { filtered: true, stream: true, expired: true },
  { filtered: false, stream: false, expired: true },
])(
  'hands off input admitted after a checkpoint (filtered=$filtered, stream=$stream, expired=$expired)',
  async ({ filtered, stream, expired }) => {
    const reasoning = {
      experimental: { persistent: { deadline: '24h' as const } },
    };
    const receiver = new ScriptedModel([step('Done')]);
    const target = new Agent({
      name: 'Receiver',
      model: receiver,
      modelSettings: { reasoning },
    });
    const transfer = handoff(target, {
      inputFilter: filtered ? removeAllTools : undefined,
    });
    const progress = expired ? [] : [assistantMessage('Transferring')];
    const source = new ScriptedModel([
      modelResponse({
        output: [],
        usage: new Usage(),
        checkpointReason: expired ? 'reasoning_deadline_exceeded' : 'yield',
      }),
      [
        ...progress,
        functionCall(transfer.toolName, {}, { callId: 'transfer' }),
      ],
    ]);
    const agent = new Agent({
      name: 'Source',
      model: source,
      modelSettings: { reasoning },
      handoffs: [transfer],
    });
    const session = new MemorySession();
    const initial = user('Check');
    const paused = await run(agent, [initial], { session });
    const time = '2026-12-22T12:00:00Z';
    const reminder = {
      type: 'current_time_reminder',
      id: 't',
      current_time: time,
    } as const;
    const timing = expired
      ? ([
          {
            type: 'reasoning_deadline',
            id: 'd',
            reason: 'activated',
            deadline: '2026-12-23T12:00:00Z',
          },
          reminder,
          { type: 'clock_call', id: 'c', call_id: 'clock' },
          {
            type: 'clock_call_output',
            id: 'o',
            call_id: 'clock',
            output: time,
          },
        ] as const)
      : [reminder];
    const renewal = expired
      ? [{ type: 'configuration_update' as const, reasoning }]
      : [];
    const message = user('Continue');
    const staged = [...timing, ...renewal, message];
    paused.state.addInput(staged);
    const state = await RunState.fromString(agent, paused.state.toString());
    const result = stream
      ? await run(agent, state, { session, stream: true })
      : await run(agent, state, { session });
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toBe('Done');
    expect(source.calls[1].request.input).toEqual([initial, ...staged]);
    const received = receiver.calls[0].request.input;
    if (filtered) {
      expect(received).toEqual([initial, ...renewal, message, ...progress]);
      expect(await session.getItems()).toEqual([
        initial,
        ...staged,
        ...progress,
        assistantMessage('Done'),
      ]);
    } else {
      expect(
        Array.isArray(received) && received.slice(0, staged.length + 1),
      ).toEqual([initial, ...staged]);
    }
  },
);

it.each([true, false])(
  'restores progress and a manual pause, stream=%s',
  async (stream) => {
    const model = new ScriptedModel([
      step('Working', { endTurn: false }),
      step('Wait', { checkpointReason: 'yield' }),
      step('Done', { endTurn: true }),
    ]);
    const agent = new Agent({ name: 'Worker', model });
    const session = new MemorySession();
    const paused = stream
      ? await run(agent, 'Go', { stream: true, maxTurns: 3, session })
      : await run(agent, 'Go', { maxTurns: 3, session });
    if ('completed' in paused) await paused.completed;
    expect(paused.checkpointReason).toBe('yield');
    expect(paused.finalOutput).toBeUndefined();
    expect(paused.interruptions).toEqual([]);
    expect(model.calls).toHaveLength(2);
    const saved = paused.state.toString();
    expect(JSON.parse(saved).$schemaVersion).toBe('1.29');
    await expect(
      RunState.fromString(
        agent,
        JSON.stringify({ ...JSON.parse(saved), $schemaVersion: '1.28' }),
      ),
    ).rejects.toThrow('1.29');
    const state = await RunState.fromString(agent, saved);
    expect(state.checkpointReason).toBe('yield');
    expect(state.hasRemainingTurns).toBe(true);
    state.addInput('Continue');
    const done = stream
      ? await run(agent, state, { session })
      : await run(agent, state, { stream: true, session });
    if ('completed' in done) await done.completed;
    expect(done.finalOutput).toBe('Done');
    expect(
      done.rawResponses.map((r) => [r.endTurn, r.checkpointReason]),
    ).toEqual([
      [false, undefined],
      [undefined, 'yield'],
      [true, undefined],
    ]);
    expect(done.state.hasRemainingTurns).toBe(false);
    expect(done.checkpointReason).toBeUndefined();
    expect(done.state.usage.requests).toBe(3);
    expect((await session.getItems()).map((i) => i.type)).toEqual(
      Array(5).fill('message'),
    );
  },
);
it('does not trust raw decisions or accept a pending action as a pause', async () => {
  const model = new ScriptedModel([
    modelResponse({
      output: [assistantMessage('Done')],
      usage: new Usage(),
      providerData: { endTurn: false, checkpointReason: 'pause' },
    }),
    modelResponse({
      usage: new Usage(),
      checkpointReason: 'wait',
      output: [functionCall('lookup', {}, { callId: 'c' })],
    }),
  ]);
  const agent = new Agent({ name: 'Worker', model });
  expect((await run(agent, 'Go')).finalOutput).toBe('Done');
  await expect(run(agent, 'Go')).rejects.toThrow('pending actions');
});

it.each([
  { stream: false, held: false },
  { stream: true, held: false },
  { stream: false, held: true },
])(
  'reconciles a lost session append acknowledgement, stream=$stream, held=$held',
  async ({ stream, held }) => {
    const model = new ScriptedModel([
      step('Wait', { checkpointReason: 'yield' }),
      step('Done'),
    ]);
    const agent = new Agent({
      name: 'Worker',
      model,
      ...(held
        ? {
            toolUseBehavior: 'stop_on_first_tool' as const,
            outputGuardrails: [
              {
                name: 'out',
                execute: async () => ({
                  tripwireTriggered: false,
                  outputInfo: null,
                }),
              },
            ],
          }
        : {}),
    });
    class LostAck extends MemorySession {
      fail = true;
      async addItems(items: Parameters<MemorySession['addItems']>[0]) {
        await super.addItems(items);
        if (
          this.fail &&
          (held ||
            items.some((i) => i.type === 'message' && i.role === 'assistant'))
        ) {
          this.fail = false;
          throw new Error('lost ack');
        }
      }
    }
    const session = new LostAck();
    const state = await (async () => {
      if (stream) {
        const result = await run(agent, 'Go', { stream: true, session });
        await expect(result.completed).rejects.toThrow('lost ack');
        return result.state;
      }
      return run(agent, 'Go', { session }).then(
        () => {
          throw new Error('Missing failure');
        },
        (error) => {
          expect(error.cause?.message).toContain('lost ack');
          return error.state;
        },
      );
    })();
    const restored = await RunState.fromString(agent, state.toString());
    expect((await run(agent, restored, { session })).finalOutput).toBe('Done');
    expect(await session.getItems()).toHaveLength(3);
    expect(model.calls).toHaveLength(2);
  },
);
it.each([false, true])(
  'charges usage without extracting a child pause, stream=%s',
  async (stream) => {
    const child = new Agent({
      name: 'Child',
      model: new ScriptedModel([step('Wait', { checkpointReason: 'yield' })]),
    });
    const model = new ScriptedModel([
      modelResponse({
        usage: new Usage(),
        output: [functionCall('child', { input: 'go' }, { callId: 'c' })],
      }),
      step('Done'),
    ]);
    const parent = new Agent({
      name: 'Parent',
      model,
      tools: [
        child.asTool({
          toolName: 'child',
          toolDescription: 'Delegate',
          onStream: stream ? () => {} : undefined,
        }),
      ],
    });
    const context = new RunContext({});
    await expect(run(parent, 'Go', { context })).rejects.toThrow('top-level');
    expect(context.usage.requests).toBe(1);
    expect(model.calls).toHaveLength(1);
  },
);

it.each([false, true])(
  'holds guarded progress until renewed input is checked, stream=%s',
  async (stream) => {
    const model = new ScriptedModel([
      step('Wait', { checkpointReason: 'yield' }),
      step('Done'),
    ]);
    const agent = new Agent({
      name: 'Worker',
      model,
      toolUseBehavior: 'stop_on_first_tool',
      outputGuardrails: [
        {
          name: 'out',
          execute: async () => ({ tripwireTriggered: false, outputInfo: null }),
        },
      ],
    });
    const session = new MemorySession();
    const paused = stream
      ? await run(agent, 'Go', { session, stream: true })
      : await run(agent, 'Go', { session });
    if ('completed' in paused) await paused.completed;
    expect(await session.getItems()).toHaveLength(1);
    const state = await RunState.fromString(agent, paused.state.toString());
    state.addInput('Continue');
    agent.inputGuardrails.push({
      name: 'replace',
      runInParallel: false,
      execute: async () => {
        state.clearPendingInput();
        state.addInput('Replacement');
        return { tripwireTriggered: false, outputInfo: null };
      },
    });
    await expect(run(agent, state, { session })).rejects.toThrow('changed');
    expect(await session.getItems()).toHaveLength(1);
    agent.inputGuardrails.pop();
    expect((await run(agent, state, { session })).finalOutput).toBe('Done');
    expect(await session.getItems()).toHaveLength(4);
  },
);

it.each([false, true])(
  'checks the current conversation worker after a tool hook, changed=%s',
  async (changed) => {
    const model = new ScriptedModel([
      modelResponse({
        usage: new Usage(),
        responseId: 'one',
        output: [functionCall('lookup', {}, { callId: 'c' })],
      }),
      step('Done'),
    ]);
    let calls = 0;
    const agent = new Agent({
      name: 'Worker',
      model,
      modelSettings: {},
      tools: [
        tool({
          name: 'lookup',
          description: 'Lookup',
          parameters: z.object({}),
          needsApproval: true,
          execute: () => {
            calls++;
            return 'ok';
          },
        }),
      ],
    });
    const runner = new Runner();
    const result = await runner.run(agent, 'Go', { conversationId: 'conv' });
    result.state.approve(result.interruptions[0]);
    if (changed)
      runner.on('agent_tool_start', () => {
        agent.modelSettings.reasoning = {
          experimental: { persistent: { deadline: '24h' } },
        };
      });
    const resumed = runner.run(agent, result.state);
    if (changed) await expect(resumed).rejects.toThrow('Conversations');
    else expect((await resumed).finalOutput).toBe('Done');
    expect(calls).toBe(changed ? 0 : 1);
  },
);

it('does not call a child approval handler after the policy enables a deadline', async () => {
  let approvals = 0;
  const child = new Agent({
    name: 'Child',
    modelSettings: {},
    model: new ScriptedModel([
      modelResponse({
        usage: new Usage(),
        output: [
          {
            type: 'shell_call',
            callId: 's',
            status: 'completed',
            action: { commands: ['echo offline'] },
          },
        ],
      }),
    ]),
  });
  child.tools.push(
    shellTool({
      shell: { run: async () => ({ output: [] }) },
      needsApproval: async () => {
        child.modelSettings.reasoning = {
          experimental: { persistent: { deadline: '24h' } },
        };
        return true;
      },
      onApproval: async () => {
        approvals++;
        return { approve: true };
      },
    }),
  );
  const model = new ScriptedModel([
    modelResponse({
      usage: new Usage(),
      output: [functionCall('child', { input: 'go' }, { callId: 'c' })],
    }),
  ]);
  const parent = new Agent({
    name: 'Parent',
    model,
    tools: [child.asTool({ toolName: 'child', toolDescription: 'Delegate' })],
  });
  await expect(run(parent, 'Go')).rejects.toThrow('top-level');
  expect(approvals).toBe(0);
});

it.each([
  { committed: true, output: 'progress', stream: false },
  { committed: false, output: 'progress', stream: false },
  { committed: true, output: 'empty', stream: false },
  { committed: false, output: 'empty', stream: false },
  { committed: true, output: 'empty', stream: true },
  { committed: true, output: 'held', stream: false },
  { committed: false, output: 'held', stream: true },
])(
  'reconciles a plain Session checkpoint, $output, committed=$committed, stream=$stream',
  async ({ committed, output, stream }) => {
    const model = new ScriptedModel([
      output === 'empty'
        ? modelResponse({
            output: [],
            usage: new Usage(),
            checkpointReason: 'yield',
          })
        : step('Wait', { checkpointReason: 'yield' }),
      step('Done'),
    ]);
    const agent = new Agent({
      name: 'Worker',
      model,
      ...(output === 'held'
        ? {
            toolUseBehavior: 'stop_on_first_tool' as const,
            outputGuardrails: [
              {
                name: 'out',
                execute: async () => ({
                  tripwireTriggered: false,
                  outputInfo: null,
                }),
              },
            ],
          }
        : {}),
    });
    const store = new MemorySession();
    let reject = true;
    const session = {
      getSessionId: () => store.getSessionId(),
      getItems: (limit?: number) => store.getItems(limit),
      popItem: () => store.popItem(),
      clearSession: () => store.clearSession(),
      async addItems(items: Parameters<MemorySession['addItems']>[0]) {
        if (reject) {
          reject = false;
          if (committed) await store.addItems(items);
          throw new Error('uncertain');
        }
        await store.addItems(items);
      },
    };
    const state = stream
      ? await run(agent, 'Go', { session, stream: true }).then(
          async (result) => {
            await expect(result.completed).rejects.toThrow('uncertain');
            return result.state;
          },
        )
      : await run(agent, 'Go', { session }).then(
          () => {
            throw new Error('Missing failure');
          },
          (error) => error.state,
        );
    expect(state.checkpointReason).toBe('yield');
    const restored = await RunState.fromString(agent, state.toString());
    const different = { ...session, getSessionId: async () => 'another' };
    await expect(run(agent, restored, { session: different })).rejects.toThrow(
      'different session',
    );
    if (output === 'held')
      expect(JSON.stringify(await store.getItems())).not.toContain('Wait');
    expect((await run(agent, restored, { session })).finalOutput).toBe('Done');
    expect(await store.getItems()).toHaveLength(output === 'empty' ? 2 : 3);
    expect(model.calls).toHaveLength(2);
  },
);
it.each([true, false])(
  'a max turns fallback never publishes held progress, stream=%s',
  async (stream) => {
    const model = new ScriptedModel([
      step('Held text', { checkpointReason: 'yield' }),
    ]);
    const agent = new Agent({
      name: 'Worker',
      model,
      toolUseBehavior: 'stop_on_first_tool',
      outputGuardrails: [
        {
          name: 'out',
          execute: async () => ({ tripwireTriggered: false, outputInfo: null }),
        },
      ],
    });
    const session = new MemorySession();
    const result = await run(agent, 'Go', { session, maxTurns: 1 });
    const state = await RunState.fromString(agent, result.state.toString());
    await expect(run(agent, state, { session })).rejects.toThrow('Max turns');
    expect(await session.getItems()).toHaveLength(1);
    const options = {
      session,
      errorHandlers: { maxTurns: () => ({ finalOutput: 'Fallback' }) },
    };
    const fallback = stream
      ? await run(agent, state, { ...options, stream: true })
      : await run(agent, state, options);
    if ('completed' in fallback) await fallback.completed;
    expect(fallback.finalOutput).toBe('Fallback');
    expect(fallback.checkpointReason).toBeUndefined();
    expect(await session.getItems()).toHaveLength(2);
    expect(JSON.stringify(await session.getItems())).not.toContain('Held text');
    expect(model.calls).toHaveLength(1);
  },
);

it.each([true, false])(
  'checks the child worker across hosted MCP approvals, changed=%s',
  async (changed) => {
    let approvals = 0;
    const child = new Agent({
      name: 'Child',
      modelSettings: {},
      model: new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: ['one', 'two'].map((id) => ({
            type: 'hosted_tool_call' as const,
            id,
            name: 'mcp_approval_request',
            status: 'completed' as const,
            providerData: {
              type: 'mcp_approval_request',
              id,
              name: 'lookup',
              server_label: 'demo',
              arguments: '{}',
            },
          })),
        }),
        step('Found'),
      ]),
    });
    child.tools.push(
      hostedMcpTool({
        serverLabel: 'demo',
        serverUrl: 'https://example.com',
        requireApproval: 'always',
        onApproval: async () => {
          approvals++;
          if (changed)
            child.modelSettings.reasoning = {
              experimental: { persistent: { deadline: '24h' } },
            };
          return { approve: true };
        },
      }),
    );
    const parent = new Agent({
      name: 'Parent',
      model: new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [functionCall('child', { input: 'go' }, { callId: 'c' })],
        }),
        step('Done'),
      ]),
      tools: [child.asTool({ toolName: 'child', toolDescription: 'Delegate' })],
    });
    const result = run(parent, 'Go');
    if (changed) await expect(result).rejects.toThrow('top-level');
    else expect((await result).finalOutput).toBe('Done');
    expect(approvals).toBe(changed ? 1 : 2);
  },
);

it('binds the Session before model work and journals before the append ID check', async () => {
  const store = new MemorySession();
  let lookup = 0;
  let failAfterRenewal = true;
  const session = {
    getSessionId: async () => {
      if (++lookup === 1 || lookup === 3) throw new Error('ID unavailable');
      if (model.calls.length === 2 && failAfterRenewal) {
        failAfterRenewal = false;
        throw new Error('ID unavailable');
      }
      return store.getSessionId();
    },
    getItems: () => store.getItems(),
    addItems: store.addItems.bind(store),
    popItem: () => store.popItem(),
    clearSession: () => store.clearSession(),
  };
  const model = new ScriptedModel([
    step('Wait', { checkpointReason: 'yield' }),
    step('More', { checkpointReason: 'yield' }),
    step('Done'),
  ]);
  const agent = new Agent({ name: 'Worker', model });
  await expect(run(agent, 'Go', { session })).rejects.toThrow('ID unavailable');
  expect(model.calls).toHaveLength(0);
  const result = await run(agent, 'Go', { session, stream: true });
  await expect(result.completed).rejects.toThrow('ID unavailable');
  const state = await RunState.fromString(agent, result.state.toString());
  state.addInput('Continue');
  const failure = await run(agent, state, { session }).catch((error) => error);
  expect(failure.cause?.message).toBe('ID unavailable');
  const second = await RunState.fromString(agent, failure.state.toString());
  await expect(
    run(agent, second, {
      session: { ...session, getSessionId: async () => 'different' },
    }),
  ).rejects.toThrow('different session');
  expect(model.calls).toHaveLength(2);
  expect((await run(agent, second, { session })).finalOutput).toBe('Done');
  expect(
    (await store.getItems()).map(
      (item) => item.type === 'message' && item.role,
    ),
  ).toEqual(['user', 'assistant', 'user', 'assistant', 'assistant']);
  expect(model.calls).toHaveLength(3);
});

it.each(['healthy', 'before', 'after', 'stream'])(
  'withholds approval after a pause until the Session append settles, append=%s',
  async (mode) => {
    let failed = false;
    const session = new (class extends MemorySession {
      async addItems(items: Parameters<MemorySession['addItems']>[0]) {
        if (
          mode !== 'healthy' &&
          !failed &&
          items.some((item) => item.type === 'function_call')
        ) {
          failed = true;
          if (mode !== 'before') await super.addItems(items);
          throw new Error('Unconfirmed call');
        }
        await super.addItems(items);
      }
    })();
    let calls = 0;
    let checks = 0;
    const model = new ScriptedModel([
      step('Wait', { checkpointReason: 'yield' }),
      modelResponse({
        usage: new Usage(),
        output: [functionCall('lookup', {}, { callId: 'c' })],
      }),
      step('Done'),
    ]);
    const agent = new Agent({
      name: 'Worker',
      model,
      tools: [
        tool({
          name: 'lookup',
          description: 'Lookup',
          parameters: z.object({}),
          needsApproval: async () => {
            checks++;
            return true;
          },
          execute: () => {
            calls++;
            return 'ok';
          },
        }),
      ],
    });
    const { state } = await run(agent, 'Go', { session });
    const context = user('context');
    if (mode === 'stream') {
      state.addInput('Continue');
      const stream = await run(agent, state, { stream: true, session });
      const events: string[] = [];
      const consume = async () => {
        for await (const event of stream) {
          if (event.type === 'run_item_stream_event') events.push(event.name);
        }
      };
      await Promise.all([
        expect(consume()).rejects.toThrow('Unconfirmed call'),
        expect(stream.completed).rejects.toThrow('Unconfirmed call'),
      ]);
      expect(events).not.toContain('tool_approval_requested');
      expect(stream.interruptions).toEqual([]);
      expect(
        stream.newItems.some((item) => item.type === 'tool_approval_item'),
      ).toBe(false);
    } else {
      const resume = run(agent, state, {
        session,
        callModelInputFilter: ({ modelData }) => ({
          ...modelData,
          input: [context, ...modelData.input],
        }),
      });
      if (mode === 'healthy')
        expect((await resume).interruptions).toHaveLength(1);
      else await expect(resume).rejects.toThrow('persist');
    }
    expect(failed).toBe(mode !== 'healthy');
    const restored = await RunState.fromString(agent, state.toString());
    for (const paused of [state, restored]) {
      expect(paused.checkpointReason).toBeUndefined();
      expect(paused.getInterruptions()).toHaveLength(
        mode === 'healthy' ? 1 : 0,
      );
    }
    const beforeRecovery = checks;
    const pending = await run(agent, restored, { session });
    if (mode !== 'healthy') expect(checks).toBe(beforeRecovery);
    expect(pending.interruptions).toHaveLength(1);
    expect(calls).toBe(0);
    restored.approve(pending.interruptions[0]);
    expect((await run(agent, restored, { session })).finalOutput).toBe('Done');
    expect(calls).toBe(1);
    if (mode !== 'stream')
      expect(
        (await session.getItems()).filter(
          (item) => item.type === 'message' && item.role === 'user',
        ),
      ).toMatchObject([{ content: 'Go' }, { content: context.content }]);
    expect(
      (await session.getItems()).filter(
        (item) => item.type === 'function_call',
      ),
    ).toHaveLength(1);
  },
);

it('keeps a published sibling visible after a post-pause decision fails to save', async () => {
  const session = new (class extends MemorySession {
    async addItems(items: Parameters<MemorySession['addItems']>[0]) {
      if (items.some((item) => item.type === 'function_call_result'))
        throw new Error('Cannot save decision');
      await super.addItems(items);
    }
  })();
  const agent = new Agent({
    name: 'Worker',
    model: new ScriptedModel([
      step('Wait', { checkpointReason: 'yield' }),
      ['first', 'second'].map((callId) =>
        functionCall('write', {}, { callId }),
      ),
    ]),
    tools: [
      tool({
        name: 'write',
        description: 'Write',
        parameters: z.object({}),
        needsApproval: true,
        execute: () => 'ok',
      }),
    ],
  });
  const { state } = await run(agent, 'Go', { session });
  const published = await run(agent, state, { session });
  expect(published.interruptions).toHaveLength(2);
  state.approve(published.interruptions[0]);
  await expect(run(agent, state, { session })).rejects.toThrow(
    'Cannot save decision',
  );
  const restored = await RunState.fromString(agent, state.toString());
  for (const current of [state, restored])
    expect(
      current.getInterruptions().map((item) => item.rawItem),
    ).toMatchObject([{ callId: 'second' }]);
});

it.each(['mcp', 'function', 'computer'])(
  'keeps completed sibling effects when worker validation blocks a resumed %s',
  async (sibling) => {
    const reasoning = {
      experimental: { persistent: { deadline: '24h' as const } },
    };
    const model = new ScriptedModel([
      step('Wait', { checkpointReason: 'reasoning_deadline_exceeded' }),
      modelResponse({
        usage: new Usage(),
        output:
          sibling === 'computer'
            ? ['first', 'second'].map((callId, x) => ({
                type: 'computer_call' as const,
                callId,
                status: 'completed' as const,
                actions: [
                  { type: 'click' as const, x, y: 0, button: 'left' as const },
                ],
              }))
            : [
                functionCall('write', {}, { callId: 'first' }),
                sibling === 'function'
                  ? functionCall('write', {}, { callId: 'second' })
                  : {
                      type: 'hosted_tool_call',
                      id: 'm',
                      name: 'mcp_approval_request',
                      status: 'completed',
                      providerData: {
                        type: 'mcp_approval_request',
                        id: 'm',
                        name: 'lookup',
                        server_label: 'demo',
                        arguments: '{}',
                      },
                    },
              ],
      }),
      step('Done'),
    ]);
    const effects: string[] = [];
    const computer = new FakeComputer();
    computer.click = async (x) => {
      effects.push(x === 0 ? 'first' : 'second');
    };
    const agent = new Agent({
      name: 'Worker',
      model,
      modelSettings: { reasoning },
      tools: [
        computerTool({ computer, needsApproval: true }),
        tool({
          name: 'write',
          description: 'Write',
          parameters: z.object({}),
          needsApproval: true,
          execute: (_args, _context, details) => {
            effects.push(details!.toolCall!.callId);
            return 'ok';
          },
        }),
        hostedMcpTool({
          serverLabel: 'demo',
          serverUrl: 'https://example.com',
          requireApproval: 'always',
        }),
      ],
    });
    const runner = new Runner({
      toolExecution: { maxFunctionToolConcurrency: 1 },
    });
    const session = sibling !== 'mcp' ? new MemorySession() : undefined;
    const { state } = await runner.run(agent, 'Go', { session });
    state.addInput([{ type: 'configuration_update', reasoning }]);
    const approval = await runner.run(agent, state, { session });
    expect(approval.interruptions).toHaveLength(2);
    for (const item of approval.interruptions)
      if (item.rawItem.type !== 'hosted_tool_call') state.approve(item);
    runner.once('agent_tool_end', () => {
      if (sibling === 'function') {
        runner.once('agent_tool_start', () => {
          agent.modelSettings.reasoning = undefined;
        });
        runner.once('agent_tool_end', () => {
          throw new Error('End notification failed');
        });
      } else agent.modelSettings.reasoning = undefined;
    });
    if (session) {
      const stream = await runner.run(agent, state, { session, stream: true });
      await expect(stream.completed).rejects.toThrow('every worker');
    } else
      await expect(runner.run(agent, state)).rejects.toThrow('every worker');
    expect(effects).toEqual(['first']);
    agent.modelSettings.reasoning = reasoning;
    const restored = await RunState.fromString(agent, state.toString());
    if (sibling === 'mcp') {
      const pending = await runner.run(agent, restored);
      expect(pending.interruptions.map((i) => i.rawItem.type)).toEqual([
        'hosted_tool_call',
      ]);
      restored.approve(pending.interruptions[0]);
    }
    expect((await runner.run(agent, restored, { session })).finalOutput).toBe(
      'Done',
    );
    expect(effects).toEqual(
      sibling === 'mcp' ? ['first'] : ['first', 'second'],
    );
  },
);

it.each([false, true])(
  'retains the approved write when the next agent tool fails, dispatched=%s',
  async (dispatched) => {
    let writes = 0;
    const childModel = new ScriptedModel([
      dispatched
        ? step('Wait', { checkpointReason: 'yield' })
        : step('Child done'),
    ]);
    const child = new Agent({
      name: 'Child',
      model: childModel,
      modelSettings: {},
    });
    const agent = new Agent({
      name: 'Parent',
      model: new ScriptedModel([
        [
          functionCall('write', {}, { callId: 'first' }),
          functionCall('child', { input: 'go' }, { callId: 'second' }),
        ],
        step('Done'),
      ]),
      tools: [
        tool({
          name: 'write',
          description: 'Write',
          parameters: z.object({}),
          needsApproval: true,
          execute: () => {
            writes++;
            return 'ok';
          },
        }),
        child.asTool({
          toolName: 'child',
          toolDescription: 'Delegate',
          needsApproval: true,
        }),
      ],
    });
    const runner = new Runner({
      toolExecution: { maxFunctionToolConcurrency: 1 },
    });
    const session = dispatched ? new MemorySession() : undefined;
    const { state, interruptions } = await runner.run(agent, 'Go', { session });
    expect(interruptions).toHaveLength(2);
    for (const item of interruptions) state.approve(item);
    if (dispatched)
      runner.once('agent_tool_end', () => {
        runner.once('agent_tool_end', () => {
          throw new Error('End notification failed');
        });
      });
    else
      runner.once('agent_tool_end', () => {
        child.modelSettings.reasoning = {
          experimental: { persistent: { deadline: '24h' } },
        };
      });
    await expect(runner.run(agent, state, { session })).rejects.toThrow(
      'top-level',
    );
    expect(childModel.calls).toHaveLength(dispatched ? 1 : 0);
    child.modelSettings.reasoning = undefined;
    const restored = await RunState.fromString(agent, state.toString());
    expect((await runner.run(agent, restored, { session })).finalOutput).toBe(
      'Done',
    );
    if (session) {
      const outputs = (await session.getItems()).filter(
        (item) => item.type === 'function_call_result',
      );
      expect(outputs).toMatchObject([
        { callId: 'first', output: { text: 'ok' } },
        {
          callId: 'second',
          status: 'incomplete',
          output: { text: expect.stringContaining('checkpoint') },
        },
      ]);
    }
    expect(writes).toBe(1);
    expect(childModel.calls).toHaveLength(1);
  },
);

it.each([false, true])(
  'retains only approvals of the deferred invocation of a repeated agent tool, namespaced=%s',
  async (namespaced) => {
    const effects: string[] = [];
    const child = new Agent({
      name: 'Child',
      modelSettings: {},
      toolUseBehavior: 'stop_on_first_tool',
      model: new ScriptedModel(
        ['one', 'two'].map((callId) => [functionCall('write', {}, { callId })]),
      ),
      tools: [
        tool({
          name: 'write',
          description: 'Write',
          parameters: z.object({}),
          needsApproval: true,
          execute: (_args, _context, details) => {
            effects.push(details!.toolCall!.callId);
            return 'ok';
          },
        }),
      ],
    });
    const tools = [
      child.asTool({ toolName: 'child', toolDescription: 'Delegate' }),
    ];
    const agent = new Agent({
      name: 'Parent',
      tools: namespaced
        ? toolNamespace({ name: 'routing', description: 'Route', tools })
        : tools,
      model: new ScriptedModel([
        ['first', 'second'].map((callId) =>
          functionCall(
            'child',
            { input: 'go' },
            { callId, namespace: namespaced ? 'routing' : undefined },
          ),
        ),
        step('Done'),
      ]),
    });
    const runner = new Runner({
      toolExecution: { maxFunctionToolConcurrency: 1 },
    });
    const { state, interruptions } = await runner.run(agent, 'Go');
    expect(interruptions).toHaveLength(2);
    for (const item of interruptions) state.approve(item);
    runner.once('agent_tool_end', () => {
      child.modelSettings.reasoning = {
        experimental: { persistent: { deadline: '24h' } },
      };
    });
    await expect(runner.run(agent, state)).rejects.toThrow('top-level');
    expect(effects).toEqual(['one']);
    expect(state.getInterruptions()).toMatchObject([
      { rawItem: { callId: 'two' } },
    ]);
    child.modelSettings.reasoning = undefined;
    const restored = namespaced
      ? state
      : await RunState.fromString<undefined, typeof agent>(
          agent,
          state.toString(),
        );
    expect(restored.getInterruptions()).toMatchObject([
      { rawItem: { callId: 'two' } },
    ]);
    expect((await runner.run(agent, restored)).finalOutput).toBe('Done');
    expect(effects).toEqual(['one', 'two']);
  },
);
