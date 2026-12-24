import { UserError } from '../errors';
import { TracingProcessor } from './processor';
import { getGlobalTraceProvider, type TraceProvider } from './provider';
import type { TracingConfig } from './config';
import type { Span, SpanData } from './spans';
import type { Trace } from './traces';
import type { TracingIdGenerator } from './utils';

export {
  getCurrentTraceContext,
  getCurrentSpan,
  getCurrentTrace,
  getOrCreateTrace,
  resetCurrentSpan,
  setCurrentSpan,
  setTracingContextStorage,
  withTraceContext,
  withTrace,
} from './context';
export type { TraceContextSnapshot, TracingContextStorage } from './context';
export * from './createSpans';
export {
  type AgentRunRef,
  BatchTraceProcessor,
  TracingExporter,
  TracingProcessor,
  ConsoleSpanExporter,
  MultiTracingProcessor,
} from './processor';
export { NoopSpan, Span } from './spans';
export type {
  SpanData,
  AgentSpanData,
  TaskSpanData,
  TurnSpanData,
  TaskUsageData,
  TurnUsageData,
  FunctionSpanData,
  GenerationUsageData,
  GenerationSpanData,
  ResponseSpanData,
  HandoffSpanData,
  CustomSpanData,
  GuardrailSpanData,
  TranscriptionSpanData,
  SpeechSpanData,
  SpeechGroupSpanData,
  MCPListToolsSpanData,
  SpanOptions,
  SpanError,
} from './spans';
export { NoopTrace, Trace } from './traces';
export {
  defaultTracingIdGenerator,
  generateGroupId,
  generateSpanId,
  generateTraceId,
} from './utils';
export type { TracingIdGenerator } from './utils';
export type { TraceProviderOptions } from './provider';
export type { TracingConfig };

/**
 * Add a processor to the list of processors. Each processor will receive all traces/spans.
 * If you need to remove it later, check {@link supportsTraceProcessorManagement} first.
 *
 * @param processor - The processor to add.
 */
export function addTraceProcessor(processor: TracingProcessor): void {
  getGlobalTraceProvider().registerProcessor(processor);
}

function supportsProcessorManagement(provider: TraceProvider): boolean {
  return (
    typeof provider.getProcessors === 'function' &&
    typeof provider.removeProcessor === 'function'
  );
}

/**
 * Check whether the global provider supports both listing and removing processors.
 * An older copy of `@openai/agents-core` may have installed the provider first.
 */
export function supportsTraceProcessorManagement(): boolean {
  return supportsProcessorManagement(getGlobalTraceProvider());
}

function requireProcessorManagement(): TraceProvider {
  const provider = getGlobalTraceProvider();
  if (!supportsProcessorManagement(provider)) {
    throw new UserError(
      'The global trace provider does not support listing and removing processors. ' +
        'Upgrade all copies of @openai/agents-core to the same version that supports these operations and restart the application. ' +
        'Check supportsTraceProcessorManagement() before calling addTraceProcessor().',
    );
  }
  return provider;
}

/**
 * Return a frozen snapshot of trace processors in registration order, including
 * duplicates. The processors themselves are shared with the provider.
 *
 * @throws {UserError} If {@link supportsTraceProcessorManagement} returns false.
 */
export function getTraceProcessors(): readonly TracingProcessor[] {
  return requireProcessorManagement().getProcessors();
}

/**
 * Remove all registrations of this exact instance. Missing processors are ignored.
 * Remove between traces. An event already in progress can still reach the processor,
 * and later events, including matching end events, use the updated registrations.
 * A change also stops pending tool call ID notifications for the current span.
 * The owner is responsible for flushing and shutting down the processor after
 * its work finishes.
 *
 * @throws {UserError} If {@link supportsTraceProcessorManagement} returns false.
 */
export function removeTraceProcessor(processor: TracingProcessor): void {
  requireProcessorManagement().removeProcessor(processor);
}

/**
 * Set the list of processors. This will replace any existing processors.
 *
 * @param processors - The list of processors to set.
 */
export function setTraceProcessors(processors: TracingProcessor[]): void {
  getGlobalTraceProvider().setProcessors(processors);
}

/**
 * Set the disabled state of the tracing provider.
 *
 * @param disabled - Whether to disable tracing.
 */
export function setTracingDisabled(disabled: boolean): void {
  getGlobalTraceProvider().setDisabled(disabled);
}

/**
 * Set the trace and span ID generator for the global tracing provider.
 *
 * @param idGenerator - Custom ID generator methods, or undefined to restore defaults.
 */
export function setTracingIdGenerator(
  idGenerator?: Partial<TracingIdGenerator>,
): void {
  getGlobalTraceProvider().setIdGenerator(idGenerator);
}

/**
 * Dispatch a completed trace lifecycle to all processors registered on the
 * global tracing provider.
 *
 * This bypasses Trace.start() and Trace.end(), so callers can replay a
 * completed lifecycle without mutating the trace state.
 */
export async function dispatchTrace(trace: Trace): Promise<void> {
  await getGlobalTraceProvider().dispatchTrace(trace);
}

/**
 * Dispatch a completed span lifecycle to all processors registered on the
 * global tracing provider.
 *
 * This bypasses Span.start() and Span.end(), so callers can replay a completed
 * lifecycle without mutating existing timestamps.
 */
export async function dispatchSpan<TSpanData extends SpanData>(
  span: Span<TSpanData>,
): Promise<void> {
  await getGlobalTraceProvider().dispatchSpan(span);
}

/**
 * Dispatch a span start event to all processors registered on the global
 * tracing provider.
 *
 * This bypasses Span.start(), so callers can emit a start event without
 * mutating the span state or existing timestamps.
 */
export async function dispatchSpanStart<TSpanData extends SpanData>(
  span: Span<TSpanData>,
): Promise<void> {
  await getGlobalTraceProvider().dispatchSpanStart(span);
}

/**
 * Dispatch a span end event to all processors registered on the global tracing
 * provider.
 *
 * This bypasses Span.end(), so callers can emit an end event without mutating
 * the span state or existing timestamps.
 */
export async function dispatchSpanEnd<TSpanData extends SpanData>(
  span: Span<TSpanData>,
): Promise<void> {
  await getGlobalTraceProvider().dispatchSpanEnd(span);
}

/**
 * Start the trace export loop.
 */
export function startTraceExportLoop(): void {
  getGlobalTraceProvider().startExportLoop();
}
