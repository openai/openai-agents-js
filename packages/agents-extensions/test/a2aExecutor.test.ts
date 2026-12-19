import { z } from 'zod';
import {
  Agent,
  MemorySession,
  RunContext,
  RunState,
  tool,
  type UnknownContext,
} from '@openai/agents-core';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  modelResponder,
} from '@openai/agents-core/testing';
import {
  AgentCard,
  Artifact,
  Task,
  Part,
  Role,
  GetTaskRequest,
  SendMessageRequest,
  TaskState,
  CancelTaskRequest,
} from '@a2a-js/sdk';
import {
  RequestMalformedError,
  UnsupportedOperationError,
} from '@a2a-js/sdk/errors';
import {
  DefaultRequestHandler,
  JsonRpcTransportHandler,
  InMemoryTaskStore,
  ServerCallContext,
} from '@a2a-js/sdk/server';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { A2AClient } from '../src/a2a';
import {
  A2ARequestHandler,
  A2ARetryableResumeError,
  withPublisher,
  type A2APublisher,
  type A2AExecutorOptions,
} from '@openai/agents-extensions/a2a/server';

const context = new ServerCallContext();
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

function request(taskId?: string, acceptedOutputModes?: string[]) {
  return SendMessageRequest.fromJSON({
    message: {
      role: 'ROLE_USER',
      messageId: crypto.randomUUID(),
      taskId,
      parts: [{ text: 'Stock' }, { data: { sku: 42 } }],
    },
    configuration: { acceptedOutputModes },
  });
}
function server<C = UnknownContext>(
  agent: Agent<C>,
  options?: A2AExecutorOptions<C>,
) {
  return new A2ARequestHandler(
    AgentCard.fromJSON({ capabilities: { streaming: true } }),
    new InMemoryTaskStore(),
    agent,
    {
      runConfig: { tracingDisabled: true },
      ...options,
    },
  );
}
function clientFor(handler: DefaultRequestHandler) {
  const rpcUrl = 'https://warehouse.example/rpc';
  const transport = new JsonRpcTransportHandler(handler);
  return new A2AClient({
    rpcUrl,
    card: AgentCard.fromJSON({
      supportedInterfaces: [
        { url: rpcUrl, protocolBinding: 'JSONRPC', protocolVersion: '1.0.1' },
      ],
    }),
    fetch: async (_, init) =>
      Response.json(
        await transport.handle(await new Response(init?.body).text(), context),
      ),
  });
}

function setup(options?: A2AExecutorOptions) {
  const model = new ScriptedModel([[assistantMessage('seven')]]);
  return {
    model,
    handler: server(new Agent({ name: 'Stock', model }), options),
  };
}

describe('A2ARequestHandler', () => {
  it('runs a local agent and exposes one typed artifact', async () => {
    const { handler, model } = setup();
    const task = await handler.sendMessage(
      request(undefined, ['Application/JSON; charset=utf-8']),
      context,
    );
    expect(task).toMatchObject({
      status: { state: TaskState.TASK_STATE_COMPLETED },
      artifacts: [
        {
          parts: [
            {
              mediaType: 'application/json',
              content: { $case: 'data', value: 'seven' },
            },
          ],
        },
      ],
    });
    expect(model.calls[0].streamed).toBe(false);
    expect(model.calls[0].request.input).toMatchObject([
      { content: 'Stock\n{"sku":42}' },
    ]);
  });
  // Build the outgoing part without using the lossy JSON-RPC decoder.
  const nullData: Part = {
    ...Part.fromJSON({}),
    content: { $case: 'data', value: null },
  };
  const wrappedNull = Part.fromJSON({ data: { value: null } });

  it('accepts nested null but cannot recover top-level null over JSON-RPC', async () => {
    const prepare = vi.fn(() => ({}));
    const { handler, model } = setup({ prepare });
    const client = clientFor(handler);
    expect(await client.sendMessage([nullData])).toMatchObject({
      status: { state: TaskState.TASK_STATE_FAILED },
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(model.calls).toHaveLength(0);

    expect(await client.sendMessage([wrappedNull])).toMatchObject({
      status: { state: TaskState.TASK_STATE_COMPLETED },
    });
    expect(model.calls[0].request.input).toMatchObject([
      { content: '{"value":null}' },
    ]);
  });

  it('rejects incompatible modes before executing and hides mapper errors', async () => {
    const inputMapper = vi.fn(() => {
      throw new Error('private input');
    });
    const { handler, model } = setup({ inputMapper });
    expect(
      await handler.sendMessage(request(undefined, ['audio/wav']), context),
    ).toMatchObject({
      status: {
        state: TaskState.TASK_STATE_FAILED,
        message: {
          parts: [
            { content: { value: 'Request text/plain or application/json.' } },
          ],
        },
      },
      artifacts: [],
    });
    expect(inputMapper).not.toHaveBeenCalled();
    const failed = await handler.sendMessage(request(), context);
    expect(failed).toMatchObject({
      status: { state: TaskState.TASK_STATE_FAILED },
    });
    expect(JSON.stringify(failed)).not.toContain('private input');
    expect(model.calls).toHaveLength(0);
  });
  it('cancels while the mapper is suspended without starting a run', async () => {
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const { handler, model } = setup({ inputMapper: () => gate });
    const stream = handler.sendMessageStream(request(), context);
    const first = (await stream.next()).value;
    if (first?.payload?.$case !== 'task') throw new Error('Missing task.');
    const id = first.payload.value.id;
    const canceled = await handler.cancelTask(
      CancelTaskRequest.fromJSON({ id }),
      context,
    );
    expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    release('late');
    const events = [];
    for await (const event of stream) events.push(event.payload);
    expect(events).toMatchObject([
      {
        $case: 'statusUpdate',
        value: { status: { state: TaskState.TASK_STATE_CANCELED } },
      },
    ]);
    expect(model.calls).toHaveLength(0);
  });
  it('publishes progress and snapshots complete artifacts through the protocol stream', async () => {
    let saved!: A2APublisher;
    const session = new MemorySession();
    const draft = Artifact.fromJSON({
      artifactId: 'draft',
      parts: [{ text: 'first' }],
    });
    const { handler } = setup({
      prepare: async () => ({
        session,
        hooks: withPublisher((publish) => (runner) => {
          saved = publish;
          runner.on('agent_start', () => {
            publish('Looking up stock');
            publish(draft);
            draft.parts = [];
          });
        }),
      }),
    });
    const events = [];
    for await (const event of handler.sendMessageStream(request(), context))
      events.push(event.payload);
    expect(events).toMatchObject([
      { $case: 'task' },
      {
        $case: 'statusUpdate',
        value: { status: { state: TaskState.TASK_STATE_WORKING } },
      },
      {
        $case: 'statusUpdate',
        value: {
          status: {
            message: { parts: [{ content: { value: 'Looking up stock' } }] },
          },
        },
      },
      {
        $case: 'artifactUpdate',
        value: {
          lastChunk: true,
          artifact: {
            artifactId: 'draft',
            parts: [{ content: { value: 'first' } }],
          },
        },
      },
      {
        $case: 'artifactUpdate',
        value: { artifact: { parts: [{ content: { value: 'seven' } }] } },
      },
      {
        $case: 'statusUpdate',
        value: { status: { state: TaskState.TASK_STATE_COMPLETED } },
      },
    ]);
    expect(() => saved('late')).toThrow(/closed/);
    expect(await session.getItems()).toHaveLength(2);
  });

  it('does not start a run for unsupported file parts', async () => {
    const { handler, model } = setup();
    const message = request();
    message.message!.parts[0].content = {
      $case: 'url',
      value: 'https://warehouse.example/report',
    };
    expect(await handler.sendMessage(message, context)).toMatchObject({
      status: { state: TaskState.TASK_STATE_FAILED },
    });
    expect(model.calls).toHaveLength(0);
  });

  async function pausedTask() {
    const store = new InMemoryTaskStore();
    const id = crypto.randomUUID();
    await store.save(
      Task.fromJSON({
        id,
        contextId: 'order',
        status: { state: TaskState.TASK_STATE_INPUT_REQUIRED },
      }),
      context,
    );
    return { store, id };
  }

  it('requires a user role on a new task and keeps it stable during dispatch', async () => {
    let receivedRole: Role | undefined;
    const { handler, model } = setup({
      prepare(request) {
        receivedRole = request.userMessage.role;
        return {};
      },
    });
    const req = request();
    req.message!.role = Role.ROLE_UNSPECIFIED;
    await expect(handler.sendMessage(req, context)).rejects.toBeInstanceOf(
      RequestMalformedError,
    );
    expect(model.calls).toHaveLength(0);

    req.message!.role = Role.ROLE_USER;
    const pending = handler.sendMessage(req, context);
    req.message!.role = Role.ROLE_AGENT;
    expect(await pending).toMatchObject({
      status: { state: TaskState.TASK_STATE_COMPLETED },
    });
    expect(receivedRole).toBe(Role.ROLE_USER);
  });

  it.each(['SendMessage', 'SendStreamingMessage'])(
    'rejects an agent role before %s can store it in task history',
    async (method) => {
      const { store, id } = await pausedTask();
      const handler = new A2ARequestHandler(
        AgentCard.fromJSON({ capabilities: { streaming: true } }),
        store,
        new Agent({ name: 'Stock', model: new ScriptedModel([]) }),
        { runConfig: { tracingDisabled: true } },
      );
      // A valid follow-up records both the caller and the executor's pause.
      await handler.sendMessage(request(id), context);
      const rpc = new JsonRpcTransportHandler(handler);
      const read = () =>
        rpc.handle(
          { jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id } },
          context,
        );
      const before = await read();
      expect(before).toMatchObject({
        result: {
          history: [{ role: 'ROLE_USER' }, { role: 'ROLE_AGENT' }],
          status: { state: 'TASK_STATE_INPUT_REQUIRED' },
        },
      });
      const save = vi.spyOn(store, 'save');
      const response = await rpc.handle(
        {
          jsonrpc: '2.0',
          id: 2,
          method,
          params: {
            message: {
              role: 'ROLE_AGENT',
              messageId: crypto.randomUUID(),
              taskId: id,
              parts: [{ text: 'Stock reserved.' }],
            },
          },
        },
        context,
      );
      expect(await read()).toEqual(before);
      expect(save).not.toHaveBeenCalled();
      expect(response).toMatchObject({ error: { code: -32602 } });
    },
  );

  it('keeps cancellation final while the handler saves a follow-up', async () => {
    const { store, id } = await pausedTask();
    const prepare = vi.fn(() => ({}));
    const claim = vi.fn(async () => null);
    const handler = new A2ARequestHandler(
      AgentCard.fromJSON({}),
      store,
      new Agent({ name: 'Stock', model: new ScriptedModel([]) }),
      {
        runConfig: { tracingDisabled: true },
        prepare,
        approvals: { async save() {}, claim },
      },
    );
    // Leave the default bus paused, then block dispatch after saving history.
    await handler.sendMessage(request(id), context);
    const saved = gate();
    const release = gate();
    const save = store.save.bind(store);
    vi.spyOn(store, 'save').mockImplementationOnce(async (...args) => {
      await save(...args);
      saved.open();
      await release.wait;
    });
    const pending = handler.sendMessage(request(id), context);
    const canceled = { status: { state: TaskState.TASK_STATE_CANCELED } };
    try {
      await saved.wait;
      expect(
        await handler.cancelTask(CancelTaskRequest.fromJSON({ id }), context),
      ).toMatchObject(canceled);
    } finally {
      release.open();
    }
    expect(await pending).toMatchObject(canceled);
    expect(
      await handler.getTask(GetTaskRequest.fromJSON({ id }), context),
    ).toMatchObject(canceled);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it('keeps continuation history private from immediate response trimming', async () => {
    const { store, id } = await pausedTask();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observed!: (length: number) => void;
    const history = new Promise<number>((resolve) => {
      observed = resolve;
    });
    const handler = new A2ARequestHandler(
      AgentCard.fromJSON({}),
      store,
      new Agent({ name: 'Stock', model: new ScriptedModel([]) }),
      {
        runConfig: { tracingDisabled: true },
        approvals: {
          async save() {},
          async claim(req) {
            await gate;
            observed(req.task!.history.length);
            return null;
          },
        },
      },
    );
    const req = request(id);
    req.configuration!.returnImmediately = true;
    req.configuration!.historyLength = 0;
    const snapshot = await handler.sendMessage(req, context);
    release();
    expect(await history).toBe(1);
    expect(snapshot).toMatchObject({
      history: [],
      status: { state: TaskState.TASK_STATE_WORKING },
    });
  });

  it('fails initial preparation even for a retryable resume error', async () => {
    const { handler, model } = setup({
      prepare() {
        throw new A2ARetryableResumeError('private lookup error');
      },
    });
    expect(await handler.sendMessage(request(), context)).toMatchObject({
      status: { state: TaskState.TASK_STATE_FAILED },
    });
    expect(model.calls).toHaveLength(0);
  });

  it.each(['prepare', 'factory', 'claim', 'snapshot', 'outputMapper'])(
    'fails closed on a %s error during continuation',
    async (stage) => {
      const model = new ScriptedModel([
        [functionCall('reserve', {}, { callId: 'claim-1' })],
        [assistantMessage('unexpected fresh run')],
      ]);
      const execute = vi.fn(async () => 'reserved');
      const agent = new Agent({
        name: 'Stock',
        model,
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          tool({
            name: 'reserve',
            description: 'Reserve stock.',
            parameters: z.object({}),
            needsApproval: true,
            execute,
          }),
        ],
      });
      let checkpoint = '';
      const claim = vi.fn(async () => {
        if (stage === 'claim') throw new Error('private store error');
        const state = await RunState.fromString(agent, checkpoint);
        // A JavaScript store might return the serialized checkpoint directly.
        if (stage === 'snapshot') return checkpoint as unknown as typeof state;
        state.approve(state.getInterruptions()[0]);
        return state;
      });
      const handler = server(agent, {
        prepare({ task }) {
          if (task && stage === 'factory')
            return { context: withPublisher(async () => ({})) };
          if (task && stage === 'prepare')
            throw new Error('private store error');
          return {};
        },
        approvals: {
          async save(_, state) {
            checkpoint = state.toString();
          },
          claim,
        },
        outputMapper() {
          throw new A2ARetryableResumeError('private store error');
        },
      });
      const paused = await handler.sendMessage(request(), context);
      if (!('id' in paused)) throw new Error('Expected task.');
      const result = await handler.sendMessage(request(paused.id), context);
      expect(result).toMatchObject({
        status: { state: TaskState.TASK_STATE_FAILED },
      });
      expect(JSON.stringify(result)).not.toContain('private store error');
      expect(model.calls).toHaveLength(1);
      expect(claim).toHaveBeenCalledTimes(
        ['prepare', 'factory'].includes(stage) ? 0 : 1,
      );
      expect(execute).toHaveBeenCalledTimes(stage === 'outputMapper' ? 1 : 0);
    },
  );

  it('rejects a duplicate artifact batch before publishing any of it', async () => {
    const artifact = Artifact.fromJSON({
      artifactId: 'result',
      parts: [{ text: 'first' }],
    });
    const { handler } = setup({
      outputMapper: async () => [artifact, artifact],
    });
    expect(await handler.sendMessage(request(), context)).toMatchObject({
      status: { state: TaskState.TASK_STATE_FAILED },
      artifacts: [],
    });
  });

  it('keeps approval private and uses the current context only after an authorized claim', async () => {
    type Job = { publish: A2APublisher };
    const reserve = vi.fn();
    const model = new ScriptedModel([
      [functionCall('reserve', {}, { callId: 'private-call' })],
    ]);
    const agent = new Agent<Job>({
      name: 'Reservation',
      model,
      toolUseBehavior: 'stop_on_first_tool',
      tools: [
        tool({
          name: 'reserve',
          description: 'Reserve stock.',
          parameters: z.object({}),
          needsApproval: true,
          execute: async (_, run) => {
            run!.context.publish('Reserving');
            reserve();
            return 'reserved';
          },
        }),
      ],
    });
    let checkpoint = '';
    let attempts = 0;
    let ready = false;
    const handler = server(agent, {
      prepare: () => {
        if (!ready && checkpoint)
          throw new A2ARetryableResumeError('private preparation error');
        return { context: withPublisher((publish) => ({ publish })) };
      },
      approvals: {
        async save(_, state) {
          checkpoint = state.toString();
        },
        async claim(_, job) {
          attempts++;
          if (attempts === 1) return null;
          if (attempts === 2)
            throw new A2ARetryableResumeError('private claim error');
          const state = await RunState.fromStringWithContext(
            agent,
            checkpoint,
            new RunContext(job!),
            { contextStrategy: 'replace' },
          );
          state.approve(state.getInterruptions()[0]);
          checkpoint = '';
          return state;
        },
      },
    });
    const client = clientFor(handler);
    const paused = await client.sendMessage('reserve');
    if (!('id' in paused)) throw new Error('Expected task.');
    expect(paused.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(JSON.stringify(paused)).not.toContain('private-call');
    expect(checkpoint).toContain('private-call');
    const answer = (acceptedOutputModes?: string[]) =>
      client.continueTask(paused.id, 'approved', { acceptedOutputModes });
    const pending = { status: { state: TaskState.TASK_STATE_INPUT_REQUIRED } };
    const retryable = {
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: {
          parts: [
            {
              content: {
                value: 'This task could not be resumed. Try again later.',
              },
            },
          ],
        },
      },
    };
    const unavailable = await answer();
    expect(unavailable).toMatchObject(retryable);
    expect(JSON.stringify(unavailable)).not.toContain(
      'private preparation error',
    );
    ready = true;
    expect(await answer(['audio/wav'])).toMatchObject({
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: {
          parts: [
            { content: { value: 'Request text/plain or application/json.' } },
          ],
        },
      },
    });
    expect(
      await client.continueTask(paused.id, [
        Part.fromJSON({ url: 'https://warehouse.example/report' }),
      ]),
    ).toMatchObject(pending);
    expect(await client.continueTask(paused.id, [nullData])).toMatchObject(
      pending,
    );
    expect(attempts).toBe(0);
    expect(await client.continueTask(paused.id, [wrappedNull])).toMatchObject({
      status: {
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        message: {
          parts: [{ content: { value: 'Awaiting application approval.' } }],
        },
      },
    });
    const unclaimed = await answer();
    expect(unclaimed).toMatchObject(retryable);
    expect(JSON.stringify(unclaimed)).not.toContain('private claim error');
    expect(reserve).not.toHaveBeenCalled();
    expect(await answer()).toMatchObject({
      id: paused.id,
      status: { state: TaskState.TASK_STATE_COMPLETED },
      artifacts: [{ parts: [{ content: { value: 'reserved' } }] }],
    });
    expect(reserve).toHaveBeenCalledOnce();
    expect(model.calls).toHaveLength(1);
  });

  it.each([
    ['fail', TaskState.TASK_STATE_FAILED],
    ['cancel', TaskState.TASK_STATE_CANCELED],
    ['recover', TaskState.TASK_STATE_COMPLETED],
  ] as const)(
    'keeps the task cancelable during sibling cleanup (%s)',
    async (outcome, expected) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const started = gate();
      const cleaning = gate();
      const release = gate();
      const child = new Agent({
        name: 'Inventory',
        model: new ScriptedModel([
          [
            functionCall('count', {}, { callId: 'count-1' }),
            functionCall('fail', {}, { callId: 'fail-1' }),
          ],
        ]),
        tools: [
          tool({
            name: 'count',
            description: 'Count stock.',
            timeoutMs: 10,
            parameters: z.object({}),
            async execute(_, _run, details) {
              details!.signal!.addEventListener('abort', cleaning.open, {
                once: true,
              });
              started.open();
              await release.wait;
              return 'seven';
            },
          }),
          tool({
            name: 'fail',
            description: 'Fail the batch.',
            parameters: z.object({}),
            errorFunction: null,
            async execute() {
              await started.wait;
              throw new Error('private failure');
            },
          }),
        ],
      });
      const agent =
        outcome === 'recover'
          ? new Agent({
              name: 'Parent',
              model: new ScriptedModel([
                [
                  functionCall(
                    'inventory',
                    { input: 'stock' },
                    { callId: 'inventory-1' },
                  ),
                ],
                [assistantMessage('Try again later.')],
              ]),
              tools: [
                child.asTool({
                  toolName: 'inventory',
                  toolDescription: 'Check stock.',
                }),
              ],
            })
          : child;
      const handler = server(agent);
      const stream = handler.sendMessageStream(request(), context);
      const first = (await stream.next()).value?.payload;
      if (first?.$case !== 'task') throw new Error('Expected task.');
      const id = first.value.id;
      const read = () =>
        handler.getTask(GetTaskRequest.fromJSON({ id }), context);
      // The handler only updates its store while the stream is being read.
      const drained = (async () => {
        const states = [];
        for await (const { payload } of stream) {
          if (payload?.$case === 'statusUpdate')
            states.push(payload.value.status?.state);
        }
        return states;
      })();
      try {
        await cleaning.wait;
        // The timeout must not let the Runner return before cleanup finishes.
        await vi.advanceTimersByTimeAsync(20);
        expect((await read()).status?.state).toBe(TaskState.TASK_STATE_WORKING);
        if (outcome === 'cancel') {
          const canceled = await handler.cancelTask(
            CancelTaskRequest.fromJSON({ id }),
            context,
          );
          expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
        }
      } finally {
        release.open();
      }
      expect(await drained).toEqual([TaskState.TASK_STATE_WORKING, expected]);
      const final = await read();
      expect(final.status?.state).toBe(expected);
      expect(final.artifacts).toHaveLength(outcome === 'recover' ? 1 : 0);
      expect(JSON.stringify(final)).not.toContain('private failure');
    },
  );

  it('fails without replaying a reservation if the next approval cannot be saved', async () => {
    const effects: string[] = [];
    const agent = new Agent({
      name: 'Warehouse',
      model: new ScriptedModel([
        [
          functionCall('reserve', {}, { callId: 'reserve-1' }),
          functionCall('ship', {}, { callId: 'ship-1' }),
        ],
      ]),
      tools: ['reserve', 'ship'].map((name) =>
        tool({
          name,
          description: name,
          parameters: z.object({}),
          needsApproval: true,
          async execute() {
            effects.push(name);
            return 'private receipt';
          },
        }),
      ),
    });
    let checkpoint = '';
    const claim = vi.fn(async () => {
      const state = await RunState.fromString(agent, checkpoint);
      checkpoint = '';
      state.approve(
        state.getInterruptions().find((item) => item.name === 'reserve')!,
      );
      return state;
    });
    const pending: (string | undefined)[][] = [];
    const handler = server(agent, {
      approvals: {
        claim,
        async save(_, state) {
          pending.push(state.getInterruptions().map((item) => item.name));
          if (effects.length)
            throw new A2ARetryableResumeError('private store failure');
          checkpoint = state.toString();
        },
      },
    });
    const paused = await handler.sendMessage(request(), context);
    if (!('id' in paused)) throw new Error('Expected task.');
    const followUp = () => handler.sendMessage(request(paused.id), context);
    const failed = await followUp();
    expect(failed).toMatchObject({
      status: { state: TaskState.TASK_STATE_FAILED },
      artifacts: [],
    });
    expect(JSON.stringify(failed)).not.toContain('private');
    await expect(followUp()).rejects.toBeInstanceOf(UnsupportedOperationError);
    expect(effects).toEqual(['reserve']);
    expect(pending).toEqual([['reserve', 'ship'], ['ship']]);
    expect(claim).toHaveBeenCalledOnce();
    expect(checkpoint).toBe('');
  });

  it('allows polling and canceling a running model after blank progress', async () => {
    const release = gate();
    const started = gate();
    const model = new ScriptedModel([
      modelResponder(async () => {
        started.open();
        await release.wait;
        return [assistantMessage('late')];
      }),
    ]);
    const handler = server(new Agent({ name: 'Stock', model }), {
      prepare: () => ({
        hooks: withPublisher((publish) => (runner) => {
          runner.on('agent_start', () => publish('\n'));
        }),
      }),
    });
    const client = clientFor(handler);
    const stream = handler.sendMessageStream(request(), context);
    try {
      const first = (await stream.next()).value?.payload;
      if (first?.$case !== 'task') throw new Error('Expected task.');
      const { id, contextId } = first.value;
      await started.wait;
      // Persist the initial WORKING status and the progress update.
      await stream.next();
      await stream.next();
      expect((await client.getTask(id)).status?.state).toBe(
        TaskState.TASK_STATE_WORKING,
      );
      expect(await client.cancelTask(id, { contextId })).toMatchObject({
        status: { state: TaskState.TASK_STATE_CANCELED },
        artifacts: [],
      });
      expect(model.calls[0].request.signal?.aborted).toBe(true);
    } finally {
      release.open();
    }
    const remaining = [];
    for await (const { payload } of stream) remaining.push(payload);
    expect(remaining).toMatchObject([
      {
        $case: 'statusUpdate',
        value: { status: { state: TaskState.TASK_STATE_CANCELED } },
      },
    ]);
  });
});
