import { sharedRegistry } from '../utils/sharedRegistry';
import { sha256 } from '../utils/sha256';
import type { SingleStepResult } from './steps';
import { getHistoryOverride } from './providerRecords';
import { checkCancellation } from '../runner/cooperativeCancellation';
import { getLocalCompactionPairKey } from './toolResultCorrelation';
import {
  getMcpToolBinding,
  matchesFunctionToolRecipient,
} from '../toolIdentity';
import { UserError } from '../errors';
import {
  activeHistoryAppends,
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
  hasCompleteApprovalGroups,
  LOCAL_ONLY_APPROVAL_PREFIX,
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

type SessionSave = {
  kind: 'shell' | 'other' | 'replace_suffix';
  items: AgentInputItem[];
  approvals: Map<string, string>;
  confirmed: boolean;
  aloneBeforeRead?: boolean;
  receipt?: { appended?: boolean };
  transaction?: SessionTransactionEvidence;
};

// A run can replace only the history it read plus its own writes. Keep the
// revision local to one Session instance and out of serialized RunState.
type SessionWrites = {
  // The initial session has no observed writes. Each write replaces this
  // token, invalidating any acknowledgement tied to the previous attempt.
  revision: { shellApprovals?: Set<string> } | null;
  // A storage call can settle before its writer finishes bookkeeping.
  lastSettlement?: object;
  pending: number;
  replacement?: Promise<void>;
  // Map each outstanding approval to the call visible in ordinary storage.
  localShellApprovals?: Map<string, string>;
  // An ordinary append may already be in flight when a shell retry starts.
  activeSaves?: Set<SessionSave>;
  // Only live while overlapping saves can account for the same stored call.
  shellWrites?: {
    before?: AgentInputItem[] | null;
    saves: SessionSave[];
  };
};
const sessionWrites = sharedRegistry(
  'sessionWrites',
  () => new WeakMap<Session, SessionWrites>(),
);

export type SessionCompactionState = {
  writes: SessionWrites;
  revision: SessionWrites['revision'] | undefined;
  ownership: object | null;
  inputMarkerHistory?: AgentInputItem[];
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
  if (!session) return undefined;
  let writes = sessionWrites.get(session);
  if (!writes) {
    writes = { revision: null, pending: 0 };
    sessionWrites.set(session, writes);
  }
  const existing = state && sessionCompactionStates.get(state);
  if (existing?.writes === writes) return existing;
  // Only bindRunSessionState can publish a new binding. A rejected resume
  // must leave any active owner and its original revision intact.
  return {
    writes,
    // Only prepareInputItemsWithSession establishes a revision. A restored
    // RunState resumes from its snapshot without reading current history.
    revision: undefined,
    ownership: null,
  };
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
  if (!binding || !isOpenAIResponsesCompactionOwnershipAwareSession(session)) {
    return () => {};
  }
  binding.modelExchange = undefined;
  const override = getHistoryOverride(state._lastModelSettings);
  // A provider input replacement discards the prepared items before dispatch.
  const snapshot = override === 'input' ? [] : structuredClone(input);
  const reasoningItemIdPolicy = state._reasoningItemIdPolicy;
  return (output, responseId) => {
    binding.modelExchange = {
      items: [...snapshot, ...structuredClone(output)],
      ...(override ? { opaque: true } : {}),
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

// Appends may overlap. An inline replacement needs exclusive access from
// its rollback read until the replacement or recovery has settled.
async function withSessionWrite(
  binding: SessionCompactionState | undefined,
  operation: 'append' | 'replace',
  write: (previousRevision?: SessionWrites['revision']) => Promise<void>,
  replacementInput?: {
    session: Session;
    state: RunState<any, any>;
    items: AgentInputItem[];
    inputReceipt?: Set<string | number>;
  },
): Promise<void> {
  if (!binding) return write();
  const { writes } = binding;
  while (writes.replacement) await writes.replacement;
  const current = binding.revision === writes.revision;
  // Reconciliation validates its own stored baseline under the barrier.
  // An in-flight append prevents that comparison from being conclusive.
  if (operation === 'replace' && writes.pending) {
    // No write was dispatched. Retry the input only, so a completed
    // response still passes through final output guardrails on resume.
    if (replacementInput) {
      const { session, state, items, inputReceipt } = replacementInput;
      await retainUnattemptedStreamInput(
        session,
        state,
        items,
        inputReceipt,
        true,
      );
    }
    throw new UserError(
      'Cannot replace history while a Session write is in progress.',
    );
  }
  const previousRevision = writes.pending ? undefined : writes.revision;
  writes.revision = {};
  if (current) binding.revision = writes.revision;
  writes.pending++;
  let release: (() => void) | undefined;
  if (operation === 'replace') {
    writes.replacement = new Promise<void>((resolve) => {
      release = resolve;
    });
  }
  try {
    await write(previousRevision);
  } catch (error) {
    // A refused reconciliation or an uncertain replacement must not let a
    // later retry append the answer alone. Keep any exact write evidence.
    if (replacementInput && !hasPendingStreamInput(replacementInput.state)) {
      pendingStreamInputs.set(replacementInput.state, null);
    }
    throw error;
  } finally {
    writes.pending--;
    if (release) {
      // A replacement is settled only after any rollback has finished.
      writes.lastSettlement = {};
      writes.replacement = undefined;
      release();
    }
  }
}

async function addSessionItems(
  session: Session,
  items: AgentInputItem[],
  runContext: RunContext<any> | undefined,
  compactionState?: SessionCompactionState,
  journal?: {
    state: RunState<any, any>;
    revision?: SessionWrites['revision'];
    shellHistory?: AgentInputItem[] | null;
  },
): Promise<void> {
  return withSessionWrite(
    compactionState,
    'append',
    async (previousRevision) => {
      checkCancellation(runContext);
      const append = () =>
        appendSessionItems(session, items, runContext, compactionState);
      const pending = journal?.state._pendingSessionWrite;
      await writeWithShellApprovals(session, runContext, items, append, {
        before: journal?.shellHistory,
        runItems: pending
          ? journal?.state._generatedItems.slice(
              pending.alreadyPersistedCount,
              pending.persistedItemCount,
            )
          : undefined,
        attempt:
          previousRevision !== undefined &&
          previousRevision === journal?.revision
            ? compactionState?.writes.revision
            : undefined,
      });
    },
  );
}

async function trackStorageWrite(
  binding: SessionCompactionState | undefined,
  write: () => Promise<void> | void,
): Promise<void> {
  try {
    const result = write();
    // Session history transactions can also complete synchronously.
    if (result) await result;
  } finally {
    // A rejected write may have committed. Invalidate reads at the storage
    // boundary without advancing the revision used for compaction ownership.
    if (binding && !binding.writes.replacement)
      binding.writes.lastSettlement = {};
  }
}

function appendSessionItems(
  session: Session,
  items: AgentInputItem[],
  runContext: RunContext<any> | undefined,
  compactionState?: SessionCompactionState,
): Promise<void> {
  return trackStorageWrite(compactionState, () => {
    if (isOpenAIResponsesCompactionOwnershipAwareSession(session)) {
      return session.addItemsWithCompactionOwnership(
        items,
        compactionState?.ownership ?? null,
        runContext,
      );
    }
    return runContext && isRunContextAwareSession(session)
      ? session.addItems(items, runContext)
      : session.addItems(items);
  });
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
  await dispatchPreparedSessionWrite(session, state);
}

async function dispatchPreparedSessionWrite(
  session: Session,
  state: RunState<any, any>,
  range?: ReturnType<typeof restoredTerminalRange>,
) {
  const binding = getSessionCompactionState(session, state)!;
  const { writes } = binding;
  // Refresh once. A busy shared Session can invalidate every read, even
  // when it routes the competing writes to a different tenant.
  for (let attempt = 0; attempt < 2; attempt++) {
    checkCancellation(state._context);
    // A peer may still be unwinding after storage settled. withSessionWrite
    // checks for an active writer at dispatch before granting a shell receipt.
    const { lastSettlement, revision } = writes;
    const storedItems = await getSessionItems(session, state._context);
    checkCancellation(state._context);
    const pending = state._pendingSessionWrite;
    if (pending?.phase !== 'prepared') {
      throw new UserError('Prepared Session write state is missing.');
    }
    assertPendingSessionWriteOwnership(state, pending);
    const appendItems = getPendingStorageAppend(session, state, pending);
    // Shell approval tracking needs the full history even when the journal
    // compares a limited window. Finish both reads before freezing evidence.
    const shellHistory = appendItems.some((item) => item.type === 'shell_call')
      ? await readShellHistory(session, state._context)
      : undefined;
    // Appends may overlap. Only a replacement needs exclusive access.
    if (writes.replacement) {
      await writes.replacement;
      continue;
    }
    if (lastSettlement !== writes.lastSettlement) continue;

    checkCancellation(state._context);
    const appendReady: Extract<PendingSessionWrite, { phase: 'append_ready' }> =
      {
        ...pending,
        phase: 'append_ready',
        ...sessionAppendEvidence(session, storedItems, appendItems),
      };
    const verifiedSelection =
      range &&
      assertTerminalRange(
        state,
        session,
        pending,
        range.items,
        range.inAppend ? appendItems : storedItems,
      );
    // Publish the evidence and enter withSessionWrite without yielding.
    checkCancellation(state._context);
    state._pendingSessionWrite = structuredClone(appendReady);
    assertPendingSessionWriteOwnership(state, appendReady);
    await addSessionItems(session, appendItems, state._context, binding, {
      state,
      revision,
      shellHistory,
    });
    return verifiedSelection;
  }
  checkCancellation(state._context);
  throw new UserError(
    'Concurrent Session writes prevented a stable history read. Please retry with the same RunState.',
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

const UNACKNOWLEDGED_WRITE_ERROR =
  'Session history changed while a resumed write was unacknowledged and cannot be reconciled safely.';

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
  throw new UserError(UNACKNOWLEDGED_WRITE_ERROR);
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
    if (pending.inputOnly) {
      const binding = getSessionCompactionState(session, state);
      if (!binding || binding !== sessionCompactionStates.get(state)) {
        throw new UserError(
          'A pending input replacement requires the original Session instance.',
        );
      }
      await saveStreamInputToSession(
        session,
        pending.items,
        state._context,
        binding,
        state,
        pending.inputReceipt,
      );
      markSessionHistoryTransactionInputPersisted(state);
      pendingStreamInputs.delete(state);
      return;
    }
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
  const binding = getSessionCompactionState(session, state)!;
  await withSessionWrite(
    binding,
    pending.operation === 'append' ? 'append' : 'replace',
    (previous) =>
      reconcileStoredInput(session, state, pending, binding, previous),
  );
  if (pending.admittedRange)
    commitSessionPersistenceState({ session, state, ...pending.admittedRange });
  if (pending.inputReceipt) state._sessionInputReceipt = pending.inputReceipt;
  markSessionHistoryTransactionInputPersisted(state);
  pendingStreamInputs.delete(state);
}

// A plain Session cannot distinguish identical shell records from different
// pauses. Protection against compaction alone does not prove who wrote them.
function assertShellWriteAcknowledged(
  items: RunItem[],
  revision: SessionWrites['revision'] | undefined,
) {
  for (const item of items) {
    if (item.type !== 'tool_call_item' && item.type !== 'tool_call_output_item')
      continue;
    const id = item._compactionApprovalId;
    if (
      id?.startsWith(LOCAL_ONLY_APPROVAL_PREFIX) &&
      !revision?.shellApprovals?.has(id)
    )
      throw new UserError(UNACKNOWLEDGED_WRITE_ERROR);
  }
}

async function reconcileStoredInput(
  session: Session,
  state: RunState<any, any>,
  pending: PendingStreamInput,
  binding: SessionCompactionState,
  previous: SessionWrites['revision'] | undefined,
): Promise<void> {
  const { writes } = binding;
  const attempt = previous !== undefined ? writes.revision : undefined;
  // A failed recovery read has not dispatched another write. Keep the
  // previous receipt available for another uncontested inspection.
  if (attempt && previous?.shellApprovals)
    attempt.shellApprovals = previous.shellApprovals;
  checkCancellation(state._context);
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
  const { operation, beforeItems, comparableItems, admittedRange } = pending;
  const runItems = admittedRange
    ? state._generatedItems.slice(
        state._currentTurnPersistedItemCount,
        admittedRange.persistedItemCount,
      )
    : [];
  const native = operation === 'replaceWithCompaction';
  // A native replacement can keep the old records behind a new replay boundary.
  const committed =
    operation === 'append'
      ? !needsSessionAppend(currentItems, {
          beforeItems,
          comparableAppendItems: comparableItems,
        })
      : sessionItemArraysMatch(currentItems, comparableItems) ||
        (native &&
          sessionItemArraysMatch(currentItems, [
            ...beforeItems,
            ...comparableItems,
          ]));
  // A peer can finish between the snapshot and our retry. Its records
  // belong to neither this acknowledgement nor a new append baseline.
  if (attempt !== writes.revision) {
    throw new UserError(UNACKNOWLEDGED_WRITE_ERROR);
  }
  if (committed) {
    assertShellWriteAcknowledged(runItems, previous);
    return;
  }
  if (
    operation !== 'append' &&
    (native !== Boolean(session.replaceHistoryWithCompaction) ||
      !sessionItemArraysMatch(currentItems, beforeItems))
  ) {
    throw new UserError(
      'Session history changed or replacement support differs since the failed Session write.',
    );
  }

  // A streamed pause can first reach storage on this retry. Protect it
  // before releasing the write barrier and executing the approved tool.
  checkCancellation(state._context);
  const input = structuredClone(pending.items);
  const write = () =>
    operation === 'append'
      ? appendSessionItems(session, input, state._context, binding)
      : replaceSessionItemsWithRecovery(
          session,
          storedItems,
          input,
          state._context,
          pending.items,
        );
  if (attempt) delete attempt.shellApprovals;
  await writeWithShellApprovals(session, state._context, input, write, {
    runItems,
    attempt,
    before: storedItems,
  });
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
    let attempted;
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
      attempted = { appendReady: pending, appendItems };
    }
    checkCancellation(state._context);
    const sessionId = await session.getSessionId();
    if (sessionId !== pending.sessionId) {
      throw new UserError(
        'A pending Session write belongs to a different session and cannot be resumed safely.',
      );
    }

    const range = restoredTerminalRange(state, pending);
    let verifiedSelection;
    let needsAppend = true;
    if (!attempted) {
      verifiedSelection = await dispatchPreparedSessionWrite(
        session,
        state,
        range,
      );
    } else {
      checkCancellation(state._context);
      const binding = getSessionCompactionState(session, state)!;
      const { writes } = binding;
      if (writes.pending) throw new UserError(UNACKNOWLEDGED_WRITE_ERROR);
      const { revision } = writes;
      const storedItems = await getSessionItems(session, state._context);
      const currentItems = comparableStoredItems(session, storedItems);
      const { appendReady, appendItems } = attempted;
      needsAppend = needsSessionAppend(currentItems, appendReady);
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
      const shellHistory =
        needsAppend && appendItems.some((item) => item.type === 'shell_call')
          ? await readShellHistory(session, state._context)
          : undefined;
      checkCancellation(state._context);
      // Replacements also count as pending. With no writer, we can confirm
      // this snapshot or reserve the retry in withSessionWrite without yielding.
      if (writes.pending || revision !== writes.revision)
        throw new UserError(UNACKNOWLEDGED_WRITE_ERROR);
      if (needsAppend) {
        await addSessionItems(session, appendItems, state._context, binding, {
          state,
          revision,
          shellHistory,
        });
      } else if (revision !== null) {
        // A restored journal may be the first observation on a new Session.
        assertShellWriteAcknowledged(
          state._generatedItems.slice(
            pending.alreadyPersistedCount,
            pending.persistedItemCount,
          ),
          revision,
        );
      }
    }

    commitSessionPersistenceState({
      session,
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
  session: Session;
  state: RunState<any, any>;
  persistedItemCount: number;
  deferredRunItemIndexes: readonly number[];
}): void {
  const { state, persistedItemCount, deferredRunItemIndexes } = options;
  // Reconciliation may commit before a restored RunState has a live binding.
  // Only a confirmed result for this approval can retire the pause.
  const approvals = sessionWrites.get(options.session)?.localShellApprovals;
  if (approvals?.size) {
    for (const item of state._generatedItems.slice(
      state._currentTurnPersistedItemCount,
      persistedItemCount,
    )) {
      if (
        item.type === 'tool_call_output_item' &&
        item.rawItem.type === 'shell_call_output' &&
        item._compactionApprovalId &&
        approvals.get(item._compactionApprovalId) === item.rawItem.callId
      )
        approvals.delete(item._compactionApprovalId);
    }
  }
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
      !persistencePlan.useHistoryTransaction
    ) {
      await retainUnattemptedStreamInput(
        session,
        state,
        sessionInputItems ?? [],
        persistenceOptions.inputReceipt,
      );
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
    generatedCount?: number,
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
    private filterGeneratedCount = 0;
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

    recordTurnItems: SessionPersistenceTracker['recordTurnItems'] = (
      ...args
    ) => {
      const recording = this.recordInputSnapshot(...args);
      // Either input callback can supply a marker. Only the final persistable
      // snapshot identifies its owner. The model's default window may omit
      // part of the prefix that the marker supersedes.
      const binding = options.compactionState;
      if (
        !this.session ||
        !binding ||
        binding.inputMarkerHistory ||
        binding.revision !== binding.writes.revision ||
        !this.getItemsForPersistence()?.some(
          (item) => item.type === 'compaction',
        )
      ) {
        return recording;
      }
      return this.captureMarkerHistory(this.session, binding, recording);
    };

    private async captureMarkerHistory(
      session: Session,
      binding: SessionCompactionState,
      recording: void | Promise<void>,
    ) {
      if (recording) await recording;
      checkCancellation(this.runContext);
      if (binding.revision !== binding.writes.revision) return;
      const baseline = await readCompactionHistory(
        session,
        binding,
        this.runContext,
      );
      if (binding.revision === binding.writes.revision) {
        binding.inputMarkerHistory = structuredClone(baseline);
      }
    }

    private recordInputSnapshot = (
      sourceItems: (AgentInputItem | undefined)[],
      filteredItems?: AgentInputItem[],
      generatedCount = 0,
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
        if (this.tracksLiveInput) {
          this.filterSources = sourceItems;
          this.filterGeneratedCount = generatedCount;
        }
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

    // Keep the unsaved prefix until storage chooses whether to replace it.
    // Only a successful write or reconciliation publishes the receipt.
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
      // An injection from the request that produced a new marker belongs
      // to the prefix. Keep it until storage decides whether to trim that
      // prefix. Later requests already count injections in the new window.
      const marker =
        retained[0]?.rawItem.type === 'compaction'
          ? generated.length - retained.length
          : -1;
      const compacted = marker >= 0 && marker < this.filterGeneratedCount;
      const start = compacted ? marker : persisted;
      const inputReceipt = new Set(saved);
      if (marker >= persisted) {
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
      // additions belong immediately after the hidden marker.
      let anchor =
        compacted &&
        !positions.includes(start) &&
        positions.some((position) => position !== undefined)
          ? start
          : undefined;
      let cursor = 0;
      const following = new Map<AgentInputItem, RunItem>();
      const prefixCounts = new Map<string, number>();
      const windowCounts = new Map<string, number>();
      const items = this.filteredSnapshot?.filter((item, index) => {
        const entry = this.persistedInputOrder[index];
        let key: string | number;
        let beforeMarker = false;
        if (entry.type === 'owned') {
          key = entry.index;
        } else {
          while (cursor < entry.position) {
            anchor = positions[cursor++] ?? anchor;
          }
          // Leading guidance can precede a marker even on a later tool
          // request. Only a persisted marker has already cut that prefix.
          beforeMarker = marker >= 0 && (!compacted || anchor === undefined);
          if (beforeMarker && marker < persisted) return false;
          const counts = beforeMarker ? prefixCounts : windowCounts;
          const identity = entry.digest!;
          const count = counts.get(identity) ?? 0;
          counts.set(identity, count + 1);
          key = count + ':' + identity;
        }
        // The next model window counts its own occurrences, even when
        // storage keeps the prefix because another run wrote first.
        if (beforeMarker) {
          if (saved?.has(key)) return false;
        } else {
          if (inputReceipt.has(key)) return false;
          inputReceipt.add(key);
        }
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

// A replacement can be blocked before writeSessionInput records an attempt.
// Preserve any stronger evidence from an actual write or failed snapshot.
async function retainUnattemptedStreamInput(
  session: Session,
  state: RunState<any, any>,
  input: AgentInputItem[],
  inputReceipt?: Set<string | number>,
  inputOnly?: true,
) {
  if (hasPendingStreamInput(state)) return;
  try {
    pendingStreamInputs.set(state, {
      operation: 'prepare',
      inputOnly,
      inputReceipt,
      sessionId: await session.getSessionId(),
      items: normalizeItemsForSessionPersistence(input),
    });
  } catch {
    pendingStreamInputs.set(state, null);
  }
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
  const replace = compactedInput[0]?.type === 'compaction';
  if (!replace) {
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
  await withSessionWrite(
    compactionState,
    replace ? 'replace' : 'append',
    () =>
      writeWithShellApprovals(session, runContext, compactedInput, () =>
        writeSessionInput(
          session,
          compactedInput,
          state,
          runContext,
          compactionState,
          { inputReceipt },
        ),
      ),
    state && replace
      ? { session, state, items: compactedInput, inputReceipt }
      : undefined,
  );
  if (state && inputReceipt) state._sessionInputReceipt = inputReceipt;
}

// The default model window can omit a paused call that a replacement
// would clear. Inspect every active record, including calls pruned for replay.
async function readCompactionHistory(
  session: Session,
  binding: SessionCompactionState,
  runContext?: RunContext<any>,
) {
  const stored = await getSessionItems(session, runContext, FULL_HISTORY_LIMIT);
  checkCancellation(runContext);
  if (!canDiscardSessionHistory(session, trimToLatestCompaction(stored))) {
    binding.revision = undefined;
  }
  return stored;
}

function canDiscardSessionHistory(
  session: Session,
  active: AgentInputItem[],
): boolean {
  const local = sessionWrites.get(session)?.localShellApprovals;
  if (local?.size) {
    const pending = new Set(local.values());
    if (
      active.some(
        (item) => item.type === 'shell_call' && pending.has(item.callId),
      )
    ) {
      return false;
    }
  }
  return hasCompleteApprovalGroups(active);
}

// Under the replacement barrier, replay concurrent appends after the
// supplied marker. Merely appending the marker would hide those turns.
function reconcileInputMarker(
  session: Session,
  binding: SessionCompactionState | undefined,
  previous: AgentInputItem[],
  input: AgentInputItem[],
): AgentInputItem[] {
  if (!binding || binding.revision === binding.writes.revision) return input;
  const before = binding.inputMarkerHistory;
  if (
    !before ||
    !agentItemRangeMatches(
      comparableStoredItems(session, previous),
      comparableStoredItems(session, before),
      0,
    )
  ) {
    throw new UserError(
      'Session history changed before the input compaction marker could be saved.',
    );
  }
  const appended = previous.slice(before.length);
  if (appended.some((item) => item.type === 'compaction')) {
    throw new UserError(
      'Cannot combine independent Session compaction markers.',
    );
  }
  return [input[0], ...appended, ...input.slice(1)];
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
      input = reconcileInputMarker(
        session,
        compactionState,
        previousItems,
        input,
      );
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
      await appendSessionItems(session, input, runContext, compactionState);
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
  await withSessionWrite(
    getSessionCompactionState(session, state),
    'replace',
    () =>
      reconcileLegacyCompactionSessionItems(
        session,
        sanitizedPendingItems,
        state,
      ),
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
  if (compactionState) {
    const { writes } = compactionState;
    while (writes.replacement) await writes.replacement;
    // Capture before the read. A write that starts or finishes during the
    // read may already be missing from the returned snapshot.
    compactionState.revision = writes.pending ? undefined : writes.revision;
  }
  if (
    compactionState &&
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

function readShellHistory(session: Session, runContext?: RunContext<any>) {
  return getSessionItems(session, runContext, FULL_HISTORY_LIMIT).catch(
    () => null,
  );
}

// Count the normalized batch, including replayed input and injected items.
// Only generated RunItems can supply a local approval identity.
async function writeWithShellApprovals(
  session: Session,
  runContext: RunContext<any> | undefined,
  items: AgentInputItem[],
  write: () => Promise<void>,
  options: {
    runItems?: RunItem[];
    // Null means the full read failed. Never repeat it after journal promotion.
    before?: AgentInputItem[] | null;
    attempt?: SessionWrites['revision'];
    transaction?: SessionTransactionEvidence;
    transactionType?: SessionHistoryTransaction['type'];
    operationId?: string;
  } = {},
) {
  const writes = sessionWrites.get(session);
  if (!writes) return write();
  const calls = new Set<string>();
  for (const item of items) {
    if (item.type === 'shell_call') calls.add(item.callId);
  }
  const approvals = new Map<string, string>();
  for (const item of options.runItems ?? []) {
    if (item.type !== 'tool_call_item' && item.type !== 'tool_call_output_item')
      continue;
    const id = item._compactionApprovalId;
    if (!id) continue;
    if (item.rawItem.type === 'shell_call') {
      if (!calls.has(item.rawItem.callId)) continue;
      approvals.set(id, item.rawItem.callId);
    }
    if (options.attempt && id.startsWith(LOCAL_ONLY_APPROVAL_PREFIX))
      (options.attempt.shellApprovals ??= new Set()).add(id);
  }
  // A Session may consume the array passed to addItems.
  const save: SessionSave = {
    kind:
      options.transactionType === 'replace_suffix'
        ? 'replace_suffix'
        : calls.size
          ? 'shell'
          : 'other',
    items: items.slice(),
    approvals,
    confirmed: false,
    transaction: options.transaction,
  };
  // A context-aware Session can route every run to a different history.
  // Keep the replacement barrier shared, but reconcile that save only
  // against its own baseline and RunContext.
  const scope: Pick<SessionWrites, 'activeSaves' | 'shellWrites'> =
    isRunContextAwareSession(session) ? {} : writes;
  const active = (scope.activeSaves ??= new Set());
  // Only the first active append can have an uninterrupted prefix. A
  // second ordinary writer may interleave rows even if it finishes before
  // the first shell save reads its baseline.
  if (save.kind === 'other' && scope.shellWrites?.before === undefined) {
    const first = active.values().next().value;
    if (first) first.aloneBeforeRead = false;
    else save.aloneBeforeRead = true;
  }
  const group =
    save.kind === 'shell'
      ? (scope.shellWrites ??= {
          saves: Array.from(active),
        })
      : scope.shellWrites;
  group?.saves.push(save);
  active.add(save);
  try {
    if (save.kind === 'shell' && group && group.before === undefined) {
      const before =
        options.before === undefined
          ? await readShellHistory(session, runContext)
          : options.before;
      // The first dispatch establishes the shared prefix. Other reads can
      // finish later and already include one of the overlapping writes.
      if (group.before === undefined) group.before = before?.slice() ?? null;
    }
    checkCancellation(runContext);
    if (save.kind === 'shell' && options.operationId) {
      const receipts = activeHistoryAppends.get(session) ?? new Map();
      activeHistoryAppends.set(session, receipts);
      save.receipt = {};
      receipts.set(options.operationId, save.receipt);
      try {
        await write();
      } finally {
        receipts.delete(options.operationId);
        if (!receipts.size) activeHistoryAppends.delete(session);
      }
    } else {
      await write();
    }
    save.confirmed = true;
    for (const [id, callId] of approvals)
      (writes.localShellApprovals ??= new Map()).set(id, callId);
  } finally {
    // Calls can become visible before addItems resolves. Only the last
    // writer knows which successful saves account for those occurrences.
    active.delete(save);
    // A shell group may have started while this append was in flight.
    const current = scope.shellWrites;
    if (current && !active.size)
      await settleShellWrites(session, runContext, writes, current);
  }
}

// Clearing history can reset operation IDs. Credit an atomic retry only
// when the other writers cannot account for the observed rows on their own.
function requiresTransactionAppend(
  session: Session,
  added: AgentInputItem[],
  batch: AgentInputItem[],
  group: NonNullable<SessionWrites['shellWrites']>,
  retry: SessionSave,
) {
  const candidates: string[][] = [];
  const keys = new Set(batch.map(sessionReconciliationKey));
  // Repeated attempts are a single atomic operation, including retries
  // within this group after an acknowledgement was lost.
  const seen = new Set([retry.transaction]);
  const before = comparableStoredItems(session, group.before ?? []);
  for (const other of group.saves) {
    if (other.transaction) {
      if (seen.has(other.transaction)) continue;
      seen.add(other.transaction);
    }
    const items = comparableStoredItems(session, other.items);
    // An unacknowledged ordinary append may already end the baseline.
    // To contribute any new row, at most length - 1 rows could precede
    // the read. The rest may be interleaved with any later append.
    if (
      other.aloneBeforeRead &&
      other.confirmed &&
      agentItemRangeMatches(before, items, before.length - items.length)
    ) {
      const boundary = before.slice(before.length - items.length + 1);
      let next = 0;
      for (const row of [...boundary, ...added]) {
        if (agentItemRangeMatches(items, [row], next)) next++;
        if (next === items.length) break;
      }
      if (next < items.length) continue;
    }
    const candidate = items
      .map(sessionReconciliationKey)
      .filter((key) => keys.has(key));
    if (candidate.length) candidates.push(candidate);
  }

  // A custom store may not report whether the operation was new. To explain
  // a no-op, each observed row must come from one competing write, in order.
  // A failed append can leave a subsequence. Taking its earliest matching
  // copy leaves every possible continuation available.
  let cursors = [candidates.map(() => 0)];
  for (const item of added) {
    const key = sessionReconciliationKey(item);
    if (!keys.has(key)) continue;
    const next = new Map<string, number[]>();
    for (const cursor of cursors) {
      for (const [writer, candidate] of candidates.entries()) {
        const index = candidate.indexOf(key, cursor[writer]);
        if (index < 0) continue;
        const advanced = cursor.slice();
        advanced[writer] = index + 1;
        next.set(advanced.join(','), advanced);
        // Identical messages across many writers can produce exponentially
        // many interleavings. Preserve the disputed pause on excess ambiguity.
        if (next.size > 256) return false;
      }
    }
    if (!next.size) return true;
    cursors = Array.from(next.values());
  }
  return false;
}

async function settleShellWrites(
  session: Session,
  runContext: RunContext<any> | undefined,
  writes: SessionWrites,
  group: NonNullable<SessionWrites['shellWrites']>,
) {
  const { saves, before } = group;
  const count = saves.length;
  const uncertain = new Map<string, string>();
  const transactions = new Set<SessionTransactionEvidence>();
  for (const save of saves) {
    if (save.kind !== 'shell' || save.confirmed) continue;
    if (save.transaction) transactions.add(save.transaction);
    for (const [id, callId] of save.approvals) uncertain.set(id, callId);
  }
  if (uncertain.size || transactions.size) {
    const confirmed = saves.filter(
      (save) =>
        save.kind === 'shell' && (save.receipt?.appended ?? save.confirmed),
    );
    // A retry can finish while an earlier save is still pending.
    for (const save of confirmed)
      for (const id of save.approvals.keys()) uncertain.delete(id);
    try {
      const stored = await getSessionItems(
        session,
        runContext,
        FULL_HISTORY_LIMIT,
      );
      // A rollback may reinsert the original history with fresh backend IDs.
      if (
        before &&
        (agentItemRangeMatches(stored, before, 0) ||
          sessionItemArraysMatch(
            comparableStoredItems(session, stored.slice(0, before.length)),
            comparableStoredItems(session, before),
          ))
      ) {
        const added = stored.slice(before.length);
        const comparable = comparableStoredItems(session, added);
        // A short append can be a prefix of a longer one that committed
        // first. Count confirmed calls without assigning positions to saves.
        const confirmedCalls = new Map<string, number>();
        for (const save of confirmed) {
          const batch = comparableStoredItems(session, save.items);
          if (
            !save.receipt?.appended &&
            save.transaction?.mayHaveCommitted &&
            (!comparable.some((_, start) =>
              agentItemRangeMatches(comparable, batch, start),
            ) ||
              !requiresTransactionAppend(
                session,
                comparable,
                batch,
                group,
                save,
              ))
          )
            continue;
          for (const [index, item] of save.items.entries()) {
            if (item.type !== 'shell_call') continue;
            const key = sessionReconciliationKey([item.callId, batch[index]]);
            confirmedCalls.set(key, (confirmedCalls.get(key) ?? 0) + 1);
          }
        }
        // A store's comparison can use wire fields. Keep the SDK call ID.
        const remaining = new Set<string>();
        for (const [index, item] of added.entries()) {
          if (item.type !== 'shell_call') continue;
          const key = sessionReconciliationKey([
            item.callId,
            comparable[index],
          ]);
          if (!consumeCount(confirmedCalls, key)) remaining.add(item.callId);
        }
        for (const [id, callId] of uncertain)
          if (!remaining.has(callId)) uncertain.delete(id);
        // Settle failed transactions before releasing the write barrier.
        // A later replacement can erase a batch but keep its operation ID.
        for (const save of saves) {
          if (
            save.transaction &&
            !save.items.some(
              (item) =>
                item.type === 'shell_call' && remaining.has(item.callId),
            )
          )
            transactions.delete(save.transaction);
        }
      }
    } catch {
      // Preserve uncertain calls without masking the original write error.
    }
    // A later admission owns settlement, even if it already finished.
    if (saves.length !== count) return;
    for (const transaction of transactions) transaction.mayHaveCommitted = true;
    for (const [id, callId] of uncertain)
      (writes.localShellApprovals ??= new Map()).set(id, callId);
  }
  if (writes.shellWrites === group) writes.shellWrites = undefined;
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
    if (!item._compactionApprovalId) continue;
    const key = getLocalCompactionPairKey(item.rawItem);
    if (!key) continue;
    if (!item._compactionApprovalId.startsWith(LOCAL_ONLY_APPROVAL_PREFIX))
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
      session,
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

  // An inline marker represents only the history seen by this run. Even a
  // suffix transaction would hide a competing turn on the next replay.
  // Select the storage range here so retries keep the same transaction.
  const binding = getSessionCompactionState(session, state);
  const generatedMarker = newRunItems.some(
    (item) => item.type === 'compaction_item',
  );
  const previous =
    generatedMarker && binding && binding.revision === binding.writes.revision
      ? await readCompactionHistory(session, binding, state._context)
      : undefined;
  // Revalidate after the full read. A competing write invalidates both
  // the generated marker and the rollback snapshot.
  const stale =
    generatedMarker &&
    binding &&
    (binding.writes.pending > 0 ||
      binding.writes.revision !== binding.revision);
  const storageRunItems = stale
    ? newRunItems.filter((item) => item.type !== 'compaction_item')
    : newRunItems;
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
        storageRunItems,
      ),
      replaceRunItemIndexes: getRunItemIndexesForPendingTransaction(
        state,
        runItemsToReplace,
      ),
      alreadyPersistedCount,
      persistedItemCount,
      deferredItemIndexes: deferredRunItemIndexes,
    });
    if (transactionKind === 'accepted_replace' && previous && !stale) {
      // Capture the history that authorized this generated marker before
      // the session ID lookup or a retry can admit another writer.
      transactionEvidence.set(state._pendingSessionHistoryTransaction, {
        before: previous.slice(),
      });
    }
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
  // Select the caller's markers before normalization clones and deduplicates
  // the items. Retain injections interleaved with the generated output.
  const items = stale
    ? trimToLatestCompaction(
        normalizeItemsForSessionPersistence(
          itemsToSave.filter(
            (item) =>
              item.type !== 'compaction' || extraInputItems.includes(item),
          ),
        ),
      )
    : compactedItems;
  const replace = items[0]?.type === 'compaction';
  if (!replace && resumedSessionWritePreparation) {
    await appendPreparedResumedSessionWrite({
      session,
      state,
      preparation: resumedSessionWritePreparation,
    });
  } else {
    await withSessionWrite(
      binding,
      replace ? 'replace' : 'append',
      async (previousRevision) => {
        checkCancellation(state._context);
        const input = prepareCompactionApprovalsForStorage(
          session,
          state,
          items,
          storageRunItems,
        );
        await writeWithShellApprovals(
          session,
          state._context,
          input,
          async () => {
            if (options.liveAdmission || options.recoverStoppedWrite) {
              await writeSessionInput(
                session,
                input,
                state,
                state._context,
                binding,
                {
                  inputReceipt: options.inputReceipt,
                  admittedRange: { persistedItemCount, deferredRunItemIndexes },
                },
                options.liveAdmission,
              );
            } else if (replace) {
              const previousItems =
                previous && !stale
                  ? previous
                  : await getSessionItems(
                      session,
                      state._context,
                      FULL_HISTORY_LIMIT,
                    );
              await replaceSessionItemsWithRecovery(
                session,
                previousItems,
                reconcileInputMarker(session, binding, previousItems, input),
                state._context,
              );
            } else if (input.length) {
              await appendSessionItems(session, input, state._context, binding);
            }
          },
          {
            runItems: storageRunItems,
            before: previous && !stale ? previous : undefined,
            attempt:
              previousRevision !== undefined
                ? binding?.writes.revision
                : undefined,
          },
        );
      },
      // Queue admission and stopped turns already own their retry ranges.
      replace &&
        !options.liveAdmission &&
        !options.recoverStoppedWrite &&
        extraInputItems.some((item) => item.type === 'compaction')
        ? {
            session,
            state,
            items: extraInputItems,
            inputReceipt: options.inputReceipt,
          }
        : undefined,
    );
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

// A replacement rollback can restore records without restoring operation
// IDs. Keep the expected result of this live write until it is acknowledged.
type SessionTransactionEvidence = {
  before?: AgentInputItem[];
  result?: AgentInputItem[];
  mayHaveCommitted?: boolean;
};
const transactionEvidence = new WeakMap<object, SessionTransactionEvidence>();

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
  const binding = getSessionCompactionState(session, state);
  const markerInput =
    state._currentTurnSessionHistoryTransactionInputItems?.some(
      (item) => item.type === 'compaction',
    );
  const evidence = transactionEvidence.get(pending) ?? {};
  transactionEvidence.set(pending, evidence);
  await withSessionWrite(
    binding,
    markerInput || evidence.before ? 'replace' : 'append',
    async () => {
      checkCancellation(state._context);
      let transaction = buildPendingSessionHistoryTransaction(state);
      if (evidence.before && transaction.type === 'replace_suffix') {
        // Matching suffixes can belong to distinct runs. After an intervening
        // write, require the original history or our already committed result.
        if (binding && binding.revision !== binding.writes.revision) {
          const stored = await getSessionItems(
            session,
            state._context,
            FULL_HISTORY_LIMIT,
          );
          checkCancellation(state._context);
          const current = comparableStoredItems(session, stored);
          if (
            evidence.result &&
            agentItemRangeMatches(
              current,
              comparableStoredItems(session, evidence.result),
              0,
            )
          )
            return;
          if (
            !sessionItemArraysMatch(
              current,
              comparableStoredItems(session, evidence.before),
            )
          )
            throw new UserError(UNACKNOWLEDGED_WRITE_ERROR);
        }
        evidence.result = [
          ...evidence.before.slice(
            0,
            evidence.before.length - transaction.expectedSuffix.length,
          ),
          ...structuredClone(transaction.replacement),
        ];
      }
      if (
        markerInput &&
        transaction.type === 'append_items' &&
        binding &&
        binding.revision !== binding.writes.revision
      ) {
        // Even an earlier append attempt may have failed before commit.
        // Recheck the stored history under the barrier on every retry.
        const previous = await getSessionItems(
          session,
          state._context,
          FULL_HISTORY_LIMIT,
        );
        checkCancellation(state._context);
        const expected = evidence.result;
        if (
          expected &&
          sessionItemArraysMatch(
            comparableStoredItems(session, previous),
            comparableStoredItems(session, expected),
          )
        ) {
          // Settle the pending range below without dispatching a second write.
          return;
        }
        transaction = {
          type: 'replace_suffix',
          expectedSuffix: previous,
          replacement: reconcileInputMarker(
            session,
            binding,
            previous,
            trimToLatestCompaction(transaction.items),
          ),
        };
      }
      checkCancellation(state._context);
      if (markerInput && !evidence.before && binding?.inputMarkerHistory) {
        const expected =
          transaction.type === 'replace_suffix'
            ? transaction.replacement
            : [...binding.inputMarkerHistory, ...transaction.items];
        evidence.result = structuredClone(expected);
      }
      const transactionArgs = { operationId: pending.operationId, transaction };
      const apply = () =>
        trackStorageWrite(binding, () =>
          isRunContextAwareSession(session)
            ? session.applyHistoryTransaction(transactionArgs, state._context)
            : session.applyHistoryTransaction(transactionArgs),
        );
      // Only dispatched writes can contribute rows. A rejected recovery
      // read holds the same barrier but cannot account for another save.
      await writeWithShellApprovals(
        session,
        state._context,
        transaction.type === 'append_items'
          ? transaction.items
          : transaction.replacement,
        apply,
        {
          transaction: evidence,
          transactionType: transaction.type,
          operationId: pending.operationId,
        },
      );
    },
  );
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
  state: RunState<any, any>,
): Promise<void> {
  if (pendingItems.length === 0 || pendingItems[0]?.type !== 'compaction') {
    throwLegacyCompactionReconciliationError();
  }
  assertPersistableCompactionBoundary(pendingItems);

  const runContext = state._context;
  const previousItems = await getSessionItems(
    session,
    runContext,
    FULL_HISTORY_LIMIT,
  );
  const active = trimToLatestCompaction(previousItems);
  assertValidCompactionItems(active);
  const stored = getComparableSessionItems(session, active);
  const expected = getComparableSessionItems(session, pendingItems);
  if (sessionItemArraysMatch(stored, expected)) return;
  if (
    stored.length !== active.length ||
    expected.length !== pendingItems.length
  ) {
    throwLegacyCompactionReconciliationError();
  }

  const suffix = expected.slice(1);
  // A legacy snapshot has no write revision. If an earlier occurrence also
  // matches, the last one could belong to a different interrupted run.
  const suffixStart = stored.length - suffix.length;
  if (
    suffixStart < 0 ||
    stored.findIndex((_, index) =>
      agentItemRangeMatches(stored, suffix, index),
    ) !== suffixStart
  ) {
    throwLegacyCompactionReconciliationError();
  }

  const prefix = active.slice(0, suffixStart);
  if (!canDiscardSessionHistory(session, prefix)) {
    throwLegacyCompactionReconciliationError();
  }

  // A full rollback read can expose a suffix beyond the default window.
  // Only extend legacy repair to that suffix if the checkpoint accounts
  // for every record the replacement would discard.
  if (
    prefix.length &&
    !sessionItemArraysMatch(
      stored.slice(0, suffixStart),
      getComparableSessionItems(
        session,
        normalizeItemsForSessionPersistence(
          toAgentInputList(state._originalInput),
        ),
      ),
    )
  ) {
    const window = getComparableSessionItems(
      session,
      await getSessionItems(session, runContext),
    );
    if (!agentItemRangeMatches(window, suffix, window.length - suffix.length)) {
      throwLegacyCompactionReconciliationError();
    }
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
  const rollbackItems = previousItems.slice();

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
      await appendSessionItems(session, replacementItems, runContext);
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
      FULL_HISTORY_LIMIT,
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
      await appendSessionItems(session, previousItems, runContext);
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
  const binding = isOpenAIResponsesCompactionOwnershipAwareSession(session)
    ? getSessionCompactionState(session, state)
    : undefined;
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
