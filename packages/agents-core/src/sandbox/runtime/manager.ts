import { isAmbiguousApprovalError } from '../../utils/approvalError';
import { refreshPreparedAgentTools } from '../../agentToolConfiguration';
import type { Agent, AgentOutputType } from '../../agent';
import logger, { logModelAndToolActionWarning } from '../../logger';
import { UserError } from '../../errors';
import type { RunState } from '../../runState';
import type { AgentInputItem } from '../../types';
import type { Span, Trace } from '../../tracing';
import type { SandboxAgent } from '../agent';
import { Capability } from '../capabilities/base';
import type { Memory } from '../capabilities/memory';
import {
  applyRunnerMemoryDefaults,
  isMemoryCapability,
} from '../capabilities/memory';
import type {
  SandboxClient,
  SandboxClientCreateArgs,
  SandboxClientResumeOptions,
  SandboxRunConfig,
} from '../client';
import { SandboxLifecycleError, SandboxMountError } from '../errors';
import {
  cloneManifest,
  Environment,
  isEnvValueReference,
  isSerializedEnvValueReference,
  type ManifestInput,
  manifestAcknowledgesInContainerMountCredentialExposure,
  Manifest,
  replaceManifestMountCredentialExposurePolicy,
} from '../manifest';
import {
  captureLiveMountCredentialAuthorityIfAbsent,
  assertNoDockerInContainerMounts,
  assertSandboxSessionStateUsable,
  isSandboxSessionStateUnsafe,
  liveMountCredentialAuthorityMatches,
  liveMountEnvironmentAuthorityMatches,
  manifestHasInContainerMounts,
  manifestHasNonResumableMountAuthority,
  recordLiveMountCredentialAuthority,
  resolveAndValidateMountEnvironment,
  validateMountCredentialBoundaries,
  validateMountEnvironmentCredentialBoundaries,
  withExclusiveSandboxStateInspection,
} from '../mountSecurity';
import { type SandboxSessionLike, type SandboxSessionState } from '../session';
import { isDefaultRemoteMountCommandAllowlist } from '../shared/remoteMountCommandAllowlist';
import { serializeManifestEnvironment } from '../shared/environment';
import { stableJsonStringify } from '../shared/stableJson';
import type { SnapshotSpec } from '../snapshot';
import {
  getOrCreateSandboxMemoryGenerationManager,
  type SandboxMemoryAgentRunner,
} from '../memory/generation';
import {
  cloneSandboxCapabilities,
  prepareSandboxAgent,
  type SandboxRuntimeModel,
} from './agentPreparation';
import {
  acquireSandboxAgent,
  allocateAgentKeys,
  endSandboxPreparation,
  rebindSandboxAgent,
  getObjectId,
  indexAgentsByKey,
  isSandboxAgent,
  releaseSandboxAgents,
} from './agentKeys';
import {
  forgetLivePreservedOwnedSessions,
  forgetLivePreservedOwnedSessionHandle,
  hasRejectedLivePreservedOwnedSessions,
  livePreservedOwnedSessionEntries,
  livePreservedOwnedSession,
  preservedOwnedSessionAgentKeysWithoutLiveReuse,
  rejectLivePreservedOwnedSessionHandle,
  rememberRejectedLivePreservedOwnedSessionHandle,
  rememberLivePreservedOwnedSessions,
  type LivePreservedOwnedSessionEntry,
} from './livePreservedSessions';
import {
  applyManifestToProvidedSession,
  withExclusiveProvidedSessionManifestMutation,
} from './providedSessionManifest';
import { serializeSandboxRuntimeState } from './sessionSerialization';
import {
  assertMountCredentialsRebound,
  assertHostPathGrantsRebound,
  rebindPersistedMountCredentials,
  rebindPersistedPathGrants,
} from '../sandboxes/shared/manifestPersistence';
import {
  cleanupSandboxSession,
  hasSessionCleanup,
  runSandboxSessionPreStop,
  runSandboxSessionPreStopHooks,
} from './sessionLifecycle';
import {
  assertSessionStateEnvelope,
  assertTrustedManifestForDockerRunState,
  clientPreparedManifestAuthoritiesMatch,
  deserializeSandboxSessionStateEntry,
  getPreviousSerializedSessionsByAgent,
  getSerializedSandboxState,
  getSerializedSessionEntryForAgent,
  hasPreservedOwnedSessions,
  mergeClientPreparedManifestAuthority,
  resolveTrustedManifestForResume,
  serializedSessionEntryRequiresFreshMountAuthority,
  type SerializedSandboxState,
} from './sessionState';
import { withSandboxSpan } from './spans';
import { manifestWithRunAsUser, sandboxRunAsName } from './runAsManifest';
import { SandboxWorkspaceScope } from '../workspacePaths';

type SandboxPreparedAgent<TContext> = {
  /** @internal */
  [rebindSandboxAgent]?: () => Agent<TContext, AgentOutputType>;
  executionAgent: Agent<TContext, AgentOutputType>;
  turnInput: AgentInputItem[];
};

type OwnedSessionCloseTarget = 'all' | ReadonlySet<string>;

type SandboxCleanupPlan = {
  ownedSessionCloseTarget?: OwnedSessionCloseTarget;
  afterOwnedSessionClose?: {
    clearSandboxState?: boolean;
    forgetLivePreservedSessions?: boolean;
    removeFreshCreationSessionsFromSandboxState?: boolean;
    removeClosedSessionsFromSandboxState?: boolean;
  };
  deferredError?: unknown;
};

type LivePreservedOwnedSessionReuseDecision = {
  entry: LivePreservedOwnedSessionEntry;
  reusable: boolean;
  mountAuthorityChanged?: boolean;
};

type SandboxAgentIdentityRegistry = {
  agentKeys: Map<number, string>;
  agentsByKey: Map<string, Agent<any, AgentOutputType>>;
};

const sandboxAgentIdentitiesByRunState = new WeakMap<
  object,
  SandboxAgentIdentityRegistry
>();

export class SandboxRuntimeManager<TContext> {
  private readonly sandboxConfig?: SandboxRunConfig;
  private hasRunnerModelSettings: boolean;
  private readonly retryPreparation: boolean;
  private readonly onOwnedSession?: (
    key: string,
    created?: SandboxSessionLike<SandboxSessionState>,
  ) => void;
  private readonly workspaceScope: SandboxWorkspaceScope;
  private readonly runState?: RunState<
    TContext,
    Agent<TContext, AgentOutputType>
  >;
  private readonly agentKeys: Map<number, string>;
  private readonly agentsByKey: Map<string, Agent<TContext, AgentOutputType>>;
  private readonly acquiredAgents = new Map<
    number,
    SandboxAgent<TContext, AgentOutputType>
  >();
  private readonly sessionsByAgent = new Map<
    number,
    SandboxSessionLike<SandboxSessionState>
  >();
  private readonly sessionsByAgentKey = new Map<
    string,
    SandboxSessionLike<SandboxSessionState>
  >();
  private readonly sessionAgentNamesByKey = new Map<string, string>();
  private readonly preparedAgents = new Map<
    number,
    Agent<TContext, AgentOutputType>
  >();
  private readonly preparedSessions = new Map<
    number,
    SandboxSessionLike<SandboxSessionState>
  >();
  private readonly preparedManifestSignatures = new Map<number, string>();
  private readonly ownedSessionAgentKeys = new Set<string>();
  private readonly sessionStartPromises = new WeakMap<
    SandboxSessionLike<SandboxSessionState>,
    Promise<void>
  >();
  private activeMemory?: {
    session: SandboxSessionLike<SandboxSessionState>;
    memory: Memory;
    runAs?: string;
  };
  private currentAgentId?: number;

  constructor(args: {
    startingAgent: Agent<TContext, AgentOutputType>;
    sandboxConfig?: SandboxRunConfig;
    /** @internal */
    hasRunnerModelSettings?: boolean;
    /** @internal */
    retryPreparation?: boolean;
    /** @internal */
    inheritedMemoryRoutes?: Agent<any, any>;
    /** @internal */
    onOwnedSession?: (
      key: string,
      created?: SandboxSessionLike<SandboxSessionState>,
    ) => void;
    runState?: RunState<TContext, Agent<TContext, AgentOutputType>>;
  }) {
    this.sandboxConfig = args.sandboxConfig;
    this.hasRunnerModelSettings = args.hasRunnerModelSettings ?? false;
    this.onOwnedSession = args.onOwnedSession;
    this.retryPreparation = args.retryPreparation === true;
    this.workspaceScope = new SandboxWorkspaceScope(args.sandboxConfig?.cwd);
    this.runState = args.runState;
    const existingIdentityRegistry = args.runState
      ? sandboxAgentIdentitiesByRunState.get(args.runState)
      : undefined;
    if (existingIdentityRegistry) {
      this.agentKeys = existingIdentityRegistry.agentKeys;
      this.agentsByKey = existingIdentityRegistry.agentsByKey;
    } else if (
      !args.sandboxConfig &&
      !getSerializedSandboxState(args.runState)
    ) {
      // Keep empty maps local so a later configured run can index its starting graph.
      this.agentKeys = new Map();
      this.agentsByKey = new Map();
    } else {
      this.agentKeys = allocateAgentKeys(
        args.startingAgent,
        args.inheritedMemoryRoutes,
      );
      this.agentsByKey = indexAgentsByKey(args.startingAgent, this.agentKeys);
      if (args.runState) {
        sandboxAgentIdentitiesByRunState.set(args.runState, {
          agentKeys: this.agentKeys,
          agentsByKey: this.agentsByKey,
        });
      }
    }
  }

  async prepareAgent(args: {
    currentAgent: Agent<TContext, AgentOutputType>;
    turnInput: AgentInputItem[];
    runConfigModel?: SandboxRuntimeModel;
    tracingParent?: Span<any> | Trace;
  }): Promise<SandboxPreparedAgent<TContext>> {
    const { currentAgent, turnInput, runConfigModel, tracingParent } = args;
    if (!isSandboxAgent(currentAgent)) {
      this.activeMemory = undefined;
      return {
        executionAgent: currentAgent,
        turnInput,
      };
    }

    if (!this.sandboxConfig) {
      throw new UserError(
        'SandboxAgent execution requires `RunConfig.sandbox`.',
      );
    }

    return await withSandboxSpan(
      'sandbox.prepare_agent',
      {
        agent_name: currentAgent.name,
      },
      async (prepareSpan) => {
        this.acquireAgent(currentAgent);
        const session = await this.ensureSession(currentAgent, prepareSpan);
        await this.ensureWorkspaceScopeAccessible(
          session,
          sandboxRunAsName(currentAgent.runAs),
        );
        // Bind a clone to the live session so capability tools and instructions can carry
        // per-session state without mutating the public SandboxAgent instance.
        const bind = () => {
          const executionAgent = this.getPreparedAgent(
            currentAgent,
            session,
            runConfigModel,
            tracingParent,
          );
          const memory = executionAgent.capabilities.find(isMemoryCapability);
          if (memory) {
            if (memory.generate && this.hasRunnerModelSettings) {
              applyRunnerMemoryDefaults(memory.generate);
            }
            this.activeMemory = {
              session,
              memory,
              runAs: sandboxRunAsName(currentAgent.runAs),
            };
          } else {
            this.activeMemory = undefined;
          }

          return executionAgent;
        };
        const executionAgent = bind();
        return {
          executionAgent,
          // A pending call can yield to application code after preparation.
          // Retain only the session, never a stale copy of a capability.
          [rebindSandboxAgent]: () => {
            this.preparedAgents.delete(getObjectId(currentAgent));
            return bind();
          },
          turnInput: executionAgent.capabilities.reduce(
            (input, capability) => capability.processContext(input),
            turnInput,
          ),
        };
      },
      tracingParent,
    );
  }

  async cleanup(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    options: {
      preserveOwnedSessions?: boolean;
      /** @internal */
      unusedPreparation?: {
        retain?: (
          sessions: ReadonlyMap<
            string,
            SandboxSessionLike<SandboxSessionState>
          >,
        ) => void;
        released?: WeakSet<SandboxSessionLike<SandboxSessionState>>;
        created: ReadonlySet<SandboxSessionLike<SandboxSessionState>>;
      };
      tracingParent?: Span<any> | Trace;
    } = {},
  ): Promise<void> {
    const unused = options.unusedPreparation;
    const original = unused && getSerializedSandboxState(state);
    const preserveOwnedSessions = options.preserveOwnedSessions ?? false;
    const runCleanup = async (cleanupSpan?: Span<any> | Trace) => {
      let preserveCleanupHandles = false;
      try {
        let cleanupPlan: SandboxCleanupPlan;
        if (unused) {
          // Never serialize an unpublished preparation. A provider can
          // replace the only snapshot backing the original interruption.
          const close = new Set<string>();
          const kept = new Map<
            string,
            SandboxSessionLike<SandboxSessionState>
          >();
          for (const key of this.ownedSessionAgentKeys) {
            const session = this.sessionsByAgentKey.get(key);
            if (!session || unused.released?.has(session)) continue;
            const entry = getSerializedSessionEntryForAgent(original, key);
            if (
              preserveOwnedSessions &&
              entry?.preservedOwnedSession &&
              entry.reuseLiveSession !== false &&
              !unused.created.has(session)
            ) {
              kept.set(key, session);
            } else {
              close.add(key);
            }
          }
          if (preserveOwnedSessions) unused.retain?.(kept);
          cleanupPlan = { ownedSessionCloseTarget: close };
        } else {
          cleanupPlan = await this.planCleanup(
            state,
            { preserveOwnedSessions },
            cleanupSpan,
          );
        }
        await this.executeCleanupPlan(state, cleanupPlan, {
          onCloseError: () => {
            preserveCleanupHandles = true;
          },
          tracingParent: cleanupSpan,
        });
      } finally {
        if (hasPreservedOwnedSessions(getSerializedSandboxState(state))) {
          sandboxAgentIdentitiesByRunState.set(state, {
            agentKeys: this.agentKeys,
            agentsByKey: this.agentsByKey,
          });
        } else {
          sandboxAgentIdentitiesByRunState.delete(state);
        }
        this.releaseAgents();
        this.sessionsByAgent.clear();
        if (!preserveCleanupHandles) {
          this.sessionsByAgentKey.clear();
          this.sessionAgentNamesByKey.clear();
          this.ownedSessionAgentKeys.clear();
        }
        this.preparedAgents.clear();
        this.preparedSessions.clear();
        this.preparedManifestSignatures.clear();
        this.activeMemory = undefined;
        this.currentAgentId = undefined;
      }
    };

    if (
      this.sessionsByAgentKey.size === 0 &&
      this.preparedAgents.size === 0 &&
      this.ownedSessionAgentKeys.size === 0
    ) {
      await runCleanup(options.tracingParent);
      return;
    }

    await withSandboxSpan(
      'sandbox.cleanup',
      {},
      runCleanup,
      options.tracingParent,
    );
  }

  private async planCleanup(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    options: {
      preserveOwnedSessions: boolean;
    },
    tracingParent?: Span<any> | Trace,
  ): Promise<SandboxCleanupPlan> {
    if (this.sessionsByAgentKey.size > 0) {
      return await this.planCleanupForActiveSessions(state, options);
    }
    return await this.planCleanupForSerializedStateOnly(
      state,
      options,
      tracingParent,
    );
  }

  private async planCleanupForActiveSessions(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    options: {
      preserveOwnedSessions: boolean;
    },
  ): Promise<SandboxCleanupPlan> {
    const cleanupPlan: SandboxCleanupPlan = options.preserveOwnedSessions
      ? {}
      : {
          ownedSessionCloseTarget: 'all',
          afterOwnedSessionClose: {
            forgetLivePreservedSessions: true,
          },
        };

    const { closeErrors: rejectedCloseErrors } =
      await this.closeLivePreservedOwnedSessions(state, {
        rejectedOnly: true,
      });
    if (rejectedCloseErrors.length > 0) {
      cleanupPlan.deferredError = lifecycleErrorForCloseErrors(
        'Failed to close one or more rejected live sandbox sessions.',
        rejectedCloseErrors,
      );
    }

    try {
      await this.runPreStopHooksBeforeRelease();
      const serializedState = await this.serializeState({
        includeOwnedSessions: options.preserveOwnedSessions,
      });
      state._sandbox = serializedState;

      if (options.preserveOwnedSessions && serializedState) {
        rememberLivePreservedOwnedSessions({
          state,
          serializedState,
          sessionsByAgentKey: this.sessionsByAgentKey,
        });
        const serializedOnlySessionAgentKeys =
          preservedOwnedSessionAgentKeysWithoutLiveReuse(serializedState);
        if (serializedOnlySessionAgentKeys.size > 0) {
          cleanupPlan.ownedSessionCloseTarget = serializedOnlySessionAgentKeys;
          cleanupPlan.afterOwnedSessionClose = {
            removeFreshCreationSessionsFromSandboxState: true,
          };
        }
      }

      if (
        options.preserveOwnedSessions &&
        !serializedState &&
        this.ownedSessionAgentKeys.size > 0
      ) {
        cleanupPlan.ownedSessionCloseTarget = 'all';
        cleanupPlan.afterOwnedSessionClose = {
          forgetLivePreservedSessions: true,
        };
      }
    } catch (error) {
      cleanupPlan.deferredError = cleanupPlan.deferredError
        ? lifecycleErrorForCloseErrors(
            'Failed to clean up rejected live sessions and serialize active sandbox sessions.',
            [cleanupPlan.deferredError, error],
          )
        : error;
      if (this.ownedSessionAgentKeys.size > 0) {
        cleanupPlan.ownedSessionCloseTarget = 'all';
        cleanupPlan.afterOwnedSessionClose = {
          forgetLivePreservedSessions: true,
          removeClosedSessionsFromSandboxState: true,
        };
      }
    }

    return cleanupPlan;
  }

  private async planCleanupForSerializedStateOnly(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    options: {
      preserveOwnedSessions: boolean;
    },
    tracingParent?: Span<any> | Trace,
  ): Promise<SandboxCleanupPlan> {
    const cleanupPlan: SandboxCleanupPlan = options.preserveOwnedSessions
      ? {}
      : {
          ownedSessionCloseTarget: 'all',
          afterOwnedSessionClose: {
            forgetLivePreservedSessions: true,
          },
        };
    let sandboxState = getSerializedSandboxState(state);

    if (
      (hasPreservedOwnedSessions(sandboxState) ||
        hasRejectedLivePreservedOwnedSessions(state)) &&
      !options.preserveOwnedSessions
    ) {
      const { closedAgentKeys, closeErrors } =
        await this.closeLivePreservedOwnedSessions(state);
      if (closedAgentKeys.size > 0) {
        if (
          sandboxState &&
          !removeClosedPreservedOwnedSessions(sandboxState, closedAgentKeys)
        ) {
          state._sandbox = undefined;
          sandboxState = undefined;
        }
      }
      if (closeErrors.length) {
        throw lifecycleErrorForCloseErrors(
          'Failed to close one or more live preserved owned sandbox sessions.',
          closeErrors,
        );
      }

      if (hasPreservedOwnedSessions(sandboxState)) {
        if (this.sandboxConfig?.client) {
          try {
            await this.adoptPreservedOwnedSessions(tracingParent);
            if (this.ownedSessionAgentKeys.size > 0) {
              cleanupPlan.ownedSessionCloseTarget = 'all';
              cleanupPlan.afterOwnedSessionClose = {
                clearSandboxState: true,
                forgetLivePreservedSessions: true,
              };
            } else {
              cleanupPlan.ownedSessionCloseTarget = undefined;
              cleanupPlan.afterOwnedSessionClose = undefined;
            }
          } catch (error) {
            cleanupPlan.deferredError = error;
          }
        } else {
          state._sandbox = undefined;
          forgetLivePreservedOwnedSessions(state);
          cleanupPlan.ownedSessionCloseTarget = undefined;
          cleanupPlan.afterOwnedSessionClose = undefined;
        }
      } else if (closedAgentKeys.size > 0) {
        state._sandbox = undefined;
      }
    } else if (!hasPreservedOwnedSessions(sandboxState)) {
      state._sandbox = undefined;
      forgetLivePreservedOwnedSessions(state);
    }

    return cleanupPlan;
  }

  private async executeCleanupPlan(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    plan: SandboxCleanupPlan,
    options: {
      onCloseError: () => void;
      tracingParent?: Span<any> | Trace;
    },
  ): Promise<void> {
    if (plan.ownedSessionCloseTarget) {
      let closeResult: {
        closedAgentKeys: ReadonlySet<string>;
        closeErrors: unknown[];
      };
      try {
        closeResult = await this.closeOwnedSessions(
          plan.ownedSessionCloseTarget === 'all'
            ? undefined
            : plan.ownedSessionCloseTarget,
          {
            removeClosedSessionsFromSandboxState: Boolean(
              plan.afterOwnedSessionClose
                ?.removeClosedSessionsFromSandboxState ||
              plan.afterOwnedSessionClose?.clearSandboxState,
            ),
            tracingParent: options.tracingParent,
          },
        );
      } catch (error) {
        options.onCloseError();
        throw error;
      }
      const { closedAgentKeys: closedSessionAgentKeys, closeErrors } =
        closeResult;

      if (plan.afterOwnedSessionClose?.forgetLivePreservedSessions) {
        forgetLivePreservedOwnedSessions(state);
      }
      if (
        plan.afterOwnedSessionClose?.removeFreshCreationSessionsFromSandboxState
      ) {
        const sandboxState = getSerializedSandboxState(state);
        const freshCreationAgentKeys = new Set(
          [...closedSessionAgentKeys].filter(
            (agentKey) =>
              sandboxState?.sessionsByAgent[agentKey]?.requiresFreshCreation ===
              true,
          ),
        );
        if (freshCreationAgentKeys.size > 0) {
          this.invalidateSerializedSessions(freshCreationAgentKeys);
        }
      }
      if (plan.afterOwnedSessionClose?.removeClosedSessionsFromSandboxState) {
        const sandboxState = getSerializedSandboxState(state);
        if (
          sandboxState &&
          !removeClosedSerializedSessions(sandboxState, closedSessionAgentKeys)
        ) {
          state._sandbox = undefined;
        }
      }
      if (closeErrors.length > 0) {
        options.onCloseError();
        throw lifecycleErrorForCloseErrors(
          'Failed to close one or more owned sandbox sessions.',
          closeErrors,
        );
      }
      if (plan.afterOwnedSessionClose?.clearSandboxState) {
        state._sandbox = undefined;
      }
    }

    if (plan.deferredError) {
      throw plan.deferredError;
    }
  }

  private async closeLivePreservedOwnedSessions(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    options: { rejectedOnly?: boolean } = {},
  ): Promise<{
    closedAgentKeys: Set<string>;
    closeErrors: unknown[];
  }> {
    const sessionAgentKeys = new Map<
      SandboxSessionLike<SandboxSessionState>,
      string[]
    >();
    for (const entry of livePreservedOwnedSessionEntries(state)) {
      if (options.rejectedOnly && !entry.reuseRejected) {
        continue;
      }
      const agentKeys = sessionAgentKeys.get(entry.session) ?? [];
      agentKeys.push(entry.agentKey);
      sessionAgentKeys.set(entry.session, agentKeys);
    }
    const closedAgentKeys = new Set<string>();
    const closeErrors: unknown[] = [];
    for (const [session, agentKeys] of sessionAgentKeys) {
      rejectLivePreservedOwnedSessionHandle({ state, session });
      this.detachSessionAliases(session);
      try {
        await cleanupSandboxSession(session);
        forgetLivePreservedOwnedSessionHandle({ state, session });
        for (const agentKey of agentKeys) {
          closedAgentKeys.add(agentKey);
        }
      } catch (error) {
        closeErrors.push(error);
      }
    }
    const agentKeysWithLiveHandles = new Set(
      livePreservedOwnedSessionEntries(state).map((entry) => entry.agentKey),
    );
    for (const agentKey of agentKeysWithLiveHandles) {
      closedAgentKeys.delete(agentKey);
    }
    return { closedAgentKeys, closeErrors };
  }

  private async runPreStopHooksBeforeRelease(): Promise<void> {
    const shouldRunForOwnedSessions = Boolean(
      this.sandboxConfig?.client?.serializeSessionState,
    );
    const sessionsForPreStop = new Set<
      SandboxSessionLike<SandboxSessionState>
    >();
    const sessionsForHooks = new Set<SandboxSessionLike<SandboxSessionState>>();

    for (const [agentKey, session] of this.sessionsByAgentKey) {
      if (!this.ownedSessionAgentKeys.has(agentKey)) {
        sessionsForPreStop.add(session);
        continue;
      }

      // Owned sessions without serialization run hooks through the close lifecycle.
      if (shouldRunForOwnedSessions) {
        sessionsForHooks.add(session);
      }
    }

    for (const session of sessionsForPreStop) {
      await runSandboxSessionPreStop(session);
    }
    for (const session of sessionsForHooks) {
      if (!sessionsForPreStop.has(session)) {
        await runSandboxSessionPreStopHooks(session);
      }
    }
  }

  async enqueueMemoryGeneration(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    args: {
      exception?: unknown;
      groupId?: string;
      inputOverride?: string | AgentInputItem[];
      sdkSessionId?: () => Promise<string | undefined>;
      runAgent: SandboxMemoryAgentRunner;
      tracingParent?: Span<any> | Trace;
    },
  ): Promise<void> {
    if (!this.activeMemory || this.activeMemory.memory.generate === null) {
      return;
    }

    try {
      const manager = getOrCreateSandboxMemoryGenerationManager({
        session: this.activeMemory.session,
        memory: this.activeMemory.memory,
        runAs: this.activeMemory.runAs,
        runAgent: args.runAgent,
        tracingParent: args.tracingParent,
      });
      await manager.enqueueState(state, {
        exception: args.exception,
        inputOverride: args.inputOverride,
        rolloutIdentity: {
          conversationId: state._conversationId ?? undefined,
          sdkSessionId: await args.sdkSessionId?.(),
          groupId: args.groupId,
        },
      });
    } catch (error) {
      if (isAmbiguousApprovalError(error)) throw error;
      logModelAndToolActionWarning(
        logger,
        'Failed to enqueue sandbox memory generation:',
        error,
      );
    }
  }

  async adoptPreservedOwnedSessions(
    tracingParent?: Span<any> | Trace,
  ): Promise<boolean> {
    // An explicit state replaces any preserved RunState entry. Do not inspect
    // or resume that stale envelope before the replacement is processed. Signal
    // callers to rehydrate any live tool closures against the explicit state.
    if (this.sandboxConfig?.sessionState !== undefined) {
      return true;
    }
    const sandboxState = getSerializedSandboxState(this.runState);
    if (!hasPreservedOwnedSessions(sandboxState)) {
      return false;
    }

    const client = this.sandboxConfig?.client;
    if (!client) {
      throw new UserError(
        'Sandbox client must be configured to restore preserved sandbox sessions.',
      );
    }
    if (sandboxState && sandboxState.backendId !== client.backendId) {
      throw new UserError(
        'RunState sandbox backend does not match the configured sandbox client.',
      );
    }

    // Validate the whole Docker handoff before adopting any session. Partial
    // adoption would drop unprocessed live handles when cleanup saves the run.
    const isDocker = client.backendId === 'docker';
    const preservedEntries = this.preservedOwnerKeys(client).map(
      (agentKey) => ({
        agentKey,
        dockerManifest: isDocker
          ? this.resolveTrustedManifestForAgentKey(agentKey)
          : undefined,
      }),
    );
    // A retained provider handle still belongs to a freshly restored child.
    // Revalidate its tools and acquire the current workspace on every retry.
    let resumedSession = this.retryPreparation;

    for (const { agentKey, dockerManifest } of preservedEntries) {
      if (this.sessionsByAgentKey.has(agentKey)) {
        continue;
      }
      const entry = getSerializedSessionEntryForAgent(
        getSerializedSandboxState(this.runState),
        agentKey,
      );
      if (!entry?.preservedOwnedSession) {
        continue;
      }
      assertSessionStateEnvelope(client, entry.sessionState);
      const trustedManifest = isDocker
        ? dockerManifest
        : this.resolveTrustedManifestForAgentKey(agentKey);
      const clientPreparesEnvironment =
        client.environmentPreparation === 'client';
      const resumeTrustedManifest = clientPreparesEnvironment
        ? resolveTrustedManifestForResume(
            client,
            trustedManifest,
            this.sandboxConfig?.options,
          )
        : trustedManifest;
      if (clientPreparesEnvironment && !resumeTrustedManifest) {
        throw new UserError(
          'Client-owned environment preparation requires a current trusted manifest before resuming a preserved sandbox session.',
        );
      }
      const liveDecision = await this.inspectLivePreservedOwnedSessionReuse({
        client,
        agentKey,
        serializedEntry: entry,
        trustedManifest: resumeTrustedManifest,
        trustedManifestAlreadyResolved: clientPreparesEnvironment,
      });
      if (entry.requiresFreshCreation === true) {
        if (liveDecision) {
          await this.discardLiveSessionWithChangedMountAuthority(liveDecision);
          continue;
        }
        throw serializedOwnedSessionReplacementError(client);
      }
      if (liveDecision?.reusable) {
        this.sessionsByAgentKey.set(agentKey, liveDecision.entry.session);
        this.sessionAgentNamesByKey.set(
          agentKey,
          liveDecision.entry.currentAgentName,
        );
        this.trackOwnedSession(agentKey);
        continue;
      }
      if (liveDecision?.mountAuthorityChanged) {
        await this.discardLiveSessionWithChangedMountAuthority(liveDecision);
        continue;
      }
      if (
        client.serializedSessionStateRequiresFreshCreation ||
        serializedSessionEntryRequiresFreshMountAuthority(entry) ||
        (resumeTrustedManifest &&
          (manifestHasInContainerMounts(resumeTrustedManifest) ||
            manifestHasNonResumableMountAuthority(resumeTrustedManifest)))
      ) {
        if (liveDecision) {
          await this.discardLiveSessionWithChangedMountAuthority(liveDecision);
        } else {
          this.invalidateSerializedSession(agentKey);
        }
        continue;
      }
      if (!client.resume) {
        throw new UserError(
          'Sandbox client must implement resume() to restore preserved sandbox sessions.',
        );
      }
      const serializedState = await deserializeSandboxSessionStateEntry(
        client,
        entry,
        resumeTrustedManifest,
        {
          clientOptions: this.sandboxConfig?.options,
          snapshot: this.sandboxConfig?.snapshot,
        },
        { trustedManifestAlreadyResolved: clientPreparesEnvironment },
      );
      if (!serializedState) {
        continue;
      }
      if (
        await serializedSessionStateRequiresFreshCreationForOptions(
          client,
          serializedState,
          {
            archiveLimits: this.sandboxConfig?.archiveLimits,
            clientOptions: this.sandboxConfig?.options,
            ...(clientPreparesEnvironment
              ? { trustedManifest: resumeTrustedManifest }
              : {}),
          },
        )
      ) {
        if (liveDecision) {
          await this.discardLiveSessionWithChangedMountAuthority(liveDecision);
        } else {
          throw serializedOwnedSessionReplacementError(client);
        }
        continue;
      }
      const rejectedLiveEntry =
        await this.prepareRejectedLiveSessionReplacement(client, liveDecision);
      let session = await withSandboxSpan(
        'sandbox.resume_session',
        {
          agent_name: entry.currentAgentName,
          backend_id: client.backendId,
        },
        async () =>
          await resumeSandboxSession(client, serializedState, {
            archiveLimits: this.sandboxConfig?.archiveLimits,
            clientOptions: this.sandboxConfig?.options,
            ...(clientPreparesEnvironment
              ? { trustedManifest: resumeTrustedManifest }
              : {}),
          }),
        tracingParent,
      );
      session = await this.replaceRejectedLiveSession(
        rejectedLiveEntry,
        session,
      );
      try {
        this.applyArchiveLimits(session);
      } catch (error) {
        await this.releaseUnregisteredSession(session);
        throw error;
      }
      this.sessionsByAgentKey.set(agentKey, session);
      this.sessionAgentNamesByKey.set(agentKey, entry.currentAgentName);
      this.trackOwnedSession(agentKey);
      resumedSession = true;
    }
    return resumedSession;
  }

  private trackOwnedSession(
    agentKey: string,
    created?: SandboxSessionLike<SandboxSessionState>,
  ) {
    this.ownedSessionAgentKeys.add(agentKey);
    this.onOwnedSession?.(agentKey, created);
  }

  /** @internal Keep the bound session while a queued call waits its turn. */
  [endSandboxPreparation](): (hasRunnerModelSettings: boolean) => void {
    const agents = Array.from(this.acquiredAgents.values());
    this.releaseAgents();
    return (hasRunnerModelSettings) => {
      // The child runner is constructed after its input builder. Its
      // settings determine the model defaults when capabilities rebind.
      this.hasRunnerModelSettings = hasRunnerModelSettings;
      for (const agent of agents) this.acquireAgent(agent);
    };
  }

  private acquireAgent(agent: SandboxAgent<TContext, AgentOutputType>): void {
    const agentId = getObjectId(agent);
    if (this.acquiredAgents.has(agentId)) {
      return;
    }
    acquireSandboxAgent(agent);
    this.acquiredAgents.set(agentId, agent);
  }

  private async ensureSession(
    agent: SandboxAgent<TContext, AgentOutputType>,
    tracingParent?: Span<any> | Trace,
  ): Promise<SandboxSessionLike<SandboxSessionState>> {
    const agentId = getObjectId(agent);
    const agentKey = this.agentKey(agent);
    const existing = this.sessionsByAgent.get(agentId);
    if (existing) {
      assertSandboxSessionStateUsable(existing.state);
      this.currentAgentId = agentId;
      return existing;
    }
    const existingByKey = this.sessionsByAgentKey.get(agentKey);
    if (existingByKey) {
      assertSandboxSessionStateUsable(existingByKey.state);
      this.applyArchiveLimits(existingByKey);
      await this.ensureSessionStarted(existingByKey, agent, 'resume', {
        oncePerSession: true,
        tracingParent,
      });
      this.currentAgentId = agentId;
      this.sessionsByAgent.set(agentId, existingByKey);
      this.sessionAgentNamesByKey.set(agentKey, agent.name);
      return existingByKey;
    }

    if (this.sandboxConfig?.session) {
      const session = this.sandboxConfig.session;
      assertSandboxSessionStateUsable(session.state);
      this.applyArchiveLimits(session);
      const configuredManifest = this.resolveConfiguredManifest(agent, {
        providedSession: session,
      });
      if (
        this.sandboxConfig.client?.environmentPreparation === 'client' &&
        (manifestHasDeferredEnvironmentValues(configuredManifest.manifest) ||
          manifestHasDeferredEnvironmentValues(session.state.manifest))
      ) {
        throw new UserError(
          'Client-owned environment preparation cannot revalidate deferred environment values for an already-running provided session. Resume the session through the client instead.',
        );
      }
      // Provided sessions are already running, so only a safe additive manifest delta can
      // be applied instead of reprovisioning root, env, users, groups, or mounts.
      await applyManifestToProvidedSession(
        session,
        configuredManifest.manifest,
        sandboxRunAsName(agent.runAs),
      );
      await this.ensureSessionStarted(session, agent, 'provided', {
        oncePerSession: true,
        tracingParent,
      });
      this.registerSessionForAgent(agent, session);
      return session;
    }

    const configuredManifest = this.resolveConfiguredManifest(agent);
    validateMountCredentialBoundaries(configuredManifest.manifest);

    const client = this.requireClient();
    const resumed = await this.resumeSessionForAgent(
      client,
      agent,
      configuredManifest.manifest,
      tracingParent,
    );
    let session = resumed;
    let createManifest: Manifest | undefined;
    const clientPreparesEnvironment =
      client.environmentPreparation === 'client';
    if (!session) {
      if (!client.create) {
        throw new UserError(
          'Sandbox execution requires a sandbox client with create() support.',
        );
      }
      if (clientPreparesEnvironment) {
        validateMountEnvironmentCredentialBoundaries(
          configuredManifest.manifest,
          {},
          { preserveDeferredValuePresence: true },
        );
      }
      createManifest = clientPreparesEnvironment
        ? cloneManifest(configuredManifest.manifest)
        : await resolveAndValidateMountEnvironment(configuredManifest.manifest);
      const createSession = client.create.bind(client);
      const createArgs: SandboxClientCreateArgs = {
        snapshot: this.resolveSnapshotSpec(client),
        options: this.sandboxConfig?.options,
        concurrencyLimits: this.sandboxConfig?.concurrencyLimits,
        archiveLimits: this.sandboxConfig?.archiveLimits,
      };
      if (configuredManifest.passToCreate) {
        createArgs.manifest = createManifest;
      }

      session = await withSandboxSpan(
        'sandbox.create_session',
        {
          agent_name: agent.name,
          backend_id: client.backendId,
        },
        async () => await createSession(createArgs),
        tracingParent,
      );
    }

    try {
      if (createManifest && clientPreparesEnvironment) {
        bindClientPreparedTrustedManifest(session, configuredManifest.manifest);
      } else if (createManifest && configuredManifest.passToCreate) {
        session.state.environment = {
          ...(session.state.environment ?? {}),
          ...(await createManifest.resolveEnvironment()),
        };
        const manifestWithTrustedPolicies = manifestWithTrustedRuntimePolicies(
          session.state.manifest,
          configuredManifest.manifest,
        );
        recordLiveMountCredentialAuthority(
          manifestWithTrustedPolicies,
          session.state.manifest,
        );
        session.state.manifest = manifestWithTrustedPolicies;
      }
      this.applyArchiveLimits(session);
      await this.ensureSessionStarted(
        session,
        agent,
        resumed ? 'resume' : 'create',
        {
          tracingParent,
        },
      );
    } catch (error) {
      await this.releaseUnregisteredSession(session);
      throw error;
    }
    this.registerSessionForAgent(agent, session, { owned: true });
    return session;
  }

  private async releaseUnregisteredSession(
    session: SandboxSessionLike<SandboxSessionState>,
  ): Promise<void> {
    // An unready session must not be serialized. Registered aliases already
    // belong to the run's cleanup path.
    if (![...this.sessionsByAgentKey.values()].includes(session)) {
      try {
        await cleanupSandboxSession(session);
      } catch (cleanupError) {
        logModelAndToolActionWarning(
          logger,
          'Failed to clean up sandbox after startup failure:',
          cleanupError,
        );
      }
    }
  }

  /** @internal Only inspect an already running workspace in preflight. */
  requiresWorkspaceActivation(
    current: SandboxAgent<TContext, AgentOutputType>,
  ): boolean {
    const session =
      this.sandboxConfig?.session ??
      this.sessionsByAgentKey.get(this.agentKey(current));
    // An earlier gateway can be running even if the current worker
    // needs a fresh session because its mounts cannot be restored.
    return !session || Boolean(session.start);
  }

  private applyArchiveLimits(
    session: SandboxSessionLike<SandboxSessionState>,
  ): void {
    if (this.sandboxConfig?.archiveLimits === undefined) {
      return;
    }
    session.setArchiveLimits?.(this.sandboxConfig.archiveLimits);
  }

  private registerSessionForAgent(
    agent: SandboxAgent<TContext, AgentOutputType>,
    session: SandboxSessionLike<SandboxSessionState>,
    options: {
      owned?: boolean;
    } = {},
  ): void {
    const agentId = getObjectId(agent);
    const agentKey = this.agentKey(agent);
    this.currentAgentId = agentId;
    this.sessionsByAgent.set(agentId, session);
    this.sessionsByAgentKey.set(agentKey, session);
    this.sessionAgentNamesByKey.set(agentKey, agent.name);
    if (options.owned) {
      this.trackOwnedSession(agentKey, session);
      captureLiveMountCredentialAuthorityIfAbsent(
        session.state.manifest,
        session.state.environment,
      );
    }
  }

  private async ensureSessionStarted(
    session: SandboxSessionLike<SandboxSessionState>,
    agent: SandboxAgent<TContext, AgentOutputType>,
    reason: string,
    options: {
      oncePerSession?: boolean;
      tracingParent?: Span<any> | Trace;
    } = {},
  ): Promise<void> {
    if (!session.start) {
      return;
    }
    if (options.oncePerSession) {
      // Provided and resumed sessions may be shared by multiple agents in one run; keep
      // their provider-specific start hook idempotent.
      const started = this.sessionStartPromises.get(session);
      if (started) {
        await started;
        return;
      }
    }
    if (session.running && (await session.running())) {
      if (options.oncePerSession) {
        this.sessionStartPromises.set(session, Promise.resolve());
      }
      return;
    }

    const startPromise = withSandboxSpan(
      'sandbox.start',
      {
        agent_name: agent.name,
      },
      async () => {
        await session.start!({ reason });
      },
      options.tracingParent,
    );
    if (options.oncePerSession) {
      this.sessionStartPromises.set(session, startPromise);
    }
    try {
      await startPromise;
    } catch (error) {
      if (options.oncePerSession) {
        this.sessionStartPromises.delete(session);
      }
      throw error;
    }
  }

  private getPreparedAgent(
    agent: SandboxAgent<TContext, AgentOutputType>,
    session: SandboxSessionLike<SandboxSessionState>,
    runConfigModel?: SandboxRuntimeModel,
    tracingParent?: Span<any> | Trace,
  ): SandboxAgent<TContext, AgentOutputType> {
    const agentId = getObjectId(agent);
    const manifestSignature = getManifestSignature(session.state.manifest);
    const cached = this.preparedAgents.get(agentId);
    if (
      cached &&
      this.preparedSessions.get(agentId) === session &&
      this.preparedManifestSignatures.get(agentId) === manifestSignature
    ) {
      const cachedSandboxAgent = cached as SandboxAgent<
        TContext,
        AgentOutputType
      >;
      for (const capability of cachedSandboxAgent.capabilities) {
        capability.bindTracingParent(tracingParent);
      }
      refreshPreparedAgentTools(cachedSandboxAgent);
      return cachedSandboxAgent;
    }

    // Capability instructions include a rendered filesystem view, so a manifest change
    // invalidates the prepared-agent cache even when the live session object is unchanged.
    const prepared = prepareSandboxAgent({
      agent,
      session,
      capabilities: cloneSandboxCapabilities(agent.capabilities),
      runConfigModel,
      processManifest: false,
      tracingParent,
      workspaceScope: this.workspaceScope,
    });
    this.preparedAgents.set(agentId, prepared);
    this.preparedSessions.set(agentId, session);
    this.preparedManifestSignatures.set(agentId, manifestSignature);
    return prepared;
  }

  private async ensureWorkspaceScopeAccessible(
    session: SandboxSessionLike<SandboxSessionState>,
    runAs?: string,
  ): Promise<void> {
    const cwd = this.workspaceScope.cwd;
    if (cwd === undefined) {
      return;
    }
    if (!session.directoryExists) {
      throw new UserError(
        'Sandbox sessions used with sandbox.cwd must provide directoryExists().',
      );
    }

    const accessible = await session.directoryExists(cwd, runAs);
    if (!accessible) {
      throw new UserError(
        `Sandbox working directory "${cwd}" does not exist or is not accessible.`,
      );
    }
  }

  private async resumeSessionForAgent(
    client: SandboxClient,
    agent: SandboxAgent<TContext, AgentOutputType>,
    trustedManifest: Manifest,
    tracingParent?: Span<any> | Trace,
  ): Promise<SandboxSessionLike<SandboxSessionState> | undefined> {
    const agentKey = this.agentKey(agent);
    const serializedEntry = getSerializedSessionEntryForAgent(
      getSerializedSandboxState(this.runState),
      agentKey,
    );
    const explicitSessionStateInput = this.sandboxConfig?.sessionState;
    const hasExplicitSessionState = explicitSessionStateInput !== undefined;
    if (!hasExplicitSessionState && serializedEntry) {
      assertSessionStateEnvelope(client, serializedEntry.sessionState);
    }
    const clientPreparesEnvironment =
      client.environmentPreparation === 'client';
    const resumeTrustedManifest =
      clientPreparesEnvironment &&
      (hasExplicitSessionState || serializedEntry !== undefined)
        ? resolveTrustedManifestForResume(
            client,
            trustedManifest,
            this.sandboxConfig?.options,
          )!
        : trustedManifest;
    const explicitTrustedManifest = explicitSessionStateInput
      ? resumeTrustedManifest
      : trustedManifest;
    if (explicitSessionStateInput) {
      client.validateSessionStateForResume?.(
        { source: 'explicit', state: explicitSessionStateInput },
        {
          archiveLimits: this.sandboxConfig?.archiveLimits,
          clientOptions: this.sandboxConfig?.options,
          ...(clientPreparesEnvironment
            ? { trustedManifest: explicitTrustedManifest }
            : {}),
        },
      );
    }
    const explicitResume = hasExplicitSessionState
      ? await this.prepareExplicitSessionStateForResume(
          client,
          trustedManifest,
          clientPreparesEnvironment ? explicitTrustedManifest : undefined,
        )
      : undefined;
    const explicitSessionState = explicitResume?.state;
    if (explicitSessionState && !client.resume) {
      throw new UserError(
        'Sandbox client must implement resume() to restore sandbox session state.',
      );
    }
    const explicitClientPreparedLiveEntry =
      hasExplicitSessionState && clientPreparesEnvironment
        ? livePreservedOwnedSession({
            runState: this.runState,
            client,
            agentKey,
            serializedEntry,
          })
        : undefined;
    const liveDecision =
      hasExplicitSessionState && clientPreparesEnvironment
        ? explicitClientPreparedLiveEntry
          ? { entry: explicitClientPreparedLiveEntry, reusable: false }
          : undefined
        : await this.inspectLivePreservedOwnedSessionReuse({
            client,
            agentKey,
            serializedEntry,
            trustedManifest: resumeTrustedManifest,
            trustedManifestAlreadyResolved: clientPreparesEnvironment,
          });
    if (
      !hasExplicitSessionState &&
      serializedEntry?.requiresFreshCreation === true
    ) {
      if (liveDecision) {
        await this.discardLiveSessionWithChangedMountAuthority(liveDecision);
        return undefined;
      }
      throw serializedOwnedSessionReplacementError(client);
    }
    if (!hasExplicitSessionState && liveDecision?.reusable) {
      return liveDecision.entry.session;
    }
    if (!hasExplicitSessionState && liveDecision?.mountAuthorityChanged) {
      await this.discardLiveSessionWithChangedMountAuthority(liveDecision);
      return undefined;
    }
    if (
      !hasExplicitSessionState &&
      (client.serializedSessionStateRequiresFreshCreation ||
        manifestHasInContainerMounts(resumeTrustedManifest) ||
        manifestHasNonResumableMountAuthority(resumeTrustedManifest) ||
        serializedSessionEntryRequiresFreshMountAuthority(serializedEntry))
    ) {
      if (liveDecision) {
        await this.discardLiveSessionWithChangedMountAuthority(liveDecision);
      } else {
        this.invalidateSerializedSession(agentKey);
      }
      return undefined;
    }
    if (!client.resume) {
      if (this.sandboxConfig?.sessionState || serializedEntry) {
        throw new UserError(
          'Sandbox client must implement resume() to restore sandbox session state.',
        );
      }
      return undefined;
    }
    if (explicitSessionState) {
      const rejectedLiveEntry =
        await this.prepareRejectedLiveSessionReplacement(
          client,
          liveDecision ? { ...liveDecision, reusable: false } : undefined,
        );
      const session = await withSandboxSpan(
        'sandbox.resume_session',
        {
          agent_name: agent.name,
          backend_id: client.backendId,
        },
        async () =>
          await resumeSandboxSession(client, explicitSessionState, {
            archiveLimits: this.sandboxConfig?.archiveLimits,
            clientOptions: this.sandboxConfig?.options,
            ...(clientPreparesEnvironment
              ? { trustedManifest: explicitResume?.trustedManifest }
              : {}),
          }),
        tracingParent,
      );
      return await this.replaceRejectedLiveSession(rejectedLiveEntry, session);
    }

    const serializedState = await deserializeSandboxSessionStateEntry(
      client,
      serializedEntry,
      resumeTrustedManifest,
      {
        clientOptions: this.sandboxConfig?.options,
        snapshot: this.sandboxConfig?.snapshot,
      },
      { trustedManifestAlreadyResolved: clientPreparesEnvironment },
    );
    if (!serializedState) {
      return undefined;
    }

    if (
      await serializedSessionStateRequiresFreshCreationForOptions(
        client,
        serializedState,
        {
          archiveLimits: this.sandboxConfig?.archiveLimits,
          clientOptions: this.sandboxConfig?.options,
          ...(clientPreparesEnvironment
            ? { trustedManifest: resumeTrustedManifest }
            : {}),
        },
      )
    ) {
      if (liveDecision) {
        await this.discardLiveSessionWithChangedMountAuthority(liveDecision);
      } else {
        throw serializedOwnedSessionReplacementError(client);
      }
      return undefined;
    }

    const rejectedLiveEntry = await this.prepareRejectedLiveSessionReplacement(
      client,
      liveDecision,
    );
    const session = await withSandboxSpan(
      'sandbox.resume_session',
      {
        agent_name: agent.name,
        backend_id: client.backendId,
      },
      async () =>
        await resumeSandboxSession(client, serializedState, {
          archiveLimits: this.sandboxConfig?.archiveLimits,
          clientOptions: this.sandboxConfig?.options,
          ...(clientPreparesEnvironment
            ? { trustedManifest: resumeTrustedManifest }
            : {}),
        }),
      tracingParent,
    );
    return await this.replaceRejectedLiveSession(rejectedLiveEntry, session);
  }

  private async prepareExplicitSessionStateForResume(
    client: SandboxClient,
    trustedManifest: Manifest,
    preResolvedTrustedManifest?: Manifest,
  ): Promise<{ state: SandboxSessionState; trustedManifest: Manifest }> {
    const persistedState = this.sandboxConfig!.sessionState!;
    const trustedManifestForPolicy =
      preResolvedTrustedManifest ?? trustedManifest;
    if (
      client.serializedSessionStateRequiresFreshCreation ||
      manifestHasInContainerMounts(trustedManifestForPolicy) ||
      manifestHasNonResumableMountAuthority(trustedManifestForPolicy) ||
      manifestHasInContainerMounts(persistedState.manifest) ||
      manifestHasNonResumableMountAuthority(persistedState.manifest)
    ) {
      throw new UserError(
        client.serializedSessionStateRequiresFreshCreation
          ? 'This sandbox provider cannot safely resume persisted session state. Create a fresh sandbox from current trusted configuration.'
          : 'Sandbox session state with in-container mounts cannot be resumed safely. Create a fresh sandbox from the current trusted manifest.',
      );
    }
    const resolvedTrustedManifest =
      preResolvedTrustedManifest ??
      resolveTrustedManifestForResume(
        client,
        trustedManifest,
        this.sandboxConfig?.options,
      )!;
    if (
      client.backendId === 'docker' &&
      client.environmentPreparation !== 'client' &&
      Object.keys(persistedState.manifest.environment).some(
        (key) => !(key in trustedManifestForPolicy.environment),
      )
    ) {
      throw new UserError(
        'Docker sandbox session state cannot be resumed because the current trusted manifest removes an environment variable. Start a fresh session from a snapshot instead.',
      );
    }
    const topologyReboundState = rebindPersistedMountCredentials(
      persistedState,
      resolvedTrustedManifest,
    );
    assertMountCredentialsRebound(topologyReboundState);
    if (
      !liveMountCredentialAuthorityMatches(
        persistedState.manifest,
        resolvedTrustedManifest,
      )
    ) {
      throw new SandboxMountError(
        'Sandbox session state mount authority does not match the current trusted manifest. Create a fresh sandbox from current trusted configuration.',
        undefined,
        'mount_config_invalid',
      );
    }
    if (client.environmentPreparation === 'client') {
      validateMountCredentialBoundaries(resolvedTrustedManifest);
      validateMountEnvironmentCredentialBoundaries(
        resolvedTrustedManifest,
        {},
        { preserveDeferredValuePresence: true },
      );
      const pathReboundState = rebindPersistedPathGrants(
        topologyReboundState,
        resolvedTrustedManifest,
        {
          replaceWithTrustedManifest: client.backendId === 'docker',
        },
      );
      assertMountCredentialsRebound(pathReboundState);
      assertHostPathGrantsRebound(pathReboundState);
      return {
        state: persistedState,
        trustedManifest: resolvedTrustedManifest,
      };
    }
    const materializedTrustedManifest =
      await resolveAndValidateMountEnvironment(resolvedTrustedManifest);
    const credentialReboundState = rebindPersistedMountCredentials(
      topologyReboundState,
      materializedTrustedManifest,
    );
    const sessionState = rebindPersistedPathGrants(
      credentialReboundState,
      materializedTrustedManifest,
      {
        replaceWithTrustedManifest: client.backendId === 'docker',
      },
    );
    for (const key of Object.keys(sessionState.manifest.environment)) {
      delete sessionState.manifest.environment[key];
    }
    Object.defineProperties(
      sessionState.manifest.environment,
      Object.getOwnPropertyDescriptors(
        cloneManifest(materializedTrustedManifest).environment,
      ),
    );
    const trustedEnvironment =
      await materializedTrustedManifest.resolveEnvironment();
    sessionState.environment = {
      ...client.resolveTrustedEnvironmentForResume?.(
        trustedEnvironment,
        this.sandboxConfig?.options,
      ),
      ...trustedEnvironment,
    };
    assertMountCredentialsRebound(sessionState);
    validateMountCredentialBoundaries(sessionState.manifest);
    validateMountEnvironmentCredentialBoundaries(
      sessionState.manifest,
      sessionState.environment ?? {},
    );
    assertHostPathGrantsRebound(sessionState);
    return {
      state: sessionState,
      trustedManifest: materializedTrustedManifest,
    };
  }

  private async inspectLivePreservedOwnedSessionReuse(args: {
    client: SandboxClient;
    agentKey: string;
    serializedEntry: ReturnType<typeof getSerializedSessionEntryForAgent>;
    trustedManifest?: Manifest;
    trustedManifestAlreadyResolved?: boolean;
  }): Promise<LivePreservedOwnedSessionReuseDecision | undefined> {
    const liveEntry = livePreservedOwnedSession({
      runState: this.runState,
      client: args.client,
      agentKey: args.agentKey,
      serializedEntry: args.serializedEntry,
    });
    if (!liveEntry) {
      return undefined;
    }

    const trustedManifest = args.trustedManifestAlreadyResolved
      ? args.trustedManifest
      : resolveTrustedManifestForResume(
          args.client,
          args.trustedManifest,
          this.sandboxConfig?.options,
        );

    assertTrustedManifestForDockerRunState(args.client, trustedManifest);

    return await withExclusiveProvidedSessionManifestMutation(
      liveEntry.session.state,
      async () =>
        await withExclusiveSandboxStateInspection(
          liveEntry.session.state,
          async () => {
            if (liveEntry.reuseRejected) {
              await serializedSessionStateRequiresFreshCreationForOptions(
                args.client,
                liveEntry.session.state,
                {
                  archiveLimits: this.sandboxConfig?.archiveLimits,
                  clientOptions: this.sandboxConfig?.options,
                  ...(args.client.environmentPreparation === 'client'
                    ? { trustedManifest }
                    : {}),
                },
              );
              return {
                entry: liveEntry,
                reusable: false,
                ...(args.client
                  .preservedOwnedSessionReuseRejectionRequiresFreshCreation ===
                true
                  ? { mountAuthorityChanged: true }
                  : {}),
              };
            }

            if (isSandboxSessionStateUnsafe(liveEntry.session.state)) {
              rejectLivePreservedOwnedSessionHandle({
                state: this.runState,
                session: liveEntry.session,
              });
              return {
                entry: liveEntry,
                reusable: false,
                mountAuthorityChanged: true,
              };
            }
            if (
              !trustedManifest ||
              manifestHasNonResumableMountAuthority(trustedManifest) ||
              !liveMountCredentialAuthorityMatches(
                liveEntry.session.state.manifest,
                trustedManifest,
              )
            ) {
              rejectLivePreservedOwnedSessionHandle({
                state: this.runState,
                session: liveEntry.session,
              });
              return {
                entry: liveEntry,
                reusable: false,
                mountAuthorityChanged: true,
              };
            }

            const canReuse = args.client.canReusePreservedOwnedSession;
            const clientPreparesEnvironment =
              args.client.environmentPreparation === 'client';
            if (
              args.client.backendId === 'docker' &&
              !clientPreparesEnvironment &&
              Object.keys(liveEntry.session.state.manifest.environment).some(
                (key) => !(key in trustedManifest.environment),
              )
            ) {
              rejectLivePreservedOwnedSessionHandle({
                state: this.runState,
                session: liveEntry.session,
              });
              return { entry: liveEntry, reusable: false };
            }

            const hasDeferredEnvironmentValues =
              manifestHasDeferredEnvironmentValues(trustedManifest) ||
              manifestHasDeferredEnvironmentValues(
                liveEntry.session.state.manifest,
              );
            if (clientPreparesEnvironment) {
              validateMountCredentialBoundaries(trustedManifest);
              validateMountEnvironmentCredentialBoundaries(
                trustedManifest,
                {},
                {
                  preserveDeferredValuePresence: true,
                },
              );
              const hasOtherMappedAlias = [...this.sessionsByAgentKey].some(
                ([mappedAgentKey, mappedSession]) =>
                  mappedAgentKey !== args.agentKey &&
                  mappedSession === liveEntry.session,
              );
              if (
                hasOtherMappedAlias &&
                !clientPreparedManifestAuthoritiesMatch(
                  liveEntry.session.state.manifest,
                  liveEntry.session.state.manifest,
                  trustedManifest,
                )
              ) {
                const requiresFreshCreation =
                  args.client
                    .preservedOwnedSessionReuseRejectionRequiresFreshCreation ===
                  true;
                rejectLivePreservedOwnedSessionHandle({
                  state: this.runState,
                  session: liveEntry.session,
                });
                return {
                  entry: liveEntry,
                  reusable: false,
                  ...(requiresFreshCreation
                    ? { mountAuthorityChanged: true }
                    : {}),
                };
              }
              if (!canReuse) {
                const authorityMatches =
                  !hasDeferredEnvironmentValues &&
                  clientPreparedManifestAuthoritiesMatch(
                    liveEntry.session.state.manifest,
                    liveEntry.session.state.manifest,
                    trustedManifest,
                  );
                if (!authorityMatches) {
                  const requiresFreshCreation =
                    args.client
                      .preservedOwnedSessionReuseRejectionRequiresFreshCreation ===
                    true;
                  rejectLivePreservedOwnedSessionHandle({
                    state: this.runState,
                    session: liveEntry.session,
                  });
                  return {
                    entry: liveEntry,
                    reusable: false,
                    ...(requiresFreshCreation
                      ? { mountAuthorityChanged: true }
                      : {}),
                  };
                }
              } else {
                const reusable = await canReuse.call(
                  args.client,
                  liveEntry.session.state,
                  {
                    clientOptions: this.sandboxConfig?.options,
                    revalidateManifestEntries: true,
                    trustedManifest,
                  },
                );
                if (!reusable) {
                  const requiresFreshCreation =
                    args.client
                      .preservedOwnedSessionReuseRejectionRequiresFreshCreation ===
                    true;
                  rejectLivePreservedOwnedSessionHandle({
                    state: this.runState,
                    session: liveEntry.session,
                  });
                  return {
                    entry: liveEntry,
                    reusable: false,
                    ...(requiresFreshCreation
                      ? { mountAuthorityChanged: true }
                      : {}),
                  };
                }
              }
              args.client.rebindPreservedOwnedSessionState?.(
                liveEntry.session.state,
                {
                  clientOptions: this.sandboxConfig?.options,
                  revalidateManifestEntries: true,
                  trustedManifest,
                },
              );
              bindClientPreparedTrustedManifest(
                liveEntry.session,
                trustedManifest,
              );
              return { entry: liveEntry, reusable: true };
            }

            const candidateState = rebindPersistedPathGrants(
              liveEntry.session.state,
              trustedManifest,
              {
                replaceWithTrustedManifest: args.client.backendId === 'docker',
              },
            );
            replaceManifestMountCredentialExposurePolicy(
              candidateState.manifest,
              trustedManifest,
            );
            recordLiveMountCredentialAuthority(
              candidateState.manifest,
              liveEntry.session.state.manifest,
            );
            validateMountCredentialBoundaries(trustedManifest);
            if (args.client.backendId === 'docker') {
              candidateState.environment = {
                ...(liveEntry.session.state.environment ?? {}),
                ...(await trustedManifest.resolveEnvironment()),
              };
            }
            if (!canReuse) {
              const trustedEnvironment =
                await trustedManifest.resolveEnvironment();
              if (
                !liveMountEnvironmentAuthorityMatches(
                  liveEntry.session.state.manifest,
                  trustedManifest,
                  trustedEnvironment,
                )
              ) {
                rejectLivePreservedOwnedSessionHandle({
                  state: this.runState,
                  session: liveEntry.session,
                });
                return {
                  entry: liveEntry,
                  reusable: false,
                  mountAuthorityChanged: true,
                };
              }
              await refreshLiveEnvironmentReferences(
                candidateState,
                trustedManifest,
                trustedEnvironment,
              );
            } else {
              const reusable = await canReuse.call(
                args.client,
                candidateState,
                {
                  clientOptions: this.sandboxConfig?.options,
                  revalidateManifestEntries: true,
                  trustedManifest,
                },
              );
              if (!reusable) {
                const requiresFreshCreation =
                  args.client
                    .preservedOwnedSessionReuseRejectionRequiresFreshCreation ===
                  true;
                rejectLivePreservedOwnedSessionHandle({
                  state: this.runState,
                  session: liveEntry.session,
                });
                return {
                  entry: liveEntry,
                  reusable: false,
                  ...(requiresFreshCreation
                    ? { mountAuthorityChanged: true }
                    : {}),
                };
              }

              if (args.client.backendId !== 'docker') {
                await refreshLiveEnvironmentReferences(
                  candidateState,
                  trustedManifest,
                );
              }
            }

            args.client.rebindPreservedOwnedSessionState?.(
              liveEntry.session.state,
              {
                clientOptions: this.sandboxConfig?.options,
                revalidateManifestEntries: true,
                trustedManifest,
              },
            );

            // Rebind only after the backend has verified that its live authority still
            // matches the current trusted manifest.
            const reboundManifest =
              args.client.backendId === 'docker'
                ? manifestWithTrustedRuntimePolicies(
                    rebindPersistedPathGrants(
                      liveEntry.session.state,
                      trustedManifest,
                      {
                        replaceWithTrustedGrantSet: true,
                      },
                    ).manifest,
                    trustedManifest,
                  )
                : candidateState.manifest;
            recordLiveMountCredentialAuthority(
              reboundManifest,
              candidateState.manifest,
            );
            liveEntry.session.state.manifest = reboundManifest;
            liveEntry.session.state.environment = candidateState.environment;
            return { entry: liveEntry, reusable: true };
          },
        ),
    );
  }

  private async discardLiveSessionWithChangedMountAuthority(
    decision: LivePreservedOwnedSessionReuseDecision,
  ): Promise<void> {
    const session = decision.entry.session;
    const agentKeys = new Set([decision.entry.agentKey]);
    for (const entry of livePreservedOwnedSessionEntries(this.runState!)) {
      if (entry.session === session) {
        agentKeys.add(entry.agentKey);
      }
    }
    for (const agentKey of this.detachSessionAliases(session)) {
      agentKeys.add(agentKey);
    }

    this.markSerializedSessionsRequireFreshCreation(agentKeys);
    for (const agentKey of agentKeys) {
      this.sessionsByAgentKey.delete(agentKey);
      this.sessionAgentNamesByKey.delete(agentKey);
      this.ownedSessionAgentKeys.delete(agentKey);
    }
    await cleanupSandboxSession(decision.entry.session);
    forgetLivePreservedOwnedSessionHandle({
      state: this.runState,
      session,
    });
    this.invalidateSerializedSessions(agentKeys);
  }

  private detachSessionAliases(
    session: SandboxSessionLike<SandboxSessionState>,
  ): Set<string> {
    const detachedAgentKeys = new Set<string>();
    for (const [agentKey, mappedSession] of this.sessionsByAgentKey) {
      if (mappedSession !== session) {
        continue;
      }
      detachedAgentKeys.add(agentKey);
      this.sessionsByAgentKey.delete(agentKey);
      this.sessionAgentNamesByKey.delete(agentKey);
      this.ownedSessionAgentKeys.delete(agentKey);
    }
    for (const [agentId, mappedSession] of this.sessionsByAgent) {
      if (mappedSession !== session) {
        continue;
      }
      this.sessionsByAgent.delete(agentId);
      if (this.currentAgentId === agentId) {
        this.currentAgentId = undefined;
      }
    }
    for (const [agentId, preparedSession] of this.preparedSessions) {
      if (preparedSession !== session) {
        continue;
      }
      this.preparedSessions.delete(agentId);
      this.preparedAgents.delete(agentId);
      this.preparedManifestSignatures.delete(agentId);
    }
    if (this.activeMemory?.session === session) {
      this.activeMemory = undefined;
    }
    return detachedAgentKeys;
  }

  private invalidateSerializedSession(agentKey: string): void {
    this.invalidateSerializedSessions(new Set([agentKey]));
  }

  private markSerializedSessionsRequireFreshCreation(
    agentKeys: ReadonlySet<string>,
  ): void {
    const sandboxState = getSerializedSandboxState(this.runState);
    if (!sandboxState) {
      return;
    }
    for (const agentKey of agentKeys) {
      const entry = sandboxState.sessionsByAgent[agentKey];
      if (!entry) {
        continue;
      }
      entry.preservedOwnedSession = true;
      entry.reuseLiveSession = false;
      entry.requiresFreshCreation = true;
    }
  }

  private invalidateSerializedSessions(agentKeys: ReadonlySet<string>): void {
    const sandboxState = getSerializedSandboxState(this.runState);
    const agentKeysWithLiveHandles = new Set(
      this.runState
        ? livePreservedOwnedSessionEntries(this.runState).map(
            (entry) => entry.agentKey,
          )
        : [],
    );
    const removableAgentKeys = new Set(
      [...agentKeys].filter(
        (agentKey) => !agentKeysWithLiveHandles.has(agentKey),
      ),
    );
    if (
      sandboxState &&
      removableAgentKeys.size > 0 &&
      !removeClosedSerializedSessions(sandboxState, removableAgentKeys)
    ) {
      this.runState!._sandbox = undefined;
    }
  }

  private async prepareRejectedLiveSessionReplacement(
    client: SandboxClient,
    decision: LivePreservedOwnedSessionReuseDecision | undefined,
  ): Promise<LivePreservedOwnedSessionEntry | undefined> {
    if (!decision || decision.reusable) {
      return undefined;
    }
    rejectLivePreservedOwnedSessionHandle({
      state: this.runState,
      session: decision.entry.session,
    });
    if (client.backendId === 'docker') {
      return decision.entry;
    }
    this.detachSessionAliases(decision.entry.session);
    await cleanupSandboxSession(decision.entry.session);
    forgetLivePreservedOwnedSessionHandle({
      state: this.runState,
      session: decision.entry.session,
    });
    return undefined;
  }

  private async replaceRejectedLiveSession(
    rejectedEntry: LivePreservedOwnedSessionEntry | undefined,
    replacement: SandboxSessionLike<SandboxSessionState>,
  ): Promise<SandboxSessionLike<SandboxSessionState>> {
    if (!rejectedEntry) {
      return replacement;
    }

    rememberRejectedLivePreservedOwnedSessionHandle({
      state: this.runState,
      source: rejectedEntry,
      session: replacement,
    });
    this.detachSessionAliases(rejectedEntry.session);
    try {
      await cleanupSandboxSession(rejectedEntry.session);
    } catch (rejectedCleanupError) {
      try {
        await cleanupSandboxSession(replacement);
        forgetLivePreservedOwnedSessionHandle({
          state: this.runState,
          session: replacement,
        });
      } catch (replacementCleanupError) {
        throw lifecycleErrorForCloseErrors(
          'Failed to close the rejected live sandbox session and its replacement.',
          [rejectedCleanupError, replacementCleanupError],
        );
      }
      throw rejectedCleanupError;
    }
    forgetLivePreservedOwnedSessionHandle({
      state: this.runState,
      session: rejectedEntry.session,
    });
    const siblingRejectedSessions = new Set(
      this.runState
        ? livePreservedOwnedSessionEntries(this.runState)
            .filter(
              (entry) =>
                entry.reuseRejected &&
                entry.agentKey === rejectedEntry.agentKey &&
                entry.session !== replacement,
            )
            .map((entry) => entry.session)
        : [],
    );
    const siblingCleanupErrors: unknown[] = [];
    for (const siblingSession of siblingRejectedSessions) {
      this.detachSessionAliases(siblingSession);
      try {
        await cleanupSandboxSession(siblingSession);
        forgetLivePreservedOwnedSessionHandle({
          state: this.runState,
          session: siblingSession,
        });
      } catch (error) {
        siblingCleanupErrors.push(error);
      }
    }
    if (siblingCleanupErrors.length > 0) {
      try {
        await cleanupSandboxSession(replacement);
        forgetLivePreservedOwnedSessionHandle({
          state: this.runState,
          session: replacement,
        });
      } catch (replacementCleanupError) {
        siblingCleanupErrors.push(replacementCleanupError);
      }
      throw lifecycleErrorForCloseErrors(
        'Failed to close rejected live sandbox session handles and their replacement.',
        siblingCleanupErrors,
      );
    }
    forgetLivePreservedOwnedSessionHandle({
      state: this.runState,
      session: replacement,
    });
    return replacement;
  }

  private async serializeState(
    args: {
      includeOwnedSessions?: boolean;
    } = {},
  ): Promise<SerializedSandboxState | undefined> {
    const currentAgent = this.currentAgentId
      ? this.acquiredAgents.get(this.currentAgentId)
      : undefined;
    const sandboxState = getSerializedSandboxState(this.runState);
    const preferredCurrentAgentKey = currentAgent
      ? this.agentKey(currentAgent)
      : sandboxState?.currentAgentKey;
    const retainedRejectedAgentKeys = new Set(
      this.runState
        ? livePreservedOwnedSessionEntries(this.runState)
            .filter((entry) => entry.reuseRejected)
            .map((entry) => entry.agentKey)
        : [],
    );
    return await serializeSandboxRuntimeState({
      client: this.sandboxConfig?.client,
      sandboxState,
      sessionsByAgentKey: this.sessionsByAgentKey,
      sessionAgentNamesByKey: this.sessionAgentNamesByKey,
      ownedSessionAgentKeys: this.ownedSessionAgentKeys,
      trustedManifestForAgentKey: (agentKey) =>
        resolveTrustedManifestForResume(
          this.sandboxConfig!.client!,
          this.resolveTrustedManifestForAgentKey(
            agentKey,
            this.ownedSessionAgentKeys.has(agentKey)
              ? undefined
              : this.sessionsByAgentKey.get(agentKey),
          ),
          this.sandboxConfig?.options,
        ),
      clientOptions: this.sandboxConfig?.options,
      includeOwnedSessions: args.includeOwnedSessions,
      preferredCurrentAgentKey,
      retainedPreservedOwnedSessionAgentKeys: retainedRejectedAgentKeys,
    });
  }

  private requireClient(): SandboxClient {
    if (!this.sandboxConfig?.client) {
      throw new UserError(
        'Sandbox execution requires `RunConfig.sandbox.client` unless a live session is provided.',
      );
    }
    return this.sandboxConfig.client;
  }

  private resolveSnapshotSpec(client: SandboxClient): SnapshotSpec | undefined {
    if (this.sandboxConfig?.snapshot) {
      return this.sandboxConfig.snapshot;
    }
    if (!client.supportsDefaultOptions) {
      return undefined;
    }
    return { type: 'local' };
  }

  private agentKey(agent: SandboxAgent<TContext, AgentOutputType>): string {
    const agentId = getObjectId(agent);
    const existing = this.agentKeys.get(agentId);
    if (existing) {
      this.agentsByKey.set(existing, agent);
      return existing;
    }

    const agentKey = this.allocateRuntimeAgentKey(agent.name);
    this.agentKeys.set(agentId, agentKey);
    this.agentsByKey.set(agentKey, agent);
    return agentKey;
  }

  private allocateRuntimeAgentKey(agentName: string): string {
    const usedKeys = new Set(this.agentKeys.values());
    if (!usedKeys.has(agentName)) {
      return agentName;
    }

    let suffix = 2;
    while (usedKeys.has(`${agentName}_${suffix}`)) {
      suffix += 1;
    }
    return `${agentName}_${suffix}`;
  }

  private preservedOwnerKeys(client: SandboxClient): string[] {
    const entries = getPreviousSerializedSessionsByAgent(
      getSerializedSandboxState(this.runState),
      client,
    );
    return Object.keys(entries).filter(
      (key) =>
        entries[key].preservedOwnedSession && !this.sessionsByAgentKey.has(key),
    );
  }

  /** @internal Avoid resolving another invocation's environment during parent preflight. */
  requiresInvocationEnvironment(
    current: SandboxAgent<TContext, AgentOutputType>,
  ): boolean {
    const config = this.sandboxConfig;
    if (
      config?.client &&
      !config.session &&
      (config.sessionState !== undefined ||
        config.archiveLimits !== undefined ||
        config.client.environmentPreparation === 'client' ||
        config.client.validateSessionStateForResume ||
        config.client.rebindPreservedOwnedSessionState ||
        config.client.resolveTrustedManifestForResume ||
        config.client.resolveTrustedEnvironmentForResume)
    )
      return true;
    // Preflight may inspect an already running, unchanged session.
    // Starting a session, setting limits or writing even a static
    // manifest must wait until this invocation has built its input.
    if (
      config?.session &&
      (config.manifest ||
        current.defaultManifest ||
        config.session.start ||
        config.archiveLimits !== undefined)
    )
      return true;
    const dependsOnInput = (agent: SandboxAgent<TContext, AgentOutputType>) => {
      // Match resolveConfiguredManifest. Even a provided session with
      // no new files may resolve its environment to validate a mount.
      const manifest =
        config?.manifest ??
        agent.defaultManifest ??
        config?.session?.state.manifest;
      // Agent and Runner hooks can configure the environment even when
      // there is no input builder. Do not invoke processors to predict it.
      return (
        Boolean(manifest && manifestHasDeferredEnvironmentValues(manifest)) ||
        agent.capabilities.some(
          (capability) =>
            capability.processManifest !== Capability.prototype.processManifest,
        )
      );
    };
    if (dependsOnInput(current)) return true;
    const explicit = config?.sessionState;
    if (explicit !== undefined) {
      return Boolean(
        explicit.manifest &&
        manifestHasDeferredEnvironmentValues(explicit.manifest),
      );
    }
    if (!config?.client) return false;
    // Restoring a child may reconnect its earlier handoff owners, too.
    return this.preservedOwnerKeys(config.client).some((key) => {
      const owner = this.agentsByKey.get(key);
      return owner && isSandboxAgent(owner) && dependsOnInput(owner);
    });
  }

  private resolveConfiguredManifest(
    agent: SandboxAgent<TContext, AgentOutputType>,
    options: {
      providedSession?: SandboxSessionLike<SandboxSessionState>;
    } = {},
  ): { manifest: Manifest; passToCreate: boolean } {
    const baseManifest =
      this.sandboxConfig?.manifest ??
      agent.defaultManifest ??
      options.providedSession?.state.manifest;
    const initialManifest = baseManifest
      ? cloneManifest(baseManifest)
      : new Manifest();
    const manifestWithIdentity = options.providedSession
      ? initialManifest
      : manifestWithRunAsUser(initialManifest, agent.runAs);
    const configuredManifest = cloneSandboxCapabilities(
      agent.capabilities,
    ).reduce(
      (manifest, capability) => capability.processManifest(manifest),
      manifestWithIdentity,
    );
    // Reject unsupported storage before choosing a replacement or resolving its environment.
    if (this.sandboxConfig?.client?.backendId === 'docker') {
      assertNoDockerInContainerMounts(configuredManifest);
    }
    // Passing a truly default manifest to providers can override their natural root
    // defaults, so create() receives a manifest only when configuration changed it.
    return {
      manifest: configuredManifest,
      passToCreate:
        baseManifest !== undefined || !isDefaultManifest(configuredManifest),
    };
  }

  private resolveTrustedManifestForAgentKey(
    agentKey: string,
    providedSession?: SandboxSessionLike<SandboxSessionState>,
  ): Manifest | undefined {
    const agent = this.agentsByKey.get(agentKey);
    if (!agent || !isSandboxAgent(agent)) {
      return undefined;
    }
    return this.resolveConfiguredManifest(agent, { providedSession }).manifest;
  }

  private async closeOwnedSessions(
    agentKeys?: Iterable<string>,
    options: {
      removeClosedSessionsFromSandboxState?: boolean;
      tracingParent?: Span<any> | Trace;
    } = {},
  ): Promise<{
    closedAgentKeys: ReadonlySet<string>;
    closeErrors: unknown[];
  }> {
    const keysToClose = [...(agentKeys ?? this.ownedSessionAgentKeys)].filter(
      (agentKey) => this.ownedSessionAgentKeys.has(agentKey),
    );
    const sessionsToClose = new Map<
      SandboxSessionLike<SandboxSessionState>,
      {
        agentKeys: string[];
        agentName: string | undefined;
      }
    >();
    for (const agentKey of keysToClose) {
      const session = this.sessionsByAgentKey.get(agentKey);
      if (!session || !hasSessionCleanup(session)) {
        continue;
      }
      const existing = sessionsToClose.get(session);
      if (existing) {
        existing.agentKeys.push(agentKey);
      } else {
        sessionsToClose.set(session, {
          agentKeys: [agentKey],
          agentName: this.sessionAgentNamesByKey.get(agentKey),
        });
      }
    }
    if (sessionsToClose.size === 0) {
      return { closedAgentKeys: new Set(), closeErrors: [] };
    }

    const closedAgentKeys = new Set<string>();
    const closeErrors: unknown[] = [];
    await withSandboxSpan(
      'sandbox.cleanup_sessions',
      {
        session_count: sessionsToClose.size,
      },
      async (cleanupSessionsSpan) => {
        const sessions = [...sessionsToClose];
        const results = await Promise.allSettled(
          sessions.map(async ([session, { agentName }]) => {
            await withSandboxSpan(
              'sandbox.shutdown',
              {
                agent_name: agentName,
              },
              async () => {
                rejectLivePreservedOwnedSessionHandle({
                  state: this.runState,
                  session,
                });
                await cleanupSandboxSession(session);
                forgetLivePreservedOwnedSessionHandle({
                  state: this.runState,
                  session,
                });
              },
              cleanupSessionsSpan,
            );
          }),
        );
        for (const [index, result] of results.entries()) {
          const [session, { agentKeys }] = sessions[index]!;
          if (result.status === 'rejected') {
            closeErrors.push(result.reason);
            continue;
          }
          const closedKeys = new Set(agentKeys);
          if (options.removeClosedSessionsFromSandboxState) {
            this.invalidateSerializedSessions(closedKeys);
          }
          for (const agentKey of closedKeys) {
            this.sessionsByAgentKey.delete(agentKey);
            this.sessionAgentNamesByKey.delete(agentKey);
            this.ownedSessionAgentKeys.delete(agentKey);
            closedAgentKeys.add(agentKey);
          }
          for (const [agentId, mappedSession] of this.sessionsByAgent) {
            if (mappedSession === session) {
              this.sessionsByAgent.delete(agentId);
              if (this.currentAgentId === agentId) {
                this.currentAgentId = undefined;
              }
            }
          }
          for (const [agentId, preparedSession] of this.preparedSessions) {
            if (preparedSession === session) {
              this.preparedSessions.delete(agentId);
              this.preparedAgents.delete(agentId);
              this.preparedManifestSignatures.delete(agentId);
            }
          }
          if (this.activeMemory?.session === session) {
            this.activeMemory = undefined;
          }
        }
      },
      options.tracingParent,
    );
    return { closedAgentKeys, closeErrors };
  }

  private releaseAgents(): void {
    releaseSandboxAgents(this.acquiredAgents.values());
    this.acquiredAgents.clear();
  }
}

function getManifestSignature(manifest: Manifest): string {
  return stableJsonStringify({
    version: manifest.version,
    root: manifest.root,
    entries: manifest.entries,
    environment: serializeManifestEnvironment(manifest),
    users: manifest.users,
    groups: manifest.groups,
    extraPathGrants: manifest.extraPathGrants,
    remoteMountCommandAllowlist: manifest.remoteMountCommandAllowlist,
    mountCredentialExposure: manifest.mountTargets().map(({ mountPath }) => ({
      mountPath,
      mountScoped: manifestAcknowledgesInContainerMountCredentialExposure(
        manifest,
        mountPath,
        'mount_scoped',
      ),
      broad: manifestAcknowledgesInContainerMountCredentialExposure(
        manifest,
        mountPath,
        'broad',
      ),
    })),
  });
}

function isDefaultManifest(manifest: Manifest): boolean {
  const defaultManifest = new Manifest();
  return (
    manifest.version === defaultManifest.version &&
    manifest.root === defaultManifest.root &&
    Object.keys(manifest.entries).length === 0 &&
    Object.keys(manifest.environment).length === 0 &&
    manifest.users.length === 0 &&
    manifest.groups.length === 0 &&
    manifest.extraPathGrants.length === 0 &&
    isDefaultRemoteMountCommandAllowlist(manifest.remoteMountCommandAllowlist)
  );
}

function manifestWithTrustedRuntimePolicies(
  manifest: Manifest,
  trustedManifest: Manifest,
): Manifest {
  const merged = new Manifest({
    version: manifest.version,
    root: manifest.root,
    entries: structuredClone(manifest.entries),
    environment: Object.fromEntries(
      Object.entries(trustedManifest.environment).map(([key, value]) => [
        key,
        value.init(),
      ]),
    ),
    users: structuredClone(manifest.users),
    groups: structuredClone(manifest.groups),
    extraPathGrants: structuredClone(manifest.extraPathGrants),
    remoteMountCommandAllowlist: [
      ...trustedManifest.remoteMountCommandAllowlist,
    ],
  });
  replaceManifestMountCredentialExposurePolicy(merged, trustedManifest);
  return merged;
}

/** @internal Inspect both raw and normalized manifests without resolving credentials. */
function manifestHasDeferredEnvironmentValues(
  manifest: ManifestInput,
): boolean {
  return Object.values(manifest.environment ?? {}).some((value) => {
    if (isEnvValueReference(value) || isSerializedEnvValueReference(value))
      return true;
    if (value instanceof Environment) return value.resolver !== undefined;
    return (
      typeof value === 'function' ||
      (typeof value === 'object' && typeof value.resolve === 'function')
    );
  });
}

async function resumeSandboxSession(
  client: SandboxClient,
  state: SandboxSessionState,
  options: SandboxClientResumeOptions,
): Promise<SandboxSessionLike<SandboxSessionState>> {
  if (client.environmentPreparation !== 'client') {
    return await client.resume!(state, options);
  }
  const session = await withExclusiveProvidedSessionManifestMutation(
    state,
    () =>
      withExclusiveSandboxStateInspection(state, async () => {
        const previousManifest = state.manifest;
        const rebound = rebindPersistedPathGrants(
          rebindPersistedMountCredentials(state, options.trustedManifest),
          options.trustedManifest,
          { replaceWithTrustedManifest: client.backendId === 'docker' },
        );
        assertMountCredentialsRebound(rebound);
        assertHostPathGrantsRebound(rebound);
        // Preserve branded provider state while restoring SDK-owned authority before
        // the provider can use it. A failed resume must leave the input retryable.
        state.manifest = rebound.manifest;
        try {
          const resumed = await client.resume!(state, options);
          if (resumed.state === state) {
            bindClientPreparedTrustedManifest(
              resumed,
              options.trustedManifest!,
            );
          }
          return resumed;
        } catch (error) {
          state.manifest = previousManifest;
          throw error;
        }
      }),
  );
  if (session.state !== state) {
    // Do not hold the input lock while acquiring a distinct returned-state lock.
    await withExclusiveProvidedSessionManifestMutation(session.state, () =>
      withExclusiveSandboxStateInspection(session.state, async () => {
        bindClientPreparedTrustedManifest(session, options.trustedManifest!);
      }),
    );
  }
  return session;
}

function bindClientPreparedTrustedManifest(
  session: SandboxSessionLike<SandboxSessionState>,
  trustedManifest: Manifest,
): void {
  const runnerManifest = mergeClientPreparedManifestAuthority(
    session.state.manifest,
    trustedManifest,
  );
  recordLiveMountCredentialAuthority(runnerManifest, trustedManifest);
  session.state.manifest = runnerManifest;
}

async function refreshLiveEnvironmentReferences(
  state: SandboxSessionState,
  trustedManifest: Manifest | undefined,
  resolvedTrustedEnvironment?: Record<string, string>,
): Promise<void> {
  if (!trustedManifest) {
    return;
  }
  const referenceKeys = new Set([
    ...Object.entries(state.manifest.environment)
      .filter(([, value]) => isEnvValueReference(value))
      .map(([key]) => key),
    ...Object.entries(trustedManifest.environment)
      .filter(([, value]) => isEnvValueReference(value))
      .map(([key]) => key),
  ]);
  if (referenceKeys.size === 0) {
    return;
  }
  const resolvedEnvironment = Object.fromEntries(
    (
      await Promise.all(
        [...referenceKeys].map(async (key) => {
          const value = trustedManifest.environment[key];
          return value
            ? ([
                key,
                resolvedTrustedEnvironment?.[key] ?? (await value.resolve()),
              ] as const)
            : undefined;
        }),
      )
    ).filter((entry) => entry !== undefined),
  );
  const environment = { ...(state.environment ?? {}) };
  const manifestEnvironment = Object.fromEntries(
    Object.entries(state.manifest.environment)
      .filter(([key]) => !referenceKeys.has(key))
      .map(([key, value]) => [key, value.init()]),
  );
  for (const key of referenceKeys) {
    delete environment[key];
    const value = trustedManifest.environment[key];
    if (value) {
      manifestEnvironment[key] = value.init();
    }
  }
  const manifest = new Manifest({
    version: state.manifest.version,
    root: state.manifest.root,
    entries: structuredClone(state.manifest.entries),
    environment: manifestEnvironment,
    users: structuredClone(state.manifest.users),
    groups: structuredClone(state.manifest.groups),
    extraPathGrants: structuredClone(state.manifest.extraPathGrants),
    remoteMountCommandAllowlist: [
      ...state.manifest.remoteMountCommandAllowlist,
    ],
  });
  replaceManifestMountCredentialExposurePolicy(manifest, state.manifest);
  recordLiveMountCredentialAuthority(manifest, state.manifest);
  state.environment = {
    ...environment,
    ...resolvedEnvironment,
  };
  state.manifest = manifest;
}

function removeClosedPreservedOwnedSessions(
  sandboxState: SerializedSandboxState,
  agentKeys: ReadonlySet<string>,
): boolean {
  return removeClosedSerializedSessions(sandboxState, agentKeys, {
    requirePreservedSession: true,
  });
}

async function serializedSessionStateRequiresFreshCreationForOptions(
  client: SandboxClient,
  state: SandboxSessionState,
  options: SandboxClientResumeOptions = {},
): Promise<boolean> {
  return (
    (await client.serializedSessionStateRequiresFreshCreationForOptions?.(
      state,
      options,
    )) ?? false
  );
}

function serializedOwnedSessionReplacementError(
  client: SandboxClient,
): UserError {
  return new UserError(
    `Sandbox client "${client.backendId}" cannot safely replace an owned sandbox from untrusted serialized state because remote ownership cannot be verified. Reconnect through a caller-managed sandbox selection, or explicitly clean up the old sandbox before starting a new run.`,
  );
}

function lifecycleErrorForCloseErrors(
  message: string,
  errors: unknown[],
): unknown {
  if (errors.length === 1) return errors[0];
  const conflict = errors.find(isAmbiguousApprovalError);
  if (conflict) {
    // All closes settled. A delegate must not turn this into generic
    // failure output and let the model continue after a disputed lookup.
    logger.warn(message);
    return conflict;
  }
  return new SandboxLifecycleError(message, { errors });
}

function removeClosedSerializedSessions(
  sandboxState: SerializedSandboxState,
  agentKeys: ReadonlySet<string>,
  options: {
    requirePreservedSession?: boolean;
  } = {},
): boolean {
  for (const agentKey of agentKeys) {
    delete sandboxState.sessionsByAgent[agentKey];
  }

  const remainingEntries = Object.values(sandboxState.sessionsByAgent);
  if (
    options.requirePreservedSession &&
    !remainingEntries.some((entry) => entry.preservedOwnedSession)
  ) {
    return false;
  }

  const currentEntry =
    sandboxState.sessionsByAgent[sandboxState.currentAgentKey];
  if (currentEntry) {
    sandboxState.currentAgentName = currentEntry.currentAgentName;
    sandboxState.sessionState = currentEntry.sessionState;
    return true;
  }

  const nextEntry = options.requirePreservedSession
    ? remainingEntries.find((entry) => entry.preservedOwnedSession)
    : remainingEntries[0];
  if (!nextEntry) {
    return false;
  }
  sandboxState.currentAgentKey = nextEntry.currentAgentKey;
  sandboxState.currentAgentName = nextEntry.currentAgentName;
  sandboxState.sessionState = nextEntry.sessionState;
  return true;
}
