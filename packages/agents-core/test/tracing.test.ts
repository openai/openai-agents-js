import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from 'vitest';

import {
  timeIso,
  defaultTracingIdGenerator,
  generateTraceId,
  generateSpanId,
  generateGroupId,
  removePrivateFields,
  NOOP_TRACE_OR_SPAN_ID,
} from '../src/tracing/utils';

import { z } from 'zod';
import { tool } from '../src/tool';
import {
  ToolCallError,
  ToolInputGuardrailTripwireTriggered,
  ToolOutputGuardrailTripwireTriggered,
} from '../src/errors';
import {
  defineToolInputGuardrail,
  type ToolGuardrailFunctionOutput,
  ToolGuardrailFunctionOutputFactory as decision,
} from '../src/toolGuardrail';
import { Trace, NoopTrace } from '../src/tracing/traces';

import {
  Span,
  type FunctionSpanData,
  CustomSpanData,
  ResponseSpanData,
  NoopSpan,
} from '../src/tracing/spans';

import {
  BatchTraceProcessor,
  ConsoleSpanExporter,
  MultiTracingProcessor,
  TracingExporter,
  TracingProcessor,
  defaultProcessor,
} from '../src/tracing/processor';

import coreLogger from '../src/logger';

import {
  withTrace,
  withTraceContext,
  getCurrentTraceContext,
  getCurrentTrace,
  getCurrentSpan,
  dispatchSpan,
  dispatchSpanEnd,
  dispatchSpanStart,
  dispatchTrace,
  addTraceProcessor,
  supportsTraceProcessorManagement,
  getTraceProcessors,
  removeTraceProcessor,
  setTraceProcessors,
  setTracingDisabled,
  setTracingIdGenerator,
  setTracingContextStorage,
  setCurrentSpan,
  resetCurrentSpan,
} from '../src/tracing';
import type {
  TraceContextSnapshot,
  TracingContextStorage,
} from '../src/tracing';

import {
  withFunctionSpan,
  withAgentSpan,
  createAgentSpan,
  withCustomSpan,
} from '../src/tracing/createSpans';

import { TraceProvider, getGlobalTraceProvider } from '../src/tracing/provider';

import { Runner } from '../src/run';
import { RunInputQueue } from '../src';
import { Agent } from '../src/agent';
import { StreamedRunResult } from '../src/result';
import { RunContext } from '../src/runContext';
import { RunState } from '../src/runState';
import { fakeModelMessage, ScriptedModelProvider } from './stubs';
import { Usage } from '../src/usage';
import { setDefaultModelProvider } from '../src/providers';
import { AsyncLocalStorage as BrowserAsyncLocalStorage } from '../src/shims/shims-browser';
import { supportsProcessLifecycleEvents as workerdSupportsProcessLifecycleEvents } from '../src/shims/shims-workerd';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  modelResponse,
  modelResponder,
  modelStream,
} from '../src/testing';
import type { StreamEvent } from '../src/types/protocol';

const ALS_SYMBOL = Symbol.for('openai.agents.core.asyncLocalStorage');
const originalProcessMaxListeners = process.getMaxListeners();

// This file intentionally constructs many providers to exercise lifecycle
// listeners. Raise the limit locally so Node does not report a false leak.
process.setMaxListeners(originalProcessMaxListeners + 20);
afterAll(() => {
  process.setMaxListeners(originalProcessMaxListeners);
});

class TestExporter implements TracingExporter {
  public exported: Array<(Trace | Span<any>)[]> = [];

  async export(items: (Trace | Span<any>)[]): Promise<void> {
    // Push a shallow copy so that later mutations don't affect stored value
    this.exported.push([...items]);
  }
}

class TestProcessor implements TracingProcessor {
  public tracesStarted: Trace[] = [];
  public tracesEnded: Trace[] = [];
  public spansStarted: Span<any>[] = [];
  public spansEnded: Span<any>[] = [];

  async onTraceStart(trace: Trace): Promise<void> {
    this.tracesStarted.push(trace);
  }
  async onTraceEnd(trace: Trace): Promise<void> {
    this.tracesEnded.push(trace);
  }
  async onSpanStart(span: Span<any>): Promise<void> {
    this.spansStarted.push(span);
  }
  async onSpanEnd(span: Span<any>): Promise<void> {
    this.spansEnded.push(span);
  }
  async shutdown(): Promise<void> {
    /* noop */
  }
  async forceFlush(): Promise<void> {
    /* noop */
  }
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Promise<unknown>).finally === 'function'
  );
}

class StackTracingContextStorage implements TracingContextStorage {
  runCalls = 0;
  enterWithCalls = 0;
  #stack: any[] = [];

  run<TResult>(store: any, callback: () => TResult): TResult {
    this.runCalls += 1;
    this.#stack.push(store);

    const restore = () => {
      this.#stack.pop();
    };

    try {
      const result = callback();
      if (isPromiseLike(result)) {
        return result.finally(restore) as TResult;
      }
      restore();
      return result;
    } catch (error) {
      restore();
      throw error;
    }
  }

  getStore() {
    return this.#stack.at(-1);
  }

  enterWith(store: any) {
    this.enterWithCalls += 1;
    if (this.#stack.length > 0) {
      this.#stack[this.#stack.length - 1] = store;
    } else {
      this.#stack.push(store);
    }
  }
}

// -----------------------------------------------------------------------------------------
// Tests for utils.ts.
// -----------------------------------------------------------------------------------------

describe('tracing/utils', () => {
  it('timeIso returns ISO‑8601 timestamps', () => {
    const iso = timeIso();
    // Date constructor will throw for invalid ISO strings
    const parsed = new Date(iso);
    expect(Number.isNaN(parsed.getTime())).toBe(false);
  });

  it('generateTraceId / SpanId / GroupId follow expected format and uniqueness', () => {
    const traceId = generateTraceId();
    const spanId = generateSpanId();
    const groupId = generateGroupId();

    expect(traceId).toMatch(/^trace_[a-f0-9]{32}$/);
    expect(spanId).toMatch(/^span_[a-f0-9]{24}$/);
    expect(groupId).toMatch(/^group_[a-f0-9]{24}$/);

    // uniqueness check – extremely low probability of collision
    expect(generateTraceId()).not.toEqual(traceId);
    expect(generateSpanId()).not.toEqual(spanId);
    expect(generateGroupId()).not.toEqual(groupId);
  });

  it('removePrivateFields removes keys starting with "_"', () => {
    const obj = { a: 1, _b: 2, c: 3, _d: 4 };
    const cleaned = removePrivateFields(obj);
    expect(cleaned).toEqual({ a: 1, c: 3 });
  });
});

// -----------------------------------------------------------------------------------------
// Tests for Span / Trace core behavior.
// -----------------------------------------------------------------------------------------

describe('Trace & Span lifecycle', () => {
  const processor = new TestProcessor();
  beforeEach(() => {
    setTracingDisabled(false);
  });
  afterEach(() => {
    setTracingDisabled(true);
  });

  it('Trace start/end invokes processor callbacks', async () => {
    const trace = new Trace({ name: 'test-trace' }, processor);

    await trace.start();
    expect(processor.tracesStarted).toContain(trace);

    await trace.end();
    expect(processor.tracesEnded).toContain(trace);
  });

  it('Span start/end/error/clone works as expected', () => {
    const data: CustomSpanData = {
      type: 'custom',
      name: 'span',
      data: { x: 1 },
    };
    const span = new Span(
      {
        traceId: 'trace_123',
        data,
        traceMetadata: { source: 'trace' },
      },
      processor,
    );

    // start
    span.start();
    expect(processor.spansStarted).toContain(span);
    expect(span.startedAt).not.toBeNull();

    // error
    span.setError({ message: 'boom' });
    expect(span.error).toEqual({ message: 'boom' });

    // end
    span.end();
    expect(processor.spansEnded).toContain(span);
    expect(span.endedAt).not.toBeNull();

    // clone produces deep copy retaining ids but not referential equality
    const clone = span.clone();
    expect(clone).not.toBe(span);
    expect(clone.spanId).toBe(span.spanId);
    expect(clone.traceId).toBe(span.traceId);
    expect(clone.traceMetadata).toEqual(span.traceMetadata);

    // JSON output contains expected shape
    const json = span.toJSON() as any;
    expect(json.object).toBe('trace.span');
    expect(json.id).toBe(span.spanId);
    expect(json.trace_id).toBe(span.traceId);
    expect(json.span_data).toHaveProperty('type', 'custom');
  });

  it('records errors in wrapped spans and clears current span', async () => {
    let capturedSpan: Span<any> | undefined;
    let caught: unknown;

    await withTrace('failing-span', async () => {
      try {
        await withCustomSpan(
          async (span) => {
            capturedSpan = span;
            const error = new Error('boom') as Error & {
              data?: { reason: string };
            };
            error.data = { reason: 'oops' };
            throw error;
          },
          { data: { name: 'Custom' } },
        );
      } catch (error) {
        caught = error;
      }

      expect(getCurrentSpan()).toBeNull();
    });

    expect(caught).toBeInstanceOf(Error);
    expect(capturedSpan?.error).toEqual({
      message: 'boom',
      data: { reason: 'oops' },
    });
  });

  it('propagates tracing api key from trace to spans', async () => {
    await withTrace(
      'workflow',
      async () => {
        const trace = getCurrentTrace();
        expect(trace?.tracingApiKey).toBe('run-key');
        const span = createAgentSpan({ data: { name: 'span' } });
        expect(span.tracingApiKey).toBe('run-key');
      },
      { tracingApiKey: 'run-key' },
    );
  });

  it('propagates trace metadata from trace to spans', async () => {
    await withTrace(
      'workflow',
      async () => {
        const trace = getCurrentTrace();
        expect(trace?.metadata).toEqual({ source: 'run' });
        const span = createAgentSpan({ data: { name: 'span' } });
        expect(span.traceMetadata).toEqual({ source: 'run' });
      },
      { metadata: { source: 'run' } },
    );
  });

  it('supports processor metadata lookup by span.traceId', async () => {
    class MetadataPropagatingProcessor implements TracingProcessor {
      public traceMetadata = new Map<string, Record<string, any>>();
      public lookedUpMetadata: Record<string, any> | undefined;
      public spanTraceMetadata: Record<string, any> | undefined;

      async onTraceStart(trace: Trace): Promise<void> {
        if (trace.metadata) {
          this.traceMetadata.set(trace.traceId, { ...trace.metadata });
        }
      }

      async onTraceEnd(): Promise<void> {}

      async onSpanStart(): Promise<void> {}

      async onSpanEnd(span: Span<any>): Promise<void> {
        if (span.spanData.type !== 'agent') {
          return;
        }

        this.lookedUpMetadata = this.traceMetadata.get(span.traceId);
        this.spanTraceMetadata = span.traceMetadata;
      }

      async shutdown(): Promise<void> {}

      async forceFlush(): Promise<void> {}
    }

    const metadata = {
      userId: 'u_123',
      chatType: 'support',
    };
    const processor = new MetadataPropagatingProcessor();
    setTraceProcessors([processor]);

    await withTrace(
      'workflow',
      async () => {
        await withAgentSpan(async () => {}, { data: { name: 'agent' } });
      },
      { metadata },
    );

    expect(processor.lookedUpMetadata).toEqual(metadata);
    expect(processor.spanTraceMetadata).toEqual(metadata);
  });

  it('only serializes tracing api key when explicitly requested', () => {
    const trace = new Trace({
      name: 'test-trace',
      tracingApiKey: 'secret-key',
    });

    const defaultJson = trace.toJSON();
    expect(defaultJson).not.toHaveProperty('tracing_api_key');

    const withKey = trace.toJSON({ includeTracingApiKey: true }) as any;
    expect(withKey.tracing_api_key).toBe('secret-key');
  });

  it('returns the existing global trace provider when present', () => {
    const symbol = Symbol.for('openai.agents.core.traceProvider');
    const globalHolder = globalThis as unknown as Record<
      symbol | string,
      TraceProvider | undefined
    >;
    const original = globalHolder[symbol];
    const provider = new TraceProvider();

    globalHolder[symbol] = provider;

    expect(getGlobalTraceProvider()).toBe(provider);

    if (typeof original === 'undefined') {
      delete globalHolder[symbol];
    } else {
      globalHolder[symbol] = original;
    }
  });

  it('reports an older global provider before an integration registers', () => {
    const legacy = { registerProcessor: vi.fn(), setProcessors: vi.fn() };
    vi.stubGlobal(Symbol.for('openai.agents.core.traceProvider'), legacy);
    try {
      const processor = new TestProcessor();
      const guidance = /upgrade.*@openai\/agents-core.*same version/i;
      expect(supportsTraceProcessorManagement()).toBe(false);
      expect(getTraceProcessors).toThrow(guidance);
      expect(() => removeTraceProcessor(processor)).toThrow(guidance);
      expect(legacy.registerProcessor).not.toHaveBeenCalled();
      expect(legacy.setProcessors).not.toHaveBeenCalled();

      addTraceProcessor(processor);
      expect(legacy.registerProcessor).toHaveBeenCalledWith(processor);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('deduplicates provider shutdown calls', async () => {
    const provider = new TraceProvider();
    const processor = new TestProcessor();
    processor.shutdown = vi.fn(async () => {});
    provider.setProcessors([processor]);

    await Promise.all([provider.shutdown(), provider.shutdown()]);
    await provider.shutdown();

    expect(processor.shutdown).toHaveBeenCalledTimes(1);
  });

  it('registers beforeExit cleanup as a one-shot listener', () => {
    const onceSpy = vi.spyOn(process, 'once');
    const onSpy = vi.spyOn(process, 'on');
    new TraceProvider();

    const beforeExitListener = onceSpy.mock.calls.find(
      ([event]) => event === 'beforeExit',
    )?.[1];

    expect(beforeExitListener).toEqual(expect.any(Function));

    if (typeof beforeExitListener === 'function') {
      process.off('beforeExit', beforeExitListener);
    }
    for (const [event, listener] of onSpy.mock.calls) {
      if (
        (event === 'SIGINT' ||
          event === 'SIGTERM' ||
          event === 'unhandledRejection') &&
        typeof listener === 'function'
      ) {
        process.off(event, listener);
      }
    }

    onceSpy.mockRestore();
    onSpy.mockRestore();
  });

  it('does not register process cleanup listeners in workerd', async () => {
    const onceSpy = vi.spyOn(process, 'once');
    const onSpy = vi.spyOn(process, 'on');

    vi.resetModules();
    vi.doMock('@openai/agents-core/_shims', async () => {
      const actual = await vi.importActual('@openai/agents-core/_shims');
      return {
        ...(actual as Record<string, unknown>),
        supportsProcessLifecycleEvents: workerdSupportsProcessLifecycleEvents,
      };
    });

    try {
      const { TraceProvider: WorkerdTraceProvider } =
        await import('../src/tracing/provider');
      new WorkerdTraceProvider();

      expect(workerdSupportsProcessLifecycleEvents()).toBe(false);
      expect(onceSpy).not.toHaveBeenCalledWith(
        'beforeExit',
        expect.any(Function),
      );
      expect(
        onSpy.mock.calls.filter(
          ([event]) =>
            event === 'SIGINT' ||
            event === 'SIGTERM' ||
            event === 'unhandledRejection',
        ),
      ).toEqual([]);
    } finally {
      onceSpy.mockRestore();
      onSpy.mockRestore();
      vi.resetModules();
      vi.doUnmock('@openai/agents-core/_shims');
    }
  });

  it('does not force exit when beforeExit tracing cleanup times out', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit should not be called');
    }) as never);
    const onceSpy = vi.spyOn(process, 'once');
    const onSpy = vi.spyOn(process, 'on');

    try {
      const provider = new TraceProvider();
      const processor = new TestProcessor();
      processor.shutdown = vi.fn(
        () => new Promise<void>(() => {}),
      ) as TestProcessor['shutdown'];
      provider.setProcessors([processor]);

      const beforeExitListener = onceSpy.mock.calls.find(
        ([event]) => event === 'beforeExit',
      )?.[1];
      expect(beforeExitListener).toEqual(expect.any(Function));

      const cleanupPromise =
        typeof beforeExitListener === 'function'
          ? beforeExitListener(0 as never)
          : Promise.resolve();
      await vi.advanceTimersByTimeAsync(5000);
      await cleanupPromise;

      expect(warnSpy).toHaveBeenCalledWith(
        'Tracing cleanup timed out; continuing exit',
      );
      expect(processor.shutdown).toHaveBeenCalledWith(5000);
      expect(exitSpy).not.toHaveBeenCalled();

      if (typeof beforeExitListener === 'function') {
        process.off('beforeExit', beforeExitListener);
      }
      for (const [event, listener] of onSpy.mock.calls) {
        if (
          (event === 'SIGINT' ||
            event === 'SIGTERM' ||
            event === 'unhandledRejection') &&
          typeof listener === 'function'
        ) {
          process.off(event, listener);
        }
      }
    } finally {
      warnSpy.mockRestore();
      exitSpy.mockRestore();
      onceSpy.mockRestore();
      onSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('clears shutdown timeout when tracing buffer is empty', async () => {
    vi.useFakeTimers();

    try {
      const processor = new BatchTraceProcessor(new TestExporter());

      await processor.shutdown(5000);

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to module provider when global registration fails', () => {
    const symbol = Symbol.for('openai.agents.core.traceProvider');
    const globalHolder = globalThis as unknown as Record<
      symbol | string,
      TraceProvider | undefined
    >;
    const original = globalHolder[symbol];
    delete globalHolder[symbol];

    const originalDescriptor = Object.getOwnPropertyDescriptor;
    const originalDefine = Object.defineProperty;
    const descriptorSpy = vi
      .spyOn(Object, 'getOwnPropertyDescriptor')
      .mockImplementation((target, propertyKey) => {
        if (target === globalHolder && propertyKey === symbol) {
          return undefined;
        }
        return originalDescriptor(target, propertyKey);
      });
    const defineSpy = vi
      .spyOn(Object, 'defineProperty')
      .mockImplementation((target, propertyKey, attributes) => {
        if (target === globalHolder && propertyKey === symbol) {
          throw new Error('defineProperty blocked');
        }
        return originalDefine(target, propertyKey, attributes);
      });

    const provider = getGlobalTraceProvider();
    expect(provider).toBeInstanceOf(TraceProvider);
    expect(globalHolder[symbol]).toBeUndefined();
    expect(getGlobalTraceProvider()).toBe(provider);

    defineSpy.mockRestore();
    descriptorSpy.mockRestore();

    if (typeof original === 'undefined') {
      delete globalHolder[symbol];
    } else {
      globalHolder[symbol] = original;
    }
  });
});

describe('Span creation inherits tracing fields from parents', () => {
  const provider = new TraceProvider();
  beforeEach(() => {
    provider.setDisabled(false);
  });

  it('inherits from parent trace', () => {
    const trace = provider.createTrace({
      tracingApiKey: 'trace-key',
      metadata: { source: 'trace' },
    });
    const span = provider.createSpan(
      { data: { type: 'custom', name: 's', data: {} } },
      trace,
    );
    expect(span.tracingApiKey).toBe('trace-key');
    expect(span.traceMetadata).toEqual({ source: 'trace' });
  });

  it('inherits from parent span', () => {
    const trace = provider.createTrace({
      tracingApiKey: 'trace-key',
      metadata: { source: 'trace' },
    });
    const parent = provider.createSpan(
      { data: { type: 'custom', name: 'p', data: {} } },
      trace,
    );
    const child = provider.createSpan(
      { data: { type: 'custom', name: 'c', data: {} } },
      parent,
    );
    expect(child.tracingApiKey).toBe('trace-key');
    expect(child.traceMetadata).toEqual({ source: 'trace' });
  });
});

describe('Runner tracing configuration', () => {
  beforeEach(() => {
    setDefaultModelProvider(new ScriptedModelProvider());
    setTracingDisabled(false);
  });

  afterEach(() => {
    setTraceProcessors([defaultProcessor()]);
    setTracingDisabled(true);
  });

  class CallIdProcessor extends TestProcessor {
    onFunctionToolCallId =
      vi.fn<NonNullable<TracingProcessor['onFunctionToolCallId']>>();
  }

  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  function guardedLookup(
    check: (stage: 'input' | 'output') => Promise<ToolGuardrailFunctionOutput>,
    output = 'unavailable',
    needsApproval = false,
  ) {
    const execute = vi.fn(async () => output);
    const agent = new Agent({
      name: 'Reader',
      model: new ScriptedModel([
        [functionCall('lookup', { key: 'private-key' }, { callId: 'read' })],
      ]),
      toolUseBehavior: 'stop_on_first_tool',
      tools: [
        tool({
          name: 'lookup',
          description: 'Read a value.',
          parameters: z.object({ key: z.string() }),
          needsApproval,
          inputGuardrails: [{ name: 'policy', run: () => check('input') }],
          outputGuardrails: [{ name: 'policy', run: () => check('output') }],
          execute,
        }),
      ],
    });
    return { agent, execute };
  }

  it.each(['allow', 'input', 'output'])(
    'traces tool guardrail decisions for identical results (%s)',
    async (blockedAt) => {
      for (const traceIncludeSensitiveData of [false, true]) {
        const processor = new TestProcessor();
        setTraceProcessors([processor]);
        const { agent, execute } = guardedLookup(
          async (stage) =>
            blockedAt === stage
              ? decision.rejectContent('unavailable', 'private-info')
              : decision.allow('private-info'),
          blockedAt === 'output' ? 'private-result' : 'unavailable',
        );
        const result = await new Runner({ traceIncludeSensitiveData }).run(
          agent,
          'go',
        );
        expect(result.finalOutput).toBe('unavailable');
        expect(execute).toHaveBeenCalledTimes(blockedAt === 'input' ? 0 : 1);
        const parent = processor.spansEnded.find(
          (s) => s.spanData.type === 'function',
        )!;
        expect(parent.error).toBeNull();
        expect(parent.spanData.output).toBe(
          traceIncludeSensitiveData ? 'unavailable' : '',
        );
        const checks = processor.spansEnded.filter(
          (s) => s.spanData.type === 'guardrail',
        );
        const expected = [
          {
            type: 'guardrail',
            name: 'Tool input (policy)',
            triggered: blockedAt === 'input',
          },
        ];
        if (blockedAt !== 'input') {
          expected.push({
            type: 'guardrail',
            name: 'Tool output (policy)',
            triggered: blockedAt === 'output',
          });
        }
        expect(checks.map((s) => s.spanData)).toEqual(expected);
        for (const check of checks) {
          expect(check.parentId).toBe(parent.spanId);
          expect(check.traceId).toBe(parent.traceId);
          expect(check.error).toBeNull();
        }
        if (!traceIncludeSensitiveData) {
          expect(JSON.stringify(processor.spansEnded)).not.toMatch(
            /private-|unavailable/,
          );
        }
      }
    },
  );

  it.each(['input', 'output'] as const)(
    'records a streamed %s tripwire as a decision and fails the function',
    async (stage) => {
      const processor = new TestProcessor();
      setTraceProcessors([processor]);
      const { agent, execute } = guardedLookup(async (current) =>
        current === stage
          ? decision.throwException('private-info')
          : decision.allow(),
      );
      const result = await new Runner({ traceIncludeSensitiveData: false }).run(
        agent,
        'go',
        { stream: true },
      );
      const error = await result.completed.catch((e) => e);
      expect(error).toBeInstanceOf(ToolCallError);
      expect(error.error).toBeInstanceOf(
        stage === 'input'
          ? ToolInputGuardrailTripwireTriggered
          : ToolOutputGuardrailTripwireTriggered,
      );
      expect(execute).toHaveBeenCalledTimes(stage === 'input' ? 0 : 1);
      const parent = processor.spansEnded.find(
        (s) => s.spanData.type === 'function',
      )!;
      expect(parent.error).toMatchObject({ message: 'Error running tool' });
      const checks = processor.spansEnded.filter(
        (s) => s.spanData.type === 'guardrail',
      );
      expect(checks.at(-1)).toMatchObject({
        parentId: parent.spanId,
        spanData: { name: `Tool ${stage} (policy)`, triggered: true },
        error: null,
      });
      expect(JSON.stringify(processor.spansEnded)).not.toContain('private-');
    },
  );

  it('keeps callback error details out of the guardrail span', async () => {
    const processor = new TestProcessor();
    setTraceProcessors([processor]);
    const failure = Object.assign(new Error('private-message'), {
      data: { detail: 'private-data' },
    });
    const { agent } = guardedLookup(async () => {
      throw failure;
    });
    const error = await new Runner({ traceIncludeSensitiveData: false })
      .run(agent, 'go')
      .catch((e) => e);
    expect(error.error).toBe(failure);
    const check = processor.spansEnded.find(
      (s) => s.spanData.type === 'guardrail',
    );
    expect(check?.error).toEqual({ message: 'Guardrail execution failed' });
    expect(check?.spanData.triggered).toBe(false);
    expect(JSON.stringify(processor.spansEnded)).not.toContain('private-');
  });

  it('traces only the execution checks after preapproval and resume', async () => {
    const processor = new CallIdProcessor();
    setTraceProcessors([processor]);
    const check = vi.fn(async () => decision.allow());
    const { agent, execute } = guardedLookup(check, 'ok', true);
    const runner = new Runner({
      toolExecution: { preApprovalInputGuardrails: true },
    });
    const first = await runner.run(agent, 'go');
    expect(check).toHaveBeenCalledTimes(1);
    expect(
      processor.spansStarted.some((s) => s.spanData.type === 'guardrail'),
    ).toBe(false);
    expect(processor.onFunctionToolCallId).not.toHaveBeenCalled();
    const state = await RunState.fromString(agent, first.state.toString());
    state.approve(state.getInterruptions()[0]);
    await runner.run(agent, state);
    expect(check).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledOnce();
    const parent = processor.spansEnded.find(
      (s) => s.spanData.type === 'function',
    )!;
    expect(processor.onFunctionToolCallId).toHaveBeenCalledExactlyOnceWith(
      parent,
      'read',
    );
    expect(
      processor.spansEnded
        .filter((s) => s.parentId === parent.spanId)
        .map((s) => s.spanData.name),
    ).toEqual(['Tool input (policy)', 'Tool output (policy)']);
  });

  it.each([true, false])(
    'isolates browser guardrail spans from a concurrent tool failure (disabled=%s)',
    async (disabled) => {
      const processor = new TestProcessor();
      setTraceProcessors([processor]);
      const reading = gate();
      const executing = gate();
      const checking = gate();
      const handled = gate();
      const read = tool({
        name: 'read',
        description: 'Read a value.',
        parameters: z.object({}),
        execute: async () => {
          reading.resolve();
          await executing.promise;
          return 'ok';
        },
        outputGuardrails: [
          {
            name: 'policy',
            run: async () => {
              checking.resolve();
              await handled.promise;
              return decision.allow();
            },
          },
        ],
      });
      const fail = tool({
        name: 'fail',
        description: 'Fail during the check.',
        parameters: z.object({}),
        execute: async () => {
          executing.resolve();
          await checking.promise;
          throw new Error('private-failure');
        },
        errorFunction: () => {
          handled.resolve();
          return 'unavailable';
        },
      });
      const reader = new Agent({
        name: 'Reader',
        model: new ScriptedModel([
          [
            functionCall('read', {}, { callId: 'a' }),
            ...(disabled ? [] : [functionCall('fail', {}, { callId: 'b' })]),
          ],
          [assistantMessage('done')],
        ]),
        tools: disabled ? [read] : [read, fail],
      });
      setTracingContextStorage(new BrowserAsyncLocalStorage());
      try {
        const run = new Runner({ traceIncludeSensitiveData: false }).run(
          reader,
          'go',
        );
        if (disabled) {
          await reading.promise;
          const sibling = new Agent({
            name: 'Untraced',
            model: new ScriptedModel([
              [functionCall('fail', {}, { callId: 'b' })],
            ]),
            tools: [fail],
            toolUseBehavior: 'stop_on_first_tool',
          });
          const result = await new Runner({ tracingDisabled: true }).run(
            sibling,
            'go',
          );
          expect(result.finalOutput).toBe('unavailable');
        }
        await run;
      } finally {
        setTracingContextStorage();
      }
      const functions = processor.spansEnded.filter(
        (s) => s.spanData.type === 'function',
      );
      const checks = processor.spansEnded.filter(
        (s) => s.spanData.type === 'guardrail',
      );
      expect(checks).toHaveLength(1);
      expect(checks[0].parentId).toBe(
        functions.find((s) => s.spanData.name === 'read')?.spanId,
      );
      expect(checks[0].error).toBeNull();
      const failed = functions.find((s) => s.spanData.name === 'fail');
      if (disabled) expect(failed).toBeUndefined();
      else
        expect(failed?.error).toMatchObject({
          message: 'Error running tool (non-fatal)',
          data: { tool_name: 'fail' },
        });
      expect(JSON.stringify(processor.spansEnded)).not.toContain(
        'private-failure',
      );
    },
  );

  it.each([false, true])(
    'associates each function tool call ID with its own span (stream=%s)',
    async (stream) => {
      const ordinary = new TestProcessor();
      const observer = new CallIdProcessor();
      const associated = new Map<string, Span<FunctionSpanData>>();
      const order: string[] = [];
      setTraceProcessors([ordinary, observer]);
      observer.onFunctionToolCallId.mockImplementation((span, callId) => {
        if (
          observer.spansStarted.includes(span) &&
          !observer.spansEnded.includes(span)
        ) {
          order.push(callId);
        }
        associated.set(callId, span);
      });
      const invoked: string[] = [];
      const matches: boolean[] = [];
      const second = gate();
      const lookup = tool({
        name: 'lookup',
        description: 'Look up a value.',
        parameters: z.object({}),
        inputGuardrails: [
          defineToolInputGuardrail({
            name: 'block',
            run: async ({ toolCall }) => ({
              behavior:
                toolCall.callId === 'private-blocked'
                  ? { type: 'rejectContent', message: 'blocked' }
                  : { type: 'allow' },
            }),
          }),
        ],
        execute: async (_input, _context, details) => {
          const id = details!.toolCall!.callId;
          matches.push(associated.get(id) === getCurrentSpan());
          if (id === 'private-first') await second.promise;
          else second.resolve();
          invoked.push(id);
          return 'secret output';
        },
      });
      const ids = ['private-first', 'private-second', 'private-blocked'];
      const agent = new Agent({
        name: 'Concurrent calls',
        tools: [lookup],
        model: new ScriptedModel([
          ids.map((callId, index) =>
            functionCall('lookup', {}, { id: 'item-' + index, callId }),
          ),
          [assistantMessage('done')],
        ]),
      });
      const runner = new Runner({ traceIncludeSensitiveData: false });
      const result = stream
        ? await runner.run(agent, 'go', { stream: true })
        : await runner.run(agent, 'go');
      if ('completed' in result) {
        for await (const _event of result) {
          // Drain the stream before inspecting ended spans.
        }
        await result.completed;
      }
      expect(result.finalOutput).toBe('done');
      expect(order.sort()).toEqual([...ids].sort());
      expect(invoked).toEqual(['private-second', 'private-first']);
      expect(matches).toEqual([true, true]);
      const spans = ordinary.spansEnded.filter(
        (span) => span.spanData.type === 'function',
      );
      expect(spans).toHaveLength(3);
      for (const [callId, parent] of associated) {
        const checks = ordinary.spansEnded.filter(
          (s) => s.parentId === parent.spanId,
        );
        expect(checks.map((s) => s.spanData)).toEqual([
          {
            type: 'guardrail',
            name: 'Tool input (block)',
            triggered: callId === 'private-blocked',
          },
        ]);
      }
      for (const span of spans) {
        expect([...associated.values()]).toContain(span);
        expect(observer.spansEnded).toContain(span);
        expect(span.spanData).toEqual({
          type: 'function',
          name: 'lookup',
          input: '',
          output: '',
        });
        expect(JSON.stringify(span)).not.toContain('private-');
      }
    },
  );

  function lookupAgent(
    callId: string,
    execute = vi.fn(async () => 'ok'),
    needsApproval = false,
    input = '{}',
  ) {
    return new Agent({
      name: 'Lookup',
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up a value.',
          parameters: z.object({}),
          execute,
          needsApproval,
        }),
      ],
      model: new ScriptedModel([
        [functionCall('lookup', input, { callId })],
        [assistantMessage('done')],
      ]),
    });
  }

  it('waits for span start only for opted-in calls and isolates hook failures', async () => {
    const started = gate();
    const release = gate();
    const late = new CallIdProcessor();
    const slow = new TestProcessor();
    slow.onSpanStart = async (span) => {
      if (span.spanData.type === 'function') {
        started.resolve();
        await release.promise;
      }
    };
    const runner = new Runner();
    const first = new CallIdProcessor();
    const second = new CallIdProcessor();
    const last = new CallIdProcessor();
    const error = vi.spyOn(coreLogger, 'error').mockImplementation(() => {});
    const execute = vi.fn(async () => 'ok');
    const callId = 'synthetic-private-id';
    first.onFunctionToolCallId.mockImplementation(() => {
      throw new Error(callId);
    });
    second.onFunctionToolCallId.mockRejectedValue(new Error(callId));
    setTraceProcessors([slow, first, second, last]);
    try {
      const run = runner.run(lookupAgent(callId, execute), 'go');
      await started.promise;
      expect(first.onFunctionToolCallId).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      addTraceProcessor(late);
      release.resolve();
      expect((await run).finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledOnce();
      const span = last.spansEnded.find((s) => s.spanData.type === 'function');
      expect(last.onFunctionToolCallId).toHaveBeenCalledWith(span, callId);
      expect(span?.error).toBeNull();
      expect(late.onFunctionToolCallId).not.toHaveBeenCalled();
      expect(error.mock.calls).toEqual([
        ['Tracing processor failed during onFunctionToolCallId'],
        ['Tracing processor failed during onFunctionToolCallId'],
      ]);
    } finally {
      release.resolve();
      error.mockRestore();
    }
  });

  it('does not wait for span starts without an opted-in processor', async () => {
    const release = gate();
    const plain = new TestProcessor();
    plain.onSpanStart = async (span) => {
      if (span.spanData.type === 'function') await release.promise;
    };
    setTraceProcessors([
      Object.assign(plain, { onFunctionToolCallId: undefined }),
    ]);
    try {
      expect(
        (await new Runner().run(lookupAgent('ordinary'), 'go')).finalOutput,
      ).toBe('done');
    } finally {
      release.resolve();
    }
  });

  it.each(['start', 'notification'])(
    'skips stale and new recipients on replacement during %s',
    async (phase) => {
      const first = new CallIdProcessor();
      const retired = new CallIdProcessor();
      const replacement = new CallIdProcessor();
      const replace = () => setTraceProcessors([replacement]);
      if (phase === 'start') {
        first.onSpanStart = async (span) => {
          if (span.spanData.type === 'function') replace();
        };
      } else {
        first.onFunctionToolCallId.mockImplementation(async () => {
          await Promise.resolve();
          replace();
        });
      }
      setTraceProcessors([first, retired]);
      const runner = new Runner();
      await runner.run(lookupAgent('before'), 'go');
      await runner.run(lookupAgent('after'), 'go');
      expect(first.onFunctionToolCallId).toHaveBeenCalledTimes(
        phase === 'start' ? 0 : 1,
      );
      expect(retired.onFunctionToolCallId).not.toHaveBeenCalled();
      expect(
        replacement.onFunctionToolCallId.mock.calls.map(([, id]) => id),
      ).toEqual(['after']);
    },
  );

  it('preserves pending call IDs on a miss and stops them on removal', async () => {
    const observer = new CallIdProcessor();
    const other = new TestProcessor();
    setTraceProcessors([observer]);
    observer.onSpanStart = async (span) => {
      if (span.spanData.type === 'function') removeTraceProcessor(other);
    };

    const runner = new Runner();
    await runner.run(lookupAgent('missing'), 'go');
    addTraceProcessor(other);
    await runner.run(lookupAgent('removed'), 'go');
    await runner.run(lookupAgent('next'), 'go');
    expect(
      observer.onFunctionToolCallId.mock.calls.map(([, id]) => id),
    ).toEqual(['missing', 'next']);
  });

  it('does not start a tool cancelled during the notification', async () => {
    const controller = new AbortController();
    const processor = new CallIdProcessor();
    processor.onFunctionToolCallId.mockImplementation(async () => {
      await Promise.resolve();
      controller.abort();
    });
    setTraceProcessors([processor]);
    const execute = vi.fn(async () => 'ok');
    await expect(
      new Runner().run(lookupAgent('cancelled', execute), 'go', {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(processor.onFunctionToolCallId).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    const span = processor.onFunctionToolCallId.mock.calls[0][0];
    expect(processor.spansEnded).toContain(span);
    expect(span.error).toEqual({ message: 'Function span cancelled' });
  });

  it('keeps a successful tool returning the word aborted error-free', async () => {
    const processor = new TestProcessor();
    setTraceProcessors([processor]);
    const agent = lookupAgent(
      'completed',
      vi.fn(async () => 'aborted'),
    );
    await new Runner().run(agent, 'go');
    const spans = processor.spansEnded.filter(
      (span) => span.spanData.type === 'function',
    );
    expect(spans).toHaveLength(1);
    expect(spans[0].spanData.output).toBe('aborted');
    expect(spans[0].error).toBeNull();
  });

  it.each(['approve', 'reject', 'disabled'] as const)(
    'associates only an actual approval resume span (%s)',
    async (decision) => {
      const processor = new CallIdProcessor();
      setTraceProcessors([processor]);
      const execute = vi.fn(async () => 'ok');
      const agent = lookupAgent('pending', execute, true);
      const first = await new Runner().run(agent, 'go');
      expect(processor.onFunctionToolCallId).not.toHaveBeenCalled();
      const state = await RunState.fromString(agent, first.state.toString());
      const approval = state.getInterruptions()[0];
      if (decision === 'reject') state.reject(approval);
      else state.approve(approval);
      const resumed = new CallIdProcessor();
      setTraceProcessors([resumed]);
      const runner = new Runner({ tracingDisabled: decision === 'disabled' });
      expect((await runner.run(agent, state)).finalOutput).toBe('done');
      expect(processor.onFunctionToolCallId).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(decision === 'reject' ? 0 : 1);
      if (decision === 'disabled') {
        expect(resumed.onFunctionToolCallId).not.toHaveBeenCalled();
      } else {
        const span = resumed.spansEnded.find(
          (s) => s.spanData.type === 'function',
        );
        expect(resumed.onFunctionToolCallId).toHaveBeenCalledExactlyOnceWith(
          span,
          'pending',
        );
        expect(span?.parentId).toBe(
          resumed.spansEnded.find((s) => s.spanData.type === 'turn')?.spanId,
        );
      }
    },
  );

  it('skips disabled runs, manual spans and replayed spans', async () => {
    const processor = new CallIdProcessor();
    setTraceProcessors([processor]);
    await withTrace('outer', async () => {
      await new Runner({ tracingDisabled: true }).run(
        guardedLookup(async () => decision.allow()).agent,
        'go',
      );
      await withFunctionSpan(
        async (span) => {
          await dispatchSpan(span);
        },
        { data: { name: 'lookup' } },
      );
    });
    setTracingDisabled(true);
    await new Runner().run(
      guardedLookup(async () => decision.allow()).agent,
      'go',
    );
    expect(
      processor.spansStarted.some((s) => s.spanData.type === 'guardrail'),
    ).toBe(false);
    expect(processor.onFunctionToolCallId).not.toHaveBeenCalled();
  });

  it('associates a parse failure without exposing the input or invoking the tool', async () => {
    const processor = new CallIdProcessor();
    setTraceProcessors([processor]);
    const execute = vi.fn(async () => 'ok');
    const agent = lookupAgent('parse-error-id', execute, false, '{"private":');
    const result = await new Runner({ traceIncludeSensitiveData: false }).run(
      agent,
      'go',
    );
    expect(result.finalOutput).toBe('done');
    expect(execute).not.toHaveBeenCalled();
    const span = processor.spansEnded.find(
      (s) => s.spanData.type === 'function',
    );
    expect(processor.onFunctionToolCallId).toHaveBeenCalledExactlyOnceWith(
      span,
      'parse-error-id',
    );
    expect(JSON.stringify(span)).not.toMatch(/private|parse-error-id/);
  });

  it('uses per-run tracing api key when creating trace', async () => {
    const processor = new TestProcessor();
    setTraceProcessors([processor]);

    const agent = new Agent({
      name: 'TestAgent',
      model: new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('hi')],
          usage: new Usage(),
        }),
      ]),
    });

    const runner = new Runner({ tracingDisabled: false });
    await runner.run(agent, 'hello', { tracing: { apiKey: 'runner-key' } });

    expect(processor.tracesStarted[0]?.tracingApiKey).toBe('runner-key');
  });
});

// -----------------------------------------------------------------------------------------
// Tests for ConsoleSpanExporter.
// -----------------------------------------------------------------------------------------

describe('ConsoleSpanExporter', () => {
  it('skips export when tracing is disabled', async () => {
    const debugSpy = vi.spyOn(coreLogger, 'debug').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    setTracingDisabled(true);

    const exporter = new ConsoleSpanExporter();
    await exporter.export([new Trace({ name: 'disabled-trace' })]);

    expect(debugSpy).toHaveBeenCalledWith(
      'Tracing is disabled. Skipping export',
    );
    expect(logSpy).not.toHaveBeenCalled();

    logSpy.mockRestore();
    debugSpy.mockRestore();
    setTracingDisabled(false);
  });

  it('logs traces and spans when tracing is enabled', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const modelDataSpy = vi
      .spyOn(coreLogger, 'dontLogModelData', 'get')
      .mockReturnValue(false);
    const toolDataSpy = vi
      .spyOn(coreLogger, 'dontLogToolData', 'get')
      .mockReturnValue(false);
    const originalEnv = process.env.NODE_ENV;
    const originalDisableTracing = process.env.OPENAI_AGENTS_DISABLE_TRACING;
    process.env.NODE_ENV = 'production';
    delete process.env.OPENAI_AGENTS_DISABLE_TRACING;
    setTracingDisabled(false);

    const exporter = new ConsoleSpanExporter();
    const trace = new Trace({ name: 'trace', groupId: 'group_123' });
    trace.groupId = 'group_123';
    const span = new Span(
      {
        traceId: trace.traceId,
        data: { type: 'custom', name: 'span', data: {} },
      },
      new TestProcessor(),
    );

    await exporter.export([trace, span]);

    const messages = logSpy.mock.calls.map((call) => String(call[0]));
    expect(
      messages.some(
        (msg) =>
          msg.includes('Export trace') &&
          msg.includes(trace.traceId) &&
          msg.includes('groupId=group_123'),
      ),
    ).toBe(true);
    expect(messages.some((msg) => msg.includes('Export span'))).toBe(true);

    logSpy.mockRestore();
    modelDataSpy.mockRestore();
    toolDataSpy.mockRestore();
    process.env.NODE_ENV = originalEnv;
    if (typeof originalDisableTracing === 'undefined') {
      delete process.env.OPENAI_AGENTS_DISABLE_TRACING;
    } else {
      process.env.OPENAI_AGENTS_DISABLE_TRACING = originalDisableTracing;
    }
    setTracingDisabled(true);
  });

  it('logs valid spans around a serialization failure when flushing a batch', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('OPENAI_AGENTS_DISABLE_TRACING', '0');
    vi.stubEnv('OPENAI_AGENTS_DONT_LOG_MODEL_DATA', '0');
    vi.stubEnv('OPENAI_AGENTS_DONT_LOG_TOOL_DATA', '0');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(coreLogger, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(coreLogger, 'error').mockImplementation(() => {});
    const processor = new BatchTraceProcessor(new ConsoleSpanExporter());

    function startSpan(name: string) {
      const span = new Span<CustomSpanData>(
        { traceId: 'trace_console', data: { type: 'custom', name, data: {} } },
        processor,
      );
      span.start();
      return span;
    }

    try {
      startSpan('before').end();
      const bad = startSpan('bad');
      bad.spanData.data.durationNs = 1n;
      bad.end();
      startSpan('after').end();

      await processor.forceFlush();

      expect(log.mock.calls).toEqual([
        [expect.stringContaining('"name":"before"')],
        [expect.stringContaining('"name":"after"')],
      ]);
      expect(warn.mock.calls).toEqual([
        ['[non-fatal] Tracing: skipped 1 of 3 items during serialization.'],
      ]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      await processor.shutdown();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    [true, false],
    [false, true],
    [true, true],
  ])(
    'redacts console-exported trace data when model=%s or tool=%s logging is disabled',
    async (dontLogModelData, dontLogToolData) => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(coreLogger, 'dontLogModelData', 'get').mockReturnValue(
        dontLogModelData,
      );
      vi.spyOn(coreLogger, 'dontLogToolData', 'get').mockReturnValue(
        dontLogToolData,
      );
      const originalEnv = process.env.NODE_ENV;
      const originalDisableTracing = process.env.OPENAI_AGENTS_DISABLE_TRACING;
      process.env.NODE_ENV = 'production';
      delete process.env.OPENAI_AGENTS_DISABLE_TRACING;
      setTracingDisabled(false);
      const secret = 'SECRET_CONSOLE_TRACE_123';
      const exporter = new ConsoleSpanExporter();
      const trace = new Trace({ name: secret, groupId: secret });
      const span = new Span(
        {
          traceId: trace.traceId,
          data: { type: 'custom', name: secret, data: { secret } },
        },
        new TestProcessor(),
      );

      await exporter.export([trace, span]);

      expect(logSpy).toHaveBeenCalledWith(
        '[Exporter] Export trace. Trace data is redacted.',
      );
      expect(logSpy).toHaveBeenCalledWith(
        '[Exporter] Export span. Span data is redacted.',
      );
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(secret);

      vi.restoreAllMocks();
      process.env.NODE_ENV = originalEnv;
      if (typeof originalDisableTracing === 'undefined') {
        delete process.env.OPENAI_AGENTS_DISABLE_TRACING;
      } else {
        process.env.OPENAI_AGENTS_DISABLE_TRACING = originalDisableTracing;
      }
      setTracingDisabled(true);
    },
  );
});

// -----------------------------------------------------------------------------------------
// Tests for BatchTraceProcessor (happy‑path).
// -----------------------------------------------------------------------------------------

describe('BatchTraceProcessor', () => {
  const exporter = new TestExporter();

  beforeEach(() => {
    exporter.exported.length = 0;
  });

  it('buffers items and flushes them when forceFlush is called', async () => {
    const processor = new BatchTraceProcessor(exporter, {
      maxQueueSize: 10,
      maxBatchSize: 5,
      scheduleDelay: 10000, // large so automatic timer does not interfere
    });

    // Add two fake traces
    const t1 = new Trace({ name: 'a' });
    const t2 = new Trace({ name: 'b' });
    await processor.onTraceStart(t1);
    await processor.onTraceStart(t2);

    // Nothing exported yet – buffer should be present
    expect(exporter.exported.length).toBe(0);

    // Force flush should push one batch into exporter
    await processor.forceFlush();

    expect(exporter.exported.length).toBe(1);
    const batch = exporter.exported[0];
    expect(batch).toContain(t1);
    expect(batch).toContain(t2);

    await processor.shutdown();
  });

  it.each(['forceFlush', 'shutdown'] as const)(
    'honors maxBatchSize during %s, including the trailing batch',
    async (operation) => {
      const processor = new BatchTraceProcessor(exporter, {
        maxBatchSize: 2,
        scheduleDelay: 10000,
      });
      const traces = ['a', 'b', 'c'].map((name) => new Trace({ name }));
      for (const trace of traces) await processor.onTraceStart(trace);
      await processor[operation]();
      if (operation === 'forceFlush') await processor.shutdown();
      expect(exporter.exported).toEqual([[traces[0], traces[1]], [traces[2]]]);
    },
  );

  it('continues the flush after a rejected batch and leaves new items queued', async () => {
    const errorSpy = vi.spyOn(coreLogger, 'error').mockImplementation(() => {});
    const [first, second, third, late] = ['a', 'b', 'c', 'late'].map(
      (name) => new Trace({ name }),
    );
    const processor = new BatchTraceProcessor(
      {
        async export(items) {
          await exporter.export(items);
          if (items[0] === first) await processor.onTraceStart(late);
          if (items[0] === second) throw new Error('batch rejected');
        },
      },
      { maxBatchSize: 1, scheduleDelay: 10000 },
    );
    try {
      for (const trace of [first, second, third]) {
        await processor.onTraceStart(trace);
      }
      const flush = processor.forceFlush();
      await processor.forceFlush();
      expect(exporter.exported).toEqual([[first], [second], [third]]);
      await flush;
      await processor.forceFlush();
      expect(exporter.exported).toEqual([[first], [second], [third], [late]]);
    } finally {
      await processor.shutdown();
      errorSpy.mockRestore();
    }
  });

  it('drops items when the buffer is full', async () => {
    const errorSpy = vi.spyOn(coreLogger, 'error').mockImplementation(() => {});
    const processor = new BatchTraceProcessor(exporter, {
      maxQueueSize: 2,
      maxBatchSize: 5,
      exportTriggerRatio: 1,
      scheduleDelay: 10000,
    });

    await processor.onTraceStart(new Trace({ name: 'one' }));
    await processor.onTraceStart(new Trace({ name: 'two' }));
    await processor.onTraceStart(new Trace({ name: 'three' }));

    expect(errorSpy).toHaveBeenCalledWith(
      'Dropping trace because buffer is full',
    );

    await processor.forceFlush();
    expect(exporter.exported[0]).toHaveLength(2);

    errorSpy.mockRestore();
    await processor.shutdown();
  });

  it('exports batches when the trigger threshold is reached', async () => {
    const processor = new BatchTraceProcessor(exporter, {
      maxQueueSize: 10,
      maxBatchSize: 2,
      exportTriggerRatio: 0.2,
      scheduleDelay: 10000,
    });

    const t1 = new Trace({ name: 'first' });
    const t2 = new Trace({ name: 'second' });
    const t3 = new Trace({ name: 'third' });

    await processor.onTraceStart(t1);
    await processor.onTraceStart(t2);
    await processor.onTraceStart(t3);

    expect(exporter.exported.length).toBe(1);
    expect(exporter.exported[0]).toEqual([t1, t2]);

    await processor.forceFlush();
    expect(exporter.exported.length).toBe(2);
    expect(exporter.exported[1]).toEqual([t3]);

    await processor.shutdown();
  });

  it('exports batches on the scheduled interval', async () => {
    vi.useFakeTimers();
    const processor = new BatchTraceProcessor(exporter, {
      maxQueueSize: 10,
      maxBatchSize: 5,
      scheduleDelay: 50,
    });

    await processor.onTraceStart(new Trace({ name: 'scheduled' }));
    expect(exporter.exported.length).toBe(0);

    await vi.advanceTimersByTimeAsync(60);
    expect(exporter.exported.length).toBe(1);

    await processor.shutdown();
    vi.useRealTimers();
  });

  it('continues scheduled exports after an exporter exception', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(coreLogger, 'error').mockImplementation(() => {});
    try {
      let exportCalls = 0;
      const exported: Array<(Trace | Span<any>)[]> = [];
      const flakyExporter: TracingExporter = {
        export: async (items) => {
          exportCalls += 1;
          if (exportCalls === 1) {
            throw new Error('simulated exporter failure');
          }
          exported.push([...items]);
        },
      };
      const processor = new BatchTraceProcessor(flakyExporter, {
        maxQueueSize: 10,
        maxBatchSize: 1,
        scheduleDelay: 50,
      });
      const failed = new Trace({ name: 'failed' });
      const recovered = new Trace({ name: 'recovered' });

      await processor.onTraceStart(failed);
      await vi.advanceTimersByTimeAsync(60);
      expect(exportCalls).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(
        'Tracing exporter failed to export batch',
        'object',
      );

      await processor.onTraceStart(recovered);
      await vi.advanceTimersByTimeAsync(60);

      expect(exportCalls).toBe(2);
      expect(exported).toEqual([[recovered]]);

      await processor.shutdown();
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('redacts exporter exceptions and continues scheduled exports', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(coreLogger, 'error').mockImplementation(() => {});
    vi.spyOn(coreLogger, 'dontLogModelData', 'get').mockReturnValue(true);
    vi.spyOn(coreLogger, 'dontLogToolData', 'get').mockReturnValue(false);
    try {
      const secret = 'SECRET_TRACE_EXPORTER_ERROR_123';
      let exportCalls = 0;
      const exported: Array<(Trace | Span<any>)[]> = [];
      const flakyExporter: TracingExporter = {
        export: async (items) => {
          exportCalls += 1;
          if (exportCalls === 1) {
            throw new Error(secret);
          }
          exported.push([...items]);
        },
      };
      const processor = new BatchTraceProcessor(flakyExporter, {
        maxQueueSize: 10,
        maxBatchSize: 1,
        scheduleDelay: 50,
      });
      const failed = new Trace({ name: 'failed' });
      const recovered = new Trace({ name: 'recovered' });

      await processor.onTraceStart(failed);
      await vi.advanceTimersByTimeAsync(60);
      expect(errorSpy).toHaveBeenCalledWith(
        'Tracing exporter failed to export batch',
        'object',
      );
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(secret);

      await processor.onTraceStart(recovered);
      await vi.advanceTimersByTimeAsync(60);

      expect(exportCalls).toBe(2);
      expect(exported).toEqual([[recovered]]);
      await processor.shutdown();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('waits while an export is in progress during shutdown', async () => {
    vi.useFakeTimers();
    try {
      let resolveExport: (() => void) | null = null;
      let exportCalls = 0;
      const exporterWithDelay: TracingExporter = {
        export: async () => {
          exportCalls += 1;
          if (exportCalls === 1) {
            return new Promise<void>((resolve) => {
              resolveExport = resolve;
            });
          }
        },
      };
      const processor = new BatchTraceProcessor(exporterWithDelay, {
        maxQueueSize: 10,
        maxBatchSize: 1,
        exportTriggerRatio: 0.1,
        scheduleDelay: 10000,
      });

      await processor.onTraceStart(new Trace({ name: 'first' }));
      const pendingExport = processor.onTraceStart(
        new Trace({ name: 'second' }),
      );

      const shutdownPromise = processor.shutdown();
      setTimeout(() => resolveExport?.(), 10);
      await vi.advanceTimersByTimeAsync(10);
      await pendingExport;
      await vi.advanceTimersByTimeAsync(1000);
      await shutdownPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs when automatic export loops are unsupported', async () => {
    const debugSpy = vi.fn();
    vi.resetModules();
    vi.doMock('@openai/agents-core/_shims', async () => {
      const actual = await vi.importActual('@openai/agents-core/_shims');
      return {
        ...(actual as Record<string, unknown>),
        isTracingLoopRunningByDefault: () => false,
      };
    });
    vi.doMock('../src/logger', () => ({
      default: { debug: debugSpy },
    }));

    const { BatchTraceProcessor: MockedProcessor } =
      await import('../src/tracing/processor');
    const tempExporter = new TestExporter();
    new MockedProcessor(tempExporter, { scheduleDelay: 10000 });

    expect(debugSpy).toHaveBeenCalledWith(
      'Automatic trace export loop is not supported in this environment. You need to manually call `getGlobalTraceProvider().forceFlush()` to export traces.',
    );

    vi.resetModules();
    vi.doUnmock('@openai/agents-core/_shims');
    vi.doUnmock('../src/logger');
  });

  it('logs a timeout flush during shutdown when the timeout elapses', async () => {
    vi.useFakeTimers();
    const debugSpy = vi.spyOn(coreLogger, 'debug').mockImplementation(() => {});
    class DelayedExporter implements TracingExporter {
      public exported: Array<(Trace | Span<any>)[]> = [];

      async export(items: (Trace | Span<any>)[]): Promise<void> {
        this.exported.push([...items]);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    const delayedExporter = new DelayedExporter();
    const processor = new BatchTraceProcessor(delayedExporter, {
      maxQueueSize: 10,
      maxBatchSize: 5,
      scheduleDelay: 10000,
    });

    await processor.onTraceStart(new Trace({ name: 'slow-export' }));
    const shutdownPromise = processor.shutdown(1);

    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(50);
    await shutdownPromise;

    expect(debugSpy).toHaveBeenCalledWith('Timeout reached, force flushing');

    debugSpy.mockRestore();
    vi.useRealTimers();
  });

  it('passes an abort signal to exporter during timed shutdown', async () => {
    vi.useFakeTimers();
    let exportSignal: AbortSignal | undefined;
    let resolveExport: (() => void) | undefined;
    const exporter: TracingExporter = {
      export: async (_items, signal) => {
        exportSignal = signal;
        await new Promise<void>((resolve) => {
          resolveExport = resolve;
        });
      },
    };
    const processor = new BatchTraceProcessor(exporter, {
      maxQueueSize: 10,
      maxBatchSize: 5,
      scheduleDelay: 10000,
    });

    try {
      await processor.onTraceStart(new Trace({ name: 'abortable-export' }));
      const shutdownPromise = processor.shutdown(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(exportSignal).toBeDefined();
      expect(exportSignal?.aborted).toBe(true);

      resolveExport?.();
      await shutdownPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts active exports when timed shutdown elapses', async () => {
    vi.useFakeTimers();
    let exportSignal: AbortSignal | undefined;
    let exportCalls = 0;
    const exporter: TracingExporter = {
      export: async (_items, signal) => {
        exportCalls += 1;
        exportSignal = signal;
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };
    const processor = new BatchTraceProcessor(exporter, {
      maxQueueSize: 10,
      maxBatchSize: 5,
      exportTriggerRatio: 0.1,
      scheduleDelay: 10000,
    });

    try {
      await processor.onTraceStart(new Trace({ name: 'queued' }));
      const activeExport = processor.onTraceStart(
        new Trace({ name: 'trigger-export' }),
      );

      expect(exportCalls).toBe(1);
      expect(exportSignal).toBeDefined();

      const shutdownPromise = processor.shutdown(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(exportSignal?.aborted).toBe(true);
      await activeExport;
      await shutdownPromise;
      expect(exportCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// -----------------------------------------------------------------------------------------
// Tests for high‑level context helpers.
// -----------------------------------------------------------------------------------------

describe('withTrace & span helpers (integration)', () => {
  const processor = new TestProcessor();

  beforeEach(() => {
    // Replace processors with isolated test processor
    setTraceProcessors([processor]);
    // Tracing is disabled by default during tests
    setTracingDisabled(false);
  });

  afterEach(() => {
    // Clean up to avoid cross‑test leakage
    processor.tracesStarted.length = 0;
    processor.tracesEnded.length = 0;
    processor.spansStarted.length = 0;
    processor.spansEnded.length = 0;

    // Restore original default processor so other test suites are unaffected
    // restore the global processor so subsequent tests are unaffected
    setTraceProcessors([defaultProcessor()]);
    setTracingContextStorage();
  });

  it('withTrace creates a trace that is accessible via getCurrentTrace()', async () => {
    let insideTrace: Trace | null = null;

    await withTrace('workflow', async (trace) => {
      insideTrace = getCurrentTrace();
      expect(insideTrace).toBe(trace);
      return 'done';
    });

    // Outside the AsyncLocalStorage scope there should be no active trace
    expect(getCurrentTrace()).toBeNull();

    // Processor should have been notified
    expect(processor.tracesStarted.length).toBe(1);
    expect(processor.tracesEnded.length).toBe(1);
  });

  it('ends the Runner trace after a non-streamed model failure', async () => {
    const error = new Error('model failed');
    const agent = new Agent({
      name: 'TestAgent',
      model: new ScriptedModel([{ type: 'error', error }]),
    });
    const runner = new Runner({ tracingDisabled: false });
    await expect(runner.run(agent, 'hello')).rejects.toThrow('model failed');
    expect(processor.tracesStarted).toHaveLength(1);
    expect(processor.tracesEnded).toEqual(processor.tracesStarted);
    expect(getCurrentTrace()).toBeNull();
  });

  it('ends a failed inner trace and restores its parent even if the end hook fails', async () => {
    const error = new Error('body failed');
    const innerProcessor = new TestProcessor();
    const inner = new Trace({ name: 'inner' }, innerProcessor);
    const ended = vi
      .spyOn(innerProcessor, 'onTraceEnd')
      .mockRejectedValue(new Error('end failed'));
    await withTrace('outer', async (outer) => {
      await expect(
        withTrace(inner, async () => {
          throw error;
        }),
      ).rejects.toBe(error);
      expect(ended).toHaveBeenCalledExactlyOnceWith(inner);
      expect(getCurrentTrace()).toBe(outer);
      expect(processor.tracesEnded).toHaveLength(0);
    });
    expect(processor.tracesEnded).toEqual(processor.tracesStarted);
  });

  it('uses a supplied tracing context storage implementation', async () => {
    const storage = new StackTracingContextStorage();
    const observed: Array<string | null> = [];

    setTracingContextStorage(storage);

    await withTrace('outer', async () => {
      observed.push(getCurrentTrace()?.name ?? null);

      await withTrace('inner', async () => {
        observed.push(getCurrentTrace()?.name ?? null);
      });

      observed.push(getCurrentTrace()?.name ?? null);
    });

    expect(observed).toEqual(['outer', 'inner', 'outer']);
    expect(storage.runCalls).toBe(2);
    expect(storage.enterWithCalls).toBeGreaterThan(0);
    expect(getCurrentTrace()).toBeNull();
  });

  it('keeps browser shim context active until a streamed result settles', async () => {
    const storage = new BrowserAsyncLocalStorage<any>();
    let resolveStream!: () => void;
    const streamLoopPromise = new Promise<void>((resolve) => {
      resolveStream = resolve;
    });
    let activeTrace: Trace | null = null;

    setTracingContextStorage(storage);

    await withTrace('streaming-workflow', async (trace) => {
      activeTrace = trace;
      const agent = new Agent({ name: 'stream-agent' });
      const state: RunState<unknown, Agent<any, any>> = new RunState(
        new RunContext(),
        [],
        agent,
        1,
      );
      const result = new StreamedRunResult({ state });
      result._setStreamLoopPromise(streamLoopPromise);
      return result;
    });

    expect(getCurrentTrace()).toBe(activeTrace);

    resolveStream();
    await streamLoopPromise;
    await Promise.resolve();
    await Promise.resolve();

    expect(getCurrentTrace()).toBeNull();
  });

  it('getCurrentTraceContext returns null outside a trace', () => {
    expect(getCurrentTraceContext()).toBeNull();
  });

  it('getCurrentTraceContext returns the active trace snapshot', async () => {
    await withTrace('workflow', async (trace) => {
      const snapshot = getCurrentTraceContext();

      expect(snapshot).toEqual({ trace });
      expect(snapshot?.trace).toBe(getCurrentTrace());
    });
  });

  it('withTraceContext restores a captured trace around a callback', async () => {
    let snapshot: TraceContextSnapshot | null = null;

    await withTrace('workflow', async () => {
      snapshot = getCurrentTraceContext();
    });

    expect(snapshot).not.toBeNull();
    const result = withTraceContext(snapshot, () => {
      expect(getCurrentTrace()).toBe(snapshot?.trace);
      return 'done';
    });

    expect(result).toBe('done');
    expect(getCurrentTrace()).toBeNull();
  });

  it('withTraceContext restores a provided span around a callback', () => {
    const trace = new Trace({ name: 'manual-trace' });
    const span = new Span(
      {
        traceId: trace.traceId,
        data: { type: 'custom', name: 'manual-span', data: {} },
      },
      processor,
    );

    withTraceContext({ trace, span }, () => {
      expect(getCurrentTrace()).toBe(trace);
      expect(getCurrentSpan()).toBe(span);
    });

    expect(getCurrentTrace()).toBeNull();
    expect(getCurrentSpan()).toBeNull();
  });

  it('withTraceContext clears and restores ambient trace context', async () => {
    await withTrace('workflow', async (trace) => {
      const result = withTraceContext(null, () => {
        expect(getCurrentTrace()).toBeNull();
        expect(getCurrentTraceContext()).toBeNull();
        return 'isolated';
      });

      expect(result).toBe('isolated');
      expect(getCurrentTrace()).toBe(trace);
    });
  });

  it('withTraceContext restores ambient trace context with browser storage', async () => {
    const globalScope = globalThis as unknown as Record<
      symbol,
      unknown | undefined
    >;
    const previousStorage = globalScope[ALS_SYMBOL];

    globalScope[ALS_SYMBOL] = new BrowserAsyncLocalStorage();

    try {
      await withTrace('workflow', async (trace) => {
        const overlayTrace = new Trace({ name: 'overlay-trace' });

        const isolated = withTraceContext(null, () => {
          expect(getCurrentTrace()).toBeNull();
          expect(getCurrentTraceContext()).toBeNull();
          return 'isolated';
        });

        expect(isolated).toBe('isolated');
        expect(getCurrentTrace()).toBe(trace);

        await withTraceContext({ trace: overlayTrace }, async () => {
          expect(getCurrentTrace()).toBe(overlayTrace);
          await Promise.resolve();
          expect(getCurrentTrace()).toBe(overlayTrace);
        });

        expect(getCurrentTrace()).toBe(trace);
      });
    } finally {
      if (previousStorage === undefined) {
        delete globalScope[ALS_SYMBOL];
      } else {
        globalScope[ALS_SYMBOL] = previousStorage;
      }
    }
  });

  it('withTraceContext keeps browser context until streamed results finish', async () => {
    const globalScope = globalThis as unknown as Record<
      symbol,
      unknown | undefined
    >;
    const previousStorage = globalScope[ALS_SYMBOL];
    const trace = new Trace({ name: 'manual-streaming-trace' });

    globalScope[ALS_SYMBOL] = new BrowserAsyncLocalStorage();

    try {
      let finishStreamLoop!: () => void;
      let traceDuringStreamLoop: Trace | null | undefined;
      const streamLoopGate = new Promise<void>((resolve) => {
        finishStreamLoop = resolve;
      });
      const streamLoopPromise = streamLoopGate.then(() => {
        traceDuringStreamLoop = getCurrentTrace();
      });

      const resultPromise = withTraceContext({ trace }, async () => {
        const result = new StreamedRunResult<any, any>();
        result._setStreamLoopPromise(streamLoopPromise);
        return result;
      });

      const result = await resultPromise;

      expect(result).toBeInstanceOf(StreamedRunResult);
      expect(getCurrentTrace()).toBe(trace);

      finishStreamLoop();
      await streamLoopPromise;
      await Promise.resolve();

      expect(traceDuringStreamLoop).toBe(trace);
      expect(getCurrentTrace()).toBeNull();
    } finally {
      if (previousStorage === undefined) {
        delete globalScope[ALS_SYMBOL];
      } else {
        globalScope[ALS_SYMBOL] = previousStorage;
      }
    }
  });

  it('withTraceContext keeps context across awaits', async () => {
    const trace = new Trace({ name: 'manual-async-trace' });

    await withTraceContext({ trace }, async () => {
      expect(getCurrentTrace()).toBe(trace);
      await Promise.resolve();
      expect(getCurrentTrace()).toBe(trace);
      expect(getCurrentTraceContext()?.trace).toBe(trace);
    });
    expect(getCurrentTrace()).toBeNull();
  });

  it('does not allow setting spans after a trace ends', async () => {
    let error: unknown;

    await withTrace('workflow', async () => {
      setTimeout(() => {
        try {
          const span = new Span(
            {
              traceId: 'trace_123',
              data: { type: 'custom', name: 'late-span', data: {} },
            },
            processor,
          );
          setCurrentSpan(span);
        } catch (caught) {
          error = caught;
        }
      }, 0);
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('No existing trace found');
  });

  it('withAgentSpan nests a span within a trace and resets current span afterwards', async () => {
    let capturedSpanId: string | null = null;

    await withTrace('workflow', async () => {
      // At this point there is no current span
      expect(getCurrentSpan()).toBeNull();

      await withAgentSpan(async (span) => {
        capturedSpanId = span.spanId;
        // Inside the callback, the span should be the current one
        expect(getCurrentSpan()).toBe(span);
      });

      // After the helper returns, current span should be reset
      expect(getCurrentSpan()).toBeNull();
    });

    // Processor should have received span start/end notifications
    const startedIds = processor.spansStarted.map((s) => s.spanId);
    const endedIds = processor.spansEnded.map((s) => s.spanId);
    expect(startedIds).toContain(capturedSpanId);
    expect(endedIds).toContain(capturedSpanId);
  });

  it('sets previousSpan when updating the current span and maintains reset stack', async () => {
    await withTrace('workflow', async () => {
      const spanA = createAgentSpan({ data: { name: 'A' } });
      setCurrentSpan(spanA);
      expect(getCurrentSpan()).toBe(spanA);

      const spanB = createAgentSpan({ data: { name: 'B' } });
      setCurrentSpan(spanB);
      expect(spanB.previousSpan).toBe(spanA);

      const spanC = createAgentSpan({ data: { name: 'C' } });
      setCurrentSpan(spanC);
      expect(spanC.previousSpan).toBe(spanB);

      resetCurrentSpan();
      expect(getCurrentSpan()).toBe(spanB);

      resetCurrentSpan();
      expect(getCurrentSpan()).toBe(spanA);

      resetCurrentSpan();
      expect(getCurrentSpan()).toBeNull();
    });
  });

  it('withTraceContext preserves the captured span stack', async () => {
    await withTrace('workflow', async () => {
      const spanA = createAgentSpan({ data: { name: 'A' } });
      setCurrentSpan(spanA);
      const spanB = createAgentSpan({ data: { name: 'B' } });
      setCurrentSpan(spanB);
      const snapshot = getCurrentTraceContext();

      expect(snapshot?.span).toBe(spanB);
      expect(spanB.previousSpan).toBe(spanA);

      withTraceContext(snapshot, () => {
        const spanC = createAgentSpan({ data: { name: 'C' } });
        setCurrentSpan(spanC);

        expect(spanC.previousSpan).toBe(spanB);
        resetCurrentSpan();
        expect(getCurrentSpan()).toBe(spanB);
        resetCurrentSpan();
        expect(getCurrentSpan()).toBe(spanA);
      });

      expect(spanB.previousSpan).toBe(spanA);
      expect(getCurrentSpan()).toBe(spanB);
    });
  });

  it.each([false, true])(
    'attributes steered replacement usage to its own turn (stream=%s)',
    async (stream) => {
      const inputQueue = new RunInputQueue();
      class Interruptible extends ScriptedModel {
        getLiveInputMode() {
          return 'steer' as const;
        }
      }
      const model = new Interruptible([
        modelResponder(({ request }) => {
          inputQueue.steer('correction');
          request.signal!.throwIfAborted();
          return [];
        }),
        modelResponder(() => ({
          output: [assistantMessage('corrected')],
          usage: new Usage({
            requests: 1,
            inputTokens: 12,
            outputTokens: 4,
            totalTokens: 16,
          }),
        })),
      ]);
      const agent = new Agent({ name: 'editor', model });
      // First correct the draft before dispatch. Only the later abort consumes a turn.
      let first = true;
      const runner = new Runner({
        tracingDisabled: false,
        callModelInputFilter: ({ modelData }) => {
          if (first) {
            first = false;
            inputQueue.steer('before dispatch');
          }
          return modelData;
        },
      });
      const result = stream
        ? await runner.run(agent, 'draft', { stream: true, inputQueue })
        : await runner.run(agent, 'draft', { inputQueue });
      if ('completed' in result) await result.completed;
      const turns = processor.spansEnded.filter(
        (s) => s.spanData.type === 'turn',
      );
      expect(turns.map((s) => s.spanData.turn)).toEqual([1, 2]);
      expect(turns[1].spanData.usage).toMatchObject({
        input_tokens: 12,
        output_tokens: 4,
      });
    },
  );

  it.each([false, true])(
    'streaming run waits for stream loop to complete before calling onTraceEnd (live=%s)',
    async (live) => {
      // Set up model provider
      setDefaultModelProvider(new ScriptedModelProvider());

      const traceStartTimes: number[] = [];
      const traceEndTimes: number[] = [];
      const spanEndTimes: number[] = [];

      class OrderTrackingProcessor implements TracingProcessor {
        async onTraceStart(_trace: Trace): Promise<void> {
          traceStartTimes.push(Date.now());
        }
        async onTraceEnd(_trace: Trace): Promise<void> {
          traceEndTimes.push(Date.now());
        }
        async onSpanStart(_span: Span<any>): Promise<void> {
          // noop
        }
        async onSpanEnd(_span: Span<any>): Promise<void> {
          spanEndTimes.push(Date.now());
        }
        async shutdown(): Promise<void> {
          /* noop */
        }
        async forceFlush(): Promise<void> {
          /* noop */
        }
      }

      const orderProcessor = new OrderTrackingProcessor();
      setTraceProcessors([orderProcessor]);

      const agent = new Agent({
        name: 'TestAgent',
        model: new ScriptedModel([
          modelStream([
            {
              type: 'response_done',
              response: {
                id: 'resp-1',
                usage: {
                  requests: 1,
                  inputTokens: 0,
                  outputTokens: 0,
                  totalTokens: 0,
                },
                output: [fakeModelMessage('Final output')],
              },
            } as StreamEvent,
          ]),
        ]),
      });

      const runner = new Runner({
        tracingDisabled: false,
      });

      // Run with streaming
      const inputQueue = live ? new RunInputQueue() : undefined;
      const result = await runner.run(agent, 'test input', {
        stream: true,
        inputQueue,
      });

      // Consume the stream
      for await (const _event of result) {
        // consume all events
      }

      // Wait for completion
      await result.completed;

      // onTraceEnd should be called after all spans have ended
      expect(traceStartTimes.length).toBe(1);
      expect(traceEndTimes.length).toBe(1);
      if (inputQueue) expect(inputQueue.takePendingInput()).toEqual([]);
      expect(spanEndTimes.length).toBeGreaterThan(0);

      // The trace should end after all spans have ended
      const lastSpanEndTime = Math.max(...spanEndTimes);
      const traceEndTime = traceEndTimes[0];

      expect(traceEndTime).toBeGreaterThanOrEqual(lastSpanEndTime);
    },
  );
});

// -----------------------------------------------------------------------------------------
// Tests for MultiTracingProcessor.
// -----------------------------------------------------------------------------------------

describe('MultiTracingProcessor', () => {
  it('should call all processors shutdown when setting new processors', () => {
    const processor1 = new TestProcessor();
    processor1.shutdown = vi.fn();
    const processor2 = new TestProcessor();
    processor2.shutdown = vi.fn();
    const multiProcessor = new MultiTracingProcessor();
    multiProcessor.setProcessors([processor1]);
    expect(processor1.shutdown).not.toHaveBeenCalled();
    expect(processor2.shutdown).not.toHaveBeenCalled();
    multiProcessor.setProcessors([processor1, processor2]);
    expect(processor1.shutdown).not.toHaveBeenCalled();
    multiProcessor.setProcessors([processor2]);
    expect(processor1.shutdown).toHaveBeenCalled();
    expect(processor2.shutdown).not.toHaveBeenCalled();
    multiProcessor.shutdown();
    expect(processor2.shutdown).toHaveBeenCalled();
    expect(processor1.shutdown).toHaveBeenCalledTimes(1);
    expect(processor2.shutdown).toHaveBeenCalledTimes(1);
  });

  it('starts and flushes all processors', async () => {
    const processor1 = new TestProcessor() as TestProcessor & {
      start?: () => void;
    };
    const processor2 = new TestProcessor() as TestProcessor & {
      start?: () => void;
    };
    const start1 = vi.fn();
    const start2 = vi.fn();
    const flush1 = vi.fn().mockResolvedValue(undefined);
    const flush2 = vi.fn().mockResolvedValue(undefined);
    processor1.start = start1;
    processor2.start = start2;
    processor1.forceFlush = flush1;
    processor2.forceFlush = flush2;

    const multiProcessor = new MultiTracingProcessor();
    multiProcessor.addTraceProcessor(processor1);
    multiProcessor.addTraceProcessor(processor2);

    multiProcessor.start();
    expect(start1).toHaveBeenCalledTimes(1);
    expect(start2).toHaveBeenCalledTimes(1);

    await multiProcessor.forceFlush();
    expect(flush1).toHaveBeenCalledTimes(1);
    expect(flush2).toHaveBeenCalledTimes(1);
  });

  it('dispatches completed traces to all processors without using trace lifecycle methods', async () => {
    const processor1 = new TestProcessor();
    const processor2 = new TestProcessor();
    const multiProcessor = new MultiTracingProcessor();
    multiProcessor.addTraceProcessor(processor1);
    multiProcessor.addTraceProcessor(processor2);

    const traceProcessor = new TestProcessor();
    const trace = new Trace(
      { name: 'completed-trace', traceId: 'trace_completed', started: true },
      traceProcessor,
    );

    await trace.start();
    expect(traceProcessor.tracesStarted).toHaveLength(0);

    await multiProcessor.dispatchTrace(trace);

    expect(processor1.tracesStarted).toEqual([trace]);
    expect(processor1.tracesEnded).toEqual([trace]);
    expect(processor2.tracesStarted).toEqual([trace]);
    expect(processor2.tracesEnded).toEqual([trace]);
  });

  it('dispatches completed spans to all processors without mutating timestamps', async () => {
    const processor1 = new TestProcessor();
    const processor2 = new TestProcessor();
    const multiProcessor = new MultiTracingProcessor();
    multiProcessor.addTraceProcessor(processor1);
    multiProcessor.addTraceProcessor(processor2);

    const startedAt = '2026-05-22T00:00:00.000Z';
    const endedAt = '2026-05-22T00:00:01.000Z';
    const span = new Span(
      {
        traceId: 'trace_completed',
        spanId: 'span_completed',
        data: { type: 'custom', name: 'completed-span', data: {} },
        startedAt,
        endedAt,
      },
      new TestProcessor(),
    );

    await multiProcessor.dispatchSpan(span);

    expect(processor1.spansStarted).toEqual([span]);
    expect(processor1.spansEnded).toEqual([span]);
    expect(processor2.spansStarted).toEqual([span]);
    expect(processor2.spansEnded).toEqual([span]);
    expect(span.startedAt).toBe(startedAt);
    expect(span.endedAt).toBe(endedAt);
  });

  it('dispatches span starts and ends independently without mutating timestamps', async () => {
    const processor1 = new TestProcessor();
    const processor2 = new TestProcessor();
    const multiProcessor = new MultiTracingProcessor();
    multiProcessor.addTraceProcessor(processor1);
    multiProcessor.addTraceProcessor(processor2);

    const startedAt = '2026-05-22T00:00:00.000Z';
    const endedAt = '2026-05-22T00:00:01.000Z';
    const span = new Span(
      {
        traceId: 'trace_completed',
        spanId: 'span_completed',
        data: { type: 'custom', name: 'long-lived-span', data: {} },
        startedAt,
        endedAt,
      },
      new TestProcessor(),
    );

    await multiProcessor.dispatchSpanStart(span);

    expect(processor1.spansStarted).toEqual([span]);
    expect(processor1.spansEnded).toHaveLength(0);
    expect(processor2.spansStarted).toEqual([span]);
    expect(processor2.spansEnded).toHaveLength(0);
    expect(span.startedAt).toBe(startedAt);
    expect(span.endedAt).toBe(endedAt);

    await multiProcessor.dispatchSpanEnd(span);

    expect(processor1.spansStarted).toEqual([span]);
    expect(processor1.spansEnded).toEqual([span]);
    expect(processor2.spansStarted).toEqual([span]);
    expect(processor2.spansEnded).toEqual([span]);
    expect(span.startedAt).toBe(startedAt);
    expect(span.endedAt).toBe(endedAt);
  });

  it('does not dispatch no-op traces or spans', async () => {
    const processor = new TestProcessor();
    const multiProcessor = new MultiTracingProcessor();
    multiProcessor.addTraceProcessor(processor);

    const noopTrace = new NoopTrace();
    const traceWithNoopId = new Trace({
      name: 'no-op-id',
      traceId: NOOP_TRACE_OR_SPAN_ID,
    });
    const noopSpan = new NoopSpan(
      { type: 'custom', name: 'noop-span', data: {} },
      new TestProcessor(),
    );
    const spanWithNoopTraceId = new Span(
      {
        traceId: NOOP_TRACE_OR_SPAN_ID,
        spanId: 'span_completed',
        data: { type: 'custom', name: 'noop-trace-id', data: {} },
        startedAt: '2026-05-22T00:00:00.000Z',
        endedAt: '2026-05-22T00:00:01.000Z',
      },
      new TestProcessor(),
    );
    const spanWithNoopSpanId = new Span(
      {
        traceId: 'trace_completed',
        spanId: NOOP_TRACE_OR_SPAN_ID,
        data: { type: 'custom', name: 'noop-span-id', data: {} },
        startedAt: '2026-05-22T00:00:00.000Z',
        endedAt: '2026-05-22T00:00:01.000Z',
      },
      new TestProcessor(),
    );

    await multiProcessor.dispatchTrace(noopTrace);
    await multiProcessor.dispatchTrace(traceWithNoopId);
    await multiProcessor.dispatchSpan(noopSpan);
    await multiProcessor.dispatchSpan(spanWithNoopTraceId);
    await multiProcessor.dispatchSpan(spanWithNoopSpanId);
    await multiProcessor.dispatchSpanStart(noopSpan);
    await multiProcessor.dispatchSpanStart(spanWithNoopTraceId);
    await multiProcessor.dispatchSpanStart(spanWithNoopSpanId);
    await multiProcessor.dispatchSpanEnd(noopSpan);
    await multiProcessor.dispatchSpanEnd(spanWithNoopTraceId);
    await multiProcessor.dispatchSpanEnd(spanWithNoopSpanId);

    expect(processor.tracesStarted).toHaveLength(0);
    expect(processor.tracesEnded).toHaveLength(0);
    expect(processor.spansStarted).toHaveLength(0);
    expect(processor.spansEnded).toHaveLength(0);
  });
});

// -----------------------------------------------------------------------------------------
// Tests for completed trace dispatch helpers.
// -----------------------------------------------------------------------------------------

describe('completed trace dispatch helpers', () => {
  afterEach(() => {
    setTraceProcessors([defaultProcessor()]);
    setTracingDisabled(true);
  });

  it('dispatches completed traces and spans through TraceProvider', async () => {
    const processor = new TestProcessor();
    const provider = new TraceProvider();
    provider.setDisabled(false);
    provider.registerProcessor(processor);

    const trace = new Trace({ name: 'completed-trace' });
    const span = new Span(
      {
        traceId: trace.traceId,
        spanId: 'span_completed',
        data: { type: 'custom', name: 'completed-span', data: {} },
        startedAt: '2026-05-22T00:00:00.000Z',
        endedAt: '2026-05-22T00:00:01.000Z',
      },
      new TestProcessor(),
    );

    await provider.dispatchTrace(trace);
    await provider.dispatchSpan(span);

    expect(processor.tracesStarted).toEqual([trace]);
    expect(processor.tracesEnded).toEqual([trace]);
    expect(processor.spansStarted).toEqual([span]);
    expect(processor.spansEnded).toEqual([span]);
  });

  it('dispatches span starts and ends independently through TraceProvider', async () => {
    const processor = new TestProcessor();
    const provider = new TraceProvider();
    provider.setDisabled(false);
    provider.registerProcessor(processor);

    const span = new Span(
      {
        traceId: 'trace_completed',
        spanId: 'span_completed',
        data: { type: 'custom', name: 'long-lived-span', data: {} },
        startedAt: '2026-05-22T00:00:00.000Z',
        endedAt: '2026-05-22T00:00:01.000Z',
      },
      new TestProcessor(),
    );

    await provider.dispatchSpanStart(span);

    expect(processor.spansStarted).toEqual([span]);
    expect(processor.spansEnded).toHaveLength(0);

    await provider.dispatchSpanEnd(span);

    expect(processor.spansStarted).toEqual([span]);
    expect(processor.spansEnded).toEqual([span]);
  });

  it('does not dispatch completed traces and spans when TraceProvider tracing is disabled', async () => {
    const processor = new TestProcessor();
    const provider = new TraceProvider();
    provider.setDisabled(true);
    provider.registerProcessor(processor);

    const trace = new Trace({ name: 'completed-trace' });
    const span = new Span(
      {
        traceId: trace.traceId,
        spanId: 'span_completed',
        data: { type: 'custom', name: 'completed-span', data: {} },
        startedAt: '2026-05-22T00:00:00.000Z',
        endedAt: '2026-05-22T00:00:01.000Z',
      },
      new TestProcessor(),
    );

    await provider.dispatchTrace(trace);
    await provider.dispatchSpan(span);
    await provider.dispatchSpanStart(span);
    await provider.dispatchSpanEnd(span);

    expect(processor.tracesStarted).toHaveLength(0);
    expect(processor.tracesEnded).toHaveLength(0);
    expect(processor.spansStarted).toHaveLength(0);
    expect(processor.spansEnded).toHaveLength(0);
  });

  it('keeps an ordered snapshot of registrations across additions and replacements', () => {
    const first = new TestProcessor();
    const second = new TestProcessor();
    setTraceProcessors([first, second, first]);
    expect(supportsTraceProcessorManagement()).toBe(true);
    const snapshot = getTraceProcessors();

    addTraceProcessor(second);
    expect(getTraceProcessors()).toHaveLength(4);
    setTraceProcessors([]);
    expect(getTraceProcessors()).toHaveLength(0);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot).toHaveLength(3);
    expect(snapshot[0]).toBe(first);
    expect(snapshot[1]).toBe(second);
    expect(snapshot[2]).toBe(first);
  });

  it('detaches every registration of one instance and leaves cleanup to its owner', async () => {
    const first = new TestProcessor();
    const owned = new TestProcessor();
    const last = new TestProcessor();
    const survivorShutdown = vi.spyOn(first, 'shutdown');
    const survivorFlush = vi.spyOn(first, 'forceFlush');
    const shutdown = vi.spyOn(owned, 'shutdown');
    const flush = vi.spyOn(owned, 'forceFlush');
    setTraceProcessors([first, owned, last, owned]);
    const snapshot = getTraceProcessors();

    removeTraceProcessor(owned);
    removeTraceProcessor(owned);
    expect(snapshot).toHaveLength(4);
    const remaining = getTraceProcessors();
    expect(remaining).toHaveLength(2);
    expect(remaining[0]).toBe(first);
    expect(remaining[1]).toBe(last);

    expect(survivorShutdown).not.toHaveBeenCalled();
    await getGlobalTraceProvider().forceFlush();
    expect(survivorFlush).toHaveBeenCalledOnce();
    setTraceProcessors([]);
    expect(survivorShutdown).toHaveBeenCalledOnce();
    expect(flush).not.toHaveBeenCalled();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it('finishes the current event in order and uses the new list for the next event', async () => {
    const events: string[] = [];
    const first = new TestProcessor();
    const later = new TestProcessor();
    first.onTraceStart = async () => {
      events.push('first start');
      await Promise.resolve();
      removeTraceProcessor(later);
    };
    later.onTraceStart = async () => {
      events.push('later start');
    };
    first.onTraceEnd = async () => {
      events.push('first end');
    };
    later.onTraceEnd = async () => {
      events.push('later end');
    };
    setTracingDisabled(false);
    setTraceProcessors([first, later]);

    await dispatchTrace(new Trace({ name: 'remove during start' }));
    expect(events).toEqual(['first start', 'later start', 'first end']);
    expect(getTraceProcessors()).toEqual([first]);
  });

  it('dispatches completed traces and spans through global helpers', async () => {
    const processor = new TestProcessor();
    setTracingDisabled(false);
    setTraceProcessors([processor]);

    const trace = new Trace({ name: 'completed-trace' });
    const span = new Span(
      {
        traceId: trace.traceId,
        spanId: 'span_completed',
        data: { type: 'custom', name: 'completed-span', data: {} },
        startedAt: '2026-05-22T00:00:00.000Z',
        endedAt: '2026-05-22T00:00:01.000Z',
      },
      new TestProcessor(),
    );

    await dispatchTrace(trace);
    await dispatchSpan(span);

    expect(processor.tracesStarted).toEqual([trace]);
    expect(processor.tracesEnded).toEqual([trace]);
    expect(processor.spansStarted).toEqual([span]);
    expect(processor.spansEnded).toEqual([span]);
  });

  it('dispatches span starts and ends independently through global helpers', async () => {
    const processor = new TestProcessor();
    setTracingDisabled(false);
    setTraceProcessors([processor]);

    const span = new Span(
      {
        traceId: 'trace_completed',
        spanId: 'span_completed',
        data: { type: 'custom', name: 'long-lived-span', data: {} },
        startedAt: '2026-05-22T00:00:00.000Z',
        endedAt: '2026-05-22T00:00:01.000Z',
      },
      new TestProcessor(),
    );

    await dispatchSpanStart(span);

    expect(processor.spansStarted).toEqual([span]);
    expect(processor.spansEnded).toHaveLength(0);

    await dispatchSpanEnd(span);

    expect(processor.spansStarted).toEqual([span]);
    expect(processor.spansEnded).toEqual([span]);
  });

  it('does not dispatch completed traces and spans through global helpers when tracing is disabled', async () => {
    const processor = new TestProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(true);

    const trace = new Trace({ name: 'completed-trace' });
    const span = new Span(
      {
        traceId: trace.traceId,
        spanId: 'span_completed',
        data: { type: 'custom', name: 'completed-span', data: {} },
        startedAt: '2026-05-22T00:00:00.000Z',
        endedAt: '2026-05-22T00:00:01.000Z',
      },
      new TestProcessor(),
    );

    await dispatchTrace(trace);
    await dispatchSpan(span);
    await dispatchSpanStart(span);
    await dispatchSpanEnd(span);

    expect(processor.tracesStarted).toHaveLength(0);
    expect(processor.tracesEnded).toHaveLength(0);
    expect(processor.spansStarted).toHaveLength(0);
    expect(processor.spansEnded).toHaveLength(0);
  });
});

// -----------------------------------------------------------------------------------------
// Tests for TraceProvider disabled flag.
// -----------------------------------------------------------------------------------------

describe('TraceProvider disabled behavior', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps disabled tracing diagnostics free of trace and span payloads', async () => {
    vi.spyOn(coreLogger, 'dontLogModelData', 'get').mockReturnValue(false);
    vi.spyOn(coreLogger, 'dontLogToolData', 'get').mockReturnValue(false);
    const debug = vi.spyOn(coreLogger, 'debug').mockImplementation(() => {});
    const processor = new TestProcessor();
    const provider = new TraceProvider();
    provider.setDisabled(true);
    provider.registerProcessor(processor);
    const traceOptions = {
      name: 'synthetic workflow',
      metadata: { input: 'synthetic trace input' },
    };
    const spanOptions = {
      data: {
        type: 'function' as const,
        name: 'synthetic tool',
        input: 'synthetic tool input',
        output: 'synthetic tool output',
      },
    };
    const trace = new Trace(traceOptions, processor);
    const span = new Span(
      { ...spanOptions, traceId: trace.traceId },
      processor,
    );

    const noopTrace = provider.createTrace(traceOptions);
    const noopSpan = provider.createSpan(spanOptions, noopTrace);
    await noopTrace.start();
    noopSpan.start();
    noopSpan.end();
    noopSpan.end();
    await noopTrace.end();
    await provider.dispatchTrace(trace);
    await provider.dispatchSpan(span);
    await provider.dispatchSpanStart(span);
    await provider.dispatchSpanEnd(span);

    expect(noopTrace).toBeInstanceOf(NoopTrace);
    expect(noopSpan).toBeInstanceOf(NoopSpan);
    expect(debug.mock.calls).toEqual([
      ['Tracing is disabled. Not creating trace.'],
      ['Tracing is disabled. Not creating span.'],
      ['Tracing is disabled. Not dispatching trace.'],
      ['Tracing is disabled. Not dispatching span.'],
      ['Tracing is disabled. Not dispatching span start.'],
      ['Tracing is disabled. Not dispatching span end.'],
    ]);
    expect(processor.tracesStarted).toEqual([]);
    expect(processor.tracesEnded).toEqual([]);
    expect(processor.spansStarted).toEqual([]);
    expect(processor.spansEnded).toEqual([]);
  });

  it('keeps per-span disabled diagnostics free of payloads with tracing enabled', () => {
    vi.spyOn(coreLogger, 'dontLogModelData', 'get').mockReturnValue(false);
    vi.spyOn(coreLogger, 'dontLogToolData', 'get').mockReturnValue(false);
    const provider = new TraceProvider();
    provider.setDisabled(false);
    const trace = provider.createTrace({ name: 'synthetic workflow' });
    const debug = vi.spyOn(coreLogger, 'debug').mockImplementation(() => {});

    const span = provider.createSpan(
      {
        disabled: true,
        data: {
          type: 'custom',
          name: 'synthetic span',
          data: { input: 'synthetic input' },
        },
      },
      trace,
    );
    span.start();
    span.end();

    expect(span).toBeInstanceOf(NoopSpan);
    expect(debug.mock.calls).toEqual([
      ['Tracing is disabled. Not creating span.'],
    ]);
  });

  it('returns NoopTrace/NoopSpan when disabled', () => {
    const provider = new TraceProvider();
    provider.setDisabled(true);

    const trace = provider.createTrace({ name: 'disabled' });
    expect(trace).toBeInstanceOf(NoopTrace);
    expect(trace.traceId).toBe('no-op');

    const span = provider.createSpan(
      {
        data: { type: 'custom', name: 'noop', data: {} },
      },
      trace,
    );
    expect(span).toBeInstanceOf(NoopSpan);
  });
});

describe('TraceProvider ID generator behavior', () => {
  it('keeps the default ID generator immutable', () => {
    expect(Object.isFrozen(defaultTracingIdGenerator)).toBe(true);
    expect(
      Object.getOwnPropertyDescriptor(
        defaultTracingIdGenerator,
        'generateTraceId',
      )?.writable,
    ).toBe(false);
    expect(
      Object.getOwnPropertyDescriptor(
        defaultTracingIdGenerator,
        'generateSpanId',
      )?.writable,
    ).toBe(false);
  });

  it('uses a custom constructor ID generator for traces and spans', () => {
    const provider = new TraceProvider({
      idGenerator: {
        generateTraceId: () => 'trace_custom_1',
        generateSpanId: () => 'span_custom_1',
      },
    });
    provider.setDisabled(false);

    const trace = provider.createTrace({ name: 'deterministic' });
    const span = provider.createSpan(
      { data: { type: 'custom', name: 'deterministic', data: {} } },
      trace,
    );

    expect(trace.traceId).toBe('trace_custom_1');
    expect(span.spanId).toBe('span_custom_1');
    expect(span.traceId).toBe('trace_custom_1');
  });

  it('prefers explicit trace and span IDs over the configured generator', () => {
    const generateTraceId = vi.fn(() => 'trace_generated');
    const generateSpanId = vi.fn(() => 'span_generated');
    const provider = new TraceProvider({
      idGenerator: {
        generateTraceId,
        generateSpanId,
      },
    });
    provider.setDisabled(false);

    const trace = provider.createTrace({
      name: 'explicit',
      traceId: 'trace_explicit',
    });
    const span = provider.createSpan(
      {
        spanId: 'span_explicit',
        data: { type: 'custom', name: 'explicit', data: {} },
      },
      trace,
    );

    expect(trace.traceId).toBe('trace_explicit');
    expect(span.spanId).toBe('span_explicit');
    expect(generateTraceId).not.toHaveBeenCalled();
    expect(generateSpanId).not.toHaveBeenCalled();
  });

  it('configures and resets the global provider ID generator', () => {
    const provider = getGlobalTraceProvider();
    provider.setDisabled(false);

    try {
      setTracingIdGenerator({
        generateTraceId: () => 'trace_configured_global',
        generateSpanId: () => 'span_configured_global',
      });

      const trace = provider.createTrace({ name: 'global' });
      const span = provider.createSpan(
        { data: { type: 'custom', name: 'global', data: {} } },
        trace,
      );

      expect(trace.traceId).toBe('trace_configured_global');
      expect(span.spanId).toBe('span_configured_global');
    } finally {
      setTracingIdGenerator();
      provider.setDisabled(true);
    }
  });

  it('prefers provider ID generation methods over the global ID generator', () => {
    class DeterministicTraceProvider extends TraceProvider {
      override generateTraceId(): string {
        return 'trace_provider_custom';
      }

      override generateSpanId(): string {
        return 'span_provider_custom';
      }
    }

    const symbol = Symbol.for('openai.agents.core.traceProvider');
    const globalHolder = globalThis as unknown as Record<
      symbol | string,
      TraceProvider | undefined
    >;
    const original = globalHolder[symbol];
    const provider = new DeterministicTraceProvider();
    const generateTraceId = vi.fn(() => 'trace_global_generator');
    const generateSpanId = vi.fn(() => 'span_global_generator');

    provider.setDisabled(false);
    globalHolder[symbol] = provider;

    try {
      setTracingIdGenerator({ generateTraceId, generateSpanId });

      const trace = getGlobalTraceProvider().createTrace({
        name: 'provider-priority',
      });
      const span = getGlobalTraceProvider().createSpan(
        { data: { type: 'custom', name: 'provider-priority', data: {} } },
        trace,
      );

      expect(trace.traceId).toBe('trace_provider_custom');
      expect(span.spanId).toBe('span_provider_custom');
      expect(generateTraceId).not.toHaveBeenCalled();
      expect(generateSpanId).not.toHaveBeenCalled();
    } finally {
      setTracingIdGenerator();
      provider.setDisabled(true);
      if (typeof original === 'undefined') {
        delete globalHolder[symbol];
      } else {
        globalHolder[symbol] = original;
      }
    }
  });
});

describe('TraceProvider span creation without parents', () => {
  it('returns NoopSpan when no active trace is available', () => {
    const loggerError = vi
      .spyOn(coreLogger, 'error')
      .mockImplementation(() => {});
    const loggerDebug = vi
      .spyOn(coreLogger, 'debug')
      .mockImplementation(() => {});
    const provider = new TraceProvider();
    provider.setDisabled(false);

    const span = provider.createSpan({
      data: { type: 'custom', name: 'no-trace', data: {} },
    });
    expect(span).toBeInstanceOf(NoopSpan);
    expect(loggerDebug).toHaveBeenCalledWith(
      'No active trace. Make sure to start a trace with `withTrace()` first. Returning NoopSpan.',
    );
    expect(loggerError).not.toHaveBeenCalled();
    loggerDebug.mockRestore();
    loggerError.mockRestore();
  });

  it('creates spans using the active trace when no parent is provided', async () => {
    const provider = getGlobalTraceProvider();
    provider.setDisabled(false);

    await withTrace('active-trace', async () => {
      const trace = getCurrentTrace();
      expect(trace).not.toBeNull();
      const span = provider.createSpan({
        data: { type: 'custom', name: 'active', data: {} },
      });
      expect(span).toBeInstanceOf(Span);
      expect(span.traceId).toBe(trace?.traceId);
    });

    provider.setDisabled(true);
  });

  it('returns NoopSpan when parent trace/span is noop', () => {
    const provider = new TraceProvider();
    provider.setDisabled(false);

    const fromTrace = provider.createSpan(
      { data: { type: 'custom', name: 'noop-trace', data: {} } },
      new NoopTrace(),
    );
    expect(fromTrace).toBeInstanceOf(NoopSpan);

    const traceWithNoopId = new Trace({
      name: 'noop-trace-id',
      traceId: 'no-op',
    });
    const fromTraceId = provider.createSpan(
      { data: { type: 'custom', name: 'noop-trace-id', data: {} } },
      traceWithNoopId,
    );
    expect(fromTraceId).toBeInstanceOf(NoopSpan);

    const noopSpan = new NoopSpan(
      { type: 'custom', name: 'noop-span', data: {} },
      new TestProcessor(),
    );
    const fromSpan = provider.createSpan(
      { data: { type: 'custom', name: 'noop-parent', data: {} } },
      noopSpan,
    );
    expect(fromSpan).toBeInstanceOf(NoopSpan);
  });

  it('returns NoopSpan when the span id is the no-op sentinel', async () => {
    const provider = getGlobalTraceProvider();
    provider.setDisabled(false);

    await withTrace('active-trace', async () => {
      const span = provider.createSpan({
        data: { type: 'custom', name: 'noop-id', data: {} },
        spanId: 'no-op',
      });
      expect(span).toBeInstanceOf(NoopSpan);
    });

    provider.setDisabled(true);
  });

  it('returns NoopSpan when the parent span id is the no-op sentinel', async () => {
    const provider = getGlobalTraceProvider();
    provider.setDisabled(false);

    await withTrace('active-trace', async () => {
      const currentTrace = getCurrentTrace();
      expect(currentTrace).not.toBeNull();

      const parentSpan = new Span(
        {
          traceId: currentTrace!.traceId,
          spanId: 'no-op',
          data: { type: 'custom', name: 'noop-parent-id', data: {} },
        },
        new TestProcessor(),
      );
      setCurrentSpan(parentSpan);

      try {
        const span = provider.createSpan({
          data: { type: 'custom', name: 'child', data: {} },
        });
        expect(span).toBeInstanceOf(NoopSpan);
      } finally {
        resetCurrentSpan();
      }
    });

    provider.setDisabled(true);
  });

  it('returns NoopSpan when span options are disabled', () => {
    const provider = new TraceProvider();
    provider.setDisabled(false);

    const span = provider.createSpan({
      data: { type: 'custom', name: 'disabled-span', data: {} },
      disabled: true,
    });
    expect(span).toBeInstanceOf(NoopSpan);
  });

  it('returns NoopSpan when the current trace is a NoopTrace', async () => {
    const provider = getGlobalTraceProvider();
    setTracingDisabled(true);

    await withTrace('noop-trace', async () => {
      const span = provider.createSpan({
        data: { type: 'custom', name: 'noop-trace-span', data: {} },
      });
      expect(span).toBeInstanceOf(NoopSpan);
    });

    setTracingDisabled(false);
  });

  it('returns NoopSpan when the current span is a NoopSpan', async () => {
    const provider = getGlobalTraceProvider();
    provider.setDisabled(false);

    await withTrace('active-trace', async () => {
      const noopSpan = new NoopSpan(
        { type: 'custom', name: 'noop-current', data: {} },
        new TestProcessor(),
      );
      setCurrentSpan(noopSpan);
      try {
        const span = provider.createSpan({
          data: { type: 'custom', name: 'child', data: {} },
        });
        expect(span).toBeInstanceOf(NoopSpan);
      } finally {
        resetCurrentSpan();
      }
    });

    provider.setDisabled(true);
  });
});

// -----------------------------------------------------------------------------------------
// Tests for ResponseSpanData serialization.
// -----------------------------------------------------------------------------------------

describe('ResponseSpanData serialization', () => {
  it('removes private fields _input and _response from JSON output', () => {
    const data: ResponseSpanData = {
      type: 'response',
      response_id: 'resp_123',
      _input: 'private input data',
      _response: { id: 'response_obj' } as any,
    };

    const span = new Span({ traceId: 'trace_123', data }, new TestProcessor());

    const json = span.toJSON() as any;

    expect(json.span_data.type).toBe('response');
    expect(json.span_data.response_id).toBe('resp_123');
    expect(json.span_data).not.toHaveProperty('_input');
    expect(json.span_data).not.toHaveProperty('_response');
  });
});

// Regression: forceFlush must not resolve while a previously-triggered export is still running.
describe('BatchTraceProcessor forceFlush in-flight export', () => {
  it('waits for an in-flight export after the buffer has been drained', async () => {
    let markExportStarted!: () => void;
    let releaseExport!: () => void;
    const exportStarted = new Promise<void>((resolve) => {
      markExportStarted = resolve;
    });
    const exportReleased = new Promise<void>((resolve) => {
      releaseExport = resolve;
    });
    const delayedExporter: TracingExporter = {
      export: async () => {
        markExportStarted();
        await exportReleased;
      },
    };
    const processor = new BatchTraceProcessor(delayedExporter, {
      maxQueueSize: 10,
      maxBatchSize: 100,
      exportTriggerRatio: 0.1,
      scheduleDelay: 10000,
    });

    await processor.onTraceStart(new Trace({ name: 'first' }));
    const pendingExport = processor.onTraceStart(new Trace({ name: 'second' }));
    await exportStarted;

    let flushSettled = false;
    const flushPromise = processor.forceFlush().then(() => {
      flushSettled = true;
    });
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(flushSettled).toBe(false);
    } finally {
      releaseExport();
      await pendingExport;
      await flushPromise;
      await processor.shutdown();
    }
  });

  it('waits for a surviving export when a concurrent forced batch fails', async () => {
    const errorSpy = vi.spyOn(coreLogger, 'error').mockImplementation(() => {});
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    let markSecondAttempted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const firstReleased = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondAttempted = new Promise<void>((resolve) => {
      markSecondAttempted = resolve;
    });
    let exportCalls = 0;
    const exported: Array<(Trace | Span<any>)[]> = [];
    const exporter: TracingExporter = {
      export: async (items) => {
        exportCalls += 1;
        if (exportCalls === 1) {
          markFirstStarted();
          await firstReleased;
          return;
        }
        if (exportCalls === 2) {
          markSecondAttempted();
          throw new Error('forced batch failed');
        }
        exported.push([...items]);
      },
    };
    const processor = new BatchTraceProcessor(exporter, {
      maxQueueSize: 10,
      maxBatchSize: 100,
      exportTriggerRatio: 0.5,
      scheduleDelay: 10000,
    });

    try {
      for (let index = 0; index < 5; index += 1) {
        await processor.onTraceStart(new Trace({ name: `queued-${index}` }));
      }
      const firstExport = processor.onTraceStart(
        new Trace({ name: 'trigger-first-export' }),
      );
      await firstStarted;

      await processor.onTraceStart(new Trace({ name: 'buffered-for-flush' }));
      let flushSettled = false;
      const flushPromise = processor.forceFlush().then(() => {
        flushSettled = true;
      });

      await secondAttempted;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(flushSettled).toBe(false);

      releaseFirst();
      await firstExport;
      await flushPromise;

      await processor.onTraceStart(new Trace({ name: 'after-failure' }));
      await processor.forceFlush();
      expect(exportCalls).toBe(3);
      expect(exported).toHaveLength(1);
      expect((exported[0][0] as Trace).name).toBe('after-failure');
    } finally {
      releaseFirst?.();
      await processor.shutdown();
      errorSpy.mockRestore();
    }
  });

  it('finishes forceFlush when timed shutdown cancels the export it is waiting for', async () => {
    vi.useFakeTimers();
    let markExportStarted!: () => void;
    const exportStarted = new Promise<void>((resolve) => {
      markExportStarted = resolve;
    });
    let exportSignal: AbortSignal | undefined;
    const exporter: TracingExporter = {
      export: async (_items, signal) => {
        exportSignal = signal;
        markExportStarted();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };
    const processor = new BatchTraceProcessor(exporter, {
      maxQueueSize: 10,
      maxBatchSize: 100,
      exportTriggerRatio: 0.1,
      scheduleDelay: 10000,
    });

    try {
      await processor.onTraceStart(new Trace({ name: 'queued' }));
      const activeExport = processor.onTraceStart(
        new Trace({ name: 'trigger-export' }),
      );
      await exportStarted;

      const flushPromise = processor.forceFlush();
      const shutdownPromise = processor.shutdown(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(exportSignal?.aborted).toBe(true);
      await Promise.all([activeExport, flushPromise, shutdownPromise]);
    } finally {
      vi.useRealTimers();
    }
  });
});
