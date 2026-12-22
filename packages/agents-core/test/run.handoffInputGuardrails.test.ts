import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  GuardrailExecutionError,
  InputGuardrailTripwireTriggered,
  MemorySession,
  Runner,
  RunState,
  UserError,
  handoff,
  run,
  setTracingDisabled,
  tool,
  toolNamespace,
  user,
  type InputGuardrail,
} from '../src';
import {
  assistantMessage,
  functionCall,
  modelStreamResponder,
  scriptedSandboxSession,
  ScriptedModel,
} from '../src/testing';

import { SandboxAgent, type SandboxClient } from '../src/sandbox';
import { UncertainAppendSession } from './fixtures/sessionWriteRecovery';

beforeAll(() => setTracingDisabled(true));

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const pass = { tripwireTriggered: false, outputInfo: null };
const transfer = () =>
  functionCall('transfer_to_Target', '{}', { callId: 'transfer' });

function route(execute: InputGuardrail['execute']) {
  const targetModel = new ScriptedModel([[assistantMessage('done')]]);
  const target = new Agent({
    name: 'Target',
    model: targetModel,
    inputGuardrails: [{ name: 'target check', execute }],
  });
  const sourceModel = new ScriptedModel([[transfer()]]);
  const source = new Agent({
    name: 'Source',
    model: sourceModel,
    handoffs: [target],
  });
  return { source, target, sourceModel, targetModel };
}

describe.each([false, true])(
  'handoff input guardrails (stream=%s)',
  (stream) => {
    it('waits for the destination check on the final local input only', async () => {
      const started = gate();
      const release = gate();
      const check = vi.fn<InputGuardrail['execute']>(
        async ({ agent, input }) => {
          expect(agent).toBe(target);
          expect(input).toEqual([user('visible'), user('injected')]);
          if (Array.isArray(input)) input.splice(0);
          started.resolve();
          await release.promise;
          return pass;
        },
      );
      const { source, target, targetModel } = route(check);
      source.handoffs = [
        handoff(target, {
          inputFilter: () => ({
            inputHistory: [user('visible')],
            preHandoffItems: [],
            newItems: [],
          }),
        }),
      ];
      const globalCheck = vi.fn(async () => pass);
      const runner = new Runner({
        runHandoffInputGuardrails: true,
        inputGuardrails: [{ name: 'global', execute: globalCheck }],
      });
      const session = new MemorySession();
      const filter = vi.fn(({ agent, modelData }) =>
        agent === target
          ? { input: [...modelData.input, user('injected')] }
          : modelData,
      );
      const options = { session, callModelInputFilter: filter };
      const result = stream
        ? runner
            .run(source, 'hidden', { ...options, stream: true })
            .then(async (r) => {
              await r.completed;
              return r;
            })
        : runner.run(source, 'hidden', options);
      await Promise.race([started.promise, result]);
      expect(targetModel.calls).toHaveLength(0);
      release.resolve();
      const completed = await result;
      expect(completed.finalOutput).toBe('done');
      expect(targetModel.calls[0].request.input).toEqual([
        user('visible'),
        user('injected'),
      ]);
      expect(check).toHaveBeenCalledTimes(1);
      expect(globalCheck).toHaveBeenCalledTimes(1);
      expect(filter).toHaveBeenCalledTimes(2);
      expect(
        completed.inputGuardrailResults.map((r) => r.guardrail.name),
      ).toEqual(['global', 'target check']);
    });

    it.each(['tripwire', 'throw'])(
      'stops before destination dispatch on %s',
      async (failure) => {
        const { source, targetModel } = route(async ({ input }) => {
          expect(input).toEqual([]);
          if (failure === 'throw') throw new Error('classifier unavailable');
          return { tripwireTriggered: true, outputInfo: null };
        });
        const options = {
          runHandoffInputGuardrails: true,
          callModelInputFilter: () => ({ input: [] }),
        };
        const result = stream
          ? await run(source, 'start', { ...options, stream: true })
          : undefined;
        const pending = result
          ? result.completed
          : run(source, 'start', options);
        const error = await pending.catch((e) => e);
        if (result) expect(result.failureStage).toBe('input_guardrail');
        expect(error).toBeInstanceOf(
          failure === 'throw'
            ? GuardrailExecutionError
            : InputGuardrailTripwireTriggered,
        );
        expect(error.state._currentTurn).toBe(1);
        expect(targetModel.calls).toHaveLength(0);
      },
    );
  },
);

it('keeps the default and explicit false unchanged', async () => {
  const check = vi.fn(async () => ({
    tripwireTriggered: true,
    outputInfo: null,
  }));
  await run(route(check).source, 'start');
  await new Runner({ runHandoffInputGuardrails: true }).run(
    route(check).source,
    'start',
    { runHandoffInputGuardrails: false },
  );
  expect(check).not.toHaveBeenCalled();
});

it('isolates each destination guardrail from sibling input mutations', async () => {
  const { source, target, targetModel } = route(async ({ input }) => {
    if (Array.isArray(input)) input.splice(0);
    return pass;
  });
  target.inputGuardrails.push({
    name: 'reject sensitive input',
    execute: async ({ input }) => ({
      tripwireTriggered: JSON.stringify(input).includes('sensitive'),
      outputInfo: null,
    }),
  });
  await expect(
    run(source, 'sensitive', { runHandoffInputGuardrails: true }),
  ).rejects.toBeInstanceOf(InputGuardrailTripwireTriggered);
  expect(targetModel.calls).toHaveLength(0);
});

it('restores a transfer completed after the reader cancelled during onHandoff', async () => {
  const started = gate();
  const release = gate();
  const check = vi.fn(async () => pass);
  const { source, target, sourceModel, targetModel } = route(check);
  const onHandoff = vi.fn(async () => {
    started.resolve();
    await release.promise;
  });
  source.handoffs = [handoff(target, { onHandoff })];
  const runner = new Runner({ runHandoffInputGuardrails: true });
  const result = await runner.run(source, 'start', { stream: true });
  const reader = result.toStream().values();
  await Promise.race([started.promise, result.completed]);
  await reader.return!();
  release.resolve();
  await result.completed;
  expect(result.lastAgent).toBe(target);
  expect(check).not.toHaveBeenCalled();
  expect(targetModel.calls).toHaveLength(0);
  const state = await RunState.fromString(source, result.state.toString());
  expect((await runner.run(source, state)).finalOutput).toBe('done');
  expect(sourceModel.calls).toHaveLength(1);
  expect(onHandoff).toHaveBeenCalledOnce();
  expect(check).toHaveBeenCalledOnce();
  expect(targetModel.calls).toHaveLength(1);
});

it('rejects an in-flight handoff snapshot and honors cancellation during the check', async () => {
  const started = gate();
  const release = gate();
  const check = vi.fn(async () => {
    started.resolve();
    await release.promise;
    return pass;
  });
  const { source, sourceModel, targetModel } = route(check);
  const runner = new Runner({ runHandoffInputGuardrails: true });
  const result = await runner.run(source, 'start', {
    stream: true,
  });
  const reader = result.toStream().values();
  await Promise.race([started.promise, result.completed]);
  try {
    expect(() => result.state.toString()).toThrow(/handoff in progress/);
    await expect(runner.run(source, result.state)).rejects.toThrow(
      /handoff in progress/,
    );
  } finally {
    await reader.return!();
    release.resolve();
    await result.completed;
  }
  expect(result.cancelled).toBe(true);
  expect(result.state._currentTurn).toBe(1);
  expect(targetModel.calls).toHaveLength(0);

  const settled = await RunState.fromString(source, result.state.toString());
  const resumed = await runner.run(source, settled);
  expect(resumed.finalOutput).toBe('done');
  expect(check).toHaveBeenCalledTimes(2);
  expect(sourceModel.calls).toHaveLength(1);
  expect(targetModel.calls).toHaveLength(1);
});

it.each([true, false])(
  'continues a counted cancelled request after dispatch (guarded=%s)',
  async (guarded) => {
    const started = gate();
    const release = gate();
    const check = vi.fn(async () => pass);
    const { source, sourceModel, target } = route(check);
    if (!guarded) target.inputGuardrails = [];
    target.model = new ScriptedModel([
      modelStreamResponder(async ({ request }) => {
        started.resolve();
        await release.promise;
        request.signal?.throwIfAborted();
        return [];
      }),
      [assistantMessage('retried')],
    ]);
    const runner = new Runner({ runHandoffInputGuardrails: true });
    const result = await runner.run(source, 'start', { stream: true });
    const reader = result.toStream().values();
    await Promise.race([started.promise, result.completed]);
    await reader.return!();
    release.resolve();
    await result.completed;
    expect(result.state._currentTurn).toBe(2);
    const state = await RunState.fromString(source, result.state.toString());
    const resumed = await runner.run(source, state);
    expect(resumed.finalOutput).toBe('retried');
    expect(resumed.state._currentTurn).toBe(2);
    expect(sourceModel.calls).toHaveLength(1);
    expect(check).toHaveBeenCalledTimes(guarded ? 2 : 0);
  },
);

it('runs a new check for each return to the destination', async () => {
  const check = vi.fn(async () => pass);
  const { source, target, sourceModel } = route(check);
  target.handoffs = [source];
  target.model = new ScriptedModel([
    [functionCall('transfer_to_Source', '{}', { callId: 'return' })],
    [assistantMessage('done')],
  ]);
  sourceModel.enqueue([
    functionCall('transfer_to_Target', '{}', { callId: 'again' }),
  ]);
  const result = await run(source, 'start', {
    runHandoffInputGuardrails: true,
  });
  expect(result.finalOutput).toBe('done');
  expect(check).toHaveBeenCalledTimes(2);
});

function approval(name = 'permit') {
  const execute = vi.fn(async () => 'approved');
  const action = tool({
    name,
    description: name,
    parameters: z.object({}),
    needsApproval: true,
    execute,
  });
  const call = functionCall(name, '{}', { callId: name });
  return { execute, action, call };
}

function pausedRoute(check: InputGuardrail['execute']) {
  const { source, targetModel } = route(check);
  const { execute, action, call } = approval();
  source.tools = [action];
  source.model = new ScriptedModel([[call, transfer()]]);
  return { source, execute, targetModel };
}

it('requires another model turn before staging input for a pending transfer', async () => {
  const { source, execute, targetModel } = pausedRoute(async () => pass);
  source.toolUseBehavior = 'stop_on_first_tool';
  const { state } = await run(source, 'start', { maxTurns: 1 });
  const before = state.toString();
  expect(() => state.addInput('too late')).toThrow(/no remaining model turns/);
  expect(state.toString()).toBe(before);
  expect(execute).not.toHaveBeenCalled();
  expect(targetModel.calls).toHaveLength(0);
});

it.each([true, false])(
  'requires the opt-in before approved work and checks staged input separately (restore=%s)',
  async (restore) => {
    const inputs: unknown[] = [];
    const { source, execute, targetModel } = pausedRoute(async ({ input }) => {
      inputs.push(input);
      return pass;
    });
    const runner = new Runner({ runHandoffInputGuardrails: true });
    const paused = await runner.run(source, 'start');
    const json = JSON.parse(paused.state.toString());
    expect(json).toMatchObject({
      $schemaVersion: '1.27',
      requiresHandoffInputGuardrails: true,
    });
    const state = restore
      ? await RunState.fromString<undefined, typeof source>(
          source,
          paused.state.toString(),
        )
      : paused.state;
    state.approve(state.getInterruptions()[0]!);
    state.addInput([user('staged')]);
    await expect(run(source, state)).rejects.toThrow(
      /requires runHandoffInputGuardrails/,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(targetModel.calls).toHaveLength(0);
    const result = await runner.run(source, state);
    expect(result.finalOutput).toBe('done');
    expect(execute).toHaveBeenCalledOnce();
    expect(inputs).toEqual([
      [user('staged')],
      targetModel.calls[0].request.input,
    ]);
    expect(inputs[1]).toContainEqual(
      expect.objectContaining({ role: 'user', content: 'start' }),
    );
  },
);

it('keeps the checkpoint available while staged input is still being checked', async () => {
  const filtered = gate();
  const release = gate();
  const { source, targetModel } = pausedRoute(async () => pass);
  const { state, interruptions } = await run(source, 'start', {
    runHandoffInputGuardrails: true,
  });
  state.approve(interruptions[0]!);
  state.addInput([user('staged')]);
  const runner = new Runner({
    runHandoffInputGuardrails: true,
    inputGuardrails: [
      {
        name: 'staged',
        execute: async () => {
          await release.promise;
          return pass;
        },
      },
    ],
  });
  const result = await runner.run(source, state, {
    stream: true,
    callModelInputFilter: ({ modelData }) => {
      // Let the runner finish processing the filter and wait for the staged check.
      setTimeout(filtered.resolve, 0);
      return modelData;
    },
  });
  await Promise.race([filtered.promise, result.completed]);
  try {
    expect(targetModel.calls).toHaveLength(0);
    expect(JSON.parse(result.state.toString()).pendingInput).toEqual([
      user('staged'),
    ]);
  } finally {
    release.resolve();
    await result.completed;
  }
  expect(result.finalOutput).toBe('done');
});

it('requires both configured policies when a protected run uses local MCP approvals', async () => {
  const { source, execute } = pausedRoute(async () => pass);
  source.mcpConfig = { toolNeedsApproval: true };
  const runner = new Runner({ runHandoffInputGuardrails: true });
  const { state } = await runner.run(source, 'start');
  const saved = state.toString();
  expect(JSON.stringify(state)).toBe(saved);
  expect(() => state.toJSON()).toThrow(/state\.toString/);
  await expect(
    RunState.fromString(source.clone({ mcpConfig: {} }), saved),
  ).rejects.toThrow(/MCP approval policy/);
  const restored = await RunState.fromString(source, saved);
  restored.approve(restored.getInterruptions()[0]!);
  await expect(run(source, restored)).rejects.toThrow(
    /requires runHandoffInputGuardrails/,
  );
  expect(execute).not.toHaveBeenCalled();
  expect((await runner.run(source, restored)).finalOutput).toBe('done');
  expect(execute).toHaveBeenCalledOnce();
});

it('rejects a requirement attached to an old schema or missing from a protected leaf', async () => {
  const { source } = pausedRoute(async () => pass);
  const paused = await run(source, 'start', {
    runHandoffInputGuardrails: true,
  });
  const snapshot = JSON.parse(paused.state.toString());
  for (const invalid of [
    { ...snapshot, $schemaVersion: '1.26' },
    { ...snapshot, requiresHandoffInputGuardrails: undefined },
  ]) {
    await expect(
      RunState.fromString(source, JSON.stringify(invalid)),
    ).rejects.toThrow(/handoff guardrail requirement/);
  }
});

it('rechecks after recovery without repeating approved work', async () => {
  const check = vi.fn(async () => pass);
  const { source, execute, targetModel } = pausedRoute(check);
  const session = new UncertainAppendSession();
  const options = { session, runHandoffInputGuardrails: true };
  const { state } = await run(source, 'start', options);
  state.approve(state.getInterruptions()[0]!);
  session.failNextAppend('after');
  await expect(run(source, state, options)).rejects.toThrow(
    /acknowledgement lost/,
  );
  expect(check).not.toHaveBeenCalled();
  const recovered = await RunState.fromString(source, state.toString());
  const result = await run(source, recovered, { ...options, stream: true });
  await result.completed;
  expect(execute).toHaveBeenCalledOnce();
  expect(check).toHaveBeenCalledOnce();
  expect(targetModel.calls).toHaveLength(1);
});

it('keeps staged parent input out of an interrupted child until the parent transfers', async () => {
  const {
    source,
    execute,
    targetModel: childModel,
  } = pausedRoute(async () => pass);
  const inputs: unknown[] = [];
  const { target, targetModel } = route(async ({ input }) => {
    inputs.push(input);
    return pass;
  });
  const parent = new Agent({
    name: 'Parent',
    model: new ScriptedModel([
      [
        functionCall('child', { input: 'start' }, { callId: 'child' }),
        transfer(),
      ],
    ]),
    tools: [source.asTool({ toolName: 'child', toolDescription: 'child' })],
    handoffs: [target],
    toolUseBehavior: 'stop_on_first_tool',
  });
  const runner = new Runner({ runHandoffInputGuardrails: true });
  const paused = await runner.run(parent, 'start');
  paused.state.addInput([user('parent only')]);
  const state = await RunState.fromString(parent, paused.state.toString());
  state.approve(state.getInterruptions()[0]);
  const result = await runner.run(parent, state);
  expect(result.lastAgent).toBe(target);
  expect(execute).toHaveBeenCalledOnce();
  expect(childModel.calls[0].request.input).not.toContainEqual(
    user('parent only'),
  );
  expect(inputs).toEqual([
    [user('parent only')],
    targetModel.calls[0].request.input,
  ]);
  expect(targetModel.calls[0].request.input).toContainEqual(
    user('parent only'),
  );
});

it.each(['restored', 'namespaced'])(
  'checks the bound %s child before resuming approved siblings',
  async (mode) => {
    const check = vi.fn(async () => pass);
    const { source, execute, targetModel } = pausedRoute(check);
    const sibling = approval('sibling');
    const runConfig = { runHandoffInputGuardrails: true };
    const child = source.asTool({
      toolName: 'child',
      toolDescription: 'child',
      runConfig,
    });
    const namespaced = mode === 'namespaced';
    const parent = new Agent({
      name: 'Parent',
      model: new ScriptedModel([
        [
          functionCall('child', '{"input":"start"}', {
            callId: 'child',
            namespace: namespaced ? 'routing' : undefined,
          }),
          sibling.call,
        ],
        [assistantMessage('done')],
      ]),
      tools: [
        ...(namespaced
          ? toolNamespace({
              name: 'routing',
              description: 'Routing',
              tools: [child],
            })
          : [
              source.asTool({
                toolName: 'child',
                toolDescription: 'disabled',
                isEnabled: false,
                runConfig: { runHandoffInputGuardrails: true },
              }),
              child,
            ]),
        sibling.action,
      ],
    });
    const paused = await run(parent, 'start');
    expect(paused.interruptions).toHaveLength(2);
    const snapshot = JSON.parse(paused.state.toString());
    expect(snapshot.$schemaVersion).toBe('1.27');
    expect(snapshot).not.toHaveProperty('requiresHandoffInputGuardrails');
    const state = namespaced
      ? paused.state
      : await RunState.fromString<undefined, typeof parent>(
          parent,
          paused.state.toString(),
        );
    for (const item of state.getInterruptions()) state.approve(item);
    runConfig.runHandoffInputGuardrails = false;
    await expect(run(parent, state)).rejects.toThrow(
      /requires runHandoffInputGuardrails/,
    );
    expect(sibling.execute).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    runConfig.runHandoffInputGuardrails = true;
    const result = await run(parent, state);
    expect(result.finalOutput).toBe('done');
    expect(sibling.execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    expect(targetModel.calls).toHaveLength(1);
  },
);

it.each([false, true])(
  'checks the enabled grandchild before running approved siblings (restored=%s)',
  async (restore) => {
    const check = vi.fn(async () => pass);
    const { source, execute } = pausedRoute(check);
    const sibling = approval('sibling');
    const runConfig = { runHandoffInputGuardrails: true };
    const childContext = { enabled: true };
    const enabled = vi.fn((context: unknown) => context === childContext);
    const child = new Agent({
      name: 'Child',
      tools: [
        source.asTool({
          toolName: 'grandchild',
          toolDescription: 'disabled',
          isEnabled: false,
        }),
        source.asTool({
          toolName: 'grandchild',
          toolDescription: 'enabled',
          isEnabled: async ({ runContext }) => enabled(runContext.context),
          runConfig,
        }),
      ],
      model: new ScriptedModel([
        [functionCall('grandchild', '{"input":"hello"}', { callId: 'inner' })],
        [assistantMessage('child done')],
      ]),
    });
    const parent = new Agent({
      name: 'Parent',
      tools: [
        child.asTool({
          toolName: 'child',
          toolDescription: 'child',
          runOptions: { context: childContext },
        }),
        sibling.action,
      ],
      model: new ScriptedModel([
        [
          functionCall('child', '{"input":"hello"}', { callId: 'outer' }),
          sibling.call,
        ],
        [assistantMessage('done')],
      ]),
    });
    const paused = await run(parent, 'start');
    expect(paused.interruptions).toHaveLength(2);
    const state = restore
      ? await RunState.fromString<undefined, typeof parent>(
          parent,
          paused.state.toString(),
        )
      : paused.state;
    for (const item of state.getInterruptions()) state.approve(item);
    runConfig.runHandoffInputGuardrails = false;
    await expect(run(parent, state)).rejects.toThrow(
      /requires runHandoffInputGuardrails/,
    );
    expect(sibling.execute).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    enabled.mockClear();
    runConfig.runHandoffInputGuardrails = true;
    expect((await run(parent, state)).finalOutput).toBe('done');
    expect(sibling.execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    // One selection during restoration and one for the child's next model turn.
    expect(enabled).toHaveBeenCalledTimes(2);
  },
);

it('checks a rebound child policy before approved siblings execute', async () => {
  const client: SandboxClient = {
    backendId: 'test',
    create: async () => scriptedSandboxSession(),
    resume: async () => scriptedSandboxSession(),
  };
  const { source, execute } = pausedRoute(async () => pass);
  const sibling = approval('sibling');
  let protectedTool = true;
  const parent = new SandboxAgent({
    name: 'Parent',
    capabilities: [],
    tools: [
      ...[true, false].map((enabled) =>
        source.asTool({
          toolName: 'child',
          toolDescription: 'Child',
          runConfig: { runHandoffInputGuardrails: enabled },
          isEnabled: () => enabled === protectedTool,
        }),
      ),
      sibling.action,
    ],
    model: new ScriptedModel([
      [
        functionCall('child', '{"input":"hello"}', { callId: 'child' }),
        sibling.call,
      ],
      [assistantMessage('done')],
    ]),
  });
  const { state } = await run(parent, 'begin', { sandbox: { client } });
  expect(state.getInterruptions()).toHaveLength(2);
  for (const item of state.getInterruptions()) state.approve(item);
  const sandbox = { client, sessionState: scriptedSandboxSession().state };
  protectedTool = false;
  await expect(run(parent, state, { sandbox })).rejects.toThrow(
    /requires runHandoffInputGuardrails/,
  );
  expect(sibling.execute).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  protectedTool = true;
  const resumed = await run(parent, state, { sandbox });
  expect(resumed.finalOutput).toBe('done');
  expect(sibling.execute).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledOnce();
});

it('retires a failed child before the next parent approval', async () => {
  const { source, execute, targetModel } = pausedRoute(async () => ({
    tripwireTriggered: true,
    outputInfo: null,
  }));
  const later = approval('later');
  const parent = new Agent({
    name: 'Parent',
    tools: [
      source.asTool({
        toolName: 'child',
        toolDescription: 'Child',
        runConfig: { runHandoffInputGuardrails: true },
      }),
      later.action,
    ],
    model: new ScriptedModel([
      [functionCall('child', '{"input":"hello"}', { callId: 'child' })],
      [later.call],
      [assistantMessage('done')],
    ]),
  });
  const paused = await run(parent, 'start');
  paused.state.approve(paused.interruptions[0]!);
  const next = await run(parent, paused.state);
  expect(next.interruptions).toHaveLength(1);
  expect(targetModel.calls).toHaveLength(0);
  const restored = await RunState.fromString(parent, next.state.toString());
  restored.approve(restored.getInterruptions()[0]!);
  expect((await run(parent, restored)).finalOutput).toBe('done');
  expect(execute).toHaveBeenCalledOnce();
  expect(later.execute).toHaveBeenCalledOnce();
});

it('does not inherit the parent opt-in in a child run', async () => {
  const check = vi.fn(async () => pass);
  const { source, targetModel } = route(check);
  const parent = new Agent({
    name: 'Parent',
    model: new ScriptedModel([
      [functionCall('child', '{"input":"start"}', { callId: 'child' })],
      [assistantMessage('done')],
    ]),
    tools: [source.asTool({ toolName: 'child', toolDescription: 'child' })],
  });
  await run(parent, 'start', { runHandoffInputGuardrails: true });
  expect(targetModel.calls).toHaveLength(1);
  expect(check).not.toHaveBeenCalled();
});

it.each([{ previousResponseId: 'resp_1' }, { conversationId: 'conv_1' }])(
  'refuses opaque history only on a guarded transfer (%o)',
  async (options) => {
    const check = vi.fn(async () => pass);
    const { source, targetModel } = route(check);
    const runner = new Runner({ runHandoffInputGuardrails: true });
    await expect(runner.run(source, 'start', options)).rejects.toBeInstanceOf(
      UserError,
    );
    expect(check).not.toHaveBeenCalled();
    expect(targetModel.calls).toHaveLength(0);
    const unguarded = route(check);
    unguarded.target.inputGuardrails = [];
    expect(
      (await runner.run(unguarded.source, 'start', options)).finalOutput,
    ).toBe('done');
  },
);

it('does not repeat the entry check on a resumed destination tool turn', async () => {
  const check = vi.fn(async () => pass);
  const { source, target } = route(check);
  const { action, call } = approval();
  target.tools = [action];
  target.model = new ScriptedModel([[call], [assistantMessage('done')]]);
  const runner = new Runner({ runHandoffInputGuardrails: true });
  const paused = await runner.run(source, 'start');
  const state = await RunState.fromString(source, paused.state.toString());
  state.approve(state.getInterruptions()[0]!);
  const result = await runner.run(source, state);
  expect(result.finalOutput).toBe('done');
  expect(check).toHaveBeenCalledOnce();
});
