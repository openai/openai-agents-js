import { z } from 'zod';
import { getFunctionToolApprovalInput } from './utils/functionToolApproval';
import { randomUUID } from '@openai/agents-core/_shims';
import { Agent, type ToolUseBehavior } from './agent';
import { getHandoff, type Handoff } from './handoff';
import { hasToolStartHooks } from './lifecycle';
import { getPublicAgent } from './agentToolConfiguration';
import {
  failedAgentToolStates,
  pendingAgentToolSessions,
  saveComputerCheckpoint,
  restoreComputerCheckpoint,
  getAgentToolHandoffConfig,
  preparedAgentToolResumes,
  declinedChildResumes,
  deferredAgentToolResumes,
  preparedWorkspaceChecks,
  awaitingParentInput,
  deferredChildWorkspaces,
  getAgentToolSourceAgent,
} from './agentToolSourceRegistry';
import {
  checkpointChecksum,
  checkpointIdentities,
  memoryCheckpointKeys,
  MemoryCheckpointError,
  memoryOwnerRoutes,
  routeSource,
  type AgentIdentityMap,
} from './runStateIdentity';
import { getToolSearchAgentName } from './runner/toolSearchAttribution';
import { rehydrateLegacyCompactionRunItems } from './runStateLegacyCompaction';
export { buildAgentIdentityMap } from './runStateIdentity';
import {
  RunMessageOutputItem,
  RunInputItem,
  RunItem,
  RunToolApprovalItem,
  RunToolCallItem,
  RunToolCallOutputItem,
  RunToolSearchCallItem,
  RunToolSearchOutputItem,
  RunReasoningItem,
  RunCompactionItem,
  RunHandoffCallItem,
  RunHandoffOutputItem,
} from './items';
import type { ModelResponse, ModelSettings } from './model';
import { RunContext } from './runContext';
import {
  extractOutputItemsFromRunItems,
  getTurnInput,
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
} from './runner/currentTurnFunctionOutputs';
import { AgentToolUseTracker } from './runner/toolUseTracker';
import { nextStepSchema, NextStep } from './runner/steps';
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
  hasInspectableFunctionToolArguments,
  ShellTool,
  ApplyPatchTool,
  Tool,
  runnerApprovalPolicy,
} from './tool';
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
  isMcpToolApprovalRequiredPerCall,
  matchesFunctionToolRecipient,
  getHostedMcpApprovalRequestIdentity,
  getHostedMcpApprovalRequestKey,
  getHostedMcpApprovalStateKey,
  getToolCallName,
  getToolCallNamespace,
  getToolCallDisplayName,
  resolveFunctionToolCall,
} from './toolIdentity';
import {
  getToolSearchExecution,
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
import { isSandboxAgent } from './sandbox/runtime/agentKeys';
import { ensureToolCallerAllowed } from './runner/toolCaller';
import {
  getSerializedApplyPatchToolPlaceholder,
  getSerializedComputerToolPlaceholder,
  getSerializedFunctionToolPlaceholder,
  getSerializedShellToolPlaceholder,
  isSerializedExecutionToolPlaceholder,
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
  getToolInvocationFingerprint,
  getToolInvocationNameFromFingerprint,
  type LocalToolCall,
} from './toolInvocation';
import {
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
 * - 1.27: Protects local MCP approvals, opted-in handoff checks and same-name memory workers.
 */
export const CURRENT_SCHEMA_VERSION = '1.27' as const;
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
  CURRENT_SCHEMA_VERSION,
] as const;
type SupportedSchemaVersion = (typeof SUPPORTED_SCHEMA_VERSIONS)[number];

// Keep the public toJSON() result assignable to existing consumers that
// exhaustively handle every version through 1.26.
type CompatibleRunStateJSON = Omit<
  z.infer<typeof SerializedRunState>,
  '$schemaVersion' | 'mcpApprovalAgents' | 'requiresHandoffInputGuardrails'
> & { $schemaVersion: Exclude<SupportedSchemaVersion, '1.27'> };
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
    schemaVersion === CURRENT_SCHEMA_VERSION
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
  sessionId: z.string().min(1),
  alreadyPersistedCount: z.number().int().min(0),
  persistedItemCount: z.number().int().min(1),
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
  | 'sessionId'
  | 'alreadyPersistedCount'
  | 'persistedItemCount'
  | 'reasoningItemIdPolicy'
>;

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
  if (ownedItems.length === 0) {
    throw new UserError(
      'RunState pending Session write does not own a persistable generated item.',
    );
  }
  const inputPrefix =
    state._currentTurnSessionHistoryTransactionInputItems ?? [];
  if (
    (inputPrefix.length > 0 &&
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
  contextOverride?: RunContext<TContext>;
  deferCallerApprovals?: boolean;
  prepareLocalInput?: boolean;
  memoryRoot?: Agent<any, any>;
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

function inferCompletedToolInvocations(generatedItems: readonly RunItem[]): {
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

function validateToolInvocationCompletionEvidence(
  agent: Agent<any, any>,
  callId: string,
  evidence: ToolInvocationCompletionEvidence,
): string {
  const [callItem, outputItem] = evidence.items;
  const toolName = getToolInvocationNameFromFingerprint(evidence.fingerprint);
  let toolCall: LocalToolCall | protocol.HostedToolCallItem;
  let expectedToolName: string | undefined;
  let evidenceCallId: string | undefined;
  let correlated = false;

  if (callItem instanceof RunHandoffCallItem) {
    toolCall = callItem.rawItem;
    expectedToolName = getHandoffToolInvocationName(toolCall.name);
    evidenceCallId = toolCall.callId;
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
        { id?: unknown; name?: unknown } | undefined;
      const hostedToolName =
        typeof providerData?.name === 'string'
          ? providerData.name
          : callItem instanceof RunToolApprovalItem
            ? callItem.name
            : undefined;
      expectedToolName = hostedToolName
        ? getHostedMcpApprovalToolName(hostedToolName, toolCall)
        : undefined;
      evidenceCallId =
        typeof providerData?.id === 'string'
          ? providerData.id
          : getToolInvocationCallId(toolCall);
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
      evidenceCallId = getToolInvocationCallId(toolCall);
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
    evidenceCallId !== callId ||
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

function validateGeneratedHistoryForCompletionEvidence(
  generatedItems: readonly RunItem[],
  agent: Agent<any, any>,
  callId: string,
  evidence: ToolInvocationCompletionEvidence,
): void {
  const outputItems = generatedItems.filter(
    (item) => getCompletionOutputCallId(item, agent) === callId,
  );
  for (const outputItem of outputItems) {
    if (
      !findToolInvocationCompletionEvidence(
        agent,
        callId,
        evidence.fingerprint,
        outputItem,
        [evidence.items[0], ...generatedItems],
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
  const serializedCompleted = state._completedToolInvocations;
  const inferred = inferCompletedToolInvocations(generatedItems);
  const inferredCompleted = inferred.completed;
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
        generatedItems,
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

  for (const [agent, invocations] of inferredCompleted) {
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
  defaultApprovalCallId: z.string().optional(),
  defaultExclusions: z.array(z.string()).optional(),
  heldApprovals: z
    .array(
      z.object({
        callId: z.string(),
        owners: z
          .array(
            z.object({
              path: z.string(),
              standing: z.boolean().optional(),
              vetoRevision: z.string().optional(),
              rejected: z.boolean().optional(),
              message: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  deferredDefault: z
    .object({
      callId: z.string(),
      vetoRevision: z.string().optional(),
      receivers: z.array(z.string()).optional(),
    })
    .optional(),
  beforeAdmission: z
    .object({
      pending: z.array(z.string()),
      vetoRevision: z.string().optional(),
      decision: z.boolean().optional(),
      origin: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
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
        approvals: z.record(z.string(), approvalRecordSchema),
      }),
    )
    .optional(),
});

// Check the serialized, credential-redacted workspaces and pending approvals
// together. Each child can use an older schema and has its own agent graph,
// so the parent binds the entire pending snapshot to its canonical call key.
function memoryOwnershipChecksum(
  state: z.infer<typeof SerializedRunState>,
): string {
  return checkpointChecksum([
    state.memoryAgentIdentitiesV1?.targets,
    state.context.approvals,
    state.context.functionApprovals,
    state.context.legacyFunctionApprovals,
    state.context.approvalInvocations,
    state.context.hostedMcpApprovals,
    state.currentStep,
    state.lastProcessedResponse,
    state.currentResponseGeneratedItemOwnership,
    state.pendingAgentToolRuns,
    state.pendingAgentToolRunAliases,
    state.sandbox,
  ]);
}

// Rediscover a prepared turn using the ordinary restore path. Only
// child turns prepared before parent callbacks need a second admission.
type WorkspaceDiscovery = (caller: RunContext<any>) => Promise<{
  tools: Tool<any>[];
  handoffs: Handoff<any, any>[];
  finish(): Promise<unknown>;
}>;
const preparedChildResponses = new WeakMap<
  object,
  { discover?: WorkspaceDiscovery; finish?: () => Promise<unknown> }
>();
const executionOnlyCalls = new WeakSet<object>();
// A sandbox capability can supply a delegate only after the workspace is bound.
// Its non-executable placeholder must keep the saved route across another save.
const pendingCapabilityOwners = new WeakMap<object, Agent<any, any>>();

function memoryToolOwner(tool: FunctionTool<any>) {
  return routeSource(tool) ?? pendingCapabilityOwners.get(tool);
}

// Resolve the actual source chosen by tool discovery. A shared tool name can
// select a different worker after reordering or changing the run context.
function memoryToolTargets(
  functions: ToolRunFunction<any>[] | undefined,
  identities: AgentIdentityMap,
  completed: ReadonlyMap<string, unknown> | undefined,
): [string, string][] {
  const targets: [string, string][] = [];
  for (const { tool, toolCall } of functions ?? []) {
    // Completed sibling calls keep their output if a conditional tool disappears.
    if (completed?.has(toolCall.callId)) continue;
    const owner = memoryToolOwner(tool);
    const route = owner && identities.memoryOwners?.get(owner);
    if (route) targets.push([toolCall.callId, route]);
  }
  return targets;
}

function checkMemoryToolTargets(
  expected: [string, string][],
  functions: ToolRunFunction<any>[] | undefined,
  identities: AgentIdentityMap,
  completed: ReadonlyMap<string, unknown> | undefined,
): void {
  if (
    JSON.stringify(expected) !==
    JSON.stringify(memoryToolTargets(functions, identities, completed))
  ) {
    throw new MemoryCheckpointError(
      'Cannot resume a sandbox memory call with a different agent tool target.',
    );
  }
}

export const SerializedRunState = z.object({
  memoryAgentIdentitiesV1: z
    .object({
      keys: z.array(z.string()),
      routes: z.array(z.string()),
      inherited: z.literal(true).optional(),
      ownership: z.string(),
      targets: z.array(z.tuple([z.string(), z.string()])),
      current: serializedAgentSchema,
    })
    .optional(),
  $schemaVersion,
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
    functionApprovals: functionApprovalsSchema.optional(),
    legacyFunctionApprovals: z
      .record(z.string(), approvalRecordSchema)
      .optional(),
    approvalInvocations: z
      .array(
        z.object({
          agentIdentity: z.string(),
          invocations: z.record(z.string(), z.string()),
          approvals: z.record(z.string(), approvalRecordSchema),
        }),
      )
      .optional(),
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
  computerOwner: z.string().min(1).optional(),
  pendingLegacyCompactionSessionItems: z.array(protocol.ModelItem).optional(),
  conversationId: z.string().optional(),
  previousResponseId: z.string().optional(),
  reasoningItemIdPolicy: z.enum(['preserve', 'omit']).optional(),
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

// Local MCP approvals share this version. Only descend into a pending run
// for a handoff guardrail or a protected memory checkpoint.
function requiresChildPreflight(serialized: string): boolean {
  const child = readChildSnapshot(serialized);
  if (child?.$schemaVersion !== CURRENT_SCHEMA_VERSION) return false;
  const {
    requiresHandoffInputGuardrails,
    pendingAgentToolRuns,
    memoryAgentIdentitiesV1,
  } = childRequirements.parse(child);
  return (
    requiresHandoffInputGuardrails === true ||
    memoryAgentIdentitiesV1 !== undefined ||
    Object.values(pendingAgentToolRuns).some(requiresChildPreflight)
  );
}

// Bind cleanup to the saved turn and actual child calls, independently
// of the decisions a caller may add while this interruption is pending.
function computerCheckpointSignature(
  state: z.infer<typeof SerializedRunState>,
) {
  return checkpointChecksum([
    state.originalInput,
    state.currentAgent,
    state.currentTurn,
    state.lastProcessedResponse,
    state.pendingAgentToolRuns,
  ]);
}

const childRequirements = SerializedRunState.pick({
  currentAgent: true,
  lastProcessedResponse: true,
  currentStep: true,
  memoryAgentIdentitiesV1: true,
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

// A snapshot of a repeated child request only identifies its invocation
// within the interruption list that issued it. Never reassign it to the
// remaining child when a peer has already finished.
const repeatedChildRequests = new WeakSet<RunToolApprovalItem>();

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

  return new RunToolApprovalItem(
    rawItem,
    interruption.agent,
    interruption.toolName,
    interruption.functionToolStateKey,
  );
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

  #assertCheckpointUsable(): void {
    if (failedAgentToolStates.has(this)) {
      throw new UserError(
        'A child checkpoint failed after execution advanced. Saving or resuming this state could repeat a tool call. Reconcile completed actions before starting a new run.',
      );
    }
    if (this._checkingHandoffInput) {
      throw new UserError(
        'Cannot save or resume a handoff in progress. Wait for the input guardrails to settle.',
      );
    }
  }

  #runnerBuildsInput = false;

  /** @internal */
  async _assertHandoffGuardrails(
    enabled: boolean,
    runnerBuildsInput = false,
  ): Promise<void> {
    this.#runnerBuildsInput = runnerBuildsInput;
    awaitingParentInput.delete(this);
    this.#assertCheckpointUsable();
    // Freeze application data only for the duration of this attempt.
    const data = this.#callerData();
    if (data) Object.assign(this._context, data);
    this._context._syncCallerApprovals();
    this._assertMemoryOwners();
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
    this.#parentPolicies = new WeakMap();
    this.#unadmittedChildren.clear();
    await this._assertPendingChildGuardrails(
      this._lastProcessedResponse?.functions,
    );
  }

  /** @internal A restored workspace can change even a concrete delegate. */
  _hasProtectedActions(): boolean {
    return Boolean(
      this.#memoryOwners?.size &&
      this._lastProcessedResponse?.hasToolsOrApprovalsToRun(),
    );
  }

  /** @internal A nested run can count its parent as a non-root memory worker. */
  _hasPreparedMemoryCalls(): boolean {
    return (
      this._hasProtectedActions() ||
      Boolean(
        this._lastProcessedResponse?.functions.some((run) =>
          preparedAgentToolResumes.get(run)?.state._hasPreparedMemoryCalls(),
        ),
      )
    );
  }

  #preparedChildGuardrails?: () => void;

  /** @internal Isolate saved decisions until the actual recipients are known. */
  _pendingCallerContext?: {
    caller: RunContext<TContext>;
    mirroredVetoes: Set<symbol>;
    filtered?: boolean;
  };

  /** @internal Keep nested and public caller grants private until the turn succeeds. */
  _deferCallerApprovals(
    caller: RunContext<TContext>,
    savedInput: unknown,
    parent?: RunContext<TContext>,
    filtered = false,
  ): void {
    // Restore missing application input as part of a successful merge.
    // Only approval authority remains staged until recipient checks finish.
    if (caller.toolInput === undefined && savedInput !== undefined) {
      caller.toolInput = savedInput;
      const application = caller._applicationContext();
      if (application.toolInput === undefined)
        application.toolInput = savedInput;
    }
    this.#approvalPath =
      parent?._approvalPath ?? caller._approvalPath ?? this.#approvalPath;
    this.#approvalPeers =
      parent?._approvalPeers ?? caller._approvalPeers ?? this.#approvalPeers;
    this._pendingCallerContext = {
      caller,
      mirroredVetoes: new Set(),
      filtered,
    };
    this._context._followApprovalDecisions(caller, parent);
  }

  #callerData() {
    const pending = this._pendingCallerContext;
    if (!pending) return;
    const { context, usage, toolInput } = pending.caller;
    return { context, usage, toolInput };
  }

  // A parent can finish without invoking its child, or pause for its own
  // approval. Neither outcome admits the saved child's recipient.
  // Encode complete invocation paths so a relay can forward two requests
  // that share both an agent and a provider call ID. JSON string boundaries
  // keep colon-bearing keys and repeated segments unambiguous.
  #approvalPath = '';
  #approvalPeers: RunToolApprovalItem[] = [];
  #visiblePaths = new WeakMap<RunToolApprovalItem, string>();
  #requestPaths = new WeakMap<RunToolApprovalItem, string>();
  #unadmittedChildren = new Map<string, RunToolApprovalItem[]>();
  #interruptionSources = new WeakMap<
    RunToolApprovalItem,
    RunToolApprovalItem
  >();

  #sameApprovalTarget(a: RunToolApprovalItem, b: RunToolApprovalItem) {
    // Mirror RunContext's storage scopes. Functions have per-agent keys,
    // hosted MCP defaults include the server, and local actions such as
    // shell share their default across agents reached by a handoff.
    if (
      a.rawItem.type === 'function_call' ||
      b.rawItem.type === 'function_call'
    ) {
      return (
        a.agent === b.agent &&
        a.rawItem.type === b.rawItem.type &&
        a.functionToolStateKey === b.functionToolStateKey &&
        a.name === b.name
      );
    }
    const left = getHostedMcpApprovalRequestIdentity(a);
    const right = getHostedMcpApprovalRequestIdentity(b);
    if (left || right)
      return Boolean(
        left &&
        right &&
        getHostedMcpApprovalStateKey(left) ===
          getHostedMcpApprovalStateKey(right) &&
        a.name === b.name,
      );
    return RunContext._sameLocalApprovalName(a.name, b.name);
  }

  #sameRequest(a: RunToolApprovalItem, b: RunToolApprovalItem) {
    return (
      a.agent === b.agent &&
      this.#sameApprovalTarget(a, b) &&
      getToolInvocationCallId(a.rawItem) === getToolInvocationCallId(b.rawItem)
    );
  }

  #resolvedCallKey(toolCall: protocol.FunctionCallItem, tool: unknown) {
    // An unqualified call may have selected a deferred tool.
    const raw = getFunctionToolStateKeyForCall(toolCall);
    const declared = getToolCallNamespace(toolCall)
      ? raw
      : getFunctionToolStateKey(tool);
    return declared
      ? getFunctionToolStateKeyForResolvedCall(toolCall, tool, declared)
      : raw;
  }

  #checkChildOwnership(
    agent: Agent<any, any> | undefined,
    response:
      | ProcessedResponse<TContext>
      | z.infer<typeof childRequirements>['lastProcessedResponse'],
    nested: RunToolApprovalItem[],
  ): void {
    // A renewed delegate gate can hide a child's request. Compare every
    // pending descendant with the actual calls in this turn, regardless
    // of how many interruptions are currently visible.
    if (!response || !nested.length) return;
    for (const item of nested) {
      // Independent agents can still own separate exact requests even
      // when a local tool shares a standing default across those agents.
      if (item.agent !== agent) continue;
      const id = getToolInvocationCallId(item.rawItem);
      const conflict =
        item.rawItem.type === 'function_call'
          ? response.functions.some(
              ({ tool, toolCall }) =>
                toolCall.callId === id &&
                this.#resolvedCallKey(toolCall, tool) ===
                  item.functionToolStateKey,
            )
          : [
              ...response.computerActions,
              ...(response.shellActions ?? []),
              ...(response.applyPatchActions ?? []),
            ].some(
              ({ toolCall }) =>
                toolCall.type === item.rawItem.type &&
                getToolInvocationCallId(toolCall) === id,
            ) ||
            (response.mcpApprovalRequests ?? []).some(({ requestItem }) => {
              const child = getHostedMcpApprovalRequestIdentity(item);
              const direct = getHostedMcpApprovalRequestIdentity(requestItem);
              return (
                child &&
                direct &&
                getHostedMcpApprovalRequestKey(child) ===
                  getHostedMcpApprovalRequestKey(direct)
              );
            });
      if (conflict)
        throw new UserError(
          'Ambiguous parent and child approval. Restart with distinct call IDs or separate agent instances.',
        );
    }
  }

  /** @internal Ordinary relays can also carry grants for a protected ancestor. */
  _isolatesChildApprovals = false;

  #withholdChild(
    key: string,
    child: z.infer<typeof childRequirements>,
    sourceAgent: Agent<any, any>,
  ) {
    const requests: RunToolApprovalItem[] = [];
    const collect = (
      snapshot: z.infer<typeof childRequirements>,
      source: Agent<any, any>,
      path: string,
    ): RunToolApprovalItem[] => {
      if (snapshot.currentStep?.type !== 'next_step_interruption') return [];
      const visible: RunToolApprovalItem[] = [];
      const identities = checkpointIdentities(
        source,
        this._memoryRootFor(source),
      );
      for (const item of snapshot.currentStep.data.interruptions ?? []) {
        const request = itemSchema.parse(item);
        if (request.type !== 'tool_approval_item') continue;
        const agent = identities.byIdentity.get(
          request.agent.identity ?? request.agent.name,
        );
        if (agent)
          visible.push(
            new RunToolApprovalItem(
              request.rawItem,
              agent,
              request.toolName,
              request.functionToolStateKey,
            ),
          );
      }
      // A new approval higher in the call chain can temporarily hide
      // a descendant's original interruption. Its decision stays in
      // the enclosing context until the whole chain is admitted.
      requests.push(...visible);
      const firstDescendant = requests.length;
      const descendants = new Map<string, RunToolApprovalItem[]>();
      for (const [pending, value] of Object.entries(
        snapshot.pendingAgentToolRuns,
      )) {
        const nested = childRequirements.safeParse(
          readChildSnapshot(value),
        ).data;
        if (!nested) continue;
        const route = snapshot.memoryAgentIdentitiesV1?.targets.find(
          // Call IDs can contain colons. A suffix alone is ambiguous.
          ([id]) =>
            pending.endsWith(':' + id) &&
            getFunctionToolLegacyStateKeyFromStateKey(
              pending.slice(0, -id.length - 1),
            ) !== undefined,
        )?.[1];
        const target =
          route &&
          [...(identities.memoryOwners ?? [])].find(
            ([, role]) => role === route,
          )?.[0];
        descendants.set(
          pending,
          collect(nested, target || source, path + JSON.stringify(pending)),
        );
      }
      const current = identities.byIdentity.get(
        snapshot.currentAgent.identity ?? snapshot.currentAgent.name,
      );
      const ordered: RunToolApprovalItem[] = [];
      for (const { toolCall, tool } of snapshot.lastProcessedResponse
        ?.functions ?? []) {
        const name = this.#resolvedCallKey(toolCall, tool);
        const key =
          name && this.getPendingAgentToolRunKey(name, toolCall.callId);
        if (
          !key ||
          visible.some(
            (item) =>
              item.agent === current &&
              item.functionToolStateKey === name &&
              item.rawItem.type === 'function_call' &&
              item.rawItem.callId === toolCall.callId,
          )
        )
          continue;
        ordered.push(...(descendants.get(key) ?? []));
      }
      this.#checkChildOwnership(
        current,
        snapshot.lastProcessedResponse,
        requests.slice(firstDescendant),
      );
      for (const item of visible) {
        const position = ordered.findIndex((next) =>
          this.#sameRequest(item, next),
        );
        const nested =
          position < 0 ? undefined : ordered.splice(position, 1)[0];
        const origin = nested ? (this.#visiblePaths.get(nested) ?? path) : path;
        this.#visiblePaths.set(item, origin);
        this.#requestPaths.set(item, origin);
      }
      return visible;
    };
    const visible = collect(
      child,
      sourceAgent,
      this.#approvalPath + JSON.stringify(key),
    );
    // Only the direct child's visible requests have positions in our
    // interruption list. Hidden descendants are still withheld from peers.
    for (const item of requests)
      if (!visible.includes(item)) this.#visiblePaths.delete(item);

    if (requests.length) this.#unadmittedChildren.set(key, requests);
  }

  #pendingChildRun<T>(
    key: string,
    functions: ToolRunFunction<T>[] | undefined,
  ) {
    return functions?.find(({ tool, toolCall }) => {
      const owner = getFunctionToolStateKey(tool);
      return (
        owner && this.getPendingAgentToolRunKey(owner, toolCall.callId) === key
      );
    });
  }

  /** @internal Resolve the saved recipients before application discovery can
   * observe a standing grant or use one to select a different handler. */
  _stageChildApprovals(
    targets?: ReadonlyMap<string, Agent<any, any>>,
    supplied?: RunContext<TContext>,
  ): void {
    if (!this._pendingAgentToolRuns.size) return;
    for (const [key, serialized] of this._pendingAgentToolRuns) {
      const child = childRequirements.safeParse(
        readChildSnapshot(serialized),
      ).data;
      if (!child) continue;
      const owner =
        targets &&
        [...targets].find(
          ([id]) =>
            key.endsWith(':' + id) &&
            getFunctionToolLegacyStateKeyFromStateKey(
              key.slice(0, -id.length - 1),
            ) !== undefined,
        )?.[1];
      if (
        owner ||
        this.#memoryOwners?.size ||
        this._isolatesChildApprovals ||
        requiresChildPreflight(serialized)
      ) {
        const run = targets
          ? undefined
          : this.#pendingChildRun(key, this._lastProcessedResponse?.functions);
        const source = run && getAgentToolHandoffConfig(run.tool)?.sourceAgent;
        this.#withholdChild(key, child, owner ?? source ?? this._currentAgent);
      }
    }
    this.#stageApplicationContext(targets !== undefined, supplied);
  }

  #stageApplicationContext(loading = false, supplied?: RunContext<TContext>) {
    if (
      !this.#unadmittedChildren.size ||
      this._pendingCallerContext ||
      this._context._applicationContext() !== this._context
    )
      return;
    // During deserialization the context is already private. A live
    // resume must instead keep the application's original receiver for
    // policies and resources keyed by its identity, and fork the grants.
    const fork = this._context._cloneForRunStateDeserialization();
    const caller = loading ? fork : this._context;
    if (!loading) {
      // Held requests are routed to the private fork before the first
      // edit. Existing grants on a live or replacement caller belong to
      // that caller, even if another run used the same agent and call ID.
      this._context = fork;
    } else {
      for (const items of this.#unadmittedChildren.values())
        for (const item of items)
          caller._discardUnclaimedGrant(item, this._context, { supplied });
    }
    this._deferCallerApprovals(
      caller,
      this._context.toolInput,
      undefined,
      true,
    );
  }

  /** @internal A renewed parent approval may hide a decided child call. */
  _pendingToolDecisions() {
    return this.#unadmittedChildren.size
      ? [
          ...this.getInterruptions(),
          ...[...this.#unadmittedChildren.values()].flat(),
        ]
      : this.getInterruptions();
  }

  /** @internal Parent decisions and siblings cannot use another branch's
   * pending grants. Only the nested runner receives its saved decisions. */
  _toolApprovalContext(
    child?: ToolRunFunction<TContext>,
  ): RunContext<TContext> {
    if (!this.#unadmittedChildren.size) return this._context;
    const owner = child && getFunctionToolStateKey(child.tool);
    const key =
      owner &&
      child &&
      this.getPendingAgentToolRunKey(owner, child.toolCall.callId);
    const path = key ? this.#approvalPath + JSON.stringify(key) : undefined;
    this._context._syncCallerApprovals();
    const view = this._context._cloneForRunStateDeserialization({
      forAgentTool: true,
    });
    const withheld = [...this.#unadmittedChildren].flatMap(
      ([pending, items]) => (pending === key ? [] : items),
    );
    view._shareApplicationContext(this._context);
    view._approvalPath = path;
    // Each relay can have just one pending child while two invocations
    // of the relay share the leaf caller. Only their common ancestor
    // can publish a standing decision once both children settle.
    if (path) view._approvalPeers = [...this.#approvalPeers, ...withheld];
    view._followApprovalDecisions(this._context, undefined, withheld, path);
    if (key) {
      for (const item of this.#unadmittedChildren.get(key) ?? []) {
        view._discardUnclaimedGrant(item, this._context, {
          receiving: path,
          routedOnly: true,
        });
      }
    }
    return view;
  }

  /** @internal Called only when the parent invocation is terminal. */
  _finishChildAdmission(
    run: ToolRunFunction<TContext>,
    child: RunState<any, any> | undefined,
  ): void {
    if (!this.#unadmittedChildren.size) return;
    const owner = getFunctionToolStateKey(run.tool);
    if (!owner) return;
    const key = this.getPendingAgentToolRunKey(owner, run.toolCall.callId);
    const requests = this.#unadmittedChildren.get(key);
    if (!requests) return;
    // Settle each decision independently. A relay can finish one call
    // and return a different interruption in the very same turn.
    const pending = child?._pendingToolDecisions() ?? [];
    const retained = requests.filter((item) =>
      pending.some((next) => this.#sameRequest(next, item)),
    );
    this._context._syncCallerApprovals();
    for (const item of requests) {
      if (!retained.includes(item))
        this._context._discardUnclaimedGrant(item, this._context, {
          admitted: child?._context,
          settling: {
            key: this.#approvalPath + JSON.stringify(key),
            // A different alias may settle last. The live receiver ID
            // recorded at admission identifies which caller can inherit.
            configuredCallers: () =>
              this.#configuredCallers(
                this._lastProcessedResponse?.functions ?? [run],
              ),
            hasPeer:
              this.#approvalPeers.some((peer) =>
                this.#sameApprovalTarget(peer, item),
              ) ||
              [...this.#unadmittedChildren].some(([other, requests]) =>
                (other === key ? retained : requests).some((next) =>
                  this.#sameApprovalTarget(next, item),
                ),
              ),
          },
        });
    }
    if (retained.length) {
      this.#unadmittedChildren.set(key, retained);
      return;
    }
    this.#unadmittedChildren.delete(key);
  }

  /** @internal A failed child admission must leave the caller's grants unchanged. */
  _publishCallerApprovals(): void {
    const pending = this._pendingCallerContext;
    if (!pending) return;
    const { caller } = pending;
    if (this.#unadmittedChildren.size) {
      // A checkpoint's own public view can reflect unrelated completed
      // decisions. A supplied caller remains untouched until commit.
      if (pending.filtered) {
        caller._replaceApprovalState(this._toolApprovalContext());
        // This was our own publication, not a new caller edit. Resume
        // watching from the published view so a previous veto cannot
        // reappear as a later rejection of a still-paused child.
        this._context._followApprovalDecisions(caller);
      }
      return;
    }
    this._context._syncCallerApprovals(true);
    if (this.#approvalPath && caller._approvalPath !== this.#approvalPath) {
      // A configured child caller can be shared by independent invocations.
      // Publishing a parent's per-invocation grant would authorize its peer.
      const published = this._context._cloneForRunStateDeserialization();
      for (const item of this.getInterruptions()) {
        published._discardUnclaimedGrant(item, this._context, {
          supplied: caller,
          routedOnly: true,
        });
      }
      caller._replaceApprovalState(published);
    } else {
      caller._replaceApprovalState(this._context);
      this._context = caller;
    }
    this._pendingCallerContext = undefined;
  }

  /** @internal Only the child claiming the workspace may start its devices. */
  async _finishPreparedActions(): Promise<void> {
    const response = this._lastProcessedResponse;
    if (response) await preparedChildResponses.get(response)?.finish?.();
  }

  /** @internal Recheck a complete prepared turn after yielding to application code. */
  async _checkPreparedCalls(
    caller = this._context._applicationContext(),
    enabledBeforeSession?: Set<ToolRunFunction<any>>,
  ): Promise<void> {
    const response = this._lastProcessedResponse;
    if (!response) return;
    // The parent can select a different caller context for each invocation.
    // The child runner rechecks the actual enabled handlers after input setup.
    if (awaitingParentInput.has(this)) {
      // A delegate can still be waiting for its parent to supply input. If
      // it was already available, a session callback must not revoke it
      // between preflight and the execution of an approved sibling.
      if (enabledBeforeSession) {
        for (const run of response.functions) {
          if (
            !routeSource(run.tool) ||
            this._completedToolInvocations
              .get(this._currentAgent)
              ?.has(run.toolCall.callId)
          )
            continue;
          if (
            await run.tool.isEnabled(caller, getPublicAgent(this._currentAgent))
          ) {
            enabledBeforeSession.add(run);
          } else if (enabledBeforeSession.has(run)) {
            throw new MemoryCheckpointError(
              'Cannot resume a sandbox memory call with a different agent tool target.',
            );
          }
        }
      }
      return;
    }
    // Deferring a connection does not defer the recipients we already
    // know. Check those after application callbacks and before siblings
    // execute. The child rebinds workspace-only actions at activation.
    const deferred = deferredChildWorkspaces.has(this);
    const completed = this._completedToolInvocations.get(this._currentAgent);
    const pending = response.functions.filter(
      (run) =>
        !completed?.has(run.toolCall.callId) &&
        !pendingCapabilityOwners.has(run.tool) &&
        !(deferred && isSerializedExecutionToolPlaceholder(run.tool)) &&
        run.tool.invoke !== unavailableHistoryToolInvoke,
    );
    const child = preparedChildResponses.get(response);
    if (child) {
      const snapshot = await child.discover?.(caller);
      // History and completed callbacks stay untouched. Only the queued
      // handoffs require agent references for this in-memory round trip.
      const targets = new Map(
        response.handoffs.map(({ handoff }, i) => [handoff.agent, String(i)]),
      );
      const serialized = serializeProcessedResponse(
        {
          ...response,
          newItems: [],
          functions: pending,
          ...(deferred && {
            computerActions: response.computerActions.filter(
              ({ computer }) => !isSerializedExecutionToolPlaceholder(computer),
            ),
            shellActions: response.shellActions.filter(
              ({ shell }) => !isSerializedExecutionToolPlaceholder(shell),
            ),
            applyPatchActions: response.applyPatchActions.filter(
              ({ applyPatch }) =>
                !isSerializedExecutionToolPlaceholder(applyPatch),
            ),
          }),
        },
        targets,
      );
      // A later search can remove or replace the result that supplied this
      // call. Recheck the original result, even when a capability now
      // offers a function with the same name.
      const executionFunctionToolsByCallId = new Map<
        string,
        FunctionTool<TContext>
      >();
      for (const run of pending) {
        if (!run.preserveToolOnExecutionRehydration) continue;
        if (!(await run.tool.isEnabled(caller, this._currentAgent))) {
          throw new MemoryCheckpointError(
            'Cannot resume a disabled function tool. Restore its original context.',
          );
        }
        executionFunctionToolsByCallId.set(run.toolCall.callId, run.tool);
      }
      const rebound = await deserializeProcessedResponse<TContext>(
        new Map([...targets].map(([agent, key]) => [key, agent])),
        this,
        serialized,
        {
          caller,
          executionTools: snapshot?.tools,
          executionFunctionToolsByCallId,
          executionHandoffs: snapshot?.handoffs,
          allowSerializedExecutionToolPlaceholder: false,
        },
      ).catch((error: unknown) => {
        if (!(error instanceof UserError)) throw error;
        throw new MemoryCheckpointError(
          'Cannot resume a disabled function or unavailable action. ' +
            error.message,
        );
      });
      for (const [i, run] of pending.entries()) {
        const current = rebound.functions[i].tool;
        const target = routeSource(run.tool);
        const binding = run.mcpToolBinding ?? null;
        const configured =
          this._currentAgent.tools.includes(current) ||
          this.getToolSearchRuntimeTools(this._currentAgent).includes(current);
        const recipientChanged = !matchesFunctionToolRecipient(
          binding,
          current,
        );
        // A mismatched MCP recipient is usable only to report a rejection.
        // The dispatch path skips argument parsing and both implementations.
        const rejected =
          recipientChanged &&
          this._toolApprovalContext().isToolApproved({
            toolName: getFunctionToolStateKey(run.tool) ?? run.tool.name,
            callId: run.toolCall.callId,
            agent: this._currentAgent,
            functionTool: false,
          }) === false;
        if (
          routeSource(current) !== target ||
          (!rejected &&
            (recipientChanged ||
              (binding === null &&
                current !== run.tool &&
                (!executionOnlyCalls.has(run) || configured))))
        ) {
          throw new MemoryCheckpointError(
            target
              ? 'Cannot resume a sandbox memory call with a different agent tool target.'
              : 'Cannot resume a disabled function tool. Restore its original context.',
          );
        }
        const prepared = preparedAgentToolResumes.get(run);
        if (prepared && current.invoke !== run.tool.invoke) {
          // Capability factories can create equivalent invocations. Reparse
          // input and verify the original policy, caller and workspace.
          const previous = getAgentToolHandoffConfig(run.tool);
          const next = getAgentToolHandoffConfig(current);
          const before = previous?.childConfig({}).sandbox;
          const after = next?.childConfig({}).sandbox;
          const input = prepareFunctionToolInput(
            current,
            run.toolCall.arguments,
          );
          if (
            !previous ||
            !next ||
            previous.checksHandoffs() !== next.checksHandoffs() ||
            before?.session !== after?.session ||
            before?.client !== after?.client ||
            before?.sessionState !== after?.sessionState ||
            (input && !input.result.success) ||
            !next.contextMatches(caller, prepared.state)
          ) {
            throw new MemoryCheckpointError(
              'Cannot resume a changed agent tool configuration.',
            );
          }
          prepared.input = input;
        }
        // A validated capability factory may have rebuilt this wrapper.
        // Let dispatch evaluate its own policy with its newly parsed input.
        if (
          current !== run.tool &&
          (current.invoke !== run.tool.invoke ||
            current.needsApproval !== run.tool.needsApproval)
        ) {
          this.#parentPolicies.delete(run);
        }
        // Keep the call object and its nested resume cache, but use the
        // enabled definition including all callbacks and guardrails.
        run.tool = current;
      }
      response.handoffs = rebound.handoffs;
      if (!deferred) {
        response.computerActions = rebound.computerActions;
        response.shellActions = rebound.shellActions;
        response.applyPatchActions = rebound.applyPatchActions;
      }
      response.mcpApprovalRequests = rebound.mcpApprovalRequests;
      child.finish = snapshot?.finish;
    }
    for (const run of pending) {
      const prepared = preparedAgentToolResumes.get(run);
      if (!child && (prepared || this.#memoryOwners?.size)) {
        const enabled = run.tool.isEnabled;
        if (
          !(typeof enabled === 'function'
            ? await enabled(caller, getPublicAgent(this._currentAgent))
            : enabled !== false)
        )
          throw new MemoryCheckpointError(
            routeSource(run.tool)
              ? 'Cannot resume a sandbox memory call with a different agent tool target.'
              : 'Cannot resume a disabled function tool. Restore its original context.',
          );
      }
      if (!prepared) continue;
      const config = getAgentToolHandoffConfig(run.tool);
      if (!config?.contextMatches(caller, prepared.state)) {
        throw new MemoryCheckpointError(
          'The agent tool context changed after preparation. Retry with the original context.',
        );
      }
      const input = prepared.input?.result;
      const childState = prepared.state;
      const receiver =
        config.resolveCaller(
          caller,
          input?.success ? input.value : undefined,
        ) ?? childState._context._applicationContext();
      // An explicit child caller can already be executing an unrelated
      // protected turn. Preflight invokes application predicates before
      // that child's runner can install its own inspection boundary.
      const inspect = () =>
        childState._checkPreparedCalls(receiver, enabledBeforeSession);
      await (receiver === caller
        ? inspect()
        : receiver._withRunInspection(inspect));
    }
  }

  /** @internal A later provider may have invalidated an earlier sibling. */
  _assertPreparedMemoryOwners(): void {
    const data = this.#callerData();
    if (
      data &&
      (!Object.is(data.context, this._context.context) ||
        !Object.is(data.toolInput, this._context.toolInput) ||
        data.usage !== this._context.usage)
    ) {
      throw new MemoryCheckpointError(
        'The caller context changed during sandbox memory preparation. Retry with the intended context.',
      );
    }
    this._assertMemoryOwners();
    this.#preparedChildGuardrails?.();
    preparedWorkspaceChecks.get(this)?.();
    for (const run of this._lastProcessedResponse?.functions ?? []) {
      const child = preparedAgentToolResumes.get(run)?.state;
      if (!child) continue;
      if (
        !getAgentToolHandoffConfig(run.tool)?.contextMatches(
          this._context,
          child,
        )
      ) {
        throw new MemoryCheckpointError(
          'The agent tool context changed after preparation. Retry with the original context.',
        );
      }
      child._assertPreparedMemoryOwners();
    }
  }

  // A pending delegate can acquire a new approval requirement between
  // turns. Check it before touching the child. Keep this result only for
  // this resume, including any rebinding of the same parent workspace.
  #parentPolicies = new WeakMap<
    ToolRunFunction<TContext>,
    {
      invoke: ToolRunFunction<TContext>['tool']['invoke'];
      policy: ToolRunFunction<TContext>['tool']['needsApproval'];
      invocation: string;
      input: FunctionToolPreparedInput | undefined;
      required: boolean;
    }
  >();

  /** @internal Reuse prepared input and required pauses for this invocation. */
  _preparedParentPolicy(run: ToolRunFunction<TContext>, previous = run) {
    const { tool, toolCall } = run;
    const prior = this.#parentPolicies.get(previous);
    if (!prior) return;
    if (
      prior.invoke !== tool.invoke ||
      prior.policy !== tool.needsApproval ||
      prior.invocation !==
        getToolInvocationFingerprint(
          getFunctionToolQualifiedName(tool) ?? tool.name,
          toolCall,
        )
    ) {
      // A rebound call gets a full preflight with the new definition.
      // Mutating an already prepared call in place is not a rebind.
      if (previous !== run) return;
      throw new UserError(
        'The pending parent tool changed during approval. Retry the saved run.',
      );
    }
    if (previous !== run) this.#parentPolicies.set(run, prior);
    return prior;
  }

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
    if (this.#preparedChildGuardrails) this.#preparedChildGuardrails = validate;
    for (const commit of publish) commit();
  }

  /** @internal Recover only a checkpoint recorded on a participating caller. */
  _restoreComputers(
    caller: RunContext<any> | undefined,
    owner: string,
    signature: () => string,
  ) {
    restoreComputerCheckpoint(this, caller, owner, signature, () =>
      this.#configuredCallers([]),
    );
  }

  // A descendant can use an explicitly supplied receiver other than its
  // immediate parent's. Inspect declared agent tools without invoking them.
  #configuredCallers(runs: ToolRunFunction<TContext>[]) {
    const callers = new Set<RunContext<TContext>>();
    const candidates = new Set(runs.map(({ tool }) => tool));
    for (const agent of checkpointIdentities(
      this.#startingAgent,
      this.#inheritedMemory,
    ).byAgent.keys()) {
      for (const tool of agent.tools)
        if (tool.type === 'function') candidates.add(tool);
    }
    for (const tool of candidates) {
      const context = getAgentToolHandoffConfig(tool)?.configuredCaller();
      if (context) callers.add(context);
    }
    return callers;
  }

  async #prepareChildGuardrails(
    functions: ToolRunFunction<TContext>[] | undefined,
    publish: (() => void)[],
  ): Promise<() => void> {
    const isolate = this.#memoryOwners?.size || this._isolatesChildApprovals;
    // Collect all pending recipients before restoring the first sibling.
    const prepare: (() => Promise<void>)[] = [];
    const checks: (() => void)[] = [];
    for (const [key, serialized] of this._pendingAgentToolRuns) {
      const snapshot = readChildSnapshot(serialized);
      // A protected relay can own a pending request from a child
      // saved on the ordinary schema. Its grant still needs isolation,
      // without preflighting opaque legacy state or changing its format.
      const child =
        snapshot?.$schemaVersion === CURRENT_SCHEMA_VERSION
          ? childRequirements.parse(snapshot)
          : snapshot
            ? childRequirements.safeParse(snapshot).data
            : undefined;
      if (!child) continue;
      const nested = Object.values(child.pendingAgentToolRuns).some(
        requiresChildPreflight,
      );
      const restoreBeforeDispatch =
        child.memoryAgentIdentitiesV1 !== undefined || nested;
      const preflight =
        restoreBeforeDispatch || child.requiresHandoffInputGuardrails;
      if (!preflight && !isolate) continue;
      const run = this.#pendingChildRun(key, functions);
      // Rehydration checks the concrete recipient and re-runs this preflight
      // before dispatch. Only SDK-created placeholders can defer it.
      if (run && pendingCapabilityOwners.has(run.tool)) continue;
      const config = run && getAgentToolHandoffConfig(run.tool);
      if (!run || !config) {
        if (!preflight) continue;
        throw new UserError(
          'Restore the enabled agent tool for this pending run before resuming.',
        );
      }
      // Reconnection replaces the run object, but retains the pending key.
      if (restoreBeforeDispatch || isolate) {
        this.#withholdChild(key, child, config.sourceAgent);
      }
      // An ordinary helper beneath a protected relay can carry a
      // withheld grant. Restore it privately at the usual invocation point.
      if (!restoreBeforeDispatch && this.#unadmittedChildren.has(key)) {
        publish.push(() => deferredAgentToolResumes.set(run, serialized));
      }
      if (!preflight) continue;
      prepare.push(async () => {
        preparedAgentToolResumes.delete(run);
        declinedChildResumes.delete(run);
        deferredAgentToolResumes.delete(run);
        // Rejecting the parent is terminal for this invocation. No child
        // tool discovery, guardrails or workspace connection is required.
        const readDecision = () =>
          this._toolApprovalContext().isToolApproved({
            toolName: getFunctionToolStateKey(run.tool) ?? run.tool.name,
            callId: run.toolCall.callId,
            agent: this._currentAgent,
            functionTool: false,
          });
        const decision = restoreBeforeDispatch ? readDecision() : undefined;
        if (decision === false) {
          declinedChildResumes.add(run);
          return;
        }
        const requireHandoffChecks = () => {
          if (child.requiresHandoffInputGuardrails) {
            checks.push(() => {
              if (!config.checksHandoffs()) {
                throw new UserError(
                  'This pending agent tool requires runHandoffInputGuardrails: true. Configure the child run and retry the same state.',
                );
              }
            });
          }
        };
        if (!restoreBeforeDispatch) {
          requireHandoffChecks();
          return;
        }
        // Rehydration replaces the run object for this pending call. Only
        // transfer its policy from the response we are currently rebinding.
        const previous = this._lastProcessedResponse?.functions.find(
          (candidate) => candidate.toolCall.callId === run.toolCall.callId,
        );
        const prepared = this._preparedParentPolicy(run, previous);
        const input =
          prepared?.input ??
          this._retainedFunctionToolInput(this._currentAgent, run) ??
          prepareFunctionToolInput(run.tool, run.toolCall.arguments);
        if (input && !input.result.success) {
          throw new UserError(
            'Cannot restore the pending agent tool with its current input schema.',
          );
        }
        if (decision === undefined) {
          const { tool, toolCall } = run;
          let policy = prepared;
          if (!policy) {
            const dynamic = hasDynamicFunctionToolApprovalPolicy(tool);
            const value = input?.result.success
              ? input.result.value
              : JSON.parse(toolCall.arguments);
            const args = dynamic ? getFunctionToolApprovalInput(value) : value;
            const invocation = getToolInvocationFingerprint(
              getFunctionToolQualifiedName(tool) ?? tool.name,
              toolCall,
            );
            const invoke = tool.invoke;
            const check = tool.needsApproval;
            const required =
              (dynamic && !hasInspectableFunctionToolArguments(args)) ||
              (await this._toolApprovalContext()._withFunctionCalls(
                this._currentAgent,
                [
                  {
                    toolName: getFunctionToolStateKey(tool) ?? tool.name,
                    callId: toolCall.callId,
                  },
                ],
                async () =>
                  runnerApprovalPolicy(tool.needsApproval).call(
                    tool,
                    this._context._applicationContext(),
                    args,
                    toolCall.callId,
                  ),
              ));
            policy = { invoke, policy: check, invocation, input, required };
            this.#parentPolicies.set(run, policy);
          }
          checks.push(() => this._preparedParentPolicy(run));
          // The caller can reject the parent while its policy is pending.
          // Do not discover the child or reopen its workspace after that veto.
          if (policy.required || readDecision() === false) {
            // Keep the interruption intact until a later resume admits it.
            // A late change to approved still needs child validation.
            declinedChildResumes.add(run);
            return;
          }
        }
        requireHandoffChecks();
        const state = await config
          .restore(
            serialized,
            this._toolApprovalContext(run),
            input?.result.success ? input.result.value : undefined,
            this._memoryRootFor(config.sourceAgent),
            config.buildsInput ||
              Boolean(run.tool.inputGuardrails?.length) ||
              this.#runnerBuildsInput ||
              hasToolStartHooks(this._currentAgent),
          )
          .catch((error: unknown) => {
            if (error instanceof NeedsParentInput) return undefined;
            throw error;
          });
        if (!state) {
          publish.push(() => deferredAgentToolResumes.set(run, serialized));
          return;
        }
        // Descendants can use the same per-invocation context. Let the child
        // runner prepare their policies and recipients once its input exists.
        const validate = awaitingParentInput.has(state)
          ? undefined
          : await state.#prepareChildGuardrails(
              state._lastProcessedResponse?.functions,
              publish,
            );
        if (validate) checks.push(validate);
        publish.push(() => {
          state.#preparedChildGuardrails = validate;
          if (state._lastProcessedResponse)
            preparedChildResponses.set(state._lastProcessedResponse, {});
          preparedAgentToolResumes.set(run, { serialized, state, input });
        });
      });
    }
    this.#stageApplicationContext();
    for (const restore of prepare) await restore();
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
  #memoryOwners: AgentIdentityMap['memoryOwners'];
  #inheritedMemory?: Agent<any, any>;

  /** @internal A caller can retain devices for several live interruptions. */
  _computerOwner: string = randomUUID();

  /** @internal Session keys and execution tools belong to the same local graph. */
  get _memoryStartingAgent(): TAgent | undefined {
    return this.#memoryOwners?.size ? this.#startingAgent : undefined;
  }

  /** @internal */
  _memoryRootFor(agent: Agent<any, any>) {
    return this.#memoryOwners?.has(agent)
      ? (this.#inheritedMemory ?? this.#startingAgent)
      : undefined;
  }

  /** @internal */
  get _inheritedMemoryRoutes() {
    return this.#inheritedMemory;
  }

  /** @internal Called once, before a nested runner can select a tool. */
  _inheritMemoryRoutes(root: Agent<any, any> | undefined) {
    if (!root) return;
    this.#inheritedMemory = root;
    this.#memoryOwners = memoryOwnerRoutes(this.#startingAgent, root);
  }

  /** @internal Recheck after awaiting application code, including sandbox providers. */
  _assertMemoryOwners(identities?: AgentIdentityMap) {
    const owners = identities
      ? identities.memoryOwners
      : memoryOwnerRoutes(this.#startingAgent, this.#inheritedMemory);
    // A newly competing worker has no prior binding. A subset check
    // would allow an empty original map to authorize a reassignment.
    if (
      owners?.size !== this.#memoryOwners?.size ||
      (this.#memoryOwners &&
        Array.from(this.#memoryOwners).some(
          ([agent, route]) => owners?.get(agent) !== route,
        ))
    ) {
      throw new MemoryCheckpointError(
        'Cannot reassign a sandbox memory worker in a pending run. Restore the original agent graph.',
      );
    }
  }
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
    this.#memoryOwners = memoryOwnerRoutes(startingAgent);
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
    const evidenceCandidates = [...this._generatedItems, ...items];
    const commit = (
      agent: Agent<any, any>,
      callId: string,
      outputItem: RunItem,
    ): void => {
      const fingerprint = this._observedToolInvocations.get(agent)?.get(callId);
      if (fingerprint === undefined) {
        return;
      }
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
    const identities = checkpointIdentities(
      this.#startingAgent,
      this.#inheritedMemory,
    );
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
    const identities = checkpointIdentities(
      this.#startingAgent,
      this.#inheritedMemory,
    );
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
      checkpointIdentities(
        this.#startingAgent,
        this.#inheritedMemory,
      ).byAgent.keys(),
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

  /**
   * Returns a copy of input staged for the next resumed model call.
   */
  get pendingInput(): AgentInputItem[] {
    return structuredClone(this._pendingInput);
  }

  /**
   * Stages input for admission immediately before the next resumed model call.
   */
  addInput(input: string | AgentInputItem[]): void {
    const currentStep = this._currentStep;
    if (
      currentStep?.type !== 'next_step_interruption' &&
      currentStep?.type !== 'next_step_run_again'
    ) {
      throw new UserError('Cannot add input to a terminal RunState', this);
    }
    if (
      this._maxTurns !== null &&
      this._currentTurn >= this._maxTurns &&
      !this._currentTurnInProgress
    ) {
      throw new UserError(
        'Cannot add input to a RunState with no remaining model turns',
        this,
      );
    }
    if (currentStep.type === 'next_step_interruption') {
      if (currentStep.data?.responseAccepted === true) {
        throw new UserError(
          'Cannot add input while an accepted model response is awaiting local processing',
          this,
        );
      }
      const toolUseBehavior = this._currentAgent.toolUseBehavior;
      const interruptions = this.getInterruptions();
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
      if (stopsBeforeNextModel || typeof toolUseBehavior === 'function') {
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
   * Returns all interruptions if the current step is an interruption otherwise returns an empty array.
   */
  getInterruptions(): RunToolApprovalItem[] {
    if (this._currentStep?.type !== 'next_step_interruption') {
      return [];
    }
    const interruptions = this._currentStep.data.interruptions;
    return Array.isArray(interruptions)
      ? (interruptions as RunToolApprovalItem[]).map((item) => {
          const snapshot = this._context._bindMcpApprovalRequest(
            cloneInterruptionSnapshot(item),
            item,
          );
          if (this._pendingAgentToolRuns.size) {
            this.#interruptionSources.set(snapshot, item);
            if (
              (interruptions as RunToolApprovalItem[]).some(
                (peer) => peer !== item && this.#sameRequest(peer, item),
              )
            ) {
              repeatedChildRequests.add(snapshot);
            }
            this._context
              ._applicationContext()
              ._bindPendingRequest(snapshot, (alwaysApprove, rejection) => {
                const held = this.#heldRequest(snapshot);
                if (
                  !held &&
                  !(alwaysApprove && this.#standingPeers(snapshot).length)
                )
                  return false;
                if (rejection) {
                  if (!held?.owner) return false;
                  this.reject(snapshot, rejection);
                } else this.approve(snapshot, { alwaysApprove });
                return true;
              });
          }
          return snapshot;
        })
      : [];
  }

  #standingPeers(
    item: RunToolApprovalItem,
    owner?: string,
  ): RunToolApprovalItem[] {
    if (!this.#unadmittedChildren.size) return [];
    const step = this._currentStep;
    const requests =
      step?.type === 'next_step_interruption' &&
      Array.isArray(step.data.interruptions)
        ? (step.data.interruptions as RunToolApprovalItem[])
        : [];
    const children = [...this.#unadmittedChildren.values()].flat();
    const child = (request: RunToolApprovalItem) =>
      children.find((candidate) => this.#sameRequest(request, candidate));
    const selected = child(item);
    const origin =
      owner ??
      (selected && this.#requestPaths.get(selected)) ??
      this.#approvalPath;
    // A relay can carry both parent and child requests. Only calls in
    // the issuing batch share its default immediately. Local actions on
    // different agents may also reuse a call ID with separate exact grants.
    const excluded = new Set<RunToolApprovalItem>();
    const consider = (peer: RunToolApprovalItem, path: string | undefined) => {
      if (path === origin || !this.#sameApprovalTarget(item, peer)) return;
      const id = getToolInvocationCallId(peer.rawItem);
      if (id) excluded.add(peer);
    };
    for (const peer of requests)
      if (!child(peer)) consider(peer, this.#approvalPath);
    for (const peer of children) consider(peer, this.#requestPaths.get(peer));
    return [...excluded];
  }

  #heldRequest(
    approvalItem: RunToolApprovalItem,
  ): { owner?: string } | undefined {
    const original = this.#interruptionSources.get(approvalItem);
    const step = this._currentStep;
    const visible =
      step?.type === 'next_step_interruption'
        ? step.data.interruptions
        : undefined;
    const requests = Array.isArray(visible)
      ? (visible as RunToolApprovalItem[])
      : [];
    if (
      repeatedChildRequests.has(approvalItem) &&
      (!original || !requests.includes(original))
    ) {
      throw new UserError(
        'Use the current interruptions for repeated calls to a child agent.',
      );
    }
    // A caller may save immediately and merge the checkpoint back into
    // this same receiver. Keep pending child grants off that receiver
    // before the first edit, so they cannot return as independent grants.
    // A sibling can keep the original caller pending while another
    // child pauses on a new call. Use the latest committed requests.
    if (this._pendingAgentToolRuns.size) this._stageChildApprovals();
    const owners = [...this.#unadmittedChildren].filter(([, items]) =>
      items.some((item) => this.#sameRequest(item, approvalItem)),
    );
    if (!owners.length) return;
    this.#checkChildOwnership(this._currentAgent, this._lastProcessedResponse, [
      approvalItem,
    ]);
    if (
      owners.length === 1 &&
      owners[0][1].filter((item) => this.#sameRequest(item, approvalItem))
        .length === 1
    ) {
      // A standing choice for one request must not answer a different
      // outstanding call for the same tool, even with distinct inner IDs.
      const [key, items] = owners[0];
      const recipient = items.find((item) =>
        this.#sameRequest(item, approvalItem),
      )!;
      const path = this.#requestPaths.get(recipient);
      if (
        items.some(
          (peer) =>
            this.#requestPaths.get(peer) !== path &&
            this.#sameApprovalTarget(peer, approvalItem),
        ) ||
        [...this.#unadmittedChildren].some(
          ([other, peers]) =>
            key !== other &&
            peers.some((peer) => this.#sameApprovalTarget(peer, approvalItem)),
        )
      ) {
        return { owner: path ?? this.#approvalPath + JSON.stringify(key) };
      }
      return {};
    }
    // collectInterruptions appends nested results in response order.
    // A child can finish before its sibling so the pending map is unordered.
    const matches = requests.filter((item) =>
      this.#sameRequest(item, approvalItem),
    );
    // A renewed approval for the outer call temporarily replaces that
    // child's interruptions. Only visible children contribute positions.
    const blocked = new Set(
      requests.flatMap((item) =>
        item.agent === this._currentAgent &&
        item.rawItem.type === 'function_call'
          ? [item.rawItem.callId]
          : [],
      ),
    );
    const candidates = new Map(owners);
    const functions = this._lastProcessedResponse?.functions ?? [];
    const ordered = functions.flatMap(({ tool, toolCall }) => {
      const name = getFunctionToolStateKey(tool);
      const key = name && this.getPendingAgentToolRunKey(name, toolCall.callId);
      return key && !blocked.has(toolCall.callId)
        ? (candidates.get(key) ?? []).flatMap((item) => {
            const path = this.#visiblePaths.get(item);
            return path && this.#sameRequest(item, approvalItem) ? [path] : [];
          })
        : [];
    });
    const selected = original && ordered[matches.indexOf(original)];
    if (
      !selected ||
      matches.length !== ordered.length ||
      new Set(ordered).size !== ordered.length
    ) {
      throw new UserError(
        'Approve the individual interruptions returned by this run for repeated calls to a child agent.',
      );
    }
    return { owner: selected };
  }

  /** @internal Copied delegates are identifiable only on protected memory routes. */
  _nestedApprovalSource(tool: ToolRunFunction<TContext>['tool']) {
    const source = memoryToolOwner(tool);
    return source && this.#memoryOwners?.has(source)
      ? source
      : getAgentToolSourceAgent(tool);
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
      agent: serializeAgentReference(
        agent,
        checkpointIdentities(agent, this._memoryRootFor(agent)).byAgent,
      ),
    });
    if (!expected.success) return false;
    let found = false;
    for (const run of this._lastProcessedResponse?.functions ?? []) {
      if (this._nestedApprovalSource(run.tool) !== agent) continue;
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

  private getPendingAgentToolRunKey(toolName: string, callId: string): string {
    return `${toolName}:${callId}`;
  }

  private resolvePendingAgentToolRunKey(
    toolName: string,
    callId: string,
  ): string {
    const key = this.getPendingAgentToolRunKey(toolName, callId);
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
    pendingAgentToolSessions.get(this)?.delete(callId);
    this._pendingAgentToolRuns.set(canonicalKey, serializedState);
    for (const alias of aliases) {
      const aliasKey = this.getPendingAgentToolRunKey(alias, callId);
      if (aliasKey === canonicalKey) {
        continue;
      }
      this._pendingAgentToolRuns.delete(aliasKey);
      this._pendingAgentToolRunAliases.set(aliasKey, canonicalKey);
    }
  }

  clearPendingAgentToolRun(toolName: string, callId: string) {
    pendingAgentToolSessions.get(this)?.delete(callId);
    const requestedKey = this.getPendingAgentToolRunKey(toolName, callId);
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
    const held = this.#heldRequest(approvalItem);
    this._context._syncCallerApprovals();
    const pending = this._pendingCallerContext;
    // A rejection may predate the first restore. Capture its revision
    // before replacing it, so the same caller cannot revive it on reload.
    if (pending)
      this._context._syncMirroredVeto(
        approvalItem,
        pending.mirroredVetoes,
        'record',
        !held && options.alwaysApprove === true,
      );
    const exclusions = options.alwaysApprove
      ? this.#standingPeers(approvalItem, held?.owner)
      : [];
    if (held || exclusions.length)
      this._context._approveRequest(
        approvalItem,
        options.alwaysApprove === true,
        held,
        exclusions,
      );
    else this._context.approveTool(approvalItem, options);
    if (pending?.mirroredVetoes.size)
      pending.caller._syncMirroredVeto(
        approvalItem,
        pending.mirroredVetoes,
        'retire',
        !held && options.alwaysApprove === true,
      );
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
    const held = this.#heldRequest(approvalItem);
    this._context._syncCallerApprovals();
    // Only a repeated child invocation needs an owner-specific veto.
    this._context._rejectRequest(
      approvalItem,
      options,
      held?.owner ? { owner: held.owner } : undefined,
    );
    if (!options.alwaysReject && held?.owner) return;
    // An explicit veto revokes any prior caller grant immediately. Otherwise
    // saving again before dispatch lets the stale grant override this decision.
    // Imported approvals still stay private until recipient validation.
    const pending = this._pendingCallerContext;
    if (pending) {
      pending.caller._rejectRequest(
        approvalItem,
        options,
        held?.owner ? { owner: held.owner, defaultOnly: true } : undefined,
      );
      pending.caller._syncMirroredVeto(
        approvalItem,
        pending.mirroredVetoes,
        'record',
        options.alwaysReject === true,
      );
    }
  }

  /**
   * Serializes a run using the checkpoint formats through 1.26. Use state.toString()
   * or JSON.stringify(state) for local MCP approvals, handoff checks or competing memory workers.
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
    if (snapshot.memoryAgentIdentitiesV1) {
      throw new UserError(
        'Use state.toString() or JSON.stringify(state) to save a run with competing sandbox memory workers.',
      );
    }
    if (snapshot.$schemaVersion === '1.27') {
      throw new UserError(
        'Use state.toString() or JSON.stringify(state) to save a run with local MCP approvals or handoff input guardrails.',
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
    this.#assertCheckpointUsable();
    this._context._syncCallerApprovals();
    assertSandboxStateUsesCurrentSessionEnvelope(this._sandbox);
    const agentIdentity = checkpointIdentities(
      this.#startingAgent,
      this.#inheritedMemory,
    );
    const memoryKeys = memoryCheckpointKeys(agentIdentity);
    this._assertMemoryOwners(agentIdentity);
    const completedToolInvocations = new Map(
      [...this._completedToolInvocations].map(([agent, invocations]) => [
        agent,
        new Map(invocations),
      ]),
    );
    const inferredInvocations = inferCompletedToolInvocations(
      this._generatedItems,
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
    for (const [agent, invocations] of completedToolInvocationEvidence) {
      const completedByAgent = completedToolInvocations.get(agent);
      for (const [callId, evidence] of invocations) {
        hasRecoveredHandoff ||= isRecoveredHandoffEvidence(evidence);
        validateGeneratedHistoryForCompletionEvidence(
          this._generatedItems,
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
    const contextJson = this._context._toJSONForRunState(
      agentIdentity.byAgent,
      Boolean(agentIdentity.memoryRoutes),
    );
    // Saving during preflight must not replace the data used by its checks.
    const data = this.#callerData();
    if (data) Object.assign(contextJson, data);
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
    const currentAgent = serializeAgentReference(
      this._currentAgent,
      agentIdentity.byAgent,
    );
    const output = {
      $schemaVersion: CURRENT_SCHEMA_VERSION,
      ...(agentIdentity.memoryRoutes
        ? {
            memoryAgentIdentitiesV1: {
              keys: memoryKeys,
              routes: agentIdentity.memoryRoutes,
              ...(this.#inheritedMemory && { inherited: true as const }),
              ownership: '',
              targets: memoryToolTargets(
                this._lastProcessedResponse?.functions,
                agentIdentity,
                completedToolInvocations.get(this._currentAgent),
              ),
              current: { ...currentAgent },
            },
          }
        : {}),
      ...(mcpApprovalAgents.length ? { mcpApprovalAgents } : {}),
      currentTurn: this._currentTurn,
      currentAgent,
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
        agentIdentity.byAgent,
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
        hasBlockedOutputExecutionEffect(
          this._generatedItems,
          this._currentTurnPersistedItemCount,
        )
          ? true
          : undefined,
      currentTurnSessionInputItems:
        (this._pendingSessionWrite !== undefined ||
          this._currentTurnSessionHistoryTransactionSessionId === undefined) &&
        this._currentTurnSessionHistoryTransactionInputItems !== undefined &&
        this._currentTurnSessionHistoryTransactionInputItems.length > 0 &&
        hasBlockedOutputExecutionEffect(
          this._generatedItems,
          this._currentTurnPersistedItemCount,
        )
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
    const owner = saveComputerCheckpoint(this, () =>
      computerCheckpointSignature(state),
    );
    if (owner) state.computerOwner = owner;
    if (state.memoryAgentIdentitiesV1) {
      state.memoryAgentIdentitiesV1.ownership = memoryOwnershipChecksum(state);
    }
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
    if (state.requiresHandoffInputGuardrails || state.memoryAgentIdentitiesV1)
      return state;
    if (
      mcpApprovalAgents.length ||
      nestedVersions.has(CURRENT_SCHEMA_VERSION)
    ) {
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
   * resume the run later.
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
   * For interrupted sandbox memory workers, the runner validates the actual
   * recipients before sharing restored approvals with the supplied context.
   */
  static async fromStringWithContext<TContext, TAgent extends Agent<any, any>>(
    initialAgent: TAgent,
    str: string,
    context: RunContext<TContext>,
    options: { contextStrategy?: ContextOverrideStrategy } = {},
  ): Promise<RunState<TContext, TAgent>> {
    return buildRunStateFromString(initialAgent, str, {
      contextOverride: context,
      deferCallerApprovals: true,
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
  const restore = () => restoreRunState(initialAgent, str, options);
  return options.contextOverride
    ? options.contextOverride._withRunInspection(restore)
    : restore();
}

async function restoreRunState<TContext, TAgent extends Agent<any, any>>(
  initialAgent: TAgent,
  str: string,
  options: RunStateContextOverrideOptions<TContext>,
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
    (currentSchemaVersion !== CURRENT_SCHEMA_VERSION ||
      jsonResult.requiresHandoffInputGuardrails !== true)
  ) {
    throw new UserError(
      'Invalid handoff guardrail requirement for this RunState schema.',
    );
  }
  const stateJson = SerializedRunState.parse(jsonResult);
  if (
    currentSchemaVersion !== '1.25' &&
    currentSchemaVersion !== '1.26' &&
    currentSchemaVersion !== CURRENT_SCHEMA_VERSION &&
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
    currentSchemaVersion !== CURRENT_SCHEMA_VERSION &&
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
    pending.persistedItemCount <= pending.alreadyPersistedCount ||
    pending.persistedItemCount !== stateJson.generatedItems.length ||
    stateJson.pendingSessionHistoryTransaction !== undefined ||
    stateJson.pendingLegacyCompactionSessionItems !== undefined ||
    (stateJson.currentTurnDeferredSessionItemIndexes?.length ?? 0) > 0 ||
    stateJson.currentTurnBlockedSessionStartIndex !== undefined ||
    (pendingCompaction &&
      (stateJson.currentTurnExecutedWithSessionBinding !== undefined ||
        stateJson.currentTurnSessionInputItems !== undefined)) ||
    (stateJson.currentTurnSessionInputItems !== undefined &&
      stateJson.currentTurnExecutedWithSessionBinding !== true) ||
    stateJson.conversationId !== undefined ||
    stateJson.previousResponseId !== undefined
  ) {
    throw new UserError('RunState pending Session write is invalid.');
  }
}

export function assertPendingSessionWriteOwnership(
  state: RunState<any, any>,
  pending: PendingSessionWrite,
  options: {
    allowUnhydratedTerminalToolStep?: boolean;
    routing?: CurrentFunctionRouting;
  } = {},
): void {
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
    pending.persistedItemCount <= pending.alreadyPersistedCount ||
    pending.persistedItemCount !== state._generatedItems.length ||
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
  configuredToolsByAgent: Map<Agent<TContext, any>, Tool<TContext>[]>;
}): Promise<Tool<TContext>[]> {
  const { agent, context, configuredToolsByAgent } = args;
  const existing = configuredToolsByAgent.get(agent);
  if (existing) {
    return existing;
  }

  const configuredTools = (await agent.getAllTools(
    context,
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
      const serializedToolStateKey = getToolCallNamespace(toolCall)
        ? rawRoutedToolKey
        : getFunctionToolStateKey(functionCall.tool);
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
  const routedOwnersByAgent = new Map<
    Agent<any, any>,
    Map<string, RunToolSearchOutputItem>
  >();
  const entriesByReplacementKeyByAgent = new Map<
    Agent<any, any>,
    Map<string, RunToolSearchOutputItem>
  >();
  const deferredKeysByCallIdByAgent = new Map<
    Agent<any, any>,
    Map<string, string>
  >();

  for (const item of state._generatedItems) {
    if (item instanceof RunToolSearchOutputItem && effectiveOutputs.has(item)) {
      const agent = item.agent as Agent<any, any>;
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
      for (const routedKey of serializedRuntimeToolKeysByOutput.get(item) ??
        []) {
        routedOwners.set(routedKey, item);
      }
      routedOwnersByAgent.set(agent, routedOwners);
      entriesByReplacementKeyByAgent.set(agent, entriesByReplacementKey);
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

// The graph has been validated but a dynamic recipient cannot be restored
// until the parent supplies this invocation's context. Do not publish a
// partially prepared state. Agent.asTool will restore it after input setup.
class NeedsParentInput extends Error {}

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
    prepareLocalInput?: boolean;
    expectedDelegates: ReadonlyMap<string, Agent<any, any>>;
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
  type ToolSearchCallOccurrence = {
    pendingCall: {
      agent: Agent<TContext, any>;
      toolSearchCall: protocol.ToolSearchCallItem;
    };
    output?: RunToolSearchOutputItem;
  };
  const toolSearchCallOccurrences: ToolSearchCallOccurrence[] = [];
  const latestOccurrenceByAgentAndCallId = new Map<
    Agent<TContext, any>,
    Map<string, ToolSearchCallOccurrence>
  >();
  const pendingOccurrencesByAgent = new Map<
    Agent<TContext, any>,
    ToolSearchCallOccurrence[]
  >();

  for (const item of state._generatedItems) {
    if (item instanceof RunToolSearchCallItem) {
      if (getToolSearchExecution(item.rawItem) === 'server') {
        continue;
      }

      const callId = resolveToolSearchCallId(item.rawItem);
      const agent = item.agent as Agent<TContext, any>;
      const occurrence: ToolSearchCallOccurrence = {
        pendingCall: {
          agent,
          toolSearchCall: item.rawItem,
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
      continue;
    }

    if (
      !(item instanceof RunToolSearchOutputItem) ||
      getToolSearchExecution(item.rawItem) === 'server'
    ) {
      continue;
    }

    const agent = item.agent as Agent<TContext, any>;
    const explicitCallId = getToolSearchProviderCallId(item.rawItem);
    const pendingOccurrences = pendingOccurrencesByAgent.get(agent) ?? [];
    const occurrence = explicitCallId
      ? latestOccurrenceByAgentAndCallId.get(agent)?.get(explicitCallId)
      : pendingOccurrences.shift();
    if (!occurrence) {
      const callId = resolveToolSearchCallId(item.rawItem);
      throw new UserError(
        logger.dontLogToolData
          ? 'RunState cannot resume custom client tool_search because the serialized state is missing the matching tool_search call item.'
          : `RunState cannot resume custom client tool_search output ${callId} for agent ${item.agent.name} because the serialized state is missing the matching tool_search call item.`,
      );
    }
    if (explicitCallId) {
      const pendingIndex = pendingOccurrences.indexOf(occurrence);
      if (pendingIndex >= 0) {
        pendingOccurrences.splice(pendingIndex, 1);
      }
    }
    occurrence.output = item;
  }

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

  // Replaying client search can create a new handler closing over the
  // current caller. Never cache it under another invocation's approval.
  if (options.prepareLocalInput && effectiveToolSearchOutputs.length) {
    throw new NeedsParentInput();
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
    // A parent hook or input builder can select the context for each
    // invocation. Bind only the queued local recipients by declaration
    // here. Activation still requires normal enabled discovery, including
    // the handoff target, after the parent supplies that context.
    const pending = options.serializedProcessedResponse;
    let declaredHandoffs: Handoff<any, any>[] | undefined;
    let checkWrapper = false;
    if (
      options.prepareLocalInput &&
      pending &&
      agent === state._currentAgent &&
      !pending.mcpApprovalRequests?.length &&
      !agent.mcpServers.length &&
      !state.getToolSearchRuntimeTools(agent).length &&
      !effectiveToolSearchOutputs.length
    ) {
      const local = agent.tools.filter(
        (tool): tool is FunctionTool<TContext> => tool.type === 'function',
      );
      const routes = agent.handoffs.map((entry) => getHandoff(entry));
      const tools = new Set<FunctionTool<TContext>>();
      const handoffs = new Set<Handoff<any, any>>();
      if (
        pending.functions.every(({ toolCall, tool: saved, mcpToolBinding }) => {
          // More than one registration may share this name. Use the saved
          // recipient to prepare the call without running enablement early.
          const owner = options.expectedDelegates.get(toolCall.callId);
          const candidates = local.filter(
            (tool) =>
              getFunctionToolStateKeyForResolvedCall(toolCall, tool) &&
              (!owner || routeSource(tool) === owner),
          );
          // Workspace-only tools use the existing inert placeholder
          // until activation can check the real capability.
          if (!candidates.length && !mcpToolBinding && isSandboxAgent(agent))
            return true;
          // A disabled alias may have the same name and a different
          // definition. Never break ties by registration order. Activation
          // checks the enabled object itself before any invocation.
          const matches =
            candidates.length > 1
              ? candidates.filter((candidate) =>
                  serializedValuesEqual(saved, candidate),
                )
              : candidates;
          const [tool] = matches;
          // Copies of the same invocation can have distinct policies.
          // Preserve the enabled wrapper through the builder so that a
          // change of guardrails cannot inherit its approval.
          if (
            matches.length > 1 &&
            matches.every((other) => other.invoke === tool.invoke)
          ) {
            checkWrapper = true;
            return false;
          }
          if (matches.length !== 1 || mcpToolBinding || getMcpToolBinding(tool))
            return false;
          tools.add(tool);
          return true;
        }) &&
        pending.handoffs.every(({ handoff, targetAgent }) => {
          if (!targetAgent) return false;
          const owner = resolveSerializedAgent(targetAgent, options.agentMap);
          const matches = routes.filter(
            (route) =>
              route.toolName === handoff.toolName && route.agent === owner,
          );
          if (matches.length !== 1) return false;
          handoffs.add(matches[0]);
          return true;
        }) &&
        (pending.functions.length || handoffs.size)
      ) {
        configuredToolsByAgent.set(agent, [
          ...tools,
          ...agent.tools.filter((tool) => tool.type !== 'function'),
        ]);
        declaredHandoffs = [...handoffs];
        if (tools.size || handoffs.size) awaitingParentInput.add(state);
      }
    }
    if (
      options.prepareLocalInput &&
      pending &&
      !declaredHandoffs &&
      !checkWrapper
    ) {
      throw new NeedsParentInput();
    }
    const configuredTools = await getConfiguredAgentTools({
      agent,
      context: state._context._applicationContext(),
      configuredToolsByAgent,
    });
    const existingRuntimeTools = state.getToolSearchRuntimeTools(agent);
    const enabledRuntimeTools = await getEnabledToolSearchRuntimeTools(
      state,
      agent,
    );
    const capabilities = resolveModelVisibleToolNameCollisions(
      [...configuredTools, ...enabledRuntimeTools],
      declaredHandoffs ??
        (await agent.getEnabledHandoffs(state._context._applicationContext())),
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
        runContext: state._context._applicationContext(),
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

async function buildRunStateFromJson<TContext, TAgent extends Agent<any, any>>(
  initialAgent: TAgent,
  stateJson: z.infer<typeof SerializedRunState>,
  options: RunStateContextOverrideOptions<TContext> = {},
): Promise<RunState<TContext, TAgent>> {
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
  // A checkpoint cannot supply a route or replace the active worker.
  const binding = stateJson.memoryAgentIdentitiesV1;
  const identities = checkpointIdentities(initialAgent, options.memoryRoot);
  const memoryKeys = memoryCheckpointKeys(identities);
  const current = stateJson.currentAgent;
  if (binding || identities.memoryRoutes) {
    const worker = identities.byIdentity.get(current.identity ?? current.name);
    if (
      !binding ||
      schemaVersion !== CURRENT_SCHEMA_VERSION ||
      !identities.memoryRoutes ||
      Boolean(binding.inherited) !== Boolean(options.memoryRoot) ||
      JSON.stringify(memoryKeys) !== JSON.stringify(binding.keys) ||
      JSON.stringify(identities.memoryRoutes) !==
        JSON.stringify(binding.routes) ||
      !worker ||
      worker.name !== current.name ||
      current.name !== binding.current.name ||
      current.identity !== binding.current.identity
    ) {
      throw new MemoryCheckpointError(
        'Cannot safely restore sandbox memory workers. Finish on the original SDK or start a new run with unique agent names.',
      );
    }
  }
  if (binding && binding.ownership !== memoryOwnershipChecksum(stateJson)) {
    throw new MemoryCheckpointError(
      'The saved sandbox session does not match its memory worker.',
    );
  }
  if (binding && stateJson.sandbox) {
    // Check the envelope before any provider can resume a saved worker session.
    const sandbox = stateJson.sandbox;
    const protectedKeys = new Set(
      Array.from(identities.memoryOwners?.keys() ?? [], (agent) =>
        identities.byAgent.get(agent)!,
      ),
    );
    const validateSession = (
      key: string,
      entry: { currentAgentKey: string; currentAgentName: string },
    ) => {
      if (!protectedKeys.has(key) && !protectedKeys.has(entry.currentAgentKey))
        return;
      if (
        entry.currentAgentKey !== key ||
        identities.byIdentity.get(key)?.name !== entry.currentAgentName
      ) {
        throw new MemoryCheckpointError(
          'The saved sandbox session does not match its memory worker.',
        );
      }
    };
    // The summary names a retained session, not necessarily the next worker.
    // A handoff can update currentAgent before the destination is prepared.
    const retained = sandbox.sessionsByAgent[sandbox.currentAgentKey];
    if (
      !retained ||
      retained.currentAgentName !== sandbox.currentAgentName ||
      retained.backendId !== sandbox.backendId ||
      !serializedValuesEqual(retained.sessionState, sandbox.sessionState)
    ) {
      throw new MemoryCheckpointError(
        'The saved sandbox session does not match its memory worker.',
      );
    }
    validateSession(sandbox.currentAgentKey, sandbox);
    for (const [key, entry] of Object.entries(sandbox.sessionsByAgent))
      validateSession(key, entry);
  }
  const agentMap = schemaVersionSupportsAgentIdentity(schemaVersion)
    ? identities.byIdentity
    : buildAgentMap(initialAgent);
  if (
    (schemaVersion === CURRENT_SCHEMA_VERSION) !==
    (stateJson.mcpApprovalAgents !== undefined ||
      binding !== undefined ||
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
  if (contextOverride) {
    // Check the reverse direction too. An ordinary saved decision must never
    // authorize a pending MCP call in the caller's live context.
    for (const { agentIdentity, approvals } of stateJson.context
      .functionApprovals ?? []) {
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
  context._validateFunctionApprovalOwners(
    stateJson.context.functionApprovals ?? [],
    agentMap,
  );
  if (schemaVersionSupportsV118State(schemaVersion)) {
    context._validateApprovalInvocations(
      stateJson.context.approvalInvocations ?? [],
      agentMap,
    );
  }
  if (contextOverride) {
    if (contextStrategy === 'merge') {
      if (schemaVersionSupportsV116State(schemaVersion)) {
        context._mergeApprovals(serializedApprovals);
        if (schemaVersionSupportsV118State(schemaVersion)) {
          context._mergeHostedMcpApprovals(
            stateJson.context.hostedMcpApprovals ?? {},
          );
        }
        context._mergeFunctionApprovals(
          stateJson.context.functionApprovals ?? [],
          agentMap,
        );
        context._mergeLegacyFunctionApprovals(
          stateJson.context.legacyFunctionApprovals ?? {},
        );
        if (schemaVersionSupportsV118State(schemaVersion)) {
          context._mergeApprovalInvocations(
            stateJson.context.approvalInvocations ?? [],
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
  if (stateJson.computerOwner)
    state._restoreComputers(contextOverride, stateJson.computerOwner, () =>
      computerCheckpointSignature(stateJson),
    );
  state._inheritMemoryRoutes(options.memoryRoot);
  state._assertMemoryOwners(identities);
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
  const expectedDelegates = new Map<string, Agent<any, any>>();
  if (binding?.targets.length) {
    const owners = new Map(
      Array.from(
        identities.memoryOwners ?? [],
        ([agent, route]) => [route, agent] as const,
      ),
    );
    for (const [callId, route] of binding.targets) {
      const owner = owners.get(route);
      if (owner) expectedDelegates.set(callId, owner);
    }
  }
  state._stageChildApprovals(expectedDelegates, contextOverride);
  // Discovery can expose its own receiver even when the caller supplied
  // a context. Keep the staged receiver independent of any overlapping
  // run started from an enablement or handoff callback.
  const capabilitySnapshotsByAgent = await state._context
    ._applicationContext()
    ._withRunInspection(async () => {
      const snapshots = await rehydrateToolSearchRuntimeTools(state, {
        agentMap,
        schemaVersion,
        serializedProcessedResponse: stateJson.lastProcessedResponse,
        expectedDelegates,
        prepareLocalInput: Boolean(
          options.prepareLocalInput &&
          (binding ||
            Object.values(stateJson.pendingAgentToolRuns ?? {}).some(
              requiresChildPreflight,
            )),
        ),
        prepareCurrentAgentForLegacyApprovals:
          !schemaVersionSupportsV116State(schemaVersion) &&
          shouldRestoreSerializedContext &&
          Object.keys(stateJson.context.approvals).length > 0,
      });
      const currentCapabilitySnapshot = snapshots.get(
        state._currentAgent as Agent<TContext, any>,
      );
      state._lastProcessedResponse = stateJson.lastProcessedResponse
        ? await deserializeProcessedResponse(
            agentMap,
            state,
            stateJson.lastProcessedResponse,
            {
              expectedDelegates,
              executionTools: currentCapabilitySnapshot!.availableTools,
              executionHandoffs: currentCapabilitySnapshot!.handoffs,
              executionFunctionToolsByCallId:
                currentCapabilitySnapshot!.functionToolsByCallId,
            },
          )
        : undefined;
      return snapshots;
    });
  if (binding) {
    checkMemoryToolTargets(
      binding.targets,
      state._lastProcessedResponse?.functions,
      identities,
      state._completedToolInvocations.get(state._currentAgent),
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
        state._currentAgent,
      ),
    );
    for (const item of interruptions) {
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
    rebindInterruptionFunctionToolStateKeys(
      interruptions,
      state._lastProcessedResponse,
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
    context._mergeApprovalStatePreservingExactKeys(
      deferredLegacyApprovalContext,
      legacyFunctionApprovalKeys,
    );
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
    for (const interruption of state.getInterruptions()) {
      context._bindLegacyApprovalInvocation(interruption);
    }
  }
  const interruptions = state.getInterruptions();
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
  // Finish validation before publishing any saved grants to a caller's
  // context. Tool discovery can yield while the agent graph is edited.
  state._serializedCurrentStep = state._currentStep;
  if (hasPendingApprovedToolInputCompaction(state)) {
    assertPendingSessionCompactionTerminalAuthority(state);
  }
  state._assertMemoryOwners();
  if (contextOverride) {
    const defer =
      options.deferCallerApprovals &&
      contextStrategy === 'merge' &&
      state._currentStep?.type === 'next_step_interruption' &&
      (state._hasProtectedActions() ||
        [...state._pendingAgentToolRuns.values()].some(requiresChildPreflight));
    const commitCandidate = defer
      ? context._withLiveDecisions(contextOverride)
      : contextOverride._cloneForRunStateDeserialization();
    if (!defer) commitCandidate._mergeApprovalState(context);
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
    if (defer) {
      // Tool placeholders and pending children can still fail recipient
      // checks in Runner.run(). Do not leak grants into unrelated runs.
      // Share the request identity so the caller can respond. Do not
      // publish any decisions until session and child preflight finish.
      for (const item of interruptions)
        contextOverride._adoptMcpApprovalRequest(item);
      state._deferCallerApprovals(contextOverride, stateJson.context.toolInput);
      context._replaceApprovalState(commitCandidate);
      return state;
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
    state._pendingCallerContext = undefined;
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
  discover?: WorkspaceDiscovery,
): Promise<void> {
  if (!state._lastProcessedResponse) {
    return;
  }

  const agentIdentity = checkpointIdentities(
    initialAgent,
    state._inheritedMemoryRoutes,
  );
  memoryCheckpointKeys(agentIdentity);
  state._assertMemoryOwners(agentIdentity);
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
      allowSerializedExecutionToolPlaceholder: false,
    },
  );
  // Validate the replacement before publishing it so callers can correct the
  // configuration and retry the same interrupted state.
  if (agentIdentity.memoryRoutes) {
    const completed = state._completedToolInvocations.get(state._currentAgent);
    checkMemoryToolTargets(
      memoryToolTargets(
        state._lastProcessedResponse.functions,
        agentIdentity,
        completed,
      ),
      rebound.functions,
      agentIdentity,
      completed,
    );
  }
  await state._assertPendingChildGuardrails(rebound.functions);
  state._assertMemoryOwners();
  if (discover || preparedChildResponses.has(state._lastProcessedResponse)) {
    preparedChildResponses.set(rebound, { discover });
    const configured = new Set(
      [
        ...(state._currentAgent.tools as Tool<TContext>[]),
        ...state.getToolSearchRuntimeTools(state._currentAgent),
      ].filter((t) => t.type === 'function'),
    );
    for (const run of rebound.functions) {
      if (
        !run.preserveToolOnExecutionRehydration &&
        !getMcpToolBinding(run.tool) &&
        !configured.has(run.tool)
      )
        executionOnlyCalls.add(run);
    }
  }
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
      const sourceAgent = getAgentToolSourceAgent(tool);
      if (sourceAgent) {
        queue.push(sourceAgent);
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
  agentIdentityKeys: ReadonlyMap<Agent<any, any>, string>,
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
      ? currentStep.data.interruptions.map((item: unknown) =>
          item instanceof RunToolApprovalItem
            ? serializeRunItem(item, agentIdentityKeys)
            : item,
        )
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
        handoff: processedHandoff,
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
      return new RunToolApprovalItem(
        parsed.data.rawItem,
        mappedAgent,
        parsed.data.toolName,
        parsed.data.functionToolStateKey,
      );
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
  currentAgent: Agent<any, any>,
): RunToolApprovalItem[] {
  if (!Array.isArray(serializedInterruptions)) {
    return [];
  }

  return serializedInterruptions
    .map((item) => deserializeInterruptionItem(item, agentMap, currentAgent))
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

function rebindInterruptionFunctionToolStateKeys<TContext>(
  interruptions: RunToolApprovalItem[],
  processedResponse: ProcessedResponse<TContext> | undefined,
  processedAgent: Agent<any, any>,
  state: RunState<TContext, Agent<any, any>>,
  schemaVersion: SupportedSchemaVersion,
): void {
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
    processedResponse.functions.map((functionCall) => [
      functionCall.toolCall.callId,
      functionCall,
    ]),
  );
  for (const interruption of interruptions) {
    if (interruption.rawItem.type !== 'function_call') {
      continue;
    }
    let stateKey: string | undefined;
    if (interruption.agent === processedAgent) {
      const run = functionsByCallId.get(interruption.rawItem.callId);
      stateKey = getFunctionToolStateKey(run?.tool);
    } else {
      stateKey = findNestedInterruptionFunctionToolStateKey(
        state,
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
    }
    if (stateKey) {
      interruption.functionToolStateKey = stateKey;
    }
  }
}

function findNestedInterruptionFunctionToolStateKey<TContext>(
  state: RunState<TContext, Agent<any, any>>,
  interruption: RunToolApprovalItem,
): string | undefined {
  if (interruption.rawItem.type !== 'function_call') {
    return undefined;
  }

  const serializedPendingStates = new Set<string>();
  for (const functionCall of state._lastProcessedResponse?.functions ?? []) {
    if (state._nestedApprovalSource(functionCall.tool) !== interruption.agent) {
      continue;
    }
    const stateKeys = getFunctionToolStateKeys(
      functionCall.tool,
      functionCall.availableFunctionTools ?? [functionCall.tool],
    );
    for (const stateKey of stateKeys) {
      const serializedState = state.getPendingAgentToolRun(
        stateKey,
        functionCall.toolCall.callId,
      );
      if (serializedState) {
        serializedPendingStates.add(serializedState);
      }
    }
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
  caller?: RunContext<TContext>;
  executionTools?: Tool<TContext>[];
  executionHandoffs?: Handoff<any, any>[];
  executionFunctionToolsByCallId?: Map<string, FunctionTool<TContext>>;
  expectedDelegates?: ReadonlyMap<string, Agent<any, any>>;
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

async function deserializeProcessedResponse<TContext = UnknownContext>(
  agentMap: Map<string, Agent<any, any>>,
  state: RunState<TContext, Agent<any, any>>,
  serializedProcessedResponse: z.infer<
    typeof serializedProcessedResponseSchema
  >,
  options: DeserializeProcessedResponseOptions<TContext> = {},
): Promise<ProcessedResponse<TContext>> {
  const currentAgent = state._currentAgent;
  const caller = options.caller ?? state._context._applicationContext();
  const allTools = options.executionTools
    ? options.executionTools
    : [
        ...((await currentAgent.getAllTools(caller)) as Tool<TContext>[]),
        ...(await getEnabledToolSearchRuntimeTools(
          state,
          currentAgent,
          caller,
        )),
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
  const shellTools = new Map(
    allTools
      .filter((tool): tool is ShellTool => tool.type === 'shell')
      .map((tool) => [tool.name, tool]),
  );
  const applyPatchTools = new Map(
    allTools
      .filter((tool): tool is ApplyPatchTool => tool.type === 'apply_patch')
      .map((tool) => [tool.name, tool]),
  );
  const mcpTools = new Map(
    allTools
      .filter(
        (tool): tool is HostedMCPTool =>
          tool.type === 'hosted_tool' &&
          tool.name === 'hosted_mcp' &&
          tool.providerData?.type === 'mcp',
      )
      .map((tool) => [tool.providerData.server_label, tool]),
  );
  const enabledHandoffs = options.executionHandoffs
    ? options.executionHandoffs
    : await currentAgent.getEnabledHandoffs(caller);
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
        const concrete =
          exactRuntimeTool ??
          resolveFunctionToolCall(functionCall.toolCall, tools);
        const placeholder = concrete
          ? undefined
          : getSerializedFunctionToolPlaceholder({
              agent: currentAgent,
              baseAgentTools,
              serializedTool: functionCall.tool,
              toolCall: functionCall.toolCall,
              toolIdentity,
              allowSerializedExecutionToolPlaceholder,
            });
        if (placeholder) {
          const owner = options.expectedDelegates?.get(
            functionCall.toolCall.callId,
          );
          if (owner) pendingCapabilityOwners.set(placeholder, owner);
        }
        const resolvedTool =
          concrete ??
          placeholder ??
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
      (shellAction) => {
        const toolName = shellAction.shell.name;
        const shellTool =
          shellTools.get(toolName) ??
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

        return {
          toolCall: shellAction.toolCall,
          shell: shellTool,
        };
      },
    ),
    applyPatchActions: (
      serializedProcessedResponse.applyPatchActions ?? []
    ).map((applyPatchAction) => {
      const toolName = applyPatchAction.applyPatch.name;
      const applyPatchTool =
        applyPatchTools.get(toolName) ??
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

      return {
        toolCall: applyPatchAction.toolCall,
        applyPatch: applyPatchTool,
      };
    }),
    mcpApprovalRequests: (
      serializedProcessedResponse.mcpApprovalRequests ?? []
    ).map((approvalRequest) => {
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
  caller = state._context._applicationContext(),
): Promise<Tool<TContext>[]> {
  return filterEnabledToolSearchRuntimeTools({
    runtimeTools: state.getToolSearchRuntimeTools(agent),
    runContext: caller,
    agent,
  });
}
