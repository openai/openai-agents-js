import { randomUUID } from '@openai/agents-core/_shims';
import type { RemoteRunInputQueue } from './remote';
import type { RunInputMessage } from './messages';
import { idle, readHead, stale, update } from './storage';

// Private bridge between durable field transitions and the runner's occurrence tracker.
export class RemoteConsumer {
  readonly owner = randomUUID();
  request?: string;
  watermark = 0;
  batch: RunInputMessage[] = [];
  readonly ids = new Map<string, string>();
  readonly accepted = new Set<string>();
  constructor(readonly queue: RemoteRunInputQueue) {}
  async acquire() {
    await update(this.queue, (s) => {
      idle(s);
      s.head.owner = this.owner;
      s.head.generation++;
    });
  }
  async prepare(initial: boolean) {
    const request = randomUUID();
    const { batch, watermark } = await update(
      this.queue,
      (s) => {
        s.head.request = request;
        return {
          batch: s.messages.filter((_, i) => !s.entries[i].applying),
          watermark: s.head.sequence,
        };
      },
      { owner: this.owner, bodies: !initial },
    );
    this.request = request;
    this.batch = batch;
    this.watermark = watermark;
    return batch.map((m) => m.text);
  }
  async reserve() {
    const ids = this.batch.map((m) => m.id);
    if (!ids.length) return;
    await update(
      this.queue,
      ({ head, entries }) => {
        const pending = entries.filter((e) => !e.applying);
        if (
          head.request !== this.request ||
          ids.some((id, i) => pending[i]?.id !== id)
        )
          throw stale();
        for (const e of pending.slice(0, ids.length)) e.applying = true;
      },
      { owner: this.owner },
    );
  }
  async restore() {
    const ids = new Set(this.batch.map((m) => m.id));
    await update(
      this.queue,
      ({ entries }) => {
        for (const e of entries) if (ids.has(e.id)) e.applying = false;
      },
      { owner: this.owner },
    );
  }
  async steered() {
    const head = await readHead(this.queue);
    if (head.owner !== this.owner || head.request !== this.request)
      throw stale();
    return head.steer_sequence > this.watermark;
  }
  async flush(release = false, transfer = false) {
    const settled = new Set(this.accepted);
    if (transfer) for (const id of this.ids.values()) settled.add(id);
    if (!release && !settled.size) {
      await this.steered();
      return;
    }
    await update(
      this.queue,
      (s) => {
        s.entries = s.entries.filter((e) => {
          if (settled.has(e.id)) return false;
          if (release) e.applying = false;
          return true;
        });
        if (release) s.head.owner = s.head.request = null;
      },
      { owner: this.owner },
    );
    for (const [key, id] of this.ids) if (settled.has(id)) this.ids.delete(key);
    this.accepted.clear();
  }
}
