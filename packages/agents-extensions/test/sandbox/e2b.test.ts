import { Runner, RunState, tool } from '@openai/agents-core';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
} from '@openai/agents-core/testing';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import {
  addSandboxEventSink,
  EnvValueReference,
  Manifest,
  registerEnvValueReference,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
  SandboxAgent,
} from '@openai/agents-core/sandbox';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ONE_BY_ONE_PNG } from './imageFixture';
import {
  E2BCloudBucketMountStrategy,
  E2BSandboxClient,
  type E2BSandboxClientOptions,
} from '../../src/sandbox/e2b';
import {
  decodeNativeSnapshotRef,
  encodeNativeSnapshotRef,
  markRemoteSandboxSessionStateUnsafe,
} from '../../src/sandbox/shared';
import {
  resolvedRemoteEffectivePathFromCommand,
  resolvedRemotePathFromValidationCommand,
} from './remotePathValidation';
import { makeTarArchive } from './tarFixture';

const processMocks = vi.hoisted(() => ({
  runSandboxProcess: vi.fn(),
}));
const createMock = vi.fn();
const connectMock = vi.fn();
const runMock = vi.fn();
const writeMock = vi.fn();
const readMock = vi.fn();
const removeMock = vi.fn();
const makeDirMock = vi.fn();
const getHostMock = vi.fn();
const createSnapshotMock = vi.fn();
const killMock = vi.fn();
const pauseMock = vi.fn();
const files = new Map<string, string | Uint8Array>();

vi.mock('e2b', () => ({
  Sandbox: {
    create: createMock,
    connect: connectMock,
  },
}));

vi.mock('../../src/sandbox/shared/process', () => ({
  runSandboxProcess: processMocks.runSandboxProcess,
  formatSandboxProcessError: (result: {
    stderr?: string;
    stdout?: string;
    error?: Error;
  }) => result.stderr || result.stdout || result.error?.message || 'failed',
}));

const processSuccess = (stdout = '') => ({
  status: 0,
  signal: null,
  stdout,
  stderr: '',
  timedOut: false,
});

const processFailure = (stderr: string) => ({
  status: 1,
  signal: null,
  stdout: '',
  stderr,
  timedOut: false,
});

function gate() {
  let open!: () => void;
  const pending = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { pending, open };
}

// The provider double lets us suspend PTY acquisition, input and exit independently.
function controlledPty(sandboxId = 'sbx_test') {
  const exit = gate();
  const kill = vi.fn(async () => true);
  const handle = {
    pid: 42,
    kill,
    disconnect: vi.fn(async () => {}),
    wait: async () => {
      await exit.pending;
      return { exitCode: 0 };
    },
  };
  let onData: ((data: Uint8Array) => void) | undefined;
  const create = vi.fn(
    async (options: { onData?: (data: Uint8Array) => void }) => {
      onData = options.onData;
      return handle;
    },
  );
  const emit = (text: string) => onData?.(new TextEncoder().encode(text));
  const sendInput = vi.fn(async () => {});
  createMock.mockResolvedValueOnce({
    sandboxId,
    commands: { run: runMock },
    files: {
      write: writeMock,
      read: readMock,
      remove: removeMock,
      makeDir: makeDirMock,
    },
    pty: { create, sendInput },
    createSnapshot: createSnapshotMock,
    kill: killMock,
    pause: pauseMock,
  });
  return { create, sendInput, handle, kill, exit, emit };
}

describe('E2BSandboxClient', () => {
  beforeEach(() => {
    files.clear();
    createMock.mockReset();
    connectMock.mockReset();
    runMock.mockReset();
    writeMock.mockReset();
    readMock.mockReset();
    removeMock.mockReset();
    makeDirMock.mockReset();
    getHostMock.mockReset();
    createSnapshotMock.mockReset();
    killMock.mockReset();
    pauseMock.mockReset();
    processMocks.runSandboxProcess.mockReset();

    writeMock.mockImplementation(
      async (path: string, data: string | Uint8Array) => {
        files.set(path, data);
      },
    );
    readMock.mockImplementation(
      async (path: string, opts?: { format?: 'text' | 'bytes' }) => {
        const value = files.get(path) ?? '';
        if (opts?.format === 'bytes') {
          return typeof value === 'string'
            ? new TextEncoder().encode(value)
            : value;
        }
        return typeof value === 'string'
          ? value
          : new TextDecoder().decode(value);
      },
    );
    removeMock.mockImplementation(async (path: string) => {
      files.delete(path);
    });
    createMock.mockResolvedValue({
      sandboxId: 'sbx_test',
      commands: {
        run: runMock,
      },
      files: {
        write: writeMock,
        read: readMock,
        remove: removeMock,
        makeDir: makeDirMock,
      },
      getHost: getHostMock,
      createSnapshot: createSnapshotMock,
      kill: killMock,
      pause: pauseMock,
    });
    connectMock.mockResolvedValue({
      sandboxId: 'sbx_test',
      commands: {
        run: runMock,
      },
      files: {
        write: writeMock,
        read: readMock,
        remove: removeMock,
        makeDir: makeDirMock,
      },
      getHost: getHostMock,
      createSnapshot: createSnapshotMock,
      kill: killMock,
      pause: pauseMock,
    });
    runMock.mockImplementation(async (command: string) => {
      const resolvedPath =
        resolvedRemotePathFromValidationCommand(command) ??
        resolvedRemoteEffectivePathFromCommand(command);
      if (resolvedPath) {
        return {
          stdout: `${resolvedPath}\n`,
          stderr: '',
          exitCode: 0,
        };
      }
      if (command === 'ls') {
        return {
          stdout: 'README.md\n',
          stderr: '',
          exitCode: 0,
        };
      }
      if (command.startsWith('test -e ')) {
        const path = command.match(/^test -e '(.+)'$/)?.[1] ?? '';
        return {
          stdout: '',
          stderr: '',
          exitCode: files.has(path) ? 0 : 1,
        };
      }
      if (command.startsWith('base64 -- ')) {
        const path = command.match(/^base64 -- '(.+)'$/)?.[1] ?? '';
        const value = files.get(path) ?? new Uint8Array();
        const bytes =
          typeof value === 'string' ? new TextEncoder().encode(value) : value;
        return {
          stdout: `${Buffer.from(bytes).toString('base64')}\n`,
          stderr: '',
          exitCode: 0,
        };
      }
      return {
        stdout: '',
        stderr: '',
        exitCode: 0,
      };
    });
    pauseMock.mockResolvedValue(true);
    createSnapshotMock.mockResolvedValue({ snapshotId: 'snap_test' });
    killMock.mockResolvedValue(undefined);
  });

  test.each(['constructor', 'create options', 'undefined override'] as const)(
    'enforces archive limits from %s before hydration side effects',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 1 };
      const client = new E2BSandboxClient({
        archiveLimits: source !== 'create options' ? archiveLimits : undefined,
      });
      const session = await client.create({
        options:
          source === 'create options'
            ? { archiveLimits }
            : source === 'undefined override'
              ? { archiveLimits: undefined }
              : undefined,
      });
      const archive = makeTarArchive([{ name: 'README.md', content: 'large' }]);
      writeMock.mockClear();
      runMock.mockClear();
      await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
        'archive extracted size exceeds limit',
      );
      expect(writeMock).not.toHaveBeenCalled();
      expect(runMock).not.toHaveBeenCalled();
    },
  );

  test.each(['constructor', 'create options', 'top-level'] as const)(
    'rejects invalid archive limits from %s before provisioning',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 0 };
      const client = new E2BSandboxClient({
        archiveLimits: source === 'constructor' ? archiveLimits : undefined,
      });
      await expect(
        client.create({
          options: source === 'create options' ? { archiveLimits } : undefined,
          archiveLimits: source === 'top-level' ? archiveLimits : undefined,
        }),
      ).rejects.toThrow('archiveLimits.maxExtractedBytes must be at least 1.');
      expect(createMock).not.toHaveBeenCalled();
    },
  );

  test.each([null, { maxExtractedBytes: 5 }])(
    'validates only the effective archive policy %j',
    async (archiveLimits) => {
      const client = new E2BSandboxClient({
        archiveLimits: { maxExtractedBytes: 0 },
      });
      const session = await client.create({
        options: { archiveLimits: { maxExtractedBytes: 0 } },
        archiveLimits,
      });
      await expect(
        session.hydrateWorkspace(
          makeTarArchive([{ name: 'ok.txt', content: 'small' }]),
        ),
      ).resolves.toBeUndefined();
    },
  );

  test.each(['create options', 'top-level', 'manifest overload'] as const)(
    'preserves explicit null archive limits from %s',
    async (source) => {
      const client = new E2BSandboxClient({
        archiveLimits: { maxExtractedBytes: 1 },
      });
      const session =
        source === 'manifest overload'
          ? await client.create(new Manifest(), { archiveLimits: null })
          : await client.create(
              source === 'top-level'
                ? { archiveLimits: null }
                : { options: { archiveLimits: null } },
            );
      await expect(
        session.hydrateWorkspace(
          makeTarArchive([{ name: 'README.md', content: 'large' }]),
        ),
      ).resolves.toBeUndefined();
    },
  );

  test('top-level archive limits override provider options', async () => {
    const client = new E2BSandboxClient({ archiveLimits: null });
    const session = await client.create({
      options: { archiveLimits: null },
      archiveLimits: { maxExtractedBytes: 5 },
    });
    await expect(
      session.hydrateWorkspace(
        makeTarArchive([{ name: 'ok.txt', content: 'small' }]),
      ),
    ).resolves.toBeUndefined();
    await expect(
      session.hydrateWorkspace(
        makeTarArchive([{ name: 'large.txt', content: 'too large' }]),
      ),
    ).rejects.toThrow('archive extracted size exceeds limit');
  });

  test('rejects unsupported core create options instead of ignoring them', async () => {
    const client = new E2BSandboxClient();

    await expect(
      client.create({
        manifest: new Manifest(),
        snapshot: { type: 'remote' },
      }),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
    expect(createMock).not.toHaveBeenCalled();
  });

  test('creates a sandbox, materializes the manifest, and executes commands', async () => {
    const client = new E2BSandboxClient();
    const manifest = new Manifest({
      entries: {
        'README.md': {
          type: 'file',
          content: '# Hello\n',
        },
      },
    });

    const session = await client.create(manifest);
    const output = await session.execCommand({ cmd: 'ls' });

    expect(createMock).toHaveBeenCalledOnce();
    expect(makeDirMock).toHaveBeenCalledWith('/workspace');
    expect(runMock).toHaveBeenCalledWith("mkdir -p -- '/workspace'", {
      cwd: '/',
      envs: {},
    });
    expect(writeMock).toHaveBeenCalledWith('/workspace/README.md', '# Hello\n');
    expect(runMock).toHaveBeenCalledWith('ls', {
      cwd: '/workspace',
      envs: {},
      timeoutMs: undefined,
      user: undefined,
    });
    expect(output).toContain('Process exited with code 0');
    expect(output).toContain('README.md');
  });

  test('omits E2B lifecycle defaults when lifecycle options are omitted', async () => {
    const client = new E2BSandboxClient();

    const session = await client.create(new Manifest());

    expect(createMock.mock.calls[0]).toEqual([]);
    expect(session.state.onTimeout).toBeUndefined();
    expect(session.state.autoResume).toBeUndefined();
  });

  test('treats missing command exit codes as failures', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());
    runMock.mockResolvedValueOnce({
      stdout: 'lost exit\n',
      stderr: '',
      exitCode: null,
    });

    const output = await session.execCommand({ cmd: 'lost-exit' });

    expect(output).toContain('Process exited with code 1');
    expect(output).toContain('lost exit');
  });

  test('formats non-zero command errors returned by the E2B SDK', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());
    runMock.mockRejectedValueOnce(
      Object.assign(new Error('command failed'), {
        stdout: 'partial\n',
        stderr: 'boom\n',
        exitCode: 2,
      }),
    );

    const output = await session.execCommand({ cmd: 'bad-command' });

    expect(output).toContain('Process exited with code 2');
    expect(output).toContain('partial');
    expect(output).toContain('boom');
  });

  test('rejects repository options before provider creation or update effects', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());
    vi.clearAllMocks();
    const manifest = new Manifest({
      entries: { app: { type: 'git_repo', repo: 'owner/repo' } },
    });
    manifest.entries.app.repo = '--upload-pack=unused #://';
    await expect(client.create(manifest)).rejects.toThrow(
      'git_repo repository URL must not start with "-".',
    );
    await expect(session.applyManifest(manifest)).rejects.toThrow(
      'git_repo repository URL must not start with "-".',
    );
    expect(createMock).not.toHaveBeenCalled();
    expect(runMock).not.toHaveBeenCalled();
    expect(writeMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
  });

  test('clones a local Git source before uploading its selected file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agents-e2b-git-test-'));
    const exec = promisify(execFile);
    try {
      await exec('git', ['init', root]);
      await writeFile(join(root, 'selected.txt'), 'local Git contents');
      await exec('git', ['-C', root, 'add', 'selected.txt']);
      await exec('git', [
        '-C',
        root,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-m',
        'fixture',
      ]);
      // Keep the provider mocked but exercise the actual host Git materializer.
      processMocks.runSandboxProcess.mockImplementation(
        async (command: string, args: string[]) => {
          const { stdout } = await exec(command, args);
          return processSuccess(stdout);
        },
      );
      await new E2BSandboxClient().create(
        new Manifest({
          entries: {
            'selected.txt': {
              type: 'git_repo',
              repo: `file://${root}`,
              subpath: 'selected.txt',
            },
          },
        }),
      );
      expect(
        Buffer.from(files.get('/workspace/selected.txt')!).toString(),
      ).toBe('local Git contents');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('materializes git_repo file subpaths as files', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === '--version') {
          return processSuccess('git version 2.0.0');
        }
        if (args[0] === 'clone') {
          expect(args.slice(-3, -1)).toEqual([
            '--',
            'https://example.test/repo.git',
          ]);
          const tempDir = args[args.length - 1];
          await mkdir(join(tempDir, 'nested'), { recursive: true });
          await writeFile(join(tempDir, 'nested', 'selected.txt'), 'selected');
          return processSuccess();
        }
        return processFailure('unexpected command');
      },
    );
    const client = new E2BSandboxClient();

    await client.create(
      new Manifest({
        entries: {
          'selected.txt': {
            type: 'git_repo',
            repo: 'https://example.test/repo.git',
            subpath: 'nested/selected.txt',
          },
        },
      }),
    );

    expect(Buffer.from(files.get('/workspace/selected.txt')!)).toEqual(
      Buffer.from('selected'),
    );
  });

  test('passes template, timeout, and pauseOnExit options through', async () => {
    const client = new E2BSandboxClient({
      template: 'base',
      timeout: 30,
      pauseOnExit: true,
    } satisfies E2BSandboxClientOptions);
    const manifest = new Manifest();

    const session = await client.create(manifest);
    await session.close();

    expect(createMock).toHaveBeenCalledWith('base', {
      timeoutMs: 30000,
    });
    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).not.toHaveBeenCalled();
  });

  test('delete terminates even when pauseOnExit is enabled', async () => {
    const client = new E2BSandboxClient({
      pauseOnExit: true,
    } satisfies E2BSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.delete();

    expect(pauseMock).not.toHaveBeenCalled();
    expect(killMock).toHaveBeenCalledOnce();
  });

  test('shares a failed kill across concurrent callers and allows a later retry', async () => {
    const session = await new E2BSandboxClient().create(new Manifest());
    let rejectKill!: (error: Error) => void;
    killMock.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectKill = reject;
        }),
    );
    const failure = new Error('kill failed');
    const attempts = Promise.allSettled([session.delete(), session.close()]);
    await vi.waitFor(() => expect(killMock).toHaveBeenCalledOnce());
    rejectKill(failure);
    expect(await attempts).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ]);

    await session.delete();
    await session.close();
    expect(killMock).toHaveBeenCalledTimes(2);
  });

  test('explicit deletion waits for a shared pause and then terminates once', async () => {
    const client = new E2BSandboxClient({ pauseOnExit: true });
    const session = await client.create(new Manifest());
    let finishPause!: (paused: boolean) => void;
    pauseMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishPause = resolve;
        }),
    );
    const closing = Promise.all([
      session.close(),
      session.delete({ reason: 'cleanup', preserveOwnedSessions: true }),
      session.delete(),
      session.delete(),
    ]);
    await vi.waitFor(() => expect(pauseMock).toHaveBeenCalledOnce());
    expect(killMock).not.toHaveBeenCalled();
    finishPause(true);
    await closing;
    expect(killMock).toHaveBeenCalledOnce();
  });

  test('a delete delayed across pause shares the next failed kill', async () => {
    const session = await new E2BSandboxClient({ pauseOnExit: true }).create(
      new Manifest(),
    );
    const failure = new Error('kill unavailable');
    killMock.mockRejectedValueOnce(failure);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const remove = addSandboxEventSink((event) => {
      if (event.name === 'sandbox.shutdown' && event.phase === 'start') {
        remove();
        return gate;
      }
    });
    try {
      const closing = session.close();
      const delayed = session.delete();
      await closing;
      expect(pauseMock).toHaveBeenCalledOnce();
      await expect(session.delete()).rejects.toBe(failure);
      release();
      await expect(delayed).rejects.toBe(failure);
      expect(killMock).toHaveBeenCalledOnce();
      await session.delete();
      expect(killMock).toHaveBeenCalledTimes(2);
    } finally {
      release();
      remove();
    }
  });

  test('cleanup lifecycle pauses persistable sessions instead of killing them', async () => {
    const client = new E2BSandboxClient({
      pauseOnExit: true,
    } satisfies E2BSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.shutdown({
      reason: 'cleanup',
      preserveOwnedSessions: true,
    });
    await session.delete({
      reason: 'cleanup',
      preserveOwnedSessions: true,
    });

    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).not.toHaveBeenCalled();
  });

  test('cleanup lifecycle kills pauseOnExit sessions unless preservation is requested', async () => {
    const client = new E2BSandboxClient({
      pauseOnExit: true,
    } satisfies E2BSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.shutdown({ reason: 'cleanup' });
    await session.delete({ reason: 'cleanup' });

    expect(pauseMock).not.toHaveBeenCalled();
    expect(killMock).toHaveBeenCalledOnce();
  });

  test('kills the sandbox when close cannot pause a persistable session', async () => {
    pauseMock.mockRejectedValueOnce(new Error('pause failed'));
    const client = new E2BSandboxClient({
      pauseOnExit: true,
    } satisfies E2BSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.close();

    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).toHaveBeenCalledOnce();
    expect(session.state.pauseOnExit).toBe(false);
    expect(session.state.pauseOnExitSupported).toBe(false);
    expect(client.canPersistOwnedSessionState(session.state)).toBe(false);
  });

  test('allows explicit deletion after both pause and fallback kill fail', async () => {
    const session = await new E2BSandboxClient({ pauseOnExit: true }).create(
      new Manifest(),
    );
    pauseMock.mockRejectedValueOnce(new Error('pause unavailable'));
    killMock.mockRejectedValueOnce(new Error('kill unavailable'));
    await expect(session.close()).rejects.toMatchObject({
      details: {
        pauseCause: 'pause unavailable',
        killCause: 'kill unavailable',
      },
    });
    await session.delete();
    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).toHaveBeenCalledTimes(2);
  });

  test('treats false pause results as already-paused close success', async () => {
    pauseMock.mockResolvedValueOnce(false);
    const client = new E2BSandboxClient({
      pauseOnExit: true,
    } satisfies E2BSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.close();

    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).not.toHaveBeenCalled();
    expect(client.canPersistOwnedSessionState(session.state)).toBe(true);
    await session.delete();
    expect(killMock).toHaveBeenCalledOnce();
  });

  test('kills the sandbox when cleanup delete cannot pause a persistable session', async () => {
    pauseMock.mockRejectedValueOnce(new Error('pause failed'));
    const client = new E2BSandboxClient({
      pauseOnExit: true,
    } satisfies E2BSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.delete({
      reason: 'cleanup',
      preserveOwnedSessions: true,
    });

    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).toHaveBeenCalledOnce();
    expect(session.state.pauseOnExit).toBe(false);
    expect(session.state.pauseOnExitSupported).toBe(false);
    expect(client.canPersistOwnedSessionState(session.state)).toBe(false);
  });

  test('treats false pause results as already-paused cleanup success', async () => {
    pauseMock.mockResolvedValueOnce(false);
    const client = new E2BSandboxClient({
      pauseOnExit: true,
    } satisfies E2BSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.delete({
      reason: 'cleanup',
      preserveOwnedSessions: true,
    });

    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).not.toHaveBeenCalled();
    expect(client.canPersistOwnedSessionState(session.state)).toBe(true);
  });

  test('does not persist owned state when pauseOnExit is unsupported', async () => {
    createMock.mockResolvedValueOnce({
      sandboxId: 'sbx_test',
      commands: {
        run: runMock,
      },
      files: {
        write: writeMock,
        read: readMock,
        remove: removeMock,
        makeDir: makeDirMock,
      },
      getHost: getHostMock,
      createSnapshot: createSnapshotMock,
      kill: killMock,
    });
    const client = new E2BSandboxClient({
      pauseOnExit: true,
    } satisfies E2BSandboxClientOptions);
    const session = await client.create(new Manifest());

    expect(session.state.pauseOnExitSupported).toBe(false);
    expect(client.canPersistOwnedSessionState(session.state)).toBe(false);

    await session.close();

    expect(pauseMock).not.toHaveBeenCalled();
    expect(killMock).toHaveBeenCalledOnce();
  });

  test('does not terminate twice across shutdown and delete lifecycle', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());

    await session.shutdown();
    await session.delete();

    expect(killMock).toHaveBeenCalledOnce();
  });

  test('passes SDK create options through without forwarding workspace persistence', async () => {
    const client = new E2BSandboxClient({
      workspacePersistence: 'tar',
      metadata: { owner: 'tests' },
      secure: true,
      allowInternetAccess: false,
      exposedPorts: [3000],
      onTimeout: 'pause',
      autoResume: true,
      mcp: { servers: [] },
      requestTimeoutMs: 1000,
      connectionTimeoutMs: 2000,
      commandTimeoutMs: 3000,
    } satisfies E2BSandboxClientOptions);

    const session = await client.create(new Manifest());
    await session.execCommand({ cmd: 'ls' });

    expect(createMock).toHaveBeenCalledWith({
      metadata: { owner: 'tests' },
      secure: true,
      allowInternetAccess: false,
      network: { allowPublicTraffic: true },
      lifecycle: {
        onTimeout: 'pause',
        autoResume: true,
      },
      mcp: { servers: [] },
      requestTimeoutMs: 1000,
      connectionTimeoutMs: 2000,
      commandTimeoutMs: 3000,
    });
    expect(runMock).toHaveBeenLastCalledWith('ls', {
      cwd: '/workspace',
      envs: {},
      timeoutMs: 3000,
      user: undefined,
    });
  });

  test('maps legacy timeoutAction to lifecycle and omits autoResume for kill', async () => {
    const client = new E2BSandboxClient({
      timeoutAction: 'kill',
      autoResume: true,
    } satisfies E2BSandboxClientOptions);

    await client.create(new Manifest());

    expect(createMock).toHaveBeenCalledWith({
      lifecycle: {
        onTimeout: 'kill',
      },
    });
  });

  test('does not force an onTimeout default for autoResume without pause', async () => {
    const client = new E2BSandboxClient({
      autoResume: true,
    } satisfies E2BSandboxClientOptions);

    const session = await client.create(new Manifest());

    expect(createMock.mock.calls[0]).toEqual([]);
    expect(session.state.onTimeout).toBeUndefined();
    expect(session.state.autoResume).toBe(true);
  });

  test('rejects invalid workspace persistence before creating a sandbox', async () => {
    const client = new E2BSandboxClient({
      workspacePersistence: 'native',
    } as unknown as E2BSandboxClientOptions);

    await expect(client.create(new Manifest())).rejects.toBeInstanceOf(
      SandboxUnsupportedFeatureError,
    );
    expect(createMock).not.toHaveBeenCalled();
  });

  test('rejects unsupported PTY execution with a typed error', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());

    await expect(
      session.execCommand({ cmd: 'sh', tty: true }),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
  });

  test('supports PTY execution and stdin when the E2B SDK exposes PTY APIs', async () => {
    let onData!: (data: Uint8Array) => void;
    let finishWait!: (result: { exitCode: number }) => void;
    const ptyCreateMock = vi.fn(async (options: Record<string, unknown>) => {
      onData = options.onData as (data: Uint8Array) => void;
      return {
        pid: 42,
        wait: async () =>
          await new Promise<{ exitCode: number }>((resolve) => {
            finishWait = resolve;
          }),
        kill: async () => true,
      };
    });
    const ptySendInputMock = vi.fn(async (_pid: number, data: Uint8Array) => {
      onData(new TextEncoder().encode(new TextDecoder().decode(data)));
    });
    createMock.mockResolvedValueOnce({
      sandboxId: 'sbx_test',
      commands: {
        run: runMock,
      },
      files: {
        write: writeMock,
        read: readMock,
        remove: removeMock,
        makeDir: makeDirMock,
      },
      pty: {
        create: ptyCreateMock,
        sendInput: ptySendInputMock,
      },
      getHost: getHostMock,
      createSnapshot: createSnapshotMock,
      kill: killMock,
      pause: pauseMock,
    });
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());

    const started = await session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const next = await session.writeStdin({
      sessionId,
      chars: 'echo next\n',
      yieldTimeMs: 250,
    });
    // Deliver the final character in separate callbacks before the SDK reader closes.
    onData(new Uint8Array([0xe5]));
    const pendingDone = session.writeStdin({ sessionId, yieldTimeMs: 250 });
    await Promise.resolve();
    onData(new Uint8Array([0xae, 0x8c]));
    finishWait({ exitCode: 0 });
    const done = await pendingDone;
    expect(done).toContain('完');
    expect(done).not.toContain('\uFFFD');
    const missing = await session.writeStdin({
      sessionId,
      yieldTimeMs: 250,
    });

    expect(missing).toContain('session not found');
    expect(next).toContain('echo next');
    expect(done).toContain('Process exited with code 0');
    expect(ptyCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/workspace',
        envs: {},
      }),
    );
    expect(ptySendInputMock).toHaveBeenCalledWith(
      42,
      new TextEncoder().encode("/bin/sh -c 'echo ready'\n"),
      expect.objectContaining({
        requestTimeoutMs: undefined,
      }),
    );
  });

  test('preserves the initial stdin failure through concurrent PTY cleanup', async () => {
    const pty = controlledPty();
    const killing = gate();
    const finish = gate();
    const failure = new Error('stdin unavailable');
    pty.sendInput.mockRejectedValueOnce(failure);
    pty.kill.mockImplementationOnce(async () => {
      killing.open();
      await finish.pending;
      throw new Error('kill failed');
    });
    pty.handle.disconnect.mockRejectedValueOnce(new Error('disconnect failed'));
    const session = await new E2BSandboxClient().create(new Manifest());
    let settled = false;
    const result = session
      .execCommand({ cmd: 'echo ready', tty: true })
      .catch((error) => {
        settled = true;
        return error;
      });
    await killing.pending;
    const closing = session.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(killMock).not.toHaveBeenCalled();
    finish.open();
    expect(await result).toBe(failure);
    await closing;
    expect(pty.sendInput).toHaveBeenCalledOnce();
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(pty.handle.disconnect).toHaveBeenCalledBefore(killMock);
  });

  test('close rolls back a pending PTY creation before pausing', async () => {
    const pty = controlledPty();
    const creation = gate();
    pty.create.mockImplementationOnce(async () => {
      await creation.pending;
      return pty.handle;
    });
    const session = await new E2BSandboxClient({ pauseOnExit: true }).create(
      new Manifest(),
    );
    const starting = session.execCommand({
      cmd: 'sh',
      tty: true,
      yieldTimeMs: 250,
    });
    expect(pty.create).toHaveBeenCalledOnce();
    const closing = session.close();
    creation.open();
    await expect(starting).rejects.toBeInstanceOf(SandboxProviderError);
    await closing;
    expect(pty.sendInput).not.toHaveBeenCalled();
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(pauseMock).toHaveBeenCalledOnce();
    expect(pty.kill).toHaveBeenCalledBefore(pauseMock);
    expect(killMock).not.toHaveBeenCalled();
  });

  test('delete waits for initial PTY input and rolls back the unpublished handle', async () => {
    const pty = controlledPty();
    const sending = gate();
    const input = gate();
    pty.sendInput.mockImplementationOnce(async () => {
      sending.open();
      await input.pending;
    });
    const session = await new E2BSandboxClient({ pauseOnExit: true }).create(
      new Manifest(),
    );
    const starting = session.execCommand({
      cmd: 'sh',
      tty: true,
      yieldTimeMs: 250,
    });
    await sending.pending;
    const deleting = session.delete();
    input.open();
    await expect(starting).rejects.toBeInstanceOf(SandboxProviderError);
    await deleting;
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(killMock).toHaveBeenCalledOnce();
    expect(pty.kill).toHaveBeenCalledBefore(killMock);
    expect(pauseMock).not.toHaveBeenCalled();
  });

  test('cleanup drains existing PTY input without waiting for output', async () => {
    const pty = controlledPty();
    const session = await new E2BSandboxClient({ pauseOnExit: true }).create(
      new Manifest(),
    );
    const started = await session.execCommand({
      cmd: 'sh',
      tty: true,
      yieldTimeMs: 250,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const input = gate();
    pty.sendInput.mockImplementationOnce(() => input.pending);
    const writing = session.writeStdin({
      sessionId,
      chars: 'echo next\n',
      yieldTimeMs: 30_000,
    });
    expect(pty.sendInput).toHaveBeenCalledTimes(2);
    const options = { reason: 'cleanup', preserveOwnedSessions: true };
    const stopping = session.shutdown(options);
    await expect(
      session.writeStdin({ sessionId, chars: 'blocked' }),
    ).rejects.toBeInstanceOf(SandboxProviderError);
    await expect(
      session.execCommand({ cmd: 'blocked', tty: true }),
    ).rejects.toBeInstanceOf(SandboxProviderError);
    expect(pty.create).toHaveBeenCalledOnce();
    expect(pty.sendInput).toHaveBeenCalledTimes(2);
    expect(pty.kill).not.toHaveBeenCalled();
    input.open();
    await stopping;
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(pty.handle.disconnect).toHaveBeenCalledOnce();
    expect(pauseMock).not.toHaveBeenCalled();
    await session.delete(options);
    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).not.toHaveBeenCalled();
    pty.exit.open();
    expect(await writing).toContain('Process exited with code 0');
    expect(await session.writeStdin({ sessionId })).toContain(
      'session not found',
    );
  });

  test('delete waits for PTY termination detached by shutdown', async () => {
    const pty = controlledPty();
    const killing = gate();
    const finish = gate();
    pty.kill.mockImplementationOnce(async () => {
      killing.open();
      await finish.pending;
      return true;
    });
    const session = await new E2BSandboxClient().create(new Manifest());
    const started = await session.execCommand({
      cmd: 'sh',
      tty: true,
      yieldTimeMs: 250,
    });
    expect(started).toContain('Process running');
    const stopping = session.shutdown();
    await killing.pending;
    const deleting = session.delete();
    // Let both lifecycle calls reach the suspended provider before completing the kill.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(killMock).not.toHaveBeenCalled();
    finish.open();
    await Promise.all([stopping, deleting]);
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(pty.handle.disconnect).toHaveBeenCalledBefore(killMock);
    expect(killMock).toHaveBeenCalledOnce();
    pty.exit.open();
  });

  test.each(['exec', 'poll'])(
    'keeps old %s output without reporting a running PTY after native restore',
    async (operation) => {
      vi.useFakeTimers();
      try {
        const old = controlledPty();
        const session = await new E2BSandboxClient({
          workspacePersistence: 'snapshot',
        }).create(new Manifest());
        const snapshot = await session.persistWorkspace();
        const started = session.execCommand({
          cmd: 'sh',
          tty: true,
          yieldTimeMs: 250,
        });
        // Let startup register the PTY and enter output collection.
        await vi.advanceTimersByTimeAsync(operation === 'poll' ? 250 : 0);
        const current = controlledPty('sbx_restored');
        await session.hydrateWorkspace(snapshot);
        const pending =
          operation === 'poll'
            ? session.writeStdin({
                sessionId: Number(
                  (await started).match(
                    /Process running with session ID (\d+)/,
                  )?.[1],
                ),
                chars: '',
              })
            : started;
        old.emit('old output');
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await pending;
        expect(result).toContain('old output');
        expect(result).not.toContain('Process running');
        expect(result).not.toContain('Process exited');
        expect(old.sendInput).toHaveBeenCalledOnce();

        const fresh = session.execCommand({
          cmd: 'new',
          tty: true,
          yieldTimeMs: 250,
        });
        await vi.advanceTimersByTimeAsync(250);
        expect(await fresh).toContain('Process running with session ID');
        expect(current.sendInput).toHaveBeenCalledOnce();
        old.exit.open();
        current.exit.open();
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test('rejects late PTY creation on the previous sandbox after restore', async () => {
    const old = controlledPty();
    const creation = gate();
    old.create.mockImplementationOnce(async () => {
      await creation.pending;
      return old.handle;
    });
    const session = await new E2BSandboxClient({
      workspacePersistence: 'snapshot',
    }).create(new Manifest());
    const snapshot = await session.persistWorkspace();
    const starting = session.execCommand({
      cmd: 'old',
      tty: true,
      yieldTimeMs: 250,
    });
    const current = controlledPty('sbx_restored');
    await session.hydrateWorkspace(snapshot);
    creation.open();
    await expect(starting).rejects.toBeInstanceOf(SandboxProviderError);
    expect(old.sendInput).not.toHaveBeenCalled();
    expect(old.kill).toHaveBeenCalledOnce();
    expect(current.kill).not.toHaveBeenCalled();
    current.exit.open();
    expect(await session.execCommand({ cmd: 'new', tty: true })).toContain(
      'Process exited with code 0',
    );
    expect(current.sendInput).toHaveBeenCalledOnce();
  });

  test('rejects runAs for PTY execution', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());

    await expect(
      session.execCommand({ cmd: 'id', tty: true, runAs: 'root' }),
    ).rejects.toMatchObject({
      details: {
        provider: 'e2b',
        feature: 'tty.runAs',
      },
    });
  });

  test('serializes state and reconnects paused sandboxes by id', async () => {
    const client = new E2BSandboxClient({
      pauseOnExit: true,
      timeout: 30,
      requestTimeoutMs: 1000,
      connectionTimeoutMs: 2000,
      env: {
        CLIENT_ONLY: 'override',
      },
    });
    const session = await client.create(
      new Manifest({
        environment: {
          MANIFEST_FLAG: 'enabled',
        },
      }),
    );

    const serialized = await client.serializeSessionState(session.state);
    await session.close();
    const restored = await client.deserializeSessionState(serialized);
    const resumed = await client.resume(restored);

    expect(client.canPersistOwnedSessionState(session.state)).toBe(true);
    expect(restored.pauseOnExitSupported).toBe(true);
    expect(connectMock).toHaveBeenCalledWith('sbx_test', {
      timeoutMs: 30000,
      requestTimeoutMs: 1000,
      connectionTimeoutMs: 2000,
    });
    expect(resumed.state.environment).toEqual({
      CLIENT_ONLY: 'override',
      MANIFEST_FLAG: 'enabled',
    });
    await resumed.close();
    expect(pauseMock).toHaveBeenCalledTimes(2);
  });

  test('recreates sandboxes when reconnect reports missing sandbox', async () => {
    const client = new E2BSandboxClient({
      pauseOnExit: true,
      template: 'base',
    });
    const session = await client.create(new Manifest());
    await session.delete();
    createMock.mockClear();
    connectMock.mockRejectedValueOnce(new Error('not found'));

    const recreated = await client.resume(session.state);

    expect(connectMock).toHaveBeenCalledWith('sbx_test', undefined);
    expect(createMock).toHaveBeenCalledWith('base', {});
    expect(recreated.state.sandboxId).toBe('sbx_test');
    await recreated.delete();
    expect(killMock).toHaveBeenCalledTimes(2);
  });

  test.each([false, true])(
    'rebinds current provider and manifest environment on explicit resume recreation (run options: %s)',
    async (withRunOptions) => {
      const previousClient = new E2BSandboxClient({
        template: 'base',
        pauseOnExit: true,
        env: { PROVIDER_ONLY: 'stale-provider' },
      });
      const previous = await previousClient.create(
        new Manifest({
          environment: { REMOVED: 'stale-manifest', SHARED: 'stale-manifest' },
        }),
      );
      previous.state.environment = {
        PROVIDER_ONLY: 'stale-provider',
        SHARED: 'injected-override',
        INJECTED: 'untrusted',
        REMOVED: 'stale-manifest',
      };
      const client = new E2BSandboxClient({
        env: { PROVIDER_ONLY: 'current-provider', SHARED: 'provider-default' },
      });
      const manifest = new Manifest({
        environment: {
          SHARED: 'manifest-override',
          MANIFEST_ONLY: 'current-manifest',
          ['__proto__']: 'current-own-data',
        },
      });
      // The wire double forces the real adapter's reconnect-to-create fallback.
      createMock.mockClear();
      connectMock.mockRejectedValueOnce(new Error('not found'));
      const agent = new SandboxAgent({
        name: 'E2BWorker',
        model: new ScriptedModel([[assistantMessage('done')]]),
        defaultManifest: manifest,
      });

      const result = await new Runner({ tracingDisabled: true }).run(
        agent,
        'Hello',
        {
          sandbox: {
            client,
            sessionState: previous.state,
            ...(withRunOptions
              ? {
                  options: {
                    env: {
                      PROVIDER_ONLY: 'current-run-option',
                      SHARED: 'run-default',
                    },
                  },
                }
              : {}),
          },
        },
      );

      expect(result.finalOutput).toBe('done');
      expect(connectMock).toHaveBeenCalledOnce();
      expect(createMock).toHaveBeenCalledExactlyOnceWith('base', {
        envs: {
          PROVIDER_ONLY: withRunOptions
            ? 'current-run-option'
            : 'current-provider',
          SHARED: 'manifest-override',
          MANIFEST_ONLY: 'current-manifest',
          ['__proto__']: 'current-own-data',
        },
      });
      const persisted =
        result.state.toJSON().sandbox?.sessionState.manifest.environment;
      expect(Object.prototype.hasOwnProperty.call(persisted, '__proto__')).toBe(
        true,
      );
      expect(persisted?.['__proto__']).toEqual({ value: 'current-own-data' });
      expect(previous.state.environment.INJECTED).toBe('untrusted');
    },
  );

  test.each(['TOKEN', '__proto__', 'toString'])(
    'rebinds per-run environment through serialized RunState before E2B recreation (%s)',
    async (referenceName) => {
      const context = new AsyncLocalStorage<string>();
      const resolve = vi.fn((key: string) => {
        expect(context.getStore()).toBe('provider');
        return `synthetic-current:${key}`;
      });
      class CurrentReference extends EnvValueReference {
        static readonly type = 'test.e2b_runstate_options_environment';
        constructor(readonly key: string) {
          super();
        }
        serialize(): Record<string, unknown> {
          return { key: this.key };
        }
        async resolve(): Promise<string> {
          return resolve(this.key);
        }
      }
      const unregister = registerEnvValueReference(
        CurrentReference,
        (payload) => new CurrentReference(String(payload.key)),
      );
      try {
        const approval = tool({
          name: 'approve_resume',
          description: 'Pause before resume.',
          parameters: z.object({}),
          needsApproval: true,
          execute: async () => 'approved',
        });
        const agent = new SandboxAgent({
          name: 'E2BWorker',
          tools: [approval],
          model: new ScriptedModel([
            [functionCall(approval.name, {}, { callId: 'approval-1' })],
            [assistantMessage('done')],
          ]),
          defaultManifest: new Manifest({
            environment: { SHARED: 'old-manifest', REMOVED: 'old' },
          }),
        });
        const client = new E2BSandboxClient({
          template: 'base',
          pauseOnExit: true,
          env: {
            CONSTRUCTOR_ONLY: 'excluded-secret',
            PROVIDER_ONLY: 'constructor',
            SHARED: 'provider',
          },
        });
        const runner = new Runner({ tracingDisabled: true });
        const first = await runner.run(agent, 'Hello', { sandbox: { client } });
        expect(first.interruptions).toHaveLength(1);
        first.state.approve(first.interruptions[0]!);
        const current = agent.clone({
          defaultManifest: new Manifest({
            environment: {
              SHARED: 'current-manifest',
              MANIFEST_ONLY: 'current',
              [referenceName]: new CurrentReference('trusted-key'),
            },
          }),
        });
        const restored = await RunState.fromString(
          current,
          first.state.toString(),
        );
        const deserialize = client.deserializeSessionState.bind(client);
        vi.spyOn(client, 'deserializeSessionState').mockImplementation(
          (input) => context.run('provider', () => deserialize(input)),
        );
        createMock.mockClear();
        connectMock.mockRejectedValueOnce(new Error('not found'));

        const result = await runner.run(current, restored, {
          sandbox: {
            client,
            options: {
              env: {
                PROVIDER_ONLY: 'current-run-option',
                SHARED: 'run-option',
              },
            },
          },
        });

        expect(result.finalOutput).toBe('done');
        expect(connectMock).toHaveBeenCalledOnce();
        expect(createMock).toHaveBeenCalledExactlyOnceWith('base', {
          envs: {
            PROVIDER_ONLY: 'current-run-option',
            SHARED: 'current-manifest',
            MANIFEST_ONLY: 'current',
            [referenceName]: 'synthetic-current:trusted-key',
          },
        });
        expect(resolve).toHaveBeenCalledExactlyOnceWith('trusted-key');
      } finally {
        unregister();
      }
    },
  );

  test('reuses refreshed environment references when recreating a missing sandbox', async () => {
    let resolveCount = 0;
    class E2BSecretReference extends EnvValueReference {
      static readonly type = 'test.e2b_secret_reference';

      constructor(readonly key: string) {
        super();
      }

      override serialize(): Record<string, unknown> {
        return { key: this.key };
      }

      override async resolve(): Promise<string> {
        resolveCount += 1;
        return `credential-${resolveCount}:${this.key}`;
      }
    }

    const unregister = registerEnvValueReference(
      E2BSecretReference,
      (payload) => {
        if (typeof payload.key !== 'string') {
          throw new TypeError('E2B secret reference key must be a string.');
        }
        return new E2BSecretReference(payload.key);
      },
    );
    try {
      const client = new E2BSandboxClient({
        pauseOnExit: true,
        template: 'base',
      });
      const session = await client.create(
        new Manifest({
          environment: {
            TOKEN: new E2BSecretReference('openai-key'),
          },
        }),
      );
      const serialized = await client.serializeSessionState(session.state);
      resolveCount = 0;
      await expect(client.deserializeSessionState(serialized)).rejects.toThrow(
        /trusted manifest/,
      );
      expect(resolveCount).toBe(0);
      const restored = await client.deserializeSessionState({
        ...serialized,
        manifest: {
          ...(serialized.manifest as Record<string, unknown>),
          environment: session.state.manifest.environment,
        },
      });
      expect(resolveCount).toBe(1);
      expect(restored.environment).toEqual({
        TOKEN: 'credential-1:openai-key',
      });
      createMock.mockClear();
      connectMock.mockRejectedValueOnce(new Error('not found'));

      const recreated = await client.resume(restored);

      expect(resolveCount).toBe(1);
      expect(createMock).toHaveBeenCalledWith('base', {
        envs: {
          TOKEN: 'credential-1:openai-key',
        },
      });
      expect(recreated.state.manifest.environment.TOKEN).toBeInstanceOf(
        E2BSecretReference,
      );
    } finally {
      unregister();
    }
  });

  test('fails fast when reconnect fails with a provider error', async () => {
    const client = new E2BSandboxClient({
      pauseOnExit: true,
      template: 'base',
    });
    const session = await client.create(new Manifest());
    createMock.mockClear();
    connectMock.mockRejectedValueOnce(new Error('request timeout'));

    let thrown: unknown;
    try {
      await client.resume(session.state);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SandboxProviderError);
    expect((thrown as SandboxProviderError).details).toMatchObject({
      provider: 'e2b',
      operation: 'resume',
      sandboxId: 'sbx_test',
      cause: 'request timeout',
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  test('persists and hydrates tar workspaces', async () => {
    const archive = makeTarArchive([{ name: 'keep.txt', content: 'keep' }]);
    runMock.mockImplementation(async (command: string) => {
      const resolvedPath = resolvedRemotePathFromValidationCommand(command);
      if (resolvedPath) {
        return {
          stdout: `${resolvedPath}\n`,
          stderr: '',
          exitCode: 0,
        };
      }
      const archivePath = command.match(/-cf '([^']+)'/)?.[1];
      if (archivePath) {
        files.set(archivePath, archive);
      }
      return {
        stdout: '',
        stderr: '',
        exitCode: 0,
      };
    });
    const client = new E2BSandboxClient({
      workspacePersistence: 'tar',
    });
    const session = await client.create(new Manifest());

    await expect(session.persistWorkspace()).resolves.toEqual(archive);
    await session.hydrateWorkspace(archive);

    expect(readMock).toHaveBeenCalledWith(expect.any(String), {
      format: 'bytes',
    });
    expect(writeMock).toHaveBeenCalledWith(
      expect.stringContaining('/tmp/openai-agents-e2bsandboxclient-'),
      archive,
    );
    expect(
      runMock.mock.calls.some(([command]) =>
        String(command).includes('tar -C'),
      ),
    ).toBe(true);
  });

  test('finishes a pending snapshot before explicit deletion', async () => {
    const session = await new E2BSandboxClient({
      workspacePersistence: 'snapshot',
      pauseOnExit: true,
    }).create(new Manifest());
    const started = gate();
    const finish = gate();
    createSnapshotMock.mockImplementationOnce(async () => {
      started.open();
      await finish.pending;
      return { snapshotId: 'saved' };
    });

    const saving = session.persistWorkspace();
    await started.pending;
    const deleting = session.delete();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const releasedEarly = killMock.mock.calls.length;
    finish.open();
    expect(decodeNativeSnapshotRef(await saving)?.snapshotId).toBe('saved');
    await deleting;
    expect(releasedEarly).toBe(0);
    expect(killMock).toHaveBeenCalledOnce();
    expect(pauseMock).not.toHaveBeenCalled();
  });

  test('waits for tar restore cleanup before pausing a preserved session', async () => {
    const session = await new E2BSandboxClient({
      workspacePersistence: 'tar',
      pauseOnExit: true,
    }).create(new Manifest());
    const cleanup = gate();
    const finish = gate();
    const run = runMock.getMockImplementation()!;
    runMock.mockImplementation(async (command: string) => {
      if (command.includes('rm -f --') && command.includes('/tmp/')) {
        cleanup.open();
        await finish.pending;
      }
      return run(command);
    });
    const restoring = session.hydrateWorkspace(
      makeTarArchive([{ name: 'file' }]),
    );
    await cleanup.pending;
    const releasing = session.delete({
      reason: 'cleanup',
      preserveOwnedSessions: true,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const releasedEarly = pauseMock.mock.calls.length;
    finish.open();
    await Promise.all([restoring, releasing]);
    expect(releasedEarly).toBe(0);
    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).not.toHaveBeenCalled();
  });

  test('shares cleanup of the replacement after a resumed session restores a snapshot', async () => {
    const client = new E2BSandboxClient({
      workspacePersistence: 'snapshot',
      pauseOnExit: true,
    });
    const original = await client.create(new Manifest());
    const archive = await original.persistWorkspace();
    const saved = await client.serializeSessionState(original.state);
    await original.close();
    const resumed = await client.resume(
      await client.deserializeSessionState(saved),
    );
    const started = gate();
    const finish = gate();
    const pause = vi.fn(async () => true);
    const kill = vi.fn(async () => {});
    createMock.mockImplementationOnce(async () => {
      started.open();
      await finish.pending;
      return { sandboxId: 'replacement', pause, kill };
    });
    const restoring = resumed.hydrateWorkspace(archive);
    await started.pending;
    const closing = Promise.all([
      resumed.close(),
      resumed.delete({ reason: 'cleanup', preserveOwnedSessions: true }),
    ]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    finish.open();
    await Promise.all([restoring, closing]);
    expect(pauseMock).toHaveBeenCalledOnce();
    expect(killMock).toHaveBeenCalledOnce();
    expect(resumed.state.sandboxId).toBe('replacement');
    expect(original.state.sandboxId).toBe('sbx_test');
    expect(pause).toHaveBeenCalledOnce();
    expect(kill).not.toHaveBeenCalled();
  });

  test('waits for a queued restore even if creating the replacement fails', async () => {
    const session = await new E2BSandboxClient({
      workspacePersistence: 'snapshot',
    }).create(new Manifest());
    const archive = await session.persistWorkspace();
    const started = gate();
    const finish = gate();
    createMock.mockImplementationOnce(async () => {
      started.open();
      await finish.pending;
      throw new Error('creation failed');
    });

    const saving = session.persistWorkspace();
    const restoring = expect(
      session.hydrateWorkspace(archive),
    ).rejects.toMatchObject({
      details: { cause: expect.stringContaining('creation failed') },
    });
    const deleting = session.delete();
    await Promise.all([saving, started.pending]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const releasedEarly = killMock.mock.calls.length;
    finish.open();
    await Promise.all([restoring, deleting]);
    expect(releasedEarly).toBe(0);
    expect(session.state.sandboxId).toBe('sbx_test');
    expect(killMock).toHaveBeenCalledOnce();
  });

  test('keeps the old deletion target until snapshot rollback settles', async () => {
    // A failed retirement leaves workspace completion uncertain for this sandbox.
    createMock.mockResolvedValueOnce({
      ...(await createMock.getMockImplementation()!()),
      sandboxId: 'sbx_rollback',
    });
    const session = await new E2BSandboxClient({
      workspacePersistence: 'snapshot',
    }).create(new Manifest());
    const archive = await session.persistWorkspace();
    const started = gate();
    const finish = gate();
    const rollback = vi.fn(async () => {
      started.open();
      await finish.pending;
    });
    createMock.mockResolvedValueOnce({
      sandboxId: 'replacement',
      kill: rollback,
    });
    killMock.mockRejectedValueOnce(new Error('retirement failed'));
    const restoring = expect(
      session.hydrateWorkspace(archive),
    ).rejects.toMatchObject({
      details: { cause: 'retirement failed' },
    });
    await started.pending;
    const deleting = session.delete();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const killsDuringRollback = killMock.mock.calls.length;
    finish.open();
    await Promise.all([restoring, deleting]);
    expect(killsDuringRollback).toBe(1);
    expect(session.state.sandboxId).toBe('sbx_rollback');
    expect(rollback).toHaveBeenCalledOnce();
    expect(killMock).toHaveBeenCalledTimes(2);
  });

  test('allows archives after shutdown but prevents replacement once deletion starts', async () => {
    const session = await new E2BSandboxClient({
      workspacePersistence: 'snapshot',
    }).create(new Manifest());
    await session.shutdown();
    const archive = await session.persistWorkspace();
    const deleting = session.delete();
    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
      /workspace/i,
    );
    await deleting;
    await expect(session.persistWorkspace()).rejects.toThrow(/workspace/i);
    expect(createMock).toHaveBeenCalledOnce();
    expect(createSnapshotMock).toHaveBeenCalledOnce();
    expect(killMock).toHaveBeenCalledOnce();
  });

  test('persists native snapshots and restores them through E2B templates', async () => {
    const client = new E2BSandboxClient({
      workspacePersistence: 'snapshot',
    });
    const session = await client.create(new Manifest());

    const ref = decodeNativeSnapshotRef(await session.persistWorkspace());

    expect(ref).toEqual({
      provider: 'e2b',
      snapshotId: 'snap_test',
      workspacePersistence: undefined,
    });

    createMock.mockResolvedValueOnce({
      sandboxId: 'sbx_restored',
      commands: {
        run: runMock,
      },
      files: {
        write: writeMock,
        read: readMock,
        remove: removeMock,
        makeDir: makeDirMock,
      },
      getHost: getHostMock,
      createSnapshot: createSnapshotMock,
      kill: killMock,
      pause: pauseMock,
    });

    await session.hydrateWorkspace(await session.persistWorkspace());

    expect(createMock).toHaveBeenLastCalledWith('snap_test', {});
    expect(session.state.sandboxId).toBe('sbx_restored');
    expect(killMock).toHaveBeenCalledOnce();
  });

  test('clears cached exposed ports after restoring a native snapshot sandbox', async () => {
    getHostMock
      .mockReturnValueOnce('3000-sbx-test.e2b.dev')
      .mockReturnValueOnce('3000-sbx-restored.e2b.dev');
    const client = new E2BSandboxClient({
      exposedPorts: [3000],
      workspacePersistence: 'snapshot',
    });
    const session = await client.create(new Manifest());
    const initialEndpoint = await session.resolveExposedPort(3000);
    const snapshot = await session.persistWorkspace();
    createMock.mockResolvedValueOnce({
      sandboxId: 'sbx_restored',
      commands: {
        run: runMock,
      },
      files: {
        write: writeMock,
        read: readMock,
        remove: removeMock,
        makeDir: makeDirMock,
      },
      getHost: getHostMock,
      createSnapshot: createSnapshotMock,
      kill: killMock,
      pause: pauseMock,
    });

    await session.hydrateWorkspace(snapshot);
    const restoredEndpoint = await session.resolveExposedPort(3000);

    expect(initialEndpoint.host).toBe('3000-sbx-test.e2b.dev');
    expect(session.state.sandboxId).toBe('sbx_restored');
    expect(restoredEndpoint.host).toBe('3000-sbx-restored.e2b.dev');
    expect(getHostMock).toHaveBeenCalledTimes(2);
    expect(session.state.exposedPorts?.['3000']).toBe(restoredEndpoint);
  });

  test('keeps previous sandbox state when native snapshot restore cannot kill the old sandbox', async () => {
    // A lost retirement response leaves this backend uncertain across reconnects.
    const old = controlledPty('sbx_kill_failed');
    const client = new E2BSandboxClient({
      workspacePersistence: 'snapshot',
    });
    const session = await client.create(new Manifest());
    const snapshot = await session.persistWorkspace();
    const started = await session.execCommand({
      cmd: 'sh',
      tty: true,
      yieldTimeMs: 250,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const restoredKillMock = vi.fn().mockResolvedValue(undefined);
    createMock.mockResolvedValueOnce({
      sandboxId: 'sbx_restored',
      commands: {
        run: runMock,
      },
      files: {
        write: writeMock,
        read: readMock,
        remove: removeMock,
        makeDir: makeDirMock,
      },
      getHost: getHostMock,
      createSnapshot: createSnapshotMock,
      kill: restoredKillMock,
      pause: pauseMock,
    });
    killMock.mockRejectedValueOnce(new Error('kill failed'));

    await expect(session.hydrateWorkspace(snapshot)).rejects.toMatchObject({
      details: {
        provider: 'e2b',
        operation: 'restore snapshot',
        sandboxId: 'sbx_kill_failed',
        replacementSandboxId: 'sbx_restored',
        snapshotId: 'snap_test',
        cause: 'kill failed',
      },
    });

    expect(restoredKillMock).toHaveBeenCalledOnce();
    expect(session.state.sandboxId).toBe('sbx_kill_failed');
    const next = session.writeStdin({
      sessionId,
      chars: 'continue\n',
      yieldTimeMs: 250,
    });
    expect(await next).toContain(
      `Process running with session ID ${sessionId}`,
    );
    expect(old.sendInput).toHaveBeenCalledTimes(2);
    old.exit.open();
    await session.execCommand({ cmd: 'ls' });
    expect(runMock).toHaveBeenLastCalledWith('ls', {
      cwd: '/workspace',
      envs: {},
      timeoutMs: undefined,
      user: undefined,
    });
  });

  test('falls back to tar snapshots when native snapshots cannot exclude ephemeral paths', async () => {
    const archive = makeTarArchive([{ name: 'keep.txt', content: 'keep' }]);
    runMock.mockImplementation(async (command: string) => {
      const resolvedPath = resolvedRemotePathFromValidationCommand(command);
      if (resolvedPath) {
        return {
          stdout: `${resolvedPath}\n`,
          stderr: '',
          exitCode: 0,
        };
      }
      const archivePath = command.match(/-cf '([^']+)'/)?.[1];
      if (archivePath) {
        files.set(archivePath, archive);
      }
      return {
        stdout: '',
        stderr: '',
        exitCode: 0,
      };
    });
    const client = new E2BSandboxClient({
      workspacePersistence: 'snapshot',
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'tmp.txt': {
            type: 'file',
            content: 'tmp',
            ephemeral: true,
          },
        },
      }),
    );

    await expect(session.persistWorkspace()).resolves.toEqual(archive);
    expect(createSnapshotMock).not.toHaveBeenCalled();
  });

  test('rejects competing mounts before rollback and permits retry after a confirmed restore exit', async () => {
    const client = new E2BSandboxClient();
    const original = await client.create(new Manifest());
    const saved = await client.serializeSessionState(original.state);
    const resumed = await client.resume(
      await client.deserializeSessionState(saved),
    );
    let started!: () => void;
    const restoring = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const run = runMock.getMockImplementation()!;
    runMock.mockImplementation(async (command: string) => {
      if (command.includes('-xf ')) {
        started();
        await held;
        return { exitCode: 1, stdout: '', stderr: '' };
      }
      return run(command);
    });
    const request = () =>
      original.materializeEntry({
        path: 'data',
        entry: {
          type: 's3_mount',
          bucket: 'logs',
          mountStrategy: new E2BCloudBucketMountStrategy(),
        },
      });
    const restore = resumed.hydrateWorkspace(makeTarArchive([]));
    await restoring;
    try {
      await expect(request()).rejects.toThrow(/in progress/);
      expect(killMock).not.toHaveBeenCalled();
    } finally {
      finish();
      await expect(restore).rejects.toThrow(/failed to hydrate/);
    }
    await request();
    await expect(
      original.hydrateWorkspace(makeTarArchive([{ name: 'data/note' }])),
    ).rejects.toThrow(/overlaps protected/);
    expect(killMock).not.toHaveBeenCalled();
  });

  test('a lost restore response blocks mounts across independent handles for that backend only', async () => {
    const client = new E2BSandboxClient();
    const backend = {
      ...(await createMock.getMockImplementation()!()),
      sandboxId: 'lost_restore',
    };
    createMock.mockResolvedValueOnce(backend);
    connectMock.mockResolvedValueOnce(backend);
    const original = await client.create(new Manifest());
    const saved = await client.serializeSessionState(original.state);
    const resumed = await client.resume(
      await client.deserializeSessionState(saved),
    );
    const run = runMock.getMockImplementation()!;
    runMock.mockImplementation(async (command: string) => {
      if (command.includes('-xf '))
        throw Object.assign(new Error('transport lost'), { stdout: 'partial' });
      return run(command);
    });
    await expect(
      resumed.hydrateWorkspace(makeTarArchive([])),
    ).rejects.toThrow();
    runMock.mockClear();
    await expect(
      original.materializeEntry({
        path: 'data',
        entry: {
          type: 's3_mount',
          bucket: 'logs',
          mountStrategy: new E2BCloudBucketMountStrategy(),
        },
      }),
    ).rejects.toThrow(/uncertain/);
    await expect(original.persistWorkspace()).rejects.toThrow(/uncertain/);
    expect(runMock).not.toHaveBeenCalled();
    expect(killMock).not.toHaveBeenCalled();
    runMock.mockImplementation(run);
    const fresh = await client.create(new Manifest());
    await fresh.hydrateWorkspace(makeTarArchive([]));
  });

  test('checks the running workspace before using an older checkpoint for native or tar operations', async () => {
    const client = new E2BSandboxClient({ workspacePersistence: 'snapshot' });
    const original = await client.create(new Manifest());
    const saved = await client.serializeSessionState(original.state);
    const resumed = await client.resume(
      await client.deserializeSessionState(saved),
    );
    const archive = await resumed.persistWorkspace();
    expect(createSnapshotMock).toHaveBeenCalledOnce();
    await original.materializeEntry({
      path: 'data',
      entry: {
        type: 's3_mount',
        bucket: 'logs',
        mountStrategy: new E2BCloudBucketMountStrategy(),
      },
    });
    const run = runMock.getMockImplementation()!;
    runMock.mockImplementation(async (command: string) => {
      if (command.includes('/proc/self/mountinfo'))
        return { exitCode: 1, stdout: '', stderr: '' };
      return run(command);
    });
    await expect(resumed.persistWorkspace()).rejects.toThrow(
      /unmounted workspace/,
    );
    await expect(resumed.hydrateWorkspace(archive)).rejects.toThrow(
      /unmounted workspace/,
    );
    await expect(resumed.hydrateWorkspace(makeTarArchive([]))).rejects.toThrow(
      /failed to hydrate/,
    );
    expect(createSnapshotMock).toHaveBeenCalledOnce();
    expect(killMock).not.toHaveBeenCalled();
  });

  test('discards a replacement if another handle attached storage during creation', async () => {
    const client = new E2BSandboxClient({ workspacePersistence: 'snapshot' });
    const original = await client.create(new Manifest());
    const saved = await client.serializeSessionState(original.state);
    const resumed = await client.resume(
      await client.deserializeSessionState(saved),
    );
    const archive = await resumed.persistWorkspace();
    const replacementKill = vi.fn(async () => {});
    let attached = false;
    const run = runMock.getMockImplementation()!;
    runMock.mockImplementation(async (command: string) => {
      if (attached && command.includes('/proc/self/mountinfo'))
        return { exitCode: 1, stdout: '', stderr: '' };
      return run(command);
    });
    createMock.mockImplementationOnce(async () => {
      await original.materializeEntry({
        path: 'data',
        entry: {
          type: 's3_mount',
          bucket: 'logs',
          mountStrategy: new E2BCloudBucketMountStrategy(),
        },
      });
      attached = true;
      return { sandboxId: 'replacement', kill: replacementKill };
    });
    await expect(resumed.hydrateWorkspace(archive)).rejects.toThrow(
      /unmounted workspace/,
    );
    expect(replacementKill).toHaveBeenCalledOnce();
    expect(killMock).not.toHaveBeenCalled();
    expect(resumed.state.sandboxId).toBe(original.state.sandboxId);
    await expect(resumed.persistWorkspace()).rejects.toThrow(
      /unmounted workspace/,
    );
  });

  test('keeps non-ephemeral cloud mounts out of native snapshot replacement', async () => {
    const session = await new E2BSandboxClient({
      workspacePersistence: 'snapshot',
    }).create(
      new Manifest({
        entries: {
          alias: {
            type: 's3_mount',
            bucket: 'logs',
            mountPath: 'mounted/logs',
            ephemeral: false,
            mountStrategy: new E2BCloudBucketMountStrategy(),
          },
        },
      }),
    );
    await expect(
      session.hydrateWorkspace(
        encodeNativeSnapshotRef({ provider: 'e2b', snapshotId: 'snap_test' }),
      ),
    ).rejects.toThrow(/mounted sandbox/);
    expect(killMock).not.toHaveBeenCalled();
    await expect(
      session.hydrateWorkspace(makeTarArchive([{ name: 'mounted/logs/log' }])),
    ).rejects.toThrow(/overlaps protected/);
    await session.close();
  });

  test('persists an empty tar when the workspace root is ephemeral', async () => {
    const client = new E2BSandboxClient({
      workspacePersistence: 'snapshot',
    });
    const session = await client.create(
      new Manifest({
        entries: {
          '': {
            type: 'dir',
            ephemeral: true,
          },
        },
      }),
    );
    runMock.mockClear();

    await expect(session.persistWorkspace()).resolves.toEqual(
      makeTarArchive([]),
    );
    expect(createSnapshotMock).not.toHaveBeenCalled();
    expect(runMock).not.toHaveBeenCalled();
  });

  test('resolves configured exposed ports through E2B hosts', async () => {
    getHostMock.mockReturnValue('3000-sbx-test.e2b.dev');
    const client = new E2BSandboxClient({
      exposedPorts: [3000],
    });

    const session = await client.create(new Manifest());
    const endpoint = await session.resolveExposedPort(3000);
    const cachedEndpoint = await session.resolveExposedPort(3000);

    expect(createMock).toHaveBeenCalledWith({
      network: { allowPublicTraffic: true },
    });
    expect(getHostMock).toHaveBeenCalledWith(3000);
    expect(getHostMock).toHaveBeenCalledOnce();
    expect(endpoint).toMatchObject({
      host: '3000-sbx-test.e2b.dev',
      port: 443,
      tls: true,
    });
    expect(cachedEndpoint).toBe(endpoint);
    expect(session.state.exposedPorts?.['3000']).toBe(endpoint);
  });

  test('rejects unsupported manifest metadata before creating a sandbox', async () => {
    const client = new E2BSandboxClient();

    await expect(
      client.create(
        new Manifest({
          extraPathGrants: [{ path: '/tmp/data' }],
        }),
      ),
    ).rejects.toThrow(/does not support extra path grants yet/);
    expect(createMock).not.toHaveBeenCalled();
  });

  test('provisions manifest accounts and applies entry metadata', async () => {
    const client = new E2BSandboxClient();

    await client.create(
      new Manifest({
        users: [{ name: 'sandbox-user' }],
        groups: [
          {
            name: 'sandbox-group',
            users: [{ name: 'sandbox-user' }],
          },
        ],
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'hello\n',
            group: { name: 'sandbox-group' },
            permissions: '-rw-r-----',
          },
        },
      }),
    );

    const commands = runMock.mock.calls.map(([command]) => String(command));
    expect(commands.some((command) => command.includes('groupadd'))).toBe(true);
    expect(commands.some((command) => command.includes('useradd'))).toBe(true);
    expect(commands.some((command) => command.includes('usermod'))).toBe(true);
    expect(
      commands.some(
        (command) =>
          command.includes("chgrp 'sandbox-group'") &&
          command.includes("chmod 0640 -- '/workspace/notes.txt'"),
      ),
    ).toBe(true);
    expect(writeMock).toHaveBeenCalledWith('/workspace/notes.txt', 'hello\n');
  });

  test.each([
    ['drwxrwxrwt', '1777'],
    ['drwxrwxrwT', '1776'],
  ])(
    'applies sticky directory metadata through the provider: %s',
    async (permissions, mode) => {
      const client = new E2BSandboxClient();
      await client.create(
        new Manifest({
          entries: { shared: { type: 'dir', permissions } },
        }),
      );
      const commands = runMock.mock.calls.map(([command]) => String(command));
      expect(
        commands.some((command) =>
          command.includes(`chmod ${mode} -- '/workspace/shared'`),
        ),
      ).toBe(true);
    },
  );

  test('preserves client env while manifest values take precedence', async () => {
    const client = new E2BSandboxClient({
      env: {
        CLIENT_ONLY: 'override',
        TOKEN: 'client',
      },
    });
    const manifest = new Manifest({
      environment: {
        MANIFEST_FLAG: 'enabled',
        TOKEN: 'manifest',
      },
    });

    const session = await client.create(manifest);
    expect(createMock).toHaveBeenCalledWith({
      envs: {
        CLIENT_ONLY: 'override',
        MANIFEST_FLAG: 'enabled',
        TOKEN: 'manifest',
      },
    });

    await session.applyManifest(
      new Manifest({
        environment: {
          MANIFEST_FLAG: 'updated',
          EXTRA_FLAG: 'present',
          TOKEN: 'manifest-updated',
        },
      }),
    );
    await session.execCommand({ cmd: 'ls' });

    expect(runMock).toHaveBeenCalledWith('ls', {
      cwd: '/workspace',
      envs: {
        CLIENT_ONLY: 'override',
        MANIFEST_FLAG: 'updated',
        EXTRA_FLAG: 'present',
        TOKEN: 'manifest-updated',
      },
      timeoutMs: undefined,
      user: undefined,
    });
  });

  test('materializes a single lazy skill entry', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(
      new Manifest({
        remoteMountCommandAllowlist: ['cat'],
      }),
    );

    await session.materializeEntry?.({
      path: '.agents/lazy/SKILL.md',
      entry: {
        type: 'file',
        content: '# Lazy\n',
      },
    });

    expect(writeMock).toHaveBeenLastCalledWith(
      '/workspace/.agents/lazy/SKILL.md',
      '# Lazy\n',
    );
    expect(await session.pathExists('.agents/lazy/SKILL.md')).toBe(true);
    expect(session.state.manifest.remoteMountCommandAllowlist).toEqual(['cat']);
  });

  test('returns false when E2B throws for missing path existence checks', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());
    runMock.mockImplementation(async (command: string) => {
      const resolvedPath = resolvedRemotePathFromValidationCommand(command);
      if (resolvedPath) {
        return {
          stdout: `${resolvedPath}\n`,
          stderr: '',
          exitCode: 0,
        };
      }
      if (command.startsWith('test -e ')) {
        if (command.includes('OPENAI_AGENTS_READ_PATH_PROBE_V1')) {
          return {
            stdout: '',
            stderr: 'find: /workspace/missing.txt: No such file or directory',
            exitCode: 1,
          };
        }
        throw Object.assign(new Error('missing path'), {
          exitCode: 1,
          stderr: 'missing path',
        });
      }
      return {
        stdout: '',
        stderr: '',
        exitCode: 0,
      };
    });

    await expect(session.pathExists('missing.txt')).resolves.toBe(false);
  });

  function bucketManifest() {
    return new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'agent-logs',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountPath: 'mounted/logs',
          mountStrategy: new E2BCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('mounted/logs');
  }

  test.each([false, true])(
    'preserves mount failure and retries only a failed forced kill (first kill fails: %s)',
    async (firstKillFails) => {
      const run = runMock.getMockImplementation()!;
      runMock.mockImplementation(async (command: string, ...args: unknown[]) =>
        command.includes("'rclone' 'mount'")
          ? { exitCode: 1 }
          : run(command, ...args),
      );
      if (firstKillFails) {
        killMock.mockRejectedValueOnce(new Error('temporary kill failure'));
      }
      killMock
        .mockResolvedValueOnce(true)
        .mockRejectedValue(new Error('already killed'));

      const client = new E2BSandboxClient({ pauseOnExit: true });
      await expect(client.create(bucketManifest())).rejects.toMatchObject({
        code: 'mount_error',
        message: expect.stringContaining('rclone mount'),
      });
      expect(killMock).toHaveBeenCalledTimes(firstKillFails ? 2 : 1);
      expect(pauseMock).not.toHaveBeenCalled();
    },
  );

  test('mounts cloud buckets with the E2B rclone mount strategy', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(bucketManifest());
    await session.close();

    expect(
      runMock.mock.calls.some(([command]) =>
        String(command).includes("'rclone' 'mount'"),
      ),
    ).toBe(true);
    expect(
      runMock.mock.calls.some(([command]) =>
        String(command).includes('/workspace/mounted/logs'),
      ),
    ).toBe(true);
    expect(
      runMock.mock.calls.some(([command]) =>
        String(command).includes('fusermount3 -u'),
      ),
    ).toBe(true);
  });

  test('deletion waits for shutdown to finish unmounting', async () => {
    const session = await new E2BSandboxClient().create(bucketManifest());
    runMock.mockClear();
    let finishUnmount!: () => void;
    runMock.mockImplementationOnce(() =>
      new Promise<void>((resolve) => {
        finishUnmount = resolve;
      }).then(() => ({ exitCode: 0 })),
    );
    const cleanup = Promise.all([session.shutdown(), session.delete()]);
    await vi.waitFor(() => expect(runMock).toHaveBeenCalledOnce());
    expect(killMock).not.toHaveBeenCalled();
    finishUnmount();
    await cleanup;
    expect(runMock).toHaveBeenCalledOnce();
    expect(killMock).toHaveBeenCalledOnce();
  });

  test('skips unmount when a privileged mount fails during pause', async () => {
    const client = new E2BSandboxClient({ pauseOnExit: true });
    const session = await client.create(bucketManifest());
    const run = runMock.getMockImplementation()!;
    runMock.mockClear();
    runMock.mockImplementation(async (command: string, ...args: unknown[]) =>
      command.includes("'rclone' 'mount'")
        ? { exitCode: 1 }
        : run(command, ...args),
    );
    let rejectPause!: (error: Error) => void;
    pauseMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((_, reject) => {
          rejectPause = reject;
        }),
    );
    const closing = session.close();
    await vi.waitFor(() => expect(pauseMock).toHaveBeenCalledOnce());
    const mounting = expect(
      session.materializeEntry({
        path: 'other',
        entry: {
          type: 's3_mount',
          bucket: 'other',
          mountStrategy: new E2BCloudBucketMountStrategy(),
        },
      }),
    ).rejects.toMatchObject({ code: 'mount_error' });
    await vi.waitFor(() =>
      expect(client.canPersistOwnedSessionState(session.state)).toBe(false),
    );
    rejectPause(new Error('pause unavailable'));
    await Promise.all([closing, mounting]);
    expect(runMock).not.toHaveBeenCalledWith(
      expect.stringContaining('fusermount3 -u'),
      expect.anything(),
    );
    expect(killMock).toHaveBeenCalledOnce();
  });

  test.each([false, true])(
    'kills once despite failed unmount (pause fallback: %s)',
    async (pauseOnExit) => {
      const client = new E2BSandboxClient({ pauseOnExit });
      const session = await client.create(bucketManifest());
      pauseMock.mockRejectedValueOnce(new Error('cannot pause'));
      runMock.mockClear();
      if (pauseOnExit) {
        runMock.mockRejectedValueOnce(new Error('command unavailable'));
      } else {
        runMock.mockResolvedValueOnce({ exitCode: 1 });
      }
      await session.close();
      expect(killMock).toHaveBeenCalledOnce();
      await session.delete();
      expect(runMock).toHaveBeenCalledWith(
        expect.stringContaining('fusermount3 -u'),
        expect.anything(),
      );
      expect(pauseMock).toHaveBeenCalledTimes(pauseOnExit ? 1 : 0);
      expect(killMock).toHaveBeenCalledOnce();
    },
  );

  test('rejects a retargeted effective path before credentialed mounts', async () => {
    const defaultRun = runMock.getMockImplementation();
    let mountPathResolutions = 0;
    runMock.mockImplementation(async (command: string, ...args: unknown[]) => {
      const resolvedPath = resolvedRemotePathFromValidationCommand(command);
      if (resolvedPath === '/workspace/mounted/logs') {
        mountPathResolutions += 1;
        return {
          stdout: `${
            mountPathResolutions === 1 ? resolvedPath : '/workspace/redirected'
          }\n`,
          stderr: '',
          exitCode: 0,
        };
      }
      return await defaultRun!(command, ...args);
    });

    const client = new E2BSandboxClient();
    await expect(
      client.create(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'agent-logs',
              accessKeyId: 'access-key',
              secretAccessKey: 'secret-key',
              mountPath: 'mounted/logs',
              mountStrategy: new E2BCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
      ),
    ).rejects.toThrow(/model-controlled sandbox/u);

    expect(mountPathResolutions).toBe(2);
    expect(
      runMock.mock.calls.some(([command]) =>
        String(command).includes("'rclone' 'mount'"),
      ),
    ).toBe(false);
  });

  test('rejects ambient mount credentials before creating a sandbox', async () => {
    const client = new E2BSandboxClient({
      env: {
        AWS_ACCESS_KEY_ID: 'access-key',
        AWS_SECRET_ACCESS_KEY: 'secret-key',
      },
    });

    await expect(
      client.create(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'agent-logs',
              mountStrategy: new E2BCloudBucketMountStrategy(),
            },
          },
        }),
      ),
    ).rejects.toThrow(/model-controlled sandbox/u);
    expect(createMock).not.toHaveBeenCalled();
  });

  test('requires broad acknowledgement for ambient credentials shadowed by inline credentials', async () => {
    const client = new E2BSandboxClient({
      env: {
        AWS_ACCESS_KEY_ID: 'ambient-access-key',
        AWS_SECRET_ACCESS_KEY: 'ambient-secret-key',
      },
    });
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'agent-logs',
          accessKeyId: 'inline-access-key',
          secretAccessKey: 'inline-secret-key',
          mountStrategy: new E2BCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('data');

    await expect(client.create(manifest)).rejects.toThrow(
      /broad credential authority/iu,
    );
    await expect(
      new E2BSandboxClient({
        env: {
          GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/gcp.json',
        },
      }).create(
        new Manifest({
          entries: {
            data: {
              type: 'gcs_mount',
              bucket: 'agent-logs',
              serviceAccountCredentials: 'inline-service-account-credentials',
              mountStrategy: new E2BCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('data'),
      ),
    ).rejects.toThrow(/broad credential authority/iu);
    await expect(
      new E2BSandboxClient({
        env: {
          GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/gcp.json',
        },
      }).create(
        new Manifest({
          entries: {
            data: {
              type: 'gcs_mount',
              bucket: 'agent-logs',
              mountStrategy: {
                type: 'e2b_cloud_bucket',
                pattern: { type: 'mountpoint' },
              },
            },
          },
        }),
      ),
    ).rejects.toThrow(
      /SDK-supported strategy, provider, mount type, and pattern/iu,
    );
    await expect(
      new E2BSandboxClient({
        env: {
          RCLONE_CONFIG_REMOTE_ACCESS_KEY_ID: 'partial-access-key',
        },
      }).create(
        manifest.withInContainerMountBroadCredentialExposureAcknowledged(
          'data',
        ),
      ),
    ).rejects.toThrow(/both ACCESS_KEY_ID and SECRET_ACCESS_KEY/iu);
    expect(createMock).not.toHaveBeenCalled();
  });

  test('rejects dynamic ambient mount credentials before remote effects', async () => {
    const client = new E2BSandboxClient({
      env: {
        AWS_ACCESS_KEY_ID: 'access-key',
        AWS_SECRET_ACCESS_KEY: 'secret-key',
      },
    });
    const session = await client.create(new Manifest());
    runMock.mockClear();

    await expect(
      session.materializeEntry({
        path: 'data',
        entry: {
          type: 's3_mount',
          bucket: 'agent-logs',
          mountStrategy: new E2BCloudBucketMountStrategy(),
        },
      }),
    ).rejects.toThrow(/model-controlled sandbox/u);
    expect(runMock).not.toHaveBeenCalled();
  });

  test('blocks retained PTY input after a privileged transition tombstone', async () => {
    const session = await new E2BSandboxClient().create(new Manifest());
    markRemoteSandboxSessionStateUnsafe(session.state);

    await expect(
      session.writeStdin({ sessionId: 1, chars: 'blocked' }),
    ).rejects.toThrow(/privileged manifest transition failed/u);
  });

  test('reuses live ambient mount authority only while values are exact', async () => {
    const environment = {
      AWS_ACCESS_KEY_ID: 'access-key',
      AWS_SECRET_ACCESS_KEY: 'secret-key',
    };
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'agent-logs',
          mountStrategy: new E2BCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountBroadCredentialExposureAcknowledged('data');
    const client = new E2BSandboxClient({ env: environment });
    const session = await client.create(manifest);

    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        trustedManifest: manifest,
      }),
    ).resolves.toBe(true);
    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        trustedManifest: manifest,
        clientOptions: {
          env: {
            ...environment,
            AWS_SECRET_ACCESS_KEY: 'rotated-secret',
          },
        },
      }),
    ).resolves.toBe(false);
    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        trustedManifest: manifest,
        clientOptions: { env: undefined },
      }),
    ).resolves.toBe(false);
  });

  test('rejects live reuse when exact rclone config authority changes', async () => {
    const environment = { RCLONE_CONFIG: '/run/rclone-a.conf' };
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'agent-logs',
          mountStrategy: new E2BCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountBroadCredentialExposureAcknowledged('data');
    const client = new E2BSandboxClient({ env: environment });
    const session = await client.create(manifest);

    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        trustedManifest: manifest,
      }),
    ).resolves.toBe(true);
    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        trustedManifest: manifest,
        clientOptions: { env: { RCLONE_CONFIG: '/run/rclone-b.conf' } },
      }),
    ).resolves.toBe(false);
    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        trustedManifest: manifest,
        clientOptions: { env: undefined },
      }),
    ).resolves.toBe(false);
  });

  test('uses the installed rclone path when E2B PATH excludes it', async () => {
    let rcloneProbeFailures = 0;
    runMock.mockImplementation(async (command: string) => {
      const resolvedPath = resolvedRemotePathFromValidationCommand(command);
      if (resolvedPath) {
        return {
          stdout: `${resolvedPath}\n`,
          stderr: '',
          exitCode: 0,
        };
      }
      if (
        command.includes('command -v rclone') &&
        rcloneProbeFailures++ === 0
      ) {
        throw Object.assign(new Error('rclone missing'), {
          exitCode: 1,
          stderr: 'rclone missing',
        });
      }
      if (command === 'uname -m') {
        return {
          stdout: 'x86_64\n',
          stderr: '',
          exitCode: 0,
        };
      }
      return {
        stdout: '',
        stderr: '',
        exitCode: 0,
      };
    });
    const client = new E2BSandboxClient();

    await client.create(
      new Manifest({
        environment: {
          PATH: '/usr/bin:/bin',
        },
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'agent-logs',
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key',
            mountPath: 'mounted/logs',
            mountStrategy: new E2BCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
    );

    expect(
      runMock.mock.calls.some(([command]) =>
        String(command).includes('command -v apt-get'),
      ),
    ).toBe(true);
    const installCommand = runMock.mock.calls
      .map(([command]) => String(command))
      .find((command) => command.includes('sha256sum --check --strict -'));
    expect(installCommand).toContain('rclone-v1.74.4-linux-amd64.zip');
    expect(installCommand).not.toContain('https://rclone.org/install.sh');
    expect(
      runMock.mock.calls.some(([command]) =>
        String(command).includes("'/usr/local/bin/rclone' 'mount'"),
      ),
    ).toBe(true);
  });

  test('resolves mount credential files without the configured PATH', async () => {
    const client = new E2BSandboxClient({
      env: {
        PATH: '/home/user/model-bin',
        AWS_WEB_IDENTITY_TOKEN_FILE: '/var/run/secrets/aws/token',
      },
    });
    const session = await client.create(
      new Manifest().withInContainerMountBroadCredentialExposureAcknowledged(
        'data',
      ),
    );
    runMock.mockClear();

    await session.materializeEntry({
      path: 'data',
      entry: {
        type: 's3_mount',
        bucket: 'agent-logs',
        mountStrategy: new E2BCloudBucketMountStrategy(),
      },
    });

    expect(
      runMock.mock.calls.find(([command]) =>
        String(command).includes(
          "/usr/bin/realpath -m -- '/var/run/secrets/aws/token'",
        ),
      ),
    ).toEqual([
      "PATH=/usr/bin:/bin HOME=/root LD_PRELOAD= LD_LIBRARY_PATH= LD_AUDIT= /usr/bin/realpath -m -- '/var/run/secrets/aws/token'",
      expect.objectContaining({ envs: {} }),
    ]);
  });

  test('reads images with runAs through remote commands', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          'pixel.png': {
            type: 'file',
            content: '',
          },
        },
      }),
    );
    const png = ONE_BY_ONE_PNG;
    files.set('/workspace/pixel.png', png);
    runMock.mockClear();

    const image = await session.viewImage({
      path: 'pixel.png',
      runAs: 'sandbox-user',
    });

    expect((image.image as { data: Uint8Array }).data).toEqual(png);
    expect(runMock).toHaveBeenCalledWith("base64 -- '/workspace/pixel.png'", {
      cwd: '/',
      envs: {},
      timeoutMs: undefined,
      user: 'sandbox-user',
    });
    expect(readMock).not.toHaveBeenCalled();
  });

  test('reads images through the E2B byte file format', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());
    files.set('/workspace/pixel.png', ONE_BY_ONE_PNG);
    readMock.mockClear();

    const image = await session.viewImage({ path: 'pixel.png' });
    const payload = image.image as { data: Uint8Array; mediaType?: string };

    expect(readMock).toHaveBeenCalledWith('/workspace/pixel.png', {
      format: 'bytes',
    });
    expect(payload.mediaType).toBe('image/png');
    expect([...payload.data]).toEqual([...ONE_BY_ONE_PNG]);
  });

  test('supports filesystem editor hooks with absolute workspace paths', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          'README.md': {
            type: 'file',
            content: '# Hello\n',
          },
        },
      }),
    );
    const editor = session.createEditor?.();
    if (!editor) {
      throw new Error('Expected E2BSandboxSession.createEditor().');
    }

    await editor.updateFile({
      type: 'update_file',
      path: '/workspace/README.md',
      diff: '@@\n-# Hello\n+# Updated\n',
    });
    const exists = await session.pathExists?.('/workspace/README.md');

    expect(readMock).toHaveBeenCalledWith('/workspace/README.md');
    expect(writeMock).toHaveBeenLastCalledWith(
      '/workspace/README.md',
      '# Updated\n',
    );
    expect(exists).toBe(true);
    await expect(
      session.pathExists('/workspace/../tmp/README.md'),
    ).rejects.toThrow(/escapes the workspace root/);
  });

  test('supports filesystem and command runAs', async () => {
    const client = new E2BSandboxClient();
    const session = await client.create(new Manifest());

    expect(() => session.createEditor?.('sandbox-user')).not.toThrow();
    await expect(
      session.pathExists?.('/workspace/README.md', 'sandbox-user'),
    ).resolves.toBe(false);
    await expect(
      session.applyManifest?.(
        new Manifest({
          entries: {
            'owned.txt': {
              type: 'file',
              content: 'owned\n',
            },
          },
        }),
        'sandbox-user',
      ),
    ).resolves.toBeUndefined();
    expect(writeMock).toHaveBeenCalledWith('/workspace/owned.txt', 'owned\n');
    expect(runMock).toHaveBeenCalledWith(
      expect.stringContaining(
        "chown 'sandbox-user':'sandbox-user' -- '/workspace/owned.txt'",
      ),
      expect.objectContaining({
        cwd: '/',
        user: undefined,
      }),
    );

    await session.execCommand({ cmd: 'ls', runAs: 'sandbox-user' });
    expect(runMock).toHaveBeenLastCalledWith('ls', {
      cwd: '/workspace',
      envs: {},
      timeoutMs: undefined,
      user: 'sandbox-user',
    });
  });
});
