import { Runner } from '@openai/agents-core';
import { ScriptedModel, assistantMessage } from '@openai/agents-core/testing';
import {
  Capability,
  SandboxAgent,
  Manifest,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
} from '@openai/agents-core/sandbox';
import { captureLiveMountCredentialAuthorityIfAbsent } from '@openai/agents-core/sandbox/internal';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  ModalSandboxClient,
  ModalCloudBucketMountStrategy,
  ModalImageSelector,
  ModalSandboxSelector,
  type ModalSandboxClientOptions,
  type ModalSandboxSessionState,
} from '../../src/sandbox/modal';
import {
  decodeNativeSnapshotRef,
  encodeNativeSnapshotRef,
} from '../../src/sandbox/shared';
import { resolvedRemotePathFromValidationCommand } from './remotePathValidation';
import { makeTarArchive } from './tarFixture';

const processMocks = vi.hoisted(() => ({
  runSandboxProcess: vi.fn(),
}));
const appsFromNameMock = vi.fn();
const imagesFromRegistryMock = vi.fn();
const imagesFromIdMock = vi.fn();
const imagesDeleteMock = vi.fn();
const sandboxesCreateMock = vi.fn();
const sandboxesFromIdMock = vi.fn();
const cloudBucketMountCreateMock = vi.fn();
const sandboxExecMock = vi.fn();
const sandboxFilesystemReadBytesMock = vi.fn();
const sandboxFilesystemWriteBytesMock = vi.fn();
const sandboxTerminateMock = vi.fn();
const sandboxPollMock = vi.fn();
const sandboxTunnelsMock = vi.fn();
const sandboxSnapshotFilesystemMock = vi.fn();
const sandboxSnapshotDirectoryMock = vi.fn();
const sandboxMountImageMock = vi.fn();
const secretFromNameMock = vi.fn();
const secretFromObjectMock = vi.fn();
const imageBuilderVersionMock = vi.fn();
const modalVersionMock = vi.fn();
const modalClientProfiles: { imageBuilderVersion?: string }[] = [];
const modalClientParams: Record<string, unknown>[] = [];

vi.mock('modal', () => {
  return {
    ModalClient: class ModalClient {
      readonly apps = {
        fromName: appsFromNameMock,
      };

      readonly images = {
        fromRegistry: imagesFromRegistryMock,
        fromId: imagesFromIdMock,
        delete: imagesDeleteMock,
      };

      readonly sandboxes = {
        create: sandboxesCreateMock,
        fromId: sandboxesFromIdMock,
      };

      readonly cloudBucketMounts = {
        create: cloudBucketMountCreateMock,
      };

      readonly secrets = {
        fromName: secretFromNameMock,
        fromObject: secretFromObjectMock,
      };

      readonly profile: { imageBuilderVersion?: string } = {};
      imageBuilderVersion =
        modalVersionMock() === '0.7.6' ? imageBuilderVersionMock : undefined;
      version = modalVersionMock;

      constructor(params?: Record<string, unknown>) {
        modalClientParams.push(params ?? {});
        modalClientProfiles.push(this.profile);
      }
    },
  };
});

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

function textStream(text: string): ReadableStream<string> {
  return new ReadableStream<string>({
    start(controller) {
      controller.enqueue(text);
      controller.close();
    },
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe('ModalSandboxClient', () => {
  const files = new Map<string, Uint8Array>();

  beforeEach(() => {
    modalVersionMock.mockReset().mockReturnValue('0.7.6');
    modalClientProfiles.length = 0;
    files.clear();
    appsFromNameMock.mockReset();
    imagesFromRegistryMock.mockReset();
    imagesFromIdMock.mockReset();
    imagesDeleteMock.mockReset();
    sandboxesCreateMock.mockReset();
    sandboxesFromIdMock.mockReset();
    cloudBucketMountCreateMock.mockReset();
    sandboxExecMock.mockReset();
    sandboxFilesystemReadBytesMock.mockReset();
    sandboxFilesystemWriteBytesMock.mockReset();
    sandboxTerminateMock.mockReset();
    sandboxPollMock.mockReset();
    sandboxTunnelsMock.mockReset();
    sandboxSnapshotFilesystemMock.mockReset();
    sandboxSnapshotDirectoryMock.mockReset();
    sandboxMountImageMock.mockReset();
    secretFromNameMock.mockReset();
    secretFromObjectMock.mockReset();
    imageBuilderVersionMock.mockReset();
    processMocks.runSandboxProcess.mockReset();
    modalClientParams.splice(0);

    appsFromNameMock.mockResolvedValue({ appId: 'ap_test' });
    imagesFromRegistryMock.mockReturnValue({
      imageId: 'im_test',
    });
    imagesFromIdMock.mockImplementation((id: string) => ({ imageId: id }));
    imagesDeleteMock.mockResolvedValue(undefined);
    cloudBucketMountCreateMock.mockImplementation(
      (bucketName: string, params: Record<string, unknown> = {}) => ({
        bucketName,
        params,
        toProto: (mountPath: string) => ({
          mountPath,
          bucketName,
          params,
        }),
      }),
    );
    sandboxPollMock.mockResolvedValue(null);
    sandboxTerminateMock.mockResolvedValue(undefined);
    sandboxSnapshotFilesystemMock.mockResolvedValue({
      objectId: 'im_snapshot_fs',
    });
    sandboxSnapshotDirectoryMock.mockResolvedValue({
      objectId: 'im_snapshot_dir',
    });
    sandboxMountImageMock.mockResolvedValue(undefined);
    secretFromNameMock.mockResolvedValue({ secretId: 'secret-from-name' });
    secretFromObjectMock.mockResolvedValue({ secretId: 'secret-from-object' });
    imageBuilderVersionMock.mockImplementation(
      (version?: string) => version ?? '2024.10',
    );
    sandboxTunnelsMock.mockResolvedValue({
      3000: {
        host: '3000-modal.example.test',
        port: 443,
      },
    });

    sandboxFilesystemReadBytesMock.mockImplementation(
      async (path: string) => files.get(path) ?? new Uint8Array(),
    );
    sandboxFilesystemWriteBytesMock.mockImplementation(
      async (data: Uint8Array | ArrayBuffer | Buffer, path: string) => {
        files.set(
          path,
          data instanceof Uint8Array ? data : new Uint8Array(data),
        );
      },
    );

    sandboxExecMock.mockImplementation(
      async (command: string[], _params?: Record<string, unknown>) => {
        if (command[0] === '/bin/sh') {
          if (command[2]?.includes('OPENAI_AGENTS_READ_PATH_PROBE_V1')) {
            return {
              stdin: {
                writeText: async (_text: string) => {},
                close: async () => {},
              },
              stdout: textStream(''),
              stderr: textStream(''),
              wait: async () => 1,
            };
          }
          const resolvedPath = resolvedRemotePathFromValidationCommand(
            command[2] ?? '',
          );
          if (resolvedPath) {
            return {
              stdin: {
                writeText: async (_text: string) => {},
                close: async () => {},
              },
              stdout: textStream(`${resolvedPath}\n`),
              stderr: textStream(''),
              wait: async () => 0,
            };
          }
        }

        if (command[0] === '/bin/sh' && command[2] === 'ls') {
          return {
            stdin: {
              writeText: async (_text: string) => {},
              close: async () => {},
            },
            stdout: textStream('README.md\n'),
            stderr: textStream(''),
            wait: async () => 0,
          };
        }

        if (command[0] === 'test' && command[1] === '-e') {
          const exists = files.has(command[2] ?? '');
          return {
            stdin: {
              writeText: async (_text: string) => {},
              close: async () => {},
            },
            stdout: textStream(''),
            stderr: textStream(''),
            wait: async () => (exists ? 0 : 1),
          };
        }

        if (command[0] === 'rm' && command[1] === '-f') {
          files.delete(command[3] ?? '');
        }

        return {
          stdin: {
            writeText: async (_text: string) => {},
            close: async () => {},
          },
          stdout: textStream(''),
          stderr: textStream(''),
          wait: async () => 0,
        };
      },
    );

    const sandbox = {
      sandboxId: 'sbx_test',
      filesystem: {
        readBytes: sandboxFilesystemReadBytesMock,
        writeBytes: sandboxFilesystemWriteBytesMock,
      },
      exec: sandboxExecMock,
      terminate: sandboxTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    sandboxesCreateMock.mockResolvedValue(sandbox);
    sandboxesFromIdMock.mockResolvedValue(sandbox);
  });

  test.each(['constructor', 'create options', 'undefined override'] as const)(
    'enforces archive limits from %s before hydration side effects',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 1 };
      const client = new ModalSandboxClient({
        appName: 'sandbox-tests',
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
      sandboxFilesystemWriteBytesMock.mockClear();
      sandboxExecMock.mockClear();
      await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
        'archive extracted size exceeds limit',
      );
      expect(sandboxFilesystemWriteBytesMock).not.toHaveBeenCalled();
      expect(sandboxExecMock).not.toHaveBeenCalled();
    },
  );

  test.each(['constructor', 'create options', 'top-level'] as const)(
    'rejects invalid archive limits from %s before provisioning',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 0 };
      const client = new ModalSandboxClient({
        appName: 'sandbox-tests',
        archiveLimits: source === 'constructor' ? archiveLimits : undefined,
      });
      await expect(
        client.create({
          options: source === 'create options' ? { archiveLimits } : undefined,
          archiveLimits: source === 'top-level' ? archiveLimits : undefined,
        }),
      ).rejects.toThrow('archiveLimits.maxExtractedBytes must be at least 1.');
      expect(sandboxesCreateMock).not.toHaveBeenCalled();
    },
  );

  test.each(['create options', 'top-level', 'manifest overload'] as const)(
    'preserves explicit null archive limits from %s',
    async (source) => {
      const client = new ModalSandboxClient({
        appName: 'sandbox-tests',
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
    const client = new ModalSandboxClient({
      appName: 'sandbox-tests',
      archiveLimits: null,
    });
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
    const client = new ModalSandboxClient();

    await expect(
      client.create({
        manifest: new Manifest(),
        snapshot: { type: 'remote' },
      }),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
  });

  test('creates a sandbox, materializes the manifest, and executes commands', async () => {
    const client = new ModalSandboxClient();
    const manifest = new Manifest({
      entries: {
        'README.md': {
          type: 'file',
          content: '# Hello from Modal\n',
        },
      },
      environment: {
        SANDBOX_FLAG: 'enabled',
      },
    });

    const session = await client.create(manifest, {
      appName: 'sandbox-tests',
    } satisfies ModalSandboxClientOptions);
    const output = await session.execCommand({ cmd: 'ls' });

    expect(appsFromNameMock).toHaveBeenCalledWith('sandbox-tests', {
      createIfMissing: true,
    });
    expect(imagesFromRegistryMock).toHaveBeenCalledWith('debian:bookworm-slim');
    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_test' },
      expect.objectContaining({
        workdir: '/workspace',
        command: ['sleep', 'infinity'],
        env: { SANDBOX_FLAG: 'enabled' },
      }),
    );
    expect(files.get('/workspace/README.md')).toEqual(
      new TextEncoder().encode('# Hello from Modal\n'),
    );
    expect(sandboxFilesystemWriteBytesMock).toHaveBeenCalledWith(
      new TextEncoder().encode('# Hello from Modal\n'),
      '/workspace/README.md',
    );
    expect(output).toContain('Process exited with code 0');
    expect(output).toContain('README.md');
  });

  test('passes filesystem runAs through sandbox exec operations', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    } satisfies ModalSandboxClientOptions);
    sandboxExecMock.mockClear();

    const defaultExec = sandboxExecMock.getMockImplementation()!;
    sandboxExecMock.mockImplementation(async (argv, options) => {
      if (argv[2]?.includes('base64 --')) {
        const loadsProfile = argv[1] === '-lc' || argv[2].includes('sh -lc');
        return {
          stdout: textStream(loadsProfile ? 'profile output!' : 'b2s='),
          stderr: textStream(''),
          wait: async () => 0,
        };
      }
      return defaultExec(argv, options);
    });

    await expect(
      session.readFile({ path: 'README.md', runAs: 'root' }),
    ).resolves.toEqual(new TextEncoder().encode('ok'));
    expect(() => session.createEditor('root')).not.toThrow();
    await expect(
      session.pathExists('/workspace/README.md', 'root'),
    ).resolves.toBe(true);

    expect(
      sandboxExecMock.mock.calls.some(([command]) =>
        command.join(' ').includes("target_user='root'"),
      ),
    ).toBe(true);
  });

  test.each([
    { status: 1, stderr: 'Permission denied' },
    { status: 2, stderr: 'Input/output error' },
  ])('preserves failed Modal filesystem probes: %j', async (result) => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    } satisfies ModalSandboxClientOptions);
    const originalImplementation = sandboxExecMock.getMockImplementation();
    sandboxExecMock.mockImplementation(async (command, options) => {
      if (command[0] === 'test') {
        return {
          stdout: textStream(''),
          stderr: textStream(result.stderr),
          wait: async () => result.status,
        };
      }
      return await originalImplementation?.(command, options);
    });

    await expect(
      session.pathExists('/workspace/blocked'),
    ).rejects.toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'modal',
        path: '/workspace/blocked',
        status: result.status,
      },
    });
  });

  test('clears exec yield timers when commands finish before timeout', async () => {
    vi.useFakeTimers();
    try {
      const client = new ModalSandboxClient();
      const session = await client.create(new Manifest(), {
        appName: 'sandbox-tests',
      } satisfies ModalSandboxClientOptions);

      const output = await session.execCommand({
        cmd: 'true',
        yieldTimeMs: 10_000,
      });

      expect(output).toContain('Process exited with code 0');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('wraps rejected process waits as provider errors', async () => {
    sandboxExecMock.mockResolvedValueOnce({
      stdin: {
        writeText: async (_text: string) => {},
        close: async () => {},
      },
      stdout: textStream('partial stdout\n'),
      stderr: textStream('partial stderr\n'),
      wait: async () => {
        throw new Error('wait failed');
      },
    });
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    } satisfies ModalSandboxClientOptions);

    await expect(session.execCommand({ cmd: 'false' })).rejects.toMatchObject({
      details: {
        provider: 'modal',
        operation: 'wait process',
        cause: 'wait failed',
      },
    });
  });

  test('allows disabling the Modal sleep command image override', async () => {
    const client = new ModalSandboxClient();

    await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      useSleepCmd: false,
    } satisfies ModalSandboxClientOptions);

    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_test' },
      expect.objectContaining({
        workdir: '/workspace',
      }),
    );
    expect(sandboxesCreateMock.mock.calls.at(-1)?.[2]).not.toHaveProperty(
      'command',
    );
  });

  test('passes Modal idleTimeoutMs through sandbox creation', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      idleTimeoutMs: 60_000,
    } satisfies ModalSandboxClientOptions);

    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_test' },
      expect.objectContaining({
        command: ['sleep', 'infinity'],
        idleTimeoutMs: 60_000,
      }),
    );
    expect(session.state.idleTimeoutMs).toBe(60_000);
  });

  test.each([
    {
      name: 'requests',
      options: { cpu: 1, memoryMiB: 2_048 },
    },
    {
      name: 'requests and limits',
      options: {
        cpu: 1,
        cpuLimit: 4,
        memoryMiB: 2_048,
        memoryLimitMiB: 8_192,
      },
    },
  ])('passes Modal resource $name through sandbox creation', async (entry) => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      ...entry.options,
    } satisfies ModalSandboxClientOptions);

    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_test' },
      expect.objectContaining(entry.options),
    );
    expect(session.state).toMatchObject(entry.options);
  });

  test('merges Modal resource defaults with per-create overrides', async () => {
    const client = new ModalSandboxClient({
      cpu: 1,
      cpuLimit: 4,
      memoryMiB: 2_048,
      memoryLimitMiB: 8_192,
    });

    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      cpu: 2,
      memoryLimitMiB: 4_096,
    } satisfies ModalSandboxClientOptions);

    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_test' },
      expect.objectContaining({
        cpu: 2,
        cpuLimit: 4,
        memoryMiB: 2_048,
        memoryLimitMiB: 4_096,
      }),
    );
    expect(session.state).toMatchObject({
      cpu: 2,
      cpuLimit: 4,
      memoryMiB: 2_048,
      memoryLimitMiB: 4_096,
    });
  });

  test('serializes and deserializes Modal resource settings', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      cpu: 1,
      cpuLimit: 4,
      memoryMiB: 2_048,
      memoryLimitMiB: 8_192,
    } satisfies ModalSandboxClientOptions);

    const serialized = await client.serializeSessionState(session.state);
    const restored = await new ModalSandboxClient({
      cpu: 0.5,
      cpuLimit: 2,
      memoryMiB: 1_024,
      memoryLimitMiB: 4_096,
    }).deserializeSessionState({
      ...serialized,
      cpu: 1_000_000,
      cpuLimit: 2_000_000,
      memoryMiB: 1_000_000_000,
      memoryLimitMiB: 2_000_000_000,
    });

    expect(restored).toMatchObject({
      cpu: 0.5,
      cpuLimit: 2,
      memoryMiB: 1_024,
      memoryLimitMiB: 4_096,
    });

    const unconfiguredRestored = await client.deserializeSessionState({
      ...serialized,
      cpu: [1, 4],
      cpuLimit: '4',
      memoryMiB: null,
      memoryLimitMiB: [2_048, 8_192],
    });
    expect(unconfiguredRestored.cpu).toBeUndefined();
    expect(unconfiguredRestored.cpuLimit).toBeUndefined();
    expect(unconfiguredRestored.memoryMiB).toBeUndefined();
    expect(unconfiguredRestored.memoryLimitMiB).toBeUndefined();

    const legacyPayload = { ...serialized };
    delete legacyPayload.cpu;
    delete legacyPayload.cpuLimit;
    delete legacyPayload.memoryMiB;
    delete legacyPayload.memoryLimitMiB;
    const legacyRestored = await client.deserializeSessionState(legacyPayload);

    expect(legacyRestored.cpu).toBeUndefined();
    expect(legacyRestored.cpuLimit).toBeUndefined();
    expect(legacyRestored.memoryMiB).toBeUndefined();
    expect(legacyRestored.memoryLimitMiB).toBeUndefined();
  });

  test.each([
    [{ cpu: 0 }, 'ModalSandboxClient cpu must be a positive number.'],
    [
      { cpu: Number.POSITIVE_INFINITY },
      'ModalSandboxClient cpu must be a positive number.',
    ],
    [
      { cpuLimit: 2 },
      'ModalSandboxClient cpu must be specified when cpuLimit is specified.',
    ],
    [
      { cpu: 2, cpuLimit: 1 },
      'ModalSandboxClient cpuLimit must be greater than or equal to cpu.',
    ],
    [
      { memoryMiB: 0 },
      'ModalSandboxClient memoryMiB must be a positive number.',
    ],
    [
      { memoryMiB: Number.NaN },
      'ModalSandboxClient memoryMiB must be a positive number.',
    ],
    [
      { memoryLimitMiB: 2_048 },
      'ModalSandboxClient memoryMiB must be specified when memoryLimitMiB is specified.',
    ],
    [
      { memoryMiB: 2_048, memoryLimitMiB: 1_024 },
      'ModalSandboxClient memoryLimitMiB must be greater than or equal to memoryMiB.',
    ],
  ])('rejects invalid Modal resource options %#', async (options, message) => {
    const client = new ModalSandboxClient();

    await expect(
      client.create(new Manifest(), {
        appName: 'sandbox-tests',
        ...options,
      } satisfies ModalSandboxClientOptions),
    ).rejects.toThrow(message);
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
  });

  test('requires fresh creation before resuming with trusted resources', async () => {
    const client = new ModalSandboxClient();
    const state: ModalSandboxSessionState = {
      sandboxId: 'sbx_test',
      appName: 'sandbox-tests',
      imageTag: 'debian:bookworm-slim',
      manifest: new Manifest(),
      workspacePersistence: 'tar',
      environment: {},
      useSleepCmd: true,
      cpu: 1_000_000,
      cpuLimit: 2_000_000,
      memoryMiB: 1_000_000_000,
      memoryLimitMiB: 2_000_000_000,
    };

    const resumeOptions = {
      clientOptions: {
        appName: 'sandbox-tests',
        cpu: 1,
        cpuLimit: 2,
        memoryMiB: 1_024,
        memoryLimitMiB: 2_048,
      },
    };

    expect(
      client.serializedSessionStateRequiresFreshCreationForOptions(
        state,
        resumeOptions,
      ),
    ).toBe(true);
    await expect(client.resume(state, resumeOptions)).rejects.toThrow(
      'Modal sandbox resume cannot verify the existing CPU or memory allocation.',
    );
    expect(sandboxesFromIdMock).not.toHaveBeenCalled();
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
  });

  test('merges constructor and run-level Modal resources before resume', async () => {
    const client = new ModalSandboxClient({
      cpuLimit: 4,
      memoryLimitMiB: 4_096,
    });
    const state: ModalSandboxSessionState = {
      sandboxId: 'sbx_test',
      appName: 'sandbox-tests',
      imageTag: 'debian:bookworm-slim',
      manifest: new Manifest(),
      workspacePersistence: 'tar',
      environment: {},
      useSleepCmd: true,
      cpu: 1_000_000,
      cpuLimit: 2_000_000,
      memoryMiB: 1_000_000_000,
      memoryLimitMiB: 2_000_000_000,
    };

    const restored = await client.deserializeSessionState(
      state as unknown as Record<string, unknown>,
    );
    const resumeOptions = {
      clientOptions: {
        appName: 'sandbox-tests',
        cpu: 2,
        memoryMiB: 1_024,
        memoryLimitMiB: 2_048,
      },
    };

    expect(
      client.serializedSessionStateRequiresFreshCreationForOptions(
        restored,
        resumeOptions,
      ),
    ).toBe(true);
    await expect(client.resume(restored, resumeOptions)).rejects.toThrow(
      'Modal sandbox resume cannot verify the existing CPU or memory allocation.',
    );
    expect(sandboxesFromIdMock).not.toHaveBeenCalled();
  });

  test('rejects an owned sandbox when trusted resources are omitted', async () => {
    const client = new ModalSandboxClient();
    const state: ModalSandboxSessionState = {
      sandboxId: 'sbx_test',
      appName: 'sandbox-tests',
      imageTag: 'debian:bookworm-slim',
      manifest: new Manifest(),
      workspacePersistence: 'tar',
      environment: {},
      useSleepCmd: true,
      cpu: 1_000_000,
      memoryMiB: 1_000_000_000,
    };

    expect(
      client.serializedSessionStateRequiresFreshCreationForOptions(state),
    ).toBe(true);
    await expect(client.resume(state)).rejects.toThrow(
      'Modal sandbox resume cannot verify the existing CPU or memory allocation.',
    );
    expect(sandboxesFromIdMock).not.toHaveBeenCalled();
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
    expect(sandboxTerminateMock).not.toHaveBeenCalled();
  });

  test('requires fresh creation when trusted Modal resources change', async () => {
    const client = new ModalSandboxClient({
      cpu: 1,
      cpuLimit: 4,
      memoryMiB: 1_024,
      memoryLimitMiB: 4_096,
    });
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      cpu: 2,
    } satisfies ModalSandboxClientOptions);

    expect(
      await client.canReusePreservedOwnedSession(session.state, {
        clientOptions: {
          appName: 'sandbox-tests',
          cpu: 2,
        },
        trustedManifest: session.state.manifest,
      }),
    ).toBe(true);

    expect(
      await client.canReusePreservedOwnedSession(session.state, {
        clientOptions: {
          appName: 'sandbox-tests',
          cpu: 3,
        },
        trustedManifest: session.state.manifest,
      }),
    ).toBe(false);
    expect(session.state).toMatchObject({
      cpu: 2,
      cpuLimit: 4,
      memoryMiB: 1_024,
      memoryLimitMiB: 4_096,
    });
  });

  test('rebinds resources when reusing a selected sandbox', async () => {
    const manifest = new Manifest();
    const state: ModalSandboxSessionState = {
      sandboxId: 'sbx_selected',
      appName: 'sandbox-tests',
      imageTag: 'debian:bookworm-slim',
      manifest,
      workspacePersistence: 'tar',
      environment: {},
      useSleepCmd: true,
      ownsSandbox: false,
      cpu: 1,
      cpuLimit: 2,
      memoryMiB: 1_024,
      memoryLimitMiB: 2_048,
    };
    captureLiveMountCredentialAuthorityIfAbsent(
      state.manifest,
      state.environment,
    );
    const client = new ModalSandboxClient();

    const reuseOptions = {
      trustedManifest: manifest,
      clientOptions: {
        appName: 'sandbox-tests',
        cpu: 2,
        memoryMiB: 2_048,
      },
    };
    await expect(
      client.canReusePreservedOwnedSession(state, reuseOptions),
    ).resolves.toBe(true);
    client.rebindPreservedOwnedSessionState(state, reuseOptions);
    expect(state).toMatchObject({
      cpu: 2,
      memoryMiB: 2_048,
    });
    expect(state.cpuLimit).toBeUndefined();
    expect(state.memoryLimitMiB).toBeUndefined();
  });

  test('requires fresh creation when mount credential environment changes', async () => {
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'logs',
          mountStrategy: { type: 'in_container' },
        },
      },
    }).withInContainerMountBroadCredentialExposureAcknowledged('data');
    const state: ModalSandboxSessionState = {
      sandboxId: 'sbx_test',
      appName: 'sandbox-tests',
      imageTag: 'debian:bookworm-slim',
      manifest,
      workspacePersistence: 'tar',
      environment: {
        AWS_ACCESS_KEY_ID: 'original-access',
        AWS_SECRET_ACCESS_KEY: 'original-secret',
      },
      useSleepCmd: true,
      cpu: 2,
    };
    captureLiveMountCredentialAuthorityIfAbsent(
      state.manifest,
      state.environment,
    );
    const client = new ModalSandboxClient({ cpu: 2 });

    await expect(
      client.canReusePreservedOwnedSession(state, {
        trustedManifest: manifest,
        clientOptions: {
          appName: 'sandbox-tests',
          cpu: 2,
          env: {
            AWS_ACCESS_KEY_ID: 'rotated-access',
            AWS_SECRET_ACCESS_KEY: 'rotated-secret',
          },
        },
      }),
    ).resolves.toBe(false);
  });

  test('materializes git_repo file subpaths as files', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === '--version') {
          return processSuccess('git version 2.0.0');
        }
        if (args[0] === 'clone') {
          const tempDir = args[args.length - 1];
          await mkdir(join(tempDir, 'nested'), { recursive: true });
          await writeFile(join(tempDir, 'nested', 'selected.txt'), 'selected');
          return processSuccess();
        }
        return processFailure('unexpected command');
      },
    );
    const client = new ModalSandboxClient({
      cpu: 1,
      cpuLimit: 2,
      memoryMiB: 1_024,
      memoryLimitMiB: 2_048,
    });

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
      {
        appName: 'sandbox-tests',
      },
    );

    expect(Buffer.from(files.get('/workspace/selected.txt')!)).toEqual(
      Buffer.from('selected'),
    );
  });

  test('passes Modal cloud bucket mounts to sandbox creation', async () => {
    const client = new ModalSandboxClient();

    await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            prefix: '2026/',
            endpointUrl: 'https://s3.us-east-1.amazonaws.com',
            mountPath: 'mounted/logs',
            mountStrategy: new ModalCloudBucketMountStrategy({
              secretName: 'modal-bucket-secret',
              secretEnvironmentName: 'prod',
            }),
          },
        },
      }),
      {
        appName: 'sandbox-tests',
      },
    );

    expect(secretFromNameMock).toHaveBeenCalledWith('modal-bucket-secret', {
      environment: 'prod',
    });
    expect(cloudBucketMountCreateMock).toHaveBeenCalledWith('logs', {
      bucketEndpointUrl: 'https://s3.us-east-1.amazonaws.com',
      keyPrefix: '2026/',
      readOnly: true,
      secret: { secretId: 'secret-from-name' },
    });
    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_test' },
      expect.objectContaining({
        command: ['sleep', 'infinity'],
        cloudBucketMounts: {
          '/workspace/mounted/logs': expect.objectContaining({
            bucketName: 'logs',
            params: {
              bucketEndpointUrl: 'https://s3.us-east-1.amazonaws.com',
              keyPrefix: '2026/',
              readOnly: true,
              secret: { secretId: 'secret-from-name' },
            },
          }),
        },
      }),
    );
  });

  test('rejects tar persistence with mounts under the workspace root', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            mountStrategy: new ModalCloudBucketMountStrategy({
              secretName: 'modal-bucket-secret',
            }),
          },
        },
      }),
      {
        appName: 'sandbox-tests',
      },
    );

    sandboxExecMock.mockClear();

    await expect(session.persistWorkspace()).rejects.toMatchObject({
      details: {
        provider: 'modal',
        feature: 'workspacePersistence.tar',
        root: '/workspace',
        mountPaths: ['/workspace/data'],
      },
    });
    expect(sandboxExecMock).not.toHaveBeenCalled();
  });

  test.skipIf(process.platform === 'win32')(
    'checks the restored Modal image identity across borrowed checkpoints',
    async ({ onTestFinished }) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'modal-image-')),
      );
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const client = new ModalSandboxClient({
        appName: 'sandbox-tests',
        sandbox: ModalSandboxSelector.fromId('sbx_test'),
        workspacePersistence: 'snapshot_directory',
      });
      const session = await client.create(new Manifest({ root }));
      const layout = join(root, 'mountinfo');
      const base = '1 0 0:1 / / rw - overlay overlay rw\n';
      const target = root.replace(/ /gu, '\\040');
      const image = (id: number) =>
        base + `${id} 1 0:2 / ${target} rw - overlay image rw\n`;
      await writeFile(layout, base);
      // Run the actual mount check against the provider's changing mount table.
      const exec = sandboxExecMock.getMockImplementation()!;
      sandboxExecMock.mockImplementation(async (command: string[], options) => {
        const result = await exec(command, options);
        if (!command[2]?.includes('/proc/self/mountinfo')) return result;
        // Only execute the preflight, never the archive operation on the host.
        const script = command[2].slice(0, command[2].indexOf('\n)') + 2);
        const check = spawnSync(
          '/bin/sh',
          [
            '-c',
            script.replace(/\/proc\/self\/mountinfo/gu, '"$1"'),
            'check',
            layout,
          ],
          { encoding: 'utf8' },
        );
        return {
          ...result,
          stdout: textStream(check.stdout),
          wait: async () => check.status,
        };
      });
      let id = 2;
      sandboxMountImageMock.mockImplementation(async () =>
        writeFile(layout, image(id++)),
      );
      const snapshot = await session.persistWorkspace();
      await session.hydrateWorkspace(snapshot);
      const saved = await session.persistWorkspace();
      expect(decodeNativeSnapshotRef(saved)?.provider).toBe(
        'modal_snapshot_directory',
      );
      const resumed = await client.resume(session.state);
      await resumed.hydrateWorkspace(saved);
      await resumed.persistWorkspace();

      await resumed.hydrateWorkspace(makeTarArchive([]));
      expect(sandboxFilesystemWriteBytesMock).toHaveBeenCalledOnce();
      class Checkpoint extends Capability {
        readonly type = 'checkpoint';
        override async instructions() {
          await this._session!.persistWorkspace!();
          return null;
        }
      }
      const agent = new SandboxAgent({
        name: 'Worker',
        defaultManifest: new Manifest({ root }),
        capabilities: [new Checkpoint()],
        model: new ScriptedModel([[assistantMessage('done')]]),
      });
      await new Runner({ tracingDisabled: true }).run(agent, 'Checkpoint', {
        sandbox: { client, sessionState: session.state },
      });
      const other = await client.resume({ ...resumed.state });
      await expect(other.persistWorkspace()).rejects.toThrow(
        /unmounted workspace/,
      );
      await writeFile(
        layout,
        image(3) + `4 3 0:4 / ${target}/data rw - fuse bucket rw\n`,
      );
      await expect(resumed.persistWorkspace()).rejects.toThrow(
        /unmounted workspace/,
      );
      await expect(
        resumed.hydrateWorkspace(makeTarArchive([])),
      ).rejects.toThrow(/failed to hydrate/);
      expect(sandboxFilesystemWriteBytesMock).toHaveBeenCalledOnce();
      await writeFile(layout, image(5));
      await expect(resumed.persistWorkspace()).rejects.toThrow(
        /unmounted workspace/,
      );
      await expect(resumed.hydrateWorkspace(saved)).rejects.toThrow();
      expect(sandboxSnapshotDirectoryMock).toHaveBeenCalledTimes(4);
      expect(sandboxMountImageMock).toHaveBeenCalledTimes(2);
      expect(sandboxTerminateMock).not.toHaveBeenCalled();
    },
  );

  test('checks the live bucket layout on borrowed and resumed Modal sandboxes', async () => {
    const owner = await new ModalSandboxClient().create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            mountStrategy: new ModalCloudBucketMountStrategy({
              secretName: 'modal-bucket-secret',
            }),
          },
        },
      }),
      { appName: 'sandbox-tests' },
    );
    const client = new ModalSandboxClient({
      appName: 'sandbox-tests',
      sandbox: ModalSandboxSelector.fromId(owner.state.sandboxId!),
    });
    const selected = await client.create(new Manifest());
    const native = await client.create(new Manifest(), {
      workspacePersistence: 'snapshot_directory',
    });
    const resumed = await client.resume(native.state);
    const exec = sandboxExecMock.getMockImplementation()!;
    let mounted = true;
    sandboxExecMock.mockImplementation(async (command: string[], options) => {
      const result = await exec(command, options);
      if (mounted && command[2]?.includes('/proc/self/mountinfo'))
        return { ...result, wait: async () => 1 };
      return result;
    });
    const snapshot = encodeNativeSnapshotRef({
      provider: 'modal_snapshot_directory',
      snapshotId: 'im_existing',
      workspacePersistence: 'snapshot_directory',
    });
    await expect(selected.persistWorkspace()).rejects.toThrow(
      /failed to create a workspace tar/,
    );
    await expect(selected.hydrateWorkspace(makeTarArchive([]))).rejects.toThrow(
      /failed to hydrate/,
    );
    await expect(resumed.persistWorkspace()).rejects.toThrow(
      /unmounted workspace/,
    );
    await expect(resumed.hydrateWorkspace(snapshot)).rejects.toThrow();
    expect(sandboxSnapshotDirectoryMock).not.toHaveBeenCalled();
    expect(sandboxMountImageMock).not.toHaveBeenCalled();
    expect(sandboxFilesystemWriteBytesMock).not.toHaveBeenCalled();
    expect(sandboxTerminateMock).not.toHaveBeenCalled();
    mounted = false;
    await selected.hydrateWorkspace(makeTarArchive([]));
    await resumed.hydrateWorkspace(await resumed.persistWorkspace());
    expect(sandboxMountImageMock).toHaveBeenCalledOnce();
    await resumed.close();
    expect(sandboxTerminateMock).not.toHaveBeenCalled();
  });

  test('prevents directory snapshots from covering a non-ephemeral workspace mount', async () => {
    const session = await new ModalSandboxClient().create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            ephemeral: false,
            mountStrategy: new ModalCloudBucketMountStrategy({
              secretName: 'modal-bucket-secret',
            }),
          },
        },
      }),
      { appName: 'sandbox-tests', workspacePersistence: 'snapshot_directory' },
    );
    await expect(session.persistWorkspace()).rejects.toThrow(/cannot use tar/);
    await expect(
      session.hydrateWorkspace(
        encodeNativeSnapshotRef({
          provider: 'modal_snapshot_directory',
          snapshotId: 'im_test',
          workspacePersistence: 'snapshot_directory',
        }),
      ),
    ).rejects.toThrow(/over workspace mounts/);
  });

  test('rejects tar hydration with mounts under the workspace root', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            mountStrategy: new ModalCloudBucketMountStrategy({
              secretName: 'modal-bucket-secret',
            }),
          },
        },
      }),
      {
        appName: 'sandbox-tests',
      },
    );

    sandboxExecMock.mockClear();
    sandboxFilesystemWriteBytesMock.mockClear();

    await expect(
      session.hydrateWorkspace(
        makeTarArchive([{ name: 'README.md', content: 'restored' }]),
      ),
    ).rejects.toMatchObject({
      details: {
        provider: 'modal',
        feature: 'workspacePersistence.tar',
        root: '/workspace',
        mountPaths: ['/workspace/data'],
      },
    });
    expect(sandboxExecMock).not.toHaveBeenCalled();
    expect(sandboxFilesystemWriteBytesMock).not.toHaveBeenCalled();
  });

  test('rejects ephemeral paths before tar hydration side effects', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          logs: { type: 'dir', ephemeral: true },
        },
      }),
      {
        appName: 'sandbox-tests',
      },
    );

    sandboxExecMock.mockClear();
    sandboxFilesystemWriteBytesMock.mockClear();

    await expect(
      session.hydrateWorkspace(
        makeTarArchive([
          { name: 'logs/events.jsonl', content: 'persisted log' },
        ]),
      ),
    ).rejects.toMatchObject({
      details: {
        reason: 'archive member overlaps protected path: logs',
      },
    });
    expect(sandboxExecMock).not.toHaveBeenCalled();
    expect(sandboxFilesystemWriteBytesMock).not.toHaveBeenCalled();
  });

  test('rejects partial S3 cloud bucket credentials', async () => {
    const client = new ModalSandboxClient();

    await expect(
      client.create(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'logs',
              accessKeyId: 'access-key',
              mountStrategy: new ModalCloudBucketMountStrategy(),
            },
          },
        }),
        {
          appName: 'sandbox-tests',
        },
      ),
    ).rejects.toMatchObject({
      details: {
        mountType: 's3_mount',
      },
    });
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
  });

  test('rejects partial GCS cloud bucket credentials even with a secret name', async () => {
    const client = new ModalSandboxClient();

    const createPromise = client.create(
      new Manifest({
        entries: {
          data: {
            type: 'gcs_mount',
            bucket: 'logs',
            accessId: 'access-id',
            mountStrategy: new ModalCloudBucketMountStrategy({
              secretName: 'modal-bucket-secret',
            }),
          },
        },
      }),
      {
        appName: 'sandbox-tests',
      },
    );

    await expect(createPromise).rejects.toThrow(
      'gcs_mount requires both accessId and secretAccessKey when either is provided.',
    );
    await expect(createPromise).rejects.toMatchObject({
      details: {
        mountType: 'gcs_mount',
      },
    });
    expect(secretFromNameMock).not.toHaveBeenCalled();
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
  });

  test('rejects mount manifests when reusing an existing sandbox', async () => {
    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
    });

    await expect(
      client.create(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'logs',
              mountStrategy: new ModalCloudBucketMountStrategy({
                secretName: 'modal-bucket-secret',
              }),
            },
          },
        }),
        {
          appName: 'sandbox-tests',
        },
      ),
    ).rejects.toMatchObject({
      details: {
        provider: 'modal',
        feature: 'manifest.mounts',
        mountPaths: ['/workspace/data'],
      },
    });
    expect(appsFromNameMock).not.toHaveBeenCalled();
    expect(secretFromNameMock).not.toHaveBeenCalled();
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
    expect(sandboxesFromIdMock).not.toHaveBeenCalled();
  });

  test('wraps Modal cloud bucket secret failures as provider errors', async () => {
    const client = new ModalSandboxClient();
    secretFromNameMock.mockRejectedValueOnce(new Error('secret failed'));

    const createPromise = client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            mountStrategy: new ModalCloudBucketMountStrategy({
              secretName: 'modal-bucket-secret',
            }),
          },
        },
      }),
      {
        appName: 'sandbox-tests',
      },
    );

    await expect(createPromise).rejects.toBeInstanceOf(SandboxProviderError);
    await expect(createPromise).rejects.toMatchObject({
      details: {
        provider: 'modal',
        operation: 'resolve cloud bucket secret',
        bucketName: 'logs',
        secretName: 'modal-bucket-secret',
        cause: 'secret failed',
      },
    });
  });

  test('redacts Modal inline cloud bucket credential failures', async () => {
    const accessKeyId = 'MODAL_ACCESS_KEY_SENTINEL';
    const secretAccessKey = 'MODAL_SECRET_KEY_SENTINEL';
    const providerError = Object.assign(
      new Error(`secret creation failed for ${accessKeyId}`),
      {
        statusCode: 503,
        requestId: `req_${secretAccessKey}`,
        response: {
          status: 503,
          data: {
            error: {
              message: secretAccessKey,
            },
          },
        },
        cause: new Error(secretAccessKey),
      },
    );
    secretFromObjectMock.mockRejectedValueOnce(providerError);
    const client = new ModalSandboxClient();

    const caught = await client
      .create(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'logs',
              accessKeyId,
              secretAccessKey,
              mountStrategy: new ModalCloudBucketMountStrategy(),
            },
          },
        }),
        {
          appName: 'sandbox-tests',
        },
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(caught).toBeInstanceOf(SandboxProviderError);
    const exposedError = caught as SandboxProviderError;
    expect(exposedError.message).toBe(
      'ModalSandboxClient failed to create cloud bucket secret.',
    );
    expect(exposedError.details).toEqual({
      provider: 'modal',
      operation: 'create cloud bucket secret',
      bucketName: 'logs',
      retryable: true,
    });
    expect(secretFromObjectMock).toHaveBeenCalledWith({
      AWS_ACCESS_KEY_ID: accessKeyId,
      AWS_SECRET_ACCESS_KEY: secretAccessKey,
    });
    expect(String(caught)).not.toContain(accessKeyId);
    expect(String(caught)).not.toContain(secretAccessKey);
    expect(JSON.stringify(caught)).not.toContain(accessKeyId);
    expect(JSON.stringify(caught)).not.toContain(secretAccessKey);
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
  });

  test('supports image and sandbox selectors without snake_case aliases', async () => {
    const existingSandbox = {
      sandboxId: 'sbx_existing',
      exec: sandboxExecMock,
      terminate: sandboxTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    sandboxesFromIdMock.mockResolvedValueOnce(existingSandbox);
    imagesFromIdMock.mockRejectedValueOnce(new Error('image unavailable'));
    const client = new ModalSandboxClient({
      image: ModalImageSelector.fromId('im_existing'),
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
    });

    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });

    expect(imagesFromIdMock).not.toHaveBeenCalled();
    expect(imagesFromRegistryMock).not.toHaveBeenCalled();
    expect(appsFromNameMock).not.toHaveBeenCalled();
    expect(sandboxesFromIdMock).toHaveBeenCalledWith('sbx_existing');
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
    expect(session.state).toMatchObject({
      sandboxId: 'sbx_existing',
      ownsSandbox: false,
      imageId: 'im_existing',
      imageTag: 'debian:bookworm-slim',
    });
  });

  test('keeps selector inputs structural for lightweight caller mocks', () => {
    const imageSelector = ModalImageSelector.fromImage({
      imageId: 'im_structural',
      cmd: () => ({ imageId: 'im_cmd' }),
    });
    const sandboxSelector = ModalSandboxSelector.fromSandbox({
      sandboxId: 'sbx_structural',
    });

    expect(imageSelector).toMatchObject({
      kind: 'image',
      value: { imageId: 'im_structural' },
    });
    expect(sandboxSelector).toMatchObject({
      kind: 'sandbox',
      value: { sandboxId: 'sbx_structural' },
    });
  });

  test('looks up reused sandbox apps without creating them for snapshot filesystem restore', async () => {
    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
      workspacePersistence: 'snapshot_filesystem',
    });

    await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    } satisfies ModalSandboxClientOptions);

    expect(appsFromNameMock).toHaveBeenCalledWith('sandbox-tests', {
      createIfMissing: false,
    });
    expect(sandboxesFromIdMock).toHaveBeenCalledWith('sbx_existing');
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
  });

  test('does not terminate reused sandboxes on close', async () => {
    const existingSandbox = {
      sandboxId: 'sbx_existing',
      exec: sandboxExecMock,
      terminate: sandboxTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    sandboxesFromIdMock.mockResolvedValueOnce(existingSandbox);
    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
      cpu: 2,
      memoryMiB: 2_048,
    });

    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    await session.close();

    expect(sandboxesFromIdMock).toHaveBeenCalledWith('sbx_existing');
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
    expect(sandboxTerminateMock).not.toHaveBeenCalled();
  });

  test('preserves reused sandbox ownership when resuming', async () => {
    const existingSandbox = {
      sandboxId: 'sbx_existing',
      exec: sandboxExecMock,
      terminate: sandboxTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    sandboxesFromIdMock.mockResolvedValueOnce(existingSandbox);
    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
      cpu: 2,
      memoryMiB: 2_048,
    });

    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    expect(
      client.serializedSessionStateRequiresFreshCreationForOptions(
        session.state,
        {
          clientOptions: {
            appName: 'sandbox-tests',
            cpu: 2,
            memoryMiB: 2_048,
          },
        },
      ),
    ).toBe(false);
    sandboxesFromIdMock.mockResolvedValueOnce(existingSandbox);
    const resumed = await client.resume(
      session.state as ModalSandboxSessionState,
    );
    await resumed.close();

    expect(session.state.ownsSandbox).toBe(false);
    expect(resumed.state.ownsSandbox).toBe(false);
    expect(appsFromNameMock).not.toHaveBeenCalled();
    expect(sandboxTerminateMock).not.toHaveBeenCalled();
  });

  test('does not terminate reused sandboxes when manifest setup fails', async () => {
    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
    });
    sandboxFilesystemWriteBytesMock.mockRejectedValueOnce(
      new Error('write failed'),
    );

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
        {
          appName: 'sandbox-tests',
        },
      ),
    ).rejects.toThrow('write failed');

    expect(sandboxesFromIdMock).toHaveBeenCalledWith('sbx_existing');
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
    expect(sandboxTerminateMock).not.toHaveBeenCalled();
  });

  test('supports editor operations and selected live resume', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(
      new Manifest({
        remoteMountCommandAllowlist: ['cat'],
      }),
      {
        appName: 'sandbox-tests',
      },
    );

    const editor = session.createEditor?.();
    if (!editor) {
      throw new Error('Expected ModalSandboxSession.createEditor().');
    }

    await editor.createFile({
      type: 'create_file',
      path: 'notes.txt',
      diff: '+hello\n',
    });
    await editor.updateFile({
      type: 'update_file',
      path: 'notes.txt',
      diff: ' hello\n+world\n',
    });
    await session.materializeEntry?.({
      path: '.agents/lazy/SKILL.md',
      entry: {
        type: 'file',
        content: '# Lazy\n',
      },
    });

    const resumed = await client.resume?.({
      ...session.state,
      ownsSandbox: false,
    } as ModalSandboxSessionState);
    await editor.deleteFile({
      type: 'delete_file',
      path: 'notes.txt',
    });

    expect(files.get('/workspace/notes.txt')).toBeUndefined();
    expect(session.state.manifest.remoteMountCommandAllowlist).toEqual(['cat']);
    expect(sandboxesFromIdMock).toHaveBeenCalledWith('sbx_test');
    expect(resumed?.state.sandboxId).toBe('sbx_test');
  });

  test('serializes live mutations and snapshots caller-owned entries', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    const writeGate = deferred<void>();
    const writeStarted = deferred<void>();
    sandboxFilesystemWriteBytesMock.mockImplementationOnce(
      async (data: Uint8Array | ArrayBuffer | Buffer, path: string) => {
        writeStarted.resolve();
        await writeGate.promise;
        files.set(
          path,
          data instanceof Uint8Array ? data : new Uint8Array(data),
        );
      },
    );
    const entry = { type: 'file' as const, content: 'original' };

    const firstMutation = session.materializeEntry({
      path: 'first.txt',
      entry,
    });
    await writeStarted.promise;
    entry.content = 'mutated';

    const secondMutation = session.materializeEntry({
      path: 'second.txt',
      entry: { type: 'file', content: 'second' },
    });
    await expect(client.serializeSessionState(session.state)).rejects.toThrow(
      /cannot be inspected while a manifest mutation is in progress/u,
    );
    expect(files.get('/workspace/second.txt')).toBeUndefined();

    writeGate.resolve();
    await Promise.all([firstMutation, secondMutation]);
    expect(new TextDecoder().decode(files.get('/workspace/first.txt'))).toBe(
      'original',
    );
    expect(new TextDecoder().decode(files.get('/workspace/second.txt'))).toBe(
      'second',
    );
    expect(session.state.manifest.entries).toHaveProperty('second.txt');
  });

  test('wraps selected Modal resume SDK failures as provider errors', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    sandboxesFromIdMock.mockRejectedValueOnce(new Error('resume failed'));

    await expect(
      client.resume({
        ...session.state,
        ownsSandbox: false,
      } as ModalSandboxSessionState),
    ).rejects.toMatchObject({
      details: {
        provider: 'modal',
        operation: 'resume sandbox',
        sandboxId: 'sbx_test',
        cause: 'resume failed',
      },
    });
  });

  test('accepts absolute workspace paths for filesystem helpers', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          'README.md': {
            type: 'file',
            content: '# Hello from Modal\n',
          },
        },
      }),
      {
        appName: 'sandbox-tests',
      },
    );
    const editor = session.createEditor?.();
    if (!editor) {
      throw new Error('Expected ModalSandboxSession.createEditor().');
    }

    await editor.updateFile({
      type: 'update_file',
      path: '/workspace/README.md',
      diff: '@@\n-# Hello from Modal\n+# Updated from Modal\n',
    });
    const exists = await session.pathExists('/workspace/README.md');
    const directoryExists = await session.directoryExists('/workspace');

    expect(files.get('/workspace/README.md')).toEqual(
      new TextEncoder().encode('# Updated from Modal\n'),
    );
    expect(exists).toBe(true);
    expect(directoryExists).toBe(true);
    await expect(
      session.pathExists('/workspace/../tmp/README.md'),
    ).rejects.toThrow(/escapes the workspace root/);
  });

  test('preserves configured credentials when resuming selected sandboxes', async () => {
    const client = new ModalSandboxClient({
      appName: 'sandbox-tests',
      tokenId: 'token-id',
      tokenSecret: 'token-secret',
    });
    const session = await client.create(new Manifest());

    await client.resume({
      ...session.state,
      ownsSandbox: false,
    } as ModalSandboxSessionState);

    expect(modalClientParams.at(-1)).toMatchObject({
      tokenId: 'token-id',
      tokenSecret: 'token-secret',
    });
  });

  test('defers cloud bucket mount secret resolution during plain resume', async () => {
    const client = new ModalSandboxClient();
    const state: ModalSandboxSessionState = {
      sandboxId: 'sbx_test',
      appName: 'sandbox-tests',
      imageTag: 'debian:bookworm-slim',
      manifest: new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            mountStrategy: new ModalCloudBucketMountStrategy({
              secretName: 'modal-bucket-secret',
            }),
          },
        },
      }),
      workspacePersistence: 'snapshot_filesystem',
      environment: {},
      useSleepCmd: true,
      ownsSandbox: false,
      cpu: 1_000_000,
      cpuLimit: 2_000_000,
      memoryMiB: 1_000_000_000,
      memoryLimitMiB: 2_000_000_000,
    };

    const session = await client.resume(state);

    expect(sandboxesFromIdMock).toHaveBeenCalledWith('sbx_test');
    expect(secretFromNameMock).not.toHaveBeenCalled();
    expect(secretFromObjectMock).not.toHaveBeenCalled();

    await session.hydrateWorkspace(
      encodeNativeSnapshotRef({
        provider: 'modal_snapshot_filesystem',
        snapshotId: 'im_snapshot_fs',
        workspacePersistence: 'snapshot_filesystem',
      }),
    );

    expect(secretFromNameMock).toHaveBeenCalledWith('modal-bucket-secret', {});
    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_snapshot_fs' },
      expect.objectContaining({
        cloudBucketMounts: {
          '/workspace/data': expect.objectContaining({
            bucketName: 'logs',
            params: expect.objectContaining({
              secret: { secretId: 'secret-from-name' },
            }),
          }),
        },
      }),
    );
  });

  test('preserves client env while manifest values take precedence', async () => {
    const client = new ModalSandboxClient({
      env: {
        CLIENT_ONLY: 'override',
        TOKEN: 'client',
      },
    });
    const session = await client.create(
      new Manifest({
        environment: {
          MANIFEST_FLAG: 'enabled',
          TOKEN: 'manifest',
        },
      }),
      {
        appName: 'sandbox-tests',
      },
    );
    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_test' },
      expect.objectContaining({
        command: ['sleep', 'infinity'],
        env: {
          CLIENT_ONLY: 'override',
          MANIFEST_FLAG: 'enabled',
          TOKEN: 'manifest',
        },
      }),
    );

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

    expect(session.state.environment).toEqual({
      CLIENT_ONLY: 'override',
      MANIFEST_FLAG: 'updated',
      EXTRA_FLAG: 'present',
      TOKEN: 'manifest-updated',
    });
    expect(sandboxExecMock).toHaveBeenLastCalledWith(
      expect.any(Array),
      expect.objectContaining({
        env: {
          CLIENT_ONLY: 'override',
          MANIFEST_FLAG: 'updated',
          EXTRA_FLAG: 'present',
          TOKEN: 'manifest-updated',
        },
      }),
    );
  });

  test('rejects live Modal cloud bucket mount updates', async () => {
    const client = new ModalSandboxClient({
      workspacePersistence: 'snapshot_filesystem',
    });
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    sandboxesCreateMock.mockClear();
    secretFromNameMock.mockClear();

    await expect(
      session.applyManifest(
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'updated-logs',
              mountPath: 'data',
              mountStrategy: new ModalCloudBucketMountStrategy({
                secretName: 'modal-bucket-secret',
              }),
            },
          },
        }),
      ),
    ).rejects.toMatchObject({
      details: {
        provider: 'modal',
        feature: 'manifest.mounts',
        mountPaths: ['/workspace/data'],
      },
    });

    expect(secretFromNameMock).not.toHaveBeenCalled();
    expect(sandboxesCreateMock).not.toHaveBeenCalled();
  });

  test('rejects live Modal updates that replace existing cloud bucket mounts', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            mountStrategy: new ModalCloudBucketMountStrategy({
              secretName: 'modal-bucket-secret',
            }),
          },
        },
      }),
      {
        appName: 'sandbox-tests',
      },
    );
    sandboxExecMock.mockClear();
    sandboxFilesystemWriteBytesMock.mockClear();

    await expect(
      session.applyManifest(
        new Manifest({
          entries: {
            data: {
              type: 'file',
              content: 'replacement',
            },
          },
        }),
      ),
    ).rejects.toMatchObject({
      details: {
        provider: 'modal',
        feature: 'manifest.mounts',
        mountPaths: ['/workspace/data'],
      },
    });

    await expect(
      session.materializeEntry!({
        path: 'data/notes.txt',
        entry: {
          type: 'file',
          content: 'notes',
        },
      }),
    ).rejects.toMatchObject({
      details: {
        provider: 'modal',
        feature: 'manifest.mounts',
        mountPaths: ['/workspace/data'],
      },
    });

    expect(sandboxExecMock).not.toHaveBeenCalled();
    expect(sandboxFilesystemWriteBytesMock).not.toHaveBeenCalled();
    expect(session.state.manifest.mountTargets()).toHaveLength(1);
  });

  test('keeps Modal 0.11 image builder configuration local to each client', async () => {
    modalVersionMock.mockReturnValue('0.11.2');
    const first = new ModalSandboxClient({
      appName: 'sandbox-tests',
      imageBuilderVersion: '2025.06',
    });
    const second = new ModalSandboxClient({
      appName: 'sandbox-tests',
      imageBuilderVersion: '2026.01',
    });
    await first.create(new Manifest());
    await second.create(new Manifest());
    await new ModalSandboxClient({ appName: 'sandbox-tests' }).create(
      new Manifest(),
    );
    expect(modalClientProfiles).toEqual([
      { imageBuilderVersion: '2025.06' },
      { imageBuilderVersion: '2026.01' },
      {},
    ]);
    expect(modalClientProfiles[0]).not.toBe(modalClientProfiles[1]);
  });

  test.each([
    ['0.7.6', 12_345],
    ['0.11.2', { timeoutMs: 12_345, ttlMs: null }],
  ])(
    'persists and hydrates snapshot_filesystem references with Modal %s',
    async (version, snapshotOptions) => {
      modalVersionMock.mockReturnValue(version);
      const client = new ModalSandboxClient();
      const session = await client.create(new Manifest(), {
        appName: 'sandbox-tests',
        workspacePersistence: 'snapshot_filesystem',
        snapshotFilesystemTimeoutMs: 12_345,
        snapshotFilesystemRestoreTimeoutMs: 23_456,
        idleTimeoutMs: 60_000,
        cpu: 1,
        cpuLimit: 4,
        memoryMiB: 2_048,
        memoryLimitMiB: 8_192,
        exposedPorts: [3000],
      } satisfies ModalSandboxClientOptions);

      const snapshotBytes = await session.persistWorkspace();
      const ref = decodeNativeSnapshotRef(snapshotBytes);

      expect(sandboxSnapshotFilesystemMock).toHaveBeenCalledWith(
        snapshotOptions,
      );
      expect(ref).toEqual({
        provider: 'modal_snapshot_filesystem',
        snapshotId: 'im_snapshot_fs',
        workspacePersistence: 'snapshot_filesystem',
      });

      sandboxesCreateMock.mockClear();
      await session.hydrateWorkspace(snapshotBytes);

      expect(imagesFromIdMock).toHaveBeenCalledWith('im_snapshot_fs');
      expect(sandboxesCreateMock).toHaveBeenCalledWith(
        { appId: 'ap_test' },
        { imageId: 'im_snapshot_fs' },
        expect.objectContaining({
          workdir: '/workspace',
          env: {},
          idleTimeoutMs: 60_000,
          cpu: 1,
          cpuLimit: 4,
          memoryMiB: 2_048,
          memoryLimitMiB: 8_192,
          encryptedPorts: [3000],
        }),
      );
      expect(sandboxTerminateMock).toHaveBeenCalledOnce();
      expect(session.state.snapshotFilesystemRestoreTimeoutMs).toBe(23_456);
      expect(session.state.idleTimeoutMs).toBe(60_000);
      expect(session.state.cpu).toBe(1);
      expect(session.state.cpuLimit).toBe(4);
      expect(session.state.memoryMiB).toBe(2_048);
      expect(session.state.memoryLimitMiB).toBe(8_192);
    },
  );

  test('persists an empty tar when the workspace root is ephemeral', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          '': {
            type: 'dir',
            ephemeral: true,
          },
        },
      }),
      {
        appName: 'sandbox-tests',
        workspacePersistence: 'snapshot_filesystem',
      } satisfies ModalSandboxClientOptions,
    );
    sandboxExecMock.mockClear();
    sandboxFilesystemReadBytesMock.mockClear();

    const snapshotBytes = await session.persistWorkspace();

    expect(sandboxSnapshotFilesystemMock).not.toHaveBeenCalled();
    expect(decodeNativeSnapshotRef(snapshotBytes)).toBeUndefined();
    expect(snapshotBytes).toEqual(makeTarArchive([]));
    expect(sandboxExecMock).not.toHaveBeenCalled();
    expect(sandboxFilesystemReadBytesMock).not.toHaveBeenCalled();
  });

  test('clears cached exposed ports after snapshot filesystem restore', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_filesystem',
      exposedPorts: [3000],
    } satisfies ModalSandboxClientOptions);
    const originalEndpoint = await session.resolveExposedPort(3000);
    const snapshotBytes = await session.persistWorkspace();
    const replacementTunnelsMock = vi.fn().mockResolvedValue({
      3000: {
        host: '3000-restored-modal.example.test',
        port: 443,
      },
    });
    const replacementSandbox = {
      sandboxId: 'sbx_restored',
      exec: sandboxExecMock,
      terminate: vi.fn().mockResolvedValue(undefined),
      poll: sandboxPollMock,
      tunnels: replacementTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    sandboxesCreateMock.mockResolvedValueOnce(replacementSandbox);

    await session.hydrateWorkspace(snapshotBytes);
    const restoredEndpoint = await session.resolveExposedPort(3000);

    expect(originalEndpoint.host).toBe('3000-modal.example.test');
    expect(restoredEndpoint).toMatchObject({
      host: '3000-restored-modal.example.test',
      port: 443,
      tls: true,
    });
    expect(sandboxTunnelsMock).toHaveBeenCalledOnce();
    expect(replacementTunnelsMock).toHaveBeenCalledWith(10_000);
    expect(session.state.exposedPorts?.['3000']).toBe(restoredEndpoint);
  });

  test('keeps caller-owned sandboxes alive when restoring snapshot filesystems', async () => {
    const previousTerminateMock = vi.fn().mockResolvedValue(undefined);
    const previousSandbox = {
      sandboxId: 'sbx_existing',
      exec: sandboxExecMock,
      terminate: previousTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    const replacementTerminateMock = vi.fn().mockResolvedValue(undefined);
    const replacementSandbox = {
      ...previousSandbox,
      sandboxId: 'sbx_restored',
      terminate: replacementTerminateMock,
    };
    sandboxesFromIdMock.mockResolvedValueOnce(previousSandbox);
    sandboxesCreateMock.mockResolvedValueOnce(replacementSandbox);
    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
    });
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_filesystem',
      cpu: 1,
      cpuLimit: 2,
      memoryMiB: 1_024,
      memoryLimitMiB: 2_048,
    } satisfies ModalSandboxClientOptions);

    const reuseOptions = {
      trustedManifest: session.state.manifest,
      clientOptions: {
        appName: 'sandbox-tests',
        cpu: 3,
        memoryMiB: 3_072,
      },
    };
    await expect(
      client.canReusePreservedOwnedSession(session.state, reuseOptions),
    ).resolves.toBe(true);
    client.rebindPreservedOwnedSessionState(session.state, reuseOptions);

    await session.hydrateWorkspace(
      encodeNativeSnapshotRef({
        provider: 'modal_snapshot_filesystem',
        snapshotId: 'im_snapshot_fs',
        workspacePersistence: 'snapshot_filesystem',
      }),
    );
    await session.close();

    expect(previousTerminateMock).not.toHaveBeenCalled();
    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_snapshot_fs' },
      expect.objectContaining({
        cpu: 3,
        memoryMiB: 3_072,
      }),
    );
    const replacementParams = sandboxesCreateMock.mock.calls.at(-1)?.[2];
    expect(replacementParams).not.toHaveProperty('cpuLimit');
    expect(replacementParams).not.toHaveProperty('memoryLimitMiB');
    expect(session.state).toMatchObject({
      sandboxId: 'sbx_restored',
      ownsSandbox: true,
      cpu: 3,
      memoryMiB: 3_072,
    });
    expect(session.state.cpuLimit).toBeUndefined();
    expect(session.state.memoryLimitMiB).toBeUndefined();
    expect(replacementTerminateMock).toHaveBeenCalledOnce();
  });

  test('drops caller-owned active processes when restoring snapshot filesystems', async () => {
    const closeStdinMock = vi.fn().mockResolvedValue(undefined);
    const cancelStdoutMock = vi.fn();
    const cancelStderrMock = vi.fn();
    sandboxExecMock.mockResolvedValueOnce({
      stdin: {
        writeText: async (_text: string) => {},
        close: closeStdinMock,
      },
      stdout: new ReadableStream<string>({
        cancel: cancelStdoutMock,
      }),
      stderr: new ReadableStream<string>({
        cancel: cancelStderrMock,
      }),
      wait: async () => await new Promise<number>(() => {}),
    });
    const previousTerminateMock = vi.fn().mockResolvedValue(undefined);
    const previousSandbox = {
      sandboxId: 'sbx_existing',
      exec: sandboxExecMock,
      terminate: previousTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    const replacementTerminateMock = vi.fn().mockResolvedValue(undefined);
    const replacementSandbox = {
      ...previousSandbox,
      sandboxId: 'sbx_restored',
      terminate: replacementTerminateMock,
    };
    sandboxesFromIdMock.mockResolvedValueOnce(previousSandbox);
    sandboxesCreateMock.mockResolvedValueOnce(replacementSandbox);
    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
    });
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_filesystem',
    } satisfies ModalSandboxClientOptions);
    const started = await session.execCommand({
      cmd: 'long-running',
      yieldTimeMs: 0,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const activeProcesses = (
      session as unknown as {
        activeProcesses: Map<number, unknown>;
      }
    ).activeProcesses;

    expect(activeProcesses.has(sessionId)).toBe(true);

    await session.hydrateWorkspace(
      encodeNativeSnapshotRef({
        provider: 'modal_snapshot_filesystem',
        snapshotId: 'im_snapshot_fs',
        workspacePersistence: 'snapshot_filesystem',
      }),
    );

    expect(previousTerminateMock).not.toHaveBeenCalled();
    expect(closeStdinMock).toHaveBeenCalledOnce();
    expect(cancelStdoutMock).toHaveBeenCalledOnce();
    expect(cancelStderrMock).toHaveBeenCalledOnce();
    expect(activeProcesses.size).toBe(0);

    await session.close();
    expect(replacementTerminateMock).toHaveBeenCalledOnce();
  });

  test('stops active output pumps when closing external sandboxes', async () => {
    const closeStdinMock = vi.fn().mockResolvedValue(undefined);
    const cancelStdoutMock = vi.fn();
    const cancelStderrMock = vi.fn();
    sandboxExecMock.mockResolvedValueOnce({
      stdin: {
        writeText: async (_text: string) => {},
        close: closeStdinMock,
      },
      stdout: new ReadableStream<string>({
        cancel: cancelStdoutMock,
      }),
      stderr: new ReadableStream<string>({
        cancel: cancelStderrMock,
      }),
      wait: async () => await new Promise<number>(() => {}),
    });
    const terminateMock = vi.fn().mockResolvedValue(undefined);
    sandboxesFromIdMock.mockResolvedValueOnce({
      sandboxId: 'sbx_existing',
      exec: sandboxExecMock,
      terminate: terminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    });
    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
    });
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });

    await session.execCommand({
      cmd: 'long-running',
      yieldTimeMs: 0,
    });
    await session.close();

    expect(closeStdinMock).toHaveBeenCalledOnce();
    expect(cancelStdoutMock).toHaveBeenCalledOnce();
    expect(cancelStderrMock).toHaveBeenCalledOnce();
    expect(terminateMock).not.toHaveBeenCalled();
  });

  test('wraps snapshot_filesystem capture failures as provider errors', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_filesystem',
    } satisfies ModalSandboxClientOptions);
    sandboxSnapshotFilesystemMock.mockRejectedValueOnce(
      new Error('capture failed'),
    );

    await expect(session.persistWorkspace()).rejects.toMatchObject({
      details: {
        provider: 'modal',
        operation: 'capture snapshot_filesystem',
        sandboxId: 'sbx_test',
        cause: 'capture failed',
      },
    });
  });

  test('terminates replacement sandboxes that resolve after restore timeouts', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_filesystem',
      snapshotFilesystemRestoreTimeoutMs: 1,
    } satisfies ModalSandboxClientOptions);
    const snapshotBytes = await session.persistWorkspace();
    const lateTerminateMock = vi.fn().mockResolvedValue(undefined);
    const lateSandbox = {
      sandboxId: 'sbx_late_restore',
      exec: sandboxExecMock,
      terminate: lateTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    const pendingRestore = deferred<typeof lateSandbox>();
    sandboxesCreateMock.mockReturnValueOnce(pendingRestore.promise);

    await expect(session.hydrateWorkspace(snapshotBytes)).rejects.toThrow(
      'Modal snapshot_filesystem restore timed out.',
    );

    pendingRestore.resolve(lateSandbox);
    await vi.waitFor(() => {
      expect(lateTerminateMock).toHaveBeenCalledOnce();
    });
    expect(session.state.sandboxId).toBe('sbx_test');
    expect(sandboxTerminateMock).not.toHaveBeenCalled();
  });

  test('applies snapshot_filesystem restore timeout to image lookup', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_filesystem',
      snapshotFilesystemRestoreTimeoutMs: 1,
    } satisfies ModalSandboxClientOptions);
    const snapshotBytes = await session.persistWorkspace();
    const pendingImage = deferred<unknown>();
    sandboxesCreateMock.mockClear();
    imagesFromIdMock.mockReturnValueOnce(pendingImage.promise);

    await expect(session.hydrateWorkspace(snapshotBytes)).rejects.toThrow(
      'Modal snapshot_filesystem restore timed out.',
    );

    expect(sandboxesCreateMock).not.toHaveBeenCalled();
  });

  test('surfaces snapshot_filesystem restore failures when previous sandbox termination fails', async () => {
    const previousTerminateMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('previous terminate failed'))
      .mockResolvedValue(undefined);
    const replacementTerminateMock = vi.fn().mockResolvedValue(undefined);
    const previousSandbox = {
      sandboxId: 'sbx_previous',
      exec: sandboxExecMock,
      terminate: previousTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    const replacementSandbox = {
      ...previousSandbox,
      sandboxId: 'sbx_replacement',
      terminate: replacementTerminateMock,
    };
    sandboxesCreateMock
      .mockResolvedValueOnce(previousSandbox)
      .mockResolvedValueOnce(replacementSandbox);

    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_filesystem',
    } satisfies ModalSandboxClientOptions);

    const snapshotBytes = await session.persistWorkspace();
    let restoreError: unknown;
    try {
      await session.hydrateWorkspace(snapshotBytes);
    } catch (error) {
      restoreError = error;
    }

    expect(restoreError).toBeInstanceOf(SandboxProviderError);
    expect(restoreError).toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'modal',
        sandboxId: 'sbx_previous',
        replacementSandboxId: 'sbx_replacement',
        cause: 'previous terminate failed',
      },
    });
    expect(session.state.sandboxId).toBe('sbx_previous');
    expect(previousTerminateMock).toHaveBeenCalledOnce();
    expect(replacementTerminateMock).toHaveBeenCalledOnce();

    await session.close();
    expect(previousTerminateMock).toHaveBeenCalledTimes(2);
  });

  test.each(['0.7.6', '0.11.2'])(
    'persists and hydrates snapshot_directory references with Modal %s',
    async (version) => {
      modalVersionMock.mockReturnValue(version);
      const client = new ModalSandboxClient();
      const session = await client.create(new Manifest(), {
        appName: 'sandbox-tests',
        workspacePersistence: 'snapshot_directory',
        snapshotFilesystemTimeoutMs: 100_000,
      } satisfies ModalSandboxClientOptions);

      const snapshotBytes = await session.persistWorkspace();
      const ref = decodeNativeSnapshotRef(snapshotBytes);

      if (version === '0.11.2') {
        expect(sandboxSnapshotDirectoryMock).toHaveBeenCalledWith(
          '/workspace',
          { timeoutMs: 100_000 },
        );
      } else {
        expect(sandboxSnapshotDirectoryMock).toHaveBeenCalledWith('/workspace');
      }
      expect(ref).toEqual({
        provider: 'modal_snapshot_directory',
        snapshotId: 'im_snapshot_dir',
        workspacePersistence: 'snapshot_directory',
      });

      await session.hydrateWorkspace(snapshotBytes);

      expect(imagesFromIdMock).toHaveBeenCalledWith('im_snapshot_dir');
      expect(sandboxMountImageMock).toHaveBeenCalledWith('/workspace', {
        imageId: 'im_snapshot_dir',
      });
    },
  );

  test('deletes snapshot_directory images that resolve after persistence timeouts', async () => {
    const pendingSnapshot = deferred<{ objectId: string }>();
    sandboxSnapshotDirectoryMock.mockReturnValueOnce(pendingSnapshot.promise);
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_directory',
      snapshotFilesystemTimeoutMs: 1,
    } satisfies ModalSandboxClientOptions);

    await expect(session.persistWorkspace()).rejects.toThrow(
      'Modal snapshot_directory persistence timed out.',
    );

    pendingSnapshot.resolve({ objectId: 'im_late_snapshot_dir' });
    await vi.waitFor(() => {
      expect(imagesDeleteMock).toHaveBeenCalledWith('im_late_snapshot_dir');
    });
  });

  test('terminates sandboxes when snapshot_directory restores resolve after timeout', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_directory',
      snapshotFilesystemRestoreTimeoutMs: 1,
    } satisfies ModalSandboxClientOptions);
    const snapshotBytes = encodeNativeSnapshotRef({
      provider: 'modal_snapshot_directory',
      snapshotId: 'im_snapshot_dir',
      workspacePersistence: 'snapshot_directory',
    });
    const pendingMount = deferred<void>();
    sandboxMountImageMock.mockReturnValueOnce(pendingMount.promise);

    await expect(session.hydrateWorkspace(snapshotBytes)).rejects.toThrow(
      'Modal snapshot_directory restore timed out.',
    );

    pendingMount.resolve();
    await vi.waitFor(() => {
      expect(sandboxTerminateMock).toHaveBeenCalledOnce();
    });
  });

  test('applies snapshot_directory restore timeout to image lookup', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_directory',
      snapshotFilesystemRestoreTimeoutMs: 1,
    } satisfies ModalSandboxClientOptions);
    const snapshotBytes = encodeNativeSnapshotRef({
      provider: 'modal_snapshot_directory',
      snapshotId: 'im_snapshot_dir',
      workspacePersistence: 'snapshot_directory',
    });
    const pendingImage = deferred<unknown>();
    imagesFromIdMock.mockReturnValueOnce(pendingImage.promise);

    await expect(session.hydrateWorkspace(snapshotBytes)).rejects.toThrow(
      'Modal snapshot_directory restore timed out.',
    );

    expect(sandboxMountImageMock).not.toHaveBeenCalled();
  });

  test('waits for reused sandbox snapshot_directory mounts instead of timing out late mutations', async () => {
    const previousTerminateMock = vi.fn().mockResolvedValue(undefined);
    const previousSandbox = {
      sandboxId: 'sbx_existing',
      exec: sandboxExecMock,
      terminate: previousTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    sandboxesFromIdMock.mockResolvedValueOnce(previousSandbox);
    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
    });
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_directory',
      snapshotFilesystemRestoreTimeoutMs: 1,
    } satisfies ModalSandboxClientOptions);
    const snapshotBytes = encodeNativeSnapshotRef({
      provider: 'modal_snapshot_directory',
      snapshotId: 'im_snapshot_dir',
      workspacePersistence: 'snapshot_directory',
    });
    sandboxesFromIdMock.mockResolvedValueOnce(previousSandbox);
    const peer = await client.resume(session.state);
    const pendingMount = deferred<void>();
    const started = deferred<void>();
    sandboxMountImageMock.mockImplementationOnce(() => {
      started.resolve();
      return pendingMount.promise;
    });

    let restoreCompleted = false;
    const restorePromise = session.hydrateWorkspace(snapshotBytes).then(() => {
      restoreCompleted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    await started.promise;
    expect(restoreCompleted).toBe(false);
    await expect(peer.persistWorkspace()).rejects.toThrow(/in progress/);
    expect(sandboxMountImageMock).toHaveBeenCalledOnce();
    pendingMount.resolve();
    await restorePromise;

    expect(previousTerminateMock).not.toHaveBeenCalled();
  });

  test('wraps snapshot_directory restore failures as provider errors', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      workspacePersistence: 'snapshot_directory',
    } satisfies ModalSandboxClientOptions);
    const snapshotBytes = await session.persistWorkspace();
    sandboxMountImageMock.mockRejectedValueOnce(new Error('mount failed'));

    await expect(session.hydrateWorkspace(snapshotBytes)).rejects.toMatchObject(
      {
        details: {
          provider: 'modal',
          operation: 'restore snapshot_directory',
          sandboxId: 'sbx_test',
          snapshotId: 'im_snapshot_dir',
          cause: 'mount failed',
        },
      },
    );
  });

  test('rejects invalid persistence modes clearly', async () => {
    const client = new ModalSandboxClient();

    await expect(
      client.create(new Manifest(), {
        appName: 'sandbox-tests',
        workspacePersistence: 'native',
      } as unknown as ModalSandboxClientOptions),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
  });

  test('wraps Modal sandbox create SDK failures as provider errors', async () => {
    const client = new ModalSandboxClient();
    sandboxesCreateMock.mockRejectedValueOnce(new Error('modal unavailable'));

    await expect(
      client.create(new Manifest(), {
        appName: 'sandbox-tests',
      }),
    ).rejects.toBeInstanceOf(SandboxProviderError);
  });

  test('terminates sandboxes that resolve after create timeouts', async () => {
    const lateTerminateMock = vi.fn().mockResolvedValue(undefined);
    const lateSandbox = {
      sandboxId: 'sbx_late',
      exec: sandboxExecMock,
      terminate: lateTerminateMock,
      poll: sandboxPollMock,
      tunnels: sandboxTunnelsMock,
      snapshotFilesystem: sandboxSnapshotFilesystemMock,
      snapshotDirectory: sandboxSnapshotDirectoryMock,
      mountImage: sandboxMountImageMock,
    };
    const pendingCreate = deferred<typeof lateSandbox>();
    sandboxesCreateMock.mockReturnValueOnce(pendingCreate.promise);

    const client = new ModalSandboxClient();
    await expect(
      client.create(new Manifest(), {
        appName: 'sandbox-tests',
        sandboxCreateTimeoutS: 0.001,
      }),
    ).rejects.toThrow('Modal sandbox creation timed out.');

    pendingCreate.resolve(lateSandbox);
    await vi.waitFor(() => {
      expect(lateTerminateMock).toHaveBeenCalledOnce();
    });
  });

  test('resolves configured exposed ports through Modal tunnels', async () => {
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
      exposedPorts: [3000],
    } satisfies ModalSandboxClientOptions);

    const endpoint = await session.resolveExposedPort(3000);
    const cachedEndpoint = await session.resolveExposedPort(3000);

    expect(sandboxesCreateMock).toHaveBeenCalledWith(
      { appId: 'ap_test' },
      { imageId: 'im_test' },
      expect.objectContaining({
        command: ['sleep', 'infinity'],
        encryptedPorts: [3000],
      }),
    );
    expect(sandboxTunnelsMock).toHaveBeenCalledWith(10_000);
    expect(sandboxTunnelsMock).toHaveBeenCalledOnce();
    expect(endpoint).toMatchObject({
      host: '3000-modal.example.test',
      port: 443,
      tls: true,
    });
    expect(cachedEndpoint).toBe(endpoint);
    expect(session.state.exposedPorts?.['3000']).toBe(endpoint);
  });

  test('terminates active commands before waiting during close', async () => {
    let releaseWait!: () => void;
    sandboxExecMock.mockResolvedValueOnce({
      stdin: {
        writeText: async (_text: string) => {},
        close: async () => {},
      },
      stdout: textStream(''),
      stderr: textStream(''),
      wait: async () =>
        await new Promise<number>((resolve) => {
          releaseWait = () => resolve(137);
        }),
    });
    sandboxTerminateMock.mockImplementation(async () => {
      releaseWait();
    });

    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    const started = await session.execCommand({
      cmd: 'sleep 3600',
      yieldTimeMs: 0,
    });

    await expect(session.close()).resolves.toBeUndefined();

    expect(started).toContain('Process running with session ID');
    expect(sandboxTerminateMock).toHaveBeenCalledOnce();
  });

  test('detaches from active commands without waiting for reused sandboxes', async () => {
    const stdinCloseMock = vi.fn(async () => {});
    sandboxExecMock.mockResolvedValueOnce({
      stdin: {
        writeText: async (_text: string) => {},
        close: stdinCloseMock,
      },
      stdout: textStream(''),
      stderr: textStream(''),
      wait: async () => await new Promise<number>(() => {}),
    });

    const client = new ModalSandboxClient({
      sandbox: ModalSandboxSelector.fromId('sbx_existing'),
    });
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    const started = await session.execCommand({
      cmd: 'sleep 3600',
      yieldTimeMs: 0,
    });

    const closeResult = await Promise.race([
      session.close().then(() => 'closed'),
      new Promise<string>((resolve) => {
        setTimeout(() => resolve('timeout'), 50);
      }),
    ]);

    expect(started).toContain('Process running with session ID');
    expect(closeResult).toBe('closed');
    expect(stdinCloseMock).toHaveBeenCalledOnce();
    expect(sandboxTerminateMock).not.toHaveBeenCalled();
  });

  test('does not terminate twice when shutdown and delete both close', async () => {
    sandboxTerminateMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('second terminate'));
    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });

    await expect(session.shutdown()).resolves.toBeUndefined();
    await expect(session.delete()).resolves.toBeUndefined();

    expect(sandboxTerminateMock).toHaveBeenCalledOnce();
  });

  test('returns only unread output from active process polls', async () => {
    let stdoutController!: ReadableStreamDefaultController<string>;
    let resolveWait!: (code: number) => void;
    sandboxExecMock.mockResolvedValueOnce({
      stdin: {
        writeText: async (text: string) => {
          stdoutController.enqueue(`input:${text}`);
        },
        close: async () => {},
      },
      stdout: new ReadableStream<string>({
        start(controller) {
          stdoutController = controller;
          controller.enqueue('ready\n');
        },
      }),
      stderr: textStream(''),
      wait: async () =>
        await new Promise<number>((resolve) => {
          resolveWait = resolve;
        }),
    });

    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    const started = await session.execCommand({
      cmd: 'long-running',
      yieldTimeMs: 50,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const firstPoll = await session.writeStdin({
      sessionId,
      yieldTimeMs: 0,
    });
    const secondPoll = await session.writeStdin({
      sessionId,
      chars: 'hello\n',
      yieldTimeMs: 50,
    });

    stdoutController.close();
    resolveWait(0);
    await session.writeStdin({
      sessionId,
      yieldTimeMs: 50,
    });

    expect(started).toContain('ready');
    expect(firstPoll).not.toContain('ready');
    expect(secondPoll).toContain('input:hello');
    expect(secondPoll).not.toContain('ready');
  });

  test('prunes completed active processes when clients stop polling', async () => {
    let stdoutController!: ReadableStreamDefaultController<string>;
    let resolveWait!: (code: number) => void;
    sandboxExecMock.mockResolvedValueOnce({
      stdin: {
        writeText: async (_text: string) => {},
        close: async () => {},
      },
      stdout: new ReadableStream<string>({
        start(controller) {
          stdoutController = controller;
        },
      }),
      stderr: textStream(''),
      wait: async () =>
        await new Promise<number>((resolve) => {
          resolveWait = resolve;
        }),
    });

    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    const started = await session.execCommand({
      cmd: 'long-running',
      yieldTimeMs: 0,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const activeProcesses = (
      session as unknown as {
        activeProcesses: Map<number, unknown>;
      }
    ).activeProcesses;

    expect(activeProcesses.has(sessionId)).toBe(true);

    vi.useFakeTimers();
    try {
      stdoutController.close();
      resolveWait(0);
      await vi.runAllTimersAsync();

      expect(activeProcesses.has(sessionId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps surrogate pairs intact when capping unread process output', async () => {
    sandboxExecMock.mockResolvedValueOnce({
      stdout: textStream('😀🙂' + 'a'.repeat(1024 * 1024 - 3)),
      stderr: textStream(''),
      wait: async () => 0,
    });
    const session = await new ModalSandboxClient().create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    const output = await session.execCommand({ cmd: 'noisy' });

    expect(output.slice(0, 256)).toContain(
      '[...2 characters truncated from process output...]\n🙂',
    );
  });

  test('bounds unread active process output', async () => {
    let stdoutController!: ReadableStreamDefaultController<string>;
    let resolveWait!: (code: number) => void;
    sandboxExecMock.mockResolvedValueOnce({
      stdin: {
        writeText: async (_text: string) => {},
        close: async () => {},
      },
      stdout: new ReadableStream<string>({
        start(controller) {
          stdoutController = controller;
          controller.enqueue('a'.repeat(1024 * 1024 + 10));
        },
      }),
      stderr: textStream(''),
      wait: async () =>
        await new Promise<number>((resolve) => {
          resolveWait = resolve;
        }),
    });

    const client = new ModalSandboxClient();
    const session = await client.create(new Manifest(), {
      appName: 'sandbox-tests',
    });
    const started = await session.execCommand({
      cmd: 'noisy',
      yieldTimeMs: 50,
      maxOutputTokens: 20,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );

    stdoutController.close();
    resolveWait(0);
    await session.writeStdin({
      sessionId,
      yieldTimeMs: 50,
    });

    expect(started).toContain('characters truncated from process output');
    expect(started).toContain('Process running with session ID');
    expect(started.length).toBeLessThan(5_000);
  });
});
