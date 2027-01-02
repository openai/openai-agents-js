import { checkToolWorker, ChildCheckpointError } from './providerRecords';
import { graphHasSkills } from '../runStateIdentity';
import {
  nativeActionName,
  startResumedNativeAction,
} from './nativeToolBinding';
import { cooperativeSignal } from './cooperativeCancellation';
import {
  FunctionToolApprovalInputError,
  getFunctionToolApprovalInput,
} from '../utils/functionToolApproval';
import {
  getToolInvocationFingerprint,
  registerFunctionToolInvocation,
  stableStringify,
} from '../toolInvocation';
import { FunctionCallResultItem } from '../types/protocol';
import { Agent, AgentOutputType, ToolsToFinalOutputResult } from '../agent';
import {
  siblingSnapshots,
  setAgentToolParentRunConfigOnDetails,
  setToolCallParentSpanOnDetails,
} from '../agentToolRunConfig';
import {
  bindAgentToolRun,
  closeAgentToolRun,
  type AgentToolRun,
} from '../agentToolRunResults';
import {
  getAgentToolSourceAgent,
  getAgentToolHandoffConfig,
  getGraphSource,
  preparedAgentToolResumes,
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
  bindMcpApprovalArguments,
  capturePreparedArguments,
  getInputGuardrailToolCall,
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
  FUNCTION_TOOL_FATAL_TIMEOUT,
  FUNCTION_TOOL_INVALID_OUTPUT_FAILURE_CALLBACK,
  FUNCTION_TOOL_PARSED_INPUT_CALLBACK,
  ApplyPatchToolCustomDataContext,
  invokeFunctionTool,
  prepareFunctionToolInput,
  hasDynamicFunctionToolApprovalPolicy,
  getStaticFunctionToolApproval,
  hasInspectableFunctionToolArguments,
  setFunctionToolPreparedInput,
  validateFunctionToolOutput,
  finishAgentToolRun,
  takeChildComputers,
  computerToolForRun,
  initComputerOnce,
  resolveComputer,
  Tool,
} from '../tool';
import type { ShellResult } from '../shell';
import { RunContext } from '../runContext';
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
import { getGlobalTraceProvider } from '../tracing/provider';
import type { AgentSpanData, FunctionSpanData, Span } from '../tracing/spans';
import * as protocol from '../types/protocol';
import { Computer } from '../computer';
import type { ApplyPatchResult } from '../editor';
import {
  hasResumableCallbackTool,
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
  runToolInputGuardrails,
  runFunctionToolInputGuardrails,
  runFunctionToolOutputGuardrails,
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
import { deferredInputTools } from './pendingInput';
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
  agent: Agent<TContext, any>;
  runner: Runner;
  state: RunState<TContext, Agent<TContext, any>>;
  toolErrorFormatter?: ToolErrorFormatter;
  siblingSnapshots?: ReturnType<typeof siblingSnapshots>;
  agentToolParentRunConfig?: Partial<RunConfig>;
  signal?: AbortSignal;
  reserveFailure?: (error: unknown) => void;
  checkWorker: (run: ToolRunFunction<TContext>) => void;
  isWorkerFailure: (error: unknown) => boolean;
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
  onResumeFailure?: (
    error: unknown,
    deferred?: ToolRunFunction<TContext>,
  ) => void,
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
  let workerFailure: { error: unknown } | undefined;
  const deps: FunctionToolCallDeps<TContext> = {
    isWorkerFailure: (error) =>
      !!workerFailure && workerFailure.error === error,
    checkWorker(run) {
      if (workerFailure) throw workerFailure.error;
      try {
        checkToolWorker(runner, state);
        getAgentToolHandoffConfig(run.tool)?.checkDeadline();
      } catch (error) {
        workerFailure = { error };
        throw error;
      }
    },
    agent,
    runner,
    state,
    toolErrorFormatter,
    agentToolParentRunConfig,
    // Resume may execute only a subset of the original calls. A completed
    // tool with no current binding could still have a named write in flight.
    siblingSnapshots:
      (state._lastProcessedResponse?.functions ?? toolRuns).filter(
        (run) =>
          getGraphSource(run.tool, true) ||
          (onResumeFailure &&
            !run.mcpToolBinding &&
            !hasResumableCallbackTool(run)),
      ).length > 1
        ? siblingSnapshots(!!onResumeFailure)
        : undefined,
    signal,
    onInvalidOutputFailure: trackInvalidOutputFailure,
  };

  const executePreparedToolRun = async (
    toolRun: ToolRunFunction<TContext>,
    executionSignal = signal,
    reserveFailure?: (error: unknown) => void,
  ) => {
    const executionDeps = {
      ...deps,
      signal: executionSignal,
      reserveFailure: reserveFailure ?? onFatalFailure,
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
        state._context.isToolApproved({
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
    // A foreign invocation cannot publish an interrupted child to this runner.
    const child = getGraphSource(toolRun.tool, true)?.agent;
    if (
      child &&
      !getAgentToolSourceAgent(toolRun.tool) &&
      graphHasSkills(child)
    ) {
      throw new UserError(
        'Use the same SDK module for the Runner and Agent.asTool() when the child uses skills.',
        state,
      );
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
          runContext: deps.state._context,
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
      undefined,
      !toolRun.mcpToolBinding && !child ? parseResult.preparedInput : undefined,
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

  const executeToolRun = async (
    toolRun: ToolRunFunction<TContext>,
    executionSignal = signal,
    reserveFailure?: (error: unknown) => void,
  ) => {
    let result: FunctionToolResult<TContext>;
    try {
      result = await executePreparedToolRun(
        toolRun,
        executionSignal,
        reserveFailure,
      );
    } catch (error) {
      // Drain started siblings and retain unstarted approvals for a corrected worker.
      if (!onResumeFailure) throw error;
      if (deps.isWorkerFailure(error)) {
        onResumeFailure(error, toolRun);
        return undefined;
      }
      if (
        !ChildCheckpointError.is(error) ||
        !getAgentToolHandoffConfig(toolRun.tool)
      )
        throw error;
      // A dispatched child may already have acted. Settle this invocation
      // without exposing its partial output or authorizing another attempt.
      workerFailure ??= { error };
      onResumeFailure(error);
      const output =
        'The agent tool failed because it returned an unsupported checkpoint.';
      result = {
        type: 'function_output',
        tool: toolRun.tool,
        output,
        runItem: new RunToolCallOutputItem(
          {
            ...getToolCallOutputItem(toolRun.toolCall, output),
            status: 'incomplete',
          },
          agent,
          output,
        ),
      };
    }
    if (
      result.type !== 'function_approval' &&
      (result.type !== 'function_output' || !result.interruptions?.length)
    ) {
      const records = state._pendingFunctionToolApprovals.get(agent);
      records?.delete(toolRun.toolCall.callId);
      if (records?.size === 0)
        state._pendingFunctionToolApprovals.delete(agent);
    }
    return result;
  };

  try {
    const results = await executeToolRunsWithConcurrency(
      toolRuns,
      getMaxFunctionToolConcurrency(
        agentToolParentRunConfig?.toolExecution ?? runner.config.toolExecution,
      ),
      executeToolRun,
      signal,
      onFatalFailure,
    );
    return results.filter((result) => result !== undefined);
  } catch (e: unknown) {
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

async function executeToolRunsWithConcurrency<TResult, TToolRun>(
  toolRuns: TToolRun[],
  maxConcurrency: number | undefined,
  executeToolRun: (
    toolRun: TToolRun,
    signal?: AbortSignal,
    reserveFailure?: (error: unknown) => void,
  ) => Promise<TResult>,
  parentSignal?: AbortSignal,
  onFatalFailure?: () => void,
): Promise<TResult[]> {
  if (
    maxConcurrency === undefined ||
    maxConcurrency >= toolRuns.length ||
    toolRuns.length <= 1
  ) {
    return runWithSiblingCancellation(
      toolRuns.map(
        (toolRun) =>
          (signal?: AbortSignal, reserveFailure?: (error?: unknown) => void) =>
            executeToolRun(toolRun, signal, reserveFailure),
      ),
      parentSignal,
      onFatalFailure,
    );
  }

  const results: TResult[] = [];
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
        const result = await executeToolRun(
          toolRuns[currentIndex],
          signal,
          reserveFailure,
        );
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
) {
  const item = new RunToolApprovalItem(
    toolRun.toolCall,
    deps.agent,
    getFunctionToolIdentity(toolRun),
    getFunctionToolStateKey(toolRun.tool),
  );
  bindMcpApprovalArguments(item, toolRun.tool);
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
      deps.state._context,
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
        runContext: deps.state._context,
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
  previewInput?: FunctionToolPreparedInput,
): Promise<'approved' | FunctionToolResult<TContext>> {
  deps.checkWorker(toolRun);
  if (!hasDynamicFunctionToolApprovalPolicy(toolRun.tool)) {
    return handleFunctionApproval(
      deps,
      toolRun,
      parsed.approvalArgs,
      forceApproval,
      invalidInputFailure,
      previewInput,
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
  const approval = state._context.isToolApproved({
    toolName: getFunctionToolApprovalStateKey(toolRun),
    callId,
    functionTool: false,
    agent,
  });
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
      await toolRun.tool.needsApproval(
        state._context,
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
    previewInput,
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

async function handleFunctionApproval<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  parsedArgs: any,
  forceApproval: boolean = false,
  invalidInputFailure?: InvalidToolInputFailure,
  previewInput?: FunctionToolPreparedInput,
): Promise<'approved' | FunctionToolResult<TContext>> {
  const { agent, state } = deps;
  const approvalStateKey = getFunctionToolApprovalStateKey(toolRun);
  const pendingStateKeys = getFunctionToolPendingStateKeys(toolRun);
  const approval = state._context.isToolApproved({
    toolName: approvalStateKey,
    callId: toolRun.toolCall.callId,
    functionTool: false,
    agent,
  });

  if (approval === false) {
    for (const stateKey of pendingStateKeys) {
      state.clearPendingAgentToolRun(stateKey, toolRun.toolCall.callId);
    }
    return await buildApprovalRejectionResult(
      deps,
      toolRun,
      invalidInputFailure,
    );
  }

  if (approval === true) {
    return 'approved';
  }

  let bindPreview: ReturnType<typeof capturePreparedArguments>;
  let needsApproval = forceApproval;
  if (!needsApproval) {
    try {
      const policy = toolRun.tool.needsApproval;
      const callId = toolRun.toolCall.callId;
      const required = getStaticFunctionToolApproval(policy);
      if (required !== false && previewInput?.result.success) {
        bindPreview = capturePreparedArguments(
          toolRun.toolCall,
          previewInput.input,
          previewInput.result.value,
          required === true,
        );
      }
      needsApproval = await (required ??
        Reflect.apply(policy, toolRun.tool, [
          state._context,
          parsedArgs,
          callId,
        ]));
    } catch (error) {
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

  if (!needsApproval) {
    return 'approved';
  }

  if (shouldRunPreApprovalInputGuardrails(deps)) {
    const redactedBeforeGuardrails = invalidInputFailure
      ? refreshInvalidToolInputFailure(invalidInputFailure)
      : false;
    const guardrailResults: ToolInputGuardrailResult[] = [];
    let inputGuardrailResult: ToolInputGuardrailCheckResult = { type: 'allow' };
    let guardrailFailed = false;
    let guardrailError: unknown;
    try {
      inputGuardrailResult = await runToolInputGuardrails({
        guardrails: toolRun.tool.inputGuardrails,
        context: state._context,
        agent,
        toolCall: getInputGuardrailToolCall(
          toolRun.tool,
          getFunctionToolCallbackToolCall(
            toolRun.toolCall,
            redactedBeforeGuardrails,
          ),
        ),
        onResult: (result) => {
          guardrailResults.push(result);
        },
      });
    } catch (error) {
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

    if (inputGuardrailResult.type === 'reject') {
      return buildInputGuardrailRejectionResult(
        deps,
        toolRun,
        inputGuardrailResult.message,
        invalidInputFailure,
      );
    }
  }
  const request = buildApprovalRequestResult(deps, toolRun);
  bindPreview?.(request.runItem);
  return request;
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

async function runApprovedFunctionTool<TContext>(
  deps: FunctionToolCallDeps<TContext>,
  toolRun: ToolRunFunction<TContext>,
  approvalArgs: unknown,
  preparedInput: FunctionToolPreparedInput | undefined,
  invalidInputFailure?: InvalidToolInputFailure,
  onInvalidOutputFailure?: (failure: InvalidToolOutputFailure) => void,
): Promise<FunctionToolResult<TContext>> {
  const { agent, runner, state, agentToolParentRunConfig, signal } = deps;
  const approvedArguments = toolRun.mcpToolBinding
    ? state._context._approvedMcpArguments(agent, toolRun.toolCall.callId)
    : undefined;
  if (approvedArguments !== undefined && !invalidInputFailure) {
    // Compare the effective input, since the raw call and recipient can both
    // remain unchanged when a child rebuilds its tools on resume.
    const effective = preparedInput?.result.success
      ? preparedInput.result.value
      : JSON.parse(toolRun.toolCall.arguments);
    if (approvedArguments !== stableStringify(effective)) {
      throw new UserError(
        'The approved MCP tool arguments have changed. Restore the saved run and review the new arguments before approving.',
        state,
      );
    }
  }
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

    let toolStarted = false;
    let invocationPending = false;
    let cancellationFinalizationAttempted = false;
    let committedOutputOnFailure = false;
    let agentToolRun: AgentToolRun | undefined;
    let checkpointSaved = false;
    const buildSiblingCancellationResult = () => {
      if (toolStarted) {
        toolStarted = false;
        cancellationFinalizationAttempted = true;
        if (span && runner.config.traceIncludeSensitiveData) {
          span.spanData.output = 'aborted';
        }
        emitFunctionToolEnd(
          runner,
          state._context,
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
        inputGuardrailResult = await runFunctionToolInputGuardrails(
          {
            guardrails: toolRun.tool.inputGuardrails,
            context: state._context,
            agent,
            toolCall: getInputGuardrailToolCall(
              toolRun.tool,
              getFunctionToolCallbackToolCall(
                toolRun.toolCall,
                redactedBeforeInputGuardrails,
              ),
            ),
            onResult: (result) => {
              inputGuardrailResults.push(result);
            },
          },
          span,
        );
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

      const redactedBeforeToolStart = refreshRedaction();
      // Set before the hooks run so a throwing start hook still gets its end.
      toolStarted = true;
      try {
        emitFunctionToolStart(
          runner,
          state._context,
          agent,
          toolRun.tool,
          toolRun.toolCall,
          refreshRedaction,
        );
      } catch (hookError) {
        if (
          !redactedBeforeToolStart &&
          refreshRedaction() &&
          invalidInputFailure
        ) {
          throw invalidInputFailure.error;
        }
        throw hookError;
      }
      if (!signal?.aborted) notifyLocalToolStart(state._currentAgentSpan);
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
          [FUNCTION_TOOL_FATAL_TIMEOUT]: deps.reserveFailure,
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
        agentToolRun = bindAgentToolRun(
          toolDetails,
          resumeState && getAgentToolSourceAgent(toolRun.tool)
            ? state.getInterruptions()
            : undefined,
        );
        if (resumeState) {
          agentToolRun.resume = () =>
            takeChildComputers(state, toolRun.toolCall.callId);
        }
        setToolUsageRecorder(toolDetails, getRunStateUsageRecorder(state));
        setAgentToolParentRunConfigOnDetails(
          toolDetails,
          agentToolParentRunConfig ?? runner.config,
          deps.siblingSnapshots,
        );
        setToolCallParentSpanOnDetails(toolDetails, span);
        setFunctionToolTracePolicy(
          toolDetails,
          runner.config.traceIncludeSensitiveData,
        );
        invocationPending = true;
        signal?.throwIfAborted();
        deps.checkWorker(toolRun);
        const staging =
          state._currentStep && deferredInputTools.get(state._currentStep);
        if (staging) staging.active++;
        let invokedToolOutput: unknown;
        try {
          invokedToolOutput = await invokeFunctionTool({
            tool: toolRun.tool,
            runContext: state._context,
            input: toolRun.toolCall.arguments,
            details: toolDetails,
          });
        } finally {
          if (staging) staging.active--;
        }
        executionStatus = 'executed';
        invocationPending = false;
        throwIfRedactionPromoted(redactedBeforeInvocation);
        if (isSiblingCancellationSignal(signal)) {
          return buildSiblingCancellationResult();
        }
        const redactedBeforeOutputGuardrails = refreshRedaction();
        const outputGuardrailResults: ToolOutputGuardrailResult[] = [];
        try {
          toolOutput = await runFunctionToolOutputGuardrails(
            {
              guardrails: toolRun.tool.outputGuardrails,
              context: state._context,
              agent,
              toolCall: getFunctionToolCallbackToolCall(
                toolRun.toolCall,
                redactedBeforeOutputGuardrails,
              ),
              toolOutput: invokedToolOutput,
              onResult: (result) => {
                outputGuardrailResults.push(result);
              },
            },
            span,
          );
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
          runContext: state._context,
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
              runContext: state._context,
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

      const nestedRunResult = agentToolRun?.result as
        RunResult<TContext, Agent<TContext, any>> | undefined;
      const nestedInterruptions = nestedRunResult?.interruptions;
      let saveNestedCheckpoint: (() => void) | undefined;
      if (nestedRunResult && nestedInterruptions?.length) {
        const checkpoint = nestedRunResult.state._serializeForCheckpoint();
        const [stateKey, ...aliases] =
          stateKeys.length > 0 ? stateKeys : [toolName];
        saveNestedCheckpoint = () => {
          state.setPendingAgentToolRun(
            stateKey,
            toolRun.toolCall.callId,
            JSON.stringify(checkpoint),
            aliases,
          );
          checkpointSaved = true;
        };
        if (
          checkpoint.generatedItems.some(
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
      toolStarted = false;
      try {
        emitFunctionToolEnd(
          runner,
          state._context,
          agent,
          toolRun.tool,
          stringResult,
          toolRun.toolCall,
          refreshRedaction,
        );
        throwIfRedactionPromoted(redactedBeforeToolEnd);
      } catch (hookError) {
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
        } else {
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
      const errorResult =
        redacted || cooperativeSignal(state._context)?.aborted
          ? REDACTED_TOOL_ERROR_MESSAGE
          : String(error);
      span?.setError({
        message: 'Error running tool',
        data: {
          tool_name: traceToolName,
          error: getTraceToolError(
            runner.config.traceIncludeSensitiveData,
            errorResult,
          ),
        },
      });

      // A failure before the start hooks, such as an input guardrail tripwire, emits no end.
      if (toolStarted) {
        try {
          emitFunctionToolEnd(
            runner,
            state._context,
            agent,
            toolRun.tool,
            errorResult,
            toolRun.toolCall,
            refreshRedaction,
          );
        } catch (hookError) {
          // Preserve the signal the batch needs to commit completed siblings.
          if (deps.isWorkerFailure(error) || ChildCheckpointError.is(error))
            throw error;
          if (refreshRedaction() && invalidInputFailure) {
            throw invalidInputFailure.error;
          }
          throw hookError;
        }
      }

      if (
        refreshRedaction() &&
        invalidInputFailure &&
        !isToolTimeoutError(error) &&
        error !== preservedLifecycleError
      ) {
        throw invalidInputFailure.error;
      }
      throw error;
    } finally {
      if (agentToolRun) {
        closeAgentToolRun(agentToolRun);
        if (agentToolRun.interrupted) {
          await finishAgentToolRun(
            state,
            toolRun.toolCall.callId,
            agentToolRun.interrupted,
            checkpointSaved,
          );
          agentToolRun.interrupted = undefined;
        }
      }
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
  checkWorker?: () => void;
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

  options.checkWorker?.();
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
  options.checkWorker?.();
  if (!approvalRequired) {
    return 'approved';
  }

  if (onApproval) {
    const decision = await onApproval(runContext, approvalItem);
    options.checkWorker?.();
    if (isCancelled?.()) {
      return 'cancelled';
    }
    if (decision.approve === true) {
      runContext.approveTool(approvalItem);
    } else if (decision.approve === false) {
      const reason =
        typeof decision.reason === 'string' && decision.reason.length > 0
          ? decision.reason
          : undefined;
      runContext.rejectTool(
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
  checkWorker?: () => void;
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

  const approvalState = await resolveToolApproval({
    checkWorker: options.checkWorker,
    runContext,
    toolName,
    approvalItem,
    needsApproval,
    onApproval,
    isCancelled,
    cancelOnNeedsApprovalError: options.cancelOnNeedsApprovalError,
  });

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

function notifyLocalToolStart(agentSpan?: Span<AgentSpanData>) {
  getGlobalTraceProvider()._notifyAgentActivity?.(
    agentSpan,
    (processor, agent) => processor.onLocalToolStart?.(agent),
  );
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

// Worker rejection after a start hook is a setup failure, not a tool result.
function checkStartedWorker(
  checkWorker: (() => void) | undefined,
  runner: Runner,
  runContext: RunContext,
  agent: Agent<any, any>,
  tool: Tool<any>,
  toolCall: protocol.ToolCallItem,
) {
  try {
    checkWorker?.();
  } catch (error) {
    try {
      emitToolEnd(
        runner,
        runContext,
        agent,
        tool,
        REDACTED_TOOL_ERROR_MESSAGE,
        toolCall,
      );
    } catch {
      // Preserve the worker rejection if an end hook also fails.
    }
    throw error;
  }
}

function startLocalAction(
  runner: Runner,
  runContext: RunContext,
  agent: Agent<any, any>,
  tool: Tool<any>,
  toolCall: protocol.ToolCallItem,
  signal?: AbortSignal,
  span?: Span<FunctionSpanData>,
  agentSpan?: Span<AgentSpanData>,
): boolean {
  if (signal?.aborted) {
    markToolSpanCancelled(span);
    return false;
  }
  emitToolStart(runner, runContext, agent, tool, toolCall);
  if (!signal?.aborted) notifyLocalToolStart(agentSpan);
  // A synchronous hook or observer can cancel before the host action starts.
  if (signal?.aborted) {
    if (span && runner.config.traceIncludeSensitiveData) {
      span.spanData.output = 'aborted';
    }
    emitToolEnd(runner, runContext, agent, tool, 'aborted', toolCall);
    markToolSpanCancelled(span);
    return false;
  }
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
  validateResume?: (starting?: ToolRunShell | ToolRunApplyPatch) => void,
  agentSpan?: Span<AgentSpanData>,
  checkWorker?: () => void,
): Promise<RunItem[]> {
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
    if (!shellTool.shell && !validateResume) {
      _logger.warn(
        `Skipping shell action for tool "${shellTool.name}" because no local shell implementation is configured.`,
      );
      continue;
    }
    const approvalName = nativeActionName(action);
    const approvalItem = new RunToolApprovalItem(toolCall, agent, approvalName);
    const approvalDecision = await handleToolApprovalDecision({
      checkWorker,
      runContext,
      toolName: approvalName,
      approvalItem,
      needsApproval: () =>
        shellTool.needsApproval(runContext, toolCall.action, toolCallKey),
      onApproval: shellTool.onApproval,
      isCancelled: () => signal?.aborted ?? false,
      buildCancellationItem,
      buildRejectionItem: async () => {
        const response = await resolveApprovalRejectionMessage({
          runContext,
          toolType: 'shell',
          approvalItem,
          toolName: approvalName,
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

    const shellItem = await withToolFunctionSpan(
      runner,
      shellTool.name,
      async (span) => {
        if (span && runner.config.traceIncludeSensitiveData) {
          span.spanData.input = JSON.stringify(toolCall.action);
        }

        checkWorker?.();
        const start = () =>
          startLocalAction(
            runner,
            runContext,
            agent,
            shellTool,
            toolCall,
            signal,
            span,
            agentSpan,
          );
        if (
          !(validateResume
            ? startResumedNativeAction(action, validateResume, start)
            : start())
        ) {
          return buildCancellationItem();
        }

        checkStartedWorker(
          checkWorker,
          runner,
          runContext,
          agent,
          shellTool,
          toolCall,
        );
        let shellOutputs: ShellResult['output'] | undefined;
        const providerMeta: Record<string, unknown> = {};
        let maxOutputLength: number | undefined;

        try {
          const shellResult = await shellTool.shell!.run(toolCall.action);
          shellOutputs = shellResult.output ?? [];

          if (shellResult.providerData) {
            Object.assign(providerMeta, shellResult.providerData);
          }

          if (typeof shellResult.maxOutputLength === 'number') {
            maxOutputLength = shellResult.maxOutputLength;
          }
        } catch (err) {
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
        emitToolEnd(runner, runContext, agent, shellTool, output, toolCall);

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
  validateResume?: (starting?: ToolRunShell | ToolRunApplyPatch) => void,
  agentSpan?: Span<AgentSpanData>,
  checkWorker?: () => void,
): Promise<RunItem[]> {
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
    const editorContext = { runContext, toolCallId: toolCallKey };
    const approvalName = nativeActionName(action);
    const approvalItem = new RunToolApprovalItem(toolCall, agent, approvalName);
    const approvalDecision = await handleToolApprovalDecision({
      checkWorker,
      runContext,
      toolName: approvalName,
      approvalItem,
      needsApproval: () =>
        applyPatchTool.needsApproval(
          runContext,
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
          toolName: approvalName,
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

    const applyPatchItem = await withToolFunctionSpan(
      runner,
      applyPatchTool.name,
      async (span) => {
        if (span && runner.config.traceIncludeSensitiveData) {
          span.spanData.input = JSON.stringify(toolCall.operation);
        }

        const extractor = validateResume
          ? applyPatchTool.customDataExtractor
          : undefined;
        checkWorker?.();
        const start = () =>
          startLocalAction(
            runner,
            runContext,
            agent,
            applyPatchTool,
            toolCall,
            signal,
            span,
            agentSpan,
          );
        if (
          !(validateResume
            ? startResumedNativeAction(action, validateResume, start)
            : start())
        ) {
          return buildCancellationItem();
        }

        checkStartedWorker(
          checkWorker,
          runner,
          runContext,
          agent,
          applyPatchTool,
          toolCall,
        );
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
          validateResume ? extractor : applyPatchTool.customDataExtractor,
          {
            runContext,
            tool: applyPatchTool,
            operation: cloneForCustomDataContext(toolCall.operation),
            output,
            status,
            rawItem: cloneForCustomDataContext(rawItem),
          } satisfies ApplyPatchToolCustomDataContext,
        );

        emitToolEnd(
          runner,
          runContext,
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
  state: Pick<RunState<any, any>, '_context'> & {
    _currentAgentSpan?: Span<AgentSpanData>;
  },
  customLogger: Logger | undefined = undefined,
  toolErrorFormatter?: ToolErrorFormatter,
  signal?: AbortSignal,
  onFatalFailure?: (error?: unknown) => void,
): Promise<RunItem[]> {
  const checkWorker = () => {
    if ('_currentAgent' in state)
      checkToolWorker(runner, state as RunState<any, any>);
  };
  const runContext = state._context;
  const _logger = customLogger ?? logger;
  const results: RunItem[] = [];
  for (const action of actions) {
    const toolCall = action.toolCall;
    const definition = action.computer;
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
        toolName: definition.name,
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
      definition.name,
    );
    const needsApprovalCandidate = (definition as { needsApproval?: unknown })
      .needsApproval;
    const approvalDecision = await handleToolApprovalDecision({
      checkWorker,
      runContext,
      toolName: definition.name,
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
              return await (
                needsApprovalCandidate as (
                  runContext: RunContext,
                  action: protocol.ComputerAction,
                  callId?: string,
                ) => Promise<boolean>
              )(runContext, computerAction, toolCall.callId);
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

    const computerItem = await withToolFunctionSpan(
      runner,
      COMPUTER_TRACE_NAME,
      async (span) => {
        if (span && runner.config.traceIncludeSensitiveData) {
          const traceInput = getComputerTraceInputPayload(toolCall);
          span.spanData.input =
            typeof traceInput === 'undefined' ? '' : JSON.stringify(traceInput);
        }

        const computerTool = await computerToolForRun(definition, state);
        if (signal?.aborted) {
          markToolSpanCancelled(span);
          return buildComputerCancellationItem(agent, toolCall);
        }

        // Hooks: on_tool_start (global + agent)
        emitToolStart(runner, runContext, agent, computerTool, toolCall);
        if (!signal?.aborted) notifyLocalToolStart(state._currentAgentSpan);
        checkStartedWorker(
          checkWorker,
          runner,
          runContext,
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
            runContext,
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
                  runContext,
                  toolCall,
                  pendingSafetyChecks,
                  onSafetyCheck: definition.onSafetyCheck,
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
            runContext,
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

        // Restored approvals can run before model preparation. A setup failure
        // must leave the action pending instead of producing an empty screenshot.
        let computer: Computer;
        try {
          checkWorker();
          computer = await resolveComputer({ tool: definition, state });
          if (computerTool !== definition) computerTool.computer = computer;
          if (!signal?.aborted) await initComputerOnce(computer, state);
          if (!signal?.aborted) checkWorker();
        } catch (error) {
          if (signal?.aborted) return buildStartedCancellationItem();
          try {
            emitToolEnd(
              runner,
              runContext,
              agent,
              computerTool,
              REDACTED_TOOL_ERROR_MESSAGE,
              toolCall,
            );
          } catch {
            // A failing end hook must not mask the setup failure.
          }
          throw error;
        }
        if (signal?.aborted) return buildStartedCancellationItem();

        let output: string;
        try {
          const actionResult = await _runComputerActionAndScreenshot(
            computer,
            toolCall,
            runContext,
            signal,
          );
          if (signal?.aborted || actionResult.type === 'cancelled') {
            return buildStartedCancellationItem();
          }
          output = actionResult.output;
        } catch (err) {
          if (cancellationFinalizationAttempted) {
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
            definition.customDataExtractor,
            {
              runContext,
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
        emitToolEnd(runner, runContext, agent, computerTool, output, toolCall);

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
        newAgent = await handoff.onInvokeHandoff(
          runContext,
          actualHandoff.toolCall.arguments,
        );
      } catch (error) {
        if (!handoff.errorFunction || isAbortError(error)) {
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
    const outcome = await toolUseBehavior(
      state._context,
      finalizationResults as FunctionToolResult[],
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
