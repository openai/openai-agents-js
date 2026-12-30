import { isProxy, randomUUID } from '@openai/agents-core/_shims';
import { Agent } from './agent';
import { sameToolArguments, stableStringify } from './toolInvocation';
import type { FunctionTool } from './tool';
import { snapshotPreparedArguments } from './utils/functionToolApproval';
import { toSmartString } from './utils/smartString';
import * as protocol from './types/protocol';
import {
  getMcpToolSource,
  getFunctionToolStateKeyForCall,
  getHostedMcpApprovalRequestIdentity,
  getToolCallQualifiedName,
} from './toolIdentity';
import type { ToolOutputCustomData } from './utils/customData';

export class RunItemBase {
  public readonly type: string = 'base_item' as const;
  public rawItem?: protocol.ModelItem;

  toJSON() {
    return {
      type: this.type,
      rawItem: this.rawItem,
    };
  }
}

/**
 * An input item admitted while resuming a run.
 */
export class RunInputItem extends RunItemBase {
  public readonly type = 'input_item' as const;

  constructor(
    public rawItem: protocol.ModelItem,
    public agent: Agent<any, any>,
    public inputId: string = randomUUID(),
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
      inputId: this.inputId,
    };
  }
}

export class RunMessageOutputItem extends RunItemBase {
  public readonly type = 'message_output_item' as const;

  constructor(
    public rawItem: protocol.AssistantMessageItem,
    public agent: Agent,
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
    };
  }

  get content(): string {
    let content = '';
    for (const part of this.rawItem.content) {
      if (part.type === 'output_text') {
        content += part.text;
      }
    }
    return content;
  }
}

export class RunToolCallItem extends RunItemBase {
  public readonly type = 'tool_call_item' as const;

  /** @internal Pairs a paused local call with its result during automatic compaction. */
  declare _compactionApprovalId?: string;

  constructor(
    public rawItem: protocol.ToolCallItem,
    public agent: Agent,
    /** @internal Execution-time identity for an unqualified deferred function call. */
    public functionToolStateKey?: string,
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
      ...(this.functionToolStateKey !== undefined
        ? { functionToolStateKey: this.functionToolStateKey }
        : {}),
    };
  }

  get toolName(): string | undefined {
    if (this.rawItem.type === 'program') {
      return 'programmatic_tool_calling';
    }
    return getStringProperty(this.rawItem, 'name');
  }

  get callId(): string | undefined {
    return (
      getStringProperty(this.rawItem, 'callId') ??
      getStringProperty(this.rawItem, 'id')
    );
  }
}

export class RunToolSearchCallItem extends RunItemBase {
  public readonly type = 'tool_search_call_item' as const;

  constructor(
    public rawItem: protocol.ToolSearchCallItem,
    public agent: Agent,
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
    };
  }
}

export class RunToolSearchOutputItem extends RunItemBase {
  public readonly type = 'tool_search_output_item' as const;

  constructor(
    public rawItem: protocol.ToolSearchOutputItem,
    public agent: Agent,
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
    };
  }
}

export class RunToolCallOutputItem extends RunItemBase {
  public readonly type = 'tool_call_output_item' as const;

  /** @internal Copied only from the local call whose approval this result resolves. */
  declare _compactionApprovalId?: string;

  constructor(
    public rawItem:
      | protocol.FunctionCallResultItem
      | protocol.ComputerCallResultItem
      | protocol.ShellCallResultItem
      | protocol.ApplyPatchCallResultItem
      | protocol.ProgramCallResultItem,
    public agent: Agent<any, any>,
    public output: string | unknown,
    public customData?: ToolOutputCustomData,
    public executionStatus?: 'executed',
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
      output: toSmartString(this.output),
      customData: this.customData,
      executionStatus: this.executionStatus,
    };
  }

  get callId(): string | undefined {
    return (
      getStringProperty(this.rawItem, 'callId') ??
      getStringProperty(this.rawItem, 'id')
    );
  }
}

export class RunReasoningItem extends RunItemBase {
  public readonly type = 'reasoning_item' as const;

  constructor(
    public rawItem: protocol.ReasoningItem,
    public agent: Agent,
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
    };
  }
}

/**
 * A compaction marker returned by a model.
 */
export class RunCompactionItem extends RunItemBase {
  public readonly type = 'compaction_item' as const;

  constructor(
    public rawItem: protocol.CompactionItem,
    public agent: Agent,
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
    };
  }
}

/** A replayable provider record with no local action. */
export class RunProviderItem extends RunItemBase {
  public readonly type = 'provider_item' as const;

  constructor(
    public rawItem: protocol.ProviderItem,
    public agent: Agent,
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
    };
  }
}

export class RunHandoffCallItem extends RunItemBase {
  public readonly type = 'handoff_call_item' as const;

  constructor(
    public rawItem: protocol.FunctionCallItem,
    public agent: Agent,
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
    };
  }
}

export class RunHandoffOutputItem extends RunItemBase {
  public readonly type = 'handoff_output_item' as const;

  constructor(
    public rawItem: protocol.FunctionCallResultItem,
    public sourceAgent: Agent<any, any>,
    public targetAgent: Agent<any, any>,
  ) {
    super();
  }

  toJSON() {
    return {
      ...super.toJSON(),
      sourceAgent: this.sourceAgent.toJSON(),
      targetAgent: this.targetAgent.toJSON(),
    };
  }
}

// Keep model arguments intact for history, routing and approval fingerprints.
function strictMcpArguments(tool: FunctionTool<any, any, any>, raw: string) {
  const registration = getMcpToolSource(tool.invoke)?.strictInputParser;
  if (!registration) return undefined;
  if (!raw.includes('null')) return raw;
  try {
    const normalized = JSON.stringify(registration.parser(raw));
    // Keep the original formatting when the schema did not omit any fields.
    return normalized === JSON.stringify(JSON.parse(raw)) ? raw : normalized;
  } catch {
    // Invalid calls follow the runner's existing parse-error path.
    return raw;
  }
}

/** Give input guardrails the local MCP arguments before dispatch. */
export function getInputGuardrailToolCall<T extends { arguments: string }>(
  tool: FunctionTool<any, any, any>,
  call: T,
): T {
  if (!tool.inputGuardrails?.length) return call;
  const args = strictMcpArguments(tool, call.arguments);
  // A guardrail must not rewrite the arguments reviewed by later checks or
  // the original call, even when strict conversion omitted nothing.
  return args === undefined
    ? call
    : Object.freeze({ ...call, arguments: args });
}

export function containsNullArgument(raw: string): boolean {
  if (!raw.includes('null')) return false;
  // A JSON reviver can exhaust the stack on input that the tool can parse.
  const pending: unknown[] = [];
  try {
    pending.push(JSON.parse(raw));
  } catch {
    // Malformed arguments follow the normal parse-error path.
    return false;
  }
  while (pending.length) {
    const value = pending.pop();
    if (value === null) return true;
    if (typeof value === 'object') {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  return false;
}

const mcpApprovalArguments = new WeakMap<
  RunToolApprovalItem,
  // A null entry retains the raw preview for rejection only.
  { raw: string; normalized: string } | null
>();

export function hasUnverifiedMcpArguments(item: RunToolApprovalItem) {
  return mcpApprovalArguments.get(item) === null;
}

// The preview and the approval must stay bound to the same invocation even
// when an application reformats a detached snapshot.
function getMcpApprovalView(item: RunToolApprovalItem) {
  const view = mcpApprovalArguments.get(item);
  if (
    view &&
    item.rawItem.type === 'function_call' &&
    sameToolArguments(item.rawItem.arguments, view.raw)
  ) {
    return view.normalized;
  }
}

/** @internal Capture only the reviewed JSON for a null-bearing local MCP call. */
export function getMcpApprovalArguments(
  item: RunToolApprovalItem,
): string | undefined {
  const reviewed = getMcpApprovalView(item);
  return reviewed === undefined
    ? undefined
    : stableStringify(JSON.parse(reviewed));
}

/** Recompute the display value from the bound runtime tool on restore. */
export function bindMcpApprovalArguments(
  item: RunToolApprovalItem,
  source: FunctionTool<any, any, any> | RunToolApprovalItem | 'raw' | null,
) {
  if (item.rawItem.type !== 'function_call') return;
  if (
    source === null ||
    (source !== 'raw' && source.type === 'tool_approval_item')
  ) {
    const display = source && mcpApprovalArguments.get(source);
    if (display !== undefined) mcpApprovalArguments.set(item, display);
    return;
  }
  const raw = item.rawItem.arguments;
  if (source !== 'raw' && !getMcpToolSource(source.invoke)) return;
  if (!containsNullArgument(raw)) return;
  const normalized =
    source === 'raw' ? raw : (strictMcpArguments(source, raw) ?? raw);
  mcpApprovalArguments.set(item, { raw, normalized });
}

// Compare the invocation without reading application getters on model output.
function approvalCallFields(call: protocol.FunctionCallItem) {
  try {
    if (isProxy?.(call) !== false) return undefined;
    const field = (key: string) =>
      Object.getOwnPropertyDescriptor(call, key)?.value;
    const namespace = Object.getOwnPropertyDescriptor(call, 'namespace');
    if (
      field('type') !== 'function_call' ||
      (namespace && !('value' in namespace))
    )
      return undefined;
    const fields = [field('arguments'), field('callId'), field('name')];
    if (!fields.every((field) => typeof field === 'string')) return undefined;
    return [...fields, namespace?.value];
  } catch {
    return undefined;
  }
}

// Keep sensitive defaults off the item itself, including enumerable state and JSON.
const preparedArguments = new WeakMap<
  RunToolApprovalItem,
  {
    call: RunToolApprovalItem['rawItem'];
    fields: (string | undefined)[];
    value: Record<string, unknown>;
  }
>();

/** @internal Bind the original invocation before the policy or guardrails can yield. */
export function capturePreparedArguments(
  call: protocol.FunctionCallItem,
  input: string,
  value: unknown,
  staticApproval: boolean,
) {
  const fields = approvalCallFields(call);
  if (!fields || fields[0] !== input) return undefined;
  // Sibling calls can reuse a static transform's object. Conditional preparation
  // already isolated its value, so only copy it if we publish an approval.
  const captured = staticApproval
    ? snapshotPreparedArguments(value)
    : undefined;
  return (item: RunToolApprovalItem) => {
    const snapshot = staticApproval
      ? captured
      : snapshotPreparedArguments(value);
    if (snapshot)
      preparedArguments.set(item, { call, fields, value: snapshot });
  };
}

function getPreparedView(item: RunToolApprovalItem) {
  const view = preparedArguments.get(item);
  if (!view) return undefined;
  const call = Object.getOwnPropertyDescriptor(item, 'rawItem')?.value;
  if (call !== view.call) return undefined;
  const fields = approvalCallFields(call);
  return fields?.every((field, i) => field === view.fields[i])
    ? view
    : undefined;
}

/** @internal Preserve the original binding when returning a detached interruption. */
export function copyPreparedArguments(
  source: RunToolApprovalItem,
  target: RunToolApprovalItem,
) {
  const view = getPreparedView(source);
  if (view) preparedArguments.set(target, { ...view, call: target.rawItem });
}

export class RunToolApprovalItem extends RunItemBase {
  public readonly type = 'tool_approval_item' as const;

  constructor(
    public rawItem:
      | protocol.FunctionCallItem
      | protocol.HostedToolCallItem
      | protocol.ComputerUseCallItem
      | protocol.ShellCallItem
      | protocol.ApplyPatchCallItem,
    public agent: Agent<any, any>,
    /**
     * Explicit tool name to use for approval tracking when not present on the raw item.
     */
    public toolName?: string,
    /** @internal Canonical function-tool key used by approval and resume state. */
    public functionToolStateKey?: string,
  ) {
    super();
    this.toolName = toolName ?? getDefaultApprovalToolName(rawItem);
    this.functionToolStateKey =
      functionToolStateKey ?? getDefaultApprovalFunctionToolStateKey(rawItem);
  }

  /**
   * Returns the tool name if available on the raw item or provided explicitly.
   * Kept for backwards compatibility with code that previously relied on `rawItem.name`.
   */
  get name(): string | undefined {
    return this.toolName ?? (this.rawItem as any).name;
  }

  /**
   * Returns the tool arguments, including hosted MCP approval arguments, when available.
   * When bound to a strict local MCP tool, this excludes synthetic nulls for omitted properties.
   * The original model arguments remain available on rawItem.
   */
  get arguments(): string | undefined {
    const display = getMcpApprovalView(this);
    if (display !== undefined) return display;
    const args = this.rawItem.providerData?.arguments;
    if (
      typeof args === 'string' &&
      getHostedMcpApprovalRequestIdentity(this.rawItem)
    ) {
      return args;
    }
    return 'arguments' in this.rawItem ? this.rawItem.arguments : undefined;
  }

  /**
   * Returns a fresh copy of the normalized function arguments when the runner
   * requested approval. Compare with `arguments` only for authorized reviewers:
   * defaults and transformed values can contain sensitive data.
   *
   * This snapshot does not bind execution. Resuming can validate again or select
   * a different tool. Returns undefined after JSON restoration, for other tool
   * kinds, or when the input cannot be safely copied as a plain JSON object.
   * Previewing arguments requires runtime support for detecting proxies (Node.js).
   */
  getPreparedArguments(): Record<string, unknown> | undefined {
    const view = getPreparedView(this);
    if (!view) return undefined;
    try {
      return structuredClone(view.value);
    } catch {
      return undefined;
    }
  }

  toJSON() {
    return {
      ...super.toJSON(),
      agent: this.agent.toJSON(),
      toolName: this.toolName,
      functionToolStateKey: this.functionToolStateKey,
    };
  }
}

function getDefaultApprovalFunctionToolStateKey(
  rawItem: RunToolApprovalItem['rawItem'],
): string | undefined {
  if (rawItem.type !== 'function_call') {
    return undefined;
  }
  return getFunctionToolStateKeyForCall(rawItem);
}

function getDefaultApprovalToolName(
  rawItem: RunToolApprovalItem['rawItem'],
): string | undefined {
  if (rawItem.type !== 'function_call') {
    return (rawItem as any).name;
  }

  if (
    typeof rawItem.name === 'string' &&
    typeof rawItem.namespace === 'string' &&
    rawItem.namespace === rawItem.name
  ) {
    return rawItem.name;
  }

  return getToolCallQualifiedName(rawItem) ?? rawItem.name;
}

function getStringProperty(item: object, key: string): string | undefined {
  const value = (item as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

export type RunItem =
  | RunInputItem
  | RunMessageOutputItem
  | RunToolCallItem
  | RunToolSearchCallItem
  | RunToolSearchOutputItem
  | RunReasoningItem
  | RunProviderItem
  | RunCompactionItem
  | RunHandoffCallItem
  | RunToolCallOutputItem
  | RunHandoffOutputItem
  | RunToolApprovalItem;

/**
 * Extract all text output from a list of run items by concatenating the content of all
 * message output items.
 *
 * @param items - The list of run items to extract text from.
 * @returns A string of all the text output from the run items.
 */
export function extractAllTextOutput(items: RunItem[]) {
  return items
    .filter((item) => item.type === 'message_output_item')
    .map((item) => item.content)
    .join('');
}
