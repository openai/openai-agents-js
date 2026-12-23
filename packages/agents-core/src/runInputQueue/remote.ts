import { randomUUID } from '@openai/agents-core/_shims';
import { UserError } from '../errors';
import {
  type RunInputMessage,
  type RunInputRecovery,
  checkCapacity,
  validId,
  encode,
  decode,
  digest,
} from './messages';
import { read, update, stale, idle } from './storage';

function waitForInput(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Bind each instance to one authorized run key in a trusted durable store.
 * Producers can run anywhere. Exactly one worker owns a run until it releases
 * ownership or an operator stops the worker and explicitly reconciles effects.
 */
export abstract class RemoteRunInputQueue {
  readonly pollIntervalMs: number;
  #interrupted: RunInputMessage[] = [];
  constructor({ pollIntervalMs = 250 }: { pollIntervalMs?: number } = {}) {
    if (
      !Number.isFinite(pollIntervalMs) ||
      pollIntervalMs <= 0 ||
      pollIntervalMs > 2147483647
    )
      throw new UserError('Invalid remote input polling interval.');
    this.pollIntervalMs = pollIntervalMs;
  }
  /** Read named fields in one consistent snapshot, omitting absent fields. */
  abstract readFields(
    names: readonly string[],
  ): Promise<ReadonlyMap<string, Uint8Array>>;
  /** Atomically compare the exact head bytes and apply the delta. Null deletes a field. Return false only on conflict. */
  abstract commit(
    expectedHead: Uint8Array | undefined,
    changes: ReadonlyMap<string, Uint8Array | null>,
    options: { notify: boolean },
  ): Promise<boolean>;
  /** Wakeups are hints. Stop and release resources when the signal aborts. */
  async *watchChanges(signal: AbortSignal): AsyncGenerator<void> {
    while (!signal.aborted) {
      await waitForInput(this.pollIntervalMs, signal);
      if (!signal.aborted) yield;
    }
  }

  /** Reuse the same ID when retrying a submission after losing its reply. */
  addInput(text: string, options?: { messageId?: string }) {
    return this.#enqueue('input', text, options?.messageId);
  }
  /** Persist a correction. Interrupt only the eligible request observed at submission. */
  steer(text: string, options?: { messageId?: string }) {
    return this.#enqueue('steer', text, options?.messageId);
  }
  async #enqueue(
    kind: RunInputMessage['kind'],
    text: string,
    id: string = randomUUID(),
  ) {
    checkCapacity(0, 0, text);
    if (typeof id !== 'string' || !validId(id))
      throw new UserError('Message IDs must contain 1 to 128 UTF-8 bytes.');
    const body = encode(text);
    if (decode(body) !== text) throw new UserError('Invalid UTF-8 input.');
    const hash = await digest(kind, text);
    let target: string | null | undefined;
    return update(
      this,
      ({ head, entries, receipt }, changes) => {
        if (target === undefined)
          target = kind === 'steer' ? head.request : null;
        const prior = receipt ?? entries.find((e) => e.id === id)?.digest;
        if (prior) {
          if (prior !== hash)
            throw new UserError('Message ID already used for different input.');
          return id;
        }
        checkCapacity(
          entries.length,
          entries.reduce((n, e) => n + e.size, 0),
          text,
        );
        entries.push({
          id,
          sequence: ++head.sequence,
          kind,
          size: body.length,
          digest: hash,
          applying: false,
        });
        if (target && target === head.request)
          head.steer_sequence = head.sequence;
        changes.set('text:' + id, body);
        return id;
      },
      { id },
    );
  }
  async getPendingInput() {
    const s = await read(this, { bodies: true });
    return s.messages.filter((_, i) => !s.entries[i].applying);
  }
  get interruptedTransfer() {
    return this.#interrupted.slice();
  }
  /** Destructive idle drain. Prefer confirmTransfer after a durable handoff. */
  async takePendingInput() {
    let attempted: RunInputMessage[] = [];
    try {
      return await update(
        this,
        (s) => {
          idle(s);
          attempted = s.messages;
          if (attempted.length) s.head.last_drain = randomUUID();
          s.entries = [];
          return attempted;
        },
        { bodies: true },
      );
    } catch (error) {
      if (attempted.length) this.#interrupted = attempted;
      throw error;
    }
  }
  /** Exclude other consumers and save the paused state and exact ordered IDs first. */
  async confirmTransfer(messageIds: readonly string[]) {
    // A single string can spell a different prefix of one-character IDs.
    if (!Array.isArray(messageIds))
      throw new UserError('Pass messageIds as an array, even for a single ID.');
    const ids = [...messageIds];
    await update(this, (s) => {
      idle(s);
      if (ids.some((id, i) => s.entries[i]?.id !== id)) throw stale();
      s.entries = s.entries.slice(ids.length);
    });
  }
  async inspectRecovery(): Promise<RunInputRecovery> {
    const { head, entries, messages } = await read(this, { bodies: true });
    return {
      generation: head.generation,
      revision: head.revision,
      active: !!head.owner,
      pending: messages.filter((_, i) => !entries[i].applying),
      applying: messages.filter((_, i) => entries[i].applying),
      interrupted: this.interruptedTransfer,
    };
  }
  /** Stop the old worker first. Reconcile each applying ID against independent evidence. */
  async recover({
    generation,
    revision,
    dispositions,
  }: {
    generation: number;
    revision: string;
    dispositions: ReadonlyMap<string, 'retry' | 'settle'>;
  }) {
    const decisions = new Map(dispositions);
    await update(this, (s) => {
      if (s.head.generation !== generation || s.head.revision !== revision)
        throw stale();
      if (s.entries.filter((e) => e.applying).length !== decisions.size)
        throw new UserError('Resolve every applying input.');
      s.entries = s.entries.filter((e) => {
        if (!e.applying) return true;
        const action = decisions.get(e.id);
        if (action !== 'retry' && action !== 'settle')
          throw new UserError('Resolve every applying input.');
        e.applying = false;
        return action === 'retry';
      });
      s.head.owner = s.head.request = null;
      s.head.generation++;
    });
  }
}
