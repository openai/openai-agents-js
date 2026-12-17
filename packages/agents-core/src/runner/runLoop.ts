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
import { getFunctionToolStateKeyForCall } from '../toolIdentity';
import type { SingleStepResult } from './steps';
import type { ProcessedResponse, ToolRunFunction } from './types';
import type { ResumedSessionWritePreparation } from './sessionPersistence';
import { getServerConversationOwner } from './conversation';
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

export function markAcceptedResponseProcessingStarted(
  state: RunState<any, any>,
): void {
  const currentStep = state._currentStep;
  if (
    currentStep?.type === 'next_step_interruption' &&
    currentStep.data?.responseAccepted === true
  ) {
    assertAcceptedResponseServerOwnership(state);
    currentStep.data.localProcessingStarted = true;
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
      'An accepted model response has unfinished local tool work and cannot be resumed safely; start a new run instead',
      state,
    );
  }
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
  state._replaceGeneratedItems(turnResult.generatedItems);
  if (state._currentStep && state._currentStep !== turnResult.nextStep) {
    interruptedAgentToolRunResults.delete(state._currentStep);
  }
  if (
    resetTurnPersistence &&
    turnResult.nextStep.type === 'next_step_run_again'
  ) {
    state.resetTurnPersistence();
  }
  state._currentStep =
    responseAccepted && turnResult.nextStep.type === 'next_step_final_output'
      ? { ...turnResult.nextStep, responseAccepted: true }
      : turnResult.nextStep;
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
  preparesSessionWrite?: boolean;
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
  // A later child's discovery can change an earlier route even when no
  // child needed a sandbox. Validate before any session callback.
  // Ordinary nested runs reuse the selection made during restoration.
  // Replaying stateful enablement callbacks can change that selection.
  const checkCalls = state._hasPreparedMemoryCalls();
  const enabledBeforeSession = options.preparesSessionWrite
    ? new Set<ToolRunFunction<any>>()
    : undefined;
  if (checkCalls)
    await state._checkPreparedCalls(undefined, enabledBeforeSession);
  state._context._syncCallerApprovals();
  state._assertPreparedMemoryOwners();
  // Validate recipient continuity before resumed-session callbacks can run.
  preflightToolInvocations(
    state._currentAgent,
    state,
    state._lastProcessedResponse!,
  );
  // A rejection also produces a tool result that must survive the next pause or failure.
  const hasLocalToolDecision = state._pendingToolDecisions().some((item) => {
    const rawItem = item.rawItem;
    if (rawItem.type === 'hosted_tool_call') {
      return false;
    }
    const toolName =
      rawItem.type === 'function_call'
        ? (item.functionToolStateKey ??
          getFunctionToolStateKeyForCall(rawItem, item.name))
        : item.name;
    const callId =
      'callId' in rawItem && typeof rawItem.callId === 'string'
        ? rawItem.callId
        : 'id' in rawItem && typeof rawItem.id === 'string'
          ? rawItem.id
          : undefined;
    return (
      toolName !== undefined &&
      callId !== undefined &&
      // Prepare the Session write for the actual interrupted owner.
      // The dispatch path separately filters grants held by its siblings.
      state._context._resolveToolInvocationApproval(
        item.agent,
        toolName,
        rawItem,
      ) !== undefined
    );
  });
  const pendingHandoffs = state._lastProcessedResponse?.handoffs ?? [];
  const preparation =
    hasLocalToolDecision || pendingHandoffs.length > 0
      ? await beforeResumedSideEffects?.()
      : undefined;
  // The session callback can itself yield and invalidate a prepared route.
  if (
    beforeResumedSideEffects &&
    (hasLocalToolDecision || pendingHandoffs.length > 0)
  ) {
    if (checkCalls)
      await state._checkPreparedCalls(undefined, enabledBeforeSession);
    if (state._pendingCallerContext) {
      state._context._syncCallerApprovals();
      preflightToolInvocations(
        state._currentAgent,
        state,
        state._lastProcessedResponse!,
      );
    }
    state._assertPreparedMemoryOwners();
  }
  if (checkCalls) await state._finishPreparedActions();
  let unfilteredHandoffInput: ResumedSessionWritePreparation['handoffInput'];
  // Only share application data once the preflight snapshot has passed.
  const detach =
    state._pendingCallerContext &&
    state._context._shareApplicationContext(
      state._pendingCallerContext.caller,
      state._pendingCallerContext.filtered,
    );
  let turnResult: SingleStepResult;
  try {
    turnResult = await resolveInterruptedTurn<TContext>(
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
  } finally {
    detach?.();
  }
  state._publishCallerApprovals();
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
    (hasLocalToolDecision &&
      turnResult.generatedItems.some(
        (item, index) =>
          index >= state._currentTurnPersistedItemCount &&
          item.type !== 'tool_approval_item',
      ));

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
      state._currentStep = outcome.nextStep;
      return { shouldReturn: true, shouldContinue: false };
    case 'rerun_turn':
      // Preserve interruption context for preparation of the next model turn.
      setContinuingInterruptedTurn(true);
      state._currentStep = undefined;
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
