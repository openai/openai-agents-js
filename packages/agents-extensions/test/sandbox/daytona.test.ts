import { makePaxRecord, makeTarArchive } from './tarFixture';
import { Runner } from '@openai/agents-core';
import { ScriptedModel, assistantMessage } from '@openai/agents-core/testing';
import {
  boxMount,
  Manifest,
  SandboxAgent,
  SandboxMountError,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
} from '@openai/agents-core/sandbox';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ONE_BY_ONE_PNG } from './imageFixture';
import { liveMountCredentialAuthorityMatches } from '@openai/agents-core/sandbox/internal';
import {
  DaytonaCloudBucketMountStrategy,
  DaytonaSandboxClient,
  type DaytonaSandboxClientOptions,
} from '../../src/sandbox/daytona';
import * as localSources from '../../src/sandbox/shared/localSources';
import {
  resolvedRemoteEffectivePathFromCommand,
  resolvedRemotePathFromValidationCommand,
} from './remotePathValidation';

const createMock = vi.fn();
const getMock = vi.fn();
const executeCommandMock = vi.fn();
const createPtyMock = vi.fn();
const killPtySessionMock = vi.fn();
const createFolderMock = vi.fn();
const uploadFileMock = vi.fn();
const downloadFileMock = vi.fn();
const deleteFileMock = vi.fn();
const getSignedPreviewUrlMock = vi.fn();
const startMock = vi.fn();
const stopMock = vi.fn();
const deleteMock = vi.fn();
const daytonaConstructorMock = vi.fn();

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

vi.mock('@daytonaio/sdk', () => ({
  Daytona: class Daytona {
    constructor(options?: Record<string, unknown>) {
      daytonaConstructorMock(options);
    }

    create = createMock;
    get = getMock;
  },
}));

describe('DaytonaSandboxClient', () => {
  beforeEach(() => {
    createMock.mockReset();
    getMock.mockReset();
    executeCommandMock.mockReset();
    createPtyMock.mockReset();
    killPtySessionMock.mockReset();
    createFolderMock.mockReset();
    uploadFileMock.mockReset();
    downloadFileMock.mockReset();
    deleteFileMock.mockReset();
    getSignedPreviewUrlMock.mockReset();
    startMock.mockReset();
    stopMock.mockReset();
    deleteMock.mockReset();
    daytonaConstructorMock.mockReset();

    const sandbox = {
      id: 'daytona-test',
      start: startMock,
      stop: stopMock,
      delete: deleteMock,
      fs: {
        createFolder: createFolderMock,
        uploadFile: uploadFileMock,
        downloadFile: downloadFileMock,
        deleteFile: deleteFileMock,
      },
      process: {
        executeCommand: executeCommandMock,
        createPty: createPtyMock,
        killPtySession: killPtySessionMock,
      },
      getSignedPreviewUrl: getSignedPreviewUrlMock,
    };

    createMock.mockResolvedValue(sandbox);
    getMock.mockResolvedValue(sandbox);
    executeCommandMock.mockImplementation(async (command: string) => {
      const resolvedPath =
        resolvedRemotePathFromValidationCommand(command) ??
        resolvedRemoteEffectivePathFromCommand(command);
      const stdout = resolvedPath ? `${resolvedPath}\n` : 'README.md\n';
      return {
        exitCode: 0,
        result: stdout,
        artifacts: { stdout },
      };
    });
    createPtyMock.mockImplementation(async () => {
      throw new Error('PTY not configured for this test.');
    });
    createFolderMock.mockResolvedValue(undefined);
    uploadFileMock.mockResolvedValue(undefined);
    downloadFileMock.mockResolvedValue(Buffer.from('# Hello\n', 'utf8'));
    deleteFileMock.mockResolvedValue(undefined);
    getSignedPreviewUrlMock.mockResolvedValue({
      url: 'https://3000-daytona.example.test/signed?token=abc',
    });
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);
    deleteMock.mockResolvedValue(undefined);
  });

  test.each(['constructor', 'create options', 'undefined override'] as const)(
    'enforces archive limits from %s before hydration side effects',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 1 };
      const client = new DaytonaSandboxClient({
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
      uploadFileMock.mockClear();
      executeCommandMock.mockClear();
      await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
        'archive extracted size exceeds limit',
      );
      expect(uploadFileMock).not.toHaveBeenCalled();
      expect(executeCommandMock).not.toHaveBeenCalled();
    },
  );

  test.each(['constructor', 'create options', 'top-level'] as const)(
    'rejects invalid archive limits from %s before provisioning',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 0 };
      const client = new DaytonaSandboxClient({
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

  test('rejects a PAX path below a file before workspace upload', async () => {
    const session = await new DaytonaSandboxClient().create();
    const archive = makeTarArchive([
      { name: 'nested' },
      {
        name: 'pax',
        type: 'x',
        content: makePaxRecord('path', './nested/file.txt'),
      },
      { name: 'fallback.txt' },
    ]);
    uploadFileMock.mockClear();
    executeCommandMock.mockClear();

    await expect(session.hydrateWorkspace(archive)).rejects.toMatchObject({
      code: 'archive_error',
      details: {
        member: './nested/file.txt',
        reason: 'archive path descends through non-directory: nested',
      },
    });
    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalled();
  });

  test('rejects unsupported core create options instead of ignoring them', async () => {
    const client = new DaytonaSandboxClient();

    await expect(
      client.create({
        manifest: new Manifest(),
        snapshot: { type: 'remote' },
      }),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
    expect(createMock).not.toHaveBeenCalled();
  });

  test('creates a sandbox, remaps the default root, and executes commands', async () => {
    const client = new DaytonaSandboxClient();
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
    const output = await session.execCommand({ cmd: 'ls' });

    expect(daytonaConstructorMock).toHaveBeenCalledWith({
      useDeprecatedPolling: true,
    });
    expect(session.state.manifest.root).toBe('/home/daytona/workspace');
    expect(executeCommandMock).toHaveBeenNthCalledWith(
      1,
      "mkdir -p -- '/home/daytona/workspace'",
      '/',
      {},
    );
    expect(uploadFileMock).toHaveBeenCalledWith(
      Buffer.from('# Hello\n'),
      '/home/daytona/workspace/README.md',
    );
    expect(executeCommandMock).toHaveBeenCalledWith(
      'ls',
      '/home/daytona/workspace',
      {},
    );
    expect(output).toContain('README.md');
  });

  test('passes filesystem runAs through remote shell operations', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());
    executeCommandMock.mockClear();

    expect(() => session.createEditor('root')).not.toThrow();
    await expect(session.pathExists('README.md', 'root')).resolves.toBe(true);
    await expect(session.directoryExists('.', 'root')).resolves.toBe(true);

    for (const [command] of executeCommandMock.mock.calls) {
      expect(command).not.toContain('sh -lc');
    }
    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes("target_user='root'"),
      ),
    ).toBe(true);
  });

  test.each([undefined, 'root'])(
    'preserves Daytona provider identity for failed path probes with runAs=%s',
    async (runAs) => {
      const client = new DaytonaSandboxClient();
      const session = await client.create(new Manifest());
      const originalImplementation = executeCommandMock.getMockImplementation();
      executeCommandMock.mockImplementation(async (command, ...args) => {
        if (String(command).includes('test -e ')) {
          return {
            exitCode: 1,
            result: 'Permission denied',
            artifacts: { stdout: 'Permission denied' },
          };
        }
        return await originalImplementation?.(command, ...args);
      });

      await expect(session.pathExists('blocked', runAs)).rejects.toMatchObject({
        code: 'provider_error',
        details: {
          provider: 'daytona',
          path: '/home/daytona/workspace/blocked',
          status: 1,
        },
      });
    },
  );

  test('cleans up when workspace root preparation fails', async () => {
    executeCommandMock.mockResolvedValueOnce({
      exitCode: 1,
      result: 'mkdir failed',
      artifacts: { stdout: 'mkdir failed' },
    });
    const client = new DaytonaSandboxClient();

    await expect(client.create(new Manifest())).rejects.toThrow(
      /failed to prepare the workspace root/,
    );

    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('rejects unsupported manifest metadata after remapping the default root', async () => {
    const client = new DaytonaSandboxClient();

    await expect(
      client.create(
        new Manifest({
          extraPathGrants: [{ path: '/tmp/data' }],
        }),
      ),
    ).rejects.toThrow(/does not support extra path grants yet/);
    expect(createMock).not.toHaveBeenCalled();
  });

  test('remaps default manifest roots when applying manifests to sessions', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());
    uploadFileMock.mockClear();

    await session.applyManifest(
      new Manifest({
        entries: {
          'next.txt': {
            type: 'file',
            content: 'next\n',
          },
        },
      }),
    );

    expect(uploadFileMock).toHaveBeenCalledWith(
      Buffer.from('next\n'),
      '/home/daytona/workspace/next.txt',
    );
    expect(session.state.manifest.root).toBe('/home/daytona/workspace');
    expect(session.state.manifest.entries).toHaveProperty('next.txt');
  });

  test('rejects applyManifest roots that differ from the session root', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());
    uploadFileMock.mockClear();

    await expect(
      session.applyManifest(
        new Manifest({
          root: '/tmp',
          entries: {
            'outside.txt': {
              type: 'file',
              content: 'outside\n',
            },
          },
        }),
      ),
    ).rejects.toThrow(/different root than the active session/);

    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(session.state.manifest.root).toBe('/home/daytona/workspace');
    expect(session.state.manifest.entries).not.toHaveProperty('outside.txt');
  });

  test('does not pass yield_time_ms as the provider command timeout', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());

    await session.execCommand({ cmd: 'sleep 30', yieldTimeMs: 10_000 });

    expect(executeCommandMock).toHaveBeenLastCalledWith(
      'sleep 30',
      '/home/daytona/workspace',
      {},
    );
  });

  test('uses remote shell file operations for editor reads and writes', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());
    executeCommandMock.mockClear();
    downloadFileMock.mockClear();
    uploadFileMock.mockClear();

    executeCommandMock.mockImplementation(async (command: string) => {
      if (command.includes('resolve-workspace-path.sh')) {
        return {
          exitCode: 0,
          result: '/home/daytona/workspace/link.txt\n',
          artifacts: { stdout: '/home/daytona/workspace/link.txt\n' },
        };
      }

      if (command.includes('base64 <&3')) {
        const stdout = Buffer.from('# Hello\n', 'utf8').toString('base64');
        return {
          exitCode: 0,
          result: stdout,
          artifacts: { stdout },
        };
      }

      return {
        exitCode: 0,
        result: '',
        artifacts: { stdout: '' },
      };
    });

    await session.createEditor().updateFile({
      type: 'update_file',
      path: 'link.txt',
      diff: '-# Hello\n+# Safe\n',
    });

    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes('/proc/$$/fd/3'),
      ),
    ).toBe(true);
    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes('mktemp "$resolved_parent'),
      ),
    ).toBe(true);
    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes('if [ -d "$target" ]'),
      ),
    ).toBe(true);
    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes('mv -f -- "$tmp" "$target"'),
      ),
    ).toBe(true);
    expect(downloadFileMock).not.toHaveBeenCalled();
    expect(uploadFileMock).not.toHaveBeenCalled();
  });

  test('uses remote shell directory creation for nested editor writes', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());
    executeCommandMock.mockClear();
    createFolderMock.mockClear();
    uploadFileMock.mockClear();

    executeCommandMock.mockImplementation(async (command: string) => {
      if (command.includes('test -e ')) {
        return {
          exitCode: 1,
          result: '',
          artifacts: { stdout: '' },
        };
      }
      const resolvedPath = resolvedRemotePathFromValidationCommand(command);
      if (resolvedPath) {
        return {
          exitCode: 0,
          result: `${resolvedPath}\n`,
          artifacts: { stdout: `${resolvedPath}\n` },
        };
      }

      return {
        exitCode: 0,
        result: '',
        artifacts: { stdout: '' },
      };
    });

    await session.createEditor().createFile({
      type: 'create_file',
      path: 'nested/new.txt',
      diff: '+hello',
    });

    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes('mkdir -p -- "$resolved_path"'),
      ),
    ).toBe(true);
    expect(createFolderMock).not.toHaveBeenCalled();
    expect(uploadFileMock).not.toHaveBeenCalled();
  });

  test('uses remote shell file operation for image reads', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());
    const pngBytes = Buffer.from(ONE_BY_ONE_PNG);
    executeCommandMock.mockClear();
    downloadFileMock.mockClear();

    executeCommandMock.mockImplementation(async (command: string) => {
      if (command.includes('base64 <&3')) {
        const stdout = pngBytes.toString('base64');
        return {
          exitCode: 0,
          result: stdout,
          artifacts: { stdout },
        };
      }

      return {
        exitCode: 0,
        result: '',
        artifacts: { stdout: '' },
      };
    });

    const image = await session.viewImage({ path: 'image.png' });

    const readCommand = executeCommandMock.mock.calls
      .map(([command]) => String(command))
      .find((command) => command.includes('base64 <&3'));
    expect(readCommand).toContain('resolved=$(readlink -f -- "$path")');
    expect(readCommand).toContain('exec 3< "$resolved"');
    expect(readCommand).toContain('[ -f "$resolved" ]');
    expect(
      readCommand?.indexOf('resolved=$(readlink -f -- "$path")'),
    ).toBeLessThan(readCommand?.indexOf('exec 3< "$resolved"') ?? -1);
    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes('/proc/$$/fd/3'),
      ),
    ).toBe(true);
    expect(downloadFileMock).not.toHaveBeenCalled();
    if (
      !image.image ||
      typeof image.image !== 'object' ||
      !('mediaType' in image.image)
    ) {
      throw new Error('Expected viewImage to return inline image data.');
    }
    expect(image.image.mediaType).toBe('image/png');
  });

  test('reuses resolved manifest environment values during create', async () => {
    let tokenVersion = 0;
    const resolveToken = vi.fn(async () => `token-${++tokenVersion}`);
    const client = new DaytonaSandboxClient({
      env: {
        CLIENT_ENV: 'client',
      },
    });

    const session = await client.create(
      new Manifest({
        environment: {
          TOKEN: {
            value: 'placeholder',
            resolve: resolveToken,
          },
        },
      }),
    );

    expect(resolveToken).toHaveBeenCalledOnce();
    expect(createMock.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        envVars: {
          CLIENT_ENV: 'client',
          TOKEN: 'token-1',
        },
      }),
    );
    expect(session.state.environment).toEqual({
      CLIENT_ENV: 'client',
      TOKEN: 'token-1',
    });
  });

  test('maps sandboxSnapshotName to the Daytona snapshot create field', async () => {
    const client = new DaytonaSandboxClient({
      image: 'node:22',
      resources: { cpu: 2 },
      sandboxSnapshotName: 'snapshot-test',
    });

    await client.create(new Manifest());

    const createParams = createMock.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(createParams).toEqual(
      expect.objectContaining({
        snapshot: 'snapshot-test',
      }),
    );
    expect(createParams).not.toHaveProperty('sandboxSnapshotName');
    expect(createParams).not.toHaveProperty('image');
    expect(createParams).not.toHaveProperty('resources');
  });

  test('rejects PTY execution when the SDK PTY API is unavailable', async () => {
    createMock.mockResolvedValueOnce({
      id: 'daytona-test',
      start: startMock,
      stop: stopMock,
      delete: deleteMock,
      fs: {
        createFolder: createFolderMock,
        uploadFile: uploadFileMock,
        downloadFile: downloadFileMock,
        deleteFile: deleteFileMock,
      },
      process: {
        executeCommand: executeCommandMock,
      },
      getSignedPreviewUrl: getSignedPreviewUrlMock,
    });
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());

    await expect(
      session.execCommand({ cmd: 'sh', tty: true }),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
  });

  test('supports PTY execution and stdin through the Daytona SDK', async () => {
    let onData!: (data: Uint8Array | string) => void;
    let finishWait!: (result: { exitCode: number }) => void;
    createPtyMock.mockImplementationOnce(
      async (options: Record<string, unknown>) => {
        onData = options.onData as (data: Uint8Array | string) => void;
        return {
          sessionId: options.id,
          waitForConnection: async () => {},
          sendInput: async (data: string | Uint8Array) => {
            onData(
              typeof data === 'string' ? data : new TextDecoder().decode(data),
            );
          },
          wait: async () =>
            await new Promise<{ exitCode: number }>((resolve) => {
              finishWait = resolve;
            }),
          kill: async () => {},
          disconnect: async () => {},
        };
      },
    );
    const client = new DaytonaSandboxClient();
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
    expect(createPtyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/home/daytona/workspace',
        envs: {},
        cols: 80,
        rows: 24,
      }),
    );
    expect(started).toContain('Process running with session ID');
  });

  test('rejects PTY handles without wait support', async () => {
    const killMock = vi.fn();
    const disconnectMock = vi.fn();
    createPtyMock.mockResolvedValueOnce({
      sendInput: async () => {},
      kill: killMock,
      disconnect: disconnectMock,
    });
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());

    await expect(
      session.execCommand({ cmd: 'sh', tty: true }),
    ).rejects.toMatchObject({
      details: {
        provider: 'daytona',
        feature: 'tty.wait',
      },
    });

    expect(killMock).toHaveBeenCalledOnce();
    expect(disconnectMock).toHaveBeenCalledOnce();
  });

  test('does not kill a PTY when creation returns no handle', async () => {
    const failure = new Error('create failed');
    createPtyMock.mockRejectedValueOnce(failure);
    const session = await new DaytonaSandboxClient().create(new Manifest());
    await expect(session.execCommand({ cmd: 'sh', tty: true })).rejects.toBe(
      failure,
    );
    await session.close();
    expect(killPtySessionMock).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'settles failed PTY connection cleanup before rejecting (fallback kill: %s)',
    async (fallbackKill) => {
      const failure = new Error('connection failed');
      let finishKill!: () => void;
      let finishDisconnect!: () => void;
      const kill = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishKill = resolve;
          }),
      );
      const disconnect = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishDisconnect = resolve;
          }),
      );
      // Provider handles are doubled to control cleanup completion ordering.
      createPtyMock.mockResolvedValueOnce({
        sessionId: 'failed-connection',
        waitForConnection: async () => {
          throw failure;
        },
        ...(fallbackKill ? {} : { kill }),
        disconnect,
      });
      if (fallbackKill) killPtySessionMock.mockImplementation(kill);
      const client = new DaytonaSandboxClient();
      const session = await client.create(new Manifest());
      let settled = false;
      const result = session
        .execCommand({ cmd: 'sh', tty: true })
        .catch((error) => {
          settled = true;
          return error;
        });
      await vi.waitFor(() => expect(kill).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
      finishKill();
      await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
      finishDisconnect();
      expect(await result).toBe(failure);
      if (fallbackKill) expect(kill).toHaveBeenCalledWith('failed-connection');
      await session.close();
      expect(kill).toHaveBeenCalledOnce();
      expect(disconnect).toHaveBeenCalledOnce();
    },
  );

  test('preserves the PTY connection error when kill and disconnect fail', async () => {
    const failure = new Error('connection failed');
    const kill = vi.fn(async () => {
      throw new Error('kill failed');
    });
    const disconnect = vi.fn(async () => {
      throw new Error('disconnect failed');
    });
    createPtyMock.mockResolvedValueOnce({
      waitForConnection: async () => {
        throw failure;
      },
      kill,
      disconnect,
    });
    const session = await new DaytonaSandboxClient().create(new Manifest());
    await expect(session.execCommand({ cmd: 'sh', tty: true })).rejects.toBe(
      failure,
    );
    expect(kill).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    await session.close();
    expect(kill).toHaveBeenCalledOnce();
  });

  test('registers PTY handles before sending the initial command', async () => {
    const killMock = vi.fn();
    const disconnectMock = vi.fn();
    createPtyMock.mockResolvedValueOnce({
      waitForConnection: async () => {},
      sendInput: async () => {
        throw new Error('stdin failed');
      },
      wait: async () => await new Promise(() => {}),
      kill: killMock,
      disconnect: disconnectMock,
    });
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());

    await expect(session.execCommand({ cmd: 'sh', tty: true })).rejects.toThrow(
      'stdin failed',
    );
    await session.close();

    expect(killMock).toHaveBeenCalledOnce();
    expect(disconnectMock).toHaveBeenCalledOnce();
  });

  test('serializes runtime env overrides for session resume', async () => {
    const client = new DaytonaSandboxClient({
      env: { API_KEY: 'client-secret' },
    });
    const session = await client.create(
      new Manifest({
        environment: {
          SAFE: 'manifest',
        },
      }),
    );

    const serialized = await client.serializeSessionState(session.state);
    const restored = await client.deserializeSessionState(serialized);

    expect(serialized.environment).toEqual({
      API_KEY: 'client-secret',
      SAFE: 'manifest',
    });
    expect(restored.environment).toEqual({
      SAFE: 'manifest',
      API_KEY: 'client-secret',
    });
  });

  test('stops on close when pauseOnExit is enabled and resumes by id', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      pauseOnExit: true,
    });

    await session.close();
    await client.resume(session.state);

    expect(stopMock).toHaveBeenCalledOnce();
    expect(getMock).toHaveBeenCalledWith('daytona-test');
    expect(startMock).toHaveBeenCalledOnce();
    expect(executeCommandMock).toHaveBeenLastCalledWith(
      "mkdir -p -- '/home/daytona/workspace'",
      '/',
      {},
    );
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('starts sandboxes during resume even when pauseOnExit is false', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      autoStopInterval: 10,
    });

    await client.resume(session.state);

    expect(getMock).toHaveBeenCalledWith('daytona-test');
    expect(startMock).toHaveBeenCalledOnce();
  });

  test('rejects raw credentialed resume state before provider calls', async () => {
    const client = new DaytonaSandboxClient();

    await expect(
      client.resume({
        manifest: new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'agent-logs',
              accessKeyId: 'access-key',
              secretAccessKey: 'secret-key',
              mountPath: 'mounted/logs',
              mountStrategy: new DaytonaCloudBucketMountStrategy(),
            },
          },
        }),
        environment: {},
        sandboxId: 'daytona-test',
        pauseOnExit: true,
      } as never),
    ).rejects.toBeInstanceOf(SandboxMountError);

    expect(getMock).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();
  });

  test('requires broad acknowledgement for ambient credentials shadowed by inline credentials', async () => {
    const client = new DaytonaSandboxClient({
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
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('data');

    await expect(client.create(manifest)).rejects.toThrow(
      /broad credential authority/iu,
    );
    await expect(
      new DaytonaSandboxClient({
        env: {
          GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/gcp.json',
        },
      }).create(
        new Manifest({
          entries: {
            data: {
              type: 'gcs_mount',
              bucket: 'agent-logs',
              accessToken: 'inline-access-token',
              mountStrategy: new DaytonaCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('data'),
      ),
    ).rejects.toThrow(/broad credential authority/iu);
    await expect(
      new DaytonaSandboxClient({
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

  test('keeps the sandbox usable after dynamic mount validation rejects', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());

    await expect(
      session.applyManifest(
        new Manifest({
          entries: {
            remote: {
              type: 's3_mount',
              bucket: 'private',
              mountStrategy: new DaytonaCloudBucketMountStrategy(),
            },
          },
          environment: {
            AWS_ACCESS_KEY_ID: 'ambient-key',
            AWS_SECRET_ACCESS_KEY: 'ambient-secret',
          },
        }),
      ),
    ).rejects.toThrow(/model-controlled sandbox/u);
    await expect(
      session.materializeEntry({
        path: 'other',
        entry: {
          type: 's3_mount',
          bucket: 'private',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      }),
    ).rejects.toThrow(/model-controlled sandbox/u);

    expect(deleteMock).not.toHaveBeenCalled();
    await expect(session.execCommand({ cmd: 'pwd' })).resolves.toContain(
      'Process exited with code 0',
    );
  });

  test('enforces mount-scoped Box credentials through the provider client', async () => {
    const client = new DaytonaSandboxClient();
    const manifest = new Manifest({
      entries: {
        box: boxMount({
          path: '/Shared/Docs',
          clientId: 'box-client-id',
          clientSecret: 'BOX_CLIENT_SECRET_SENTINEL',
          accessToken: 'BOX_ACCESS_TOKEN_SENTINEL',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        }),
      },
    });

    await expect(client.create(manifest)).rejects.toThrow(
      /Mount-scoped credentials/u,
    );
    expect(createMock).not.toHaveBeenCalled();

    await client.create(
      manifest.withInContainerMountCredentialExposureAcknowledged('box'),
    );

    const commandText = executeCommandMock.mock.calls
      .map(([command]) => String(command))
      .join('\n');
    const uploadedText = uploadFileMock.mock.calls
      .map(([content]) =>
        Buffer.isBuffer(content) ? content.toString('utf8') : String(content),
      )
      .join('\n');
    expect(commandText).toContain("'rclone' 'mount'");
    expect(commandText).toMatch(/rm -f -- '\/tmp\/openai-agents-.*\.conf'/u);
    expect(commandText).not.toContain('BOX_CLIENT_SECRET_SENTINEL');
    expect(commandText).not.toContain('BOX_ACCESS_TOKEN_SENTINEL');
    expect(uploadedText).toContain(
      'client_secret = BOX_CLIENT_SECRET_SENTINEL',
    );
    expect(uploadedText).toContain('access_token = BOX_ACCESS_TOKEN_SENTINEL');
  });

  test('requires broad acknowledgement for a Box credential file', async () => {
    const client = new DaytonaSandboxClient();
    const manifest = new Manifest({
      entries: {
        box: boxMount({
          path: '/Shared/Docs',
          boxConfigFile: '/run/secrets/BOX_CONFIG_PATH_SENTINEL.json',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        }),
      },
    }).withInContainerMountCredentialExposureAcknowledged('box');

    let error: unknown;
    try {
      await client.create(manifest);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SandboxMountError);
    expect((error as Error).message).toMatch(/Broad credential authority/u);
    expect(JSON.stringify(error)).not.toContain('BOX_CONFIG_PATH_SENTINEL');
    expect(createMock).not.toHaveBeenCalled();

    await client.create(
      manifest.withInContainerMountBroadCredentialExposureAcknowledged('box'),
    );
    const commandText = executeCommandMock.mock.calls
      .map(([command]) => String(command))
      .join('\n');
    expect(commandText).toContain("'rclone' 'mount'");
    expect(commandText).toMatch(/rm -f -- '\/tmp\/openai-agents-.*\.conf'/u);
  });

  test('rejects active mount replacement without deleting the sandbox', async () => {
    const client = new DaytonaSandboxClient();
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'original',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
    });
    const session = await client.create(manifest);
    deleteMock.mockClear();

    await expect(
      session.materializeEntry({
        path: 'data',
        entry: {
          type: 's3_mount',
          bucket: 'replacement',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      }),
    ).rejects.toThrow(/cannot be removed or replaced.*data/u);

    expect(deleteMock).not.toHaveBeenCalled();
    await expect(session.execCommand({ cmd: 'pwd' })).resolves.toContain(
      'Process exited with code 0',
    );
  });

  test('rejects serialization during direct initial materialization', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());
    const uploadStarted = deferred<void>();
    const uploadGate = deferred<void>();
    uploadFileMock.mockImplementationOnce(async () => {
      uploadStarted.resolve();
      await uploadGate.promise;
    });

    const materializing = session.materializeInitialManifest(
      new Manifest({
        root: session.state.manifest.root,
        entries: {
          'direct.txt': { type: 'file', content: 'direct' },
        },
      }),
    );
    await uploadStarted.promise;

    await expect(client.serializeSessionState(session.state)).rejects.toThrow(
      /cannot be inspected while a manifest mutation is in progress/u,
    );

    uploadGate.resolve();
    await materializing;
  });

  test('rejects direct rematerialization after mount environment authority changes', async () => {
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'private',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
      environment: {
        AWS_ACCESS_KEY_ID: 'original-access',
        AWS_SECRET_ACCESS_KEY: 'original-secret',
      },
    }).withInContainerMountBroadCredentialExposureAcknowledged('data');
    const client = new DaytonaSandboxClient();
    const session = await client.create(manifest);
    executeCommandMock.mockClear();
    session.state.environment.AWS_ACCESS_KEY_ID = 'mutated-access';

    await expect(session.rematerializeMountEntries()).rejects.toThrow(
      /environment authority does not match the active session/u,
    );

    expect(executeCommandMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('replaces the recorded effective path and refreshes live authority', async () => {
    const originalPath = '/home/daytona/workspace/mounted/logs';
    const redirectedPath = '/home/daytona/workspace/redirected/logs';
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'private',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountPath: 'mounted/logs',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged(
      'mounted/logs',
      'redirected/logs',
    );
    const client = new DaytonaSandboxClient();
    const session = await client.create(manifest);
    const defaultExecute = executeCommandMock.getMockImplementation()!;
    executeCommandMock.mockClear();
    executeCommandMock.mockImplementation(async (command, ...args) => {
      if (resolvedRemotePathFromValidationCommand(String(command))) {
        return {
          exitCode: 0,
          result: `${redirectedPath}\n`,
          artifacts: { stdout: `${redirectedPath}\n` },
        };
      }
      return await defaultExecute(command, ...args);
    });

    await session.rematerializeMountEntries();

    const commands = executeCommandMock.mock.calls.map(([command]) =>
      String(command),
    );
    expect(
      commands.some(
        (command) =>
          command.includes('fusermount3 -u') && command.includes(originalPath),
      ),
    ).toBe(true);
    expect(
      commands.some(
        (command) =>
          command.includes("'rclone' 'mount'") &&
          command.includes(redirectedPath),
      ),
    ).toBe(true);

    const trustedWithoutRedirect = new Manifest({
      root: session.state.manifest.root,
      entries: structuredClone(session.state.manifest.entries),
    }).withInContainerMountCredentialExposureAcknowledged('mounted/logs');
    expect(
      liveMountCredentialAuthorityMatches(
        session.state.manifest,
        trustedWithoutRedirect,
      ),
    ).toBe(false);
  });

  test('records the effective mount path during initial materialization', async () => {
    const originalPath = '/home/daytona/workspace/mounted/logs';
    const redirectedPath = '/home/daytona/workspace/redirected/logs';
    const defaultExecute = executeCommandMock.getMockImplementation()!;
    executeCommandMock.mockImplementation(async (command, ...args) => {
      if (
        resolvedRemotePathFromValidationCommand(String(command)) ===
        originalPath
      ) {
        return {
          exitCode: 0,
          result: `${redirectedPath}\n`,
          artifacts: { stdout: `${redirectedPath}\n` },
        };
      }
      return await defaultExecute(command, ...args);
    });
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'private',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountPath: 'mounted/logs',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged(
      'mounted/logs',
      'redirected/logs',
    );
    const client = new DaytonaSandboxClient();
    const session = await client.create(manifest);
    const trustedWithoutRedirect = new Manifest({
      root: session.state.manifest.root,
      entries: structuredClone(session.state.manifest.entries),
    }).withInContainerMountCredentialExposureAcknowledged('mounted/logs');

    expect(
      liveMountCredentialAuthorityMatches(
        session.state.manifest,
        trustedWithoutRedirect,
      ),
    ).toBe(false);
    await session.close();

    const created = vi.spyOn(client, 'create');
    const archive = makeTarArchive([{ name: 'redirected/logs/file' }]);
    const agent = new SandboxAgent({
      name: 'DaytonaWorker',
      defaultManifest: manifest,
      model: new ScriptedModel([[assistantMessage('done')]]),
      instructions: async () => {
        const active = await created.mock.results[0]!.value;
        downloadFileMock.mockResolvedValueOnce(archive);
        await expect(active.persistWorkspace()).rejects.toThrow(
          /overlaps protected/,
        );
        await expect(active.hydrateWorkspace(archive)).rejects.toThrow(
          /overlaps protected/,
        );
        return 'Finish';
      },
    });
    const result = await new Runner({ tracingDisabled: true }).run(
      agent,
      'Hello',
      {
        sandbox: { client },
      },
    );
    expect(result.finalOutput).toBe('done');
    expect(created).toHaveBeenCalledOnce();
  });

  test('protects the active destination if a later replacement lookup fails', async () => {
    const root = '/home/daytona/workspace';
    const mount = () => ({
      type: 's3_mount' as const,
      bucket: 'private',
      mountStrategy: new DaytonaCloudBucketMountStrategy(),
    });
    const manifest = new Manifest({
      entries: { first: mount(), second: mount() },
    }).withInContainerMountCredentialExposureAcknowledged(
      'first',
      'second',
      'active',
      'replacement',
    );
    const execute = executeCommandMock.getMockImplementation()!;
    let replacing = false;
    executeCommandMock.mockImplementation(async (command, ...args) => {
      const path = resolvedRemotePathFromValidationCommand(String(command));
      if (path === `${root}/first`) {
        const stdout = `${root}/${replacing ? 'replacement' : 'active'}
`;
        return { exitCode: 0, result: stdout, artifacts: { stdout } };
      }
      if (replacing && path === `${root}/second`)
        throw new Error('lookup failed');
      return execute(command, ...args);
    });
    const session = await new DaytonaSandboxClient().create(manifest);
    replacing = true;
    await expect(session.rematerializeMountEntries()).rejects.toThrow();
    const archive = makeTarArchive([{ name: 'active/file' }]);
    downloadFileMock.mockResolvedValueOnce(archive);
    await expect(session.persistWorkspace()).rejects.toThrow(
      /overlaps protected/,
    );
    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
      /overlaps protected/,
    );
    await session.hydrateWorkspace(
      makeTarArchive([{ name: 'replacement/file' }]),
    );
    await session.close();
  });

  test('tombstones rematerialization when an active mount cannot unmount', async () => {
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'private',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('data');
    const client = new DaytonaSandboxClient();
    const session = await client.create(manifest);
    const defaultExecute = executeCommandMock.getMockImplementation()!;
    executeCommandMock.mockClear();
    executeCommandMock.mockImplementation(async (command, ...args) => {
      if (String(command).includes('fusermount3 -u')) {
        throw new Error('unmount transport failed');
      }
      return await defaultExecute(command, ...args);
    });

    await expect(session.rematerializeMountEntries()).rejects.toThrow(
      /failed while trying to unmount cloud bucket/u,
    );

    const commands = executeCommandMock.mock.calls.map(([command]) =>
      String(command),
    );
    expect(
      commands.some((command) => command.includes("'rclone' 'mount'")),
    ).toBe(false);
    expect(deleteMock).toHaveBeenCalledOnce();
    await expect(client.serializeSessionState(session.state)).rejects.toThrow(
      /privileged manifest transition failed/u,
    );
    await expect(session.execCommand({ cmd: 'true' })).rejects.toThrow(
      /privileged manifest transition failed/u,
    );
  });

  test('tombstones rematerialization when detach commands return failure', async () => {
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'private',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('data');
    const client = new DaytonaSandboxClient();
    const session = await client.create(manifest);
    const defaultExecute = executeCommandMock.getMockImplementation()!;
    executeCommandMock.mockClear();
    executeCommandMock.mockImplementation(async (command, ...args) => {
      if (String(command).includes('fusermount3 -u')) {
        return { exitCode: 32, result: '', artifacts: { stdout: '' } };
      }
      return await defaultExecute(command, ...args);
    });

    await expect(session.rematerializeMountEntries()).rejects.toThrow(
      /failed while trying to unmount cloud bucket/u,
    );

    const commands = executeCommandMock.mock.calls.map(([command]) =>
      String(command),
    );
    expect(
      commands.some((command) => command.includes("'rclone' 'mount'")),
    ).toBe(false);
    expect(deleteMock).toHaveBeenCalledOnce();
    await expect(client.serializeSessionState(session.state)).rejects.toThrow(
      /privileged manifest transition failed/u,
    );
  });

  test('tombstones direct rematerialization after a partial mount failure', async () => {
    let manifest = new Manifest({
      entries: {
        first: {
          type: 's3_mount',
          bucket: 'first',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
        second: {
          type: 's3_mount',
          bucket: 'second',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
    });
    manifest = manifest
      .withInContainerMountCredentialExposureAcknowledged('first')
      .withInContainerMountCredentialExposureAcknowledged('second');
    const client = new DaytonaSandboxClient();
    const session = await client.create(manifest);
    const defaultExecute = executeCommandMock.getMockImplementation();
    let mountAttempts = 0;
    executeCommandMock.mockImplementation(async (command, ...args) => {
      if (String(command).includes("'rclone' 'mount'")) {
        mountAttempts += 1;
        if (mountAttempts === 2) {
          return {
            exitCode: 1,
            result: 'mount failed',
            artifacts: { stdout: '', stderr: 'mount failed' },
          };
        }
      }
      return await defaultExecute!(command, ...args);
    });
    deleteMock.mockRejectedValueOnce(new Error('delete failed'));

    await expect(session.rematerializeMountEntries()).rejects.toThrow();
    await expect(client.serializeSessionState(session.state)).rejects.toThrow(
      /privileged manifest transition failed/u,
    );
    await expect(session.execCommand({ cmd: 'true' })).rejects.toThrow(
      /privileged manifest transition failed/u,
    );
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test.each([
    ['relative', 'data'],
    ['absolute', '/home/daytona/workspace/data'],
  ])(
    'records dynamic mount authority using the resolved root for %s paths',
    async (_pathKind, path) => {
      const client = new DaytonaSandboxClient();
      const baseManifest =
        new Manifest().withInContainerMountCredentialExposureAcknowledged(
          'mounted/logs',
        );
      const session = await client.create(baseManifest);
      const entry = {
        type: 's3_mount' as const,
        bucket: 'agent-logs',
        accessKeyId: 'access-key',
        secretAccessKey: 'secret-key',
        mountPath: 'mounted/logs',
        mountStrategy: new DaytonaCloudBucketMountStrategy(),
      };

      await expect(
        session.materializeEntry({ path, entry }),
      ).resolves.toBeUndefined();

      const trustedManifest = new Manifest({
        entries: { data: entry },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/logs');
      await expect(
        client.canReusePreservedOwnedSession(session.state, {
          trustedManifest,
        }),
      ).resolves.toBe(true);
      expect(session.state.manifest.root).toBe('/home/daytona/workspace');
      expect(session.state.manifest.entries).toHaveProperty('data');
    },
  );

  test('rejects auto-stopped resume state containing cloud mounts', async () => {
    const client = new DaytonaSandboxClient();
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'agent-logs',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountPath: 'mounted/logs',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('mounted/logs');
    const session = await client.create(manifest, {
      autoStopInterval: 10,
    });
    executeCommandMock.mockClear();

    await expect(client.resume(session.state)).rejects.toBeInstanceOf(
      SandboxMountError,
    );

    expect(startMock).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalled();
  });

  test.each(['apiKey', 'apiUrl'] as const)(
    'rejects an empty stored %s before selecting ambient defaults',
    async (field) => {
      const original = new DaytonaSandboxClient();
      const session = await original.create(new Manifest());
      const client = new DaytonaSandboxClient({
        apiUrl: 'https://private.example.test',
        apiKey: 'private-key',
      });
      const restored = await client.deserializeSessionState({
        ...(await original.serializeSessionState(session.state)),
        [field]: '',
      });
      daytonaConstructorMock.mockClear();
      await expect(client.resume(restored)).rejects.toThrow(field);
      expect(daytonaConstructorMock).not.toHaveBeenCalled();
    },
  );

  describe('restoring a Daytona account through the runner', () => {
    const account = {
      apiUrl: 'https://saved.example.test',
      apiKey: 'saved-key',
    };

    async function resume(
      options: DaytonaSandboxClientOptions,
      defaults?: DaytonaSandboxClientOptions,
    ) {
      const client = new DaytonaSandboxClient(defaults);
      const sessionState = await client.deserializeSessionState({
        ...account,
        sandboxId: 'daytona-test',
        manifest: { root: '/home/daytona/workspace', entries: {} },
      });
      const agent = new SandboxAgent({
        name: 'DaytonaWorker',
        defaultManifest: new Manifest(),
        model: new ScriptedModel([[assistantMessage('done')]]),
      });
      return new Runner({ tracingDisabled: true }).run(agent, 'Hello', {
        sandbox: { client, sessionState, options },
      });
    }

    test('uses matching per-run credentials with the current environment', async () => {
      const result = await resume({
        ...account,
        env: { TOKEN: 'current-token' },
      });
      expect(result.finalOutput).toBe('done');
      expect(daytonaConstructorMock).toHaveBeenCalledWith(
        expect.objectContaining(account),
      );
      expect(getMock).toHaveBeenCalledWith('daytona-test');
    });

    test('overrides the default key and inherits the configured endpoint', async () => {
      await resume(
        { apiKey: account.apiKey },
        { ...account, apiKey: 'default-key' },
      );
      expect(daytonaConstructorMock).toHaveBeenCalledWith(
        expect.objectContaining(account),
      );
    });

    test.each(['apiUrl', 'apiKey'] as const)(
      'rejects a conflicting per-run %s before provider access',
      async (field) => {
        const override =
          field === 'apiUrl' ? 'https://other.example.test' : 'other-key';
        await expect(resume({ ...account, [field]: override })).rejects.toThrow(
          field,
        );
        expect(daytonaConstructorMock).not.toHaveBeenCalled();
      },
    );
  });

  test('never sends current credentials to an endpoint restored without its key', async () => {
    const original = new DaytonaSandboxClient({
      apiUrl: 'https://former.example.test',
    });
    const session = await original.create(new Manifest());
    const current = new DaytonaSandboxClient({
      apiUrl: 'https://current.example.test',
      apiKey: 'current-key',
    });
    const restored = await current.deserializeSessionState(
      await original.serializeSessionState(session.state),
    );
    daytonaConstructorMock.mockClear();
    await expect(current.resume(restored)).rejects.toThrow(/apiUrl/);
    expect(daytonaConstructorMock).not.toHaveBeenCalled();
  });

  test.each([
    'https://former.example.test',
    'https://current.example.test',
    undefined,
  ])(
    'does not send current environment values to a saved account at %s',
    async (apiUrl) => {
      const original = new DaytonaSandboxClient({
        apiUrl,
        apiKey: 'saved-key',
      });
      const session = await original.create(new Manifest());
      const current = new DaytonaSandboxClient({
        apiUrl: 'https://current.example.test',
        apiKey: 'current-key',
        env: { TOKEN: 'current-token' },
      });
      const restored = await current.deserializeSessionState(
        await original.serializeSessionState(session.state),
      );
      expect(restored.environment).toMatchObject({ TOKEN: 'current-token' });
      daytonaConstructorMock.mockClear();
      createMock.mockClear();
      getMock.mockClear();
      await expect(current.resume(restored)).rejects.toThrow(/trusted api/);
      expect(daytonaConstructorMock).not.toHaveBeenCalled();
      expect(getMock).not.toHaveBeenCalled();
      expect(createMock).not.toHaveBeenCalled();
    },
  );

  test.each([
    { type: 'local_file', src: 'package.json' },
    { type: 'dir', children: { data: { type: 'local_dir', src: 'fixtures' } } },
  ])(
    'rejects a saved account with a host-backed $type before lookup',
    async (entry) => {
      const client = new DaytonaSandboxClient();
      const restored = await client.deserializeSessionState({
        sandboxId: 'missing',
        apiKey: 'saved-key',
        manifest: {
          root: '/home/daytona/workspace',
          entries: { sample: entry },
        },
      });
      getMock.mockRejectedValueOnce(new Error('sandbox missing'));

      await expect(client.resume(restored)).rejects.toThrow(/trusted apiKey/);
      expect(daytonaConstructorMock).not.toHaveBeenCalled();
      expect(uploadFileMock).not.toHaveBeenCalled();
    },
  );

  test('rejects a conflicting saved account even without runtime inputs', async () => {
    const client = new DaytonaSandboxClient({ apiKey: 'current-key' });
    const restored = await client.deserializeSessionState({
      sandboxId: 'existing',
      apiKey: 'saved-key',
      manifest: { root: '/home/daytona/workspace', entries: {} },
    });

    await expect(client.resume(restored)).rejects.toThrow(/trusted apiKey/);
    expect(daytonaConstructorMock).not.toHaveBeenCalled();
  });

  test('resumes an existing sandbox on the current account without reapplying a saved local file', async ({
    onTestFinished,
  }) => {
    const materialize = vi
      .spyOn(localSources, 'materializeLocalSourceManifest')
      .mockRejectedValue(new Error('Unexpected local file materialization'));
    onTestFinished(() => {
      materialize.mockRestore();
    });
    const client = new DaytonaSandboxClient({ apiKey: 'current-key' });
    const restored = await client.deserializeSessionState({
      sandboxId: 'daytona-test',
      manifest: {
        root: '/home/daytona/workspace',
        entries: { sample: { type: 'local_file', src: 'original.txt' } },
      },
    });

    const resumed = await client.resume(restored);

    expect(daytonaConstructorMock).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'current-key' }),
    );
    expect(getMock).toHaveBeenCalledWith('daytona-test');
    expect(startMock).toHaveBeenCalledOnce();
    expect(resumed.state.sandboxId).toBe('daytona-test');
    expect(resumed.state.manifest.entries.sample).toMatchObject({
      type: 'local_file',
      src: 'original.txt',
    });
    expect(createMock).not.toHaveBeenCalled();
    expect(materialize).not.toHaveBeenCalled();
    expect(uploadFileMock).not.toHaveBeenCalled();
  });

  test('requires a trusted manifest to recreate local files even on the current account', async () => {
    const client = new DaytonaSandboxClient({ apiKey: 'current-key' });
    const restored = await client.deserializeSessionState({
      sandboxId: 'missing',
      manifest: {
        root: '/home/daytona/workspace',
        entries: { sample: { type: 'local_file', src: 'package.json' } },
      },
    });
    getMock.mockRejectedValueOnce(new Error('sandbox missing'));

    await expect(client.resume(restored)).rejects.toThrow(/trusted manifest/);
    expect(getMock).toHaveBeenCalledWith('missing');
    expect(createMock).not.toHaveBeenCalled();
    expect(uploadFileMock).not.toHaveBeenCalled();
  });

  test.each(['override-key', undefined])(
    'retains the live client across pause with per-create key %s',
    async (apiKey) => {
      const client = new DaytonaSandboxClient({
        env: { TOKEN: 'client-value' },
      });
      const session = await client.create(new Manifest(), {
        apiUrl: 'https://override.example.test',
        apiKey,
        pauseOnExit: true,
      });
      await session.close();
      daytonaConstructorMock.mockClear();
      const resumed = await client.resume(session.state);
      expect(daytonaConstructorMock).not.toHaveBeenCalled();
      expect(resumed.state.sandboxId).toBe(session.state.sandboxId);
      daytonaConstructorMock.mockClear();
      await expect(client.resume({ ...session.state })).rejects.toThrow(
        /apiUrl/,
      );
      expect(daytonaConstructorMock).not.toHaveBeenCalled();
    },
  );

  test('persists create-time client auth options for serialized resume', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      apiKey: 'daytona-create-key',
      apiUrl: 'https://daytona.example.test',
      target: 'us',
      pauseOnExit: true,
    });
    const serialized = await client.serializeSessionState(session.state);
    const restoredClient = new DaytonaSandboxClient();
    const restored = await restoredClient.deserializeSessionState(serialized);
    daytonaConstructorMock.mockClear();

    await restoredClient.resume(restored);

    expect(serialized).toMatchObject({
      apiKey: 'daytona-create-key',
      apiUrl: 'https://daytona.example.test',
      target: 'us',
    });
    expect(restored).toMatchObject({
      apiKey: 'daytona-create-key',
      apiUrl: 'https://daytona.example.test',
      target: 'us',
    });
    expect(daytonaConstructorMock).toHaveBeenCalledWith({
      useDeprecatedPolling: true,
      apiKey: 'daytona-create-key',
      apiUrl: 'https://daytona.example.test',
      target: 'us',
    });
  });

  test('delete terminates even when pauseOnExit is enabled', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      pauseOnExit: true,
    });

    await session.delete();

    expect(stopMock).not.toHaveBeenCalled();
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('does not delete twice across shutdown and delete lifecycle hooks', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest());

    await session.shutdown();
    await session.delete();

    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('deletes after pause shutdown when delete lifecycle hook runs', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      pauseOnExit: true,
    });

    await session.shutdown();
    await session.delete();

    expect(stopMock).toHaveBeenCalledOnce();
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('retries delete while Daytona reports a state change in progress', async () => {
    vi.useFakeTimers();
    try {
      const client = new DaytonaSandboxClient();
      const session = await client.create(new Manifest());
      const stateChangeError = Object.assign(
        new Error('Sandbox state change in progress'),
        { statusCode: 409 },
      );
      deleteMock
        .mockRejectedValueOnce(stateChangeError)
        .mockResolvedValueOnce(undefined);

      const deletePromise = session.delete();
      await vi.advanceTimersByTimeAsync(1_000);
      await deletePromise;

      expect(deleteMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('recreates paused sandboxes when resume start reports missing sandbox', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      pauseOnExit: true,
    });
    createMock.mockClear();
    startMock.mockRejectedValueOnce(new Error('sandbox not found'));

    const recreated = await client.resume(session.state);

    expect(getMock).toHaveBeenCalledWith('daytona-test');
    expect(startMock).toHaveBeenCalledOnce();
    expect(createMock).toHaveBeenCalledOnce();
    expect(recreated.state.sandboxId).toBe('daytona-test');
  });

  test('preserves persisted environment when recreating resumed sandboxes', async () => {
    let tokenVersion = 0;
    const resolveToken = vi.fn(async () => `token-${++tokenVersion}`);
    const client = new DaytonaSandboxClient();
    const session = await client.create(
      new Manifest({
        environment: {
          TOKEN: {
            value: 'placeholder',
            resolve: resolveToken,
          },
        },
      }),
      { pauseOnExit: true },
    );
    createMock.mockClear();
    startMock.mockRejectedValueOnce(new Error('sandbox not found'));

    const recreated = await client.resume(session.state);

    expect(resolveToken).toHaveBeenCalledOnce();
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        envVars: {
          TOKEN: 'token-1',
        },
      }),
      undefined,
    );
    expect(recreated.state.environment).toEqual({
      TOKEN: 'token-1',
    });
  });

  test('recreates sandboxes when resume lookup reports missing sandbox', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      pauseOnExit: true,
    });
    createMock.mockClear();
    getMock.mockRejectedValueOnce(new Error('sandbox missing'));

    const recreated = await client.resume(session.state);

    expect(getMock).toHaveBeenCalledWith('daytona-test');
    expect(startMock).not.toHaveBeenCalled();
    expect(createMock).toHaveBeenCalledOnce();
    expect(recreated.state.sandboxId).toBe('daytona-test');
  });

  test('fails fast when resume lookup fails with a provider error', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      pauseOnExit: true,
    });
    createMock.mockClear();
    getMock.mockRejectedValueOnce(new Error('request timeout'));

    let thrown: unknown;
    try {
      await client.resume(session.state);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SandboxProviderError);
    expect((thrown as SandboxProviderError).details).toMatchObject({
      provider: 'daytona',
      operation: 'resume',
      sandboxId: 'daytona-test',
      cause: 'request timeout',
    });
    expect(startMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  test('fails fast when resume start fails with a provider error', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      pauseOnExit: true,
    });
    createMock.mockClear();
    startMock.mockRejectedValueOnce(new Error('request timeout'));

    let thrown: unknown;
    try {
      await client.resume(session.state);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SandboxProviderError);
    expect((thrown as SandboxProviderError).details).toMatchObject({
      provider: 'daytona',
      operation: 'resume',
      sandboxId: 'daytona-test',
      cause: 'request timeout',
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  test('fails fast when resume workspace root preparation fails', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      pauseOnExit: true,
    });
    createMock.mockClear();
    executeCommandMock.mockResolvedValueOnce({
      exitCode: 1,
      result: 'mkdir failed',
      artifacts: { stdout: 'mkdir failed' },
    });

    let thrown: unknown;
    try {
      await client.resume(session.state);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SandboxProviderError);
    expect((thrown as SandboxProviderError).details).toMatchObject({
      provider: 'daytona',
      operation: 'prepare workspace root',
      sandboxId: 'daytona-test',
      root: '/home/daytona/workspace',
      stdout: 'mkdir failed',
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  test('resolves configured exposed ports through signed preview URLs', async () => {
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      exposedPorts: [3000],
      exposedPortUrlTtlS: 120,
    });

    const endpoint = await session.resolveExposedPort(3000);
    const cachedEndpoint = await session.resolveExposedPort(3000);

    expect(getSignedPreviewUrlMock).toHaveBeenCalledWith(3000, 120);
    expect(getSignedPreviewUrlMock).toHaveBeenCalledOnce();
    expect(endpoint).toMatchObject({
      host: '3000-daytona.example.test',
      port: 443,
      tls: true,
      query: 'token=abc',
    });
    expect(endpoint.daytonaExpiresAtMs).toEqual(expect.any(Number));
    expect(cachedEndpoint).toBe(endpoint);
    expect(session.state.exposedPorts?.['3000']).toBe(endpoint);
  });

  test('refreshes expired Daytona signed preview URLs', async () => {
    getSignedPreviewUrlMock
      .mockResolvedValueOnce({
        url: 'https://3000-daytona.example.test/signed?token=first',
      })
      .mockResolvedValueOnce({
        url: 'https://3000-daytona.example.test/signed?token=second',
      });
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      exposedPorts: [3000],
      exposedPortUrlTtlS: 120,
    });

    const firstEndpoint = await session.resolveExposedPort(3000);
    session.state.exposedPorts!['3000']!.daytonaExpiresAtMs = Date.now() - 1;
    const secondEndpoint = await session.resolveExposedPort(3000);

    expect(getSignedPreviewUrlMock).toHaveBeenCalledTimes(2);
    expect(firstEndpoint.query).toBe('token=first');
    expect(secondEndpoint.query).toBe('token=second');
    expect(secondEndpoint).not.toBe(firstEndpoint);
    expect(session.state.exposedPorts?.['3000']).toBe(secondEndpoint);
  });

  test('clears cached signed preview URLs when recreating a sandbox', async () => {
    getSignedPreviewUrlMock
      .mockResolvedValueOnce({
        url: 'https://3000-daytona.example.test/signed?token=first',
      })
      .mockResolvedValueOnce({
        url: 'https://3000-daytona.example.test/signed?token=second',
      });
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      exposedPorts: [3000],
      exposedPortUrlTtlS: 120,
      pauseOnExit: true,
    });
    const firstEndpoint = await session.resolveExposedPort(3000);
    createMock.mockClear();
    startMock.mockRejectedValueOnce(new Error('sandbox not found'));

    const recreated = await client.resume(session.state);
    const secondEndpoint = await recreated.resolveExposedPort(3000);

    expect(createMock).toHaveBeenCalledOnce();
    expect(getSignedPreviewUrlMock).toHaveBeenCalledTimes(2);
    expect(firstEndpoint.query).toBe('token=first');
    expect(secondEndpoint.query).toBe('token=second');
    expect(recreated.state.exposedPorts?.['3000']).toBe(secondEndpoint);
  });

  test('expires Daytona signed preview URL cache when TTL is implicit', async () => {
    getSignedPreviewUrlMock
      .mockResolvedValueOnce({
        url: 'https://3000-daytona.example.test/signed?token=first',
      })
      .mockResolvedValueOnce({
        url: 'https://3000-daytona.example.test/signed?token=second',
      });
    const client = new DaytonaSandboxClient();
    const session = await client.create(new Manifest(), {
      exposedPorts: [3000],
    });

    const firstEndpoint = await session.resolveExposedPort(3000);
    session.state.exposedPorts!['3000']!.daytonaExpiresAtMs = Date.now() - 1;
    const secondEndpoint = await session.resolveExposedPort(3000);

    expect(getSignedPreviewUrlMock).toHaveBeenCalledWith(3000, undefined);
    expect(getSignedPreviewUrlMock).toHaveBeenCalledTimes(2);
    expect(firstEndpoint.daytonaExpiresAtMs).toEqual(expect.any(Number));
    expect(firstEndpoint.query).toBe('token=first');
    expect(secondEndpoint.query).toBe('token=second');
    expect(secondEndpoint).not.toBe(firstEndpoint);
  });

  test('mounts cloud buckets with the Daytona rclone mount strategy', async () => {
    const client = new DaytonaSandboxClient();

    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'agent-logs',
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key',
            mountPath: 'mounted/logs',
            mountStrategy: new DaytonaCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
    );
    await session.close();

    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes("'rclone' 'mount'"),
      ),
    ).toBe(true);
    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes('/home/daytona/workspace/mounted/logs'),
      ),
    ).toBe(true);
    expect(
      executeCommandMock.mock.calls.some(([command]) =>
        String(command).includes('fusermount3 -u'),
      ),
    ).toBe(true);
    const privilegedFuseCommand = executeCommandMock.mock.calls
      .map(([command]) => String(command))
      .find((command) => command.includes('chmod a+rw /dev/fuse'));
    expect(privilegedFuseCommand).toContain("target_user='root'");
    expect(privilegedFuseCommand).toContain(
      'sudo -n -u "$target_user" -- sh -lc',
    );
  });

  test('resolves mount credential files without the configured PATH', async () => {
    const client = new DaytonaSandboxClient({
      env: {
        PATH: '/home/daytona/workspace/model-bin',
        AWS_WEB_IDENTITY_TOKEN_FILE: '/var/run/secrets/aws/token',
      },
    });

    const session = await client.create(
      new Manifest().withInContainerMountBroadCredentialExposureAcknowledged(
        'data',
      ),
    );
    executeCommandMock.mockClear();

    await session.materializeEntry({
      path: 'data',
      entry: {
        type: 's3_mount',
        bucket: 'agent-logs',
        mountStrategy: new DaytonaCloudBucketMountStrategy(),
      },
    });

    const credentialResolutionCall = executeCommandMock.mock.calls.find(
      ([command]) =>
        String(command).includes(
          "/usr/bin/realpath -m -- '/var/run/secrets/aws/token'",
        ),
    );
    expect(credentialResolutionCall).toEqual([
      "PATH=/usr/bin:/bin HOME=/root LD_PRELOAD= LD_LIBRARY_PATH= LD_AUDIT= /usr/bin/realpath -m -- '/var/run/secrets/aws/token'",
      '/home/daytona/workspace',
      {},
    ]);
  });

  test('rejects paused resume state containing cloud mounts', async () => {
    const client = new DaytonaSandboxClient();
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'agent-logs',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountPath: 'mounted/logs',
          mountStrategy: new DaytonaCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('mounted/logs');

    const session = await client.create(manifest, {
      pauseOnExit: true,
    });
    await session.close();
    executeCommandMock.mockClear();

    await expect(client.resume(session.state)).rejects.toBeInstanceOf(
      SandboxMountError,
    );

    expect(startMock).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });
});
