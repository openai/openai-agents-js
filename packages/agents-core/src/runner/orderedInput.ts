import { matchingRuntime } from '@openai/agents-core/_shims';
import { user, assistant, system } from '../helpers/message';
import type { AgentInputItem } from '../types';
import type { AssistantMessageItem, MessageItem } from '../types/protocol';
import type { FilterApplicationResult } from './conversation';

type Runtime = NonNullable<ReturnType<typeof matchingRuntime>>;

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
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !runtime.isProxy(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    !('Infinity' in value) &&
    !Array.isArray(value) &&
    !runtime.isMap(value) &&
    !runtime.isSet(value) &&
    !runtime.isNativeError(value) &&
    !Object.getOwnPropertySymbols(value).length
  );
}

function hasTextFields(
  value: object,
  runtime: Runtime,
  keys: string[],
): boolean {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  for (let i = 0; i < keys.length; i++) {
    if (actual[i] !== keys[i] || runtime.lookupGetter.call(value, keys[i]))
      return false;
  }
  return true;
}

function isTextList(
  value: unknown,
  runtime: Runtime,
  size: number,
): value is unknown[] {
  if (
    runtime.isProxy(value) ||
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length !== size ||
    Object.getOwnPropertySymbols(value).length
  )
    return false;
  const keys = Object.keys(value);
  return (
    keys.length === size &&
    (!size || (keys[0] === '0' && !runtime.lookupGetter.call(value, 0)))
  );
}

type CopyProof = { textBudget: number; replies: Set<object> | undefined };

type WriteText = (text: string) => MessageItem;
function annotatedPart(text: string) {
  return { type: 'output_text' as const, text, annotations: [] };
}

function userWithTextPart(text: string): MessageItem {
  return {
    role: 'user',
    content: [{ type: 'input_text', text }],
  };
}

// These layouts differ in both field order and own undefined metadata.
function statusWriters<Writer extends (text: string) => AssistantMessageItem>(
  write: Writer,
) {
  return {
    completed: write,
    in_progress: (text: string): AssistantMessageItem => ({
      ...write(text),
      status: 'in_progress',
    }),
    incomplete: (text: string): AssistantMessageItem => ({
      ...write(text),
      status: 'incomplete',
    }),
  };
}
const plain = {
  keys: ['role', 'content'],
  replyKeys: ['role', 'content', 'status'],
  user: (content: string): MessageItem => ({ role: 'user', content }),
  userWithTextPart,
  system: (content: string): MessageItem => ({ role: 'system', content }),
  assistant: statusWriters((text: string): AssistantMessageItem => ({
    role: 'assistant',
    content: [{ type: 'output_text', text }],
    status: 'completed',
  })),
  annotated: statusWriters((text: string): AssistantMessageItem => ({
    role: 'assistant',
    content: [annotatedPart(text)],
    status: 'completed',
  })),
};
const helpers = {
  keys: ['type', 'role', 'content', 'providerData'],
  replyKeys: ['type', 'role', 'content', 'status', 'providerData'],
  user: (content: string): MessageItem => ({
    type: 'message',
    role: 'user',
    content,
    providerData: undefined,
  }),
  userWithTextPart: user,
  system,
  assistant: statusWriters(assistant),
  annotated: statusWriters((text: string): AssistantMessageItem =>
    helpers.assistant.completed([annotatedPart(text)]),
  ),
};
const textKeys = ['type', 'text'];
const annotatedKeys = ['type', 'text', 'annotations'];

let partOrders:
  Map<WriteText, Record<string, WriteText | null | undefined>> | undefined;

function writerForPartOrder(names: string[], write: WriteText): WriteText {
  partOrders ??= new Map();
  const variants: Record<string, WriteText | null | undefined> = partOrders.get(
    write,
  ) ?? { __proto__: null };
  const key = names[0] + ',' + names[1] + ',' + (names[2] ?? '');
  const saved = variants[key];
  if (saved) return saved;
  const ordered: Record<string, unknown> = { __proto__: null };
  for (const name of names) ordered[name] = undefined;
  const template = { ...ordered };
  const restore: WriteText = (text) => {
    const row = write(text);
    if (typeof row.content !== 'string')
      row.content[0] = { ...template, ...row.content[0] };
    return row;
  };
  variants[key] = restore;
  partOrders.set(write, variants);
  return restore;
}

// Templates contain fixed fields and placeholders, never the caller's IDs.
function withContent(
  row: Readonly<Record<string, unknown>>,
  write: WriteText,
  id?: string,
  phase?: string,
): WriteText {
  return (text) => {
    const restored: Record<string, unknown> = {
      ...row,
      content: write(text).content,
    };
    if (id !== undefined) restored.id = id;
    if (phase !== undefined) restored.phase = phase;
    return restored as MessageItem;
  };
}

type HeaderTemplate = {
  names: string[];
  write: WriteText;
  row: Readonly<Record<string, unknown>>;
  restore: WriteText;
};
const returnedKeys = {
  plain: ['providerData', 'id', 'type', 'role', 'status', 'content'],
  phased: ['providerData', 'id', 'type', 'role', 'phase', 'status', 'content'],
};
const returnedPartKeys = ['providerData', 'type', 'text'];
const returnedDataKeys = ['annotations', 'logprobs'];
const returnedAnnotations = ['annotations'];

function returnedReply(
  item: Record<string, unknown>,
  runtime: Runtime,
  proof: CopyProof,
): WriteText | undefined {
  const phase = item.phase;
  const tagged = phase === 'commentary' || phase === 'final_answer';
  if (
    item.role !== 'assistant' ||
    item.type !== 'message' ||
    item.status !== 'completed' ||
    typeof item.id !== 'string' ||
    !isTextRecord(item.providerData, runtime) ||
    ('phase' in item && !tagged) ||
    !hasTextFields(item.providerData, runtime, tagged ? ['phase'] : []) ||
    (tagged && item.providerData.phase !== phase) ||
    !isTextList(item.content, runtime, 1)
  )
    return;
  const part = item.content[0];
  if (
    !isTextRecord(part, runtime) ||
    !hasTextFields(part, runtime, returnedPartKeys) ||
    'annotations' in part ||
    part.type !== 'output_text' ||
    typeof part.text !== 'string' ||
    !isTextRecord(part.providerData, runtime)
  )
    return;
  const payload = part.providerData;
  const both = 'logprobs' in payload;
  if (
    !hasTextFields(
      payload,
      runtime,
      both ? returnedDataKeys : returnedAnnotations,
    ) ||
    !isTextList(payload.annotations, runtime, 0) ||
    (both &&
      (!isTextList(payload.logprobs, runtime, 0) ||
        payload.logprobs === payload.annotations))
  )
    return;
  const id = item.id;
  proof.textBudget -= id.length + (tagged ? phase.length * 2 : 0);
  (proof.replies ??= new Set()).add(item);
  return (text): AssistantMessageItem => ({
    providerData: tagged ? { phase } : {},
    id,
    type: 'message',
    role: 'assistant',
    ...(tagged ? { phase } : undefined),
    status: 'completed',
    content: [
      {
        providerData: both
          ? { annotations: [], logprobs: [] }
          : { annotations: [] },
        type: 'output_text',
        text,
      },
    ],
  });
}

let recent: Map<number, HeaderTemplate> | undefined;

function textFormat(
  item: unknown,
  runtime: Runtime,
  proof: CopyProof,
): WriteText | undefined {
  if (!isTextRecord(item, runtime)) return;
  const helper = 'type' in item;
  const reply = 'status' in item;
  const layout = helper ? helpers : plain;
  const keys = reply ? layout.replyKeys : layout.keys;
  if (hasTextFields(item, runtime, keys))
    return selectWriter(item, layout, reply, runtime);
  const replyFields =
    'phase' in item ? returnedKeys.phased : returnedKeys.plain;
  if (
    helper &&
    reply &&
    hasTextFields(item, runtime, replyFields) &&
    item.providerData !== undefined
  )
    return returnedReply(item, runtime, proof);
  const slot =
    (helper ? 1 : 0) +
    (reply ? 2 : 0) +
    ('id' in item ? 4 : 0) +
    ('phase' in item ? 8 : 0);
  const cached = recent?.get(slot);
  let names: string[];
  if (cached && hasTextFields(item, runtime, cached.names)) {
    names = cached.names;
  } else {
    names = Object.keys(item);
    if (
      !names.includes('role') ||
      !names.includes('content') ||
      helper !== names.includes('type') ||
      reply !== names.includes('status') ||
      !hasTextFields(item, runtime, names)
    )
      return;
  }
  const metadata = names.includes('providerData');
  if ('providerData' in item !== metadata) return;
  if (metadata && item.providerData !== undefined) return;
  const write = selectWriter(item, layout, reply, runtime);
  if (!write) return;
  let template = cached;
  if (
    !template ||
    names !== template.names ||
    write !== template.write ||
    template.row.role !== item.role
  ) {
    const header: Record<string, unknown> = { __proto__: null };
    for (const key of names) {
      if (
        key !== 'id' &&
        key !== 'phase' &&
        key !== 'providerData' &&
        !keys.includes(key)
      )
        return;
      header[key] =
        key === 'role' || key === 'type' || key === 'status'
          ? item[key]
          : undefined;
    }
    const row = { ...header };
    template = { names, write, row, restore: withContent(row, write) };
    (recent ??= new Map()).set(slot, template);
  }
  const id = names.includes('id') ? item.id : undefined;
  const phase = names.includes('phase') ? item.phase : undefined;
  if (id === undefined && phase === undefined) return template.restore;
  if (
    (id !== undefined && typeof id !== 'string') ||
    (phase !== undefined && typeof phase !== 'string')
  )
    return;
  proof.textBudget -= (id?.length ?? 0) + (phase?.length ?? 0);
  return withContent(template.row, write, id, phase);
}

function selectWriter(
  item: Record<string, unknown>,
  layout: typeof plain | typeof helpers,
  reply: boolean,
  runtime: Runtime,
): WriteText | undefined {
  const helper = layout === helpers;
  if (helper && (item.type !== 'message' || item.providerData !== undefined))
    return;
  if (typeof item.content === 'string' && !reply) {
    if (item.role === 'system') return layout.system;
    if (item.role === 'user') return layout.user;
  }
  if (!isTextList(item.content, runtime, 1)) return;
  const part = item.content[0];
  if (!isTextRecord(part, runtime)) return;
  const annotated = 'annotations' in part;
  const keys = annotated ? annotatedKeys : textKeys;
  let names: string[] | undefined;
  if (!hasTextFields(part, runtime, keys)) {
    names = Object.keys(part);
    if (
      names.length !== keys.length ||
      !names.every((key) => keys.includes(key)) ||
      !hasTextFields(part, runtime, names)
    )
      return;
  }
  if (typeof part.text !== 'string') return;
  let write: WriteText | undefined;
  if (!reply) {
    if (item.role === 'user' && part.type === 'input_text' && !annotated)
      write = layout.userWithTextPart;
  } else if (item.role === 'assistant' && part.type === 'output_text') {
    const status = item.status;
    if (
      status !== 'completed' &&
      status !== 'in_progress' &&
      status !== 'incomplete'
    )
      return;
    if (!annotated) write = layout.assistant[status];
    else if (isTextList(part.annotations, runtime, 0))
      write = layout.annotated[status];
  }
  if (write) return names ? writerForPartOrder(names, write) : write;
}

function messageReader(formats: WriteText[], texts: string[]) {
  // Keep only immutable text. Recovery uses the current capture's allocator
  // and creates independent, writable objects for every occurrence.
  const from = Array.from;
  const range = { __proto__: null, length: texts.length };
  return () => from(range, (_, index) => formats[index](texts[index]));
}

export function captureTextHistory(
  items: AgentInputItem[],
  original?: AgentInputItem[],
  mode?: 'model',
) {
  if (original && original.length < 32) return;
  const runtime = matchingRuntime();
  if (
    !runtime ||
    Object.keys(Object.prototype).length !== 0 ||
    runtime.isProxy(items) ||
    !Array.isArray(items) ||
    items.length < 32 ||
    (original !== undefined && items.length > 32768) ||
    !dense(items, runtime)
  )
    return;
  const sources = original ?? [...items];
  if (sources.length !== items.length) return;
  const formats: WriteText[] = [];
  const texts: string[] = [];
  // Bound the temporary native graph. Oversized histories use individual copies.
  const proof: CopyProof = { textBudget: 8 * 1024 * 1024, replies: undefined };
  for (let index = 0; index < sources.length; index++) {
    const item = sources[index];
    if (item !== items[index]) return;
    const write = textFormat(item, runtime, proof);
    if (!write || !('role' in item)) {
      if (
        mode !== 'model' ||
        original !== undefined ||
        index < 32 ||
        index > 32768 ||
        proof.textBudget < 0
      )
        return;
      // Only the local model copy can stop at a validated text prefix.
      sources.length = index;
      break;
    }
    formats.push(write);
    const content = item.content;
    if (typeof content === 'string') texts.push(content);
    else if ('text' in content[0]) texts.push(content[0].text);
    else return;
    proof.textBudget -= texts[index].length;
    if (proof.textBudget < 0 && original) return;
  }
  const individual = texts.length > 32768 || proof.textBudget < 0;
  // Validate the live native clone policy at each boundary. Built-ins with
  // ordinary prototypes can still serialize as a different kind of value.
  const copies = individual ? sources : structuredClone(sources);
  if (!Array.isArray(copies)) return;
  for (let i = 0; i < copies.length; i++) {
    const item = individual ? structuredClone(copies[i]) : copies[i];
    if (
      proof.replies?.has(sources[i]) &&
      !sameText(sources[i], item, runtime, 0)
    )
      return;
    if (
      !item ||
      Object.getPrototypeOf(item) !== Object.prototype ||
      !('role' in item)
    )
      return;
    if (typeof item.content === 'string') {
      if (item.content !== texts[i]) return;
    } else {
      const part = item.content[0];
      if (
        !part ||
        Object.getPrototypeOf(part) !== Object.prototype ||
        !('text' in part) ||
        part.text !== texts[i]
      )
        return;
    }
  }
  return { sources, read: messageReader(formats, texts) };
}

// Compare only shallow text data. Checking accessors preserves the original
// serializer's first read of each accessor, including hidden type and toJSON.
function sameText(
  a: unknown,
  b: unknown,
  runtime: Runtime,
  depth: number,
): boolean {
  if (typeof a === 'string') return a.length <= 65536 && a === b;
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    runtime.isProxy(a) ||
    runtime.isProxy(b)
  )
    return false;
  if (depth > 3 && (depth !== 4 || !Array.isArray(a) || a.length)) return false;
  const list = Array.isArray(a);
  const prototype = list ? Array.prototype : Object.prototype;
  if (
    list !== Array.isArray(b) ||
    Object.getPrototypeOf(a) !== prototype ||
    Object.getPrototypeOf(b) !== prototype ||
    'Infinity' in a ||
    'Infinity' in b ||
    'toJSON' in a ||
    'toJSON' in b ||
    runtime.isBoxedPrimitive(a) ||
    runtime.isBoxedPrimitive(b) ||
    ArrayBuffer.isView(a) ||
    ArrayBuffer.isView(b)
  )
    return false;
  if (list && Array.isArray(b)) {
    if ('type' in a || 'type' in b || a.length !== b.length || a.length > 1)
      return false;
    if (!a.length) return true;
    return (
      0 in a &&
      0 in b &&
      !runtime.lookupGetter.call(a, 0) &&
      !runtime.lookupGetter.call(b, 0) &&
      sameText(a[0], b[0], runtime, depth + 1)
    );
  }
  const first = Object.keys(a);
  const second = Object.keys(b);
  if (first.length !== second.length || first.length > (depth ? 4 : 7))
    return false;
  let hasType = false;
  for (let i = 0; i < first.length; i++) {
    const key = first[i];
    if (key !== second[i] || key.length > 32) return false;
    if (runtime.lookupGetter.call(a, key) || runtime.lookupGetter.call(b, key))
      return false;
    const left = (a as Record<string, unknown>)[key];
    const right = (b as Record<string, unknown>)[key];
    // Helpers and saved messages can carry optional fields set to undefined.
    if (
      left === undefined &&
      right === undefined &&
      (key === 'id' || key === 'phase' || key === 'providerData')
    )
      continue;
    if (key === 'type') {
      if (left === 'Buffer') return false;
      hasType = true;
    }
    if (!sameText(left, right, runtime, depth + 1)) return false;
  }
  return hasType || (!('type' in a) && !('type' in b));
}

export function matchesOrderedInput(
  original: AgentInputItem[],
  prepared: AgentInputItem[],
  processed: AgentInputItem[],
  positions: { preparedIndex: number; ownerIndex: number }[] | number,
): boolean | number[] {
  // On short inputs the existing lookup costs less than checking traversal.
  const count = typeof positions === 'number' ? positions : positions.length;
  if (count < 32) return false;
  const runtime = matchingRuntime();
  if (
    !runtime ||
    !dense(original, runtime) ||
    !dense(prepared, runtime) ||
    (prepared !== processed && !dense(processed, runtime)) ||
    (typeof positions !== 'number' && !dense(positions, runtime)) ||
    prepared.length !== original.length ||
    processed.length !== original.length ||
    count !== original.length
  )
    return false;
  // A reused root takes precedence over an equal clone from another position.
  const references = new Set(original);
  let changed: number[] | undefined;
  for (let i = 0; i < prepared.length; i++) {
    if (typeof positions !== 'number') {
      const position = positions[i];
      if (
        !position ||
        typeof position !== 'object' ||
        runtime.isProxy(position) ||
        Object.getPrototypeOf(position) !== Object.prototype ||
        'Infinity' in position ||
        Object.getOwnPropertyDescriptor(position, 'preparedIndex')?.value !==
          i ||
        Object.getOwnPropertyDescriptor(position, 'ownerIndex')?.value !== i
      )
        return false;
    }
    if (prepared[i] !== processed[i] || references.has(prepared[i]))
      return false;
    if (!sameText(original[i], prepared[i], runtime, 0)) {
      if (
        !sameText(original[i], original[i], runtime, 0) ||
        !sameText(prepared[i], prepared[i], runtime, 0)
      )
        return false;
      (changed ??= []).push(i);
    }
  }
  return changed ? matchEditedOwners(original, prepared, changed) : true;
}

// The unchanged path has been avoiding serialization and extra ownership tables.
function matchEditedOwners(
  original: AgentInputItem[],
  prepared: AgentInputItem[],
  changed: number[],
): number[] | false {
  if (Object.keys(Object.prototype).length !== 0) return false;
  const seen = new Set<AgentInputItem>();
  const alignedKeys = new Set<string>();
  const changedKeys = new Set<string>();
  const indexes: number[] = [];
  let next = 0;
  for (let index = 0; index < original.length; index++) {
    if (seen.has(original[index]) || seen.has(prepared[index])) return false;
    seen.add(original[index]);
    seen.add(prepared[index]);
    // Both trees have been passing the data-only checks above.
    const key = JSON.stringify(original[index]);
    if (index === changed[next]) {
      const replacement = JSON.stringify(prepared[index]);
      if (
        key === replacement ||
        changedKeys.has(key) ||
        changedKeys.has(replacement) ||
        alignedKeys.has(key) ||
        alignedKeys.has(replacement)
      )
        return false;
      changedKeys.add(key);
      changedKeys.add(replacement);
      next++;
    } else {
      if (changedKeys.has(key)) return false;
      alignedKeys.add(key);
      indexes.push(index);
    }
  }
  return indexes;
}

export function prepareTextInput(
  input: AgentInputItem[],
  originals: AgentInputItem[],
  instructions: string | undefined,
  restore = captureTextHistory(input)?.read,
): FilterApplicationResult | undefined {
  if (!restore || !canCopyMessages(input)) return;
  const saved = restore();
  return {
    modelInput: { input, instructions },
    sourceItems: originals,
    persistedItems: saved,
    sourceMatchKinds: input.map(() => 'identity'),
    filterApplied: false,
    preserveInputIdentity: false,
  };
}

export function matchesSources(
  prepared: { item: AgentInputItem; ownerIndex: number }[],
  sources: (AgentInputItem | undefined)[],
): boolean {
  const runtime = matchingRuntime();
  return (
    !!runtime &&
    dense(sources, runtime) &&
    prepared.length === sources.length &&
    prepared.every(
      ({ item, ownerIndex }, index) =>
        ownerIndex === index && sources[index] === item,
    )
  );
}

// The ordinary reconciler has been ignoring unowned source rows.
// Native validation has been seeing only retained owner occurrences.
export function captureRetainedTextHistory(
  prepared: { item: AgentInputItem; ownerIndex: number }[],
  sources: (AgentInputItem | undefined)[],
  saved: AgentInputItem[],
) {
  const runtime = matchingRuntime();
  if (
    !runtime ||
    prepared.length === 0 ||
    prepared.length >= sources.length ||
    saved.length !== sources.length ||
    !dense(sources, runtime) ||
    !dense(saved, runtime)
  )
    return;
  const seen = new Set<AgentInputItem>();
  for (const item of sources) {
    if (!item || typeof item !== 'object' || seen.has(item)) return;
    seen.add(item);
  }
  const indexes: number[] = [];
  for (const { item, ownerIndex } of prepared) {
    if (sources[ownerIndex] !== item) return;
    indexes.push(ownerIndex);
  }
  const history = captureTextHistory(indexes.map((index) => saved[index]));
  return history && { read: history.read, indexes };
}
