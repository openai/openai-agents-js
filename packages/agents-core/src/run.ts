import { traceSkills } from './skills/catalog';
import {
  sessionApi,
  nestedRunners,
  validateProviderScope,
  bindWorkerSession,
  validateWorkerScope,
  prepareInterruptedWorker,
  bindWorkerModel,
  boundWorkerModel,
  validatePersistentEffort,
  recordDecision,
  checkCheckpointInput,
  prepareDispatch,
  validateModelDecision,
  ChildCheckpointError,
  requestsDeadline,
} from './runner/providerRecords';
import {
  bindCooperativeRun,
  checkCancellation,
  cooperativeSignal,
} from './runner/cooperativeCancellation';
import { startAgentToolComputers } from './tool';
import { getAgentToolStreamBuffer } from './runner/agentToolStream';
import { Agent, AgentOutputType } from './agent';
import { RunAgentUpdatedStreamEvent } from './events';
import {
  AgentsError,
  MaxTurnsExceededError,
  SystemError,
  ModelBehaviorError,
  ModelTimeoutError,
  UserError,
} from './errors';
import {
  defineInputGuardrail,
  defineOutputGuardrail,
  InputGuardrail,
  OutputGuardrail,
} from './guardrail';
import type {
  InputGuardrailDefinition,
  OutputGuardrailDefinition,
  OutputGuardrailMetadata,
} from './guardrail';
import { Handoff, HandoffInputFilter } from './handoff';
import { RunHooks } from './lifecycle';
import logger, { logModelAndToolActionDebug } from './logger';
import {
  Model,
  ModelProvider,
  ModelResponse,
  ModelSettings,
  type ModelRequest,
} from './model';
import { getDefaultModelProvider } from './providers';
import { RunContext } from './runContext';
import {
  protectInput,
  activeInput,
  claimInputQueue,
  type LiveBatch,
} from './runInputQueue/admission';
import type { InputQueue } from './runInputQueue/inMemory';
import type { RemoteConsumer } from './runInputQueue/remoteConsumer';
import { RunResult, StreamedRunResult } from './result';
import {
  assertDistinctAgentToolSnapshots,
  assertPendingSessionCompactionTerminalAuthority,
  assertResumableCallbackOutputs,
  RunState,
} from './runState';
import { RunItem } from './items';
import {
  getCurrentTrace,
  getCurrentTraceContext,
  resetCurrentSpan,
  setCurrentSpan,
  withNewSpanContext,
  withTrace,
  withTraceContext,
} from './tracing/context';
import type { TracingConfig } from './tracing';
import { includeTaskAndTurnSpans, mergeTracingConfig } from './tracing/config';
import { Usage } from './usage';
import { convertAgentOutputTypeToSerializable } from './utils/tools';
import { snapshotRawUsage } from './utils/rawUsage';
import { DEFAULT_MAX_TURNS } from './runner/constants';
import { StreamEvent, StreamEventResponseCompleted } from './types/protocol';
import type { Session, SessionInputCallback } from './memory/session';
import type { SandboxRunConfig } from './sandbox/client';
import { snapshotsForAgentTool } from './agentToolRunConfig';
import { parentSnapshots } from './sandbox/internal/snapshotPersistence';
import { SandboxRuntimeManager } from './sandbox/runtime';
import { assertSandboxSaveSucceeded } from './sandbox/runtime/sessionState';
import type { SandboxRuntimeModel } from './sandbox/runtime/agentPreparation';
import type { AgentInputItem } from './types';
import {
  ServerConversationTracker,
  applyCallModelInputFilter,
  getServerConversationOwner,
} from './runner/conversation';
import {
  createGuardrailTracker,
  type GuardrailTracker,
  finalizeOutputGuardrails,
} from './runner/guardrails';
import {
  adjustModelSettingsForLegacyModel,
  mergeModelSettings,
  maybeResetToolChoice,
  selectModel,
} from './runner/modelSettings';
import {
  getResponseWithRetry,
  getStreamedResponseWithRetry,
  validateModelTimeoutMs,
} from './runner/modelRetry';
import { processModelResponseAsync } from './runner/modelOutputs';
import {
  addStepToRunResult,
  streamRawModelEventToRunResult,
  streamStepItemsToRunResult,
  isAbortError,
} from './runner/streaming';
import {
  acquireResumedSessionWriteOperation,
  canResumeStreamInput,
  createSessionPersistenceTracker,
  getSessionCompactionState,
  getMixedTurnSessionWrite,
  hasPendingStreamInput,
  shouldPersistStoppedToolTurn,
  bindRunSessionState,
  bindCheckpointSession,
  prepareSessionCompactionExchange,
  type SessionCompactionState,
  captureSessionHistoryTransactionInputItems,
  markSessionHistoryTransactionInputPersisted,
  prepareSessionHistoryTransactionsForRun,
  prepareResumedSessionWrite,
  reconcilePendingSessionWriteBeforeRun,
  releaseProvisionalSessionHistoryTransactionBinding,
  releaseUnusedSessionHistoryTransactionBinding,
  prepareInputItemsWithSession,
  prepareSessionReasoningForResume,
  saveStreamInputToSession,
  saveStreamResultToSession,
  saveToSession,
  type SessionPersistenceOptions,
  type SessionPersistenceTracker,
  type ResumedSessionWritePreparation,
} from './runner/sessionPersistence';
import {
  filterSuppressedToolCallItems,
  preflightModelResponseToolInvocations,
  preflightToolInvocations,
  resolveTurnAfterModelResponse,
} from './runner/turnResolution';
import {
  assertResumedSessionOutputGuardrailSafety,
  captureCurrentResponseToolOutputGuardrailResultStart,
  normalizeSerializedOutputGuardrailBlockedMessage,
  hasBlockedOutputExecutionEffect,
  hasPendingApprovedToolInputCompaction,
  hasPersistedToolOutput,
  hasTerminalToolOutputSource,
  sanitizeBlockedTerminalToolOutput,
  redactCancelledResponseToolOutputs,
  shouldDeferInterruptedSessionItems,
} from './runner/blockedOutputPersistence';
import {
  createOutputGuardrailBlockedMessageResolver,
  OUTPUT_GUARDRAIL_BLOCKED_TOOL_OUTPUT,
} from './runner/outputGuardrailBlockedMessage';
import type { OutputGuardrailBlockedMessage } from './runner/outputGuardrailBlockedMessage';
import {
  bindGuardrailReplay,
  prepareTurn,
  checkHandoffInput,
} from './runner/turnPreparation';
import type { NextStep } from './runner/steps';
import {
  commitPendingInput,
  hasUnpersistedRunInput,
  mapPendingInputAfterContextProcessing,
  selectPendingInputForAdmission,
} from './runner/pendingInput';
import {
  prepareAgentArtifacts,
  trackDeferredToolRecovery,
} from './runner/modelPreparation';
import {
  applyTurnResult,
  assertAcceptedResponseContinuationAuthority,
  handleInterruptedOutcome,
  isAcceptedResponseCheckpoint,
  markAcceptedResponseProcessingStarted,
  primeServerConversation,
  markAcceptedResponseFinalizationStarted,
  resumeAcceptedModelResponse,
  resumeInterruptedTurn,
} from './runner/runLoop';
import {
  applyTraceOverrides,
  ensureActiveAgentSpanForInterruptedResume,
  ensureTurnSpan,
  finishRunnerSpan,
  getRunnerSpanErrorDetails,
  getTracing,
  setRunnerSpanError,
  startRunnerInvocationSpans,
  startTurnSpan,
  recordRunnerSpanUsage,
  notifyAgentRunStart,
  trackModelCall,
  type RunnerSpanLifecycle,
} from './runner/tracing';
import {
  getRunnerParentUsageRecorder,
  setRunStateUsageRecorder,
} from './runner/usageTracking';
import {
  getRunnerInvocationSpanParent,
  getRunStateTurnSpanParent,
  setRunStateTurnSpanParent,
} from './runner/invocationContext';
import type { Span, TaskSpanData } from './tracing/spans';
import { NoopTrace, type Trace } from './tracing/traces';
import { NOOP_TRACE_OR_SPAN_ID } from './tracing/utils';
import {
  assertValidCompactionItems,
  CompactionItemValidationError,
  type ReasoningItemIdPolicy,
} from './runner/items';
import type {
  AgentArtifacts,
  CallModelInputFilter,
  PreparedModelCall,
} from './runner/types';
import {
  attachRunStateToError,
  invalidateAcceptedResponseReplayEvidence,
  prepareRunErrorFinalOutput,
} from './runner/errorHandlers';
import type {
  PreparedRunErrorFinalOutput,
  RunErrorHandlers,
} from './runner/errorHandlers';
import {
  checkNonStreamingCancellation,
  primaryRunError,
  SandboxRunCleanupError,
  finalizeSandboxRuntime,
  createSnapshotPublication,
  isSandboxRuntimeAgent,
  prepareSandboxInterruptedTurnResume,
  type SandboxMemoryPersistenceContext,
} from './runner/sandbox';
import {
  buildAbortReconciliationInput,
  createStreamAbortReconciliationState,
  getAbortReconciliationPreviousResponseId,
  markAbortReconciliationComplete,
  recordStreamEventForAbortReconciliation,
  shouldReconcileStreamAbort,
} from './runner/streamReconciliation';
import {
  getImplicitModelSettingsForResolvedModel,
  validateToolExecutionConfig,
  validateToolNameCollisionPolicy,
  type ToolExecutionConfig,
  type ToolNameCollisionPolicy,
} from './runner/runConfig';
export type {
  ToolExecutionConfig,
  ToolNameCollisionPolicy,
} from './runner/runConfig';

type ResumedSessionWrite = ResumedSessionWritePreparation | 'publish_approvals';

function hasRetainableBlockedOutputEffect(state: RunState<any, any>): boolean {
  return hasBlockedOutputExecutionEffect(
    state._generatedItems,
    state._currentTurnPersistedItemCount,
  );
}

function commitDeferredRunErrorItemAfterPartialPersistence(
  state: RunState<any, any>,
  preparedErrorOutput?: PreparedRunErrorFinalOutput,
): boolean {
  if (
    preparedErrorOutput?.deferredItem &&
    state._currentTurnPersistedItemCount > state._generatedItems.length
  ) {
    state._generatedItems.push(preparedErrorOutput.deferredItem);
    return true;
  }
  return false;
}

export type {
  CallModelInputFilter,
  CallModelInputFilterArgs,
  ModelInputData,
} from './runner/types';
export type {
  RunErrorData,
  RunErrorHandler,
  RunErrorHandlerInput,
  RunErrorHandlerResult,
  RunErrorHandlers,
  RunErrorKind,
} from './runner/errorHandlers';
export { getTracing } from './runner/tracing';
export { selectModel } from './runner/modelSettings';
export { getTurnInput } from './runner/items';
export type { ReasoningItemIdPolicy } from './runner/items';

// Maintenance: keep helper utilities (e.g., GuardrailTracker) in runner/* modules so run.ts stays orchestration-only.

// --------------------------------------------------------------
//  Configuration
// --------------------------------------------------------------

export type ToolErrorKind = 'approval_rejected' | 'tool_not_found';

export type ToolErrorFormatterArgs<
  TContext = unknown,
  TKind extends ToolErrorKind = ToolErrorKind,
> = {
  /**
   * The category of tool error being formatted.
   */
  kind: TKind;
  /**
   * The tool runtime that produced the error.
   */
  toolType: 'function' | 'computer' | 'shell' | 'apply_patch';
  /**
   * The name of the tool that produced the error.
   */
  toolName: string;
  /**
   * The unique tool call identifier.
   */
  callId: string;
  /**
   * The SDK's default message for this error kind.
   */
  defaultMessage: string;
  /**
   * The active run context for the current execution.
   */
  runContext: RunContext<TContext>;
};

export type ToolErrorFormatter<TContext = unknown> = (
  args: ToolErrorFormatterArgs<TContext>,
) => Promise<string | undefined> | string | undefined;

export type {
  OutputGuardrailBlockedMessageArgs,
  OutputGuardrailBlockedMessageFormatter,
} from './runner/outputGuardrailBlockedMessage';

/**
 * Behavior for missing function tools and deferred function tools that are not loaded.
 */
export type ToolNotFoundBehavior = 'raise_error' | 'return_error_to_model';

/**
 * Configures settings for the entire agent run.
 */
export type RunConfig = {
  /**
   * The default model for agents that omit `model`. Each agent's own model name or `Model`
   * instance takes precedence, including after a handoff. The configured `modelProvider`
   * (or the default provider) resolves model names. The runner uses instances directly.
   */
  model?: string | Model;

  /**
   * The model provider to use when looking up string model names. Defaults to OpenAI.
   */
  modelProvider?: ModelProvider;

  /**
   * Default model settings for agents. An agent's own model settings take precedence
   * field by field.
   */
  modelSettings?: ModelSettings;

  /**
   * A global input filter to apply to all handoffs. If `Handoff.inputFilter` is set, then that
   * will take precedence. The input filter allows you to edit the inputs that are sent to the new
   * agent. A selected filtered handoff cannot use `conversationId` or `previousResponseId`.
   * See the documentation in `Handoff.inputFilter` for more details.
   */
  handoffInputFilter?: HandoffInputFilter;

  /**
   * Wait for each handoff destination's own input guardrails before its first model
   * request, even for parallel checks. Defaults to false. Checks receive the filtered
   * SDK input items. Use local history without conversationId or previousResponseId.
   * Source tools, transfer callbacks and destination setup may already have run.
   * Staged input still gets its own checks. Enable this again on every resume and
   * configure nested Agent.asTool runs separately. The built-in OpenAI models
   * reject overrides of checked input. Responses also rejects history
   * references and encrypted compaction items on guarded handoffs.
   * Wait for the destination checks to settle before saving or resuming state.
   * Save with state.toString() or JSON.stringify(state).
   */
  runHandoffInputGuardrails?: boolean;

  /**
   * A list of input guardrails to run on the initial run input.
   */
  inputGuardrails?: InputGuardrail[];

  /**
   * How agent and runner input guardrails receive initial strings and each
   * text follow-up from RunInputQueue. Both run modes preserve strings by
   * default. Use 'input_items' to pass a single user message in an array.
   * Prepared arrays, including session history, stay unchanged. This option
   * does not affect model or result input, RunState.addInput items, or
   * handoff history checks.
   */
  inputGuardrailInputFormat?: 'preserve' | 'input_items';

  /**
   * A list of output guardrails to run on the final output of the run.
   */
  outputGuardrails?: OutputGuardrail<AgentOutputType<unknown>>[];

  /**
   * Whether tracing is disabled for the agent run. If disabled, we will not trace the agent run.
   */
  tracingDisabled: boolean;

  /**
   * Whether we include potentially sensitive data (for example: inputs/outputs of tool calls or
   * LLM generations) in traces. If false, we'll still create spans for these events, but the
   * sensitive data will not be included.
   */
  traceIncludeSensitiveData: boolean;

  /**
   * The name of the run, used for tracing. Should be a logical name for the run, like
   * "Code generation workflow" or "Customer support agent".
   */
  workflowName?: string;

  /**
   * A custom trace ID to use for tracing. If not provided, we will generate a new trace ID.
   */
  traceId?: string;

  /**
   * A grouping identifier to use for tracing, to link multiple traces from the same conversation
   * or process. For example, you might use a chat thread ID.
   */
  groupId?: string;

  /**
   * An optional dictionary of additional metadata to include with the trace.
   */
  traceMetadata?: Record<string, string>;

  /**
   * Tracing configuration for this run. Use this to override the API key used when exporting traces.
   */
  tracing?: TracingConfig;

  /**
   * Sandbox runtime configuration used when execution reaches a sandbox agent.
   */
  sandbox?: SandboxRunConfig;

  /**
   * SDK-side execution settings for local tool calls.
   */
  toolExecution?: ToolExecutionConfig;

  /**
   * Controls missing function tools and deferred function tools that are not loaded.
   *
   * - `raise_error` preserves the default behavior and raises a `ModelBehaviorError`.
   * - `return_error_to_model` returns a model-visible tool error and lets the run continue.
   *   Unloaded deferred tools must be loaded through tool_search before they can execute.
   *   Hosted search with the default query schema uses the built-in client loader on
   *   the recovery turn when no deferred hosted MCP tools are configured, to return
   *   definitions already known to the server. Recovery is model-driven;
   *   instruct the model to retry errors rather than treat them as
   *   successful function results. Recovery intent is local to the source Agent and
   *   live RunState; a restored state needs a fresh unloaded call before switching
   *   to client search.
   */
  toolNotFoundBehavior?: ToolNotFoundBehavior;

  /**
   * Controls collisions between enabled function tool and handoff names.
   *
   * - `warn` logs an actionable warning and exposes only the current dispatch winner.
   * - `error` raises `UserError` before the model is called.
   *
   * Defaults to `warn`. Existing strict validation for namespaced and deferred tools is unchanged.
   */
  toolNameCollisionPolicy?: ToolNameCollisionPolicy;

  /**
   * Customizes how session history is combined with the current turn's input.
   * When omitted, history items are appended before the new input.
   */
  sessionInputCallback?: SessionInputCallback;

  /**
   * Invoked immediately before calling the model, allowing callers to edit the
   * system instructions or input items that will be sent to the model.
   */
  callModelInputFilter?: CallModelInputFilter;

  /**
   * Formats tool error messages that are returned to the model.
   * Returning `undefined` falls back to the SDK default message.
   */
  toolErrorFormatter?: ToolErrorFormatter;

  /**
   * Customizes the data-free placeholder retained when an output guardrail rejects terminal tool
   * output. A formatter receives safe run metadata and may return a string or a Promise. Invalid
   * values and formatter failures fall back to the SDK default.
   */
  outputGuardrailBlockedMessage?: OutputGuardrailBlockedMessage<any>;

  /**
   * Controls how run items are converted into model input for subsequent turns.
   */
  reasoningItemIdPolicy?: ReasoningItemIdPolicy;
};

/**
 * Common run options shared between streaming and non-streaming execution pathways.
 */
type SharedRunOptions<
  TContext = undefined,
  TAgent extends Agent<any, any> = Agent<any, any>,
> = {
  /** Collect non-interrupting text follow-ups for this invocation only. */
  inputQueue?: InputQueue;
  context?: TContext | RunContext<TContext>;
  maxTurns?: number | null;
  signal?: AbortSignal;
  previousResponseId?: string;
  conversationId?: string;
  /** Overrides RunConfig.runHandoffInputGuardrails for this invocation. */
  runHandoffInputGuardrails?: boolean;
  session?: Session;
  sessionInputCallback?: SessionInputCallback;
  callModelInputFilter?: CallModelInputFilter;
  toolErrorFormatter?: ToolErrorFormatter;
  outputGuardrailBlockedMessage?: OutputGuardrailBlockedMessage<TContext>;
  reasoningItemIdPolicy?: ReasoningItemIdPolicy;
  tracing?: TracingConfig;
  sandbox?: SandboxRunConfig;
  toolExecution?: ToolExecutionConfig;
  toolNotFoundBehavior?: ToolNotFoundBehavior;
  toolNameCollisionPolicy?: ToolNameCollisionPolicy;
  /**
   * Error handlers keyed by error kind.
   */
  errorHandlers?: RunErrorHandlers<TContext, TAgent>;
};

/**
 * Options for runs that stream incremental events as the model responds.
 */
export type StreamRunOptions<
  TContext = undefined,
  TAgent extends Agent<any, any> = Agent<any, any>,
> = SharedRunOptions<TContext, TAgent> & {
  /**
   * Whether to stream the run. If true, the run will emit events as the model responds.
   */
  stream: true;
};

/**
 * Options for runs that collect the full model response before returning.
 */
export type NonStreamRunOptions<
  TContext = undefined,
  TAgent extends Agent<any, any> = Agent<any, any>,
> = SharedRunOptions<TContext, TAgent> & {
  /**
   * Run to completion without streaming incremental events; leave undefined or set to `false`.
   */
  stream?: false;
  /**
   * Check cancellation between Runner operations and wait for timed function
   * tools to settle. Uncooperative tools can delay completion indefinitely.
   * Opt in again when resuming. Started writes and cleanup may finish.
   */
  cooperativeCancellation?: boolean;
};

/**
 * Options polymorphic over streaming or non-streaming execution modes.
 */
export type IndividualRunOptions<
  TContext = undefined,
  TAgent extends Agent<any, any> = Agent<any, any>,
> = StreamRunOptions<TContext, TAgent> | NonStreamRunOptions<TContext, TAgent>;

type RunnerConfig = RunConfig & {
  modelProvider: ModelProvider;
};

class LazyDefaultModelProvider implements ModelProvider {
  #modelProvider: ModelProvider | undefined;

  getModel(modelName?: string): Promise<Model> | Model {
    const modelProvider = this.#modelProvider ?? getDefaultModelProvider();
    this.#modelProvider = modelProvider;
    return modelProvider.getModel(modelName);
  }
}

function isNoopTrace(trace: Trace | null | undefined): boolean {
  return trace instanceof NoopTrace || trace?.traceId === NOOP_TRACE_OR_SPAN_ID;
}

type Followup = {
  step: RunState<any, any>['_currentStep'];
  selection: ReturnType<typeof selectModel>;
  provider: ModelProvider;
  resolved: {
    model: Model;
    explicitlyModelSet: boolean;
    resolvedModelName?: string;
  };
};

type TurnPreparationSnapshot = {
  currentTurn: number;
  currentTurnInProgress: boolean;
};

function rollbackUnstartedTurn(
  state: RunState<any, any>,
  snapshot: TurnPreparationSnapshot | undefined,
): boolean {
  if (!snapshot) {
    return false;
  }
  state._currentTurn = snapshot.currentTurn;
  state._currentTurnInProgress = snapshot.currentTurnInProgress;
  return true;
}

function restartSteeredTurn(
  state: RunState<any, any>,
  snapshot: TurnPreparationSnapshot | undefined,
  span: ReturnType<typeof startTurnSpan> | undefined,
) {
  // Native deadline requests defer dispatch through transport setup. Only a
  // sent request consumes a turn and clears the previous checkpoint.
  if (rollbackUnstartedTurn(state, snapshot)) return span;
  finishRunnerSpan(span);
  setRunStateTurnSpanParent(state, undefined);
  state._currentTurnInProgress = false;
  state._currentStep = { type: 'next_step_run_again' };
  return undefined;
}

function checkpointAcceptedInput(state: RunState<any, any>) {
  state._lastProcessedResponse = undefined;
  state._currentStep = {
    type: 'next_step_interruption',
    data: { interruptions: [], responseAccepted: true },
  };
}

// The server has already consumed the request. Check ownership before local
// tool work, but never let a store failure make that input replayable.
async function flushRemoteResponse(
  remote: RemoteConsumer,
  state: RunState<any, any>,
) {
  try {
    await remote.flush();
  } catch (error) {
    if (state._conversationId || state._previousResponseId) {
      checkpointAcceptedInput(state);
      if (error instanceof AgentsError) error.state ??= state;
    }
    throw error;
  }
}

function assertPendingInputServerOwnership(
  state: RunState<any, any>,
  conversationId: string | undefined,
  previousResponseId: string | undefined,
): void {
  const serverManagesConversation = Boolean(
    conversationId || previousResponseId,
  );
  if (
    state._pendingInput.length === 0 ||
    !serverManagesConversation ||
    getServerConversationOwner(conversationId, previousResponseId)
  ) {
    return;
  }
  throw new UserError(
    'Pending RunState input requires exactly one server-managed conversation owner',
    state,
  );
}

// --------------------------------------------------------------
//  Runner
// --------------------------------------------------------------

/**
 * Executes an agent workflow with the shared default `Runner` instance.
 *
 * @param agent - The entry agent to invoke.
 * @param input - A string utterance, structured input items, or a resumed `RunState`.
 * @param options - Controls streaming mode, context, session handling, and turn limits.
 * @returns A `RunResult` when `stream` is false, otherwise a `StreamedRunResult`.
 */
export async function run<TAgent extends Agent<any, any>, TContext = undefined>(
  agent: TAgent,
  input: string | AgentInputItem[] | RunState<TContext, TAgent>,
  options?: NonStreamRunOptions<TContext, TAgent>,
): Promise<RunResult<TContext, TAgent>>;
export async function run<TAgent extends Agent<any, any>, TContext = undefined>(
  agent: TAgent,
  input: string | AgentInputItem[] | RunState<TContext, TAgent>,
  options?: StreamRunOptions<TContext, TAgent>,
): Promise<StreamedRunResult<TContext, TAgent>>;
export async function run<TAgent extends Agent<any, any>, TContext = undefined>(
  agent: TAgent,
  input: string | AgentInputItem[] | RunState<TContext, TAgent>,
  options?:
    StreamRunOptions<TContext, TAgent> | NonStreamRunOptions<TContext, TAgent>,
): Promise<RunResult<TContext, TAgent> | StreamedRunResult<TContext, TAgent>> {
  const runner = getDefaultRunner();
  if (options?.stream) {
    return await runner.run(agent, input, options);
  } else {
    return await runner.run(agent, input, options);
  }
}

/**
 * Orchestrates agent execution, including guardrails, tool calls, session persistence, and
 * tracing. Reuse a `Runner` instance when you want consistent configuration across multiple runs.
 */
export class Runner extends RunHooks<any, AgentOutputType<unknown>> {
  public readonly config: RunnerConfig;
  private readonly traceOverrides: {
    traceId?: string;
    workflowName?: string;
    groupId?: string;
    traceMetadata?: Record<string, string>;
    tracingApiKey?: string;
  };

  /**
   * Creates a runner with optional defaults that apply to every subsequent run invocation.
   *
   * @param config - Overrides for models, guardrails, tracing, or session behavior.
   */
  constructor(config: Partial<RunConfig> = {}) {
    super();
    this.config = {
      modelProvider: config.modelProvider ?? new LazyDefaultModelProvider(),
      model: config.model,
      modelSettings: config.modelSettings,
      handoffInputFilter: config.handoffInputFilter,
      runHandoffInputGuardrails: config.runHandoffInputGuardrails,
      inputGuardrails: config.inputGuardrails,
      inputGuardrailInputFormat: config.inputGuardrailInputFormat,
      outputGuardrails: config.outputGuardrails,
      tracingDisabled: config.tracingDisabled ?? false,
      traceIncludeSensitiveData: config.traceIncludeSensitiveData ?? true,
      workflowName: config.workflowName ?? 'Agent workflow',
      traceId: config.traceId,
      groupId: config.groupId,
      traceMetadata: config.traceMetadata,
      tracing: config.tracing,
      sandbox: config.sandbox,
      toolExecution: validateToolExecutionConfig(config.toolExecution),
      toolNotFoundBehavior: config.toolNotFoundBehavior ?? 'raise_error',
      toolNameCollisionPolicy: validateToolNameCollisionPolicy(
        config.toolNameCollisionPolicy,
      ),
      sessionInputCallback: config.sessionInputCallback,
      callModelInputFilter: config.callModelInputFilter,
      toolErrorFormatter: config.toolErrorFormatter,
      outputGuardrailBlockedMessage: config.outputGuardrailBlockedMessage,
      reasoningItemIdPolicy: config.reasoningItemIdPolicy,
    };
    this.traceOverrides = {
      ...(config.traceId !== undefined ? { traceId: config.traceId } : {}),
      ...(config.workflowName !== undefined
        ? { workflowName: config.workflowName }
        : {}),
      ...(config.groupId !== undefined ? { groupId: config.groupId } : {}),
      ...(config.traceMetadata !== undefined
        ? { traceMetadata: config.traceMetadata }
        : {}),
      ...(config.tracing?.apiKey !== undefined
        ? { tracingApiKey: config.tracing.apiKey }
        : {}),
    };
    this.inputGuardrailDefs = (config.inputGuardrails ?? []).map(
      defineInputGuardrail,
    );
    this.outputGuardrailDefs = (config.outputGuardrails ?? []).map(
      defineOutputGuardrail,
    );
  }

  /**
   * Run a workflow starting at the given agent. The agent will run in a loop until a final
   * output is generated. The loop runs like so:
   * 1. The agent is invoked with the given input.
   * 2. If there is a final output (i.e. the agent produces something of type
   *    `agent.outputType`, the loop terminates.
   * 3. If there's a handoff, we run the loop again, with the new agent.
   * 4. Else, we run tool calls (if any), and re-run the loop.
   *
   * In two cases, the agent may raise an exception:
   * 1. If the maxTurns is exceeded, a MaxTurnsExceeded exception is raised unless handled.
   * 2. If a guardrail tripwire is triggered, a GuardrailTripwireTriggered exception is raised.
   *
   * Set runHandoffInputGuardrails to also check the filtered input after each handoff.
   *
   * @param agent - The starting agent to run.
   * @param input - The initial input to the agent. You can pass a string or an array of
   * `AgentInputItem`.
   * @param options - Options for the run, including streaming behavior, execution context, and the
   * maximum number of turns.
   * @returns The result of the run.
   */
  run<TAgent extends Agent<any, any>, TContext = undefined>(
    agent: TAgent,
    input: string | AgentInputItem[] | RunState<TContext, TAgent>,
    options?: NonStreamRunOptions<TContext, TAgent>,
  ): Promise<RunResult<TContext, TAgent>>;
  run<TAgent extends Agent<any, any>, TContext = undefined>(
    agent: TAgent,
    input: string | AgentInputItem[] | RunState<TContext, TAgent>,
    options?: StreamRunOptions<TContext, TAgent>,
  ): Promise<StreamedRunResult<TContext, TAgent>>;
  async run<TAgent extends Agent<any, any>, TContext = undefined>(
    agent: TAgent,
    input: string | AgentInputItem[] | RunState<TContext, TAgent>,
    options: IndividualRunOptions<TContext, TAgent> = {
      stream: false,
      context: undefined,
    } as IndividualRunOptions<TContext, TAgent>,
  ): Promise<
    RunResult<TContext, TAgent> | StreamedRunResult<TContext, TAgent>
  > {
    if (input instanceof RunState) assertSandboxSaveSucceeded(input);
    const queue = options.inputQueue;
    if (queue === undefined) return this.#execute(agent, input, options);
    const live = claimInputQueue(queue);
    if (live.remote) await live.acquire();
    try {
      const result = await this.#execute(agent, input, {
        ...options,
        inputQueue: queue,
      });
      if (!(result instanceof StreamedRunResult)) {
        try {
          await live.finish();
        } catch (error) {
          // Release may have transferred filtered-out messages to the result
          // before the store lost its reply. Preserve that exact state.
          if (error instanceof AgentsError) error.state = result.state;
          throw error;
        }
      }
      return result;
    } catch (error) {
      const primary = primaryRunError(error);
      await live
        .finish(
          !(input instanceof RunState) &&
            // A nested runner can propagate an error carrying its own state.
            !(primary instanceof AgentsError && primary.state === live.owner),
        )
        .catch(() => {});
      throw error;
    }
  }

  async #execute<TAgent extends Agent<any, any>, TContext>(
    agent: TAgent,
    input: string | AgentInputItem[] | RunState<TContext, TAgent>,
    options: IndividualRunOptions<TContext, TAgent>,
  ): Promise<
    RunResult<TContext, TAgent> | StreamedRunResult<TContext, TAgent>
  > {
    const resume = input instanceof RunState ? input : undefined;
    const conversation =
      !!(options.conversationId ?? resume?._conversationId) ||
      (options.session as { [sessionApi]?: string } | undefined)?.[
        sessionApi
      ] === 'conversations';
    if (input instanceof RunState) {
      for (const response of input._modelResponses)
        validateModelDecision(response);
      if (input._currentStep?.type !== 'next_step_interruption')
        validateWorkerScope(this, input, conversation);
    } else {
      validateProviderScope(
        this,
        mergeModelSettings(this.config.modelSettings, agent.modelSettings),
        input,
        conversation,
      );
    }
    const cooperative = !options.stream && options.cooperativeCancellation;
    if (cooperative) options.signal?.throwIfAborted();
    const runHandoffInputGuardrails =
      (options?.runHandoffInputGuardrails ??
        this.config.runHandoffInputGuardrails) === true;
    if (input instanceof RunState) {
      await input._assertHandoffGuardrails(runHandoffInputGuardrails);
      await assertDistinctAgentToolSnapshots(
        input,
        options.sandbox ?? this.config.sandbox,
      );
    }
    if (
      input instanceof RunState &&
      (input._currentTurn > 0 || input._pendingInput.length > 0) &&
      !input._initialInputGuardrailsCompleted
    ) {
      throw new UserError(
        'Cannot resume this checkpoint because completion of initial input guardrails is unverified. Start a fresh run with the original input and context.',
        input,
      );
    }
    this.#validateModelTimeoutForAgent(
      input instanceof RunState ? input._currentAgent : agent,
    );
    if (input instanceof RunState) {
      if (isNoopTrace(input._trace)) {
        input._trace = null;
      }
      if (input._currentAgentSpan?.spanId === NOOP_TRACE_OR_SPAN_ID) {
        input.setCurrentAgentSpan(undefined);
      }
    }
    const taskSpanName = this.#getTaskSpanName(
      input instanceof RunState ? input._trace?.name : undefined,
    );
    const capturedInvocationTraceContext = getCurrentTraceContext();
    const invocationTraceContext = isNoopTrace(
      capturedInvocationTraceContext?.trace,
    )
      ? undefined
      : capturedInvocationTraceContext;
    const configuredInvocationSpanParent = getRunnerInvocationSpanParent(this);
    const invocationSpanParent: Span<any> | Trace | undefined =
      configuredInvocationSpanParent ??
      (input instanceof RunState && input._trace
        ? input._trace
        : (invocationTraceContext?.span ?? invocationTraceContext?.trace));
    const resolvedOptions = options ?? { stream: false, context: undefined };
    // Per-run options take precedence over runner defaults for session memory behavior.
    const sessionInputCallback =
      resolvedOptions.sessionInputCallback ?? this.config.sessionInputCallback;
    // Likewise allow callers to override callModelInputFilter on individual runs.
    const callModelInputFilter =
      resolvedOptions.callModelInputFilter ?? this.config.callModelInputFilter;
    // Per-run callback can override runner-level tool error formatting defaults.
    const toolErrorFormatter =
      resolvedOptions.toolErrorFormatter ?? this.config.toolErrorFormatter;
    const outputGuardrailBlockedMessage =
      resolvedOptions.outputGuardrailBlockedMessage === undefined
        ? this.config.outputGuardrailBlockedMessage
        : resolvedOptions.outputGuardrailBlockedMessage;
    const reasoningItemIdPolicy =
      resolvedOptions.reasoningItemIdPolicy ??
      (input instanceof RunState ? input._reasoningItemIdPolicy : undefined) ??
      this.config.reasoningItemIdPolicy;
    const toolExecution = validateToolExecutionConfig(
      resolvedOptions.toolExecution ?? this.config.toolExecution,
    );
    const toolNotFoundBehavior =
      resolvedOptions.toolNotFoundBehavior ?? this.config.toolNotFoundBehavior;
    const toolNameCollisionPolicy = validateToolNameCollisionPolicy(
      resolvedOptions.toolNameCollisionPolicy === undefined
        ? this.config.toolNameCollisionPolicy
        : resolvedOptions.toolNameCollisionPolicy,
    );
    const hasCallModelInputFilter = Boolean(callModelInputFilter);
    const tracingConfig = mergeTracingConfig(
      this.config.tracing,
      resolvedOptions.tracing,
    );
    const runContext =
      input instanceof RunState
        ? input._context
        : resolvedOptions.context instanceof RunContext
          ? cooperative || cooperativeSignal(resolvedOptions.context)
            ? resolvedOptions.context._forkWithToolInput(
                resolvedOptions.context.toolInput,
              )
            : resolvedOptions.context
          : new RunContext(resolvedOptions.context);
    const traceOverrides = {
      ...this.traceOverrides,
      ...(resolvedOptions.tracing?.apiKey !== undefined
        ? { tracingApiKey: resolvedOptions.tracing.apiKey }
        : {}),
    };
    const effectiveOptions = {
      ...resolvedOptions,
      runHandoffInputGuardrails,
      context: runContext,
      sessionInputCallback,
      callModelInputFilter,
      toolErrorFormatter,
      outputGuardrailBlockedMessage,
      reasoningItemIdPolicy,
      toolExecution,
      toolNotFoundBehavior,
      toolNameCollisionPolicy,
      tracing: tracingConfig,
    };
    const useTaskAndTurnSpans =
      !this.config.tracingDisabled && includeTaskAndTurnSpans(tracingConfig);
    const resumingFromState = input instanceof RunState;
    // A resumed turn may be inactive but already have persisted items.
    const preserveTurnPersistenceOnResume =
      resumingFromState &&
      ((input as RunState<TContext, TAgent>)._currentTurnInProgress === true ||
        (input as RunState<TContext, TAgent>)._currentTurnPersistedItemCount >
          0);
    const resumedConversationId = resumingFromState
      ? (input as RunState<TContext, TAgent>)._conversationId
      : undefined;
    const resumedPreviousResponseId = resumingFromState
      ? (input as RunState<TContext, TAgent>)._previousResponseId
      : undefined;
    const serverManagesConversation =
      Boolean(effectiveOptions.conversationId ?? resumedConversationId) ||
      Boolean(effectiveOptions.previousResponseId ?? resumedPreviousResponseId);
    // When the server tracks conversation history we defer to it for previous turns so local session
    // persistence can focus solely on the new delta being generated in this process.
    const session = effectiveOptions.session;
    const sessionCompaction = getSessionCompactionState(
      session,
      input instanceof RunState ? input : undefined,
    );
    const resumedState = resumingFromState
      ? (input as RunState<TContext, TAgent>)
      : undefined;
    if (resumedState?._resumedSessionWriteInProgress) {
      throw new UserError(
        'The same RunState cannot resume or reconcile a Session write concurrently.',
      );
    }
    if (resumedState) assertResumableCallbackOutputs(resumedState);
    const resumedStateRequiresInputCompaction =
      resumedState !== undefined &&
      hasPendingApprovedToolInputCompaction(resumedState);
    if (resumedStateRequiresInputCompaction) {
      if (serverManagesConversation || session === undefined) {
        throw new UserError(
          'A pending Session compaction requires the same ordinary local Session to resume safely.',
        );
      }
      assertPendingSessionCompactionTerminalAuthority(resumedState);
    }
    const releaseResumedSessionWriteOperation =
      resumedState &&
      (hasPendingStreamInput(resumedState) ||
        resumedState._pendingSessionWrite !== undefined ||
        resumedState._currentTurnSessionWriteCompactedItemCount !== undefined ||
        (session &&
          !serverManagesConversation &&
          resumedState._sessionApprovalContinuation) ||
        resumedStateRequiresInputCompaction ||
        resumedState.checkpointReason !== undefined ||
        resumedState._currentStep?.type === 'next_step_interruption')
        ? acquireResumedSessionWriteOperation(resumedState)
        : undefined;
    let releaseResumedSessionWriteOperationOnReturn = true;
    let releaseCancellation: (() => void) | undefined;
    try {
      if (cooperativeSignal(runContext))
        throw new UserError('This RunState is already running.');
      if (cooperative) {
        const signal = AbortSignal.any(options.signal ? [options.signal] : []);
        signal.throwIfAborted();
        effectiveOptions.signal = signal;
        releaseCancellation = bindCooperativeRun(runContext, signal);
      }
      // Resolve a named adapter under the resume lock, before approved tools can run.
      if (resumedState) {
        await prepareInterruptedWorker(this, resumedState, conversation);
      }
      let provisionalSessionHistoryTransactionSessionId: string | undefined;
      let provisionalSessionHistoryTransactionInputItems:
        AgentInputItem[] | undefined;
      let resumedWrite: ResumedSessionWrite | undefined;
      if (resumingFromState) {
        assertAcceptedResponseContinuationAuthority(
          resumedState!,
          effectiveOptions.conversationId,
          effectiveOptions.previousResponseId,
        );
        const hadSessionBinding =
          resumedState!._currentTurnSessionHistoryTransactionSessionId !==
          undefined;
        const portableInputItems =
          resumedState!._currentTurnSessionHistoryTransactionInputItems;
        assertResumedSessionOutputGuardrailSafety(
          resumedState!,
          session,
          this.#agentHasOutputGuardrail(resumedState!._currentAgent),
        );
        resumedWrite = await reconcilePendingSessionWriteBeforeRun(
          session,
          resumedState!,
          {
            serverManagesConversation,
            operationAlreadyOwned:
              releaseResumedSessionWriteOperation !== undefined,
          },
        );
        resumedState!.setReasoningItemIdPolicy(reasoningItemIdPolicy);
        await prepareSessionHistoryTransactionsForRun(session, resumedState!, {
          serverManagesConversation,
        });
        // Reconcile the previous append under its frozen policy. Only then
        // bind the next model turn to this run's reasoning ID policy.
        if (
          session &&
          !serverManagesConversation &&
          resumedState!._sessionApprovalContinuation
        ) {
          resumedWrite = await prepareResumedSessionWrite(
            session,
            resumedState!,
          );
        }
        prepareSessionReasoningForResume(resumedState!);
        if (!hadSessionBinding) {
          provisionalSessionHistoryTransactionSessionId =
            resumedState!._currentTurnSessionHistoryTransactionSessionId;
          provisionalSessionHistoryTransactionInputItems = portableInputItems;
        }
      }
      const sessionPersistence = createSessionPersistenceTracker({
        tracksLiveInput:
          !serverManagesConversation &&
          (!!options.inputQueue || !!resumedState?._sessionInputReceipt),
        session,
        runContext,
        compactionState: sessionCompaction,
        hasCallModelInputFilter,
        persistInput: saveStreamInputToSession,
        resumingFromState,
        resumedSessionInputItems: resumingFromState
          ? (input as RunState<TContext, TAgent>)
              ._currentTurnSessionHistoryTransactionInputItems
          : undefined,
      });

      let sessionReasoningItemIds: Set<string> | undefined;
      let preparedInput: typeof input = input;
      if (!(preparedInput instanceof RunState)) {
        const prepared = await prepareInputItemsWithSession(
          preparedInput,
          session,
          sessionInputCallback,
          {
            // When the server tracks conversation state we only send the new turn inputs;
            // previous messages are recovered via conversationId/previousResponseId.
            includeHistoryInPreparedInput: !serverManagesConversation,
            hasCallModelInputFilter,
            preserveDroppedNewItems: serverManagesConversation,
            reasoningItemIdPolicy,
          },
          runContext,
          sessionCompaction,
        );
        if (serverManagesConversation && session) {
          // When the server manages memory we only persist the new turn inputs locally so the
          // conversation service stays the single source of truth for prior exchanges.
          const sessionItems = prepared.sessionItems;
          if (sessionItems && sessionItems.length > 0) {
            preparedInput = sessionItems;
          } else {
            preparedInput = prepared.preparedInput;
          }
        } else {
          preparedInput = prepared.preparedInput;
        }
        sessionReasoningItemIds = prepared.sessionReasoningItemIds;
        sessionPersistence?.setPreparedItems(
          prepared.sessionItems,
          prepared.preparedInput,
        );
      }
      // Streaming runs persist the input asynchronously, so track a one-shot helper
      // that can be awaited from multiple branches without double-writing.
      const ensureStreamInputPersisted =
        sessionPersistence?.buildPersistInputOnce(serverManagesConversation);

      const executeRun = async (
        effectiveInvocationSpanParent = invocationSpanParent,
      ) => {
        if (effectiveOptions.stream) {
          const streamResult = await this.#runIndividualStream(
            agent,
            preparedInput,
            taskSpanName,
            effectiveOptions,
            ensureStreamInputPersisted,
            sessionPersistence,
            preserveTurnPersistenceOnResume,
            provisionalSessionHistoryTransactionSessionId,
            provisionalSessionHistoryTransactionInputItems,
            {
              sdkSessionId: async () => await session?.getSessionId(),
              inputOverride: () =>
                session
                  ? sessionPersistence?.getItemsForPersistence()
                  : undefined,
            },
            effectiveInvocationSpanParent,
            resumedWrite,
            sessionCompaction,
            sessionReasoningItemIds,
          );
          if (releaseResumedSessionWriteOperation) {
            releaseResumedSessionWriteOperationOnReturn = false;
            void streamResult.completed.then(
              releaseResumedSessionWriteOperation,
              releaseResumedSessionWriteOperation,
            );
          }
          return streamResult;
        }
        checkCancellation(runContext);
        return await this.#runIndividualNonStream(
          agent,
          preparedInput,
          effectiveOptions,
          taskSpanName,
          sessionPersistence,
          preserveTurnPersistenceOnResume,
          provisionalSessionHistoryTransactionSessionId,
          provisionalSessionHistoryTransactionInputItems,
          {
            sdkSessionId: async () => await session?.getSessionId(),
            inputOverride: () =>
              session
                ? sessionPersistence?.getItemsForPersistence()
                : undefined,
          },
          effectiveInvocationSpanParent,
          session && sessionPersistence && !serverManagesConversation
            ? async (result, persistenceOptions) => {
                const { items, inputReceipt } =
                  persistenceOptions?.liveAdmission?.snapshot ??
                  sessionPersistence.getPendingInput(result.state);
                await saveToSession(session, items, result, {
                  ...persistenceOptions,
                  inputReceipt,
                });
              }
            : undefined,
          resumedWrite,
          sessionCompaction,
          sessionReasoningItemIds,
        );
      };

      if (this.config.tracingDisabled) {
        const disabledTrace = new NoopTrace();
        if (preparedInput instanceof RunState) {
          preparedInput._currentAgentSpan?.end();
          preparedInput._trace = null;
          preparedInput.setCurrentAgentSpan(undefined);
        }
        return await withTrace(disabledTrace, async () => {
          try {
            const result = await executeRun(disabledTrace);
            const clearDisabledTraceState = () => {
              result.state._trace = null;
              result.state.setCurrentAgentSpan(undefined);
            };
            if (result instanceof StreamedRunResult) {
              void result.completed.then(
                clearDisabledTraceState,
                clearDisabledTraceState,
              );
            } else {
              clearDisabledTraceState();
            }
            return result;
          } catch (error) {
            const primary = primaryRunError(error);
            if (primary instanceof AgentsError && primary.state) {
              primary.state._trace = null;
              primary.state.setCurrentAgentSpan(undefined);
            }
            throw error;
          }
        });
      }

      if (preparedInput instanceof RunState && preparedInput._trace) {
        const applied = applyTraceOverrides(
          preparedInput._trace,
          preparedInput._currentAgentSpan,
          traceOverrides,
        );
        preparedInput._trace = applied.trace;
        preparedInput._currentAgentSpan = applied.currentSpan;
        return await withTrace(preparedInput._trace, async () => {
          // Interrupted turns restore their span immediately before approved work.
          // Other retries can carry a finished span from the failed invocation.
          if (
            !useTaskAndTurnSpans &&
            applied.currentSpan &&
            preparedInput._currentStep?.type !== 'next_step_interruption'
          ) {
            if (applied.currentSpan.endedAt === null) {
              setCurrentSpan(applied.currentSpan);
              notifyAgentRunStart(applied.currentSpan);
            } else {
              preparedInput.setCurrentAgentSpan(undefined);
            }
          }
          return executeRun();
        });
      }
      const executeInInvocationTrace = async (
        effectiveInvocationSpanParent = invocationSpanParent,
      ) => {
        if (preparedInput instanceof RunState && !preparedInput._trace) {
          preparedInput._trace = getCurrentTrace();
        }
        return executeRun(effectiveInvocationSpanParent);
      };
      if (invocationTraceContext) {
        return await withTraceContext(
          invocationTraceContext,
          executeInInvocationTrace,
        );
      }
      return await withTrace(
        this.config.workflowName ?? 'Agent workflow',
        async (trace) => executeInInvocationTrace(trace),
        {
          traceId: this.config.traceId,
          groupId: this.config.groupId,
          metadata: this.config.traceMetadata,
          // Per-run tracing config overrides exporter defaults such as environment API key.
          tracingApiKey: tracingConfig?.apiKey,
        },
      );
    } finally {
      releaseCancellation?.();
      if (releaseResumedSessionWriteOperationOnReturn) {
        releaseResumedSessionWriteOperation?.();
      }
    }
  }

  // --------------------------------------------------------------
  //  Internals
  // --------------------------------------------------------------

  #getTaskSpanName(restoredWorkflowName?: string): string {
    return (
      this.traceOverrides.workflowName ??
      restoredWorkflowName ??
      this.config.workflowName ??
      'Agent workflow'
    );
  }

  private readonly inputGuardrailDefs: InputGuardrailDefinition[];

  private readonly outputGuardrailDefs: OutputGuardrailDefinition<
    OutputGuardrailMetadata,
    AgentOutputType<unknown>
  >[];

  #agentHasOutputGuardrail(agent: Agent<any, any>): boolean {
    return Boolean(
      this.outputGuardrailDefs.length > 0 || agent.outputGuardrails.length > 0,
    );
  }

  #captureResponseGuardrailBoundary(
    state: RunState<any, any>,
    overwrite: boolean,
  ): void {
    captureCurrentResponseToolOutputGuardrailResultStart(
      state,
      overwrite,
      this.#agentHasOutputGuardrail(state._currentAgent),
    );
  }

  #shouldDeferInterruptedSessionItems(state: RunState<any, any>): boolean {
    return shouldDeferInterruptedSessionItems(
      state,
      this.#agentHasOutputGuardrail(state._currentAgent),
    );
  }

  /**
   * @internal
   * Resolves the effective model once so both run loops obey the same precedence rules.
   */
  async #resolveModelForAgent<TContext>(
    agent: Agent<TContext, AgentOutputType>,
    state: RunState<any, any>,
  ): Promise<{
    model: Model;
    explicitlyModelSet: boolean;
    resolvedModelName?: string;
  }> {
    const explicitlyModelSet =
      (agent.model !== undefined &&
        agent.model !== Agent.DEFAULT_MODEL_PLACEHOLDER) ||
      (this.config.model !== undefined &&
        this.config.model !== Agent.DEFAULT_MODEL_PLACEHOLDER);
    const selectedModel = selectModel(agent.model, this.config.model);
    const resolvedModelName =
      typeof selectedModel === 'string' ? selectedModel : undefined;
    const resolvedModel =
      typeof selectedModel === 'string'
        ? (boundWorkerModel(
            state,
            this.config.modelProvider,
            selectedModel,
            true,
          ) ?? (await this.config.modelProvider.getModel(selectedModel)))
        : selectedModel;
    return { model: resolvedModel, explicitlyModelSet, resolvedModelName };
  }

  // Start hooks must see the checked input, including any live additions
  // or deferrals, before the sandbox processes the turn.
  #emitAgentStart(state: RunState<any, any>, turnInput: AgentInputItem[]) {
    if (!state._noActiveAgentRun) return;
    state._currentAgent.emit(
      'agent_start',
      state._context,
      state._currentAgent,
      turnInput,
    );
    this.emit('agent_start', state._context, state._currentAgent, turnInput);
  }

  async #followup(
    state: RunState<any, any>,
    options: SharedRunOptions<any, any>,
  ) {
    if (
      (!(await activeInput(options.inputQueue)?.hasPending()) &&
        !activeInput(options.inputQueue)?.deferred) ||
      state._finalOutputSource !== 'turn_resolution' ||
      options.signal?.aborted ||
      (state._maxTurns !== null && state._currentTurn >= state._maxTurns)
    )
      return;
    const selection = selectModel(state._currentAgent.model, this.config.model);
    const provider = this.config.modelProvider;
    const resolved = await this.#resolveModelForAgent(
      state._currentAgent,
      state,
    );
    if (
      resolved.model.getLiveInputMode?.() === 'defer' ||
      options.signal?.aborted
    )
      return;
    const step = state._currentStep;
    state._currentStep = { type: 'next_step_run_again' };
    return { step, selection, provider, resolved };
  }

  // Resolve the recipient before capability processing so checked updates
  // traverse the same context transformations as staged RunState input.
  async #prepareLiveTurn(
    state: RunState<any, any>,
    options: SharedRunOptions<any, any>,
    batch: LiveBatch,
    followup?: Followup,
    onHandoffInputError?: (error: unknown) => void,
  ) {
    const live = activeInput(options.inputQueue)!;
    const executionAgent = state._currentAgent;
    const resolved =
      followup &&
      followup.selection ===
        selectModel(executionAgent.model, this.config.model) &&
      followup.provider === this.config.modelProvider
        ? followup.resolved
        : await this.#resolveModelForAgent(executionAgent, state);

    if (
      (options.conversationId ?? state._conversationId) &&
      (options.previousResponseId ?? state._previousResponseId)
    )
      throw new UserError(
        'Live input requires exactly one server-managed conversation owner.',
      );
    if (
      !(await live.check(
        state,
        resolved.model,
        batch,
        this.inputGuardrailDefs,
        this.config.inputGuardrailInputFormat,
        options.signal,
        onHandoffInputError,
      ))
    )
      return;
    return resolved;
  }

  async #resolveSandboxRuntimeModelForAgent<TContext>(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    selected?: Followup['resolved'],
  ): Promise<SandboxRuntimeModel | undefined> {
    const agent = state._currentAgent;
    if (!isSandboxRuntimeAgent(agent)) {
      return this.config.model;
    }

    const resolved =
      selected ?? (await this.#resolveModelForAgent(agent, state));
    if (
      resolved.resolvedModelName &&
      resolved.resolvedModelName.trim().length > 0
    ) {
      return {
        model: resolved.resolvedModelName,
        modelInstance: resolved.model,
      };
    }

    return resolved.model;
  }

  #getAgentToolParentRunConfig<
    TContext,
    TAgent extends Agent<TContext, AgentOutputType>,
  >(
    options: SharedRunOptions<TContext, TAgent>,
    sandboxRuntime: SandboxRuntimeManager<TContext>,
  ) {
    const hasSandboxOverride = typeof options.sandbox !== 'undefined';
    const hasToolExecutionOverride =
      typeof options.toolExecution !== 'undefined';
    const hasToolNotFoundBehaviorOverride =
      typeof options.toolNotFoundBehavior !== 'undefined';
    const hasToolNameCollisionPolicyOverride =
      typeof options.toolNameCollisionPolicy !== 'undefined';
    const hasTracingOverride = typeof options.tracing !== 'undefined';
    if (
      !this.config.sandbox &&
      !parentSnapshots(options) &&
      !hasSandboxOverride &&
      !hasToolExecutionOverride &&
      !hasToolNotFoundBehaviorOverride &&
      !hasToolNameCollisionPolicyOverride &&
      !hasTracingOverride
    ) {
      return this.config;
    }
    return {
      ...this.config,
      [snapshotsForAgentTool]: () => sandboxRuntime.snapshotsForAgentTool(),
      ...(hasSandboxOverride ? { sandbox: options.sandbox } : {}),
      ...(hasToolExecutionOverride
        ? { toolExecution: options.toolExecution }
        : {}),
      ...(hasToolNotFoundBehaviorOverride
        ? { toolNotFoundBehavior: options.toolNotFoundBehavior }
        : {}),
      ...(hasToolNameCollisionPolicyOverride
        ? { toolNameCollisionPolicy: options.toolNameCollisionPolicy }
        : {}),
      ...(hasTracingOverride ? { tracing: options.tracing } : {}),
    };
  }

  /**
   * @internal
   */
  async #runIndividualNonStream<
    TContext,
    TAgent extends Agent<TContext, AgentOutputType>,
    _THandoffs extends (Agent<any, any> | Handoff<any>)[] = any[],
  >(
    startingAgent: TAgent,
    input: string | AgentInputItem[] | RunState<TContext, TAgent>,
    options: NonStreamRunOptions<TContext, TAgent>,
    taskSpanName: string,
    sessionPersistence?: SessionPersistenceTracker,
    preserveTurnPersistenceOnResume?: boolean,
    provisionalSessionHistoryTransactionSessionId?: string,
    provisionalSessionHistoryTransactionInputItems?: AgentInputItem[],
    sandboxMemoryRunContext?: SandboxMemoryPersistenceContext,
    invocationSpanParent?: Span<any> | Trace,
    persistResult?: (
      result: RunResult<TContext, TAgent>,
      options?: SessionPersistenceOptions,
    ) => Promise<void>,
    resumedWrite?: ResumedSessionWrite,
    sessionCompaction?: SessionCompactionState,
    sessionReasoningItemIds?: Set<string>,
  ): Promise<RunResult<TContext, TAgent>> {
    let snapshotPublication:
      ReturnType<typeof createSnapshotPublication> | undefined;
    const runResult = await withNewSpanContext(async () => {
      // if we have a saved state we use that one, otherwise we create a new one
      const isResumedState = input instanceof RunState;
      const state = isResumedState
        ? input
        : new RunState(
            options.context instanceof RunContext
              ? options.context
              : new RunContext(options.context),
            input,
            startingAgent,
            options.maxTurns === undefined
              ? DEFAULT_MAX_TURNS
              : options.maxTurns,
          );
      startAgentToolComputers(this, state);
      if (options.runHandoffInputGuardrails)
        state._requiresHandoffInputGuardrails = true;
      if (!isResumedState)
        state._sessionReasoningItemIds = sessionReasoningItemIds;
      bindRunSessionState(state, sessionCompaction);
      bindWorkerSession(state, options.session);
      if (Array.isArray(input)) bindGuardrailReplay(state, input);
      this.#validateModelTimeoutForAgent(state._currentAgent);
      if (isResumedState) {
        state._agentToolInvocation = undefined;
        if (options.maxTurns !== undefined) {
          state._maxTurns = options.maxTurns;
        }
      }
      const sandboxRuntime = new SandboxRuntimeManager<TContext>({
        startingAgent,
        sandboxConfig: options.sandbox ?? this.config.sandbox,
        parentSnapshots: parentSnapshots(options),
        traceIncludeSensitiveData: this.config.traceIncludeSensitiveData,
        runState: isResumedState
          ? (state as RunState<TContext, Agent<TContext, AgentOutputType>>)
          : undefined,
      });
      const agentToolParentRunConfig = this.#getAgentToolParentRunConfig(
        options,
        sandboxRuntime,
      );
      const resolvedReasoningItemIdPolicy =
        options.reasoningItemIdPolicy ??
        (isResumedState ? state._reasoningItemIdPolicy : undefined) ??
        this.config.reasoningItemIdPolicy;
      state.setReasoningItemIdPolicy(resolvedReasoningItemIdPolicy);

      const resolvedConversationId =
        options.conversationId ??
        (isResumedState ? state._conversationId : undefined);
      const resolvedPreviousResponseId =
        options.previousResponseId ??
        (isResumedState ? state._previousResponseId : undefined);
      const serverManagesConversation = Boolean(
        resolvedConversationId || resolvedPreviousResponseId,
      );
      assertPendingInputServerOwnership(
        state,
        resolvedConversationId,
        resolvedPreviousResponseId,
      );

      if (!isResumedState) {
        await prepareSessionHistoryTransactionsForRun(options.session, state, {
          serverManagesConversation,
        });
      }

      if (!isResumedState) {
        state.setConversationContext(
          resolvedConversationId,
          resolvedPreviousResponseId,
        );
      }

      const serverConversationTracker = serverManagesConversation
        ? new ServerConversationTracker({
            conversationId: resolvedConversationId,
            previousResponseId: resolvedPreviousResponseId,
            reasoningItemIdPolicy: resolvedReasoningItemIdPolicy,
          })
        : undefined;

      if (serverConversationTracker && isResumedState) {
        primeServerConversation(state, serverConversationTracker);
      }
      const toolErrorFormatter =
        options.toolErrorFormatter ?? this.config.toolErrorFormatter;
      const outputGuardrailBlockedMessage =
        options.outputGuardrailBlockedMessage === undefined
          ? this.config.outputGuardrailBlockedMessage
          : options.outputGuardrailBlockedMessage;

      const useTaskAndTurnSpans =
        !this.config.tracingDisabled &&
        includeTaskAndTurnSpans(options.tracing);
      const resumingInterruptedTurn =
        isResumedState && state._currentStep?.type === 'next_step_interruption';
      const invocationSpans = useTaskAndTurnSpans
        ? startRunnerInvocationSpans({
            name: taskSpanName,
            agent: state._currentAgent,
            restoredAgentSpan: isResumedState
              ? state._currentAgentSpan
              : undefined,
            resumeInterruptedTurn: resumingInterruptedTurn,
            parent: invocationSpanParent,
          })
        : undefined;
      const taskSpan = invocationSpans?.taskSpan;
      const optOutResumeAgentSpan =
        resumingInterruptedTurn && !useTaskAndTurnSpans
          ? ensureActiveAgentSpanForInterruptedResume({
              agent: state._currentAgent,
              restoredAgentSpan: isResumedState
                ? state._currentAgentSpan
                : undefined,
              parent: invocationSpanParent ?? getCurrentTrace() ?? undefined,
            })
          : undefined;
      if (useTaskAndTurnSpans && isResumedState) {
        state.setCurrentAgentSpan(invocationSpans?.agentSpan);
      } else if (optOutResumeAgentSpan) {
        state.setCurrentAgentSpan(optOutResumeAgentSpan);
      }

      // Tracks when we resume an approval interruption so the next run-again step stays in the same turn.
      let continuingInterruptedTurn = false;
      let resumedSessionWritePreparation:
        ResumedSessionWritePreparation | undefined;
      const live = activeInput(options.inputQueue);
      let followup: Followup | undefined;
      let runError: unknown;
      const attemptedRunErrorHandlers = new Set<object>();
      let currentTurnSpan: ReturnType<typeof startTurnSpan> | undefined;
      let turnPendingModelRequest: TurnPreparationSnapshot | undefined;
      let guardrailTracker = createGuardrailTracker();
      const parentUsageRecorder = getRunnerParentUsageRecorder(this);
      const recordUsage = (usage: Usage) => {
        recordRunnerSpanUsage(taskSpan, usage);
        recordRunnerSpanUsage(currentTurnSpan, usage);
        parentUsageRecorder?.(usage);
      };
      setRunStateUsageRecorder(state, recordUsage);
      let completedResult: RunResult<TContext, TAgent> | undefined;
      let persistenceCheckpoint: RunResult<TContext, TAgent> | undefined;
      let cancelledOutputRedacted = false;
      const resumedStateHasPersistedToolOutput =
        isResumedState && hasPersistedToolOutput(state);
      let approvedToolCheckpointCompacted =
        state._currentTurnSessionWriteCompactedItemCount ===
          state._currentTurnPersistedItemCount ||
        (resumedStateHasPersistedToolOutput &&
          !hasPendingApprovedToolInputCompaction(state));
      let approvedToolCheckpointRequiresLocalInputCompaction =
        resumedStateHasPersistedToolOutput;
      let approvedToolCheckpointModelResponseCount =
        state._modelResponses.length;
      let approvedToolFinalSessionWritePreparation:
        ResumedSessionWritePreparation | undefined;
      let deferredApprovedToolFinalSessionWritePreparation:
        ResumedSessionWritePreparation | undefined;
      let completedResultPersisted = false;
      const completeResult = (result: RunResult<TContext, TAgent>) => {
        completedResult = result;
        return result;
      };
      const persistNonStreamingResult = async (
        result: RunResult<TContext, TAgent>,
        overrideOptions?: SessionPersistenceOptions,
      ) => {
        if (this.#shouldDeferInterruptedSessionItems(result.state)) {
          if (state.checkpointReason && !serverManagesConversation) {
            const pending = sessionPersistence?.getPendingInput(state);
            await saveStreamInputToSession(
              options.session,
              pending?.items,
              state._context,
              sessionCompaction,
              state,
              pending?.inputReceipt,
            );
            markSessionHistoryTransactionInputPersisted(state);
          }
          return;
        }
        const hasUnpersistedItems =
          result.newItems.length > state._currentTurnPersistedItemCount ||
          (overrideOptions?.additionalRunItems?.length ?? 0) > 0;
        const modelResponseAdvanced =
          result.rawResponses.length > approvedToolCheckpointModelResponseCount;
        const compactionOptions =
          approvedToolCheckpointRequiresLocalInputCompaction
            ? approvedToolCheckpointCompacted &&
              !hasUnpersistedItems &&
              !modelResponseAdvanced
              ? { runCompaction: false }
              : { compactionMode: 'input' as const }
            : undefined;
        const persistenceOptions = {
          ...compactionOptions,
          ...overrideOptions,
        };
        const finalSessionWritePreparation =
          approvedToolFinalSessionWritePreparation;
        await persistResult?.(result, {
          ...persistenceOptions,
          resumedSessionWritePreparation:
            finalSessionWritePreparation ??
            persistenceOptions.resumedSessionWritePreparation,
        });
        if (finalSessionWritePreparation) {
          approvedToolFinalSessionWritePreparation = undefined;
          if (persistenceOptions.deferResumedSessionWrite !== true) {
            approvedToolCheckpointCompacted = true;
            approvedToolCheckpointModelResponseCount =
              result.rawResponses.length;
          }
        }
      };
      const activateDeferredApprovedToolFinalSessionWrite = () => {
        const preparation = deferredApprovedToolFinalSessionWritePreparation;
        if (!preparation) {
          return;
        }
        if (
          state._pendingSessionHistoryTransaction !== undefined ||
          state._currentTurnDeferredSessionItemIndexes.size > 0 ||
          state._currentTurnBlockedSessionStartIndex !== undefined
        ) {
          deferredApprovedToolFinalSessionWritePreparation = undefined;
          return;
        }
        if (!options.session || serverManagesConversation) {
          throw new UserError(
            'Resumed Session write preparation has no ordinary Session owner.',
          );
        }
        deferredApprovedToolFinalSessionWritePreparation = undefined;
        approvedToolFinalSessionWritePreparation = preparation;
      };
      const recordNonStreamingError = (error: unknown) => {
        if (state._currentAgentSpan) {
          state._currentAgentSpan.setError({
            message: 'Error in agent run',
            data: {
              error: getRunnerSpanErrorDetails(
                error,
                this.config.traceIncludeSensitiveData,
              ),
            },
          });
        }
        setRunnerSpanError(
          currentTurnSpan,
          error,
          this.config.traceIncludeSensitiveData,
        );
        setRunnerSpanError(
          taskSpan,
          error,
          this.config.traceIncludeSensitiveData,
        );
        runError = error;
      };
      const finalizeCurrentOutput = async (
        preparedErrorOutput?: PreparedRunErrorFinalOutput,
      ): Promise<RunResult<TContext, TAgent>> => {
        const currentStep = state._currentStep;
        if (currentStep?.type !== 'next_step_final_output') {
          throw new ModelBehaviorError(
            'Expected a final output step while finalizing the run.',
            state,
          );
        }
        markAcceptedResponseFinalizationStarted(state);
        normalizeSerializedOutputGuardrailBlockedMessage(state);
        const resolveBlockedMessage =
          createOutputGuardrailBlockedMessageResolver(
            outputGuardrailBlockedMessage,
            state,
          );
        const outputGuardrailResultStart = state._outputGuardrailResults.length;
        let outputGuardrailBlocked = false;
        try {
          checkCancellation(state._context);
          await finalizeOutputGuardrails({
            state,
            runnerOutputGuardrails: this.outputGuardrailDefs,
            output: currentStep.output,
            redactedOutput: OUTPUT_GUARDRAIL_BLOCKED_TOOL_OUTPUT,
            guardedTerminalToolOutput: hasTerminalToolOutputSource(state),
            signal: options.signal,
            sanitizeRejectedOutput: (...args) =>
              sanitizeBlockedTerminalToolOutput(
                ...args,
                resolveBlockedMessage,
                options.signal,
                () => {
                  outputGuardrailBlocked = true;
                },
              ),
            persistBlockedOutput: persistResult
              ? async () =>
                  persistResult(new RunResult<TContext, TAgent>(state), {
                    outputBlocked: true,
                  })
              : undefined,
            persistUnblockedFailure: async () => {
              activateDeferredApprovedToolFinalSessionWrite();
              await persistNonStreamingResult(
                new RunResult<TContext, TAgent>(state),
              );
              completedResultPersisted = true;
            },
            onBlockedOutput: () => {
              outputGuardrailBlocked = true;
            },
            releaseBlockedOutputPersistence:
              releaseUnusedSessionHistoryTransactionBinding,
          });
        } catch (error) {
          if (
            !outputGuardrailBlocked &&
            (deferredApprovedToolFinalSessionWritePreparation !== undefined ||
              state._pendingSessionWrite !== undefined ||
              approvedToolCheckpointCompacted)
          ) {
            state._outputGuardrailResults.splice(outputGuardrailResultStart);
            if (
              deferredApprovedToolFinalSessionWritePreparation !== undefined &&
              state._pendingSessionWrite === undefined
            ) {
              try {
                activateDeferredApprovedToolFinalSessionWrite();
                await persistNonStreamingResult(
                  new RunResult<TContext, TAgent>(state),
                  { deferResumedSessionWrite: true },
                );
              } catch (checkpointError) {
                if (state._pendingSessionWrite === undefined) {
                  throw checkpointError;
                }
              }
            }
          }
          throw error;
        }
        if (
          state._serializedCurrentStep === currentStep &&
          hasRetainableBlockedOutputEffect(state)
        ) {
          releaseProvisionalSessionHistoryTransactionBinding(
            state,
            provisionalSessionHistoryTransactionSessionId,
            provisionalSessionHistoryTransactionInputItems,
          );
          throw new UserError(
            'Accepted final output cannot be resumed directly from serialized terminal state. Start a new run from persisted session history.',
          );
        }
        activateDeferredApprovedToolFinalSessionWrite();
        finishRunnerSpan(currentTurnSpan);
        setRunStateTurnSpanParent(state, undefined);
        currentTurnSpan = undefined;
        const result = new RunResult<TContext, TAgent>(state);
        try {
          await persistNonStreamingResult(
            result,
            preparedErrorOutput?.deferredItem
              ? { additionalRunItems: [preparedErrorOutput.deferredItem] }
              : undefined,
          );
        } catch (error) {
          state._outputGuardrailResults.splice(outputGuardrailResultStart);
          commitDeferredRunErrorItemAfterPartialPersistence(
            state,
            preparedErrorOutput,
          );
          throw error;
        }
        if (preparedErrorOutput?.deferredItem) {
          state._generatedItems.push(preparedErrorOutput.deferredItem);
        }
        completedResultPersisted = true;
        state._currentTurnInProgress = false;
        this.emit(
          'agent_end',
          state._context,
          state._currentAgent,
          currentStep.output,
        );
        state._currentAgent.emit(
          'agent_end',
          state._context,
          currentStep.output,
        );
        return result;
      };

      try {
        if (resumedWrite === 'publish_approvals') {
          completedResultPersisted = true;
          return completeResult(new RunResult<TContext, TAgent>(state));
        }
        resumedSessionWritePreparation = resumedWrite;
        while (true) {
          // if we don't have a current step, we treat this as a new run
          state._currentStep = state._currentStep ?? {
            type: 'next_step_run_again',
          };

          if (isAcceptedResponseCheckpoint(state)) {
            this.#captureResponseGuardrailBoundary(state, false);
            await resumeAcceptedModelResponse({
              state,
              runner: this,
              toolErrorFormatter,
              agentToolParentRunConfig,
              signal: options.signal,
              validateHandoffAgent: (handoffAgent) => {
                this.#validateModelTimeoutForAgent(handoffAgent);
              },
            });
            if (state.checkpointReason) {
              state._currentTurnInProgress = false;
              return completeResult(new RunResult<TContext, TAgent>(state));
            }
          }

          if (state._currentStep.type === 'next_step_interruption') {
            const runConfigModel =
              await this.#resolveSandboxRuntimeModelForAgent(state);
            checkCancellation(state._context);
            await prepareSandboxInterruptedTurnResume({
              startingAgent,
              state,
              sandboxRuntime,
              runConfigModel,
              toolNameCollisionPolicy: options.toolNameCollisionPolicy,
              tracingParent:
                getRunStateTurnSpanParent(state) ?? state._currentAgentSpan,
            });

            if (useTaskAndTurnSpans) {
              currentTurnSpan = ensureTurnSpan(
                currentTurnSpan,
                state._currentTurn,
                state._currentAgent.name,
                state._currentAgentSpan,
              );
              setRunStateTurnSpanParent(state, currentTurnSpan.span);
            }

            const { interruptedOutcome, approvedToolCheckpointDeferred } =
              await (async () => {
                this.#captureResponseGuardrailBoundary(state, false);
                const outcome = await resumeInterruptedTurn({
                  state,
                  runner: this,
                  toolErrorFormatter,
                  agentToolParentRunConfig,
                  signal: options.signal,
                  validateHandoffAgent: (handoffAgent) => {
                    this.#validateModelTimeoutForAgent(handoffAgent);
                  },
                  beforeResumedSideEffects: async () => {
                    if (
                      persistResult &&
                      options.session &&
                      !serverManagesConversation
                    ) {
                      resumedSessionWritePreparation =
                        await prepareResumedSessionWrite(
                          options.session,
                          state,
                        );
                    }
                    return resumedSessionWritePreparation;
                  },
                });
                const checkpointDeferred =
                  outcome.resumedSideEffects &&
                  outcome.nextStep.type === 'next_step_final_output' &&
                  this.#agentHasOutputGuardrail(state._currentAgent);
                if (outcome.resumedSideEffects) {
                  const approvedToolResult = new RunResult<TContext, TAgent>(
                    state,
                  );
                  approvedToolCheckpointRequiresLocalInputCompaction = true;
                  if (
                    persistResult &&
                    !this.#shouldDeferInterruptedSessionItems(state)
                  ) {
                    if (
                      options.session &&
                      !serverManagesConversation &&
                      !resumedSessionWritePreparation
                    ) {
                      throw new UserError(
                        'Resumed Session write preparation is missing after approved tool execution.',
                      );
                    }
                    if (checkpointDeferred) {
                      deferredApprovedToolFinalSessionWritePreparation =
                        resumedSessionWritePreparation;
                    } else if (
                      outcome.nextStep.type === 'next_step_final_output'
                    ) {
                      approvedToolFinalSessionWritePreparation =
                        resumedSessionWritePreparation;
                    }
                    if (outcome.nextStep.type !== 'next_step_final_output') {
                      await persistResult(approvedToolResult, {
                        compactionMode: 'input',
                        resumedSessionWritePreparation,
                        // Checkpoint completed siblings before surfacing the original failure.
                        deferResumedSessionWrite: Boolean(
                          outcome.resumeFailure,
                        ),
                      });
                      approvedToolCheckpointCompacted = true;
                      approvedToolCheckpointModelResponseCount =
                        approvedToolResult.rawResponses.length;
                    } else {
                      approvedToolFinalSessionWritePreparation ??=
                        checkpointDeferred
                          ? undefined
                          : resumedSessionWritePreparation;
                    }
                  }
                }
                return {
                  interruptedOutcome: outcome,
                  approvedToolCheckpointDeferred: checkpointDeferred,
                };
              })();
            if (!interruptedOutcome.resumeFailure) {
              if (options.signal?.aborted && !approvedToolCheckpointDeferred) {
                persistenceCheckpoint = new RunResult<TContext, TAgent>(state);
              }
              options.signal?.throwIfAborted();
            }

            // Don't reset counter here - resolveInterruptedTurn already adjusted it via rewind logic
            // The counter will be reset when _currentTurn is incremented (starting a new turn)

            const { shouldReturn, shouldContinue } = handleInterruptedOutcome({
              state,
              outcome: interruptedOutcome,
              setContinuingInterruptedTurn: (value) => {
                continuingInterruptedTurn = value;
              },
            });
            // Approval resolution belongs to the previous turn; any next model call
            // starts a new counted turn with its own span and usage.
            finishRunnerSpan(currentTurnSpan);
            setRunStateTurnSpanParent(state, undefined);
            currentTurnSpan = undefined;
            if (shouldReturn) {
              // we are still in an interruption, so we need to avoid an infinite loop
              return completeResult(new RunResult<TContext, TAgent>(state));
            }
            if (shouldContinue) {
              continue;
            }
          }

          if (state._currentStep.type === 'next_step_run_again') {
            this.#validateModelTimeoutForAgent(state._currentAgent);
            if (
              (approvedToolCheckpointCompacted ||
                (sessionPersistence?.tracksLiveInput && options.session)) &&
              state._currentTurnSessionHistoryTransactionSessionId === undefined
            ) {
              await prepareSessionHistoryTransactionsForRun(
                options.session,
                state,
                { serverManagesConversation: false },
              );
            }
            const wasContinuingInterruptedTurn = continuingInterruptedTurn;
            continuingInterruptedTurn = false;
            guardrailTracker = createGuardrailTracker();
            const messages = live ? await live.snapshot(state) : undefined;
            const previousTurn = state._currentTurn;
            turnPendingModelRequest = {
              currentTurn: previousTurn,
              currentTurnInProgress: state._currentTurnInProgress,
            };
            const previousPersistedCount = state._currentTurnPersistedItemCount;
            const previousGeneratedCount = state._generatedItems.length;
            const {
              checkInput,
              selectInput,
              pendingInputItems,
              pendingInputSourceItems,
            } = await prepareTurn({
              state,
              input: state._originalInput,
              generatedItems: state._generatedItems,
              isResumedState,
              preserveTurnPersistenceOnResume:
                !!live || preserveTurnPersistenceOnResume,
              continuingInterruptedTurn: wasContinuingInterruptedTurn,
              serverConversationTracker,
              checkWithLiveInput: !!messages,
              inputGuardrailDefs: this.inputGuardrailDefs,
              inputGuardrailInputFormat: this.config.inputGuardrailInputFormat,
              guardrailHandlers: {
                onParallelPromise: guardrailTracker.setPromise,
                onParallelError: guardrailTracker.setError,
                onParallelTripwire: guardrailTracker.markTripwireTriggered,
              },
              onAgentSpanReady: useTaskAndTurnSpans
                ? (turn, agentName) => {
                    currentTurnSpan = ensureTurnSpan(
                      currentTurnSpan,
                      turn,
                      agentName,
                      state._currentAgentSpan,
                    );
                    setRunStateTurnSpanParent(state, currentTurnSpan.span);
                  }
                : undefined,
              agentSpanParent: taskSpan?.span ?? invocationSpanParent,
            });
            if (
              preserveTurnPersistenceOnResume &&
              state._currentTurn > previousTurn &&
              previousPersistedCount <= previousGeneratedCount
            ) {
              // Preserve persisted offsets from a resumed run to avoid re-saving prior items.
              state._currentTurnPersistedItemCount = previousPersistedCount;
            }

            const selected = messages
              ? await this.#prepareLiveTurn(
                  state,
                  options,
                  {
                    messages,
                    afterAnswer: !!followup,
                    checkStaged: checkInput,
                    sources: pendingInputSourceItems,
                    pending: pendingInputItems,
                  },
                  followup,
                  undefined,
                )
              : undefined;
            if (messages && !selected) {
              rollbackUnstartedTurn(state, turnPendingModelRequest);
              if (followup) {
                state._currentStep = followup.step;
                // The accepted answer already ran Session compaction.
                completedResultPersisted = true;
              }
              options.signal?.throwIfAborted();
              return completeResult(new RunResult(state));
            }
            followup = undefined;
            const { turnInput, replayedRetainedUsers, selectedPending } =
              selectInput(live?.deferred ? [] : pendingInputItems);
            if (!live || live.start(state))
              this.#emitAgentStart(state, turnInput);
            const sessionPreparedTurnInput = [...turnInput];
            checkCancellation(state._context);
            const runConfigModel =
              await this.#resolveSandboxRuntimeModelForAgent(state, selected);
            checkCancellation(state._context);
            const preparedSandboxAgent = await sandboxRuntime.prepareAgent({
              signal: cooperativeSignal(state._context),
              currentAgent: state._currentAgent,
              turnInput,
              runConfigModel,
              tracingParent: currentTurnSpan?.span ?? state._currentAgentSpan,
            });
            sessionPersistence?.setPreparedTurnItems(
              sessionPreparedTurnInput,
              preparedSandboxAgent.turnInput,
            );
            const processedPendingInputItems =
              mapPendingInputAfterContextProcessing(
                selectedPending,
                sessionPreparedTurnInput,
                preparedSandboxAgent.turnInput,
              );
            checkCancellation(state._context);
            const artifacts = await prepareAgentArtifacts(
              state,
              preparedSandboxAgent.executionAgent,
              options.toolNameCollisionPolicy,
            );
            checkCancellation(state._context);
            const preparedCall = await this.#prepareModelCall(
              state,
              preparedSandboxAgent.executionAgent,
              options,
              artifacts,
              preparedSandboxAgent.turnInput,
              guardrailTracker,
              serverConversationTracker,
              sessionPersistence,
              undefined,
              selected,
            );

            await guardrailTracker.throwIfError();

            if (state.checkpointReason)
              await checkCheckpointInput(
                state,
                pendingInputSourceItems,
                guardrailTracker,
              );
            const requiresPendingInputAdmissionCheckpoint =
              pendingInputItems.length > 0 ||
              (!serverConversationTracker && hasUnpersistedRunInput(state));
            if (
              requiresPendingInputAdmissionCheckpoint ||
              preparedCall.modelRequestInternal.guardedHandoff
            ) {
              options.signal?.throwIfAborted();
            }
            const admittedPendingInput = selectPendingInputForAdmission(
              state,
              processedPendingInputItems,
              preparedCall,
              live?.outstanding,
            );
            // Without a durable owner, keep the original pending occurrences
            // through preparation and interruption. Only commit the winning selection.
            const commitOnResponse =
              live?.outstanding.size &&
              !options.session &&
              !serverConversationTracker;
            const commitSelected = () =>
              commitPendingInput(
                state,
                pendingInputItems,
                admittedPendingInput,
                pendingInputSourceItems,
              );
            let localPendingInputCommitted = false;
            const commitLocalPendingInput = async () => {
              if (
                serverConversationTracker ||
                commitOnResponse ||
                localPendingInputCommitted
              ) {
                return;
              }
              localPendingInputCommitted = true;
              commitSelected();
              const snapshot = sessionPersistence?.tracksLiveInput
                ? sessionPersistence.getPendingInput(
                    state,
                    processedPendingInputItems,
                  )
                : undefined;
              if (hasUnpersistedRunInput(state) || snapshot?.following?.size) {
                const checkpoint = new RunResult<TContext, TAgent>(state);
                if (snapshot && persistResult && options.session) {
                  // Include the original task if a tool ran before the first answer.
                  await persistResult(checkpoint, {
                    runCompaction: false,
                    liveAdmission: {
                      snapshot,
                      beforeWrite: () => options.signal?.throwIfAborted(),
                      onUncertain: () =>
                        live?.markUncertain(admittedPendingInput),
                    },
                  });
                  live?.acknowledge(admittedPendingInput, true);
                } else {
                  await saveToSession(options.session, undefined, checkpoint, {
                    runCompaction: false,
                  });
                }
              }
              if (
                requiresPendingInputAdmissionCheckpoint ||
                snapshot?.following?.size
              ) {
                options.signal?.throwIfAborted();
              }
            };
            const deferLocalPendingInputAdmission =
              !serverConversationTracker &&
              pendingInputItems.length > 0 &&
              guardrailTracker.pending;
            if (!deferLocalPendingInputAdmission) {
              await commitLocalPendingInput();
            }

            const modelRequest: ModelRequest = {
              systemInstructions: preparedCall.modelInput.instructions,
              prompt: preparedCall.prompt,
              // Explicit agent/run config models should take precedence over prompt defaults.
              ...(preparedCall.explicitlyModelSet
                ? { overridePromptModel: true }
                : {}),
              input: preparedCall.modelInput.input,
              previousResponseId: preparedCall.previousResponseId,
              conversationId: preparedCall.conversationId,
              modelSettings: preparedCall.modelSettings,
              _internal: preparedCall.modelRequestInternal,
              tools: preparedCall.serializedTools,
              toolsExplicitlyProvided: preparedCall.toolsExplicitlyProvided,
              outputType: convertAgentOutputTypeToSerializable(
                state._currentAgent.outputType,
              ),
              handoffs: preparedCall.serializedHandoffs,
              tracing: getTracing(
                this.config.tracingDisabled,
                this.config.traceIncludeSensitiveData,
              ),
              signal: options.signal,
            };
            let serverInputMarked = false;
            const markServerInputAccepted = (responseAvailable = true) => {
              if (serverInputMarked || !serverConversationTracker) {
                return;
              }
              serverConversationTracker.markInputAsSent(
                preparedCall.filterApplied
                  ? preparedCall.sourceItems
                  : preparedCall.turnInput,
                {
                  filterApplied: preparedCall.filterApplied,
                  allTurnItems: preparedCall.turnInput,
                },
              );
              commitSelected();
              if (pendingInputItems.length > 0) {
                if (admittedPendingInput.length > 0) {
                  serverConversationTracker.markInputAsSent(
                    admittedPendingInput.map((item) => item.rawItem),
                  );
                }
              }
              if (pendingInputItems.length > 0 || !responseAvailable) {
                if (!responseAvailable) {
                  state._lastTurnResponse = undefined;
                }
                checkpointAcceptedInput(state);
              }
              live?.acknowledge(admittedPendingInput);
              serverInputMarked = true;
            };
            const completeCompactionExchange = prepareSessionCompactionExchange(
              options.session,
              state,
              preparedCall.modelInput.input,
              replayedRetainedUsers,
            );
            const modelCall = trackModelCall(
              state._currentAgentSpan,
              state.usage,
              recordUsage,
            );
            checkCancellation(state._context);
            let primaryFailure: { error: unknown } | undefined;
            const steering = live?.steering;
            if (steering)
              await steering.connect(preparedCall.model, modelRequest);
            // A parallel check can veto dispatch during the remote read. The
            // synchronous start notification can itself steer the request.
            const skipStart =
              steering &&
              (steering.interrupted || !guardrailTracker.canRetry());
            if (
              !skipStart &&
              ((steering && options.signal?.aborted) ||
                !modelCall.start(options.signal))
            ) {
              await steering?.close();
              options.signal?.throwIfAborted();
            }
            if (skipStart || steering?.interrupted) {
              await steering?.close();
              await guardrailTracker.awaitCompletion();
              rollbackUnstartedTurn(state, turnPendingModelRequest);
              turnPendingModelRequest = undefined;
              continue;
            }
            prepareDispatch(preparedCall.model, modelRequest, state, () => {
              if (!turnPendingModelRequest) return;
              turnPendingModelRequest = undefined;
              traceSkills(
                state,
                state._currentAgent,
                modelRequest,
                currentTurnSpan?.span.spanData,
              );
            });
            try {
              const pendingModelResponse = getResponseWithRetry(
                preparedCall.model,
                modelRequest,
                {
                  steering,
                  onModelFailureUsage: modelCall.record,
                  canRetry: guardrailTracker.canRetry,
                  ...(serverConversationTracker
                    ? {
                        onPossiblyAcceptedRequestFailure: () => {
                          if (!turnPendingModelRequest)
                            markServerInputAccepted(false);
                        },
                      }
                    : {}),
                },
              );
              if (deferLocalPendingInputAdmission) {
                const modelResponseOutcome = pendingModelResponse.then(
                  (response) => ({ status: 'fulfilled' as const, response }),
                  (error: unknown) => ({ status: 'rejected' as const, error }),
                );
                try {
                  await guardrailTracker.awaitCompletion();
                  await commitLocalPendingInput();
                } catch (error) {
                  // The request already started in parallel, so drain it before
                  // surfacing a guardrail or persistence failure.
                  await modelResponseOutcome;
                  throw error;
                }
                const outcome = await modelResponseOutcome;
                if (outcome.status === 'rejected') {
                  throw outcome.error;
                }
                state._lastTurnResponse = outcome.response;
              } else {
                state._lastTurnResponse = await pendingModelResponse;
              }
              steering?.retire();
              if (commitOnResponse) commitSelected();
              live?.acknowledge(admittedPendingInput);
              if (serverConversationTracker) {
                markServerInputAccepted();
              }
              modelCall.record(state._lastTurnResponse.usage);
              state._lastTurnResponse = recordDecision(
                this,
                state,
                modelRequest,
                state._lastTurnResponse,
              );
              completeCompactionExchange(
                state._lastTurnResponse.output,
                state._lastTurnResponse.responseId,
              );
              state._modelResponses.push(state._lastTurnResponse);
            } catch (error) {
              if (!steering?.wasInterrupted(error)) {
                primaryFailure = { error };
                throw error;
              }
              await guardrailTracker.awaitCompletion();
              currentTurnSpan = restartSteeredTurn(
                state,
                turnPendingModelRequest,
                currentTurnSpan,
              );
              turnPendingModelRequest = undefined;
              continue;
            } finally {
              modelCall.finish();
              if (steering) await steering.close(primaryFailure);
            }
            state._noActiveAgentRun = false;

            // After each turn record the items echoed by the server so future requests only
            // include the incremental inputs that have not yet been acknowledged.
            serverConversationTracker?.trackServerItems(
              state._lastTurnResponse,
            );
            if (serverConversationTracker) {
              state.setConversationContext(
                serverConversationTracker.conversationId,
                serverConversationTracker.previousResponseId,
              );
            }

            if (live?.remote) await flushRemoteResponse(live.remote, state);
            if (!isAcceptedResponseCheckpoint(state))
              checkCancellation(state._context);
            const processedResponse = await processModelResponseAsync(
              state._lastTurnResponse,
              state._currentAgent,
              preparedCall.tools,
              preparedCall.handoffs,
              state,
              // Loading authority retains the agent ownership lost in model input.
              [
                ...(Array.isArray(state._originalInput)
                  ? state._originalInput
                  : []),
                ...state._generatedItems,
              ],
              options.toolNotFoundBehavior,
              {
                allowPromptSuppliedTools: preparedCall.allowPromptSuppliedTools,
                beforeClientToolSearch: () => {
                  checkCancellation(state._context);
                  preflightModelResponseToolInvocations(
                    state._currentAgent,
                    state,
                    state._lastTurnResponse!,
                    preparedCall.tools,
                    preparedCall.handoffs,
                    this,
                    options.signal,
                  );
                },
              },
            );

            serverConversationTracker?.trackServerItems(
              state._lastTurnResponse,
              processedResponse.newItems,
            );
            state._lastProcessedResponse = processedResponse;
            trackDeferredToolRecovery(
              state,
              state._currentAgent,
              processedResponse,
            );
            const suppressedToolCalls = preflightToolInvocations(
              state._currentAgent,
              state,
              processedResponse,
            );

            await guardrailTracker.awaitCompletion();

            checkCancellation(state._context);
            markAcceptedResponseProcessingStarted(
              state,
              pendingInputItems.length > 0 && admittedPendingInput.length === 0,
            );

            this.#captureResponseGuardrailBoundary(state, true);
            const turnResult = await resolveTurnAfterModelResponse(
              state._currentAgent,
              state._originalInput,
              state._generatedItems,
              state._lastTurnResponse!,
              state._lastProcessedResponse!,
              this,
              state,
              toolErrorFormatter,
              agentToolParentRunConfig,
              options.errorHandlers,
              options.signal,
              suppressedToolCalls,
              attemptedRunErrorHandlers,
              (handoffAgent) =>
                this.#validateModelTimeoutForAgent(handoffAgent),
            );

            if (turnResult.nextStep.type === 'next_step_handoff') {
              this.#validateModelTimeoutForAgent(turnResult.nextStep.newAgent);
            }
            applyTurnResult({
              state,
              turnResult,
              agent: state._currentAgent,
              session: serverManagesConversation ? undefined : options.session,
              toolsUsed: state._lastProcessedResponse?.toolsUsed ?? [],
              resetTurnPersistence: !isResumedState && !options.inputQueue,
            });
            const mixedWrite = getMixedTurnSessionWrite(
              resumedSessionWritePreparation,
              turnResult,
              this.#agentHasOutputGuardrail(state._currentAgent),
            );
            if (mixedWrite) {
              const result = new RunResult<TContext, TAgent>(state);
              await persistNonStreamingResult(result, mixedWrite);
              completedResultPersisted = true;
              options.signal?.throwIfAborted();
              return completeResult(result);
            }
            if (options.signal?.aborted) {
              const guardedFinalOutput =
                turnResult.nextStep.type === 'next_step_final_output' &&
                this.#agentHasOutputGuardrail(state._currentAgent);
              if (guardedFinalOutput && !isResumedState) {
                // Ordinary callers cannot recover the runner-owned state from
                // the original abort reason. Keep a replay-safe completion
                // record without publishing the unchecked tool output.
                redactCancelledResponseToolOutputs(
                  state,
                  'Tool output discarded because the run was cancelled before output validation.',
                );
                cancelledOutputRedacted = true;
              }
              if (!guardedFinalOutput || cancelledOutputRedacted) {
                persistenceCheckpoint = new RunResult<TContext, TAgent>(state);
              }
              // Caller-owned RunState retains the candidate for validation on resume.
            }
            options.signal?.throwIfAborted();
            if (turnResult.nextStep.type !== 'next_step_final_output') {
              finishRunnerSpan(currentTurnSpan);
              setRunStateTurnSpanParent(state, undefined);
              currentTurnSpan = undefined;
            }
          }

          const currentStep = state._currentStep as NextStep | undefined;
          if (!currentStep) {
            logger.debug('Running next loop');
            continue;
          }

          switch (currentStep.type) {
            case 'next_step_final_output': {
              if (options.signal?.aborted) {
                releaseProvisionalSessionHistoryTransactionBinding(
                  state,
                  provisionalSessionHistoryTransactionSessionId,
                  provisionalSessionHistoryTransactionInputItems,
                );
              }
              options.signal?.throwIfAborted();
              const answer = await finalizeCurrentOutput();
              followup = live && (await this.#followup(state, options));
              if (!followup) return completeResult(answer);
              completedResultPersisted = false;
              continue;
            }
            case 'next_step_handoff':
              this.#validateModelTimeoutForAgent(currentStep.newAgent);
              state.setCurrentAgent(currentStep.newAgent as TAgent);
              if (state._currentAgentSpan) {
                state._currentAgentSpan.end();
                resetCurrentSpan();
                state.setCurrentAgentSpan(undefined);
              }
              state._noActiveAgentRun = true;
              state._currentTurnInProgress = false;

              // We've processed the handoff, so we need to run the loop again.
              state._currentStep = { type: 'next_step_run_again' };
              break;
            case 'next_step_interruption':
              // Interrupted. Don't run any guardrails.
              return completeResult(new RunResult<TContext, TAgent>(state));
            case 'next_step_run_again':
              state._currentTurnInProgress = false;
              if (currentStep.checkpointReason)
                return completeResult(new RunResult<TContext, TAgent>(state));
              logger.debug('Running next loop');
              break;
            default:
              logger.debug('Running next loop');
          }
        }
      } catch (caughtError) {
        if (guardrailTracker.pending) {
          await guardrailTracker.awaitCompletion({ suppressErrors: true });
        }
        const err = guardrailTracker.failed
          ? guardrailTracker.error
          : caughtError;
        if (guardrailTracker.failed) {
          invalidateAcceptedResponseReplayEvidence(state);
        }
        const restoredPendingTurn = rollbackUnstartedTurn(
          state,
          turnPendingModelRequest,
        );
        turnPendingModelRequest = undefined;
        if (!restoredPendingTurn) {
          state._currentTurnInProgress = false;
        }
        attachRunStateToError(err, state);
        releaseUnusedSessionHistoryTransactionBinding(state);
        const errorHandled =
          cooperativeSignal(state._context)?.aborted ||
          state._pendingSessionWrite
            ? undefined
            : await prepareRunErrorFinalOutput({
                error: err,
                state,
                errorHandlers: options.errorHandlers,
                responseAccepted: isAcceptedResponseCheckpoint(state),
                attemptedErrors: attemptedRunErrorHandlers,
              }).catch((handlerError: unknown) => {
                // Rethrowing the original limit also declines the fallback.
                if (
                  handlerError === err &&
                  err instanceof MaxTurnsExceededError
                ) {
                  return undefined;
                }
                recordNonStreamingError(handlerError);
                throw handlerError;
              });
        if (errorHandled) {
          try {
            return completeResult(await finalizeCurrentOutput(errorHandled));
          } catch (finalizationError) {
            recordNonStreamingError(finalizationError);
            throw finalizationError;
          }
        }
        // Only the current run's limit proves that the previous turn finished.
        if (
          persistResult &&
          err instanceof MaxTurnsExceededError &&
          err.state === state
        ) {
          const result = new RunResult(state);
          if (shouldPersistStoppedToolTurn(result, sessionPersistence)) {
            try {
              await persistNonStreamingResult(result, {
                runCompaction: false,
                recoverStoppedWrite: true,
              });
            } catch {
              // Keep the limit error and its live state for write reconciliation.
              logger.debug(
                'Failed to persist completed tool turns at the turn limit.',
              );
            }
          }
        }
        recordNonStreamingError(err);
        throw err;
      } finally {
        finishRunnerSpan(currentTurnSpan);
        setRunStateTurnSpanParent(state, undefined);
        const preserveSandboxSessions =
          !!state.checkpointReason ||
          state._currentStep?.type === 'next_step_interruption';
        const persistPendingResult = async (
          persistenceOptions?: SessionPersistenceOptions,
        ) => {
          const resultToPersist = completedResult ?? persistenceCheckpoint;
          if (resultToPersist && !completedResultPersisted) {
            try {
              await persistNonStreamingResult(
                resultToPersist,
                // The current response is already redacted; append the full
                // suffix so earlier completed turns remain replayable.
                cancelledOutputRedacted
                  ? { runCompaction: false }
                  : persistenceOptions,
              );
            } catch (error) {
              setRunnerSpanError(
                taskSpan,
                error,
                this.config.traceIncludeSensitiveData,
              );
              if (
                state._isCheckpointWrite &&
                (state._pendingSessionWrite || hasPendingStreamInput(state))
              ) {
                const failure = new SystemError(
                  'Unable to persist model checkpoint.',
                  state,
                );
                Object.defineProperty(failure, 'cause', { value: error });
                await Promise.reject(failure);
              }
              await Promise.reject(error);
            }
          }
        };
        // A conflict also needs recovery and cleanup error handling when
        // the caller no longer specifies a destination ID.
        const guardSnapshots =
          sandboxRuntime.hasSnapshotToProtect() ||
          ChildCheckpointError.isSandboxConflict(runError);
        snapshotPublication = guardSnapshots
          ? createSnapshotPublication({
              state,
              completed: !!completedResult,
              failure: completedResult ? undefined : { error: runError },
              // The caller retains the input state even on a plain model error.
              callerHasState:
                (isResumedState && !nestedRunners.has(this)) ||
                attemptedRunErrorHandlers.size > 0,
              signal: options.signal,
              persistSession:
                completedResult && !completedResultPersisted && persistResult
                  ? persistPendingResult
                  : undefined,
            })
          : undefined;
        try {
          try {
            await finalizeSandboxRuntime({
              state: state as RunState<
                TContext,
                Agent<TContext, AgentOutputType>
              >,
              sandboxRuntime,
              preserveSessionsForInterruption: preserveSandboxSessions,
              finishAgentSpanForInterruption:
                Boolean(taskSpan) || runError !== undefined,
              runError,
              snapshotPublication,
              groupId: this.config.groupId,
              memoryContext: sandboxMemoryRunContext,
              runAgent: async (agent, input, runOptions) =>
                await this.run(agent, input, runOptions),
              tracingParent:
                taskSpan?.span ??
                state._currentAgentSpan ??
                invocationSpanParent,
            });
          } catch (error) {
            if (snapshotPublication?.failure) {
              await Promise.reject(
                new SandboxRunCleanupError(
                  snapshotPublication.failure.error,
                  error,
                ),
              );
            } else {
              setRunnerSpanError(
                taskSpan,
                error,
                this.config.traceIncludeSensitiveData,
              );
              await Promise.reject(error);
            }
          }
          if (completedResult && snapshotPublication?.failure)
            await Promise.reject(snapshotPublication.failure.error);
          if (!snapshotPublication?.afterCleanup) await persistPendingResult();
        } finally {
          finishRunnerSpan(taskSpan);
        }
      }
    });
    checkNonStreamingCancellation(runResult.state, snapshotPublication);
    return runResult;
  }

  /**
   * @internal
   */
  async #runStreamLoop<
    TContext,
    TAgent extends Agent<TContext, AgentOutputType>,
  >(
    result: StreamedRunResult<TContext, TAgent>,
    startingAgent: TAgent,
    sandboxRuntime: SandboxRuntimeManager<TContext>,
    options: StreamRunOptions<TContext, TAgent>,
    isResumedState: boolean,
    ensureStreamInputPersisted?: (
      state: RunState<TContext, TAgent>,
    ) => Promise<void>,
    sessionPersistence?: SessionPersistenceTracker,
    preserveTurnPersistenceOnResume?: boolean,
    provisionalSessionHistoryTransactionSessionId?: string,
    provisionalSessionHistoryTransactionInputItems?: AgentInputItem[],
    sandboxMemoryRunContext?: SandboxMemoryPersistenceContext,
    taskSpan?: RunnerSpanLifecycle<TaskSpanData>,
    invocationSpanParent?: Span<any> | Trace,
    resumedWrite?: ResumedSessionWrite,
  ): Promise<void> {
    const resolvedReasoningItemIdPolicy =
      options.reasoningItemIdPolicy ??
      (isResumedState ? result.state._reasoningItemIdPolicy : undefined) ??
      this.config.reasoningItemIdPolicy;
    result.state.setReasoningItemIdPolicy(resolvedReasoningItemIdPolicy);
    const resolvedConversationId =
      options.conversationId ?? result.state._conversationId;
    const resolvedPreviousResponseId =
      options.previousResponseId ?? result.state._previousResponseId;
    const serverManagesConversation =
      Boolean(resolvedConversationId) || Boolean(resolvedPreviousResponseId);
    assertPendingInputServerOwnership(
      result.state,
      resolvedConversationId,
      resolvedPreviousResponseId,
    );
    const serverConversationTracker = serverManagesConversation
      ? new ServerConversationTracker({
          conversationId: resolvedConversationId,
          previousResponseId: resolvedPreviousResponseId,
          reasoningItemIdPolicy: resolvedReasoningItemIdPolicy,
        })
      : undefined;
    if (serverConversationTracker) {
      result.state.setConversationContext(
        serverConversationTracker.conversationId,
        serverConversationTracker.previousResponseId,
      );
    }

    let sentInputToModel = false;
    let unarchivedFunctionResult = false;
    let streamInputPersisted = false;
    const recordInputFailure = (error: unknown) =>
      result._recordFailure(error, 'input_guardrail');
    let guardrailTracker = createGuardrailTracker();
    const awaitInputGuardrails = async () => {
      await guardrailTracker.awaitCompletion();
      if (guardrailTracker.failed) {
        throw guardrailTracker.error;
      }
    };

    if (serverConversationTracker && isResumedState) {
      primeServerConversation(result.state, serverConversationTracker);
    }
    const toolErrorFormatter =
      options.toolErrorFormatter ?? this.config.toolErrorFormatter;
    const outputGuardrailBlockedMessage =
      options.outputGuardrailBlockedMessage === undefined
        ? this.config.outputGuardrailBlockedMessage
        : options.outputGuardrailBlockedMessage;
    const agentToolParentRunConfig = this.#getAgentToolParentRunConfig(
      options,
      sandboxRuntime,
    );
    const useTaskAndTurnSpans =
      !this.config.tracingDisabled && includeTaskAndTurnSpans(options.tracing);
    // Tracks when we resume an approval interruption so the next run-again step stays in the same turn.
    let continuingInterruptedTurn = false;
    let resumedSessionWritePreparation:
      ResumedSessionWritePreparation | undefined;
    const live = activeInput(options.inputQueue);
    let followup: Followup | undefined;
    let runFailure: { error: unknown } | undefined;
    let modelStreamAborted = false;
    let pendingApprovalWrite: (() => Promise<void>) | undefined;
    const attemptedRunErrorHandlers = new Set<object>();
    let suppressStreamInputPersistence = false;
    const resumedStateHasPersistedToolOutput =
      isResumedState && hasPersistedToolOutput(result.state);
    let approvedToolCheckpointCompacted =
      result.state._currentTurnSessionWriteCompactedItemCount ===
        result.state._currentTurnPersistedItemCount ||
      (resumedStateHasPersistedToolOutput &&
        !hasPendingApprovedToolInputCompaction(result.state));
    let approvedToolCheckpointRequiresLocalInputCompaction =
      resumedStateHasPersistedToolOutput;
    let approvedToolCheckpointModelResponseCount = result.rawResponses.length;
    let approvedToolFinalSessionWritePreparation:
      ResumedSessionWritePreparation | undefined;
    let deferredApprovedToolFinalSessionWritePreparation:
      ResumedSessionWritePreparation | undefined;
    let currentTurnSpan: ReturnType<typeof startTurnSpan> | undefined;
    let turnPendingModelRequest: TurnPreparationSnapshot | undefined;
    let commitDeferredLocalPendingInput: (() => Promise<void>) | undefined;
    const parentUsageRecorder = getRunnerParentUsageRecorder(this);
    const recordUsage = (usage: Usage) => {
      recordRunnerSpanUsage(taskSpan, usage);
      recordRunnerSpanUsage(currentTurnSpan, usage);
      parentUsageRecorder?.(usage);
    };
    setRunStateUsageRecorder(result.state, recordUsage);
    const saveStreamResultWithCompactionOwnership = async (
      overrideOptions?: SessionPersistenceOptions,
    ) => {
      // A pause holds progress. On resume, checked input and its ordered
      // context must be written together before the next model request.
      if (
        !overrideOptions?.liveAdmission &&
        this.#shouldDeferInterruptedSessionItems(result.state)
      ) {
        return;
      }
      const hasUnpersistedItems =
        result.newItems.length > result.state._currentTurnPersistedItemCount ||
        (overrideOptions?.additionalRunItems?.length ?? 0) > 0;
      const modelResponseAdvanced =
        result.rawResponses.length > approvedToolCheckpointModelResponseCount;
      const compactionOptions =
        approvedToolCheckpointRequiresLocalInputCompaction
          ? approvedToolCheckpointCompacted &&
            !hasUnpersistedItems &&
            !modelResponseAdvanced
            ? { runCompaction: false }
            : { compactionMode: 'input' as const }
          : undefined;
      const persistenceOptions = {
        ...compactionOptions,
        ...overrideOptions,
      };
      const finalSessionWritePreparation =
        approvedToolFinalSessionWritePreparation;
      const pendingInput =
        persistenceOptions.liveAdmission?.snapshot ??
        (streamInputPersisted && !sessionPersistence?.tracksLiveInput
          ? undefined
          : sessionPersistence?.getPendingInput(result.state));
      // A Session can commit before rejecting. Live admissions signal dispatch
      // after preparation, so cleanup retains the task until that point.
      if (!persistenceOptions.liveAdmission) streamInputPersisted = true;
      await saveStreamResultToSession(
        options.session,
        result,
        {
          ...persistenceOptions,
          inputReceipt: pendingInput?.inputReceipt,
          resumedSessionWritePreparation:
            finalSessionWritePreparation ??
            persistenceOptions.resumedSessionWritePreparation,
        },
        pendingInput?.items,
      );
      streamInputPersisted = true;
      if (finalSessionWritePreparation) {
        approvedToolFinalSessionWritePreparation = undefined;
        if (persistenceOptions.deferResumedSessionWrite !== true) {
          approvedToolCheckpointCompacted = true;
          approvedToolCheckpointModelResponseCount = result.rawResponses.length;
        }
      }
    };
    const activateDeferredApprovedToolFinalSessionWrite = () => {
      const preparation = deferredApprovedToolFinalSessionWritePreparation;
      if (!preparation) {
        return;
      }
      if (
        result.state._pendingSessionHistoryTransaction !== undefined ||
        result.state._currentTurnDeferredSessionItemIndexes.size > 0 ||
        result.state._currentTurnBlockedSessionStartIndex !== undefined
      ) {
        deferredApprovedToolFinalSessionWritePreparation = undefined;
        return;
      }
      if (!options.session || serverManagesConversation) {
        throw new UserError(
          'Resumed Session write preparation has no ordinary Session owner.',
        );
      }
      deferredApprovedToolFinalSessionWritePreparation = undefined;
      approvedToolFinalSessionWritePreparation = preparation;
    };
    const recordStreamingError = (error: unknown) => {
      if (result.state._currentAgentSpan) {
        result.state._currentAgentSpan.setError({
          message: 'Error in agent run',
          data: {
            error: getRunnerSpanErrorDetails(
              error,
              this.config.traceIncludeSensitiveData,
            ),
          },
        });
      }
      setRunnerSpanError(
        currentTurnSpan,
        error,
        this.config.traceIncludeSensitiveData,
      );
      setRunnerSpanError(
        taskSpan,
        error,
        this.config.traceIncludeSensitiveData,
      );
      runFailure = { error };
    };
    const finalizeStreamOutput = async (
      preparedErrorOutput?: PreparedRunErrorFinalOutput,
    ): Promise<void> => {
      const currentStep = result.state._currentStep;
      if (currentStep?.type !== 'next_step_final_output') {
        throw new ModelBehaviorError(
          'Expected a final output step while finalizing the run.',
          result.state,
        );
      }
      markAcceptedResponseFinalizationStarted(result.state);
      result._hideFinalOutput();
      normalizeSerializedOutputGuardrailBlockedMessage(result.state);
      const resolveBlockedMessage = createOutputGuardrailBlockedMessageResolver(
        outputGuardrailBlockedMessage,
        result.state,
      );
      const outputGuardrailResultStart =
        result.state._outputGuardrailResults.length;
      let outputGuardrailBlocked = false;
      try {
        await finalizeOutputGuardrails({
          state: result.state,
          runnerOutputGuardrails: this.outputGuardrailDefs,
          onGuardrailFailure: (error) =>
            result._recordFailure(error, 'output_guardrail'),
          output: currentStep.output,
          redactedOutput: OUTPUT_GUARDRAIL_BLOCKED_TOOL_OUTPUT,
          guardedTerminalToolOutput: hasTerminalToolOutputSource(result.state),
          signal: options.signal,
          sanitizeRejectedOutput: (...args) =>
            sanitizeBlockedTerminalToolOutput(
              ...args,
              resolveBlockedMessage,
              options.signal,
              () => {
                outputGuardrailBlocked = true;
              },
            ),
          persistBlockedOutput: !serverManagesConversation
            ? async () =>
                saveStreamResultWithCompactionOwnership({
                  outputBlocked: true,
                })
            : undefined,
          persistUnblockedFailure: !serverManagesConversation
            ? async () => {
                activateDeferredApprovedToolFinalSessionWrite();
                await saveStreamResultWithCompactionOwnership();
              }
            : undefined,
          onBlockedOutput: () => {
            outputGuardrailBlocked = true;
          },
          releaseBlockedOutputPersistence:
            releaseUnusedSessionHistoryTransactionBinding,
        });
      } catch (error) {
        if (
          !outputGuardrailBlocked &&
          (deferredApprovedToolFinalSessionWritePreparation !== undefined ||
            result.state._pendingSessionWrite !== undefined ||
            approvedToolCheckpointCompacted)
        ) {
          result.state._outputGuardrailResults.splice(
            outputGuardrailResultStart,
          );
          if (
            deferredApprovedToolFinalSessionWritePreparation !== undefined &&
            result.state._pendingSessionWrite === undefined
          ) {
            try {
              activateDeferredApprovedToolFinalSessionWrite();
              await saveStreamResultWithCompactionOwnership({
                deferResumedSessionWrite: true,
              });
            } catch (checkpointError) {
              if (result.state._pendingSessionWrite === undefined) {
                throw checkpointError;
              }
            }
          }
        }
        throw error;
      }
      if (
        result.state._serializedCurrentStep === currentStep &&
        hasRetainableBlockedOutputEffect(result.state)
      ) {
        releaseProvisionalSessionHistoryTransactionBinding(
          result.state,
          provisionalSessionHistoryTransactionSessionId,
          provisionalSessionHistoryTransactionInputItems,
        );
        throw new UserError(
          'Accepted final output cannot be resumed directly from serialized terminal state. Start a new run from persisted session history.',
        );
      }
      activateDeferredApprovedToolFinalSessionWrite();
      finishRunnerSpan(currentTurnSpan);
      setRunStateTurnSpanParent(result.state, undefined);
      currentTurnSpan = undefined;
      result.state._currentTurnInProgress = false;
      // Guardrails must succeed before persisting session memory to avoid storing blocked outputs.
      if (!serverManagesConversation) {
        try {
          await saveStreamResultWithCompactionOwnership(
            preparedErrorOutput?.deferredItem
              ? { additionalRunItems: [preparedErrorOutput.deferredItem] }
              : undefined,
          );
        } catch (error) {
          result.state._outputGuardrailResults.splice(
            outputGuardrailResultStart,
          );
          const itemCommitted =
            commitDeferredRunErrorItemAfterPartialPersistence(
              result.state,
              preparedErrorOutput,
            );
          if (itemCommitted && preparedErrorOutput?.deferredItem) {
            streamStepItemsToRunResult(result, [
              preparedErrorOutput.deferredItem,
            ]);
            if (live || sandboxRuntime.hasSnapshotToProtect()) {
              // Let queue release and mandatory sandbox cleanup settle first.
              result._preserveQueuedItemsOnError();
              throw error;
            }
            recordStreamingError(error);
            result._raiseError(error, { preserveQueuedItems: true });
            return;
          }
          throw error;
        }
      }
      if (preparedErrorOutput?.deferredItem) {
        result.state._generatedItems.push(preparedErrorOutput.deferredItem);
      }
      if (preparedErrorOutput?.deferredItem) {
        streamStepItemsToRunResult(result, [preparedErrorOutput.deferredItem]);
        result._preserveQueuedItemsOnError();
      }
      if (!live || preparedErrorOutput) result._revealFinalOutput();
      this.emit(
        'agent_end',
        result.state._context,
        result.state._currentAgent,
        currentStep.output,
      );
      result.state._currentAgent.emit(
        'agent_end',
        result.state._context,
        currentStep.output,
      );
    };

    try {
      if (resumedWrite === 'publish_approvals') {
        streamStepItemsToRunResult(result, result.state.getInterruptions());
        return;
      }
      resumedSessionWritePreparation = resumedWrite;
      while (true) {
        // Let the current action batch settle, but never start new work after
        // cancellation once a turn has already begun. Preserve the existing
        // first-request behavior for an initially aborted stream.
        if (
          result.cancelled &&
          (result.state._currentTurn > 0 ||
            result.state._currentStep?.type === 'next_step_final_output')
        ) {
          if (result.state._currentStep?.type === 'next_step_final_output') {
            releaseProvisionalSessionHistoryTransactionBinding(
              result.state,
              provisionalSessionHistoryTransactionSessionId,
              provisionalSessionHistoryTransactionInputItems,
            );
          }
          return;
        }

        const currentAgent = result.state._currentAgent;

        result.state._currentStep = result.state._currentStep ?? {
          type: 'next_step_run_again',
        };

        if (isAcceptedResponseCheckpoint(result.state)) {
          this.#captureResponseGuardrailBoundary(result.state, false);
          await resumeAcceptedModelResponse({
            state: result.state,
            runner: this,
            toolErrorFormatter,
            agentToolParentRunConfig,
            signal: options.signal,
            validateHandoffAgent: (handoffAgent) => {
              this.#validateModelTimeoutForAgent(handoffAgent);
            },
            onStepItems: (turnResult) => {
              addStepToRunResult(result, turnResult);
            },
          });
          if (result.state.checkpointReason) {
            result.state._currentTurnInProgress = false;
            if (!serverManagesConversation)
              await saveStreamResultWithCompactionOwnership();
            return;
          }
        }

        if (result.state._currentStep.type === 'next_step_interruption') {
          await prepareSandboxInterruptedTurnResume({
            startingAgent,
            state: result.state,
            sandboxRuntime,
            runConfigModel: await this.#resolveSandboxRuntimeModelForAgent(
              result.state,
            ),
            toolNameCollisionPolicy: options.toolNameCollisionPolicy,
            tracingParent:
              getRunStateTurnSpanParent(result.state) ??
              result.state._currentAgentSpan,
          });

          if (useTaskAndTurnSpans) {
            currentTurnSpan = ensureTurnSpan(
              currentTurnSpan,
              result.state._currentTurn,
              result.state._currentAgent.name,
              result.state._currentAgentSpan,
            );
            setRunStateTurnSpanParent(result.state, currentTurnSpan.span);
          }

          const interruptedOutcome = await (async () => {
            this.#captureResponseGuardrailBoundary(result.state, false);
            const outcome = await resumeInterruptedTurn({
              state: result.state,
              runner: this,
              toolErrorFormatter,
              agentToolParentRunConfig,
              signal: options.signal,
              validateHandoffAgent: (handoffAgent) => {
                this.#validateModelTimeoutForAgent(handoffAgent);
              },
              onStepItems: (turnResult) => {
                // The handoff filter sees the full turn, including items emitted before approval.
                addStepToRunResult(result, turnResult, {
                  skipItems:
                    turnResult.nextStep.type === 'next_step_handoff'
                      ? new Set(result.state._generatedItems)
                      : undefined,
                });
              },
              onHandoff: (agent) => {
                result._addItem(new RunAgentUpdatedStreamEvent(agent));
              },
              beforeResumedSideEffects: async () => {
                if (options.session && !serverManagesConversation) {
                  resumedSessionWritePreparation =
                    await prepareResumedSessionWrite(
                      options.session,
                      result.state,
                    );
                }
                return resumedSessionWritePreparation;
              },
            });
            if (outcome.resumedSideEffects) {
              const checkpointDeferred =
                outcome.nextStep.type === 'next_step_final_output' &&
                this.#agentHasOutputGuardrail(result.state._currentAgent);
              approvedToolCheckpointRequiresLocalInputCompaction = true;
              if (
                !serverManagesConversation &&
                options.session &&
                !this.#shouldDeferInterruptedSessionItems(result.state)
              ) {
                if (!resumedSessionWritePreparation) {
                  throw new UserError(
                    'Resumed Session write preparation is missing after approved tool execution.',
                  );
                }
                if (checkpointDeferred) {
                  deferredApprovedToolFinalSessionWritePreparation =
                    resumedSessionWritePreparation;
                } else if (outcome.nextStep.type === 'next_step_final_output') {
                  approvedToolFinalSessionWritePreparation =
                    resumedSessionWritePreparation;
                } else {
                  await saveStreamResultWithCompactionOwnership({
                    compactionMode: 'input',
                    resumedSessionWritePreparation,
                    deferResumedSessionWrite: Boolean(outcome.resumeFailure),
                  });
                  approvedToolCheckpointCompacted = true;
                  approvedToolCheckpointModelResponseCount =
                    result.rawResponses.length;
                }
              }
            }
            return outcome;
          })();

          // Don't reset counter here - resolveInterruptedTurn already adjusted it via rewind logic
          // The counter will be reset when _currentTurn is incremented (starting a new turn)

          const { shouldReturn, shouldContinue } = handleInterruptedOutcome({
            state: result.state,
            outcome: interruptedOutcome,
            setContinuingInterruptedTurn: (value) => {
              continuingInterruptedTurn = value;
            },
          });
          // Approval resolution belongs to the previous turn; any next model call
          // starts a new counted turn with its own span and usage.
          finishRunnerSpan(currentTurnSpan);
          setRunStateTurnSpanParent(result.state, undefined);
          currentTurnSpan = undefined;
          if (shouldReturn) {
            // we are still in an interruption, so we need to avoid an infinite loop
            return;
          }
          if (shouldContinue) {
            continue;
          }
        }

        if (result.state._currentStep.type === 'next_step_run_again') {
          this.#validateModelTimeoutForAgent(result.state._currentAgent);
          commitDeferredLocalPendingInput = undefined;
          if (
            (approvedToolCheckpointCompacted ||
              (sessionPersistence?.tracksLiveInput && options.session)) &&
            result.state._currentTurnSessionHistoryTransactionSessionId ===
              undefined
          ) {
            await prepareSessionHistoryTransactionsForRun(
              options.session,
              result.state,
              { serverManagesConversation: false },
            );
          }
          guardrailTracker = createGuardrailTracker();
          const wasContinuingInterruptedTurn = continuingInterruptedTurn;
          continuingInterruptedTurn = false;
          const messages = live ? await live.snapshot(result.state) : undefined;
          const previousTurn = result.state._currentTurn;
          turnPendingModelRequest = {
            currentTurn: previousTurn,
            currentTurnInProgress: result.state._currentTurnInProgress,
          };
          const previousPersistedCount =
            result.state._currentTurnPersistedItemCount;
          const previousGeneratedCount = result.state._generatedItems.length;
          const preparedTurn = await prepareTurn({
            state: result.state,
            input: result.input,
            generatedItems: result.newItems,
            isResumedState,
            preserveTurnPersistenceOnResume:
              !!live || preserveTurnPersistenceOnResume,
            continuingInterruptedTurn: wasContinuingInterruptedTurn,
            serverConversationTracker,
            checkWithLiveInput: !!messages,
            inputGuardrailDefs: this.inputGuardrailDefs,
            inputGuardrailInputFormat: this.config.inputGuardrailInputFormat,
            guardrailHandlers: {
              onParallelPromise: guardrailTracker.setPromise,
              onParallelTripwire: guardrailTracker.markTripwireTriggered,
              onParallelError: guardrailTracker.setError,
              onBlockingError: recordInputFailure,
            },
            onAgentSpanReady: useTaskAndTurnSpans
              ? (turn, agentName) => {
                  currentTurnSpan = ensureTurnSpan(
                    currentTurnSpan,
                    turn,
                    agentName,
                    result.state._currentAgentSpan,
                  );
                  setRunStateTurnSpanParent(result.state, currentTurnSpan.span);
                }
              : undefined,
            agentSpanParent: taskSpan?.span ?? invocationSpanParent,
          });
          if (
            preserveTurnPersistenceOnResume &&
            result.state._currentTurn > previousTurn &&
            previousPersistedCount <= previousGeneratedCount
          ) {
            // Preserve persisted offsets from a resumed run to avoid re-saving prior items.
            result.state._currentTurnPersistedItemCount =
              previousPersistedCount;
          }
          const {
            checkInput,
            selectInput,
            pendingInputItems,
            pendingInputSourceItems,
          } = preparedTurn;
          // If guardrails are still running, defer input persistence until they finish.
          const selected = messages
            ? await this.#prepareLiveTurn(
                result.state,
                options,
                {
                  messages,
                  afterAnswer: !!followup,
                  checkStaged: checkInput,
                  sources: pendingInputSourceItems,
                  pending: pendingInputItems,
                },
                followup,
                recordInputFailure,
              )
            : undefined;
          if (messages && !selected) {
            rollbackUnstartedTurn(result.state, turnPendingModelRequest);
            if (followup) result.state._currentStep = followup.step;
            if (followup) result._revealFinalOutput();
            return;
          }
          followup = undefined;
          const { turnInput, replayedRetainedUsers, selectedPending } =
            selectInput(live?.deferred ? [] : pendingInputItems);
          if (!live || live.start(result.state))
            this.#emitAgentStart(result.state, turnInput);
          const sessionPreparedTurnInput = [...turnInput];
          const preparedSandboxAgent = await sandboxRuntime.prepareAgent({
            currentAgent: result.state._currentAgent,
            signal: cooperativeSignal(result.state._context),
            turnInput,
            runConfigModel: await this.#resolveSandboxRuntimeModelForAgent(
              result.state,
              selected,
            ),
            tracingParent:
              currentTurnSpan?.span ?? result.state._currentAgentSpan,
          });
          sessionPersistence?.setPreparedTurnItems(
            sessionPreparedTurnInput,
            preparedSandboxAgent.turnInput,
          );
          const processedPendingInputItems =
            mapPendingInputAfterContextProcessing(
              selectedPending,
              sessionPreparedTurnInput,
              preparedSandboxAgent.turnInput,
            );
          const artifacts = await prepareAgentArtifacts(
            result.state,
            preparedSandboxAgent.executionAgent,
            options.toolNameCollisionPolicy,
          );

          const preparedCall = await this.#prepareModelCall(
            result.state,
            preparedSandboxAgent.executionAgent,
            options,
            artifacts,
            preparedSandboxAgent.turnInput,
            guardrailTracker,
            serverConversationTracker,
            sessionPersistence,
            recordInputFailure,
            selected,
          );

          await guardrailTracker.throwIfError();

          if (result.state.checkpointReason)
            await checkCheckpointInput(
              result.state,
              pendingInputSourceItems,
              guardrailTracker,
            );
          // Once a logical turn is established, do not start another model
          // request if cancellation arrives during asynchronous preparation.
          if ((sentInputToModel || isResumedState) && result.cancelled) {
            rollbackUnstartedTurn(result.state, turnPendingModelRequest);
            turnPendingModelRequest = undefined;
            return;
          }

          const admittedPendingInput = selectPendingInputForAdmission(
            result.state,
            processedPendingInputItems,
            preparedCall,
            live?.outstanding,
          );
          // Without a durable owner, keep the original pending occurrences
          // through preparation and interruption. Only commit the winning selection.
          const commitOnResponse =
            live?.outstanding.size &&
            !options.session &&
            !serverConversationTracker;
          const commitSelected = () =>
            commitPendingInput(
              result.state,
              pendingInputItems,
              admittedPendingInput,
              pendingInputSourceItems,
            );
          let localPendingInputCommitted = false;
          const commitLocalPendingInput = async () => {
            if (
              serverConversationTracker ||
              commitOnResponse ||
              localPendingInputCommitted
            ) {
              return;
            }
            localPendingInputCommitted = true;
            commitSelected();
            const snapshot = sessionPersistence?.tracksLiveInput
              ? sessionPersistence.getPendingInput(
                  result.state,
                  processedPendingInputItems,
                )
              : undefined;
            if (
              hasUnpersistedRunInput(result.state) ||
              snapshot?.following?.size
            ) {
              if (snapshot) {
                await saveStreamResultWithCompactionOwnership({
                  runCompaction: false,
                  liveAdmission: {
                    snapshot,
                    onUncertain: () =>
                      live?.markUncertain(admittedPendingInput),
                    beforeWrite: () => {
                      options.signal?.throwIfAborted();
                      streamInputPersisted = true;
                    },
                  },
                });
                if (options.session)
                  live?.acknowledge(admittedPendingInput, true);
              } else {
                await saveStreamResultToSession(options.session, result, {
                  runCompaction: false,
                });
              }
            }
          };
          const deferLocalPendingInputAdmission =
            !serverConversationTracker &&
            pendingInputItems.length > 0 &&
            guardrailTracker.pending;
          if (deferLocalPendingInputAdmission) {
            commitDeferredLocalPendingInput = async () => {
              commitDeferredLocalPendingInput = undefined;
              await commitLocalPendingInput();
            };
          } else {
            await commitLocalPendingInput();
            if ((sentInputToModel || isResumedState) && result.cancelled) {
              rollbackUnstartedTurn(result.state, turnPendingModelRequest);
              turnPendingModelRequest = undefined;
              return;
            }
          }

          let finalResponse: ModelResponse | undefined = undefined;
          const abortReconciliationState =
            createStreamAbortReconciliationState();
          let inputMarked = false;
          let responseAcceptedCheckpointed = false;
          let streamEventCount = 0;
          let lastStreamEventType: StreamEvent['type'] | undefined;
          let timedOutModelCallFailed = false;
          const markServerInputAccepted = (responseAvailable = true) => {
            if (!serverConversationTracker) {
              return;
            }
            if (!inputMarked) {
              // Mark inputs after the first stream event, an explicit abort after
              // request start, or provider advice that the failed request may have
              // been accepted.
              // Record the exact input that was sent so the server tracker can advance safely.
              serverConversationTracker.markInputAsSent(
                preparedCall.filterApplied
                  ? preparedCall.sourceItems
                  : preparedCall.turnInput,
                {
                  filterApplied: preparedCall.filterApplied,
                  allTurnItems: preparedCall.turnInput,
                },
              );
              commitSelected();
              if (pendingInputItems.length > 0) {
                if (admittedPendingInput.length > 0) {
                  serverConversationTracker.markInputAsSent(
                    admittedPendingInput.map((item) => item.rawItem),
                  );
                }
              }
              live?.acknowledge(admittedPendingInput);
              inputMarked = true;
            }
            if (
              !responseAcceptedCheckpointed &&
              (pendingInputItems.length > 0 || !responseAvailable)
            ) {
              if (!responseAvailable) {
                result.state._lastTurnResponse = undefined;
              }
              checkpointAcceptedInput(result.state);
              responseAcceptedCheckpointed = true;
            }
          };
          const modelCall = trackModelCall(
            result.state._currentAgentSpan,
            result.state.usage,
            recordUsage,
          );
          const reconcileStreamAbortIfNeeded = async () => {
            if (
              !serverConversationTracker ||
              !shouldReconcileStreamAbort(abortReconciliationState)
            ) {
              return;
            }

            modelCall.finish();
            const reconciliation = trackModelCall(
              result.state._currentAgentSpan,
              result.state.usage,
              recordUsage,
            );
            const reconciliationInput = buildAbortReconciliationInput(
              abortReconciliationState,
            );
            try {
              const request: ModelRequest = {
                systemInstructions: preparedCall.modelInput.instructions,
                prompt: preparedCall.prompt,
                ...(preparedCall.explicitlyModelSet
                  ? { overridePromptModel: true }
                  : {}),
                input: reconciliationInput,
                previousResponseId: getAbortReconciliationPreviousResponseId(
                  abortReconciliationState,
                  preparedCall,
                ),
                conversationId: preparedCall.conversationId,
                modelSettings: preparedCall.modelSettings,
                _internal: preparedCall.modelRequestInternal,
                tools: preparedCall.serializedTools,
                toolsExplicitlyProvided: preparedCall.toolsExplicitlyProvided,
                handoffs: preparedCall.serializedHandoffs,
                outputType: convertAgentOutputTypeToSerializable(
                  currentAgent.outputType,
                ),
                tracing: getTracing(
                  this.config.tracingDisabled,
                  this.config.traceIncludeSensitiveData,
                ),
              };
              reconciliation.start();
              const reconciliationResponse = await getResponseWithRetry(
                preparedCall.model,
                request,
                { onModelFailureUsage: reconciliation.record },
              );
              markAbortReconciliationComplete(
                abortReconciliationState,
                reconciliationResponse,
              );
              reconciliation.record(reconciliationResponse.usage);
              serverConversationTracker.trackServerItems(
                reconciliationResponse,
              );
              result.state.setConversationContext(
                serverConversationTracker.conversationId,
                serverConversationTracker.previousResponseId,
              );
            } catch (error) {
              logModelAndToolActionDebug(
                logger,
                'Failed to reconcile streamed tool calls after abort.',
                error,
              );
            } finally {
              reconciliation.finish();
            }
          };

          const modelRequest: ModelRequest = {
            systemInstructions: preparedCall.modelInput.instructions,
            prompt: preparedCall.prompt,
            // Streaming requests should also honor explicitly chosen models.
            ...(preparedCall.explicitlyModelSet
              ? { overridePromptModel: true }
              : {}),
            input: preparedCall.modelInput.input,
            previousResponseId: preparedCall.previousResponseId,
            conversationId: preparedCall.conversationId,
            modelSettings: preparedCall.modelSettings,
            _internal: preparedCall.modelRequestInternal,
            tools: preparedCall.serializedTools,
            toolsExplicitlyProvided: preparedCall.toolsExplicitlyProvided,
            handoffs: preparedCall.serializedHandoffs,
            outputType: convertAgentOutputTypeToSerializable(
              currentAgent.outputType,
            ),
            tracing: getTracing(
              this.config.tracingDisabled,
              this.config.traceIncludeSensitiveData,
            ),
            signal: options.signal,
          };

          let primaryFailure: { error: unknown } | undefined;
          const steering = live?.steering;
          if (steering)
            await steering.connect(preparedCall.model, modelRequest);
          // A parallel check can veto dispatch during the remote read. The
          // synchronous start notification can itself steer the request.
          const skipStart =
            steering && (steering.interrupted || !guardrailTracker.canRetry());
          if (
            !skipStart &&
            (((sentInputToModel || isResumedState) && result.cancelled) ||
              !modelCall.start(options.signal))
          ) {
            await steering?.close();
            rollbackUnstartedTurn(result.state, turnPendingModelRequest);
            turnPendingModelRequest = undefined;
            return;
          }
          if (skipStart || steering?.interrupted) {
            await steering?.close();
            await awaitInputGuardrails();
            rollbackUnstartedTurn(result.state, turnPendingModelRequest);
            turnPendingModelRequest = undefined;
            continue;
          }
          // Publish the turn only after the complete request is constructed,
          // immediately before the model request starts.
          prepareDispatch(
            preparedCall.model,
            modelRequest,
            result.state,
            () => {
              if (!turnPendingModelRequest) return;
              turnPendingModelRequest = undefined;
              traceSkills(
                result.state,
                result.state._currentAgent,
                modelRequest,
                currentTurnSpan?.span.spanData,
              );
              result.currentTurn = result.state._currentTurn;
              if (sessionPersistence?.recordSentInput(result.state)) {
                streamInputPersisted = false;
              }
              sentInputToModel = true;
            },
          );
          const sentFunctionResult =
            !!serverConversationTracker &&
            preparedCall.modelInput.input.some(
              (item) => item.type === 'function_call_result',
            );
          const completeCompactionExchange = prepareSessionCompactionExchange(
            options.session,
            result.state,
            preparedCall.modelInput.input,
            replayedRetainedUsers,
          );
          try {
            for await (const event of getStreamedResponseWithRetry(
              preparedCall.model,
              modelRequest,
              {
                steering,
                onModelFailureUsage: modelCall.record,
                onStreamFailure: (error) =>
                  result._recordFailure(error, 'model'),
                canRetry: guardrailTracker.canRetry,
                onModelTimeout: () => {
                  timedOutModelCallFailed = true;
                },
                ...(serverConversationTracker
                  ? {
                      onPossiblyAcceptedRequestFailure: () => {
                        if (!turnPendingModelRequest)
                          markServerInputAccepted(false);
                      },
                    }
                  : {}),
              },
            )) {
              if (event.type === 'response_done') steering?.retire();
              streamEventCount++;
              lastStreamEventType = event.type;
              markServerInputAccepted(pendingInputItems.length === 0);
              await guardrailTracker.throwIfError();
              recordStreamEventForAbortReconciliation(
                abortReconciliationState,
                event,
              );
              if (event.type === 'response_done') {
                if (commitOnResponse && !finalResponse) commitSelected();
                live?.acknowledge(admittedPendingInput);
                assertValidCompactionItems(event.response.output);
                let rawUsage: Record<string, unknown> | undefined;
                if (modelRequest.modelSettings.preserveRawUsage === true) {
                  try {
                    rawUsage = snapshotRawUsage(event.response.rawUsage);
                  } catch {
                    rawUsage = undefined;
                  }
                }
                const parsed = StreamEventResponseCompleted.parse({
                  type: event.type,
                  ...(event.providerData
                    ? { providerData: event.providerData }
                    : {}),
                  response: {
                    id: event.response.id,
                    endTurn: event.response.endTurn,
                    checkpointReason: event.response.checkpointReason,
                    requestId: event.response.requestId,
                    usage: event.response.usage,
                    output: event.response.output,
                    ...(event.response.providerData
                      ? { providerData: event.response.providerData }
                      : {}),
                    ...(rawUsage !== undefined ? { rawUsage } : {}),
                  },
                });
                finalResponse = {
                  usage: new Usage(parsed.response.usage),
                  output: parsed.response.output,
                  responseId: parsed.response.id,
                  ...(parsed.response.endTurn !== undefined && {
                    endTurn: parsed.response.endTurn,
                  }),
                  ...(parsed.response.checkpointReason && {
                    checkpointReason: parsed.response.checkpointReason,
                  }),
                  requestId: parsed.response.requestId,
                  ...(parsed.response.providerData !== undefined
                    ? { providerData: parsed.response.providerData }
                    : {}),
                  ...(rawUsage !== undefined ? { rawUsage } : {}),
                };
                result.state._lastTurnResponse = finalResponse;
                unarchivedFunctionResult = sentFunctionResult;
                modelCall.record(finalResponse.usage);
              }
              if (result.cancelled) {
                // When the user's code exits a loop to consume the stream, we need to break
                // this loop to prevent internal false errors and unnecessary processing
                await awaitInputGuardrails();
                await commitDeferredLocalPendingInput?.();
                await reconcileStreamAbortIfNeeded();
                return;
              }
              streamRawModelEventToRunResult(result, event);
            }
            if (!finalResponse && steering?.interrupted)
              modelRequest.signal?.throwIfAborted();
          } catch (error) {
            if (!finalResponse && steering?.wasInterrupted(error)) {
              await awaitInputGuardrails();
              await commitDeferredLocalPendingInput?.();
              currentTurnSpan = restartSteeredTurn(
                result.state,
                turnPendingModelRequest,
                currentTurnSpan,
              );
              turnPendingModelRequest = undefined;
              continue;
            }
            if (isAbortError(error)) {
              if (
                rollbackUnstartedTurn(result.state, turnPendingModelRequest)
              ) {
                turnPendingModelRequest = undefined;
              } else if (sentInputToModel) {
                markServerInputAccepted();
              }
              await awaitInputGuardrails();
              await commitDeferredLocalPendingInput?.();
              await reconcileStreamAbortIfNeeded();
              modelStreamAborted = true;
              return;
            }
            primaryFailure = { error };
            if (error instanceof ModelTimeoutError || timedOutModelCallFailed) {
              if (streamEventCount > 0) {
                markServerInputAccepted(false);
              }
              await awaitInputGuardrails();
              await commitDeferredLocalPendingInput?.();
              await reconcileStreamAbortIfNeeded();
            }
            throw error;
          } finally {
            modelCall.finish();
            if (steering) await steering.close(primaryFailure);
          }

          if (finalResponse) {
            markServerInputAccepted();
          }

          await awaitInputGuardrails();
          await commitDeferredLocalPendingInput?.();

          if (result.cancelled) {
            return;
          }

          // An incomplete guarded stream still needs a check on a fresh attempt.
          result.state._noActiveAgentRun =
            !finalResponse &&
            preparedCall.modelRequestInternal.guardedHandoff === true;
          if (!finalResponse) {
            const lastEventKind =
              StreamEvent.options.find(
                (schema) => schema.shape.type.value === lastStreamEventType,
              )?.shape.type.value ??
              (streamEventCount > 0 ? 'unknown' : 'none');
            const error = new ModelBehaviorError(
              `Model did not produce a final response! Stream ended before response_done (event_count=${streamEventCount}, last_event_type=${lastEventKind}).`,
              result.state,
            );
            result._recordFailure(error, 'model');
            throw error;
          }

          finalResponse = recordDecision(
            this,
            result.state,
            modelRequest,
            finalResponse,
          );
          result.state._lastTurnResponse = finalResponse;
          completeCompactionExchange(
            finalResponse.output,
            finalResponse.responseId,
          );
          // Keep the tracker in sync with the streamed response so reconnections remain accurate.
          serverConversationTracker?.trackServerItems(finalResponse);
          if (serverConversationTracker) {
            result.state.setConversationContext(
              serverConversationTracker.conversationId,
              serverConversationTracker.previousResponseId,
            );
          }
          result.state._modelResponses.push(result.state._lastTurnResponse);
          unarchivedFunctionResult = false;
          if (live?.remote)
            await flushRemoteResponse(live.remote, result.state);
          const processedResponse = await processModelResponseAsync(
            result.state._lastTurnResponse,
            currentAgent,
            preparedCall.tools,
            preparedCall.handoffs,
            result.state,
            // Loading authority retains the agent ownership lost in model input.
            [
              ...(Array.isArray(result.state._originalInput)
                ? result.state._originalInput
                : []),
              ...result.state._generatedItems,
            ],
            options.toolNotFoundBehavior,
            {
              allowPromptSuppliedTools: preparedCall.allowPromptSuppliedTools,
              beforeClientToolSearch: () =>
                preflightModelResponseToolInvocations(
                  currentAgent,
                  result.state,
                  result.state._lastTurnResponse!,
                  preparedCall.tools,
                  preparedCall.handoffs,
                  this,
                  options.signal,
                ),
            },
          );

          serverConversationTracker?.trackServerItems(
            result.state._lastTurnResponse,
            processedResponse.newItems,
          );
          result.state._lastProcessedResponse = processedResponse;
          trackDeferredToolRecovery(
            result.state,
            currentAgent,
            processedResponse,
          );
          const suppressedToolCalls = preflightToolInvocations(
            currentAgent,
            result.state,
            processedResponse,
          );
          // Hosted approvals can already be present before local tools run.
          // Dispatch them from the resolved step once we know what must be saved.
          const streamableItems = filterSuppressedToolCallItems(
            resumedSessionWritePreparation
              ? processedResponse.newItems.filter(
                  (item) => item.type !== 'tool_approval_item',
                )
              : processedResponse.newItems,
            suppressedToolCalls,
          );

          // Record the items emitted directly from the model response so we do not
          // stream them again after tools and other side effects finish.
          const preToolItems = new Set<RunItem>(streamableItems);
          if (preToolItems.size > 0) {
            streamStepItemsToRunResult(result, streamableItems);
          }

          markAcceptedResponseProcessingStarted(
            result.state,
            pendingInputItems.length > 0 && admittedPendingInput.length === 0,
          );

          this.#captureResponseGuardrailBoundary(result.state, true);
          const turnResult = await resolveTurnAfterModelResponse(
            currentAgent,
            result.state._originalInput,
            result.state._generatedItems,
            result.state._lastTurnResponse!,
            result.state._lastProcessedResponse!,
            this,
            result.state,
            toolErrorFormatter,
            agentToolParentRunConfig,
            options.errorHandlers,
            options.signal,
            suppressedToolCalls,
            attemptedRunErrorHandlers,
            (handoffAgent) => this.#validateModelTimeoutForAgent(handoffAgent),
          );

          if (turnResult.nextStep.type === 'next_step_handoff') {
            this.#validateModelTimeoutForAgent(turnResult.nextStep.newAgent);
          }
          applyTurnResult({
            state: result.state,
            turnResult,
            agent: currentAgent,
            session: serverManagesConversation ? undefined : options.session,
            toolsUsed: processedResponse.toolsUsed,
            resetTurnPersistence: !isResumedState && !options.inputQueue,
          });
          const mixedWrite = getMixedTurnSessionWrite(
            resumedSessionWritePreparation,
            turnResult,
            this.#agentHasOutputGuardrail(result.state._currentAgent),
          );
          if (mixedWrite) {
            // Keep completed tool events observable even if saving the pause fails.
            for (const item of turnResult.newStepItems) {
              if (item.type === 'tool_approval_item') preToolItems.add(item);
            }
            addStepToRunResult(result, turnResult, { skipItems: preToolItems });
            await saveStreamResultWithCompactionOwnership(mixedWrite);
            // Propagated child approvals have no generated placeholder.
            streamStepItemsToRunResult(result, result.state.getInterruptions());
            return;
          }
          addStepToRunResult(result, turnResult, { skipItems: preToolItems });
          if (turnResult.nextStep.type !== 'next_step_final_output') {
            finishRunnerSpan(currentTurnSpan);
            setRunStateTurnSpanParent(result.state, undefined);
            currentTurnSpan = undefined;
          }
        }

        const currentStep = result.state._currentStep;
        switch (currentStep.type) {
          case 'next_step_final_output':
            await finalizeStreamOutput();
            if (live) {
              // Give the event reader a turn without waiting on an idle iterator.
              if (!result.cancelled && !(await live.hasPending())) {
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
              }
              followup = !result.cancelled
                ? await this.#followup(result.state, options)
                : undefined;
              if (followup) continue;
              result._revealFinalOutput();
            }
            return;
          case 'next_step_interruption':
            // We are done for now. Don't run any output guardrails.
            if (!serverManagesConversation) {
              // The first pause can append both the input and the approval call.
              const saveApproval = () =>
                saveStreamResultWithCompactionOwnership({
                  recoverStoppedWrite: !isResumedState,
                });
              if (
                options.session &&
                sandboxRuntime.hasSnapshotToProtect() &&
                !this.#shouldDeferInterruptedSessionItems(result.state)
              ) {
                pendingApprovalWrite = saveApproval;
              } else {
                await saveApproval();
              }
            }
            return;
          case 'next_step_handoff':
            this.#validateModelTimeoutForAgent(currentStep.newAgent);
            result.state.setCurrentAgent(currentStep.newAgent as TAgent);
            if (result.state._currentAgentSpan) {
              result.state._currentAgentSpan.end();
              resetCurrentSpan();
            }
            result.state.setCurrentAgentSpan(undefined);
            result._addItem(
              new RunAgentUpdatedStreamEvent(result.state._currentAgent),
            );
            result.state._noActiveAgentRun = true;
            result.state._currentTurnInProgress = false;

            // We've processed the handoff, so we need to run the loop again.
            result.state._currentStep = {
              type: 'next_step_run_again',
            };
            break;
          case 'next_step_run_again':
            result.state._currentTurnInProgress = false;
            if (currentStep.checkpointReason) {
              if (!serverManagesConversation)
                await saveStreamResultWithCompactionOwnership();
              return;
            }
            logger.debug('Running next loop');
            break;
          default:
            logger.debug('Running next loop');
        }
      }
    } catch (caughtError) {
      try {
        if (guardrailTracker.pending) {
          await guardrailTracker.awaitCompletion({ suppressErrors: true });
        }
        if (!guardrailTracker.failed) {
          await commitDeferredLocalPendingInput?.();
        }
        const error = guardrailTracker.failed
          ? guardrailTracker.error
          : caughtError;
        // A parallel check can take precedence over a failed model request.
        if (guardrailTracker.failed) {
          recordInputFailure(error);
        }
        const restoredPendingTurn = rollbackUnstartedTurn(
          result.state,
          turnPendingModelRequest,
        );
        turnPendingModelRequest = undefined;
        if (!restoredPendingTurn) {
          result.state._currentTurnInProgress = false;
        }
        attachRunStateToError(error, result.state);
        releaseUnusedSessionHistoryTransactionBinding(result.state);
        suppressStreamInputPersistence =
          error instanceof CompactionItemValidationError;
        const errorHandled = result.state._pendingSessionWrite
          ? undefined
          : await prepareRunErrorFinalOutput({
              error,
              state: result.state,
              errorHandlers: options.errorHandlers,
              streamResult: result,
              responseAccepted: isAcceptedResponseCheckpoint(result.state),
              attemptedErrors: attemptedRunErrorHandlers,
            });
        if (!errorHandled) throw error;
        await finalizeStreamOutput(errorHandled);
      } catch (error) {
        // Record the error escaping recovery, including a failure in the handler itself.
        recordStreamingError(error);
        throw error;
      }
    } finally {
      finishRunnerSpan(currentTurnSpan);
      setRunStateTurnSpanParent(result.state, undefined);
      if (guardrailTracker.pending) {
        await guardrailTracker.awaitCompletion({ suppressErrors: true });
      }
      let sessionFailure: { error: unknown } | undefined;
      if (
        !pendingApprovalWrite &&
        ensureStreamInputPersisted &&
        sentInputToModel &&
        !guardrailTracker.failed &&
        !suppressStreamInputPersistence
      ) {
        try {
          // Save finished tool work before the caller observes the stop.
          if (
            (runFailure
              ? runFailure.error instanceof MaxTurnsExceededError &&
                runFailure.error.state === result.state
              : result.cancelled) &&
            shouldPersistStoppedToolTurn(result, sessionPersistence)
          ) {
            await saveStreamResultWithCompactionOwnership({
              runCompaction: false,
              recoverStoppedWrite: true,
            });
          } else if (!streamInputPersisted) {
            await ensureStreamInputPersisted(result.state);
            markSessionHistoryTransactionInputPersisted(result.state);
          }
        } catch (error) {
          // Defer rejection until cleanup without changing which cancellations can resume.
          sessionFailure = { error };
        }
      }
      // A cancelled stream can return normally or throw the caller's abort
      // reason. Until the response is archived, resume would resend its input.
      const cancelledAfterDelivery =
        unarchivedFunctionResult &&
        (result.cancelled || !runFailure) &&
        result.state._currentStep?.type !== 'next_step_final_output';
      if (cancelledAfterDelivery) checkpointAcceptedInput(result.state);
      const guardSnapshots =
        sandboxRuntime.hasSnapshotToProtect() ||
        ChildCheckpointError.isSandboxConflict(runFailure?.error);
      const snapshotPublication = guardSnapshots
        ? createSnapshotPublication({
            failure: runFailure ?? sessionFailure,
            modelStreamAborted,
            callerHasState:
              !nestedRunners.has(this) || attemptedRunErrorHandlers.size > 0,
            stream: result,
            persistSession: pendingApprovalWrite,
          })
        : undefined;
      const preserveSandboxSessions =
        !cancelledAfterDelivery &&
        canResumeStreamInput(result.state) &&
        (!!result.state.checkpointReason ||
          result.state._currentStep?.type === 'next_step_interruption' ||
          (result.cancelled &&
            result.state._currentStep?.type !== 'next_step_final_output' &&
            !runFailure));
      try {
        try {
          await finalizeSandboxRuntime({
            state: result.state as RunState<
              TContext,
              Agent<TContext, AgentOutputType>
            >,
            sandboxRuntime,
            preserveSessionsForInterruption: preserveSandboxSessions,
            finishAgentSpanForInterruption:
              Boolean(taskSpan) || Boolean(runFailure),
            runError: runFailure?.error,
            snapshotPublication,
            groupId: this.config.groupId,
            memoryContext: sandboxMemoryRunContext,
            runAgent: async (agent, input, runOptions) =>
              await this.run(agent, input, runOptions),
            tracingParent:
              taskSpan?.span ??
              result.state._currentAgentSpan ??
              invocationSpanParent,
          });
        } catch (error) {
          if (snapshotPublication?.failure) {
            await Promise.reject(
              new SandboxRunCleanupError(
                snapshotPublication.failure.error,
                error,
              ),
            );
          } else if (sessionFailure) {
            logger.warn(
              'Both streamed session persistence and sandbox cleanup failed.',
            );
          } else if (cancelledAfterDelivery && runFailure) {
            logger.warn('Sandbox cleanup failed after stream cancellation.');
          } else {
            setRunnerSpanError(
              taskSpan,
              error,
              this.config.traceIncludeSensitiveData,
            );
            await Promise.reject(error);
          }
        }
        if (!runFailure) sessionFailure ??= snapshotPublication?.failure;
        if (sessionFailure) {
          if (!runFailure) {
            setRunnerSpanError(
              taskSpan,
              sessionFailure.error,
              this.config.traceIncludeSensitiveData,
            );
            await Promise.reject(sessionFailure.error);
          } else {
            logger.debug(
              'Failed to persist streamed session items after a run error.',
            );
          }
        }
      } finally {
        finishRunnerSpan(taskSpan);
      }
    }
  }

  /**
   * @internal
   */
  async #runIndividualStream<
    TContext,
    TAgent extends Agent<TContext, AgentOutputType>,
  >(
    agent: TAgent,
    input: string | AgentInputItem[] | RunState<TContext, TAgent>,
    taskSpanName: string,
    options?: StreamRunOptions<TContext, TAgent>,
    ensureStreamInputPersisted?: (
      state: RunState<TContext, TAgent>,
    ) => Promise<void>,
    sessionPersistence?: SessionPersistenceTracker,
    preserveTurnPersistenceOnResume?: boolean,
    provisionalSessionHistoryTransactionSessionId?: string,
    provisionalSessionHistoryTransactionInputItems?: AgentInputItem[],
    sandboxMemoryRunContext?: SandboxMemoryPersistenceContext,
    invocationSpanParent?: Span<any> | Trace,
    resumedWrite?: ResumedSessionWrite,
    sessionCompaction?: SessionCompactionState,
    sessionReasoningItemIds?: Set<string>,
  ): Promise<StreamedRunResult<TContext, TAgent>> {
    options = options ?? ({} as StreamRunOptions<TContext>);
    return withNewSpanContext(async () => {
      // Initialize or reuse existing state
      const isResumedState = input instanceof RunState;
      const state: RunState<TContext, TAgent> = isResumedState
        ? input
        : new RunState(
            options.context instanceof RunContext
              ? options.context
              : new RunContext(options.context),
            input as string | AgentInputItem[],
            agent,
            options.maxTurns === undefined
              ? DEFAULT_MAX_TURNS
              : options.maxTurns,
          );
      startAgentToolComputers(this, state);
      if (options.runHandoffInputGuardrails)
        state._requiresHandoffInputGuardrails = true;
      if (!isResumedState)
        state._sessionReasoningItemIds = sessionReasoningItemIds;
      bindRunSessionState(state, sessionCompaction);
      bindWorkerSession(state, options.session);
      if (Array.isArray(input)) bindGuardrailReplay(state, input);
      this.#validateModelTimeoutForAgent(state._currentAgent);
      if (isResumedState) {
        state._agentToolInvocation = undefined;
        if (options.maxTurns !== undefined) {
          state._maxTurns = options.maxTurns;
        }
      }
      const resolvedReasoningItemIdPolicy =
        options.reasoningItemIdPolicy ??
        (isResumedState ? state._reasoningItemIdPolicy : undefined) ??
        this.config.reasoningItemIdPolicy;
      state.setReasoningItemIdPolicy(resolvedReasoningItemIdPolicy);
      const resolvedConversationId =
        options.conversationId ??
        (isResumedState ? state._conversationId : undefined);
      const resolvedPreviousResponseId =
        options.previousResponseId ??
        (isResumedState ? state._previousResponseId : undefined);
      if (!isResumedState) {
        await prepareSessionHistoryTransactionsForRun(options.session, state, {
          serverManagesConversation: Boolean(
            resolvedConversationId || resolvedPreviousResponseId,
          ),
        });
      }
      const sandboxRuntime = new SandboxRuntimeManager<TContext>({
        startingAgent: agent,
        sandboxConfig: options.sandbox ?? this.config.sandbox,
        parentSnapshots: parentSnapshots(options),
        traceIncludeSensitiveData: this.config.traceIncludeSensitiveData,
        runState: isResumedState
          ? (state as RunState<TContext, Agent<TContext, AgentOutputType>>)
          : undefined,
      });
      const useTaskAndTurnSpans =
        !this.config.tracingDisabled &&
        includeTaskAndTurnSpans(options.tracing);
      const resumingInterruptedTurn =
        isResumedState && state._currentStep?.type === 'next_step_interruption';
      const invocationSpans = useTaskAndTurnSpans
        ? startRunnerInvocationSpans({
            name: taskSpanName,
            agent: state._currentAgent,
            restoredAgentSpan: isResumedState
              ? state._currentAgentSpan
              : undefined,
            resumeInterruptedTurn: resumingInterruptedTurn,
            parent: invocationSpanParent,
          })
        : undefined;
      const taskSpan = invocationSpans?.taskSpan;
      const optOutResumeAgentSpan =
        resumingInterruptedTurn && !useTaskAndTurnSpans
          ? ensureActiveAgentSpanForInterruptedResume({
              agent: state._currentAgent,
              restoredAgentSpan: isResumedState
                ? state._currentAgentSpan
                : undefined,
              parent: invocationSpanParent ?? getCurrentTrace() ?? undefined,
            })
          : undefined;
      if (useTaskAndTurnSpans && isResumedState) {
        state.setCurrentAgentSpan(invocationSpans?.agentSpan);
      } else if (optOutResumeAgentSpan) {
        state.setCurrentAgentSpan(optOutResumeAgentSpan);
      }
      if (!isResumedState) {
        state.setConversationContext(
          resolvedConversationId,
          resolvedPreviousResponseId,
        );
      }

      // Initialize the streamed result with existing state
      const result = new StreamedRunResult<TContext, TAgent>({
        signal: options.signal,
        state,
      });
      result._setAgentToolStreamBuffer(getAgentToolStreamBuffer(this));
      const streamOptions: StreamRunOptions<TContext, TAgent> = {
        ...options,
        signal: result._getAbortSignal(),
      };

      // Setup defaults
      result.maxTurns = state._maxTurns;

      // Continue the stream loop without blocking
      const live = activeInput(options.inputQueue);
      if (live) result._hideFinalOutput();
      let loop = this.#runStreamLoop(
        result,
        agent,
        sandboxRuntime,
        streamOptions,
        isResumedState,
        ensureStreamInputPersisted,
        sessionPersistence,
        preserveTurnPersistenceOnResume,
        provisionalSessionHistoryTransactionSessionId,
        provisionalSessionHistoryTransactionInputItems,
        sandboxMemoryRunContext,
        taskSpan,
        invocationSpanParent,
        resumedWrite,
      );
      if (live) {
        loop = loop.then(
          () => live.finish(),
          async (error) => {
            await live.finish().catch(() => {});
            throw error;
          },
        );
      }
      // Keep terminal notification synchronous so the trace observes loop
      // completion in the same order with and without a queue.
      const streamLoopPromise = loop.then(
        () => result._done(),
        (error) => result._raiseError(error),
      );

      // Attach the stream loop promise so trace end waits for the loop to complete
      result._setStreamLoopPromise(streamLoopPromise);

      return result;
    });
  }

  /**
   * @internal
   * Validates timeout settings before turn preparation can run hooks, persist
   * input, or initialize sandbox resources.
   */
  #validateModelTimeoutForAgent<TContext>(
    executionAgent: Agent<TContext, AgentOutputType>,
  ): void {
    const agentModelSettings = executionAgent.hasExplicitModelSettings()
      ? executionAgent.modelSettings
      : undefined;
    const settings = mergeModelSettings(
      this.config.modelSettings,
      agentModelSettings,
    );
    if (nestedRunners.has(this) && requestsDeadline(settings))
      throw new ChildCheckpointError();
    validateModelTimeoutMs(settings);
  }

  /**
   * @internal
   * Applies call-level filters and merges session updates so the model request mirrors exactly
   * what we persisted for history.
   */
  async #prepareModelCall<
    TContext,
    TAgent extends Agent<TContext, AgentOutputType>,
  >(
    state: RunState<TContext, TAgent>,
    executionAgent: Agent<TContext, AgentOutputType>,
    options: SharedRunOptions<TContext, TAgent>,
    artifacts: AgentArtifacts<TContext>,
    turnInput: AgentInputItem[],
    guardrailTracker: GuardrailTracker,
    serverConversationTracker?: ServerConversationTracker,
    sessionPersistence?: SessionPersistenceTracker,
    onHandoffInputError?: (error: unknown) => void,
    selected?: Followup['resolved'],
  ): Promise<PreparedModelCall<TContext>> {
    const provider = this.config.modelProvider;
    const live = activeInput(options.inputQueue);
    const { model, explicitlyModelSet, resolvedModelName } =
      selected ?? (await this.#resolveModelForAgent(executionAgent, state));
    const hasExplicitAgentModelSettings =
      executionAgent.hasExplicitModelSettings();
    // Store is caller-owned even when reasoning/text settings are implicit defaults.
    const agentModelSettings = hasExplicitAgentModelSettings
      ? executionAgent.modelSettings
      : Object.prototype.hasOwnProperty.call(
            executionAgent.modelSettings,
            'store',
          )
        ? { store: executionAgent.modelSettings.store }
        : undefined;
    // Only adapters that honor prompt model selection can replace the default model.
    const promptOwnsModel =
      model.supportsPromptModelSelection === true &&
      executionAgent.prompt !== undefined &&
      !explicitlyModelSet;
    const implicitModelSettings =
      hasExplicitAgentModelSettings || promptOwnsModel
        ? undefined
        : getImplicitModelSettingsForResolvedModel(
            explicitlyModelSet,
            resolvedModelName,
          );
    let modelSettings = mergeModelSettings(
      implicitModelSettings,
      this.config.modelSettings,
    );
    modelSettings = mergeModelSettings(modelSettings, agentModelSettings);
    // Record effort ownership before legacy model cleanup can remove an explicit choice.
    const hasReasoningEffort =
      modelSettings.reasoning?.effort !== undefined ||
      modelSettings.providerData?.reasoning_effort !== undefined;
    const modelRequestInternal = {
      modelImplicit: !explicitlyModelSet && !promptOwnsModel,
      reasoningEffortImplicit: hasReasoningEffort
        ? implicitModelSettings?.reasoning?.effort !== undefined &&
          !hasExplicitTopLevelReasoningEffort(this.config.modelSettings) &&
          !hasExplicitTopLevelReasoningEffort(agentModelSettings)
        : undefined,
      tracingParent:
        getRunStateTurnSpanParent(state) ?? state._currentAgentSpan,
      toolNameCollisionPolicy: options.toolNameCollisionPolicy ?? 'warn',
    };

    validatePersistentEffort(
      modelSettings,
      modelRequestInternal.reasoningEffortImplicit,
    );
    modelSettings = adjustModelSettingsForLegacyModel(
      explicitlyModelSet,
      agentModelSettings ?? implicitModelSettings ?? {},
      modelSettings,
      resolvedModelName,
    );
    modelSettings = maybeResetToolChoice(
      state._currentAgent,
      state._toolUseTracker,
      modelSettings,
    );
    validateModelTimeoutMs(modelSettings);
    state._lastModelSettings = modelSettings;

    checkCancellation(state._context);
    const systemInstructions = await executionAgent.getSystemPrompt(
      state._context,
    );
    checkCancellation(state._context);
    const prompt = await executionAgent.getPrompt(state._context);
    const allowPromptSuppliedTools =
      Boolean(prompt) &&
      !(
        artifacts.toolsExplicitlyProvided &&
        artifacts.serializedTools.length === 0 &&
        artifacts.serializedHandoffs.length === 0
      );

    checkCancellation(state._context);
    const protect = live && protectInput(state, turnInput);
    const {
      modelInput,
      sourceItems,
      persistedItems,
      sourceMatchKinds,
      filterApplied,
      preserveInputIdentity,
    } = await applyCallModelInputFilter(
      state._currentAgent,
      options.callModelInputFilter,
      state._context,
      turnInput,
      systemInstructions,
    );

    if (protect) {
      protect(modelInput.input, sourceItems);
      modelInput.input = structuredClone(modelInput.input);
    }
    // A fresh run also starts inactive. A handoff has a completed source response.
    const guardedHandoff =
      options.runHandoffInputGuardrails &&
      state._noActiveAgentRun &&
      state._modelResponses.length > 0 &&
      state._currentAgent.inputGuardrails.length > 0;
    if (guardedHandoff) {
      checkCancellation(state._context);
      await checkHandoffInput(
        state,
        modelInput.input,
        guardrailTracker,
        serverConversationTracker,
        options.signal,
        onHandoffInputError,
      );
    }

    // Persist normalized clones so session history mirrors the exact model payload. An empty array
    // is intentional when a filter removes everything.
    const recording = sessionPersistence?.recordTurnItems(
      sourceItems,
      persistedItems,
      state._generatedItems.length,
    );
    if (recording) {
      await recording;
      checkCancellation(state._context);
    }

    const persistent = validateProviderScope(
      this,
      modelSettings,
      modelInput.input,
      !!(serverConversationTracker?.conversationId ?? options.conversationId) ||
        (options.session as { [sessionApi]?: string } | undefined)?.[
          sessionApi
        ] === 'conversations',
      state._modelResponses.some(
        (r) => r.checkpointReason === 'reasoning_deadline_exceeded',
      ),
      model,
    );
    bindWorkerModel(
      state,
      provider,
      persistent ? resolvedModelName : undefined,
      model,
    );
    const sessionInput = sessionPersistence?.getPendingInput(state);
    // Custom models can explicitly pause without a native deadline.
    if (
      options.session &&
      !serverConversationTracker &&
      (!('persistentReasoningMode' in model) ||
        modelSettings.reasoning?.experimental?.persistent)
    ) {
      await bindCheckpointSession(state, options.session, sessionInput?.items);
    }
    captureSessionHistoryTransactionInputItems(
      options.session,
      state,
      sessionInput,
    );
    const previousResponseId =
      serverConversationTracker?.previousResponseId ??
      options.previousResponseId;
    const conversationId =
      serverConversationTracker?.conversationId ?? options.conversationId;

    return {
      ...artifacts,
      model,
      explicitlyModelSet,
      modelRequestInternal: {
        ...modelRequestInternal,
        ...(guardedHandoff ? { guardedHandoff: true } : {}),
        ...(protect ? { protectedInput: true } : {}),
      },
      modelSettings,
      modelInput,
      prompt,
      allowPromptSuppliedTools,
      previousResponseId,
      conversationId,
      sourceItems,
      persistedItems,
      sourceMatchKinds,
      filterApplied,
      preserveInputIdentity,
      turnInput,
    };
  }
}

// internal helpers and constants

let defaultRunner: Runner | undefined;

function hasExplicitTopLevelReasoningEffort(settings?: ModelSettings): boolean {
  return settings?.reasoning?.effort !== undefined;
}

const getDefaultRunner = (): Runner => {
  if (!defaultRunner) {
    defaultRunner = new Runner();
  }
  return defaultRunner;
};
