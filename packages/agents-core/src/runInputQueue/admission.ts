import { UserError } from '../errors';
import { RunInputItem } from '../items';
import type { RunConfig } from '../run';
import type { RunState } from '../runState';
import type { Model } from '../model';
import type { AgentInputItem } from '../types';
import type { InputGuardrailDefinition } from '../guardrail';
import {
  buildInputGuardrailDefinitions,
  runInputGuardrails,
} from '../runner/guardrails';
import {
  formatGuardrailInput,
  getPreparedPendingInputItem,
} from '../runner/turnPreparation';
import { getAgentInputItemKey, toAgentInputList } from '../runner/items';

import { type InputQueue, type RunInputQueue, queues } from './inMemory';
import { RemoteRunInputQueue } from './remote';
import { RemoteConsumer } from './remoteConsumer';
import { Steering } from './steering';

export function claimInputQueue(queue: InputQueue): LiveInput {
  if (queue instanceof RemoteRunInputQueue && !queues.has(queue))
    queues.set(queue, { messages: [] });
  const data = queues.get(queue);
  if (!data) throw new TypeError('inputQueue must be a RunInputQueue.');
  if (data.active)
    throw new UserError('A RunInputQueue can belong to only one active run.');
  return (data.active = new LiveInput(queue));
}

export function activeInput(queue?: InputQueue) {
  return queue && queues.get(queue)?.active;
}

/** Run-local receipts are never serialized or inherited by agent tools. */
export class LiveInput {
  owner?: RunState<any, any>;
  readonly outstanding = new Map<string, string>();
  readonly saved = new Set<string>();

  readonly remote?: RemoteConsumer;
  steering?: Steering;
  uncertain = false;
  constructor(readonly queue: InputQueue) {
    if (queue instanceof RemoteRunInputQueue)
      this.remote = new RemoteConsumer(queue);
  }

  async acquire() {
    try {
      await this.remote!.acquire();
    } catch (err) {
      queues.get(this.queue)!.active = undefined;
      throw err;
    }
  }

  async hasPending() {
    return this.queue instanceof RemoteRunInputQueue
      ? (await this.queue.getPendingInput()).length > 0
      : this.queue.pendingInput.length > 0;
  }
  async finish(recover = false) {
    if (queues.get(this.queue)?.active !== this) return;
    try {
      if (this.remote && !this.uncertain) {
        for (const key of this.saved) {
          const id = this.remote.ids.get(key);
          if (id) this.remote.accepted.add(id);
        }
        await this.remote.flush(true, !recover);
      }
    } finally {
      this.release(recover);
    }
  }
  markUncertain(items: RunInputItem[]) {
    if (this.remote) this.uncertain = true;
    else this.acknowledge(items, true);
  }

  release(recover = false) {
    const data = queues.get(this.queue)!;
    if (data.active !== this) return;
    if (recover && !this.remote) {
      const unsaved = [...this.outstanding].filter(
        ([id]) => !this.saved.has(id),
      );
      data.messages.unshift(...unsaved.map(([, text]) => text));
    }
    data.active = undefined;
  }

  acknowledge(items: RunInputItem[], saved = false) {
    if (saved) {
      for (const { inputId } of items) {
        if (this.outstanding.has(inputId)) this.saved.add(inputId);
      }
      return;
    }
    // Only selected occurrences or independent durable writes count. A
    // steered request may be re-prepared with a different input filter.
    for (const inputId of [
      ...this.saved,
      ...items.map((item) => item.inputId),
    ]) {
      const id = this.remote?.ids.get(inputId);
      if (id) this.remote!.accepted.add(id);
      this.outstanding.delete(inputId);
    }
    this.saved.clear();
  }

  // Re-preparing the same activation must not rerun start hooks. Keep
  // _noActiveAgentRun intact for the destination's guarded handoff check.
  #startedAt?: number;
  start(state: RunState<any, any>) {
    if (this.#startedAt === state._modelResponses.length) return false;
    this.#startedAt = state._modelResponses.length;
    return true;
  }
  deferred = false;

  #initial = true;
  async snapshot(state: RunState<any, any>) {
    this.steering = new Steering(this.remote);
    const initial = this.#initial && !state._currentTurn;
    this.#initial = false;
    const messages = this.remote
      ? await this.remote.prepare(initial)
      : (this.queue as RunInputQueue).pendingInput;
    if (initial) return;
    if (messages.length || state._pendingInput.length) return messages;
  }

  async check(
    state: RunState<any, any>,
    model: Model,
    batch: LiveBatch,
    guardrails: InputGuardrailDefinition[],
    format: RunConfig['inputGuardrailInputFormat'],
    signal?: AbortSignal,
    onErrorObserved?: (error: unknown) => void,
  ) {
    const staged = batch.sources;
    this.deferred = false;
    if (model.getLiveInputMode?.() !== 'defer') {
      // An empty queue must preserve RunState.addInput's parallel checks.
      // A withheld live occurrence still needs blocking admission.
      const checks =
        batch.messages.length || this.outstanding.size
          ? buildInputGuardrailDefinitions(state, guardrails)
          : undefined;
      if (!checks) {
        await batch.checkStaged();
      } else if (checks.length) {
        const check = (input: string | AgentInputItem[]) =>
          runInputGuardrails(state, checks, {
            getInput: () => formatGuardrailInput(input, format),
            onErrorObserved,
          });
        // A filter can leave a live occurrence pending for the next agent.
        // Only ordinary or restored RunState input is checked as an array.
        let start = 0;
        for (const [index, item] of batch.pending.entries()) {
          const text = this.outstanding.get(item.inputId);
          if (text === undefined) continue;
          if (signal?.aborted) return false;
          if (start < index)
            await check(structuredClone(staged.slice(start, index)));
          if (signal?.aborted) return false;
          await check(text);
          start = index + 1;
        }
        if (signal?.aborted) return false;
        if (start < staged.length)
          await check(structuredClone(staged.slice(start)));
        for (const text of batch.messages) {
          if (signal?.aborted) return false;
          await check(text);
        }
      }
      if (signal?.aborted) return false;
      if (model.getLiveInputMode?.() !== 'defer') {
        if (this.remote) {
          await this.remote.reserve();
          if (signal?.aborted) return false;
          if (model.getLiveInputMode?.() === 'defer') {
            await this.remote.restore();
            this.deferred = staged.length > 0;
            return !batch.afterAnswer;
          }
        }
        const input = batch.messages.flatMap(toAgentInputList);
        const entries = input.map((item) =>
          getPreparedPendingInputItem(state, item, 0),
        );
        this.owner = state;
        for (const [index, entry] of entries.entries()) {
          this.outstanding.set(entry.inputId, batch.messages[index]);
          if (this.remote)
            this.remote.ids.set(entry.inputId, this.remote.batch[index].id);
        }
        queues.get(this.queue)!.messages.splice(0, input.length);
        state._pendingInput.splice(staged.length, 0, ...input);
        staged.push(...input);
        batch.pending.push(...entries);
        return true;
      }
    }
    if (batch.afterAnswer) return false;
    // Restored pending input does not carry queue provenance. A tool-only
    // continuation cannot consume any staged user messages, regardless of origin.
    this.deferred = batch.pending.length > 0;
    return true;
  }
}

export type LiveBatch = {
  checkStaged: () => Promise<void>;
  messages: string[];
  afterAnswer: boolean;
  sources: AgentInputItem[];
  pending: RunInputItem[];
};

// The adapter can serialize a decision by name or provider discriminator.
function isDecision(item: AgentInputItem) {
  return (
    (item.type === 'hosted_tool_call' &&
      item.name === 'mcp_approval_response') ||
    ((item.type === 'hosted_tool_call' || item.type === 'unknown') &&
      item.providerData?.type === 'mcp_approval_response')
  );
}

/** Bind filtered approvals to their issued occurrences before sending any checked input. */
export function protectInput(
  state: RunState<any, any>,
  input: AgentInputItem[],
) {
  const pending =
    state._pendingInput.length > 0 ||
    state._generatedItems.at(-1) instanceof RunInputItem;
  const issued = input.filter(isDecision);
  if (!pending && !issued.length) return;
  const decisions = new Map(
    issued.map((item) => [item, getAgentInputItemKey(item)]),
  );
  const ids = new Set<unknown>();
  for (const item of issued) {
    const id = item.providerData?.approval_request_id;
    if (ids.has(id))
      throw new UserError(
        'Pending input cannot replace an issued hosted approval.',
      );
    ids.add(id);
  }
  return (
    filtered: AgentInputItem[],
    sources: (AgentInputItem | undefined)[],
  ) => {
    for (const [index, item] of filtered.entries()) {
      if (!isDecision(item)) continue;
      const source = sources[index];
      if (!source || decisions.get(source) !== getAgentInputItemKey(item)) {
        throw new UserError(
          'Cannot match a hosted approval to its issued decision.',
        );
      }
      decisions.delete(source);
    }
  };
}
