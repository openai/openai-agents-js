import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  RunInputQueue,
  RunInputItem,
  RunMessageOutputItem,
  Runner,
  Usage,
  UserError,
  run,
  InputGuardrailTripwireTriggered,
  OutputGuardrailTripwireTriggered,
  RunState,
  tool,
  type AgentInputItem,
  type NonStreamRunOptions,
} from '../src';
import { removeAllTools } from '../src/extensions';
import { handoff } from '../src/handoff';
import { Capability, SandboxAgent } from '../src/sandbox';
import { MemorySession } from '../src/memory/memorySession';
import {
  assistantMessage,
  functionCall,
  modelResponder,
  scriptedSandboxSession,
  ScriptedModel,
} from '../src/testing';
import { hostedMcpTool } from '../src/tool';

it('bounds text and returns only copies until drained', () => {
  const queue = new RunInputQueue();
  queue.addInput('é'.repeat(32768));
  expect(() => queue.addInput('x')).toThrow(UserError);
  queue.pendingInput.pop();
  expect(queue.takePendingInput()).toHaveLength(1);
  for (let i = 0; i < 64; i++) queue.addInput('');
  expect(() => queue.addInput('')).toThrow(UserError);
  expect(queue.takePendingInput()).toHaveLength(64);
});

for (const stream of [false, true] as const) {
  it(`delivers follow-ups once and publishes the last answer (stream=${stream})`, async () => {
    const inputQueue = new RunInputQueue();
    const model = new ScriptedModel([
      modelResponder(() => {
        expect(() => inputQueue.takePendingInput()).toThrow(UserError);
        inputQueue.addInput('second');
        return [assistantMessage('first answer')];
      }),
      [assistantMessage('last answer')],
    ]);
    const session = new MemorySession();
    const agent = new Agent({ name: 'Editor', model });
    const runner = new Runner({ tracingDisabled: true });
    const answers: string[] = [];
    runner.on('agent_end', (_, __, answer) => answers.push(answer));
    const opts = { inputQueue, session };
    const result = stream
      ? await runner.run(agent, 'first', { ...opts, stream: true })
      : await runner.run(agent, 'first', opts);
    if ('completed' in result) await result.completed;
    expect(answers).toEqual(['first answer', 'last answer']);
    expect(result.finalOutput).toBe('last answer');
    expect(inputQueue.takePendingInput()).toEqual([]);
    const history = await session.getItems();
    expect(history.map((i) => 'role' in i && i.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(model.calls[1].request.input).toMatchObject([
      { content: 'first' },
      { role: 'assistant' },
      { content: 'second' },
    ]);
  });
}
it.each([false, true])(
  'preserves new filter context across live Session writes (stream=%s)',
  async (stream) => {
    const session = new MemorySession();
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('revise');
    inputQueue.addInput('again');
    const model = new ScriptedModel([
      [assistantMessage('draft')],
      [assistantMessage('revision')],
      [assistantMessage('next')],
    ]);
    const agent = new Agent({ name: 'Editor', model });
    const runner = new Runner({ tracingDisabled: true });
    const guidance = {
      type: 'message',
      role: 'system',
      content: 'brief',
    } as const;
    const options: NonStreamRunOptions<unknown> = {
      session,
      inputQueue,
      callModelInputFilter: ({ modelData }) => ({
        input: [
          { ...guidance },
          ...(model.calls.length
            ? [{ ...guidance }, { ...guidance, content: 'updated' }]
            : []),
          ...modelData.input.flatMap((item) =>
            'content' in item && item.content === 'revise'
              ? [item, { ...guidance, content: 'between' }]
              : [item],
          ),
          ...(model.calls.length ? [{ ...guidance, content: 'last' }] : []),
        ],
      }),
    };
    if (stream) {
      const result = await runner.run(agent, 'start', {
        ...options,
        stream: true,
      });
      await result.completed;
    } else {
      await runner.run(agent, 'start', options);
    }
    expect(model.calls[1].request.input).toContainEqual(
      expect.objectContaining({ content: 'updated' }),
    );
    await runner.run(agent, 'continue', { session });
    expect(model.calls[2].request.input).toMatchObject([
      { content: 'brief' },
      { content: 'start' },
      { role: 'assistant' },
      { content: 'brief' },
      { content: 'updated' },
      { content: 'revise' },
      { content: 'between' },
      { content: 'again' },
      { content: 'last' },
      { role: 'assistant' },
      { content: 'continue' },
    ]);
  },
);

it.each([false, true])(
  'keeps live input pending until a deadline checkpoint resumes (stream=%s)',
  async (stream) => {
    const reasoning = {
      experimental: { persistent: { deadline: '24h' as const } },
    };
    const model = new ScriptedModel([
      {
        output: [assistantMessage('Paused')],
        usage: new Usage({ requests: 1 }),
        checkpointReason: 'reasoning_deadline_exceeded',
      },
      [assistantMessage('Done')],
    ]);
    const agent = new Agent({
      name: 'Worker',
      model,
      modelSettings: { reasoning },
    });
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('detail');
    const session = new MemorySession();
    const options = { session, inputQueue, maxTurns: 2 };
    const paused = stream
      ? await run(agent, 'task', { ...options, stream: true })
      : await run(agent, 'task', options);
    if ('completed' in paused) await paused.completed;
    expect(paused.checkpointReason).toBe('reasoning_deadline_exceeded');
    expect(inputQueue.pendingInput).toEqual(['detail']);
    const state = await RunState.fromString(agent, paused.state.toString());
    const renewal = { type: 'configuration_update', reasoning } as const;
    state.addInput([renewal]);
    const done = stream
      ? await run(agent, state, { ...options, stream: true })
      : await run(agent, state, options);
    if ('completed' in done) await done.completed;
    expect(done.finalOutput).toBe('Done');
    expect(inputQueue.pendingInput).toEqual([]);
    expect(model.calls).toHaveLength(2);
    const history = [
      { content: 'task' },
      { role: 'assistant' },
      renewal,
      { content: 'detail' },
    ];
    expect(model.calls[1].request.input).toMatchObject(history);
    expect(await session.getItems()).toMatchObject([
      ...history,
      { role: 'assistant' },
    ]);
  },
);

it('lets an active reader add text on the first answer', async () => {
  const inputQueue = new RunInputQueue();
  const model = new ScriptedModel([
    [assistantMessage('First')],
    [assistantMessage('Second')],
  ]);
  const result = await run(new Agent({ name: 'Editor', model }), 'task', {
    stream: true,
    inputQueue,
  });
  for await (const event of result) {
    if (
      event.type === 'run_item_stream_event' &&
      event.name === 'message_output_created' &&
      model.calls.length === 1
    ) {
      await Promise.resolve();
      inputQueue.addInput('more');
    }
  }
  expect(result.finalOutput).toBe('Second');
});

for (const stream of [false, true]) {
  const execute = async (
    agent: Agent<any, 'text'>,
    inputQueue: RunInputQueue,
    opts: NonStreamRunOptions = {},
  ) => {
    if (!stream) return run(agent, 'task', { ...opts, inputQueue });
    const result = await run(agent, 'task', {
      ...opts,
      inputQueue,
      stream: true,
    });
    await result.completed;
    return result;
  };

  it(`checks only the selected batch before sending (stream=${stream})`, async () => {
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('older');
    const checked: unknown[] = [];
    const model = new ScriptedModel([
      [assistantMessage('one')],
      [assistantMessage('two')],
      [assistantMessage('three')],
    ]);
    const agent = new Agent({
      name: 'Guard',
      model,
      inputGuardrails: [
        {
          name: 'check',
          execute: async ({ input }) => {
            checked.push(input);
            if (checked.length === 2) inputQueue.addInput('newer');
            return { tripwireTriggered: false, outputInfo: null };
          },
        },
      ],
    });
    await execute(agent, inputQueue, { previousResponseId: 'original' });
    expect(checked).toEqual(['task', 'older', 'newer']);
    expect(model.calls.map((c) => c.request.input)).toMatchObject([
      [{ content: 'task' }],
      [{ content: 'older' }],
      [{ content: 'newer' }],
    ]);
  });

  it(`does not send or persist rejected input (stream=${stream})`, async () => {
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('blocked');
    const session = new MemorySession();
    const model = new ScriptedModel([[assistantMessage('accepted')]]);
    const agent = new Agent({
      name: 'Guard',
      model,
      inputGuardrails: [
        {
          name: 'reject',
          execute: async ({ input }) => {
            await Promise.resolve();
            return {
              tripwireTriggered: input === 'blocked',
              outputInfo: null,
            };
          },
        },
      ],
    });
    await expect(
      execute(agent, inputQueue, { session }),
    ).rejects.toBeInstanceOf(InputGuardrailTripwireTriggered);
    expect(model.calls).toHaveLength(1);
    expect(await session.getItems()).toHaveLength(2);
    expect(inputQueue.takePendingInput()).toEqual(['blocked']);
  });

  it.each([undefined, 'preserve', 'input_items'] as const)(
    `checks queued text like initial text before dispatch (format=%s, stream=${stream})`,
    async (format) => {
      const inputQueue = new RunInputQueue();
      const model = new ScriptedModel([
        [assistantMessage('accepted')],
        [assistantMessage('unexpected')],
      ]);
      const runner = new Runner({
        tracingDisabled: true,
        inputGuardrailInputFormat: format,
        inputGuardrails: [
          {
            name: 'reject',
            runInParallel: false,
            execute: async ({ input }) => ({
              tripwireTriggered:
                format === 'input_items'
                  ? Array.isArray(input) &&
                    input.length === 1 &&
                    'content' in input[0] &&
                    input[0].content === 'blocked'
                  : input === 'blocked',
              outputInfo: null,
            }),
          },
        ],
      });
      const agent = new Agent({ name: 'Guard', model });
      const invoke = async (text: string) => {
        const result = stream
          ? await runner.run(agent, text, { inputQueue, stream: true })
          : await runner.run(agent, text, { inputQueue });
        if ('completed' in result) await result.completed;
      };
      await expect(invoke('blocked')).rejects.toBeInstanceOf(
        InputGuardrailTripwireTriggered,
      );
      expect(model.calls).toHaveLength(0);
      inputQueue.addInput('allowed');
      inputQueue.addInput('blocked');
      await expect(invoke('task')).rejects.toBeInstanceOf(
        InputGuardrailTripwireTriggered,
      );
      expect(model.calls).toHaveLength(1);
      expect(inputQueue.takePendingInput()).toEqual(['allowed', 'blocked']);
    },
  );

  it(`preserves approval, then sends the tool result, staged input and queued text (stream=${stream})`, async () => {
    const inputQueue = new RunInputQueue();
    const model = new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'lookup' })],
      [assistantMessage('ok')],
    ]);
    const calls: string[] = [];
    const agent = new Agent({
      name: 'Approver',
      model,
      inputGuardrails: [
        {
          name: 'report input',
          execute: async ({ input }) => ({
            tripwireTriggered: false,
            outputInfo: input,
          }),
        },
      ],
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up.',
          parameters: z.object({}),
          needsApproval: true,
          execute: async () => {
            calls.push('lookup');
            return 'result';
          },
        }),
      ],
    });
    inputQueue.addInput('later');
    const paused = await execute(agent, inputQueue);
    expect(calls).toEqual([]);
    expect(paused.state.toString()).not.toContain('later');
    const state = await RunState.fromString(agent, paused.state.toString());
    state.approve(state.getInterruptions()[0]);
    state.addInput('staged');
    const resumed = await run(agent, state, { inputQueue, stream: true });
    await resumed.completed;
    expect(calls).toEqual(['lookup']);
    expect(
      resumed.inputGuardrailResults.slice(-2).map((r) => r.output.outputInfo),
    ).toMatchObject([[{ content: 'staged' }], 'later']);
    expect(model.calls[1].request.input.slice(-3)).toMatchObject([
      { type: 'function_call_result' },
      { content: 'staged' },
      { content: 'later' },
    ]);
    expect(inputQueue.takePendingInput()).toEqual([]);
  });

  it(`leaves an answer terminal when the receiver defers or the budget runs out (stream=${stream})`, async () => {
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('later');
    class Deferred extends ScriptedModel {
      getLiveInputMode() {
        return 'defer' as const;
      }
    }
    for (const model of [
      new Deferred([[assistantMessage('done')]]),
      new ScriptedModel([[assistantMessage('done')]]),
    ]) {
      const result = await execute(
        new Agent({ name: 'Editor', model }),
        inputQueue,
        { maxTurns: model instanceof Deferred ? 3 : 1 },
      );
      expect(result.finalOutput).toBe('done');
      expect(inputQueue.pendingInput).toEqual(['later']);
    }
  });

  it(`keeps in-flight messages in the byte limit until a receipt (stream=${stream})`, async () => {
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('queued');
    const model = new ScriptedModel([
      [assistantMessage('one')],
      modelResponder(() => {
        expect(inputQueue.pendingInput).toEqual([]);
        expect(() => inputQueue.addInput('x'.repeat(65536))).toThrow(UserError);
        return [assistantMessage('two')];
      }),
    ]);
    await execute(new Agent({ name: 'Editor', model }), inputQueue);
    inputQueue.addInput('x'.repeat(65536));
  });
}

it('recovers unsaved text once on failure and does not requeue a saved message', async () => {
  for (const session of [undefined, new MemorySession()]) {
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('before');
    const model = new ScriptedModel([
      [assistantMessage('first')],
      modelResponder(() => {
        inputQueue.addInput('after');
        throw new Error('offline');
      }),
    ]);
    await expect(
      run(new Agent({ name: 'Editor', model }), 'start', {
        inputQueue,
        session,
      }),
    ).rejects.toThrow('offline');
    expect(inputQueue.takePendingInput()).toEqual(
      session ? ['after'] : ['before', 'after'],
    );
    if (session) expect(await session.getItems()).toHaveLength(3);
  }
});

it('releases the original queue on stream cancellation without touching a competing run', async () => {
  const inputQueue = new RunInputQueue();
  const controller = new AbortController();
  let release!: () => void;
  let notifyStarted!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const model = new ScriptedModel([
    modelResponder(async () => {
      notifyStarted();
      await gate;
      return [assistantMessage('done')];
    }),
  ]);
  const agent = new Agent({ name: 'Editor', model });
  const result = await run(agent, 'task', {
    inputQueue,
    stream: true,
    signal: controller.signal,
  });
  await started;
  await expect(run(agent, 'other', { inputQueue })).rejects.toThrow(
    /one active run/,
  );
  inputQueue.addInput('later');
  controller.abort();
  release();
  await result.completed;
  expect(inputQueue.takePendingInput()).toEqual(['later']);
  expect(model.calls).toHaveLength(1);
});

it('defers a handoff update until the receiving model can accept it', async () => {
  const inputQueue = new RunInputQueue();
  class Recipient extends ScriptedModel {
    getLiveInputMode() {
      return this.calls.length ? ('queue' as const) : ('defer' as const);
    }
  }
  const model = new Recipient([
    [assistantMessage('ready')],
    [assistantMessage('done')],
  ]);
  const target = new Agent({ name: 'Target', model });
  const source = new Agent({
    name: 'Source',
    handoffs: [target],
    model: new ScriptedModel([
      [functionCall('transfer_to_Target', {}, { callId: 'transfer' })],
    ]),
  });
  inputQueue.addInput('detail');
  const result = await run(source, 'start', { inputQueue });
  expect(result.finalOutput).toBe('done');
  expect(JSON.stringify(model.calls[0].request.input)).not.toContain('detail');
  expect(model.calls[1].request.input.at(-1)).toMatchObject({
    content: 'detail',
  });
});

it('keeps updates with the parent and honors explicit tool stops', async () => {
  const inputQueue = new RunInputQueue();
  const childModel = new ScriptedModel([
    modelResponder(() => {
      inputQueue.addInput('parent only');
      return [assistantMessage('child')];
    }),
  ]);
  const child = new Agent({ name: 'Child', model: childModel });
  const agent = new Agent({
    name: 'Parent',
    tools: [
      child.asTool({ toolName: 'child', toolDescription: 'Ask the child.' }),
    ],
    toolUseBehavior: 'stop_on_first_tool',
    model: new ScriptedModel([
      [functionCall('child', { input: 'q' }, { callId: 'child' })],
    ]),
  });
  const result = await run(agent, 'task', { inputQueue });
  expect(result.finalOutput).toBe('child');
  expect(childModel.calls).toHaveLength(1);
  expect(inputQueue.takePendingInput()).toEqual(['parent only']);
});

it('keeps a deferred answer without spending a turn when a guardrail changes the mode', async () => {
  const inputQueue = new RunInputQueue();
  inputQueue.addInput('detail');
  let defer = false;
  class Receiver extends ScriptedModel {
    getLiveInputMode() {
      return defer ? ('defer' as const) : ('queue' as const);
    }
  }
  const model = new Receiver([[assistantMessage('first')]]);
  const agent = new Agent({
    name: 'Editor',
    model,
    inputGuardrails: [
      {
        name: 'check',
        execute: async ({ input }) => {
          if (input === 'detail') defer = true;
          return { tripwireTriggered: false, outputInfo: null };
        },
      },
    ],
  });
  let compactions = 0;
  class CountingSession extends MemorySession {
    async runCompaction() {
      compactions++;
    }
  }
  const result = await run(agent, 'task', {
    inputQueue,
    session: new CountingSession(),
  });
  expect(compactions).toBe(1);
  expect(result.finalOutput).toBe('first');
  expect(result.rawResponses).toHaveLength(1);
  expect(inputQueue.takePendingInput()).toEqual(['detail']);
});

it('preserves the saved update once when aborted inside a Session write', async () => {
  const inputQueue = new RunInputQueue();
  const controller = new AbortController();
  class Session extends MemorySession {
    override async addItems(items: Parameters<MemorySession['addItems']>[0]) {
      if (items.some((item) => 'content' in item && item.content === 'detail'))
        controller.abort();
      await super.addItems(items);
    }
  }
  const session = new Session();
  inputQueue.addInput('detail');
  const model = new ScriptedModel([
    [assistantMessage('first')],
    [assistantMessage('second')],
  ]);
  const agent = new Agent({ name: 'Editor', model });
  const result = await run(agent, 'task', {
    stream: true,
    session,
    inputQueue,
    signal: controller.signal,
  });
  await result.completed;
  expect(model.calls).toHaveLength(1);
  expect(inputQueue.takePendingInput()).toEqual([]);
  const state = await RunState.fromString(agent, result.state.toString());
  await run(agent, state, { session, inputQueue });
  expect(model.calls[1].request.input).toMatchObject([
    { content: 'task' },
    { role: 'assistant' },
    { content: 'detail' },
  ]);
  expect(await session.getItems()).toHaveLength(4);
});

it('rejects replacing a hosted denial when sending a queued message', async () => {
  const model = new ScriptedModel([
    [
      {
        type: 'hosted_tool_call',
        id: 'request',
        name: 'mcp_approval_request',
        status: 'completed',
        providerData: {
          type: 'mcp_approval_request',
          id: 'req',
          name: 'lookup',
          server_label: 'demo',
          arguments: '{}',
        },
      },
    ],
    [assistantMessage('done')],
  ]);
  const agent = new Agent({
    name: 'Approver',
    model,
    tools: [
      hostedMcpTool({
        serverLabel: 'demo',
        serverUrl: 'https://example.invalid',
        requireApproval: 'always',
      }),
    ],
  });
  const paused = await run(agent, 'start', { conversationId: 'conv' });
  paused.state.reject(paused.interruptions[0]);
  const inputQueue = new RunInputQueue();
  inputQueue.addInput('more');
  await expect(
    run(agent, paused.state, {
      inputQueue,
      callModelInputFilter: ({ modelData }) => {
        for (const item of modelData.input)
          if (
            item.type === 'hosted_tool_call' &&
            item.name === 'mcp_approval_response'
          )
            item.providerData = { ...item.providerData, approve: true };
        return modelData;
      },
    }),
  ).rejects.toThrow(/hosted approval/);
  expect(model.calls).toHaveLength(1);
  expect(paused.state.pendingInput).toMatchObject([{ content: 'more' }]);
  expect(inputQueue.takePendingInput()).toEqual([]);
});

it('keeps a filtered-out occurrence pending and releases only the actual receipt', async () => {
  const inputQueue = new RunInputQueue();
  inputQueue.addInput('same');
  inputQueue.addInput('same');
  const model = new ScriptedModel([
    [assistantMessage('first')],
    [functionCall('lookup', {}, { callId: 'call' })],
    [assistantMessage('done')],
  ]);
  const agent = new Agent({
    name: 'Editor',
    model,
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        execute: () => {
          expect(() => inputQueue.addInput('a'.repeat(65536))).toThrow(
            UserError,
          );
          return 'ok';
        },
      }),
    ],
  });
  const result = await run(agent, 'start', {
    inputQueue,
    conversationId: 'conv',
    callModelInputFilter: ({ modelData }) =>
      model.calls.length === 1
        ? { input: modelData.input.slice(0, 1) }
        : modelData,
  });
  expect(model.calls[1].request.input).toMatchObject([{ content: 'same' }]);
  expect(model.calls[2].request.input).toMatchObject([
    { type: 'function_call_result' },
    { content: 'same' },
  ]);
  expect(result.state.pendingInput).toEqual([]);
});

it('saves the original task before a tool result and follow-up in a fresh local run', async () => {
  const inputQueue = new RunInputQueue();
  const session = new MemorySession();
  const model = new ScriptedModel([
    [functionCall('lookup', {}, { callId: 'a' })],
    [assistantMessage('done')],
  ]);
  const agent = new Agent({
    name: 'Editor',
    model,
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        execute: () => {
          inputQueue.addInput('later');
          return 'found';
        },
      }),
    ],
  });
  await run(agent, 'task', { session, inputQueue });
  expect(await session.getItems()).toMatchObject([
    { content: 'task' },
    { type: 'function_call' },
    { type: 'function_call_result' },
    { content: 'later' },
    { role: 'assistant' },
  ]);
});

it.each([false, true])(
  'withholds omitted messages during a tool-only continuation (stream=%s)',
  async (stream) => {
    class ToolFirst extends ScriptedModel {
      getLiveInputMode() {
        return this.calls.length === 2
          ? ('defer' as const)
          : ('queue' as const);
      }
    }
    const model = new ToolFirst([
      [assistantMessage('one')],
      [functionCall('lookup', {}, { callId: 'call' })],
      [assistantMessage('two')],
      [assistantMessage('three')],
    ]);
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('withheld');
    const agent = new Agent({
      name: 'Editor',
      model,
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up.',
          parameters: z.object({}),
          needsApproval: stream,
          execute: () => 'ok',
        }),
      ],
    });
    const options: NonStreamRunOptions<unknown, typeof agent> = {
      inputQueue,
      conversationId: 'conv',
      callModelInputFilter: ({ modelData }) =>
        model.calls.length === 1 ? { input: [] } : modelData,
    };
    let result = stream
      ? await run(agent, 'task', { ...options, stream: true })
      : await run(agent, 'task', options);
    if ('completed' in result) await result.completed;
    if (stream) {
      const state = await RunState.fromString(agent, result.state.toString());
      state.approve(state.getInterruptions()[0]);
      const resumed = await run(agent, state, { ...options, stream: true });
      await resumed.completed;
      result = resumed;
    }
    expect(model.calls[2].request.input).toMatchObject([
      { type: 'function_call_result' },
    ]);
    expect(model.calls[3].request.input).toMatchObject([
      { content: 'withheld' },
    ]);
    expect(result.finalOutput).toBe('three');
  },
);

it.each([false, true])(
  'preserves saved updates across a filtered handoff (stream=%s)',
  async (stream) => {
    const inputQueue = new RunInputQueue();
    const session = new MemorySession();
    const target = new Agent({
      name: 'Target',
      model: new ScriptedModel([[assistantMessage('done')]]),
    });
    const transfer = handoff(target, { inputFilter: removeAllTools });
    const model = new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'lookup' })],
      [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
    ]);
    const agent = new Agent({
      name: 'Editor',
      model,
      handoffs: [transfer],
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up.',
          parameters: z.object({}),
          execute: () => {
            inputQueue.addInput('detail');
            return 'ok';
          },
        }),
      ],
    });
    if (stream)
      await (
        await run(agent, 'task', { session, inputQueue, stream: true })
      ).completed;
    else await run(agent, 'task', { session, inputQueue });
    expect(await session.getItems()).toMatchObject([
      { content: 'task' },
      { type: 'function_call' },
      { type: 'function_call_result' },
      { content: 'detail' },
      { role: 'assistant' },
    ]);
  },
);

const guideDetail: NonStreamRunOptions['callModelInputFilter'] = ({
  modelData,
}) => ({
  input: modelData.input.some(
    (item) => 'content' in item && item.content === 'detail',
  )
    ? [
        { type: 'message', role: 'system', content: 'guidance' },
        ...modelData.input,
      ]
    : modelData.input,
});

it('keeps the filter receipt when the model fails after a live admission', async () => {
  const session = new MemorySession();
  const inputQueue = new RunInputQueue();
  inputQueue.addInput('detail');
  const model = new ScriptedModel([
    [assistantMessage('one')],
    modelResponder(() => {
      throw new Error('offline');
    }),
    [assistantMessage('two')],
  ]);
  const agent = new Agent({ name: 'Editor', model });
  const options: NonStreamRunOptions = {
    session,
    inputQueue,
    callModelInputFilter: guideDetail,
  };
  const stream = await run(agent, 'task', { ...options, stream: true });
  await expect(stream.completed).rejects.toThrow('offline');
  const result = await run(agent, stream.state, options);
  expect(result.finalOutput).toBe('two');
  expect(await session.getItems()).toMatchObject([
    { content: 'task' },
    { role: 'assistant' },
    { content: 'guidance' },
    { content: 'detail' },
    { role: 'assistant' },
  ]);
});

it.each(['fresh', 'stream', 'resume'] as const)(
  'recovers failed appends once before or after commit (%s)',
  async (mode) => {
    for (const committed of [false, true]) {
      class Session extends MemorySession {
        failed = false;
        override async addItems(
          items: Parameters<MemorySession['addItems']>[0],
        ) {
          if (
            !this.failed &&
            items.some((i) => 'content' in i && i.content === 'detail')
          ) {
            this.failed = true;
            if (committed) await super.addItems(items);
            throw new Error('append failed');
          }
          await super.addItems(items);
        }
      }
      const session = new Session();
      const inputQueue = new RunInputQueue();
      inputQueue.addInput('detail');
      const model = new ScriptedModel([
        [assistantMessage('one')],
        [assistantMessage('two')],
        [assistantMessage('three')],
      ]);
      const agent = new Agent({ name: 'Editor', model });
      if (mode === 'fresh') {
        await expect(
          run(agent, 'task', { session, inputQueue }),
        ).rejects.toThrow('append failed');
        expect(inputQueue.pendingInput).toEqual(committed ? [] : ['detail']);
        await run(agent, 'continue', { session, inputQueue });
      } else if (mode === 'resume') {
        const approver = new Agent({
          name: 'Approver',
          model: new ScriptedModel([
            [functionCall('lookup', {}, { callId: 'a' })],
            [assistantMessage('done')],
          ]),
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
        const paused = await run(approver, 'task', { session, inputQueue });
        paused.state.approve(paused.interruptions[0]);
        await expect(
          run(approver, paused.state, { session, inputQueue }),
        ).rejects.toThrow('append failed');
        expect(inputQueue.pendingInput).toEqual([]);
        const resumed = await run(approver, paused.state, {
          session,
          inputQueue,
        });
        expect(resumed.finalOutput).toBe('done');
      } else {
        const stream = await run(agent, 'task', {
          session,
          inputQueue,
          callModelInputFilter: guideDetail,
          stream: true,
        });
        await expect(stream.completed).rejects.toThrow('append failed');
        expect(inputQueue.pendingInput).toEqual([]);
        const retry = await run(agent, stream.state, {
          session,
          inputQueue,
          callModelInputFilter: guideDetail,
          stream: true,
        });
        await retry.completed;
        expect(model.calls[1].request.input).toMatchObject([
          { content: 'guidance' },
          { content: 'task' },
          { role: 'assistant' },
          { content: 'detail' },
        ]);
        expect(await session.getItems()).toMatchObject([
          { content: 'task' },
          { role: 'assistant' },
          { content: 'guidance' },
          { content: 'detail' },
          { role: 'assistant' },
        ]);
      }
      expect(
        (await session.getItems()).filter(
          (i) => 'content' in i && i.content === 'detail',
        ),
      ).toHaveLength(1);
    }
  },
);

it('recovers a live message when cancellation precedes the Session append', async () => {
  const controller = new AbortController();
  const inputQueue = new RunInputQueue();
  inputQueue.addInput('detail');
  const model = new ScriptedModel([[assistantMessage('first')]]);
  let admitting = false;
  const session = ordinarySession(() => {
    if (admitting) controller.abort();
  });
  await expect(
    run(new Agent({ name: 'Editor', model }), 'task', {
      session,
      inputQueue,
      signal: controller.signal,
      cooperativeCancellation: true,
      callModelInputFilter: ({ modelData }) => {
        admitting = model.calls.length === 1;
        return modelData;
      },
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(model.calls).toHaveLength(1);
  expect(await session.getItems()).toMatchObject([
    { content: 'task' },
    { role: 'assistant' },
  ]);
  expect(inputQueue.takePendingInput()).toEqual(['detail']);
  expect(inputQueue.pendingInput).toEqual([]);
});

it.each(['normal', 'stream', 'interleaved', 'duplicate'])(
  'keeps saved input ownership when a handoff rebuilds history (%s)',
  async (mode) => {
    const inputQueue = new RunInputQueue();
    const session = new MemorySession();
    const target = new Agent({
      name: 'Target',
      model: new ScriptedModel([[assistantMessage('done')]]),
    });
    const transfer = handoff(target, {
      inputFilter: (data) => {
        const preHandoffItems = data.preHandoffItems.map((item) =>
          item instanceof RunMessageOutputItem
            ? new RunMessageOutputItem(
                structuredClone(item.rawItem),
                item.agent,
              )
            : item,
        );
        if (mode === 'duplicate') preHandoffItems.unshift(preHandoffItems[0]);
        if (mode === 'interleaved')
          preHandoffItems.splice(
            1,
            0,
            new RunInputItem(
              { type: 'message', role: 'user', content: 'new' },
              target,
            ),
          );
        return { ...data, preHandoffItems };
      },
    });
    const model = new ScriptedModel([
      [assistantMessage('one')],
      [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
    ]);
    const agent = new Agent({ name: 'Editor', model, handoffs: [transfer] });
    inputQueue.addInput('detail');
    if (mode === 'interleaved' || mode === 'duplicate') {
      await expect(run(agent, 'task', { session, inputQueue })).rejects.toThrow(
        /saved Session input/,
      );
      expect(await session.getItems()).toMatchObject([
        { content: 'task' },
        { role: 'assistant' },
        { content: 'detail' },
      ]);
    } else {
      const result =
        mode === 'stream'
          ? await run(agent, 'task', { session, inputQueue, stream: true })
          : await run(agent, 'task', { session, inputQueue });
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      expect(await session.getItems()).toMatchObject([
        { content: 'task' },
        { role: 'assistant' },
        { content: 'detail' },
        { type: 'function_call' },
        { type: 'function_call_result' },
        { role: 'assistant' },
      ]);
    }
  },
);

function ordinarySession(onRead: () => void) {
  const storage = new MemorySession();
  // Expose only the ordinary Session methods to isolate the live append.
  return {
    async getSessionId() {
      const id = await storage.getSessionId();
      onRead();
      return id;
    },
    getItems: storage.getItems.bind(storage),
    addItems: storage.addItems.bind(storage),
    popItem: storage.popItem.bind(storage),
    clearSession: storage.clearSession.bind(storage),
  };
}

it('keeps the original task when a stream stops before a tool-driven live append', async () => {
  const inputQueue = new RunInputQueue();
  const controller = new AbortController();
  let toolRan = false;
  const session = ordinarySession(() => {
    if (toolRan) controller.abort();
  });
  const model = new ScriptedModel([
    [functionCall('lookup', {}, { callId: 'lookup' })],
    [assistantMessage('done')],
  ]);
  const agent = new Agent({
    name: 'Editor',
    model,
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        execute: () => {
          toolRan = true;
          inputQueue.addInput('detail');
          return 'ok';
        },
      }),
    ],
  });
  const stream = await run(agent, 'task', {
    session,
    inputQueue,
    stream: true,
    signal: controller.signal,
  });
  await expect(stream.completed).rejects.toMatchObject({ name: 'AbortError' });
  expect(stream.cancelled).toBe(true);
  expect(model.calls).toHaveLength(1);
  expect(inputQueue.takePendingInput()).toEqual([]);
  const resumed = await run(agent, stream.state, { session, inputQueue });
  expect(resumed.finalOutput).toBe('done');
  expect(await session.getItems()).toMatchObject([
    { content: 'task' },
    { type: 'function_call' },
    { type: 'function_call_result' },
    { content: 'detail' },
    { role: 'assistant' },
  ]);
});

it.each([false, true])(
  'keeps the persisted prefix on a tool turn at the limit (stream=%s)',
  async (stream) => {
    const session = new MemorySession();
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('detail');
    const model = new ScriptedModel([
      [assistantMessage('first')],
      [functionCall('lookup', {}, { callId: 'lookup' })],
    ]);
    const agent = new Agent({
      name: 'Editor',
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
    const opts = {
      session,
      inputQueue,
      maxTurns: 2,
      errorHandlers: { maxTurns: () => ({ finalOutput: 'limit' }) },
    };
    const result = stream
      ? await run(agent, 'task', { ...opts, stream: true })
      : await run(agent, 'task', opts);
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toBe('limit');
    expect(await session.getItems()).toMatchObject([
      { content: 'task' },
      { role: 'assistant' },
      { content: 'detail' },
      { type: 'function_call' },
      { type: 'function_call_result' },
      { role: 'assistant' },
    ]);
  },
);

it.each([false, true])(
  'compares full Session history when a live append loses its acknowledgement (stream=%s)',
  async (stream) => {
    class WindowedSession extends MemorySession {
      override getItems(limit = 1) {
        return super.getItems(limit);
      }
      override async addItems(items: Parameters<MemorySession['addItems']>[0]) {
        await super.addItems(items);
        if (items.some((i) => i.type === 'function_call'))
          throw new Error('lost acknowledgement');
      }
    }
    const session = new WindowedSession();
    await session.addItems([
      { type: 'message', role: 'user', content: 'detail' },
    ]);
    const inputQueue = new RunInputQueue();
    const model = new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'lookup' })],
      [assistantMessage('done')],
    ]);
    const agent = new Agent({
      name: 'Editor',
      model,
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up.',
          parameters: z.object({}),
          execute: () => {
            inputQueue.addInput('detail');
            return 'ok';
          },
        }),
      ],
    });
    if (stream) {
      const result = await run(agent, 'task', {
        session,
        inputQueue,
        stream: true,
      });
      await expect(result.completed).rejects.toThrow('lost acknowledgement');
      await run(agent, result.state, { session, inputQueue });
    } else {
      await expect(run(agent, 'task', { session, inputQueue })).rejects.toThrow(
        'lost acknowledgement',
      );
    }
    expect(inputQueue.takePendingInput()).toEqual([]);
    expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toMatchObject([
      { content: 'detail' },
      { content: 'task' },
      { type: 'function_call' },
      { type: 'function_call_result' },
      { content: 'detail' },
      ...(stream ? [{ role: 'assistant' }] : []),
    ]);
  },
);

function toolWithFollowUp(compact: boolean, queueBeforeTool = false) {
  const inputQueue = new RunInputQueue();
  if (queueBeforeTool) inputQueue.addInput('detail');
  const compaction = {
    type: 'compaction',
    id: 'cmp_inline',
    encrypted_content: 'ciphertext',
    created_by: 'compaction_endpoint',
  } as const;
  const model = new ScriptedModel([
    ...(queueBeforeTool ? [[assistantMessage('draft')]] : []),
    [
      ...(compact ? [compaction] : []),
      functionCall('lookup', {}, { callId: 'lookup' }),
    ],
    [assistantMessage('done')],
  ]);
  const agent = new Agent({
    name: 'Editor',
    model,
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        execute: () => {
          if (!queueBeforeTool) inputQueue.addInput('detail');
          return 'ok';
        },
      }),
    ],
  });
  return { agent, inputQueue };
}

it.each([false, true])(
  'recovers a follow-up only if the failed compaction replacement did not commit (committed=%s)',
  async (committed) => {
    class ReplacingSession extends MemorySession {
      async replaceHistoryWithCompaction(
        items: Parameters<MemorySession['addItems']>[0],
      ) {
        if (committed) {
          await this.clearSession();
          await this.addItems(items);
        }
        throw new Error('replacement failed');
      }
    }
    const session = new ReplacingSession();
    const { agent, inputQueue } = toolWithFollowUp(true);
    await expect(run(agent, 'task', { session, inputQueue })).rejects.toThrow(
      'replacement failed',
    );
    expect(
      (await session.getItems()).filter(
        (i) => 'content' in i && i.content === 'detail',
      ),
    ).toHaveLength(committed ? 1 : 0);
    expect(inputQueue.takePendingInput()).toEqual(committed ? [] : ['detail']);
  },
);

it('resumes a streamed live compaction replacement without repeating its saved items', async () => {
  class ReplacingSession extends MemorySession {
    async replaceHistoryWithCompaction(
      items: Parameters<MemorySession['addItems']>[0],
    ) {
      await this.addItems(items);
      throw new Error('lost acknowledgement');
    }
  }
  const session = new ReplacingSession();
  const { agent, inputQueue } = toolWithFollowUp(true);
  const result = await run(agent, 'task', {
    session,
    inputQueue,
    stream: true,
  });
  await expect(result.completed).rejects.toThrow('lost acknowledgement');
  const resumed = await run(agent, result.state, { session, inputQueue });
  expect(resumed.finalOutput).toBe('done');
  expect(await session.getItems()).toMatchObject([
    { type: 'compaction' },
    { type: 'function_call' },
    { type: 'function_call_result' },
    { content: 'detail' },
    { role: 'assistant' },
  ]);
});

it('releases the queue before completed rejects on compaction after a saved fallback', async () => {
  class CompactingSession extends MemorySession {
    async runCompaction() {
      throw new Error('compaction failed');
    }
  }
  const session = new CompactingSession();
  const { agent, inputQueue } = toolWithFollowUp(false);
  const result = await run(agent, 'task', {
    session,
    inputQueue,
    stream: true,
    maxTurns: 1,
    errorHandlers: { maxTurns: () => ({ finalOutput: 'limit' }) },
  });
  const pending = await result.completed.catch((error) => {
    expect(error).toMatchObject({ message: 'compaction failed' });
    return inputQueue.takePendingInput();
  });
  expect(pending).toEqual(['detail']);
  expect((await session.getItems()).at(-1)).toMatchObject({
    role: 'assistant',
  });
});

it.each([
  { stream: false, sibling: true },
  { stream: true, sibling: false },
])(
  'resumes a guarded approval after a saved follow-up (stream=$stream, sibling=$sibling)',
  async ({ stream, sibling }) => {
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('detail');
    const session = new MemorySession();
    const calls: string[] = [];
    const model = new ScriptedModel([
      [assistantMessage('first')],
      [
        sibling
          ? functionCall('lookup', {}, { callId: 'lookup' })
          : {
              type: 'reasoning',
              id: 'rs_detail',
              content: [{ type: 'input_text', text: 'thought' }],
            },
        functionCall('publish', {}, { callId: 'publish' }),
      ],
    ]);
    const agent = new Agent({
      name: 'Editor',
      model,
      toolUseBehavior: 'stop_on_first_tool',
      outputGuardrails: [
        {
          name: 'check',
          execute: async () => ({ tripwireTriggered: false, outputInfo: null }),
        },
      ],
      tools: ['lookup', 'publish'].map((name) =>
        tool({
          name,
          description: 'Process detail.',
          parameters: z.object({}),
          needsApproval: name === 'publish',
          execute: () => {
            calls.push(name);
            return name;
          },
        }),
      ),
    });
    const opts = { session, inputQueue };
    const paused = stream
      ? await run(agent, 'task', { ...opts, stream: true })
      : await run(agent, 'task', opts);
    if ('completed' in paused) await paused.completed;
    expect(await session.getItems()).toMatchObject([
      { content: 'task' },
      { role: 'assistant' },
      { content: 'detail' },
    ]);
    paused.state.approve(paused.interruptions[0]);
    const result = stream
      ? await run(agent, paused.state, { ...opts, stream: true })
      : await run(agent, paused.state, opts);
    if ('completed' in result) await result.completed;
    expect(result.interruptions).toHaveLength(0);
    expect(calls).toEqual(sibling ? ['lookup', 'publish'] : ['publish']);
    expect(
      (await session.getItems()).filter(
        (i) => 'content' in i && i.content === 'detail',
      ),
    ).toHaveLength(1);
  },
);

it('recovers unsent input when a filter propagates a different run state', async () => {
  const inputQueue = new RunInputQueue();
  inputQueue.addInput('detail');
  const model = new ScriptedModel([[assistantMessage('first')]]);
  const agent = new Agent({ name: 'Editor', model });
  const reviewer = new Agent({
    name: 'Reviewer',
    model: new ScriptedModel([[assistantMessage('unused')]]),
    inputGuardrails: [
      {
        name: 'deny',
        runInParallel: false,
        execute: async () => ({ tripwireTriggered: true, outputInfo: null }),
      },
    ],
  });
  await expect(
    run(agent, 'task', {
      inputQueue,
      callModelInputFilter: async ({ modelData }) => {
        if (model.calls.length) await run(reviewer, modelData.input);
        return modelData;
      },
    }),
  ).rejects.toBeInstanceOf(InputGuardrailTripwireTriggered);
  expect(model.calls).toHaveLength(1);
  expect(inputQueue.takePendingInput()).toEqual(['detail']);
});

it.each([false, true])(
  'keeps a rewrapped answer once when a handoff drops earlier tools (stream=%s)',
  async (stream) => {
    const session = new MemorySession();
    const inputQueue = new RunInputQueue();
    const target = new Agent({
      name: 'Target',
      model: new ScriptedModel([[assistantMessage('done')]]),
    });
    const transfer = handoff(target, {
      inputFilter: (data) => ({
        ...data,
        preHandoffItems: data.preHandoffItems.flatMap((item) =>
          item instanceof RunMessageOutputItem
            ? [
                new RunMessageOutputItem(
                  // Rebuilding a message can change property order without changing content.
                  Object.assign(
                    { content: item.rawItem.content },
                    structuredClone(item.rawItem),
                  ),
                  item.agent,
                ),
              ]
            : [],
        ),
      }),
    });
    const model = new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'lookup' })],
      [assistantMessage('first', stream ? { id: 'msg_first' } : {})],
      [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
    ]);
    const agent = new Agent({
      name: 'Editor',
      model,
      handoffs: [transfer],
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up.',
          parameters: z.object({}),
          execute: () => 'ok',
        }),
      ],
    });
    const runner = new Runner({ tracingDisabled: true });
    runner.once('agent_end', () => inputQueue.addInput('detail'));
    const opts = { inputQueue, session };
    const result = stream
      ? await runner.run(agent, 'task', { ...opts, stream: true })
      : await runner.run(agent, 'task', opts);
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toBe('done');
    expect(await session.getItems()).toMatchObject([
      { content: 'task' },
      { type: 'function_call' },
      { type: 'function_call_result' },
      { role: 'assistant' },
      { content: 'detail' },
      { type: 'function_call' },
      { type: 'function_call_result' },
      { role: 'assistant' },
    ]);
  },
);

it.each([false, true])(
  'starts the handoff recipient with checked turn input (stream=%s)',
  async (stream) => {
    for (const blocked of [false, true]) {
      const inputQueue = new RunInputQueue();
      const target = new Agent({
        name: 'Target',
        model: new ScriptedModel([[assistantMessage('done')]]),
        inputGuardrails: [
          {
            name: 'check',
            runInParallel: false,
            execute: async () => ({
              tripwireTriggered: blocked,
              outputInfo: null,
            }),
          },
        ],
      });
      const source = new Agent({
        name: 'Source',
        handoffs: [target],
        model: new ScriptedModel([
          [functionCall('transfer_to_Target', {}, { callId: 'transfer' })],
        ]),
      });
      const runner = new Runner({ tracingDisabled: true });
      const seen: unknown[] = [];
      // Snapshot the input synchronously so later array mutations cannot hide ordering bugs.
      target.on('agent_start', (_, __, input) =>
        seen.push(['agent', structuredClone(input?.at(-1))]),
      );
      runner.on('agent_start', (_, agent, input) => {
        if (agent === target)
          seen.push(['runner', structuredClone(input?.at(-1))]);
      });
      inputQueue.addInput('detail');
      const runToEnd = async () => {
        const result = stream
          ? await runner.run(source, 'task', { inputQueue, stream: true })
          : await runner.run(source, 'task', { inputQueue });
        if ('completed' in result) await result.completed;
        return result.finalOutput;
      };
      if (blocked)
        await expect(runToEnd()).rejects.toBeInstanceOf(
          InputGuardrailTripwireTriggered,
        );
      else expect(await runToEnd()).toBe('done');
      expect(seen).toMatchObject(
        blocked
          ? []
          : [
              ['agent', { content: 'detail' }],
              ['runner', { content: 'detail' }],
            ],
      );
    }
  },
);

it.each([
  { stream: false, filter: false },
  { stream: true, filter: false },
  { stream: true, filter: 'last' },
  { stream: false, filter: 'saved copies' },
  { stream: true, filter: 'saved copies' },
  { stream: false, filter: 'unsaved copies' },
  { stream: true, filter: 'unsaved copies' },
  { stream: false, filter: 'mixed copies' },
  { stream: true, filter: 'mixed copies' },
])(
  'matches identical handoff answers only with known persistence (stream=$stream, filter=$filter)',
  async ({ stream, filter }) => {
    const session = new MemorySession();
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('detail');
    const recipient = new ScriptedModel([[assistantMessage('done')]]);
    const target = new Agent({
      name: 'Target',
      model: recipient,
    });
    const transfer = handoff(target, {
      inputFilter: filter
        ? (data) => {
            const answers = data.preHandoffItems.filter(
              (item) => item instanceof RunMessageOutputItem,
            );
            return {
              ...data,
              preHandoffItems:
                filter === 'last'
                  ? answers.slice(-1)
                  : answers.map(
                      (item) =>
                        new RunMessageOutputItem(
                          structuredClone(item.rawItem),
                          item.agent,
                        ),
                    ),
            };
          }
        : undefined,
    });
    const unsavedCopies = filter === 'unsaved copies';
    const firstAnswer = unsavedCopies ? 'Initial' : 'OK';
    const agent = new Agent({
      name: 'Editor',
      model: new ScriptedModel([
        [assistantMessage(firstAnswer)],
        [
          assistantMessage('OK'),
          functionCall('lookup', {}, { callId: 'lookup' }),
        ],
        ...(unsavedCopies
          ? [
              [
                assistantMessage('OK'),
                functionCall('lookup', {}, { callId: 'second' }),
              ],
            ]
          : []),
        [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
      ]),
      handoffs: [transfer],
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up.',
          parameters: z.object({}),
          execute: () => {
            // Admitting another update saves the second answer before transfer.
            if (filter === 'saved copies') inputQueue.addInput('after');
            return 'ok';
          },
        }),
      ],
    });
    const opts = { session, inputQueue };
    const execute = async () => {
      const result = stream
        ? await run(agent, 'task', { ...opts, stream: true })
        : await run(agent, 'task', opts);
      if ('completed' in result) await result.completed;
      return result;
    };
    if (filter === 'mixed copies') {
      await expect(execute()).rejects.toThrow('unambiguous prefix');
      expect(recipient.calls).toHaveLength(0);
      expect(await session.getItems()).toMatchObject([
        { content: 'task' },
        { content: [{ text: 'OK' }] },
        { content: 'detail' },
      ]);
      return;
    }
    const result = await execute();
    expect(result.finalOutput).toBe('done');
    expect(recipient.calls).toHaveLength(1);
    const messages = (await session.getItems()).filter(
      (i) => i.type === 'message',
    );
    expect(messages).toMatchObject([
      { content: 'task' },
      { content: [{ text: firstAnswer }] },
      { content: 'detail' },
      { content: [{ text: 'OK' }] },
      ...(unsavedCopies ? [{ content: [{ text: 'OK' }] }] : []),
      ...(filter === 'saved copies' ? [{ content: 'after' }] : []),
      { content: [{ text: 'done' }] },
    ]);
  },
);

it.each([false, true])(
  'defers a staged compaction marker before preparing the approved tool result (stream=%s)',
  async (stream) => {
    const inputQueue = new RunInputQueue();
    class Recipient extends ScriptedModel {
      getLiveInputMode() {
        return this.calls.length === 1
          ? ('defer' as const)
          : ('queue' as const);
      }
    }
    const model = new Recipient([
      [functionCall('lookup', {}, { callId: 'lookup' })],
      [assistantMessage('ready')],
      [assistantMessage('done')],
    ]);
    const agent = new Agent({
      name: 'Reviewer',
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
    const { state, interruptions } = await run(agent, 'start');
    state.addInput([
      {
        type: 'compaction',
        id: 'cmp_saved',
        created_by: 'compaction_endpoint',
        encrypted_content: 'test-marker',
      },
    ]);
    state.approve(interruptions[0]);
    const result = stream
      ? await run(agent, state, { inputQueue, stream: true })
      : await run(agent, state, { inputQueue });
    if ('completed' in result) await result.completed;
    expect(model.calls[1].request.input).toMatchObject([
      { content: 'start' },
      { type: 'function_call' },
      { type: 'function_call_result' },
    ]);
    expect(model.calls[2].request.input).toMatchObject([
      { type: 'compaction', id: 'cmp_saved' },
    ]);
    expect(result.state.pendingInput).toEqual([]);
  },
);
it('preserves the original streamed task if Session setup fails before a handoff follow-up', async () => {
  let failRead = false;
  class Session extends MemorySession {
    override async getSessionId() {
      if (failRead) {
        failRead = false;
        throw new Error('session unavailable');
      }
      return super.getSessionId();
    }
  }
  const session = new Session();
  const inputQueue = new RunInputQueue();
  inputQueue.addInput('detail');
  const model = new ScriptedModel([[assistantMessage('done')]]);
  const target = new Agent({ name: 'Target', model });
  const transfer = handoff(target, { inputFilter: removeAllTools });
  const source = new Agent({
    name: 'Source',
    handoffs: [transfer],
    model: new ScriptedModel([
      [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
    ]),
  });
  const result = await run(source, 'task', {
    session,
    inputQueue,
    stream: true,
    callModelInputFilter: ({ modelData, agent }) => {
      if (agent === target) failRead = true;
      return modelData;
    },
  });
  await expect(result.completed).rejects.toThrow('session unavailable');
  expect(model.calls).toHaveLength(0);
  const resumed = await run(source, result.state, { session, inputQueue });
  expect(resumed.finalOutput).toBe('done');
  expect(await session.getItems()).toMatchObject([
    { content: 'task' },
    { content: 'detail' },
    { role: 'assistant' },
  ]);
});

it.each([false, true])(
  'keeps filter additions saved at an approval pause on resume (stream=%s)',
  async (stream) => {
    const session = new MemorySession();
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('detail');
    const model = new ScriptedModel([
      [assistantMessage('draft')],
      [functionCall('lookup', {}, { callId: 'l' })],
      [functionCall('publish', {}, { callId: 'p' })],
      [assistantMessage('done')],
    ]);
    const agent = new Agent({
      name: 'Editor',
      model,
      tools: ['lookup', 'publish'].map((name) =>
        tool({
          name,
          description: name,
          parameters: z.object({}),
          needsApproval: name === 'publish',
          execute: () => 'ok',
        }),
      ),
    });
    const runner = new Runner({
      tracingDisabled: true,
      callModelInputFilter: ({ modelData }) =>
        modelData.input.some(
          (i) => i.type === 'function_call_result' && i.callId === 'l',
        )
          ? {
              input: [
                { type: 'message', role: 'system', content: 'guidance' },
                ...modelData.input,
              ],
            }
          : modelData,
    });
    const options = { session, inputQueue };
    const paused = stream
      ? await runner.run(agent, 'task', { ...options, stream: true })
      : await runner.run(agent, 'task', options);
    if ('completed' in paused) await paused.completed;
    const guidance = async () =>
      (await session.getItems()).filter(
        (i) => 'content' in i && i.content === 'guidance',
      );
    expect(await guidance()).toHaveLength(1);
    paused.state.approve(paused.interruptions[0]);
    const resumed = stream
      ? await runner.run(agent, paused.state, { ...options, stream: true })
      : await runner.run(agent, paused.state, options);
    if ('completed' in resumed) await resumed.completed;
    expect(resumed.finalOutput).toBe('done');
    expect(await guidance()).toHaveLength(1);
  },
);

it.each(['answer', 'tool', 'filter'])(
  'keeps filter order when a stream stops before writing admitted input (%s)',
  async (phase) => {
    const toolFirst = phase !== 'answer';
    const inputQueue = new RunInputQueue();
    const controller = new AbortController();
    let admitting = false;
    const session = ordinarySession(() => {
      if (admitting && phase !== 'filter') controller.abort();
    });
    inputQueue.addInput('detail');
    const model = new ScriptedModel([
      [
        toolFirst
          ? functionCall('lookup', {}, { callId: 'l' })
          : assistantMessage('draft'),
      ],
      [assistantMessage('done')],
    ]);
    const agent = new Agent({
      name: 'Editor',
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
    const runner = new Runner({
      tracingDisabled: true,
      callModelInputFilter: async ({ modelData }) => {
        admitting = model.calls.length === 1;
        if (admitting && phase === 'filter') {
          await Promise.resolve();
          controller.abort();
        }
        const guidance = {
          type: 'message',
          role: 'system',
          content: 'brief',
        } as const;
        return {
          input: [
            guidance,
            ...modelData.input,
            ...(admitting ? [{ ...guidance, content: 'last' }] : []),
          ],
        };
      },
    });
    const options = { session, inputQueue, stream: true } as const;
    const result = await runner.run(agent, 'task', {
      ...options,
      signal: controller.signal,
    });
    if (phase === 'filter') await result.completed;
    else
      await expect(result.completed).rejects.toMatchObject({
        name: 'AbortError',
      });
    expect(result.cancelled).toBe(true);
    const prefix = [{ content: 'brief' }, { content: 'task' }];
    expect(await session.getItems()).toMatchObject([
      ...prefix,
      ...(toolFirst ? [] : [{ role: 'assistant' }]),
    ]);
    const resumed = await runner.run(agent, result.state, options);
    await resumed.completed;
    expect(await session.getItems()).toMatchObject([
      ...prefix,
      ...(toolFirst
        ? [{ type: 'function_call' }, { type: 'function_call_result' }]
        : [{ role: 'assistant' }]),
      { content: 'detail' },
      { content: 'last' },
      { role: 'assistant' },
    ]);
  },
);

it.each([
  { stream: false, sandbox: false },
  { stream: true, sandbox: false },
  { stream: false, sandbox: true },
  { stream: true, sandbox: true },
  { stream: false, sandbox: 'omit marker', queueBeforeTool: false },
  { stream: true, sandbox: 'omit marker', queueBeforeTool: false },
  { stream: false, sandbox: 'omit marker', queueBeforeTool: true },
  { stream: true, sandbox: 'omit marker', queueBeforeTool: true },
])(
  'keeps injected context following a compacted tool result (stream=$stream, sandbox=$sandbox, queueBeforeTool=$queueBeforeTool)',
  async ({ stream, sandbox, queueBeforeTool = false }) => {
    class CopyContext extends Capability {
      readonly type = 'copy_context';
      override processContext(context: AgentInputItem[]) {
        return structuredClone(
          sandbox === 'omit marker'
            ? context.filter((item) => item.type !== 'compaction')
            : context,
        );
      }
    }
    const { agent: editor, inputQueue } = toolWithFollowUp(
      true,
      queueBeforeTool,
    );
    const agent = sandbox
      ? new SandboxAgent({
          name: editor.name,
          tools: editor.tools,
          model: editor.model,
          capabilities: [new CopyContext()],
        })
      : editor;
    const session = new MemorySession();
    const intro = {
      type: 'message',
      role: 'system',
      content: 'before lookup',
    } as const;
    const runner = new Runner({
      tracingDisabled: true,
      callModelInputFilter: ({ modelData }) => ({
        input: modelData.input.flatMap((item): AgentInputItem[] =>
          sandbox === 'omit marker' && item.type === 'function_call'
            ? [intro, item]
            : item.type === 'function_call_result'
              ? [
                  item,
                  {
                    type: 'message' as const,
                    role: 'system' as const,
                    content: 'guidance',
                  },
                ]
              : [item],
        ),
      }),
    });
    const opts = {
      session,
      inputQueue,
      sandbox: sandbox ? { session: scriptedSandboxSession() } : undefined,
    };
    if (stream)
      await (
        await runner.run(agent, 'task', { ...opts, stream: true })
      ).completed;
    else await runner.run(agent, 'task', opts);
    expect(await session.getItems()).toMatchObject([
      { type: 'compaction' },
      ...(sandbox === 'omit marker' ? [intro] : []),
      { type: 'function_call' },
      { type: 'function_call_result' },
      { content: 'guidance' },
      ...(queueBeforeTool ? [] : [{ content: 'detail' }]),
      { role: 'assistant' },
    ]);
  },
);

it('saves dispatched guidance with the compacted tool prefix when a later admission is cancelled', async () => {
  const inputQueue = new RunInputQueue();
  const controller = new AbortController();
  let admitting = false;
  const session = ordinarySession(() => {
    if (admitting) controller.abort();
  });
  const model = new ScriptedModel([
    [
      {
        type: 'compaction',
        id: 'cmp_inline',
        encrypted_content: 'ciphertext',
        created_by: 'compaction_endpoint',
      },
      functionCall('lookup', {}, { callId: 'first' }),
    ],
    [functionCall('lookup', {}, { callId: 'second' })],
    [assistantMessage('done')],
  ]);
  const agent = new Agent({
    name: 'Editor',
    model,
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        execute: () => {
          if (model.calls.length === 2) inputQueue.addInput('detail');
          return 'ok';
        },
      }),
    ],
  });
  const runner = new Runner({
    tracingDisabled: true,
    callModelInputFilter: ({ modelData }) => {
      admitting = model.calls.length === 2;
      return {
        input: modelData.input.flatMap((item): AgentInputItem[] =>
          item.type === 'function_call_result' && item.callId === 'first'
            ? [item, { type: 'message', role: 'system', content: 'guidance' }]
            : [item],
        ),
      };
    },
  });
  const opts = { session, inputQueue, stream: true } as const;
  const result = await runner.run(agent, 'task', {
    ...opts,
    signal: controller.signal,
  });
  await expect(result.completed).rejects.toMatchObject({ name: 'AbortError' });
  const dispatched = [
    { type: 'compaction' },
    { type: 'function_call', callId: 'first' },
    { type: 'function_call_result', callId: 'first' },
    { content: 'guidance' },
  ];
  expect(await session.getItems()).toMatchObject(dispatched);
  const resumed = await runner.run(agent, result.state, opts);
  await resumed.completed;
  expect(resumed.finalOutput).toBe('done');
  expect(await session.getItems()).toMatchObject([
    ...dispatched,
    { type: 'function_call', callId: 'second' },
    { type: 'function_call_result', callId: 'second' },
    { content: 'detail' },
    { role: 'assistant' },
  ]);
});

it.each([
  { stream: false, trailing: false },
  { stream: true, trailing: false },
  { stream: false, trailing: true },
  { stream: true, trailing: true },
])(
  'retains filtered input and completed tools when a queued turn trips an output guardrail (stream=$stream, trailing=$trailing)',
  async ({ stream, trailing }) => {
    const session = new MemorySession();
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('detail');
    const agent = new Agent({
      name: 'Editor',
      model: new ScriptedModel([
        [assistantMessage('draft')],
        [functionCall('lookup', {}, { callId: 'lookup' })],
        [assistantMessage('blocked')],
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
          name: 'block',
          execute: async ({ agentOutput }) => ({
            outputInfo: undefined,
            tripwireTriggered: agentOutput === 'blocked',
          }),
        },
      ],
    });
    const guidance = {
      type: 'message',
      role: 'system',
      content: 'guidance',
    } as const;
    const runner = new Runner({
      tracingDisabled: true,
      callModelInputFilter: ({ modelData }) => ({
        input: modelData.input.some(
          (item) => item.type === 'function_call_result',
        )
          ? trailing
            ? [...modelData.input, guidance]
            : [guidance, ...modelData.input]
          : modelData.input,
      }),
    });
    const opts = { session, inputQueue };
    const completion = stream
      ? (await runner.run(agent, 'task', { ...opts, stream: true })).completed
      : runner.run(agent, 'task', opts);
    await expect(completion).rejects.toBeInstanceOf(
      OutputGuardrailTripwireTriggered,
    );
    expect(await session.getItems()).toMatchObject([
      { content: 'task' },
      { content: [{ text: 'draft' }] },
      { content: 'detail' },
      ...(!trailing ? [guidance] : []),
      { type: 'function_call', callId: 'lookup' },
      { type: 'function_call_result', callId: 'lookup' },
      ...(trailing ? [guidance] : []),
    ]);
  },
);

it('does not count removed tools as saved recipient inputs after a cancelled handoff', async () => {
  const controller = new AbortController();
  let admitting = false;
  const session = ordinarySession(() => {
    if (admitting) controller.abort();
  });
  const inputQueue = new RunInputQueue();
  const recipient = new ScriptedModel([[assistantMessage('done')]]);
  const target = new Agent({ name: 'Target', model: recipient });
  const transfer = handoff(target, {
    inputFilter: removeAllTools,
    onHandoff: () => {
      inputQueue.addInput('one');
      inputQueue.addInput('two');
    },
  });
  const agent = new Agent({
    name: 'Editor',
    model: new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'lookup' })],
      [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
    ]),
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up.',
        parameters: z.object({}),
        execute: () => 'ok',
      }),
    ],
    handoffs: [transfer],
  });
  const runner = new Runner({
    tracingDisabled: true,
    callModelInputFilter: ({ modelData, agent }) => {
      admitting = agent === target;
      return {
        input: modelData.input.some(
          (item) => item.type === 'function_call_result',
        )
          ? [
              ...modelData.input,
              { type: 'message', role: 'system', content: 'guidance' },
            ]
          : modelData.input,
      };
    },
  });
  const opts = { session, inputQueue, stream: true } as const;
  const result = await runner.run(agent, 'task', {
    ...opts,
    signal: controller.signal,
  });
  await expect(result.completed).rejects.toMatchObject({ name: 'AbortError' });
  expect(recipient.calls).toHaveLength(0);
  const resumed = await runner.run(agent, result.state, opts);
  await resumed.completed;
  expect(resumed.finalOutput).toBe('done');
  expect(await session.getItems()).toMatchObject([
    { content: 'task' },
    { type: 'function_call', callId: 'lookup' },
    { type: 'function_call_result', callId: 'lookup' },
    { content: 'guidance' },
    { content: 'one' },
    { content: 'two' },
    { role: 'assistant' },
  ]);
});

function editorWithLookup(model: ScriptedModel) {
  return new Agent({
    name: 'Editor',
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
}

it.each([false, true])(
  'retains context after compaction before a tool call without another queued message (stream=%s)',
  async (stream) => {
    const session = new MemorySession();
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('detail');
    const agent = editorWithLookup(
      new ScriptedModel([
        [assistantMessage('draft')],
        [
          {
            type: 'compaction',
            id: 'cmp_inline',
            encrypted_content: 'ciphertext',
            created_by: 'compaction_endpoint',
          },
          functionCall('lookup', {}, { callId: 'l' }),
        ],
        [assistantMessage('done')],
      ]),
    );
    const runner = new Runner({
      tracingDisabled: true,
      callModelInputFilter: ({ modelData }) => ({
        input: modelData.input.flatMap((item): AgentInputItem[] =>
          item.type === 'compaction'
            ? [item, { type: 'message', role: 'system', content: 'guidance' }]
            : [item],
        ),
      }),
    });
    const opts = { session, inputQueue };
    if (stream)
      await (
        await runner.run(agent, 'task', { ...opts, stream: true })
      ).completed;
    else await runner.run(agent, 'task', opts);
    expect(await session.getItems()).toMatchObject([
      { type: 'compaction' },
      { content: 'guidance' },
      { type: 'function_call' },
      { type: 'function_call_result' },
      { content: [{ text: 'done' }] },
    ]);
  },
);

it('recovers a filtered stream cleanup append with a limited Session window', async () => {
  class WindowedSession extends MemorySession {
    override getItems(limit = 1) {
      return super.getItems(limit);
    }
    override async addItems(items: AgentInputItem[]) {
      await super.addItems(items);
      if (
        items.some(
          (item) => item.type === 'message' && item.content === 'guidance',
        )
      )
        throw new Error('lost acknowledgement');
    }
  }
  const session = new WindowedSession();
  const inputQueue = new RunInputQueue();
  inputQueue.addInput('detail');
  const agent = editorWithLookup(
    new ScriptedModel([
      [assistantMessage('draft')],
      [functionCall('lookup', {}, { callId: 'l' })],
      modelResponder(() => {
        throw new Error('offline');
      }),
      [assistantMessage('done')],
    ]),
  );
  const runner = new Runner({
    tracingDisabled: true,
    callModelInputFilter: ({ modelData }) => ({
      input: modelData.input.some(
        (item) => item.type === 'function_call_result',
      )
        ? [
            { type: 'message', role: 'system', content: 'guidance' },
            ...modelData.input,
          ]
        : modelData.input,
    }),
  });
  const opts = { session, inputQueue };
  const result = await runner.run(agent, 'task', { ...opts, stream: true });
  await expect(result.completed).rejects.toThrow('offline');
  const resumed = await runner.run(agent, result.state, opts);
  expect(resumed.finalOutput).toBe('done');
  expect(await session.getItems(Number.MAX_SAFE_INTEGER)).toMatchObject([
    { content: 'task' },
    { content: [{ text: 'draft' }] },
    { content: 'detail' },
    { content: 'guidance' },
    { type: 'function_call' },
    { type: 'function_call_result' },
    { content: [{ text: 'done' }] },
  ]);
});

it.each(['normal', 'stream', 'retry'])(
  'retains equal guidance for a new tool result after compaction (%s)',
  async (mode) => {
    class ReplacingSession extends MemorySession {
      async replaceHistoryWithCompaction(items: AgentInputItem[]) {
        await this.clearSession();
        await this.addItems(items);
        throw new Error('lost acknowledgement');
      }
    }
    const session =
      mode === 'retry' ? new ReplacingSession() : new MemorySession();
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('detail');
    const model = new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'first' })],
      [
        {
          type: 'compaction',
          id: 'cmp_window',
          encrypted_content: 'ciphertext',
          created_by: 'compaction_endpoint',
        },
        functionCall('lookup', {}, { callId: 'second' }),
      ],
      [assistantMessage('done')],
    ]);
    const agent = editorWithLookup(model);
    const guidance = {
      type: 'message',
      role: 'system',
      content: 'guidance',
    } as const;
    const runner = new Runner({
      tracingDisabled: true,
      callModelInputFilter: ({ modelData }) => ({
        // Prefix copies discarded by compaction must not reappear on retry.
        input: [
          ...(mode === 'retry' ? [guidance] : []),
          ...modelData.input.flatMap((item): AgentInputItem[] =>
            item.type === 'function_call_result' ? [item, guidance] : [item],
          ),
        ],
      }),
    });
    const opts = { session, inputQueue };
    if (mode === 'normal') await runner.run(agent, 'task', opts);
    else {
      const result = await runner.run(agent, 'task', { ...opts, stream: true });
      if (mode === 'retry') {
        await expect(result.completed).rejects.toThrow('lost acknowledgement');
        await runner.run(agent, result.state, opts);
      } else await result.completed;
    }
    expect(model.calls[1].request.input).toContainEqual(guidance);
    expect(model.calls[2].request.input).toContainEqual(guidance);
    expect(await session.getItems()).toMatchObject([
      { type: 'compaction' },
      { type: 'function_call', callId: 'second' },
      { type: 'function_call_result', callId: 'second' },
      guidance,
      { content: [{ text: 'done' }] },
    ]);
  },
);
