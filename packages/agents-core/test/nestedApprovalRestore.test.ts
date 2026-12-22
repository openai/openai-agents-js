import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { removeAllTools } from '../src/extensions';
import { FakeShell } from './stubs';
import {
  Agent,
  handoff,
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

  function createGraph() {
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

  it('uses the pending invocation to identify a mixed registration', async () => {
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
      return result;
    }

    const runner = new Runner({ tracingDisabled: true });
    const start = graph();
    start.model.enqueue([bookingCall('dinner')]);
    start.dinner.model.enqueue([call('book', 'inner')]);
    const first = await runner.run(start.manager, 'Start');
    const fresh = graph();
    fresh.manager.tools.reverse();
    const restored = await RunState.fromString(
      fresh.manager,
      first.state.toString(),
    );
    const [request] = restored.getInterruptions();
    expect(request.agent).toBe(fresh.dinner.agent);
    restored.approve(request);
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
  });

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
      const state = await RunState.fromString(
        fresh.manager,
        paused.state.toString(),
      );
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
      if (route === 'ambiguous' || indistinguishable) {
        expect(fresh.first.model.calls).toHaveLength(0);
        expect(result.newItems).toContainEqual(
          expect.objectContaining({
            type: 'tool_call_output_item',
            output: 'An error occurred while running the tool.',
          }),
        );
      } else {
        expect(fresh.first.model.calls).toHaveLength(1);
      }
    },
  );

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
    const selected = leaf('B', approved);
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

  it('uses the recorded fixed recipient after rebuilding a legacy graph', async () => {
    function graph() {
      const { manager, model, dinner } = createGraph();
      const selected = specialist();
      const idle = specialist();
      dinner.agent.name = 'Intermediate';
      dinner.agent.handoffs = [
        handoff(selected.agent, { toolNameOverride: 'transfer' }),
        handoff(idle.agent, { toolNameOverride: 'other' }),
      ];
      return { manager, model, dinner, selected, idle };
    }
    const live = graph();
    live.model.enqueue([bookingCall('dinner')]);
    live.dinner.model.enqueue([call('transfer', 'transfer')]);
    live.selected.model.enqueue([call('book', 'shared')]);
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(live.manager, 'Start');
    const legacy = JSON.parse(paused.state.toString());
    delete legacy.currentStep.data.interruptions[0].agent.identity;
    const fresh = graph();
    const state = await RunState.fromString(
      fresh.manager,
      JSON.stringify(legacy),
    );
    const [request] = state.getInterruptions();
    expect(request.agent).toBe(fresh.selected.agent);
    state.approve(request);
    fresh.selected.model.enqueue([message('Booked')]);
    fresh.model.enqueue([message('Done')]);
    const done = await runner.run(fresh.manager, state);
    expect(done.finalOutput).toBe('Done');
    expect(fresh.selected.execute).toHaveBeenCalledOnce();
    expect(fresh.idle.execute).not.toHaveBeenCalled();
  });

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

  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])(
    'keeps a current permanent rejection after nested resume (round trip: %s, cooperative: %s)',
    async (roundTrip, cooperativeCancellation) => {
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
      const outer = new Agent({
        name: 'Outer',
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
          nested.asTool({ toolName: 'nested', toolDescription: 'Nested' }),
        ],
      });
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
      expect(resumed.finalOutput).toBe('Outer done');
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
