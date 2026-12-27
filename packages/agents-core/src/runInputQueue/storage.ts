import { randomUUID } from '@openai/agents-core/_shims';
import { UserError } from '../errors';
import { z } from 'zod';
import type { RemoteRunInputQueue } from './remote';
import {
  type RunInputMessage,
  decode,
  encode,
  validId,
  digest,
} from './messages';

const json = (value: unknown) => encode(JSON.stringify(value));
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const header = z
  .object({
    version: z.literal(1),
    revision: z.string().min(1),
    generation: count,
    sequence: count,
    last_drain: z.string().nullable(),
    owner: z.string().min(1).nullable(),
    request: z.string().min(1).nullable(),
    steer_sequence: count,
    settled: count,
  })
  .strict();
const indexSchema = z
  .array(
    z
      .object({
        id: z.string().refine(validId),
        sequence: count,
        kind: z.enum(['input', 'steer']),
        size: count.max(65536),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
        applying: z.boolean(),
      })
      .strict(),
  )
  .max(64);
type Head = z.infer<typeof header>;
type Entry = z.infer<typeof indexSchema>[number];
type Snapshot = {
  head: Head;
  entries: Entry[];
  messages: RunInputMessage[];
  receipt?: string;
  expected?: Uint8Array;
};
const empty = (): Head => ({
  version: 1,
  revision: 'absent',
  generation: 0,
  sequence: 0,
  last_drain: null,
  owner: null,
  request: null,
  steer_sequence: 0,
  settled: 0,
});
const invalid = () =>
  new UserError('Cannot read remote input. Check the store and record format.');
export const stale = () =>
  new UserError('Remote input ownership or snapshot changed.');
type ReadOptions = { bodies?: boolean; id?: string };

async function fields(queue: RemoteRunInputQueue, names: string[]) {
  try {
    const result = await queue.readFields(names);
    for (const value of result.values())
      if (!(value instanceof Uint8Array) || value.length > 1048576)
        throw invalid();
    return result;
  } catch {
    throw invalid();
  }
}
function parseHead(data?: Uint8Array) {
  if (!data) return empty();
  const h = header.parse(JSON.parse(decode(data)));
  if (
    (h.request && !h.owner) ||
    (h.owner && !h.generation) ||
    h.steer_sequence > h.sequence ||
    h.settled > h.sequence
  )
    throw invalid();
  return h;
}
export async function read(
  queue: RemoteRunInputQueue,
  { bodies, id }: ReadOptions = {},
): Promise<Snapshot> {
  try {
    for (let i = 0; i < 32; i++) {
      const names = ['head', 'index'];
      if (id) names.push('receipt:' + id);
      const values = await fields(queue, names);
      if (!values.size) return { head: empty(), entries: [], messages: [] };
      const expected = values.get('head');
      if (!expected || !values.has('index')) throw invalid();
      const head = parseHead(expected);
      const entries = indexSchema.parse(
        JSON.parse(decode(values.get('index')!)),
      );
      let bytes = 0,
        sequence = 0;
      const seen = new Set<string>();
      if (head.sequence - head.settled !== entries.length) throw invalid();
      for (const entry of entries) {
        bytes += entry.size;
        if (
          seen.has(entry.id) ||
          sequence >= entry.sequence ||
          entry.sequence > head.sequence ||
          bytes > 65536
        )
          throw invalid();
        sequence = entry.sequence;
        seen.add(entry.id);
      }
      const raw = id ? values.get('receipt:' + id) : undefined;
      const receipt = raw && decode(raw);
      if (raw && (!/^[a-f0-9]{64}$/.test(receipt!) || seen.has(id!)))
        throw invalid();
      const messages: RunInputMessage[] = [];
      if (bodies && entries.length) {
        const data = await fields(queue, [
          'head',
          ...entries.map((e) => 'text:' + e.id),
        ]);
        if (parseHead(data.get('head')).revision !== head.revision) continue;
        for (const e of entries) {
          const value = data.get('text:' + e.id);
          if (!value || value.length !== e.size) throw invalid();
          const text = decode(value);
          if ((await digest(e.kind, text)) !== e.digest) throw invalid();
          messages.push(
            Object.freeze({
              id: e.id,
              sequence: e.sequence,
              kind: e.kind,
              text,
            }),
          );
        }
      }
      return { head, entries, expected, messages, receipt };
    }
  } catch {
    throw invalid();
  }
  throw invalid();
}

type Changes = Map<string, Uint8Array | null>;
// Keep a bounded ring of settled IDs. Appends never load unrelated bodies.
async function receipts(
  queue: RemoteRunInputQueue,
  snapshot: Snapshot,
  removed: Entry[],
  changes: Changes,
) {
  const start = snapshot.head.settled;
  const slots = removed.map((_, i) => 'slot:' + ((start + i) % 256));
  const old =
    start + removed.length > 256
      ? await fields(queue, ['head', ...slots])
      : undefined;
  if (old) {
    if (
      !old.has('head') ||
      decode(old.get('head')!) !== decode(snapshot.expected!)
    )
      return false;
  }
  for (const [i, e] of removed.entries()) {
    if (start + i >= 256) {
      const prior = old!.get(slots[i]);
      if (!prior || !validId(decode(prior))) throw invalid();
      changes.set('receipt:' + decode(prior), null);
    }
    changes.set(slots[i], encode(e.id));
    changes.set('receipt:' + e.id, encode(e.digest));
    changes.set('text:' + e.id, null);
  }
  snapshot.head.settled += removed.length;
  return true;
}

export async function update<T>(
  queue: RemoteRunInputQueue,
  change: (s: Snapshot, changes: Changes) => T,
  options: ReadOptions & { owner?: string } = {},
): Promise<T> {
  for (let i = 0; i < 32; i++) {
    const s = await read(queue, options);
    if (options.owner && s.head.owner !== options.owner) throw stale();
    const before = JSON.stringify(s.head),
      index = JSON.stringify(s.entries);
    const previous = s.entries.slice();
    const watermark = s.head.sequence;
    const lastDrain = s.head.last_drain;
    const oldOwner = s.head.owner;
    const changes: Changes = new Map();
    const result = change(s, changes);
    const removed = previous.filter((e) => !s.entries.includes(e));
    if (removed.length && !(await receipts(queue, s, removed, changes)))
      continue;
    if (
      index !== JSON.stringify(s.entries) ||
      (!s.expected && before !== JSON.stringify(s.head))
    )
      changes.set('index', json(s.entries));
    if (!changes.size && before === JSON.stringify(s.head)) return result;
    s.head.revision = randomUUID();
    changes.set('head', json(s.head));
    let ok: boolean;
    try {
      ok = await queue.commit(s.expected, changes, {
        notify: s.head.steer_sequence > watermark,
      });
    } catch {
      // A lost reply alone cannot prove that an external mutation rolled back.
      const current = await read(queue, options);
      if (
        current.head.revision === s.head.revision ||
        (!oldOwner && s.head.owner && s.head.owner === current.head.owner) ||
        (options.owner &&
          current.head.generation === s.head.generation &&
          current.head.owner === s.head.owner &&
          current.head.request === s.head.request &&
          current.entries
            .filter((e) => e.applying)
            .map((e) => e.sequence)
            .join(',') ===
            s.entries
              .filter((e) => e.applying)
              .map((e) => e.sequence)
              .join(',')) ||
        (lastDrain !== s.head.last_drain &&
          current.head.last_drain === s.head.last_drain)
      )
        return result;
      if (
        options.id &&
        (current.receipt ??
          current.entries.find((e) => e.id === options.id)?.digest) ===
          s.entries.at(-1)?.digest
      )
        return result;
      throw new UserError(
        'Remote input write outcome unknown. Inspect recovery before retrying.',
      );
    }
    if (ok === true) return result;
    if (ok !== false)
      throw new UserError('Remote input write outcome unknown.');
  }
  throw new UserError('Remote input is busy. Retry with the same message ID.');
}

/** Wait for an optional wakeup or polling deadline. */
export function idle(s: Snapshot) {
  if (s.head.owner || s.entries.some((e) => e.applying))
    throw new UserError('Remote input has an active owner or unresolved work.');
}

export async function readHead(queue: RemoteRunInputQueue) {
  const values = await fields(queue, ['head']);
  try {
    return parseHead(values.get('head'));
  } catch {
    throw invalid();
  }
}
