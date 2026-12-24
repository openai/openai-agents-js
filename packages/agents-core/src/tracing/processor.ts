import type { FunctionSpanData, Span as TSpan } from './spans';
import type { Usage } from '../usage';
import { Trace } from './traces';
import logger, { logModelAndToolActionError } from '../logger';
import {
  timer as _timer,
  isTracingLoopRunningByDefault,
} from '@openai/agents-core/_shims';
import type { Timeout, Timer } from '../shims/interface';
import { tracing } from '../config';
import { combineAbortSignals } from '../utils/abortSignals';
import { NOOP_TRACE_OR_SPAN_ID } from './utils';

type Span = TSpan<any>;

function isNoopSpan(span: Span): boolean {
  return (
    span.traceId === NOOP_TRACE_OR_SPAN_ID ||
    span.spanId === NOOP_TRACE_OR_SPAN_ID
  );
}

/** Identifies the runner's agent span without exposing its contents. */
export type AgentRunRef = Readonly<{ traceId: string; spanId: string }>;

/**
 * Interface for processing traces
 */
export interface TracingProcessor {
  /**
   * Called when the trace processor should start processing traces.
   * Only available if the processor is performing tasks like exporting traces in a loop to start
   * the loop
   */
  start?(): void;

  /***
   * Called when a trace is started
   */
  onTraceStart(trace: Trace): Promise<void>;

  /**
   * Called when a trace is ended
   */
  onTraceEnd(trace: Trace): Promise<void>;

  /**
   * Called when a span is started
   */
  onSpanStart(span: Span): Promise<void>;

  /**
   * Initialize counters before the runner starts work, including approved tools
   * on resume. Preserve existing counters if resume reuses the same span.
   * Runner callbacks run synchronously, independently of async span handlers.
   * Manual spans and runs with disabled tracing never trigger these callbacks.
   */
  onAgentRunStart?(agent: AgentRunRef): void;

  /**
   * Called after local function, computer, shell or apply-patch start hooks
   * return. Validation or a guardrail may still prevent function execution.
   */
  onLocalToolStart?(agent: AgentRunRef): void;

  /** Called once before the first model attempt, regardless of retries. */
  onModelCallStart?(agent: AgentRunRef): void;

  /**
   * Receive a private copy of the SDK counters recorded for this logical call,
   * including retries and reported failures. Calls without recorded usage
   * have no end notification. Provider metadata and endpoints are omitted.
   */
  onModelCallEnd?(agent: AgentRunRef, usage: Usage): void;

  /**
   * Receive the call ID for a runner function tool after span start. The
   * runner awaits this hook before processing the call, so return promptly.
   * A guardrail or approval can prevent execution. Match by span since a
   * resumed call can have another span with the same ID. Hook failures
   * do not fail the run.
   *
   * Opting in exposes untrusted, potentially sensitive IDs even when
   * traceIncludeSensitiveData is false. This hook adds nothing to the span
   * or its export. Disabled tracing and manual spans never trigger it.
   */
  onFunctionToolCallId?(
    span: TSpan<FunctionSpanData>,
    callId: string,
  ): void | Promise<void>;

  /**
   * Called when a span is ended
   */
  onSpanEnd(span: Span): Promise<void>;

  /**
   * Called when the trace processor is shutting down
   */
  shutdown(timeout?: number): Promise<void>;

  /**
   * Called when a trace is being flushed
   */
  forceFlush(): Promise<void>;
}

/**
 * Exports traces and spans. For example, could log them or send them to a backend.
 */
export interface TracingExporter {
  /**
   * Export the given traces and spans
   * @param items - The traces and spans to export
   */
  export(items: (Trace | Span)[], signal?: AbortSignal): Promise<void>;
}

/**
 * Prints the traces and spans to the console
 */
export class ConsoleSpanExporter implements TracingExporter {
  async export(items: (Trace | Span)[]): Promise<void> {
    if (tracing.disabled) {
      logger.debug('Tracing is disabled. Skipping export');
      return;
    }

    let skipped = 0;
    for (const item of items) {
      if (logger.dontLogModelData || logger.dontLogToolData) {
        console.log(
          item.type === 'trace'
            ? '[Exporter] Export trace. Trace data is redacted.'
            : '[Exporter] Export span. Span data is redacted.',
        );
        continue;
      }
      if (item.type === 'trace') {
        console.log(
          `[Exporter] Export trace traceId=${item.traceId} name=${item.name}${item.groupId ? ` groupId=${item.groupId}` : ''}`,
        );
      } else {
        let serialized: string;
        try {
          serialized = JSON.stringify(item);
        } catch {
          skipped++;
          continue;
        }
        console.log(`[Exporter] Export span: ${serialized}`);
      }
    }

    if (skipped > 0) {
      logger.warn(
        `[non-fatal] Tracing: skipped ${skipped} of ${items.length} items during serialization.`,
      );
    }
  }
}

export type BatchTraceProcessorOptions = {
  /**
   * The maximum number of spans to store in the queue. After this, we will start dropping spans.
   */
  maxQueueSize?: number;
  /**
   * The maximum number of spans to export in a single batch.
   */
  maxBatchSize?: number;
  /**
   * The delay between checks for new spans to export in milliseconds.
   */
  scheduleDelay?: number;
  /**
   * The ratio of the queue size at which we will trigger an export.
   */
  exportTriggerRatio?: number;
};

export class BatchTraceProcessor implements TracingProcessor {
  readonly #maxQueueSize: number;
  readonly #maxBatchSize: number;
  readonly #scheduleDelay: number;
  readonly #exportTriggerSize: number;
  readonly #exporter: TracingExporter;

  #buffer: Array<Trace | Span> = [];
  #timer: Timer;
  #timeout: Timeout | null = null;
  #exportInProgress = false;
  #timeoutAbortController: AbortController | null = null;
  #activeExportAbortControllers = new Set<AbortController>();
  #activeExportPromises = new Set<Promise<void>>();

  constructor(
    exporter: TracingExporter,
    {
      maxQueueSize = 1000,
      maxBatchSize = 100,
      scheduleDelay = 5000, // 5 seconds
      exportTriggerRatio = 0.8,
    }: BatchTraceProcessorOptions = {},
  ) {
    this.#maxQueueSize = maxQueueSize;
    this.#maxBatchSize = maxBatchSize >= 1 ? Math.floor(maxBatchSize) : 1;
    this.#scheduleDelay = scheduleDelay;
    this.#exportTriggerSize = maxQueueSize * exportTriggerRatio;
    this.#exporter = exporter;
    this.#timer = _timer;
    if (isTracingLoopRunningByDefault()) {
      this.start();
    } else {
      logger.debug(
        'Automatic trace export loop is not supported in this environment. You need to manually call `getGlobalTraceProvider().forceFlush()` to export traces.',
      );
    }
  }

  start(): void {
    this.#timeoutAbortController = new AbortController();
    this.#runExportLoop();
  }

  async #safeAddItem(item: Trace | Span): Promise<void> {
    if (this.#buffer.length + 1 > this.#maxQueueSize) {
      logger.error('Dropping trace because buffer is full');
      return;
    }

    // add the item to the buffer
    this.#buffer.push(item);

    if (this.#buffer.length > this.#exportTriggerSize) {
      // start exporting immediately
      await this.#exportBatches();
    }
  }

  #runExportLoop(): void {
    this.#timeout = this.#timer.setTimeout(async () => {
      // scheduled export
      await this.#exportBatches();
      this.#runExportLoop();
    }, this.#scheduleDelay);

    // We set this so that Node no longer considers this part of the event loop and keeps the
    // process alive until the timer is done.
    if (typeof this.#timeout.unref === 'function') {
      this.#timeout.unref();
    }
  }

  async #exportBatches(
    force: boolean = false,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.#buffer.length === 0) {
      return;
    }

    logger.debug(
      `Exporting batches. Force: ${force}. Buffer size: ${this.#buffer.length}`,
    );

    // Detach a single snapshot so later arrivals stay queued. Track all of
    // its batches together for concurrent flushes and shutdown.
    const items = this.#buffer.splice(
      0,
      force ? this.#buffer.length : this.#maxBatchSize,
    );
    this.#exportInProgress = true;
    const activeExportAbortController = new AbortController();
    this.#activeExportAbortControllers.add(activeExportAbortController);
    const combinedSignal = combineAbortSignals(
      signal,
      activeExportAbortController.signal,
    );
    const exportPromise = (async () => {
      try {
        for (let i = 0; i < items.length; i += this.#maxBatchSize) {
          if (combinedSignal.signal?.aborted) break;
          const batch = items.slice(i, i + this.#maxBatchSize);
          try {
            await this.#exporter.export(batch, combinedSignal.signal);
          } catch (error) {
            logModelAndToolActionError(
              logger,
              'Tracing exporter failed to export batch',
              error,
            );
          }
        }
      } finally {
        combinedSignal.cleanup();
        this.#activeExportAbortControllers.delete(activeExportAbortController);
        this.#exportInProgress = this.#activeExportAbortControllers.size > 0;
      }
    })();
    this.#activeExportPromises.add(exportPromise);
    try {
      await exportPromise;
    } finally {
      this.#activeExportPromises.delete(exportPromise);
    }
  }

  #abortActiveExports(): void {
    for (const controller of this.#activeExportAbortControllers) {
      controller.abort();
    }
  }

  async #waitForShutdownProgress(signal?: AbortSignal): Promise<void> {
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }

      const state: { timeout?: Timeout } = {};
      const cleanup = () => {
        if (state.timeout) {
          this.#timer.clearTimeout(state.timeout);
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => done();

      state.timeout = this.#timer.setTimeout(done, 500);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async onTraceStart(trace: Trace): Promise<void> {
    await this.#safeAddItem(trace);
  }

  async onTraceEnd(_trace: Trace): Promise<void> {
    // We don't send traces on end because we already send them on start
  }

  async onSpanStart(_span: Span): Promise<void> {
    // We don't send spans on start because we send them at the end
  }

  async onSpanEnd(span: Span): Promise<void> {
    await this.#safeAddItem(span);
  }

  async shutdown(timeout?: number): Promise<void> {
    let shutdownTimeout: Timeout | undefined;
    const shutdownAbortController = timeout
      ? (this.#timeoutAbortController ?? new AbortController())
      : undefined;

    if (timeout) {
      this.#timeoutAbortController = shutdownAbortController ?? null;
      shutdownTimeout = this.#timer.setTimeout(() => {
        // Force shutdown the HTTP request.
        shutdownAbortController?.abort();
        this.#abortActiveExports();
      }, timeout);

      if (typeof shutdownTimeout.unref === 'function') {
        shutdownTimeout.unref();
      }
    }

    try {
      logger.debug('Shutting down gracefully');
      while (this.#buffer.length > 0 || this.#exportInProgress) {
        logger.debug(
          `Waiting for buffer to empty. Items left: ${this.#buffer.length}`,
        );
        if (!this.#exportInProgress && this.#buffer.length > 0) {
          // No current export in progress. Forcing all items to be exported.
          await this.#exportBatches(true, shutdownAbortController?.signal);
        }
        if (shutdownAbortController?.signal.aborted) {
          logger.debug('Timeout reached, force flushing');
          break;
        }
        // Using setTimeout to add to the event loop and keep this alive until done.
        await this.#waitForShutdownProgress(shutdownAbortController?.signal);
      }
      logger.debug('Buffer empty. Exiting');
    } finally {
      if (shutdownTimeout) {
        this.#timer.clearTimeout(shutdownTimeout);
      }
      if (this.#timer && this.#timeout) {
        // Making sure there are no more requests.
        this.#timer.clearTimeout(this.#timeout);
      }
    }
  }

  async forceFlush(): Promise<void> {
    const inFlightExports = [...this.#activeExportPromises];
    if (this.#buffer.length > 0) {
      await this.#exportBatches(true);
    }
    if (inFlightExports.length > 0) {
      await Promise.all(inFlightExports);
    }
  }
}

export class MultiTracingProcessor implements TracingProcessor {
  #processors: TracingProcessor[] = [];

  start(): void {
    for (const processor of this.#processors) {
      if (processor.start) {
        processor.start();
      }
    }
  }

  addTraceProcessor(processor: TracingProcessor): void {
    this.#processors.push(processor);
  }

  /** Return a frozen snapshot of the registrations in order. */
  getProcessors(): readonly TracingProcessor[] {
    return Object.freeze(this.#processors.slice());
  }

  /** Remove all registrations of this instance without flushing or shutting it down. */
  removeProcessor(processor: TracingProcessor): void {
    const remaining = this.#processors.filter((item) => item !== processor);
    // Preserve pending tool call ID notifications when nothing changed.
    if (remaining.length !== this.#processors.length) {
      this.#processors = remaining;
    }
  }

  setProcessors(processors: TracingProcessor[]): void {
    logger.debug('Shutting down old processors');
    for (const processor of this.#processors) {
      if (!processors.includes(processor)) {
        void Promise.resolve(processor.shutdown()).catch(() =>
          logger.warn('Failed to shut down a replaced trace processor.'),
        );
      }
    }
    // A replacement has a new identity even if the caller reuses the array.
    this.#processors = processors.slice();
  }

  /** @internal Stop dispatch if a callback replaces or removes processors. */
  _notifyAgentActivity(
    notify: (processor: TracingProcessor) => void | Promise<void>,
    isActive: () => boolean,
  ): void {
    const failed = () => {
      try {
        logger.error('Tracing processor failed during agent activity');
      } catch {
        // Diagnostics must not interrupt the runner or other processors.
      }
    };
    const processors = this.#processors;
    const active = () => processors === this.#processors && isActive();
    for (const processor of processors.slice()) {
      if (!active()) return;
      try {
        const pending = notify(processor);
        if (pending) void Promise.resolve(pending).catch(failed);
        // A processor group can come from another copy of the package.
        if (
          '_notifyAgentActivity' in processor &&
          typeof processor._notifyAgentActivity === 'function'
        ) {
          processor._notifyAgentActivity(notify, active);
        }
      } catch {
        failed();
      }
    }
  }

  /** @internal Capture the recipients before any start handler can replace them. */
  _captureFunctionToolCallId(span: Span) {
    const processors = this.#processors;
    const recipients = processors.flatMap((processor) => {
      try {
        const callback = processor.onFunctionToolCallId;
        return callback ? [callback.bind(processor)] : [];
      } catch {
        logger.error(
          'Tracing processor failed to provide onFunctionToolCallId',
        );
        return [];
      }
    });
    if (!recipients.length) return;

    return async (callId: string) => {
      for (const notify of recipients) {
        if (processors !== this.#processors) return;
        try {
          await notify(span, callId);
        } catch {
          // The exception itself may contain the call ID.
          logger.error('Tracing processor failed during onFunctionToolCallId');
        }
      }
    };
  }

  async onTraceStart(trace: Trace): Promise<void> {
    for (const processor of this.#processors) {
      await processor.onTraceStart(trace);
    }
  }

  async onTraceEnd(trace: Trace): Promise<void> {
    for (const processor of this.#processors) {
      await processor.onTraceEnd(trace);
    }
  }

  async onSpanStart(span: Span): Promise<void> {
    for (const processor of this.#processors) {
      await processor.onSpanStart(span);
    }
  }

  async onSpanEnd(span: Span): Promise<void> {
    for (const processor of this.#processors) {
      await processor.onSpanEnd(span);
    }
  }

  /**
   * Dispatches a completed trace lifecycle to every registered processor without
   * calling Trace.start() or Trace.end().
   */
  async dispatchTrace(trace: Trace): Promise<void> {
    if (trace.traceId === NOOP_TRACE_OR_SPAN_ID) {
      return;
    }

    await this.onTraceStart(trace);
    await this.onTraceEnd(trace);
  }

  /**
   * Dispatches a completed span lifecycle to every registered processor without
   * calling Span.start() or Span.end().
   */
  async dispatchSpan(span: Span): Promise<void> {
    if (isNoopSpan(span)) {
      return;
    }

    await this.onSpanStart(span);
    await this.onSpanEnd(span);
  }

  /**
   * Dispatches a span start event to every registered processor without calling
   * Span.start().
   */
  async dispatchSpanStart(span: Span): Promise<void> {
    if (isNoopSpan(span)) {
      return;
    }

    await this.onSpanStart(span);
  }

  /**
   * Dispatches a span end event to every registered processor without calling
   * Span.end().
   */
  async dispatchSpanEnd(span: Span): Promise<void> {
    if (isNoopSpan(span)) {
      return;
    }

    await this.onSpanEnd(span);
  }

  async shutdown(timeout?: number): Promise<void> {
    for (const processor of this.#processors) {
      await processor.shutdown(timeout);
    }
  }

  async forceFlush(): Promise<void> {
    for (const processor of this.#processors) {
      await processor.forceFlush();
    }
  }
}

let _defaultExporter: ConsoleSpanExporter | null = null;
let _defaultProcessor: BatchTraceProcessor | null = null;

export function defaultExporter(): TracingExporter {
  if (!_defaultExporter) {
    _defaultExporter = new ConsoleSpanExporter();
  }

  return _defaultExporter;
}

export function defaultProcessor(): TracingProcessor {
  if (!_defaultProcessor) {
    _defaultProcessor = new BatchTraceProcessor(defaultExporter());
  }
  return _defaultProcessor;
}
