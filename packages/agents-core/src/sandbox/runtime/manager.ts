import { ChildCheckpointError } from '../../runner/providerRecords';
import { cooperativeSignal } from '../../runner/cooperativeCancellation';
import { refreshPreparedAgentTools } from '../../agentToolConfiguration';
import type { Agent, AgentOutputType } from '../../agent';
import logger, { logModelAndToolActionWarning } from '../../logger';
import { UserError } from '../../errors';
import type { RunState } from '../../runState';
import type { AgentInputItem } from '../../types';
import type { Span, Trace } from '../../tracing';
import type { SandboxAgent } from '../agent';
import type { Memory } from '../capabilities/memory';
import {
  isMemoryCapability,
  liveMemoryHydrations,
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
  isEnvValueReference,
  manifestAcknowledgesInContainerMountCredentialExposure,
  Manifest,
  replaceManifestMountCredentialExposurePolicy,
} from '../manifest';
import {
  captureLiveMountCredentialAuthorityIfAbsent,
  copyValidatedMountEffectivePaths,
  assertNoDockerInContainerMounts,
  assertSandboxSessionStateUsable,
  assertSandboxStateGenerationUnchanged,
  captureSandboxStateGeneration,
  isSandboxSessionStateUnsafe,
  liveMountCredentialAuthorityMatches,
  liveMountEnvironmentAuthorityMatches,
  manifestHasInContainerMounts,
  manifestHasNonResumableMountAuthority,
  recordLiveMountCredentialAuthority,
  resolveAndValidateMountEnvironment,
  prepareLiveSandboxSessionRebind,
  validateMountCredentialBoundaries,
  validateMountEnvironmentCredentialBoundaries,
  withExclusiveSandboxStateInspection,
} from '../mountSecurity';
import { type SandboxSessionLike, type SandboxSessionState } from '../session';
import { isDefaultRemoteMountCommandAllowlist } from '../shared/remoteMountCommandAllowlist';
import { serializeManifestEnvironment } from '../shared/environment';
import { stableJsonStringify } from '../shared/stableJson';
import { SandboxMemoryStorage } from '../memory/storage';
import type { RemoteSnapshotStore, SnapshotSpec } from '../snapshot';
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
import {
  type ParentSnapshots,
  SnapshotIdConflictError,
  liveSnapshotSpec,
  resumeSnapshotSpec,
  snapshotSpecForSave,
  type SnapshotClient,
  type SnapshotPublication,
} from '../internal/snapshotPersistence';
import {
  canRetainCheckpointAfterClose,
  detachedSessionCheckpoint,
  serializeSandboxRuntimeState,
} from './sessionSerialization';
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
  failedSandboxSaves,
  provisionalLiveCheckpoints,
  readSandboxCheckpoint,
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
  executionAgent: Agent<TContext, AgentOutputType>;
  turnInput: AgentInputItem[];
};

type OwnedSessionCloseTarget = 'all' | ReadonlySet<string>;

type SandboxCleanupOptions = {
  preserveOwnedSessions: boolean;
  snapshotPublication?: SnapshotPublication;
};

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

// A live handle can survive several interruptions before its first use.
// A saved entry cannot tell us whether this particular handle has started.
const pendingAdoptedStarts = new WeakSet<SandboxSessionLike>();

export class SandboxRuntimeManager<TContext> {
  private readonly sandboxConfig?: SandboxRunConfig;
  private reservedSnapshots?: ParentSnapshots;
  private readonly workspaceScope: SandboxWorkspaceScope;
  private readonly traceIncludeSensitiveData: boolean;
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
  private failedResumeStart?: SandboxSessionLike;
  private readonly sessionStartPromises = new WeakMap<
    SandboxSessionLike<SandboxSessionState>,
    Promise<void>
  >();
  private liveMemory?: {
    agent: SandboxAgent<TContext, AgentOutputType>;
    save: (signal?: AbortSignal) => Promise<void>;
    hydrated: (path: string, bytes: Uint8Array) => void;
  };
  private activeMemory?: {
    flush?: () => Promise<void>;
    session: SandboxSessionLike<SandboxSessionState>;
    memory: Memory;
    runAs?: string;
  };
  private currentAgentId?: number;

  constructor(args: {
    startingAgent: Agent<TContext, AgentOutputType>;
    sandboxConfig?: SandboxRunConfig;
    parentSnapshots?: ParentSnapshots;
    traceIncludeSensitiveData?: boolean;
    runState?: RunState<TContext, Agent<TContext, AgentOutputType>>;
  }) {
    this.sandboxConfig = args.sandboxConfig;
    this.reservedSnapshots = args.parentSnapshots;
    this.traceIncludeSensitiveData = args.traceIncludeSensitiveData ?? true;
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
      this.agentKeys = allocateAgentKeys(args.startingAgent);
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
    signal?: AbortSignal;
    currentAgent: Agent<TContext, AgentOutputType>;
    turnInput: AgentInputItem[];
    runConfigModel?: SandboxRuntimeModel;
    tracingParent?: Span<any> | Trace;
  }): Promise<SandboxPreparedAgent<TContext>> {
    const { currentAgent, turnInput, runConfigModel, tracingParent } = args;
    if (this.liveMemory && this.liveMemory.agent !== currentAgent) {
      await this.saveLiveMemory(args.signal);
    }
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
        const executionAgent = this.getPreparedAgent(
          currentAgent,
          session,
          runConfigModel,
          tracingParent,
        );
        const memory = executionAgent.capabilities.find(isMemoryCapability);
        if (memory) {
          if (memory.store && memory.read?.liveUpdate && !this.liveMemory) {
            const storage = new SandboxMemoryStorage({
              session,
              store: memory.store,
              runAs: sandboxRunAsName(currentAgent.runAs),
              tracingParent,
            });
            try {
              const edits = await storage.trackEdits(memory, 'live');
              if (edits) this.liveMemory = { agent: currentAgent, ...edits };
            } catch (error) {
              logModelAndToolActionWarning(
                logger,
                'Failed to track live sandbox memory:',
                error,
              );
            }
          }
          if (this.liveMemory)
            liveMemoryHydrations.set(memory, this.liveMemory.hydrated);
          this.activeMemory = {
            session,
            memory,
            runAs: sandboxRunAsName(currentAgent.runAs),
          };
        } else {
          this.activeMemory = undefined;
        }

        return {
          executionAgent,
          turnInput: executionAgent.capabilities.reduce(
            (input, capability) => capability.processContext(input),
            turnInput,
          ),
        };
      },
      tracingParent,
      this.traceIncludeSensitiveData,
    );
  }

  /** @internal */
  snapshotsForAgentTool(): ParentSnapshots | undefined {
    const inherited = this.reservedSnapshots;
    const config = this.sandboxConfig;
    const client: SnapshotClient | undefined = config?.client;
    const sessions = new Set(this.sessionsByAgentKey.values());
    if (config?.session) sessions.add(config.session);

    // A configured tool can resume before the parent's next model turn.
    // Protect unopened checkpoints using the provider's restore policy.
    const retained = new Set<string>();
    if (client && !config?.session) {
      const previous = getPreviousSerializedSessionsByAgent(
        getSerializedSandboxState(this.runState),
        client,
      );
      for (const [key, { sessionState }] of Object.entries(previous)) {
        if (
          !this.sessionsByAgentKey.has(key) &&
          sessionState.snapshot?.type === 'remote'
        )
          retained.add(sessionState.snapshot.id);
      }
    }
    if (!sessions.size && !retained.size) return inherited;

    // A timed-out tool can still be deserializing when the parent saves
    // under a new ID. Keep the original sources separate from live writes.
    const sources: { store: RemoteSnapshotStore; id: string }[] = [];
    const sessionSpec = (session: SandboxSessionLike) =>
      client
        ? client[snapshotSpecForSave]?.(session.state)
        : liveSnapshotSpec(session.state);
    for (const session of sessions) {
      const saved = session.state.snapshot;
      if (saved?.type !== 'remote') continue;
      const spec = sessionSpec(session);
      if (spec?.type === 'remote')
        sources.push({ store: spec.store, id: saved.id });
    }
    const retainedSpec = retained.size
      ? resumeSnapshotSpec(client, config)
      : undefined;
    if (retainedSpec?.type === 'remote') {
      for (const id of retained)
        sources.push({ store: retainedSpec.store, id });
    }

    return (store, id, state, previousId) => {
      if (state === 'resume') {
        if (
          !sources.some((source) => source.store === store && source.id === id)
        )
          return inherited?.(store, id, state) ?? false;
        // An unnamed recovery save must not retire the conflicting archive.
        const reserved = this.reservedSnapshots;
        this.reservedSnapshots = (target, key, ...args) =>
          (target === store && key === id) ||
          (reserved?.(target, key, ...args) ?? false);
        return true;
      }
      for (const session of sessions) {
        if (session.state === state) continue;
        const spec = sessionSpec(session);
        const saved = session.state.snapshot;
        if (
          spec?.type === 'remote' &&
          spec.store === store &&
          (spec.id === id || (saved?.type === 'remote' && saved.id === id))
        )
          return true;
      }
      if (
        retainedSpec?.type === 'remote' &&
        retainedSpec.store === store &&
        (retained.has(id) || retainedSpec.id === id)
      )
        return true;
      // Only claim an inherited destination if this parent permits the write.
      return inherited?.(store, id, state, previousId) ?? false;
    };
  }

  private checkSnapshotForResume(
    client: SnapshotClient,
    state: SandboxSessionState,
  ) {
    if (!this.reservedSnapshots || state.snapshot?.type !== 'remote') return;
    const spec = resumeSnapshotSpec(client, this.sandboxConfig);
    if (
      spec?.type === 'remote' &&
      this.reservedSnapshots(spec.store, state.snapshot.id, 'resume')
    ) {
      throw new ChildCheckpointError('sandbox');
    }
  }

  /** @internal */
  hasSnapshotToProtect(): boolean {
    const client: SnapshotClient | undefined = this.sandboxConfig?.client;
    for (const key of this.ownedSessionAgentKeys) {
      const session = this.sessionsByAgentKey.get(key);
      if (!session || !client?.[snapshotSpecForSave]) continue;
      // A resumed archive needs protection even when the next save has no fixed ID.
      if (session.state.snapshot) return true;
      const spec = client[snapshotSpecForSave](session.state);
      if (spec?.type === 'remote' && spec.id !== undefined) return true;
    }
    return false;
  }

  async cleanup(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    options: Partial<SandboxCleanupOptions> & {
      runFailed?: boolean;
      tracingParent?: Span<any> | Trace;
    } = {},
  ): Promise<void> {
    const preserveOwnedSessions = options.preserveOwnedSessions ?? false;
    // Cleanup can release the last rejected handle even when it reports an
    // error. Remember the pending retry before changing that registry.
    const failedRetry =
      options.runFailed && hasRejectedLivePreservedOwnedSessions(state);
    const publication = options.snapshotPublication;
    let preserveCleanupHandles = false;
    let cleanupFailed = false;
    const release = () => {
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
      this.failedResumeStart = undefined;
      this.activeMemory = undefined;
      this.currentAgentId = undefined;
    };
    const runCleanup = async (cleanupSpan?: Span<any> | Trace) => {
      try {
        const cleanupPlan = await this.planCleanup(
          state,
          {
            preserveOwnedSessions,
            snapshotPublication: publication,
          },
          cleanupSpan,
        );
        await this.executeCleanupPlan(state, cleanupPlan, {
          reportCloseAfterFailedSave: !!publication && !!options.runFailed,
          onCloseError: () => {
            preserveCleanupHandles = true;
          },
          tracingParent: cleanupSpan,
        });
      } catch (error) {
        cleanupFailed = true;
        if (
          options.runFailed &&
          !(publication && preserveCleanupHandles) &&
          (failedSandboxSaves.has(state) ||
            error instanceof SnapshotIdConflictError)
        ) {
          logger.warn('Sandbox save failed after an earlier run error.');
          return;
        }
        if (!this.failedResumeStart && !failedRetry) throw error;
        this.warnAfterSandboxFailure(error);
      } finally {
        if (!publication) release();
      }
    };

    try {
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
        this.traceIncludeSensitiveData,
      );
    } finally {
      if (publication) {
        // The terminal sandbox event can yield to cooperative cancellation.
        // Keep ownership through that notification before publishing an approval.
        try {
          const saved = state._sandbox && !failedSandboxSaves.has(state);
          if (
            saved &&
            publication.afterCleanup &&
            publication.disposition(cleanupFailed) !== 'skip'
          ) {
            await publication.afterCleanup();
          }
          const action = publication.disposition(cleanupFailed);
          if (saved && !cleanupFailed && action === 'rotate') {
            // A failed deletion cannot undo a committed Session write.
            for (const retire of publication.retireSuperseded ?? []) {
              try {
                await retire();
              } catch {
                logger.warn('Failed to remove a superseded sandbox snapshot.');
              }
            }
          }
          if (!saved || action === 'skip') {
            await publication.discardFork?.().catch(() => undefined);
            let closeErrors: unknown[] = [];
            if (saved && preserveOwnedSessions) {
              closeErrors = await this.retryUnreleasedSessions(state);
              forgetLivePreservedOwnedSessions(state);
            }
            state._sandbox = undefined;
            if (!cleanupFailed && closeErrors.length) {
              await Promise.reject(
                lifecycleErrorForCloseErrors(
                  'Failed to release a discarded sandbox pause.',
                  closeErrors,
                ),
              );
            }
          }
        } finally {
          release();
        }
      }
    }
  }

  private async planCleanup(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    options: SandboxCleanupOptions,
    tracingParent?: Span<any> | Trace,
  ): Promise<SandboxCleanupPlan> {
    if (this.sessionsByAgentKey.size > 0 || this.failedResumeStart) {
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
    options: SandboxCleanupOptions,
  ): Promise<SandboxCleanupPlan> {
    const cleanupPlan: SandboxCleanupPlan = options.preserveOwnedSessions
      ? {}
      : {
          ownedSessionCloseTarget: 'all',
          afterOwnedSessionClose: {
            forgetLivePreservedSessions: true,
          },
        };

    // Snapshot ownership before rejected handles are detached. A pause may
    // preserve active sessions, but cannot reclaim an inactive checkpoint.
    const preservedOwnedKeys = options.preserveOwnedSessions
      ? new Set(this.ownedSessionAgentKeys)
      : undefined;
    const {
      closedAgentKeys,
      closeErrors: rejectedCloseErrors,
      retryKeys,
    } = await this.closeLivePreservedOwnedSessions(state, options);
    // A rejected handle can finish closing in a later run.
    this.removeClosedFreshCreationSessions(state, closedAgentKeys);
    if (rejectedCloseErrors.length > 0) {
      cleanupPlan.deferredError = lifecycleErrorForCloseErrors(
        'Failed to close one or more rejected live sandbox sessions.',
        rejectedCloseErrors,
      );
    }

    try {
      await this.runPreStopHooksBeforeRelease();
      const serializedState = await this.serializeState({
        snapshotPublication: options.snapshotPublication,
        preservedOwnedKeys,
        retryKeys,
        releasedKeys:
          state._currentStep?.type === 'next_step_run_again'
            ? new Set([...closedAgentKeys, ...this.sessionsByAgentKey.keys()])
            : undefined,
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
        // Legacy entries that cannot be carried forward still have an owned handle.
        for (const key of this.ownedSessionAgentKeys) {
          if (!serializedState.sessionsByAgent[key]) {
            serializedOnlySessionAgentKeys.add(key);
          }
        }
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
        ? new SandboxLifecycleError(
            'Failed to clean up rejected live sessions and serialize active sandbox sessions.',
            { errors: [cleanupPlan.deferredError, error] },
          )
        : error;
      if (this.ownedSessionAgentKeys.size > 0) {
        // A stopped turn can resume even without an explicit pause. Only
        // count active workspaces, not unopened handoff siblings.
        if (
          (options.preserveOwnedSessions ||
            state._currentStep?.type === 'next_step_run_again') &&
          [...this.sessionsByAgent.keys()].some((id) => {
            const key = this.agentKeys.get(id);
            return key !== undefined && this.ownedSessionAgentKeys.has(key);
          })
        ) {
          failedSandboxSaves.add(state);
        }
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
    // A continuation can fail before the runner even acquires a sandbox agent.
    const keepCheckpoints =
      options.preserveOwnedSessions ||
      state._currentStep?.type === 'next_step_run_again';

    if (
      (hasPreservedOwnedSessions(sandboxState) ||
        hasRejectedLivePreservedOwnedSessions(state)) &&
      !options.preserveOwnedSessions
    ) {
      const { closedAgentKeys, closeErrors, retryKeys } =
        await this.closeLivePreservedOwnedSessions(state);
      if (sandboxState) {
        for (const key of retryKeys) {
          const entry = sandboxState.sessionsByAgent[key];
          if (entry && !entry.requiresFreshCreation) {
            sandboxState.sessionsByAgent[key] =
              detachedSessionCheckpoint(entry);
          }
        }
      }
      if (closedAgentKeys.size > 0 && sandboxState) {
        if (keepCheckpoints) {
          for (const key of closedAgentKeys) {
            if (!sandboxState.sessionsByAgent[key]?.preservedOwnedSession) {
              closedAgentKeys.delete(key);
            }
          }
        }
        if (
          !removeClosedSerializedSessions(sandboxState, closedAgentKeys, {
            requirePreservedSession: !keepCheckpoints,
          })
        ) {
          state._sandbox = undefined;
          sandboxState = undefined;
        }
      }
      if (closeErrors.length === 1) {
        throw closeErrors[0];
      }
      if (closeErrors.length > 1) {
        throw new SandboxLifecycleError(
          'Failed to close one or more live preserved owned sandbox sessions.',
          { errors: closeErrors },
        );
      }

      // A pending continuation still owns unopened checkpoints. Reconnecting
      // them solely to close them would discard the next retry's workspace.
      if (!keepCheckpoints && hasPreservedOwnedSessions(sandboxState)) {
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
      }
    } else if (!hasPreservedOwnedSessions(sandboxState)) {
      if (!keepCheckpoints) {
        state._sandbox = undefined;
      }
      forgetLivePreservedOwnedSessions(state);
    }

    return cleanupPlan;
  }

  private async executeCleanupPlan(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    plan: SandboxCleanupPlan,
    options: {
      reportCloseAfterFailedSave: boolean;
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
        this.removeClosedFreshCreationSessions(state, closedSessionAgentKeys);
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
      if (failedSandboxSaves.has(state)) {
        await this.retryUnreleasedSessions(state);
        // A failed recovery save must not hide a mandatory release failure.
        if (!options.reportCloseAfterFailedSave || !closeErrors.length) {
          throw plan.deferredError;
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

  private async retryUnreleasedSessions(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
  ): Promise<unknown[]> {
    // A terminal save failure rules out cleanup on the next run. The first
    // close pass removes released handles, even if an earlier hook failed.
    const pending = new Set(
      livePreservedOwnedSessionEntries(state)
        .filter((entry) => entry.reuseRejected)
        .map((entry) => entry.session),
    );
    // A fresh run has no input RunState to remember rejected handles on.
    for (const key of this.ownedSessionAgentKeys) {
      const session = this.sessionsByAgentKey.get(key);
      if (session && hasSessionCleanup(session)) pending.add(session);
    }
    const errors: unknown[] = [];
    for (const session of pending) {
      try {
        await this.closeRejectedSession(session, state);
      } catch (error) {
        errors.push(error);
        logger.warn(
          'Failed to release a sandbox session after retrying cleanup.',
        );
      }
    }
    return errors;
  }

  private removeClosedFreshCreationSessions(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    closedKeys: ReadonlySet<string>,
  ): void {
    const sandboxState = getSerializedSandboxState(state);
    const freshKeys = new Set(
      [...closedKeys].filter(
        (key) => sandboxState?.sessionsByAgent[key]?.requiresFreshCreation,
      ),
    );
    if (freshKeys.size > 0) this.invalidateSerializedSessions(freshKeys);
  }

  private async closeLivePreservedOwnedSessions(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    options: { preserveOwnedSessions?: boolean } = {},
  ): Promise<{
    closedAgentKeys: Set<string>;
    closeErrors: unknown[];
    retryKeys: ReadonlySet<string>;
  }> {
    const sessionAgentKeys = new Map<
      SandboxSessionLike<SandboxSessionState>,
      Set<string>
    >();
    // Approval eagerly adopts live siblings by key. On a retryable turn only
    // handles acquired by an agent (including any alias) have been used.
    const retryingTurn = state._currentStep?.type === 'next_step_run_again';
    const active = new Set(
      retryingTurn
        ? this.sessionsByAgent.values()
        : this.sessionsByAgentKey.values(),
    );
    const activeOwned = new Set(
      [...this.ownedSessionAgentKeys].map((key) =>
        this.sessionsByAgentKey.get(key),
      ),
    );
    const rejected = new Set<SandboxSessionLike>();
    for (const entry of livePreservedOwnedSessionEntries(state)) {
      if (entry.reuseRejected) rejected.add(entry.session);
      // A direct continuation registers only the current agent. Include all
      // trusted aliases of its handle in the same serialization and close plan.
      if (
        activeOwned.has(entry.session) &&
        !this.sessionsByAgentKey.has(entry.agentKey)
      ) {
        this.sessionsByAgentKey.set(entry.agentKey, entry.session);
        this.sessionAgentNamesByKey.set(entry.agentKey, entry.currentAgentName);
        this.ownedSessionAgentKeys.add(entry.agentKey);
      }
      const agentKeys =
        sessionAgentKeys.get(entry.session) ?? new Set<string>();
      agentKeys.add(entry.agentKey);
      sessionAgentKeys.set(entry.session, agentKeys);
    }
    const closedAgentKeys = new Set<string>();
    const closeErrors: unknown[] = [];
    const retryKeys = new Set<string>();
    for (const [session, agentKeys] of sessionAgentKeys) {
      // Active handles have their own close plan. A direct continuation can
      // leave other live handles solely in the RunState registry.
      const untouched = !rejected.has(session);
      if (untouched && (options.preserveOwnedSessions || active.has(session)))
        continue;
      rejectLivePreservedOwnedSessionHandle({ state, session });
      const failedStart = session === this.failedResumeStart;
      if (
        failedStart ||
        (untouched &&
          retryingTurn &&
          getSerializedSandboxState(state)?.backendId ===
            this.sandboxConfig?.client?.backendId)
      ) {
        const keepCheckpoint =
          failedStart || pendingAdoptedStarts.has(session)
            ? await canRetainCheckpointAfterClose(
                this.sandboxConfig?.client,
                session,
              )
            : await this.checkpointBeforeRelease(state, session, agentKeys);
        if (keepCheckpoint) {
          for (const key of agentKeys) retryKeys.add(key);
        } else {
          this.markSerializedSessionsRequireFreshCreation(agentKeys);
        }
      }
      try {
        await this.closeRejectedSession(session, state, () => {
          for (const agentKey of agentKeys) closedAgentKeys.add(agentKey);
        });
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
    return { closedAgentKeys, closeErrors, retryKeys };
  }

  private recordFailedResumeStart(session: SandboxSessionLike): void {
    this.failedResumeStart = session;
    if (!this.runState || pendingAdoptedStarts.has(session)) return;
    // Capture identity before registering a rejected replacement. A restored
    // handle has already read its checkpoint and needs no special fallback.
    const saved = getSerializedSandboxState(this.runState);
    for (const entry of livePreservedOwnedSessionEntries(this.runState)) {
      if (entry.session !== session || entry.reuseRejected) continue;
      const checkpoint = saved?.sessionsByAgent[entry.agentKey];
      if (checkpoint) provisionalLiveCheckpoints.add(checkpoint.sessionState);
    }
  }

  // Live reuse can defer capture until the provider knows the session will close.
  // Keep this handle separate from agents already prepared for the current turn.
  private async checkpointBeforeRelease(
    state: RunState<TContext, Agent<TContext, AgentOutputType>>,
    session: SandboxSessionLike,
    keys: ReadonlySet<string>,
  ): Promise<boolean> {
    const sandboxState = getSerializedSandboxState(state);
    if (!sandboxState) return false;
    // Local providers capture on pause. Recapturing would delete the archive
    // referenced by the caller's saved RunState.
    if (
      sandboxState.backendId === 'unix_local' ||
      sandboxState.backendId === 'docker'
    ) {
      return await canRetainCheckpointAfterClose(
        this.sandboxConfig?.client,
        session,
      );
    }
    const agentKeys = [...keys];
    try {
      const saved = await serializeSandboxRuntimeState({
        client: this.sandboxConfig?.client,
        sandboxState: undefined,
        inactiveCheckpoints: sandboxState.sessionsByAgent,
        sessionsByAgentKey: new Map(agentKeys.map((key) => [key, session])),
        sessionAgentNamesByKey: new Map(
          agentKeys.map((key) => [
            key,
            sandboxState.sessionsByAgent[key]?.currentAgentName ?? key,
          ]),
        ),
        ownedSessionAgentKeys: keys,
        trustedManifestForAgentKey: (key) =>
          resolveTrustedManifestForResume(
            this.requireClient(),
            this.resolveTrustedManifestForAgentKey(key),
            this.sandboxConfig?.options,
          ),
      });
      if (!saved || agentKeys.some((key) => !saved.sessionsByAgent[key]))
        return false;
      for (const key of keys) {
        const entry = sandboxState.sessionsByAgent[key];
        if (!entry) continue;
        const checkpoint = saved.sessionsByAgent[key]!;
        entry.sessionState = checkpoint.sessionState;
        if (key === sandboxState.currentAgentKey) {
          sandboxState.sessionState = checkpoint.sessionState;
        }
      }
      return true;
    } catch (error) {
      // A live-only payload cannot stand in for a failed terminal capture.
      logModelAndToolActionWarning(
        logger,
        'Failed to checkpoint a live sandbox before cleanup:',
        error,
      );
      return false;
    }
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
      await runSandboxSessionPreStop(
        session,
        undefined,
        this.activeMemory?.session === session
          ? this.activeMemory.flush
          : undefined,
      );
    }
    for (const session of sessionsForHooks) {
      // Adoption can reconnect a handoff sibling that this run never prepares.
      // Without evidence of startup, keep its saved workspace until first use.
      if (pendingAdoptedStarts.has(session)) {
        try {
          if (!(await session.running?.())) {
            continue;
          }
        } catch {
          // A failed readiness probe cannot authorize a snapshot write.
          continue;
        }
        pendingAdoptedStarts.delete(session);
      }
      if (!sessionsForPreStop.has(session)) {
        await runSandboxSessionPreStopHooks(session);
      }
    }
  }

  private async saveLiveMemory(signal?: AbortSignal): Promise<void> {
    const live = this.liveMemory;
    this.liveMemory = undefined;
    try {
      if (!signal?.aborted) await live?.save(signal);
    } catch (error) {
      logModelAndToolActionWarning(
        logger,
        'Failed to save live sandbox memory:',
        error,
      );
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
    if (this.liveMemory)
      await this.saveLiveMemory(cooperativeSignal(state._context));
    if (!this.activeMemory || this.activeMemory.memory.generate === null) {
      return;
    }

    const active = this.activeMemory;
    const providedSession = active.session === this.sandboxConfig?.session;
    const warn = (error: unknown) => {
      logModelAndToolActionWarning(
        logger,
        'Failed to enqueue sandbox memory generation:',
        error,
      );
    };
    const generate = async () => {
      let manager: ReturnType<typeof getOrCreateSandboxMemoryGenerationManager>;
      let sdkSessionId: string | undefined;
      try {
        if (cooperativeSignal(state._context)?.aborted) return;
        sdkSessionId = await args.sdkSessionId?.();
        if (cooperativeSignal(state._context)?.aborted) return;
        manager = getOrCreateSandboxMemoryGenerationManager({
          session: active.session,
          memory: active.memory,
          runAs: active.runAs,
          runAgent: args.runAgent,
          tracingParent: args.tracingParent,
          traceIncludeSensitiveData: this.traceIncludeSensitiveData,
          providedSession,
        });
      } catch (error) {
        warn(error);
        return;
      }
      const enqueue = async () => {
        if (cooperativeSignal(state._context)?.aborted) return;
        await manager
          .enqueueState(state, {
            exception: args.exception,
            inputOverride: args.inputOverride,
            rolloutIdentity: {
              conversationId: state._conversationId ?? undefined,
              sdkSessionId,
              groupId: args.groupId,
            },
          })
          .catch(warn);
      };
      if (providedSession) await manager.flush(enqueue);
      else await enqueue();
    };
    if (providedSession) active.flush = generate;
    else await generate();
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
    const preservedEntries = Object.entries(
      getPreviousSerializedSessionsByAgent(sandboxState, client),
    )
      .filter(
        ([key, entry]) =>
          entry.preservedOwnedSession && !this.sessionsByAgentKey.has(key),
      )
      .map(([agentKey]) => ({
        agentKey,
        dockerManifest: isDocker
          ? this.resolveTrustedManifestForAgentKey(agentKey)
          : undefined,
      }));
    let resumedSession = false;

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
          await this.discardLiveSessionForFreshCreation(liveDecision);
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
        this.ownedSessionAgentKeys.add(agentKey);
        continue;
      }
      if (liveDecision?.mountAuthorityChanged) {
        await this.discardLiveSessionForFreshCreation(liveDecision);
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
          await this.discardLiveSessionForFreshCreation(liveDecision);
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
        if (liveDecision)
          await this.discardLiveSessionForFreshCreation(liveDecision);
        else this.invalidateSerializedSession(agentKey);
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
          await this.discardLiveSessionForFreshCreation(liveDecision);
        } else {
          throw serializedOwnedSessionReplacementError(client);
        }
        continue;
      }
      this.checkSnapshotForResume(client, serializedState);
      const rejectedLiveEntry =
        await this.prepareRejectedLiveSessionReplacement(client, liveDecision);
      let session = await readSandboxCheckpoint(entry, () =>
        withSandboxSpan(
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
          this.traceIncludeSensitiveData,
        ),
      );
      if (!session) {
        if (rejectedLiveEntry && liveDecision)
          await this.discardLiveSessionForFreshCreation(liveDecision);
        else this.invalidateSerializedSession(agentKey);
        continue;
      }
      session = await this.replaceRejectedLiveSession(
        rejectedLiveEntry,
        session,
      );
      this.applyArchiveLimits(session);
      if (session.start) {
        pendingAdoptedStarts.add(session);
      }
      this.sessionsByAgentKey.set(agentKey, session);
      this.sessionAgentNamesByKey.set(agentKey, entry.currentAgentName);
      this.ownedSessionAgentKeys.add(agentKey);
      resumedSession = true;
    }
    return resumedSession;
  }

  // A live interrupted tool can run without preparing a model turn. Its
  // workspace still participates in the same save and close plan.
  recordBoundToolSession(agent: Agent<TContext, AgentOutputType>): void {
    const id = getObjectId(agent);
    const key = this.agentKeys.get(id);
    const session =
      key === undefined ? undefined : this.sessionsByAgentKey.get(key);
    if (session) this.sessionsByAgent.set(id, session);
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
    // A bound tool alone has not run this turn's session startup checks.
    if (existing && this.preparedAgents.has(agentId)) {
      assertSandboxSessionStateUsable(existing.state);
      this.currentAgentId = agentId;
      return existing;
    }
    const existingByKey = this.sessionsByAgentKey.get(agentKey);
    if (existingByKey) {
      assertSandboxSessionStateUsable(existingByKey.state);
      this.applyArchiveLimits(existingByKey);
      try {
        await this.ensureSessionStarted(existingByKey, agent, 'resume', {
          oncePerSession: true,
          tracingParent,
        });
      } catch (error) {
        // Keep ownership until cleanup handles the rejection. Detaching here
        // would let terminal cleanup reconnect solely to close the session.
        // Retry may encounter any alias first. Cleanup groups them by handle.
        this.recordFailedResumeStart(existingByKey);
        for (const [key, session] of this.sessionsByAgentKey) {
          if (session !== existingByKey) continue;
          this.rememberRejectedSession(
            session,
            key,
            this.sessionAgentNamesByKey.get(key) ?? key,
          );
        }
        throw error;
      }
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
    const resumedFromRunState =
      !!resumed && this.sandboxConfig?.sessionState === undefined;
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
        this.traceIncludeSensitiveData,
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
          oncePerSession: resumedFromRunState,
          tracingParent,
        },
      );
    } catch (error) {
      // An unready session must not be serialized. Registered aliases already
      // belong to the run's cleanup path.
      if ([...this.sessionsByAgentKey.values()].includes(session)) {
        throw error;
      }
      if (resumedFromRunState) {
        // A replacement restored from RunState also needs retryable cleanup.
        this.recordFailedResumeStart(session);
        this.rememberRejectedSession(session, agentKey, agent.name);
      } else {
        try {
          await cleanupSandboxSession(session);
        } catch (cleanupError) {
          this.warnAfterSandboxFailure(cleanupError);
        }
      }
      throw error;
    }
    this.registerSessionForAgent(agent, session, { owned: true });
    return session;
  }

  private rememberRejectedSession(
    session: SandboxSessionLike<SandboxSessionState>,
    agentKey: string,
    currentAgentName: string,
  ): void {
    rememberRejectedLivePreservedOwnedSessionHandle({
      state: this.runState,
      source: {
        agentKey,
        backendId: this.requireClient().backendId,
        currentAgentName,
        session,
      },
      session,
    });
  }

  private warnAfterSandboxFailure(cleanupError: unknown): void {
    logModelAndToolActionWarning(
      logger,
      'Failed to clean up sandbox after an earlier failure:',
      cleanupError,
    );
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
      this.ownedSessionAgentKeys.add(agentKey);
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
      pendingAdoptedStarts.delete(session);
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
      pendingAdoptedStarts.delete(session);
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
    // A legacy checkpoint may be omitted while its close still needs a retry.
    if (!serializedEntry && this.runState) {
      for (const entry of livePreservedOwnedSessionEntries(this.runState)) {
        if (
          entry.reuseRejected &&
          entry.agentKey === agentKey &&
          entry.backendId === client.backendId
        ) {
          await this.closeRejectedSession(entry.session);
        }
      }
    }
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
    // Rebinding may copy the state and lose its live validity marker.
    const explicitGeneration =
      explicitSessionStateInput && !clientPreparesEnvironment
        ? captureSandboxStateGeneration(explicitSessionStateInput)
        : undefined;
    if (explicitSessionStateInput) {
      assertSandboxSessionStateUsable(explicitSessionStateInput);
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
    const bindLiveSession =
      explicitSessionStateInput && !clientPreparesEnvironment
        ? prepareLiveSandboxSessionRebind(explicitSessionStateInput)
        : undefined;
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
        await this.discardLiveSessionForFreshCreation(liveDecision);
        return undefined;
      }
      throw serializedOwnedSessionReplacementError(client);
    }
    if (!hasExplicitSessionState && liveDecision?.reusable) {
      return liveDecision.entry.session;
    }
    if (!hasExplicitSessionState && liveDecision?.mountAuthorityChanged) {
      await this.discardLiveSessionForFreshCreation(liveDecision);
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
        await this.discardLiveSessionForFreshCreation(liveDecision);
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
        async () => {
          if (explicitSessionStateInput && explicitGeneration !== undefined) {
            assertSandboxStateGenerationUnchanged(
              explicitSessionStateInput,
              explicitGeneration,
            );
          }
          bindLiveSession?.(explicitSessionState);
          return await resumeSandboxSession(client, explicitSessionState, {
            archiveLimits: this.sandboxConfig?.archiveLimits,
            clientOptions: this.sandboxConfig?.options,
            ...(clientPreparesEnvironment
              ? { trustedManifest: explicitResume?.trustedManifest }
              : {}),
          });
        },
        tracingParent,
        this.traceIncludeSensitiveData,
      );
      // A retained session may wrap the rebound copy while the caller mutates the original.
      // Fresh replacements have their own state and lifecycle.
      if (
        session.state === explicitSessionState &&
        explicitSessionStateInput &&
        explicitGeneration !== undefined
      ) {
        assertSandboxStateGenerationUnchanged(
          explicitSessionStateInput,
          explicitGeneration,
        );
      }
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
    if (!serializedState || !serializedEntry) {
      if (liveDecision)
        await this.discardLiveSessionForFreshCreation(liveDecision);
      else if (serializedEntry) this.invalidateSerializedSession(agentKey);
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
        await this.discardLiveSessionForFreshCreation(liveDecision);
      } else {
        throw serializedOwnedSessionReplacementError(client);
      }
      return undefined;
    }

    this.checkSnapshotForResume(client, serializedState);
    const rejectedLiveEntry = await this.prepareRejectedLiveSessionReplacement(
      client,
      liveDecision,
    );
    const session = await readSandboxCheckpoint(serializedEntry, () =>
      withSandboxSpan(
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
        this.traceIncludeSensitiveData,
      ),
    );
    if (!session) {
      if (rejectedLiveEntry && liveDecision)
        await this.discardLiveSessionForFreshCreation(liveDecision);
      else this.invalidateSerializedSession(agentKey);
      return undefined;
    }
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
    // Both credential and path grant rebinding clone the retained manifest.
    copyValidatedMountEffectivePaths(
      sessionState.manifest,
      persistedState.manifest,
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

  private async discardLiveSessionForFreshCreation(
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
    await this.releaseOwnedSession(session, this.runState, () => {
      this.invalidateSerializedSessions(agentKeys);
    });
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
    await this.closeRejectedSession(decision.entry.session);
    return undefined;
  }

  private async closeRejectedSession(
    session: SandboxSessionLike<SandboxSessionState>,
    state = this.runState,
    onReleased?: () => void,
  ): Promise<void> {
    this.detachSessionAliases(session);
    await this.releaseOwnedSession(session, state, onReleased);
  }

  private async releaseOwnedSession(
    session: SandboxSessionLike<SandboxSessionState>,
    state = this.runState,
    onReleased?: () => void,
  ): Promise<void> {
    await cleanupSandboxSession(session, undefined, () => {
      forgetLivePreservedOwnedSessionHandle({ state, session });
      onReleased?.();
    });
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
    try {
      await this.closeRejectedSession(rejectedEntry.session);
    } catch (rejectedCleanupError) {
      try {
        await this.releaseOwnedSession(replacement);
      } catch (replacementCleanupError) {
        throw new SandboxLifecycleError(
          'Failed to close the rejected live sandbox session and its replacement.',
          {
            errors: [rejectedCleanupError, replacementCleanupError],
          },
        );
      }
      throw rejectedCleanupError;
    }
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
      try {
        await this.closeRejectedSession(siblingSession);
      } catch (error) {
        siblingCleanupErrors.push(error);
      }
    }
    if (siblingCleanupErrors.length > 0) {
      try {
        await this.releaseOwnedSession(replacement);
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
      snapshotPublication?: SnapshotPublication;
      preservedOwnedKeys?: ReadonlySet<string>;
      retryKeys?: ReadonlySet<string>;
      releasedKeys?: ReadonlySet<string>;
    } = {},
  ): Promise<SerializedSandboxState | undefined> {
    const currentAgent = this.currentAgentId
      ? this.acquiredAgents.get(this.currentAgentId)
      : undefined;
    const sandboxState = getSerializedSandboxState(this.runState);
    const preferredCurrentAgentKey = currentAgent
      ? this.agentKey(currentAgent)
      : sandboxState?.currentAgentKey;
    const retryKeys = new Set(args.retryKeys);
    if (!args.preservedOwnedKeys) {
      // An unopened handoff sibling also needs its last checkpoint on retry.
      const retained = new Map<SandboxSessionLike, boolean>();
      for (const [key, session] of this.sessionsByAgentKey) {
        if (
          !this.ownedSessionAgentKeys.has(key) ||
          !pendingAdoptedStarts.has(session)
        )
          continue;
        if (!retained.has(session)) {
          retained.set(
            session,
            await canRetainCheckpointAfterClose(
              this.sandboxConfig?.client,
              session,
            ),
          );
        }
        if (retained.get(session)) retryKeys.add(key);
      }
    }
    const retainedRejectedAgentKeys = new Set(
      this.runState
        ? livePreservedOwnedSessionEntries(this.runState)
            // A failed close still needs live cleanup. Its durable checkpoint
            // can already be detached, even if replacement also fails.
            .filter(
              (entry) =>
                entry.reuseRejected &&
                (args.preservedOwnedKeys?.has(entry.agentKey) ||
                  (sandboxState?.sessionsByAgent[entry.agentKey]
                    ?.preservedOwnedSession &&
                    !retryKeys.has(entry.agentKey))),
            )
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
      parentSnapshots: this.reservedSnapshots,
      snapshotPublication: args.snapshotPublication,
      includeOwnedSessions: args.preservedOwnedKeys !== undefined,
      unstartedSessions: pendingAdoptedStarts,
      retryKeys,
      releasedKeys: args.releasedKeys,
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
    // UnixLocal and Docker already default to local storage after merging
    // client and run options. An explicit create argument overrides both.
    if (
      !client.supportsDefaultOptions ||
      client.backendId === 'unix_local' ||
      client.backendId === 'docker'
    ) {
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
        released: boolean;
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
          released: false,
        });
      }
    }
    // A direct continuation can leave live handoff siblings solely in the
    // state registry. A lost pause abandons them too. Rejected handles have
    // already had their first close attempt.
    if (this.runState && failedSandboxSaves.has(this.runState)) {
      for (const entry of livePreservedOwnedSessionEntries(this.runState)) {
        if (!entry.reuseRejected && !sessionsToClose.has(entry.session)) {
          sessionsToClose.set(entry.session, {
            agentKeys: [],
            agentName: entry.currentAgentName,
            released: false,
          });
        }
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
          sessions.map(async ([session, group]) => {
            await withSandboxSpan(
              'sandbox.shutdown',
              {
                agent_name: group.agentName,
              },
              async () => {
                rejectLivePreservedOwnedSessionHandle({
                  state: this.runState,
                  session,
                });
                await this.releaseOwnedSession(session, this.runState, () => {
                  group.released = true;
                });
              },
              cleanupSessionsSpan,
              this.traceIncludeSensitiveData,
            );
          }),
        );
        for (const [index, result] of results.entries()) {
          const [session, { agentKeys, released }] = sessions[index]!;
          if (result.status === 'rejected') {
            closeErrors.push(result.reason);
          }
          if (!released) {
            // A saved checkpoint cannot release the handle that failed to close.
            for (const key of agentKeys) {
              this.rememberRejectedSession(
                session,
                key,
                this.sessionAgentNamesByKey.get(key) ?? key,
              );
            }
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
      this.traceIncludeSensitiveData,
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

function manifestHasDeferredEnvironmentValues(manifest: Manifest): boolean {
  return Object.values(manifest.environment).some(
    (value) => isEnvValueReference(value) || value.resolver !== undefined,
  );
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
  copyValidatedMountEffectivePaths(runnerManifest, session.state.manifest);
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
  return errors.length === 1
    ? errors[0]
    : new SandboxLifecycleError(message, { errors });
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
