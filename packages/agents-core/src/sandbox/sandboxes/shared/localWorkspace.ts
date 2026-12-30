import { UserError } from '../../../errors';
import { SandboxUnsupportedFeatureError } from '../../errors';
import type {
  SandboxArchiveLimits,
  SandboxConcurrencyLimits,
} from '../../client';
import type {
  Dir,
  Entry,
  File,
  GitRepo,
  LocalDir,
  LocalFile,
  Mount,
  TypedMount,
} from '../../entries';
import { isMount } from '../../entries';
import { Manifest, normalizeRelativePath } from '../../manifest';
import { validateMountCredentialBoundaries } from '../../mountSecurity';
import type { SandboxPathGrant } from '../../pathGrants';
import { permissionsForSandboxEntry } from '../../permissions';
import { WorkspacePathPolicy } from '../../workspacePaths';
import { formatSandboxProcessError, runSandboxProcess } from './runProcess';
import type { SandboxProcessResult } from './runProcess';
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import { constants, type Dirent, type Stats } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { tmpdir } from 'node:os';
import {
  isHostPathWithinRoot,
  isHostPathStrictlyWithinRoot,
  relativeHostPathEscapesRoot,
  sandboxPathGrantHostPath,
} from '../../shared/hostPath';
import {
  localSnapshotExcludedPaths,
  localSnapshotMountPaths,
  localSnapshotMountTargets,
} from './localSnapshots';
import { isAtOrBelowAnyPath } from './manifestPersistence';
import { restoreWorkspaceArchive } from './workspaceArchive';
import { assertSafeSnapshotDestinationPath } from './snapshotFilesystem';
import { isSandboxPathNotFoundError } from '../../shared/pathProbe';

const GIT_VERSION_TIMEOUT_MS = 10_000;
const GIT_CLONE_TIMEOUT_MS = 5 * 60_000;
const COMMIT_REF_PATTERN = /^[0-9a-fA-F]{7,40}$/;
const MATERIALIZATION_FILE_WRITE_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_TRUNC |
  constants.O_NOFOLLOW;
const LOCAL_SOURCE_FILE_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
const LOCAL_SOURCE_DIRECTORY_READ_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;

export type FilesystemRoots = Map<
  string,
  { content: string; entry: string } | Error
>;

type MaterializeLocalWorkspaceOptions = {
  reuseLocalBinds?: boolean;
  bindRoots?: FilesystemRoots;
  concurrencyLimits?: SandboxConcurrencyLimits;
  manifestRoot?: string;
  localSourceBaseDir?: string;
  localSourceGrants?: SandboxPathGrant[];
  allowLocalBindMounts?: boolean;
  allowIdentityMetadata?: boolean;
  supportsMount?: (entry: Mount | TypedMount) => boolean;
  materializeMount?: (args: {
    logicalPath: string;
    entry: Mount | TypedMount;
  }) => Promise<void>;
};

type MaterializeEntriesOptions = MaterializeLocalWorkspaceOptions & {
  skipMountEntries?: boolean;
  ephemeralPaths?: ReadonlySet<string>;
};

type StableLocalDirSource = {
  root: string;
  stat: Stats;
};

type LocalWorkspaceManifestMetadataOptions = {
  allowLocalBindMounts?: boolean;
  allowIdentityMetadata?: boolean;
  supportsMount?: (entry: Mount | TypedMount) => boolean;
};

// Staging can seal a populated directory before a sibling fails. Never follow a mount symlink.
async function restoreOwnerAccess(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory()) return;
  if ((info.mode & 0o700) !== 0o700) await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await restoreOwnerAccess(join(path, entry.name));
  }
}

// Only freshly allocated workspaces belong to this operation. Never roll back a resumed workspace.
export async function withNewWorkspace<T>(
  prefix: string,
  initialize: (root: string) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(prefix);
  try {
    return await initialize(root);
  } catch (error) {
    // Preserve the primary error and still attempt removal if permission restoration fails.
    await restoreOwnerAccess(root).catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function materializeLocalWorkspaceManifest(
  manifest: Manifest,
  workspaceRootPath: string,
  options: MaterializeLocalWorkspaceOptions & {
    initialSnapshot?: { data: Uint8Array };
    archiveLimits?: SandboxArchiveLimits | null;
    snapshotExcludedPaths?: Iterable<string>;
    mountedPaths?: readonly string[];
  } = {},
): Promise<void> {
  validateMountCredentialBoundaries(manifest);
  assertLocalWorkspaceManifestMetadataSupported(
    'Local sandbox materialization',
    manifest,
    {
      supportsMount: options.supportsMount,
      allowLocalBindMounts: options.allowLocalBindMounts,
      allowIdentityMetadata: options.allowIdentityMetadata,
    },
  );
  await mkdir(workspaceRootPath, { recursive: true });
  const { initialSnapshot } = options;
  let mounts: Set<string> | undefined;
  if (initialSnapshot) {
    const source = {
      manifest,
      workspaceRootPath,
      snapshotExcludedPaths: options.snapshotExcludedPaths,
      [localSnapshotMountTargets]: options.mountedPaths,
    };
    mounts = localSnapshotMountPaths(source);
    await restoreWorkspaceArchive(initialSnapshot.data, workspaceRootPath, {
      mode: 'fresh',
      // Bound automatic restoration by default. An explicit null opts out.
      archiveLimits:
        options.archiveLimits === undefined ? {} : options.archiveLimits,
      protectedPaths: localSnapshotExcludedPaths(source),
      mounts,
    });
  }
  await materializeEntries(workspaceRootPath, manifest.entries, '', {
    ephemeralPaths: initialSnapshot
      ? manifest.ephemeralEntryPaths()
      : undefined,
    ...options,
    manifestRoot: manifest.root,
    localSourceGrants: manifest.extraPathGrants,
    skipMountEntries: true,
  });
  // Docker installs path grants at container startup. Stage workspace-owned
  // parents now so they receive manifest modes before the container starts.
  if (mounts && options.mountedPaths?.length) {
    for (const target of mounts) {
      const parent = posix.dirname(target);
      if (parent === '.' || isAtOrBelowAnyPath(parent, mounts)) continue;
      await createMaterializationDirectory(
        workspaceRootPath,
        resolve(workspaceRootPath, parent),
        parent,
      );
    }
  }
  await materializeLocalWorkspaceManifestMounts(
    manifest,
    workspaceRootPath,
    options,
  );
  if (mounts) {
    const bindLinks: Stats[] = [];
    if (!options.materializeMount) {
      for (const target of mounts) {
        bindLinks.push(await lstat(resolve(workspaceRootPath, target)));
      }
    }
    await applyRestoredEntryPermissions(
      manifest,
      workspaceRootPath,
      mounts,
      bindLinks,
    );
  }
}

export function assertLocalWorkspaceManifestMetadataSupported(
  providerName: string,
  manifest: Manifest,
  options: LocalWorkspaceManifestMetadataOptions = {},
): void {
  if (!options.allowIdentityMetadata && manifest.users.length > 0) {
    throw new SandboxUnsupportedFeatureError(
      `${providerName} does not support manifest users yet.`,
    );
  }
  if (!options.allowIdentityMetadata && manifest.groups.length > 0) {
    throw new SandboxUnsupportedFeatureError(
      `${providerName} does not support manifest groups yet.`,
    );
  }

  for (const [logicalPath, entry] of Object.entries(manifest.entries)) {
    assertLocalWorkspaceEntryMetadataSupported(
      providerName,
      logicalPath,
      entry,
      options,
    );
  }
}

export async function materializeLocalWorkspaceManifestEntry(
  workspaceRootPath: string,
  logicalPath: string,
  entry: Entry,
  options: MaterializeEntriesOptions = {},
): Promise<void> {
  assertLocalWorkspaceEntryMetadataSupported(
    'Local sandbox materialization',
    logicalPath,
    entry,
    {
      supportsMount: options.supportsMount,
      allowLocalBindMounts: options.allowLocalBindMounts,
      allowIdentityMetadata: options.allowIdentityMetadata,
    },
  );
  if (isMount(entry)) {
    if (options.materializeMount) {
      await options.materializeMount({ logicalPath, entry });
      return;
    }
    await materializeLocalBindMountEntry(
      workspaceRootPath,
      logicalPath,
      entry,
      options,
    );
    return;
  }
  const destination = logicalPath
    ? resolve(workspaceRootPath, logicalPath)
    : workspaceRootPath;

  switch (entry.type) {
    case 'dir':
      await materializeDirEntry(
        workspaceRootPath,
        destination,
        entry,
        logicalPath,
        options,
      );
      break;
    case 'file':
      await materializeFileEntry(
        workspaceRootPath,
        destination,
        entry,
        logicalPath,
      );
      break;
    case 'local_file':
      await materializeLocalFileEntry(
        workspaceRootPath,
        destination,
        entry,
        logicalPath,
        options,
      );
      break;
    case 'local_dir':
      await materializeLocalDirEntry(
        workspaceRootPath,
        destination,
        entry,
        logicalPath,
        options,
      );
      break;
    case 'git_repo':
      await materializeGitRepoEntry(
        workspaceRootPath,
        destination,
        entry,
        logicalPath,
      );
      break;
    default:
      throw new UserError(
        `Unsupported sandbox entry type: ${(entry as Entry).type}`,
      );
  }

  if (options.ephemeralPaths) return;
  await applyEntryPermissions(
    workspaceRootPath,
    destination,
    entry,
    logicalPath,
  );
}

export async function materializeLocalWorkspaceManifestMounts(
  manifest: Manifest,
  workspaceRootPath: string,
  options: MaterializeLocalWorkspaceOptions = {},
): Promise<void> {
  validateMountCredentialBoundaries(manifest);
  assertLocalWorkspaceManifestMetadataSupported(
    'Local sandbox materialization',
    manifest,
    {
      supportsMount: options.supportsMount,
      allowLocalBindMounts: options.allowLocalBindMounts,
      allowIdentityMetadata: options.allowIdentityMetadata,
    },
  );
  for (const {
    logicalPath,
    entry,
  } of manifest.mountTargetsForMaterialization()) {
    await materializeLocalWorkspaceManifestEntry(
      workspaceRootPath,
      logicalPath,
      entry,
      {
        ...options,
        manifestRoot: manifest.root,
        localSourceGrants: manifest.extraPathGrants,
      },
    );
  }
}

// Remote archives carry no modes. Ephemeral inputs and mounts can create
// parents late, so apply effective manifest modes after staging, children first.
async function applyRestoredEntryPermissions(
  manifest: Manifest,
  workspaceRootPath: string,
  mounts: ReadonlySet<string>,
  bindLinks: readonly Stats[],
) {
  const entries = [...manifest.iterEntries()]
    // An effective mount target can replace a separately declared directory.
    .filter(
      ({ entry, logicalPath }) =>
        !isMount(entry) && !isAtOrBelowAnyPath(logicalPath, mounts),
    )
    .sort((a, b) => b.logicalPath.length - a.logicalPath.length);
  for (const { entry, logicalPath } of entries) {
    const destination = resolve(workspaceRootPath, logicalPath);
    let info: Stats;
    try {
      const status = await assertSafeMaterializationPath(
        workspaceRootPath,
        destination,
        logicalPath,
        bindLinks,
      );
      if (status === 'mounted') continue;
      info = await lstat(destination);
    } catch (error) {
      if (isMissingRestoredEntry(error)) continue;
      throw error;
    }
    const matches = info.isDirectory()
      ? entry.type === 'dir' ||
        entry.type === 'local_dir' ||
        entry.type === 'git_repo'
      : info.isFile() &&
        (entry.type === 'file' ||
          entry.type === 'local_file' ||
          (entry.type === 'git_repo' && entry.subpath));
    if (matches) {
      await applyEntryPermissions(
        workspaceRootPath,
        destination,
        entry,
        logicalPath,
      );
    }
  }
}

// A snapshot may have removed this entry or replaced an ancestor with a file.
function isMissingRestoredEntry(error: unknown): boolean {
  return (
    isSandboxPathNotFoundError(error) ||
    (error as NodeJS.ErrnoException).code === 'ENOTDIR'
  );
}

/** Reapply manifest sticky intent without replacing snapshot contents or modes. */
export async function restoreLocalWorkspaceManifestStickyPermissions(
  manifest: Manifest,
  workspaceRootPath: string,
): Promise<void> {
  for (const { logicalPath, entry } of manifest.iterEntries()) {
    if (
      isMount(entry) ||
      !permissionsForSandboxEntry(entry.permissions).sticky
    ) {
      continue;
    }
    const destination = resolve(workspaceRootPath, logicalPath);
    const info = await lstat(destination).catch((error: unknown) => {
      if (isMissingRestoredEntry(error)) return null;
      throw error;
    });
    if (info?.isDirectory()) {
      await assertSafeMaterializationPath(
        workspaceRootPath,
        destination,
        logicalPath,
      );
      const handle = await open(destination, LOCAL_SOURCE_DIRECTORY_READ_FLAGS);
      try {
        const openedInfo = await handle.stat();
        if (
          !openedInfo.isDirectory() ||
          !sameFilesystemEntry(info, openedInfo)
        ) {
          throw new UserError(
            `Sandbox sticky permission target changed during restore: ${logicalPath || '.'}`,
          );
        }
        await handle.chmod((openedInfo.mode & 0o7777) | 0o1000);
      } finally {
        await handle.close();
      }
    }
  }
}

export async function applyOwnershipRecursive(
  targetPath: string,
  uid: number,
  gid: number,
): Promise<void> {
  const info = await lstat(targetPath).catch((error: unknown) => {
    if (isSandboxPathNotFoundError(error)) {
      return null;
    }
    throw error;
  });
  if (!info) {
    return;
  }
  if (info.isSymbolicLink()) {
    return;
  }

  await chown(targetPath, uid, gid);
  if (!info.isDirectory()) {
    return;
  }

  const children = await readdir(targetPath);
  await Promise.all(
    children.map(async (child) => {
      await applyOwnershipRecursive(join(targetPath, child), uid, gid);
    }),
  );
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (!isSandboxPathNotFoundError(error)) {
      throw error;
    }
    let info: Stats;
    try {
      info = await lstat(path);
    } catch (probeError) {
      if (isSandboxPathNotFoundError(probeError)) {
        return false;
      }
      throw probeError;
    }
    if (info.isSymbolicLink()) {
      try {
        await stat(path);
        return true;
      } catch (retryError) {
        if (isSandboxPathNotFoundError(retryError)) {
          return false;
        }
        throw retryError;
      }
    }
    return true;
  }
}

export function joinSandboxLogicalPath(
  root: string,
  logicalPath: string,
): string {
  if (!logicalPath) {
    return root;
  }
  return root === '/' ? `/${logicalPath}` : `${root}/${logicalPath}`;
}

function assertLocalWorkspaceEntryMetadataSupported(
  providerName: string,
  logicalPath: string,
  entry: Entry,
  options: LocalWorkspaceManifestMetadataOptions = {},
): void {
  const displayPath = logicalPath || '.';
  if (isMount(entry)) {
    if (
      options.supportsMount?.(entry) ||
      (options.allowLocalBindMounts !== false &&
        isSupportedLocalBindMount(entry))
    ) {
      return;
    }
    throw new SandboxUnsupportedFeatureError(
      `${providerName} does not support this mount entry: ${displayPath}`,
    );
  }
  if (entry.group !== undefined) {
    throw new SandboxUnsupportedFeatureError(
      `${providerName} does not support sandbox entry group ownership yet: ${displayPath}`,
    );
  }

  if (entry.type !== 'dir' || !entry.children) {
    return;
  }

  for (const [childPath, childEntry] of Object.entries(entry.children)) {
    assertLocalWorkspaceEntryMetadataSupported(
      providerName,
      joinLogicalPath(logicalPath, childPath),
      childEntry,
      options,
    );
  }
}

async function materializeEntries(
  workspaceRootPath: string,
  entries: Record<string, Entry>,
  prefix: string = '',
  options: MaterializeEntriesOptions = {},
): Promise<void> {
  await runLimited(
    Object.entries(entries),
    resolveManifestEntryConcurrency(options.concurrencyLimits),
    async ([path, entry]) => {
      if (options.skipMountEntries && isMount(entry)) {
        return;
      }
      const logicalPath = prefix
        ? `${prefix}/${normalizeRelativePath(path)}`
        : normalizeRelativePath(path);
      // Traverse durable parents without recreating deleted entries. An ephemeral
      // directory owns its entire subtree, including ordinary children.
      if (
        options.ephemeralPaths &&
        !isAtOrBelowAnyPath(logicalPath, options.ephemeralPaths)
      ) {
        if (entry.type === 'dir' && entry.children) {
          await materializeEntries(
            workspaceRootPath,
            entry.children,
            logicalPath,
            options,
          );
        }
        return;
      }
      await materializeLocalWorkspaceManifestEntry(
        workspaceRootPath,
        logicalPath,
        entry,
        options,
      );
    },
  );
}

// Validate every existing link before recreating a missing one or clearing siblings.
export async function validateRetainedLocalWorkspace(
  manifest: Manifest,
  workspaceRootPath: string,
  bindRoots: MaterializeLocalWorkspaceOptions['bindRoots'],
): Promise<void> {
  await assertSafeSnapshotDestinationPath(workspaceRootPath, workspaceRootPath);
  for (const {
    logicalPath,
    entry,
  } of manifest.mountTargetsForMaterialization()) {
    await prepareLocalBindMount(workspaceRootPath, logicalPath, entry, {
      manifestRoot: manifest.root,
      reuseLocalBinds: true,
      bindRoots,
    });
  }
}

async function materializeLocalBindMountEntry(
  workspaceRootPath: string,
  logicalPath: string,
  entry: Mount | TypedMount,
  options: MaterializeLocalWorkspaceOptions,
): Promise<void> {
  const prepared = await prepareLocalBindMount(
    workspaceRootPath,
    logicalPath,
    entry,
    options,
  );
  if (!prepared) return;
  const { destination, mountLogicalPath, source, sourcePath } = prepared;
  const sourceEntry =
    options.bindRoots && !options.bindRoots.has(sourcePath)
      ? resolve(await realpath(dirname(sourcePath)), basename(sourcePath))
      : undefined;
  await createMaterializationParentDirectory(
    workspaceRootPath,
    destination,
    mountLogicalPath,
  );
  if (!options.reuseLocalBinds)
    await rm(destination, { recursive: true, force: true });
  await symlink(source, destination, 'dir');
  // Retain the target we installed before environment resolvers can rotate the alias.
  if (sourceEntry) {
    options.bindRoots?.set(sourcePath, { content: source, entry: sourceEntry });
  }
}

async function prepareLocalBindMount(
  workspaceRootPath: string,
  logicalPath: string,
  entry: Mount | TypedMount,
  options: MaterializeLocalWorkspaceOptions,
) {
  if (!isSupportedLocalBindMount(entry)) {
    throw new SandboxUnsupportedFeatureError(
      `Local sandbox materialization only supports mount entries with an absolute source and localBindMountStrategy(): ${logicalPath || '.'}`,
    );
  }
  if (entry.readOnly !== false) {
    throw new SandboxUnsupportedFeatureError(
      `Local sandbox materialization cannot enforce read-only local bind mounts: ${logicalPath || '.'}`,
    );
  }

  // A local bind mount is implemented as a symlink, so read-only semantics cannot be
  // enforced by this materializer itself.
  const source = await realpath(entry.source).catch(() => {
    throw new UserError(
      `Local bind mount source does not exist: ${entry.source}`,
    );
  });
  const retained = options.bindRoots?.get(entry.source);
  if (retained instanceof Error) throw retained;
  if (retained && retained.content !== source) {
    throw new UserError('Local bind source changed. Create a fresh sandbox.');
  }
  const sourceInfo = await lstat(source);
  if (!sourceInfo.isDirectory()) {
    throw new UserError(
      `Local bind mount source must be a directory: ${source}`,
    );
  }

  const mountLogicalPath = resolveMountLogicalPath(
    options.manifestRoot ?? '/workspace',
    logicalPath,
    entry.mountPath,
  );
  if (!mountLogicalPath) {
    throw new SandboxUnsupportedFeatureError(
      'Local sandbox materialization does not support mounting over the workspace root.',
    );
  }

  const destination = resolve(workspaceRootPath, mountLogicalPath);
  if (options.reuseLocalBinds) {
    await assertSafeMaterializationPath(
      workspaceRootPath,
      dirname(destination),
      mountLogicalPath,
    );
    const existing = await readlink(destination).catch((error) => {
      if (isSandboxPathNotFoundError(error)) return undefined;
      throw error;
    });
    if (existing === source) return;
    if (existing !== undefined) {
      throw new UserError('Local bind target changed. Create a fresh sandbox.');
    }
  }
  return { destination, mountLogicalPath, source, sourcePath: entry.source };
}

function isSupportedLocalBindMount(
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

function resolveMountLogicalPath(
  root: string,
  logicalPath: string,
  mountPath?: string,
): string {
  if (mountPath === undefined) {
    return normalizeRelativePath(logicalPath);
  }
  const resolved = new WorkspacePathPolicy({ root }).resolve(mountPath, {
    forWrite: true,
  });
  if (typeof resolved.workspaceRelativePath !== 'string') {
    throw new UserError(
      `Mount path "${mountPath}" escapes the workspace root.`,
    );
  }
  return normalizeRelativePath(resolved.workspaceRelativePath);
}

async function createMaterializationDirectory(
  workspaceRootPath: string,
  destination: string,
  logicalPath: string,
): Promise<void> {
  await assertSafeMaterializationPath(
    workspaceRootPath,
    destination,
    logicalPath,
  );
  await mkdir(destination, { recursive: true });
  await assertSafeMaterializationPath(
    workspaceRootPath,
    destination,
    logicalPath,
  );
}

async function createMaterializationParentDirectory(
  workspaceRootPath: string,
  destination: string,
  logicalPath: string,
): Promise<void> {
  const parent = dirname(destination);
  await assertSafeMaterializationPath(workspaceRootPath, parent, logicalPath);
  await mkdir(parent, { recursive: true });
  await assertSafeMaterializationPath(workspaceRootPath, parent, logicalPath);
  await assertSafeMaterializationPath(
    workspaceRootPath,
    destination,
    logicalPath,
  );
}

async function assertSafeMaterializationPath(
  workspaceRootPath: string,
  destination: string,
  logicalPath: string,
  bindLinks?: readonly Stats[],
): Promise<void | 'mounted'> {
  // Check after directory creation and again before writes so a concurrent symlink swap
  // cannot redirect manifest materialization outside the workspace root.
  const workspaceRootRealPath = await realpath(workspaceRootPath).catch(() => {
    throw materializationEscapesWorkspaceError(logicalPath);
  });
  const relativeDestination = relative(workspaceRootPath, destination);
  if (relativeHostPathEscapesRoot(relativeDestination)) {
    throw materializationEscapesWorkspaceError(logicalPath);
  }
  if (relativeDestination === '') {
    return;
  }

  let current = workspaceRootPath;
  for (const segment of relativeDestination.split(sep)) {
    if (!segment) {
      continue;
    }
    current = join(current, segment);
    const info = await lstat(current).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    });
    if (!info) {
      return;
    }
    if (info.isSymbolicLink()) {
      // Native case and Unicode aliases can name the same installed bind.
      // Stop before inspecting its target or any of its children.
      if (bindLinks?.some((link) => sameFilesystemEntry(link, info)))
        return 'mounted';
      throw new UserError(
        `Sandbox materialization path "${logicalPath || '.'}" escapes the workspace root through a symbolic link.`,
      );
    }

    const currentRealPath = await realpath(current).catch(() => {
      throw materializationEscapesWorkspaceError(logicalPath);
    });
    if (!isHostPathWithinRoot(workspaceRootRealPath, currentRealPath)) {
      throw materializationEscapesWorkspaceError(logicalPath);
    }
  }
}

async function materializeDirEntry(
  workspaceRootPath: string,
  destination: string,
  entry: Dir,
  logicalPath: string,
  options: MaterializeEntriesOptions,
): Promise<void> {
  await createMaterializationDirectory(
    workspaceRootPath,
    destination,
    logicalPath,
  );
  if (entry.children) {
    await materializeEntries(
      workspaceRootPath,
      entry.children,
      logicalPath,
      options,
    );
  }
}

async function materializeFileEntry(
  workspaceRootPath: string,
  destination: string,
  entry: File,
  logicalPath: string,
): Promise<void> {
  await createMaterializationParentDirectory(
    workspaceRootPath,
    destination,
    logicalPath,
  );
  await writeMaterializationFile(
    workspaceRootPath,
    destination,
    logicalPath,
    entry.content,
  );
}

async function materializeLocalFileEntry(
  workspaceRootPath: string,
  destination: string,
  entry: LocalFile,
  logicalPath: string,
  options: MaterializeLocalWorkspaceOptions,
): Promise<void> {
  await createMaterializationParentDirectory(
    workspaceRootPath,
    destination,
    logicalPath,
  );
  await writeMaterializationFile(
    workspaceRootPath,
    destination,
    logicalPath,
    await readStableLocalFile(
      resolveLocalSourcePath('local_file', entry.src, options),
    ),
  );
}

async function materializeLocalDirEntry(
  workspaceRootPath: string,
  destination: string,
  entry: LocalDir,
  logicalPath: string,
  options: MaterializeLocalWorkspaceOptions,
): Promise<void> {
  await copyLocalDirectory(
    resolveLocalSourcePath('local_dir', entry.src, options),
    destination,
    options,
    workspaceRootPath,
    logicalPath,
  );
}

function resolveLocalSourcePath(
  entryType: 'local_dir' | 'local_file',
  sourcePath: string,
  options: MaterializeLocalWorkspaceOptions,
): string {
  const base = resolve(options.localSourceBaseDir ?? process.cwd());
  const resolvedSourcePath = resolve(base, sourcePath);
  if (
    isHostPathWithinRoot(base, resolvedSourcePath) ||
    (options.localSourceGrants ?? []).some((grant) =>
      isHostPathWithinRoot(
        resolve(sandboxPathGrantHostPath(grant)),
        resolvedSourcePath,
      ),
    )
  ) {
    return resolvedSourcePath;
  }

  throw new UserError(
    `${entryType} source must stay within the local source base directory or manifest.extraPathGrants: ${resolvedSourcePath} (base: ${base})`,
  );
}

type LocalDirectoryContent =
  | { type: 'dir'; path: string }
  | { type: 'file'; path: string; content: Uint8Array };

export type LocalWorkspaceContent = (
  | { type: 'dir'; path: string; mustBeEmpty?: boolean }
  | { type: 'file'; path: string; content: Uint8Array }
  | {
      type: 'file';
      path: string;
      size: number;
      chunks: AsyncIterable<Uint8Array>;
    }
  | { type: 'symlink'; path: string; target: string }
) & { permissions?: number };

/** Read configured resources without opening any live workspace destination. */
export async function* readLocalWorkspaceEntry(
  entry: Entry,
  localSourceGrants: SandboxPathGrant[],
  privateGitRoot: string | undefined,
): AsyncGenerator<LocalWorkspaceContent> {
  assertLocalWorkspaceEntryMetadataSupported(
    'Local sandbox materialization',
    '',
    entry,
    { allowLocalBindMounts: false },
  );
  yield* readLocalWorkspaceEntryContents(
    entry,
    '',
    localSourceGrants,
    privateGitRoot,
  );
}

async function* readLocalWorkspaceEntryContents(
  entry: Entry,
  path: string,
  localSourceGrants: SandboxPathGrant[],
  privateGitRoot: string | undefined,
): AsyncGenerator<LocalWorkspaceContent> {
  const permissions =
    permissionsForSandboxEntry(entry.permissions).toMode() & 0o1777;
  switch (entry.type) {
    case 'dir':
      yield { type: 'dir', path, permissions };
      for (const [childPath, child] of Object.entries(entry.children ?? {})) {
        yield* readLocalWorkspaceEntryContents(
          child,
          posix.join(path, normalizeRelativePath(childPath)),
          localSourceGrants,
          privateGitRoot,
        );
      }
      return;
    case 'file':
      yield {
        type: 'file',
        path,
        permissions,
        content: Buffer.from(entry.content),
      };
      return;
    case 'local_file':
      yield {
        type: 'file',
        path,
        permissions,
        content: await readStableLocalFile(
          resolveLocalSourcePath('local_file', entry.src, {
            localSourceGrants,
          }),
        ),
      };
      return;
    case 'local_dir':
      for await (const item of readLocalDirectoryContents(
        resolveLocalSourcePath('local_dir', entry.src, { localSourceGrants }),
        '',
      )) {
        yield {
          ...item,
          path: posix.join(path, item.path),
          ...(item.path === '' ? { permissions } : {}),
        };
      }
      return;
    case 'git_repo': {
      if (privateGitRoot === undefined) {
        throw new UserError(
          'Git resources require a private temporary directory.',
        );
      }
      await assertGitAvailable();
      const temporary = await mkdtemp(join(privateGitRoot, 'checkout-'));
      try {
        const { result, commitFetchError } = await cloneGitRepo(
          normalizeGitRepository(entry),
          temporary,
          entry.ref,
        );
        if (result.status !== 0) {
          throw new UserError(
            `Failed to materialize git_repo entry ${entry.repo}: ${formatSandboxProcessError(commitFetchError ?? result)}`,
          );
        }
        const source = await resolveGitRepoSource(temporary, entry);
        const copiesTree = Boolean(
          entry.subpath || (entry.ref && looksLikeCommitRef(entry.ref)),
        );
        const info = await lstat(source);
        if (copiesTree && info.isFile()) {
          yield {
            type: 'file',
            path,
            permissions,
            content: await readFile(source),
          };
          return;
        }
        if (!info.isDirectory()) {
          throw new UserError(
            `git_repo subpath must resolve to a file or directory: ${entry.subpath}`,
          );
        }
        // SHA/subpath copies retain existing target modes; direct clones retain Git modes.
        const contents = copiesTree
          ? readLocalDirectoryContents(source, '')
          : readClonedGitContent(source, '');
        for await (const item of contents) {
          yield {
            ...item,
            path: posix.join(path, item.path),
            ...(item.path === '' ? { permissions } : {}),
            ...(item.path === '' && item.type === 'dir' && !copiesTree
              ? { mustBeEmpty: true }
              : {}),
          };
        }
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
      return;
    }
    default:
      throw new SandboxUnsupportedFeatureError(
        'Mount entries must be configured through the sandbox mount APIs.',
      );
  }
}

async function* readClonedGitContent(
  source: string,
  path: string,
): AsyncGenerator<LocalWorkspaceContent> {
  const info = await lstat(source);
  const permissions = info.mode & 0o1777;
  if (info.isSymbolicLink()) {
    yield { type: 'symlink', path, target: await readlink(source) };
  } else if (info.isFile()) {
    const handle = await open(source, LOCAL_SOURCE_FILE_READ_FLAGS);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || !sameFilesystemEntry(opened, info)) {
        throw new UserError('git_repo file changed while materializing.');
      }
      yield {
        type: 'file',
        path,
        permissions,
        size: opened.size,
        chunks: readClonedGitFileChunks(handle, opened.size),
      };
    } finally {
      await handle.close();
    }
  } else if (info.isDirectory()) {
    yield { type: 'dir', path, permissions };
    for await (const child of await opendir(source)) {
      yield* readClonedGitContent(
        join(source, child.name),
        posix.join(path, child.name),
      );
    }
  }
}

async function* readClonedGitFileChunks(
  handle: Awaited<ReturnType<typeof open>>,
  remaining: number,
): AsyncGenerator<Uint8Array> {
  while (remaining > 0) {
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) {
      throw new UserError('git_repo file changed while materializing.');
    }
    remaining -= bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function* readLocalDirectoryContents(
  sourceDir: string,
  relativePath: string,
  expectedSourceStat?: Stats,
): AsyncGenerator<LocalDirectoryContent> {
  const source = await resolveStableLocalDirSource(
    sourceDir,
    expectedSourceStat,
  );
  yield { type: 'dir', path: relativePath };
  for await (const child of await opendir(sourceDir)) {
    await assertStableLocalDirPath(sourceDir, source.stat);
    const sourcePath = join(sourceDir, child.name);
    const path = relativePath ? `${relativePath}/${child.name}` : child.name;
    if (child.isDirectory()) {
      const childStat = await assertStableLocalDirChild(
        source.root,
        sourcePath,
      );
      yield* readLocalDirectoryContents(sourcePath, path, childStat);
    } else if (child.isFile()) {
      yield {
        type: 'file',
        path,
        content: await readStableLocalDirFile(source.root, sourcePath),
      };
    } else if (child.isSymbolicLink()) {
      throw new UserError(
        `local_dir entries do not support symbolic links: ${sourcePath}`,
      );
    } else {
      throw new UserError(
        `local_dir entries do not support this file type: ${sourcePath}`,
      );
    }
  }
  await assertStableLocalDirPath(sourceDir, source.stat);
}

async function copyLocalDirectory(
  sourceDir: string,
  destination: string,
  options: MaterializeLocalWorkspaceOptions,
  workspaceRootPath: string,
  logicalPath: string,
  expectedSourceStat?: Stats,
): Promise<void> {
  const source = await resolveStableLocalDirSource(
    sourceDir,
    expectedSourceStat,
  );
  await createMaterializationDirectory(
    workspaceRootPath,
    destination,
    logicalPath,
  );
  const children = await readStableLocalDirEntries(sourceDir, source.stat);

  await runLimited(
    children,
    resolveLocalDirEntryConcurrency(options.concurrencyLimits),
    async (child) => {
      const sourcePath = join(sourceDir, child.name);
      const destinationPath = join(destination, child.name);
      const childLogicalPath = joinLogicalPath(logicalPath, child.name);

      if (child.isDirectory()) {
        const childSourceStat = await assertStableLocalDirChild(
          source.root,
          sourcePath,
        );
        await copyLocalDirectory(
          sourcePath,
          destinationPath,
          options,
          workspaceRootPath,
          childLogicalPath,
          childSourceStat,
        );
        return;
      }
      if (child.isFile()) {
        await writeMaterializationFile(
          workspaceRootPath,
          destinationPath,
          childLogicalPath,
          await readStableLocalDirFile(source.root, sourcePath),
        );
        return;
      }
      if (child.isSymbolicLink()) {
        throw new UserError(
          `local_dir entries do not support symbolic links: ${sourcePath}`,
        );
      }
    },
  );
}

async function writeMaterializationFile(
  workspaceRootPath: string,
  destination: string,
  logicalPath: string,
  content: string | Uint8Array,
): Promise<void> {
  await assertSafeMaterializationPath(
    workspaceRootPath,
    destination,
    logicalPath,
  );

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(destination, MATERIALIZATION_FILE_WRITE_FLAGS);
  } catch (error) {
    if (isPathChangedError(error)) {
      throw materializationEscapesWorkspaceError(logicalPath);
    }
    throw error;
  }
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }

  await assertSafeMaterializationPath(
    workspaceRootPath,
    destination,
    logicalPath,
  );
}

async function resolveStableLocalDirSource(
  sourceDir: string,
  expectedSourceStat?: Stats,
): Promise<StableLocalDirSource> {
  await assertNoLocalSourceSymlinkAncestors(
    sourceDir,
    'local_dir',
    localDirPathChangedError,
  );
  const sourceStat = await statStableLocalSourcePath(sourceDir);
  if (sourceStat.isSymbolicLink()) {
    throw new UserError(
      `local_dir entries do not support symbolic links: ${sourceDir}`,
    );
  }
  if (!sourceStat.isDirectory()) {
    throw new UserError(`local_dir source must be a directory: ${sourceDir}`);
  }
  if (
    expectedSourceStat &&
    !sameFilesystemEntry(sourceStat, expectedSourceStat)
  ) {
    throw localDirPathChangedError(sourceDir);
  }

  const sourceRoot = await realpathStableLocalSourcePath(sourceDir);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(sourceDir, LOCAL_SOURCE_DIRECTORY_READ_FLAGS);
  } catch (error) {
    if (isPathChangedError(error)) {
      throw localDirPathChangedError(sourceDir);
    }
    throw error;
  }
  try {
    const openedStat = await handle.stat();
    if (
      !openedStat.isDirectory() ||
      !sameFilesystemEntry(openedStat, sourceStat)
    ) {
      throw localDirPathChangedError(sourceDir);
    }
    return { root: sourceRoot, stat: openedStat };
  } finally {
    await handle.close();
  }
}

async function readStableLocalDirEntries(
  sourceDir: string,
  expectedStat: Stats,
): Promise<Array<Dirent<string>>> {
  let children: Array<Dirent<string>>;
  try {
    children = await readdir(sourceDir, { withFileTypes: true });
  } catch (error) {
    if (isPathChangedError(error)) {
      throw localDirPathChangedError(sourceDir);
    }
    throw error;
  }

  await assertStableLocalDirPath(sourceDir, expectedStat);
  return children;
}

async function assertStableLocalDirPath(
  sourcePath: string,
  expectedStat: Stats,
): Promise<void> {
  const currentStat = await statStableLocalSourcePath(sourcePath);
  if (
    currentStat.isSymbolicLink() ||
    !currentStat.isDirectory() ||
    !sameFilesystemEntry(currentStat, expectedStat)
  ) {
    throw localDirPathChangedError(sourcePath);
  }
}

async function readStableLocalFile(sourcePath: string): Promise<Uint8Array> {
  await assertNoLocalSourceSymlinkAncestors(
    sourcePath,
    'local_file',
    localFilePathChangedError,
  );
  const sourceStat = await statStableLocalSourcePath(
    sourcePath,
    localFilePathChangedError,
  );
  if (sourceStat.isSymbolicLink()) {
    throw new UserError(
      `local_file entries do not support symbolic links: ${sourcePath}`,
    );
  }
  if (!sourceStat.isFile()) {
    throw localFilePathChangedError(sourcePath);
  }

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(sourcePath, LOCAL_SOURCE_FILE_READ_FLAGS);
  } catch (error) {
    if (isPathChangedError(error)) {
      throw localFilePathChangedError(sourcePath);
    }
    throw error;
  }
  try {
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || !sameFilesystemEntry(openedStat, sourceStat)) {
      throw localFilePathChangedError(sourcePath);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function assertNoLocalSourceSymlinkAncestors(
  sourcePath: string,
  entryType: 'local_dir' | 'local_file',
  pathChangedError: (path: string) => UserError,
): Promise<void> {
  const resolvedPath = resolve(sourcePath);
  let current = dirname(resolvedPath);

  while (current !== dirname(current)) {
    const parent = dirname(current);
    if (parent === dirname(parent)) {
      break;
    }
    let currentStat: Stats;
    try {
      currentStat = await lstat(current);
    } catch (error) {
      if (isPathChangedError(error)) {
        throw pathChangedError(sourcePath);
      }
      throw error;
    }
    if (currentStat.isSymbolicLink()) {
      throw new UserError(
        `${entryType} entries do not support symbolic link ancestors: ${sourcePath}`,
      );
    }
    current = parent;
  }
}

async function readStableLocalDirFile(
  sourceRoot: string,
  sourcePath: string,
): Promise<Uint8Array> {
  const sourceStat = await statStableLocalSourcePath(sourcePath);
  if (sourceStat.isSymbolicLink()) {
    throw new UserError(
      `local_dir entries do not support symbolic links: ${sourcePath}`,
    );
  }
  if (!sourceStat.isFile()) {
    throw localDirPathChangedError(sourcePath);
  }

  const resolvedSourcePath = await realpathStableLocalSourcePath(sourcePath);
  if (!isHostPathStrictlyWithinRoot(sourceRoot, resolvedSourcePath)) {
    throw localDirPathChangedError(sourcePath);
  }

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(sourcePath, LOCAL_SOURCE_FILE_READ_FLAGS);
  } catch (error) {
    if (isPathChangedError(error)) {
      throw localDirPathChangedError(sourcePath);
    }
    throw error;
  }
  try {
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || !sameFilesystemEntry(openedStat, sourceStat)) {
      throw localDirPathChangedError(sourcePath);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function statStableLocalSourcePath(
  sourcePath: string,
  pathChangedError: (
    sourcePath: string,
  ) => UserError = localDirPathChangedError,
): Promise<Stats> {
  try {
    return await lstat(sourcePath);
  } catch (error) {
    if (isPathChangedError(error)) {
      throw pathChangedError(sourcePath);
    }
    throw error;
  }
}

async function realpathStableLocalSourcePath(
  sourcePath: string,
  pathChangedError: (
    sourcePath: string,
  ) => UserError = localDirPathChangedError,
): Promise<string> {
  try {
    return await realpath(sourcePath);
  } catch (error) {
    if (isPathChangedError(error)) {
      throw pathChangedError(sourcePath);
    }
    throw error;
  }
}

function localDirPathChangedError(sourcePath: string): UserError {
  return new UserError(
    `local_dir entry path changed while materializing: ${sourcePath}`,
  );
}

function localFilePathChangedError(sourcePath: string): UserError {
  return new UserError(
    `local_file entry path changed while materializing: ${sourcePath}`,
  );
}

function isPathChangedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ELOOP' ||
      error.code === 'ENOENT' ||
      error.code === 'ENOTDIR')
  );
}

async function assertStableLocalDirChild(
  sourceRoot: string,
  sourcePath: string,
): Promise<Stats> {
  // local_dir deliberately rejects symlinks so a host-side source cannot smuggle
  // files outside the declared directory into the sandbox.
  const sourceStat = await statStableLocalSourcePath(sourcePath);
  if (sourceStat.isSymbolicLink()) {
    throw new UserError(
      `local_dir entries do not support symbolic links: ${sourcePath}`,
    );
  }
  if (!sourceStat.isDirectory()) {
    throw localDirPathChangedError(sourcePath);
  }

  const resolvedSourcePath = await realpathStableLocalSourcePath(sourcePath);
  if (!isHostPathStrictlyWithinRoot(sourceRoot, resolvedSourcePath)) {
    throw localDirPathChangedError(sourcePath);
  }

  return sourceStat;
}

function sameFilesystemEntry(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function materializeGitRepoEntry(
  workspaceRootPath: string,
  destination: string,
  entry: GitRepo,
  logicalPath: string,
): Promise<void> {
  await assertGitAvailable();

  const repository = normalizeGitRepository(entry);
  const cloneIntoTemporaryDirectory =
    Boolean(entry.subpath) ||
    Boolean(entry.ref && looksLikeCommitRef(entry.ref));
  const cloneDestination = cloneIntoTemporaryDirectory
    ? await mkdtemp(join(tmpdir(), 'openai-agents-git-repo-'))
    : destination;
  try {
    if (cloneIntoTemporaryDirectory) {
      await mkdir(dirname(cloneDestination), { recursive: true });
    } else {
      await createMaterializationParentDirectory(
        workspaceRootPath,
        cloneDestination,
        logicalPath,
      );
    }
    const { result: cloneResult, commitFetchError } = await cloneGitRepo(
      repository,
      cloneDestination,
      entry.ref,
    );
    if (cloneResult.status !== 0) {
      throw new UserError(
        `Failed to materialize git_repo entry ${entry.repo}: ${formatSandboxProcessError(commitFetchError ?? cloneResult)}`,
      );
    }
    if (!cloneIntoTemporaryDirectory) {
      await assertSafeMaterializationPath(
        workspaceRootPath,
        destination,
        logicalPath,
      );
      return;
    }

    const sourcePath = await resolveGitRepoSource(cloneDestination, entry);
    const sourceInfo = await lstat(sourcePath);
    if (sourceInfo.isDirectory()) {
      await copyLocalDirectory(
        sourcePath,
        destination,
        {},
        workspaceRootPath,
        logicalPath,
      );
      return;
    }
    if (sourceInfo.isFile()) {
      await createMaterializationParentDirectory(
        workspaceRootPath,
        destination,
        logicalPath,
      );
      await writeMaterializationFile(
        workspaceRootPath,
        destination,
        logicalPath,
        await readFile(sourcePath),
      );
      return;
    }
    throw new UserError(
      `git_repo subpath must resolve to a file or directory: ${entry.subpath}`,
    );
  } finally {
    if (cloneIntoTemporaryDirectory) {
      await rm(cloneDestination, { recursive: true, force: true });
    }
  }
}

async function resolveGitRepoSource(
  cloneRoot: string,
  entry: GitRepo,
): Promise<string> {
  const source = entry.subpath ? resolve(cloneRoot, entry.subpath) : cloneRoot;
  if (
    entry.subpath &&
    !isHostPathStrictlyWithinRoot(
      await realpath(cloneRoot),
      await realpath(source),
    )
  ) {
    throw new UserError(
      `git_repo subpath escapes the cloned repository: ${entry.subpath}`,
    );
  }
  return source;
}

async function assertGitAvailable(): Promise<void> {
  const gitVersion = await runSandboxProcess('git', ['--version'], {
    timeoutMs: GIT_VERSION_TIMEOUT_MS,
  });
  if (gitVersion.status !== 0) {
    throw new UserError(
      'git_repo entries require a local `git` executable, but `git` was not found.',
    );
  }
}

async function cloneGitRepo(
  repository: string,
  destination: string,
  ref: string | undefined,
): Promise<{
  result: SandboxProcessResult;
  commitFetchError?: SandboxProcessResult;
}> {
  if (!ref || !looksLikeCommitRef(ref)) {
    return { result: await cloneNamedRef(repository, destination, ref) };
  }

  // Branch/tag shallow clone does not reliably fetch arbitrary SHAs, so commit-looking
  // refs take the explicit init/fetch/checkout path first.
  const result = await fetchCommitRef(repository, destination, ref);
  if (result.status === 0) {
    return { result };
  }

  await rm(destination, { recursive: true, force: true });
  return {
    result: await cloneNamedRef(repository, destination, ref),
    commitFetchError: result,
  };
}

async function cloneNamedRef(
  repository: string,
  destination: string,
  ref: string | undefined,
): Promise<SandboxProcessResult> {
  const args = ['clone', '--depth', '1'];
  if (ref) {
    args.push('--branch', ref);
  }
  args.push('--', repository, destination);
  return await runSandboxProcess('git', args, {
    timeoutMs: GIT_CLONE_TIMEOUT_MS,
  });
}

async function fetchCommitRef(
  repository: string,
  destination: string,
  ref: string,
): Promise<SandboxProcessResult> {
  const steps: string[][] = [
    ['init', destination],
    ['-C', destination, 'remote', 'add', 'origin', repository],
    ['-C', destination, 'fetch', '--depth', '1', '--no-tags', 'origin', ref],
    ['-C', destination, 'checkout', '--detach', 'FETCH_HEAD'],
  ];

  for (const args of steps) {
    const result = await runSandboxProcess('git', args, {
      timeoutMs: GIT_CLONE_TIMEOUT_MS,
    });
    if (result.status !== 0) {
      return result;
    }
  }

  return {
    status: 0,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
  };
}

function looksLikeCommitRef(ref: string): boolean {
  return COMMIT_REF_PATTERN.test(ref);
}

async function runLimited<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  if (limit <= 1) {
    for (const item of items) {
      await fn(item);
    }
    return;
  }

  let nextIndex = 0;
  // This intentionally stays as a tiny work queue rather than adding a dependency for
  // the few manifest and local_dir concurrency limits used here.
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (nextIndex < items.length) {
        const item = items[nextIndex++];
        await fn(item);
      }
    },
  );
  try {
    await Promise.all(workers);
  } catch (error) {
    // Stop assigning work and wait for writers before the caller removes the workspace.
    nextIndex = items.length;
    await Promise.allSettled(workers);
    throw error;
  }
}

function resolveManifestEntryConcurrency(
  limits?: SandboxConcurrencyLimits,
): number {
  return normalizeConcurrencyLimit(limits?.manifestEntries, 4);
}

function resolveLocalDirEntryConcurrency(
  limits?: SandboxConcurrencyLimits,
): number {
  return normalizeConcurrencyLimit(limits?.localDirFiles, 4);
}

function normalizeConcurrencyLimit(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value < 1) {
    throw new UserError('Sandbox concurrency limits must be positive numbers.');
  }

  return Math.floor(value);
}

function joinLogicalPath(parent: string, child: string): string {
  const normalizedChild = normalizeRelativePath(child);
  if (!parent || parent === '.') {
    return normalizedChild;
  }
  let parentEnd = parent.length;
  while (parentEnd > 0 && parent[parentEnd - 1] === '/') {
    parentEnd--;
  }
  return `${parent.slice(0, parentEnd)}/${normalizedChild}`;
}

async function applyEntryPermissions(
  workspaceRootPath: string,
  destination: string,
  entry: Entry,
  logicalPath: string,
): Promise<void> {
  await assertSafeMaterializationPath(
    workspaceRootPath,
    destination,
    logicalPath,
  );
  const permissions = permissionsForSandboxEntry(entry.permissions);
  await chmod(destination, permissions.toMode() & 0o1777);
}

function materializationEscapesWorkspaceError(logicalPath: string): UserError {
  return new UserError(
    `Sandbox materialization path "${logicalPath || '.'}" escapes the workspace root.`,
  );
}

function normalizeGitRepository(entry: GitRepo): string {
  const repository = entry.repo;
  if (!repository) {
    throw new UserError('git_repo entries require a repo.');
  }
  if (repository.includes('://') || repository.startsWith('git@')) {
    return repository;
  }

  return `https://${entry.host ?? 'github.com'}/${repository}.git`;
}
