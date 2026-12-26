import { constants, type Stats } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  realpath,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { UserError } from '../../../errors';
import {
  isHostPathWithinRoot,
  relativeHostPathEscapesRoot,
} from '../../shared/hostPath';

const SNAPSHOT_FILE_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
const SNAPSHOT_FILE_WRITE_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_TRUNC |
  constants.O_NOFOLLOW;

export async function clearDirectory(
  destinationRoot: string,
  mounts?: Set<string>,
): Promise<void> {
  await assertSafeSnapshotDestinationPath(destinationRoot, destinationRoot);
  const entries = await readStableSnapshotDirectoryEntries(
    destinationRoot,
    undefined,
    mounts,
  );
  // Recursive rm and parallel siblings can reject with deletions still in
  // flight. Finish each operation before a Docker writer can be resumed.
  for (const { name, exclusions } of entries) {
    const path = join(destinationRoot, name);
    if (!(await lstat(path)).isDirectory()) {
      await unlink(path);
    } else if (exclusions?.size) {
      await clearDirectory(path, exclusions);
    } else {
      // Empty directories need not be readable to be removed.
      try {
        await rmdir(path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
        await clearDirectory(path);
        await rmdir(path);
      }
    }
  }
}

export async function snapshotEntryKey(
  path: string,
  names?: ReadonlySet<string>,
): Promise<string> {
  const info = await lstat(path, { bigint: true });
  // Existing hard links have separate names when the workspace is replaced.
  const id = `${info.dev}:${info.ino}`;
  if (info.isDirectory() || info.nlink === 1n) return id;
  const entries = names ?? new Set(await readdir(dirname(path)));
  const name = basename(path);
  if (entries.has(name)) return `${id}/${name}`;
  if (info.isFile()) {
    const canonical = basename(await realpath(path));
    if (entries.has(canonical)) return `${id}/${canonical}`;
  }
  throw new UserError(
    `Cannot distinguish hard-linked workspace archive paths: ${name}`,
  );
}

export async function readStableSnapshotDirectoryEntries(
  sourceRoot: string,
  expectedSourceStats?: Stats,
  exclusions?: Set<string>,
): Promise<Array<{ name: string; exclusions?: Set<string> }>> {
  if (exclusions?.has('')) return [];
  const sourceStats = await lstat(sourceRoot);
  if (
    !sourceStats.isDirectory() ||
    (expectedSourceStats &&
      !sameFilesystemEntry(sourceStats, expectedSourceStats))
  ) {
    throw snapshotPathChangedError(sourceRoot);
  }

  const entries = await readdir(sourceRoot, { withFileTypes: true });
  await assertStableSnapshotDirectory(sourceRoot, sourceStats);
  if (!exclusions?.size) return entries;

  const children = new Map<string, Set<string>>();
  const names = new Set(entries.map((entry) => entry.name));
  for (const path of exclusions) {
    const [component, ...rest] = path.split('/');
    let name = component;
    if (!names.has(component)) {
      // Ask the host about alternate case or Unicode spellings without following links.
      const requested = await snapshotEntryKey(
        join(sourceRoot, component),
        names,
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!requested) continue;
      for (const entry of entries) {
        if (
          requested ===
          (await snapshotEntryKey(join(sourceRoot, entry.name), names))
        ) {
          name = entry.name;
          break;
        }
      }
      if (!names.has(name)) throw snapshotPathChangedError(sourceRoot);
    }
    const paths = children.get(name) ?? new Set<string>();
    paths.add(rest.join('/'));
    children.set(name, paths);
  }
  await assertStableSnapshotDirectory(sourceRoot, sourceStats);
  return entries
    .map(({ name }) => ({ name, exclusions: children.get(name) }))
    .filter((entry) => !entry.exclusions?.has(''));
}

async function assertStableSnapshotDirectory(
  sourceRoot: string,
  expectedSourceStats: Stats,
): Promise<void> {
  const sourceStats = await lstat(sourceRoot);
  if (
    !sourceStats.isDirectory() ||
    !sameFilesystemEntry(sourceStats, expectedSourceStats)
  ) {
    throw snapshotPathChangedError(sourceRoot);
  }
}

export async function readStableSnapshotFile(
  sourcePath: string,
  expectedSourceStats: Stats,
): Promise<Uint8Array> {
  const sourceStats = await lstat(sourcePath);
  if (
    !sourceStats.isFile() ||
    !sameFilesystemEntry(sourceStats, expectedSourceStats)
  ) {
    throw snapshotPathChangedError(sourcePath);
  }

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(sourcePath, SNAPSHOT_FILE_READ_FLAGS);
  } catch (error) {
    if (isPathChangedError(error)) {
      throw snapshotPathChangedError(sourcePath);
    }
    throw error;
  }
  try {
    const openedStats = await handle.stat();
    if (
      !openedStats.isFile() ||
      !sameFilesystemEntry(openedStats, sourceStats)
    ) {
      throw snapshotPathChangedError(sourcePath);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function writeStableSnapshotFile(
  destinationRoot: string,
  destinationPath: string,
  content: Uint8Array,
  mode?: number,
): Promise<void> {
  await assertSafeSnapshotDestinationPath(destinationRoot, destinationPath);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(destinationPath, SNAPSHOT_FILE_WRITE_FLAGS, mode);
  } catch (error) {
    if (isPathChangedError(error)) {
      throw snapshotPathChangedError(destinationPath);
    }
    throw error;
  }
  try {
    await handle.writeFile(content);
    if (mode !== undefined) {
      await handle.chmod(mode);
    }
  } finally {
    await handle.close();
  }
  await assertSafeSnapshotDestinationPath(destinationRoot, destinationPath);
}

export async function assertSafeSnapshotDestinationPath(
  destinationRoot: string,
  destinationPath: string,
): Promise<void> {
  const rootStats = await lstat(destinationRoot).catch(() => undefined);
  if (!rootStats?.isDirectory() || rootStats.isSymbolicLink()) {
    throw snapshotPathChangedError(destinationRoot);
  }

  const rootRealPath = await realpath(destinationRoot).catch(() => {
    throw snapshotPathChangedError(destinationRoot);
  });
  const relativeDestination = relative(destinationRoot, destinationPath);
  if (relativeHostPathEscapesRoot(relativeDestination)) {
    throw snapshotPathChangedError(destinationPath);
  }
  if (relativeDestination === '') {
    return;
  }

  let current = destinationRoot;
  for (const segment of relativeDestination.split(sep)) {
    if (!segment) {
      continue;
    }
    current = join(current, segment);
    const currentStats = await lstat(current).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    });
    if (!currentStats) {
      return;
    }
    if (currentStats.isSymbolicLink()) {
      throw snapshotPathChangedError(current);
    }

    const currentRealPath = await realpath(current).catch(() => {
      throw snapshotPathChangedError(current);
    });
    if (!isHostPathWithinRoot(rootRealPath, currentRealPath)) {
      throw snapshotPathChangedError(current);
    }
  }
}

function snapshotPathChangedError(path: string): UserError {
  return new UserError(`Sandbox snapshot path changed while copying: ${path}`);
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

function sameFilesystemEntry(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}
