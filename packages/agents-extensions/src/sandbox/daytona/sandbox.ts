import {
  withWorkspaceAccess,
  confirmedWorkspaceExit,
} from '../shared/workspaceAccess';
import { UserError, type ToolOutputImage } from '@openai/agents-core';
import {
  cloneManifest,
  Manifest,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
  normalizeSandboxClientCreateArgs,
  type SandboxClient,
  type SandboxClientCreateArgs,
  type SandboxClientOptions,
  type SandboxClientResumeOptions,
  type SandboxPreservedSessionReuseOptions,
  type SandboxArchiveLimits,
  type SandboxConcurrencyLimits,
  type ExposedPortEndpoint,
  type ExecCommandArgs,
  type MaterializeEntryArgs,
  type Mount,
  type ReadFileArgs,
  type SandboxSession,
  type SandboxSessionState,
  type TypedMount,
  type ViewImageArgs,
  type WriteStdinArgs,
  type WorkspaceArchiveData,
  type WorkspaceArchiveOptions,
  validateSandboxArchiveLimits,
} from '@openai/agents-core/sandbox';
import {
  assertExistingMountTopologyPreserved,
  assertLiveMountCredentialAuthorityMatches,
  captureLiveMountCredentialAuthority,
  copyManifestMountCredentialExposurePolicy,
  copyValidatedMountEffectivePaths,
  manifestHasInContainerMounts,
  validateMountCredentialBoundaries,
  withExclusiveSandboxManifestMutation,
  withExclusiveSandboxStateInspection,
} from '@openai/agents-core/sandbox/internal';
import {
  appendPtyOutput,
  assertCoreSnapshotUnsupported,
  assertRemoteSandboxSessionStateCanResume,
  assertRemoteSandboxSessionStateUsable,
  assertTarWorkspacePersistence,
  createPtyProcessEntry,
  imageOutputFromBytes,
  RemoteSandboxEditor,
  assertSandboxEntryMetadataSupported,
  assertSandboxManifestMetadataSupported,
  MOUNT_MANIFEST_METADATA_SUPPORT,
  closeRemoteSessionOnManifestError,
  resolveCreateArchiveLimits,
  cloneManifestWithRoot,
  createRunAsRemoteEditor,
  rehydrateRemoteSandboxSessionStateValues,
  isRemoteSandboxSessionStateUnsafe,
  markRemoteSandboxSessionStateUnsafe,
  elapsedSeconds,
  formatExecResponse,
  formatPtyExecUpdate,
  hydrateRemoteWorkspaceTar,
  assertResumeRecreateAllowed,
  materializeEnvironment,
  manifestContainsLocalSource,
  mergeManifestEntryDelta,
  manifestMaterializationOptionsWithRunAs,
  persistRemoteWorkspaceTar,
  probeRemoteSandboxPathExists,
  probeRemoteSandboxDirectoryExists,
  assertConfiguredExposedPort,
  getCachedExposedPortEndpoint,
  parseExposedPortEndpoint,
  recordResolvedExposedPortEndpoint,
  resolveSandboxAbsolutePath,
  resolveRemoteSandboxEffectivePath,
  resolveSandboxRelativePath,
  resolveSandboxWorkdir,
  posixDirname,
  shellQuote,
  sandboxUserShellCommand,
  shellCommandForPty,
  serializeRemoteSandboxSessionState,
  truncateOutput,
  validateRemoteSandboxPathForManifest,
  watchPtyOutput,
  readOptionalNumber,
  readOptionalNumberArray,
  readOptionalRecord,
  readOptionalString,
  readString,
  withProviderError,
  withSandboxSpan,
  writePtyStdin,
  PtyProcessRegistry,
  type RemoteManifestWriter,
  type ManifestMountMaterializationContext,
  readRunAsRemoteFile,
  type RemoteSandboxPathOptions,
  type RemoteSandboxPathResolver,
  runAsRemotePathExists,
  runAsRemoteDirectoryExists,
} from '../shared';
import {
  assertRcloneMountEnvironmentAuthorityMatches,
  captureRcloneMountEnvironmentAuthorityForManifest,
  mountRcloneCloudBucket,
  rcloneMountEnvironmentAuthorityMatches,
  rclonePatternFromMountStrategy,
  validateRcloneMountEnvironmentCredentialExposure,
  unmountRcloneMount,
  type RemoteMountCommand,
  type RcloneMountHandle,
} from '../shared/inContainerMounts';
import { isDaytonaCloudBucketMountEntry } from './mounts';
import {
  applyLocalSourceManifestEntryToState,
  applyLocalSourceManifestToState,
  materializeLocalSourceManifest,
} from '../shared/localSources';
import {
  prepareManifestMounts,
  prepareMaterializedManifestTransition,
} from '../shared/manifest';

const DEFAULT_WORKSPACE_ROOT = '/home/daytona/workspace';
const DEFAULT_EXPOSED_PORT_URL_TTL_S = 60;
const DAYTONA_DELETE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

type DaytonaClientLike = {
  create(
    params?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<DaytonaSandboxLike>;
  get(idOrName: string): Promise<DaytonaSandboxLike>;
};

type DaytonaSandboxLike = {
  id: string;
  start(timeout?: number): Promise<void>;
  stop(timeout?: number, force?: boolean): Promise<void>;
  delete(timeout?: number): Promise<void>;
  fs: {
    createFolder(path: string, mode: string): Promise<void>;
    uploadFile(
      source: Buffer | string,
      remotePath: string,
      timeout?: number,
    ): Promise<void>;
    downloadFile(remotePath: string, timeout?: number): Promise<Buffer>;
    deleteFile(path: string, recursive?: boolean): Promise<void>;
  };
  process: {
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number,
    ): Promise<DaytonaExecuteResponse>;
    createPty?(options?: {
      id?: string;
      cwd?: string;
      envs?: Record<string, string>;
      cols?: number;
      rows?: number;
      onData?: (data: Uint8Array | string) => void | Promise<void>;
    }): Promise<DaytonaPtyHandle>;
    killPtySession?(id: string): Promise<void>;
  };
  getSignedPreviewUrl?(
    port: number,
    expiresInSeconds?: number,
  ): Promise<DaytonaPreviewUrlLike>;
};

type DaytonaExecuteResponse = {
  exitCode: number;
  result: string;
  artifacts?: {
    stdout?: string;
  };
};

type DaytonaPreviewUrlLike = string | { url?: string };

type DaytonaPtyHandle = {
  sessionId?: string;
  waitForConnection?(): Promise<void>;
  sendInput?(data: string | Uint8Array): Promise<void>;
  wait?(): Promise<{ exitCode?: number; error?: string }>;
  kill?(): Promise<void>;
  disconnect?(): Promise<void>;
  exitCode?: number;
  error?: string;
};

export interface DaytonaSandboxClientOptions extends SandboxClientOptions {
  image?: string;
  resources?: Record<string, unknown>;
  env?: Record<string, string>;
  pauseOnExit?: boolean;
  createTimeoutSec?: number;
  startTimeoutSec?: number;
  timeoutSec?: number;
  sandboxSnapshotName?: string;
  exposedPorts?: number[];
  exposedPortUrlTtlS?: number;
  name?: string;
  autoStopInterval?: number;
  apiKey?: string;
  apiUrl?: string;
  target?: string;
  archiveLimits?: SandboxArchiveLimits | null;
}

export interface DaytonaSandboxSessionState extends SandboxSessionState {
  sandboxId: string;
  image?: string;
  resources?: Record<string, unknown>;
  pauseOnExit: boolean;
  createTimeoutSec?: number;
  startTimeoutSec?: number;
  timeoutSec?: number;
  sandboxSnapshotName?: string;
  configuredExposedPorts?: number[];
  exposedPortUrlTtlS?: number;
  name?: string;
  autoStopInterval?: number;
  environment: Record<string, string>;
  apiKey?: string;
  apiUrl?: string;
  target?: string;
}

export class DaytonaSandboxSession implements SandboxSession<DaytonaSandboxSessionState> {
  readonly state: DaytonaSandboxSessionState;
  private readonly sandbox: DaytonaSandboxLike;
  private readonly ptyProcesses = new PtyProcessRegistry();
  private readonly remotePathResolver: RemoteSandboxPathResolver = async (
    path,
    options,
  ) => await this.resolveRemotePath(path, options);
  private readonly activeMountPaths = new Map<string, RcloneMountHandle>();
  private readonly concurrencyLimits?: SandboxConcurrencyLimits;
  private archiveLimits?: SandboxArchiveLimits | null;
  private stopPromise?: Promise<void>;
  private deletePromise?: Promise<void>;

  constructor(args: {
    state: DaytonaSandboxSessionState;
    sandbox: DaytonaSandboxLike;
    concurrencyLimits?: SandboxConcurrencyLimits;
    archiveLimits?: SandboxArchiveLimits | null;
  }) {
    this.state = args.state;
    this.sandbox = args.sandbox;
    this.concurrencyLimits = args.concurrencyLimits;
    this.setArchiveLimits(args.archiveLimits);
    captureRcloneMountEnvironmentAuthorityForManifest(this.state);
  }

  setArchiveLimits(limits?: SandboxArchiveLimits | null): void {
    validateSandboxArchiveLimits(limits);
    this.archiveLimits = limits;
  }

  createEditor(runAs?: string): RemoteSandboxEditor {
    this.assertSessionUsable();
    if (runAs) {
      return createRunAsRemoteEditor({
        providerName: 'DaytonaSandboxClient',
        providerId: 'daytona',
        runAs,
        resolvePath: this.remotePathResolver,
        runCommand: this.runAsCommandRunner.bind(this),
        writer: this.writer(),
      });
    }
    return new RemoteSandboxEditor({
      resolvePath: this.remotePathResolver,
      pathExists: async (path) => await this.pathExists(path),
      mkdir: async (path) => {
        await this.mkdirEditorPath(path);
      },
      readText: async (path) => {
        return await this.readEditorText(path);
      },
      writeText: async (path, content) => {
        await this.writeEditorText(path, content);
      },
      deletePath: async (path) => {
        await this.deleteEditorPath(path);
      },
    });
  }

  supportsPty(): boolean {
    return typeof this.sandbox.process.createPty === 'function';
  }

  async execCommand(args: ExecCommandArgs): Promise<string> {
    this.assertSessionUsable();
    if (args.tty) {
      return await this.execPtyCommand(args);
    }

    const start = Date.now();
    const result = await this.sandbox.process.executeCommand(
      commandForDaytonaUser(args.cmd, args.runAs),
      resolveSandboxWorkdir(this.state.manifest.root, args.workdir),
      this.state.environment,
    );
    const combinedOutput = result.artifacts?.stdout ?? result.result ?? '';
    const output = truncateOutput(combinedOutput, args.maxOutputTokens);

    return formatExecResponse({
      output: output.text,
      wallTimeSeconds: elapsedSeconds(start),
      exitCode: result.exitCode,
      originalTokenCount: output.originalTokenCount,
    });
  }

  async writeStdin(args: WriteStdinArgs): Promise<string> {
    this.assertSessionUsable();
    return await writePtyStdin({
      providerName: 'DaytonaSandboxClient',
      registry: this.ptyProcesses,
      sessionId: args.sessionId,
      chars: args.chars,
      yieldTimeMs: args.yieldTimeMs,
      maxOutputTokens: args.maxOutputTokens,
    });
  }

  private async execPtyCommand(args: ExecCommandArgs): Promise<string> {
    if (!this.sandbox.process.createPty) {
      throw new SandboxUnsupportedFeatureError(
        'DaytonaSandboxClient tty=true requires Daytona SDK PTY support.',
        {
          provider: 'daytona',
          feature: 'tty',
        },
      );
    }

    const start = Date.now();
    const command = shellCommandForPty(args);
    const entry = createPtyProcessEntry({ tty: true });
    const providerSessionId = `sandbox-${Math.random().toString(16).slice(2, 14)}`;
    const handle = await this.sandbox.process.createPty({
      id: providerSessionId,
      cwd: resolveSandboxWorkdir(this.state.manifest.root, args.workdir),
      envs: this.state.environment,
      cols: 80,
      rows: 24,
      onData: (data: Uint8Array | string) => appendPtyOutput(entry, data),
    });
    try {
      if (handle.waitForConnection) {
        await handle.waitForConnection();
      }

      if (!handle.sendInput) {
        throw new SandboxUnsupportedFeatureError(
          'DaytonaSandboxClient tty=true requires Daytona SDK PTY stdin support.',
          {
            provider: 'daytona',
            feature: 'tty.stdin',
          },
        );
      }
      if (!handle.wait) {
        throw new SandboxUnsupportedFeatureError(
          'DaytonaSandboxClient tty=true requires Daytona SDK PTY wait support.',
          {
            provider: 'daytona',
            feature: 'tty.wait',
          },
        );
      }
    } catch (error) {
      await this.terminatePtyHandle(handle, providerSessionId);
      throw error;
    }
    const waitForExit = handle.wait.bind(handle);
    entry.sendInput = async (chars) => {
      await handle.sendInput!(chars);
    };
    entry.terminate = async () => {
      if (handle.kill) {
        await handle.kill();
      } else {
        await this.sandbox.process.killPtySession?.(
          handle.sessionId ?? providerSessionId,
        );
      }
      await handle.disconnect?.();
    };
    const { sessionId, pruned } = this.ptyProcesses.register(entry);
    if (pruned) {
      await pruned.terminate?.().catch(() => {});
    }
    watchPtyOutput(
      entry,
      async () => await waitForExit(),
      (result, error) =>
        exitCodeFromDaytonaResult(result) ??
        exitCodeFromDaytonaResult(error) ??
        exitCodeFromDaytonaResult(handle),
    );
    await entry.sendInput(`${commandForDaytonaUser(command, args.runAs)}\n`);

    return await formatPtyExecUpdate({
      registry: this.ptyProcesses,
      sessionId,
      entry,
      startTime: start,
      yieldTimeMs: args.yieldTimeMs,
      maxOutputTokens: args.maxOutputTokens,
    });
  }

  private async terminatePtyHandle(
    handle: DaytonaPtyHandle,
    providerSessionId: string,
  ): Promise<void> {
    if (handle.kill) {
      try {
        await handle.kill();
      } catch {
        // Ignore best-effort PTY cleanup failures.
      }
    } else {
      try {
        await this.sandbox.process.killPtySession?.(
          handle.sessionId ?? providerSessionId,
        );
      } catch {
        // Ignore best-effort PTY cleanup failures.
      }
    }
    try {
      await handle.disconnect?.();
    } catch {
      // Ignore best-effort PTY cleanup failures.
    }
  }

  async viewImage(args: ViewImageArgs): Promise<ToolOutputImage> {
    this.assertSessionUsable();
    const bytes = args.runAs
      ? await readRunAsRemoteFile({
          providerName: 'DaytonaSandboxClient',
          providerId: 'daytona',
          path: await this.resolveRemotePath(args.path),
          runAs: args.runAs,
          runCommand: this.runAsCommandRunner.bind(this),
        })
      : await this.readFileBytes(args.path);
    return imageOutputFromBytes(args.path, bytes);
  }

  async readFile(args: ReadFileArgs): Promise<Uint8Array> {
    this.assertSessionUsable();
    const bytes = args.runAs
      ? await readRunAsRemoteFile({
          providerName: 'DaytonaSandboxClient',
          providerId: 'daytona',
          path: await this.resolveRemotePath(args.path),
          runAs: args.runAs,
          runCommand: this.runAsCommandRunner.bind(this),
        })
      : await this.readFileBytes(args.path);
    if (typeof args.maxBytes === 'number' && bytes.byteLength > args.maxBytes) {
      return bytes.subarray(0, args.maxBytes);
    }
    return bytes;
  }

  async pathExists(path: string, runAs?: string): Promise<boolean> {
    this.assertSessionUsable();
    const absolutePath = await this.resolveRemotePath(path);
    if (!runAs) {
      return await probeRemoteSandboxPathExists({
        providerName: 'DaytonaSandboxClient',
        providerId: 'daytona',
        path: absolutePath,
        runCommand: async (command) => {
          const result = await this.sandbox.process.executeCommand(
            command,
            this.state.manifest.root,
            this.state.environment,
            5,
          );
          return {
            status: result.exitCode,
            stderr: result.exitCode === 0 ? '' : result.result,
          };
        },
      });
    }
    return await runAsRemotePathExists(
      absolutePath,
      runAs,
      this.runAsCommandRunner.bind(this),
      {
        providerName: 'DaytonaSandboxClient',
        providerId: 'daytona',
      },
    );
  }

  async directoryExists(path: string, runAs?: string): Promise<boolean> {
    this.assertSessionUsable();
    const absolutePath = await this.resolveRemotePath(path);
    if (!runAs) {
      return await probeRemoteSandboxDirectoryExists({
        providerName: 'DaytonaSandboxClient',
        providerId: 'daytona',
        path: absolutePath,
        runCommand: async (command) => {
          const result = await this.sandbox.process.executeCommand(
            command,
            this.state.manifest.root,
            this.state.environment,
            5,
          );
          return {
            status: result.exitCode,
            stderr: result.exitCode === 0 ? '' : result.result,
          };
        },
      });
    }
    return await runAsRemoteDirectoryExists(
      absolutePath,
      runAs,
      this.runAsCommandRunner.bind(this),
      {
        providerName: 'DaytonaSandboxClient',
        providerId: 'daytona',
      },
    );
  }

  async running(): Promise<boolean> {
    if (isRemoteSandboxSessionStateUnsafe(this.state)) {
      return false;
    }
    try {
      const result = await this.sandbox.process.executeCommand(
        'true',
        this.state.manifest.root,
        this.state.environment,
        5,
      );
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  async resolveExposedPort(port: number): Promise<ExposedPortEndpoint> {
    this.assertSessionUsable();
    const requestedPort = assertConfiguredExposedPort({
      providerName: 'DaytonaSandboxClient',
      port,
      configuredPorts: this.state.configuredExposedPorts,
    });
    const cached = getUsableDaytonaCachedExposedPortEndpoint(
      this.state,
      requestedPort,
    );
    if (cached) {
      return cached;
    }

    const preview = await this.createSignedPreviewUrl(requestedPort);
    const url = typeof preview === 'string' ? preview : preview.url;
    if (typeof url !== 'string') {
      throw new SandboxProviderError(
        'DaytonaSandboxClient exposed port preview did not include a URL.',
        {
          provider: 'daytona',
          port: requestedPort,
        },
      );
    }

    return recordResolvedExposedPortEndpoint(
      this.state,
      requestedPort,
      withDaytonaPreviewExpiration(
        parseExposedPortEndpoint(url, {
          providerName: 'DaytonaSandboxClient',
          source: 'preview URL',
        }),
        this.state.exposedPortUrlTtlS,
      ),
    );
  }

  async materializeEntry(args: MaterializeEntryArgs): Promise<void> {
    const entry = structuredClone(args.entry);
    return await withExclusiveSandboxManifestMutation(this.state, async () =>
      withWorkspaceAccess(this.workspaceKey, 'manifest', () =>
        this.materializeEntryExclusive({ ...args, entry }),
      ),
    );
  }

  private async materializeEntryExclusive(
    args: MaterializeEntryArgs,
  ): Promise<void> {
    this.assertSessionUsable();
    assertSandboxEntryMetadataSupported(
      'DaytonaSandboxClient',
      args.path,
      args.entry,
      MOUNT_MANIFEST_METADATA_SUPPORT,
    );
    const options = this.manifestMaterializationOptions(args.runAs);
    const logicalPath = resolveSandboxRelativePath(
      this.state.manifest.root,
      args.path,
    );
    const nextManifest = mergeManifestEntryDelta(
      this.state.manifest,
      logicalPath,
      args.entry,
    );
    assertExistingMountTopologyPreserved(this.state.manifest, nextManifest);
    validateRcloneMountEnvironmentCredentialExposure(
      nextManifest,
      this.state.environment,
    );
    const privilegedTransition = manifestHasInContainerMounts(
      new Manifest({ entries: { [logicalPath]: args.entry } }),
    );
    const entryManifest = new Manifest({
      root: this.state.manifest.root,
      entries: { [logicalPath]: args.entry },
    });
    copyManifestMountCredentialExposurePolicy(entryManifest, nextManifest);
    options.preparedMounts = await prepareManifestMounts(
      entryManifest,
      this.remotePathResolver,
      {
        credentialBoundaryManifest: nextManifest,
        environment: this.state.environment,
        resolveCredentialPath: options.resolveCredentialPath,
      },
    );
    let providerEffectsMayHaveStarted = false;
    try {
      providerEffectsMayHaveStarted = true;
      await applyLocalSourceManifestEntryToState(
        this.state,
        args.path,
        args.entry,
        'daytona',
        this.writer(),
        this.remotePathResolver,
        options,
      );
    } catch (error) {
      if (privilegedTransition && providerEffectsMayHaveStarted) {
        await this.invalidateAfterFailedPrivilegedManifestTransition();
      }
      throw error;
    }
    captureRcloneMountEnvironmentAuthorityForManifest(
      this.state,
      new Manifest({
        root: this.state.manifest.root,
        entries: { [logicalPath]: args.entry },
      }),
    );
  }

  async applyManifest(manifest: Manifest, runAs?: string): Promise<void> {
    const manifestSnapshot = cloneManifest(manifest);
    return await withExclusiveSandboxManifestMutation(this.state, async () =>
      withWorkspaceAccess(this.workspaceKey, 'manifest', () =>
        this.applyManifestExclusive(manifestSnapshot, runAs),
      ),
    );
  }

  private async applyManifestExclusive(
    manifest: Manifest,
    runAs?: string,
  ): Promise<void> {
    this.assertSessionUsable();
    const resolvedManifest = resolveManifestRoot(manifest);
    if (resolvedManifest.root !== this.state.manifest.root) {
      throw new UserError(
        'DaytonaSandboxClient cannot apply a manifest with a different root than the active session. Create or resume a session with the desired root instead.',
      );
    }
    assertSandboxManifestMetadataSupported(
      'DaytonaSandboxClient',
      resolvedManifest,
      MOUNT_MANIFEST_METADATA_SUPPORT,
    );
    const options = this.manifestMaterializationOptions(runAs);
    const preparedTransition = await prepareMaterializedManifestTransition(
      this.state,
      resolvedManifest,
      options,
      this.remotePathResolver,
    );
    let providerEffectsMayHaveStarted = false;
    try {
      providerEffectsMayHaveStarted = true;
      await applyLocalSourceManifestToState(
        this.state,
        resolvedManifest,
        'daytona',
        this.writer(),
        this.remotePathResolver,
        options,
        preparedTransition,
      );
    } catch (error) {
      if (
        manifestHasInContainerMounts(resolvedManifest) &&
        providerEffectsMayHaveStarted
      ) {
        await this.invalidateAfterFailedPrivilegedManifestTransition();
      }
      throw error;
    }
    captureRcloneMountEnvironmentAuthorityForManifest(
      this.state,
      resolvedManifest,
    );
  }

  async materializeInitialManifest(manifest: Manifest): Promise<void> {
    const manifestSnapshot = cloneManifest(manifest);
    await withExclusiveSandboxManifestMutation(this.state, () =>
      withWorkspaceAccess(this.workspaceKey, 'manifest', async () => {
        assertLiveMountCredentialAuthorityMatches(
          this.state.manifest,
          manifestSnapshot,
        );
        assertRcloneMountEnvironmentAuthorityMatches(
          this.state,
          manifestSnapshot,
          this.state.environment,
        );
        validateMountCredentialBoundaries(manifestSnapshot);
        validateRcloneMountEnvironmentCredentialExposure(
          manifestSnapshot,
          this.state.environment,
        );
        try {
          await materializeLocalSourceManifest(
            this.writer(),
            manifestSnapshot,
            'daytona',
            this.remotePathResolver,
            this.manifestMaterializationOptions(),
          );
        } catch (error) {
          if (manifestHasInContainerMounts(manifestSnapshot)) {
            await this.invalidateAfterFailedPrivilegedManifestTransition();
          }
          throw error;
        }
        copyValidatedMountEffectivePaths(this.state.manifest, manifestSnapshot);
        captureLiveMountCredentialAuthority(
          this.state.manifest,
          this.state.environment,
        );
        captureRcloneMountEnvironmentAuthorityForManifest(this.state);
      }),
    );
  }

  async rematerializeMountEntries(): Promise<void> {
    await withExclusiveSandboxManifestMutation(this.state, () =>
      withWorkspaceAccess(this.workspaceKey, 'manifest', async () => {
        assertRcloneMountEnvironmentAuthorityMatches(
          this.state,
          this.state.manifest,
          this.state.environment,
        );
        validateMountCredentialBoundaries(this.state.manifest);
        validateRcloneMountEnvironmentCredentialExposure(
          this.state.manifest,
          this.state.environment,
        );
        await this.rematerializeMountEntriesExclusive();
      }),
    );
  }

  private async rematerializeMountEntriesExclusive(): Promise<void> {
    // Publish the resolved destinations only after all replacement mounts succeed.
    const prepared = cloneManifest(this.state.manifest);
    const targets = await prepareManifestMounts(
      prepared,
      this.remotePathResolver,
      {
        credentialBoundaryManifest: prepared,
        environment: this.state.environment,
        resolveCredentialPath: async (path) =>
          await this.resolveRemoteCredentialPath(path),
      },
    );

    const previouslyActiveMountPaths = [...this.activeMountPaths.keys()];
    try {
      for (const activeMountPath of previouslyActiveMountPaths.reverse()) {
        await this.unmountMountPath(activeMountPath);
      }
      this.activeMountPaths.clear();

      for (const {
        absolutePath,
        entry,
        broadCredentialExposureAcknowledged,
        environment,
        revalidateMountAuthority,
      } of targets) {
        await revalidateMountAuthority();
        await this.materializeMountEntry(absolutePath, entry, {
          environment: environment ?? this.state.environment,
          allowAmbientCredentials: broadCredentialExposureAcknowledged,
          revalidateMountAuthority,
        });
      }
      copyValidatedMountEffectivePaths(this.state.manifest, prepared);
      captureLiveMountCredentialAuthority(
        this.state.manifest,
        this.state.environment,
      );
      captureRcloneMountEnvironmentAuthorityForManifest(this.state);
    } catch (error) {
      await this.invalidateAfterFailedPrivilegedManifestTransition();
      throw error;
    }
  }

  async prepareWorkspaceRoot(): Promise<void> {
    const root = this.state.manifest.root;
    const result = await this.sandbox.process.executeCommand(
      `mkdir -p -- ${shellQuote(root)}`,
      '/',
      this.state.environment,
    );
    if (result.exitCode !== 0) {
      throw new SandboxProviderError(
        'DaytonaSandboxClient failed to prepare the workspace root.',
        {
          provider: 'daytona',
          operation: 'prepare workspace root',
          sandboxId: this.state.sandboxId,
          root,
          stdout: result.artifacts?.stdout ?? result.result ?? '',
        },
      );
    }
  }

  async persistWorkspace(): Promise<Uint8Array> {
    return await withExclusiveSandboxStateInspection(this.state, async () => {
      this.assertSessionUsable();
      assertTarWorkspacePersistence('DaytonaSandboxClient', 'tar');
      return await persistRemoteWorkspaceTar({
        providerName: 'DaytonaSandboxClient',
        manifest: this.state.manifest,
        additionalMountPaths: new Set(this.activeMountPaths.keys()),
        io: this.archiveIo(),
      });
    });
  }

  async hydrateWorkspace(
    data: WorkspaceArchiveData,
    options: WorkspaceArchiveOptions = {},
  ): Promise<void> {
    return await withExclusiveSandboxStateInspection(this.state, async () => {
      this.assertSessionUsable();
      assertTarWorkspacePersistence('DaytonaSandboxClient', 'tar');
      await hydrateRemoteWorkspaceTar({
        providerName: 'DaytonaSandboxClient',
        manifest: this.state.manifest,
        additionalMountPaths: new Set(this.activeMountPaths.keys()),
        io: this.archiveIo(),
        data,
        archiveLimits:
          options.archiveLimits === undefined
            ? this.archiveLimits
            : options.archiveLimits,
      });
    });
  }

  async close(): Promise<void> {
    if (this.state.pauseOnExit) {
      await this.stopOnce();
      return;
    }
    await this.deleteOnce();
  }

  async shutdown(): Promise<void> {
    await this.close();
  }

  async delete(): Promise<void> {
    await this.deleteOnce();
  }

  private async stopOnce(): Promise<void> {
    this.stopPromise ??= (async () => {
      await this.ptyProcesses.terminateAll();
      await withSandboxSpan(
        'sandbox.stop',
        {
          backend_id: 'daytona',
          sandbox_id: this.state.sandboxId,
        },
        async () => {
          await this.sandbox.stop();
        },
      );
    })();
    await this.stopPromise;
  }

  private async deleteOnce(): Promise<void> {
    this.deletePromise ??= (async () => {
      await this.ptyProcesses.terminateAll();
      await withSandboxSpan(
        'sandbox.shutdown',
        {
          backend_id: 'daytona',
          sandbox_id: this.state.sandboxId,
        },
        async () => {
          await this.unmountActiveMounts();
          await deleteDaytonaSandboxWithRetry(async () => {
            await this.sandbox.delete();
          });
        },
      );
    })();
    await this.deletePromise;
  }

  private writer(): RemoteManifestWriter {
    return {
      mkdir: async (path) => {
        await this.sandbox.fs.createFolder(path, '755');
      },
      writeFile: async (path, content) => {
        await this.ensureParentDir(path);
        await this.sandbox.fs.uploadFile(Buffer.from(content), path);
      },
    };
  }

  private assertSessionUsable(): void {
    assertRemoteSandboxSessionStateUsable(this.state);
  }

  private async invalidateAfterFailedPrivilegedManifestTransition(): Promise<void> {
    markRemoteSandboxSessionStateUnsafe(this.state);
    await this.ptyProcesses.terminateAll().catch(() => {});
    await deleteDaytonaSandboxWithRetry(async () => {
      await this.sandbox.delete();
    }).catch(() => {});
  }

  private manifestMaterializationOptions(runAs?: string) {
    return manifestMaterializationOptionsWithRunAs({
      providerName: 'DaytonaSandboxClient',
      providerId: 'daytona',
      runAs,
      runCommand: this.runAsCommandRunner.bind(this),
      options: {
        materializeMount: this.materializeMountEntry.bind(this),
        concurrencyLimits: this.concurrencyLimits,
        resolveCredentialPath: async (path: string) =>
          await this.resolveRemoteCredentialPath(path),
        validateManifest: validateRcloneMountEnvironmentCredentialExposure,
      },
      support: MOUNT_MANIFEST_METADATA_SUPPORT,
    });
  }

  private async materializeMountEntry(
    absolutePath: string,
    entry: Mount | TypedMount,
    context: ManifestMountMaterializationContext,
  ): Promise<void> {
    if (!isDaytonaCloudBucketMountEntry(entry)) {
      throw new SandboxUnsupportedFeatureError(
        'DaytonaSandboxClient only supports DaytonaCloudBucketMountStrategy mount entries.',
        {
          provider: 'daytona',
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
      providerName: 'DaytonaSandboxClient',
      providerId: 'daytona',
      strategyType: 'daytona_cloud_bucket',
      entry,
      mountPath,
      pattern: rclonePatternFromMountStrategy(entry.mountStrategy),
      runCommand: this.mountCommandRunner(
        context.environment ?? this.state.environment,
      ),
      writeFile: async (path, content) => {
        await this.ensureParentDir(path);
        await this.sandbox.fs.uploadFile(Buffer.from(content), path);
      },
      packageManagers: ['apt', 'apk'],
      allowAmbientCredentials: context.allowAmbientCredentials,
      revalidateMountAuthority: context.revalidateMountAuthority,
    });
    this.activeMountPaths.set(mountPath, handle);
  }

  private async unmountActiveMounts(): Promise<void> {
    for (const mountPath of [...this.activeMountPaths.keys()].reverse()) {
      await this.unmountMountPath(mountPath).catch(() => {});
    }
  }

  private async unmountMountPath(mountPath: string): Promise<void> {
    await unmountRcloneMount({
      providerName: 'DaytonaSandboxClient',
      providerId: 'daytona',
      mountPath,
      runCommand: this.mountCommandRunner(),
      handle: this.activeMountPaths.get(mountPath),
    });
    this.activeMountPaths.delete(mountPath);
  }

  private mountCommandRunner(
    environment: Readonly<Record<string, string>> = this.state.environment,
  ): RemoteMountCommand {
    return async (command, options = {}) => {
      const commandToRun = commandForDaytonaUser(command, options.user);
      const result = await this.sandbox.process.executeCommand(
        commandToRun,
        this.state.manifest.root,
        environment,
        options.timeoutMs ? Math.ceil(options.timeoutMs / 1000) : undefined,
      );
      return {
        status: confirmedWorkspaceExit(result.exitCode),
        stdout: result.artifacts?.stdout ?? result.result ?? '',
        stderr: '',
      };
    };
  }

  private async runAsCommandRunner(
    command: string,
    options: { runAs?: string } = {},
  ) {
    const result = await this.sandbox.process.executeCommand(
      sandboxUserShellCommand(command, options.runAs, { login: false }),
      this.state.manifest.root,
      this.state.environment,
      this.state.timeoutSec,
    );
    return {
      status: result.exitCode,
      stdout: result.artifacts?.stdout ?? result.result ?? '',
      stderr: '',
    };
  }

  private get workspaceKey(): string {
    return 'daytona:' + this.sandbox.id;
  }

  private archiveIo() {
    return {
      sharedMounts: this.workspaceKey,
      runCommand: async (command: string) => {
        const result = await this.sandbox.process.executeCommand(
          command,
          this.state.manifest.root,
          this.state.environment,
          this.state.timeoutSec,
        );
        return {
          status: confirmedWorkspaceExit(result.exitCode),
          stdout: result.artifacts?.stdout ?? result.result ?? '',
          stderr: '',
        };
      },
      readFile: async (path: string) =>
        Uint8Array.from(await this.sandbox.fs.downloadFile(path)),
      writeFile: async (path: string, content: string | Uint8Array) => {
        await this.ensureParentDir(path);
        await this.sandbox.fs.uploadFile(Buffer.from(content), path);
      },
      mkdir: async (path: string) => {
        await this.sandbox.fs.createFolder(path, '755');
      },
    };
  }

  private async readFileBytes(path: string): Promise<Uint8Array> {
    const absolutePath = this.resolveEditorPath(path);
    const output = await this.runEditorFileCommand(
      [
        'set -eu',
        `root=${shellQuote(this.state.manifest.root)}`,
        `path=${shellQuote(absolutePath)}`,
        'resolved_root=$(realpath -m -- "$root")',
        'resolved=$(readlink -f -- "$path")',
        'case "$resolved" in "$resolved_root"|"$resolved_root"/*) ;; *) printf "workspace escape: %s\\n" "$resolved" >&2; exit 111 ;; esac',
        '[ -f "$resolved" ] || { printf "not a regular file: %s\\n" "$resolved" >&2; exit 112; }',
        'exec 3< "$resolved"',
        'resolved=$(readlink -f "/proc/$$/fd/3")',
        'case "$resolved" in "$resolved_root"|"$resolved_root"/*) ;; *) printf "workspace escape: %s\\n" "$resolved" >&2; exit 111 ;; esac',
        'base64 <&3',
      ].join('\n'),
    );
    return Buffer.from(output.replace(/\s+/gu, ''), 'base64');
  }

  private async readEditorText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFileBytes(path));
  }

  private async mkdirEditorPath(path: string): Promise<void> {
    const absolutePath = this.resolveEditorPath(path, { forWrite: true });
    await this.runEditorFileCommand(
      [
        'set -eu',
        `root=${shellQuote(this.state.manifest.root)}`,
        `path=${shellQuote(absolutePath)}`,
        'resolved_root=$(realpath -m -- "$root")',
        'resolved_path=$(realpath -m -- "$path")',
        'case "$resolved_path" in "$resolved_root"|"$resolved_root"/*) ;; *) printf "workspace escape: %s\\n" "$resolved_path" >&2; exit 111 ;; esac',
        'mkdir -p -- "$resolved_path"',
        'resolved_created=$(realpath -m -- "$resolved_path")',
        'case "$resolved_created" in "$resolved_root"|"$resolved_root"/*) ;; *) printf "workspace escape: %s\\n" "$resolved_created" >&2; exit 111 ;; esac',
        '[ -d "$resolved_created" ] || { printf "not a directory: %s\\n" "$resolved_created" >&2; exit 112; }',
      ].join('\n'),
    );
  }

  private async writeEditorText(path: string, content: string): Promise<void> {
    const absolutePath = this.resolveEditorPath(path, { forWrite: true });
    const encoded = Buffer.from(content, 'utf8').toString('base64');
    await this.runEditorFileCommand(
      [
        'set -eu',
        `root=${shellQuote(this.state.manifest.root)}`,
        `path=${shellQuote(absolutePath)}`,
        'resolved_root=$(realpath -m -- "$root")',
        'parent=$(dirname -- "$path")',
        'base=$(basename -- "$path")',
        'resolved_parent=$(realpath -m -- "$parent")',
        'case "$resolved_parent" in "$resolved_root"|"$resolved_root"/*) ;; *) printf "workspace escape: %s\\n" "$resolved_parent" >&2; exit 111 ;; esac',
        'target="$resolved_parent/$base"',
        'if [ -d "$target" ]; then printf "directory target: %s\\n" "$target" >&2; exit 112; fi',
        'tmp=$(mktemp "$resolved_parent/.openai-agents-write.XXXXXX")',
        'cleanup() { rm -f -- "$tmp"; }',
        'trap cleanup EXIT HUP INT TERM',
        'base64 -d > "$tmp" <<\'OPENAI_AGENTS_CONTENT\'',
        encoded,
        'OPENAI_AGENTS_CONTENT',
        'chmod 644 "$tmp"',
        'mv -f -- "$tmp" "$target"',
        'trap - EXIT',
      ].join('\n'),
    );
  }

  private async deleteEditorPath(path: string): Promise<void> {
    const absolutePath = this.resolveEditorPath(path, { forWrite: true });
    await this.runEditorFileCommand(
      [
        'set -eu',
        `root=${shellQuote(this.state.manifest.root)}`,
        `path=${shellQuote(absolutePath)}`,
        'resolved_root=$(realpath -m -- "$root")',
        'parent=$(dirname -- "$path")',
        'base=$(basename -- "$path")',
        'resolved_parent=$(realpath -m -- "$parent")',
        'case "$resolved_parent" in "$resolved_root"|"$resolved_root"/*) ;; *) printf "workspace escape: %s\\n" "$resolved_parent" >&2; exit 111 ;; esac',
        'rm -f -- "$resolved_parent/$base"',
      ].join('\n'),
    );
  }

  private async runEditorFileCommand(command: string): Promise<string> {
    const result = await this.sandbox.process.executeCommand(
      command,
      this.state.manifest.root,
      this.state.environment,
      this.state.timeoutSec,
    );
    if (result.exitCode !== 0) {
      throw new UserError(
        (
          result.artifacts?.stdout ||
          result.result ||
          'remote editor operation failed'
        )
          .trim()
          .split(/\r?\n/u)
          .join('; '),
      );
    }
    return result.artifacts?.stdout ?? result.result ?? '';
  }

  private resolveEditorPath(
    path?: string,
    options: RemoteSandboxPathOptions = {},
  ): string {
    return resolveSandboxAbsolutePath(this.state.manifest.root, path, options);
  }

  private async ensureParentDir(path: string): Promise<void> {
    const parent = posixDirname(path);
    if (parent !== '.' && parent !== '/') {
      await this.sandbox.fs.createFolder(parent, '755');
    }
  }

  private async resolveRemotePath(
    path?: string,
    options: RemoteSandboxPathOptions = {},
  ): Promise<string> {
    this.assertSessionUsable();
    return await validateRemoteSandboxPathForManifest({
      manifest: this.state.manifest,
      path,
      options,
      runCommand: async (command) => {
        const result = await this.sandbox.process.executeCommand(
          command,
          this.state.manifest.root,
          {},
        );
        return {
          status: result.exitCode,
          stdout: result.artifacts?.stdout ?? result.result ?? '',
          stderr: '',
        };
      },
    });
  }

  private async resolveRemoteCredentialPath(path: string): Promise<string> {
    this.assertSessionUsable();
    return await resolveRemoteSandboxEffectivePath({
      path,
      runCommand: async (command) => {
        const result = await this.sandbox.process.executeCommand(
          command,
          this.state.manifest.root,
          {},
        );
        return {
          status: result.exitCode,
          stdout: result.artifacts?.stdout ?? result.result ?? '',
          stderr: '',
        };
      },
    });
  }

  private async createSignedPreviewUrl(
    port: number,
  ): Promise<DaytonaPreviewUrlLike> {
    try {
      if (this.sandbox.getSignedPreviewUrl) {
        return await this.sandbox.getSignedPreviewUrl(
          port,
          this.state.exposedPortUrlTtlS,
        );
      }
    } catch (error) {
      throw new SandboxProviderError(
        `DaytonaSandboxClient failed to resolve exposed port ${port}.`,
        {
          provider: 'daytona',
          port,
          cause: error instanceof Error ? error.message : String(error),
        },
      );
    }

    throw new SandboxProviderError(
      'DaytonaSandboxClient exposed port resolution requires a Daytona signed preview URL API.',
      {
        provider: 'daytona',
        port,
      },
    );
  }
}

/**
 * @see {@link https://www.daytona.io/docs/ | Daytona docs}.
 * @see {@link https://www.daytona.io/docs/en/getting-started/ | Getting started}.
 * @see {@link https://www.daytona.io/docs/en/typescript-sdk/sandbox/ | TypeScript SDK Sandbox reference}.
 */
export class DaytonaSandboxClient implements SandboxClient<
  DaytonaSandboxClientOptions,
  DaytonaSandboxSessionState
> {
  readonly backendId = 'daytona';
  private readonly options: DaytonaSandboxClientOptions;
  // Reuse the original authenticated client for live sessions, including when
  // the provider itself resolved authentication from the environment.
  readonly #liveClients = new WeakMap<
    DaytonaSandboxSessionState,
    {
      client: DaytonaClientLike;
      sandboxId: string;
      apiUrl?: string;
      apiKey?: string;
    }
  >();

  constructor(options: DaytonaSandboxClientOptions = {}) {
    this.options = options;
  }

  resolveTrustedEnvironmentForResume(
    environment: Readonly<Record<string, string>>,
    options?: DaytonaSandboxClientOptions,
  ): Record<string, string> {
    const resolvedOptions = { ...this.options, ...options };
    return { ...resolvedOptions.env, ...environment };
  }

  resolveTrustedManifestForResume(manifest: Manifest): Manifest {
    return resolveManifestRoot(manifest);
  }

  async create(
    args?: SandboxClientCreateArgs<DaytonaSandboxClientOptions> | Manifest,
    manifestOptions?: DaytonaSandboxClientOptions,
  ): Promise<DaytonaSandboxSession> {
    const createArgs = normalizeSandboxClientCreateArgs(args, manifestOptions);
    const archiveLimits = resolveCreateArchiveLimits(
      createArgs.archiveLimits,
      createArgs.options?.archiveLimits,
      this.options.archiveLimits,
    );
    assertCoreSnapshotUnsupported('DaytonaSandboxClient', createArgs.snapshot);
    const manifest = createArgs.manifest;
    const resolvedOptions = {
      ...this.options,
      ...createArgs.options,
    };
    const resolvedManifest = resolveManifestRoot(manifest);
    assertSandboxManifestMetadataSupported(
      'DaytonaSandboxClient',
      resolvedManifest,
      MOUNT_MANIFEST_METADATA_SUPPORT,
    );
    const client = await createDaytonaClient(resolvedOptions);

    return await withSandboxSpan(
      'sandbox.start',
      {
        backend_id: this.backendId,
      },
      async () => {
        const environment = await materializeEnvironment(
          resolvedManifest,
          resolvedOptions.env,
        );
        validateRcloneMountEnvironmentCredentialExposure(
          resolvedManifest,
          environment,
        );
        const sandbox = await withProviderError(
          'DaytonaSandboxClient',
          'daytona',
          'create sandbox',
          async () =>
            await client.create(
              {
                ...(resolvedOptions.sandboxSnapshotName
                  ? { snapshot: resolvedOptions.sandboxSnapshotName }
                  : { image: resolvedOptions.image ?? 'debian:12.9' }),
                ...(!resolvedOptions.sandboxSnapshotName &&
                resolvedOptions.resources
                  ? { resources: resolvedOptions.resources }
                  : {}),
                ...(resolvedOptions.name ? { name: resolvedOptions.name } : {}),
                ...(typeof resolvedOptions.autoStopInterval === 'number'
                  ? { autoStopInterval: resolvedOptions.autoStopInterval }
                  : {}),
                ...(typeof resolvedOptions.startTimeoutSec === 'number'
                  ? { startTimeoutSec: resolvedOptions.startTimeoutSec }
                  : {}),
                ...(typeof resolvedOptions.timeoutSec === 'number'
                  ? { timeoutSec: resolvedOptions.timeoutSec }
                  : {}),
                ...(resolvedOptions.exposedPorts
                  ? { exposedPorts: resolvedOptions.exposedPorts }
                  : {}),
                ...(typeof resolvedOptions.exposedPortUrlTtlS === 'number'
                  ? { exposedPortUrlTtlS: resolvedOptions.exposedPortUrlTtlS }
                  : {}),
                envVars: environment,
              },
              ...(typeof resolvedOptions.createTimeoutSec === 'number'
                ? [{ timeout: resolvedOptions.createTimeoutSec }]
                : []),
            ),
          resolvedOptions.sandboxSnapshotName
            ? { snapshot: resolvedOptions.sandboxSnapshotName }
            : { image: resolvedOptions.image ?? 'debian:12.9' },
        );

        const session = new DaytonaSandboxSession({
          sandbox,
          concurrencyLimits: createArgs.concurrencyLimits,
          archiveLimits,
          state: {
            manifest: resolvedManifest,
            sandboxId: sandbox.id,
            image: resolvedOptions.image,
            resources: resolvedOptions.resources,
            pauseOnExit: resolvedOptions.pauseOnExit ?? false,
            createTimeoutSec: resolvedOptions.createTimeoutSec,
            startTimeoutSec: resolvedOptions.startTimeoutSec,
            timeoutSec: resolvedOptions.timeoutSec,
            sandboxSnapshotName: resolvedOptions.sandboxSnapshotName,
            configuredExposedPorts: resolvedOptions.exposedPorts,
            exposedPortUrlTtlS: resolvedOptions.exposedPortUrlTtlS,
            name: resolvedOptions.name,
            autoStopInterval: resolvedOptions.autoStopInterval,
            environment,
            apiKey: resolvedOptions.apiKey,
            apiUrl: resolvedOptions.apiUrl,
            target: resolvedOptions.target,
          },
        });

        try {
          await session.prepareWorkspaceRoot();
          await session.materializeInitialManifest(resolvedManifest);
        } catch (error) {
          session.state.pauseOnExit = false;
          await closeRemoteSessionOnManifestError('Daytona', session, error);
        }
        this.#liveClients.set(session.state, {
          client,
          sandboxId: sandbox.id,
          apiUrl: resolvedOptions.apiUrl,
          apiKey: resolvedOptions.apiKey,
        });
        return session;
      },
    );
  }

  async serializeSessionState(
    state: DaytonaSandboxSessionState,
  ): Promise<Record<string, unknown>> {
    return serializeRemoteSandboxSessionState(state);
  }

  canPersistOwnedSessionState(state: DaytonaSandboxSessionState): boolean {
    return !isRemoteSandboxSessionStateUnsafe(state) && state.pauseOnExit;
  }

  async canReusePreservedOwnedSession(
    state: DaytonaSandboxSessionState,
    options: SandboxPreservedSessionReuseOptions<DaytonaSandboxClientOptions> = {},
  ): Promise<boolean> {
    if (isRemoteSandboxSessionStateUnsafe(state) || !options.trustedManifest) {
      return false;
    }
    const trustedManifest = resolveManifestRoot(options.trustedManifest);
    const trustedEnvironment = await materializeEnvironment(
      trustedManifest,
      { ...this.options, ...options.clientOptions }.env,
    );
    validateRcloneMountEnvironmentCredentialExposure(
      trustedManifest,
      trustedEnvironment,
    );
    return rcloneMountEnvironmentAuthorityMatches(
      state,
      trustedManifest,
      trustedEnvironment,
    );
  }

  async deserializeSessionState(
    state: Record<string, unknown>,
  ): Promise<DaytonaSandboxSessionState> {
    const baseState = await rehydrateRemoteSandboxSessionStateValues(
      state,
      this.options.env,
    );
    return {
      ...state,
      ...baseState,
      sandboxId: readString(state, 'sandboxId'),
      pauseOnExit: Boolean(state.pauseOnExit),
      image: readOptionalString(state, 'image'),
      resources: readOptionalRecord(state.resources),
      createTimeoutSec: readOptionalNumber(state, 'createTimeoutSec'),
      startTimeoutSec: readOptionalNumber(state, 'startTimeoutSec'),
      timeoutSec: readOptionalNumber(state, 'timeoutSec'),
      sandboxSnapshotName: readOptionalString(state, 'sandboxSnapshotName'),
      configuredExposedPorts: readOptionalNumberArray(
        state.configuredExposedPorts,
      ),
      exposedPortUrlTtlS: readOptionalNumber(state, 'exposedPortUrlTtlS'),
      name: readOptionalString(state, 'name'),
      autoStopInterval: readOptionalNumber(state, 'autoStopInterval'),
      apiKey: readOptionalString(state, 'apiKey'),
      apiUrl: readOptionalString(state, 'apiUrl'),
      target: readOptionalString(state, 'target'),
    };
  }

  async resume(
    state: DaytonaSandboxSessionState,
    options: SandboxClientResumeOptions<DaytonaSandboxClientOptions> = {},
  ): Promise<DaytonaSandboxSession> {
    assertRemoteSandboxSessionStateCanResume(state);
    const live = this.#liveClients.get(state);
    if (
      live &&
      (live.apiKey !== state.apiKey ||
        live.apiUrl !== state.apiUrl ||
        live.sandboxId !== state.sandboxId)
    ) {
      throw new UserError(
        'Daytona live resume requires the original apiUrl, credential and sandbox ID.',
      );
    }
    const client =
      live?.client ??
      (await this.clientForRestoredState(state, options.clientOptions));
    let sandbox: DaytonaSandboxLike;
    try {
      sandbox = await client.get(state.sandboxId);
      await sandbox.start(state.startTimeoutSec);
    } catch (error) {
      assertResumeRecreateAllowed(error, {
        providerName: 'DaytonaSandboxClient',
        provider: 'daytona',
        details: { sandboxId: state.sandboxId },
      });
      // A missing sandbox would turn a persisted path into a fresh host read.
      if (!live && manifestContainsLocalSource(state.manifest)) {
        throw new UserError(
          'Daytona cannot recreate local sources from saved state. Create a new sandbox with a trusted manifest.',
        );
      }
      const recreated = await this.recreateFromPersistedState(client, state);
      if (live)
        this.#liveClients.set(recreated.state, {
          ...live,
          sandboxId: recreated.state.sandboxId,
        });
      return recreated;
    }
    const session = new DaytonaSandboxSession({
      state,
      sandbox,
      archiveLimits: this.options.archiveLimits,
    });
    await session.prepareWorkspaceRoot();
    await session.rematerializeMountEntries();
    return session;
  }

  private async clientForRestoredState(
    state: DaytonaSandboxSessionState,
    clientOptions?: DaytonaSandboxClientOptions,
  ): Promise<DaytonaClientLike> {
    const trusted = { ...this.options, ...clientOptions };
    const { apiKey, apiUrl } = state;
    // The provider would silently replace blank fields with ambient defaults.
    if (apiUrl !== undefined && !apiUrl.trim())
      throw new UserError(
        'Daytona resume requires a nonempty apiUrl when provided.',
      );
    if (apiKey !== undefined && !apiKey.trim())
      throw new UserError(
        'Daytona resume requires a nonempty apiKey when provided.',
      );

    // Preserve standalone credentials only when no current account, host
    // source, mount or runtime environment would be handed to that account.
    if (
      apiKey !== undefined &&
      trusted.apiKey === undefined &&
      trusted.apiUrl === undefined &&
      trusted.target === undefined &&
      Object.keys(state.environment ?? {}).length === 0 &&
      Object.keys(trusted.env ?? {}).length === 0 &&
      !manifestContainsLocalSource(state.manifest) &&
      !manifestHasInContainerMounts(state.manifest)
    ) {
      return createDaytonaClient({ apiKey, apiUrl, target: state.target });
    }
    if (apiUrl !== undefined && apiUrl !== trusted.apiUrl) {
      throw new UserError('Daytona resume requires a matching trusted apiUrl.');
    }
    if (apiKey !== undefined && apiKey !== trusted.apiKey) {
      throw new UserError('Daytona resume requires a matching trusted apiKey.');
    }
    return createDaytonaClient(trusted);
  }

  private async recreateFromPersistedState(
    client: DaytonaClientLike,
    state: DaytonaSandboxSessionState,
  ): Promise<DaytonaSandboxSession> {
    const sandbox = await withProviderError(
      'DaytonaSandboxClient',
      'daytona',
      'create sandbox',
      async () =>
        await client.create(
          {
            ...(state.sandboxSnapshotName
              ? { snapshot: state.sandboxSnapshotName }
              : { image: state.image ?? 'debian:12.9' }),
            ...(!state.sandboxSnapshotName && state.resources
              ? { resources: state.resources }
              : {}),
            ...(state.name ? { name: state.name } : {}),
            ...(typeof state.autoStopInterval === 'number'
              ? { autoStopInterval: state.autoStopInterval }
              : {}),
            ...(typeof state.startTimeoutSec === 'number'
              ? { startTimeoutSec: state.startTimeoutSec }
              : {}),
            ...(typeof state.timeoutSec === 'number'
              ? { timeoutSec: state.timeoutSec }
              : {}),
            ...(state.configuredExposedPorts
              ? { exposedPorts: state.configuredExposedPorts }
              : {}),
            ...(typeof state.exposedPortUrlTtlS === 'number'
              ? { exposedPortUrlTtlS: state.exposedPortUrlTtlS }
              : {}),
            envVars: state.environment,
          },
          ...(typeof state.createTimeoutSec === 'number'
            ? [{ timeout: state.createTimeoutSec }]
            : []),
        ),
      state.sandboxSnapshotName
        ? { snapshot: state.sandboxSnapshotName }
        : { image: state.image ?? 'debian:12.9' },
    );
    const nextState: DaytonaSandboxSessionState = {
      ...state,
      sandboxId: sandbox.id,
      environment: { ...state.environment },
    };
    delete nextState.exposedPorts;
    const session = new DaytonaSandboxSession({
      sandbox,
      state: nextState,
      archiveLimits: this.options.archiveLimits,
    });
    try {
      await session.prepareWorkspaceRoot();
      await session.materializeInitialManifest(state.manifest);
    } catch (error) {
      session.state.pauseOnExit = false;
      await closeRemoteSessionOnManifestError('Daytona', session, error);
    }
    return session;
  }
}

function getUsableDaytonaCachedExposedPortEndpoint(
  state: DaytonaSandboxSessionState,
  requestedPort: number,
): ExposedPortEndpoint | undefined {
  const cached = getCachedExposedPortEndpoint(state, requestedPort);
  if (!cached) {
    return undefined;
  }

  const expiresAtMs = cached.daytonaExpiresAtMs;
  return typeof expiresAtMs === 'number' &&
    Number.isFinite(expiresAtMs) &&
    expiresAtMs > Date.now()
    ? cached
    : undefined;
}

function withDaytonaPreviewExpiration(
  endpoint: ExposedPortEndpoint,
  ttlS: number | undefined,
): ExposedPortEndpoint {
  const resolvedTtlS =
    typeof ttlS === 'number' ? ttlS : DEFAULT_EXPOSED_PORT_URL_TTL_S;
  if (!Number.isFinite(resolvedTtlS) || resolvedTtlS <= 0) {
    return endpoint;
  }
  return {
    ...endpoint,
    daytonaExpiresAtMs: Date.now() + resolvedTtlS * 1000,
  };
}

async function createDaytonaClient(
  options: Pick<DaytonaSandboxClientOptions, 'apiKey' | 'apiUrl' | 'target'>,
): Promise<DaytonaClientLike> {
  try {
    const { Daytona } = await import('@daytonaio/sdk');
    return adaptDaytonaClient(
      new Daytona({
        // Preserve polling without acquiring a client-owned event connection.
        useDeprecatedPolling: true,
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
        ...(options.target ? { target: options.target } : {}),
      }),
    );
  } catch (error) {
    throw new UserError(
      `Daytona sandbox support requires the optional \`@daytonaio/sdk\` package. Install it before using Daytona-backed sandbox examples. ${(error as Error).message}`,
    );
  }
}

function adaptDaytonaClient(
  client: import('@daytonaio/sdk').Daytona,
): DaytonaClientLike {
  return {
    create: async (params, options) =>
      adaptDaytonaSandbox(
        await client.create(
          params as Parameters<typeof client.create>[0],
          options as Parameters<typeof client.create>[1],
        ),
      ),
    get: async (idOrName) => adaptDaytonaSandbox(await client.get(idOrName)),
  };
}

function adaptDaytonaSandbox(
  sandbox: import('@daytonaio/sdk').Sandbox,
): DaytonaSandboxLike {
  return {
    id: sandbox.id,
    start: async (timeout) => await sandbox.start(timeout),
    stop: async (timeout, force) => await sandbox.stop(timeout, force),
    delete: async (timeout) => await sandbox.delete(timeout),
    fs: {
      createFolder: async (path, mode) =>
        await sandbox.fs.createFolder(path, mode),
      uploadFile: async (source, remotePath, timeout) => {
        if (typeof source === 'string') {
          if (typeof timeout === 'number') {
            await sandbox.fs.uploadFile(source, remotePath, timeout);
          } else {
            await sandbox.fs.uploadFile(source, remotePath);
          }
          return;
        }
        if (typeof timeout === 'number') {
          await sandbox.fs.uploadFile(source, remotePath, timeout);
        } else {
          await sandbox.fs.uploadFile(source, remotePath);
        }
      },
      downloadFile: async (remotePath, timeout) =>
        await sandbox.fs.downloadFile(remotePath, timeout),
      deleteFile: async (path, recursive) =>
        await sandbox.fs.deleteFile(path, recursive),
    },
    process: {
      executeCommand: async (command, cwd, env, timeout) =>
        typeof timeout === 'number'
          ? await sandbox.process.executeCommand(command, cwd, env, timeout)
          : await sandbox.process.executeCommand(command, cwd, env),
      ...(typeof sandbox.process.createPty === 'function'
        ? {
            createPty: async (options) =>
              await sandbox.process.createPty(
                options as Parameters<typeof sandbox.process.createPty>[0],
              ),
          }
        : {}),
      ...(typeof sandbox.process.killPtySession === 'function'
        ? {
            killPtySession: async (id) =>
              await sandbox.process.killPtySession(id),
          }
        : {}),
    },
    getSignedPreviewUrl: async (port, expiresInSeconds) =>
      await sandbox.getSignedPreviewUrl(port, expiresInSeconds),
  };
}

function resolveManifestRoot(manifest: Manifest): Manifest {
  if (manifest.root === '/workspace') {
    return cloneManifestWithRoot(manifest, DEFAULT_WORKSPACE_ROOT);
  }

  return manifest;
}

function commandForDaytonaUser(command: string, user?: string): string {
  return sandboxUserShellCommand(command, user);
}

async function deleteDaytonaSandboxWithRetry(
  deleteSandbox: () => Promise<void>,
): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      await deleteSandbox();
      return;
    } catch (error) {
      const delayMs = DAYTONA_DELETE_RETRY_DELAYS_MS[attempt];
      if (
        !isDaytonaStateChangeInProgressError(error) ||
        delayMs === undefined
      ) {
        throw error;
      }
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function isDaytonaStateChangeInProgressError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as Record<string, unknown>;
  return (
    record.statusCode === 409 &&
    error instanceof Error &&
    /state change in progress/i.test(error.message)
  );
}

function exitCodeFromDaytonaResult(value: unknown): number | null | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return typeof record.exitCode === 'number' ? record.exitCode : undefined;
}
