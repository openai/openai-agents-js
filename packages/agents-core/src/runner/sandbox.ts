import type { StreamedRunResult } from '../result';
import { ChildCheckpointError } from './providerRecords';
import { hasCommittedAgentToolOutcome } from './agentToolStream';
import type { SnapshotPublication } from '../sandbox/internal/snapshotPersistence';
import type { Agent, AgentOutputType } from '../agent';
import { AgentsError, SystemError, UserError } from '../errors';
import {
  checkCancellation,
  cooperativeSignal,
} from './cooperativeCancellation';
import {
  canResumeStreamInput,
  hasPendingStreamInput,
  type SessionPersistenceOptions,
} from './sessionPersistence';
import logger, { logToolActionWarning } from '../logger';
import {
  needsSnapshotToolRehydration,
  rehydrateProcessedResponseTools,
  type RunState,
} from '../runState';
import { failedSandboxSaves } from '../sandbox/runtime/sessionState';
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
    response.functions.some(needsSnapshotToolRehydration) ||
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
  } else {
    sandboxRuntime.recordBoundToolSession(state._currentAgent);
  }
}

type RunnerSnapshotPublication = SnapshotPublication & {
  failure?: { error: unknown };
  committedApproval?: true;
};

function approvalRecoveryError(state: RunState<any, any>, cause: unknown) {
  if (cause instanceof AgentsError && cause.state === state) return cause;
  const failure = new SystemError(
    'Resume the sandbox approval with the original RunState and the same Session.',
    state,
  );
  Object.defineProperty(failure, 'cause', { value: cause });
  return failure;
}

export function checkNonStreamingCancellation(
  state: RunState<any, any>,
  publication?: RunnerSnapshotPublication,
) {
  try {
    checkCancellation(state._context);
  } catch (error) {
    if (publication?.committedApproval)
      throw approvalRecoveryError(state, error);
    throw error;
  }
}

// An approval with a pending Session write needs a resumable archive before
// the append. Keep the named destination intact until a successful resume.
export function namedSnapshotPublication(
  args: {
    callerHasState: boolean;
    persistSession?: (options?: SessionPersistenceOptions) => Promise<void>;
    failure?: { error: unknown };
  } & (
    | {
        stream: StreamedRunResult<any, any>;
        modelStreamAborted: boolean;
      }
    | {
        state: RunState<any, any>;
        completed: boolean;
        signal?: AbortSignal;
      }
  ),
): RunnerSnapshotPublication {
  const persist = args.persistSession;
  // A handler may retain the state even if it throws another error.
  const canRecover = (state: RunState<any, any>, error: unknown) =>
    args.callerHasState ||
    (error instanceof AgentsError && error.state === state);
  const publication: RunnerSnapshotPublication = {
    failure: args.failure,
    disposition(cleanupFailed) {
      const failure = publication.failure;
      if ('stream' in args) {
        if (!canResumeStreamInput(args.stream.state)) return 'skip';
        // An agent tool drains its own stream and may never deliver a result.
        if (
          !canRecover(args.stream.state, failure?.error) &&
          (failure ||
            (args.stream.cancelled &&
              !hasCommittedAgentToolOutcome(args.stream)))
        )
          return 'skip';
        return failure ||
          args.modelStreamAborted ||
          args.stream.cancelled ||
          persist
          ? 'fork'
          : 'rotate';
      }
      if (publication.committedApproval) return 'fork';
      if (
        args.completed &&
        !cleanupFailed &&
        !failure &&
        !cooperativeSignal(args.state._context)?.aborted
      ) {
        return persist || args.signal?.aborted ? 'fork' : 'rotate';
      }
      return canRecover(args.state, failure?.error) ? 'fork' : 'skip';
    },
  };
  if (persist) {
    publication.afterCleanup = async () => {
      const approval =
        !('stream' in args) &&
        args.state._currentStep?.type === 'next_step_interruption'
          ? args.state
          : undefined;
      const before = approval?._currentTurnPersistedItemCount ?? 0;
      try {
        // Capture the exact append for live reconciliation. A cancellation
        // during the history read must stop before dispatch records a write.
        await persist(
          approval
            ? {
                liveAdmission: {
                  beforeWrite: () => checkCancellation(approval._context),
                },
              }
            : undefined,
        );
      } catch (error) {
        publication.failure = { error };
      }
      if (!approval) return;
      // The cursor advances before compaction. A rejected append can also
      // have committed, but only the original live state can reconcile it.
      if (approval._currentTurnPersistedItemCount > before) {
        publication.committedApproval = true;
      }
      if (
        publication.failure &&
        (publication.committedApproval ||
          (hasPendingStreamInput(approval) && canResumeStreamInput(approval)))
      ) {
        publication.failure = {
          error: approvalRecoveryError(approval, publication.failure.error),
        };
      }
    };
  }
  return publication;
}

// Keep the original error and its recovery state accessible without mutating
// caller-owned errors or interpolating either failure into diagnostics.
export class SandboxRunCleanupError extends AggregateError {
  constructor(primary: unknown, cleanup: unknown) {
    super([primary, cleanup], 'The run and sandbox cleanup both failed.', {
      cause: primary,
    });
    ChildCheckpointError.registerSandboxCleanupError(this);
  }
}

// Only unwrap this runner's aggregate, never a caller-supplied cause.
export function primaryRunError(error: unknown) {
  return error instanceof SandboxRunCleanupError ? error.cause : error;
}

export async function finalizeSandboxRuntime<TContext>(args: {
  state: RunState<TContext, Agent<TContext, AgentOutputType>>;
  sandboxRuntime: SandboxRuntimeManager<TContext>;
  preserveSessionsForInterruption: boolean;
  finishAgentSpanForInterruption?: boolean;
  runError?: unknown;
  snapshotPublication?: RunnerSnapshotPublication;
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

  const disposeComputers = async () => {
    try {
      await disposeResolvedComputers(state);
    } catch (error) {
      logToolActionWarning(
        logger,
        'Failed to dispose computers after run:',
        error,
      );
    }
  };
  if (!preserveSessionsForInterruption) await disposeComputers();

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
      runFailed: runError !== undefined || !!args.snapshotPublication?.failure,
      snapshotPublication: args.snapshotPublication,
      tracingParent,
    });
  } finally {
    const lostPause =
      preserveSessionsForInterruption &&
      (failedSandboxSaves.has(state) ||
        (!!args.snapshotPublication && !state._sandbox));
    if (lostPause) {
      await disposeComputers();
    }
    if (state._currentAgentSpan) {
      try {
        if (
          !preserveSessionsForInterruption ||
          lostPause ||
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
