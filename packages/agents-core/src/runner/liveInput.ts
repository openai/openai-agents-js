import { sessionReconciliationKey } from './sessionItems';
import type { SingleStepResult } from './steps';
import { UserError } from '../errors';
import { RunInputItem, type RunItem } from '../items';
import type { RunConfig } from '../run';
import type { RunState } from '../runState';
import type { Model } from '../model';
import type { AgentInputItem } from '../types';
import type { InputGuardrailDefinition } from '../guardrail';
import {
  buildInputGuardrailDefinitions,
  runInputGuardrails,
} from './guardrails';
import {
  formatGuardrailText,
  getPreparedPendingInputItem,
} from './turnPreparation';
import { getAgentInputItemKey, toAgentInputList } from './items';

const queues = new WeakMap<
  RunInputQueue,
  {
    messages: string[];
    active?: LiveInput;
  }
>();

/**
 * Collect text for the next model turn without interrupting a request or tool.
 * Pass one queue per active run. A fresh run always sends its original input
 * first. Approvals, explicit stops and turn limits leave unread messages here.
 * Pass the queue again on resume. RunState does not serialize the queue.
 *
 * Input guardrails check each queued text in order using inputGuardrailInputFormat.
 * The entire batch stays queued if any check rejects it.
 * Each accepted answer can trigger output guardrails and agent_end. Wait for
 * the run or stream to complete before publishing finalOutput.
 */
export class RunInputQueue {
  constructor() {
    queues.set(this, { messages: [] });
  }

  /** Queue up to 64 messages and 64 KiB of UTF-8 text including outstanding deliveries. */
  addInput(text: string): void {
    if (typeof text !== 'string')
      throw new TypeError('Live input must be a string.');
    const { messages, active } = queues.get(this)!;
    const pending = [...messages, ...(active?.outstanding.values() ?? [])];
    const encoder = new TextEncoder();
    if (
      pending.length >= 64 ||
      text.length > 65536 ||
      [...pending, text].reduce(
        (size, value) => size + encoder.encode(value).length,
        0,
      ) > 65536
    ) {
      throw new UserError(
        'Live input is limited to 64 messages and 64 KiB of UTF-8 text.',
      );
    }
    messages.push(text);
  }

  /** A snapshot of messages the runner has yet to take. */
  get pendingInput(): string[] {
    return [...queues.get(this)!.messages];
  }

  /** Drain unread messages after the run stops, for example to replace rejected input. */
  takePendingInput(): string[] {
    const data = queues.get(this)!;
    if (data.active)
      throw new UserError('Cannot take pending input during an active run.');
    return data.messages.splice(0);
  }
}

export function claimInputQueue(queue: RunInputQueue): LiveInput {
  const data = queues.get(queue);
  if (!data) throw new TypeError('inputQueue must be a RunInputQueue.');
  if (data.active)
    throw new UserError('A RunInputQueue can belong to only one active run.');
  return (data.active = new LiveInput(queue));
}

export function activeInput(queue?: RunInputQueue) {
  return queue && queues.get(queue)?.active;
}

/** Run-local receipts are never serialized or inherited by agent tools. */
export class LiveInput {
  owner?: RunState<any, any>;
  readonly outstanding = new Map<string, string>();
  readonly saved = new Set<string>();

  constructor(readonly queue: RunInputQueue) {}

  release(recover = false) {
    const data = queues.get(this.queue)!;
    if (data.active !== this) return;
    if (recover) {
      const unsaved = [...this.outstanding].filter(
        ([id]) => !this.saved.has(id),
      );
      data.messages.unshift(...unsaved.map(([, text]) => text));
    }
    data.active = undefined;
  }

  acknowledge(items: RunInputItem[], saved = false) {
    for (const { inputId } of items) {
      if (saved) {
        if (this.outstanding.has(inputId)) this.saved.add(inputId);
      } else {
        this.outstanding.delete(inputId);
        this.saved.delete(inputId);
      }
    }
  }

  deferred = false;

  snapshot(state: RunState<any, any>) {
    if (!state._currentTurn) return;
    const messages = this.queue.pendingInput;
    if (messages.length || state._pendingInput.length) return messages;
  }

  // Handoff filters can remove persisted tools while retaining a user item.
  // A numeric offset from the old history no longer describes that prefix.
  rebaseHandoff(state: RunState<any, any>, step: SingleStepResult) {
    if (!state._currentTurnPersistedItemCount) return;
    const original = state._generatedItems;
    const retained = step.preStepItems;
    if (
      original.length === retained.length &&
      original.every((item, i) => item === retained[i])
    )
      return;

    // Reserve surviving originals on both sides of the persistence boundary
    // before matching any rebuilt items. Equal answers can be distinct turns.
    const saved = new Set(
      original.slice(0, state._currentTurnPersistedItemCount),
    );
    const originals = new Set(original);
    const retainedObjects = new Set(retained);
    const key = (item: RunItem) => {
      if (item instanceof RunInputItem) return 'input:' + item.inputId;
      if (item.type === 'message_output_item' && item.rawItem.id) {
        return 'answer:' + item.rawItem.id;
      }
      return item.type + ':' + sessionReconciliationKey(item.rawItem);
    };
    const available = new Map<string, RunItem[]>();
    for (const item of original) {
      const identity = key(item);
      const occurrences = available.get(identity) ?? [];
      if (!retainedObjects.has(item)) occurrences.push(item);
      available.set(identity, occurrences);
    }

    let count = 0;
    for (const [index, item] of retained.entries()) {
      let source: RunItem | undefined;
      if (originals.has(item)) {
        if (retainedObjects.delete(item)) source = item;
      } else {
        const matches = available.get(key(item));
        if (!matches) continue;
        // Equal copies are interchangeable only on the same side of the
        // persistence boundary. Mixed candidates still require identity.
        const firstSaved = saved.has(matches[0]);
        const match = matches.every(
          (candidate) => saved.has(candidate) === firstSaved,
        )
          ? 0
          : matches.findIndex(
              (candidate) => candidate.rawItem === item.rawItem,
            );
        if (match >= 0) [source] = matches.splice(match, 1);
      }
      if (!source || (saved.has(source) && count !== index)) {
        throw new UserError(
          'The handoff filter must keep saved Session input in an unambiguous prefix before new items.',
        );
      }
      if (saved.has(source)) count++;
    }
    state._currentTurnPersistedItemCount = count;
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
      const checks = buildInputGuardrailDefinitions(state, guardrails);
      if (checks.length) {
        const check = (input: string | AgentInputItem[]) =>
          runInputGuardrails(state, checks, { input, onErrorObserved });
        if (staged.length) await check(structuredClone(staged));
        for (const text of batch.messages) {
          if (signal?.aborted) return false;
          await check(formatGuardrailText(text, format));
        }
      }
      if (signal?.aborted) return false;
      if (model.getLiveInputMode?.() !== 'defer') {
        const input = batch.messages.flatMap(toAgentInputList);
        const entries = input.map((item) =>
          getPreparedPendingInputItem(state, item, 0),
        );
        this.owner = state;
        for (const [index, entry] of entries.entries()) {
          this.outstanding.set(entry.inputId, batch.messages[index]);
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
