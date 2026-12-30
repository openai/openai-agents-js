import { RunInputItem, type RunItem } from '../items';
import { resolveHandoffItem } from '../extensions/handoffFilters';
import { UserError } from '../errors';
import type { RunState } from '../runState';
import { trySnapshotAgentItems } from '../memory/memorySession';
import type { AgentInputItem } from '../types';
import {
  type FunctionCallResultItem,
  type ToolCallStructuredOutput,
} from '../types/protocol';
import { projectStructuredToolOutput } from './toolOutputNormalization';
import { toSmartString } from '../utils/smartString';
import {
  decodeBase64ToUint8Array,
  encodeUint8ArrayToBase64,
} from '../utils/base64';
import { toUint8ArrayFromBinary } from '../utils/binary';
import {
  agentInputSerializationReplacer,
  deduplicateAgentInputItemsPreferringLatest,
  stripReasoningItemIdForPolicy,
} from './items';
import {
  getToolResultCorrelationForCall,
  getToolResultCorrelationForResult,
  getToolResultCorrelationKey,
} from './toolResultCorrelation';
import type {
  Session,
  OpenAIResponsesCompactionAwareSession,
} from '../memory/session';

type RetainedWindow = { prefix: AgentInputItem[]; length: number };
// The wrapper and Runner can load different ESM and CommonJS copies of core.
const retainedWindowKey = Symbol.for('openai.agents.retainedCompactionWindow');
type RetainedRead = { [retainedWindowKey]?: RetainedWindow };

function matchingPrefix(items: AgentInputItem[], window: RetainedWindow) {
  if (items.length !== window.length) return;
  const selected = items.slice(0, window.prefix.length);
  const snapshot = trySnapshotAgentItems(selected);
  return snapshot && sessionItemArraysMatch(snapshot, window.prefix)
    ? selected
    : undefined;
}

// Check inside the wrapper's queue, before another read can mutate shared rows.
export function recordRetainedWindow(
  read: { items: AgentInputItem[] },
  window: RetainedWindow,
) {
  if (matchingPrefix(read.items, window))
    Object.defineProperty(read, retainedWindowKey, { value: { ...window } });
}

// A public read override can still change which rows reach the runner.
export function getRetainedUserMessages(
  read: object,
  items: AgentInputItem[],
  history: AgentInputItem[],
  preparedInput: AgentInputItem[],
): AgentInputItem[] | undefined {
  const window = (read as RetainedRead)[retainedWindowKey];
  if (
    !window ||
    items.length - history.length !== window.prefix.length - 1 ||
    preparedInput[0] !== history[0] ||
    preparedInput.slice(1).some((item) => item.type === 'compaction')
  )
    return;
  return matchingPrefix(items, window)?.slice(0, -1);
}

/** Return model-visible representations only when every stored occurrence is covered in order. */
export function getModelVisibleSessionItems(
  session: Session,
  stored: AgentInputItem[],
  exchange: NonNullable<
    Parameters<OpenAIResponsesCompactionAwareSession['runCompaction']>[3]
  >,
): AgentInputItem[] | undefined {
  const comparable = (items: AgentInputItem[]) => {
    // Normalize each record separately: persistence's whole-array deduplication would lose counts.
    const normalized = items.map(
      (item) => normalizeItemsForSessionPersistence([item])[0],
    );
    return (
      session.prepareHistoryItemsForPersistenceComparison?.(
        structuredClone(normalized),
      ) ?? normalized
    );
  };
  const history = comparable(stored);
  const modelItems = comparable(exchange.items);
  if (
    history.length !== stored.length ||
    modelItems.length !== exchange.items.length
  ) {
    return undefined;
  }
  const visible: AgentInputItem[] = [];
  let cursor = 0;
  for (const item of history) {
    const replayItem = stripReasoningItemIdForPolicy(
      item,
      exchange.reasoningItemIdPolicy,
    );
    while (
      cursor < modelItems.length &&
      !sessionItemArraysMatch([item], [modelItems[cursor]]) &&
      !sessionItemArraysMatch([replayItem], [modelItems[cursor]]) &&
      !sessionItemArraysMatch(
        [item],
        [
          stripReasoningItemIdForPolicy(
            modelItems[cursor],
            exchange.reasoningItemIdPolicy,
          ),
        ],
      )
    ) {
      cursor++;
    }
    if (cursor === modelItems.length) return undefined;
    visible.push(exchange.items[cursor++]);
  }
  return visible;
}

// Plain sessions persist neither half of an approval marker. Keep their
// correlation IDs out of storage even when a wrapper resumes the run.
export const LOCAL_ONLY_APPROVAL_PREFIX = 'local:';

/** Manual compaction only waits for function results and hosted MCP decisions. */
export function hasCompleteApprovalGroups(
  items: AgentInputItem[],
  pairing?: 'manual' | ((index: number) => string | undefined),
): boolean {
  const pending = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    const call = getToolResultCorrelationForCall(item);
    // Conversations history can replay a decision through its provider tag alone.
    const resultItem: AgentInputItem =
      typeof pairing !== 'function' &&
      (item.type === 'unknown' || item.type === 'hosted_tool_call') &&
      item.providerData?.type === 'mcp_approval_response'
        ? {
            type: 'hosted_tool_call',
            name: 'mcp_approval_response',
            providerData: item.providerData,
          }
        : item;
    const correlation = call ?? getToolResultCorrelationForResult(resultItem);
    if (!correlation) continue;
    let key = getToolResultCorrelationKey(correlation);
    switch (correlation.resultType) {
      case 'function_call_result':
      case 'mcp_approval_response':
        break;
      case 'computer_call_result':
      case 'apply_patch_call_output':
      case 'shell_call_output': {
        if (pairing === 'manual') continue;
        const approvalId = pairing?.(index);
        if (!approvalId && correlation.resultType === 'shell_call_output')
          continue;
        if (approvalId) key = JSON.stringify([key, approvalId]);
        break;
      }
      default:
        continue;
    }

    const count = pending.get(key) ?? 0;
    if (call) {
      pending.set(key, count + 1);
    } else if (count === 0) {
      // A filtered manual history may retain the result without its call.
      if (pairing === 'manual') continue;
      return false;
    } else if (count === 1) {
      pending.delete(key);
    } else {
      pending.set(key, count - 1);
    }
  }
  return pending.size === 0;
}

export function normalizeItemsForSessionPersistence(
  items: AgentInputItem[],
): AgentInputItem[] {
  return deduplicateAgentInputItemsPreferringLatest(
    items.map((item) => sanitizeValueForSession(stripTransientCallIds(item))),
  );
}

/** Checks that the checkpoint's terminal value projects to the result retained by the Session. */
export function storedToolOutputMatches(
  selected: FunctionCallResultItem['output'],
  stored: FunctionCallResultItem['output'],
  finalOutput: string,
  isMcpTool: boolean,
  hasOutputSchema: boolean,
): boolean {
  if (!Array.isArray(stored)) {
    const text = toolResultText(stored);
    if (text === undefined || toolResultText(selected) !== text) return false;
    if (hasOutputSchema) {
      try {
        const value: unknown = JSON.parse(text);
        if (JSON.stringify(value) === text)
          return toSmartString(value) === finalOutput;
      } catch {
        // A plain-text result may have been written before the tool gained an output schema.
      }
    }
    return text === finalOutput;
  }

  if (
    !Array.isArray(selected) ||
    !sessionValuesMatch(
      selected.map(canonicalStoredBlock),
      stored.map(canonicalStoredBlock),
    )
  )
    return false;

  let original: unknown;
  try {
    original = JSON.parse(finalOutput);
  } catch {
    return false;
  }
  if (toSmartString(original) !== finalOutput) return false;
  // The checkpoint retains the generic tool's original object or array shape. The Session
  // witnesses its block content and order. Only the MCP adapter always unwraps a single block.
  if (isMcpTool && stored.length === 1 && Array.isArray(original)) return false;
  const blocks: unknown[] = Array.isArray(original) ? original : [original];
  if (!blocks.length || blocks.length !== stored.length) return false;
  return blocks.every((block, index) =>
    structuredBlockMatches(block, stored[index]),
  );
}

function toolResultText(
  output: FunctionCallResultItem['output'],
): string | undefined {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output) && output.type === 'text') return output.text;
  return undefined;
}

function structuredBlockMatches(
  block: unknown,
  stored: ToolCallStructuredOutput,
): boolean {
  const projection = projectStructuredToolOutput(block, (data) => {
    // The SDK string contains a byte preview. Only Session bytes can witness that preview.
    if (!data.startsWith('[byte array ')) return data;
    const inline =
      stored.type === 'input_image'
        ? stored.image
        : stored.type === 'input_file'
          ? stored.file
          : undefined;
    if (typeof inline === 'string' && inline !== data) {
      try {
        const bytes = decodeBase64ToUint8Array(
          inline.replace(/^data:[^,]*;base64,/, ''),
        );
        if (toSmartString(bytes) === data)
          return encodeUint8ArrayToBase64(bytes);
      } catch {
        // The prefix can also occur in literal data.
      }
    }
    return data;
  });
  return (
    projection !== null &&
    !projection.hasUnrepresentedFields &&
    sessionValuesMatch(
      canonicalStoredBlock(projection.item),
      canonicalStoredBlock(stored),
    )
  );
}

// Conversations reads HTTP file URLs back as { url }. Preserve the exact URL and all metadata.
function canonicalStoredBlock(
  block: ToolCallStructuredOutput,
): ToolCallStructuredOutput {
  if (
    block.type === 'input_file' &&
    typeof block.file === 'string' &&
    (block.file.startsWith('https://') || block.file.startsWith('http://'))
  ) {
    return { ...block, file: { url: block.file } };
  }
  return block;
}

// Callback copies can reorder object keys and still contain unsanitized binary inputs.
export function sessionHistoryInputKey(item: AgentInputItem): string {
  return JSON.stringify(
    sortSessionReconciliationValue(item),
    agentInputSerializationReplacer,
  );
}

export function sessionReconciliationKey(value: unknown): string {
  return JSON.stringify(sortSessionReconciliationValue(value));
}

function sessionValuesMatch(left: unknown, right: unknown): boolean {
  return sessionReconciliationKey(left) === sessionReconciliationKey(right);
}

export function sessionItemArraysMatch(
  items: AgentInputItem[],
  expected: AgentInputItem[],
): boolean {
  return (
    items.length === expected.length &&
    agentItemRangeMatches(items, expected, 0)
  );
}

export function agentItemRangeMatches(
  items: AgentInputItem[],
  expected: AgentInputItem[],
  start: number,
): boolean {
  if (start < 0 || start + expected.length > items.length) {
    return false;
  }
  return expected.every((item, offset) =>
    sessionValuesMatch(items[start + offset], item),
  );
}

type SessionBinaryContext = {
  mediaType?: string;
};

function sanitizeValueForSession(
  value: AgentInputItem,
  context?: SessionBinaryContext,
): AgentInputItem;
function sanitizeValueForSession(
  value: unknown,
  context?: SessionBinaryContext,
): unknown;
function sanitizeValueForSession(
  value: unknown,
  context: SessionBinaryContext = {},
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  const binary = toUint8ArrayFromBinary(value);
  if (binary) {
    return toDataUrlFromBytes(binary, context.mediaType);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeValueForSession(entry, context));
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const record = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  const mediaType =
    typeof record.mediaType === 'string' && record.mediaType.length > 0
      ? record.mediaType
      : context.mediaType;

  for (const [key, entry] of Object.entries(record)) {
    const nextContext =
      key === 'data' || key === 'fileData' ? { mediaType } : context;
    result[key] = sanitizeValueForSession(entry, nextContext);
  }

  return result;
}

function toDataUrlFromBytes(bytes: Uint8Array, mediaType?: string): string {
  const base64 = encodeUint8ArrayToBase64(bytes);
  const type =
    mediaType && !mediaType.startsWith('data:') ? mediaType : 'text/plain';
  return `data:${type};base64,${base64}`;
}

function stripTransientCallIds(value: AgentInputItem): AgentInputItem;
function stripTransientCallIds(value: unknown): unknown;
function stripTransientCallIds(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => stripTransientCallIds(entry));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  const isProtocolItem =
    typeof record.type === 'string' && record.type.length > 0;
  const shouldStripId = isProtocolItem && shouldStripIdForProtocolItem(record);
  for (const [key, entry] of Object.entries(record)) {
    if (shouldStripId && key === 'id') {
      continue;
    }
    result[key] = stripTransientCallIds(entry);
  }
  return result;
}

function shouldStripIdForProtocolItem(
  record: Record<string, unknown>,
): boolean {
  switch (record.type) {
    case 'function_call':
    case 'function_call_result':
      return true;
    case 'tool_search_call':
    case 'tool_search_output':
      return hasToolSearchCallId(record);
    default:
      return false;
  }
}

function hasToolSearchCallId(record: Record<string, unknown>): boolean {
  const topLevelCallId = record.call_id ?? record.callId;
  if (typeof topLevelCallId === 'string' && topLevelCallId.length > 0) {
    return true;
  }

  const providerData = isPlainObject(record.providerData)
    ? record.providerData
    : undefined;
  const providerCallId = providerData?.call_id ?? providerData?.callId;
  return typeof providerCallId === 'string' && providerCallId.length > 0;
}

function sortSessionReconciliationValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortSessionReconciliationValue);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortSessionReconciliationValue(value[key])]),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Handoff filters can remove persisted tools while retaining a user item.
// A numeric offset from the old history no longer describes that prefix.
export function rebaseSessionHandoff(
  state: RunState<any, any>,
  retained: RunItem[],
) {
  if (!state._currentTurnPersistedItemCount) return;
  const original = state._generatedItems;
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
  // A filtered reply may already be saved under the ID removed for replay.
  const sources = retained.map((item) => resolveHandoffItem(item, originals));
  const retainedObjects = new Set(sources);
  const key = (item: RunItem) => {
    if (item instanceof RunInputItem) return 'input:' + item.inputId;
    if (item.type === 'message_output_item' && item.rawItem.id) {
      return 'answer:' + item.rawItem.id;
    }
    // A handoff may shorten a saved tool result for the receiving agent.
    // Its call identity survives a change to the payload.
    const correlation =
      item.type === 'tool_call_item'
        ? getToolResultCorrelationForCall(item.rawItem)
        : item.type === 'tool_call_output_item'
          ? getToolResultCorrelationForResult(item.rawItem)
          : undefined;
    if (correlation)
      return item.type + ':' + getToolResultCorrelationKey(correlation);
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
  for (const [index, item] of sources.entries()) {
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
        : matches.findIndex((candidate) => candidate.rawItem === item.rawItem);
      if (match >= 0) [source] = matches.splice(match, 1);
    }
    if (!source || (saved.has(source) && count !== index)) {
      throw new UserError(
        'The handoff filter must keep saved Session input in an unambiguous prefix before new items.',
      );
    }
    if (saved.has(source)) count++;
  }
  state.rewindTurnPersistence(state._currentTurnPersistedItemCount - count);
}
