import { constants, type BigIntStats, type Dirent } from 'node:fs';
import {
  lstat,
  open,
  realpath,
  opendir,
  mkdir,
  writeFile,
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { UserError } from '../errors';
import {
  type Files,
  MAX_BYTES,
  MAX_FILES,
  MAX_PLUGIN_MANIFEST_BYTES,
  pathParts,
} from './files';

type Directory = {
  path: string;
  stat: BigIntStats;
  parent?: Directory;
  budget: { entries: number; bytes: number };
};

class DirectoryLimitError extends UserError {}

function countEntry(dir: Directory) {
  if (++dir.budget.entries > MAX_FILES)
    throw new DirectoryLimitError(
      `Directory import exceeds ${MAX_FILES} entries.`,
    );
}

// Optional plugin entries may be unreadable, but cannot waive the import limit.
function skipOptional(error: unknown) {
  if (error instanceof DirectoryLimitError) throw error;
  return undefined;
}

function assertSame(expected: BigIntStats, actual: BigIntStats) {
  if (
    expected.dev !== actual.dev ||
    expected.ino !== actual.ino ||
    expected.ctimeNs !== actual.ctimeNs
  )
    throw new UserError('Package changed during import.');
}

async function folder(path: string, parent?: Directory): Promise<Directory> {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || (await realpath(path)) !== path)
    throw new UserError('Invalid skill directory.');
  return {
    path,
    stat,
    parent,
    budget: parent?.budget ?? { entries: 0, bytes: 0 },
  };
}

// Check from leaf to root so a replaced parent cannot validate its own descendants.
async function checkParents(dir?: Directory) {
  for (let current = dir; current; current = current.parent) {
    const stat = await lstat(current.path, { bigint: true });
    if (!stat.isDirectory()) throw new UserError('Invalid skill directory.');
    assertSame(current.stat, stat);
  }
}

async function entries(dir: Directory, include?: (entry: Dirent) => boolean) {
  const children: Dirent[] = [];
  for await (const child of await opendir(dir.path)) {
    if (include && !include(child)) continue;
    countEntry(dir);
    children.push(child);
  }
  await checkParents(dir);
  return children;
}

export async function readFile(
  path: string,
  limit = MAX_BYTES,
  parent?: Directory,
) {
  const expected = await lstat(path, { bigint: true });
  if (!expected.isFile() || (parent && (await realpath(path)) !== path))
    throw new UserError('Expected a regular file.');
  const file = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await file.stat({ bigint: true });
    assertSame(expected, stat);
    if (!stat.isFile() || stat.size > limit)
      throw new UserError('Invalid or oversized package file.');
    await checkParents(parent);
    const size = Number(stat.size);
    if (parent) {
      parent.budget.bytes += size;
      if (parent.budget.bytes > MAX_BYTES)
        throw new DirectoryLimitError('Directory import exceeds 16 MiB.');
    }
    const data = new Uint8Array(size);
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await file.read(data, offset, data.length - offset);
      if (!bytesRead) throw new UserError('Package changed during import.');
      offset += bytesRead;
    }
    const final = await file.stat({ bigint: true });
    assertSame(stat, final);
    if (final.size !== stat.size)
      throw new UserError('Package changed during import.');
    return data;
  } finally {
    await file.close();
  }
}

export { realpath };

// An empty child counts as a directory, without an extra entry for a missing document.
async function skillDirectory(base: Directory, name: string) {
  const child = await folder(join(base.path, name), base);
  if (await lstat(join(child.path, 'SKILL.md')).catch(() => undefined))
    return child;
}

export async function* directories(root: string, resources: boolean) {
  const base = await folder(await realpath(root));
  const names = (
    await entries(
      base,
      (entry) => entry.isDirectory() && !entry.name.startsWith('.'),
    )
  )
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    const child = await skillDirectory(base, name);
    if (child) yield await snapshotDirectory(child, resources);
  }
}

export async function directory(root: string, resources: boolean) {
  return snapshotDirectory(await folder(await realpath(root)), resources);
}

async function snapshotDirectory(root: Directory, resources: boolean) {
  const files: Files = new Map();
  const origin = root.path;
  async function visit(parent: Directory, entry: Dirent, path: string) {
    const absolute = join(origin, ...pathParts(path));
    if (entry.isSymbolicLink())
      throw new UserError('Invalid skill resource tree.');
    if (entry.isDirectory()) {
      const dir = await folder(absolute, parent);
      for (const child of await entries(dir))
        await visit(dir, child, path + '/' + child.name);
    } else {
      if (!path.includes('/'))
        throw new UserError('Expected a resource directory.');
      files.set(path, await readFile(absolute, MAX_BYTES, parent));
    }
  }
  countEntry(root);
  files.set(
    'SKILL.md',
    await readFile(join(origin, 'SKILL.md'), MAX_BYTES, root),
  );
  if (resources) {
    const folders = await entries(root, (entry) =>
      ['assets', 'references', 'scripts'].includes(entry.name),
    );
    for (const entry of folders) await visit(root, entry, entry.name);
  }
  return { files, origin };
}

export async function pluginDirectory(root: string, resources: boolean) {
  const dir = await folder(await realpath(root));
  const origin = dir.path;
  countEntry(dir);
  const files: Files = new Map([
    [
      'plugin.json',
      await readFile(
        join(origin, 'plugin.json'),
        MAX_PLUGIN_MANIFEST_BYTES,
        dir,
      ),
    ],
  ]);
  const names = (
    await entries(dir, (entry) =>
      ['hooks.json', 'mcp.json', 'skills'].includes(entry.name),
    )
  ).map((entry) => entry.name);
  if (names.includes('hooks.json')) files.set('hooks.json', new Uint8Array());
  if (names.includes('mcp.json'))
    files.set(
      'mcp.json',
      (await readFile(
        join(origin, 'mcp.json'),
        MAX_PLUGIN_MANIFEST_BYTES,
        dir,
      ).catch(skipOptional)) ?? new Uint8Array(),
    );
  if (names.includes('skills')) {
    const base = await folder(join(origin, 'skills'), dir).catch(
      () => undefined,
    );
    const children = base && (await entries(base).catch(skipOptional));
    if (!base || !children) files.set('skills', new Uint8Array());
    else
      for (const entry of children) {
        const prefix = 'skills/' + entry.name + '/';
        files.set(prefix, new Uint8Array());
        if (!entry.isDirectory()) continue;
        try {
          const child = await skillDirectory(base, entry.name);
          if (!child) continue;
          const result = await snapshotDirectory(child, resources);
          for (const [path, data] of result.files)
            files.set(prefix + path, data);
        } catch (error) {
          skipOptional(error);
        }
      }
  }
  return { origin, files };
}

export async function runLocal(
  files: Files,
  path: string,
  args: string[],
  check: () => void,
  signal?: AbortSignal,
) {
  const root = await mkdtemp(join(tmpdir(), 'agent-skill-'));
  try {
    for (const [name, data] of files) {
      const target = join(root, ...pathParts(name));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data, { flag: 'wx' });
    }
    check();
    const python = path.endsWith('.py');
    return await runCommand(root, python, path, args, signal);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Windows has no killpg. Join a job before launching the script and reserve stdin for cancellation.
const windowsLauncher = `
import ctypes, os, subprocess, sys, threading
from ctypes.wintypes import HANDLE
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.CreateJobObjectW.restype = HANDLE
job = HANDLE(kernel.CreateJobObjectW(None, None))
if not job or not kernel.AssignProcessToJobObject(job, HANDLE(-1)):
    raise ctypes.WinError(ctypes.get_last_error())
def cancel():
    try:
        os.read(0, 1)
    finally:
        kernel.TerminateJobObject(job, 1)
threading.Thread(target=cancel, daemon=True).start()
command = sys.argv[1:]
if command[0] == 'python':
    command[0] = sys.executable
status = 1
try:
    status = subprocess.call(command, stdin=subprocess.DEVNULL)
finally:
    kernel.TerminateJobObject(job, status)
sys.exit(status)
`;

async function runCommand(
  root: string,
  python: boolean,
  path: string,
  args: string[],
  signal?: AbortSignal,
) {
  const windows = process.platform === 'win32';
  const command = python
    ? [windows ? 'python' : 'python3', '-E', '-s', '-B']
    : [process.execPath];
  if (windows) command.unshift('python', '-I', '-S', '-c', windowsLauncher);
  signal?.throwIfAborted();
  const child = spawn(command[0], [...command.slice(1), path, ...args], {
    cwd: root,
    env: windows ? { SystemRoot: process.env.SystemRoot } : {},
    detached: !windows,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    child.stdout.destroy();
    if (windows) child.stdin.end();
    else if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
  };
  if (!windows) {
    child.stdin.end();
    // A helper can keep the pipe open after the script itself exits.
    child.once('exit', () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* The process group can already be empty. */
        }
      }
    });
  }
  const timer = setTimeout(stop, 30000);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
      child.stdout.once('error', stop);
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 65536) stop();
        else chunks.push(chunk);
      });
    });
    if (stopped || code !== 0) throw new UserError('Skill script failed.');
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
