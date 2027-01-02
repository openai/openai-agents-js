import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  Agent,
  computerTool,
  hostedMcpTool,
  MaxTurnsExceededError,
  MemorySession,
  RunInputQueue,
  Runner,
  RunState,
  ToolGuardrailFunctionOutputFactory,
  Usage,
  UserError,
  run,
  setTracingDisabled,
  shellTool,
  tool,
  toolNamespace,
  user,
  type AgentInputItem,
  type RunErrorHandlers,
  type Session,
  type SessionHistoryTransactionArgs,
  type SessionHistoryTransactionAwareSession,
  type ToolToFinalOutputFunction,
  type ToolUseBehavior,
} from '../src';
import { handoff, type HandoffInputData } from '../src/handoff';
import { removeAllTools } from '../src/extensions/handoffFilters';
import * as protocol from '../src/types/protocol';
import { attachClientToolSearchExecutor } from '../src/tool';
import { buildMemoryRolloutPayload } from '../src/sandbox/memory/rollouts';
import { SandboxRuntimeManager } from '../src/sandbox/runtime';
import { ScriptedModel, functionCall, modelResponder } from '../src/testing';
import {
  createApprovalRun,
  functionToolCall,
  UncertainAppendSession,
} from './fixtures/sessionWriteRecovery';
import { FakeComputer, FakeShell, fakeModelMessage } from './stubs';

type RunMode = 'non_streamed' | 'streamed';

class TransactionAwareUncertainAppendSession
  extends UncertainAppendSession
  implements SessionHistoryTransactionAwareSession
{
  historyTransactionCalls = 0;

  async applyHistoryTransaction(_args: SessionHistoryTransactionArgs) {
    this.historyTransactionCalls += 1;
    throw new Error('unexpected history transaction');
  }
}

async function runOnce<TAgent extends Agent<any, any>>(
  mode: RunMode,
  agent: TAgent,
  input: string | RunState<unknown, TAgent>,
  session: Session,
  options: {
    reasoningItemIdPolicy?: 'preserve' | 'omit';
    maxTurns?: number;
    errorHandlers?: RunErrorHandlers<unknown, TAgent>;
  } = {},
) {
  if (mode === 'streamed') {
    const result = await run(agent, input, {
      session,
      stream: true,
      ...options,
    });
    await result.completed;
    return result;
  }
  return await run(agent, input, { session, ...options });
}

async function runWithoutSession<TAgent extends Agent<any, any>>(
  mode: RunMode,
  agent: TAgent,
  input: RunState<unknown, TAgent>,
) {
  if (mode === 'streamed') {
    const result = await run(agent, input, { stream: true });
    await result.completed;
    return result;
  }
  return await run(agent, input);
}

function createApprovalHandoffRun(
  options: {
    calls?: number;
    needsApproval?: boolean;
    toolUseBehavior?: ToolUseBehavior;
    inputFilter?: (data: HandoffInputData) => HandoffInputData;
  } = {},
) {
  const execute = vi.fn(async () => 'approved-result');
  const inputGuardrail = vi.fn(async () =>
    ToolGuardrailFunctionOutputFactory.allow('input-checked'),
  );
  const outputGuardrail = vi.fn(async () =>
    ToolGuardrailFunctionOutputFactory.allow('output-checked'),
  );
  const approvalTool = tool({
    name: 'approval_tool',
    description: 'Returns a result after approval.',
    parameters: z.object({}),
    needsApproval: options.needsApproval ?? true,
    inputGuardrails: [{ name: 'input check', run: inputGuardrail }],
    outputGuardrails: [{ name: 'output check', run: outputGuardrail }],
    execute,
  });
  const targetModel = new ScriptedModel([
    modelResponder(() => ({
      output: [fakeModelMessage('target done')],
      usage: new Usage(),
    })),
  ]);
  const target = new Agent({ name: 'Handoff target', model: targetModel });
  const onHandoff = vi.fn();
  const inputFilter = vi.fn(
    options.inputFilter ?? ((data: HandoffInputData) => data),
  );
  const transfer = handoff(target, { onHandoff, inputFilter });
  const sourceModel = new ScriptedModel([
    modelResponder(() => ({
      output: [
        ...Array.from({ length: options.calls ?? 1 }, (_, index) =>
          functionToolCall(`approval-${index}`),
        ),
        { ...functionToolCall('handoff'), name: transfer.toolName },
      ],
      usage: new Usage(),
    })),
  ]);
  const agent = new Agent({
    name: 'Handoff source',
    model: sourceModel,
    tools: [approvalTool],
    handoffs: [transfer],
    toolUseBehavior: options.toolUseBehavior,
  });
  const toolStart = vi.fn();
  const toolEnd = vi.fn();
  const targetStart = vi.fn();
  agent.on('agent_tool_start', toolStart);
  agent.on('agent_tool_end', toolEnd);
  target.on('agent_start', targetStart);
  return {
    agent,
    target,
    sourceModel,
    targetModel,
    transfer,
    execute,
    inputGuardrail,
    outputGuardrail,
    onHandoff,
    inputFilter,
    toolStart,
    toolEnd,
    targetStart,
  };
}

function createApprovalRunWithToolSearch(
  toolUseBehavior: 'run_llm_again' | 'stop_on_first_tool' = 'run_llm_again',
) {
  const approvalTool = tool({
    name: 'approval_tool',
    description: 'Returns a result after approval.',
    parameters: z.object({}),
    needsApproval: true,
    execute: async () => 'approved-result',
  });
  const loadedTool = tool({
    name: 'loaded_tool',
    description: 'Loaded by client tool search.',
    parameters: z.object({}),
    execute: async () => 'loaded-result',
  });
  const toolSearchExecute = vi.fn(async () => loadedTool);
  const toolSearch = attachClientToolSearchExecutor(
    {
      type: 'hosted_tool',
      name: 'tool_search',
      providerData: {
        type: 'tool_search',
        execution: 'client',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    },
    toolSearchExecute,
  );

  const searchCall = {
    type: 'tool_search_call',
    id: 'tool-search-item',
    status: 'completed',
    arguments: {},
    providerData: { call_id: 'tool-search-call' },
  } as protocol.ToolSearchCallItem;
  const model = new ScriptedModel([
    modelResponder(() => ({
      output: [searchCall, functionToolCall()],
      usage: new Usage(),
    })),
    modelResponder(() => ({
      output: [fakeModelMessage('done')],
      usage: new Usage(),
    })),
  ]);
  const agent = new Agent({
    name: 'Session write recovery agent with tool search',
    model,
    tools: [approvalTool, toolSearch],
    toolUseBehavior,
  });
  return { agent, model, toolSearchExecute, searchCall };
}

function childCall() {
  return {
    ...functionToolCall('nested-1'),
    name: 'child',
    arguments: '{"input":"go"}',
  };
}

function chargeCall() {
  return { ...functionToolCall('charge-1'), name: 'charge' };
}

function chargeTool(execute: () => Promise<string>) {
  return tool({
    name: 'charge',
    description: 'Charge once.',
    parameters: z.object({}),
    execute,
  });
}

function hostedApproval() {
  return {
    type: 'hosted_tool_call',
    name: 'mcp_approval_request',
    id: 'request-1',
    status: 'completed',
    providerData: {
      type: 'mcp_approval_request',
      id: 'request-1',
      server_label: 'lookup',
      name: 'lookup_record',
      arguments: '{}',
    },
  } as const;
}

function lookupTool() {
  return hostedMcpTool({
    serverLabel: 'lookup',
    serverUrl: 'https://example.test/mcp',
    requireApproval: 'always',
  });
}

describe('resumed Session write recovery', () => {
  beforeAll(() => {
    setTracingDisabled(true);
  });

  describe('first streamed approval pause', () => {
    const saved = [
      { role: 'user', content: 'Ship order 42' },
      { type: 'function_call', callId: 'approval-call' },
      { type: 'function_call_result', callId: 'approval-call' },
      { role: 'assistant' },
    ];

    it.each(['before', 'after'] as const)(
      'recovers the user message and call once after a rejection %s commit',
      async (failure) => {
        const { agent, execute, model } = createApprovalRun();
        const session = new TransactionAwareUncertainAppendSession();
        session.failNextAppend(failure);
        const stream = await run(agent, 'Ship order 42', {
          session,
          stream: true,
        });
        await expect(stream.completed).rejects.toThrow(/append/);
        expect(() => stream.state.toString()).toThrow('unconfirmed write');

        stream.state.approve(stream.interruptions[0]!);
        const gate = session.blockNextRead();
        const recovery = run(agent, stream.state, { session, stream: true });
        try {
          await gate.started;
          expect(execute).not.toHaveBeenCalled();
          await expect(run(agent, stream.state, { session })).rejects.toThrow(
            'concurrently',
          );
        } finally {
          gate.release();
        }
        const resumed = await recovery;
        await resumed.completed;
        expect(resumed.finalOutput).toBe('done');
        // Model input deduplication can hide a duplicate call in stored history.
        expect(await session.getItems()).toMatchObject(saved);
        expect(() => resumed.state.toString()).not.toThrow();

        model.enqueue([fakeModelMessage('It ships today.')]);
        const followUp = await run(agent, 'When will it ship?', {
          session,
          stream: true,
        });
        await followUp.completed;
        expect(model.calls[2].request.input).toMatchObject([
          ...saved,
          { role: 'user', content: 'When will it ship?' },
        ]);
        expect(execute).toHaveBeenCalledTimes(1);
      },
    );

    it('remembers filtered input after retrying preparation of the pause', async () => {
      const session = new TransactionAwareUncertainAppendSession();
      const { agent } = createApprovalRun();
      const model = new ScriptedModel([
        modelResponder(() => {
          session.failNextSessionIdRead();
          return { output: [functionToolCall()], usage: new Usage() };
        }),
        [fakeModelMessage('done')],
      ]);
      const editor = agent.clone({ model });
      const runner = new Runner({
        callModelInputFilter: ({ modelData }) => ({
          input: [
            { type: 'message', role: 'system', content: 'guidance' },
            ...modelData.input,
          ],
        }),
      });
      const options = { session, inputQueue: new RunInputQueue() };
      const stream = await runner.run(editor, 'Ship order 42', {
        ...options,
        stream: true,
      });
      await expect(stream.completed).rejects.toThrow(
        'session ID read rejected',
      );
      expect(await session.getItems()).toEqual([]);
      stream.state.approve(stream.interruptions[0]!);
      await runner.run(editor, stream.state, options);
      expect(await session.getItems()).toMatchObject([
        { role: 'system', content: 'guidance' },
        ...saved,
      ]);
    });

    it('stops before executing an approved tool after a partial append', async () => {
      const { agent, execute, model } = createApprovalRun();
      const session = new UncertainAppendSession();
      session.failNextAppend('partial');
      const stream = await run(agent, 'Ship order 42', {
        session,
        stream: true,
      });
      await expect(stream.completed).rejects.toThrow('partial commit');
      stream.state.approve(stream.interruptions[0]!);
      await expect(run(agent, stream.state, { session })).rejects.toThrow(
        'cannot be reconciled safely',
      );
      expect(execute).not.toHaveBeenCalled();
      expect(model.calls).toHaveLength(1);
      expect(await session.getItems()).toMatchObject([saved[0]]);
    });

    it('keeps an acknowledged pause serializable if compaction fails', async () => {
      const { agent } = createApprovalRun();
      const session = new UncertainAppendSession();
      session.failNextCompaction();
      const stream = await run(agent, 'Ship order 42', {
        session,
        stream: true,
      });
      await expect(stream.completed).rejects.toThrow('compaction rejected');
      const restored = await RunState.fromString(
        agent,
        stream.state.toString(),
      );
      restored.approve(restored.getInterruptions()[0]!);
      await run(agent, restored, { session });
      expect(await session.getItems()).toMatchObject(saved);
    });
  });

  describe('turn limit Session recovery', () => {
    const saved = [
      { role: 'user', content: 'Ship both orders' },
      { type: 'function_call', callId: 'first' },
      {
        type: 'function_call_result',
        callId: 'first',
        output: { text: 'shipped' },
      },
      { type: 'function_call', callId: 'second' },
      {
        type: 'function_call_result',
        callId: 'second',
        output: { text: 'shipped' },
      },
    ];

    function shippingRun() {
      const execute = vi.fn(async () => 'shipped');
      const model = new ScriptedModel([
        [functionCall('ship', { order: 1 }, { callId: 'first' })],
        [functionCall('ship', { order: 2 }, { callId: 'second' })],
        [fakeModelMessage('done')],
      ]);
      const agent = new Agent({
        name: 'Shipping',
        model,
        tools: [
          tool({
            name: 'ship',
            description: 'Ship an order.',
            parameters: z.object({ order: z.number() }),
            execute,
          }),
        ],
      });
      return { agent, model, execute };
    }

    async function reachLimit(mode: RunMode, session: Session) {
      const { agent, model, execute } = shippingRun();
      const error = await runOnce(mode, agent, 'Ship both orders', session, {
        maxTurns: 2,
      }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(MaxTurnsExceededError);
      const state = (error as MaxTurnsExceededError).state as RunState<
        unknown,
        typeof agent
      >;
      return { agent, state, execute, model };
    }

    it.each(['non_streamed', 'streamed'] as const)(
      'includes finished turns in a fresh follow-up (%s)',
      async (mode) => {
        const session = new MemorySession();
        const { agent, execute, model } = await reachLimit(mode, session);
        expect(await session.getItems()).toMatchObject(saved);
        await runOnce(mode, agent, 'Continue', session);
        expect(model.calls[2].request.input).toMatchObject([
          ...saved,
          { role: 'user', content: 'Continue' },
        ]);
        expect(execute).toHaveBeenCalledTimes(2);
      },
    );

    it.each(['non_streamed', 'streamed'] as const)(
      'saves completed work when a handler rethrows the original limit (%s)',
      async (mode) => {
        const session = new MemorySession();
        const { agent } = shippingRun();
        let original: unknown;
        const caught = await runOnce(mode, agent, 'Ship both orders', session, {
          maxTurns: 2,
          errorHandlers: {
            maxTurns: ({ error }) => {
              original = error;
              throw error;
            },
          },
        }).catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(MaxTurnsExceededError);
        expect(caught).toBe(original);
        expect(await session.getItems()).toMatchObject(saved);
      },
    );

    it.each(['non_streamed', 'streamed'] as const)(
      'resumes saved state without appending finished turns twice (%s)',
      async (mode) => {
        const session = new MemorySession();
        const { agent, state, execute, model } = await reachLimit(
          mode,
          session,
        );
        const restored = await RunState.fromString(agent, state.toString());
        await runOnce(mode, agent, restored, session, { maxTurns: 3 });
        expect(model.calls[2].request.input).toMatchObject(saved);
        expect(await session.getItems()).toMatchObject([
          ...saved,
          { role: 'assistant' },
        ]);
        expect(execute).toHaveBeenCalledTimes(2);
      },
    );

    it.each([
      ['non_streamed', 'before'],
      ['non_streamed', 'after'],
      ['streamed', 'after'],
    ] as const)(
      'reconciles a %s write rejected %s commit before resuming',
      async (mode, failure) => {
        const session = new UncertainAppendSession();
        session.failNextAppend(failure);
        const { agent, state, execute, model } = await reachLimit(
          mode,
          session,
        );
        expect(await session.getItems()).toMatchObject(
          failure === 'after' ? saved : [],
        );
        expect(() => state.toString()).toThrow('same Session');
        await runOnce(mode, agent, state, session, { maxTurns: 3 });
        expect(model.calls[2].request.input).toMatchObject(saved);
        expect(await session.getItems()).toMatchObject([
          ...saved,
          { role: 'assistant' },
        ]);
        expect(execute).toHaveBeenCalledTimes(2);
      },
    );

    it('keeps the live stream state exclusive until the limit write settles', async () => {
      const session = new UncertainAppendSession();
      let gate: ReturnType<typeof session.blockNextRead> | undefined;
      const { agent, model, execute } = shippingRun();
      execute.mockImplementationOnce(async () => {
        gate = session.blockNextRead();
        return 'shipped';
      });
      const stream = await run(agent, 'Ship both orders', {
        session,
        stream: true,
        maxTurns: 2,
      });
      const finished = expect(stream.completed).rejects.toBeInstanceOf(
        MaxTurnsExceededError,
      );
      await vi.waitFor(() => expect(gate).toBeDefined());
      try {
        await Promise.race([gate!.started, finished]);
        await expect(
          run(agent, stream.state, { session, maxTurns: 3 }),
        ).rejects.toThrow('concurrently');
      } finally {
        gate!.release();
      }
      await finished;
      await run(agent, stream.state, { session, maxTurns: 3 });
      expect(model.calls).toHaveLength(3);
      expect(await session.getItems()).toMatchObject([
        ...saved,
        { role: 'assistant' },
      ]);
    });

    it('refuses to replay a partial write before another model call', async () => {
      const session = new UncertainAppendSession();
      session.failNextAppend('partial');
      const { agent, state, model } = await reachLimit('non_streamed', session);
      await expect(run(agent, state, { session, maxTurns: 3 })).rejects.toThrow(
        'cannot be reconciled safely',
      );
      expect(model.calls).toHaveLength(2);
      expect(await session.getItems()).toMatchObject([saved[0]]);
    });
  });

  it.each(['non_streamed', 'streamed'] as const)(
    'keeps the published sibling visible on a failed partial decision (%s)',
    async (mode) => {
      const session = new UncertainAppendSession();
      const { agent, execute } = createApprovalRun();
      const model = new ScriptedModel([
        [functionToolCall('one'), functionToolCall('two')],
        [fakeModelMessage('done')],
      ]);
      const both = agent.clone({ model });
      const first = await runOnce(mode, both, 'go', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('before');
      await expect(runOnce(mode, both, first.state, session)).rejects.toThrow(
        /append/,
      );
      expect(first.interruptions.map((item) => item.rawItem)).toMatchObject([
        { callId: 'two' },
      ]);
      const restored = await RunState.fromString(both, first.state.toString());
      expect(
        restored.getInterruptions().map((item) => item.rawItem),
      ).toMatchObject([{ callId: 'two' }]);
      restored.approve(restored.getInterruptions()[0]!);
      expect((await runOnce(mode, both, restored, session)).finalOutput).toBe(
        'done',
      );
      expect(execute).toHaveBeenCalledTimes(2);
    },
  );

  it('reconciles a client tool search alongside an approval after a lost reply', async () => {
    const { agent, toolSearchExecute, searchCall } =
      createApprovalRunWithToolSearch();
    const session = new UncertainAppendSession();
    const model = new ScriptedModel([
      [functionToolCall('first')],
      modelResponder(() => {
        session.failNextAppend('after');
        return {
          output: [searchCall, functionToolCall('notify-1')],
          usage: new Usage(),
        };
      }),
    ]);
    const searchable = agent.clone({ model });
    const { state, interruptions } = await run(searchable, 'go', { session });
    state.reject(interruptions[0]!);
    const injected = user('search context');
    await expect(
      run(searchable, state, {
        session,
        callModelInputFilter: ({ modelData }) => ({
          ...modelData,
          input: [injected, ...modelData.input],
        }),
      }),
    ).rejects.toThrow(/append/);
    expect(state.getInterruptions()).toEqual([]);
    const writes = session.addCalls;
    const recovered = await run(searchable, state, { session });
    expect(recovered.interruptions.map((item) => item.rawItem)).toMatchObject([
      { callId: 'notify-1' },
    ]);
    expect(model.calls).toHaveLength(2);
    expect(toolSearchExecute).toHaveBeenCalledOnce();
    expect(session.addCalls).toBe(writes);
    expect(
      (await session.getItems()).filter(
        (item) => item.type === 'message' && item.role === 'user',
      ),
    ).toMatchObject([{}, injected]);
  });

  it.each([
    { nested: false, lostReply: false },
    { nested: false, lostReply: true },
    { nested: true, lostReply: false },
    { nested: true, lostReply: true },
  ])(
    'publishes one hosted approval after confirmation ($nested, $lostReply)',
    async ({ nested, lostReply }) => {
      const session = new UncertainAppendSession();
      const { agent } = createApprovalRun();
      const child = new Agent({
        name: 'Child',
        model: new ScriptedModel([[hostedApproval()]]),
        tools: [lookupTool()],
      });
      const model = new ScriptedModel([
        [functionToolCall('first')],
        [nested ? childCall() : hostedApproval(), chargeCall()],
      ]);
      const payment = agent.clone({
        model,
        tools: [
          ...agent.tools,
          lookupTool(),
          child.asTool({
            toolName: 'child',
            toolDescription: 'Run the child.',
          }),
          chargeTool(async () => {
            if (lostReply) session.failNextAppend('after');
            return 'receipt';
          }),
        ],
      });
      const first = await run<typeof payment, unknown>(payment, 'go', {
        session,
      });
      first.state.reject(first.interruptions[0]!);
      const requests: unknown[] = [];
      async function stream(state: typeof first.state) {
        const result = await run(payment, state, { session, stream: true });
        const consume = async () => {
          for await (const event of result) {
            if (
              event.type === 'run_item_stream_event' &&
              event.name === 'tool_approval_requested'
            )
              requests.push(event.item.rawItem);
          }
        };
        await Promise.all([consume(), result.completed]);
        return result;
      }
      if (lostReply) {
        await expect(stream(first.state)).rejects.toThrow(/append/);
        expect(requests).toEqual([]);
        expect(first.state.getInterruptions()).toEqual([]);
      }
      const state = lostReply
        ? await RunState.fromString(payment, first.state.toString())
        : first.state;
      const confirmed = await stream(state);
      expect(confirmed.interruptions.map((item) => item.rawItem)).toMatchObject(
        [{ id: 'request-1' }],
      );
      expect(requests).toMatchObject([{ id: 'request-1' }]);
      expect(model.calls).toHaveLength(2);
    },
  );

  it('recovers a mixed pause after a peer saves during the shell history read', async () => {
    const session = new UncertainAppendSession();
    const peerRead = session.blockNextRead();
    const peer = new Agent({
      name: 'Peer',
      model: new ScriptedModel([[fakeModelMessage('Peer answer')]]),
    });
    const publisher = run(peer, [user('peer')], { session });
    await peerRead.started;
    const { agent, execute } = createApprovalRun();
    const shell = new FakeShell();
    const charge = vi.fn(async () => 'receipt');
    const model = new ScriptedModel([
      [functionToolCall('first')],
      [
        chargeCall(),
        {
          type: 'shell_call',
          callId: 'pending',
          status: 'in_progress',
          action: { commands: ['pwd'] },
        },
      ],
      [fakeModelMessage('done')],
    ]);
    const payment = agent.clone({
      model,
      tools: [
        ...agent.tools,
        chargeTool(charge),
        shellTool({ shell, needsApproval: true }),
      ],
    });
    const first = await run(payment, 'go', { session });
    first.state.approve(first.interruptions[0]!);
    const read = session.getItems.bind(session);
    const history = vi
      .spyOn(session, 'getItems')
      .mockImplementation(async (limit) => {
        const snapshot = await read(limit);
        if (limit === Number.MAX_SAFE_INTEGER) {
          history.mockRestore();
          peerRead.release();
          await publisher;
          session.failNextAppend('before');
        }
        return snapshot;
      });
    await expect(run(payment, first.state, { session })).rejects.toThrow(
      'before commit',
    );
    expect(first.state.getInterruptions()).toEqual([]);
    // A retry must also cover the full shell read. A failed peer save
    // invalidates that read even if a later retry sees unchanged history.
    const pending = structuredClone(first.state._pendingSessionWrite);
    let failedPeer: Promise<unknown> | undefined;
    const retryRead = vi
      .spyOn(session, 'getItems')
      .mockImplementation(async (limit) => {
        const snapshot = await read(limit);
        if (limit === Number.MAX_SAFE_INTEGER) {
          retryRead.mockRestore();
          session.failNextAppend('before');
          const other = peer.clone({
            model: new ScriptedModel([[fakeModelMessage('Other answer')]]),
          });
          failedPeer = run(other, 'other', { session });
          await failedPeer.catch(() => {});
        }
        return snapshot;
      });
    await expect(run(payment, first.state, { session })).rejects.toThrow(
      'Session history changed',
    );
    await expect(failedPeer).rejects.toThrow('before commit');
    expect(first.state._pendingSessionWrite).toEqual(pending);
    const recovered = await run(payment, first.state, { session });
    expect(recovered.interruptions.map((item) => item.rawItem)).toMatchObject([
      { callId: 'pending' },
    ]);
    expect(shell.calls).toHaveLength(0);
    recovered.state.approve(recovered.interruptions[0]!);
    const done = await run(payment, recovered.state, { session });
    expect(done.finalOutput).toBe('done');
    expect(execute).toHaveBeenCalledOnce();
    expect(charge).toHaveBeenCalledOnce();
    expect(shell.calls).toHaveLength(1);
    const stored = await session.getItems();
    expect(stored).toContainEqual(user('peer'));
    expect(
      stored
        .filter((item) => 'callId' in item && item.callId === 'pending')
        .map((item) => item.type),
    ).toEqual(['shell_call', 'shell_call_output']);
  });

  it.each(['nested', 'turn limit', 'filtered input'] as const)(
    'restores a mixed pause across a %s continuation',
    async (scenario) => {
      const session = new UncertainAppendSession();
      const { agent } = createApprovalRun();
      const child = new Agent({
        name: 'Child',
        model: new ScriptedModel([
          [hostedApproval()],
          [fakeModelMessage('done')],
        ]),
        tools: [lookupTool()],
      });
      const model = new ScriptedModel([
        [scenario === 'nested' ? childCall() : functionToolCall('first')],
        [chargeCall(), functionToolCall('notify-1')],
      ]);
      const charge = vi.fn(async () => {
        session.failNextAppend('after');
        return 'receipt';
      });
      const payment = agent.clone({
        model,
        tools: [
          ...agent.tools,
          child.asTool({
            toolName: 'child',
            toolDescription: 'Run the child.',
          }),
          chargeTool(charge),
        ],
      });
      const first = await run<typeof payment, unknown>(payment, 'go', {
        session,
      });
      first.state.approve(first.interruptions[0]!);
      let state = first.state;
      if (scenario !== 'filtered input') {
        await expect(
          run(payment, state, { session, maxTurns: 1 }),
        ).rejects.toBeInstanceOf(MaxTurnsExceededError);
        state = await RunState.fromString(payment, state.toString());
      }
      const injected = user('additional context');
      const runner = new Runner({
        callModelInputFilter: ({ modelData }) =>
          scenario === 'filtered input'
            ? { ...modelData, input: [injected, ...modelData.input] }
            : modelData,
      });
      await expect(
        runner.run(payment, state, {
          session,
          maxTurns: 2,
          reasoningItemIdPolicy: 'omit',
        }),
      ).rejects.toThrow(/append acknowledgement lost/);
      expect(state.getInterruptions()).toEqual([]);
      const restored = await RunState.fromString(payment, state.toString());
      const writes = session.addCalls;
      const recovered = await run(payment, restored, { session, maxTurns: 2 });
      expect(recovered.interruptions.map((item) => item.rawItem)).toMatchObject(
        [{ callId: 'notify-1' }],
      );
      expect(session.addCalls).toBe(writes);
      expect(model.calls).toHaveLength(2);
      expect(charge).toHaveBeenCalledOnce();
      if (scenario === 'filtered input')
        expect(await session.getItems()).toContainEqual(injected);
    },
  );

  it.each(['cancellation', 'model error'] as const)(
    'keeps approval recovery after input admission and %s',
    async (failure) => {
      const controller = new AbortController();
      class AdmissionSession extends UncertainAppendSession {
        override async addItems(items: AgentInputItem[]) {
          if (
            failure === 'cancellation' &&
            items.some(
              (item) => item.type === 'message' && item.content === 'extra',
            )
          ) {
            controller.abort(new Error('cancel admission'));
          }
          await super.addItems(items);
        }
      }
      const session = new AdmissionSession();
      const { agent, execute } = createApprovalRun();
      const charge = vi.fn(async () => {
        session.failNextAppend('after');
        return 'receipt';
      });
      const model = new ScriptedModel([
        [functionToolCall('first')],
        ...(failure === 'model error'
          ? [
              modelResponder(() => {
                throw new Error('model offline');
              }),
            ]
          : []),
        [chargeCall(), functionToolCall('notify-1')],
        [fakeModelMessage('done')],
      ]);
      const payment = agent.clone({
        model,
        tools: [...agent.tools, chargeTool(charge)],
      });
      const first = await run<typeof payment, unknown>(payment, 'go', {
        session,
      });
      first.state.addInput('extra');
      first.state.approve(first.interruptions[0]!);
      await expect(
        run(payment, first.state, { session, signal: controller.signal }),
      ).rejects.toThrow(/cancel admission|model offline/);
      expect(first.state.pendingInput).toEqual([]);
      const saved = first.state.toString();
      const state = await RunState.fromString(payment, saved);
      const failed = await run(payment, state, { session, stream: true });
      await expect(failed.completed).rejects.toThrow(/acknowledgement lost/);
      expect(failed.interruptions).toEqual([]);
      const writes = session.addCalls;
      const calls = model.calls.length;
      const recovered = await run(payment, failed.state, { session });
      expect(recovered.interruptions.map((item) => item.rawItem)).toMatchObject(
        [{ callId: 'notify-1' }],
      );
      expect(session.addCalls).toBe(writes);
      expect(model.calls).toHaveLength(calls);
      recovered.state.approve(recovered.interruptions[0]!);
      expect(
        (await run(payment, recovered.state, { session })).finalOutput,
      ).toBe('done');
      expect(charge).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledTimes(2);
      const history = await session.getItems();
      expect(
        history.filter(
          (item) => item.type === 'message' && item.content === 'extra',
        ),
      ).toHaveLength(1);
      expect(
        history.filter(
          (item) =>
            item.type === 'function_call_result' && item.callId === 'charge-1',
        ),
      ).toHaveLength(1);
    },
  );

  it('rejects an aborted mixed turn after saving the completed sibling', async () => {
    const session = new UncertainAppendSession();
    const { agent } = createApprovalRun();
    const controller = new AbortController();
    const reason = new Error('cancel payment');
    const model = new ScriptedModel([
      [functionToolCall('first')],
      [functionToolCall('notify-1'), chargeCall()],
    ]);
    const payment = agent.clone({
      model,
      tools: [
        ...agent.tools,
        chargeTool(async () => {
          controller.abort(reason);
          return 'receipt';
        }),
      ],
    });
    const first = await run(payment, 'go', { session });
    first.state.reject(first.interruptions[0]!);
    await expect(
      run(payment, first.state, { session, signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(
      first.state.getInterruptions().map((item) => item.rawItem),
    ).toMatchObject([{ callId: 'notify-1' }]);
    expect(
      (await session.getItems()).filter(
        (item) =>
          item.type === 'function_call_result' && item.callId === 'charge-1',
      ),
    ).toHaveLength(1);
  });

  it.each([
    { mode: 'non_streamed', failure: 'before' },
    { mode: 'non_streamed', failure: 'after' },
    { mode: 'streamed', failure: 'before' },
    { mode: 'streamed', failure: 'after' },
  ] as const)(
    'publishes the original mixed-turn approval after recovery ($mode, $failure)',
    async ({ mode, failure }) => {
      const session = new UncertainAppendSession();
      const { agent, execute } = createApprovalRun();
      let gate: ReturnType<UncertainAppendSession['blockNextRead']> | undefined;
      const charge = vi.fn(async () => {
        if (mode === 'streamed') gate = session.blockNextRead();
        session.failNextAppend(failure);
        return 'receipt';
      });
      const hostedFirst = failure === 'after';
      const model = new ScriptedModel([
        [hostedFirst ? hostedApproval() : functionToolCall('first')],
        [chargeCall(), functionToolCall('notify-1')],
        [fakeModelMessage('done')],
      ]);
      const payment = agent.clone({
        model,
        tools: [
          ...agent.tools,
          ...(hostedFirst ? [lookupTool()] : []),
          chargeTool(charge),
        ],
      });
      const first = await runOnce(mode, payment, 'go', session);
      first.state.reject(first.interruptions[0]!);
      let state = first.state;
      if (hostedFirst && mode === 'streamed') {
        await expect(
          run(payment, state, { session, maxTurns: 1 }),
        ).rejects.toBeInstanceOf(MaxTurnsExceededError);
        state = await RunState.fromString(payment, state.toString());
      }
      // Capture the failure at enqueue time, before the live state can change again.
      const rollouts: ReturnType<typeof buildMemoryRolloutPayload>[] = [];
      const memory = vi
        .spyOn(SandboxRuntimeManager.prototype, 'enqueueMemoryGeneration')
        .mockImplementationOnce(async (current, args) => {
          rollouts.push(
            buildMemoryRolloutPayload(current, {
              rolloutId: 'failure',
              exception: args.exception,
            }),
          );
        });
      try {
        if (mode === 'streamed') {
          const failed = await run(payment, state, {
            session,
            stream: true,
            maxTurns: 3,
          });
          const events: string[] = [];
          const consume = async () => {
            for await (const event of failed) {
              if (event.type === 'run_item_stream_event')
                events.push(event.name);
            }
          };
          const finished = Promise.all([
            expect(failed.completed).rejects.toThrow(/append/),
            expect(consume()).rejects.toThrow(/append/),
          ]);
          await vi.waitFor(() => expect(gate).toBeDefined());
          await Promise.race([gate!.started, finished]);
          try {
            expect(failed.interruptions).toEqual([]);
            expect(
              failed.newItems.some(
                (item) => item.type === 'tool_approval_item',
              ),
            ).toBe(false);
            expect(events).not.toContain('tool_approval_requested');
          } finally {
            gate!.release();
          }
          await finished;
          expect(events).not.toContain('tool_approval_requested');
          expect(
            failed.newItems.some((item) => item.type === 'tool_approval_item'),
          ).toBe(false);
          expect(failed.interruptions).toEqual([]);
          state = failed.state;
        } else {
          await expect(run(payment, state, { session })).rejects.toThrow(
            /append/,
          );
        }
      } finally {
        memory.mockRestore();
      }
      expect(charge).toHaveBeenCalledOnce();
      expect(state.getInterruptions()).toEqual([]);
      expect(rollouts).toHaveLength(1);
      expect(rollouts[0]).not.toHaveProperty('interruptions');
      expect(rollouts[0].terminal_metadata).toMatchObject({
        terminal_state: 'failed',
        exception_type: null,
        exception_message: null,
      });
      expect(JSON.stringify(rollouts[0])).not.toContain(
        failure === 'before'
          ? 'append rejected before commit'
          : 'append acknowledgement lost after commit',
      );
      if (failure === 'after') {
        const saved = JSON.stringify(state);
        expect(JSON.parse(saved).$schemaVersion).toBe('1.29');
        const downgraded = { ...JSON.parse(saved), $schemaVersion: '1.28' };
        await expect(
          RunState.fromString(payment, JSON.stringify(downgraded)),
        ).rejects.toThrow(/1.29/);
        state = await RunState.fromString(payment, saved);
        expect(state.getInterruptions()).toEqual([]);
      }
      const writes = session.addCalls;
      await expect(
        run(payment, state, { session: new UncertainAppendSession('other') }),
      ).rejects.toThrow(/different session/);
      expect(state.getInterruptions()).toEqual([]);
      const recovered = await runOnce(mode, payment, state, session);
      expect(session.addCalls - writes).toBe(failure === 'before' ? 1 : 0);
      if (Symbol.asyncIterator in recovered) {
        const requests = [];
        for await (const event of recovered) {
          if (
            event.type === 'run_item_stream_event' &&
            event.name === 'tool_approval_requested'
          )
            requests.push(event.item.rawItem);
        }
        expect(requests).toMatchObject([{ callId: 'notify-1' }]);
      }
      expect(recovered.interruptions.map((item) => item.rawItem)).toMatchObject(
        [{ callId: 'notify-1' }],
      );
      expect(model.calls).toHaveLength(2);
      const typesFor = (items: AgentInputItem[], id: string) =>
        items.flatMap((item) =>
          'callId' in item && item.callId === id ? [item.type] : [],
        );
      const pair = ['function_call', 'function_call_result'];
      expect(typesFor(await session.getItems(), 'charge-1')).toEqual(pair);
      state.approve(recovered.interruptions[0]!);
      const final = await runOnce(mode, payment, state, session);
      expect(final.finalOutput).toBe('done');
      expect(charge).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      for (const id of ['charge-1', 'notify-1']) {
        expect(typesFor(await session.getItems(), id)).toEqual(pair);
        expect(
          typesFor(model.calls[2]!.request.input as AgentInputItem[], id),
        ).toEqual(pair);
      }
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'restores rejection-only checkpoints after a pause and a turn limit (%s)',
    async (mode) => {
      const session = new MemorySession();
      const model = new ScriptedModel([
        [functionToolCall('A'), functionToolCall('B')],
        [fakeModelMessage('done')],
      ]);
      const execute = vi.fn(() => 'unexpected');
      const agent = new Agent({
        name: 'Approval agent',
        model,
        tools: [
          tool({
            name: 'approval_tool',
            description: 'Requires a decision.',
            parameters: z.object({}),
            needsApproval: true,
            execute,
          }),
        ],
      });
      const first = await run<typeof agent, unknown>(agent, 'Use both tools', {
        session,
        maxTurns: 1,
      });
      first.state.reject(first.interruptions[0], { message: 'Denied A' });
      const paused = await runOnce(mode, agent, first.state, session);
      const state = await RunState.fromString(agent, paused.state.toString());
      expect(state.getInterruptions()).toMatchObject([
        { rawItem: { callId: 'B' } },
      ]);

      state.reject(state.getInterruptions()[0], { message: 'Denied B' });
      await expect(runOnce(mode, agent, state, session)).rejects.toBeInstanceOf(
        MaxTurnsExceededError,
      );
      const restored = await RunState.fromString(agent, state.toString());
      expect(model.calls).toHaveLength(1);
      const done = await run(agent, restored, { session, maxTurns: 2 });
      expect(done.finalOutput).toBe('done');
      expect(execute).not.toHaveBeenCalled();
      const input = model.calls[1].request.input;
      if (typeof input === 'string') {
        throw new Error('Expected the model request to include tool results');
      }
      for (const items of [await session.getItems(), input]) {
        expect(
          items.filter((item) => item.type === 'function_call_result'),
        ).toMatchObject([
          { callId: 'A', output: { text: 'Denied A' } },
          { callId: 'B', output: { text: 'Denied B' } },
        ]);
      }
    },
  );

  it.each(
    (['non_streamed', 'streamed'] as const).flatMap((failingMode) =>
      (['non_streamed', 'streamed'] as const).flatMap((retryMode) =>
        (['before', 'after'] as const).flatMap((failure) =>
          [false, true].map((roundTrip) => ({
            failingMode,
            retryMode,
            failure,
            roundTrip,
          })),
        ),
      ),
    ),
  )(
    'recovers a resumed handoff: $failingMode/$retryMode, $failure commit, roundTrip=$roundTrip',
    async ({ failingMode, retryMode, failure, roundTrip }) => {
      const fixture = createApprovalHandoffRun();
      const { agent, target, targetModel, sourceModel, execute, onHandoff } =
        fixture;
      const session = new UncertainAppendSession();
      const paused = await runOnce(
        failingMode,
        agent,
        'Approve then transfer.',
        session,
      );
      expect(paused.interruptions).toHaveLength(1);
      expect(onHandoff).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(targetModel.calls).toHaveLength(0);
      // Restore the interruption as well as the failed append to cover both durable boundaries.
      const state = roundTrip
        ? await RunState.fromString(agent, paused.state.toString())
        : paused.state;
      state.approve(state.getInterruptions()[0]!);
      session.failNextAppend(failure);
      const appendError =
        failure === 'before' ? /before commit/ : /acknowledgement lost/;
      if (failingMode === 'streamed') {
        const failed = await run(agent, state, { session, stream: true });
        await expect(failed.completed).rejects.toThrow(appendError);
        expect(failed.lastAgent).toBe(target);
      } else {
        await expect(
          runOnce(failingMode, agent, state, session),
        ).rejects.toThrow(appendError);
      }
      expect(state.currentAgent).toBe(target);
      expect(state._currentStep).toEqual({ type: 'next_step_run_again' });
      expect(state._noActiveAgentRun).toBe(true);
      expect(state._currentTurnInProgress).toBe(false);
      expect(state._pendingSessionWrite?.phase).toBe('append_ready');
      expect(targetModel.calls).toHaveLength(0);
      expect(fixture.targetStart).not.toHaveBeenCalled();
      expect(
        state._toolInputGuardrailResults.map((r) => r.output.outputInfo),
      ).toEqual(['input-checked']);
      expect(
        state._toolOutputGuardrailResults.map((r) => r.output.outputInfo),
      ).toEqual(['output-checked']);

      const retryState = roundTrip
        ? await RunState.fromString(agent, state.toString())
        : state;
      const completed = await runOnce(retryMode, agent, retryState, session);
      expect(completed.finalOutput).toBe('target done');
      expect(completed.lastAgent).toBe(target);
      expect(completed.state._currentTurn).toBe(2);
      expect(completed.state._pendingSessionWrite).toBeUndefined();
      for (const effect of [
        execute,
        onHandoff,
        fixture.inputFilter,
        fixture.inputGuardrail,
        fixture.outputGuardrail,
        fixture.toolStart,
        fixture.toolEnd,
        fixture.targetStart,
      ]) {
        expect(effect).toHaveBeenCalledTimes(1);
      }
      expect(sourceModel.calls).toHaveLength(1);
      expect(targetModel.calls).toHaveLength(1);
      expect(
        completed.toolInputGuardrailResults.map((r) => r.output.outputInfo),
      ).toEqual(['input-checked']);
      expect(
        completed.toolOutputGuardrailResults.map((r) => r.output.outputInfo),
      ).toEqual(['output-checked']);
      for (const items of [await session.getItems(), completed.history]) {
        for (const callId of ['approval-0', 'handoff']) {
          expect(
            items
              .filter((item) => 'callId' in item && item.callId === callId)
              .map((item) => item.type),
          ).toEqual(['function_call', 'function_call_result']);
        }
      }
    },
  );

  it.each([
    ['non_streamed', 'before', false],
    ['streamed', 'after', false],
    ['streamed', 'after', true],
  ] as const)(
    'checks a rebuilt handoff after a %s append failure (%s commit, distinct route=%s)',
    async (mode, failure, distinct) => {
      const filter = vi.fn(removeAllTools);
      function graph(reverse: boolean) {
        const { agent, target, execute } = createApprovalHandoffRun();
        const selectedModel = new ScriptedModel([
          [fakeModelMessage('selected')],
        ]);
        const otherModel = new ScriptedModel([[fakeModelMessage('other')]]);
        const selected = new Agent({ name: 'Support', model: selectedModel });
        const other = new Agent({ name: 'Support', model: otherModel });
        const choose = vi.fn(() => selected);
        agent.handoffs = [
          handoff(target, {
            inputFilter: failure === 'after' ? filter : undefined,
          }).clone({
            onInvokeHandoff: choose,
            targetAgents: reverse ? [other, selected] : [selected, other],
          }),
        ];
        if (distinct) agent.handoffs.push(selected);
        return { agent, execute, choose, selected, selectedModel, otherModel };
      }

      const session = new UncertainAppendSession();
      const live = graph(false);
      const paused = await runOnce(mode, live.agent, 'Transfer', session);
      paused.state.approve(paused.interruptions[0]!);
      session.failNextAppend(failure);
      await expect(
        runOnce(mode, live.agent, paused.state, session),
      ).rejects.toThrow(
        failure === 'before' ? /before commit/ : /acknowledgement lost/,
      );
      expect(paused.state.currentAgent).toBe(live.selected);
      expect(live.selectedModel.calls).toHaveLength(0);

      const fresh = graph(true);
      const restored = RunState.fromString(
        fresh.agent,
        paused.state.toString(),
      );
      if (distinct) {
        const result = await runOnce(
          mode,
          fresh.agent,
          await restored,
          session,
        );
        expect(result.lastAgent).toBe(fresh.selected);
        expect(result.finalOutput).toBe('selected');
        expect(fresh.selectedModel.calls).toHaveLength(1);
        expect(
          (await session.getItems()).filter(
            (item) =>
              item.type === 'function_call_result' && item.callId === 'handoff',
          ),
        ).toHaveLength(1);
      } else {
        await expect(restored).rejects.toThrow(/ambiguous handoff destination/);
        expect(fresh.selectedModel.calls).toHaveLength(0);
      }
      expect(fresh.otherModel.calls).toHaveLength(0);
      expect(live.execute).toHaveBeenCalledOnce();
      expect(live.choose).toHaveBeenCalledOnce();
      expect(fresh.execute).not.toHaveBeenCalled();
      expect(fresh.choose).not.toHaveBeenCalled();
      expect(filter).toHaveBeenCalledTimes(failure === 'after' ? 1 : 0);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'waits for every approval before a %s handoff, including rejection',
    async (mode) => {
      const { agent, execute, onHandoff, target } = createApprovalHandoffRun({
        calls: 2,
      });
      const session = new UncertainAppendSession();
      const paused = await runOnce(
        mode,
        agent,
        'Approve then transfer.',
        session,
      );
      expect(paused.interruptions).toHaveLength(2);
      paused.state.approve(paused.interruptions[0]!);
      const partiallyApproved = await runOnce(
        mode,
        agent,
        paused.state,
        session,
      );
      expect(partiallyApproved.interruptions).toHaveLength(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(onHandoff).not.toHaveBeenCalled();
      const restored = await RunState.fromString(
        agent,
        partiallyApproved.state.toString(),
      );
      restored.reject(restored.getInterruptions()[0]!);
      session.failNextAppend('before');
      await expect(runOnce(mode, agent, restored, session)).rejects.toThrow(
        /before commit/,
      );
      expect(restored._pendingSessionWrite?.phase).toBe('append_ready');
      const retry = await RunState.fromString(agent, restored.toString());
      const completed = await runOnce(mode, agent, retry, session);
      expect(completed.finalOutput).toBe('target done');
      expect(completed.lastAgent).toBe(target);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(onHandoff).toHaveBeenCalledTimes(1);
      expect(
        completed.history.filter(
          (item) =>
            item.type === 'function_call_result' &&
            item.callId === 'approval-1',
        ),
      ).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'preserves %s handoff precedence over terminal tool behavior without pending approvals',
    async (mode) => {
      const { agent, target, execute, onHandoff } = createApprovalHandoffRun({
        needsApproval: false,
        toolUseBehavior: 'stop_on_first_tool',
      });
      const completed = await runOnce(
        mode,
        agent,
        'Transfer.',
        new UncertainAppendSession(),
      );
      expect(completed.finalOutput).toBe('target done');
      expect(completed.lastAgent).toBe(target);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(onHandoff).toHaveBeenCalledTimes(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'resumes a %s handoff after input compaction fails without repeating the transfer',
    async (mode) => {
      const { agent, target, execute, onHandoff } = createApprovalHandoffRun();
      const session = new UncertainAppendSession();
      const paused = await runOnce(
        mode,
        agent,
        'Approve then transfer.',
        session,
      );
      paused.state.approve(paused.interruptions[0]!);
      session.failNextCompaction();
      await expect(runOnce(mode, agent, paused.state, session)).rejects.toThrow(
        'input compaction rejected',
      );
      expect(paused.state._pendingSessionWrite?.phase).toBe(
        'compaction_pending',
      );
      const restored = await RunState.fromString(
        agent,
        paused.state.toString(),
      );
      const completed = await runOnce(mode, agent, restored, session);
      expect(completed.lastAgent).toBe(target);
      expect(completed.finalOutput).toBe('target done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(onHandoff).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { mode: 'non_streamed', resume: 'uninterrupted' },
    { mode: 'non_streamed', resume: 'live' },
    { mode: 'streamed', resume: 'restored' },
    { mode: 'non_streamed', resume: 'before' },
    { mode: 'streamed', resume: 'after' },
    { mode: 'non_streamed', resume: 'replay' },
  ] as const)(
    'filters the whole handoff turn after a sibling finishes ($resume)',
    async ({ mode, resume }) => {
      const session = new UncertainAppendSession();
      const targetModel = new ScriptedModel([
        [fakeModelMessage('target done')],
      ]);
      const target = new Agent({ name: 'Delegate', model: targetModel });
      const inputFilter = vi.fn((data: HandoffInputData) => ({
        ...data,
        newItems: data.newItems.filter(
          (item) => item.type === 'message_output_item',
        ),
      }));
      const onHandoff = vi.fn();
      const transfer = handoff(target, { inputFilter, onHandoff });
      const lookup = vi.fn(async () => 'quote');
      const confirm = vi.fn(async () => 'confirmed');
      const source = new Agent({
        name: 'Source',
        handoffs: [transfer],
        tools: [
          tool({
            name: 'lookup',
            description: 'Fetch a quote.',
            parameters: z.object({}),
            execute: lookup,
          }),
          tool({
            name: 'approval_tool',
            description: 'Confirm the quote.',
            parameters: z.object({}),
            needsApproval: resume !== 'uninterrupted',
            execute: confirm,
          }),
        ],
        model: new ScriptedModel([
          [{ ...functionToolCall('earlier'), name: 'lookup' }],
          [
            // A repeated call is suppressed from generated history, so restore cannot relink the entire response.
            ...(resume === 'replay'
              ? [{ ...functionToolCall('earlier'), name: 'lookup' }]
              : []),
            fakeModelMessage('forward me'),
            { ...functionToolCall('current'), name: 'lookup' },
            functionToolCall('confirm'),
            { ...functionToolCall('transfer'), name: transfer.toolName },
          ],
        ]),
      });
      let result = await runOnce(mode, source, 'start', session);
      if (resume !== 'uninterrupted') {
        expect(inputFilter).not.toHaveBeenCalled();
        const state =
          resume === 'live'
            ? result.state
            : await RunState.fromString(source, result.state.toString());
        state.approve(state.getInterruptions()[0]!);
        if (resume === 'before' || resume === 'after') {
          session.failNextAppend(resume);
          await expect(runOnce(mode, source, state, session)).rejects.toThrow();
          expect(targetModel.calls).toHaveLength(0);
          result = await runOnce(
            mode,
            source,
            await RunState.fromString(source, state.toString()),
            session,
          );
        } else {
          result = await runOnce(mode, source, state, session);
        }
      }
      expect(result.finalOutput).toBe('target done');
      expect(inputFilter).toHaveBeenCalledTimes(1);
      const { preHandoffItems, newItems } = inputFilter.mock.calls[0]![0];
      const label = (item: AgentInputItem) =>
        'callId' in item ? item.callId : item.type;
      expect(preHandoffItems.map((item) => label(item.rawItem))).toEqual([
        'earlier',
        'earlier',
      ]);
      expect(newItems.map((item) => label(item.rawItem))).toEqual([
        'message',
        'current',
        'confirm',
        'transfer',
        'current',
        'confirm',
        'transfer',
      ]);
      const input = targetModel.calls[0]!.request.input as AgentInputItem[];
      expect(input.map(label)).toEqual([
        'message',
        'earlier',
        'earlier',
        'message',
      ]);
      expect(input.at(-1)).toMatchObject({ content: [{ text: 'forward me' }] });
      expect(result.history.map(label)).toEqual([
        ...input.map(label),
        'message',
      ]);
      const stored = await session.getItems();
      for (const id of ['earlier', 'current', 'confirm', 'transfer']) {
        expect(
          stored.filter((item) => label(item) === id).map((item) => item.type),
        ).toEqual(
          id === 'earlier' || resume !== 'uninterrupted'
            ? ['function_call', 'function_call_result']
            : [],
        );
      }
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(onHandoff).toHaveBeenCalledTimes(1);
    },
  );

  it('emits one target update on a streamed approved handoff without a Session', async () => {
    const { agent, target, execute, onHandoff, targetStart } =
      createApprovalHandoffRun({
        toolUseBehavior: 'stop_on_first_tool',
      });
    const handoffInputFilter = vi.fn((input: HandoffInputData) => input);
    const runner = new Runner({ handoffInputFilter });
    agent.handoffs = [handoff(target, { onHandoff })];
    const paused = await runner.run(agent, 'Approve then transfer.', {
      stream: true,
    });
    await paused.completed;
    expect(paused.interruptions).toHaveLength(1);
    paused.state.approve(paused.interruptions[0]!);
    const completed = await runner.run(agent, paused.state, { stream: true });
    const updates = [];
    const items = [];
    for await (const event of completed.toStream()) {
      if (event.type === 'run_item_stream_event') items.push(event.name);
      if (event.type === 'agent_updated_stream_event') {
        updates.push(event.agent);
      }
    }
    await completed.completed;
    expect(
      handoffInputFilter.mock.calls[0]![0].newItems.map((item) => item.type),
    ).toEqual([
      'tool_call_item',
      'handoff_call_item',
      'tool_call_output_item',
      'handoff_output_item',
    ]);
    expect(updates).toEqual([target]);
    expect(items).toEqual([
      'tool_output',
      'handoff_occurred',
      'message_output_created',
    ]);
    expect(completed.finalOutput).toBe('target done');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(onHandoff).toHaveBeenCalledTimes(1);
    expect(targetStart).toHaveBeenCalledTimes(1);
  });

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'recovers a %s handoff after rejecting every tool',
    async (mode) => {
      const { agent, target, execute, onHandoff, targetModel } =
        createApprovalHandoffRun();
      const session = new UncertainAppendSession();
      const paused = await runOnce(
        mode,
        agent,
        'Reject then transfer.',
        session,
      );
      paused.state.reject(paused.interruptions[0]!);
      session.failNextAppend('after');
      await expect(runOnce(mode, agent, paused.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      expect(paused.state._pendingSessionWrite?.phase).toBe('append_ready');
      expect(targetModel.calls).toHaveLength(0);
      const restored = await RunState.fromString(
        agent,
        paused.state.toString(),
      );
      const completed = await runOnce(mode, agent, restored, session);
      expect(completed.lastAgent).toBe(target);
      expect(completed.finalOutput).toBe('target done');
      expect(execute).not.toHaveBeenCalled();
      expect(onHandoff).toHaveBeenCalledTimes(1);
    },
  );

  it('settles recovered handoff feedback before requesting the next turn after rejecting a sibling tool', async () => {
    const { agent, transfer, sourceModel, onHandoff } =
      createApprovalHandoffRun();
    onHandoff.mockRejectedValue(new Error('busy'));
    transfer.errorFunction = () => 'Please answer directly.';
    sourceModel.enqueue([fakeModelMessage('source done')]);
    const session = new UncertainAppendSession();
    const paused = await run(agent, 'Route request.', { session });
    paused.state.reject(paused.interruptions[0]!);
    session.failNextAppend('after');
    await expect(run(agent, paused.state, { session })).rejects.toThrow(
      /acknowledgement lost/,
    );
    expect(sourceModel.calls).toHaveLength(1);
    const restored = await RunState.fromString(agent, paused.state.toString());
    const completed = await run(agent, restored, { session });
    expect(completed.lastAgent).toBe(agent);
    expect(completed.finalOutput).toBe('source done');
    expect(onHandoff).toHaveBeenCalledTimes(1);
  });

  it.each([
    { mode: 'non_streamed' as const, failure: 'before' as const },
    { mode: 'streamed' as const, failure: 'after' as const },
    { mode: 'non_streamed' as const, failure: 'compaction' as const },
  ])(
    'settles source pairs before restoring filtered handoff input: $mode/$failure',
    async ({ mode, failure }) => {
      const fixture = createApprovalHandoffRun({ inputFilter: removeAllTools });
      const { agent, target, targetModel, execute, onHandoff, inputFilter } =
        fixture;
      const session = new UncertainAppendSession();
      const paused = await runOnce(
        mode,
        agent,
        'Approve then transfer.',
        session,
      );
      paused.state.approve(paused.interruptions[0]!);
      if (failure === 'compaction') session.failNextCompaction();
      else session.failNextAppend(failure);
      await expect(
        runOnce(mode, agent, paused.state, session),
      ).rejects.toThrow();
      expect(targetModel.calls).toHaveLength(0);
      expect(
        paused.state._pendingSessionWrite?.handoffInput?.generatedItems,
      ).toEqual([]);
      const restored = await RunState.fromString(
        agent,
        paused.state.toString(),
      );
      const completed = await runOnce(mode, agent, restored, session);
      expect(completed.lastAgent).toBe(target);
      expect(completed.finalOutput).toBe('target done');
      expect(completed.history.map((item) => item.type)).toEqual([
        'message',
        'message',
      ]);
      expect(completed.newItems.map((item) => item.type)).toEqual([
        'message_output_item',
      ]);
      expect(targetModel.calls[0]?.request.input).toEqual([
        { type: 'message', role: 'user', content: 'Approve then transfer.' },
      ]);
      for (const effect of [
        execute,
        onHandoff,
        inputFilter,
        fixture.inputGuardrail,
        fixture.outputGuardrail,
      ])
        expect(effect).toHaveBeenCalledTimes(1);
      const stored = await session.getItems();
      for (const callId of ['approval-0', 'handoff']) {
        expect(
          stored
            .filter((item) => 'callId' in item && item.callId === callId)
            .map((item) => item.type),
        ).toEqual(['function_call', 'function_call_result']);
      }
    },
  );

  it('freezes source append items before a mutating handoff filter and rejects unknown snapshot agents', async () => {
    const fixture = createApprovalHandoffRun({
      inputFilter: (data) => {
        const output = data.newItems.find(
          (item) => item.type === 'tool_call_output_item',
        );
        if (output?.rawItem.type === 'function_call_result')
          output.rawItem.output = 'filtered-output';
        return data;
      },
    });
    const { agent } = fixture;
    const session = new UncertainAppendSession();
    const paused = await runOnce(
      'non_streamed',
      agent,
      'Approve then transfer.',
      session,
    );
    paused.state.approve(paused.interruptions[0]!);
    session.failNextAppend('before');
    await expect(
      runOnce('non_streamed', agent, paused.state, session),
    ).rejects.toThrow(/before commit/);
    const serialized = paused.state.toJSON() as any;
    const filteredItem =
      serialized.pendingSessionWrite.handoffInput.generatedItems.find(
        (item: { type: string }) => item.type === 'tool_call_output_item',
      );
    const validAgent = filteredItem.agent;
    filteredItem.agent = {
      name: 'Unknown snapshot agent',
      identity: 'not-configured',
    };
    await expect(
      RunState.fromString(agent, JSON.stringify(serialized)),
    ).rejects.toThrow();
    filteredItem.agent = validAgent;
    const restored = await RunState.fromString(
      agent,
      JSON.stringify(serialized),
    );
    const completed = await runOnce('non_streamed', agent, restored, session);
    expect(
      (await session.getItems()).find(
        (item) =>
          item.type === 'function_call_result' && item.callId === 'approval-0',
      ),
    ).toMatchObject({ output: { type: 'text', text: 'approved-result' } });
    expect(
      completed.history.find(
        (item) =>
          item.type === 'function_call_result' && item.callId === 'approval-0',
      ),
    ).toMatchObject({ output: 'filtered-output' });
    expect(fixture.execute).toHaveBeenCalledTimes(1);
    expect(fixture.inputFilter).toHaveBeenCalledTimes(1);
  });

  it('emits the target update before a streamed append fails, without replaying it on retry', async () => {
    const { agent, target, onHandoff } = createApprovalHandoffRun();
    const session = new UncertainAppendSession();
    const paused = await runOnce(
      'streamed',
      agent,
      'Approve then transfer.',
      session,
    );
    paused.state.approve(paused.interruptions[0]!);
    session.failNextAppend('before');
    const failed = await run(agent, paused.state, { session, stream: true });
    const updates: Agent[] = [];
    const consume = async () => {
      for await (const event of failed.toStream())
        if (event.type === 'agent_updated_stream_event')
          updates.push(event.agent);
    };
    await expect(consume()).rejects.toThrow(/before commit/);
    await expect(failed.completed).rejects.toThrow(/before commit/);
    expect(updates).toEqual([target]);
    const restored = await RunState.fromString(agent, failed.state.toString());
    const completed = await run(agent, restored, { session, stream: true });
    for await (const event of completed.toStream())
      if (event.type === 'agent_updated_stream_event')
        updates.push(event.agent);
    await completed.completed;
    expect(updates).toEqual([target]);
    expect(completed.lastAgent).toBe(target);
    expect(onHandoff).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['function', '1.20'],
    ['function', '1.19'],
    ['declarative', '1.20'],
    ['declarative', '1.19'],
  ] as const)(
    'does not infer pending compaction from an ordinary %s terminal schema %s state',
    async (behaviorKind, schemaVersion) => {
      const execute = vi.fn(async () => 'ordinary-result');
      const ordinaryTool = tool({
        name: 'approval_tool',
        description: 'Returns an ordinary terminal result.',
        parameters: z.object({}),
        execute,
      });
      const customBehavior = vi.fn<ToolToFinalOutputFunction>(async () => ({
        isFinalOutput: true,
        isInterrupted: undefined,
        finalOutput: 'ordinary-result',
      }));
      const model = new ScriptedModel([
        modelResponder(() => ({
          output: [functionToolCall('ordinary-call')],
          usage: new Usage(),
        })),
      ]);
      const agent = new Agent({
        name: 'Ordinary terminal Session agent',
        model,
        tools: [ordinaryTool],
        toolUseBehavior:
          behaviorKind === 'function' ? customBehavior : 'stop_on_first_tool',
      });
      const session = new UncertainAppendSession();
      const completed = await runOnce(
        'non_streamed',
        agent,
        'Use approval_tool',
        session,
      );
      expect(completed.finalOutput).toBe('ordinary-result');
      const compactionsAfterCompletion = session.compactionArgs.length;

      const serialized = completed.state.toJSON() as any;
      expect(
        serialized.currentTurnSessionWriteCompactedItemCount,
      ).toBeUndefined();
      if (schemaVersion === '1.19') {
        serialized.$schemaVersion = schemaVersion;
        delete serialized.currentResponseGeneratedItemOwnership;
        delete serialized.currentTurnSessionWriteCompactedItemCount;
        delete serialized.pendingSessionWrite;
      }
      const restored = await RunState.fromString(
        agent,
        JSON.stringify(serialized),
      );
      const resumed = await runOnce('non_streamed', agent, restored, session);

      expect(resumed.finalOutput).toBe('ordinary-result');
      expect(session.compactionArgs).toHaveLength(compactionsAfterCompletion);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(customBehavior).toHaveBeenCalledTimes(
        behaviorKind === 'function' ? 1 : 0,
      );
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'recovers a transaction-aware Session ordinary $mode checkpoint after serialization',
    async (mode) => {
      const { agent, execute, model } = createApprovalRun();
      const session = new TransactionAwareUncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      const serialized = first.state.toJSON() as any;
      expect(serialized.pendingSessionWrite).toBeDefined();
      expect(serialized.currentTurnExecutedWithSessionBinding).toBe(true);
      expect(serialized.pendingSessionWrite.appendItems).toBeUndefined();

      const restored = await RunState.fromString(
        agent,
        JSON.stringify(serialized),
      );
      const completed = await runOnce(mode, agent, restored, session);

      expect(completed.finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
      expect(session.historyTransactionCalls).toBe(0);
      expect(restored._currentTurnSessionHistoryTransactionSessionId).toBe(
        undefined,
      );
      expect(restored._currentTurnSessionHistoryTransactionInputItems).toBe(
        undefined,
      );
      expect(
        (await session.getItems()).map((item) =>
          item.type === 'message' ? `${item.type}:${item.role}` : item.type,
        ),
      ).toEqual([
        'message:user',
        'function_call',
        'function_call_result',
        'message:assistant',
      ]);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'reconstructs a serialized transaction-aware passing-guardrail $mode checkpoint',
    async (mode) => {
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        'stop_on_first_tool',
      );
      agent.outputGuardrails.push({
        name: 'passing recovery guardrail',
        execute: async () => ({
          outputInfo: undefined,
          tripwireTriggered: false,
        }),
      });
      const session = new TransactionAwareUncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      const serialized = first.state.toJSON() as any;
      expect(serialized.currentTurnExecutedWithSessionBinding).toBe(true);
      expect(serialized.currentTurnSessionInputItems).toBeUndefined();
      expect(serialized.pendingSessionWrite).not.toHaveProperty('appendItems');
      expect(serialized.pendingSessionWrite).not.toHaveProperty(
        'appendInputItemCount',
      );

      const restored = await RunState.fromString(
        agent,
        JSON.stringify(serialized),
      );
      const completed = await runOnce(mode, agent, restored, session);

      expect(completed.finalOutput).toBe('approved-result');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(session.historyTransactionCalls).toBe(0);
      expect(
        (await session.getItems()).map((item) =>
          item.type === 'message' ? `${item.type}:${item.role}` : item.type,
        ),
      ).toEqual(['message:user', 'function_call', 'function_call_result']);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'retains a transaction-aware Session ordinary $mode checkpoint when post-tool preflight fails',
    async (mode) => {
      const session = new TransactionAwareUncertainAppendSession();
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => {
          session.failNextSessionIdRead();
          return 'approved-result';
        }),
      );
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /session ID read rejected/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe('prepared');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(session.historyTransactionCalls).toBe(0);

      const restored = await RunState.fromString(agent, first.state.toString());
      const completed = await runOnce(mode, agent, restored, session);

      expect(completed.finalOutput).toBe('done');
      expect(restored._pendingSessionWrite).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
      expect(session.historyTransactionCalls).toBe(0);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'retains a $mode checkpoint when the Session policy hook fails after tool execution',
    async (mode) => {
      const session = new TransactionAwareUncertainAppendSession();
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => {
          session.failPolicyReadAfter(1);
          return 'approved-result';
        }),
      );
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /policy read rejected/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe('prepared');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(session.historyTransactionCalls).toBe(0);

      const restored = await RunState.fromString(agent, first.state.toString());
      const completed = await runOnce(mode, agent, restored, session);

      expect(completed.finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
      expect(session.historyTransactionCalls).toBe(0);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'keeps $mode reconciliation fail closed while the Session policy hook keeps failing',
    async (mode) => {
      const session = new TransactionAwareUncertainAppendSession();
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => {
          session.failAllPolicyReads();
          return 'approved-result';
        }),
      );
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /policy read rejected/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe('prepared');
      const sessionCallsBeforeRetry = {
        add: session.addCalls,
        compaction: session.compactionArgs.length,
        id: session.sessionIdCalls,
        items: session.itemsCalls,
      };

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /policy read rejected/,
      );

      expect(first.state._pendingSessionWrite?.phase).toBe('prepared');
      expect(session.addCalls).toBe(sessionCallsBeforeRetry.add);
      expect(session.compactionArgs).toHaveLength(
        sessionCallsBeforeRetry.compaction,
      );
      expect(session.sessionIdCalls).toBe(sessionCallsBeforeRetry.id);
      expect(session.itemsCalls).toBe(sessionCallsBeforeRetry.items);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(session.historyTransactionCalls).toBe(0);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'rejects a changed $mode Session policy before reconciling the append',
    async (mode) => {
      const session = new TransactionAwareUncertainAppendSession();
      session.setPreserveReasoningItemIds(true);
      const { agent, execute, model } = createApprovalRun();
      const first = await runOnce(mode, agent, 'Use approval_tool', session, {
        reasoningItemIdPolicy: 'omit',
      });
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('before');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /before commit/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe('append_ready');
      session.setPreserveReasoningItemIds(false);
      const sessionCallsBeforeRetry = {
        add: session.addCalls,
        compaction: session.compactionArgs.length,
        id: session.sessionIdCalls,
        items: session.itemsCalls,
      };

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /policy changed while a resumed write was pending/,
      );

      expect(first.state._pendingSessionWrite?.phase).toBe('append_ready');
      expect(session.addCalls).toBe(sessionCallsBeforeRetry.add);
      expect(session.compactionArgs).toHaveLength(
        sessionCallsBeforeRetry.compaction,
      );
      expect(session.sessionIdCalls).toBe(sessionCallsBeforeRetry.id);
      expect(session.itemsCalls).toBe(sessionCallsBeforeRetry.items);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(session.historyTransactionCalls).toBe(0);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'fails before approved tool execution when $mode Session ID preparation fails',
    async (mode) => {
      const { agent, execute, model } = createApprovalRun();
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextSessionIdRead();

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /read rejected/,
      );
      expect(execute).not.toHaveBeenCalled();
      expect(model.calls).toHaveLength(1);
      expect(first.state._pendingSessionWrite).toBeUndefined();

      const completed = await runOnce(mode, agent, first.state, session);
      expect(completed.finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'recovers a serialized $mode prepared phase after comparison fails',
    async (mode) => {
      const { agent, execute, model } = createApprovalRun();
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.rejectComparisonWithToolResult = true;

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /tool result comparison rejected/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe('prepared');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);

      const restored = await RunState.fromString(agent, first.state.toString());
      session.rejectComparisonWithToolResult = false;
      const completed = await runOnce(mode, agent, restored, session);

      expect(completed.finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
      expect(restored._pendingSessionWrite).toBeUndefined();
    },
  );

  it.each<{
    mode: RunMode;
    failure: 'session_id' | 'history';
  }>([
    { mode: 'non_streamed', failure: 'session_id' },
    { mode: 'streamed', failure: 'history' },
  ])(
    'retains a prepared $mode checkpoint when the post-tool Session $failure read fails',
    async ({ mode, failure }) => {
      const { agent, execute, model } = createApprovalRun();
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      if (failure === 'session_id') {
        session.failSessionIdReadAfter(2);
      } else {
        session.failNextItemsRead();
      }

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /read rejected/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe('prepared');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);

      const completed = await runOnce(mode, agent, first.state, session);
      expect(completed.finalOutput).toBe('done');
      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
    },
  );

  it.each<{
    mode: RunMode;
    failure: 'before' | 'after';
    serialize: boolean;
  }>([
    { mode: 'non_streamed', failure: 'before', serialize: false },
    { mode: 'non_streamed', failure: 'after', serialize: true },
    { mode: 'streamed', failure: 'before', serialize: true },
    { mode: 'streamed', failure: 'after', serialize: false },
  ])(
    'settles a $failure-commit $mode append before another model call',
    async ({ mode, failure, serialize }) => {
      const { agent, execute, model } = createApprovalRun();
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      expect(first.interruptions).toHaveLength(1);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend(failure);

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /append/,
      );
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(first.state._pendingSessionWrite).toBeDefined();

      const resumedState = serialize
        ? await RunState.fromString(agent, first.state.toString())
        : first.state;
      const completed = await runOnce(mode, agent, resumedState, session);

      expect(completed.finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
      expect(resumedState._pendingSessionWrite).toBeUndefined();
      expect(session.compactionArgs.at(-1)).toMatchObject({
        compactionMode: 'input',
      });
      const toolItems = (await session.getItems()).filter(
        (item) =>
          item.type === 'function_call' || item.type === 'function_call_result',
      );
      expect(toolItems.map((item) => item.type)).toEqual([
        'function_call',
        'function_call_result',
      ]);
    },
  );

  it.each([
    ['non_streamed', 'before', 'during read'],
    ['streamed', 'after', 'during read'],
    ['non_streamed', 'before', 'already writing'],
  ] as const)(
    'rejects stale %s recovery after a %s-commit failure with a peer %s',
    async (mode, failure, timing) => {
      const { agent, execute, model } = createApprovalRun();
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend(failure);
      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /append/,
      );
      const pending = structuredClone(first.state._pendingSessionWrite);
      expect(pending?.phase).toBe('append_ready');
      const before = await session.getItems();
      const peer = new Agent({
        name: 'Peer',
        model: new ScriptedModel([[fakeModelMessage('Peer answer')]]),
      });
      const publish = () => new Runner().run(peer, [user('peer')], { session });
      const rejectRetry = async () => {
        await expect(
          runOnce(mode, agent, first.state, session),
        ).rejects.toThrow('Session history changed');
        expect(first.state._pendingSessionWrite).toEqual(pending);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(model.calls).toHaveLength(1);
      };
      if (timing === 'during read') {
        const read = session.getItems.bind(session);
        vi.spyOn(session, 'getItems').mockImplementationOnce(async (limit) => {
          const snapshot = await read(limit);
          await publish();
          return snapshot;
        });
        await rejectRetry();
      } else {
        const add = session.addItems.bind(session);
        vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
          await rejectRetry();
          expect(await session.getItems()).toEqual(before);
          await add(items);
        });
        await publish();
      }
      const stored = await session.getItems();
      expect(stored).toEqual([
        ...before,
        user('peer'),
        expect.objectContaining({ role: 'assistant' }),
      ]);
      await rejectRetry();
      expect(await session.getItems()).toEqual(stored);
    },
  );

  it.each<{ mode: RunMode; serialize: boolean }>([
    { mode: 'non_streamed', serialize: true },
    { mode: 'streamed', serialize: false },
  ])(
    'recovers a committed terminal-tool $mode append before completing',
    async ({ mode, serialize }) => {
      const execute = vi.fn(async () => 'approved-result');
      const { agent, model } = createApprovalRun(execute, 'stop_on_first_tool');
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      expect(first.state._pendingSessionWrite).toBeDefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      const compactionsBeforeRecovery = session.compactionArgs.length;

      const resumedState = serialize
        ? await RunState.fromString(agent, first.state.toString())
        : first.state;
      const completed = await runOnce(mode, agent, resumedState, session);

      expect(completed.finalOutput).toBe('approved-result');
      expect(resumedState._pendingSessionWrite).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(session.compactionArgs).toHaveLength(
        compactionsBeforeRecovery + 1,
      );
      expect(session.compactionArgs.at(-1)).toMatchObject({
        compactionMode: 'input',
      });
      const toolItems = (await session.getItems()).filter(
        (item) =>
          item.type === 'function_call' || item.type === 'function_call_result',
      );
      expect(toolItems.map((item) => item.type)).toEqual([
        'function_call',
        'function_call_result',
      ]);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'recovers a serialized stopAtToolNames terminal $mode append',
    async (mode) => {
      const execute = vi.fn(async () => 'approved-result');
      const { agent, model } = createApprovalRun(execute, {
        stopAtToolNames: ['approval_tool'],
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      const restored = await RunState.fromString(agent, first.state.toString());
      const completed = await runOnce(mode, agent, restored, session);

      expect(completed.finalOutput).toBe('approved-result');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(restored._pendingSessionWrite).toBeUndefined();
    },
  );

  it.each<{ mode: RunMode; serialize: boolean }>([
    { mode: 'non_streamed', serialize: false },
    { mode: 'streamed', serialize: true },
  ])(
    'recovers a passing-output-guardrail terminal $mode append with serialize=$serialize',
    async ({ mode, serialize }) => {
      const execute = vi.fn(async () => 'approved-result');
      const { agent, model } = createApprovalRun(execute, 'stop_on_first_tool');
      const outputGuardrail = vi.fn(async () => ({
        outputInfo: undefined,
        tripwireTriggered: false,
      }));
      agent.outputGuardrails.push({
        name: 'passing terminal guardrail',
        execute: outputGuardrail,
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      expect(first.state._pendingSessionWrite).toBeDefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(outputGuardrail).toHaveBeenCalledTimes(1);
      const compactionsBeforeRecovery = session.compactionArgs.length;

      const resumedState = serialize
        ? await RunState.fromString(agent, first.state.toString())
        : first.state;
      const completed = await runOnce(mode, agent, resumedState, session);

      expect(completed.finalOutput).toBe('approved-result');
      expect(resumedState._pendingSessionWrite).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(outputGuardrail).toHaveBeenCalledTimes(2);
      expect(session.compactionArgs).toHaveLength(
        compactionsBeforeRecovery + 1,
      );
      const toolItems = (await session.getItems()).filter(
        (item) =>
          item.type === 'function_call' || item.type === 'function_call_result',
      );
      expect(toolItems.map((item) => item.type)).toEqual([
        'function_call',
        'function_call_result',
      ]);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'recovers the first result from a serialized sequential-approval terminal $mode append',
    async (mode) => {
      const firstExecute = vi.fn(async () => 'first-result');
      const secondExecute = vi.fn(async () => 'second-result');
      const firstTool = tool({
        name: 'first_approval_tool',
        description: 'Requires the first approval.',
        parameters: z.object({}),
        needsApproval: true,
        execute: firstExecute,
      });
      const secondTool = tool({
        name: 'second_approval_tool',
        description: 'Requires the second approval.',
        parameters: z.object({}),
        needsApproval: true,
        execute: secondExecute,
      });
      const model = new ScriptedModel([
        modelResponder(() => ({
          output: [
            {
              ...functionToolCall('first-approval-call'),
              name: 'first_approval_tool',
            },
            {
              ...functionToolCall('second-approval-call'),
              name: 'second_approval_tool',
            },
          ],
          usage: new Usage(),
        })),
      ]);
      const agent = new Agent({
        name: 'Multi-approval recovery agent',
        model,
        tools: [firstTool, secondTool],
        toolUseBehavior: 'stop_on_first_tool',
        outputGuardrails:
          mode === 'non_streamed'
            ? []
            : [
                {
                  name: 'passing terminal guardrail',
                  execute: async () => ({
                    outputInfo: undefined,
                    tripwireTriggered: false,
                  }),
                },
              ],
      });
      const session = new UncertainAppendSession();

      const first = await runOnce(mode, agent, 'Use both tools', session);
      first.state.approve(first.interruptions[0]!);
      const partial = await runOnce(mode, agent, first.state, session);
      if (mode === 'non_streamed') {
        expect(await session.getItems()).toContainEqual(
          expect.objectContaining({
            type: 'function_call_result',
            callId: 'first-approval-call',
          }),
        );
      }
      partial.state.approve(partial.interruptions[0]!);
      session.failNextAppend('after');

      await expect(
        runOnce(mode, agent, partial.state, session),
      ).rejects.toThrow(/acknowledgement lost/);
      expect(
        partial.state._pendingSessionWrite?.terminalToolFinalization,
      ).toMatchObject({
        behavior: 'stop_on_first_tool',
        selectedCallId: 'first-approval-call',
        finalOutput: 'first-result',
      });
      const assertChangedSelectionRejected = async (snapshot: string) => {
        const altered = JSON.parse(snapshot);
        const producer = altered.pendingSessionWrite.terminalToolFinalization;
        const item =
          altered.generatedItems[producer.selectedGeneratedItemIndex];
        item.output = 'changed';
        if (mode === 'non_streamed') item.rawItem.output.text = 'changed';
        producer.finalOutput = 'changed';
        altered.currentStep.output = 'changed';
        const changed = await RunState.fromString(
          agent,
          JSON.stringify(altered),
        );
        const history = await session.getItems();
        await expect(runOnce(mode, agent, changed, session)).rejects.toThrow(
          /verified against the saved Session result/,
        );
        expect(await session.getItems()).toEqual(history);
      };
      let restored = await RunState.fromString<unknown, typeof agent>(
        agent,
        partial.state.toString(),
      );
      await assertChangedSelectionRejected(partial.state.toString());
      if (mode === 'non_streamed') {
        session.failNextCompaction();
        await expect(runOnce(mode, agent, restored, session)).rejects.toThrow(
          /input compaction rejected/,
        );
        expect(restored._pendingSessionWrite?.phase).toBe('compaction_pending');
        await assertChangedSelectionRejected(restored.toString());
        restored = await RunState.fromString(agent, restored.toString());
        session.failNextCompactionAfterReplacement();
        await expect(runOnce(mode, agent, restored, session)).rejects.toThrow(
          /compaction acknowledgement lost/,
        );
        const reparsed = await RunState.fromString(agent, restored.toString());
        await expect(runOnce(mode, agent, reparsed, session)).rejects.toThrow(
          /verified against the saved Session result/,
        );
      }
      const completed = await runOnce(mode, agent, restored, session);

      expect(completed.finalOutput).toBe('first-result');
      expect(firstExecute).toHaveBeenCalledTimes(1);
      expect(secondExecute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      if (mode === 'non_streamed') {
        expect(await session.getItems()).toEqual([
          {
            type: 'compaction',
            encrypted_content: 'replacement-acknowledgement-lost',
          },
        ]);
      } else {
        expect(
          (await session.getItems()).flatMap((item) =>
            item.type === 'function_call_result' ? [item.callId] : [],
          ),
        ).toEqual(['first-approval-call', 'second-approval-call']);
      }
      expect(restored._pendingSessionWrite).toBeUndefined();
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'rejects a reordered serialized stop-on-first selection from a multi-approval $mode append',
    async (mode) => {
      const firstTool = tool({
        name: 'first_approval_tool',
        description: 'Requires the first approval.',
        parameters: z.object({}),
        needsApproval: true,
        execute: async () => 'first-result',
      });
      const secondTool = tool({
        name: 'second_approval_tool',
        description: 'Requires the second approval.',
        parameters: z.object({}),
        needsApproval: true,
        execute: async () => 'second-result',
      });
      const model = new ScriptedModel([
        modelResponder(() => ({
          output: [
            {
              ...functionToolCall('first-approval-call'),
              name: 'first_approval_tool',
            },
            {
              ...functionToolCall('second-approval-call'),
              name: 'second_approval_tool',
            },
          ],
          usage: new Usage(),
        })),
      ]);
      const agent = new Agent({
        name: 'Ordered multi-approval recovery agent',
        model,
        tools: [firstTool, secondTool],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use both tools', session);
      first.state.approve(first.interruptions[0]!);
      first.state.approve(first.interruptions[1]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      expect(
        first.state._pendingSessionWrite?.terminalToolFinalization,
      ).toMatchObject({
        behavior: 'stop_on_first_tool',
        selectedCallId: 'first-approval-call',
        finalOutput: 'first-result',
      });
      await expect(
        RunState.fromString(agent, first.state.toString()),
      ).resolves.toBeInstanceOf(RunState);

      const forged = JSON.parse(first.state.toString());
      const secondGeneratedItemIndex = first.state._generatedItems.findIndex(
        (item) =>
          item.rawItem.type === 'function_call_result' &&
          item.rawItem.callId === 'second-approval-call',
      );
      expect(secondGeneratedItemIndex).toBeGreaterThanOrEqual(0);
      forged.pendingSessionWrite.terminalToolFinalization.selectedCallId =
        'second-approval-call';
      forged.pendingSessionWrite.terminalToolFinalization.selectedGeneratedItemIndex =
        secondGeneratedItemIndex;
      forged.pendingSessionWrite.terminalToolFinalization.finalOutput =
        'second-result';
      forged.currentStep.output = 'second-result';

      await expect(
        RunState.fromString(agent, JSON.stringify(forged)),
      ).rejects.toThrow(/pending Session write is invalid/);

      const swapped = structuredClone(forged);
      [swapped.generatedItems[0], swapped.generatedItems[1]] = [
        swapped.generatedItems[1],
        swapped.generatedItems[0],
      ];
      for (const owner of swapped.completedToolInvocationEvidence) {
        for (const record of Object.values(owner.invocations) as {
          items: { generatedItemIndex?: number }[];
        }[]) {
          const reference = record.items[0];
          if (
            reference.generatedItemIndex === 0 ||
            reference.generatedItemIndex === 1
          )
            reference.generatedItemIndex = 1 - reference.generatedItemIndex;
        }
      }
      await expect(
        RunState.fromString(agent, JSON.stringify(swapped)),
      ).rejects.toThrow(/pending Session write is invalid/);

      forged.lastProcessedResponse.functions.shift();
      await expect(
        RunState.fromString(agent, JSON.stringify(forged)),
      ).rejects.toThrow(/pending Session write is invalid/);

      const duplicateOutput = JSON.parse(first.state.toString());
      const firstGeneratedItemIndex = duplicateOutput.generatedItems.findIndex(
        (item: { rawItem?: { type?: string; callId?: string } }) =>
          item.rawItem?.type === 'function_call_result' &&
          item.rawItem.callId === 'first-approval-call',
      );
      expect(firstGeneratedItemIndex).toBeGreaterThanOrEqual(0);
      const canonicalOutput = duplicateOutput.generatedItems[
        firstGeneratedItemIndex
      ] as {
        rawItem: { output: unknown };
        output: unknown;
      };
      duplicateOutput.generatedItems.push(
        JSON.parse(JSON.stringify(canonicalOutput)),
      );
      canonicalOutput.rawItem.output = 'forged-first-result';
      canonicalOutput.output = 'forged-first-result';
      duplicateOutput.pendingSessionWrite.persistedItemCount =
        duplicateOutput.generatedItems.length;
      duplicateOutput.pendingSessionWrite.terminalToolFinalization.selectedGeneratedItemIndex =
        firstGeneratedItemIndex;
      duplicateOutput.pendingSessionWrite.terminalToolFinalization.finalOutput =
        'forged-first-result';
      duplicateOutput.currentStep.output = 'forged-first-result';

      await expect(
        RunState.fromString(agent, JSON.stringify(duplicateOutput)),
      ).rejects.toThrow(/pending Session write is invalid/);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each(['together', 'sequential', 'callback'] as const)(
    'preserves function results when rejecting a computer action (%s)',
    async (mode) => {
      const approved = vi.fn(async () => 'B');
      const immediate = vi.fn(async () => 'A');
      const seen: unknown[] = [];
      const { agent } = createApprovalRun(
        approved,
        mode === 'callback'
          ? async (_ctx, results) => {
              for (const result of results)
                if (result.type === 'function_output') seen.push(result.output);
              return {
                isFinalOutput: true,
                isInterrupted: undefined,
                finalOutput: String(seen[0]),
              };
            }
          : 'stop_on_first_tool',
      );
      agent.tools.push(
        tool({
          name: 'first',
          description: 'Returns A.',
          parameters: z.object({}),
          execute: immediate,
        }),
        computerTool({ computer: new FakeComputer(), needsApproval: true }),
      );
      const model = new ScriptedModel([
        [
          { ...functionToolCall('first-call'), name: 'first' },
          functionToolCall(),
          {
            type: 'computer_call',
            callId: 'computer',
            status: 'completed',
            actions: [{ type: 'screenshot' }],
          },
        ],
      ]);
      agent.model = model;
      const session = new UncertainAppendSession();
      const first = await run(agent, 'run all', { session });
      expect(first.interruptions).toHaveLength(2);
      first.state.reject(
        first.interruptions.find(
          (item) => item.rawItem.type === 'computer_call',
        )!,
      );
      const pending =
        mode === 'together'
          ? first
          : await run(agent, first.state, { session });
      if (mode !== 'together') expect(pending.interruptions).toHaveLength(1);
      pending.state.approve(
        pending.interruptions.find(
          (item) => item.rawItem.type === 'function_call',
        )!,
      );
      const result = await run(agent, pending.state, { session });
      expect(result.finalOutput).toBe('A');
      if (mode === 'callback') expect(seen).toEqual(['A', 'B']);
      expect(immediate).toHaveBeenCalledTimes(1);
      expect(approved).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it('preserves a flattened namespace call across restored append and compaction retries', async () => {
    const execute = vi.fn(async () => 'CRM result');
    const gated = vi.fn(async () => 'approved');
    const { agent } = createApprovalRun(gated, 'stop_on_first_tool');
    agent.tools.push(
      ...toolNamespace({
        name: 'crm',
        description: 'CRM tools.',
        tools: [
          tool({
            name: 'lookup',
            description: 'Looks up a record.',
            parameters: z.object({}),
            execute,
          }),
        ],
      }),
    );
    const model = new ScriptedModel([
      [
        { ...functionToolCall('lookup'), name: 'crm.lookup' },
        functionToolCall(),
      ],
    ]);
    agent.model = model;
    const session = new UncertainAppendSession();
    const first = await run(agent, 'run both', { session });
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    await expect(run(agent, first.state, { session })).rejects.toThrow(
      /acknowledgement lost/,
    );
    const writes = session.addCalls;
    const append = await RunState.fromString(agent, first.state.toString());
    session.failNextCompaction();
    await expect(run(agent, append, { session })).rejects.toThrow(
      /input compaction rejected/,
    );
    const compaction = await RunState.fromString(agent, append.toString());
    expect((await run(agent, compaction, { session })).finalOutput).toBe(
      'CRM result',
    );
    expect(session.addCalls).toBe(writes);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(gated).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('recovers a terminal append when a missing function produced an earlier error', async () => {
    const execute = vi.fn(async () => 'approved-result');
    const { agent } = createApprovalRun(execute, 'stop_on_first_tool');
    const model = new ScriptedModel([
      [{ ...functionToolCall('unknown'), name: 'missing' }, functionToolCall()],
    ]);
    agent.model = model;
    const session = new UncertainAppendSession();
    const first = await run(agent, 'run both', {
      session,
      toolNotFoundBehavior: 'return_error_to_model',
    });
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    await expect(run(agent, first.state, { session })).rejects.toThrow(
      /acknowledgement lost/,
    );
    const restored = await RunState.fromString(agent, first.state.toString());
    expect((await run(agent, restored, { session })).finalOutput).toBe(
      'approved-result',
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('rejects incomplete or reordered serialized custom-callback result provenance', async () => {
    const firstTool = tool({
      name: 'first_callback_tool',
      description: 'Returns the first callback input.',
      parameters: z.object({}),
      needsApproval: true,
      execute: async () => 'first-result',
    });
    const secondTool = tool({
      name: 'second_callback_tool',
      description: 'Returns the second callback input.',
      parameters: z.object({}),
      needsApproval: true,
      execute: async () => 'second-result',
    });
    const customBehavior = vi.fn<ToolToFinalOutputFunction>(
      async (_context, results) => ({
        isFinalOutput: true,
        isInterrupted: undefined,
        finalOutput: results
          .map((result) =>
            result.type === 'function_output' ? String(result.output) : '',
          )
          .join(','),
      }),
    );
    const model = new ScriptedModel([
      modelResponder(() => ({
        output: [
          {
            ...functionToolCall('first-callback-call'),
            name: 'first_callback_tool',
          },
          {
            ...functionToolCall('second-callback-call'),
            name: 'second_callback_tool',
          },
        ],
        usage: new Usage(),
      })),
    ]);
    const agent = new Agent({
      name: 'Multi-result callback recovery agent',
      model,
      tools: [firstTool, secondTool],
      toolUseBehavior: customBehavior,
    });
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use both callback tools',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    first.state.approve(first.interruptions[1]!);
    session.failNextAppend('after');

    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/acknowledgement lost/);
    expect(
      first.state._pendingSessionWrite?.terminalToolFinalization,
    ).toMatchObject({
      behavior: 'function',
      finalOutput: 'first-result,second-result',
    });
    const serialized = JSON.parse(first.state.toString());
    await expect(
      RunState.fromString(agent, JSON.stringify(serialized)),
    ).rejects.toThrow(/pending Session write is invalid/);
    expect(customBehavior).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'recovers a mixed-result $mode callback with both ordered outputs',
    async (mode) => {
      const immediateExecute = vi.fn(async () => 'immediate-result');
      const approvedExecute = vi.fn(async () => 'approved-result');
      const immediateTool = tool({
        name: 'immediate_tool',
        description: 'Completes before the sibling approval.',
        parameters: z.object({}),
        execute: immediateExecute,
      });
      const approvalTool = tool({
        name: 'approval_tool',
        description: 'Completes after approval.',
        parameters: z.object({}),
        needsApproval: true,
        execute: approvedExecute,
      });
      const customBehavior = vi.fn<ToolToFinalOutputFunction>(
        async (_context, results) => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: `callback:${results
            .map((result) =>
              result.type === 'function_output' ? String(result.output) : '',
            )
            .join(',')}`,
        }),
      );
      const model = new ScriptedModel([
        modelResponder(() => ({
          output: [
            {
              ...functionToolCall('immediate-call'),
              name: 'immediate_tool',
            },
            {
              ...functionToolCall('approved-call'),
              name: 'approval_tool',
            },
          ],
          usage: new Usage(),
        })),
      ]);
      const agent = new Agent({
        name: 'Mixed-result callback recovery agent',
        model,
        tools: [immediateTool, approvalTool],
        toolUseBehavior: customBehavior,
        outputGuardrails: [
          {
            name: 'passing mixed-result guardrail',
            execute: async () => ({
              outputInfo: undefined,
              tripwireTriggered: false,
            }),
          },
        ],
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use both tools', session);

      expect(first.interruptions).toHaveLength(1);
      expect(immediateExecute).toHaveBeenCalledTimes(1);
      expect(approvedExecute).not.toHaveBeenCalled();
      expect(customBehavior).not.toHaveBeenCalled();
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      const finalization =
        first.state._pendingSessionWrite?.terminalToolFinalization;
      expect(finalization).toMatchObject({
        behavior: 'function',
        finalOutput: 'callback:immediate-result,approved-result',
      });
      await expect(
        RunState.fromString(agent, first.state.toString()),
      ).rejects.toThrow(/pending Session write is invalid/);
      const recovered = await runOnce(mode, agent, first.state, session);
      expect(recovered.finalOutput).toBe(
        'callback:immediate-result,approved-result',
      );
      expect(immediateExecute).toHaveBeenCalledTimes(1);
      expect(approvedExecute).toHaveBeenCalledTimes(1);
      expect(customBehavior).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it('recovers serialized custom terminal behavior without replaying its callback', async () => {
    const customBehavior = vi.fn<ToolToFinalOutputFunction>(
      async (_context, results) => {
        const firstResult = results[0];
        return {
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: `custom:${String(
            firstResult?.type === 'function_output' ? firstResult.output : '',
          )}`,
        };
      },
    );
    const { agent, execute, model } = createApprovalRun(
      vi.fn(async () => 'approved-result'),
      customBehavior,
    );
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');

    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/acknowledgement lost/);
    expect(first.state._pendingSessionWrite).toBeDefined();
    expect(customBehavior).toHaveBeenCalledTimes(1);

    await expect(
      RunState.fromString(agent, first.state.toString()),
    ).rejects.toThrow(/pending Session write is invalid/);
    expect(customBehavior).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('rejects serialized terminal-write authority when stopAtToolNames no longer selects the completed tool', async () => {
    const { agent, execute, model } = createApprovalRun(
      vi.fn(async () => 'approved-result'),
      { stopAtToolNames: ['approval_tool'] },
    );
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/acknowledgement lost/);

    agent.toolUseBehavior = { stopAtToolNames: ['different_tool'] };
    await expect(
      RunState.fromString(agent, first.state.toString()),
    ).rejects.toThrow(/pending Session write is invalid/);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('rejects serialized terminal-write authority when the trusted agent no longer stops on tool output', async () => {
    const { agent, execute, model } = createApprovalRun(
      vi.fn(async () => 'approved-result'),
      'stop_on_first_tool',
    );
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/acknowledgement lost/);

    agent.toolUseBehavior = 'run_llm_again';
    await expect(
      RunState.fromString(agent, first.state.toString()),
    ).rejects.toThrow(/pending Session write is invalid/);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('rejects a live stopAtToolNames checkpoint after changing to run_llm_again before Session access', async () => {
    const { agent, execute, model } = createApprovalRun(
      vi.fn(async () => 'approved-result'),
      { stopAtToolNames: ['approval_tool'] },
    );
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/acknowledgement lost/);
    const sessionCallsBeforeRetry = {
      add: session.addCalls,
      compaction: session.compactionArgs.length,
      id: session.sessionIdCalls,
      items: session.itemsCalls,
    };

    agent.toolUseBehavior = 'run_llm_again';
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/pending Session write is invalid/);

    expect(session.addCalls).toBe(sessionCallsBeforeRetry.add);
    expect(session.compactionArgs).toHaveLength(
      sessionCallsBeforeRetry.compaction,
    );
    expect(session.sessionIdCalls).toBe(sessionCallsBeforeRetry.id);
    expect(session.itemsCalls).toBe(sessionCallsBeforeRetry.items);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('rejects a live streamed stopAtToolNames checkpoint after changing to a nonmatching list before Session access', async () => {
    const { agent, execute, model } = createApprovalRun(
      vi.fn(async () => 'approved-result'),
      { stopAtToolNames: ['approval_tool'] },
    );
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    await expect(
      runOnce('streamed', agent, first.state, session),
    ).rejects.toThrow(/acknowledgement lost/);
    const sessionCallsBeforeRetry = {
      add: session.addCalls,
      compaction: session.compactionArgs.length,
      id: session.sessionIdCalls,
      items: session.itemsCalls,
    };

    agent.toolUseBehavior = { stopAtToolNames: ['different_tool'] };
    await expect(
      runOnce('streamed', agent, first.state, session),
    ).rejects.toThrow(/pending Session write is invalid/);

    expect(session.addCalls).toBe(sessionCallsBeforeRetry.add);
    expect(session.compactionArgs).toHaveLength(
      sessionCallsBeforeRetry.compaction,
    );
    expect(session.sessionIdCalls).toBe(sessionCallsBeforeRetry.id);
    expect(session.itemsCalls).toBe(sessionCallsBeforeRetry.items);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('rejects a live custom terminal checkpoint after changing its callback before Session access', async () => {
    const originalBehavior = vi.fn<ToolToFinalOutputFunction>(
      async (_context, results) => ({
        isFinalOutput: true,
        isInterrupted: undefined,
        finalOutput: `custom:${String(
          results[0]?.type === 'function_output' ? results[0].output : '',
        )}`,
      }),
    );
    const replacementBehavior = vi.fn<ToolToFinalOutputFunction>(async () => ({
      isFinalOutput: true,
      isInterrupted: undefined,
      finalOutput: 'replacement',
    }));
    const { agent, execute, model } = createApprovalRun(
      vi.fn(async () => 'approved-result'),
      originalBehavior,
    );
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/acknowledgement lost/);
    const sessionCallsBeforeRetry = {
      add: session.addCalls,
      compaction: session.compactionArgs.length,
      id: session.sessionIdCalls,
      items: session.itemsCalls,
    };

    agent.toolUseBehavior = replacementBehavior;
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/pending Session write is invalid/);

    expect(originalBehavior).toHaveBeenCalledTimes(1);
    expect(replacementBehavior).not.toHaveBeenCalled();
    expect(session.addCalls).toBe(sessionCallsBeforeRetry.add);
    expect(session.compactionArgs).toHaveLength(
      sessionCallsBeforeRetry.compaction,
    );
    expect(session.sessionIdCalls).toBe(sessionCallsBeforeRetry.id);
    expect(session.itemsCalls).toBe(sessionCallsBeforeRetry.items);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('recovers a live streamed custom terminal checkpoint with the exact callback', async () => {
    const customBehavior = vi.fn<ToolToFinalOutputFunction>(
      async (_context, results) => ({
        isFinalOutput: true,
        isInterrupted: undefined,
        finalOutput: `custom:${String(
          results[0]?.type === 'function_output' ? results[0].output : '',
        )}`,
      }),
    );
    const { agent, execute, model } = createApprovalRun(
      vi.fn(async () => 'approved-result'),
      customBehavior,
    );
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    await expect(
      runOnce('streamed', agent, first.state, session),
    ).rejects.toThrow(/acknowledgement lost/);
    const compactionsBeforeRecovery = session.compactionArgs.length;

    const completed = await runOnce('streamed', agent, first.state, session);

    expect(completed.finalOutput).toBe('custom:approved-result');
    expect(first.state._pendingSessionWrite).toBeUndefined();
    expect(customBehavior).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
    expect(session.compactionArgs).toHaveLength(compactionsBeforeRecovery + 1);
  });

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'retains the producing custom callback when a $mode output guardrail is suspended',
    async (mode) => {
      let markGuardrailStarted!: () => void;
      let releaseGuardrail!: () => void;
      const guardrailStarted = new Promise<void>((resolve) => {
        markGuardrailStarted = resolve;
      });
      const guardrailGate = new Promise<void>((resolve) => {
        releaseGuardrail = resolve;
      });
      const originalBehavior = vi.fn<ToolToFinalOutputFunction>(
        async (_context, results) => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: `custom:${String(
            results[0]?.type === 'function_output' ? results[0].output : '',
          )}`,
        }),
      );
      const replacementBehavior = vi.fn<ToolToFinalOutputFunction>(
        async () => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: 'replacement',
        }),
      );
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        originalBehavior,
      );
      agent.outputGuardrails.push({
        name: 'suspended terminal guardrail',
        execute: async () => {
          markGuardrailStarted();
          await guardrailGate;
          return { outputInfo: undefined, tripwireTriggered: false };
        },
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      const appendCallsBeforeResume = session.addCalls;

      const resumed = runOnce(mode, agent, first.state, session);
      const rejectedResume = expect(resumed).rejects.toThrow(
        /pending Session write is invalid/,
      );
      await guardrailStarted;
      agent.toolUseBehavior = replacementBehavior;
      releaseGuardrail();
      await rejectedResume;

      expect(first.state._pendingSessionWrite).toBeDefined();
      expect(session.addCalls).toBe(appendCallsBeforeResume);
      expect(originalBehavior).toHaveBeenCalledTimes(1);
      expect(replacementBehavior).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      const sessionCallsBeforeRetry = {
        add: session.addCalls,
        compaction: session.compactionArgs.length,
        id: session.sessionIdCalls,
        items: session.itemsCalls,
      };

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /pending Session write is invalid/,
      );

      expect(session.addCalls).toBe(sessionCallsBeforeRetry.add);
      expect(session.compactionArgs).toHaveLength(
        sessionCallsBeforeRetry.compaction,
      );
      expect(session.sessionIdCalls).toBe(sessionCallsBeforeRetry.id);
      expect(session.itemsCalls).toBe(sessionCallsBeforeRetry.items);
      expect(originalBehavior).toHaveBeenCalledTimes(1);
      expect(replacementBehavior).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<{
    mode: RunMode;
    replacement: ToolUseBehavior;
  }>([
    { mode: 'non_streamed', replacement: 'stop_on_first_tool' },
    {
      mode: 'streamed',
      replacement: { stopAtToolNames: ['approval_tool'] },
    },
  ])(
    'does not reclassify a function-produced $mode terminal output through declarative behavior',
    async ({ mode, replacement }) => {
      let markGuardrailStarted!: () => void;
      let releaseGuardrail!: () => void;
      const guardrailStarted = new Promise<void>((resolve) => {
        markGuardrailStarted = resolve;
      });
      const guardrailGate = new Promise<void>((resolve) => {
        releaseGuardrail = resolve;
      });
      const originalBehavior = vi.fn<ToolToFinalOutputFunction>(
        async (_context, results) => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: String(
            results[0]?.type === 'function_output' ? results[0].output : '',
          ),
        }),
      );
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        originalBehavior,
      );
      agent.outputGuardrails.push({
        name: 'suspended declarative replacement guardrail',
        execute: async () => {
          markGuardrailStarted();
          await guardrailGate;
          return { outputInfo: undefined, tripwireTriggered: false };
        },
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      const appendCallsBeforeResume = session.addCalls;

      const resumed = runOnce(mode, agent, first.state, session);
      const rejectedResume = expect(resumed).rejects.toThrow(
        /pending Session write is invalid/,
      );
      await guardrailStarted;
      agent.toolUseBehavior = replacement;
      releaseGuardrail();
      await rejectedResume;

      expect(first.state._pendingSessionWrite).toBeDefined();
      expect(session.addCalls).toBe(appendCallsBeforeResume);
      expect(originalBehavior).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'recovers a committed $mode append after an unblocked output guardrail error',
    async (mode) => {
      let guardrailShouldFail = true;
      const customBehavior = vi.fn<ToolToFinalOutputFunction>(
        async (_context, results) => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: `custom:${String(
            results[0]?.type === 'function_output' ? results[0].output : '',
          )}`,
        }),
      );
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        customBehavior,
      );
      agent.outputGuardrails.push({
        name: 'retryable terminal guardrail error',
        execute: async () => {
          if (guardrailShouldFail) {
            throw new Error('retryable terminal guardrail failed');
          }
          return { outputInfo: undefined, tripwireTriggered: false };
        },
      });
      const session = new UncertainAppendSession();
      const runWithUnblockedGuardrailError = async (
        input: string | RunState<unknown, typeof agent>,
      ) => {
        if (mode === 'streamed') {
          const result = await run(agent, input, {
            session,
            stream: true,
          });
          await result.completed;
          return result;
        }
        return run(agent, input, {
          session,
        });
      };
      const first = await runWithUnblockedGuardrailError('Use approval_tool');
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runWithUnblockedGuardrailError(first.state)).rejects.toThrow(
        /Output guardrail failed to complete/,
      );

      expect(first.state._pendingSessionWrite).toBeDefined();
      expect(first.state._outputGuardrailResults).toHaveLength(0);
      expect(customBehavior).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      guardrailShouldFail = false;

      const completed = await runWithUnblockedGuardrailError(first.state);

      expect(completed.finalOutput).toBe('custom:approved-result');
      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(customBehavior).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      const toolResults = (await session.getItems()).filter(
        (item) => item.type === 'function_call_result',
      );
      expect(toolResults).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'does not repeat recovered input compaction after a $mode guardrail retry',
    async (mode) => {
      let guardrailAttempt = 0;
      const execute = vi.fn(async () => 'approved-result');
      const { agent, model } = createApprovalRun(execute, 'stop_on_first_tool');
      agent.outputGuardrails.push({
        name: 'fails only after reconciliation',
        execute: async () => {
          guardrailAttempt += 1;
          if (guardrailAttempt === 2) {
            throw new Error('post-reconciliation guardrail failed');
          }
          return { outputInfo: undefined, tripwireTriggered: false };
        },
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      const compactionsBeforeRecovery = session.compactionArgs.length;
      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /Output guardrail failed to complete/,
      );

      expect(session.compactionArgs).toHaveLength(
        compactionsBeforeRecovery + 1,
      );
      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(first.state._currentTurnSessionWriteCompactedItemCount).toBe(
        first.state._currentTurnPersistedItemCount,
      );

      const restored = await RunState.fromString(agent, first.state.toString());
      const completed = await runOnce(mode, agent, restored, session);

      expect(completed.finalOutput).toBe('approved-result');
      expect(session.compactionArgs).toHaveLength(
        compactionsBeforeRecovery + 1,
      );
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'does not repeat recovered input compaction after $mode cancellation',
    async (mode) => {
      let guardrailAttempt = 0;
      let markGuardrailStarted!: () => void;
      let releaseGuardrail!: () => void;
      const guardrailStarted = new Promise<void>((resolve) => {
        markGuardrailStarted = resolve;
      });
      const guardrailGate = new Promise<void>((resolve) => {
        releaseGuardrail = resolve;
      });
      const execute = vi.fn(async () => 'approved-result');
      const { agent, model } = createApprovalRun(execute, 'stop_on_first_tool');
      agent.outputGuardrails.push({
        name: 'waits only after reconciliation',
        execute: async () => {
          guardrailAttempt += 1;
          if (guardrailAttempt === 2) {
            markGuardrailStarted();
            await guardrailGate;
          }
          return { outputInfo: undefined, tripwireTriggered: false };
        },
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      const compactionsBeforeRecovery = session.compactionArgs.length;
      const controller = new AbortController();
      const resumed =
        mode === 'streamed'
          ? (async () => {
              const result = await run(agent, first.state, {
                session,
                stream: true,
                signal: controller.signal,
              });
              await result.completed;
              return result;
            })()
          : run(agent, first.state, {
              session,
              signal: controller.signal,
            });

      await guardrailStarted;
      controller.abort();
      releaseGuardrail();
      const completedAfterCancellation = await resumed;

      expect(session.compactionArgs).toHaveLength(
        compactionsBeforeRecovery + 1,
      );
      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(first.state._currentTurnSessionWriteCompactedItemCount).toBe(
        first.state._currentTurnPersistedItemCount,
      );
      expect(completedAfterCancellation.finalOutput).toBe('approved-result');
      expect(session.compactionArgs).toHaveLength(
        compactionsBeforeRecovery + 1,
      );
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'rejects a concurrent marker-only $mode retry before guardrail side effects',
    async (mode) => {
      let guardrailAttempt = 0;
      let markGuardrailStarted!: () => void;
      let releaseGuardrail!: () => void;
      const guardrailStarted = new Promise<void>((resolve) => {
        markGuardrailStarted = resolve;
      });
      const guardrailGate = new Promise<void>((resolve) => {
        releaseGuardrail = resolve;
      });
      const execute = vi.fn(async () => 'approved-result');
      const { agent, model } = createApprovalRun(execute, 'stop_on_first_tool');
      agent.outputGuardrails.push({
        name: 'blocks the first marker-only retry',
        execute: async () => {
          guardrailAttempt += 1;
          if (guardrailAttempt === 2) {
            throw new Error('post-reconciliation guardrail failed');
          }
          if (guardrailAttempt === 3) {
            markGuardrailStarted();
            await guardrailGate;
          }
          return { outputInfo: undefined, tripwireTriggered: false };
        },
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /Output guardrail failed to complete/,
      );
      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(first.state._currentTurnSessionWriteCompactedItemCount).toBe(
        first.state._currentTurnPersistedItemCount,
      );

      const activeRetry = runOnce(mode, agent, first.state, session);
      await guardrailStarted;
      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /cannot resume or reconcile.*concurrently/,
      );
      expect(guardrailAttempt).toBe(3);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);

      releaseGuardrail();
      const completed = await activeRetry;

      expect(completed.finalOutput).toBe('approved-result');
      expect(guardrailAttempt).toBe(3);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'atomically completes a $mode write when a passing output guardrail ignores cancellation',
    async (mode) => {
      let markGuardrailStarted!: () => void;
      let releaseGuardrail!: () => void;
      const suspendGuardrail = true;
      const guardrailStarted = new Promise<void>((resolve) => {
        markGuardrailStarted = resolve;
      });
      const guardrailGate = new Promise<void>((resolve) => {
        releaseGuardrail = resolve;
      });
      const customBehavior = vi.fn<ToolToFinalOutputFunction>(
        async (_context, results) => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: `custom:${String(
            results[0]?.type === 'function_output' ? results[0].output : '',
          )}`,
        }),
      );
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        customBehavior,
      );
      agent.outputGuardrails.push({
        name: 'passing guardrail that ignores cancellation',
        execute: async () => {
          if (suspendGuardrail) {
            markGuardrailStarted();
            await guardrailGate;
          }
          return { outputInfo: undefined, tripwireTriggered: false };
        },
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      const controller = new AbortController();
      const appendCallsBeforeResume = session.addCalls;
      const compactionsBeforeResume = session.compactionArgs.length;
      const resumed =
        mode === 'streamed'
          ? (async () => {
              const result = await run(agent, first.state, {
                session,
                stream: true,
                signal: controller.signal,
              });
              await result.completed;
              return result;
            })()
          : run(agent, first.state, {
              session,
              signal: controller.signal,
            });

      await guardrailStarted;
      controller.abort();
      releaseGuardrail();
      const completed = await resumed;

      expect(completed.finalOutput).toBe('custom:approved-result');
      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(session.addCalls).toBe(appendCallsBeforeResume + 1);
      expect(session.compactionArgs).toHaveLength(compactionsBeforeResume + 1);
      expect(customBehavior).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'retains a $mode checkpoint when cancellation wins during an output guardrail',
    async (mode) => {
      let markGuardrailStarted!: () => void;
      let markGuardrailFinished!: () => void;
      let releaseGuardrail!: () => void;
      let guardrailShouldFail = true;
      const guardrailStarted = new Promise<void>((resolve) => {
        markGuardrailStarted = resolve;
      });
      const guardrailFinished = new Promise<void>((resolve) => {
        markGuardrailFinished = resolve;
      });
      const guardrailGate = new Promise<void>((resolve) => {
        releaseGuardrail = resolve;
      });
      const originalBehavior = vi.fn<ToolToFinalOutputFunction>(
        async (_context, results) => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: `custom:${String(
            results[0]?.type === 'function_output' ? results[0].output : '',
          )}`,
        }),
      );
      const replacementBehavior = vi.fn<ToolToFinalOutputFunction>(
        async () => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: 'replacement',
        }),
      );
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        originalBehavior,
      );
      agent.outputGuardrails.push({
        name: 'cancelled terminal guardrail',
        execute: async () => {
          if (guardrailShouldFail) {
            try {
              markGuardrailStarted();
              await guardrailGate;
              throw new Error('guardrail stopped after cancellation');
            } finally {
              markGuardrailFinished();
            }
          }
          return { outputInfo: undefined, tripwireTriggered: false };
        },
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      const controller = new AbortController();
      const appendCallsBeforeResume = session.addCalls;
      const resumed =
        mode === 'streamed'
          ? (async () => {
              const result = await run(agent, first.state, {
                session,
                stream: true,
                signal: controller.signal,
              });
              await result.completed;
              return result;
            })()
          : run(agent, first.state, {
              session,
              signal: controller.signal,
            });
      const cancelledResume = expect(resumed).rejects.toMatchObject({
        name: 'AbortError',
      });
      await guardrailStarted;
      agent.toolUseBehavior = replacementBehavior;
      controller.abort();
      releaseGuardrail();
      await cancelledResume;
      await guardrailFinished;

      expect(first.state._pendingSessionWrite).toBeDefined();
      expect(first.state._outputGuardrailResults).toHaveLength(0);
      expect(session.addCalls).toBe(appendCallsBeforeResume);
      expect(originalBehavior).toHaveBeenCalledTimes(1);
      expect(replacementBehavior).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);

      agent.toolUseBehavior = originalBehavior;
      guardrailShouldFail = false;
      const completed = await runOnce(mode, agent, first.state, session);

      expect(completed.finalOutput).toBe('custom:approved-result');
      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(originalBehavior).toHaveBeenCalledTimes(1);
      expect(replacementBehavior).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'does not publish an ordinary $mode checkpoint after blocked-message cancellation',
    async (mode) => {
      let markFormatterStarted!: () => void;
      const formatterStarted = new Promise<void>((resolve) => {
        markFormatterStarted = resolve;
      });
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        'stop_on_first_tool',
      );
      agent.outputGuardrails.push({
        name: 'blocked formatter cancellation guardrail',
        execute: async () => ({
          outputInfo: 'blocked formatter cancellation',
          tripwireTriggered: true,
        }),
      });
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      const appendCallsBeforeResume = session.addCalls;
      const controller = new AbortController();
      const abortReason = new Error('cancel blocked-message formatter');
      const outputGuardrailBlockedMessage = async () => {
        markFormatterStarted();
        return await new Promise<string>(() => {});
      };
      let streamedResult: any;
      const completionOutcome =
        mode === 'streamed'
          ? (async () => {
              streamedResult = await run(agent, first.state, {
                session,
                stream: true,
                signal: controller.signal,
                outputGuardrailBlockedMessage,
              });
              await streamedResult.completed;
            })()
          : run(agent, first.state, {
              session,
              signal: controller.signal,
              outputGuardrailBlockedMessage,
            });
      const cancelledResume =
        expect(completionOutcome).rejects.toBe(abortReason);

      await formatterStarted;
      controller.abort(abortReason);
      await cancelledResume;
      if (streamedResult) {
        await streamedResult._getStreamLoopPromise();
      }

      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(session.addCalls).toBe(appendCallsBeforeResume);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it('does not convert an uncertain terminal append into an error-handler output', async () => {
    const { agent, execute, model } = createApprovalRun(
      vi.fn(async () => 'approved-result'),
      'stop_on_first_tool',
    );
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    const errorHandler = vi.fn(async () => ({
      finalOutput: 'handled persistence failure',
    }));

    await expect(
      run(agent, first.state, {
        session,
        errorHandlers: { default: errorHandler },
      }),
    ).rejects.toThrow(/acknowledgement lost/);
    expect(errorHandler).not.toHaveBeenCalled();
    expect(first.state._pendingSessionWrite).toBeDefined();

    const completed = await runOnce(
      'non_streamed',
      agent,
      first.state,
      session,
    );
    expect(completed.finalOutput).toBe('approved-result');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('fails closed on a changed tail before model or tool work', async () => {
    const { agent, execute, model } = createApprovalRun();
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('before');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow('append rejected before commit');
    await session.addItems([
      { type: 'message', role: 'user', content: 'unrelated mutation' },
    ]);

    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(UserError);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
    expect(first.state._pendingSessionWrite).toBeDefined();
  });

  it('rejects a different logical Session before model or tool work', async () => {
    const { agent, execute, model } = createApprovalRun();
    const session = new UncertainAppendSession('original-session');
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('after');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/acknowledgement/);

    await expect(
      runOnce(
        'non_streamed',
        agent,
        first.state,
        new UncertainAppendSession('different-session'),
      ),
    ).rejects.toThrow(/different session/);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('fails closed when only part of a resumed append committed', async () => {
    const execute = vi.fn(async () => 'approved-result');
    const approvalTool = tool({
      name: 'approval_tool',
      description: 'Returns a result after approval.',
      parameters: z.object({}),
      needsApproval: true,
      execute,
    });
    const model = new ScriptedModel([
      modelResponder(() => ({
        output: [
          functionToolCall('approval-a'),
          functionToolCall('approval-b'),
        ],
        usage: new Usage(),
      })),
      modelResponder(() => ({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      })),
    ]);
    const agent = new Agent({
      name: 'Partial Session write agent',
      model,
      tools: [approvalTool],
    });
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool twice',
      session,
    );
    expect(first.interruptions).toHaveLength(2);
    for (const interruption of first.interruptions) {
      first.state.approve(interruption);
    }
    session.failNextAppend('partial');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/partial commit/);

    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/cannot be reconciled safely/);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(model.calls).toHaveLength(1);
    expect(first.state._pendingSessionWrite).toBeDefined();
  });

  it('retains recovery authority when comparison hooks collapse record boundaries', async () => {
    const { agent, execute, model } = createApprovalRun();
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    const addCalls = session.addCalls;
    session.collapseComparisonItems = true;

    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/preserve.*boundaries/);
    expect(session.addCalls).toBe(addCalls);
    expect(first.state._pendingSessionWrite?.phase).toBe('prepared');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);

    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/preserve stored item boundaries/);
    expect(session.addCalls).toBe(addCalls);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);
  });

  it('keeps the checkpoint detached and rejects old-schema or derived append data', async () => {
    const { agent, model } = createApprovalRun();
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('before');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/before commit/);

    const original = first.state.toString();
    const detached = first.state.toJSON() as any;
    detached.pendingSessionWrite.appendItems = [];
    expect(first.state.toString()).toBe(original);

    const releasedSchema = JSON.parse(original);
    releasedSchema.$schemaVersion = '1.19';
    delete releasedSchema.currentResponseGeneratedItemOwnership;
    await expect(
      RunState.fromString(agent, JSON.stringify(releasedSchema)),
    ).rejects.toThrow(/does not support pending Session writes/);

    const derivedAppend = JSON.parse(original);
    derivedAppend.pendingSessionWrite.appendItems = [
      { type: 'message', role: 'user', content: 'forged append' },
    ];
    const sessionIdCalls = session.sessionIdCalls;
    await expect(
      RunState.fromString(agent, JSON.stringify(derivedAppend)),
    ).rejects.toThrow(/Unrecognized key/);
    expect(session.sessionIdCalls).toBe(sessionIdCalls);
    expect(model.calls).toHaveLength(1);

    const mismatchedComparison = JSON.parse(original);
    mismatchedComparison.pendingSessionWrite.comparableAppendItems = [
      { type: 'message', role: 'user', content: 'forged comparison' },
    ];
    const restoredMismatch = await RunState.fromString(
      agent,
      JSON.stringify(mismatchedComparison),
    );
    await expect(
      runOnce('non_streamed', agent, restoredMismatch, session),
    ).rejects.toThrow(/comparison evidence/);
    expect(session.sessionIdCalls).toBe(sessionIdCalls);
    expect(model.calls).toHaveLength(1);
  });

  it.each(['prepared', 'append_ready'] as const)(
    'rejects derived append authority in a $phase checkpoint before custom tool-search rehydration',
    async (phase) => {
      const { agent, model, toolSearchExecute } =
        createApprovalRunWithToolSearch();
      const session = new UncertainAppendSession();
      const first = await runOnce(
        'non_streamed',
        agent,
        'Use approval_tool',
        session,
      );
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('before');
      await expect(
        runOnce('non_streamed', agent, first.state, session),
      ).rejects.toThrow(/before commit/);

      const forged = JSON.parse(first.state.toString());
      expect(forged.pendingSessionWrite.phase).toBe('append_ready');
      if (phase === 'prepared') {
        forged.pendingSessionWrite.phase = 'prepared';
        delete forged.pendingSessionWrite.beforeItems;
        delete forged.pendingSessionWrite.comparableAppendItems;
      }
      forged.pendingSessionWrite.appendItems = [
        { type: 'message', role: 'user', content: 'forged append' },
      ];
      forged.pendingSessionWrite.appendInputItemCount = 1;
      toolSearchExecute.mockClear();
      const sessionCallsBeforeRestore = {
        id: session.sessionIdCalls,
        items: session.itemsCalls,
      };

      await expect(
        RunState.fromString(agent, JSON.stringify(forged)),
      ).rejects.toThrow();
      expect(toolSearchExecute).not.toHaveBeenCalled();
      expect(session.sessionIdCalls).toBe(sessionCallsBeforeRestore.id);
      expect(session.itemsCalls).toBe(sessionCallsBeforeRestore.items);
      expect(model.calls).toHaveLength(1);
    },
  );

  it('rejects a forged terminal output before custom tool-search rehydration', async () => {
    const { agent, model, toolSearchExecute } =
      createApprovalRunWithToolSearch('stop_on_first_tool');
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('before');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/before commit/);

    const forged = JSON.parse(first.state.toString());
    expect(forged.currentStep.type).toBe('next_step_final_output');
    forged.currentStep.output = 'forged terminal output';
    toolSearchExecute.mockClear();

    await expect(
      RunState.fromString(agent, JSON.stringify(forged)),
    ).rejects.toThrow(/pending Session write is invalid/);
    expect(toolSearchExecute).not.toHaveBeenCalled();
    expect(model.calls).toHaveLength(1);
  });

  it.each(['prepared', 'append_ready'] as const)(
    'rejects a $phase checkpoint that owns only a generated-item prefix',
    async (phase) => {
      const { agent, toolSearchExecute } = createApprovalRunWithToolSearch();
      const session = new UncertainAppendSession();
      const first = await runOnce(
        'non_streamed',
        agent,
        'Use approval_tool',
        session,
      );
      const malformed = first.state.toJSON() as any;
      expect(malformed.generatedItems.length).toBeGreaterThan(1);
      malformed.currentTurnPersistedItemCount = 0;
      malformed.pendingSessionWrite = {
        phase,
        sessionId: 'uncertain-append-session',
        alreadyPersistedCount: 0,
        persistedItemCount: 1,
        reasoningItemIdPolicy: 'preserve',
        ...(phase === 'append_ready'
          ? {
              beforeItems: [],
              comparableAppendItems: [
                {
                  type: 'tool_search_call',
                  status: 'completed',
                  arguments: {},
                  providerData: { call_id: 'tool-search-call' },
                },
              ],
            }
          : {}),
      };
      toolSearchExecute.mockClear();

      await expect(
        RunState.fromString(agent, JSON.stringify(malformed)),
      ).rejects.toThrow(/pending Session write is invalid/);
      expect(toolSearchExecute).not.toHaveBeenCalled();
    },
  );

  it('rejects a prepared checkpoint without a persistable generated item', async () => {
    const { agent } = createApprovalRun();
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    const malformed = first.state.toJSON() as any;
    const approvalIndex = malformed.generatedItems.findIndex(
      (item: { type?: string }) => item.type === 'tool_approval_item',
    );
    expect(approvalIndex).toBeGreaterThanOrEqual(0);
    malformed.currentTurnPersistedItemCount = approvalIndex;
    malformed.pendingSessionWrite = {
      phase: 'prepared',
      sessionId: 'uncertain-append-session',
      alreadyPersistedCount: approvalIndex,
      persistedItemCount: approvalIndex + 1,
      reasoningItemIdPolicy: 'preserve',
    };

    await expect(
      RunState.fromString(agent, JSON.stringify(malformed)),
    ).rejects.toThrow(/does not own a persistable generated item/);
  });

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'commits the checkpoint before $mode input compaction fails',
    async (mode) => {
      const { agent, execute, model } = createApprovalRun();
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextCompaction();

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /input compaction rejected/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe(
        'compaction_pending',
      );
      expect(first.state._currentTurnPersistedItemCount).toBe(
        first.state._generatedItems.length,
      );
      expect(
        first.state._currentTurnSessionWriteCompactedItemCount,
      ).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);

      const completed = await runOnce(mode, agent, first.state, session);
      expect(completed.finalOutput).toBe('done');
      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'records successful direct $mode compaction before a lifecycle callback fails',
    async (mode) => {
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        'stop_on_first_tool',
      );
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      let failAgentEnd = true;
      agent.on('agent_end', () => {
        if (failAgentEnd) {
          failAgentEnd = false;
          throw new Error('agent end failed after compaction');
        }
      });

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /agent end failed after compaction/,
      );
      expect(first.state._currentTurnSessionWriteCompactedItemCount).toBe(
        first.state._currentTurnPersistedItemCount,
      );
      const compactionsAfterFailure = session.compactionArgs.length;

      const completed = await runOnce(mode, agent, first.state, session);
      expect(completed.finalOutput).toBe('approved-result');
      expect(session.compactionArgs).toHaveLength(compactionsAfterFailure);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'keeps exact same-live custom terminal authority after $mode compaction fails',
    async (mode) => {
      const originalBehavior = vi.fn<ToolToFinalOutputFunction>(
        async (_context, results) => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: `custom:${String(
            results[0]?.type === 'function_output' ? results[0].output : '',
          )}`,
        }),
      );
      const replacementBehavior = vi.fn<ToolToFinalOutputFunction>(
        async () => ({
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: 'replacement',
        }),
      );
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        originalBehavior,
      );
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextCompaction();

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /input compaction rejected/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe(
        'compaction_pending',
      );
      expect(
        first.state._currentTurnSessionWriteCompactedItemCount,
      ).toBeUndefined();
      await expect(
        RunState.fromString(agent, first.state.toString()),
      ).rejects.toThrow(
        /pending Session compaction terminal output is invalid/,
      );
      const sessionCallsBeforeChangedCallback = {
        add: session.addCalls,
        compaction: session.compactionArgs.length,
        id: session.sessionIdCalls,
        items: session.itemsCalls,
      };

      agent.toolUseBehavior = replacementBehavior;
      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /pending Session compaction terminal output is invalid/,
      );
      expect(session.addCalls).toBe(sessionCallsBeforeChangedCallback.add);
      expect(session.compactionArgs).toHaveLength(
        sessionCallsBeforeChangedCallback.compaction,
      );
      expect(session.sessionIdCalls).toBe(sessionCallsBeforeChangedCallback.id);
      expect(session.itemsCalls).toBe(sessionCallsBeforeChangedCallback.items);
      expect(replacementBehavior).not.toHaveBeenCalled();

      agent.toolUseBehavior = originalBehavior;
      let failAgentEnd = true;
      agent.on('agent_end', () => {
        if (failAgentEnd) {
          failAgentEnd = false;
          throw new Error('agent end failed after retry compaction');
        }
      });
      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /agent end failed after retry compaction/,
      );
      expect(first.state._currentTurnSessionWriteCompactedItemCount).toBe(
        first.state._currentTurnPersistedItemCount,
      );
      expect(session.compactionArgs).toHaveLength(
        sessionCallsBeforeChangedCallback.compaction + 1,
      );
      expect(originalBehavior).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);

      const compactionsAfterRetry = session.compactionArgs.length;
      const completed = await runOnce(mode, agent, first.state, session);
      expect(completed.finalOutput).toBe('custom:approved-result');
      expect(session.compactionArgs).toHaveLength(compactionsAfterRetry);
      expect(originalBehavior).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'does not reclassify a compaction-pending function terminal output in $mode',
    async (mode) => {
      const customBehavior = vi.fn<ToolToFinalOutputFunction>(async () => ({
        isFinalOutput: true,
        isInterrupted: undefined,
        finalOutput: 'approved-result',
      }));
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        customBehavior,
      );
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextCompaction();

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /input compaction rejected/,
      );
      const sessionCallsBeforeChangedBehavior = {
        add: session.addCalls,
        compaction: session.compactionArgs.length,
        id: session.sessionIdCalls,
        items: session.itemsCalls,
      };
      agent.toolUseBehavior = 'stop_on_first_tool';

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /pending Session compaction terminal output is invalid/,
      );
      expect(session.addCalls).toBe(sessionCallsBeforeChangedBehavior.add);
      expect(session.compactionArgs).toHaveLength(
        sessionCallsBeforeChangedBehavior.compaction,
      );
      expect(session.sessionIdCalls).toBe(sessionCallsBeforeChangedBehavior.id);
      expect(session.itemsCalls).toBe(sessionCallsBeforeChangedBehavior.items);
      expect(customBehavior).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'validates restored declarative terminal output while $mode compaction is pending',
    async (mode) => {
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        'stop_on_first_tool',
      );
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextCompaction();

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /input compaction rejected/,
      );
      const serialized = first.state.toJSON() as any;
      serialized.currentStep.output = 'forged-output';
      await expect(
        RunState.fromString(agent, JSON.stringify(serialized)),
      ).rejects.toThrow(/pending Session .*invalid/);

      const untampered = first.state.toString();
      agent.toolUseBehavior = 'run_llm_again';
      await expect(RunState.fromString(agent, untampered)).rejects.toThrow(
        /pending Session .*invalid/,
      );
      agent.toolUseBehavior = 'stop_on_first_tool';
      const restored = await RunState.fromString(agent, untampered);
      const completed = await runOnce(mode, agent, restored, session);
      expect(completed.finalOutput).toBe('approved-result');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'requires the original Session before retrying $mode pending compaction',
    async (mode) => {
      const { agent, execute, model } = createApprovalRun(
        vi.fn(async () => 'approved-result'),
        'stop_on_first_tool',
      );
      const guardrail = vi.fn(async () => ({
        outputInfo: undefined,
        tripwireTriggered: false,
      }));
      const agentEnd = vi.fn();
      agent.outputGuardrails.push({
        name: 'pending compaction guardrail',
        execute: guardrail,
      });
      agent.on('agent_end', agentEnd);
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextCompaction();

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /input compaction rejected/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe(
        'compaction_pending',
      );
      const callsBeforeRejectedRetries = {
        guardrail: guardrail.mock.calls.length,
        agentEnd: agentEnd.mock.calls.length,
        model: model.calls.length,
        execute: execute.mock.calls.length,
      };

      await expect(runWithoutSession(mode, agent, first.state)).rejects.toThrow(
        /requires the same ordinary local Session/,
      );
      const replacementSession = new UncertainAppendSession(
        'replacement-session',
      );
      await expect(
        runOnce(mode, agent, first.state, replacementSession),
      ).rejects.toThrow(/belongs to a different session/);

      expect(first.state._pendingSessionWrite?.phase).toBe(
        'compaction_pending',
      );
      expect(guardrail).toHaveBeenCalledTimes(
        callsBeforeRejectedRetries.guardrail,
      );
      expect(agentEnd).toHaveBeenCalledTimes(
        callsBeforeRejectedRetries.agentEnd,
      );
      expect(model.calls).toHaveLength(callsBeforeRejectedRetries.model);
      expect(execute).toHaveBeenCalledTimes(callsBeforeRejectedRetries.execute);
      expect(replacementSession.addCalls).toBe(0);
      expect(replacementSession.itemsCalls).toBe(0);
      expect(replacementSession.compactionArgs).toHaveLength(0);
    },
  );

  it('rejects restored function terminal compaction without response evidence', async () => {
    const customBehavior = vi.fn<ToolToFinalOutputFunction>(async () => ({
      isFinalOutput: true,
      isInterrupted: undefined,
      finalOutput: 'approved-result',
    }));
    const { agent } = createApprovalRun(
      vi.fn(async () => 'approved-result'),
      customBehavior,
    );
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextCompaction();
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/input compaction rejected/);

    const serialized = first.state.toJSON() as any;
    delete serialized.lastModelResponse;
    serialized.modelResponses = [];
    delete serialized.lastProcessedResponse;

    await expect(
      RunState.fromString(agent, JSON.stringify(serialized)),
    ).rejects.toThrow(/pending Session compaction terminal output is invalid/);
    expect(customBehavior).toHaveBeenCalledTimes(1);
  });

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'does not revive a recovered $mode append after compaction replaces history and rejects',
    async (mode) => {
      const { agent, execute, model } = createApprovalRun();
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);
      session.failNextAppend('after');

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /acknowledgement lost/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe('append_ready');
      session.failNextCompactionAfterReplacement();

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /input compaction acknowledgement lost/,
      );
      expect(first.state._pendingSessionWrite?.phase).toBe(
        'compaction_pending',
      );
      expect(first.state._currentTurnPersistedItemCount).toBe(
        first.state._generatedItems.length,
      );
      expect(
        first.state._currentTurnSessionWriteCompactedItemCount,
      ).toBeUndefined();
      expect(await session.getItems()).toEqual([
        {
          type: 'compaction',
          encrypted_content: 'replacement-acknowledgement-lost',
        },
      ]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);

      const compactionGate = session.blockNextCompaction();
      const activeRetry = runOnce(mode, agent, first.state, session);
      await compactionGate.started;
      const callsBeforeConcurrentRetry = {
        add: session.addCalls,
        compaction: session.compactionArgs.length,
        id: session.sessionIdCalls,
        items: session.itemsCalls,
        model: model.calls.length,
      };

      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        /cannot resume or reconcile.*concurrently/,
      );
      expect(session.addCalls).toBe(callsBeforeConcurrentRetry.add);
      expect(session.compactionArgs).toHaveLength(
        callsBeforeConcurrentRetry.compaction,
      );
      expect(session.sessionIdCalls).toBe(callsBeforeConcurrentRetry.id);
      expect(session.itemsCalls).toBe(callsBeforeConcurrentRetry.items);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(callsBeforeConcurrentRetry.model);

      compactionGate.release();
      const completed = await activeRetry;
      expect(completed.finalOutput).toBe('done');
      expect(first.state._pendingSessionWrite).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
    },
  );

  it('retains the checkpoint across cancellation and another failed retry', async () => {
    const { agent, execute, model } = createApprovalRun();
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('abort');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(first.state._pendingSessionWrite).toBeDefined();

    session.failNextAppend('before');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/before commit/);
    expect(first.state._pendingSessionWrite).toBeDefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(1);

    first.state.addInput('follow-up after recovery');
    await runOnce('non_streamed', agent, first.state, session);
    expect(first.state._pendingSessionWrite).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(2);
    const resumedInput = model.calls[1]!.request.input;
    expect(Array.isArray(resumedInput)).toBe(true);
    const resumedItems = resumedInput as AgentInputItem[];
    expect(
      resumedItems.findIndex((item) => item.type === 'function_call_result'),
    ).toBeLessThan(
      resumedItems.findIndex(
        (item) =>
          item.type === 'message' &&
          item.role === 'user' &&
          item.content === 'follow-up after recovery',
      ),
    );
  });

  it.each([
    { mode: 'non_streamed' as const, maxTurns: 2 },
    { mode: 'streamed' as const, maxTurns: 2 },
    { mode: 'non_streamed' as const, maxTurns: 1 },
    { mode: 'streamed' as const, maxTurns: 1 },
  ])(
    'preserves approval writes after a transient Session-ID failure ($mode, maxTurns=$maxTurns)',
    async ({ mode, maxTurns }) => {
      const { agent, execute, model } = createApprovalRun();
      const session = new UncertainAppendSession();
      const first =
        mode === 'streamed'
          ? await run<typeof agent, unknown>(agent, 'Use approval_tool', {
              stream: true,
              maxTurns,
            })
          : await run<typeof agent, unknown>(agent, 'Use approval_tool', {
              maxTurns,
            });
      if ('completed' in first) await first.completed;
      first.state.approve(first.interruptions[0]!);
      session.failNextSessionIdRead();
      await expect(runOnce(mode, agent, first.state, session)).rejects.toThrow(
        'session ID read rejected',
      );
      expect(execute).not.toHaveBeenCalled();
      expect(await session.getItems()).toEqual([]);

      let retryState = first.state;
      if (maxTurns === 1) {
        const error = await runOnce(mode, agent, retryState, session).catch(
          (error: unknown) => error,
        );
        expect(error).toBeInstanceOf(MaxTurnsExceededError);
        expect(model.calls).toHaveLength(1);
        expect(execute).toHaveBeenCalledTimes(1);
        retryState = await RunState.fromString(
          agent,
          (error as MaxTurnsExceededError).state!.toString(),
        );
      }
      const completed =
        mode === 'streamed'
          ? await run<typeof agent, unknown>(agent, retryState, {
              session,
              stream: true,
              maxTurns: 2,
            })
          : await run<typeof agent, unknown>(agent, retryState, {
              session,
              maxTurns: 2,
            });
      if ('completed' in completed) await completed.completed;
      expect(completed.finalOutput).toBe('done');
      expect(model.calls).toHaveLength(2);
      expect(execute).toHaveBeenCalledTimes(1);
      const items = await session.getItems();
      expect(
        items.filter((item) => item.type === 'function_call'),
      ).toHaveLength(1);
      expect(
        items.filter((item) => item.type === 'function_call_result'),
      ).toHaveLength(1);
    },
  );

  it('rejects concurrent recovery on the same live RunState', async () => {
    const { agent, execute, model } = createApprovalRun();
    const session = new UncertainAppendSession();
    const first = await runOnce(
      'non_streamed',
      agent,
      'Use approval_tool',
      session,
    );
    first.state.approve(first.interruptions[0]!);
    session.failNextAppend('before');
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/before commit/);

    const gate = session.blockNextRead();
    const recovery = runOnce('non_streamed', agent, first.state, session);
    await gate.started;
    await expect(
      runOnce('non_streamed', agent, first.state, session),
    ).rejects.toThrow(/cannot resume or reconcile.*concurrently/);
    gate.release();
    await recovery;

    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(2);
  });

  it.each<RunMode>(['non_streamed', 'streamed'])(
    'rejects a concurrent $mode resume before the checkpoint exists',
    async (mode) => {
      let markStarted!: () => void;
      let releaseTool!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      const execute = vi.fn(async () => {
        markStarted();
        await toolGate;
        return 'approved-result';
      });
      const { agent, model } = createApprovalRun(execute);
      const session = new UncertainAppendSession();
      const first = await runOnce(mode, agent, 'Use approval_tool', session);
      first.state.approve(first.interruptions[0]!);

      const firstResume =
        mode === 'streamed'
          ? (async () => {
              const result = await run(agent, first.state, {
                session,
                stream: true,
                maxTurns: 7,
                reasoningItemIdPolicy: 'preserve',
              });
              await result.completed;
              return result;
            })()
          : run(agent, first.state, {
              session,
              maxTurns: 7,
              reasoningItemIdPolicy: 'preserve',
            });
      await started;
      await expect(
        mode === 'streamed'
          ? (async () => {
              const result = await run(agent, first.state, {
                stream: true,
                maxTurns: 1,
                reasoningItemIdPolicy: 'omit',
              });
              await result.completed;
            })()
          : run(agent, first.state, {
              maxTurns: 1,
              reasoningItemIdPolicy: 'omit',
            }),
      ).rejects.toThrow(/cannot resume or reconcile.*concurrently/);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(first.state._maxTurns).toBe(7);
      expect(first.state._reasoningItemIdPolicy).toBe('preserve');

      releaseTool();
      const completed = await firstResume;
      expect(completed.finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
    },
  );

  it.each([
    { name: 'without a Session', options: {} },
    {
      name: 'with a server-managed conversation',
      options: { conversationId: 'server-managed-resume' },
    },
  ])(
    'rejects an ordinary-Session competitor when the first resume starts $name',
    async ({ options }) => {
      let markStarted!: () => void;
      let releaseTool!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      const execute = vi.fn(async () => {
        markStarted();
        await toolGate;
        return 'approved-result';
      });
      const { agent, model } = createApprovalRun(execute);
      const session = new UncertainAppendSession();
      const first = await runOnce(
        'non_streamed',
        agent,
        'Use approval_tool',
        session,
      );
      first.state.approve(first.interruptions[0]!);

      const firstResume = run(agent, first.state, {
        ...options,
        maxTurns: 7,
        reasoningItemIdPolicy: 'preserve',
      });
      await started;
      await expect(
        run(agent, first.state, {
          session,
          maxTurns: 1,
          reasoningItemIdPolicy: 'omit',
        }),
      ).rejects.toThrow(/cannot resume or reconcile.*concurrently/);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
      expect(first.state._maxTurns).toBe(7);
      expect(first.state._reasoningItemIdPolicy).toBe('preserve');

      releaseTool();
      const completed = await firstResume;
      expect(completed.finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(2);
    },
  );
});
