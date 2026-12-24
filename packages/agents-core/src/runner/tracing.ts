import { catalogOf } from '../skills/catalog';
import { Agent } from '../agent';
import { Handoff } from '../handoff';
import { ModelTracing } from '../model';
import { Tool } from '../tool';
import { resetCurrentSpan, setCurrentSpan } from '../tracing/context';
import { createAgentSpan, createTaskSpan, createTurnSpan } from '../tracing';
import { getGlobalTraceProvider } from '../tracing/provider';
import {
  Span,
  type TaskSpanData,
  type TaskUsageData,
  type TurnSpanData,
  type TurnUsageData,
} from '../tracing/spans';
import { Trace } from '../tracing/traces';
import { type RequestUsage, Usage } from '../usage';
import type { TokenDetails } from '../types/protocol';

export type TraceOverrideConfig = {
  traceId?: string;
  workflowName?: string;
  groupId?: string;
  traceMetadata?: Record<string, any>;
  tracingApiKey?: string;
};

type EnsureAgentSpanParams<TContext> = {
  agent: Agent<TContext, any>;
  handoffs: Handoff<any, any>[];
  tools: Tool<TContext>[];
  currentSpan?: ReturnType<typeof createAgentSpan>;
  parent?: Span<any> | Trace;
};

type UsageSnapshot = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
};

export type RunnerSpanLifecycle<TSpanData extends TaskSpanData | TurnSpanData> =
  {
    span: Span<TSpanData>;
    ownedUsage: UsageSnapshot;
  };

function sumUsageDetail(usage: Usage, key: string): number {
  return usage.inputTokensDetails.reduce((total, details) => {
    const value = details[key];
    return total + (typeof value === 'number' ? value : 0);
  }, 0);
}

function snapshotUsage(usage: Usage): UsageSnapshot {
  return {
    requests: usage.requests,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    cachedInputTokens:
      sumUsageDetail(usage, 'cached_tokens') +
      sumUsageDetail(usage, 'cached_input_tokens'),
    cacheWriteInputTokens: sumUsageDetail(usage, 'cache_write_tokens'),
  };
}

function emptyUsageSnapshot(): UsageSnapshot {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
  };
}

function addUsageSnapshot(target: UsageSnapshot, increment: Usage): void {
  const added = snapshotUsage(increment);
  target.requests += added.requests;
  target.inputTokens += added.inputTokens;
  target.outputTokens += added.outputTokens;
  target.totalTokens += added.totalTokens;
  target.cachedInputTokens += added.cachedInputTokens;
  target.cacheWriteInputTokens += added.cacheWriteInputTokens;
}

function trackRunnerSpanUsage<TSpanData extends TaskSpanData | TurnSpanData>(
  span: Span<TSpanData>,
): RunnerSpanLifecycle<TSpanData> {
  return { span, ownedUsage: emptyUsageSnapshot() };
}

export function recordRunnerSpanUsage(
  lifecycle: RunnerSpanLifecycle<TaskSpanData | TurnSpanData> | undefined,
  increment: Usage,
): void {
  if (lifecycle) {
    addUsageSnapshot(lifecycle.ownedUsage, increment);
  }
}

function hasUsage(usage: UsageSnapshot): boolean {
  return Object.values(usage).some((value) => value !== 0);
}

function toTurnUsageData(usage: UsageSnapshot): TurnUsageData {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cached_input_tokens: usage.cachedInputTokens,
    cache_write_input_tokens: usage.cacheWriteInputTokens,
  };
}

export function startTaskSpan(
  name: string,
  parent?: Span<any> | Trace,
): RunnerSpanLifecycle<TaskSpanData> {
  const span = createTaskSpan({ data: { name } }, parent);
  span.start();
  setCurrentSpan(span);
  return trackRunnerSpanUsage(span);
}

// Token details accept arbitrary provider JSON. Only copy SDK token counters.
function tokenCounters(details: TokenDetails, keys: string[]) {
  const counters: TokenDetails = {};
  for (const key of keys) {
    const value = details[key];
    if (typeof value === 'number') counters[key] = value;
  }
  return counters;
}

function inputCounters(details: TokenDetails) {
  return tokenCounters(details, [
    'cached_tokens',
    'cached_input_tokens',
    'cache_write_tokens',
  ]);
}

function outputCounters(details: TokenDetails) {
  return tokenCounters(details, ['reasoning_tokens']);
}

// Provider JSON can carry nonnumeric totals even when the run records usage.
// Use the same missing-total fallback as Usage and RequestUsage.
function tokenTotals(usage: Usage | RequestUsage) {
  const inputTokens =
    typeof usage.inputTokens === 'number' ? usage.inputTokens : 0;
  const outputTokens =
    typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens:
      typeof usage.totalTokens === 'number'
        ? usage.totalTokens
        : inputTokens + outputTokens,
  };
}

function processorUsage(increments: Usage[]): Usage {
  const snapshot = new Usage();
  for (const usage of increments) {
    snapshot.add(
      new Usage({
        requests: typeof usage.requests === 'number' ? usage.requests : 0,
        ...tokenTotals(usage),
        inputTokensDetails: usage.inputTokensDetails.map(inputCounters),
        outputTokensDetails: usage.outputTokensDetails.map(outputCounters),
        requestUsageEntries: usage.requestUsageEntries?.map((entry) => ({
          ...tokenTotals(entry),
          inputTokensDetails: inputCounters(entry.inputTokensDetails),
          outputTokensDetails: outputCounters(entry.outputTokensDetails),
        })),
      }),
    );
  }
  return snapshot;
}

// Failed usage is admitted immediately, even if a guardrail later discards
// the final response. Keep this call separate from child and session usage.
export function trackModelCall(
  span: ReturnType<typeof createAgentSpan> | undefined,
  runUsage: Usage,
  recordUsage: (usage: Usage) => void,
) {
  const increments: Usage[] = [];
  function record(usage: Usage) {
    runUsage.add(usage);
    increments.push(usage);
    recordUsage(usage);
  }
  return {
    // Only a new cancellation during notification prevents dispatch. The
    // runner retains its existing policy for an already aborted first request.
    start(signal?: AbortSignal): boolean {
      const alreadyAborted = signal?.aborted;
      getGlobalTraceProvider()._notifyAgentActivity?.(
        span,
        (processor, agent) => processor.onModelCallStart?.(agent),
      );
      return alreadyAborted || !signal?.aborted;
    },
    record,
    finish() {
      if (!increments.length) return;
      getGlobalTraceProvider()._notifyAgentActivity?.(
        span,
        (processor, agent) =>
          processor.onModelCallEnd?.(agent, processorUsage(increments)),
      );
      increments.length = 0;
    },
  };
}

export function notifyAgentRunStart(span: ReturnType<typeof createAgentSpan>) {
  getGlobalTraceProvider()._notifyAgentActivity?.(span, (processor, agent) =>
    processor.onAgentRunStart?.(agent),
  );
}

function startAgentSpanForInterruptedResume<TContext>(
  agent: Agent<TContext, any>,
  restoredSpan?: ReturnType<typeof createAgentSpan>,
  parent?: Span<any> | Trace,
): ReturnType<typeof createAgentSpan> {
  const span = createAgentSpan(
    {
      data: {
        name: agent.name,
        handoffs: [...(restoredSpan?.spanData.handoffs ?? [])],
        tools: [...(restoredSpan?.spanData.tools ?? [])],
        output_type:
          restoredSpan?.spanData.output_type ?? agent.outputSchemaName,
      },
    },
    parent,
  );
  span.start();
  setCurrentSpan(span);
  notifyAgentRunStart(span);
  catalogOf(agent)?.traceResolution();
  return span;
}

export function ensureActiveAgentSpanForInterruptedResume<TContext>(options: {
  agent: Agent<TContext, any>;
  restoredAgentSpan?: ReturnType<typeof createAgentSpan>;
  parent?: Span<any> | Trace;
}): ReturnType<typeof createAgentSpan> {
  if (options.restoredAgentSpan?.endedAt === null) {
    setCurrentSpan(options.restoredAgentSpan);
    notifyAgentRunStart(options.restoredAgentSpan);
    return options.restoredAgentSpan;
  }
  return startAgentSpanForInterruptedResume(
    options.agent,
    options.restoredAgentSpan,
    options.parent,
  );
}

export function startRunnerInvocationSpans<TContext>(options: {
  name: string;
  agent: Agent<TContext, any>;
  restoredAgentSpan?: ReturnType<typeof createAgentSpan>;
  resumeInterruptedTurn: boolean;
  parent?: Span<any> | Trace;
}): {
  taskSpan: RunnerSpanLifecycle<TaskSpanData>;
  agentSpan?: ReturnType<typeof createAgentSpan>;
} {
  options.restoredAgentSpan?.end();
  const taskSpan = startTaskSpan(options.name, options.parent);
  const agentSpan = options.resumeInterruptedTurn
    ? startAgentSpanForInterruptedResume(
        options.agent,
        options.restoredAgentSpan,
        taskSpan.span,
      )
    : undefined;
  return { taskSpan, agentSpan };
}

export function startTurnSpan(
  turn: number,
  agentName: string,
  parent?: Span<any> | Trace,
): RunnerSpanLifecycle<TurnSpanData> {
  const span = createTurnSpan(
    { data: { turn, agent_name: agentName } },
    parent,
  );
  span.start();
  setCurrentSpan(span);
  return trackRunnerSpanUsage(span);
}

export function ensureTurnSpan(
  current: RunnerSpanLifecycle<TurnSpanData> | undefined,
  turn: number,
  agentName: string,
  parent?: Span<any> | Trace,
): RunnerSpanLifecycle<TurnSpanData> {
  return current ?? startTurnSpan(turn, agentName, parent);
}

export function finishRunnerSpan(
  lifecycle: RunnerSpanLifecycle<TaskSpanData | TurnSpanData> | undefined,
): void {
  if (!lifecycle) {
    return;
  }
  if (hasUsage(lifecycle.ownedUsage)) {
    if (lifecycle.span.spanData.type === 'task') {
      const taskUsage: TaskUsageData = {
        ...toTurnUsageData(lifecycle.ownedUsage),
        requests: lifecycle.ownedUsage.requests,
        total_tokens: lifecycle.ownedUsage.totalTokens,
      };
      lifecycle.span.spanData.usage = taskUsage;
    } else {
      lifecycle.span.spanData.usage = toTurnUsageData(lifecycle.ownedUsage);
    }
  }
  lifecycle.span.end();
  resetCurrentSpan();
}

export function setRunnerSpanError(
  lifecycle: RunnerSpanLifecycle<TaskSpanData | TurnSpanData> | undefined,
  error: unknown,
  traceIncludeSensitiveData: boolean,
): void {
  lifecycle?.span.setError({
    message: 'Error in agent run',
    data: {
      error: getRunnerSpanErrorDetails(error, traceIncludeSensitiveData),
    },
  });
}

export function getRunnerSpanErrorDetails(
  error: unknown,
  traceIncludeSensitiveData: boolean,
): string {
  if (traceIncludeSensitiveData) {
    return String(error);
  }
  return 'Error';
}

/**
 * Normalizes tracing configuration into the format expected by model providers.
 * Returns `false` to disable tracing, `true` to include full payload data, or
 * `'enabled_without_data'` to omit sensitive content while still emitting spans.
 */
export function getTracing(
  tracingDisabled: boolean,
  traceIncludeSensitiveData: boolean,
): ModelTracing {
  if (tracingDisabled) {
    return false;
  }

  if (traceIncludeSensitiveData) {
    return true;
  }

  return 'enabled_without_data';
}

function rebaseSpanChain(span: Span<any>, trace: Trace): Span<any> {
  const previousSpan = span.previousSpan
    ? rebaseSpanChain(span.previousSpan, trace)
    : undefined;
  const parent = previousSpan ?? trace;

  const rebasedSpan = getGlobalTraceProvider().createSpan(
    {
      spanId: span.spanId,
      parentId: span.parentId ?? undefined,
      startedAt: span.startedAt ?? undefined,
      endedAt: span.endedAt ?? undefined,
      data: span.spanData as any,
      error: span.error ?? undefined,
      tracingApiKey: span.tracingApiKey,
    },
    parent,
  );
  rebasedSpan.previousSpan = previousSpan;
  return rebasedSpan;
}

export function applyTraceOverrides(
  trace: Trace,
  currentSpan: Span<any> | undefined,
  overrides: TraceOverrideConfig,
): { trace: Trace; currentSpan: Span<any> | undefined } {
  const traceIdOverride =
    overrides.traceId !== undefined && overrides.traceId !== trace.traceId;
  const tracingApiKeyOverride =
    overrides.tracingApiKey !== undefined &&
    overrides.tracingApiKey !== trace.tracingApiKey;
  const traceMetadataOverride =
    overrides.traceMetadata !== undefined &&
    overrides.traceMetadata !== trace.metadata;

  if (overrides.traceId !== undefined) {
    trace.traceId = overrides.traceId;
  }
  if (overrides.workflowName !== undefined) {
    trace.name = overrides.workflowName;
  }
  if (overrides.groupId !== undefined) {
    trace.groupId = overrides.groupId ?? null;
  }
  if (overrides.traceMetadata !== undefined) {
    trace.metadata = overrides.traceMetadata;
  }
  if (overrides.tracingApiKey !== undefined) {
    trace.tracingApiKey = overrides.tracingApiKey;
  }

  if (
    currentSpan &&
    (traceIdOverride || tracingApiKeyOverride || traceMetadataOverride)
  ) {
    return { trace, currentSpan: rebaseSpanChain(currentSpan, trace) };
  }

  return { trace, currentSpan };
}

/**
 * Ensures an agent span exists and updates tool metadata if already present.
 * Returns the span so callers can pass it through run state.
 */
export function ensureAgentSpan<TContext>(
  params: EnsureAgentSpanParams<TContext>,
) {
  const { agent, handoffs, tools, currentSpan, parent } = params;
  const existingSpan = currentSpan;
  if (existingSpan) {
    existingSpan.spanData.handoffs = handoffs.map((h) => h.agentName);
    existingSpan.spanData.tools = tools.map((t) => t.name);
    return existingSpan;
  }

  const handoffNames = handoffs.map((h) => h.agentName);
  const span = createAgentSpan(
    {
      data: {
        name: agent.name,
        handoffs: handoffNames,
        tools: tools.map((t) => t.name),
        output_type: agent.outputSchemaName,
      },
    },
    parent,
  );
  span.start();
  setCurrentSpan(span);
  notifyAgentRunStart(span);
  catalogOf(agent)?.traceResolution();
  return span;
}
