import type { SnapshotDisposition } from '../sandbox/internal/sessionStateTrust';
import type { Agent, AgentOutputType } from '../agent';
import { AgentsError, UserError } from '../errors';
import logger, { logToolActionWarning } from '../logger';
import { rehydrateProcessedResponseTools, type RunState } from '../runState';
import type { SandboxRuntimeManager } from '../sandbox/runtime';
import type { SandboxMemoryAgentRunner } from '../sandbox/memory/generation';
import type { SandboxRuntimeModel } from '../sandbox/runtime/agentPreparation';
import { isMemoryCapability } from '../sandbox/capabilities/memory';
import { isSandboxAgent } from '../sandbox/runtime/agentKeys';
import { processedResponseRequiresExecutionToolRehydration } from '../sandbox/runtime/toolRehydration';
import { disposeResolvedComputers } from '../tool';
import { resetCurrentSpan } from '../tracing/context';
import type { Span } from '../tracing/spans';
import type { Trace } from '../tracing/traces';
import type { AgentInputItem } from '../types';
import { needsNativeWorkspacePreparation } from './nativeToolBinding';
import { prepareAgentArtifacts } from './modelPreparation';
import type { ToolNameCollisionPolicy } from './runConfig';

// A handler can retain runData.state even when it replaces the original error.
export function failedSandboxSnapshot(args: {
  state: RunState<any, any>;
  callerHasState: boolean;
  attemptedHandlers: ReadonlySet<object>;
  error: unknown;
}): 'fork' | 'skip' {
  return args.callerHasState ||
    args.attemptedHandlers.size > 0 ||
    (args.error instanceof AgentsError && args.error.state === args.state)
    ? 'fork'
    : 'skip';
}

export type SandboxMemoryPersistenceContext = {
  sdkSessionId?: () => Promise<string | undefined>;
  inputOverride?: () => string | AgentInputItem[] | undefined;
};

// A failed preparation may discard the last saved session while the interrupted
// response still holds tools bound to the old workspace.
const pendingToolRehydration = new WeakSet<object>();

export async function prepareSandboxInterruptedTurnResume<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(args: {
  startingAgent: TAgent;
  state: RunState<TContext, TAgent>;
  sandboxRuntime: SandboxRuntimeManager<TContext>;
  runConfigModel?: SandboxRuntimeModel;
  toolNameCollisionPolicy?: ToolNameCollisionPolicy;
  tracingParent?: Span<any> | Trace;
}): Promise<void> {
  const {
    startingAgent,
    state,
    sandboxRuntime,
    runConfigModel,
    toolNameCollisionPolicy,
    tracingParent,
  } = args;
  logger.debug('Continuing from interruption');
  if (!state._lastTurnResponse || !state._lastProcessedResponse) {
    throw new UserError('No model response found in previous state', state);
  }

  const requiresExecutionToolRehydration =
    processedResponseRequiresExecutionToolRehydration(
      state._lastProcessedResponse,
    );
  if (
    !isSandboxAgent(state._currentAgent) &&
    !requiresExecutionToolRehydration
  ) {
    return;
  }

  const resumedPreservedSessions =
    await sandboxRuntime.adoptPreservedOwnedSessions(tracingParent);
  const response = state._lastProcessedResponse;
  // In-memory approvals can resume a bound function before the next model turn.
  const liveMemory =
    isSandboxAgent(state._currentAgent) &&
    state._currentAgent.capabilities.find(isMemoryCapability);
  const force =
    Boolean(
      liveMemory &&
      liveMemory.store &&
      liveMemory.read?.liveUpdate &&
      response.functions?.length,
    ) ||
    resumedPreservedSessions ||
    pendingToolRehydration.has(response) ||
    needsNativeWorkspacePreparation(state);
  if (force || requiresExecutionToolRehydration) {
    pendingToolRehydration.add(response);
    await rehydrateInterruptedTurnExecutionTools({
      startingAgent,
      state,
      sandboxRuntime,
      runConfigModel,
      toolNameCollisionPolicy,
      force,
      tracingParent,
    });
    pendingToolRehydration.delete(response);
  }
}

export async function finalizeSandboxRuntime<TContext>(args: {
  state: RunState<TContext, Agent<TContext, AgentOutputType>>;
  sandboxRuntime: SandboxRuntimeManager<TContext>;
  preserveSessionsForInterruption: boolean;
  finishAgentSpanForInterruption?: boolean;
  runError?: unknown;
  snapshotDisposition?: SnapshotDisposition;
  groupId?: string;
  memoryContext?: SandboxMemoryPersistenceContext;
  runAgent: SandboxMemoryAgentRunner;
  tracingParent?: Span<any> | Trace;
}): Promise<void> {
  const {
    state,
    sandboxRuntime,
    preserveSessionsForInterruption,
    finishAgentSpanForInterruption = false,
    runError,
    groupId,
    memoryContext,
    runAgent,
    tracingParent,
  } = args;

  if (!preserveSessionsForInterruption) {
    try {
      await disposeResolvedComputers(state);
    } catch (error) {
      logToolActionWarning(
        logger,
        'Failed to dispose computers after run:',
        error,
      );
    }
  }

  await sandboxRuntime.enqueueMemoryGeneration(state, {
    exception: runError,
    groupId,
    inputOverride: memoryContext?.inputOverride?.(),
    sdkSessionId: memoryContext?.sdkSessionId,
    runAgent: async (agent, input, runOptions) =>
      await runAgent(agent, input, runOptions),
    tracingParent,
  });
  try {
    await sandboxRuntime.cleanup(state, {
      preserveOwnedSessions: preserveSessionsForInterruption,
      runFailed: runError !== undefined,
      snapshotDisposition: args.snapshotDisposition,
      tracingParent,
    });
  } finally {
    if (state._currentAgentSpan) {
      try {
        if (
          !preserveSessionsForInterruption ||
          finishAgentSpanForInterruption
        ) {
          state._currentAgentSpan.end();
        }
      } finally {
        resetCurrentSpan();
      }
    }
  }
}

export async function rehydrateInterruptedTurnExecutionTools<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(args: {
  startingAgent: TAgent;
  state: RunState<TContext, TAgent>;
  sandboxRuntime: SandboxRuntimeManager<TContext>;
  runConfigModel?: SandboxRuntimeModel;
  toolNameCollisionPolicy?: ToolNameCollisionPolicy;
  force?: boolean;
  tracingParent?: Span<any> | Trace;
}): Promise<void> {
  const {
    startingAgent,
    state,
    sandboxRuntime,
    runConfigModel,
    toolNameCollisionPolicy,
    force,
    tracingParent,
  } = args;
  if (
    !force &&
    !processedResponseRequiresExecutionToolRehydration(
      state._lastProcessedResponse,
    )
  ) {
    return;
  }

  const preparedSandboxAgent = await sandboxRuntime.prepareAgent({
    currentAgent: state._currentAgent,
    turnInput: [],
    runConfigModel,
    tracingParent,
  });
  const artifacts = await prepareAgentArtifacts(
    state,
    preparedSandboxAgent.executionAgent,
    toolNameCollisionPolicy,
  );
  await rehydrateProcessedResponseTools(startingAgent, state, artifacts.tools);
}

export function isSandboxRuntimeAgent<TContext>(
  agent: Agent<TContext, AgentOutputType>,
): boolean {
  return isSandboxAgent(agent);
}
