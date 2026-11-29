import { matchingRuntime } from '@openai/agents-core/_shims';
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

type CopyProof = {
  terminals?: Set<unknown>;
  remainingParts: number;
  textBudget: number;
  extended: Set<object> | undefined;
};

type WriteText = (text: string) => MessageItem;
const returnedKeys = {
  plain: ['providerData', 'id', 'type', 'role', 'status', 'content'],
  phased: ['providerData', 'id', 'type', 'role', 'phase', 'status', 'content'],
};
const returnedPartKeys = ['providerData', 'type', 'text'];
const returnedDataKeys = ['annotations', 'logprobs'];
const returnedAnnotations = ['annotations'];

// Shared terminals need the native graph copy to preserve their aliases.
function keepLeaf(proof: CopyProof, value: unknown) {
  if (!proof.terminals) return true;
  if (proof.terminals.has(value)) return false;
  proof.terminals.add(value);
  return true;
}

function returnedReply(
  item: Record<string, unknown>,
  runtime: Runtime,
  proof: CopyProof,
  part?: unknown,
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
    (tagged && item.providerData.phase !== phase)
  )
    return;
  const id = item.id;
  if (part === undefined) {
    proof.textBudget -= id.length + (tagged ? phase.length * 2 : 0);
    if (!isTextList(item.content, runtime, 1))
      return sequenceWriter(item, runtime, proof);
    part = item.content[0];
  }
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
  if (
    !keepLeaf(proof, payload.annotations) ||
    (both && !keepLeaf(proof, payload.logprobs))
  )
    return;
  (proof.extended ??= new Set()).add(item);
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

const plain = {
  keys: ['role', 'content'],
  replyKeys: ['role', 'content', 'status'],
};
const helpers = {
  keys: ['type', 'role', 'content', 'providerData'],
  replyKeys: ['type', 'role', 'content', 'status', 'providerData'],
};
const textKeys = ['type', 'text'];
const annotatedKeys = ['type', 'text', 'annotations'];
const writeUser: WriteText = (content) => ({ role: 'user', content });
const writeSystem: WriteText = (content) => ({ role: 'system', content });
const writeInput: WriteText = (text) => ({
  role: 'user',
  content: [{ type: 'input_text', text }],
});
const writeOutput: WriteText = (text) => ({
  role: 'assistant',
  content: [{ type: 'output_text', text }],
  status: 'completed',
});
const writeAnnotated: WriteText = (text) => ({
  role: 'assistant',
  content: [{ type: 'output_text', text, annotations: [] }],
  status: 'completed',
});

// Keep one reusable layout per message writer, excluding caller text and IDs.
function makeHeader(
  keys: string[],
  item: Record<string, unknown>,
  partKeys: string[] | undefined,
  write: WriteText,
) {
  const header: Record<string, unknown> = { __proto__: null };
  for (const name of keys)
    header[name] =
      name === 'role' || name === 'type' || name === 'status'
        ? item[name]
        : undefined;
  const row = { ...header };
  const part: Record<string, unknown> = {};
  if (partKeys) {
    for (const key of partKeys) part[key] = undefined;
  }
  const restore = (text: string, id?: string, phase?: string) => {
    const { content } = write(text);
    if (partKeys && typeof content !== 'string')
      content[0] = { ...part, ...content[0] };
    const result: Record<string, unknown> = { ...row, content };
    if (id !== undefined) result.id = id;
    if (phase !== undefined) result.phase = phase;
    return result as MessageItem;
  };
  return { keys, partKeys, restore, status: row.status };
}

function sameOrder(left?: string[], right?: string[]) {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((key, index) => key === right[index]);
}
let layouts: Map<WriteText, ReturnType<typeof makeHeader>> | undefined;

function textFormat(
  item: unknown,
  runtime: Runtime,
  proof: CopyProof,
  singlePart?: unknown,
): WriteText | undefined {
  if (!isTextRecord(item, runtime)) return;
  const typed = 'type' in item;
  const reply = 'status' in item;
  const layout = typed ? helpers : plain;
  const expected = reply ? layout.replyKeys : layout.keys;
  let keys = expected;
  if (!hasTextFields(item, runtime, keys)) {
    const fields = 'phase' in item ? returnedKeys.phased : returnedKeys.plain;
    if (
      typed &&
      reply &&
      hasTextFields(item, runtime, fields) &&
      item.providerData !== undefined
    )
      return returnedReply(item, runtime, proof, singlePart);
    keys = Object.keys(item);
    if (
      !keys.includes('role') ||
      !keys.includes('content') ||
      typed !== keys.includes('type') ||
      reply !== keys.includes('status') ||
      'providerData' in item !== keys.includes('providerData') ||
      !hasTextFields(item, runtime, keys)
    )
      return;
    for (const name of keys) {
      if (name === 'id' || name === 'phase') {
        const value = item[name];
        if (value !== undefined && typeof value !== 'string') return;
        if (singlePart === undefined) proof.textBudget -= value?.length ?? 0;
      } else if (name !== 'providerData' && !expected.includes(name)) return;
    }
    if (item.providerData !== undefined) return;
  }
  if (typed && (item.type !== 'message' || item.providerData !== undefined))
    return;
  const { role, content } = item;
  let write: WriteText | undefined;
  let partKeys: string[] | undefined;
  if (typeof content === 'string' && !reply) {
    if (role === 'user') write = writeUser;
    else if (role === 'system') write = writeSystem;
  } else {
    let part = singlePart;
    if (part === undefined) {
      if (!isTextList(content, runtime, 1))
        return sequenceWriter(item, runtime, proof);
      part = content[0];
    }
    if (!isTextRecord(part, runtime)) return;
    const annotated = 'annotations' in part;
    const normal = annotated ? annotatedKeys : textKeys;
    if (!hasTextFields(part, runtime, normal)) {
      partKeys = Object.keys(part);
      if (
        partKeys.length !== normal.length ||
        !partKeys.every((k) => normal.includes(k)) ||
        !hasTextFields(part, runtime, partKeys)
      )
        return;
    }
    if (typeof part.text !== 'string') return;
    if (!reply && role === 'user' && part.type === 'input_text' && !annotated)
      write = writeInput;
    else if (
      reply &&
      role === 'assistant' &&
      part.type === 'output_text' &&
      (item.status === 'completed' ||
        item.status === 'in_progress' ||
        item.status === 'incomplete')
    ) {
      if (!annotated) write = writeOutput;
      else if (isTextList(part.annotations, runtime, 0)) write = writeAnnotated;
    }
    if (write && !keepLeaf(proof, annotated ? part.annotations : part)) return;
  }
  if (!write) return;
  if (
    keys === expected &&
    !typed &&
    !partKeys &&
    (!reply || item.status === 'completed')
  )
    return write;
  let cached = layouts?.get(write);
  const status = reply ? item.status : undefined;
  if (
    !cached ||
    cached.status !== status ||
    !sameOrder(keys, cached.keys) ||
    !sameOrder(partKeys, cached.partKeys)
  ) {
    cached = makeHeader(keys, item, partKeys, write);
    (layouts ??= new Map()).set(write, cached);
  }
  const { restore } = cached;
  const id = keys.includes('id') ? (item.id as string | undefined) : undefined;
  const phase = keys.includes('phase')
    ? (item.phase as string | undefined)
    : undefined;
  return id === undefined && phase === undefined
    ? restore
    : (text) => restore(text, id, phase);
}

function textSequence(parts: unknown, runtime: Runtime): parts is unknown[] {
  return (
    !runtime.isProxy(parts) &&
    Array.isArray(parts) &&
    parts.length >= 2 &&
    parts.length <= 32 &&
    dense(parts, runtime) &&
    Object.keys(parts).length === parts.length &&
    Reflect.ownKeys(parts).length === parts.length + 1
  );
}

function sequenceWriter(
  item: Record<string, unknown>,
  runtime: Runtime,
  proof: CopyProof,
): WriteText | undefined {
  const content = item.content;
  if (!textSequence(content, runtime)) return;
  // The first part has been counting toward the existing per-message limit.
  proof.remainingParts -= content.length - 1;
  if (proof.remainingParts < 0) return;
  const formats: WriteText[] = [];
  const texts: string[] = [];
  const previous = proof.terminals;
  proof.terminals ??= new Set();
  for (const part of content) {
    const write = textFormat(item, runtime, proof, part);
    if (!write) return;
    const field = part as { text: string };
    formats.push(write);
    if (texts.length) proof.textBudget -= field.text.length;
    texts.push(field.text);
  }
  proof.terminals = previous;
  (proof.extended ??= new Set()).add(item);
  const from = Array.from;
  const range = { __proto__: null, length: texts.length };
  return () => {
    const first = formats[0](texts[0]);
    const parts = from(range, (_, i) => {
      const row = i ? formats[i](texts[i]) : first;
      return row.content[0];
    });
    return { ...first, content: parts } as MessageItem;
  };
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
  const proof: CopyProof = {
    remainingParts: 32768 - items.length,
    textBudget: 8 * 1024 * 1024,
    extended: undefined,
  };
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
      proof.extended?.has(sources[i]) &&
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
    if (sameText(left, right, runtime, depth + 1)) continue;
    if (
      depth !== 0 ||
      key !== 'content' ||
      !textSequence(left, runtime) ||
      !textSequence(right, runtime) ||
      left.length !== right.length
    )
      return false;
    for (let i = 0; i < left.length; i++) {
      if (!sameText(left[i], right[i], runtime, 2)) return false;
    }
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
