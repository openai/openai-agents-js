import { APIUserAbortError } from 'openai/core/error';
import { UserError } from '../errors';
import type { Model, ModelRequest } from '../model';
import { combineAbortSignals, isAbortError } from '../utils/abortSignals';
import {
  cooperativeSignal,
  bindCooperativeRun,
} from '../runner/cooperativeCancellation';
import type { RemoteConsumer } from './remoteConsumer';

function safe(model: Model, request: ModelRequest) {
  const raw = request.modelSettings.providerData;
  // Only abandon requests whose inputs can be replayed without remote effects.
  return (
    model.getLiveInputMode?.() === 'steer' &&
    !request.conversationId &&
    !request.prompt &&
    !request.previousResponseId &&
    !request.tools.some(
      (t) =>
        t.type === 'hosted_tool' ||
        (t.type === 'shell' && t.environment && t.environment.type !== 'local'),
    ) &&
    !(
      Array.isArray(request.input) &&
      request.input.some(
        (i) =>
          i.type === 'hosted_tool_call' ||
          String(i.providerData?.type).startsWith('mcp_'),
      )
    ) &&
    !(
      raw &&
      [
        'extraBody',
        'extra_body',
        'background',
        'conversation',
        'input',
        'messages',
        'previous_response_id',
        'prompt',
        'store',
        'tools',
        'web_search_options',
      ].some((k) => k in raw)
    )
  );
}

/** One request only. Never abort the run signal or retarget a late wakeup. */
export class Steering {
  readonly #controller = new AbortController();
  readonly #stop = new AbortController();
  #watcher?: Promise<void>;
  #failed = false;
  #cleanup?: () => void;
  #parent?: AbortSignal;
  #enabled = false;
  constructor(readonly remote?: RemoteConsumer) {}
  // Once a transport fails, let its retry decision settle. A correction
  // can interrupt a permitted retry, but cannot turn a failure into one.
  #retryDecision?: 'pending' | 'steered';
  decidingRetry() {
    this.#retryDecision ??= 'pending';
  }
  retryAllowed() {
    const deferred = this.#retryDecision === 'steered';
    this.#retryDecision = undefined;
    if (deferred) this.interrupt();
  }
  interrupt() {
    if (this.#stop.signal.aborted) return;
    if (this.#retryDecision) this.#retryDecision = 'steered';
    else this.#controller.abort();
  }
  get interrupted() {
    return (
      this.#enabled &&
      this.#controller.signal.aborted &&
      !this.#parent?.aborted &&
      !this.#failed
    );
  }
  // A parallel Session write may also reject with an AbortError. Only the
  // transport can identify a provider-specific wrapper for our child signal.
  #transportAbort?: unknown;
  recordModelFailure(error: unknown) {
    if (
      this.#controller.signal.aborted &&
      (isAbortError(error) || error instanceof APIUserAbortError)
    )
      this.#transportAbort = error;
  }
  #abortedRequest(error: unknown) {
    return (
      this.#controller.signal.aborted &&
      (error === this.#controller.signal.reason ||
        (this.#transportAbort !== undefined && error === this.#transportAbort))
    );
  }
  wasInterrupted(error: unknown) {
    return this.interrupted && this.#abortedRequest(error);
  }
  async connect(model: Model, request: ModelRequest) {
    this.#parent = request.signal;
    if (this.remote && (await this.remote.steered())) this.interrupt();
    if (!safe(model, request)) return;
    this.#enabled = true;
    const { signal, cleanup } = combineAbortSignals(
      this.#parent,
      this.#controller.signal,
    );
    const detach =
      signal && cooperativeSignal(this.#parent)
        ? bindCooperativeRun(signal, signal)
        : undefined;
    this.#cleanup = () => {
      cleanup();
      detach?.();
    };
    request.signal = signal;
    if (this.remote && !this.#controller.signal.aborted)
      this.#watcher = this.#watch(this.remote);
  }
  async #watch(remote: RemoteConsumer) {
    const signal = this.#stop.signal;
    try {
      for await (const wake of remote.queue.watchChanges(signal)) {
        void wake;
        if (signal.aborted) return;
        if (await remote.steered()) {
          this.interrupt();
          return;
        }
      }
      if (signal.aborted) return;
    } catch (error) {
      if (signal.aborted && (error === signal.reason || isAbortError(error)))
        return;
      // Do not propagate a backend error containing credentials or queue text.
    }
    this.#failed = true;
    this.interrupt();
  }
  retire() {
    this.#stop.abort();
    this.#cleanup?.();
    this.#cleanup = undefined;
  }
  async close(primary?: { error: unknown }) {
    // A failed watcher aborts the request itself. Only replace that abort,
    // never the original model failure with a later shutdown exception.
    const watcherAbort =
      primary && this.#failed && this.#abortedRequest(primary.error);
    this.retire();
    await this.#watcher;
    if (this.#failed && (!primary || watcherAbort))
      throw new UserError('Remote input watcher failed.');
  }
}
