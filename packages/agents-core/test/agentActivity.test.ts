import { attachModelFailureUsage } from '../src/runner/usageTracking';
import logger from '../src/logger';

import { z } from 'zod';
import { FakeComputer, FakeEditor, FakeShell } from './stubs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  Agent,
  type AgentRunRef,
  MultiTracingProcessor,
  Runner,
  RunInputQueue,
  Usage,
  retryPolicies,
  handoff,
  RunState,
  RunContext,
  UserError,
  applyPatchTool,
  shellTool,
  computerTool,
  setTraceProcessors,
  setTracingDisabled,
  type TracingProcessor,
  tool,
  withAgentSpan,
  withTrace,
} from '../src';
import { defaultProcessor } from '../src/tracing/processor';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  modelError,
  modelResponse,
} from '../src/testing';

function processor(
  callbacks: Partial<TracingProcessor> = {},
): TracingProcessor {
  return {
    async onTraceStart() {},
    async onTraceEnd() {},
    async onSpanStart() {},
    async onSpanEnd() {},
    async shutdown() {},
    async forceFlush() {},
    ...callbacks,
  };
}

const started = vi.fn<(agent: AgentRunRef) => void>();

beforeEach(() => {
  started.mockClear();
  setTraceProcessors([processor({ onAgentRunStart: started })]);
  setTracingDisabled(false);
});

afterEach(() => {
  setTraceProcessors([defaultProcessor()]);
  setTracingDisabled(true);
});

it.each([false, true])(
  'keeps the turn available for a correction from onModelCallStart (stream=%s)',
  async (stream) => {
    class Interruptible extends ScriptedModel {
      getLiveInputMode() {
        return 'steer' as const;
      }
    }
    const inputQueue = new RunInputQueue();
    const model = new Interruptible([[assistantMessage('corrected')]]);
    const agent = new Agent({ name: 'Editor', model });
    setTraceProcessors([
      processor({
        onModelCallStart: vi
          .fn()
          .mockImplementationOnce(() => inputQueue.steer('correction')),
      }),
    ]);
    const runner = new Runner();
    const options = { inputQueue, maxTurns: 1 };
    const result = stream
      ? await runner.run(agent, 'draft', { ...options, stream: true })
      : await runner.run(agent, 'draft', options);
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toBe('corrected');
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0].request.input).toMatchObject([
      { content: 'draft' },
      { content: 'correction' },
    ]);
    expect(result.state._currentTurn).toBe(1);
  },
);

it('identifies only the runner agent span, even under a manual agent span', async () => {
  const agent = new Agent({
    name: 'Worker',
    model: new ScriptedModel([
      [assistantMessage('done')],
      [assistantMessage('done')],
    ]),
  });
  await withTrace('workflow', () =>
    withAgentSpan(
      async () => {
        await new Runner({ tracingDisabled: true }).run(agent, 'hello');
        expect(started).not.toHaveBeenCalled();
        const result = await new Runner().run(agent, 'hello');
        const span = result.state._currentAgentSpan!;
        expect(started).toHaveBeenCalledExactlyOnceWith({
          traceId: span.traceId,
          spanId: span.spanId,
        });
      },
      { data: { name: 'Worker' } },
    ),
  );
});

it.each([false, true])(
  'starts the agent before approved tool-only work (stream=%s)',
  async (stream) => {
    const local = vi.fn();
    setTraceProcessors([
      processor({ onAgentRunStart: started, onLocalToolStart: local }),
    ]);
    const agent = new Agent({
      name: 'Worker',
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up',
          parameters: z.object({}),
          needsApproval: true,
          execute: () => 'ok',
        }),
      ],
      toolUseBehavior: 'stop_on_first_tool',
      model: new ScriptedModel([
        [functionCall('lookup', {}, { callId: 'lookup' })],
      ]),
    });
    const runner = new Runner({ tracing: { includeTaskAndTurnSpans: stream } });
    const first = await runner.run(agent, 'hello');
    expect(local).not.toHaveBeenCalled();
    const state = stream
      ? await RunState.fromString<undefined, typeof agent>(
          agent,
          first.state.toString(),
        )
      : first.state;
    state.approve(state.getInterruptions()[0]);
    const resumed = stream
      ? await runner.run(agent, state, { stream: true })
      : await runner.run(agent, state);
    if ('completed' in resumed) await resumed.completed;
    expect(resumed.finalOutput).toBe('ok');
    expect(started).toHaveBeenCalledTimes(2);
    const [[original], [current]] = started.mock.calls;
    expect(original.spanId === current.spanId).toBe(!stream);
    expect(local).toHaveBeenCalledExactlyOnceWith(current);
    expect(started.mock.invocationCallOrder[1]).toBeLessThan(
      local.mock.invocationCallOrder[0],
    );
  },
);

it('counts local starts after both hooks even if validation prevents execution', async () => {
  const local = vi.fn();
  setTraceProcessors([processor({ onLocalToolStart: local })]);
  const execute = vi.fn(() => 'ok');
  const agent = new Agent({
    name: 'Worker',
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up',
        parameters: z.object({ id: z.number() }),
        execute,
      }),
    ],
    model: new ScriptedModel([
      [functionCall('lookup', { id: 'bad' }, { callId: 'invalid' })],
      [assistantMessage('done')],
      [functionCall('lookup', { id: 1 }, { callId: 'valid' })],
    ]),
  });
  const runner = new Runner();
  await runner.run(agent, 'hello');
  expect(local).toHaveBeenCalledOnce();
  agent.on('agent_tool_start', () => {
    throw new Error('stop');
  });
  await expect(runner.run(agent, 'again')).rejects.toThrow('stop');
  expect(local).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
});

it('counts native local actions under the same agent', async () => {
  const local = vi.fn();
  setTraceProcessors([
    processor({ onLocalToolStart: local, onAgentRunStart: started }),
  ]);
  const agent = new Agent({
    name: 'Worker',
    tools: [
      shellTool({ shell: new FakeShell() }),
      applyPatchTool({ editor: new FakeEditor() }),
      computerTool({ computer: new FakeComputer() }),
    ],
    model: new ScriptedModel([
      [
        {
          type: 'computer_call',
          id: 'click',
          callId: 'click',
          status: 'completed',
          action: { type: 'click', x: 1, y: 1, button: 'left' },
        },
        {
          type: 'shell_call',
          callId: 'shell',
          status: 'completed',
          action: { commands: ['echo ok'] },
        },
        {
          type: 'apply_patch_call',
          callId: 'patch',
          status: 'completed',
          operation: { type: 'delete_file', path: 'fixture.txt' },
        },
      ],
      [assistantMessage('done')],
    ]),
  });
  await new Runner().run(agent, 'hello');
  expect(started).toHaveBeenCalledOnce();
  expect(local.mock.calls).toEqual(Array(3).fill(started.mock.calls[0]));
});

it.each([
  { stream: false, success: true },
  { stream: false, success: false },
  { stream: true, success: true },
  { stream: true, success: false },
])(
  'reports one logical call with both attempts ($stream, $success)',
  async ({ stream, success }) => {
    const begin = vi.fn();
    const end = vi.fn<(agent: AgentRunRef, usage: Usage) => void>();
    setTraceProcessors([
      processor({
        onAgentRunStart: started,
        onModelCallStart: begin,
        onModelCallEnd: end,
      }),
    ]);
    const failure = new Error('retry');
    attachModelFailureUsage(
      failure,
      new Usage({ inputTokens: 10, outputTokens: 2 }),
    );
    const terminal = new Error('terminal');
    const last = new Usage({ inputTokens: 20, outputTokens: 1 });
    if (!success) attachModelFailureUsage(terminal, last);
    const model = new ScriptedModel([
      modelError(failure, { suggested: true, replaySafety: 'safe' }),
      success
        ? modelResponse({ usage: last, output: [assistantMessage('done')] })
        : modelError(terminal),
    ]);
    const agent = new Agent({
      name: 'Worker',
      model,
      modelSettings: {
        retry: {
          maxRetries: 1,
          policy: retryPolicies.providerSuggested(),
          backoff: { initialDelayMs: 0, jitter: false },
        },
      },
    });
    const runner = new Runner();
    const run = stream
      ? runner
          .run(agent, 'hello', { stream: true })
          .then((result) => result.completed)
      : runner.run(agent, 'hello');
    if (success) await run;
    else await expect(run).rejects.toThrow('terminal');
    expect(model.calls).toHaveLength(2);
    const ref = started.mock.calls[0][0];
    expect(begin).toHaveBeenCalledExactlyOnceWith(ref);
    expect(end).toHaveBeenCalledExactlyOnceWith(
      ref,
      expect.objectContaining({
        requests: 2,
        inputTokens: 30,
        outputTokens: 3,
        totalTokens: 33,
      }),
    );
    expect(
      end.mock.calls[0][1].requestUsageEntries?.map(
        (entry) => entry.totalTokens,
      ),
    ).toEqual([12, 21]);
  },
);

it('keeps counters separate from provider data, other processors and run usage', async () => {
  const end = vi.fn();
  const secret = 'provider-private-value';
  const log = vi.spyOn(logger, 'error').mockImplementation(() => {
    throw new Error('log failed');
  });
  const mutate = vi.fn((_agent: AgentRunRef, usage: Usage) => {
    usage.totalTokens = 100;
    usage.inputTokensDetails[0].cached_tokens = 101;
    usage.requestUsageEntries![0].outputTokensDetails.reasoning_tokens = 102;
    throw new Error(secret);
  });
  try {
    setTraceProcessors([
      processor(),
      processor({
        onModelCallStart: async () => {
          throw new Error(secret);
        },
        onModelCallEnd: mutate,
      }),
      processor({ onModelCallEnd: end }),
    ]);
    const usage = new Usage({
      inputTokens: 5,
      outputTokens: 2,
      inputTokensDetails: { cached_tokens: 2, other: { secret } },
      outputTokensDetails: { reasoning_tokens: 1, raw: secret },
      requestUsageEntries: [
        {
          inputTokens: 5,
          outputTokens: 2,
          totalTokens: 7,
          endpoint: secret,
          outputTokensDetails: { reasoning_tokens: 1, raw: secret },
        },
      ],
    });
    const result = await new Runner({ traceIncludeSensitiveData: false }).run(
      new Agent({
        name: 'Worker',
        model: new ScriptedModel([
          modelResponse({ usage, output: [assistantMessage(secret)] }),
        ]),
      }),
      'hello',
    );
    expect(mutate).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([log.mock.calls, end.mock.calls])).not.toContain(
      secret,
    );
    for (const counters of [
      end.mock.calls[0][1],
      result.state.usage,
      result.rawResponses[0].usage,
    ]) {
      expect(counters.totalTokens).toBe(7);
      expect(counters.inputTokensDetails[0].cached_tokens).toBe(2);
      expect(
        counters.requestUsageEntries[0].outputTokensDetails.reasoning_tokens,
      ).toBe(1);
    }
  } finally {
    log.mockRestore();
  }
});

it('keeps nonnumeric wire totals out of aggregate and per-request counters', async () => {
  // Chat Completions can preserve a malformed total in the original accounting.
  const counts = JSON.parse(
    '{"inputTokens":11,"outputTokens":7,"totalTokens":"private-total"}',
  );
  const usage = new Usage({ ...counts, requestUsageEntries: [counts] });
  const end = vi.fn();
  setTraceProcessors([processor({ onModelCallEnd: end })]);
  const result = await new Runner({ traceIncludeSensitiveData: false }).run(
    new Agent({
      name: 'Worker',
      model: new ScriptedModel([
        modelResponse({ usage, output: [assistantMessage('done')] }),
      ]),
    }),
    'hello',
  );
  expect(result.rawResponses[0].usage.totalTokens).toBe('private-total');
  const expected = { inputTokens: 11, outputTokens: 7, totalTokens: 18 };
  expect(end.mock.calls[0][1]).toMatchObject({
    ...expected,
    requestUsageEntries: [expected],
  });
});

it('omits an end without recorded usage and stops reporting when disabled mid-run', async () => {
  const begin = vi.fn();
  const end = vi.fn();
  setTraceProcessors([
    processor({
      onAgentRunStart: started,
      onModelCallStart: begin,
      onModelCallEnd: end,
    }),
  ]);
  const agent = new Agent({
    name: 'Worker',
    model: new ScriptedModel([
      modelError(new Error('unreported')),
      [assistantMessage('done')],
    ]),
  });
  const runner = new Runner();
  await expect(runner.run(agent, 'hello')).rejects.toThrow('unreported');
  runner.on('agent_start', () => setTracingDisabled(true));
  await runner.run(agent, 'hello');
  expect(started).toHaveBeenCalledTimes(2);
  expect(begin).toHaveBeenCalledOnce();
  expect(end).not.toHaveBeenCalled();
});

it('attributes calls to distinct agent spans across handoff', async () => {
  const begin = vi.fn();
  const local = vi.fn();
  setTraceProcessors([
    processor({
      onAgentRunStart: started,
      onModelCallStart: begin,
      onLocalToolStart: local,
    }),
  ]);
  const destination = handoff(
    new Agent({
      name: 'Destination',
      model: new ScriptedModel([[assistantMessage('done')]]),
    }),
  );
  const agent = new Agent({
    name: 'Source',
    handoffs: [destination],
    model: new ScriptedModel([
      [functionCall(destination.toolName, {}, { callId: 'transfer' })],
    ]),
  });
  await new Runner().run(agent, 'hello');
  expect(started).toHaveBeenCalledTimes(2);
  expect(started.mock.calls[0][0].spanId).not.toEqual(
    started.mock.calls[1][0].spanId,
  );
  expect(begin.mock.calls).toEqual(started.mock.calls);
  expect(local).not.toHaveBeenCalled();
});

it('stops dispatch to replaced processors and observes later events in the new set', async () => {
  const old = vi.fn();
  const next = vi.fn();
  // The import and require entry points can use separate module instances.
  vi.resetModules();
  const other = await import('../src/tracing/processor');
  expect(other.MultiTracingProcessor).not.toBe(MultiTracingProcessor);
  const group = new other.MultiTracingProcessor();
  group.addTraceProcessor(
    processor({ onAgentRunStart: started, onModelCallStart: next }),
  );
  setTraceProcessors([
    processor({
      onAgentRunStart() {
        setTraceProcessors([group]);
      },
    }),
    processor({ onAgentRunStart: old }),
  ]);
  await new Runner().run(
    new Agent({
      name: 'Worker',
      model: new ScriptedModel([[assistantMessage('done')]]),
    }),
    'hello',
  );
  expect(old).not.toHaveBeenCalled();
  expect(started).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'restarts agent counters after a failed request preparation with task tracing off (stream=%s)',
  async (stream) => {
    const begin = vi.fn();
    const end = vi.fn();
    setTraceProcessors([
      processor({
        onAgentRunStart: started,
        onModelCallStart: begin,
        onModelCallEnd: end,
      }),
    ]);
    const agent: Agent<any, any> = new Agent({
      name: 'Worker',
      outputType: z.object({ value: z.custom() }),
      model: new ScriptedModel([
        modelResponse({
          output: [assistantMessage('{"value":"ok"}')],
          usage: new Usage({ inputTokens: 2, outputTokens: 1 }),
        }),
      ]),
    });
    const runner = new Runner({ tracing: { includeTaskAndTurnSpans: false } });
    const first = new RunState(new RunContext(), 'hello', agent, 1);
    await expect(runner.run(agent, first)).rejects.toBeInstanceOf(UserError);
    expect(begin).not.toHaveBeenCalled();
    const restored = await RunState.fromString(agent, first.toString());
    agent.outputType = z.object({ value: z.string() });
    const result = stream
      ? await runner.run(agent, restored, { stream: true })
      : await runner.run(agent, restored);
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toEqual({ value: 'ok' });
    expect(started).toHaveBeenCalledTimes(2);
    const ref = started.mock.calls[1][0];
    expect(begin).toHaveBeenCalledExactlyOnceWith(ref);
    expect(end).toHaveBeenCalledExactlyOnceWith(
      ref,
      expect.objectContaining({ totalTokens: 3 }),
    );
  },
);

it.each(['shell', 'patch'])(
  'honors cancellation in the %s start observer',
  async (kind) => {
    const controller = new AbortController();
    const shell = new FakeShell();
    const editor = new FakeEditor();
    const cancelled = vi.fn();
    const reason = new Error('cancel');
    setTraceProcessors([
      processor({
        onLocalToolStart: () => controller.abort(reason),
        async onSpanEnd(span) {
          if (span.spanData.type === 'function') cancelled(span.error);
        },
      }),
    ]);
    const agent = new Agent({
      name: 'Worker',
      tools: [shellTool({ shell }), applyPatchTool({ editor })],
      model: new ScriptedModel([
        [
          kind === 'shell'
            ? {
                type: 'shell_call',
                callId: 'command',
                status: 'completed',
                action: { commands: ['echo ok'] },
              }
            : {
                type: 'apply_patch_call',
                callId: 'patch',
                status: 'completed',
                operation: { type: 'delete_file', path: 'fixture.txt' },
              },
        ],
      ]),
    });
    const runner = new Runner();
    const outputs: string[] = [];
    runner.on('agent_tool_end', (_ctx, _agent, _tool, output) =>
      outputs.push(output),
    );
    await expect(
      runner.run(agent, 'hello', { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(shell.calls).toEqual([]);
    expect(editor.operations).toEqual([]);
    expect(outputs).toEqual(['aborted']);
    expect(cancelled).toHaveBeenCalledWith({
      message: 'Function span cancelled',
    });
  },
);

it.each(['stream', 'cooperative', 'default'])(
  'keeps staged server input replayable if an observer cancels before dispatch (%s)',
  async (mode) => {
    const controller = new AbortController();
    const reason = new Error('cancel before send');
    const execute = vi.fn(() => 'ok');
    const model = new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'lookup' })],
      [assistantMessage('done')],
    ]);
    const agent = new Agent({
      name: 'Worker',
      model,
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up',
          parameters: z.object({}),
          needsApproval: true,
          execute,
        }),
      ],
    });
    const runner = new Runner();
    const options = {
      conversationId: 'conversation-1',
      cooperativeCancellation: mode === 'cooperative',
    };
    const { state } = await runner.run(agent, 'hello', options);
    state.approve(state.getInterruptions()[0]!);
    state.addInput('deliver once');
    const pending = state.pendingInput;
    setTraceProcessors([
      processor({ onModelCallStart: () => controller.abort(reason) }),
    ]);
    const before = state._currentTurn;
    if (mode === 'stream') {
      const streamed = await runner.run(agent, state, {
        conversationId: options.conversationId,
        stream: true,
        signal: controller.signal,
      });
      await streamed.completed;
      expect(streamed.cancelled).toBe(true);
    } else {
      await expect(
        runner.run(agent, state, { ...options, signal: controller.signal }),
      ).rejects.toBe(reason);
    }
    expect(model.calls).toHaveLength(1);
    expect(state._currentTurn).toBe(before);
    expect(state.pendingInput).toEqual(pending);
    const restored = await RunState.fromString<undefined, typeof agent>(
      agent,
      state.toString(),
    );
    expect((await runner.run(agent, restored, options)).finalOutput).toBe(
      'done',
    );
    expect(model.calls).toHaveLength(2);
    const input = model.calls[1].request.input;
    expect(
      Array.isArray(input) &&
        input.filter(
          (item) => item.type === 'message' && item.content === 'deliver once',
        ),
    ).toHaveLength(1);
    expect(execute).toHaveBeenCalledOnce();
  },
);
