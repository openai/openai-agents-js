import { rebaseSessionHandoff } from './sessionItems';
import { finishCommittedNativeActions } from './nativeToolBinding';
import { checkCancellation } from './cooperativeCancellation';
import { randomUUID } from '@openai/agents-core/_shims';
import {
  isOpenAIResponsesCompactionOwnershipAwareSession,
  type Session,
} from '../memory/session';
import { getLocalCompactionPairKey } from './toolResultCorrelation';
import type { Agent, AgentOutputType } from '../agent';
import { UserError } from '../errors';
import { resetCurrentSpan } from '../tracing/context';
import type { RunState } from '../runState';
import type { RunConfig, Runner, ToolErrorFormatter } from '../run';
import { hasLocalToolDecision } from '../toolInvocation';
import type { SingleStepResult } from './steps';
import type { ProcessedResponse } from './types';
import type { ResumedSessionWritePreparation } from './sessionPersistence';
import {
  getServerConversationOwner,
  type ServerConversationTracker,
} from './conversation';
import { deferredInputTools } from './pendingInput';
import {
  preflightToolInvocations,
  interruptedAgentToolRunResults,
  resolveInterruptedTurn,
  resolveTurnAfterModelResponse,
} from './turnResolution';

export function isAcceptedResponseCheckpoint(
  state: RunState<any, any>,
): boolean {
  const isCheckpoint =
    state._currentStep?.type === 'next_step_interruption' &&
    state._currentStep.data?.responseAccepted === true;
  if (isCheckpoint) {
    assertAcceptedResponseServerOwnership(state);
  }
  return isCheckpoint;
}

function assertAcceptedResponseServerOwnership(
  state: RunState<any, any>,
): void {
  if (
    getServerConversationOwner(state._conversationId, state._previousResponseId)
  ) {
    return;
  }
  throw new UserError(
    'Accepted model response state requires exactly one server-managed conversation owner',
    state,
  );
}

export function assertAcceptedResponseContinuationAuthority(
  state: RunState<any, any>,
  requestedConversationId?: string,
  requestedPreviousResponseId?: string,
): void {
  const currentStep = state._currentStep;
  const responseAccepted =
    (currentStep?.type === 'next_step_interruption' &&
      currentStep.data?.responseAccepted === true) ||
    (currentStep?.type === 'next_step_final_output' &&
      currentStep.responseAccepted === true);
  if (!responseAccepted) {
    return;
  }
  assertAcceptedResponseServerOwnership(state);
  if (
    (requestedConversationId !== undefined &&
      requestedConversationId !== state._conversationId) ||
    (requestedPreviousResponseId !== undefined &&
      requestedPreviousResponseId !== state._previousResponseId)
  ) {
    throw new UserError(
      'Accepted model response state cannot change its server-managed conversation owner',
      state,
    );
  }
}

export function primeServerConversation(
  state: RunState<any, any>,
  tracker: ServerConversationTracker,
): void {
  // Accepted response items can be appended after priming. Match their restored
  // copies against server output before the next request is prepared.
  const acceptedItems = isAcceptedResponseCheckpoint(state)
    ? state._lastProcessedResponse?.newItems
    : undefined;
  tracker.primeFromState({
    originalInput: state._originalInput,
    generatedItems: acceptedItems
      ? state._generatedItems.concat(acceptedItems)
      : state._generatedItems,
    modelResponses: state._modelResponses,
  });
  state.setConversationContext(
    tracker.conversationId,
    tracker.previousResponseId,
  );
}

export function markAcceptedResponseProcessingStarted(
  state: RunState<any, any>,
  deferredAllPendingInput = false,
): void {
  const currentStep = state._currentStep;
  if (
    currentStep?.type === 'next_step_interruption' &&
    currentStep.data?.responseAccepted === true
  ) {
    assertAcceptedResponseServerOwnership(state);
    currentStep.data.localProcessingStarted = true;
    if (
      deferredAllPendingInput &&
      state._currentAgent.toolUseBehavior === 'run_llm_again' &&
      (state._maxTurns === null || state._currentTurn < state._maxTurns)
    ) {
      deferredInputTools.set(currentStep, { active: 0 });
    }
  }
}

export function markAcceptedResponseFinalizationStarted(
  state: RunState<any, any>,
): void {
  const currentStep = state._currentStep;
  if (
    currentStep?.type !== 'next_step_final_output' ||
    currentStep.responseAccepted !== true
  ) {
    return;
  }
  assertAcceptedResponseServerOwnership(state);
  if (currentStep.localFinalizationStarted === true) {
    throw new UserError(
      'An accepted model response has unfinished local finalization and cannot be resumed safely; start a new run instead',
      state,
    );
  }
  currentStep.localFinalizationStarted = true;
}

function hasUncommittedLocalEffects(
  processedResponse: ProcessedResponse<any>,
  suppressedToolCalls: ReadonlySet<unknown>,
): boolean {
  return [
    ...processedResponse.functions.map((run) => run.toolCall),
    ...processedResponse.computerActions.map((run) => run.toolCall),
    ...processedResponse.shellActions.map((run) => run.toolCall),
    ...processedResponse.applyPatchActions.map((run) => run.toolCall),
    ...processedResponse.handoffs.map((run) => run.toolCall),
  ].some((toolCall) => !suppressedToolCalls.has(toolCall));
}

/**
 * Continues local processing for a response that was already accepted by the model provider.
 */
export async function resumeAcceptedModelResponse<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(options: {
  state: RunState<TContext, TAgent>;
  runner: Runner;
  toolErrorFormatter?: ToolErrorFormatter;
  agentToolParentRunConfig?: Partial<RunConfig>;
  signal?: AbortSignal;
  onStepItems?: (turnResult: SingleStepResult) => void;
  validateHandoffAgent?: (agent: Agent<any, any>) => void;
}): Promise<SingleStepResult> {
  const { state } = options;
  if (!state._lastTurnResponse || !state._lastProcessedResponse) {
    throw new UserError(
      'An accepted model response could not be processed; start a new run instead of retrying it',
      state,
    );
  }

  const suppressedToolCalls = preflightToolInvocations(
    state._currentAgent,
    state,
    state._lastProcessedResponse,
  );
  if (
    state._currentStep?.type === 'next_step_interruption' &&
    state._currentStep.data?.localProcessingStarted === true &&
    hasUncommittedLocalEffects(
      state._lastProcessedResponse,
      suppressedToolCalls,
    )
  ) {
    throw new UserError(
      'An accepted model response has unfinished local tool work and cannot be resumed safely. A tool may have already run. Check which actions took effect before starting a new run.',
      state,
    );
  }
  // JSON restores the routed call and its history item as separate objects.
  // Suppress the history copy too when the end hook already committed the pair.
  const completed = state._completedToolInvocations.get(state._currentAgent);
  if (completed && suppressedToolCalls.size) {
    for (const item of state._lastProcessedResponse.newItems) {
      if (
        item.type === 'tool_call_item' &&
        item.agent === state._currentAgent &&
        item.rawItem.type === 'function_call' &&
        completed.has(item.rawItem.callId)
      ) {
        suppressedToolCalls.add(item.rawItem);
      }
    }
  }
  checkCancellation(state._context);
  markAcceptedResponseProcessingStarted(state);
  const turnResult = await resolveTurnAfterModelResponse(
    state._currentAgent,
    state._originalInput,
    state._generatedItems,
    state._lastTurnResponse,
    state._lastProcessedResponse,
    options.runner,
    state,
    options.toolErrorFormatter,
    options.agentToolParentRunConfig,
    undefined,
    options.signal,
    suppressedToolCalls,
    undefined,
    options.validateHandoffAgent,
  );
  applyTurnResult({
    state,
    turnResult,
    agent: state._currentAgent,
    toolsUsed: state._lastProcessedResponse.toolsUsed,
    resetTurnPersistence: false,
    onStepItems: options.onStepItems,
  });
  return turnResult;
}

export type InterruptedTurnOutcome = {
  resumeFailure?: SingleStepResult['resumeFailure'];
  nextStep: SingleStepResult['nextStep'];
  action: 'return_interruption' | 'rerun_turn' | 'advance_step';
  resumedSideEffects: boolean;
};

export type InterruptedTurnControl = {
  shouldReturn: boolean;
  shouldContinue: boolean;
};

type ApplyTurnResultOptions<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
> = {
  state: RunState<TContext, TAgent>;
  turnResult: SingleStepResult;
  agent: Agent<TContext, AgentOutputType>;
  session?: Session;
  toolsUsed: string[];
  resetTurnPersistence: boolean;
  tracksLiveInput?: boolean;
  onStepItems?: (turnResult: SingleStepResult) => void;
};

export function applyTurnResult<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(options: ApplyTurnResultOptions<TContext, TAgent>): void {
  const {
    state,
    turnResult,
    agent,
    toolsUsed,
    resetTurnPersistence,
    onStepItems,
  } = options;
  const responseAccepted = isAcceptedResponseCheckpoint(state);
  onStepItems?.(turnResult);
  state._commitToolInvocations(turnResult.toolInvocationCommitItems);
  state._toolUseTracker.addToolUse(agent, toolsUsed);
  state._originalInput = turnResult.originalInput;
  if (
    options.session &&
    turnResult.nextStep.type === 'next_step_handoff' &&
    state._currentTurnPersistedItemCount > 0
  ) {
    if (options.tracksLiveInput)
      rebaseSessionHandoff(state, turnResult.preStepItems);
    else if (turnResult.preStepItems.length < state._generatedItems.length) {
      // A filter can remove already saved input. Count only retained entries
      // in the saved prefix, leaving new output for the next session write.
      const retained = turnResult.preStepItems;
      let next = 0;
      let removed = 0;
      for (const [index, item] of state._generatedItems.entries()) {
        if (retained[next] === item) {
          next++;
        } else if (index < state._currentTurnPersistedItemCount) {
          removed++;
        }
      }
      // Only a deletion-only filter preserves this correspondence.
      if (next === retained.length) state.rewindTurnPersistence(removed);
    }
  }
  state._replaceGeneratedItems(turnResult.generatedItems);
  if (state._currentStep && state._currentStep !== turnResult.nextStep) {
    interruptedAgentToolRunResults.delete(state._currentStep);
  }
  if (
    resetTurnPersistence &&
    turnResult.nextStep.type === 'next_step_run_again' &&
    !turnResult.nextStep.checkpointReason
  ) {
    state.resetTurnPersistence();
  }
  state._currentStep =
    responseAccepted && turnResult.nextStep.type === 'next_step_final_output'
      ? { ...turnResult.nextStep, responseAccepted: true }
      : turnResult.nextStep;
  if (
    turnResult.nextStep.type === 'next_step_interruption' ||
    turnResult.nextStep.type === 'next_step_final_output'
  ) {
    state._sessionApprovalContinuation = false;
  }
  state._finalOutputSource =
    turnResult.nextStep.type === 'next_step_final_output'
      ? (turnResult.finalOutputSource ?? 'turn_resolution')
      : undefined;
  // A guardrail can defer the first session write until after approval. Assign
  // the ID when the new call pauses, before either run loop decides to persist.
  if (
    turnResult.nextStep.type === 'next_step_interruption' &&
    isOpenAIResponsesCompactionOwnershipAwareSession(options.session) &&
    options.session.prepareCompactionApprovalForPersistence
  ) {
    const pending = new Set<string>();
    for (const interruption of state.getInterruptions()) {
      if (interruption.agent !== agent) continue;
      const key = getLocalCompactionPairKey(interruption.rawItem);
      if (key) pending.add(key);
    }
    for (const item of turnResult.newStepItems) {
      if (item.type !== 'tool_call_item' || item.agent !== agent) continue;
      const key = getLocalCompactionPairKey(item.rawItem);
      if (key && pending.has(key)) item._compactionApprovalId ??= randomUUID();
    }
  }
}

export async function resumeInterruptedTurn<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(options: {
  state: RunState<TContext, TAgent>;
  runner: Runner;
  toolErrorFormatter?: ToolErrorFormatter;
  agentToolParentRunConfig?: Partial<RunConfig>;
  signal?: AbortSignal;
  onStepItems?: (turnResult: SingleStepResult) => void;
  validateHandoffAgent?: (agent: Agent<any, any>) => void;
  beforeResumedSideEffects?: () => Promise<
    ResumedSessionWritePreparation | undefined
  >;
  onHandoff?: (agent: TAgent) => void;
}): Promise<InterruptedTurnOutcome> {
  const {
    state,
    runner,
    toolErrorFormatter,
    agentToolParentRunConfig,
    signal,
    onStepItems,
    validateHandoffAgent,
    beforeResumedSideEffects,
    onHandoff,
  } = options;
  // Validate recipient continuity before resumed-session callbacks can run.
  preflightToolInvocations(
    state._currentAgent,
    state,
    state._lastProcessedResponse!,
    true,
  );
  // A rejection also produces a tool result that must survive the next pause or failure.
  const localToolDecided = hasLocalToolDecision(
    state._context,
    state.getInterruptions(),
  );
  const pendingHandoffs = state._lastProcessedResponse?.handoffs ?? [];
  // The local Session owns the continuation even when this decision belongs
  // to a child. Only resumedSideEffects below controls an immediate append.
  const preparation = await beforeResumedSideEffects?.();
  let unfilteredHandoffInput: ResumedSessionWritePreparation['handoffInput'];
  const turnResult = await resolveInterruptedTurn<TContext>(
    state._currentAgent,
    state._originalInput,
    state._generatedItems,
    state._lastTurnResponse!,
    state._lastProcessedResponse as ProcessedResponse<unknown>,
    runner,
    state,
    toolErrorFormatter,
    agentToolParentRunConfig,
    signal,
    validateHandoffAgent,
    preparation
      ? (input) => {
          unfilteredHandoffInput = state._captureHandoffInput(
            input.inputHistory,
            [...input.preHandoffItems, ...input.newItems],
          );
        }
      : undefined,
  );
  const resumedSideEffects =
    turnResult.nextStep.type === 'next_step_handoff' ||
    // A handled invocation can have external effects even when every sibling approval was rejected.
    turnResult.newStepItems.some((item) => {
      if (
        item.type !== 'tool_call_output_item' ||
        item.executionStatus !== 'executed'
      ) {
        return false;
      }
      const { rawItem } = item;
      return (
        rawItem.type === 'function_call_result' &&
        pendingHandoffs.some(
          ({ toolCall }) => toolCall.callId === rawItem.callId,
        )
      );
    }) ||
    (localToolDecided &&
      turnResult.generatedItems.length > state._currentTurnPersistedItemCount);

  if (preparation && unfilteredHandoffInput) {
    preparation.handoffInput = state._captureHandoffInput(
      turnResult.originalInput,
      turnResult.generatedItems,
    );
    const canonicalInput = state._deserializeHandoffInput(
      unfilteredHandoffInput,
    );
    // Streaming observes the accepted filtered step, while persistence keeps the source pairs.
    onStepItems?.(turnResult);
    turnResult.originalInput = canonicalInput.originalInput;
    turnResult.preStepItems = [];
    turnResult.newStepItems = canonicalInput.generatedItems;
    turnResult.toolInvocationCommitItems = canonicalInput.generatedItems;
  }

  applyTurnResult({
    state,
    turnResult,
    agent: state._currentAgent,
    toolsUsed: state._lastProcessedResponse?.toolsUsed ?? [],
    resetTurnPersistence: false,
    onStepItems: unfilteredHandoffInput ? undefined : onStepItems,
  });
  // Input admission can commit separately before the next model request.
  // Its persistence offset says nothing about the resolved approval.
  state._sessionApprovalContinuation =
    preparation !== undefined &&
    (turnResult.nextStep.type === 'next_step_run_again' ||
      turnResult.nextStep.type === 'next_step_handoff');
  finishCommittedNativeActions(state);

  if (turnResult.nextStep.type === 'next_step_run_again') {
    // Approval resolution completes the previous model turn. Persist that fact
    // before session writes so a retry also counts the next model request.
    state._currentTurnInProgress = false;
  }

  if (turnResult.nextStep.type === 'next_step_handoff') {
    // The transfer and tool effects have completed. Persist their continuation before
    // the caller attempts the fallible resumed Session append.
    state.setCurrentAgent(turnResult.nextStep.newAgent as TAgent);
    state._currentStep = { type: 'next_step_run_again' };
    state._noActiveAgentRun = true;
    state._currentTurnInProgress = false;
    if (state._currentAgentSpan) {
      state._currentAgentSpan.end();
      resetCurrentSpan();
      state.setCurrentAgentSpan(undefined);
    }
    if (
      !getServerConversationOwner(
        state._conversationId,
        state._previousResponseId,
      )
    ) {
      // Local history owns the completed source-agent results. Retaining its execution
      // plan would try to rehydrate source tools against the target agent on restore.
      // Server-managed continuation still needs the plan for ignored handoff outputs.
      state._lastProcessedResponse = undefined;
    }
    onHandoff?.(state._currentAgent);
  }

  // Map next-step outcomes to interruption flow control for the outer run loop.
  // return_interruption: still waiting on approvals. rerun_turn: prepare the next model turn.
  // advance_step: proceed without rerunning the same turn.
  if (turnResult.nextStep.type === 'next_step_interruption') {
    return {
      nextStep: turnResult.nextStep,
      action: 'return_interruption',
      resumeFailure: turnResult.resumeFailure,
      resumedSideEffects,
    };
  }
  if (turnResult.nextStep.type === 'next_step_run_again') {
    return {
      nextStep: turnResult.nextStep,
      action: 'rerun_turn',
      resumedSideEffects,
    };
  }
  return {
    nextStep: turnResult.nextStep,
    action: 'advance_step',
    resumedSideEffects,
  };
}

export function handleInterruptedOutcome<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(options: {
  state: RunState<TContext, TAgent>;
  outcome: InterruptedTurnOutcome;
  setContinuingInterruptedTurn: (value: boolean) => void;
}): InterruptedTurnControl {
  const { state, outcome, setContinuingInterruptedTurn } = options;

  switch (outcome.action) {
    case 'return_interruption':
      if (outcome.resumeFailure) throw outcome.resumeFailure.error;
      state._currentStep = outcome.nextStep;
      return { shouldReturn: true, shouldContinue: false };
    case 'rerun_turn':
      // Preserve interruption context for preparation of the next model turn.
      setContinuingInterruptedTurn(true);
      state._currentStep = state._sessionApprovalContinuation
        ? outcome.nextStep
        : undefined;
      return { shouldReturn: false, shouldContinue: true };
    case 'advance_step':
      setContinuingInterruptedTurn(false);
      if (outcome.nextStep.type === 'next_step_handoff') {
        // The transfer, lifecycle notification and durable continuation are already published.
        return { shouldReturn: false, shouldContinue: true };
      }
      state._currentStep = outcome.nextStep;
      return { shouldReturn: false, shouldContinue: false };
    default: {
      const _exhaustive: never = outcome.action;
      throw new Error(`Unhandled interruption outcome: ${_exhaustive}`);
    }
  }
}
