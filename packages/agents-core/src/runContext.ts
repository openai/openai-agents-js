import {
  AsyncLocalStorage,
  isBrowserEnvironment,
  randomUUID,
} from '@openai/agents-core/_shims';
import type { Agent } from './agent';
import { ModelBehaviorError, UserError } from './errors';
import { RunToolApprovalItem } from './items';
import { MemoryCheckpointError } from './runStateIdentity';
import { ambiguousApprovals } from './utils/approvalError';
/** @internal */
export { isAmbiguousApprovalError } from './utils/approvalError';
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
  defaultApprovalCallId?: string;
  // A grant for future work does not decide a pending parent or child.
  defaultExclusions?: string[];
  // Only decisions issued for an unadmitted child belong to that branch.
  heldApprovals?: {
    callId: string;
    owners?: {
      path: string;
      standing?: boolean;
      vetoRevision?: string;
      rejected?: boolean;
      message?: string;
    }[];
  }[];
  // An admitted child cannot answer a peer that was already waiting.
  deferredDefault?: {
    callId: string;
    receivers?: string[];
    vetoRevision?: string;
  };
  // Until its recipient is admitted, a child's standing grant shadows
  // an existing default only in that branch.
  beforeAdmission?: {
    pending: string[];
    vetoRevision?: string;
    decision?: boolean;
    origin?: string;
    message?: string;
  };
};

// A repeated veto is still a new decision. Keep revision markers out of
// snapshots and track each call independently from the sticky default.
const stickyDecision = Symbol();
const decisionRevisions = new WeakMap<
  ApprovalRecord,
  Map<string | symbol, symbol>
>();

function markDecision(
  previous: ApprovalRecord | undefined,
  record: ApprovalRecord,
  key: string | symbol,
) {
  const revisions = new Map(previous && decisionRevisions.get(previous));
  revisions.set(
    key,
    key === stickyDecision && record.defaultDecision === false
      ? Symbol(randomUUID())
      : Symbol(),
  );
  decisionRevisions.set(record, revisions);
}

function inheritDecisionRevisions<T extends ApprovalRecord>(
  record: ApprovalRecord,
  copy: T,
): T {
  const revisions = decisionRevisions.get(record);
  if (revisions) decisionRevisions.set(copy, revisions);
  return copy;
}

function cloneApprovalRecord(record: ApprovalRecord): ApprovalRecord {
  const copy = {
    ...(record.defaultExclusions && {
      defaultExclusions: [...record.defaultExclusions],
    }),
    ...(record.heldApprovals && { heldApprovals: [...record.heldApprovals] }),
    ...(record.deferredDefault && { deferredDefault: record.deferredDefault }),
    ...(record.beforeAdmission && { beforeAdmission: record.beforeAdmission }),
    ...(record.defaultApprovalCallId !== undefined && {
      defaultApprovalCallId: record.defaultApprovalCallId,
    }),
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
  return inheritDecisionRevisions(record, copy);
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

type SerializedApprovalInvocations = Array<{
  agentIdentity: string;
  invocations: Record<string, string>;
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
  // A pending default can return only to the original application receiver.
  // The identity is shared by input forks and never restored from JSON.
  receiverId?: string;
  // Tool-input forks share decisions. Private restoration clones do not.
  revision?: symbol;
  // A structured input fork shares the parent's callback scope.
  executingCalls?: Map<
    symbol,
    {
      entries: CallInspection[];
      view: RunContext<any>;
      boundary?: () => RunContext<any> | undefined;
      suspended?: boolean;
    }
  >;
  sources?: {
    caller: RunContext<any>;
    baseline: RunContext<any>;
    withheld?: RunToolApprovalItem[];
    receiving?: string;
    revision?: symbol;
  }[];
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
  return inheritDecisionRevisions(record, {
    ...record,
    ...(defaultDecision !== undefined ? { defaultDecision } : {}),
    approved: Array.isArray(record.approved) ? record.approved : [],
    rejected: Array.isArray(record.rejected) ? record.rejected : [],
  });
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

// A later blanket veto leaves individual approvals intact, but a child
// must not promote an older grant again when its peers finish. The owner
// arrays may still be shared with another saved or live view.
function revokePendingDefaults(record: ApprovalRecord, vetoRevision?: string) {
  if (!vetoRevision || record.deferredDefault?.vetoRevision !== vetoRevision)
    delete record.deferredDefault;
  if (!record.heldApprovals) return;
  record.heldApprovals = record.heldApprovals.map((grant) =>
    grant.owners?.some((owner) => owner.standing)
      ? {
          ...grant,
          owners: grant.owners.map((owner) =>
            owner.standing &&
            (!vetoRevision || owner.vetoRevision !== vetoRevision)
              ? { ...owner, standing: false }
              : owner,
          ),
        }
      : grant,
  );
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
  // A saved grant already accounts for the displaced caller veto. A
  // later veto, even if its text is identical, has a different revision.
  const displaced = incomingRecord.beforeAdmission?.vetoRevision;
  if (
    !aggregate &&
    displaced &&
    currentRecord.defaultDecision === false &&
    decisionRevisions.get(current)?.get(stickyDecision)?.description ===
      displaced
  ) {
    delete currentRecord.defaultDecision;
    delete currentRecord.stickyRejectMessage;
  }
  const vetoRevision =
    currentRecord.defaultDecision === false
      ? decisionRevisions.get(current)?.get(stickyDecision)?.description
      : undefined;
  if (!aggregate && currentRecord.defaultDecision === false)
    revokePendingDefaults(incomingRecord, vetoRevision);
  if (preserveCurrentDefault && currentRecord.defaultDecision !== undefined) {
    incomingRecord.defaultDecision = currentRecord.defaultDecision;
    delete incomingRecord.stickyRejectMessage;
  }
  const mergedMessages = mergeApprovalMessages(currentRecord, incomingRecord);
  const stickyRejectMessage = mergeStickyRejectMessage(
    currentRecord,
    incomingRecord,
  );
  const approved = [
    ...new Set([...currentRecord.approved, ...incomingRecord.approved]),
  ];
  const merged: ApprovalRecord = {
    ...(currentRecord.defaultDecision !== undefined ||
    incomingRecord.defaultDecision !== undefined
      ? {
          defaultDecision:
            currentRecord.defaultDecision === true ||
            incomingRecord.defaultDecision === true,
        }
      : {}),
    approved,
    rejected: Array.from(
      new Set([...currentRecord.rejected, ...incomingRecord.rejected]),
    ),
    ...(mergedMessages ? { messages: mergedMessages } : {}),
    ...(stickyRejectMessage !== undefined ? { stickyRejectMessage } : {}),
  };
  const held = [
    ...new Set([...approved, ...(merged.rejected as string[])]),
  ].flatMap(
    (id) =>
      (currentRecord.approved.includes(id) ||
      currentRecord.rejected.includes(id)
        ? currentRecord
        : incomingRecord
      ).heldApprovals?.filter((entry) => entry.callId === id) ?? [],
  );
  if (held.length) merged.heldApprovals = held;
  if (currentRecord.defaultExclusions || incomingRecord.defaultExclusions) {
    merged.defaultExclusions = [
      ...new Set([
        ...(currentRecord.defaultExclusions ?? []),
        ...(incomingRecord.defaultExclusions ?? []),
      ]),
    ];
  }
  const deferred =
    currentRecord.deferredDefault ?? incomingRecord.deferredDefault;
  if (
    deferred &&
    (merged.defaultDecision === undefined ||
      (vetoRevision && deferred.vetoRevision === vetoRevision))
  )
    merged.deferredDefault = deferred;
  // A different resume can publish this record while another state still
  // watches the caller. Keep the revision of each winning decision, even
  // when its value repeats an earlier approval or rejection.
  if (merged.defaultDecision === true) {
    const source =
      currentRecord.defaultDecision === true ? currentRecord : incomingRecord;
    if (source.beforeAdmission) merged.beforeAdmission = source.beforeAdmission;
    if (source.defaultApprovalCallId !== undefined)
      merged.defaultApprovalCallId = source.defaultApprovalCallId;
  }
  // Per-agent local records identify the source of a tool-wide default
  // without granting a second standing decision themselves.
  if (merged.defaultDecision === undefined) {
    const origin =
      currentRecord.defaultApprovalCallId ??
      incomingRecord.defaultApprovalCallId;
    if (origin !== undefined) merged.defaultApprovalCallId = origin;
    // Local owner records carry the pending occurrences even though only
    // the tool-wide record has a default. An unrelated edit must not erase them.
    const prior =
      currentRecord.beforeAdmission ?? incomingRecord.beforeAdmission;
    if (prior) merged.beforeAdmission = prior;
  }
  const left = decisionRevisions.get(current);
  const right = decisionRevisions.get(incoming);
  if (!aggregate && (left || right)) {
    const revisions = new Map<string | symbol, symbol>();
    for (const [record, source] of [
      [incomingRecord, right],
      [currentRecord, left],
    ] as const) {
      if (!source) continue;
      for (const id of [...record.approved, ...record.rejected]) {
        const revision = source.get(id);
        if (revision) revisions.set(id, revision);
      }
    }
    const sticky = (
      currentRecord.defaultDecision === merged.defaultDecision ? left : right
    )?.get(stickyDecision);
    if (merged.defaultDecision !== undefined && sticky)
      revisions.set(stickyDecision, sticky);
    if (revisions.size) decisionRevisions.set(merged, revisions);
  }
  return merged;
}

// A pending resume has two live decision sources. Only import edits made
// on the caller since the last sync. Replaying the entire original context
// would put its earlier decisions ahead of a newer RunState.reject().
function applyApprovalEdits(
  target: Map<string, ApprovalRecord>,
  current: ReadonlyMap<string, ApprovalRecord>,
  baseline: ReadonlyMap<string, ApprovalRecord> | undefined,
) {
  for (const [key, record] of current) {
    const edits = normalizeApprovalRecord(cloneApprovalRecord(record));
    const prior = baseline?.get(key);
    if (prior) {
      const old = normalizeApprovalRecord(prior);
      // A different paused run may have withdrawn a caller rejection.
      // Drop only the copy we originally imported. A repeated rejection
      // (even one with identical text) has its own revision and must win.
      const pending = target.get(key);
      if (pending) {
        const seen = decisionRevisions.get(prior);
        const same = (id: string | symbol) =>
          seen?.has(id) &&
          seen.get(id) === decisionRevisions.get(pending)?.get(id);
        const retired = old.rejected.filter(
          (id) =>
            same(id) &&
            !edits.rejected.includes(id) &&
            !edits.approved.includes(id),
        );
        const retireDefault =
          old.defaultDecision === false &&
          edits.defaultDecision === undefined &&
          same(stickyDecision);
        if (retired.length || retireDefault) {
          const retained = normalizeApprovalRecord(
            cloneApprovalRecord(pending),
          );
          if (retired.length) omitCallDecisions(retained, new Set(retired));
          if (retireDefault) {
            delete retained.defaultDecision;
            delete retained.stickyRejectMessage;
          }
          target.set(key, retained);
        }
      }
      const changed = (id: string | symbol) => {
        const revision = decisionRevisions.get(record)?.get(id);
        return (
          revision !== undefined &&
          revision !== decisionRevisions.get(prior)?.get(id)
        );
      };
      edits.approved = edits.approved.filter(
        (id) => changed(id) || !old.approved.includes(id),
      );
      const unchanged = new Set(
        old.rejected.filter(
          (id) =>
            !changed(id) &&
            old.messages?.[id] === edits.messages?.[id] &&
            edits.rejected.includes(id),
        ),
      );
      omitCallDecisions(edits, unchanged);
      if (
        !changed(stickyDecision) &&
        edits.defaultDecision === old.defaultDecision &&
        edits.stickyRejectMessage === old.stickyRejectMessage
      ) {
        delete edits.defaultDecision;
        delete edits.stickyRejectMessage;
      }
    }
    if (
      !edits.approved.length &&
      !edits.rejected.length &&
      edits.defaultDecision === undefined
    )
      continue;
    const pending = target.get(key);
    target.set(
      key,
      pending
        ? mergeApprovalRecords(edits, pending, { preserveCurrentDefault: true })
        : edits,
    );
  }
}

type CallInspection = {
  functionTool: boolean;
  callId: string;
  toolName: string;
  decision: () => boolean | undefined;
  rejection: () => string | undefined;
};

// Only an opaque key travels with async work. The caller drops the callbacks
// as soon as the policy, handler or finalizer returns, even on failure.
const inspectionScope = new AsyncLocalStorage<symbol>();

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
  /** @internal Path of this private view in the pending invocation tree. */
  _approvalPath?: string;

  /** @internal Decisions waiting outside this relay, for this invocation only. */
  _approvalPeers?: RunToolApprovalItem[];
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
  #approvalInvocations: Map<Agent<any, any>, Map<string, string>>;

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
    // A tool-input fork shares decisions with the source. Keep the
    // invocation that owns them even when restore skips parent merging.
    target._approvalPath = this._approvalPath;
    target._approvalPeers = this._approvalPeers;
    target.#toolApprovalsByAgent = this.#toolApprovalsByAgent;
    return target;
  }

  /**
   * Creates an isolated context copy for transactional RunState restoration.
   * @internal
   */
  _cloneForRunStateDeserialization(options?: {
    forAgentTool?: boolean;
  }): RunContext<TContext> {
    const clone = this._createFork();
    // Child preflight must see the same receiver as the eventual tool.
    // Keep its decisions private across the nested deserialization copy.
    clone.#applicationCaller = options?.forAgentTool
      ? this._applicationContext()
      : this.#applicationCaller;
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
    this.#functionApprovalState.revision = Symbol();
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
      approvals,
    } of invocations) {
      const agent = agentsByIdentity.get(agentIdentity)!;
      this.#mergeAgentApprovalInvocations(
        agent,
        new Map(Object.entries(byCallId)),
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
      agentInvocations.set(
        callId,
        getToolInvocationFingerprint(toolName, approvalItem.rawItem),
      );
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
    // A sibling can publish staged decisions while this request is still pending.
    calls.get(agent)!.set(callId, { binding: token, liveDecision: undefined });
    this.#functionApprovalState.revision = Symbol();
    return token;
  }

  /** @internal Realtime keeps the context, but call IDs belong to one connection. */
  _clearMcpApprovalCalls(bindings: ReadonlyMap<string, string>): void {
    if (!bindings.size) return;
    const { mcpCalls, approvalsByAgent } = this.#functionApprovalState;
    for (const [agent, calls] of mcpCalls) {
      const invocations = this.#approvalInvocations.get(agent);
      const decided = new Set<string>();
      for (const [id, call] of calls) {
        const fingerprint = bindings.get(call.binding);
        if (fingerprint === undefined) continue;
        calls.delete(id);
        // A pending call can share an ID with a non-function decision.
        if (invocations?.get(id) === fingerprint) {
          invocations.delete(id);
          decided.add(id);
        }
      }
      if (!calls.size) mcpCalls.delete(agent);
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
      ?.get(callId);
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
    this._syncCallerApprovals();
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
        this.#approvalInvocations.get(agent)?.get(callId) === fingerprint,
      );
    }
    const entries = this.#getToolApprovalEntries(toolName, agent);
    if (this.#approvalInvocations.get(agent)?.get(callId) === fingerprint) {
      const exactDecision = this.#resolveExactApprovalEntries(entries, callId);
      if (exactDecision !== undefined) {
        return { decision: exactDecision, entries, exact: true };
      }
    }
    const stickyEntries = getHostedMcpApprovalRequestIdentity(rawItem)
      ? this.#getHostedMcpApprovalEntries(toolName)
      : this.#getApprovalEntries(toolName, false);
    const decision = this.#resolveStickyApprovalEntries(
      stickyEntries,
      callId,
      entries,
    );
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
  _mergeApprovals(approvals: Record<string, ApprovalRecord>) {
    for (const [toolName, incoming] of Object.entries(approvals)) {
      this.#setApprovalRecord(toolName, incoming);
    }
  }

  /** @internal */
  _rebuildHostedMcpApprovals(approvals: Record<string, ApprovalRecord>) {
    this.#hostedMcpApprovals = new Map();
    this._mergeHostedMcpApprovals(approvals);
  }

  /** @internal */
  _mergeHostedMcpApprovals(approvals: Record<string, ApprovalRecord>) {
    for (const [stateKey, incoming] of Object.entries(approvals)) {
      if (!getHostedMcpApprovalIdentityFromStateKey(stateKey)) {
        continue;
      }
      const current = this.#hostedMcpApprovals.get(stateKey);
      this.#hostedMcpApprovals.set(
        stateKey,
        current ? mergeApprovalRecords(current, incoming) : incoming,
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
  ): void {
    for (const [toolName, incoming] of Object.entries(approvals)) {
      this.#setLegacyFunctionApprovalRecord(toolName, incoming);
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

  #tracksDecisionsOf(source: RunContext<TContext>): boolean {
    return (
      this.#functionApprovalState === source.#functionApprovalState ||
      !!this.#functionApprovalState.sources?.some(({ caller }) =>
        caller.#tracksDecisionsOf(source),
      )
    );
  }

  /** @internal Tool-input forks share decisions even though the wrappers differ. */
  _sharesApprovalState(other: RunContext<TContext>): boolean {
    return this.#functionApprovalState === other.#functionApprovalState;
  }

  // Nested preparation and structured input can introduce additional
  // views between a callback and the filtered parent.
  #collectWithheld(items: Set<RunToolApprovalItem>) {
    for (const source of this.#functionApprovalState.sources ?? []) {
      for (const item of source.withheld ?? []) items.add(item);
      source.caller.#collectWithheld(items);
    }
  }

  /** @internal A per-call filter is a read view. Record the actual local
   * decision on the owning run, without publishing a private checkpoint. */
  _localDecisionOwner(): RunContext<TContext> {
    const source = this.#functionApprovalState.sources?.find(
      ({ withheld }) => withheld,
    );
    return source ? source.caller._localDecisionOwner() : this;
  }

  /** @internal */
  _withFunctionCalls<T>(
    agent: Agent<any, any>,
    calls: { toolName: string; callId: string }[],
    work: (suspend: () => () => void) => Promise<T>,
  ): Promise<T> {
    return this.#inspectCalls(
      calls.map(({ toolName, callId }) => ({
        functionTool: true,
        toolName,
        callId,
        decision: () =>
          this.isToolApproved({ agent, toolName, callId, functionTool: false }),
        rejection: () =>
          this._getFunctionRejectionMessage(toolName, callId, agent),
      })),
      work,
    );
  }

  /** @internal */
  _withLocalCall<T>(
    approval: RunToolApprovalItem,
    toolName: string,
    callId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.#inspectCalls(
      [
        {
          functionTool: false,
          toolName,
          callId,
          decision: () =>
            this._resolveToolInvocationApproval(
              approval.agent,
              toolName,
              approval.rawItem,
            ),
          rejection: () =>
            this._getToolInvocationRejectionMessage(
              approval.agent,
              toolName,
              approval.rawItem,
            ),
        },
      ],
      work,
    );
  }

  /** @internal A Realtime session owns its context for its full lifetime.
   * Its transport events, tool policies and guardrails are independent
   * readers even if the application lends that context to a text run.
   * The boundary is local to this receiver, with no global registration. */
  static _forRealtime<T>(data: T): RunContext<T> {
    const context = new RunContext(data);
    if (isBrowserEnvironment()) context.#beginInspection(() => undefined);
    return context;
  }

  #beginInspection(current: () => RunContext<any> | undefined) {
    const key = Symbol();
    const caller = this._applicationContext();
    const calls = (caller.#functionApprovalState.executingCalls ??= new Map());
    calls.set(key, { view: this, entries: [], boundary: current });
    return () => {
      calls.delete(key);
    };
  }

  /** @internal Reading a completed result can rerun a synchronous schema transform. */
  _withResultInspection<T>(work: () => T): T {
    if (!isBrowserEnvironment()) return work();
    const release = this.#beginInspection(() => undefined);
    try {
      return work();
    } finally {
      release();
    }
  }

  /** @internal Discovery and stream startup also run application code.
   * A new runner must never borrow the invoking tool's inspection. */
  async _withRunInspection<T>(
    work: () => Promise<T>,
    // A restore is always an independent reader, even if the supplied
    // context happens to be the currently executing tool's receiver.
    current: () => RunContext<any> | undefined = () => undefined,
    completion?: (value: T) => Promise<unknown> | undefined,
  ): Promise<T> {
    const key = Symbol();
    if (!isBrowserEnvironment()) {
      return inspectionScope.getStore()
        ? inspectionScope.run(key, work)
        : work();
    }
    const release = this.#beginInspection(current);
    let done: Promise<unknown> | undefined;
    try {
      const result = await work();
      done = completion?.(result);
      return result;
    } finally {
      if (done) void done.then(release, release);
      else release();
    }
  }

  #inspectCalls<T>(
    entries: CallInspection[],
    work: (suspend: () => () => void) => Promise<T>,
  ): Promise<T> {
    const caller = this._applicationContext();
    // Even an unstaged browser callback can overlap another agent with a
    // different decision under the same public tool name and call ID.
    if (caller === this && !isBrowserEnvironment()) return work(() => () => {});
    const key = Symbol();
    const calls = (caller.#functionApprovalState.executingCalls ??= new Map());
    const scope = { entries, view: this, suspended: false };
    return inspectionScope.run(key, async () => {
      calls.set(key, scope);
      try {
        return await work(() => {
          scope.suspended = true;
          return () => {
            scope.suspended = false;
          };
        });
      } finally {
        calls.delete(key);
      }
    });
  }

  #executingCall(toolName: string, callId: string, includeFunctions = true) {
    const calls = this.#functionApprovalState.executingCalls;
    if (!calls?.size) return;
    const key = inspectionScope.getStore();
    // Browser shims use a stack rather than independent async contexts.
    // Never guess at a decision when overlapping callbacks disagree.
    const browser = isBrowserEnvironment();
    const all = browser
      ? [...calls.values()]
      : key && calls.has(key)
        ? [calls.get(key)!]
        : [];
    // A callback replaces one boundary, never every concurrent run on
    // the same receiver. Identical public views are interchangeable, but
    // another reader may still be waiting in a hook or guardrail.
    const represented = new Set(
      all
        .filter((scope) => !scope.boundary)
        .map((scope) => scope.view._localDecisionOwner()),
    );
    const scopes = all.filter((scope) => {
      if (scope.suspended) return false;
      const owner = scope.boundary?.();
      return !owner || !represented.delete(owner);
    });
    if (!scopes.some((scope) => !scope.boundary)) return;
    // Keep the public aggregate lookup when there is no other reader.
    if (scopes.length === 1 && scopes[0].view === this) return;
    const candidates = getApprovalToolNameCandidates(
      toolName,
      includeFunctions,
    );
    // A function can use a built-in computer alias as its bare name.
    // Its encoded key is independent of the two local computer names.
    if (includeFunctions && COMPUTER_APPROVAL_TOOL_NAMES.has(toolName)) {
      const bare = getFunctionToolLookupKey(toolName);
      if (bare) candidates.push(bare);
    }
    const active: CallInspection[] = [];
    const offCall: CallInspection[] = [];
    for (const { entries, view } of scopes) {
      const matching = entries.filter(
        (entry) =>
          (includeFunctions || !entry.functionTool) &&
          entry.callId === callId &&
          candidates.includes(entry.toolName),
      );
      if (matching.length) {
        active.push(...matching);
        continue;
      }
      // An off-call lookup may see only the public caller's decisions,
      // filtered for this view. Do this even if another callback is
      // currently inspecting a matching private grant in a browser.
      const held = new Set<RunToolApprovalItem>();
      view.#collectWithheld(held);
      if (!held.size && scopes.length === 1) continue;
      const visible = this._cloneForRunStateDeserialization();
      for (const item of held) visible._discardUnclaimedGrant(item, this);
      offCall.push({
        toolName,
        callId,
        functionTool: includeFunctions,
        decision: () =>
          visible.isToolApproved({
            toolName,
            callId,
            functionTool: includeFunctions,
          }),
        rejection: () =>
          visible.getRejectionMessage(toolName, callId, {
            functionTool: includeFunctions,
          }),
      });
    }
    // Resolve direct conflicts before consulting aggregate decisions.
    active.push(...offCall);
    if (active.length < 2) return active[0];
    const first = active[0];
    if (
      active.some(
        (entry) =>
          entry !== first &&
          (entry.decision() !== first.decision() ||
            entry.rejection() !== first.rejection()),
      )
    ) {
      if (browser && scopes.length > 1) {
        const error = new MemoryCheckpointError(
          'Ambiguous tool approval on a shared browser context. Use a separate RunContext for each concurrent run. For parallel tools in one run, set toolExecution.maxFunctionToolConcurrency to 1.',
        );
        ambiguousApprovals.add(error);
        throw error;
      }
      throw new UserError(
        'Cannot inspect conflicting tool decisions on a shared context.',
      );
    }
    return first;
  }

  #applicationCaller?: RunContext<TContext>;

  /** @internal Approval staging must not change the public callback
   * receiver or the owner of resources cached by RunContext identity. */
  _applicationContext(): RunContext<TContext> {
    return this.#applicationCaller ?? this;
  }

  /** @internal A configured child may be another view of our live caller.
   * Keep its data, but take decisions from the newer private overlay. */
  _forAgentTool(caller: RunContext<TContext>): RunContext<TContext> {
    if (this.#applicationCaller === caller) return this;
    if (
      !this.#functionApprovalState.sources ||
      !this.#tracksDecisionsOf(caller)
    )
      return caller;
    const view = this._cloneSharedState(caller._createFork());
    view.#applicationCaller = caller._applicationContext();
    view._shareApplicationContext(caller);
    view.usage = caller.usage;
    view.toolInput = caller.toolInput;
    return view;
  }

  /** @internal Keep application assignments live in both directions while
   * staging approvals. Structured tool input still belongs to its own fork. */
  _shareApplicationContext(
    caller: RunContext<TContext>,
    sameReceiver = false,
  ): () => void {
    // A filtered view of the current receiver only hides approvals. Keep
    // its own input and usage assignments live. A separate caller or structured
    // child still owns an independent input slot.
    const keys: ('context' | 'toolInput' | 'usage')[] = ['context'];
    if (sameReceiver) keys.push('toolInput', 'usage');
    for (const key of keys) {
      Object.defineProperty(this, key, {
        configurable: true,
        enumerable: true,
        get: () => caller[key],
        set: (value: unknown) => {
          Reflect.set(caller, key, value);
        },
      });
    }
    // Restore independent slots for any retry's preflight checks.
    return () => {
      for (const key of keys) {
        Object.defineProperty(this, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: caller[key],
        });
      }
    };
  }

  /** @internal A saved child decision belongs to its pending invocation.
   * Keep caller decisions made independently while the checkpoint waited. */
  _discardUnclaimedGrant(
    item: RunToolApprovalItem,
    source: RunContext<TContext>,
    {
      admitted,
      supplied,
      receiving,
      routedOnly,
      settling,
    }: {
      admitted?: RunContext<TContext>;
      supplied?: RunContext<TContext>;
      receiving?: string;
      routedOnly?: boolean;
      settling?: {
        key: string;
        hasPeer: boolean;
        configuredCallers: () => Set<RunContext<TContext>>;
      };
    } = {},
  ): void {
    const fn = item.rawItem.type === 'function_call';
    const hosted = getHostedMcpApprovalRequestIdentity(item);
    const name =
      (hosted && getHostedMcpApprovalStateKey(hosted)) ??
      this.#getApprovalItemToolName(item);
    const callId = this.#getCallId(item);
    const accepted =
      admitted?._resolveToolInvocationApproval(
        item.agent,
        name,
        item.rawItem,
      ) === true;
    const caller = supplied ?? source._applicationContext();
    const original = caller !== source ? caller : undefined;
    const discard = (
      approvals?: Map<string, ApprovalRecord>,
      live?: Map<string, ApprovalRecord>,
    ) => {
      if (!approvals) return;
      const key = this.#getApprovalStorageKey(name, fn, approvals);
      const current = approvals.get(key);
      if (!current) return;
      const entry = normalizeApprovalRecord(cloneApprovalRecord(current));
      // A and B can both request a standing decision for the same
      // tool. Admitting A commits its grant even if B was decided last.
      // A filtered view drops only the requests it cannot use.
      const prior = entry.beforeAdmission;
      const held = entry.heldApprovals?.find(
        (grant) => grant.callId === callId,
      );
      // Independent invocations of the same child can reuse an inner
      // ID. Filtering a sibling must not erase the recipient's own grant.
      if (!settling && entry.deferredDefault) {
        // Held decisions stay on the parent until every peer has settled.
        delete entry.deferredDefault;
        approvals.set(key, entry);
      }
      if (routedOnly && !held?.owners) return;
      if (receiving && held?.owners) {
        const decisions = held.owners.filter((owner) =>
          owner.path.startsWith(receiving),
        );
        if (decisions.length) {
          const denial = decisions.find((owner) => owner.rejected);
          if (denial && decisions.every((owner) => owner.rejected)) {
            omitCallDecisions(entry, new Set([callId]));
            entry.rejected.push(callId);
            if (denial.message !== undefined)
              entry.messages = { ...entry.messages, [callId]: denial.message };
          }
          if (
            decisions.some(
              (owner) => owner.standing && owner.path === receiving,
            )
          ) {
            entry.beforeAdmission ??= {
              pending: [callId],
              decision: entry.defaultDecision,
              origin: entry.defaultApprovalCallId,
              message: entry.stickyRejectMessage,
            };
            entry.defaultDecision = true;
            entry.defaultApprovalCallId = callId;
            delete entry.stickyRejectMessage;
          }
          approvals.set(key, entry);
          return;
        }
      }
      // A relay can return both a parent and child with the same
      // local call ID. Their tool-wide record is shared. Only settle
      // paths that also belong to this agent's exact decision.
      const scoped = this.#toolApprovalsByAgent.get(item.agent)?.get(key);
      const issued = scoped?.heldApprovals?.find(
        (grant) => grant.callId === callId,
      )?.owners;
      const owns = (path: string) =>
        settling &&
        path.startsWith(settling.key) &&
        (fn ||
          approvals === this.#toolApprovalsByAgent.get(item.agent) ||
          issued?.some((owner) => owner.path === path));
      if (
        settling &&
        (fn ||
          approvals === this.#approvals ||
          approvals === this.#hostedMcpApprovals) &&
        (held?.owners || entry.deferredDefault)
      ) {
        const owners = held?.owners ?? [];
        const matching = owners.filter((owner) => owns(owner.path));
        // A relay can finish A while it still awaits B. Its private
        // deferred decision proves admission of A, but cannot authorize
        // B. Carry the intent up the chain until the last peer settles.
        const childApprovals =
          admitted &&
          (fn
            ? admitted.#functionApprovalState.approvalsByAgent.get(item.agent)
            : hosted
              ? admitted.#hostedMcpApprovals
              : admitted.#approvals);
        const deferredByChild = childApprovals?.get(key)?.deferredDefault;
        if (
          (accepted || deferredByChild?.callId === callId) &&
          matching.some((owner) => owner.standing)
        ) {
          const original = admitted?._applicationContext();
          const receivers = new Set(entry.deferredDefault?.receivers);
          if (deferredByChild?.callId === callId) {
            for (const id of deferredByChild.receivers ?? []) receivers.add(id);
          }
          if (original && original !== caller)
            receivers.add(
              (original.#functionApprovalState.receiverId ??= randomUUID()),
            );
          entry.deferredDefault = {
            callId,
            receivers: [...receivers],
            vetoRevision: matching.find((owner) => owner.standing)
              ?.vetoRevision,
          };
        }
        const deferred = entry.deferredDefault;
        if (!settling.hasPeer && deferred) {
          delete entry.deferredDefault;
          entry.defaultDecision = true;
          entry.defaultApprovalCallId = deferred.callId;
          delete entry.stickyRejectMessage;
          // The last peer may have been rejected by its parent and have no
          // child state. A replacement caller must never inherit this grant.
          for (const receiver of deferred.receivers?.length
            ? settling.configuredCallers()
            : []) {
            const id = receiver.#functionApprovalState.receiverId;
            if (!id || !deferred.receivers?.includes(id)) continue;
            const target = fn
              ? receiver.#getFunctionApprovalMap(item.agent)
              : hosted
                ? receiver.#hostedMcpApprovals
                : receiver.#approvals;
            const current = target.get(key);
            if (!current || getApprovalDefault(current) !== false) {
              const record = normalizeApprovalRecord(
                current ?? { approved: [], rejected: [] },
              );
              record.defaultDecision = true;
              record.defaultApprovalCallId = deferred.callId;
              markDecision(current, record, stickyDecision);
              target.set(key, record);
              receiver.#functionApprovalState.revision = Symbol();
            }
          }
        }
        approvals.set(key, entry);
      }
      if (settling && held?.owners) {
        const owners = held.owners.filter((owner) => !owns(owner.path));
        if (owners.length) {
          entry.heldApprovals = entry.heldApprovals?.map((grant) =>
            grant === held ? { callId, owners } : grant,
          );
          approvals.set(key, entry);
          return;
        }
      }
      if (!held && !prior?.pending.includes(callId)) return;
      if (held) {
        entry.heldApprovals = entry.heldApprovals?.filter(
          (grant) => grant.callId !== callId,
        );
        if (!entry.heldApprovals?.length) delete entry.heldApprovals;
      }
      // The local tool-wide record can contain equal IDs from different
      // owners. Its per-agent records decide which occurrence to settle.
      if (
        !fn &&
        !held?.owners &&
        prior &&
        approvals === this.#approvals &&
        prior.pending.includes(callId) &&
        !scoped?.beforeAdmission?.pending.includes(callId)
      )
        return;
      const pending = prior && [...prior.pending];
      const index = pending?.indexOf(callId) ?? -1;
      if (index >= 0) pending?.splice(index, 1);
      if (held?.owners) {
        // A settled exact decision must never become a decision for
        // a still-pending peer with the same child call ID.
        omitCallDecisions(entry, new Set([callId]));
      }
      if (accepted) {
        if (prior && pending && prior.pending.includes(callId)) {
          if (pending.length)
            entry.beforeAdmission = { pending, decision: true, origin: callId };
          else delete entry.beforeAdmission;
          entry.defaultApprovalCallId =
            entry.defaultDecision === true
              ? (pending[pending.length - 1] ?? callId)
              : callId;
        }
        approvals.set(key, entry);
        return;
      }
      // An intervening veto can replace the exact grant but leave its
      // default intact. Preserve that veto while retiring the default.
      if (
        !held &&
        !prior?.pending.includes(callId) &&
        !entry.approved.includes(callId) &&
        !entry.rejected.includes(callId)
      )
        return;
      const active = live?.get(key);
      if (
        held &&
        (!active || !normalizeApprovalRecord(active).approved.includes(callId))
      ) {
        entry.approved = entry.approved.filter((id) => id !== callId);
      }
      if (prior && pending) {
        if (pending.length) {
          entry.beforeAdmission = { ...prior, pending };
          if (entry.defaultDecision === true)
            entry.defaultApprovalCallId = pending[pending.length - 1];
        } else delete entry.beforeAdmission;
      }
      if (
        prior?.pending.includes(callId) &&
        !pending?.length &&
        entry.defaultDecision === true &&
        (entry.defaultApprovalCallId === undefined ||
          entry.defaultApprovalCallId === callId)
      ) {
        delete entry.beforeAdmission;
        delete entry.defaultDecision;
        delete entry.defaultApprovalCallId;
        if (active && getApprovalDefault(active) === true) {
          entry.defaultDecision = true;
          entry.defaultApprovalCallId = active.defaultApprovalCallId;
        } else if (prior?.decision !== undefined) {
          entry.defaultDecision = prior.decision;
          entry.defaultApprovalCallId = prior.origin;
          entry.stickyRejectMessage = prior.message;
        }
      }
      if (
        entry.deferredDefault ||
        entry.approved.length ||
        entry.rejected.length ||
        entry.defaultDecision !== undefined
      ) {
        approvals.set(key, entry);
      } else approvals.delete(key);
      this.#functionApprovalState.revision = Symbol();
    };
    if (fn) {
      discard(
        this.#functionApprovalState.approvalsByAgent.get(item.agent),
        original &&
          original.#functionApprovalState.approvalsByAgent.get(item.agent),
      );
    } else {
      if (hosted)
        discard(
          this.#hostedMcpApprovals,
          original && original.#hostedMcpApprovals,
        );
      else discard(this.#approvals, original && original.#approvals);
      discard(
        this.#toolApprovalsByAgent.get(item.agent),
        original && original.#toolApprovalsByAgent.get(item.agent),
      );
    }
  }

  /** @internal Track later caller decisions without publishing saved ones. */
  _followApprovalDecisions(
    caller: RunContext<TContext>,
    parent?: RunContext<TContext>,
    withheld?: RunToolApprovalItem[],
    receiving?: string,
  ): void {
    for (const item of withheld ?? [])
      this._discardUnclaimedGrant(item, caller, { receiving });
    this.#applicationCaller = caller._applicationContext();
    const sources =
      parent && parent.#functionApprovalState !== caller.#functionApprovalState
        ? [parent, caller]
        : [caller];
    this.#functionApprovalState.sources = sources.map((source) => ({
      caller: source,
      withheld,
      receiving,
      baseline: source._cloneForRunStateDeserialization(),
      revision: source.#functionApprovalState.revision,
    }));
  }

  /** @internal Approval policies and siblings can yield between preflight and use. */
  _syncCallerApprovals(finish = false): void {
    const shared = this.#functionApprovalState;
    if (!shared.sources) return;
    for (const source of shared.sources) {
      source.caller._syncCallerApprovals();
      const revision = source.caller.#functionApprovalState.revision;
      if (revision === source.revision) continue;
      const current = source.caller._cloneForRunStateDeserialization();
      this._replaceApprovalState(
        this._withLiveDecisions(current, source.baseline),
      );
      // Policies can yield. Reapply the same owner filter to edits that
      // arrived after the initial view was taken.
      for (const item of source.withheld ?? [])
        this._discardUnclaimedGrant(item, source.caller, {
          receiving: source.receiving,
        });
      source.baseline = current;
      source.revision = revision;
    }
    if (finish) delete shared.sources;
  }

  /** @internal Overlay the authoritative live decisions on a private checkpoint. */
  _withLiveDecisions(
    caller: RunContext<TContext>,
    baseline?: RunContext<TContext>,
  ): RunContext<TContext> {
    const candidate = this._cloneForRunStateDeserialization();
    candidate.#mergeMcpCalls(caller);
    candidate.#mergeLiveApprovalInvocations(caller.#approvalInvocations);
    applyApprovalEdits(
      candidate.#approvals,
      caller.#approvals,
      baseline && baseline.#approvals,
    );
    applyApprovalEdits(
      candidate.#hostedMcpApprovals,
      caller.#hostedMcpApprovals,
      baseline && baseline.#hostedMcpApprovals,
    );
    const local = candidate.#functionApprovalState;
    const live = caller.#functionApprovalState;
    const prior = baseline && baseline.#functionApprovalState;
    applyApprovalEdits(
      local.legacyApprovals,
      live.legacyApprovals,
      prior?.legacyApprovals,
    );
    for (const [owner, records] of live.approvalsByAgent) {
      applyApprovalEdits(
        candidate.#getFunctionApprovalMap(owner),
        records,
        prior?.approvalsByAgent.get(owner),
      );
    }
    for (const [owner, records] of caller.#toolApprovalsByAgent) {
      applyApprovalEdits(
        candidate.#getToolApprovalMap(owner),
        records,
        baseline && baseline.#toolApprovalsByAgent.get(owner),
      );
    }
    for (const [owner, calls] of live.mcpCalls) {
      for (const [id, call] of calls) {
        if (
          call.liveDecision !== undefined &&
          call !== prior?.mcpCalls.get(owner)?.get(id)
        ) {
          local.mcpCalls.get(owner)!.set(id, call);
        }
      }
    }
    return candidate;
  }

  /**
   * Merge all approval state from another live context.
   * @internal
   */
  _mergeApprovalState(source: RunContext<TContext>): void {
    this.#mergeMcpCalls(source);
    this.#mergeLiveApprovalInvocations(source.#approvalInvocations);
    this.#mergeLiveToolApprovals(source.#toolApprovalsByAgent);
    for (const [toolName, incoming] of source.#approvals) {
      this.#setApprovalRecord(toolName, incoming);
    }
    for (const [stateKey, incoming] of source.#hostedMcpApprovals) {
      this._mergeHostedMcpApprovals({ [stateKey]: incoming });
    }
    for (const [agent, approvalsByTool] of source.#functionApprovalState
      .approvalsByAgent) {
      for (const [toolName, incoming] of approvalsByTool) {
        this.#setFunctionApprovalRecord(agent, toolName, incoming);
      }
    }
    for (const [toolName, incoming] of source.#functionApprovalState
      .legacyApprovals) {
      this.#setLegacyFunctionApprovalRecord(toolName, incoming);
    }
  }

  /**
   * Merges canonicalized legacy approvals without replacing existing exact
   * non-function records that use the same legacy name.
   * @internal
   */
  _mergeApprovalStatePreservingExactKeys(
    source: RunContext<TContext>,
    exactToolNames: ReadonlySet<string>,
  ): void {
    this.#mergeMcpCalls(source);
    this.#mergeLiveApprovalInvocations(source.#approvalInvocations);
    this.#mergeLiveToolApprovals(source.#toolApprovalsByAgent);
    for (const [toolName, incoming] of source.#approvals) {
      if (exactToolNames.has(toolName) && this.#approvals.has(toolName)) {
        continue;
      }
      this.#setApprovalRecord(toolName, incoming);
    }
    for (const [stateKey, incoming] of source.#hostedMcpApprovals) {
      this._mergeHostedMcpApprovals({ [stateKey]: incoming });
    }
    for (const [agent, approvalsByTool] of source.#functionApprovalState
      .approvalsByAgent) {
      for (const [toolName, incoming] of approvalsByTool) {
        this.#setFunctionApprovalRecord(agent, toolName, incoming);
      }
    }
    for (const [toolName, incoming] of source.#functionApprovalState
      .legacyApprovals) {
      this.#setLegacyFunctionApprovalRecord(toolName, incoming);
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
    this._syncCallerApprovals();
    const functionTool = options.functionTool ?? true;
    const includeFunctionState =
      functionTool ||
      getFunctionToolLegacyStateKeyFromStateKey(toolName) !== undefined;
    // Explicit defaults must inspect the same decision as omitted options.
    // A local-only lookup must never pick up a same-named function grant.
    const active = this.#executingCall(toolName, callId, includeFunctionState);
    if (active)
      return active.decision() === false ? active.rejection() : undefined;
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
    protectedMemory = false,
  ): SerializedRunContextJson {
    return this.#serialize(agentIdentityKeys, protectedMemory);
  }

  #serialize(
    agentIdentityKeys?: ReadonlyMap<Agent<any, any>, string>,
    protectedMemory = false,
  ): SerializedRunContextJson {
    // Only protected checkpoints need the source of a standing grant.
    const records = (map: ReadonlyMap<string, ApprovalRecord>) =>
      Object.fromEntries(
        [...map].map(([name, record]) => {
          if (
            protectedMemory ||
            (!record.heldApprovals &&
              !record.deferredDefault &&
              !record.beforeAdmission &&
              record.defaultApprovalCallId === undefined)
          )
            return [name, record] as const;
          const copy = { ...record };
          delete copy.defaultApprovalCallId;
          delete copy.beforeAdmission;
          delete copy.heldApprovals;
          delete copy.deferredDefault;
          return [name, copy] as const;
        }),
      );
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
      approvals: records(approvals),
    };
    if (agentIdentityKeys && this.#hostedMcpApprovals.size > 0) {
      json.hostedMcpApprovals = records(this.#hostedMcpApprovals);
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
          approvals: records(approvalsByTool),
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
        const invocations = this.#approvalInvocations.get(agent) ?? new Map();
        const approvalsByTool =
          this.#toolApprovalsByAgent.get(agent) ?? new Map();
        const agentIdentity = agentIdentityKeys.get(agent);
        if (
          agentIdentity &&
          (invocations.size > 0 || approvalsByTool.size > 0)
        ) {
          approvalInvocations.push({
            agentIdentity,
            invocations: Object.fromEntries(invocations),
            approvals: records(approvalsByTool),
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
    this._syncCallerApprovals();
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

    if (functionTool) {
      const active = this.#executingCall(toolName, callId);
      if (active) return active.decision();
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
    this._syncCallerApprovals();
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
    this._syncCallerApprovals();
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
      this.#resolveStickyApprovalEntries(approvalEntries, callId)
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
      const decision = this.#resolveStickyApprovalEntries(entries, callId);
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
    callId: string,
    scopedEntries: readonly ApprovalRecord[] = [],
  ): boolean | undefined {
    const hasPermanentApproval =
      ![...approvalEntries, ...scopedEntries].some((entry) =>
        entry.defaultExclusions?.includes(callId),
      ) &&
      approvalEntries.some(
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

  // Both public approval APIs can decide the same request. Bind the
  // issued snapshot only on its own receiver. A different caller can
  // independently decide a call with the same ID, tool and arguments.
  /** @internal Match the aliases used by the local approval store. */
  static _sameLocalApprovalName(left?: string, right?: string) {
    return (
      left === right ||
      Boolean(
        left &&
        right &&
        COMPUTER_APPROVAL_TOOL_NAMES.has(left) &&
        COMPUTER_APPROVAL_TOOL_NAMES.has(right),
      )
    );
  }

  #pendingRequests = new WeakMap<
    RunToolApprovalItem,
    (
      sticky: boolean,
      rejection?: { message?: string; alwaysReject?: boolean },
    ) => boolean
  >();

  /** @internal */
  _bindPendingRequest(
    item: RunToolApprovalItem,
    decide: (
      sticky: boolean,
      rejection?: { message?: string; alwaysReject?: boolean },
    ) => boolean,
  ) {
    this.#pendingRequests.set(item, decide);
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
    const decide = this.#pendingRequests.get(approvalItem);
    if (decide?.(alwaysApprove)) return;
    this._approveRequest(approvalItem, alwaysApprove);
  }

  /** @internal */
  _approveRequest(
    approvalItem: RunToolApprovalItem,
    alwaysApprove: boolean,
    pending?: { owner?: string },
    exclusions: RunToolApprovalItem[] = [],
  ) {
    this._syncCallerApprovals();
    const toolName = this.#getApprovalItemStorageKey(
      approvalItem,
      alwaysApprove,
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
    this.#bindApprovalInvocation(toolName, approvalItem);
    const routed = pending?.owner;
    const current = approvals.get(approvalKey);
    // A new child decision cannot withdraw an existing parent default.
    const existing = current?.beforeAdmission
      ? current.beforeAdmission.decision
      : current && getApprovalDefault(current);
    if (alwaysApprove && !routed) {
      const entry = normalizeApprovalRecord(
        approvals.get(approvalKey) ?? { approved: [], rejected: [] },
      );
      if (pending) {
        const base = entry.beforeAdmission ?? {
          pending: [],
          vetoRevision: decisionRevisions.get(entry)?.get(stickyDecision)
            ?.description,
          decision: entry.defaultDecision,
          origin: entry.defaultApprovalCallId,
          message: entry.stickyRejectMessage,
        };
        const scoped =
          !isFunctionCall && approvals === this.#approvals
            ? this.#toolApprovalsByAgent
                .get(approvalItem.agent)
                ?.get(approvalKey)
            : entry;
        if (!scoped?.beforeAdmission?.pending.includes(callId))
          entry.beforeAdmission = {
            ...base,
            pending: [...base.pending, callId],
          };
      } else delete entry.beforeAdmission;
      entry.defaultDecision = true;
      entry.defaultApprovalCallId = callId;
      delete entry.stickyRejectMessage;
      markDecision(approvals.get(approvalKey), entry, stickyDecision);
      approvals.set(approvalKey, entry);
    }

    this.#recordPerCallApproval(
      approvals,
      approvalKey,
      callId,
      true,
      undefined,
      routed && alwaysApprove ? { ...pending, standing: true } : pending,
    );
    if (alwaysApprove && exclusions.length && existing !== true) {
      // Local tools share a default, but call IDs belong to their issuing
      // agent. An unrelated agent can reuse a historical ID.
      for (const peer of exclusions) {
        const records =
          approvals === this.#approvals
            ? this.#getToolApprovalMap(peer.agent)
            : approvals;
        const key = this.#getApprovalStorageKey(
          toolName,
          isFunctionCall,
          records,
        );
        const record = records.get(key) ?? { approved: [], rejected: [] };
        const id = this.#getCallId(peer);
        record.defaultExclusions = [
          ...new Set([...(record.defaultExclusions ?? []), id]),
        ];
        records.set(key, record);
      }
    }
    if (isFunctionCall) {
      this.#recordMcpDecision(approvalItem.agent, callId, true);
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
        true,
        undefined,
        pending,
      );
      if (
        alwaysApprove &&
        pending &&
        !routed &&
        approvals === this.#approvals
      ) {
        const scoped = scopedApprovals.get(scopedKey)!;
        const ids = scoped.beforeAdmission?.pending ?? [];
        if (!ids.includes(callId))
          scoped.beforeAdmission = { pending: [...ids, callId] };
      }
      if (alwaysApprove && !pending) {
        for (const records of this.#toolApprovalsByAgent.values()) {
          const record = records.get(scopedKey);
          if (record) {
            delete record.defaultApprovalCallId;
            delete record.beforeAdmission;
          }
        }
        scopedApprovals.get(scopedKey)!.defaultApprovalCallId = callId;
      }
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
    if (
      this.#pendingRequests.get(approvalItem)?.(false, {
        message,
        alwaysReject,
      })
    )
      return;
    this._rejectRequest(approvalItem, { alwaysReject, message });
  }

  /** @internal */
  _rejectRequest(
    approvalItem: RunToolApprovalItem,
    {
      alwaysReject = false,
      message,
    }: { alwaysReject?: boolean; message?: string },
    pending?: { owner: string; defaultOnly?: boolean },
  ) {
    this._syncCallerApprovals();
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
    if (
      !pending &&
      !alwaysReject &&
      message === undefined &&
      hadBoundInvocation
    ) {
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
      revokePendingDefaults(entry);
      delete entry.beforeAdmission;
      delete entry.defaultApprovalCallId;
      if (message !== undefined) {
        entry.stickyRejectMessage = message;
      } else {
        delete entry.stickyRejectMessage;
      }
      markDecision(approvals.get(approvalKey), entry, stickyDecision);
      approvals.set(approvalKey, entry);
      // The caller owns the default, but only the pending state can
      // address this exact occurrence of a repeated child call.
      if (pending?.defaultOnly) {
        this.#functionApprovalState.revision = Symbol();
        return;
      }
    }

    this.#recordPerCallApproval(
      approvals,
      approvalKey,
      callId,
      false,
      message,
      pending,
    );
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
        pending,
      );
    }
  }

  /** @internal A later explicit approval can retire a veto the pending
   * state already observed, but cannot publish a saved grant to the caller. */
  _syncMirroredVeto(
    item: RunToolApprovalItem,
    revisions: Set<symbol>,
    mode: 'record' | 'retire',
    sticky: boolean,
  ): void {
    const name = this.#getApprovalItemStorageKey(item, sticky);
    const id = this.#getCallId(item);
    const fn = item.rawItem.type === 'function_call';
    const update = (map: Map<string, ApprovalRecord>) => {
      const key = this.#getApprovalStorageKey(name, fn, map);
      const entry = map.get(key);
      if (!entry) return;
      const marks = decisionRevisions.get(entry);
      const call = marks?.get(id);
      const persistent = sticky && marks?.get(stickyDecision);
      if (mode === 'record') {
        if (call && normalizeApprovalRecord(entry).rejected.includes(id))
          revisions.add(call);
        if (persistent && entry.defaultDecision === false)
          revisions.add(persistent);
        return;
      }
      const current = normalizeApprovalRecord(cloneApprovalRecord(entry));
      if (call && revisions.delete(call)) {
        this.#functionApprovalState.revision = Symbol();
        omitCallDecisions(current, new Set([id]));
        if (fn) {
          const calls = this.#functionApprovalState.mcpCalls.get(item.agent);
          const request = calls?.get(id);
          if (calls && request?.liveDecision === false)
            calls.set(id, {
              binding: request.binding,
              liveDecision: undefined,
            });
        }
      }
      if (persistent && revisions.delete(persistent)) {
        this.#functionApprovalState.revision = Symbol();
        delete current.defaultDecision;
        delete current.stickyRejectMessage;
      }
      map.set(key, current);
    };
    if (fn) update(this.#getFunctionApprovalMap(item.agent));
    else {
      update(
        getHostedMcpApprovalRequestIdentity(item)
          ? this.#hostedMcpApprovals
          : this.#approvals,
      );
      update(this.#getToolApprovalMap(item.agent));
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
    pending?: { owner?: string; standing?: boolean },
  ): void {
    this.#functionApprovalState.revision = Symbol();
    const approvalEntry = normalizeApprovalRecord(
      approvals.get(approvalKey) ?? {
        approved: [],
        rejected: [],
      },
    );
    const previous = approvalEntry.heldApprovals?.find(
      (entry) => entry.callId === callId,
    );
    const held = (approvalEntry.heldApprovals ?? []).filter(
      (entry) => entry.callId !== callId,
    );
    if (
      pending &&
      (pending.owner || !approvalEntry.approved.includes(callId) || previous)
    ) {
      // Repeating an exact approval does not revoke a standing grant.
      // A rejection still replaces this owner's decision.
      const standing =
        pending.standing ||
        (approved &&
          previous?.owners?.some(
            (owner) => owner.path === pending.owner && owner.standing,
          ));
      const owners = pending.owner
        ? [
            ...(previous?.owners ?? []).filter(
              (owner) => owner.path !== pending.owner,
            ),
            {
              path: pending.owner,
              ...(standing && {
                standing: true,
                vetoRevision: decisionRevisions
                  .get(approvalEntry)
                  ?.get(stickyDecision)?.description,
              }),
              ...(!approved && { rejected: true, message }),
            },
          ]
        : undefined;
      held.push({ callId, owners });
      // An exact rejection must not erase an approval on a sibling.
      // The receiving view selects the applicable decision and reason.
      if (owners?.some((owner) => !owner.rejected)) approved = true;
    }
    if (held.length) approvalEntry.heldApprovals = held;
    else delete approvalEntry.heldApprovals;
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
    markDecision(approvals.get(approvalKey), approvalEntry, callId);
    approvals.set(approvalKey, approvalEntry);
  }

  #bindApprovalInvocation(
    toolName: string,
    approvalItem: RunToolApprovalItem,
  ): void {
    const { callId, fingerprint } = this._validateToolInvocation(
      approvalItem.agent,
      toolName,
      approvalItem.rawItem,
    );
    this.#getApprovalInvocations(approvalItem.agent).set(callId, fingerprint);
  }

  #getApprovalInvocations(agent: Agent<any, any>): Map<string, string> {
    const existing = this.#approvalInvocations.get(agent);
    if (existing) {
      return existing;
    }
    const invocations = new Map<string, string>();
    this.#approvalInvocations.set(agent, invocations);
    return invocations;
  }

  #mergeAgentApprovalInvocations(
    agent: Agent<any, any>,
    incoming: ReadonlyMap<string, string>,
  ): void {
    for (const [callId, fingerprint] of incoming) {
      this._validateAgentApprovalInvocation(agent, callId, fingerprint);
      this.#getApprovalInvocations(agent).set(callId, fingerprint);
    }
  }

  #mergeLiveApprovalInvocations(
    incoming: ReadonlyMap<Agent<any, any>, ReadonlyMap<string, string>>,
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
    return inheritDecisionRevisions(record, {
      ...record,
      approved: record.approved.filter((id) => {
        const call = calls.get(id);
        return !call || call.liveDecision === true;
      }),
    });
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
  ): void {
    const current = this.#functionApprovalState.legacyApprovals.get(toolName);
    this.#functionApprovalState.legacyApprovals.set(
      toolName,
      current ? mergeApprovalRecords(current, incoming) : incoming,
    );
  }

  #setApprovalRecord(toolName: string, incoming: ApprovalRecord): void {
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
      ? mergeApprovalRecords(mergedExisting, incoming)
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

/** @internal Public discovery and deferred cleanup may overlap an independent tool
 * on the same receiver. Browser async stacks cannot identify its caller. */
export function withIndependentInspection<T>(
  context: RunContext<any> | undefined,
  work: () => Promise<T>,
): Promise<T> {
  return isBrowserEnvironment() &&
    typeof context?._withRunInspection === 'function'
    ? context._withRunInspection(work)
    : work();
}
