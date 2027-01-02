import {
  restoreSkills,
  skillCheckpoint,
  resolvedMcpServers,
} from './skills/catalog';
import {
  serializedNativeTool,
  selectNativeTool,
  bindNativeAction,
  rebindNativeAction,
} from './runner/nativeToolBinding';
import { z } from 'zod';
import { randomUUID } from '@openai/agents-core/_shims';
import { Agent, type ToolUseBehavior } from './agent';
import { getEnabledAgentTools } from './agentToolEnablement';
import {
  getHandoff,
  getDeclaredHandoffTargets,
  getFixedHandoffTarget,
  getStaticHandoffEnablement,
  type Handoff,
} from './handoff';
import {
  getAgentToolHandoffConfig,
  preparedAgentToolResumes,
  getAgentToolSource,
  getAgentToolSourceAgent,
} from './agentToolSourceRegistry';
import {
  type AgentIdentityMap,
  buildAgentIdentityMap,
  markUnstableApprovalIds,
} from './runStateIdentity';
import { getToolSearchAgentName } from './runner/toolSearchAttribution';
import type { SandboxRunConfig } from './sandbox/client';
import type { RemoteSnapshotStore } from './sandbox/snapshot';
import { resumeSnapshotSpec } from './sandbox/internal/snapshotPersistence';
import {
  ChildCheckpointError,
  isProviderRecord,
} from './runner/providerRecords';
import { rehydrateLegacyCompactionRunItems } from './runStateLegacyCompaction';
export { buildAgentIdentityMap } from './runStateIdentity';
import {
  RunMessageOutputItem,
  RunInputItem,
  RunItem,
  bindMcpApprovalArguments,
  copyPreparedArguments,
  containsNullArgument,
  RunToolApprovalItem,
  RunToolCallItem,
  RunToolCallOutputItem,
  RunToolSearchCallItem,
  RunToolSearchOutputItem,
  RunReasoningItem,
  RunProviderItem,
  RunCompactionItem,
  RunHandoffCallItem,
  RunHandoffOutputItem,
} from './items';
import type { ModelResponse, ModelSettings } from './model';
import { RunContext } from './runContext';
import {
  extractOutputItemsFromRunItems,
  getTurnInput,
  reasoningItemIds,
  toAgentInputList,
  type ReasoningItemIdPolicy,
} from './runner/items';
import { normalizeItemsForSessionPersistence } from './runner/sessionItems';
import { getServerConversationOwner } from './runner/conversation';
import {
  type CurrentFunctionRouting,
  getCurrentTurnFunctionOutputs,
  interruptedCallbackOutputs,
  completedToolMayStopResume,
  hasPendingHandoff,
} from './runner/currentTurnFunctionOutputs';
import { AgentToolUseTracker } from './runner/toolUseTracker';
import { nextStepSchema, NextStep } from './runner/steps';
import { deferredInputTools } from './runner/pendingInput';
import {
  createToolRunFunction,
  type ProcessedResponse,
  type ToolRunFunction,
} from './runner/types';
import {
  getCurrentResponseToolOutputGuardrailResultStart,
  needsNestedApprovalOwnership,
  hasBlockedOutputExecutionEffect,
  hasPendingApprovedToolInputCompaction,
  hasTerminalToolOutputSource,
  restoreCurrentResponseToolOutputGuardrailResultStart,
} from './runner/blockedOutputPersistence';
import type { AgentSpanData, Span } from './tracing/spans';
import { ModelBehaviorError, SystemError, UserError } from './errors';
import { getGlobalTraceProvider } from './tracing/provider';
import { Usage } from './usage';
import { Trace } from './tracing/traces';
import { getCurrentTrace } from './tracing';
import logger from './logger';
import * as protocol from './types/protocol';
import { AgentInputItem, UnknownContext } from './types';
import {
  SANDBOX_SESSION_STATE_VERSION,
  SUPPORTED_SANDBOX_SESSION_STATE_VERSIONS,
} from './sandbox/session';
import type { InputGuardrailResult, OutputGuardrailResult } from './guardrail';
import type {
  ToolInputGuardrailResult,
  ToolOutputGuardrailResult,
} from './toolGuardrail';
import { safeExecute } from './utils/safeExecute';
import { toSmartString } from './utils/smartString';
import {
  getClientToolSearchExecutor,
  getToolSearchRuntimeRoutingKey,
  HostedMCPTool,
  FunctionTool,
  type FunctionToolPreparedInput,
  prepareFunctionToolInput,
  hasDynamicFunctionToolApprovalPolicy,
  Tool,
} from './tool';
import { getMcpServerExternalName } from './mcpLogging';
import { getMcpToolApprovalPolicy } from './mcp';
import type { AgentToolInvocation } from './agentToolInvocation';
import {
  buildFunctionToolLookupMap,
  type FunctionToolLookupKey,
  getFunctionToolLookupKey,
  getFunctionToolLegacyStateKeyFromStateKey,
  getFunctionToolQualifiedName,
  getFunctionToolStateKey,
  getFunctionToolStateKeyForCall,
  getFunctionToolStateKeyForResolvedCall,
  getFunctionToolStateKeys,
  FUNCTION_TOOL_NAMESPACE,
  getMcpToolBinding,
  getMcpToolSource,
  type McpToolBinding,
  isMcpToolApprovalRequiredPerCall,
  matchesFunctionToolRecipient,
  getHostedMcpApprovalRequestIdentity,
  getHostedMcpApprovalRequestKey,
  getToolCallName,
  getToolCallNamespace,
  getToolCallDisplayName,
  getToolCallQualifiedName,
  resolveFunctionToolCall,
} from './toolIdentity';
import {
  getToolSearchExecution,
  getToolSearchMatchKey,
  getToolSearchOutputReplacementKey,
  getToolSearchProviderCallId,
  resolveToolSearchCallId,
} from './utils/toolSearch';
import {
  executeCustomClientToolSearch,
  filterEnabledToolSearchRuntimeTools,
  getClientToolSearchHelper,
  registerRuntimeToolSearchTools,
  validateClientToolSearchSupport,
} from './runner/toolSearch';
import { resolveModelVisibleToolNameCollisions } from './runner/modelPreparation';
import { ensureToolCallerAllowed } from './runner/toolCaller';
import { isSandboxAgent } from './sandbox/runtime/agentKeys';
import {
  processedResponseRequiresExecutionToolRehydration,
  getSerializedApplyPatchToolPlaceholder,
  getSerializedComputerToolPlaceholder,
  getSerializedFunctionToolPlaceholder,
  getSerializedShellToolPlaceholder,
} from './sandbox/runtime/toolRehydration';
import {
  getToolResultCorrelationForCall,
  getToolResultCorrelationForResult,
  getToolResultCorrelationKey,
} from './runner/toolResultCorrelation';
import {
  getCanonicalToolCaller,
  getHandoffToolInvocationName,
  getHostedMcpApprovalToolName,
  getToolInvocationCallId,
  hasLocalToolDecision,
  getToolInvocationFingerprint,
  getToolInvocationNameFromFingerprint,
  stableStringify,
  type LocalToolCall,
} from './toolInvocation';
import {
  assertSandboxSaveSucceeded,
  getPreviousSerializedSessionsByAgent,
  sanitizeSerializedSandboxState,
  type SerializedSandboxState,
} from './sandbox/runtime/sessionState';

/**
 * The schema version of the serialized run state. This is used to ensure that the serialized
 * run state is compatible with the current version of the SDK.
 * If anything in this schema changes, the version will have to be incremented.
 *
 * Version history.
 * - 1.0: Initial serialized RunState schema.
 * - 1.1: Adds optional currentTurnInProgress, conversationId, and previousResponseId fields,
 *   plus broader tool_call_output_item rawItem variants for non-function tools. Older 1.0
 *   payloads remain readable but resumes may lack mid-turn or server-managed context precision.
 * - 1.2: Adds pendingAgentToolRuns for nested agent tool resumption.
 * - 1.3: Adds computer tool approval items to serialized tool_approval_item unions.
 * - 1.4: Adds optional toolInput to serialized run context.
 * - 1.5: Adds optional reasoningItemIdPolicy to preserve reasoning input policy across resume.
 * - 1.6: Adds optional requestId to serialized model responses.
 * - 1.7: Adds optional approval rejection messages.
 * - 1.8: Adds tool search item variants, batched computer actions, and GA computer tool
 *   aliasing to serialized run state payloads.
 * - 1.9: Adds optional sandbox session persistence with a versioned session-state
 *   envelope for sandbox-agent resume.
 * - 1.10: Adds optional stable agent identity keys so duplicate-name agent graphs can
 *   serialize and resume without ambiguous name resolution.
 * - 1.11: Allows null maxTurns to persist runs without a turn limit.
 * - 1.12: Adds optional missing function tool calls to processed responses.
 * - 1.13: Adds optional SDK-only customData on tool output run items.
 * - 1.14: Adds Programmatic Tool Calling program items, outputs, caller linkage,
 *   and optional assistant message phases.
 * - 1.15: Adds reconstructable sandbox environment value references and sandbox
 *   session-state envelope version 2.
 * - 1.16: Adds compaction items, category-aware function tool keys, and agent-scoped
 *   function approvals, including aliases for legacy pending-run accessors.
 * - 1.17: Adds durable local tool execution provenance and blocked-output session
 *   persistence bookkeeping.
 * - 1.18: Adds sandbox session-state envelope version 3 so credential-redacted
 *   mount authority cannot be consumed by older SDKs, and binds per-call approvals
 *   and committed local tool results to canonical invocation fingerprints. It also
 *   scopes persistent hosted MCP approvals by server label and tool name, preserves
 *   JSON-compatible tool outputs as structured data, and adds durable pending input
 *   and accepted-response resume state.
 * - 1.19: Lets an exact call approval decision override a sticky decision for the
 *   same canonical approval identity, and adds sandbox session-state envelope version 4
 *   so Docker network-isolation state cannot be consumed by older SDKs that would drop it
 *   during container replacement.
 * - 1.20: Preserves resolved function identities on tool call items and adds sandbox
 *   session-state envelope version 5 so Docker labels cannot be
 *   consumed by older SDKs that would drop them during container replacement, preserves
 *   exact current-response ownership for serialized approval resumes, and checkpoints
 *   unacknowledged ordinary Session appends completed during approval resume, including
 *   filtered handoff input held until its source append settles.
 * - 1.21: Re-evaluates conditional policies against refreshed normalized input
 *   on approval resume. Normalized values and comparison evidence are never serialized.
 *   Also preserves original local MCP recipients. Historical function calls without
 *   recipient provenance may be rejected or retained as completed, but cannot execute.
 *   Records completion of initial input guardrails. Started snapshots without this
 *   evidence require a fresh run rather than resuming unvalidated input.
 * - 1.22: Records hosted MCP namespace discovery provenance. Older namespace-only
 *   search outputs require rediscovery; explicit MCP descriptors remain usable.
 * - 1.23: Preserves nested numeric token usage breakdowns.
 * - 1.24: Preserves arbitrary JSON token usage metadata, child-owned approval slots,
 *   and completion evidence for handoff failures returned to the source agent.
 *   Adds sandbox session-state envelope version 6 so client-owned
 *   unresolved environment references cannot be consumed by older SDKs that
 *   would resolve them in the runner process.
 * - 1.25: Distinguishes callback-facing JSON values from display-only tool outputs on approval resume.
 * - 1.26: Preserves exact approval decisions independently of tool defaults.
 * - 1.27: Requires current policies for per-call local MCP approvals and opted-in handoff checks.
 * - 1.28: Binds durable local MCP tool approvals to the reviewed arguments.
 * - 1.29: Preserves provider records, turn decisions, local approval continuations, unpublished Session approvals and filter receipts.
 *   Tracks reasoning IDs from Session history for replay after resume.
 *   Binds skill catalogs and script approvals to the original package and runtime.
 */
export const CURRENT_SCHEMA_VERSION = '1.29' as const;
export const SUPPORTED_SCHEMA_VERSIONS = [
  '1.0',
  '1.1',
  '1.2',
  '1.3',
  '1.4',
  '1.5',
  '1.6',
  '1.7',
  '1.8',
  '1.9',
  '1.10',
  '1.11',
  '1.12',
  '1.13',
  '1.14',
  '1.15',
  '1.16',
  '1.17',
  '1.18',
  '1.19',
  '1.20',
  '1.21',
  '1.22',
  '1.23',
  '1.24',
  '1.25',
  '1.26',
  '1.27',
  '1.28',
  CURRENT_SCHEMA_VERSION,
] as const;
type SupportedSchemaVersion = (typeof SUPPORTED_SCHEMA_VERSIONS)[number];

// Keep the public toJSON() result assignable to existing consumers that
// exhaustively handle every version through 1.26.
type CompatibleRunStateJSON = Omit<
  z.infer<typeof SerializedRunState>,
  '$schemaVersion' | 'mcpApprovalAgents' | 'requiresHandoffInputGuardrails'
> & {
  $schemaVersion: Exclude<SupportedSchemaVersion, '1.27' | '1.28' | '1.29'>;
};
const $schemaVersion = z.enum(SUPPORTED_SCHEMA_VERSIONS);

function schemaVersionSupportsV118State(
  schemaVersion: SupportedSchemaVersion,
): boolean {
  return (
    schemaVersion === '1.18' || schemaVersionSupportsV119State(schemaVersion)
  );
}

function schemaVersionSupportsV119State(
  schemaVersion: SupportedSchemaVersion,
): boolean {
  return (
    schemaVersion === '1.19' || schemaVersionSupportsV120State(schemaVersion)
  );
}

function schemaVersionSupportsV120State(
  schemaVersion: SupportedSchemaVersion,
): boolean {
  return (
    schemaVersion === '1.20' ||
    schemaVersion === '1.21' ||
    schemaVersion === '1.22' ||
    schemaVersion === '1.23' ||
    schemaVersionSupportsV124State(schemaVersion)
  );
}

function schemaVersionSupportsV124State(
  schemaVersion: SupportedSchemaVersion,
): boolean {
  return (
    schemaVersion === '1.24' ||
    schemaVersion === '1.25' ||
    schemaVersion === '1.26' ||
    schemaVersionSupportsV127State(schemaVersion)
  );
}

function schemaVersionSupportsV127State(version: unknown): boolean {
  return (
    version === '1.27' ||
    version === '1.28' ||
    version === CURRENT_SCHEMA_VERSION
  );
}

function schemaVersionSupportsV116State(
  schemaVersion: SupportedSchemaVersion,
): boolean {
  return (
    schemaVersion === '1.16' ||
    schemaVersion === '1.17' ||
    schemaVersionSupportsV118State(schemaVersion)
  );
}

function schemaVersionSupportsV117State(
  schemaVersion: SupportedSchemaVersion,
): boolean {
  return (
    schemaVersion === '1.17' || schemaVersionSupportsV118State(schemaVersion)
  );
}

type ContextOverrideStrategy = 'merge' | 'replace';

const pendingSessionHistoryTransactionSchema = z
  .object({
    operationId: z.string().min(1),
    transactionKind: z.enum(['blocked_append', 'accepted_replace']),
    runItemIndexes: z.array(z.number().int().min(0)),
    replaceRunItemIndexes: z.array(z.number().int().min(0)),
    alreadyPersistedCount: z.number().int().min(0),
    persistedItemCount: z.number().int().min(0),
    deferredItemIndexes: z.array(z.number().int().min(0)),
  })
  .strict();

type PendingSessionHistoryTransaction = z.infer<
  typeof pendingSessionHistoryTransactionSchema
>;

const pendingSessionWriteBaseSchema = {
  unpublishedApprovals: z.literal(true).optional(),
  // An append may include filtered input outside the generated item range.
  checkpointInput: z.array(protocol.ModelItem).min(1).optional(),
  sessionId: z.string().min(1),
  alreadyPersistedCount: z.number().int().min(0),
  persistedItemCount: z.number().int().min(0),
  reasoningItemIdPolicy: z.enum(['preserve', 'omit']),
  // Kept separately from canonical append items until the source turn is durable.
  handoffInput: z.lazy(() => handoffInputSnapshotSchema).optional(),
  terminalToolFinalization: z
    .object({
      behavior: z.enum([
        'stop_on_first_tool',
        'stop_at_tool_names',
        'function',
      ]),
      selectedCallId: z.string().min(1).optional(),
      selectedGeneratedItemIndex: z.number().int().min(0).optional(),
      finalOutput: z.string(),
    })
    .strict()
    .optional(),
};

const pendingSessionWriteSchema = z.discriminatedUnion('phase', [
  z
    .object({
      ...pendingSessionWriteBaseSchema,
      phase: z.literal('prepared'),
    })
    .strict(),
  z
    .object({
      ...pendingSessionWriteBaseSchema,
      phase: z.literal('append_ready'),
      beforeItems: z.array(protocol.ModelItem),
      comparableAppendItems: z.array(protocol.ModelItem).min(1),
    })
    .strict(),
  z
    .object({
      ...pendingSessionWriteBaseSchema,
      phase: z.literal('compaction_pending'),
    })
    .strict(),
]);

export type PendingSessionWrite = z.infer<typeof pendingSessionWriteSchema>;

type PendingSessionWriteItemOwnership = Pick<
  PendingSessionWrite,
  | 'unpublishedApprovals'
  | 'checkpointInput'
  | 'sessionId'
  | 'alreadyPersistedCount'
  | 'persistedItemCount'
  | 'reasoningItemIdPolicy'
>;

// A paused model may emit nothing or have its entire output held for guardrails.
// Only a checked input prefix can own a write without advancing generated items.
export function validSessionWriteRange(
  pending: Pick<
    PendingSessionWrite,
    'alreadyPersistedCount' | 'persistedItemCount' | 'checkpointInput'
  >,
  generatedCount: number,
) {
  const { alreadyPersistedCount, persistedItemCount, checkpointInput } =
    pending;
  if (persistedItemCount === alreadyPersistedCount)
    return !!checkpointInput?.length && persistedItemCount <= generatedCount;
  return (
    persistedItemCount > alreadyPersistedCount &&
    persistedItemCount === generatedCount
  );
}

export function getPendingSessionWriteAppendItems(
  state: RunState<any, any>,
  pending: PendingSessionWriteItemOwnership,
): AgentInputItem[] {
  const ownedItems = normalizeItemsForSessionPersistence(
    extractOutputItemsFromRunItems(
      state._generatedItems.slice(
        pending.alreadyPersistedCount,
        pending.persistedItemCount,
      ),
      pending.reasoningItemIdPolicy,
    ),
  );
  if (ownedItems.length === 0 && !pending.checkpointInput?.length) {
    throw new UserError(
      'RunState pending Session write does not own a persistable generated item.',
    );
  }
  // A staged renewal can be saved before the filtered model input. Its
  // append must never borrow the input snapshot of the later write.
  const inputPrefix = state.checkpointReason
    ? (pending.checkpointInput ?? [])
    : (state._currentTurnSessionHistoryTransactionInputItems ?? []);
  if (
    (inputPrefix.length > 0 &&
      !pending.unpublishedApprovals &&
      !pending.checkpointInput &&
      state._currentTurnSessionHistoryTransactionSessionId === undefined) ||
    (state._currentTurnSessionHistoryTransactionSessionId !== undefined &&
      state._currentTurnSessionHistoryTransactionSessionId !==
        pending.sessionId)
  ) {
    throw new UserError(
      'RunState pending Session write input is missing its transaction-aware Session binding.',
    );
  }
  return normalizeItemsForSessionPersistence([...inputPrefix, ...ownedItems]);
}

// Only the original live state can authorize recovery of an input write.
// A null entry blocks unsafe retries without retaining unverifiable input.
export type PendingStreamInput = {
  // A live admission can save generated items along with the original input.
  inputReceipt?: Set<string | number>;
  admittedRange?: {
    persistedItemCount: number;
    deferredRunItemIndexes: readonly number[];
  };
  sessionId: string;
  items: AgentInputItem[];
  operation: 'append' | 'replace' | 'replaceWithCompaction';
  beforeItems: AgentInputItem[];
  comparableItems: AgentInputItem[];
};

export const pendingStreamInputs = new WeakMap<
  RunState<any, any>,
  | PendingStreamInput
  | (Pick<PendingStreamInput, 'sessionId' | 'items' | 'inputReceipt'> & {
      operation: 'prepare';
      // Stream cleanup can owe just the input, without generated items.
      inputOnly?: true;
    })
  | null
>();

type PendingSessionWriteTerminalProducer = {
  behavior: ToolUseBehavior;
  resultCallIds: string[];
  resultItems: RunToolCallOutputItem[];
  selectedCallId?: string;
  finalOutput: string;
};

const pendingSessionWriteTerminalProducers = new WeakMap<
  RunState<any, any>,
  PendingSessionWriteTerminalProducer
>();

export function recordPendingSessionWriteTerminalProducer(
  state: RunState<any, any>,
  producer: PendingSessionWriteTerminalProducer | undefined,
): void {
  if (producer) {
    pendingSessionWriteTerminalProducers.set(state, producer);
  } else {
    pendingSessionWriteTerminalProducers.delete(state);
  }
}

export function clearPendingSessionWriteTerminalProducer(
  state: RunState<any, any>,
): void {
  pendingSessionWriteTerminalProducers.delete(state);
}

type RunStateContextOverrideOptions<TContext> = {
  parentRequests?: readonly RunToolApprovalItem[];
  contextOverride?: RunContext<TContext>;
  contextStrategy?: ContextOverrideStrategy;
};

function getLocalToolResultCallId(
  rawItem: RunToolCallOutputItem['rawItem'],
): string | undefined {
  switch (rawItem.type) {
    case 'function_call_result':
    case 'computer_call_result':
    case 'shell_call_output':
    case 'apply_patch_call_output':
      return rawItem.callId;
    default:
      return undefined;
  }
}

function isTrackedLocalToolResult(
  rawItem: RunToolCallOutputItem['rawItem'],
): boolean {
  return (
    rawItem.type === 'function_call_result' ||
    rawItem.type === 'computer_call_result' ||
    rawItem.type === 'shell_call_output' ||
    rawItem.type === 'apply_patch_call_output'
  );
}

function getSerializedLocalToolIdentity(
  toolCall: LocalToolCall,
  approvalNames: ReadonlyMap<string, string>,
  agent: Agent<any, any>,
  functionToolStateKey?: string,
  completions?: ReadonlyMap<string, ToolInvocationCompletionEvidence>,
): string | undefined {
  if (toolCall.type === 'function_call') {
    const callIdentity = getFunctionToolStateKeyForCall(
      toolCall,
      toolCall.name,
    );
    if (functionToolStateKey !== undefined) {
      if (
        functionToolStateKey !== callIdentity &&
        (getToolCallNamespace(toolCall) ||
          functionToolStateKey !==
            getFunctionToolLookupKey(toolCall.name, toolCall.name))
      ) {
        throw new UserError(
          'RunState function tool identity does not match its call.',
        );
      }
      return functionToolStateKey;
    }
    return callIdentity;
  }
  const callId = getToolInvocationCallId(toolCall);
  if (callId) {
    const approvalName = approvalNames.get(callId);
    if (approvalName) {
      return approvalName;
    }
    // Native calls omit the recipient name. Once the approval leaves history,
    // use the correlated completion even if the agent's tool order changed.
    if (
      toolCall.type === 'shell_call' ||
      toolCall.type === 'apply_patch_call'
    ) {
      const completion = completions?.get(callId);
      if (completion)
        return getToolInvocationNameFromFingerprint(completion.fingerprint);
    }
  }
  const expectedType =
    toolCall.type === 'computer_call'
      ? 'computer'
      : toolCall.type === 'shell_call'
        ? 'shell'
        : 'apply_patch';
  return agent.tools.find((tool) => tool.type === expectedType)?.name;
}

function toolResultMatchesCall(
  toolCall: LocalToolCall,
  result: RunToolCallOutputItem['rawItem'],
): boolean {
  const callCorrelation = getToolResultCorrelationForCall(toolCall);
  const resultCorrelation = getToolResultCorrelationForResult(result);
  if (
    !callCorrelation ||
    !resultCorrelation ||
    getToolResultCorrelationKey(callCorrelation) !==
      getToolResultCorrelationKey(resultCorrelation)
  ) {
    return false;
  }
  const callCaller = getCanonicalToolCaller(toolCall);
  const resultCaller = getCanonicalToolCaller(result);
  if (
    callCaller.type !== resultCaller.type ||
    (callCaller.type === 'program' &&
      (resultCaller.type !== 'program' ||
        callCaller.callerId !== resultCaller.callerId))
  ) {
    return false;
  }
  if (toolCall.type !== 'function_call') {
    return true;
  }
  return (
    result.type === 'function_call_result' &&
    result.name === toolCall.name &&
    result.namespace === toolCall.namespace
  );
}

function toolItemsHaveSameCaller(left: unknown, right: unknown): boolean {
  const leftCaller = getCanonicalToolCaller(left);
  const rightCaller = getCanonicalToolCaller(right);
  return (
    leftCaller.type === rightCaller.type &&
    (leftCaller.type !== 'program' ||
      (rightCaller.type === 'program' &&
        leftCaller.callerId === rightCaller.callerId))
  );
}

function getAgentInvocationMap<T>(
  records: Map<Agent<any, any>, Map<string, T>>,
  agent: Agent<any, any>,
): Map<string, T> {
  const existing = records.get(agent);
  if (existing) {
    return existing;
  }
  const byCallId = new Map<string, T>();
  records.set(agent, byCallId);
  return byCallId;
}

type ToolInvocationCompletionEvidence = {
  fingerprint: string;
  items: [RunItem, RunItem];
};

function getAgentAmbiguousCallIds(
  records: Map<Agent<any, any>, Set<string>>,
  agent: Agent<any, any>,
): Set<string> {
  const existing = records.get(agent);
  if (existing) {
    return existing;
  }
  const callIds = new Set<string>();
  records.set(agent, callIds);
  return callIds;
}

function recordObservedToolInvocation(
  observed: Map<Agent<any, any>, Map<string, string>>,
  ambiguous: Map<Agent<any, any>, Set<string>>,
  agent: Agent<any, any>,
  callId: string,
  fingerprint: string,
): void {
  const agentObserved = getAgentInvocationMap(observed, agent);
  const previous = agentObserved.get(callId);
  if (previous !== undefined && previous !== fingerprint) {
    getAgentAmbiguousCallIds(ambiguous, agent).add(callId);
    agentObserved.delete(callId);
  } else if (!ambiguous.get(agent)?.has(callId)) {
    agentObserved.set(callId, fingerprint);
  }
}

function serializeAgentInvocationRecords(
  records: ReadonlyMap<Agent<any, any>, ReadonlyMap<string, string>>,
  agentIdentityKeys: ReadonlyMap<Agent<any, any>, string>,
): Array<{ agentIdentity: string; invocations: Record<string, string> }> {
  const serialized: Array<{
    agentIdentity: string;
    invocations: Record<string, string>;
  }> = [];
  for (const [agent, invocations] of records) {
    const agentIdentity = agentIdentityKeys.get(agent);
    if (agentIdentity && invocations.size > 0) {
      serialized.push({
        agentIdentity,
        invocations: Object.fromEntries(invocations),
      });
    }
  }
  return serialized;
}

function serializeAgentCallIdSets(
  records: ReadonlyMap<Agent<any, any>, ReadonlySet<string>>,
  agentIdentityKeys: ReadonlyMap<Agent<any, any>, string>,
): Array<{ agentIdentity: string; callIds: string[] }> {
  const serialized: Array<{ agentIdentity: string; callIds: string[] }> = [];
  for (const [agent, callIds] of records) {
    const agentIdentity = agentIdentityKeys.get(agent);
    if (agentIdentity && callIds.size > 0) {
      serialized.push({ agentIdentity, callIds: [...callIds].sort() });
    }
  }
  return serialized;
}

function deserializeAgentInvocationRecords(
  records: ReadonlyArray<{
    agentIdentity: string;
    invocations: Record<string, string>;
  }>,
  agentsByIdentity: ReadonlyMap<string, Agent<any, any>>,
): Map<Agent<any, any>, Map<string, string>> {
  const deserialized = new Map<Agent<any, any>, Map<string, string>>();
  const seenAgentIdentities = new Set<string>();
  for (const { agentIdentity, invocations } of records) {
    const agent = agentsByIdentity.get(agentIdentity);
    if (!agent || seenAgentIdentities.has(agentIdentity)) {
      throw new UserError(
        'RunState contains invalid completed tool invocation ownership for the current agent graph.',
      );
    }
    seenAgentIdentities.add(agentIdentity);
    deserialized.set(agent, new Map(Object.entries(invocations)));
  }
  return deserialized;
}

function deserializeAgentCallIdSets(
  records: ReadonlyArray<{ agentIdentity: string; callIds: string[] }>,
  agentsByIdentity: ReadonlyMap<string, Agent<any, any>>,
): Map<Agent<any, any>, Set<string>> {
  const deserialized = new Map<Agent<any, any>, Set<string>>();
  const seenAgentIdentities = new Set<string>();
  for (const { agentIdentity, callIds } of records) {
    const agent = agentsByIdentity.get(agentIdentity);
    if (!agent || seenAgentIdentities.has(agentIdentity)) {
      throw new UserError(
        'RunState contains invalid ambiguous tool invocation ownership for the current agent graph.',
      );
    }
    seenAgentIdentities.add(agentIdentity);
    deserialized.set(agent, new Set(callIds));
  }
  return deserialized;
}

function inferCompletedToolInvocations(
  generatedItems: readonly RunItem[],
  completions?: RunState<any, any>['_completedToolInvocationEvidence'],
): {
  completed: Map<Agent<any, any>, Map<string, string>>;
  ambiguous: Map<Agent<any, any>, Set<string>>;
  evidence: Map<Agent<any, any>, Map<string, RunItem[]>>;
} {
  const approvalNames = new Map<Agent<any, any>, Map<string, string>>();
  const pendingLocalCalls = new Map<
    Agent<any, any>,
    Map<
      string,
      {
        toolCall: LocalToolCall;
        identityResolved: boolean;
        evidence: RunItem[];
      }
    >
  >();
  const pendingHostedMcpCalls = new Map<
    Agent<any, any>,
    Map<string, { toolCall: protocol.HostedToolCallItem; evidence: RunItem[] }>
  >();
  const observed = new Map<Agent<any, any>, Map<string, string>>();
  const completed = new Map<Agent<any, any>, Map<string, string>>();
  const ambiguous = new Map<Agent<any, any>, Set<string>>();
  const evidence = new Map<Agent<any, any>, Map<string, RunItem[]>>();

  // Completed calls retain their execution-time identity even when a handoff
  // filter removes discovery history. Completion evidence is checked separately.
  for (const item of generatedItems) {
    if (item instanceof RunToolApprovalItem) {
      const callId = getToolInvocationCallId(item.rawItem);
      if (!callId || !item.name) {
        throw new UserError(
          'RunState contains a tool approval request without a canonical invocation identity.',
        );
      }
      const toolName = item.functionToolStateKey ?? item.name;
      getAgentInvocationMap(approvalNames, item.agent).set(callId, toolName);
      const pending = pendingLocalCalls.get(item.agent)?.get(callId);
      if (pending) {
        if (
          getToolInvocationFingerprint('', pending.toolCall) !==
          getToolInvocationFingerprint('', item.rawItem)
        ) {
          getAgentAmbiguousCallIds(ambiguous, item.agent).add(callId);
          observed.get(item.agent)?.delete(callId);
        } else if (!completed.get(item.agent)?.has(callId)) {
          observed.get(item.agent)?.delete(callId);
          recordObservedToolInvocation(
            observed,
            ambiguous,
            item.agent,
            callId,
            getToolInvocationFingerprint(toolName, pending.toolCall),
          );
        }
      }
      recordObservedToolInvocation(
        observed,
        ambiguous,
        item.agent,
        callId,
        getToolInvocationFingerprint(toolName, item.rawItem),
      );
      if (
        item.rawItem.type === 'function_call' ||
        item.rawItem.type === 'computer_call' ||
        item.rawItem.type === 'shell_call' ||
        item.rawItem.type === 'apply_patch_call'
      ) {
        getAgentInvocationMap(pendingLocalCalls, item.agent).set(callId, {
          toolCall: item.rawItem,
          identityResolved: true,
          evidence: pending ? [...pending.evidence, item] : [item],
        });
      }
      continue;
    }
    if (item instanceof RunHandoffCallItem) {
      const rawItem = item.rawItem;
      const callId = getToolInvocationCallId(rawItem);
      if (!callId) {
        throw new UserError(
          'RunState contains a handoff call without a non-empty call ID.',
        );
      }
      const fingerprint = getToolInvocationFingerprint(
        getHandoffToolInvocationName(rawItem.name),
        rawItem,
      );
      recordObservedToolInvocation(
        observed,
        ambiguous,
        item.agent,
        callId,
        fingerprint,
      );
      getAgentInvocationMap(pendingLocalCalls, item.agent).set(callId, {
        toolCall: rawItem,
        identityResolved: true,
        evidence: [item],
      });
      continue;
    }
    if (item instanceof RunToolCallItem) {
      const rawItem = item.rawItem;
      if (
        rawItem.type === 'hosted_tool_call' &&
        (rawItem.providerData?.type === 'mcp_approval_request' ||
          rawItem.name === 'mcp_approval_request')
      ) {
        const providerData = rawItem.providerData as
          { id?: unknown; name?: unknown } | undefined;
        if (
          typeof providerData?.id !== 'string' ||
          providerData.id.length === 0 ||
          typeof providerData.name !== 'string' ||
          providerData.name.length === 0
        ) {
          throw new UserError(
            'RunState contains a hosted MCP approval request without a canonical invocation identity.',
          );
        }
        recordObservedToolInvocation(
          observed,
          ambiguous,
          item.agent,
          providerData.id,
          getToolInvocationFingerprint(providerData.name, rawItem),
        );
        getAgentInvocationMap(pendingHostedMcpCalls, item.agent).set(
          providerData.id,
          { toolCall: rawItem, evidence: [item] },
        );
        continue;
      }
      if (
        rawItem.type === 'hosted_tool_call' &&
        rawItem.name === 'mcp_approval_response'
      ) {
        const providerData = rawItem.providerData as
          { approval_request_id?: unknown } | undefined;
        const callId = providerData?.approval_request_id;
        if (typeof callId !== 'string' || callId.length === 0) {
          throw new UserError(
            'RunState contains a hosted MCP approval response without a non-empty approval request ID.',
          );
        }
        const pending = pendingHostedMcpCalls.get(item.agent)?.get(callId);
        if (!pending || !toolItemsHaveSameCaller(pending.toolCall, rawItem)) {
          getAgentAmbiguousCallIds(ambiguous, item.agent).add(callId);
          observed.get(item.agent)?.delete(callId);
        }
        pendingHostedMcpCalls.get(item.agent)?.delete(callId);
        const fingerprint = observed.get(item.agent)?.get(callId);
        if (
          fingerprint !== undefined &&
          !ambiguous.get(item.agent)?.has(callId)
        ) {
          getAgentInvocationMap(completed, item.agent).set(callId, fingerprint);
          getAgentInvocationMap(evidence, item.agent).set(callId, [
            ...(pending?.evidence ?? []),
            item,
          ]);
        }
        continue;
      }
      if (
        rawItem.type !== 'function_call' &&
        rawItem.type !== 'computer_call' &&
        rawItem.type !== 'shell_call' &&
        rawItem.type !== 'apply_patch_call'
      ) {
        continue;
      }
      const callId = getToolInvocationCallId(rawItem);
      if (!callId) {
        throw new UserError(
          'RunState contains a local tool call without a non-empty call ID.',
        );
      }
      const toolName = getSerializedLocalToolIdentity(
        rawItem,
        approvalNames.get(item.agent) ?? new Map(),
        item.agent,
        item.functionToolStateKey,
        completions?.get(item.agent),
      );
      const agentPending = getAgentInvocationMap(pendingLocalCalls, item.agent);
      const previousPending = agentPending.get(callId);
      if (
        previousPending &&
        getToolInvocationFingerprint('', previousPending.toolCall) !==
          getToolInvocationFingerprint('', rawItem)
      ) {
        getAgentAmbiguousCallIds(ambiguous, item.agent).add(callId);
        agentPending.delete(callId);
        observed.get(item.agent)?.delete(callId);
        continue;
      }
      if (!ambiguous.get(item.agent)?.has(callId)) {
        agentPending.set(callId, {
          toolCall: rawItem,
          identityResolved: toolName !== undefined,
          evidence: [item],
        });
      }
      if (!toolName) {
        continue;
      }
      const fingerprint = getToolInvocationFingerprint(toolName, rawItem);
      recordObservedToolInvocation(
        observed,
        ambiguous,
        item.agent,
        callId,
        fingerprint,
      );
      continue;
    }
    if (
      item instanceof RunToolCallOutputItem ||
      item instanceof RunHandoffOutputItem
    ) {
      if (item instanceof RunHandoffOutputItem) {
        const callId = item.rawItem.callId;
        if (!callId) {
          throw new UserError(
            'RunState contains a handoff output without a non-empty call ID.',
          );
        }
        const pending = pendingLocalCalls.get(item.sourceAgent)?.get(callId);
        if (
          !pending ||
          !toolResultMatchesCall(pending.toolCall, item.rawItem)
        ) {
          getAgentAmbiguousCallIds(ambiguous, item.sourceAgent).add(callId);
          observed.get(item.sourceAgent)?.delete(callId);
        }
        pendingLocalCalls.get(item.sourceAgent)?.delete(callId);
        const fingerprint = observed.get(item.sourceAgent)?.get(callId);
        if (
          fingerprint !== undefined &&
          !ambiguous.get(item.sourceAgent)?.has(callId)
        ) {
          getAgentInvocationMap(completed, item.sourceAgent).set(
            callId,
            fingerprint,
          );
          getAgentInvocationMap(evidence, item.sourceAgent).set(callId, [
            ...(pending?.evidence ?? []),
            item,
          ]);
        }
        continue;
      }
      if (!isTrackedLocalToolResult(item.rawItem)) {
        continue;
      }
      const callId = getLocalToolResultCallId(item.rawItem);
      if (!callId) {
        throw new UserError(
          'RunState contains a local tool output without a non-empty call ID.',
        );
      }
      const pending = pendingLocalCalls.get(item.agent)?.get(callId);
      if (
        !pending ||
        !pending.identityResolved ||
        !toolResultMatchesCall(pending.toolCall, item.rawItem)
      ) {
        getAgentAmbiguousCallIds(ambiguous, item.agent).add(callId);
        observed.get(item.agent)?.delete(callId);
      }
      pendingLocalCalls.get(item.agent)?.delete(callId);
      const fingerprint = callId
        ? observed.get(item.agent)?.get(callId)
        : undefined;
      if (
        callId &&
        fingerprint !== undefined &&
        !ambiguous.get(item.agent)?.has(callId)
      ) {
        getAgentInvocationMap(completed, item.agent).set(callId, fingerprint);
        getAgentInvocationMap(evidence, item.agent).set(callId, [
          ...(pending?.evidence ?? []),
          item,
        ]);
      }
    }
  }
  return { completed, ambiguous, evidence };
}

function getInferredCompletionEvidence(
  inferredInvocations: ReturnType<typeof inferCompletedToolInvocations>,
  agent: Agent<any, any>,
  callId: string,
  fingerprint: string,
) {
  const inferredEvidence = inferredInvocations.evidence.get(agent)?.get(callId);
  const outputItem = inferredEvidence?.at(-1);
  return outputItem && inferredEvidence
    ? findToolInvocationCompletionEvidence(
        agent,
        callId,
        fingerprint,
        outputItem,
        inferredEvidence,
      )
    : undefined;
}

function rebuildLegacyCompletedToolInvocations(
  state: RunState<any, Agent<any, any>>,
  generatedItems: readonly RunItem[],
): void {
  const inferred = inferCompletedToolInvocations(generatedItems);
  state._completedToolInvocations = inferred.completed;
  for (const [agent, invocations] of inferred.completed) {
    for (const [callId, fingerprint] of invocations) {
      const evidence = getInferredCompletionEvidence(
        inferred,
        agent,
        callId,
        fingerprint,
      );
      if (evidence)
        getAgentInvocationMap(
          state._completedToolInvocationEvidence,
          agent,
        ).set(callId, evidence);
    }
  }
  state._ambiguousToolInvocationCallIds = inferred.ambiguous;
}

function getPerCallApprovalIds(record: {
  approved: boolean | string[];
  rejected: boolean | string[];
}): Set<string> {
  return new Set([
    ...(Array.isArray(record.approved) ? record.approved : []),
    ...(Array.isArray(record.rejected) ? record.rejected : []),
  ]);
}

function validateCurrentApprovalInvocationRecords(
  context: z.infer<typeof SerializedRunState>['context'],
): void {
  const invocationRecords = new Map(
    (context.approvalInvocations ?? []).map((record) => [
      record.agentIdentity,
      record.invocations,
    ]),
  );
  for (const record of context.functionApprovals ?? []) {
    const invocations = invocationRecords.get(record.agentIdentity);
    for (const approval of Object.values(record.approvals)) {
      for (const callId of getPerCallApprovalIds(approval)) {
        if (invocations?.[callId] === undefined) {
          throw new UserError(
            'RunState contains a per-call function approval without its canonical invocation binding.',
          );
        }
      }
    }
  }
  for (const record of context.approvalInvocations ?? []) {
    for (const approval of Object.values(record.approvals)) {
      for (const callId of getPerCallApprovalIds(approval)) {
        if (record.invocations[callId] === undefined) {
          throw new UserError(
            'RunState contains a per-call tool approval without its canonical invocation binding.',
          );
        }
      }
    }
  }
}

function isRecoveredHandoffEvidence(
  evidence: ToolInvocationCompletionEvidence,
): boolean {
  return (
    evidence.items[0] instanceof RunHandoffCallItem &&
    evidence.items[1] instanceof RunToolCallOutputItem
  );
}

function getCompletionCallId(
  item: RunToolCallItem | RunToolApprovalItem | RunHandoffCallItem,
): string | undefined {
  if (item instanceof RunHandoffCallItem) return item.rawItem.callId;
  const call = item.rawItem;
  if (call.type === 'program') return undefined;
  if (call.type === 'hosted_tool_call') {
    const providerData = call.providerData as { id?: unknown } | undefined;
    if (typeof providerData?.id === 'string') return providerData.id;
  }
  return getToolInvocationCallId(call);
}

function validateToolInvocationCompletionEvidence(
  agent: Agent<any, any>,
  callId: string,
  evidence: ToolInvocationCompletionEvidence,
): string {
  const [callItem, outputItem] = evidence.items;
  const toolName = getToolInvocationNameFromFingerprint(evidence.fingerprint);
  let toolCall: LocalToolCall | protocol.HostedToolCallItem;
  let expectedToolName: string | undefined;
  let correlated = false;

  if (callItem instanceof RunHandoffCallItem) {
    toolCall = callItem.rawItem;
    expectedToolName = getHandoffToolInvocationName(toolCall.name);
    correlated =
      callItem.agent === agent &&
      ((outputItem instanceof RunHandoffOutputItem &&
        outputItem.sourceAgent === agent) ||
        (outputItem instanceof RunToolCallOutputItem &&
          outputItem.agent === agent &&
          outputItem.executionStatus === 'executed' &&
          outputItem.rawItem.type === 'function_call_result' &&
          outputItem.rawItem.status === 'completed')) &&
      toolResultMatchesCall(toolCall, outputItem.rawItem);
  } else if (
    callItem instanceof RunToolCallItem ||
    callItem instanceof RunToolApprovalItem
  ) {
    const rawToolCall = callItem.rawItem;
    if (rawToolCall.type === 'hosted_tool_call') {
      toolCall = rawToolCall;
      const providerData = toolCall.providerData as
        { name?: unknown } | undefined;
      const hostedToolName =
        typeof providerData?.name === 'string'
          ? providerData.name
          : callItem instanceof RunToolApprovalItem
            ? callItem.name
            : undefined;
      expectedToolName = hostedToolName
        ? getHostedMcpApprovalToolName(hostedToolName, toolCall)
        : undefined;
      const outputProviderData =
        outputItem instanceof RunToolCallItem &&
        outputItem.rawItem.type === 'hosted_tool_call'
          ? (outputItem.rawItem.providerData as
              { approval_request_id?: unknown } | undefined)
          : undefined;
      correlated =
        callItem.agent === agent &&
        outputItem instanceof RunToolCallItem &&
        outputItem.agent === agent &&
        outputItem.rawItem.type === 'hosted_tool_call' &&
        outputItem.rawItem.name === 'mcp_approval_response' &&
        outputProviderData?.approval_request_id === callId &&
        toolItemsHaveSameCaller(toolCall, outputItem.rawItem);
    } else if (
      rawToolCall.type === 'function_call' ||
      rawToolCall.type === 'computer_call' ||
      rawToolCall.type === 'shell_call' ||
      rawToolCall.type === 'apply_patch_call'
    ) {
      toolCall = rawToolCall;
      expectedToolName =
        toolCall.type === 'function_call'
          ? callItem instanceof RunToolApprovalItem
            ? (callItem.functionToolStateKey ?? callItem.name)
            : callItem.functionToolStateKey !== undefined
              ? getSerializedLocalToolIdentity(
                  toolCall,
                  new Map(),
                  agent,
                  callItem.functionToolStateKey,
                )
              : getFunctionToolLegacyStateKeyFromStateKey(toolName ?? '') ===
                  getFunctionToolLegacyStateKeyFromStateKey(
                    getFunctionToolStateKeyForCall(toolCall, toolCall.name) ??
                      '',
                  )
                ? toolName
                : undefined
          : callItem instanceof RunToolApprovalItem
            ? callItem.name
            : toolName;
      correlated =
        callItem.agent === agent &&
        outputItem instanceof RunToolCallOutputItem &&
        outputItem.agent === agent &&
        isTrackedLocalToolResult(outputItem.rawItem) &&
        toolResultMatchesCall(toolCall, outputItem.rawItem);
    } else {
      throw new UserError(
        'RunState completed tool invocation evidence contains an unsupported call item.',
      );
    }
  } else {
    throw new UserError(
      'RunState completed tool invocation evidence is missing its canonical call item.',
    );
  }

  if (
    !toolName ||
    !expectedToolName ||
    expectedToolName !== toolName ||
    getCompletionCallId(callItem) !== callId ||
    getToolInvocationFingerprint(toolName, toolCall) !== evidence.fingerprint ||
    !correlated
  ) {
    throw new UserError(
      'RunState completed tool invocation evidence is not a correlated canonical completion.',
    );
  }
  return evidence.fingerprint;
}

function findToolInvocationCompletionEvidence(
  agent: Agent<any, any>,
  callId: string,
  fingerprint: string,
  outputItem: RunItem,
  candidates: readonly RunItem[],
): ToolInvocationCompletionEvidence | undefined {
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];
    if (candidate === outputItem) {
      continue;
    }
    const evidence: ToolInvocationCompletionEvidence = {
      fingerprint,
      items: [candidate, outputItem],
    };
    try {
      validateToolInvocationCompletionEvidence(agent, callId, evidence);
      return evidence;
    } catch (error) {
      if (!(error instanceof UserError)) {
        throw error;
      }
    }
  }
  return undefined;
}

function getCompletionOutputCallId(
  item: RunItem,
  agent: Agent<any, any>,
): string | undefined {
  if (item instanceof RunHandoffOutputItem) {
    return item.sourceAgent === agent ? item.rawItem.callId : undefined;
  }
  if (item instanceof RunToolCallOutputItem) {
    return item.agent === agent && isTrackedLocalToolResult(item.rawItem)
      ? getLocalToolResultCallId(item.rawItem)
      : undefined;
  }
  if (
    item instanceof RunToolCallItem &&
    item.agent === agent &&
    item.rawItem.type === 'hosted_tool_call' &&
    item.rawItem.name === 'mcp_approval_response'
  ) {
    const providerData = item.rawItem.providerData as
      { approval_request_id?: unknown } | undefined;
    return typeof providerData?.approval_request_id === 'string'
      ? providerData.approval_request_id
      : undefined;
  }
  return undefined;
}

type CompletionItems = { calls: RunItem[]; outputs: RunItem[] };

// Keep every candidate in history order. The validator still decides which
// call matches an output, including when approvals share the same call ID.
function indexCompletionItems(
  items: readonly RunItem[],
  operation: 'commit' | 'history',
) {
  const index = new Map<Agent<any, any>, Map<string, CompletionItems>>();
  function group(agent: Agent<any, any>, callId: string): CompletionItems {
    const byId = getAgentInvocationMap(index, agent);
    let entry = byId.get(callId);
    if (!entry) {
      entry = { calls: [], outputs: [] };
      byId.set(callId, entry);
    }
    return entry;
  }

  for (const item of items) {
    if (
      item instanceof RunToolCallItem ||
      item instanceof RunToolApprovalItem ||
      item instanceof RunHandoffCallItem
    ) {
      const callId = getCompletionCallId(item);
      if (callId !== undefined) group(item.agent, callId).calls.push(item);
    }
    if (operation === 'commit') continue;
    // Hosted MCP approval responses are themselves RunToolCallItems.
    if (
      item instanceof RunToolCallItem ||
      item instanceof RunToolCallOutputItem ||
      item instanceof RunHandoffOutputItem
    ) {
      const agent =
        item instanceof RunHandoffOutputItem ? item.sourceAgent : item.agent;
      const callId = getCompletionOutputCallId(item, agent);
      if (callId !== undefined) group(agent, callId).outputs.push(item);
    }
  }
  return index;
}

function validateGeneratedHistoryForCompletionEvidence(
  index: ReturnType<typeof indexCompletionItems>,
  agent: Agent<any, any>,
  callId: string,
  evidence: ToolInvocationCompletionEvidence,
): void {
  const group = index.get(agent)?.get(callId);
  if (!group?.outputs.length) return;
  // A handoff filter may have removed the original call from history.
  const candidates = [evidence.items[0], ...group.calls];
  for (const outputItem of group.outputs) {
    if (
      !findToolInvocationCompletionEvidence(
        agent,
        callId,
        evidence.fingerprint,
        outputItem,
        candidates,
      )
    ) {
      throw new UserError(
        'RunState generated item history conflicts with completed tool invocation evidence.',
      );
    }
  }
}

function validateCurrentCompletedToolInvocations(
  state: RunState<any, Agent<any, any>>,
  generatedItems: readonly RunItem[],
  schemaVersion: SupportedSchemaVersion,
): void {
  const historyIndex = indexCompletionItems(generatedItems, 'history');
  const serializedCompleted = state._completedToolInvocations;
  const evidenceCompleted = new Map<Agent<any, any>, Map<string, string>>();
  for (const [agent, invocations] of state._completedToolInvocationEvidence) {
    for (const [callId, evidence] of invocations) {
      if (
        !schemaVersionSupportsV124State(schemaVersion) &&
        isRecoveredHandoffEvidence(evidence)
      ) {
        throw new UserError(
          `Run state schema version ${schemaVersion} does not support recovered handoff evidence.`,
        );
      }
      validateGeneratedHistoryForCompletionEvidence(
        historyIndex,
        agent,
        callId,
        evidence,
      );
      getAgentInvocationMap(evidenceCompleted, agent).set(
        callId,
        validateToolInvocationCompletionEvidence(agent, callId, evidence),
      );
    }
  }

  const inferred = inferCompletedToolInvocations(
    generatedItems,
    state._completedToolInvocationEvidence,
  );
  for (const [agent, invocations] of inferred.completed) {
    const serializedInvocations = serializedCompleted.get(agent);
    for (const [callId, fingerprint] of invocations) {
      if (serializedInvocations?.get(callId) !== fingerprint) {
        throw new UserError(
          'RunState completed tool invocation records do not match the generated item history.',
        );
      }
    }
  }
  for (const [agent, invocations] of serializedCompleted) {
    const evidenceInvocations = evidenceCompleted.get(agent);
    for (const [callId, fingerprint] of invocations) {
      if (evidenceInvocations?.get(callId) !== fingerprint) {
        throw new UserError(
          'RunState completed tool invocation records do not match correlated completion evidence.',
        );
      }
    }
  }
  for (const [agent, invocations] of evidenceCompleted) {
    const serializedInvocations = serializedCompleted.get(agent);
    for (const [callId, fingerprint] of invocations) {
      if (serializedInvocations?.get(callId) !== fingerprint) {
        throw new UserError(
          'RunState completed tool invocation evidence does not match completed invocation authority.',
        );
      }
    }
  }
  const inferredAmbiguous = inferred.ambiguous;
  for (const [agent, callIds] of inferredAmbiguous) {
    const serializedCallIds = state._ambiguousToolInvocationCallIds.get(agent);
    for (const callId of callIds) {
      if (evidenceCompleted.get(agent)?.has(callId)) {
        continue;
      }
      if (!serializedCallIds?.has(callId)) {
        throw new UserError(
          'RunState ambiguous tool invocation records do not match the generated item history.',
        );
      }
    }
  }
}

const serializedAgentSchema = z.object({
  name: z.string(),
  identity: z.string().optional(),
});
type SerializedAgentReference = z.infer<typeof serializedAgentSchema>;

const serializedSpanBase = z.object({
  object: z.literal('trace.span'),
  id: z.string(),
  trace_id: z.string(),
  parent_id: z.string().nullable(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  error: z
    .object({
      message: z.string(),
      data: z.record(z.string(), z.any()).optional(),
    })
    .nullable(),
  span_data: z.record(z.string(), z.any()),
});

type SerializedSpanType = z.infer<typeof serializedSpanBase> & {
  previous_span?: SerializedSpanType;
};

const SerializedSpan: z.ZodType<SerializedSpanType> = serializedSpanBase.extend(
  {
    previous_span: z.lazy(() => SerializedSpan).optional(),
  },
);

const requestUsageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  inputTokensDetails: protocol.TokenDetails.optional(),
  outputTokensDetails: protocol.TokenDetails.optional(),
  endpoint: z.string().optional(),
});

const usageSchema = z.object({
  requests: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  inputTokensDetails: z.array(protocol.TokenDetails).optional(),
  outputTokensDetails: z.array(protocol.TokenDetails).optional(),
  requestUsageEntries: z.array(requestUsageSchema).optional(),
});

// Called only after SerializedRunState validates and bounds every details tree.
// Arrays and nonnumeric leaves need the JSON metadata format introduced in 1.24.
function isNumericTokenDetails(value: unknown): boolean {
  return (
    typeof value === 'number' ||
    (value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.values(value).every(isNumericTokenDetails))
  );
}

function usageSupportsV123(usage: z.infer<typeof usageSchema>): boolean {
  return (
    (usage.inputTokensDetails ?? []).every(isNumericTokenDetails) &&
    (usage.outputTokensDetails ?? []).every(isNumericTokenDetails) &&
    (usage.requestUsageEntries ?? []).every(
      (entry) =>
        isNumericTokenDetails(entry.inputTokensDetails ?? {}) &&
        isNumericTokenDetails(entry.outputTokensDetails ?? {}),
    )
  );
}

const modelResponseSchema = z.object({
  _updatedEffort: z.string().min(1).optional(),
  endTurn: z.boolean().optional(),
  checkpointReason: z.string().min(1).optional(),
  usage: usageSchema,
  output: z.array(protocol.OutputModelItem),
  responseId: z.string().optional(),
  requestId: z.string().optional(),
  providerData: z.record(z.string(), z.any()).optional(),
});

type JsonCompatibleValue =
  | null
  | boolean
  | number
  | string
  | JsonCompatibleValue[]
  | { [key: string]: JsonCompatibleValue };

// A historical string can be either the actual result or a non-JSON value rendered for display.
const unavailableCallbackOutputs = new WeakSet<RunToolCallOutputItem>();

export function assertResumableCallbackOutputs(
  state: RunState<any, any>,
): void {
  for (const item of interruptedCallbackOutputs(state).values()) {
    if (unavailableCallbackOutputs.has(item)) {
      throw new UserError(
        'This checkpoint did not preserve a completed tool result for the toolUseBehavior callback. Continue with the original live RunState.',
      );
    }
  }
}

const INVALID_JSON_COMPATIBLE_VALUE = Symbol('invalidJsonCompatibleValue');

function normalizeJsonCompatibleValue(
  value: unknown,
  lossless = false,
): JsonCompatibleValue | typeof INVALID_JSON_COMPATIBLE_VALUE {
  try {
    return normalizeJsonCompatibleValueInternal(
      value,
      new Set<object>(),
      lossless,
    );
  } catch {
    return INVALID_JSON_COMPATIBLE_VALUE;
  }
}

function normalizeJsonCompatibleValueInternal(
  value: unknown,
  ancestors: Set<object>,
  lossless = false,
): JsonCompatibleValue | typeof INVALID_JSON_COMPATIBLE_VALUE {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (lossless && Object.is(value, -0))) {
      return INVALID_JSON_COMPATIBLE_VALUE;
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    return INVALID_JSON_COMPATIBLE_VALUE;
  }
  if (hasUnsupportedToJsonProtocol(value)) {
    return INVALID_JSON_COMPATIBLE_VALUE;
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0) {
        return INVALID_JSON_COMPATIBLE_VALUE;
      }
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      if (!lengthDescriptor || !('value' in lengthDescriptor)) {
        return INVALID_JSON_COMPATIBLE_VALUE;
      }
      if (
        lossless &&
        (Object.getPrototypeOf(value) !== Array.prototype ||
          Object.getOwnPropertyNames(value).length !==
            lengthDescriptor.value + 1)
      )
        return INVALID_JSON_COMPATIBLE_VALUE;
      const normalized: JsonCompatibleValue[] = [];
      for (let index = 0; index < lengthDescriptor.value; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        if (
          !descriptor ||
          !('value' in descriptor) ||
          (lossless && !descriptor.enumerable)
        ) {
          return INVALID_JSON_COMPATIBLE_VALUE;
        }
        const entry = normalizeJsonCompatibleValueInternal(
          descriptor.value,
          ancestors,
          lossless,
        );
        if (entry === INVALID_JSON_COMPATIBLE_VALUE) {
          return INVALID_JSON_COMPATIBLE_VALUE;
        }
        normalized.push(entry);
      }
      return normalized;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && (lossless || prototype !== null)) {
      return INVALID_JSON_COMPATIBLE_VALUE;
    }
    const entries: Array<[string, JsonCompatibleValue]> = [];
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') {
        return INVALID_JSON_COMPATIBLE_VALUE;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) {
        return INVALID_JSON_COMPATIBLE_VALUE;
      }
      if (!descriptor.enumerable) {
        if (lossless) return INVALID_JSON_COMPATIBLE_VALUE;
        continue;
      }
      if (!('value' in descriptor)) {
        return INVALID_JSON_COMPATIBLE_VALUE;
      }
      const entry = normalizeJsonCompatibleValueInternal(
        descriptor.value,
        ancestors,
        lossless,
      );
      if (entry === INVALID_JSON_COMPATIBLE_VALUE) {
        return INVALID_JSON_COMPATIBLE_VALUE;
      }
      entries.push([key, entry]);
    }
    return Object.fromEntries(entries);
  } finally {
    if (!lossless) ancestors.delete(value);
  }
}

function hasUnsupportedToJsonProtocol(value: object): boolean {
  let current: object | null = value;
  while (current !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(current, 'toJSON');
    if (descriptor) {
      return !('value' in descriptor) || typeof descriptor.value === 'function';
    }
    current = Object.getPrototypeOf(current);
  }
  return false;
}

const jsonCompatibleValueSchema = z.preprocess(
  (value) => normalizeJsonCompatibleValue(value),
  z.custom<JsonCompatibleValue>(
    (value) => value !== INVALID_JSON_COMPATIBLE_VALUE,
    { message: 'Expected JSON-compatible data.' },
  ),
);

const itemSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('input_item'),
    rawItem: protocol.ModelItem,
    agent: serializedAgentSchema,
    inputId: z.string().min(1),
  }),
  z.object({
    type: z.literal('message_output_item'),
    rawItem: protocol.AssistantMessageItem,
    agent: serializedAgentSchema,
  }),
  z.object({
    type: z.literal('tool_search_call_item'),
    rawItem: protocol.ToolSearchCallItem,
    agent: serializedAgentSchema,
  }),
  z.object({
    type: z.literal('tool_search_output_item'),
    rawItem: protocol.ToolSearchOutputItem,
    agent: serializedAgentSchema,
  }),
  z.object({
    type: z.literal('tool_call_item'),
    rawItem: protocol.ToolCallItem.or(protocol.HostedToolCallItem),
    compactionApprovalId: z.string().optional(),
    agent: serializedAgentSchema,
    functionToolStateKey: z.string().optional(),
  }),
  z.object({
    type: z.literal('tool_call_output_item'),
    rawItem: protocol.FunctionCallResultItem.or(protocol.ComputerCallResultItem)
      .or(protocol.ShellCallResultItem)
      .or(protocol.ApplyPatchCallResultItem)
      .or(protocol.ProgramCallResultItem),
    agent: serializedAgentSchema,
    output: jsonCompatibleValueSchema,
    callbackOutputFormat: z.enum(['json', 'display']).optional(),
    customData: z.record(z.string(), z.any()).optional(),
    executionStatus: z.literal('executed').optional(),
    compactionApprovalId: z.string().optional(),
  }),
  z.object({
    type: z.literal('reasoning_item'),
    rawItem: protocol.ReasoningItem,
    agent: serializedAgentSchema,
  }),
  z.object({
    type: z.literal('provider_item'),
    rawItem: protocol.ProviderItem,
    agent: serializedAgentSchema,
  }),
  z.object({
    type: z.literal('compaction_item'),
    rawItem: protocol.CompactionItem,
    agent: serializedAgentSchema,
  }),
  z.object({
    type: z.literal('handoff_call_item'),
    rawItem: protocol.FunctionCallItem,
    agent: serializedAgentSchema,
  }),
  z.object({
    type: z.literal('handoff_output_item'),
    rawItem: protocol.FunctionCallResultItem,
    sourceAgent: serializedAgentSchema,
    targetAgent: serializedAgentSchema,
  }),
  z.object({
    type: z.literal('tool_approval_item'),
    rawItem: protocol.FunctionCallItem.or(protocol.HostedToolCallItem)
      .or(protocol.ComputerUseCallItem)
      .or(protocol.ShellCallItem)
      .or(protocol.ApplyPatchCallItem),
    agent: serializedAgentSchema,
    toolName: z.string().optional(),
    functionToolStateKey: z.string().optional(),
  }),
]);

const serializedToolInvocationCompletionEvidenceItemSchema = z.union([
  z
    .object({
      generatedItemIndex: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      item: itemSchema,
    })
    .strict(),
]);

const serializedToolInvocationCompletionEvidenceSchema = z
  .object({
    fingerprint: z.string(),
    items: z.tuple([
      serializedToolInvocationCompletionEvidenceItemSchema,
      serializedToolInvocationCompletionEvidenceItemSchema,
    ]),
  })
  .strict();

type SerializedToolInvocationCompletionEvidence = z.infer<
  typeof serializedToolInvocationCompletionEvidenceSchema
>;

function serializeAgentInvocationEvidence(
  records: ReadonlyMap<
    Agent<any, any>,
    ReadonlyMap<string, ToolInvocationCompletionEvidence>
  >,
  agentIdentityKeys: ReadonlyMap<Agent<any, any>, string>,
  generatedItems: readonly RunItem[],
): Array<{
  agentIdentity: string;
  invocations: Record<string, SerializedToolInvocationCompletionEvidence>;
}> {
  const serialized: Array<{
    agentIdentity: string;
    invocations: Record<string, SerializedToolInvocationCompletionEvidence>;
  }> = [];
  const generatedItemIndexes = new Map(
    generatedItems.map((item, index) => [item, index]),
  );
  for (const [agent, invocations] of records) {
    const agentIdentity = agentIdentityKeys.get(agent);
    if (!agentIdentity || invocations.size === 0) {
      continue;
    }
    serialized.push({
      agentIdentity,
      invocations: Object.fromEntries(
        [...invocations].map(([callId, evidence]) => [
          callId,
          {
            fingerprint: evidence.fingerprint,
            items: evidence.items.map((item) => {
              const generatedItemIndex = generatedItemIndexes.get(item);
              return generatedItemIndex === undefined
                ? { item: serializeRunItem(item, agentIdentityKeys) }
                : { generatedItemIndex };
            }) as SerializedToolInvocationCompletionEvidence['items'],
          },
        ]),
      ),
    });
  }
  return serialized;
}

function deserializeAgentInvocationEvidence(
  records: ReadonlyArray<{
    agentIdentity: string;
    invocations: Record<string, SerializedToolInvocationCompletionEvidence>;
  }>,
  agentsByIdentity: Map<string, Agent<any, any>>,
  generatedItems: readonly RunItem[],
): Map<Agent<any, any>, Map<string, ToolInvocationCompletionEvidence>> {
  const deserialized = new Map<
    Agent<any, any>,
    Map<string, ToolInvocationCompletionEvidence>
  >();
  const seenAgentIdentities = new Set<string>();
  for (const { agentIdentity, invocations } of records) {
    const agent = agentsByIdentity.get(agentIdentity);
    if (!agent || seenAgentIdentities.has(agentIdentity)) {
      throw new UserError(
        'RunState contains invalid completed tool invocation evidence ownership for the current agent graph.',
      );
    }
    seenAgentIdentities.add(agentIdentity);
    deserialized.set(
      agent,
      new Map(
        Object.entries(invocations).map(([callId, evidence]) => [
          callId,
          {
            fingerprint: evidence.fingerprint,
            items: evidence.items.map((reference) => {
              if ('generatedItemIndex' in reference) {
                const generatedItem =
                  generatedItems[reference.generatedItemIndex];
                if (!generatedItem) {
                  throw new UserError(
                    'RunState completed tool invocation evidence references a missing generated item.',
                  );
                }
                return generatedItem;
              }
              return deserializeItem(reference.item, agentsByIdentity);
            }) as [RunItem, RunItem],
          },
        ]),
      ),
    );
  }
  return deserialized;
}

const serializedTraceSchema = z.object({
  object: z.literal('trace'),
  id: z.string(),
  workflow_name: z.string(),
  group_id: z.string().nullable(),
  metadata: z.record(z.string(), z.any()),
  // Populated only if the trace was created with a per-run tracingApiKey (e.g., Runner.run({ tracing: { apiKey } }))
  // and serialization opts in to include it. By default this is omitted to avoid persisting secrets.
  tracing_api_key: z.string().optional().nullable(),
});

const sandboxSessionStateEnvelopeSchema = z
  .object({
    version: z.union(
      SUPPORTED_SANDBOX_SESSION_STATE_VERSIONS.map((version) =>
        z.literal(version),
      ) as [
        z.ZodLiteral<1>,
        z.ZodLiteral<2>,
        z.ZodLiteral<3>,
        z.ZodLiteral<4>,
        z.ZodLiteral<5>,
        z.ZodLiteral<typeof SANDBOX_SESSION_STATE_VERSION>,
      ],
    ),
    backendId: z.string(),
    environmentPreparation: z.literal('client').optional(),
    manifest: z.record(z.string(), z.any()),
    snapshot: z.record(z.string(), z.any()).nullable().optional(),
    snapshotFingerprint: z.string().nullable().optional(),
    snapshotFingerprintVersion: z.string().nullable().optional(),
    workspaceReady: z.boolean(),
    exposedPorts: z.record(z.string(), z.any()).optional(),
    providerState: z.record(z.string(), z.any()),
  })
  .superRefine((envelope, context) => {
    if (
      envelope.environmentPreparation === 'client' &&
      envelope.version !== SANDBOX_SESSION_STATE_VERSION
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'Client-owned environment preparation requires the current sandbox session envelope version.',
      });
    }
  });

const sandboxSessionEntrySchema = z.object({
  backendId: z.string(),
  currentAgentKey: z.string(),
  currentAgentName: z.string(),
  sessionState: sandboxSessionStateEnvelopeSchema,
  preservedOwnedSession: z.boolean().optional(),
  reuseLiveSession: z.boolean().optional(),
  requiresFreshCreation: z.boolean().optional(),
});

const sandboxStateSchema = z.object({
  backendId: z.string(),
  currentAgentKey: z.string(),
  currentAgentName: z.string(),
  sessionState: sandboxSessionStateEnvelopeSchema,
  sessionsByAgent: z.record(z.string(), sandboxSessionEntrySchema),
});

const handoffInputSnapshotSchema = z.object({
  originalInput: z.string().or(z.array(protocol.ModelItem)),
  generatedItems: z.array(itemSchema),
});

const serializedProcessedResponseSchema = z.object({
  newItems: z.array(itemSchema),
  toolsUsed: z.array(z.string()),
  handoffs: z.array(
    z.object({
      toolCall: z.any(),
      handoff: z.any(),
      targetAgent: serializedAgentSchema.optional(),
    }),
  ),
  functions: z.array(
    z.object({
      toolCall: z.any(),
      tool: z.any(),
      mcpToolBinding: z
        .union([
          z.object({
            serverName: z.string(),
            toolName: z.string(),
            serverIndex: z.number().int().nonnegative().nullable(),
            approvalDefinitionHash: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
          }),
          z.null(),
          z.literal('unknown'),
        ])
        .optional(),
    }),
  ),
  functionToolsNotFound: z
    .array(
      z.object({
        toolCall: z.any(),
        toolName: z.string(),
        // Describes the error only; persisted input cannot select search execution.
        reason: z.literal('not_loaded').optional(),
      }),
    )
    .optional(),
  computerActions: z.array(
    z.object({
      toolCall: z.any(),
      computer: z.any(),
    }),
  ),
  shellActions: z
    .array(
      z.object({
        toolCall: z.any(),
        shell: z.any(),
      }),
    )
    .optional(),
  applyPatchActions: z
    .array(
      z.object({
        toolCall: z.any(),
        applyPatch: z.any(),
      }),
    )
    .optional(),
  mcpApprovalRequests: z
    .array(
      z.object({
        requestItem: z.object({
          // protocol.HostedToolCallItem
          rawItem: z.object({
            type: z.literal('hosted_tool_call'),
            name: z.string(),
            arguments: z.string().optional(),
            status: z.string().optional(),
            output: z.string().optional(),
            caller: protocol.ToolCaller.optional(),
            // this always exists but marked as optional for early version compatibility; when releasing 1.0, we can remove the nullable and optional
            providerData: z.record(z.string(), z.any()).nullable().optional(),
          }),
        }),
        // HostedMCPTool
        mcpTool: z.object({
          type: z.literal('hosted_tool'),
          name: z.literal('hosted_mcp'),
          providerData: z.record(z.string(), z.any()),
        }),
      }),
    )
    .optional(),
});

const currentResponseGeneratedItemOwnershipSchema = z
  .object({
    generatedItemStartIndex: z.number().int().min(0),
    generatedItemEndIndexExclusive: z.number().int().min(0),
    interruptionGeneratedItemIndexes: z.array(
      z.number().int().min(0).nullable(),
    ),
    toolOutputGuardrailResultStartIndex: z.number().int().min(0),
  })
  .strict();

type CurrentResponseGeneratedItemOwnership = z.infer<
  typeof currentResponseGeneratedItemOwnershipSchema
>;

const guardrailFunctionOutputSchema = z.object({
  tripwireTriggered: z.boolean(),
  outputInfo: z.any().optional(),
});

const toolGuardrailBehaviorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('allow') }),
  z.object({
    type: z.literal('rejectContent'),
    message: z.string(),
  }),
  z.object({ type: z.literal('throwException') }),
]);

const toolGuardrailFunctionOutputSchema = z.object({
  outputInfo: z.any().optional(),
  behavior: toolGuardrailBehaviorSchema,
});

const toolGuardrailMetadataSchema = z.object({
  type: z.union([z.literal('tool_input'), z.literal('tool_output')]),
  name: z.string(),
});

const inputGuardrailResultSchema = z.object({
  guardrail: z.object({
    type: z.literal('input'),
    name: z.string(),
  }),
  output: guardrailFunctionOutputSchema,
});

const outputGuardrailResultSchema = z.object({
  guardrail: z.object({
    type: z.literal('output'),
    name: z.string(),
  }),
  agentOutput: z.any(),
  agent: serializedAgentSchema,
  output: guardrailFunctionOutputSchema,
});

const toolInputGuardrailResultSchema = z.object({
  guardrail: toolGuardrailMetadataSchema.extend({
    type: z.literal('tool_input'),
  }),
  output: toolGuardrailFunctionOutputSchema,
});

const toolOutputGuardrailResultSchema = z.object({
  guardrail: toolGuardrailMetadataSchema.extend({
    type: z.literal('tool_output'),
  }),
  output: toolGuardrailFunctionOutputSchema,
});

const approvalRecordSchema = z.object({
  approved: z.array(z.string()).or(z.boolean()),
  rejected: z.array(z.string()).or(z.boolean()),
  messages: z.record(z.string(), z.string()).optional(),
  stickyRejectMessage: z.string().optional(),
  defaultDecision: z.boolean().optional(),
});

function hasIndependentApprovalDefaults(
  context: z.infer<typeof SerializedRunState>['context'],
): boolean {
  const maps = [
    context.approvals,
    context.hostedMcpApprovals,
    context.legacyFunctionApprovals,
    ...(context.functionApprovals ?? []).map((entry) => entry.approvals),
    ...(context.approvalInvocations ?? []).map((entry) => entry.approvals),
  ];
  return maps.some(
    (map) =>
      map &&
      Object.values(map).some((record) => record.defaultDecision !== undefined),
  );
}

const canonicalFunctionToolStateKeySchema = z
  .string()
  .refine(
    (value) => getFunctionToolLegacyStateKeyFromStateKey(value) !== undefined,
    'Function approval keys must use a canonical category-aware identity.',
  );

const functionApprovalsSchema = z.array(
  z.object({
    agentIdentity: z.string(),
    approvals: z.record(
      canonicalFunctionToolStateKeySchema,
      approvalRecordSchema,
    ),
  }),
);

const functionApprovalContextSchema = z.object({
  functionApprovals: functionApprovalsSchema.optional(),
  legacyFunctionApprovals: z
    .record(z.string(), approvalRecordSchema)
    .optional(),
  approvalInvocations: z
    .array(
      z.object({
        agentIdentity: z.string(),
        invocations: z.record(z.string(), z.string()),
        approvedMcpArguments: z.record(z.string(), z.string()).optional(),
        approvals: z.record(z.string(), approvalRecordSchema),
      }),
    )
    .optional(),
});

export const SerializedRunState = z.object({
  $schemaVersion,
  skillCatalog: z
    .object({
      digest: z.string(),
      selections: z.array(z.tuple([z.string(), z.string()])),
      pending: z.array(z.tuple([z.string(), z.string()])),
    })
    .optional(),
  mcpApprovalAgents: z
    .array(
      z.object({
        agentIdentity: z.string(),
        calls: z.array(z.tuple([z.string().min(1), z.string().min(1)])),
      }),
    )
    .optional(),
  currentTurn: z.number(),
  currentAgent: serializedAgentSchema,
  originalInput: z.string().or(z.array(protocol.ModelItem)),
  pendingInput: z.array(protocol.ModelItem).optional(),
  modelResponses: z.array(modelResponseSchema),
  context: z.object({
    usage: usageSchema,
    approvals: z.record(z.string(), approvalRecordSchema),
    hostedMcpApprovals: z.record(z.string(), approvalRecordSchema).optional(),
    ...functionApprovalContextSchema.shape,
    context: z.record(z.string(), z.any()),
    toolInput: z.any().optional(),
  }),
  toolUseTracker: z.record(z.string(), z.array(z.string())),
  maxTurns: z.number().nullable(),
  currentAgentSpan: SerializedSpan.nullable().optional(),
  noActiveAgentRun: z.boolean(),
  inputGuardrailResults: z.array(inputGuardrailResultSchema),
  initialInputGuardrailsCompleted: z.boolean().optional(),
  requiresHandoffInputGuardrails: z.literal(true).optional(),
  outputGuardrailResults: z.array(outputGuardrailResultSchema),
  toolInputGuardrailResults: z
    .array(toolInputGuardrailResultSchema)
    .optional()
    .default([]),
  toolOutputGuardrailResults: z
    .array(toolOutputGuardrailResultSchema)
    .optional()
    .default([]),
  currentTurnInProgress: z.boolean().optional(),
  currentStep: nextStepSchema.optional(),
  lastModelResponse: modelResponseSchema.optional(),
  generatedItems: z.array(itemSchema),
  currentResponseGeneratedItemOwnership:
    currentResponseGeneratedItemOwnershipSchema.optional(),
  pendingAgentToolRuns: z.record(z.string(), z.string()).optional().default({}),
  pendingAgentToolRunAliases: z
    .record(z.string(), z.string())
    .optional()
    .default({}),
  lastProcessedResponse: serializedProcessedResponseSchema.optional(),
  sessionApprovalContinuation: z.literal(true).optional(),
  sessionFilterReceipts: z
    .array(z.string().regex(/^\d+:[a-f0-9]{64}$/))
    .optional(),
  currentTurnPersistedItemCount: z.number().int().min(0).optional(),
  currentTurnSessionWriteCompactedItemCount: z.number().int().min(0).optional(),
  currentTurnDeferredSessionItemIndexes: z
    .array(z.number().int().min(0))
    .optional(),
  currentTurnBlockedSessionStartIndex: z.number().int().min(0).optional(),
  currentTurnExecutedWithSessionBinding: z.literal(true).optional(),
  currentTurnSessionInputItems: z.array(protocol.ModelItem).optional(),
  pendingSessionHistoryTransaction:
    pendingSessionHistoryTransactionSchema.optional(),
  pendingSessionWrite: pendingSessionWriteSchema.optional(),
  completedToolInvocations: z
    .array(
      z.object({
        agentIdentity: z.string(),
        invocations: z.record(z.string(), z.string()),
      }),
    )
    .optional(),
  completedToolInvocationEvidence: z
    .array(
      z.object({
        agentIdentity: z.string(),
        invocations: z.record(
          z.string(),
          serializedToolInvocationCompletionEvidenceSchema,
        ),
      }),
    )
    .optional(),
  ambiguousToolInvocationCallIds: z
    .array(
      z.object({
        agentIdentity: z.string(),
        callIds: z.array(z.string()),
      }),
    )
    .optional(),
  pendingLegacyCompactionSessionItems: z.array(protocol.ModelItem).optional(),
  conversationId: z.string().optional(),
  previousResponseId: z.string().optional(),
  reasoningItemIdPolicy: z.enum(['preserve', 'omit']).optional(),
  sessionReasoningItemIds: z.array(z.string()).nonempty().optional(),
  trace: serializedTraceSchema.nullable(),
  sandbox: sandboxStateSchema.optional(),
});

// Older pending child snapshots may be opaque. Inspect only the version and the
// fields needed for preflight before an approved sibling can start executing.
function readChildSnapshot(serialized: string) {
  try {
    const nested: unknown = JSON.parse(serialized);
    if (nested && typeof nested === 'object' && '$schemaVersion' in nested) {
      return nested;
    }
  } catch {
    // Preserve the existing opaque nested state boundary.
  }
}

const pendingSandboxState = SerializedRunState.pick({
  sandbox: true,
  pendingAgentToolRuns: true,
});

// A workspace can only collide with a separate branch using the same saved
// ID. Find those paths before restoring any live child bindings.
function sharedSnapshotPaths(children: Iterable<string>) {
  const first = new Map<string, string[]>();
  const shared = new Set<string>();
  function visit(serialized: string, ancestors: string[]): Set<string> {
    const child = pendingSandboxState.safeParse(
      readChildSnapshot(serialized),
    ).data;
    const ids = new Set<string>();
    if (!child) return ids;
    const path = [...ancestors, serialized];
    for (const nested of Object.values(child.pendingAgentToolRuns)) {
      for (const id of visit(nested, path)) ids.add(id);
    }
    // Keep the deepest path for each ID. It includes every ancestor that
    // might use the same ID in another store. The manager checks one chain.
    const sandbox = child.sandbox;
    if (sandbox) {
      for (const entry of [
        sandbox,
        ...Object.values(sandbox.sessionsByAgent),
      ]) {
        const snapshot = entry.sessionState.snapshot;
        if (snapshot?.type !== 'remote' || ids.has(snapshot.id)) continue;
        ids.add(snapshot.id);
        const previous = first.get(snapshot.id);
        if (!previous) {
          first.set(snapshot.id, path);
          continue;
        }
        for (const step of previous) shared.add(step);
        for (const step of path) shared.add(step);
      }
    }
    return ids;
  }
  for (const child of children) visit(child, []);
  return shared;
}

// A sandbox may rebuild its tool table after admission. Check the selected
// invocation against the final dispatch table before publishing that table.
const snapshotBindings = new WeakMap<
  ToolRunFunction<any>,
  ToolRunFunction<any>
>();
const checkedSnapshotChildren = new WeakSet<RunState<any, any>>();

function clearSnapshotBindings(state: RunState<any, any>) {
  for (const run of state._lastProcessedResponse?.functions ?? []) {
    if (!snapshotBindings.delete(run)) continue;
    const child = preparedAgentToolResumes.get(run)?.state;
    if (child) {
      checkedSnapshotChildren.delete(child);
      clearSnapshotBindings(child);
    }
  }
}

export function needsSnapshotToolRehydration(run: ToolRunFunction<any>) {
  const selected = snapshotBindings.get(run);
  return selected !== undefined && selected !== run;
}

async function selectSnapshotTool(
  state: RunState<any, any>,
  run: ToolRunFunction<any>,
  context: RunContext<any>,
) {
  const agent: Agent<any, any> = state._currentAgent;
  if (
    run.preserveToolOnExecutionRehydration ||
    (!isSandboxAgent(agent) &&
      !processedResponseRequiresExecutionToolRehydration(
        state._lastProcessedResponse,
      ))
  )
    return run;

  // Limit enablement to this route. Exact search results retain their own
  // binding. The normal lookup gives precedence to the last enabled tool.
  const candidates = agent.tools.filter(
    (tool) =>
      tool.type === 'function' &&
      getFunctionToolStateKeyForResolvedCall(run.toolCall, tool),
  );
  if (!candidates.length) return run;
  const enabled = await getEnabledAgentTools(agent, context, candidates);
  const functions = enabled.filter((tool) => tool.type === 'function');
  const tool = resolveFunctionToolCall(
    run.toolCall,
    buildFunctionToolLookupMap(functions),
  );
  if (
    !tool ||
    getAgentToolSourceAgent(tool) !== getAgentToolSourceAgent(run.tool)
  ) {
    throwCurrentResponseOwnershipError('ambiguous nested approval');
  }
  if (tool.invoke === run.tool.invoke) return run;
  return createToolRunFunction({
    toolCall: run.toolCall,
    tool,
    availableFunctionTools: functions,
    mcpToolBinding: run.mcpToolBinding,
  });
}

// Check all pending owners together before dispatch. A failed worker can
// otherwise consume one child and leave its sibling alone on the next retry.
export async function assertDistinctAgentToolSnapshots(
  state: RunState<any, any>,
  parent?: SandboxRunConfig,
) {
  // A prepared child inherits this attempt's selections. A new top-level
  // approval can reuse the response even after one of its siblings finished.
  if (checkedSnapshotChildren.delete(state)) return;
  clearSnapshotBindings(state);
  if (!state._pendingAgentToolRuns.size) return;
  const paths = sharedSnapshotPaths(state._pendingAgentToolRuns.values());
  if (!paths.size) return;
  const sources = new Map<RemoteSnapshotStore, Set<string>>();

  // Publish only after every branch passes. A failed attempt must not pin
  // the current choice of a live wrapper's conditional tools on retry.
  const publish: (() => void)[] = [];
  async function visit(
    state: RunState<any, any>,
    context: RunContext<any>,
    parent?: SandboxRunConfig,
  ) {
    for (const [key, previous] of getPendingAgentToolRuns(state)) {
      const serialized = state._pendingAgentToolRuns.get(key)!;
      if (!paths.has(serialized) || !getAgentToolHandoffConfig(previous.tool))
        continue;
      const run = await selectSnapshotTool(state, previous, context);
      publish.push(() => snapshotBindings.set(previous, run));
      const binding = getAgentToolHandoffConfig(run.tool)!;
      const child = pendingSandboxState.parse(readChildSnapshot(serialized));
      const config = binding.resumeSandbox(parent);
      const source = pendingSnapshotSource(child.sandbox, config);
      if (source?.ids.some((id) => sources.get(source.store)?.has(id)))
        throw new ChildCheckpointError('sandbox');

      if (
        Object.values(child.pendingAgentToolRuns).some((value) =>
          paths.has(value),
        )
      ) {
        const cached = preparedAgentToolResumes.get(run);
        const prepared =
          cached?.serialized === serialized
            ? cached
            : await preparePendingAgentTool(
                state,
                run,
                serialized,
                state.getInterruptions(),
                context,
              );
        // Deserialization may precede approval. Use the same context merge
        // as invocation without modifying the cached child during admission.
        const input = prepared.input?.result;
        const { contextOverride } = binding.resumeContext(
          context,
          input?.success ? input.value : undefined,
          prepared.state._context,
        );
        await visit(
          prepared.state,
          contextOverride ?? prepared.state._context,
          config,
        );
        publish.push(() => {
          preparedAgentToolResumes.set(run, prepared);
          checkedSnapshotChildren.add(prepared.state);
        });
      }

      if (source) {
        let ids = sources.get(source.store);
        if (!ids) sources.set(source.store, (ids = new Set()));
        for (const id of source.ids) ids.add(id);
      }
    }
  }
  await visit(state, state._context, parent);
  for (const commit of publish) commit();
}

function pendingSnapshotSource(
  sandbox: z.infer<typeof sandboxStateSchema> | undefined,
  config?: SandboxRunConfig,
) {
  if (!sandbox || !config?.client || config.sessionState !== undefined) return;
  const spec = resumeSnapshotSpec(config.client, config);
  if (spec?.type !== 'remote') return;
  const entries = getPreviousSerializedSessionsByAgent(
    sandbox as SerializedSandboxState,
    config.client,
  );
  const ids: string[] = [];
  for (const entry of Object.values(entries)) {
    // The manager adopts preserved sessions before using a provided session.
    if (config.session && !entry.preservedOwnedSession) continue;
    const snapshot = entry.sessionState.snapshot;
    if (snapshot?.type === 'remote') ids.push(snapshot.id);
  }
  return { store: spec.store, ids };
}

/** @internal Project only existing parent interruptions from the deferred invocation. */
export function deferredAgentToolApprovals(
  state: RunState<any, any>,
  run: ToolRunFunction<any>,
  approvals: RunToolApprovalItem[],
): RunToolApprovalItem[] {
  const { tool, toolCall, availableFunctionTools } = run;
  const source = getAgentToolSourceAgent(tool);
  if (!source) return [];
  const saved = getFunctionToolStateKeys(tool, availableFunctionTools ?? [tool])
    .map((key) => state.getPendingAgentToolRun(key, toolCall.callId))
    .find(Boolean);
  if (!saved) return [];
  const snapshot = SerializedRunState.safeParse(readChildSnapshot(saved)).data;
  if (!snapshot) return [];
  // A saved ordinal can refer to a different agent after handoff reordering.
  // Use the same route and parent request evidence as child restoration.
  const identities = buildAgentIdentityMap(source);
  if (
    !matchNestedRoute(
      source,
      snapshot,
      identities,
      indexPendingOwners(approvals),
      state._context,
      true,
    )
  )
    return [];
  return pendingRequests(snapshot).flatMap(({ id, key }) => {
    const owner = identities.byIdentity.get(id);
    const approval = approvals.find(
      (candidate) =>
        candidate.agent === owner &&
        stableStringify([candidate.agent.name, candidate.rawItem]) === key,
    );
    return approval ? [approval] : [];
  });
}

// Local MCP approvals share this version. Only descend into a pending run
// when it actually contains a handoff guardrail requirement.
function hasHandoffRequirement(serialized: string): boolean {
  const child = readChildSnapshot(serialized);
  if (!schemaVersionSupportsV127State(child?.$schemaVersion)) return false;
  const { requiresHandoffInputGuardrails, pendingAgentToolRuns } =
    handoffRequirement.parse(child);
  return (
    requiresHandoffInputGuardrails === true ||
    Object.values(pendingAgentToolRuns).some(hasHandoffRequirement)
  );
}

const handoffRequirement = SerializedRunState.pick({
  requiresHandoffInputGuardrails: true,
  pendingAgentToolRuns: true,
});

function findUniqueContiguousIdentityStart(
  items: readonly RunItem[],
  sequence: readonly RunItem[],
): number | undefined {
  if (sequence.length === 0 || sequence.length > items.length) {
    return undefined;
  }
  let match: number | undefined;
  for (let start = 0; start <= items.length - sequence.length; start += 1) {
    if (
      !sequence.every((item, offset) => {
        const candidate = items[start + offset];
        if (candidate === item) {
          return true;
        }
        try {
          return (
            candidate !== undefined &&
            candidate.type === item.type &&
            'rawItem' in candidate &&
            'rawItem' in item &&
            candidate.rawItem === item.rawItem
          );
        } catch {
          return false;
        }
      })
    ) {
      continue;
    }
    if (match !== undefined) {
      return undefined;
    }
    match = start;
  }
  return match;
}

function responseOwnsFunctionCall(
  response: Pick<ModelResponse, 'output'> | undefined,
  call: protocol.FunctionCallItem,
): boolean {
  const matches = response?.output.filter(
    (item): item is protocol.FunctionCallItem =>
      item.type === 'function_call' && item.callId === call.callId,
  );
  if (matches?.length !== 1) return false;
  const candidate = matches[0];
  return (
    getToolInvocationFingerprint(
      getFunctionToolStateKeyForCall(candidate) ?? candidate.name,
      candidate,
    ) ===
    getToolInvocationFingerprint(
      getFunctionToolStateKeyForCall(call) ?? call.name,
      call,
    )
  );
}

function captureCurrentResponseGeneratedItemOwnership(
  state: RunState<any, any>,
): CurrentResponseGeneratedItemOwnership | undefined {
  if (state._currentStep?.type !== 'next_step_interruption') {
    return undefined;
  }
  const processedItems = state._lastProcessedResponse?.newItems ?? [];
  const interruptions = state._currentStep.data.interruptions;
  if (processedItems.length === 0 || interruptions.length === 0) {
    return undefined;
  }
  const generatedItemStartIndex = findUniqueContiguousIdentityStart(
    state._generatedItems,
    processedItems,
  );
  if (generatedItemStartIndex === undefined) {
    return undefined;
  }
  const processedEndIndex = generatedItemStartIndex + processedItems.length;
  const interruptionGeneratedItemIndexes: (number | null)[] = [];
  let previousParentIndex = processedEndIndex - 1;
  let captureNestedOwnership: boolean | undefined;
  for (const interruption of interruptions) {
    const matchingIndexes = state._generatedItems.flatMap((item, index) => {
      if (index < processedEndIndex) {
        return [];
      }
      if (item === interruption) {
        return [index];
      }
      try {
        if ('rawItem' in item && item.rawItem === interruption.rawItem) {
          return [index];
        }
        // A partial live resume can recreate the remaining approval wrapper. In that case,
        // use the existing canonical invocation identity, but only inside the already-proven
        // terminal current-response range and only when it selects one candidate.
        return item instanceof RunToolApprovalItem &&
          item.agent === interruption.agent &&
          getToolInvocationCallId(item.rawItem) ===
            getToolInvocationCallId(interruption.rawItem) &&
          getToolInvocationFingerprint(
            item.functionToolStateKey ?? item.name ?? '',
            item.rawItem,
          ) ===
            getToolInvocationFingerprint(
              interruption.functionToolStateKey ?? interruption.name ?? '',
              interruption.rawItem,
            )
          ? [index]
          : [];
      } catch {
        return [];
      }
    });
    if (
      matchingIndexes.length === 0 &&
      (captureNestedOwnership ??= needsNestedApprovalOwnership(
        state,
        generatedItemStartIndex,
      )) &&
      state._ownsNestedApproval(interruption, interruptions)
    ) {
      interruptionGeneratedItemIndexes.push(null);
      continue;
    }
    if (
      matchingIndexes.length !== 1 ||
      matchingIndexes[0] <= previousParentIndex
    ) {
      return undefined;
    }
    previousParentIndex = matchingIndexes[0];
    interruptionGeneratedItemIndexes.push(previousParentIndex);
  }
  const lastModelResponseIndex = state._modelResponses.lastIndexOf(
    state._lastTurnResponse!,
  );
  if (
    state._lastTurnResponse === undefined ||
    lastModelResponseIndex !== state._modelResponses.length - 1 ||
    state._modelResponses.indexOf(state._lastTurnResponse) !==
      lastModelResponseIndex
  ) {
    return undefined;
  }
  const toolOutputGuardrailResultStartIndex =
    getCurrentResponseToolOutputGuardrailResultStart(state);
  if (
    toolOutputGuardrailResultStartIndex === undefined ||
    toolOutputGuardrailResultStartIndex >
      state._toolOutputGuardrailResults.length
  ) {
    return undefined;
  }
  return {
    generatedItemStartIndex,
    generatedItemEndIndexExclusive: state._generatedItems.length,
    interruptionGeneratedItemIndexes,
    toolOutputGuardrailResultStartIndex,
  };
}

function serializedValuesEqual(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function throwCurrentResponseOwnershipError(
  reason = 'invalid boundary',
): never {
  throw new UserError(
    `RunState current-response generated-item ownership has an ${reason}. Start a new run from safe input.`,
  );
}

function validateCurrentResponseGeneratedItemOwnership(
  stateJson: z.infer<typeof SerializedRunState>,
  ownership: CurrentResponseGeneratedItemOwnership,
): void {
  // Validate only serialized values here, before tool rehydration or caller-owned context work.
  // Deserialized object identity is restored only after the complete terminal boundary is proven.
  const processedItems = stateJson.lastProcessedResponse?.newItems;
  const serializedInterruptions =
    stateJson.currentStep?.type === 'next_step_interruption' &&
    Array.isArray(stateJson.currentStep.data?.interruptions)
      ? stateJson.currentStep.data.interruptions
      : undefined;
  const generatedEnd = ownership.generatedItemEndIndexExclusive;
  const processedEnd =
    ownership.generatedItemStartIndex + (processedItems?.length ?? 0);
  if (
    !processedItems ||
    processedItems.length === 0 ||
    !serializedInterruptions ||
    serializedInterruptions.length === 0 ||
    !stateJson.lastModelResponse ||
    stateJson.modelResponses.length === 0 ||
    generatedEnd !== stateJson.generatedItems.length ||
    ownership.generatedItemStartIndex >= generatedEnd ||
    processedEnd > generatedEnd ||
    ownership.interruptionGeneratedItemIndexes.length !==
      serializedInterruptions.length ||
    ownership.toolOutputGuardrailResultStartIndex >
      stateJson.toolOutputGuardrailResults.length ||
    !serializedValuesEqual(
      stateJson.lastModelResponse,
      stateJson.modelResponses.at(-1),
    )
  ) {
    throwCurrentResponseOwnershipError();
  }
  for (const [offset, processedItem] of processedItems.entries()) {
    if (
      !serializedValuesEqual(
        processedItem,
        stateJson.generatedItems[ownership.generatedItemStartIndex + offset],
      )
    ) {
      throwCurrentResponseOwnershipError();
    }
  }
  const interruptionIndexes = new Set<number>();
  let previousParentIndex = processedEnd - 1;
  for (const [
    offset,
    interruptionIndex,
  ] of ownership.interruptionGeneratedItemIndexes.entries()) {
    const parsedInterruption = itemSchema.safeParse(
      serializedInterruptions[offset],
    );
    if (interruptionIndex === null) {
      if (
        !schemaVersionSupportsV124State(stateJson.$schemaVersion) ||
        !parsedInterruption.success ||
        parsedInterruption.data.type !== 'tool_approval_item' ||
        parsedInterruption.data.rawItem.type !== 'function_call'
      ) {
        throwCurrentResponseOwnershipError('invalid child approval');
      }
      // The pending invocation is checked against the configured asTool source after rehydration.
      continue;
    }
    const mismatch = !serializedValuesEqual(
      parsedInterruption.success ? parsedInterruption.data : undefined,
      stateJson.generatedItems[interruptionIndex],
    );
    if (
      !parsedInterruption.success ||
      parsedInterruption.data.type !== 'tool_approval_item' ||
      interruptionIndex <= previousParentIndex ||
      interruptionIndex >= generatedEnd ||
      mismatch
    ) {
      throwCurrentResponseOwnershipError(
        mismatch ? 'interruption content mismatch' : 'interruption index error',
      );
    }
    previousParentIndex = interruptionIndex;
    interruptionIndexes.add(interruptionIndex);
  }
  const unownedApproval = stateJson.generatedItems
    .slice(processedEnd, generatedEnd)
    .some(
      (item, offset) =>
        item.type === 'tool_approval_item' &&
        !interruptionIndexes.has(processedEnd + offset),
    );
  if (unownedApproval) {
    throwCurrentResponseOwnershipError();
  }
}

export type FinalOutputSource =
  'error_handler' | 'turn_resolution' | 'tool_result';

type ToolSearchRuntimeToolEntry<TContext = UnknownContext> = {
  order: number;
  tools: Tool<TContext>[];
};

type ToolSearchRuntimeToolState<TContext = UnknownContext> = {
  keyedEntries: Map<string, ToolSearchRuntimeToolEntry<TContext>>;
  routedOwners: Map<
    string,
    {
      entry: ToolSearchRuntimeToolEntry<TContext>;
      tool: Tool<TContext>;
      toolIndex: number;
    }
  >;
  nextOrder: number;
};

// Restoration validates call bindings even before their first publication.
function interruptionSnapshots(
  state: RunState<any, any>,
): RunToolApprovalItem[] {
  if (state._currentStep?.type !== 'next_step_interruption') {
    return [];
  }
  const interruptions = state._currentStep.data.interruptions;
  return Array.isArray(interruptions)
    ? (interruptions as RunToolApprovalItem[]).map((item) =>
        state._context._bindMcpApprovalRequest(
          cloneInterruptionSnapshot(item),
          item,
        ),
      )
    : [];
}

function cloneInterruptionSnapshot(
  interruption: RunToolApprovalItem,
): RunToolApprovalItem {
  let rawItem: RunToolApprovalItem['rawItem'];
  try {
    rawItem = structuredClone(interruption.rawItem);
  } catch {
    throw new UserError(
      'Cannot read RunState interruptions because an interruption raw item is not cloneable.',
    );
  }
  if (containsSharedArrayBuffer(rawItem)) {
    throw new UserError(
      'Cannot read RunState interruptions because an interruption raw item contains shared memory.',
    );
  }

  const snapshot = new RunToolApprovalItem(
    rawItem,
    interruption.agent,
    interruption.toolName,
    interruption.functionToolStateKey,
  );
  bindMcpApprovalArguments(snapshot, interruption);
  copyPreparedArguments(interruption, snapshot);
  return snapshot;
}

function containsSharedArrayBuffer(value: unknown): boolean {
  if (typeof SharedArrayBuffer === 'undefined') {
    return false;
  }

  const visited = new Set<object>();
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== 'object') {
      continue;
    }
    if (current instanceof SharedArrayBuffer) {
      return true;
    }
    if (
      ArrayBuffer.isView(current) &&
      current.buffer instanceof SharedArrayBuffer
    ) {
      return true;
    }
    if (
      typeof WebAssembly !== 'undefined' &&
      current instanceof WebAssembly.Memory &&
      current.buffer instanceof SharedArrayBuffer
    ) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (current instanceof Map) {
      for (const [key, entry] of current) {
        pending.push(key, entry);
      }
      continue;
    }
    if (current instanceof Set) {
      for (const entry of current) {
        pending.push(entry);
      }
      continue;
    }
    for (const key of Reflect.ownKeys(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (descriptor && 'value' in descriptor) {
        pending.push(descriptor.value);
      }
    }
  }

  return false;
}

/**
 * Serializable snapshot of an agent's run, including context, usage and trace.
 * While this class has publicly writable properties (prefixed with `_`), they are not meant to be
 * used directly. To read these properties, use the `RunResult` instead.
 *
 * Manipulation of the state directly can lead to unexpected behavior and should be avoided.
 * Instead, use the `approve` and `reject` methods to interact with the state.
 */
export class RunState<TContext, TAgent extends Agent<any, any>> {
  /**
   * Current turn number in the conversation.
   */
  public _currentTurn = 0;
  /**
   * Whether the current turn has already been counted (useful when resuming mid-turn).
   */
  public _currentTurnInProgress = false;
  /** Whether the complete initial input guardrail batch passed, including an empty batch. */
  public _initialInputGuardrailsCompleted = false;
  /** @internal A requirement on current configuration, never a stored verdict. */
  public _requiresHandoffInputGuardrails = false;

  /** @internal Live admission only. Cancelled model turns keep their own turn count. */
  public _checkingHandoffInput = false;

  #assertHandoffCheckSettled(): void {
    if (this._checkingHandoffInput) {
      throw new UserError(
        'Cannot save or resume a handoff in progress. Wait for the input guardrails to settle.',
      );
    }
  }

  /** @internal */
  async _assertHandoffGuardrails(enabled: boolean): Promise<void> {
    this.#assertHandoffCheckSettled();
    if (this._requiresHandoffInputGuardrails && !enabled) {
      throw new UserError(
        'This RunState requires runHandoffInputGuardrails: true. Enable it and retry the same state.',
        this,
      );
    }
    // A parent already restored these bindings. Recheck the live settings
    // without asking isEnabled to choose a second set of tools.
    const prepared = this.#preparedChildGuardrails;
    this.#preparedChildGuardrails = undefined;
    if (prepared) return prepared();
    await this._assertPendingChildGuardrails(
      this._lastProcessedResponse?.functions,
    );
  }

  #preparedChildGuardrails?: () => void;

  /** @internal Reuse the approved input only for the same invocation and implementation. */
  _retainedFunctionToolInput(
    agent: Agent<any, any>,
    { tool, toolCall }: ToolRunFunction<TContext>,
  ) {
    const pending = this._pendingFunctionToolApprovals
      .get(agent)
      ?.get(toolCall.callId);
    return pending?.invoke === tool.invoke &&
      pending.invocation ===
        getToolInvocationFingerprint(
          getFunctionToolQualifiedName(tool) ?? tool.name,
          toolCall,
        )
      ? pending.preparedInput
      : undefined;
  }

  /** @internal Validate the enabled binding at each level before any sibling can execute. */
  async _assertPendingChildGuardrails(
    functions: ToolRunFunction<TContext>[] | undefined,
  ): Promise<void> {
    if (!this._pendingAgentToolRuns.size) return;
    const publish: (() => void)[] = [];
    const validate = await this.#prepareChildGuardrails(functions, publish);
    validate();
    for (const commit of publish) commit();
  }

  async #prepareChildGuardrails(
    functions: ToolRunFunction<TContext>[] | undefined,
    publish: (() => void)[],
  ): Promise<() => void> {
    const checks: (() => void)[] = [];
    for (const [key, serialized] of this._pendingAgentToolRuns) {
      const snapshot = readChildSnapshot(serialized);
      if (!schemaVersionSupportsV127State(snapshot?.$schemaVersion)) continue;
      const child = handoffRequirement.parse(snapshot);
      const nested = Object.values(child.pendingAgentToolRuns).some(
        hasHandoffRequirement,
      );
      if (!child.requiresHandoffInputGuardrails && !nested) continue;
      const run = functions?.find(({ tool, toolCall }) => {
        const owner = getFunctionToolStateKey(tool);
        return (
          owner && getPendingAgentToolRunKey(owner, toolCall.callId) === key
        );
      });
      const config = run && getAgentToolHandoffConfig(run.tool);
      if (!run || !config) {
        throw new UserError(
          'Restore the enabled agent tool for this pending run before resuming.',
        );
      }
      const prepared = preparedAgentToolResumes.get(run);
      preparedAgentToolResumes.delete(run);
      if (child.requiresHandoffInputGuardrails) {
        checks.push(() => {
          if (!config.checksHandoffs()) {
            throw new UserError(
              'This pending agent tool requires runHandoffInputGuardrails: true. Configure the child run and retry the same state.',
            );
          }
        });
      }
      if (!nested && prepared?.serialized !== serialized) continue;
      const { state, input } =
        prepared?.serialized === serialized
          ? prepared
          : await preparePendingAgentTool(
              this,
              run,
              serialized,
              this.getInterruptions(),
            );
      const validate = await state.#prepareChildGuardrails(
        state._lastProcessedResponse?.functions,
        publish,
      );
      checks.push(validate);
      publish.push(() => {
        state.#preparedChildGuardrails = validate;
        preparedAgentToolResumes.set(run, { serialized, state, input });
      });
    }
    // Validate all policies together after asynchronous tool selection settles.
    return () => {
      for (const check of checks) check();
    };
  }
  /**
   * The agent currently handling the conversation.
   */
  public _currentAgent: TAgent;
  /**
   * The root agent that started the run.
   */
  #startingAgent: TAgent;
  /**
   * Original user input prior to any processing.
   */
  public _originalInput: string | AgentInputItem[];
  /**
   * Input staged for admission immediately before the next resumed model call.
   */
  public _pendingInput: AgentInputItem[];
  /**
   * Responses from the model so far.
   */
  public _modelResponses: ModelResponse[];
  /**
   * Conversation identifier when the server manages conversation history.
   */
  public _conversationId: string | undefined;
  /**
   * Latest response identifier returned by the server for server-managed conversations.
   */
  public _previousResponseId: string | undefined;
  /**
   * Runtime options that control how run items are converted into model turn input.
   * This value is serialized so resumed runs keep the same turn-input behavior.
   */
  public _reasoningItemIdPolicy: ReasoningItemIdPolicy | undefined;

  /** @internal Reasoning IDs inherited exclusively from Session history. */
  _sessionReasoningItemIds?: Set<string>;
  /**
   * Effective model settings used for the most recent model call.
   */
  public _lastModelSettings: ModelSettings | undefined;
  /**
   * Active tracing span for the current agent if tracing is enabled.
   */
  public _currentAgentSpan: Span<AgentSpanData> | undefined;
  /**
   * Run context tracking approvals, usage, and other metadata.
   */
  public _context: RunContext<TContext>;
  /**
   * Runtime-only metadata for the current nested agent-tool invocation.
   */
  public _agentToolInvocation: AgentToolInvocation | undefined;

  /**
   * The usage aggregated for this run. This includes per-request breakdowns when available.
   */
  get usage(): Usage {
    return this._context.usage;
  }
  /**
   * Tracks what tools each agent has used.
   */
  public _toolUseTracker: AgentToolUseTracker;
  /**
   * Serialized pending nested agent runs keyed by tool name and call id.
   */
  public _pendingAgentToolRuns: Map<string, string>;
  /**
   * Pending conditional approval input lives only in the owning RunState.
   * Neither normalized values nor comparison evidence are serialized.
   * @internal
   */
  public _pendingFunctionToolApprovals = new Map<
    Agent<any, any>,
    Map<
      string,
      {
        invocation: string;
        preparedInput?: FunctionToolPreparedInput;
        invoke?: FunctionTool<any, any, any>['invoke'];
      }
    >
  >();
  /**
   * Legacy pending-run keys mapped to their canonical category-aware keys.
   */
  public _pendingAgentToolRunAliases: Map<string, string>;
  /**
   * Canonical invocation fingerprints whose local tool outputs are committed to run history.
   */
  public _completedToolInvocations: Map<Agent<any, any>, Map<string, string>>;
  /**
   * Completed invocations whose supporting run items were removed by a
   * supported history replacement.
   */
  public _completedToolInvocationEvidence: Map<
    Agent<any, any>,
    Map<string, ToolInvocationCompletionEvidence>
  >;
  /**
   * Canonical invocations observed in the active run before their outputs are committed.
   */
  public _observedToolInvocations: Map<Agent<any, any>, Map<string, string>>;
  /**
   * Legacy call IDs whose serialized history cannot identify one canonical invocation.
   */
  public _ambiguousToolInvocationCallIds: Map<Agent<any, any>, Set<string>>;
  /**
   * Items generated by the agent during the run.
   */
  public _generatedItems: RunItem[];
  /**
   * Number of `_generatedItems` already flushed to session storage for the current turn.
   *
   * Persisting the entire turn on every save would duplicate responses and tool outputs.
   * Instead, `saveToSession` appends only the delta since the previous write. This counter
   * tracks how many generated run items from *this turn* were already written so the next
   * save can slice off only the new entries. When a turn is interrupted (e.g., awaiting tool
   * approval) and later resumed, we rewind the counter before continuing so the pending tool
   * output still gets stored.
   */
  public _currentTurnPersistedItemCount: number;
  /** @internal Original input indexes and filter occurrence digests for local Session writes. */
  public _sessionInputReceipt?: Set<number | string>;
  /** @internal A local approval has resolved and the run has not yet paused or completed. */
  public _sessionApprovalContinuation = false;
  /**
   * Persisted-item count whose resumed-write recovery input compaction has settled.
   */
  public _currentTurnSessionWriteCompactedItemCount: number | undefined;
  /**
   * Current-turn item indexes intentionally deferred when a blocked output persisted only a
   * replay-safe subset. A later accepted resume replaces the sparse suffix in original order.
   */
  public _currentTurnDeferredSessionItemIndexes: Set<number>;
  /**
   * First current-turn index governed by the sparse blocked-output session suffix.
   */
  public _currentTurnBlockedSessionStartIndex: number | undefined;
  /**
   * Logical session bound to the current turn before a transaction-aware tool effect can occur.
   */
  public _currentTurnSessionHistoryTransactionSessionId: string | undefined;
  /**
   * Effective reasoning-item ID policy frozen for the current transaction-aware session turn.
   */
  public _currentTurnSessionReasoningItemIdPolicy:
    ReasoningItemIdPolicy | undefined;
  /**
   * Normalized session input frozen before the current transaction-aware model request.
   */
  public _currentTurnSessionHistoryTransactionInputItems:
    AgentInputItem[] | undefined;
  /**
   * Whether the current live batch may later replace its sparse suffix with accepted output.
   */
  public _currentTurnSessionHistoryTransactionCanReplaceAcceptedOutput:
    boolean | undefined;
  /**
   * Current step reconstructed from serialized state. This reference is not serialized and is
   * cleared implicitly when the live runner installs another step.
   */
  public _serializedCurrentStep: NextStep | undefined;
  /**
   * Stable per-run identifier used to derive idempotent session history transaction IDs.
   */
  public _sessionHistoryTransactionId: string;
  /**
   * Transaction reconstruction data awaiting confirmation from the session backend. Its
   * generated-item indexes, operation identity, and post-commit bookkeeping remain stable across
   * retries on the same live RunState; input stays in the separately frozen current-turn snapshot.
   */
  public _pendingSessionHistoryTransaction:
    PendingSessionHistoryTransaction | undefined;
  /**
   * Ordinary Session append whose outcome must be reconciled before another resumed model call.
   */
  public _pendingSessionWrite: PendingSessionWrite | undefined;
  /**
   * Prevents two live resume attempts from executing or reconciling the same resumed Session
   * append concurrently.
   */
  public _resumedSessionWriteInProgress: boolean;
  /**
   * Compaction marker and persisted suffix that an ordinary session must reconcile once after a
   * pre-1.16 snapshot is restored. The field remains serialized until reconciliation succeeds.
   */
  public _pendingLegacyCompactionSessionItems: AgentInputItem[] | undefined;
  /**
   * Maximum allowed turns before forcing termination.
   */
  public _maxTurns: number | null;
  /**
   * Whether the run has an active agent step in progress.
   */
  public _noActiveAgentRun = true;
  /**
   * Last model response for the previous turn.
   */
  public _lastTurnResponse: ModelResponse | undefined;
  /**
   * Results from input guardrails applied to the run.
   */
  public _inputGuardrailResults: InputGuardrailResult[];
  /**
   * Results from output guardrails applied to the run.
   */
  public _outputGuardrailResults: OutputGuardrailResult<any, any>[];
  /**
   * Results from tool input guardrails applied during tool execution.
   */
  public _toolInputGuardrailResults: ToolInputGuardrailResult[];
  /**
   * Results from tool output guardrails applied during tool execution.
   */
  public _toolOutputGuardrailResults: ToolOutputGuardrailResult[];
  /**
   * Next step computed for the agent to take.
   */
  public _currentStep: NextStep | undefined = undefined;
  /**
   * Indicates how the final output was produced for the current run.
   * This value is not serialized.
   */
  public _finalOutputSource: FinalOutputSource | undefined;
  /**
   * Parsed model response after applying guardrails and tools.
   */
  public _lastProcessedResponse: ProcessedResponse<TContext> | undefined =
    undefined;
  /**
   * Trace associated with this run if tracing is enabled.
   */
  public _trace: Trace | null = null;
  /**
   * Runtime-only tool_search-loaded tools, scoped by agent object and preserved across turns for
   * the lifetime of this in-memory run.
   */
  public _toolSearchRuntimeToolsByAgent = new Map<
    Agent<any, any>,
    ToolSearchRuntimeToolState<TContext>
  >();
  /**
   * Persisted sandbox session metadata for sandbox-agent resume.
   */
  public _sandbox: z.infer<typeof sandboxStateSchema> | undefined = undefined;

  constructor(
    context: RunContext<TContext>,
    originalInput: string | AgentInputItem[],
    startingAgent: TAgent,
    maxTurns: number | null,
  ) {
    this._context = context;
    this._agentToolInvocation = undefined;
    this._originalInput = structuredClone(originalInput);
    this._pendingInput = [];
    this._modelResponses = [];
    this._currentAgentSpan = undefined;
    this._currentAgent = startingAgent;
    this.#startingAgent = startingAgent;
    this._reasoningItemIdPolicy = undefined;
    this._toolUseTracker = new AgentToolUseTracker();
    this._pendingAgentToolRuns = new Map();
    this._pendingAgentToolRunAliases = new Map();
    this._completedToolInvocations = new Map();
    this._completedToolInvocationEvidence = new Map();
    this._observedToolInvocations = new Map();
    this._ambiguousToolInvocationCallIds = new Map();
    this._generatedItems = [];
    this._currentTurnPersistedItemCount = 0;
    this._currentTurnSessionWriteCompactedItemCount = undefined;
    this._currentTurnDeferredSessionItemIndexes = new Set();
    this._currentTurnBlockedSessionStartIndex = undefined;
    this._currentTurnSessionHistoryTransactionSessionId = undefined;
    this._currentTurnSessionReasoningItemIdPolicy = undefined;
    this._currentTurnSessionHistoryTransactionInputItems = undefined;
    this._currentTurnSessionHistoryTransactionCanReplaceAcceptedOutput =
      undefined;
    this._serializedCurrentStep = undefined;
    this._sessionHistoryTransactionId = randomUUID();
    this._pendingSessionHistoryTransaction = undefined;
    this._pendingSessionWrite = undefined;
    this._resumedSessionWriteInProgress = false;
    this._pendingLegacyCompactionSessionItems = undefined;
    this._maxTurns = maxTurns;
    this._inputGuardrailResults = [];
    this._outputGuardrailResults = [];
    this._toolInputGuardrailResults = [];
    this._toolOutputGuardrailResults = [];
    this._trace = getCurrentTrace();
  }

  /**
   * Updates server-managed conversation identifiers as a single operation.
   */
  public setConversationContext(
    conversationId?: string,
    previousResponseId?: string,
  ): void {
    this._conversationId = conversationId;
    this._previousResponseId = previousResponseId;
  }

  /**
   * Updates runtime options for converting run items into turn input.
   */
  public setReasoningItemIdPolicy(policy?: ReasoningItemIdPolicy): void {
    this._reasoningItemIdPolicy = policy;
  }

  /**
   * Updates the agent span associated with the current run.
   */
  public setCurrentAgentSpan(span?: Span<AgentSpanData>): void {
    this._currentAgentSpan = span;
  }

  /**
   * Clears the restored trace and current agent span from this run state.
   *
   * Use this before resuming a serialized state when the resumed run should attach
   * to the current ambient trace instead of the trace persisted in the state.
   */
  public clearTrace(): void {
    this._trace = null;
    this._currentAgentSpan = undefined;
  }

  /**
   * Validate and observe a canonical local tool invocation before side effects.
   * @internal
   * @returns Whether the exact invocation already has a committed output.
   */
  _observeToolInvocation(
    agent: Agent<any, any>,
    callId: string,
    fingerprint: string,
  ): boolean {
    const completed = this._preflightToolInvocation(agent, callId, fingerprint);
    if (!completed) {
      getAgentInvocationMap(this._observedToolInvocations, agent).set(
        callId,
        fingerprint,
      );
    }
    return completed;
  }

  /**
   * Validate a canonical local tool invocation without recording it.
   * @internal
   */
  _preflightToolInvocation(
    agent: Agent<any, any>,
    callId: string,
    fingerprint: string,
  ): boolean {
    this._context._validateAgentApprovalInvocation(agent, callId, fingerprint);
    const ambiguous = this._ambiguousToolInvocationCallIds.get(agent);
    if (ambiguous?.has(callId)) {
      throw new ModelBehaviorError(
        `Tool call ID ${callId} has ambiguous invocation history and cannot be executed safely.`,
        this,
      );
    }
    const completed = this._completedToolInvocations.get(agent)?.get(callId);
    if (completed !== undefined) {
      if (completed !== fingerprint) {
        throw new ModelBehaviorError(
          `Tool call ID ${callId} was reused for a different invocation after its output was committed.`,
          this,
        );
      }
      return true;
    }
    const observed = this._observedToolInvocations.get(agent)?.get(callId);
    if (observed !== undefined && observed !== fingerprint) {
      throw new ModelBehaviorError(
        `Tool call ID ${callId} was reused for different tool invocations in the same run.`,
        this,
      );
    }
    return false;
  }

  /**
   * Commit fingerprints for local tool output items added to run history.
   * @internal
   */
  _commitToolInvocations(items: readonly RunItem[]): void {
    let index: ReturnType<typeof indexCompletionItems> | undefined;
    const commit = (
      agent: Agent<any, any>,
      callId: string,
      outputItem: RunItem,
    ): void => {
      const fingerprint = this._observedToolInvocations.get(agent)?.get(callId);
      if (fingerprint === undefined) {
        return;
      }
      index ??= indexCompletionItems(
        [...this._generatedItems, ...items],
        'commit',
      );
      const evidenceCandidates = index.get(agent)?.get(callId)?.calls ?? [];
      const evidence = findToolInvocationCompletionEvidence(
        agent,
        callId,
        fingerprint,
        outputItem,
        evidenceCandidates,
      );
      if (!evidence) {
        return;
      }
      // Preserve the execution-time owner when resuming older pending calls that
      // predate call-item identity metadata. Observed invocations are runtime-only.
      const toolName = getToolInvocationNameFromFingerprint(fingerprint);
      for (const candidate of evidenceCandidates) {
        if (
          toolName !== undefined &&
          candidate instanceof RunToolCallItem &&
          candidate.functionToolStateKey === undefined &&
          candidate.agent === agent &&
          candidate.rawItem.type === 'function_call' &&
          candidate.rawItem.callId === callId &&
          !getToolCallNamespace(candidate.rawItem) &&
          toolName ===
            getFunctionToolLookupKey(
              candidate.rawItem.name,
              candidate.rawItem.name,
            ) &&
          getToolInvocationFingerprint(toolName, candidate.rawItem) ===
            fingerprint
        ) {
          candidate.functionToolStateKey = toolName;
        }
      }
      getAgentInvocationMap(this._completedToolInvocations, agent).set(
        callId,
        fingerprint,
      );
      getAgentInvocationMap(this._completedToolInvocationEvidence, agent).set(
        callId,
        evidence,
      );
      // A handled agent tool error commits an output without a nested run result.
      if (toolName && this.hasPendingAgentToolRun(toolName, callId)) {
        this.clearPendingAgentToolRun(toolName, callId);
      }
    };

    for (const item of items) {
      if (
        item instanceof RunToolCallItem &&
        item.rawItem.type === 'hosted_tool_call' &&
        item.rawItem.name === 'mcp_approval_response'
      ) {
        const providerData = item.rawItem.providerData as
          { approval_request_id?: unknown } | undefined;
        const callId = providerData?.approval_request_id;
        if (typeof callId !== 'string' || callId.length === 0) {
          throw new ModelBehaviorError(
            'Hosted MCP approval response is missing a non-empty approval request ID.',
            this,
          );
        }
        commit(item.agent, callId, item);
        continue;
      }
      if (item instanceof RunHandoffOutputItem) {
        const callId = item.rawItem.callId;
        if (!callId) {
          throw new ModelBehaviorError(
            'Handoff output is missing a non-empty call ID.',
            this,
          );
        }
        commit(item.sourceAgent, callId, item);
        continue;
      }
      if (!(item instanceof RunToolCallOutputItem)) {
        continue;
      }
      if (!isTrackedLocalToolResult(item.rawItem)) {
        continue;
      }
      const callId = getLocalToolResultCallId(item.rawItem);
      if (!callId) {
        throw new ModelBehaviorError(
          'Tool output is missing a non-empty call ID.',
          this,
        );
      }
      commit(item.agent, callId, item);
    }
  }

  /**
   * Replaces generated history after completion evidence has been committed.
   * @internal
   */
  _replaceGeneratedItems(generatedItems: RunItem[]): void {
    this._generatedItems = generatedItems;
  }

  /** @internal Captures an input view without retaining mutable filter-owned items. */
  _captureHandoffInput(
    originalInput: string | AgentInputItem[],
    generatedItems: RunItem[],
  ): NonNullable<PendingSessionWrite['handoffInput']> {
    const identities = buildAgentIdentityMap(this.#startingAgent);
    return structuredClone(
      handoffInputSnapshotSchema.parse({
        originalInput,
        generatedItems: generatedItems.map((item) =>
          serializeRunItem(item, identities.byAgent),
        ),
      }),
    );
  }

  /** @internal Reuses ordinary RunState item reconstruction for the accepted input view. */
  _deserializeHandoffInput(
    input: NonNullable<PendingSessionWrite['handoffInput']>,
  ): { originalInput: string | AgentInputItem[]; generatedItems: RunItem[] } {
    const identities = buildAgentIdentityMap(this.#startingAgent);
    return {
      originalInput: structuredClone(input.originalInput),
      generatedItems: input.generatedItems.map((item) =>
        deserializeItem(item, identities.byIdentity),
      ),
    };
  }

  /** @internal Resolves discovery ownership within the complete starting Agent graph. */
  _getToolSearchAgentName(agent: Agent<any, any>): string | undefined {
    return getToolSearchAgentName(
      agent,
      buildAgentIdentityMap(this.#startingAgent).byAgent.keys(),
    );
  }

  private getOrCreateToolSearchRuntimeToolState(
    agent: Agent<any, any>,
  ): ToolSearchRuntimeToolState<TContext> {
    let state = this._toolSearchRuntimeToolsByAgent.get(agent);
    if (!state) {
      state = {
        keyedEntries: new Map(),
        routedOwners: new Map(),
        nextOrder: 0,
      };
      this._toolSearchRuntimeToolsByAgent.set(agent, state);
    }
    return state;
  }

  public recordToolSearchRuntimeTools(
    agent: Agent<any, any>,
    toolSearchOutput: protocol.ToolSearchOutputItem,
    tools: Tool<TContext>[],
  ): void {
    const runtimeState = this.getOrCreateToolSearchRuntimeToolState(agent);
    const entry: ToolSearchRuntimeToolEntry<TContext> = {
      order: runtimeState.nextOrder++,
      tools,
    };
    const replacementKey = getToolSearchOutputReplacementKey(toolSearchOutput);
    if (replacementKey) {
      const previousEntry = runtimeState.keyedEntries.get(replacementKey);
      if (previousEntry) {
        for (const [routingKey, owner] of runtimeState.routedOwners) {
          if (owner.entry === previousEntry) {
            runtimeState.routedOwners.delete(routingKey);
          }
        }
      }
      runtimeState.keyedEntries.set(replacementKey, entry);
    }

    for (const [toolIndex, tool] of tools.entries()) {
      const routingKey = getToolSearchRuntimeRoutingKey(tool);
      if (!routingKey) {
        continue;
      }
      runtimeState.routedOwners.set(routingKey, {
        entry,
        tool,
        toolIndex,
      });
    }
  }

  public getToolSearchRuntimeToolsForOutput(
    agent: Agent<any, any>,
    toolSearchOutput: protocol.ToolSearchOutputItem,
  ): Tool<TContext>[] {
    const replacementKey = getToolSearchOutputReplacementKey(toolSearchOutput);
    if (!replacementKey) {
      return [];
    }
    const runtimeState = this._toolSearchRuntimeToolsByAgent.get(agent);
    const entry = runtimeState?.keyedEntries.get(replacementKey);
    if (!runtimeState || !entry) {
      return [];
    }
    return entry.tools.filter((tool) => {
      const routingKey = getToolSearchRuntimeRoutingKey(tool);
      return (
        typeof routingKey === 'string' &&
        runtimeState.routedOwners.get(routingKey)?.entry === entry
      );
    });
  }

  public getToolSearchRuntimeTools(agent: Agent<any, any>): Tool<TContext>[] {
    const runtimeState = this._toolSearchRuntimeToolsByAgent.get(agent);
    if (!runtimeState) {
      return [];
    }

    return [...runtimeState.routedOwners.values()]
      .sort(
        (left, right) =>
          left.entry.order - right.entry.order ||
          left.toolIndex - right.toolIndex,
      )
      .map((owner) => owner.tool);
  }

  /**
   * Switches the active agent handling the run.
   */
  public setCurrentAgent(agent: TAgent): void {
    // Cancellation can end the loop before the new agent starts. A protected
    // local checkpoint must never resolve the source plan against the target.
    // Server-managed history still needs the plan for ignored handoff outputs.
    if (
      this._requiresHandoffInputGuardrails &&
      this._currentStep?.type === 'next_step_handoff' &&
      !getServerConversationOwner(
        this._conversationId,
        this._previousResponseId,
      )
    ) {
      this._lastProcessedResponse = undefined;
    }
    this._currentAgent = agent;
  }

  /**
   * Returns the agent currently handling the run.
   */
  get currentAgent(): TAgent {
    return this._currentAgent;
  }

  /**
   * Resets the counter that tracks how many items were persisted for the current turn.
   */
  public resetTurnPersistence(): void {
    this._currentTurnPersistedItemCount = 0;
    this._currentTurnSessionWriteCompactedItemCount = undefined;
    this._currentTurnDeferredSessionItemIndexes.clear();
  }

  /**
   * Rewinds the persisted item counter when pending approvals require re-writing outputs.
   */
  public rewindTurnPersistence(count: number): void {
    if (count <= 0) {
      return;
    }
    this._currentTurnPersistedItemCount = Math.max(
      0,
      this._currentTurnPersistedItemCount - count,
    );
    if (
      this._currentTurnSessionWriteCompactedItemCount !==
      this._currentTurnPersistedItemCount
    ) {
      this._currentTurnSessionWriteCompactedItemCount = undefined;
    }
  }

  /**
   * The history of the agent run. This includes the input items and the new items generated during the run.
   *
   * This can be used as inputs for the next agent run.
   */
  get history(): AgentInputItem[] {
    return getTurnInput(
      this._originalInput,
      this._generatedItems,
      this._reasoningItemIdPolicy,
    );
  }

  /** The active pause, independent of earlier responses and tool approvals. */
  get checkpointReason(): string | undefined {
    return this._currentStep?.type === 'next_step_run_again'
      ? this._currentStep.checkpointReason
      : undefined;
  }

  /** @internal The run has crossed a model checkpoint. */
  get _hasModelCheckpoint(): boolean {
    return this._modelResponses.some(
      (response) => response.checkpointReason !== undefined,
    );
  }

  /** @internal A post-pause approval must settle its write before publication. */
  get _isCheckpointWrite(): boolean {
    return (
      this.checkpointReason !== undefined ||
      (this._currentStep?.type === 'next_step_interruption' &&
        this._hasModelCheckpoint)
    );
  }

  /** Whether another model call fits in the original turn budget. */
  get hasRemainingTurns(): boolean {
    return this._maxTurns === null || this._currentTurn < this._maxTurns;
  }

  /**
   * Returns a copy of input staged for the next resumed model call.
   */
  get pendingInput(): AgentInputItem[] {
    return structuredClone(this._pendingInput);
  }

  /**
   * Stages input for admission immediately before the next resumed model call.
   * When a server-managed turn defers all staged input through the input filter,
   * more input can be appended while a function tool runs with `run_llm_again`.
   * If the same response requests a function tool and a handoff, stage input before
   * deciding approvals. The receiving agent can see it after transfer, or the source
   * agent if it handles a handoff error. This leaves tool arguments and approvals unchanged.
   */
  addInput(input: string | AgentInputItem[]): void {
    const currentStep = this._currentStep;
    if (
      currentStep?.type !== 'next_step_interruption' &&
      currentStep?.type !== 'next_step_run_again'
    ) {
      throw new UserError('Cannot add input to a terminal RunState', this);
    }
    if (!this.hasRemainingTurns && !this._currentTurnInProgress) {
      throw new UserError(
        'Cannot add input to a RunState with no remaining model turns',
        this,
      );
    }
    if (currentStep.type === 'next_step_interruption') {
      if (
        currentStep.data?.responseAccepted === true &&
        !deferredInputTools.get(currentStep)?.active
      ) {
        throw new UserError(
          'Cannot add input while an accepted model response is awaiting local processing',
          this,
        );
      }
      const toolUseBehavior = this._currentAgent.toolUseBehavior;
      const interruptions = interruptionSnapshots(this);
      const stopsBeforeNextModel =
        (typeof toolUseBehavior === 'object' &&
          completedToolMayStopResume(this, toolUseBehavior.stopAtToolNames)) ||
        toolUseBehavior === 'stop_on_first_tool' ||
        (typeof toolUseBehavior === 'object' &&
          toolUseBehavior.stopAtToolNames.some((toolName) =>
            interruptions.some(
              (item) =>
                item.name === toolName ||
                (item.rawItem.type === 'function_call' &&
                  getToolCallName(item.rawItem) === toolName),
            ),
          ));
      // A pending handoff takes precedence over tool finalization. After a
      // decision, a failed invocation or filter can leave the same step in place.
      if (
        (stopsBeforeNextModel || typeof toolUseBehavior === 'function') &&
        !(
          hasPendingHandoff(this) &&
          interruptions.some((item) => item.rawItem.type === 'function_call') &&
          !hasLocalToolDecision(this._context, interruptions)
        )
      ) {
        throw new UserError(
          'Cannot add input to an interrupted RunState whose tool result may end the run',
          this,
        );
      }
    }

    const normalized = toAgentInputList(input).map((item) =>
      protocol.ModelItem.parse(item),
    );
    this._pendingInput.push(...structuredClone(normalized));
  }

  /**
   * Removes all input staged for the next resumed model call.
   */
  clearPendingInput(): void {
    this._pendingInput = [];
  }

  /**
   * Returns pending approvals ready for review. New approvals after a model pause or in a resumed mixed turn wait for their Session write.
   */
  getInterruptions(): RunToolApprovalItem[] {
    if (this._pendingSessionWrite?.unpublishedApprovals) return [];
    return interruptionSnapshots(this);
  }

  /** @internal Proves a propagated approval belongs to exactly one pending child invocation. */
  _ownsNestedApproval(
    interruption: RunToolApprovalItem,
    interruptions: readonly RunToolApprovalItem[],
  ): boolean {
    const { agent, rawItem } = interruption;
    if (
      agent === this._currentAgent ||
      rawItem.type !== 'function_call' ||
      interruptions.filter(
        (item) =>
          item.agent === agent &&
          getToolInvocationCallId(item.rawItem) === rawItem.callId,
      ).length !== 1
    ) {
      return false;
    }
    // Child snapshots use identities relative to their own starting agent.
    // An asTool source is the root of its own identity map, including when names collide.
    const expected = itemSchema.safeParse({
      ...interruption.toJSON(),
      agent: { name: agent.name },
    });
    if (!expected.success) return false;
    let found = false;
    for (const run of this._lastProcessedResponse?.functions ?? []) {
      if (getAgentToolSourceAgent(run.tool) !== agent) continue;
      const [key] = getFunctionToolStateKeys(
        run.tool,
        run.availableFunctionTools ?? [run.tool],
      );
      if (!key) continue;
      const pending = this.getPendingAgentToolRun(key, run.toolCall.callId);
      if (!pending) continue;
      try {
        const child = SerializedRunState.parse(JSON.parse(pending));
        if (
          child.currentStep?.type !== 'next_step_interruption' ||
          !Array.isArray(child.currentStep.data?.interruptions)
        )
          return false;
        for (const [
          offset,
          entry,
        ] of child.currentStep.data.interruptions.entries()) {
          const candidate = itemSchema.parse(entry);
          if (
            candidate.type !== 'tool_approval_item' ||
            candidate.rawItem.type !== 'function_call' ||
            candidate.rawItem.callId !== rawItem.callId
          )
            continue;
          if (
            found ||
            !serializedValuesEqual(candidate, expected.data) ||
            !serializedValuesEqual(candidate.agent, child.currentAgent) ||
            !responseOwnsFunctionCall(this._lastTurnResponse, run.toolCall) ||
            !responseOwnsFunctionCall(child.lastModelResponse, rawItem)
          )
            return false;
          const ownership = child.currentResponseGeneratedItemOwnership;
          if (
            !ownership ||
            typeof ownership.interruptionGeneratedItemIndexes[offset] !==
              'number'
          )
            return false;
          assertSchemaVersionSupportsCurrentResponseGeneratedItemOwnership(
            child.$schemaVersion,
            child,
          );
          found = true;
        }
      } catch {
        return false;
      }
    }
    return found;
  }

  private resolvePendingAgentToolRunKey(
    toolName: string,
    callId: string,
  ): string {
    const key = getPendingAgentToolRunKey(toolName, callId);
    return this._pendingAgentToolRunAliases.get(key) ?? key;
  }

  getPendingAgentToolRun(toolName: string, callId: string): string | undefined {
    return this._pendingAgentToolRuns.get(
      this.resolvePendingAgentToolRunKey(toolName, callId),
    );
  }

  hasPendingAgentToolRun(toolName: string, callId: string): boolean {
    return this._pendingAgentToolRuns.has(
      this.resolvePendingAgentToolRunKey(toolName, callId),
    );
  }

  setPendingAgentToolRun(
    toolName: string,
    callId: string,
    serializedState: string,
    aliases: readonly string[] = [],
  ) {
    const canonicalKey = this.resolvePendingAgentToolRunKey(toolName, callId);
    this._pendingAgentToolRuns.set(canonicalKey, serializedState);
    for (const alias of aliases) {
      const aliasKey = getPendingAgentToolRunKey(alias, callId);
      if (aliasKey === canonicalKey) {
        continue;
      }
      this._pendingAgentToolRuns.delete(aliasKey);
      this._pendingAgentToolRunAliases.set(aliasKey, canonicalKey);
    }
  }

  clearPendingAgentToolRun(toolName: string, callId: string) {
    const requestedKey = getPendingAgentToolRunKey(toolName, callId);
    const canonicalKey = this.resolvePendingAgentToolRunKey(toolName, callId);
    this._pendingAgentToolRuns.delete(canonicalKey);
    this._pendingAgentToolRuns.delete(requestedKey);
    for (const [aliasKey, targetKey] of this._pendingAgentToolRunAliases) {
      if (aliasKey === requestedKey || targetKey === canonicalKey) {
        this._pendingAgentToolRuns.delete(aliasKey);
        this._pendingAgentToolRunAliases.delete(aliasKey);
      }
    }
  }

  /**
   * Approves a tool call requested by the agent through an interruption and approval item request.
   *
   * To approve the request use this method and then run the agent again with the same state object
   * to continue the execution.
   *
   * By default it will only approve the current tool call. To allow the tool to be used multiple
   * times throughout the run, set the `alwaysApprove` option to `true`.
   *
   * A restored strict MCP request with unverified null arguments can only be rejected.
   * The SDK blocks execution if strict conversion changes the reviewed arguments.
   * Save tool-level approvals with null arguments using state.toString() or
   * JSON.stringify(state). Resuming those checkpoints requires a reader for
   * schema 1.28 or later.
   * Restore the run again with the original tool available before approving it.
   *
   * @param approvalItem - The tool call approval item to approve.
   * @param options - Options for the approval.
   * @param options.alwaysApprove - Approve this tool for all future calls in this run.
   */
  approve(
    approvalItem: RunToolApprovalItem,
    options: { alwaysApprove?: boolean } = {
      alwaysApprove: false,
    },
  ) {
    this._context.approveTool(approvalItem, options);
  }

  /**
   * Rejects a tool call requested by the agent through an interruption and approval item request.
   *
   * To reject the request use this method and then run the agent again with the same state object
   * to continue the execution.
   *
   * By default it will only reject the current tool call. To reject the tool for all future
   * calls throughout the run, set the `alwaysReject` option to `true`.
   *
   * When `message` is provided, it is used as the rejection text sent to the model.
   * Otherwise, `toolErrorFormatter` (if configured) or the SDK default is used.
   *
   * @param approvalItem - The tool call approval item to reject.
   * @param options - Options for the rejection.
   * @param options.alwaysReject - Reject this tool for all future calls in this run.
   * @param options.message - The rejection text sent to the model.
   *   If not provided, `toolErrorFormatter` (if configured) or the SDK default is used.
   */
  reject(
    approvalItem: RunToolApprovalItem,
    options: { alwaysReject?: boolean; message?: string } = {
      alwaysReject: false,
    },
  ) {
    this._context.rejectTool(approvalItem, options);
  }

  /**
   * Serializes a run using the checkpoint formats through 1.26. Use state.toString()
   * or JSON.stringify(state) for provider checkpoints, local MCP approvals, handoff input guardrails, skill catalogs, Session reasoning IDs or resumed Session approvals.
   * An unconfirmed write of streamed input or a completed tool turn prevents saving until live reconciliation succeeds.
   * Omit tracing API keys unless you intend to transfer credentials to another worker.
   */
  toJSON(options?: { includeTracingApiKey?: boolean }): CompatibleRunStateJSON;
  toJSON(
    options: { includeTracingApiKey?: boolean } | string = {},
  ): z.infer<typeof SerializedRunState> {
    // JSON.stringify passes the property key, including the empty key at the root.
    if (typeof options === 'string') {
      return this.#serialize();
    }
    const snapshot = this.#serialize(options);
    if (schemaVersionSupportsV127State(snapshot.$schemaVersion)) {
      throw new UserError(
        'Use state.toString() or JSON.stringify(state) to save a run with provider checkpoints, local MCP approvals, handoff input guardrails, skill catalogs, Session reasoning IDs or resumed Session approvals.',
      );
    }
    return snapshot;
  }

  /** @internal */
  _serializeForCheckpoint(
    options: { includeTracingApiKey?: boolean } = {},
  ): z.infer<typeof SerializedRunState> {
    // Preserve custom serializers, including those that redact application data.
    return this.toJSON === RunState.prototype.toJSON
      ? this.#serialize(options)
      : this.toJSON(options);
  }

  #serialize(
    options: { includeTracingApiKey?: boolean } = {},
  ): z.infer<typeof SerializedRunState> {
    assertSandboxSaveSucceeded(this);
    this.#assertHandoffCheckSettled();
    if (pendingStreamInputs.has(this)) {
      throw new UserError(
        'Cannot save RunState after an unconfirmed write of streamed input, a completed tool turn, or a pending approval. Resume with the original RunState and the same Session to attempt reconciliation.',
      );
    }
    assertSandboxStateUsesCurrentSessionEnvelope(this._sandbox);
    const agentIdentity = buildAgentIdentityMap(this.#startingAgent);
    const completedToolInvocations = new Map(
      [...this._completedToolInvocations].map(([agent, invocations]) => [
        agent,
        new Map(invocations),
      ]),
    );
    const inferredInvocations = inferCompletedToolInvocations(
      this._generatedItems,
      this._completedToolInvocationEvidence,
    );
    for (const [agent, invocations] of inferredInvocations.completed) {
      const completedByAgent = getAgentInvocationMap(
        completedToolInvocations,
        agent,
      );
      for (const [callId, fingerprint] of invocations) {
        const existing = completedByAgent.get(callId);
        if (existing !== undefined && existing !== fingerprint) {
          throw new UserError(
            'RunState completed tool invocation records conflict with the generated item history.',
          );
        }
        completedByAgent.set(callId, fingerprint);
      }
    }
    const completedToolInvocationEvidence = new Map(
      [...this._completedToolInvocationEvidence].map(([agent, invocations]) => [
        agent,
        new Map(invocations),
      ]),
    );
    for (const [agent, invocations] of inferredInvocations.completed) {
      for (const [callId, fingerprint] of invocations) {
        const evidenceByAgent = getAgentInvocationMap(
          completedToolInvocationEvidence,
          agent,
        );
        if (!evidenceByAgent.has(callId)) {
          const evidence = getInferredCompletionEvidence(
            inferredInvocations,
            agent,
            callId,
            fingerprint,
          );
          if (evidence) {
            evidenceByAgent.set(callId, evidence);
          }
        }
      }
    }
    let hasRecoveredHandoff = false;
    const historyIndex = indexCompletionItems(this._generatedItems, 'history');
    for (const [agent, invocations] of completedToolInvocationEvidence) {
      const completedByAgent = completedToolInvocations.get(agent);
      for (const [callId, evidence] of invocations) {
        hasRecoveredHandoff ||= isRecoveredHandoffEvidence(evidence);
        validateGeneratedHistoryForCompletionEvidence(
          historyIndex,
          agent,
          callId,
          evidence,
        );
        const fingerprint = validateToolInvocationCompletionEvidence(
          agent,
          callId,
          evidence,
        );
        if (completedByAgent?.get(callId) !== fingerprint) {
          throw new UserError(
            'RunState completed tool invocation evidence lacks completed invocation authority.',
          );
        }
      }
    }
    for (const [agent, invocations] of completedToolInvocations) {
      const evidenceByAgent = completedToolInvocationEvidence.get(agent);
      for (const [callId, fingerprint] of invocations) {
        if (evidenceByAgent?.get(callId)?.fingerprint !== fingerprint) {
          throw new UserError(
            'RunState completed tool invocation records lack correlated completion evidence.',
          );
        }
      }
    }
    const ambiguousToolInvocationCallIds = new Map(
      [...this._ambiguousToolInvocationCallIds].map(([agent, callIds]) => [
        agent,
        new Set(callIds),
      ]),
    );
    for (const [agent, callIds] of inferredInvocations.ambiguous) {
      const ambiguousByAgent = getAgentAmbiguousCallIds(
        ambiguousToolInvocationCallIds,
        agent,
      );
      for (const callId of callIds) {
        if (completedToolInvocationEvidence.get(agent)?.has(callId)) {
          continue;
        }
        ambiguousByAgent.add(callId);
      }
    }

    const includeTracingApiKey = options.includeTracingApiKey === true;
    const contextJson = this._context._toJSONForRunState(agentIdentity.byAgent);
    const currentResponseGeneratedItemOwnership =
      captureCurrentResponseGeneratedItemOwnership(this);
    const callbackOutputs = new Set(interruptedCallbackOutputs(this).values());
    // Older workers cannot enforce agent-local policies. Only opted-in graphs
    // and their parents need the newer reader.
    const mcpApprovalAgents = [...agentIdentity.byIdentity].flatMap(
      ([agentIdentity, agent]) => {
        const calls = this._context._mcpApprovalCalls(agent);
        return calls || getMcpToolApprovalPolicy(agent)
          ? [
              {
                agentIdentity,
                calls: Array.from(
                  calls ?? [],
                  ([id, call]): [string, string] => [id, call.binding],
                ),
              },
            ]
          : [];
      },
    );
    const retainSessionInput =
      (this._currentTurnSessionHistoryTransactionSessionId !== undefined ||
        this._currentTurnSessionHistoryTransactionInputItems?.length) &&
      ownsSessionInput(this);
    // A handoff can replace the original input.
    const sessionReasoningItemIds = this._sessionReasoningItemIds
      ? [
          ...reasoningItemIds(
            this._originalInput,
            this._sessionReasoningItemIds,
          ),
        ]
      : undefined;
    const skillCatalog = skillCheckpoint(this, agentIdentity.byIdentity);
    const output = {
      $schemaVersion: CURRENT_SCHEMA_VERSION,
      ...(skillCatalog ? { skillCatalog } : {}),
      ...(mcpApprovalAgents.length ? { mcpApprovalAgents } : {}),
      currentTurn: this._currentTurn,
      currentAgent: serializeAgentReference(
        this._currentAgent,
        agentIdentity.byAgent,
      ),
      originalInput: this._originalInput as any,
      pendingInput:
        this._pendingInput.length > 0 ? this._pendingInput : undefined,
      modelResponses: this._modelResponses.map((response) => {
        return {
          usage: {
            requests: response.usage.requests,
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            totalTokens: response.usage.totalTokens,
            inputTokensDetails: response.usage.inputTokensDetails,
            outputTokensDetails: response.usage.outputTokensDetails,
            ...(response.usage.requestUsageEntries &&
            response.usage.requestUsageEntries.length > 0
              ? {
                  requestUsageEntries: response.usage.requestUsageEntries.map(
                    (entry) => ({
                      inputTokens: entry.inputTokens,
                      outputTokens: entry.outputTokens,
                      totalTokens: entry.totalTokens,
                      inputTokensDetails: entry.inputTokensDetails,
                      outputTokensDetails: entry.outputTokensDetails,
                      ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
                    }),
                  ),
                }
              : {}),
          },
          _updatedEffort: response._updatedEffort,
          endTurn: response.endTurn,
          checkpointReason: response.checkpointReason,
          output: response.output as any,
          responseId: response.responseId,
          requestId: response.requestId,
          providerData: response.providerData,
        };
      }),
      context: contextJson,
      toolUseTracker: this._toolUseTracker.toJSON({
        agentIdentityKeys: agentIdentity.byAgent,
      }),
      maxTurns: this._maxTurns,
      currentAgentSpan: this._currentAgentSpan?.toJSON() as any,
      noActiveAgentRun: this._noActiveAgentRun,
      currentTurnInProgress: this._currentTurnInProgress,
      inputGuardrailResults: this._inputGuardrailResults,
      initialInputGuardrailsCompleted: this._initialInputGuardrailsCompleted,
      ...(this._requiresHandoffInputGuardrails
        ? { requiresHandoffInputGuardrails: true }
        : {}),
      outputGuardrailResults: this._outputGuardrailResults.map((r) => ({
        ...r,
        agent: serializeAgentReference(r.agent, agentIdentity.byAgent),
      })),
      toolInputGuardrailResults: this._toolInputGuardrailResults,
      toolOutputGuardrailResults: this._toolOutputGuardrailResults,
      currentStep: serializeCurrentStep(
        this._currentStep,
        agentIdentity,
        this._currentAgent,
      ) as any,
      lastModelResponse: this._lastTurnResponse as any,
      generatedItems: this._generatedItems.map(
        (item) =>
          serializeRunItem(
            item,
            agentIdentity.byAgent,
            item instanceof RunToolCallOutputItem && callbackOutputs.has(item),
          ) as any,
      ),
      currentResponseGeneratedItemOwnership,
      pendingAgentToolRuns: Object.fromEntries(
        this._pendingAgentToolRuns.entries(),
      ),
      pendingAgentToolRunAliases: Object.fromEntries(
        this._pendingAgentToolRunAliases.entries(),
      ),
      completedToolInvocations: serializeAgentInvocationRecords(
        completedToolInvocations,
        agentIdentity.byAgent,
      ),
      completedToolInvocationEvidence: serializeAgentInvocationEvidence(
        completedToolInvocationEvidence,
        agentIdentity.byAgent,
        this._generatedItems,
      ),
      ambiguousToolInvocationCallIds: serializeAgentCallIdSets(
        ambiguousToolInvocationCallIds,
        agentIdentity.byAgent,
      ),
      // Existing approval write checkpoints already record the continuation.
      ...(this._sessionApprovalContinuation &&
      this._currentStep?.type === 'next_step_run_again' &&
      this._pendingSessionWrite === undefined &&
      this._currentTurnSessionWriteCompactedItemCount === undefined
        ? { sessionApprovalContinuation: true }
        : {}),
      // Original input indexes belong to the initial preparation only. A resumed
      // filter can supply the same additions again, even without a queue.
      sessionFilterReceipts: this._sessionInputReceipt
        ? [...this._sessionInputReceipt].filter(
            (key): key is string => typeof key === 'string',
          )
        : undefined,
      currentTurnPersistedItemCount: this._currentTurnPersistedItemCount,
      currentTurnSessionWriteCompactedItemCount:
        this._currentTurnSessionWriteCompactedItemCount,
      currentTurnDeferredSessionItemIndexes:
        this._currentTurnDeferredSessionItemIndexes.size > 0
          ? [...this._currentTurnDeferredSessionItemIndexes].sort(
              (left, right) => left - right,
            )
          : undefined,
      currentTurnBlockedSessionStartIndex:
        this._currentTurnBlockedSessionStartIndex,
      currentTurnExecutedWithSessionBinding:
        this._currentTurnSessionHistoryTransactionSessionId !== undefined &&
        retainSessionInput
          ? true
          : undefined,
      currentTurnSessionInputItems:
        (this._pendingSessionWrite !== undefined ||
          this._currentTurnSessionHistoryTransactionSessionId === undefined) &&
        this._currentTurnSessionHistoryTransactionInputItems !== undefined &&
        this._currentTurnSessionHistoryTransactionInputItems.length > 0 &&
        retainSessionInput
          ? this._currentTurnSessionHistoryTransactionInputItems
          : undefined,
      pendingSessionHistoryTransaction: this._pendingSessionHistoryTransaction,
      pendingSessionWrite: this._pendingSessionWrite
        ? structuredClone(this._pendingSessionWrite)
        : undefined,
      pendingLegacyCompactionSessionItems:
        this._pendingLegacyCompactionSessionItems,
      lastProcessedResponse: this._lastProcessedResponse
        ? (serializeProcessedResponse(
            this._lastProcessedResponse,
            agentIdentity.byAgent,
          ) as any)
        : undefined,
      conversationId: this._conversationId,
      previousResponseId: this._previousResponseId,
      reasoningItemIdPolicy: this._reasoningItemIdPolicy,
      ...(sessionReasoningItemIds?.length ? { sessionReasoningItemIds } : {}),
      trace: this._trace
        ? (this._trace.toJSON({ includeTracingApiKey }) as any)
        : null,
      sandbox: this._sandbox,
    };

    // parsing the schema to ensure the output is valid for reparsing
    const parsed = SerializedRunState.safeParse(output);
    if (!parsed.success) {
      throw new SystemError(
        `Failed to serialize run state. ${parsed.error.message}`,
      );
    }

    // Keep snapshots readable by earlier releases when their features allow it.
    // Each nested writer also selects the version its parent must support.
    const state = parsed.data;
    const usages = [
      state.context.usage,
      ...state.modelResponses.map((response) => response.usage),
      ...(state.lastModelResponse ? [state.lastModelResponse.usage] : []),
    ];
    const nestedVersions = new Set(
      Object.values(state.pendingAgentToolRuns).map(
        (serialized) =>
          $schemaVersion.safeParse(
            readChildSnapshot(serialized)?.$schemaVersion,
          ).data,
      ),
    );
    if (
      requiresProviderReader(state) ||
      state.sessionReasoningItemIds ||
      state.sessionFilterReceipts !== undefined ||
      state.skillCatalog ||
      state.sessionApprovalContinuation ||
      state.pendingSessionWrite?.unpublishedApprovals ||
      nestedVersions.has(CURRENT_SCHEMA_VERSION)
    )
      return state;
    state.$schemaVersion = '1.28';
    if (
      state.context.approvalInvocations?.some(
        (entry) => entry.approvedMcpArguments,
      ) ||
      nestedVersions.has('1.28')
    )
      return state;
    state.$schemaVersion = '1.27';
    if (state.requiresHandoffInputGuardrails) return state;
    if (mcpApprovalAgents.length || nestedVersions.has('1.27')) {
      state.mcpApprovalAgents ??= [];
      return state;
    }
    state.$schemaVersion = '1.26';
    if (
      nestedVersions.has('1.26') ||
      hasIndependentApprovalDefaults(state.context)
    ) {
      return state;
    }
    state.$schemaVersion = '1.25';
    if (
      nestedVersions.has('1.25') ||
      state.generatedItems.some(
        (item) =>
          item.type === 'tool_call_output_item' &&
          item.callbackOutputFormat !== undefined,
      )
    ) {
      return state;
    }
    state.$schemaVersion = '1.24';
    const sandboxSupportsV123 =
      !state.sandbox ||
      [
        state.sandbox.sessionState,
        ...Object.values(state.sandbox.sessionsByAgent).map(
          (entry) => entry.sessionState,
        ),
      ].every((envelope) => envelope.version <= 5);
    if (
      !hasRecoveredHandoff &&
      !state.currentResponseGeneratedItemOwnership?.interruptionGeneratedItemIndexes.includes(
        null,
      ) &&
      usages.every(usageSupportsV123) &&
      !nestedVersions.has('1.24') &&
      !nestedVersions.has(undefined) &&
      sandboxSupportsV123
    ) {
      state.$schemaVersion = '1.23';
    }
    return state;
  }

  /**
   * Serializes the run state to a string.
   *
   * This method is used to serialize the run state to a string that can be used to
   * resume the run later. An unconfirmed write of streamed input or a completed tool turn prevents saving
   * until live reconciliation succeeds.
   *
   * @returns The serialized run state.
   */
  toString(options: { includeTracingApiKey?: boolean } = {}) {
    return JSON.stringify(this._serializeForCheckpoint(options));
  }

  /**
   * Restores a run saved with `state.toString()`.
   *
   * Only restore [trusted snapshots](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/#keep-approval-state-on-the-server).
   * The SDK does not authenticate the snapshot. Keep it on the server or verify
   * its integrity, ownership and freshness before calling this method.
   *
   * For local MCP tools that use `mcpConfig.toolNeedsApproval`, approve pending
   * calls after restoring the run. Saved approvals cannot authorize those calls.
   * Rejections and decisions for other tools survive the restore.
   *
   * Pending function calls from snapshots without recipient provenance cannot execute;
   * start a new run instead. Rejected and completed calls remain non-executing.
   * MCP calls require the original server names, list positions, and raw tool names.
   * These bindings detect routing changes, not snapshot tampering or changed transport
   * settings or credentials under the same identity.
   */
  static async fromString<TContext, TAgent extends Agent<any, any>>(
    initialAgent: TAgent,
    str: string,
  ): Promise<RunState<TContext, TAgent>> {
    return buildRunStateFromString(initialAgent, str);
  }

  /**
   * Restores a trusted snapshot with an existing context. The same trust
   * requirements as {@link RunState.fromString} apply even when replacing the
   * context. A matching live approval still applies unless it would override
   * a pending local MCP rejection. If the supplied context would discard that
   * rejection, restore with fromString() and decide on the restored request.
   */
  static async fromStringWithContext<TContext, TAgent extends Agent<any, any>>(
    initialAgent: TAgent,
    str: string,
    context: RunContext<TContext>,
    options: { contextStrategy?: ContextOverrideStrategy } = {},
  ): Promise<RunState<TContext, TAgent>> {
    return buildRunStateFromString(initialAgent, str, {
      contextOverride: context,
      contextStrategy: options.contextStrategy,
    });
  }
}

/** @internal */
export async function buildRunStateFromString<
  TContext,
  TAgent extends Agent<any, any>,
>(
  initialAgent: TAgent,
  str: string,
  options: RunStateContextOverrideOptions<TContext> = {},
): Promise<RunState<TContext, TAgent>> {
  const [parsingError, jsonResult] = await safeExecute(() => JSON.parse(str));
  if (parsingError) {
    throw new UserError(
      `Failed to parse run state. ${parsingError instanceof Error ? parsingError.message : String(parsingError)}`,
    );
  }

  const currentSchemaVersion = jsonResult.$schemaVersion;
  if (!currentSchemaVersion) {
    throw new UserError('Run state is missing schema version');
  }
  if (
    !SUPPORTED_SCHEMA_VERSIONS.includes(
      currentSchemaVersion as SupportedSchemaVersion,
    )
  ) {
    throw new UserError(
      `Run state schema version ${currentSchemaVersion} is not supported. Please use version ${CURRENT_SCHEMA_VERSION}.`,
    );
  }
  validateFunctionApprovalEnvelope(
    currentSchemaVersion as SupportedSchemaVersion,
    jsonResult,
  );
  const hasPendingInputField =
    jsonResult !== null &&
    typeof jsonResult === 'object' &&
    hasOwnProperty(jsonResult, 'pendingInput');
  const hasPendingSessionWriteField =
    jsonResult !== null &&
    typeof jsonResult === 'object' &&
    hasOwnProperty(jsonResult, 'pendingSessionWrite');
  const hasSessionWriteCompactedItemCountField =
    jsonResult !== null &&
    typeof jsonResult === 'object' &&
    hasOwnProperty(jsonResult, 'currentTurnSessionWriteCompactedItemCount');
  if (
    hasOwnProperty(jsonResult, 'requiresHandoffInputGuardrails') &&
    (!schemaVersionSupportsV127State(currentSchemaVersion) ||
      jsonResult.requiresHandoffInputGuardrails !== true)
  ) {
    throw new UserError(
      'Invalid handoff guardrail requirement for this RunState schema.',
    );
  }
  const stateJson = SerializedRunState.parse(jsonResult);
  if (
    currentSchemaVersion !== CURRENT_SCHEMA_VERSION &&
    requiresProviderReader(stateJson)
  )
    throw new UserError(
      'Provider records and turn decisions require RunState schema 1.29.',
    );
  if (
    stateJson.currentStep?.type === 'next_step_run_again' &&
    stateJson.currentStep.checkpointReason &&
    (stateJson.currentStep.checkpointReason !==
      stateJson.lastModelResponse?.checkpointReason ||
      stateJson.currentStep.checkpointReason !==
        stateJson.modelResponses.at(-1)?.checkpointReason)
  )
    throw new UserError('Inconsistent model checkpoint.');
  if (
    currentSchemaVersion !== '1.25' &&
    currentSchemaVersion !== '1.26' &&
    !schemaVersionSupportsV127State(currentSchemaVersion) &&
    stateJson.generatedItems.some(
      (item) =>
        item.type === 'tool_call_output_item' &&
        item.callbackOutputFormat !== undefined,
    )
  )
    throw new UserError(
      'This RunState schema version does not support callback output provenance.',
    );
  if (
    currentSchemaVersion !== '1.26' &&
    !schemaVersionSupportsV127State(currentSchemaVersion) &&
    hasIndependentApprovalDefaults(stateJson.context)
  ) {
    throw new UserError(
      'This RunState schema version does not support independent approval defaults.',
    );
  }
  assertSchemaVersionSupportsStructuredToolOutputs(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
  );
  assertSchemaVersionSupportsToolSearch(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
  );
  assertSchemaVersionSupportsCustomData(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
  );
  assertSchemaVersionSupportsProgrammaticToolCalling(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
  );
  assertSchemaVersionSupportsSandboxSessionEnvelope(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
  );
  assertSchemaVersionSupportsCompactionItems(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
  );
  assertSchemaVersionSupportsOutputGuardrailSessionPersistence(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
  );
  assertSchemaVersionSupportsCurrentResponseGeneratedItemOwnership(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
  );
  assertSchemaVersionSupportsPendingSessionWrite(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
    hasPendingSessionWriteField,
    hasSessionWriteCompactedItemCountField,
  );
  assertSchemaVersionSupportsPendingInput(
    currentSchemaVersion as SupportedSchemaVersion,
    stateJson,
    hasPendingInputField,
  );
  const normalizedState: ReturnType<typeof rehydrateLegacyCompactionRunItems> =
    schemaVersionSupportsV116State(
      currentSchemaVersion as SupportedSchemaVersion,
    )
      ? { stateJson }
      : rehydrateLegacyCompactionRunItems(stateJson);
  const state = await buildRunStateFromJson(
    initialAgent,
    normalizedState.stateJson,
    options,
  );
  if (normalizedState.sessionReconciliation) {
    const { generatedInsertionIndex, previousPersistedItemCount } =
      normalizedState.sessionReconciliation;
    state._pendingLegacyCompactionSessionItems = extractOutputItemsFromRunItems(
      state._generatedItems.slice(
        generatedInsertionIndex,
        previousPersistedItemCount + 1,
      ),
    );
    state._currentTurnPersistedItemCount = previousPersistedItemCount + 1;
  }
  return state;
}

function validateFunctionApprovalEnvelope(
  schemaVersion: SupportedSchemaVersion,
  stateJson: unknown,
): void {
  if (!stateJson || typeof stateJson !== 'object') {
    return;
  }
  const context = (stateJson as { context?: unknown }).context;
  if (!context || typeof context !== 'object') {
    return;
  }
  const hasFunctionApprovals = Object.prototype.hasOwnProperty.call(
    context,
    'functionApprovals',
  );
  const hasLegacyFunctionApprovals = Object.prototype.hasOwnProperty.call(
    context,
    'legacyFunctionApprovals',
  );
  if (!hasFunctionApprovals && !hasLegacyFunctionApprovals) {
    return;
  }
  if (!schemaVersionSupportsV116State(schemaVersion)) {
    throw new UserError(
      `Run state schema version ${schemaVersion} does not support owner-scoped function approvals. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
    );
  }
  if (!functionApprovalContextSchema.safeParse(context).success) {
    throw new UserError(
      'Failed to parse owner-scoped function approvals because their structure does not match the supported schema.',
    );
  }
}

function assertSchemaVersionSupportsToolSearch(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  if (
    schemaVersion === '1.8' ||
    schemaVersion === '1.9' ||
    schemaVersion === '1.10' ||
    schemaVersion === '1.11' ||
    schemaVersion === '1.12' ||
    schemaVersion === '1.13' ||
    schemaVersion === '1.14' ||
    schemaVersion === '1.15' ||
    schemaVersion === '1.16' ||
    schemaVersion === '1.17' ||
    schemaVersionSupportsV118State(schemaVersion)
  ) {
    return;
  }

  if (!containsSerializedToolSearchState(stateJson)) {
    return;
  }

  throw new UserError(
    `Run state schema version ${schemaVersion} does not support tool_search items. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
  );
}

function assertSchemaVersionSupportsCustomData(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  if (
    schemaVersion === '1.13' ||
    schemaVersion === '1.14' ||
    schemaVersion === '1.15' ||
    schemaVersion === '1.16' ||
    schemaVersion === '1.17' ||
    schemaVersionSupportsV118State(schemaVersion)
  ) {
    return;
  }

  if (!containsSerializedToolOutputCustomData(stateJson)) {
    return;
  }

  throw new UserError(
    `Run state schema version ${schemaVersion} does not support tool output customData. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
  );
}

function assertSchemaVersionSupportsStructuredToolOutputs(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  if (
    schemaVersionSupportsV118State(schemaVersion) ||
    !containsStructuredToolOutputState(stateJson)
  ) {
    return;
  }

  throw new UserError(
    `Run state schema version ${schemaVersion} does not support structured tool output values. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
  );
}

function schemaVersionSupportsAgentIdentity(
  schemaVersion: SupportedSchemaVersion,
): boolean {
  return (
    schemaVersion === '1.10' ||
    schemaVersion === '1.11' ||
    schemaVersion === '1.12' ||
    schemaVersion === '1.13' ||
    schemaVersion === '1.14' ||
    schemaVersion === '1.15' ||
    schemaVersion === '1.16' ||
    schemaVersion === '1.17' ||
    schemaVersionSupportsV118State(schemaVersion)
  );
}

function assertSchemaVersionSupportsProgrammaticToolCalling(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  if (
    schemaVersion === '1.14' ||
    schemaVersion === '1.15' ||
    schemaVersion === '1.16' ||
    schemaVersion === '1.17' ||
    schemaVersionSupportsV118State(schemaVersion)
  ) {
    return;
  }

  if (!containsProgrammaticToolCallingState(stateJson)) {
    return;
  }

  throw new UserError(
    `Run state schema version ${schemaVersion} does not support Programmatic Tool Calling items. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
  );
}

function assertSchemaVersionSupportsSandboxSessionEnvelope(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  if (!stateJson.sandbox) {
    return;
  }

  const envelopes = [
    stateJson.sandbox.sessionState,
    ...Object.values(stateJson.sandbox.sessionsByAgent).map(
      (entry) => entry.sessionState,
    ),
  ];
  const supportsVersion2 =
    schemaVersion === '1.15' ||
    schemaVersion === '1.16' ||
    schemaVersion === '1.17' ||
    schemaVersionSupportsV118State(schemaVersion);
  const supportsVersion3 = schemaVersionSupportsV118State(schemaVersion);
  const supportsVersion4 = schemaVersionSupportsV119State(schemaVersion);
  const supportsVersion5 = schemaVersionSupportsV120State(schemaVersion);
  const supportsVersion6 = schemaVersionSupportsV124State(schemaVersion);
  if (
    envelopes.every(
      (envelope) =>
        envelope.version === 1 ||
        (envelope.version === 2 && supportsVersion2) ||
        (envelope.version === 3 && supportsVersion3) ||
        (envelope.version === 4 && supportsVersion4) ||
        (envelope.version === 5 && supportsVersion5) ||
        (envelope.version === SANDBOX_SESSION_STATE_VERSION &&
          supportsVersion6),
    )
  ) {
    return;
  }

  const rejectedVersion = envelopes.find(
    (envelope) =>
      envelope.version !== 1 &&
      !(envelope.version === 2 && supportsVersion2) &&
      !(envelope.version === 3 && supportsVersion3) &&
      !(envelope.version === 4 && supportsVersion4) &&
      !(envelope.version === 5 && supportsVersion5) &&
      !(envelope.version === SANDBOX_SESSION_STATE_VERSION && supportsVersion6),
  )?.version;
  throw new UserError(
    `Run state schema version ${schemaVersion} does not support sandbox session state version ${rejectedVersion}. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
  );
}

function assertSandboxStateUsesCurrentSessionEnvelope(
  sandbox: z.infer<typeof sandboxStateSchema> | undefined,
): void {
  if (!sandbox) {
    return;
  }
  const legacyVersions = [
    sandbox.sessionState.version,
    ...Object.values(sandbox.sessionsByAgent).map(
      (entry) => entry.sessionState.version,
    ),
  ].filter(
    (version) => version !== 5 && version !== SANDBOX_SESSION_STATE_VERSION,
  );
  if (legacyVersions.length === 0) {
    return;
  }
  throw new UserError(
    'Legacy sandbox session state must be resumed through the Runner before it can be serialized with the current RunState schema.',
  );
}

/**
 * Rejects older schemas that carry the new wrapper. Current snapshots treat generated items as
 * the replay authority because a supported handoff input filter may remove or replace raw model
 * output before it becomes history.
 */
function assertSchemaVersionSupportsCompactionItems(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  if (schemaVersionSupportsV116State(schemaVersion)) {
    return;
  }

  if (
    !containsSerializedCompactionRunItems(stateJson) &&
    stateJson.pendingLegacyCompactionSessionItems === undefined
  ) {
    return;
  }

  throw new UserError(
    `Run state schema version ${schemaVersion} does not support compaction items. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
  );
}

function assertSchemaVersionSupportsOutputGuardrailSessionPersistence(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  if (schemaVersionSupportsV117State(schemaVersion)) {
    validateOutputGuardrailSessionPersistenceState(stateJson);
    return;
  }

  const hasExecutionProvenance = [
    ...stateJson.generatedItems,
    ...(stateJson.lastProcessedResponse?.newItems ?? []),
  ].some(
    (item) =>
      item.type === 'tool_call_output_item' &&
      item.executionStatus !== undefined,
  );
  const hasV117PersistenceEnvelope =
    stateJson.currentTurnDeferredSessionItemIndexes !== undefined ||
    stateJson.currentTurnBlockedSessionStartIndex !== undefined ||
    stateJson.currentTurnExecutedWithSessionBinding !== undefined ||
    stateJson.currentTurnSessionInputItems !== undefined ||
    stateJson.pendingSessionHistoryTransaction !== undefined;
  if (!hasV117PersistenceEnvelope && !hasExecutionProvenance) {
    return;
  }

  throw new UserError(
    `Run state schema version ${schemaVersion} does not support output guardrail session persistence state. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
  );
}

function assertSchemaVersionSupportsCurrentResponseGeneratedItemOwnership(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  const ownership = stateJson.currentResponseGeneratedItemOwnership;
  if (ownership === undefined) {
    return;
  }
  if (!schemaVersionSupportsV120State(schemaVersion)) {
    throw new UserError(
      `Run state schema version ${schemaVersion} does not support current-response generated-item ownership. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
    );
  }
  validateCurrentResponseGeneratedItemOwnership(stateJson, ownership);
}

function assertSchemaVersionSupportsPendingSessionWrite(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
  hasPendingSessionWriteField: boolean,
  hasSessionWriteCompactedItemCountField: boolean,
): void {
  if (!schemaVersionSupportsV120State(schemaVersion)) {
    if (
      !hasPendingSessionWriteField &&
      !hasSessionWriteCompactedItemCountField
    ) {
      return;
    }
    throw new UserError(
      `Run state schema version ${schemaVersion} does not support pending Session writes. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
    );
  }

  const pending = stateJson.pendingSessionWrite;
  const compactedItemCount =
    stateJson.currentTurnSessionWriteCompactedItemCount;
  const persistedItemCount = stateJson.currentTurnPersistedItemCount ?? 0;
  if (
    compactedItemCount !== undefined &&
    (pending !== undefined ||
      compactedItemCount !== persistedItemCount ||
      (stateJson.currentStep?.type !== 'next_step_run_again' &&
        stateJson.currentStep?.type !== 'next_step_interruption' &&
        stateJson.currentStep?.type !== 'next_step_final_output'))
  ) {
    throw new UserError(
      'RunState resumed Session write compaction marker is invalid.',
    );
  }
  if (pending === undefined) {
    return;
  }
  const alreadyPersistedCount = persistedItemCount;
  if (
    pending.checkpointInput &&
    (schemaVersion !== CURRENT_SCHEMA_VERSION ||
      stateJson.currentStep?.type !== 'next_step_run_again' ||
      !stateJson.currentStep.checkpointReason)
  )
    throw new UserError('Only a model checkpoint can own session input.');
  const terminalFinalization = pending.terminalToolFinalization;
  const terminalStep = stateJson.currentStep?.type === 'next_step_final_output';
  const terminalFinalizationShapeIsInvalid = terminalFinalization
    ? terminalFinalization.behavior === 'function'
      ? terminalFinalization.selectedCallId !== undefined ||
        terminalFinalization.selectedGeneratedItemIndex !== undefined
      : terminalFinalization.selectedCallId === undefined ||
        terminalFinalization.selectedGeneratedItemIndex === undefined
    : terminalStep;
  const pendingCompaction = pending.phase === 'compaction_pending';
  const expectedPersistedItemCount = pendingCompaction
    ? pending.persistedItemCount
    : pending.alreadyPersistedCount;
  if (
    (stateJson.currentStep?.type !== 'next_step_run_again' &&
      stateJson.currentStep?.type !== 'next_step_interruption' &&
      stateJson.currentStep?.type !== 'next_step_final_output') ||
    terminalStep !== (terminalFinalization !== undefined) ||
    terminalFinalizationShapeIsInvalid ||
    expectedPersistedItemCount !== alreadyPersistedCount ||
    !validSessionWriteRange(pending, stateJson.generatedItems.length) ||
    stateJson.pendingSessionHistoryTransaction !== undefined ||
    stateJson.pendingLegacyCompactionSessionItems !== undefined ||
    (stateJson.currentTurnDeferredSessionItemIndexes?.length ?? 0) > 0 ||
    stateJson.currentTurnBlockedSessionStartIndex !== undefined ||
    (pendingCompaction &&
      (stateJson.currentTurnExecutedWithSessionBinding !== undefined ||
        stateJson.currentTurnSessionInputItems !== undefined)) ||
    (stateJson.currentTurnSessionInputItems !== undefined &&
      !pending.unpublishedApprovals &&
      stateJson.currentTurnExecutedWithSessionBinding !== true) ||
    stateJson.conversationId !== undefined ||
    stateJson.previousResponseId !== undefined
  ) {
    throw new UserError('RunState pending Session write is invalid.');
  }
}

/** @internal Cleanup and serialization must retain the same Session input prefix. */
export function ownsSessionInput(state: RunState<any, any>): boolean {
  return (
    state._pendingSessionWrite?.unpublishedApprovals === true ||
    hasBlockedOutputExecutionEffect(
      state._generatedItems,
      state._currentTurnPersistedItemCount,
    )
  );
}

/** @internal Local results that can accompany an approval in a resumed Session append. */
export function isLocalSessionToolOutput(item: RunItem): boolean {
  return (
    item.type === 'tool_call_output_item' ||
    (item.type === 'tool_search_output_item' &&
      getToolSearchExecution(item.rawItem) === 'client')
  );
}

export function assertPendingSessionWriteOwnership(
  state: RunState<any, any>,
  pending: PendingSessionWrite,
  options: {
    allowUnhydratedTerminalToolStep?: boolean;
    routing?: CurrentFunctionRouting;
  } = {},
): void {
  if (
    pending.unpublishedApprovals &&
    (state._currentStep?.type !== 'next_step_interruption' ||
      !state._currentStep.data.interruptions?.length ||
      (!state._hasModelCheckpoint &&
        !state._generatedItems
          .slice(pending.alreadyPersistedCount)
          .some(isLocalSessionToolOutput)))
  ) {
    throw new UserError(
      'RunState pending Session write has no unpublished approval turn.',
    );
  }
  const pendingCompaction = pending.phase === 'compaction_pending';
  const ownsTerminalToolFinalization =
    state._currentStep?.type === 'next_step_final_output' &&
    ownsPendingTerminalToolFinalization(state, pending, options);
  if (
    (state._currentStep?.type !== 'next_step_run_again' &&
      state._currentStep?.type !== 'next_step_interruption' &&
      !ownsTerminalToolFinalization) ||
    state._currentTurnPersistedItemCount !==
      (pendingCompaction
        ? pending.persistedItemCount
        : pending.alreadyPersistedCount) ||
    (pending.checkpointInput && !state.checkpointReason) ||
    !validSessionWriteRange(pending, state._generatedItems.length) ||
    state._currentTurnSessionWriteCompactedItemCount !== undefined ||
    state._pendingSessionHistoryTransaction !== undefined ||
    state._pendingLegacyCompactionSessionItems !== undefined ||
    state._currentTurnDeferredSessionItemIndexes.size > 0 ||
    state._currentTurnBlockedSessionStartIndex !== undefined ||
    (pendingCompaction &&
      (state._currentTurnSessionHistoryTransactionSessionId !== undefined ||
        state._currentTurnSessionHistoryTransactionInputItems !== undefined)) ||
    state._conversationId !== undefined ||
    state._previousResponseId !== undefined
  ) {
    throw new UserError('RunState pending Session write is invalid.');
  }

  getPendingSessionWriteAppendItems(state, pending);
  if (pending.handoffInput) {
    if (
      state._currentStep?.type !== 'next_step_run_again' ||
      !state._noActiveAgentRun ||
      state._currentTurnInProgress ||
      !state._generatedItems.some(
        (item) =>
          item instanceof RunHandoffOutputItem &&
          item.targetAgent === state._currentAgent,
      )
    ) {
      throw new UserError('RunState pending handoff input is invalid.');
    }
    state._deserializeHandoffInput(pending.handoffInput);
  }
}

function getPendingSessionWriteBehaviorKind(
  behavior: ToolUseBehavior,
):
  | NonNullable<PendingSessionWrite['terminalToolFinalization']>['behavior']
  | undefined {
  if (behavior === 'stop_on_first_tool') {
    return 'stop_on_first_tool';
  }
  if (typeof behavior === 'object') {
    return 'stop_at_tool_names';
  }
  if (typeof behavior === 'function') {
    return 'function';
  }
  return undefined;
}

/** @internal */
export function assertPendingSessionCompactionTerminalAuthority(
  state: RunState<any, any>,
): void {
  const pending = state._pendingSessionWrite;
  if (
    state._currentStep?.type === 'next_step_final_output' &&
    (pending?.phase !== 'compaction_pending' ||
      !ownsPendingTerminalToolFinalization(state, pending, {}))
  ) {
    throw new UserError(
      'RunState pending Session compaction terminal output is invalid.',
    );
  }
}

export function capturePendingSessionWriteTerminalFinalization(
  state: RunState<any, any>,
): PendingSessionWrite['terminalToolFinalization'] {
  const producer = pendingSessionWriteTerminalProducers.get(state);
  if (!producer || state._currentStep?.type !== 'next_step_final_output') {
    return undefined;
  }
  const behavior = getPendingSessionWriteBehaviorKind(producer.behavior);
  if (!behavior) {
    return undefined;
  }
  const selectedResultIndex = producer.selectedCallId
    ? producer.resultCallIds.indexOf(producer.selectedCallId)
    : -1;
  const selectedGeneratedItemIndex =
    selectedResultIndex >= 0
      ? state._generatedItems.indexOf(
          producer.resultItems[selectedResultIndex]!,
        )
      : undefined;
  if (
    behavior !== 'function' &&
    (selectedGeneratedItemIndex === undefined || selectedGeneratedItemIndex < 0)
  ) {
    return undefined;
  }
  return {
    behavior,
    selectedCallId: producer.selectedCallId,
    selectedGeneratedItemIndex,
    finalOutput: producer.finalOutput,
  };
}

type PendingDeclarativeTerminalCandidate = {
  callId: string;
  completionEvidence: ToolInvocationCompletionEvidence;
  outputItem: RunToolCallOutputItem;
};

function getPendingDeclarativeTerminalCandidate(
  state: RunState<any, any>,
  item: RunItem,
  completedInvocations:
    Map<string, ToolInvocationCompletionEvidence> | undefined,
): PendingDeclarativeTerminalCandidate | undefined {
  if (
    !(item instanceof RunToolCallOutputItem) ||
    item.agent !== state._currentAgent ||
    item.rawItem.type !== 'function_call_result' ||
    item.rawItem.status === 'incomplete' ||
    getCanonicalToolCaller(item.rawItem).type === 'program'
  ) {
    return undefined;
  }
  const callId = getCompletionOutputCallId(item, state._currentAgent);
  const completionEvidence = callId
    ? completedInvocations?.get(callId)
    : undefined;
  if (
    !callId ||
    !completionEvidence ||
    completionEvidence.items[0] instanceof RunHandoffCallItem ||
    completionEvidence.items[1] !== item
  ) {
    return undefined;
  }
  return { callId, completionEvidence, outputItem: item };
}

function selectPendingDeclarativeTerminalCandidate(
  behavior: ToolUseBehavior,
  candidates: readonly PendingDeclarativeTerminalCandidate[],
): PendingDeclarativeTerminalCandidate | undefined {
  if (behavior === 'stop_on_first_tool') {
    return candidates[0];
  }
  if (typeof behavior !== 'object') {
    return undefined;
  }
  return candidates.find(({ completionEvidence }) => {
    const callItem = completionEvidence.items[0];
    if (
      (!(callItem instanceof RunToolCallItem) &&
        !(callItem instanceof RunToolApprovalItem)) ||
      callItem.rawItem.type !== 'function_call'
    ) {
      return false;
    }
    const invocationName = getToolInvocationNameFromFingerprint(
      completionEvidence.fingerprint,
    );
    const qualifiedName = invocationName
      ? getFunctionToolLegacyStateKeyFromStateKey(invocationName)
      : undefined;
    const callName = getToolCallName(callItem.rawItem);
    return behavior.stopAtToolNames.some(
      (toolName: string) => toolName === callName || toolName === qualifiedName,
    );
  });
}

function ownsPendingTerminalToolFinalization(
  state: RunState<any, any>,
  pending: PendingSessionWrite,
  options: {
    allowUnhydratedTerminalToolStep?: boolean;
    routing?: CurrentFunctionRouting;
  },
): boolean {
  const provenance = pending.terminalToolFinalization;
  const currentStep = state._currentStep;
  if (
    !provenance ||
    (provenance.behavior === 'function' &&
      options.allowUnhydratedTerminalToolStep === true) ||
    currentStep?.type !== 'next_step_final_output' ||
    currentStep.output !== provenance.finalOutput ||
    getPendingSessionWriteBehaviorKind(state._currentAgent.toolUseBehavior) !==
      provenance.behavior ||
    (options.allowUnhydratedTerminalToolStep !== true &&
      !hasTerminalToolOutputSource(state, provenance.selectedCallId))
  ) {
    return false;
  }

  const completedInvocations = state._completedToolInvocationEvidence.get(
    state._currentAgent,
  );
  const pendingGeneratedItems = state._generatedItems.slice(
    pending.alreadyPersistedCount,
    pending.persistedItemCount,
  );
  if (
    pendingGeneratedItems.some((item) => {
      const callId = getCompletionOutputCallId(item, state._currentAgent);
      const completionEvidence = callId
        ? completedInvocations?.get(callId)
        : undefined;
      return (
        completionEvidence !== undefined && completionEvidence.items[1] !== item
      );
    })
  ) {
    return false;
  }
  const liveProducer =
    options.allowUnhydratedTerminalToolStep === true
      ? undefined
      : pendingSessionWriteTerminalProducers.get(state);
  if (
    liveProducer &&
    getPendingSessionWriteBehaviorKind(liveProducer.behavior) !==
      provenance.behavior
  ) {
    return false;
  }
  const currentOutputs = getCurrentTurnFunctionOutputs(state, options.routing);
  if (provenance.behavior === 'function') {
    return Boolean(
      liveProducer &&
      liveProducer.behavior === state._currentAgent.toolUseBehavior &&
      liveProducer.finalOutput === provenance.finalOutput &&
      liveProducer.selectedCallId === undefined &&
      liveProducer.resultItems.length > 0 &&
      liveProducer.resultItems.length === liveProducer.resultCallIds.length &&
      liveProducer.resultItems.every((item, index) => {
        const generatedItemIndex = state._generatedItems.indexOf(item);
        const callId = liveProducer.resultCallIds[index];
        return (
          callId !== undefined &&
          (generatedItemIndex >= pending.alreadyPersistedCount ||
            currentOutputs.get(callId) === item) &&
          generatedItemIndex >= 0 &&
          generatedItemIndex < pending.persistedItemCount &&
          completedInvocations?.get(callId)?.items[1] === item
        );
      }),
    );
  }

  const selectedCallId = provenance.selectedCallId;
  const selectedGeneratedItemIndex = provenance.selectedGeneratedItemIndex;
  if (
    !selectedCallId ||
    selectedGeneratedItemIndex === undefined ||
    selectedGeneratedItemIndex < 0 ||
    selectedGeneratedItemIndex >= pending.persistedItemCount
  ) {
    return false;
  }
  const selectedOutput = state._generatedItems[selectedGeneratedItemIndex];
  const completionEvidence = completedInvocations?.get(selectedCallId);
  if (
    !(selectedOutput instanceof RunToolCallOutputItem) ||
    getCompletionOutputCallId(selectedOutput, state._currentAgent) !==
      selectedCallId ||
    completionEvidence?.items[1] !== selectedOutput ||
    toSmartString(selectedOutput.output) !== provenance.finalOutput
  ) {
    return false;
  }
  const currentBehavior = state._currentAgent.toolUseBehavior;
  if (
    liveProducer &&
    liveProducer.finalOutput === provenance.finalOutput &&
    liveProducer.selectedCallId === selectedCallId
  ) {
    const liveCandidates = liveProducer.resultItems.map((item, index) => {
      const candidate = getPendingDeclarativeTerminalCandidate(
        state,
        item,
        completedInvocations,
      );
      const generatedItemIndex = state._generatedItems.indexOf(item);
      return candidate &&
        liveProducer.resultCallIds[index] === candidate.callId &&
        (generatedItemIndex >= pending.alreadyPersistedCount ||
          currentOutputs.get(candidate.callId) === item) &&
        generatedItemIndex >= 0 &&
        generatedItemIndex < pending.persistedItemCount
        ? candidate
        : undefined;
    });
    if (liveCandidates.every((candidate) => candidate !== undefined)) {
      return (
        selectPendingDeclarativeTerminalCandidate(
          currentBehavior,
          liveCandidates,
        )?.outputItem === selectedOutput
      );
    }
  }

  const selectsOutput = (items: Iterable<RunItem>) => {
    const candidates = Array.from(items).flatMap((item) => {
      const candidate = getPendingDeclarativeTerminalCandidate(
        state,
        item,
        completedInvocations,
      );
      return candidate ? [candidate] : [];
    });
    return (
      selectPendingDeclarativeTerminalCandidate(currentBehavior, candidates)
        ?.outputItem === selectedOutput
    );
  };
  // Released checkpoints may have selected the first result in the pending append.
  // Preserve decisions already made before the SDK included completed siblings.
  return (
    selectsOutput(currentOutputs.values()) ||
    (currentOutputs.get(selectedCallId) === selectedOutput &&
      selectsOutput(pendingGeneratedItems))
  );
}

function assertSchemaVersionSupportsPendingInput(
  schemaVersion: SupportedSchemaVersion,
  stateJson: z.infer<typeof SerializedRunState>,
  hasPendingInputField: boolean,
): void {
  if (schemaVersionSupportsV118State(schemaVersion)) {
    validateAcceptedResponseState(stateJson);
    return;
  }
  const hasInputItems = [
    ...stateJson.generatedItems,
    ...(stateJson.lastProcessedResponse?.newItems ?? []),
  ].some((item) => item.type === 'input_item');
  const hasAcceptedResponseState = hasAcceptedResponseStepFields(
    stateJson.currentStep,
  );
  if (
    !hasPendingInputField &&
    (stateJson.pendingInput?.length ?? 0) === 0 &&
    !hasInputItems &&
    !hasAcceptedResponseState
  ) {
    return;
  }
  throw new UserError(
    `Run state schema version ${schemaVersion} does not support pending input. Please reserialize the run state with schema ${CURRENT_SCHEMA_VERSION}.`,
  );
}

function hasAcceptedResponseStepFields(
  currentStep: z.infer<typeof nextStepSchema> | undefined,
): boolean {
  if (currentStep?.type === 'next_step_interruption') {
    return (
      hasOwnProperty(currentStep.data, 'responseAccepted') ||
      hasOwnProperty(currentStep.data, 'localProcessingStarted')
    );
  }
  return (
    currentStep?.type === 'next_step_final_output' &&
    (currentStep.responseAccepted !== undefined ||
      currentStep.localFinalizationStarted !== undefined)
  );
}

function hasOwnProperty(record: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function validateAcceptedResponseState(
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  const currentStep = stateJson.currentStep;
  let responseAccepted = false;
  let invalidProgress = false;
  if (currentStep?.type === 'next_step_interruption') {
    const hasAccepted = hasOwnProperty(currentStep.data, 'responseAccepted');
    const hasStarted = hasOwnProperty(
      currentStep.data,
      'localProcessingStarted',
    );
    responseAccepted = currentStep.data.responseAccepted === true;
    invalidProgress =
      (hasAccepted && !responseAccepted) ||
      (hasStarted && currentStep.data.localProcessingStarted !== true) ||
      (hasStarted && !responseAccepted);
  } else if (currentStep?.type === 'next_step_final_output') {
    responseAccepted = currentStep.responseAccepted === true;
    invalidProgress =
      currentStep.localFinalizationStarted === true && !responseAccepted;
  }
  if (invalidProgress) {
    throw new UserError('RunState accepted response progress is invalid.');
  }
  if (
    responseAccepted &&
    !getServerConversationOwner(
      stateJson.conversationId,
      stateJson.previousResponseId,
    )
  ) {
    throw new UserError(
      'Accepted model response state requires exactly one server-managed conversation owner.',
    );
  }
}

function validateOutputGuardrailSessionPersistenceState(
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  const persistedItemCount = stateJson.currentTurnPersistedItemCount ?? 0;
  const deferredIndexes = stateJson.currentTurnDeferredSessionItemIndexes ?? [];
  if (
    deferredIndexes.length > 0 ||
    stateJson.currentTurnBlockedSessionStartIndex !== undefined ||
    (stateJson.currentTurnExecutedWithSessionBinding === true &&
      stateJson.pendingSessionWrite === undefined) ||
    stateJson.pendingSessionHistoryTransaction !== undefined
  ) {
    throw new UserError(
      'Serialized output guardrail session transaction authority cannot be resumed safely. Start a new run from the persisted session history.',
    );
  }
  if (persistedItemCount > stateJson.generatedItems.length) {
    throw new UserError(
      'Run state contains unsupported serialized output guardrail session transaction state.',
    );
  }

  const hasUnsupportedExecutionProvenance = [
    ...stateJson.generatedItems,
    ...(stateJson.lastProcessedResponse?.newItems ?? []),
  ].some(
    (item) =>
      item.type === 'tool_call_output_item' &&
      item.executionStatus === 'executed' &&
      item.rawItem.type !== 'function_call_result' &&
      item.rawItem.type !== 'shell_call_output' &&
      item.rawItem.type !== 'computer_call_result' &&
      item.rawItem.type !== 'apply_patch_call_output',
  );
  if (hasUnsupportedExecutionProvenance) {
    throw new UserError(
      'Run state contains execution provenance for an unsupported tool output type.',
    );
  }
}

function requiresProviderReader(
  state: z.infer<typeof SerializedRunState>,
): boolean {
  const provider = isProviderRecord;
  const response = (value: z.infer<typeof modelResponseSchema>) =>
    value._updatedEffort !== undefined ||
    value.endTurn !== undefined ||
    value.checkpointReason !== undefined ||
    value.output.some(provider);
  return Boolean(
    (state.currentStep?.type === 'next_step_run_again' &&
      state.currentStep.checkpointReason) ||
    state.modelResponses.some(response) ||
    (state.lastModelResponse && response(state.lastModelResponse)) ||
    (Array.isArray(state.originalInput) &&
      state.originalInput.some(provider)) ||
    state.pendingInput?.some(provider) ||
    state.generatedItems.some(
      (x) => x.type === 'provider_item' || provider(x.rawItem),
    ) ||
    state.lastProcessedResponse?.newItems.some(
      (x) => x.type === 'provider_item',
    ),
  );
}

function containsSerializedCompactionRunItems(
  stateJson: z.infer<typeof SerializedRunState>,
): boolean {
  return (
    containsCompactionRunItems(stateJson.generatedItems) ||
    containsCompactionRunItems(stateJson.lastProcessedResponse?.newItems)
  );
}

function containsCompactionRunItems(
  items: z.infer<typeof itemSchema>[] | undefined,
): boolean {
  return Boolean(items?.some((item) => item.type === 'compaction_item'));
}

function containsProgrammaticToolCallingState(
  stateJson: z.infer<typeof SerializedRunState>,
): boolean {
  return (
    containsProgrammaticToolCallingProtocolItems(stateJson.originalInput) ||
    stateJson.modelResponses.some(
      containsProgrammaticToolCallingInModelResponse,
    ) ||
    containsProgrammaticToolCallingInModelResponse(
      stateJson.lastModelResponse,
    ) ||
    containsProgrammaticToolCallingRunItems(stateJson.generatedItems) ||
    containsProgrammaticToolCallingInProcessedResponse(
      stateJson.lastProcessedResponse,
    )
  );
}

function containsProgrammaticToolCallingInModelResponse(
  modelResponse: z.infer<typeof modelResponseSchema> | undefined,
): boolean {
  return Boolean(
    modelResponse?.output.some(isProgrammaticToolCallingProtocolItem),
  );
}

function containsProgrammaticToolCallingRunItems(
  items: z.infer<typeof itemSchema>[] | undefined,
): boolean {
  return Boolean(
    items?.some((item) => isProgrammaticToolCallingProtocolItem(item.rawItem)),
  );
}

function containsProgrammaticToolCallingProtocolItems(
  items: string | protocol.ModelItem[],
): boolean {
  return Array.isArray(items)
    ? items.some(isProgrammaticToolCallingProtocolItem)
    : false;
}

function containsProgrammaticToolCallingInProcessedResponse(
  processedResponse:
    z.infer<typeof serializedProcessedResponseSchema> | undefined,
): boolean {
  if (!processedResponse) {
    return false;
  }

  return (
    containsProgrammaticToolCallingRunItems(processedResponse.newItems) ||
    processedResponse.functions.some(({ toolCall }) =>
      isProgrammaticToolCallingProtocolItem(toolCall),
    ) ||
    (processedResponse.functionToolsNotFound ?? []).some(({ toolCall }) =>
      isProgrammaticToolCallingProtocolItem(toolCall),
    ) ||
    (processedResponse.shellActions ?? []).some(({ toolCall }) =>
      isProgrammaticToolCallingProtocolItem(toolCall),
    ) ||
    (processedResponse.applyPatchActions ?? []).some(({ toolCall }) =>
      isProgrammaticToolCallingProtocolItem(toolCall),
    )
  );
}

function isProgrammaticToolCallingProtocolItem(value: unknown): boolean {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const item = value as {
    type?: unknown;
    caller?: { type?: unknown; callerId?: unknown };
  };
  if (item.type === 'program' || item.type === 'program_output') {
    return true;
  }

  if (
    item.type !== 'function_call' &&
    item.type !== 'function_call_result' &&
    item.type !== 'shell_call' &&
    item.type !== 'shell_call_output' &&
    item.type !== 'apply_patch_call' &&
    item.type !== 'apply_patch_call_output' &&
    item.type !== 'hosted_tool_call'
  ) {
    return false;
  }

  return (
    item.caller?.type === 'program' && typeof item.caller.callerId === 'string'
  );
}

function containsSerializedToolSearchState(
  stateJson: z.infer<typeof SerializedRunState>,
): boolean {
  return (
    containsToolSearchProtocolItems(stateJson.originalInput) ||
    containsToolSearchInModelResponses(stateJson.modelResponses) ||
    containsToolSearchInModelResponse(stateJson.lastModelResponse) ||
    containsToolSearchRunItems(stateJson.generatedItems) ||
    containsToolSearchInProcessedResponse(stateJson.lastProcessedResponse)
  );
}

function containsToolSearchInModelResponses(
  modelResponses: z.infer<typeof modelResponseSchema>[],
): boolean {
  return modelResponses.some(containsToolSearchInModelResponse);
}

function containsToolSearchInModelResponse(
  modelResponse: z.infer<typeof modelResponseSchema> | undefined,
): boolean {
  return Boolean(
    modelResponse?.output.some((item) => isToolSearchProtocolType(item.type)),
  );
}

function containsToolSearchRunItems(
  items: z.infer<typeof itemSchema>[] | undefined,
): boolean {
  return Boolean(
    items?.some(
      (item) =>
        item.type === 'tool_search_call_item' ||
        item.type === 'tool_search_output_item' ||
        isToolSearchProtocolType(item.rawItem?.type),
    ),
  );
}

function containsToolSearchProtocolItems(
  items: string | protocol.ModelItem[],
): boolean {
  return Array.isArray(items)
    ? items.some((item) => isToolSearchProtocolType(item.type))
    : false;
}

function containsToolSearchInProcessedResponse(
  processedResponse:
    z.infer<typeof serializedProcessedResponseSchema> | undefined,
): boolean {
  return containsToolSearchRunItems(processedResponse?.newItems);
}

function containsSerializedToolOutputCustomData(
  stateJson: z.infer<typeof SerializedRunState>,
): boolean {
  return (
    containsToolOutputCustomDataRunItems(stateJson.generatedItems) ||
    containsToolOutputCustomDataRunItems(
      stateJson.lastProcessedResponse?.newItems,
    )
  );
}

function containsStructuredToolOutputState(
  stateJson: z.infer<typeof SerializedRunState>,
): boolean {
  if (
    containsStructuredToolOutputRunItems(stateJson.generatedItems) ||
    containsStructuredToolOutputRunItems(
      stateJson.lastProcessedResponse?.newItems,
    )
  ) {
    return true;
  }

  return Boolean(
    stateJson.completedToolInvocationEvidence?.some(({ invocations }) =>
      Object.values(invocations).some(({ items }) =>
        items.some(
          (reference) =>
            'item' in reference &&
            reference.item.type === 'tool_call_output_item' &&
            typeof reference.item.output !== 'string',
        ),
      ),
    ),
  );
}

function containsStructuredToolOutputRunItems(
  items: z.infer<typeof itemSchema>[] | undefined,
): boolean {
  return Boolean(
    items?.some(
      (item) =>
        item.type === 'tool_call_output_item' &&
        typeof item.output !== 'string',
    ),
  );
}

function containsToolOutputCustomDataRunItems(
  items: z.infer<typeof itemSchema>[] | undefined,
): boolean {
  return Boolean(
    items?.some(
      (item) =>
        item.type === 'tool_call_output_item' &&
        Object.prototype.hasOwnProperty.call(item, 'customData'),
    ),
  );
}

function isToolSearchProtocolType(type: unknown): boolean {
  return type === 'tool_search_call' || type === 'tool_search_output';
}

function addSerializedRuntimeToolKey(
  runtimeToolKeys: Set<string>,
  runtimeToolKey: string,
): void {
  if (runtimeToolKeys.has(runtimeToolKey)) {
    throw new UserError(
      'Serialized client tool_search output contains multiple tools with the same routed identity. Assign unique tool names or namespaces before resuming RunState.',
    );
  }
  runtimeToolKeys.add(runtimeToolKey);
}

function collectSerializedRuntimeToolKeys(
  value: unknown,
  runtimeToolKeys: Set<string>,
  namespace?: string,
  validateRecognizedShape = false,
): void {
  if (!value || typeof value !== 'object') {
    return;
  }

  const candidate = value as {
    type?: unknown;
    name?: unknown;
    namespace?: unknown;
    deferLoading?: unknown;
    defer_loading?: unknown;
    tools?: unknown;
    server_label?: unknown;
    providerData?: unknown;
  };

  if (candidate.type === 'namespace') {
    if (
      typeof candidate.name !== 'string' ||
      candidate.name.length === 0 ||
      !Array.isArray(candidate.tools)
    ) {
      if (validateRecognizedShape) {
        throw new UserError(
          'Serialized client tool_search output contains a namespace without a valid routed identity.',
        );
      }
      return;
    }
    const nestedNamespace =
      typeof candidate.name === 'string' ? candidate.name : namespace;
    for (const nestedTool of candidate.tools) {
      collectSerializedRuntimeToolKeys(
        nestedTool,
        runtimeToolKeys,
        nestedNamespace,
        true,
      );
    }
    return;
  }

  const explicitNamespace =
    typeof candidate.namespace === 'string' && candidate.namespace.length > 0
      ? candidate.namespace
      : namespace;
  if (candidate.type === 'function') {
    if (typeof candidate.name !== 'string' || candidate.name.length === 0) {
      if (validateRecognizedShape) {
        throw new UserError(
          'Serialized client tool_search output contains a function without a valid routed identity.',
        );
      }
      return;
    }
    const directNamespace =
      typeof candidate.namespace === 'string' && candidate.namespace.length > 0
        ? candidate.namespace
        : undefined;
    if (candidate.name === namespace || candidate.name === directNamespace) {
      throw new UserError(
        'Responses tool search reserves same-name namespaces for deferred top-level function tools. Rename the namespace or tool name to avoid ambiguous dispatch.',
      );
    }

    const lookupKey = getFunctionToolLookupKey(
      candidate.name,
      explicitNamespace ??
        (candidate.deferLoading === true || candidate.defer_loading === true
          ? candidate.name
          : undefined),
    );
    if (lookupKey) {
      addSerializedRuntimeToolKey(runtimeToolKeys, lookupKey);
    }
    return;
  }

  if (candidate.type === 'mcp') {
    if (
      typeof candidate.server_label !== 'string' ||
      candidate.server_label.length === 0
    ) {
      if (validateRecognizedShape) {
        throw new UserError(
          'Serialized client tool_search output contains an MCP tool without a valid routed identity.',
        );
      }
      return;
    }
    addSerializedRuntimeToolKey(
      runtimeToolKeys,
      `mcp:${candidate.server_label}`,
    );
    return;
  }

  if (!candidate.providerData || typeof candidate.providerData !== 'object') {
    return;
  }

  collectSerializedRuntimeToolKeys(
    candidate.providerData,
    runtimeToolKeys,
    explicitNamespace,
    false,
  );
}

function getSerializedRuntimeToolKeys(
  toolSearchOutput: protocol.ToolSearchOutputItem,
): Set<string> {
  const runtimeToolKeys = new Set<string>();
  for (const tool of toolSearchOutput.tools) {
    collectSerializedRuntimeToolKeys(tool, runtimeToolKeys, undefined, true);
  }
  return runtimeToolKeys;
}

function getRuntimeToolKeys<TContext>(
  runtimeTools: Tool<TContext>[],
  options: {
    allowUnsupported?: boolean;
    rejectDuplicateKeys?: boolean;
  } = {},
): Set<string> {
  const runtimeToolKeys = new Set<string>();
  const runtimeToolsByKey = new Map<string, Tool<TContext>>();
  for (const tool of runtimeTools) {
    const runtimeToolKey = getToolSearchRuntimeRoutingKey(tool);
    if (!runtimeToolKey) {
      if (options.allowUnsupported) {
        continue;
      }
      throw new UserError(
        'Client tool_search execute() returned an unsupported runtime tool during RunState rehydration.',
      );
    }
    if (options.rejectDuplicateKeys && runtimeToolsByKey.has(runtimeToolKey)) {
      throw new UserError(
        'Client tool_search execute() returned multiple tools with the same routed identity during RunState rehydration.',
      );
    }
    runtimeToolsByKey.set(runtimeToolKey, tool);
    runtimeToolKeys.add(runtimeToolKey);
  }
  return runtimeToolKeys;
}

function formatRuntimeToolKeys(runtimeToolKeys: Set<string>): string {
  return [...runtimeToolKeys].sort().join(', ');
}

function selectSerializedRuntimeTools<TContext>(args: {
  agent: Agent<any, any>;
  toolSearchCall: protocol.ToolSearchCallItem;
  expectedRuntimeToolKeys: Set<string>;
  enabledRuntimeTools: Tool<TContext>[];
}): Tool<TContext>[] {
  const {
    agent,
    toolSearchCall,
    expectedRuntimeToolKeys,
    enabledRuntimeTools,
  } = args;
  const actualRuntimeToolKeys = getRuntimeToolKeys(enabledRuntimeTools, {
    rejectDuplicateKeys: true,
  });
  const hasExpectedKeys = [...expectedRuntimeToolKeys].every((runtimeToolKey) =>
    actualRuntimeToolKeys.has(runtimeToolKey),
  );
  const hasActualKeys = [...actualRuntimeToolKeys].every((runtimeToolKey) =>
    expectedRuntimeToolKeys.has(runtimeToolKey),
  );
  if (hasExpectedKeys && hasActualKeys) {
    return enabledRuntimeTools.filter((runtimeTool) => {
      const runtimeToolKey = getToolSearchRuntimeRoutingKey(runtimeTool);
      return (
        runtimeToolKey != null && expectedRuntimeToolKeys.has(runtimeToolKey)
      );
    });
  }

  if (logger.dontLogToolData) {
    throw new UserError(
      'RunState cannot resume custom client tool_search because the registered execute callback returned different runtime tools than the serialized state.',
    );
  }

  const callId = resolveToolSearchCallId(toolSearchCall);
  throw new UserError(
    `RunState cannot resume custom client tool_search call ${callId} for agent ${agent.name} because the registered execute callback returned runtime tools [${formatRuntimeToolKeys(actualRuntimeToolKeys)}] but the serialized state expects [${formatRuntimeToolKeys(expectedRuntimeToolKeys)}].`,
  );
}

async function getConfiguredAgentTools<TContext>(args: {
  agent: Agent<TContext, any>;
  context: RunContext<TContext>;
  owner: object;
  configuredToolsByAgent: Map<Agent<TContext, any>, Tool<TContext>[]>;
}): Promise<Tool<TContext>[]> {
  const { agent, context, configuredToolsByAgent } = args;
  const existing = configuredToolsByAgent.get(agent);
  if (existing) {
    return existing;
  }

  const configuredTools = (await agent.getAllTools(
    context,
    undefined,
    args.owner,
  )) as Tool<TContext>[];
  configuredToolsByAgent.set(agent, configuredTools);
  return configuredTools;
}

type RunStateCapabilitySnapshot<TContext> = {
  availableTools: Tool<TContext>[];
  callbackTools: Tool<TContext>[];
  handoffs: Handoff<any, any>[];
  functionMap: Map<FunctionToolLookupKey, FunctionTool<TContext>>;
  functionToolsByCallId: Map<string, FunctionTool<TContext>>;
  runtimeFunctionTools: Set<FunctionTool<TContext>>;
  handoffMap: Map<string, Handoff<any, any>>;
  mcpToolMap: Map<string, HostedMCPTool>;
  replaceableRuntimeToolKeys: Set<string>;
};

function throwAmbiguousFunctionCallId(
  agent: Agent<any, any>,
  callId: string,
  routedToolKeys: Iterable<string>,
): never {
  if (logger.dontLogToolData) {
    throw new UserError(
      'RunState cannot resume because a function call ID is associated with multiple routed tool identities.',
    );
  }

  throw new UserError(
    `RunState cannot resume function call ${callId} for agent ${agent.name} because the call ID is reused across routed tool identities [${[
      ...routedToolKeys,
    ].join(', ')}]. Use a unique call ID for each function call.`,
  );
}

type DeferredFunctionCallExpectation = {
  agent: Agent<any, any>;
  toolCall: protocol.FunctionCallItem;
  resolvedRoutedToolKey: string;
};

// JSON preserves the namespace on the call, but drops the tool's symbol.
// Bare calls still need the serialized tool to distinguish deferred tools.
function getSerializedFunctionToolStateKey(
  call: protocol.FunctionCallItem,
  tool: unknown,
): string | undefined {
  return getToolCallNamespace(call)
    ? getFunctionToolStateKeyForCall(call)
    : getFunctionToolStateKey(tool);
}

function assertUnambiguousFunctionCallIds<
  TContext,
  TAgent extends Agent<any, any>,
>(
  state: RunState<TContext, TAgent>,
  agentMap: Map<string, Agent<any, any>>,
  serializedProcessedResponse?: z.infer<
    typeof serializedProcessedResponseSchema
  >,
): DeferredFunctionCallExpectation[] {
  const deferredFunctionCallExpectations: DeferredFunctionCallExpectation[] =
    [];
  const generatedCallsByAgent = new Map<Agent<any, any>, Map<string, string>>();
  for (const item of state._generatedItems) {
    if (
      !(item instanceof RunToolCallItem) ||
      item.rawItem.type !== 'function_call'
    ) {
      continue;
    }
    const agent = item.agent as Agent<any, any>;
    const routedToolKey = getFunctionToolStateKeyForCall(item.rawItem);
    if (!routedToolKey) {
      continue;
    }
    const callsById = generatedCallsByAgent.get(agent) ?? new Map();
    const previousRoutedToolKey = callsById.get(item.rawItem.callId);
    if (previousRoutedToolKey && previousRoutedToolKey !== routedToolKey) {
      throwAmbiguousFunctionCallId(agent, item.rawItem.callId, [
        previousRoutedToolKey,
        routedToolKey,
      ]);
    }
    callsById.set(item.rawItem.callId, routedToolKey);
    generatedCallsByAgent.set(agent, callsById);
  }

  type ProcessedFunctionCallIdentity = {
    rawRoutedToolKey: string;
    resolvedRoutedToolKey: string;
  };
  const processedCallsByAgent = new Map<
    Agent<any, any>,
    Map<string, ProcessedFunctionCallIdentity>
  >();
  if (serializedProcessedResponse) {
    const agent = state._currentAgent as Agent<any, any>;
    const processedCallsById = new Map<string, ProcessedFunctionCallIdentity>();
    for (const functionCall of serializedProcessedResponse.functions) {
      const toolCall = functionCall.toolCall as protocol.FunctionCallItem;
      const rawRoutedToolKey = getFunctionToolStateKeyForCall(toolCall);
      if (!rawRoutedToolKey) {
        continue;
      }
      const serializedToolStateKey = getSerializedFunctionToolStateKey(
        toolCall,
        functionCall.tool,
      );
      const resolvedRoutedToolKey = serializedToolStateKey
        ? getFunctionToolStateKeyForResolvedCall(
            toolCall,
            functionCall.tool,
            serializedToolStateKey,
          )
        : rawRoutedToolKey;
      if (!resolvedRoutedToolKey) {
        throwAmbiguousFunctionCallId(agent, toolCall.callId, [
          rawRoutedToolKey,
          serializedToolStateKey!,
        ]);
      }
      if (resolvedRoutedToolKey !== rawRoutedToolKey) {
        deferredFunctionCallExpectations.push({
          agent,
          toolCall,
          resolvedRoutedToolKey,
        });
      }
      const callId = toolCall.callId;
      const previousProcessedIdentity = processedCallsById.get(callId);
      if (
        previousProcessedIdentity &&
        previousProcessedIdentity.resolvedRoutedToolKey !==
          resolvedRoutedToolKey
      ) {
        throwAmbiguousFunctionCallId(agent, callId, [
          previousProcessedIdentity.resolvedRoutedToolKey,
          resolvedRoutedToolKey,
        ]);
      }
      const generatedRoutedToolKey = generatedCallsByAgent
        .get(agent)
        ?.get(callId);
      if (
        generatedRoutedToolKey &&
        generatedRoutedToolKey !== rawRoutedToolKey
      ) {
        throwAmbiguousFunctionCallId(agent, callId, [
          generatedRoutedToolKey,
          rawRoutedToolKey,
        ]);
      }
      processedCallsById.set(callId, {
        rawRoutedToolKey,
        resolvedRoutedToolKey,
      });
    }
    processedCallsByAgent.set(agent, processedCallsById);
  }

  if (state._currentStep?.type !== 'next_step_interruption') {
    return deferredFunctionCallExpectations;
  }

  for (const value of state._currentStep.data?.interruptions ?? []) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const interruption = value as {
      rawItem?: unknown;
      functionToolStateKey?: unknown;
      agent?: unknown;
    };
    if (
      !interruption.rawItem ||
      typeof interruption.rawItem !== 'object' ||
      (interruption.rawItem as { type?: unknown }).type !== 'function_call'
    ) {
      continue;
    }
    const rawItem = interruption.rawItem as protocol.FunctionCallItem;
    const rawItemRoutedToolKey = getFunctionToolStateKeyForCall(rawItem);
    if (!rawItemRoutedToolKey) {
      continue;
    }
    const interruptionAgent =
      interruption.agent && typeof interruption.agent === 'object'
        ? resolveSerializedAgent(
            interruption.agent as any,
            agentMap,
            state._currentAgent,
          )
        : (state._currentAgent as Agent<any, any>);
    const generatedRoutedToolKey = generatedCallsByAgent
      .get(interruptionAgent)
      ?.get(rawItem.callId);
    if (
      generatedRoutedToolKey &&
      generatedRoutedToolKey !== rawItemRoutedToolKey
    ) {
      throwAmbiguousFunctionCallId(interruptionAgent, rawItem.callId, [
        generatedRoutedToolKey,
        rawItemRoutedToolKey,
      ]);
    }
    const processedIdentity = processedCallsByAgent
      .get(interruptionAgent)
      ?.get(rawItem.callId);
    if (
      processedIdentity &&
      processedIdentity.rawRoutedToolKey !== rawItemRoutedToolKey
    ) {
      throwAmbiguousFunctionCallId(interruptionAgent, rawItem.callId, [
        processedIdentity.rawRoutedToolKey,
        rawItemRoutedToolKey,
      ]);
    }
    const expectedRoutedToolKey =
      processedIdentity?.resolvedRoutedToolKey ?? rawItemRoutedToolKey;
    if (typeof interruption.functionToolStateKey === 'string') {
      const validationRequiresPendingNestedState =
        interruptionAgent !== state._currentAgent && !processedIdentity;
      if (
        !validationRequiresPendingNestedState &&
        interruption.functionToolStateKey !== expectedRoutedToolKey
      ) {
        throwAmbiguousFunctionCallId(interruptionAgent, rawItem.callId, [
          expectedRoutedToolKey,
          interruption.functionToolStateKey,
        ]);
      }
    }
  }
  return deferredFunctionCallExpectations;
}

// Replay and approval restoration must agree on which result was active
// for a routed key at the moment a particular agent issued a call.
function createSearchRoutingHistory<
  TAgent,
  TOutput extends { rawItem: protocol.ToolSearchOutputItem },
>() {
  const routedOwnersByAgent = new Map<TAgent, Map<string, TOutput>>();
  const entriesByReplacementKeyByAgent = new Map<
    TAgent,
    Map<string, TOutput>
  >();
  function record(agent: TAgent, item: TOutput, keys: ReadonlySet<string>) {
    const routedOwners = routedOwnersByAgent.get(agent) ?? new Map();
    const entriesByReplacementKey =
      entriesByReplacementKeyByAgent.get(agent) ?? new Map();
    const replacementKey = getToolSearchOutputReplacementKey(item.rawItem);
    if (replacementKey) {
      const previousEntry = entriesByReplacementKey.get(replacementKey);
      if (previousEntry) {
        for (const [routedKey, owner] of routedOwners) {
          if (owner === previousEntry) {
            routedOwners.delete(routedKey);
          }
        }
      }
      entriesByReplacementKey.set(replacementKey, item);
    }
    for (const routedKey of keys) {
      routedOwners.set(routedKey, item);
    }
    routedOwnersByAgent.set(agent, routedOwners);
    entriesByReplacementKeyByAgent.set(agent, entriesByReplacementKey);
  }
  return { record, routedOwnersByAgent };
}

function collectDeferredToolSearchProvenanceByCallId<TContext>(args: {
  state: RunState<TContext, Agent<any, any>>;
  effectiveToolSearchOutputs: RunToolSearchOutputItem[];
  serializedRuntimeToolKeysByOutput: Map<RunToolSearchOutputItem, Set<string>>;
}): Map<Agent<any, any>, Map<string, string>> {
  const {
    state,
    effectiveToolSearchOutputs,
    serializedRuntimeToolKeysByOutput,
  } = args;
  const effectiveOutputs = new Set(effectiveToolSearchOutputs);
  const { record, routedOwnersByAgent } = createSearchRoutingHistory<
    Agent<any, any>,
    RunToolSearchOutputItem
  >();
  const deferredKeysByCallIdByAgent = new Map<
    Agent<any, any>,
    Map<string, string>
  >();

  for (const item of state._generatedItems) {
    if (item instanceof RunToolSearchOutputItem && effectiveOutputs.has(item)) {
      const agent = item.agent as Agent<any, any>;
      record(
        agent,
        item,
        serializedRuntimeToolKeysByOutput.get(item) ?? new Set(),
      );
      continue;
    }

    if (
      !(item instanceof RunToolCallItem) ||
      item.rawItem.type !== 'function_call' ||
      getToolCallNamespace(item.rawItem)
    ) {
      continue;
    }
    const name = item.rawItem.name;
    const bareKey = getFunctionToolLookupKey(name);
    const deferredKey = getFunctionToolLookupKey(name, name);
    const routedOwners = routedOwnersByAgent.get(item.agent);
    if (
      !bareKey ||
      !deferredKey ||
      routedOwners?.has(bareKey) ||
      !routedOwners?.has(deferredKey)
    ) {
      continue;
    }
    const keysByCallId =
      deferredKeysByCallIdByAgent.get(item.agent) ?? new Map();
    keysByCallId.set(item.rawItem.callId, deferredKey);
    deferredKeysByCallIdByAgent.set(item.agent, keysByCallId);
  }

  return deferredKeysByCallIdByAgent;
}

function assertDeferredFunctionCallProvenance<TContext>(args: {
  expectations: DeferredFunctionCallExpectation[];
  capabilitySnapshotsByAgent: Map<
    Agent<TContext, any>,
    RunStateCapabilitySnapshot<TContext>
  >;
  deferredToolSearchKeysByCallIdByAgent: Map<
    Agent<any, any>,
    Map<string, string>
  >;
}): void {
  const {
    expectations,
    capabilitySnapshotsByAgent,
    deferredToolSearchKeysByCallIdByAgent,
  } = args;
  for (const expectation of expectations) {
    const snapshot = capabilitySnapshotsByAgent.get(expectation.agent);
    if (snapshot?.handoffMap.has(expectation.toolCall.name)) {
      throwAmbiguousFunctionCallId(
        expectation.agent,
        expectation.toolCall.callId,
        [expectation.toolCall.name, expectation.resolvedRoutedToolKey],
      );
    }
    const configuredOwner = snapshot
      ? resolveFunctionToolCall(expectation.toolCall, snapshot.functionMap)
      : undefined;
    if (configuredOwner) {
      if (
        getFunctionToolStateKey(configuredOwner) ===
        expectation.resolvedRoutedToolKey
      ) {
        continue;
      }
      throwAmbiguousFunctionCallId(
        expectation.agent,
        expectation.toolCall.callId,
        [
          getFunctionToolStateKey(configuredOwner) ?? configuredOwner.name,
          expectation.resolvedRoutedToolKey,
        ],
      );
    }
    if (
      deferredToolSearchKeysByCallIdByAgent
        .get(expectation.agent)
        ?.get(expectation.toolCall.callId) !== expectation.resolvedRoutedToolKey
    ) {
      throwAmbiguousFunctionCallId(
        expectation.agent,
        expectation.toolCall.callId,
        [
          getFunctionToolStateKeyForCall(expectation.toolCall) ??
            expectation.toolCall.name,
          expectation.resolvedRoutedToolKey,
        ],
      );
    }
  }
}

// Use the same occurrence for approval checks and runtime replay. Provider
// IDs may repeat, and outputs without one consume pending calls in order.
function createClientSearchHistory<
  TAgent,
  TOutput extends { rawItem: protocol.ToolSearchOutputItem },
>() {
  type ToolSearchCallOccurrence = {
    pendingCall: {
      agent: TAgent;
      toolSearchCall: protocol.ToolSearchCallItem;
    };
    output?: TOutput;
  };
  const toolSearchCallOccurrences: ToolSearchCallOccurrence[] = [];
  const latestOccurrenceByAgentAndCallId = new Map<
    TAgent,
    Map<string, ToolSearchCallOccurrence>
  >();
  const pendingOccurrencesByAgent = new Map<
    TAgent,
    ToolSearchCallOccurrence[]
  >();

  function addCall(agent: TAgent, toolSearchCall: protocol.ToolSearchCallItem) {
    const callId = resolveToolSearchCallId(toolSearchCall);
    const occurrence: ToolSearchCallOccurrence = {
      pendingCall: {
        agent,
        toolSearchCall,
      },
    };
    toolSearchCallOccurrences.push(occurrence);
    const pendingOccurrences = pendingOccurrencesByAgent.get(agent) ?? [];
    pendingOccurrences.push(occurrence);
    pendingOccurrencesByAgent.set(agent, pendingOccurrences);
    const occurrencesByCallId =
      latestOccurrenceByAgentAndCallId.get(agent) ?? new Map();
    occurrencesByCallId.set(callId, occurrence);
    latestOccurrenceByAgentAndCallId.set(agent, occurrencesByCallId);
  }
  function addOutput(agent: TAgent, item: TOutput) {
    const explicitCallId = getToolSearchProviderCallId(item.rawItem);
    const pendingOccurrences = pendingOccurrencesByAgent.get(agent) ?? [];
    const occurrence = explicitCallId
      ? latestOccurrenceByAgentAndCallId.get(agent)?.get(explicitCallId)
      : pendingOccurrences.shift();
    if (!occurrence) return false;
    if (explicitCallId) {
      const pendingIndex = pendingOccurrences.indexOf(occurrence);
      if (pendingIndex >= 0) {
        pendingOccurrences.splice(pendingIndex, 1);
      }
    }
    occurrence.output = item;
    return true;
  }
  return { addCall, addOutput, occurrences: toolSearchCallOccurrences };
}

async function rehydrateToolSearchRuntimeTools<
  TContext,
  TAgent extends Agent<any, any>,
>(
  state: RunState<TContext, TAgent>,
  options: {
    agentMap: Map<string, Agent<any, any>>;
    schemaVersion: SupportedSchemaVersion;
    serializedProcessedResponse?: z.infer<
      typeof serializedProcessedResponseSchema
    >;
    prepareCurrentAgentForLegacyApprovals?: boolean;
  },
): Promise<Map<Agent<TContext, any>, RunStateCapabilitySnapshot<TContext>>> {
  const deferredFunctionCallExpectations = assertUnambiguousFunctionCallIds(
    state,
    options.agentMap,
    options.serializedProcessedResponse,
  );
  const configuredToolsByAgent = new Map<
    Agent<TContext, any>,
    Tool<TContext>[]
  >();
  const capabilitySnapshotsByAgent = new Map<
    Agent<TContext, any>,
    RunStateCapabilitySnapshot<TContext>
  >();
  const history = createClientSearchHistory<
    Agent<TContext, any>,
    RunToolSearchOutputItem
  >();
  for (const item of state._generatedItems) {
    if (item instanceof RunToolSearchCallItem) {
      if (getToolSearchExecution(item.rawItem) === 'server') {
        continue;
      }

      history.addCall(item.agent as Agent<TContext, any>, item.rawItem);
      continue;
    }

    if (
      !(item instanceof RunToolSearchOutputItem) ||
      getToolSearchExecution(item.rawItem) === 'server'
    ) {
      continue;
    }

    const agent = item.agent as Agent<TContext, any>;
    if (!history.addOutput(agent, item)) {
      const callId = resolveToolSearchCallId(item.rawItem);
      throw new UserError(
        logger.dontLogToolData
          ? 'RunState cannot resume custom client tool_search because the serialized state is missing the matching tool_search call item.'
          : `RunState cannot resume custom client tool_search output ${callId} for agent ${item.agent.name} because the serialized state is missing the matching tool_search call item.`,
      );
    }
  }
  const toolSearchCallOccurrences = history.occurrences;
  const effectiveToolSearchOutputs = toolSearchCallOccurrences
    .map((occurrence) => occurrence.output)
    .filter((item): item is RunToolSearchOutputItem => Boolean(item));
  const occurrencesByOutput = new Map(
    toolSearchCallOccurrences.flatMap((occurrence) =>
      occurrence.output ? [[occurrence.output, occurrence] as const] : [],
    ),
  );
  const serializedRuntimeToolKeysByOutput = new Map<
    RunToolSearchOutputItem,
    Set<string>
  >();
  for (const item of effectiveToolSearchOutputs) {
    serializedRuntimeToolKeysByOutput.set(
      item,
      getSerializedRuntimeToolKeys(item.rawItem),
    );
  }

  const agentsToPrepare = new Set(
    effectiveToolSearchOutputs.map(
      (item) => item.agent as Agent<TContext, any>,
    ),
  );
  if (options.serializedProcessedResponse) {
    agentsToPrepare.add(state._currentAgent as Agent<TContext, any>);
  }
  if (options.prepareCurrentAgentForLegacyApprovals) {
    agentsToPrepare.add(state._currentAgent as Agent<TContext, any>);
  }

  for (const agent of agentsToPrepare) {
    const configuredTools = await getConfiguredAgentTools({
      agent,
      context: state._context,
      configuredToolsByAgent,
      owner: state,
    });
    const existingRuntimeTools = state.getToolSearchRuntimeTools(agent);
    const enabledRuntimeTools = await getEnabledToolSearchRuntimeTools(
      state,
      agent,
    );
    const capabilities = resolveModelVisibleToolNameCollisions(
      [...configuredTools, ...enabledRuntimeTools],
      await agent.getEnabledHandoffs(state._context),
      'warn',
    );
    const availableTools = [...capabilities.tools];
    capabilitySnapshotsByAgent.set(agent, {
      availableTools,
      callbackTools: [...availableTools],
      handoffs: capabilities.handoffs,
      functionMap: buildFunctionToolLookupMap(
        availableTools.filter((tool) => tool.type === 'function'),
      ),
      functionToolsByCallId: new Map(),
      runtimeFunctionTools: new Set(
        existingRuntimeTools.filter(
          (tool): tool is FunctionTool<TContext> => tool.type === 'function',
        ),
      ),
      handoffMap: new Map(
        capabilities.handoffs.map((handoff) => [handoff.toolName, handoff]),
      ),
      mcpToolMap: new Map(
        availableTools
          .filter(
            (tool): tool is HostedMCPTool =>
              tool.type === 'hosted_tool' && tool.providerData?.type === 'mcp',
          )
          .map((tool) => [tool.providerData.server_label, tool]),
      ),
      replaceableRuntimeToolKeys: new Set(
        existingRuntimeTools
          .map((tool) => getToolSearchRuntimeRoutingKey(tool))
          .filter((key): key is string => typeof key === 'string'),
      ),
    });
  }

  assertDeferredFunctionCallProvenance({
    expectations: deferredFunctionCallExpectations,
    capabilitySnapshotsByAgent,
    deferredToolSearchKeysByCallIdByAgent:
      collectDeferredToolSearchProvenanceByCallId({
        state: state as RunState<TContext, Agent<any, any>>,
        effectiveToolSearchOutputs,
        serializedRuntimeToolKeysByOutput,
      }),
  });

  if (
    schemaVersionSupportsV116State(options.schemaVersion) &&
    options.serializedProcessedResponse
  ) {
    const currentAgent = state._currentAgent as Agent<TContext, any>;
    const currentSnapshot = capabilitySnapshotsByAgent.get(currentAgent)!;
    for (const serializedHandoff of options.serializedProcessedResponse
      .handoffs) {
      if (!serializedHandoff.targetAgent) {
        throw new UserError(
          'Run state handoff is missing its required target agent identity.',
        );
      }
      const targetAgent = resolveSerializedAgent(
        serializedHandoff.targetAgent,
        options.agentMap,
      );
      const handoff = currentSnapshot.handoffMap.get(
        serializedHandoff.handoff.toolName,
      );
      if (!handoff || handoff.agent !== targetAgent) {
        throw new UserError(
          `Handoff ${serializedHandoff.handoff.toolName} not found`,
        );
      }
    }
  }

  for (const agent of new Set(
    effectiveToolSearchOutputs.map(
      (item) => item.agent as Agent<TContext, any>,
    ),
  )) {
    validateClientToolSearchSupport(
      capabilitySnapshotsByAgent.get(agent)!.availableTools,
    );
  }

  type ToolSearchRehydrationRecord = {
    pendingCall: {
      agent: Agent<TContext, any>;
      toolSearchCall: protocol.ToolSearchCallItem;
    };
    expectedRuntimeToolKeys: Set<string>;
    toolSearchTool?: Tool<TContext>;
    runtimeTools?: Tool<TContext>[];
  };
  const rehydrationRecords = new Map<
    RunToolSearchOutputItem,
    ToolSearchRehydrationRecord
  >();

  for (const item of effectiveToolSearchOutputs) {
    const callId = resolveToolSearchCallId(item.rawItem);
    const agent = item.agent as Agent<TContext, any>;
    const snapshot = capabilitySnapshotsByAgent.get(agent)!;
    const expectedRuntimeToolKeys =
      serializedRuntimeToolKeysByOutput.get(item)!;
    const pendingCall = occurrencesByOutput.get(item)!.pendingCall;

    const toolSearchTool = getClientToolSearchHelper(snapshot.availableTools);
    const hasCustomExecutor = Boolean(
      toolSearchTool && getClientToolSearchExecutor(toolSearchTool),
    );
    if (expectedRuntimeToolKeys.size === 0) {
      rehydrationRecords.set(item, {
        pendingCall,
        expectedRuntimeToolKeys,
        ...(hasCustomExecutor ? { toolSearchTool } : {}),
      });
      continue;
    }
    if (!hasCustomExecutor) {
      const availableRuntimeToolKeys = getRuntimeToolKeys(
        snapshot.availableTools,
        { allowUnsupported: true },
      );
      if (
        [...expectedRuntimeToolKeys].every((runtimeToolKey) =>
          availableRuntimeToolKeys.has(runtimeToolKey),
        )
      ) {
        rehydrationRecords.set(item, {
          pendingCall,
          expectedRuntimeToolKeys,
        });
        continue;
      }
      if (logger.dontLogToolData) {
        throw new UserError(
          'RunState cannot resume custom client tool_search because the agent no longer provides toolSearchTool({ execution: "client", execute }).',
        );
      }
      throw new UserError(
        `RunState cannot resume custom client tool_search call ${callId} for agent ${pendingCall.agent.name} because the agent no longer provides toolSearchTool({ execution: "client", execute }).`,
      );
    }
    rehydrationRecords.set(item, {
      pendingCall,
      expectedRuntimeToolKeys,
      toolSearchTool,
    });
  }

  for (const generatedItem of state._generatedItems) {
    if (!(generatedItem instanceof RunToolSearchOutputItem)) {
      continue;
    }
    const record = rehydrationRecords.get(generatedItem);
    if (!record?.toolSearchTool) {
      continue;
    }
    const agent = record.pendingCall.agent;
    const snapshot = capabilitySnapshotsByAgent.get(agent)!;
    const { runtimeTools, callbackRuntimeTools } =
      await executeCustomClientToolSearch({
        agent,
        runContext: state._context,
        toolSearchCall: record.pendingCall.toolSearchCall,
        toolSearchTool: record.toolSearchTool,
        tools: snapshot.callbackTools,
      });
    const serializedRuntimeTools = selectSerializedRuntimeTools({
      agent,
      toolSearchCall: record.pendingCall.toolSearchCall,
      expectedRuntimeToolKeys: record.expectedRuntimeToolKeys,
      enabledRuntimeTools: runtimeTools,
    });
    record.runtimeTools = serializedRuntimeTools;
    snapshot.callbackTools.push(...callbackRuntimeTools);
  }

  for (const generatedItem of state._generatedItems) {
    if (generatedItem instanceof RunToolSearchOutputItem) {
      const record = rehydrationRecords.get(generatedItem);
      if (!record?.runtimeTools) {
        continue;
      }
      const agent = record.pendingCall.agent;
      const snapshot = capabilitySnapshotsByAgent.get(agent)!;
      const replacedRuntimeTools = state.getToolSearchRuntimeToolsForOutput(
        agent,
        generatedItem.rawItem,
      );
      const registeredRuntimeTools = registerRuntimeToolSearchTools({
        availableTools: snapshot.availableTools,
        functionMap: snapshot.functionMap,
        handoffMap: snapshot.handoffMap,
        mcpToolMap: snapshot.mcpToolMap,
        replaceableRuntimeToolKeys: snapshot.replaceableRuntimeToolKeys,
        replacedRuntimeTools,
        runtimeTools: record.runtimeTools,
      });
      for (const runtimeTool of registeredRuntimeTools) {
        if (runtimeTool.type === 'function') {
          snapshot.runtimeFunctionTools.add(runtimeTool);
        }
      }

      state.recordToolSearchRuntimeTools(
        agent,
        generatedItem.rawItem,
        registeredRuntimeTools,
      );
      continue;
    }

    if (
      generatedItem instanceof RunToolCallItem &&
      generatedItem.rawItem.type === 'function_call'
    ) {
      const agent = generatedItem.agent as Agent<TContext, any>;
      const snapshot = capabilitySnapshotsByAgent.get(agent);
      if (!snapshot) {
        continue;
      }
      const functionTool = resolveFunctionToolCall(
        generatedItem.rawItem,
        snapshot.functionMap,
      );
      if (functionTool) {
        if (snapshot.runtimeFunctionTools.has(functionTool)) {
          snapshot.functionToolsByCallId.set(
            generatedItem.rawItem.callId,
            functionTool,
          );
        }
      }
    }
  }

  return capabilitySnapshotsByAgent;
}

function restoreCurrentResponseProcessedOwnership(
  state: RunState<any, any>,
  stateJson: z.infer<typeof SerializedRunState>,
): void {
  const ownership = stateJson.currentResponseGeneratedItemOwnership;
  if (!ownership || !state._lastProcessedResponse) {
    return;
  }
  const processedItemCount =
    stateJson.lastProcessedResponse?.newItems.length ?? 0;
  state._lastProcessedResponse.newItems = state._generatedItems.slice(
    ownership.generatedItemStartIndex,
    ownership.generatedItemStartIndex + processedItemCount,
  );
  state._lastTurnResponse = state._modelResponses.at(-1);
  restoreCurrentResponseToolOutputGuardrailResultStart(
    state,
    ownership.toolOutputGuardrailResultStartIndex,
    ownership.interruptionGeneratedItemIndexes.includes(null),
  );
}

function restoreCurrentResponseInterruptionOwnership(
  stateJson: z.infer<typeof SerializedRunState>,
  state: RunState<any, any>,
  interruptions: RunToolApprovalItem[],
): RunToolApprovalItem[] {
  const ownership = stateJson.currentResponseGeneratedItemOwnership;
  if (!ownership) {
    return interruptions;
  }
  return ownership.interruptionGeneratedItemIndexes.map((index, offset) => {
    if (index === null) {
      const interruption = interruptions[offset];
      if (
        !interruption ||
        !state._ownsNestedApproval(interruption, interruptions)
      ) {
        throwCurrentResponseOwnershipError('unproven child approval');
      }
      return interruption;
    }
    const interruption = state._generatedItems[index];
    if (!(interruption instanceof RunToolApprovalItem)) {
      throwCurrentResponseOwnershipError();
    }
    return interruption;
  });
}

function indexPendingOwners(parentRequests: readonly RunToolApprovalItem[]) {
  // Child identities are relative to each snapshot. Match the same request
  // to its live parent owners before considering either local or delegated work.
  const ownersByRequest = new Map<string, Set<Agent<any, any>>>();
  for (const { agent, rawItem } of parentRequests) {
    const key = stableStringify([agent.name, rawItem]);
    const owners = ownersByRequest.get(key) ?? new Set<Agent<any, any>>();
    owners.add(agent);
    ownersByRequest.set(key, owners);
  }

  return ownersByRequest;
}

function pendingRequests(
  state: Pick<
    z.infer<typeof SerializedRunState>,
    'currentAgent' | 'currentStep' | 'generatedItems'
  >,
) {
  const step = state.currentStep;
  if (
    step?.type !== 'next_step_interruption' ||
    !Array.isArray(step.data.interruptions)
  )
    return [];
  return step.data.interruptions.flatMap((entry) => {
    const { data: request } = itemSchema.safeParse(entry);
    if (request?.type !== 'tool_approval_item') return [];
    return [
      {
        id: request.agent.identity ?? request.agent.name,
        reference: request.agent,
        request,
        key: stableStringify([request.agent.name, request.rawItem]),
        local:
          serializedValuesEqual(request.agent, state.currentAgent) &&
          // A legacy interruption may lack the deferred tool state key.
          // Its generated request still carries the same owner and raw call.
          state.generatedItems.some(
            (item) =>
              item.type === 'tool_approval_item' &&
              serializedValuesEqual(item.agent, request.agent) &&
              serializedValuesEqual(item.rawItem, request.rawItem),
          ),
      },
    ];
  });
}

// The parent and child may assign different identities to the same agent.
// Match their shared invocation records only for a recorded recipient.
function decisionOwnerKey(
  name: string | undefined,
  invocations: Record<string, string>,
) {
  return stableStringify([name, 'invocations', invocations]);
}

// collectInterruptions appends each child's requests in function-call
// order. Preserve those occurrences even when two raw requests are equal.
function pendingRouteOwners(
  state: z.infer<typeof SerializedRunState>,
  current: Agent<any, any>,
) {
  const owners = new Map<string, Set<Agent<any, any>>>();
  const unresolved = new Set<string>();
  function record(key: string, agent: Agent<any, any>) {
    const matches = owners.get(key) ?? new Set<Agent<any, any>>();
    matches.add(agent);
    owners.set(key, matches);
  }
  function collect(parent: {
    state: z.infer<typeof SerializedRunState>;
    current: Agent<any, any>;
  }): Map<string, Agent<any, any>[]> | undefined {
    const groups = [];
    const pending = new Map<string, Agent<any, any>[]>();
    for (const key of Object.keys(parent.state.pendingAgentToolRuns)) {
      const child = pendingChildTool(
        parent.state,
        parent.current,
        key,
        new Map(),
        undefined,
      );
      if (!child) {
        // A search-only sibling is not bound until its call is replayed.
        // It cannot disprove a different request with its own static route.
        const snapshot = SerializedRunState.safeParse(
          readChildSnapshot(parent.state.pendingAgentToolRuns[key]),
        ).data;
        if (!snapshot) return;
        for (const request of pendingRequests(snapshot))
          unresolved.add(request.key);
        // Call IDs are local to their agent. Keep the saved name even when
        // the search has not yet supplied the live agent for this call.
        const references = [snapshot.currentAgent];
        for (const item of snapshot.generatedItems) {
          if (item.type === 'handoff_output_item')
            references.push(item.sourceAgent, item.targetAgent);
          else references.push(item.agent);
        }
        for (const { agentIdentity, invocations } of snapshot.context
          .approvalInvocations ?? []) {
          const owner = references.find(
            (ref) => (ref.identity ?? ref.name) === agentIdentity,
          );
          unresolved.add(decisionOwnerKey(owner?.name, invocations));
        }
        continue;
      }
      groups.push(child);
    }
    // Child snapshots may have been stored in completion order.
    groups.sort((a, b) => a.callIndex - b.callIndex);
    for (const child of groups) {
      const nested = collect(child);
      if (!nested) return;
      for (const item of pendingRequests(child.state)) {
        const owner = item.local
          ? child.current
          : nested.get(item.key)?.shift();
        if (!owner) {
          unresolved.add(item.key);
          continue;
        }
        const matches = pending.get(item.key) ?? [];
        matches.push(owner);
        pending.set(item.key, matches);
      }
      for (const { agentIdentity, invocations } of child.state.context
        .approvalInvocations ?? []) {
        const recipient = child.route?.get(agentIdentity);
        if (recipient && Object.keys(invocations).length) {
          record(decisionOwnerKey(recipient.name, invocations), recipient);
        }
      }
    }
    return pending;
  }
  const pending = collect({ state, current });
  if (!pending) return;
  return { owners, pending, unresolved };
}

// Bind relative identities once, before any context or state consumer.
// Only a one-to-one mapping among same-name peers may change.
function bindApprovalOwners(
  initialAgent: Agent<any, any>,
  state: z.infer<typeof SerializedRunState>,
  identities: AgentIdentityMap,
  parentRequests?: readonly RunToolApprovalItem[],
  parent?: RunContext<any>,
) {
  // A sibling can replace the live source for the same tool key even if
  // the child sees only its own root. Check the parent's request first.
  const delegated = !!parentRequests?.length;
  if (!delegated && !identities.relativeApprovalOwners.size) return;
  if (
    !matchNestedRoute(
      initialAgent,
      state,
      identities,
      parentRequests && indexPendingOwners(parentRequests),
      parentRequests ? parent : undefined,
      delegated,
    )
  ) {
    throwCurrentResponseOwnershipError('ambiguous nested handoff');
  }
}

// A pending tool starts at its registered source. Only a recorded handoff can
// change the active agent. Test alternative sources on private identity maps.
function matchNestedRoute(
  initialAgent: Agent<any, any>,
  state: z.infer<typeof SerializedRunState>,
  identities: AgentIdentityMap,
  ownersByRequest: ReadonlyMap<string, Set<Agent<any, any>>> | undefined,
  parent: RunContext<any> | undefined,
  delegated: boolean,
  competingSources = false,
): boolean {
  const { byAgent, byIdentity, relativeApprovalOwners } = identities;
  const bound = new Set<string>();
  function bind(id: string, owner: Agent<any, any>) {
    const saved = byIdentity.get(id);
    if (saved !== owner) {
      const previous = byAgent.get(owner);
      if (
        !saved ||
        !previous ||
        saved.name !== owner.name ||
        !relativeApprovalOwners.has(id) ||
        !relativeApprovalOwners.has(previous) ||
        bound.has(id) ||
        bound.has(previous)
      ) {
        return false;
      }
      byIdentity.set(id, owner);
      byAgent.set(owner, id);
      byIdentity.set(previous, saved);
      byAgent.set(saved, previous);
    }
    bound.add(id);
    return true;
  }

  // Per-call MCP approvals are also held by the parent. A reordered tool
  // must retain the exact original binding before registration.
  if (parent) {
    for (const { agentIdentity, calls } of state.mcpApprovalAgents ?? []) {
      if (!calls.length || !relativeApprovalOwners.has(agentIdentity)) continue;
      const matches = [...byAgent.keys()].filter(
        (agent) =>
          agent.name === byIdentity.get(agentIdentity)?.name &&
          calls.every(
            ([id, binding]) =>
              parent._mcpApprovalCalls(agent)?.get(id)?.binding === binding,
          ),
      );
      if (matches.length !== 1 || !bind(agentIdentity, matches[0]))
        return false;
    }
  }
  const current = state.currentAgent.identity ?? state.currentAgent.name;
  const relative = relativeApprovalOwners.has(current);
  // A parent keeps its delegated approvals across turns. Resolve the saved
  // handoff even when the current pause is for an unrelated local tool.
  // Direct setCurrentAgent checkpoints can have no approvals or transfers.
  const decisions = [
    ...(state.context.functionApprovals ?? []),
    ...(state.context.approvalInvocations ?? []),
  ];
  const hasApprovals =
    state.currentStep?.type === 'next_step_interruption' ||
    decisions.length > 0;
  // A proven fixed identity is sufficient for a local approval. Delegated
  // work still needs independent evidence from the saved parent request.
  const needsRecipient =
    delegated ||
    (relative &&
      (ownersByRequest !== undefined ||
        (hasApprovals && identities.unresolvedApprovalIds.has(current))));

  // Match local work to the parent. Propagated requests are checked in
  // their own snapshot, where the recorded invocation determines the source.
  const requests = pendingRequests(state);
  const local = requests
    .filter((request) => request.local)
    .map((request) => request.key);
  const children = Object.keys(state.pendingAgentToolRuns);
  // A recorded fixed transfer can identify the recipient before its own
  // search results exist. Only use child registrations to break a remaining tie.
  const fixedRoute =
    relative && children.length && !competingSources
      ? recordedHandoffRoute(initialAgent, state, identities, bound)
      : undefined;
  const candidates = new Set<Agent<any, any>>();
  if (ownersByRequest && needsRecipient && (local.length || children.length)) {
    for (const [candidate, id] of byAgent) {
      if (candidate.name !== state.currentAgent.name) continue;
      if (relative ? !relativeApprovalOwners.has(id) : id !== current) continue;
      // During the route-only pass there is no parent request index yet.
      // The next saved delegation can still identify a unique recipient.
      if (
        ownersByRequest.size &&
        !local.every((key) => ownersByRequest.get(key)?.has(candidate))
      )
        continue;
      if (fixedRoute && fixedRoute.get(current) !== candidate) continue;
      const matches =
        fixedRoute ||
        (!relative && !competingSources) ||
        children.every((key) =>
          pendingChildTool(state, candidate, key, ownersByRequest, parent, {
            ...identities,
            authority: parent,
          }),
        );
      if (matches) candidates.add(candidate);
    }
    if (candidates.size === 1 && !bind(current, [...candidates][0]))
      return false;
  }

  const route =
    fixedRoute ??
    recordedHandoffRoute(
      initialAgent,
      state,
      identities,
      bound,
      ownersByRequest && needsRecipient ? candidates : undefined,
    );
  // Returning to the router changes the current agent, but a previous
  // recipient can still own a saved decision. Without a route, only keep
  // decisions whose owners were independently established by the graph.
  if (!route) {
    return (
      !needsRecipient &&
      !decisions.some(({ agentIdentity }) =>
        identities.unresolvedApprovalIds.has(agentIdentity),
      )
    );
  }
  for (const [id, agent] of route) {
    if (!bind(id, agent)) return false;
  }
  if (delegated && !candidates.has(byIdentity.get(current)!)) return false;

  // The transfer that identifies a propagated request can be inside a
  // pending router tool. Earlier recipients may have only a saved decision
  // left by the time a second request pauses that same tool.
  function needsChildRoute(id: string) {
    return (
      !bound.has(id) &&
      relativeApprovalOwners.has(id) &&
      identities.unresolvedApprovalIds.has(id)
    );
  }
  let index: ReturnType<typeof pendingRouteOwners>;
  // Pair each occurrence with its saved source before publishing either
  // the interruption or its decision. Consume non-relative peers as well.
  const propagated = new Map<string, string[]>();
  for (const { id, key, local } of requests) {
    if (local) continue;
    const ids = propagated.get(key) ?? [];
    ids.push(id);
    propagated.set(key, ids);
  }
  for (const [key, ids] of propagated) {
    if (!ids.some((id) => relativeApprovalOwners.has(id))) continue;
    index ??= pendingRouteOwners(state, byIdentity.get(current)!);
    if (!index) return false;
    const matches = index.pending.get(key);
    if (!matches || index.unresolved.has(key)) {
      if (ids.some(needsChildRoute)) return false;
      continue;
    }
    if (matches.length !== ids.length) return false;
    for (const [position, id] of ids.entries()) {
      if (!relativeApprovalOwners.has(id)) continue;
      const owner = matches[position];
      if (!bind(id, owner)) return false;
      route.set(id, owner);
    }
  }
  for (const { agentIdentity: id, invocations } of state.context
    .approvalInvocations ?? []) {
    if (!needsChildRoute(id)) continue;
    index ??= pendingRouteOwners(state, byIdentity.get(current)!);
    const key = decisionOwnerKey(byIdentity.get(id)!.name, invocations);
    if (
      !index ||
      index.unresolved.has(key) ||
      index.unresolved.has(decisionOwnerKey(undefined, invocations))
    )
      continue;
    const matches = index.owners.get(key);
    if (matches?.size === 1 && bind(id, [...matches][0])) {
      route.set(id, byIdentity.get(id)!);
    }
  }

  // The recorded route has resolved these identities. Validate and merge
  // their invocations normally even if the parent context was replaced.
  for (const id of route.keys()) {
    relativeApprovalOwners.delete(id);
    identities.unresolvedApprovalIds.delete(id);
  }
  return true;
}

// A name-only checkpoint can also prove a fixed transfer. Resolve the route
// before publishing any assignments to the caller's identity map.
function recordedHandoffRoute(
  initialAgent: Agent<any, any>,
  state: z.infer<typeof SerializedRunState>,
  {
    byAgent,
    byIdentity,
    relativeApprovalOwners,
    ambiguousCopyNames,
  }: AgentIdentityMap,
  bound: ReadonlySet<string> = new Set(),
  candidates?: ReadonlySet<Agent<any, any>>,
) {
  // Filters can remove a transfer from model history. The SDK retains its
  // output in the completion record, grouped by source rather than time.
  const outputs = [...state.generatedItems];
  for (const { invocations } of state.completedToolInvocationEvidence ?? []) {
    for (const {
      items: [, output],
    } of Object.values(invocations)) {
      if ('item' in output) outputs.push(output.item);
    }
  }
  const edges = new Map<
    string,
    Extract<(typeof outputs)[number], { type: 'handoff_output_item' }>[]
  >();
  for (const item of outputs) {
    if (item.type !== 'handoff_output_item') continue;
    const from = item.sourceAgent.identity ?? item.sourceAgent.name;
    const outgoing = edges.get(from) ?? [];
    outgoing.push(item);
    edges.set(from, outgoing);
  }

  const reachable = new Set([byAgent.get(initialAgent)!]);
  for (const from of reachable) {
    for (const { targetAgent } of edges.get(from) ?? []) {
      reachable.add(targetAgent.identity ?? targetAgent.name);
    }
  }
  const current = state.currentAgent.identity ?? state.currentAgent.name;
  if (!reachable.has(current)) return;

  // A fixed destination can identify an earlier custom recipient. Keep both
  // ends of each recorded transfer together, independent of history order.
  const choices = new Map<string, Set<Agent<any, any>>>();
  for (const id of reachable) {
    const saved = byIdentity.get(id);
    if (!saved) return;
    if (bound.has(id) || !relativeApprovalOwners.has(id)) {
      choices.set(id, new Set([saved]));
      continue;
    }
    const peers = new Set<Agent<any, any>>();
    for (const peer of relativeApprovalOwners) {
      const agent = byIdentity.get(peer)!;
      if (
        !bound.has(peer) &&
        agent.name === saved.name &&
        (id !== current || !candidates || candidates.has(agent))
      )
        peers.add(agent);
    }
    choices.set(id, peers);
  }

  // Each pass only removes alternatives. Require a unique one-to-one match
  // without replaying custom callbacks or dynamic enablement predicates.
  let changed = true;
  let conflictingTargets = false;
  const customTargets = new Set<string>();
  const fixedTargets = new Set<string>();
  while (changed) {
    changed = false;
    conflictingTargets = false;
    customTargets.clear();
    fixedTargets.clear();
    for (const [from, sources] of choices) {
      for (const item of edges.get(from) ?? []) {
        const to = item.targetAgent.identity ?? item.targetAgent.name;
        const targets = choices.get(to)!;
        const matched = new Set<Agent<any, any>>();
        for (const source of sources) {
          const fixed = new Set<Agent<any, any>>();
          let custom = false;
          let unconditional: Agent<any, any> | undefined;
          for (const entry of source.handoffs) {
            const handoff = getHandoff(entry);
            if (handoff.toolName !== item.rawItem.name) continue;
            const enabled = getStaticHandoffEnablement(handoff);
            const agent = getFixedHandoffTarget(handoff);
            if (!agent) {
              // A completed transfer to a declared destination survives
              // deactivation. Keep all possibilities for relative owners.
              if (
                enabled === false &&
                !relativeApprovalOwners.has(to) &&
                !getDeclaredHandoffTargets(handoff)?.has(byIdentity.get(to)!)
              )
                continue;
              custom = true;
              if (
                !candidates &&
                (ambiguousCopyNames.has(item.targetAgent.name) ||
                  relativeApprovalOwners.has(to))
              ) {
                customTargets.add(to);
              }
            } else if (agent.name === item.targetAgent.name) {
              // A completed transfer survives deactivation. Keep all matching
              // fixed recipients until the saved route distinguishes them.
              fixed.add(agent);
              if (enabled) {
                if (unconditional && unconditional !== agent)
                  conflictingTargets = true;
                unconditional = agent;
              }
            }
          }
          // A separate fixed visit proves the same saved destination. A
          // competing registration for this custom call does not.
          if (!custom && fixed.size === 1) fixedTargets.add(to);
          let viable = false;
          for (const target of targets) {
            if ((from === to) !== (source === target)) continue;
            if (!custom && !fixed.has(target)) continue;
            matched.add(target);
            viable = true;
          }
          if (!viable) {
            sources.delete(source);
            changed = true;
          }
        }
        for (const target of targets) {
          if (!matched.has(target)) {
            targets.delete(target);
            changed = true;
          }
        }
      }
      if (!sources.size) return;
      if (sources.size === 1) {
        const [only] = sources;
        for (const [id, peers] of choices) {
          if (id !== from && peers.delete(only)) changed = true;
        }
      }
    }
  }
  // Only conflicts on surviving routes count.
  if (conflictingTargets) return;
  for (const id of customTargets) {
    if (!fixedTargets.has(id)) return;
  }
  const route = new Map<string, Agent<any, any>>();
  for (const [id, agents] of choices) {
    if (agents.size !== 1) return;
    route.set(id, [...agents][0]);
  }
  return route;
}

// A shared approval can be recorded several levels above the model
// response that initiated the search. Do not infer use from registration.
const approvalHistory = SerializedRunState.pick({
  completedToolInvocationEvidence: true,
  currentResponseGeneratedItemOwnership: true,
  lastProcessedResponse: true,
  currentAgent: true,
  currentStep: true,
  completedToolInvocations: true,
  modelResponses: true,
  generatedItems: true,
  pendingAgentToolRuns: true,
});

// Only correlate the wire call with its stored form here. Dispatch still
// uses the recorded routing key, including the deferred tool category.
function searchHistoryCallKey(
  call: protocol.FunctionCallItem,
  current: boolean,
) {
  return stableStringify([
    current,
    {
      ...call,
      name: getToolCallQualifiedName(call),
      namespace: undefined,
    },
  ]);
}

// The runner keeps calls in response order but records at most one
// selected handoff per response. Match only occurrences whose earliest
// and latest possible positions agree, even when other requests were ignored.
function matchResponseCalls(state: z.infer<typeof approvalHistory>) {
  const boundary = state.currentResponseGeneratedItemOwnership;
  // Calls and model-supplied outputs occur in both histories. A completed
  // invocation on one side of a search boundary cannot match its replay
  // on the other side. SDK-generated outputs have no wire occurrence.
  const explicitOutputs = new Set<string>();
  let searches = 0;
  function observeSearch(
    item: protocol.ToolSearchCallItem | protocol.ToolSearchOutputItem,
    model: boolean,
  ) {
    if (getToolSearchExecution(item) === 'server') return;
    if (item.type === 'tool_search_call') {
      searches++;
    } else {
      const key = JSON.stringify([
        searches,
        item.id,
        getToolSearchProviderCallId(item),
      ]);
      if (model) explicitOutputs.add(key);
      if (explicitOutputs.has(key)) searches++;
    }
  }
  // Only the interrupted response retains the resolved routing keys.
  // Pair each wire item with one processed occurrence before comparing
  // invocations. A qualified display name alone cannot prove equivalence.
  const processed = new Map<string, PendingFunctionCall[]>();
  for (const run of state.lastProcessedResponse?.functions ?? []) {
    const id = searchHistoryCallKey(run.toolCall, !!boundary);
    const occurrences = processed.get(id) ?? [];
    occurrences.push(run);
    processed.set(id, occurrences);
  }
  for (const occurrences of processed.values()) occurrences.reverse();
  const duplicates = new Set<protocol.FunctionCallItem>();
  const wire = state.modelResponses.flatMap((response, turn) => {
    // Preflight suppresses equivalent calls within one response even
    // before completion. A later response needs its own dispatch evidence.
    const current = response === state.modelResponses.at(-1);
    const seen = new Map<
      string,
      { call: protocol.FunctionCallItem; key: string | undefined }
    >();
    return response.output.flatMap((call) => {
      if (
        call.type === 'tool_search_call' ||
        call.type === 'tool_search_output'
      )
        observeSearch(call, true);
      if (call.type !== 'function_call') return [];
      const id = searchHistoryCallKey(call, current && !!boundary);
      const run = current ? processed.get(id)?.pop() : undefined;
      const key = run
        ? getSerializedFunctionToolStateKey(run.toolCall, run.tool)
        : getFunctionToolStateKeyForCall(call);
      const first = seen.get(call.callId);
      if (first && sameFunctionInvocation(first.call, first.key, call, key)) {
        duplicates.add(call);
        return [];
      }
      seen.set(call.callId, { call, key });
      return [
        {
          turn,
          call,
          searches,
          key: id,
        },
      ];
    });
  });
  searches = 0;
  const recorded = state.generatedItems.flatMap((item, index) => {
    if (
      item.type === 'tool_search_call_item' ||
      item.type === 'tool_search_output_item'
    )
      observeSearch(item.rawItem, false);
    if (
      (item.type !== 'tool_call_item' && item.type !== 'handoff_call_item') ||
      item.rawItem.type !== 'function_call'
    )
      return [];
    const current =
      !!boundary &&
      index >= boundary.generatedItemStartIndex &&
      index < boundary.generatedItemEndIndexExclusive;
    return [
      {
        agent: item.agent.identity ?? item.agent.name,
        call: item.rawItem,
        handoff: item.type === 'handoff_call_item',
        searches,
        key: searchHistoryCallKey(item.rawItem, current),
      },
    ];
  });
  function align(direction: 1 | -1) {
    const positions: number[] = [];
    let cursor = direction === 1 ? 0 : wire.length - 1;
    let handoffTurn: number | undefined;
    for (
      let i = direction === 1 ? 0 : recorded.length - 1;
      i >= 0 && i < recorded.length;
      i += direction
    ) {
      const item = recorded[i];
      while (
        wire[cursor] &&
        (wire[cursor].searches !== item.searches ||
          wire[cursor].key !== item.key ||
          (item.handoff && wire[cursor].turn === handoffTurn))
      )
        cursor += direction;
      if (!wire[cursor]) return;
      if (item.handoff) handoffTurn = wire[cursor].turn;
      positions[i] = cursor;
      cursor += direction;
    }
    return positions;
  }
  type Recorded = (typeof recorded)[number];
  const matches = new Map<protocol.FunctionCallItem, Recorded>();
  const dispatches = new Map<protocol.FunctionCallItem, Recorded>();
  const first = align(1);
  const last = align(-1);
  if (first && last) {
    // A repeated completed invocation can have several equivalent wire
    // positions. Only the exact alignment can establish a response issuer.
    // Within one agent and search interval the first invocation runs and
    // identical later ones are suppressed. Never infer that across a handoff.
    let previousHandoff = -1;
    let nextHandoff = 0;
    recorded.forEach((item, index) => {
      const start = first[index];
      const end = last[index];
      if (start === end) matches.set(wire[start].call, item);
      if (item.handoff) {
        previousHandoff = end;
        nextHandoff = index + 1;
        return;
      }
      while (nextHandoff < recorded.length && !recorded[nextHandoff].handoff)
        nextHandoff++;
      if (
        start > previousHandoff &&
        (nextHandoff === recorded.length || end < first[nextHandoff])
      ) {
        dispatches.set(wire[start].call, item);
      }
    });
  }
  return { matches, dispatches, duplicates };
}

// A response containing only suppressed replays has no generated call to
// identify its agent. Walk completed transfers backwards from the current
// agent only when every transfer is tied to an exact response occurrence.
function responseOwners(
  state: z.infer<typeof approvalHistory>,
  matches: ReturnType<typeof matchResponseCalls>['matches'],
) {
  if (!state.completedToolInvocationEvidence) return;
  const transfers = new Map<
    protocol.FunctionCallItem,
    { source: string; target: string }
  >();
  for (const entry of state.completedToolInvocationEvidence) {
    for (const {
      items: [input, output],
    } of Object.values(entry.invocations)) {
      const result =
        'item' in output
          ? output.item
          : state.generatedItems[output.generatedItemIndex];
      if (result?.type !== 'handoff_output_item') continue;
      if (!('generatedItemIndex' in input)) return;
      const call = state.generatedItems[input.generatedItemIndex];
      if (call?.type !== 'handoff_call_item') return;
      transfers.set(call.rawItem, {
        source: result.sourceAgent.identity ?? result.sourceAgent.name,
        target: result.targetAgent.identity ?? result.targetAgent.name,
      });
    }
  }
  if (!transfers.size) return;
  const owners = new Map<(typeof state.modelResponses)[number], string>();
  let agent = state.currentAgent.identity ?? state.currentAgent.name;
  for (const response of [...state.modelResponses].reverse()) {
    for (const call of response.output) {
      if (call.type !== 'function_call') continue;
      const selected = matches.get(call);
      if (!selected?.handoff) continue;
      const transfer = transfers.get(selected.call);
      // A selected handoff waits for local approvals. It has not changed
      // the issuer of this response or any earlier response.
      if (
        !transfer &&
        state.currentResponseGeneratedItemOwnership &&
        state.currentStep?.type === 'next_step_interruption' &&
        response === state.modelResponses.at(-1) &&
        selected.agent === agent &&
        state.lastProcessedResponse?.handoffs.some(
          ({ toolCall }) =>
            stableStringify(toolCall) === stableStringify(selected.call),
        )
      )
        continue;
      if (
        !transfer ||
        transfer.target !== agent ||
        transfer.source !== selected.agent
      )
        return;
      transfers.delete(selected.call);
      agent = transfer.source;
    }
    owners.set(response, agent);
  }
  if (!transfers.size) return owners;
}

function serializedClientSearchHistory(state: z.infer<typeof approvalHistory>) {
  const history = createClientSearchHistory<
    string,
    { rawItem: protocol.ToolSearchOutputItem }
  >();
  for (const item of state.generatedItems) {
    if (
      (item.type !== 'tool_search_output_item' &&
        item.type !== 'tool_search_call_item') ||
      getToolSearchExecution(item.rawItem) === 'server'
    )
      continue;
    const agent = item.agent.identity ?? item.agent.name;
    if (item.type === 'tool_search_call_item') {
      if (!getToolSearchMatchKey(item.rawItem)) return;
      history.addCall(agent, item.rawItem);
    } else if (!history.addOutput(agent, item)) return;
  }
  return history;
}

function mayHaveSearchedOwner(
  state: z.infer<typeof approvalHistory>,
  pendingCallId?: string,
): boolean {
  // Empty and unused results cannot have supplied an approval owner.
  // Missing or conflicting history still requires independent proof.
  const history = serializedClientSearchHistory(state);
  if (!history) return true;
  // Generated items include both SDK-generated and model-supplied results.
  // A search can only provide a binding once its output actually appears.
  const effective = new Map<
    { rawItem: protocol.ToolSearchOutputItem },
    Set<string>
  >();
  for (const { output } of history.occurrences) {
    if (!output) return true;
    effective.set(output, getSerializedRuntimeToolKeys(output.rawItem));
  }
  // Model responses also contain ignored handoff requests. Check coverage
  // only for possible search recipients, independently of unrelated calls.
  const discoverers = new Map<string, Set<string>>();
  let nextSearch = 0;
  const aligned = effective.size ? matchResponseCalls(state) : undefined;
  const owners = aligned && responseOwners(state, aligned.matches);
  const completed = new Map(
    state.completedToolInvocations?.map((entry) => [
      entry.agentIdentity,
      entry.invocations,
    ]),
  );
  const dispatched = new Map<string, Map<string, string>>();
  const latestCalls = new Set<protocol.FunctionCallItem>();
  const currentAgent = state.currentAgent.identity ?? state.currentAgent.name;
  for (const response of state.modelResponses) {
    const latest = response === state.modelResponses.at(-1);
    const sources = new Set<string>();
    const owner = owners?.get(response);
    if (owner !== undefined) sources.add(owner);
    if (aligned) {
      for (const item of response.output) {
        if (item.type !== 'function_call') continue;
        const recorded = aligned.matches.get(item);
        if (!recorded) continue;
        sources.add(recorded.agent);
        if (latest && recorded.agent === currentAgent)
          latestCalls.add(recorded.call);
      }
    }
    // The SDK records the current interrupted response separately. For
    // historical responses require an unambiguous recorded issuer.
    const issuer =
      latest &&
      state.currentResponseGeneratedItemOwnership &&
      state.currentStep?.type === 'next_step_interruption'
        ? currentAgent
        : sources.size === 1
          ? sources.values().next().value
          : undefined;
    for (const item of response.output) {
      if (
        item.type === 'tool_search_call' &&
        getToolSearchExecution(item) !== 'server'
      ) {
        const occurrence = history.occurrences[nextSearch++];
        if (
          !occurrence?.output ||
          getToolSearchMatchKey(occurrence.pendingCall.toolSearchCall) !==
            getToolSearchMatchKey(item)
        )
          return true;
        for (const key of effective.get(occurrence.output) ?? []) {
          const name = getFunctionToolLegacyStateKeyFromStateKey(key);
          if (!name) continue;
          const agents = discoverers.get(name) ?? new Set<string>();
          agents.add(occurrence.pendingCall.agent);
          discoverers.set(name, agents);
        }
      } else if (
        item.type === 'function_call' &&
        (pendingCallId === undefined || pendingCallId === item.callId)
      ) {
        if (aligned?.duplicates.has(item)) continue;
        const recorded = aligned?.dispatches.get(item);
        if (recorded) {
          const fingerprint = completed.get(recorded.agent)?.[item.callId];
          const key =
            fingerprint && getToolInvocationNameFromFingerprint(fingerprint);
          if (
            key &&
            getToolInvocationFingerprint(key, recorded.call) === fingerprint
          ) {
            const ids =
              dispatched.get(recorded.agent) ?? new Map<string, string>();
            ids.set(item.callId, key);
            dispatched.set(recorded.agent, ids);
            continue;
          }
        }
        if (aligned?.matches.has(item)) continue;
        const agents = discoverers.get(getToolCallDisplayName(item) ?? '');
        if (!agents) continue;
        // A completed replay is retained only in model responses. Exclude
        // it only when every possible supplier has the same earlier dispatch.
        for (const agent of agents) {
          if (issuer !== undefined && issuer !== agent) continue;
          const key = dispatched.get(agent)?.get(item.callId);
          if (
            !key ||
            (getFunctionToolStateKeyForCall(item) !== key &&
              (getToolCallNamespace(item) ||
                getFunctionToolLegacyStateKeyFromStateKey(key) !==
                  item.name)) ||
            completed.get(agent)?.[item.callId] !==
              getToolInvocationFingerprint(key, item)
          )
            return true;
        }
      }
    }
  }
  if (nextSearch !== history.occurrences.length) return true;
  if (discoverers.size) {
    const { record, routedOwnersByAgent } = createSearchRoutingHistory<
      string,
      { rawItem: protocol.ToolSearchOutputItem }
    >();

    for (const item of state.generatedItems) {
      if (item.type === 'tool_search_output_item') {
        const keys = effective.get(item);
        if (keys) record(item.agent.identity ?? item.agent.name, item, keys);
        continue;
      }
      if (
        item.type !== 'tool_call_item' ||
        item.rawItem.type !== 'function_call'
      )
        continue;
      const call = item.rawItem;
      const latest = latestCalls.has(call);
      const agent = item.agent.identity ?? item.agent.name;
      // Call IDs are local to the agent that produced the pending response.
      if (
        pendingCallId !== undefined &&
        (agent !== currentAgent || call.callId !== pendingCallId)
      )
        continue;
      const routes = routedOwnersByAgent.get(agent);
      if (!routes?.size) continue;
      const key =
        item.functionToolStateKey ?? getFunctionToolStateKeyForCall(call);
      if (!key) return true;
      const completion = completed.get(agent)?.[call.callId];
      if (!routes.has(key)) {
        // Older calls can omit the deferred fallback key. Require an
        // independent record of bare dispatch before ruling out a fallback.
        const deferred =
          !item.functionToolStateKey &&
          !getToolCallNamespace(call) &&
          getFunctionToolLookupKey(call.name, call.name);
        if (!deferred || !routes.has(deferred)) continue;
        if (
          completion &&
          getToolInvocationNameFromFingerprint(completion) === key
        )
          continue;
        if (
          latest &&
          serializedValuesEqual(item.agent, state.currentAgent) &&
          state.lastProcessedResponse?.functions.some(
            ({ toolCall, tool }) =>
              serializedValuesEqual(toolCall, call) &&
              getSerializedFunctionToolStateKey(toolCall, tool) === key,
          )
        )
          continue;
      }
      // Only an unstarted local approval can be excluded from shared grants.
      if (
        pendingCallId === undefined &&
        latest &&
        !completion &&
        pendingRequests(state).some(
          ({ local, id, request }) =>
            local &&
            id === agent &&
            serializedValuesEqual(request.rawItem, call),
        )
      )
        continue;
      return true;
    }
  }
  // Only the overall check inspects decisions from pending descendants.
  if (pendingCallId !== undefined) return false;
  return Object.values(state.pendingAgentToolRuns).some((serialized) => {
    const child = approvalHistory.safeParse(readChildSnapshot(serialized)).data;
    return child && mayHaveSearchedOwner(child);
  });
}

// Child approval previews need the same isolated context as resume, without
// rebuilding traces, replaying tool searches or publishing approval state.
function restoreRunContext<TContext>(
  initialAgent: Agent<any, any>,
  stateJson: z.infer<typeof SerializedRunState>,
  options: RunStateContextOverrideOptions<TContext>,
) {
  const schemaVersion = stateJson.$schemaVersion as SupportedSchemaVersion;
  const serializedApprovals = stateJson.context.approvals;
  if (
    schemaVersionSupportsV118State(schemaVersion) &&
    (stateJson.context.approvalInvocations === undefined ||
      stateJson.completedToolInvocations === undefined ||
      stateJson.completedToolInvocationEvidence === undefined ||
      stateJson.ambiguousToolInvocationCallIds === undefined)
  ) {
    throw new UserError(
      `RunState schema ${schemaVersion} requires explicit approval, completed, completion-evidence, and ambiguous invocation records.`,
    );
  }
  if (schemaVersionSupportsV118State(schemaVersion)) {
    validateCurrentApprovalInvocationRecords(stateJson.context);
  }
  const identities = schemaVersionSupportsAgentIdentity(schemaVersion)
    ? buildAgentIdentityMap(initialAgent)
    : undefined;
  const functions = stateJson.context.functionApprovals ?? [];
  const invocations = stateJson.context.approvalInvocations ?? [];
  // Prove both pending and retained owners at the importing boundary.
  // An unresolved parent request cannot become evidence inside a wrapper.
  if (identities) {
    const checkApprovals = !(options.parentRequests && options.contextOverride);
    const uncertain = markUnstableApprovalIds(identities, checkApprovals);
    if (
      checkApprovals &&
      identities.relativeApprovalOwners.size &&
      mayHaveSearchedOwner(stateJson)
    ) {
      for (const id of identities.relativeApprovalOwners)
        identities.unresolvedApprovalIds.add(id);
    }
    bindApprovalOwners(
      initialAgent,
      stateJson,
      identities,
      options.parentRequests,
      options.contextStrategy !== 'replace'
        ? options.contextOverride
        : undefined,
    );
    // A direct setCurrentAgent checkpoint or tool history may have no pending
    // approval. Only a proven saved route can clear an uncertain ordinal.
    for (const id of uncertain) {
      if (!identities.unresolvedApprovalIds.has(id)) uncertain.delete(id);
    }
    if (uncertain.size) {
      const checkOwner = (ref: SerializedAgentReference) => {
        if (uncertain.has(ref.identity ?? ref.name))
          throwCurrentResponseOwnershipError('ambiguous nested handoff');
      };
      checkOwner(stateJson.currentAgent);
      // Cancellation can leave a filtered transfer only in the next step.
      if (stateJson.currentStep?.type === 'next_step_handoff')
        checkOwner(stateJson.currentStep.newAgent);
      // An interrupted turn records a registration, not a completed transfer.
      // Its name and current enablement cannot prove the saved recipient.
      if (stateJson.currentStep?.type === 'next_step_interruption') {
        for (const { targetAgent } of stateJson.lastProcessedResponse
          ?.handoffs ?? []) {
          if (targetAgent) checkOwner(targetAgent);
        }
      }
      for (const name of Object.keys(stateJson.toolUseTracker))
        checkOwner({ name });
      for (const items of [
        stateJson.generatedItems,
        stateJson.pendingSessionWrite?.handoffInput?.generatedItems,
      ]) {
        for (const item of items ?? []) {
          if (item.type === 'handoff_output_item') {
            checkOwner(item.sourceAgent);
            checkOwner(item.targetAgent);
          } else checkOwner(item.agent);
        }
      }
    }
  }
  if (identities?.unresolvedApprovalIds.size) {
    // Both function defaults and exact per-call decisions carry an owner.
    // Do not bind either record to an agent identified only by its ordinal.
    for (const { agentIdentity } of [...functions, ...invocations]) {
      if (identities.unresolvedApprovalIds.has(agentIdentity)) {
        throwCurrentResponseOwnershipError('ambiguous nested approval');
      }
    }
  }
  const agentMap = identities?.byIdentity ?? buildAgentMap(initialAgent);
  const currentCatalog = skillCheckpoint({}, agentMap);
  if (
    (schemaVersion !== CURRENT_SCHEMA_VERSION && stateJson.skillCatalog) ||
    stateJson.skillCatalog?.digest !== currentCatalog?.digest
  ) {
    throw new UserError(
      'Restore the original pinned skill catalog and runtime.',
    );
  }
  const hasReviewedArguments = invocations.some(
    (entry) => entry.approvedMcpArguments !== undefined,
  );
  if (
    stateJson.sessionApprovalContinuation &&
    stateJson.currentStep?.type !== 'next_step_run_again'
  ) {
    throw new UserError(
      'RunState Session approval continuation requires a pending model turn.',
    );
  }
  if (stateJson.sessionReasoningItemIds) {
    const ids = reasoningItemIds(stateJson.originalInput);
    if (!stateJson.sessionReasoningItemIds.every((id) => ids.has(id))) {
      throw new UserError('Invalid Session reasoning item IDs in RunState.');
    }
  }
  const requiresNewReader =
    stateJson.sessionReasoningItemIds ||
    stateJson.sessionFilterReceipts !== undefined ||
    stateJson.skillCatalog ||
    stateJson.sessionApprovalContinuation ||
    stateJson.pendingSessionWrite?.unpublishedApprovals ||
    Object.values(stateJson.pendingAgentToolRuns).some(
      (child) =>
        readChildSnapshot(child)?.$schemaVersion === CURRENT_SCHEMA_VERSION,
    );
  if (schemaVersion === CURRENT_SCHEMA_VERSION) {
    if (!requiresNewReader && !requiresProviderReader(stateJson))
      throw new UserError(
        'RunState schema 1.29 requires provider records, turn decisions, a skill catalog, Session reasoning IDs, resumed Session approvals or filter receipts in this run or a child.',
      );
  } else if (requiresNewReader) {
    throw new UserError(
      'Session reasoning IDs, resumed Session approvals or filter receipts require RunState schema 1.29.',
    );
  } else if (schemaVersion === '1.28') {
    if (
      !hasReviewedArguments &&
      !Object.values(stateJson.pendingAgentToolRuns).some(
        (child) => readChildSnapshot(child)?.$schemaVersion === '1.28',
      )
    ) {
      throw new UserError(
        'RunState schema 1.28 requires approved MCP arguments or a child with that requirement.',
      );
    }
  } else if (hasReviewedArguments) {
    throw new UserError('Approved MCP arguments require RunState schema 1.28.');
  } else if (
    (schemaVersion === '1.27') !==
    (stateJson.mcpApprovalAgents !== undefined ||
      stateJson.requiresHandoffInputGuardrails === true)
  ) {
    throw new UserError(
      'RunState schema 1.27 requires local MCP approval bindings or a handoff guardrail requirement.',
    );
  }
  for (const { agentIdentity } of stateJson.mcpApprovalAgents ?? []) {
    const agent = agentMap.get(agentIdentity);
    if (
      !agent ||
      !(
        getMcpToolApprovalPolicy(agent) ||
        agent.tools.some(
          (tool) =>
            tool.type === 'function' && isMcpToolApprovalRequiredPerCall(tool),
        )
      )
    ) {
      throw new UserError(
        'Restore the original agent with its local MCP approval policy before resuming this run.',
      );
    }
  }
  const generatedItems = stateJson.generatedItems.map((item) =>
    deserializeItem(item, agentMap),
  );
  const contextOverride = options.contextOverride;
  const contextStrategy = options.contextStrategy ?? 'merge';
  let deferredLegacyApprovalContext: RunContext<TContext> | undefined;

  //
  // Rebuild the context
  //
  const context = contextOverride
    ? contextOverride._cloneForRunStateDeserialization()
    : new RunContext<TContext>(stateJson.context.context as TContext);
  const savedMcpCalls = new Map<Agent<any, any>, Map<string, string>>();
  for (const { agentIdentity, calls } of stateJson.mcpApprovalAgents ?? []) {
    const agent = agentMap.get(agentIdentity)!;
    const bindings = new Map(calls);
    if (savedMcpCalls.has(agent) || bindings.size !== calls.length) {
      throw new UserError('RunState contains duplicate MCP approval bindings.');
    }
    savedMcpCalls.set(agent, bindings);
    for (const [callId, binding] of calls)
      context._registerFunctionCall(agent, callId, true, binding);
  }
  // A nested checkpoint can contain a second copy of shared decisions.
  // Select the authoritative owners before comparing any live fingerprints.
  const relative =
    options.parentRequests &&
    contextOverride &&
    contextStrategy === 'merge' &&
    schemaVersionSupportsV118State(schemaVersion)
      ? identities?.relativeApprovalOwners
      : undefined;
  const includeOwner = ({ agentIdentity }: { agentIdentity: string }) =>
    !relative?.has(agentIdentity);
  if (contextOverride) {
    // Check the reverse direction too. An ordinary saved decision must never
    // authorize a pending MCP call in the caller's live context.
    for (const { agentIdentity, approvals } of functions.filter(includeOwner)) {
      const agent = agentMap.get(agentIdentity);
      if (!agent || !contextOverride._mcpApprovalCalls(agent)) continue;
      for (const record of Object.values(approvals)) {
        for (const callId of getPerCallApprovalIds(record)) {
          if (!savedMcpCalls.get(agent)?.has(callId))
            context._registerFunctionCall(agent, callId, false);
        }
      }
    }
  }
  context._validateFunctionApprovalOwners(functions, agentMap);
  if (schemaVersionSupportsV118State(schemaVersion)) {
    context._validateApprovalInvocations(invocations, agentMap, relative);
  }
  if (contextOverride) {
    if (contextStrategy === 'merge') {
      if (schemaVersionSupportsV116State(schemaVersion)) {
        // A parent may have revoked a grant since this child was saved.
        // Apply its current defaults before resolving any enabled tools.
        const nested = options.parentRequests !== undefined;
        context._mergeApprovals(serializedApprovals, nested);
        if (schemaVersionSupportsV118State(schemaVersion)) {
          context._mergeHostedMcpApprovals(
            stateJson.context.hostedMcpApprovals ?? {},
            nested,
          );
        }
        // Relative IDs can change as models run. Verify that the live
        // context already holds the decisions before ignoring those copies.
        if (relative?.size && identities) {
          for (const saved of functions) {
            if (includeOwner(saved)) continue;
            const calls = invocations.find(
              (entry) => entry.agentIdentity === saved.agentIdentity,
            );
            const name = agentMap.get(saved.agentIdentity)?.name;
            if (
              !calls ||
              ![...identities.byAgent.keys()].some(
                (agent) =>
                  agent.name === name &&
                  Object.entries(calls.invocations).every(([id, fingerprint]) =>
                    contextOverride._hasApprovalInvocation(
                      agent,
                      id,
                      fingerprint,
                    ),
                  ),
              )
            )
              throwCurrentResponseOwnershipError('ambiguous nested approval');
          }
        }
        context._mergeFunctionApprovals(
          functions.filter(includeOwner),
          agentMap,
        );
        context._mergeLegacyFunctionApprovals(
          stateJson.context.legacyFunctionApprovals ?? {},
          nested,
        );
        if (schemaVersionSupportsV118State(schemaVersion)) {
          context._mergeApprovalInvocations(
            invocations.filter(includeOwner),
            agentMap,
          );
        }
      } else {
        deferredLegacyApprovalContext = new RunContext<TContext>(
          stateJson.context.context as TContext,
        );
        deferredLegacyApprovalContext._rebuildApprovals(serializedApprovals);
        deferredLegacyApprovalContext._rebuildLegacyFunctionApprovals(
          serializedApprovals,
        );
      }
    }
  } else {
    context._rebuildApprovals(serializedApprovals);
    context._rebuildHostedMcpApprovals(
      schemaVersionSupportsV118State(schemaVersion)
        ? (stateJson.context.hostedMcpApprovals ?? {})
        : {},
    );
    context._rebuildFunctionApprovals(
      stateJson.context.functionApprovals ?? [],
      agentMap,
    );
    context._rebuildLegacyFunctionApprovals(
      schemaVersionSupportsV116State(schemaVersion)
        ? (stateJson.context.legacyFunctionApprovals ?? {})
        : serializedApprovals,
    );
    context._rebuildApprovalInvocations(
      schemaVersionSupportsV118State(schemaVersion)
        ? (stateJson.context.approvalInvocations ?? [])
        : [],
      agentMap,
    );
  }
  const shouldRestoreSerializedContext =
    !contextOverride || contextStrategy === 'merge';
  if (
    shouldRestoreSerializedContext &&
    typeof stateJson.context.toolInput !== 'undefined' &&
    typeof context.toolInput === 'undefined'
  ) {
    context.toolInput = stateJson.context.toolInput;
  }

  // Restore the aggregated run usage. toJSON serializes context.usage, but a
  // freshly constructed RunContext starts with an empty Usage, so without this
  // a resumed run reports zero token usage.
  //
  // Only restore on the no-override path. A caller-supplied RunContext is
  // authoritative and owns its usage accounting: its counters do not reveal
  // whether its Usage is newly owned or shared with another run (for example a
  // nested agent-tool resume passes a context whose usage aggregate is shared
  // with the outer run), so it is left untouched.
  if (!contextOverride) {
    context.usage = new Usage(stateJson.context.usage);
  }

  return {
    schemaVersion,
    agentMap,
    identities,
    context,
    savedMcpCalls,
    generatedItems,
    shouldRestoreSerializedContext,
    deferredLegacyApprovalContext,
  };
}

async function buildRunStateFromJson<TContext, TAgent extends Agent<any, any>>(
  initialAgent: TAgent,
  stateJson: z.infer<typeof SerializedRunState>,
  options: RunStateContextOverrideOptions<TContext> = {},
): Promise<RunState<TContext, TAgent>> {
  const { contextOverride, contextStrategy = 'merge' } = options;
  const {
    schemaVersion,
    agentMap,
    identities,
    context,
    savedMcpCalls,
    generatedItems,
    shouldRestoreSerializedContext,
    deferredLegacyApprovalContext,
  } = restoreRunContext(initialAgent, stateJson, options);
  const { ambiguousCopyNames, relativeApprovalOwners } = identities ?? {};
  //
  // Find the current agent from the initial agent
  //
  const currentAgent = resolveSerializedAgent(stateJson.currentAgent, agentMap);

  const state = new RunState<TContext, TAgent>(
    context,
    '',
    initialAgent,
    stateJson.maxTurns,
  );
  if (stateJson.skillCatalog)
    restoreSkills(state, agentMap, stateJson.skillCatalog);
  state._currentAgent = currentAgent as TAgent;
  state._currentTurn = stateJson.currentTurn;
  state._currentTurnInProgress = stateJson.currentTurnInProgress ?? false;
  state._requiresHandoffInputGuardrails =
    stateJson.requiresHandoffInputGuardrails === true;
  state._initialInputGuardrailsCompleted =
    stateJson.initialInputGuardrailsCompleted ?? false;
  state._conversationId = stateJson.conversationId ?? undefined;
  state._previousResponseId = stateJson.previousResponseId ?? undefined;
  state._reasoningItemIdPolicy = stateJson.reasoningItemIdPolicy ?? undefined;

  // rebuild tool use tracker
  state._toolUseTracker = new AgentToolUseTracker();
  for (const [agentName, toolNames] of Object.entries(
    stateJson.toolUseTracker,
  )) {
    const agent = agentMap.get(agentName);
    if (!agent) {
      throw new UserError(`Agent ${agentName} not found`);
    }
    state._toolUseTracker.addToolUse(agent as TAgent, toolNames, {
      allowEmpty: true,
    });
  }

  state._pendingAgentToolRuns = new Map(
    Object.entries(stateJson.pendingAgentToolRuns ?? {}),
  );
  state._pendingAgentToolRunAliases = new Map();
  state._completedToolInvocations = schemaVersionSupportsV118State(
    schemaVersion,
  )
    ? deserializeAgentInvocationRecords(
        stateJson.completedToolInvocations ?? [],
        agentMap,
      )
    : new Map();
  state._completedToolInvocationEvidence = schemaVersionSupportsV118State(
    schemaVersion,
  )
    ? deserializeAgentInvocationEvidence(
        stateJson.completedToolInvocationEvidence ?? [],
        agentMap,
        generatedItems,
      )
    : new Map();
  state._observedToolInvocations = new Map();
  state._ambiguousToolInvocationCallIds = schemaVersionSupportsV118State(
    schemaVersion,
  )
    ? deserializeAgentCallIdSets(
        stateJson.ambiguousToolInvocationCallIds ?? [],
        agentMap,
      )
    : new Map();
  if (schemaVersionSupportsV118State(schemaVersion)) {
    validateCurrentCompletedToolInvocations(
      state,
      generatedItems,
      schemaVersion,
    );
  }

  // rebuild current agent span
  if (stateJson.currentAgentSpan) {
    if (!stateJson.trace) {
      logger.warn('Trace is not set, skipping tracing setup');
    }

    const trace = getGlobalTraceProvider().createTrace({
      traceId: stateJson.trace?.id,
      name: stateJson.trace?.workflow_name,
      groupId: stateJson.trace?.group_id ?? undefined,
      metadata: stateJson.trace?.metadata,
      tracingApiKey: stateJson.trace?.tracing_api_key ?? undefined,
    });

    state._currentAgentSpan = deserializeSpan(
      trace,
      stateJson.currentAgentSpan,
    );
    state._trace = trace;
  }
  state._noActiveAgentRun = stateJson.noActiveAgentRun;

  state._inputGuardrailResults =
    stateJson.inputGuardrailResults as InputGuardrailResult[];
  state._outputGuardrailResults = stateJson.outputGuardrailResults.map((r) => ({
    ...r,
    agent: resolveSerializedAgent(r.agent, agentMap),
  })) as OutputGuardrailResult<any, any>[];
  state._toolInputGuardrailResults =
    stateJson.toolInputGuardrailResults as ToolInputGuardrailResult[];
  state._toolOutputGuardrailResults =
    stateJson.toolOutputGuardrailResults as ToolOutputGuardrailResult[];

  state._currentStep = stateJson.currentStep;
  state._sessionApprovalContinuation =
    state._currentStep?.type === 'next_step_run_again' &&
    !state.checkpointReason &&
    (stateJson.sessionApprovalContinuation === true ||
      stateJson.pendingSessionWrite !== undefined ||
      stateJson.currentTurnSessionWriteCompactedItemCount !== undefined);

  if (stateJson.sessionFilterReceipts)
    state._sessionInputReceipt = new Set(stateJson.sessionFilterReceipts);
  if (stateJson.sessionReasoningItemIds)
    state._sessionReasoningItemIds = new Set(stateJson.sessionReasoningItemIds);
  state._originalInput = stateJson.originalInput;
  state._pendingInput = structuredClone(stateJson.pendingInput ?? []);
  state._modelResponses = stateJson.modelResponses.map(
    deserializeModelResponse,
  );
  state._lastTurnResponse = stateJson.lastModelResponse
    ? deserializeModelResponse(stateJson.lastModelResponse)
    : undefined;

  state._generatedItems = generatedItems;
  state._currentTurnPersistedItemCount =
    stateJson.currentTurnPersistedItemCount ?? 0;
  state._currentTurnSessionWriteCompactedItemCount =
    schemaVersionSupportsV120State(schemaVersion)
      ? stateJson.currentTurnSessionWriteCompactedItemCount
      : undefined;
  const supportsOutputGuardrailSessionPersistence =
    schemaVersionSupportsV117State(schemaVersion);
  const deferredSessionItemIndexes = supportsOutputGuardrailSessionPersistence
    ? (stateJson.currentTurnDeferredSessionItemIndexes ?? [])
    : [];
  state._currentTurnDeferredSessionItemIndexes = new Set(
    deferredSessionItemIndexes,
  );
  state._currentTurnBlockedSessionStartIndex = undefined;
  const restoredPendingSessionBinding =
    stateJson.currentTurnExecutedWithSessionBinding === true &&
    stateJson.pendingSessionWrite !== undefined
      ? stateJson.pendingSessionWrite.sessionId
      : undefined;
  state._currentTurnSessionHistoryTransactionSessionId =
    restoredPendingSessionBinding;
  state._currentTurnSessionReasoningItemIdPolicy = restoredPendingSessionBinding
    ? stateJson.pendingSessionWrite?.reasoningItemIdPolicy
    : undefined;
  state._currentTurnSessionHistoryTransactionInputItems =
    schemaVersionSupportsV117State(schemaVersion)
      ? stateJson.currentTurnSessionInputItems
      : undefined;
  state._currentTurnSessionHistoryTransactionCanReplaceAcceptedOutput =
    undefined;
  state._sessionHistoryTransactionId = randomUUID();
  state._pendingSessionHistoryTransaction = undefined;
  state._pendingSessionWrite = stateJson.pendingSessionWrite
    ? structuredClone(stateJson.pendingSessionWrite)
    : undefined;
  // Filtered handoff input is decoded separately on Session retry. Carry the
  // proven route into that snapshot using the live graph's ordinary keys.
  const handoffInput = state._pendingSessionWrite?.handoffInput;
  if (handoffInput && identities) {
    const keys = buildAgentIdentityMap(initialAgent).byAgent;
    const rebind = (ref: SerializedAgentReference) =>
      serializeAgentReference(resolveSerializedAgent(ref, agentMap), keys);
    for (const item of handoffInput.generatedItems) {
      if (item.type === 'handoff_output_item') {
        item.sourceAgent = rebind(item.sourceAgent);
        item.targetAgent = rebind(item.targetAgent);
      } else item.agent = rebind(item.agent);
    }
  }
  state._resumedSessionWriteInProgress = false;
  state._pendingLegacyCompactionSessionItems =
    stateJson.pendingLegacyCompactionSessionItems;
  if (
    state._pendingSessionWrite?.phase === 'compaction_pending' &&
    state._currentStep?.type === 'next_step_final_output' &&
    typeof state._currentAgent.toolUseBehavior === 'function'
  ) {
    throw new UserError(
      'RunState pending Session compaction terminal output is invalid.',
    );
  }
  if (state._pendingSessionWrite) {
    assertPendingSessionWriteOwnership(state, state._pendingSessionWrite, {
      allowUnhydratedTerminalToolStep: true,
      routing: stateJson.lastProcessedResponse,
    });
  }
  state._sandbox = stateJson.sandbox
    ? sanitizeSerializedSandboxState(
        stateJson.sandbox as SerializedSandboxState,
      )
    : undefined;
  // A completed transfer advances the run to the destination, but the saved
  // plan still belongs to the source. Pending approvals keep their own step.
  const saved = stateJson.lastProcessedResponse;
  const runAgain = state._currentStep?.type === 'next_step_run_again';
  const transfer =
    runAgain && saved?.handoffs.length
      ? saved.newItems.find((item) => item.type === 'handoff_call_item')
      : undefined;
  // A callback can transfer back to the same agent. Use the committed
  // output, which also survives handoff filters, to distinguish a successful
  // transfer from an error returned to the model.
  const output =
    transfer &&
    state._completedToolInvocationEvidence
      .get(resolveSerializedAgent(transfer.agent, agentMap))
      ?.get(transfer.rawItem.callId)?.items[1];
  const completedTransfer =
    output instanceof RunHandoffOutputItem &&
    output.targetAgent === currentAgent;
  // Approval resume clears the source plan before a local Session append.
  // The pending range keeps the original transfer even when a filter hides it.
  const pending = state._pendingSessionWrite;
  const transferInPendingWrite =
    runAgain &&
    !saved &&
    pending &&
    generatedItems
      .slice(pending.alreadyPersistedCount, pending.persistedItemCount)
      .some(
        (item) =>
          item instanceof RunHandoffOutputItem &&
          item.targetAgent === currentAgent,
      );
  if (
    (completedTransfer || transferInPendingWrite) &&
    identities?.unresolvedApprovalIds.has(
      stateJson.currentAgent.identity ?? stateJson.currentAgent.name,
    )
  ) {
    throwCurrentResponseOwnershipError('ambiguous handoff destination');
  }
  const pendingResponse = completedTransfer ? undefined : saved;
  const capabilitySnapshotsByAgent = await rehydrateToolSearchRuntimeTools(
    state,
    {
      agentMap,
      schemaVersion,
      serializedProcessedResponse: pendingResponse,
      prepareCurrentAgentForLegacyApprovals:
        !schemaVersionSupportsV116State(schemaVersion) &&
        shouldRestoreSerializedContext &&
        Object.keys(stateJson.context.approvals).length > 0,
    },
  );
  if (pendingResponse) {
    const snapshot = capabilitySnapshotsByAgent.get(currentAgent)!;
    state._lastProcessedResponse = await deserializeProcessedResponse(
      agentMap,
      state,
      pendingResponse,
      {
        executionTools: snapshot.availableTools,
        executionHandoffs: snapshot.handoffs,
        executionFunctionToolsByCallId: snapshot.functionToolsByCallId,
      },
    );
  } else if (
    completedTransfer &&
    transfer &&
    saved &&
    saved.handoffs.length > 1 &&
    getServerConversationOwner(state._conversationId, state._previousResponseId)
  ) {
    // Managed history still owes a result for each ignored call. These
    // records supply call IDs only. An ignored target has no executed route
    // to prove its ordinal among same-name agents on another worker.
    const handoffs = saved.handoffs.map(({ toolCall, handoff }) => ({
      toolCall,
      handoff,
    }));
    const executionHandoffs = output.sourceAgent.handoffs
      .map((entry) => getHandoff(entry))
      .filter((entry) =>
        handoffs.some(
          ({ handoff }) =>
            entry.toolName === handoff.toolName &&
            entry.agentName === handoff.agentName,
        ),
      );
    state._lastProcessedResponse = await deserializeProcessedResponse(
      agentMap,
      state,
      {
        newItems: [transfer],
        handoffs,
        functions: [],
        toolsUsed: [],
        computerActions: [],
      },
      { executionTools: [], executionHandoffs },
    );
  }
  restoreCurrentResponseProcessedOwnership(state, stateJson);
  restorePendingAgentToolRunAliases(
    state,
    stateJson.pendingAgentToolRunAliases ?? {},
  );
  if (stateJson.currentStep?.type === 'next_step_handoff') {
    state._currentStep = {
      type: 'next_step_handoff',
      newAgent: resolveSerializedAgent(
        stateJson.currentStep.newAgent,
        agentMap,
      ) as TAgent,
    };
  } else if (stateJson.currentStep?.type === 'next_step_interruption') {
    const interruptions = restoreCurrentResponseInterruptionOwnership(
      stateJson,
      state,
      deserializeInterruptions(
        stateJson.currentStep.data?.interruptions,
        agentMap,
        state,
        ambiguousCopyNames,
        options.parentRequests ? relativeApprovalOwners : undefined,
        options.parentRequests,
      ),
    );
    // Verify the whole pending path before publishing the caller's context.
    // The same relative IDs need independent evidence for both pending
    // requests and completed decisions. A replayed search cannot supply it.
    if (state._pendingAgentToolRuns.size) {
      const owners = indexPendingOwners(interruptions);
      const parentOwners = indexPendingOwners(options.parentRequests ?? []);
      const independentOwners = new Map(owners);
      for (const { id, key, reference, local } of pendingRequests(stateJson)) {
        if (local || (reference.identity && !relativeApprovalOwners?.has(id)))
          continue;
        // Without a parent binding, keep all namesakes until the recorded
        // route and the exact registration have identified a single source.
        const candidates =
          parentOwners.get(key) ??
          new Set(
            [...agentMap.values()].filter(
              (agent) => agent.name === reference.name,
            ),
          );
        independentOwners.set(key, candidates);
        // An unresolved legacy copy has only a name. A released fixed
        // binding can also use a bare name when it sorts first.
        if (!reference.identity && !relativeApprovalOwners?.has(id))
          owners.set(key, candidates);
      }
      for (const [pendingKey, run] of getPendingAgentToolRuns(state)) {
        if (run.tool.invoke === unavailableHistoryToolInvoke) continue;
        const source = getAgentToolSourceAgent(run.tool);
        // Opaque state, including MCP requests, retains its own binding checks.
        if (
          !source &&
          !readChildSnapshot(stateJson.pendingAgentToolRuns[pendingKey])
        )
          continue;
        const bound =
          source &&
          pendingChildTool(
            stateJson,
            currentAgent,
            pendingKey,
            owners,
            context,
            // Only a parent that did not import these relative copies can
            // independently corroborate the owner of a completed decision.
            {
              byIdentity: agentMap,
              relativeApprovalOwners,
              independentOwners,
              authority: options.parentRequests ? contextOverride : undefined,
            },
            run.tool,
          );
        if (!bound || bound.source !== source)
          throwCurrentResponseOwnershipError('ambiguous nested approval');
        // A pending descendant needs its own live dispatch table. Only the
        // proven parent may evaluate its predicates or replay its searches.
        if (Object.keys(bound.state.pendingAgentToolRuns).length) {
          const prepared = await preparePendingAgentTool(
            state,
            run,
            stateJson.pendingAgentToolRuns[pendingKey],
            interruptions,
          );
          preparedAgentToolResumes.set(run, prepared);
        } else {
          validatePendingHostedMcpServers(bound.current, bound.state);
        }
      }
    }
    for (const item of interruptions) {
      // Check the resolved owner, including name-only requests recovered
      // from a pending child, before offering the caller a new decision.
      const id = identities?.byAgent.get(item.agent);
      if (id !== undefined && identities?.unresolvedApprovalIds.has(id)) {
        throwCurrentResponseOwnershipError('ambiguous nested approval');
      }
      if (item.rawItem.type !== 'function_call') continue;
      const { callId } = item.rawItem;
      if (savedMcpCalls.get(item.agent)?.has(callId)) {
        context._bindMcpApprovalRequest(item);
      } else if (context._mcpApprovalCalls(item.agent)?.has(callId)) {
        throw new UserError(
          'Cannot resume this MCP call without its original per-call approval binding.',
        );
      }
    }
    await rebindInterruptionFunctionToolStateKeys(
      interruptions,
      stateJson.lastProcessedResponse,
      state._currentAgent,
      state,
      schemaVersion,
    );
    if (
      !schemaVersionSupportsV118State(schemaVersion) &&
      shouldRestoreSerializedContext
    ) {
      restoreLegacyHostedMcpApprovalsForPendingRequests(
        context,
        stateJson.context.approvals,
        interruptions,
        schemaVersion === '1.17',
      );
    }
    state._currentStep = {
      type: 'next_step_interruption',
      data: {
        ...stateJson.currentStep.data,
        interruptions,
      },
    };
  }
  const legacyAvailableToolsByAgent = new Map<
    Agent<any, any>,
    Tool<TContext>[]
  >();
  for (const agent of new Set(agentMap.values())) {
    legacyAvailableToolsByAgent.set(agent, [
      ...(agent.tools as Tool<TContext>[]),
    ]);
  }
  for (const [agent, snapshot] of capabilitySnapshotsByAgent) {
    const configuredTools = legacyAvailableToolsByAgent.get(agent) ?? [];
    legacyAvailableToolsByAgent.set(agent, [
      ...new Set([...configuredTools, ...snapshot.availableTools]),
    ]);
  }
  const legacyFunctionApprovalKeys = migrateLegacyFunctionToolState(
    state,
    schemaVersion,
    shouldRestoreSerializedContext,
    deferredLegacyApprovalContext,
    legacyAvailableToolsByAgent,
  );
  const legacyApprovalContext = deferredLegacyApprovalContext ?? context;
  if (!schemaVersionSupportsV116State(schemaVersion)) {
    legacyApprovalContext._retainLegacyFunctionApprovals(
      legacyFunctionApprovalKeys,
    );
    legacyApprovalContext._removeMigratedFunctionApprovalsFromAggregate(
      legacyFunctionApprovalKeys,
      new Set(
        [...legacyAvailableToolsByAgent.values()].flatMap((tools) =>
          tools.flatMap((tool) =>
            tool.type !== 'function' && typeof tool.name === 'string'
              ? [tool.name]
              : [],
          ),
        ),
      ),
    );
  }
  if (deferredLegacyApprovalContext) {
    context._mergeApprovalState(deferredLegacyApprovalContext, {
      exactToolNames: legacyFunctionApprovalKeys,
      preserveCurrentDefault: options.parentRequests !== undefined,
    });
  }
  if (!schemaVersionSupportsV118State(schemaVersion)) {
    rebuildLegacyCompletedToolInvocations(state, generatedItems);
    for (const run of state._lastProcessedResponse?.functions ?? []) {
      const owner = state._lastProcessedResponse?.newItems.find(
        (item): item is RunToolCallItem =>
          item instanceof RunToolCallItem && item.rawItem === run.toolCall,
      )?.agent;
      context._bindLegacyApprovalInvocation(
        new RunToolApprovalItem(
          run.toolCall,
          owner ?? state._currentAgent,
          run.tool.name,
          getFunctionToolStateKey(run.tool) ??
            getFunctionToolStateKeyForCall(run.toolCall, run.tool.name),
        ),
      );
    }
    for (const interruption of interruptionSnapshots(state)) {
      context._bindLegacyApprovalInvocation(interruption);
    }
  }
  const interruptions = interruptionSnapshots(state);
  for (const toolRun of state._lastProcessedResponse?.functions ?? []) {
    const call = toolRun.toolCall;
    const owner =
      state._lastProcessedResponse?.newItems.find(
        (item): item is RunToolCallItem =>
          item instanceof RunToolCallItem && item.rawItem === call,
      )?.agent ?? state._currentAgent;
    const isPending =
      interruptions.some(
        (item) =>
          item.agent === owner &&
          item.rawItem.type === 'function_call' &&
          item.rawItem.callId === call.callId,
      ) ||
      getFunctionToolStateKeys(
        toolRun.tool,
        toolRun.availableFunctionTools ?? [toolRun.tool],
      ).some((key) => state.hasPendingAgentToolRun(key, call.callId));
    if (!isPending) continue;
    // Both interruptions and suspended child runs can mark a call as pending.
    // Check its binding before allowing it to skip registration on resume.
    const original = toolRun.mcpToolBinding;
    const perCall =
      isMcpToolApprovalRequiredPerCall(toolRun.tool) ||
      (original &&
        original !== 'unknown' &&
        original.approvalDefinitionHash !== undefined);
    if (
      Boolean(perCall) !== Boolean(savedMcpCalls.get(owner)?.has(call.callId))
    ) {
      throw new UserError(
        'Cannot resume this MCP call without its original per-call approval binding.',
      );
    }
    const invocation = getToolInvocationFingerprint(
      getFunctionToolQualifiedName(toolRun.tool) ?? toolRun.tool.name,
      call,
    );
    if (!hasDynamicFunctionToolApprovalPolicy(toolRun.tool)) continue;
    // Restored calls have no retained normalized input. Re-evaluate the current
    // policy before honoring a decision for refreshed successful input.
    let records = state._pendingFunctionToolApprovals.get(owner);
    if (!records)
      state._pendingFunctionToolApprovals.set(owner, (records = new Map()));
    records.set(call.callId, { invocation });
  }
  if (contextOverride) {
    const commitCandidate = contextOverride._cloneForRunStateDeserialization();
    // Recheck the live parent after asynchronous tool selection.
    commitCandidate._mergeApprovalState(context, {
      preserveCurrentDefault: options.parentRequests !== undefined,
    });
    // A replacement context can discard a saved denial even if it contains
    // no grants of its own. A nested agent can retain a separate live grant.
    for (const item of interruptions) {
      const { agent, rawItem, functionToolStateKey } = item;
      if (
        rawItem.type !== 'function_call' ||
        !functionToolStateKey ||
        !savedMcpCalls.get(agent)?.has(rawItem.callId)
      ) {
        continue;
      }
      const rejected = stateJson.context.functionApprovals?.find(
        (entry) => agentMap.get(entry.agentIdentity) === agent,
      )?.approvals[functionToolStateKey]?.rejected;
      if (
        Array.isArray(rejected) &&
        rejected.includes(rawItem.callId) &&
        !commitCandidate._getMcpRejection(item)
      ) {
        throw new UserError(
          'Cannot discard a pending MCP rejection. Restore the run with RunState.fromString() and decide on the restored request.',
        );
      }
    }
    contextOverride._replaceApprovalState(commitCandidate);
    if (
      contextStrategy === 'merge' &&
      contextOverride.toolInput === undefined &&
      context.toolInput !== undefined
    ) {
      contextOverride.toolInput = context.toolInput;
    }
    state._context = contextOverride;
  }
  state._serializedCurrentStep = state._currentStep;
  if (hasPendingApprovedToolInputCompaction(state)) {
    assertPendingSessionCompactionTerminalAuthority(state);
  }
  return state;
}

/**
 * @internal
 */
export async function rehydrateProcessedResponseTools<
  TContext,
  TAgent extends Agent<any, any>,
>(
  initialAgent: TAgent,
  state: RunState<TContext, TAgent>,
  executionTools: Tool<TContext>[],
): Promise<void> {
  if (!state._lastProcessedResponse) {
    return;
  }

  const agentIdentity = buildAgentIdentityMap(initialAgent);
  const serializedProcessedResponse = serializeProcessedResponse(
    state._lastProcessedResponse,
    agentIdentity.byAgent,
  );
  const callbackOutputs = interruptedCallbackOutputs(state);
  const executionFunctionToolsByCallId = new Map(
    state._lastProcessedResponse.functions.flatMap((functionCall) =>
      functionCall.preserveToolOnExecutionRehydration ||
      (callbackOutputs.has(functionCall.toolCall.callId) &&
        functionCall.mcpToolBinding &&
        matchesFunctionToolRecipient(
          functionCall.mcpToolBinding,
          functionCall.tool,
        ))
        ? [[functionCall.toolCall.callId, functionCall.tool] as const]
        : [],
    ),
  );

  const rebound = await deserializeProcessedResponse(
    agentIdentity.byIdentity,
    state as RunState<TContext, Agent<any, any>>,
    serializedProcessedResponse,
    {
      executionTools,
      executionFunctionToolsByCallId,
      previousActions: state._lastProcessedResponse,
      allowSerializedExecutionToolPlaceholder: false,
    },
  );
  // Validate the replacement before publishing it so callers can correct the
  // configuration and retry the same interrupted state.
  // A dynamic predicate may select another registration between restoration
  // and execution. Keep each pending call on the source already verified.
  for (const [
    index,
    previous,
  ] of state._lastProcessedResponse.functions.entries()) {
    const next = rebound.functions[index];
    const selected = snapshotBindings.get(previous);
    if (selected) {
      if (selected.tool.invoke !== next.tool.invoke)
        throw new ChildCheckpointError('sandbox');
      const prepared = preparedAgentToolResumes.get(selected);
      if (prepared) {
        preparedAgentToolResumes.set(next, prepared);
        snapshotBindings.set(next, next);
      }
    }
    const source = getAgentToolSourceAgent(previous.tool);
    if (!source || source === getAgentToolSourceAgent(next.tool)) continue;
    const key = getFunctionToolStateKey(previous.tool);
    if (key && state.hasPendingAgentToolRun(key, previous.toolCall.callId))
      throwCurrentResponseOwnershipError('ambiguous nested approval');
  }
  await state._assertPendingChildGuardrails(rebound.functions);
  state._lastProcessedResponse = rebound;
}

/**
 * @internal
 */
export function buildAgentMap(
  initialAgent: Agent<any, any>,
): Map<string, Agent<any, any>> {
  const map = new Map<string, Agent<any, any>>();
  const visitedAgents = new Set<Agent<any, any>>();
  const queue: Agent<any, any>[] = [initialAgent];

  while (queue.length > 0) {
    const currentAgent = queue.shift()!;
    if (visitedAgents.has(currentAgent)) {
      continue;
    }
    visitedAgents.add(currentAgent);

    const existingAgent = map.get(currentAgent.name);
    if (existingAgent && existingAgent !== currentAgent) {
      throw new UserError(
        `Duplicate agent name "${currentAgent.name}" detected. Use unique agent names when serializing RunState.`,
      );
    }

    map.set(currentAgent.name, currentAgent);

    for (const handoff of currentAgent.handoffs) {
      if (handoff instanceof Agent) {
        queue.push(handoff);
      } else if (handoff.agent) {
        queue.push(handoff.agent);
      }
    }

    for (const tool of currentAgent.tools) {
      // Snapshots before schema 1.10 used only the original tool objects.
      const source = getAgentToolSource(tool);
      if (source?.tool === tool) {
        queue.push(source.agent);
      }
    }
  }

  return map;
}

function serializeAgentReference(
  agent: Agent<any, any>,
  agentIdentityKeys: ReadonlyMap<Agent<any, any>, string>,
): SerializedAgentReference {
  const identity = agentIdentityKeys.get(agent);
  if (!identity || identity === agent.name) {
    return { name: agent.name };
  }

  return { name: agent.name, identity };
}

function resolveSerializedAgent(
  serializedAgent: SerializedAgentReference,
  agentMap: Map<string, Agent<any, any>>,
  fallbackAgent?: Agent<any, any>,
): Agent<any, any> {
  const identity = serializedAgent.identity ?? serializedAgent.name;
  const agent = agentMap.get(identity);
  if (agent) {
    return agent;
  }
  if (!serializedAgent.identity && fallbackAgent) {
    return fallbackAgent;
  }
  if (serializedAgent.identity) {
    throw new UserError(`Agent identity ${serializedAgent.identity} not found`);
  }
  throw new UserError(`Agent ${serializedAgent.name} not found`);
}

function serializeRunItem(
  item: RunItem,
  agentIdentityKeys: ReadonlyMap<Agent<any, any>, string>,
  forCallback = false,
): z.infer<typeof itemSchema> {
  const serialized = item.toJSON() as any;
  if (
    (item.type === 'tool_call_item' || item.type === 'tool_call_output_item') &&
    item._compactionApprovalId
  ) {
    serialized.compactionApprovalId = item._compactionApprovalId;
  }
  if (item instanceof RunToolCallOutputItem) {
    const output = normalizeJsonCompatibleValue(item.output, forCallback);
    if (output !== INVALID_JSON_COMPATIBLE_VALUE) serialized.output = output;
    if (forCallback) {
      if (
        output === INVALID_JSON_COMPATIBLE_VALUE ||
        unavailableCallbackOutputs.has(item)
      ) {
        serialized.callbackOutputFormat = 'display';
      } else if (typeof output === 'string') {
        serialized.callbackOutputFormat = 'json';
      }
    }
  }
  switch (item.type) {
    case 'handoff_output_item':
      serialized.sourceAgent = serializeAgentReference(
        item.sourceAgent,
        agentIdentityKeys,
      );
      serialized.targetAgent = serializeAgentReference(
        item.targetAgent,
        agentIdentityKeys,
      );
      return serialized;
    default:
      serialized.agent = serializeAgentReference(
        (item as RunItem & { agent: Agent<any, any> }).agent,
        agentIdentityKeys,
      );
      return serialized;
  }
}

function serializeCurrentStep(
  currentStep: NextStep | undefined,
  { byAgent: agentIdentityKeys, ambiguousCopyNames }: AgentIdentityMap,
  currentAgent: Agent<any, any>,
): NextStep | undefined {
  if (!currentStep) {
    return undefined;
  }
  if (currentStep.type === 'next_step_handoff') {
    return {
      ...currentStep,
      newAgent: serializeAgentReference(
        currentStep.newAgent as Agent<any, any>,
        agentIdentityKeys,
      ),
    };
  }
  if (currentStep.type === 'next_step_interruption') {
    const interruptions = Array.isArray(currentStep.data?.interruptions)
      ? currentStep.data.interruptions.map((item: unknown) => {
          if (!(item instanceof RunToolApprovalItem)) return item;
          const saved = serializeRunItem(item, agentIdentityKeys);
          // Older writers omitted unregistered namespace copies. Distinguish
          // a known propagated owner even when its identity is its bare name.
          if (
            item.agent !== currentAgent &&
            ambiguousCopyNames.has(item.agent.name) &&
            saved.type === 'tool_approval_item'
          ) {
            const identity = agentIdentityKeys.get(item.agent);
            if (identity) saved.agent.identity = identity;
          }
          return saved;
        })
      : currentStep.data?.interruptions;
    return {
      ...currentStep,
      data: {
        ...currentStep.data,
        interruptions,
      },
    };
  }

  return currentStep;
}

function serializeProcessedResponse<TContext>(
  processedResponse: ProcessedResponse<TContext>,
  agentIdentityKeys: ReadonlyMap<Agent<any, any>, string>,
): z.infer<typeof serializedProcessedResponseSchema> {
  return {
    ...processedResponse,
    shellActions: processedResponse.shellActions?.map((action) => ({
      ...action,
      shell: serializedNativeTool(action, action.shell),
    })),
    applyPatchActions: processedResponse.applyPatchActions?.map((action) => ({
      ...action,
      applyPatch: serializedNativeTool(action, action.applyPatch),
    })),
    // Resume looks up the current tool by name. Its live computer can belong to another run.
    computerActions: processedResponse.computerActions.map(
      ({ toolCall, computer }) => ({
        toolCall,
        computer: { type: computer.type, name: computer.name },
      }),
    ),
    newItems: processedResponse.newItems.map((item) =>
      serializeRunItem(item, agentIdentityKeys),
    ),
    mcpApprovalRequests: processedResponse.mcpApprovalRequests.map(
      ({ requestItem, mcpTool }) => ({
        requestItem: { rawItem: requestItem.rawItem },
        // Resume resolves the live tool from current agent configuration.
        mcpTool: {
          type: mcpTool.type,
          name: mcpTool.name,
          providerData: {
            type: 'mcp',
            server_label: mcpTool.providerData.server_label,
          },
        },
      }),
    ),
    functions: processedResponse.functions.map(
      ({ toolCall, tool, mcpToolBinding }) => ({
        toolCall,
        tool,
        mcpToolBinding:
          mcpToolBinding === undefined
            ? getMcpToolBinding(tool)
            : mcpToolBinding,
      }),
    ),
    handoffs: processedResponse.handoffs.map(
      ({ toolCall, handoff: processedHandoff }) => ({
        toolCall,
        // A pending transfer stores its registration. Only the live host
        // supplies possible destinations for the callback.
        handoff: processedHandoff.targetAgents
          ? { ...processedHandoff, targetAgents: undefined }
          : processedHandoff,
        targetAgent: serializeAgentReference(
          processedHandoff.agent,
          agentIdentityKeys,
        ),
      }),
    ),
  } as z.infer<typeof serializedProcessedResponseSchema>;
}

/**
 * @internal
 */
export function deserializeSpan(
  trace: Trace,
  serializedSpan: SerializedSpanType,
): Span<any> {
  const spanData = serializedSpan.span_data;
  const previousSpan = serializedSpan.previous_span
    ? deserializeSpan(trace, serializedSpan.previous_span)
    : undefined;

  const span = getGlobalTraceProvider().createSpan(
    {
      spanId: serializedSpan.id,
      traceId: serializedSpan.trace_id,
      parentId: serializedSpan.parent_id ?? undefined,
      startedAt: serializedSpan.started_at ?? undefined,
      endedAt: serializedSpan.ended_at ?? undefined,
      data: spanData as any,
    },
    trace,
  );
  span.previousSpan = previousSpan;

  return span;
}

/**
 * @internal
 */
export function deserializeModelResponse(
  serializedModelResponse: z.infer<typeof modelResponseSchema>,
): ModelResponse {
  const usage = new Usage(serializedModelResponse.usage);

  return {
    usage,
    output: serializedModelResponse.output.map((item) =>
      protocol.OutputModelItem.parse(item),
    ),
    ...(serializedModelResponse._updatedEffort && {
      _updatedEffort: serializedModelResponse._updatedEffort,
    }),
    ...(serializedModelResponse.endTurn !== undefined && {
      endTurn: serializedModelResponse.endTurn,
    }),
    ...(serializedModelResponse.checkpointReason && {
      checkpointReason: serializedModelResponse.checkpointReason,
    }),
    responseId: serializedModelResponse.responseId,
    requestId: serializedModelResponse.requestId,
    providerData: serializedModelResponse.providerData,
  };
}

/**
 * @internal
 */
export function deserializeItem(
  serializedItem: z.infer<typeof itemSchema>,
  agentMap: Map<string, Agent<any, any>>,
): RunItem {
  switch (serializedItem.type) {
    case 'input_item':
      return new RunInputItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
        serializedItem.inputId,
      );
    case 'message_output_item':
      return new RunMessageOutputItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
      );
    case 'tool_search_call_item':
      return new RunToolSearchCallItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
      );
    case 'tool_search_output_item':
      return new RunToolSearchOutputItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
      );
    case 'tool_call_item': {
      const item = new RunToolCallItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
        serializedItem.functionToolStateKey,
      );
      if (serializedItem.compactionApprovalId)
        item._compactionApprovalId = serializedItem.compactionApprovalId;
      return item;
    }
    case 'tool_call_output_item': {
      const item = new RunToolCallOutputItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
        serializedItem.output,
        serializedItem.customData,
        serializedItem.executionStatus,
      );
      if (serializedItem.compactionApprovalId)
        item._compactionApprovalId = serializedItem.compactionApprovalId;
      if (
        serializedItem.callbackOutputFormat === 'display' ||
        (serializedItem.callbackOutputFormat === undefined &&
          typeof serializedItem.output === 'string')
      ) {
        unavailableCallbackOutputs.add(item);
      }
      return item;
    }
    case 'reasoning_item':
      return new RunReasoningItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
      );
    case 'provider_item':
      return new RunProviderItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
      );
    case 'compaction_item':
      return new RunCompactionItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
      );
    case 'handoff_call_item':
      return new RunHandoffCallItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
      );
    case 'handoff_output_item':
      return new RunHandoffOutputItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.sourceAgent, agentMap),
        resolveSerializedAgent(serializedItem.targetAgent, agentMap),
      );
    case 'tool_approval_item':
      return new RunToolApprovalItem(
        serializedItem.rawItem,
        resolveSerializedAgent(serializedItem.agent, agentMap),
        serializedItem.toolName,
        serializedItem.functionToolStateKey,
      );
  }
}

function deserializeInterruptionItem(
  serializedItem: unknown,
  agentMap: Map<string, Agent<any, any>>,
  currentAgent: Agent<any, any>,
  resolvePendingOwner: (
    item: RunToolApprovalItem,
    reference: SerializedAgentReference,
  ) => void,
): RunToolApprovalItem | undefined {
  if (serializedItem instanceof RunToolApprovalItem) {
    return serializedItem;
  }

  const parsed = itemSchema.safeParse(serializedItem);
  if (parsed.success) {
    if (parsed.data.type === 'tool_approval_item') {
      const mappedAgent = resolveSerializedAgent(
        parsed.data.agent,
        agentMap,
        currentAgent,
      );
      const approval = new RunToolApprovalItem(
        parsed.data.rawItem,
        mappedAgent,
        parsed.data.toolName,
        parsed.data.functionToolStateKey,
      );
      resolvePendingOwner(approval, parsed.data.agent);
      return approval;
    }

    const item = deserializeItem(parsed.data, agentMap);
    return item instanceof RunToolApprovalItem ? item : undefined;
  }

  if (!serializedItem || typeof serializedItem !== 'object') {
    return undefined;
  }

  const value = serializedItem as {
    rawItem?: unknown;
    toolName?: unknown;
    functionToolStateKey?: unknown;
    agent?: { name?: unknown; identity?: unknown };
  };

  if (!value.rawItem || typeof value.rawItem !== 'object') {
    return undefined;
  }

  const rawItem = value.rawItem as { type?: unknown; name?: unknown };
  if (
    rawItem.type !== 'function_call' &&
    rawItem.type !== 'hosted_tool_call' &&
    rawItem.type !== 'computer_call' &&
    rawItem.type !== 'shell_call' &&
    rawItem.type !== 'apply_patch_call'
  ) {
    return undefined;
  }

  const agentName =
    value.agent && typeof value.agent.name === 'string'
      ? value.agent.name
      : undefined;
  const agentIdentity =
    value.agent && typeof value.agent.identity === 'string'
      ? value.agent.identity
      : undefined;
  const mappedAgent =
    agentName || agentIdentity
      ? resolveSerializedAgent(
          {
            name: agentName ?? currentAgent.name,
            identity: agentIdentity,
          },
          agentMap,
          currentAgent,
        )
      : currentAgent;
  const toolName =
    typeof value.toolName === 'string'
      ? value.toolName
      : typeof rawItem.name === 'string'
        ? rawItem.name
        : undefined;
  const functionToolStateKey =
    typeof value.functionToolStateKey === 'string'
      ? value.functionToolStateKey
      : undefined;

  return new RunToolApprovalItem(
    value.rawItem as RunToolApprovalItem['rawItem'],
    mappedAgent,
    toolName,
    functionToolStateKey,
  );
}

function deserializeInterruptions(
  serializedInterruptions: unknown,
  agentMap: Map<string, Agent<any, any>>,
  state: RunState<any, any>,
  ambiguousCopyNames: ReadonlySet<string> | undefined,
  relative: ReadonlySet<string> | undefined,
  parentRequests: readonly RunToolApprovalItem[] = [],
): RunToolApprovalItem[] {
  if (!Array.isArray(serializedInterruptions)) {
    return [];
  }

  // Older parents omitted copy identities. Nested snapshots can also have
  // relative identities that no longer match the live parent's owners.
  const claimedLocalApprovals = new Set<RunItem>();
  function resolvePendingOwner(
    item: RunToolApprovalItem,
    { name, identity }: SerializedAgentReference,
  ) {
    if (!state._pendingAgentToolRuns.size) return;
    const shared = relative?.has(identity ?? name);
    const legacyCopy =
      !identity && (ambiguousCopyNames?.has(name) || !agentMap.has(name));
    if (!shared && !legacyCopy) return;
    const { rawItem } = item;
    const callId = getToolInvocationCallId(rawItem);
    // Only local approvals are appended to the parent's generated items.
    // A completed call can have the same ID and input as a descendant.
    const parent = state._currentAgent;
    const local =
      (!shared || item.agent === parent) &&
      parent.name === name &&
      callId &&
      !state._completedToolInvocations.get(parent)?.has(callId) &&
      state._generatedItems.find(
        (saved) =>
          saved instanceof RunToolApprovalItem &&
          saved.agent === parent &&
          serializedValuesEqual(saved.rawItem, rawItem),
      );
    if (local) {
      if (claimedLocalApprovals.has(local))
        throwCurrentResponseOwnershipError('ambiguous nested approval');
      claimedLocalApprovals.add(local);
      item.agent = parent;
      return;
    }

    // Match the approval to a pending invocation, not a child-relative
    // suffix. Older suffixes can change when model counters reset.
    const matches: Agent<any, any>[] = [];
    const pending = Array.from(
      getPendingAgentToolRuns(state),
      ([key, run]) => ({
        serialized: state._pendingAgentToolRuns.get(key)!,
        source: getAgentToolSourceAgent(run.tool),
      }),
    );
    while (pending.length) {
      const { serialized, source } = pending.pop()!;
      const { data: child } = SerializedRunState.safeParse(
        readChildSnapshot(serialized),
      );
      const step = child?.currentStep;
      if (
        !source ||
        !child ||
        step?.type !== 'next_step_interruption' ||
        !Array.isArray(step.data.interruptions)
      )
        continue;
      for (const entry of step.data.interruptions) {
        const { data: request } = itemSchema.safeParse(entry);
        if (
          request?.type !== 'tool_approval_item' ||
          request.agent.name !== name ||
          !serializedValuesEqual(request.rawItem, rawItem)
        )
          continue;
        const graph = buildAgentIdentityMap(source);
        if (shared)
          bindApprovalOwners(
            source,
            child,
            graph,
            parentRequests,
            state._context,
          );
        const owners = [...graph.byAgent.keys()].filter(
          (owner) => owner.name === name,
        );
        if (owners.length === 1) {
          matches.push(owners[0]);
          continue;
        }

        // Use the route's live recipient. Only saved completion records
        // still use the original child-relative identity.
        const id = child.currentAgent.identity ?? child.currentAgent.name;
        const current = shared
          ? graph.byIdentity.get(id)
          : recordedHandoffRoute(source, child, graph)?.get(id);
        if (!current)
          throwCurrentResponseOwnershipError('ambiguous nested approval');
        if (
          serializedValuesEqual(request.agent, child.currentAgent) &&
          child.generatedItems.some((saved) =>
            serializedValuesEqual(saved, request),
          ) &&
          !child.completedToolInvocations?.some(
            (record) =>
              record.agentIdentity === id &&
              callId &&
              typeof record.invocations[callId] === 'string',
          )
        ) {
          matches.push(current);
          continue;
        }
        // Relative suffixes can change when the model is rebuilt. Only the
        // parent can corroborate them in a shared context.
        if (
          !shared &&
          graph.relativeApprovalOwners.has(request.agent.identity ?? name)
        )
          throwCurrentResponseOwnershipError('ambiguous nested approval');
        // Follow the actual pending calls through intermediate wrappers.
        const ownersByRequest = indexPendingOwners(parentRequests);
        for (const [key, next] of Object.entries(child.pendingAgentToolRuns)) {
          const bound = pendingChildTool(
            child,
            current,
            key,
            ownersByRequest,
            state._context,
            { ...graph, authority: state._context },
          );
          if (!bound)
            throwCurrentResponseOwnershipError('ambiguous nested approval');
          pending.push({ serialized: next, source: bound.source });
        }
        break;
      }
    }
    // Shared decisions are already bound by the parent. Identical pending
    // calls can coexist when the mapped owner has that exact request.
    if (shared && matches.includes(item.agent)) return;
    if (matches.length !== 1)
      throwCurrentResponseOwnershipError('ambiguous nested approval');
    item.agent = matches[0];
  }

  return serializedInterruptions
    .map((item) =>
      deserializeInterruptionItem(
        item,
        agentMap,
        state._currentAgent,
        resolvePendingOwner,
      ),
    )
    .filter(
      (item): item is RunToolApprovalItem =>
        item instanceof RunToolApprovalItem,
    );
}

function restoreLegacyHostedMcpApprovalsForPendingRequests<TContext>(
  context: RunContext<TContext>,
  legacyApprovals: Record<string, z.infer<typeof approvalRecordSchema>>,
  approvalItems: readonly RunToolApprovalItem[],
  restoreStickyDecisions: boolean,
): void {
  const pendingByTool = new Map<
    string,
    Map<string, Map<string, RunToolApprovalItem | undefined>>
  >();
  const stickyClaimantsByTool = new Map<
    string,
    Map<string, RunToolApprovalItem | undefined>
  >();
  for (const [index, approvalItem] of approvalItems.entries()) {
    const identity = getHostedMcpApprovalRequestIdentity(approvalItem);
    const requestKey = identity
      ? getHostedMcpApprovalRequestKey(identity)
      : undefined;
    const rawItem = approvalItem.rawItem as Record<string, unknown>;
    const providerData = rawItem.providerData as
      Record<string, unknown> | undefined;
    const toolName = identity?.toolName ?? approvalItem.name;
    const requestId =
      identity?.requestId ??
      (typeof rawItem.callId === 'string'
        ? rawItem.callId
        : typeof rawItem.id === 'string'
          ? rawItem.id
          : typeof providerData?.itemId === 'string'
            ? providerData.itemId
            : typeof providerData?.id === 'string'
              ? providerData.id
              : undefined);
    if (!toolName) {
      continue;
    }
    const claimantKey =
      requestKey ?? JSON.stringify(['legacy_pending_claim', index]);
    const stickyClaimants = stickyClaimantsByTool.get(toolName) ?? new Map();
    stickyClaimants.set(claimantKey, requestKey ? approvalItem : undefined);
    stickyClaimantsByTool.set(toolName, stickyClaimants);
    if (!requestId) {
      continue;
    }
    const pendingByRequestId = pendingByTool.get(toolName) ?? new Map();
    const claimants = pendingByRequestId.get(requestId) ?? new Map();
    claimants.set(claimantKey, requestKey ? approvalItem : undefined);
    pendingByRequestId.set(requestId, claimants);
    pendingByTool.set(toolName, pendingByRequestId);
  }

  for (const [toolName, pendingByRequestId] of pendingByTool) {
    const legacy = legacyApprovals[toolName];
    if (!legacy) {
      continue;
    }

    const hasStickyDecision =
      restoreStickyDecisions &&
      (legacy.approved === true || legacy.rejected === true);
    if (hasStickyDecision) {
      const claimants = stickyClaimantsByTool.get(toolName) ?? new Map();
      if (claimants.size === 1) {
        const approvalItem = claimants.values().next().value;
        const requestId = approvalItem
          ? getHostedMcpApprovalRequestIdentity(approvalItem)?.requestId
          : undefined;
        if (approvalItem && requestId) {
          restoreLegacyHostedMcpApprovalDecision(
            context,
            approvalItem,
            legacy,
            requestId,
            true,
          );
        }
      }
      continue;
    }

    for (const [requestId, claimants] of pendingByRequestId) {
      if (claimants.size !== 1) {
        continue;
      }
      const approvalItem = claimants.values().next().value;
      if (approvalItem) {
        restoreLegacyHostedMcpApprovalDecision(
          context,
          approvalItem,
          legacy,
          requestId,
          false,
        );
      }
    }
  }
}

function restoreLegacyHostedMcpApprovalDecision<TContext>(
  context: RunContext<TContext>,
  approvalItem: RunToolApprovalItem,
  legacy: z.infer<typeof approvalRecordSchema>,
  requestId: string,
  restoreStickyDecisions: boolean,
): void {
  const decision = resolveLegacyHostedMcpApproval(
    legacy,
    requestId,
    restoreStickyDecisions,
  );
  if (decision === true) {
    context.approveTool(approvalItem);
  } else if (decision === false) {
    context.rejectTool(approvalItem, {
      message:
        legacy.messages?.[requestId] ??
        (restoreStickyDecisions && legacy.rejected === true
          ? legacy.stickyRejectMessage
          : undefined),
    });
  }
}

function resolveLegacyHostedMcpApproval(
  legacy: z.infer<typeof approvalRecordSchema>,
  requestId: string,
  restoreStickyDecisions: boolean,
): boolean | undefined {
  // Legacy sticky rejection remains fail-closed, and an exact denial must
  // never turn into approval while migrating a sticky approval.
  if (Array.isArray(legacy.rejected) && legacy.rejected.includes(requestId)) {
    return false;
  }
  const stickyApproval = restoreStickyDecisions && legacy.approved === true;
  const stickyRejection = restoreStickyDecisions && legacy.rejected === true;
  if (stickyApproval || stickyRejection) {
    return stickyApproval;
  }

  const exactApproval =
    Array.isArray(legacy.approved) && legacy.approved.includes(requestId);
  if (exactApproval) {
    return true;
  }

  return undefined;
}

async function rebindInterruptionFunctionToolStateKeys<TContext>(
  interruptions: RunToolApprovalItem[],
  serialized: z.infer<typeof serializedProcessedResponseSchema> | undefined,
  processedAgent: Agent<any, any>,
  state: RunState<TContext, Agent<any, any>>,
  schemaVersion: SupportedSchemaVersion,
): Promise<void> {
  const processedResponse = state._lastProcessedResponse;
  if (!processedResponse) {
    for (const interruption of interruptions) {
      if (
        interruption.rawItem.type !== 'function_call' ||
        !interruption.functionToolStateKey
      ) {
        continue;
      }
      const rawStateKey = getFunctionToolStateKeyForCall(interruption.rawItem);
      if (rawStateKey && interruption.functionToolStateKey !== rawStateKey) {
        throwAmbiguousFunctionCallId(
          interruption.agent,
          interruption.rawItem.callId,
          [rawStateKey, interruption.functionToolStateKey],
        );
      }
    }
    return;
  }

  const functionsByCallId = new Map(
    processedResponse.functions.map((functionCall, index) => [
      functionCall.toolCall.callId,
      { run: functionCall, saved: serialized?.functions[index] },
    ]),
  );
  const pendingRuns = getPendingAgentToolRuns(state);
  const childTools = new Map<string, Tool<any>[]>();
  const childSearches = new Map<
    string,
    RunStateCapabilitySnapshot<any> | null
  >();

  async function resolveChildApprovalTool(
    agent: Agent<any, any>,
    call: protocol.FunctionCallItem,
    key: string,
  ) {
    // Each prepared child has already resolved its own requests. Reuse the
    // exact view, since a second discovery could return a different tool.
    const views = [...pendingRuns.values()].flatMap(
      (run) =>
        preparedAgentToolResumes
          .get(run)
          ?.state.getInterruptions()
          .filter(
            (item) =>
              item.agent === agent && serializedValuesEqual(item.rawItem, call),
          ) ?? [],
    );
    const pending = findPendingMcpRecipients(
      state._pendingAgentToolRuns,
      state._context,
      agent,
      call,
      key,
    ).filter(({ invocation }) => {
      const run = pendingRuns.get(invocation);
      return !run || !preparedAgentToolResumes.has(run);
    });
    if (!pending.length) return views.length > 1 ? null : views[0];
    const isCandidate = (tool: Tool<any>): tool is FunctionTool<any> =>
      tool.type === 'function' && getFunctionToolStateKey(tool) === key;
    const configured = agent.tools.filter(isCandidate);
    const customSearch = agent.tools.some(getClientToolSearchExecutor);
    if (
      !views.length &&
      !pending.some((match) => match.strict) &&
      !agent.mcpConfig.convertSchemasToStrict &&
      !customSearch &&
      !configured.some(
        (tool) => getMcpToolSource(tool.invoke)?.strictInputParser,
      )
    )
      return 'raw' as const;

    // Names and call IDs can repeat in sibling runs. Resolve each invocation
    // against its own agent graph before deciding whether the owner is unique.
    const owners = pending.flatMap(({ recipient, invocation }) => {
      const run = pendingRuns.get(invocation);
      const owner =
        run &&
        restoreChildApprovalContext(state, run, invocation, interruptions);
      if (owner && owner.agent !== agent) return [];
      return [{ recipient, owner, invocation }];
    });
    if (!owners.length) return views.length > 1 ? null : views[0];
    const [{ recipient, owner, invocation: leaf }] = owners;
    if (views.length || owners.length !== 1 || !owner) return null;
    const { context, generatedItems } = owner;

    // The saved binding identifies the recipient, but strict conversion is local
    // configuration. Use the enabled tool's current parser in either direction.
    const { serverIndex, serverName, approvalDefinitionHash } = recipient;
    const server =
      serverIndex === null ? undefined : resolvedMcpServers(agent)[serverIndex];
    const discover =
      state._context._mcpApprovalCalls(agent)?.has(call.callId) &&
      approvalDefinitionHash &&
      server &&
      getMcpServerExternalName(server.name) === serverName;
    try {
      if (
        customSearch &&
        generatedItems.some(
          (item) =>
            item instanceof RunToolSearchOutputItem &&
            item.agent === agent &&
            getToolSearchExecution(item.rawItem) !== 'server' &&
            getSerializedRuntimeToolKeys(item.rawItem).has(key),
        )
      ) {
        // Replay the child's search history once, preserving call-specific
        // routing even when a later search replaced the same tool name.
        if (!childSearches.has(leaf)) {
          childSearches.set(leaf, null);
          const preview = new RunState(
            context,
            '',
            agent,
            owner.child.maxTurns,
          );
          preview._generatedItems = generatedItems.filter(
            (item) => 'agent' in item && item.agent === agent,
          );
          preview._currentStep = owner.child.currentStep;
          const snapshots = await rehydrateToolSearchRuntimeTools(preview, {
            agentMap: owner.agentMap,
            schemaVersion: owner.schemaVersion,
            serializedProcessedResponse: owner.child.lastProcessedResponse,
          });
          childSearches.set(leaf, snapshots.get(agent) ?? null);
        }
        const snapshot = childSearches.get(leaf);
        const tool =
          snapshot &&
          (snapshot.functionToolsByCallId.get(call.callId) ??
            resolveFunctionToolCall(call, snapshot.functionMap));
        return tool &&
          isCandidate(tool) &&
          matchesFunctionToolRecipient(recipient, tool)
          ? tool
          : null;
      }
      let tools: Tool<any>[];
      if (discover) {
        // Share discovery only within this restore and this child invocation.
        tools = childTools.get(leaf) ?? (await agent.getAllTools(context));
        childTools.set(leaf, tools);
      } else {
        // Prefetched tools do not require listing unrelated MCP servers.
        tools = await getEnabledAgentTools(agent, context, configured);
      }
      // Choose the dispatch winner before checking its saved recipient. A
      // shadowed tool must never supply the parser for the winning call.
      const visible = resolveModelVisibleToolNameCollisions(
        tools.filter(isCandidate),
        [],
        'warn',
      );
      const winner = visible.tools.find(isCandidate);
      return winner && matchesFunctionToolRecipient(recipient, winner)
        ? winner
        : null;
    } catch {
      // Unavailable tools must not prevent restoring or rejecting the request.
      return null;
    }
  }

  for (const interruption of interruptions) {
    if (interruption.rawItem.type !== 'function_call') {
      continue;
    }
    let stateKey: string | undefined;
    if (interruption.agent === processedAgent) {
      const { run, saved } =
        functionsByCallId.get(interruption.rawItem.callId) ?? {};
      stateKey = getFunctionToolStateKey(run?.tool);
      if (
        run &&
        matchesFunctionToolRecipient(run.mcpToolBinding ?? null, run.tool)
      ) {
        bindMcpApprovalArguments(interruption, run.tool);
      } else if (
        saved &&
        savedMcpRecipient(saved) &&
        containsNullArgument(interruption.rawItem.arguments)
      ) {
        bindMcpApprovalArguments(
          interruption,
          saved.tool?.strict === true ||
            processedAgent.mcpConfig.convertSchemasToStrict
            ? null
            : 'raw',
        );
      }
    } else {
      const directChildren = [...pendingRuns]
        .filter(
          ([, run]) => getAgentToolSourceAgent(run.tool) === interruption.agent,
        )
        .map(([key]) => state._pendingAgentToolRuns.get(key)!);
      stateKey = findNestedInterruptionFunctionToolStateKey(
        directChildren,
        interruption,
      );
      if (schemaVersionSupportsV116State(schemaVersion)) {
        const rawStateKey = getFunctionToolStateKeyForCall(
          interruption.rawItem,
        );
        const serializedStateKey = interruption.functionToolStateKey;
        const expectedStateKey = stateKey ?? rawStateKey;
        if (
          serializedStateKey &&
          expectedStateKey &&
          serializedStateKey !== expectedStateKey
        ) {
          throwAmbiguousFunctionCallId(
            interruption.agent,
            interruption.rawItem.callId,
            [expectedStateKey, serializedStateKey],
          );
        }
      }
      const { agent, rawItem } = interruption;
      const key =
        stateKey ??
        interruption.functionToolStateKey ??
        getFunctionToolStateKeyForCall(rawItem);
      if (key && containsNullArgument(rawItem.arguments)) {
        const tool = await resolveChildApprovalTool(agent, rawItem, key);
        if (tool !== undefined) bindMcpApprovalArguments(interruption, tool);
      }
    }
    if (stateKey) {
      interruption.functionToolStateKey = stateKey;
    }
  }
}

function savedMcpRecipient(
  run: z.infer<typeof serializedProcessedResponseSchema>['functions'][number],
) {
  return run.mcpToolBinding !== 'unknown' ? run.mcpToolBinding : undefined;
}

function getPendingAgentToolRunKey(toolName: string, callId: string): string {
  return `${toolName}:${callId}`;
}

// Check static registrations before a missing server can become a handled
// agent-tool error. Leave client search and local tool discovery to the child.
function validatePendingHostedMcpServers(
  agent: Agent<any, any>,
  child: z.infer<typeof SerializedRunState>,
) {
  const servers = hostedMcpToolsByLabel(agent.tools);
  const missing = pendingRequests(child).flatMap(({ request }) => {
    const label = getHostedMcpApprovalRequestIdentity(
      request.rawItem,
    )?.serverLabel;
    return label && !servers.has(label) ? [label] : [];
  });
  if (!missing.length) return;
  const owner = child.currentAgent.identity ?? child.currentAgent.name;
  const history = serializedClientSearchHistory(child);
  for (const label of missing) {
    if (
      !history?.occurrences.some(
        ({ pendingCall, output }) =>
          pendingCall.agent === owner &&
          output &&
          getSerializedRuntimeToolKeys(output.rawItem).has(`mcp:${label}`),
      )
    ) {
      throw new UserError(`MCP tool ${label} not found`);
    }
  }
}

// Restore the selected invocation in an isolated context. Execution reuses
// this exact selection, including call-specific tools supplied by searches.
async function preparePendingAgentTool<TContext>(
  parent: RunState<TContext, Agent<any, any>>,
  run: ToolRunFunction<TContext>,
  serialized: string,
  interruptions: readonly RunToolApprovalItem[],
  context = parent._context,
) {
  const config = getAgentToolHandoffConfig(run.tool)!;
  const input =
    parent._retainedFunctionToolInput(parent._currentAgent, run) ??
    prepareFunctionToolInput(run.tool, run.toolCall.arguments);
  if (input && !input.result.success) {
    throw new UserError(
      'Cannot restore the pending agent tool with its current input schema.',
    );
  }
  const state = await config.restore(
    serialized,
    context,
    input?.result.success ? input.result.value : undefined,
    interruptions,
  );
  return { serialized, state, input };
}

function agentToolRegistrations(
  current: Agent<any, any>,
  key: string | undefined,
  runtimeTool?: FunctionTool<any>,
) {
  // Searches supply tools for specific calls. A disabled peer can still
  // be a historical owner. Check eligibility only after resolving ownership.
  const registrations = new Set<Agent<any, any>>();
  for (const tool of runtimeTool
    ? [...current.tools, runtimeTool]
    : current.tools) {
    if (tool.type !== 'function' || getFunctionToolStateKey(tool) !== key)
      continue;
    const source = getAgentToolSourceAgent(tool);
    if (source) registrations.add(source);
  }
  return registrations;
}

type ParentApprovalOwners = {
  byIdentity: ReadonlyMap<string, Agent<any, any>>;
  relativeApprovalOwners?: ReadonlySet<string>;
  authority?: RunContext<any>;
  independentOwners?: ReadonlyMap<string, Set<Agent<any, any>>>;
};

// Even a single result from a replayed search can have a different owner.
// Only compare approvals actually completed by this child root with the
// parent's saved records. A shared context can include unrelated calls.
function matchesCompletedSource(
  source: Agent<any, any>,
  child: z.infer<typeof SerializedRunState>,
  parent: z.infer<typeof SerializedRunState>,
  parentAgents: ParentApprovalOwners,
) {
  const completed = child.completedToolInvocations?.find(
    (entry) => entry.agentIdentity === source.name,
  )?.invocations;
  if (!completed) return true;
  const approved = child.context.approvalInvocations?.find(
    (entry) => entry.agentIdentity === source.name,
  )?.invocations;
  if (!approved) return true;
  const decisions = Object.entries(approved).filter(
    ([id, fingerprint]) => completed[id] === fingerprint,
  );
  if (!decisions.length) return true;
  // A relative ID alone cannot prove ownership. Require the exact call
  // on an independently bound parent agent before trusting a local copy.
  return (
    parent.context.approvalInvocations?.some(
      ({ agentIdentity, invocations }) => {
        const owner = parentAgents.byIdentity.get(agentIdentity);
        const relative =
          parentAgents.relativeApprovalOwners?.has(agentIdentity);
        if (relative ? owner?.name !== source.name : owner !== source)
          return false;
        return decisions.every(
          ([id, fingerprint]) =>
            invocations[id] === fingerprint &&
            (!relative ||
              parentAgents.authority?._hasApprovalInvocation(
                source,
                id,
                fingerprint,
              )),
        );
      },
    ) ?? false
  );
}

// Use the same call ID, routed tool and argument identity as preflight.
// The provider's per-item ID is not part of the invocation fingerprint.
function sameFunctionInvocation(
  first: protocol.FunctionCallItem,
  key: string | undefined,
  next: protocol.FunctionCallItem,
  nextKey: string | undefined,
) {
  return (
    key !== undefined &&
    key === nextKey &&
    first.callId === next.callId &&
    getToolInvocationFingerprint(key, first) ===
      getToolInvocationFingerprint(key, next)
  );
}

type PendingFunctionCall = {
  toolCall: protocol.FunctionCallItem;
  tool: unknown;
};

function samePendingInvocation(
  first: PendingFunctionCall,
  next: PendingFunctionCall,
) {
  return sameFunctionInvocation(
    first.toolCall,
    getSerializedFunctionToolStateKey(first.toolCall, first.tool),
    next.toolCall,
    getSerializedFunctionToolStateKey(next.toolCall, next.tool),
  );
}

// Resolve the configured tool without invoking input parsers or resuming it.
function pendingChildTool(
  child: z.infer<typeof SerializedRunState>,
  current: Agent<any, any>,
  pendingKey: string,
  ownersByRequest: ReadonlyMap<string, Set<Agent<any, any>>>,
  parent: RunContext<any> | undefined,
  parentAgents?: ParentApprovalOwners,
  resolvedTool?: FunctionTool<any>,
) {
  const calls = child.lastProcessedResponse?.functions.filter(
    ({ toolCall, tool }) => {
      const key = getSerializedFunctionToolStateKey(toolCall, tool);
      if (!key) return false;
      const id = getPendingAgentToolRunKey(key, toolCall.callId);
      if ((child.pendingAgentToolRunAliases[id] ?? id) === pendingKey)
        return true;
      // Older checkpoints can store the qualified display name instead.
      if (schemaVersionSupportsV116State(child.$schemaVersion)) return false;
      const legacy = getFunctionToolLegacyStateKeyFromStateKey(key);
      return (
        !!legacy &&
        getPendingAgentToolRunKey(legacy, toolCall.callId) === pendingKey
      );
    },
  );
  const call = calls?.[0];
  if (
    !call ||
    calls.some((other) => other !== call && !samePendingInvocation(call, other))
  )
    return;
  const key = getSerializedFunctionToolStateKey(call.toolCall, call.tool);
  const next = SerializedRunState.safeParse(
    readChildSnapshot(child.pendingAgentToolRuns[pendingKey]),
  ).data;
  if (!next) return;
  // Search can return an already configured tool. Only use the actual
  // selection after replay, never a same-key alias during route discovery.
  const searched = mayHaveSearchedOwner(child, call.toolCall.callId);
  if (searched && !resolvedTool) return;
  const searchedTool = searched ? resolvedTool : undefined;
  const registrations = agentToolRegistrations(current, key, searchedTool);
  // A replayed search selects a live binding, not the historical owner.
  // Other aliases for the same name can share its completed call and route.
  if (searchedTool && parentAgents) {
    const source = getAgentToolSourceAgent(searchedTool);
    for (const candidate of parentAgents.byIdentity.values()) {
      if (candidate.name === source?.name) registrations.add(candidate);
    }
  }
  // A unique static binding and its saved route can identify the source
  // even if the parent context was replaced or the child used its own.
  const needsSourceEvidence = !!searchedTool || registrations.size > 1;
  const matches: {
    source: Agent<any, any>;
    current: Agent<any, any>;
    route?: ReturnType<typeof recordedHandoffRoute>;
  }[] = [];
  const id = next.currentAgent.identity ?? next.currentAgent.name;
  for (const source of registrations) {
    if (
      needsSourceEvidence &&
      parentAgents &&
      !matchesCompletedSource(source, next, child, parentAgents)
    )
      continue;
    const graph = buildAgentIdentityMap(source);
    if (ownersByRequest.size) {
      if (
        matchNestedRoute(
          source,
          next,
          graph,
          needsSourceEvidence
            ? (parentAgents?.independentOwners ?? ownersByRequest)
            : ownersByRequest,
          parent,
          true,
          registrations.size > 1,
        )
      )
        matches.push({ source, current: graph.byIdentity.get(id)! });
    } else {
      let route = recordedHandoffRoute(source, next, graph);
      // The next saved delegation can distinguish the recipient of a
      // transfer even before the parent's decisions have been imported.
      if (
        !route &&
        Object.keys(next.pendingAgentToolRuns).length &&
        matchNestedRoute(source, next, graph, ownersByRequest, parent, true)
      ) {
        route = new Map([[id, graph.byIdentity.get(id)!]]);
      }
      const target = route?.get(id);
      if (target) matches.push({ source, current: target, route });
    }
  }
  if (matches.length !== 1) return;
  const [{ source, current: recipient, route }] = matches;
  return {
    callIndex: child.lastProcessedResponse!.functions.indexOf(call),
    source,
    route,
    state: next,
    current: recipient,
  };
}

function restoreChildApprovalContext<TContext>(
  state: RunState<TContext, Agent<any, any>>,
  run: ToolRunFunction<TContext>,
  invocation: string,
  parentRequests: readonly RunToolApprovalItem[],
) {
  try {
    const serialized = state._pendingAgentToolRuns.get(invocation);
    const source = getAgentToolSourceAgent(run.tool);
    const config = getAgentToolHandoffConfig(run.tool);
    if (!serialized || !source || !config) return;
    const child = SerializedRunState.parse(readChildSnapshot(serialized));
    const input =
      state._retainedFunctionToolInput(state._currentAgent, run) ??
      prepareFunctionToolInput(run.tool, run.toolCall.arguments);
    if (input && !input.result.success) return;
    const restored = restoreRunContext(source, child, {
      ...config.resumeContext(
        state._context,
        input?.result.success ? input.result.value : undefined,
      ),
      parentRequests,
    });
    const agent = resolveSerializedAgent(child.currentAgent, restored.agentMap);
    return { agent, child, ...restored };
  } catch {
    // Leave unresolvable paths unverified. Resume still checks the live recipient.
    return;
  }
}

// Inspect only the fields needed for display. A pending snapshot cannot
// supply a parser or change the routing key used for approval.
const pendingMcpApproval = SerializedRunState.pick({
  mcpApprovalAgents: true,
  currentAgent: true,
  currentStep: true,
}).extend({
  lastProcessedResponse: serializedProcessedResponseSchema.pick({
    functions: true,
  }),
});

type PendingMcpRecipient = {
  recipient: McpToolBinding;
  strict: boolean;
  invocation: string;
};

function findPendingMcpRecipients(
  pendingStates: ReadonlyMap<string, string>,
  context: RunContext<any>,
  agent: Agent<any, any>,
  call: protocol.FunctionCallItem,
  key: string,
): PendingMcpRecipient[] {
  const binding = context._mcpApprovalCalls(agent)?.get(call.callId)?.binding;
  const matches: PendingMcpRecipient[] = [];
  for (const [invocation, serialized] of pendingStates) {
    const child = pendingMcpApproval.safeParse(readChildSnapshot(serialized));
    if (!child.success) continue;
    const { currentAgent, currentStep, lastProcessedResponse } = child.data;
    if (
      currentStep?.type !== 'next_step_interruption' ||
      !Array.isArray(currentStep.data.interruptions) ||
      !currentStep.data.interruptions.some(
        (item) =>
          item?.type === 'tool_approval_item' &&
          item.agent?.name === agent.name &&
          item.rawItem?.type === 'function_call' &&
          item.rawItem.callId === call.callId &&
          item.rawItem.arguments === call.arguments &&
          getFunctionToolStateKeyForCall(item.rawItem) ===
            getFunctionToolStateKeyForCall(call),
      )
    )
      continue;
    if (currentAgent.name !== agent.name) continue;
    // Sibling agents can share a name and call ID. The per-call binding
    // follows the approval across snapshots with different agent identities.
    const owner = currentAgent.identity ?? currentAgent.name;
    const savedCall = child.data.mcpApprovalAgents
      ?.find(({ agentIdentity }) => agentIdentity === owner)
      ?.calls.find(([id]) => id === call.callId);
    if (savedCall?.[1] !== binding) continue;
    for (const run of lastProcessedResponse.functions) {
      if (
        run.toolCall?.callId !== call.callId ||
        run.toolCall.arguments !== call.arguments ||
        getSerializedFunctionToolStateKey(run.toolCall, run.tool) !== key
      )
        continue;
      const recipient = savedMcpRecipient(run);
      if (recipient)
        matches.push({
          recipient,
          strict: run.tool?.strict === true,
          invocation,
        });
    }
  }
  return matches;
}

function getPendingAgentToolRuns<TContext>(
  state: RunState<TContext, Agent<any, any>>,
) {
  const selected = new Map<string, ToolRunFunction<TContext>>();
  for (const functionCall of state._lastProcessedResponse?.functions ?? []) {
    const stateKeys = getFunctionToolStateKeys(
      functionCall.tool,
      functionCall.availableFunctionTools ?? [functionCall.tool],
    );
    for (const stateKey of stateKeys) {
      const id = getPendingAgentToolRunKey(
        stateKey,
        functionCall.toolCall.callId,
      );
      const key = state._pendingAgentToolRunAliases.get(id) ?? id;
      if (state._pendingAgentToolRuns.has(key)) {
        const first = selected.get(key);
        if (first) {
          if (!samePendingInvocation(first, functionCall))
            throwCurrentResponseOwnershipError('ambiguous nested approval');
        } else {
          selected.set(key, functionCall);
        }
        break;
      }
    }
  }
  return selected;
}

function findNestedInterruptionFunctionToolStateKey(
  serializedPendingStates: Iterable<string>,
  interruption: RunToolApprovalItem,
): string | undefined {
  if (interruption.rawItem.type !== 'function_call') {
    return undefined;
  }

  const resolvedStateKeys = new Set<string>();
  for (const serializedState of serializedPendingStates) {
    const resolvedStateKey =
      getSerializedNestedInterruptionFunctionToolStateKey(
        serializedState,
        interruption.rawItem,
      );
    if (resolvedStateKey) {
      resolvedStateKeys.add(resolvedStateKey);
    }
  }
  if (resolvedStateKeys.size > 1) {
    throwAmbiguousFunctionCallId(
      interruption.agent,
      interruption.rawItem.callId,
      [...resolvedStateKeys],
    );
  }
  return resolvedStateKeys.values().next().value;
}

function getSerializedNestedInterruptionFunctionToolStateKey(
  serializedState: string,
  interruptionRawItem: protocol.FunctionCallItem,
): string | undefined {
  let nestedState: unknown;
  try {
    nestedState = JSON.parse(serializedState);
  } catch {
    return undefined;
  }
  if (!nestedState || typeof nestedState !== 'object') {
    return undefined;
  }

  const candidate = nestedState as {
    currentStep?: {
      type?: unknown;
      data?: { interruptions?: unknown };
    };
    lastProcessedResponse?: {
      functions?: unknown;
    };
  };
  if (
    candidate.currentStep?.type !== 'next_step_interruption' ||
    !Array.isArray(candidate.currentStep.data?.interruptions) ||
    !candidate.currentStep.data.interruptions.some((value) => {
      if (!value || typeof value !== 'object') {
        return false;
      }
      const rawItem = (value as { rawItem?: unknown }).rawItem;
      return (
        rawItem != null &&
        typeof rawItem === 'object' &&
        (rawItem as { type?: unknown }).type === 'function_call' &&
        (rawItem as { callId?: unknown }).callId ===
          interruptionRawItem.callId &&
        getFunctionToolStateKeyForCall(rawItem as protocol.FunctionCallItem) ===
          getFunctionToolStateKeyForCall(interruptionRawItem)
      );
    }) ||
    !Array.isArray(candidate.lastProcessedResponse?.functions)
  ) {
    return undefined;
  }

  const stateKeys = new Set<string>();
  for (const value of candidate.lastProcessedResponse.functions) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const functionCall = value as { toolCall?: unknown; tool?: unknown };
    if (
      !functionCall.toolCall ||
      typeof functionCall.toolCall !== 'object' ||
      (functionCall.toolCall as { callId?: unknown }).callId !==
        interruptionRawItem.callId
    ) {
      continue;
    }
    const stateKey = getFunctionToolStateKey(functionCall.tool);
    if (
      stateKey &&
      getFunctionToolStateKeyForResolvedCall(
        interruptionRawItem,
        functionCall.tool,
        stateKey,
      ) === stateKey
    ) {
      stateKeys.add(stateKey);
    }
  }
  if (stateKeys.size !== 1) {
    return undefined;
  }
  return stateKeys.values().next().value;
}

function restorePendingAgentToolRunAliases<TContext>(
  state: RunState<TContext, Agent<any, any>>,
  serializedAliases: Record<string, string>,
): void {
  const aliasEntries = Object.entries(serializedAliases);
  if (aliasEntries.length === 0) {
    return;
  }

  const validAliases = new Map<string, string>();
  for (const functionCall of state._lastProcessedResponse?.functions ?? []) {
    const [canonicalToolName, ...aliases] = getFunctionToolStateKeys(
      functionCall.tool,
      functionCall.availableFunctionTools ?? [functionCall.tool],
    );
    if (!canonicalToolName) {
      continue;
    }
    const callId = functionCall.toolCall.callId;
    const canonicalKey = `${canonicalToolName}:${callId}`;
    for (const alias of aliases) {
      validAliases.set(`${alias}:${callId}`, canonicalKey);
    }
  }

  for (const [aliasKey, canonicalKey] of aliasEntries) {
    if (
      validAliases.get(aliasKey) !== canonicalKey ||
      !state._pendingAgentToolRuns.has(canonicalKey)
    ) {
      throw new UserError(
        'Run state pending agent tool aliases do not match the reconstructed pending function calls.',
      );
    }
  }

  state._pendingAgentToolRunAliases = new Map(aliasEntries);
}

function migrateLegacyFunctionToolState<TContext>(
  state: RunState<TContext, Agent<any, any>>,
  schemaVersion: SupportedSchemaVersion,
  migrateApprovals: boolean,
  approvalContext: RunContext<TContext> = state._context,
  availableToolsByAgent: ReadonlyMap<
    Agent<any, any>,
    readonly Tool<TContext>[]
  > = new Map(),
): Set<string> {
  if (schemaVersionSupportsV116State(schemaVersion)) {
    return new Set();
  }

  const approvalCallsByLegacyKey = new Map<
    string,
    Map<Agent<any, any>, Map<string, Set<string>>>
  >();
  const approvalOwnersByLegacyKey = new Map<
    string,
    Map<Agent<any, any>, Set<string>>
  >();
  const addApprovalOwner = (
    legacyKey: string,
    agent: Agent<any, any>,
    canonicalKey: string,
  ) => {
    const ownersByAgent =
      approvalOwnersByLegacyKey.get(legacyKey) ??
      new Map<Agent<any, any>, Set<string>>();
    const ownerKeys = ownersByAgent.get(agent) ?? new Set<string>();
    ownerKeys.add(canonicalKey);
    ownersByAgent.set(agent, ownerKeys);
    approvalOwnersByLegacyKey.set(legacyKey, ownersByAgent);
  };
  const addApprovalCall = (
    legacyKey: string,
    agent: Agent<any, any>,
    canonicalKey: string,
    callId: string,
  ) => {
    addApprovalOwner(legacyKey, agent, canonicalKey);
    const callsByAgent =
      approvalCallsByLegacyKey.get(legacyKey) ??
      new Map<Agent<any, any>, Map<string, Set<string>>>();
    const callsByCanonicalKey =
      callsByAgent.get(agent) ?? new Map<string, Set<string>>();
    const callIds = callsByCanonicalKey.get(canonicalKey) ?? new Set<string>();
    callIds.add(callId);
    callsByCanonicalKey.set(canonicalKey, callIds);
    callsByAgent.set(agent, callsByCanonicalKey);
    approvalCallsByLegacyKey.set(legacyKey, callsByAgent);
  };
  for (const [agent, availableTools] of availableToolsByAgent) {
    for (const tool of availableTools) {
      if (tool.type !== 'function') {
        continue;
      }
      const canonicalKey = getFunctionToolStateKey(tool);
      const legacyKey = getFunctionToolQualifiedName(tool) ?? tool.name;
      if (!canonicalKey || canonicalKey === legacyKey) {
        continue;
      }
      addApprovalOwner(legacyKey, agent, canonicalKey);
    }
  }

  for (const functionCall of state._lastProcessedResponse?.functions ?? []) {
    const canonicalKey = getFunctionToolStateKey(functionCall.tool);
    const legacyKey =
      getFunctionToolQualifiedName(functionCall.tool) ?? functionCall.tool.name;
    if (!canonicalKey || canonicalKey === legacyKey) {
      continue;
    }
    const callId = functionCall.toolCall.callId;
    const pendingState = state.getPendingAgentToolRun(legacyKey, callId);
    if (pendingState !== undefined) {
      state.setPendingAgentToolRun(canonicalKey, callId, pendingState, [
        legacyKey,
      ]);
    }
    if (!migrateApprovals) {
      continue;
    }
    addApprovalCall(legacyKey, state._currentAgent, canonicalKey, callId);
  }

  if (state._currentStep?.type === 'next_step_interruption') {
    for (const interruption of state._currentStep.data.interruptions) {
      if (
        interruption.rawItem.type !== 'function_call' ||
        !interruption.functionToolStateKey
      ) {
        continue;
      }
      const legacyKey = getFunctionToolLegacyStateKeyFromStateKey(
        interruption.functionToolStateKey,
      );
      if (!legacyKey) {
        continue;
      }
      addApprovalCall(
        legacyKey,
        interruption.agent,
        interruption.functionToolStateKey,
        interruption.rawItem.callId,
      );
    }
  }

  if (migrateApprovals) {
    for (const [legacyKey, ownersByAgent] of approvalOwnersByLegacyKey) {
      const ownerEntries = [...ownersByAgent].flatMap(
        ([agent, canonicalKeys]) =>
          [...canonicalKeys].map((canonicalKey) => ({ agent, canonicalKey })),
      );
      if (ownerEntries.length !== 1) {
        continue;
      }
      const [{ agent, canonicalKey }] = ownerEntries;
      approvalContext._migrateToolApproval(
        agent,
        legacyKey,
        canonicalKey,
        [],
        true,
      );
    }
  }

  for (const [legacyKey, callsByAgent] of approvalCallsByLegacyKey) {
    const callOwners = new Map<string, number>();
    for (const callsByCanonicalKey of callsByAgent.values()) {
      for (const callIds of callsByCanonicalKey.values()) {
        for (const callId of callIds) {
          callOwners.set(callId, (callOwners.get(callId) ?? 0) + 1);
        }
      }
    }
    for (const [agent, callsByCanonicalKey] of callsByAgent) {
      for (const [canonicalKey, callIds] of callsByCanonicalKey) {
        for (const callId of callIds) {
          const remainingOwners = (callOwners.get(callId) ?? 1) - 1;
          callOwners.set(callId, remainingOwners);
          approvalContext._migrateToolApproval(
            agent,
            legacyKey,
            canonicalKey,
            [callId],
            false,
            remainingOwners > 0,
          );
        }
      }
    }
  }
  return new Set(approvalOwnersByLegacyKey.keys());
}

type DeserializeProcessedResponseOptions<TContext> = {
  previousActions?: ProcessedResponse<TContext>;
  executionTools?: Tool<TContext>[];
  executionHandoffs?: Handoff<any, any>[];
  executionFunctionToolsByCallId?: Map<string, FunctionTool<TContext>>;
  allowSerializedExecutionToolPlaceholder?: boolean;
};

async function unavailableHistoryToolInvoke(): Promise<never> {
  throw new UserError(
    'Original function tool is unavailable; restore its configuration or start a new run.',
  );
}

/** @internal A callback needs the configured tool that produced its retained result. */
export function hasResumableCallbackTool<TContext>(
  run: ToolRunFunction<TContext>,
): boolean {
  return (
    run.tool.invoke !== unavailableHistoryToolInvoke &&
    matchesFunctionToolRecipient(run.mcpToolBinding ?? null, run.tool)
  );
}

/**
 * @internal
 */
function unresolvedFunctionTool<TContext>(
  call: protocol.FunctionCallItem,
  serialized: { name?: string; deferLoading?: boolean },
): FunctionTool<TContext> {
  const name = serialized.name ?? call.name;
  // This placeholder preserves history/rejection identity and can never execute.
  return {
    type: 'function',
    name,
    description: '',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    strict: true,
    deferLoading: serialized.deferLoading,
    ...(call.namespace && call.namespace !== name
      ? { [FUNCTION_TOOL_NAMESPACE]: call.namespace }
      : {}),
    needsApproval: async () => true,
    isEnabled: async () => false,
    invoke: unavailableHistoryToolInvoke,
  };
}

function hostedMcpToolsByLabel(allTools: Tool<any>[]) {
  return new Map(
    allTools
      .filter(
        (tool): tool is HostedMCPTool =>
          tool.type === 'hosted_tool' &&
          tool.name === 'hosted_mcp' &&
          tool.providerData?.type === 'mcp',
      )
      .map((tool) => [tool.providerData.server_label, tool]),
  );
}

async function deserializeProcessedResponse<TContext = UnknownContext>(
  agentMap: Map<string, Agent<any, any>>,
  state: RunState<TContext, Agent<any, any>>,
  serializedProcessedResponse: z.infer<
    typeof serializedProcessedResponseSchema
  >,
  options: DeserializeProcessedResponseOptions<TContext> = {},
): Promise<ProcessedResponse<TContext>> {
  const currentAgent = state._currentAgent;
  const allTools = options.executionTools
    ? options.executionTools
    : [
        ...((await currentAgent.getAllTools(
          state._context,
          undefined,
          state,
        )) as Tool<TContext>[]),
        ...(await getEnabledToolSearchRuntimeTools(state, currentAgent)),
      ];
  const baseAgentTools = currentAgent.tools as Tool<TContext>[];
  const allowSerializedExecutionToolPlaceholder =
    options.allowSerializedExecutionToolPlaceholder ?? true;
  const tools = buildFunctionToolLookupMap(
    allTools.filter((tool) => tool.type === 'function'),
  );
  const computerTools = new Map(
    allTools
      .filter((tool) => tool.type === 'computer')
      .map((tool) => [tool.name, tool] as const),
  );
  const resolveComputerTool = (toolName: string) => {
    const exactMatch = computerTools.get(toolName);
    if (exactMatch) {
      return exactMatch;
    }

    if (toolName === 'computer') {
      return computerTools.get('computer_use_preview');
    }

    if (toolName === 'computer_use_preview') {
      return computerTools.get('computer');
    }

    return undefined;
  };
  const mcpTools = hostedMcpToolsByLabel(allTools);
  const enabledHandoffs = options.executionHandoffs
    ? options.executionHandoffs
    : await currentAgent.getEnabledHandoffs(state._context);
  const handoffs = new Map(
    enabledHandoffs.map((entry) => [entry.toolName, entry]),
  );

  const result = {
    newItems: serializedProcessedResponse.newItems.map((item) =>
      deserializeItem(item, agentMap),
    ),
    toolsUsed: serializedProcessedResponse.toolsUsed,
    handoffs: serializedProcessedResponse.handoffs.map((serializedHandoff) => {
      const toolName = serializedHandoff.handoff.toolName;
      const resolvedHandoff = handoffs.get(toolName);
      const serializedTargetAgent = serializedHandoff.targetAgent
        ? resolveSerializedAgent(serializedHandoff.targetAgent, agentMap)
        : undefined;
      const targetMatches = serializedTargetAgent
        ? resolvedHandoff?.agent === serializedTargetAgent
        : resolvedHandoff?.agentName === serializedHandoff.handoff.agentName;
      if (!resolvedHandoff || !targetMatches) {
        throw new UserError(`Handoff ${toolName} not found`);
      }
      ensureToolCallerAllowed(
        serializedHandoff.toolCall as protocol.FunctionCallItem,
        undefined,
        resolvedHandoff.toolName,
        currentAgent,
      );

      return {
        toolCall: serializedHandoff.toolCall,
        handoff: resolvedHandoff,
      };
    }),
    functions: await Promise.all(
      serializedProcessedResponse.functions.map(async (functionCall) => {
        const toolIdentity =
          getToolCallDisplayName(functionCall.toolCall) ??
          functionCall.tool.name;
        const exactRuntimeTool = options.executionFunctionToolsByCallId?.get(
          functionCall.toolCall.callId,
        );
        if (
          exactRuntimeTool &&
          !getFunctionToolStateKeyForResolvedCall(
            functionCall.toolCall as protocol.FunctionCallItem,
            exactRuntimeTool,
          )
        ) {
          throwAmbiguousFunctionCallId(
            currentAgent,
            functionCall.toolCall.callId,
            [
              getFunctionToolStateKey(exactRuntimeTool) ??
                exactRuntimeTool.name,
              getFunctionToolStateKeyForCall(
                functionCall.toolCall as protocol.FunctionCallItem,
              ) ?? functionCall.tool.name,
            ],
          );
        }
        // Missing provenance must survive every rewrite, including sandbox rebinding.
        const mcpToolBinding =
          functionCall.mcpToolBinding === undefined
            ? ('unknown' as const)
            : functionCall.mcpToolBinding;
        const resolvedTool =
          exactRuntimeTool ??
          resolveFunctionToolCall(functionCall.toolCall, tools) ??
          getSerializedFunctionToolPlaceholder({
            agent: currentAgent,
            baseAgentTools,
            serializedTool: functionCall.tool,
            toolCall: functionCall.toolCall,
            toolIdentity,
            allowSerializedExecutionToolPlaceholder,
          }) ??
          (mcpToolBinding !== null ||
          state._completedToolInvocations
            .get(currentAgent)
            ?.has(functionCall.toolCall.callId)
            ? unresolvedFunctionTool(functionCall.toolCall, functionCall.tool)
            : undefined);
        if (!resolvedTool) {
          throw new UserError(`Tool ${toolIdentity} not found`);
        }

        ensureToolCallerAllowed(
          functionCall.toolCall as protocol.FunctionCallItem,
          resolvedTool.allowedCallers,
          getFunctionToolQualifiedName(resolvedTool) ?? resolvedTool.name,
          currentAgent,
        );

        return createToolRunFunction({
          toolCall: functionCall.toolCall,
          tool: resolvedTool,
          availableFunctionTools: [
            ...new Set([...tools.values(), resolvedTool]),
          ],
          preserveToolOnExecutionRehydration: Boolean(exactRuntimeTool),
          mcpToolBinding,
        });
      }),
    ),
    functionToolsNotFound:
      serializedProcessedResponse.functionToolsNotFound ?? [],
    computerActions: serializedProcessedResponse.computerActions.map(
      (computerAction) => {
        const toolName = computerAction.computer.name;
        const computerTool =
          resolveComputerTool(toolName) ??
          getSerializedComputerToolPlaceholder({
            agent: currentAgent,
            baseAgentTools,
            serializedTool: computerAction.computer,
            toolName,
            allowSerializedExecutionToolPlaceholder,
          });
        if (!computerTool) {
          throw new UserError(`Computer tool ${toolName} not found`);
        }

        return {
          toolCall: computerAction.toolCall,
          computer: computerTool,
        };
      },
    ),
    shellActions: (serializedProcessedResponse.shellActions ?? []).map(
      (shellAction, index) => {
        const previous = options.previousActions?.shellActions[index];
        if (previous) return rebindNativeAction(previous, state, allTools);
        const toolName = shellAction.shell.name;
        const shellTool =
          selectNativeTool(allTools, 'shell', toolName) ??
          getSerializedShellToolPlaceholder({
            agent: currentAgent,
            baseAgentTools,
            serializedTool: shellAction.shell,
            toolName,
            allowSerializedExecutionToolPlaceholder,
          });
        if (!shellTool) {
          throw new UserError(`Shell tool ${toolName} not found`);
        }

        ensureToolCallerAllowed(
          shellAction.toolCall as protocol.ShellCallItem,
          shellTool.allowedCallers,
          shellTool.name,
          currentAgent,
        );

        return bindNativeAction(
          { toolCall: shellAction.toolCall, shell: shellTool },
          currentAgent,
          toolName,
        );
      },
    ),
    applyPatchActions: (
      serializedProcessedResponse.applyPatchActions ?? []
    ).map((applyPatchAction, index) => {
      const previous = options.previousActions?.applyPatchActions[index];
      if (previous) return rebindNativeAction(previous, state, allTools);
      const toolName = applyPatchAction.applyPatch.name;
      const applyPatchTool =
        selectNativeTool(allTools, 'apply_patch', toolName) ??
        getSerializedApplyPatchToolPlaceholder({
          agent: currentAgent,
          baseAgentTools,
          serializedTool: applyPatchAction.applyPatch,
          toolName,
          allowSerializedExecutionToolPlaceholder,
        });
      if (!applyPatchTool) {
        throw new UserError(`Apply patch tool ${toolName} not found`);
      }

      ensureToolCallerAllowed(
        applyPatchAction.toolCall as protocol.ApplyPatchCallItem,
        applyPatchTool.allowedCallers,
        applyPatchTool.name,
        currentAgent,
      );

      return bindNativeAction(
        { toolCall: applyPatchAction.toolCall, applyPatch: applyPatchTool },
        currentAgent,
        toolName,
      );
    }),
    mcpApprovalRequests: (
      serializedProcessedResponse.mcpApprovalRequests ?? []
    ).flatMap((approvalRequest) => {
      const rawItem = approvalRequest.requestItem
        .rawItem as unknown as protocol.HostedToolCallItem;
      const rawServerLabel = rawItem.providerData?.server_label;
      const serializedServerLabel =
        approvalRequest.mcpTool.providerData.server_label;
      const serverLabel =
        typeof rawServerLabel === 'string'
          ? rawServerLabel
          : typeof serializedServerLabel === 'string'
            ? serializedServerLabel
            : undefined;
      if (!serverLabel) {
        throw new UserError('MCP approval request is missing a server label');
      }

      const mcpTool = mcpTools.get(serverLabel);
      if (!mcpTool) {
        // A partial turn keeps answered requests in the plan. A decision alone
        // cannot replace the server until its response is committed to history.
        const callId = getToolInvocationCallId(rawItem);
        if (
          callId &&
          state._preflightToolInvocation(
            currentAgent,
            callId,
            getToolInvocationFingerprint(rawItem.name, rawItem),
          )
        ) {
          return [];
        }
        throw new UserError(`MCP tool ${serverLabel} not found`);
      }

      ensureToolCallerAllowed(
        rawItem,
        mcpTool.providerData.allowed_callers,
        serverLabel,
        currentAgent,
      );

      return {
        requestItem: new RunToolApprovalItem(rawItem, currentAgent),
        mcpTool,
      };
    }),
  };

  return {
    ...result,
    hasToolsOrApprovalsToRun(): boolean {
      return (
        result.handoffs.length > 0 ||
        result.functions.length > 0 ||
        result.functionToolsNotFound.length > 0 ||
        result.mcpApprovalRequests.length > 0 ||
        result.computerActions.length > 0 ||
        result.shellActions.length > 0 ||
        result.applyPatchActions.length > 0
      );
    },
  };
}

async function getEnabledToolSearchRuntimeTools<TContext>(
  state: RunState<TContext, Agent<any, any>>,
  agent: Agent<any, any>,
): Promise<Tool<TContext>[]> {
  return filterEnabledToolSearchRuntimeTools({
    runtimeTools: state.getToolSearchRuntimeTools(agent),
    runContext: state._context,
    agent,
  });
}
