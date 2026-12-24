import { z } from 'zod';
import { expect, it, onTestFinished } from 'vitest';
import {
  Agent,
  Skill,
  getTraceProcessors,
  setTraceProcessors,
  setTracingDisabled,
  type TurnSpanData,
  Runner,
  run,
  RunState,
  ModelBehaviorError,
  MemorySession,
  user,
  withTrace,
  shellTool,
  tool,
} from '@openai/agents-core';
import {
  toolSearchTool,
  webSearchTool,
  OpenAIResponsesModel,
  OpenAIChatCompletionsModel,
  OpenAIProvider,
} from '../src';
import OpenAI from 'openai';

const reasoning = {
  experimental: { persistent: { deadline: '24h' as const } },
};
const expiry = 'reasoning_deadline_exceeded';
const message = (text: string, phase = 'final_answer') => ({
  type: 'message',
  role: 'assistant',
  id: 'm' + text,
  phase,
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});
const records = [
  {
    type: 'reasoning_deadline',
    id: 'd',
    deadline: '2026-12-23T12:00:00Z',
    reason: 'activated',
  },
  {
    type: 'current_time_reminder',
    id: 't',
    current_time: '2026-12-22T12:00:00Z',
  },
  { type: 'reasoning', id: 'r', summary: [], encrypted_content: 'opaque' },
  message('Working', 'commentary'),
  { type: 'clock_call', id: 'c', call_id: 'cc' },
  {
    type: 'clock_call_output',
    id: 'o',
    call_id: 'cc',
    output: '2026-12-22T12:00:00Z',
  },
];
const pause = {
  id: 'paused',
  status: 'incomplete',
  incomplete_details: { reason: expiry },
  output: records,
};
const done = { id: 'done', status: 'completed', output: [message('Done')] };

// Exercise the real client serializer and SSE parser with a private offline transport.
function fixture(replies: Record<string, any>[], completed: unknown[] = []) {
  const requests: Record<string, any>[] = [];
  const client = new OpenAI({
    apiKey: 'offline',
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const reply = replies[requests.length];
      requests.push(body);
      const frames = [
        ...(requests.length === 1 ? completed : []),
        { type: 'response.' + (reply.status ?? 'completed'), response: reply },
      ];
      return new Response(
        body.stream
          ? frames
              .map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n')
              .join('')
          : JSON.stringify(reply),
        {
          headers: {
            'x-request-id': 'request-' + requests.length,
            'Content-Type': body.stream
              ? 'text/event-stream'
              : 'application/json',
          },
        },
      );
    },
  });
  const model = new OpenAIResponsesModel(client, 'offline');
  const agent = new Agent({
    name: 'Worker',
    model,
    modelSettings: { reasoning, store: false },
  });
  return { agent, requests, model, client };
}

it('requires explicit prompt tools before adding the hosted clock', async () => {
  const { model, requests } = fixture([done, done, done]);
  const config = {
    name: 'Worker',
    model,
    prompt: { promptId: 'pmpt_test' },
  };
  const agent = new Agent(config);
  const modelSettings = { reasoning };
  for (const worker of [
    new Agent({ ...config, modelSettings }),
    agent.clone({ modelSettings }),
  ]) {
    await expect(run(worker, 'Start')).rejects.toThrow('explicit tools');
  }
  expect(requests).toHaveLength(0);

  await run(agent.clone({ name: 'Ordinary' }), 'Start');
  await run(agent.clone({ modelSettings, tools: [] }), 'Start');
  await run(agent.clone({ modelSettings, tools: [webSearchTool()] }), 'Start');
  expect(requests[0]).not.toHaveProperty('tools');
  expect(requests[1].tools).toEqual([{ type: 'clock' }]);
  expect(requests[2].tools).toMatchObject([
    { type: 'web_search' },
    { type: 'clock' },
  ]);
});

it.each([true, false])(
  'records skill delivery only after persistent prompt validation, stream=%s',
  async (stream) => {
    const { model, requests } = fixture([done]);
    const agent = new Agent({
      name: 'Worker',
      model,
      modelSettings: { reasoning },
      prompt: { promptId: 'pmpt_test' },
      skills: [
        new Skill({
          name: 'guide',
          description: 'Guide',
          markdown: 'Check the batch.',
        }),
      ],
      skillConfig: { selectedSkills: ['guide'] },
    });
    const turns: TurnSpanData[] = [];
    const previous = getTraceProcessors();
    onTestFinished(() => {
      setTracingDisabled(true);
      setTraceProcessors([...previous]);
    });
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {},
        async shutdown() {},
        async forceFlush() {},
        async onSpanEnd(span) {
          if (span.spanData.type === 'turn')
            turns.push(span.spanData as TurnSpanData);
        },
      },
    ]);
    setTracingDisabled(false);
    const runner = new Runner({ traceIncludeSensitiveData: true });
    const dispatch = async (worker: typeof agent) => {
      const result = stream
        ? await runner.run(worker, 'Start', { stream: true })
        : await runner.run(worker, 'Start');
      if ('completed' in result) await result.completed;
    };
    await expect(dispatch(agent)).rejects.toThrow('explicit tools');
    expect(requests).toHaveLength(0);
    await dispatch(agent.clone({ tools: [] }));
    expect(requests).toHaveLength(1);
    expect(requests[0].instructions).toContain('Check the batch.');
    expect(turns.map((turn) => turn.skills)).toEqual([
      undefined,
      { instructions: ['standalone:guide'] },
    ]);
  },
);

it.each([true, false])(
  'preserves progress, clock and explicit renewal, stream=%s',
  async (stream) => {
    const { agent, requests } = fixture([
      {
        id: 'first',
        status: 'completed',
        end_turn: false,
        output: [message('Starting', 'commentary')],
      },
      pause,
      done,
    ]);
    const session = new MemorySession();
    const paused = stream
      ? await run(agent, 'Start', { stream: true, session })
      : await run(agent, 'Start', { session });
    if ('completed' in paused) await paused.completed;
    expect(paused.checkpointReason).toBe(expiry);
    expect(paused.interruptions).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(paused.rawResponses.at(-1)?.requestId).toBe('request-2');
    const state = await RunState.fromString(agent, paused.state.toString());
    const update = OpenAIResponsesModel.persistentReasoningUpdate();
    state.addInput([update]);
    const result = stream
      ? await run(agent, state, { session })
      : await run(agent, state, { session, stream: true });
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toBe('Done');
    expect(result.state.usage.requests).toBe(3);
    for (const request of requests) {
      expect(request.reasoning).toEqual(reasoning);
      expect(request.tools).toEqual([{ type: 'clock' }]);
      expect(request.include).toContain('reasoning.encrypted_content');
    }
    expect(requests[2].input.slice(-7).map((x: any) => x.type)).toEqual([
      ...records.map((x) => x.type),
      'configuration_update',
    ]);
    expect(requests[2].input.at(-1)).toEqual(update);
    expect(requests[2].input.at(-5).encrypted_content).toBe('opaque');
    expect(
      (await session.getItems()).filter(
        (x) => x.type === 'configuration_update',
      ),
    ).toHaveLength(1);
  },
);
it.each([true, false])(
  'rejects unsafe incomplete output, stream=%s',
  async (stream) => {
    for (const response of [
      { ...pause, incomplete_details: { reason: 'max_output_tokens' } },
      { ...pause, output: records.slice(0, -1) },
      { ...pause, output: [message('Answer')] },
      { ...pause, output: [{ type: 'reasoning', id: 'r', summary: [] }] },
      {
        ...pause,
        output: [
          {
            type: 'function_call',
            name: 'lookup',
            arguments: '{}',
            call_id: 'call',
          },
        ],
      },
    ]) {
      const { agent, requests } = fixture([response]);
      await expect(
        (async () => {
          if (stream)
            await (
              await run(agent, 'Go', { stream: true })
            ).completed;
          else await run(agent, 'Go');
        })(),
      ).rejects.toBeInstanceOf(ModelBehaviorError);
      expect(requests).toHaveLength(1);
    }
  },
);
it('merges out-of-order done items before accepting a partial SSE checkpoint', async () => {
  const frames = records
    .map((item, output_index) => ({
      type: 'response.output_item.done',
      output_index,
      item,
    }))
    .reverse();
  const { agent } = fixture(
    [{ ...pause, output: [records[1], records[3]] }],
    frames,
  );
  const result = await run(agent, 'Go', { stream: true });
  await result.completed;
  expect(result.checkpointReason).toBe(expiry);
  expect(result.history.slice(1).map((i) => i.type)).toEqual(
    records.map((i) => i.type),
  );
});

it('requires worker settings even when the server owns replay', async () => {
  const { agent, requests, model } = fixture([pause, done]);
  const result = await run(agent, 'Go', { previousResponseId: 'first' });
  const ordinary = new Agent({ name: 'Worker', model });
  const restored = await RunState.fromString(ordinary, result.state.toString());
  await expect(run(ordinary, restored)).rejects.toThrow('every worker');
  expect(requests).toHaveLength(1);
  const update = OpenAIResponsesModel.persistentReasoningUpdate();
  result.state.addInput([update]);
  expect((await run(agent, result.state)).finalOutput).toBe('Done');
  expect(requests[1]).toMatchObject({
    previous_response_id: 'paused',
    input: [update],
  });
});
it('does not extend an exhausted budget', async () => {
  const { agent, requests } = fixture([pause, done]);
  const result = await run(agent, 'Go', { maxTurns: 1 });
  expect(result.state.hasRemainingTurns).toBe(false);
  await expect(run(agent, result.state)).rejects.toThrow('Max turns');
  expect(requests).toHaveLength(1);
});
it.each([false, true])(
  'checks renewal input before dispatch or persistence, stream=%s',
  async (stream) => {
    const { agent, requests } = fixture([pause, done]);
    const session = new MemorySession();
    const { state } = await run(agent, 'Go', { session });
    state.addInput([OpenAIResponsesModel.persistentReasoningUpdate()]);
    agent.inputGuardrails.push({
      name: 'stop',
      runInParallel: true,
      execute: async () => ({ tripwireTriggered: true, outputInfo: 'blocked' }),
    });
    await expect(
      (async () => {
        if (stream)
          await (
            await run(agent, state, { stream: true, session })
          ).completed;
        else await run(agent, state, { session });
      })(),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
    expect(state.pendingInput).toHaveLength(1);
    expect(state.checkpointReason).toBe(expiry);
    expect(
      (await session.getItems()).some((i) => i.type === 'configuration_update'),
    ).toBe(false);
  },
);
it.each([false, true])(
  'requires a fresh filtered renewal without consuming the last turn, stream=%s',
  async (stream) => {
    const { agent, requests } = fixture([{ ...pause, output: [] }, done]);
    const update = OpenAIResponsesModel.persistentReasoningUpdate();
    const session = new MemorySession();
    const { state } = await run(agent, [update], { maxTurns: 2, session });
    const resume = async (drop: boolean) => {
      const runner = new Runner({
        callModelInputFilter: ({ modelData }) => ({
          ...modelData,
          input: drop ? modelData.input.slice(0, -1) : modelData.input,
        }),
      });
      const result = stream
        ? await runner.run(agent, state, { stream: true, session })
        : await runner.run(agent, state, { session });
      if ('completed' in result) await result.completed;
      return result.finalOutput;
    };

    await expect(resume(false)).rejects.toThrow('renewal');
    state.addInput([update]);
    await expect(resume(true)).rejects.toThrow('renewal');
    expect(state.checkpointReason).toBe(expiry);
    expect(state.hasRemainingTurns).toBe(true);
    expect(state.pendingInput).toEqual([update]);
    expect(await session.getItems()).toEqual([update]);
    expect(requests).toHaveLength(1);
    expect(await resume(false)).toBe('Done');
    expect(requests).toHaveLength(2);
    expect(requests[1].input).toEqual([update, update]);
  },
);
it('fails before dispatch on conflicts and keeps the pause retriable', async () => {
  const { agent, requests } = fixture([pause, done]);
  await expect(run(agent, 'Go', { conversationId: 'conv' })).rejects.toThrow(
    'Conversations',
  );
  const { state } = await run(agent, 'Go', { maxTurns: 2 });
  state.addInput([OpenAIResponsesModel.persistentReasoningUpdate()]);
  agent.modelSettings.providerData = { extraBody: { tools: [] } };
  await expect(run(agent, state)).rejects.toThrow('Conflicting');
  expect(state.hasRemainingTurns).toBe(true);
  expect(state.checkpointReason).toBe(expiry);
  delete agent.modelSettings.providerData;
  const restored = await RunState.fromString(agent, state.toString());
  await expect(
    run(agent, restored, {
      callModelInputFilter: ({ modelData }) => ({
        ...modelData,
        input: modelData.input.filter(
          (item) => item.type !== 'configuration_update',
        ),
      }),
    }),
  ).rejects.toThrow('renewal');
  expect((await run(agent, restored)).finalOutput).toBe('Done');
  expect(
    requests[1].input.filter(
      (item: any) => item.type === 'configuration_update',
    ),
  ).toHaveLength(1);
  expect(requests).toHaveLength(2);
});

it.each([true, false])(
  'continues after a hosted clock only when requested, continue=%s',
  async (again) => {
    const { agent, requests } = fixture([
      {
        id: 'clock',
        status: 'completed',
        output: records.slice(-2),
        end_turn: !again,
      },
      done,
    ]);
    agent.modelSettings.toolChoice = 'required';
    const result = await run(agent, 'Go');
    expect(result.finalOutput).toBe(again ? 'Done' : '');
    expect(requests).toHaveLength(again ? 2 : 1);
    expect(requests[0].tool_choice).toEqual('required');
    if (again) expect(requests[1].tool_choice).not.toBe('required');
  },
);

it('requires native settings for a saved v0.25 unknown provider record', async () => {
  const { agent, model, requests } = fixture([done]);
  const input = [
    {
      type: 'unknown' as const,
      providerData: OpenAIResponsesModel.persistentReasoningUpdate(),
    },
  ];
  await expect(
    run(new Agent({ name: 'Worker', model }), input),
  ).rejects.toThrow('every worker');
  expect(requests).toHaveLength(0);
  await run(agent, input);
  expect(requests[0].input).toEqual([
    OpenAIResponsesModel.persistentReasoningUpdate(),
  ]);
});
it.each([false, true])(
  'local adapter rejection leaves the last renewal available, stream=%s',
  async (stream) => {
    const { agent, client, requests } = fixture([pause, done]);
    const { state } = await run(agent, 'Go', { maxTurns: 2 });
    state.addInput([OpenAIResponsesModel.persistentReasoningUpdate()]);
    const chat = new Agent({
      name: 'Worker',
      model: new OpenAIChatCompletionsModel(client, 'offline'),
      modelSettings: { reasoning },
    });
    const copy = await RunState.fromString(chat, state.toString());
    await expect(
      (async () => {
        if (stream) await (await run(chat, copy, { stream: true })).completed;
        else await run(chat, copy);
      })(),
    ).rejects.toThrow('standard Responses');
    expect(copy.checkpointReason).toBe(expiry);
    expect(copy.hasRemainingTurns).toBe(true);
    expect(
      (await run(agent, await RunState.fromString(agent, copy.toString())))
        .finalOutput,
    ).toBe('Done');
    expect(requests).toHaveLength(2);
  },
);
it.each([false, true])(
  'replaces session history with an encrypted checkpoint summary, stream=%s',
  async (stream) => {
    const summary = {
      type: 'compaction',
      id: 'cmp',
      encrypted_content: 'sealed',
    };
    const { agent, requests } = fixture([
      { ...pause, output: [summary, records[0]] },
      done,
    ]);
    const session = new MemorySession();
    const result = stream
      ? await run(agent, 'Go', { stream: true, session })
      : await run(agent, 'Go', { session });
    if ('completed' in result) await result.completed;
    expect(result.checkpointReason).toBe(expiry);
    expect((await session.getItems())[0]).toMatchObject(summary);
    const restored = await RunState.fromString(agent, result.state.toString());
    restored.addInput([OpenAIResponsesModel.persistentReasoningUpdate()]);
    await run(agent, restored, { session });
    expect(
      requests[1].input.filter((i: any) => i.type === 'compaction'),
    ).toHaveLength(1);
  },
);
it.each([true, false])(
  'reconciles a renewal across workers when committed=%s',
  async (committed) => {
    class Session extends MemorySession {
      armed = true;
      async addItems(items: Parameters<MemorySession['addItems']>[0]) {
        if (
          this.armed &&
          items.some((i) => i.type === 'configuration_update')
        ) {
          this.armed = false;
          if (committed) await super.addItems(items);
          throw new Error('append lost');
        }
        await super.addItems(items);
      }
    }
    const session = new Session();
    const { agent, requests } = fixture([pause, done]);
    const { state } = await run(agent, 'Go', { session, maxTurns: 2 });
    state.addInput([OpenAIResponsesModel.persistentReasoningUpdate()]);
    await expect(run(agent, state, { session })).rejects.toThrow('append lost');
    expect(requests).toHaveLength(1);
    expect(state.hasRemainingTurns).toBe(true);
    const restored = await RunState.fromString(agent, state.toString());
    const result = await run(agent, restored, { session, stream: true });
    await result.completed;
    expect(result.finalOutput).toBe('Done');
    expect(
      (await session.getItems()).filter(
        (i) => i.type === 'configuration_update',
      ),
    ).toHaveLength(1);
    expect(
      requests[1].input.filter((i: any) => i.type === 'configuration_update'),
    ).toHaveLength(1);
  },
);
it.each([false, true])(
  'recovers commentary before local shell approval only, hosted=%s',
  async (hosted) => {
    const call = {
      type: 'shell_call',
      call_id: 'call',
      id: 'sh',
      status: 'completed',
      action: { commands: ['echo offline'] },
    };
    const { agent } = fixture(
      [
        { id: 'shell', output: [call] },
        { id: 'final', output: done.output },
      ],
      [records[3], call].map((item, output_index) => ({
        type: 'response.output_item.done',
        item,
        output_index,
      })),
    );
    agent.tools.push(
      hosted
        ? shellTool({ environment: { type: 'container_auto' } })
        : shellTool({
            needsApproval: true,
            shell: { run: async () => ({ output: [] }) },
          }),
    );
    const result = await run(agent, 'Go', { stream: true });
    if (hosted) {
      await expect(result.completed).rejects.toThrow('invalid terminal output');
      return;
    }
    await result.completed;
    expect(result.interruptions).toHaveLength(1);
    expect(result.rawResponses[0].requestId).toBe('request-1');
    result.state.approve(result.interruptions[0]);
    const resumed = await run(agent, result.state, { stream: true });
    await resumed.completed;
    expect(resumed.finalOutput).toBe('Done');
    expect(resumed.rawResponses[1].requestId).toBe('request-2');
  },
);

it.each(['low', 'high'])(
  'uses the latest wrapped effort when checking a compaction echo, echo=%s',
  async (effort) => {
    const summary = {
      type: 'compaction',
      id: 'cmp',
      encrypted_content: 'sealed',
    };
    const { model } = fixture([
      {
        ...done,
        output: [
          summary,
          { id: 'u', type: 'configuration_update', reasoning: { effort } },
          ...done.output,
        ],
      },
    ]);
    const agent = new Agent({ name: 'Worker', model });
    const result = run(agent, [
      { type: 'configuration_update', reasoning: { effort: 'high' } },
      {
        type: 'unknown',
        providerData: {
          type: 'configuration_update',
          reasoning: { effort: 'low' },
        },
      },
    ]);
    if (effort === 'low') expect((await result).finalOutput).toBe('Done');
    else await expect(result).rejects.toThrow('Only the application');
  },
);

it.each([true, false])(
  'replays only the terminal function status, supplied by terminal=%s',
  async (terminalStatus) => {
    const call = {
      type: 'function_call',
      call_id: 'call',
      name: 'lookup',
      arguments: '{}',
    };
    const completed = { ...call, status: 'completed' };
    const terminal = terminalStatus ? completed : call;
    const { agent, requests } = fixture(
      [{ id: 'work', status: 'completed', output: [terminal] }, done],
      [records[3], terminalStatus ? call : completed].map(
        (item, output_index) => ({
          type: 'response.output_item.done',
          item,
          output_index,
        }),
      ),
    );
    let calls = 0;
    agent.tools.push(
      tool({
        name: 'lookup',
        description: 'Lookup',
        parameters: z.object({}),
        execute: async () => {
          calls++;
          return 'found';
        },
      }),
    );
    const result = await run(agent, 'Go', { stream: true });
    await result.completed;
    expect(result.finalOutput).toBe('Done');
    expect(calls).toBe(1);
    expect(
      requests[1].input.find((item: any) => item.type === 'function_call'),
    ).toEqual(terminal);
  },
);

it.each(['pending', 'answered', 'server'])(
  'only recovers commentary for pending client search, %s',
  async (kind) => {
    const execution = kind === 'server' ? 'server' : 'client';
    const call = {
      type: 'tool_search_call',
      id: 'search',
      call_id: 'c',
      execution,
      status: 'completed',
      arguments: { query: 'lookup' },
    };
    const output = [
      call,
      ...(kind === 'answered'
        ? [
            {
              type: 'tool_search_output',
              id: 'out',
              call_id: 'c',
              status: 'completed',
              execution,
              tools: [],
            },
          ]
        : []),
    ];
    const { agent, requests } = fixture(
      [{ id: 'work', status: 'completed', output }, done],
      [
        {
          type: 'response.output_item.done',
          item: records[3],
          output_index: 0,
        },
      ],
    );
    let calls = 0;
    agent.tools.push(
      toolSearchTool({
        execution: 'client',
        execute: async () => {
          calls++;
          return null;
        },
      }),
    );
    const result = await run(agent, 'Go', { stream: true });
    if (kind === 'pending') {
      await result.completed;
      expect(result.finalOutput).toBe('Done');
      expect(requests[1].input.map((item: any) => item.type).slice(-3)).toEqual(
        ['message', 'tool_search_call', 'tool_search_output'],
      );
      expect(calls).toBe(1);
    } else {
      await expect(result.completed).rejects.toBeInstanceOf(ModelBehaviorError);
      expect(calls).toBe(0);
    }
  },
);

it('allows explicitly clearing inherited effort but rejects an active effort', async () => {
  const { agent, requests } = fixture([done]);
  const runner = new Runner({
    modelSettings: { reasoning: { effort: 'high' } },
  });
  await expect(runner.run(agent, 'Go')).rejects.toThrow(
    'Omit reasoning.effort',
  );
  expect(requests).toHaveLength(0);
  agent.modelSettings.reasoning = { ...reasoning, effort: null };
  expect((await runner.run(agent, 'Go')).finalOutput).toBe('Done');
  expect(requests[0].reasoning.experimental).toEqual(reasoning.experimental);
  expect(requests[0].reasoning.effort ?? null).toBeNull();
});

it.each([
  { stream: false, scenario: 'missing' },
  { stream: true, scenario: 'missing' },
  { stream: false, scenario: 'explicit' },
  { stream: false, scenario: 'named' },
  { stream: true, scenario: 'default' },
  { stream: false, scenario: 'hook' },
  { stream: false, scenario: 'effort' },
  { stream: true, scenario: 'effort' },
])(
  'validates the current worker before approved actions, stream=$stream, scenario=$scenario',
  async ({ stream, scenario }) => {
    const extraTurn = scenario === 'named';
    const { agent, requests, client } = fixture([
      {
        id: 'work',
        status: 'completed',
        output: [
          {
            type: 'function_call',
            id: 'f',
            call_id: 'c',
            name: 'write',
            arguments: '{}',
          },
        ],
      },
      ...(extraTurn
        ? [
            {
              id: 'working',
              status: 'completed',
              output: [message('Working', 'commentary')],
              end_turn: false,
            },
          ]
        : []),
      done,
    ]);
    let actions = 0;
    agent.tools.push(
      tool({
        name: 'write',
        description: 'Write',
        parameters: z.object({}),
        needsApproval: true,
        execute: async () => {
          actions++;
          return 'saved';
        },
      }),
    );
    const paused = await run(agent, 'Go', { maxTurns: extraTurn ? 3 : 2 });
    const worker =
      scenario === 'missing'
        ? agent.clone({ modelSettings: {} })
        : agent.clone({});
    if (scenario === 'explicit')
      worker.model = new OpenAIChatCompletionsModel(client, 'offline');
    if (scenario === 'named') worker.model = 'offline';
    if (scenario === 'default') worker.model = Agent.DEFAULT_MODEL_PLACEHOLDER;
    const state = await RunState.fromString(worker, paused.state.toString());
    state.approve(state.getInterruptions()[0]);
    const modelSettings =
      scenario === 'effort'
        ? { reasoning: { effort: 'high' as const } }
        : undefined;
    const runner = new Runner({
      modelSettings,
      modelProvider: new OpenAIProvider({
        openAIClient: client,
        useResponses: false,
      }),
    });
    const update = OpenAIResponsesModel.persistentReasoningUpdate();
    if (scenario === 'hook')
      runner.on('agent_tool_start', () => {
        worker.model = 'offline';
      });
    if (scenario !== 'missing') state.addInput([update]);
    else runner.on('agent_tool_start', () => state.addInput([update]));
    const attempt = stream
      ? runner
          .run(worker, state, { stream: true })
          .then((result) => result.completed)
      : runner.run(worker, state);
    const errors = {
      hook: 'model selection changed',
      effort: 'Omit reasoning.effort',
      missing: 'every worker',
    };
    await expect(attempt).rejects.toThrow(
      scenario === 'hook' || scenario === 'effort' || scenario === 'missing'
        ? errors[scenario]
        : 'standard Responses',
    );
    expect(actions).toBe(0);
    expect(requests).toHaveLength(1);
    expect(state.pendingInput).toEqual([update]);
    const supported = typeof worker.model === 'string' ? worker : agent;
    if (scenario === 'effort')
      supported.modelSettings.reasoning = { ...reasoning, effort: null };
    const restored = await RunState.fromString(supported, state.toString());
    // The same provider can change routes while the approved tool is running.
    const responses = new OpenAIProvider({
      openAIClient: client,
      useResponses: true,
    });
    const chat = new OpenAIProvider({
      openAIClient: client,
      useResponses: false,
    });
    let lookups = 0;
    const retry = new Runner({
      modelSettings,
      modelProvider: {
        getModel: (name) => {
          lookups++;
          return (actions && requests.length === 1 ? chat : responses).getModel(
            name,
          );
        },
      },
    });
    const resumed = stream
      ? await retry.run(supported, restored, { stream: true })
      : await retry.run(supported, restored);
    if ('completed' in resumed) await resumed.completed;
    expect(resumed.finalOutput).toBe('Done');
    expect(actions).toBe(1);
    expect(requests).toHaveLength(extraTurn ? 3 : 2);
    if (extraTurn) expect(lookups).toBe(2);
  },
);

it.each([
  { stream: false, loseReply: false },
  { stream: true, loseReply: true },
])(
  'keeps filter input separate from the renewal append, stream=$stream, loseReply=$loseReply',
  async ({ stream, loseReply }) => {
    const { agent, requests } = fixture([pause, done]);
    const session = new (class extends MemorySession {
      async addItems(items: Parameters<MemorySession['addItems']>[0]) {
        await super.addItems(items);
        if (
          loseReply &&
          items.some((item) => item.type === 'configuration_update')
        )
          throw new Error('Renewal acknowledgement lost');
      }
    })();
    let { state } = await run(agent, 'Start', { session });
    state.addInput([OpenAIResponsesModel.persistentReasoningUpdate()]);
    const runner = new Runner({
      callModelInputFilter: ({ modelData }) => ({
        ...modelData,
        input: [user('context'), ...modelData.input],
      }),
    });
    const resume = async () => {
      const result = stream
        ? await runner.run(agent, state, { session, stream: true })
        : await runner.run(agent, state, { session });
      if ('completed' in result) await result.completed;
      return result;
    };
    if (loseReply) {
      await expect(resume()).rejects.toThrow('Renewal acknowledgement lost');
      expect(requests).toHaveLength(1);
      state = await RunState.fromString(agent, state.toString());
      expect(state.checkpointReason).toBe(expiry);
    }
    expect((await resume()).finalOutput).toBe('Done');
    expect(requests).toHaveLength(2);
    for (const items of [requests[1].input, await session.getItems()]) {
      expect(
        items.filter((item: any) => item.type === 'configuration_update'),
      ).toHaveLength(1);
      expect(
        items.filter(
          (item: any) =>
            item.role === 'user' &&
            JSON.stringify(item.content).includes('context'),
        ),
      ).toHaveLength(1);
    }
  },
);

it('does not mistake an explicit provider effort for the named model default', async () => {
  const { client, requests } = fixture([done]);
  const agent = new Agent({ name: 'Worker', model: 'gpt-5.6-luna' });
  const runner = new Runner({
    modelProvider: new OpenAIProvider({
      openAIClient: client,
      useResponses: true,
    }),
    modelSettings: { reasoning, providerData: { reasoning_effort: 'high' } },
  });
  await expect(runner.run(agent, 'Go')).rejects.toThrow(
    'Omit reasoning.effort',
  );
  expect(requests).toHaveLength(0);
  runner.config.modelSettings = { reasoning };
  expect((await runner.run(agent, 'Go')).finalOutput).toBe('Done');
  expect(requests).toHaveLength(1);
});

it('checks explicit effort before direct Responses calls reach the transport', async () => {
  const { model, requests } = fixture([done]);
  const request = {
    input: 'Go',
    modelSettings: { reasoning, providerData: { reasoning_effort: 'high' } },
    tools: [],
    handoffs: [],
    outputType: 'text' as const,
    tracing: false as const,
  };
  await withTrace('direct model validation', async () => {
    await expect(model.getResponse(request)).rejects.toThrow(
      'Omit reasoning.effort',
    );
    await expect(
      model.getStreamedResponse(request)[Symbol.asyncIterator]().next(),
    ).rejects.toThrow('Omit reasoning.effort');
    expect(requests).toHaveLength(0);
    await model.getResponse({ ...request, modelSettings: { reasoning } });
    expect(requests).toHaveLength(1);
  });
});
