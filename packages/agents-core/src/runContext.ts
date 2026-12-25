import { randomUUID } from '@openai/agents-core/_shims';
import type { Agent } from './agent';
import { ModelBehaviorError, UserError } from './errors';
import {
  getMcpApprovalArguments,
  hasUnverifiedMcpArguments,
  RunToolApprovalItem,
} from './items';
import logger from './logger';
import {
  getFunctionToolLookupKey,
  getFunctionToolLegacyStateKeyFromStateKey,
  getFunctionToolStateKeyForCall,
  getHostedMcpApprovalRequestIdentity,
  getHostedMcpApprovalIdentityFromStateKey,
  getHostedMcpApprovalStateKey,
} from './toolIdentity';
import { UnknownContext } from './types';
import { Usage } from './usage';
import {
  isCurrentRealtimeApproval,
  getToolInvocationCallId,
  getToolInvocationFingerprint,
  type ApprovalCapableToolCall,
} from './toolInvocation';

type ApprovalRecord = {
  approved: boolean | string[];
  rejected: boolean | string[];
  messages?: Record<string, string>;
  stickyRejectMessage?: string;
  defaultDecision?: boolean;
};

function cloneApprovalRecord(record: ApprovalRecord): ApprovalRecord {
  return {
    ...(record.defaultDecision !== undefined
      ? { defaultDecision: record.defaultDecision }
      : {}),
    approved: Array.isArray(record.approved)
      ? [...record.approved]
      : record.approved,
    rejected: Array.isArray(record.rejected)
      ? [...record.rejected]
      : record.rejected,
    ...(record.messages ? { messages: { ...record.messages } } : {}),
    ...(record.stickyRejectMessage !== undefined
      ? { stickyRejectMessage: record.stickyRejectMessage }
      : {}),
  };
}

function cloneApprovalMap(
  records: ReadonlyMap<string, ApprovalRecord>,
): Map<string, ApprovalRecord> {
  return new Map(
    [...records].map(([toolName, record]) => [
      toolName,
      cloneApprovalRecord(record),
    ]),
  );
}

function cloneAgentApprovalMap(
  records: ReadonlyMap<Agent<any, any>, ReadonlyMap<string, ApprovalRecord>>,
): Map<Agent<any, any>, Map<string, ApprovalRecord>> {
  return new Map(
    [...records].map(([agent, approvals]) => [
      agent,
      cloneApprovalMap(approvals),
    ]),
  );
}

type SerializedFunctionApprovals = Array<{
  agentIdentity: string;
  approvals: Record<string, ApprovalRecord>;
}>;

type ApprovalInvocation = Readonly<{
  fingerprint: string;
  // Strict conversion can change without changing the raw invocation or recipient.
  mcpArguments?: string;
}>;

type SerializedApprovalInvocations = Array<{
  agentIdentity: string;
  invocations: Record<string, string>;
  approvedMcpArguments?: Record<string, string>;
  approvals: Record<string, ApprovalRecord>;
}>;

// A caller may have two pending requests with identical names, IDs and arguments.
// Keep the issuing run on SDK snapshots without adding data to the public item.
const mcpApprovalRequests = new WeakMap<RunToolApprovalItem, string>();

// Only the binding goes into a checkpoint. A saved approval record and a
// matching invocation fingerprint can identify a call, but cannot grant it.
type McpApprovalCall = Readonly<{
  binding: string;
  liveDecision: boolean | undefined;
}>;

type FunctionApprovalState = {
  mcpCalls: Map<Agent<any, any>, Map<string, McpApprovalCall>>;
  approvalsByAgent: Map<Agent<any, any>, Map<string, ApprovalRecord>>;
  legacyApprovals: Map<string, ApprovalRecord>;
};

const COMPUTER_APPROVAL_TOOL_NAMES = new Set([
  'computer',
  'computer_use_preview',
]);

function getApprovalToolNameCandidates(
  toolName: string,
  includeFunctionAliases: boolean,
): string[] {
  if (COMPUTER_APPROVAL_TOOL_NAMES.has(toolName)) {
    return toolName === 'computer'
      ? ['computer', 'computer_use_preview']
      : ['computer_use_preview', 'computer'];
  }

  if (includeFunctionAliases) {
    const bareFunctionKey = toolName.startsWith('[')
      ? undefined
      : getFunctionToolLookupKey(toolName);
    return bareFunctionKey ? [toolName, bareFunctionKey] : [toolName];
  }

  return [toolName];
}

function getApprovalDefault(record: ApprovalRecord): boolean | undefined {
  return (
    record.defaultDecision ??
    (record.approved === true
      ? true
      : record.rejected === true
        ? false
        : undefined)
  );
}

function normalizeApprovalRecord(
  record: ApprovalRecord,
): ApprovalRecord & { approved: string[]; rejected: string[] } {
  const defaultDecision = getApprovalDefault(record);
  return {
    ...record,
    ...(defaultDecision !== undefined ? { defaultDecision } : {}),
    approved: Array.isArray(record.approved) ? record.approved : [],
    rejected: Array.isArray(record.rejected) ? record.rejected : [],
  };
}

function mergeApprovalMessages(
  current: ApprovalRecord,
  incoming: ApprovalRecord,
) {
  const merged =
    current.messages || incoming.messages
      ? { ...incoming.messages, ...current.messages }
      : undefined;
  if (!merged) {
    return undefined;
  }

  if (Array.isArray(current.rejected)) {
    for (const callId of current.rejected) {
      if (
        !current.messages ||
        !Object.prototype.hasOwnProperty.call(current.messages, callId)
      ) {
        delete merged[callId];
      }
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeStickyRejectMessage(
  current: ApprovalRecord,
  incoming: ApprovalRecord,
) {
  if (getApprovalDefault(current) === false) {
    return current.stickyRejectMessage;
  }
  return current.stickyRejectMessage ?? incoming.stickyRejectMessage;
}

function omitCallDecisions(
  record: ReturnType<typeof normalizeApprovalRecord>,
  ids: ReadonlySet<string>,
): void {
  record.approved = record.approved.filter((id) => !ids.has(id));
  record.rejected = record.rejected.filter((id) => !ids.has(id));
  if (record.messages) {
    record.messages = Object.fromEntries(
      Object.entries(record.messages).filter(([id]) => !ids.has(id)),
    );
    if (!Object.keys(record.messages).length) delete record.messages;
  }
}

function mergeApprovalRecords(
  current: ApprovalRecord,
  incoming: ApprovalRecord,
  { aggregate = false, preserveCurrentDefault = false } = {},
): ApprovalRecord {
  const currentRecord = normalizeApprovalRecord(current);
  const incomingRecord = normalizeApprovalRecord(incoming);
  // Runtime merges retain trusted current decisions on the same call ID.
  // Public aggregate serialization combines owners without choosing authority.
  if (!aggregate) {
    const currentIds = new Set([
      ...currentRecord.approved,
      ...currentRecord.rejected,
    ]);
    omitCallDecisions(incomingRecord, currentIds);
  }
  if (preserveCurrentDefault && currentRecord.defaultDecision !== undefined) {
    incomingRecord.defaultDecision = currentRecord.defaultDecision;
    delete incomingRecord.stickyRejectMessage;
  }
  const mergedMessages = mergeApprovalMessages(currentRecord, incomingRecord);
  const stickyRejectMessage = mergeStickyRejectMessage(
    currentRecord,
    incomingRecord,
  );
  return {
    ...(currentRecord.defaultDecision !== undefined ||
    incomingRecord.defaultDecision !== undefined
      ? {
          defaultDecision:
            currentRecord.defaultDecision === true ||
            incomingRecord.defaultDecision === true,
        }
      : {}),
    approved: Array.from(
      new Set([...currentRecord.approved, ...incomingRecord.approved]),
    ),
    rejected: Array.from(
      new Set([...currentRecord.rejected, ...incomingRecord.rejected]),
    ),
    ...(mergedMessages ? { messages: mergedMessages } : {}),
    ...(stickyRejectMessage !== undefined ? { stickyRejectMessage } : {}),
  };
}

type RunContextJson = {
  context: any;
  usage: Usage;
  approvals: Record<string, ApprovalRecord>;
  toolInput?: unknown;
};

type SerializedRunContextJson = RunContextJson & {
  hostedMcpApprovals?: Record<string, ApprovalRecord>;
  functionApprovals?: SerializedFunctionApprovals;
  legacyFunctionApprovals?: Record<string, ApprovalRecord>;
  approvalInvocations?: SerializedApprovalInvocations;
};

/**
 * A context object that is passed to the `Runner.run()` method.
 */
export class RunContext<TContext = UnknownContext> {
  /**
   * The context object you passed to the `Runner.run()` method.
   */
  context: TContext;

  /**
   * The usage of the agent run so far. For streamed responses, the usage will be updated in real-time
   */
  usage: Usage;

  /**
   * Structured input for the current agent tool run, when available.
   */
  toolInput?: unknown;

  /**
   * A map of tool names to whether they have been approved.
   */
  #approvals: Map<string, ApprovalRecord>;

  /**
   * Hosted MCP approvals scoped by server label and tool name.
   */
  #hostedMcpApprovals: Map<string, ApprovalRecord>;

  /**
   * Function-tool approvals scoped to the public agent that owns the call.
   */
  #functionApprovalState: FunctionApprovalState;

  /**
   * Canonical invocation fingerprints for per-call approval decisions.
   */
  #approvalInvocations: Map<Agent<any, any>, Map<string, ApprovalInvocation>>;

  /**
   * Non-function per-call decisions scoped to the public agent that owns them.
   */
  #toolApprovalsByAgent: Map<Agent<any, any>, Map<string, ApprovalRecord>>;

  constructor(context: TContext = {} as TContext) {
    this.context = context;
    this.usage = new Usage();
    this.#approvals = new Map();
    this.#hostedMcpApprovals = new Map();
    this.#functionApprovalState = {
      mcpCalls: new Map(),
      approvalsByAgent: new Map(),
      legacyApprovals: new Map(),
    };
    this.#approvalInvocations = new Map();
    this.#toolApprovalsByAgent = new Map();
  }

  /**
   * Creates a child context instance for forked runs.
   * Subclasses should override this to preserve custom instance state safely.
   * @internal
   */
  protected _createFork(): RunContext<TContext> {
    return new RunContext(this.context);
  }

  /**
   * Copies shared runtime state into a child context.
   * @internal
   */
  protected _cloneSharedState<TTarget extends RunContext<TContext>>(
    target: TTarget,
  ): TTarget {
    target.context = this.context;
    target.usage = this.usage;
    target.#approvals = this.#approvals;
    target.#hostedMcpApprovals = this.#hostedMcpApprovals;
    target.#functionApprovalState = this.#functionApprovalState;
    target.#approvalInvocations = this.#approvalInvocations;
    target.#toolApprovalsByAgent = this.#toolApprovalsByAgent;
    return target;
  }

  /**
   * Creates an isolated context copy for transactional RunState restoration.
   * @internal
   */
  _cloneForRunStateDeserialization(): RunContext<TContext> {
    const clone = this._createFork();
    clone.context = this.context;
    clone.usage = this.usage;
    clone.toolInput = this.toolInput;
    clone.#approvals = cloneApprovalMap(this.#approvals);
    clone.#hostedMcpApprovals = cloneApprovalMap(this.#hostedMcpApprovals);
    clone.#functionApprovalState = {
      mcpCalls: new Map(),
      approvalsByAgent: cloneAgentApprovalMap(
        this.#functionApprovalState.approvalsByAgent,
      ),
      legacyApprovals: cloneApprovalMap(
        this.#functionApprovalState.legacyApprovals,
      ),
    };
    clone.#mergeMcpCalls(this);
    clone.#approvalInvocations = new Map(
      [...this.#approvalInvocations].map(([agent, invocations]) => [
        agent,
        new Map(invocations),
      ]),
    );
    clone.#toolApprovalsByAgent = cloneAgentApprovalMap(
      this.#toolApprovalsByAgent,
    );
    return clone;
  }

  /**
   * Replaces approval state after a transactional RunState restoration passes.
   * @internal
   */
  _replaceApprovalState(source: RunContext<TContext>): void {
    this.#approvals.clear();
    for (const [toolName, approval] of source.#approvals) {
      this.#approvals.set(toolName, cloneApprovalRecord(approval));
    }
    this.#hostedMcpApprovals.clear();
    for (const [stateKey, approval] of source.#hostedMcpApprovals) {
      this.#hostedMcpApprovals.set(stateKey, cloneApprovalRecord(approval));
    }
    this.#functionApprovalState.mcpCalls.clear();
    for (const [agent, calls] of source.#functionApprovalState.mcpCalls) {
      this.#functionApprovalState.mcpCalls.set(agent, new Map(calls));
    }
    this.#functionApprovalState.approvalsByAgent.clear();
    for (const [agent, approvals] of source.#functionApprovalState
      .approvalsByAgent) {
      this.#functionApprovalState.approvalsByAgent.set(
        agent,
        cloneApprovalMap(approvals),
      );
    }
    this.#functionApprovalState.legacyApprovals.clear();
    for (const [toolName, approval] of source.#functionApprovalState
      .legacyApprovals) {
      this.#functionApprovalState.legacyApprovals.set(
        toolName,
        cloneApprovalRecord(approval),
      );
    }
    this.#approvalInvocations.clear();
    for (const [agent, invocations] of source.#approvalInvocations) {
      this.#approvalInvocations.set(agent, new Map(invocations));
    }
    this.#toolApprovalsByAgent.clear();
    for (const [agent, approvals] of source.#toolApprovalsByAgent) {
      this.#toolApprovalsByAgent.set(agent, cloneApprovalMap(approvals));
    }
  }

  /**
   * Rebuild per-call approval bindings from serialized RunState data.
   * @internal
   */
  _rebuildApprovalInvocations(
    invocations: SerializedApprovalInvocations,
    agentsByIdentity: ReadonlyMap<string, Agent<any, any>>,
  ): void {
    this.#approvalInvocations = new Map();
    this.#toolApprovalsByAgent = new Map();
    this._mergeApprovalInvocations(invocations, agentsByIdentity);
  }

  /**
   * Merge serialized per-call approval bindings into a live context.
   * @internal
   */
  _mergeApprovalInvocations(
    invocations: SerializedApprovalInvocations,
    agentsByIdentity: ReadonlyMap<string, Agent<any, any>>,
  ): void {
    this._validateApprovalInvocations(invocations, agentsByIdentity);
    for (const {
      agentIdentity,
      invocations: byCallId,
      approvedMcpArguments,
      approvals,
    } of invocations) {
      const agent = agentsByIdentity.get(agentIdentity)!;
      const reviewed = new Map(Object.entries(approvedMcpArguments ?? {}));
      this.#mergeAgentApprovalInvocations(
        agent,
        new Map(
          Object.entries(byCallId).map(([id, fingerprint]) => [
            id,
            { fingerprint, mcpArguments: reviewed.get(id) },
          ]),
        ),
      );
      for (const [toolName, incoming] of Object.entries(approvals)) {
        this.#setToolApprovalRecord(agent, toolName, incoming);
      }
    }
  }

  /**
   * Validate serialized approval-invocation ownership and conflicts without
   * mutating this context.
   * @internal
   */
  _validateApprovalInvocations(
    invocations: SerializedApprovalInvocations,
    agentsByIdentity: ReadonlyMap<string, Agent<any, any>>,
    sharedOwners?: ReadonlySet<string>,
  ): void {
    const seenAgentIdentities = new Set<string>();
    for (const { agentIdentity, invocations: byCallId } of invocations) {
      if (
        !agentsByIdentity.has(agentIdentity) ||
        seenAgentIdentities.has(agentIdentity)
      ) {
        throw new UserError(
          'RunState contains invalid approval invocation ownership for the current agent graph.',
        );
      }
      seenAgentIdentities.add(agentIdentity);
      // Shared decisions keep their live owner. A nested relative ID can
      // refer to a different sibling, whose call IDs are independent.
      if (sharedOwners?.has(agentIdentity)) continue;
      const agent = agentsByIdentity.get(agentIdentity)!;
      for (const [callId, fingerprint] of Object.entries(byCallId)) {
        this._validateAgentApprovalInvocation(agent, callId, fingerprint);
      }
    }
  }

  /**
   * Bind a legacy per-call decision to its serialized approval item.
   * @internal
   */
  _bindLegacyApprovalInvocation(approvalItem: RunToolApprovalItem): void {
    const callId = getToolInvocationCallId(approvalItem.rawItem);
    const agentInvocations = this.#getApprovalInvocations(approvalItem.agent);
    if (!callId || agentInvocations.has(callId)) {
      return;
    }
    const toolName = this.#getApprovalItemToolName(approvalItem);
    const decision = this.isToolApproved({
      toolName,
      callId,
      functionTool: false,
      ...(approvalItem.rawItem.type === 'function_call'
        ? { agent: approvalItem.agent }
        : {}),
    });
    if (decision !== undefined) {
      agentInvocations.set(callId, {
        fingerprint: getToolInvocationFingerprint(
          toolName,
          approvalItem.rawItem,
        ),
      });
      if (approvalItem.rawItem.type !== 'function_call') {
        this.#copyPerCallToolApproval(approvalItem.agent, toolName, callId);
      }
    }
  }

  /** @internal Bind a newly issued request or preserve its original owner on a snapshot. */
  _bindMcpApprovalRequest(
    item: RunToolApprovalItem,
    source?: RunToolApprovalItem,
  ): RunToolApprovalItem {
    if (item.rawItem.type === 'function_call') {
      // Never infer the owner of an older interruption from a reused call ID.
      const binding = source
        ? mcpApprovalRequests.get(source)
        : this._mcpApprovalCalls(item.agent)?.get(item.rawItem.callId)?.binding;
      if (binding) mcpApprovalRequests.set(item, binding);
    }
    return item;
  }

  /** @internal A child can issue a request in a separate runOptions.context. */
  _adoptMcpApprovalRequest(item: RunToolApprovalItem): void {
    const { agent, rawItem } = item;
    const binding = mcpApprovalRequests.get(item);
    if (binding && rawItem.type === 'function_call') {
      this._registerFunctionCall(agent, rawItem.callId, true, binding);
    }
  }

  /** @internal Only a rejection of this exact pending MCP call can follow it across contexts. */
  _getMcpRejection(
    item: RunToolApprovalItem,
  ): { message: string | undefined } | undefined {
    const { agent, rawItem } = item;
    const binding = mcpApprovalRequests.get(item);
    if (!binding || rawItem.type !== 'function_call') return;
    const { callId } = rawItem;
    if (this._mcpApprovalCalls(agent)?.get(callId)?.binding !== binding) return;
    const rejection = this.#resolveToolInvocationApprovalEntries(
      agent,
      this.#getApprovalItemToolName(item),
      rawItem,
    );
    if (rejection?.exact && rejection.decision === false) {
      return {
        message: this.#getRejectionMessageForRejectedCall(
          rejection.entries,
          callId,
        ),
      };
    }
  }

  /** @internal Reuse the binding only when restoring the same approval. */
  _mcpApprovalCalls(
    agent: Agent<any, any>,
  ): ReadonlyMap<string, McpApprovalCall> | undefined {
    return this.#functionApprovalState.mcpCalls.get(agent);
  }

  /** @internal An unrelated context can contain the same agent, call ID and arguments. */
  _registerFunctionCall(
    agent: Agent<any, any>,
    callId: string,
    perCall: boolean,
    binding?: string,
  ): string | undefined {
    const calls = this.#functionApprovalState.mcpCalls;
    const current = calls.get(agent)?.get(callId);
    if (current && current.binding === binding) return;
    if (
      current !== undefined ||
      (perCall && this.#approvalInvocations.get(agent)?.has(callId))
    ) {
      throw new ModelBehaviorError(
        'A local MCP approval requires a fresh tool call ID.',
      );
    }
    if (!perCall) return;
    if (!calls.has(agent)) calls.set(agent, new Map());
    const token = binding ?? randomUUID();
    calls.get(agent)!.set(callId, { binding: token, liveDecision: undefined });
    return token;
  }

  /** @internal Realtime keeps the context, but call IDs belong to one connection. */
  _clearMcpApprovalCalls(
    bindings: ReadonlyMap<string, string>,
    functionCalls: ReadonlyMap<
      Agent<any, any>,
      ReadonlyMap<string, string>
    > = new Map(),
  ): void {
    if (!bindings.size && !functionCalls.size) return;
    const { mcpCalls, approvalsByAgent } = this.#functionApprovalState;
    for (const agent of new Set([
      ...mcpCalls.keys(),
      ...functionCalls.keys(),
    ])) {
      const calls = mcpCalls.get(agent);
      const invocations = this.#approvalInvocations.get(agent);
      const decided = new Set<string>();
      // Revoke only the exact invocation owned by this connection.
      const expire = (id: string, fingerprint: string) => {
        if (invocations?.get(id)?.fingerprint === fingerprint) {
          invocations.delete(id);
          decided.add(id);
        }
      };
      if (calls) {
        for (const [id, call] of calls) {
          const fingerprint = bindings.get(call.binding);
          if (fingerprint === undefined) continue;
          calls.delete(id);
          expire(id, fingerprint);
        }
        if (!calls.size) mcpCalls.delete(agent);
      }
      for (const [id, fingerprint] of functionCalls.get(agent) ?? []) {
        if (!calls?.has(id)) expire(id, fingerprint);
      }
      if (!decided.size) continue;
      if (invocations?.size === 0) this.#approvalInvocations.delete(agent);
      const approvals = approvalsByAgent.get(agent);
      if (!approvals) continue;
      for (const [key, entry] of approvals) {
        const record = normalizeApprovalRecord(entry);
        if (
          !record.approved.some((id) => decided.has(id)) &&
          !record.rejected.some((id) => decided.has(id))
        ) {
          continue;
        }
        omitCallDecisions(record, decided);
        if (
          !record.approved.length &&
          !record.rejected.length &&
          record.defaultDecision === undefined
        ) {
          approvals.delete(key);
        } else {
          approvals.set(key, record);
        }
      }
      if (!approvals.size) approvalsByAgent.delete(agent);
    }
  }

  #mergeMcpCalls(source: RunContext<TContext>): void {
    for (const [agent, invocations] of source.#approvalInvocations) {
      const current = this._mcpApprovalCalls(agent);
      if (!current) continue;
      for (const callId of invocations.keys()) {
        if (
          current.has(callId) &&
          !source._mcpApprovalCalls(agent)?.has(callId)
        ) {
          throw new ModelBehaviorError(
            'A local MCP approval requires a fresh tool call ID.',
          );
        }
      }
    }
    for (const [agent, calls] of source.#functionApprovalState.mcpCalls) {
      for (const [callId, call] of calls) {
        this._registerFunctionCall(agent, callId, true, call.binding);
        const target = this.#functionApprovalState.mcpCalls.get(agent)!;
        if (
          call.liveDecision !== undefined &&
          target.get(callId)?.liveDecision === undefined
        ) {
          target.set(callId, call);
        }
      }
    }
  }

  /** @internal Check a saved decision against its live owner and exact call. */
  _hasApprovalInvocation(
    agent: Agent<any, any>,
    callId: string,
    fingerprint: string,
  ): boolean {
    return (
      this.#approvalInvocations.get(agent)?.get(callId)?.fingerprint ===
      fingerprint
    );
  }

  /**
   * Fail closed when an agent-local call ID with a per-call decision is reused.
   * @internal
   */
  _validateAgentApprovalInvocation(
    agent: Agent<any, any>,
    callId: string,
    fingerprint: string,
  ): void {
    const approvedFingerprint = this.#approvalInvocations
      .get(agent)
      ?.get(callId)?.fingerprint;
    if (
      approvedFingerprint !== undefined &&
      approvedFingerprint !== fingerprint
    ) {
      throw new ModelBehaviorError(
        `Tool call ID ${callId} was reused for a different invocation after an approval decision.`,
      );
    }
  }

  /**
   * Validate a canonical tool invocation before approval lookup or execution.
   * @internal
   */
  _validateToolInvocation(
    agent: Agent<any, any>,
    toolName: string,
    rawItem: ApprovalCapableToolCall,
  ): { callId: string; fingerprint: string } {
    const callId = getToolInvocationCallId(rawItem);
    if (!callId) {
      throw new ModelBehaviorError(
        'Tool invocation is missing a non-empty call ID.',
      );
    }
    const fingerprint = getToolInvocationFingerprint(toolName, rawItem);
    this._validateAgentApprovalInvocation(agent, callId, fingerprint);
    return { callId, fingerprint };
  }

  /**
   * Resolve a decision only when its per-call binding belongs to this agent.
   * Sticky tool-wide decisions remain shared.
   * @internal
   */
  _resolveToolInvocationApproval(
    agent: Agent<any, any>,
    toolName: string,
    rawItem: ApprovalCapableToolCall,
  ): boolean | undefined {
    return this.#resolveToolInvocationApprovalEntries(agent, toolName, rawItem)
      ?.decision;
  }

  #resolveToolInvocationApprovalEntries(
    agent: Agent<any, any>,
    toolName: string,
    rawItem: ApprovalCapableToolCall,
  ) {
    const { callId, fingerprint } = this._validateToolInvocation(
      agent,
      toolName,
      rawItem,
    );
    if (rawItem.type === 'function_call') {
      return this.#resolveFunctionApprovalEntryGroups(
        agent,
        toolName,
        callId,
        this.#approvalInvocations.get(agent)?.get(callId)?.fingerprint ===
          fingerprint,
      );
    }
    const entries = this.#getToolApprovalEntries(toolName, agent);
    if (
      this.#approvalInvocations.get(agent)?.get(callId)?.fingerprint ===
      fingerprint
    ) {
      const exactDecision = this.#resolveExactApprovalEntries(entries, callId);
      if (exactDecision !== undefined) {
        return { decision: exactDecision, entries, exact: true };
      }
    }
    const stickyEntries = getHostedMcpApprovalRequestIdentity(rawItem)
      ? this.#getHostedMcpApprovalEntries(toolName)
      : this.#getApprovalEntries(toolName, false);
    const decision = this.#resolveStickyApprovalEntries(stickyEntries);
    return decision !== undefined
      ? { decision, entries: stickyEntries, exact: false }
      : undefined;
  }

  /**
   * Resolve a rejection message only from the owning per-call binding or a
   * sticky tool-wide rejection.
   * @internal
   */
  _getToolInvocationRejectionMessage(
    agent: Agent<any, any>,
    toolName: string,
    rawItem: ApprovalCapableToolCall,
  ): string | undefined {
    const resolution = this.#resolveToolInvocationApprovalEntries(
      agent,
      toolName,
      rawItem,
    );
    if (resolution?.decision !== false) {
      return undefined;
    }
    return resolution.exact
      ? this.#getRejectionMessageForRejectedCall(
          resolution.entries,
          getToolInvocationCallId(rawItem)!,
        )
      : this.#getStickyRejectionMessage(resolution.entries);
  }

  /**
   * Rebuild the approvals map from a serialized state.
   * @internal
   *
   * @param approvals - The approvals map to rebuild.
   */
  _rebuildApprovals(approvals: Record<string, ApprovalRecord>) {
    this.#approvals = new Map();
    for (const [toolName, approval] of Object.entries(approvals)) {
      this.#setApprovalRecord(toolName, approval);
    }
  }

  /**
   * Merge approvals from a serialized state without discarding existing entries.
   * @internal
   *
   * @param approvals - The approvals map to merge.
   */
  _mergeApprovals(
    approvals: Record<string, ApprovalRecord>,
    preserveCurrentDefault = false,
  ) {
    for (const [toolName, incoming] of Object.entries(approvals)) {
      this.#setApprovalRecord(toolName, incoming, preserveCurrentDefault);
    }
  }

  /** @internal */
  _rebuildHostedMcpApprovals(approvals: Record<string, ApprovalRecord>) {
    this.#hostedMcpApprovals = new Map();
    this._mergeHostedMcpApprovals(approvals);
  }

  /** @internal */
  _mergeHostedMcpApprovals(
    approvals: Record<string, ApprovalRecord>,
    preserveCurrentDefault = false,
  ) {
    for (const [stateKey, incoming] of Object.entries(approvals)) {
      if (!getHostedMcpApprovalIdentityFromStateKey(stateKey)) {
        continue;
      }
      const current = this.#hostedMcpApprovals.get(stateKey);
      this.#hostedMcpApprovals.set(
        stateKey,
        current
          ? mergeApprovalRecords(current, incoming, { preserveCurrentDefault })
          : incoming,
      );
    }
  }

  /**
   * Rebuild owner-scoped function approvals from serialized RunState data.
   * @internal
   */
  _rebuildFunctionApprovals(
    approvals: SerializedFunctionApprovals,
    agentsByIdentity: ReadonlyMap<string, Agent<any, any>>,
  ): void {
    this.#functionApprovalState.approvalsByAgent = new Map();
    this._mergeFunctionApprovals(approvals, agentsByIdentity);
  }

  /**
   * Rebuild legacy function-only approvals from serialized RunState data.
   * @internal
   */
  _rebuildLegacyFunctionApprovals(
    approvals: Record<string, ApprovalRecord>,
  ): void {
    this.#functionApprovalState.legacyApprovals = new Map();
    this._mergeLegacyFunctionApprovals(approvals);
  }

  /**
   * Merge legacy function-only approvals from serialized RunState data.
   * @internal
   */
  _mergeLegacyFunctionApprovals(
    approvals: Record<string, ApprovalRecord>,
    preserveCurrentDefault = false,
  ): void {
    for (const [toolName, incoming] of Object.entries(approvals)) {
      this.#setLegacyFunctionApprovalRecord(
        toolName,
        incoming,
        preserveCurrentDefault,
      );
    }
  }

  /**
   * Retain only legacy approvals proven to belong to enabled function tools.
   * @internal
   */
  _retainLegacyFunctionApprovals(toolNames: ReadonlySet<string>): void {
    for (const toolName of this.#functionApprovalState.legacyApprovals.keys()) {
      if (!toolNames.has(toolName)) {
        this.#functionApprovalState.legacyApprovals.delete(toolName);
      }
    }
  }

  /**
   * Remove migrated function-only keys from the non-function aggregate map.
   * @internal
   */
  _removeMigratedFunctionApprovalsFromAggregate(
    functionToolNames: ReadonlySet<string>,
    exactNonFunctionToolNames: ReadonlySet<string>,
  ): void {
    for (const toolName of functionToolNames) {
      if (!exactNonFunctionToolNames.has(toolName)) {
        this.#approvals.delete(toolName);
      }
    }
  }

  /**
   * Merge owner-scoped function approvals from serialized RunState data.
   * @internal
   */
  _mergeFunctionApprovals(
    approvals: SerializedFunctionApprovals,
    agentsByIdentity: ReadonlyMap<string, Agent<any, any>>,
  ): void {
    this._validateFunctionApprovalOwners(approvals, agentsByIdentity);
    for (const { agentIdentity, approvals: approvalsByTool } of approvals) {
      const agent = agentsByIdentity.get(agentIdentity)!;
      for (const [toolName, incoming] of Object.entries(approvalsByTool)) {
        this.#setFunctionApprovalRecord(agent, toolName, incoming, true);
      }
    }
  }

  /**
   * Validate serialized function-approval owners without mutating this context.
   * @internal
   */
  _validateFunctionApprovalOwners(
    approvals: SerializedFunctionApprovals,
    agentsByIdentity: ReadonlyMap<string, Agent<any, any>>,
  ): void {
    const seenAgentIdentities = new Set<string>();
    for (const { agentIdentity } of approvals) {
      if (
        seenAgentIdentities.has(agentIdentity) ||
        !agentsByIdentity.has(agentIdentity)
      ) {
        throw new UserError(
          'RunState contains invalid function approval ownership for the current agent graph.',
        );
      }
      seenAgentIdentities.add(agentIdentity);
    }
  }

  /**
   * Merge all approval state from another live context.
   * @internal
   */
  _mergeApprovalState(
    source: RunContext<TContext>,
    {
      preserveCurrentDefault = false,
      exactToolNames,
    }: {
      preserveCurrentDefault?: boolean;
      exactToolNames?: ReadonlySet<string>;
    } = {},
  ): void {
    this.#mergeMcpCalls(source);
    this.#mergeLiveApprovalInvocations(source.#approvalInvocations);
    this.#mergeLiveToolApprovals(source.#toolApprovalsByAgent);
    for (const [toolName, incoming] of source.#approvals) {
      // A migrated function key must not overwrite an exact non-function record.
      if (exactToolNames?.has(toolName) && this.#approvals.has(toolName))
        continue;
      this.#setApprovalRecord(toolName, incoming, preserveCurrentDefault);
    }
    for (const [stateKey, incoming] of source.#hostedMcpApprovals) {
      this._mergeHostedMcpApprovals(
        { [stateKey]: incoming },
        preserveCurrentDefault,
      );
    }
    for (const [agent, approvalsByTool] of source.#functionApprovalState
      .approvalsByAgent) {
      for (const [toolName, incoming] of approvalsByTool) {
        this.#setFunctionApprovalRecord(
          agent,
          toolName,
          incoming,
          preserveCurrentDefault,
        );
      }
    }
    for (const [toolName, incoming] of source.#functionApprovalState
      .legacyApprovals) {
      this.#setLegacyFunctionApprovalRecord(
        toolName,
        incoming,
        preserveCurrentDefault,
      );
    }
  }

  /**
   * Moves a legacy function-tool approval to an exact category-aware key.
   * @internal
   */
  _migrateToolApproval(
    agent: Agent<any, any>,
    legacyToolName: string,
    canonicalToolName: string,
    callIds: readonly string[],
    migratePermanentDecision: boolean,
    preserveMovedCallDecisions = false,
  ): void {
    if (legacyToolName === canonicalToolName) {
      return;
    }
    const legacy =
      this.#functionApprovalState.legacyApprovals.get(legacyToolName);
    if (!legacy) {
      return;
    }

    const callIdSet = new Set(callIds);
    const movedApproved =
      legacy.approved === true
        ? migratePermanentDecision
          ? true
          : [...callIdSet].filter(
              (id) =>
                !Array.isArray(legacy.rejected) ||
                !legacy.rejected.includes(id),
            )
        : Array.isArray(legacy.approved)
          ? legacy.approved.filter((callId) => callIdSet.has(callId))
          : [];
    const movedRejected =
      legacy.rejected === true
        ? migratePermanentDecision
          ? true
          : [...callIdSet].filter(
              (id) =>
                !Array.isArray(legacy.approved) ||
                !legacy.approved.includes(id),
            )
        : Array.isArray(legacy.rejected)
          ? legacy.rejected.filter((callId) => callIdSet.has(callId))
          : [];
    let movedMessages = legacy.messages
      ? Object.fromEntries(
          Object.entries(legacy.messages).filter(([callId]) =>
            callIdSet.has(callId),
          ),
        )
      : undefined;
    if (
      legacy.rejected === true &&
      !migratePermanentDecision &&
      legacy.stickyRejectMessage !== undefined
    ) {
      for (const callId of callIdSet) {
        (movedMessages ??= {})[callId] ??= legacy.stickyRejectMessage;
      }
    }
    const moved: ApprovalRecord = {
      approved: movedApproved,
      rejected: movedRejected,
      ...(movedMessages && Object.keys(movedMessages).length > 0
        ? { messages: movedMessages }
        : {}),
      ...(migratePermanentDecision && legacy.stickyRejectMessage !== undefined
        ? { stickyRejectMessage: legacy.stickyRejectMessage }
        : {}),
    };
    const hasMovedDecision =
      moved.approved === true ||
      moved.rejected === true ||
      (Array.isArray(moved.approved) && moved.approved.length > 0) ||
      (Array.isArray(moved.rejected) && moved.rejected.length > 0);
    if (!hasMovedDecision) {
      return;
    }
    this.#setFunctionApprovalRecord(agent, canonicalToolName, moved);

    const remainingApproved =
      legacy.approved === true
        ? migratePermanentDecision
          ? []
          : true
        : Array.isArray(legacy.approved)
          ? legacy.approved.filter(
              (callId) => preserveMovedCallDecisions || !callIdSet.has(callId),
            )
          : [];
    const remainingRejected =
      legacy.rejected === true
        ? migratePermanentDecision
          ? []
          : true
        : Array.isArray(legacy.rejected)
          ? legacy.rejected.filter(
              (callId) => preserveMovedCallDecisions || !callIdSet.has(callId),
            )
          : [];
    const remainingMessages = legacy.messages
      ? Object.fromEntries(
          Object.entries(legacy.messages).filter(
            ([callId]) => preserveMovedCallDecisions || !callIdSet.has(callId),
          ),
        )
      : undefined;
    const remaining: ApprovalRecord = {
      approved: remainingApproved,
      rejected: remainingRejected,
      ...(remainingMessages && Object.keys(remainingMessages).length > 0
        ? { messages: remainingMessages }
        : {}),
      ...(!migratePermanentDecision && legacy.stickyRejectMessage !== undefined
        ? { stickyRejectMessage: legacy.stickyRejectMessage }
        : {}),
    };
    const hasRemainingDecision =
      remaining.approved === true ||
      remaining.rejected === true ||
      (Array.isArray(remaining.approved) && remaining.approved.length > 0) ||
      (Array.isArray(remaining.rejected) && remaining.rejected.length > 0);
    if (hasRemainingDecision) {
      this.#functionApprovalState.legacyApprovals.set(
        legacyToolName,
        remaining,
      );
    } else {
      this.#functionApprovalState.legacyApprovals.delete(legacyToolName);
    }
  }

  /**
   * Retrieve the caller-provided rejection message for a specific tool call.
   *
   * @param toolName - The name of the tool.
   * @param callId - The call ID of the tool invocation.
   * @returns The message string if one was provided, `undefined` otherwise.
   */
  getRejectionMessage(
    toolName: string,
    callId: string,
    options: { functionTool?: boolean } = {},
  ): string | undefined {
    const functionTool = options.functionTool ?? true;
    const includeFunctionState =
      functionTool ||
      getFunctionToolLegacyStateKeyFromStateKey(toolName) !== undefined;
    return this.#getRejectionMessageFromEntries(
      [
        ...this.#getApprovalEntries(toolName, functionTool),
        ...(includeFunctionState
          ? [
              ...this.#getLegacyFunctionApprovalEntries(toolName),
              ...this.#getFunctionApprovalEntries(toolName, functionTool),
            ]
          : []),
      ],
      callId,
    );
  }

  /**
   * Retrieve a rejection message for the agent that owns a function call.
   * @internal
   */
  _getFunctionRejectionMessage(
    toolName: string,
    callId: string,
    agent: Agent<any, any>,
  ): string | undefined {
    const resolution = this.#resolveFunctionApprovalEntryGroups(
      agent,
      toolName,
      callId,
    );
    if (resolution?.decision !== false) {
      return undefined;
    }
    return this.#getRejectionMessageForRejectedCall(resolution.entries, callId);
  }

  /**
   * Serialize public RunContext state using the released aggregate shape.
   */
  toJSON(): RunContextJson {
    return this.#serialize();
  }

  /**
   * Serialize RunContext state with stable function-approval ownership.
   * @internal
   */
  _toJSONForRunState(
    agentIdentityKeys: ReadonlyMap<Agent<any, any>, string>,
  ): SerializedRunContextJson {
    return this.#serialize(agentIdentityKeys);
  }

  #serialize(
    agentIdentityKeys?: ReadonlyMap<Agent<any, any>, string>,
  ): SerializedRunContextJson {
    const approvals = new Map(this.#approvals);
    if (!agentIdentityKeys) {
      for (const [stateKey, incoming] of this.#hostedMcpApprovals) {
        const identity = getHostedMcpApprovalIdentityFromStateKey(stateKey);
        if (!identity?.toolName) {
          continue;
        }
        const current = approvals.get(identity.toolName);
        approvals.set(
          identity.toolName,
          current
            ? mergeApprovalRecords(current, incoming, { aggregate: true })
            : incoming,
        );
      }
      for (const [toolName, incoming] of this.#functionApprovalState
        .legacyApprovals) {
        const current = approvals.get(toolName);
        approvals.set(
          toolName,
          current
            ? mergeApprovalRecords(current, incoming, { aggregate: true })
            : incoming,
        );
      }
      for (const [owner, approvalsByTool] of this.#functionApprovalState
        .approvalsByAgent) {
        for (const [toolName, record] of approvalsByTool) {
          const incoming = this.#effectiveFunctionApproval(owner, record);
          const publicToolName =
            getFunctionToolLegacyStateKeyFromStateKey(toolName) ?? toolName;
          const current = approvals.get(publicToolName);
          approvals.set(
            publicToolName,
            current
              ? mergeApprovalRecords(current, incoming, { aggregate: true })
              : incoming,
          );
        }
      }
    }
    const json: SerializedRunContextJson = {
      context: this.context,
      usage: this.usage,
      approvals: Object.fromEntries(approvals.entries()),
    };
    if (agentIdentityKeys && this.#hostedMcpApprovals.size > 0) {
      json.hostedMcpApprovals = Object.fromEntries(this.#hostedMcpApprovals);
    }
    if (agentIdentityKeys) {
      const functionApprovals: SerializedFunctionApprovals = [];
      for (const [agent, approvalsByTool] of this.#functionApprovalState
        .approvalsByAgent) {
        const agentIdentity = agentIdentityKeys.get(agent);
        if (!agentIdentity) {
          // Nested agent runs share their parent's context. Only persist
          // approvals owned by agents reachable from this RunState graph.
          continue;
        }
        functionApprovals.push({
          agentIdentity,
          approvals: Object.fromEntries(approvalsByTool),
        });
      }
      if (functionApprovals.length > 0) {
        json.functionApprovals = functionApprovals;
      }
      if (this.#functionApprovalState.legacyApprovals.size > 0) {
        json.legacyFunctionApprovals = Object.fromEntries(
          this.#functionApprovalState.legacyApprovals,
        );
      }
      const approvalInvocations: SerializedApprovalInvocations = [];
      const approvalAgents = new Set([
        ...this.#approvalInvocations.keys(),
        ...this.#toolApprovalsByAgent.keys(),
      ]);
      for (const agent of approvalAgents) {
        const invocations =
          this.#approvalInvocations.get(agent) ??
          new Map<string, ApprovalInvocation>();
        const approvalsByTool =
          this.#toolApprovalsByAgent.get(agent) ?? new Map();
        const agentIdentity = agentIdentityKeys.get(agent);
        if (
          agentIdentity &&
          (invocations.size > 0 || approvalsByTool.size > 0)
        ) {
          // Agent policy grants expire on restore. Only tool-level approvals
          // can authorize execution after another checkpoint.
          const calls = this._mcpApprovalCalls(agent);
          const reviewed = new Map<string, string>();
          const fingerprints = new Map<string, string>();
          for (const [id, invocation] of invocations) {
            fingerprints.set(id, invocation.fingerprint);
            if (invocation.mcpArguments !== undefined && !calls?.has(id)) {
              reviewed.set(id, invocation.mcpArguments);
            }
          }
          approvalInvocations.push({
            agentIdentity,
            invocations: Object.fromEntries(fingerprints),
            ...(reviewed.size
              ? { approvedMcpArguments: Object.fromEntries(reviewed) }
              : {}),
            approvals: Object.fromEntries(approvalsByTool),
          });
        }
      }
      json.approvalInvocations = approvalInvocations;
    }
    if (typeof this.toolInput !== 'undefined') {
      json.toolInput = this.toolInput;
    }
    return json;
  }

  #getCallId(approvalItem: RunToolApprovalItem): string {
    const hostedIdentity = getHostedMcpApprovalRequestIdentity(approvalItem);
    if (hostedIdentity?.requestId) {
      return hostedIdentity.requestId;
    }
    if ('callId' in approvalItem.rawItem) {
      return approvalItem.rawItem.callId;
    }

    const providerData = approvalItem.rawItem.providerData as
      { itemId?: string; id?: string } | undefined;
    return (
      approvalItem.rawItem.id ?? providerData?.itemId ?? providerData?.id ?? ''
    );
  }

  /**
   * Check if a tool call has been approved.
   *
   * @param approval - Details about the tool call being evaluated.
   * @returns `true` if the tool call has been approved, `false` if blocked and `undefined` if not yet approved or rejected.
   */
  isToolApproved(approval: {
    toolName: string;
    callId: string;
    /** @internal Whether legacy function-tool aliases should be considered. */
    functionTool?: boolean;
    /** @internal Public agent that owns a function-tool approval. */
    agent?: Agent<any, any>;
  }) {
    const { toolName, callId, functionTool = true, agent } = approval;
    if (agent) {
      return this.#resolveFunctionApprovalEntryGroups(
        agent,
        toolName,
        callId,
        true,
        functionTool,
      )?.decision;
    }

    const includeFunctionState =
      functionTool ||
      getFunctionToolLegacyStateKeyFromStateKey(toolName) !== undefined;
    return this.#resolveApprovalEntries(
      [
        ...this.#getApprovalEntries(toolName, functionTool),
        ...(includeFunctionState
          ? this.#getLegacyFunctionApprovalEntries(toolName)
          : []),
        ...(!agent && includeFunctionState
          ? this.#getFunctionApprovalEntries(toolName, functionTool)
          : []),
      ],
      callId,
    );
  }

  /** @internal */
  _getHostedMcpApprovalStatus(
    approvalItem: RunToolApprovalItem['rawItem'] | RunToolApprovalItem,
  ): boolean | undefined {
    const identity = getHostedMcpApprovalRequestIdentity(approvalItem);
    const stateKey = identity
      ? getHostedMcpApprovalStateKey(identity)
      : undefined;
    if (!identity?.requestId || !stateKey) {
      return undefined;
    }
    return this.#resolveApprovalEntries(
      this.#getHostedMcpApprovalEntries(stateKey),
      identity.requestId,
    );
  }

  /** @internal */
  _getHostedMcpRejectionMessage(
    approvalItem: RunToolApprovalItem['rawItem'] | RunToolApprovalItem,
  ): string | undefined {
    const identity = getHostedMcpApprovalRequestIdentity(approvalItem);
    const stateKey = identity
      ? getHostedMcpApprovalStateKey(identity)
      : undefined;
    if (!identity?.requestId || !stateKey) {
      return undefined;
    }
    return this.#getRejectionMessageFromEntries(
      this.#getHostedMcpApprovalEntries(stateKey),
      identity.requestId,
    );
  }

  #resolveApprovalEntries(
    approvalEntries: readonly ApprovalRecord[],
    callId: string,
  ): boolean | undefined {
    return (
      this.#resolveExactApprovalEntries(approvalEntries, callId) ??
      this.#resolveStickyApprovalEntries(approvalEntries)
    );
  }

  #resolveExactApprovalEntries(
    approvalEntries: readonly ApprovalRecord[],
    callId: string,
  ): boolean | undefined {
    const individualCallApproval = approvalEntries.some((approvalEntry) =>
      Array.isArray(approvalEntry.approved)
        ? approvalEntry.approved.includes(callId)
        : false,
    );
    const individualCallRejection = approvalEntries.some((approvalEntry) =>
      Array.isArray(approvalEntry.rejected)
        ? approvalEntry.rejected.includes(callId)
        : false,
    );

    if (individualCallApproval && individualCallRejection) {
      logger.warn(
        `Tool call ${callId} is both approved and rejected at the same time. Approval takes precedence`,
      );
      return true;
    }

    if (individualCallApproval) {
      return true;
    }

    if (individualCallRejection) {
      return false;
    }

    return undefined;
  }

  #resolveApprovalEntryGroups(
    approvalEntryGroups: readonly (readonly ApprovalRecord[])[],
    callId: string,
    includeExactDecisions = true,
    perCall = false,
  ):
    | { decision: boolean; entries: readonly ApprovalRecord[]; exact: boolean }
    | undefined {
    if (includeExactDecisions) {
      // Legacy records have no issuing agent or MCP invocation binding.
      for (const entries of perCall
        ? approvalEntryGroups.slice(0, 1)
        : approvalEntryGroups) {
        const decision = this.#resolveExactApprovalEntries(entries, callId);
        if (decision !== undefined) {
          return { decision, entries, exact: true };
        }
      }
    }
    for (const entries of approvalEntryGroups) {
      if (perCall) {
        // Never inherit a blanket grant. Still honor a standing rejection.
        if (entries.some((entry) => getApprovalDefault(entry) === false)) {
          return { decision: false, entries, exact: false };
        }
        continue;
      }
      const decision = this.#resolveStickyApprovalEntries(entries);
      if (decision !== undefined) {
        return { decision, entries, exact: false };
      }
    }
    return undefined;
  }

  #resolveFunctionApprovalEntryGroups(
    agent: Agent<any, any>,
    toolName: string,
    callId: string,
    includeExactDecisions = true,
    includeFunctionAliases = false,
  ) {
    const perCall = this._mcpApprovalCalls(agent)?.has(callId);
    return this.#resolveApprovalEntryGroups(
      [
        this.#getFunctionApprovalEntries(
          toolName,
          includeFunctionAliases,
          agent,
        ),
        this.#getLegacyFunctionApprovalEntries(toolName),
      ],
      callId,
      includeExactDecisions &&
        (!perCall ||
          this.#approvalInvocations.get(agent)?.has(callId) === true),
      perCall,
    );
  }

  #resolveStickyApprovalEntries(
    approvalEntries: readonly ApprovalRecord[],
  ): boolean | undefined {
    const hasPermanentApproval = approvalEntries.some(
      (approvalEntry) => getApprovalDefault(approvalEntry) === true,
    );
    const hasPermanentRejection = approvalEntries.some(
      (approvalEntry) => getApprovalDefault(approvalEntry) === false,
    );

    if (hasPermanentApproval && hasPermanentRejection) {
      logger.warn(
        'Tool is permanently approved and rejected at the same time. Approval takes precedence',
      );
      return true;
    }

    if (hasPermanentApproval) {
      return true;
    }

    if (hasPermanentRejection) {
      return false;
    }
    return undefined;
  }

  #getRejectionMessageFromEntries(
    approvalEntries: readonly ApprovalRecord[],
    callId: string,
  ): string | undefined {
    if (this.#resolveExactApprovalEntries(approvalEntries, callId) === true) {
      return undefined;
    }
    return this.#getRejectionMessageForRejectedCall(approvalEntries, callId);
  }

  #getRejectionMessageForRejectedCall(
    approvalEntries: readonly ApprovalRecord[],
    callId: string,
  ): string | undefined {
    for (const approvalEntry of approvalEntries) {
      if (typeof approvalEntry.messages?.[callId] === 'string') {
        return approvalEntry.messages[callId];
      }
    }
    if (
      approvalEntries.some(
        (entry) =>
          Array.isArray(entry.rejected) && entry.rejected.includes(callId),
      )
    ) {
      return undefined;
    }
    return this.#getStickyRejectionMessage(approvalEntries);
  }

  #getStickyRejectionMessage(
    approvalEntries: readonly ApprovalRecord[],
  ): string | undefined {
    for (const approvalEntry of approvalEntries) {
      if (getApprovalDefault(approvalEntry) === false) {
        return approvalEntry.stickyRejectMessage;
      }
    }
    return undefined;
  }

  /**
   * Approve a tool call.
   *
   * @param approvalItem - The tool approval item to approve.
   * @param options - Additional approval behavior options.
   */
  approveTool(
    approvalItem: RunToolApprovalItem,
    { alwaysApprove = false }: { alwaysApprove?: boolean } = {},
  ) {
    const toolName = this.#getApprovalItemStorageKey(
      approvalItem,
      alwaysApprove,
    );
    if (hasUnverifiedMcpArguments(approvalItem)) {
      throw new UserError(
        'Cannot verify the strict MCP tool arguments. Restore the run when the original tool is available, or reject this request.',
      );
    }
    const isFunctionCall = approvalItem.rawItem.type === 'function_call';
    const approvals = isFunctionCall
      ? this.#getFunctionApprovalMap(approvalItem.agent)
      : getHostedMcpApprovalRequestIdentity(approvalItem)
        ? this.#hostedMcpApprovals
        : this.#approvals;
    const approvalKey = this.#getApprovalStorageKey(
      toolName,
      isFunctionCall,
      approvals,
    );
    const callId = this.#getCallId(approvalItem);
    this.#bindApprovalInvocation(
      toolName,
      approvalItem,
      getMcpApprovalArguments(approvalItem),
    );
    if (alwaysApprove) {
      const entry = normalizeApprovalRecord(
        approvals.get(approvalKey) ?? { approved: [], rejected: [] },
      );
      entry.defaultDecision = true;
      delete entry.stickyRejectMessage;
      approvals.set(approvalKey, entry);
    }

    this.#recordPerCallApproval(approvals, approvalKey, callId, true);
    if (isFunctionCall) {
      this.#recordMcpDecision(approvalItem.agent, callId, true);
    } else {
      const scopedApprovals = this.#getToolApprovalMap(approvalItem.agent);
      const scopedKey = this.#getApprovalStorageKey(
        toolName,
        false,
        scopedApprovals,
      );
      this.#recordPerCallApproval(scopedApprovals, scopedKey, callId, true);
    }
  }

  /**
   * Reject a tool call.
   *
   * @param approvalItem - The tool approval item to reject.
   */
  rejectTool(
    approvalItem: RunToolApprovalItem,
    {
      alwaysReject = false,
      message,
    }: { alwaysReject?: boolean; message?: string } = {},
  ) {
    const toolName = this.#getApprovalItemStorageKey(
      approvalItem,
      alwaysReject,
    );
    const isFunctionCall = approvalItem.rawItem.type === 'function_call';
    const approvals = isFunctionCall
      ? this.#getFunctionApprovalMap(approvalItem.agent)
      : getHostedMcpApprovalRequestIdentity(approvalItem)
        ? this.#hostedMcpApprovals
        : this.#approvals;
    const approvalKey = this.#getApprovalStorageKey(
      toolName,
      isFunctionCall,
      approvals,
    );
    const callId = this.#getCallId(approvalItem);
    const hadBoundInvocation = this.#approvalInvocations
      .get(approvalItem.agent)
      ?.has(callId);
    this.#bindApprovalInvocation(toolName, approvalItem);
    if (!alwaysReject && message === undefined && hadBoundInvocation) {
      const exactEntries = isFunctionCall
        ? this.#getFunctionApprovalEntries(toolName, false, approvalItem.agent)
        : this.#getToolApprovalEntries(toolName, approvalItem.agent);
      if (this.#resolveExactApprovalEntries(exactEntries, callId) === false) {
        message = this.#getRejectionMessageForRejectedCall(
          exactEntries,
          callId,
        );
      }
    }
    if (alwaysReject) {
      const entry = normalizeApprovalRecord(
        approvals.get(approvalKey) ?? { approved: [], rejected: [] },
      );
      entry.defaultDecision = false;
      if (message !== undefined) {
        entry.stickyRejectMessage = message;
      } else {
        delete entry.stickyRejectMessage;
      }
      approvals.set(approvalKey, entry);
    }

    this.#recordPerCallApproval(approvals, approvalKey, callId, false, message);
    if (isFunctionCall) {
      this.#recordMcpDecision(approvalItem.agent, callId, false);
    } else {
      const scopedApprovals = this.#getToolApprovalMap(approvalItem.agent);
      const scopedKey = this.#getApprovalStorageKey(
        toolName,
        false,
        scopedApprovals,
      );
      this.#recordPerCallApproval(
        scopedApprovals,
        scopedKey,
        callId,
        false,
        message,
      );
    }
  }

  #recordMcpDecision(
    agent: Agent<any, any>,
    callId: string,
    liveDecision: boolean,
  ): void {
    const calls = this.#functionApprovalState.mcpCalls.get(agent);
    if (!calls) return;
    const current = calls.get(callId);
    if (current) calls.set(callId, { binding: current.binding, liveDecision });
  }

  #recordPerCallApproval(
    approvals: Map<string, ApprovalRecord>,
    approvalKey: string,
    callId: string,
    approved: boolean,
    message?: string,
  ): void {
    const approvalEntry = normalizeApprovalRecord(
      approvals.get(approvalKey) ?? {
        approved: [],
        rejected: [],
      },
    );
    const opposite = approved ? approvalEntry.rejected : approvalEntry.approved;
    const oppositeIndex = opposite.indexOf(callId);
    if (oppositeIndex !== -1) {
      opposite.splice(oppositeIndex, 1);
    }
    const decisions = approved
      ? approvalEntry.approved
      : approvalEntry.rejected;
    if (!decisions.includes(callId)) {
      decisions.push(callId);
    }
    if (approved || message === undefined) {
      if (approvalEntry.messages) {
        delete approvalEntry.messages[callId];
        if (Object.keys(approvalEntry.messages).length === 0) {
          delete approvalEntry.messages;
        }
      }
    } else if (message !== undefined) {
      approvalEntry.messages = approvalEntry.messages ?? {};
      approvalEntry.messages[callId] = message;
    }
    approvals.set(approvalKey, approvalEntry);
  }

  /** @internal Only the exact invocation can constrain a local MCP dispatch. */
  _approvedMcpArguments(
    agent: Agent<any, any>,
    callId: string,
  ): string | undefined {
    return this.#approvalInvocations.get(agent)?.get(callId)?.mcpArguments;
  }

  #bindApprovalInvocation(
    toolName: string,
    approvalItem: RunToolApprovalItem,
    mcpArguments?: string,
  ): void {
    const { callId, fingerprint } = this._validateToolInvocation(
      approvalItem.agent,
      toolName,
      approvalItem.rawItem,
    );
    this.#getApprovalInvocations(approvalItem.agent).set(callId, {
      fingerprint,
      mcpArguments,
    });
  }

  #getApprovalInvocations(
    agent: Agent<any, any>,
  ): Map<string, ApprovalInvocation> {
    const existing = this.#approvalInvocations.get(agent);
    if (existing) {
      return existing;
    }
    const invocations = new Map<string, ApprovalInvocation>();
    this.#approvalInvocations.set(agent, invocations);
    return invocations;
  }

  #mergeAgentApprovalInvocations(
    agent: Agent<any, any>,
    incoming: ReadonlyMap<string, ApprovalInvocation>,
  ): void {
    for (const [callId, invocation] of incoming) {
      this._validateAgentApprovalInvocation(
        agent,
        callId,
        invocation.fingerprint,
      );
      const current = this.#getApprovalInvocations(agent);
      const reviewed = current.get(callId)?.mcpArguments;
      if (
        reviewed !== undefined &&
        invocation.mcpArguments !== undefined &&
        reviewed !== invocation.mcpArguments
      ) {
        throw new UserError(
          'Conflicting approved MCP arguments for the same invocation.',
        );
      }
      if (reviewed === undefined) current.set(callId, invocation);
    }
  }

  #mergeLiveApprovalInvocations(
    incoming: ReadonlyMap<
      Agent<any, any>,
      ReadonlyMap<string, ApprovalInvocation>
    >,
  ): void {
    for (const [agent, invocations] of incoming) {
      this.#mergeAgentApprovalInvocations(agent, invocations);
    }
  }

  #mergeLiveToolApprovals(
    incoming: ReadonlyMap<Agent<any, any>, ReadonlyMap<string, ApprovalRecord>>,
  ): void {
    for (const [agent, approvalsByTool] of incoming) {
      for (const [toolName, approval] of approvalsByTool) {
        this.#setToolApprovalRecord(agent, toolName, approval);
      }
    }
  }

  /**
   * Creates a child context that shares approvals and usage, with tool input set.
   * @internal
   */
  _forkWithToolInput(toolInput: unknown): RunContext<TContext> {
    const fork = this._cloneSharedState(this._createFork());
    fork.toolInput = toolInput;
    return fork;
  }

  /**
   * Creates a child context that shares approvals and usage, without tool input.
   * @internal
   */
  _forkWithoutToolInput(): RunContext<TContext> {
    const fork = this._cloneSharedState(this._createFork());
    fork.toolInput = undefined;
    return fork;
  }

  #getApprovalEntries(
    toolName: string,
    includeFunctionAliases: boolean,
  ): ApprovalRecord[] {
    return getApprovalToolNameCandidates(toolName, includeFunctionAliases)
      .map((candidate) => this.#approvals.get(candidate))
      .filter((approval): approval is ApprovalRecord => approval !== undefined);
  }

  #getToolApprovalEntries(
    toolName: string,
    agent: Agent<any, any>,
  ): ApprovalRecord[] {
    const approvalsByTool = this.#toolApprovalsByAgent.get(agent);
    if (!approvalsByTool) {
      return [];
    }
    return getApprovalToolNameCandidates(toolName, false)
      .map((candidate) => approvalsByTool.get(candidate))
      .filter((approval): approval is ApprovalRecord => approval !== undefined);
  }

  #getHostedMcpApprovalEntries(stateKey: string): ApprovalRecord[] {
    const approval = this.#hostedMcpApprovals.get(stateKey);
    return approval ? [approval] : [];
  }

  #getToolApprovalMap(agent: Agent<any, any>): Map<string, ApprovalRecord> {
    const existing = this.#toolApprovalsByAgent.get(agent);
    if (existing) {
      return existing;
    }
    const approvals = new Map<string, ApprovalRecord>();
    this.#toolApprovalsByAgent.set(agent, approvals);
    return approvals;
  }

  #copyPerCallToolApproval(
    agent: Agent<any, any>,
    toolName: string,
    callId: string,
  ): void {
    const sourceEntries = this.#getApprovalEntries(toolName, false);
    const approved = sourceEntries.some(
      (entry) =>
        Array.isArray(entry.approved) && entry.approved.includes(callId),
    );
    const rejected = sourceEntries.some(
      (entry) =>
        Array.isArray(entry.rejected) && entry.rejected.includes(callId),
    );
    if (!approved && !rejected) {
      return;
    }
    const approvals = this.#getToolApprovalMap(agent);
    const approvalKey = this.#getApprovalStorageKey(toolName, false, approvals);
    if (approved) {
      this.#recordPerCallApproval(approvals, approvalKey, callId, true);
    }
    if (rejected) {
      this.#recordPerCallApproval(
        approvals,
        approvalKey,
        callId,
        false,
        this.#getRejectionMessageFromEntries(sourceEntries, callId),
      );
    }
  }

  // Check at lookup time. An older checkpoint may have added an approval
  // before a later restore registered an MCP binding for the same call ID.
  #effectiveFunctionApproval(
    owner: Agent<any, any>,
    record: ApprovalRecord,
  ): ApprovalRecord {
    const calls = this._mcpApprovalCalls(owner);
    if (!calls || !Array.isArray(record.approved)) return record;
    return {
      ...record,
      approved: record.approved.filter((id) => {
        const call = calls.get(id);
        return !call || call.liveDecision === true;
      }),
    };
  }

  #getFunctionApprovalEntries(
    toolName: string,
    includeFunctionAliases: boolean,
    agent?: Agent<any, any>,
  ): ApprovalRecord[] {
    const candidates = getApprovalToolNameCandidates(
      toolName,
      includeFunctionAliases,
    );
    const byAgent = this.#functionApprovalState.approvalsByAgent;
    const owners = agent ? [agent] : [...byAgent.keys()];
    return owners.flatMap((owner) => {
      const approvals = byAgent.get(owner);
      if (!approvals) return [];
      return candidates.flatMap((key) => {
        const record = approvals.get(key);
        return record ? [this.#effectiveFunctionApproval(owner, record)] : [];
      });
    });
  }

  #getLegacyFunctionApprovalEntries(toolName: string): ApprovalRecord[] {
    const legacyToolName =
      getFunctionToolLegacyStateKeyFromStateKey(toolName) ?? toolName;
    return getApprovalToolNameCandidates(legacyToolName, true)
      .map((candidate) =>
        this.#functionApprovalState.legacyApprovals.get(candidate),
      )
      .filter((approval): approval is ApprovalRecord => approval !== undefined);
  }

  #getFunctionApprovalMap(agent: Agent<any, any>): Map<string, ApprovalRecord> {
    const existing = this.#functionApprovalState.approvalsByAgent.get(agent);
    if (existing) {
      return existing;
    }
    const approvals = new Map<string, ApprovalRecord>();
    this.#functionApprovalState.approvalsByAgent.set(agent, approvals);
    return approvals;
  }

  #getApprovalItemToolName(approvalItem: RunToolApprovalItem): string {
    const fallbackName =
      approvalItem.toolName ?? (approvalItem.rawItem as any).name;
    if (approvalItem.rawItem.type !== 'function_call') {
      return fallbackName;
    }
    return (
      approvalItem.functionToolStateKey ??
      getFunctionToolStateKeyForCall(approvalItem.rawItem, fallbackName) ??
      fallbackName
    );
  }

  #getApprovalItemStorageKey(
    approvalItem: RunToolApprovalItem,
    persistent: boolean,
  ): string {
    if (!isCurrentRealtimeApproval(this, approvalItem)) {
      throw new UserError(
        'Use an approval request from the current realtime connection.',
      );
    }
    const issued = mcpApprovalRequests.get(approvalItem);
    const current =
      approvalItem.rawItem.type === 'function_call'
        ? this._mcpApprovalCalls(approvalItem.agent)?.get(
            approvalItem.rawItem.callId,
          )?.binding
        : undefined;
    if (persistent && (current || issued)) {
      throw new UserError(
        'This MCP tool requires a per-call decision. Omit alwaysApprove and alwaysReject.',
      );
    }
    if (issued !== current) {
      throw new UserError(
        'Use the per-call MCP approval request from the current run.',
      );
    }
    const hostedIdentity = getHostedMcpApprovalRequestIdentity(approvalItem);
    if (!hostedIdentity) {
      if (approvalItem.rawItem.type === 'hosted_tool_call' && persistent) {
        throw new UserError(
          'Persistent hosted approval decisions require valid MCP approval request provider data.',
        );
      }
      return this.#getApprovalItemToolName(approvalItem);
    }
    if (!hostedIdentity.requestId) {
      throw new UserError(
        'Hosted MCP approval decisions require a non-empty request id.',
      );
    }
    if (!hostedIdentity.serverLabel || !hostedIdentity.toolName) {
      throw new UserError(
        'Hosted MCP approval decisions require a non-empty server label and tool name.',
      );
    }
    return getHostedMcpApprovalStateKey(hostedIdentity)!;
  }

  #getApprovalStorageKey(
    toolName: string,
    includeFunctionAliases: boolean,
    approvals: ReadonlyMap<string, ApprovalRecord> = this.#approvals,
  ): string {
    return (
      getApprovalToolNameCandidates(toolName, includeFunctionAliases).find(
        (candidate) => approvals.has(candidate),
      ) ?? toolName
    );
  }

  #setFunctionApprovalRecord(
    agent: Agent<any, any>,
    toolName: string,
    incoming: ApprovalRecord,
    preserveCurrentDefault = false,
  ): void {
    const approvalsByTool = this.#getFunctionApprovalMap(agent);
    const current = approvalsByTool.get(toolName);
    // Only an effective decision takes precedence over an incoming rejection.
    approvalsByTool.set(
      toolName,
      current
        ? mergeApprovalRecords(
            this.#effectiveFunctionApproval(agent, current),
            incoming,
            { preserveCurrentDefault },
          )
        : incoming,
    );
  }

  #setToolApprovalRecord(
    agent: Agent<any, any>,
    toolName: string,
    incoming: ApprovalRecord,
  ): void {
    const approvalsByTool = this.#getToolApprovalMap(agent);
    const current = approvalsByTool.get(toolName);
    approvalsByTool.set(
      toolName,
      current ? mergeApprovalRecords(current, incoming) : incoming,
    );
  }

  #setLegacyFunctionApprovalRecord(
    toolName: string,
    incoming: ApprovalRecord,
    preserveCurrentDefault = false,
  ): void {
    const current = this.#functionApprovalState.legacyApprovals.get(toolName);
    this.#functionApprovalState.legacyApprovals.set(
      toolName,
      current
        ? mergeApprovalRecords(current, incoming, { preserveCurrentDefault })
        : incoming,
    );
  }

  #setApprovalRecord(
    toolName: string,
    incoming: ApprovalRecord,
    preserveCurrentDefault = false,
  ): void {
    const candidates = getApprovalToolNameCandidates(toolName, false);
    const existingEntries = candidates
      .map((candidate) => this.#approvals.get(candidate))
      .filter((approval): approval is ApprovalRecord => approval !== undefined);
    const mergedExisting = existingEntries.reduce<ApprovalRecord | undefined>(
      (current, approval) =>
        current ? mergeApprovalRecords(current, approval) : approval,
      undefined,
    );
    const merged = mergedExisting
      ? mergeApprovalRecords(mergedExisting, incoming, {
          preserveCurrentDefault,
        })
      : incoming;
    const targetKey =
      candidates.find((candidate) => this.#approvals.has(candidate)) ??
      toolName;

    this.#approvals.set(targetKey, merged);
    for (const candidate of candidates) {
      if (candidate !== targetKey) {
        this.#approvals.delete(candidate);
      }
    }
  }
}
