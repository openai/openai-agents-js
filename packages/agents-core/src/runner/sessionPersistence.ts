import { sha256 } from '../utils/sha256';
import type { SingleStepResult } from './steps';
import { hasHistoryOverride } from './providerRecords';
import { checkCancellation } from '../runner/cooperativeCancellation';
import { getLocalCompactionPairKey } from './toolResultCorrelation';
import {
  getMcpToolBinding,
  matchesFunctionToolRecipient,
} from '../toolIdentity';
import { UserError } from '../errors';
import {
  isOpenAIResponsesCompactionAwareSession,
  isOpenAIResponsesCompactionOwnershipAwareSession,
  isRunContextAwareSession,
  isSessionHistoryTransactionAwareSession,
  type OpenAIResponsesCompactionArgs,
  type OpenAIResponsesCompactionResult,
  type OpenAIResponsesCompactionAwareSession,
  type Session,
  type SessionHistoryTransaction,
  type SessionInputCallback,
} from '../memory/session';
import { RunResult, StreamedRunResult } from '../result';
import {
  assertPendingSessionWriteOwnership,
  capturePendingSessionWriteTerminalFinalization,
  clearPendingSessionWriteTerminalProducer,
  getPendingSessionWriteAppendItems,
  isLocalSessionToolOutput,
  ownsSessionInput,
  validSessionWriteRange,
  pendingStreamInputs,
  type PendingStreamInput,
  RunState,
  type PendingSessionWrite,
} from '../runState';
import type { RunContext } from '../runContext';
import { RunItem, type RunInputItem } from '../items';
import { AgentInputItem } from '../types';
import { ModelItem } from '../types/protocol';
import { Usage } from '../usage';
import {
  assertValidCompactionItems,
  deduplicateAgentInputItemsPreferringLatest,
  dropOrphanToolCalls,
  extractOutputItemsFromRunItems,
  toAgentInputList,
  getAgentInputItemKey,
  reasoningItemIds,
  stripReasoningItemIdForPolicy,
  trimToLatestCompaction,
  type ReasoningItemIdPolicy,
} from './items';
import logger, { logModelAndToolActionWarning } from '../logger';
import {
  consumeModelFailureUsage,
  createModelFailureUsageScope,
  getRunStateUsageRecorder,
} from './usageTracking';
import {
  buildRunItemPersistencePlan as buildCanonicalRunItemPersistencePlan,
  getBlockedOutputSessionSnapshotRunItems,
  hasPendingApprovedToolInputCompaction,
  hasTerminalToolOutputSource,
  shouldDeferInterruptedSessionItems,
  selectRunItemIndexesForBlockedOutput,
  type RunItemPersistencePlan,
} from './blockedOutputPersistence';
import {
  agentItemRangeMatches,
  getRetainedUserMessages,
  normalizeItemsForSessionPersistence,
  sessionHistoryInputKey,
  sessionItemArraysMatch,
  sessionReconciliationKey,
  storedToolOutputMatches,
} from './sessionItems';

export { selectRunItemIndexesForBlockedOutput } from './blockedOutputPersistence';

export type PreparedInputWithSessionResult = {
  preparedInput: string | AgentInputItem[];
  sessionReasoningItemIds?: Set<string>;
  sessionItems?: AgentInputItem[];
};

type SessionInputSnapshot = {
  items: AgentInputItem[] | undefined;
  inputReceipt?: Set<string | number>;
  following?: Map<AgentInputItem, RunItem>;
};

export type SessionPersistenceOptions = {
  /** Keep the stopped run's saved range for recovery if acknowledgement fails. */
  recoverStoppedWrite?: boolean;
  inputReceipt?: Set<string | number>;
  /** @internal Recover an unconfirmed live admission with the original state. */
  liveAdmission?: {
    snapshot?: SessionInputSnapshot;
    beforeWrite: () => void;
    onUncertain?: () => void;
  };
  runCompaction?: boolean;
  compactionMode?: OpenAIResponsesCompactionArgs['compactionMode'];
  outputBlocked?: boolean;
  additionalRunItems?: RunItem[];
  /** @internal Evidence captured before resuming approved tool work. */
  resumedSessionWritePreparation?: ResumedSessionWritePreparation;
  /** @internal Publish the exact checkpoint without starting Session I/O. */
  deferResumedSessionWrite?: boolean;
};

export type ResumedSessionWritePreparation = {
  readonly session: Session;
  readonly state: RunState<any, any>;
  readonly sessionId: string;
  readonly reasoningItemIdPolicy: ReasoningItemIdPolicy;
  handoffInput?: PendingSessionWrite['handoffInput'];
  unpublishedApprovals?: true;
};

const SESSION_LIMIT_UNSET = Symbol('sessionLimitUnset');
// A default read window can hide items that a replacement would clear.
const FULL_HISTORY_LIMIT = Number.MAX_SAFE_INTEGER;

export type SessionCompactionState = {
  session: Session;
  ownership: object | null;
  retainedUsers?: AgentInputItem[];
  modelExchange?: Parameters<
    OpenAIResponsesCompactionAwareSession['runCompaction']
  >[3];
};

// Ownership survives same-live resume, but never RunState serialization or a different session.
const sessionCompactionStates = new WeakMap<
  RunState<any, any>,
  SessionCompactionState
>();

export function getSessionCompactionState(
  session: Session | undefined,
  state?: RunState<any, any>,
): SessionCompactionState | undefined {
  if (!isOpenAIResponsesCompactionOwnershipAwareSession(session)) {
    return undefined;
  }
  const existing = state && sessionCompactionStates.get(state);
  if (existing?.session === session) {
    return existing;
  }
  const binding = { session, ownership: null };
  if (state) {
    sessionCompactionStates.set(state, binding);
  }
  return binding;
}

// Bind the local store before model work. An ID lookup can itself fail, so
// publishing an accepted model checkpoint must not depend on another lookup.
const checkpointSessionIds = new WeakMap<RunState<any, any>, string>();

export function bindRunSessionState(
  state: RunState<any, any>,
  binding: SessionCompactionState | undefined,
): void {
  checkpointSessionIds.delete(state);
  if (binding) {
    sessionCompactionStates.set(state, binding);
  }
}

export function retainedUsersForTurn(
  state: RunState<any, any>,
  resetReplay: boolean,
) {
  const binding = sessionCompactionStates.get(state);
  if (!binding?.retainedUsers) return;
  if (resetReplay) {
    binding.retainedUsers = undefined;
  }
  return binding.retainedUsers;
}

/** Capture final input now, but authorize compaction only after the response succeeds. */
export function prepareSessionCompactionExchange(
  session: Session | undefined,
  state: RunState<any, any>,
  input: AgentInputItem[],
  replayedRetainedUsers: boolean,
): (output: AgentInputItem[], responseId?: string) => void {
  const binding = getSessionCompactionState(session, state);
  if (!binding) {
    return () => {};
  }
  binding.modelExchange = undefined;
  const opaque = hasHistoryOverride(state._lastModelSettings);
  const snapshot = structuredClone(input);
  const reasoningItemIdPolicy = state._reasoningItemIdPolicy;
  return (output, responseId) => {
    binding.modelExchange = {
      items: [...snapshot, ...structuredClone(output)],
      ...(opaque ? { opaque: true } : {}),
      responseId,
      reasoningItemIdPolicy,
      ...(replayedRetainedUsers ? { replayedRetainedUsers: true } : {}),
    };
  };
}

async function getSessionItems(
  session: Session,
  runContext: RunContext<any> | undefined,
  limit: number | typeof SESSION_LIMIT_UNSET = SESSION_LIMIT_UNSET,
): Promise<AgentInputItem[]> {
  if (runContext && isRunContextAwareSession(session)) {
    return session.getItems(
      limit === SESSION_LIMIT_UNSET ? undefined : limit,
      runContext,
    );
  }
  return limit === SESSION_LIMIT_UNSET
    ? session.getItems()
    : session.getItems(limit);
}

async function addSessionItems(
  session: Session,
  items: AgentInputItem[],
  runContext: RunContext<any> | undefined,
  compactionState?: SessionCompactionState,
): Promise<void> {
  if (isOpenAIResponsesCompactionOwnershipAwareSession(session)) {
    await session.addItemsWithCompactionOwnership(
      items,
      compactionState?.session === session ? compactionState.ownership : null,
      runContext,
    );
    return;
  }
  if (runContext && isRunContextAwareSession(session)) {
    await session.addItems(items, runContext);
    return;
  }
  await session.addItems(items);
}

async function clearSession(
  session: Session,
  runContext: RunContext<any> | undefined,
): Promise<void> {
  if (runContext && isRunContextAwareSession(session)) {
    await session.clearSession(runContext);
    return;
  }
  await session.clearSession();
}

function canonicalizeSessionHistoryTransaction(
  transaction: SessionHistoryTransaction,
): SessionHistoryTransaction {
  let decoded: unknown;
  try {
    const encoded = JSON.stringify(transaction);
    if (encoded === undefined) {
      throw new Error('Missing JSON transaction.');
    }
    decoded = JSON.parse(encoded);
  } catch {
    throw new UserError(
      'Session history transaction cannot be represented in durable RunState JSON.',
    );
  }
  if (!decoded || typeof decoded !== 'object') {
    throw new UserError('Session history transaction is invalid.');
  }
  const record = decoded as Record<string, unknown>;
  const parseItems = (value: unknown): AgentInputItem[] => {
    if (!Array.isArray(value)) {
      throw new UserError('Session history transaction items are invalid.');
    }
    return value.map((item) => ModelItem.parse(item) as AgentInputItem);
  };
  if (record.type === 'append_items') {
    return {
      type: record.type,
      items: parseItems(record.items),
    };
  }
  if (record.type === 'replace_suffix') {
    return {
      type: record.type,
      expectedSuffix: parseItems(record.expectedSuffix),
      replacement: parseItems(record.replacement),
    };
  }
  throw new UserError('Session history transaction is invalid.');
}

function getRunItemIndexesForPendingTransaction(
  state: RunState<any, any>,
  runItems: RunItem[],
): number[] {
  const indexes = runItems.map((item) => state._generatedItems.indexOf(item));
  if (
    indexes.some((index) => index < 0) ||
    new Set(indexes).size !== indexes.length
  ) {
    throw new UserError(
      'Session history transaction run items do not belong to the current RunState.',
    );
  }
  return indexes;
}

function getSessionHistoryTransactionOperationId(
  state: RunState<any, any>,
  transactionKind: 'blocked_append' | 'accepted_replace',
  alreadyPersistedCount: number,
  persistedItemCount: number,
): string {
  return [
    state._sessionHistoryTransactionId,
    state._currentTurn,
    transactionKind,
    alreadyPersistedCount,
    persistedItemCount,
  ].join(':');
}

function buildPendingSessionHistoryTransaction(
  state: RunState<any, any>,
): SessionHistoryTransaction {
  const pending = state._pendingSessionHistoryTransaction;
  if (!pending) {
    throw new UserError('Session history transaction state is missing.');
  }
  const reasoningItemIdPolicy = state._currentTurnSessionReasoningItemIdPolicy;
  if (reasoningItemIdPolicy === undefined) {
    throw new UserError(
      'Session history transaction reasoning-item policy is missing.',
    );
  }
  const runItems = pending.runItemIndexes.map(
    (index) => state._generatedItems[index]!,
  );
  const replacementItems = pending.replaceRunItemIndexes.map(
    (index) => state._generatedItems[index]!,
  );
  const items = normalizeItemsForSessionPersistence([
    ...(state._currentTurnSessionHistoryTransactionInputItems ?? []),
    ...extractOutputItemsFromRunItems(runItems, reasoningItemIdPolicy),
  ]);
  if (pending.transactionKind === 'blocked_append') {
    if (items.length === 0) {
      throw new UserError(
        'Pending blocked session history transaction cannot be empty.',
      );
    }
    return canonicalizeSessionHistoryTransaction({
      type: 'append_items',
      items,
    });
  }

  const expectedSuffix = normalizeItemsForSessionPersistence(
    extractOutputItemsFromRunItems(replacementItems, reasoningItemIdPolicy),
  );
  if (expectedSuffix.length === 0 || items.length === 0) {
    throw new UserError(
      'Pending accepted session history transaction requires a non-empty suffix and replacement.',
    );
  }
  return canonicalizeSessionHistoryTransaction({
    type: 'replace_suffix',
    expectedSuffix,
    replacement: items,
  });
}

function getEffectiveSessionReasoningItemIdPolicy(
  session: Session,
  state: RunState<any, any>,
): ReasoningItemIdPolicy {
  return session.preserveReasoningItemIdsForPersistence?.() === true
    ? 'preserve'
    : (state._reasoningItemIdPolicy ?? 'preserve');
}

function getComparableSessionItems(
  session: Session,
  items: AgentInputItem[],
): AgentInputItem[] {
  const detachedItems = structuredClone(items);
  return structuredClone(
    session.prepareHistoryItemsForPersistenceComparison?.(detachedItems) ??
      detachedItems,
  );
}

// Only a new model turn can introduce an unpublished batch. Resolving a
// partial decision must keep the previously published siblings visible.
export function getMixedTurnSessionWrite(
  preparation: ResumedSessionWritePreparation | undefined,
  turn: SingleStepResult,
  hasOutputGuardrail: boolean,
): SessionPersistenceOptions | undefined {
  if (
    !preparation ||
    turn.nextStep.type !== 'next_step_interruption' ||
    !turn.newStepItems.some(isLocalSessionToolOutput) ||
    shouldDeferInterruptedSessionItems(preparation.state, hasOutputGuardrail)
  )
    return undefined;

  // Reuse the operation's identity, never the earlier handoff payload.
  const { session, state, sessionId, reasoningItemIdPolicy } = preparation;
  return {
    compactionMode: 'input',
    resumedSessionWritePreparation: {
      session,
      state,
      sessionId,
      reasoningItemIdPolicy,
      unpublishedApprovals: true,
    },
  };
}

export async function bindCheckpointSession(
  state: RunState<any, any>,
  session: Session,
  input: AgentInputItem[] | undefined,
) {
  // A replacement owns its own recovery evidence and never uses the append journal.
  if (input && trimToLatestCompaction(input)[0]?.type === 'compaction') return;
  if (!checkpointSessionIds.has(state)) {
    checkCancellation(state._context);
    const id =
      state._currentTurnSessionHistoryTransactionSessionId ??
      (await session.getSessionId());
    if (!id)
      throw new UserError(
        'Cannot prepare a Session append without a session ID.',
      );
    checkpointSessionIds.set(state, id);
  }
}

export async function prepareResumedSessionWrite(
  session: Session,
  state: RunState<any, any>,
): Promise<ResumedSessionWritePreparation> {
  if (state._pendingSessionWrite !== undefined) {
    throw new UserError(
      'A pending Session write must be reconciled before another append is prepared.',
    );
  }
  if (!state._resumedSessionWriteInProgress) {
    throw new UserError(
      'A resumed Session append requires exclusive ownership of its RunState.',
    );
  }
  if (
    !state.checkpointReason &&
    state._currentStep?.type !== 'next_step_interruption' &&
    !state._sessionApprovalContinuation
  ) {
    throw new UserError(
      'Only interrupted tool work or a model checkpoint can prepare a resumed Session append.',
    );
  }

  checkCancellation(state._context);
  const sessionId =
    (state._isCheckpointWrite ? checkpointSessionIds.get(state) : undefined) ??
    (await session.getSessionId());
  if (sessionId.length === 0) {
    throw new UserError(
      'Cannot prepare a Session append without a session ID.',
    );
  }
  return {
    session,
    state,
    sessionId,
    reasoningItemIdPolicy: getEffectiveSessionReasoningItemIdPolicy(
      session,
      state,
    ),
  };
}

export function acquireResumedSessionWriteOperation(
  state: RunState<any, any>,
): () => void {
  if (state._resumedSessionWriteInProgress) {
    throw new UserError(
      'The same RunState cannot resume or reconcile a Session write concurrently.',
    );
  }
  state._resumedSessionWriteInProgress = true;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      state._resumedSessionWriteInProgress = false;
    }
  };
}

function checkpointPreparedResumedSessionWrite(options: {
  session: Session;
  state: RunState<any, any>;
  preparation: ResumedSessionWritePreparation;
  checkpointInput?: AgentInputItem[];
  items: AgentInputItem[];
  alreadyPersistedCount: number;
  persistedItemCount: number;
  reasoningItemIdPolicy: ReasoningItemIdPolicy;
}): Extract<PendingSessionWrite, { phase: 'prepared' }> {
  const {
    session,
    state,
    preparation,
    items,
    alreadyPersistedCount,
    persistedItemCount,
    reasoningItemIdPolicy,
  } = options;
  if (!state._resumedSessionWriteInProgress) {
    throw new UserError(
      'A resumed Session append requires exclusive ownership of its RunState.',
    );
  }
  if (preparation.session !== session || preparation.state !== state) {
    throw new UserError(
      'Resumed Session write preparation belongs to a different runtime operation.',
    );
  }
  if (
    state._pendingSessionWrite !== undefined ||
    !validSessionWriteRange(options, state._generatedItems.length) ||
    items.length === 0 ||
    preparation.reasoningItemIdPolicy !== reasoningItemIdPolicy
  ) {
    throw new UserError('Resumed Session write preparation is stale.');
  }
  if (
    state._currentStep?.type !== 'next_step_run_again' &&
    state._currentStep?.type !== 'next_step_interruption' &&
    !hasTerminalToolOutputSource(state)
  ) {
    throw new UserError(
      'Only resumed tool work awaiting another model turn, approval, or terminal tool finalization can checkpoint a Session append.',
    );
  }
  const pendingItems = {
    ...(preparation.unpublishedApprovals && {
      unpublishedApprovals: true as const,
    }),
    sessionId: preparation.sessionId,
    ...(options.checkpointInput?.length
      ? { checkpointInput: options.checkpointInput }
      : {}),
    alreadyPersistedCount,
    persistedItemCount,
    reasoningItemIdPolicy,
  };
  const reconstructedItems = getPendingSessionWriteAppendItems(
    state,
    pendingItems,
  );
  if (
    reconstructedItems.length !== items.length ||
    !agentItemRangeMatches(reconstructedItems, items, 0)
  ) {
    throw new UserError(
      'Resumed Session write items do not match their canonical RunState owners.',
    );
  }
  const pending: Extract<PendingSessionWrite, { phase: 'prepared' }> = {
    phase: 'prepared',
    ...pendingItems,
    handoffInput: preparation.handoffInput,
    terminalToolFinalization:
      capturePendingSessionWriteTerminalFinalization(state),
  };
  // A new append supersedes the compaction marker for the previous prefix.
  state._currentTurnSessionWriteCompactedItemCount = undefined;
  state._pendingSessionWrite = structuredClone(pending);
  assertPendingSessionWriteOwnership(state, pending);
  return pending;
}

function getComparablePendingWriteItems(
  session: Session,
  items: AgentInputItem[],
): AgentInputItem[] {
  if (
    isOpenAIResponsesCompactionOwnershipAwareSession(session) &&
    session.preparePendingWriteForComparison
  ) {
    return structuredClone(
      session.preparePendingWriteForComparison(structuredClone(items)),
    );
  }
  return getComparableSessionItems(session, items);
}

function getPendingStorageAppend(
  session: Session,
  state: RunState<any, any>,
  pending: PendingSessionWrite,
): AgentInputItem[] {
  return prepareCompactionApprovalsForStorage(
    session,
    state,
    getPendingSessionWriteAppendItems(state, pending),
    pending,
  );
}

function sessionAppendEvidence(
  session: Session,
  storedItems: AgentInputItem[],
  appendItems: AgentInputItem[],
) {
  const beforeItems = getComparablePendingWriteItems(session, storedItems);
  const comparableAppendItems = getComparablePendingWriteItems(
    session,
    appendItems,
  );
  const combinedItems = getComparablePendingWriteItems(session, [
    ...storedItems,
    ...appendItems,
  ]);
  const expectedCombinedItems = [...beforeItems, ...comparableAppendItems];
  if (
    beforeItems.length !== storedItems.length ||
    comparableAppendItems.length !== appendItems.length ||
    combinedItems.length !== storedItems.length + appendItems.length
  ) {
    throw new UserError(
      'Session persistence comparison must preserve stored item boundaries.',
    );
  }
  if (!sessionItemArraysMatch(combinedItems, expectedCombinedItems)) {
    throw new UserError(
      'Session history changed before a prepared resumed write could be completed safely.',
    );
  }
  return { beforeItems, comparableAppendItems };
}

function promotePreparedSessionWrite(
  session: Session,
  state: RunState<any, any>,
  storedItems: AgentInputItem[],
) {
  const pending = state._pendingSessionWrite;
  if (pending?.phase !== 'prepared') {
    throw new UserError('Prepared Session write state is missing.');
  }
  assertPendingSessionWriteOwnership(state, pending);
  const appendItems = getPendingStorageAppend(session, state, pending);
  const appendReady: Extract<PendingSessionWrite, { phase: 'append_ready' }> = {
    ...pending,
    phase: 'append_ready',
    ...sessionAppendEvidence(session, storedItems, appendItems),
  };
  state._pendingSessionWrite = structuredClone(appendReady);
  assertPendingSessionWriteOwnership(state, appendReady);
  return { appendReady, appendItems };
}

async function appendPreparedResumedSessionWrite(options: {
  session: Session;
  state: RunState<any, any>;
  preparation: ResumedSessionWritePreparation;
}): Promise<void> {
  const { session, state, preparation } = options;
  checkCancellation(state._context);
  const sessionId = await session.getSessionId();
  if (sessionId !== preparation.sessionId) {
    throw new UserError(
      'A prepared Session write belongs to a different session and cannot be resumed safely.',
    );
  }
  checkCancellation(state._context);
  const storedItems = await getSessionItems(session, state._context);
  const { appendItems } = promotePreparedSessionWrite(
    session,
    state,
    storedItems,
  );
  checkCancellation(state._context);
  await addSessionItems(
    session,
    appendItems,
    state._context,
    getSessionCompactionState(session, state),
  );
}

// Compaction can replace the checked Session history before its promise rejects.
const verifiedCompactionSelections = new WeakMap<
  PendingSessionWrite,
  {
    state: RunState<any, any>;
    index: number | undefined;
    callId: string;
    output: string;
  }
>();

// Locate the selected result relative to the end of its Session write range.
// A live producer still owns its output. A restored selection needs its own evidence.
function restoredTerminalRange(
  state: RunState<any, any>,
  pending: PendingSessionWrite,
) {
  const selection = pending.terminalToolFinalization;
  const index = selection?.selectedGeneratedItemIndex;
  const verified = verifiedCompactionSelections.get(pending);
  if (
    verified?.state === state &&
    verified.index === index &&
    verified.callId === selection?.selectedCallId &&
    verified.output === selection.finalOutput
  ) {
    return undefined;
  }
  if (
    state._serializedCurrentStep !== state._currentStep ||
    index === undefined
  )
    return undefined;
  const inAppend = index >= pending.alreadyPersistedCount;
  const rangeEnd = inAppend
    ? pending.persistedItemCount
    : pending.alreadyPersistedCount;
  const items = normalizeItemsForSessionPersistence(
    extractOutputItemsFromRunItems(
      state._generatedItems.slice(index, rangeEnd),
      pending.reasoningItemIdPolicy,
    ),
  );
  return { inAppend, items };
}

function assertTerminalRange(
  state: RunState<any, any>,
  session: Session,
  pending: PendingSessionWrite,
  items: AgentInputItem[],
  history: AgentInputItem[],
) {
  const selected = items[0];
  // The Session must corroborate the checkpoint's selected call and every model-visible
  // block even when the application's comparison adapter discards fields.
  const stored = history[history.length - items.length];
  const selection = pending.terminalToolFinalization;
  const producer = state._lastProcessedResponse?.functions.find(
    ({ toolCall }) => toolCall.callId === selection?.selectedCallId,
  );
  const isMcpTool =
    !!producer &&
    (getMcpToolBinding(producer.tool) !== null ||
      (typeof producer.mcpToolBinding === 'object' &&
        producer.mcpToolBinding !== null));
  const finalOutput = selection?.finalOutput;
  // Compare the complete records in the backend's representation. For structured output,
  // the independent proof below checks the original blocks against this exact stored output.
  const comparisonItems =
    selected?.type === 'function_call_result' &&
    stored?.type === 'function_call_result' &&
    Array.isArray(stored.output)
      ? [{ ...selected, output: stored.output }, ...items.slice(1)]
      : items;
  const expected = getComparableSessionItems(session, comparisonItems);
  if (
    selected?.type !== 'function_call_result' ||
    stored?.type !== 'function_call_result' ||
    selected.callId !== stored.callId ||
    finalOutput === undefined ||
    !storedToolOutputMatches(
      selected.output,
      stored.output,
      finalOutput,
      isMcpTool,
      producer?.tool.outputSchema !== undefined &&
        matchesFunctionToolRecipient(
          producer.mcpToolBinding ?? null,
          producer.tool,
        ),
    ) ||
    expected.length !== items.length ||
    !agentItemRangeMatches(
      getComparableSessionItems(session, history),
      expected,
      history.length - expected.length,
    )
  ) {
    throw new UserError(
      'The restored terminal tool output could not be verified against the saved Session result. Continue the live RunState or start a new run.',
    );
  }
  return {
    state,
    index: pending.terminalToolFinalization?.selectedGeneratedItemIndex,
    callId: stored.callId,
    output: finalOutput,
  };
}

function needsSessionAppend(
  currentItems: AgentInputItem[],
  {
    beforeItems,
    comparableAppendItems,
  }: ReturnType<typeof sessionAppendEvidence>,
): boolean {
  if (sessionItemArraysMatch(currentItems, beforeItems)) return true;
  if (
    sessionItemArraysMatch(currentItems, [
      ...beforeItems,
      ...comparableAppendItems,
    ])
  )
    return false;
  throw new UserError(
    'Session history changed while a resumed write was unacknowledged and cannot be reconciled safely.',
  );
}

function comparableStoredItems(
  session: Session,
  storedItems: AgentInputItem[],
) {
  const currentItems = getComparablePendingWriteItems(session, storedItems);
  if (currentItems.length !== storedItems.length) {
    throw new UserError(
      'Session persistence comparison must preserve stored item boundaries.',
    );
  }
  return currentItems;
}

export function shouldPersistStoppedToolTurn(
  result: RunResult<any, any>,
  tracker: SessionPersistenceTracker | undefined,
): boolean {
  const state = result.state;
  if (
    state._currentStep?.type !== 'next_step_run_again' ||
    state.checkpointReason ||
    tracker?.tracksLiveInput
  ) {
    return false;
  }
  return result.newItems.some((item, index) => {
    if (
      index < state._currentTurnPersistedItemCount ||
      item.type !== 'tool_call_output_item'
    )
      return false;
    if (item.executionStatus === 'executed') return true;
    // A handoff can rebuild an output without copying execution metadata.
    // Consult the original invocation, but persist only the filtered history.
    if (!item.callId) return false;
    const original = state._completedToolInvocationEvidence
      .get(item.agent)
      ?.get(item.callId)?.items[1];
    return (
      original?.type === 'tool_call_output_item' &&
      original.rawItem.type === item.rawItem.type &&
      original.executionStatus === 'executed'
    );
  });
}

export function hasPendingStreamInput(state: RunState<any, any>): boolean {
  return pendingStreamInputs.has(state);
}

export function canResumeStreamInput(state: RunState<any, any>): boolean {
  return pendingStreamInputs.get(state) !== null;
}

function assertPendingWriteSessionCapability(
  session: Session,
  state: RunState<any, any>,
): void {
  if (
    state._currentTurnSessionHistoryTransactionSessionId !== undefined &&
    !isSessionHistoryTransactionAwareSession(session)
  ) {
    throw new UserError(
      'A pending transaction-aware Session write requires the same transaction-aware local Session to resume safely.',
    );
  }
}

type StreamInputReceipt = Pick<
  PendingStreamInput,
  'admittedRange' | 'inputReceipt'
>;

// Use identical windows for the baseline and the recovery read. A Session
// with a default limit may hide the previous tail after a successful append.
function inputWriteHistoryLimit(
  replace: boolean,
  receipt?: StreamInputReceipt,
): number | typeof SESSION_LIMIT_UNSET {
  return replace || receipt?.admittedRange || receipt?.inputReceipt
    ? FULL_HISTORY_LIMIT
    : SESSION_LIMIT_UNSET;
}

async function reconcileStreamInput(
  state: RunState<any, any>,
  session: Session | undefined,
  serverManagesConversation: boolean,
): Promise<void> {
  const pending = pendingStreamInputs.get(state);
  if (pending === undefined) return;
  if (pending === null) {
    throw new UserError(
      'Cannot verify Session history before the failed Session write.',
    );
  }
  if (
    !session ||
    serverManagesConversation ||
    (await session.getSessionId()) !== pending.sessionId
  ) {
    throw new UserError(
      'A pending write requires the same local Session to resume safely.',
    );
  }
  assertPendingWriteSessionCapability(session, state);
  checkCancellation(state._context);
  if (pending.operation === 'prepare') {
    await persistSessionRunItemPlan({
      session,
      state,
      persistencePlan: buildRunItemPersistencePlan(
        state,
        state._generatedItems,
        false,
        isSessionHistoryTransactionAwareSession(session),
      ),
      sessionInputItems: pending.items,
      lastResponseId: undefined,
      persistenceOptions: {
        runCompaction: false,
        recoverStoppedWrite: true,
        inputReceipt: pending.inputReceipt,
      },
    });
    pendingStreamInputs.delete(state);
    return;
  }
  const storedItems = await getSessionItems(
    session,
    state._context,
    inputWriteHistoryLimit(pending.operation !== 'append', pending),
  );
  const currentItems = comparableStoredItems(session, storedItems);
  if (
    !sessionItemArraysMatch(
      getComparablePendingWriteItems(session, pending.items),
      pending.comparableItems,
    )
  ) {
    throw new UserError(
      'Session persistence comparison changed while a write was pending.',
    );
  }
  const { operation, beforeItems, comparableItems } = pending;
  if (operation === 'append') {
    if (
      needsSessionAppend(currentItems, {
        beforeItems,
        comparableAppendItems: comparableItems,
      })
    ) {
      checkCancellation(state._context);
      await addSessionItems(
        session,
        structuredClone(pending.items),
        state._context,
        getSessionCompactionState(session, state),
      );
    }
  } else {
    // A native replacement can keep the old records behind a new replay boundary.
    const native = operation === 'replaceWithCompaction';
    const committed =
      sessionItemArraysMatch(currentItems, comparableItems) ||
      (native &&
        sessionItemArraysMatch(currentItems, [
          ...beforeItems,
          ...comparableItems,
        ]));
    if (!committed) {
      if (
        native !== Boolean(session.replaceHistoryWithCompaction) ||
        !sessionItemArraysMatch(currentItems, beforeItems)
      ) {
        throw new UserError(
          'Session history changed or replacement support differs since the failed Session write.',
        );
      }
      await replaceSessionItemsWithRecovery(
        session,
        storedItems,
        structuredClone(pending.items),
        state._context,
        pending.items,
      );
    }
  }
  if (pending.admittedRange)
    commitSessionPersistenceState({ state, ...pending.admittedRange });
  if (pending.inputReceipt) state._sessionInputReceipt = pending.inputReceipt;
  markSessionHistoryTransactionInputPersisted(state);
  pendingStreamInputs.delete(state);
}

export async function reconcilePendingSessionWriteBeforeRun(
  session: Session | undefined,
  state: RunState<any, any>,
  options: {
    serverManagesConversation: boolean;
    operationAlreadyOwned?: boolean;
  },
): Promise<'publish_approvals' | undefined> {
  const pending = state._pendingSessionWrite;
  if (pending === undefined && !hasPendingStreamInput(state)) {
    return;
  }
  if (
    options.operationAlreadyOwned === true &&
    !state._resumedSessionWriteInProgress
  ) {
    throw new UserError(
      'Pending Session write reconciliation lost exclusive RunState ownership.',
    );
  }
  const releaseOperation =
    options.operationAlreadyOwned === true
      ? undefined
      : acquireResumedSessionWriteOperation(state);
  try {
    if (!pending) {
      await reconcileStreamInput(
        state,
        session,
        options.serverManagesConversation,
      );
      return undefined;
    }
    assertPendingSessionWriteOwnership(state, pending);
    if (options.serverManagesConversation || session === undefined) {
      throw new UserError(
        'A pending Session write requires the same ordinary local Session to resume safely.',
      );
    }
    const recovered = pending.unpublishedApprovals
      ? 'publish_approvals'
      : undefined;
    if (pending.phase === 'compaction_pending') {
      await completePendingApprovedToolInputCompaction(
        session,
        state,
        restoredTerminalRange(state, pending),
      );
      return recovered;
    }
    if (
      getEffectiveSessionReasoningItemIdPolicy(session, state) !==
      pending.reasoningItemIdPolicy
    ) {
      throw new UserError(
        'Session persistence policy changed while a resumed write was pending.',
      );
    }
    assertPendingWriteSessionCapability(session, state);
    let prepared: ReturnType<typeof promotePreparedSessionWrite> | undefined;
    if (pending.phase === 'append_ready') {
      const appendItems = getPendingStorageAppend(session, state, pending);
      const comparableAppendItems = getComparablePendingWriteItems(
        session,
        appendItems,
      );
      if (
        pending.comparableAppendItems.length !== appendItems.length ||
        comparableAppendItems.length !== appendItems.length ||
        !sessionItemArraysMatch(
          comparableAppendItems,
          pending.comparableAppendItems,
        )
      ) {
        throw new UserError(
          'RunState pending Session write comparison evidence does not match the runtime Session.',
        );
      }
      prepared = { appendReady: pending, appendItems };
    }
    checkCancellation(state._context);
    const sessionId = await session.getSessionId();
    if (sessionId !== pending.sessionId) {
      throw new UserError(
        'A pending Session write belongs to a different session and cannot be resumed safely.',
      );
    }

    checkCancellation(state._context);
    const storedItems = await getSessionItems(session, state._context);
    const currentItems = comparableStoredItems(session, storedItems);
    const { appendReady, appendItems } =
      prepared ?? promotePreparedSessionWrite(session, state, storedItems);
    const needsAppend = needsSessionAppend(currentItems, appendReady);
    const range = restoredTerminalRange(state, pending);
    let verifiedSelection;
    if (range) {
      // A committed append is witnessed by the actual Session. For a write that has not
      // committed yet, bind the terminal value to the precise records about to be appended.
      const history = range.inAppend
        ? needsAppend
          ? appendItems
          : storedItems
        : storedItems.slice(0, appendReady.beforeItems.length);
      verifiedSelection = assertTerminalRange(
        state,
        session,
        pending,
        range.items,
        history,
      );
    }
    if (needsAppend) {
      checkCancellation(state._context);
      await addSessionItems(
        session,
        appendItems,
        state._context,
        getSessionCompactionState(session, state),
      );
    }

    commitSessionPersistenceState({
      state,
      persistedItemCount: pending.persistedItemCount,
      deferredRunItemIndexes: [],
    });
    const compaction = markPendingApprovedToolInputCompaction(state);
    // A Session may project the proposed records into a different stored representation.
    // Once the append settles, verify that representation before granting live retry authority.
    const readBack = needsAppend && range?.inAppend ? range : undefined;
    if (verifiedSelection && !readBack)
      verifiedCompactionSelections.set(compaction, verifiedSelection);
    await completePendingApprovedToolInputCompaction(session, state, readBack);
    return recovered;
  } finally {
    releaseOperation?.();
  }
}

export function selectRunItemsForBlockedOutput(
  items: RunItem[],
  unpersistedStartIndex = 0,
): RunItem[] {
  return selectRunItemIndexesForBlockedOutput(items, unpersistedStartIndex).map(
    (index) => items[index]!,
  );
}

export function canPersistBlockedOutputToSession(
  session: Session | undefined,
  state: RunState<any, any>,
): boolean {
  return (
    isSessionHistoryTransactionAwareSession(session) &&
    selectRunItemIndexesForBlockedOutput(
      state._generatedItems,
      state._currentTurnPersistedItemCount,
    ).length > 0
  );
}

export async function prepareSessionHistoryTransactionsForRun(
  session: Session | undefined,
  state: RunState<any, any>,
  options: { serverManagesConversation: boolean },
): Promise<void> {
  const boundSessionId = state._currentTurnSessionHistoryTransactionSessionId;
  const hasTransactionAuthority =
    boundSessionId !== undefined ||
    state._pendingSessionHistoryTransaction !== undefined ||
    state._currentTurnDeferredSessionItemIndexes.size > 0;

  if (
    hasTransactionAuthority &&
    state._pendingLegacyCompactionSessionItems !== undefined
  ) {
    throw new UserError(
      'RunState cannot combine legacy compaction reconciliation with output guardrail transaction authority.',
    );
  }
  if (!hasTransactionAuthority) {
    await reconcileLegacyCompactionSessionBeforeResume(session, state);
  }

  if (
    options.serverManagesConversation ||
    !isSessionHistoryTransactionAwareSession(session)
  ) {
    if (hasTransactionAuthority) {
      throw new UserError(
        'Output guardrail session persistence must resume with the same transaction-aware local session.',
      );
    }
    return;
  }

  checkCancellation(state._context);
  const sessionId = await session.getSessionId();
  if (boundSessionId !== undefined && boundSessionId !== sessionId) {
    throw new UserError(
      'Output guardrail session persistence belongs to a different session and cannot be resumed safely.',
    );
  }
  state._currentTurnSessionHistoryTransactionSessionId = sessionId;
  state._currentTurnSessionReasoningItemIdPolicy ??=
    getEffectiveSessionReasoningItemIdPolicy(session, state);
  state._currentTurnSessionHistoryTransactionInputItems ??= [];
  await flushPendingSessionHistoryTransaction(session, state);
  await assertBlockedSessionSuffixMatches(session, state);
}

// A transaction-bound approval can only resume on its live state. Tie the
// candidate receipt to that exact prefix so replacing or clearing the binding
// retires both. Once journaled, the receipt travels in the serialized state.
const heldInputReceipts = new WeakMap<AgentInputItem[], Set<string | number>>();

export function captureSessionHistoryTransactionInputItems(
  session: Session | undefined,
  state: RunState<any, any>,
  snapshot: SessionInputSnapshot | undefined,
): void {
  if (
    session &&
    (!isSessionHistoryTransactionAwareSession(session) ||
      state._currentTurnSessionHistoryTransactionSessionId === undefined)
  )
    return;
  const items = normalizeItemsForSessionPersistence(snapshot?.items ?? []);
  state._currentTurnSessionHistoryTransactionInputItems = items;
  if (items.length && snapshot?.inputReceipt)
    heldInputReceipts.set(items, snapshot.inputReceipt);
}

export function markSessionHistoryTransactionInputPersisted(
  state: RunState<any, any>,
): void {
  if (state._currentTurnSessionHistoryTransactionInputItems !== undefined) {
    state._currentTurnSessionHistoryTransactionInputItems = [];
  }
}

export function releaseUnusedSessionHistoryTransactionBinding(
  state: RunState<any, any>,
): void {
  if (
    state._pendingSessionWrite !== undefined ||
    state._pendingSessionHistoryTransaction !== undefined ||
    state._currentTurnBlockedSessionStartIndex !== undefined ||
    state._currentTurnDeferredSessionItemIndexes.size > 0 ||
    ownsSessionInput(state)
  ) {
    return;
  }
  clearSessionHistoryTransactionBinding(state);
}

export function releaseProvisionalSessionHistoryTransactionBinding(
  state: RunState<any, any>,
  provisionalSessionId: string | undefined,
  portableInputItems: AgentInputItem[] | undefined,
): void {
  if (
    provisionalSessionId === undefined ||
    state._currentTurnSessionHistoryTransactionSessionId !==
      provisionalSessionId ||
    state._pendingSessionHistoryTransaction !== undefined ||
    state._currentTurnBlockedSessionStartIndex !== undefined ||
    state._currentTurnDeferredSessionItemIndexes.size > 0
  ) {
    return;
  }
  clearSessionHistoryTransactionBinding(state);
  state._currentTurnSessionHistoryTransactionInputItems = portableInputItems;
}

function clearSessionHistoryTransactionBinding(
  state: RunState<any, any>,
): void {
  state._currentTurnSessionHistoryTransactionSessionId = undefined;
  state._currentTurnSessionReasoningItemIdPolicy = undefined;
  state._currentTurnSessionHistoryTransactionInputItems = undefined;
  state._currentTurnSessionHistoryTransactionCanReplaceAcceptedOutput =
    undefined;
}

function commitSessionPersistenceState(options: {
  state: RunState<any, any>;
  persistedItemCount: number;
  deferredRunItemIndexes: readonly number[];
}): void {
  const { state, persistedItemCount, deferredRunItemIndexes } = options;
  state._currentTurnPersistedItemCount = persistedItemCount;
  if (state._currentTurnSessionWriteCompactedItemCount !== persistedItemCount) {
    state._currentTurnSessionWriteCompactedItemCount = undefined;
  }
  state._currentTurnDeferredSessionItemIndexes = new Set(
    deferredRunItemIndexes,
  );
  if (deferredRunItemIndexes.length === 0) {
    state._currentTurnBlockedSessionStartIndex = undefined;
    clearSessionHistoryTransactionBinding(state);
  }
}

function markPendingApprovedToolInputCompaction(state: RunState<any, any>) {
  const pending = state._pendingSessionWrite;
  if (pending?.phase !== 'append_ready') {
    throw new UserError(
      'A settled resumed Session append is missing its compaction authority.',
    );
  }
  const {
    beforeItems: _beforeItems,
    comparableAppendItems: _comparableAppendItems,
    ...ownedCompaction
  } = pending;
  state._currentTurnSessionWriteCompactedItemCount = undefined;
  state._pendingSessionWrite = {
    ...ownedCompaction,
    phase: 'compaction_pending',
  };
  assertPendingSessionWriteOwnership(state, state._pendingSessionWrite);
  return state._pendingSessionWrite;
}

function commitApprovedToolInputCompaction(
  state: RunState<any, any>,
  persistedItemCount: number,
): void {
  const handoffInput = state._pendingSessionWrite?.handoffInput;
  if (handoffInput) {
    const input = state._deserializeHandoffInput(handoffInput);
    state._originalInput = input.originalInput;
    state._replaceGeneratedItems(input.generatedItems);
    state._currentTurnPersistedItemCount = input.generatedItems.length;
  }
  state._currentTurnSessionWriteCompactedItemCount = handoffInput
    ? state._generatedItems.length
    : persistedItemCount;
  state._pendingSessionWrite = undefined;
  clearPendingSessionWriteTerminalProducer(state);
}

async function completePendingApprovedToolInputCompaction(
  session: Session,
  state: RunState<any, any>,
  range?: ReturnType<typeof restoredTerminalRange>,
): Promise<void> {
  const pending = state._pendingSessionWrite;
  if (pending?.phase !== 'compaction_pending') {
    throw new UserError('Pending Session compaction authority is missing.');
  }
  assertPendingSessionWriteOwnership(state, pending);
  if (
    getEffectiveSessionReasoningItemIdPolicy(session, state) !==
    pending.reasoningItemIdPolicy
  ) {
    throw new UserError(
      'Session persistence policy changed while compaction was pending.',
    );
  }
  checkCancellation(state._context);
  if ((await session.getSessionId()) !== pending.sessionId) {
    throw new UserError(
      'A pending Session compaction belongs to a different session and cannot be resumed safely.',
    );
  }
  if (range) {
    checkCancellation(state._context);
    const stored = await getSessionItems(session, state._context);
    const history = range.inAppend
      ? stored
      : stored.slice(
          0,
          stored.length -
            getPendingSessionWriteAppendItems(state, pending).length,
        );
    const verified = assertTerminalRange(
      state,
      session,
      pending,
      range.items,
      history,
    );
    verifiedCompactionSelections.set(pending, verified);
  }
  await runCompactionOnSession(session, undefined, state, 'input');
  commitApprovedToolInputCompaction(state, pending.persistedItemCount);
}

async function assertBlockedSessionSuffixMatches(
  session: Session,
  state: RunState<any, any>,
): Promise<void> {
  const blockedStartIndex = state._currentTurnBlockedSessionStartIndex;
  if (blockedStartIndex === undefined) {
    return;
  }
  const canReplaceAcceptedOutput =
    state._currentTurnSessionHistoryTransactionCanReplaceAcceptedOutput;
  if (canReplaceAcceptedOutput !== true) {
    throw new UserError(
      'Accepted output cannot replace a sparse session suffix created from a serialized final step. Start a new run from the persisted session history.',
    );
  }
  const reasoningItemIdPolicy = state._currentTurnSessionReasoningItemIdPolicy;
  if (reasoningItemIdPolicy === undefined) {
    throw new UserError(
      'Blocked session history replacement authority is incomplete.',
    );
  }
  const hasDeferredItems =
    state._currentTurnDeferredSessionItemIndexes.size > 0;
  const plan = hasDeferredItems
    ? buildRunItemPersistencePlan(state, state._generatedItems, false, true)
    : undefined;
  if (hasDeferredItems && plan?.transactionKind !== 'accepted_replace') {
    throw new UserError(
      'Blocked session history replacement authority is incomplete.',
    );
  }
  const suffixRunItems = hasDeferredItems
    ? plan!.runItemsToReplace
    : state._generatedItems.slice(
        blockedStartIndex,
        state._currentTurnPersistedItemCount,
      );
  const expectedSuffix = normalizeItemsForSessionPersistence(
    extractOutputItemsFromRunItems(suffixRunItems, reasoningItemIdPolicy),
  );
  checkCancellation(state._context);
  const currentItems = await getSessionItems(session, state._context);
  const comparableCurrentItems =
    session.prepareHistoryItemsForPersistenceComparison?.(currentItems) ??
    currentItems;
  const comparableExpectedSuffix =
    session.prepareHistoryItemsForPersistenceComparison?.(expectedSuffix) ??
    expectedSuffix;
  if (
    comparableExpectedSuffix.length === 0 ||
    !agentItemRangeMatches(
      comparableCurrentItems,
      comparableExpectedSuffix,
      comparableCurrentItems.length - comparableExpectedSuffix.length,
    )
  ) {
    throw new UserError(
      'Session history suffix no longer matches the transaction precondition.',
    );
  }
}

function buildRunItemPersistencePlan(
  state: RunState<any, any>,
  items: RunItem[],
  outputBlocked: boolean,
  canUseHistoryTransactions: boolean,
) {
  const blockedSnapshot = outputBlocked
    ? getBlockedOutputSessionSnapshotRunItems(state)
    : [];
  const blockedSnapshotStart =
    state._generatedItems.length - blockedSnapshot.length;
  return buildCanonicalRunItemPersistencePlan({
    items,
    alreadyPersistedCount: state._currentTurnPersistedItemCount ?? 0,
    currentDeferredIndexes: state._currentTurnDeferredSessionItemIndexes,
    outputBlocked,
    canUseHistoryTransactions,
    blockedSnapshot:
      blockedSnapshot.length > 0 ||
      (outputBlocked &&
        canUseHistoryTransactions &&
        items.length === (state._currentTurnPersistedItemCount ?? 0))
        ? {
            items: canUseHistoryTransactions
              ? state._generatedItems.slice(blockedSnapshotStart)
              : blockedSnapshot,
            startIndex: blockedSnapshotStart,
            alreadyPersistedCount:
              state._currentTurnBlockedSessionStartIndex ??
              state._currentTurnPersistedItemCount,
          }
        : undefined,
  });
}

async function persistSessionRunItemPlan(options: {
  session: Session | undefined;
  state: RunState<any, any>;
  persistencePlan: RunItemPersistencePlan;
  sessionInputItems: AgentInputItem[] | undefined;
  lastResponseId: string | undefined;
  persistenceOptions: SessionPersistenceOptions;
}): Promise<void> {
  const {
    session,
    state,
    persistencePlan,
    sessionInputItems,
    lastResponseId,
    persistenceOptions,
  } = options;
  if (
    persistenceOptions.outputBlocked === true &&
    persistencePlan.useHistoryTransaction &&
    persistencePlan.runItemsToPersist.length === 0 &&
    (sessionInputItems?.length ?? 0) === 0
  ) {
    await prepareSessionHistoryTransactionsForRun(session, state, {
      serverManagesConversation: false,
    });
    return;
  }
  const release =
    session &&
    (state._isCheckpointWrite || persistenceOptions.recoverStoppedWrite) &&
    !state._resumedSessionWriteInProgress
      ? acquireResumedSessionWriteOperation(state)
      : undefined;
  try {
    await persistRunItemsToSession({
      session,
      state,
      inputReceipt: persistenceOptions.inputReceipt,
      liveAdmission: persistenceOptions.liveAdmission,
      recoverStoppedWrite: persistenceOptions.recoverStoppedWrite,
      newRunItems: persistencePlan.runItemsToPersist,
      runItemsToReplace: persistencePlan.runItemsToReplace,
      processedRunItemCount: persistencePlan.processedRunItemCount,
      deferredRunItemIndexes: persistencePlan.deferredRunItemIndexes,
      useHistoryTransaction: persistencePlan.useHistoryTransaction,
      transactionKind: persistencePlan.transactionKind,
      extraInputItems: sessionInputItems,
      lastResponseId: persistenceOptions.outputBlocked
        ? undefined
        : lastResponseId,
      alreadyPersistedCount: persistencePlan.alreadyPersistedCount,
      runCompaction:
        persistenceOptions.outputBlocked === true
          ? false
          : (persistenceOptions.runCompaction ?? true),
      compactionMode: persistenceOptions.compactionMode,
      resumedSessionWritePreparation:
        persistenceOptions.resumedSessionWritePreparation,
      deferResumedSessionWrite:
        persistenceOptions.deferResumedSessionWrite === true,
    });
  } catch (error) {
    // Preparation can fail before writeSessionInput records an attempted
    // append. Keep the input on the live state until the whole turn is saved.
    if (
      session &&
      persistenceOptions.recoverStoppedWrite &&
      // A later compaction failure must not replay an acknowledged append.
      state._currentTurnPersistedItemCount ===
        persistencePlan.alreadyPersistedCount &&
      !persistencePlan.useHistoryTransaction &&
      !hasPendingStreamInput(state)
    ) {
      try {
        pendingStreamInputs.set(state, {
          operation: 'prepare',
          inputReceipt: persistenceOptions.inputReceipt,
          sessionId: await session.getSessionId(),
          items: normalizeItemsForSessionPersistence(sessionInputItems ?? []),
        });
      } catch {
        pendingStreamInputs.set(state, null);
      }
    }
    throw error;
  } finally {
    release?.();
  }
}

class SessionReconciliationRecoveryError extends Error {
  readonly errors: readonly [unknown, unknown];
  readonly cause: unknown;

  constructor(
    readonly primaryError: unknown,
    readonly rollbackError: unknown,
  ) {
    super(
      'Failed to reconcile legacy compaction session history and restore the previous session contents.',
    );
    this.name = 'SessionReconciliationRecoveryError';
    this.errors = [primaryError, rollbackError];
    this.cause = primaryError;
  }
}

type PersistedInputOccurrence =
  | { type: 'owned'; index: number }
  | {
      type: 'injected';
      item: AgentInputItem;
      position: number;
      digest?: string;
    };

async function fingerprintInjections(
  injections: Extract<PersistedInputOccurrence, { type: 'injected' }>[],
) {
  await Promise.all(
    injections.map(async (entry) => {
      entry.digest = await sha256(sessionReconciliationKey(entry.item));
    }),
  );
}

type PreparedOwnedSource = {
  item: AgentInputItem;
  ownerIndex: number;
};

type PreparedOwnedSourcePosition = {
  preparedIndex: number;
  ownerIndex: number;
};

export type SessionPersistenceTracker = {
  readonly tracksLiveInput: boolean;
  setPreparedItems: (
    items?: AgentInputItem[],
    preparedInput?: string | AgentInputItem[],
  ) => void;
  setPreparedTurnItems: (
    preparedItems: AgentInputItem[],
    processedItems: AgentInputItem[],
  ) => void;
  recordTurnItems: (
    sourceItems: (AgentInputItem | undefined)[],
    filteredItems?: AgentInputItem[],
  ) => void | Promise<void>;
  getItemsForPersistence: () => AgentInputItem[] | undefined;
  getPendingInput: (
    state: RunState<any, any>,
    pending?: RunInputItem[],
  ) => SessionInputSnapshot;
  recordSentInput: (state: RunState<any, any>) => boolean;
  buildPersistInputOnce: (
    serverManagesConversation: boolean,
  ) => ((state?: RunState<any, any>) => Promise<void>) | undefined;
};

export function createSessionPersistenceTracker(options: {
  tracksLiveInput?: boolean;
  session?: Session;
  runContext?: RunContext<any>;
  compactionState?: SessionCompactionState;
  hasCallModelInputFilter: boolean;
  persistInput?: typeof saveStreamInputToSession;
  resumingFromState?: boolean;
  resumedSessionInputItems?: AgentInputItem[];
}): SessionPersistenceTracker | undefined {
  class SessionPersistenceTrackerImpl implements SessionPersistenceTracker {
    readonly tracksLiveInput =
      !!options.tracksLiveInput ||
      (!!options.resumedSessionInputItems &&
        heldInputReceipts.has(options.resumedSessionInputItems));
    private readonly session?: Session;
    private readonly runContext?: RunContext<any>;
    private readonly hasCallModelInputFilter: boolean;
    private readonly persistInput?: typeof saveStreamInputToSession;
    private originalSnapshot: AgentInputItem[] | undefined;
    private filteredSnapshot: AgentInputItem[] | undefined;
    private preparedSources: PreparedOwnedSource[] | undefined;
    private initialPreparedItems: AgentInputItem[] | undefined;
    private initialSourcePositions: PreparedOwnedSourcePosition[] | undefined;
    private ownedFilteredItems = new Map<number, AgentInputItem>();
    private persistedInputOrder: PersistedInputOccurrence[] = [];
    private processedBySource?: Map<AgentInputItem, AgentInputItem>;
    private filterSources: (AgentInputItem | undefined)[] = [];
    private sent?: {
      items: AgentInputItem[];
      inputReceipt?: Set<string | number>;
    };
    private persistedInput = false;

    constructor() {
      this.session = options.session;
      this.runContext = options.runContext;
      this.hasCallModelInputFilter = options.hasCallModelInputFilter;
      this.persistInput = options.persistInput;
      this.originalSnapshot = options.resumingFromState
        ? cloneItems(options.resumedSessionInputItems ?? [])
        : undefined;
      this.filteredSnapshot = options.resumedSessionInputItems
        ? cloneItems(options.resumedSessionInputItems)
        : undefined;
      this.preparedSources = options.resumingFromState ? [] : undefined;
      this.initialPreparedItems = options.resumingFromState ? [] : undefined;
      this.initialSourcePositions = options.resumingFromState ? [] : undefined;
    }

    setPreparedItems = (
      items?: AgentInputItem[],
      preparedInput?: string | AgentInputItem[],
    ) => {
      const sessionItems =
        items ??
        (this.session === undefined && preparedInput !== undefined
          ? toAgentInputList(preparedInput)
          : []);
      this.originalSnapshot = cloneItems(
        deduplicateAgentInputItemsPreferringLatest(sessionItems),
      );
      if (Array.isArray(preparedInput)) {
        this.preparedSources = undefined;
        this.initialPreparedItems = preparedInput;
        this.initialSourcePositions = findOwnedItemIndexes(
          preparedInput,
          sessionItems,
        );
      } else if (typeof preparedInput === 'string') {
        this.preparedSources = undefined;
        this.initialPreparedItems = sessionItems;
        this.initialSourcePositions = findOwnedItemIndexes(
          sessionItems,
          sessionItems,
        );
      } else {
        this.preparedSources = sessionItems.map((item, ownerIndex) => ({
          item,
          ownerIndex,
        }));
        this.initialPreparedItems = undefined;
        this.initialSourcePositions = undefined;
      }
      this.ownedFilteredItems.clear();
      this.persistedInputOrder = [];
    };

    setPreparedTurnItems = (
      preparedItems: AgentInputItem[],
      processedItems: AgentInputItem[],
    ) => {
      if (!this.initialPreparedItems || !this.initialSourcePositions) {
        return;
      }
      const preparedSources = mapPreparedSourcesAfterContextProcessing(
        this.initialPreparedItems,
        preparedItems,
        this.initialSourcePositions,
        { validateReplacements: false },
      );
      // Use the same occurrence mapping for generated items as for the task
      // when a sandbox capability clones the context before filtering.
      this.processedBySource =
        this.tracksLiveInput && this.hasCallModelInputFilter
          ? new Map()
          : undefined;
      this.preparedSources = mapPreparedSourcesAfterContextProcessing(
        preparedItems,
        processedItems,
        findPreparedSourcePositions(preparedItems, preparedSources),
        { processedBySource: this.processedBySource },
      );
    };

    recordTurnItems = (
      sourceItems: (AgentInputItem | undefined)[],
      filteredItems?: AgentInputItem[],
    ) => {
      if (filteredItems !== undefined) {
        if (!this.preparedSources) {
          this.filteredSnapshot = cloneItems(filteredItems);
          return;
        }
        const next = reconcilePersistableFilteredItems({
          preparedSources: this.preparedSources,
          sourceItems,
          filteredItems,
          ownedFilteredItems: this.ownedFilteredItems,
          persistedInputOrder: this.persistedInputOrder,
        });
        if (this.tracksLiveInput) this.filterSources = sourceItems;
        this.ownedFilteredItems = next.ownedFilteredItems;
        this.persistedInputOrder = next.persistedInputOrder;
        this.filteredSnapshot = next.filteredSnapshot;
        if (this.tracksLiveInput && this.session) {
          // Snapshot only occurrence fingerprints. Filters can add private
          // context that was never part of the caller's RunState input.
          const injections = next.persistedInputOrder.filter(
            (entry) => entry.type === 'injected',
          );
          if (injections.length) return fingerprintInjections(injections);
        }
        return;
      }

      this.filteredSnapshot = buildSnapshotForUnfilteredItems({
        preparedSourceCounts: this.preparedSources
          ? countItemReferences(
              this.preparedSources.map((source) => source.item),
            )
          : undefined,
        sourceItems,
        existingSnapshot: this.filteredSnapshot,
      });
    };

    getItemsForPersistence = () => {
      if (this.filteredSnapshot !== undefined) {
        return this.filteredSnapshot;
      }
      if (this.hasCallModelInputFilter) {
        return undefined;
      }
      return this.originalSnapshot;
    };

    // Compute membership, order and a candidate receipt from one retained
    // suffix. Only a successful write or reconciliation publishes the receipt.
    getPendingInput = (
      state: RunState<any, any>,
      pending: RunInputItem[] = [],
    ): SessionInputSnapshot => {
      const saved = state._sessionInputReceipt;
      if (!this.session || !this.tracksLiveInput)
        return { items: this.getItemsForPersistence() };

      const generated = state._generatedItems;
      const persisted = state._currentTurnPersistedItemCount;
      const retained = trimToLatestCompaction(generated);
      const compacted = retained[0]?.rawItem.type === 'compaction';
      const start = compacted ? generated.length - retained.length : persisted;
      const inputReceipt = new Set(saved);
      if (compacted && start >= persisted) {
        // Task ownership survives replacement. A discarded injection cannot
        // satisfy an equal addition in the replacement history.
        for (const key of inputReceipt) {
          if (typeof key === 'string') inputReceipt.delete(key);
        }
      }
      if (!this.persistedInputOrder.length) {
        const held = state._currentTurnSessionHistoryTransactionInputItems;
        // Approving a tool can write the held prefix before another model
        // request. Publish its occurrence keys with that same append.
        if (held?.length && held === options.resumedSessionInputItems) {
          return {
            items: held,
            inputReceipt: heldInputReceipts.get(held) ?? inputReceipt,
          };
        }
        return {
          items: saved ? undefined : this.getItemsForPersistence(),
          inputReceipt,
        };
      }

      // Match the actual sources passed through sandbox processing and the
      // filter. A capability can omit the marker but keep a later tool result.
      const bySource = new Map<AgentInputItem, number>();
      if (this.persistedInputOrder.some((entry) => entry.type === 'injected')) {
        const prepared = new Map(
          pending.map((item) => [item.inputId, item.rawItem]),
        );
        for (let index = start; index < generated.length; index++) {
          const item = generated[index];
          const source =
            (item.type === 'input_item'
              ? prepared.get(item.inputId)
              : undefined) ??
            extractOutputItemsFromRunItems(
              [item],
              state._reasoningItemIdPolicy,
            )[0];
          if (source)
            bySource.set(this.processedBySource?.get(source) ?? source, index);
        }
      }
      const positions = this.filterSources.map(
        (source) => source && bySource.get(source),
      );
      // When only the suffix survives context processing, its leading
      // additions belong immediately after the hidden marker. If this
      // response just introduced the marker, no source survives yet.
      let anchor =
        compacted &&
        !positions.includes(start) &&
        positions.some((position) => position !== undefined)
          ? start
          : undefined;
      let cursor = 0;
      const following = new Map<AgentInputItem, RunItem>();
      const counts = new Map<string, number>();
      const items = this.filteredSnapshot?.filter((item, index) => {
        const entry = this.persistedInputOrder[index];
        let key: string | number;
        if (entry.type === 'owned') {
          key = entry.index;
        } else {
          while (cursor < entry.position) {
            anchor = positions[cursor++] ?? anchor;
          }
          if (compacted && anchor === undefined) return false;
          const identity = entry.digest!;
          const count = counts.get(identity) ?? 0;
          counts.set(identity, count + 1);
          key = count + ':' + identity;
        }
        if (inputReceipt.has(key)) return false;
        inputReceipt.add(key);
        if (
          entry.type === 'injected' &&
          anchor !== undefined &&
          anchor >= persisted
        ) {
          following.set(item, generated[anchor]);
        }
        return true;
      });
      return { items, inputReceipt, following };
    };

    // An async filter can finish after cancellation. Cleanup belongs to the
    // last dispatched request, even if a later snapshot has been prepared.
    recordSentInput = (state: RunState<any, any>) => {
      if (!this.tracksLiveInput || !this.session) return false;
      const { items, inputReceipt } = this.getPendingInput(state);
      if (!items?.length) {
        this.sent = undefined;
        return false;
      }
      this.sent = { items, inputReceipt };
      return true;
    };

    buildPersistInputOnce = (serverManagesConversation: boolean) => {
      if (!this.session || serverManagesConversation) {
        return undefined;
      }
      const persistInput = this.persistInput ?? saveStreamInputToSession;
      return async (state?: RunState<any, any>) => {
        if (this.persistedInput) {
          return;
        }
        const itemsToPersist = this.tracksLiveInput
          ? this.sent?.items
          : this.getItemsForPersistence();
        if (!itemsToPersist || itemsToPersist.length === 0) {
          return;
        }
        this.persistedInput = true;
        if (state || options.compactionState) {
          await persistInput(
            this.session,
            itemsToPersist,
            this.runContext,
            options.compactionState,
            state,
            this.sent?.inputReceipt,
          );
        } else {
          await persistInput(this.session, itemsToPersist, this.runContext);
        }
      };
    };
  }

  return new SessionPersistenceTrackerImpl();
}

function cloneItems(items: AgentInputItem[]): AgentInputItem[] {
  return items.map((item) => structuredClone(item));
}

function countItemReferences(
  items: AgentInputItem[],
): Map<AgentInputItem, number> {
  const counts = new Map<AgentInputItem, number>();
  for (const item of items) {
    counts.set(item, (counts.get(item) ?? 0) + 1);
  }
  return counts;
}

function findOwnedItemIndexes(
  preparedInput: AgentInputItem[],
  ownedItems: AgentInputItem[],
): PreparedOwnedSourcePosition[] {
  const remainingOwnerIndexes = new Map<AgentInputItem, number[]>();
  for (const [ownerIndex, item] of ownedItems.entries()) {
    const indexes = remainingOwnerIndexes.get(item) ?? [];
    indexes.push(ownerIndex);
    remainingOwnerIndexes.set(item, indexes);
  }
  const positions: PreparedOwnedSourcePosition[] = [];
  for (const [index, item] of preparedInput.entries()) {
    const ownerIndex = remainingOwnerIndexes.get(item)?.shift();
    if (ownerIndex === undefined) {
      continue;
    }
    positions.push({ preparedIndex: index, ownerIndex });
  }
  return positions;
}

function findPreparedSourcePositions(
  preparedItems: AgentInputItem[],
  preparedSources: PreparedOwnedSource[],
): PreparedOwnedSourcePosition[] {
  const remainingOwnerIndexes = new Map<AgentInputItem, number[]>();
  for (const source of preparedSources) {
    const indexes = remainingOwnerIndexes.get(source.item) ?? [];
    indexes.push(source.ownerIndex);
    remainingOwnerIndexes.set(source.item, indexes);
  }
  const positions: PreparedOwnedSourcePosition[] = [];
  for (const [preparedIndex, item] of preparedItems.entries()) {
    const ownerIndex = remainingOwnerIndexes.get(item)?.shift();
    if (ownerIndex !== undefined) {
      positions.push({ preparedIndex, ownerIndex });
    }
  }
  return positions;
}

function mapPreparedSourcesAfterContextProcessing(
  preparedItems: AgentInputItem[],
  processedItems: AgentInputItem[],
  preparedSourcePositions: PreparedOwnedSourcePosition[],
  options: {
    validateReplacements?: boolean;
    processedBySource?: Map<AgentInputItem, AgentInputItem>;
  } = {},
): PreparedOwnedSource[] {
  const ownerIndexByPreparedIndex = new Map(
    preparedSourcePositions.map(({ preparedIndex, ownerIndex }) => [
      preparedIndex,
      ownerIndex,
    ]),
  );
  const preparedIndexesByReference = new Map<AgentInputItem, number[]>();
  const preparedIndexesByKey = new Map<string, number[]>();
  for (const [index, item] of preparedItems.entries()) {
    const referenceIndexes = preparedIndexesByReference.get(item) ?? [];
    referenceIndexes.push(index);
    preparedIndexesByReference.set(item, referenceIndexes);

    const key = getAgentInputItemKey(item);
    const keyIndexes = preparedIndexesByKey.get(key) ?? [];
    keyIndexes.push(index);
    preparedIndexesByKey.set(key, keyIndexes);
  }

  const mappedPreparedIndexes = new Array<number | undefined>(
    processedItems.length,
  );
  const usedPreparedIndexes = new Set<number>();
  const ambiguousKeys = new Set<string>();
  const ambiguousProcessedIndexes = new Set<number>();

  const mapOccurrences = <T>(
    processedIndexesByIdentity: Map<T, number[]>,
    preparedIndexesByIdentity: Map<T, number[]>,
  ) => {
    for (const [identity, processedIndexes] of processedIndexesByIdentity) {
      const availablePreparedIndexes = (
        preparedIndexesByIdentity.get(identity) ?? []
      ).filter((index) => !usedPreparedIndexes.has(index));
      const availableProcessedIndexes = processedIndexes.filter(
        (index) => mappedPreparedIndexes[index] === undefined,
      );

      for (
        let index = 0;
        index <
        Math.min(
          availableProcessedIndexes.length,
          availablePreparedIndexes.length,
        );
        index++
      ) {
        const processedIndex = availableProcessedIndexes[index];
        const preparedIndex = availablePreparedIndexes[index];
        if (processedIndex === undefined || preparedIndex === undefined) {
          continue;
        }
        mappedPreparedIndexes[processedIndex] = preparedIndex;
        usedPreparedIndexes.add(preparedIndex);
      }
    }
  };

  const processedIndexesByReference = new Map<AgentInputItem, number[]>();
  for (const [index, item] of processedItems.entries()) {
    const indexes = processedIndexesByReference.get(item) ?? [];
    indexes.push(index);
    processedIndexesByReference.set(item, indexes);
  }
  mapOccurrences(processedIndexesByReference, preparedIndexesByReference);
  const referenceMappedPreparedIndexes = new Set(usedPreparedIndexes);
  for (const [item, processedIndexes] of processedIndexesByReference) {
    const preparedIndexes = preparedIndexesByReference.get(item);
    if (preparedIndexes === undefined) {
      continue;
    }
    const preparedCount = preparedIndexes.length;
    for (const processedIndex of processedIndexes.slice(preparedCount)) {
      ambiguousKeys.add(getAgentInputItemKey(item));
      ambiguousProcessedIndexes.add(processedIndex);
    }
  }

  const processedIndexesByKey = new Map<string, number[]>();
  for (const [index, item] of processedItems.entries()) {
    if (
      mappedPreparedIndexes[index] !== undefined ||
      ambiguousProcessedIndexes.has(index)
    ) {
      continue;
    }
    const key = getAgentInputItemKey(item);
    const indexes = processedIndexesByKey.get(key) ?? [];
    indexes.push(index);
    processedIndexesByKey.set(key, indexes);
  }
  const availablePreparedCountByKey = new Map<string, number>();
  for (const [key, indexes] of preparedIndexesByKey) {
    availablePreparedCountByKey.set(
      key,
      indexes.filter((index) => !usedPreparedIndexes.has(index)).length,
    );
  }
  for (const [key, indexes] of processedIndexesByKey) {
    const availablePreparedCount = availablePreparedCountByKey.get(key) ?? 0;
    if (
      preparedIndexesByKey.has(key) &&
      indexes.length > availablePreparedCount
    ) {
      ambiguousKeys.add(key);
      indexes.forEach((index) => ambiguousProcessedIndexes.add(index));
    }
  }

  // Reserve unchanged positional clones before matching equal-content occurrences globally.
  // Otherwise, an earlier removed occurrence can steal a later clone's prepared position and
  // cause an injected replacement to inherit the clone's Session ownership. Equal-sized key
  // groups retain forward occurrence matching because unrelated insertions may shift the group.
  for (const [index, item] of processedItems.entries()) {
    const preparedItem = preparedItems[index];
    const key = getAgentInputItemKey(item);
    if (
      mappedPreparedIndexes[index] !== undefined ||
      ambiguousProcessedIndexes.has(index) ||
      preparedItem === undefined ||
      usedPreparedIndexes.has(index) ||
      key !== getAgentInputItemKey(preparedItem) ||
      (processedIndexesByKey.get(key)?.length ?? 0) >=
        (availablePreparedCountByKey.get(key) ?? 0)
    ) {
      continue;
    }
    mappedPreparedIndexes[index] = index;
    usedPreparedIndexes.add(index);
  }

  // Public capabilities may return clones. Resolve remaining occurrences against the complete
  // prepared sequence so callback reordering and equal-content history retain their ownership.
  const matchableProcessedIndexesByKey = new Map(
    [...processedIndexesByKey].filter(([, indexes]) =>
      indexes.every((index) => !ambiguousProcessedIndexes.has(index)),
    ),
  );
  mapOccurrences(matchableProcessedIndexesByKey, preparedIndexesByKey);

  const remainingProcessedIndexes = processedItems
    .map((_, index) => index)
    .filter(
      (index) =>
        mappedPreparedIndexes[index] === undefined &&
        !ambiguousProcessedIndexes.has(index),
    );
  const remainingPreparedIndexes = preparedItems
    .map((_, index) => index)
    .filter(
      (index) =>
        !usedPreparedIndexes.has(index) &&
        !ambiguousKeys.has(getAgentInputItemKey(preparedItems[index]!)),
    );

  // Preserve the explicitly supported whole-context single-item rewrite. Once any surrounding
  // occurrence exists, an unmatched item could instead be a deletion plus an injection, so leave
  // it unowned rather than assigning Session provenance from matching residual cardinality alone.
  if (
    options.validateReplacements !== false &&
    preparedItems.length === 1 &&
    processedItems.length === 1 &&
    remainingProcessedIndexes.length === 1 &&
    remainingPreparedIndexes.length === 1
  ) {
    const processedIndex = remainingProcessedIndexes[0];
    const preparedIndex = remainingPreparedIndexes[0];
    if (processedIndex !== undefined && preparedIndex !== undefined) {
      mappedPreparedIndexes[processedIndex] = preparedIndex;
      usedPreparedIndexes.add(preparedIndex);
    }
  }

  const hasUnmatchedProcessedItem = remainingProcessedIndexes.some(
    (index) => mappedPreparedIndexes[index] === undefined,
  );
  const hasUnmatchedOwnedItem = remainingPreparedIndexes.some(
    (index) =>
      !usedPreparedIndexes.has(index) && ownerIndexByPreparedIndex.has(index),
  );
  const hasUnprovenOwnedClone = [...preparedIndexesByKey.values()].some(
    (indexes) =>
      indexes.some((index) => ownerIndexByPreparedIndex.has(index)) &&
      indexes.some((index) => !ownerIndexByPreparedIndex.has(index)) &&
      indexes.some(
        (index) =>
          ownerIndexByPreparedIndex.has(index) &&
          usedPreparedIndexes.has(index) &&
          !referenceMappedPreparedIndexes.has(index),
      ) &&
      indexes.some((index) => !usedPreparedIndexes.has(index)),
  );
  if (
    options.validateReplacements !== false &&
    hasUnmatchedProcessedItem &&
    (hasUnmatchedOwnedItem || hasUnprovenOwnedClone)
  ) {
    throw new UserError(
      'Capability.processContext() cannot replace Session-owned input without preserving its identity. Use callModelInputFilter for persistence-aware input replacement.',
    );
  }

  return processedItems.flatMap((item, index) => {
    const preparedIndex = mappedPreparedIndexes[index];
    if (preparedIndex !== undefined && options.processedBySource) {
      options.processedBySource.set(preparedItems[preparedIndex]!, item);
    }
    const ownerIndex =
      preparedIndex === undefined
        ? undefined
        : ownerIndexByPreparedIndex.get(preparedIndex);
    return ownerIndex === undefined ? [] : [{ item, ownerIndex }];
  });
}

/**
 * Maps selected input occurrences through sandbox capability context processing.
 */
export function mapOwnedInputItemsAfterContextProcessing(
  preparedItems: AgentInputItem[],
  processedItems: AgentInputItem[],
  ownedItems: AgentInputItem[],
): Array<{ item: AgentInputItem; ownerIndex: number }> {
  return mapPreparedSourcesAfterContextProcessing(
    preparedItems,
    processedItems,
    findOwnedItemIndexes(preparedItems, ownedItems),
  );
}

function reconcilePersistableFilteredItems(options: {
  preparedSources: PreparedOwnedSource[];
  sourceItems: (AgentInputItem | undefined)[];
  filteredItems: AgentInputItem[];
  ownedFilteredItems: Map<number, AgentInputItem>;
  persistedInputOrder: PersistedInputOccurrence[];
}): {
  ownedFilteredItems: Map<number, AgentInputItem>;
  persistedInputOrder: PersistedInputOccurrence[];
  filteredSnapshot: AgentInputItem[];
} {
  const {
    preparedSources,
    sourceItems,
    filteredItems,
    ownedFilteredItems,
    persistedInputOrder,
  } = options;
  const sourceOwnerIndexes = new Map<AgentInputItem, number[]>();
  for (const source of preparedSources) {
    const ownerIndexes = sourceOwnerIndexes.get(source.item) ?? [];
    ownerIndexes.push(source.ownerIndex);
    sourceOwnerIndexes.set(source.item, ownerIndexes);
  }
  const sourceOccurrences = new Map<AgentInputItem, number>();
  const representedOwnedIndexes = new Set<number>();
  const currentOrder: PersistedInputOccurrence[] = [];
  const nextOwnedFilteredItems = new Map(ownedFilteredItems);

  for (let i = 0; i < filteredItems.length; i++) {
    const filteredItem = filteredItems[i];
    if (!filteredItem) {
      continue;
    }
    const source = sourceItems[i];
    if (source && typeof source === 'object') {
      const occurrence = sourceOccurrences.get(source) ?? 0;
      sourceOccurrences.set(source, occurrence + 1);
      const ownedIndex = sourceOwnerIndexes.get(source)?.[occurrence];
      if (ownedIndex !== undefined) {
        representedOwnedIndexes.add(ownedIndex);
        nextOwnedFilteredItems.set(ownedIndex, structuredClone(filteredItem));
        currentOrder.push({ type: 'owned', index: ownedIndex });
      }
      continue;
    }
    // Items without a source were injected by the callback. Preserve them without attempting
    // content-based identity matching, which could collapse ordinary messages.
    currentOrder.push({
      type: 'injected',
      position: i,
      item: structuredClone(filteredItem),
    });
  }

  const nextPersistedInputOrder = persistedInputOrder.filter(
    (occurrence) =>
      occurrence.type === 'owned' &&
      !representedOwnedIndexes.has(occurrence.index),
  );
  nextPersistedInputOrder.push(...currentOrder);

  return {
    ownedFilteredItems: nextOwnedFilteredItems,
    persistedInputOrder: nextPersistedInputOrder,
    filteredSnapshot: nextPersistedInputOrder.flatMap((occurrence) => {
      if (occurrence.type === 'injected') {
        return [structuredClone(occurrence.item)];
      }
      const item = nextOwnedFilteredItems.get(occurrence.index);
      return item ? [structuredClone(item)] : [];
    }),
  };
}

function buildSnapshotForUnfilteredItems(options: {
  preparedSourceCounts: Map<AgentInputItem, number> | undefined;
  sourceItems: (AgentInputItem | undefined)[];
  existingSnapshot: AgentInputItem[] | undefined;
}): AgentInputItem[] {
  const { preparedSourceCounts, sourceItems, existingSnapshot } = options;
  if (!preparedSourceCounts) {
    const filtered = sourceItems
      .filter((item): item is AgentInputItem => Boolean(item))
      .map((item) => structuredClone(item));
    return filtered.length > 0
      ? filtered
      : existingSnapshot === undefined
        ? []
        : existingSnapshot;
  }

  const filtered: AgentInputItem[] = [];
  const includedSourceCounts = new Map<AgentInputItem, number>();
  for (const item of sourceItems) {
    if (!item) {
      continue;
    }
    const preparedOccurrences = preparedSourceCounts.get(item) ?? 0;
    const includedOccurrences = includedSourceCounts.get(item) ?? 0;
    if (includedOccurrences >= preparedOccurrences) {
      continue;
    }
    includedSourceCounts.set(item, includedOccurrences + 1);
    filtered.push(structuredClone(item));
  }
  if (filtered.length > 0) {
    return filtered;
  }
  return existingSnapshot === undefined ? [] : existingSnapshot;
}

export async function saveToSession(
  session: Session | undefined,
  sessionInputItems: AgentInputItem[] | undefined,
  result: RunResult<any, any>,
  options: SessionPersistenceOptions = {},
): Promise<void> {
  const state = result.state;
  const additionalRunItems = options.additionalRunItems ?? [];
  if (additionalRunItems.length > 0) {
    const { additionalRunItems: _additionalRunItems, ...baseOptions } = options;
    await saveToSession(session, sessionInputItems, result, {
      ...baseOptions,
      runCompaction: false,
    });
    await persistRunItemsToSession({
      session,
      state,
      newRunItems: additionalRunItems,
      runItemsToReplace: [],
      processedRunItemCount: additionalRunItems.length,
      deferredRunItemIndexes: [],
      useHistoryTransaction: false,
      extraInputItems: [],
      lastResponseId: result.lastResponseId,
      alreadyPersistedCount: state._currentTurnPersistedItemCount,
      runCompaction: options.runCompaction ?? true,
      compactionMode: options.compactionMode,
    });
    return;
  }
  const persistencePlan = buildRunItemPersistencePlan(
    state,
    result.newItems,
    options.outputBlocked === true,
    isSessionHistoryTransactionAwareSession(session),
  );

  if (
    typeof process !== 'undefined' &&
    process.env?.OPENAI_AGENTS__DEBUG_SAVE_SESSION
  ) {
    console.debug(
      'saveToSession:newRunItems',
      persistencePlan.runItemsToPersist.map((item) => item.type),
    );
  }

  await persistSessionRunItemPlan({
    session,
    state,
    persistencePlan,
    sessionInputItems,
    lastResponseId: result.lastResponseId,
    persistenceOptions: options,
  });
}

export async function saveStreamInputToSession(
  session: Session | undefined,
  sessionInputItems: AgentInputItem[] | undefined,
  runContext?: RunContext<any>,
  compactionState?: SessionCompactionState,
  state?: RunState<any, any>,
  inputReceipt?: Set<string | number>,
): Promise<void> {
  if (!session) {
    return;
  }
  if (!sessionInputItems || sessionInputItems.length === 0) {
    return;
  }
  const sanitizedInput = normalizeItemsForSessionPersistence(sessionInputItems);
  const compactedInput = trimToLatestCompaction(sanitizedInput);
  assertPersistableCompactionBoundary(compactedInput);
  if (compactedInput[0]?.type !== 'compaction') {
    if (state?.checkpointReason) {
      // A guarded pause owns its input, never the held output.
      await persistSessionRunItemPlan({
        session,
        state,
        persistencePlan: buildRunItemPersistencePlan(
          state,
          state._generatedItems.slice(0, state._currentTurnPersistedItemCount),
          false,
          false,
        ),
        sessionInputItems: sanitizedInput,
        lastResponseId: undefined,
        persistenceOptions: { runCompaction: false, inputReceipt },
      });
      return;
    }
    checkCancellation(runContext);
    if (!state) {
      await addSessionItems(
        session,
        sanitizedInput,
        runContext,
        compactionState,
      );
      return;
    }
  }
  await writeSessionInput(
    session,
    compactedInput,
    state,
    runContext,
    compactionState,
    { inputReceipt },
  );
  if (state && inputReceipt) state._sessionInputReceipt = inputReceipt;
}

// Stream cleanup and live admission both need to know whether a rejected
// write committed. Capture evidence before calling a possibly mutating Session.
async function writeSessionInput(
  session: Session,
  input: AgentInputItem[],
  state: RunState<any, any> | undefined,
  runContext?: RunContext<any>,
  compactionState?: SessionCompactionState,
  receipt?: StreamInputReceipt,
  admission?: SessionPersistenceOptions['liveAdmission'],
) {
  const { inputReceipt, admittedRange } = receipt ?? {};
  const replace = input[0]?.type === 'compaction';
  const limit = inputWriteHistoryLimit(replace, receipt);
  let sessionId = '';
  let pending: PendingStreamInput | null = null;
  if (state) {
    try {
      sessionId = await session.getSessionId();
    } catch {
      // A successful write does not require recovery evidence.
    }
  }
  if (admission && !replace && state?.checkpointReason) {
    const bound = checkpointSessionIds.get(state);
    if (!sessionId || (bound !== undefined && sessionId !== bound))
      throw new UserError('A checkpoint admission requires the same Session.');
  }
  let previousItems: AgentInputItem[] | undefined;
  let items: AgentInputItem[] = [];
  if (replace) {
    try {
      previousItems = await getSessionItems(session, runContext, limit);
    } catch (error) {
      // Without the original history we cannot safely clear the Session.
      if (state && !admission) pendingStreamInputs.set(state, null);
      throw error;
    }
    try {
      items = structuredClone(input);
      if (sessionId) {
        pending = {
          sessionId,
          admittedRange,
          items,
          operation: session.replaceHistoryWithCompaction
            ? 'replaceWithCompaction'
            : 'replace',
          beforeItems: comparableStoredItems(session, previousItems),
          comparableItems: comparableStoredItems(session, input),
        };
      }
    } catch {
      // Rollback can still compare a snapshot without a Session ID.
    }
  } else {
    let evidence: ReturnType<typeof sessionAppendEvidence> | undefined;
    try {
      checkCancellation(runContext);
      if (sessionId) {
        evidence = sessionAppendEvidence(
          session,
          await getSessionItems(session, runContext, limit),
          input,
        );
      }
    } catch {
      // A successful append does not require a comparable baseline.
    }
    items = structuredClone(input);
    if (evidence) {
      pending = {
        sessionId,
        admittedRange,
        items,
        operation: 'append',
        beforeItems: evidence.beforeItems,
        comparableItems: evidence.comparableAppendItems,
      };
    }
  }

  // Cancellation before dispatch leaves recovery with the current owner.
  admission?.beforeWrite();
  try {
    if (previousItems) {
      await replaceSessionItemsWithRecovery(
        session,
        previousItems,
        input,
        runContext,
        items,
      );
    } else {
      if (!admission) checkCancellation(runContext);
      await addSessionItems(session, input, runContext, compactionState);
    }
  } catch (error) {
    if (pending && inputReceipt) pending.inputReceipt = inputReceipt;
    if (state) pendingStreamInputs.set(state, pending);
    // A fresh non-streaming caller may only have the queue. Requeue only
    // when a read of the same Session proves nothing changed.
    if (admission?.onUncertain) {
      let unchanged = false;
      try {
        unchanged =
          !!pending &&
          pending.sessionId === (await session.getSessionId()) &&
          sessionItemArraysMatch(
            comparableStoredItems(
              session,
              await getSessionItems(session, runContext, limit),
            ),
            pending.beforeItems,
          );
      } catch {
        // Preserve the original storage failure.
      }
      if (!unchanged) admission.onUncertain();
    }
    throw error;
  }
}

export async function saveStreamResultToSession(
  session: Session | undefined,
  result: StreamedRunResult<any, any>,
  options: SessionPersistenceOptions = {},
  sessionInputItems?: AgentInputItem[],
): Promise<void> {
  const state = result.state;
  const additionalRunItems = options.additionalRunItems ?? [];
  if (additionalRunItems.length > 0) {
    const { additionalRunItems: _additionalRunItems, ...baseOptions } = options;
    await saveStreamResultToSession(
      session,
      result,
      {
        ...baseOptions,
        runCompaction: false,
      },
      sessionInputItems,
    );
    await persistRunItemsToSession({
      session,
      state,
      newRunItems: additionalRunItems,
      runItemsToReplace: [],
      processedRunItemCount: additionalRunItems.length,
      deferredRunItemIndexes: [],
      useHistoryTransaction: false,
      extraInputItems: [],
      lastResponseId: result.lastResponseId,
      alreadyPersistedCount: state._currentTurnPersistedItemCount,
      runCompaction: options.runCompaction ?? true,
      compactionMode: options.compactionMode,
    });
    return;
  }
  const persistencePlan = buildRunItemPersistencePlan(
    state,
    result.newItems,
    options.outputBlocked === true,
    isSessionHistoryTransactionAwareSession(session),
  );

  await persistSessionRunItemPlan({
    session,
    state,
    persistencePlan,
    sessionInputItems,
    lastResponseId: result.lastResponseId,
    persistenceOptions: options,
  });
}

export async function reconcileLegacyCompactionSessionBeforeResume(
  session: Session | undefined,
  state: RunState<any, any>,
): Promise<void> {
  const pendingLegacyItems = state._pendingLegacyCompactionSessionItems;
  if (pendingLegacyItems === undefined) {
    return;
  }
  const normalizedPendingItems =
    normalizeItemsForSessionPersistence(pendingLegacyItems);
  assertPersistableCompactionBoundary(normalizedPendingItems);
  assertPendingLegacyCompactionItemsMatchState(
    state,
    normalizedPendingItems,
    undefined,
  );
  if (!session) {
    throwLegacyCompactionReconciliationError();
  }

  const reasoningItemIdPolicy =
    session.preserveReasoningItemIdsForPersistence?.() === true
      ? undefined
      : state._reasoningItemIdPolicy;
  const sanitizedPendingItems = normalizeItemsForSessionPersistence(
    pendingLegacyItems.map((item) =>
      stripReasoningItemIdForPolicy(item, reasoningItemIdPolicy),
    ),
  );
  assertPendingLegacyCompactionItemsMatchState(
    state,
    sanitizedPendingItems,
    reasoningItemIdPolicy,
  );
  await reconcileLegacyCompactionSessionItems(
    session,
    sanitizedPendingItems,
    state._context,
  );
  state._pendingLegacyCompactionSessionItems = undefined;
}

function assertPendingLegacyCompactionItemsMatchState(
  state: RunState<any, any>,
  pendingItems: AgentInputItem[],
  reasoningItemIdPolicy: ReasoningItemIdPolicy | undefined,
): void {
  if (pendingItems.length < 2 || pendingItems[0]?.type !== 'compaction') {
    throwLegacyCompactionReconciliationError();
  }

  const persistedItemCount = state._currentTurnPersistedItemCount;
  if (
    !Number.isInteger(persistedItemCount) ||
    persistedItemCount < 1 ||
    persistedItemCount > state._generatedItems.length
  ) {
    throwLegacyCompactionReconciliationError();
  }

  let matchingCandidates = 0;
  for (let index = 0; index < persistedItemCount; index += 1) {
    if (state._generatedItems[index]?.type !== 'compaction_item') {
      continue;
    }
    const candidateItems = normalizeItemsForSessionPersistence(
      extractOutputItemsFromRunItems(
        state._generatedItems.slice(index, persistedItemCount),
        reasoningItemIdPolicy,
      ),
    );
    if (
      candidateItems.length > 1 &&
      agentItemRangeMatches(candidateItems, pendingItems, 0) &&
      candidateItems.length === pendingItems.length
    ) {
      matchingCandidates += 1;
    }
  }

  if (matchingCandidates !== 1) {
    throwLegacyCompactionReconciliationError();
  }
}

// Normalize once so identity-preserving filters see the same items across turns.
export function prepareSessionReasoningForResume(
  state: RunState<any, any>,
): void {
  const ids = state._sessionReasoningItemIds;
  if (
    !ids ||
    state._reasoningItemIdPolicy !== 'omit' ||
    !Array.isArray(state._originalInput)
  )
    return;
  state._originalInput = state._originalInput.map((item) =>
    item.type === 'reasoning' && item.id !== undefined && ids.has(item.id)
      ? stripReasoningItemIdForPolicy(item, 'omit')
      : item,
  );
  state._sessionReasoningItemIds = undefined;
}

export async function prepareInputItemsWithSession(
  input: string | AgentInputItem[],
  session?: Session,
  sessionInputCallback?: SessionInputCallback,
  options?: {
    includeHistoryInPreparedInput?: boolean;
    hasCallModelInputFilter?: boolean;
    preserveDroppedNewItems?: boolean;
    reasoningItemIdPolicy?: ReasoningItemIdPolicy;
  },
  runContext?: RunContext<any>,
  compactionState?: SessionCompactionState,
): Promise<PreparedInputWithSessionResult> {
  const newInputItems = toAgentInputList(input);
  assertValidCompactionItems(newInputItems);
  if (!session) {
    return {
      preparedInput: input,
      sessionItems: undefined,
    };
  }

  const includeHistoryInPreparedInput =
    options?.includeHistoryInPreparedInput ?? true;
  const preserveDroppedNewItems = options?.preserveDroppedNewItems ?? false;
  const reasoningItemIdPolicy = options?.reasoningItemIdPolicy;

  let storedItems: AgentInputItem[];
  let snapshot: { items: AgentInputItem[]; ownership: object } | undefined;
  if (
    compactionState?.session === session &&
    isOpenAIResponsesCompactionOwnershipAwareSession(session)
  ) {
    snapshot = await session.getItemsWithCompactionOwnership(runContext);
    compactionState.ownership = snapshot.ownership;
    storedItems = snapshot.items;
  } else {
    storedItems = await getSessionItems(session, runContext);
  }
  const history = trimToLatestCompaction(storedItems);
  assertPersistableCompactionBoundary(history);
  // Track model-facing IDs only at positions classified as Session history.
  const historyIds =
    includeHistoryInPreparedInput && reasoningItemIdPolicy !== 'omit'
      ? new Set<string>()
      : undefined;
  const callerIds =
    sessionInputCallback && historyIds
      ? reasoningItemIds(newInputItems)
      : undefined;
  const prepareHistory = (item: AgentInputItem) => {
    const prepared = prepareHistoryItemForModelInput(
      session,
      item,
      reasoningItemIdPolicy,
    );
    if (
      prepared.type === 'reasoning' &&
      prepared.id !== undefined &&
      !callerIds?.has(prepared.id)
    ) {
      historyIds?.add(prepared.id);
    }
    return prepared;
  };
  function preparedResult(
    preparedInput: AgentInputItem[],
    sessionItems: AgentInputItem[],
  ): PreparedInputWithSessionResult {
    if (historyIds?.size) {
      // An ID also supplied as new input cannot identify history on resume.
      for (const id of reasoningItemIds(sessionItems)) historyIds.delete(id);
      const retained = reasoningItemIds(preparedInput, historyIds);
      if (retained.size)
        return {
          preparedInput,
          sessionItems,
          sessionReasoningItemIds: retained,
        };
    }
    return { preparedInput, sessionItems };
  }
  if (!sessionInputCallback) {
    const historyForModelInput = history.map(prepareHistory);
    const preparedInput = includeHistoryInPreparedInput
      ? dropOrphanToolCalls([...historyForModelInput, ...newInputItems], {
          pruningIndexes: new Set(history.map((_, index) => index)),
        })
      : newInputItems;
    if (
      snapshot &&
      compactionState &&
      includeHistoryInPreparedInput &&
      !options?.hasCallModelInputFilter
    ) {
      const users = getRetainedUserMessages(
        snapshot,
        storedItems,
        history,
        preparedInput,
      );
      if (users) {
        compactionState.retainedUsers = structuredClone(
          users.map((item) =>
            prepareHistoryItemForModelInput(
              session,
              item,
              reasoningItemIdPolicy,
            ),
          ),
        );
      }
    }
    return preparedResult(preparedInput, newInputItems);
  }

  const historySnapshot = history.slice();
  const newInputSnapshot = newInputItems.slice();
  // Keep the original history objects alive so their identities remain valid even if the
  // callback removes them from the list it receives.
  const originalHistoryItems = new Set(historySnapshot);

  checkCancellation(runContext);
  const combined = await sessionInputCallback(history, newInputItems);
  if (!Array.isArray(combined)) {
    throw new UserError(
      'Session input callback must return an array of AgentInputItem objects.',
    );
  }
  assertValidCompactionItems(combined);

  // Reserve original references first so an earlier copy cannot claim the same history entry.
  const returnedRefs = countItemReferences(combined);
  const historyCounts = new Map<string, number>();
  for (const item of historySnapshot) {
    if (consumeCount(returnedRefs, item)) {
      continue;
    }
    const key = getHistoryItemModelInputKey(
      session,
      item,
      reasoningItemIdPolicy,
    );
    historyCounts.set(key, (historyCounts.get(key) ?? 0) + 1);
  }

  const newInputRefs = countItemReferences(newInputSnapshot);
  const historyIndexes = new Set<number>();
  const appended: AgentInputItem[] = [];
  for (const [index, item] of combined.entries()) {
    if (originalHistoryItems.has(item)) {
      historyIndexes.add(index);
      continue;
    }
    if (consumeCount(newInputRefs, item)) {
      appended.push(item);
      continue;
    }

    const key = getHistoryItemModelInputKey(
      session,
      item,
      reasoningItemIdPolicy,
    );
    if (consumeCount(historyCounts, key)) {
      historyIndexes.add(index);
    } else {
      appended.push(item);
    }
  }

  const preparedItems = includeHistoryInPreparedInput
    ? combined
    : appended.length > 0
      ? appended
      : preserveDroppedNewItems
        ? newInputSnapshot
        : [];

  if (
    preserveDroppedNewItems &&
    appended.length === 0 &&
    newInputSnapshot.length > 0
  ) {
    // In server-managed conversations we cannot drop the turn delta; restore it and warn callers.
    logger.warn(
      'sessionInputCallback dropped all new inputs in a server-managed conversation; original turn inputs were restored to avoid losing the API delta. Keep at least one new item or omit conversationId if you intended to drop them.',
    );
  }

  const prunedPreparedItems = includeHistoryInPreparedInput
    ? dropOrphanToolCalls(
        historyIndexes.size === 0
          ? preparedItems
          : preparedItems.map((item, index) =>
              historyIndexes.has(index) ? prepareHistory(item) : item,
            ),
        { pruningIndexes: historyIndexes },
      )
    : preparedItems;

  return preparedResult(prunedPreparedItems, appended);
}

function prepareHistoryItemForModelInput(
  session: Session,
  item: AgentInputItem,
  reasoningItemIdPolicy?: ReasoningItemIdPolicy,
): AgentInputItem {
  const prepared = session.prepareHistoryItemForModelInput?.(item) ?? item;
  return stripReasoningItemIdForPolicy(prepared, reasoningItemIdPolicy);
}

function getHistoryItemModelInputKey(
  session: Session,
  item: AgentInputItem,
  reasoningItemIdPolicy?: ReasoningItemIdPolicy,
): string {
  return sessionHistoryInputKey(
    prepareHistoryItemForModelInput(session, item, reasoningItemIdPolicy),
  );
}

// Keep the canonical RunState append marker-free. Project local approval evidence
// only onto the items handed to the compaction session for storage.
function prepareCompactionApprovalsForStorage(
  session: Session,
  state: RunState<any, any>,
  items: AgentInputItem[],
  source: RunItem[] | PendingSessionWrite,
): AgentInputItem[] {
  if (
    !isOpenAIResponsesCompactionOwnershipAwareSession(session) ||
    !session.prepareCompactionApprovalForPersistence
  )
    return items;
  const runItems = Array.isArray(source)
    ? source
    : state._generatedItems.slice(
        source.alreadyPersistedCount,
        source.persistedItemCount,
      );
  const ids = new Map<string, string>();
  for (const item of runItems) {
    if (item.type !== 'tool_call_item' && item.type !== 'tool_call_output_item')
      continue;
    const key = getLocalCompactionPairKey(item.rawItem);
    if (!key) continue;
    if (item._compactionApprovalId)
      ids.set(item.rawItem.type + key, item._compactionApprovalId);
  }
  if (!ids.size) return items;
  return items.map((item) => {
    const key = getLocalCompactionPairKey(item);
    const id = key && ids.get(item.type + key);
    return id
      ? session.prepareCompactionApprovalForPersistence!(item, id)
      : item;
  });
}

// Preserve filter order within the live append without adding synthetic
// RunItems to the public result or changing the generated item count.
function interleaveLiveInput(
  input: AgentInputItem[],
  generated: RunItem[],
  following: Map<AgentInputItem, RunItem>,
  policy: ReasoningItemIdPolicy,
): AgentInputItem[] {
  const included = new Set(generated);
  const additions = new Map<RunItem, AgentInputItem[]>();
  const prefix = input.filter((item) => {
    const anchor = following.get(item);
    if (!anchor || !included.has(anchor)) return true;
    const group = additions.get(anchor) ?? [];
    group.push(item);
    additions.set(anchor, group);
    return false;
  });
  return prefix.concat(
    generated.flatMap((item) =>
      extractOutputItemsFromRunItems([item], policy).concat(
        additions.get(item) ?? [],
      ),
    ),
  );
}

async function persistRunItemsToSession(options: {
  inputReceipt?: Set<string | number>;
  liveAdmission?: SessionPersistenceOptions['liveAdmission'];
  recoverStoppedWrite?: boolean;
  session?: Session;
  state: RunState<any, any>;
  newRunItems: RunItem[];
  runItemsToReplace: RunItem[];
  processedRunItemCount: number;
  deferredRunItemIndexes: number[];
  useHistoryTransaction: boolean;
  transactionKind?: 'blocked_append' | 'accepted_replace';
  extraInputItems?: AgentInputItem[] | undefined;
  lastResponseId?: string;
  alreadyPersistedCount: number;
  runCompaction: boolean;
  compactionMode?: OpenAIResponsesCompactionArgs['compactionMode'];
  resumedSessionWritePreparation?: ResumedSessionWritePreparation;
  deferResumedSessionWrite?: boolean;
}): Promise<void> {
  const {
    session,
    state,
    newRunItems,
    runItemsToReplace,
    processedRunItemCount,
    deferredRunItemIndexes,
    useHistoryTransaction,
    transactionKind,
    extraInputItems = [],
    lastResponseId,
    alreadyPersistedCount,
    runCompaction,
    compactionMode,
    deferResumedSessionWrite = false,
  } = options;

  if (!session) {
    return;
  }

  let { resumedSessionWritePreparation } = options;
  if (
    state._pendingLegacyCompactionSessionItems !== undefined &&
    resumedSessionWritePreparation === undefined
  ) {
    await prepareSessionHistoryTransactionsForRun(session, state, {
      serverManagesConversation: false,
    });
  }

  const effectiveReasoningItemIdPolicy =
    resumedSessionWritePreparation?.reasoningItemIdPolicy ??
    getEffectiveSessionReasoningItemIdPolicy(session, state);
  const frozenReasoningItemIdPolicy =
    useHistoryTransaction || transactionKind === 'blocked_append'
      ? (state._currentTurnSessionReasoningItemIdPolicy ??
        effectiveReasoningItemIdPolicy)
      : effectiveReasoningItemIdPolicy;
  if (
    useHistoryTransaction &&
    transactionKind === 'accepted_replace' &&
    (state._currentTurnBlockedSessionStartIndex === undefined ||
      state._currentTurnSessionReasoningItemIdPolicy === undefined)
  ) {
    throw new UserError(
      'Accepted session history replacement is missing its blocked-output persistence authority.',
    );
  }
  const following = options.liveAdmission?.snapshot?.following;
  const itemsToSave = following?.size
    ? interleaveLiveInput(
        extraInputItems,
        newRunItems,
        following,
        frozenReasoningItemIdPolicy,
      )
    : [
        ...extraInputItems,
        ...extractOutputItemsFromRunItems(
          newRunItems,
          frozenReasoningItemIdPolicy,
        ),
      ];
  const sanitizedItems = normalizeItemsForSessionPersistence(itemsToSave);
  const compactedItems = trimToLatestCompaction(sanitizedItems);
  if (useHistoryTransaction || compactedItems[0]?.type === 'compaction') {
    // Replacement and blocked output have their own recovery protocols.
    resumedSessionWritePreparation = undefined;
  }
  // The checkpoint journal represents only a prefix and a generated range.
  // Interleaved admissions use the exact live write and its recovery evidence.
  const checkpointAppend =
    !following?.size &&
    !resumedSessionWritePreparation &&
    state._isCheckpointWrite &&
    !useHistoryTransaction &&
    compactedItems.length > 0 &&
    compactedItems[0].type !== 'compaction' &&
    validSessionWriteRange(
      {
        alreadyPersistedCount,
        persistedItemCount: alreadyPersistedCount + processedRunItemCount,
        checkpointInput: extraInputItems,
      },
      state._generatedItems.length,
    );
  if (checkpointAppend) {
    state._currentTurnSessionWriteCompactedItemCount = undefined;
    resumedSessionWritePreparation = await prepareResumedSessionWrite(
      session,
      state,
    );
    // Partial approval decisions already have their own preparation. This
    // append belongs to the new approvals produced after a model pause.
    if (state._currentStep?.type === 'next_step_interruption')
      resumedSessionWritePreparation.unpublishedApprovals = true;
  }
  if (resumedSessionWritePreparation) {
    // A filter can inject input on the resumed model turn. Bind this prefix
    // to the ordinary append without granting history replacement authority.
    if (
      resumedSessionWritePreparation.unpublishedApprovals &&
      state._currentTurnSessionHistoryTransactionSessionId === undefined
    ) {
      state._currentTurnSessionHistoryTransactionInputItems =
        normalizeItemsForSessionPersistence(extraInputItems);
    }
    checkpointPreparedResumedSessionWrite({
      session,
      state,
      preparation: resumedSessionWritePreparation,
      items: sanitizedItems,
      checkpointInput:
        checkpointAppend && state.checkpointReason
          ? normalizeItemsForSessionPersistence(extraInputItems)
          : undefined,
      alreadyPersistedCount,
      persistedItemCount: alreadyPersistedCount + processedRunItemCount,
      reasoningItemIdPolicy: frozenReasoningItemIdPolicy,
    });
    // Every prepared journal owns its input prefix. Resume reconciles the
    // append before a new tracker can consume its filter receipts.
    if (options.inputReceipt) state._sessionInputReceipt = options.inputReceipt;
    if (deferResumedSessionWrite) {
      return;
    }
    if (
      getEffectiveSessionReasoningItemIdPolicy(session, state) !==
      resumedSessionWritePreparation.reasoningItemIdPolicy
    ) {
      throw new UserError(
        'Session persistence policy changed after resumed tool execution.',
      );
    }
  }

  checkCancellation(state._context);
  const hadPendingHistoryTransaction =
    state._pendingSessionHistoryTransaction !== undefined;
  await prepareSessionHistoryTransactionsForRun(session, state, {
    serverManagesConversation: false,
  });
  if (
    hadPendingHistoryTransaction &&
    state._pendingSessionHistoryTransaction === undefined
  ) {
    if (runCompaction) {
      await runCompactionOnSession(
        session,
        lastResponseId,
        state,
        compactionMode,
      );
    }
    return;
  }
  const persistedItemCount = alreadyPersistedCount + processedRunItemCount;
  const commitPersistenceState = () => {
    if (options.inputReceipt) state._sessionInputReceipt = options.inputReceipt;
    commitSessionPersistenceState({
      state,
      persistedItemCount,
      deferredRunItemIndexes,
    });
  };

  if (itemsToSave.length === 0) {
    const pendingApprovedToolInputCompaction =
      hasPendingApprovedToolInputCompaction(state);
    if (pendingApprovedToolInputCompaction) {
      if (!runCompaction || compactionMode !== 'input') {
        throw new UserError(
          'Pending Session compaction must settle before other persistence work.',
        );
      }
      await completePendingApprovedToolInputCompaction(session, state);
      return;
    }
    commitPersistenceState();
    if (runCompaction) {
      await runCompactionOnSession(
        session,
        lastResponseId,
        state,
        compactionMode,
      );
    }
    return;
  }

  if (useHistoryTransaction) {
    if (
      !isSessionHistoryTransactionAwareSession(session) ||
      transactionKind === undefined ||
      state._currentTurnSessionHistoryTransactionSessionId === undefined ||
      state._currentTurnSessionReasoningItemIdPolicy === undefined
    ) {
      throw new UserError(
        'Session history transaction capability was lost while persisting run items.',
      );
    }
    const normalizedInputItems =
      normalizeItemsForSessionPersistence(extraInputItems);
    const frozenInputItems =
      state._currentTurnSessionHistoryTransactionInputItems;
    if (
      frozenInputItems === undefined ||
      frozenInputItems.length !== normalizedInputItems.length ||
      !agentItemRangeMatches(normalizedInputItems, frozenInputItems, 0)
    ) {
      throw new UserError(
        'Session history transaction input no longer matches the pre-execution snapshot.',
      );
    }
    const persistedItemCount = alreadyPersistedCount + processedRunItemCount;
    state._currentTurnSessionHistoryTransactionCanReplaceAcceptedOutput ??=
      state._serializedCurrentStep === undefined ||
      state._currentStep !== state._serializedCurrentStep;
    const operationId = getSessionHistoryTransactionOperationId(
      state,
      transactionKind,
      alreadyPersistedCount,
      persistedItemCount,
    );
    if (newRunItems.length > 0 || deferredRunItemIndexes.length > 0) {
      state._currentTurnBlockedSessionStartIndex ??= alreadyPersistedCount;
    }
    state._pendingSessionHistoryTransaction = structuredClone({
      operationId,
      transactionKind,
      runItemIndexes: getRunItemIndexesForPendingTransaction(
        state,
        newRunItems,
      ),
      replaceRunItemIndexes: getRunItemIndexesForPendingTransaction(
        state,
        runItemsToReplace,
      ),
      alreadyPersistedCount,
      persistedItemCount,
      deferredItemIndexes: deferredRunItemIndexes,
    });
    await flushPendingSessionHistoryTransaction(session, state);
    if (options.inputReceipt) state._sessionInputReceipt = options.inputReceipt;
    if (runCompaction) {
      await runCompactionOnSession(
        session,
        lastResponseId,
        state,
        compactionMode,
      );
    }
    return;
  }
  assertPersistableCompactionBoundary(compactedItems);
  const replace = compactedItems[0]?.type === 'compaction';
  if (!replace && resumedSessionWritePreparation) {
    await appendPreparedResumedSessionWrite({
      session,
      state,
      preparation: resumedSessionWritePreparation,
    });
  } else {
    checkCancellation(state._context);
    const input = prepareCompactionApprovalsForStorage(
      session,
      state,
      replace ? compactedItems : sanitizedItems,
      newRunItems,
    );
    if (options.liveAdmission || options.recoverStoppedWrite) {
      await writeSessionInput(
        session,
        input,
        state,
        state._context,
        getSessionCompactionState(session, state),
        {
          inputReceipt: options.inputReceipt,
          admittedRange: { persistedItemCount, deferredRunItemIndexes },
        },
        options.liveAdmission,
      );
    } else if (replace) {
      const previousItems = await getSessionItems(session, state._context);
      await replaceSessionItemsWithRecovery(
        session,
        previousItems,
        input,
        state._context,
      );
    } else {
      await addSessionItems(
        session,
        input,
        state._context,
        getSessionCompactionState(session, state),
      );
    }
  }
  if (resumedSessionWritePreparation) {
    commitPersistenceState();
    if (runCompaction) {
      markPendingApprovedToolInputCompaction(state);
      await completePendingApprovedToolInputCompaction(session, state);
    } else {
      state._pendingSessionWrite = undefined;
      clearPendingSessionWriteTerminalProducer(state);
    }
    return;
  }
  commitPersistenceState();
  if (runCompaction) {
    await runCompactionOnSession(
      session,
      lastResponseId,
      state,
      compactionMode,
    );
  }
}

async function flushPendingSessionHistoryTransaction(
  session: Session | undefined,
  state: RunState<any, any>,
): Promise<void> {
  const pending = state._pendingSessionHistoryTransaction;
  if (!pending) {
    return;
  }
  if (!isSessionHistoryTransactionAwareSession(session)) {
    throw new UserError(
      'A pending session history transaction requires the same transaction-aware session to resume safely.',
    );
  }
  const boundSessionId = state._currentTurnSessionHistoryTransactionSessionId;
  if (boundSessionId === undefined) {
    throw new UserError(
      'A pending session history transaction is missing its session binding.',
    );
  }
  checkCancellation(state._context);
  const sessionId = await session.getSessionId();
  if (sessionId !== boundSessionId) {
    throw new UserError(
      'A pending session history transaction belongs to a different session and cannot be resumed safely.',
    );
  }

  if (
    state._currentTurnSessionHistoryTransactionCanReplaceAcceptedOutput ===
    undefined
  ) {
    throw new UserError(
      'A pending session history transaction is missing its accepted-output replacement authority.',
    );
  }
  const transactionArgs = {
    operationId: pending.operationId,
    transaction: buildPendingSessionHistoryTransaction(state),
  };
  if (isRunContextAwareSession(session)) {
    checkCancellation(state._context);
    await session.applyHistoryTransaction(transactionArgs, state._context);
  } else {
    checkCancellation(state._context);
    await session.applyHistoryTransaction(transactionArgs);
  }
  state._currentTurnPersistedItemCount = pending.persistedItemCount;
  state._currentTurnDeferredSessionItemIndexes = new Set(
    pending.deferredItemIndexes,
  );
  state._pendingSessionHistoryTransaction = undefined;
  state._currentTurnSessionHistoryTransactionInputItems = [];
  if (pending.transactionKind === 'accepted_replace') {
    state._currentTurnBlockedSessionStartIndex = undefined;
    state._currentTurnSessionHistoryTransactionSessionId = undefined;
    state._currentTurnSessionReasoningItemIdPolicy = undefined;
    state._currentTurnSessionHistoryTransactionInputItems = undefined;
    state._currentTurnSessionHistoryTransactionCanReplaceAcceptedOutput =
      undefined;
  }
}

async function reconcileLegacyCompactionSessionItems(
  session: Session,
  pendingItems: AgentInputItem[],
  runContext: RunContext<any>,
): Promise<void> {
  if (pendingItems.length === 0 || pendingItems[0]?.type !== 'compaction') {
    throwLegacyCompactionReconciliationError();
  }
  assertPersistableCompactionBoundary(pendingItems);

  const previousItems = await getSessionItems(session, runContext);
  assertValidCompactionItems(trimToLatestCompaction(previousItems));
  const comparablePreviousItems =
    session.prepareHistoryItemsForPersistenceComparison?.(previousItems) ??
    previousItems;
  const comparablePendingItems =
    session.prepareHistoryItemsForPersistenceComparison?.(pendingItems) ??
    pendingItems;
  const compactedComparablePreviousItems = trimToLatestCompaction(
    comparablePreviousItems,
  );
  if (
    compactedComparablePreviousItems.length === comparablePendingItems.length &&
    agentItemRangeMatches(
      compactedComparablePreviousItems,
      comparablePendingItems,
      0,
    )
  ) {
    return;
  }

  const previouslyPersistedSuffix = comparablePendingItems.slice(1);
  if (
    !agentItemRangeMatches(
      comparablePreviousItems,
      previouslyPersistedSuffix,
      comparablePreviousItems.length - previouslyPersistedSuffix.length,
    )
  ) {
    throwLegacyCompactionReconciliationError();
  }

  await replaceSessionItemsWithRecovery(
    session,
    previousItems,
    pendingItems,
    runContext,
  );
}

function assertPersistableCompactionBoundary(items: AgentInputItem[]): void {
  assertValidCompactionItems(items);
}

function throwLegacyCompactionReconciliationError(): never {
  throw new UserError(
    'Run state cannot safely reconcile its restored compaction item with session history.',
  );
}

async function replaceSessionItemsWithRecovery(
  session: Session,
  previousItems: AgentInputItem[],
  replacementItems: AgentInputItem[],
  runContext?: RunContext<any>,
  streamInputSnapshot?: AgentInputItem[],
): Promise<void> {
  checkCancellation(runContext);
  assertValidCompactionItems(trimToLatestCompaction(previousItems));
  assertValidCompactionItems(trimToLatestCompaction(replacementItems));
  if (
    replacementItems[0]?.type === 'compaction' &&
    session.replaceHistoryWithCompaction
  ) {
    const comparablePreviousItems =
      session.prepareHistoryItemsForPersistenceComparison?.(previousItems) ??
      previousItems;
    const comparableReplacementItems =
      session.prepareHistoryItemsForPersistenceComparison?.(replacementItems) ??
      replacementItems;
    const compactedPreviousItems = trimToLatestCompaction(
      comparablePreviousItems,
    );
    if (
      compactedPreviousItems.length === comparableReplacementItems.length &&
      agentItemRangeMatches(
        compactedPreviousItems,
        comparableReplacementItems,
        0,
      )
    ) {
      return;
    }
    if (runContext && isRunContextAwareSession(session)) {
      await session.replaceHistoryWithCompaction(replacementItems, runContext);
    } else {
      await session.replaceHistoryWithCompaction(replacementItems);
    }
    return;
  }

  // A Session may clear the array returned by getItems in place. Keep the
  // raw records for rollback, including metadata omitted during comparison.
  const rollbackItems = streamInputSnapshot
    ? previousItems.slice()
    : previousItems;

  // A failed clear can only account for an empty store. Once the add starts,
  // only a partial prefix of the original input can be rolled back. A Session
  // may consume the array passed to addItems, so compare the detached snapshot.
  let attemptedInput: AgentInputItem[] | undefined = streamInputSnapshot
    ? []
    : undefined;
  try {
    await clearSession(session, runContext);
    if (replacementItems.length > 0) {
      attemptedInput = streamInputSnapshot;
      await addSessionItems(session, replacementItems, runContext);
    }
  } catch (error) {
    await restoreSessionItemsAfterFailedReplacement(
      session,
      rollbackItems,
      error,
      runContext,
      attemptedInput,
    );
    throw error;
  }
}

async function restoreSessionItemsAfterFailedReplacement(
  session: Session,
  previousItems: AgentInputItem[],
  replacementError: unknown,
  runContext: RunContext<any> | undefined,
  attemptedInput?: AgentInputItem[],
): Promise<void> {
  let needsClear = true;
  try {
    const currentItems = await getSessionItems(
      session,
      runContext,
      attemptedInput ? FULL_HISTORY_LIMIT : SESSION_LIMIT_UNSET,
    );
    if (sessionItemArraysMatch(currentItems, previousItems)) return;
    if (attemptedInput) {
      // Leave completed writes and unrelated history for live reconciliation.
      needsClear = currentItems.length > 0;
      if (needsClear) {
        if (currentItems.length >= attemptedInput.length) return;
        const prefix = attemptedInput.slice(0, currentItems.length);
        if (
          !sessionItemArraysMatch(currentItems, prefix) &&
          !sessionItemArraysMatch(
            comparableStoredItems(session, currentItems),
            comparableStoredItems(session, prefix),
          )
        ) {
          return;
        }
      }
    }
  } catch (inspectionError) {
    logModelAndToolActionWarning(
      logger,
      'Failed to inspect session history after compaction replacement failed.',
      inspectionError,
    );
    if (attemptedInput) return;
  }

  try {
    if (needsClear) await clearSession(session, runContext);
    if (previousItems.length > 0) {
      await addSessionItems(session, previousItems, runContext);
    }
  } catch (restoreError) {
    logModelAndToolActionWarning(
      logger,
      'Failed to restore session history after compaction replacement failed.',
      restoreError,
    );
    throw new SessionReconciliationRecoveryError(
      replacementError,
      restoreError,
    );
  }

  logModelAndToolActionWarning(
    logger,
    'Restored session history after compaction replacement failed.',
    replacementError,
  );
}

async function runCompactionOnSession(
  session: Session | undefined,
  responseId: string | undefined,
  state: RunState<any, any>,
  compactionMode?: OpenAIResponsesCompactionArgs['compactionMode'],
): Promise<void> {
  checkCancellation(state._context);
  if (!isOpenAIResponsesCompactionAwareSession(session)) {
    return;
  }
  const store =
    state._lastModelSettings?.store ?? state._currentAgent.modelSettings?.store;
  const compactionArgs =
    typeof responseId === 'undefined' &&
    typeof store === 'undefined' &&
    typeof compactionMode === 'undefined'
      ? undefined
      : {
          ...(typeof responseId === 'undefined' ? {} : { responseId }),
          ...(typeof store === 'undefined' ? {} : { store }),
          ...(typeof compactionMode === 'undefined' ? {} : { compactionMode }),
        };
  const recordUsage = (usage: Usage) => {
    state._context.usage.add(usage);
    getRunStateUsageRecorder(state)?.(usage);
  };
  const binding = getSessionCompactionState(session, state);
  // The runner and session can load separate copies of core.
  const usageScope = binding?.modelExchange
    ? createModelFailureUsageScope(
        { ...binding.modelExchange, _internal: {} },
        recordUsage,
      )
    : undefined;
  let compactionResult: OpenAIResponsesCompactionResult | null | void;
  try {
    compactionResult = binding
      ? await session.runCompaction(
          compactionArgs,
          state._context,
          binding.ownership,
          usageScope?.request,
        )
      : isRunContextAwareSession(session)
        ? await session.runCompaction(compactionArgs, state._context)
        : await session.runCompaction(compactionArgs);
  } catch (error) {
    const usage = consumeModelFailureUsage(error);
    if (usage) recordUsage(usage);
    throw error;
  } finally {
    usageScope?.close();
  }
  if (!compactionResult) {
    return;
  }
  const usage = compactionResult.usage;
  const usageIncrement = new Usage({
    requests: 1,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    inputTokensDetails: usage.inputTokensDetails,
    outputTokensDetails: usage.outputTokensDetails,
    requestUsageEntries: [usage],
  });
  recordUsage(usageIncrement);
}

function consumeCount<T>(counts: Map<T, number>, key: T): boolean {
  const remaining = counts.get(key);
  if (!remaining) {
    return false;
  }
  counts.set(key, remaining - 1);
  return true;
}
