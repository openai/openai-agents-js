import { workspaceMountCheckCommand } from '../shared/workspaceCommands';
import {
  withWorkspaceAccess,
  confirmedWorkspaceExit,
  trackWorkspaceRequest,
} from '../shared/workspaceAccess';
import {
  withExclusiveSandboxStateInspection,
  workspaceProtectedPaths,
} from '@openai/agents-core/sandbox/internal';
import { UserError } from '@openai/agents-core';
import {
  Manifest,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
  type SandboxClient,
  type SandboxClientCreateArgs,
  type SandboxClientOptions,
  type SandboxPreservedSessionReuseOptions,
  type SandboxArchiveLimits,
  type SandboxConcurrencyLimits,
  type ExposedPortEndpoint,
  type ExecCommandArgs,
  type Mount,
  type SandboxSessionLifecycleOptions,
  type SandboxSessionState,
  type TypedMount,
  type WriteStdinArgs,
  type WorkspaceArchiveData,
  type WorkspaceArchiveOptions,
  normalizeSandboxClientCreateArgs,
} from '@openai/agents-core/sandbox';
import {
  appendPtyOutput,
  assertCoreSnapshotUnsupported,
  assertRemoteSandboxSessionStateCanResume,
  isRemoteSandboxSessionStateUnsafe,
  assertResumeRecreateAllowed,
  assertTarWorkspacePersistence,
  createPtyProcessEntry,
  rehydrateRemoteSandboxSessionStateValues,
  formatPtyExecUpdate,
  assertSandboxManifestMetadataSupported,
  SANDBOX_MANIFEST_METADATA_SUPPORT,
  closeRemoteSessionOnManifestError,
  resolveCreateArchiveLimits,
  decodeNativeSnapshotRef,
  encodeNativeSnapshotRef,
  materializeEnvironment,
  manifestWithMaterializedEnvironmentReferences,
  parseExposedPortEndpoint,
  providerErrorMessage,
  shellQuote,
  shellCommandForPty,
  serializeRemoteSandboxSessionState,
  watchPtyOutput,
  isRecord,
  readOptionalBoolean,
  readOptionalNumber,
  readOptionalNumberArray,
  readOptionalRecord,
  readOptionalString,
  readOptionalStringRecord,
  readString,
  withProviderError,
  withSandboxSpan,
  writePtyStdin,
  PtyProcessRegistry,
  RemoteSandboxSessionBase,
  type RemoteSandboxCommandOptions,
  type RemoteSandboxCommandResult,
  type ManifestMountMaterializationContext,
} from '../shared';
import {
  captureRcloneMountEnvironmentAuthorityForManifest,
  mountRcloneCloudBucket,
  rcloneMountEnvironmentAuthorityMatches,
  rclonePatternFromMountStrategy,
  validateRcloneMountEnvironmentCredentialExposure,
  unmountRcloneMount,
  type RemoteMountCommand,
  type RcloneMountHandle,
} from '../shared/inContainerMounts';
import { isE2BCloudBucketMountEntry } from './mounts';

type E2BSandboxClass = {
  create(
    templateOrOpts?: string | Record<string, unknown>,
    opts?: Record<string, unknown>,
  ): Promise<E2BSandboxInstance>;
  connect?(
    sandboxId: string,
    opts?: Record<string, unknown>,
  ): Promise<E2BSandboxInstance>;
  resume?(
    sandboxId: string,
    opts?: Record<string, unknown>,
  ): Promise<E2BSandboxInstance>;
};

type E2BSandboxInstance = {
  sandboxId: string;
  files: E2BFilesystemApi;
  commands: E2BCommandsApi;
  pty?: E2BPtyApi;
  getHost?(port: number): string | Promise<string>;
  createSnapshot?(): Promise<{ snapshotId?: string }>;
  kill(): Promise<void | boolean>;
  pause?(): Promise<boolean>;
};

type E2BFilesystemApi = {
  write(
    path: string | { path: string; data: string | Uint8Array }[],
    data?: string | Uint8Array,
  ): Promise<unknown>;
  read?(
    path: string,
    opts?: { format?: 'text' | 'bytes' },
  ): Promise<string | Uint8Array>;
  remove?(path: string): Promise<unknown>;
  makeDir?(path: string): Promise<unknown>;
};

type E2BCommandResult = {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  error?: string;
};

type E2BCommandHandle = E2BCommandResult & {
  pid: number;
  wait?(): Promise<E2BCommandResult>;
  kill?(): Promise<boolean>;
  disconnect?(): Promise<void>;
};

type E2BCommandsApi = {
  run(
    command: string,
    opts?: {
      background?: boolean;
      cwd?: string;
      envs?: Record<string, string>;
      user?: string;
      timeoutMs?: number;
      onStdout?: (data: string) => void | Promise<void>;
      onStderr?: (data: string) => void | Promise<void>;
      stdin?: boolean;
    },
  ): Promise<E2BCommandResult | E2BCommandHandle>;
};
type E2BCommandRunOptions = Parameters<E2BCommandsApi['run']>[1];

type E2BPtyApi = {
  create(opts: {
    cols?: number;
    rows?: number;
    size?: { cols: number; rows: number };
    cwd?: string;
    envs?: Record<string, string>;
    timeoutMs?: number;
    onData?: (data: Uint8Array) => void | Promise<void>;
  }): Promise<E2BCommandHandle>;
  sendInput?(
    pid: number,
    data: Uint8Array,
    opts?: Record<string, unknown>,
  ): Promise<void>;
  kill?(pid: number, opts?: Record<string, unknown>): Promise<boolean>;
};

export type E2BSandboxType = 'e2b' | 'e2b_code_interpreter';
export type E2BWorkspacePersistence = true | 'tar' | 'snapshot';
export type E2BTimeoutAction = 'pause' | 'kill';

export interface E2BSandboxClientOptions extends SandboxClientOptions {
  sandboxType?: E2BSandboxType;
  template?: string;
  timeout?: number;
  commandTimeoutMs?: number;
  requestTimeoutMs?: number;
  connectionTimeoutMs?: number;
  onTimeout?: E2BTimeoutAction;
  timeoutAction?: E2BTimeoutAction;
  autoResume?: boolean;
  metadata?: Record<string, string>;
  secure?: boolean;
  allowInternetAccess?: boolean;
  exposedPorts?: number[];
  workspacePersistence?: E2BWorkspacePersistence;
  archiveLimits?: SandboxArchiveLimits | null;
  mcp?: Record<string, unknown>;
  pauseOnExit?: boolean;
  env?: Record<string, string>;
}

export interface E2BSandboxSessionState extends SandboxSessionState {
  sandboxId: string;
  template?: string;
  sandboxType: E2BSandboxType;
  timeout?: number;
  commandTimeoutMs?: number;
  requestTimeoutMs?: number;
  connectionTimeoutMs?: number;
  onTimeout?: E2BTimeoutAction;
  timeoutAction?: E2BTimeoutAction;
  autoResume?: boolean;
  metadata?: Record<string, string>;
  secure?: boolean;
  allowInternetAccess?: boolean;
  configuredExposedPorts?: number[];
  workspacePersistence?: E2BWorkspacePersistence;
  mcp?: Record<string, unknown>;
  pauseOnExit: boolean;
  pauseOnExitSupported?: boolean;
  environment: Record<string, string>;
}

type E2BCleanup = {
  sandbox: E2BSandboxInstance;
  result?: Promise<'shutdown' | 'paused' | 'killed'>;
  next?: E2BCleanup;
};

export class E2BSandboxSession extends RemoteSandboxSessionBase<E2BSandboxSessionState> {
  private sandbox: E2BSandboxInstance;
  private cleanup?: E2BCleanup;
  private pendingWorkspace?: Promise<unknown>;
  private workspaceClosed = false;
  private ptyProcesses = new PtyProcessRegistry();
  private readonly pendingPtyOperations = new Set<Promise<unknown>>();
  private ptyStops = 0;
  private readonly activeMountPaths = new Map<string, RcloneMountHandle>();

  constructor(args: {
    state: E2BSandboxSessionState;
    sandbox: E2BSandboxInstance;
    concurrencyLimits?: SandboxConcurrencyLimits;
    archiveLimits?: SandboxArchiveLimits | null;
  }) {
    super({
      state: args.state,
      options: {
        providerName: 'E2BSandboxClient',
        providerId: 'e2b',
        concurrencyLimits: args.concurrencyLimits,
        archiveLimits: args.archiveLimits,
      },
    });
    this.sandbox = args.sandbox;
    this.state.pauseOnExitSupported = canPauseE2BSandbox(args.sandbox);
  }

  override supportsPty(): boolean {
    return typeof this.sandbox.pty?.create === 'function';
  }

  async writeStdin(args: WriteStdinArgs): Promise<string> {
    this.assertSessionUsable();
    return await writePtyStdin({
      providerName: 'E2BSandboxClient',
      registry: this.ptyProcesses,
      sessionId: args.sessionId,
      chars: args.chars,
      yieldTimeMs: args.yieldTimeMs,
      maxOutputTokens: args.maxOutputTokens,
    });
  }

  protected override async execPtyCommand(
    args: ExecCommandArgs,
  ): Promise<string> {
    const start = Date.now();
    const registry = this.ptyProcesses;
    const { sessionId, entry } = await this.trackPtyOperation(
      this.startPty(args, registry),
    );
    return await formatPtyExecUpdate({
      registry,
      sessionId,
      entry,
      startTime: start,
      yieldTimeMs: args.yieldTimeMs,
      maxOutputTokens: args.maxOutputTokens,
    });
  }

  private async trackPtyOperation<T>(operation: Promise<T>): Promise<T> {
    this.pendingPtyOperations.add(operation);
    try {
      return await operation;
    } finally {
      this.pendingPtyOperations.delete(operation);
    }
  }

  private async startPty(args: ExecCommandArgs, registry: PtyProcessRegistry) {
    if (args.runAs) {
      throw new SandboxUnsupportedFeatureError(
        'E2BSandboxClient tty=true does not support runAs because the E2B SDK PTY API does not expose a user option.',
        {
          provider: 'e2b',
          feature: 'tty.runAs',
        },
      );
    }

    const sandbox = this.sandbox;
    const isCurrent = () => this.sandbox === sandbox;
    const assertActive = () => {
      this.assertSessionUsable();
      if (this.ptyStops || !isCurrent()) {
        throw new SandboxProviderError(
          'E2BSandboxClient cannot use a PTY while its sandbox is stopping or has been replaced.',
          { provider: 'e2b', operation: 'pty' },
        );
      }
    };
    assertActive();
    const pty = sandbox.pty;
    if (!pty?.create) {
      throw new SandboxUnsupportedFeatureError(
        'E2BSandboxClient tty=true requires E2B SDK PTY support.',
        {
          provider: 'e2b',
          feature: 'tty',
        },
      );
    }

    const command = shellCommandForPty(args);
    const entry = createPtyProcessEntry({ tty: true });
    entry.isCurrent = isCurrent;
    const timeoutMs =
      typeof this.state.commandTimeoutMs === 'number'
        ? this.state.commandTimeoutMs
        : typeof this.state.timeout === 'number'
          ? Math.max(1, Math.trunc(this.state.timeout * 1000))
          : undefined;
    const handle = await pty.create({
      cols: 80,
      rows: 24,
      size: { cols: 80, rows: 24 },
      cwd: this.resolveWorkdir(args.workdir),
      envs: this.state.environment,
      timeoutMs,
      onData: (data) => appendPtyOutput(entry, data),
    });
    const terminate = async () => {
      try {
        if (handle.kill) {
          await handle.kill();
        } else if (pty.kill) {
          await pty.kill(handle.pid, {
            requestTimeoutMs: this.state.requestTimeoutMs,
          });
        }
      } finally {
        await handle.disconnect?.();
      }
    };
    // Output finalization can remove an entry before its kill settles.
    entry.terminate = () => this.trackPtyOperation(terminate());
    try {
      if (!pty.sendInput) {
        throw new SandboxUnsupportedFeatureError(
          'E2BSandboxClient tty=true requires E2B SDK PTY stdin support.',
          {
            provider: 'e2b',
            feature: 'tty.stdin',
          },
        );
      }
      entry.sendInput = (chars) => {
        assertActive();
        return this.trackPtyOperation(
          pty.sendInput!(handle.pid, new TextEncoder().encode(chars), {
            requestTimeoutMs: this.state.requestTimeoutMs,
          }),
        );
      };
      watchPtyOutput(
        entry,
        async () => (handle.wait ? await handle.wait() : undefined),
        (result, error) =>
          exitCodeFromE2BResult(result) ??
          exitCodeFromE2BResult(error) ??
          exitCodeFromE2BResult(handle),
      );
      await entry.sendInput(`${command}\n`);
      assertActive();
    } catch (error) {
      await entry.terminate().catch(() => {});
      throw error;
    }

    const { sessionId, pruned } = registry.register(entry);
    if (pruned) {
      await pruned.terminate?.().catch(() => {});
    }
    return { sessionId, entry };
  }

  protected override exposedPortSource(): string {
    return 'host';
  }

  protected override async resolveRemoteExposedPort(
    requestedPort: number,
  ): Promise<ExposedPortEndpoint> {
    if (!this.sandbox.getHost) {
      throw new SandboxProviderError(
        'E2BSandboxClient exposed port resolution requires an E2B SDK getHost(port) API.',
        {
          provider: 'e2b',
          port: requestedPort,
        },
      );
    }

    let host: unknown;
    try {
      host = await this.sandbox.getHost(requestedPort);
    } catch (error) {
      throw new SandboxProviderError(
        `E2BSandboxClient failed to resolve exposed port ${requestedPort}.`,
        {
          provider: 'e2b',
          port: requestedPort,
          cause: providerErrorMessage(error),
        },
      );
    }

    if (typeof host !== 'string') {
      throw new SandboxProviderError(
        'E2BSandboxClient exposed port resolution returned a non-string host.',
        {
          provider: 'e2b',
          port: requestedPort,
        },
      );
    }

    return parseExposedPortEndpoint(host, {
      providerName: 'E2BSandboxClient',
      source: 'host',
    });
  }

  async prepareWorkspaceRoot(): Promise<void> {
    const root = this.state.manifest.root;
    await this.ensureDirectory(root);
    const result = await this.sandbox.commands.run(
      `mkdir -p -- ${shellQuote(root)}`,
      {
        cwd: '/',
        envs: this.state.environment,
      },
    );
    if ((result.exitCode ?? 1) !== 0) {
      throw new SandboxProviderError(
        'E2BSandboxClient failed to prepare the workspace root.',
        {
          provider: 'e2b',
          operation: 'prepare workspace root',
          sandboxId: this.state.sandboxId,
          root,
          stderr: result.stderr ?? '',
          stdout: result.stdout ?? '',
        },
      );
    }
  }

  private async runWorkspaceOperation<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.workspaceClosed) {
      throw new UserError(
        'Cannot save or restore a workspace after E2B session release has started.',
      );
    }
    // State inspection serializes archives, so the latest includes all earlier work.
    const pending = withExclusiveSandboxStateInspection(this.state, operation);
    this.pendingWorkspace = pending;
    try {
      return await pending;
    } finally {
      if (this.pendingWorkspace === pending) this.pendingWorkspace = undefined;
    }
  }

  async persistWorkspace(): Promise<Uint8Array> {
    return this.runWorkspaceOperation(async () => {
      if (this.state.workspacePersistence === 'snapshot') {
        const archive = await withWorkspaceAccess(
          this.workspaceKey,
          'archive',
          () => this.persistWorkspaceViaNativeSnapshot(),
        );
        if (archive) {
          return archive;
        }
      } else {
        assertTarWorkspacePersistence(
          'E2BSandboxClient',
          this.state.workspacePersistence,
        );
      }

      return await this.persistWorkspaceTar();
    });
  }

  async hydrateWorkspace(
    data: WorkspaceArchiveData,
    options: WorkspaceArchiveOptions = {},
  ): Promise<void> {
    return this.runWorkspaceOperation(async () => {
      const snapshotRef = decodeNativeSnapshotRef(data);
      if (snapshotRef?.provider === 'e2b') {
        if (this.state.manifest.mountTargets().length) {
          throw new SandboxUnsupportedFeatureError(
            'E2B cannot replace a mounted sandbox from a native snapshot. Use a workspace tar archive instead.',
            { provider: 'e2b', feature: 'snapshot hydration with mounts' },
          );
        }
        await withWorkspaceAccess(this.workspaceKey, 'archive', () =>
          this.checkNativeSnapshotLayout(),
        );
        await this.replaceSandboxFromSnapshot(snapshotRef.snapshotId);
        return;
      }

      if (this.state.workspacePersistence !== 'snapshot') {
        assertTarWorkspacePersistence(
          'E2BSandboxClient',
          this.state.workspacePersistence,
        );
      }
      await this.hydrateWorkspaceTar(data, options);
    });
  }

  private async persistWorkspaceViaNativeSnapshot(): Promise<
    Uint8Array | undefined
  > {
    if (this.nativeSnapshotRequiresTarFallback()) {
      return undefined;
    }
    if (!this.sandbox.createSnapshot) {
      return undefined;
    }

    await this.checkNativeSnapshotLayout();
    let snapshot: { snapshotId?: string };
    try {
      snapshot = await trackWorkspaceRequest(
        this.workspaceKey,
        this.sandbox.createSnapshot(),
      );
    } catch (error) {
      throw new SandboxProviderError(
        'E2BSandboxClient failed to create a native workspace snapshot.',
        {
          provider: 'e2b',
          sandboxId: this.state.sandboxId,
          cause: providerErrorMessage(error),
        },
      );
    }

    if (!snapshot.snapshotId) {
      throw new SandboxProviderError(
        'E2BSandboxClient native snapshot persistence did not return a snapshot id.',
        {
          provider: 'e2b',
          sandboxId: this.state.sandboxId,
        },
      );
    }

    return encodeNativeSnapshotRef({
      provider: 'e2b',
      snapshotId: snapshot.snapshotId,
    });
  }

  // A checkpoint may predate a mount made through a different handle.
  protected override get workspaceKey(): string {
    return 'e2b:' + this.sandbox.sandboxId;
  }

  private async checkNativeSnapshotLayout(): Promise<void> {
    const result = await this.archiveIo().runCommand(
      workspaceMountCheckCommand(this.state.manifest.root),
    );
    if (result.status !== 0) {
      throw new SandboxUnsupportedFeatureError(
        'E2B cannot verify an unmounted workspace for a native snapshot.',
        { provider: 'e2b', feature: 'native snapshot with unknown mounts' },
      );
    }
  }

  protected override activeArchiveMountPaths(): ReadonlySet<string> {
    return new Set(this.activeMountPaths.keys());
  }

  private nativeSnapshotRequiresTarFallback(): boolean {
    return (
      workspaceProtectedPaths(this.state.manifest, this.activeMountPaths.keys())
        .size > 0
    );
  }

  private async replaceSandboxFromSnapshot(snapshotId: string): Promise<void> {
    const Sandbox = await loadE2BSandboxClass(this.state.sandboxType);
    const previousSandbox = this.sandbox;
    let sandbox: E2BSandboxInstance;
    try {
      sandbox = await createSandboxInstance(
        Sandbox,
        {
          ...stateToCreateOptions(this.state),
          template: snapshotId,
        },
        this.state.environment,
      );
    } catch (error) {
      throw new SandboxProviderError(
        'E2BSandboxClient failed to restore a native workspace snapshot.',
        {
          provider: 'e2b',
          snapshotId,
          cause: providerErrorMessage(error),
        },
      );
    }

    try {
      // Creation can outlive a mount request from another handle. Recheck at
      // retirement and keep new attachments out until the provider responds.
      await withWorkspaceAccess(
        'e2b:' + previousSandbox.sandboxId,
        'archive',
        async () => {
          await this.checkNativeSnapshotLayout();
          await trackWorkspaceRequest(
            this.workspaceKey,
            previousSandbox.kill(),
          );
        },
      );
    } catch (error) {
      await sandbox.kill().catch(() => {});
      if (error instanceof SandboxUnsupportedFeatureError) throw error;
      throw new SandboxProviderError(
        'E2BSandboxClient failed to terminate the previous sandbox while restoring a native workspace snapshot.',
        {
          provider: 'e2b',
          operation: 'restore snapshot',
          sandboxId: previousSandbox.sandboxId,
          replacementSandboxId: sandbox.sandboxId,
          snapshotId,
          cause: providerErrorMessage(error),
        },
      );
    }

    this.sandbox = sandbox;
    this.state.sandboxId = sandbox.sandboxId;
    delete this.state.exposedPorts;
  }

  private async drainPtys(): Promise<void> {
    // Include detached cleanups, even if another stop already cleared the registry.
    while (this.pendingPtyOperations.size) {
      await Promise.allSettled(this.pendingPtyOperations);
    }
    const registry = this.ptyProcesses;
    // A late output collector must not finalize an ID reused after shutdown.
    this.ptyProcesses = new PtyProcessRegistry();
    await registry.terminateAll();
  }

  async close(): Promise<void> {
    await this.cleanupWithSpan('close', this.state.pauseOnExit);
  }

  async shutdown(options?: SandboxSessionLifecycleOptions): Promise<void> {
    await this.cleanupWithSpan('shutdown', this.shouldPauseOnCleanup(options));
  }

  async delete(options?: SandboxSessionLifecycleOptions): Promise<void> {
    await this.cleanupWithSpan('cleanup', this.shouldPauseOnCleanup(options));
  }

  private cleanupAttempt(): E2BCleanup {
    if (this.cleanup?.sandbox !== this.sandbox) {
      this.cleanup = { sandbox: this.sandbox };
    }
    return this.cleanup;
  }

  private async cleanupWithSpan(
    operation: 'close' | 'cleanup' | 'shutdown',
    requestPause: boolean,
  ): Promise<void> {
    if (operation !== 'shutdown') this.workspaceClosed = true;
    // Stop PTY admission immediately, including while a restore is replacing the sandbox.
    this.ptyStops++;
    try {
      if (this.pendingWorkspace) {
        // The archive caller receives any error. Cleanup still owns the surviving sandbox.
        await this.pendingWorkspace.catch(() => {});
      }
      // Bind overlapping callers to the survivor before asynchronous span events.
      const attempt = this.cleanupAttempt();
      const preserve = requestPause && canPauseE2BSandbox(attempt.sandbox);
      await withSandboxSpan(
        operation === 'close' ? 'sandbox.stop' : 'sandbox.shutdown',
        { backend_id: 'e2b', sandbox_id: this.state.sandboxId },
        async () => {
          await this.drainPtys();
          await this.cleanupSandbox(attempt, operation, preserve);
        },
      );
    } finally {
      this.ptyStops--;
    }
  }

  private async cleanupSandbox(
    attempt: E2BCleanup,
    operation: 'close' | 'cleanup' | 'shutdown',
    preserve: boolean,
  ): Promise<void> {
    const { sandbox } = attempt;
    while (attempt.result) {
      const outcome = await attempt.result;
      if (!attempt.next || (outcome === 'paused' && preserve)) return;
      attempt = attempt.next;
    }
    if (sandbox !== this.sandbox) return;

    attempt.result = this.runCleanup(sandbox, operation, preserve);
    try {
      const outcome = await attempt.result;
      if (outcome !== 'killed' && this.cleanup === attempt) {
        // A delete still needs a kill after shutdown or pause. Give delayed
        // callers and new callers the same follow-up, even if it fails.
        attempt.next = { sandbox };
        this.cleanup = attempt.next;
      }
    } catch (error) {
      if (this.cleanup === attempt) this.cleanup = undefined;
      throw error;
    }
  }

  private async runCleanup(
    sandbox: E2BSandboxInstance,
    operation: 'close' | 'cleanup' | 'shutdown',
    preserve: boolean,
  ): Promise<'shutdown' | 'paused' | 'killed'> {
    if (operation === 'shutdown') {
      if (!preserve) await this.unmountActiveMounts();
      return 'shutdown';
    }
    if (preserve && !isRemoteSandboxSessionStateUnsafe(this.state)) {
      return this.pauseOrKillAfterPauseFailure(sandbox, operation);
    }
    await this.unmountActiveMounts();
    await sandbox.kill();
    return 'killed';
  }

  private shouldPauseOnCleanup(
    options?: SandboxSessionLifecycleOptions,
  ): boolean {
    return (
      options?.reason === 'cleanup' &&
      options.preserveOwnedSessions === true &&
      this.state.pauseOnExit
    );
  }

  private async pauseOrKillAfterPauseFailure(
    sandbox: E2BSandboxInstance,
    operation: 'close' | 'cleanup',
  ): Promise<'paused' | 'killed'> {
    try {
      await sandbox.pause!();
      return 'paused';
    } catch (pauseError) {
      try {
        await this.unmountActiveMounts();
        await sandbox.kill();
      } catch (killError) {
        throw new SandboxProviderError(
          'E2BSandboxClient failed to pause and then terminate the sandbox.',
          {
            provider: 'e2b',
            operation,
            sandboxId: sandbox.sandboxId,
            pauseCause: providerErrorMessage(pauseError),
            killCause: providerErrorMessage(killError),
          },
        );
      }
      if (this.sandbox === sandbox) {
        this.state.pauseOnExit = false;
        this.state.pauseOnExitSupported = false;
      }
      return 'killed';
    }
  }

  protected override assertExecRunAs(_runAs?: string): void {
    void _runAs;
  }

  protected override assertFilesystemRunAs(_runAs?: string): void {
    void _runAs;
  }

  protected override manifestMetadataSupport() {
    return SANDBOX_MANIFEST_METADATA_SUPPORT;
  }

  protected override manifestMaterializationOptions() {
    return {
      materializeMount: this.materializeMountEntry.bind(this),
      validateManifest: validateRcloneMountEnvironmentCredentialExposure,
    };
  }

  protected override async forceTerminateAfterFailedPrivilegedManifestTransition(): Promise<void> {
    const attempt = this.cleanupAttempt();
    // A privileged failure must not wait for pending launches before force termination.
    await this.ptyProcesses.terminateAll().catch(() => {});
    await this.cleanupSandbox(attempt, 'cleanup', false);
  }

  protected override afterManifestMutationCommitted(
    materializedManifest: Manifest,
  ): void {
    captureRcloneMountEnvironmentAuthorityForManifest(
      this.state,
      materializedManifest,
    );
  }

  protected override async runRemoteCommand(
    command: string,
    options: RemoteSandboxCommandOptions,
  ): Promise<RemoteSandboxCommandResult> {
    const result = await this.runCommandForStatus(command, {
      cwd: options.workdir,
      envs: options.environment ?? this.state.environment,
      timeoutMs:
        options.timeoutMs ??
        (options.kind === 'exec' ? this.commandTimeoutMs() : undefined),
      user: options.runAs,
    });
    return {
      status:
        options.kind === 'archive'
          ? confirmedWorkspaceExit(result.exitCode)
          : (result.exitCode ?? 1),
      stdout: result.stdout ?? '',
      stderr: [result.stderr ?? '', result.error ?? '']
        .filter((value) => value.trim().length > 0)
        .join('\n'),
    };
  }

  protected override async mkdirRemote(path: string): Promise<void> {
    await this.ensureDirectory(path);
  }

  protected override async readRemoteText(path: string): Promise<string> {
    if (this.sandbox.files.read) {
      const result = await this.sandbox.files.read(path);
      return typeof result === 'string'
        ? result
        : new TextDecoder().decode(result);
    }

    const result = await this.runRemoteCommand(`cat ${shellQuote(path)}`, {
      kind: 'path',
      workdir: this.state.manifest.root,
    });
    if (result.status !== 0) {
      throw new UserError(`Sandbox path not found: ${path}`);
    }
    return result.stdout ?? '';
  }

  protected override async readRemoteFile(path: string): Promise<Uint8Array> {
    if (this.sandbox.files.read) {
      const result = await this.sandbox.files.read(path, { format: 'bytes' });
      return typeof result === 'string'
        ? new TextEncoder().encode(result)
        : Uint8Array.from(result);
    }

    const encoded = await this.sandbox.commands.run(
      `base64 ${shellQuote(path)}`,
      {
        cwd: this.state.manifest.root,
        envs: this.state.environment,
      },
    );
    if ((encoded.exitCode ?? 1) !== 0 || !encoded.stdout) {
      throw new UserError(`Sandbox path not found: ${path}`);
    }

    return Uint8Array.from(
      Buffer.from(encoded.stdout.replace(/\s+/g, ''), 'base64'),
    );
  }

  protected override async writeRemoteFile(
    path: string,
    content: string | Uint8Array,
  ): Promise<void> {
    await this.sandbox.files.write(path, content);
  }

  protected override async deleteRemotePath(path: string): Promise<void> {
    await this.removeSandboxPath(path);
  }

  private async ensureDirectory(path: string): Promise<void> {
    if (this.sandbox.files.makeDir) {
      await this.sandbox.files.makeDir(path);
      return;
    }
    await this.sandbox.commands.run(`mkdir -p -- ${shellQuote(path)}`, {
      cwd: '/',
      envs: this.state.environment,
    });
  }

  private async removeSandboxPath(path: string): Promise<void> {
    if (this.sandbox.files.remove) {
      await this.sandbox.files.remove(path);
      return;
    }
    await this.sandbox.commands.run(`rm -f -- ${shellQuote(path)}`, {
      cwd: this.state.manifest.root,
      envs: this.state.environment,
    });
  }

  private async materializeMountEntry(
    absolutePath: string,
    entry: Mount | TypedMount,
    context: ManifestMountMaterializationContext,
  ): Promise<void> {
    if (!isE2BCloudBucketMountEntry(entry)) {
      throw new SandboxUnsupportedFeatureError(
        'E2BSandboxClient only supports E2BCloudBucketMountStrategy mount entries.',
        {
          provider: 'e2b',
          feature: 'entry.mountStrategy',
          path: absolutePath,
          mountType: entry.type,
          strategyType: entry.mountStrategy?.type,
        },
      );
    }
    const mountPath = absolutePath;
    const handle = await mountRcloneCloudBucket({
      workspaceKey: this.workspaceKey,
      providerName: 'E2BSandboxClient',
      providerId: 'e2b',
      strategyType: 'e2b_cloud_bucket',
      entry,
      mountPath,
      pattern: rclonePatternFromMountStrategy(entry.mountStrategy),
      runCommand: this.mountCommandRunner(
        context.environment ?? this.state.environment,
      ),
      writeFile: this.writeRemoteFile.bind(this),
      packageManagers: ['apt'],
      installRcloneViaScript: true,
      allowAmbientCredentials: context.allowAmbientCredentials,
      revalidateMountAuthority: context.revalidateMountAuthority,
    });
    this.activeMountPaths.set(mountPath, handle);
  }

  private async unmountActiveMounts(): Promise<void> {
    for (const mountPath of [...this.activeMountPaths.keys()].reverse()) {
      // A privileged transition can fail during pause or a previous unmount.
      if (isRemoteSandboxSessionStateUnsafe(this.state)) return;
      await unmountRcloneMount({
        providerName: 'E2BSandboxClient',
        providerId: 'e2b',
        mountPath,
        runCommand: this.mountCommandRunner(),
        handle: this.activeMountPaths.get(mountPath),
      }).catch(() => {});
      this.activeMountPaths.delete(mountPath);
    }
  }

  private mountCommandRunner(
    environment: Readonly<Record<string, string>> = this.state.environment,
  ): RemoteMountCommand {
    return async (command, options = {}) => {
      const result = await this.runCommandForStatus(command, {
        cwd: this.state.manifest.root,
        envs: environment,
        timeoutMs: options.timeoutMs,
        user: options.user,
      });
      return {
        status: confirmedWorkspaceExit(result.exitCode),
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? result.error ?? '',
      };
    };
  }

  private async runCommandForStatus(
    command: string,
    options?: E2BCommandRunOptions,
  ): Promise<E2BCommandResult> {
    try {
      return await this.sandbox.commands.run(command, options);
    } catch (error) {
      const result = commandResultFromE2BError(error);
      if (!result) {
        throw error;
      }
      return result;
    }
  }

  private commandTimeoutMs(): number | undefined {
    return typeof this.state.commandTimeoutMs === 'number'
      ? this.state.commandTimeoutMs
      : typeof this.state.timeout === 'number'
        ? Math.max(1, Math.trunc(this.state.timeout * 1000))
        : undefined;
  }
}

/**
 * @see {@link https://e2b.dev/docs | E2B docs}.
 * @see {@link https://e2b.dev/docs/sdk-reference/js-sdk/v2.8.0/sandbox | JavaScript SDK Sandbox reference}.
 * @see {@link https://e2b.dev/docs/sdk-reference/code-interpreter-js-sdk/v2.3.2/sandbox | Code Interpreter JavaScript SDK Sandbox reference}.
 */
export class E2BSandboxClient implements SandboxClient<
  E2BSandboxClientOptions,
  E2BSandboxSessionState
> {
  readonly backendId = 'e2b';
  private readonly options: E2BSandboxClientOptions;

  constructor(options: E2BSandboxClientOptions = {}) {
    this.options = options;
  }

  resolveTrustedEnvironmentForResume(
    environment: Readonly<Record<string, string>>,
    options?: E2BSandboxClientOptions,
  ): Record<string, string> {
    const resolvedOptions = { ...this.options, ...options };
    return { ...resolvedOptions.env, ...environment };
  }

  async create(
    args?: SandboxClientCreateArgs<E2BSandboxClientOptions> | Manifest,
    manifestOptions?: E2BSandboxClientOptions,
  ): Promise<E2BSandboxSession> {
    const createArgs = normalizeSandboxClientCreateArgs(args, manifestOptions);
    const archiveLimits = resolveCreateArchiveLimits(
      createArgs.archiveLimits,
      createArgs.options?.archiveLimits,
      this.options.archiveLimits,
    );
    assertCoreSnapshotUnsupported('E2BSandboxClient', createArgs.snapshot);
    const manifest = createArgs.manifest;
    return await withSandboxSpan(
      'sandbox.start',
      {
        backend_id: this.backendId,
      },
      async () => {
        const resolvedOptions = {
          ...this.options,
          ...createArgs.options,
        };
        validateOptions(resolvedOptions);
        assertSandboxManifestMetadataSupported(
          'E2BSandboxClient',
          manifest,
          SANDBOX_MANIFEST_METADATA_SUPPORT,
        );
        const Sandbox = await loadE2BSandboxClass(
          resolvedOptions.sandboxType ?? 'e2b',
        );
        const environment = await materializeEnvironment(
          manifest,
          resolvedOptions.env,
        );
        validateRcloneMountEnvironmentCredentialExposure(manifest, environment);
        const sandbox = await createSandboxInstance(
          Sandbox,
          resolvedOptions,
          environment,
        );

        const session = new E2BSandboxSession({
          sandbox,
          concurrencyLimits: createArgs.concurrencyLimits,
          archiveLimits,
          state: {
            manifest,
            sandboxId: sandbox.sandboxId,
            template: resolvedOptions.template,
            sandboxType: resolvedOptions.sandboxType ?? 'e2b',
            timeout: resolvedOptions.timeout,
            commandTimeoutMs: resolvedOptions.commandTimeoutMs,
            requestTimeoutMs: resolvedOptions.requestTimeoutMs,
            connectionTimeoutMs: resolvedOptions.connectionTimeoutMs,
            onTimeout: resolveE2BOnTimeout(resolvedOptions),
            timeoutAction: resolvedOptions.timeoutAction,
            autoResume: resolvedOptions.autoResume,
            metadata: resolvedOptions.metadata,
            secure: resolvedOptions.secure,
            allowInternetAccess: resolvedOptions.allowInternetAccess,
            configuredExposedPorts: resolvedOptions.exposedPorts,
            workspacePersistence: resolvedOptions.workspacePersistence,
            mcp: resolvedOptions.mcp,
            pauseOnExit: resolvedOptions.pauseOnExit ?? false,
            environment,
          },
        });

        try {
          await session.prepareWorkspaceRoot();
          await session.applyManifest(manifest);
        } catch (error) {
          session.state.pauseOnExit = false;
          await closeRemoteSessionOnManifestError('E2B', session, error);
        }
        return session;
      },
    );
  }

  async serializeSessionState(
    state: E2BSandboxSessionState,
  ): Promise<Record<string, unknown>> {
    return serializeRemoteSandboxSessionState(state);
  }

  canPersistOwnedSessionState(state: E2BSandboxSessionState): boolean {
    return (
      !isRemoteSandboxSessionStateUnsafe(state) &&
      state.pauseOnExit &&
      state.pauseOnExitSupported === true
    );
  }

  async canReusePreservedOwnedSession(
    state: E2BSandboxSessionState,
    options: SandboxPreservedSessionReuseOptions<E2BSandboxClientOptions> = {},
  ): Promise<boolean> {
    if (isRemoteSandboxSessionStateUnsafe(state) || !options.trustedManifest) {
      return false;
    }
    const trustedEnvironment = await materializeEnvironment(
      options.trustedManifest,
      { ...this.options, ...options.clientOptions }.env,
    );
    validateRcloneMountEnvironmentCredentialExposure(
      options.trustedManifest,
      trustedEnvironment,
    );
    return rcloneMountEnvironmentAuthorityMatches(
      state,
      options.trustedManifest,
      trustedEnvironment,
    );
  }

  async deserializeSessionState(
    state: Record<string, unknown>,
  ): Promise<E2BSandboxSessionState> {
    const baseState = await rehydrateRemoteSandboxSessionStateValues(
      state,
      this.options.env,
    );
    return {
      ...state,
      ...baseState,
      sandboxId: readString(state, 'sandboxId'),
      template: readOptionalString(state, 'template'),
      sandboxType:
        state.sandboxType === 'e2b_code_interpreter'
          ? 'e2b_code_interpreter'
          : 'e2b',
      timeout: readOptionalNumber(state, 'timeout'),
      commandTimeoutMs: readOptionalNumber(state, 'commandTimeoutMs'),
      requestTimeoutMs: readOptionalNumber(state, 'requestTimeoutMs'),
      connectionTimeoutMs: readOptionalNumber(state, 'connectionTimeoutMs'),
      onTimeout: readOptionalE2BTimeoutAction(
        readOptionalString(state, 'onTimeout') ??
          readOptionalString(state, 'timeoutAction'),
      ),
      timeoutAction: readOptionalE2BTimeoutAction(
        readOptionalString(state, 'timeoutAction'),
      ),
      autoResume: readOptionalBoolean(state, 'autoResume'),
      metadata: readOptionalStringRecord(state.metadata),
      secure: readOptionalBoolean(state, 'secure'),
      allowInternetAccess: readOptionalBoolean(state, 'allowInternetAccess'),
      configuredExposedPorts: readOptionalNumberArray(
        state.configuredExposedPorts,
      ),
      workspacePersistence: readE2BWorkspacePersistence(
        state.workspacePersistence,
      ),
      mcp: readOptionalRecord(state.mcp),
      pauseOnExit: Boolean(state.pauseOnExit),
      pauseOnExitSupported:
        readOptionalBoolean(state, 'pauseOnExitSupported') ?? false,
    };
  }

  async resume(state: E2BSandboxSessionState): Promise<E2BSandboxSession> {
    assertRemoteSandboxSessionStateCanResume(state);
    const Sandbox = await loadE2BSandboxClass(state.sandboxType);
    const connect = Sandbox.connect ?? Sandbox.resume;
    if (connect) {
      try {
        const sandbox = await connect.call(
          Sandbox,
          state.sandboxId,
          e2bReconnectOptions(state),
        );
        return new E2BSandboxSession({
          state,
          sandbox,
          archiveLimits: this.options.archiveLimits,
        });
      } catch (error) {
        assertResumeRecreateAllowed(error, {
          providerName: 'E2BSandboxClient',
          provider: 'e2b',
          details: { sandboxId: state.sandboxId },
        });
        // Fall through to recreate from serialized state.
      }
    }

    const manifest = state.manifest;
    const session = await this.create(
      manifestWithMaterializedEnvironmentReferences(
        manifest,
        state.environment,
      ),
      {
        ...stateToCreateOptions(state),
        env: state.environment,
      },
    );
    session.state.manifest = manifest;
    return session;
  }
}

function validateOptions(options: E2BSandboxClientOptions): void {
  readE2BWorkspacePersistence(options.workspacePersistence);
  resolveE2BOnTimeout(options);
}

function resolveE2BOnTimeout(
  options: Pick<E2BSandboxClientOptions, 'onTimeout' | 'timeoutAction'>,
): E2BTimeoutAction | undefined {
  return readOptionalE2BTimeoutAction(
    options.onTimeout ?? options.timeoutAction,
  );
}

function readOptionalE2BTimeoutAction(
  value: unknown,
): E2BTimeoutAction | undefined {
  if (value === undefined || value === 'pause' || value === 'kill') {
    return value;
  }

  throw new SandboxUnsupportedFeatureError(
    'E2BSandboxClient onTimeout must be "pause" or "kill".',
    {
      provider: 'E2BSandboxClient',
      feature: 'onTimeout',
      onTimeout: value,
    },
  );
}

function readE2BWorkspacePersistence(
  value: unknown,
): E2BWorkspacePersistence | undefined {
  if (
    value === undefined ||
    value === true ||
    value === 'tar' ||
    value === 'snapshot'
  ) {
    return value;
  }

  throw new SandboxUnsupportedFeatureError(
    'E2BSandboxClient workspacePersistence must be true, "tar", or "snapshot".',
    {
      provider: 'E2BSandboxClient',
      feature: 'workspacePersistence',
      workspacePersistence: value,
    },
  );
}

function stateToCreateOptions(
  state: E2BSandboxSessionState,
): E2BSandboxClientOptions {
  return {
    sandboxType: state.sandboxType,
    template: state.template,
    timeout: state.timeout,
    commandTimeoutMs: state.commandTimeoutMs,
    requestTimeoutMs: state.requestTimeoutMs,
    connectionTimeoutMs: state.connectionTimeoutMs,
    onTimeout: state.onTimeout,
    timeoutAction: state.timeoutAction,
    autoResume: state.autoResume,
    metadata: state.metadata,
    secure: state.secure,
    allowInternetAccess: state.allowInternetAccess,
    exposedPorts: state.configuredExposedPorts,
    workspacePersistence: state.workspacePersistence,
    mcp: state.mcp,
    pauseOnExit: state.pauseOnExit,
  };
}

function e2bReconnectOptions(
  state: E2BSandboxSessionState,
): Record<string, unknown> | undefined {
  const options: Record<string, unknown> = {};
  if (state.timeout !== undefined) {
    options.timeoutMs = Math.max(1, Math.trunc(state.timeout * 1000));
  }
  if (state.requestTimeoutMs !== undefined) {
    options.requestTimeoutMs = state.requestTimeoutMs;
  }
  if (state.connectionTimeoutMs !== undefined) {
    options.connectionTimeoutMs = state.connectionTimeoutMs;
  }
  return Object.keys(options).length > 0 ? options : undefined;
}

function canPauseE2BSandbox(
  sandbox: E2BSandboxInstance,
): sandbox is E2BSandboxInstance & { pause: () => Promise<boolean> } {
  return typeof sandbox.pause === 'function';
}

async function loadE2BSandboxClass(
  sandboxType: E2BSandboxType,
): Promise<E2BSandboxClass> {
  const moduleName =
    sandboxType === 'e2b_code_interpreter' ? '@e2b/code-interpreter' : 'e2b';

  try {
    const Sandbox =
      sandboxType === 'e2b_code_interpreter'
        ? (await import('@e2b/code-interpreter')).Sandbox
        : (await import('e2b')).Sandbox;
    if (!Sandbox) {
      throw new Error(`Missing Sandbox export from ${moduleName}.`);
    }
    return adaptE2BSandboxClass(Sandbox);
  } catch (error) {
    throw new UserError(
      `E2B sandbox support requires the optional \`${moduleName}\` package. Install it before using E2B-backed sandbox examples. ${(error as Error).message}`,
    );
  }
}

function adaptE2BSandboxClass(
  Sandbox:
    | typeof import('e2b').Sandbox
    | typeof import('@e2b/code-interpreter').Sandbox,
): E2BSandboxClass {
  const sdkSandbox = Sandbox as typeof Sandbox & {
    connect?: E2BSandboxClass['connect'];
    resume?: E2BSandboxClass['resume'];
  };
  const adapted: E2BSandboxClass = {
    create: Sandbox.create.bind(Sandbox) as E2BSandboxClass['create'],
  };
  if (typeof sdkSandbox.connect === 'function') {
    adapted.connect = sdkSandbox.connect.bind(Sandbox);
  }
  if (typeof sdkSandbox.resume === 'function') {
    adapted.resume = sdkSandbox.resume.bind(Sandbox);
  }
  return adapted;
}

async function createSandboxInstance(
  Sandbox: E2BSandboxClass,
  options: E2BSandboxClientOptions,
  environment: Record<string, string>,
): Promise<E2BSandboxInstance> {
  const createOptions: Record<string, unknown> = {};
  if (typeof options.timeout === 'number') {
    createOptions.timeoutMs = Math.max(1, Math.trunc(options.timeout * 1000));
  }
  const onTimeout = resolveE2BOnTimeout(options);
  const lifecycle: Record<string, unknown> = {};
  if (onTimeout !== undefined) {
    lifecycle.onTimeout = onTimeout;
  }
  if (options.autoResume !== undefined && onTimeout === 'pause') {
    lifecycle.autoResume = options.autoResume;
  }
  if (Object.keys(lifecycle).length > 0) {
    createOptions.lifecycle = lifecycle;
  }
  for (const key of [
    'commandTimeoutMs',
    'requestTimeoutMs',
    'connectionTimeoutMs',
    'metadata',
    'secure',
    'allowInternetAccess',
    'mcp',
  ] as const) {
    if (options[key] !== undefined) {
      createOptions[key] = options[key];
    }
  }
  if (options.exposedPorts?.length) {
    createOptions.network = {
      allowPublicTraffic: true,
    };
  }
  if (Object.keys(environment).length > 0) {
    createOptions.envs = environment;
  }

  if (options.template) {
    return await withProviderError(
      'E2BSandboxClient',
      'e2b',
      'create sandbox',
      async () => await Sandbox.create(options.template, createOptions),
      { template: options.template },
    );
  }

  if (Object.keys(createOptions).length > 0) {
    return await withProviderError(
      'E2BSandboxClient',
      'e2b',
      'create sandbox',
      async () => await Sandbox.create(createOptions),
    );
  }

  return await withProviderError(
    'E2BSandboxClient',
    'e2b',
    'create sandbox',
    async () => await Sandbox.create(),
  );
}

function commandResultFromE2BError(
  error: unknown,
): E2BCommandResult | undefined {
  return commandResultFromE2BErrorValue(error, new Set<unknown>());
}

function commandResultFromE2BErrorValue(
  value: unknown,
  seen: Set<unknown>,
): E2BCommandResult | undefined {
  if (!isRecord(value) || seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  const directResult = commandResultFromRecord(value);
  if (directResult) {
    return directResult;
  }

  for (const key of ['result', 'context', 'data', 'details', 'cause']) {
    const nestedResult = commandResultFromE2BErrorValue(value[key], seen);
    if (nestedResult) {
      return nestedResult;
    }
  }

  return undefined;
}

function commandResultFromRecord(
  value: Record<string, unknown>,
): E2BCommandResult | undefined {
  const exitCode =
    typeof value.exitCode === 'number' ? value.exitCode : undefined;
  const stdout = typeof value.stdout === 'string' ? value.stdout : undefined;
  const stderr =
    typeof value.stderr === 'string'
      ? value.stderr
      : typeof value.error === 'string'
        ? value.error
        : exitCode !== undefined && typeof value.message === 'string'
          ? value.message
          : undefined;
  if (exitCode === undefined && stdout === undefined && stderr === undefined) {
    return undefined;
  }

  return {
    exitCode,
    stdout,
    stderr,
  };
}

function exitCodeFromE2BResult(value: unknown): number | null | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return typeof value.exitCode === 'number' ? value.exitCode : undefined;
}
