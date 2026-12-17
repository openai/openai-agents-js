import type { Agent, AgentOutputType } from '../agent';
import { UserError } from '../errors';
import { isAmbiguousApprovalError } from '../runContext';
import logger, { logToolActionWarning } from '../logger';
import { rehydrateProcessedResponseTools, type RunState } from '../runState';
import type { SandboxRuntimeManager } from '../sandbox/runtime';
import type { SandboxMemoryAgentRunner } from '../sandbox/memory/generation';
import type { SandboxRuntimeModel } from '../sandbox/runtime/agentPreparation';
import {
  isSandboxAgent,
  rebindSandboxAgent,
} from '../sandbox/runtime/agentKeys';
import { processedResponseRequiresExecutionToolRehydration } from '../sandbox/runtime/toolRehydration';
import { disposeResolvedComputers } from '../tool';
import { resetCurrentSpan } from '../tracing/context';
import type { Span } from '../tracing/spans';
import type { Trace } from '../tracing/traces';
import type { AgentInputItem } from '../types';
import { prepareAgentSnapshot } from './modelPreparation';
import type { ToolNameCollisionPolicy } from './runConfig';

export type SandboxMemoryPersistenceContext = {
  sdkSessionId?: () => Promise<string | undefined>;
  inputOverride?: () => string | AgentInputItem[] | undefined;
};

export async function prepareSandboxInterruptedTurnResume<
  TContext,
  TAgent extends Agent<TContext, AgentOutputType>,
>(args: {
  startingAgent: TAgent;
  state: RunState<TContext, TAgent>;
  sandboxRuntime: SandboxRuntimeManager<TContext>;
  runConfigModel?: SandboxRuntimeModel;
  toolNameCollisionPolicy?: ToolNameCollisionPolicy;
  deferSessionStart?: () => void;
  deferArtifacts?: boolean;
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
  // Resuming an existing handle lets the parent reject stale targets
  // before sibling side effects. Activation belongs to the actual child.
  if (
    args.deferSessionStart &&
    isSandboxAgent(state._currentAgent) &&
    sandboxRuntime.requiresWorkspaceActivation(state._currentAgent)
  ) {
    args.deferSessionStart();
    return;
  }
  // An interrupted parent may already have concrete tools bound to a
  // caller's session. If child preparation failed, a retry must honor
  // the new workspace and capabilities even without serialized placeholders.
  const pending = state._lastProcessedResponse;
  const current = state._currentAgent;
  const rebindParent =
    isSandboxAgent(current) &&
    state._hasPreparedMemoryCalls() &&
    (pending.functions.some(
      (run) =>
        !run.preserveToolOnExecutionRehydration &&
        !run.mcpToolBinding &&
        !current.tools.includes(run.tool) &&
        !state.getToolSearchRuntimeTools(current).includes(run.tool),
    ) ||
      pending.computerActions.some(
        (run) => !current.tools.includes(run.computer),
      ) ||
      pending.shellActions.some((run) => !current.tools.includes(run.shell)) ||
      pending.applyPatchActions.some(
        (run) => !current.tools.includes(run.applyPatch),
      ));
  const force = resumedPreservedSessions || args.deferArtifacts || rebindParent;
  if (force || requiresExecutionToolRehydration) {
    await rehydrateInterruptedTurnExecutionTools({
      // A live state still owns its original graph when the application
      // passes an equivalent new root on resume.
      startingAgent: state._memoryStartingAgent ?? startingAgent,
      state,
      sandboxRuntime,
      runConfigModel,
      toolNameCollisionPolicy,
      force,
      deferArtifacts: args.deferArtifacts,
      tracingParent,
    });
  }
}

export async function finalizeSandboxRuntime<TContext>(args: {
  state: RunState<TContext, Agent<TContext, AgentOutputType>>;
  sandboxRuntime: SandboxRuntimeManager<TContext>;
  preserveSessionsForInterruption: boolean;
  nested?: boolean;
  finishAgentSpanForInterruption?: boolean;
  childCleanupConflict?: unknown;
  runError?: unknown;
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

  let disposalConflict = args.childCleanupConflict;
  if (!preserveSessionsForInterruption) {
    try {
      await disposeResolvedComputers({
        owner: state._computerOwner,
        runContext: state._context._applicationContext(),
      });
    } catch (error) {
      // Finish releasing all resources before surfacing an ambiguous lookup.
      if (isAmbiguousApprovalError(error)) disposalConflict ??= error;
      else
        logToolActionWarning(
          logger,
          'Failed to dispose computers after run:',
          error,
        );
    }
  }

  try {
    await sandboxRuntime.enqueueMemoryGeneration(state, {
      exception: runError ?? disposalConflict,
      groupId,
      inputOverride: memoryContext?.inputOverride?.(),
      sdkSessionId: memoryContext?.sdkSessionId,
      runAgent: async (agent, input, runOptions) =>
        await runAgent(agent, input, runOptions),
      tracingParent,
    });
  } catch (error) {
    if (!isAmbiguousApprovalError(error)) throw error;
    disposalConflict ??= error;
  }
  try {
    await sandboxRuntime.cleanup(state, {
      preserveOwnedSessions: preserveSessionsForInterruption,
      tracingParent,
    });
  } catch (error) {
    if (!isAmbiguousApprovalError(error)) throw error;
    disposalConflict ??= error;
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
  if (disposalConflict && runError === undefined) {
    // A late write can fail after the run has paused. Give the caller
    // the checkpoint that still owns its workspace. Only a parent can
    // publish a nested interruption, after the whole batch settles.
    if (
      !args.nested &&
      preserveSessionsForInterruption &&
      state._currentStep?.type === 'next_step_interruption' &&
      isAmbiguousApprovalError(disposalConflict)
    ) {
      disposalConflict.state = state;
    }
    throw disposalConflict;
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
  deferArtifacts?: boolean;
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
  const snapshot = await prepareAgentSnapshot(
    state,
    preparedSandboxAgent.executionAgent,
    toolNameCollisionPolicy,
  );
  // Root capabilities can change while children and session callbacks run.
  // Rediscover on this workspace before committing any sibling or device.
  const recheck = args.deferArtifacts || state._hasPreparedMemoryCalls();
  if (!recheck) await snapshot.finish();
  const execution = preparedSandboxAgent.executionAgent;
  await rehydrateProcessedResponseTools(
    startingAgent,
    state,
    snapshot.tools,
    recheck
      ? async (caller) => {
          // Rediscover on the already bound workspace. Do not acquire another
          // session or warm up devices before the child actually claims this turn.
          return prepareAgentSnapshot(
            state,
            preparedSandboxAgent[rebindSandboxAgent]?.() ?? execution,
            toolNameCollisionPolicy,
            caller,
          );
        }
      : undefined,
  );
}

export function isSandboxRuntimeAgent<TContext>(
  agent: Agent<TContext, AgentOutputType>,
): boolean {
  return isSandboxAgent(agent);
}
