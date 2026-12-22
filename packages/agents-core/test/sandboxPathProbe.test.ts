import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SandboxWorkspaceArchiveReadError,
  SandboxWorkspaceReadNotFoundError,
} from '../src/sandbox';
import {
  isSandboxPathNotFoundError,
  probeSandboxDirectoryExists,
  probeSandboxPathExists,
} from '../src/sandbox/shared/pathProbe';
import { shellQuote } from '../src/sandbox/shared/shell';

// Only this fixture interprets shell scripts. Keep it separate from the
// SDK launcher that passes paths as individual arguments to Git and Docker.
function runProbeScript(script: string) {
  return spawnSync('/bin/sh', ['-c', script], {
    encoding: 'utf8',
    timeout: 5000,
  });
}

describe('sandbox path probes', () => {
  it('recognizes typed and filesystem not-found errors only', () => {
    expect(isSandboxPathNotFoundError({ code: 'ENOENT' })).toBe(true);
    expect(
      isSandboxPathNotFoundError({ code: 'workspace_read_not_found' }),
    ).toBe(true);
    expect(
      isSandboxPathNotFoundError(
        new SandboxWorkspaceReadNotFoundError('missing'),
      ),
    ).toBe(true);
    expect(isSandboxPathNotFoundError({ code: 'EACCES' })).toBe(false);
    expect(isSandboxPathNotFoundError(new Error('missing'))).toBe(false);
    const hostile = Proxy.revocable({}, {});
    hostile.revoke();
    expect(isSandboxPathNotFoundError(hostile.proxy)).toBe(false);
  });

  it('returns existing paths without running the diagnostic probe', async () => {
    const runCommand = vi.fn(async () => ({ status: 0 }));

    await expect(
      probeSandboxPathExists({ path: '/workspace/exists', runCommand }),
    ).resolves.toBe(true);
    expect(runCommand).toHaveBeenCalledOnce();
    expect(runCommand).toHaveBeenCalledWith("test -e '/workspace/exists'");
  });

  it('distinguishes directories from other existing paths', async () => {
    const runCommand = vi
      .fn()
      .mockResolvedValueOnce({ status: 0 })
      .mockResolvedValueOnce({ status: 1 });

    await expect(
      probeSandboxDirectoryExists({ path: '/workspace/file', runCommand }),
    ).resolves.toBe(false);
    expect(runCommand.mock.calls.map(([command]) => command)).toEqual([
      "test -e '/workspace/file'",
      "test -d '/workspace/file' && test -x '/workspace/file'",
    ]);
  });

  it('rejects a directory that the execution identity cannot enter', async () => {
    const runCommand = vi
      .fn()
      .mockResolvedValueOnce({ status: 0 })
      .mockResolvedValueOnce({ status: 1 });

    await expect(
      probeSandboxDirectoryExists({ path: '/workspace/blocked', runCommand }),
    ).resolves.toBe(false);
    expect(runCommand).toHaveBeenLastCalledWith(
      "test -d '/workspace/blocked' && test -x '/workspace/blocked'",
    );
  });

  it('preserves failures from the directory-specific probe', async () => {
    const failure = new Error('provider unavailable');
    const runCommand = vi
      .fn()
      .mockResolvedValueOnce({ status: 0 })
      .mockRejectedValueOnce(failure);

    await expect(
      probeSandboxDirectoryExists({ path: '/workspace/tasks', runCommand }),
    ).rejects.toBe(failure);
  });

  it('rejects diagnostics from a negative directory-specific probe', async () => {
    const runCommand = vi
      .fn()
      .mockResolvedValueOnce({ status: 0 })
      .mockResolvedValueOnce({ status: 1, stderr: 'authentication expired' });

    await expect(
      probeSandboxDirectoryExists({ path: '/workspace/tasks', runCommand }),
    ).rejects.toBeInstanceOf(SandboxWorkspaceArchiveReadError);
  });

  it('diagnoses ambiguous missing-path probe results', async () => {
    const runCommand = vi.fn(async (_command: string) => ({ status: 1 }));

    await expect(
      probeSandboxPathExists({ path: '/workspace/missing', runCommand }),
    ).resolves.toBe(false);
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(runCommand.mock.calls[1]?.[0]).toContain(
      'OPENAI_AGENTS_READ_PATH_PROBE_V1',
    );
  });

  it('accepts an explicit missing-path diagnostic without a second probe', async () => {
    const runCommand = vi.fn(async () => ({
      status: 1,
      stderr: 'test: /workspace/missing: No such file or directory',
    }));

    await expect(
      probeSandboxPathExists({ path: '/workspace/missing', runCommand }),
    ).resolves.toBe(false);
    expect(runCommand).toHaveBeenCalledOnce();
  });

  it.each([
    'sandbox not found',
    'executable file not found',
    'test: /workspace/other: No such file or directory',
    `command "test -e '/workspace/missing'" failed: sandbox not found`,
    `command "test -e '/workspace/missing'" failed: executable file not found`,
  ])('rejects unrelated not-found diagnostics: %s', async (diagnostic) => {
    const runCommand = vi.fn(async (_command: string) => ({
      status: 1,
      stderr: diagnostic,
    }));

    await expect(
      probeSandboxPathExists({ path: '/workspace/missing', runCommand }),
    ).rejects.toBeInstanceOf(SandboxWorkspaceArchiveReadError);
    expect(runCommand).toHaveBeenCalledTimes(2);
  });

  it.each([
    'test: /workspace/missing: No such file or directory',
    `base64: '/workspace/missing': No such file or directory`,
    '/workspace/missing not found',
    'missing path: /workspace/missing',
  ])('accepts path-associated missing diagnostics: %s', async (diagnostic) => {
    const runCommand = vi.fn(async (_command: string) => ({
      status: 1,
      stderr: diagnostic,
    }));

    await expect(
      probeSandboxPathExists({ path: '/workspace/missing', runCommand }),
    ).resolves.toBe(false);
    expect(runCommand).toHaveBeenCalledOnce();
  });

  it('confirms generic missing diagnostics with a path-specific probe', async () => {
    const runCommand = vi
      .fn()
      .mockResolvedValueOnce({ status: 1, stderr: 'missing path' })
      .mockResolvedValueOnce({
        status: 1,
        stderr: 'find: /workspace/missing: No such file or directory',
      });

    await expect(
      probeSandboxPathExists({ path: '/workspace/missing', runCommand }),
    ).resolves.toBe(false);
    expect(runCommand).toHaveBeenCalledTimes(2);
  });

  it.each([
    { status: 1, stderr: 'Permission denied' },
    { status: 2, stderr: 'Input/output error' },
    { status: 1, timedOut: true },
    { status: null, signal: 'SIGTERM' },
  ])('rejects inaccessible and failed path probes: %j', async (result) => {
    await expect(
      probeSandboxPathExists({
        path: '/workspace/blocked',
        runCommand: async () => result,
      }),
    ).rejects.toBeInstanceOf(SandboxWorkspaceArchiveReadError);
  });

  it('rejects broken or inaccessible paths discovered by the second probe', async () => {
    const runCommand = vi
      .fn()
      .mockResolvedValueOnce({ status: 1 })
      .mockResolvedValueOnce({ status: 2 });

    await expect(
      probeSandboxPathExists({ path: '/workspace/broken', runCommand }),
    ).rejects.toMatchObject({
      code: 'workspace_archive_read_error',
      details: { path: '/workspace/broken', status: 2 },
    });
  });

  it('preserves provider and transport failures', async () => {
    const failure = new Error('provider unavailable');

    await expect(
      probeSandboxPathExists({
        path: '/workspace/blocked',
        runCommand: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
  });

  it('does not retain partial stdout in path probe errors', async () => {
    const sensitiveOutput = 'sensitive partial contents';

    let thrown: unknown;
    try {
      await probeSandboxPathExists({
        path: '/workspace/blocked',
        runCommand: async () => ({ status: 1, stdout: sensitiveOutput }),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      code: 'workspace_archive_read_error',
      details: { stdoutBytes: sensitiveOutput.length },
    });
    expect((thrown as Error).message).not.toContain(sensitiveOutput);
  });

  it.each([
    {
      name: 'regular file',
      createCommand: (path: string, _target: string) =>
        `printf created > ${shellQuote(path)}`,
      exists: true,
    },
    {
      name: 'directory',
      createCommand: (path: string, _target: string) =>
        `mkdir -- ${shellQuote(path)}`,
      exists: true,
    },
    {
      name: 'valid symbolic link',
      createCommand: (path: string, target: string) =>
        `ln -s -- ${shellQuote(target)} ${shellQuote(path)}`,
      exists: true,
    },
    {
      name: 'dangling symbolic link',
      createCommand: (path: string, _target: string) =>
        `ln -s -- missing-target ${shellQuote(path)}`,
      exists: false,
    },
  ])(
    'retries a $name created during the fallback lookup',
    async ({ createCommand, exists }) => {
      const root = await mkdtemp(join(tmpdir(), 'agents-path-probe-race-'));
      const path = join(root, "owner's file");
      const target = join(root, 'target');
      const marker = join(root, 'lookup-started');
      await writeFile(target, 'target');
      const runCommand = async (command: string) => {
        const interceptedCommand = command.includes(
          'OPENAI_AGENTS_READ_PATH_PROBE_V1',
        )
          ? [
              'find() {',
              `  if [ ! -e ${shellQuote(marker)} ]; then`,
              `    printf created > ${shellQuote(marker)}`,
              `    ${createCommand(path, target)}`,
              '  fi',
              '  command find "$@"',
              '}',
              command,
            ].join('\n')
          : command;
        return runProbeScript(interceptedCommand);
      };

      try {
        await expect(
          probeSandboxPathExists({ path, runCommand }),
        ).resolves.toBe(exists);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('classifies real missing paths, broken links, and inaccessible ancestors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agents-path-probe-'));
    const existing = join(root, 'exists.txt');
    const missing = join(root, 'missing.txt');
    const dangling = join(root, 'dangling');
    const invalid = join(root, 'invalid');
    const inaccessible = join(root, 'inaccessible');
    await writeFile(existing, 'hello');
    await symlink('missing-target', dangling);
    await symlink('exists.txt/nested', invalid);
    await mkdir(inaccessible, { mode: 0o700 });
    await chmod(inaccessible, 0);
    const runCommand = async (command: string) => runProbeScript(command);

    try {
      await expect(
        probeSandboxPathExists({ path: existing, runCommand }),
      ).resolves.toBe(true);
      await expect(
        probeSandboxPathExists({ path: missing, runCommand }),
      ).resolves.toBe(false);
      await expect(
        probeSandboxPathExists({ path: dangling, runCommand }),
      ).resolves.toBe(false);
      await expect(
        probeSandboxPathExists({ path: invalid, runCommand }),
      ).rejects.toBeInstanceOf(SandboxWorkspaceArchiveReadError);
      const canTraverseInaccessible = await readdir(inaccessible).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'EACCES' || error.code === 'EPERM') {
            return false;
          }
          throw error;
        },
      );
      const inaccessiblePathProbe = probeSandboxPathExists({
        path: join(inaccessible, 'nested.txt'),
        runCommand,
      });
      if (canTraverseInaccessible) {
        await expect(inaccessiblePathProbe).resolves.toBe(false);
      } else {
        await expect(inaccessiblePathProbe).rejects.toBeInstanceOf(
          SandboxWorkspaceArchiveReadError,
        );
      }
    } finally {
      await chmod(inaccessible, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  });
});
