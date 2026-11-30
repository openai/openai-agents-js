/// <reference lib="es2021.weakref" />
import { matchingRuntime } from '@openai/agents-core/_shims';
import {
  user as makeUser,
  assistant as makeReply,
  system as makeSystem,
} from '../helpers/message';
import type { AgentInputItem } from '../types';
import type { MessageItem } from '../types/protocol';
import type { FilterApplicationResult } from './conversation';

type Runtime = NonNullable<ReturnType<typeof matchingRuntime>>;

const maxRareMessages = 128;

function ordinaryArray(items: unknown[], runtime: Runtime): boolean {
  return (
    !runtime.isProxy(items) &&
    Array.isArray(items) &&
    Object.getPrototypeOf(items) === Array.prototype &&
    !['constructor', 'map', 'entries', 'flatMap', Symbol.iterator].some((key) =>
      Object.prototype.hasOwnProperty.call(items, key),
    )
  );
}

export function canCopyMessages(items: unknown[]): boolean {
  const runtime = matchingRuntime();
  return !!runtime && ordinaryArray(items, runtime);
}

function dense(items: unknown[], runtime: Runtime): boolean {
  if (!ordinaryArray(items, runtime)) return false;
  for (let i = 0; i < items.length; i++) {
    if (
      !(i in items) ||
      runtime.lookupGetter.call(items, i) ||
      items[i] === undefined
    )
      return false;
  }
  return true;
}

// A native batch visits shared children only once. Decline objects that
// could run application code while another occurrence is being copied.
function isTextRecord(
  value: unknown,
  runtime: Runtime,
  proof?: Proof,
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  if (!proof) {
    if (
      runtime.isProxy(value) ||
      Array.isArray(value) ||
      runtime.isBoxedPrimitive(value) ||
      ArrayBuffer.isView(value)
    )
      return false;
    return (
      Object.getPrototypeOf(value) === Object.prototype &&
      !('Infinity' in value) &&
      !('toJSON' in value)
    );
  }
  if (!proof.known?.has(value)) {
    proof.known = undefined;
    if (
      runtime.isProxy(value) ||
      Array.isArray(value) ||
      runtime.isMap(value) ||
      runtime.isSet(value) ||
      runtime.isNativeError(value)
    )
      return false;
  }
  return (
    Object.getPrototypeOf(value) === Object.prototype &&
    !('Infinity' in value) &&
    (!!proof.known || !Object.getOwnPropertySymbols(value).length)
  );
}

function hasTextFields(
  value: object,
  runtime: Runtime,
  keys: string[],
): boolean {
  let index = 0;
  for (const key in value) {
    if (key !== keys[index++] || runtime.lookupGetter.call(value, key))
      return false;
  }
  return index === keys.length;
}

function isTextList(
  value: unknown,
  runtime: Runtime,
  size: number,
  proof?: Proof,
): value is unknown[] {
  if (
    runtime.isProxy(value) ||
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length !== size
  )
    return false;
  if (!proof)
    return (
      !('type' in value || 'Infinity' in value || 'toJSON' in value) &&
      (!size || (0 in value && !runtime.lookupGetter.call(value, 0)))
    );
  let count = 0;
  for (const key in value) {
    if (key !== '0' || runtime.lookupGetter.call(value, 0)) return false;
    count++;
  }
  return count === size;
}

type Proof = { known: WeakSet<object> | undefined };
type WriteText = (text: string) => MessageItem;
type Reader = (tracked?: boolean) => MessageItem[];
type CallerGroup = {
  known: WeakSet<object>;
  formats: WriteText[];
  texts: string[];
};
// This table proves only ordinary record kind, not current fields or clone policy.
// WeakSet entries do not retain rows, and WeakRef lets their group be collected.
// A missing group declines the known-kind shortcut; fields are checked again.
let callerGroups: WeakMap<object, WeakRef<CallerGroup>> | undefined;
let hasCallerGroup: ((key: object) => boolean) | undefined;

const plain = {
  keys: ['role', 'content'],
  replyKeys: ['role', 'content', 'status'],
};
const textKeys = ['type', 'text'];
const annotatedKeys = ['type', 'text', 'annotations'];
const user: WriteText = (content) => ({ role: 'user', content });
const system: WriteText = (content) => ({ role: 'system', content });
const input: WriteText = (text) => ({
  role: 'user',
  content: [{ type: 'input_text', text }],
});
const untagged: WriteText = (text) => ({
  role: 'assistant',
  content: [{ type: 'output_text', text }],
  status: 'completed',
});
const annotated: WriteText = (text) => ({
  role: 'assistant',
  content: [{ type: 'output_text', text, annotations: [] }],
  status: 'completed',
});

function visibleText(row: Record<string, unknown>): string {
  return typeof row.content === 'string'
    ? row.content
    : (row.content as { text: string }[])[0].text;
}

const helperUser = makeUser;
const helperReply = makeReply;
const helperSystem = makeSystem;
let orderedLayouts: Map<WriteText, Map<number, WriteText>> | undefined;
let orderedLayoutCount = 0;
const rowFields = {
  __proto__: null,
  role: 1,
  content: 2,
  type: 3,
  status: 4,
  providerData: 5,
};
const partFields = { __proto__: null, type: 1, text: 2, annotations: 3 };

// Unique names and the expected count also require both mandatory fields.
// Null-prototype dictionaries prevent unknown names from inheriting an ID.
function dataOrder(
  value: Record<string, unknown>,
  fields: Record<string, number | null>,
  count: number,
  runtime: Runtime,
): number {
  let order = 0;
  for (const key in value) {
    const id = fields[key];
    if (!id || runtime.lookupGetter.call(value, key)) return 0;
    order = order * 6 + id;
    count--;
  }
  return count === 0 ? order : 0;
}

// Cache scalar placeholders; delayed writes use only private own fields.
function templateWriter(
  header: Record<string, unknown>,
  part: Record<string, unknown> | undefined,
  note: boolean,
): WriteText {
  return (text) =>
    ({
      ...header,
      content: part
        ? [note ? { ...part, text, annotations: [] } : { ...part, text }]
        : text,
    }) as MessageItem;
}

function sameFields(value: object, sample: object): boolean {
  const keys = Object.keys(sample);
  let index = 0;
  for (const key in value) if (key !== keys[index++]) return false;
  return index === keys.length;
}

function orderedWriter(
  canonical: WriteText,
  row: Record<string, unknown>,
  part: Record<string, unknown> | undefined,
  rowOrder: number,
  partOrder: number,
): WriteText {
  // The canonical writer fixes role, part type and optional annotations.
  const key = rowOrder * 6 ** 3 + partOrder;
  let layouts = orderedLayouts?.get(canonical);
  const cached = layouts?.get(key);
  if (cached) return cached;
  const helper =
    canonical === input
      ? helperUser
      : canonical === untagged
        ? helperReply
        : canonical === system
          ? helperSystem
          : undefined;
  let writer: WriteText | undefined;
  if (helper) {
    const sample = helper('');
    const samplePart =
      typeof sample.content === 'string' ? undefined : sample.content[0];
    if (
      sameFields(row, sample) &&
      (part ? samplePart && sameFields(part, samplePart) : !samplePart)
    )
      writer = helper;
  }
  if (!writer) {
    const note = !!part && 'annotations' in part;
    const header: Record<string, unknown> = {};
    for (const field in row)
      header[field] = field === 'content' ? undefined : row[field];
    let body: Record<string, unknown> | undefined;
    if (part) {
      body = {};
      for (const field in part)
        body[field] = field === 'type' ? part.type : undefined;
    }
    writer = templateWriter(header, body, note);
  }
  if (orderedLayoutCount === 64) {
    orderedLayouts = undefined;
    orderedLayoutCount = 0;
    layouts = undefined;
  }
  if (!layouts) {
    layouts = new Map();
    (orderedLayouts ??= new Map()).set(canonical, layouts);
  }
  layouts.set(key, writer);
  orderedLayoutCount++;
  return writer;
}

function readLayout(
  row: unknown,
  proof: Proof | undefined,
  runtime: Runtime,
  matching: boolean,
): WriteText | undefined {
  if (!isTextRecord(row, runtime, proof) || (matching && 'toJSON' in row))
    return;
  const reply = 'status' in row;
  let rowOrder = 0;
  if (
    'type' in row ||
    !hasTextFields(row, runtime, reply ? plain.replyKeys : plain.keys)
  ) {
    const typed = 'type' in row;
    const provider = 'providerData' in row;
    const count = 2 + (typed ? 1 : 0) + (reply ? 1 : 0) + (provider ? 1 : 0);
    rowOrder = dataOrder(row, rowFields, count, runtime);
    if (!rowOrder || 'toJSON' in row) return;
    if (typed && row.type !== 'message') return;
    if (provider && row.providerData !== undefined) return;
  }
  const role = row.role;
  const content = row.content;
  if (!reply && typeof content === 'string') {
    const writer =
      role === 'user' ? user : role === 'system' ? system : undefined;
    return writer && rowOrder
      ? orderedWriter(writer, row, undefined, rowOrder, 0)
      : writer;
  }
  if (!isTextList(content, runtime, 1, matching ? undefined : proof)) return;
  const part = content[0];
  if (
    !isTextRecord(part, runtime, proof) ||
    ((matching || rowOrder) && 'toJSON' in part)
  )
    return;
  const note = 'annotations' in part;
  let partOrder = 0;
  if (!hasTextFields(part, runtime, note ? annotatedKeys : textKeys)) {
    partOrder = dataOrder(part, partFields, note ? 3 : 2, runtime);
    if (!partOrder || 'toJSON' in part || 'toJSON' in row) return;
  }
  if (typeof part.text !== 'string') return;
  let writer: WriteText | undefined;
  if (!reply && role === 'user' && part.type === 'input_text' && !note)
    writer = input;
  else {
    if (
      !reply ||
      role !== 'assistant' ||
      row.status !== 'completed' ||
      part.type !== 'output_text'
    )
      return;
    if (!note) writer = untagged;
    else if (
      isTextList(part.annotations, runtime, 0, matching ? undefined : proof)
    )
      writer = annotated;
  }
  return writer && (rowOrder || partOrder)
    ? orderedWriter(writer, row, part, rowOrder, partOrder)
    : writer;
}

function rememberCaller(
  key: object,
  items: AgentInputItem[],
  formats: WriteText[],
  texts: string[],
) {
  const group = new WeakSet<object>();
  for (const row of items) {
    group.add(row);
    if ('content' in row && typeof row.content !== 'string')
      group.add(row.content[0]);
  }
  const groups = (callerGroups ??= new WeakMap());
  groups.set(key, new WeakRef({ known: group, formats, texts }));
  if (!hasCallerGroup) {
    const get = WeakMap.prototype.get;
    const apply = Reflect.apply;
    hasCallerGroup = (candidate) =>
      apply(get, groups, [candidate]) !== undefined;
  }
}
function issued(first: object): CallerGroup | undefined {
  return callerGroups?.get(first)?.deref();
}

// Compare every live value before reuse. The first change copies the prefix,
// so this capture never appends to a saved list used by an earlier reader.
function updateColumn<T>(
  values: T[],
  saved: T[] | undefined,
  index: number,
  value: T,
): T[] {
  if (values === saved) {
    if (values[index] === value) return values;
    values = values.slice(0, index);
  }
  values.push(value);
  return values;
}

function messageReader(formats: WriteText[], texts: string[]): Reader {
  const from = Array.from;
  const range = { __proto__: null, length: texts.length };
  return (tracked = false) => {
    const rows = from(range, (_, i) => formats[i](texts[i]));
    if (tracked) rememberCaller(rows[0], rows, formats, texts);
    return rows;
  };
}

export function captureStateInput(items: string | AgentInputItem[]) {
  if (typeof items !== 'string' && hasCallerGroup?.(items)) {
    const known = captureTextHistory(items, items, 'state');
    if (known)
      return Object.getOwnPropertyDescriptor(known, 'native')
        ? known.native!
        : known.read(true);
  }
  return structuredClone(items);
}

export function captureTextHistory(
  items: AgentInputItem[],
  original?: AgentInputItem[],
  mode?: 'model' | 'state',
):
  | { sources: AgentInputItem[]; read: Reader; native?: AgentInputItem[] }
  | undefined {
  const state = mode === 'state';
  if (!state && original && original.length < 32) return;
  const runtime = matchingRuntime();
  if (
    !runtime ||
    Object.keys(Object.prototype).length ||
    runtime.isProxy(items) ||
    !Array.isArray(items) ||
    items.length < 32 ||
    items.length > 32768 ||
    !dense(items, runtime)
  )
    return;
  const sources = original ?? [...items];
  if (sources.length !== items.length) return;
  const previous = issued(original ? items : sources[0]);
  const proof: Proof = { known: previous?.known };
  if (state) {
    if (!proof.known) return;
    const keys = Object.keys(items);
    if (
      keys.length !== items.length ||
      keys[keys.length - 1] !== '' + (items.length - 1)
    )
      return;
  }
  let size = 0;
  let rare: number[] | undefined;
  const leaves = state ? new Set<unknown>() : undefined;
  let shared = false;
  const old = previous?.formats.length === items.length ? previous : undefined;
  let formats = old?.formats ?? [];
  let texts = old?.texts ?? [];
  for (let i = 0; i < items.length; i++) {
    const row = sources[i];
    if (row !== items[i]) return;
    const format = readLayout(row, proof, runtime, false);
    if (!format) {
      if ((rare?.length ?? 0) === maxRareMessages) return;
      const encoded = readRare(row, runtime);
      if (encoded === undefined || (size += encoded.length) > 8 * 1024 * 1024)
        return;
      (rare ??= []).push(i);
      formats = updateColumn(formats, old?.formats, i, writeRare!);
      texts = updateColumn(texts, old?.texts, i, encoded);
      continue;
    }
    const message = row as Record<string, unknown>;
    const text = visibleText(message);
    if ((size += text.length) > 8 * 1024 * 1024) return;
    if (leaves) {
      const part =
        typeof message.content === 'string'
          ? undefined
          : (message.content as Record<string, unknown>[])[0];
      const terminal = !part
        ? row
        : 'annotations' in part
          ? part.annotations
          : part;
      if (!proof.known) return;
      if (leaves.has(terminal)) shared = true;
      leaves.add(terminal);
    }
    formats = updateColumn(formats, old?.formats, i, format);
    texts = updateColumn(texts, old?.texts, i, text);
  }
  if (shared || (state && rare)) {
    const native = structuredClone(sources);
    // State keeps its native aliases; only matching copies receive kind proof.
    if (!rare || verifyMessages(rare, native, texts, runtime, false))
      rememberCaller(native[0], native, formats, texts);
    return { sources, read: messageReader(formats, texts), native };
  }
  // Public non-state sources are private spreads; admitted fields cannot
  // run callbacks between the ordered walk and rare-row decoding.
  // Native cloning visits sources before the final getter, rejecting hidden clone
  // marks at this handoff. Admitted fields cannot invoke getters, so our token
  // stops only reconstruction after the full walk. Ignore only that token, and
  // repeat the native check at every mutable handoff.
  if (proof.known) {
    const token = {};
    try {
      structuredClone({
        sources,
        get verified() {
          throw token;
        },
      });
    } catch (error) {
      if (error !== token) throw error;
      if (rare && !verifyMessages(rare, sources, texts, runtime, true)) return;
      return { sources, read: messageReader(formats, texts) };
    }
    return;
  }
  const copies = structuredClone(sources);
  if (!Array.isArray(copies)) return;
  for (let i = 0; i < copies.length; i++) {
    const row = copies[i] as Record<string, unknown>;
    if (rare && formats[i] === writeRare) {
      if (readRare(row, runtime) !== texts[i]) return;
      continue;
    }
    if (
      !row ||
      Object.getPrototypeOf(row) !== Object.prototype ||
      !('role' in row)
    )
      return;
    const content = row.content as Record<string, unknown>[];
    if (
      typeof row.content !== 'string' &&
      (!content?.[0] || Object.getPrototypeOf(content[0]) !== Object.prototype)
    )
      return;
    if (visibleText(row) !== texts[i]) return;
  }
  if (original) rememberCaller(items, sources, formats, texts);
  return { sources, read: messageReader(formats, texts) };
}

export function matchesOrderedInput(
  original: AgentInputItem[],
  prepared: AgentInputItem[],
  processed: AgentInputItem[],
  positions: { preparedIndex: number; ownerIndex: number }[] | number,
): boolean {
  if (typeof positions !== 'number' || positions < 32) return false;
  const runtime = matchingRuntime();
  if (
    !runtime ||
    Object.keys(Object.prototype).length !== 0 ||
    !dense(original, runtime) ||
    !dense(prepared, runtime) ||
    (processed !== prepared && !dense(processed, runtime)) ||
    original.length !== positions ||
    prepared.length !== positions ||
    processed.length !== positions
  )
    return false;
  const left: Proof = { known: issued(original)?.known };
  const right: Proof = { known: issued(prepared[0])?.known };
  if (!left.known || !right.known) return false;
  let references: Set<AgentInputItem> | undefined;
  let rare = 0;
  for (let i = 0; i < positions; i++) {
    if (processed[i] !== prepared[i] || right.known.has(original[i]))
      return false;
    const writer = readLayout(original[i], left, runtime, true);
    if (!writer || !left.known) {
      if (
        !left.known ||
        !right.known ||
        !left.known.has(original[i]) ||
        !right.known.has(prepared[i]) ||
        ++rare > maxRareMessages
      )
        return false;
      const key = readRare(original[i], runtime);
      if (key === undefined || key !== readRare(prepared[i], runtime))
        return false;
      continue;
    }
    const owner = right.known.has(prepared[i]) ? right : undefined;
    if (!owner && (references ??= new Set(original)).has(prepared[i]))
      return false;
    if (
      writer !== readLayout(prepared[i], owner, runtime, true) ||
      !right.known
    )
      return false;
    const text = visibleText(original[i] as Record<string, unknown>);
    if (
      text.length > 65536 ||
      text !== visibleText(prepared[i] as Record<string, unknown>)
    )
      return false;
  }
  return true;
}

export function prepareTextInput(
  input: MessageItem[],
  originals: AgentInputItem[],
  instructions: string | undefined,
  restore: Reader,
): FilterApplicationResult | undefined {
  if (!canCopyMessages(input)) return;
  return {
    modelInput: { input, instructions },
    sourceItems: originals,
    persistedItems: restore(true),
    sourceMatchKinds: input.map(() => 'identity'),
    filterApplied: false,
    preserveInputIdentity: false,
  };
}

export function matchesSources(
  prepared: AgentInputItem[],
  sources: (AgentInputItem | undefined)[],
) {
  const runtime = matchingRuntime();
  return (
    !!runtime &&
    dense(sources, runtime) &&
    prepared.length === sources.length &&
    prepared.every((item, index) => sources[index] === item)
  );
}

// Rare writers retain only JSON text and a checked native parser.
let writeRare: WriteText | undefined;

function verifyMessages(
  indexes: number[],
  rows: AgentInputItem[],
  texts: string[],
  runtime: Runtime,
  clone: boolean,
): boolean {
  for (const i of indexes) {
    const row = clone ? structuredClone(rows[i]) : rows[i];
    if (readRare(row, runtime) !== texts[i]) return false;
  }
  return true;
}

function rareTree(
  value: unknown,
  runtime: Runtime,
  seen: Set<unknown>,
  depth = 0,
  budget = { nodes: 256 },
): boolean {
  // JSON has been changing non-finite numbers to null and negative zero to zero.
  if (typeof value === 'number')
    return (
      value > -Infinity && value < Infinity && (value !== 0 || 1 / value > 0)
    );
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return typeof value !== 'string' || value.length <= 65536;
  if (
    !value ||
    typeof value !== 'object' ||
    depth > 8 ||
    --budget.nodes < 0 ||
    seen.has(value) ||
    runtime.isProxy(value) ||
    runtime.isMap(value) ||
    runtime.isSet(value) ||
    runtime.isNativeError(value) ||
    runtime.isBoxedPrimitive(value) ||
    ArrayBuffer.isView(value)
  )
    return false;
  const array = Array.isArray(value);
  if (
    Object.getPrototypeOf(value) !==
      (array ? Array.prototype : Object.prototype) ||
    'toJSON' in value ||
    'then' in value ||
    'Infinity' in value
  )
    return false;
  // Session recovery strips transient call IDs even inside provider metadata.
  if (depth > 0 && 'type' in value && 'id' in value) return false;
  seen.add(value);
  const keys = Reflect.ownKeys(value);
  if (keys.length > 64) return false;
  let count = 0;
  for (const key of keys) {
    if (array && key === 'length') continue;
    if (
      typeof key !== 'string' ||
      (array
        ? key !== '' + count
        : key in Object.prototype || (key[0] >= '0' && key[0] <= '9'))
    )
      return false;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (
      !field ||
      !('value' in field) ||
      !field.enumerable ||
      !rareTree(field.value, runtime, seen, depth + 1, budget)
    )
      return false;
    count++;
  }
  if (array && count !== value.length) return false;
  return Object.getOwnPropertyDescriptor(value, 'type')?.value !== 'Buffer';
}

function readRare(row: unknown, runtime: Runtime): string | undefined {
  if (!row || typeof row !== 'object' || !rareTree(row, runtime, new Set()))
    return;
  const item = row as Record<string, unknown>;
  const content = item.content;
  // Preserve the original short-circuit reads when fields are inherited.
  const allowMissingFields = ['type', 'role', 'id', 'content'].every(
    (key) => !(key in item) || Object.getOwnPropertyDescriptor(item, key),
  );
  if (
    (item.type !== 'message' && (!allowMissingFields || 'type' in item)) ||
    (item.role !== 'assistant' &&
      (!allowMissingFields || item.role !== 'user')) ||
    ((typeof item.id !== 'string' || !item.id) &&
      (!allowMissingFields || 'id' in item)) ||
    !Array.isArray(content) ||
    content.length < 1 ||
    content.length > 4 ||
    !content[0] ||
    Array.isArray(content[0]) ||
    typeof content[0] !== 'object'
  )
    return;
  if (!writeRare) {
    const parse = Object.getOwnPropertyDescriptor(JSON, 'parse')?.value;
    if (
      typeof parse !== 'function' ||
      runtime.isProxy(parse) ||
      Object.getPrototypeOf(parse) !== Function.prototype ||
      Reflect.apply(Function.prototype.toString, parse, []) !==
        'function parse() { [native code] }'
    )
      return;
    const probe = parse('{"ok":[]}');
    if (
      Object.getPrototypeOf(probe) !== Object.prototype ||
      Object.getPrototypeOf(probe.ok) !== Array.prototype
    )
      return;
    writeRare = (text) => parse(text) as MessageItem;
  }
  const text = JSON.stringify(row);
  return text.length <= 65536 ? text : undefined;
}
