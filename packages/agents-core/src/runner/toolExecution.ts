import {
  FunctionToolApprovalInputError,
  getFunctionToolApprovalInput,
} from '../utils/functionToolApproval';
import {
  getToolInvocationFingerprint,
  registerFunctionToolInvocation,
} from '../toolInvocation';
import { FunctionCallResultItem } from '../types/protocol';
import { Agent, AgentOutputType, ToolsToFinalOutputResult } from '../agent';
import {
  setAgentToolParentRunConfigOnDetails,
  setToolCallParentSpanOnDetails,
} from '../agentToolRunConfig';
import { consumeAgentToolRunResult } from '../agentToolRunResults';
import {
  getAgentToolHandoffConfig,
  agentToolCheckpoints,
  startAgentToolBatch,
  advancedApprovalSteps,
  discardAgentToolBatch,
  rememberAgentToolSessions,
  pendingAgentToolSessions,
  checkpointKey,
  type AgentToolCheckpoint,
  type AgentToolBatch,
  preparedAgentToolResumes,
  declinedChildResumes,
  deferredAgentToolResumes,
  collectFinishedChildSessions,
  releaseUnclaimedChildSessions,
  releaseUnpublishedDevices,
  preparedAgentToolState,
} from '../agentToolSourceRegistry';
import {
  clearToolErrorState,
  isToolTimeoutError,
  ToolCallError,
  UserError,
} from '../errors';
import {
  createInvalidToolInputFailure,
  type InvalidToolInputFailure,
  isRedactedInvalidToolInputError,
  refreshInvalidToolInputFailure,
} from '../toolInputError';
import {
  createInvalidToolOutputError,
  getInvalidToolOutputFailure,
  type InvalidToolOutputFailure,
  isRedactedInvalidToolOutputError,
  refreshInvalidToolOutputFailure,
} from '../toolOutputError';
import {
  getFatalHandoffInputError,
  getTransferMessage,
  HandoffInputData,
} from '../handoff';
import {
  RunHandoffCallItem,
  RunHandoffOutputItem,
  RunItem,
  RunMessageOutputItem,
  RunToolApprovalItem,
  RunToolCallItem,
  RunToolCallOutputItem,
} from '../items';
import { assistant } from '../helpers/message';
import logger, { Logger, logToolActionError } from '../logger';
import { ModelResponse } from '../model';
import {
  ComputerSafetyCheck,
  ComputerSafetyCheckResult,
  ComputerToolCustomDataContext,
  FunctionTool,
  type FunctionToolPreparedInput,
  FunctionToolResult,
  FunctionToolCustomDataContext,
  ToolCallDetails,
  FUNCTION_TOOL_INVALID_OUTPUT_FAILURE_CALLBACK,
  FUNCTION_TOOL_PARSED_INPUT_CALLBACK,
  ApplyPatchToolCustomDataContext,
  invokeRunnerFunctionTool,
  prepareFunctionToolInput,
  hasDynamicFunctionToolApprovalPolicy,
  hasInspectableFunctionToolArguments,
  setFunctionToolPreparedInput,
  validateFunctionToolOutput,
  resolveComputer,
  Tool,
  runnerApprovalPolicy,
} from '../tool';
import type { ShellResult } from '../shell';
import { isAmbiguousApprovalError, RunContext } from '../runContext';
import {
  REDACTED_TOOL_ERROR_MESSAGE,
  setFunctionToolTracePolicy,
} from '../functionToolTracing';
import type { RunResult } from '../result';
import {
  isAbortError,
  isSiblingCancellationSignal,
} from '../utils/abortSignals';
import { isAsyncStandardSchemaValidationError } from '../utils/standardSchema';
import { toSmartString } from '../utils/smartString';
import { withFunctionSpan, withHandoffSpan } from '../tracing/createSpans';
import { getCurrentTrace } from '../tracing/context';
import type { FunctionSpanData, Span } from '../tracing/spans';
import * as protocol from '../types/protocol';
import { Computer } from '../computer';
import type { ApplyPatchResult } from '../editor';
import {
  recordPendingSessionWriteTerminalProducer,
  RunState,
} from '../runState';
import type { AgentInputItem, UnknownContext } from '../types';
import type { RunConfig, Runner, ToolErrorFormatter } from '../run';
import {
  getFunctionToolQualifiedName,
  getFunctionToolStateKey,
  getFunctionToolStateKeys,
  isMcpToolApprovalRequiredPerCall,
  matchesFunctionToolRecipient,
  matchesFunctionToolName,
} from '../toolIdentity';
import {
  convertStructuredToolOutputToInputItem,
  normalizeStructuredToolOutputs,
} from './toolOutputNormalization';
import {
  runToolInputGuardrailsForRunner as runToolInputGuardrails,
  runToolOutputGuardrailsForRunner as runToolOutputGuardrails,
} from '../utils/toolGuardrails';
import type {
  ToolInputGuardrailResult,
  ToolOutputGuardrailResult,
} from '../toolGuardrail';
import { maybeExtractToolOutputCustomData } from '../utils/customData';
import {
  resolveApprovalRejectionMessage,
  TOOL_APPROVAL_REJECTION_MESSAGE,
} from './approvalRejection';
import type {
  ToolRunApplyPatch,
  ToolRunComputer,
  ToolRunFunction,
  ToolRunHandoff,
  ToolRunShell,
} from './types';
import { SingleStepResult } from './steps';
import {
  getRunStateUsageRecorder,
  setToolUsageRecorder,
} from './usageTracking';
import { getRunStateTurnSpanParent } from './invocationContext';
import {
  buildApplyPatchAbortResult,
  buildComputerAbortResult,
  buildFunctionAbortResult,
  buildShellAbortResult,
  COMPUTER_FALLBACK_SCREENSHOT_DATA_URL,
} from './streamReconciliation';
import { runWithSiblingCancellation } from './siblingCancellation';
import { invalidateOutputItemNormalization } from './items';

type FunctionToolCallDeps<TContext = UnknownContext> = {
  suspendInspection?: () => () => void;
  batch: AgentToolBatch;
  agent: Agent<TContext, any>;
  runner: Runner;
  state: RunState<TContext, Agent<TContext, any>>;
  toolErrorFormatter?: ToolErrorFormatter;
  agentToolParentRunConfig?: Partial<RunConfig>;
  signal?: AbortSignal;
  onInvalidOutputFailure?: (failure: InvalidToolOutputFailure) => void;
};

type ParseToolArgumentsResult =
  | {
      success: true;
      approvalArgs: any;
      preparedInput?: FunctionToolPreparedInput;
    }
  | {
      success: false;
      error: unknown;
      approvalArgs?: any;
      preparedInput?: FunctionToolPreparedInput;
    };

type ToolInputGuardrailCheckResult =
  { type: 'allow' } | { type: 'reject'; message: string };

type InvalidToolInputRedactionBoundary = {
  failure: InvalidToolInputFailure;
  redactedLegacyOutput: string;
};

function getFunctionToolIdentity<TContext>(
  toolRun: ToolRunFunction<TContext>,
): string {
  return getFunctionToolQualifiedName(toolRun.tool) ?? toolRun.tool.name;
}

function cloneForCustomDataContext<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function getFunctionToolCallbackToolCall(
  toolCall: protocol.FunctionCallItem,
  redactArguments: boolean,
): protocol.FunctionCallItem {
  if (!redactArguments) {
    return toolCall;
  }
  return {
    type: 'function_call',
    callId: toolCall.callId,
    name: toolCall.name,
    arguments: '',
    ...(toolCall.id ? { id: toolCall.id } : {}),
    ...(toolCall.namespace ? { namespace: toolCall.namespace } : {}),
    ...(toolCall.status ? { status: toolCall.status } : {}),
    ...(toolCall.caller ? { caller: toolCall.caller } : {}),
  };
}

function getFunctionToolTraceName<TContext>(
  toolRun: ToolRunFunction<TContext>,
): string {
  return getFunctionToolIdentity(toolRun);
}

/** @internal A foreign module cannot return its nested approval and sandbox handles. */
export function foreignAgentToolError<TContext>(
  state: RunState<TContext, Agent<TContext, any>>,
  run: ToolRunFunction<TContext>,
) {
  if (
    state._nestedApprovalSource(run.tool) &&
    !getAgentToolHandoffConfig(run.tool)
  ) {
    return new UserError(
      'Create the protected agent tool and its runner from the same SDK module to preserve nested approvals and sandbox ownership.',
      state,
    );
  }
}

function getFunctionToolApprovalStateKey<TContext>(
  toolRun: ToolRunFunction<TContext>,
): string {
  return (
    getFunctionToolStateKey(toolRun.tool) ?? getFunctionToolIdentity(toolRun)
  );
}

function getFunctionToolPendingStateKeys<TContext>(
  toolRun: ToolRunFunction<TContext>,
): string[] {
  const availableTools = toolRun.availableFunctionTools ?? [toolRun.tool];
  return getFunctionToolStateKeys(toolRun.tool, availableTools);
}

const COMPUTER_TRACE_NAME = 'computer';

function getComputerToolActions(
  toolCall: protocol.ComputerUseCallItem,
): protocol.ComputerAction[] {
  if (Array.isArray(toolCall.actions) && toolCall.actions.length > 0) {
    return toolCall.actions;
  }

  return toolCall.action ? [toolCall.action] : [];
}

function getComputerTraceInputPayload(
  toolCall: protocol.ComputerUseCallItem,
): protocol.ComputerAction[] | protocol.ComputerAction | undefined {
  const actions = getComputerToolActions(toolCall);

  if (Array.isArray(toolCall.actions) && toolCall.actions.length > 0) {
    return actions;
  }

  return actions[0];
}

/**
 * @internal
 * Normalizes tool outputs once so downstream code works with fully structured protocol items.
 * Doing this here keeps API surface stable even when providers add new shapes.
 */
export function getToolCallOutputItem(
  toolCall: protocol.FunctionCallItem,
  output: string | unknown,
  options?: {
    outputSchema?: FunctionTool<any, any, any>['outputSchema'];
  },
): FunctionCallResultItem {
  const hasOutputSchema = typeof options?.outputSchema !== 'undefined';
  const maybeStructuredOutputs = hasOutputSchema
    ? null
    : normalizeStructuredToolOutputs(output);

  if (maybeStructuredOutputs) {
    const structuredItems = maybeStructuredOutputs.map(
      convertStructuredToolOutputToInputItem,
    );

    return {
      type: 'function_call_result',
      name: toolCall.name,
      ...(typeof toolCall.namespace === 'string'
        ? { namespace: toolCall.namespace }
        : {}),
      callId: toolCall.callId,
      status: 'completed',
      output: structuredItems,
      ...(toolCall.caller ? { caller: toolCall.caller } : {}),
    };
  }

  let textOutput: string;
  if (hasOutputSchema) {
    try {
      const serializedOutput = JSON.stringify(output);
      if (typeof serializedOutput !== 'string') {
        throw new Error('The output is not a JSON value.');
      }
      textOutput = serializedOutput;
    } catch (error) {
      if (isAmbiguousApprovalError(error)) throw error;
      throw createInvalidToolOutputError(
        `Function tool '${toolCall.name}' outputSchema requires a JSON-serializable output.`,
        error,
        { output },
      );
    }
  } else {
    textOutput = toSmartString(output);
  }

  return {
    type: 'function_call_result',
    name: toolCall.name,
    ...(typeof toolCall.namespace === 'string'
      ? { namespace: toolCall.namespace }
      : {}),
    callId: toolCall.callId,
    status: 'completed',
    output: {
      type: 'text',
      text: textOutput,
    },
    ...(toolCall.caller ? { caller: toolCall.caller } : {}),
  };
}

/**
 * @internal
 * Runs every function tool call requested by the model and returns their outputs alongside
 * the `RunItem` instances that should be appended to history.
 */
export async function executeFunctionToolCalls<TContext = UnknownContext>(
  agent: Agent<TContext, any>,
  toolRuns: ToolRunFunction<TContext>[],
  runner: Runner,
  state: RunState<TContext, Agent<TContext, any>>,
  toolErrorFormatter?: ToolErrorFormatter,
  agentToolParentRunConfig?: Partial<RunConfig>,
  signal?: AbortSignal,
  onFatalFailure?: () => void,
): Promise<FunctionToolResult<TContext>[]> {
  const startedInvalidInputFailures: InvalidToolInputFailure[] = [];
  const startedInvalidOutputFailures: InvalidToolOutputFailure[] = [];
  const trackInvalidOutputFailure = (failure: InvalidToolOutputFailure) => {
    if (!startedInvalidOutputFailures.includes(failure)) {
      startedInvalidOutputFailures.push(failure);
    }
  };
  const trackInvalidOutputError = (error: unknown) => {
    const failure = getInvalidToolOutputFailure(error);
    if (failure) {
      trackInvalidOutputFailure(failure);
    }
  };
  const parent = agentToolCheckpoints.get(runner);
  const batch: AgentToolBatch = parent?.batch ?? startAgentToolBatch(state);
  const deps: FunctionToolCallDeps<TContext> = {
    batch,
    agent,
    runner,
    state,
    toolErrorFormatter,
    agentToolParentRunConfig,
    signal,
    onInvalidOutputFailure: trackInvalidOutputFailure,
  };

  const runWithPolicy = async (
    toolRun: ToolRunFunction<TContext>,
    suspendInspection: () => () => void,
    executionSignal = signal,
    blocked?: UserError,
  ) => {
    const executionDeps = {
      ...deps,
      signal: executionSignal,
      suspendInspection,
    };
    if (executionSignal?.aborted) {
      return buildFunctionCancellationResult(executionDeps, toolRun);
    }
    if (
      !matchesFunctionToolRecipient(
        toolRun.mcpToolBinding ?? null,
        toolRun.tool,
      )
    ) {
      // Rejection is safe even when the original recipient is unavailable. Do not
      // parse input or invoke output-schema callbacks belonging to a replacement.
      const rejected =
        state._toolApprovalContext().isToolApproved({
          toolName: getFunctionToolApprovalStateKey(toolRun),
          callId: toolRun.toolCall.callId,
          functionTool: false,
          agent,
        }) === false;
      if (!rejected) {
        throw new UserError(
          'Cannot resume a function tool call with a missing or different MCP recipient binding. Restore the original MCP configuration and tool listing, or start a new run.',
          state,
        );
      }
      for (const stateKey of getFunctionToolPendingStateKeys(toolRun)) {
        state.clearPendingAgentToolRun(stateKey, toolRun.toolCall.callId);
      }
      return buildApprovalRejectionResult(executionDeps, {
        ...toolRun,
        availableFunctionTools: toolRun.availableFunctionTools,
        tool: { ...toolRun.tool, outputSchema: undefined },
      });
    }
    const pending = state._pendingFunctionToolApprovals
      .get(agent)
      ?.get(toolRun.toolCall.callId);
    if (!pending || !isMcpToolApprovalRequiredPerCall(toolRun.tool)) {
      registerFunctionToolInvocation(
        state._context,
        agent,
        toolRun.tool,
        toolRun.toolCall.callId,
      );
    }
    const parseResult = parseToolArguments(
      toolRun,
      state._preparedParentPolicy(toolRun)?.input ??
        preparedAgentToolResumes.get(toolRun)?.input ??
        state._retainedFunctionToolInput(agent, toolRun),
    );
    let failure: InvalidToolInputFailure | undefined;
    if (!parseResult.success) {
      failure = createInvalidToolInputFailure({
        message: `Invalid input for function tool '${getFunctionToolIdentity(toolRun)}'.`,
        state: deps.state,
        originalError: parseResult.error,
        toolInvocation: {
          runContext: deps.state._context._applicationContext(),
          input: toolRun.toolCall.arguments,
          details: { toolCall: toolRun.toolCall },
        },
        disposition: parseResult.preparedInput?.disposition,
        fatal: isAsyncStandardSchemaValidationError(parseResult.error),
      });
      startedInvalidInputFailures.push(failure);
      if (failure.fatal) {
        throw failure.error;
      }
    }

    const dynamicApprovalPolicy = hasDynamicFunctionToolApprovalPolicy(
      toolRun.tool,
    );
    // Handle parse errors gracefully instead of crashing.
    if (!parseResult.success) {
      if (parseResult.preparedInput) {
        const approvalOutcome = await handlePreparedFunctionApproval(
          executionDeps,
          toolRun,
          parseResult,
          false,
          failure,
        );
        if (approvalOutcome !== 'approved') {
          return approvalOutcome;
        }
        if (executionSignal?.aborted) {
          return buildFunctionCancellationResult(executionDeps, toolRun);
        }
        try {
          return await runApprovedFunctionTool(
            executionDeps,
            toolRun,
            parseResult.approvalArgs,
            parseResult.preparedInput,
            failure,
            trackInvalidOutputFailure,
          );
        } catch (error) {
          trackInvalidOutputError(error);
          if (
            executionSignal?.aborted &&
            (error === executionSignal.reason || isAbortError(error))
          ) {
            return buildFunctionCancellationResult(executionDeps, toolRun);
          }
          throw error;
        }
      } else if (dynamicApprovalPolicy) {
        const approvalOutcome = await handlePreparedFunctionApproval(
          executionDeps,
          toolRun,
          parseResult,
          true,
          failure,
        );
        if (approvalOutcome !== 'approved') {
          return approvalOutcome;
        }
        if (executionSignal?.aborted) {
          return buildFunctionCancellationResult(executionDeps, toolRun);
        }
      }
      return buildParseErrorResult(executionDeps, toolRun, failure!);
    }

    const approvalOutcome = await handlePreparedFunctionApproval(
      executionDeps,
      toolRun,
      parseResult,
      dynamicApprovalPolicy &&
        !hasInspectableFunctionToolArguments(parseResult.approvalArgs),
    );
    if (approvalOutcome !== 'approved') {
      return approvalOutcome;
    }
    if (executionSignal?.aborted) {
      return buildFunctionCancellationResult(executionDeps, toolRun);
    }
    if (declinedChildResumes.has(toolRun)) {
      const error = new UserError(
        'The parent approval changed after declining the child. Retry the checkpoint to validate its workspace.',
        state,
      );
      batch.failure ??= { error };
      throw error;
    }
    const failureToTransfer = blocked ?? foreignAgentToolError(state, toolRun);
    if (failureToTransfer) {
      batch.failure ??= { error: failureToTransfer };
      throw failureToTransfer;
    }
    try {
      return await runApprovedFunctionTool(
        executionDeps,
        toolRun,
        parseResult.approvalArgs,
        parseResult.preparedInput,
        undefined,
        trackInvalidOutputFailure,
      );
    } catch (error) {
      trackInvalidOutputError(error);
      if (
        executionSignal?.aborted &&
        (error === executionSignal.reason || isAbortError(error))
      ) {
        return buildFunctionCancellationResult(executionDeps, toolRun);
      }
      throw error;
    }
  };

  // Approval policies, rejection formatters and handlers all inspect the
  // same call. Keep the caller's other decisions private until commit.
  const executePreparedToolRun = (
    toolRun: ToolRunFunction<TContext>,
    executionSignal = signal,
    blocked?: UserError,
  ) => {
    return state._toolApprovalContext()._withFunctionCalls(
      agent,
      [
        {
          toolName: getFunctionToolApprovalStateKey(toolRun),
          callId: toolRun.toolCall.callId,
        },
      ],
      (suspend) => runWithPolicy(toolRun, suspend, executionSignal, blocked),
    );
  };

  const checked = new Map<
    ToolRunFunction<TContext>,
    FunctionToolResult<TContext>
  >();
  const executeToolRun = async (
    toolRun: ToolRunFunction<TContext>,
    executionSignal = signal,
  ) => {
    const result =
      checked.get(toolRun) ??
      (await executePreparedToolRun(toolRun, executionSignal));
    // An invoked relay can itself be waiting for admission further down
    // the chain. Keep its caller private until that pause is resolved.
    const child =
      result.type === 'function_output' ? result.agentRunResult : undefined;
    if (result.type !== 'function_approval') {
      state._finishChildAdmission(toolRun, child?.state);
    }
    if (
      result.type !== 'function_approval' &&
      (result.type !== 'function_output' || !result.interruptions?.length)
    ) {
      // A handled failure (for example, a throwing input builder) can
      // finish the call without ever claiming its retained child workspace.
      // Collect it before the invocation ledger drops the pending entry.
      // The batch only closes unclaimed handles once it commits.
      if (result.type === 'function_output' && !result.agentRunResult) {
        collectFinishedChildSessions(batch, state, toolRun.toolCall.callId);
      }
      const records = state._pendingFunctionToolApprovals.get(agent);
      records?.delete(toolRun.toolCall.callId);
      if (records?.size === 0)
        state._pendingFunctionToolApprovals.delete(agent);
    }
    return result;
  };

  const releaseFinished = async (succeeded: boolean) => {
    if (
      !parent &&
      !batch.failure &&
      (batch.finishedSessions || batch.finishedDevices)
    ) {
      const released = await releaseUnclaimedChildSessions(batch);
      for (const result of released) {
        if (result.status !== 'rejected') continue;
        if (succeeded && isAmbiguousApprovalError(result.reason)) {
          // This run cannot publish its pending siblings. A closed child
          // also makes it unsafe to roll back to the previous checkpoint.
          batch.advanced = true;
          throw result.reason;
        }
        logger.warn('Failed to release an unclaimed child sandbox.');
      }
    }
  };
  try {
    // A foreign agent tool cannot transfer a protected interruption.
    // Its policy can allow execution without a stored approval. Resolve it
    // before any siblings act and reuse pending or rejected outcomes in
    // model order, without calling policy or schema callbacks twice.
    for (const run of toolRuns) {
      const blocked = foreignAgentToolError(state, run);
      if (blocked)
        checked.set(run, await executePreparedToolRun(run, signal, blocked));
    }
    const results = await executeToolRunsWithConcurrency(
      toolRuns,
      getMaxFunctionToolConcurrency(
        agentToolParentRunConfig?.toolExecution ?? runner.config.toolExecution,
      ),
      executeToolRun,
      signal,
      onFatalFailure,
    );
    if (batch.finishedSessions || batch.finishedDevices)
      await releaseFinished(true);
    return results;
  } catch (e: unknown) {
    // Sibling cancellation has settled. No interrupted child can publish
    // its checkpoint after a nested identity failure. The outermost batch
    // owns cleanup, including descendants already preserved by a sibling.
    // Ambiguity can also escape from an ordinary sibling's policy or
    // handler. Settle the whole batch before surfacing it to the caller.
    if (isAmbiguousApprovalError(e)) batch.failure ??= { error: e };
    if (!parent && batch.failure) {
      const released = await discardAgentToolBatch(batch, state);
      if (released.some((result) => result.status === 'rejected')) {
        logger.warn(
          'Failed to release an interrupted child sandbox after checkpoint failure.',
        );
      }
    } else if (!parent) {
      if (batch.finishedSessions || batch.finishedDevices)
        await releaseFinished(false);
      if (batch.unpublishedDevices?.size)
        await releaseUnpublishedDevices(batch);
    }
    // A failed batch cannot publish newly collected interruptions. Keep only
    // records owned by an existing interruption or a surviving nested run.
    const interruptions = state.getInterruptions();
    const records = state._pendingFunctionToolApprovals.get(agent);
    for (const toolRun of toolRuns) {
      const callId = toolRun.toolCall.callId;
      const pending =
        interruptions.some(
          (item) =>
            item.agent === agent &&
            item.rawItem.type === 'function_call' &&
            item.rawItem.callId === callId,
        ) ||
        getFunctionToolPendingStateKeys(toolRun).some((key) =>
          state.hasPendingAgentToolRun(key, callId),
        );
      if (!pending) records?.delete(callId);
    }
    if (records?.size === 0) state._pendingFunctionToolApprovals.delete(agent);
    const redactInvalidInputFailure = startedInvalidInputFailures.some(
      (failure) => refreshInvalidToolInputFailure(failure),
    );
    const invalidOutputFailure = getInvalidToolOutputFailure(e);
    const redactStartedInvalidOutputFailure = startedInvalidOutputFailures.some(
      (failure) => refreshInvalidToolOutputFailure(failure),
    );
    const redactSurfacedInvalidOutputFailure = invalidOutputFailure
      ? refreshInvalidToolOutputFailure(invalidOutputFailure)
      : isRedactedInvalidToolOutputError(e);
    const redactInvalidOutputFailure =
      redactStartedInvalidOutputFailure || redactSurfacedInvalidOutputFailure;
    if (redactInvalidInputFailure || redactInvalidOutputFailure) {
      clearToolErrorState(e, state);
    }
    if (isAmbiguousApprovalError(e)) throw e;
    if (isToolTimeoutError(e)) {
      if (redactInvalidInputFailure || redactInvalidOutputFailure) {
        e.state = undefined;
      } else {
        e.state ??= state;
      }
      throw e;
    }

    const surfacedError = (invalidOutputFailure?.error ?? e) as Error;
    throw new ToolCallError(
      `Failed to run function tools: ${surfacedError}`,
      surfacedError,
      redactInvalidInputFailure ||
        isRedactedInvalidToolInputError(e) ||
        redactInvalidOutputFailure
        ? undefined
        : state,
    );
  } finally {
    if (batch.advanced && state._currentStep)
      advancedApprovalSteps.add(state._currentStep);
  }
}

function getMaxFunctionToolConcurrency(
  toolExecution: RunConfig['toolExecution'] | undefined,
): number | undefined {
  return toolExecution?.maxFunctionToolConcurrency ?? undefined;
}

function shouldRunPreApprovalInputGuardrails<TContext>(
  deps: FunctionToolCallDeps<TContext>,
): boolean {
  return (
    (
      deps.agentToolParentRunConfig?.toolExecution ??
      deps.runner.config.toolExecution
    )?.preApprovalInputGuardrails === true
  );
}

async function executeToolRunsWithConcurrency<TContext, TToolRun>(
  toolRuns: TToolRun[],
  maxConcurrency: number | undefined,
  executeToolRun: (
    toolRun: TToolRun,
    signal?: AbortSignal,
  ) => Promise<FunctionToolResult<TContext>>,
  parentSignal?: AbortSignal,
  onFatalFailure?: () => void,
): Promise<FunctionToolResult<TContext>[]> {
  if (
    maxConcurrency === undefined ||
    maxConcurrency >= toolRuns.length ||
    toolRuns.length <= 1
  ) {
    return runWithSiblingCancellation(
      toolRuns.map(
        (toolRun) => (signal?: AbortSignal) => executeToolRun(toolRun, signal),
      ),
      parentSignal,
      onFatalFailure,
    );
  }

  const results: FunctionToolResult<TContext>[] = [];
  let nextIndex = 0;

  const worker = async (signal?: AbortSignal, reserveFailure?: () => void) => {
    while (
      nextIndex < toolRuns.length &&
      (!signal?.aborted ||
        (parentSignal?.aborted && !isSiblingCancellationSignal(parentSignal)))
    ) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      try {
        const result = await executeToolRun(toolRuns[currentIndex], signal);
        results[currentIndex] = result;
      } catch (error) {
        reserveFailure?.();
        throw error;
      }
    }
  };

  const workerCount = Math.min(maxConcurrency, toolRuns.length);
  // Drain every started worker before returning so no function tool retains
  // ownership after the run surfaces an error or cancellation.
  await runWithSiblingCancellation(
    Array.from(
      { length: workerCount },
      () => (signal?: AbortSignal, reserveFailure?: () => void) =>
        worker(signal, reserveFailure),
    ),
    parentSignal,
    onFatalFailure,
  );
  return results;
}

function parseToolArguments<TContext>(
  toolRun: ToolRunFunction<TContext>,
  retainedInput?: FunctionToolPreparedInput,
): ParseToolArgumentsResult {
  const toolName = getFunctionToolIdentity(toolRun);
  try {
    let approvalArgs: any = toolRun.toolCall.arguments;
    if (toolRun.tool.parameters) {
      approvalArgs = JSON.parse(toolRun.toolCall.arguments);
    }
    const preparedInput =
      retainedInput ??
      prepareFunctionToolInput(toolRun.tool, toolRun.toolCall.arguments);
    if (preparedInput && !preparedInput.result.success) {
      return {
        success: false,
        error: preparedInput.result.error,
        approvalArgs,
        preparedInput,
      };
    }
    if (preparedInput?.result.success) {
      if (hasDynamicFunctionToolApprovalPolicy(toolRun.tool)) {
        approvalArgs = getFunctionToolApprovalInput(preparedInput.result.value);
      } else if (preparedInput.validationMode === 'standard') {
        approvalArgs = preparedInput.result.value;
      }
    }
    return { success: true, approvalArgs, preparedInput };
  } catch (error) {
    if (isAmbiguousApprovalError(error)) throw error;
    if (error instanceof FunctionToolApprovalInputError) throw error;
    if (logger.dontLogToolData) {
      logger.debug(`Failed to parse tool arguments for ${toolName}`);
    } else {
      logger.debug(`Failed to parse tool arguments for ${toolName}: ${error}`);
    }
    return { success: false, error };
  }
}

function buildApprovalRequestResult<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
): FunctionToolResult<TContext> {
  const item = new RunToolApprovalItem(
    toolRun.toolCall,
    deps.agent,
    getFunctionToolIdentity(toolRun),
    getFunctionToolStateKey(toolRun.tool),
  );
  if (isMcpToolApprovalRequiredPerCall(toolRun.tool)) {
    deps.state._context._bindMcpApprovalRequest(item);
  }
  return {
    type: 'function_approval' as const,
    tool: toolRun.tool,
    runItem: item,
  };
}

function buildFunctionFailureResult<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  output: unknown,
): FunctionToolResult<TContext> {
  let rawItem: FunctionCallResultItem;
  try {
    rawItem = getToolCallOutputItem(toolRun.toolCall, output, {
      outputSchema: toolRun.tool.outputSchema,
    });
  } catch (error) {
    const invalidOutputFailure = getInvalidToolOutputFailure(error);
    if (invalidOutputFailure) {
      deps.onInvalidOutputFailure?.(invalidOutputFailure);
    }
    throw error;
  }
  return {
    type: 'function_output' as const,
    tool: toolRun.tool,
    output,
    runItem: new RunToolCallOutputItem(rawItem, deps.agent, output),
  };
}

function buildFunctionCancellationResult<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  span?: Span<FunctionSpanData>,
): FunctionToolResult<TContext> {
  markToolSpanCancelled(span);
  const output = 'aborted';
  const rawItem = buildFunctionAbortResult(toolRun.toolCall);
  return {
    type: 'function_output',
    tool: toolRun.tool,
    output,
    runItem: new RunToolCallOutputItem(rawItem, deps.agent, output),
  };
}

async function resolveFunctionFailureOutput<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  error: Error,
  legacyOutput: string,
  redactionBoundary?: InvalidToolInputRedactionBoundary,
): Promise<unknown> {
  const redactedBeforeCallback = redactionBoundary
    ? refreshInvalidToolInputFailure(redactionBoundary.failure)
    : isRedactedInvalidToolInputError(error);
  const callbackError = redactedBeforeCallback
    ? (redactionBoundary?.failure.error ?? error)
    : error;
  const effectiveLegacyOutput = redactedBeforeCallback
    ? (redactionBoundary?.redactedLegacyOutput ?? legacyOutput)
    : legacyOutput;

  if (!toolRun.tool.outputSchema) {
    return effectiveLegacyOutput;
  }

  if (!toolRun.tool.errorFunction) {
    throw callbackError;
  }

  const details: ToolCallDetails | undefined = redactedBeforeCallback
    ? undefined
    : { toolCall: toolRun.toolCall };
  try {
    const output = await toolRun.tool.errorFunction(
      deps.state._context._applicationContext(),
      callbackError,
      details,
    );
    if (
      redactionBoundary &&
      !redactedBeforeCallback &&
      refreshInvalidToolInputFailure(redactionBoundary.failure)
    ) {
      throw redactionBoundary.failure.error;
    }
    let validatedOutput: unknown;
    try {
      validatedOutput = validateFunctionToolOutput({
        tool: toolRun.tool,
        output,
        runContext: deps.state._context._applicationContext(),
        details,
      });
    } catch (error) {
      const invalidOutputFailure = getInvalidToolOutputFailure(error);
      if (invalidOutputFailure) {
        deps.onInvalidOutputFailure?.(invalidOutputFailure);
      }
      throw error;
    }
    if (
      redactionBoundary &&
      !redactedBeforeCallback &&
      refreshInvalidToolInputFailure(redactionBoundary.failure)
    ) {
      throw redactionBoundary.failure.error;
    }
    return validatedOutput;
  } catch (callbackFailure) {
    if (isAmbiguousApprovalError(callbackFailure)) throw callbackFailure;
    if (
      redactionBoundary &&
      refreshInvalidToolInputFailure(redactionBoundary.failure)
    ) {
      throw redactionBoundary.failure.error;
    }
    throw callbackFailure;
  }
}

async function buildParseErrorResult<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  failure: InvalidToolInputFailure,
): Promise<FunctionToolResult<TContext>> {
  return withTracedFunctionTool(deps, toolRun, async (span, traceToolName) => {
    refreshInvalidToolInputFailure(failure);
    if (
      span &&
      deps.runner.config.traceIncludeSensitiveData &&
      !failure.redacted
    ) {
      span.spanData.input = toolRun.toolCall.arguments;
    }
    span?.setError({
      message: 'Error running tool (non-fatal)',
      data: {
        tool_name: traceToolName,
        error:
          toolRun.tool.outputSchema &&
          toolRun.tool.errorFunction &&
          deps.runner.config.traceIncludeSensitiveData &&
          !failure.redacted
            ? failure.error.toString()
            : REDACTED_TOOL_ERROR_MESSAGE,
      },
    });

    const baseMessage =
      'An error occurred while parsing tool arguments. Please try again with valid JSON.';
    let output: unknown;
    try {
      output = await resolveFunctionFailureOutput(
        deps,
        toolRun,
        failure.error,
        baseMessage,
        { failure, redactedLegacyOutput: baseMessage },
      );
    } finally {
      refreshInvalidToolInputFailure(failure);
      if (failure.redacted && span) {
        span.spanData.input = '';
      }
    }
    if (span && deps.runner.config.traceIncludeSensitiveData) {
      span.spanData.output = toSmartString(output);
    }
    return buildFunctionFailureResult(deps, toolRun, output);
  });
}

async function buildApprovalRejectionResult<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  invalidInputFailure?: InvalidToolInputFailure,
): Promise<FunctionToolResult<TContext>> {
  const { runner, state, toolErrorFormatter } = deps;
  const toolName = getFunctionToolIdentity(toolRun);
  const approvalToolNames = [getFunctionToolApprovalStateKey(toolRun)];
  return withTracedFunctionTool(deps, toolRun, async (span, traceToolName) => {
    const response = await resolveApprovalRejectionMessage({
      runContext: state._context,
      toolType: 'function',
      toolName,
      approvalToolNames,
      approvalAgent: deps.agent,
      callId: toolRun.toolCall.callId,
      toolErrorFormatter,
    });
    if (isSiblingCancellationSignal(deps.signal)) {
      return buildFunctionCancellationResult(deps, toolRun, span);
    }
    const redactDetails = invalidInputFailure
      ? refreshInvalidToolInputFailure(invalidInputFailure)
      : false;
    const traceErrorMessage =
      runner.config.traceIncludeSensitiveData && !redactDetails
        ? response
        : TOOL_APPROVAL_REJECTION_MESSAGE;
    let output: unknown;
    let rejectionFallbackFailed = false;
    let rejectionFallbackError: unknown;
    try {
      output = await resolveFunctionFailureOutput(
        deps,
        toolRun,
        new Error(response),
        response,
        invalidInputFailure
          ? {
              failure: invalidInputFailure,
              redactedLegacyOutput: TOOL_APPROVAL_REJECTION_MESSAGE,
            }
          : undefined,
      );
    } catch (error) {
      rejectionFallbackFailed = true;
      rejectionFallbackError = error;
    }
    if (isSiblingCancellationSignal(deps.signal)) {
      return buildFunctionCancellationResult(deps, toolRun, span);
    }
    span?.setError({
      message: traceErrorMessage,
      data: {
        tool_name: traceToolName,
        error: `Tool execution for ${toolRun.toolCall.callId} was manually rejected by user.`,
      },
    });
    if (rejectionFallbackFailed) {
      throw rejectionFallbackError;
    }
    if (
      invalidInputFailure &&
      refreshInvalidToolInputFailure(invalidInputFailure) &&
      span
    ) {
      span.spanData.input = '';
    }
    if (span && runner.config.traceIncludeSensitiveData) {
      span.spanData.output = toSmartString(output);
    }
    return buildFunctionFailureResult(deps, toolRun, output);
  });
}

async function handlePreparedFunctionApproval<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  parsed: ParseToolArgumentsResult,
  forceApproval: boolean,
  invalidInputFailure?: InvalidToolInputFailure,
): Promise<'approved' | FunctionToolResult<TContext>> {
  if (!hasDynamicFunctionToolApprovalPolicy(toolRun.tool)) {
    return handleFunctionApproval(
      deps,
      toolRun,
      parsed.approvalArgs,
      forceApproval,
      invalidInputFailure,
    );
  }
  const { state, agent } = deps;
  const callId = toolRun.toolCall.callId;
  const invocation = getToolInvocationFingerprint(
    getFunctionToolIdentity(toolRun),
    toolRun.toolCall,
  );
  const records = state._pendingFunctionToolApprovals.get(agent);
  const pending = records?.get(callId);
  const approval = functionDecision(deps, toolRun);
  // Once the runner has asked, refreshed server hints cannot replace the user's decision.
  if (
    pending &&
    approval === undefined &&
    isMcpToolApprovalRequiredPerCall(toolRun.tool)
  ) {
    forceApproval = true;
  }
  if (approval === true && pending) {
    if (pending.invocation !== invocation) {
      throw new UserError('The approved function tool invocation has changed.');
    }
    if (
      parsed.success &&
      parsed.preparedInput &&
      (pending.preparedInput?.result !== parsed.preparedInput.result ||
        pending.invoke !== toolRun.tool.invoke)
    ) {
      const approvalArgs = parsed.approvalArgs;
      if (!hasInspectableFunctionToolArguments(approvalArgs)) {
        throw new UserError(
          'Cannot re-evaluate conditional approval for this normalized input. Return a plain object or use needsApproval: true for durable manual approval.',
        );
      }
      // Manual approval is bound to the unchanged model invocation. Re-evaluate
      // the policy against refreshed normalized input before honoring it. Either
      // result is satisfied by the existing approval; a thrown policy stops the
      // call. The handler below re-reads decisions after this await.
      await runnerApprovalPolicy(toolRun.tool.needsApproval).call(
        toolRun.tool,
        state._context._applicationContext(),
        parsed.approvalArgs,
        callId,
      );
      if (deps.signal?.aborted) {
        return buildFunctionCancellationResult(deps, toolRun);
      }
    }
  }
  const outcome = await handleFunctionApproval(
    deps,
    toolRun,
    parsed.approvalArgs,
    forceApproval,
    invalidInputFailure,
  );
  if (outcome === 'approved' || outcome.type === 'function_approval') {
    const pendingRecords =
      state._pendingFunctionToolApprovals.get(agent) ?? new Map();
    state._pendingFunctionToolApprovals.set(agent, pendingRecords);
    pendingRecords.set(callId, {
      invocation,
      preparedInput: parsed.preparedInput,
      invoke: toolRun.tool.invoke,
    });
  }
  return outcome;
}

function functionDecision<TContext>(
  { state, agent }: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
) {
  return state._toolApprovalContext().isToolApproved({
    toolName: getFunctionToolApprovalStateKey(toolRun),
    callId: toolRun.toolCall.callId,
    functionTool: false,
    agent,
  });
}

function rejectPendingFunction<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  invalidInputFailure?: InvalidToolInputFailure,
) {
  // A rejection can arrive after discovery. The call may still own
  // sessions from earlier agents, even after a handoff out of a sandbox.
  collectFinishedChildSessions(deps.batch, deps.state, toolRun.toolCall.callId);
  for (const stateKey of getFunctionToolPendingStateKeys(toolRun)) {
    deps.state.clearPendingAgentToolRun(stateKey, toolRun.toolCall.callId);
  }
  return buildApprovalRejectionResult(deps, toolRun, invalidInputFailure);
}

async function handleFunctionApproval<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  parsedArgs: any,
  forceApproval: boolean = false,
  invalidInputFailure?: InvalidToolInputFailure,
): Promise<'approved' | FunctionToolResult<TContext>> {
  const { agent, state } = deps;
  const approval = functionDecision(deps, toolRun);
  if (approval === false) {
    return rejectPendingFunction(deps, toolRun, invalidInputFailure);
  }
  if (approval === true) return 'approved';

  let needsApproval = forceApproval;
  if (!needsApproval) {
    try {
      // Preflight can require a pause. It cannot authorize dispatch:
      // an earlier tool or hook may have tightened the caller's policy.
      needsApproval =
        state._preparedParentPolicy(toolRun)?.required ||
        (await runnerApprovalPolicy(toolRun.tool.needsApproval).call(
          toolRun.tool,
          state._context._applicationContext(),
          parsedArgs,
          toolRun.toolCall.callId,
        ));
    } catch (error) {
      if (isAmbiguousApprovalError(error)) throw error;
      if (
        invalidInputFailure &&
        refreshInvalidToolInputFailure(invalidInputFailure)
      ) {
        throw invalidInputFailure.error;
      }
      throw error;
    }
  }

  if (deps.signal?.aborted) {
    return buildFunctionCancellationResult(deps, toolRun);
  }

  // An awaited policy can outlive the decision we read at entry. An
  // explicit rejection takes precedence even when policy now permits it.
  if (functionDecision(deps, toolRun) === false) {
    return rejectPendingFunction(deps, toolRun, invalidInputFailure);
  }
  if (!needsApproval) return 'approved';

  if (shouldRunPreApprovalInputGuardrails(deps)) {
    const redactedBeforeGuardrails = invalidInputFailure
      ? refreshInvalidToolInputFailure(invalidInputFailure)
      : false;
    const guardrailResults: ToolInputGuardrailResult[] = [];
    let inputGuardrailResult: ToolInputGuardrailCheckResult = { type: 'allow' };
    let guardrailFailed = false;
    let guardrailError: unknown;
    try {
      inputGuardrailResult = await runFunctionToolInputGuardrails({
        guardrails: toolRun.tool.inputGuardrails,
        context: state._context._applicationContext(),
        agent,
        toolCall: getFunctionToolCallbackToolCall(
          toolRun.toolCall,
          redactedBeforeGuardrails,
        ),
        onResult: (result) => {
          guardrailResults.push(result);
        },
      });
    } catch (error) {
      if (isAmbiguousApprovalError(error)) throw error;
      guardrailFailed = true;
      guardrailError = error;
    }
    const redactedAfterGuardrails = invalidInputFailure
      ? refreshInvalidToolInputFailure(invalidInputFailure)
      : false;
    if (redactedBeforeGuardrails || !redactedAfterGuardrails) {
      state._toolInputGuardrailResults.push(...guardrailResults);
    }
    if (isSiblingCancellationSignal(deps.signal)) {
      return buildFunctionCancellationResult(deps, toolRun);
    }
    if (guardrailFailed) {
      const sdkTripwire = guardrailResults.some(
        (result) => result.output.behavior?.type === 'throwException',
      );
      if (
        invalidInputFailure &&
        redactedAfterGuardrails &&
        (!redactedBeforeGuardrails || !sdkTripwire)
      ) {
        throw invalidInputFailure.error;
      }
      throw guardrailError;
    }

    if (functionDecision(deps, toolRun) === false) {
      return rejectPendingFunction(deps, toolRun, invalidInputFailure);
    }
    if (inputGuardrailResult.type === 'reject') {
      return buildInputGuardrailRejectionResult(
        deps,
        toolRun,
        inputGuardrailResult.message,
        invalidInputFailure,
      );
    }
  }
  return buildApprovalRequestResult(deps, toolRun);
}

async function buildInputGuardrailRejectionResult<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  message: string,
  invalidInputFailure?: InvalidToolInputFailure,
): Promise<FunctionToolResult<TContext>> {
  const output = await resolveFunctionFailureOutput(
    deps,
    toolRun,
    new Error(message),
    message,
    invalidInputFailure
      ? {
          failure: invalidInputFailure,
          redactedLegacyOutput: REDACTED_TOOL_ERROR_MESSAGE,
        }
      : undefined,
  );
  return buildFunctionFailureResult(deps, toolRun, output);
}

async function runFunctionToolInputGuardrails<TContext>({
  guardrails,
  context,
  agent,
  toolCall,
  onResult,
}: {
  guardrails?: ToolRunFunction<TContext>['tool']['inputGuardrails'];
  context: RunContext<TContext>;
  agent: Agent<TContext, any>;
  toolCall: protocol.FunctionCallItem;
  onResult?: (result: ToolInputGuardrailResult) => void;
}): Promise<ToolInputGuardrailCheckResult> {
  return runToolInputGuardrails({
    guardrails,
    context,
    agent,
    toolCall,
    onResult,
  });
}

async function runApprovedFunctionTool<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  approvalArgs: unknown,
  preparedInput: FunctionToolPreparedInput | undefined,
  invalidInputFailure?: InvalidToolInputFailure,
  onInvalidOutputFailure?: (failure: InvalidToolOutputFailure) => void,
): Promise<FunctionToolResult<TContext>> {
  const { agent, runner, state, agentToolParentRunConfig, signal } = deps;
  const toolName = getFunctionToolIdentity(toolRun);
  const stateKeys = getFunctionToolPendingStateKeys(toolRun);
  return withTracedFunctionTool(deps, toolRun, async (span, traceToolName) => {
    let preservedLifecycleError: unknown;
    const refreshRedaction = () => {
      const redacted = invalidInputFailure
        ? refreshInvalidToolInputFailure(invalidInputFailure)
        : false;
      if (redacted && span) {
        span.spanData.input = '';
      }
      return redacted;
    };
    const throwIfRedactionPromoted = (redactedBefore: boolean) => {
      if (!redactedBefore && refreshRedaction() && invalidInputFailure) {
        throw invalidInputFailure.error;
      }
    };
    if (
      span &&
      runner.config.traceIncludeSensitiveData &&
      !refreshRedaction()
    ) {
      span.spanData.input = toolRun.toolCall.arguments;
    }

    const applicationContext = state._context._applicationContext();
    let toolStarted = false;
    let invocationPending = false;
    let checkpoint: AgentToolCheckpoint | undefined;
    let cancellationFinalizationAttempted = false;
    let committedOutputOnFailure = false;
    const buildSiblingCancellationResult = () => {
      if (toolStarted) {
        toolStarted = false;
        cancellationFinalizationAttempted = true;
        if (span && runner.config.traceIncludeSensitiveData) {
          span.spanData.output = 'aborted';
        }
        emitFunctionToolEnd(
          runner,
          applicationContext,
          agent,
          toolRun.tool,
          'aborted',
          toolRun.toolCall,
          refreshRedaction,
          true,
        );
      }
      return buildFunctionCancellationResult(deps, toolRun, span);
    };

    try {
      const redactedBeforeInputGuardrails = refreshRedaction();
      const inputGuardrailResults: ToolInputGuardrailResult[] = [];
      let inputGuardrailResult: ToolInputGuardrailCheckResult = {
        type: 'allow',
      };
      let inputGuardrailFailed = false;
      let inputGuardrailError: unknown;
      try {
        inputGuardrailResult = await runFunctionToolInputGuardrails({
          guardrails: toolRun.tool.inputGuardrails,
          context: applicationContext,
          agent,
          toolCall: getFunctionToolCallbackToolCall(
            toolRun.toolCall,
            redactedBeforeInputGuardrails,
          ),
          onResult: (result) => {
            inputGuardrailResults.push(result);
          },
        });
      } catch (error) {
        inputGuardrailFailed = true;
        inputGuardrailError = error;
        if (
          inputGuardrailResults.some(
            (result) => result.output.behavior?.type === 'throwException',
          )
        ) {
          preservedLifecycleError = error;
        }
      }
      const redactedAfterInputGuardrails = refreshRedaction();
      if (redactedBeforeInputGuardrails || !redactedAfterInputGuardrails) {
        state._toolInputGuardrailResults.push(...inputGuardrailResults);
      }
      if (signal?.aborted) {
        return buildFunctionCancellationResult(deps, toolRun, span);
      }
      if (inputGuardrailFailed) {
        if (
          !redactedBeforeInputGuardrails &&
          redactedAfterInputGuardrails &&
          invalidInputFailure
        ) {
          throw invalidInputFailure.error;
        }
        throw inputGuardrailError;
      }

      // The input guardrails are the last asynchronous step before start.
      if (functionDecision(deps, toolRun) === false) {
        return await rejectPendingFunction(deps, toolRun, invalidInputFailure);
      }
      const redactedBeforeToolStart = refreshRedaction();
      // Set before the hooks run so a throwing start hook still gets its end.
      toolStarted = true;
      try {
        emitFunctionToolStart(
          runner,
          applicationContext,
          agent,
          toolRun.tool,
          toolRun.toolCall,
          refreshRedaction,
        );
      } catch (hookError) {
        if (isAmbiguousApprovalError(hookError)) throw hookError;
        if (
          !redactedBeforeToolStart &&
          refreshRedaction() &&
          invalidInputFailure
        ) {
          throw invalidInputFailure.error;
        }
        throw hookError;
      }
      refreshRedaction();

      let toolOutput: unknown;
      let executedInput = approvalArgs;
      let toolDetails: ToolCallDetails = { toolCall: toolRun.toolCall };
      let shouldValidateToolOutput = false;
      let executionStatus: 'executed' | undefined;
      if (inputGuardrailResult.type === 'reject') {
        try {
          toolOutput = await resolveFunctionFailureOutput(
            deps,
            toolRun,
            new Error(inputGuardrailResult.message),
            inputGuardrailResult.message,
            invalidInputFailure
              ? {
                  failure: invalidInputFailure,
                  redactedLegacyOutput: REDACTED_TOOL_ERROR_MESSAGE,
                }
              : undefined,
          );
        } catch (error) {
          if (isSiblingCancellationSignal(signal)) {
            return buildSiblingCancellationResult();
          }
          throw error;
        }
        if (isSiblingCancellationSignal(signal)) {
          return buildSiblingCancellationResult();
        }
      } else {
        const resumeState = stateKeys
          .map((stateKey) =>
            state.getPendingAgentToolRun(stateKey, toolRun.toolCall.callId),
          )
          .find((pendingState) => typeof pendingState !== 'undefined');
        const redactedBeforeInvocation = refreshRedaction();
        toolDetails = {
          toolCall: getFunctionToolCallbackToolCall(
            toolRun.toolCall,
            redactedBeforeInvocation,
          ),
          resumeState,
          ...(signal ? { signal } : {}),
          [FUNCTION_TOOL_PARSED_INPUT_CALLBACK]: (input: unknown) => {
            executedInput = cloneForCustomDataContext(input);
          },
          [FUNCTION_TOOL_INVALID_OUTPUT_FAILURE_CALLBACK]:
            onInvalidOutputFailure,
        };
        if (preparedInput) {
          let executionInput = preparedInput;
          if (
            hasDynamicFunctionToolApprovalPolicy(toolRun.tool) &&
            preparedInput.result.success
          ) {
            const value = getFunctionToolApprovalInput(
              preparedInput.result.value,
            );
            // Keep the retained preparation pristine across nested execution.
            executionInput = {
              ...preparedInput,
              result: { success: true, value },
            };
          }
          setFunctionToolPreparedInput(toolDetails, executionInput);
        }
        const prepared = preparedAgentToolResumes.get(toolRun);
        if (prepared && prepared.serialized === resumeState) {
          preparedAgentToolResumes.delete(toolRun);
          Object.defineProperty(toolDetails, preparedAgentToolState, {
            value: prepared.state,
          });
        }
        setToolUsageRecorder(toolDetails, getRunStateUsageRecorder(state));
        setAgentToolParentRunConfigOnDetails(
          toolDetails,
          agentToolParentRunConfig ?? runner.config,
        );
        setToolCallParentSpanOnDetails(toolDetails, span);
        setFunctionToolTracePolicy(
          toolDetails,
          runner.config.traceIncludeSensitiveData,
        );
        const nestedAgent = getAgentToolHandoffConfig(
          toolRun.tool,
        )?.sourceAgent;
        checkpoint = nestedAgent
          ? {
              agent: nestedAgent,
              suspendInspection: deps.suspendInspection,
              deferredRestore: Boolean(
                resumeState &&
                deferredAgentToolResumes.get(toolRun) === resumeState,
              ),
              memoryRoot: state._memoryRootFor(nestedAgent),
              previous: pendingAgentToolSessions
                .get(state)
                ?.get(toolRun.toolCall.callId),
              parent: agentToolCheckpoints.get(runner),
              batch: deps.batch,
            }
          : undefined;
        if (checkpoint)
          Object.defineProperty(toolDetails, checkpointKey, {
            value: checkpoint,
          });
        invocationPending = true;
        signal?.throwIfAborted();
        // A child waiting on an unanswered approval can be retried. Once
        // a local handler starts, a failed batch may have external effects.
        if (!checkpoint) deps.batch.advanced = true;
        const invokedToolOutput = await invokeRunnerFunctionTool({
          tool: toolRun.tool,
          // Only the SDK's agent-tool bridge consumes the staged decisions.
          runContext: checkpoint
            ? state._toolApprovalContext(toolRun)
            : applicationContext,
          input: toolRun.toolCall.arguments,
          details: toolDetails,
        });
        // A nested checkpoint failure must escape the normal tool error
        // formatter even if the child also failed to close a session.
        if (checkpoint?.batch.failure) throw checkpoint.batch.failure.error;
        executionStatus = 'executed';
        invocationPending = false;
        throwIfRedactionPromoted(redactedBeforeInvocation);
        if (isSiblingCancellationSignal(signal)) {
          return buildSiblingCancellationResult();
        }
        const redactedBeforeOutputGuardrails = refreshRedaction();
        const outputGuardrailResults: ToolOutputGuardrailResult[] = [];
        try {
          toolOutput = await runToolOutputGuardrails({
            guardrails: toolRun.tool.outputGuardrails,
            context: applicationContext,
            agent,
            toolCall: getFunctionToolCallbackToolCall(
              toolRun.toolCall,
              redactedBeforeOutputGuardrails,
            ),
            toolOutput: invokedToolOutput,
            onResult: (result) => {
              outputGuardrailResults.push(result);
            },
          });
        } catch (guardrailError) {
          if (
            outputGuardrailResults.some(
              (result) => result.output.behavior?.type === 'throwException',
            )
          ) {
            preservedLifecycleError = guardrailError;
          }
          throw guardrailError;
        } finally {
          throwIfRedactionPromoted(redactedBeforeOutputGuardrails);
          state._toolOutputGuardrailResults.push(...outputGuardrailResults);
        }
        if (isSiblingCancellationSignal(signal)) {
          return buildSiblingCancellationResult();
        }
        shouldValidateToolOutput = toolOutput !== invokedToolOutput;
      }
      if (shouldValidateToolOutput) {
        const redactedBeforeOutputValidation = refreshRedaction();
        toolOutput = validateFunctionToolOutput({
          tool: toolRun.tool,
          output: toolOutput,
          runContext: applicationContext,
          details: toolDetails,
        });
        throwIfRedactionPromoted(redactedBeforeOutputValidation);
      }
      const stringResult = toSmartString(toolOutput);

      const rawItem = getToolCallOutputItem(toolRun.toolCall, toolOutput, {
        outputSchema: toolRun.tool.outputSchema,
      });
      if (refreshRedaction()) {
        executedInput = undefined;
      }
      const redactedBeforeCustomData = refreshRedaction();
      let customData: Awaited<
        ReturnType<typeof maybeExtractToolOutputCustomData>
      >;
      let customDataFailed = false;
      let customDataError: unknown;
      try {
        const extractor = toolRun.tool.customDataExtractor;
        // Keep the await before rechecking redaction and sibling cancellation.
        customData = await (extractor
          ? maybeExtractToolOutputCustomData(extractor, {
              runContext: applicationContext,
              tool: toolRun.tool,
              toolCall: cloneForCustomDataContext(
                getFunctionToolCallbackToolCall(
                  toolRun.toolCall,
                  redactedBeforeCustomData,
                ),
              ),
              input: cloneForCustomDataContext(executedInput),
              output: cloneForCustomDataContext(toolOutput),
              rawItem: cloneForCustomDataContext(rawItem),
            } satisfies FunctionToolCustomDataContext<TContext>)
          : undefined);
      } catch (error) {
        customDataFailed = true;
        customDataError = error;
      } finally {
        try {
          throwIfRedactionPromoted(redactedBeforeCustomData);
        } catch (error) {
          customDataFailed = true;
          customDataError = error;
        }
      }
      if (isSiblingCancellationSignal(signal)) {
        return buildSiblingCancellationResult();
      }
      if (customDataFailed) {
        throw customDataError;
      }

      const committedRunItem = new RunToolCallOutputItem(
        rawItem,
        agent,
        toolOutput,
        customData,
        executionStatus,
      );

      const nestedRunResult = consumeAgentToolRunResult(toolRun.toolCall) as
        RunResult<TContext, Agent<TContext, any>> | undefined;
      const nestedInterruptions = nestedRunResult?.interruptions;
      if (checkpoint && !nestedInterruptions?.length)
        deps.batch.advanced = true;
      let saveNestedCheckpoint: (() => void) | undefined;
      if (nestedRunResult && nestedInterruptions?.length) {
        // A provider can yield after the child checks its graph. Only the
        // completed snapshot transfers responsibility for the saved sessions.
        let snapshot;
        let serialized: string;
        try {
          snapshot = nestedRunResult.state._serializeForCheckpoint();
          serialized = JSON.stringify(snapshot);
        } catch (error) {
          deps.batch.failure ??= { error };
          throw error;
        }
        const [stateKey, ...aliases] =
          stateKeys.length > 0 ? stateKeys : [toolName];
        saveNestedCheckpoint = () =>
          state.setPendingAgentToolRun(
            stateKey,
            toolRun.toolCall.callId,
            serialized,
            aliases,
          );
        if (
          snapshot.generatedItems.some(
            (item) =>
              item.type === 'tool_call_output_item' &&
              item.callbackOutputFormat === 'display',
          )
        ) {
          // Replace the previous child checkpoint so a retry cannot replay completed work.
          saveNestedCheckpoint();
          throw new UserError(
            'Cannot request approval for the nested agent tool because its checkpoint cannot preserve a completed tool result for the toolUseBehavior callback. Return a JSON-compatible value from the child tool.',
          );
        }
      }

      const redactedBeforeToolEnd = refreshRedaction();
      // The end hook itself may fail, including on an ambiguous approval
      // lookup. Failure cleanup must not deliver a second end event.
      toolStarted = false;
      try {
        emitFunctionToolEnd(
          runner,
          applicationContext,
          agent,
          toolRun.tool,
          stringResult,
          toolRun.toolCall,
          refreshRedaction,
        );
        throwIfRedactionPromoted(redactedBeforeToolEnd);
      } catch (hookError) {
        if (isAmbiguousApprovalError(hookError)) throw hookError;
        if (
          state._currentStep?.type !== 'next_step_interruption' ||
          state._currentStep.data?.responseAccepted !== true
        ) {
          throwIfRedactionPromoted(redactedBeforeToolEnd);
          throw hookError;
        }
        const callRunItem = new RunToolCallItem(
          toolRun.toolCall,
          agent as Agent<any, any>,
        );
        const checkpointItems = state._generatedItems.some(
          (item) =>
            item instanceof RunToolCallItem &&
            item.agent === agent &&
            item.rawItem.type === 'function_call' &&
            item.rawItem.callId === toolRun.toolCall.callId,
        )
          ? [committedRunItem]
          : [callRunItem, committedRunItem];
        state._generatedItems.push(...checkpointItems);
        state._commitToolInvocations(checkpointItems);
        committedOutputOnFailure = true;
        throw hookError;
      }

      if (span && runner.config.traceIncludeSensitiveData) {
        span.spanData.output = stringResult;
      }

      const functionResult: FunctionToolResult<TContext> = {
        type: 'function_output' as const,
        tool: toolRun.tool,
        output: toolOutput,
        runItem: committedRunItem,
      };

      if (nestedRunResult) {
        functionResult.agentRunResult = nestedRunResult;
        if (saveNestedCheckpoint && nestedInterruptions) {
          for (const item of nestedInterruptions) {
            state._context._adoptMcpApprovalRequest(item);
          }
          functionResult.interruptions = nestedInterruptions;
          saveNestedCheckpoint();
          rememberAgentToolSessions(
            state,
            toolRun.toolCall.callId,
            nestedRunResult.state,
            checkpoint,
          );
        } else {
          // An explicit workspace can replace the current session without
          // claiming an earlier gateway's retained handle. Collect it before
          // removing the checkpoint and release it only on batch commit.
          collectFinishedChildSessions(
            deps.batch,
            state,
            toolRun.toolCall.callId,
          );
          for (const stateKey of stateKeys) {
            state.clearPendingAgentToolRun(stateKey, toolRun.toolCall.callId);
          }
        }
      }

      return functionResult;
    } catch (error) {
      const invalidOutputFailure = getInvalidToolOutputFailure(error);
      if (invalidOutputFailure) {
        onInvalidOutputFailure?.(invalidOutputFailure);
      }
      if (committedOutputOnFailure) {
        throw error;
      }
      if (cancellationFinalizationAttempted) {
        throw error;
      }
      if (isSiblingCancellationSignal(signal) && invocationPending) {
        return buildSiblingCancellationResult();
      }
      const redacted = refreshRedaction();
      const errorResult = redacted
        ? REDACTED_TOOL_ERROR_MESSAGE
        : String(error);
      span?.setError({
        message: 'Error running tool',
        data: {
          tool_name: traceToolName,
          error: errorResult,
        },
      });

      // A failure before the start hooks, such as an input guardrail tripwire, emits no end.
      if (toolStarted) {
        try {
          emitFunctionToolEnd(
            runner,
            applicationContext,
            agent,
            toolRun.tool,
            errorResult,
            toolRun.toolCall,
            refreshRedaction,
          );
        } catch (hookError) {
          if (isAmbiguousApprovalError(hookError)) throw hookError;
          if (refreshRedaction() && invalidInputFailure) {
            throw invalidInputFailure.error;
          }
          throw hookError;
        }
      }

      if (
        !isAmbiguousApprovalError(error) &&
        refreshRedaction() &&
        invalidInputFailure &&
        !isToolTimeoutError(error) &&
        error !== preservedLifecycleError
      ) {
        throw invalidInputFailure.error;
      }
      throw error;
    }
  });
}

/**
 * @internal
 */
// Internal helper: dispatch a computer action and return a screenshot (sync/async)
async function _runComputerActionAndScreenshot(
  computer: Computer,
  toolCall: protocol.ComputerUseCallItem,
  runContext: RunContext,
  signal?: AbortSignal,
): Promise<{ type: 'completed'; output: string } | { type: 'cancelled' }> {
  for (const action of getComputerToolActions(toolCall)) {
    if (signal?.aborted) {
      return { type: 'cancelled' };
    }
    switch (action.type) {
      case 'click':
        await computer.click(action.x, action.y, action.button, runContext);
        break;
      case 'double_click':
        await computer.doubleClick(action.x, action.y, runContext);
        break;
      case 'drag':
        await computer.drag(
          action.path.map((p: any) => [p.x, p.y]),
          runContext,
        );
        break;
      case 'keypress':
        await computer.keypress(action.keys, runContext);
        break;
      case 'move':
        await computer.move(action.x, action.y, runContext);
        break;
      case 'screenshot':
        // Screenshot actions are no-ops; capture the final state after the batch.
        break;
      case 'scroll':
        await computer.scroll(
          action.x,
          action.y,
          action.scroll_x,
          action.scroll_y,
          runContext,
        );
        break;
      case 'type':
        await computer.type(action.text, runContext);
        break;
      case 'wait':
        await computer.wait(runContext);
        break;
      default:
        action satisfies never;
        break;
    }
    if (signal?.aborted) {
      return { type: 'cancelled' };
    }
  }

  if (signal?.aborted) {
    return { type: 'cancelled' };
  }
  if (typeof computer.screenshot === 'function') {
    const screenshot = await computer.screenshot(runContext);
    if (signal?.aborted) {
      return { type: 'cancelled' };
    }
    if (typeof screenshot !== 'undefined') {
      return { type: 'completed', output: screenshot };
    }
  }

  throw new Error('Computer does not implement screenshot()');
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.toString();
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function getTraceToolError(
  traceIncludeSensitiveData: boolean,
  errorMessage: string,
): string {
  return traceIncludeSensitiveData ? errorMessage : REDACTED_TOOL_ERROR_MESSAGE;
}

function markToolSpanCancelled(span?: Span<FunctionSpanData>): void {
  if (span?.error === null) {
    span.setError({ message: 'Function span cancelled' });
  }
}

function withLocalActionSpan<T>(
  runContext: RunContext,
  approval: RunToolApprovalItem,
  toolName: string,
  runner: Runner,
  traceName: string,
  fn: (span?: Span<FunctionSpanData>) => Promise<T>,
): Promise<T> {
  const callId = getToolCallKey(approval.rawItem);
  const work = () => withToolFunctionSpan(runner, traceName, fn);
  return callId
    ? runContext._withLocalCall(approval, toolName, callId, work)
    : work();
}

async function withToolFunctionSpan<T>(
  runner: Runner,
  toolName: string,
  fn: (span?: Span<FunctionSpanData>) => Promise<T>,
  parent?: Span<any>,
): Promise<T> {
  if (runner.config.tracingDisabled || (!getCurrentTrace() && !parent)) {
    return fn();
  }

  return withFunctionSpan(
    async (span) => {
      try {
        return await fn(span);
      } catch (error) {
        // Escaping callbacks must not fall through to generic error capture.
        if (!runner.config.traceIncludeSensitiveData && span.error === null) {
          span.setError({
            message: 'Error running tool',
            data: {
              tool_name: toolName,
              error: REDACTED_TOOL_ERROR_MESSAGE,
            },
          });
        }
        throw error;
      }
    },
    {
      data: {
        name: toolName,
      },
    },
    parent,
  );
}

async function withTracedFunctionTool<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  fn: (
    span: Span<FunctionSpanData> | undefined,
    toolName: string,
  ) => Promise<FunctionToolResult<TContext>>,
): Promise<FunctionToolResult<TContext>> {
  const toolName = getFunctionToolTraceName(toolRun);
  const { callId } = toolRun.toolCall;
  return withToolFunctionSpan(
    deps.runner,
    toolName,
    (span) => {
      const pending = span?._notifyFunctionToolCallId?.(callId);
      if (!pending) return fn(span, toolName);
      return pending.then(() =>
        deps.signal?.aborted
          ? buildFunctionCancellationResult(deps, toolRun, span)
          : fn(span, toolName),
      );
    },
    getRunStateTurnSpanParent(deps.state) ?? deps.state._currentAgentSpan,
  );
}

type ApprovalResolution = 'approved' | 'rejected' | 'pending' | 'cancelled';

type LocalApprovalDecision = {
  approve?: boolean;
  reason?: string;
};

async function resolveToolApproval(options: {
  runContext: RunContext;
  toolName: string;
  approvalItem: RunToolApprovalItem;
  needsApproval: () => Promise<boolean>;
  onApproval?:
    | ((
        runContext: RunContext,
        approvalItem: RunToolApprovalItem,
      ) => Promise<LocalApprovalDecision>)
    | undefined;
  isCancelled?: () => boolean;
  cancelOnNeedsApprovalError?: boolean;
}): Promise<ApprovalResolution> {
  const {
    runContext,
    toolName,
    approvalItem,
    needsApproval,
    onApproval,
    isCancelled,
  } = options;

  const existingApproval = runContext._resolveToolInvocationApproval(
    approvalItem.agent,
    toolName,
    approvalItem.rawItem,
  );

  if (existingApproval === true) {
    return 'approved';
  }
  if (existingApproval === false) {
    return 'rejected';
  }

  let approvalRequired: boolean;
  try {
    approvalRequired = await needsApproval();
  } catch (error) {
    // Only sibling cancellation takes precedence over a failing policy.
    if (options.cancelOnNeedsApprovalError && isCancelled?.()) {
      return 'cancelled';
    }
    throw error;
  }
  if (isCancelled?.()) {
    return 'cancelled';
  }
  if (!approvalRequired) {
    return 'approved';
  }

  if (onApproval) {
    const decision = await onApproval(
      runContext._applicationContext(),
      approvalItem,
    );
    if (isCancelled?.()) {
      return 'cancelled';
    }
    if (decision.approve === true) {
      runContext._localDecisionOwner().approveTool(approvalItem);
    } else if (decision.approve === false) {
      const reason =
        typeof decision.reason === 'string' && decision.reason.length > 0
          ? decision.reason
          : undefined;
      runContext
        ._localDecisionOwner()
        .rejectTool(
          approvalItem,
          reason === undefined ? undefined : { message: reason },
        );
    }
  }

  const approval = runContext._resolveToolInvocationApproval(
    approvalItem.agent,
    toolName,
    approvalItem.rawItem,
  );

  if (approval === true) {
    return 'approved';
  }
  if (approval === false) {
    return 'rejected';
  }
  return 'pending';
}

type ApprovalDecisionResult =
  | { status: 'approved' }
  | { status: 'pending' | 'rejected' | 'cancelled'; item: RunItem };

async function handleToolApprovalDecision(options: {
  runContext: RunContext;
  toolName: string;
  approvalItem: RunToolApprovalItem;
  needsApproval: () => Promise<boolean>;
  onApproval?:
    | ((
        runContext: RunContext,
        approvalItem: RunToolApprovalItem,
      ) => Promise<LocalApprovalDecision>)
    | undefined;
  buildRejectionItem: () => Promise<RunItem> | RunItem;
  isCancelled?: () => boolean;
  cancelOnNeedsApprovalError?: boolean;
  buildCancellationItem?: () => RunItem;
}): Promise<ApprovalDecisionResult> {
  const {
    runContext,
    toolName,
    approvalItem,
    needsApproval,
    onApproval,
    buildRejectionItem,
    isCancelled,
    buildCancellationItem,
  } = options;

  const approvalState = await runContext._withLocalCall(
    approvalItem,
    toolName,
    getToolCallKey(approvalItem.rawItem) ?? '',
    () =>
      resolveToolApproval({
        runContext,
        toolName,
        approvalItem,
        needsApproval,
        onApproval,
        isCancelled,
        cancelOnNeedsApprovalError: options.cancelOnNeedsApprovalError,
      }),
  );

  if (isCancelled?.()) {
    return {
      status: 'cancelled',
      item: buildCancellationItem?.() ?? approvalItem,
    };
  }
  if (approvalState === 'cancelled') {
    return {
      status: 'cancelled',
      item: buildCancellationItem?.() ?? approvalItem,
    };
  }
  if (approvalState === 'rejected') {
    return { status: 'rejected', item: await buildRejectionItem() };
  }
  if (approvalState === 'pending') {
    return { status: 'pending', item: approvalItem };
  }
  return { status: 'approved' };
}

function emitToolStart(
  runner: Runner,
  runContext: RunContext,
  agent: Agent<any, any>,
  tool: Tool<any>,
  toolCall: protocol.ToolCallItem,
): void {
  runner.emit('agent_tool_start', runContext, agent, tool, { toolCall });
  if (typeof agent.emit === 'function') {
    agent.emit('agent_tool_start', runContext, tool, { toolCall });
  }
}

function markActionStarted(runner: Runner, state?: RunState<any, any>): void {
  if (state?._currentStep) advancedApprovalSteps.add(state._currentStep);
  const checkpoint = agentToolCheckpoints.get(runner);
  if (checkpoint) checkpoint.batch.advanced = true;
}

function startLocalAction(
  runner: Runner,
  runContext: RunContext,
  agent: Agent<any, any>,
  tool: Tool<any>,
  toolCall: protocol.ToolCallItem,
  signal?: AbortSignal,
  span?: Span<FunctionSpanData>,
  state?: RunState<any, any>,
): boolean {
  if (signal?.aborted) {
    markToolSpanCancelled(span);
    return false;
  }
  emitToolStart(runner, runContext, agent, tool, toolCall);
  // A synchronous start hook can cancel the run before the host action starts.
  if (signal?.aborted) {
    if (span && runner.config.traceIncludeSensitiveData) {
      span.spanData.output = 'aborted';
    }
    emitToolEnd(runner, runContext, agent, tool, 'aborted', toolCall);
    markToolSpanCancelled(span);
    return false;
  }
  markActionStarted(runner, state);
  return true;
}

function emitToolEnd(
  runner: Runner,
  runContext: RunContext,
  agent: Agent<any, any>,
  tool: Tool<any>,
  output: string,
  toolCall: protocol.ToolCallItem,
): void {
  runner.emit('agent_tool_end', runContext, agent, tool, output, { toolCall });
  if (typeof agent.emit === 'function') {
    agent.emit('agent_tool_end', runContext, tool, output, { toolCall });
  }
}

function emitFunctionToolStart(
  runner: Runner,
  runContext: RunContext,
  agent: Agent<any, any>,
  tool: FunctionTool<any, any, any>,
  toolCall: protocol.FunctionCallItem,
  refreshRedaction: () => boolean,
): void {
  runner.emit('agent_tool_start', runContext, agent, tool, {
    toolCall: getFunctionToolCallbackToolCall(toolCall, refreshRedaction()),
  });
  if (typeof agent.emit === 'function') {
    agent.emit('agent_tool_start', runContext, tool, {
      toolCall: getFunctionToolCallbackToolCall(toolCall, refreshRedaction()),
    });
  }
}

function emitFunctionToolEnd(
  runner: Runner,
  runContext: RunContext,
  agent: Agent<any, any>,
  tool: FunctionTool<any, any, any>,
  output: string,
  toolCall: protocol.FunctionCallItem,
  refreshRedaction: () => boolean,
  redactionSafeOutput = false,
): void {
  const redactedBeforeRunnerHook = refreshRedaction();
  runner.emit('agent_tool_end', runContext, agent, tool, output, {
    toolCall: getFunctionToolCallbackToolCall(
      toolCall,
      redactedBeforeRunnerHook,
    ),
  });
  if (typeof agent.emit === 'function') {
    const redactedBeforeAgentHook = refreshRedaction();
    agent.emit(
      'agent_tool_end',
      runContext,
      tool,
      !redactionSafeOutput &&
        !redactedBeforeRunnerHook &&
        redactedBeforeAgentHook
        ? REDACTED_TOOL_ERROR_MESSAGE
        : output,
      {
        toolCall: getFunctionToolCallbackToolCall(
          toolCall,
          redactedBeforeAgentHook,
        ),
      },
    );
  }
}

function getToolCallKey(toolCall: protocol.ToolCallItem): string | undefined {
  if ('callId' in toolCall && typeof toolCall.callId === 'string') {
    return toolCall.callId;
  }
  if ('id' in toolCall && typeof toolCall.id === 'string') {
    return toolCall.id;
  }
  return undefined;
}

export async function executeShellActions(
  agent: Agent<any, any>,
  actions: ToolRunShell[],
  runner: Runner,
  runContext: RunContext,
  customLogger: Logger | undefined = undefined,
  toolErrorFormatter?: ToolErrorFormatter,
  signal?: AbortSignal,
  state?: RunState<any, any>,
): Promise<RunItem[]> {
  const applicationContext = runContext._applicationContext();
  const _logger = customLogger ?? logger;
  const results: RunItem[] = [];

  for (const action of actions) {
    const shellTool = action.shell;
    const toolCall = action.toolCall;
    const buildCancellationItem = () =>
      new RunToolCallOutputItem(
        buildShellAbortResult(toolCall),
        agent,
        'aborted',
      );
    if (signal?.aborted) {
      results.push(buildCancellationItem());
      continue;
    }
    const toolCallKey = getToolCallKey(toolCall) ?? toolCall.callId;
    if (!shellTool.shell) {
      _logger.warn(
        `Skipping shell action for tool "${shellTool.name}" because no local shell implementation is configured.`,
      );
      continue;
    }
    const approvalItem = new RunToolApprovalItem(
      toolCall,
      agent,
      shellTool.name,
    );
    const approvalDecision = await handleToolApprovalDecision({
      runContext,
      toolName: shellTool.name,
      approvalItem,
      needsApproval: () =>
        runnerApprovalPolicy(shellTool.needsApproval).call(
          shellTool,
          applicationContext,
          toolCall.action,
          toolCallKey,
        ),
      onApproval: shellTool.onApproval,
      isCancelled: () => signal?.aborted ?? false,
      buildCancellationItem,
      buildRejectionItem: async () => {
        const response = await resolveApprovalRejectionMessage({
          runContext,
          toolType: 'shell',
          approvalItem,
          toolName: shellTool.name,
          callId: toolCallKey,
          toolErrorFormatter,
        });
        const rejectionOutput: protocol.ShellCallOutputContent = {
          stdout: '',
          stderr: response,
          outcome: { type: 'exit', exitCode: null },
        };
        return new RunToolCallOutputItem(
          {
            type: 'shell_call_output',
            callId: toolCallKey,
            output: [rejectionOutput],
            ...(toolCall.caller ? { caller: toolCall.caller } : {}),
          },
          agent,
          response,
        );
      },
    });

    if (approvalDecision.status !== 'approved') {
      results.push(approvalDecision.item);
      continue;
    }

    const shellItem = await withLocalActionSpan(
      runContext,
      approvalItem,
      shellTool.name,
      runner,
      shellTool.name,
      async (span) => {
        if (span && runner.config.traceIncludeSensitiveData) {
          span.spanData.input = JSON.stringify(toolCall.action);
        }

        if (
          !startLocalAction(
            runner,
            applicationContext,
            agent,
            shellTool,
            toolCall,
            signal,
            span,
            state,
          )
        ) {
          return buildCancellationItem();
        }

        let shellOutputs: ShellResult['output'] | undefined;
        const providerMeta: Record<string, unknown> = {};
        let maxOutputLength: number | undefined;

        try {
          const shellResult = await shellTool.shell.run(toolCall.action);
          shellOutputs = shellResult.output ?? [];

          if (shellResult.providerData) {
            Object.assign(providerMeta, shellResult.providerData);
          }

          if (typeof shellResult.maxOutputLength === 'number') {
            maxOutputLength = shellResult.maxOutputLength;
          }
        } catch (err) {
          if (isAmbiguousApprovalError(err)) throw err;
          const errorText = toErrorMessage(err);
          const traceError = getTraceToolError(
            runner.config.traceIncludeSensitiveData,
            errorText,
          );
          shellOutputs = [
            {
              stdout: '',
              stderr: errorText,
              outcome: { type: 'exit', exitCode: null },
            },
          ];
          span?.setError({
            message: 'Error running tool',
            data: {
              tool_name: shellTool.name,
              error: traceError,
            },
          });
          logToolActionError(_logger, 'Failed to execute shell action:', err);
        }

        shellOutputs = shellOutputs ?? [];
        const output = JSON.stringify(shellOutputs);
        emitToolEnd(
          runner,
          applicationContext,
          agent,
          shellTool,
          output,
          toolCall,
        );

        if (span && runner.config.traceIncludeSensitiveData) {
          span.spanData.output = output;
        }

        const rawItem: protocol.ShellCallResultItem = {
          type: 'shell_call_output',
          callId: toolCallKey,
          output: shellOutputs ?? [],
          ...(toolCall.caller ? { caller: toolCall.caller } : {}),
        };

        if (typeof maxOutputLength === 'number') {
          rawItem.maxOutputLength = maxOutputLength;
        }

        if (Object.keys(providerMeta).length > 0) {
          rawItem.providerData = providerMeta;
        }

        return new RunToolCallOutputItem(
          rawItem,
          agent,
          rawItem.output,
          undefined,
          'executed',
        );
      },
    );

    results.push(shellItem);
  }

  return results;
}

export async function executeApplyPatchOperations(
  agent: Agent<any, any>,
  actions: ToolRunApplyPatch[],
  runner: Runner,
  runContext: RunContext,
  customLogger: Logger | undefined = undefined,
  toolErrorFormatter?: ToolErrorFormatter,
  signal?: AbortSignal,
  state?: RunState<any, any>,
): Promise<RunItem[]> {
  const applicationContext = runContext._applicationContext();
  const _logger = customLogger ?? logger;
  const results: RunItem[] = [];

  for (const action of actions) {
    const applyPatchTool = action.applyPatch;
    const toolCall = action.toolCall;
    const buildCancellationItem = () =>
      new RunToolCallOutputItem(
        buildApplyPatchAbortResult(toolCall),
        agent,
        'aborted',
      );
    if (signal?.aborted) {
      results.push(buildCancellationItem());
      continue;
    }
    const toolCallKey = getToolCallKey(toolCall) ?? toolCall.callId;
    const editorContext = {
      runContext: applicationContext,
      toolCallId: toolCallKey,
    };
    const approvalItem = new RunToolApprovalItem(
      toolCall,
      agent,
      applyPatchTool.name,
    );
    const approvalDecision = await handleToolApprovalDecision({
      runContext,
      toolName: applyPatchTool.name,
      approvalItem,
      needsApproval: () =>
        runnerApprovalPolicy(applyPatchTool.needsApproval).call(
          applyPatchTool,
          applicationContext,
          toolCall.operation,
          toolCallKey,
        ),
      onApproval: applyPatchTool.onApproval,
      isCancelled: () => signal?.aborted ?? false,
      buildCancellationItem,
      buildRejectionItem: async () => {
        const response = await resolveApprovalRejectionMessage({
          runContext,
          toolType: 'apply_patch',
          approvalItem,
          toolName: applyPatchTool.name,
          callId: toolCallKey,
          toolErrorFormatter,
        });
        return new RunToolCallOutputItem(
          {
            type: 'apply_patch_call_output',
            callId: toolCallKey,
            status: 'failed',
            output: response,
            ...(toolCall.caller ? { caller: toolCall.caller } : {}),
          },
          agent,
          response,
        );
      },
    });

    if (approvalDecision.status !== 'approved') {
      results.push(approvalDecision.item);
      continue;
    }

    const applyPatchItem = await withLocalActionSpan(
      runContext,
      approvalItem,
      applyPatchTool.name,
      runner,
      applyPatchTool.name,
      async (span) => {
        if (span && runner.config.traceIncludeSensitiveData) {
          span.spanData.input = JSON.stringify(toolCall.operation);
        }

        if (
          !startLocalAction(
            runner,
            applicationContext,
            agent,
            applyPatchTool,
            toolCall,
            signal,
            span,
            state,
          )
        ) {
          return buildCancellationItem();
        }

        let status: 'completed' | 'failed' = 'completed';
        let output = '';

        try {
          let result: ApplyPatchResult | void;
          switch (toolCall.operation.type) {
            case 'create_file':
              result = await applyPatchTool.editor.createFile(
                toolCall.operation,
                editorContext,
              );
              break;
            case 'update_file':
              result = await applyPatchTool.editor.updateFile(
                toolCall.operation,
                editorContext,
              );
              break;
            case 'delete_file':
              result = await applyPatchTool.editor.deleteFile(
                toolCall.operation,
                editorContext,
              );
              break;
            default:
              throw new Error('Unsupported apply_patch operation');
          }

          if (result && typeof result.status === 'string') {
            status = result.status;
          }

          if (result && typeof result.output === 'string') {
            output = result.output;
          }
        } catch (err) {
          if (isAmbiguousApprovalError(err)) throw err;
          status = 'failed';
          output = toErrorMessage(err);
          const traceError = getTraceToolError(
            runner.config.traceIncludeSensitiveData,
            output,
          );
          span?.setError({
            message: 'Error running tool',
            data: {
              tool_name: applyPatchTool.name,
              error: traceError,
            },
          });
          logToolActionError(
            _logger,
            'Failed to execute apply_patch operation:',
            err,
          );
        }

        const rawItem: protocol.ApplyPatchCallResultItem = {
          type: 'apply_patch_call_output',
          callId: toolCallKey,
          status,
          ...(toolCall.caller ? { caller: toolCall.caller } : {}),
        };

        if (output) {
          rawItem.output = output;
        }

        const customData = await maybeExtractToolOutputCustomData(
          applyPatchTool.customDataExtractor,
          {
            runContext: applicationContext,
            tool: applyPatchTool,
            operation: cloneForCustomDataContext(toolCall.operation),
            output,
            status,
            rawItem: cloneForCustomDataContext(rawItem),
          } satisfies ApplyPatchToolCustomDataContext,
        );

        emitToolEnd(
          runner,
          applicationContext,
          agent,
          applyPatchTool,
          output,
          toolCall,
        );

        if (span && runner.config.traceIncludeSensitiveData) {
          span.spanData.output = output;
        }

        return new RunToolCallOutputItem(
          rawItem,
          agent,
          output,
          customData,
          'executed',
        );
      },
    );

    results.push(applyPatchItem);
  }

  return results;
}

/**
 * @internal
 * Executes any computer-use actions emitted by the model and returns the resulting items so
 * the run history reflects the computer session.
 */
export async function executeComputerActions(
  agent: Agent<any, any>,
  actions: ToolRunComputer[],
  runner: Runner,
  runContext: RunContext,
  customLogger: Logger | undefined = undefined,
  toolErrorFormatter?: ToolErrorFormatter,
  signal?: AbortSignal,
  onFatalFailure?: (error?: unknown) => void,
  state?: RunState<any, any>,
): Promise<RunItem[]> {
  const applicationContext = runContext._applicationContext();
  const _logger = customLogger ?? logger;
  const results: RunItem[] = [];
  for (const action of actions) {
    const toolCall = action.toolCall;
    const computerTool = action.computer;
    if (signal?.aborted) {
      results.push(buildComputerCancellationItem(agent, toolCall));
      continue;
    }
    const computerActions = getComputerToolActions(toolCall);
    let cachedRejectionMessage: string | undefined;
    const getRejectionMessage = async () => {
      if (typeof cachedRejectionMessage === 'string') {
        return cachedRejectionMessage;
      }
      cachedRejectionMessage = await resolveApprovalRejectionMessage({
        runContext,
        toolType: 'computer',
        approvalItem,
        toolName: computerTool.name,
        callId: toolCall.callId,
        toolErrorFormatter,
      });
      return cachedRejectionMessage;
    };
    const buildRejectionItem = (rejectionMessage: string) => {
      const rejectionOutput: protocol.ComputerToolOutput = {
        type: 'computer_screenshot',
        data: COMPUTER_FALLBACK_SCREENSHOT_DATA_URL,
        providerData: {
          approvalStatus: 'rejected',
          message: rejectionMessage,
        },
      };
      const rawItem: protocol.ComputerCallResultItem = {
        type: 'computer_call_result',
        callId: toolCall.callId,
        output: rejectionOutput,
      };
      return new RunToolCallOutputItem(
        rawItem,
        agent,
        COMPUTER_FALLBACK_SCREENSHOT_DATA_URL,
      );
    };
    const pendingSafetyChecks = getPendingSafetyChecks(toolCall);
    const approvalItem = new RunToolApprovalItem(
      toolCall,
      agent,
      computerTool.name,
    );
    const needsApprovalCandidate = (computerTool as { needsApproval?: unknown })
      .needsApproval;
    const approvalDecision = await handleToolApprovalDecision({
      runContext,
      toolName: computerTool.name,
      approvalItem,
      needsApproval: async () => {
        if (typeof needsApprovalCandidate !== 'function') {
          return typeof needsApprovalCandidate === 'boolean'
            ? needsApprovalCandidate
            : false;
        }
        let firstError: { value: unknown } | undefined;
        const approvalResults = await Promise.allSettled(
          computerActions.map(async (computerAction) => {
            try {
              return await runnerApprovalPolicy(
                needsApprovalCandidate as (
                  runContext: RunContext,
                  action: protocol.ComputerAction,
                  callId?: string,
                ) => Promise<boolean>,
              )(applicationContext, computerAction, toolCall.callId);
            } catch (error) {
              if (!firstError) {
                firstError = { value: error };
                onFatalFailure?.(error);
              }
              throw error;
            }
          }),
        );
        if (firstError) {
          throw firstError.value;
        }
        return approvalResults.some(
          (result) => result.status === 'fulfilled' && result.value,
        );
      },
      buildRejectionItem: async () =>
        buildRejectionItem(await getRejectionMessage()),
      isCancelled: () => isSiblingCancellationSignal(signal),
      cancelOnNeedsApprovalError: true,
      buildCancellationItem: () =>
        buildComputerCancellationItem(agent, toolCall),
    });

    if (isSiblingCancellationSignal(signal)) {
      results.push(buildComputerCancellationItem(agent, toolCall));
      continue;
    }

    if (approvalDecision.status === 'rejected') {
      const rejectionMessage = await getRejectionMessage();
      if (isSiblingCancellationSignal(signal)) {
        results.push(buildComputerCancellationItem(agent, toolCall));
        continue;
      }
      results.push(approvalDecision.item);
      results.push(
        new RunMessageOutputItem(assistant(rejectionMessage), agent),
      );
      continue;
    }

    if (approvalDecision.status === 'pending') {
      results.push(approvalDecision.item);
      continue;
    }

    if (approvalDecision.status === 'cancelled') {
      results.push(approvalDecision.item);
      continue;
    }

    const computerItem = await withLocalActionSpan(
      runContext,
      approvalItem,
      computerTool.name,
      runner,
      COMPUTER_TRACE_NAME,
      async (span) => {
        if (span && runner.config.traceIncludeSensitiveData) {
          const traceInput = getComputerTraceInputPayload(toolCall);
          span.spanData.input =
            typeof traceInput === 'undefined' ? '' : JSON.stringify(traceInput);
        }

        if (signal?.aborted) {
          markToolSpanCancelled(span);
          return buildComputerCancellationItem(agent, toolCall);
        }

        // Hooks: on_tool_start (global + agent)
        emitToolStart(
          runner,
          applicationContext,
          agent,
          computerTool,
          toolCall,
        );

        let cancellationFinalizationAttempted = false;
        const buildStartedCancellationItem = () => {
          const item = buildComputerCancellationItem(agent, toolCall);
          cancellationFinalizationAttempted = true;
          if (span && runner.config.traceIncludeSensitiveData) {
            span.spanData.output = 'aborted';
          }
          emitToolEnd(
            runner,
            applicationContext,
            agent,
            computerTool,
            'aborted',
            toolCall,
          );
          markToolSpanCancelled(span);
          return item;
        };

        let acknowledgedSafetyChecks: ComputerSafetyCheck[] | false | undefined;
        try {
          acknowledgedSafetyChecks =
            pendingSafetyChecks && pendingSafetyChecks.length > 0
              ? await resolveSafetyCheckAcknowledgements({
                  runContext: applicationContext,
                  toolCall,
                  pendingSafetyChecks,
                  onSafetyCheck: computerTool.onSafetyCheck,
                })
              : undefined;
        } catch (error) {
          if (isSiblingCancellationSignal(signal)) {
            return buildStartedCancellationItem();
          }
          if (!runner.config.traceIncludeSensitiveData) {
            span?.setError({
              message: 'Error running tool',
              data: {
                tool_name: COMPUTER_TRACE_NAME,
                error: REDACTED_TOOL_ERROR_MESSAGE,
              },
            });
          }
          throw error;
        }
        if (signal?.aborted) {
          return buildStartedCancellationItem();
        }

        if (acknowledgedSafetyChecks === false) {
          const rejectionMessage = await getRejectionMessage();
          if (signal?.aborted) {
            return buildStartedCancellationItem();
          }
          const rejectionItem = buildRejectionItem(rejectionMessage);
          emitToolEnd(
            runner,
            applicationContext,
            agent,
            computerTool,
            rejectionMessage,
            toolCall,
          );
          if (span && runner.config.traceIncludeSensitiveData) {
            span.spanData.output = rejectionMessage;
          }
          return [
            rejectionItem,
            new RunMessageOutputItem(assistant(rejectionMessage), agent),
          ];
        }

        // Run the action and get screenshot.
        let output: string;
        try {
          const computer = await resolveComputer({
            owner: state?._computerOwner,
            tool: computerTool,
            runContext: applicationContext,
          });
          if (signal?.aborted) {
            return buildStartedCancellationItem();
          }
          markActionStarted(runner, state);
          const actionResult = await _runComputerActionAndScreenshot(
            computer,
            toolCall,
            applicationContext,
            signal,
          );
          if (signal?.aborted || actionResult.type === 'cancelled') {
            return buildStartedCancellationItem();
          }
          output = actionResult.output;
        } catch (err) {
          if (
            isAmbiguousApprovalError(err) ||
            cancellationFinalizationAttempted
          ) {
            throw err;
          }
          if (signal?.aborted) {
            return buildStartedCancellationItem();
          }
          logToolActionError(
            _logger,
            'Failed to execute computer action:',
            err,
          );
          output = '';
          const errorText = toErrorMessage(err);
          const traceError = getTraceToolError(
            runner.config.traceIncludeSensitiveData,
            errorText,
          );
          span?.setError({
            message: 'Error running tool',
            data: {
              tool_name: COMPUTER_TRACE_NAME,
              error: traceError,
            },
          });
        }

        // Return the screenshot as a data URL when available; fall back to an empty string on failures.
        const imageUrl = output ? `data:image/png;base64,${output}` : '';
        const rawItem: protocol.ComputerCallResultItem = {
          type: 'computer_call_result',
          callId: toolCall.callId,
          output: { type: 'computer_screenshot', data: imageUrl },
        };
        if (acknowledgedSafetyChecks && acknowledgedSafetyChecks.length > 0) {
          rawItem.providerData = {
            acknowledgedSafetyChecks,
          };
        }
        let customData: Awaited<
          ReturnType<typeof maybeExtractToolOutputCustomData>
        >;
        let customDataFailed = false;
        let customDataError: unknown;
        try {
          customData = await maybeExtractToolOutputCustomData(
            computerTool.customDataExtractor,
            {
              runContext: applicationContext,
              tool: computerTool,
              toolCall: cloneForCustomDataContext(toolCall),
              output: imageUrl,
              rawItem: cloneForCustomDataContext(rawItem),
            } satisfies ComputerToolCustomDataContext,
          );
        } catch (error) {
          customDataFailed = true;
          customDataError = error;
        }
        if (isSiblingCancellationSignal(signal)) {
          return buildStartedCancellationItem();
        }
        if (customDataFailed) {
          throw customDataError;
        }

        // Hooks: on_tool_end (global + agent)
        emitToolEnd(
          runner,
          applicationContext,
          agent,
          computerTool,
          output,
          toolCall,
        );

        if (span && runner.config.traceIncludeSensitiveData) {
          span.spanData.output = imageUrl;
        }

        return new RunToolCallOutputItem(
          rawItem,
          agent,
          imageUrl,
          customData,
          'executed',
        );
      },
    );

    results.push(
      ...(Array.isArray(computerItem) ? computerItem : [computerItem]),
    );
  }
  return results;
}

function buildComputerCancellationItem(
  agent: Agent<any, any>,
  toolCall: protocol.ComputerUseCallItem,
): RunToolCallOutputItem {
  const rawItem = buildComputerAbortResult(toolCall);
  return new RunToolCallOutputItem(rawItem, agent, 'aborted');
}

/**
 * @internal
 * Drives handoff calls by invoking the downstream agent and capturing any generated items so
 * the current agent can continue with the new context.
 */
export async function executeHandoffCalls<
  TContext,
  TOutput extends AgentOutputType,
>(
  agent: Agent<TContext, TOutput>,
  originalInput: string | AgentInputItem[],
  preStepItems: RunItem[],
  newStepItems: RunItem[],
  newResponse: ModelResponse,
  runHandoffs: ToolRunHandoff[],
  runner: Runner,
  runContext: RunContext<TContext>,
  parent?: Span<any>,
  validateHandoffAgent?: (agent: Agent<any, any>) => void,
  beforeInputFilter?: (input: HandoffInputData) => void,
  signal?: AbortSignal,
  state?: RunState<any, any>,
): Promise<import('./steps').SingleStepResult> {
  newStepItems = [...newStepItems];

  if (runHandoffs.length === 0) {
    logger.warn(
      'Incorrectly called executeHandoffCalls with no handoffs. This should not happen. Moving on.',
    );
    return new SingleStepResult(
      originalInput,
      newResponse,
      preStepItems,
      newStepItems,
      { type: 'next_step_run_again' },
    );
  }

  if (runHandoffs.length > 1) {
    const ignoredCallIds = new Set(
      runHandoffs.slice(1).map((handoff) => handoff.toolCall.callId),
    );
    // Drop ignored handoff requests from the step so they never persist to history.
    newStepItems = newStepItems.filter(
      (item) =>
        !(
          item instanceof RunHandoffCallItem &&
          ignoredCallIds.has(item.rawItem.callId)
        ),
    );
  }

  const actualHandoff = runHandoffs[0];

  return withHandoffSpan(
    async (handoffSpan) => {
      const handoff = actualHandoff.handoff;
      const inputFilter =
        handoff.inputFilter ?? runner.config.handoffInputFilter;
      if (inputFilter != null && typeof inputFilter !== 'function') {
        throw Object.assign(
          new UserError('Invalid handoff input filter: not callable'),
          {
            data: {
              details: 'not callable',
            },
          },
        );
      }

      validateHandoffAgent?.(handoff.agent);
      let newAgent: Agent<any, any>;
      try {
        // Handoff callbacks can commit external work before the child pauses.
        markActionStarted(runner, state);
        newAgent = await handoff.onInvokeHandoff(
          runContext,
          actualHandoff.toolCall.arguments,
        );
      } catch (error) {
        if (
          !handoff.errorFunction ||
          isAbortError(error) ||
          isAmbiguousApprovalError(error)
        ) {
          throw error;
        }
        signal?.throwIfAborted();
        const fatalInputError = getFatalHandoffInputError(error);
        if (fatalInputError !== undefined) throw fatalInputError;
        handoffSpan.setError({
          message: 'Handoff invocation failed',
          data: {},
        });
        const feedback = await handoff.errorFunction(runContext, error);
        signal?.throwIfAborted();
        newStepItems.push(
          new RunToolCallOutputItem(
            getToolCallOutputItem(actualHandoff.toolCall, feedback),
            agent,
            feedback,
            undefined,
            'executed',
          ),
        );
        return new SingleStepResult(
          originalInput,
          newResponse,
          preStepItems,
          newStepItems,
          {
            type: 'next_step_run_again',
          },
        );
      }
      validateHandoffAgent?.(newAgent);

      handoffSpan.spanData.to_agent = newAgent.name;

      if (runHandoffs.length > 1) {
        const requestedAgents = runHandoffs.map((h) => h.handoff.agentName);
        handoffSpan.setError({
          message: 'Multiple handoffs requested',
          data: {
            requested_agents: requestedAgents,
          },
        });
      }

      newStepItems.push(
        new RunHandoffOutputItem(
          getToolCallOutputItem(
            actualHandoff.toolCall,
            getTransferMessage(newAgent),
          ),
          agent,
          newAgent,
        ),
      );

      runner.emit('agent_handoff', runContext, agent, newAgent);
      agent.emit('agent_handoff', runContext, newAgent);

      const toolInvocationCommitItems = [...newStepItems];

      if (inputFilter != null) {
        logger.debug('Filtering inputs for handoff');

        const handoffInputData: HandoffInputData = {
          inputHistory: Array.isArray(originalInput)
            ? [...originalInput]
            : originalInput,
          preHandoffItems: [...preStepItems],
          newItems: [...newStepItems],
          runContext,
        };

        beforeInputFilter?.(handoffInputData);
        const filtered = inputFilter(handoffInputData);
        invalidateOutputItemNormalization([
          ...handoffInputData.preHandoffItems,
          ...handoffInputData.newItems,
        ]);

        originalInput = filtered.inputHistory;
        preStepItems = filtered.preHandoffItems;
        newStepItems = filtered.newItems;
      }

      return new SingleStepResult(
        originalInput,
        newResponse,
        preStepItems,
        newStepItems,
        { type: 'next_step_handoff', newAgent },
        undefined,
        toolInvocationCommitItems,
      );
    },
    {
      data: {
        from_agent: agent.name,
      },
    },
    parent,
  );
}

const NOT_FINAL_OUTPUT: ToolsToFinalOutputResult = {
  isFinalOutput: false,
  isInterrupted: undefined,
};

/**
 * Collects approval interruptions from tool execution results and any additional
 * RunItems (e.g., shell/apply_patch approval placeholders).
 */
export function collectInterruptions<TContext = UnknownContext>(
  toolResults: FunctionToolResult<TContext>[],
  additionalItems: RunItem[] = [],
): RunToolApprovalItem[] {
  const interruptions: RunToolApprovalItem[] = [];

  for (const item of additionalItems) {
    if (item instanceof RunToolApprovalItem) {
      interruptions.push(item);
    }
  }

  for (const result of toolResults) {
    if (result.runItem instanceof RunToolApprovalItem) {
      interruptions.push(result.runItem);
    }

    if (result.type === 'function_output') {
      if (Array.isArray(result.interruptions)) {
        interruptions.push(...result.interruptions);
      } else if (result.agentRunResult) {
        const nestedInterruptions = result.agentRunResult.interruptions;
        if (nestedInterruptions.length > 0) {
          interruptions.push(...nestedInterruptions);
        }
      }
    }
  }

  return interruptions;
}

/**
 * @internal
 * Determines whether tool executions produced a final agent output, triggered an interruption,
 * or whether the agent loop should continue collecting more responses.
 */
export async function checkForFinalOutputFromTools<
  TContext,
  TOutput extends AgentOutputType,
>(
  agent: Agent<TContext, TOutput>,
  toolResults: FunctionToolResult<TContext>[],
  state: RunState<TContext, Agent<TContext, TOutput>>,
  additionalInterruptions: RunItem[] = [],
): Promise<ToolsToFinalOutputResult> {
  recordPendingSessionWriteTerminalProducer(state, undefined);
  if (toolResults.length === 0 && additionalInterruptions.length === 0) {
    return NOT_FINAL_OUTPUT;
  }

  const interruptions = collectInterruptions(
    toolResults,
    additionalInterruptions,
  );

  if (interruptions.length > 0) {
    return {
      isFinalOutput: false,
      isInterrupted: true,
      interruptions,
    };
  }

  const finalizationResults = toolResults.filter((result) => {
    const rawItem = result.runItem.rawItem;
    return !(
      rawItem &&
      'caller' in rawItem &&
      rawItem.caller?.type === 'program'
    );
  });

  const isIncompleteFunctionResult = (result: FunctionToolResult<TContext>) => {
    const rawItem = result.runItem.rawItem;
    return (
      result.type === 'function_output' &&
      rawItem?.type === 'function_call_result' &&
      rawItem.status === 'incomplete'
    );
  };
  if (
    finalizationResults.length === 0 ||
    finalizationResults.some(isIncompleteFunctionResult)
  ) {
    return NOT_FINAL_OUTPUT;
  }

  if (agent.toolUseBehavior === 'run_llm_again') {
    return NOT_FINAL_OUTPUT;
  }

  const firstToolResult = finalizationResults[0];
  if (agent.toolUseBehavior === 'stop_on_first_tool') {
    if (firstToolResult?.type === 'function_output') {
      const stringOutput = toSmartString(firstToolResult.output);
      const callId = firstToolResult.runItem.rawItem?.callId;
      const functionOutputs = finalizationResults.flatMap((result) =>
        result.type === 'function_output' ? [result] : [],
      );
      const resultCallIds = functionOutputs.flatMap((result) =>
        result.runItem.rawItem?.callId ? [result.runItem.rawItem.callId] : [],
      );
      if (callId && resultCallIds.length === finalizationResults.length) {
        recordPendingSessionWriteTerminalProducer(state, {
          behavior: agent.toolUseBehavior,
          resultCallIds,
          resultItems: functionOutputs.map((result) => result.runItem),
          selectedCallId: callId,
          finalOutput: stringOutput,
        });
      }
      return {
        isFinalOutput: true,
        isInterrupted: undefined,
        finalOutput: stringOutput,
      };
    }
    return NOT_FINAL_OUTPUT;
  }

  const toolUseBehavior = agent.toolUseBehavior;
  if (typeof toolUseBehavior === 'object') {
    const stoppingTool = finalizationResults.find((r) => {
      return toolUseBehavior.stopAtToolNames.some((toolName) =>
        matchesFunctionToolName(r.tool, toolName),
      );
    });
    if (stoppingTool?.type === 'function_output') {
      const stringOutput = toSmartString(stoppingTool.output);
      const callId = stoppingTool.runItem.rawItem?.callId;
      if (callId) {
        recordPendingSessionWriteTerminalProducer(state, {
          behavior: toolUseBehavior,
          resultCallIds: [callId],
          resultItems: [stoppingTool.runItem],
          selectedCallId: callId,
          finalOutput: stringOutput,
        });
      }
      return {
        isFinalOutput: true,
        isInterrupted: undefined,
        finalOutput: stringOutput,
      };
    }
    return NOT_FINAL_OUTPUT;
  }

  if (typeof toolUseBehavior === 'function') {
    // The finalizer receives completed results after their individual
    // callbacks have returned. Expose just those decisions for its lifetime.
    const calls = finalizationResults.flatMap((result) =>
      result.type === 'function_output' && result.runItem.rawItem?.callId
        ? [
            {
              toolName:
                getFunctionToolStateKey(result.tool) ?? result.tool.name,
              callId: result.runItem.rawItem.callId,
            },
          ]
        : [],
    );
    const outcome = await state
      ._toolApprovalContext()
      ._withFunctionCalls(agent, calls, async () =>
        toolUseBehavior(
          state._context._applicationContext(),
          finalizationResults as FunctionToolResult[],
        ),
      );
    if (outcome.isFinalOutput) {
      const resultCallIds = finalizationResults.flatMap((result) =>
        result.type === 'function_output' && result.runItem.rawItem?.callId
          ? [result.runItem.rawItem.callId]
          : [],
      );
      if (resultCallIds.length === finalizationResults.length) {
        recordPendingSessionWriteTerminalProducer(state, {
          behavior: toolUseBehavior,
          resultCallIds,
          resultItems: finalizationResults.flatMap((result) =>
            result.type === 'function_output' ? [result.runItem] : [],
          ),
          finalOutput: outcome.finalOutput,
        });
      }
    }
    return outcome;
  }

  throw new UserError(`Invalid toolUseBehavior: ${toolUseBehavior}`, state);
}

function normalizeSafetyChecks(
  checks: unknown,
): ComputerSafetyCheck[] | undefined {
  if (!Array.isArray(checks)) {
    return undefined;
  }
  const normalized: ComputerSafetyCheck[] = [];
  for (const entry of checks) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = entry.id;
    const code = entry.code;
    if (!isNonEmptyString(id) || !isNonEmptyString(code)) {
      continue;
    }
    const message =
      'message' in entry && isNonEmptyString(entry.message)
        ? entry.message
        : undefined;
    const normalizedEntry: ComputerSafetyCheck = { ...entry, id, code };
    if (message) {
      normalizedEntry.message = message;
    }
    normalized.push(normalizedEntry);
  }
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeSafetyCheckResult(
  result: ComputerSafetyCheckResult,
): ComputerSafetyCheck[] | undefined {
  if (!result) {
    return undefined;
  }
  if (!isRecord(result)) {
    return undefined;
  }
  if ('acknowledgedSafetyChecks' in result) {
    return normalizeSafetyChecks(result.acknowledgedSafetyChecks);
  }
  if ('acknowledged_safety_checks' in result) {
    return normalizeSafetyChecks(result.acknowledged_safety_checks);
  }
  return undefined;
}

async function resolveSafetyCheckAcknowledgements(options: {
  runContext: RunContext;
  toolCall: protocol.ComputerUseCallItem;
  pendingSafetyChecks: ComputerSafetyCheck[];
  onSafetyCheck?: (args: {
    runContext: RunContext;
    pendingSafetyChecks: ComputerSafetyCheck[];
    toolCall: protocol.ComputerUseCallItem;
  }) => Promise<ComputerSafetyCheckResult>;
}): Promise<ComputerSafetyCheck[] | false | undefined> {
  const { runContext, toolCall, pendingSafetyChecks, onSafetyCheck } = options;
  if (!onSafetyCheck) {
    logger.warn(
      'Computer call has pending safety checks, but no onSafetyCheck handler is configured. ' +
        'The action will proceed without acknowledging the checks. ' +
        'Configure computerTool({ onSafetyCheck }) to review or reject them.',
    );
    return undefined;
  }
  const result = await onSafetyCheck({
    runContext,
    pendingSafetyChecks,
    toolCall,
  });
  if (result === true) {
    return pendingSafetyChecks;
  }
  if (result === false) {
    return false;
  }
  return normalizeSafetyCheckResult(result);
}

function getPendingSafetyChecks(
  toolCall: protocol.ComputerUseCallItem,
): ComputerSafetyCheck[] | undefined {
  const providerData = toolCall.providerData;
  if (!isRecord(providerData)) {
    return undefined;
  }
  if ('pending_safety_checks' in providerData) {
    return normalizeSafetyChecks(providerData.pending_safety_checks);
  }
  if ('pendingSafetyChecks' in providerData) {
    return normalizeSafetyChecks(providerData.pendingSafetyChecks);
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
