import { UserError } from '../errors';
import type { RemoteRunInputQueue } from './remote';
import type { LiveInput } from './admission';
import { checkCapacity } from './messages';

export type InputQueue = RunInputQueue | RemoteRunInputQueue;
export const queues = new WeakMap<
  InputQueue,
  {
    messages: string[];
    active?: LiveInput;
  }
>();

/**
 * Collect text for the next model turn. Only steer can interrupt a safe request.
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
    const { messages, active } = queues.get(this)!;
    const pending = [...messages, ...(active?.outstanding.values() ?? [])];
    const encoder = new TextEncoder();
    checkCapacity(
      pending.length,
      pending.reduce((sum, item) => sum + encoder.encode(item).length, 0),
      text,
    );
    messages.push(text);
  }

  /** Queue a correction and interrupt the current request when replay is safe. */
  steer(text: string) {
    this.addInput(text);
    queues.get(this)!.active?.steering?.interrupt();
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
