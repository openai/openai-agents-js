import { UserError } from '../../../errors';
import { SandboxConfigError, SandboxSnapshotNotFoundError } from '../../errors';
import {
  parentSnapshots,
  snapshotPublicationKey,
  type ParentSnapshots,
  type SnapshotPublication,
} from '../../internal/snapshotPersistence';
import type {
  SandboxArchiveLimits,
  SandboxSessionSerializationOptions,
} from '../../client';
import {
  isNoopSnapshotSpec,
  type RemoteSnapshot,
  type RemoteSnapshotSpec,
  type SnapshotSpec,
} from '../../snapshot';
import type {
  LocalSandboxSnapshot,
  LocalSandboxSnapshotSpec,
  LocalSnapshot,
  LocalSnapshotSpec,
} from '../types';
import { lstat, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { relativePosixPathWithinRoot } from '../../shared/posixPath';
import type { Manifest } from '../../manifest';
import { stableJsonStringify } from '../../shared/stableJson';
import { isRecord } from '../../shared/typeGuards';
import {
  clearDirectory,
  readStableSnapshotDirectoryEntries,
  readStableSnapshotFile,
  writeStableSnapshotFile,
  assertSafeSnapshotDestinationPath,
} from './snapshotFilesystem';
import {
  createWorkspaceArchive,
  restoreWorkspaceArchive,
  validateWorkspaceArchiveTree,
} from './workspaceArchive';
import { defaultLocalSnapshotBaseDir } from './localSnapshotPaths';
import { serializeManifest } from './manifestPersistence';

export const LOCAL_SNAPSHOT_FINGERPRINT_VERSION = 'workspace_tree_sha256_v1';
export type LocalSnapshotFingerprint = {
  fingerprint: string;
  version: typeof LOCAL_SNAPSHOT_FINGERPRINT_VERSION;
};

// Runtime-only bind destinations survive state copies but never enter serialized state.
export const localSnapshotMountTargets = Symbol('localSnapshotMountTargets');

export type LocalSnapshotState = {
  [localSnapshotMountTargets]?: readonly string[];
  workspaceRootPath: string;
  manifest: Manifest;
  snapshotExcludedPaths?: Iterable<string>;
  snapshotSpec?: SnapshotSpec | null;
  snapshot?: LocalSandboxSnapshot | null;
  snapshotFingerprint?: string | null;
  snapshotFingerprintVersion?: string | null;
};

// Bind lookup and persistence to the same ID and live store even if the
// caller reuses the configuration for another project during this session.
export async function prepareLocalSnapshotOnCreate(
  spec: LocalSandboxSnapshotSpec | undefined,
): Promise<{
  snapshotSpec: LocalSandboxSnapshotSpec | null;
  initialSnapshot?: { data: Uint8Array };
}> {
  if (spec?.type !== 'remote' || spec.restoreOnCreate !== true) {
    return { snapshotSpec: spec ?? null };
  }
  const { id, store } = spec;
  if (id === undefined) {
    throw new SandboxConfigError(
      'restoreOnCreate requires a remote snapshot ID.',
    );
  }
  const snapshotSpec: RemoteSnapshotSpec = {
    ...spec,
    type: 'remote',
    id,
    store,
  };
  const exists = await store.exists?.({ id });
  if (exists === false) return { snapshotSpec };

  // Once existence is confirmed even a subsequent not-found error must abort.
  let loaded;
  try {
    loaded = await store.load({ id });
  } catch (error) {
    if (exists === undefined && error instanceof SandboxSnapshotNotFoundError) {
      return { snapshotSpec };
    }
    throw error;
  }
  return { snapshotSpec, initialSnapshot: { data: loaded.data } };
}

export async function createLocalSnapshot(
  state: LocalSnapshotState,
  spec?: LocalSnapshotSpec,
): Promise<LocalSnapshot> {
  const snapshotPath = await mkdtempForSnapshot(spec);
  try {
    await copyDirectory(
      state.workspaceRootPath,
      snapshotPath,
      localSnapshotExcludedPaths(state),
    );
  } catch (error) {
    await rm(snapshotPath, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw error;
  }
  return {
    id: randomUUID(),
    type: 'local',
    path: snapshotPath,
  };
}

export async function persistLocalSnapshot<TState extends LocalSnapshotState>(
  providerName: string,
  state: TState,
  spec: SnapshotSpec | null,
  options: SandboxSessionSerializationOptions & {
    [snapshotPublicationKey]?: SnapshotPublication;
  },
  capture: <T>(
    operation: (source: LocalSnapshotState) => Promise<T>,
  ) => Promise<T> = (operation) => operation(state),
): Promise<LocalSandboxSnapshot | null> {
  const publication = options[snapshotPublicationKey];
  if (isNoopSnapshotSpec(spec)) {
    await replaceLocalSnapshot(state, null, undefined, publication);
    replaceLocalSnapshotFingerprint(state, null);
    return null;
  }
  if (isRemoteSnapshotSpec(spec)) {
    const { fingerprint, data } = await capture(async (source) => ({
      fingerprint: await computeLocalSnapshotFingerprint(source),
      data: await createWorkspaceArchive(
        source.workspaceRootPath,
        localSnapshotExcludedPaths(source),
      ),
    }));
    const action = publication?.disposition();
    if (action === 'skip') return null;
    // A pending Session append needs a separate archive until it succeeds.
    // Keep the named destination available to the parent through approval
    // and resume, including when the child finishes before the parent saves.
    const reserved = parentSnapshots(options);
    const fork =
      spec.id !== undefined &&
      (publication?.afterCleanup !== undefined ||
        action === 'fork' ||
        reserved?.(
          spec.store,
          spec.id,
          state,
          state.snapshot?.type === 'remote' ? state.snapshot.id : undefined,
        ));
    const id = fork ? randomUUID() : spec.id;
    const { store } = spec;
    const saved = await store.save({ id, data, metadata: spec.metadata });
    // Only this operation's newly allocated ID can be discarded before delivery.
    if (publication && fork && id && saved.id === id && store.delete) {
      publication.discardFork = async () => {
        await store.delete?.({ id });
      };
    }
    const snapshot: RemoteSnapshot = {
      id: saved.id,
      type: 'remote',
      ...(saved.metadata ? { metadata: saved.metadata } : {}),
    };
    // Forking leaves the configured destination intact, including after a
    // successful Session append. Only the new ID belongs to this checkpoint.
    if (fork && state.snapshot?.id === spec.id) {
      state.snapshot = snapshot;
    } else {
      await replaceLocalSnapshot(state, snapshot, reserved, publication);
    }
    replaceLocalSnapshotFingerprint(state, fingerprint);
    return snapshot;
  }
  if (spec && spec.type !== 'local') {
    throw new UserError(
      `${providerName} does not support snapshot specs of type "${spec.type}".`,
    );
  }

  const { fingerprint, snapshot } = await capture(async (source) => ({
    fingerprint: await computeLocalSnapshotFingerprint(source),
    snapshot: await createLocalSnapshot(
      source,
      (spec as LocalSnapshotSpec | null) ?? undefined,
    ),
  }));
  await replaceLocalSnapshot(state, snapshot, undefined, publication);
  replaceLocalSnapshotFingerprint(state, fingerprint);
  return snapshot;
}

export function serializeLocalSnapshotSpec(
  spec: LocalSandboxSnapshotSpec | null | undefined,
): Record<string, unknown> | null {
  if (!spec) {
    return null;
  }
  if (spec.type === 'remote') {
    return {
      type: 'remote',
      ...(typeof spec.id === 'string' ? { id: spec.id } : {}),
      ...(spec.metadata ? { metadata: structuredClone(spec.metadata) } : {}),
    };
  }
  return structuredClone(spec) as Record<string, unknown>;
}

export function rehydrateLocalSnapshotSpec(
  serialized: unknown,
  configured: LocalSandboxSnapshotSpec | null | undefined,
): LocalSandboxSnapshotSpec | null {
  // Remote SnapshotStore implementations can carry functions or credentials, so
  // serialized state stores only lookup fields and reattaches the live configured store.
  if (!isRecord(serialized)) {
    return null;
  }
  if (serialized.type !== 'remote') {
    return structuredClone(serialized) as LocalSandboxSnapshotSpec;
  }
  if (isRemoteSnapshotSpec(serialized as SnapshotSpec)) {
    return serialized as RemoteSnapshotSpec;
  }
  if (!isRemoteSnapshotSpec(configured)) {
    return null;
  }
  const id = typeof serialized.id === 'string' ? serialized.id : configured.id;
  const metadata = isRecord(serialized.metadata)
    ? (structuredClone(serialized.metadata) as Record<string, unknown>)
    : configured.metadata;
  return {
    type: 'remote',
    store: configured.store,
    ...(id ? { id } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

export async function replaceLocalSnapshot<TState extends LocalSnapshotState>(
  state: TState,
  snapshot: LocalSandboxSnapshot | null,
  reserved?: ParentSnapshots,
  publication?: SnapshotPublication,
): Promise<void> {
  const previousSnapshot = state.snapshot;
  state.snapshot = snapshot;
  if (previousSnapshot && publication?.isRetained?.(previousSnapshot)) return;
  // A later workspace save or session close can still fail. Keep each input
  // archive until the runner has successfully published the whole replacement.
  const retire = async (remove: () => Promise<void>) => {
    if (publication) (publication.retireSuperseded ??= []).push(remove);
    else await remove();
  };
  if (
    previousSnapshot?.type === 'local' &&
    previousSnapshot.path !== snapshot?.path &&
    previousSnapshot.path !== state.workspaceRootPath
  ) {
    const path = previousSnapshot.path;
    await retire(() => rm(path, { recursive: true, force: true }));
  }
  if (
    previousSnapshot?.type === 'remote' &&
    previousSnapshot.id !== snapshot?.id
  ) {
    const store = remoteSnapshotStoreFromSpec(state);
    const id = previousSnapshot.id;
    if (store?.delete) {
      await retire(async () => {
        if (!reserved?.(store, id, state, id)) {
          await store.delete?.({ id }).catch(() => undefined);
        }
      });
    }
  }
}

export async function canReuseLocalSnapshotWorkspace(
  state: LocalSnapshotState,
): Promise<boolean> {
  if (!(await localSnapshotIsRestorable(state))) {
    return true;
  }

  const storedFingerprint = state.snapshotFingerprint;
  const storedVersion = state.snapshotFingerprintVersion;
  if (
    !storedFingerprint ||
    storedVersion !== LOCAL_SNAPSHOT_FINGERPRINT_VERSION
  ) {
    return false;
  }

  const current = await computeLocalSnapshotFingerprint(state).catch(
    () => null,
  );
  // The fingerprint covers the persisted manifest plus durable workspace tree; ephemeral
  // paths are intentionally ignored because they are rebuilt after resume.
  return (
    current?.fingerprint === storedFingerprint &&
    current.version === storedVersion
  );
}

export async function localSnapshotIsRestorable(
  state: LocalSnapshotState,
): Promise<boolean> {
  if (state.snapshot?.type === 'remote') {
    const store = remoteSnapshotStoreFromSpec(state);
    if (!store) {
      return false;
    }
    if (store.exists) {
      return await store.exists({ id: state.snapshot.id });
    }
    return true;
  }
  return Boolean(
    state.snapshot?.type === 'local' && (await pathExists(state.snapshot.path)),
  );
}

export async function restoreLocalSnapshotToWorkspace<
  TState extends LocalSnapshotState,
>(
  state: TState,
  workspaceRootPath: string,
  options: {
    archiveLimits?: SandboxArchiveLimits | null;
    beforeClear?: () => Promise<void>;
  } = {},
): Promise<TState> {
  if (!(await localSnapshotIsRestorable(state))) {
    throw new UserError('No local snapshot is available to restore.');
  }

  const protectedPaths = localSnapshotExcludedPaths(state);
  const mounts = localSnapshotMountPaths(state);
  if (state.snapshot?.type === 'remote') {
    const store = remoteSnapshotStoreFromSpec(state);
    if (!store) {
      throw new UserError('No remote snapshot store is available to restore.');
    }
    const restored = await store.load({ id: state.snapshot.id });
    await restoreWorkspaceArchive(restored.data, workspaceRootPath, {
      ...options,
      protectedPaths,
      // Resume recreates links and container mounts after sticky permissions are restored.
      mounts,
    });
  } else {
    await replaceDirectoryContents(
      state.snapshot!.path,
      workspaceRootPath,
      protectedPaths,
      mounts,
      options.beforeClear,
    );
  }
  state.workspaceRootPath = workspaceRootPath;

  const fingerprint = await computeLocalSnapshotFingerprint(state).catch(
    () => null,
  );
  replaceLocalSnapshotFingerprint(state, fingerprint);
  return state;
}

export async function computeLocalSnapshotFingerprint(
  state: LocalSnapshotState,
): Promise<LocalSnapshotFingerprint> {
  const hash = createHash('sha256');
  appendHashFrame(hash, 'version', LOCAL_SNAPSHOT_FINGERPRINT_VERSION);
  appendHashFrame(
    hash,
    'manifest',
    stableJsonStringify(serializeManifest(state.manifest), {
      encodeBytes: (value) => ({
        type: 'Uint8Array',
        data: Buffer.from(value).toString('base64'),
      }),
    }),
  );
  await hashDirectory(
    hash,
    state.workspaceRootPath,
    localSnapshotExcludedPaths(state),
  );
  return {
    fingerprint: hash.digest('hex'),
    version: LOCAL_SNAPSHOT_FINGERPRINT_VERSION,
  };
}

export function localSnapshotMountPaths(
  state: LocalSnapshotState,
): Set<string> {
  // Docker binds this host directory independently of any container mount
  // above it. Only targets at or below the root occupy the host workspace.
  const { manifest } = state;
  const paths = new Set<string>();
  for (const target of [
    ...manifest.mountTargets().map(({ mountPath }) => mountPath),
    ...(state[localSnapshotMountTargets] ?? []),
  ]) {
    const relative = relativePosixPathWithinRoot(manifest.root, target);
    if (relative !== null) paths.add(relative);
  }
  return paths;
}

export function localSnapshotExcludedPaths(
  state: LocalSnapshotState,
): Set<string> {
  return new Set([
    ...state.manifest.ephemeralPersistencePaths(),
    ...localSnapshotMountPaths(state),
    ...(state.snapshotExcludedPaths ?? []),
  ]);
}

export async function copyDirectory(
  sourceRoot: string,
  destinationRoot: string,
  excludedLogicalPaths?: Set<string>,
  options: {
    expectedSourceStats?: Stats;
    destinationRootPath?: string;
    validatedMembers?: Map<string, 'file' | 'directory'>;
  } = {},
): Promise<void> {
  const {
    expectedSourceStats,
    destinationRootPath = destinationRoot,
    validatedMembers,
  } = options;
  const entries = await readStableSnapshotDirectoryEntries(
    sourceRoot,
    expectedSourceStats,
    excludedLogicalPaths,
  );
  await assertSafeSnapshotDestinationPath(destinationRootPath, destinationRoot);
  await mkdir(destinationRoot, { recursive: true });
  await assertSafeSnapshotDestinationPath(destinationRootPath, destinationRoot);
  for (const entry of entries) {
    const sourcePath = join(sourceRoot, entry.name);
    const destinationPath = join(destinationRoot, entry.name);
    const sourceStats = await lstat(sourcePath);
    if (!sourceStats.isDirectory() && !sourceStats.isFile()) continue;
    if (
      validatedMembers &&
      validatedMembers.get(destinationPath) !==
        (sourceStats.isDirectory() ? 'directory' : 'file')
    ) {
      throw new UserError('Snapshot changed after workspace validation.');
    }
    if (sourceStats.isDirectory()) {
      await copyDirectory(sourcePath, destinationPath, entry.exclusions, {
        expectedSourceStats: sourceStats,
        destinationRootPath,
        validatedMembers,
      });
      continue;
    }

    await assertSafeSnapshotDestinationPath(
      destinationRootPath,
      dirname(destinationPath),
    );
    await mkdir(dirname(destinationPath), { recursive: true });
    await assertSafeSnapshotDestinationPath(
      destinationRootPath,
      dirname(destinationPath),
    );
    await writeStableSnapshotFile(
      destinationRootPath,
      destinationPath,
      await readStableSnapshotFile(sourcePath, sourceStats),
      sourceStats.mode & 0o777,
    );
    const destinationStats = await lstat(destinationPath);
    if (!destinationStats.isFile()) {
      await rm(destinationPath, { recursive: true, force: true });
    }
  }
}

async function replaceDirectoryContents(
  sourceRoot: string,
  destinationRoot: string,
  protectedPaths: Set<string>,
  mounts: Set<string>,
  beforeClear?: () => Promise<void>,
): Promise<void> {
  let validatedMembers: Map<string, 'file' | 'directory'> | undefined;
  if (protectedPaths.has('')) {
    if ((await readStableSnapshotDirectoryEntries(sourceRoot)).length) {
      throw new UserError('Snapshot overlaps a protected workspace root.');
    }
    if (mounts.has('')) return;
  } else if (protectedPaths.size) {
    // The store and workspace can have different case and Unicode naming rules.
    const directories: string[] = [];
    const files: Array<{ destination: string }> = [];
    async function collect(source: string, target: string, expected?: Stats) {
      for (const { name } of await readStableSnapshotDirectoryEntries(
        source,
        expected,
      )) {
        const path = join(source, name);
        const destination = join(target, name);
        const stats = await lstat(path);
        if (stats.isDirectory()) {
          directories.push(destination);
          await collect(path, destination, stats);
        } else if (stats.isFile()) {
          files.push({ destination });
        }
      }
    }
    await collect(sourceRoot, destinationRoot);
    await validateWorkspaceArchiveTree(
      destinationRoot,
      { directories, files },
      protectedPaths,
      mounts,
    );
    validatedMembers = new Map();
    for (const directory of directories)
      validatedMembers.set(directory, 'directory');
    for (const { destination } of files)
      validatedMembers.set(destination, 'file');
  }
  await beforeClear?.();
  await clearDirectory(destinationRoot);
  if (protectedPaths.has('')) return;
  await copyDirectory(sourceRoot, destinationRoot, undefined, {
    validatedMembers,
  });
}

function replaceLocalSnapshotFingerprint(
  state: LocalSnapshotState,
  fingerprint: LocalSnapshotFingerprint | null,
): void {
  state.snapshotFingerprint = fingerprint?.fingerprint ?? null;
  state.snapshotFingerprintVersion = fingerprint?.version ?? null;
}

async function mkdtempForSnapshot(spec?: LocalSnapshotSpec): Promise<string> {
  const baseDir = spec?.baseDir ?? defaultLocalSnapshotBaseDir();
  await mkdir(baseDir, { recursive: true });
  return await mkdtemp(join(baseDir, 'openai-agents-sandbox-snapshot-'));
}

export function isRemoteSnapshotSpec(
  spec: SnapshotSpec | null | undefined,
): spec is RemoteSnapshotSpec {
  const store = (spec as { store?: unknown } | undefined)?.store;
  return (
    spec?.type === 'remote' &&
    typeof store === 'object' &&
    store !== null &&
    typeof (store as { save?: unknown }).save === 'function' &&
    typeof (store as { load?: unknown }).load === 'function'
  );
}

function remoteSnapshotStoreFromSpec(state: LocalSnapshotState) {
  const spec = state.snapshotSpec;
  return isRemoteSnapshotSpec(spec) ? spec.store : undefined;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function hashDirectory(
  hash: ReturnType<typeof createHash>,
  rootPath: string,
  excludedLogicalPaths: Set<string> | undefined,
  currentRelativePath: string = '',
  expectedSourceStats?: Stats,
): Promise<void> {
  const entries = await readStableSnapshotDirectoryEntries(
    rootPath,
    expectedSourceStats,
    excludedLogicalPaths,
  );
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const relativePath = currentRelativePath
      ? `${currentRelativePath}/${entry.name}`
      : entry.name;

    const entryPath = join(rootPath, entry.name);
    const entryStats = await lstat(entryPath);
    if (entryStats.isDirectory()) {
      appendHashFrame(hash, 'dir', relativePath);
      await hashDirectory(
        hash,
        entryPath,
        entry.exclusions,
        relativePath,
        entryStats,
      );
      continue;
    }

    if (!entryStats.isFile()) {
      continue;
    }

    const content = await readStableSnapshotFile(entryPath, entryStats);
    appendHashFrame(hash, 'file', relativePath);
    appendHashFrame(hash, 'bytes', String(content.byteLength));
    hash.update(content);
  }
}

function appendHashFrame(
  hash: ReturnType<typeof createHash>,
  label: string,
  value: string,
): void {
  // Length-delimited frames avoid collisions such as ["ab", "c"] vs ["a", "bc"].
  hash.update(label);
  hash.update('\0');
  hash.update(String(value.length));
  hash.update('\0');
  hash.update(value);
  hash.update('\0');
}
