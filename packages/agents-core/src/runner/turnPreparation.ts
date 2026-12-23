import { checkCancellation } from './cooperativeCancellation';
import { Agent, AgentOutputType } from '../agent';
import { MaxTurnsExceededError, UserError } from '../errors';
import {
  RunHandoffCallItem,
  RunHandoffOutputItem,
  RunInputItem,
  RunItem,
} from '../items';
import logger from '../logger';
import type { RunConfig } from '../run';
import { RunState } from '../runState';
import type { AgentInputItem } from '../types';
import type {
  InputGuardrailDefinition,
  InputGuardrailResult,
} from '../guardrail';
import { ServerConversationTracker } from './conversation';
import {
  buildInputGuardrailDefinitions,
  type GuardrailTracker,
  runInputGuardrails,
  splitInputGuardrails,
} from './guardrails';
import {
  extractOutputItemsFromRunItems,
  prepareModelInputItems,
  toAgentInputList,
} from './items';
import { agentItemRangeMatches } from './sessionItems';
import { retainedUsersForTurn } from './sessionPersistence';
import { ensureAgentSpan } from './tracing';
import type { Span, Trace } from '../tracing';
import { getToolCallOutputItem } from './toolExecution';
import type { ProcessedResponse } from './types';

type GuardrailHandlers = {
  onParallelPromise?: (promise: Promise<InputGuardrailResult[]>) => void;
  onParallelError?: (error: unknown) => void;
  onBlockingError?: (error: unknown) => void;
  onParallelTripwire?: () => void;
};

type PreparedTurn = {
  checkInput: () => Promise<void>;
  selectInput: (pending: RunInputItem[]) => {
    turnInput: AgentInputItem[];
    replayedRetainedUsers: boolean;
    selectedPending: RunInputItem[];
  };
  pendingInputItems: RunInputItem[];
  pendingInputSourceItems: AgentInputItem[];
};

// Keep run-local input normalizations stable so identity-preserving filters can reuse them
// across turns without changing the serialized RunState boundary.
type PreparedInputIdentityCache = {
  guardrailPrefix?: AgentInputItem[];
  normalizedStringInput?: {
    source: string;
    items: AgentInputItem[];
  };
  pendingInputItems: WeakMap<object, RunInputItem[]>;
};

// Only the exact array handed to a live guardrail can carry replay into a
// fresh run. Ordinary history, including copies, still trims at compaction.
const activeGuardrailPrefixes = new WeakMap<
  AgentInputItem[],
  AgentInputItem[]
>();

export function bindGuardrailReplay(
  state: RunState<any, any>,
  input: AgentInputItem[],
) {
  const prefix = activeGuardrailPrefixes.get(input);
  if (prefix) getPreparedInputIdentityCache(state).guardrailPrefix = prefix;
}

const preparedInputIdentityByRunState = new WeakMap<
  RunState<any, any>,
  PreparedInputIdentityCache
>();

function getPreparedInputIdentityCache<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(state: RunState<TContext, TAgent>): PreparedInputIdentityCache {
  const cached = preparedInputIdentityByRunState.get(state);
  if (cached) {
    return cached;
  }
  const created = { pendingInputItems: new WeakMap<object, RunInputItem[]>() };
  preparedInputIdentityByRunState.set(state, created);
  return created;
}

function getPreparedOriginalInput<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(
  state: RunState<TContext, TAgent>,
  input: string | AgentInputItem[],
): AgentInputItem[] {
  if (typeof input !== 'string') {
    return input;
  }
  const cache = getPreparedInputIdentityCache(state);
  if (cache.normalizedStringInput?.source === input) {
    return cache.normalizedStringInput.items;
  }
  const normalized = prepareModelInputItems(input, []);
  cache.normalizedStringInput = { source: input, items: normalized };
  return normalized;
}

export function getPreparedPendingInputItem<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(
  state: RunState<TContext, TAgent>,
  item: AgentInputItem,
  occurrenceIndex: number,
): RunInputItem {
  if (!item || typeof item !== 'object') {
    return new RunInputItem(structuredClone(item), state._currentAgent);
  }
  const cache = getPreparedInputIdentityCache(state);
  const cached = cache.pendingInputItems.get(item as object)?.[occurrenceIndex];
  if (cached) {
    cached.agent = state._currentAgent;
    return cached;
  }
  const prepared = new RunInputItem(structuredClone(item), state._currentAgent);
  const preparedOccurrences = cache.pendingInputItems.get(item as object) ?? [];
  preparedOccurrences[occurrenceIndex] = prepared;
  cache.pendingInputItems.set(item as object, preparedOccurrences);
  if (prepared.rawItem && typeof prepared.rawItem === 'object') {
    cache.pendingInputItems.set(prepared.rawItem as object, [prepared]);
  }
  return prepared;
}

type PrepareTurnOptions<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
> = {
  state: RunState<TContext, TAgent>;
  input: string | AgentInputItem[];
  generatedItems: RunItem[];
  isResumedState: boolean;
  preserveTurnPersistenceOnResume?: boolean;
  continuingInterruptedTurn: boolean;
  serverConversationTracker?: ServerConversationTracker;
  inputGuardrailDefs: InputGuardrailDefinition[];
  inputGuardrailInputFormat?: RunConfig['inputGuardrailInputFormat'];
  guardrailHandlers?: GuardrailHandlers;
  checkWithLiveInput?: boolean;
  onAgentSpanReady?: (turn: number, agentName: string) => void;
  agentSpanParent?: Span<any> | Trace;
};

export async function prepareTurn<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(options: PrepareTurnOptions<TContext, TAgent>): Promise<PreparedTurn> {
  const {
    state,
    input,
    generatedItems,
    isResumedState,
    preserveTurnPersistenceOnResume,
    continuingInterruptedTurn,
    serverConversationTracker,
    onAgentSpanReady,
    agentSpanParent,
  } = options;

  const { isResumingFromInterruption } = beginTurn(state, {
    isResumedState,
    preserveTurnPersistenceOnResume,
    continuingInterruptedTurn,
  });

  if (state._maxTurns !== null && state._currentTurn > state._maxTurns) {
    state._currentAgentSpan?.setError({
      message: 'Max turns exceeded',
      data: { max_turns: state._maxTurns },
    });

    throw new MaxTurnsExceededError(
      `Max turns (${state._maxTurns}) exceeded`,
      state,
    );
  }

  logger.debug(
    `Running agent ${state._currentAgent.name} (turn ${state._currentTurn})`,
  );
  state.setCurrentAgentSpan(
    ensureAgentSpan({
      agent: state._currentAgent,
      handoffs: [],
      tools: [],
      currentSpan: state._currentAgentSpan,
      parent: agentSpanParent,
    }),
  );
  onAgentSpanReady?.(state._currentTurn, state._currentAgent.name);

  const pendingInputSourceItems = [...state._pendingInput];
  // A handoff has a completed source response. A steered first request
  // can consume a turn without completing the original activation.
  const resetReplay =
    isResumedState ||
    (state._noActiveAgentRun && state._modelResponses.length > 0);
  const retainedUsers = retainedUsersForTurn(state, resetReplay);
  const cache = preparedInputIdentityByRunState.get(state);
  if (cache && resetReplay) {
    cache.guardrailPrefix = undefined;
  }
  // Live admission checks staged items and queued text after selecting the receiver.
  const checkInput = () =>
    runInputGuardrailsForTurn(
      options,
      isResumingFromInterruption,
      pendingInputSourceItems,
      retainedUsers,
    );
  if (!options.checkWithLiveInput) await checkInput();

  const pendingInputOccurrences = new WeakMap<object, number>();
  const pendingInputItems = pendingInputSourceItems.map((item) => {
    const occurrenceIndex =
      item && typeof item === 'object'
        ? (pendingInputOccurrences.get(item as object) ?? 0)
        : 0;
    if (item && typeof item === 'object') {
      pendingInputOccurrences.set(item as object, occurrenceIndex + 1);
    }
    return getPreparedPendingInputItem(state, item, occurrenceIndex);
  });
  // Select only after the receiving model accepts or defers the batch.
  // Compaction can trim earlier tool results and normalization can copy items.
  const selectInput = (pending: RunInputItem[]) => {
    const generatedItemsForTurn = generatedItems.concat(pending);
    const preparedOriginalInput = getPreparedOriginalInput(state, input);

    const selectedInput = serverConversationTracker
      ? serverConversationTracker.prepareInput(
          preparedOriginalInput,
          generatedItemsForTurn,
          getManagedConversationSupplementalItems(state),
          pending,
        )
      : prepareModelInputItems(
          preparedOriginalInput,
          generatedItemsForTurn,
          state._reasoningItemIdPolicy,
        );

    const replayedRetainedUsers =
      !!retainedUsers && selectedInput[0] === preparedOriginalInput[0];
    let turnInput = replayedRetainedUsers
      ? [...retainedUsers, ...selectedInput]
      : selectedInput;
    // RunState clones caller input. Restore only a matching prefix when
    // normal preparation still selected its original marker.
    const prefix = cache?.guardrailPrefix;
    if (
      prefix &&
      !serverConversationTracker &&
      selectedInput[0] === preparedOriginalInput[prefix.length - 1] &&
      agentItemRangeMatches(preparedOriginalInput, prefix, 0)
    ) {
      turnInput = [
        ...preparedOriginalInput.slice(0, prefix.length - 1),
        ...selectedInput,
      ];
    }

    // Normalization can remove output-only metadata. Use the same cached
    // model items for admission, preserving the original queue until receipt.
    const selectedPending = options.checkWithLiveInput
      ? extractOutputItemsFromRunItems(
          pending,
          state._reasoningItemIdPolicy,
        ).map((raw, index) => {
          const item = pending[index];
          return raw === item.rawItem
            ? item
            : new RunInputItem(raw, item.agent, item.inputId);
        })
      : pending;
    return { turnInput, replayedRetainedUsers, selectedPending };
  };
  return {
    checkInput,
    selectInput,
    pendingInputItems,
    pendingInputSourceItems,
  };
}

const IGNORED_HANDOFF_OUTPUT_MESSAGE =
  'Multiple handoffs detected, ignoring this one.';

const managedConversationSupplementalItemsCache = new WeakMap<
  ProcessedResponse<any>,
  AgentInputItem[]
>();

export function getManagedConversationSupplementalItems<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(state: RunState<TContext, TAgent>): AgentInputItem[] {
  const processedResponse = state._lastProcessedResponse;
  if (!processedResponse?.handoffs.length) {
    return [];
  }
  const { handoffs } = processedResponse;

  const selected = processedResponse.newItems.find(
    (item) => item instanceof RunHandoffCallItem,
  );
  if (selected && handoffs.length === 1) {
    return [];
  }
  const completions = state._completedToolInvocationEvidence.get(
    selected?.agent ?? state._currentAgent,
  );
  const primaryId = handoffs[0].toolCall.callId;
  const recoveredOutput = (callId: string) => {
    const pair = completions?.get(callId)?.items;
    if (
      pair?.[0] instanceof RunHandoffCallItem &&
      pair[1].type === 'tool_call_output_item' &&
      pair[1].rawItem.type === 'function_call_result' &&
      state._generatedItems.includes(pair[1])
    ) {
      return pair[1].rawItem;
    }
  };
  const primaryRecovery = recoveredOutput(primaryId);
  // A filter may have removed the successful transfer from local history.
  if (
    !primaryRecovery &&
    (handoffs.length === 1 ||
      !state._generatedItems.some(
        (item) =>
          item instanceof RunHandoffOutputItem &&
          item.rawItem.callId === primaryId,
      ))
  ) {
    return [];
  }
  const cached =
    managedConversationSupplementalItemsCache.get(processedResponse);
  if (cached) return cached;

  // The selected result travels with normal history. An exact replay has no new call
  // item, so send a fresh copy of its previously committed result for this response.
  const acknowledged = new Set<string>();
  if (selected || !primaryRecovery) acknowledged.add(primaryId);
  const items: AgentInputItem[] = [];
  for (const { toolCall } of handoffs) {
    if (acknowledged.has(toolCall.callId)) continue;
    acknowledged.add(toolCall.callId);
    const previous = recoveredOutput(toolCall.callId);
    items.push(
      previous
        ? { ...previous }
        : getToolCallOutputItem(toolCall, IGNORED_HANDOFF_OUTPUT_MESSAGE),
    );
  }
  managedConversationSupplementalItemsCache.set(processedResponse, items);
  return items;
}

// Only the final request input reflects both handoff and per-call filters.
export async function checkHandoffInput(
  state: RunState<any, any>,
  input: AgentInputItem[],
  tracker: GuardrailTracker,
  serverConversationTracker?: ServerConversationTracker,
  signal?: AbortSignal,
  onErrorObserved?: (error: unknown) => void,
): Promise<void> {
  // Staged input has a separate admission check that can still be running.
  await tracker.awaitCompletion();
  // The calling loop owns cancellation and rollback of an unstarted turn.
  if (signal?.aborted) return;
  if (serverConversationTracker) {
    throw new UserError(
      'Cannot check handoff input with server-managed history. Use local history or a Session without conversationId or previousResponseId.',
      state,
    );
  }
  state._checkingHandoffInput = true;
  try {
    // A mutating check must not change a sibling's view of the request.
    const checks = buildInputGuardrailDefinitions(
      state,
      [],
    ).map<InputGuardrailDefinition>((check) => ({
      ...check,
      run: (args) => check.run({ ...args, input: structuredClone(input) }),
    }));
    await runInputGuardrails(state, checks, { input, onErrorObserved });
  } finally {
    state._checkingHandoffInput = false;
  }
}

export function formatGuardrailText(
  text: string,
  format: RunConfig['inputGuardrailInputFormat'],
): string | AgentInputItem[] {
  return format === 'input_items' ? toAgentInputList(text) : text;
}

async function runInputGuardrailsForTurn<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(
  {
    state,
    inputGuardrailDefs: runnerGuardrails,
    inputGuardrailInputFormat,
    guardrailHandlers: handlers = {},
  }: PrepareTurnOptions<TContext, TAgent>,
  isResumingFromInterruption: boolean,
  pending: AgentInputItem[],
  retainedUsers?: AgentInputItem[],
): Promise<void> {
  const guardrailInput =
    pending.length > 0 ? structuredClone(pending) : undefined;
  if (
    guardrailInput === undefined &&
    (state._currentTurn !== 1 || isResumingFromInterruption)
  ) {
    return;
  }

  const guardrailDefs = buildInputGuardrailDefinitions(state, runnerGuardrails);
  const guardrails = splitInputGuardrails(guardrailDefs);
  if (guardrailInput === undefined) {
    state._initialInputGuardrailsCompleted = false;
  }
  const completeInitialInputGuardrails = () => {
    if (guardrailInput === undefined) {
      state._initialInputGuardrailsCompleted = true;
    }
  };
  const input =
    guardrailInput ??
    (retainedUsers && Array.isArray(state._originalInput)
      ? [...retainedUsers, ...state._originalInput]
      : undefined);
  const prefix =
    retainedUsers &&
    guardrailInput === undefined &&
    Array.isArray(input) &&
    guardrailDefs.length > 0
      ? structuredClone(input.slice(0, retainedUsers.length + 1))
      : undefined;
  const runGroup = (group: InputGuardrailDefinition[], parallel = false) => {
    const options = {
      input:
        input ??
        (typeof state._originalInput === 'string'
          ? formatGuardrailText(state._originalInput, inputGuardrailInputFormat)
          : undefined),
      onErrorObserved: parallel
        ? handlers.onParallelError
        : handlers.onBlockingError,
      onTripwireObserved: parallel ? handlers.onParallelTripwire : undefined,
    };
    if (!prefix || !Array.isArray(input))
      return runInputGuardrails(state, group, options);
    activeGuardrailPrefixes.set(input, prefix);
    return runInputGuardrails(state, group, options).finally(() => {
      activeGuardrailPrefixes.delete(input);
    });
  };
  if (guardrails.blocking.length > 0) {
    await runGroup(guardrails.blocking);
  }
  if (guardrails.parallel.length > 0) {
    checkCancellation(state._context);
    const parallelGuardrailPromise = runGroup(guardrails.parallel, true)
      .then((results) => {
        completeInitialInputGuardrails();
        return results;
      })
      .catch(() => []);
    handlers.onParallelPromise?.(parallelGuardrailPromise);
  } else {
    completeInitialInputGuardrails();
  }
}

function beginTurn<TContext, TAgent extends Agent<TContext, AgentOutputType>>(
  state: RunState<TContext, TAgent>,
  options: {
    isResumedState: boolean;
    preserveTurnPersistenceOnResume?: boolean;
    continuingInterruptedTurn: boolean;
  },
): { isResumingFromInterruption: boolean } {
  const isResumingFromInterruption =
    options.isResumedState && options.continuingInterruptedTurn;
  const resumingTurnInProgress =
    options.isResumedState && state._currentTurnInProgress === true;

  // Resolving approvals does not consume a turn, but the next model call does.
  // Only resume an already-counted turn when its model work is still in progress.
  if (!resumingTurnInProgress) {
    state._currentTurn++;
    // Live admissions and resumed approvals may have already saved a prefix.
    // Preserve it even if preparation fails before the next model request.
    if (
      !options.preserveTurnPersistenceOnResume &&
      (!options.isResumedState || state._currentTurnPersistedItemCount === 0)
    ) {
      state.resetTurnPersistence();
    } else if (
      state._currentTurnPersistedItemCount > state._generatedItems.length
    ) {
      // Reset if a stale count would skip items in subsequent turns.
      state.resetTurnPersistence();
    }
  }
  state._currentTurnInProgress = true;

  return { isResumingFromInterruption };
}
