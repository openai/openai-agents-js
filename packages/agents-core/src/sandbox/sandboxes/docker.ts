import { UserError } from '../../errors';
import type {
  ApplyPatchOperation,
  ApplyPatchResult,
  Editor,
} from '../../editor';
import type { ToolOutputImage } from '../../tool';
import { applyDiff } from '../../utils/applyDiff';
import {
  SandboxArchiveError,
  SandboxConfigurationError,
  SandboxLifecycleError,
  SandboxMountError,
  SandboxUnsupportedFeatureError,
  SandboxWorkspaceReadNotFoundError,
} from '../errors';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Header, Pax } from 'tar';
import {
  type AzureBlobMount,
  type BoxMount,
  type Entry,
  type GCSMount,
  type InContainerMountStrategy,
  type Mount,
  type R2Mount,
  type S3Mount,
  type TypedMount,
  isMount,
} from '../entries';
import type {
  SandboxClient,
  SandboxClientOptions,
  SandboxClientCreateArgs,
  SandboxArchiveLimits,
  SandboxClientResumeOptions,
  SandboxConcurrencyLimits,
  SandboxPreservedSessionReuseOptions,
  SandboxSessionSerializationOptions,
  SandboxSessionResumeValidationInput,
} from '../client';
import {
  normalizeSandboxClientCreateArgs,
  resolveSandboxArchiveLimits,
} from '../client';
import {
  cloneManifest,
  copyManifestMountCredentialExposurePolicy,
  isEnvValueReference,
  Manifest,
} from '../manifest';
import {
  WorkspacePathPolicy,
  type ResolveSandboxPathOptions,
} from '../workspacePaths';
import {
  getRecordedExposedPortEndpoint,
  normalizeExposedPort,
  recordExposedPortEndpoint,
  type ExposedPortEndpoint,
  type ListDirectoryArgs,
  type MaterializeEntryArgs,
  type ReadFileArgs,
  type SandboxDirectoryEntry,
  type ViewImageArgs,
  type WorkspaceArchiveOptions,
} from '../session';
import type { LocalSandboxSnapshotSpec } from './types';
import {
  UnixLocalSandboxSession,
  type UnixLocalSandboxSessionState,
} from './unixLocal';
import { permissionsForSandboxEntry } from '../permissions';
import {
  assertLocalWorkspaceManifestMetadataSupported,
  joinSandboxLogicalPath,
  materializeLocalWorkspaceManifest,
  materializeLocalWorkspaceManifestMounts,
  restoreLocalWorkspaceManifestStickyPermissions,
  pathExists,
  readLocalWorkspaceEntry,
  type LocalWorkspaceContent,
} from './shared/localWorkspace';
import {
  assertHostPathGrantsRebound,
  assertMountCredentialsRebound,
  mergeManifestEntryDelta,
  mergeManifestDelta,
  sanitizeEnvironmentForPersistence,
  serializeHostPathGrantRedactionMetadata,
  serializeMountCredentialRedactionMetadata,
  serializeManifest,
} from './shared/manifestPersistence';
import {
  assertExistingMountTopologyPreserved,
  assertNoDockerInContainerMounts,
  assertSandboxSessionStateUsable,
  assertSandboxStateGenerationUnchanged,
  captureLiveMountCredentialAuthority,
  captureSandboxStateGeneration,
  isSandboxSessionStateUnsafe,
  liveMountEnvironmentAuthorityMatches,
  manifestHasInContainerMounts,
  recordLiveMountCredentialAuthority,
  sanitizeMountCredentialEnvironmentForPersistence,
  validateMountCredentialBoundaries,
  validateMountEnvironmentCredentialBoundaries,
  withExclusiveSandboxManifestMutation,
} from '../mountSecurity';
import { imageOutputFromBytes, MAX_VIEW_IMAGE_BYTES } from '../shared/media';
import {
  canReuseLocalSnapshotWorkspace,
  localSnapshotIsRestorable,
  localSnapshotMountTargets,
  type LocalSnapshotState,
  persistLocalSnapshot,
  restoreLocalSnapshotToWorkspace,
  serializeLocalSnapshotSpec,
} from './shared/localSnapshots';
import { spawnInPseudoTerminal } from './shared/pty';
import { preparedFileIO } from './shared/unixLocalFiles';
import {
  formatSandboxProcessError,
  runSandboxProcess,
  type SandboxProcessResult,
} from './shared/runProcess';
import { resolveFallbackShellCommand } from './shared/shellCommand';
import { shellQuote } from '../shared/shell';
import {
  probeSandboxDirectoryExists,
  probeSandboxPathExists,
} from '../shared/pathProbe';
import {
  deserializeLocalSandboxSessionStateValues,
  normalizeExposedPorts,
} from './shared/sessionStateValues';
import {
  isStringRecord,
  readOptionalNumberArray,
  readOptionalString,
  readString,
  readStringArray,
} from '../shared/typeGuards';
import { validateCredentialPair as validateSandboxCredentialPair } from '../shared/credentials';
import {
  isHostPathWithinRoot,
  sandboxPathGrantHostPath,
} from '../shared/hostPath';
import {
  getRunStateSessionTrustedConfig,
  isRunStateSessionState,
} from '../internal/sessionStateTrust';
import { stableJsonStringify } from '../shared/stableJson';

const DEFAULT_DOCKER_IMAGE = 'python:3.14-slim';
const DEFAULT_CONTAINER_COMMAND =
  'trap "exit 0" TERM INT; while true; do sleep 3600; done';
const DOCKER_FAST_COMMAND_TIMEOUT_MS = 10_000;
const DOCKER_CONTAINER_START_TIMEOUT_MS = 2 * 60_000;
const DOCKER_CONTAINER_REMOVE_TIMEOUT_MS = 30_000;
const DOCKER_OWNERSHIP_LABEL = 'openai-agents-sandbox';
const DOCKER_SESSION_IDENTITY_LABEL = 'openai-agents-sandbox.session-identity';
const DOCKER_MOUNT_AUTHORITY_FINGERPRINT_LABEL =
  'openai-agents-sandbox.mount-authority-fingerprint';
const RESERVED_DOCKER_LABELS = new Set([
  DOCKER_OWNERSHIP_LABEL,
  DOCKER_SESSION_IDENTITY_LABEL,
  DOCKER_MOUNT_AUTHORITY_FINGERPRINT_LABEL,
]);

type DockerNetworkMode = 'none';

export interface DockerSandboxClientOptions extends SandboxClientOptions {
  image?: string;
  exposedPorts?: number[];
  networkMode?: DockerNetworkMode;
  /**
   * User-defined labels applied to created Docker containers.
   *
   * The SDK-owned ownership, session identity, and mount-authority labels are
   * reserved and cannot be overridden.
   */
  labels?: Record<string, string>;
  workspaceBaseDir?: string;
  snapshot?: LocalSandboxSnapshotSpec;
  concurrencyLimits?: SandboxConcurrencyLimits;
  archiveLimits?: SandboxArchiveLimits | null;
}

export interface DockerSandboxSessionState extends UnixLocalSandboxSessionState {
  sessionIdentity?: string;
  /**
   * Fingerprint of non-mount entries materialized before container creation.
   * Entries applied later at runtime are intentionally not included. This is
   * trusted same-process state and must not be serialized.
   */
  materializedEntriesFingerprint?: string;
  containerId: string;
  image: string;
  defaultUser?: string;
  configuredExposedPorts?: number[];
  networkMode?: DockerNetworkMode;
  labels?: Record<string, string>;
  dockerVolumeNames?: string[];
  snapshotExcludedPaths?: string[];
}

export class DockerSandboxSession extends UnixLocalSandboxSession<DockerSandboxSessionState> {
  private containerClosed = false;
  private closeAttempt?: Promise<void>;
  private readonly mountedPathGrants: Manifest['extraPathGrants'];

  constructor(args: {
    state: DockerSandboxSessionState;
    defaultShell?: string;
    archiveLimits?: SandboxArchiveLimits | null;
  }) {
    assertNoDockerInContainerMounts(args.state.manifest);
    // Container file APIs do not use a host file worker.
    super({ ...args, [preparedFileIO]: null });
    this.mountedPathGrants = args.state.manifest.extraPathGrants.map(
      (grant) => ({ ...grant }),
    );
    attachDockerSnapshotExcludedPaths(this.state, this.mountedPathGrants);
  }

  /** File APIs execute inside the container and never use the host Python backend. */
  override get fileIOBackend(): 'docker' {
    return 'docker';
  }

  override async resolveFilesystemRunAs(runAs?: string): Promise<undefined> {
    if (runAs && runAs.trim().length > 0) {
      throw new UserError(
        'DockerSandboxClient does not support runAs for host-side materialization. Use container file APIs or execCommand instead.',
      );
    }
    return undefined;
  }

  override createEditor(runAs?: string): Editor {
    this.assertSessionUsable();
    return new DockerSandboxEditor(this, runAs);
  }

  protected override assertSessionUsable(): void {
    super.assertSessionUsable();
    if (this.closeAttempt) {
      throw new UserError('Docker sandbox session is closed.');
    }
  }

  override async viewImage(args: ViewImageArgs): Promise<ToolOutputImage> {
    const bytes = await this.readDockerFileAs(args.path, args.runAs, {
      maxBytes: MAX_VIEW_IMAGE_BYTES,
      image: true,
    });
    return imageOutputFromBytes(args.path, bytes);
  }

  override async pathExists(path: string, runAs?: string): Promise<boolean> {
    const absolutePath = await this.validateContainerFilesystemPath(path);
    return await probeSandboxPathExists({
      path: absolutePath,
      runCommand: async (command) =>
        await this.runDockerFilesystemCommand(command, { runAs }),
    });
  }

  override async directoryExists(
    path: string,
    runAs?: string,
  ): Promise<boolean> {
    const absolutePath = await this.validateContainerFilesystemPath(path);
    return await probeSandboxDirectoryExists({
      path: absolutePath,
      runCommand: async (command) =>
        await this.runDockerFilesystemCommand(command, { runAs }),
    });
  }

  override async readFile(args: ReadFileArgs): Promise<Uint8Array> {
    const bytes = await this.readDockerFileAs(args.path, args.runAs);
    if (typeof args.maxBytes === 'number' && bytes.byteLength > args.maxBytes) {
      return bytes.subarray(0, args.maxBytes);
    }
    return bytes;
  }

  override async listDir(
    args: ListDirectoryArgs,
  ): Promise<SandboxDirectoryEntry[]> {
    const absolutePath = await this.validateContainerFilesystemPath(args.path);
    const output = await this.runReadableDockerFilesystemCommand(
      [
        `test -d ${shellQuote(absolutePath)} && find -H ${shellQuote(absolutePath)} -mindepth 1 -maxdepth 1 -printf '%y\\0%f\\0'`,
      ].join(' && '),
      { runAs: args.runAs },
      `list directory ${absolutePath}`,
      absolutePath,
    );
    const resolvedPath = new WorkspacePathPolicy({
      root: this.state.manifest.root,
      extraPathGrants: this.state.manifest.extraPathGrants,
    }).resolve(args.path);
    const logicalPath = resolvedPath.workspaceRelativePath ?? resolvedPath.path;
    const fields = output.split('\0');
    const entries: SandboxDirectoryEntry[] = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const kind = fields[index];
      const name = fields[index + 1]!;
      entries.push({
        name,
        path: logicalPath ? `${logicalPath}/${name}` : name,
        type: kind === 'd' ? 'dir' : kind === 'f' ? 'file' : 'other',
      });
    }
    return entries;
  }

  override async materializeEntry(args: MaterializeEntryArgs): Promise<void> {
    const entry = structuredClone(args.entry);
    await withExclusiveSandboxManifestMutation(this.state, async () => {
      this.assertSessionUsable();
      const logicalPath = this.resolveLogicalPath(args.path);
      const nextManifest = mergeManifestEntryDelta(
        this.state.manifest,
        logicalPath,
        entry,
      );
      assertNoDockerInContainerMounts(nextManifest);
      if (isMount(entry)) {
        throw new SandboxUnsupportedFeatureError(
          'Docker bind and volume mounts must be configured when creating the sandbox.',
        );
      }
      await this.resolveFilesystemRunAs(args.runAs);
      assertExistingMountTopologyPreserved(this.state.manifest, nextManifest);
      validateMountCredentialBoundaries(nextManifest);
      const permissions = await this.copyEntryIntoContainer(logicalPath, entry);
      await this.applyContainerCopyPermissions(permissions);
      recordLiveMountCredentialAuthority(nextManifest, this.state.manifest);
      this.state.manifest = nextManifest;
    });
  }

  private async copyEntryIntoContainer(
    logicalPath: string,
    entry: Entry,
    localSourceGrants = this.state.manifest.extraPathGrants,
    budget = new DockerResourceCopyBudget(this.archiveLimits),
  ): Promise<{ path: string; mode: number }[]> {
    const destination = this.resolveContainerFilesystemPath(logicalPath, {
      forWrite: true,
    });
    const execArgs = dockerResourceExecArgs(this);
    const permissions: { path: string; mode: number }[] = [];
    const gitSourceRoot = containsGitRepo(entry)
      ? await this.createPrivateGitSourceRoot()
      : undefined;
    const archive = this.readContainerCopyArchive(
      destination,
      readLocalWorkspaceEntry(entry, localSourceGrants, gitSourceRoot),
      execArgs,
      permissions,
      budget,
    );
    try {
      // Validate the first source and destination before starting the writer.
      const first = await archive.next();
      const input = Readable.from(
        (async function* () {
          if (!first.done) yield first.value;
          yield* archive;
        })(),
      );
      // Extraction runs as the sandbox user. Archive ownership cannot grant access.
      const result = await runDockerProcess(
        [
          ...execArgs,
          '/usr/bin/tar',
          '--extract',
          '--file=-',
          `--directory=${this.state.manifest.root}`,
          '--no-same-owner',
          '--same-permissions',
          '--overwrite',
          '--touch',
        ],
        input,
      );
      if (result.status !== 0) {
        throw new UserError(
          `DockerSandboxClient failed to copy entry: ${formatSandboxProcessError(result)}`,
        );
      }
      return permissions;
    } finally {
      // Stop the producer before removing a Git checkout it may still be reading.
      try {
        await archive.return();
      } finally {
        if (gitSourceRoot !== undefined) {
          await rm(gitSourceRoot, { recursive: true, force: true });
        }
      }
    }
  }

  private async applyContainerCopyPermissions(
    permissions: { path: string; mode: number }[],
  ): Promise<void> {
    const execArgs = dockerResourceExecArgs(this);
    // Apply configured modes after children, including mount directories.
    for (const item of permissions.reverse()) {
      await this.validateContainerCopyPath(item.path);
      const mode = await runDockerProcess([
        ...execArgs,
        'chmod',
        item.mode.toString(8),
        '--',
        item.path,
      ]);
      if (mode.status !== 0) {
        throw new UserError(
          `DockerSandboxClient failed to set entry permissions: ${formatSandboxProcessError(mode)}`,
        );
      }
    }
  }

  private async *readContainerCopyArchive(
    destination: string,
    contents: AsyncIterable<LocalWorkspaceContent>,
    execArgs: string[],
    permissions: { path: string; mode: number }[],
    budget: DockerResourceCopyBudget,
  ): AsyncGenerator<Uint8Array, void> {
    const creationMask = process.umask();
    const appendedDirectories = new Set<string>();
    for await (const content of contents) {
      const item = { ...content, path: posix.join(destination, content.path) };
      const parents: string[] = [];
      for (
        let parent = posix.dirname(item.path);
        parent !== this.state.manifest.root &&
        pathWithinDockerMount(parent, this.state.manifest.root);
        parent = posix.dirname(parent)
      )
        parents.unshift(parent);
      for (const path of parents) {
        if (appendedDirectories.has(path)) continue;
        budget.addMember(path, 0);
        yield* this.readContainerCopyEntry(
          execArgs,
          { type: 'dir', path },
          creationMask,
          budget,
        );
        appendedDirectories.add(path);
      }
      const size =
        item.type === 'file'
          ? 'chunks' in item
            ? item.size
            : item.content.byteLength
          : 0;
      budget.addMember(item.path, size);
      yield* this.readContainerCopyEntry(execArgs, item, creationMask, budget);
      if (item.type === 'dir') appendedDirectories.add(item.path);
      if (item.permissions !== undefined && item.type !== 'symlink') {
        permissions.push({ path: item.path, mode: item.permissions });
      }
    }
    budget.addInputBytes(1024);
    yield Buffer.alloc(1024);
  }

  private async createPrivateGitSourceRoot(): Promise<string> {
    const mounts = await inspectDockerBindMounts(this.state.containerId);
    if (mounts === undefined) {
      throw new UserError('Cannot verify a private Git temporary directory.');
    }
    const parent = await realpath(tmpdir());
    if (mounts.some((mount) => isHostPathWithinRoot(mount.source, parent))) {
      throw new SandboxUnsupportedFeatureError(
        'Git resources require a host temporary directory outside the sandbox mounts. Configure TMPDIR to an unshared directory.',
      );
    }
    return await mkdtemp(join(parent, 'openai-agents-git-source-'));
  }

  private async *readContainerCopyEntry(
    execArgs: string[],
    item: LocalWorkspaceContent,
    creationMask: number,
    budget: DockerResourceCopyBudget,
  ): AsyncGenerator<Uint8Array, void> {
    await this.validateContainerCopyPath(item.path);
    const result = await runDockerProcess([
      ...execArgs,
      'stat',
      '-c',
      '%f',
      '--',
      item.path,
    ]);
    let mode = (item.type === 'dir' ? 0o777 : 0o666) & ~creationMask;
    if (result.status === 0) {
      const existingMode = Number.parseInt(result.stdout.trim(), 16);
      if (
        (existingMode & 0o170000) !==
        (item.type === 'dir'
          ? 0o040000
          : item.type === 'file'
            ? 0o100000
            : 0o120000)
      ) {
        throw new UserError(
          `Entry destination has a conflicting file type: ${item.path}`,
        );
      }
      if (item.type === 'dir') {
        if (item.mustBeEmpty) {
          const contents = await runDockerProcess([
            ...execArgs,
            'find',
            item.path,
            '-mindepth',
            '1',
            '-maxdepth',
            '1',
            '-print',
            '-quit',
          ]);
          if (contents.status !== 0 || contents.stdout !== '') {
            throw new UserError(
              'git_repo destination must be an empty directory.',
            );
          }
        }
        // Do not ask tar to change an existing parent's mode or ownership.
        return;
      }
      mode = existingMode & 0o7777;
    } else if (
      result.status !== 1 ||
      !/: No such file or directory\n$/.test(result.stderr)
    ) {
      throw new UserError(
        `DockerSandboxClient failed to inspect entry destination: ${formatSandboxProcessError(result)}`,
      );
    }
    const size =
      item.type === 'file'
        ? 'chunks' in item
          ? item.size
          : item.content.byteLength
        : 0;
    const header = new Header({
      path: posix.relative(this.state.manifest.root, item.path) || '.',
      type:
        item.type === 'dir'
          ? 'Directory'
          : item.type === 'file'
            ? 'File'
            : 'SymbolicLink',
      ...(item.type === 'symlink' ? { linkpath: item.target } : {}),
      // Final directory modes are applied after all descendant chmod calls.
      mode:
        item.type === 'dir' && item.permissions !== undefined
          ? mode | 0o700
          : (item.permissions ?? mode),
      size,
      mtime: new Date(),
    });
    if (header.encode()) {
      const pax = new Pax(header).encode();
      budget.addInputBytes(pax.byteLength);
      yield pax;
    }
    budget.addInputBytes(512);
    yield header.block!;
    if (item.type === 'file') {
      if ('chunks' in item) {
        for await (const chunk of item.chunks) {
          budget.addInputBytes(chunk.byteLength);
          yield chunk;
        }
      } else {
        budget.addInputBytes(item.content.byteLength);
        yield item.content;
      }
      const padding = (512 - (size % 512)) % 512;
      budget.addInputBytes(padding);
      yield Buffer.alloc(padding);
    }
  }

  private async validateContainerCopyPath(path: string): Promise<void> {
    const output = await resolveTrustedDockerPath(
      this,
      path,
      'resolve an entry destination',
    );
    const resolved = output.endsWith('\n') ? output.slice(0, -1) : output;
    if (
      !resolved.startsWith('/') ||
      !pathWithinDockerMount(resolved, this.state.manifest.root)
    ) {
      throw new UserError('Entry destination escapes the workspace.');
    }
    // Source filenames are literal filesystem names, not normalized tool paths.
    this.assertContainerPathWritable(path);
    this.assertContainerPathWritable(resolved);
  }

  override async applyManifest(
    manifest: Manifest,
    runAs?: string,
  ): Promise<void> {
    const manifestSnapshot = cloneManifest(manifest);
    await withExclusiveSandboxManifestMutation(this.state, async () => {
      await this.applyDockerManifestExclusive(manifestSnapshot, runAs);
    });
  }

  private async applyDockerManifestExclusive(
    manifest: Manifest,
    runAs?: string,
  ): Promise<void> {
    const previousManifest = this.state.manifest;
    const nextManifest = mergeManifestDelta(this.state.manifest, manifest);
    assertExistingMountTopologyPreserved(this.state.manifest, nextManifest);
    validateMountCredentialBoundaries(nextManifest);
    assertNoDockerInContainerMounts(nextManifest);
    assertDockerManifestDeltaSupported(this.state.manifest, manifest);
    const environment = await manifest.resolveEnvironment();
    const nextEnvironment = {
      ...this.state.environment,
      ...environment,
    };
    validateMountEnvironmentCredentialBoundaries(nextManifest, nextEnvironment);
    await provisionDockerAccounts(this.state.containerId, manifest);
    const materializedManifest = stripDockerIdentityMetadata(manifest);
    const permissions: { path: string; mode: number }[][] = [];
    const budget = new DockerResourceCopyBudget(this.archiveLimits);
    for (const [path, entry] of Object.entries(materializedManifest.entries)) {
      permissions.push(
        await this.copyEntryIntoContainer(
          this.resolveLogicalPath(path),
          entry,
          nextManifest.extraPathGrants,
          budget,
        ),
      );
    }
    for (const entryPermissions of permissions) {
      await this.applyContainerCopyPermissions(entryPermissions);
    }
    if (runAs) {
      for (const path of Object.keys(manifest.entries)) {
        await this.chownContainerPath(
          this.resolveContainerFilesystemPath(path),
          runAs,
        );
      }
    }
    this.state.manifest = mergeDockerIdentityMetadata(
      mergeManifestDelta(this.state.manifest, materializedManifest),
      manifest,
    );
    this.state.environment = nextEnvironment;
    recordLiveMountCredentialAuthority(this.state.manifest, previousManifest);
  }

  override async resolveExposedPort(
    port: number,
  ): Promise<ExposedPortEndpoint> {
    this.assertSessionUsable();
    const containerPort = normalizeExposedPort(port);
    const configuredPorts = this.state.configuredExposedPorts ?? [];
    if (
      configuredPorts.length > 0 &&
      !configuredPorts.includes(containerPort)
    ) {
      throw new SandboxConfigurationError(
        `DockerSandboxClient was not configured to expose port ${containerPort}.`,
        {
          provider: 'DockerSandboxClient',
          port: containerPort,
          configuredPorts,
        },
      );
    }

    const recorded = getRecordedExposedPortEndpoint(this.state, containerPort);
    if (recorded) {
      return recorded;
    }

    const result = await runSandboxProcess(
      'docker',
      ['port', this.state.containerId, `${containerPort}/tcp`],
      {
        timeoutMs: DOCKER_FAST_COMMAND_TIMEOUT_MS,
      },
    );
    if (result.status !== 0) {
      throw new UserError(
        `Failed to resolve Docker exposed port ${containerPort}: ${formatSandboxProcessError(result)}`,
      );
    }

    return recordExposedPortEndpoint(
      this.state,
      {
        ...parseDockerPortBinding(result.stdout, containerPort),
        tls: false,
      },
      containerPort,
    );
  }

  protected override resolveCommandWorkdir(path?: string): string {
    const resolvedPath = new WorkspacePathPolicy({
      root: this.state.manifest.root,
      extraPathGrants: this.mountedPathGrants,
    }).resolve(path);
    if (resolvedPath.grant) {
      return resolvedPath.path;
    }
    const logicalPath = this.resolveLogicalPath(path);
    return joinSandboxLogicalPath(this.state.manifest.root, logicalPath);
  }

  protected override async spawnShellCommand(
    command: string,
    args: {
      cwd: string;
      logicalCwd: string;
      shell?: string;
      login: boolean;
      runAs?: string;
      tty?: boolean;
    },
  ): Promise<ChildProcessWithoutNullStreams> {
    const { shellPath, flag } = resolveFallbackShellCommand({
      shell: args.shell,
      defaultShell: this.defaultShell,
      login: args.login,
    });
    const dockerArgs = ['exec', '-i', '-w', args.cwd];
    if (args.tty) {
      dockerArgs.splice(2, 0, '-t');
    }
    for (const [key, value] of Object.entries(this.state.environment)) {
      dockerArgs.push('-e', `${key}=${value}`);
    }
    const runAs = args.runAs ?? this.state.defaultUser;
    if (runAs) {
      dockerArgs.push('-u', runAs);
    }
    dockerArgs.push(this.state.containerId, shellPath, flag, command);

    if (args.tty) {
      return spawnInPseudoTerminal('docker', dockerArgs);
    }

    return spawn('docker', dockerArgs, {
      stdio: 'pipe',
    });
  }

  protected override translateCommandInput(command: string): string {
    return command;
  }

  protected override translateCommandOutput(output: string): string {
    return output;
  }

  protected override async hydrateWorkspaceExclusive(
    data: string | ArrayBuffer | Uint8Array,
    options: WorkspaceArchiveOptions,
  ): Promise<void> {
    await withDockerWorkspaceAccess(this.state, (pauseMarker) =>
      this.hydratePausedWorkspace(data, options, pauseMarker),
    );
  }

  private async hydratePausedWorkspace(
    data: string | ArrayBuffer | Uint8Array,
    options: WorkspaceArchiveOptions,
    pauseMarker: string,
  ): Promise<void> {
    // The SDK lock cannot stop background processes from changing a parent
    // directory while the host replaces files in the bind-mounted workspace.
    const { containerId } = this.state;
    await setDockerWorkspacePause(containerId, 'pause');
    try {
      // Publish only a confirmed pause, before making any workspace changes.
      await mkdir(pauseMarker, { mode: 0o700 });
      this.assertSessionUsable();
      await super.hydrateWorkspaceExclusive(data, options);
    } catch (error) {
      try {
        await releaseDockerWorkspacePause(containerId, pauseMarker);
      } catch (cleanupError) {
        throw new SandboxLifecycleError(
          'Docker workspace restoration failed and the container could not be unpaused.',
          { errors: [error, cleanupError] },
        );
      }
      throw error;
    }
    await releaseDockerWorkspacePause(containerId, pauseMarker);
  }

  protected override async materializeRestoredWorkspaceMounts(): Promise<void> {
    await prepareDockerWorkspaceRoot(
      this.state.workspaceRootPath,
      this.state.manifest,
    );
    await materializeLocalWorkspaceManifestMounts(
      this.state.manifest,
      this.state.workspaceRootPath,
      {
        allowLocalBindMounts: false,
        allowIdentityMetadata: true,
        supportsMount: isSupportedDockerCreateMount,
        materializeMount: async ({ logicalPath, entry }) => {
          await materializeDockerMountPoint(
            this.state.workspaceRootPath,
            this.state.manifest.root,
            logicalPath,
            entry,
          );
        },
      },
    );
  }

  override resolveSandboxPath(
    path?: string,
    options: ResolveSandboxPathOptions = {},
  ): string {
    const mountPath = dockerVolumeMountContainingPath(
      this.state.manifest,
      path,
    );
    if (mountPath) {
      throw new UserError(
        `DockerSandboxClient cannot map Docker volume mount path "${path ?? mountPath}" to a host path. Use the session file APIs or execCommand for container-visible paths under "${mountPath}".`,
      );
    }
    return super.resolveSandboxPath(path, options);
  }

  resolveContainerFilesystemPath(
    path?: string,
    options: ResolveSandboxPathOptions = {},
  ): string {
    this.assertSessionUsable();
    const resolved = new WorkspacePathPolicy({
      root: this.state.manifest.root,
      extraPathGrants: this.state.manifest.extraPathGrants,
    }).resolve(path, options);
    const selectedGrant = resolved.grant;
    if (
      selectedGrant &&
      !this.mountedPathGrants.some(
        (grant) =>
          grant.path === selectedGrant.path &&
          grant.readOnly === selectedGrant.readOnly &&
          sandboxPathGrantHostPath(grant) ===
            sandboxPathGrantHostPath(selectedGrant),
      )
    ) {
      throw new UserError(
        `Docker path grant "${selectedGrant.path}" is not mounted. Resume or recreate the session before using it.`,
      );
    }
    if (options.forWrite) {
      this.assertContainerPathWritable(resolved.path);
    }
    return resolved.path;
  }

  private assertContainerPathWritable(path: string): void {
    const mount = this.state.manifest
      .mountTargets()
      .map(({ logicalPath, entry }) => ({
        path: resolveDockerMountPath(
          this.state.manifest.root,
          logicalPath,
          entry,
        ),
        entry,
      }))
      .sort((left, right) => right.path.length - left.path.length)
      .find((mount) => pathWithinDockerMount(path, mount.path));
    if (mount && (mount.entry.readOnly ?? true)) {
      throw new UserError(`Docker path "${path}" is inside a read-only mount.`);
    }
  }

  async validateContainerFilesystemPath(
    path?: string,
    options: ResolveSandboxPathOptions = {},
  ): Promise<string> {
    const absolutePath = this.resolveContainerFilesystemPath(path, options);
    const output = await resolveTrustedDockerPath(
      this,
      absolutePath,
      'resolve a filesystem path',
    );
    const resolved = output.endsWith('\n') ? output.slice(0, -1) : output;
    if (!resolved.startsWith('/')) {
      throw new UserError(
        'Docker filesystem path resolution returned an invalid path.',
      );
    }
    if (this.resolveContainerFilesystemPath(resolved, options) !== resolved) {
      throw new UserError(
        'Docker filesystem path normalization changed the resolved target.',
      );
    }
    // Keep leaf symlink identity for unlink and moves after checking its target.
    return this.resolveContainerFilesystemPath(path, options);
  }

  async readDockerFileAs(
    path: string,
    runAs?: string,
    limits?: { maxBytes: number; image?: boolean },
  ): Promise<Uint8Array> {
    path = await this.validateContainerFilesystemPath(path);
    const imageLimit = limits?.image ? limits.maxBytes : undefined;
    const fileGuard = `if [ -e ${shellQuote(path)} ] && [ ! -f ${shellQuote(path)} ]; then exit 67; fi; `;
    const imageGuard =
      imageLimit === undefined
        ? ''
        : `size=$(wc -c < ${shellQuote(path)}) || exit 1; if [ "$size" -gt ${imageLimit} ]; then exit 68; fi; `;
    const limit = limits?.maxBytes;
    // GNU base64 adds one newline per 76 encoded bytes, including the last line.
    const encodedBytes =
      limit === undefined ? undefined : Math.ceil(limit / 3) * 4;
    const output = await this.runReadableDockerFilesystemCommand(
      `${fileGuard}${imageGuard}base64 -- ${shellQuote(path)}`,
      {
        runAs,
        maxOutputBytes:
          encodedBytes === undefined
            ? undefined
            : encodedBytes + Math.ceil(encodedBytes / 76),
      },
      `read file ${path}`,
      path,
      imageLimit !== undefined,
    );
    const bytes = Buffer.from(output.replace(/\s+/gu, ''), 'base64');
    if (limit !== undefined && bytes.byteLength > limit) {
      throw new UserError(
        `Docker file exceeds the ${limit} byte read limit: ${path}`,
      );
    }
    return bytes;
  }

  private async runReadableDockerFilesystemCommand(
    command: string,
    options: { runAs?: string; maxOutputBytes?: number },
    action: string,
    path: string,
    image = false,
  ): Promise<string> {
    const result = await this.runDockerFilesystemCommand(command, options);
    if (result.status === 67)
      throw new UserError(
        `${image ? 'Image' : 'File'} path is not a file: ${path}`,
      );
    if (image) {
      if (result.status === 68)
        throw new UserError(`Image file exceeds the 10 MB limit: ${path}`);
    }
    if (result.status !== 0) {
      if (
        result.status === 1 &&
        !result.timedOut &&
        !result.signal &&
        !result.error
      ) {
        const exists = await probeSandboxPathExists({
          path,
          runCommand: async (command) =>
            await this.runDockerFilesystemCommand(command, options),
          createError: () =>
            new UserError(
              `DockerSandboxClient failed to ${action}: ${formatSandboxProcessError(result)}`,
            ),
        });
        if (!exists) {
          if (image) throw new UserError(`Image file not found: ${path}`);
          throw new SandboxWorkspaceReadNotFoundError(
            `DockerSandboxClient path does not exist: ${path}`,
            { path },
          );
        }
      }
      throw new UserError(
        `DockerSandboxClient failed to ${action}: ${formatSandboxProcessError(result)}`,
      );
    }
    return result.stdout;
  }

  async writeDockerTextFileAs(
    path: string,
    content: string,
    runAs?: string,
    exclusive = false,
    moveSource?: string,
  ): Promise<void> {
    path = await this.validateContainerFilesystemPath(path, { forWrite: true });
    const parent = dockerPosixDirname(path);
    const guard = exclusive
      ? `if [ -e ${shellQuote(path)} ] || [ -L ${shellQuote(path)} ]; then echo 'File already exists.' >&2; exit 1; fi; set -C; `
      : `if [ -e ${shellQuote(path)} ] && [ ! -f ${shellQuote(path)} ]; then echo 'Destination is not a regular file.' >&2; exit 1; fi; `;
    const moveGuard = moveSource
      ? `if [ ${shellQuote(moveSource)} -ef ${shellQuote(path)} ]; then echo 'Cannot move a file onto itself.' >&2; exit 1; fi; `
      : '';
    const write = `${moveGuard}${guard}cat > ${shellQuote(path)}`;
    await this.runCheckedDockerFilesystemCommand(
      parent === '/' || parent === '.'
        ? write
        : `mkdir -p -- ${shellQuote(parent)} && (${write})`,
      { runAs, input: content },
      `write file ${path}`,
    );
  }

  async deleteDockerPathAs(path: string, runAs?: string): Promise<void> {
    path = await this.validateContainerFilesystemPath(path, { forWrite: true });
    await this.runCheckedDockerFilesystemCommand(
      `rm -- ${shellQuote(path)}`,
      { runAs },
      `delete path ${path}`,
    );
  }

  async mkdirDockerPathAs(path: string, runAs?: string): Promise<void> {
    await this.runCheckedDockerFilesystemCommand(
      `mkdir -p -- ${shellQuote(path)}`,
      { runAs },
      `create directory ${path}`,
    );
  }

  async runDockerMountCommand(
    command: string,
    action: string,
    options: {
      input?: string | Uint8Array;
      environment?: Record<string, string>;
    } = {},
  ): Promise<string> {
    let result: SandboxProcessResult;
    try {
      result = await this.runDockerFilesystemCommand(command, {
        runAs: 'root',
        input: options.input,
        mountEnvironment: options.environment ?? this.state.environment,
      });
    } catch {
      throw new UserError(`DockerSandboxClient failed to ${action}.`);
    }
    if (result.status !== 0) {
      throw new UserError(
        `DockerSandboxClient failed to ${action} with exit status ${result.status}.`,
      );
    }
    return result.stdout;
  }

  private async chownContainerPath(path: string, runAs: string): Promise<void> {
    await this.runCheckedDockerFilesystemCommand(
      `chown -R ${shellQuote(runAs)}:${shellQuote(runAs)} -- ${shellQuote(path)}`,
      { runAs: 'root' },
      `set ownership on ${path}`,
    );
  }

  private async runCheckedDockerFilesystemCommand(
    command: string,
    options: {
      runAs?: string;
      input?: string | Uint8Array;
      redactProcessOutput?: boolean;
    } = {},
    action: string,
  ): Promise<string> {
    const result = await this.runDockerFilesystemCommand(command, options);
    if (result.status !== 0) {
      if (options.redactProcessOutput) {
        throw new UserError(
          `DockerSandboxClient failed to ${action} with exit status ${result.status}.`,
        );
      }
      throw new UserError(
        `DockerSandboxClient failed to ${action}: ${formatSandboxProcessError(result)}`,
      );
    }
    return result.stdout;
  }

  private async runDockerFilesystemCommand(
    command: string,
    options: {
      runAs?: string;
      input?: string | Uint8Array;
      mountEnvironment?: Record<string, string>;
      maxOutputBytes?: number;
    } = {},
  ): Promise<SandboxProcessResult> {
    this.assertSessionUsable();
    const dockerArgs = ['exec', '-i', '-w', '/'];
    if (options.mountEnvironment) {
      for (const [key, value] of Object.entries(options.mountEnvironment)) {
        dockerArgs.push('-e', `${key}=${value}`);
      }
    } else {
      dockerArgs.push(...dockerFileEnvironmentArgs(this.state.environment));
    }
    const runAs = options.runAs ?? this.state.defaultUser;
    if (runAs) {
      dockerArgs.push('-u', runAs);
    }
    dockerArgs.push(this.state.containerId);
    if (options.mountEnvironment) {
      dockerArgs.push('/bin/sh', '-lc', command);
    } else {
      dockerArgs.push(
        '/usr/bin/env',
        '-i',
        'PATH=/usr/bin:/bin',
        'LC_ALL=C',
        '/bin/sh',
        '-c',
        command,
      );
    }

    return await runDockerProcess(
      dockerArgs,
      options.input,
      options.maxOutputBytes,
    );
  }

  override async close(): Promise<void> {
    // Queue retries after the previous attempt releases the workspace lock.
    // Volume removal is best effort, so retry it even after a successful close.
    this.closeAttempt = this.closeAttempt
      ? this.closeAttempt.then(
          () => removeDockerVolumes(this.state.dockerVolumeNames ?? []),
          () => this.closeWorkspace(),
        )
      : this.closeWorkspace();
    await this.closeAttempt;
  }

  private async closeWorkspace(): Promise<void> {
    if (await pathExists(this.state.workspaceRootPath)) {
      return await withDockerWorkspaceAccess(this.state, (pauseMarker) =>
        this.closeContainerResources(pauseMarker),
      );
    }
    await this.closeContainerResources();
  }

  private async closeContainerResources(pauseMarker?: string): Promise<void> {
    let cleanupError: unknown;
    if (!this.containerClosed) {
      try {
        await removeDockerContainer(this.state.containerId, {
          ignoreMissing: true,
        });
        this.containerClosed = true;
        if (pauseMarker) await clearDockerPauseMarker(pauseMarker);
      } catch (error) {
        cleanupError = error;
      }
    }
    try {
      await removeDockerVolumes(this.state.dockerVolumeNames ?? []);
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      // A failed restart can restore the old path during Docker cleanup.
      // Only a close that acquired the workspace may delete it.
      if (pauseMarker) await super.close();
      else await super.stop();
    } catch (error) {
      cleanupError ??= error;
    }
    if (cleanupError) {
      throw cleanupError;
    }
  }
}

class DockerSandboxEditor implements Editor {
  constructor(
    private readonly session: DockerSandboxSession,
    private readonly runAs?: string,
  ) {}

  canAccessPathForEdit(path: string): boolean {
    try {
      this.session.resolveContainerFilesystemPath(path, { forWrite: true });
      return true;
    } catch {
      return false;
    }
  }

  async createFile(
    operation: Extract<ApplyPatchOperation, { type: 'create_file' }>,
  ): Promise<ApplyPatchResult> {
    this.session.resolveContainerFilesystemPath(operation.path, {
      forWrite: true,
    });
    const content = applyDiff('', operation.diff, 'create');
    await this.session.writeDockerTextFileAs(
      operation.path,
      content,
      this.runAs,
      true,
    );
    return {};
  }

  async updateFile(
    operation: Extract<ApplyPatchOperation, { type: 'update_file' }>,
  ): Promise<ApplyPatchResult> {
    const path = await this.session.validateContainerFilesystemPath(
      operation.path,
      {
        forWrite: true,
      },
    );
    const destination = operation.moveTo
      ? this.session.resolveContainerFilesystemPath(operation.moveTo, {
          forWrite: true,
        })
      : path;
    const current = new TextDecoder().decode(
      await this.session.readDockerFileAs(path, this.runAs, {
        maxBytes: 10 * 1024 * 1024,
      }),
    );
    const next = applyDiff(current, operation.diff);
    await this.session.writeDockerTextFileAs(
      destination,
      next,
      this.runAs,
      false,
      destination !== path ? path : undefined,
    );
    if (operation.moveTo && destination !== path) {
      await this.session.deleteDockerPathAs(path, this.runAs);
    }
    return {};
  }

  async deleteFile(
    operation: Extract<ApplyPatchOperation, { type: 'delete_file' }>,
  ): Promise<ApplyPatchResult> {
    await this.session.deleteDockerPathAs(operation.path, this.runAs);
    return {};
  }
}

/**
 * Docker file APIs run inside a running container using its default user or runAs.
 * They require /bin/sh and standard GNU filesystem utilities, including realpath.
 * Resource materialization also requires GNU tar inside the container.
 * Editor updates reject source files larger than 10 MB before applying changes.
 * File helpers use an isolated environment. Application commands retain their configured environment.
 * Configure storage at creation with a Docker volume driver or a trusted host bind.
 * Docker does not support inContainerMountStrategy(), including for read-only mounts.
 * File operations do not use host Python or fall back to host paths. Path grants
 * added after creation become container-visible only after resume or recreation.
 */
export class DockerSandboxClient implements SandboxClient<
  DockerSandboxClientOptions,
  DockerSandboxSessionState
> {
  readonly backendId = 'docker';
  readonly supportsDefaultOptions = true;
  private readonly options: DockerSandboxClientOptions;
  private readonly failedCreateCleanupTokens = new Map<
    string,
    StartedDockerCleanupToken
  >();

  constructor(options: DockerSandboxClientOptions = {}) {
    this.options = {
      ...options,
      ...(options.labels === undefined
        ? {}
        : {
            labels: normalizeDockerLabels(
              options.labels,
              'DockerSandboxClient labels',
            ),
          }),
    };
  }

  async create(
    args?: SandboxClientCreateArgs<DockerSandboxClientOptions> | Manifest,
    manifestOptions?: DockerSandboxClientOptions,
  ): Promise<DockerSandboxSession> {
    const createArgs = normalizeSandboxClientCreateArgs(args, manifestOptions);
    const manifest = createArgs.manifest;
    assertDockerManifestSupported(manifest);
    const resolvedOptions = {
      ...this.options,
      ...createArgs.options,
      ...(createArgs.snapshot
        ? { snapshot: createArgs.snapshot as LocalSandboxSnapshotSpec }
        : {}),
      ...(createArgs.concurrencyLimits
        ? { concurrencyLimits: createArgs.concurrencyLimits }
        : {}),
      ...(createArgs.archiveLimits !== undefined
        ? { archiveLimits: createArgs.archiveLimits }
        : {}),
    };
    const { configuredExposedPorts, networkMode } =
      resolveDockerNetworkConfiguration(this.options, createArgs.options);
    const labels = resolveDockerLabels(this.options, createArgs.options);
    const environment = await manifest.resolveEnvironment();
    validateMountEnvironmentCredentialBoundaries(manifest, environment);
    await ensureDockerAvailable();
    await this.retryFailedCreateCleanups();
    const workspaceRootPath = await mkdtemp(
      join(
        resolvedOptions.workspaceBaseDir ?? tmpdir(),
        'openai-agents-docker-sandbox-',
      ),
    );

    await materializeLocalWorkspaceManifest(manifest, workspaceRootPath, {
      concurrencyLimits: resolvedOptions.concurrencyLimits,
      allowLocalBindMounts: false,
      allowIdentityMetadata: true,
      supportsMount: isSupportedDockerCreateMount,
      materializeMount: async ({ logicalPath, entry }) => {
        await materializeDockerMountPoint(
          workspaceRootPath,
          manifest.root,
          logicalPath,
          entry,
        );
      },
    });
    await prepareDockerWorkspaceRoot(workspaceRootPath, manifest);
    const image = resolvedOptions.image ?? DEFAULT_DOCKER_IMAGE;
    const defaultUser = getHostDockerUser();
    const sessionIdentity = randomUUID();
    const container = await startDockerContainer({
      image,
      manifest,
      manifestRoot: manifest.root,
      workspaceRootPath,
      sessionIdentity,
      environment,
      defaultUser,
      exposedPorts: configuredExposedPorts,
      networkMode,
      labels,
    });
    try {
      const session = new DockerSandboxSession({
        state: {
          sessionIdentity,
          materializedEntriesFingerprint:
            dockerMaterializedEntriesFingerprint(manifest),
          manifest,
          workspaceRootPath,
          workspaceRootOwned: true,
          environment,
          snapshotSpec: resolvedOptions.snapshot ?? null,
          snapshot: null,
          image,
          containerId: container.containerId,
          defaultUser,
          configuredExposedPorts,
          networkMode,
          labels: { ...labels },
          dockerVolumeNames: container.volumeNames,
        },
        archiveLimits: resolvedOptions.archiveLimits,
      });
      await provisionDockerAccounts(container.containerId, manifest);
      captureLiveMountCredentialAuthority(manifest, environment);
      return session;
    } catch (error) {
      const cleanupToken = {
        containerId: container.containerId,
        volumeNames: container.volumeNames,
        workspaceRootPath,
        removeWorkspace: true,
      } satisfies StartedDockerCleanupToken;
      this.failedCreateCleanupTokens.set(container.containerId, cleanupToken);
      try {
        await cleanupStartedDockerContainer(cleanupToken);
        this.failedCreateCleanupTokens.delete(container.containerId);
      } catch (cleanupError) {
        throw new SandboxLifecycleError(
          'Docker sandbox creation failed and cleanup could not complete.',
          { errors: [error, cleanupError] },
        );
      }
      throw error;
    }
  }

  async resume(
    state: DockerSandboxSessionState,
    options: SandboxClientResumeOptions<DockerSandboxClientOptions> = {},
  ): Promise<DockerSandboxSession> {
    const trustedConfig = getRunStateSessionTrustedConfig(state);
    this.validateSessionStateForResume(
      {
        source: trustedConfig ? 'runState' : 'explicit',
        state,
      },
      trustedConfig
        ? {
            ...options,
            clientOptions: trustedConfig.clientOptions as
              DockerSandboxClientOptions | undefined,
          }
        : options,
    );
    let resumeState = state;
    if (!isRunStateSessionState(state)) {
      const { configuredExposedPorts, networkMode } =
        resolveDockerNetworkConfiguration(
          this.options,
          options.clientOptions,
          state,
        );
      if (
        state.networkMode !== networkMode ||
        !dockerExposedPortSetsEqual(
          state.configuredExposedPorts ?? [],
          configuredExposedPorts,
        )
      ) {
        resumeState = {
          ...state,
          configuredExposedPorts,
          networkMode,
          exposedPorts: undefined,
        };
      }
      const labels = resolveDockerLabels(
        this.options,
        options.clientOptions,
        state,
      );
      resumeState = {
        ...resumeState,
        labels,
      };
    }
    assertMountCredentialsRebound(resumeState);
    assertHostPathGrantsRebound(resumeState);
    assertDockerManifestSupported(resumeState.manifest);
    validateMountEnvironmentCredentialBoundaries(
      resumeState.manifest,
      resumeState.environment,
    );
    await ensureDockerAvailable();
    await this.retryFailedCreateCleanups();
    const archiveLimits =
      options.archiveLimits === undefined
        ? this.options.archiveLimits
        : options.archiveLimits;
    const restoredState = await this.restoreIfNeeded(
      resumeState,
      archiveLimits,
    );

    return new DockerSandboxSession({
      state: restoredState,
      archiveLimits,
    });
  }

  validateSessionStateForResume(
    input: SandboxSessionResumeValidationInput<DockerSandboxSessionState>,
    options: SandboxClientResumeOptions<DockerSandboxClientOptions> = {},
  ): void {
    const configuredExposedPorts =
      input.source === 'explicit'
        ? normalizeExposedPorts(input.state.configuredExposedPorts)
        : normalizeExposedPorts(
            readOptionalNumberArray(input.state.configuredExposedPorts),
          );
    const networkMode = validateDockerNetworkConfiguration(
      input.state.networkMode,
      configuredExposedPorts,
    );
    resolveDockerNetworkConfiguration(
      this.options,
      options.clientOptions,
      input.source === 'explicit'
        ? { configuredExposedPorts, networkMode }
        : undefined,
    );
    const persistedLabels = normalizeDockerLabels(
      input.state.labels,
      'Docker sandbox session state labels',
    );
    resolveDockerLabels(
      this.options,
      options.clientOptions,
      input.source === 'explicit' ? { labels: persistedLabels } : undefined,
    );
  }

  async canReusePreservedOwnedSession(
    state: DockerSandboxSessionState,
    options: SandboxPreservedSessionReuseOptions<DockerSandboxClientOptions> = {},
  ): Promise<boolean> {
    validateDockerNetworkConfiguration(
      state.networkMode,
      state.configuredExposedPorts,
    );
    if (isSandboxSessionStateUnsafe(state)) {
      return false;
    }
    if (isRunStateSessionState(state)) {
      return false;
    }
    if (manifestHasInContainerMounts(state.manifest)) {
      return false;
    }
    if (
      !liveMountEnvironmentAuthorityMatches(
        state.manifest,
        state.manifest,
        state.environment,
      )
    ) {
      return false;
    }
    const resolvedOptions = {
      ...this.options,
      ...options.clientOptions,
    };
    try {
      resolveDockerLabels(this.options, options.clientOptions, state);
    } catch {
      return false;
    }
    const { configuredExposedPorts, networkMode } =
      resolveDockerNetworkConfiguration(this.options, options.clientOptions);
    if (
      state.image !== (resolvedOptions.image ?? DEFAULT_DOCKER_IMAGE) ||
      !dockerExposedPortSetsEqual(
        state.configuredExposedPorts ?? [],
        configuredExposedPorts,
      ) ||
      state.networkMode !== networkMode
    ) {
      return false;
    }
    if (options.revalidateManifestEntries === true) {
      if (state.materializedEntriesFingerprint === undefined) {
        return false;
      }
      if (
        state.materializedEntriesFingerprint !==
        dockerMaterializedEntriesFingerprint(state.manifest)
      ) {
        throw new UserError(
          'Docker sandbox resume cannot apply changes to non-mount manifest entries. Start a fresh sandbox session instead.',
        );
      }
    }
    let inspection: DockerContainerReuseInspection;
    try {
      if ((await inspectContainerState(state.containerId)) !== 'running') {
        return false;
      }
      inspection = await inspectRunningDockerContainerForReuse(state);
    } catch {
      return false;
    }
    return inspection.reusable;
  }

  async serializeSessionState(
    state: DockerSandboxSessionState,
    options: SandboxSessionSerializationOptions = {},
  ): Promise<Record<string, unknown>> {
    assertSandboxSessionStateUsable(state);
    const labels = normalizeDockerLabels(
      state.labels,
      'Docker sandbox session state labels',
    );
    validateMountEnvironmentCredentialBoundaries(
      state.manifest,
      state.environment,
    );
    const stateGeneration = captureSandboxStateGeneration(state);
    const snapshotSpec = state.snapshotSpec ?? this.options.snapshot ?? null;
    attachDockerSnapshotExcludedPaths(state);
    const snapshot = await persistLocalSnapshot(
      'DockerSandboxClient',
      state,
      snapshotSpec,
    );
    state.snapshotSpec = snapshotSpec;
    if (
      options.preserveOwnedSession === true &&
      options.reuseLiveSession === false &&
      options.willCloseAfterSerialize === true &&
      snapshot === null
    ) {
      throw new UserError(
        'Docker sandbox session cannot be preserved after live reuse was rejected because no restorable snapshot is configured.',
      );
    }

    const sanitizedMountEnvironment =
      sanitizeMountCredentialEnvironmentForPersistence(state);
    const serialized = {
      ...serializeHostPathGrantRedactionMetadata(state),
      ...serializeMountCredentialRedactionMetadata(state),
      manifest: serializeManifest(sanitizedMountEnvironment.manifest),
      sessionIdentity: state.sessionIdentity,
      workspaceRootPath: state.workspaceRootPath,
      workspaceRootOwned: state.workspaceRootOwned,
      environment: sanitizeEnvironmentForPersistence(sanitizedMountEnvironment),
      snapshotSpec: serializeLocalSnapshotSpec(snapshotSpec),
      snapshot,
      snapshotFingerprint: state.snapshotFingerprint ?? null,
      snapshotFingerprintVersion: state.snapshotFingerprintVersion ?? null,
      image: state.image,
      containerId: state.containerId,
      defaultUser: state.defaultUser,
      configuredExposedPorts: state.configuredExposedPorts ?? [],
      ...(state.networkMode !== undefined
        ? { networkMode: state.networkMode }
        : {}),
      labels,
      dockerVolumeNames: state.dockerVolumeNames ?? [],
      exposedPorts: state.exposedPorts ?? null,
    };
    assertSandboxStateGenerationUnchanged(state, stateGeneration);
    return serialized;
  }

  async deserializeSessionState(
    state: Record<string, unknown>,
  ): Promise<DockerSandboxSessionState> {
    const configuredExposedPorts = normalizeExposedPorts(
      readOptionalNumberArray(state.configuredExposedPorts),
    );
    const networkMode = validateDockerNetworkConfiguration(
      state.networkMode,
      configuredExposedPorts,
    );
    const baseState = await deserializeLocalSandboxSessionStateValues(
      state,
      this.options.snapshot,
    );
    return {
      ...baseState,
      sessionIdentity: readOptionalString(state, 'sessionIdentity'),
      image: readString(state, 'image'),
      containerId: readString(state, 'containerId'),
      defaultUser:
        readOptionalString(state, 'defaultUser') ?? getHostDockerUser(),
      networkMode,
      labels: normalizeDockerLabels(
        state.labels,
        'Serialized Docker sandbox session state labels',
      ),
      dockerVolumeNames: readStringArray(state.dockerVolumeNames),
    };
  }

  private async restoreIfNeeded(
    state: DockerSandboxSessionState,
    archiveLimits?: SandboxArchiveLimits | null,
  ): Promise<DockerSandboxSessionState> {
    if (isRunStateSessionState(state)) {
      const trustedConfig = getRunStateSessionTrustedConfig(state);
      const resolvedOptions: DockerSandboxClientOptions = {
        ...this.options,
        ...(trustedConfig?.clientOptions as
          DockerSandboxClientOptions | undefined),
      };
      const { configuredExposedPorts, networkMode } =
        resolveDockerNetworkConfiguration(
          this.options,
          trustedConfig?.clientOptions as
            DockerSandboxClientOptions | undefined,
        );
      const labels = resolveDockerLabels(
        this.options,
        trustedConfig?.clientOptions as DockerSandboxClientOptions | undefined,
      );
      const trustedState: DockerSandboxSessionState = {
        ...state,
        sessionIdentity: undefined,
        materializedEntriesFingerprint: undefined,
        image: resolvedOptions.image ?? DEFAULT_DOCKER_IMAGE,
        environment: await resolveDockerRunStateEnvironment(state),
        snapshotSpec:
          (trustedConfig?.snapshot as LocalSandboxSnapshotSpec | undefined) ??
          resolvedOptions.snapshot ??
          null,
        defaultUser: getHostDockerUser(),
        configuredExposedPorts,
        networkMode,
        labels,
        dockerVolumeNames: [],
        exposedPorts: undefined,
      };
      attachDockerSnapshotExcludedPaths(
        trustedState,
        trustedState.manifest.extraPathGrants,
      );
      if (!(await localSnapshotIsRestorable(trustedState))) {
        throw new UserError(
          'Docker sandbox resources are unavailable and no local snapshot could be restored.',
        );
      }
      return await this.restoreSnapshotIntoNewWorkspace(
        trustedState,
        archiveLimits,
        { workspaceBaseDir: resolvedOptions.workspaceBaseDir },
      );
    }
    if (await pathExists(state.workspaceRootPath)) {
      return await withDockerWorkspaceAccess(state, (pauseMarker) =>
        this.resumeExplicitWorkspace(state, pauseMarker, archiveLimits),
      );
    }
    return await this.resumeExplicitWorkspace(state, undefined, archiveLimits);
  }

  private async resumeExplicitWorkspace(
    state: DockerSandboxSessionState,
    pauseMarker: string | undefined,
    archiveLimits?: SandboxArchiveLimits | null,
  ): Promise<DockerSandboxSessionState> {
    const workspaceExists = pauseMarker !== undefined;
    const status = await inspectContainerState(state.containerId);
    if (status === 'paused') {
      // Only the lock holder may finish an interrupted SDK restoration. Never
      // unpause or replace an externally paused or unverified container.
      const marker = pauseMarker
        ? await lstat(pauseMarker).catch(() => undefined)
        : undefined;
      if (
        !pauseMarker ||
        !marker?.isDirectory() ||
        (process.getuid && marker.uid !== process.getuid())
      ) {
        throw new SandboxLifecycleError(
          'Cannot resume a paused Docker container without a verified SDK workspace pause.',
        );
      }
    } else if (pauseMarker) {
      await clearDockerPauseMarker(pauseMarker);
    }
    // A paused container still owns its binds. Use the same reuse and
    // replacement checks, keeping it paused until reuse or removal.
    const containerRunning = status === 'running' || status === 'paused';

    // A recreation binds the current manifest grants, including any added
    // after the previous container started. Leave the live session unchanged.
    if (!workspaceExists || !containerRunning) {
      state = { ...state };
      attachDockerSnapshotExcludedPaths(state, state.manifest.extraPathGrants);
    }
    if (workspaceExists && (state.workspaceRootOwned || status !== undefined)) {
      if (containerRunning) {
        const inspection = await inspectRunningDockerContainerForReuse(state);
        if (inspection.reusable) {
          if (status === 'paused' && pauseMarker) {
            await releaseDockerWorkspacePause(state.containerId, pauseMarker);
          }
          return state;
        }
        if (
          inspection.ownershipVerified &&
          inspection.requiredLabelsMatch === false
        ) {
          throw new UserError(
            'Existing Docker sandbox labels do not match required labels. Start a fresh sandbox session instead.',
          );
        }
        if (!inspection.ownershipVerified) {
          throw new UserError(
            'Docker sandbox container identity could not be verified. Refusing to resume or replace the running container.',
          );
        }
      }

      // Validate the checkpoint before consuming the only evidence that a
      // borrowed directory can be handed to a new container.
      const missingPredecessor = new UserError(
        'Docker workspace is no longer available for reuse.',
      );
      let removed = false;
      const retire = async () => {
        if (removed) return;
        const confirmed = await this.cleanupDockerResources(state);
        if (status === 'paused') await clearDockerPauseMarker(pauseMarker);
        if (!state.workspaceRootOwned && !confirmed) throw missingPredecessor;
        removed = true;
      };
      try {
        if (
          !containerRunning &&
          !(await canReuseLocalSnapshotWorkspace(state))
        ) {
          await restoreLocalSnapshotToWorkspace(
            state,
            state.workspaceRootPath,
            {
              archiveLimits,
              beforeClear: retire,
            },
          );
          await retire();
          await restoreLocalWorkspaceManifestStickyPermissions(
            state.manifest,
            state.workspaceRootPath,
          );
        } else {
          await retire();
        }
        return await this.restartExistingWorkspace(state);
      } catch (error) {
        if (error !== missingPredecessor) throw error;
      }
    } else if (containerRunning) {
      const labels = await inspectDockerContainerLabels(state.containerId);
      if (!dockerContainerIdentityMatches(state.sessionIdentity, labels)) {
        throw new UserError(
          'Docker sandbox container identity could not be verified. Refusing to resume or replace the running container.',
        );
      }
      if (!dockerRequiredLabelsMatch(state.labels, labels)) {
        throw new UserError(
          'Existing Docker sandbox labels do not match required labels. Start a fresh sandbox session instead.',
        );
      }
    }
    if (!(await localSnapshotIsRestorable(state))) {
      throw new UserError(
        'Docker sandbox resources are unavailable and no local snapshot could be restored.',
      );
    }
    return await this.restoreSnapshotIntoNewWorkspace(state, archiveLimits, {
      replaceExisting: !workspaceExists,
    });
  }

  private async restartExistingWorkspace(
    state: DockerSandboxSessionState,
  ): Promise<DockerSandboxSessionState> {
    const original = state.workspaceRootPath;
    if (!state.workspaceRootOwned) {
      return await this.restartContainer(state, original);
    }

    // Consume the old path before binding the successor. A saved state and
    // its original close handler must never address the new container's files.
    // Keep the full UUID within the 35 bytes used by the original mkdtemp name.
    const recoveryDirectory = `oa-${randomUUID().replace(/-/gu, '')}`;
    const next = join(dirname(original), recoveryDirectory);
    await rename(original, next);
    try {
      return await this.restartContainer(state, next);
    } catch (error) {
      // Keep an uncertain or still-running replacement isolated.
      if (error instanceof DockerWorkspaceInUseError) {
        throw new SandboxLifecycleError(error.message, {
          ...error.details,
          recoveryDirectory,
        });
      }
      try {
        await rename(next, original);
      } catch (rollbackError) {
        throw new SandboxLifecycleError(
          'Failed to restore the Docker workspace after restart failed.',
          { recoveryDirectory, errors: [error, rollbackError] },
        );
      }
      throw error;
    }
  }

  private async restoreSnapshotIntoNewWorkspace(
    state: DockerSandboxSessionState,
    archiveLimits?: SandboxArchiveLimits | null,
    options?: { workspaceBaseDir?: string; replaceExisting?: boolean },
  ): Promise<DockerSandboxSessionState> {
    const workspaceBaseDir =
      options?.workspaceBaseDir ?? this.options.workspaceBaseDir;
    const workspaceRootPath = await mkdtemp(
      join(workspaceBaseDir ?? tmpdir(), 'openai-agents-docker-sandbox-'),
    );
    try {
      const restoredState = await restoreLocalSnapshotToWorkspace(
        {
          ...state,
          workspaceRootPath,
          workspaceRootOwned: true,
        },
        workspaceRootPath,
        { archiveLimits },
      );
      await restoreLocalWorkspaceManifestStickyPermissions(
        restoredState.manifest,
        workspaceRootPath,
      );
      if (options?.replaceExisting) {
        await this.cleanupDockerResources(state);
      }
      return await this.restartContainer(restoredState, workspaceRootPath);
    } catch (error) {
      if (error instanceof DockerWorkspaceInUseError) {
        throw new SandboxLifecycleError(error.message, {
          ...error.details,
          recoveryDirectory: basename(workspaceRootPath),
        });
      }
      await rm(workspaceRootPath, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  private async cleanupDockerResources(
    state: DockerSandboxSessionState,
  ): Promise<boolean> {
    const removed = await removeDockerContainer(state.containerId, {
      ignoreMissing: true,
    });
    await removeDockerVolumes(state.dockerVolumeNames ?? []);
    return removed;
  }

  private async restartContainer(
    state: DockerSandboxSessionState,
    workspaceRootPath: string,
  ): Promise<DockerSandboxSessionState> {
    await materializeLocalWorkspaceManifestMounts(
      state.manifest,
      workspaceRootPath,
      {
        allowLocalBindMounts: false,
        allowIdentityMetadata: true,
        supportsMount: isSupportedDockerCreateMount,
        materializeMount: async ({ logicalPath, entry }) => {
          await materializeDockerMountPoint(
            workspaceRootPath,
            state.manifest.root,
            logicalPath,
            entry,
          );
        },
      },
    );
    await prepareDockerWorkspaceRoot(workspaceRootPath, state.manifest);
    const sessionIdentity = state.sessionIdentity ?? randomUUID();
    const container = await startDockerContainer({
      image: state.image,
      manifest: state.manifest,
      manifestRoot: state.manifest.root,
      workspaceRootPath,
      sessionIdentity,
      environment: state.environment,
      defaultUser: state.defaultUser,
      exposedPorts: state.configuredExposedPorts,
      networkMode: state.networkMode,
      labels: normalizeDockerLabels(
        state.labels,
        'Docker sandbox session state labels',
      ),
    });
    const nextState = {
      ...state,
      sessionIdentity,
      materializedEntriesFingerprint: dockerMaterializedEntriesFingerprint(
        state.manifest,
      ),
      workspaceRootPath,
      containerId: container.containerId,
      labels: normalizeDockerLabels(
        state.labels,
        'Docker sandbox session state labels',
      ),
      dockerVolumeNames: container.volumeNames,
      exposedPorts: undefined,
    };
    const cleanupToken = {
      containerId: container.containerId,
      volumeNames: container.volumeNames,
      workspaceRootPath,
      removeWorkspace: false,
    } satisfies StartedDockerCleanupToken;
    try {
      await provisionDockerAccounts(container.containerId, state.manifest);
    } catch (error) {
      try {
        await cleanupStartedDockerContainer(cleanupToken);
      } catch (cleanupError) {
        this.failedCreateCleanupTokens.set(container.containerId, cleanupToken);
        throw new DockerWorkspaceInUseError(
          'Docker sandbox restart failed and cleanup could not complete.',
          { errors: [error, cleanupError] },
        );
      }
      throw error;
    }
    return nextState;
  }

  private async retryFailedCreateCleanups(): Promise<void> {
    for (const [containerId, cleanupToken] of this.failedCreateCleanupTokens) {
      await cleanupStartedDockerContainer(cleanupToken);
      this.failedCreateCleanupTokens.delete(containerId);
    }
  }
}

type StartedDockerCleanupToken = {
  containerId: string;
  volumeNames: string[];
  workspaceRootPath: string;
  removeWorkspace: boolean;
};

async function cleanupStartedDockerContainer(
  args: StartedDockerCleanupToken,
): Promise<void> {
  let containerRemovalError: unknown;
  try {
    await removeDockerContainer(args.containerId, { ignoreMissing: true });
  } catch (error) {
    containerRemovalError = error;
  }
  await removeDockerVolumes(args.volumeNames);
  if (args.removeWorkspace) {
    await rm(args.workspaceRootPath, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
  if (containerRemovalError) {
    throw containerRemovalError;
  }
}

async function resolveDockerRunStateEnvironment(
  state: DockerSandboxSessionState,
): Promise<Record<string, string>> {
  return Object.fromEntries(
    await Promise.all(
      Object.entries(state.manifest.environment).map(async ([key, value]) => [
        key,
        isEnvValueReference(value) && typeof state.environment[key] === 'string'
          ? state.environment[key]
          : await value.resolve(),
      ]),
    ),
  );
}

function assertDockerManifestSupported(manifest: Manifest): void {
  validateMountCredentialBoundaries(manifest);
  assertNoDockerInContainerMounts(manifest);
  assertDockerManifestRootSupported(manifest);
  for (const grant of manifest.extraPathGrants) {
    sandboxPathGrantHostPath(grant);
  }
  assertLocalWorkspaceManifestMetadataSupported(
    'DockerSandboxClient',
    manifest,
    {
      allowLocalBindMounts: false,
      allowIdentityMetadata: true,
      supportsMount: isSupportedDockerCreateMount,
    },
  );
}

type DockerContainerReuseInspection = {
  ownershipVerified: boolean;
  reusable: boolean;
  requiredLabelsMatch?: boolean;
};

async function inspectRunningDockerContainerForReuse(
  state: DockerSandboxSessionState,
): Promise<DockerContainerReuseInspection> {
  const labels = await inspectDockerContainerLabels(state.containerId);
  const sessionIdentity = state.sessionIdentity;
  if (!labels) {
    return { ownershipVerified: false, reusable: false };
  }
  if (!sessionIdentity) {
    return await inspectLegacyDockerContainerForReuse(state, labels);
  }
  if (!dockerContainerIdentityMatches(sessionIdentity, labels)) {
    return { ownershipVerified: false, reusable: false };
  }
  if (!dockerRequiredLabelsMatch(state.labels, labels)) {
    return {
      ownershipVerified: true,
      reusable: false,
      requiredLabelsMatch: false,
    };
  }
  const workspaceMountBeforeInspect = await resolveDockerWorkspaceMount(
    state.workspaceRootPath,
    state.manifest.root,
  );
  const pathGrantMountsBeforeInspect = await resolveDockerPathGrantMounts(
    state.manifest,
  );
  const manifestBindMountsBeforeInspect = await resolveDockerManifestBindMounts(
    state.manifest,
  );
  const actualBindMounts = await inspectDockerBindMounts(state.containerId);

  const workspaceMountAfterInspect = await resolveDockerWorkspaceMount(
    state.workspaceRootPath,
    state.manifest.root,
  );
  const pathGrantMountsAfterInspect = await resolveDockerPathGrantMounts(
    state.manifest,
  );
  const manifestBindMountsAfterInspect = await resolveDockerManifestBindMounts(
    state.manifest,
  );
  if (!actualBindMounts) {
    return { ownershipVerified: false, reusable: false };
  }

  const expectedWorkspaceMount = dockerBindMountsFromAuthority([
    workspaceMountAfterInspect,
  ])[0]!;
  const ownershipVerified = actualBindMounts.some((mount) =>
    dockerBindMountsEqual(mount, expectedWorkspaceMount),
  );
  if (!ownershipVerified) {
    return { ownershipVerified: false, reusable: false };
  }
  if (!(await dockerNetworkConfigurationMatches(state))) {
    return { ownershipVerified: true, reusable: false };
  }

  const expectedBindMounts = dockerBindMountsFromAuthority([
    workspaceMountAfterInspect,
    ...pathGrantMountsAfterInspect,
    ...manifestBindMountsAfterInspect,
  ]);
  const recordedFingerprint = labels[DOCKER_MOUNT_AUTHORITY_FINGERPRINT_LABEL];
  if (recordedFingerprint === undefined) {
    return { ownershipVerified: true, reusable: false };
  }
  const fingerprintBeforeInspect = dockerMountAuthorityFingerprint(
    sessionIdentity,
    workspaceMountBeforeInspect,
    pathGrantMountsBeforeInspect,
    manifestBindMountsBeforeInspect,
    state.manifest,
  );
  const fingerprintAfterInspect = dockerMountAuthorityFingerprint(
    sessionIdentity,
    workspaceMountAfterInspect,
    pathGrantMountsAfterInspect,
    manifestBindMountsAfterInspect,
    state.manifest,
  );
  return {
    ownershipVerified: true,
    reusable:
      fingerprintBeforeInspect === fingerprintAfterInspect &&
      recordedFingerprint === fingerprintAfterInspect &&
      dockerBindMountSetsEqual(actualBindMounts, expectedBindMounts),
  };
}

async function inspectLegacyDockerContainerForReuse(
  state: DockerSandboxSessionState,
  labels: Record<string, unknown>,
): Promise<DockerContainerReuseInspection> {
  if (
    labels[DOCKER_OWNERSHIP_LABEL] !== 'true' ||
    labels[DOCKER_SESSION_IDENTITY_LABEL] !== undefined ||
    labels[DOCKER_MOUNT_AUTHORITY_FINGERPRINT_LABEL] !== undefined
  ) {
    return { ownershipVerified: false, reusable: false };
  }
  if (!dockerRequiredLabelsMatch(state.labels, labels)) {
    return {
      ownershipVerified: true,
      reusable: false,
      requiredLabelsMatch: false,
    };
  }

  const workspaceMountBeforeInspect = await resolveDockerWorkspaceMount(
    state.workspaceRootPath,
    state.manifest.root,
  );
  const manifestBindMountsBeforeInspect = await resolveDockerManifestBindMounts(
    state.manifest,
  );
  const actualBindMounts = await inspectDockerBindMounts(state.containerId);
  const workspaceMountAfterInspect = await resolveDockerWorkspaceMount(
    state.workspaceRootPath,
    state.manifest.root,
  );
  const manifestBindMountsAfterInspect = await resolveDockerManifestBindMounts(
    state.manifest,
  );
  if (!actualBindMounts) {
    return { ownershipVerified: false, reusable: false };
  }

  const expectedWorkspaceMount = dockerBindMountsFromAuthority([
    workspaceMountAfterInspect,
  ])[0]!;
  const ownershipVerified = actualBindMounts.some((mount) =>
    dockerBindMountsEqual(mount, expectedWorkspaceMount),
  );
  const networkConfigurationMatches =
    ownershipVerified && (await dockerNetworkConfigurationMatches(state));
  return {
    ownershipVerified,
    reusable:
      networkConfigurationMatches &&
      dockerMountAuthoritiesEqual(
        workspaceMountBeforeInspect,
        workspaceMountAfterInspect,
      ) &&
      dockerMountAuthoritySetsEqual(
        manifestBindMountsBeforeInspect,
        manifestBindMountsAfterInspect,
      ) &&
      state.manifest.extraPathGrants.length === 0 &&
      dockerBindMountSetsEqual(actualBindMounts, [
        expectedWorkspaceMount,
        ...dockerBindMountsFromAuthority(manifestBindMountsAfterInspect),
      ]),
  };
}

async function dockerNetworkConfigurationMatches(
  state: DockerSandboxSessionState,
): Promise<boolean> {
  if (state.networkMode === undefined) {
    return true;
  }
  const inspectionResult = await runSandboxProcess(
    'docker',
    [
      'inspect',
      '--type',
      'container',
      '--format',
      '{{json .HostConfig.NetworkMode}}\n{{json .NetworkSettings.Networks}}',
      state.containerId,
    ],
    { timeoutMs: DOCKER_FAST_COMMAND_TIMEOUT_MS },
  );
  if (inspectionResult.status !== 0) {
    return false;
  }
  try {
    const [modeJson, networksJson, ...unexpectedLines] = inspectionResult.stdout
      .trim()
      .split('\n');
    if (
      modeJson === undefined ||
      networksJson === undefined ||
      unexpectedLines.length > 0
    ) {
      return false;
    }
    const mode: unknown = JSON.parse(modeJson);
    const networks: unknown = JSON.parse(networksJson);
    return (
      mode === 'none' &&
      typeof networks === 'object' &&
      networks !== null &&
      !Array.isArray(networks) &&
      Object.keys(networks).every((network) => network === 'none')
    );
  } catch {
    return false;
  }
}

function dockerContainerIdentityMatches(
  sessionIdentity: string | undefined,
  labels: Record<string, unknown> | undefined,
): boolean {
  return (
    sessionIdentity !== undefined &&
    labels?.[DOCKER_OWNERSHIP_LABEL] === 'true' &&
    labels[DOCKER_SESSION_IDENTITY_LABEL] === sessionIdentity
  );
}

function dockerMountAuthoritiesEqual(
  left: DockerMountAuthority,
  right: DockerMountAuthority,
): boolean {
  return (
    left.source === right.source &&
    left.sourceIdentity.device === right.sourceIdentity.device &&
    left.sourceIdentity.inode === right.sourceIdentity.inode &&
    left.target === right.target &&
    left.readOnly === right.readOnly
  );
}

function dockerMountAuthoritySetsEqual(
  left: DockerMountAuthority[],
  right: DockerMountAuthority[],
): boolean {
  const sortedLeft = sortDockerMountAuthorities(left);
  const sortedRight = sortDockerMountAuthorities(right);
  return (
    sortedLeft.length === sortedRight.length &&
    sortedLeft.every((mount, index) =>
      dockerMountAuthoritiesEqual(mount, sortedRight[index]!),
    )
  );
}

function sortDockerMountAuthorities(
  mounts: DockerMountAuthority[],
): DockerMountAuthority[] {
  return [...mounts].sort((left, right) => {
    const targetOrder = left.target.localeCompare(right.target);
    return targetOrder !== 0
      ? targetOrder
      : left.source.localeCompare(right.source);
  });
}

type DockerInspectMount = {
  Type?: unknown;
  Source?: unknown;
  Destination?: unknown;
  RW?: unknown;
};

type DockerBindMount = {
  source: string;
  target: string;
  readWrite: boolean;
};

type DockerMountAuthority = {
  source: string;
  sourceIdentity: {
    device: string;
    inode: string;
  };
  target: string;
  readOnly: boolean;
};

async function inspectDockerContainerLabels(
  containerId: string,
): Promise<Record<string, unknown> | undefined> {
  const result = await runSandboxProcess(
    'docker',
    [
      'inspect',
      '--type',
      'container',
      '--format',
      '{{json .Config.Labels}}',
      containerId,
    ],
    {
      timeoutMs: DOCKER_FAST_COMMAND_TIMEOUT_MS,
    },
  );
  if (result.status !== 0) {
    return undefined;
  }

  try {
    const labels: unknown = JSON.parse(result.stdout);
    return typeof labels === 'object' &&
      labels !== null &&
      !Array.isArray(labels)
      ? (labels as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function inspectDockerBindMounts(
  containerId: string,
): Promise<DockerBindMount[] | undefined> {
  const result = await runSandboxProcess(
    'docker',
    [
      'inspect',
      '--type',
      'container',
      '--format',
      '{{json .Mounts}}',
      containerId,
    ],
    {
      timeoutMs: DOCKER_FAST_COMMAND_TIMEOUT_MS,
    },
  );
  if (result.status !== 0) {
    return undefined;
  }
  try {
    const mounts: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(mounts)) {
      return undefined;
    }
    return await Promise.all(
      mounts
        .filter(
          (mount): mount is DockerInspectMount =>
            typeof mount === 'object' &&
            mount !== null &&
            (mount as DockerInspectMount).Type === 'bind',
        )
        .map(async (mount): Promise<DockerBindMount> => {
          if (
            typeof mount.Source !== 'string' ||
            typeof mount.Destination !== 'string' ||
            typeof mount.RW !== 'boolean'
          ) {
            throw new Error('Invalid Docker bind mount inspection result.');
          }
          return {
            source: await realpath(mount.Source),
            target: mount.Destination,
            readWrite: mount.RW,
          };
        }),
    );
  } catch {
    return undefined;
  }
}

function dockerBindMountsEqual(
  left: DockerBindMount,
  right: DockerBindMount,
): boolean {
  return (
    left.source === right.source &&
    left.target === right.target &&
    left.readWrite === right.readWrite
  );
}

function dockerBindMountsFromAuthority(
  mounts: DockerMountAuthority[],
): DockerBindMount[] {
  return mounts.map((mount) => ({
    source: mount.source,
    target: mount.target,
    readWrite: !mount.readOnly,
  }));
}

function dockerBindMountSetsEqual(
  left: DockerBindMount[],
  right: DockerBindMount[],
): boolean {
  return (
    JSON.stringify(sortDockerBindMounts(left)) ===
    JSON.stringify(sortDockerBindMounts(right))
  );
}

function sortDockerBindMounts(mounts: DockerBindMount[]): DockerBindMount[] {
  return [...mounts].sort((left, right) => {
    const targetOrder = left.target.localeCompare(right.target);
    return targetOrder !== 0
      ? targetOrder
      : left.source.localeCompare(right.source);
  });
}

type DockerPathGrantMount = DockerMountAuthority;

async function resolveDockerWorkspaceMount(
  workspaceRootPath: string,
  manifestRoot: string,
): Promise<DockerMountAuthority> {
  return await resolveDockerMountAuthority(
    workspaceRootPath,
    manifestRoot,
    false,
  );
}

async function resolveDockerMountAuthority(
  sourcePath: string,
  target: string,
  readOnly: boolean,
): Promise<DockerMountAuthority> {
  const source = await realpath(sourcePath);
  const sourceStats = await stat(source, { bigint: true });
  return {
    source,
    sourceIdentity: {
      device: sourceStats.dev.toString(),
      inode: sourceStats.ino.toString(),
    },
    target,
    readOnly,
  };
}

async function resolveDockerPathGrantMounts(
  manifest: Manifest,
): Promise<DockerPathGrantMount[]> {
  return await Promise.all(
    manifest.extraPathGrants.map(
      async (grant) =>
        await resolveDockerMountAuthority(
          sandboxPathGrantHostPath(grant),
          grant.path,
          grant.readOnly,
        ),
    ),
  );
}

async function resolveDockerManifestBindMounts(
  manifest: Manifest,
): Promise<DockerMountAuthority[]> {
  return await Promise.all(
    manifest
      .mountTargetsForMaterialization()
      .filter(({ entry }) => isDockerBindMount(entry))
      .map(
        async ({ mountPath, entry }) =>
          await resolveDockerMountAuthority(
            (entry as Mount & { source: string }).source,
            mountPath,
            entry.readOnly ?? true,
          ),
      ),
  );
}

function dockerMountAuthorityFingerprint(
  sessionIdentity: string,
  workspaceMount: DockerMountAuthority,
  pathGrantMounts: DockerPathGrantMount[],
  manifestBindMounts: DockerMountAuthority[],
  manifest: Manifest,
): string {
  const mountedGrants = [...pathGrantMounts].sort((left, right) =>
    left.target < right.target ? -1 : left.target > right.target ? 1 : 0,
  );
  const mountedManifestBinds = [...manifestBindMounts].sort((left, right) =>
    left.target < right.target ? -1 : left.target > right.target ? 1 : 0,
  );
  return createHash('sha256')
    .update(
      stableJsonStringify({
        sessionIdentity,
        workspaceMount,
        mountedGrants,
        mountedManifestBinds,
        users: manifest.users,
        groups: manifest.groups,
        mountedManifestEntries: manifest
          .mountTargetsForMaterialization()
          .map(({ mountPath, entry }) => ({ mountPath, entry }))
          .sort((left, right) => left.mountPath.localeCompare(right.mountPath)),
      }),
    )
    .digest('hex');
}

function dockerMaterializedEntriesFingerprint(manifest: Manifest): string {
  return createHash('sha256')
    .update(
      stableJsonStringify({
        entries: dockerNonMountManifestEntries(manifest),
      }),
    )
    .digest('hex');
}

function dockerNonMountManifestEntries(
  manifest: Manifest,
): Array<{ path: string; entry: Entry }> {
  const flattened: Array<{ path: string; entry: Entry }> = [];
  const visit = (children: Record<string, Entry>, parentPath = '') => {
    for (const [name, entry] of Object.entries(children).sort(
      ([left], [right]) => left.localeCompare(right),
    )) {
      const path = parentPath ? `${parentPath}/${name}` : name;
      if (isMount(entry)) {
        continue;
      }
      if (entry.type === 'dir') {
        const { children: nestedChildren, ...directory } = entry;
        flattened.push({ path, entry: directory as Entry });
        if (nestedChildren) {
          visit(nestedChildren, path);
        }
        continue;
      }
      flattened.push({ path, entry });
    }
  };
  visit(manifest.entries);
  return flattened;
}

function dockerExposedPortSetsEqual(left: number[], right: number[]): boolean {
  return (
    JSON.stringify([...left].sort((a, b) => a - b)) ===
    JSON.stringify([...right].sort((a, b) => a - b))
  );
}

function normalizeDockerLabels(
  value: unknown,
  source: string,
): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  if (!isStringRecord(value)) {
    throw new UserError(`${source} must be a record of string values.`);
  }
  const labels = { ...value };
  for (const key of Object.keys(labels)) {
    if (RESERVED_DOCKER_LABELS.has(key)) {
      throw new UserError(
        `${source} cannot override reserved SDK label "${key}".`,
      );
    }
  }
  return labels;
}

function dockerLabelRecordsEqual(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every((key) => right[key] === left[key])
  );
}

function resolveDockerLabels(
  clientOptions: DockerSandboxClientOptions,
  perRunOptions?: DockerSandboxClientOptions,
  explicitStateFallback?: Pick<DockerSandboxSessionState, 'labels'>,
): Record<string, string> {
  const trustedLabels =
    perRunOptions?.labels !== undefined
      ? normalizeDockerLabels(
          perRunOptions.labels,
          'DockerSandboxClient per-run labels',
        )
      : clientOptions.labels !== undefined
        ? normalizeDockerLabels(
            clientOptions.labels,
            'DockerSandboxClient labels',
          )
        : undefined;
  const persistedLabels = explicitStateFallback
    ? normalizeDockerLabels(
        explicitStateFallback.labels,
        'Docker sandbox session state labels',
      )
    : undefined;
  if (
    trustedLabels !== undefined &&
    persistedLabels !== undefined &&
    !dockerLabelRecordsEqual(trustedLabels, persistedLabels)
  ) {
    throw new UserError(
      'DockerSandboxClient labels cannot be changed when resuming explicit session state. Start a fresh sandbox session instead.',
    );
  }
  return { ...(trustedLabels ?? persistedLabels ?? {}) };
}

function dockerRequiredLabelsMatch(
  requiredLabels: Record<string, string> | undefined,
  actualLabels: Record<string, unknown> | undefined,
): boolean {
  const normalizedRequiredLabels = normalizeDockerLabels(
    requiredLabels,
    'Docker sandbox session state labels',
  );
  return Object.entries(normalizedRequiredLabels).every(
    ([key, value]) => actualLabels?.[key] === value,
  );
}

function validateDockerNetworkConfiguration(
  networkMode: unknown,
  exposedPorts: number[] | undefined,
): DockerNetworkMode | undefined {
  if (networkMode !== undefined && networkMode !== 'none') {
    throw new UserError(
      'DockerSandboxClient networkMode must be "none" when provided.',
    );
  }
  if (networkMode === 'none' && (exposedPorts?.length ?? 0) > 0) {
    throw new UserError(
      'DockerSandboxClient exposedPorts cannot be used when networkMode is "none".',
    );
  }
  return networkMode;
}

function resolveDockerNetworkConfiguration(
  clientOptions: DockerSandboxClientOptions,
  perRunOptions?: DockerSandboxClientOptions,
  explicitStateFallback?: Pick<
    DockerSandboxSessionState,
    'configuredExposedPorts' | 'networkMode'
  >,
): {
  configuredExposedPorts: number[];
  networkMode?: DockerNetworkMode;
} {
  const trustedExposedPorts =
    perRunOptions?.exposedPorts !== undefined
      ? normalizeExposedPorts(perRunOptions.exposedPorts)
      : clientOptions.exposedPorts !== undefined
        ? normalizeExposedPorts(clientOptions.exposedPorts)
        : undefined;
  const exposedPorts = explicitStateFallback
    ? normalizeExposedPorts(explicitStateFallback.configuredExposedPorts)
    : (trustedExposedPorts ?? []);
  if (
    explicitStateFallback &&
    trustedExposedPorts !== undefined &&
    !dockerExposedPortSetsEqual(trustedExposedPorts, exposedPorts)
  ) {
    throw new UserError(
      'DockerSandboxClient exposedPorts cannot be changed when resuming explicit session state. Start a fresh sandbox session instead.',
    );
  }
  const networkMode = validateDockerNetworkConfiguration(
    perRunOptions?.networkMode !== undefined
      ? perRunOptions.networkMode
      : clientOptions.networkMode !== undefined
        ? clientOptions.networkMode
        : explicitStateFallback?.networkMode,
    exposedPorts,
  );
  return { configuredExposedPorts: exposedPorts, networkMode };
}

function assertDockerManifestDeltaSupported(
  currentManifest: Manifest,
  deltaManifest: Manifest,
): void {
  const currentGrantsByPath = new Map(
    currentManifest.extraPathGrants.map((grant) => [grant.path, grant]),
  );
  const splitGrant = deltaManifest.extraPathGrants.find(
    (grant) =>
      grant.hostPath !== undefined ||
      currentGrantsByPath.get(grant.path)?.hostPath !== undefined,
  );
  if (splitGrant) {
    throw new SandboxUnsupportedFeatureError(
      `DockerSandboxClient cannot add or change path grant hostPath for "${splitGrant.path}" on an already-running container. Configure it in the manifest passed to create().`,
      {
        provider: 'DockerSandboxClient',
        feature: 'manifest.extraPathGrants.hostPath',
        path: splitGrant.path,
      },
    );
  }
  assertLocalWorkspaceManifestMetadataSupported(
    'DockerSandboxClient',
    deltaManifest,
    {
      allowLocalBindMounts: false,
      allowIdentityMetadata: true,
    },
  );
}

function assertDockerManifestRootSupported(manifest: Manifest): void {
  // Docker maps the host workspace as a bind mount at manifest.root; mounting it
  // over "/" would hide the image filesystem rather than emulate root confinement.
  if (manifest.root === '/') {
    throw new UserError(
      'DockerSandboxClient does not support manifest root "/".',
    );
  }
}

async function prepareDockerWorkspaceRoot(
  workspaceRootPath: string,
  manifest: Manifest,
): Promise<void> {
  if (manifest.users.length === 0 && manifest.groups.length === 0) {
    return;
  }
  const sticky = permissionsForSandboxEntry(
    manifest.entries['']?.permissions,
  ).sticky;
  await chmod(workspaceRootPath, 0o755 | (sticky ? 0o1000 : 0));
}

async function provisionDockerAccounts(
  containerId: string,
  manifest: Manifest,
): Promise<void> {
  for (const command of dockerAccountProvisionCommands(manifest)) {
    const result = await runSandboxProcess(
      'docker',
      ['exec', '-u', 'root', containerId, '/bin/sh', '-c', command],
      {
        timeoutMs: DOCKER_FAST_COMMAND_TIMEOUT_MS,
      },
    );
    if (result.status !== 0) {
      throw new UserError(
        `Failed to provision Docker sandbox manifest accounts: ${formatSandboxProcessError(result)}`,
      );
    }
  }
}

function dockerAccountProvisionCommands(manifest: Manifest): string[] {
  const commands: string[] = [];
  const users = new Set(manifest.users.map((user) => user.name));
  for (const group of manifest.groups) {
    commands.push(
      `getent group ${shellQuote(group.name)} >/dev/null 2>&1 || groupadd ${shellQuote(group.name)}`,
    );
    for (const user of group.users ?? []) {
      users.add(user.name);
    }
  }

  for (const user of users) {
    const quotedUser = shellQuote(user);
    commands.push(
      [
        `if id -u ${quotedUser} >/dev/null 2>&1; then exit 0; fi`,
        `if getent group ${quotedUser} >/dev/null 2>&1; then useradd -M -s /usr/sbin/nologin -g ${quotedUser} ${quotedUser}; else useradd -U -M -s /usr/sbin/nologin ${quotedUser}; fi`,
      ].join('; '),
    );
  }

  for (const group of manifest.groups) {
    for (const user of group.users ?? []) {
      commands.push(
        `usermod -aG ${shellQuote(group.name)} ${shellQuote(user.name)}`,
      );
    }
  }

  return commands;
}

function stripDockerIdentityMetadata(manifest: Manifest): Manifest {
  const stripped = new Manifest({
    version: manifest.version,
    root: manifest.root,
    entries: manifest.entries,
    environment: Object.fromEntries(
      Object.entries(manifest.environment).map(([key, value]) => [
        key,
        value.init(),
      ]),
    ),
    extraPathGrants: manifest.extraPathGrants,
    remoteMountCommandAllowlist: manifest.remoteMountCommandAllowlist,
  });
  copyManifestMountCredentialExposurePolicy(stripped, manifest);
  return stripped;
}

// Mounts keep their dedicated setup path; only resource bytes use the writer.
function mergeDockerIdentityMetadata(
  current: Manifest,
  delta: Manifest,
): Manifest {
  return mergeManifestDelta(
    current,
    new Manifest({
      users: delta.users,
      groups: delta.groups,
    }),
  );
}

async function ensureDockerAvailable(): Promise<void> {
  const result = await runSandboxProcess('docker', ['version'], {
    timeoutMs: DOCKER_FAST_COMMAND_TIMEOUT_MS,
  });

  if (result.status !== 0) {
    throw new UserError(
      'Docker sandbox execution requires a working Docker CLI and daemon.',
    );
  }
}

async function inspectContainerState(
  containerId: string,
): Promise<'running' | 'paused' | 'stopped' | undefined> {
  const result = await runSandboxProcess(
    'docker',
    [
      'inspect',
      '--type',
      'container',
      '--format',
      '{{.State.Running}}{{if .State.Running}}\n{{.State.Paused}}\n{{json .HostConfig.Privileged}}\n{{json .HostConfig.CapAdd}}{{end}}',
      containerId,
    ],
    {
      timeoutMs: DOCKER_FAST_COMMAND_TIMEOUT_MS,
    },
  );

  if (result.status !== 0) {
    if (isMissingDockerContainerError(result)) {
      return undefined;
    }
    throw new UserError(
      'Failed to inspect Docker sandbox container. Start a fresh sandbox session instead.',
    );
  }
  const inspection = result.stdout.trim();
  if (inspection === 'false') {
    return 'stopped';
  }

  // Only a stopped or missing container may take the restart path.
  const [running, paused, privileged, capAdd, ...extra] =
    inspection.split('\n');
  if (
    running !== 'true' ||
    (paused !== 'true' && paused !== 'false') ||
    privileged !== 'false' ||
    (capAdd !== 'null' && capAdd !== '[]') ||
    extra.length !== 0
  ) {
    throw new UserError(
      'Docker sandbox reuse requires a verifiable container without privileged mode or added capabilities. Start a fresh sandbox session instead.',
    );
  }
  return paused === 'true' ? 'paused' : 'running';
}

// One budget covers every resource and generated parent in a manifest update.
class DockerResourceCopyBudget {
  private readonly limits;
  private members = 0;
  private extractedBytes = 0;
  private inputBytes = 0;

  constructor(limits?: SandboxArchiveLimits | null) {
    this.limits = resolveSandboxArchiveLimits(
      limits === undefined ? {} : limits,
    );
  }

  addMember(path: string, size: number): void {
    this.check('member count', ++this.members, this.limits?.maxMembers, path);
    this.extractedBytes += size;
    this.check(
      'extracted size',
      this.extractedBytes,
      this.limits?.maxExtractedBytes,
      path,
    );
  }

  addInputBytes(size: number): void {
    this.inputBytes += size;
    this.check('input size', this.inputBytes, this.limits?.maxInputBytes);
  }

  private check(
    kind: string,
    actual: number,
    limit: number | null | undefined,
    member?: string,
  ): void {
    if (limit != null && actual > limit) {
      throw new SandboxArchiveError(`Docker resource ${kind} exceeds limit.`, {
        reason: `archive ${kind} exceeds limit`,
        limit,
        actual,
        ...(member === undefined ? {} : { member }),
      });
    }
  }
}

async function runDockerProcess(
  args: string[],
  input?: string | Uint8Array | Readable,
  maxOutputBytes?: number,
): Promise<SandboxProcessResult> {
  const child = spawn('docker', args, {
    stdio: 'pipe',
  });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdinError: Error | undefined;
  let outputBytes = 0;
  let outputLimitError: Error | undefined;
  const captureOutput = (chunks: Buffer[], chunk: Buffer) => {
    if (outputLimitError) return;
    outputBytes += chunk.length;
    if (maxOutputBytes !== undefined && outputBytes > maxOutputBytes) {
      outputLimitError = new Error(
        'Docker filesystem command exceeded its output limit.',
      );
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
      child.kill('SIGKILL');
      return;
    }
    chunks.push(chunk);
  };
  // A rejected command can close its input before buffered editor content drains.
  child.stdin.on('error', (error: Error) => {
    stdinError = error;
  });
  child.stdout.on('data', (chunk: Buffer) => {
    captureOutput(stdoutChunks, chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    captureOutput(stderrChunks, chunk);
  });

  const closed = new Promise<number>((resolve) => {
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
    child.on('error', (error) => {
      stderrChunks.push(Buffer.from(error.message));
    });
  });
  if (input instanceof Readable) {
    try {
      await pipeline(input, child.stdin);
    } catch (error) {
      stdinError = error as Error;
      stderrChunks.push(Buffer.from(stdinError.message));
      // Closing stdin ends the archive. Keep the client attached until the
      // container writer exits; killing only the client can leave it running.
    }
  } else {
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  }

  let status = await closed;
  if (outputLimitError) {
    return {
      status: 1,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: outputLimitError.message,
      error: outputLimitError,
    };
  }
  if (stdinError instanceof SandboxArchiveError) {
    throw stdinError;
  }
  // Preserve command diagnostics, but never report success for failed input.
  if (status === 0 && stdinError) {
    status = 1;
    stderrChunks.push(Buffer.from(stdinError.message));
  }
  return {
    status,
    signal: null,
    timedOut: false,
    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
    stderr: Buffer.concat(stderrChunks).toString('utf8'),
  };
}

// Only remove the observed acquisition. A competing worker may already have
// published a new nonempty directory by the time the parent is removed.
async function releaseDockerWorkspaceLock(lock: string, owner: string) {
  await rmdir(join(lock, owner));
  try {
    await rmdir(lock);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') {
      throw error;
    }
  }
}

async function reclaimDockerWorkspaceLock(lock: string): Promise<boolean> {
  try {
    if (!(await lstat(lock)).isDirectory()) return false;
    const owners = await readdir(lock);
    if (!owners.length) {
      // The previous owner exited between removing its marker and the lock.
      await rmdir(lock);
      return true;
    }
    if (owners.length !== 1) return false;
    const owner = owners[0]!;
    const match = /^([1-9a-z][0-9a-z]{0,5})-[\w-]{11}$/u.exec(owner);
    if (!match) return false;
    const pid = parseInt(match[1]!, 36);
    if (pid > 0x7fffffff) return false;
    // Workers share the local Docker host's PID namespace. Never take over
    // based on elapsed time, a permission error, or a possibly reused PID.
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
    }
    await releaseDockerWorkspaceLock(lock, owner);
    return true;
  } catch (error) {
    // The owner or another reclaimer won the race. Retry atomic publication.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

// A serialized state can be resumed through a different client or process.
// Keep the short-lived lock outside the directory visible to the container.
async function withDockerWorkspaceAccess<T>(
  state: DockerSandboxSessionState,
  operation: (pauseMarker: string) => Promise<T>,
): Promise<T> {
  const workspace = state.workspaceRootPath;
  const identity = await lstat(workspace, { bigint: true });
  if (!identity.isDirectory()) {
    throw new UserError('Docker workspace must be a directory.');
  }
  // Bound the entire lock path to the original 35-byte workspace name.
  // A hash collision only adds contention. Recheck the full identity below.
  const key = createHash('sha256')
    .update(`${identity.dev}:${identity.ino}`)
    .digest('base64url')
    .slice(0, 10);
  const lock = join(dirname(workspace), `.lock-${key}`);
  const owner = `${process.pid.toString(36)}-${randomBytes(8).toString('base64url')}`;
  let directory = await mkdtemp(join(dirname(workspace), '.pending-'));
  try {
    // Publish the marker and directory together. A nonempty lock cannot
    // be replaced by rename, including when two workers recover it at once.
    await mkdir(join(directory, owner), { mode: 0o700 });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(directory, lock);
        directory = lock;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          code !== 'EEXIST' &&
          code !== 'ENOTEMPTY' &&
          code !== 'EPERM' &&
          code !== 'EACCES'
        ) {
          throw error;
        }
        if (attempt || !(await reclaimDockerWorkspaceLock(lock))) {
          throw new UserError(
            'Docker workspace is busy. Retry after the current operation completes.',
          );
        }
      }
    }
    const current = await lstat(workspace, { bigint: true });
    if (current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new UserError('Docker workspace changed during acquisition.');
    }
    // The pause marker outlives the worker lock. Bind it to this workspace
    // and container, never to a flag supplied in serialized session state.
    const pauseKey = createHash('sha256')
      .update(
        JSON.stringify([
          String(identity.dev),
          String(identity.ino),
          state.containerId,
          state.sessionIdentity,
        ]),
      )
      .digest('base64url')
      .slice(0, 26);
    return await operation(join(dirname(workspace), `.pause-${pauseKey}`));
  } finally {
    if (directory === lock) await releaseDockerWorkspaceLock(lock, owner);
    else await rm(directory, { recursive: true, force: true });
  }
}

async function clearDockerPauseMarker(marker: string): Promise<void> {
  try {
    await rmdir(marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function releaseDockerWorkspacePause(
  containerId: string,
  marker: string,
) {
  await setDockerWorkspacePause(containerId, 'unpause');
  await clearDockerPauseMarker(marker);
}

async function setDockerWorkspacePause(
  containerId: string,
  action: 'pause' | 'unpause',
): Promise<void> {
  const result = await runSandboxProcess(
    'docker',
    [action, '--', containerId],
    {
      timeoutMs: DOCKER_FAST_COMMAND_TIMEOUT_MS,
    },
  );
  // A zero exit confirms the transition even if the timer fired while
  // the process pipes were draining. A confirmed pause must be released.
  if (result.status !== 0) {
    throw new SandboxLifecycleError(
      `Failed to ${action} the Docker container for workspace restoration.`,
    );
  }
}

async function removeDockerContainer(
  containerId: string,
  options: { ignoreMissing?: boolean } = {},
): Promise<boolean> {
  const result = await runSandboxProcess('docker', ['rm', '-f', containerId], {
    timeoutMs: DOCKER_CONTAINER_REMOVE_TIMEOUT_MS,
  });
  if (result.status !== 0) {
    if (options.ignoreMissing && isMissingDockerContainerError(result)) {
      return false;
    }
    throw new UserError(
      `Failed to remove Docker sandbox container: ${formatSandboxProcessError(result)}`,
    );
  }
  // Docker rm -f can exit successfully without printing a name when the
  // container is already gone. Only an echoed ID confirms its removal.
  return result.stdout.trim() === containerId;
}

function isMissingDockerContainerError(result: SandboxProcessResult): boolean {
  const message = formatSandboxProcessError(result).toLowerCase();
  return (
    message.includes('no such container') || message.includes('no such object')
  );
}

// A replacement may still have a live writer. Its bind source must stay
// isolated until an operator has confirmed the container state.
class DockerWorkspaceInUseError extends SandboxLifecycleError {}

async function startDockerContainer(args: {
  image: string;
  manifest: Manifest;
  manifestRoot: string;
  workspaceRootPath: string;
  sessionIdentity: string;
  environment: Record<string, string>;
  defaultUser?: string;
  exposedPorts?: number[];
  networkMode?: DockerNetworkMode;
  labels?: Record<string, string>;
}): Promise<{ containerId: string; volumeNames: string[] }> {
  const labels = normalizeDockerLabels(
    args.labels,
    'Docker sandbox container labels',
  );
  validateDockerNetworkConfiguration(args.networkMode, args.exposedPorts);
  const envArgs = Object.entries(args.environment).flatMap(([key, value]) => [
    '-e',
    `${key}=${value}`,
  ]);
  const userArgs = args.defaultUser ? ['--user', args.defaultUser] : [];
  const portArgs = normalizeExposedPorts(args.exposedPorts).flatMap((port) => [
    '-p',
    `127.0.0.1::${port}`,
  ]);
  const networkArgs = args.networkMode ? ['--network', args.networkMode] : [];
  const labelArgs = Object.entries(labels).flatMap(([key, value]) => [
    '--label',
    `${key}=${value}`,
  ]);
  const containerName = `openai-agents-sandbox-${randomUUID().slice(0, 8)}`;
  const workspaceMount = await resolveDockerWorkspaceMount(
    args.workspaceRootPath,
    args.manifestRoot,
  );
  const pathGrantMounts = await resolveDockerPathGrantMounts(args.manifest);
  const manifestBindMounts = await resolveDockerManifestBindMounts(
    args.manifest,
  );
  const { mountArgs, volumeNames } = dockerMountArgsForManifest(
    args.manifest,
    containerName,
    manifestBindMounts,
  );
  const result = await runSandboxProcess(
    'docker',
    [
      'run',
      '-d',
      '--name',
      containerName,
      ...labelArgs,
      '--label',
      `${DOCKER_OWNERSHIP_LABEL}=true`,
      '--label',
      `${DOCKER_SESSION_IDENTITY_LABEL}=${args.sessionIdentity}`,
      '--label',
      `${DOCKER_MOUNT_AUTHORITY_FINGERPRINT_LABEL}=${dockerMountAuthorityFingerprint(args.sessionIdentity, workspaceMount, pathGrantMounts, manifestBindMounts, args.manifest)}`,
      '-v',
      `${workspaceMount.source}:${args.manifestRoot}`,
      ...dockerExtraPathGrantMountArgs(pathGrantMounts),
      ...mountArgs,
      '-w',
      args.manifestRoot,
      ...networkArgs,
      ...portArgs,
      ...userArgs,
      ...envArgs,
      args.image,
      '/bin/sh',
      '-c',
      DEFAULT_CONTAINER_COMMAND,
    ],
    {
      timeoutMs: DOCKER_CONTAINER_START_TIMEOUT_MS,
    },
  );

  // A lost daemon response can also produce an ordinary nonzero CLI exit.
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new DockerWorkspaceInUseError(
      `Failed to start Docker sandbox container: ${formatSandboxProcessError(result)}`,
      { containerName },
    );
  }

  return {
    containerId: result.stdout.trim(),
    volumeNames,
  };
}

async function materializeDockerMountPoint(
  workspaceRootPath: string,
  manifestRoot: string,
  logicalPath: string,
  entry: Mount | TypedMount,
): Promise<void> {
  const relativePath = resolveDockerMountWorkspaceRelativePath(
    manifestRoot,
    logicalPath,
    entry,
  );
  if (!relativePath) {
    return;
  }
  await mkdir(resolve(workspaceRootPath, relativePath), { recursive: true });
}

function isSupportedDockerCreateMount(entry: Mount | TypedMount): boolean {
  return isDockerBindMount(entry) || isDockerVolumeMount(entry);
}

function isDockerBindMount(
  entry: Mount | TypedMount,
): entry is Mount & { source: string } {
  return (
    entry.type === 'mount' &&
    typeof entry.source === 'string' &&
    isAbsolute(entry.source) &&
    (entry.mountStrategy === undefined ||
      entry.mountStrategy.type === 'local_bind')
  );
}

function isDockerVolumeMount(entry: Mount | TypedMount): boolean {
  return Boolean(dockerVolumeDriverConfig(entry));
}

function dockerVolumeMountContainingPath(
  manifest: Manifest,
  path?: string,
): string | undefined {
  const resolved = new WorkspacePathPolicy({
    root: manifest.root,
    extraPathGrants: manifest.extraPathGrants,
  }).resolve(path);

  for (const { entry, mountPath } of manifest.mountTargets()) {
    if (!isDockerVolumeMount(entry)) {
      continue;
    }
    if (pathWithinDockerMount(resolved.path, mountPath)) {
      return mountPath;
    }
  }
  return undefined;
}

function containsGitRepo(entry: Entry): boolean {
  return (
    entry.type === 'git_repo' ||
    (entry.type === 'dir' &&
      Object.values(entry.children ?? {}).some(containsGitRepo))
  );
}

function pathWithinDockerMount(path: string, mountPath: string): boolean {
  if (mountPath === '/') {
    return true;
  }
  return path === mountPath || path.startsWith(`${mountPath}/`);
}

function dockerResourceExecArgs(session: DockerSandboxSession): string[] {
  const args = [
    'exec',
    '-i',
    '-w',
    '/',
    ...dockerFileEnvironmentArgs(session.state.environment),
  ];
  if (session.state.defaultUser) args.push('-u', session.state.defaultUser);
  args.push(
    session.state.containerId,
    '/usr/bin/env',
    '-i',
    'PATH=/usr/bin:/bin',
    'LC_ALL=C',
  );
  return args;
}

function dockerFileEnvironmentArgs(
  environment: Record<string, string>,
): string[] {
  // Clear manifest values before starting even the trusted environment launcher.
  const clearedEnvironment = new Set([
    ...Object.keys(environment),
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'LD_AUDIT',
  ]);
  return [...clearedEnvironment].flatMap((key) => ['-e', `${key}=`]);
}

async function resolveTrustedDockerPath(
  session: DockerSandboxSession,
  path: string,
  action: string,
): Promise<string> {
  session.resolveContainerFilesystemPath();
  const dockerArgs = [
    'exec',
    '-i',
    '-w',
    '/',
    ...dockerFileEnvironmentArgs(session.state.environment),
  ];
  dockerArgs.push(
    '-e',
    'PATH=/usr/bin:/bin',
    '-e',
    'HOME=/root',
    '-u',
    'root',
    session.state.containerId,
    '/usr/bin/realpath',
    '-m',
    '--',
    path,
  );
  let result: SandboxProcessResult;
  try {
    result = await runDockerProcess(dockerArgs);
  } catch {
    throw new UserError(`DockerSandboxClient failed to ${action}.`);
  }
  if (result.status !== 0) {
    throw new UserError(
      `DockerSandboxClient failed to ${action} with exit status ${result.status}.`,
    );
  }
  return result.stdout;
}

function attachDockerSnapshotExcludedPaths(
  state: DockerSandboxSessionState & LocalSnapshotState,
  mountedGrants?: Manifest['extraPathGrants'],
): void {
  // Applying a grant to a live session does not add a Docker bind.
  if (mountedGrants || !state[localSnapshotMountTargets]) {
    state[localSnapshotMountTargets] = (
      mountedGrants ?? state.manifest.extraPathGrants
    ).map(({ path }) => path);
  }
  state.snapshotExcludedPaths = dockerInternalSnapshotExcludedPaths(
    state.manifest,
  );
}

function dockerInternalSnapshotExcludedPaths(manifest: Manifest): string[] {
  const paths = new Set<string>();
  for (const { entry } of manifest.mountTargetsForMaterialization()) {
    // Older sessions can still be serialized. Exclude their helper files from snapshots.
    if (
      entry.type !== 'azure_blob_mount' ||
      entry.mountStrategy?.type !== 'in_container'
    ) {
      continue;
    }
    const { pattern } = entry.mountStrategy as InContainerMountStrategy;
    if (pattern?.type === 'fuse') {
      paths.add('.sandbox-blobfuse-config');
      paths.add('.sandbox-blobfuse-cache');
      const cachePath = pattern.cachePath;
      if (typeof cachePath === 'string' && cachePath) {
        paths.add(normalizeDockerBlobfuseCachePath(cachePath));
      }
    }
  }
  return [...paths];
}

function normalizeDockerBlobfuseCachePath(cachePath: string): string {
  const normalized = cachePath.replace(/\\/gu, '/');
  const parts = normalized.split('/').filter((part) => part.length > 0);
  if (
    normalized.startsWith('/') ||
    /^[A-Za-z]:\//u.test(normalized) ||
    normalized === '.' ||
    parts.includes('..')
  ) {
    throw new SandboxMountError(
      'blobfuse cachePath must be relative to the workspace root.',
      { cachePath },
      'mount_config_invalid',
    );
  }
  return normalized.replace(/^\.\/+/u, '');
}

function dockerMountArgsForManifest(
  manifest: Manifest,
  containerName: string,
  manifestBindMounts: DockerMountAuthority[],
): { mountArgs: string[]; volumeNames: string[] } {
  const mountArgs: string[] = [];
  const volumeNames: string[] = [];
  const bindMountsByTarget = new Map(
    manifestBindMounts.map((mount) => [mount.target, mount]),
  );
  for (const {
    mountPath,
    entry,
  } of manifest.mountTargetsForMaterialization()) {
    if (isDockerBindMount(entry)) {
      const bindMount = bindMountsByTarget.get(mountPath);
      if (!bindMount) {
        throw new SandboxConfigurationError(
          `Docker bind mount authority was not resolved for "${mountPath}".`,
        );
      }
      mountArgs.push(
        '--mount',
        dockerMountArg({
          type: 'bind',
          source: bindMount.source,
          target: mountPath,
          readOnly: bindMount.readOnly,
        }),
      );
      continue;
    }

    const volumeConfig = dockerVolumeDriverConfig(entry);
    if (!volumeConfig) {
      continue;
    }
    const volumeName = dockerVolumeName(containerName, mountPath);
    volumeNames.push(volumeName);
    mountArgs.push(
      '--mount',
      dockerMountArg({
        type: 'volume',
        source: volumeName,
        target: mountPath,
        readOnly: volumeConfig.readOnly,
        volumeDriver: volumeConfig.driver,
        volumeOptions: volumeConfig.options,
      }),
    );
  }
  return { mountArgs, volumeNames };
}

function dockerExtraPathGrantMountArgs(
  pathGrantMounts: DockerPathGrantMount[],
): string[] {
  return pathGrantMounts.flatMap((grant) => [
    '--mount',
    dockerMountArg({
      type: 'bind',
      source: grant.source,
      target: grant.target,
      readOnly: grant.readOnly,
    }),
  ]);
}

function dockerVolumeDriverConfig(
  entry: Mount | TypedMount,
):
  | { driver: string; options: Record<string, string>; readOnly: boolean }
  | undefined {
  if (entry.mountStrategy?.type !== 'docker_volume') {
    return undefined;
  }
  const driver = entry.mountStrategy.driver ?? 'local';
  const driverOptions = entry.mountStrategy.driverOptions ?? {};
  const readOnly = entry.readOnly ?? true;
  switch (entry.type) {
    case 's3_mount':
      if (driver !== 'rclone' && driver !== 'mountpoint') {
        return undefined;
      }
      return {
        driver,
        options: {
          ...(driver === 'rclone'
            ? dockerRcloneS3Options(entry)
            : dockerMountpointS3Options(entry)),
          ...driverOptions,
        },
        readOnly,
      };
    case 'gcs_mount':
      if (driver !== 'rclone' && driver !== 'mountpoint') {
        return undefined;
      }
      return {
        driver,
        options: {
          ...(driver === 'rclone'
            ? dockerRcloneGcsOptions(entry)
            : dockerMountpointGcsOptions(entry)),
          ...driverOptions,
        },
        readOnly,
      };
    case 'r2_mount':
      if (driver !== 'rclone') {
        return undefined;
      }
      return {
        driver,
        options: {
          ...dockerRcloneR2Options(entry),
          ...driverOptions,
        },
        readOnly,
      };
    case 'azure_blob_mount':
      if (driver !== 'rclone') {
        return undefined;
      }
      return {
        driver,
        options: {
          ...dockerRcloneAzureBlobOptions(entry),
          ...driverOptions,
        },
        readOnly,
      };
    case 'box_mount':
      if (driver !== 'rclone') {
        return undefined;
      }
      return {
        driver,
        options: {
          ...dockerRcloneBoxOptions(entry),
          ...driverOptions,
        },
        readOnly,
      };
    default:
      return undefined;
  }
}

function azureBlobEndpoint(entry: AzureBlobMount): string | undefined {
  return entry.endpointUrl ?? entry.endpoint;
}

function validateCredentialPair(
  provider: string,
  mountType: string,
  accessKeyId?: string,
  secretAccessKey?: string,
): void {
  validateSandboxCredentialPair({
    accessKeyId,
    secretAccessKey,
    message: `${provider} mounts require both accessKeyId and secretAccessKey when either is provided.`,
    details: { mountType },
    code: 'mount_config_invalid',
  });
}

function dockerPosixDirname(path: string): string {
  const index = path.lastIndexOf('/');
  if (index <= 0) {
    return index === 0 ? '/' : '.';
  }
  return path.slice(0, index);
}

function resolveDockerMountPath(
  manifestRoot: string,
  logicalPath: string,
  entry: Mount | TypedMount,
): string {
  if (entry.mountPath?.startsWith('/')) {
    return entry.mountPath;
  }
  const mountPath = entry.mountPath ?? logicalPath;
  return joinSandboxLogicalPath(manifestRoot, mountPath);
}

function resolveDockerMountWorkspaceRelativePath(
  manifestRoot: string,
  logicalPath: string,
  entry: Mount | TypedMount,
): string | null {
  const target = resolveDockerMountPath(manifestRoot, logicalPath, entry);
  if (target === '/') {
    throw new SandboxUnsupportedFeatureError(
      'DockerSandboxClient does not support mounting over the container root.',
    );
  }
  try {
    const resolved = new WorkspacePathPolicy({ root: manifestRoot }).resolve(
      target,
      { forWrite: true },
    );
    return resolved.workspaceRelativePath ?? null;
  } catch {
    return null;
  }
}

function dockerMountArg(args: {
  type: 'bind' | 'volume';
  source: string;
  target: string;
  readOnly?: boolean;
  volumeDriver?: string;
  volumeOptions?: Record<string, string>;
}): string {
  return [
    dockerMountField('type', args.type),
    dockerMountField('source', args.source),
    dockerMountField('target', args.target),
    ...(args.readOnly ? ['readonly'] : []),
    ...(args.volumeDriver
      ? [dockerMountField('volume-driver', args.volumeDriver)]
      : []),
    ...Object.entries(args.volumeOptions ?? {}).map(([key, value]) =>
      dockerMountField('volume-opt', `${key}=${value}`),
    ),
  ].join(',');
}

function dockerMountField(key: string, value: string): string {
  return dockerMountCsvField(`${key}=${value}`);
}

function dockerMountCsvField(field: string): string {
  if (!/[",\n\r]/u.test(field)) {
    return field;
  }
  return `"${field.replace(/"/gu, '""')}"`;
}

function dockerVolumeName(containerName: string, mountPath: string): string {
  const pathHash = createHash('sha256')
    .update(mountPath)
    .digest('hex')
    .slice(0, 12);
  const safePath =
    mountPath.replace(/[^A-Za-z0-9_.-]+/gu, '_').replace(/^_+|_+$/gu, '') ||
    'workspace';
  return `${containerName}-${pathHash}-${safePath.slice(0, 80)}`;
}

async function removeDockerVolumes(volumeNames: string[]): Promise<void> {
  await Promise.all(
    volumeNames.map(async (volumeName) => {
      await runSandboxProcess('docker', ['volume', 'rm', '-f', volumeName], {
        timeoutMs: DOCKER_FAST_COMMAND_TIMEOUT_MS,
      }).catch(() => undefined);
    }),
  );
}

function dockerRcloneS3Options(entry: S3Mount): Record<string, string> {
  return withDefinedStringValues({
    type: 's3',
    's3-provider': entry.s3Provider ?? 'AWS',
    path: joinRemotePath(entry.bucket, entry.prefix),
    's3-access-key-id': entry.accessKeyId,
    's3-secret-access-key': entry.secretAccessKey,
    's3-session-token': entry.sessionToken,
    's3-endpoint': entry.endpointUrl,
    's3-region': entry.region,
  });
}

function dockerMountpointS3Options(entry: S3Mount): Record<string, string> {
  return withDefinedStringValues({
    bucket: entry.bucket,
    access_key_id: entry.accessKeyId,
    secret_access_key: entry.secretAccessKey,
    session_token: entry.sessionToken,
    endpoint_url: entry.endpointUrl,
    region: entry.region,
    prefix: entry.prefix,
  });
}

function dockerRcloneGcsOptions(entry: GCSMount): Record<string, string> {
  if (entry.accessId && entry.secretAccessKey) {
    return withDefinedStringValues({
      type: 's3',
      path: joinRemotePath(entry.bucket, entry.prefix),
      's3-provider': 'GCS',
      's3-access-key-id': entry.accessId,
      's3-secret-access-key': entry.secretAccessKey,
      's3-endpoint': entry.endpointUrl ?? 'https://storage.googleapis.com',
      's3-region': entry.region,
    });
  }
  return withDefinedStringValues({
    type: 'google cloud storage',
    path: joinRemotePath(entry.bucket, entry.prefix),
    'gcs-service-account-file': entry.serviceAccountFile,
    'gcs-service-account-credentials': entry.serviceAccountCredentials,
    'gcs-access-token': entry.accessToken,
  });
}

function dockerMountpointGcsOptions(entry: GCSMount): Record<string, string> {
  return withDefinedStringValues({
    bucket: entry.bucket,
    endpoint_url: entry.endpointUrl ?? 'https://storage.googleapis.com',
    access_key_id: entry.accessId,
    secret_access_key: entry.secretAccessKey,
    region: entry.region,
    prefix: entry.prefix,
  });
}

function dockerRcloneR2Options(entry: R2Mount): Record<string, string> {
  validateCredentialPair(
    'R2',
    entry.type,
    entry.accessKeyId,
    entry.secretAccessKey,
  );
  if (!entry.accountId) {
    throw new SandboxMountError(
      'R2 Docker volume mounts require accountId.',
      { mountType: entry.type },
      'mount_config_invalid',
    );
  }
  return withDefinedStringValues({
    type: 's3',
    path: joinRemotePath(entry.bucket, entry.prefix),
    's3-provider': 'Cloudflare',
    's3-endpoint':
      entry.customDomain ??
      `https://${entry.accountId}.r2.cloudflarestorage.com`,
    's3-access-key-id': entry.accessKeyId,
    's3-secret-access-key': entry.secretAccessKey,
  });
}

function dockerRcloneAzureBlobOptions(
  entry: AzureBlobMount,
): Record<string, string> {
  return withDefinedStringValues({
    type: 'azureblob',
    path: joinRemotePath(entry.container, entry.prefix),
    'azureblob-account': entry.account ?? entry.accountName,
    'azureblob-endpoint': azureBlobEndpoint(entry),
    'azureblob-msi-client-id': entry.identityClientId,
    'azureblob-key': entry.accountKey,
  });
}

function dockerRcloneBoxOptions(entry: BoxMount): Record<string, string> {
  return withDefinedStringValues({
    type: 'box',
    path: normalizeBoxRemotePath(entry.path),
    'box-client-id': entry.clientId,
    'box-client-secret': entry.clientSecret,
    'box-access-token': entry.accessToken,
    'box-token': entry.token,
    'box-box-config-file': entry.boxConfigFile,
    'box-config-credentials': entry.configCredentials,
    'box-box-sub-type':
      entry.boxSubType && entry.boxSubType !== 'user'
        ? entry.boxSubType
        : undefined,
    'box-root-folder-id': entry.rootFolderId,
    'box-impersonate': entry.impersonate,
    'box-owned-by': entry.ownedBy,
  });
}

function joinRemotePath(base: string, prefix: string | undefined): string {
  const normalizedPrefix = prefix?.replace(/^\/+|\/+$/gu, '');
  return normalizedPrefix ? `${base}/${normalizedPrefix}` : base;
}

function normalizeBoxRemotePath(path: string | undefined): string {
  return path?.replace(/^\/+/gu, '') ?? '';
}

function withDefinedStringValues(
  values: Record<string, string | undefined>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

function parseDockerPortBinding(
  stdout: string,
  containerPort: number,
): { host: string; port: number } {
  const line = stdout
    .split(/\r?\n/u)
    .map((value) => value.trim())
    .find(Boolean);
  if (!line) {
    throw new UserError(
      `Docker did not report a host binding for exposed port ${containerPort}.`,
    );
  }

  const bracketMatch = line.match(/^\[([^\]]+)\]:(\d+)$/u);
  const match = bracketMatch ?? line.match(/^(.+):(\d+)$/u);
  if (!match) {
    throw new UserError(
      `Docker reported an unrecognized host binding for exposed port ${containerPort}: ${line}`,
    );
  }

  const rawHost = match[1];
  return {
    host: normalizeDockerBindingHost(rawHost),
    port: normalizeExposedPort(Number(match[2])),
  };
}

function normalizeDockerBindingHost(host: string): string {
  if (host === '0.0.0.0') {
    return '127.0.0.1';
  }
  if (host === '::' || host === '') {
    return '::1';
  }
  return host;
}

function getHostDockerUser(): string | undefined {
  if (
    typeof process.getuid !== 'function' ||
    typeof process.getgid !== 'function'
  ) {
    return undefined;
  }

  return `${process.getuid()}:${process.getgid()}`;
}
