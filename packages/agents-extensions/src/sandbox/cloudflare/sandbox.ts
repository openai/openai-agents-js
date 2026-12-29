import { UserError, type ToolOutputImage } from '@openai/agents-core';
import { loadEnv } from '@openai/agents-core/_shims';
import {
  cloneManifest,
  Manifest,
  SandboxArchiveError,
  SandboxMountError,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
  SandboxWorkspaceReadNotFoundError,
  normalizeSandboxClientCreateArgs,
  type SandboxClient,
  type SandboxClientCreateArgs,
  type SandboxClientOptions,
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
  NON_RESUMABLE_MOUNT_AUTHORITY_KEY,
  stableJsonStringify,
  withExclusiveSandboxManifestMutation,
  withExclusiveSandboxStateInspection,
  workspaceMountPaths,
  relativePosixPathWithinRoot,
} from '@openai/agents-core/sandbox/internal';
import {
  assertTarWorkspacePersistence,
  createEmptyWorkspaceTarArchive,
  prepareWorkspaceTarForHydration,
  hydrateRemoteWorkspaceTar,
  persistRemoteWorkspaceTar,
  validateWorkspaceTarArchive,
  workspaceTarProtectedPaths,
} from '../shared/archive';
import { RemoteSandboxEditor } from '../shared/editor';
import {
  assertShellEnvironmentName,
  materializeEnvironment,
} from '../shared/environment';
import {
  applyInlineManifestEntryToState,
  applyInlineManifestToState,
  entryContainsLocalSource,
  manifestContainsLocalSource,
  type ManifestMountMaterializationContext,
} from '../shared/manifest';
import { imageOutputFromBytes } from '../shared/media';
import {
  assertSandboxEntryMetadataSupported,
  assertSandboxManifestMetadataSupported,
  MOUNT_MANIFEST_METADATA_SUPPORT,
} from '../shared/metadata';
import {
  elapsedSeconds,
  formatExecResponse,
  truncateOutput,
} from '../shared/output';
import { assertConfiguredExposedPort } from '../shared/ports';
import {
  probeRemoteSandboxDirectoryExists,
  probeRemoteSandboxPathExists,
} from '../shared/pathProbe';
import {
  addPtyWebSocketListener,
  appendPtyOutput,
  closePtyWebSocket,
  createPtyProcessEntry,
  formatPtyExecUpdate,
  closePtyOutput,
  openPtyWebSocket,
  PtyProcessRegistry,
  shellCommandForPty,
  writePtyStdin,
  type PtyProcessEntry,
  type PtyWebSocket,
} from '../shared/pty';
import {
  posixDirname,
  resolveSandboxAbsolutePath,
  resolveSandboxWorkdir,
  shellQuote,
  validateRemoteSandboxPathForManifest,
} from '../shared/paths';
import {
  assertCoreSnapshotUnsupported,
  closeRemoteSessionOnManifestError,
  resolveCreateArchiveLimits,
  withProviderError,
  withSandboxSpan,
} from '../shared/session';
import {
  createRunAsRemoteEditor,
  manifestMaterializationOptionsWithRunAs,
  readRunAsRemoteFile,
  runAsRemotePathExists,
  runAsRemoteDirectoryExists,
  sandboxUserShellCommand,
} from '../shared/runAs';
import {
  assertRemoteSandboxSessionStateCanResume,
  rehydrateRemoteSandboxSessionStateValues,
  serializeRemoteSandboxSessionState,
} from '../shared/sessionState';
import {
  isRecord,
  readOptionalNumber,
  readOptionalNumberArray,
  readOptionalRecordArray,
  readString,
} from '../shared/typeGuards';
import {
  type RemoteManifestWriter,
  type RemoteSandboxPathOptions,
  type RemoteSandboxPathResolver,
} from '../shared/types';
import {
  buildCloudflareBucketMountConfig,
  cloudflareBucketMountRequestOptions,
  isCloudflareBucketMountEntry,
  type CloudflareBucketMountRequestOptions,
} from './mounts';

export interface CloudflareSandboxClientOptions extends SandboxClientOptions {
  workerUrl: string;
  apiKey?: string;
  exposedPorts?: number[];
  timeoutMs?: number;
  createTimeoutMs?: number;
  requestTimeoutMs?: number;
  timeouts?: CloudflareSandboxTimeouts;
  mounts?: Array<Record<string, unknown>>;
  archiveLimits?: SandboxArchiveLimits | null;
}

export interface CloudflareSandboxTimeouts {
  execTimeoutMs?: number;
  createTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface CloudflareSandboxSessionState extends SandboxSessionState {
  workerUrl: string;
  sandboxId: string;
  configuredExposedPorts?: number[];
  timeoutMs?: number;
  createTimeoutMs?: number;
  requestTimeoutMs?: number;
  timeouts?: CloudflareSandboxTimeouts;
  mounts?: Array<Record<string, unknown>>;
  environment: Record<string, string>;
}

type CloudflareEndpoint = {
  readonly workerUrl: string;
  readonly sandboxId: string;
};

// Key by the worker target so a confirmed unmount also retires its aliases.
type LiveBuckets = {
  paths: Map<string, Set<string>>;
  uncertain: boolean;
  opaque: boolean;
  key: string;
};
const liveBuckets = new WeakMap<CloudflareSandboxSessionState, LiveBuckets>();

// Verified handles share attachment state and serialization, never worker credentials.
const backendBuckets = new Map<string, LiveBuckets>();

function joinBackendBuckets(state: CloudflareSandboxSessionState): LiveBuckets {
  const current = liveBuckets.get(state)!;
  const buckets = backendBuckets.get(current.key);
  if (!buckets) {
    backendBuckets.set(current.key, current);
    return current;
  }
  if (current.opaque && !buckets.opaque) {
    throw new UserError(
      'Cloudflare cannot verify opaque mounts for this handle.',
    );
  }
  liveBuckets.set(state, buckets);
  return buckets;
}

export class CloudflareSandboxSession implements SandboxSession<CloudflareSandboxSessionState> {
  readonly state: CloudflareSandboxSessionState;
  private readonly apiKey?: string;
  private readonly endpoint: CloudflareEndpoint;
  private readonly ptyProcesses = new PtyProcessRegistry();
  private readonly concurrencyLimits?: SandboxConcurrencyLimits;
  private archiveLimits?: SandboxArchiveLimits | null;
  private readonly remotePathResolver: RemoteSandboxPathResolver = async (
    path,
    options,
  ) => await this.resolveRemotePath(path, options);

  constructor(args: {
    state: CloudflareSandboxSessionState;
    apiKey?: string;
    concurrencyLimits?: SandboxConcurrencyLimits;
    archiveLimits?: SandboxArchiveLimits | null;
  }) {
    // Live requests and mount tracking must keep the same identity even if state is edited.
    this.endpoint = {
      workerUrl: normalizeCloudflareWorkerUrl(
        args.state.workerUrl,
        'workerUrl',
      ),
      sandboxId: normalizeCloudflarePersistedSandboxId(args.state.sandboxId),
    };
    this.state = { ...args.state, ...this.endpoint };
    const key = JSON.stringify([
      this.endpoint.workerUrl,
      this.endpoint.sandboxId,
    ]);
    const previous = liveBuckets.get(args.state);
    liveBuckets.set(
      this.state,
      previous?.key === key
        ? previous
        : {
            paths: new Map(),
            uncertain: false,
            key,
            opaque: Boolean(args.state.mounts?.length),
          },
    );
    this.apiKey = args.apiKey;
    this.concurrencyLimits = args.concurrencyLimits;
    this.setArchiveLimits(args.archiveLimits);
  }

  setArchiveLimits(limits?: SandboxArchiveLimits | null): void {
    validateSandboxArchiveLimits(limits);
    this.archiveLimits = limits;
  }

  createEditor(runAs?: string): RemoteSandboxEditor {
    if (runAs) {
      return createRunAsRemoteEditor({
        providerName: 'CloudflareSandboxClient',
        providerId: 'cloudflare',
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
        await this.mkdirPath(path, 'create directory');
      },
      readText: async (path) =>
        new TextDecoder().decode(await this.readFileBytes(path)),
      writeText: async (path, content) => {
        await this.ensureParentDir(path);
        await this.writeFile(path, new TextEncoder().encode(content));
      },
      deletePath: async (path) => {
        const result = await this.execShell(`rm -f -- ${shellQuote(path)}`);
        if (result.exitCode !== 0) {
          throw new SandboxProviderError(
            'CloudflareSandboxClient failed to delete path.',
            {
              provider: 'cloudflare',
              operation: 'delete path',
              sandboxId: this.endpoint.sandboxId,
              path,
              exitCode: result.exitCode,
              output: result.output,
            },
          );
        }
      },
    });
  }

  supportsPty(): boolean {
    return true;
  }

  async execCommand(args: ExecCommandArgs): Promise<string> {
    if (args.tty) {
      return await this.execPtyCommand(args);
    }

    const start = Date.now();
    const wrapped = sandboxUserShellCommand(
      buildShellCommand(
        args.cmd,
        this.state.environment,
        resolveSandboxWorkdir(this.state.manifest.root, args.workdir),
      ),
      args.runAs,
    );
    const result = await this.execShell(wrapped, { login: true });
    const output = truncateOutput(result.output, args.maxOutputTokens);

    return formatExecResponse({
      output: output.text,
      wallTimeSeconds: elapsedSeconds(start),
      exitCode: result.exitCode,
      originalTokenCount: output.originalTokenCount,
    });
  }

  async writeStdin(args: WriteStdinArgs): Promise<string> {
    return await writePtyStdin({
      providerName: 'CloudflareSandboxClient',
      registry: this.ptyProcesses,
      sessionId: args.sessionId,
      chars: args.chars,
      yieldTimeMs: args.yieldTimeMs,
      maxOutputTokens: args.maxOutputTokens,
    });
  }

  private async execPtyCommand(args: ExecCommandArgs): Promise<string> {
    const start = Date.now();
    const entry = createPtyProcessEntry({ tty: true });
    let readyPromise: Promise<void> = Promise.resolve();
    let disposeReadyWait = () => {};
    let removeMessageListener = () => {};
    let removeCloseListener = () => {};
    let removeErrorListener = () => {};
    let socket: PtyWebSocket | undefined;
    let registered = false;
    let sessionId: number;
    try {
      socket = await openPtyWebSocket({
        url: buildCloudflarePtyWebSocketUrl(this.endpoint),
        providerName: 'CloudflareSandboxClient',
        headers: buildCloudflarePtyWebSocketHeaders(this.apiKey),
        headersUnsupportedUrl: buildCloudflarePtyWebSocketUrl(
          this.endpoint,
          this.apiKey,
        ),
        configure: (pendingSocket) => {
          removeMessageListener = addPtyWebSocketListener(
            pendingSocket,
            'message',
            (event) => handleCloudflarePtyMessage(entry, event),
          );
          const readyWait = waitForCloudflarePtyReady(pendingSocket);
          readyPromise = readyWait.promise;
          disposeReadyWait = readyWait.dispose;
          readyPromise.catch(() => {});
        },
      });
      const openedSocket = socket;
      removeCloseListener = addPtyWebSocketListener(socket, 'close', () => {
        if (!entry.outputClosed) {
          closePtyOutput(entry, entry.exitCode);
        }
      });
      removeErrorListener = addPtyWebSocketListener(socket, 'error', () => {
        if (!entry.outputClosed) {
          closePtyOutput(entry, entry.exitCode ?? 1);
        }
      });
      await readyPromise;

      entry.sendInput = async (chars) => {
        openedSocket.send(new TextEncoder().encode(chars));
      };
      entry.terminate = async () => {
        removeMessageListener();
        removeCloseListener();
        removeErrorListener();
        openedSocket.close();
      };
      const command = shellCommandForPty({
        ...args,
        cmd: sandboxUserShellCommand(
          buildShellCommand(
            args.cmd,
            this.state.environment,
            resolveSandboxWorkdir(this.state.manifest.root, args.workdir),
          ),
          args.runAs,
        ),
      });
      await entry.sendInput(`${command}\n`);

      const registeredProcess = this.ptyProcesses.register(entry);
      registered = true;
      sessionId = registeredProcess.sessionId;
      if (registeredProcess.pruned) {
        await registeredProcess.pruned.terminate?.().catch(() => {});
      }
    } finally {
      disposeReadyWait();
      if (!registered) {
        removeMessageListener();
        removeCloseListener();
        removeErrorListener();
        if (socket) {
          await closePtyWebSocket(socket).catch(() => {});
        }
      }
    }

    return await formatPtyExecUpdate({
      registry: this.ptyProcesses,
      sessionId,
      entry,
      startTime: start,
      yieldTimeMs: args.yieldTimeMs,
      maxOutputTokens: args.maxOutputTokens,
    });
  }

  async viewImage(args: ViewImageArgs): Promise<ToolOutputImage> {
    const absolutePath = await this.resolveRemotePath(args.path);
    const bytes = args.runAs
      ? await readRunAsRemoteFile({
          providerName: 'CloudflareSandboxClient',
          providerId: 'cloudflare',
          path: absolutePath,
          runAs: args.runAs,
          runCommand: this.runAsCommandRunner.bind(this),
        })
      : await this.readFileBytes(absolutePath);
    return imageOutputFromBytes(args.path, bytes);
  }

  async readFile(args: ReadFileArgs): Promise<Uint8Array> {
    const absolutePath = await this.resolveRemotePath(args.path);
    const bytes = args.runAs
      ? await readRunAsRemoteFile({
          providerName: 'CloudflareSandboxClient',
          providerId: 'cloudflare',
          path: absolutePath,
          runAs: args.runAs,
          runCommand: this.runAsCommandRunner.bind(this),
        })
      : await this.readFileBytes(absolutePath);
    if (typeof args.maxBytes === 'number' && bytes.byteLength > args.maxBytes) {
      return bytes.subarray(0, args.maxBytes);
    }
    return bytes;
  }

  async pathExists(path: string, runAs?: string): Promise<boolean> {
    const absolutePath = await this.resolveRemotePath(path);
    if (!runAs) {
      return await probeRemoteSandboxPathExists({
        providerName: 'CloudflareSandboxClient',
        providerId: 'cloudflare',
        path: absolutePath,
        runCommand: async (command) => {
          const result = await this.execShell(command);
          return {
            status: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
          };
        },
      });
    }
    return await runAsRemotePathExists(
      absolutePath,
      runAs,
      this.runAsCommandRunner.bind(this),
      {
        providerName: 'CloudflareSandboxClient',
        providerId: 'cloudflare',
      },
    );
  }

  async directoryExists(path: string, runAs?: string): Promise<boolean> {
    const absolutePath = await this.resolveRemotePath(path);
    if (!runAs) {
      return await probeRemoteSandboxDirectoryExists({
        providerName: 'CloudflareSandboxClient',
        providerId: 'cloudflare',
        path: absolutePath,
        runCommand: async (command) => {
          const result = await this.execShell(command);
          return {
            status: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
          };
        },
      });
    }
    return await runAsRemoteDirectoryExists(
      absolutePath,
      runAs,
      this.runAsCommandRunner.bind(this),
      {
        providerName: 'CloudflareSandboxClient',
        providerId: 'cloudflare',
      },
    );
  }

  async running(): Promise<boolean> {
    const response = await this.fetch(
      `/v1/sandbox/${this.endpoint.sandboxId}/running`,
      {
        method: 'GET',
      },
    );
    if (response.status === 404) {
      return false;
    }
    if (!response.ok) {
      throw await cloudflareProviderHttpErrorWithBody(
        'check running state',
        response,
        {
          sandboxId: this.endpoint.sandboxId,
        },
      );
    }
    const payload = (await response.json().catch(() => ({}))) as {
      running?: unknown;
    };
    return Boolean(payload.running);
  }

  async resolveExposedPort(port: number): Promise<ExposedPortEndpoint> {
    const requestedPort = assertConfiguredExposedPort({
      providerName: 'CloudflareSandboxClient',
      port,
      configuredPorts: this.state.configuredExposedPorts,
    });
    throw new SandboxUnsupportedFeatureError(
      'CloudflareSandboxClient does not support exposed port resolution until the worker deployment exposes a port-resolution endpoint.',
      {
        provider: 'cloudflare',
        port: requestedPort,
      },
    );
  }

  async materializeEntry(args: MaterializeEntryArgs): Promise<void> {
    const entry = structuredClone(args.entry);
    return await this.withBucketAccess(
      withExclusiveSandboxManifestMutation,
      async () => this.materializeEntryExclusive({ ...args, entry }),
    );
  }

  private async materializeEntryExclusive(
    args: MaterializeEntryArgs,
  ): Promise<void> {
    assertSandboxEntryMetadataSupported(
      'CloudflareSandboxClient',
      args.path,
      args.entry,
      MOUNT_MANIFEST_METADATA_SUPPORT,
    );
    if (entryContainsLocalSource(args.entry)) {
      const { applyLocalSourceManifestEntryToState } =
        await import('../shared/localSources');
      await applyLocalSourceManifestEntryToState(
        this.state,
        args.path,
        args.entry,
        'cloudflare',
        this.writer(),
        this.remotePathResolver,
        this.manifestMaterializationOptions(args.runAs),
      );
      return;
    }

    await applyInlineManifestEntryToState(
      this.state,
      args.path,
      args.entry,
      'cloudflare',
      this.writer(),
      this.remotePathResolver,
      this.manifestMaterializationOptions(args.runAs),
    );
  }

  async applyManifest(manifest: Manifest, runAs?: string): Promise<void> {
    const manifestSnapshot = cloneManifest(manifest);
    return await this.withBucketAccess(
      withExclusiveSandboxManifestMutation,
      async () => this.applyManifestExclusive(manifestSnapshot, runAs),
    );
  }

  private async applyManifestExclusive(
    manifest: Manifest,
    runAs?: string,
  ): Promise<void> {
    assertCloudflareManifestRoot(manifest);
    assertSandboxManifestMetadataSupported(
      'CloudflareSandboxClient',
      manifest,
      MOUNT_MANIFEST_METADATA_SUPPORT,
    );
    assertCloudflareManifestMountsSupported(manifest);
    if (manifestContainsLocalSource(manifest)) {
      const { applyLocalSourceManifestToState } =
        await import('../shared/localSources');
      await applyLocalSourceManifestToState(
        this.state,
        manifest,
        'cloudflare',
        this.writer(),
        this.remotePathResolver,
        this.manifestMaterializationOptions(runAs),
      );
      return;
    }

    await applyInlineManifestToState(
      this.state,
      manifest,
      'cloudflare',
      this.writer(),
      this.remotePathResolver,
      this.manifestMaterializationOptions(runAs),
    );
  }

  async mountBucket(args: {
    bucket: string;
    mountPath: string;
    options: CloudflareBucketMountRequestOptions;
  }): Promise<void> {
    return await this.withBucketAccess(
      withExclusiveSandboxManifestMutation,
      async () => {
        const declaredMountPath = resolveSandboxAbsolutePath(
          this.state.manifest.root,
          args.mountPath,
          {
            forWrite: true,
            extraPathGrants: this.state.manifest.extraPathGrants,
          },
        );
        const mountPath = await this.resolveRemotePath(declaredMountPath, {
          forWrite: true,
        });
        await this.mountBucketAtResolvedPath({
          ...args,
          mountPath,
          declaredMountPath,
        });
      },
    );
  }

  private async mountBucketAtResolvedPath(args: {
    declaredMountPath?: string;
    bucket: string;
    mountPath: string;
    options: CloudflareBucketMountRequestOptions;
  }): Promise<void> {
    const relative = relativePosixPathWithinRoot(
      this.state.manifest.root,
      args.mountPath,
    );
    if (relative === null) {
      throw new UserError(
        'Cloudflare bucket target must resolve within the configured workspace root.',
      );
    }
    const buckets = liveBuckets.get(this.state)!;
    const response = await this.trackBucketRequest(
      this.fetch(`/v1/sandbox/${this.endpoint.sandboxId}/mount`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          bucket: args.bucket,
          mountPath: args.mountPath,
          options: args.options,
        }),
      }),
    );
    if (!response.ok) {
      throw await cloudflareMountError({
        response,
        message: 'Cloudflare bucket mount failed.',
        mountPath: args.mountPath,
        bucket: args.bucket,
      });
    }
    const paths =
      buckets.paths.get(args.mountPath) ?? new Set([args.mountPath]);
    if (args.declaredMountPath) paths.add(args.declaredMountPath);
    buckets.paths.set(args.mountPath, paths);
  }

  // A lost response cannot establish completion. The worker could still
  // replace the workspace after a new mount or attach storage during restore.
  private async trackBucketRequest<T>(request: Promise<T>): Promise<T> {
    const buckets = liveBuckets.get(this.state)!;
    try {
      const result = await request;
      // A worker or gateway error also leaves the remote outcome unknown.
      if (result instanceof Response && !result.ok) buckets.uncertain = true;
      return result;
    } catch (error) {
      buckets.uncertain = true;
      throw error;
    }
  }

  async unmountBucket(mountPath: string): Promise<void> {
    return await this.withBucketAccess(
      withExclusiveSandboxManifestMutation,
      async () => {
        const resolvedMountPath = await this.resolveRemotePath(mountPath, {
          forWrite: true,
        });
        const paths = liveBuckets.get(this.state)!.paths;
        const response = await this.trackBucketRequest(
          this.fetch(`/v1/sandbox/${this.endpoint.sandboxId}/unmount`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              mountPath: resolvedMountPath,
            }),
          }),
        );
        if (!response.ok) {
          throw await cloudflareMountError({
            response,
            message: 'Cloudflare bucket unmount failed.',
            mountPath: resolvedMountPath,
          });
        }
        paths.delete(resolvedMountPath);
      },
    );
  }

  private withBucketAccess<T>(
    access: typeof withExclusiveSandboxStateInspection,
    operation: () => Promise<T>,
  ): Promise<T> {
    return access(this.state, async () => {
      // Directly constructed sessions can carry a copy of a live state. Join
      // the verified backend queue before selecting any archive endpoint.
      const current = liveBuckets.get(this.state)!;
      if (!backendBuckets.has(current.key) && !(await this.running())) {
        throw new UserError('Cloudflare sandbox is no longer running.');
      }
      const buckets = joinBackendBuckets(this.state);
      return withExclusiveSandboxStateInspection(buckets, async () => {
        if (buckets.uncertain) {
          throw new UserError(
            'Cloudflare workspace state is uncertain. Create a fresh sandbox before changing mounts or using archives.',
          );
        }
        return operation();
      });
    });
  }

  private mountedArchiveOptions() {
    const { opaque, paths } = liveBuckets.get(this.state)!;
    if (opaque || this.state.mounts?.length) {
      throw new SandboxUnsupportedFeatureError(
        'Cloudflare cannot determine workspace exclusions for opaque mounts. Use manifest bucket entries.',
        {
          provider: 'cloudflare',
          feature: 'workspace archives with opaque mounts',
        },
      );
    }
    if (!paths.size && !workspaceMountPaths(this.state.manifest).size) return;
    // The worker hydrate endpoint cannot express a selective workspace clear.
    return {
      providerName: 'CloudflareSandboxClient',
      manifest: this.state.manifest,
      additionalMountPaths: new Set(
        [...paths.values()].flatMap((targets) => [...targets]),
      ),
      allowInternalSymlinks: true,
      io: {
        ...this.writer(),
        // Keep the PUT observable after a local deadline. Aborting the client
        // would lose the signal to clean up a late write on the worker.
        writeFile: (path: string, bytes: Uint8Array) =>
          this.writeFile(path, bytes, null),
        waitForUpload: (upload: Promise<void>, cleanup: () => Promise<void>) =>
          this.trackBucketRequest(this.waitForArchiveUpload(upload, cleanup)),
        readFile: (path: string) => this.readFileBytes(path),
        runCommand: async (command: string) => {
          const result = await this.trackBucketRequest(
            this.execShell(command, { requireExit: true }),
          );
          return {
            status: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
          };
        },
      },
    };
  }

  private async waitForArchiveUpload(
    upload: Promise<void>,
    cleanup: () => Promise<void>,
  ): Promise<void> {
    const timeout =
      this.state.timeouts?.requestTimeoutMs ?? this.state.requestTimeoutMs;
    if (timeout === undefined) return upload;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        upload,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void upload.then(cleanup, cleanup).catch(() => {});
            reject(
              new SandboxArchiveError(
                'Cloudflare workspace archive upload timed out.',
                { provider: 'cloudflare' },
              ),
            );
          }, timeout);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async persistWorkspace(): Promise<Uint8Array> {
    return await this.withBucketAccess(
      withExclusiveSandboxStateInspection,
      () => this.persistWorkspaceExclusive(),
    );
  }

  private async persistWorkspaceExclusive(): Promise<Uint8Array> {
    assertTarWorkspacePersistence('CloudflareSandboxClient', 'tar');
    const mounted = this.mountedArchiveOptions();
    if (mounted) return await persistRemoteWorkspaceTar(mounted);
    const protectedPaths = workspaceTarProtectedPaths(this.state.manifest);
    if (protectedPaths.includes('')) {
      return createEmptyWorkspaceTarArchive();
    }
    const excludes = protectedPaths.join(',');
    const response = await this.trackBucketRequest(
      this.fetch(
        `/v1/sandbox/${this.endpoint.sandboxId}/persist${
          excludes ? `?excludes=${encodeURIComponent(excludes)}` : ''
        }`,
        {
          method: 'POST',
        },
      ),
    );
    if (!response.ok) {
      throw new SandboxArchiveError(
        `Cloudflare sandbox persist failed with HTTP ${response.status}.`,
        {
          provider: 'cloudflare',
          sandboxId: this.endpoint.sandboxId,
          status: response.status,
        },
      );
    }
    const archive = decodeStreamedPayload(
      new Uint8Array(await response.arrayBuffer()),
      response.headers,
    );
    validateWorkspaceTarArchive(archive, { rejectRelPaths: protectedPaths });
    return archive;
  }

  async hydrateWorkspace(
    data: WorkspaceArchiveData,
    options: WorkspaceArchiveOptions = {},
  ): Promise<void> {
    return await this.withBucketAccess(
      withExclusiveSandboxStateInspection,
      () => this.hydrateWorkspaceExclusive(data, options),
    );
  }

  private async hydrateWorkspaceExclusive(
    data: WorkspaceArchiveData,
    options: WorkspaceArchiveOptions = {},
  ): Promise<void> {
    assertTarWorkspacePersistence('CloudflareSandboxClient', 'tar');
    const mounted = this.mountedArchiveOptions();
    if (mounted) {
      return await hydrateRemoteWorkspaceTar({
        ...mounted,
        data,
        archiveLimits:
          options.archiveLimits === undefined
            ? this.archiveLimits
            : options.archiveLimits,
      });
    }
    const archive = prepareWorkspaceTarForHydration(data, {
      allowExternalSymlinkTargets: false,
      rejectRelPaths: workspaceTarProtectedPaths(this.state.manifest),
      archiveLimits:
        options.archiveLimits === undefined
          ? this.archiveLimits
          : options.archiveLimits,
    });
    const response = await this.trackBucketRequest(
      this.fetch(`/v1/sandbox/${this.endpoint.sandboxId}/hydrate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
        },
        body: archive.buffer,
      }),
    );
    if (!response.ok) {
      throw new SandboxArchiveError(
        `Cloudflare sandbox hydrate failed with HTTP ${response.status}.`,
        {
          provider: 'cloudflare',
          sandboxId: this.endpoint.sandboxId,
          status: response.status,
        },
      );
    }
  }

  async close(): Promise<void> {
    await this.ptyProcesses.terminateAll();
    await withSandboxSpan(
      'sandbox.stop',
      {
        backend_id: 'cloudflare',
        sandbox_id: this.endpoint.sandboxId,
      },
      async () => {
        const response = await this.fetch(
          `/v1/sandbox/${this.endpoint.sandboxId}`,
          {
            method: 'DELETE',
          },
        );
        if (!response.ok && response.status !== 404) {
          throw await cloudflareProviderHttpErrorWithBody(
            'delete sandbox',
            response,
            {
              sandboxId: this.endpoint.sandboxId,
            },
          );
        }
      },
    );
    const buckets = liveBuckets.get(this.state)!;
    if (backendBuckets.get(buckets.key) === buckets) {
      backendBuckets.delete(buckets.key);
    }
  }

  async shutdown(): Promise<void> {
    await this.close();
  }

  async delete(): Promise<void> {
    await this.close();
  }

  private writer(): RemoteManifestWriter {
    return {
      mkdir: async (path) => {
        await this.mkdirPath(path, 'create directory');
      },
      writeFile: async (path, content) => {
        await this.ensureParentDir(path);
        await this.writeFile(
          path,
          typeof content === 'string'
            ? new TextEncoder().encode(content)
            : content,
        );
      },
    };
  }

  private manifestMaterializationOptions(runAs?: string) {
    return manifestMaterializationOptionsWithRunAs({
      providerName: 'CloudflareSandboxClient',
      providerId: 'cloudflare',
      runAs,
      runCommand: this.runAsCommandRunner.bind(this),
      options: {
        materializeMount: this.materializeMountEntry.bind(this),
        concurrencyLimits: this.concurrencyLimits,
      },
      support: MOUNT_MANIFEST_METADATA_SUPPORT,
    });
  }

  private async materializeMountEntry(
    absolutePath: string,
    entry: Mount | TypedMount,
    context: ManifestMountMaterializationContext,
  ): Promise<void> {
    if (!isCloudflareBucketMountEntry(entry)) {
      throw new SandboxUnsupportedFeatureError(
        'CloudflareSandboxClient only supports CloudflareBucketMountStrategy mount entries.',
        {
          provider: 'cloudflare',
          feature: 'entry.mountStrategy',
          path: absolutePath,
          mountType: entry.type,
          strategyType: entry.mountStrategy?.type,
        },
      );
    }
    const config = buildCloudflareBucketMountConfig(entry);
    await this.mountBucketAtResolvedPath({
      bucket: config.bucketName,
      declaredMountPath: context.declaredMountPath,
      mountPath: absolutePath,
      options: cloudflareBucketMountRequestOptions(config),
    });
  }

  private async execShell(
    shellCommand: string,
    options: { login?: boolean; requireExit?: boolean } = {},
  ): Promise<{
    exitCode: number;
    output: string;
    stdout: string;
    stderr: string;
  }> {
    const response = await this.fetch(
      `/v1/sandbox/${this.endpoint.sandboxId}/exec`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          argv: ['/bin/sh', options.login ? '-lc' : '-c', shellCommand],
          ...(typeof this.state.timeouts?.execTimeoutMs === 'number' ||
          typeof this.state.timeoutMs === 'number'
            ? {
                timeout_ms:
                  this.state.timeouts?.execTimeoutMs ?? this.state.timeoutMs,
              }
            : {}),
        }),
      },
    );
    if (!response.ok) {
      throw await cloudflareProviderHttpErrorWithBody(
        'execute command',
        response,
        {
          sandboxId: this.endpoint.sandboxId,
        },
      );
    }
    if (!response.body) {
      throw new SandboxProviderError(
        'CloudflareSandboxClient failed to execute command.',
        {
          provider: 'cloudflare',
          operation: 'execute command',
          sandboxId: this.endpoint.sandboxId,
          cause: 'missing response body',
        },
      );
    }

    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let buffer = '';
    let rawStream = '';
    let stdout = '';
    let stderr = '';
    let exitCode: number | undefined;
    const processEvent = (event: { event: string; data: string }): void => {
      if (event.event === 'stdout') {
        stdout += decodeBase64Text(event.data);
        return;
      }
      if (event.event === 'stderr') {
        stderr += decodeBase64Text(event.data);
        return;
      }
      if (event.event === 'exit') {
        try {
          const payload = JSON.parse(event.data) as { exit_code?: number };
          exitCode =
            typeof payload.exit_code === 'number' &&
            Number.isInteger(payload.exit_code)
              ? payload.exit_code
              : undefined;
        } catch {
          exitCode = undefined;
        }
        return;
      }
      if (event.event === 'error') {
        throw new SandboxProviderError(
          'CloudflareSandboxClient failed to execute command.',
          {
            provider: 'cloudflare',
            operation: 'execute command',
            sandboxId: this.endpoint.sandboxId,
            cause: event.data || 'unknown error',
          },
        );
      }
    };

    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      const text = decoder.decode(chunk.value, { stream: true });
      buffer += text;
      rawStream += text;
      const { events, remaining } = splitCompleteSseEvents(buffer);
      buffer = remaining;
      for (const part of events) {
        const event = parseSseEvent(part);
        if (!event) {
          continue;
        }
        processEvent(event);
      }
    }
    const finalText = decoder.decode();
    buffer += finalText;
    rawStream += finalText;
    for (const part of collectSseEvents(buffer)) {
      const event = parseSseEvent(part);
      if (event) {
        processEvent(event);
      }
    }
    if (options.requireExit && exitCode === undefined) {
      throw new SandboxProviderError(
        'Cloudflare did not confirm workspace command completion.',
        { provider: 'cloudflare', operation: 'workspace archive' },
      );
    }
    if (exitCode === undefined && !stdout && !stderr && rawStream.trim()) {
      throw new SandboxProviderError(
        'CloudflareSandboxClient failed to execute command.',
        {
          provider: 'cloudflare',
          operation: 'execute command',
          sandboxId: this.endpoint.sandboxId,
          cause: formatCloudflareResponseBody(rawStream),
        },
      );
    }

    const output = [stdout.trimEnd(), stderr.trimEnd()]
      .filter((value) => value.length > 0)
      .join('\n');
    if (exitCode === undefined && output.length === 0) {
      const cause = formatCloudflareResponseBody(rawStream);
      if (cause) {
        throw new SandboxProviderError(
          'CloudflareSandboxClient failed to execute command.',
          {
            provider: 'cloudflare',
            operation: 'execute command',
            sandboxId: this.endpoint.sandboxId,
            cause,
          },
        );
      }
    }

    return {
      exitCode: exitCode ?? 1,
      output,
      stdout,
      stderr,
    };
  }

  private async runAsCommandRunner(
    command: string,
    options: { runAs?: string } = {},
  ) {
    const result = await this.execShell(
      sandboxUserShellCommand(command, options.runAs, { login: false }),
    );
    return {
      status: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  private async readFileBytes(path: string): Promise<Uint8Array> {
    const response = await this.fetch(
      `/v1/sandbox/${this.endpoint.sandboxId}/file/${encodeSandboxPath(path)}`,
      {
        method: 'GET',
      },
    );
    if (response.status === 404) {
      throw new SandboxWorkspaceReadNotFoundError(
        `Cloudflare sandbox path not found: ${path}.`,
        {
          provider: 'cloudflare',
          sandboxId: this.endpoint.sandboxId,
          path,
          status: response.status,
        },
      );
    }
    if (!response.ok) {
      throw await cloudflareProviderHttpErrorWithBody('read file', response, {
        sandboxId: this.endpoint.sandboxId,
        path,
      });
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    return decodeStreamedPayload(bytes, response.headers);
  }

  private async writeFile(
    path: string,
    content: Uint8Array,
    timeoutMs?: number | null,
  ): Promise<void> {
    const response = await this.fetch(
      `/v1/sandbox/${this.endpoint.sandboxId}/file/${encodeSandboxPath(path)}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
        },
        body: toArrayBuffer(content),
      },
      timeoutMs,
    );
    if (!response.ok) {
      throw await cloudflareProviderHttpErrorWithBody('write file', response, {
        sandboxId: this.endpoint.sandboxId,
        path,
      });
    }
  }

  private async ensureParentDir(path: string): Promise<void> {
    const parent = posixDirname(path);
    if (parent !== '.' && parent !== '/') {
      await this.mkdirPath(parent, 'create parent directory');
    }
  }

  private async mkdirPath(path: string, operation: string): Promise<void> {
    const result = await this.execShell(`mkdir -p -- ${shellQuote(path)}`);
    if (result.exitCode !== 0) {
      throw new SandboxProviderError(
        'CloudflareSandboxClient failed to create directory.',
        {
          provider: 'cloudflare',
          operation,
          sandboxId: this.endpoint.sandboxId,
          path,
          exitCode: result.exitCode,
          output: result.output,
        },
      );
    }
  }

  private async fetch(
    path: string,
    init: RequestInit,
    timeoutMs?: number | null,
  ): Promise<Response> {
    const headers = new Headers(init.headers ?? {});
    const apiKey = this.apiKey;
    if (apiKey) {
      headers.set('Authorization', `Bearer ${apiKey}`);
    }
    const requestTimeoutMs =
      timeoutMs === null
        ? undefined
        : (timeoutMs ??
          this.state.timeouts?.requestTimeoutMs ??
          this.state.requestTimeoutMs);
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    if (typeof requestTimeoutMs === 'number' && !init.signal) {
      controller = new AbortController();
      timeoutId = setTimeout(() => {
        controller?.abort();
      }, requestTimeoutMs);
    }
    try {
      return await withProviderError(
        'CloudflareSandboxClient',
        'cloudflare',
        'request worker',
        async () =>
          await fetch(`${this.endpoint.workerUrl}${path}`, {
            ...init,
            headers,
            ...(controller ? { signal: controller.signal } : {}),
          }),
        {
          sandboxId: this.endpoint.sandboxId,
          path,
          method: init.method ?? 'GET',
        },
      );
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  private async resolveRemotePath(
    path?: string,
    options: RemoteSandboxPathOptions = {},
  ): Promise<string> {
    return await validateRemoteSandboxPathForManifest({
      manifest: this.state.manifest,
      path,
      options,
      runCommand: async (command) => {
        const result = await this.execShell(command);
        return {
          status: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        };
      },
    });
  }
}

/**
 * @see {@link https://developers.cloudflare.com/sandbox/ | Sandbox SDK overview}.
 * @see {@link https://developers.cloudflare.com/sandbox/get-started/ | Getting started}.
 * @see {@link https://developers.cloudflare.com/sandbox/concepts/architecture/ | Sandbox architecture}.
 */
export class CloudflareSandboxClient implements SandboxClient<
  CloudflareSandboxClientOptions,
  CloudflareSandboxSessionState
> {
  readonly backendId = 'cloudflare';
  readonly serializedSessionStateRequiresFreshCreation = true;
  private readonly options: Partial<CloudflareSandboxClientOptions>;
  // Only trusted creation can bind a worker override and its credential.
  readonly #liveWorkers = new WeakMap<
    CloudflareSandboxSessionState,
    CloudflareEndpoint & { apiKey: string | undefined }
  >();
  private static readonly deserializedSessionStates =
    new WeakSet<CloudflareSandboxSessionState>();

  constructor(options: Partial<CloudflareSandboxClientOptions> = {}) {
    this.options = options;
  }

  canReusePreservedOwnedSession(
    state: CloudflareSandboxSessionState,
    options: SandboxPreservedSessionReuseOptions<CloudflareSandboxClientOptions> = {},
  ): boolean {
    const resolvedOptions = {
      ...this.options,
      ...options.clientOptions,
    };
    return (
      (!liveBuckets.get(state)?.opaque || Boolean(state.mounts?.length)) &&
      stableJsonStringify(state.mounts ?? []) ===
        stableJsonStringify(resolvedOptions.mounts ?? [])
    );
  }

  async create(
    args?: SandboxClientCreateArgs | Manifest,
    manifestOptions?: SandboxClientOptions,
  ): Promise<CloudflareSandboxSession> {
    const createArgs = normalizeSandboxClientCreateArgs(
      args,
      manifestOptions as CloudflareSandboxClientOptions | undefined,
    );
    const archiveLimits = resolveCreateArchiveLimits(
      createArgs.archiveLimits,
      (createArgs.options as CloudflareSandboxClientOptions | undefined)
        ?.archiveLimits,
      this.options.archiveLimits,
    );
    assertCoreSnapshotUnsupported(
      'CloudflareSandboxClient',
      createArgs.snapshot,
    );
    const manifest = createArgs.manifest;
    const resolvedOptions = {
      ...this.options,
      ...(createArgs.options as Partial<CloudflareSandboxClientOptions>),
    };
    const timeouts = resolveCloudflareTimeouts(resolvedOptions);
    const workerUrl = resolvedOptions.workerUrl;
    if (!workerUrl) {
      throw new UserError(
        'CloudflareSandboxClient requires options.workerUrl.',
      );
    }
    assertCloudflareManifestRoot(manifest);
    assertSandboxManifestMetadataSupported(
      'CloudflareSandboxClient',
      manifest,
      MOUNT_MANIFEST_METADATA_SUPPORT,
    );
    assertCloudflareManifestMountsSupported(manifest);

    return await withSandboxSpan(
      'sandbox.start',
      {
        backend_id: this.backendId,
      },
      async () => {
        const environment = await materializeEnvironment(manifest);
        const headers = new Headers();
        headers.set('Content-Type', 'application/json');
        const apiKey =
          resolvedOptions.apiKey ?? loadEnv().CLOUDFLARE_SANDBOX_API_KEY;
        if (apiKey) {
          headers.set('Authorization', `Bearer ${apiKey}`);
        }

        const normalizedWorkerUrl = normalizeCloudflareWorkerUrl(
          workerUrl,
          'options.workerUrl',
        );
        // Snapshot the wire options before dispatch. Callers may reuse the options array.
        const mounts =
          resolvedOptions.mounts && structuredClone(resolvedOptions.mounts);
        const response = await withProviderError(
          'CloudflareSandboxClient',
          'cloudflare',
          'create sandbox',
          async () =>
            await fetchWithOptionalTimeout(
              `${normalizedWorkerUrl}/v1/sandbox`,
              {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  ...(resolvedOptions.exposedPorts
                    ? { exposedPorts: resolvedOptions.exposedPorts }
                    : {}),
                  ...(typeof timeouts.execTimeoutMs === 'number'
                    ? { timeoutMs: timeouts.execTimeoutMs }
                    : {}),
                  ...(typeof timeouts.createTimeoutMs === 'number'
                    ? { createTimeoutMs: timeouts.createTimeoutMs }
                    : {}),
                  ...(mounts ? { mounts } : {}),
                }),
              },
              timeouts.createTimeoutMs ?? timeouts.requestTimeoutMs,
            ),
          { workerUrl: normalizedWorkerUrl },
        );
        if (!response.ok) {
          throw await cloudflareProviderHttpErrorWithBody(
            'create sandbox',
            response,
            {
              workerUrl: normalizedWorkerUrl,
            },
          );
        }
        const payload = await withProviderError(
          'CloudflareSandboxClient',
          'cloudflare',
          'parse create response',
          async () => (await response.json()) as { id?: unknown },
          { workerUrl: normalizedWorkerUrl },
        );
        const sandboxId = normalizeCloudflareCreatedSandboxId(
          payload.id,
          normalizedWorkerUrl,
        );

        const session = new CloudflareSandboxSession({
          apiKey,
          concurrencyLimits: createArgs.concurrencyLimits,
          archiveLimits,
          state: {
            manifest,
            workerUrl,
            sandboxId,
            configuredExposedPorts: resolvedOptions.exposedPorts,
            timeoutMs: resolvedOptions.timeoutMs,
            createTimeoutMs: timeouts.createTimeoutMs,
            requestTimeoutMs: timeouts.requestTimeoutMs,
            timeouts,
            mounts,
            environment,
          },
        });
        // A successful create starts a fresh attachment lifetime.
        const buckets = liveBuckets.get(session.state)!;
        backendBuckets.set(buckets.key, buckets);
        try {
          await session.applyManifest(manifest);
        } catch (error) {
          await closeRemoteSessionOnManifestError('Cloudflare', session, error);
        }
        this.#liveWorkers.set(session.state, {
          workerUrl: normalizedWorkerUrl,
          sandboxId,
          apiKey,
        });
        return session;
      },
    );
  }

  async serializeSessionState(
    state: CloudflareSandboxSessionState,
  ): Promise<Record<string, unknown>> {
    const { mounts: _mounts, ...persistentState } = state;
    return serializeRemoteSandboxSessionState(
      {
        ...persistentState,
        ...(liveBuckets.get(state)?.opaque || state.mounts?.length
          ? { [NON_RESUMABLE_MOUNT_AUTHORITY_KEY]: true }
          : {}),
      },
      state,
    );
  }

  canPersistOwnedSessionState(): boolean {
    return false;
  }

  async deserializeSessionState(
    state: Record<string, unknown>,
  ): Promise<CloudflareSandboxSessionState> {
    const baseState = await rehydrateRemoteSandboxSessionStateValues(state);
    const deserializedState: CloudflareSandboxSessionState = {
      ...state,
      ...baseState,
      workerUrl: readString(state, 'workerUrl'),
      sandboxId: readString(state, 'sandboxId'),
      configuredExposedPorts: readOptionalNumberArray(
        state.configuredExposedPorts,
      ),
      timeoutMs: readOptionalNumber(state, 'timeoutMs'),
      createTimeoutMs: readOptionalNumber(state, 'createTimeoutMs'),
      requestTimeoutMs: readOptionalNumber(state, 'requestTimeoutMs'),
      timeouts: resolveCloudflareTimeouts({
        timeoutMs: readOptionalNumber(state, 'timeoutMs'),
        createTimeoutMs: readOptionalNumber(state, 'createTimeoutMs'),
        requestTimeoutMs: readOptionalNumber(state, 'requestTimeoutMs'),
        timeouts: isRecord(state.timeouts)
          ? (state.timeouts as CloudflareSandboxTimeouts)
          : undefined,
      }),
      mounts: readOptionalRecordArray(state.mounts),
    };
    CloudflareSandboxClient.deserializedSessionStates.add(deserializedState);
    return deserializedState;
  }

  async resume(
    state: CloudflareSandboxSessionState,
  ): Promise<CloudflareSandboxSession> {
    if (CloudflareSandboxClient.deserializedSessionStates.has(state)) {
      throw new UserError(
        'CloudflareSandboxClient cannot safely resume persisted session state. Create a fresh sandbox from current trusted options.',
      );
    }
    assertRemoteSandboxSessionStateCanResume(state);
    const sandboxId = normalizeCloudflarePersistedSandboxId(
      (state as Record<string, unknown>).sandboxId,
    );
    const originalUrl = state.workerUrl;
    const workerUrl = normalizeCloudflareWorkerUrl(
      originalUrl,
      'persisted workerUrl',
    );
    const live = this.#liveWorkers.get(state);
    if (
      live &&
      (live.workerUrl !== workerUrl || live.sandboxId !== sandboxId)
    ) {
      throw new UserError(
        'Cloudflare resume requires the original trusted workerUrl and sandbox ID.',
      );
    }
    // An empty or absent credential at creation must not fall back to another key.
    const apiKey = live
      ? live.apiKey
      : (this.options.apiKey ?? loadEnv().CLOUDFLARE_SANDBOX_API_KEY);
    if (
      !live &&
      apiKey &&
      (!this.options.workerUrl ||
        workerUrl !==
          normalizeCloudflareWorkerUrl(this.options.workerUrl, 'workerUrl'))
    ) {
      throw new UserError(
        'Cloudflare resume with credentials requires a matching trusted workerUrl on the client.',
      );
    }
    assertCloudflareManifestRoot(state.manifest);
    assertSandboxManifestMetadataSupported(
      'CloudflareSandboxClient',
      state.manifest,
      MOUNT_MANIFEST_METADATA_SUPPORT,
    );
    assertCloudflareManifestMountsSupported(state.manifest);

    const session = new CloudflareSandboxSession({
      archiveLimits: this.options.archiveLimits,
      state: { ...state, sandboxId, workerUrl: originalUrl },
      apiKey,
    });
    if (!(await session.running())) {
      throw new UserError(
        `Cloudflare sandbox ${sandboxId} is no longer running.`,
      );
    }
    const buckets = joinBackendBuckets(session.state);
    if (!liveBuckets.has(state)) liveBuckets.set(state, buckets);
    if (live) this.#liveWorkers.set(session.state, live);
    return session;
  }
}

function buildShellCommand(
  command: string,
  environment: Record<string, string>,
  cwd: string,
): string {
  const exports = Object.entries(environment).map(([key, value]) => {
    assertShellEnvironmentName(key);
    return `export ${key}=${shellQuote(value)}`;
  });
  return `cd ${shellQuote(cwd)} || exit $?\n${[...exports, command].join(' && ')}`;
}

function encodeSandboxPath(path: string): string {
  return path.replace(/^\//, '').split('/').map(encodeURIComponent).join('/');
}

function resolveCloudflareTimeouts(
  options: Pick<
    CloudflareSandboxClientOptions,
    'timeoutMs' | 'createTimeoutMs' | 'requestTimeoutMs' | 'timeouts'
  >,
): CloudflareSandboxTimeouts {
  return {
    ...options.timeouts,
    execTimeoutMs: options.timeouts?.execTimeoutMs ?? options.timeoutMs,
    createTimeoutMs:
      options.timeouts?.createTimeoutMs ?? options.createTimeoutMs,
    requestTimeoutMs:
      options.timeouts?.requestTimeoutMs ?? options.requestTimeoutMs,
  };
}

function normalizeCloudflareWorkerUrl(
  workerUrl: string,
  source: string,
): string {
  let url: URL;
  try {
    url = new URL(workerUrl);
  } catch {
    throw new UserError(
      `Cloudflare sandbox ${source} must be an absolute http(s) URL.`,
    );
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.search ||
    url.hash
  ) {
    throw new UserError(
      `Cloudflare sandbox ${source} must be an absolute http(s) URL.`,
    );
  }
  return url.href.replace(/\/$/u, '');
}

const CLOUDFLARE_SANDBOX_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;

function normalizeCloudflareCreatedSandboxId(
  sandboxId: unknown,
  workerUrl: string,
): string {
  if (isValidCloudflareSandboxId(sandboxId)) {
    return sandboxId;
  }
  throw new SandboxProviderError(
    'CloudflareSandboxClient failed to create sandbox.',
    {
      provider: 'cloudflare',
      operation: 'create sandbox',
      workerUrl,
      cause: 'invalid sandbox id',
    },
  );
}

function normalizeCloudflarePersistedSandboxId(sandboxId: unknown): string {
  if (sandboxId === undefined || sandboxId === null || sandboxId === '') {
    throw new UserError(
      'Cloudflare sandbox resume requires a persisted sandboxId.',
    );
  }
  if (isValidCloudflareSandboxId(sandboxId)) {
    return sandboxId;
  }
  throw new UserError(
    'Cloudflare sandbox persisted sandboxId must be a safe path segment.',
  );
}

function isValidCloudflareSandboxId(sandboxId: unknown): sandboxId is string {
  return (
    typeof sandboxId === 'string' &&
    CLOUDFLARE_SANDBOX_ID_PATTERN.test(sandboxId)
  );
}

async function fetchWithOptionalTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number | undefined,
): Promise<Response> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  if (typeof timeoutMs === 'number' && !init.signal) {
    controller = new AbortController();
    timeoutId = setTimeout(() => {
      controller?.abort();
    }, timeoutMs);
  }
  try {
    return await fetch(input, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

function buildCloudflarePtyWebSocketUrl(
  state: CloudflareEndpoint,
  apiKey?: string,
): string {
  const base = state.workerUrl.replace(/\/$/u, '');
  const wsBase = base.replace(/^https:/u, 'wss:').replace(/^http:/u, 'ws:');
  const url = new URL(`${wsBase}/v1/sandbox/${state.sandboxId}/pty`);
  url.searchParams.set('cols', '80');
  url.searchParams.set('rows', '24');
  if (apiKey) {
    url.searchParams.set('authorization', `Bearer ${apiKey}`);
  }
  return url.toString();
}

function buildCloudflarePtyWebSocketHeaders(
  apiKey?: string,
): Record<string, string> | undefined {
  if (apiKey) {
    return {
      Authorization: `Bearer ${apiKey}`,
    };
  }
  return undefined;
}

function assertCloudflareManifestRoot(manifest: Manifest): void {
  if (manifest.root !== '/workspace') {
    throw new UserError(
      'Cloudflare sandboxes currently require manifest.root="/workspace".',
    );
  }
}

function assertCloudflareManifestMountsSupported(manifest: Manifest): void {
  for (const { entry, mountPath } of manifest.mountTargets()) {
    if (!isCloudflareBucketMountEntry(entry)) {
      throw new SandboxUnsupportedFeatureError(
        'CloudflareSandboxClient only supports CloudflareBucketMountStrategy mount entries.',
        {
          provider: 'cloudflare',
          feature: 'entry.mountStrategy',
          path: mountPath,
          mountType: entry.type,
          strategyType: entry.mountStrategy?.type,
        },
      );
    }
    buildCloudflareBucketMountConfig(entry);
  }
}

async function cloudflareMountError(args: {
  response: Response;
  message: string;
  mountPath: string;
  bucket?: string;
}): Promise<SandboxMountError> {
  const payload = (await args.response.json().catch(() => ({}))) as {
    error?: unknown;
  };
  return new SandboxMountError(args.message, {
    provider: 'cloudflare',
    mountPath: args.mountPath,
    ...(args.bucket ? { bucket: args.bucket } : {}),
    status: args.response.status,
    reason:
      typeof payload.error === 'string'
        ? payload.error
        : `HTTP ${args.response.status}`,
  });
}

async function cloudflareProviderHttpErrorWithBody(
  operation: string,
  response: Response,
  context: Record<string, unknown> = {},
): Promise<SandboxProviderError> {
  const cause = await readCloudflareErrorBody(response);
  return new SandboxProviderError(
    `CloudflareSandboxClient failed to ${operation}${cause ? `: ${cause}` : ''}`,
    {
      provider: 'cloudflare',
      operation,
      status: response.status,
      retryable: cloudflareRetryabilityForStatus(response.status),
      ...context,
      ...(cause ? { cause } : {}),
    },
  );
}

function cloudflareRetryabilityForStatus(status: number): boolean | null {
  if (status === 500 || status === 503) {
    return true;
  }
  if (status === 400) {
    return false;
  }
  return null;
}

async function readCloudflareErrorBody(
  response: Response,
): Promise<string | undefined> {
  const body = await response.text().catch(() => '');
  const formatted = formatCloudflareResponseBody(body);
  if (formatted && formatted !== 'Not a JSON error response.') {
    return formatted;
  }
  return body.trim()
    ? `HTTP ${response.status}: ${truncateCloudflareErrorBody(body.trim())}`
    : `HTTP ${response.status}`;
}

function formatCloudflareResponseBody(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const payload = JSON.parse(trimmed) as unknown;
    if (isRecord(payload)) {
      const error = payload.error;
      const code = payload.code;
      if (typeof error === 'string' && typeof code === 'string') {
        return `${code}: ${error}`;
      }
      if (typeof error === 'string') {
        return error;
      }
    }
  } catch {
    // Fall through to raw text.
  }
  return truncateCloudflareErrorBody(trimmed);
}

function truncateCloudflareErrorBody(body: string): string {
  return body.length > 500 ? `${body.slice(0, 497)}...` : body;
}

function waitForCloudflarePtyReady(socket: PtyWebSocket): {
  promise: Promise<void>;
  dispose: () => void;
} {
  let dispose = () => {};
  const promise = new Promise<void>((resolve, reject) => {
    let removeMessage = () => {};
    let removeClose = () => {};
    let removeError = () => {};
    const timer = setTimeout(() => {
      cleanup();
      reject(new UserError('CloudflareSandboxClient PTY ready timed out.'));
    }, 30_000);
    const cleanup = () => {
      clearTimeout(timer);
      removeMessage();
      removeClose();
      removeError();
    };
    dispose = cleanup;
    removeMessage = addPtyWebSocketListener(socket, 'message', (event) => {
      const payload = parseCloudflarePtyControlPayload(event);
      if (isRecord(payload)) {
        if (payload.type === 'ready') {
          cleanup();
          resolve();
          return;
        }
        if (payload.type === 'error') {
          cleanup();
          reject(new UserError(cloudflarePtyReadyErrorMessage(payload)));
        }
      }
    });
    removeClose = addPtyWebSocketListener(socket, 'close', () => {
      cleanup();
      reject(
        new UserError(
          'CloudflareSandboxClient PTY WebSocket closed before ready.',
        ),
      );
    });
    removeError = addPtyWebSocketListener(socket, 'error', () => {
      cleanup();
      reject(new UserError('CloudflareSandboxClient PTY WebSocket failed.'));
    });
  });
  return { promise, dispose };
}

function cloudflarePtyReadyErrorMessage(
  payload: Record<string, unknown>,
): string {
  const message = payload.message;
  return typeof message === 'string' && message.length > 0
    ? `CloudflareSandboxClient PTY failed before ready: ${message}`
    : 'CloudflareSandboxClient PTY failed before ready.';
}

function handleCloudflarePtyMessage(
  entry: PtyProcessEntry,
  event: unknown,
): void {
  const payload = parseCloudflarePtyControlPayload(event);
  if (isRecord(payload)) {
    if (payload.type === 'ready') {
      return;
    }
    if (payload.type === 'exit') {
      // The exit frame reports status; later frames may still carry PTY bytes.
      entry.exitCode = typeof payload.code === 'number' ? payload.code : null;
      return;
    }
    if (payload.type === 'error') {
      const message = payload.message;
      if (typeof message === 'string') {
        appendPtyOutput(entry, message);
      }
      if (!entry.outputClosed) {
        closePtyOutput(entry, entry.exitCode ?? 1);
      }
      return;
    }
  }

  const data = webSocketEventData(event);
  if (typeof data === 'string') {
    appendPtyOutput(entry, data);
    return;
  }
  if (data instanceof ArrayBuffer) {
    appendPtyOutput(entry, data);
    return;
  }
  if (ArrayBuffer.isView(data)) {
    appendPtyOutput(
      entry,
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
}

function parseCloudflarePtyControlPayload(event: unknown): unknown {
  const text = webSocketEventText(event);
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseSseEvent(chunk: string): { event: string; data: string } | null {
  const lines = chunk
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return null;
  }

  let event = 'message';
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith('event:')) {
      event = line.slice('event:'.length).trim();
      continue;
    }
    if (line.startsWith('data:')) {
      data.push(line.slice('data:'.length).trim());
    }
  }
  return {
    event,
    data: data.join('\n'),
  };
}

function splitCompleteSseEvents(buffer: string): {
  events: string[];
  remaining: string;
} {
  const events: string[] = [];
  const delimiterPattern = /\r\n\r\n|\n\n|\r\r/gu;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = delimiterPattern.exec(buffer))) {
    events.push(buffer.slice(start, match.index));
    start = match.index + match[0].length;
  }
  return {
    events,
    remaining: buffer.slice(start),
  };
}

function collectSseEvents(text: string): string[] {
  const { events, remaining } = splitCompleteSseEvents(text);
  if (remaining.trim().length > 0) {
    events.push(remaining);
  }
  return events;
}

function decodeBase64Text(value: string): string {
  return new TextDecoder().decode(decodeBase64Bytes(value));
}

const STREAMED_PAYLOAD_SSE_SNIFF_BYTES = 256;

function decodeStreamedPayload(
  body: Uint8Array,
  headers?: Headers,
): Uint8Array {
  if (!shouldParseStreamedPayloadAsSse(body, headers)) {
    return body;
  }

  const text = new TextDecoder().decode(body);
  if (!startsWithSseFrame(text)) {
    return body;
  }
  const events = collectSseEvents(text);
  const chunkData: string[] = [];
  let isBinary = false;

  for (const rawEvent of events) {
    const event = parseSseEvent(rawEvent);
    if (!event) {
      continue;
    }
    if (event.event === 'metadata') {
      try {
        const payload = JSON.parse(event.data) as { isBinary?: boolean };
        isBinary = Boolean(payload.isBinary);
      } catch {
        // Ignore malformed metadata and fall back to treating the payload as text.
      }
      continue;
    }
    if (event.event === 'chunk') {
      chunkData.push(event.data);
    }
  }

  if (!isBinary || chunkData.length === 0) {
    return body;
  }

  let chunks: Uint8Array[];
  try {
    chunks = chunkData.map((data) => decodeBase64Bytes(data));
  } catch (error) {
    throw new SandboxProviderError(
      'CloudflareSandboxClient received an invalid binary stream payload.',
      {
        provider: 'cloudflare',
        operation: 'decode streamed payload',
        cause: error instanceof Error ? error.message : String(error),
      },
    );
  }

  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function shouldParseStreamedPayloadAsSse(
  body: Uint8Array,
  headers?: Headers,
): boolean {
  const contentType = headers?.get('Content-Type')?.toLowerCase() ?? '';
  if (contentType.split(';', 1)[0]?.trim() === 'text/event-stream') {
    return true;
  }
  const prefix = body.subarray(
    0,
    Math.min(body.byteLength, STREAMED_PAYLOAD_SSE_SNIFF_BYTES),
  );
  return startsWithSseFrame(new TextDecoder().decode(prefix));
}

function startsWithSseFrame(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith(':') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('event:') ||
    trimmed.startsWith('id:') ||
    trimmed.startsWith('retry:')
  );
}

function decodeBase64Bytes(value: string): Uint8Array {
  const binary = atob(value.replace(/\s+/gu, ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function webSocketEventData(event: unknown): unknown {
  return event && typeof event === 'object' && 'data' in event
    ? (event as { data?: unknown }).data
    : event;
}

function webSocketEventText(event: unknown): string | undefined {
  const data = webSocketEventData(event);
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return undefined;
}
