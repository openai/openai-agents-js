import { Runner } from '@openai/agents-core';
import { ScriptedModel, assistantMessage } from '@openai/agents-core/testing';
import { checkGcsFuseSetup } from './blaxelGcsFuseFixture';
import { makeTarArchive } from './tarFixture';
import {
  Manifest,
  SandboxAgent,
  SandboxMountError,
  SandboxWorkspaceArchiveReadError,
  SandboxWorkspaceReadNotFoundError,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
  type GCSMount,
  type Mount,
  type S3Mount,
} from '@openai/agents-core/sandbox';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ONE_BY_ONE_PNG } from './imageFixture';
import {
  BlaxelCloudBucketMountStrategy,
  BlaxelDriveMount,
  BlaxelDriveMountStrategy,
  BlaxelSandboxClient,
  mountBlaxelDrive,
  type BlaxelSandboxClientOptions,
} from '../../src/sandbox/blaxel';
import {
  resolvedRemoteEffectivePathFromCommand,
  resolvedRemotePathFromValidationCommand,
} from './remotePathValidation';

const createSandboxMock = vi.fn();
const getMock = vi.fn();
const processExecMock = vi.fn();
const mkdirMock = vi.fn();
const writeMock = vi.fn();
const writeBinaryMock = vi.fn();
const readMock = vi.fn();
const readBinaryMock = vi.fn();
const rmMock = vi.fn();
const createPreviewMock = vi.fn();
const createPreviewTokenMock = vi.fn();
const driveMountMock = vi.fn();
const driveUnmountMock = vi.fn();
const deleteMock = vi.fn();
const originalWebSocket = globalThis.WebSocket;
const wsTransport = vi.hoisted(() => ({ unavailable: false }));

vi.mock('ws', () => ({
  WebSocket: function (
    url: string,
    options?: { headers?: Record<string, string> },
  ) {
    if (wsTransport.unavailable) {
      throw new Error('custom headers unavailable');
    }
    return new TestWebSocket(url, options);
  },
}));

function makeSandbox(overrides: Record<string, unknown> = {}) {
  return {
    name: 'blaxel-test',
    metadata: {
      name: 'blaxel-test',
      createdAt: '2026-04-28T00:00:00.000Z',
      workspace: 'test-workspace',
      createdBy: 'test-user',
    },
    url: 'https://sandbox.blaxel.test',
    process: {
      exec: processExecMock,
    },
    fs: {
      mkdir: mkdirMock,
      write: writeMock,
      writeBinary: writeBinaryMock,
      read: readMock,
      readBinary: readBinaryMock,
      rm: rmMock,
    },
    previews: {
      createIfNotExists: createPreviewMock,
    },
    drives: {
      mount: driveMountMock,
      unmount: driveUnmountMock,
    },
    delete: deleteMock,
    ...overrides,
  };
}

vi.mock('@blaxel/core', () => ({
  SandboxInstance: {
    create: createSandboxMock,
    get: getMock,
  },
}));

describe('BlaxelSandboxClient', () => {
  beforeEach(() => {
    wsTransport.unavailable = false;
    createSandboxMock.mockReset();
    getMock.mockReset();
    processExecMock.mockReset();
    mkdirMock.mockReset();
    writeMock.mockReset();
    writeBinaryMock.mockReset();
    readMock.mockReset();
    readBinaryMock.mockReset();
    rmMock.mockReset();
    createPreviewMock.mockReset();
    createPreviewTokenMock.mockReset();
    driveMountMock.mockReset();
    driveUnmountMock.mockReset();
    deleteMock.mockReset();

    createSandboxMock.mockResolvedValue(makeSandbox());
    getMock.mockResolvedValue(makeSandbox());
    processExecMock.mockImplementation(
      async (params: { command?: string } = {}) => {
        const command = params.command ?? '';
        const resolvedPath =
          resolvedRemotePathFromValidationCommand(command) ??
          resolvedRemoteEffectivePathFromCommand(command);
        return {
          stdout: resolvedPath ? `${resolvedPath}\n` : 'README.md\n',
          stderr: '',
          exitCode: 0,
        };
      },
    );
    readMock.mockResolvedValue('# Hello\n');
    readBinaryMock.mockResolvedValue(ONE_BY_ONE_PNG);
    mkdirMock.mockResolvedValue(undefined);
    writeMock.mockResolvedValue(undefined);
    writeBinaryMock.mockResolvedValue(undefined);
    rmMock.mockResolvedValue(undefined);
    createPreviewTokenMock.mockResolvedValue({ value: 'private-token' });
    driveMountMock.mockResolvedValue(undefined);
    driveUnmountMock.mockResolvedValue(undefined);
    createPreviewMock.mockResolvedValue({
      spec: { url: 'https://3000-preview.bl.run' },
      tokens: { create: createPreviewTokenMock },
    });
    deleteMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    TestWebSocket.instances = [];
  });

  test.each(['constructor', 'create options', 'undefined override'] as const)(
    'enforces archive limits from %s before hydration side effects',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 1 };
      const client = new BlaxelSandboxClient({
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
      processExecMock.mockClear();
      await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
        'archive extracted size exceeds limit',
      );
      expect(writeMock).not.toHaveBeenCalled();
      expect(processExecMock).not.toHaveBeenCalled();
    },
  );

  test.each(['constructor', 'create options', 'top-level'] as const)(
    'rejects invalid archive limits from %s before provisioning',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 0 };
      const client = new BlaxelSandboxClient({
        archiveLimits: source === 'constructor' ? archiveLimits : undefined,
      });
      await expect(
        client.create({
          options: source === 'create options' ? { archiveLimits } : undefined,
          archiveLimits: source === 'top-level' ? archiveLimits : undefined,
        }),
      ).rejects.toThrow('archiveLimits.maxExtractedBytes must be at least 1.');
      expect(createSandboxMock).not.toHaveBeenCalled();
    },
  );

  test('uses a non-login runAs shell for file probes and a login shell for explicit commands', async () => {
    const session = await new BlaxelSandboxClient().create(new Manifest());
    await expect(session.pathExists('README.md', 'reader')).resolves.toBe(true);
    expect(processExecMock).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.stringContaining("sudo -n -u 'reader' -- /bin/sh -c "),
      }),
    );
    await session.execCommand({ cmd: 'id', runAs: 'reader' });
    expect(processExecMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        command: expect.stringContaining("sudo -n -u 'reader' -- sh -lc "),
      }),
    );
  });

  test('rejects unsupported core create options instead of ignoring them', async () => {
    const client = new BlaxelSandboxClient();

    await expect(
      client.create({
        manifest: new Manifest(),
        snapshot: { type: 'remote' },
      }),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
    expect(createSandboxMock).not.toHaveBeenCalled();
  });

  test('rejects unacknowledged mount credentials before provider creation', async () => {
    const client = new BlaxelSandboxClient();

    await expect(
      client.create(
        new Manifest({
          entries: {
            remote: {
              type: 's3_mount',
              bucket: 'private',
              accessKeyId: 'access-key',
              secretAccessKey: 'secret-key',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }),
      ),
    ).rejects.toThrow(/model-controlled sandbox/u);
    expect(createSandboxMock).not.toHaveBeenCalled();
  });

  test('creates a sandbox, materializes the manifest, and executes commands', async () => {
    const client = new BlaxelSandboxClient();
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

    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(processExecMock.mock.calls[0]?.[0]).toMatchObject({
      command: "mkdir -p -- '/workspace'",
      workingDir: '/',
      waitForCompletion: true,
    });
    expect(writeMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/workspace\/\.openai-agents-write-[0-9a-f-]+$/u),
      '# Hello\n',
    );
    expect(
      processExecMock.mock.calls.some(([params]) =>
        String(params.command).startsWith(
          "mv -f -- '/workspace/.openai-agents-write-",
        ),
      ),
    ).toBe(true);
    expect(processExecMock).toHaveBeenLastCalledWith({
      command: 'ls',
      workingDir: '/workspace',
      waitForCompletion: true,
    });
    expect(output).toContain('Process exited with code 0');
    expect(output).toContain('README.md');
  });

  test('deletes created sandboxes when environment materialization fails', async () => {
    const client = new BlaxelSandboxClient();

    await expect(
      client.create(
        new Manifest({
          environment: {
            SECRET: {
              value: 'placeholder',
              resolve: async () => {
                throw new Error('env failed');
              },
            },
          },
        }),
      ),
    ).rejects.toThrow('env failed');

    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(deleteMock).toHaveBeenCalledOnce();
    expect(processExecMock).not.toHaveBeenCalled();
  });

  test('does not delete reused named sandboxes when environment materialization fails', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);

    await expect(
      client.create(
        new Manifest({
          environment: {
            SECRET: {
              value: 'placeholder',
              resolve: async () => {
                throw new Error('env failed');
              },
            },
          },
        }),
      ),
    ).rejects.toThrow('env failed');

    expect(getMock).toHaveBeenCalledWith('shared-sandbox');
    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(processExecMock).not.toHaveBeenCalled();
  });

  test('checks named sandbox ownership after create conflicts', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);

    await expect(
      client.create(
        new Manifest({
          environment: {
            SECRET: {
              value: 'placeholder',
              resolve: async () => {
                throw new Error('env failed');
              },
            },
          },
        }),
      ),
    ).rejects.toThrow('env failed');

    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(getMock).toHaveBeenCalledWith('shared-sandbox');
    const createOrder = createSandboxMock.mock.invocationCallOrder[0];
    const getOrder = getMock.mock.invocationCallOrder[0];
    expect(createOrder).toBeDefined();
    expect(getOrder).toBeDefined();
    expect(createOrder as number).toBeLessThan(getOrder as number);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test.each(['DEACTIVATING', 'DEACTIVATED', 'TERMINATING'] as const)(
    'creates a named sandbox when conflict lookup finds a %s sandbox',
    async (status) => {
      createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      getMock.mockResolvedValueOnce(
        makeSandbox({
          name: 'shared-sandbox',
          status,
        }),
      );
      const client = new BlaxelSandboxClient({
        name: 'shared-sandbox',
      } satisfies BlaxelSandboxClientOptions);

      const session = await client.create(new Manifest());

      expect(getMock).toHaveBeenCalledWith('shared-sandbox');
      expect(createSandboxMock).toHaveBeenCalledTimes(2);
      expect(session.state.ownsSandbox).toBe(true);
      expect(session.state.sandboxName).toBe('shared-sandbox');
    },
  );

  test('rejects named sandbox conflict fallback when the sandbox is still non-resumable', async () => {
    createSandboxMock.mockRejectedValue(sandboxAlreadyExistsError());
    getMock
      .mockResolvedValueOnce(
        makeSandbox({
          name: 'shared-sandbox',
          status: 'TERMINATED',
        }),
      )
      .mockResolvedValueOnce(
        makeSandbox({
          name: 'shared-sandbox',
          status: 'FAILED',
        }),
      );
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);

    await expect(client.create(new Manifest())).rejects.toThrow(
      'Blaxel sandbox shared-sandbox cannot be safely reused because its status is FAILED.',
    );

    expect(createSandboxMock).toHaveBeenCalledTimes(2);
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(processExecMock).not.toHaveBeenCalled();
  });

  test('retries autogenerated sandbox name conflicts instead of reusing a live sandbox', async () => {
    const randomSpy = vi
      .spyOn(Math, 'random')
      .mockReturnValueOnce(0.1)
      .mockReturnValueOnce(0.2);
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient();

    try {
      const session = await client.create(new Manifest());

      expect(createSandboxMock).toHaveBeenCalledTimes(2);
      expect(createSandboxMock.mock.calls[0]?.[0]).toMatchObject({
        name: 'openai-agents-19999999',
      });
      expect(createSandboxMock.mock.calls[1]?.[0]).toMatchObject({
        name: 'openai-agents-33333333',
      });
      expect(getMock).not.toHaveBeenCalled();
      expect(session.state.sandboxName).toBe('openai-agents-33333333');
      expect(session.state.ownsSandbox).toBe(true);
    } finally {
      randomSpy.mockRestore();
    }
  });

  test('treats missing command exit codes as failures', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(new Manifest());
    processExecMock.mockResolvedValueOnce({
      stdout: 'lost exit\n',
      stderr: '',
      exitCode: null,
    });

    const output = await session.execCommand({ cmd: 'lost-exit' });

    expect(output).toContain('Process exited with code 1');
    expect(output).toContain('lost exit');
  });

  test('does not pass yield_time_ms as the provider command timeout', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(new Manifest());

    await session.execCommand({ cmd: 'sleep 30', yieldTimeMs: 10_000 });

    expect(processExecMock).toHaveBeenLastCalledWith({
      command: 'sleep 30',
      workingDir: '/workspace',
      waitForCompletion: true,
    });
  });

  test('applies provider timeout bundles to Blaxel operations', async () => {
    const client = new BlaxelSandboxClient({
      timeouts: {
        createTimeoutMs: 101,
        execTimeoutMs: 202,
        fileUploadTimeoutMs: 505,
        fileDownloadTimeoutMs: 606,
        workspaceTarTimeoutMs: 303,
        fastOperationTimeoutMs: 404,
      },
    });
    const session = await client.create(new Manifest());

    expect(createSandboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        createTimeoutMs: 101,
      }),
    );
    expect(processExecMock).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "mkdir -p -- '/workspace'",
        timeout: 1,
      }),
    );

    await session.execCommand({ cmd: 'ls' });
    expect(processExecMock).toHaveBeenLastCalledWith({
      command: 'ls',
      workingDir: '/workspace',
      waitForCompletion: true,
      timeout: 1,
    });

    await expect(session.persistWorkspace()).rejects.toThrow();
    expect(
      processExecMock.mock.calls.some((call) => {
        const params = call[0] as { command?: string; timeout?: number };
        return params.command?.includes('tar') && params.timeout === 1;
      }),
    ).toBe(true);
  });

  test('converts provider exec timeouts from milliseconds to Blaxel seconds', async () => {
    const client = new BlaxelSandboxClient({
      timeouts: {
        execTimeoutMs: 2501,
      },
    });
    const session = await client.create(new Manifest());

    await session.execCommand({ cmd: 'sleep 30' });

    expect(processExecMock).toHaveBeenLastCalledWith({
      command: 'sleep 30',
      workingDir: '/workspace',
      waitForCompletion: true,
      timeout: 3,
    });
  });

  test('wraps missing file reads into typed sandbox not-found errors', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(new Manifest());
    readBinaryMock.mockRejectedValueOnce(
      new Error(
        '{"error":"stat /workspace/missing.txt: no such file or directory","status":"error"}',
      ),
    );

    await expect(
      session.readFile({ path: 'missing.txt' }),
    ).rejects.toBeInstanceOf(SandboxWorkspaceReadNotFoundError);
  });

  test('wraps other file read failures into typed archive read errors', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(new Manifest());
    readBinaryMock.mockRejectedValueOnce(new Error('read transport failed'));

    await expect(
      session.readFile({ path: 'README.md' }),
    ).rejects.toBeInstanceOf(SandboxWorkspaceArchiveReadError);
  });

  test('enforces Blaxel file operation timeouts locally', async () => {
    const client = new BlaxelSandboxClient({
      timeouts: {
        fileDownloadTimeoutMs: 1,
      },
    });
    const session = await client.create(new Manifest());
    readBinaryMock.mockImplementationOnce(
      async () => await new Promise(() => {}),
    );

    await expect(
      session.viewImage({ path: 'pixel.png' }),
    ).rejects.toBeInstanceOf(SandboxProviderError);
  });

  test('does not write target files directly when uploads time out', async () => {
    let resolveWrite: (() => void) | undefined;
    let tempPath: string | undefined;
    writeMock.mockImplementation(async (path: string) => {
      if (path.includes('.openai-agents-write-')) {
        tempPath = path;
        await new Promise<void>((resolve) => {
          resolveWrite = resolve;
        });
      }
    });
    const client = new BlaxelSandboxClient({
      timeouts: {
        fileUploadTimeoutMs: 1,
      },
    });

    await expect(
      client.create(
        new Manifest({
          entries: {
            'README.md': {
              type: 'file',
              content: '# Hello\n',
            },
          },
        }),
      ),
    ).rejects.toThrow('BlaxelSandboxClient write file timed out after 1ms.');

    expect(tempPath).toMatch(/^\/workspace\/\.openai-agents-write-/u);
    expect(writeMock).not.toHaveBeenCalledWith(
      '/workspace/README.md',
      '# Hello\n',
    );
    expect(
      processExecMock.mock.calls.some(([params]) =>
        String(params.command).includes('mv -f --'),
      ),
    ).toBe(false);

    resolveWrite?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(rmMock.mock.calls.some(([path]) => path === tempPath)).toBe(true);
  });

  test('rejects unsupported PTY execution with a typed error', async () => {
    const client = new BlaxelSandboxClient({ apiKey: '' });
    const session = await client.create(new Manifest());

    await expect(
      session.execCommand({ cmd: 'sh', tty: true }),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
  });

  test('rejects PTY transports without headers before opening a native socket', async () => {
    wsTransport.unavailable = true;
    const nativeWebSocket = vi.fn();
    globalThis.WebSocket =
      nativeWebSocket as unknown as typeof globalThis.WebSocket;
    const session = await new BlaxelSandboxClient({
      apiKey: 'blaxel-token',
    }).create(new Manifest());
    processExecMock.mockClear();

    await expect(
      session.execCommand({ cmd: 'echo ready', tty: true }),
    ).rejects.toThrow(
      'requires the optional `ws` package when headers are needed',
    );
    expect(nativeWebSocket).not.toHaveBeenCalled();
    expect(TestWebSocket.instances).toHaveLength(0);
    expect(processExecMock).not.toHaveBeenCalled();
  });

  test('supports PTY execution and stdin through the Blaxel terminal websocket', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new BlaxelSandboxClient({
      apiKey: 'blaxel-token',
    });
    const session = await client.create(new Manifest());

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    await firstSend;
    socket.message(
      JSON.stringify({
        type: 'output',
        data: 'ready\n',
      }),
    );
    const started = await startedPromise;
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );

    const secondSend = socket.nextSend();
    const writePromise = session.writeStdin({
      sessionId,
      chars: 'echo next\n',
      yieldTimeMs: 250,
    });
    await secondSend;
    socket.message(
      JSON.stringify({
        type: 'output',
        data: 'next\n',
      }),
    );
    socket.close();
    const next = await writePromise;

    expect(socket.url).toContain('wss://sandbox.blaxel.test/terminal/ws?');
    expect(socket.url).not.toContain('blaxel-token');
    expect(new URL(socket.url).searchParams.has('token')).toBe(false);
    expect(socket.options?.headers).toEqual({
      'X-Blaxel-Authorization': 'Bearer blaxel-token',
    });
    expect(socket.url).toContain('workingDir=%2Fworkspace');
    expect(JSON.parse(String(socket.sent[0]))).toEqual({
      type: 'input',
      data: "/bin/sh -c 'echo ready'\n",
    });
    expect(JSON.parse(String(socket.sent[1]))).toEqual({
      type: 'input',
      data: 'echo next\n',
    });
    expect(started).toContain('ready');
    expect(next).toContain('next');
    expect(next).toContain('Process exited with code 0');
  });

  test('exports session environment before launching PTY commands', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new BlaxelSandboxClient({
      apiKey: 'blaxel-token',
      env: { CLIENT_SECRET: 'client' },
    });
    const session = await client.create(
      new Manifest({
        environment: {
          MANIFEST_VALUE: 'manifest',
        },
      }),
    );

    const startedPromise = session.execCommand({
      cmd: 'printf "$CLIENT_SECRET:$MANIFEST_VALUE"',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    await firstSend;
    socket.close();
    await startedPromise;

    const command = JSON.parse(String(socket.sent[0])).data;
    expect(command).toContain('export CLIENT_SECRET=');
    expect(command).toContain('client');
    expect(command).toContain('export MANIFEST_VALUE=');
    expect(command).toContain('manifest');
    expect(command).toContain('printf "$CLIENT_SECRET:$MANIFEST_VALUE"');
  });

  test.each([false, true])(
    'settles PTY cleanup when the initial command cannot be built (close fails: %s)',
    async (closeFails) => {
      globalThis.WebSocket =
        TestWebSocket as unknown as typeof globalThis.WebSocket;
      const client = new BlaxelSandboxClient({
        apiKey: 'blaxel-token',
      });
      const session = await client.create(
        new Manifest({
          environment: {
            'X; touch /tmp/pwned; #': 'bad',
          },
        }),
      );

      let settled = false;
      const startedPromise = session
        .execCommand({
          cmd: 'ls',
          tty: true,
          yieldTimeMs: 250,
        })
        .catch((error) => {
          settled = true;
          return error;
        });
      const socket = await TestWebSocket.nextInstance();
      const finishClose = socket.close.bind(socket);
      const close = vi.spyOn(socket, 'close').mockImplementation(() => {
        if (closeFails) throw new Error('close failed');
      });
      socket.open();
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      if (!closeFails) {
        expect(settled).toBe(false);
        finishClose();
      }

      expect((await startedPromise).message).toContain(
        'Invalid environment variable name',
      );
      if (!closeFails) expect(socket.readyState).toBe(3);
      expect(socket.sent).toHaveLength(0);
      await session.close();
      expect(close).toHaveBeenCalledOnce();
    },
  );

  test('closes the acquired socket when PTY opening fails', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const session = await new BlaxelSandboxClient({
      apiKey: 'test-key',
    }).create(new Manifest());
    const result = session.execCommand({ cmd: 'echo ready', tty: true });
    const socket = await TestWebSocket.nextInstance();
    const close = vi.spyOn(socket, 'close');
    await vi.waitFor(() => expect(socket.listenerCount('open')).toBe(1));
    socket.failOpening();
    await expect(result).rejects.toThrow('failed to connect');
    expect(close).toHaveBeenCalledOnce();
    expect(socket.sent).toHaveLength(0);
    await session.close();
    expect(close).toHaveBeenCalledOnce();
  });

  test('bounds failed PTY startup when the socket never emits close', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const session = await new BlaxelSandboxClient({
      apiKey: 'test-key',
    }).create(new Manifest());
    let failure: Error | undefined;
    const result = session
      .execCommand({ cmd: 'echo ready', tty: true })
      .catch((error) => {
        failure = error;
      });
    const socket = await TestWebSocket.nextInstance();
    await vi.waitFor(() => expect(socket.listenerCount('open')).toBe(1));
    // Native Node 22 WebSocket can remain CLOSING after a failed handshake.
    const close = vi.spyOn(socket, 'close').mockImplementation(() => {
      socket.readyState = 2;
    });
    vi.useFakeTimers();
    try {
      socket.failOpening();
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledOnce();
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(failure?.message).toContain('failed to connect');
      await result;
      for (const event of ['open', 'error', 'close', 'message']) {
        expect(socket.listenerCount(event)).toBe(0);
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(socket.sent).toHaveLength(0);
      await session.close();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test('preserves PTY error exit codes after websocket close', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new BlaxelSandboxClient({
      apiKey: 'blaxel-token',
    });
    const session = await client.create(new Manifest());

    const startedPromise = session.execCommand({
      cmd: 'exit 1',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    await firstSend;
    socket.message(
      JSON.stringify({
        type: 'error',
        data: 'failed\n',
      }),
    );
    socket.close();
    const started = await startedPromise;

    expect(started).toContain('failed');
    expect(started).toContain('Process exited with code 1');
  });

  test('treats unexpected PTY websocket closes as failures', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new BlaxelSandboxClient({
      apiKey: 'blaxel-token',
    });
    const session = await client.create(new Manifest());

    const startedPromise = session.execCommand({
      cmd: 'echo interrupted',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    await firstSend;
    socket.close(1006);
    const started = await startedPromise;

    expect(started).toContain('Process exited with code 1');
  });

  test('serializes runtime env overrides for session resume', async () => {
    const client = new BlaxelSandboxClient({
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

  test('serializes public bucket mounts without treating unrelated ambient credentials as mount authority', async () => {
    const client = new BlaxelSandboxClient({
      env: {
        AWS_ACCESS_KEY_ID: 'unrelated-workload-key',
      },
    });
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'public-data',
            mountPath: 'mounted/data',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }),
    );

    await expect(client.serializeSessionState(session.state)).resolves.toEqual(
      expect.objectContaining({
        environment: expect.objectContaining({
          AWS_ACCESS_KEY_ID: 'unrelated-workload-key',
        }),
      }),
    );
  });

  test('rejects unsafe environment names before building shell commands', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(
      new Manifest({
        environment: {
          'X; touch /tmp/pwned; #': 'bad',
        },
      }),
    );

    await expect(session.execCommand({ cmd: 'ls' })).rejects.toThrow(
      'Invalid environment variable name',
    );
  });

  test.each([undefined, 'https://current.blaxel.test'])(
    'uses the current provider SDK URL on serialized resume (%s)',
    async (metadataUrl) => {
      const client = new BlaxelSandboxClient({ apiKey: 'synthetic-key' });
      const created = await client.create(new Manifest());
      const restored = await client.deserializeSessionState(
        JSON.parse(
          JSON.stringify(await client.serializeSessionState(created.state)),
        ),
      );
      const sdkUrl = metadataUrl ?? 'https://current-sdk.blaxel.test';
      getMock.mockResolvedValueOnce(
        makeSandbox({
          url: metadataUrl,
          process: { exec: processExecMock, url: sdkUrl },
        }),
      );

      const resumed = await client.resume(restored);

      expect(resumed.state.sandboxUrl).toBe(sdkUrl);
      expect(resumed.supportsPty()).toBe(true);
    },
  );

  test('resumes by sandbox name and respects pauseOnExit', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.close();
    await client.resume(session.state);

    expect(deleteMock).not.toHaveBeenCalled();
    expect(getMock).toHaveBeenCalledWith(session.state.sandboxName);
  });

  test('uses canonical sandbox metadata for owned pauseOnExit resume identity', async () => {
    createSandboxMock.mockResolvedValueOnce(
      makeSandbox({
        metadata: {
          name: 'blaxel-test',
          createdAt: '2026-04-28T00:00:00.123Z',
          workspace: 'test-workspace',
          createdBy: 'test-user',
        },
      }),
    );
    getMock.mockResolvedValue(
      makeSandbox({
        metadata: {
          name: 'blaxel-test',
          createdAt: '2026-04-28T00:00:00.000Z',
          workspace: 'test-workspace',
          createdBy: 'test-user',
        },
      }),
    );
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);

    const session = await client.create(new Manifest());
    await session.shutdown({
      reason: 'cleanup',
      preserveOwnedSessions: true,
    });
    await session.delete({
      reason: 'cleanup',
      preserveOwnedSessions: true,
    });
    await client.resume(session.state);

    expect(session.state.sandboxIdentity).toContain('2026-04-28T00:00:00.000Z');
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('rejects owned pauseOnExit creation when canonical identity lookup fails', async () => {
    getMock.mockRejectedValueOnce(new Error('lookup failed'));
    const client = new BlaxelSandboxClient({
      name: 'blaxel-test',
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);

    await expect(client.create(new Manifest())).rejects.toThrow(
      'cannot be safely preserved because its identity could not be verified after create',
    );

    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(getMock).toHaveBeenCalledWith('blaxel-test');
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('rejects owned resume when sandbox identity cannot be verified', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());
    getMock.mockResolvedValueOnce(
      makeSandbox({
        metadata: {
          name: 'blaxel-test',
          createdAt: '2026-04-28T00:01:00.000Z',
          workspace: 'test-workspace',
          createdBy: 'test-user',
        },
      }),
    );

    await expect(client.resume(session.state)).rejects.toThrow(
      `Blaxel sandbox ${session.state.sandboxName} cannot be safely resumed with ownership because its identity could not be verified.`,
    );
  });

  test('checks for attachments from another handle before archiving a reused named sandbox', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({ name: 'shared-sandbox' });
    const session = await client.create(new Manifest());
    const archive = makeTarArchive([{ name: 'note', content: 'saved' }]);
    readBinaryMock.mockResolvedValue(archive);
    const execute = processExecMock.getMockImplementation()!;
    let attached = true;
    const effects: string[] = [];
    processExecMock.mockImplementation(async (params) => {
      const command = params.command;
      if (command.includes('tar -C')) {
        // Simulate the provider rejecting an unexpected child in its live mount table.
        if (attached && command.includes('/proc/self/mountinfo')) {
          return { exitCode: 1, stdout: '', stderr: '' };
        }
        effects.push(command.includes('-xf') ? 'restore' : 'capture');
      }
      return execute(params);
    });
    await expect(session.persistWorkspace()).rejects.toThrow(
      /failed to create a workspace tar/,
    );
    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
      /failed to hydrate a workspace tar/,
    );
    expect(readBinaryMock).not.toHaveBeenCalled();
    expect(effects).toEqual([]);
    attached = false;
    await session.hydrateWorkspace(await session.persistWorkspace());
    expect(effects).toEqual(['capture', 'restore']);
    await session.close();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('serializes ownership so resumed shared sandboxes are not deleted', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());

    const serialized = await client.serializeSessionState(session.state);
    const restored = await client.resume(
      await client.deserializeSessionState(serialized),
    );
    await restored.close();
    await restored.delete();

    expect(session.state.ownsSandbox).toBe(false);
    expect(serialized.ownsSandbox).toBe(false);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('retains failed FUSE unmounts so cleanup can retry', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'agent-logs',
            mountPath: 'mounted/logs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }),
    );
    processExecMock.mockClear();
    processExecMock.mockImplementationOnce(async () => {
      throw new Error('transport lost');
    });

    await expect(session.close()).rejects.toThrow(
      'failed to unmount an active FUSE mount',
    );
    expect(deleteMock).not.toHaveBeenCalled();
    await session.close();

    const unmountCommands = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .filter((command) => command.includes('fusermount -u'));
    expect(unmountCommands).toHaveLength(2);
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('attempts every active mount cleanup and retries only failures', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          first: {
            type: 'gcs_mount',
            bucket: 'private-gcs-a',
            accessToken: 'token-a',
            mountPath: 'mounted/gcs-a',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
          second: {
            type: 'gcs_mount',
            bucket: 'private-gcs-b',
            accessToken: 'token-b',
            mountPath: 'mounted/gcs-b',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
          drive: new BlaxelDriveMount({
            driveName: 'agent-drive',
            mountPath: 'mounted/drive',
            mountStrategy: new BlaxelDriveMountStrategy(),
          }),
        },
      }).withInContainerMountCredentialExposureAcknowledged(
        'mounted/gcs-a',
        'mounted/gcs-b',
      ),
    );
    processExecMock.mockClear();
    let fuseUnmountCount = 0;
    processExecMock.mockImplementation(
      async (params: { command?: string } = {}) => {
        const command = String(params.command ?? '');
        if (command.includes('fusermount -u')) {
          fuseUnmountCount += 1;
          return {
            stdout: '',
            stderr: '',
            exitCode: fuseUnmountCount === 1 ? 1 : 0,
          };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    );
    driveUnmountMock.mockRejectedValueOnce(new Error('drive transport lost'));

    await expect(session.close()).rejects.toThrow(
      'failed to unmount one or more active mounts',
    );

    expect(fuseUnmountCount).toBe(2);
    expect(driveUnmountMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).not.toHaveBeenCalled();

    await session.close();

    expect(fuseUnmountCount).toBe(3);
    expect(driveUnmountMock).toHaveBeenCalledTimes(2);
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('retains FUSE mounts when every unmount command fails', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'agent-logs',
            mountPath: 'mounted/logs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }),
    );
    processExecMock.mockClear();
    processExecMock
      .mockResolvedValueOnce({
        stdout: '',
        stderr: 'still mounted',
        exitCode: 1,
      })
      .mockResolvedValue({
        stdout: '',
        stderr: '',
        exitCode: 0,
      });

    await expect(session.close()).rejects.toThrow(
      'failed to unmount an active FUSE mount',
    );
    expect(deleteMock).not.toHaveBeenCalled();
    await session.close();

    const unmountCommands = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .filter((command) => command.includes('fusermount -u'));
    expect(unmountCommands).toHaveLength(2);
    expect(unmountCommands[0]?.split('; unmount_status=$?;')[0]).not.toContain(
      '|| true',
    );
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('retains failed drive unmounts so cleanup can retry', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          drive: new BlaxelDriveMount({
            driveName: 'agent-drive',
            mountPath: 'mounted/drive',
            mountStrategy: new BlaxelDriveMountStrategy(),
          }),
        },
      }),
    );
    driveUnmountMock
      .mockRejectedValueOnce(new Error('drive transport lost'))
      .mockResolvedValue(undefined);

    await expect(session.close()).rejects.toThrow(
      'failed to unmount an active drive mount',
    );
    expect(deleteMock).not.toHaveBeenCalled();
    await session.close();

    expect(driveUnmountMock).toHaveBeenCalledTimes(2);
    expect(driveUnmountMock).toHaveBeenNthCalledWith(
      1,
      '/workspace/mounted/drive',
    );
    expect(driveUnmountMock).toHaveBeenNthCalledWith(
      2,
      '/workspace/mounted/drive',
    );
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('rejects shared resume state containing in-container mounts', async () => {
    const client = new BlaxelSandboxClient();
    const manifest = new Manifest({
      entries: {
        logs: {
          type: 's3_mount',
          bucket: 'agent-logs',
          mountPath: 'mounted/logs',
          mountStrategy: new BlaxelCloudBucketMountStrategy(),
        },
        drive: new BlaxelDriveMount({
          driveName: 'agent-drive',
          mountPath: 'mounted/drive',
          mountStrategy: new BlaxelDriveMountStrategy(),
        }),
      },
    });

    await expect(
      client.resume({
        manifest,
        sandboxName: 'shared-sandbox',
        sandboxIdentity: 'shared-identity',
        pauseOnExit: false,
        ownsSandbox: false,
        environment: {},
      }),
    ).rejects.toBeInstanceOf(SandboxMountError);

    expect(processExecMock).not.toHaveBeenCalled();
    expect(driveUnmountMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('delete terminates even when pauseOnExit is enabled', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.delete();

    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('cleanup lifecycle preserves pauseOnExit sandboxes when requested', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.shutdown({
      reason: 'cleanup',
      preserveOwnedSessions: true,
    });
    await session.delete({
      reason: 'cleanup',
      preserveOwnedSessions: true,
    });

    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('cleanup lifecycle kills pauseOnExit sandboxes unless preservation is requested', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());

    await session.shutdown({ reason: 'cleanup' });
    await session.delete({ reason: 'cleanup' });

    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('recreates by sandbox name when resume lookup reports missing sandbox', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());
    createSandboxMock.mockClear();
    getMock.mockClear();
    getMock.mockRejectedValueOnce(new Error('sandbox missing'));

    const recreated = await client.resume(session.state);

    expect(getMock).toHaveBeenCalledWith(session.state.sandboxName);
    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(recreated.state.sandboxName).toBe(session.state.sandboxName);
  });

  test('rejects owned resume recreation when the sandbox name is claimed', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());
    createSandboxMock.mockClear();
    getMock.mockClear();
    getMock.mockRejectedValueOnce(new Error('sandbox missing'));
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());

    await expect(client.resume(session.state)).rejects.toThrow(
      `Blaxel sandbox ${session.state.sandboxName} cannot be safely recreated because another sandbox already uses that name.`,
    );

    expect(getMock).toHaveBeenCalledOnce();
    expect(createSandboxMock).toHaveBeenCalledOnce();
  });

  test('recreates by sandbox name when resume lookup returns a terminated sandbox', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());
    createSandboxMock.mockClear();
    getMock.mockClear();
    getMock.mockResolvedValueOnce(
      makeSandbox({
        name: session.state.sandboxName,
        status: 'TERMINATED',
        url: 'https://terminated.blaxel.test',
      }),
    );

    const recreated = await client.resume(session.state);

    expect(getMock).toHaveBeenCalledWith(session.state.sandboxName);
    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(createSandboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: session.state.sandboxName,
      }),
    );
    expect(recreated.state.sandboxName).toBe(session.state.sandboxName);
  });

  test('recreates by sandbox name when resume lookup returns a failed sandbox', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());
    createSandboxMock.mockClear();
    getMock.mockClear();
    getMock.mockResolvedValueOnce(
      makeSandbox({
        name: session.state.sandboxName,
        status: 'FAILED',
        url: 'https://failed.blaxel.test',
      }),
    );

    const recreated = await client.resume(session.state);

    expect(getMock).toHaveBeenCalledWith(session.state.sandboxName);
    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(recreated.state.sandboxName).toBe(session.state.sandboxName);
  });

  test.each(['DEACTIVATING', 'TERMINATING'] as const)(
    'recreates by sandbox name when resume lookup returns a %s sandbox',
    async (status) => {
      const client = new BlaxelSandboxClient({
        pauseOnExit: true,
      } satisfies BlaxelSandboxClientOptions);
      const session = await client.create(new Manifest());
      createSandboxMock.mockClear();
      getMock.mockClear();
      getMock.mockResolvedValueOnce(
        makeSandbox({
          name: session.state.sandboxName,
          status,
          url: `https://${status.toLowerCase()}.blaxel.test`,
        }),
      );

      const recreated = await client.resume(session.state);

      expect(getMock).toHaveBeenCalledWith(session.state.sandboxName);
      expect(createSandboxMock).toHaveBeenCalledOnce();
      expect(recreated.state.sandboxName).toBe(session.state.sandboxName);
    },
  );

  test('takes ownership when resume recreates a missing shared sandbox', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());
    createSandboxMock.mockClear();
    getMock.mockResolvedValueOnce(
      makeSandbox({
        name: session.state.sandboxName,
        status: 'TERMINATED',
        url: 'https://terminated.blaxel.test',
      }),
    );

    const recreated = await client.resume(
      await client.deserializeSessionState(
        await client.serializeSessionState(session.state),
      ),
    );
    await recreated.delete();

    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(recreated.state.ownsSandbox).toBe(true);
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('keeps shared ownership when resume recreation reuses an existing sandbox', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());
    createSandboxMock.mockClear();
    getMock.mockClear();
    getMock.mockResolvedValueOnce(
      makeSandbox({
        name: session.state.sandboxName,
        status: 'TERMINATED',
        url: 'https://terminated.blaxel.test',
      }),
    );
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    getMock.mockResolvedValueOnce(
      makeSandbox({
        name: session.state.sandboxName,
        status: 'RUNNING',
        url: 'https://reused.blaxel.test',
      }),
    );

    const recreated = await client.resume(
      await client.deserializeSessionState(
        await client.serializeSessionState(session.state),
      ),
    );
    await recreated.delete();

    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(recreated.state.ownsSandbox).toBe(false);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('fails fast when resume lookup fails with a provider error', async () => {
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());
    createSandboxMock.mockClear();
    getMock.mockRejectedValueOnce(new Error('request timeout'));

    let thrown: unknown;
    try {
      await client.resume(session.state);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SandboxProviderError);
    expect((thrown as SandboxProviderError).details).toMatchObject({
      provider: 'blaxel',
      operation: 'resume',
      sandboxName: session.state.sandboxName,
      cause: 'request timeout',
    });
    expect(createSandboxMock).not.toHaveBeenCalled();
  });

  test('deletes paused sandboxes when manifest application fails during create', async () => {
    writeMock.mockRejectedValueOnce(new Error('write failed'));
    const client = new BlaxelSandboxClient({
      pauseOnExit: true,
    } satisfies BlaxelSandboxClientOptions);

    await expect(
      client.create(
        new Manifest({
          entries: {
            'README.md': {
              type: 'file',
              content: '# Hello\n',
            },
          },
        }),
      ),
    ).rejects.toThrow('write failed');

    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('does not delete reused named sandboxes when manifest application fails during create', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    writeMock.mockRejectedValueOnce(new Error('write failed'));
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);

    await expect(
      client.create(
        new Manifest({
          entries: {
            'README.md': {
              type: 'file',
              content: '# Hello\n',
            },
          },
        }),
      ),
    ).rejects.toThrow('write failed');

    expect(getMock).toHaveBeenCalledWith('shared-sandbox');
    expect(createSandboxMock).toHaveBeenCalledOnce();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('rejects cloud bucket mounts in reused named sandboxes without provider effects', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);

    await expect(
      client.create(
        new Manifest({
          entries: {
            'README.md': {
              type: 'file',
              content: '# Must not be written\n',
            },
            data: {
              type: 's3_mount',
              bucket: 'agent-logs',
              accessKeyId: 'access-key',
              secretAccessKey: 'secret-key',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('data'),
      ),
    ).rejects.toThrow(/reused sandbox it does not own/u);

    expect(getMock).toHaveBeenCalledWith('shared-sandbox');
    expect(writeMock).not.toHaveBeenCalled();
    expect(
      processExecMock.mock.calls.some(([params]) =>
        String(params.command).includes('s3fs'),
      ),
    ).toBe(false);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('allows credentialless cloud bucket mounts in reused named sandboxes', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);

    const session = await client.create(
      new Manifest({
        entries: {
          publicS3: {
            type: 's3_mount',
            bucket: 'public-s3',
            mountPath: 'mounted/s3',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
          publicGcs: {
            type: 'gcs_mount',
            bucket: 'public-gcs',
            mountPath: 'mounted/gcs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }),
    );

    const commands = processExecMock.mock.calls.map(([params]) =>
      String(params.command),
    );
    expect(commands.some((command) => command.includes('s3fs'))).toBe(true);
    expect(
      commands.some((command) => command.includes('public_bucket=1')),
    ).toBe(true);
    expect(commands.some((command) => command.includes('gcsfuse'))).toBe(true);
    expect(
      commands.some((command) => command.includes('--anonymous-access')),
    ).toBe(true);
    expect(session.state.ownsSandbox).toBe(false);

    await session.close();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('resolves public exposed ports through Blaxel previews', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(new Manifest());

    const endpoint = await session.resolveExposedPort(3000);
    const cachedEndpoint = await session.resolveExposedPort(3000);

    expect(createPreviewMock).toHaveBeenCalledWith({
      metadata: { name: 'port-3000' },
      spec: {
        port: 3000,
        public: true,
      },
    });
    expect(createPreviewMock).toHaveBeenCalledOnce();
    expect(createPreviewTokenMock).not.toHaveBeenCalled();
    expect(endpoint).toMatchObject({
      host: '3000-preview.bl.run',
      port: 443,
      tls: true,
    });
    expect(cachedEndpoint).toBe(endpoint);
    expect(session.state.exposedPorts?.['3000']).toBe(endpoint);
  });

  test('adds private Blaxel preview tokens to resolved endpoints', async () => {
    const client = new BlaxelSandboxClient({
      exposedPortPublic: false,
      exposedPortUrlTtlS: 60,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());

    const endpoint = await session.resolveExposedPort(3000);

    expect(createPreviewMock).toHaveBeenCalledWith({
      metadata: { name: 'port-3000' },
      spec: {
        port: 3000,
        public: false,
      },
    });
    expect(createPreviewTokenMock).toHaveBeenCalledOnce();
    expect(createPreviewTokenMock.mock.calls[0]?.[0]).toBeInstanceOf(Date);
    expect(endpoint.query).toBe('bl_preview_token=private-token');
  });

  test('adds private Blaxel preview tokens from nested preview responses', async () => {
    createPreviewMock.mockResolvedValueOnce({
      preview: {
        spec: { url: 'https://3000-preview.bl.run' },
        tokens: { create: createPreviewTokenMock },
      },
    });
    const client = new BlaxelSandboxClient({
      exposedPortPublic: false,
      exposedPortUrlTtlS: 60,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());

    const endpoint = await session.resolveExposedPort(3000);

    expect(createPreviewTokenMock).toHaveBeenCalledOnce();
    expect(endpoint.query).toBe('bl_preview_token=private-token');
  });

  test('refreshes private Blaxel preview tokens instead of returning stale cached URLs', async () => {
    createPreviewTokenMock
      .mockResolvedValueOnce({ value: 'first-token' })
      .mockResolvedValueOnce({ value: 'second-token' });
    const client = new BlaxelSandboxClient({
      exposedPortPublic: false,
      exposedPortUrlTtlS: 60,
    } satisfies BlaxelSandboxClientOptions);
    const session = await client.create(new Manifest());

    const firstEndpoint = await session.resolveExposedPort(3000);
    const secondEndpoint = await session.resolveExposedPort(3000);

    expect(createPreviewMock).toHaveBeenCalledTimes(2);
    expect(createPreviewTokenMock).toHaveBeenCalledTimes(2);
    expect(firstEndpoint.query).toBe('bl_preview_token=first-token');
    expect(secondEndpoint.query).toBe('bl_preview_token=second-token');
    expect(session.state.exposedPorts?.['3000']).toBe(secondEndpoint);
  });

  test('creates sessions when the Blaxel previews API is unavailable', async () => {
    createSandboxMock.mockResolvedValueOnce({
      name: 'blaxel-test',
      url: 'https://sandbox.blaxel.test',
      process: {
        exec: processExecMock,
      },
      fs: {
        mkdir: mkdirMock,
        write: writeMock,
        writeBinary: writeBinaryMock,
        read: readMock,
        readBinary: readBinaryMock,
        rm: rmMock,
      },
      drives: {
        mount: driveMountMock,
        unmount: driveUnmountMock,
      },
      delete: deleteMock,
    });
    const client = new BlaxelSandboxClient();

    const session = await client.create(new Manifest());

    await expect(session.resolveExposedPort(3000)).rejects.toThrow(
      'BlaxelSandboxClient exposed port resolution requires the Blaxel previews API.',
    );
  });

  test('mounts cloud buckets with the Blaxel cloud bucket strategy', async () => {
    const client = new BlaxelSandboxClient();

    await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'agent-logs',
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key',
            mountPath: 'mounted/logs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
    );

    expect(
      processExecMock.mock.calls.some(([params]) =>
        String(params.command).includes('s3fs'),
      ),
    ).toBe(true);
    expect(
      processExecMock.mock.calls.some(([params]) =>
        String(params.command).includes('/workspace/mounted/logs'),
      ),
    ).toBe(true);
    const commands = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .join('\n');
    expect(commands).not.toContain('access-key');
    expect(commands).not.toContain('secret-key');
    expect(writeMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/tmp\/s3fs-passwd-/u),
      'access-key:secret-key',
    );
  });

  test.each([
    { prefix: undefined, bucket: 'agent-logs' },
    { prefix: '', bucket: 'agent-logs' },
    { prefix: 'reports/daily', bucket: 'agent-logs:/reports/daily' },
    { prefix: '///reports/daily///', bucket: 'agent-logs:/reports/daily' },
    { prefix: '///', bucket: 'agent-logs:/' },
    { prefix: '/reports//daily/', bucket: 'agent-logs:/reports//daily' },
    { prefix: '/résumé/ daily /', bucket: 'agent-logs:/résumé/ daily ' },
  ])('preserves S3 mount prefix $prefix', async ({ prefix, bucket }) => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'agent-logs',
            prefix,
            mountPath: 'mounted/logs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }),
    );

    const mountCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find((command) => command.includes('s3fs'));
    expect(mountCommand).toContain(
      `s3fs '${bucket}' '/workspace/mounted/logs'`,
    );
    await session.close();
  });

  test.each([
    {
      type: 'r2_mount' as const,
      accountId: 'test-account',
    },
    {
      type: 'gcs_mount' as const,
      accessId: 'test-access-id',
      secretAccessKey: 'test-secret-key',
    },
  ])('trims prefixes for S3-compatible $type mounts', async (entry) => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            ...entry,
            bucket: 'agent-logs',
            prefix: '///reports//daily///',
            mountPath: 'mounted/logs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
    );

    const mountCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find((command) => command.includes('s3fs'));
    expect(mountCommand).toContain(
      "s3fs 'agent-logs:/reports//daily' '/workspace/mounted/logs'",
    );
    await session.close();
  });

  test.each([
    { prefix: undefined, onlyDir: undefined },
    { prefix: '', onlyDir: undefined },
    { prefix: 'reports/daily', onlyDir: 'reports/daily' },
    { prefix: '///reports/daily///', onlyDir: 'reports/daily' },
    { prefix: '///', onlyDir: '' },
    { prefix: '/reports//daily/', onlyDir: 'reports//daily' },
    { prefix: '/résumé/ daily /', onlyDir: 'résumé/ daily ' },
  ])('preserves GCS mount prefix $prefix', async ({ prefix, onlyDir }) => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 'gcs_mount',
            bucket: 'agent-logs',
            prefix,
            mountPath: 'mounted/logs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }),
    );

    const mountCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find((command) => command.includes("'--anonymous-access'"));
    expect(mountCommand).toContain('gcsfuse');
    if (onlyDir === undefined) {
      expect(mountCommand).not.toContain('--only-dir=');
    } else {
      expect(mountCommand).toContain(`'--only-dir=${onlyDir}'`);
    }
    expect(mountCommand).toContain("'agent-logs' '/workspace/mounted/logs'");
    await session.close();
  });

  test.each<{
    label: string;
    command: string;
    entry: S3Mount | GCSMount;
  }>([
    {
      label: 'S3',
      command: 's3fs',
      entry: {
        type: 's3_mount',
        bucket: 'agent-logs',
        accessKeyId: 'access-key',
        secretAccessKey: 'secret-key',
        mountPath: 'mounted/logs',
        mountStrategy: new BlaxelCloudBucketMountStrategy(),
      },
    },
    {
      label: 'GCS',
      command: 'gcsfuse',
      entry: {
        type: 'gcs_mount',
        bucket: 'private-gcs',
        serviceAccountCredentials:
          '{"type":"service_account","private_key":"secret"}',
        mountPath: 'mounted/logs',
        mountStrategy: new BlaxelCloudBucketMountStrategy(),
      },
    },
  ])(
    'rejects a successful $label mount when credential cleanup fails',
    async ({ command, entry }) => {
      processExecMock.mockImplementation(
        async (params: { command?: string } = {}) => {
          const executed = String(params.command ?? '');
          if (
            executed.includes(command) &&
            executed.includes('cleanup_status=$?')
          ) {
            return {
              stdout: '',
              stderr: 'MOUNT_SECRET_SENTINEL',
              exitCode: 1,
            };
          }
          const resolvedPath =
            resolvedRemotePathFromValidationCommand(executed);
          return {
            stdout: resolvedPath ? `${resolvedPath}\n` : '',
            stderr: '',
            exitCode: 0,
          };
        },
      );
      const client = new BlaxelSandboxClient();

      const error = await client
        .create(
          new Manifest({
            entries: { data: entry },
          }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
        )
        .then(
          () => undefined,
          (caught: unknown) => caught,
        );

      expect(error).toBeInstanceOf(SandboxMountError);
      expect(String(error)).toContain('Blaxel cloud bucket mount failed.');
      expect(JSON.stringify(error)).not.toContain('MOUNT_SECRET_SENTINEL');
      const mountCommand = processExecMock.mock.calls
        .map(([params]) => String(params.command))
        .find(
          (executed) =>
            executed.includes(command) &&
            executed.includes('cleanup_status=$?'),
        );
      expect(mountCommand).toContain('[ "$status" -ne 0 ]');
      expect(mountCommand).toContain('exit "$cleanup_status"');
    },
  );

  test('reports mount and credential cleanup failures without leaking output', async () => {
    processExecMock.mockImplementation(
      async (params: { command?: string } = {}) => {
        const executed = String(params.command ?? '');
        if (/^rm -f -- '\/tmp\/s3fs-passwd-/u.test(executed)) {
          return {
            stdout: '',
            stderr: 'CLEANUP_SECRET_SENTINEL',
            exitCode: 1,
          };
        }
        if (executed.includes('s3fs')) {
          return {
            stdout: '',
            stderr: 'MOUNT_SECRET_SENTINEL',
            exitCode: 1,
          };
        }
        const resolvedPath = resolvedRemotePathFromValidationCommand(executed);
        return {
          stdout: resolvedPath ? `${resolvedPath}\n` : '',
          stderr: '',
          exitCode: 0,
        };
      },
    );
    const client = new BlaxelSandboxClient();
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'agent-logs',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountPath: 'mounted/logs',
          mountStrategy: new BlaxelCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('mounted/logs');

    const error = await client.create(manifest).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(SandboxMountError);
    expect(String(error)).toContain(
      'mount failed and credential cleanup could not complete',
    );
    expect((error as SandboxMountError).details).toMatchObject({
      provider: 'blaxel',
      cleanupFailed: true,
    });
    expect(JSON.stringify(error)).not.toContain('MOUNT_SECRET_SENTINEL');
    expect(JSON.stringify(error)).not.toContain('CLEANUP_SECRET_SENTINEL');
  });

  test('surfaces failed token helper termination and retains cleanup artifacts', async () => {
    processExecMock.mockImplementation(
      async (params: { command?: string } = {}) => {
        const executed = String(params.command ?? '');
        if (executed.includes('gcsfuse')) {
          return {
            stdout: '',
            stderr: 'MOUNT_SECRET_SENTINEL',
            exitCode: 1,
          };
        }
        if (executed.includes('openai_agents_kill_pidfile 1')) {
          return {
            stdout: '',
            stderr: 'CLEANUP_SECRET_SENTINEL',
            exitCode: 1,
          };
        }
        const resolvedPath = resolvedRemotePathFromValidationCommand(executed);
        return {
          stdout: resolvedPath ? `${resolvedPath}\n` : '',
          stderr: '',
          exitCode: 0,
        };
      },
    );
    const client = new BlaxelSandboxClient();

    const error = await client
      .create(
        new Manifest({
          entries: {
            data: {
              type: 'gcs_mount',
              bucket: 'private-gcs',
              accessToken: 'ya29.token',
              mountPath: 'mounted/gcs',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('mounted/gcs'),
      )
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(SandboxMountError);
    expect(String(error)).toContain(
      'mount failed and credential cleanup could not complete',
    );
    expect((error as SandboxMountError).details).toMatchObject({
      provider: 'blaxel',
      cleanupFailed: true,
    });
    expect(JSON.stringify(error)).not.toContain('MOUNT_SECRET_SENTINEL');
    expect(JSON.stringify(error)).not.toContain('CLEANUP_SECRET_SENTINEL');
    const cleanupCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find(
        (command) =>
          command.includes('openai_agents_kill_pidfile 1') &&
          !command.includes('gcsfuse'),
      );
    expect(cleanupCommand).toContain('[ "$helper_status" -eq 0 ] && rm -f --');
  });

  test('scopes S3 credential files per sandbox session', async () => {
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'agent-logs',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountPath: 'mounted/logs',
          mountStrategy: new BlaxelCloudBucketMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('mounted/logs');
    const client = new BlaxelSandboxClient({
      name: 'shared-sandbox',
    } satisfies BlaxelSandboxClientOptions);

    await client.create(manifest);
    await client.create(manifest);

    const credentialPaths = writeMock.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.startsWith('/tmp/s3fs-passwd-'));

    expect(credentialPaths).toHaveLength(2);
    expect(new Set(credentialPaths).size).toBe(2);
  });

  test('does not prepend session environment exports to cloud bucket mount commands', async () => {
    const client = new BlaxelSandboxClient({
      env: {
        VALID_ENV: 'env-value',
      },
    });

    await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'agent-logs',
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key',
            mountPath: 'mounted/logs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
    );

    const mountCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find(
        (command) =>
          command.includes('command -v s3fs') || command.includes(' s3fs '),
      );

    expect(mountCommand).toBeDefined();
    expect(mountCommand).not.toContain('export VALID_ENV=');
  });

  test('runs fuse cleanup without validating session environment exports', async () => {
    const client = new BlaxelSandboxClient({
      env: {
        VALID_ENV: 'env-value',
      },
    });

    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'agent-logs',
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key',
            mountPath: 'mounted/logs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
    );
    session.state.environment['INVALID-NAME'] = 'env-value';
    processExecMock.mockClear();

    await session.close();

    const unmountCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find((command) => command.includes('fusermount -u'));
    expect(unmountCommand).toBeDefined();
    expect(unmountCommand).not.toContain('INVALID-NAME');
  });

  test('runs mount maintenance commands from a stable working directory', async () => {
    const client = new BlaxelSandboxClient();

    const session = await client.create(
      new Manifest({
        root: '/workspace/project',
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'agent-logs',
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key',
            mountPath: 'mounted/logs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
    );
    await session.close();

    const maintenanceCalls = processExecMock.mock.calls.filter(([params]) => {
      const command = String(params.command);
      return command.includes('s3fs') || command.includes('fusermount -u');
    });

    expect(maintenanceCalls.length).toBeGreaterThan(0);
    for (const [params] of maintenanceCalls) {
      expect(params.workingDir).toBe('/');
    }
  });

  test('cleans S3 credentials and redacts failed mount output', async () => {
    processExecMock.mockImplementation(
      async (params: { command?: string } = {}) => {
        const command = String(params.command ?? '');
        if (command.includes('command -v s3fs') || command.includes(' s3fs ')) {
          return {
            stdout: '',
            stderr: 'MOUNT_SECRET_SENTINEL',
            exitCode: 1,
          };
        }
        const resolvedPath = resolvedRemotePathFromValidationCommand(command);
        return {
          stdout: resolvedPath ? `${resolvedPath}\n` : '',
          stderr: '',
          exitCode: 0,
        };
      },
    );
    const client = new BlaxelSandboxClient();

    const error = await client
      .create(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'agent-logs',
              accessKeyId: 'access-key',
              secretAccessKey: 'secret-key',
              mountPath: 'mounted/logs',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
      )
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('Blaxel cloud bucket mount failed.');
    expect(JSON.stringify(error)).not.toContain('MOUNT_SECRET_SENTINEL');

    const commands = processExecMock.mock.calls.map(([params]) =>
      String(params.command),
    );
    const mountCommandIndex = commands.findIndex((command) =>
      command.includes('s3fs'),
    );
    const cleanupCommandIndex = commands.findIndex(
      (command) =>
        command.includes('rm -f --') &&
        command.includes('/tmp/s3fs-passwd-') &&
        !command.includes('command -v s3fs') &&
        !command.includes(' s3fs '),
    );

    expect(mountCommandIndex).toBeGreaterThanOrEqual(0);
    expect(cleanupCommandIndex).toBeGreaterThan(mountCommandIndex);
    expect(commands[cleanupCommandIndex]).not.toContain('access-key');
    expect(commands[cleanupCommandIndex]).not.toContain('secret-key');
  });

  test('cleans S3 credential files when secret file writes reject', async () => {
    writeMock.mockImplementation(
      async (path: string, content: string): Promise<void> => {
        if (path.startsWith('/tmp/s3fs-passwd-')) {
          void content;
          throw new Error('RAW_SECRET_WRITE_SENTINEL');
        }
      },
    );
    const client = new BlaxelSandboxClient();

    const error = await client
      .create(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'agent-logs',
              accessKeyId: 'access-key',
              secretAccessKey: 'secret-key',
              mountPath: 'mounted/logs',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
      )
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(SandboxMountError);
    expect(String(error)).toContain('Blaxel cloud bucket mount failed.');
    expect(JSON.stringify(error)).not.toContain('RAW_SECRET_WRITE_SENTINEL');

    const commands = processExecMock.mock.calls.map(([params]) =>
      String(params.command),
    );
    const cleanupCommand = commands.find(
      (command) =>
        command.includes('rm -f --') &&
        command.includes('/tmp/s3fs-passwd-') &&
        !command.includes('command -v s3fs') &&
        !command.includes(' s3fs '),
    );

    expect(cleanupCommand).toBeDefined();
    expect(cleanupCommand).not.toContain('access-key');
    expect(cleanupCommand).not.toContain('secret-key');
    expect(
      commands.some(
        (command) =>
          command.includes('command -v s3fs') || command.includes(' s3fs '),
      ),
    ).toBe(false);
  });

  test('cleans S3 credential files after timed-out secret writes finish late', async () => {
    let resolveSecretWrite: (() => void) | undefined;
    let secretPath: string | undefined;
    writeMock.mockImplementation(
      async (path: string, content: string): Promise<void> => {
        if (path.startsWith('/tmp/s3fs-passwd-')) {
          secretPath = path;
          void content;
          await new Promise<void>((resolve) => {
            resolveSecretWrite = resolve;
          });
        }
      },
    );
    const client = new BlaxelSandboxClient({
      timeouts: {
        fileUploadTimeoutMs: 1,
      },
    });

    const error = await client
      .create(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'agent-logs',
              accessKeyId: 'access-key',
              secretAccessKey: 'secret-key',
              mountPath: 'mounted/logs',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
      )
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(SandboxMountError);
    expect(String(error)).toContain('Blaxel cloud bucket mount failed.');
    expect(JSON.stringify(error)).not.toContain('write mount secret timed out');

    expect(secretPath).toMatch(/^\/tmp\/s3fs-passwd-/u);
    const commands = processExecMock.mock.calls.map(([params]) =>
      String(params.command),
    );
    expect(
      commands.some(
        (command) =>
          command.includes('rm -f --') &&
          command.includes(secretPath as string),
      ),
    ).toBe(true);
    expect(rmMock).not.toHaveBeenCalledWith(secretPath);

    resolveSecretWrite?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(rmMock.mock.calls.some(([path]) => path === secretPath)).toBe(true);
  });

  test('rejects S3 cloud bucket mounts with partial credentials', async () => {
    const client = new BlaxelSandboxClient();

    await expect(
      client.create(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'agent-logs',
              accessKeyId: 'access-key',
              mountPath: 'mounted/logs',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('mounted/logs'),
      ),
    ).rejects.toThrow(/both accessKeyId and secretAccessKey/u);

    expect(
      processExecMock.mock.calls.some(([params]) =>
        String(params.command).includes('s3fs'),
      ),
    ).toBe(false);
  });

  test.skipIf(process.platform === 'win32').each([
    ['apk', 'installed', 0, 'mounted'],
    ['apk', 'unsupported', 1, ''],
    ['apk', 'missing', 0, 'apk download verify extract mounted'],
    ['apt', 'missing', 0, 'apt apt download verify package mounted'],
    ['apk', 'corrupt', 42, 'apk download verify'],
    ['apt', 'corrupt', 42, 'apt apt download verify'],
    ['apk', 'unpack', 44, 'apk download verify extract'],
    ['apk', 'publish', 43, 'apk download verify extract'],
  ] as const)(
    'isolates GCSFuse setup with %s (%s)',
    async (manager, scenario, exitCode, events) => {
      const useToken = scenario === 'corrupt';
      const manifest = new Manifest({
        entries: {
          data: {
            type: 'gcs_mount',
            bucket: 'fixture',
            ...(useToken ? { accessToken: 'fixture-token' } : {}),
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      });
      const session = await new BlaxelSandboxClient().create(
        useToken
          ? manifest.withInContainerMountCredentialExposureAcknowledged('data')
          : manifest,
      );
      const command = processExecMock.mock.calls
        .map(([params]) => String(params.command))
        .find((value) => value.includes('command -v gcsfuse'));
      expect(command).toBeDefined();
      checkGcsFuseSetup(command!, manager, scenario, exitCode, events);
      await session.close();
    },
  );

  test('mounts GCS buckets with service account files through gcsfuse auth', async () => {
    const client = new BlaxelSandboxClient({
      env: { PATH: '/workspace/model-bin' },
    });

    await client.create(
      new Manifest({
        entries: {
          data: {
            type: 'gcs_mount',
            bucket: 'private-gcs',
            serviceAccountFile: '/var/secrets/gcs.json',
            mountPath: 'mounted/gcs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountBroadCredentialExposureAcknowledged('mounted/gcs'),
    );

    const mountCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find((command) => command.includes('gcsfuse'));
    expect(mountCommand).toContain('--key-file=/var/secrets/gcs.json');
    expect(mountCommand).not.toContain('--anonymous-access');
    const credentialResolutionCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find((command) =>
        command.includes("/usr/bin/realpath -m -- '/var/secrets/gcs.json'"),
      );
    expect(credentialResolutionCommand).toBe(
      "PATH=/usr/bin:/bin HOME=/root LD_PRELOAD= LD_LIBRARY_PATH= LD_AUDIT= /usr/bin/realpath -m -- '/var/secrets/gcs.json'",
    );
    expect(credentialResolutionCommand).not.toContain('export PATH=');
  });

  test('mounts GCS buckets with service account credentials through secret files', async () => {
    const client = new BlaxelSandboxClient();
    const credentials = '{"type":"service_account","private_key":"secret"}';

    await client.create(
      new Manifest({
        entries: {
          data: {
            type: 'gcs_mount',
            bucket: 'private-gcs',
            serviceAccountCredentials: credentials,
            mountPath: 'mounted/gcs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/gcs'),
    );

    const mountCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find((command) => command.includes('gcsfuse'));
    expect(mountCommand).toContain('--key-file=/tmp/gcs-creds-');
    expect(mountCommand).not.toContain(credentials);
    expect(mountCommand).not.toContain('private_key');
    expect(writeMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/tmp\/gcs-creds-.*\.json$/u),
      credentials,
    );
  });

  test('mounts GCS buckets with access tokens through gcsfuse token URLs', async () => {
    const client = new BlaxelSandboxClient();

    await client.create(
      new Manifest({
        entries: {
          data: {
            type: 'gcs_mount',
            bucket: 'private-gcs',
            accessToken: 'ya29.token',
            mountPath: 'mounted/gcs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/gcs'),
    );

    const mountCommand = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .find((command) => command.includes('gcsfuse'));
    const tokenServerStart = mountCommand?.match(
      /python3\s+'?\/tmp\/gcs-access-token-[^'"\s;]+\.py'?[^\n;]*/u,
    )?.[0];
    expect(mountCommand).toContain('--token-url=unix:///tmp/gcs-access-token');
    expect(mountCommand).toContain('openai_agents_kill_pidfile()');
    expect(mountCommand).toContain(
      "openai_agents_kill_pidfile 1 '/tmp/gcs-access-token-",
    );
    expect(mountCommand).not.toContain('kill "$(cat');
    expect(mountCommand).not.toContain('"access_token":"ya29.token"');
    expect(mountCommand).not.toContain('ya29.token');
    expect(tokenServerStart).toContain('.json');
    expect(tokenServerStart).not.toContain('ya29.token');
    expect(tokenServerStart).not.toContain('access_token');
    expect(writeMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/tmp\/gcs-access-token-.*\.json$/u),
      '{"access_token":"ya29.token","token_type":"Bearer"}',
    );
    expect(mountCommand).toContain('/releases/download/v3.4.4/gcsfuse_3.4.4_');
    expect(mountCommand).toContain('$GCSFUSE_DEB_ARCH.deb');
    expect(mountCommand).toContain('x86_64|amd64) GCSFUSE_DEB_ARCH=amd64');
    expect(mountCommand).toContain('aarch64|arm64) GCSFUSE_DEB_ARCH=arm64');
    expect(mountCommand).toContain(
      '406945ecc736e8cf0eee92a617fd4a038d138c9c31e48980b99862a5f1f55bb5',
    );
    expect(mountCommand).toContain(
      '8587fe2ee274075d8ec5a363e32761bc523a72c531922a69dd35035a371fdf3a',
    );
    expect(mountCommand).toContain('sha256sum -c -');
    expect(mountCommand).not.toContain('/tmp/gcsfuse.deb');
    expect(mountCommand).not.toContain('/tmp/data.tar');
    expect(mountCommand).not.toContain(' -C /');
    expect(mountCommand).not.toContain('releases/latest');
    expect(mountCommand).not.toContain('--anonymous-access');
  });

  test('cleans GCS token artifacts when cloud bucket mount commands reject', async () => {
    processExecMock.mockImplementation(
      async (params: { command?: string } = {}) => {
        const command = String(params.command ?? '');
        if (command.includes('gcsfuse')) {
          throw new Error('transport lost');
        }
        const resolvedPath = resolvedRemotePathFromValidationCommand(command);
        return {
          stdout: resolvedPath ? `${resolvedPath}\n` : '',
          stderr: '',
          exitCode: 0,
        };
      },
    );
    const client = new BlaxelSandboxClient();

    await expect(
      client.create(
        new Manifest({
          entries: {
            data: {
              type: 'gcs_mount',
              bucket: 'private-gcs',
              accessToken: 'ya29.token',
              mountPath: 'mounted/gcs',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('mounted/gcs'),
      ),
    ).rejects.toThrow('Blaxel cloud bucket mount failed.');

    const commands = processExecMock.mock.calls.map(([params]) =>
      String(params.command),
    );
    const mountCommandIndex = commands.findIndex((command) =>
      command.includes('gcsfuse'),
    );
    const cleanupCommandIndex = commands.findIndex(
      (command) =>
        command.includes('rm -f --') &&
        command.includes('/tmp/gcs-access-token-') &&
        !command.includes('gcsfuse'),
    );
    const cleanupCommand = commands[cleanupCommandIndex];

    expect(mountCommandIndex).toBeGreaterThanOrEqual(0);
    expect(cleanupCommandIndex).toBeGreaterThan(mountCommandIndex);
    expect(cleanupCommand).toContain('openai_agents_kill_pidfile()');
    expect(cleanupCommand).toContain('.json');
    expect(cleanupCommand).toContain('.py');
    expect(cleanupCommand).toContain('.sock');
    expect(cleanupCommand).toContain('.pid');
    expect(cleanupCommand).not.toContain('ya29.token');
  });

  test('cleans GCS token artifacts when secret file writes reject', async () => {
    writeMock.mockImplementation(
      async (path: string, content: string): Promise<void> => {
        if (
          path.startsWith('/tmp/gcs-access-token-') &&
          path.endsWith('.json')
        ) {
          void content;
          throw new Error('token write lost');
        }
      },
    );
    const client = new BlaxelSandboxClient();

    const error = await client
      .create(
        new Manifest({
          entries: {
            data: {
              type: 'gcs_mount',
              bucket: 'private-gcs',
              accessToken: 'ya29.token',
              mountPath: 'mounted/gcs',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('mounted/gcs'),
      )
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(SandboxMountError);
    expect(String(error)).toContain('Blaxel cloud bucket mount failed.');
    expect(JSON.stringify(error)).not.toContain('token write lost');

    const commands = processExecMock.mock.calls.map(([params]) =>
      String(params.command),
    );
    const cleanupCommand = commands.find(
      (command) =>
        command.includes('rm -f --') &&
        command.includes('/tmp/gcs-access-token-') &&
        !command.includes('gcsfuse'),
    );

    expect(cleanupCommand).toBeDefined();
    expect(cleanupCommand).toContain('openai_agents_kill_pidfile()');
    expect(cleanupCommand).toContain('.json');
    expect(cleanupCommand).toContain('.py');
    expect(cleanupCommand).toContain('.sock');
    expect(cleanupCommand).toContain('.pid');
    expect(cleanupCommand).not.toContain('ya29.token');
    expect(commands.some((command) => command.includes('gcsfuse'))).toBe(false);
  });

  test('scopes GCS access token cleanup to each unmounted path', async () => {
    const client = new BlaxelSandboxClient();

    const session = await client.create(
      new Manifest({
        entries: {
          first: {
            type: 'gcs_mount',
            bucket: 'private-gcs-a',
            accessToken: 'token-a',
            mountPath: 'mounted/gcs-a',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
          second: {
            type: 'gcs_mount',
            bucket: 'private-gcs-b',
            accessToken: 'token-b',
            mountPath: 'mounted/gcs-b',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged(
        'mounted/gcs-a',
        'mounted/gcs-b',
      ),
    );
    await session.close();

    const unmountCommands = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .filter((command) => command.includes('fusermount -u'));
    const combinedUnmounts = unmountCommands.join('\n');

    expect(unmountCommands).toHaveLength(2);
    expect(combinedUnmounts).not.toContain('/tmp/gcs-access-token-*.pid');
    expect(combinedUnmounts).not.toContain('for pidfile');
    expect(combinedUnmounts).toContain('openai_agents_kill_pidfile()');
    expect(combinedUnmounts).toContain(
      "openai_agents_kill_pidfile 1 '/tmp/gcs-access-token-",
    );
    expect(combinedUnmounts).toContain('helper_status=$?');
    expect(combinedUnmounts).not.toContain('kill "$(cat');
    const pidPaths = [
      ...combinedUnmounts.matchAll(/\/tmp\/gcs-access-token-[^'"\s;]+\.pid/gu),
    ].map(([path]) => path);
    const payloadPaths = [
      ...combinedUnmounts.matchAll(/\/tmp\/gcs-access-token-[^'"\s;]+\.json/gu),
    ].map(([path]) => path);
    expect(new Set(pidPaths).size).toBe(2);
    expect(new Set(payloadPaths).size).toBe(2);
  });

  test('does not accept cleanup when a tracked GCS token server remains active', async () => {
    const client = new BlaxelSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 'gcs_mount',
            bucket: 'private-gcs',
            accessToken: 'ya29.token',
            mountPath: 'mounted/gcs',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('mounted/gcs'),
    );
    processExecMock.mockClear();
    processExecMock.mockResolvedValue({
      stdout: '',
      stderr: 'token server still active',
      exitCode: 1,
    });

    await expect(session.close()).rejects.toThrow(
      'failed to unmount an active FUSE mount',
    );
    expect(deleteMock).not.toHaveBeenCalled();
    const unmountCommand = String(
      processExecMock.mock.calls.find(([params]) =>
        String(params.command).includes('fusermount -u'),
      )?.[0].command,
    );
    expect(unmountCommand).toContain(
      "openai_agents_kill_pidfile 1 '/tmp/gcs-access-token-",
    );
    expect(unmountCommand).toContain('helper_status=$?');
  });

  test('uses collision-proof temp artifact ids for cloud bucket mounts', async () => {
    const client = new BlaxelSandboxClient();

    await client.create(
      new Manifest({
        entries: {
          plus: {
            type: 'gcs_mount',
            bucket: 'private-gcs-plus',
            accessToken: 'token-plus',
            mountPath: 'a+b',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
          slash: {
            type: 'gcs_mount',
            bucket: 'private-gcs-slash',
            accessToken: 'token-slash',
            mountPath: 'a/b',
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('a+b', 'a/b'),
    );

    const mountCommands = processExecMock.mock.calls
      .map(([params]) => String(params.command))
      .filter((command) => command.includes('gcsfuse'));
    const socketPaths = mountCommands.flatMap((command) =>
      [...command.matchAll(/\/tmp\/gcs-access-token-[^'"\s;]+\.sock/gu)].map(
        ([path]) => path,
      ),
    );

    expect(mountCommands).toHaveLength(2);
    expect(new Set(socketPaths).size).toBe(2);
    expect(socketPaths.join('\n')).not.toContain(
      '/tmp/gcs-access-token-workspace_a_b.sock',
    );
  });

  test('keeps GCS access token socket paths under Unix socket limits', async () => {
    const client = new BlaxelSandboxClient();
    const longMountPath = Array.from(
      { length: 16 },
      (_, index) => `segment-${index}`,
    ).join('/');

    await client.create(
      new Manifest({
        entries: {
          long: {
            type: 'gcs_mount',
            bucket: 'private-gcs-long',
            accessToken: 'token-long',
            mountPath: longMountPath,
            mountStrategy: new BlaxelCloudBucketMountStrategy(),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged(longMountPath),
    );

    const socketPaths = processExecMock.mock.calls.flatMap(([params]) =>
      [
        ...String(params.command).matchAll(
          /\/tmp\/gcs-access-token-[^'"\s;]+\.sock/gu,
        ),
      ].map(([path]) => path),
    );

    expect(socketPaths.length).toBeGreaterThan(0);
    for (const socketPath of socketPaths) {
      expect(socketPath.length).toBeLessThanOrEqual(107);
    }
  });

  test('reports unsupported Blaxel drive mounts when the drives API is missing', async () => {
    createSandboxMock.mockResolvedValueOnce({
      name: 'blaxel-test',
      url: 'https://sandbox.blaxel.test',
      process: {
        exec: processExecMock,
      },
      fs: {
        mkdir: mkdirMock,
        write: writeMock,
        writeBinary: writeBinaryMock,
        read: readMock,
        readBinary: readBinaryMock,
        rm: rmMock,
      },
      previews: {
        createIfNotExists: createPreviewMock,
      },
      delete: deleteMock,
    });
    const client = new BlaxelSandboxClient();

    await expect(
      client.create(
        new Manifest({
          entries: {
            drive: new BlaxelDriveMount({
              driveName: 'agent-drive',
              mountPath: 'mounted/drive',
              mountStrategy: new BlaxelDriveMountStrategy(),
            }),
          },
        }),
      ),
    ).rejects.toThrow('Blaxel drive mounts require the sandbox drives API.');
    expect(driveMountMock).not.toHaveBeenCalled();
  });

  function driveManifest(driveReadOnly: boolean) {
    return new Manifest({
      entries: {
        drive: new BlaxelDriveMount({
          driveName: 'agent-drive',
          driveReadOnly,
        }),
      },
    });
  }

  test.each([true, false])(
    'rejects explicit drive mount failure with driveReadOnly=%s',
    async (readOnly) => {
      driveMountMock.mockResolvedValueOnce({ success: false, readOnly: false });
      const client = new BlaxelSandboxClient();
      await expect(client.create(driveManifest(readOnly))).rejects.toThrow(
        'Blaxel drive mount failed',
      );
      expect(driveMountMock).toHaveBeenCalledOnce();
      expect(driveUnmountMock).not.toHaveBeenCalled();
      expect(deleteMock).toHaveBeenCalledOnce();
    },
  );

  function reuseSandboxWithDrives(mounts: (typeof existingDrive)[]) {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const { sandbox, list } = sandboxWithDrives(mounts);
    getMock.mockResolvedValue(sandbox);
    return list;
  }

  function sandboxWithDrives(mounts: (typeof existingDrive)[]) {
    // The SDK exposes list and takes a single mount request object.
    const active = new Map(mounts.map((mount) => [mount.mountPath, mount]));
    const list = vi.fn<() => Promise<unknown[]>>(async () => [
      ...active.values(),
    ]);
    const sandbox = makeSandbox({
      drives: {
        list,
        async mount(request: typeof existingDrive) {
          const result = await driveMountMock(request);
          if (result?.success !== false && !active.has(request.mountPath)) {
            active.set(request.mountPath, {
              ...request,
              readOnly: result?.readOnly ?? request.readOnly,
            });
          }
          return result;
        },
        async unmount(path: string) {
          const result = await driveUnmountMock(path);
          if (result?.success !== false) active.delete(path);
          return result;
        },
      },
    });
    return { sandbox, list, active };
  }

  const existingDrive = {
    mountPath: '/workspace/first',
    driveName: 'first',
    drivePath: '/',
    readOnly: false,
  };

  test('rejects shared drive mounts when the provider cannot list targets', async () => {
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({ name: 'shared' });
    await expect(client.create(driveManifest(true))).rejects.toThrow(
      'Cannot verify existing Blaxel drives',
    );
    expect(driveMountMock).not.toHaveBeenCalled();
    expect(driveUnmountMock).not.toHaveBeenCalled();
  });

  test.each(['created', 'borrowed'])(
    'protects a %s sandbox while a peer drive request is pending and after its reply is lost',
    async (source) => {
      const { sandbox } = sandboxWithDrives([]);
      getMock.mockResolvedValue(sandbox);
      const client = new BlaxelSandboxClient({ name: 'uncertain-' + source });
      if (source === 'created') {
        createSandboxMock.mockResolvedValueOnce({
          ...sandbox,
          metadata: {
            ...sandbox.metadata,
            createdAt: '2026-04-28T00:00:00.123Z',
          },
        });
      } else {
        createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      }
      const first = await client.create(new Manifest());
      createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      const peer = await client.create(new Manifest());

      // Create can return more precision than get, even before the first Drive lookup.
      const archive = makeTarArchive([]);
      let finish!: () => void;
      readBinaryMock.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = () => resolve(archive);
        }),
      );
      const saving = first.persistWorkspace();
      await vi.waitFor(() => expect(readBinaryMock).toHaveBeenCalledOnce());
      try {
        await expect(peer.applyManifest(driveManifest(false))).rejects.toThrow(
          /in progress/,
        );
        expect(driveMountMock).not.toHaveBeenCalled();
      } finally {
        finish();
        await expect(saving).resolves.toEqual(archive);
      }
      let started!: () => void;
      let lose!: () => void;
      const pending = new Promise<void>((resolve) => {
        started = resolve;
      });
      driveMountMock.mockImplementationOnce(async () => {
        started();
        return new Promise((_, reject) => {
          lose = () => reject(new Error('mount response lost'));
        });
      });
      const attach = first.applyManifest(driveManifest(false));
      await pending;
      try {
        await expect(peer.persistWorkspace()).rejects.toThrow(/in progress/);
      } finally {
        lose();
        await expect(attach).rejects.toThrow(/mount response lost/);
      }
      await expect(peer.hydrateWorkspace(makeTarArchive([]))).rejects.toThrow(
        /uncertain/,
      );
      expect(deleteMock).not.toHaveBeenCalled();
      expect(readBinaryMock).toHaveBeenCalledOnce();
      expect(writeBinaryMock).not.toHaveBeenCalled();
    },
  );

  test('only the first live client acquires a shared drive during identical concurrent mounts', async () => {
    const list = reuseSandboxWithDrives([]);
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const first = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    const second = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    let finish!: () => void;
    driveMountMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ success: true, readOnly: false });
      }),
    );
    const acquiring = first.applyManifest(driveManifest(false));
    await vi.waitFor(() => expect(driveMountMock).toHaveBeenCalledOnce());
    const borrowing = second.applyManifest(driveManifest(false));
    // Give the second client a turn while the first mount is still pending.
    await new Promise((resolve) => setImmediate(resolve));
    finish();
    await Promise.all([acquiring, borrowing]);
    await second.close();
    expect(driveUnmountMock).not.toHaveBeenCalled();
    expect(await list()).toMatchObject([
      { mountPath: '/workspace/drive', readOnly: false },
    ]);
    expect(driveMountMock).toHaveBeenCalledOnce();
    await first.close();
    expect(await list()).toEqual([]);
  });

  test('rejects an echoed read-only mode when an external writable mount wins', async () => {
    // An independent process mounts between our empty preflight and the SDK response.
    const peer = {
      ...existingDrive,
      mountPath: '/workspace/drive',
      driveName: 'agent-drive',
    };
    const list = reuseSandboxWithDrives([peer]);
    list.mockResolvedValueOnce([]);
    const reader = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    let finish!: () => void;
    driveMountMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ success: true, readOnly: true });
      }),
    );
    const applying = reader.applyManifest(driveManifest(true));
    await vi.waitFor(() => expect(driveMountMock).toHaveBeenCalledOnce());
    try {
      await expect(reader.execCommand({ cmd: 'ls' })).rejects.toThrow(
        'Sandbox session is unavailable',
      );
    } finally {
      finish();
    }
    await expect(applying).rejects.toThrow('already mounted');
    expect(reader.state.manifest.entries).not.toHaveProperty('drive');
    await reader.close();
    expect(driveUnmountMock).not.toHaveBeenCalled();
    expect(await list()).toEqual([peer]);
  });

  test('rejects an unconfirmed drive without claiming the target for cleanup', async () => {
    const list = reuseSandboxWithDrives([]);
    list.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const client = new BlaxelSandboxClient({ name: 'shared' });
    await expect(client.create(driveManifest(true))).rejects.toThrow(
      'Cannot verify the mounted Blaxel drive',
    );
    expect(driveUnmountMock).not.toHaveBeenCalled();
  });

  test('rechecks an unverified drive during failed shared creation and rolls it back', async () => {
    const list = reuseSandboxWithDrives([existingDrive]);
    list
      .mockResolvedValueOnce([existingDrive])
      .mockResolvedValueOnce([existingDrive])
      .mockRejectedValueOnce(new Error('listing failed'));
    const client = new BlaxelSandboxClient({ name: 'shared' });
    await expect(client.create(twoDriveManifest())).rejects.toThrow(
      'listing failed',
    );
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/second',
    );
    expect(await list()).toEqual([existingDrive]);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('does not detach a conflicting peer after drive verification fails', async () => {
    const peer = {
      ...existingDrive,
      mountPath: '/workspace/drive',
      driveName: 'agent-drive',
    };
    const list = reuseSandboxWithDrives([peer]);
    list
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('listing failed'));
    const client = new BlaxelSandboxClient({ name: 'shared' });
    await expect(client.create(driveManifest(true))).rejects.toThrow(
      'listing failed',
    );
    expect(driveUnmountMock).not.toHaveBeenCalled();
    expect(await list()).toEqual([peer]);
  });

  test('retains a pending drive check until cleanup can verify the target', async () => {
    const list = reuseSandboxWithDrives([]);
    const client = new BlaxelSandboxClient({ name: 'shared' });
    const session = await client.create(new Manifest());
    const failure = new Error('listing failed');
    list.mockResolvedValueOnce([]).mockRejectedValue(failure);
    await expect(
      session.applyManifest(driveManifest(true)),
    ).rejects.toMatchObject({
      cause: failure,
      details: { cleanupFailed: true },
    });
    await expect(session.execCommand({ cmd: 'ls' })).rejects.toThrow(
      'Sandbox session is unavailable',
    );
    expect(driveUnmountMock).not.toHaveBeenCalled();
    list.mockResolvedValue([
      {
        mountPath: '/workspace/drive',
        driveName: 'agent-drive',
        drivePath: '/',
        readOnly: true,
      },
    ]);
    await session.close();
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/drive',
    );
  });

  test.each([
    { drivePath: '/project files', listedPath: '/project\\040files' },
    { drivePath: '/project#1', listedPath: '/project\\0431' },
    { drivePath: '/project files//', listedPath: '/project\\040files' },
    // A space in a replacement path must not match the original literal backslash and digits.
    {
      drivePath: '/project\\040files',
      listedPath: '/project\\134040files',
      replacement: '/project\\040files',
    },
  ])(
    'checks escaped shared drive paths before cleanup for $drivePath',
    async ({ drivePath, listedPath, replacement }) => {
      const { sandbox, active, list } = sandboxWithDrives([]);
      createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      getMock.mockResolvedValue(sandbox);
      const listed = { ...existingDrive, drivePath: listedPath };
      driveMountMock.mockImplementationOnce(async () => {
        // Blaxel returns the mount source from /proc/mounts verbatim.
        active.set(listed.mountPath, listed);
        return { success: true };
      });
      const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
        new Manifest({
          entries: {
            first: new BlaxelDriveMount({ driveName: 'first', drivePath }),
          },
        }),
      );
      expect(driveMountMock).toHaveBeenCalledExactlyOnceWith({
        ...existingDrive,
        drivePath,
      });
      if (replacement)
        active.set(listed.mountPath, { ...listed, drivePath: replacement });
      await session.close();
      if (replacement) {
        expect(await list()).toEqual([
          { ...existingDrive, drivePath: replacement },
        ]);
        expect(driveUnmountMock).not.toHaveBeenCalled();
      } else {
        expect(await list()).toEqual([]);
        expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
          listed.mountPath,
        );
      }
    },
  );

  test.each(['/logs/2026-12-21T00:34', '/project\u3000files'])(
    'rejects a shared drive path that Blaxel cannot list before attaching it (%s)',
    async (drivePath) => {
      reuseSandboxWithDrives([]);
      const client = new BlaxelSandboxClient({ name: 'shared' });
      await expect(
        client.create(
          new Manifest({
            entries: {
              first: new BlaxelDriveMount({ driveName: 'first', drivePath }),
            },
          }),
        ),
      ).rejects.toThrow('Blaxel cannot reliably list');
      expect(driveMountMock).not.toHaveBeenCalled();
      expect(driveUnmountMock).not.toHaveBeenCalled();
    },
  );

  test('rolls back only the surviving acquisition after a sibling disappears during verification', async () => {
    const list = reuseSandboxWithDrives([]);
    const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    const read = list.getMockImplementation()!;
    driveMountMock
      .mockResolvedValueOnce({ success: true })
      .mockImplementationOnce(async () => {
        // An external client takes the original source again after this observation.
        list.mockImplementationOnce(async () => (await read()).slice(1));
        return { success: true };
      });
    await expect(session.applyManifest(twoDriveManifest())).rejects.toThrow();
    await session.close();
    expect(session.state.manifest.entries).not.toHaveProperty('second');
    expect(await list()).toEqual([existingDrive]);
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/second',
    );
  });

  test.each(['absent', 'replaced', 'duplicate'])(
    'retains observed loss (%s) across sibling cleanup',
    async (kind) => {
      const list = reuseSandboxWithDrives([]);
      const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
        twoDriveManifest(),
      );
      const [, second] = await list();
      const other = { ...existingDrive, driveName: 'peer' };
      const rows =
        kind === 'absent'
          ? []
          : kind === 'duplicate'
            ? [existingDrive, other]
            : [other];
      list.mockResolvedValueOnce([...rows, second]);
      await session.close();
      expect(await list()).toEqual([existingDrive]);
      expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
        '/workspace/second',
      );
    },
  );

  test('retries an uncertain drive without reviving a replaced sibling', async () => {
    const list = reuseSandboxWithDrives([]);
    const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
      twoDriveManifest(),
    );
    const [first, second] = (await list()) as (typeof existingDrive)[];
    const unknown = { ...second, readOnly: undefined };
    list.mockResolvedValueOnce([unknown, { ...first, driveName: 'peer' }]);
    await expect(session.close()).rejects.toThrow('failed to unmount');
    expect(driveUnmountMock).not.toHaveBeenCalled();
    await session.close();
    expect(await list()).toEqual([existingDrive]);
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/second',
    );
  });

  test('an unaddressable row cannot hide explicit replacement or prove absence', async () => {
    const list = reuseSandboxWithDrives([]);
    const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
      twoDriveManifest(),
    );
    list.mockResolvedValueOnce([{}, { ...existingDrive, driveName: 'peer' }]);
    await expect(session.close()).rejects.toThrow('failed to unmount');
    expect(driveUnmountMock).not.toHaveBeenCalled();
    await session.close();
    expect(await list()).toEqual([existingDrive]);
  });

  test('a delayed sibling listing cannot retire a newer client acquisition', async () => {
    const list = reuseSandboxWithDrives([]);
    createSandboxMock.mockRejectedValue(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({ name: 'shared' });
    const first = await client.create(driveManifest(false));
    const other = await client.create(new Manifest());
    let finish!: () => void;
    list.mockClear().mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve([]);
      }),
    );
    const applying = other.applyManifest(
      new Manifest({
        entries: { first: new BlaxelDriveMount({ driveName: 'first' }) },
      }),
    );
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    await first.close();
    const newer = await client.create(driveManifest(false));
    finish();
    await applying;
    await other.close();
    expect(await list()).toHaveLength(1);
    await newer.close();
    expect(await list()).toEqual([]);
  });

  test('preserves a peer replacement before the first rollback', async () => {
    const { sandbox, list, active } = sandboxWithDrives([]);
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    getMock.mockResolvedValue(sandbox);
    const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    const peer = { ...existingDrive, driveName: 'peer' };
    driveMountMock
      .mockResolvedValueOnce({ success: true })
      .mockImplementationOnce(async () => {
        active.set(peer.mountPath, peer);
        return { success: false };
      });
    await expect(session.applyManifest(twoDriveManifest())).rejects.toThrow(
      'Blaxel drive mount failed',
    );
    await session.close();
    expect(await list()).toEqual([peer]);
    expect(driveUnmountMock).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'protects an identical reacquisition after absence when the next mount returns success=%s',
    async (success) => {
      const { sandbox, list, active } = sandboxWithDrives([]);
      createSandboxMock.mockRejectedValue(sandboxAlreadyExistsError());
      getMock.mockResolvedValue(sandbox);
      const first = await new BlaxelSandboxClient({ name: 'shared' }).create(
        new Manifest(),
      );
      // The same provider can omit optional ownership metadata for a peer.
      const peer = {
        ...sandbox,
        metadata: {
          name: sandbox.metadata.name,
          createdAt: sandbox.metadata.createdAt,
        },
      };
      getMock.mockResolvedValueOnce(peer);
      const second = await new BlaxelSandboxClient({ name: 'shared' }).create(
        new Manifest(),
      );
      driveMountMock
        .mockResolvedValueOnce({ success: true })
        .mockImplementationOnce(async () => {
          // Another provider client removed the original mount before the second client acquired it.
          active.delete(existingDrive.mountPath);
          await second.applyManifest(
            new Manifest({
              entries: { first: new BlaxelDriveMount({ driveName: 'first' }) },
            }),
          );
          return { success };
        });
      await expect(first.applyManifest(twoDriveManifest())).rejects.toThrow(
        success
          ? 'conflicts with sandbox cleanup'
          : 'Blaxel drive mount failed',
      );
      await first.close();
      expect(await list()).toEqual([existingDrive]);
      expect(driveUnmountMock).not.toHaveBeenCalledWith(
        existingDrive.mountPath,
      );
      getMock.mockResolvedValueOnce(peer);
      await second.close();
      expect(await list()).toEqual([]);
      expect(driveUnmountMock).toHaveBeenLastCalledWith(
        existingDrive.mountPath,
      );
    },
  );

  test('rejects a borrowed external drive when a local client reacquires and releases it before publication', async () => {
    const { sandbox, list, active } = sandboxWithDrives([existingDrive]);
    createSandboxMock.mockRejectedValue(sandboxAlreadyExistsError());
    getMock.mockResolvedValue(sandbox);
    const borrower = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    const owner = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    driveMountMock.mockImplementationOnce(async () => {
      // The external mount disappears while the borrower is attaching the second drive.
      active.delete(existingDrive.mountPath);
      await owner.applyManifest(
        new Manifest({
          entries: { first: new BlaxelDriveMount({ driveName: 'first' }) },
        }),
      );
      await owner.close();
      return { success: true };
    });
    await expect(borrower.applyManifest(twoDriveManifest())).rejects.toThrow(
      'conflicts with sandbox cleanup',
    );
    expect(borrower.state.manifest.entries).not.toHaveProperty('first');
    expect(await list()).toEqual([]);
    await borrower.close();
    expect(driveUnmountMock.mock.calls.map(([path]) => path)).toEqual([
      '/workspace/first',
      '/workspace/second',
    ]);
  });

  test('rolls back the second drive when a borrowed first drive detaches just before publication', async () => {
    const list = reuseSandboxWithDrives([]);
    const owner = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest({
        entries: { first: new BlaxelDriveMount({ driveName: 'first' }) },
      }),
    );
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const borrower = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    let closing!: Promise<void>;
    const read = list.getMockImplementation()!;
    driveMountMock.mockImplementationOnce(async () => {
      list.mockImplementationOnce(async () => {
        // Let the list and drive status continuations run before shutdown races publication.
        const snapshot = await read();
        queueMicrotask(async () => {
          await Promise.resolve();
          await Promise.resolve();
          closing = owner.shutdown();
        });
        return snapshot;
      });
      return { success: true };
    });
    await expect(borrower.applyManifest(twoDriveManifest())).rejects.toThrow(
      'conflicts with sandbox cleanup',
    );
    await closing;
    expect(borrower.state.manifest.entries).not.toHaveProperty('second');
    expect(await list()).toEqual([]);
    await borrower.applyManifest(twoDriveManifest());
    expect(await list()).toHaveLength(2);
    await borrower.close();
    expect(await list()).toEqual([]);
  });

  test('a lost rollback response cannot authorize a retry against a newer acquisition', async () => {
    const { sandbox, list, active } = sandboxWithDrives([]);
    createSandboxMock.mockRejectedValue(sandboxAlreadyExistsError());
    getMock.mockResolvedValue(sandbox);
    const first = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    const second = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    driveMountMock
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false });
    let fail!: () => void;
    driveUnmountMock.mockImplementationOnce(
      (path) =>
        new Promise((_, reject) => {
          // The remote DELETE succeeded but the client has not received the response.
          active.delete(path);
          fail = () => reject(new Error('response lost'));
        }),
    );
    const applying = expect(
      first.applyManifest(twoDriveManifest()),
    ).rejects.toThrow('Blaxel drive mount failed');
    await vi.waitFor(() => expect(driveUnmountMock).toHaveBeenCalledOnce());
    try {
      await second.applyManifest(
        new Manifest({
          entries: { first: new BlaxelDriveMount({ driveName: 'first' }) },
        }),
      );
    } finally {
      fail();
    }
    await applying;
    await first.close();
    expect(await list()).toEqual([existingDrive]);
    expect(driveUnmountMock).toHaveBeenCalledOnce();
    await second.close();
    expect(await list()).toEqual([]);
  });

  test.each(['empty', 'replaced'])(
    'stops rollback retries when an external target is %s after a lost response',
    async (target) => {
      const { sandbox, list, active } = sandboxWithDrives([]);
      createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      getMock.mockResolvedValue(sandbox);
      const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
        new Manifest(),
      );
      const peer = { ...existingDrive, driveName: 'other' };
      driveMountMock
        .mockResolvedValueOnce({ success: true })
        .mockResolvedValueOnce({ success: false });
      driveUnmountMock.mockImplementationOnce(async (path) => {
        active.delete(path);
        // An external client does not participate in the adapter's local queue.
        if (target === 'replaced') active.set(path, peer);
        throw new Error('response lost');
      });
      await expect(session.applyManifest(twoDriveManifest())).rejects.toThrow(
        'Blaxel drive mount failed',
      );
      await session.close();
      expect(await list()).toEqual(target === 'replaced' ? [peer] : []);
      expect(driveUnmountMock).toHaveBeenCalledOnce();
    },
  );

  test('rejects a Runner resume if the live manifest changed during provider lookup', async () => {
    const { sandbox, list } = sandboxWithDrives([existingDrive]);
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    getMock.mockResolvedValue(sandbox);
    const client = new BlaxelSandboxClient({ name: 'shared' });
    const manifest = new Manifest({
      entries: { first: new BlaxelDriveMount({ driveName: 'first' }) },
    });
    const session = await client.create(manifest);
    const agent = new SandboxAgent({
      name: 'Worker',
      model: new ScriptedModel([[assistantMessage('done')]]),
      defaultManifest: manifest,
    });
    getMock.mockImplementationOnce(async () => {
      await session.applyManifest(twoDriveManifest());
      return sandbox;
    });
    await expect(
      new Runner({ tracingDisabled: true }).run(agent, 'Hello', {
        sandbox: { client, sessionState: session.state },
      }),
    ).rejects.toThrow('Sandbox manifest changed');
    expect(await list()).toHaveLength(2);
    expect(driveUnmountMock).not.toHaveBeenCalled();
    await session.close();
    expect(await list()).toEqual([existingDrive]);
  });

  test('Runner preserves live drive cleanup across rebinding and rejects serialized ownership', async () => {
    const list = reuseSandboxWithDrives([existingDrive]);
    const client = new BlaxelSandboxClient({ name: 'shared' });
    const session = await client.create(twoDriveManifest());
    const serialized = await client.serializeSessionState(session.state);
    const other = new BlaxelSandboxClient({ name: 'shared' });
    const restored = await other.deserializeSessionState(
      JSON.parse(JSON.stringify(serialized)),
    );
    const agent = new SandboxAgent({
      name: 'Worker',
      model: new ScriptedModel([[assistantMessage('done')]]),
      defaultManifest: twoDriveManifest(),
    });
    const runner = new Runner({ tracingDisabled: true });
    getMock.mockClear();
    await expect(
      runner.run(agent, 'Hello', {
        sandbox: { client: other, sessionState: restored },
      }),
    ).rejects.toThrow('live session state');
    expect(getMock).not.toHaveBeenCalled();
    expect(driveUnmountMock).not.toHaveBeenCalled();

    const result = await runner.run(agent, 'Hello', {
      sandbox: { client: other, sessionState: session.state },
    });
    expect(result.finalOutput).toBe('done');
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/second',
    );
    await session.close();
    expect(driveUnmountMock).toHaveBeenCalledOnce();
    expect(await list()).toEqual([existingDrive]);
  });

  test('checks the actual drive mode when another client mounts in an owned sandbox', async () => {
    const { owner, borrower } = await mountThroughSecondClient();
    await expect(owner.applyManifest(driveManifest(true))).rejects.toThrow(
      'already mounted',
    );
    expect(driveMountMock).toHaveBeenCalledOnce();
    expect(driveUnmountMock).not.toHaveBeenCalled();
    await borrower.close();
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/drive',
    );
    await owner.delete();
  });

  test('protects a peer mount during owner rollback and resume', async () => {
    const { client, owner, list } = await mountThroughSecondClient();
    const entries = {
      drive: new BlaxelDriveMount({ driveName: 'agent-drive' }),
      second: new BlaxelDriveMount({ driveName: 'second' }),
    };
    await expect(
      owner.applyManifest(
        new Manifest({
          entries: {
            ...entries,
            third: new BlaxelDriveMount({ driveName: 'third' }),
          },
        }),
      ),
    ).rejects.toThrow('Blaxel drive mount failed');
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/second',
    );
    expect(await list()).toMatchObject([{ mountPath: '/workspace/drive' }]);

    await owner.applyManifest(new Manifest({ entries }));
    const resumed = await client.resume(owner.state);
    await resumed.delete();
    expect(driveUnmountMock.mock.calls.map(([path]) => path)).toEqual([
      '/workspace/second',
      '/workspace/second',
    ]);
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  async function mountThroughSecondClient() {
    const { sandbox, list } = sandboxWithDrives([]);
    driveMountMock.mockImplementation(async (request) => ({
      success: request.driveName !== 'third',
      readOnly: request.readOnly,
    }));
    createSandboxMock
      .mockResolvedValueOnce(sandbox)
      .mockRejectedValueOnce(sandboxAlreadyExistsError());
    getMock.mockResolvedValue(sandbox);
    const client = new BlaxelSandboxClient({
      name: 'shared',
      pauseOnExit: true,
    });
    const owner = await client.create(new Manifest());
    const borrower = await new BlaxelSandboxClient({ name: 'shared' }).create(
      driveManifest(false),
    );
    expect(owner.state.ownsSandbox).toBe(true);
    expect(borrower.state.ownsSandbox).toBe(false);
    return { client, owner, borrower, list };
  }

  test('rolls back only the newly attached drive in a shared sandbox', async () => {
    reuseSandboxWithDrives([existingDrive]);
    const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    driveMountMock.mockImplementation(async ({ driveName }) => ({
      success: driveName !== 'third',
    }));
    await expect(
      session.applyManifest(
        new Manifest({
          entries: {
            first: new BlaxelDriveMount({ driveName: 'first' }),
            second: new BlaxelDriveMount({ driveName: 'second' }),
            third: new BlaxelDriveMount({ driveName: 'third' }),
          },
        }),
      ),
    ).rejects.toThrow('Blaxel drive mount failed');
    await session.close();
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/second',
    );
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('keeps a matching shared drive through close and resume', async () => {
    reuseSandboxWithDrives([{ ...existingDrive, drivePath: '/projects' }]);
    const client = new BlaxelSandboxClient({ name: 'shared' });
    const session = await client.create(
      new Manifest({
        entries: {
          first: new BlaxelDriveMount({
            driveName: 'first',
            drivePath: '/projects/',
          }),
        },
      }),
    );
    const resumed = await client.resume(session.state);
    await resumed.close();
    await session.close();
    expect(driveMountMock).not.toHaveBeenCalled();
    expect(driveUnmountMock).not.toHaveBeenCalled();
  });

  test('shares only acquired drives across live resume of the same sandbox', async () => {
    reuseSandboxWithDrives([existingDrive]);
    const client = new BlaxelSandboxClient({
      name: 'shared',
      pauseOnExit: true,
    });
    const session = await client.create(twoDriveManifest());
    await session.close();
    expect(driveUnmountMock).not.toHaveBeenCalled();

    const resumed = await client.resume(session.state);
    await resumed.delete();
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/second',
    );
    await session.delete();
    expect(driveUnmountMock).toHaveBeenCalledOnce();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('rejects a shared mount when shutdown completes during drive lookup', async () => {
    const list = reuseSandboxWithDrives([]);
    const client = new BlaxelSandboxClient({ name: 'shared' });
    const session = await client.create(new Manifest());
    let finish!: (mounts: unknown[]) => void;
    list.mockReturnValueOnce(
      new Promise<unknown[]>((resolve) => {
        finish = resolve;
      }),
    );
    const applying = session.applyManifest(driveManifest(false));
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    await session.shutdown();
    await session.delete();
    finish([]);
    await expect(applying).rejects.toThrow('conflicts with sandbox cleanup');
    expect(driveMountMock).not.toHaveBeenCalled();
  });

  test('rolls back a late shared mount that finishes after shutdown', async () => {
    reuseSandboxWithDrives([]);
    const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    let finish!: () => void;
    driveMountMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const applying = session.applyManifest(driveManifest(false));
    await vi.waitFor(() => expect(driveMountMock).toHaveBeenCalledOnce());
    await session.shutdown();
    finish();
    await expect(applying).rejects.toThrow('conflicts with sandbox cleanup');
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/drive',
    );
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('rejects a matching listing returned after another client detached the drive', async () => {
    const list = reuseSandboxWithDrives([]);
    const first = await new BlaxelSandboxClient({ name: 'shared' }).create(
      driveManifest(false),
    );
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    const second = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    const snapshot = await list();
    let finish!: () => void;
    list.mockClear().mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(snapshot);
      }),
    );
    const applying = second.applyManifest(driveManifest(false));
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    await first.shutdown();
    finish();
    await expect(applying).rejects.toThrow('conflicts with sandbox cleanup');
    expect(second.state.manifest.entries).not.toHaveProperty('drive');
    await second.applyManifest(driveManifest(false));
    expect(await list()).toEqual(snapshot);
    await second.close();
  });

  test.each(['resumed handle', 'independent client'])(
    'rejects remount during a shared detach and allows retry on the %s',
    async (source) => {
      reuseSandboxWithDrives([]);
      const client = new BlaxelSandboxClient({ name: 'shared' });
      const session = await client.create(driveManifest(false));
      createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      const resumed =
        source === 'resumed handle'
          ? await client.resume(session.state)
          : await new BlaxelSandboxClient({ name: 'shared' }).create(
              new Manifest(),
            );
      let finish!: () => void;
      driveUnmountMock.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      const closing = session.shutdown();
      await vi.waitFor(() => expect(driveUnmountMock).toHaveBeenCalledOnce());
      try {
        await expect(
          resumed.applyManifest(driveManifest(false)),
        ).rejects.toThrow('conflicts with sandbox cleanup');
        expect(driveMountMock).toHaveBeenCalledOnce();
      } finally {
        finish();
        await closing;
      }
      await resumed.applyManifest(driveManifest(false));
      await resumed.close();
      expect(driveMountMock).toHaveBeenCalledTimes(2);
      expect(driveUnmountMock).toHaveBeenCalledTimes(2);
      expect(deleteMock).not.toHaveBeenCalled();
    },
  );

  test('rejects shared updates until partial cleanup succeeds and retries only failed detaches', async () => {
    reuseSandboxWithDrives([]);
    const client = new BlaxelSandboxClient({ name: 'shared' });
    const session = await client.create(twoDriveManifest());
    driveUnmountMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('busy'));
    await expect(session.shutdown()).rejects.toThrow(
      'failed to unmount an active drive',
    );
    const resumed = await client.resume(session.state);
    await expect(resumed.applyManifest(twoDriveManifest())).rejects.toThrow(
      'conflicts with sandbox cleanup',
    );
    expect(driveMountMock).toHaveBeenCalledTimes(2);
    await session.delete();
    expect(driveUnmountMock.mock.calls.map(([path]) => path)).toEqual([
      '/workspace/second',
      '/workspace/first',
      '/workspace/first',
    ]);
    await resumed.applyManifest(twoDriveManifest());
    await session.delete();
    expect(driveUnmountMock).toHaveBeenCalledTimes(3);
    await resumed.close();
    expect(driveUnmountMock).toHaveBeenCalledTimes(5);
  });

  test.each(['acquired', 'borrowed'])(
    'rejects a mixed manifest when shutdown removes its %s drive during a bucket mount',
    async (kind) => {
      reuseSandboxWithDrives([]);
      const client = new BlaxelSandboxClient({ name: 'shared' });
      const borrowed = kind === 'borrowed';
      const session = await client.create(
        borrowed ? driveManifest(false) : new Manifest(),
      );
      createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      const resumed = borrowed
        ? await new BlaxelSandboxClient({ name: 'shared' }).create(
            new Manifest(),
          )
        : await client.resume(session.state);
      let finish!: () => void;
      const bucket = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let mounting = false;
      const execute = processExecMock.getMockImplementation()!;
      processExecMock.mockImplementation(async (params) => {
        if (
          params.command.includes('s3fs') &&
          !params.command.includes('fusermount -u')
        ) {
          mounting = true;
          await bucket;
        }
        return execute(params);
      });
      const applying = resumed.applyManifest(
        new Manifest({
          entries: {
            drive: new BlaxelDriveMount({ driveName: 'agent-drive' }),
            publicS3: {
              type: 's3_mount',
              bucket: 'public-s3',
              mountPath: 'z-bucket',
              mountStrategy: new BlaxelCloudBucketMountStrategy(),
            },
          },
        }),
      );
      try {
        await vi.waitFor(() => expect(mounting).toBe(true));
        await session.shutdown();
      } finally {
        finish();
      }
      await expect(applying).rejects.toThrow('conflicts with sandbox cleanup');
      expect(resumed.state.manifest.entries).not.toHaveProperty('drive');
      expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
        '/workspace/drive',
      );
      expect(
        processExecMock.mock.calls.some(([params]) =>
          params.command.includes('fusermount -u'),
        ),
      ).toBe(true);
      await expect(resumed.execCommand({ cmd: 'ls' })).rejects.toThrow(
        'Sandbox session is unavailable',
      );
      expect(deleteMock).not.toHaveBeenCalled();
    },
  );

  test('a completed shutdown does not detach later mounts on a resumed handle', async () => {
    reuseSandboxWithDrives([]);
    const client = new BlaxelSandboxClient({ name: 'shared' });
    const session = await client.create(new Manifest());
    const resumed = await client.resume(session.state);
    await session.shutdown();
    await resumed.applyManifest(driveManifest(false));
    await session.delete();
    expect(driveUnmountMock).not.toHaveBeenCalled();
    await resumed.delete();
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/drive',
    );
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    'retire cleanup after an instance replacement (owned=%s)',
    async (owned) => {
      const { sandbox, list } = sandboxWithDrives([]);
      if (owned) createSandboxMock.mockResolvedValueOnce(sandbox);
      else createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      getMock.mockResolvedValue(sandbox);
      const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
        driveManifest(false),
      );
      const replacement = makeSandbox({
        metadata: {
          name: sandbox.metadata.name,
          createdAt: '2026-05-01T00:00:00.000Z',
        },
      });
      getMock.mockResolvedValueOnce(replacement);
      await expect(session.close()).rejects.toThrow();
      await expect(session.delete()).rejects.toThrow('has been replaced');
      expect(await list()).toHaveLength(1);
      expect(driveUnmountMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
    },
  );

  test('forced cleanup cannot delete a replacement after rollback fails', async () => {
    const { sandbox } = sandboxWithDrives([]);
    createSandboxMock.mockResolvedValueOnce(sandbox);
    getMock.mockResolvedValue(sandbox);
    const session = await new BlaxelSandboxClient().create(new Manifest());
    driveMountMock
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false });
    driveUnmountMock.mockImplementationOnce(async () => {
      getMock.mockResolvedValue(
        makeSandbox({
          metadata: {
            ...sandbox.metadata,
            createdAt: '2026-05-01T00:00:00.000Z',
          },
        }),
      );
      return { success: false };
    });
    await expect(session.applyManifest(twoDriveManifest())).rejects.toThrow(
      'Drive cleanup failed',
    );
    await expect(session.close()).rejects.toThrow('has been replaced');
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('does not acquire shared storage without an original identity', async () => {
    const { sandbox } = sandboxWithDrives([]);
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    getMock.mockResolvedValue({ ...sandbox, metadata: { name: 'shared' } });
    await expect(
      new BlaxelSandboxClient({ name: 'shared' }).create(driveManifest(false)),
    ).rejects.toThrow('Cannot verify the original');
    expect(driveMountMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('checks the original instance again before owner deletion', async () => {
    const { sandbox } = sandboxWithDrives([]);
    createSandboxMock.mockResolvedValueOnce(sandbox);
    getMock.mockResolvedValue(sandbox);
    const session = await new BlaxelSandboxClient().create(
      driveManifest(false),
    );
    driveUnmountMock.mockImplementationOnce(async () => {
      getMock.mockResolvedValue(
        makeSandbox({
          metadata: {
            ...sandbox.metadata,
            createdAt: '2026-05-01T00:00:00.000Z',
          },
        }),
      );
    });
    await expect(session.close()).rejects.toThrow();
    expect(driveUnmountMock).toHaveBeenCalledOnce();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'a preserved owner cannot adopt a new instance during creation (retry=%s)',
    async (retry) => {
      if (retry) getMock.mockRejectedValueOnce(new Error('transient'));
      getMock.mockResolvedValue(
        makeSandbox({
          metadata: {
            ...makeSandbox().metadata,
            createdAt: '2026-05-01T00:00:00.000Z',
          },
        }),
      );
      await expect(
        new BlaxelSandboxClient({ name: 'shared', pauseOnExit: true }).create(
          driveManifest(false),
        ),
      ).rejects.toThrow();
      expect(driveMountMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
    },
  );

  test('failed initial verification can still clean up a fractional create timestamp', async () => {
    createSandboxMock.mockResolvedValueOnce(
      makeSandbox({
        metadata: {
          ...makeSandbox().metadata,
          createdAt: '2026-04-28T00:00:00.123Z',
        },
      }),
    );
    getMock.mockRejectedValueOnce(new Error('transient'));
    await expect(
      new BlaxelSandboxClient().create(driveManifest(false)),
    ).rejects.toThrow('Cannot verify the original');
    expect(driveMountMock).not.toHaveBeenCalled();
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('pins the canonical timestamp before an ordinary owner adds storage', async () => {
    const { sandbox, list } = sandboxWithDrives([]);
    createSandboxMock.mockResolvedValueOnce({
      ...sandbox,
      metadata: { ...sandbox.metadata, createdAt: '2026-04-28T00:00:00.123Z' },
    });
    getMock.mockResolvedValue(sandbox);
    const session = await new BlaxelSandboxClient().create(new Manifest());
    await session.applyManifest(driveManifest(false));
    await session.close();
    expect(await list()).toEqual([]);
    expect(driveUnmountMock).toHaveBeenCalledOnce();
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('a late first mount cannot adopt a different instance', async () => {
    const { sandbox } = sandboxWithDrives([]);
    createSandboxMock.mockResolvedValueOnce(sandbox);
    const session = await new BlaxelSandboxClient().create(new Manifest());
    getMock.mockResolvedValueOnce(
      makeSandbox({
        metadata: {
          ...sandbox.metadata,
          createdAt: '2026-05-01T00:00:00.000Z',
        },
      }),
    );
    await expect(session.applyManifest(driveManifest(false))).rejects.toThrow(
      'has been replaced',
    );
    await expect(session.close()).rejects.toThrow('has been replaced');
    expect(driveMountMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test.each(['TERMINATED', '404'])(
    'a missing instance cannot regain cleanup rights (%s)',
    async (status) => {
      const { sandbox } = sandboxWithDrives([]);
      createSandboxMock.mockResolvedValueOnce(sandbox);
      getMock.mockResolvedValue(sandbox);
      const session = await new BlaxelSandboxClient().create(
        driveManifest(false),
      );
      if (status === '404') getMock.mockRejectedValueOnce({ code: '404' });
      else getMock.mockResolvedValueOnce({ ...sandbox, status });
      await session.close();
      await session.delete();
      expect(driveUnmountMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
    },
  );

  test('retries cleanup only after identity evidence recovers', async () => {
    reuseSandboxWithDrives([]);
    const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
      driveManifest(false),
    );
    getMock
      .mockRejectedValueOnce(new Error('private-lookup-detail'))
      .mockResolvedValueOnce(
        makeSandbox({ metadata: { name: 'blaxel-test' } }),
      );
    await expect(session.close()).rejects.toThrow('failed to unmount');
    await expect(session.close()).rejects.toThrow('failed to unmount');
    expect(driveUnmountMock).not.toHaveBeenCalled();
    await session.close();
    expect(driveUnmountMock).toHaveBeenCalledOnce();
  });

  function publicBucketManifest(withChild = false) {
    return new Manifest({
      entries: {
        bucket: {
          type: 's3_mount',
          bucket: 'public',
          mountPath: 'shared files#1',
          mountStrategy: new BlaxelCloudBucketMountStrategy(),
        },
        ...(withChild
          ? {
              child: new BlaxelDriveMount({
                driveName: 'child',
                mountPath: 'shared files#1/data',
              }),
            }
          : {}),
      },
    });
  }

  test.each(['', '/data'])(
    'protects a late peer at a bucket target or descendant (%s)',
    async (suffix) => {
      const { sandbox, active, list } = sandboxWithDrives([]);
      createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      getMock.mockResolvedValue(sandbox);
      const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
        publicBucketManifest(),
      );
      const mountPath = '/workspace/shared\\040files#1' + suffix;
      active.set(mountPath, { ...existingDrive, mountPath });
      processExecMock.mockClear();
      await expect(session.close()).rejects.toThrow(
        'failed to unmount an active FUSE mount',
      );
      expect(processExecMock).not.toHaveBeenCalled();
      expect(await list()).toHaveLength(1);
      active.delete(mountPath);
      const sibling = '/workspace/shared\\040files#1-other';
      active.set(sibling, { ...existingDrive, mountPath: sibling });
      await session.close();
      expect(processExecMock).toHaveBeenCalledOnce();
      expect(await list()).toEqual([{ ...existingDrive, mountPath: sibling }]);
      expect(deleteMock).not.toHaveBeenCalled();
    },
  );

  function localBucketAndDrive() {
    const list = reuseSandboxWithDrives([]);
    createSandboxMock.mockRejectedValue(sandboxAlreadyExistsError());
    const client = new BlaxelSandboxClient({ name: 'shared' });
    const bucket = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'public',
          mountPath: 'mounted',
          mountStrategy: new BlaxelCloudBucketMountStrategy(),
        },
      },
    });
    const child = new Manifest({
      entries: {
        child: new BlaxelDriveMount({
          driveName: 'child',
          mountPath: 'mounted/data',
        }),
      },
    });
    return { list, client, bucket, child };
  }

  test('a new local attachment survives a delayed bucket cleanup listing', async () => {
    const { list, client, bucket, child } = localBucketAndDrive();
    const session = await client.create(bucket);
    let finish!: () => void;
    list.mockClear().mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve([]);
      }),
    );
    const closing = expect(session.close()).rejects.toThrow(
      'failed to unmount',
    );
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    const peer = await client.create(child);
    processExecMock.mockClear();
    finish();
    await closing;
    expect(processExecMock).not.toHaveBeenCalled();
    expect(await list()).toHaveLength(1);
    await peer.close();
    await session.close();
    expect(processExecMock).toHaveBeenCalledOnce();
  });

  test('a pending bucket unmount blocks local Drive acquisitions until it settles', async () => {
    const { list, client, bucket, child } = localBucketAndDrive();
    const session = await client.create(bucket);
    let finish!: () => void;
    processExecMock.mockClear().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ exitCode: 0, stdout: '', stderr: '' });
        }),
    );
    const closing = session.close();
    try {
      await vi.waitFor(() => expect(processExecMock).toHaveBeenCalledOnce());
      await expect(client.create(child)).rejects.toThrow('bucket cleanup');
      expect(driveMountMock).not.toHaveBeenCalled();
    } finally {
      finish();
      await closing;
    }
    const peer = await client.create(child);
    expect(await list()).toHaveLength(1);
    await peer.close();
    expect(await list()).toEqual([]);
  });

  test('releases its own child Drive before the parent bucket', async () => {
    const { sandbox, active, list } = sandboxWithDrives([]);
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    getMock.mockResolvedValue(sandbox);
    driveMountMock.mockImplementationOnce(async (request) => {
      active.set(request.mountPath, {
        ...request,
        mountPath: '/workspace/shared\\040files#1/data',
      });
      return { success: true };
    });
    const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
      publicBucketManifest(true),
    );
    processExecMock.mockClear();
    driveUnmountMock.mockRejectedValueOnce(new Error('busy'));
    await expect(session.close()).rejects.toThrow('failed to unmount');
    expect(processExecMock).not.toHaveBeenCalled();
    await session.close();
    expect(processExecMock).toHaveBeenCalledOnce();
    expect(driveUnmountMock).toHaveBeenCalledTimes(2);
    expect(driveUnmountMock).toHaveBeenLastCalledWith(
      '/workspace/shared files#1/data',
    );
    expect(await list()).toEqual([]);
  });

  test('does not transfer drive cleanup to a replacement sandbox with the same name', async () => {
    reuseSandboxWithDrives([]);
    const client = new BlaxelSandboxClient({
      name: 'shared',
      pauseOnExit: true,
    });
    const session = await client.create(driveManifest(false));
    await session.close();
    getMock.mockResolvedValueOnce(
      makeSandbox({
        metadata: {
          ...makeSandbox().metadata,
          createdAt: '2026-05-01T00:00:00.000Z',
        },
      }),
    );
    await expect(client.resume(session.state)).rejects.toThrow(/identity/);
    expect(driveUnmountMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('rejects a writable shared drive before requesting a read-only mount', async () => {
    reuseSandboxWithDrives([existingDrive]);
    driveMountMock.mockResolvedValueOnce({ success: true, readOnly: true });
    const client = new BlaxelSandboxClient({ name: 'shared' });
    await expect(
      client.create(
        new Manifest({
          entries: {
            first: new BlaxelDriveMount({
              driveName: 'first',
              driveReadOnly: true,
            }),
          },
        }),
      ),
    ).rejects.toThrow('already mounted');
    expect(driveMountMock).not.toHaveBeenCalled();
    expect(driveUnmountMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('preserves a peer replacement when rolling back a reported writable mount', async () => {
    const { sandbox, list, active } = sandboxWithDrives([]);
    createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
    getMock.mockResolvedValue(sandbox);
    const peer = { ...existingDrive, mountPath: '/workspace/drive' };
    driveMountMock.mockImplementationOnce(async () => {
      active.set(peer.mountPath, peer);
      return { success: true, readOnly: false };
    });
    const client = new BlaxelSandboxClient({ name: 'shared' });
    await expect(client.create(driveManifest(true))).rejects.toThrow(
      'reported a writable mount',
    );
    expect(await list()).toEqual([peer]);
    expect(driveUnmountMock).not.toHaveBeenCalled();
  });

  test('detaches a writable drive from a shared sandbox when read-only was requested', async () => {
    reuseSandboxWithDrives([]);
    driveMountMock.mockResolvedValueOnce({
      success: true,
      readOnly: false,
      mountPath: '/untrusted',
    });
    const client = new BlaxelSandboxClient({ name: 'shared-sandbox' });
    await expect(client.create(driveManifest(true))).rejects.toThrow(
      'reported a writable mount',
    );
    expect(driveMountMock).toHaveBeenCalledExactlyOnceWith({
      driveName: 'agent-drive',
      drivePath: '/',
      mountPath: '/workspace/drive',
      readOnly: true,
    });
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/drive',
    );
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test.each(['shared close', 'owned preservation'])(
    'cleans up a drive rollback that fails after %s',
    async (operation) => {
      const shared = operation === 'shared close';
      if (shared) {
        reuseSandboxWithDrives([]);
      }
      const client = new BlaxelSandboxClient({
        name: 'blaxel-test',
        pauseOnExit: !shared,
      });
      const session = await client.create(new Manifest());
      driveMountMock.mockResolvedValueOnce({ readOnly: false });
      let finishUnmount!: (result: { success: boolean }) => void;
      const pendingUnmount = new Promise<{ success: boolean }>((resolve) => {
        finishUnmount = resolve;
      });
      driveUnmountMock.mockReturnValueOnce(pendingUnmount);
      const applying = session.applyManifest(driveManifest(true));
      await vi.waitFor(() => expect(driveUnmountMock).toHaveBeenCalledOnce());
      if (shared) {
        await session.close();
      } else {
        await session.delete({
          reason: 'cleanup',
          preserveOwnedSessions: true,
        });
      }
      expect(deleteMock).not.toHaveBeenCalled();
      finishUnmount({ success: false });
      await expect(applying).rejects.toMatchObject({
        message: expect.stringContaining('reported a writable mount'),
        details: { cleanupFailed: true },
      });
      await expect(client.serializeSessionState(session.state)).rejects.toThrow(
        'Sandbox session is unavailable',
      );
      await expect(session.execCommand({ cmd: 'ls' })).rejects.toThrow(
        'Sandbox session is unavailable',
      );
      if (shared) {
        expect(driveUnmountMock).toHaveBeenNthCalledWith(2, '/workspace/drive');
      }
      await session.close();
      expect(driveUnmountMock).toHaveBeenCalledTimes(shared ? 2 : 1);
      expect(deleteMock).toHaveBeenCalledTimes(shared ? 0 : 1);
    },
  );

  test('does not delete twice when close resumes after a failed rollback', async () => {
    const client = new BlaxelSandboxClient({ name: 'owned-sandbox' });
    const session = await client.create(driveManifest(false));
    let failRollback!: () => void;
    let finishClose!: () => void;
    driveUnmountMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          failRollback = () => resolve({ success: false });
        }),
      )
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishClose = resolve;
        }),
      );
    driveMountMock.mockResolvedValueOnce({ readOnly: false });
    const applying = session.applyManifest(
      new Manifest({
        entries: {
          next: new BlaxelDriveMount({
            driveName: 'next',
            driveReadOnly: true,
          }),
        },
      }),
    );
    await vi.waitFor(() =>
      expect(driveUnmountMock).toHaveBeenCalledWith('/workspace/next'),
    );
    const closing = session.close();
    await vi.waitFor(() =>
      expect(driveUnmountMock).toHaveBeenCalledWith('/workspace/drive'),
    );
    failRollback();
    await expect(applying).rejects.toThrow('reported a writable mount');
    expect(deleteMock).toHaveBeenCalledOnce();
    finishClose();
    await closing;
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test.each([true, false])(
    'does not detach a late drive response after a resumed owner deletes the sandbox (readOnly=%s)',
    async (readOnly) => {
      const sandbox = makeSandbox({
        drives: {
          list: async () => [],
          mount: driveMountMock,
          unmount: driveUnmountMock,
        },
      });
      createSandboxMock.mockResolvedValueOnce(sandbox);
      getMock.mockResolvedValue(sandbox);
      const client = new BlaxelSandboxClient({
        name: 'shared',
        pauseOnExit: true,
      });
      const owner = await client.create(new Manifest());
      const resumed = await client.resume(owner.state);
      let finish!: () => void;
      driveMountMock.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = () => resolve({ success: true, readOnly });
        }),
      );
      driveUnmountMock.mockRejectedValue(new Error('sandbox deleted'));
      const applying = owner.applyManifest(driveManifest(true));
      await vi.waitFor(() => expect(driveMountMock).toHaveBeenCalledOnce());
      await resumed.delete();
      finish();
      await expect(applying).rejects.toThrow(
        readOnly
          ? 'conflicts with sandbox cleanup'
          : 'reported a writable mount',
      );
      await owner.delete();
      expect(driveUnmountMock).not.toHaveBeenCalled();
      expect(deleteMock).toHaveBeenCalledOnce();
    },
  );

  test('rolls back a late drive when pending owner deletion fails', async () => {
    const { sandbox, list } = sandboxWithDrives([]);
    createSandboxMock.mockResolvedValueOnce(sandbox);
    getMock.mockResolvedValueOnce(sandbox);
    const client = new BlaxelSandboxClient({
      name: 'shared',
      pauseOnExit: true,
    });
    const owner = await client.create(new Manifest());
    const resumed = await client.resume(owner.state);
    let finishMount!: () => void;
    driveMountMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finishMount = () => resolve({ success: true, readOnly: true });
      }),
    );
    let failDelete!: () => void;
    deleteMock.mockReturnValueOnce(
      new Promise((_, reject) => {
        failDelete = () => reject(new Error('delete failed'));
      }),
    );
    const applying = expect(
      owner.applyManifest(driveManifest(true)),
    ).rejects.toThrow('conflicts with sandbox cleanup');
    await vi.waitFor(() => expect(driveMountMock).toHaveBeenCalledOnce());
    const deleting = expect(resumed.delete()).rejects.toThrow('delete failed');
    await vi.waitFor(() => expect(deleteMock).toHaveBeenCalledOnce());
    finishMount();
    // Let the successful mount response reach the adapter before deletion fails.
    await new Promise((resolve) => setImmediate(resolve));
    failDelete();
    await Promise.all([applying, deleting]);
    expect(owner.state.manifest.entries).not.toHaveProperty('drive');
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/drive',
    );
    expect(await list()).toEqual([]);
    await resumed.delete();
    expect(deleteMock).toHaveBeenCalledTimes(2);
  });

  test('shares pending deletion and permits a retry after provider failure', async () => {
    const session = await new BlaxelSandboxClient().create(new Manifest());
    let fail!: () => void;
    deleteMock.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = () => reject(new Error('delete failed'));
      }),
    );
    const results = Promise.allSettled([session.close(), session.delete()]);
    await vi.waitFor(() => expect(deleteMock).toHaveBeenCalled());
    fail();
    for (const result of await results) {
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { message: 'delete failed' },
      });
    }
    expect(deleteMock).toHaveBeenCalledOnce();
    await session.close();
    expect(deleteMock).toHaveBeenCalledTimes(2);
  });

  function twoDriveManifest() {
    return new Manifest({
      entries: {
        first: new BlaxelDriveMount({ driveName: 'first' }),
        second: new BlaxelDriveMount({
          driveName: 'second',
          driveReadOnly: true,
        }),
      },
    });
  }

  test('rolls back only new drives when a manifest update fails', async () => {
    const client = new BlaxelSandboxClient({ pauseOnExit: true });
    const session = await client.create(driveManifest(false));
    driveMountMock
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false });
    await expect(session.applyManifest(twoDriveManifest())).rejects.toThrow(
      'Blaxel drive mount failed',
    );
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/first',
    );
    await client.serializeSessionState(session.state);
    await session.delete();
    expect(driveUnmountMock).toHaveBeenNthCalledWith(2, '/workspace/drive');
  });

  test('disposes of an owned sandbox if a prior drive fails to detach during failed creation', async () => {
    driveMountMock
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false });
    driveUnmountMock.mockResolvedValueOnce({ success: false });
    await expect(
      new BlaxelSandboxClient().create(twoDriveManifest()),
    ).rejects.toThrow(/Blaxel drive mount failed.*cleanup failed/);
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/first',
    );
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('shares a pending drive detach between rollback and close', async () => {
    const session = await new BlaxelSandboxClient().create(new Manifest());
    driveMountMock
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false });
    let finish!: () => void;
    driveUnmountMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const applying = session.applyManifest(twoDriveManifest());
    await vi.waitFor(() => expect(driveUnmountMock).toHaveBeenCalledOnce());
    const closing = session.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    finish();
    await expect(applying).rejects.toThrow('Blaxel drive mount failed');
    await closing;
    expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
      '/workspace/first',
    );
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test('blocks commands and PTY input until a writable drive is detached', async () => {
    reuseSandboxWithDrives([]);
    const client = new BlaxelSandboxClient({
      name: 'shared',
      apiKey: 'blaxel-token',
    });
    const session = await client.create(new Manifest());
    const resumed = await client.resume(session.state);
    const opening = session.execCommand({ cmd: 'echo ready', tty: true });
    const socket = await TestWebSocket.nextInstance();
    driveMountMock.mockResolvedValueOnce({ readOnly: false });
    let finish!: () => void;
    driveUnmountMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const applying = session.applyManifest(driveManifest(true));
    await vi.waitFor(() => expect(driveUnmountMock).toHaveBeenCalledOnce());
    processExecMock.mockClear();
    try {
      socket.open();
      await expect(opening).rejects.toThrow('Sandbox session is unavailable');
      expect(socket.sent).toHaveLength(0);
      expect(socket.readyState).toBe(3);
      await expect(resumed.execCommand({ cmd: 'ls' })).rejects.toThrow(
        'Sandbox session is unavailable',
      );
      await expect(session.execCommand({ cmd: 'ls' })).rejects.toThrow(
        'Sandbox session is unavailable',
      );
      await expect(
        session.writeStdin({ sessionId: 1, chars: 'blocked' }),
      ).rejects.toThrow('Sandbox session is unavailable');
      expect(processExecMock).not.toHaveBeenCalled();
    } finally {
      finish();
      await expect(applying).rejects.toThrow('reported a writable mount');
    }
    await resumed.execCommand({ cmd: 'ls' });
    expect(processExecMock).toHaveBeenCalledOnce();
    await session.close();
  });

  test('blocks commands after a failed drive rollback while earlier drives are detaching', async () => {
    reuseSandboxWithDrives([]);
    const session = await new BlaxelSandboxClient({ name: 'shared' }).create(
      new Manifest(),
    );
    driveMountMock
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ readOnly: false });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    driveUnmountMock
      .mockRejectedValueOnce(new Error('unmount failed'))
      .mockImplementation((path: string) =>
        path === '/workspace/first' ? pending : Promise.resolve(),
      );
    const applying = session.applyManifest(twoDriveManifest());
    await vi.waitFor(() =>
      expect(driveUnmountMock).toHaveBeenCalledWith('/workspace/first'),
    );
    try {
      await expect(session.execCommand({ cmd: 'ls' })).rejects.toThrow(
        'Sandbox session is unavailable',
      );
    } finally {
      finish();
      await expect(applying).rejects.toThrow('reported a writable mount');
    }
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'refuses to preserve an incomplete Drive update after prior success = %s',
    async (priorSuccess) => {
      const client = new BlaxelSandboxClient({ pauseOnExit: true });
      const session = await client.create(new Manifest());
      if (priorSuccess) driveMountMock.mockResolvedValueOnce(undefined);
      driveMountMock.mockRejectedValueOnce(new Error('mount response lost'));
      const drive = (driveName: string) =>
        new BlaxelDriveMount({
          driveName,
          mountPath: `mounted/${driveName}`,
          mountStrategy: new BlaxelDriveMountStrategy(),
        });
      await expect(
        priorSuccess
          ? session.applyManifest(
              new Manifest({
                entries: { first: drive('one'), second: drive('two') },
              }),
            )
          : session.materializeEntry({ path: 'first', entry: drive('one') }),
      ).rejects.toThrow(/mount response lost/);
      expect(driveMountMock).toHaveBeenCalledTimes(priorSuccess ? 2 : 1);
      await expect(session.persistWorkspace()).rejects.toThrow(
        /session is unavailable/,
      );
      writeMock.mockClear();
      await expect(
        session.hydrateWorkspace(
          makeTarArchive([{ name: 'mounted/one/item' }]),
        ),
      ).rejects.toThrow(/session is unavailable/);
      expect(writeMock).not.toHaveBeenCalled();
      expect(client.canPersistOwnedSessionState(session.state)).toBe(false);
      await expect(client.serializeSessionState(session.state)).rejects.toThrow(
        /session is unavailable/,
      );
      getMock.mockClear();
      const agent = new SandboxAgent({
        name: 'DriveWorker',
        defaultManifest: new Manifest(),
        model: new ScriptedModel([[assistantMessage('done')]]),
      });
      await expect(
        new Runner({ tracingDisabled: true }).run(agent, 'Hello', {
          sandbox: { client, sessionState: session.state },
        }),
      ).rejects.toThrow(/session is unavailable/);
      await expect(client.resume(session.state)).rejects.toThrow(
        /session is unavailable/,
      );
      expect(getMock).not.toHaveBeenCalled();
      await session.close();
      expect(driveUnmountMock).toHaveBeenCalledTimes(priorSuccess ? 1 : 0);
      if (priorSuccess)
        expect(driveUnmountMock).toHaveBeenCalledWith('/workspace/mounted/one');
    },
  );

  test('rejects a retained Runner reconnect when the original Drive transition fails during lookup', async () => {
    const client = new BlaxelSandboxClient({ pauseOnExit: true });
    const session = await client.create(new Manifest());
    let entered!: () => void;
    const lookingUp = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    getMock.mockImplementationOnce(async () => {
      entered();
      await blocked;
      return makeSandbox();
    });
    const agent = new SandboxAgent({
      name: 'DriveWorker',
      defaultManifest: new Manifest(),
      model: new ScriptedModel([[assistantMessage('done')]]),
    });
    const pending = new Runner({ tracingDisabled: true }).run(agent, 'Hello', {
      sandbox: { client, sessionState: session.state },
    });
    await lookingUp;
    driveMountMock.mockRejectedValueOnce(new Error('mount response lost'));
    try {
      await expect(
        session.materializeEntry({
          path: 'data',
          entry: new BlaxelDriveMount({
            driveName: 'logs',
            mountStrategy: new BlaxelDriveMountStrategy(),
          }),
        }),
      ).rejects.toThrow(/mount response lost/);
    } finally {
      release();
    }
    await expect(pending).rejects.toThrow(/session is unavailable/);
    expect(client.canPersistOwnedSessionState(session.state)).toBe(false);
    expect(deleteMock).not.toHaveBeenCalled();
    await session.close();
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  test.each([false, true])(
    'checks shared sandbox identity and preserves Drive cleanup authority only without replacement (replaced=%s)',
    async (replaced) => {
      createSandboxMock.mockRejectedValueOnce(sandboxAlreadyExistsError());
      const client = new BlaxelSandboxClient({ name: 'shared-sandbox' });
      const metadata = { ...makeSandbox().metadata, name: 'shared-sandbox' };
      const { sandbox } = sandboxWithDrives([]);
      getMock.mockResolvedValue({ ...sandbox, metadata });
      const session = await client.create(
        new Manifest({
          entries: {
            data: new BlaxelDriveMount({
              driveName: 'logs',
              mountStrategy: new BlaxelDriveMountStrategy(),
            }),
          },
        }),
      );
      expect(session.state.ownsSandbox).toBe(false);
      processExecMock.mockClear();
      for (const replacement of [
        { ...metadata, createdAt: '2026-04-29T00:00:00.000Z' },
        { name: metadata.name },
      ]) {
        getMock.mockResolvedValueOnce(makeSandbox({ metadata: replacement }));
        await expect(client.resume(session.state)).rejects.toThrow(/identity/);
      }
      getMock.mockResolvedValueOnce(makeSandbox({ metadata }));
      await expect(client.resume(session.state)).rejects.toThrow(
        /verify.*drives/,
      );
      const attachment = {
        driveName: 'logs',
        mountPath: '/workspace/data',
        drivePath: '/',
        readOnly: false,
      };
      const list = vi.fn(async () => [
        attachment,
        { ...attachment, mountPath: '/workspace/other' },
      ]);
      getMock.mockResolvedValue(
        makeSandbox({
          metadata,
          drives: { mount: driveMountMock, unmount: driveUnmountMock, list },
        }),
      );
      if (replaced) {
        list.mockResolvedValueOnce([
          { ...attachment, driveName: 'replacement' },
        ]);
        await expect(client.resume(session.state)).rejects.toThrow(
          /verify.*Drive/,
        );
      }
      expect(processExecMock).not.toHaveBeenCalled();
      expect(driveUnmountMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
      const resumed = await client.resume(session.state);
      await resumed.close();
      if (replaced) {
        // A matching listing after a replacement cannot restore the original claim.
        expect(driveUnmountMock).not.toHaveBeenCalled();
      } else {
        expect(driveUnmountMock).toHaveBeenCalledExactlyOnceWith(
          '/workspace/data',
        );
      }
      expect(deleteMock).not.toHaveBeenCalled();
    },
  );

  test('retains the original Drive destination through Runner credential rebinding', async () => {
    const client = new BlaxelSandboxClient({ pauseOnExit: true });
    const manifest = new Manifest({
      entries: {
        data: new BlaxelDriveMount({
          driveName: 'logs',
          mountPath: 'alias',
          mountStrategy: new BlaxelDriveMountStrategy(),
        }),
      },
    });
    let destination = '/workspace/old';
    const execute = processExecMock.getMockImplementation()!;
    processExecMock.mockImplementation(async (params) => {
      const result = await execute(params);
      return result.stdout.trim() === '/workspace/alias'
        ? { ...result, stdout: destination + '\n' }
        : result;
    });
    const session = await client.create(manifest);
    expect(driveMountMock).toHaveBeenCalledWith(
      'logs',
      destination,
      expect.anything(),
      false,
    );
    const serialized = await client.serializeSessionState(session.state);
    destination = '/workspace/new';
    const resume = vi.spyOn(client, 'resume');
    const agent = new SandboxAgent({
      name: 'DriveWorker',
      defaultManifest: manifest,
      model: new ScriptedModel([[assistantMessage('done')]]),
    });
    await new Runner({ tracingDisabled: true }).run(agent, 'Hello', {
      sandbox: { client, sessionState: session.state },
    });
    const retained = await resume.mock.results[0].value;
    await expect(
      retained.hydrateWorkspace(makeTarArchive([{ name: 'old/item' }])),
    ).rejects.toThrow(/overlaps protected/);
    await retained.close();
    expect(driveUnmountMock).toHaveBeenCalledWith('/workspace/old');
    expect(driveUnmountMock).not.toHaveBeenCalledWith('/workspace/new');
    const list = vi.fn(async () => [
      {
        driveName: 'logs',
        mountPath: '/workspace/old',
        drivePath: '/',
        readOnly: false,
      },
      { driveName: 'other', mountPath: '/workspace/new' },
    ]);
    getMock.mockResolvedValue(
      makeSandbox({
        drives: { mount: driveMountMock, unmount: driveUnmountMock, list },
      }),
    );
    const reconnect = async () =>
      new Runner({ tracingDisabled: true }).run(
        new SandboxAgent({
          name: 'DriveWorker',
          defaultManifest: manifest,
          model: new ScriptedModel([[assistantMessage('done')]]),
        }),
        'Hello',
        {
          sandbox: {
            client,
            sessionState: await client.deserializeSessionState(serialized),
          },
        },
      );
    driveUnmountMock.mockClear();
    await expect(reconnect()).rejects.toThrow(/verify.*Drive/);
    expect(driveUnmountMock).not.toHaveBeenCalled();
    destination = '/workspace/old';
    list.mockResolvedValueOnce([
      {
        driveName: 'logs',
        mountPath: '/workspace/old',
        drivePath: '/',
        readOnly: false,
      },
      {
        driveName: 'logs',
        mountPath: '/workspace/new',
        drivePath: '/',
        readOnly: false,
      },
    ]);
    await expect(reconnect()).rejects.toThrow(/verify.*Drive/);
    await reconnect();
    // Deserializing a manifest cannot restore live cleanup authority.
    expect(driveUnmountMock).not.toHaveBeenCalled();
  });

  test('round-trips files at a former Drive target after backend recreation', async () => {
    const client = new BlaxelSandboxClient({ pauseOnExit: true });
    const execute = processExecMock.getMockImplementation()!;
    processExecMock.mockImplementation(async (params) => {
      const result = await execute(params);
      return result.stdout.trim() === '/workspace/data'
        ? { ...result, stdout: '/workspace/old\n' }
        : result;
    });
    const session = await client.create(
      new Manifest({
        entries: {
          data: new BlaxelDriveMount({
            driveName: 'logs',
            mountStrategy: new BlaxelDriveMountStrategy(),
          }),
        },
      }),
    );
    expect(driveMountMock.mock.calls[0][1]).toBe('/workspace/old');
    processExecMock.mockImplementation(execute);
    getMock.mockRejectedValueOnce(new Error('sandbox missing'));
    const fresh = await client.resume(session.state);
    expect(driveMountMock.mock.calls[1][1]).toBe('/workspace/data');
    const archive = makeTarArchive([
      { name: 'old/results', content: 'ordinary' },
    ]);
    readBinaryMock.mockResolvedValueOnce(archive);
    const saved = await fresh.persistWorkspace();
    expect(saved).toEqual(archive);
    await fresh.hydrateWorkspace(saved);
    expect(writeBinaryMock).toHaveBeenCalledWith(expect.any(String), archive);
    await expect(
      fresh.hydrateWorkspace(makeTarArchive([{ name: 'data/item' }])),
    ).rejects.toThrow(/overlaps protected/);
    await fresh.close();
  });

  test('mounts a Drive directly through the public Blaxel helper', async () => {
    await mountBlaxelDrive({
      entry: new BlaxelDriveMount({
        driveName: 'agent-drive',
        mountStrategy: new BlaxelDriveMountStrategy(),
      }),
      mountPath: '/workspace/mounted/drive',
      drives: { mount: driveMountMock, unmount: driveUnmountMock },
    });
    expect(driveMountMock).toHaveBeenCalledWith(
      'agent-drive',
      '/workspace/mounted/drive',
      '/',
      false,
    );
  });

  test('mounts and unmounts Blaxel drives through the drives API', async () => {
    driveMountMock.mockResolvedValueOnce({ success: true });
    const client = new BlaxelSandboxClient();

    const session = await client.create(
      new Manifest({
        entries: {
          drive: new BlaxelDriveMount({
            driveName: 'agent-drive',
            drivePath: '/projects',
            driveReadOnly: true,
            mountPath: 'mounted/drive',
            mountStrategy: new BlaxelDriveMountStrategy(),
          }),
        },
      }),
    );
    await session.close();

    expect(driveMountMock).toHaveBeenCalledWith(
      'agent-drive',
      '/workspace/mounted/drive',
      '/projects',
      true,
    );
    expect(driveUnmountMock).toHaveBeenCalledWith('/workspace/mounted/drive');
  });

  test('respects readOnly on plain Blaxel drive mount entries', async () => {
    const client = new BlaxelSandboxClient();

    await client.create(
      new Manifest({
        entries: {
          drive: {
            type: 'mount',
            driveName: 'agent-drive',
            drivePath: '/projects',
            readOnly: true,
            mountPath: 'mounted/drive',
            mountStrategy: new BlaxelDriveMountStrategy(),
          } as Mount,
        },
      }),
    );

    expect(driveMountMock).toHaveBeenCalledWith(
      'agent-drive',
      '/workspace/mounted/drive',
      '/projects',
      true,
    );
  });

  test('uses the validated mount path for Blaxel drive mounts', async () => {
    driveMountMock.mockResolvedValueOnce({ success: true, readOnly: false });
    const client = new BlaxelSandboxClient();

    const session = await client.create(
      new Manifest({
        entries: {
          drive: new BlaxelDriveMount({
            driveName: 'agent-drive',
            driveMountPath: '../outside',
            drivePath: '/projects',
            mountPath: 'mounted/drive',
            mountStrategy: new BlaxelDriveMountStrategy(),
          }),
        },
      }),
    );
    await session.close();

    expect(driveMountMock).toHaveBeenCalledWith(
      'agent-drive',
      '/workspace/mounted/drive',
      '/projects',
      false,
    );
    expect(driveUnmountMock).toHaveBeenCalledWith('/workspace/mounted/drive');
  });
});

function sandboxAlreadyExistsError(): Error & { code: number } {
  return Object.assign(new Error('sandbox already exists'), { code: 409 });
}

class TestWebSocket {
  static instances: TestWebSocket[] = [];
  private static instanceWaiters: Array<(socket: TestWebSocket) => void> = [];
  readonly sent: Array<string | Uint8Array | ArrayBuffer> = [];
  readyState = 0;
  binaryType = '';
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  private sendWaiters: Array<
    (data: string | Uint8Array | ArrayBuffer) => void
  > = [];

  constructor(
    readonly url: string,
    readonly options?: { headers?: Record<string, string> },
  ) {
    TestWebSocket.instances.push(this);
    const waiter = TestWebSocket.instanceWaiters.shift();
    waiter?.(this);
  }

  static async nextInstance(): Promise<TestWebSocket> {
    const existing = TestWebSocket.instances.at(-1);
    if (existing) {
      return existing;
    }
    return await new Promise((resolve) => {
      TestWebSocket.instanceWaiters.push(resolve);
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
    const waiter = this.sendWaiters.shift();
    waiter?.(data);
  }

  close(code = 1000): void {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.dispatch('close', { code });
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  failOpening(): void {
    this.dispatch('error', { message: 'connection failed' });
  }

  open(): void {
    this.readyState = 1;
    this.dispatch('open', {});
  }

  message(data: unknown): void {
    this.dispatch('message', { data });
  }

  async nextSend(): Promise<string | Uint8Array | ArrayBuffer> {
    return await new Promise((resolve) => {
      this.sendWaiters.push(resolve);
    });
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}
