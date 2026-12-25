import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  Runner,
  Usage,
  computerTool,
  tool,
  type ComputerTool,
  RunContext,
  RunState,
  type Session,
  ToolTimeoutError,
  type RunItem,
  type Computer,
} from '../src';
import {
  ScriptedModel,
  functionCall,
  modelResponder,
  modelResponse,
} from '../src/testing';
import { FakeComputer, fakeModelMessage } from './stubs';

function computerCall(text: string) {
  return {
    type: 'computer_call',
    callId: `call-${text}`,
    status: 'completed',
    action: { type: 'type', text },
  } as const;
}

function actionResponse(text: string) {
  return modelResponse({
    usage: new Usage(),
    output: [computerCall(text)],
  });
}

function expectScreenshot(result: { newItems: RunItem[] }, data: string) {
  const item = result.newItems.find(
    (item) => item.rawItem.type === 'computer_call_result',
  );
  expect(item?.rawItem).toMatchObject({
    output: {
      type: 'computer_screenshot',
      data: `data:image/png;base64,${data}`,
    },
  });
}

describe('computer initializer isolation through Runner', () => {
  it('keeps parallel agent tools with a shared context on independent computers', async () => {
    let bothStarted!: () => void;
    const ready = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    let firstFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      firstFinished = resolve;
    });
    const created: FakeComputer[] = [];
    const disposed: Computer[] = [];
    const contexts = new Set<RunContext>();
    const actions: Array<[Computer, string]> = [];
    const shared = computerTool({
      computer: {
        async create({ runContext }) {
          contexts.add(runContext);
          const computer = new FakeComputer();
          computer.type = async (text) => {
            actions.push([computer, text]);
          };
          created.push(computer);
          if (created.length === 2) bothStarted();
          await ready;
          return computer;
        },
        dispose({ computer }) {
          disposed.push(computer);
          firstFinished();
        },
      },
    });
    const children = ['first', 'second'].map((name) =>
      new Agent({
        name,
        tools: [shared],
        model: new ScriptedModel([
          modelResponder(async () => {
            if (name === 'second') await finished;
            return actionResponse(name).response;
          }),
          [fakeModelMessage('done')],
        ]),
      }).asTool({ toolName: name, toolDescription: name }),
    );
    const parent = new Agent({
      name: 'Parent',
      tools: children,
      model: new ScriptedModel([
        children.map(({ name }) =>
          functionCall(name, { input: name }, { callId: name + '-call' }),
        ),
        [fakeModelMessage('done')],
      ]),
    });

    const result = await new Runner({ tracingDisabled: true }).run(
      parent,
      'act',
    );

    expect(contexts.size).toBe(1);
    expect(contexts.has(result.runContext)).toBe(true);
    expect(created).toHaveLength(2);
    expect(actions.map(([, text]) => text)).toEqual(['first', 'second']);
    expect(disposed).toHaveLength(2);
    expect(disposed[0]).toBe(actions[0][0]);
    expect(disposed[1]).toBe(actions[1][0]);
    expect(disposed[0]).not.toBe(disposed[1]);
  });

  it('checkpoints a paused action without another live computer', async () => {
    const first = new FakeComputer();
    const type = vi.spyOn(first, 'type');
    const second = Object.assign(new FakeComputer(), {
      label: 'other-live-computer',
    });
    const create = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const observed: unknown[] = [];
    const agent = new Agent({
      name: 'Computer',
      tools: [
        computerTool({
          computer: create,
          needsApproval: true,
          customDataExtractor: ({ tool }) => {
            observed.push(tool.computer);
            return {};
          },
        }),
      ],
      model: new ScriptedModel([
        actionResponse('one'),
        actionResponse('two'),
        [fakeModelMessage('done')],
        [fakeModelMessage('done')],
      ]),
    });
    const runner = new Runner({ tracingDisabled: true });
    runner.on('agent_tool_start', (_ctx, _agent, tool) => {
      if (tool.type === 'computer') observed.push(tool.computer);
    });
    runner.on('agent_tool_end', (_ctx, _agent, tool) => {
      if (tool.type === 'computer') observed.push(tool.computer);
    });
    const context = new RunContext();
    const a = await runner.run(agent, 'first', { context });
    const b = await runner.run(agent, 'second', { context });
    expect(a.state.toString()).not.toContain('other-live-computer');
    a.state.approve(a.interruptions[0]);
    await runner.run(agent, a.state);
    expect(type).toHaveBeenCalledExactlyOnceWith('one', context);
    b.state.approve(b.interruptions[0]);
    await runner.run(agent, b.state);
    expect(create).toHaveBeenCalledTimes(2);
    expect(observed).toEqual([first, first, first, second, second, second]);
  });

  it('honors inherited safety checks on a direct provider tool', async () => {
    const computer = new FakeComputer();
    const type = vi.spyOn(computer, 'type');
    const screenshot = vi.spyOn(computer, 'screenshot');
    class CheckedTool implements ComputerTool {
      type = 'computer' as const;
      name = 'computer_use_preview';
      #computer: ComputerTool['computer'] = { create: () => computer };
      get computer() {
        return this.#computer;
      }
      set computer(value: ComputerTool['computer']) {
        this.#computer = value;
      }
      async needsApproval() {
        return false;
      }
      async onSafetyCheck() {
        return false as const;
      }
    }
    const agent = new Agent({
      name: 'Computer',
      tools: [new CheckedTool()],
      model: new ScriptedModel([
        [
          {
            type: 'computer_call',
            status: 'completed',
            callId: 'check',
            action: { type: 'type', text: 'blocked' },
            providerData: {
              pending_safety_checks: [
                { id: 'check-1', code: 'sensitive_domain' },
              ],
            },
          },
        ],
        [fakeModelMessage('done')],
      ]),
    });
    const runner = new Runner({
      tracingDisabled: true,
      toolErrorFormatter: () => 'declined',
    });
    const result = await runner.run(agent, 'act');
    expect(type).not.toHaveBeenCalled();
    expect(screenshot).not.toHaveBeenCalled();
    const output = result.newItems.find(
      (item) => item.rawItem.type === 'computer_call_result',
    );
    expect(output?.rawItem).toMatchObject({
      output: {
        providerData: { approvalStatus: 'rejected', message: 'declined' },
      },
    });
  });

  it.each([false, true])(
    'discards an unpublished child before retry (retry creation fails: %s)',
    async (failRetry) => {
      const create = vi.fn(() => new FakeComputer());
      if (failRetry) {
        create
          .mockImplementationOnce(() => new FakeComputer())
          .mockImplementationOnce(() => {
            throw new Error('retry failed');
          });
      }
      const dispose = vi.fn();
      const child = new Agent({
        name: 'Child',
        tools: [
          computerTool({ computer: { create, dispose }, needsApproval: true }),
        ],
        model: new ScriptedModel([
          actionResponse('first'),
          actionResponse('retry'),
          [fakeModelMessage('done')],
        ]),
      }).asTool({
        toolName: 'child',
        toolDescription: 'Act',
        needsApproval: true,
      });
      child.customDataExtractor = vi
        .fn()
        .mockRejectedValueOnce(new Error('output failed'))
        .mockResolvedValue({});
      const parent = new Agent({
        name: 'Parent',
        tools: [child],
        model: new ScriptedModel([
          [functionCall('child', { input: 'act' }, { callId: 'outer' })],
          [fakeModelMessage('done')],
        ]),
      });
      const runner = new Runner({ tracingDisabled: true });
      const outer = await runner.run(parent, 'act');
      outer.state.approve(outer.interruptions[0]);
      await expect(runner.run(parent, outer.state)).rejects.toThrow(
        'output failed',
      );
      const paused = await runner.run(parent, outer.state);
      if (failRetry) {
        expect(paused.interruptions).toHaveLength(0);
        expect(paused.finalOutput).toBe('done');
        expect(create).toHaveBeenCalledTimes(2);
        expect(dispose).toHaveBeenCalledTimes(1);
        return;
      }
      paused.state.approve(paused.interruptions[0]);
      const result = await runner.run(parent, paused.state);
      expect(result.finalOutput).toBe('done');
      expect(create).toHaveBeenCalledTimes(2);
      expect(dispose).toHaveBeenCalledTimes(2);
      expect(dispose.mock.calls[0][0].computer).toBe(
        create.mock.results[0].value,
      );
      expect(dispose.mock.calls[1][0].computer).toBe(
        create.mock.results[1].value,
      );
    },
  );

  it('keeps static setup when retrying a live state after an approved action', async () => {
    const computer = Object.assign(new FakeComputer(), { initRun: vi.fn() });
    const type = vi.spyOn(computer, 'type');
    const agent = new Agent({
      name: 'Computer',
      tools: [computerTool({ computer, needsApproval: true })],
      model: new ScriptedModel([
        actionResponse('approved'),
        [fakeModelMessage('done')],
      ]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(agent, 'act');
    paused.state.approve(paused.interruptions[0]);
    await expect(
      runner.run(agent, paused.state, {
        callModelInputFilter() {
          throw new Error('filter failed');
        },
      }),
    ).rejects.toThrow('filter failed');
    const result = await runner.run(agent, paused.state);
    expect(result.finalOutput).toBe('done');
    expect(type).toHaveBeenCalledTimes(1);
    expect(computer.initRun).toHaveBeenCalledTimes(1);
  });

  it('balances hooks when an approved computer action loses its worker before execution', async () => {
    const computer = new FakeComputer();
    const type = vi.spyOn(computer, 'type').mockResolvedValue(undefined);
    const model = new ScriptedModel([
      actionResponse('act'),
      [fakeModelMessage('done')],
    ]);
    const agent = new Agent({
      name: 'Computer',
      tools: [computerTool({ computer, needsApproval: true })],
      model,
      modelSettings: {
        reasoning: { experimental: { persistent: { deadline: '24h' } } },
      },
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(agent, 'act');
    paused.state.approve(paused.interruptions[0]);
    const start = vi.fn();
    const end = vi.fn();
    const agentEnd = vi.fn();
    runner.on('agent_tool_start', start);
    runner.on('agent_tool_end', end);
    agent.on('agent_tool_end', agentEnd);
    runner.once('agent_tool_start', () => {
      agent.model = 'other';
    });
    await expect(runner.run(agent, paused.state)).rejects.toThrow(
      'model selection changed',
    );
    expect(type).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(agentEnd).toHaveBeenCalledTimes(1);
    expect(end.mock.calls[0][3]).toBe(
      'Tool execution failed. Error details are redacted.',
    );
    expect(agentEnd.mock.calls[0][2]).toBe(end.mock.calls[0][3]);
    agent.model = model;
    expect((await runner.run(agent, paused.state)).finalOutput).toBe('done');
    expect(type).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(2);
    expect(end).toHaveBeenCalledTimes(2);
    expect(agentEnd).toHaveBeenCalledTimes(2);
  });

  it.each(['create', 'initRun'] as const)(
    'retries an approved action after restored computer %s fails',
    async (stage) => {
      const events: string[] = [];
      const failure = new Error('setup failed');
      const initRun = vi.fn(async () => {
        events.push('init');
      });
      const create = vi.fn(async () =>
        Object.assign(new FakeComputer(), {
          initRun,
          async type() {
            events.push('action');
          },
        }),
      );
      const model = new ScriptedModel([
        actionResponse('act'),
        [fakeModelMessage('done')],
      ]);
      const agent = new Agent({
        name: 'Computer',
        tools: [computerTool({ computer: create, needsApproval: true })],
        model,
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(agent, 'act');
      const restored = await RunState.fromStringWithContext(
        agent,
        paused.state.toString(),
        paused.runContext,
      );
      restored.approve(restored.getInterruptions()[0]);
      if (stage === 'create') create.mockRejectedValueOnce(failure);
      else initRun.mockRejectedValueOnce(failure);

      const start = vi.fn();
      const end = vi.fn();
      runner.on('agent_tool_start', start);
      runner.on('agent_tool_end', end);
      await expect(runner.run(agent, restored)).rejects.toBe(failure);
      expect(start).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledTimes(1);
      expect(end.mock.calls[0][3]).toBe(
        'Tool execution failed. Error details are redacted.',
      );
      expect(model.calls).toHaveLength(1);
      expect(events).toEqual(['init']);

      const result = await runner.run(agent, restored);
      expect(result.finalOutput).toBe('done');
      expect(events).toEqual(['init', 'init', 'action']);
      expect(start).toHaveBeenCalledTimes(2);
      expect(end).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenCalledTimes(stage === 'create' ? 3 : 2);
    },
  );

  it('retains a completed sibling when restored computer setup fails', async () => {
    const execute = vi.fn(async () => 'written');
    const initRun = vi.fn(async () => {});
    const type = vi.fn(async () => {});
    const agent = new Agent({
      name: 'Mixed',
      tools: [
        tool({
          name: 'write',
          description: 'Write once.',
          parameters: z.object({}),
          needsApproval: true,
          execute,
        }),
        computerTool({
          computer: () => Object.assign(new FakeComputer(), { initRun, type }),
          needsApproval: true,
        }),
      ],
      model: new ScriptedModel([
        [
          functionCall('write', {}, { callId: 'write-call' }),
          computerCall('act'),
        ],
        [fakeModelMessage('done')],
      ]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(agent, 'act');
    const restored = await RunState.fromString(agent, paused.state.toString());
    for (const item of restored.getInterruptions()) restored.approve(item);
    const outputs: RunItem['rawItem']['type'][] = [];
    async function resume() {
      const result = await runner.run(agent, restored, { stream: true });
      for await (const event of result) {
        if (
          event.type === 'run_item_stream_event' &&
          event.name === 'tool_output'
        ) {
          outputs.push(event.item.rawItem.type);
        }
      }
      await result.completed;
      return result;
    }

    const failure = new Error('setup failed');
    initRun.mockRejectedValueOnce(failure);
    await expect(resume()).rejects.toBe(failure);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(type).not.toHaveBeenCalled();
    expect(
      restored.getInterruptions().map((item) => item.rawItem.type),
    ).toEqual(['computer_call']);
    expect(outputs).toEqual(['function_call_result']);

    const result = await resume();
    expect(outputs).toEqual(['function_call_result', 'computer_call_result']);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(type).toHaveBeenCalledTimes(1);
    expect(
      result.newItems
        .filter((item) => item.type === 'tool_call_output_item')
        .map((item) => item.rawItem.type),
    ).toEqual(['function_call_result', 'computer_call_result']);
  });

  it('preserves cancellation when restored computer setup rejects', async () => {
    const controller = new AbortController();
    const reason = new Error('stop during setup');
    const initRun = vi.fn(async () => {});
    const computer = Object.assign(new FakeComputer(), { initRun });
    const type = vi.spyOn(computer, 'type');
    const agent = new Agent({
      name: 'Computer',
      tools: [computerTool({ computer, needsApproval: true })],
      model: new ScriptedModel([actionResponse('act')]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(agent, 'act');
    const restored = await RunState.fromStringWithContext(
      agent,
      paused.state.toString(),
      paused.runContext,
    );
    restored.approve(restored.getInterruptions()[0]);
    initRun.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw new Error('setup interrupted');
    });
    const end = vi.fn();
    runner.on('agent_tool_end', end);

    await expect(
      runner.run(agent, restored, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(type).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
    expect(end.mock.calls[0][3]).toBe('aborted');
  });

  it.each(['raise_exception', 'error_as_result'] as const)(
    'discards a late child interruption after timeout (%s)',
    async (behavior) => {
      const dispose = vi.fn();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let saving!: () => void;
      const started = new Promise<void>((resolve) => {
        saving = resolve;
      });
      // Block the session write after the child has committed its approval.
      const session: Session = {
        async getSessionId() {
          return 'child';
        },
        async getItems() {
          return [];
        },
        async popItem() {
          return undefined;
        },
        async clearSession() {},
        async addItems(items) {
          if (items.some((item) => item.type === 'computer_call')) {
            saving();
            await gate;
          }
        },
      };
      const child = new Agent({
        name: 'Child',
        tools: [
          computerTool({
            computer: { create: () => new FakeComputer(), dispose },
            needsApproval: true,
          }),
        ],
        model: new ScriptedModel([actionResponse('pause')]),
      }).asTool({
        toolName: 'child',
        toolDescription: 'Act',
        runOptions: { session },
      });
      child.timeoutMs = 100;
      child.timeoutBehavior = behavior;
      if (behavior === 'error_as_result') {
        child.timeoutErrorFunction = async () => {
          // Let the child finish while the parent is still formatting its timeout.
          release();
          await new Promise((resolve) => setTimeout(resolve, 10));
          return 'child timed out';
        };
      }
      const model = new ScriptedModel([
        [functionCall('child', { input: 'act' }, { callId: 'child-call' })],
        [fakeModelMessage('done')],
      ]);
      const parent = new Agent({ name: 'Parent', tools: [child], model });
      const runner = new Runner({ tracingDisabled: true });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const run = runner.run(parent, 'act');
        await started;
        if (behavior === 'raise_exception') {
          const failed = expect(run).rejects.toBeInstanceOf(ToolTimeoutError);
          await vi.advanceTimersByTimeAsync(100);
          await failed;
          expect(dispose).not.toHaveBeenCalled();
          release();
          await vi.advanceTimersByTimeAsync(0);
        } else {
          await vi.advanceTimersByTimeAsync(110);
          const result = await run;
          expect(result.interruptions).toHaveLength(0);
          expect(result.finalOutput).toBe('done');
          expect(model.calls[1].request.input).toContainEqual(
            expect.objectContaining({
              type: 'function_call_result',
              callId: 'child-call',
              output: expect.objectContaining({ text: 'child timed out' }),
            }),
          );
        }
        expect(dispose).toHaveBeenCalledTimes(1);
      } finally {
        release();
        vi.useRealTimers();
      }
    },
  );

  it('disposes a fresh child if cancellation prevents publishing approval', async () => {
    const controller = new AbortController();
    const dispose = vi.fn();
    const child = new Agent({
      name: 'Child',
      tools: [
        computerTool({
          computer: { create: () => new FakeComputer(), dispose },
          needsApproval: async () => {
            controller.abort(new Error('cancel approval'));
            return true;
          },
        }),
      ],
      model: new ScriptedModel([actionResponse('cancel')]),
    });
    const parent = new Agent({
      name: 'Parent',
      tools: [child.asTool({ toolName: 'child', toolDescription: 'Act' })],
      model: new ScriptedModel([
        [functionCall('child', { input: 'act' }, { callId: 'child-call' })],
      ]),
    });
    const runner = new Runner({ tracingDisabled: true });
    await expect(
      runner.run(parent, 'act', { signal: controller.signal }),
    ).rejects.toThrow('cancel approval');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'reuses and releases a paused child computer (extractor fails: %s)',
    async (fail) => {
      const computer = Object.assign(new FakeComputer(), { initRun: vi.fn() });
      const type = vi.spyOn(computer, 'type');
      const create = vi.fn(async () => computer);
      const dispose = vi.fn();
      const child = new Agent({
        name: 'Child',
        tools: [
          computerTool({
            computer: { create, dispose },
            needsApproval: true,
            customDataExtractor: () => {
              if (fail) throw new Error('extractor failed');
              return {};
            },
          }),
        ],
        model: new ScriptedModel([
          actionResponse('approved'),
          [fakeModelMessage('done')],
        ]),
      });
      const parent = new Agent({
        name: 'Parent',
        tools: [child.asTool({ toolName: 'child', toolDescription: 'Act' })],
        model: new ScriptedModel([
          [functionCall('child', { input: 'act' }, { callId: 'child-call' })],
          [fakeModelMessage('done')],
        ]),
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(parent, 'act');
      expect(paused.interruptions).toHaveLength(1);
      expect(dispose).not.toHaveBeenCalled();
      paused.state.approve(paused.interruptions[0]);
      const result = await runner.run(parent, paused.state);
      expect(result.finalOutput).toBe('done');
      expect(create).toHaveBeenCalledTimes(1);
      expect(computer.initRun).toHaveBeenCalledTimes(1);
      expect(type).toHaveBeenCalledExactlyOnceWith(
        'approved',
        result.runContext,
      );
      expect(dispose).toHaveBeenCalledExactlyOnceWith({
        computer,
        runContext: result.runContext,
      });
    },
  );

  it('can retry a failed factory without disposing an uncreated computer', async () => {
    const computer = new FakeComputer();
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error('setup failed'))
      .mockResolvedValue(computer);
    const dispose = vi.fn();
    const agent = new Agent({
      name: 'Retry',
      tools: [computerTool({ computer: { create, dispose } })],
      model: new ScriptedModel([[fakeModelMessage('done')]]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const context = new RunContext();
    await expect(runner.run(agent, 'fail', { context })).rejects.toThrow(
      'setup failed',
    );
    expect(dispose).not.toHaveBeenCalled();
    const result = await runner.run(agent, 'retry', { context });
    expect(result.finalOutput).toBe('done');
    expect(create).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledExactlyOnceWith({
      runContext: context,
      computer,
    });
  });

  it('retains a directly configured function initializer across completed runs', async () => {
    const computers = [new FakeComputer(), new FakeComputer()];
    const screenshots = ['Zmlyc3Q=', 'c2Vjb25k'];
    for (const [index, computer] of computers.entries()) {
      computer.screenshot = vi.fn(async () => screenshots[index]);
      computer.type = vi.fn();
    }
    const create = vi.fn(
      ({ runContext }: { runContext: RunContext<string> }) =>
        computers[runContext.context === 'first' ? 0 : 1],
    );
    const tool: ComputerTool<string> = {
      type: 'computer',
      name: 'computer_use_preview',
      computer: create,
      needsApproval: async () => false,
    };
    const agent = new Agent<string>({
      name: 'Computer',
      tools: [tool],
      model: new ScriptedModel([
        actionResponse('first'),
        modelResponse({
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        }),
        actionResponse('second'),
        modelResponse({
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        }),
      ]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const first = await runner.run(agent, 'act', { context: 'first' });
    const second = await runner.run(agent, 'act', { context: 'second' });

    expect(create).toHaveBeenCalledTimes(2);
    expect(computers[0].type).toHaveBeenCalledExactlyOnceWith(
      'first',
      expect.anything(),
    );
    expect(computers[1].type).toHaveBeenCalledExactlyOnceWith(
      'second',
      expect.anything(),
    );
    expectScreenshot(first, screenshots[0]);
    expectScreenshot(second, screenshots[1]);
    expect(tool.computer).toBe(create);
  });

  it.each(['direct', 'copy', 'factory'] as const)(
    'isolates overlapping runs and cleanup for a %s provider tool',
    async (construction) => {
      const computers = {
        first: new FakeComputer(),
        second: new FakeComputer(),
      };
      computers.first.dimensions = [800, 600];
      computers.second.dimensions = [1280, 720];
      const closed = new Set<Computer>();
      for (const [label, computer] of Object.entries(computers)) {
        computer.type = vi.fn(async () => {
          expect(closed.has(computer)).toBe(false);
        });
        computer.screenshot = vi.fn(async () => {
          expect(closed.has(computer)).toBe(false);
          return label === 'first' ? 'Zmlyc3Q=' : 'c2Vjb25k';
        });
      }
      const provider = {
        create: vi.fn(({ runContext }: { runContext: RunContext<string> }) =>
          runContext.context === 'first' ? computers.first : computers.second,
        ),
        dispose: vi.fn(async ({ computer }: { computer: Computer }) => {
          closed.add(computer);
        }),
      };
      const tool: ComputerTool<string> =
        construction === 'direct'
          ? {
              type: 'computer',
              name: 'computer_use_preview',
              computer: provider,
              needsApproval: async () => false,
            }
          : construction === 'copy'
            ? { ...computerTool<string>({ computer: provider }) }
            : computerTool<string>({ computer: provider });
      let firstReady!: () => void;
      let releaseFirst!: () => void;
      const ready = new Promise<void>((resolve) => {
        firstReady = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const firstAgent = new Agent<string>({
        name: 'First',
        tools: [tool],
        model: new ScriptedModel([
          actionResponse('first'),
          modelResponder(async () => {
            firstReady();
            await released;
            return {
              output: [
                {
                  type: 'computer_call',
                  callId: 'call-first-again',
                  status: 'completed',
                  action: { type: 'type', text: 'first-again' },
                },
              ],
              usage: new Usage(),
            };
          }),
          modelResponder(async ({ request }) => {
            expect(request.tools).toContainEqual({
              type: 'computer',
              name: 'computer_use_preview',
              environment: computers.first.environment,
              dimensions: [800, 600],
            });
            return { output: [fakeModelMessage('done')], usage: new Usage() };
          }),
        ]),
      });
      const secondAgent = new Agent<string>({
        name: 'Second',
        tools: [tool],
        model: new ScriptedModel([
          actionResponse('second'),
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
      });
      const runner = new Runner({ tracingDisabled: true });
      const firstRun = runner.run(firstAgent, 'act', { context: 'first' });
      try {
        await ready;
        const second = await runner.run(secondAgent, 'act', {
          context: 'second',
        });
        expectScreenshot(second, 'c2Vjb25k');
        expect(closed).toEqual(new Set([computers.second]));
        expect(provider.dispose).toHaveBeenCalledExactlyOnceWith({
          runContext: second.state._context,
          computer: computers.second,
        });
      } finally {
        releaseFirst();
        await firstRun;
      }
      const first = await firstRun;
      expectScreenshot(first, 'Zmlyc3Q=');
      expect(provider.create).toHaveBeenCalledTimes(2);
      expect(provider.dispose).toHaveBeenCalledTimes(2);
      expect(provider.dispose).toHaveBeenLastCalledWith({
        runContext: first.state._context,
        computer: computers.first,
      });
      expect(computers.first.type).toHaveBeenCalledTimes(2);
      expect(computers.first.type).toHaveBeenNthCalledWith(
        1,
        'first',
        expect.anything(),
      );
      expect(computers.first.type).toHaveBeenNthCalledWith(
        2,
        'first-again',
        expect.anything(),
      );
      expect(computers.second.type).toHaveBeenCalledExactlyOnceWith(
        'second',
        expect.anything(),
      );
      expect(closed).toEqual(new Set(Object.values(computers)));
      expect(tool.computer).toBe(provider);
    },
  );
});
