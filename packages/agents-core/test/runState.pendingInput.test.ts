import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  InputGuardrailTripwireTriggered,
  ModelRefusalError,
  ModelTimeoutError,
  RunInputItem,
  RunState,
  Runner,
  UserError,
  handoff,
  run,
  tool,
  type AgentInputItem,
  type CallModelInputFilterArgs,
} from '../src';
import type { ModelRequest, ModelResponse } from '../src/model';
import { interruptedAgentToolRunResults } from '../src/runner/turnResolution';
import { RunContext } from '../src/runContext';
import { RunToolApprovalItem } from '../src/items';
import { MemorySession } from '../src/memory/memorySession';
import type { Session } from '../src/memory/session';
import type * as protocol from '../src/types/protocol';
import { Usage } from '../src/usage';
import { fakeModelMessage, fakeModelRefusal } from './stubs';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  modelError,
  modelResponder,
  modelResponse,
  modelStream,
  modelStreamResponder,
} from '../src/testing';

class RecordingModel extends ScriptedModel {
  constructor(responses: ModelResponse[]) {
    super(responses.map(modelResponse));
  }

  get requests(): readonly Readonly<ModelRequest>[] {
    return this.calls.map((call) => call.request);
  }
}

class FailOnceModel extends ScriptedModel {
  constructor(response: ModelResponse) {
    super([
      modelError(new Error('model request failed')),
      modelResponse(response),
    ]);
  }

  get requests(): readonly Readonly<ModelRequest>[] {
    return this.calls.map((call) => call.request);
  }
}

class FailingAcceptedStreamModel extends ScriptedModel {
  constructor() {
    super([
      modelStream(
        (async function* () {
          yield {
            type: 'output_text_delta',
            delta: 'accepted',
            providerData: {},
          } as protocol.StreamEvent;
          throw new Error('stream failed after acceptance');
        })(),
      ),
    ]);
  }

  get streamCalls(): number {
    return this.calls.filter((call) => call.streamed).length;
  }
}

class RecordingStreamModel extends ScriptedModel {
  constructor(responses: ModelResponse[]) {
    super(responses.map(modelResponse));
  }

  get requests(): readonly Readonly<ModelRequest>[] {
    return this.calls.map((call) => call.request);
  }
}

class AbortBeforeEventStreamModel extends ScriptedModel {
  readonly started: Promise<void>;
  constructor() {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    super([
      modelResponder(async (call) => {
        markStarted();
        await new Promise<void>((_resolve, reject) => {
          const abort = () => {
            const error = new Error('aborted before first event');
            error.name = 'AbortError';
            reject(error);
          };
          if (call.request.signal?.aborted) {
            abort();
            return;
          }
          call.request.signal?.addEventListener('abort', abort, { once: true });
        });
        return [];
      }),
    ]);
    this.started = started;
  }

  get streamCalls(): number {
    return this.calls.filter((call) => call.streamed).length;
  }
}

class SafeTimeoutBeforeEventStreamModel extends AbortBeforeEventStreamModel {
  async getRetryAdvice() {
    return { replaySafety: 'safe' as const };
  }
}

class NeverCalledStreamModel extends ScriptedModel {
  get streamCalls(): number {
    return this.calls.filter((call) => call.streamed).length;
  }
}

class FailOnceSession implements Session {
  readonly inner = new MemorySession();
  addAttempts = 0;

  getSessionId(): Promise<string> {
    return this.inner.getSessionId();
  }

  getItems(limit?: number): Promise<AgentInputItem[]> {
    return this.inner.getItems(limit);
  }

  async addItems(items: AgentInputItem[]): Promise<void> {
    this.addAttempts += 1;
    if (this.addAttempts === 1) {
      throw new Error('session write failed');
    }
    await this.inner.addItems(items);
  }

  popItem(): Promise<AgentInputItem | undefined> {
    return this.inner.popItem();
  }

  clearSession(): Promise<void> {
    return this.inner.clearSession();
  }
}

class BlockingSession implements Session {
  readonly inner = new MemorySession();
  readonly addStarted: Promise<void>;
  private markAddStarted!: () => void;
  private releaseAdd!: () => void;
  private readonly addCanFinish: Promise<void>;

  constructor() {
    this.addStarted = new Promise<void>((resolve) => {
      this.markAddStarted = resolve;
    });
    this.addCanFinish = new Promise<void>((resolve) => {
      this.releaseAdd = resolve;
    });
  }

  getSessionId(): Promise<string> {
    return this.inner.getSessionId();
  }

  getItems(limit?: number): Promise<AgentInputItem[]> {
    return this.inner.getItems(limit);
  }

  async addItems(items: AgentInputItem[]): Promise<void> {
    this.markAddStarted();
    await this.addCanFinish;
    await this.inner.addItems(items);
  }

  release(): void {
    this.releaseAdd();
  }

  popItem(): Promise<AgentInputItem | undefined> {
    return this.inner.popItem();
  }

  clearSession(): Promise<void> {
    return this.inner.clearSession();
  }
}

function message(text: string): AgentInputItem {
  return { type: 'message', role: 'user', content: text };
}

function createResumableState<TAgent extends Agent<any, any>>(
  agent: TAgent,
  maxTurns = 3,
) {
  const state = new RunState(new RunContext(), 'initial', agent, maxTurns);
  state._currentTurn = 1;
  state._initialInputGuardrailsCompleted = true;
  state._currentStep = { type: 'next_step_run_again' };
  return state;
}

describe('RunState pending input', () => {
  it('stages immutable input in order and round-trips it', async () => {
    const agent = new Agent({ name: 'pending-input' });
    const state = createResumableState(agent);

    state.addInput('first');
    state.addInput([message('second')]);
    const observed = state.pendingInput;
    observed.push(message('mutated copy'));
    (observed[0] as { content: string }).content = 'changed copy';

    expect(state.pendingInput).toEqual([message('first'), message('second')]);
    const restored = await RunState.fromString(agent, state.toString());
    expect(restored.pendingInput).toEqual([
      message('first'),
      message('second'),
    ]);

    restored.clearPendingInput();
    expect(restored.pendingInput).toEqual([]);
    expect(
      (await RunState.fromString(agent, restored.toString())).pendingInput,
    ).toEqual([]);
  });

  it('defaults older snapshots and rejects pending input under an older schema', async () => {
    const agent = new Agent({ name: 'legacy-pending-input' });
    const state = createResumableState(agent);
    const legacy = state.toJSON() as Record<string, unknown>;
    legacy.$schemaVersion = '1.17';
    delete legacy.pendingInput;

    const restored = await RunState.fromString(agent, JSON.stringify(legacy));
    expect(restored.pendingInput).toEqual([]);

    legacy.pendingInput = [];
    await expect(
      RunState.fromString(agent, JSON.stringify(legacy)),
    ).rejects.toThrow(/does not support pending input/);

    legacy.pendingInput = [message('unsupported')];
    await expect(
      RunState.fromString(agent, JSON.stringify(legacy)),
    ).rejects.toThrow(/does not support pending input/);

    const malformed = state.toJSON() as Record<string, unknown>;
    malformed.pendingInput = ['not an input item'];
    await expect(
      RunState.fromString(agent, JSON.stringify(malformed)),
    ).rejects.toThrow();

    const itemState = createResumableState(agent);
    itemState._generatedItems.push(
      new RunInputItem(message('accepted'), agent, 'input-occurrence'),
    );
    const oldItemSnapshot = itemState.toJSON() as Record<string, unknown>;
    oldItemSnapshot.$schemaVersion = '1.17';
    await expect(
      RunState.fromString(agent, JSON.stringify(oldItemSnapshot)),
    ).rejects.toThrow(/does not support pending input/);

    const acceptedState = createResumableState(agent);
    acceptedState._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [], responseAccepted: true },
    };
    const oldAcceptedSnapshot = acceptedState.toJSON() as Record<
      string,
      unknown
    >;
    oldAcceptedSnapshot.$schemaVersion = '1.17';
    await expect(
      RunState.fromString(agent, JSON.stringify(oldAcceptedSnapshot)),
    ).rejects.toThrow(/does not support pending input/);

    for (const data of [
      { responseAccepted: false },
      { localProcessingStarted: false },
      { localProcessingStarted: true },
    ]) {
      const oldCheckpointSnapshot = createResumableState(
        agent,
      ).toJSON() as Record<string, unknown>;
      oldCheckpointSnapshot.$schemaVersion = '1.17';
      oldCheckpointSnapshot.currentStep = {
        type: 'next_step_interruption',
        data: { interruptions: [], ...data },
      };
      await expect(
        RunState.fromString(agent, JSON.stringify(oldCheckpointSnapshot)),
      ).rejects.toThrow(/does not support pending input/);
    }
  });

  it('rejects terminal and unsupported interrupted states before mutation', () => {
    const approvalCall: protocol.FunctionCallItem = {
      type: 'function_call',
      name: 'approval_tool',
      callId: 'approval-call',
      status: 'completed',
      arguments: '{}',
    };
    const terminalAgent = new Agent({ name: 'terminal' });
    const terminal = new RunState(
      new RunContext(),
      'initial',
      terminalAgent,
      3,
    );
    const terminalBefore = terminal.toString();
    expect(() => terminal.addInput('later')).toThrow(UserError);
    expect(terminal.toString()).toBe(terminalBefore);

    const stoppingAgent = new Agent({
      name: 'stopping',
      toolUseBehavior: 'stop_on_first_tool',
    });
    const interrupted = createResumableState(stoppingAgent);
    const approvalItem = new RunToolApprovalItem(approvalCall, stoppingAgent);
    interrupted._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [approvalItem] },
    };
    const interruptedBefore = interrupted.toString();
    expect(() => interrupted.addInput('later')).toThrow(
      /tool result may end the run/,
    );
    expect(interrupted.toString()).toBe(interruptedBefore);

    const accepted = createResumableState(terminalAgent);
    accepted._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [], responseAccepted: true },
    };
    const acceptedBefore = accepted.toString();
    expect(() => accepted.addInput('later')).toThrow(
      /accepted model response is awaiting local processing/,
    );
    expect(accepted.toString()).toBe(acceptedBefore);

    const exhausted = createResumableState(terminalAgent, 1);
    const exhaustedBefore = exhausted.toString();
    expect(() => exhausted.addInput('later')).toThrow(
      /no remaining model turns/,
    );
    expect(exhausted.toString()).toBe(exhaustedBefore);

    const namespacedAgent = new Agent({
      name: 'namespaced-stopping',
      toolUseBehavior: { stopAtToolNames: ['lookup_account'] },
    });
    const namespacedInterrupted = createResumableState(namespacedAgent);
    const namespacedCall: protocol.FunctionCallItem = {
      ...approvalCall,
      name: 'lookup_account',
      namespace: 'crm',
    };
    namespacedInterrupted._currentStep = {
      type: 'next_step_interruption',
      data: {
        interruptions: [
          new RunToolApprovalItem(namespacedCall, namespacedAgent),
        ],
      },
    };
    const namespacedBefore = namespacedInterrupted.toString();
    expect(namespacedInterrupted.getInterruptions()[0]?.name).toBe(
      'crm.lookup_account',
    );
    expect(() => namespacedInterrupted.addInput('later')).toThrow(
      /tool result may end the run/,
    );
    expect(namespacedInterrupted.toString()).toBe(namespacedBefore);
  });

  it.each(['live', 'restore', 'run_llm_again'] as const)(
    'returns the available nested result across successive approval interruptions (%s)',
    async (mode) => {
      const restore = mode === 'restore';
      const child = new Agent({
        name: 'Child',
        model: new RecordingModel([
          { output: [fakeModelMessage('child result')], usage: new Usage() },
        ]),
      });
      const nested = child.asTool({
        toolName: 'consult',
        toolDescription: 'Consult child.',
      });
      const gated = tool({
        name: 'gated',
        description: 'Requires approval.',
        parameters: z.object({}),
        needsApproval: true,
        execute: async () => 'ok',
      });
      const model = new RecordingModel([
        {
          output: [
            {
              type: 'function_call',
              name: 'consult',
              status: 'completed',
              callId: 'child',
              arguments: '{"input":"hello"}',
            },
            {
              type: 'function_call',
              name: 'gated',
              status: 'completed',
              callId: 'gated',
              arguments: '{}',
            },
            {
              type: 'function_call',
              name: 'gated',
              status: 'completed',
              callId: 'second-gate',
              arguments: '{}',
            },
          ],
          usage: new Usage(),
        },
        { output: [fakeModelMessage('finished')], usage: new Usage() },
      ]);
      const agent = new Agent({
        name: 'Parent',
        model,
        tools: [nested, gated],
        toolUseBehavior: async (_context, results) => {
          const result = results[0];
          expect(result.type).toBe('function_output');
          if (result.type === 'function_output') {
            expect(result.output).toBe('child result');
            expect(result.agentRunResult?.finalOutput).toBe(
              restore ? undefined : 'child result',
            );
          }
          return {
            isFinalOutput: true,
            isInterrupted: undefined,
            finalOutput: 'finished',
          };
        },
      });
      const first = await run<typeof agent, unknown>(agent, 'begin');
      const state = restore
        ? await RunState.fromString(agent, first.state.toString())
        : first.state;
      const firstStep = state._currentStep!;
      expect(interruptedAgentToolRunResults.has(firstStep)).toBe(!restore);
      state.approve(state.getInterruptions()[0]!);
      const pending = await run(agent, state);
      expect(pending.interruptions).toHaveLength(1);
      const pendingStep = pending.state._currentStep!;
      expect(interruptedAgentToolRunResults.has(firstStep)).toBe(false);
      expect(interruptedAgentToolRunResults.has(pendingStep)).toBe(!restore);
      if (mode === 'run_llm_again') agent.toolUseBehavior = 'run_llm_again';
      pending.state.approve(pending.interruptions[0]!);
      expect((await run(agent, pending.state)).finalOutput).toBe('finished');
      expect(interruptedAgentToolRunResults.has(pendingStep)).toBe(false);
      expect(model.calls).toHaveLength(mode === 'run_llm_again' ? 2 : 1);
    },
  );

  function callbackSiblingRun(firstValue: unknown) {
    const first = vi.fn(async () => firstValue);
    const second = vi.fn(async () => ({ total: 3 }));
    const model = new ScriptedModel([
      [
        {
          type: 'function_call',
          name: 'first',
          callId: 'a',
          status: 'completed',
          arguments: '{}',
        },
        {
          type: 'function_call',
          name: 'second',
          callId: 'b',
          status: 'completed',
          arguments: '{}',
        },
      ],
    ]);
    const seen: unknown[] = [];
    const agent = new Agent({
      name: 'Aggregate',
      model,
      tools: [
        tool({
          name: 'first',
          description: 'First result.',
          parameters: z.object({}),
          execute: first,
        }),
        tool({
          name: 'second',
          description: 'Second result.',
          parameters: z.object({}),
          needsApproval: true,
          execute: second,
        }),
      ],
      toolUseBehavior: async (_context, results) => {
        for (const result of results)
          if (result.type === 'function_output') seen.push(result.output);
        const sum = seen.reduce<number>(
          (total, value) =>
            total +
            (typeof value === 'object' && value !== null && 'total' in value
              ? Number(value.total)
              : 0),
          0,
        );
        return {
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: String(sum),
        };
      },
    });
    return { agent, model, first, second, seen };
  }

  it.each(['live', 'serialized'] as const)(
    'preserves object values for a callback on %s approval resume',
    async (mode) => {
      const { agent, model, first, second, seen } = callbackSiblingRun({
        total: 2,
      });
      const paused = await run<typeof agent, unknown>(agent, 'aggregate');
      const checkpoint = JSON.parse(paused.state.toString());
      expect(checkpoint.$schemaVersion).toBe('1.23');

      const state =
        mode === 'live'
          ? paused.state
          : await RunState.fromString(agent, JSON.stringify(checkpoint));
      state.approve(state.getInterruptions()[0]!);
      expect((await run(agent, state)).finalOutput).toBe('5');
      expect(seen).toEqual([{ total: 2 }, { total: 3 }]);
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it('requires the completed local tool before running an approved sibling for a callback', async () => {
    const { agent, first, second, seen } = callbackSiblingRun({ total: 2 });
    const firstTool = agent.tools[0];
    if (
      firstTool.type !== 'function' ||
      typeof agent.toolUseBehavior !== 'function'
    ) {
      throw new Error('Expected a function tool and a callback.');
    }
    const callback = vi.fn(agent.toolUseBehavior);
    agent.toolUseBehavior = callback;
    let enabled = true;
    firstTool.isEnabled = async () => enabled;
    const paused = await run(agent, 'aggregate');
    const snapshot = paused.state.toString();

    enabled = false;
    const disabled = await RunState.fromString(agent, snapshot);
    disabled.approve(disabled.getInterruptions()[0]!);
    await expect(run(agent, disabled)).rejects.toThrow(
      /original function tool is unavailable/,
    );
    expect(second).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();

    enabled = true;
    const restored = await RunState.fromString(agent, snapshot);
    restored.approve(restored.getInterruptions()[0]!);
    expect((await run(agent, restored)).finalOutput).toBe('5');
    expect(callback.mock.calls[0][1][0].tool).toBe(firstTool);
    expect(seen).toEqual([{ total: 2 }, { total: 3 }]);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it.each([
    'actual string',
    'legacy 1.23',
    'legacy 1.24',
    'display only',
  ] as const)(
    'distinguishes a callback result saved as %s before executing an approved sibling',
    async (kind) => {
      const value =
        kind === 'display only' ? new Uint8Array([1, 2]) : '{"total":2}';
      const { agent, model, first, second, seen } = callbackSiblingRun(value);
      const paused = await run<typeof agent, unknown>(agent, 'aggregate');
      if (kind === 'legacy 1.24') {
        paused.state.usage.inputTokensDetails = [{ provider: 'rich' }];
      }
      const snapshot = JSON.parse(paused.state.toString());
      expect(snapshot.$schemaVersion).toBe('1.25');
      if (kind === 'legacy 1.23' || kind === 'legacy 1.24') {
        snapshot.$schemaVersion = kind === 'legacy 1.23' ? '1.23' : '1.24';
        await expect(
          RunState.fromString(agent, JSON.stringify(snapshot)),
        ).rejects.toThrow(/does not support callback output provenance/);
        for (const item of snapshot.generatedItems)
          delete item.callbackOutputFormat;
      }
      const copy = await RunState.fromString(agent, JSON.stringify(snapshot));
      const state = await RunState.fromString(agent, copy.toString());
      state.approve(state.getInterruptions()[0]!);
      if (kind === 'actual string') {
        expect((await run(agent, state)).finalOutput).toBe('3');
        expect(seen).toEqual([value, { total: 3 }]);
      } else {
        await expect(run(agent, state)).rejects.toThrow(
          /original live RunState/,
        );
        expect(second).not.toHaveBeenCalled();
        expect(seen).toEqual([]);
        paused.state.approve(paused.interruptions[0]!);
        await run(agent, paused.state);
        expect(seen[0]).toBe(value);
      }
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it('uses schema 1.25 for a parent whose interrupted child needs callback output provenance', async () => {
    const { agent: child } = callbackSiblingRun('submitted');
    const parent = new Agent({
      name: 'Parent',
      model: new ScriptedModel([
        [
          {
            type: 'function_call',
            name: 'aggregate',
            callId: 'child',
            status: 'completed',
            arguments: '{"input":"aggregate"}',
          },
        ],
      ]),
      tools: [
        child.asTool({
          toolName: 'aggregate',
          toolDescription: 'Aggregate results.',
        }),
      ],
    });
    const paused = await run(parent, 'start');
    expect(paused.interruptions).toHaveLength(1);
    const snapshot = paused.state.toJSON();
    expect(
      Object.values(snapshot.pendingAgentToolRuns).map(
        (state) => JSON.parse(state).$schemaVersion,
      ),
    ).toEqual(['1.25']);
    expect(snapshot.$schemaVersion).toBe('1.25');
  });

  it('accepts input when an incomplete sibling prevents a completed named stop', async () => {
    const controller = new AbortController();
    const named = vi.fn(async () => 'named result');
    const gated = vi.fn(async () => 'approved');
    const cancelled = vi.fn(async () => {
      controller.abort(new Error('stop this attempt'));
      throw controller.signal.reason;
    });
    const model = new ScriptedModel([
      ['named', 'gated', 'cancelled'].map((name) => ({
        type: 'function_call' as const,
        name,
        callId: name,
        status: 'completed' as const,
        arguments: '{}',
      })),
      [fakeModelMessage('received follow-up')],
    ]);
    const agent = new Agent({
      name: 'Named stop',
      model,
      toolUseBehavior: { stopAtToolNames: ['named'] },
      tools: [
        tool({
          name: 'named',
          description: 'Named result.',
          parameters: z.object({}),
          execute: named,
        }),
        tool({
          name: 'gated',
          description: 'Requires approval.',
          parameters: z.object({}),
          execute: gated,
          needsApproval: true,
        }),
        tool({
          name: 'cancelled',
          description: 'Cancels the attempt.',
          parameters: z.object({}),
          execute: cancelled,
        }),
      ],
    });
    const state = new RunState(new RunContext(), 'start', agent, 4);
    const runner = new Runner({
      toolExecution: { maxFunctionToolConcurrency: 1 },
    });
    await expect(
      runner.run(agent, state, { signal: controller.signal }),
    ).rejects.toThrow('stop this attempt');
    expect(state.getInterruptions()).toHaveLength(1);
    state.addInput('follow-up');
    state.approve(state.getInterruptions()[0]!);
    expect((await runner.run(agent, state)).finalOutput).toBe(
      'received follow-up',
    );
    expect(model.calls[1].request.input).toContainEqual(
      expect.objectContaining({ role: 'user', content: 'follow-up' }),
    );
    expect(named).toHaveBeenCalledTimes(1);
    expect(gated).toHaveBeenCalledTimes(1);
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('passes only current results in call order when an earlier invocation is repeated', async () => {
    const done = vi.fn(async () => ({ submitted: true }));
    const submit = tool({
      name: 'submit',
      description: 'Submit.',
      parameters: z.object({}),
      execute: done,
    });
    const notify = tool({
      name: 'notify',
      description: 'Notify.',
      parameters: z.object({}),
      needsApproval: true,
      execute: vi.fn(),
    });
    const call = (name: string, callId: string): protocol.FunctionCallItem => ({
      type: 'function_call',
      name,
      callId,
      status: 'completed',
      arguments: '{}',
    });
    const previous = call('submit', 'prior-turn');
    const model = new RecordingModel([
      { output: [previous], usage: new Usage() },
      {
        output: [previous, call('notify', 'gated'), call('submit', 'current')],
        usage: new Usage(),
      },
    ]);
    const seen: unknown[][] = [];
    const agent = new Agent({
      name: 'Submitter',
      model,
      tools: [submit, notify],
      toolUseBehavior: async (_context, results) => {
        const outputs = results.flatMap((result) =>
          result.type === 'function_output'
            ? [[result.runItem.callId, result.output]]
            : [],
        );
        seen.push(outputs);
        return seen.length === 1
          ? { isFinalOutput: false, isInterrupted: undefined }
          : {
              isFinalOutput: true,
              isInterrupted: undefined,
              finalOutput: 'finished',
            };
      },
    });
    const first = await run(agent, 'submit');
    first.state.reject(first.interruptions[0]!, { message: 'declined' });
    const completed = await run(agent, first.state);
    expect(completed.finalOutput).toBe('finished');
    expect(seen).toEqual([
      [['prior-turn', { submitted: true }]],
      [
        ['gated', 'declined'],
        ['current', { submitted: true }],
      ],
    ]);
    expect(done).toHaveBeenCalledTimes(2);
    expect(model.calls).toHaveLength(2);
  });

  function approvalWithHandoff(failure?: 'tool' | 'handoff' | 'filter') {
    function failAt(stage: string) {
      if (stage === failure) throw new Error('dispatch failed');
    }
    const execute = vi.fn(async ({ report }: { report: string }) => {
      failAt('tool');
      return report;
    });
    const generate = tool({
      name: 'generate',
      description: 'Generate a report.',
      parameters: z.object({ report: z.string() }),
      needsApproval: true,
      errorFunction: null,
      execute,
    });
    const targetModel = new ScriptedModel([[assistantMessage('received')]]);
    const target = new Agent({ name: 'Delegate', model: targetModel });
    const transfer = handoff(target, {
      onHandoff: () => failAt('handoff'),
      inputFilter: (data) => {
        failAt('filter');
        return data;
      },
    });
    const source = new Agent({
      name: 'Source',
      model: new ScriptedModel([
        [
          functionCall(
            generate.name,
            { report: 'original' },
            { callId: 'report' },
          ),
          functionCall(transfer.toolName, {}, { callId: 'transfer' }),
        ],
      ]),
      tools: [generate],
      handoffs: [transfer],
      toolUseBehavior: 'stop_on_first_tool',
    });
    return { source, target, targetModel, execute };
  }

  it.each([
    { behavior: 'stop_on_first_tool', stream: false },
    { behavior: 'stop_on_first_tool', stream: true },
    { behavior: 'named', stream: false },
    { behavior: 'callback', stream: false },
  ])(
    'stages input before approval when a handoff precedes $behavior (stream=$stream)',
    async ({ behavior, stream }) => {
      const { source, target, targetModel, execute } = approvalWithHandoff();
      const finalize = vi.fn(() => ({
        isFinalOutput: true as const,
        isInterrupted: undefined,
        finalOutput: 'stopped',
      }));
      if (behavior === 'named')
        source.toolUseBehavior = { stopAtToolNames: ['generate'] };
      if (behavior === 'callback') source.toolUseBehavior = finalize;

      const paused = await run(source, 'start');
      paused.state.addInput('Summarize briefly.');
      const state = await RunState.fromString(source, paused.state.toString());
      expect(execute).not.toHaveBeenCalled();
      const [approval] = state.getInterruptions();
      expect(approval.rawItem).toMatchObject({
        arguments: '{"report":"original"}',
      });
      state.approve(approval);
      const result = stream
        ? await run(source, state, { stream: true })
        : await run(source, state);
      if ('completed' in result) await result.completed;
      expect(finalize).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0][0]).toEqual({ report: 'original' });
      expect(result.lastAgent).toBe(target);
      expect(result.finalOutput).toBe('received');
      expect(result.state.pendingInput).toEqual([]);
      expect(targetModel.calls).toHaveLength(1);
      const input = targetModel.calls[0].request.input;
      expect(
        Array.isArray(input) &&
          input.filter(
            (item) =>
              item.type === 'message' &&
              item.role === 'user' &&
              item.content === 'Summarize briefly.',
          ),
      ).toHaveLength(1);
    },
  );

  it.each(['tool', 'handoff', 'filter'] as const)(
    'preserves staged input after a %s failure leaves an approval step in place',
    async (failure) => {
      const { source } = approvalWithHandoff(failure);
      const { state, interruptions } = await run(source, 'start');
      state.addInput('before approval');
      state.approve(interruptions[0]);
      await expect(run(source, state)).rejects.toThrow(/dispatch failed/);
      const before = state.toString();
      expect(() => state.addInput('late')).toThrow(
        /tool result may end the run/,
      );
      expect(state.pendingInput).toEqual([message('before approval')]);
      expect(state.toString()).toBe(before);
    },
  );

  it('keeps input for the parent handoff while a child approval is pending', async () => {
    const {
      source: child,
      targetModel: childModel,
      execute,
    } = approvalWithHandoff();
    const targetModel = new ScriptedModel([[assistantMessage('done')]]);
    const target = new Agent({ name: 'ParentDelegate', model: targetModel });
    const transfer = handoff(target);
    const parent = new Agent({
      name: 'Parent',
      model: new ScriptedModel([
        [
          functionCall('child', { input: 'start' }, { callId: 'nested' }),
          functionCall(transfer.toolName, {}, { callId: 'parent-transfer' }),
        ],
      ]),
      tools: [
        child.asTool({
          toolName: 'child',
          toolDescription: 'Generate a report.',
        }),
      ],
      handoffs: [transfer],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const paused = await run(parent, 'start');
    const state = await RunState.fromString(parent, paused.state.toString());
    state.addInput('parent only');
    state.approve(state.getInterruptions()[0]);
    const result = await run(parent, state);
    expect(execute).toHaveBeenCalledOnce();
    expect(result.lastAgent).toBe(target);
    expect(childModel.calls[0].request.input).not.toContainEqual(
      message('parent only'),
    );
    expect(targetModel.calls[0].request.input).toContainEqual(
      message('parent only'),
    );
  });

  it('ignores a completed handoff replay when checking a pending stop', async () => {
    const transfer = handoff(new Agent({ name: 'Delegate' }), {
      onHandoff: () => {
        throw new Error('unavailable');
      },
      errorFunction: () => 'stay here',
    });
    const call = () =>
      functionCall(transfer.toolName, {}, { callId: 'transfer' });
    const model = new ScriptedModel([
      [call(), functionCall('submit', {}, { callId: 'first' })],
      [call(), functionCall('submit', {}, { callId: 'second' })],
    ]);
    const source = new Agent({
      name: 'Source',
      model,
      tools: [
        tool({
          name: 'submit',
          description: 'Submit.',
          parameters: z.object({}),
          needsApproval: true,
          execute: async () => 'done',
        }),
      ],
      handoffs: [transfer],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const { state, interruptions } = await run(source, 'start');
    state.addInput('follow-up');
    state.approve(interruptions[0]);
    const next = await run(source, state);
    expect(model.calls[1].request.input).toContainEqual(message('follow-up'));
    expect(next.interruptions).toHaveLength(1);
    expect(() => next.state.addInput('late')).toThrow(
      /tool result may end the run/,
    );
    next.state.approve(next.interruptions[0]);
    expect((await run(source, next.state)).finalOutput).toBe('done');
  });

  it.each([false, true])(
    'uses a completed named stop on approval resume (handoff=%s)',
    async (withHandoff) => {
      const execute = vi.fn(async () => 'submitted');
      const notifyManager = vi.fn(async () => 'notified');
      const submit = tool({
        name: 'submit',
        description: 'Submit.',
        parameters: z.object({}),
        execute,
      });
      const notify = tool({
        name: 'notify',
        description: 'Notify.',
        parameters: z.object({}),
        needsApproval: true,
        execute: notifyManager,
      });
      const call = (name: string): protocol.FunctionCallItem => ({
        type: 'function_call',
        name,
        callId: name,
        status: 'completed',
        arguments: '{}',
      });
      const delegate = new Agent({ name: 'Delegate' });
      const transfer = handoff(delegate);
      const model = new RecordingModel([
        {
          output: [
            call('submit'),
            call('notify'),
            ...(withHandoff ? [call(transfer.toolName)] : []),
          ],
          usage: new Usage(),
        },
        { output: [fakeModelMessage('received')], usage: new Usage() },
      ]);
      delegate.model = model;
      const agent = new Agent({
        name: 'Submitter',
        model,
        tools: [submit, notify],
        handoffs: [transfer],
        toolUseBehavior: { stopAtToolNames: ['submit'] },
      });
      const first = await run(agent, 'submit');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(notifyManager).not.toHaveBeenCalled();
      const state = await RunState.fromString(agent, first.state.toString());
      if (withHandoff) {
        state.addInput('follow-up');
        state.reject(state.getInterruptions()[0]!);
      } else {
        expect(() => state.addInput('follow-up')).toThrow(
          /tool result may end the run/,
        );
        expect(state.pendingInput).toEqual([]);
        state.approve(state.getInterruptions()[0]!);
      }
      const result = await run(agent, state);
      expect(result.finalOutput).toBe(withHandoff ? 'received' : 'submitted');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(notifyManager).toHaveBeenCalledTimes(withHandoff ? 0 : 1);
      expect(model.calls).toHaveLength(withHandoff ? 2 : 1);
      if (withHandoff) {
        expect(result.lastAgent).toBe(delegate);
        expect(model.requests[1]?.input).toContainEqual(message('follow-up'));
      }
    },
  );

  it('delivers input staged before completed named stops were checked on admission', async () => {
    const call = (name: string): protocol.FunctionCallItem => ({
      type: 'function_call',
      name,
      callId: name,
      status: 'completed',
      arguments: '{}',
    });
    const model = new RecordingModel([
      { output: [call('submit'), call('notify')], usage: new Usage() },
      { output: [fakeModelMessage('heard')], usage: new Usage() },
    ]);
    const agent = new Agent({
      name: 'Split turn',
      model,
      toolUseBehavior: { stopAtToolNames: ['submit'] },
      tools: ['submit', 'notify'].map((name) =>
        tool({
          name,
          description: name,
          needsApproval: name === 'notify',
          parameters: z.object({}),
          execute: async () => name,
        }),
      ),
    });
    const first = await run(agent, 'submit');
    // v0.21.0 accepted addInput at this checkpoint because only notify needed approval.
    const snapshot = {
      ...first.state.toJSON(),
      pendingInput: [message('follow-up')],
    };
    const restored = await RunState.fromString(agent, JSON.stringify(snapshot));
    restored.approve(restored.getInterruptions()[0]!);
    const result = await run(agent, restored);
    expect(result.finalOutput).toBe('heard');
    expect(model.requests[1]?.input).toContainEqual(message('follow-up'));
    expect(restored.pendingInput).toEqual([]);
  });

  it('admits staged input after an approved tool output', async () => {
    const execute = vi.fn(async () => 'approved result');
    const approvalTool = tool({
      name: 'approval_tool',
      description: 'Requires approval.',
      parameters: z.object({}).strict(),
      needsApproval: true,
      execute,
    });
    const functionCall: protocol.FunctionCallItem = {
      type: 'function_call',
      name: 'approval_tool',
      callId: 'approval-call',
      status: 'completed',
      arguments: '{}',
    };
    const model = new RecordingModel([
      { output: [functionCall], usage: new Usage() },
      { output: [fakeModelMessage('done')], usage: new Usage() },
    ]);
    const agent = new Agent({
      name: 'approval-pending-input',
      model,
      tools: [approvalTool],
    });
    const session = new MemorySession();

    const first = await run(agent, 'initial', { session, maxTurns: 2 });
    const approval = first.interruptions[0];
    expect(approval).toBeDefined();
    expect(first.state._currentTurn).toBe(1);
    expect(first.state._currentTurnInProgress).toBe(true);
    first.state.addInput('follow-up');
    first.state.approve(approval!);

    const completed = await new Runner().run(agent, first.state, { session });
    const secondInput = model.requests[1]?.input as AgentInputItem[];
    const resultIndex = secondInput.findIndex(
      (item) => item.type === 'function_call_result',
    );
    const pendingIndex = secondInput.findIndex(
      (item) =>
        item.type === 'message' &&
        item.role === 'user' &&
        item.content === 'follow-up',
    );

    expect(resultIndex).toBeGreaterThanOrEqual(0);
    expect(pendingIndex).toBeGreaterThan(resultIndex);
    expect(completed.state.pendingInput).toEqual([]);
    const admitted = completed.newItems.filter(
      (item): item is RunInputItem => item instanceof RunInputItem,
    );
    expect(admitted).toHaveLength(1);
    expect(admitted[0]?.rawItem).toEqual(message('follow-up'));
    expect(admitted[0]?.inputId).toBeTruthy();
    const restored = await RunState.fromString(
      agent,
      completed.state.toString(),
    );
    const restoredAdmission = restored._generatedItems.find(
      (item): item is RunInputItem => item instanceof RunInputItem,
    );
    expect(restoredAdmission?.inputId).toBe(admitted[0]?.inputId);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(
      (await session.getItems()).filter(
        (item) => item.type === 'message' && item.content === 'follow-up',
      ),
    ).toHaveLength(1);
  });

  it('keeps admitted input out of output-only views', async () => {
    const model = new RecordingModel([
      { output: [fakeModelRefusal('refused')], usage: new Usage() },
    ]);
    const agent = new Agent({ name: 'pending-output-view', model });
    const state = createResumableState(agent);
    state.addInput('follow-up');
    let errorHandlerOutput: AgentInputItem[] | undefined;
    let guardrailOutput: AgentInputItem[] | undefined;
    const runner = new Runner({
      outputGuardrails: [
        {
          name: 'capture-output',
          execute: async ({ details }) => {
            guardrailOutput = details?.output;
            return { tripwireTriggered: false, outputInfo: {} };
          },
        },
      ],
    });

    const result = await runner.run(agent, state, {
      errorHandlers: {
        modelRefusal: ({ runData }) => {
          errorHandlerOutput = runData.output;
          return { finalOutput: 'handled refusal' };
        },
      },
    });

    expect(result.history).toContainEqual(message('follow-up'));
    expect(
      result.newItems.some(
        (item) =>
          item instanceof RunInputItem &&
          item.rawItem.type === 'message' &&
          item.rawItem.role === 'user' &&
          item.rawItem.content === 'follow-up',
      ),
    ).toBe(true);
    for (const output of [result.output, errorHandlerOutput, guardrailOutput]) {
      expect(output).toBeDefined();
      expect(output).not.toContainEqual(message('follow-up'));
    }
    expect(result.output).toContainEqual(fakeModelRefusal('refused'));
  });

  it('keeps staged input pending until an approval is resolved', async () => {
    const execute = vi.fn(async () => 'approved result');
    const approvalTool = tool({
      name: 'approval_tool',
      description: 'Requires approval.',
      parameters: z.object({}).strict(),
      needsApproval: true,
      execute,
    });
    const functionCall: protocol.FunctionCallItem = {
      type: 'function_call',
      name: 'approval_tool',
      callId: 'approval-call',
      status: 'completed',
      arguments: '{}',
    };
    const model = new RecordingModel([
      { output: [functionCall], usage: new Usage() },
      { output: [fakeModelMessage('done')], usage: new Usage() },
    ]);
    const agent = new Agent({
      name: 'unresolved-approval-pending-input',
      model,
      tools: [approvalTool],
    });
    const runner = new Runner();

    const first = await runner.run(agent, 'initial');
    first.state.addInput('wait for approval');
    const stillInterrupted = await runner.run(agent, first.state);

    expect(stillInterrupted.interruptions).toHaveLength(1);
    expect(first.state.pendingInput).toEqual([message('wait for approval')]);
    expect(model.requests).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();

    first.state.approve(first.state.getInterruptions()[0]!);
    const completed = await runner.run(agent, first.state);
    expect(completed.finalOutput).toBe('done');
    expect(first.state.pendingInput).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('runs guardrails before admission and retries staged input', async () => {
    const model = new RecordingModel([
      { output: [fakeModelMessage('done')], usage: new Usage() },
    ]);
    const agent = new Agent({ name: 'guarded-pending-input', model });
    const state = createResumableState(agent);
    state.addInput('guard me');
    const guardrail = vi
      .fn()
      .mockResolvedValueOnce({
        tripwireTriggered: true,
        outputInfo: { reason: 'blocked' },
      })
      .mockResolvedValueOnce({ tripwireTriggered: false, outputInfo: {} });
    const runner = new Runner({
      inputGuardrails: [
        {
          name: 'pending-guardrail',
          runInParallel: false,
          execute: guardrail,
        },
      ],
    });

    await expect(runner.run(agent, state)).rejects.toBeInstanceOf(
      InputGuardrailTripwireTriggered,
    );
    expect(model.requests).toHaveLength(0);
    expect(state.pendingInput).toEqual([message('guard me')]);
    expect(state._generatedItems).toHaveLength(0);
    expect(state._currentTurn).toBe(1);

    const completed = await runner.run(agent, state);
    expect(completed.finalOutput).toBe('done');
    expect(model.requests).toHaveLength(1);
    expect(state.pendingInput).toEqual([]);
    expect(guardrail).toHaveBeenCalledTimes(2);
    expect(guardrail.mock.calls[0]?.[0].input).toEqual([message('guard me')]);
  });

  it('runs default staged-input guardrails in parallel with the model', async () => {
    let releaseGuardrail!: () => void;
    let markGuardrailStarted!: () => void;
    let markModelStarted!: () => void;
    const guardrailCanFinish = new Promise<void>((resolve) => {
      releaseGuardrail = resolve;
    });
    const guardrailStarted = new Promise<void>((resolve) => {
      markGuardrailStarted = resolve;
    });
    const modelStarted = new Promise<void>((resolve) => {
      markModelStarted = resolve;
    });
    let guardrailCompleted = false;
    const guardrail = vi.fn(async () => {
      markGuardrailStarted();
      await guardrailCanFinish;
      guardrailCompleted = true;
      return { tripwireTriggered: false, outputInfo: {} };
    });

    const agent = new Agent({
      name: 'parallel-pending-guardrail',
      model: new ScriptedModel([
        modelResponder(() => {
          expect(guardrailCompleted).toBe(false);
          markModelStarted();
          return {
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          };
        }),
      ]),
    });
    const state = createResumableState(agent);
    state.addInput('guard in parallel');
    const runner = new Runner({
      inputGuardrails: [{ name: 'pending-guardrail', execute: guardrail }],
    });

    const runPromise = runner.run(agent, state);
    await guardrailStarted;
    await modelStarted;
    expect(guardrailCompleted).toBe(false);
    expect(guardrail).toHaveBeenCalledWith(
      expect.objectContaining({ input: [message('guard in parallel')] }),
    );

    releaseGuardrail();
    const completed = await runPromise;
    expect(completed.finalOutput).toBe('done');
    expect(state.pendingInput).toEqual([]);
  });

  it.each([
    { label: 'non-streaming', stream: false },
    { label: 'streaming', stream: true },
  ])(
    'keeps local staged input pending after a late parallel guardrail failure in a $label run',
    async ({ stream }) => {
      let markFirstModelStarted!: () => void;
      const firstModelStarted = new Promise<void>((resolve) => {
        markFirstModelStarted = resolve;
      });
      let modelCalls = 0;
      const nextResponse = (): ModelResponse => {
        modelCalls += 1;
        if (modelCalls === 1) {
          markFirstModelStarted();
        }
        return {
          output: [fakeModelMessage(modelCalls === 1 ? 'blocked' : 'done')],
          usage: new Usage(),
          responseId: `local-guardrail-${modelCalls}`,
        };
      };
      const nextStep = () =>
        stream
          ? modelStreamResponder(() => {
              const response = nextResponse();
              return [
                {
                  type: 'response_done',
                  response: {
                    id: response.responseId,
                    usage: {
                      requests: response.usage.requests,
                      inputTokens: response.usage.inputTokens,
                      outputTokens: response.usage.outputTokens,
                      totalTokens: response.usage.totalTokens,
                    },
                    output: response.output,
                  },
                } as protocol.StreamEvent,
              ];
            })
          : modelResponder(() => nextResponse());
      const model = new ScriptedModel([nextStep(), nextStep()]);
      const guardrail = vi
        .fn(async () => ({ tripwireTriggered: false, outputInfo: {} }))
        .mockImplementationOnce(async () => {
          await firstModelStarted;
          return {
            tripwireTriggered: true,
            outputInfo: { reason: 'blocked after model start' },
          };
        });
      const agent = new Agent({ name: 'local-late-guardrail', model });
      const state = createResumableState(agent);
      state.addInput('guard local staged input');
      const session = new MemorySession();
      const runner = new Runner({
        inputGuardrails: [{ name: 'pending-guardrail', execute: guardrail }],
      });

      if (stream) {
        const failed = await runner.run(agent, state, {
          session,
          stream: true,
        });
        await expect(failed.completed).rejects.toBeInstanceOf(
          InputGuardrailTripwireTriggered,
        );
      } else {
        await expect(
          runner.run(agent, state, { session }),
        ).rejects.toBeInstanceOf(InputGuardrailTripwireTriggered);
      }

      expect(model.calls).toHaveLength(1);
      expect(guardrail).toHaveBeenCalledTimes(1);
      expect(state.pendingInput).toEqual([message('guard local staged input')]);
      expect(
        state._generatedItems.filter((item) => item instanceof RunInputItem),
      ).toHaveLength(0);
      expect(await session.getItems()).toEqual([]);

      if (stream) {
        const completed = await runner.run(agent, state, {
          session,
          stream: true,
        });
        await completed.completed;
      } else {
        await runner.run(agent, state, { session });
      }

      expect(modelCalls).toBe(2);
      expect(guardrail).toHaveBeenCalledTimes(2);
      expect(state.pendingInput).toEqual([]);
      expect(
        state._generatedItems.filter((item) => item instanceof RunInputItem),
      ).toHaveLength(1);
      expect(await session.getItems()).toEqual([
        message('guard local staged input'),
        fakeModelMessage('done'),
      ]);
    },
  );

  it('commits local staged input after a parallel guardrail succeeds following model failure', async () => {
    let releaseGuardrail!: () => void;
    let markModelFailed!: () => void;
    const guardrailCanFinish = new Promise<void>((resolve) => {
      releaseGuardrail = resolve;
    });
    const modelFailed = new Promise<void>((resolve) => {
      markModelFailed = resolve;
    });
    const model = new ScriptedModel([
      modelResponder(() => {
        markModelFailed();
        throw new Error('model failed before guardrail completion');
      }),
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const guardrail = vi.fn(async () => {
      await guardrailCanFinish;
      return { tripwireTriggered: false, outputInfo: {} };
    });
    const agent = new Agent({ name: 'guardrail-after-model-failure', model });
    const state = createResumableState(agent);
    state.addInput('persist after guardrail success');
    const session = new MemorySession();
    const runner = new Runner({
      inputGuardrails: [{ name: 'pending-guardrail', execute: guardrail }],
    });
    let runSettled = false;

    const running = runner.run(agent, state, { session }).finally(() => {
      runSettled = true;
    });
    await modelFailed;
    await Promise.resolve();

    expect(runSettled).toBe(false);
    expect(state.pendingInput).toEqual([
      message('persist after guardrail success'),
    ]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(0);
    expect(await session.getItems()).toEqual([]);

    releaseGuardrail();
    await expect(running).rejects.toThrow(
      'model failed before guardrail completion',
    );
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
    expect(await session.getItems()).toEqual([
      message('persist after guardrail success'),
    ]);

    const completed = await runner.run(agent, state, { session });
    expect(completed.finalOutput).toBe('done');
    expect(model.calls).toHaveLength(2);
    expect(guardrail).toHaveBeenCalledTimes(1);
    expect(await session.getItems()).toEqual([
      message('persist after guardrail success'),
      fakeModelMessage('done'),
    ]);
  });

  it('prefers a parallel staged-input guardrail failure over a model refusal handler', async () => {
    let releaseGuardrail!: () => void;
    let markModelFailed!: () => void;
    const guardrailCanFinish = new Promise<void>((resolve) => {
      releaseGuardrail = resolve;
    });
    const modelFailed = new Promise<void>((resolve) => {
      markModelFailed = resolve;
    });
    const guardrail = vi.fn(async () => {
      await guardrailCanFinish;
      return {
        tripwireTriggered: true,
        outputInfo: { reason: 'blocked after model failure' },
      };
    });
    const model = new ScriptedModel([
      modelResponder(() => {
        markModelFailed();
        throw new ModelRefusalError('refused before guardrail completion');
      }),
    ]);
    const agent = new Agent({ name: 'guardrail-before-refusal', model });
    const state = createResumableState(agent);
    state.addInput('guard before fallback');
    const refusalHandler = vi.fn(() => ({ finalOutput: 'fallback' }));
    const runner = new Runner({
      inputGuardrails: [{ name: 'pending-guardrail', execute: guardrail }],
    });
    let runSettled = false;

    const running = runner
      .run(agent, state, {
        errorHandlers: { modelRefusal: refusalHandler },
      })
      .finally(() => {
        runSettled = true;
      });
    await modelFailed;
    await Promise.resolve();

    expect(runSettled).toBe(false);
    expect(refusalHandler).not.toHaveBeenCalled();

    releaseGuardrail();
    await expect(running).rejects.toBeInstanceOf(
      InputGuardrailTripwireTriggered,
    );
    expect(refusalHandler).not.toHaveBeenCalled();
    expect(state.pendingInput).toEqual([message('guard before fallback')]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(0);
  });

  it('fails closed after a late non-streaming staged-input guardrail failure', async () => {
    let releaseGuardrail!: () => void;
    const guardrailCanFinish = new Promise<void>((resolve) => {
      releaseGuardrail = resolve;
    });
    const execute = vi.fn(async () => 'must not run');
    const guardedTool = tool({
      name: 'guarded_tool',
      description: 'Must not run after a guardrail failure.',
      parameters: z.object({}).strict(),
      execute,
    });
    const functionCall: protocol.FunctionCallItem = {
      type: 'function_call',
      name: 'guarded_tool',
      callId: 'guarded-call',
      status: 'completed',
      arguments: '{}',
    };
    const model = new RecordingModel([
      {
        output: [functionCall],
        usage: new Usage(),
        responseId: 'guarded-accepted-response',
      },
    ]);
    const agent = new Agent({
      name: 'late-guardrail-accepted-response',
      model,
      tools: [guardedTool],
    });
    const state = createResumableState(agent);
    state.setConversationContext('late-guardrail-conversation');
    state.addInput('guard accepted response');
    const runner = new Runner({
      inputGuardrails: [
        {
          name: 'pending-guardrail',
          execute: async () => {
            await guardrailCanFinish;
            return {
              tripwireTriggered: true,
              outputInfo: { reason: 'reject accepted response' },
            };
          },
        },
      ],
    });

    const running = runner.run(agent, state, {
      conversationId: 'late-guardrail-conversation',
    });
    await vi.waitFor(() => {
      expect(state._lastProcessedResponse).toBeDefined();
    });
    releaseGuardrail();

    await expect(running).rejects.toBeInstanceOf(
      InputGuardrailTripwireTriggered,
    );
    expect(state.pendingInput).toEqual([]);
    expect(state._lastProcessedResponse).toBeUndefined();
    expect(state._currentStep).toMatchObject({
      type: 'next_step_interruption',
      data: { responseAccepted: true },
    });

    const restored = await RunState.fromString(agent, state.toString());
    await expect(
      runner.run(agent, restored, {
        conversationId: 'late-guardrail-conversation',
      }),
    ).rejects.toThrow(/accepted model response could not be processed/i);
    expect(model.requests).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('persists local admission once before a failed model request', async () => {
    const model = new FailOnceModel({
      output: [fakeModelMessage('done')],
      usage: new Usage(),
    });
    const agent = new Agent({ name: 'local-failure', model });
    const state = createResumableState(agent);
    state.addInput('durable local input');
    const session = new MemorySession();
    const runner = new Runner();

    await expect(runner.run(agent, state, { session })).rejects.toThrow(
      'model request failed',
    );
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
    expect(await session.getItems()).toEqual([message('durable local input')]);

    const completed = await runner.run(agent, state, { session });
    expect(completed.finalOutput).toBe('done');
    expect(await session.getItems()).toEqual([
      message('durable local input'),
      fakeModelMessage('done'),
    ]);
    const retryInput = model.requests[1]?.input as AgentInputItem[];
    expect(
      retryInput.filter(
        (item) =>
          item.type === 'message' && item.content === 'durable local input',
      ),
    ).toHaveLength(1);
  });

  it.each([
    { label: 'non-streaming', stream: false },
    { label: 'streaming', stream: true },
  ])(
    'retries a failed local admission write before the $label model request',
    async ({ stream }) => {
      const session = new FailOnceSession();
      const response: ModelResponse = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const step = stream
        ? modelStreamResponder(() => {
            expect(session.addAttempts).toBe(2);
            return [
              {
                type: 'response_done',
                response: {
                  id: 'response-local-session-retry',
                  usage: {
                    requests: response.usage.requests,
                    inputTokens: response.usage.inputTokens,
                    outputTokens: response.usage.outputTokens,
                    totalTokens: response.usage.totalTokens,
                  },
                  output: response.output,
                },
              } as protocol.StreamEvent,
            ];
          })
        : modelResponder(() => {
            expect(session.addAttempts).toBe(2);
            return response;
          });
      const model = new ScriptedModel([step]);
      const agent = new Agent({ name: 'local-session-retry', model });
      const state = createResumableState(agent);
      state.addInput('retry durable input');
      const runner = new Runner();

      if (stream) {
        const failed = await runner.run(agent, state, {
          session,
          stream: true,
        });
        await expect(failed.completed).rejects.toThrow('session write failed');
      } else {
        await expect(runner.run(agent, state, { session })).rejects.toThrow(
          'session write failed',
        );
      }

      expect(model.calls).toHaveLength(0);
      expect(session.addAttempts).toBe(1);
      expect(state.pendingInput).toEqual([]);
      expect(
        state._generatedItems.filter((item) => item instanceof RunInputItem),
      ).toHaveLength(1);

      if (stream) {
        const completed = await runner.run(agent, state, {
          session,
          stream: true,
        });
        await completed.completed;
        expect(completed.finalOutput).toBe('done');
      } else {
        const completed = await runner.run(agent, state, { session });
        expect(completed.finalOutput).toBe('done');
      }

      expect(model.calls).toHaveLength(1);
      expect(await session.getItems()).toEqual([
        message('retry durable input'),
        fakeModelMessage('done'),
      ]);
    },
  );

  it('keeps server-managed input pending until a response is accepted', async () => {
    const model = new FailOnceModel({
      output: [fakeModelMessage('done')],
      usage: new Usage(),
      responseId: 'response-1',
    });
    const agent = new Agent({ name: 'server-failure', model });
    const state = createResumableState(agent);
    state.setConversationContext('conversation-1');
    state.addInput('durable server input');
    const runner = new Runner();

    await expect(
      runner.run(agent, state, { conversationId: 'conversation-1' }),
    ).rejects.toThrow('model request failed');
    expect(state.pendingInput).toEqual([message('durable server input')]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(0);

    const completed = await runner.run(agent, state, {
      conversationId: 'conversation-1',
    });
    expect(completed.finalOutput).toBe('done');
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
  });

  it.each([
    {
      label: 'unsafe replay',
      advice: { replaySafety: 'unsafe' as const },
      conversationId: 'unsafe-failure-conversation',
      previousResponseId: undefined,
    },
    {
      label: 'response-start evidence',
      advice: { responseStarted: true },
      conversationId: undefined,
      previousResponseId: 'response-started-previous',
    },
  ])(
    'fails closed after a server-managed request reports $label',
    async ({ advice, conversationId, previousResponseId }) => {
      const model = new ScriptedModel([
        modelError(new Error('request may have been accepted'), {
          suggested: false,
          ...advice,
        }),
      ]);
      const agent = new Agent({ name: 'unsafe-server-failure', model });
      const state = createResumableState(agent);
      state.setConversationContext(conversationId, previousResponseId);
      state.addInput('accepted without a response');
      const options = { conversationId, previousResponseId };

      await expect(run(agent, state, options)).rejects.toThrow(
        'request may have been accepted',
      );
      expect(state.pendingInput).toEqual([]);
      expect(
        state._generatedItems.filter((item) => item instanceof RunInputItem),
      ).toHaveLength(1);
      expect(state._currentStep).toMatchObject({
        type: 'next_step_interruption',
        data: { responseAccepted: true },
      });

      const restored = await RunState.fromString(agent, state.toString());
      await expect(run(agent, restored, options)).rejects.toThrow(
        /accepted model response could not be processed/i,
      );
      expect(model.calls).toHaveLength(1);
    },
  );

  it('keeps server-managed input replayable when the application approves an unsafe retry', async () => {
    const model = new ScriptedModel([
      modelError(new Error('request may have been accepted'), {
        suggested: false,
        replaySafety: 'unsafe',
        responseStarted: true,
      }),
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
        responseId: 'approved-retry-response',
      }),
    ]);
    const agent = new Agent({
      name: 'approved-unsafe-server-retry',
      model,
      modelSettings: {
        retry: {
          maxRetries: 1,
          backoff: { initialDelayMs: 0, jitter: false },
          policy: () => ({ retry: true, approveUnsafeReplay: true }),
        },
      },
    });
    const state = createResumableState(agent);
    state.setConversationContext('approved-retry-conversation');
    state.addInput('approved replay occurrence');

    const result = await run(agent, state, {
      conversationId: 'approved-retry-conversation',
    });

    expect(result.finalOutput).toBe('done');
    expect(model.calls).toHaveLength(2);
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
  });

  it('fails closed when an approved unsafe retry is aborted before the next attempt', async () => {
    const controller = new AbortController();
    const model = new ScriptedModel([
      modelError(new Error('request may have been accepted'), {
        suggested: false,
        replaySafety: 'unsafe',
        responseStarted: true,
      }),
    ]);
    const agent = new Agent({
      name: 'aborted-approved-unsafe-server-retry',
      model,
      modelSettings: {
        retry: {
          maxRetries: 1,
          backoff: { initialDelayMs: 100, jitter: false },
          policy: () => {
            queueMicrotask(() => controller.abort());
            return { retry: true, approveUnsafeReplay: true };
          },
        },
      },
    });
    const state = createResumableState(agent);
    state.setConversationContext('aborted-approved-retry-conversation');
    state.addInput('possibly accepted before abort');

    await expect(
      run(agent, state, {
        conversationId: 'aborted-approved-retry-conversation',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(model.calls).toHaveLength(1);
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
    expect(state._currentStep).toMatchObject({
      type: 'next_step_interruption',
      data: { responseAccepted: true },
    });

    const restored = await RunState.fromString(agent, state.toString());
    await expect(
      run(agent, restored, {
        conversationId: 'aborted-approved-retry-conversation',
      }),
    ).rejects.toThrow(/accepted model response could not be processed/i);
    expect(model.calls).toHaveLength(1);
  });

  it('preserves input appended while a server-managed request is in flight', async () => {
    let markFirstRequestStarted!: () => void;
    let releaseFirstRequest!: () => void;
    const firstRequestStarted = new Promise<void>((resolve) => {
      markFirstRequestStarted = resolve;
    });
    const firstRequestCanFinish = new Promise<void>((resolve) => {
      releaseFirstRequest = resolve;
    });
    const functionCall: protocol.FunctionCallItem = {
      type: 'function_call',
      name: 'continue_turn',
      callId: 'continue-turn-call',
      status: 'completed',
      arguments: '{}',
    };
    const requests: ModelRequest[] = [];
    const model = new ScriptedModel([
      modelResponder(async (call) => {
        requests.push(structuredClone(call.request) as ModelRequest);
        markFirstRequestStarted();
        await firstRequestCanFinish;
        return {
          output: [functionCall],
          usage: new Usage(),
          responseId: 'append-first-response',
        };
      }),
      modelResponder((call) => {
        requests.push(structuredClone(call.request) as ModelRequest);
        return {
          output: [fakeModelMessage('done')],
          usage: new Usage(),
          responseId: 'append-second-response',
        };
      }),
    ]);
    const continueTurn = tool({
      name: 'continue_turn',
      description: 'Continues the current run.',
      parameters: z.object({}).strict(),
      execute: async () => 'continued',
    });
    const agent = new Agent({
      name: 'append-during-admission',
      model,
      tools: [continueTurn],
    });
    const state = createResumableState(agent, 4);
    state.setConversationContext('append-during-admission-conversation');
    state.addInput('first occurrence');

    const running = run(agent, state, {
      conversationId: 'append-during-admission-conversation',
    });
    await firstRequestStarted;
    state.addInput('second occurrence');
    releaseFirstRequest();
    const result = await running;

    expect(result.finalOutput).toBe('done');
    expect(requests).toHaveLength(2);
    expect(requests[0]?.input).toContainEqual(message('first occurrence'));
    expect(requests[0]?.input).not.toContainEqual(message('second occurrence'));
    expect(requests[1]?.input).toContainEqual(message('second occurrence'));
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(2);
  });

  it('commits previous-response input only after successful acceptance', async () => {
    const model = new RecordingModel([
      {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
        responseId: 'response-next',
      },
    ]);
    const agent = new Agent({ name: 'previous-response-input', model });
    const state = createResumableState(agent);
    state.setConversationContext(undefined, 'response-previous');
    state.addInput('previous response delta');
    const session = new MemorySession();

    const completed = await run(agent, state, {
      previousResponseId: 'response-previous',
      session,
    });

    expect(completed.finalOutput).toBe('done');
    expect(model.requests[0]?.previousResponseId).toBe('response-previous');
    expect(state._previousResponseId).toBe('response-next');
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
    expect(await session.getItems()).toEqual([]);
  });

  it('admits staged input once on a streaming resume', async () => {
    const model = new RecordingStreamModel([
      {
        output: [fakeModelMessage('streamed')],
        usage: new Usage(),
        responseId: 'stream-response',
      },
    ]);
    const agent = new Agent({ name: 'streaming-pending-input', model });
    const state = createResumableState(agent);
    state.addInput('streamed input');

    const completed = await run(agent, state, { stream: true });
    await completed.completed;

    expect(completed.finalOutput).toBe('streamed');
    expect(state.pendingInput).toEqual([]);
    expect(
      (model.requests[0]?.input as AgentInputItem[]).filter(
        (item) => item.type === 'message' && item.content === 'streamed input',
      ),
    ).toHaveLength(1);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
  });

  it('distinguishes an identical staged occurrence after state restoration', async () => {
    const model = new RecordingModel([
      {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
        responseId: 'response-next',
      },
    ]);
    const agent = new Agent({ name: 'identical-occurrence', model });
    const state = createResumableState(agent);
    state._generatedItems.push(
      new RunInputItem(message('Repeat'), agent, 'first-occurrence'),
    );
    state._modelResponses.push({
      output: [],
      usage: new Usage(),
      responseId: 'response-previous',
    });
    state.setConversationContext(undefined, 'response-previous');
    const restored = await RunState.fromString(agent, state.toString());
    restored.addInput('Repeat');

    const completed = await run(agent, restored, {
      previousResponseId: 'response-previous',
    });

    expect(completed.finalOutput).toBe('done');
    expect(
      (model.requests[0]?.input as AgentInputItem[]).filter(
        (item) => item.type === 'message' && item.content === 'Repeat',
      ),
    ).toHaveLength(1);
    const admitted = restored._generatedItems.filter(
      (item): item is RunInputItem => item instanceof RunInputItem,
    );
    expect(admitted).toHaveLength(2);
    expect(new Set(admitted.map((item) => item.inputId)).size).toBe(2);
  });

  it.each([
    { label: 'conversationId non-streaming', stream: false },
    { label: 'previousResponseId streaming', stream: true },
  ])(
    'does not resend accepted input on an immediate $label continuation',
    async ({ label, stream }) => {
      const execute = vi.fn(async () => 'tool result');
      const continuationTool = tool({
        name: 'continuation_tool',
        description: 'Continues to another model turn.',
        parameters: z.object({}).strict(),
        execute,
      });
      const functionCall: protocol.FunctionCallItem = {
        type: 'function_call',
        name: 'continuation_tool',
        callId: `continuation-${label}`,
        status: 'completed',
        arguments: '{}',
      };
      const responses: ModelResponse[] = [
        {
          output: [functionCall],
          usage: new Usage(),
          responseId: `first-${label}`,
        },
        {
          output: [fakeModelMessage('done')],
          usage: new Usage(),
          responseId: `second-${label}`,
        },
      ];
      const model = stream
        ? new RecordingStreamModel(responses)
        : new RecordingModel(responses);
      const agent = new Agent({
        name: `immediate-continuation-${label}`,
        model,
        tools: [continuationTool],
      });
      const state = createResumableState(agent, 4);
      const serverOptions = stream
        ? { previousResponseId: 'response-previous' }
        : { conversationId: 'conversation-immediate' };
      if (stream) {
        state._modelResponses.push({
          output: [],
          usage: new Usage(),
          responseId: 'response-previous',
        });
        state.setConversationContext(undefined, 'response-previous');
      } else {
        state.setConversationContext('conversation-immediate');
      }
      state.addInput('accepted once');

      let finalOutput: string | undefined;
      if (stream) {
        const streamed = await run(agent, state, {
          ...serverOptions,
          stream: true,
        });
        await streamed.completed;
        finalOutput = streamed.finalOutput;
      } else {
        finalOutput = (await run(agent, state, serverOptions)).finalOutput;
      }

      expect(finalOutput).toBe('done');
      expect(model.requests).toHaveLength(2);
      expect(
        (model.requests[0]?.input as AgentInputItem[]).filter(
          (item) => item.type === 'message' && item.content === 'accepted once',
        ),
      ).toHaveLength(1);
      expect(
        (model.requests[1]?.input as AgentInputItem[]).filter(
          (item) => item.type === 'message' && item.content === 'accepted once',
        ),
      ).toHaveLength(0);
      expect(
        state._generatedItems.filter((item) => item instanceof RunInputItem),
      ).toHaveLength(1);
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps omitted input pending and commits an in-place rewrite', async () => {
    const omittedModel = new RecordingModel([
      { output: [fakeModelMessage('omitted')], usage: new Usage() },
    ]);
    const omittedAgent = new Agent({
      name: 'omitted-input',
      model: omittedModel,
    });
    const omittedState = createResumableState(omittedAgent);
    omittedState.addInput('omit me');
    await run(omittedAgent, omittedState, {
      callModelInputFilter: ({ modelData }) => ({
        ...modelData,
        input: modelData.input.filter(
          (item) => item.type !== 'message' || item.content !== 'omit me',
        ),
      }),
    });
    expect(omittedState.pendingInput).toEqual([message('omit me')]);
    expect(
      omittedState._generatedItems.filter(
        (item) => item instanceof RunInputItem,
      ),
    ).toHaveLength(0);

    const rewrittenModel = new RecordingModel([
      { output: [fakeModelMessage('rewritten')], usage: new Usage() },
    ]);
    const rewrittenAgent = new Agent({
      name: 'rewritten-input',
      model: rewrittenModel,
    });
    const rewrittenState = createResumableState(rewrittenAgent);
    rewrittenState.addInput('rewrite me');
    await run(rewrittenAgent, rewrittenState, {
      callModelInputFilter: ({ modelData }) => {
        const pending = modelData.input.find(
          (item) => item.type === 'message' && item.content === 'rewrite me',
        );
        if (pending?.type === 'message') {
          pending.content = 'rewritten input';
        }
        return modelData;
      },
    });
    const admitted = rewrittenState._generatedItems.find(
      (item): item is RunInputItem => item instanceof RunInputItem,
    );
    expect(admitted?.rawItem).toEqual(message('rewritten input'));
    expect(rewrittenState.pendingInput).toEqual([]);
  });

  it('preserves omitted pending input identity across model calls', async () => {
    const agentBModel = new RecordingModel([
      { output: [fakeModelMessage('done')], usage: new Usage() },
    ]);
    const agentB = new Agent({
      name: 'pending-identity-b',
      model: agentBModel,
    });
    const handoffToB = handoff(agentB);
    const agentAModel = new RecordingModel([
      {
        output: [
          {
            type: 'function_call',
            id: 'fc_pending_identity',
            callId: 'call_pending_identity',
            name: handoffToB.toolName,
            status: 'completed',
            arguments: '{}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      },
    ]);
    const agentA = new Agent({
      name: 'pending-identity-a',
      model: agentAModel,
      handoffs: [handoffToB],
    });
    const state = createResumableState(agentA);
    state.addInput('keep pending');
    const pendingInputs: AgentInputItem[] = [];
    const filter = ({ modelData }: CallModelInputFilterArgs) => {
      const pending = modelData.input.find(
        (item) => item.type === 'message' && item.content === 'keep pending',
      );
      if (pending) {
        pendingInputs.push(pending);
      }
      if (pendingInputs.length > 1) {
        return modelData;
      }
      return {
        ...modelData,
        input: modelData.input.filter((item) => item !== pending),
      };
    };
    filter.preserveInputIdentity = true;

    await run(agentA, state, { callModelInputFilter: filter });

    expect(agentAModel.requests).toHaveLength(1);
    expect(agentBModel.requests).toHaveLength(1);
    expect(pendingInputs).toHaveLength(2);
    expect(pendingInputs[0]).toBe(pendingInputs[1]);
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.find((item) => item instanceof RunInputItem)?.agent,
    ).toBe(agentB);
  });

  it('preserves duplicate pending input occurrences', async () => {
    const model = new RecordingModel([
      { output: [fakeModelMessage('done')], usage: new Usage() },
    ]);
    const agent = new Agent({ name: 'pending-duplicates', model });
    const state = createResumableState(agent);
    const sharedInput = message('duplicate pending');
    state.addInput([sharedInput, sharedInput]);
    const filter = ({ modelData }: CallModelInputFilterArgs) => modelData;
    filter.preserveInputIdentity = true;

    await run(agent, state, { callModelInputFilter: filter });

    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(2);
  });

  it('preserves admitted pending input identity on later model calls', async () => {
    const executeTool = tool({
      name: 'continue_admitted_pending_identity',
      description: 'Continues the scripted run.',
      parameters: z.object({}),
      execute: async () => 'done',
    });
    const model = new RecordingModel([
      {
        output: [
          {
            type: 'function_call',
            id: 'fc_admitted_pending_identity',
            callId: 'call_admitted_pending_identity',
            name: executeTool.name,
            status: 'completed',
            arguments: '{}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      },
      { output: [fakeModelMessage('done')], usage: new Usage() },
    ]);
    const agent = new Agent({
      name: 'admitted-pending-identity',
      model,
      tools: [executeTool],
    });
    const state = createResumableState(agent);
    state.addInput('admit pending');
    const pendingInputs: AgentInputItem[] = [];
    const filter = ({ modelData }: CallModelInputFilterArgs) => {
      const pending = modelData.input.find(
        (item) => item.type === 'message' && item.content === 'admit pending',
      );
      if (pending) {
        pendingInputs.push(pending);
      }
      return modelData;
    };
    filter.preserveInputIdentity = true;

    await run(agent, state, { callModelInputFilter: filter });

    expect(pendingInputs).toHaveLength(2);
    expect(pendingInputs[0]).toBe(pendingInputs[1]);
  });

  it.each([false, true])(
    'allows a tool to append input when the filter defers all pending input (stream=%s)',
    async (stream) => {
      const book = vi.fn<() => string>();
      const model = new ScriptedModel([
        [functionCall('confirm', {}, { callId: 'confirm' })],
        [functionCall('book', {}, { callId: 'book' })],
        [assistantMessage('Done')],
      ]);
      const agent = new Agent({
        name: 'booking',
        model,
        tools: [
          tool({
            name: 'confirm',
            description: 'Confirm booking.',
            parameters: z.object({}),
            needsApproval: true,
            execute: () => 'confirmed',
          }),
          tool({
            name: 'book',
            description: 'Book a ticket.',
            parameters: z.object({}),
            errorFunction: null,
            execute: book,
          }),
        ],
      });
      const server = stream
        ? { previousResponseId: 'previous' }
        : { conversationId: 'booking' };
      const { state, interruptions } = await run(agent, 'start', server);
      state.addInput('Use my work address');
      state.approve(interruptions[0]);
      book.mockImplementation(() => {
        state.addInput('Email the ticket');
        return 'ticket';
      });
      const callModelInputFilter = ({ modelData }: CallModelInputFilterArgs) =>
        model.calls.length === 1
          ? {
              ...modelData,
              input: modelData.input.filter((item) => item.type !== 'message'),
            }
          : modelData;
      const result = stream
        ? await run(agent, state, { stream: true, callModelInputFilter })
        : await run(agent, state, { callModelInputFilter });
      if ('completed' in result) await result.completed;

      expect(result.finalOutput).toBe('Done');
      expect(book).toHaveBeenCalledOnce();
      expect(model.calls).toHaveLength(3);
      expect(model.calls[1].request.input).toEqual([
        expect.objectContaining({
          type: 'function_call_result',
          callId: 'confirm',
        }),
      ]);
      expect(model.calls[2].request.input).toEqual([
        expect.objectContaining({
          type: 'function_call_result',
          callId: 'book',
          output: { type: 'text', text: 'ticket' },
        }),
        message('Use my work address'),
        message('Email the ticket'),
      ]);
      expect(state.pendingInput).toEqual([]);
    },
  );

  it('keeps deferred input open until the last parallel tool settles', async () => {
    let firstEnded!: () => void;
    const ended = new Promise<void>((resolve) => {
      firstEnded = resolve;
    });
    const model = new ScriptedModel([
      [
        functionCall('work', { wait: true }, { callId: 'slow' }),
        functionCall('work', { wait: false }, { callId: 'fast' }),
      ],
      [assistantMessage('Done')],
    ]);
    const work = tool({
      name: 'work',
      description: 'Process a task.',
      parameters: z.object({ wait: z.boolean() }),
      errorFunction: null,
      async execute({ wait }): Promise<string> {
        if (wait) {
          await ended;
          state.addInput('from slow tool');
        }
        return 'ok';
      },
    });
    const agent = new Agent({ name: 'parallel', model, tools: [work] });
    const state = createResumableState(agent);
    state.setConversationContext('parallel');
    state.addInput('deferred');
    const runner = new Runner();
    runner.once('agent_tool_end', () => firstEnded());
    await runner.run(agent, state, {
      callModelInputFilter: ({ modelData }) =>
        model.calls.length ? modelData : { ...modelData, input: [] },
    });
    expect(model.calls[1].request.input).toEqual([
      expect.objectContaining({ callId: 'slow' }),
      expect.objectContaining({ callId: 'fast' }),
      message('deferred'),
      message('from slow tool'),
    ]);
    expect(state.pendingInput).toEqual([]);
  });

  it('replays omitted pending input in server-managed continuations', async () => {
    const executeTool = tool({
      name: 'continue_server_pending_identity',
      description: 'Continues the scripted run.',
      parameters: z.object({}),
      execute: async () => 'done',
    });
    const model = new RecordingModel([
      {
        output: [
          {
            type: 'function_call',
            id: 'fc_server_pending_identity',
            callId: 'call_server_pending_identity',
            name: executeTool.name,
            status: 'completed',
            arguments: '{}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      },
      { output: [fakeModelMessage('done')], usage: new Usage() },
    ]);
    const agent = new Agent({
      name: 'server-pending-identity',
      model,
      tools: [executeTool],
    });
    const state = createResumableState(agent);
    state.setConversationContext('server-pending-identity');
    state.addInput('replay pending');
    const pendingInputs: AgentInputItem[] = [];
    const filter = ({ modelData }: CallModelInputFilterArgs) => {
      const pending = modelData.input.find(
        (item) => item.type === 'message' && item.content === 'replay pending',
      );
      if (pending) {
        pendingInputs.push(pending);
      }
      if (pendingInputs.length > 1) {
        return modelData;
      }
      return {
        ...modelData,
        input: modelData.input.filter((item) => item !== pending),
      };
    };
    filter.preserveInputIdentity = true;

    await run(agent, state, {
      conversationId: 'server-pending-identity',
      callModelInputFilter: filter,
    });

    expect(model.requests).toHaveLength(2);
    expect(pendingInputs).toHaveLength(2);
    expect(pendingInputs[0]).toBe(pendingInputs[1]);
    expect(state.pendingInput).toEqual([]);
  });

  it('rejects an ambiguous reconstructed filter item before model invocation', async () => {
    const model = new RecordingModel([
      { output: [fakeModelMessage('unused')], usage: new Usage() },
    ]);
    const agent = new Agent({ name: 'ambiguous-filter', model });
    const state = createResumableState(agent);
    state._originalInput = 'same';
    state.addInput('same');
    const beforeTurn = state._currentTurn;
    const beforeStep = structuredClone(state._currentStep);

    await expect(
      run(agent, state, {
        callModelInputFilter: ({ modelData }) => ({
          ...modelData,
          input: [message('same')],
        }),
      }),
    ).rejects.toThrow(/cannot safely associate a reconstructed item/);
    expect(model.requests).toHaveLength(0);
    expect(state.pendingInput).toEqual([message('same')]);
    expect(state._generatedItems).toHaveLength(0);
    expect(state._currentTurn).toBe(beforeTurn);
    expect(state._currentStep).toEqual(beforeStep);
  });

  const unfinishedToolWorkMessage =
    'An accepted model response has unfinished local tool work and cannot be resumed safely. A tool may have already run. Check which actions took effect before starting a new run.';

  it('fails closed after accepted response validation fails', async () => {
    const execute = vi.fn(async () => 'should not run');
    const strictTool = tool({
      name: 'strict_tool',
      description: 'Requires a string value.',
      parameters: z.object({ value: z.string() }).strict(),
      execute,
      errorFunction: null,
    });
    const functionCall: protocol.FunctionCallItem = {
      type: 'function_call',
      name: 'strict_tool',
      callId: 'strict-call',
      status: 'completed',
      arguments: '{"value":1}',
    };
    const model = new RecordingModel([
      { output: [functionCall], usage: new Usage(), responseId: 'accepted-1' },
    ]);
    const agent = new Agent({
      name: 'accepted-validation-failure',
      model,
      tools: [strictTool],
    });
    const state = createResumableState(agent);
    state.setConversationContext('accepted-validation-conversation');
    state.addInput('accepted once');
    const runner = new Runner();

    await expect(
      runner.run(agent, state, {
        conversationId: 'accepted-validation-conversation',
      }),
    ).rejects.toThrow();
    expect(model.requests).toHaveLength(1);
    expect(state._currentStep).toMatchObject({
      type: 'next_step_interruption',
      data: { responseAccepted: true, localProcessingStarted: true },
    });

    await expect(
      runner.run(agent, state, {
        conversationId: 'accepted-validation-conversation',
      }),
    ).rejects.toThrow(unfinishedToolWorkMessage);
    expect(model.requests).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(0);
  });

  it.each([
    { label: 'non-streaming', stream: false },
    { label: 'streaming', stream: true },
  ])(
    'checkpoints an accepted $label response when filtering omits pending input',
    async ({ stream }) => {
      const execute = vi.fn(async () => 'should not run');
      const strictTool = tool({
        name: 'strict_tool',
        description: 'Requires a string value.',
        parameters: z.object({ value: z.string() }).strict(),
        execute,
        errorFunction: null,
      });
      const functionCall: protocol.FunctionCallItem = {
        type: 'function_call',
        name: 'strict_tool',
        callId: 'filtered-strict-call',
        status: 'completed',
        arguments: '{"value":1}',
      };
      const response = {
        output: [functionCall],
        usage: new Usage(),
        responseId: 'filtered-accepted-response',
      };
      const model = stream
        ? new RecordingStreamModel([response])
        : new RecordingModel([response]);
      const agent = new Agent({
        name: 'filtered-accepted-validation-failure',
        model,
        tools: [strictTool],
      });
      const state = createResumableState(agent);
      state.setConversationContext('filtered-accepted-conversation');
      state.addInput('omit this occurrence');
      const options = {
        conversationId: 'filtered-accepted-conversation',
        callModelInputFilter: ({
          modelData,
        }: {
          modelData: { input: AgentInputItem[]; instructions?: string };
        }) => ({
          ...modelData,
          input: modelData.input.filter(
            (item: AgentInputItem) =>
              !(
                item.type === 'message' &&
                item.role === 'user' &&
                item.content === 'omit this occurrence'
              ),
          ),
        }),
      };

      if (stream) {
        const failed = await new Runner().run(agent, state, {
          ...options,
          stream: true,
        });
        await expect(failed.completed).rejects.toThrow();
      } else {
        await expect(new Runner().run(agent, state, options)).rejects.toThrow();
      }

      expect(model.requests).toHaveLength(1);
      expect(state.pendingInput).toEqual([message('omit this occurrence')]);
      expect(state._currentStep).toMatchObject({
        type: 'next_step_interruption',
        data: { responseAccepted: true, localProcessingStarted: true },
      });
      const restored = await RunState.fromString(agent, state.toString());

      if (stream) {
        const retried = await new Runner().run(agent, restored, {
          ...options,
          stream: true,
        });
        await expect(retried.completed).rejects.toThrow(
          unfinishedToolWorkMessage,
        );
      } else {
        await expect(
          new Runner().run(agent, restored, options),
        ).rejects.toThrow(unfinishedToolWorkMessage);
      }
      expect(model.requests).toHaveLength(1);
      expect(execute).toHaveBeenCalledTimes(0);
    },
  );

  it.each([
    { label: 'non-streaming', stream: false },
    { label: 'streaming', stream: true },
  ])(
    'fails closed after accepted $label structured-output validation fails',
    async ({ stream }) => {
      let validationCalls = 0;
      const outputType = z.object({
        value: z.string().refine(() => {
          validationCalls += 1;
          return false;
        }, 'validation failed after side effect'),
      });
      const response = {
        output: [fakeModelMessage('{"value":"invalid"}')],
        usage: new Usage(),
        responseId: 'accepted-structured-response',
      };
      const model = stream
        ? new RecordingStreamModel([response])
        : new RecordingModel([response]);
      const agent = new Agent({
        name: 'accepted-structured-validation',
        model,
        outputType,
      });
      const state = createResumableState(agent);
      state.setConversationContext('accepted-structured-conversation');
      state.addInput('validate once');
      const options = {
        conversationId: 'accepted-structured-conversation',
      };

      if (stream) {
        const failed = await new Runner().run(agent, state, {
          ...options,
          stream: true,
        });
        await expect(failed.completed).rejects.toThrow(/Invalid output type/);
      } else {
        await expect(new Runner().run(agent, state, options)).rejects.toThrow(
          /Invalid output type/,
        );
      }

      expect(validationCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
      expect(state._lastProcessedResponse).toBeUndefined();
      const restored = await RunState.fromString(agent, state.toString());

      if (stream) {
        const retried = await new Runner().run(agent, restored, {
          ...options,
          stream: true,
        });
        await expect(retried.completed).rejects.toThrow(
          /accepted model response could not be processed/,
        );
      } else {
        await expect(
          new Runner().run(agent, restored, options),
        ).rejects.toThrow(/accepted model response could not be processed/);
      }
      expect(validationCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
    },
  );

  it('rejects accepted response authority without server ownership', async () => {
    const model = new RecordingModel([
      { output: [fakeModelMessage('must not run')], usage: new Usage() },
    ]);
    const agent = new Agent({ name: 'unowned-accepted-response', model });
    const state = createResumableState(agent);
    state._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [], responseAccepted: true },
    };
    state._lastTurnResponse = {
      output: [fakeModelMessage('stored')],
      usage: new Usage(),
    };
    state._modelResponses.push(state._lastTurnResponse);
    state._lastProcessedResponse = {
      newItems: [],
      handoffs: [],
      functions: [],
      computerActions: [],
      shellActions: [],
      applyPatchActions: [],
      mcpApprovalRequests: [],
      toolsUsed: [],
      hasToolsOrApprovalsToRun: () => false,
    };

    await expect(new Runner().run(agent, state)).rejects.toThrow(
      /requires exactly one server-managed conversation owner/,
    );
    expect(model.requests).toHaveLength(0);
    await expect(RunState.fromString(agent, state.toString())).rejects.toThrow(
      /requires exactly one server-managed conversation owner/,
    );

    for (const ownership of [
      { conversationId: 'conversation-owned' },
      { previousResponseId: 'response-owned' },
    ]) {
      const ownedState = createResumableState(agent);
      ownedState._currentStep = structuredClone(state._currentStep);
      ownedState._lastTurnResponse = state._lastTurnResponse;
      ownedState._modelResponses.push(state._lastTurnResponse);
      ownedState._lastProcessedResponse = state._lastProcessedResponse;
      ownedState.setConversationContext(
        ownership.conversationId,
        ownership.previousResponseId,
      );
      await expect(
        RunState.fromString(agent, ownedState.toString()),
      ).resolves.toBeInstanceOf(RunState);
    }

    const dualOwner = createResumableState(agent);
    dualOwner._currentStep = structuredClone(state._currentStep);
    dualOwner._lastTurnResponse = state._lastTurnResponse;
    dualOwner._modelResponses.push(state._lastTurnResponse);
    dualOwner._lastProcessedResponse = state._lastProcessedResponse;
    dualOwner.setConversationContext('conversation-owned', 'response-owned');
    await expect(
      RunState.fromString(agent, dualOwner.toString()),
    ).rejects.toThrow(/exactly one server-managed conversation owner/);

    for (const ownership of [
      { conversationId: '', previousResponseId: 'response-owned' },
      { conversationId: 'conversation-owned', previousResponseId: '' },
    ]) {
      const emptySecondOwner = createResumableState(agent);
      emptySecondOwner._currentStep = structuredClone(state._currentStep);
      emptySecondOwner._lastTurnResponse = state._lastTurnResponse;
      emptySecondOwner._modelResponses.push(state._lastTurnResponse);
      emptySecondOwner._lastProcessedResponse = state._lastProcessedResponse;
      emptySecondOwner.setConversationContext(
        ownership.conversationId,
        ownership.previousResponseId,
      );
      const before = emptySecondOwner.toString();

      await expect(RunState.fromString(agent, before)).rejects.toThrow(
        /exactly one server-managed conversation owner/,
      );
      await expect(new Runner().run(agent, emptySecondOwner)).rejects.toThrow(
        /exactly one server-managed conversation owner/,
      );
      expect(model.requests).toHaveLength(0);
      expect(emptySecondOwner.toString()).toBe(before);
    }
  });

  it.each([
    {
      label: 'non-streaming conversation value',
      stream: false,
      stored: { conversationId: 'conversation-a' },
      requested: { conversationId: 'conversation-b' },
    },
    {
      label: 'streaming previous-response value',
      stream: true,
      stored: { previousResponseId: 'response-a' },
      requested: { previousResponseId: 'response-b' },
    },
    {
      label: 'non-streaming conversation mode',
      stream: false,
      stored: { conversationId: 'conversation-a' },
      requested: { previousResponseId: 'response-b' },
    },
    {
      label: 'streaming previous-response mode',
      stream: true,
      stored: { previousResponseId: 'response-a' },
      requested: { conversationId: 'conversation-b' },
    },
  ])(
    'rejects an accepted checkpoint with mismatched $label authority before mutation',
    async ({ stream, stored, requested }) => {
      const model = stream
        ? new RecordingStreamModel([
            { output: [fakeModelMessage('must not run')], usage: new Usage() },
          ])
        : new RecordingModel([
            { output: [fakeModelMessage('must not run')], usage: new Usage() },
          ]);
      const agent = new Agent({ name: 'mismatched-accepted-owner', model });
      const state = createResumableState(agent);
      state._currentStep = {
        type: 'next_step_interruption',
        data: { interruptions: [], responseAccepted: true },
      };
      state.setConversationContext(
        stored.conversationId,
        stored.previousResponseId,
      );
      const before = state.toString();

      if (stream) {
        await expect(
          new Runner().run(agent, state, { ...requested, stream: true }),
        ).rejects.toThrow(
          /cannot change its server-managed conversation owner/,
        );
      } else {
        await expect(new Runner().run(agent, state, requested)).rejects.toThrow(
          /cannot change its server-managed conversation owner/,
        );
      }
      expect(model.requests).toHaveLength(0);
      expect(state.toString()).toBe(before);
    },
  );

  it.each([
    {
      label: 'non-streaming dual owner',
      stream: false,
      conversationId: 'conversation-a',
      previousResponseId: 'response-a',
    },
    {
      label: 'streaming dual owner',
      stream: true,
      conversationId: 'conversation-a',
      previousResponseId: 'response-a',
    },
    {
      label: 'non-streaming empty conversation owner',
      stream: false,
      conversationId: '',
      previousResponseId: 'response-a',
    },
    {
      label: 'streaming empty previous-response owner',
      stream: true,
      conversationId: 'conversation-a',
      previousResponseId: '',
    },
  ])(
    'rejects $label before pending-input request publication',
    async ({ stream, conversationId, previousResponseId }) => {
      const model = stream
        ? new RecordingStreamModel([
            { output: [fakeModelMessage('must not run')], usage: new Usage() },
          ])
        : new RecordingModel([
            { output: [fakeModelMessage('must not run')], usage: new Usage() },
          ]);
      const agent = new Agent({ name: 'invalid-pending-owner', model });
      const state = createResumableState(agent);
      state.setConversationContext(conversationId, previousResponseId);
      state.addInput('must remain pending');
      const before = state.toString();
      const options = { conversationId, previousResponseId };

      if (stream) {
        const failed = await new Runner().run(agent, state, {
          ...options,
          stream: true,
        });
        await expect(failed.completed).rejects.toThrow(
          /requires exactly one server-managed conversation owner/,
        );
      } else {
        await expect(new Runner().run(agent, state, options)).rejects.toThrow(
          /requires exactly one server-managed conversation owner/,
        );
      }

      expect(model.requests).toHaveLength(0);
      expect(state.toString()).toBe(before);
    },
  );

  it.each([
    { label: 'non-streaming', stream: false },
    { label: 'streaming', stream: true },
  ])(
    'does not replay accepted $label finalization after a callback failure',
    async ({ stream }) => {
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
        responseId: 'accepted-final-response',
      };
      const model = stream
        ? new RecordingStreamModel([response])
        : new RecordingModel([response]);
      const agent = new Agent({ name: 'accepted-finalization', model });
      const state = createResumableState(agent);
      state.setConversationContext('accepted-final-conversation');
      state.addInput('accepted final input');
      const runner = new Runner();
      let callbackCalls = 0;
      runner.on('agent_end', () => {
        callbackCalls += 1;
        throw new Error('agent end failed');
      });

      if (stream) {
        const failed = await runner.run(agent, state, {
          conversationId: 'accepted-final-conversation',
          stream: true,
        });
        await expect(failed.completed).rejects.toThrow('agent end failed');
      } else {
        await expect(
          runner.run(agent, state, {
            conversationId: 'accepted-final-conversation',
          }),
        ).rejects.toThrow('agent end failed');
      }

      expect(callbackCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
      expect(state._currentStep).toMatchObject({
        type: 'next_step_final_output',
        responseAccepted: true,
        localFinalizationStarted: true,
      });
      const restored = await RunState.fromString(agent, state.toString());

      if (stream) {
        const retried = await runner.run(agent, restored, {
          conversationId: 'accepted-final-conversation',
          stream: true,
        });
        await expect(retried.completed).rejects.toThrow(
          /unfinished local finalization/,
        );
      } else {
        await expect(
          runner.run(agent, restored, {
            conversationId: 'accepted-final-conversation',
          }),
        ).rejects.toThrow(/unfinished local finalization/);
      }
      expect(callbackCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
    },
  );

  it('scopes error-handler attempt tracking to one run invocation', async () => {
    const errorStateAgent = new Agent({ name: 'shared-error-state' });
    const sharedError = new ModelRefusalError(
      'shared refusal',
      createResumableState(errorStateAgent),
    );
    const model = new ScriptedModel([
      modelError(sharedError),
      modelError(sharedError),
    ]);
    const agent = new Agent({ name: 'shared-refusal-error', model });
    let handlerCalls = 0;
    const options = {
      errorHandlers: {
        modelRefusal: () => {
          handlerCalls += 1;
          return { finalOutput: 'handled' };
        },
      },
    };

    const first = await new Runner().run(
      agent,
      createResumableState(agent),
      options,
    );
    const second = await new Runner().run(
      agent,
      createResumableState(agent),
      options,
    );

    expect(first.finalOutput).toBe('handled');
    expect(second.finalOutput).toBe('handled');
    expect(handlerCalls).toBe(2);
  });

  it.each([
    { label: 'non-streaming', stream: false },
    { label: 'streaming', stream: true },
  ])(
    'does not replay accepted $label error-handler finalization after a callback failure',
    async ({ stream }) => {
      const response = {
        output: [fakeModelRefusal('refused')],
        usage: new Usage(),
        responseId: 'accepted-refusal-response',
      };
      const model = stream
        ? new RecordingStreamModel([response])
        : new RecordingModel([response]);
      const agent = new Agent({ name: 'accepted-error-handler', model });
      const state = createResumableState(agent);
      state.setConversationContext('accepted-error-handler-conversation');
      state.addInput('accepted error-handler input');
      const runner = new Runner();
      let callbackCalls = 0;
      runner.on('agent_end', () => {
        callbackCalls += 1;
        throw new Error('error-handler agent end failed');
      });
      const options = {
        conversationId: 'accepted-error-handler-conversation',
        errorHandlers: {
          modelRefusal: () => ({ finalOutput: 'safe fallback' }),
        },
      };

      if (stream) {
        const failed = await runner.run(agent, state, {
          ...options,
          stream: true,
        });
        await expect(failed.completed).rejects.toThrow(
          'error-handler agent end failed',
        );
      } else {
        await expect(runner.run(agent, state, options)).rejects.toThrow(
          'error-handler agent end failed',
        );
      }

      expect(callbackCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
      expect(state._currentStep).toMatchObject({
        type: 'next_step_final_output',
        responseAccepted: true,
        localFinalizationStarted: true,
      });
      const restored = await RunState.fromString(agent, state.toString());

      if (stream) {
        const retried = await runner.run(agent, restored, {
          ...options,
          stream: true,
        });
        await expect(retried.completed).rejects.toThrow(
          /unfinished local finalization/,
        );
      } else {
        await expect(runner.run(agent, restored, options)).rejects.toThrow(
          /unfinished local finalization/,
        );
      }
      expect(callbackCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
    },
  );

  it.each([
    { label: 'non-streaming', stream: false },
    { label: 'streaming', stream: true },
  ])(
    'invokes a declining accepted $label error handler only once',
    async ({ stream }) => {
      const response = {
        output: [fakeModelRefusal('refused')],
        usage: new Usage(),
        responseId: 'accepted-declined-handler-response',
      };
      const model = stream
        ? new RecordingStreamModel([response])
        : new RecordingModel([response]);
      const agent = new Agent({ name: 'accepted-declined-handler', model });
      const state = createResumableState(agent);
      state.setConversationContext('accepted-declined-handler-conversation');
      state.addInput('accepted declined-handler input');
      let handlerCalls = 0;
      const options = {
        conversationId: 'accepted-declined-handler-conversation',
        errorHandlers: {
          modelRefusal: () => {
            handlerCalls += 1;
          },
        },
      };

      if (stream) {
        const failed = await new Runner().run(agent, state, {
          ...options,
          stream: true,
        });
        await expect(failed.completed).rejects.toBeInstanceOf(
          ModelRefusalError,
        );
      } else {
        await expect(
          new Runner().run(agent, state, options),
        ).rejects.toBeInstanceOf(ModelRefusalError);
      }

      expect(handlerCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
      expect(state._currentStep).toMatchObject({
        type: 'next_step_interruption',
        data: { responseAccepted: true, localProcessingStarted: true },
      });
      expect(state._lastProcessedResponse).toBeUndefined();
      const restored = await RunState.fromString(agent, state.toString());

      if (stream) {
        const retried = await new Runner().run(agent, restored, {
          ...options,
          stream: true,
        });
        await expect(retried.completed).rejects.toThrow(
          /accepted model response could not be processed/,
        );
      } else {
        await expect(
          new Runner().run(agent, restored, options),
        ).rejects.toThrow(/accepted model response could not be processed/);
      }
      expect(handlerCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
    },
  );

  it.each([
    { label: 'non-streaming', stream: false },
    { label: 'streaming', stream: true },
  ])(
    'does not replay an accepted $label error handler that throws',
    async ({ stream }) => {
      const response = {
        output: [fakeModelRefusal('refused')],
        usage: new Usage(),
        responseId: 'accepted-throwing-handler-response',
      };
      const model = stream
        ? new RecordingStreamModel([response])
        : new RecordingModel([response]);
      const agent = new Agent({ name: 'accepted-throwing-handler', model });
      const state = createResumableState(agent);
      state.setConversationContext('accepted-throwing-handler-conversation');
      state.addInput('accepted throwing-handler input');
      let handlerCalls = 0;
      const options = {
        conversationId: 'accepted-throwing-handler-conversation',
        errorHandlers: {
          modelRefusal: async () => {
            handlerCalls += 1;
            throw new Error('error handler failed after side effect');
          },
        },
      };

      if (stream) {
        const failed = await new Runner().run(agent, state, {
          ...options,
          stream: true,
        });
        await expect(failed.completed).rejects.toThrow(
          'error handler failed after side effect',
        );
      } else {
        await expect(new Runner().run(agent, state, options)).rejects.toThrow(
          'error handler failed after side effect',
        );
      }

      expect(handlerCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
      expect(state._currentStep).toMatchObject({
        type: 'next_step_interruption',
        data: { responseAccepted: true, localProcessingStarted: true },
      });
      expect(state._lastProcessedResponse).toBeUndefined();
      const restored = await RunState.fromString(agent, state.toString());

      if (stream) {
        const retried = await new Runner().run(agent, restored, {
          ...options,
          stream: true,
        });
        await expect(retried.completed).rejects.toThrow(
          /accepted model response could not be processed/,
        );
      } else {
        await expect(
          new Runner().run(agent, restored, options),
        ).rejects.toThrow(/accepted model response could not be processed/);
      }
      expect(handlerCalls).toBe(1);
      expect(model.requests).toHaveLength(1);
    },
  );

  it('does not start a non-streaming model request after cancellation during local persistence', async () => {
    const model = new RecordingModel([
      { output: [fakeModelMessage('must not run')], usage: new Usage() },
    ]);
    const agent = new Agent({ name: 'cancel-local-persistence', model });
    const state = createResumableState(agent);
    state.addInput('persist before cancellation');
    const session = new BlockingSession();
    const controller = new AbortController();

    const running = new Runner().run(agent, state, {
      session,
      signal: controller.signal,
    });
    await session.addStarted;
    controller.abort();
    session.release();

    await expect(running).rejects.toThrow();
    expect(model.requests).toHaveLength(0);
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
    expect(
      (await session.getItems()).filter(
        (item) =>
          item.type === 'message' &&
          item.content === 'persist before cancellation',
      ),
    ).toHaveLength(1);
  });

  it('does not start a streaming model request after cancellation during local persistence', async () => {
    const model = new NeverCalledStreamModel();
    const agent = new Agent({ name: 'cancel-stream-persistence', model });
    const state = createResumableState(agent);
    state.addInput('persist before stream cancellation');
    const session = new BlockingSession();

    const streamed = await new Runner().run(agent, state, {
      session,
      stream: true,
    });
    const reader = (streamed.toStream() as any).getReader();
    await session.addStarted;
    const cancellation = reader.cancel('cancel during persistence');
    session.release();
    await cancellation;
    await streamed.completed;

    expect(model.streamCalls).toBe(0);
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
    expect(
      (await session.getItems()).filter(
        (item) =>
          item.type === 'message' &&
          item.content === 'persist before stream cancellation',
      ),
    ).toHaveLength(1);
  });

  it('warns about possible side effects without repeating a charge after a tool fails', async () => {
    const charges: string[] = [];
    const charge = tool({
      name: 'charge',
      description: 'Charge for a ticket.',
      parameters: z.object({}).strict(),
      errorFunction: null,
      execute: () => {
        charges.push('ticket');
        throw new Error('Receipt unavailable');
      },
    });
    const model = new ScriptedModel([
      [functionCall(charge.name, {}, { callId: 'charge-ticket' })],
    ]);
    const agent = new Agent({ name: 'billing', tools: [charge], model });
    const state = createResumableState(agent);
    state.setConversationContext('billing-conversation');
    state.addInput('Buy a ticket');
    const runner = new Runner();

    await expect(runner.run(agent, state)).rejects.toThrow(
      'Receipt unavailable',
    );
    expect(charges).toEqual(['ticket']);

    const restored = await RunState.fromString(agent, state.toString());
    const resumed = runner.run(agent, restored);
    await expect(resumed).rejects.toBeInstanceOf(UserError);
    await expect(resumed).rejects.toThrow(unfinishedToolWorkMessage);
    expect(charges).toEqual(['ticket']);
    expect(model.calls).toHaveLength(1);
  });

  it.each([
    { stream: false, phase: 'end', defer: false },
    { stream: true, phase: 'end', defer: true },
    { stream: true, phase: 'start', defer: false },
  ])(
    'prevents replay after a failing tool $phase hook (stream=$stream, defer=$defer)',
    async ({ stream, phase, defer }) => {
      const execute = vi.fn<() => string>();
      const sideEffectTool = tool({
        name: 'side_effect_tool',
        description: 'Runs once.',
        parameters: z.object({}).strict(),
        errorFunction: null,
        execute,
      });
      const model = new RecordingModel([
        {
          output: [
            assistantMessage('Working on it'),
            functionCall(
              sideEffectTool.name,
              {},
              { callId: 'side-effect-call' },
            ),
          ],
          usage: new Usage(),
          responseId: 'accepted-2',
        },
        { output: [fakeModelMessage('done')], usage: new Usage() },
      ]);
      const agent = new Agent({
        name: 'tool-end-failure',
        model,
        tools: [sideEffectTool],
      });
      const state = createResumableState(agent);
      state.setConversationContext('tool-end-conversation');
      state.addInput('follow-up');
      execute.mockImplementation(() => {
        if (defer) state.addInput('from tool');
        else
          expect(() => state.addInput('from tool')).toThrow(
            /accepted model response/,
          );
        return 'side effect completed';
      });
      const runner = new Runner();
      runner.once(
        phase === 'start' ? 'agent_tool_start' : 'agent_tool_end',
        () => {
          throw new Error('tool hook failed');
        },
      );
      const options = {
        conversationId: 'tool-end-conversation',
        callModelInputFilter: defer
          ? ({ modelData }: CallModelInputFilterArgs) => ({
              ...modelData,
              input: modelData.input.slice(0, -1),
            })
          : undefined,
      };
      if (stream) {
        const failed = await runner.run(agent, state, {
          ...options,
          stream: true,
        });
        await expect(failed.completed).rejects.toThrow('tool hook failed');
      } else {
        await expect(runner.run(agent, state, options)).rejects.toThrow(
          'tool hook failed',
        );
      }
      const pending = defer ? [message('follow-up'), message('from tool')] : [];
      expect(state.pendingInput).toEqual(pending);
      expect(() => state.addInput('late')).toThrow(/accepted model response/);
      const restored = await RunState.fromString(agent, state.toString());
      expect(() => restored.addInput('late')).toThrow(
        /accepted model response/,
      );
      if (phase === 'start') {
        await expect(runner.run(agent, restored)).rejects.toThrow(
          unfinishedToolWorkMessage,
        );
        expect(execute).not.toHaveBeenCalled();
        expect(model.requests).toHaveLength(1);
        return;
      }
      expect(execute).toHaveBeenCalledTimes(1);
      expect(
        state._generatedItems.filter(
          (item) =>
            item.type === 'tool_call_output_item' &&
            item.rawItem.callId === 'side-effect-call',
        ),
      ).toHaveLength(1);

      const completed = stream
        ? await runner.run(agent, restored, { stream: true })
        : await runner.run(agent, restored);
      if ('completed' in completed) await completed.completed;
      expect(completed.finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(model.requests).toHaveLength(2);
      expect(
        completed.history.filter(
          (item) => item.type === 'message' && item.role === 'assistant',
        ),
      ).toEqual([assistantMessage('Working on it'), fakeModelMessage('done')]);
      expect(model.requests[1].input).toEqual([
        expect.objectContaining({
          type: 'function_call_result',
          callId: 'side-effect-call',
          output: { type: 'text', text: 'side effect completed' },
        }),
        ...pending,
      ]);
      expect(
        completed.history
          .filter(
            (item) => 'callId' in item && item.callId === 'side-effect-call',
          )
          .map((item) => item.type),
      ).toEqual(['function_call', 'function_call_result']);
      expect(restored.pendingInput).toEqual([]);
    },
  );

  it('keeps one local occurrence across an explicitly approved unsafe replay', async () => {
    const model = new ScriptedModel([
      modelError(new Error('request may have been accepted'), {
        suggested: false,
        replaySafety: 'unsafe',
        responseStarted: true,
      }),
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const agent = new Agent({
      name: 'unsafe-replay-pending-input',
      model,
      modelSettings: {
        retry: {
          maxRetries: 1,
          backoff: { initialDelayMs: 0, jitter: false },
          policy: () => ({ retry: true, approveUnsafeReplay: true }),
        },
      },
    });
    const state = createResumableState(agent);
    state.addInput('logical occurrence');
    const session = new MemorySession();

    const completed = await run(agent, state, { session });

    expect(completed.finalOutput).toBe('done');
    expect(model.calls).toHaveLength(2);
    expect(model.calls[0].request.input).toEqual(model.calls[1].request.input);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
    expect(
      (await session.getItems()).filter(
        (item) =>
          item.type === 'message' && item.content === 'logical occurrence',
      ),
    ).toHaveLength(1);
  });

  it('fails closed when a server-managed stream was accepted without a final response', async () => {
    const model = new FailingAcceptedStreamModel();
    const agent = new Agent({ name: 'accepted-stream', model });
    const state = createResumableState(agent);
    state.setConversationContext('conversation-stream');
    state._lastTurnResponse = {
      output: [fakeModelMessage('prior response')],
      usage: new Usage(),
      responseId: 'prior-response',
    };
    state._modelResponses.push(state._lastTurnResponse);
    state._lastProcessedResponse = {
      newItems: [],
      handoffs: [],
      functions: [],
      computerActions: [],
      shellActions: [],
      applyPatchActions: [],
      mcpApprovalRequests: [],
      toolsUsed: [],
      hasToolsOrApprovalsToRun: () => false,
    };
    state.addInput('stream occurrence');

    const streamed = await run(agent, state, {
      stream: true,
      conversationId: 'conversation-stream',
    });
    await expect(streamed.completed).rejects.toThrow(
      'stream failed after acceptance',
    );
    expect(state.pendingInput).toEqual([]);
    expect(state._currentStep).toMatchObject({
      type: 'next_step_interruption',
      data: { responseAccepted: true },
    });
    expect(state._lastTurnResponse).toBeUndefined();
    expect(state._lastProcessedResponse).toBeUndefined();

    const restored = await RunState.fromString(agent, state.toString());

    await expect(
      run(agent, restored, { conversationId: 'conversation-stream' }),
    ).rejects.toThrow(/accepted model response could not be processed/i);
    expect(model.streamCalls).toBe(1);
  });

  it.each([
    {
      label: 'unsafe replay',
      advice: { replaySafety: 'unsafe' as const },
      conversationId: 'unsafe-stream-conversation',
      previousResponseId: undefined,
    },
    {
      label: 'response-start evidence',
      advice: { responseStarted: true },
      conversationId: undefined,
      previousResponseId: 'response-started-stream-previous',
    },
  ])(
    'fails closed before the first server-managed stream event after $label',
    async ({ advice, conversationId, previousResponseId }) => {
      const model = new ScriptedModel([
        modelError(new Error('stream request may have been accepted'), {
          suggested: false,
          ...advice,
        }),
      ]);
      const agent = new Agent({ name: 'unsafe-server-stream', model });
      const state = createResumableState(agent);
      state.setConversationContext(conversationId, previousResponseId);
      state.addInput('accepted streamed occurrence');
      const options = {
        conversationId,
        previousResponseId,
      };

      const streamed = await run(agent, state, { ...options, stream: true });
      await expect(streamed.completed).rejects.toThrow(
        'stream request may have been accepted',
      );
      expect(state.pendingInput).toEqual([]);
      expect(
        state._generatedItems.filter((item) => item instanceof RunInputItem),
      ).toHaveLength(1);
      expect(state._currentStep).toMatchObject({
        type: 'next_step_interruption',
        data: { responseAccepted: true },
      });

      const restored = await RunState.fromString(agent, state.toString());
      await expect(run(agent, restored, options)).rejects.toThrow(
        /accepted model response could not be processed/i,
      );
      expect(model.calls).toHaveLength(1);
    },
  );

  it('keeps staged input replayable after a provider-safe pre-event stream failure', async () => {
    const model = new ScriptedModel([
      modelError(new Error('safe stream failure'), {
        suggested: false,
        replaySafety: 'safe',
      }),
    ]);
    const agent = new Agent({ name: 'safe-server-stream', model });
    const state = createResumableState(agent);
    state.setConversationContext('safe-stream-conversation');
    state.addInput('replayable streamed occurrence');

    const streamed = await run(agent, state, {
      conversationId: 'safe-stream-conversation',
      stream: true,
    });
    await expect(streamed.completed).rejects.toThrow('safe stream failure');
    expect(state.pendingInput).toEqual([
      message('replayable streamed occurrence'),
    ]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(0);
    expect(model.calls).toHaveLength(1);
  });

  it('keeps staged input replayable after a provider-safe pre-event stream timeout', async () => {
    vi.useFakeTimers();
    try {
      const model = new SafeTimeoutBeforeEventStreamModel();
      const agent = new Agent({
        name: 'safe-timeout-server-stream',
        model,
        modelSettings: { timeoutMs: 25 },
      });
      const state = createResumableState(agent);
      state.setConversationContext('safe-timeout-stream-conversation');
      state.addInput('replayable timed-out occurrence');

      const streamed = await run(agent, state, {
        conversationId: 'safe-timeout-stream-conversation',
        stream: true,
      });
      const rejection = expect(streamed.completed).rejects.toBeInstanceOf(
        ModelTimeoutError,
      );
      await model.started;
      await vi.advanceTimersByTimeAsync(25);
      await rejection;

      expect(state.pendingInput).toEqual([
        message('replayable timed-out occurrence'),
      ]);
      expect(
        state._generatedItems.filter((item) => item instanceof RunInputItem),
      ).toHaveLength(0);
      expect(model.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checkpoints an ambiguous pre-event stream timeout without pending input', async () => {
    vi.useFakeTimers();
    try {
      const model = new AbortBeforeEventStreamModel();
      const agent = new Agent({
        name: 'ambiguous-timeout-server-stream',
        model,
        modelSettings: { timeoutMs: 25 },
      });
      const state = createResumableState(agent);
      state.setConversationContext('ambiguous-timeout-stream-conversation');

      const streamed = await run(agent, state, {
        conversationId: 'ambiguous-timeout-stream-conversation',
        stream: true,
      });
      const rejection = expect(streamed.completed).rejects.toBeInstanceOf(
        ModelTimeoutError,
      );
      await model.started;
      await vi.advanceTimersByTimeAsync(25);
      await rejection;

      expect(state.pendingInput).toEqual([]);
      expect(state._currentStep).toMatchObject({
        type: 'next_step_interruption',
        data: { responseAccepted: true },
      });

      const restored = await RunState.fromString(agent, state.toString());
      await expect(
        run(agent, restored, {
          conversationId: 'ambiguous-timeout-stream-conversation',
        }),
      ).rejects.toThrow(/accepted model response could not be processed/i);
      expect(model.streamCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checkpoints server acceptance before surfacing a parallel staged-input guardrail failure', async () => {
    let releaseFirstEvent!: () => void;
    let markModelStarted!: () => void;
    const firstEventCanArrive = new Promise<void>((resolve) => {
      releaseFirstEvent = resolve;
    });
    const modelStarted = new Promise<void>((resolve) => {
      markModelStarted = resolve;
    });
    const model = new ScriptedModel([
      modelStreamResponder(() =>
        (async function* () {
          markModelStarted();
          await firstEventCanArrive;
          yield {
            type: 'output_text_delta',
            delta: 'accepted but guarded',
            providerData: {},
          } as protocol.StreamEvent;
        })(),
      ),
    ]);
    const agent = new Agent({ name: 'accepted-guardrail-stream', model });
    const state = createResumableState(agent);
    state.setConversationContext('accepted-guardrail-conversation');
    state.addInput('accepted guarded occurrence');
    const guardrail = vi.fn(async () => {
      await modelStarted;
      return {
        tripwireTriggered: true,
        outputInfo: { reason: 'blocked after server acceptance' },
      };
    });
    const runner = new Runner({
      inputGuardrails: [{ name: 'pending-guardrail', execute: guardrail }],
    });

    const streamed = await runner.run(agent, state, {
      stream: true,
      conversationId: 'accepted-guardrail-conversation',
    });
    const consumed = (async () => {
      const events: unknown[] = [];
      let error: unknown;
      try {
        for await (const event of streamed) {
          events.push(event);
        }
      } catch (caughtError) {
        error = caughtError;
      }
      return { events, error };
    })();

    await vi.waitFor(() => {
      expect(state._inputGuardrailResults).toHaveLength(1);
    });
    releaseFirstEvent();

    await expect(streamed.completed).rejects.toBeInstanceOf(
      InputGuardrailTripwireTriggered,
    );
    const streamOutcome = await consumed;
    expect(streamOutcome.error).toBeInstanceOf(InputGuardrailTripwireTriggered);
    expect(streamOutcome.events).toEqual([]);
    expect(state.pendingInput).toEqual([]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(1);
    expect(state._currentStep).toMatchObject({
      type: 'next_step_interruption',
      data: { responseAccepted: true },
    });

    const restored = await RunState.fromString(agent, state.toString());
    await expect(
      runner.run(agent, restored, {
        conversationId: 'accepted-guardrail-conversation',
      }),
    ).rejects.toThrow(/accepted model response could not be processed/i);
    expect(model.calls).toHaveLength(1);
  });

  it('treats an explicit server-managed stream abort as an unsafe accepted request', async () => {
    const model = new AbortBeforeEventStreamModel();
    const agent = new Agent({ name: 'aborted-server-stream', model });
    const state = createResumableState(agent);
    state.setConversationContext('conversation-abort');
    state.addInput('possibly accepted');

    const streamed = await run(agent, state, {
      stream: true,
      conversationId: 'conversation-abort',
    });
    const reader = (streamed.toStream() as any).getReader();
    await model.started;
    await reader.cancel('stop');
    await streamed.completed;

    expect(state.pendingInput).toEqual([]);
    expect(state._currentStep).toMatchObject({
      type: 'next_step_interruption',
      data: { responseAccepted: true },
    });
    await expect(
      run(agent, state, { conversationId: 'conversation-abort' }),
    ).rejects.toThrow(/accepted model response could not be processed/i);
    expect(model.streamCalls).toBe(1);
  });

  it('leaves pending input untouched when cancellation follows approval tool work', async () => {
    let markInstructionsStarted!: () => void;
    let releaseInstructions!: () => void;
    const instructionsStarted = new Promise<void>((resolve) => {
      markInstructionsStarted = resolve;
    });
    const instructionsCanFinish = new Promise<void>((resolve) => {
      releaseInstructions = resolve;
    });
    const execute = vi.fn(async () => 'approved output');
    const approvalTool = tool({
      name: 'approval_tool',
      description: 'Requires approval.',
      parameters: z.object({}).strict(),
      needsApproval: true,
      execute,
    });
    const functionCall: protocol.FunctionCallItem = {
      type: 'function_call',
      name: 'approval_tool',
      callId: 'approval-call',
      status: 'completed',
      arguments: '{}',
    };
    const initialModel = new RecordingModel([
      { output: [functionCall], usage: new Usage() },
    ]);
    let instructionCalls = 0;
    const agent = new Agent({
      name: 'cancel-after-approval-tool',
      model: initialModel,
      tools: [approvalTool],
      instructions: async () => {
        instructionCalls += 1;
        if (instructionCalls > 1) {
          markInstructionsStarted();
          await instructionsCanFinish;
        }
        return 'ready';
      },
    });
    const interrupted = await run(agent, 'initial');
    const state = interrupted.state;
    state.addInput('not admitted');
    state.approve(state.getInterruptions()[0]!);
    const model = new NeverCalledStreamModel();
    agent.model = model;

    const streamed = await run(agent, state, { stream: true });
    const reader = (streamed.toStream() as any).getReader();
    await instructionsStarted;
    const cancellation = reader.cancel('stop before request');
    releaseInstructions();
    await cancellation;
    await streamed.completed;

    expect(streamed.cancelled).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.streamCalls).toBe(0);
    expect(state.pendingInput).toEqual([message('not admitted')]);
    expect(
      state._generatedItems.filter((item) => item instanceof RunInputItem),
    ).toHaveLength(0);
    expect(state._currentTurn).toBe(1);

    const finalModel = new RecordingModel([
      { output: [fakeModelMessage('done')], usage: new Usage() },
    ]);
    agent.model = finalModel;
    const completed = await run(agent, state);
    expect(completed.finalOutput).toBe('done');
    expect(
      (finalModel.requests[0]?.input as AgentInputItem[]).filter(
        (item) => item.type === 'message' && item.content === 'not admitted',
      ),
    ).toHaveLength(1);
  });
});

it('resumes accepted server output after cooperative abort without another request', async () => {
  const controller = new AbortController();
  // Abort after ScriptedModel's final signal check to simulate a late provider response.
  class LateModel extends ScriptedModel {
    override async getResponse(request: ModelRequest) {
      const response = await super.getResponse(request);
      controller.abort();
      return response;
    }
  }
  const model = new LateModel([[fakeModelMessage('accepted')]]);
  const agent = new Agent({ name: 'server', model });
  const state = createResumableState(agent);
  state.setConversationContext('conversation-1');
  state.addInput('durable input');
  const runner = new Runner({ tracingDisabled: true });
  const options = {
    conversationId: 'conversation-1',
    cooperativeCancellation: true,
  };
  await expect(
    runner.run(agent, state, { ...options, signal: controller.signal }),
  ).rejects.toBeDefined();
  expect(state.pendingInput).toEqual([]);
  expect((await runner.run(agent, state, options)).finalOutput).toBe(
    'accepted',
  );
  expect(model.calls).toHaveLength(1);
});
