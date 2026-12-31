import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { removeAllTools } from '../src/extensions';
import { FakeShell } from './stubs';
import { UncertainAppendSession } from './fixtures/sessionWriteRecovery';
import {
  Agent,
  attachClientToolSearchExecutor,
  getDefaultModelSettings,
  handoff,
  type ClientToolSearchExecutor,
  type ModelRequest,
  RunContext,
  Runner,
  shellTool,
  RunState,
  ToolCallError,
  UserError,
  tool,
  toolNamespace,
} from '../src';
import {
  ScriptedModel,
  assistantMessage as message,
  functionCall,
} from '../src/testing';

function call(name: string, callId: string) {
  return functionCall(
    name,
    {},
    {
      callId,
      namespace: name === 'protected_tool' ? 'secure' : undefined,
    },
  );
}

describe('nested approval restoration', () => {
  // ScriptedModel keeps its history private. A provider can expose mutable
  // request counters that reset when another worker rebuilds the graph.
  class CountingModel extends ScriptedModel {
    requests = 0;
    override async getResponse(request: ModelRequest) {
      this.requests++;
      return super.getResponse(request);
    }
  }

  function specialist(model: ScriptedModel = new CountingModel()) {
    const execute = vi.fn(async () => 'booked');
    const agent = new Agent({
      name: 'Booking',
      model,
      tools: [
        tool({
          name: 'book',
          description: 'Book a table',
          parameters: z.object({}),
          needsApproval: true,
          execute,
        }),
      ],
    });
    return { agent, model, execute };
  }

  function createGraph(dinnerEnabled = true) {
    const dinner = specialist();
    const lunch = specialist();
    const model = new ScriptedModel();
    const manager = new Agent({
      name: 'Manager',
      model,
      tools: [
        ...toolNamespace({
          name: 'dinner',
          description: 'Dinner',
          tools: [
            dinner.agent.asTool({
              toolName: 'booking',
              toolDescription: 'Book dinner',
              isEnabled: dinnerEnabled,
            }),
          ],
        }),
        ...toolNamespace({
          name: 'lunch',
          description: 'Lunch',
          tools: [
            lunch.agent.asTool({
              toolName: 'booking',
              toolDescription: 'Book lunch',
              needsApproval: true,
            }),
          ],
        }),
      ],
    });
    return { manager, model, dinner, lunch };
  }

  function bookingCall(namespace: string) {
    return functionCall(
      'booking',
      { input: namespace },
      { namespace, callId: namespace },
    );
  }

  function fixedPair(reverse: boolean) {
    const east = specialist(new ScriptedModel());
    const west = specialist(new ScriptedModel());
    const tools = [
      east.agent.asTool({ toolName: 'east', toolDescription: 'East' }),
      west.agent.asTool({ toolName: 'west', toolDescription: 'West' }),
    ];
    const model = new ScriptedModel();
    const manager = new Agent({
      name: 'Manager',
      model,
      tools: reverse ? tools.reverse() : tools,
    });
    return { manager, model, east, west };
  }

  it.each([
    'shared',
    'fixed',
    'configured',
    'configured effort',
    'pinned',
    'pinned override',
    'pinned replacement',
    'replaced',
    'summary',
    'guarded summary',
    'fallback',
    'in-place fallback',
    'guarded fallback',
    'literal fallback',
    'stable',
  ] as const)(
    'checks v0.25.0 approval ownership without changing new keys (%s)',
    async (route) => {
      const fallback = route.endsWith('fallback');
      function graph() {
        function desk(settings?: { store: boolean } | { maxTokens: number }) {
          const execute = vi.fn(async () => 'checked');
          const agent = new Agent({
            name: 'desk',
            model: route.startsWith('pinned') ? 'gpt-6-luna' : undefined,
            modelSettings: settings,
            tools: [
              tool({
                name: 'check_status',
                description: 'Check status',
                parameters: z.object({}),
                needsApproval: true,
                execute,
              }),
            ],
          });
          return { agent, execute };
        }
        const a = desk();
        const keepDefaults =
          route === 'pinned' || route === 'pinned replacement';
        const b = keepDefaults
          ? desk()
          : desk(route === 'stable' ? { maxTokens: 512 } : { store: false });
        if (keepDefaults) b.agent.modelSettings.store = false;
        if (route === 'replaced') {
          a.agent.model = b.agent.model = 'scripted';
          a.agent.modelSettings = { ...a.agent.modelSettings };
        } else if (route === 'pinned replacement') {
          a.agent.modelSettings = getDefaultModelSettings();
        } else if (fallback) {
          const base =
            route === 'literal fallback'
              ? { reasoning: { effort: 'low' as const } }
              : getDefaultModelSettings('gpt-6-astra');
          const defaults = a.agent.modelSettings;
          if (route === 'fallback') {
            a.agent.modelSettings = { ...base, ...defaults };
          } else {
            if (route === 'in-place fallback' || defaults.reasoning)
              Object.assign(base, defaults);
            a.agent.modelSettings = base;
          }
        } else if (route === 'summary' || route === 'guarded summary') {
          const settings = a.agent.modelSettings;
          if (route === 'summary') settings.reasoning ??= {};
          if (settings.reasoning) settings.reasoning.summary = 'auto';
          b.agent.modelSettings = {
            reasoning: { effort: 'none', summary: 'detailed' },
          };
        }
        if (fallback || route === 'configured effort') {
          b.agent.modelSettings = { reasoning: { effort: 'medium' } };
        }
        const root = new Agent({
          name: 'root',
          handoffs: [
            handoff(a.agent, { toolNameOverride: 'select' }),
            handoff(b.agent, {
              toolNameOverride: route === 'fixed' ? 'other' : 'select',
              isEnabled: false,
            }),
          ],
        });
        return { root, a, b };
      }
      const model = new ScriptedModel([
        [call('select', 'go')],
        [call('check_status', 'pending')],
        [message('Done')],
      ]);
      const runner = new Runner({
        tracingDisabled: true,
        modelProvider: { getModel: async () => model },
      });
      try {
        const configured =
          route === 'configured'
            ? 'gpt-6-luna'
            : route === 'configured effort'
              ? 'gpt-6-astra'
              : undefined;
        // Recreate the released settings and assert the key observed on v0.25.0.
        vi.stubEnv('OPENAI_DEFAULT_MODEL', configured ?? 'gpt-5.6-luna');
        const released = graph();
        const paused = await runner.run(released.root, 'Start');
        const saved = paused.state.toString();
        expect(JSON.parse(saved).currentAgent.identity ?? 'desk').toBe(
          route === 'configured' ||
            route === 'stable' ||
            route === 'pinned' ||
            route === 'pinned override' ||
            fallback
            ? 'desk#2'
            : 'desk',
        );
        vi.stubEnv('OPENAI_DEFAULT_MODEL', configured);
        const { root, a, b } = graph();
        const direct = new RunState(new RunContext(), 'Start', root, 3);
        direct.setCurrentAgent(a.agent);
        expect(JSON.parse(direct.toString()).currentAgent.identity).toBe(
          fallback || route === 'configured effort' ? undefined : 'desk#2',
        );
        // The restore environment need not match the construction environment.
        vi.stubEnv(
          'OPENAI_DEFAULT_MODEL',
          configured ? undefined : 'gpt-6-luna',
        );
        const restore = RunState.fromString(root, saved);
        if (
          route === 'shared' ||
          route === 'replaced' ||
          route === 'pinned replacement' ||
          route === 'pinned override' ||
          route === 'summary' ||
          route === 'guarded summary' ||
          fallback
        ) {
          await expect(restore).rejects.toThrow(/ambiguous nested handoff/i);
          await expect(
            RunState.fromString(root, direct.toString()),
          ).rejects.toThrow(/ambiguous nested handoff/i);
          return;
        }
        const state = await restore;
        if (configured) {
          const restored = await RunState.fromString(root, direct.toString());
          expect(restored.currentAgent).toBe(a.agent);
        }
        expect(state.currentAgent).toBe(a.agent);
        const [request] = state.getInterruptions();
        expect(request.agent).toBe(a.agent);
        expect(state._toolUseTracker.hasUsedTools(a.agent)).toBe(true);
        expect(state._toolUseTracker.hasUsedTools(b.agent)).toBe(false);
        state.approve(request);
        await runner.run(root, state);
        expect(a.execute).toHaveBeenCalledOnce();
        expect(b.execute).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('refuses an ordinal when only the new worker needs fallback settings', async () => {
    function graph() {
      const a = new Agent({
        name: 'desk',
        modelSettings: getDefaultModelSettings().reasoning
          ? {}
          : getDefaultModelSettings('gpt-5.6-luna'),
      });
      a.model = 'gpt-6-luna';
      const b = new Agent({ name: 'desk', model: 'gpt-6-luna' });
      const root = new Agent({ name: 'root', handoffs: [a, b] });
      const state = new RunState(new RunContext(), 'Start', root, 3);
      state.setCurrentAgent(a);
      return { root, saved: state.toString() };
    }
    try {
      vi.stubEnv('OPENAI_DEFAULT_MODEL', 'gpt-5.6-luna');
      const { saved } = graph();
      expect(JSON.parse(saved).currentAgent.identity).toBe('desk#2');
      vi.stubEnv('OPENAI_DEFAULT_MODEL', undefined);
      const current = graph();
      expect(JSON.parse(current.saved).currentAgent.identity).toBeUndefined();
      await expect(RunState.fromString(current.root, saved)).rejects.toThrow(
        /ambiguous nested handoff/i,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not infer historical sharing from a clone with a conditional summary', async () => {
    function graph() {
      const settings = getDefaultModelSettings();
      const a = new Agent({
        name: 'desk',
        modelSettings: settings,
        resetToolChoice: false,
      });
      const b = a.clone({
        resetToolChoice: true,
        ...(settings.reasoning && {
          modelSettings: {
            ...settings,
            reasoning: { ...settings.reasoning, summary: 'auto' },
          },
        }),
      });
      return { root: new Agent({ name: 'root', handoffs: [a, b] }), a };
    }
    try {
      vi.stubEnv('OPENAI_DEFAULT_MODEL', 'gpt-5.6-luna');
      const { root, a } = graph();
      const state = new RunState(new RunContext(), 'Start', root, 3);
      state.setCurrentAgent(a);
      const saved = state.toString();
      expect(JSON.parse(saved).currentAgent.identity).toBe('desk#2');
      vi.stubEnv('OPENAI_DEFAULT_MODEL', undefined);
      await expect(RunState.fromString(graph().root, saved)).rejects.toThrow(
        /ambiguous nested handoff/i,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['fixed', 'shared'])(
    'checks the saved recipient after cancellation filters out the %s handoff',
    async (route) => {
      const controller = new AbortController();
      function graph(saving: boolean) {
        const a = new Agent({ name: 'desk' });
        const b = new Agent({ name: 'desk', modelSettings: { store: false } });
        const root = new Agent({
          name: 'root',
          handoffs: [
            handoff(a, {
              toolNameOverride: 'select',
              isEnabled: route === 'fixed' || saving,
              inputFilter(data) {
                controller.abort(new Error('stop'));
                return { ...data, newItems: [] };
              },
            }),
            handoff(b, {
              toolNameOverride: route === 'fixed' ? 'other' : 'select',
              isEnabled: route === 'fixed' || !saving,
            }),
          ],
        });
        return { root, a };
      }
      const runner = new Runner({
        tracingDisabled: true,
        model: new ScriptedModel([[call('select', 'go')], [message('Done')]]),
      });
      try {
        vi.stubEnv('OPENAI_DEFAULT_MODEL', 'gpt-5.6-luna');
        const released = graph(true);
        const state = new RunState(new RunContext(), 'Start', released.root, 4);
        await expect(
          runner.run(released.root, state, { signal: controller.signal }),
        ).rejects.toThrow('stop');
        const saved = state.toString();
        expect(JSON.parse(saved).currentStep.type).toBe('next_step_handoff');
        vi.stubEnv('OPENAI_DEFAULT_MODEL', undefined);
        const { root, a } = graph(false);
        const restore = RunState.fromString(root, saved);
        if (route === 'shared') {
          await expect(restore).rejects.toThrow(/ambiguous nested handoff/i);
        } else {
          expect((await runner.run(root, await restore)).lastAgent).toBe(a);
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('retains a fixed handoff owner through a filtered Session retry after an upgrade', async () => {
    function graph() {
      const owner = new Agent({ name: 'desk' });
      const other = new Agent({
        name: 'desk',
        modelSettings: { store: false },
      });
      const root = new Agent({
        name: 'root',
        tools: [
          tool({
            name: 'confirm',
            description: 'Confirm',
            parameters: z.object({}),
            needsApproval: true,
            execute: async () => 'ok',
          }),
        ],
        handoffs: [
          handoff(owner, {
            toolNameOverride: 'select',
            inputFilter: (data) => data,
          }),
          handoff(other, { toolNameOverride: 'other' }),
        ],
      });
      return { owner, root };
    }
    const session = new UncertainAppendSession();
    const runner = new Runner({
      tracingDisabled: true,
      model: new ScriptedModel([
        [call('confirm', 'approval'), call('select', 'go')],
        [message('Done')],
      ]),
    });
    try {
      vi.stubEnv('OPENAI_DEFAULT_MODEL', 'gpt-5.6-luna');
      const released = graph();
      const paused = await runner.run(released.root, 'Start', { session });
      const pending = paused.state.toString();
      paused.state.approve(paused.interruptions[0]);
      session.failNextAppend('before');
      await expect(
        runner.run(released.root, paused.state, { session }),
      ).rejects.toThrow();
      const saved = paused.state.toString();
      vi.stubEnv('OPENAI_DEFAULT_MODEL', undefined);
      const { owner, root } = graph();
      // A fixed name alone does not prove the owner before the transfer runs.
      await expect(RunState.fromString(root, pending)).rejects.toThrow(
        /ambiguous nested handoff/i,
      );
      const state = await RunState.fromString(root, saved);
      const result = await runner.run(root, state, { session });
      expect(result.lastAgent).toBe(owner);
      const transfer = result.newItems.find(
        (item) => item.type === 'handoff_output_item',
      );
      expect(transfer?.targetAgent).toBe(owner);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['east', 'west'] as const)(
    'restores the pending %s tool by its fixed key after registration order changes',
    async (selected) => {
      const runner = new Runner({ tracingDisabled: true });
      const live = fixedPair(false);
      live.model.enqueue([
        functionCall(selected, { input: 'Start' }, { callId: 'outer' }),
      ]);
      live[selected].model.enqueue([call('book', 'inner')]);
      const paused = await runner.run(live.manager, 'Start');
      expect(paused.interruptions[0].agent).toBe(live[selected].agent);
      const pending = paused.state.toString();
      paused.state.approve(paused.interruptions[0]);
      const approved = paused.state.toString();

      for (const saved of [pending, approved]) {
        const fresh = fixedPair(true);
        const idle = fresh[selected === 'east' ? 'west' : 'east'];
        const restored = await RunState.fromString(fresh.manager, saved);
        const [request] = restored.getInterruptions();
        expect(request.agent).toBe(fresh[selected].agent);
        if (saved === pending) restored.approve(request);
        fresh[selected].model.enqueue([message('Booked')]);
        fresh.model.enqueue([message('Done')]);
        const result = await runner.run(fresh.manager, restored);
        expect(result.finalOutput).toBe('Done');
        expect(result.interruptions).toHaveLength(0);
        expect(fresh[selected].execute).toHaveBeenCalledOnce();
        expect(idle.execute).not.toHaveBeenCalled();
        expect(idle.model.lastCall).toBeUndefined();
      }
    },
  );

  it.each([false, true])(
    'restores one pending invocation for equivalent calls in one response (wrapped=%s)',
    async (wrapped) => {
      function build() {
        const child = specialist(new ScriptedModel());
        const delegate: Agent<any, any> = wrapped
          ? wrapManager(child.agent)
          : child.agent;
        const model = new ScriptedModel();
        const manager = new Agent({
          name: 'Manager',
          model,
          tools: [
            delegate.asTool({ toolName: 'east', toolDescription: 'East' }),
          ],
        });
        return { manager, model, child, delegate };
      }
      const runner = new Runner({ tracingDisabled: true });
      const live = build();
      live.model.enqueue([
        functionCall(
          'east',
          { input: 'Start' },
          { callId: 'shared', id: 'first' },
        ),
        functionCall('east', '{ "input": "Start" }', {
          callId: 'shared',
          id: 'second',
        }),
      ]);
      live.child.model.enqueue([call('book', 'inner')]);
      const paused = await runner.run(live.manager, 'Start');
      expect(paused.interruptions).toHaveLength(1);
      expect(live.child.execute).not.toHaveBeenCalled();
      const fresh = build();
      if (wrapped)
        fresh.delegate.model = new ScriptedModel([[message('Booked')]]);
      const state = await RunState.fromString(
        fresh.manager,
        paused.state.toString(),
      );
      const requests = state.getInterruptions();
      expect(requests).toHaveLength(1);
      expect(requests[0].agent).toBe(fresh.child.agent);
      state.approve(requests[0]);
      fresh.model.enqueue([message('Done')]);
      fresh.child.model.enqueue([message('Booked')]);
      const result = await runner.run(fresh.manager, state);
      expect(result.finalOutput).toBe('Done');
      expect(result.interruptions).toHaveLength(0);
      expect(fresh.child.execute).toHaveBeenCalledOnce();
      expect(fresh.child.model.calls).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'keeps identical parallel requests on their saved fixed calls after reordering (deferred=%s)',
    async (defer) => {
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: defer ? 1 : undefined },
      });
      const live = fixedPair(false);
      // Request order differs from registration order. Both children reuse the same local ID.
      live.model.enqueue(
        ['west', 'east'].map((name) =>
          functionCall(name, { input: 'Start' }, { callId: name }),
        ),
      );
      for (const child of [live.east, live.west])
        child.model.enqueue([call('book', 'inner')]);
      const paused = await runner.run(live.manager, 'Start');
      const [west, east] = paused.interruptions;
      expect(west.agent).toBe(live.west.agent);
      expect(east.agent).toBe(live.east.agent);
      paused.state.approve(east);
      if (defer) {
        // West asks again before the approved east call fails worker validation.
        const settings = live.east.agent.modelSettings;
        runner.once('agent_tool_end', () => {
          live.east.agent.modelSettings = {
            reasoning: { experimental: { persistent: { deadline: '24h' } } },
          };
        });
        await expect(runner.run(live.manager, paused.state)).rejects.toThrow(
          'top-level',
        );
        live.east.agent.modelSettings = settings;
        expect(live.east.execute).not.toHaveBeenCalled();
        expect(live.west.execute).not.toHaveBeenCalled();
      }
      const fresh = fixedPair(true);
      const restored = await RunState.fromString(
        fresh.manager,
        paused.state.toString(),
      );
      const requests = restored.getInterruptions();
      expect(requests[0].agent).toBe(fresh.west.agent);
      expect(requests[1].agent).toBe(fresh.east.agent);
      fresh.east.model.enqueue([message('Booked')]);
      const partial = await runner.run(fresh.manager, restored);
      expect(fresh.east.execute).toHaveBeenCalledOnce();
      expect(fresh.west.execute).not.toHaveBeenCalled();
      expect(partial.interruptions).toHaveLength(1);
      expect(partial.interruptions[0].agent).toBe(fresh.west.agent);
      partial.state.reject(partial.interruptions[0]);
      fresh.west.model.enqueue([message('Declined')]);
      fresh.model.enqueue([message('Done')]);
      expect((await runner.run(fresh.manager, partial.state)).finalOutput).toBe(
        'Done',
      );
      expect(fresh.east.execute).toHaveBeenCalledOnce();
      expect(fresh.west.execute).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'requires independent proof for a completed sibling (rotated=%s)',
    async (rotated) => {
      function graph() {
        const graph = fixedPair(false);
        graph.manager.tools.push(
          specialist(new ScriptedModel()).agent.asTool({
            toolName: 'north',
            toolDescription: 'North',
          }),
        );
        return graph;
      }
      const runner = new Runner({ tracingDisabled: true });
      const live = graph();
      live.model.enqueue(
        ['east', 'west'].map((name) =>
          functionCall(name, { input: 'Start' }, { callId: name }),
        ),
      );
      for (const child of [live.east, live.west])
        child.model.enqueue([call('book', 'inner')]);
      const paused = await runner.run(live.manager, 'Start');
      expect(paused.interruptions[0].agent).toBe(live.east.agent);
      paused.state.approve(paused.interruptions[0], { alwaysApprove: true });
      live.east.model.enqueue([message('Booked')]);
      const partial = await runner.run(live.manager, paused.state);
      expect(live.east.execute).toHaveBeenCalledOnce();
      expect(live.west.execute).not.toHaveBeenCalled();
      expect(partial.interruptions).toHaveLength(1);
      expect(partial.interruptions[0].agent).toBe(live.west.agent);
      const fresh = graph();
      if (rotated) fresh.manager.tools.push(fresh.manager.tools.shift()!);
      await expect(
        RunState.fromString(fresh.manager, partial.state.toString()),
      ).rejects.toThrow(/ambiguous nested approval/i);
    },
  );

  it.each(['approve', 'reject', 'approve before saving'])(
    'resumes a namespaced agent tool after restore (%s)',
    async (decision) => {
      const runner = new Runner({ tracingDisabled: true });
      const initial = createGraph();
      initial.model.enqueue([bookingCall('dinner')]);
      initial.dinner.model.enqueue([call('book', 'inner')]);
      const paused = await runner.run(initial.manager, 'Start');
      expect(paused.interruptions[0].agent).toBe(initial.dinner.agent);
      if (decision === 'approve before saving') {
        paused.state.approve(paused.interruptions[0]);
      }
      const { manager, model, dinner, lunch } = createGraph();
      if (decision !== 'approve before saving') {
        manager.tools.reverse();
      }
      model.enqueue([message('Done')]);
      dinner.model.enqueue([message('Booking finished')]);
      const restored = await RunState.fromString(
        manager,
        paused.state.toString(),
      );
      const [request] = restored.getInterruptions();
      expect(request.agent).toBe(dinner.agent);
      if (decision === 'reject') {
        restored.reject(request, { message: 'Declined' });
      }
      if (decision === 'approve') restored.approve(request);

      const result = await runner.run(manager, restored);
      expect(result.interruptions).toHaveLength(0);
      expect(result.finalOutput).toBe('Done');
      expect(lunch.execute).not.toHaveBeenCalled();
      expect(dinner.execute).toHaveBeenCalledTimes(
        decision === 'reject' ? 0 : 1,
      );
      expect(dinner.model.lastCall?.request.input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_result',
          callId: 'inner',
          output: expect.objectContaining({
            text: decision === 'reject' ? 'Declined' : 'booked',
          }),
        }),
      );
    },
  );

  it.each([true, false])(
    'keeps completed dinner approval scoped when dinner enabled=%s',
    async (enabled) => {
      const runner = new Runner({ tracingDisabled: true });
      const first = createGraph();
      first.model.enqueue([bookingCall('dinner')], [bookingCall('lunch')]);
      first.dinner.model.enqueue([call('book', 'first')], [message('Booked')]);
      const pause = await runner.run(first.manager, 'Start');
      expect(pause.interruptions[0].agent).toBe(first.dinner.agent);
      pause.state.approve(pause.interruptions[0], { alwaysApprove: true });
      const outer = await runner.run(first.manager, pause.state);
      expect(first.dinner.execute).toHaveBeenCalledOnce();
      expect(outer.interruptions[0].agent).toBe(first.manager);
      const { manager, dinner, lunch, model } = createGraph(enabled);
      const restored = await RunState.fromString(
        manager,
        outer.state.toString(),
      );
      expect(restored.getInterruptions()[0].agent).toBe(manager);
      const decision = (agent: Agent<any, any>) =>
        restored._context.isToolApproved({
          agent,
          toolName: 'book',
          callId: 'second',
        });
      expect(decision(dinner.agent)).toBe(true);
      expect(decision(lunch.agent)).toBeUndefined();
      restored.approve(restored.getInterruptions()[0]);
      lunch.model.enqueue([call('book', 'second')], [message('Booked')]);
      model.enqueue([message('Done')]);
      const inner = await runner.run(manager, restored);
      expect(inner.interruptions).toHaveLength(1);
      expect(inner.interruptions[0].agent).toBe(lunch.agent);
      expect(inner.interruptions[0].rawItem).toMatchObject({
        name: 'book',
        callId: 'second',
      });
      expect(lunch.execute).not.toHaveBeenCalled();
      inner.state.approve(inner.interruptions[0]);
      expect((await runner.run(manager, inner.state)).finalOutput).toBe('Done');
      expect(lunch.execute).toHaveBeenCalledOnce();
      expect(dinner.execute).not.toHaveBeenCalled();
    },
  );

  it('keeps a completed grant on the original route when a namespace is added', async () => {
    const runner = new Runner({ tracingDisabled: true });
    const initial = createGraph();
    initial.model.enqueue([bookingCall('dinner')], [bookingCall('lunch')]);
    initial.dinner.model.enqueue([call('book', 'first')], [message('Booked')]);
    const first = await runner.run(initial.manager, 'Start');
    first.state.approve(first.interruptions[0], { alwaysApprove: true });
    const paused = await runner.run(initial.manager, first.state);
    expect(paused.interruptions[0].agent).toBe(initial.manager);

    const { manager, model, dinner } = createGraph();
    const breakfast = specialist();
    manager.tools.push(
      ...toolNamespace({
        name: 'breakfast',
        description: 'Breakfast',
        tools: [
          breakfast.agent.asTool({
            toolName: 'booking',
            toolDescription: 'Book breakfast',
          }),
        ],
      }),
    );
    model.enqueue(
      [
        functionCall(
          'booking',
          { input: 'again' },
          { namespace: 'dinner', callId: 'again' },
        ),
      ],
      [bookingCall('breakfast')],
    );
    dinner.model.enqueue([call('book', 'repeat')], [message('Booked')]);
    breakfast.model.enqueue([call('book', 'independent')]);
    const restored = await RunState.fromString(
      manager,
      paused.state.toString(),
    );
    restored.reject(restored.getInterruptions()[0]);
    const result = await runner.run(manager, restored);
    expect(dinner.execute).toHaveBeenCalledOnce();
    expect(result.interruptions[0].agent).toBe(breakfast.agent);
    expect(breakfast.execute).not.toHaveBeenCalled();
  });

  it.each(['child grant', 'custom transfer', 'returned wrapper grant'])(
    'refuses historical owners distinguished only by current handoff enablement (%s)',
    async (scenario) => {
      const returned = scenario === 'returned wrapper grant';
      function graph(swapped: boolean) {
        const first = createGraph();
        const second = createGraph();
        const transfer = handoff(first.manager, {
          toolNameOverride: 'transfer',
          isEnabled: !swapped,
        });
        const root = new Agent({
          name: 'Router',
          model: new ScriptedModel([
            [call('transfer', 'go')],
            [call('checkpoint', 'pause')],
          ]),
          handoffs: [
            scenario === 'custom transfer'
              ? transfer.clone({ onInvokeHandoff: async () => first.manager })
              : transfer,
            handoff(second.manager, {
              toolNameOverride: 'transfer',
              isEnabled: swapped,
            }),
          ],
          tools: [
            tool({
              name: 'checkpoint',
              description: 'Continue',
              parameters: z.object({}),
              needsApproval: true,
              execute: async () => 'continued',
            }),
          ],
        });
        if (returned) {
          first.manager.handoffs = [root];
          second.manager.handoffs = [root];
          if (swapped) root.handoffs.reverse();
        }
        return { root, first, second };
      }
      const runner = new Runner({ tracingDisabled: true });
      const { root, first } = graph(false);
      if (scenario === 'child grant') {
        first.model.enqueue([bookingCall('dinner')], [bookingCall('lunch')]);
        first.dinner.model.enqueue(
          [call('book', 'inner')],
          [message('Booked')],
        );
      } else {
        first.model.enqueue(
          [bookingCall('lunch')],
          [call('transfer_to_Router', 'return')],
        );
        first.lunch.model.enqueue([message('Booked')]);
      }
      let paused = await runner.run(root, 'Start');
      if (scenario !== 'custom transfer') {
        paused.state.approve(paused.interruptions[0], { alwaysApprove: true });
        paused = await runner.run(root, paused.state);
      }
      if (scenario === 'child grant')
        expect(first.dinner.execute).toHaveBeenCalledOnce();
      expect(paused.interruptions[0].agent).toBe(
        returned ? root : first.manager,
      );
      const fresh = graph(true);
      await expect(
        RunState.fromString(fresh.root, paused.state.toString()),
      ).rejects.toThrow(/ambiguous nested handoff/i);
      expect(fresh.second.dinner.execute).not.toHaveBeenCalled();
      expect(fresh.second.lunch.model.lastCall).toBeUndefined();
    },
  );

  function wrapManager(manager: Agent<any, any>, context?: RunContext) {
    return new Agent({
      name: 'Outer',
      model: new ScriptedModel([
        [functionCall('delegate', { input: 'Start' }, { callId: 'outer' })],
        [message('Done')],
      ]),
      tools: [
        manager.asTool({
          toolName: 'delegate',
          toolDescription: 'Delegate',
          runOptions: context ? { context } : undefined,
        }),
      ],
    });
  }

  function searchTool(execute: ClientToolSearchExecutor) {
    return attachClientToolSearchExecutor(
      {
        type: 'hosted_tool',
        name: 'tool_search',
        providerData: { type: 'tool_search', execution: 'client' },
      },
      execute,
    );
  }

  it('resumes a fixed pending call when a previous agent used its ID for a search result', async () => {
    function build() {
      const pair = fixedPair(false);
      pair.east.agent.instructions = 'East';
      pair.west.agent.instructions = 'West';
      const lookup = vi.fn(async () => 'done');
      const router = new Agent({
        name: 'Router',
        model: new ScriptedModel([
          [searchAndDelegate()[0], call('lookup', 'shared')],
          [call('transfer', 'route')],
        ]),
        tools: [
          searchTool(async () =>
            tool({
              name: 'lookup',
              description: 'Lookup',
              parameters: z.object({}),
              execute: lookup,
            }),
          ),
        ],
        handoffs: [handoff(pair.manager, { toolNameOverride: 'transfer' })],
      });
      return { ...pair, router, lookup };
    }
    const runner = new Runner({ tracingDisabled: true });
    const live = build();
    live.model.enqueue([
      functionCall('east', { input: 'Start' }, { callId: 'shared' }),
    ]);
    live.east.model.enqueue([call('book', 'inner')]);
    const paused = await runner.run(live.router, 'Start');
    expect(live.lookup).toHaveBeenCalledOnce();
    const fresh = build();
    const state = await RunState.fromString(
      fresh.router,
      paused.state.toString(),
    );
    const [request] = state.getInterruptions();
    expect(request.agent).toBe(fresh.east.agent);
    state.approve(request);
    fresh.east.model.enqueue([message('Booked')]);
    fresh.model.enqueue([message('Done')]);
    const result = await runner.run(fresh.router, state);
    expect(result.finalOutput).toBe('Done');
    expect(fresh.east.execute).toHaveBeenCalledOnce();
    expect(fresh.west.execute).not.toHaveBeenCalled();
    expect(fresh.lookup).not.toHaveBeenCalled();
  });

  function searchAndDelegate() {
    return [
      {
        type: 'tool_search_call' as const,
        id: 'search',
        status: 'completed' as const,
        arguments: {},
        providerData: { call_id: 'lookup', execution: 'client' },
      },
      functionCall('delegate', { input: 'start' }, { callId: 'wrap' }),
    ];
  }

  it.each(['direct', 'configured', 'wrapped', 'handoff'])(
    'resumes a pending agent tool selected by client tool search (%s)',
    async (mode) => {
      function graph() {
        const child = specialist();
        const delegate = child.agent.asTool({
          toolName: 'delegate',
          toolDescription: 'Book a table',
        });
        const search = vi.fn(async () => delegate);
        const unused = vi.fn(async () => delegate);
        const model = new ScriptedModel();
        const manager = new Agent({
          name: 'Manager',
          model,
          handoffs: [child.agent],
          tools:
            mode === 'configured'
              ? [delegate, searchTool(search)]
              : [searchTool(search)],
        });
        let entry = manager;
        if (mode === 'handoff') {
          const peer = manager.clone({ tools: [searchTool(unused)] });
          entry = new Agent({
            name: 'Router',
            model: new ScriptedModel([[call('selected', 'transfer')]]),
            handoffs: [
              handoff(peer, { toolNameOverride: 'other' }),
              handoff(manager, { toolNameOverride: 'selected' }),
            ],
          });
        }
        return {
          unused,
          manager:
            mode === 'direct' || mode === 'configured'
              ? entry
              : wrapManager(entry),
          model,
          child,
          search,
        };
      }
      const runner = new Runner({ tracingDisabled: true });
      const live = graph();
      live.model.enqueue(searchAndDelegate());
      live.child.model.enqueue([call('book', 'inner')]);
      const paused = await runner.run(live.manager, 'Start');
      expect(paused.interruptions[0].agent).toBe(live.child.agent);
      const fresh = graph();
      const restored = await RunState.fromString(
        fresh.manager,
        paused.state.toString(),
      );
      const [request] = restored.getInterruptions();
      expect(request.agent).toBe(fresh.child.agent);
      restored.approve(request);
      fresh.model.enqueue([message('Done')]);
      fresh.child.model.enqueue([message('Booked')]);
      expect((await runner.run(fresh.manager, restored)).finalOutput).toBe(
        'Done',
      );
      expect(fresh.child.execute).toHaveBeenCalledOnce();
      expect(fresh.search).toHaveBeenCalledOnce();
      expect(fresh.unused).not.toHaveBeenCalled();
    },
  );

  it.each([
    'function',
    'legacy',
    'wrapped',
    'wrapped function',
    'wrapped dynamic function',
  ])(
    'requires independent ownership evidence for pending calls (%s)',
    async (mode) => {
      const ordinary = mode.endsWith('function');
      const wrapped = mode.startsWith('wrapped');
      const fixed = mode === 'wrapped function';
      function graph(swapped: boolean) {
        const { manager, model, dinner, lunch } = createGraph();
        const wrap = (agent: typeof dinner.agent, enabled: boolean) =>
          agent.asTool({
            toolName: 'booking',
            toolDescription: 'Book a table',
            isEnabled: fixed ? enabled : () => enabled,
          });
        manager.tools = [
          ...toolNamespace({
            name: 'dinner',
            description: 'Dinner',
            tools: [
              wrap(dinner.agent, !swapped),
              ordinary
                ? tool({
                    name: 'booking',
                    description: 'Book directly',
                    parameters: z.object({ input: z.string() }),
                    isEnabled: fixed ? swapped : () => swapped,
                    execute: async () => 'Booked',
                  })
                : wrap(lunch.agent, swapped),
            ],
          }),
          ...toolNamespace({
            name: 'lunch',
            description: 'Lunch',
            tools: [wrap(lunch.agent, true)],
          }),
        ];
        const root = wrapped ? wrapManager(manager) : manager;
        return { root, model, dinner, lunch };
      }

      const runner = new Runner({ tracingDisabled: true });
      const live = graph(false);
      live.model.enqueue(
        mode === 'wrapped'
          ? [bookingCall('dinner'), bookingCall('lunch')]
          : [bookingCall('dinner')],
      );
      live.dinner.model.enqueue([call('book', 'inner')]);
      live.lunch.model.enqueue([call('book', 'inner')]);
      const paused = await runner.run(live.root, 'Start');
      expect(paused.interruptions).toHaveLength(mode === 'wrapped' ? 2 : 1);
      if (ordinary)
        paused.state.approve(paused.interruptions[0], { alwaysApprove: true });
      const saved = JSON.parse(paused.state.toString());
      if (mode === 'legacy') {
        // v0.25.0 identified namespace copies by name in the parent.
        delete saved.currentStep.data.interruptions[0].agent.identity;
      }
      const changed = graph(mode !== 'wrapped');
      const context = new RunContext();
      await expect(
        RunState.fromStringWithContext(
          changed.root,
          JSON.stringify(saved),
          context,
        ),
      ).rejects.toThrow(/ambiguous nested approval/i);
      expect(
        context.isToolApproved({
          agent: changed.dinner.agent,
          toolName: 'book',
          callId: 'next',
        }),
      ).toBeUndefined();
      if (ordinary) {
        const fresh = graph(false);
        const state = await RunState.fromString(
          fresh.root,
          JSON.stringify(saved),
        );
        expect(state.getInterruptions()[0].agent).toBe(fresh.dinner.agent);
        fresh.model.enqueue([message('Done')]);
        fresh.dinner.model.enqueue([message('Booked')]);
        expect((await runner.run(fresh.root, state)).finalOutput).toBe('Done');
        expect(fresh.dinner.execute).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([
    'local',
    'parallel',
    'shared handoff',
    'search',
    'search tie',
    'indistinguishable',
  ])(
    'checks each pending alias against its saved owner at a second pause (%s)',
    async (mode) => {
      const searched = mode === 'search' || mode === 'search tie';
      const shared = mode === 'shared handoff' || searched;
      function graph(swapped: boolean) {
        const result = createGraph();
        const children = [result.dinner, result.lunch];
        const confirmation = tool({
          name: 'confirm',
          description: 'Confirm the reservation',
          parameters: z.object({}),
          needsApproval: true,
          execute: async () => 'confirmed',
        });
        const model = new ScriptedModel();
        const recipient = new Agent({
          name: 'Confirm',
          model,
          tools: [confirmation],
        });
        for (const { agent } of children) {
          if (shared) {
            agent.handoffs = [handoff(recipient, { toolNameOverride: 'next' })];
          } else {
            agent.tools.push(confirmation);
          }
        }
        if (searched) {
          result.manager.tools.unshift(
            searchTool(async () =>
              children[swapped ? 1 : 0].agent.asTool({
                toolName: 'delegate',
                toolDescription: 'Book a table',
              }),
            ),
          );
        } else {
          result.manager.tools.splice(
            0,
            1,
            ...toolNamespace({
              name: 'dinner',
              description: 'Dinner',
              tools: children.map(({ agent }, index) =>
                agent.asTool({
                  toolName: 'booking',
                  toolDescription: 'Book a table',
                  isEnabled: () => swapped === (index === 1),
                }),
              ),
            }),
          );
        }
        if (mode === 'indistinguishable' || mode === 'search tie') {
          result.manager.tools.splice(
            -1,
            1,
            ...toolNamespace({
              name: 'lunch',
              description: 'Lunch',
              tools: [
                result.lunch.agent.asTool({
                  toolName: 'booking',
                  toolDescription: 'Book lunch',
                }),
              ],
            }),
          );
        }
        return {
          ...result,
          recipient,
          confirmationModel: model,
          switchSource: () => {
            swapped = true;
          },
        };
      }
      const runner = new Runner({ tracingDisabled: true });
      const live = graph(false);
      const parallel = mode === 'parallel' || mode === 'indistinguishable';
      if (mode === 'search tie') {
        live.model.enqueue([bookingCall('lunch')]);
        live.lunch.model.enqueue([call('book', 'first')], [message('Booked')]);
      }
      live.model.enqueue(
        searched
          ? searchAndDelegate()
          : parallel
            ? [bookingCall('dinner'), bookingCall('lunch')]
            : [bookingCall('dinner')],
      );
      live.dinner.model.enqueue(
        [call('book', 'first')],
        [shared ? call('next', 'transfer') : call('confirm', 'second')],
      );
      if (shared) live.confirmationModel.enqueue([call('confirm', 'second')]);
      if (mode === 'indistinguishable')
        live.lunch.model.enqueue([call('book', 'first')]);
      if (parallel) live.lunch.model.enqueue([call('confirm', 'second')]);
      let first = await runner.run(live.manager, 'Start');
      if (mode === 'search tie') {
        expect(first.interruptions[0].agent).toBe(live.lunch.agent);
        first.state.approve(first.interruptions[0]);
        first = await runner.run(live.manager, first.state);
        expect(live.lunch.execute).toHaveBeenCalledOnce();
      }
      for (const request of first.interruptions) {
        first.state.approve(request, {
          alwaysApprove: request.agent === live.dinner.agent,
        });
      }
      const paused = await runner.run(live.manager, first.state);
      expect(live.dinner.execute).toHaveBeenCalledOnce();
      expect(paused.interruptions).toHaveLength(parallel ? 2 : 1);
      const saved = paused.state.toString();

      if (mode === 'indistinguishable') {
        expect(live.lunch.execute).toHaveBeenCalledOnce();
        await expect(
          RunState.fromString(graph(false).manager, saved),
        ).rejects.toThrow(/ambiguous nested approval/i);
        return;
      }
      const changed = graph(true);
      const context = new RunContext();
      await expect(
        RunState.fromStringWithContext(changed.manager, saved, context),
      ).rejects.toThrow(/ambiguous nested approval/i);
      expect(
        context.isToolApproved({
          agent: changed.lunch.agent,
          toolName: 'book',
          callId: 'next',
        }),
      ).toBeUndefined();
      expect(changed.lunch.model.lastCall).toBeUndefined();

      const fresh = graph(false);
      if (mode === 'search tie') {
        await expect(RunState.fromString(fresh.manager, saved)).rejects.toThrow(
          /ambiguous nested approval/i,
        );
        return;
      }
      const restored = await RunState.fromString(fresh.manager, saved);
      const requests = restored.getInterruptions();
      expect(
        requests.some(
          (request) =>
            request.agent === (shared ? fresh.recipient : fresh.dinner.agent),
        ),
      ).toBe(true);
      if (parallel)
        expect(
          requests.some((request) => request.agent === fresh.lunch.agent),
        ).toBe(true);
      // A live run retains the binding selected at restoration.
      if (parallel) fresh.switchSource();
      for (const request of requests) restored.approve(request);
      fresh.model.enqueue([message('Done')]);
      fresh.dinner.model.enqueue([message('Confirmed')]);
      fresh.lunch.model.enqueue([message('Confirmed')]);
      fresh.confirmationModel.enqueue([message('Confirmed')]);
      const result = await runner.run(fresh.manager, restored);
      expect(result.finalOutput).toBe('Done');
      expect(result.interruptions).toHaveLength(0);
      expect(
        (shared ? fresh.confirmationModel : fresh.dinner.model).calls,
      ).toHaveLength(1);
      expect(fresh.lunch.model.calls).toHaveLength(parallel ? 1 : 0);
      expect(
        result.state._context.isToolApproved({
          agent: fresh.lunch.agent,
          toolName: 'book',
          callId: 'next',
        }),
      ).toBeUndefined();
    },
  );

  it.each(['disabled', 'conditional'])(
    'keeps a saved grant on its namespace when tools are reordered (%s alias)',
    async (alias) => {
      const runner = new Runner({ tracingDisabled: true });
      function graph() {
        const result = createGraph();
        result.manager.tools.push(
          ...toolNamespace({
            name: 'dinner',
            description: 'Dinner',
            tools: [
              result.lunch.agent.asTool({
                toolName: 'booking',
                toolDescription: 'Inactive booking',
                isEnabled: alias === 'disabled' ? false : () => false,
              }),
            ],
          }),
        );
        return result;
      }
      const initial = graph();
      initial.model.enqueue([bookingCall('dinner')], [bookingCall('lunch')]);
      initial.dinner.model.enqueue(
        [call('book', 'first')],
        [message('Booked')],
      );
      const first = await runner.run(initial.manager, 'Start');
      first.state.approve(first.interruptions[0], { alwaysApprove: true });
      const paused = await runner.run(initial.manager, first.state);
      expect(initial.dinner.execute).toHaveBeenCalledTimes(1);
      expect(paused.interruptions[0].agent).toBe(initial.manager);

      const { manager, model, lunch, dinner } = graph();
      manager.tools.reverse();
      model.enqueue(
        [
          functionCall(
            'booking',
            { input: 'again' },
            { namespace: 'dinner', callId: 'again' },
          ),
        ],
        [message('Done')],
      );
      dinner.model.enqueue([call('book', 'repeat')], [message('Booked')]);
      lunch.model.enqueue([call('book', 'second')], [message('Booked')]);
      const restored = await RunState.fromString(
        manager,
        paused.state.toString(),
      );
      // Approving the outer lunch call must still leave its inner tool pending.
      restored.approve(restored.getInterruptions()[0]);
      const resumed = await runner.run(manager, restored);
      expect(lunch.execute).not.toHaveBeenCalled();
      expect(resumed.interruptions).toHaveLength(1);
      expect(resumed.interruptions[0].agent).toBe(lunch.agent);
      resumed.state.approve(resumed.interruptions[0]);
      const done = await runner.run(manager, resumed.state);
      expect(done.finalOutput).toBe('Done');
      expect(lunch.execute).toHaveBeenCalledTimes(1);
      expect(dinner.execute).toHaveBeenCalledOnce();
    },
  );

  it.each(['function', 'shell'])(
    'refuses pending and granted %s approvals without a distinguishable owner route',
    async (kind) => {
      function graph() {
        const { manager, model, dinner, lunch } = createGraph();
        const shell = new FakeShell();
        if (kind === 'shell') {
          for (const child of [dinner, lunch]) {
            child.agent.tools = [shellTool({ shell, needsApproval: true })];
          }
        }
        let second = false;
        manager.tools = toolNamespace({
          name: 'reservations',
          description: 'Reservations',
          tools: [dinner, lunch].map(({ agent }, index) =>
            agent.asTool({
              toolName: 'booking',
              toolDescription: 'Book a table',
              isEnabled: () => second === (index === 1),
              needsApproval: index === 1,
            }),
          ),
        });
        return {
          manager,
          model,
          dinner,
          lunch,
          shell,
          switchOwner: () => {
            second = true;
          },
        };
      }
      const runner = new Runner({ tracingDisabled: true });
      const start = graph();
      start.model.enqueue(
        [bookingCall('reservations')],
        [
          functionCall(
            'booking',
            { input: 'later' },
            { namespace: 'reservations', callId: 'next' },
          ),
        ],
      );
      start.dinner.model.enqueue(
        [
          kind === 'function'
            ? call('book', 'first')
            : {
                type: 'shell_call',
                callId: 'first',
                action: { commands: ['echo local'] },
              },
        ],
        [message('Booked')],
      );
      start.dinner.agent.on('agent_tool_end', start.switchOwner);
      const first = await runner.run(start.manager, 'Start');
      expect(first.interruptions[0].agent).toBe(start.dinner.agent);
      const pending = graph();
      pending.manager.tools.reverse();
      await expect(
        RunState.fromString(pending.manager, first.state.toString()),
      ).rejects.toThrow(/ambiguous nested approval/i);
      expect(pending.dinner.execute).not.toHaveBeenCalled();
      expect(pending.lunch.execute).not.toHaveBeenCalled();
      expect(pending.shell.calls).toHaveLength(0);

      first.state.approve(first.interruptions[0], {
        alwaysApprove: kind === 'function',
      });
      const paused = await runner.run(start.manager, first.state);
      if (kind === 'function')
        expect(start.dinner.execute).toHaveBeenCalledOnce();
      else expect(start.shell.calls).toHaveLength(1);
      expect(paused.interruptions[0].agent).toBe(start.manager);
      const fresh = graph();
      fresh.switchOwner();
      fresh.manager.tools.reverse();
      await expect(
        RunState.fromString(fresh.manager, paused.state.toString()),
      ).rejects.toThrow(/ambiguous nested approval/i);
      expect(fresh.lunch.execute).not.toHaveBeenCalled();
      expect(fresh.shell.calls).toHaveLength(0);
    },
  );

  it('treats shorthand and explicit default handoffs as the same route for completed grants', async () => {
    function graph(swapped: boolean) {
      const result = createGraph();
      const first = specialist();
      const second = specialist();
      result.dinner.agent.name = 'Relay';
      result.dinner.agent.handoffs = [first, second].map(({ agent }, index) =>
        swapped === (index === 1)
          ? agent
          : handoff(agent, { isEnabled: false }),
      );
      return { ...result, first, second };
    }
    const runner = new Runner({ tracingDisabled: true });
    const start = graph(false);
    start.model.enqueue([bookingCall('dinner')], [bookingCall('lunch')]);
    start.dinner.model.enqueue([call('transfer_to_Booking', 'go')]);
    start.first.model.enqueue([call('book', 'inner')], [message('Booked')]);
    const first = await runner.run(start.manager, 'Start');
    first.state.approve(first.interruptions[0], { alwaysApprove: true });
    const paused = await runner.run(start.manager, first.state);
    expect(start.first.execute).toHaveBeenCalledOnce();
    expect(paused.interruptions[0].agent).toBe(start.manager);
    const fresh = graph(true);
    await expect(
      RunState.fromString(fresh.manager, paused.state.toString()),
    ).rejects.toThrow(/ambiguous nested approval/i);
    expect(fresh.second.execute).not.toHaveBeenCalled();
  });

  it('refuses a mixed registration when its saved invocation matches two sources', async () => {
    function graph(swapped: boolean) {
      const result = createGraph();
      const children = [result.dinner, result.lunch];
      result.manager.tools = [
        ...toolNamespace({
          name: 'dinner',
          description: 'Dinner',
          tools: children.map(({ agent }, index) =>
            agent.asTool({
              toolName: 'booking',
              toolDescription: 'Book',
              isEnabled: swapped === (index === 1),
            }),
          ),
        }),
        ...children.map(({ agent }, index) =>
          agent.asTool({
            toolName: 'alias_' + index,
            toolDescription: 'Plain alias',
            isEnabled: false,
          }),
        ),
      ];
      return result;
    }
    const runner = new Runner({ tracingDisabled: true });
    const start = graph(false);
    start.model.enqueue([bookingCall('dinner')]);
    start.dinner.model.enqueue([call('book', 'inner')]);
    const paused = await runner.run(start.manager, 'Start');
    expect(paused.interruptions[0].agent).toBe(start.dinner.agent);
    const pending = paused.state.toString();
    paused.state.approve(paused.interruptions[0]);
    for (const saved of [pending, paused.state.toString()]) {
      const fresh = graph(true);
      await expect(RunState.fromString(fresh.manager, saved)).rejects.toThrow(
        /ambiguous nested handoff/i,
      );
      expect(fresh.lunch.execute).not.toHaveBeenCalled();
    }
  });

  it.each(['fixed', 'parallel', 'second pause'])(
    'uses the pending invocation to identify a mixed registration (%s)',
    async (mode) => {
      const parallel = mode !== 'fixed';
      const secondPause = mode === 'second pause';
      function graph() {
        const result = createGraph();
        for (const [index, child] of [result.dinner, result.lunch].entries()) {
          result.manager.tools.push(
            child.agent.asTool({
              toolName: 'alias_' + index,
              toolDescription: 'Plain alias',
              isEnabled: false,
            }),
          );
        }
        const sibling = specialist();
        sibling.agent.name = 'Separate';
        if (parallel) {
          result.manager.handoffs.push(sibling.agent);
          result.manager.tools.push(
            searchTool(async () =>
              sibling.agent.asTool({
                toolName: 'delegate',
                toolDescription: 'Delegate',
              }),
            ),
          );
        }
        const final = specialist();
        final.agent.name = 'Final';
        if (secondPause)
          result.dinner.agent.handoffs = [
            handoff(final.agent, { toolNameOverride: 'finish' }),
          ];
        return { ...result, sibling, final };
      }

      const runner = new Runner({ tracingDisabled: true });
      const start = graph();
      start.model.enqueue([
        bookingCall('dinner'),
        ...(parallel ? searchAndDelegate() : []),
      ]);
      if (parallel)
        start.sibling.model.enqueue([
          call('book', secondPause ? 'inner' : 'independent'),
        ]);
      start.dinner.model.enqueue([call('book', 'inner')]);
      const first = await runner.run(start.manager, 'Start');
      if (secondPause) {
        // Independent children can use the same local ID for a completed call.
        start.dinner.model.enqueue([call('finish', 'transfer')]);
        start.sibling.model.enqueue(
          [call('book', 'another')],
          [message('Booked')],
        );
        start.final.model.enqueue([call('book', 'last')], [message('Booked')]);
        start.model.enqueue([message('Done')]);
        for (const request of first.interruptions) first.state.approve(request);
        const paused = await runner.run(start.manager, first.state);
        expect(start.dinner.execute).toHaveBeenCalledOnce();
        expect(start.sibling.execute).toHaveBeenCalledOnce();
        const resumed = await RunState.fromString(
          start.manager,
          paused.state.toString(),
        );
        expect(resumed.getInterruptions()).toHaveLength(2);
        for (const request of resumed.getInterruptions())
          resumed.approve(request);
        expect((await runner.run(start.manager, resumed)).finalOutput).toBe(
          'Done',
        );
        expect(start.dinner.execute).toHaveBeenCalledOnce();
        expect(start.sibling.execute).toHaveBeenCalledTimes(2);
        expect(start.final.execute).toHaveBeenCalledOnce();
        return;
      }
      const fresh = graph();
      fresh.manager.tools.reverse();
      const restored = await RunState.fromString(
        fresh.manager,
        first.state.toString(),
      );
      const requests = restored.getInterruptions();
      const request = requests.find(
        (item) => item.agent === fresh.dinner.agent,
      )!;
      expect(request).toBeDefined();
      restored.approve(request);
      if (parallel) {
        const sibling = requests.find(
          (item) => item.agent === fresh.sibling.agent,
        )!;
        expect(sibling).toBeDefined();
        restored.reject(sibling);
        fresh.sibling.model.enqueue([message('Declined')]);
      }
      const approved = await RunState.fromString(
        fresh.manager,
        restored.toString(),
      );
      fresh.dinner.model.enqueue([message('Booked')]);
      fresh.model.enqueue([message('Done')]);
      const result = await runner.run(fresh.manager, approved);
      expect(result.finalOutput).toBe('Done');
      expect(fresh.dinner.execute).toHaveBeenCalledOnce();
      expect(fresh.lunch.execute).not.toHaveBeenCalled();
      expect(fresh.sibling.execute).not.toHaveBeenCalled();
      expect(result.interruptions).toHaveLength(0);
    },
  );

  it.each([
    ['merge', 'original'],
    ['merge', 'other'],
    ['replace', 'original'],
    ['replace', 'other'],
    ['direct', 'original'],
    ['direct', 'other'],
    ['direct', 'disabled alias'],
    ['plain', 'other'],
  ] as const)(
    'checks a searched owner when handoff signatures are identical (%s, %s)',
    async (strategy, selection) => {
      function build(initial: boolean) {
        const local = specialist();
        const followup = specialist();
        followup.agent.name = 'Followup';
        const a = specialist(new ScriptedModel());
        const b = specialist(new ScriptedModel());
        const final = specialist(new ScriptedModel());
        final.agent.name = 'Confirm';
        for (const child of [a, b])
          child.agent.handoffs = [
            handoff(final.agent, { toolNameOverride: 'next' }),
          ];
        const targets = [
          handoff(a.agent, { toolNameOverride: 'left' }),
          handoff(b.agent, { toolNameOverride: 'right' }),
        ];
        const model = new ScriptedModel();
        const manager = new Agent({
          name: 'Manager',
          model,
          handoffs:
            initial || (strategy === 'direct' && selection === 'original')
              ? targets
              : targets.reverse(),
          tools: [
            ...local.agent.tools,
            ...(selection === 'disabled alias'
              ? [
                  a.agent.asTool({
                    toolName: 'delegate',
                    toolDescription: 'Inactive',
                    isEnabled: false,
                  }),
                ]
              : []),
            searchTool(async () =>
              (initial || selection === 'original' ? b : a).agent.asTool({
                toolName: 'delegate',
                toolDescription: 'Delegate',
              }),
            ),
          ],
        });
        const outerModel = new ScriptedModel();
        const outer = new Agent({
          name: 'Outer',
          model: outerModel,
          tools: [
            ...toolNamespace({
              name: 'service',
              description: 'Service',
              tools: [
                manager.asTool({
                  toolName: 'manager',
                  toolDescription: 'Manager',
                  resumeState: {
                    contextStrategy:
                      strategy === 'replace' ? 'replace' : 'merge',
                  },
                }),
              ],
            }),
          ],
        });
        if (initial) {
          outerModel.enqueue([
            functionCall(
              'manager',
              { input: 'Start' },
              { namespace: 'service', callId: 'outer' },
            ),
          ]);
          model.enqueue(searchAndDelegate(), [call('book', 'local')]);
          final.model.enqueue([call('book', 'last')], [message('Confirmed')]);
          b.model.enqueue([call('book', 'inner')], [call('next', 'next')]);
        } else {
          final.model.enqueue([message('Confirmed')]);
          model.enqueue([message('Booked')]);
          outerModel.enqueue([message('Done')]);
        }
        const plain = wrapManager(manager);
        if (strategy === 'plain') {
          plain.tools.push(
            followup.agent.asTool({
              toolName: 'followup',
              toolDescription: 'Follow up',
            }),
          );
          plain.model = new ScriptedModel([
            [functionCall('delegate', { input: 'Start' }, { callId: 'outer' })],
            [
              functionCall(
                'followup',
                { input: 'Confirm' },
                { callId: 'followup' },
              ),
            ],
          ]);
          model.enqueue([message('Done')]);
          followup.model.enqueue([call('book', 'followup')]);
        }
        return {
          followup,
          outer:
            strategy === 'direct'
              ? manager
              : strategy === 'plain'
                ? plain
                : outer,
          manager,
          a,
          b,
          final,
        };
      }
      const runner = new Runner({ tracingDisabled: true });
      const live = build(true);
      const first = await runner.run(live.outer, 'Start');
      expect(first.interruptions[0].agent).toBe(live.b.agent);
      const unapproved = first.state.toString();
      first.state.approve(first.interruptions[0], { alwaysApprove: true });
      const approved = first.state.toString();
      const second = await runner.run(live.outer, first.state);
      expect(live.b.execute).toHaveBeenCalledOnce();
      expect(second.interruptions[0].agent).toBe(live.final.agent);
      const pending = second.state.toString();
      if (strategy === 'direct' || strategy === 'plain') {
        // The child checkpoint is gone, but its scoped approval remains.
        second.state.approve(second.interruptions[0]);
        const local = await runner.run(live.outer, second.state);
        expect(local.interruptions[0].agent).toBe(live.manager);
        expect(live.final.execute).toHaveBeenCalledOnce();
        const fresh = build(false);
        await expect(
          RunState.fromString(fresh.outer, local.state.toString()),
        ).rejects.toThrow(/ambiguous nested approval/i);
        expect(fresh.b.execute).not.toHaveBeenCalled();
        expect(fresh.a.execute).not.toHaveBeenCalled();
        if (strategy === 'plain') {
          // An unrelated pending child supplies no proof for a retained decision.
          local.state.approve(local.interruptions[0]);
          const next = await runner.run(live.outer, local.state);
          expect(next.interruptions[0].agent).toBe(live.followup.agent);
          expect(live.b.execute).toHaveBeenCalledOnce();
          expect(live.final.execute).toHaveBeenCalledOnce();
          const rebuilt = build(false);
          await expect(
            RunState.fromString(rebuilt.outer, next.state.toString()),
          ).rejects.toThrow(/ambiguous nested approval/i);
          expect(rebuilt.a.execute).not.toHaveBeenCalled();
          expect(rebuilt.b.execute).not.toHaveBeenCalled();
          expect(rebuilt.followup.execute).not.toHaveBeenCalled();
        }
      }
      // The same owner proof is required before and after a decision.
      if (selection === 'other' || strategy === 'direct') {
        for (const saved of [unapproved, approved, pending]) {
          const fresh = build(false);
          await expect(RunState.fromString(fresh.outer, saved)).rejects.toThrow(
            /ambiguous nested (approval|handoff)/i,
          );
          expect(fresh.a.execute).not.toHaveBeenCalled();
          expect(fresh.b.execute).not.toHaveBeenCalled();
          expect(fresh.final.execute).not.toHaveBeenCalled();
        }
        return;
      }
      for (const saved of [unapproved, approved]) {
        const fresh = build(false);
        const restored = await RunState.fromString(fresh.outer, saved);
        expect(restored.getInterruptions()[0].agent).toBe(fresh.b.agent);
      }
      const fresh = build(false);
      const restored = await RunState.fromString(fresh.outer, pending);
      const [request] = restored.getInterruptions();
      expect(request.agent).toBe(fresh.final.agent);
      restored.approve(request);
      const done = await runner.run(fresh.outer, restored);
      expect(done.finalOutput).toBe('Done');
      expect(fresh.final.execute).toHaveBeenCalledOnce();
      expect(fresh.b.execute).not.toHaveBeenCalled();
      expect(fresh.a.execute).not.toHaveBeenCalled();
    },
  );

  it('restores a mixed registration identified by a recorded handoff', async () => {
    function graph() {
      const selected = specialist();
      const other = specialist();
      const model = new ScriptedModel();
      const root = new Agent({
        name: 'Router',
        model,
        handoffs: [
          handoff(selected.agent, { toolNameOverride: 'selected' }),
          handoff(other.agent, { toolNameOverride: 'other' }),
        ],
        tools: toolNamespace({
          name: 'reservations',
          description: 'Reservations',
          tools: [
            selected.agent.asTool({
              toolName: 'booking',
              toolDescription: 'Book',
            }),
          ],
        }),
      });
      return { root, model, selected, other };
    }
    const runner = new Runner({ tracingDisabled: true });
    const start = graph();
    start.model.enqueue([call('selected', 'forward')]);
    start.selected.model.enqueue([call('book', 'first')]);
    const first = await runner.run(start.root, 'Start');
    first.state.approve(first.interruptions[0]);
    const fresh = graph();
    fresh.root.handoffs.reverse();
    const restored = await RunState.fromString(
      fresh.root,
      first.state.toString(),
    );
    expect(restored.currentAgent).toBe(fresh.selected.agent);
    fresh.selected.model.enqueue([message('Booked')]);
    const result = await runner.run(fresh.root, restored);
    expect(result.finalOutput).toBe('Booked');
    expect(fresh.selected.execute).toHaveBeenCalledOnce();
    expect(fresh.other.execute).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'rebinds a reordered route (defer=%s)',
    async (defer) => {
      function graph() {
        const first = createGraph();
        const second = createGraph();
        const routerModel = new ScriptedModel();
        const router = new Agent({
          name: 'Router',
          model: routerModel,
          handoffs: [
            handoff(first.manager, { toolNameOverride: 'first' }),
            handoff(second.manager, { toolNameOverride: 'second' }),
          ],
        });
        first.manager.handoffs = [router];
        second.manager.handoffs = [router];
        const rootModel = new ScriptedModel();
        const root = new Agent({
          name: 'Outer',
          model: rootModel,
          tools: [
            router.asTool({ toolName: 'route', toolDescription: 'Route' }),
          ],
        });
        return { root, rootModel, router, routerModel, first, second };
      }
      const runner = new Runner({ tracingDisabled: true });
      const live = graph();
      live.rootModel.enqueue([
        functionCall('route', { input: 'book' }, { callId: 'route' }),
      ]);
      live.routerModel.enqueue([call('first', 'go')]);
      live.first.model.enqueue([bookingCall('lunch')]);
      const paused = await runner.run(live.root, 'Start');
      expect(paused.interruptions[0].agent).toBe(live.first.manager);
      const fresh = graph();
      fresh.router.handoffs.reverse();
      let restored = await RunState.fromString(
        fresh.root,
        paused.state.toString(),
      );
      const [request] = restored.getInterruptions();
      expect(request.agent).toBe(fresh.first.manager);
      restored.approve(request, { alwaysApprove: true });
      if (defer) {
        const settings = fresh.router.modelSettings;
        runner.once('agent_tool_start', () => {
          fresh.router.modelSettings = {
            reasoning: { experimental: { persistent: { deadline: '24h' } } },
          };
        });
        await expect(runner.run(fresh.root, restored)).rejects.toThrow(
          'top-level',
        );
        fresh.router.modelSettings = settings;
        expect(restored.getInterruptions()).toHaveLength(1);
        expect(restored.getInterruptions()[0].agent).toBe(fresh.first.manager);
        restored = await RunState.fromString(fresh.root, restored.toString());
        expect(restored.getInterruptions()[0].agent).toBe(fresh.first.manager);
        expect(fresh.first.lunch.model.calls).toHaveLength(0);
      }
      fresh.first.lunch.model.enqueue([message('Booked')]);
      fresh.first.model.enqueue([call('transfer_to_Router', 'back')]);
      fresh.routerModel.enqueue([call('second', 'next')]);
      fresh.second.model.enqueue([
        functionCall(
          'booking',
          { input: 'again' },
          { namespace: 'lunch', callId: 'another' },
        ),
      ]);
      const next = await runner.run(fresh.root, restored);
      expect(fresh.first.lunch.model.calls).toHaveLength(1);
      expect(next.interruptions[0].agent).toBe(fresh.second.manager);
      expect(fresh.second.lunch.model.lastCall).toBeUndefined();
      const again = graph();
      const secondPause = await RunState.fromString(
        again.root,
        next.state.toString(),
      );
      const [other] = secondPause.getInterruptions();
      expect(other.agent).toBe(again.second.manager);
      secondPause.reject(other);
      again.second.model.enqueue([call('transfer_to_Router', 'return')]);
      again.routerModel.enqueue([call('first', 'revisit')]);
      again.first.model.enqueue(
        [
          functionCall(
            'booking',
            { input: 'repeat' },
            { namespace: 'lunch', callId: 'repeat' },
          ),
        ],
        [message('Booked')],
      );
      again.first.lunch.model.enqueue([message('Booked')]);
      again.rootModel.enqueue([message('Done')]);
      const done = await runner.run(again.root, secondPause, { maxTurns: 20 });
      expect(done.finalOutput).toBe('Done');
      expect(again.first.lunch.model.calls).toHaveLength(1);
      expect(again.second.lunch.model.lastCall).toBeUndefined();
    },
  );

  it.each([
    'distinct parents',
    'same name',
    'local pause',
    'ambiguous parent',
    'repeated parent',
    'tied aliases',
    'distinct aliases',
    'delegated aliases',
  ])(
    'checks the parent of a completed grant after handoffs are reordered (%s)',
    async (scenario) => {
      const sameName = scenario !== 'distinct parents';
      const ambiguous = scenario === 'ambiguous parent';
      const mixed = scenario.endsWith('aliases');
      const repeat = scenario === 'repeated parent';
      const localPause =
        scenario === 'local pause' || ambiguous || mixed || repeat;
      function graph() {
        const dinner = specialist(new ScriptedModel());
        const lunch = specialist(new ScriptedModel());
        if (scenario === 'distinct aliases') {
          dinner.agent.instructions = 'Dinner reservations';
          lunch.agent.instructions = 'Lunch reservations';
        }
        function parent(name: string, child: Agent, needsApproval: boolean) {
          const target =
            scenario === 'delegated aliases'
              ? new Agent({
                  name: 'Relay',
                  model: new ScriptedModel([
                    [call('transfer_to_Booking', 'forward')],
                  ]),
                  handoffs: [child],
                })
              : child;
          const model = new ScriptedModel();
          const agent = new Agent({
            name,
            model,
            tools: toolNamespace({
              name: 'reservations',
              description: 'Reservations',
              tools: [
                target.asTool({
                  toolName: 'booking',
                  toolDescription: 'Book a table',
                  needsApproval,
                }),
              ],
            }),
          });
          if (mixed) {
            agent.tools.push(
              target.asTool({
                toolName: 'alias',
                toolDescription: 'Plain alias',
                isEnabled: false,
              }),
            );
          }
          if (localPause) {
            agent.tools.push(
              tool({
                name: 'checkpoint',
                description: 'Continue the reservation',
                parameters: z.object({}),
                needsApproval: true,
                execute: async () => 'continued',
              }),
            );
          }
          return { agent, model };
        }
        const a = parent(sameName ? 'Manager' : 'Dinner', dinner.agent, false);
        const b = parent(
          sameName ? 'Manager' : 'Lunch',
          lunch.agent,
          !localPause,
        );

        const model = new ScriptedModel();
        const lunchTransfer = handoff(b.agent, { toolNameOverride: 'lunch' });
        const select = vi.fn(async () => (repeat ? a.agent : b.agent));
        const root = new Agent({
          name: 'Router',
          model,
          handoffs: sameName
            ? [
                handoff(a.agent, { toolNameOverride: 'dinner' }),
                ambiguous
                  ? lunchTransfer.clone({ onInvokeHandoff: select })
                  : lunchTransfer,
              ]
            : [a.agent, b.agent],
        });
        if (repeat) {
          root.handoffs.push(
            handoff(a.agent, { toolNameOverride: 'revisit' }).clone({
              onInvokeHandoff: select,
            }),
          );
        }
        a.agent.handoffs = [sameName ? root : b.agent];
        b.agent.handoffs = [sameName ? root : a.agent];
        if (!mixed)
          root.tools = toolNamespace({
            name: 'unused',
            description: 'Unused',
            tools: [dinner, lunch].map(({ agent }) =>
              agent.asTool({
                toolName: 'booking',
                toolDescription: 'Inactive',
                isEnabled: false,
              }),
            ),
          });
        return { root, model, a, b, dinner, lunch, select };
      }
      const booking = (callId: string) =>
        functionCall(
          'booking',
          { input: 'book' },
          { namespace: 'reservations', callId },
        );
      const runner = new Runner({ tracingDisabled: true });
      const start = graph();
      if (sameName) {
        start.model.enqueue([call('dinner', 'first')]);
        if (repeat) start.model.enqueue([call('revisit', 'again')]);
        start.model.enqueue([call('lunch', 'lunch')]);
      } else {
        start.model.enqueue([call('transfer_to_Dinner', 'first')]);
      }
      start.a.model.enqueue(
        [booking('one')],
        [call(sameName ? 'transfer_to_Router' : 'transfer_to_Lunch', 'next')],
      );
      if (repeat) start.a.model.enqueue([call('transfer_to_Router', 'back')]);
      start.dinner.model.enqueue([call('book', 'dinner')], [message('Booked')]);
      start.b.model.enqueue([
        localPause ? call('checkpoint', 'pause') : booking('two'),
      ]);
      const first = await runner.run(start.root, 'Start', { maxTurns: 15 });
      expect(first.interruptions[0].agent).toBe(start.dinner.agent);
      first.state.approve(first.interruptions[0], { alwaysApprove: true });
      const paused = await runner.run(start.root, first.state);
      expect(start.dinner.execute).toHaveBeenCalledOnce();
      expect(paused.interruptions[0].agent).toBe(start.b.agent);

      const fresh = graph();
      fresh.root.handoffs.reverse();
      fresh.root.tools.reverse();
      const restore = RunState.fromString(fresh.root, paused.state.toString());
      if (mixed) {
        await expect(restore).rejects.toThrow(/ambiguous nested approval/i);
        expect(fresh.lunch.execute).not.toHaveBeenCalled();
        expect(fresh.dinner.execute).not.toHaveBeenCalled();
        return;
      }
      if (ambiguous) {
        await expect(restore).rejects.toThrow(/ambiguous nested handoff/i);
        expect(fresh.select).not.toHaveBeenCalled();
        return;
      }
      const restored = await restore;
      expect(fresh.select).not.toHaveBeenCalled();
      fresh.lunch.model.enqueue([call('book', 'lunch')], [message('Booked')]);
      expect(restored.getInterruptions()[0].agent).toBe(fresh.b.agent);
      if (localPause) fresh.b.model.enqueue([booking('two')]);
      fresh.b.model.enqueue([
        call(sameName ? 'transfer_to_Router' : 'transfer_to_Dinner', 'return'),
      ]);
      if (sameName) fresh.model.enqueue([call('dinner', 'return-dinner')]);
      fresh.a.model.enqueue([booking('three')], [message('Done')]);
      fresh.dinner.model.enqueue([call('book', 'repeat')], [message('Booked')]);
      restored.approve(restored.getInterruptions()[0]);
      const next = await runner.run(fresh.root, restored);
      expect(fresh.dinner.execute).not.toHaveBeenCalled();
      expect(fresh.lunch.execute).not.toHaveBeenCalled();
      expect(next.interruptions).toHaveLength(1);
      expect(next.interruptions[0].agent).toBe(fresh.lunch.agent);
      next.state.approve(next.interruptions[0]);
      const done = await runner.run(fresh.root, next.state);
      expect(done.finalOutput).toBe('Done');
      expect(fresh.lunch.execute).toHaveBeenCalledOnce();
      expect(fresh.dinner.execute).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    'checks name-only v0.25.0 approvals against pending children (parallel: %s)',
    async (parallel) => {
      const runner = new Runner({ tracingDisabled: true });
      const initial = createGraph();
      initial.model.enqueue(
        parallel
          ? [bookingCall('lunch'), bookingCall('dinner')]
          : [bookingCall('lunch')],
      );
      initial.lunch.model.enqueue([call('book', 'inner')]);
      initial.dinner.model.enqueue([call('book', 'inner')]);
      const outer = await runner.run(initial.manager, 'Start');
      outer.state.approve(
        outer.interruptions.find((item) => item.agent === initial.manager)!,
      );
      const paused = await runner.run(initial.manager, outer.state);
      const { manager, model, lunch, dinner } = createGraph();
      const saved = paused.state.toString();
      if (parallel) {
        const current = await RunState.fromString(manager, saved);
        expect(current.getInterruptions().map((item) => item.agent)).toEqual(
          expect.arrayContaining([lunch.agent, dinner.agent]),
        );
      }
      // v0.25.0 omitted the identity of namespace copies in the parent only.
      const legacy = JSON.parse(saved);
      for (const item of legacy.currentStep.data.interruptions) {
        delete item.agent.identity;
      }
      const restore = RunState.fromString(manager, JSON.stringify(legacy));
      if (parallel) {
        await expect(restore).rejects.toThrow(/ambiguous nested approval/i);
        return;
      }
      const restored = await restore;
      const [request] = restored.getInterruptions();
      expect(request.agent).toBe(lunch.agent);
      restored.approve(request, { alwaysApprove: true });
      lunch.model.enqueue([message('Booked')]);
      model.enqueue([bookingCall('dinner')]);
      dinner.model.enqueue([call('book', 'independent')]);
      const next = await runner.run(manager, restored);
      expect(lunch.execute).toHaveBeenCalledTimes(1);
      expect(dinner.execute).not.toHaveBeenCalled();
      expect(next.interruptions).toHaveLength(1);
      expect(next.interruptions[0].agent).toBe(dinner.agent);
    },
  );

  it.each(['function', 'shell'] as const)(
    'keeps a local %s approval distinct from a same-name child',
    async (kind) => {
      const runner = new Runner({ tracingDisabled: true });
      const { manager, model, dinner } = createGraph();
      manager.name = dinner.agent.name;
      const local = specialist();
      const shell = new FakeShell();
      manager.tools.push(
        kind === 'function'
          ? local.agent.tools[0]
          : shellTool({ shell, needsApproval: true }),
      );
      model.enqueue(
        [
          kind === 'function'
            ? call('book', 'shared')
            : {
                type: 'shell_call',
                callId: 'local',
                action: { commands: ['echo local'] },
              },
          bookingCall('dinner'),
        ],
        [message('Done')],
      );
      dinner.model.enqueue([call('book', 'shared')], [message('Booked')]);
      const paused = await runner.run(manager, 'Start');
      expect(paused.interruptions).toHaveLength(2);
      const restored = await RunState.fromString(
        manager,
        paused.state.toString(),
      );
      const parent = restored
        .getInterruptions()
        .find((item) => item.agent === manager)!;
      restored.approve(parent);
      const next = await runner.run(manager, restored);
      expect(next.interruptions).toHaveLength(1);
      expect(next.interruptions[0].agent).toBe(dinner.agent);
      expect(dinner.execute).not.toHaveBeenCalled();
      next.state.approve(next.interruptions[0]);
      const done = await runner.run(manager, next.state);
      expect(done.finalOutput).toBe('Done');
      expect(local.execute).toHaveBeenCalledTimes(kind === 'function' ? 1 : 0);
      expect(shell.calls).toHaveLength(kind === 'shell' ? 1 : 0);
      expect(dinner.execute).toHaveBeenCalledTimes(1);
    },
  );

  it('does not give a completed parent call a legacy descendant approval', async () => {
    const runner = new Runner({ tracingDisabled: true });
    const { manager, model, dinner } = createGraph();
    const nested = specialist();
    manager.name = nested.agent.name;
    manager.tools.push(
      tool({
        name: 'book',
        description: 'Local booking',
        parameters: z.object({}),
        execute: async () => 'Local done',
      }),
    );
    dinner.agent.name = 'Intermediate';
    dinner.agent.tools = [
      nested.agent.asTool({
        toolName: 'delegate',
        toolDescription: 'Delegate',
      }),
    ];
    model.enqueue([call('book', 'shared'), bookingCall('dinner')]);
    dinner.model.enqueue([
      functionCall('delegate', { input: 'book' }, { callId: 'delegate' }),
    ]);
    nested.model.enqueue([call('book', 'shared')]);
    const paused = await runner.run(manager, 'Start');
    expect(paused.interruptions).toHaveLength(1);
    expect(paused.interruptions[0].agent).toBe(nested.agent);
    const legacy = JSON.parse(paused.state.toString());
    delete legacy.currentStep.data.interruptions[0].agent.identity;
    const restored = await RunState.fromString(manager, JSON.stringify(legacy));
    const [request] = restored.getInterruptions();
    expect(request.agent).toBe(nested.agent);
    restored.approve(request, { alwaysApprove: true });
    nested.model.enqueue([message('Booked')]);
    dinner.model.enqueue([message('Delegated')]);
    model.enqueue([message('Done')]);
    const done = await runner.run(manager, restored);
    expect(done.finalOutput).toBe('Done');
    expect(nested.execute).toHaveBeenCalledTimes(1);
  });

  function deepGraph() {
    const graph = createGraph();
    const first = specialist();
    const second = specialist();
    graph.dinner.agent.name = 'Intermediate';
    graph.dinner.agent.tools = [
      first.agent.asTool({ toolName: 'first', toolDescription: 'First' }),
      second.agent.asTool({
        toolName: 'second',
        toolDescription: 'Second',
        needsApproval: true,
      }),
    ];
    return { ...graph, first, second };
  }

  it('refuses an unstable legacy identity among same-name grandchildren', async () => {
    const runner = new Runner({ tracingDisabled: true });
    const { manager, model, dinner, first } = deepGraph();
    model.enqueue([bookingCall('dinner')]);
    dinner.model.enqueue([
      functionCall('first', { input: 'book' }, { callId: 'delegate' }),
    ]);
    first.model.enqueue([call('book', 'shared')]);
    const paused = await runner.run(manager, 'Start');
    expect(paused.interruptions[0].agent).toBe(first.agent);
    const legacy = JSON.parse(paused.state.toString());
    delete legacy.currentStep.data.interruptions[0].agent.identity;
    // The intermediate agent assigned a relative identity using its live model counters.
    await expect(
      RunState.fromString(deepGraph().manager, JSON.stringify(legacy)),
    ).rejects.toThrow(/ambiguous nested approval/i);
  });

  it('keeps an earlier grant scoped through two intermediate checkpoints', async () => {
    const runner = new Runner({ tracingDisabled: true });
    const start = deepGraph();
    start.model.enqueue([bookingCall('dinner')]);
    start.dinner.model.enqueue([
      functionCall('first', { input: 'book' }, { callId: 'delegate' }),
    ]);
    start.first.model.enqueue([call('book', 'first-inner')]);
    const paused = await runner.run(start.manager, 'Start');
    const mid = deepGraph();
    const state = await RunState.fromString(
      mid.manager,
      paused.state.toString(),
    );
    expect(state.getInterruptions()[0].agent).toBe(mid.first.agent);
    state.approve(state.getInterruptions()[0], { alwaysApprove: true });
    mid.first.model.enqueue([message('Booked')]);
    mid.dinner.model.enqueue([
      functionCall('second', { input: 'book' }, { callId: 'another' }),
    ]);
    const secondPause = await runner.run(mid.manager, state);
    expect(mid.first.execute).toHaveBeenCalledTimes(1);
    expect(secondPause.interruptions[0].agent).toBe(mid.dinner.agent);
    const next = deepGraph();
    const restored = await RunState.fromString(
      next.manager,
      secondPause.state.toString(),
    );
    restored.approve(restored.getInterruptions()[0]);
    next.second.model.enqueue(
      [call('book', 'second-inner')],
      [message('Booked')],
    );
    next.dinner.model.enqueue(
      [functionCall('first', { input: 'again' }, { callId: 'repeat' })],
      [message('Done')],
    );
    next.first.model.enqueue(
      [call('book', 'repeat-inner')],
      [message('Again')],
    );
    next.model.enqueue([message('Done')]);
    const pending = await runner.run(next.manager, restored);
    expect(next.second.execute).not.toHaveBeenCalled();
    expect(pending.interruptions[0].agent).toBe(next.second.agent);
    pending.state.approve(pending.interruptions[0]);
    const done = await runner.run(next.manager, pending.state);
    expect(done.finalOutput).toBe('Done');
    expect(next.second.execute).toHaveBeenCalledTimes(1);
    expect(next.first.execute).toHaveBeenCalledTimes(1);
  });

  it('validates a reused call ID against each restored sibling separately', async () => {
    function graph() {
      const agents = deepGraph();
      for (const child of [agents.first, agents.second]) {
        child.agent.tools = [
          tool({
            name: 'book',
            description: 'Book',
            parameters: z.object({ slot: z.string() }),
            needsApproval: true,
            execute: child.execute,
          }),
        ];
      }
      return agents;
    }
    const runner = new Runner({ tracingDisabled: true });
    const live = graph();
    live.model.enqueue([bookingCall('dinner')]);
    live.dinner.model.enqueue(
      [functionCall('first', { input: 'book' }, { callId: 'first' })],
      [functionCall('second', { input: 'book' }, { callId: 'second' })],
    );
    live.first.model.enqueue(
      [functionCall('book', { slot: 'early' }, { callId: 'shared' })],
      [message('Booked')],
    );
    live.second.model.enqueue([
      functionCall('book', { slot: 'late' }, { callId: 'shared' }),
    ]);
    const first = await runner.run(live.manager, 'Start');
    first.state.approve(first.interruptions[0], { alwaysApprove: true });
    const wrapper = await runner.run(live.manager, first.state);
    wrapper.state.approve(wrapper.interruptions[0]);
    const second = await runner.run(live.manager, wrapper.state);
    expect(live.first.execute).toHaveBeenCalledTimes(1);
    expect(second.interruptions[0].agent).toBe(live.second.agent);
    const fresh = graph();
    const state = await RunState.fromString(
      fresh.manager,
      second.state.toString(),
    );
    expect(state.getInterruptions()[0].agent).toBe(fresh.second.agent);
    state.approve(state.getInterruptions()[0]);
    fresh.second.model.enqueue([message('Booked')]);
    fresh.dinner.model.enqueue([message('Delegated')]);
    fresh.model.enqueue([message('Done')]);
    const result = await runner.run(fresh.manager, state);
    expect(result.finalOutput).toBe('Done');
    expect(fresh.second.execute).toHaveBeenCalledTimes(1);
    expect(fresh.first.execute).not.toHaveBeenCalled();
  });

  it.each(['unique', 'ambiguous', 'partial', 'indistinguishable'])(
    'keeps approvals separate after a completed nested handoff (%s)',
    async (route) => {
      const partial = route === 'partial' || route === 'indistinguishable';
      const indistinguishable = route === 'indistinguishable';
      function graph() {
        const { manager, model, dinner, lunch } = createGraph();
        dinner.agent.name = 'Intermediate';
        const first = specialist();
        for (const child of [first, lunch]) {
          child.agent.tools = [
            tool({
              name: 'lookup',
              description: 'Lookup',
              parameters: z.object({}),
              execute: async () => 'ok',
            }),
            tool({
              name: 'book',
              description: 'Book',
              parameters: z.object({ slot: z.string() }),
              needsApproval: true,
              execute: child.execute,
            }),
          ];
        }
        dinner.agent.handoffs = [
          partial
            ? handoff(lunch.agent, { toolNameOverride: 'early' }).clone({
                onInvokeHandoff: async () => first.agent,
              })
            : handoff(first.agent, { toolNameOverride: 'early' }),
          handoff(lunch.agent, { toolNameOverride: 'late' }),
          ...(partial
            ? [handoff(first.agent, { toolNameOverride: 'other' })]
            : []),
        ];
        manager.tools.splice(
          1,
          1,
          ...toolNamespace({
            name: 'lunch',
            description: 'Lunch',
            tools: [
              lunch.agent.asTool({
                toolName: 'booking',
                toolDescription: 'Book',
              }),
            ],
          }),
        );
        return { manager, model, dinner, first, lunch };
      }
      const runner = new Runner({ tracingDisabled: true });
      const live = graph();
      live.model.enqueue([bookingCall('dinner'), bookingCall('lunch')]);
      live.dinner.model.enqueue([call('early', 'transfer')]);
      const early = functionCall('book', { slot: 'early' }, { callId: 'a' });
      const late = () =>
        functionCall('book', { slot: 'late' }, { callId: 'b' });
      // A shared request alone is ambiguous. The complete pending set can identify the owner.
      live.first.model.enqueue(
        [call('lookup', 'lookup')],
        indistinguishable
          ? [late()]
          : route === 'partial'
            ? [early, late()]
            : [early],
      );
      live.lunch.model.enqueue([late()]);
      const paused = await runner.run(live.manager, 'Start');
      expect(paused.interruptions).toHaveLength(route === 'partial' ? 3 : 2);
      const fresh = graph();
      if (route === 'ambiguous') {
        fresh.dinner.agent.handoffs.push(
          handoff(fresh.lunch.agent, { toolNameOverride: 'early' }),
        );
      }
      const restore = RunState.fromString(
        fresh.manager,
        paused.state.toString(),
      );
      if (route === 'ambiguous' || indistinguishable) {
        await expect(restore).rejects.toThrow(/ambiguous nested approval/i);
        expect(fresh.first.execute).not.toHaveBeenCalled();
        expect(fresh.lunch.execute).not.toHaveBeenCalled();
        return;
      }
      const state = await restore;
      for (const request of state.getInterruptions()) {
        if (request.agent === fresh.first.agent) {
          if (!partial) state.reject(request);
        } else state.approve(request, { alwaysApprove: !partial });
      }
      fresh.first.model.enqueue([message('Declined')]);
      fresh.lunch.model.enqueue([message('Booked')], [message('Booked')]);
      fresh.model.enqueue([message('Done')]);
      let result = await runner.run(fresh.manager, state);
      if (route === 'partial') {
        expect(fresh.lunch.execute).toHaveBeenCalledTimes(1);
        expect(fresh.first.execute).not.toHaveBeenCalled();
        expect(result.interruptions).toHaveLength(2);
        expect(result.interruptions[0].agent).toBe(fresh.first.agent);
        const pending = await RunState.fromString(
          fresh.manager,
          result.state.toString(),
        );
        expect(pending.getInterruptions()).toHaveLength(2);
        for (const request of pending.getInterruptions()) {
          expect(request.agent).toBe(fresh.first.agent);
          pending.reject(request);
        }
        result = await runner.run(fresh.manager, pending);
      }
      expect(result.finalOutput).toBe('Done');
      expect(fresh.first.execute).not.toHaveBeenCalled();
      expect(fresh.lunch.execute).toHaveBeenCalledTimes(1);
      expect(fresh.lunch.execute).toHaveBeenCalledWith(
        { slot: 'late' },
        expect.anything(),
        expect.anything(),
      );
      expect(fresh.first.model.calls).toHaveLength(1);
    },
  );

  it.each([
    ['direct', 'approve'],
    ['direct', 'reject'],
    ['nested', 'approve'],
    ['nested', 'reject'],
    ['disabled additional', 'approve'],
    ['disabled primary', 'approve'],
    ['disabled registration', 'approve'],
  ] as const)(
    'restores a custom handoff target (%s, %s)',
    async (mode, decision) => {
      const nested = mode !== 'direct';
      const primary = mode === 'disabled primary';
      const route = vi.fn();
      function graph(enabled = true) {
        const selected = specialist(new ScriptedModel());
        const support = new Agent({
          name: 'Support',
          model: new ScriptedModel(),
        });
        const deskModel = new ScriptedModel();
        const transfer = handoff(primary ? selected.agent : support, {
          toolNameOverride: 'route',
          isEnabled: enabled,
        }).clone({
          onInvokeHandoff: () => {
            route();
            return selected.agent;
          },
          targetAgents:
            mode === 'disabled registration'
              ? undefined
              : [primary ? support : selected.agent],
        });
        const desk = new Agent({
          name: 'Desk',
          model: deskModel,
          handoffs:
            mode === 'disabled registration'
              ? [transfer, handoff(selected.agent, { isEnabled: false })]
              : [transfer],
        });
        const managerModel = new ScriptedModel();
        const root = nested
          ? new Agent({
              name: 'Manager',
              model: managerModel,
              tools: [
                desk.asTool({
                  toolName: 'ask_desk',
                  toolDescription: 'Contact the desk',
                }),
              ],
            })
          : desk;
        return { root, selected, deskModel, managerModel };
      }
      const runner = new Runner({ tracingDisabled: true });
      const live = graph();
      if (nested)
        live.managerModel.enqueue([
          functionCall('ask_desk', { input: 'Book' }, { callId: 'outer' }),
        ]);
      live.deskModel.enqueue([call('route', 'transfer')]);
      live.selected.model.enqueue([call('book', 'ticket-42')]);
      const paused = await runner.run(live.root, 'Book');
      expect(
        live.deskModel.lastCall?.request.handoffs.map((h) => h.toolName),
      ).toEqual(['route']);
      const fresh = graph(!primary && mode !== 'disabled additional');
      const restored = await RunState.fromString(
        fresh.root,
        paused.state.toString(),
      );
      const [request] = restored.getInterruptions();
      expect(request.agent).toBe(fresh.selected.agent);
      expect(request.rawItem).toMatchObject({ callId: 'ticket-42' });
      expect(route).toHaveBeenCalledOnce();
      if (decision === 'approve') restored.approve(request);
      else restored.reject(request, { message: 'Declined' });
      fresh.selected.model.enqueue([message('Handled')]);
      if (nested) fresh.managerModel.enqueue([message('Done')]);
      const result = await runner.run(fresh.root, restored);
      expect(result.finalOutput).toBe(nested ? 'Done' : 'Handled');
      expect(result.interruptions).toHaveLength(0);
      expect(result.state.hasPendingAgentToolRun('ask_desk', 'outer')).toBe(
        false,
      );
      expect(fresh.selected.execute).toHaveBeenCalledTimes(
        decision === 'approve' ? 1 : 0,
      );
      expect(fresh.selected.model.lastCall?.request.input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_result',
          callId: 'ticket-42',
          output: expect.objectContaining({
            text: decision === 'approve' ? 'booked' : 'Declined',
          }),
        }),
      );
      expect(live.selected.execute).not.toHaveBeenCalled();
      expect(route).toHaveBeenCalledOnce();
    },
  );

  it('keeps candidate registrations out of pending transfers and model requests', async () => {
    const desk = specialist();
    const privateTarget = new Agent({ name: 'Private destination' });
    const choose = vi.fn(() => privateTarget);
    desk.agent.handoffs = [
      handoff(new Agent({ name: 'Support' }), {
        toolNameOverride: 'route',
      }).clone({
        onInvokeHandoff: choose,
        targetAgents: [privateTarget],
      }),
    ];
    desk.model.enqueue([call('book', 'ticket'), call('route', 'transfer')]);
    const paused = await new Runner({ tracingDisabled: true }).run(
      desk.agent,
      'Book',
    );
    const saved = paused.state.toString();
    expect(JSON.parse(saved).lastProcessedResponse.handoffs).toHaveLength(1);
    expect(saved).not.toContain(privateTarget.name);
    expect(JSON.stringify(desk.model.lastCall?.request.handoffs)).not.toContain(
      privateTarget.name,
    );
    const restored = await RunState.fromString(desk.agent, saved);
    expect(restored.getInterruptions()).toHaveLength(1);
    expect(choose).not.toHaveBeenCalled();
  });

  it('rejects indistinguishable declared handoff owners before executing either tool', async () => {
    const first = specialist();
    const second = specialist();
    const candidates = [first.agent, second.agent];
    const root = new Agent({
      name: 'Desk',
      model: new ScriptedModel([[call('route', 'transfer')]]),
      handoffs: [
        handoff(new Agent({ name: 'Support' }), {
          toolNameOverride: 'route',
        }).clone({
          onInvokeHandoff: () => second.agent,
          targetAgents: candidates,
        }),
      ],
    });
    second.model.enqueue([call('book', 'ticket')]);
    const paused = await new Runner({ tracingDisabled: true }).run(
      root,
      'Book',
    );
    const saved = paused.state.toString();
    candidates.reverse();
    await expect(RunState.fromString(root, saved)).rejects.toThrow(
      /ambiguous nested approval/i,
    );
    expect(first.execute).not.toHaveBeenCalled();
    expect(second.execute).not.toHaveBeenCalled();
  });

  it.each([
    'filtered',
    'wrapper',
    'custom',
    'chain',
    'delegated',
    'disabled handoff',
    'unused tool',
  ])('resumes a single approved request via %s', async (kind) => {
    const invoke = (name: string) =>
      functionCall(name, { input: 'work' }, { callId: name });
    const approved = vi.fn(async () => 'ok');
    const idle = vi.fn(async () => 'idle');
    function leaf(instructions: string, execute: typeof approved) {
      return new Agent({
        name: 'Booking',
        instructions,
        model: new ScriptedModel([
          [functionCall('book', {}, { callId: 'book' })],
          [message('Booked')],
        ]),
        tools: [
          tool({
            name: 'book',
            description: 'Book',
            parameters: z.object({}),
            needsApproval: true,
            execute,
          }),
        ],
      });
    }
    const idleEnabled = vi.fn(() => false);
    const alternateEnabled = vi.fn(() => false);
    const first = leaf('A', idle);
    // Exercise both the bare first identity and a suffixed identity.
    const selected = leaf(kind === 'filtered' ? '0' : 'B', approved);
    const delegated = ['delegated', 'disabled handoff', 'unused tool'].includes(
      kind,
    );
    const second = delegated
      ? new Agent({
          name: 'Booking',
          instructions: 'Intermediate',
          tools: [
            selected.asTool({
              toolName: 'forward',
              toolDescription: 'Forward',
            }),
          ],
          model: new ScriptedModel([[invoke('forward')], [message('Booked')]]),
        })
      : selected;
    if (delegated) {
      selected.name = 'Selected';
      if (kind === 'delegated') {
        // Both descriptions point to the same owner.
        second.tools.push(
          selected.asTool({
            toolName: 'forward',
            toolDescription: 'Alternate',
            isEnabled: () => false,
          }),
        );
      }
      const inactive = leaf('Unused', idle);
      inactive.name = 'Idle';
      // An inactive registration on the selected agent cannot own the pending call.
      second.tools.push(
        inactive.asTool({
          toolName: 'forward',
          toolDescription: 'Inactive',
          isEnabled: false,
        }),
      );
      if (kind === 'disabled handoff') {
        inactive.handoffs = [handoff(selected, { isEnabled: false })];
      }
      if (kind === 'unused tool') {
        inactive.tools.push(
          selected.asTool({ toolName: 'unused', toolDescription: 'Unused' }),
        );
      }
      first.tools.push(
        inactive.asTool({ toolName: 'forward', toolDescription: 'Forward' }),
      );
    }
    const filtered = kind !== 'wrapper';
    const custom = kind === 'custom' || kind === 'chain' || delegated;
    if (kind === 'chain') {
      first.model = new ScriptedModel([[call('forward', 'forward')]]);
      first.handoffs = [
        handoff(second, { toolNameOverride: 'forward' }),
        handoff(leaf('Other', idle), {
          toolNameOverride: 'forward',
          isEnabled: alternateEnabled,
        }),
      ];
    }
    const transfer = vi.fn(async () => (kind === 'chain' ? first : second));
    const wrap = (agent: Agent<any, any>, name: string) =>
      agent.asTool({ toolName: name, toolDescription: name });
    const inner = new Agent({
      name: 'Intermediate',
      model: new ScriptedModel([
        [
          filtered
            ? functionCall('second', {}, { callId: 'transfer' })
            : invoke('second'),
        ],
        [message('Delegated')],
      ]),
      handoffs: custom
        ? [
            handoff(second, { toolNameOverride: 'other' }),
            handoff(first, {
              toolNameOverride: 'second',
              inputFilter: removeAllTools,
            }).clone({
              onInvokeHandoff: transfer,
            }),
          ]
        : filtered
          ? [
              handoff(first, { toolNameOverride: 'first' }),
              handoff(second, {
                toolNameOverride: 'second',
                inputFilter: removeAllTools,
              }),
              // Disabled registrations do not add another matching owner.
              handoff(second, {
                toolNameOverride: 'second',
                isEnabled: false,
              }),
              handoff(first, {
                toolNameOverride: 'second',
                isEnabled: false,
              }),
            ]
          : [],
      tools: filtered ? [] : [wrap(first, 'first'), wrap(second, 'second')],
    });
    if (kind === 'wrapper') {
      const inactive = leaf('Unused', idle);
      inactive.name = 'Idle';
      inner.tools.push(
        inactive.asTool({
          toolName: 'second',
          toolDescription: 'Inactive',
          isEnabled: () => false,
        }),
      );
    }
    if (kind === 'chain') {
      // The same transfer name on another peer leads to a different Booking.
      const peer = leaf('Peer', idle);
      peer.handoffs = [
        handoff(leaf('Unused', idle), { toolNameOverride: 'forward' }),
        handoff(leaf('Alternate', idle), {
          toolNameOverride: 'forward',
          isEnabled: idleEnabled,
        }),
      ];
      inner.handoffs.push(handoff(peer, { toolNameOverride: 'peer' }));
    }
    const wrapper = new Agent({
      name: 'Wrapper',
      tools: [wrap(inner, 'inner')],
      model: new ScriptedModel([[invoke('inner')], [message('Delegated')]]),
    });
    const manager = new Agent({
      name: 'Root',
      tools: [wrap(filtered ? inner : wrapper, 'delegate')],
      model: new ScriptedModel([[invoke('delegate')], [message('Done')]]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(manager, 'start');
    expect(paused.interruptions).toHaveLength(1);
    const state = await RunState.fromString(manager, paused.state.toString());
    expect(state.getInterruptions()[0].agent).toBe(selected);
    state.approve(state.getInterruptions()[0]);
    const result = await runner.run(manager, state);
    expect(idle).not.toHaveBeenCalled();
    expect(approved).toHaveBeenCalledTimes(1);
    if (custom) expect(transfer).toHaveBeenCalledOnce();
    if (kind === 'chain') {
      expect(idleEnabled).not.toHaveBeenCalled();
      expect(alternateEnabled).toHaveBeenCalledOnce();
    }
    expect(result.finalOutput).toBe('Done');
  });

  it.each(['legacy', 'unproven', 'partial'])(
    'retains the approval owner after a transfer (%s)',
    async (kind) => {
      const runner = new Runner({ tracingDisabled: true });
      const owner = specialist();
      const peer = specialist();
      const forward = peer.agent.asTool({
        toolName: 'forward',
        toolDescription: 'Forward',
      });
      const transfer = handoff(owner.agent, { toolNameOverride: 'transfer' });
      const predicate = vi.fn(() => false);
      const custom = vi.fn(async () => owner.agent);
      const intermediate = new Agent({
        name: 'Intermediate',
        model: new ScriptedModel([[call('transfer', 'transfer')]]),
        handoffs:
          kind === 'unproven'
            ? [
                transfer.clone({ onInvokeHandoff: custom }),
                handoff(owner.agent, {
                  toolNameOverride: 'transfer',
                  isEnabled: predicate,
                }),
              ]
            : [
                transfer,
                handoff(owner.agent, {
                  toolNameOverride: 'transfer',
                  isEnabled: false,
                }).clone({ onInvokeHandoff: custom }),
              ],
        tools:
          kind !== 'partial'
            ? toolNamespace({
                name: 'idle',
                description: 'Idle',
                tools: [forward],
              })
            : [],
      });
      const invoke = (name: string) =>
        functionCall(name, { input: 'book' }, { callId: name });
      const manager = new Agent({
        name: 'Root',
        model: new ScriptedModel([[invoke('delegate')], [message('Done')]]),
        tools: [
          intermediate.asTool({
            toolName: 'delegate',
            toolDescription: 'Delegate',
          }),
        ],
      });
      if (kind === 'partial') {
        owner.agent.tools.push(forward);
        peer.model.enqueue([call('book', 'shared')], [message('Declined')]);
      }
      owner.model.enqueue(
        [
          call('book', 'shared'),
          ...(kind === 'partial' ? [invoke('forward')] : []),
        ],
        [message('Booked')],
      );
      const paused = await runner.run(manager, 'Start');
      const saved = JSON.parse(paused.state.toString());
      // v0.25.0 omitted the bare identity when only the fixed target was visible.
      if (kind !== 'partial')
        delete saved.currentStep.data.interruptions[0].agent.identity;
      const restore = RunState.fromString(manager, JSON.stringify(saved));
      if (kind === 'unproven') {
        await expect(restore).rejects.toThrow(/ambiguous nested approval/i);
        expect(custom).toHaveBeenCalledOnce();
        expect(predicate).toHaveBeenCalledOnce();
        expect(owner.execute).not.toHaveBeenCalled();
        expect(peer.execute).not.toHaveBeenCalled();
        return;
      }
      const state = await restore;
      const requests = state.getInterruptions();
      expect(requests).toHaveLength(kind !== 'partial' ? 1 : 2);
      state.approve(requests.find((request) => request.agent === owner.agent)!);
      let result = await runner.run(manager, state);
      expect(owner.execute).toHaveBeenCalledOnce();
      expect(peer.execute).not.toHaveBeenCalled();
      if (kind === 'partial') {
        const pending = await RunState.fromString(
          manager,
          result.state.toString(),
        );
        expect(pending.getInterruptions()).toHaveLength(1);
        const [remaining] = pending.getInterruptions();
        expect(remaining.agent).toBe(peer.agent);
        pending.reject(remaining);
        result = await runner.run(manager, pending);
      }
      expect(result.finalOutput).toBe('Done');
      expect(owner.execute).toHaveBeenCalledOnce();
      expect(peer.execute).not.toHaveBeenCalled();
    },
  );

  it('resumes a fixed handoff saved again after replacing the parent context', async () => {
    const child = specialist();
    const recipient = specialist();
    recipient.agent.name = 'Final';
    child.agent.handoffs = [
      handoff(recipient.agent, { toolNameOverride: 'finish' }),
    ];
    child.model.enqueue([call('book', 'first')], [call('finish', 'transfer')]);
    recipient.model.enqueue([call('book', 'second')], [message('Confirmed')]);
    const parent = wrapManager(child.agent);
    const runner = new Runner({ tracingDisabled: true });
    const first = await runner.run(parent, 'Start');
    first.state.approve(first.interruptions[0]);
    const second = await runner.run(parent, first.state);
    expect(child.execute).toHaveBeenCalledOnce();
    const replaced = await RunState.fromStringWithContext(
      parent,
      second.state.toString(),
      new RunContext(),
      { contextStrategy: 'replace' },
    );
    const [request] = replaced.getInterruptions();
    expect(request.agent).toBe(recipient.agent);
    replaced.approve(request);
    const restored = await RunState.fromString(parent, replaced.toString());
    expect((await runner.run(parent, restored)).finalOutput).toBe('Done');
    expect(child.execute).toHaveBeenCalledOnce();
    expect(recipient.execute).toHaveBeenCalledOnce();
  });

  it('resumes after an automatic shell decision in a dedicated child context', async () => {
    const child = specialist();
    const shell = new FakeShell();
    child.agent.tools.push(
      shellTool({
        shell,
        needsApproval: true,
        onApproval: async () => ({ approve: true }),
      }),
    );
    child.model.enqueue(
      [
        {
          type: 'shell_call',
          callId: 'local',
          action: { commands: ['echo local'] },
        },
      ],
      [call('book', 'second')],
      [message('Booked')],
    );
    const parent = wrapManager(child.agent, new RunContext());
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(parent, 'Start');
    expect(shell.calls).toHaveLength(1);
    const restored = await RunState.fromString(parent, paused.state.toString());
    const [request] = restored.getInterruptions();
    expect(request.agent).toBe(child.agent);
    expect(request.rawItem).toMatchObject({ callId: 'second' });
    restored.approve(request);
    expect((await runner.run(parent, restored)).finalOutput).toBe('Done');
    expect(child.execute).toHaveBeenCalledOnce();
    expect(shell.calls).toHaveLength(1);
  });

  it.each([false, true])(
    'resumes after replacing the outer context (further handoff: %s)',
    async (onward) => {
      const selected = specialist();
      const idle = specialist();
      selected.agent.instructions = 'Selected';
      idle.agent.instructions = 'Unused';
      const confirm = vi.fn(async () => 'confirmed');
      const recipient = onward ? specialist() : selected;
      if (onward) {
        recipient.agent.name = 'Final';
        selected.agent.handoffs = [
          handoff(recipient.agent, { toolNameOverride: 'finish' }),
        ];
      }
      recipient.agent.tools.push(
        tool({
          name: 'confirm',
          description: 'Confirm the reservation',
          parameters: z.object({}),
          needsApproval: true,
          execute: confirm,
        }),
      );
      selected.model.enqueue([call('book', 'first')]);
      if (onward) selected.model.enqueue([call('finish', 'finish')]);
      recipient.model.enqueue(
        [call('confirm', 'second')],
        [message('Confirmed')],
      );
      const relay = new Agent({
        name: 'Relay',
        model: new ScriptedModel([[call('forward', 'forward')]]),
        handoffs: [
          handoff(selected.agent, { toolNameOverride: 'forward' }),
          handoff(idle.agent, { toolNameOverride: 'unused' }),
        ],
      });
      const manager = new Agent({
        name: 'Manager',
        model: new ScriptedModel([
          [functionCall('delegate', { input: 'book' }, { callId: 'outer' })],
          [message('Done')],
        ]),
        tools: [
          relay.asTool({ toolName: 'delegate', toolDescription: 'Delegate' }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(manager, 'Start');
      first.state.approve(first.interruptions[0]);
      const second = await runner.run(manager, first.state);
      expect(selected.execute).toHaveBeenCalledOnce();
      expect(confirm).not.toHaveBeenCalled();
      const restored = await RunState.fromStringWithContext(
        manager,
        second.state.toString(),
        new RunContext(),
        { contextStrategy: 'replace' },
      );
      const [request] = restored.getInterruptions();
      expect(request.agent).toBe(recipient.agent);
      expect(request.rawItem).toMatchObject({ callId: 'second' });
      restored.approve(request);
      const done = await runner.run(manager, restored);
      expect(done.finalOutput).toBe('Done');
      expect(selected.execute).toHaveBeenCalledOnce();
      expect(confirm).toHaveBeenCalledOnce();
      expect(idle.model.lastCall).toBeUndefined();
      expect(idle.execute).not.toHaveBeenCalled();
    },
  );

  describe.each([false, true])(
    'ordinary handoff with extra wrapper=%s',
    (wrapped) => {
      it.each(['bare', 'suffixed', 'distinct'])(
        'checks the saved handoff inside an ordinary agent tool (%s)',
        async (mode) => {
          function graph(reverse: boolean) {
            const selected = specialist(new ScriptedModel());
            const idle = specialist(new ScriptedModel());
            const handoffs = [
              handoff(selected.agent, { toolNameOverride: 'transfer' }),
              handoff(idle.agent, {
                toolNameOverride: mode === 'distinct' ? 'other' : 'transfer',
                isEnabled: false,
              }),
            ];
            const router = new Agent({
              name: 'Router',
              model: new ScriptedModel([[call('transfer', 'transfer')]]),
              handoffs: reverse ? handoffs.reverse() : handoffs,
            });
            const model = new ScriptedModel();
            const manager = new Agent({
              name: 'Manager',
              model,
              tools: [
                router.asTool({
                  toolName: 'delegate',
                  toolDescription: 'Delegate',
                }),
              ],
            });
            return {
              manager: wrapped ? wrapManager(manager) : manager,
              model,
              selected,
              idle,
            };
          }
          const runner = new Runner({ tracingDisabled: true });
          const live = graph(mode !== 'bare');
          live.model.enqueue([
            functionCall('delegate', { input: 'Start' }, { callId: 'outer' }),
          ]);
          live.selected.model.enqueue([call('book', 'inner')]);
          const paused = await runner.run(live.manager, 'Start');
          expect(paused.interruptions[0].agent).toBe(live.selected.agent);
          const pending = paused.state.toString();
          paused.state.approve(paused.interruptions[0]);
          for (const saved of [pending, paused.state.toString()]) {
            const fresh = graph(mode === 'bare');
            const restore = RunState.fromString(fresh.manager, saved);
            if (mode !== 'distinct') {
              await expect(restore).rejects.toThrow(
                /ambiguous nested handoff/i,
              );
              continue;
            }
            const state = await restore;
            const [request] = state.getInterruptions();
            expect(request.agent).toBe(fresh.selected.agent);
            if (saved === pending) state.approve(request);
            fresh.selected.model.enqueue([message('Booked')]);
            fresh.model.enqueue([message('Done')]);
            expect((await runner.run(fresh.manager, state)).finalOutput).toBe(
              'Done',
            );
            expect(fresh.selected.execute).toHaveBeenCalledOnce();
            expect(fresh.idle.execute).not.toHaveBeenCalled();
          }
        },
      );
    },
  );

  it('retains a fixed handoff owner after saving a local decision with a disabled namesake', async () => {
    function graph() {
      const east = specialist(new ScriptedModel());
      const west = specialist(new ScriptedModel());
      // An unused registration on the inactive peer cannot own this call.
      east.agent.tools.push(
        new Agent({ name: 'Helper', model: new ScriptedModel() }).asTool({
          toolName: 'help',
          toolDescription: 'Help',
        }),
      );
      east.agent.instructions = 'East';
      west.agent.instructions = 'West';
      const entry = new Agent({
        name: 'Router',
        model: new ScriptedModel([[call('transfer', 'route')]]),
        handoffs: [
          handoff(east.agent, {
            toolNameOverride: 'transfer',
            isEnabled: false,
          }),
          handoff(west.agent, { toolNameOverride: 'transfer' }),
        ],
      });
      return { entry, east, west };
    }
    const runner = new Runner({ tracingDisabled: true });
    const live = graph();
    live.west.model.enqueue([call('book', 'inner')]);
    const paused = await runner.run(live.entry, 'Start');
    expect(paused.interruptions[0].agent).toBe(live.west.agent);
    const second = graph();
    const pending = await RunState.fromString(
      second.entry,
      paused.state.toString(),
    );
    expect(pending.getInterruptions()[0].agent).toBe(second.west.agent);
    pending.approve(pending.getInterruptions()[0]);
    const fresh = graph();
    const approved = await RunState.fromString(fresh.entry, pending.toString());
    fresh.west.model.enqueue([message('Done')]);
    const next = await runner.run(fresh.entry, approved);
    expect(next.finalOutput).toBe('Done');
    expect(fresh.west.execute).toHaveBeenCalledOnce();
    expect(fresh.east.execute).not.toHaveBeenCalled();
  });

  it.each([
    'instructions',
    'description',
    'handoff',
    'guardrail',
    'one guardrail',
    'model settings',
    'fixed tools',
    'multiple fixed tools',
    'overlapping tool order',
    'completed replay',
    'replays around search',
    'pending handoff',
    'deferred replay',
    'explicit search replay',
    'MCP settings',
    'empty search',
    'unused result',
    'searched confirmation',
    'repeated confirmation',
    'mixed confirmation',
    'same confirmation ID',
    'ignored confirmation ID',
    'flattened confirmation',
    'FIFO empty search',
    'repeated empty search',
    'search before call',
    'search after call',
    'router search',
    'ignored handoff',
    'later explicit output',
    'unused deferred result',
  ])(
    'checks fixed approval order across a later local pause (%s)',
    async (mode) => {
      const runner = new Runner({ tracingDisabled: true });
      const fixedTools =
        mode === 'fixed tools' ||
        mode === 'multiple fixed tools' ||
        mode === 'overlapping tool order';
      const pendingHandoff = mode === 'pending handoff';
      const aroundSearch = pendingHandoff || mode === 'replays around search';
      const replay =
        mode === 'completed replay' ||
        mode === 'explicit search replay' ||
        aroundSearch ||
        mode === 'deferred replay';
      const book = (name: string) => (fixedTools ? 'book_' + name : 'book');
      const mixed = mode === 'mixed confirmation';
      const flattened = mixed || mode === 'flattened confirmation';
      const fifo = mode === 'FIFO empty search';
      const explicit =
        mode === 'later explicit output' || mode === 'explicit search replay';
      const deferred =
        mode === 'unused deferred result' || mode === 'deferred replay';
      const repeated = mode === 'repeated empty search';
      const routedConfirm =
        mode === 'searched confirmation' || mode === 'same confirmation ID';
      const ignoredConfirm = mode === 'ignored confirmation ID';
      const searchedConfirm =
        routedConfirm ||
        flattened ||
        ignoredConfirm ||
        mode === 'repeated confirmation';
      const searched =
        repeated ||
        searchedConfirm ||
        fifo ||
        mode === 'empty search' ||
        mode === 'unused result' ||
        mode === 'ignored handoff';
      function graph(reverse: boolean) {
        const pair = fixedPair(reverse);
        if (mode === 'model settings' || fixedTools) {
          // Keep static model names in the graph and run both children offline.
          pair.manager.tools = (
            reverse ? (['west', 'east'] as const) : (['east', 'west'] as const)
          ).map((name) => {
            const { agent, model } = pair[name];
            agent.model = 'scripted';
            if (fixedTools) {
              agent.tools = [
                tool({
                  name: book(name),
                  description: 'Book',
                  parameters: z.object({}),
                  needsApproval: true,
                  execute: pair[name].execute,
                }),
              ];
              if (mode !== 'fixed tools' && name === 'east') {
                agent.tools.push(
                  tool({
                    name:
                      mode === 'multiple fixed tools'
                        ? 'book_east_extra'
                        : 'book_z',
                    description: 'Another booking',
                    parameters: z.object({}),
                    execute: async () => 'unused',
                  }),
                );
                if (reverse) agent.tools.reverse();
              }
            } else {
              // Keep the configured model's settings while varying their order.
              agent.modelSettings.temperature = name === 'east' ? 0.2 : 0.8;
            }
            return agent.asTool({
              toolName: name,
              toolDescription: name,
              runConfig: { modelProvider: { getModel: () => model } },
            });
          });
        } else if (mode === 'MCP settings') {
          pair.east.agent.mcpConfig = { convertSchemasToStrict: true };
          pair.west.agent.mcpConfig = { convertSchemasToStrict: false };
        } else if (mode === 'description') {
          pair.east.agent.handoffDescription = 'East';
          pair.west.agent.handoffDescription = 'West';
        } else if (mode === 'handoff') {
          pair.east.agent.handoffs = [
            new Agent({ name: 'Support', model: new ScriptedModel() }),
          ];
        } else {
          pair.east.agent.instructions = 'East';
          pair.west.agent.instructions = 'West';
        }
        if (mode === 'guardrail' || mode === 'one guardrail') {
          class CountingGuardrail {
            name = 'count';
            calls = 0;
            runInParallel = false;
            execute = async () => {
              this.calls++;
              return { tripwireTriggered: false, outputInfo: null };
            };
          }
          pair.east.agent.inputGuardrails = [new CountingGuardrail()];
          if (mode === 'guardrail')
            pair.west.agent.inputGuardrails = [new CountingGuardrail()];
        }
        const confirmExecution = vi.fn(async () => 'ok');
        const confirm = tool({
          name: 'confirm',
          description: 'Confirm',
          parameters: z.object({}),
          needsApproval: true,
          execute: confirmExecution,
        });
        if (searched) {
          pair.manager.tools.push(
            searchTool(async () => {
              if (flattened)
                return toolNamespace({
                  name: 'crm',
                  description: 'CRM',
                  tools: [confirm],
                });
              if (searchedConfirm) return confirm;
              if (mode === 'empty search' || fifo || repeated) return [];
              return pair.west.agent.asTool({
                toolName: 'unused',
                toolDescription: 'Unused',
              });
            }),
          );
        }
        if (!searchedConfirm) pair.manager.tools.push(confirm);
        const east = pair.manager.tools[reverse ? 1 : 0];
        if (deferred) {
          pair.manager.tools.push(
            searchTool(async () =>
              tool({
                name: 'east',
                description: 'Unused deferred function',
                parameters: z.object({}),
                deferLoading: true,
                execute: async () => 'unused',
              }),
            ),
          );
        }
        if (
          explicit ||
          mode === 'search before call' ||
          (replay && !deferred) ||
          mode === 'search after call'
        ) {
          pair.manager.tools.push(searchTool(async () => east));
        }
        let entry = pair.manager;
        if (routedConfirm) {
          // A previous handoff and the current local request can be identical.
          const id = mode === 'same confirmation ID' ? 'local' : 'earlier';
          entry = new Agent({
            name: 'Router',
            model: new ScriptedModel([[call('confirm', id)]]),
            handoffs: [handoff(pair.manager, { toolNameOverride: 'confirm' })],
          });
        } else if (
          mode === 'router search' ||
          aroundSearch ||
          mode === 'ignored handoff' ||
          ignoredConfirm
        ) {
          const ignored = mode === 'ignored handoff' || ignoredConfirm;
          const routerModel = new ScriptedModel();
          if (!ignored) routerModel.enqueue([searchAndDelegate()[0]]);
          routerModel.enqueue([
            call('transfer', 'route'),
            ...(ignoredConfirm
              ? [call('confirm', 'local')]
              : ignored
                ? [call('other', 'ignored')]
                : []),
          ]);
          entry = new Agent({
            name: 'Router',
            model: routerModel,
            tools: ignored ? [] : [searchTool(async () => east)],
            handoffs: [
              handoff(pair.manager, { toolNameOverride: 'transfer' }),
              handoff(new Agent({ name: 'Idle', model: new ScriptedModel() }), {
                toolNameOverride: ignoredConfirm ? 'confirm' : 'other',
              }),
            ],
          });
          if (mode === 'ignored handoff') {
            // Another agent discovered a function named like the ignored handoff.
            entry = new Agent({
              name: 'Entry',
              model: new ScriptedModel([
                [searchAndDelegate()[0]],
                // Only the next response selects the identical transfer.
                [call('route', 'enter'), call('transfer', 'route')],
              ]),
              tools: [
                searchTool(async () =>
                  tool({
                    name: 'other',
                    description: 'Other',
                    parameters: z.object({}),
                    execute: async () => 'unused',
                  }),
                ),
              ],
              handoffs: [
                handoff(entry, { toolNameOverride: 'route' }),
                handoff(
                  new Agent({ name: 'Unused', model: new ScriptedModel() }),
                  { toolNameOverride: 'transfer' },
                ),
              ],
            });
          }
        }
        if (pendingHandoff)
          pair.manager.handoffs = [
            handoff(
              new Agent({
                name: 'Finish',
                model: new ScriptedModel([[message('Transferred')]]),
              }),
              { toolNameOverride: 'finish' },
            ),
          ];
        return { ...pair, entry, confirmExecution };
      }
      const invoke = (name: string, callId: string) =>
        functionCall(name, { input: 'Start' }, { callId });
      const live = graph(false);
      live.model.enqueue(
        [
          ...(deferred || explicit || mode === 'search before call'
            ? [searchAndDelegate()[0]]
            : []),
          invoke('east', 'first'),
          ...(mode === 'completed replay' || mode === 'search after call'
            ? [searchAndDelegate()[0]]
            : []),
          ...(explicit
            ? [
                {
                  type: 'tool_search_output' as const,
                  id: 'result',
                  status: 'completed' as const,
                  providerData: { execution: 'client', call_id: 'lookup' },
                  tools: [{ type: 'function' as const, name: 'east' }],
                },
              ]
            : []),
        ],
        ...(aroundSearch
          ? [[invoke('east', 'first'), searchAndDelegate()[0]]]
          : []),
        ...(replay ? [[invoke('east', 'first')]] : []),
        ...(repeated ? [[{ ...searchAndDelegate()[0], id: 'earlier' }]] : []),
        ...(mixed ? [[searchAndDelegate()[0]]] : []),
        [
          ...(fifo
            ? [
                {
                  type: 'tool_search_call' as const,
                  id: 'search',
                  execution: 'client' as const,
                  status: 'completed' as const,
                  arguments: {},
                },
                {
                  type: 'tool_search_output' as const,
                  id: 'result',
                  execution: 'client' as const,
                  status: 'completed' as const,
                  tools: [],
                },
              ]
            : searched && !mixed
              ? [searchAndDelegate()[0]]
              : []),
          ...(pendingHandoff ? [call('finish', 'finish')] : []),
          call(flattened ? 'crm.confirm' : 'confirm', 'local'),
          ...(mixed || mode === 'repeated confirmation'
            ? [
                functionCall(
                  'confirm',
                  {},
                  {
                    callId: 'local',
                    id: 'duplicate',
                    ...(mixed ? { namespace: 'crm' } : {}),
                  },
                ),
              ]
            : []),
        ],
      );
      live.east.model.enqueue(
        [call(book('east'), 'inner')],
        [message('Booked')],
      );
      const paused = await runner.run(live.entry, 'Start');
      paused.state.approve(paused.interruptions[0], { alwaysApprove: true });
      const local = await runner.run(live.entry, paused.state);
      expect(live.east.execute).toHaveBeenCalledOnce();
      expect(local.interruptions).toHaveLength(1);
      expect(local.interruptions[0].agent).toBe(live.manager);
      const fresh = graph(true);
      const restore = RunState.fromString(fresh.entry, local.state.toString());
      if (
        mode === 'guardrail' ||
        mode === 'search before call' ||
        mode === 'overlapping tool order'
      ) {
        await expect(restore).rejects.toThrow(/ambiguous nested approval/i);
        return;
      }
      const state = await restore;
      state.approve(state.getInterruptions()[0]);
      fresh.model.enqueue(
        [invoke('east', 'again')],
        [invoke('west', 'separate')],
      );
      fresh.east.model.enqueue(
        [call(book('east'), 'another')],
        [message('Booked')],
      );
      fresh.west.model.enqueue([call(book('west'), 'other')]);
      const next = await runner.run(fresh.entry, state);
      expect(fresh.confirmExecution).toHaveBeenCalledOnce();
      if (pendingHandoff) {
        expect(next.finalOutput).toBe('Transferred');
        expect(fresh.east.execute).not.toHaveBeenCalled();
        expect(fresh.west.execute).not.toHaveBeenCalled();
        return;
      }
      expect(next.interruptions).toHaveLength(1);
      expect(next.interruptions[0].agent).toBe(fresh.west.agent);
      expect(fresh.east.execute).toHaveBeenCalledOnce();
      expect(fresh.west.execute).not.toHaveBeenCalled();
    },
  );

  it.each(['legacy', 'disabled on resume', 'disabled alternative', 'tied'])(
    'requires an identifiable fixed recipient (%s)',
    async (mode) => {
      function graph(enabled = true) {
        const { manager, model, dinner } = createGraph();
        const selected = specialist();
        const idle = specialist();
        dinner.agent.name = 'Intermediate';
        dinner.agent.handoffs = [
          handoff(selected.agent, {
            toolNameOverride: 'transfer',
            isEnabled: enabled,
          }),
          handoff(
            idle.agent,
            mode === 'tied'
              ? { toolNameOverride: 'transfer', isEnabled: false }
              : { toolNameOverride: 'other' },
          ),
        ];
        if (mode === 'disabled alternative') {
          dinner.agent.handoffs.push(
            handoff(idle.agent, {
              toolNameOverride: 'transfer',
              isEnabled: false,
            }),
          );
        }
        return { manager, model, dinner, selected, idle };
      }
      const live = graph();
      live.model.enqueue([bookingCall('dinner')]);
      live.dinner.model.enqueue([call('transfer', 'transfer')]);
      live.selected.model.enqueue([call('book', 'shared')]);
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(live.manager, 'Start');
      const saved = JSON.parse(paused.state.toString());
      if (mode === 'legacy')
        delete saved.currentStep.data.interruptions[0].agent.identity;
      const fresh = graph(mode !== 'disabled on resume');
      const restore = RunState.fromString(fresh.manager, JSON.stringify(saved));
      if (mode === 'tied') {
        // A disabled peer with no independent route is indistinguishable
        // from the original recipient after an enablement change.
        await expect(restore).rejects.toThrow(/ambiguous nested approval/i);
        expect(fresh.selected.execute).not.toHaveBeenCalled();
        expect(fresh.idle.execute).not.toHaveBeenCalled();
        return;
      }
      const state = await restore;
      const [request] = state.getInterruptions();
      expect(request.agent).toBe(fresh.selected.agent);
      state.approve(request);
      fresh.selected.model.enqueue([message('Booked')]);
      fresh.model.enqueue([message('Done')]);
      const done = await runner.run(fresh.manager, state);
      expect(done.finalOutput).toBe('Done');
      expect(fresh.selected.execute).toHaveBeenCalledOnce();
      expect(fresh.idle.execute).not.toHaveBeenCalled();
    },
  );

  it('keeps parallel calls distinct when the saved child states are identical', async () => {
    const { manager, model, dinner } = createGraph();
    dinner.agent.name = 'Intermediate';
    const relay = specialist();
    const other = specialist();
    const approved = specialist();
    const denied = specialist();
    approved.agent.name = denied.agent.name = 'Leaf';
    relay.agent.tools = [
      approved.agent.asTool({ toolName: 'first', toolDescription: 'First' }),
      denied.agent.asTool({ toolName: 'second', toolDescription: 'Second' }),
    ];
    dinner.agent.handoffs = [
      handoff(relay.agent, { toolNameOverride: 'transfer' }),
      handoff(other.agent, { toolNameOverride: 'other' }),
    ];
    model.enqueue([bookingCall('dinner')], [message('Done')]);
    dinner.model.enqueue([call('transfer', 'transfer')]);
    relay.model.enqueue(
      ['first', 'second'].map((name) =>
        functionCall(name, { input: 'same' }, { callId: name }),
      ),
      [message('Done')],
    );
    for (const leaf of [approved, denied])
      leaf.model.enqueue([call('book', 'shared')], [message('Done')]);
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(manager, 'Start');
    const saved = paused.state.toString();
    const [inner] = Object.values<string>(
      JSON.parse(saved).pendingAgentToolRuns,
    );
    const children = Object.values(JSON.parse(inner).pendingAgentToolRuns);
    expect(children).toHaveLength(2);
    expect(children[0]).toBe(children[1]);
    const restored = await RunState.fromString(manager, saved);
    const requests = restored.getInterruptions();
    restored.approve(
      requests.find((request) => request.agent === approved.agent)!,
    );
    restored.reject(
      requests.find((request) => request.agent === denied.agent)!,
    );
    const result = await runner.run(manager, restored);
    expect(result.finalOutput).toBe('Done');
    expect(approved.execute).toHaveBeenCalledOnce();
    expect(denied.execute).not.toHaveBeenCalled();
  });

  it.each(['parent', 'child'])(
    'resumes a legacy shell approval with an idle namespace on the %s',
    async (location) => {
      const runner = new Runner({ tracingDisabled: true });
      const { manager, model, dinner } = createGraph();
      const shell = new FakeShell();
      const child = new Agent({
        name: dinner.agent.name,
        model: new ScriptedModel([
          [
            {
              type: 'shell_call',
              callId: 'local',
              action: { commands: ['echo local'] },
            },
          ],
          [message('Done')],
        ]),
        tools: [shellTool({ shell, needsApproval: true })],
      });
      if (location === 'child') child.tools.push(...manager.tools.splice(0));
      manager.tools.push(
        child.asTool({ toolName: 'plain', toolDescription: 'Plain booking' }),
      );
      model.enqueue(
        [functionCall('plain', { input: 'book' }, { callId: 'plain' })],
        [message('Done')],
      );
      const paused = await runner.run(manager, 'Start');
      const legacy = JSON.parse(paused.state.toString());
      delete legacy.currentStep.data.interruptions[0].agent.identity;
      const restored = await RunState.fromString(
        manager,
        JSON.stringify(legacy),
      );
      const [request] = restored.getInterruptions();
      expect(request.agent).toBe(child);
      restored.approve(request);
      const done = await runner.run(manager, restored);
      expect(done.finalOutput).toBe('Done');
      expect(shell.calls).toHaveLength(1);
      expect(dinner.model.calls).toHaveLength(0);
    },
  );

  it('preserves existing handoff identities when a namespaced agent name matches a generated suffix', async () => {
    const first = new Agent({ name: 'Billing', instructions: 'A' });
    const second = new Agent({ name: 'Billing', instructions: 'B' });
    const specialist = new Agent({ name: 'Billing#2' });
    const idle = new Agent({ name: 'Idle' });
    first.tools.push(
      idle.asTool({ toolName: 'idle', toolDescription: 'Unused' }),
    );
    const manager = new Agent({
      name: 'Manager',
      handoffs: [first, second],
      tools: toolNamespace({
        name: 'agents',
        description: 'Specialists',
        tools: [
          specialist.asTool({
            toolName: 'specialist',
            toolDescription: 'Billing',
          }),
        ],
      }),
    });
    const state = new RunState(new RunContext(), 'start', manager, 3);
    state.setCurrentAgent(second);
    const saved = state.toString();
    // v0.25.0 assigned this identity before namespaced tools joined the graph.
    expect(JSON.parse(saved).currentAgent).toEqual({
      name: 'Billing',
      identity: 'Billing#2',
    });
    expect((await RunState.fromString(manager, saved)).currentAgent).toBe(
      second,
    );
    state.setCurrentAgent(specialist);
    expect(
      (await RunState.fromString(manager, state.toString())).currentAgent,
    ).toBe(specialist);
  });

  it('preserves existing identities when a custom handoff adds a namesake', async () => {
    const existing = new Agent({ name: 'Booking' });
    const extra = new Agent({ name: 'Booking' });
    const route = handoff(new Agent({ name: 'Support' })).clone({
      onInvokeHandoff: () => extra,
    });
    const root = new Agent({
      name: 'Desk',
      handoffs: [route],
      tools: toolNamespace({
        name: 'team',
        description: 'Team',
        tools: [existing.asTool({ toolName: 'book', toolDescription: 'Book' })],
      }),
    });
    const state = new RunState(new RunContext(), 'start', root, 3);
    state.setCurrentAgent(existing);
    const before = state.toString();
    route.targetAgents = [existing, extra];
    expect((await RunState.fromString(root, before)).currentAgent).toBe(
      existing,
    );
    state.setCurrentAgent(extra);
    const saved = state.toString();
    route.targetAgents = [extra, existing];
    expect((await RunState.fromString(root, saved)).currentAgent).toBe(extra);
    route.targetAgents = [];
    await expect(RunState.fromString(root, saved)).rejects.toThrow(
      /Agent identity .* not found/,
    );
  });

  it('reads name-only checkpoints when a namespaced agent shares the original name', async () => {
    const snapshot = readFileSync(
      new URL(
        './fixtures/run-state/historical/v1.9-minimal.json',
        import.meta.url,
      ),
      'utf8',
    );
    const nested = new Agent({ name: 'HistoricalAgent' });
    const root = new Agent({
      name: 'HistoricalAgent',
      tools: toolNamespace({
        name: 'agents',
        description: 'Specialists',
        tools: [
          nested.asTool({ toolName: 'nested', toolDescription: 'Nested' }),
        ],
      }),
    });
    expect((await RunState.fromString(root, snapshot)).currentAgent).toBe(root);
  });

  it.each(['before', 'during'])(
    'preserves a revoked shell default granted %s delegation',
    async (timing) => {
      const shell = new FakeShell();
      const local = (callId: string) => ({
        type: 'shell_call' as const,
        callId,
        action: { commands: ['echo local'] },
      });
      const { manager, model, dinner } = createGraph();
      const earlier = timing === 'before';
      const delegate = functionCall(
        'delegate',
        { input: 'book' },
        { callId: 'outer' },
      );
      const parent = new Agent({
        name: 'Parent',
        tools: [
          shellTool({ shell, needsApproval: true }),
          manager.asTool({ toolName: 'delegate', toolDescription: 'Delegate' }),
        ],
        model: new ScriptedModel([
          ...(earlier
            ? [[local('first')], [delegate]]
            : [[delegate, local('first')]]),
          [local('fresh')],
          [message('Done')],
        ]),
      });
      model.enqueue([bookingCall('dinner')], [message('Booked')]);
      dinner.model.enqueue([call('book', 'inner')], [message('Booked')]);
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(parent, 'start');
      const grant = first.interruptions.find((item) => item.agent === parent)!;
      first.state.approve(grant, { alwaysApprove: true });
      const paused = earlier ? await runner.run(parent, first.state) : first;
      const expectedCalls = earlier ? 1 : 0;
      expect(shell.calls).toHaveLength(expectedCalls);
      const restored = await RunState.fromString(
        parent,
        paused.state.toString(),
      );
      restored.reject(grant, {
        alwaysReject: true,
        message: 'Shell approval revoked',
      });
      restored.approve(
        restored
          .getInterruptions()
          .find((item) => item.agent === dinner.agent)!,
      );
      const result = await runner.run(parent, restored);
      expect(result.finalOutput).toBe('Done');
      expect(dinner.execute).toHaveBeenCalledOnce();
      expect(result.interruptions).toHaveLength(0);
      expect(shell.calls).toHaveLength(expectedCalls);
      expect(result.state._context.getRejectionMessage('shell', 'fresh')).toBe(
        'Shell approval revoked',
      );
    },
  );

  it.each([
    { roundTrip: false, cooperativeCancellation: false, context: 'shared' },
    { roundTrip: true, cooperativeCancellation: false, context: 'shared' },
    { roundTrip: false, cooperativeCancellation: true, context: 'shared' },
    { roundTrip: true, cooperativeCancellation: false, context: 'wrapped' },
    { roundTrip: true, cooperativeCancellation: false, context: 'dedicated' },
  ])(
    'keeps a current permanent rejection after nested resume (round trip: $roundTrip, cooperative: $cooperativeCancellation, context: $context)',
    async ({ roundTrip, cooperativeCancellation, context }) => {
      const wrapped = context === 'wrapped';
      const execute = vi.fn(async () => 'executed');
      const protectedTool = tool({
        name: 'protected_tool',
        description: 'Run a protected function',
        parameters: z.object({}),
        needsApproval: true,
        execute,
      });
      const checkpoint = tool({
        name: 'checkpoint',
        description: 'Pause the nested run',
        parameters: z.object({}),
        needsApproval: true,
        execute: async () => 'continued',
      });
      const nestedModel = new ScriptedModel([
        [call('protected_tool', 'initial')],
        [call('checkpoint', 'pause')],
        [call('protected_tool', 'fresh')],
        [message('Nested done')],
      ]);
      const nested = new Agent({
        name: 'Nested',
        model: nestedModel,
        tools: [
          ...toolNamespace({
            name: 'secure',
            description: 'Protected functions',
            tools: [protectedTool],
          }),
          checkpoint,
        ],
      });
      const manager = new Agent({
        name: 'Manager',
        model: new ScriptedModel([
          [
            {
              ...call('nested', 'outer'),
              arguments: JSON.stringify({ input: 'start' }),
            },
          ],
          [message('Outer done')],
        ]),
        tools: [
          nested.asTool({
            toolName: 'nested',
            toolDescription: 'Nested',
            runOptions:
              context === 'dedicated'
                ? { context: new RunContext() }
                : undefined,
          }),
        ],
      });
      const outer = wrapped ? wrapManager(manager) : manager;
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(outer, 'start', {
        cooperativeCancellation,
      });
      expect(first.interruptions).toHaveLength(1);
      const grant = first.interruptions[0];
      first.state.approve(grant, { alwaysApprove: true });
      const paused = await runner.run(outer, first.state, {
        cooperativeCancellation,
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(paused.interruptions).toHaveLength(1);
      const current = roundTrip
        ? await RunState.fromString<undefined, typeof outer>(
            outer,
            paused.state.toString(),
          )
        : paused.state;
      current.reject(grant, { alwaysReject: true, message: 'Grant revoked' });
      current.approve(current.getInterruptions()[0]);
      const resumed = await runner.run(outer, current, {
        cooperativeCancellation,
      });
      expect(resumed.finalOutput).toBe(wrapped ? 'Done' : 'Outer done');
      expect(resumed.interruptions).toHaveLength(0);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(nestedModel.lastCall?.request.input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'function_call_result',
            callId: 'fresh',
            output: expect.objectContaining({ text: 'Grant revoked' }),
          }),
        ]),
      );
    },
  );

  it('keeps a current exact denial when a nested pending call also set a saved default', async () => {
    const executed: string[] = [];
    const protectedTool = tool({
      name: 'protected_tool',
      description: 'Protected nested call',
      parameters: z.object({ value: z.string() }),
      needsApproval: true,
      execute: async ({ value }) => {
        executed.push(value);
        return value;
      },
    });
    const protectedCall = (id: string) =>
      functionCall('protected_tool', { value: id }, { callId: id });
    const nested = new Agent({
      name: 'Nested exact authority',
      tools: [protectedTool],
      model: new ScriptedModel([
        [protectedCall('a'), protectedCall('b')],
        [protectedCall('future')],
        [message('Nested done')],
      ]),
    });
    const outer = new Agent({
      name: 'Outer exact authority',
      tools: [nested.asTool({ toolName: 'nested', toolDescription: 'Nested' })],
      model: new ScriptedModel([
        [functionCall('nested', { input: 'start' }, { callId: 'outer' })],
        [message('Outer done')],
      ]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(outer, 'start');
    const [a, b] = paused.interruptions;
    expect(paused.interruptions).toHaveLength(2);
    paused.state.approve(a);
    paused.state.approve(b, { alwaysApprove: true });
    const current = new RunContext();
    current.rejectTool(b, { message: 'Current exact denial' });
    const restored = await RunState.fromStringWithContext(
      outer,
      paused.state.toString(),
      current,
      { contextStrategy: 'merge' },
    );
    const resumed = await runner.run(outer, restored);
    expect(resumed.finalOutput).toBe('Outer done');
    expect(resumed.interruptions).toEqual([]);
    expect(executed).toEqual(['a', 'future']);
  });

  it.each(['display-only', 'JSON string'] as const)(
    'handles a %s result before publishing a second nested approval',
    async (representation) => {
      const result =
        representation === 'display-only' ? new Uint8Array([1]) : 'retained';
      const read = vi.fn(async () => result);
      const approve = vi.fn(async () => 'approved');
      const nestedModel = new ScriptedModel([
        [call('approve', 'first')],
        [call('read', 'result'), call('approve', 'second')],
      ]);
      const seen: unknown[][] = [];
      const nested = new Agent({
        name: 'Nested',
        model: nestedModel,
        tools: [
          tool({
            name: 'read',
            description: '',
            parameters: z.object({}),
            execute: read,
          }),
          tool({
            name: 'approve',
            description: '',
            parameters: z.object({}),
            needsApproval: true,
            execute: approve,
          }),
        ],
        toolUseBehavior: (_context, results) => {
          seen.push(
            results
              .filter((item) => item.type === 'function_output')
              .map((item) => item.output),
          );
          return results.length === 1
            ? { isFinalOutput: false, isInterrupted: undefined }
            : {
                isFinalOutput: true,
                isInterrupted: undefined,
                finalOutput: 'nested done',
              };
        },
      });
      const parent = new Agent({
        name: 'Parent',
        model: new ScriptedModel([
          [functionCall('nested', { input: 'work' }, { callId: 'outer' })],
          [message('Parent done')],
        ]),
        tools: [
          nested.asTool({ toolName: 'nested', toolDescription: 'Nested' }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(parent, 'start');
      paused.state.approve(paused.interruptions[0]);
      const toolEnd = vi.fn();
      parent.on('agent_tool_end', toolEnd);
      const resume = runner.run(parent, paused.state);
      if (representation === 'display-only') {
        const error = await resume.catch((error: unknown) => error);
        expect(error).toBeInstanceOf(ToolCallError);
        if (!(error instanceof ToolCallError)) throw error;
        expect(error.error).toBeInstanceOf(UserError);
        expect(error.message).toMatch(
          /Return a JSON-compatible value from the child tool/,
        );
        expect(toolEnd).toHaveBeenCalledTimes(1);
        expect(toolEnd.mock.calls[0][2]).toContain('Cannot request approval');
        expect(error.state?.getInterruptions()).not.toContainEqual(
          expect.objectContaining({
            rawItem: expect.objectContaining({ callId: 'second' }),
          }),
        );
        const childCheckpoint = error.state!.getPendingAgentToolRun(
          'nested',
          'outer',
        )!;
        const child = await RunState.fromString(nested, childCheckpoint);
        expect(child.getInterruptions()[0].rawItem).toMatchObject({
          callId: 'second',
        });
        expect(approve).toHaveBeenCalledTimes(1);
        expect(seen).toEqual([['approved']]);
      } else {
        const next = await resume;
        expect(next.interruptions[0].rawItem).toMatchObject({
          callId: 'second',
        });
        next.state.approve(next.interruptions[0]);
        const completed = await runner.run(parent, next.state);
        expect(completed.finalOutput).toBe('Parent done');
        expect(approve).toHaveBeenCalledTimes(2);
        expect(seen).toEqual([['approved'], ['retained', 'approved']]);
      }
      expect(read).toHaveBeenCalledTimes(1);
      expect(nestedModel.calls).toHaveLength(2);
    },
  );

  it.each(['merge', 'replace', 'current approval'] as const)(
    'restores saved decisions with %s semantics',
    async (strategy) => {
      const execute = vi.fn(async () => 'executed');
      const protectedTool = tool({
        name: 'protected_tool',
        description: 'Run a protected function',
        parameters: z.object({}),
        needsApproval: true,
        execute,
      });
      const checkpoint = tool({
        name: 'checkpoint',
        description: 'Pause the nested run',
        parameters: z.object({}),
        needsApproval: true,
        execute: async () => 'continued',
      });
      const agent = new Agent({
        name: 'Worker',
        model: new ScriptedModel([
          [call('protected_tool', 'initial')],
          [call('checkpoint', 'pause')],
          [call('protected_tool', 'fresh')],
          [message('Done')],
        ]),
        tools: [
          ...toolNamespace({
            name: 'secure',
            description: 'Protected functions',
            tools: [protectedTool],
          }),
          checkpoint,
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(agent, 'start');
      const decision = first.interruptions[0];
      if (strategy === 'current approval') {
        first.state.reject(decision, {
          alwaysReject: true,
          message: 'Old rejection',
        });
      } else {
        first.state.approve(decision, { alwaysApprove: true });
      }
      const paused = await runner.run(agent, first.state);
      expect(paused.interruptions).toHaveLength(1);
      const context = new RunContext();
      if (strategy === 'current approval') {
        context.approveTool(decision, { alwaysApprove: true });
      }
      const restored = await RunState.fromStringWithContext(
        agent,
        paused.state.toString(),
        context,
        { contextStrategy: strategy === 'replace' ? 'replace' : 'merge' },
      );
      restored.approve(restored.getInterruptions()[0]);
      const resumed = await runner.run(agent, restored);
      if (strategy === 'replace') {
        expect(resumed.interruptions).toHaveLength(1);
        expect(resumed.interruptions[0].rawItem).toMatchObject({
          callId: 'fresh',
        });
        expect(execute).toHaveBeenCalledTimes(1);
      } else {
        expect(resumed.finalOutput).toBe('Done');
        expect(resumed.interruptions).toHaveLength(0);
        expect(execute).toHaveBeenCalledTimes(strategy === 'merge' ? 2 : 1);
      }
      // The saved decision belongs to Worker, even when another owner exposes
      // the same qualified function and reuses the model's call id.
      const other = new Agent({
        name: 'Other worker',
        model: new ScriptedModel([[call('protected_tool', 'fresh')]]),
        tools: agent.tools,
      });
      const otherResult = await runner.run(other, 'start', { context });
      expect(otherResult.interruptions).toHaveLength(1);
    },
  );
});
