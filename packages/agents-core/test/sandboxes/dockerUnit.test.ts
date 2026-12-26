import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxProcessResult } from '../../src/sandbox/sandboxes/shared/runProcess';
import { rebindPersistedPathGrants } from '../../src/sandbox/sandboxes/shared/manifestPersistence';
import {
  deserializeSandboxSessionStateEntry,
  toSessionStateEnvelope,
} from '../../src/sandbox/runtime/sessionState';
import { rebindPersistedMountCredentials } from '../../src/sandbox/internal';

const dockerMountAuthorityFingerprintLabel =
  'openai-agents-sandbox.mount-authority-fingerprint';
const dockerSessionIdentityLabel = 'openai-agents-sandbox.session-identity';
const processMocks = vi.hoisted(() => ({
  runSandboxProcess: vi.fn(),
}));
const childProcessMocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock('../../src/sandbox/sandboxes/shared/runProcess', () => ({
  runSandboxProcess: processMocks.runSandboxProcess,
  formatSandboxProcessError: (result: SandboxProcessResult) =>
    result.stderr || result.stdout || result.error?.message || 'process failed',
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    // Container commands use the double; inherited host file workers use real pipes.
    spawn: ((command, args, options) =>
      args?.includes('-I') && args?.includes('-S')
        ? actual.spawn(command, args, options ?? {})
        : childProcessMocks.spawn(
            command,
            args,
            options,
          )) as typeof actual.spawn,
  };
});

import {
  dockerVolumeMountStrategy,
  DockerSandboxClient,
  DockerSandboxSession,
  type DockerSandboxSessionState,
  EnvValueReference,
  inContainerMountStrategy,
  Manifest,
  NoopSnapshotSpec,
  registerEnvValueReference,
  s3Mount,
  skills,
} from '../../src/sandbox/local';

const success = (stdout = ''): SandboxProcessResult => ({
  status: 0,
  signal: null,
  stdout,
  stderr: '',
  timedOut: false,
});

const runningContainer = () => success('true\nfalse\nfalse\nnull\n');

const failure = (stderr: string): SandboxProcessResult => ({
  status: 1,
  signal: null,
  stdout: '',
  stderr,
  timedOut: false,
});

function dockerRunLabels(args: string[]): Record<string, string> {
  return Object.fromEntries(
    args.flatMap((arg, index) => {
      if (arg !== '--label') {
        return [];
      }
      const value = args[index + 1];
      const separatorIndex = value?.indexOf('=') ?? -1;
      return separatorIndex > 0
        ? [[value!.slice(0, separatorIndex), value!.slice(separatorIndex + 1)]]
        : [];
    }),
  );
}

function dockerWorkspaceMount(source: string, target = '/workspace') {
  return [
    {
      Type: 'bind',
      Source: source,
      Destination: target,
      RW: true,
    },
  ];
}

type DockerContainerInspection = {
  labels: Record<string, string>;
  mounts: ReturnType<typeof dockerWorkspaceMount>;
  networkMode: string;
  networks: unknown;
};

function dockerRunInspection(args: string[]): DockerContainerInspection {
  const workspaceMountIndex = args.indexOf('-v');
  const workspaceMount = args[workspaceMountIndex + 1] ?? '';
  const separatorIndex = workspaceMount.indexOf(':');
  const mounts = dockerWorkspaceMount(
    workspaceMount.slice(0, separatorIndex),
    workspaceMount.slice(separatorIndex + 1),
  );
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] !== '--mount') {
      continue;
    }
    const options = Object.fromEntries(
      (args[index + 1] ?? '').split(',').map((option) => {
        const optionSeparatorIndex = option.indexOf('=');
        return optionSeparatorIndex === -1
          ? [option, true]
          : [
              option.slice(0, optionSeparatorIndex),
              option.slice(optionSeparatorIndex + 1),
            ];
      }),
    );
    if (options.type !== 'bind') {
      continue;
    }
    mounts.push({
      Type: 'bind',
      Source: String(options.source),
      Destination: String(options.target),
      RW: options.readonly !== true,
    });
  }
  const networkArgIndex = args.indexOf('--network');
  const networkMode =
    networkArgIndex === -1 ? 'bridge' : (args[networkArgIndex + 1] ?? '');
  return {
    labels: dockerRunLabels(args),
    mounts,
    networkMode,
    networks: networkMode === 'none' ? {} : { [networkMode]: {} },
  };
}

function dockerInspectionResult(
  inspections: Map<string, DockerContainerInspection>,
  args: string[],
): SandboxProcessResult | undefined {
  const inspection = inspections.get(args[5]!);
  if (args[4] === '{{json .Config.Labels}}') {
    return success(JSON.stringify(inspection?.labels ?? {}));
  }
  if (args[4] === '{{json .Mounts}}') {
    return success(JSON.stringify(inspection?.mounts ?? []));
  }
  if (
    args[4] ===
    '{{json .HostConfig.NetworkMode}}\n{{json .NetworkSettings.Networks}}'
  ) {
    return success(
      `${JSON.stringify(inspection?.networkMode ?? '')}\n${JSON.stringify(inspection?.networks ?? null)}\n`,
    );
  }
  return undefined;
}

function dockerSpawnResult(args: {
  stdout?: string;
  stderr?: string;
  status?: number;
  remainActive?: boolean;
}) {
  const child = new EventEmitter() as EventEmitter & {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: EventEmitter & {
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    kill: ReturnType<typeof vi.fn>;
  };
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = Object.assign(new EventEmitter(), {
    write: vi.fn(),
    end: vi.fn(),
  });
  const close = (status: number | null, signal: NodeJS.Signals | null) => {
    child.exitCode = status;
    child.signalCode = signal;
    child.stdout.end();
    child.stderr.end();
    child.emit('close', status, signal);
  };
  child.kill = vi.fn(() => {
    queueMicrotask(() => {
      close(null, 'SIGTERM');
    });
    return true;
  });
  if (!args.remainActive) {
    queueMicrotask(() => {
      if (args.stdout) {
        child.stdout.write(args.stdout);
      }
      if (args.stderr) {
        child.stderr.write(args.stderr);
      }
      close(args.status ?? 0, null);
    });
  }
  return child;
}

describe('DockerSandboxClient unit behavior', () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'agents-core-docker-unit-test-'));
    processMocks.runSandboxProcess.mockReset();
    childProcessMocks.spawn.mockReset();
    // These tests isolate Docker command routing. The dedicated container file-I/O
    // suite exercises real symlink resolution and filesystem effects separately.
    vi.spyOn(
      DockerSandboxSession.prototype,
      'validateContainerFilesystemPath',
    ).mockImplementation(async function (
      this: DockerSandboxSession,
      path,
      options,
    ) {
      return this.resolveContainerFilesystemPath(path, options);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('uses container file I/O without discovering host Python', async () => {
    vi.stubEnv('OPENAI_AGENTS_PYTHON', '/missing-host-python');
    try {
      childProcessMocks.spawn.mockImplementation(() =>
        dockerSpawnResult({
          stdout: Buffer.from('container').toString('base64'),
        }),
      );
      const session = new DockerSandboxSession({
        state: {
          workspaceRootPath: rootDir,
          workspaceRootOwned: false,
          manifest: new Manifest(),
          environment: {},
          containerId: 'container',
          image: 'test:image',
          defaultUser: '1000:1000',
        },
      });
      expect(session.fileIOBackend).toBe('docker');
      expect(
        Buffer.from(await session.readFile({ path: 'note.txt' })).toString(),
      ).toBe('container');
      expect(childProcessMocks.spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining(['-u', '1000:1000', 'container']),
        expect.any(Object),
      );
      expect(await readdir(rootDir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects repository options before Docker update effects', async () => {
    const manifest = new Manifest();
    const session = new DockerSandboxSession({
      state: {
        manifest,
        workspaceRootPath: rootDir,
        workspaceRootOwned: false,
        environment: {},
        containerId: 'existing-container',
        image: 'test:image',
      },
    });
    const update = new Manifest({
      entries: { app: { type: 'git_repo', repo: 'owner/repo' } },
    });
    update.entries.app.repo = '--upload-pack=unused #://';
    await expect(session.applyManifest(update)).rejects.toThrow(
      'git_repo repository URL must not start with "-".',
    );
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
    expect(session.state.manifest).toBe(manifest);
    expect(await readdir(rootDir)).toEqual([]);
  });

  it('rejects replacing active mounts before Docker or filesystem effects', async () => {
    const manifest = new Manifest({
      entries: {
        remote: {
          type: 's3_mount',
          bucket: 'private',
          mountStrategy: dockerVolumeMountStrategy({ driver: 'rclone' }),
        },
      },
    });
    const session = new DockerSandboxSession({
      state: {
        manifest,
        workspaceRootPath: rootDir,
        workspaceRootOwned: false,
        environment: {},
        containerId: 'container-existing-mount',
        image: 'test:image',
      },
    });

    await expect(
      session.materializeEntry({ path: 'remote', entry: { type: 'dir' } }),
    ).rejects.toThrow(/cannot be removed or replaced.*remote/u);
    await expect(
      session.applyManifest(
        new Manifest({ entries: { remote: { type: 'dir' } } }),
      ),
    ).rejects.toThrow(/cannot be removed or replaced.*remote/u);

    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    expect(session.state.manifest.entries.remote?.type).toBe('s3_mount');
    await expect(stat(join(rootDir, 'remote'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('creates container state from materialized manifest data', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        if (args[0] === 'port') {
          return success('127.0.0.1:49153\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      image: 'custom:image',
      exposedPorts: [3000],
    });
    const expectedDefaultUser =
      typeof process.getuid === 'function' &&
      typeof process.getgid === 'function'
        ? `${process.getuid()}:${process.getgid()}`
        : undefined;

    const session = await client.create(
      new Manifest({
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'hello docker\n',
          },
        },
        environment: {
          TOKEN: 'value',
        },
      }),
    );

    const runCall = processMocks.runSandboxProcess.mock.calls.find(
      ([, args]) => args[0] === 'run',
    );
    expect(session.state).toMatchObject({
      containerId: 'container-123',
      image: 'custom:image',
      workspaceRootOwned: true,
      environment: {
        TOKEN: 'value',
      },
    });
    if (expectedDefaultUser) {
      expect(session.state.defaultUser).toBe(expectedDefaultUser);
    }
    expect(runCall?.[1]).toEqual(
      expect.arrayContaining([
        'run',
        '-d',
        '-e',
        'TOKEN=value',
        '-p',
        '127.0.0.1::3000',
        'custom:image',
      ]),
    );
    expect(runCall?.[1]).not.toContain('--network');
    expect(Object.keys(dockerRunLabels(runCall?.[1] ?? []))).toHaveLength(3);
    const imageArgIndex = runCall?.[1].indexOf('custom:image') ?? -1;
    expect(runCall?.[1].slice(imageArgIndex + 1, imageArgIndex + 3)).toEqual([
      '/bin/sh',
      '-c',
    ]);
    expect(runCall?.[1]).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          `${session.state.workspaceRootPath}:/workspace`,
        ),
      ]),
    );
    if (expectedDefaultUser) {
      expect(runCall?.[1]).toEqual(
        expect.arrayContaining(['--user', expectedDefaultUser]),
      );
    }
    await expect(
      stat(join(session.state.workspaceRootPath, 'notes.txt')),
    ).resolves.toBeTruthy();
    await expect(session.resolveExposedPort(3000)).resolves.toMatchObject({
      host: '127.0.0.1',
      port: 49153,
      tls: false,
    });
    await expect(session.resolveExposedPort(3001)).rejects.toThrow(
      /was not configured to expose port 3001/,
    );

    await session.close();

    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      ['rm', '-f', 'container-123'],
      { timeoutMs: 30_000 },
    );
    await expect(stat(session.state.workspaceRootPath)).rejects.toThrow();
  });

  it('applies, copies, overrides, and serializes user-defined labels', async () => {
    let runCount = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          return success(`container-labels-${runCount}\n`);
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const constructorLabels = { team: 'platform', tier: 'default' };
    const perRunLabels = { workload: 'eval', tier: 'override' };
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      labels: constructorLabels,
      snapshot: new NoopSnapshotSpec(),
    });
    constructorLabels.team = 'mutated';

    const constructorSession = await client.create(new Manifest());
    const session = await client.create(new Manifest(), {
      labels: perRunLabels,
    });
    perRunLabels.workload = 'mutated';

    const runCalls = processMocks.runSandboxProcess.mock.calls.filter(
      ([, args]) => args[0] === 'run',
    );
    expect(dockerRunLabels(runCalls[0]?.[1] ?? [])).toMatchObject({
      team: 'platform',
      tier: 'default',
      'openai-agents-sandbox': 'true',
      [dockerSessionIdentityLabel]: constructorSession.state.sessionIdentity,
    });
    const runArgs = runCalls[1]?.[1];
    expect(dockerRunLabels(runArgs ?? [])).toMatchObject({
      workload: 'eval',
      tier: 'override',
      'openai-agents-sandbox': 'true',
      [dockerSessionIdentityLabel]: session.state.sessionIdentity,
    });
    expect(dockerRunLabels(runArgs ?? [])).not.toHaveProperty('team');
    expect(session.state.labels).toEqual({
      workload: 'eval',
      tier: 'override',
    });
    expect(session.state.labels).not.toBe(perRunLabels);

    const serialized = await client.serializeSessionState(session.state);
    expect(serialized.labels).toEqual({
      workload: 'eval',
      tier: 'override',
    });
    expect(serialized.labels).not.toBe(session.state.labels);
    const deserialized = await client.deserializeSessionState(serialized);
    expect(deserialized.labels).toEqual({
      workload: 'eval',
      tier: 'override',
    });
    expect(deserialized.labels).not.toBe(serialized.labels);

    const legacy = { ...serialized };
    delete legacy.labels;
    await expect(client.deserializeSessionState(legacy)).resolves.toMatchObject(
      { labels: {} },
    );

    await constructorSession.close();
    await session.close();
  });

  it.each([
    'openai-agents-sandbox',
    dockerSessionIdentityLabel,
    dockerMountAuthorityFingerprintLabel,
  ])('rejects reserved label %s before side effects', async (label) => {
    expect(
      () =>
        new DockerSandboxClient({
          workspaceBaseDir: rootDir,
          labels: { [label]: 'caller-value' },
        }),
    ).toThrow(`cannot override reserved SDK label "${label}"`);

    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    await expect(readdir(rootDir)).resolves.toEqual([]);
  });

  it('rejects non-string per-run labels before Docker or filesystem effects', async () => {
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });

    await expect(
      client.create(new Manifest(), {
        labels: { invalid: 42 } as never,
      }),
    ).rejects.toThrow('per-run labels must be a record of string values');

    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    await expect(readdir(rootDir)).resolves.toEqual([]);
  });

  it.each(['bridge', 'host', null, 42])(
    'rejects unsupported network mode %j before Docker or filesystem effects',
    async (networkMode) => {
      const client = new DockerSandboxClient({
        workspaceBaseDir: rootDir,
        networkMode: networkMode as never,
      });

      await expect(client.create(new Manifest())).rejects.toThrow(
        'networkMode must be "none"',
      );

      expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
      await expect(readdir(rootDir)).resolves.toEqual([]);
    },
  );

  it('rejects exposed ports with network isolation before Docker or filesystem effects', async () => {
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      networkMode: 'none',
      exposedPorts: [3000],
    });

    await expect(client.create(new Manifest())).rejects.toThrow(
      'exposedPorts cannot be used when networkMode is "none"',
    );

    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    await expect(readdir(rootDir)).resolves.toEqual([]);
  });

  it('creates and persists a network-isolated container', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-isolated\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      networkMode: 'none',
      snapshot: new NoopSnapshotSpec(),
    });

    const session = await client.create(new Manifest(), {
      networkMode: undefined,
    });
    const runArgs = processMocks.runSandboxProcess.mock.calls.find(
      ([, args]) => args[0] === 'run',
    )?.[1];

    expect(session.state.networkMode).toBe('none');
    expect(runArgs).toEqual(expect.arrayContaining(['--network', 'none']));
    expect(runArgs?.indexOf('--network')).toBe(
      (runArgs?.indexOf('none') ?? 0) - 1,
    );
    expect(runArgs).not.toContain('-p');

    const serialized = await client.serializeSessionState(session.state);
    expect(serialized.networkMode).toBe('none');
    await expect(
      client.deserializeSessionState(serialized),
    ).resolves.toMatchObject({ networkMode: 'none' });

    const legacy = { ...serialized };
    delete legacy.networkMode;
    await expect(client.deserializeSessionState(legacy)).resolves.toMatchObject(
      { networkMode: undefined },
    );

    const providerCallCount = processMocks.runSandboxProcess.mock.calls.length;
    await expect(
      client.deserializeSessionState({
        ...serialized,
        networkMode: 'bridge',
      }),
    ).rejects.toThrow('networkMode must be "none"');
    await expect(
      client.deserializeSessionState({
        ...serialized,
        configuredExposedPorts: [3000],
      }),
    ).rejects.toThrow('exposedPorts cannot be used when networkMode is "none"');
    expect(processMocks.runSandboxProcess).toHaveBeenCalledTimes(
      providerCallCount,
    );

    await session.close();
  });

  it('passes bind and Docker volume mounts to container creation', async () => {
    const hostDataDir = await mkdtemp(join(rootDir, 'host-data-'));
    const gcsCredentials =
      '{"client_email":"svc@example.com","private_key":"line=one,two"}';
    const boxConfigCredentials =
      '{"boxAppSettings":{"clientID":"id,with,comma","clientSecret":"secret=value"}}';
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        if (args[0] === 'volume') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation(() =>
      dockerSpawnResult({ status: 0 }),
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    const session = await client.create(
      new Manifest({
        entries: {
          host: {
            type: 'mount',
            source: hostDataDir,
            mountPath: 'mounted/host',
            mountStrategy: { type: 'local_bind' },
          },
          logs: {
            type: 's3_mount',
            bucket: 'agent-logs',
            prefix: 'runs',
            region: 'us-east-1',
            mountPath: '/mnt/logs',
            mountStrategy: dockerVolumeMountStrategy({
              driver: 'rclone',
              driverOptions: {
                poll_interval: '0',
              },
            }),
          },
          r2logs: {
            type: 'r2_mount',
            bucket: 'r2-logs',
            prefix: '/2026/04/',
            accountId: 'account-id',
            mountStrategy: dockerVolumeMountStrategy({
              driver: 'rclone',
            }),
          },
          boxdocs: {
            type: 'box_mount',
            path: '/Shared/Docs',
            boxSubType: 'enterprise',
            rootFolderId: 'root-id',
            accessToken: 'box-access-token',
            token: 'box-token',
            configCredentials: boxConfigCredentials,
            mountPath: '/mnt/box',
            mountStrategy: dockerVolumeMountStrategy({
              driver: 'rclone',
              driverOptions: {
                vfs_cache_mode: 'writes',
              },
            }),
          },
          gcsdocs: {
            type: 'gcs_mount',
            bucket: 'gcs-logs',
            serviceAccountCredentials: gcsCredentials,
            mountPath: '/mnt/gcs',
            mountStrategy: dockerVolumeMountStrategy({
              driver: 'rclone',
            }),
          },
        },
      }),
    );

    await expect(session.directoryExists('r2logs')).resolves.toBe(true);
    expect(childProcessMocks.spawn).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining([
        'exec',
        '-i',
        '-w',
        '/',
        'container-123',
        '/bin/sh',
        '-c',
        "test -d '/workspace/r2logs' && test -x '/workspace/r2logs'",
      ]),
      expect.any(Object),
    );
    await expect(session.pathExists('r2logs/app.log')).resolves.toBe(true);
    await expect(
      session.readFile({ path: 'r2logs/app.log' }),
    ).resolves.toBeInstanceOf(Uint8Array);
    await expect(
      session.createEditor().createFile({
        type: 'create_file',
        path: 'r2logs/app.log',
        diff: '+hidden\n',
      }),
    ).rejects.toThrow(/read-only mount/);

    await session.close();

    const runCall = processMocks.runSandboxProcess.mock.calls.find(
      ([, args]) => args[0] === 'run',
    );
    const runArgs: string[] = runCall?.[1] ?? [];
    const resolvedHostDataDir = await realpath(hostDataDir);
    expect(runArgs).toEqual(
      expect.arrayContaining([
        '--mount',
        `type=bind,source=${resolvedHostDataDir},target=/workspace/mounted/host,readonly`,
      ]),
    );
    expect(
      runArgs.some(
        (arg) =>
          typeof arg === 'string' &&
          arg.includes('type=volume') &&
          arg.includes('target=/mnt/logs') &&
          arg.includes('volume-driver=rclone') &&
          arg.includes('volume-opt=type=s3') &&
          arg.includes('volume-opt=path=agent-logs/runs') &&
          arg.includes('volume-opt=s3-region=us-east-1') &&
          arg.includes('volume-opt=poll_interval=0') &&
          arg.includes('readonly'),
      ),
    ).toBe(true);
    expect(
      runArgs.some(
        (arg) =>
          typeof arg === 'string' &&
          arg.includes('type=volume') &&
          arg.includes('target=/workspace/r2logs') &&
          arg.includes('volume-driver=rclone') &&
          arg.includes('volume-opt=type=s3') &&
          arg.includes('volume-opt=path=r2-logs/2026/04') &&
          arg.includes('volume-opt=s3-provider=Cloudflare') &&
          arg.includes(
            'volume-opt=s3-endpoint=https://account-id.r2.cloudflarestorage.com',
          ) &&
          arg.includes('readonly'),
      ),
    ).toBe(true);
    expect(
      runArgs.some(
        (arg) =>
          typeof arg === 'string' &&
          arg.includes('type=volume') &&
          arg.includes('target=/mnt/box') &&
          arg.includes('volume-driver=rclone') &&
          arg.includes('volume-opt=type=box') &&
          arg.includes('volume-opt=path=Shared/Docs') &&
          arg.includes('volume-opt=box-access-token=box-access-token') &&
          arg.includes('volume-opt=box-token=box-token') &&
          arg.includes(
            '"volume-opt=box-config-credentials={""boxAppSettings"":{""clientID"":""id,with,comma"",""clientSecret"":""secret=value""}}"',
          ) &&
          arg.includes('volume-opt=box-box-sub-type=enterprise') &&
          arg.includes('volume-opt=box-root-folder-id=root-id') &&
          arg.includes('volume-opt=vfs_cache_mode=writes') &&
          arg.includes('readonly'),
      ),
    ).toBe(true);
    expect(
      runArgs.some(
        (arg) =>
          typeof arg === 'string' &&
          arg.includes('type=volume') &&
          arg.includes('target=/mnt/gcs') &&
          arg.includes('volume-driver=rclone') &&
          arg.includes('volume-opt=type=google cloud storage') &&
          arg.includes('volume-opt=path=gcs-logs') &&
          arg.includes(
            '"volume-opt=gcs-service-account-credentials={""client_email"":""svc@example.com"",""private_key"":""line=one,two""}"',
          ) &&
          arg.includes('readonly'),
      ),
    ).toBe(true);
    const expectVolumeCleanup = () =>
      expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
        'docker',
        ['volume', 'rm', '-f', expect.stringContaining('logs')],
        { timeoutMs: 10_000 },
      );
    expectVolumeCleanup();
    processMocks.runSandboxProcess.mockClear();
    await session.close();
    expectVolumeCleanup();
    expect(
      processMocks.runSandboxProcess.mock.calls.some(
        ([, args]) => args[0] === 'rm',
      ),
    ).toBe(false);
  });

  it('rejects custom in-container command mounts before Docker effects', async () => {
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          entries: {
            mounted: {
              type: 'mount',
              source: 'memory://fixture',
              mountStrategy: inContainerMountStrategy({
                pattern: { type: 'fuse', command: 'custom-mount' },
              }),
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('mounted'),
      ),
    ).rejects.toThrow(/SDK-supported strategy/u);
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects nested in-container storage before resolving the environment or starting Docker', async () => {
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const resolve = vi.fn(() => 'value');
    const manifest = new Manifest({
      entries: {
        data: {
          type: 'dir',
          children: {
            remote: s3Mount({
              bucket: 'fixture',
              mountStrategy: inContainerMountStrategy(),
            }),
          },
        },
      },
      environment: { APP_MODE: resolve },
    });
    await expect(client.create(manifest)).rejects.toMatchObject({
      code: 'mount_config_invalid',
      message: expect.stringMatching(/dockerVolumeMountStrategy.*host/u),
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
    expect(await readdir(rootDir)).toEqual([]);
  });

  it('rejects acknowledged S3 Files storage even with a writable host grant', async () => {
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_files_mount',
          fileSystemId: 'fs-fixture',
          mountStrategy: inContainerMountStrategy(),
        },
      },
      extraPathGrants: [
        { path: '/mnt/shared', hostPath: rootDir, readOnly: false },
      ],
    }).withInContainerMountBroadCredentialExposureAcknowledged('data');

    await expect(client.create({ manifest })).rejects.toMatchObject({
      code: 'mount_config_invalid',
      message: expect.stringMatching(/Docker.*in-container/u),
    });
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    expect(await readdir(rootDir)).toEqual([]);
  });

  it('refuses legacy in-container mounts on construction, explicit resume and live reuse', async () => {
    const client = new DockerSandboxClient();
    const state: DockerSandboxSessionState = {
      image: 'python:3.14-slim',
      containerId: 'legacy',
      workspaceRootPath: rootDir,
      workspaceRootOwned: false,
      environment: {},
      manifest: new Manifest({
        entries: {
          data: s3Mount({
            bucket: 'fixture',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
      }),
    };
    await expect(client.resume(state)).rejects.toMatchObject({
      code: 'mount_config_invalid',
    });
    await expect(client.canReusePreservedOwnedSession(state)).resolves.toBe(
      false,
    );
    expect(() => new DockerSandboxSession({ state })).toThrow(
      /Docker.*in-container/u,
    );
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects mount updates without applying other changes or invalidating the session', async () => {
    const session = new DockerSandboxSession({
      state: {
        image: 'test:image',
        containerId: 'active',
        workspaceRootPath: rootDir,
        workspaceRootOwned: false,
        environment: {},
        manifest: new Manifest(),
      },
    });
    const original = session.state.manifest;
    const entry = s3Mount({
      bucket: 'fixture',
      mountStrategy: inContainerMountStrategy(),
    });
    const nested = { type: 'dir' as const, children: { remote: entry } };
    const resolve = vi.fn(() => 'changed');
    await expect(
      session.materializeEntry({ path: 'data', entry }),
    ).rejects.toMatchObject({ code: 'mount_config_invalid' });
    await expect(
      session.materializeEntry({ path: 'data', entry: nested }),
    ).rejects.toMatchObject({ code: 'mount_config_invalid' });
    await expect(
      session.applyManifest(
        new Manifest({
          entries: { note: { type: 'file', content: 'extra' }, data: nested },
          users: [{ name: 'sandbox-user' }],
          environment: { APP_MODE: resolve },
        }),
      ),
    ).rejects.toMatchObject({ code: 'mount_config_invalid' });

    expect(resolve).not.toHaveBeenCalled();
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
    expect(session.state.manifest).toBe(original);
    expect(session.state.environment).toEqual({});
    expect(await readdir(rootDir)).toEqual([]);
    await session.applyManifest(
      new Manifest({ environment: { APP_MODE: 'ok' } }),
    );
    expect(session.state.environment.APP_MODE).toBe('ok');
  });

  it('cleans up storage and retries failed container removal after provisioning fails', async () => {
    let failedRemoval = false;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') return success();
        if (args[0] === 'run') return success(failedRemoval ? 'next' : 'first');
        if (args[0] === 'exec') return failure('account provisioning failed');
        if (args[0] === 'rm' && !failedRemoval) {
          failedRemoval = true;
          return failure('container removal failed');
        }
        if (args[0] === 'rm' || args[0] === 'volume') return success();
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    await expect(
      client.create(
        new Manifest({
          users: [{ name: 'sandbox-user' }],
          entries: {
            data: s3Mount({
              bucket: 'fixture',
              mountStrategy: dockerVolumeMountStrategy({ driver: 'rclone' }),
            }),
          },
        }),
      ),
    ).rejects.toThrow(
      'Docker sandbox creation failed and cleanup could not complete.',
    );

    const session = await client.create(new Manifest());
    await session.close();
    expect(
      processMocks.runSandboxProcess.mock.calls
        .filter(([, args]) => args[0] === 'rm')
        .map(([, args]) => args[2]),
    ).toEqual(['first', 'first', 'next']);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      ['volume', 'rm', '-f', expect.stringContaining('data')],
      expect.anything(),
    );
    expect(await readdir(rootDir)).toEqual([]);
  });

  it('retries failed restart cleanup before a later create', async () => {
    let containerCount = 0;
    let replacementRemoveAttempts = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'inspect') {
          return (
            dockerInspectionResult(inspections, args) ?? runningContainer()
          );
        }
        if (args[0] === 'run') {
          containerCount += 1;
          const containerId = `container-${containerCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'exec') {
          return args[3] === 'container-2'
            ? failure('account provisioning failed')
            : success();
        }
        if (args[0] === 'rm') {
          if (args[2] === 'container-2') {
            replacementRemoveAttempts += 1;
            return replacementRemoveAttempts === 1
              ? failure('replacement removal failed')
              : success();
          }
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const original = await client.create(new Manifest());

    await expect(
      client.resume({
        ...original.state,
        manifest: new Manifest({
          users: [{ name: 'sandbox-user' }],
        }),
      }),
    ).rejects.toThrow(
      'Docker sandbox restart failed and cleanup could not complete.',
    );

    const later = await client.create(new Manifest());
    await later.close();

    expect(replacementRemoveAttempts).toBe(2);
    expect(
      processMocks.runSandboxProcess.mock.calls
        .filter(([, args]) => args[0] === 'rm')
        .map(([, args]) => args[2]),
    ).toEqual(['container-1', 'container-2', 'container-2', 'container-3']);
  });

  it.each(['rclone', 'mountpoint'] as const)(
    'rejects partial S3 credentials before Docker %s effects',
    async (patternType) => {
      const client = new DockerSandboxClient({
        workspaceBaseDir: rootDir,
      });
      const pattern =
        patternType === 'rclone'
          ? ({ type: 'rclone' } as const)
          : ({ type: 'mountpoint' } as const);

      await expect(
        client.create(
          new Manifest({
            entries: {
              s3: {
                type: 's3_mount',
                bucket: 'agent-logs',
                accessKeyId: 'access-key',
                mountStrategy: inContainerMountStrategy({ pattern }),
              },
            },
          }).withInContainerMountCredentialExposureAcknowledged('s3'),
        ),
      ).rejects.toThrow(/both accessKeyId and secretAccessKey/u);

      expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
      expect(childProcessMocks.spawn).not.toHaveBeenCalled();
    },
  );

  it('rejects ambient mount credentials before Docker side effects', async () => {
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          entries: {
            s3: {
              type: 's3_mount',
              bucket: 'agent-logs',
              mountStrategy: inContainerMountStrategy(),
            },
          },
          environment: {
            AWS_ACCESS_KEY_ID: 'AMBIENT_ACCESS_SENTINEL',
            AWS_SECRET_ACCESS_KEY: 'AMBIENT_SECRET_SENTINEL',
          },
        }),
      ),
    ).rejects.toThrow(/model-controlled sandbox/u);

    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
  });

  it('requires broad acknowledgement for ambient credentials exposed beside inline rclone credentials', async () => {
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          entries: {
            s3: {
              type: 's3_mount',
              bucket: 'agent-logs',
              accessKeyId: 'inline-access-key',
              secretAccessKey: 'inline-secret-key',
              mountStrategy: inContainerMountStrategy({
                pattern: { type: 'rclone' },
              }),
            },
          },
          environment: {
            AWS_ACCESS_KEY_ID: 'ambient-access-key',
            AWS_SECRET_ACCESS_KEY: 'ambient-secret-key',
            AWS_SESSION_TOKEN: 'ambient-session-token',
          },
        }).withInContainerMountCredentialExposureAcknowledged('s3'),
      ),
    ).rejects.toThrow(/broad credential authority/iu);

    await expect(
      client.create(
        new Manifest({
          entries: {
            gcs: {
              type: 'gcs_mount',
              bucket: 'agent-logs',
              accessToken: 'inline-access-token',
              mountStrategy: inContainerMountStrategy({
                pattern: { type: 'rclone' },
              }),
            },
          },
          environment: {
            GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/gcp.json',
          },
        }).withInContainerMountCredentialExposureAcknowledged('gcs'),
      ),
    ).rejects.toThrow(/broad credential authority/iu);

    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
  });

  it('requires its own Docker pause before replacing a live workspace', async () => {
    const workspace = await mkdtemp(join(rootDir, 'workspace-'));
    const session = new DockerSandboxSession({
      state: {
        manifest: new Manifest(),
        workspaceRootPath: workspace,
        workspaceRootOwned: false,
        environment: {},
        containerId: 'container',
        image: 'test:image',
      },
    });
    const archive = JSON.stringify({ version: 1, directories: [], files: [] });
    const original = join(workspace, 'original');
    await writeFile(original, 'keep');
    processMocks.runSandboxProcess.mockResolvedValueOnce(
      failure('already paused'),
    );
    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(/pause/);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledTimes(1);
    expect(await readFile(original, 'utf8')).toBe('keep');

    processMocks.runSandboxProcess
      .mockResolvedValueOnce(success())
      .mockResolvedValueOnce(failure('unpause failed'));
    await expect(session.hydrateWorkspace('{')).rejects.toMatchObject({
      code: 'lifecycle_error',
      details: {
        errors: [
          expect.any(SyntaxError),
          expect.objectContaining({
            message: expect.stringMatching(/unpause/),
          }),
        ],
      },
    });
    expect(await readFile(original, 'utf8')).toBe('keep');
    processMocks.runSandboxProcess.mockResolvedValueOnce(success());
    await session.close();
    expect(await readdir(rootDir)).toEqual([basename(workspace)]);
  });

  it('preserves the separate Docker workspace under a parent mount and protects its nested binds', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) =>
        success(args[0] === 'run' ? 'container-123\n' : ''),
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: { type: 'local', baseDir: rootDir },
    });
    const hostPath = await mkdtemp(join(rootDir, 'source-'));
    const parent = await mkdtemp(join(rootDir, 'parent-'));
    await mkdir(join(parent, 'work'));
    const root = '/mnt/work';
    const session = await client.create(
      new Manifest({
        root,
        entries: {
          parent: {
            type: 'mount',
            source: parent,
            mountPath: '/mnt',
            ephemeral: false,
          },
        },
        extraPathGrants: [{ path: `${root}/nested/inputs`, hostPath }],
      }),
    );
    // Only grants supplied at container creation become Docker bind mounts.
    await session.applyManifest(
      new Manifest({
        root,
        extraPathGrants: [{ path: `${root}/nested/ordinary` }],
      }),
    );
    const nested = join(session.state.workspaceRootPath, 'nested');
    const hidden = join(nested, 'inputs', 'data');
    const ordinary = join(nested, 'ordinary');
    await mkdir(join(nested, 'inputs'), { recursive: true });
    await writeFile(hidden, 'hidden');
    await writeFile(ordinary, 'saved');
    const archive = await session.persistWorkspace();
    expect(JSON.parse(new TextDecoder().decode(archive)).files).toEqual([
      {
        path: 'nested/ordinary',
        data: Buffer.from('saved').toString('base64'),
      },
    ]);
    const saved = await client.serializeSessionState(session.state);
    const snapshot = (saved.snapshot as { path: string }).path;
    expect(await readdir(join(snapshot, 'nested'))).toEqual(['ordinary']);
    await writeFile(hidden, 'changed');
    const next = await client.serializeSessionState(session.state);
    expect(next.snapshotFingerprint).toBe(saved.snapshotFingerprint);
    await writeFile(ordinary, 'current');
    const changed = await client.serializeSessionState(session.state);
    expect(changed.snapshotFingerprint).not.toBe(saved.snapshotFingerprint);
    await expect(
      session.hydrateWorkspace(
        JSON.stringify({
          version: 1,
          directories: ['nested/inputs/subdir'],
          files: [],
        }),
      ),
    ).rejects.toThrow(/protected/);
    expect(await readFile(ordinary, 'utf8')).toBe('current');
    await session.hydrateWorkspace(archive);
    expect(await readFile(ordinary, 'utf8')).toBe('saved');
    expect(await readFile(hidden, 'utf8')).toBe('changed');
    await session.close();
  });

  it('hydrates workspace archives with Docker volume mount entries', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        if (args[0] === 'volume') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: { type: 'local', baseDir: rootDir },
    });

    const session = await client.create(
      new Manifest({
        entries: {
          'Nested/keep.txt': {
            type: 'file',
            content: 'keep\n',
          },
          logs: {
            type: 's3_mount',
            ephemeral: false,
            mountPath: 'nested/logs',
            bucket: 'agent-logs',
            prefix: 'runs',
            mountStrategy: dockerVolumeMountStrategy({
              driver: 'rclone',
            }),
          },
        },
      }),
    );
    const placeholder = join(session.state.workspaceRootPath, 'nested/logs');
    const nestedStale = join(session.state.workspaceRootPath, 'nested/stale');
    await writeFile(join(placeholder, 'data'), 'excluded');
    const saved = await client.serializeSessionState(session.state);
    const snapshot = (saved.snapshot as { path: string }).path;
    expect(await readFile(join(snapshot, 'Nested/keep.txt'), 'utf8')).toBe(
      'keep\n',
    );
    await expect(lstat(join(snapshot, 'nested/logs'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const archive = await session.persistWorkspace();
    expect(JSON.parse(new TextDecoder().decode(archive)).files).toEqual([
      {
        path: 'Nested/keep.txt',
        data: Buffer.from('keep\n').toString('base64'),
      },
    ]);
    // Both commands can exit successfully before the timer fires but close later.
    const lateSuccess = { ...success(), timedOut: true };
    processMocks.runSandboxProcess
      .mockClear()
      .mockResolvedValueOnce(lateSuccess)
      .mockResolvedValueOnce(lateSuccess);
    await expect(
      session.hydrateWorkspace(
        JSON.stringify({ version: 1, directories: ['nested/logs'], files: [] }),
      ),
    ).rejects.toThrow(/protected/);
    expect(await readFile(join(placeholder, 'data'), 'utf8')).toBe('excluded');
    await writeFile(
      join(session.state.workspaceRootPath, 'Nested/keep.txt'),
      'mutated\n',
    );
    await writeFile(
      join(session.state.workspaceRootPath, 'stale.txt'),
      'stale\n',
    );

    const commands = () =>
      processMocks.runSandboxProcess.mock.calls.map(([, args]) => args);
    expect(commands()).toEqual([
      ['pause', '--', 'container-123'],
      ['unpause', '--', 'container-123'],
    ]);

    // Hold each Docker acknowledgement while inspecting the host workspace.
    let acknowledgePause!: (result: SandboxProcessResult) => void;
    let acknowledgeUnpause!: (result: SandboxProcessResult) => void;
    const paused = new Promise<SandboxProcessResult>((resolve) => {
      acknowledgePause = resolve;
    });
    const resumed = new Promise<SandboxProcessResult>((resolve) => {
      acknowledgeUnpause = resolve;
    });
    processMocks.runSandboxProcess
      .mockClear()
      .mockReturnValueOnce(paused)
      .mockReturnValueOnce(resumed);
    await mkdir(nestedStale);
    await writeFile(join(nestedStale, 'old'), 'stale');
    const restore = session.hydrateWorkspace(archive);
    await vi.waitFor(() =>
      expect(commands()).toEqual([['pause', '--', 'container-123']]),
    );
    expect(await readFile(join(nestedStale, 'old'), 'utf8')).toBe('stale');
    acknowledgePause(success());
    await vi.waitFor(() =>
      expect(commands()[1]).toEqual(['unpause', '--', 'container-123']),
    );
    await expect(lstat(nestedStale)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(
      readFile(
        join(session.state.workspaceRootPath, 'Nested/keep.txt'),
        'utf8',
      ),
    ).resolves.toBe('keep\n');
    await expect(
      stat(join(session.state.workspaceRootPath, 'stale.txt')),
    ).rejects.toThrow();

    expect(await readFile(join(placeholder, 'data'), 'utf8')).toBe('excluded');
    acknowledgeUnpause(success());
    await restore;
    await session.close();
  });

  it('cleans the workspace when Docker container removal fails and retries later', async () => {
    let removeCalls = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        if (args[0] === 'rm') {
          removeCalls += 1;
          return removeCalls === 1 ? failure('rm failed') : success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    const session = await client.create(new Manifest());
    const workspaceRootPath = session.state.workspaceRootPath;

    await expect(session.close()).rejects.toThrow(
      'Failed to remove Docker sandbox container: rm failed',
    );
    await expect(lstat(workspaceRootPath)).rejects.toThrow();

    await session.close();

    expect(removeCalls).toBe(2);
    await expect(stat(workspaceRootPath)).rejects.toThrow();
  });

  it('treats missing Docker containers as already removed on close', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        if (args[0] === 'rm') {
          return failure('Error: No such container: container-123');
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    const session = await client.create(new Manifest());
    const workspaceRootPath = session.state.workspaceRootPath;

    await session.close();

    await expect(stat(workspaceRootPath)).rejects.toThrow();
  });

  it('uses docker exec for filesystem runAs instead of host user lookup', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation(() =>
      dockerSpawnResult({ stdout: '', status: 0 }),
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    const session = await client.create(new Manifest());

    await expect(session.pathExists('notes.txt', 'node')).resolves.toBe(true);
    expect(childProcessMocks.spawn).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining([
        'exec',
        '-i',
        '-w',
        '/',
        '-u',
        'node',
        'container-123',
        '/bin/sh',
        '-c',
        "test -e '/workspace/notes.txt'",
      ]),
      { stdio: 'pipe' },
    );
  });

  it.each([
    { status: 1, stderr: 'Permission denied' },
    { status: 2, stderr: 'Input/output error' },
  ])('preserves failed Docker filesystem probes: %j', async (result) => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation(() => dockerSpawnResult(result));
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest());

    await expect(
      session.pathExists('blocked.txt', 'node'),
    ).rejects.toMatchObject({
      code: 'workspace_archive_read_error',
      details: {
        path: '/workspace/blocked.txt',
        status: result.status,
      },
    });
  });

  it('normalizes missing Docker filesystem reads to typed not-found errors', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation((_command, args: string[]) => {
      const command = args.at(-1) ?? '';
      const path = '/workspace/.agents/.git/SKILL.md';
      if (command.includes('base64 --')) {
        return dockerSpawnResult({
          status: 1,
          stderr: `base64: ${path}: No such file or directory`,
        });
      }
      if (command.startsWith('test -e')) {
        return dockerSpawnResult({
          status: 1,
          stderr: `test: ${path}: No such file or directory`,
        });
      }
      return dockerSpawnResult({ status: 0 });
    });
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest());

    await expect(
      session.readFile({ path: '.agents/.git/SKILL.md', runAs: 'node' }),
    ).rejects.toMatchObject({
      code: 'workspace_read_not_found',
      details: { path: '/workspace/.agents/.git/SKILL.md' },
    });
  });

  it('normalizes missing Docker directory listings to typed not-found errors', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation((_command, args: string[]) => {
      const command = args.at(-1) ?? '';
      const path = '/workspace/.agents';
      if (command.includes('find -H ')) {
        return dockerSpawnResult({
          status: 1,
          stderr: `find: ${path}: No such file or directory`,
        });
      }
      if (command.startsWith('test -e')) {
        return dockerSpawnResult({
          status: 1,
          stderr: `test: ${path}: No such file or directory`,
        });
      }
      return dockerSpawnResult({ status: 0 });
    });
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest());

    await expect(
      session.listDir({ path: '.agents', runAs: 'node' }),
    ).rejects.toMatchObject({
      code: 'workspace_read_not_found',
      details: { path: '/workspace/.agents' },
    });
  });

  it('uses the discovery fallback when Docker skill directories are missing', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation((_command, args: string[]) => {
      const command = args.at(-1) ?? '';
      const path = '/workspace/.agents';
      if (command.includes('find -H ') || command.startsWith('test -e')) {
        return dockerSpawnResult({
          status: 1,
          stderr: `find: ${path}: No such file or directory`,
        });
      }
      return dockerSpawnResult({ status: 0 });
    });
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest());
    const capability = skills({ from: { type: 'dir', children: {} } });
    capability.bind(session).bindRunAs('node');

    await expect(
      capability.instructions(session.state.manifest),
    ).resolves.toContain('.agents');
  });

  it('does not treat inaccessible Docker skill directories as missing', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation((_command, args: string[]) => {
      const command = args.at(-1) ?? '';
      if (command.includes('find -H ')) {
        return dockerSpawnResult({
          status: 1,
          stderr: 'find: /workspace/.agents: Permission denied',
        });
      }
      if (command.startsWith('test -e')) {
        return dockerSpawnResult({ status: 0 });
      }
      return dockerSpawnResult({ status: 0 });
    });
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest());
    const capability = skills({ from: { type: 'dir', children: {} } });
    capability.bind(session).bindRunAs('node');

    await expect(
      capability.instructions(session.state.manifest),
    ).rejects.toThrow('Permission denied');
  });

  it('skips Docker Git metadata when discovering materialized skills', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation((_command, args: string[]) => {
      const command = args.at(-1) ?? '';
      const missingPath = '/workspace/.agents/.git/SKILL.md';
      if (command.includes('find -H ')) {
        return dockerSpawnResult({ stdout: 'd\0.git\0d\0dynamic-skill\0' });
      }
      if (command.includes(missingPath)) {
        return dockerSpawnResult({
          status: 1,
          stderr: `base64: ${missingPath}: No such file or directory`,
        });
      }
      if (command.includes('base64 --')) {
        return dockerSpawnResult({
          stdout: Buffer.from(
            '---\nname: dynamic-skill\ndescription: Dynamic skill\n---\n',
          ).toString('base64'),
        });
      }
      return dockerSpawnResult({ status: 0 });
    });
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest());
    const capability = skills({ from: { type: 'dir', children: {} } });
    capability.bind(session).bindRunAs('node');

    await expect(
      capability.instructions(session.state.manifest),
    ).resolves.toContain('- dynamic-skill: Dynamic skill');
  });

  it('provisions manifest identity metadata inside the container', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        if (args[0] === 'exec') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await client.create(
      new Manifest({
        users: [{ name: 'sandbox-user' }],
        groups: [
          {
            name: 'sandbox-group',
            users: [{ name: 'sandbox-user' }],
          },
        ],
      }),
    );

    const execCommands = processMocks.runSandboxProcess.mock.calls
      .filter(([, args]) => args[0] === 'exec')
      .map(([, args]) => args.at(-1));
    expect(
      execCommands.some((command) => String(command).includes('groupadd')),
    ).toBe(true);
    expect(
      execCommands.some((command) => String(command).includes('useradd')),
    ).toBe(true);
    expect(
      execCommands.some((command) => String(command).includes('usermod')),
    ).toBe(true);
  });

  it('rejects unsupported manifest entry group metadata before starting docker', async () => {
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          entries: {
            'notes.txt': {
              type: 'file',
              content: 'hello\n',
              group: { name: 'sandbox-group' },
            },
          },
        }),
      ),
    ).rejects.toThrow(/does not support sandbox entry group ownership yet/);
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
  });

  it('rejects root manifests before starting docker', async () => {
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          root: '/',
        }),
      ),
    ).rejects.toThrow(/does not support manifest root "\/"/);
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
  });

  it('passes extra path grants as Docker bind mounts', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await client.create(
      new Manifest({
        extraPathGrants: [{ path: rootDir, readOnly: true }],
      }),
    );

    const runCall = processMocks.runSandboxProcess.mock.calls.find(
      ([, args]) => args[0] === 'run',
    );
    const resolvedRootDir = await realpath(rootDir);
    expect(runCall?.[1]).toEqual(
      expect.arrayContaining([
        '--mount',
        `type=bind,source=${resolvedRootDir},target=${rootDir},readonly`,
      ]),
    );
  });

  it('uses hostPath as the Docker bind source and path as the target', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: rootDir,
            readOnly: true,
          },
        ],
      }),
    );

    const runCall = processMocks.runSandboxProcess.mock.calls.find(
      ([, args]) => args[0] === 'run',
    );
    const resolvedRootDir = await realpath(rootDir);
    expect(runCall?.[1]).toEqual(
      expect.arrayContaining([
        '--mount',
        `type=bind,source=${resolvedRootDir},target=/mnt/shared-data,readonly`,
      ]),
    );
  });

  describe('read-only host binds with Docker volumes', () => {
    beforeEach(() => {
      processMocks.runSandboxProcess.mockImplementation(
        async (_command: string, args: string[]) => {
          if (args[0] === 'version') return success('Docker version test');
          if (args[0] === 'run') return success('container-123\n');
          if (args[0] === 'volume') return success('volume-123\n');
          return failure('unexpected docker command');
        },
      );
      childProcessMocks.spawn.mockImplementation(() =>
        dockerSpawnResult({ status: 0 }),
      );
    });

    const bindCases = [
      { binding: 'explicit-grant' },
      { binding: 'implicit-grant' },
      { binding: 'local-bind' },
      { binding: 'default-bind' },
    ] as const;

    function hostBindManifest(
      binding: (typeof bindCases)[number]['binding'],
      readOnly: boolean,
    ) {
      if (binding === 'explicit-grant' || binding === 'implicit-grant') {
        return new Manifest({
          extraPathGrants: [
            binding === 'explicit-grant'
              ? { path: '/mnt/shared-data', hostPath: rootDir, readOnly }
              : { path: rootDir, readOnly },
          ],
        });
      }
      return new Manifest({
        entries: {
          host: {
            type: 'dir',
            children: {
              shared: {
                type: 'mount',
                source: rootDir,
                ...(binding === 'local-bind'
                  ? { mountStrategy: { type: 'local_bind' as const } }
                  : {}),
                ...(binding === 'default-bind' && readOnly ? {} : { readOnly }),
              },
            },
          },
        },
      });
    }

    it.each(bindCases)(
      'preserves a read-only $binding with provider-native storage',
      async ({ binding }) => {
        const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
        const hostManifest = hostBindManifest(binding, true);
        await client.create(
          new Manifest({
            extraPathGrants: hostManifest.extraPathGrants,
            entries: {
              ...hostManifest.entries,
              mounted: s3Mount({
                bucket: 'fixture',
                mountStrategy: dockerVolumeMountStrategy({ driver: 'rclone' }),
              }),
            },
          }),
        );
        const runCall = processMocks.runSandboxProcess.mock.calls.find(
          ([, args]) => args[0] === 'run',
        );
        const target =
          binding === 'implicit-grant'
            ? rootDir
            : binding === 'explicit-grant'
              ? '/mnt/shared-data'
              : '/workspace/host/shared';
        expect(runCall?.[1]).toContain(
          `type=bind,source=${await realpath(rootDir)},target=${target},readonly`,
        );
        expect(runCall?.[1]).toContainEqual(
          expect.stringContaining('volume-driver=rclone'),
        );
        for (const flag of [
          '--cap-add',
          '--device',
          '--security-opt',
          '--privileged',
        ]) {
          expect(runCall?.[1]).not.toContain(flag);
        }
        expect(childProcessMocks.spawn).not.toHaveBeenCalled();
      },
    );
  });

  it('uses create-time path grants as command workdirs', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation(() =>
      dockerSpawnResult({ stdout: '/mnt/shared-data\n', status: 0 }),
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: rootDir,
            readOnly: true,
          },
          {
            path: '/mnt/shared-data',
            hostPath: rootDir,
            readOnly: true,
          },
        ],
      }),
    );

    await session.execCommand({
      cmd: 'pwd',
      workdir: rootDir,
      yieldTimeMs: 0,
    });
    expect(childProcessMocks.spawn).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining([
        'exec',
        '-i',
        '-w',
        rootDir,
        'container-123',
        'pwd',
      ]),
      { stdio: 'pipe' },
    );

    childProcessMocks.spawn.mockClear();
    await session.execCommand({
      cmd: 'pwd',
      workdir: '/mnt/shared-data',
      yieldTimeMs: 0,
    });
    expect(childProcessMocks.spawn).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining([
        'exec',
        '-i',
        '-w',
        '/mnt/shared-data',
        'container-123',
        'pwd',
      ]),
      { stdio: 'pipe' },
    );

    childProcessMocks.spawn.mockClear();
    await expect(
      session.execCommand({
        cmd: 'pwd',
        workdir: '/mnt/not-granted',
      }),
    ).rejects.toThrow(/escapes the workspace root/);
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
  });

  it('uses the container filesystem for split path grants', async () => {
    const pngBytes = Uint8Array.from(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockImplementation((_command, args: string[]) => {
      const command = args.at(-1) ?? '';
      if (command.includes('base64 --')) {
        const bytes =
          command.includes('picture.png') || command.includes('payload.bin')
            ? pngBytes
            : new TextEncoder().encode('hello');
        return dockerSpawnResult({
          stdout: Buffer.from(bytes).toString('base64'),
          status: 0,
        });
      }
      if (command.includes('find -H ')) {
        return dockerSpawnResult({ stdout: 'f\0data.txt\0', status: 0 });
      }
      return dockerSpawnResult({ status: 0 });
    });
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'workspace.txt': {
            type: 'file',
            content: 'workspace',
          },
        },
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: rootDir,
          },
        ],
      }),
    );
    const editor = session.createEditor();

    await editor.deleteFile({ type: 'delete_file', path: 'workspace.txt' });
    expect(
      await readFile(
        join(session.state.workspaceRootPath, 'workspace.txt'),
        'utf8',
      ),
    ).toBe('workspace');
    expect(childProcessMocks.spawn).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(["rm -- '/workspace/workspace.txt'"]),
      expect.any(Object),
    );

    await expect(session.pathExists('/mnt/shared-data/data.txt')).resolves.toBe(
      true,
    );
    await expect(
      session
        .readFile({ path: '/mnt/shared-data/data.txt' })
        .then((bytes) => new TextDecoder().decode(bytes)),
    ).resolves.toBe('hello');
    await expect(
      session.listDir({ path: '/mnt/shared-data' }),
    ).resolves.toEqual([
      {
        name: 'data.txt',
        path: '/mnt/shared-data/data.txt',
        type: 'file',
      },
    ]);
    await expect(
      session.viewImage({ path: '/mnt/shared-data/picture.png' }),
    ).resolves.toMatchObject({
      type: 'image',
      image: {
        data: pngBytes,
        mediaType: 'image/png',
      },
    });
    await expect(
      session.viewImage({ path: '/mnt/shared-data/fake.png' }),
    ).rejects.toThrow(
      'Unsupported image format for view_image: /mnt/shared-data/fake.png',
    );
    await expect(
      session.viewImage({ path: '/mnt/shared-data/payload.bin' }),
    ).resolves.toMatchObject({
      type: 'image',
      image: {
        data: pngBytes,
        mediaType: 'image/png',
      },
    });
    await editor.deleteFile({
      type: 'delete_file',
      path: '/mnt/shared-data/data.txt',
    });

    const dockerCommands = childProcessMocks.spawn.mock.calls.map(([, args]) =>
      (args as string[]).at(-1),
    );
    expect(dockerCommands).toEqual(
      expect.arrayContaining([
        "test -e '/mnt/shared-data/data.txt'",
        expect.stringContaining("base64 -- '/mnt/shared-data/data.txt'"),
        "test -d '/mnt/shared-data' && find -H '/mnt/shared-data' -mindepth 1 -maxdepth 1 -printf '%y\\0%f\\0'",
        expect.stringContaining("base64 -- '/mnt/shared-data/picture.png'"),
        expect.stringContaining("base64 -- '/mnt/shared-data/fake.png'"),
        expect.stringContaining("base64 -- '/mnt/shared-data/payload.bin'"),
        "rm -- '/mnt/shared-data/data.txt'",
      ]),
    );
  });

  it('rejects split path grants when applying a manifest delta', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    await expect(
      session.applyManifest(
        new Manifest({
          extraPathGrants: [
            {
              path: '/mnt/shared-data',
              hostPath: rootDir,
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({
      code: 'unsupported_feature',
      details: {
        provider: 'DockerSandboxClient',
        feature: 'manifest.extraPathGrants.hostPath',
        path: '/mnt/shared-data',
      },
    });
    expect(session.state.manifest.extraPathGrants).toEqual([]);
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();

    const splitSession = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: rootDir,
          },
        ],
      }),
    );
    await expect(
      splitSession.applyManifest(
        new Manifest({
          extraPathGrants: [
            {
              path: '/mnt/shared-data',
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({
      code: 'unsupported_feature',
      details: {
        feature: 'manifest.extraPathGrants.hostPath',
        path: '/mnt/shared-data',
      },
    });
    expect(splitSession.state.manifest.extraPathGrants).toEqual([
      {
        path: '/mnt/shared-data',
        hostPath: rootDir,
        readOnly: false,
      },
    ]);
  });

  it.each([
    { reason: 'privileged mode', config: 'true\nnull', legacy: false },
    {
      reason: 'added capabilities on a legacy container',
      config: 'false\n["SYS_ADMIN"]',
      legacy: true,
    },
    { reason: 'missing host settings', config: '', legacy: false },
    {
      reason: 'malformed capabilities',
      config: 'false\n"SENSITIVE_SENTINEL"',
      legacy: false,
    },
  ])(
    'refuses $reason without replacing the running container',
    async ({ config, legacy }) => {
      const inspections = new Map<string, DockerContainerInspection>();
      processMocks.runSandboxProcess.mockImplementation(
        async (_command: string, args: string[]) => {
          if (args[0] === 'version') return success();
          if (args[0] === 'run') {
            inspections.set('active', dockerRunInspection(args));
            return success('active');
          }
          if (args[0] === 'inspect') {
            if (args[4]?.includes('.State.Running')) {
              return success(`true\nfalse\n${config}\n`);
            }
            return (
              dockerInspectionResult(inspections, args) ??
              failure('unexpected inspection')
            );
          }
          return failure('unexpected docker command');
        },
      );
      const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
      const { state } = await client.create();
      if (legacy) {
        const inspection = inspections.get('active')!;
        delete inspection.labels[dockerSessionIdentityLabel];
        delete inspection.labels[dockerMountAuthorityFingerprintLabel];
        delete state.sessionIdentity;
      }
      processMocks.runSandboxProcess.mockClear();
      await expect(client.canReusePreservedOwnedSession(state)).resolves.toBe(
        false,
      );
      await expect(client.resume(state)).rejects.toThrow(
        /Docker.*fresh sandbox session/u,
      );
      await expect(
        client.resume({
          ...state,
          workspaceRootPath: join(rootDir, 'missing'),
        }),
      ).rejects.toThrow(/Docker.*fresh sandbox session/u);
      expect(
        processMocks.runSandboxProcess.mock.calls.every(
          ([, args]) => args[0] === 'version' || args[0] === 'inspect',
        ),
      ).toBe(true);
      expect(childProcessMocks.spawn).not.toHaveBeenCalled();
    },
  );

  it('allows live-session reuse with unchanged ordinary path grants', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    const activeChild = dockerSpawnResult({ remainActive: true });
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    childProcessMocks.spawn.mockReturnValue(activeChild);
    const sharedPath = join(rootDir, 'shared-data');
    await mkdir(sharedPath, { recursive: true });
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: sharedPath,
            readOnly: true,
          },
        ],
      }),
    );
    const activeProcess = await session.exec({
      cmd: 'sleep 60',
      yieldTimeMs: 0,
    });

    expect(activeProcess.sessionId).toBe(1);
    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(true);
    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        clientOptions: { image: 'different-image' },
      }),
    ).resolves.toBe(false);
    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        clientOptions: { exposedPorts: [8080] },
      }),
    ).resolves.toBe(false);
    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        clientOptions: { networkMode: 'none' },
      }),
    ).resolves.toBe(false);
    expect(activeChild.kill).not.toHaveBeenCalled();
    expect(runCount).toBe(1);
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );

    await session.close();
  });

  it('requires configured labels for live reuse while allowing unrelated labels', async () => {
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          inspections.set('container-labels', dockerRunInspection(args));
          return success('container-labels\n');
        }
        if (args[0] === 'inspect') {
          return (
            dockerInspectionResult(inspections, args) ?? runningContainer()
          );
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest(), {
      labels: { team: 'platform' },
    });
    const inspection = inspections.get('container-labels')!;
    inspection.labels.unrelated = 'allowed';

    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(true);
    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        clientOptions: { labels: { team: 'other' } },
      }),
    ).resolves.toBe(false);

    inspection.labels.team = 'other';
    await expect(client.resume(session.state)).rejects.toThrow(
      'Existing Docker sandbox labels do not match required labels',
    );
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalledWith(
      'docker',
      ['rm', '-f', 'container-labels'],
      { timeoutMs: 30_000 },
    );
    expect(
      processMocks.runSandboxProcess.mock.calls.filter(
        ([, args]) => args[0] === 'run',
      ),
    ).toHaveLength(1);

    inspection.labels.team = 'platform';
    const resumed = await client.resume(session.state);
    expect(resumed.state.containerId).toBe('container-labels');
    await resumed.close();
  });

  it('rejects explicit resume label changes before provider side effects', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-labels\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest(), {
      labels: { team: 'platform' },
    });
    processMocks.runSandboxProcess.mockClear();

    await expect(
      client.resume(session.state, {
        clientOptions: { labels: { team: 'other' } },
      }),
    ).rejects.toThrow(
      'DockerSandboxClient labels cannot be changed when resuming explicit session state',
    );
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();

    await session.close();
  });

  it('verifies actual Docker network isolation before live reuse', async () => {
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          inspections.set('container-isolated', dockerRunInspection(args));
          return success('container-isolated\n');
        }
        if (args[0] === 'inspect') {
          return (
            dockerInspectionResult(inspections, args) ?? runningContainer()
          );
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      networkMode: 'none',
    });
    const session = await client.create(new Manifest());
    const inspection = inspections.get('container-isolated')!;

    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(true);
    await expect(
      client.canReusePreservedOwnedSession(session.state, {
        clientOptions: { networkMode: undefined },
      }),
    ).resolves.toBe(true);

    inspection.networks = { bridge: {} };
    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(false);

    inspection.networks = { none: {} };
    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(true);

    inspection.networkMode = 'bridge';
    inspection.networks = {};
    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(false);

    inspection.networkMode = 'none';
    inspection.networks = null;
    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(false);

    await session.close();
  });

  it('replaces an owned container whose network isolation no longer matches', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          return (
            dockerInspectionResult(inspections, args) ?? runningContainer()
          );
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      networkMode: 'none',
    });
    const session = await client.create(new Manifest());
    const firstInspection = inspections.get('container-1')!;
    firstInspection.networkMode = 'bridge';
    firstInspection.networks = { bridge: {} };

    const resumed = await client.resume(session.state);

    expect(resumed.state.containerId).toBe('container-2');
    expect(resumed.state.networkMode).toBe('none');
    expect(inspections.get('container-2')).toMatchObject({
      networkMode: 'none',
      networks: {},
    });
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      ['rm', '-f', 'container-1'],
      { timeoutMs: 30_000 },
    );

    await resumed.close();
  });

  it('applies trusted network isolation when resuming explicit session state', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          return (
            dockerInspectionResult(inspections, args) ?? runningContainer()
          );
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest());

    const resumed = await client.resume(session.state, {
      clientOptions: { networkMode: 'none' },
    });

    expect(resumed.state.containerId).toBe('container-2');
    expect(resumed.state.networkMode).toBe('none');
    expect(inspections.get('container-1')).toMatchObject({
      networkMode: 'bridge',
    });
    expect(inspections.get('container-2')).toMatchObject({
      networkMode: 'none',
      networks: {},
    });
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      ['rm', '-f', 'container-1'],
      { timeoutMs: 30_000 },
    );

    await resumed.close();
  });

  it('keeps constructor network isolation when per-run resume mode is undefined', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          return (
            dockerInspectionResult(inspections, args) ?? runningContainer()
          );
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const sourceClient = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const sourceSession = await sourceClient.create(new Manifest());
    const isolatedClient = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      networkMode: 'none',
    });

    const resumed = await isolatedClient.resume(sourceSession.state, {
      clientOptions: { networkMode: undefined },
    });

    expect(resumed.state.containerId).toBe('container-2');
    expect(resumed.state.networkMode).toBe('none');
    expect(inspections.get('container-2')).toMatchObject({
      networkMode: 'none',
      networks: {},
    });

    await resumed.close();
  });

  it('rejects trusted network isolation conflicts before explicit resume side effects', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-1\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest(), {
      exposedPorts: [8080],
    });
    processMocks.runSandboxProcess.mockClear();

    await expect(
      client.resume(session.state, {
        clientOptions: { networkMode: 'none' },
      }),
    ).rejects.toThrow('exposedPorts cannot be used when networkMode is "none"');
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();

    await session.close();
  });

  it.each([{ exposedPorts: [] }, { exposedPorts: [9090] }])(
    'rejects explicit resume port changes before side effects: $exposedPorts',
    async ({ exposedPorts }) => {
      processMocks.runSandboxProcess.mockImplementation(
        async (_command: string, args: string[]) => {
          if (args[0] === 'version') {
            return success('Docker version test');
          }
          if (args[0] === 'run') {
            return success('container-1\n');
          }
          if (args[0] === 'rm') {
            return success();
          }
          return failure('unexpected docker command');
        },
      );
      const client = new DockerSandboxClient({
        workspaceBaseDir: rootDir,
        snapshot: new NoopSnapshotSpec(),
      });
      const session = await client.create(new Manifest(), {
        exposedPorts: [8080],
      });
      const deserialized = await client.deserializeSessionState(
        await client.serializeSessionState(session.state),
      );
      expect(deserialized.configuredExposedPorts).toEqual([8080]);
      processMocks.runSandboxProcess.mockClear();

      await expect(
        client.resume(deserialized, {
          clientOptions: { exposedPorts },
        }),
      ).rejects.toThrow(
        'exposedPorts cannot be changed when resuming explicit session state',
      );
      expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();

      await session.close();
    },
  );

  it('preserves live reuse after runtime files are materialized', async () => {
    childProcessMocks.spawn.mockImplementation((_command, args: string[]) => {
      if (args.includes('/usr/bin/realpath')) {
        return dockerSpawnResult({ stdout: `${args.at(-1)}\n` });
      }
      if (args.includes('stat')) {
        return dockerSpawnResult({
          status: 1,
          stderr: 'stat: No such file or directory\n',
        });
      }
      if (args.includes('/usr/bin/tar')) {
        const child = dockerSpawnResult({ remainActive: true });
        const input = new PassThrough();
        input.resume();
        input.on('finish', () => child.emit('close', 0, null));
        return Object.assign(child, { stdin: input });
      }
      return dockerSpawnResult({});
    });
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());
    await session.applyManifest(
      new Manifest({
        entries: {
          'runtime.txt': {
            type: 'file',
            content: 'runtime',
          },
        },
      }),
    );

    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(true);
    expect(runCount).toBe(1);

    await session.close();
  });

  it('restarts when container account provisioning changes', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm' || args[0] === 'exec') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    const resumed = await client.resume({
      ...session.state,
      manifest: new Manifest({
        users: [{ name: 'sandbox-user' }],
      }),
    });

    expect(resumed.state.containerId).toBe('container-2');
    expect(runCount).toBe(2);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['exec', '-u', 'root', 'container-2']),
      expect.anything(),
    );
  });

  it.each([
    ['replaced persistent', 'old', 'new', false],
    ['replaced ephemeral', 'old', 'new', true],
    ['added', undefined, 'new', false],
    ['removed', 'old', undefined, false],
  ])(
    'rejects changed %s non-mount entries without removing the container',
    async (_kind, initialContent, currentContent, ephemeral) => {
      let runCount = 0;
      const inspections = new Map<string, DockerContainerInspection>();
      processMocks.runSandboxProcess.mockImplementation(
        async (_command: string, args: string[]) => {
          if (args[0] === 'version') {
            return success('Docker version test');
          }
          if (args[0] === 'run') {
            runCount += 1;
            const containerId = `container-${runCount}`;
            inspections.set(containerId, dockerRunInspection(args));
            return success(`${containerId}\n`);
          }
          if (args[0] === 'inspect') {
            const inspection = dockerInspectionResult(inspections, args);
            if (inspection) {
              return inspection;
            }
            return runningContainer();
          }
          if (args[0] === 'rm') {
            return success();
          }
          return failure('unexpected docker command');
        },
      );
      const client = new DockerSandboxClient({
        workspaceBaseDir: rootDir,
      });
      const session = await client.create(
        new Manifest({
          entries:
            initialContent === undefined
              ? {}
              : {
                  'config.txt': {
                    type: 'file',
                    content: initialContent,
                    ephemeral,
                  },
                },
        }),
      );

      const changedState = {
        ...session.state,
        manifest: new Manifest({
          entries:
            currentContent === undefined
              ? {}
              : {
                  'config.txt': {
                    type: 'file' as const,
                    content: currentContent,
                    ephemeral,
                  },
                },
        }),
      };

      await expect(
        client.canReusePreservedOwnedSession(changedState, {
          revalidateManifestEntries: true,
        }),
      ).rejects.toThrow(
        'Docker sandbox resume cannot apply changes to non-mount manifest entries',
      );
      expect(runCount).toBe(1);
      expect(processMocks.runSandboxProcess).not.toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining(['rm', '-f', 'container-1']),
        expect.anything(),
      );

      await session.close();
    },
  );

  it('rejects a fully swapped running Docker session without deleting it', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const sharedPath = join(rootDir, 'shared-data');
    await mkdir(sharedPath);
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: new NoopSnapshotSpec(),
    });
    const manifest = new Manifest({
      extraPathGrants: [{ path: sharedPath, readOnly: true }],
    });
    const firstSession = await client.create(manifest);
    const secondSession = await client.create(manifest);
    const firstProviderState = await client.serializeSessionState(
      firstSession.state,
    );
    const secondProviderState = await client.serializeSessionState(
      secondSession.state,
    );
    const swappedEnvelope = toSessionStateEnvelope(
      client.backendId,
      firstSession.state,
      firstProviderState,
    );
    swappedEnvelope.providerState = {
      ...secondProviderState,
    };
    (swappedEnvelope as unknown as Record<string, unknown>).sessionIdentity =
      secondSession.state.sessionIdentity;
    const swappedState = (await deserializeSandboxSessionStateEntry(
      client,
      {
        backendId: client.backendId,
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState: swappedEnvelope,
      },
      manifest,
    )) as DockerSandboxSessionState;

    await expect(
      client.canReusePreservedOwnedSession(swappedState),
    ).resolves.toBe(false);
    expect(swappedState).not.toHaveProperty('sessionIdentity');

    await expect(client.resume(swappedState)).rejects.toThrow(
      'Docker sandbox resources are unavailable and no local snapshot could be restored.',
    );
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-2']),
      expect.anything(),
    );
    expect(runCount).toBe(2);

    await firstSession.close();
    await secondSession.close();
  });

  it('reuses a legacy zero-grant container with exact declared bind mounts', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return success('true\nfalse\nfalse\n[]\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const declaredSource = join(rootDir, 'declared');
    await mkdir(declaredSource);
    const session = await client.create(
      new Manifest({
        entries: {
          declared: {
            type: 'mount',
            source: declaredSource,
            mountPath: 'mounted/declared',
            mountStrategy: { type: 'local_bind' },
          },
        },
      }),
    );
    const inspection = inspections.get(session.state.containerId)!;
    delete inspection.labels[dockerSessionIdentityLabel];
    delete inspection.labels[dockerMountAuthorityFingerprintLabel];
    delete session.state.sessionIdentity;

    const resumed = await client.resume(session.state);

    expect(resumed.state.containerId).toBe('container-1');
    expect(runCount).toBe(1);
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );

    await resumed.close();
  });

  it('rejects a container that lost its current session identity label', async () => {
    let runCount = 0;
    let workspaceSource = '';
    const declaredSource = join(rootDir, 'declared');
    await mkdir(declaredSource);
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          return success(`container-${runCount}\n`);
        }
        if (args[0] === 'inspect') {
          if (args[4] === '{{json .Config.Labels}}') {
            return success(JSON.stringify({ 'openai-agents-sandbox': 'true' }));
          }
          if (args[4] === '{{json .Mounts}}') {
            return success(
              JSON.stringify([
                {
                  Type: 'bind',
                  Source: workspaceSource,
                  Destination: '/workspace',
                  RW: true,
                },
                {
                  Type: 'bind',
                  Source: declaredSource,
                  Destination: '/workspace/mounted/declared',
                  RW: false,
                },
              ]),
            );
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          declared: {
            type: 'mount',
            source: declaredSource,
            mountPath: 'mounted/declared',
            mountStrategy: { type: 'local_bind' },
          },
        },
      }),
    );
    workspaceSource = session.state.workspaceRootPath;

    await expect(client.resume(session.state)).rejects.toThrow(
      'Docker sandbox container identity could not be verified',
    );
    expect(runCount).toBe(1);
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );

    await session.close();
  });

  it('restarts an identity-verified container without a mount fingerprint', async () => {
    let runCount = 0;
    let workspaceSource = '';
    const undeclaredSource = join(rootDir, 'undeclared');
    await mkdir(undeclaredSource);
    const labelsByContainer = new Map<string, Record<string, string>>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          labelsByContainer.set(containerId, dockerRunLabels(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          if (args[4] === '{{json .Config.Labels}}') {
            return success(
              JSON.stringify(labelsByContainer.get(args[5]!) ?? {}),
            );
          }
          if (args[4] === '{{json .Mounts}}') {
            return success(
              JSON.stringify([
                {
                  Type: 'bind',
                  Source: workspaceSource,
                  Destination: '/workspace',
                  RW: true,
                },
                {
                  Type: 'bind',
                  Source: undeclaredSource,
                  Destination: '/mnt/undeclared',
                  RW: true,
                },
              ]),
            );
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());
    workspaceSource = session.state.workspaceRootPath;
    delete labelsByContainer.get(session.state.containerId)?.[
      dockerMountAuthorityFingerprintLabel
    ];
    expect(
      labelsByContainer.get(session.state.containerId)?.[
        dockerSessionIdentityLabel
      ],
    ).toBe(session.state.sessionIdentity);

    const resumed = await client.resume(session.state);

    expect(resumed.state.containerId).toBe('container-2');
    expect(runCount).toBe(2);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );
  });

  it('restarts when persisted state omits a manifest bind mount', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const declaredSource = join(rootDir, 'declared');
    await mkdir(declaredSource);
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          declared: {
            type: 'mount',
            source: declaredSource,
            mountPath: 'mounted/declared',
            mountStrategy: { type: 'local_bind' },
          },
        },
      }),
    );

    const unchanged = await client.resume(session.state);
    const resumed = await client.resume({
      ...unchanged.state,
      manifest: new Manifest(),
    });

    expect(unchanged.state.containerId).toBe('container-1');
    expect(resumed.state.containerId).toBe('container-2');
    expect(runCount).toBe(2);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );
    const secondRunArgs = processMocks.runSandboxProcess.mock.calls.filter(
      ([, args]) => args[0] === 'run',
    )[1]?.[1];
    expect(secondRunArgs).not.toContain(
      `type=bind,source=${await realpath(declaredSource)},target=/workspace/mounted/declared,readonly`,
    );
  });

  it('restarts when a path-granted session changes a non-bind mount', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm' || args[0] === 'volume') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const sharedPath = join(rootDir, 'shared-data');
    await mkdir(sharedPath);
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          logs: {
            type: 's3_mount',
            bucket: 'agent-logs',
            mountPath: '/mnt/logs',
            mountStrategy: dockerVolumeMountStrategy({
              driver: 'rclone',
            }),
          },
        },
        extraPathGrants: [{ path: sharedPath, readOnly: true }],
      }),
    );

    const resumed = await client.resume({
      ...session.state,
      manifest: new Manifest({
        extraPathGrants: [{ path: sharedPath, readOnly: true }],
      }),
    });

    expect(resumed.state.containerId).toBe('container-2');
    expect(runCount).toBe(2);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );
  });

  it('restarts a running container when path grant mount policy changes', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const sharedPath = join(rootDir, 'shared-data');
    await mkdir(sharedPath, { recursive: true });
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: sharedPath,
            readOnly: false,
          },
        ],
      }),
    );
    const reboundState = rebindPersistedPathGrants(
      session.state,
      new Manifest({
        extraPathGrants: [
          {
            path: sharedPath,
            readOnly: true,
          },
        ],
      }),
    );

    const resumed = await client.resume(reboundState);
    const resumedAgain = await client.resume(resumed.state);

    expect(resumed.state.containerId).toBe('container-2');
    expect(resumedAgain.state.containerId).toBe('container-2');
    expect(runCount).toBe(2);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );
  });

  it('restarts when persisted state omits a container-mounted path grant', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const retainedPath = join(rootDir, 'retained-data');
    const omittedPath = join(rootDir, 'omitted-data');
    await mkdir(retainedPath, { recursive: true });
    await mkdir(omittedPath, { recursive: true });
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          { path: retainedPath, readOnly: true },
          { path: omittedPath, readOnly: true },
        ],
      }),
    );

    const resumed = await client.resume({
      ...session.state,
      manifest: new Manifest({
        extraPathGrants: [{ path: retainedPath, readOnly: true }],
      }),
    });

    expect(resumed.state.containerId).toBe('container-2');
    expect(runCount).toBe(2);
    const secondRunArgs = processMocks.runSandboxProcess.mock.calls.filter(
      ([, args]) => args[0] === 'run',
    )[1]?.[1];
    const resolvedRetainedPath = await realpath(retainedPath);
    const resolvedOmittedPath = await realpath(omittedPath);
    expect(secondRunArgs).toEqual(
      expect.arrayContaining([
        '--mount',
        `type=bind,source=${resolvedRetainedPath},target=${retainedPath},readonly`,
      ]),
    );
    expect(secondRunArgs).not.toContain(
      `type=bind,source=${resolvedOmittedPath},target=${omittedPath},readonly`,
    );
  });

  it('restarts a running container before using rebound path grants', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const originalHostPath = join(rootDir, 'original-source');
    const reboundHostPath = join(rootDir, 'rebound-source');
    await mkdir(originalHostPath);
    await mkdir(reboundHostPath);
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: originalHostPath,
            readOnly: false,
          },
        ],
      }),
    );

    const resumed = await client.resume({
      ...session.state,
      manifest: new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: reboundHostPath,
            readOnly: true,
          },
        ],
      }),
    });

    expect(resumed.state.containerId).toBe('container-2');
    await expect(
      client.canReusePreservedOwnedSession({
        ...session.state,
        manifest: new Manifest({
          extraPathGrants: [
            {
              path: '/mnt/shared-data',
              hostPath: reboundHostPath,
              readOnly: true,
            },
          ],
        }),
      }),
    ).resolves.toBe(false);
    const calls = processMocks.runSandboxProcess.mock.calls;
    const removeIndex = calls.findIndex(
      ([, args]) => args[0] === 'rm' && args[2] === 'container-1',
    );
    const secondRunIndex = calls.findIndex(
      ([, args], index) => index > removeIndex && args[0] === 'run',
    );
    expect(removeIndex).toBeGreaterThanOrEqual(0);
    expect(secondRunIndex).toBeGreaterThan(removeIndex);
    const resolvedReboundHostPath = await realpath(reboundHostPath);
    expect(calls[secondRunIndex]?.[1]).toEqual(
      expect.arrayContaining([
        '--mount',
        `type=bind,source=${resolvedReboundHostPath},target=/mnt/shared-data,readonly`,
      ]),
    );
  });

  it('restarts when a path grant host symlink is retargeted', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const firstSource = join(rootDir, 'first-source');
    const secondSource = join(rootDir, 'second-source');
    const hostPath = join(rootDir, 'current-source');
    await mkdir(firstSource);
    await mkdir(secondSource);
    await symlink(firstSource, hostPath);
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath,
            readOnly: true,
          },
        ],
      }),
    );
    await unlink(hostPath);
    await symlink(secondSource, hostPath);

    const resumed = await client.resume(session.state);

    expect(resumed.state.containerId).toBe('container-2');
    expect(runCount).toBe(2);
    const secondRunArgs = processMocks.runSandboxProcess.mock.calls.filter(
      ([, args]) => args[0] === 'run',
    )[1]?.[1];
    expect(secondRunArgs).toEqual(
      expect.arrayContaining([
        '--mount',
        `type=bind,source=${await realpath(secondSource)},target=/mnt/shared-data,readonly`,
      ]),
    );
    expect(secondRunArgs).not.toContain(
      `type=bind,source=${await realpath(firstSource)},target=/mnt/shared-data,readonly`,
    );
  });

  it('restarts when a path grant source is replaced at the same real path', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const sharedPath = join(rootDir, 'shared-data');
    const previousSharedPath = join(rootDir, 'previous-shared-data');
    await mkdir(sharedPath);
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: sharedPath,
            readOnly: true,
          },
        ],
      }),
    );
    await rename(sharedPath, previousSharedPath);
    await mkdir(sharedPath);

    const resumed = await client.resume(session.state);

    expect(resumed.state.containerId).toBe('container-2');
    expect(runCount).toBe(2);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );
  });

  it('declines live reuse when a path grant source disappears', async () => {
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          inspections.set('container-1', dockerRunInspection(args));
          return success('container-1\n');
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const sharedPath = join(rootDir, 'shared-data');
    await mkdir(sharedPath);
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: sharedPath,
            readOnly: true,
          },
        ],
      }),
    );
    await rm(sharedPath, { recursive: true });

    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(false);

    await session.close();
  });

  it('restarts when a path grant source changes during container inspection', async () => {
    let runCount = 0;
    let sourceReplaced = false;
    const inspections = new Map<string, DockerContainerInspection>();
    const sharedPath = join(rootDir, 'shared-data');
    const previousSharedPath = join(rootDir, 'previous-shared-data');
    await mkdir(sharedPath);
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          if (args[4] === '{{json .Config.Labels}}') {
            if (!sourceReplaced) {
              sourceReplaced = true;
              await rename(sharedPath, previousSharedPath);
              await mkdir(sharedPath);
            }
          }
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: sharedPath,
            readOnly: true,
          },
        ],
      }),
    );

    const resumed = await client.resume(session.state);

    expect(resumed.state.containerId).toBe('container-2');
    expect(runCount).toBe(2);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );
  });

  it('rejects foreign host paths before checking Docker or creating a workspace', async () => {
    const foreignHostPath = process.platform === 'win32' ? '/data' : 'C:\\data';
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          extraPathGrants: [
            {
              path: '/mnt/shared-data',
              hostPath: foreignHostPath,
              readOnly: true,
            },
          ],
        }),
      ),
    ).rejects.toThrow(/hostPath must (?:be absolute|be drive-qualified)/i);

    expect(processMocks.runSandboxProcess).not.toHaveBeenCalled();
    await expect(readdir(rootDir)).resolves.toEqual([]);
  });

  it('rejects direct resume when native host paths need trusted rebinding', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: new NoopSnapshotSpec(),
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: rootDir,
            readOnly: true,
          },
        ],
      }),
    );

    const serialized = JSON.parse(
      JSON.stringify(await client.serializeSessionState(session.state)),
    ) as Record<string, unknown>;
    const deserialized = await client.deserializeSessionState(serialized);

    expect(serialized.__openaiAgentsRedactedHostPathGrantPaths).toEqual([
      '/mnt/shared-data',
    ]);
    expect(serialized.sessionIdentity).toBe(session.state.sessionIdentity);
    expect(session.state.materializedEntriesFingerprint).toBeDefined();
    expect(serialized).not.toHaveProperty('materializedEntriesFingerprint');
    expect(deserialized.sessionIdentity).toBe(session.state.sessionIdentity);
    expect(deserialized.materializedEntriesFingerprint).toBeUndefined();
    expect(deserialized.manifest.extraPathGrants).toEqual([
      {
        path: '/mnt/shared-data',
        readOnly: true,
      },
    ]);
    await expect(client.resume(deserialized)).rejects.toThrow(
      'Sandbox session state requires trusted hostPath values for these path grants: /mnt/shared-data.',
    );
  });

  it.each([false, true])(
    'requires resume before using newly added path grants in the container (interrupted hydration: %s)',
    async (interrupted) => {
      let paused = false;
      let releases = 0;
      let runCount = 0;
      const inspections = new Map<string, DockerContainerInspection>();
      processMocks.runSandboxProcess.mockImplementation(
        async (_command: string, args: string[]) => {
          if (args[0] === 'version') {
            return success('Docker version test');
          }
          if (args[0] === 'run') {
            runCount += 1;
            const containerId = `container-${runCount}`;
            inspections.set(containerId, dockerRunInspection(args));
            return success(`${containerId}\n`);
          }
          if (args[0] === 'inspect') {
            const inspection = dockerInspectionResult(inspections, args);
            if (inspection) {
              return inspection;
            }
            return paused
              ? success('true\ntrue\nfalse\nnull\n')
              : runningContainer();
          }
          if (args[0] === 'pause') {
            paused = true;
            return success();
          }
          if (args[0] === 'unpause') {
            releases++;
            return failure('unpause failed');
          }
          if (args[0] === 'rm') {
            return success();
          }
          return failure('unexpected docker command');
        },
      );
      const client = new DockerSandboxClient({
        workspaceBaseDir: rootDir,
      });
      const session = await client.create(new Manifest());

      await session.applyManifest(
        new Manifest({
          extraPathGrants: [{ path: rootDir }],
        }),
      );

      await expect(session.pathExists(rootDir)).rejects.toThrow(/not mounted/);
      await expect(
        session.execCommand({
          cmd: 'pwd',
          workdir: rootDir,
        }),
      ).rejects.toThrow();
      expect(childProcessMocks.spawn).not.toHaveBeenCalled();

      if (interrupted) {
        const archive = JSON.stringify({
          version: 1,
          directories: [],
          files: [
            { path: 'note', data: Buffer.from('restored').toString('base64') },
          ],
        });
        await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
          /unpause/,
        );
      }
      const resumed = await client.resume(session.state);
      if (interrupted) {
        expect(releases).toBe(1);
        expect(
          await readFile(join(resumed.state.workspaceRootPath, 'note'), 'utf8'),
        ).toBe('restored');
        expect(await readdir(rootDir)).toEqual([
          basename(resumed.state.workspaceRootPath),
        ]);
      }

      expect(resumed.state.containerId).toBe('container-2');
      expect(runCount).toBe(2);
      const secondRunCall = processMocks.runSandboxProcess.mock.calls.filter(
        ([, args]) => args[0] === 'run',
      )[1];
      const resolvedRootDir = await realpath(rootDir);
      expect(secondRunCall?.[1]).toEqual(
        expect.arrayContaining([
          '--mount',
          `type=bind,source=${resolvedRootDir},target=${rootDir}`,
        ]),
      );
    },
  );

  it('isolates repeated Docker resumes and keeps a stale close away from the new workspace', async () => {
    let starts = 0;
    let finishStart!: (result: SandboxProcessResult) => void;
    const restarting = new Promise<SandboxProcessResult>((resolve) => {
      finishStart = resolve;
    });
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'run') {
          starts++;
          return starts === 2 ? restarting : success(`container-${starts}\n`);
        }
        if (args[0] === 'inspect') return success('false\n');
        return success();
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: new NoopSnapshotSpec(),
    });
    const original = await client.create(
      new Manifest({
        entries: { 'note.txt': { type: 'file', content: 'retained' } },
      }),
    );
    const originalRoot = original.state.workspaceRootPath;
    if (process.platform === 'darwin') {
      let parent = await realpath(originalRoot);
      while (Buffer.byteLength(parent) < 800)
        parent = join(parent, 'd'.repeat(100));
      await mkdir(parent, { recursive: true });
      await writeFile(
        join(parent, 'f'.repeat(1022 - Buffer.byteLength(parent))),
        'deep',
      );
    }
    const saved = await client.serializeSessionState(original.state);
    const other = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const resume = async (owner: DockerSandboxClient) =>
      owner.resume(await owner.deserializeSessionState(saved));
    const pending = resume(client);
    await vi.waitFor(() => expect(starts).toBe(2));
    // Neither the new bind source nor its lock can require longer host paths.
    const siblings = await readdir(rootDir);
    const lock = siblings.find((name) => name.startsWith('.lock-'));
    try {
      expect(lock).toBeDefined();
      for (const marker of await readdir(join(rootDir, lock!))) {
        expect(
          Buffer.byteLength(join(rootDir, lock!, marker)),
        ).toBeLessThanOrEqual(Buffer.byteLength(originalRoot));
      }
      await expect(resume(other)).rejects.toThrow(/workspace|snapshot/);
    } finally {
      finishStart(success('container-2\n'));
    }
    const current = await pending;
    expect(current.state.workspaceRootPath).not.toBe(
      original.state.workspaceRootPath,
    );
    const runs = processMocks.runSandboxProcess.mock.calls.filter(
      ([, args]) => args[0] === 'run',
    );
    expect(runs[1]?.[1]).toContain(
      `${await realpath(current.state.workspaceRootPath)}:/workspace`,
    );
    await expect(resume(other)).rejects.toThrow(/workspace|snapshot/);
    expect(starts).toBe(2);
    await original.close();
    const note = join(current.state.workspaceRootPath, 'note.txt');
    expect(await readFile(note, 'utf8')).toBe('retained');
    const data = await current.persistWorkspace();
    for (const sibling of siblings) {
      expect(Buffer.byteLength(join(rootDir, sibling))).toBeLessThanOrEqual(
        Buffer.byteLength(originalRoot),
      );
    }
    await writeFile(note, 'changed');
    let release!: (result: SandboxProcessResult) => void;
    const unpause = new Promise<SandboxProcessResult>((resolve) => {
      release = resolve;
    });
    processMocks.runSandboxProcess
      .mockResolvedValueOnce(success())
      .mockReturnValueOnce(unpause);
    const restoring = current.hydrateWorkspace(data);
    await vi.waitFor(() =>
      expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
        'docker',
        ['unpause', '--', 'container-2'],
        expect.anything(),
      ),
    );
    try {
      await expect(other.resume({ ...current.state })).rejects.toThrow(
        /workspace is busy/,
      );
      await expect(current.close()).rejects.toThrow(/workspace is busy/);
      expect(starts).toBe(2);
    } finally {
      release(success());
      await restoring;
    }
    expect(await readFile(note, 'utf8')).toBe('retained');
    await current.close();
  });

  it('keeps a replacement isolated when the Docker start reply is lost', async () => {
    let starts = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'inspect') return success('false\n');
        if (args[0] === 'run') {
          starts++;
          if (starts === 2) return failure('connection closed');
          return success(`container-${starts}\n`);
        }
        return success();
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: new NoopSnapshotSpec(),
    });
    const original = await client.create(new Manifest());
    const saved = await client.serializeSessionState(original.state);
    await writeFile(join(original.state.workspaceRootPath, 'note'), 'retained');
    const resume = async () =>
      client.resume(await client.deserializeSessionState(saved));
    const error = await resume().catch((error) => error);
    expect(error).toMatchObject({
      details: { recoveryDirectory: expect.any(String) },
    });
    await expect(resume()).rejects.toThrow(/snapshot/);
    await original.close();
    expect(starts).toBe(2);
    expect(
      await readFile(
        join(rootDir, error.details.recoveryDirectory, 'note'),
        'utf8',
      ),
    ).toBe('retained');
  });

  it('does not let a delayed close remove a workspace returned after confirmed cleanup', async () => {
    let starts = 0;
    let failProvision!: (result: SandboxProcessResult) => void;
    let finishClose!: (result: SandboxProcessResult) => void;
    const provisioning = new Promise<SandboxProcessResult>((resolve) => {
      failProvision = resolve;
    });
    const closing = new Promise<SandboxProcessResult>((resolve) => {
      finishClose = resolve;
    });
    let closingOld = false;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'inspect') return success('false\n');
        if (args[0] === 'run') return success(`container-${++starts}\n`);
        if (args[0] === 'exec' && args[3] === 'container-2')
          return provisioning;
        if (args[0] === 'rm') {
          if (args[2] === 'container-1' && starts === 2) {
            closingOld = true;
            return closing;
          }
          return success(`${args[2]}\n`);
        }
        return success();
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: new NoopSnapshotSpec(),
    });
    const original = await client.create(
      new Manifest({ users: [{ name: 'test-user' }] }),
    );
    const file = join(original.state.workspaceRootPath, 'note');
    await writeFile(file, 'retained');
    const saved = await client.serializeSessionState(original.state);
    const resume = async () =>
      client.resume(await client.deserializeSessionState(saved));
    const pending = resume();
    await vi.waitFor(() => expect(starts).toBe(2));
    const close = original.close();
    await vi.waitFor(() => expect(closingOld).toBe(true));
    failProvision(failure('failed to provision'));
    await expect(pending).rejects.toThrow(/provision/);
    finishClose(success());
    await close;
    expect(await readFile(file, 'utf8')).toBe('retained');
    const restored = await resume();
    expect(
      await readFile(join(restored.state.workspaceRootPath, 'note'), 'utf8'),
    ).toBe('retained');
    await restored.close();
    expect(await readdir(rootDir)).toEqual([]);
  });

  it('requires a single confirmed predecessor removal to reuse a borrowed workspace', async () => {
    let removed = false;
    let starts = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'inspect') return success('false\n');
        if (args[0] === 'rm' && args[2] === 'old') {
          // Docker rm -f also exits zero for an already missing container.
          if (removed) return success();
          removed = true;
          return success('old\n');
        }
        if (args[0] === 'run') return success(`container-${++starts}\n`);
        return success();
      },
    );
    const state = {
      manifest: new Manifest(),
      workspaceRootPath: await mkdtemp(join(rootDir, 'borrowed-')),
      workspaceRootOwned: false,
      environment: {},
      snapshotSpec: null,
      snapshot: null,
      image: 'test:image',
      containerId: 'old',
    };
    const store = {
      save: vi.fn(),
      load: vi
        .fn()
        .mockRejectedValueOnce(new Error('checkpoint unavailable'))
        .mockResolvedValueOnce({
          data: Buffer.from(
            JSON.stringify({ version: 1, directories: [], files: [] }),
          ),
        }),
    };
    const resume = () =>
      new DockerSandboxClient().resume({
        ...state,
        snapshotSpec: { type: 'remote', store },
        snapshot: { type: 'remote', id: 'checkpoint' },
      });
    await expect(resume()).rejects.toThrow('checkpoint unavailable');
    expect(removed).toBe(false);
    const current = await resume();
    expect(current.state.workspaceRootPath).toBe(state.workspaceRootPath);
    const file = join(state.workspaceRootPath, 'current.txt');
    await writeFile(file, 'retained');
    const other = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    await expect(other.resume({ ...state })).rejects.toThrow(
      /workspace|snapshot/,
    );
    expect(starts).toBe(1);
    const snapshot = await mkdtemp(join(rootDir, 'saved-'));
    await writeFile(join(snapshot, 'saved.txt'), 'independent');
    const fresh = await other.resume({
      ...state,
      snapshot: { type: 'local', id: 'copy', path: snapshot },
    });
    expect(fresh.state.workspaceRootPath).not.toBe(state.workspaceRootPath);
    expect(
      await readFile(join(fresh.state.workspaceRootPath, 'saved.txt'), 'utf8'),
    ).toBe('independent');
    await fresh.close();
    expect(await readFile(file, 'utf8')).toBe('retained');
    await current.close();
  });

  it('recovers only confirmed Docker hydration pauses under the workspace lock', async () => {
    const inspections = new Map<string, DockerContainerInspection>();
    let paused = false;
    let failRelease = false;
    let releases = 0;
    const saved = join(rootDir, 'interrupted');
    let capture = false;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'run') {
          inspections.set('active', dockerRunInspection(args));
          return success('active');
        }
        if (args[0] === 'inspect') {
          return (
            dockerInspectionResult(inspections, args) ??
            (paused && args[4]?.includes('.State.Paused')
              ? success('true\ntrue\nfalse\nnull\n')
              : runningContainer())
          );
        }
        if (args[0] === 'pause') {
          if (paused) return failure('already paused');
          paused = true;
        }
        if (args[0] === 'unpause') {
          releases++;
          if (capture) {
            // Save the on-disk state immediately before a worker could exit.
            for (const name of await readdir(rootDir)) {
              if (name.startsWith('.')) {
                await cp(join(rootDir, name), join(saved, name), {
                  recursive: true,
                });
              }
            }
          }
          if (failRelease) return failure('unpause failed');
          paused = false;
        }
        return success();
      },
    );
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create();
    const resume = () =>
      new DockerSandboxClient({ workspaceBaseDir: rootDir }).resume({
        ...session.state,
      });
    const archive = JSON.stringify({ version: 1, directories: [], files: [] });
    paused = true;
    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(/pause/);
    await expect(
      client.canReusePreservedOwnedSession(session.state),
    ).resolves.toBe(false);
    await expect(resume()).rejects.toThrow(/paused/);
    expect(releases).toBe(0);

    paused = false;
    failRelease = true;
    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(/unpause/);
    const inspection = inspections.get('active')!;
    const mounts = inspection.mounts;
    inspection.mounts = [];
    await expect(resume()).rejects.toThrow(/identity/);
    expect(releases).toBe(1);
    inspection.mounts = mounts;
    await expect(resume()).rejects.toThrow(/unpause/);
    expect(releases).toBe(2);
    failRelease = false;
    const resumed = await resume();
    expect(paused).toBe(false);
    expect(resumed.state.containerId).toBe('active');
    capture = true;
    await resumed.hydrateWorkspace(archive);
    capture = false;
    expect(releases).toBe(4);

    paused = true;
    for (const name of await readdir(saved)) {
      await cp(join(saved, name), join(rootDir, name), { recursive: true });
    }
    await expect(resume()).rejects.toThrow(/workspace is busy/);
    expect(releases).toBe(4);
    const signal = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw Object.assign(new Error('worker exited'), { code: 'ESRCH' });
    });
    const recovered = await resume();
    signal.mockRestore();
    expect(paused).toBe(false);
    expect(releases).toBe(5);
    expect(recovered.state.containerId).toBe('active');
    paused = true;
    await expect(resume()).rejects.toThrow(/paused/);
    expect(releases).toBe(5);
    await recovered.close();
    expect(await readdir(rootDir)).toEqual(['interrupted']);
  });

  it('recovers a dead worker lock for explicit resume and close only after confirming exit', async () => {
    const workspaceRootPath = await mkdtemp(join(rootDir, 'workspace-'));
    const note = join(workspaceRootPath, 'note.txt');
    await writeFile(note, 'retained');
    const saved = join(rootDir, 'saved-lock');
    let lock!: string;
    let starts = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'inspect') {
          if (!lock) {
            // Replay a published lock as if the worker exited without cleanup.
            const sibling = (await readdir(rootDir)).find(
              (name) => join(rootDir, name) !== workspaceRootPath,
            );
            lock = join(rootDir, sibling!);
            await cp(lock, saved, { recursive: true });
          }
          return success('false\n');
        }
        if (args[0] === 'rm') return success(`${args[2]}\n`);
        if (args[0] === 'run') return success(`container-${++starts}\n`);
        return success();
      },
    );
    const client = new DockerSandboxClient({ workspaceBaseDir: rootDir });
    const first = await client.resume({
      manifest: new Manifest(),
      workspaceRootPath,
      workspaceRootOwned: false,
      environment: {},
      snapshotSpec: null,
      snapshot: null,
      image: 'test:image',
      containerId: 'old',
    });
    const resume = () => client.resume({ ...first.state });
    await cp(saved, lock, { recursive: true });
    const signal = vi.spyOn(process, 'kill');
    const ownerError = (code: string) => {
      signal.mockImplementationOnce(() => {
        throw Object.assign(new Error(code), { code });
      });
    };
    try {
      ownerError('EPERM');
      await expect(resume()).rejects.toThrow(/workspace is busy/);
      expect(starts).toBe(1);
      ownerError('ESRCH');
      const next = await resume();
      expect(starts).toBe(2);
      expect(next.state.workspaceRootPath).toBe(workspaceRootPath);
      await cp(saved, lock, { recursive: true });
      ownerError('ESRCH');
      await next.close();
      expect(signal.mock.calls).toEqual(Array(3).fill([process.pid, 0]));
      expect((await readdir(rootDir)).sort()).toEqual([
        'saved-lock',
        basename(workspaceRootPath),
      ]);
      await expect(stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(note, 'utf8')).toBe('retained');
    } finally {
      signal.mockRestore();
    }
  });

  it('starts a new container when resumed container state is stopped', async () => {
    const workspaceRootPath = await mkdtemp(join(rootDir, 'workspace-'));
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'inspect') {
          return success('false\n');
        }
        if (args[0] === 'run') {
          return success('container-restarted\n');
        }
        if (args[0] === 'rm') {
          return success('container-stopped\n');
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      image: 'custom:image',
    });

    const session = await client.resume({
      manifest: new Manifest(),
      workspaceRootPath,
      workspaceRootOwned: false,
      environment: {},
      snapshotSpec: null,
      snapshot: null,
      image: 'custom:image',
      containerId: 'container-stopped',
      labels: { team: 'platform' },
    });

    expect(session.fileIOBackend).toBe('docker');
    expect(session.state.containerId).toBe('container-restarted');
    expect(session.state.labels).toEqual({ team: 'platform' });
    const runArgs = processMocks.runSandboxProcess.mock.calls.find(
      ([, args]) => args[0] === 'run',
    )?.[1];
    expect(dockerRunLabels(runArgs ?? [])).toMatchObject({ team: 'platform' });
    for (const flag of [
      '--cap-add',
      '--device',
      '--security-opt',
      '--privileged',
    ]) {
      expect(runArgs).not.toContain(flag);
    }
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      [
        'inspect',
        '--type',
        'container',
        '--format',
        '{{.State.Running}}{{if .State.Running}}\n{{.State.Paused}}\n{{json .HostConfig.Privileged}}\n{{json .HostConfig.CapAdd}}{{end}}',
        'container-stopped',
      ],
      { timeoutMs: 10_000 },
    );
  });

  it('cleans up superseded local snapshots during serialization', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'hello docker\n',
          },
        },
      }),
    );
    const hostSecretPath = join(rootDir, 'host-secret.txt');
    await writeFile(hostSecretPath, 'host secret\n', 'utf8');
    await symlink(
      hostSecretPath,
      join(session.state.workspaceRootPath, 'link'),
    );

    const firstSerialized = await client.serializeSessionState(session.state);
    const firstSnapshot = firstSerialized.snapshot as {
      type: 'local';
      path: string;
    };
    const secondSerialized = await client.serializeSessionState(session.state);
    const secondSnapshot = secondSerialized.snapshot as {
      type: 'local';
      path: string;
    };

    expect(secondSnapshot.path).not.toBe(firstSnapshot.path);
    await expect(stat(firstSnapshot.path)).rejects.toThrow();
    await expect(
      stat(join(secondSnapshot.path, 'notes.txt')),
    ).resolves.toBeTruthy();
    await expect(lstat(join(secondSnapshot.path, 'link'))).rejects.toThrow();
    await expect(
      readFile(join(secondSnapshot.path, 'link'), 'utf8'),
    ).rejects.toThrow();
  });

  it('excludes legacy blobfuse cache and config directories from Docker snapshots', async () => {
    const client = new DockerSandboxClient({
      snapshot: { type: 'local', baseDir: rootDir },
    });
    const state: DockerSandboxSessionState = {
      containerId: 'legacy',
      workspaceRootOwned: false,
      workspaceRootPath: await mkdtemp(join(rootDir, 'workspace-')),
      image: 'test:image',
      environment: {},
      manifest: new Manifest({
        entries: {
          azure: {
            type: 'azure_blob_mount',
            account: 'account-name',
            container: 'container-name',
            accountKey: 'account-key',
            mountStrategy: inContainerMountStrategy({
              pattern: {
                type: 'fuse',
                cachePath: 'cache/blobfuse',
              },
            }),
          },
        },
      }).withInContainerMountCredentialExposureAcknowledged('azure'),
    };
    await mkdir(join(state.workspaceRootPath, '.sandbox-blobfuse-config'), {
      recursive: true,
    });
    await writeFile(
      join(state.workspaceRootPath, '.sandbox-blobfuse-config', 'secret.yaml'),
      'account-key: secret\n',
      'utf8',
    );
    await mkdir(join(state.workspaceRootPath, '.sandbox-blobfuse-cache'), {
      recursive: true,
    });
    await writeFile(
      join(state.workspaceRootPath, '.sandbox-blobfuse-cache', 'data'),
      'cache\n',
      'utf8',
    );
    await mkdir(join(state.workspaceRootPath, 'cache', 'blobfuse'), {
      recursive: true,
    });
    await writeFile(
      join(state.workspaceRootPath, 'cache', 'blobfuse', 'data'),
      'custom cache\n',
      'utf8',
    );

    const serialized = await client.serializeSessionState(state);
    const snapshot = serialized.snapshot as {
      type: 'local';
      path: string;
    };

    await expect(
      stat(join(snapshot.path, '.sandbox-blobfuse-config')),
    ).rejects.toThrow();
    await expect(
      stat(join(snapshot.path, '.sandbox-blobfuse-cache')),
    ).rejects.toThrow();
    await expect(
      stat(join(snapshot.path, 'cache', 'blobfuse')),
    ).rejects.toThrow();
  });

  it('restores untrusted running RunState without touching its live resources', async () => {
    let runCount = 0;
    let resolvedSecret = 'initial-secret';
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      image: 'client:image',
      exposedPorts: [3000],
      labels: { source: 'constructor' },
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const session = await client.create(
      new Manifest({
        environment: {
          SECRET_ENV: {
            value: '',
            resolve: () => resolvedSecret,
            ephemeral: true,
          },
        },
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'snapshot\n',
          },
        },
      }),
    );

    const serialized = await client.serializeSessionState(session.state);
    serialized.image = 'untrusted:image';
    serialized.environment = {
      SECRET_ENV: 'stale-secret',
      UNTRUSTED_ENV: 'untrusted-value',
    };
    serialized.defaultUser = 'root';
    serialized.configuredExposedPorts = [9999];
    serialized.labels = { source: 'untrusted-state' };
    expect(serialized.snapshotFingerprint).toEqual(expect.any(String));
    expect(serialized.snapshotFingerprintVersion).toBe(
      'workspace_tree_sha256_v1',
    );

    await writeFile(
      join(session.state.workspaceRootPath, 'notes.txt'),
      'drifted\n',
      'utf8',
    );
    resolvedSecret = 'refreshed-secret';

    const persistedState = (await deserializeSandboxSessionStateEntry(
      client,
      {
        backendId: client.backendId,
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState: toSessionStateEnvelope(
          client.backendId,
          session.state,
          serialized,
        ),
      },
      session.state.manifest,
      {
        clientOptions: {
          image: 'run:image',
          exposedPorts: [4000],
          labels: { source: 'trusted-run' },
          workspaceBaseDir: rootDir,
        },
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      },
    )) as DockerSandboxSessionState;

    const restored = await client.resume(persistedState);

    expect(restored.state.containerId).toBe('container-2');
    expect(restored.state.workspaceRootPath).not.toBe(
      session.state.workspaceRootPath,
    );
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );
    expect(
      processMocks.runSandboxProcess.mock.calls.some(
        ([, args]) => args[0] === 'inspect',
      ),
    ).toBe(false);
    expect(restored.state.image).toBe('run:image');
    expect(restored.state.environment).toEqual({
      SECRET_ENV: 'refreshed-secret',
    });
    expect(restored.state.defaultUser).not.toBe('root');
    expect(restored.state.configuredExposedPorts).toEqual([4000]);
    expect(restored.state.labels).toEqual({ source: 'trusted-run' });
    const restoredRunArgs = processMocks.runSandboxProcess.mock.calls.filter(
      ([, args]) => args[0] === 'run',
    )[1]?.[1];
    expect(restoredRunArgs).toEqual(
      expect.arrayContaining([
        '-e',
        'SECRET_ENV=refreshed-secret',
        '-p',
        '127.0.0.1::4000',
        'run:image',
      ]),
    );
    expect(restoredRunArgs).not.toContain('stale-secret');
    expect(restoredRunArgs).not.toContain('UNTRUSTED_ENV=untrusted-value');
    expect(restoredRunArgs).not.toContain('127.0.0.1::9999');
    expect(restoredRunArgs).not.toContain('untrusted:image');
    expect(dockerRunLabels(restoredRunArgs ?? [])).toMatchObject({
      source: 'trusted-run',
    });
    expect(dockerRunLabels(restoredRunArgs ?? [])).not.toMatchObject({
      source: 'untrusted-state',
    });
    await expect(
      readFile(join(session.state.workspaceRootPath, 'notes.txt'), 'utf8'),
    ).resolves.toBe('drifted\n');
    await expect(
      readFile(join(restored.state.workspaceRootPath, 'notes.txt'), 'utf8'),
    ).resolves.toBe('snapshot\n');

    await restored.close();
    await session.close();
  });

  it('recreates Docker RunState with trusted network isolation', async () => {
    let runCount = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          return success(`container-${runCount}\n`);
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const manifest = new Manifest({
      entries: {
        'notes.txt': {
          type: 'file',
          content: 'snapshot\n',
        },
      },
    });
    const session = await client.create(manifest);
    const serialized = await client.serializeSessionState(session.state);
    delete serialized.networkMode;

    const persistedState = (await deserializeSandboxSessionStateEntry(
      client,
      {
        backendId: client.backendId,
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState: toSessionStateEnvelope(
          client.backendId,
          session.state,
          serialized,
        ),
      },
      manifest,
      {
        clientOptions: {
          networkMode: 'none',
          workspaceBaseDir: rootDir,
        },
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      },
    )) as DockerSandboxSessionState;

    expect(persistedState.networkMode).toBeUndefined();
    const restored = await client.resume(persistedState);
    const runCalls = processMocks.runSandboxProcess.mock.calls.filter(
      ([, args]) => args[0] === 'run',
    );

    expect(restored.state.networkMode).toBe('none');
    expect(runCalls[0]?.[1]).not.toContain('--network');
    expect(runCalls[1]?.[1]).toEqual(
      expect.arrayContaining(['--network', 'none']),
    );
    expect(
      processMocks.runSandboxProcess.mock.calls.some(
        ([, args]) => args[0] === 'inspect',
      ),
    ).toBe(false);

    await restored.close();
    await session.close();
  });

  it('resolves environment values once while restoring Docker RunState', async () => {
    class DockerSecretReference extends EnvValueReference {
      static readonly type = 'test.docker_run_state_secret_reference';

      constructor(readonly key: string) {
        super({ ephemeral: true });
      }

      override serialize(): Record<string, unknown> {
        return { key: this.key };
      }

      override async resolve(): Promise<string> {
        resolveCount += 1;
        return `credential-${resolveCount}:${this.key}`;
      }
    }

    let runCount = 0;
    let resolveCount = 0;
    let ordinaryResolveCount = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          return success(`container-${runCount}\n`);
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const unregister = registerEnvValueReference(
      DockerSecretReference,
      (payload) => {
        if (typeof payload.key !== 'string') {
          throw new TypeError('Docker secret reference key must be a string.');
        }
        return new DockerSecretReference(payload.key);
      },
    );
    try {
      const client = new DockerSandboxClient({
        workspaceBaseDir: rootDir,
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      });
      const session = await client.create(
        new Manifest({
          environment: {
            TOKEN: new DockerSecretReference('openai-key'),
            ROTATING_TOKEN: async () => {
              ordinaryResolveCount += 1;
              return `rotating-credential-${ordinaryResolveCount}`;
            },
          },
        }),
      );
      const serialized = await client.serializeSessionState(session.state);
      resolveCount = 0;
      ordinaryResolveCount = 0;

      const persistedState = (await deserializeSandboxSessionStateEntry(
        client,
        {
          backendId: client.backendId,
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState: toSessionStateEnvelope(
            client.backendId,
            session.state,
            serialized,
          ),
        },
        session.state.manifest,
      )) as DockerSandboxSessionState;
      expect(resolveCount).toBe(1);
      expect(ordinaryResolveCount).toBe(0);

      const restored = await client.resume(persistedState);

      expect(resolveCount).toBe(1);
      expect(ordinaryResolveCount).toBe(1);
      expect(restored.state.environment).toEqual({
        TOKEN: 'credential-1:openai-key',
        ROTATING_TOKEN: 'rotating-credential-1',
      });
      await restored.close();
      await session.close();
    } finally {
      unregister();
    }
  });

  it('restores untrusted stopped RunState into new Docker resources', async () => {
    let runCount = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          return success(`container-${runCount}\n`);
        }
        if (args[0] === 'inspect') {
          return success('false\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'snapshot\n',
          },
        },
      }),
    );
    const originalWorkspaceRootPath = session.state.workspaceRootPath;
    const serialized = await client.serializeSessionState(session.state);
    const persistedState = (await deserializeSandboxSessionStateEntry(
      client,
      {
        backendId: client.backendId,
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState: toSessionStateEnvelope(
          client.backendId,
          session.state,
          serialized,
        ),
      },
      session.state.manifest,
    )) as DockerSandboxSessionState;

    const restored = await client.resume(persistedState);

    expect(restored.state.containerId).toBe('container-2');
    expect(restored.state.workspaceRootPath).not.toBe(
      originalWorkspaceRootPath,
    );
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );
    expect(
      processMocks.runSandboxProcess.mock.calls.some(
        ([, args]) => args[0] === 'inspect',
      ),
    ).toBe(false);
    await expect(
      readFile(join(restored.state.workspaceRootPath, 'notes.txt'), 'utf8'),
    ).resolves.toBe('snapshot\n');
  });

  it('removes a fresh RunState workspace after confirmed teardown and isolates an unknown start', async () => {
    let failurePhase: 'run' | 'exec' | undefined;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          if (failurePhase === 'run') return failure('connection lost');
          return success(failurePhase ? 'container-2\n' : 'container-1\n');
        }
        if (args[0] === 'exec') {
          return failurePhase === 'exec'
            ? failure('container restore failed')
            : success();
        }
        if (args[0] === 'rm') {
          return success(`${args[2]}\n`);
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const session = await client.create(
      new Manifest({ users: [{ name: 'test-user' }] }),
    );
    const serialized = await client.serializeSessionState(session.state);
    const persistedState = (await deserializeSandboxSessionStateEntry(
      client,
      {
        backendId: client.backendId,
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState: toSessionStateEnvelope(
          client.backendId,
          session.state,
          serialized,
        ),
      },
      session.state.manifest,
    )) as DockerSandboxSessionState;
    const entriesBeforeRestore = (await readdir(rootDir)).sort();
    failurePhase = 'exec';

    await expect(client.resume(persistedState)).rejects.toThrow(
      'container restore failed',
    );

    expect((await readdir(rootDir)).sort()).toEqual(entriesBeforeRestore);
    failurePhase = 'run';
    const failureResult = await client
      .resume(persistedState)
      .catch((error) => error);
    expect(failureResult).toMatchObject({
      details: { recoveryDirectory: expect.any(String) },
    });
    expect(await readdir(rootDir)).toContain(
      failureResult.details.recoveryDirectory,
    );
    await session.close();
  });

  it('does not restore explicit state when container status cannot be inspected', async () => {
    let runCount = 0;
    let failInspection = false;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          return success(`container-${runCount}\n`);
        }
        if (args[0] === 'inspect') {
          return failInspection
            ? failure('permission denied')
            : runningContainer();
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const session = await client.create(new Manifest());
    const serialized = await client.serializeSessionState(session.state);
    const persistedState = await client.deserializeSessionState(serialized);
    failInspection = true;

    await expect(client.resume(persistedState)).rejects.toThrow(
      'Failed to inspect Docker sandbox container. Start a fresh sandbox session instead.',
    );
    expect(runCount).toBe(1);
    expect(processMocks.runSandboxProcess).not.toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['rm', '-f', 'container-1']),
      expect.anything(),
    );

    failInspection = false;
    await session.close();
  });

  it('removes stopped containers and volumes before restarting from an existing workspace', async () => {
    let runCount = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          return success(`container-${runCount}\n`);
        }
        if (args[0] === 'inspect') {
          return success('false\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        if (args[0] === 'volume') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'snapshot\n',
          },
          logs: {
            type: 's3_mount',
            bucket: 'agent-logs',
            mountPath: '/mnt/logs',
            mountStrategy: dockerVolumeMountStrategy({
              driver: 'rclone',
            }),
          },
        },
      }),
    );
    const serialized = await client.serializeSessionState(session.state);
    await writeFile(
      join(session.state.workspaceRootPath, 'notes.txt'),
      'drifted\n',
      'utf8',
    );

    const restored = await client.resume(
      rebindPersistedMountCredentials(
        await client.deserializeSessionState(serialized),
        session.state.manifest,
      ),
    );

    await expect(
      readFile(join(restored.state.workspaceRootPath, 'notes.txt'), 'utf8'),
    ).resolves.toBe('snapshot\n');

    const calls = processMocks.runSandboxProcess.mock.calls;
    const firstRunIndex = calls.findIndex(([, args]) => args[0] === 'run');
    const removeIndex = calls.findIndex(
      ([, args]) => args[0] === 'rm' && args[2] === 'container-1',
    );
    const volumeRemoveIndex = calls.findIndex(
      ([, args]) =>
        args[0] === 'volume' &&
        args[1] === 'rm' &&
        args[2] === '-f' &&
        args[3] === session.state.dockerVolumeNames?.[0],
    );
    const secondRunIndex = calls.findIndex(
      ([, args], index) => index > firstRunIndex && args[0] === 'run',
    );
    expect(removeIndex).toBeGreaterThan(firstRunIndex);
    expect(volumeRemoveIndex).toBeGreaterThan(removeIndex);
    expect(secondRunIndex).toBeGreaterThan(volumeRemoveIndex);
  });

  it('removes a running container only after validating a replacement workspace', async () => {
    let runCount = 0;
    const inspections = new Map<string, DockerContainerInspection>();
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          const containerId = `container-${runCount}`;
          inspections.set(containerId, dockerRunInspection(args));
          return success(`${containerId}\n`);
        }
        if (args[0] === 'inspect') {
          const inspection = dockerInspectionResult(inspections, args);
          if (inspection) {
            return inspection;
          }
          return runningContainer();
        }
        if (args[0] === 'rm' || args[0] === 'volume') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const session = await client.create(
      new Manifest({
        entries: {
          logs: {
            type: 's3_mount',
            bucket: 'agent-logs',
            ephemeral: false,
            mountPath: 'scratch',
            mountStrategy: dockerVolumeMountStrategy({ driver: 'rclone' }),
          },
          'notes.txt': {
            type: 'file',
            content: 'snapshot\n',
          },
        },
      }),
    );
    const serialized = await client.serializeSessionState(session.state);
    const previousWorkspaceRootPath = session.state.workspaceRootPath;

    await rm(previousWorkspaceRootPath, { recursive: true, force: true });

    const restore = async () =>
      client.resume(
        rebindPersistedMountCredentials(
          await client.deserializeSessionState(serialized),
          session.state.manifest,
        ),
      );
    const conflict = join(
      (serialized.snapshot as { path: string }).path,
      'scratch',
    );
    await mkdir(conflict);
    await expect(restore()).rejects.toThrow(/protected/);
    expect(
      processMocks.runSandboxProcess.mock.calls.some(
        ([, args]) =>
          args[0] === 'rm' || (args[0] === 'volume' && args[1] === 'rm'),
      ),
    ).toBe(false);
    await rm(conflict, { recursive: true });

    const restored = await restore();

    expect(restored.state.containerId).toBe('container-2');
    expect(restored.state.workspaceRootPath).not.toBe(
      previousWorkspaceRootPath,
    );
    await expect(
      readFile(join(restored.state.workspaceRootPath, 'notes.txt'), 'utf8'),
    ).resolves.toBe('snapshot\n');

    const calls = processMocks.runSandboxProcess.mock.calls;
    const runIndexes = calls.flatMap(([, args], index) =>
      args[0] === 'run' ? [index] : [],
    );
    const removeIndex = calls.findIndex(
      ([, args]) => args[0] === 'rm' && args[2] === 'container-1',
    );
    expect(runIndexes).toHaveLength(2);
    expect(removeIndex).toBeGreaterThan(runIndexes[0]!);
    expect(removeIndex).toBeLessThan(runIndexes[1]!);
  });

  it('clears cached exposed ports when restarting a container on resume', async () => {
    let runCount = 0;
    let portCount = 0;
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          runCount += 1;
          return success(`container-${runCount}\n`);
        }
        if (args[0] === 'port') {
          portCount += 1;
          return success(`127.0.0.1:${49152 + portCount}\n`);
        }
        if (args[0] === 'inspect') {
          return success('false\n');
        }
        if (args[0] === 'rm') {
          return success();
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      exposedPorts: [3000],
      snapshot: new NoopSnapshotSpec(),
    });
    const session = await client.create(new Manifest());

    const initialEndpoint = await session.resolveExposedPort(3000);
    const serialized = await client.serializeSessionState(session.state);
    const resumed = await client.resume(
      await client.deserializeSessionState(serialized),
    );
    const restartedEndpoint = await resumed.resolveExposedPort(3000);

    expect(initialEndpoint.port).toBe(49153);
    expect(resumed.state.containerId).toBe('container-2');
    expect(restartedEndpoint.port).toBe(49154);
    expect(processMocks.runSandboxProcess).toHaveBeenCalledWith(
      'docker',
      ['port', 'container-2', '3000/tcp'],
      { timeoutMs: 10_000 },
    );
  });

  it('uses the stable default local snapshot directory when baseDir is omitted', async () => {
    const originalSnapshotDir = process.env.OPENAI_AGENTS_SANDBOX_SNAPSHOT_DIR;
    const snapshotBaseDir = join(rootDir, 'stable-snapshots');
    process.env.OPENAI_AGENTS_SANDBOX_SNAPSHOT_DIR = snapshotBaseDir;

    try {
      processMocks.runSandboxProcess.mockImplementation(
        async (_command: string, args: string[]) => {
          if (args[0] === 'version') {
            return success('Docker version test');
          }
          if (args[0] === 'run') {
            return success('container-123\n');
          }
          return failure('unexpected docker command');
        },
      );
      const client = new DockerSandboxClient({
        workspaceBaseDir: rootDir,
        snapshot: {
          type: 'local',
        },
      });
      const session = await client.create(
        new Manifest({
          entries: {
            'notes.txt': {
              type: 'file',
              content: 'stable\n',
            },
          },
        }),
      );

      const serialized = await client.serializeSessionState(session.state);
      const snapshot = serialized.snapshot as { type: 'local'; path: string };

      expect(snapshot.path.startsWith(`${snapshotBaseDir}/`)).toBe(true);
      await expect(
        readFile(join(snapshot.path, 'notes.txt'), 'utf8'),
      ).resolves.toBe('stable\n');
    } finally {
      if (originalSnapshotDir === undefined) {
        delete process.env.OPENAI_AGENTS_SANDBOX_SNAPSHOT_DIR;
      } else {
        process.env.OPENAI_AGENTS_SANDBOX_SNAPSHOT_DIR = originalSnapshotDir;
      }
    }
  });

  it('skips snapshots for noop snapshot specs', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: new NoopSnapshotSpec(),
    });
    const session = await client.create(new Manifest());

    const serialized = await client.serializeSessionState(session.state);

    expect(serialized.snapshotSpec).toEqual({ type: 'noop' });
    expect(serialized.snapshot).toBeNull();
    await expect(
      client.serializeSessionState(session.state, {
        preserveOwnedSession: true,
        reuseLiveSession: false,
        willCloseAfterSerialize: true,
      }),
    ).rejects.toThrow(
      'Docker sandbox session cannot be preserved after live reuse was rejected because no restorable snapshot is configured.',
    );
  });

  it('persists live environment values when serializing state', async () => {
    processMocks.runSandboxProcess.mockImplementation(
      async (_command: string, args: string[]) => {
        if (args[0] === 'version') {
          return success('Docker version test');
        }
        if (args[0] === 'run') {
          return success('container-123\n');
        }
        return failure('unexpected docker command');
      },
    );
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: new NoopSnapshotSpec(),
    });
    const session = await client.create(
      new Manifest({
        environment: {
          KEEP_ENV: 'manifest-default',
          SECRET_ENV: {
            value: 'secret-default',
            ephemeral: true,
          },
        },
      }),
    );
    session.state.environment.KEEP_ENV = 'runtime-keep';
    session.state.environment.RUNTIME_ENV = 'runtime-only';
    session.state.environment.SECRET_ENV = 'runtime-secret';

    const serialized = await client.serializeSessionState(session.state);
    const deserialized = await client.deserializeSessionState(serialized);

    expect(serialized.environment).toEqual({
      KEEP_ENV: 'runtime-keep',
      RUNTIME_ENV: 'runtime-only',
    });
    expect(deserialized.environment).toEqual({
      KEEP_ENV: 'runtime-keep',
      RUNTIME_ENV: 'runtime-only',
    });
  });

  it('redacts ambient mount credentials when serializing legacy Docker state', async () => {
    const client = new DockerSandboxClient({
      snapshot: new NoopSnapshotSpec(),
    });
    const manifest = new Manifest({
      entries: {
        remote: {
          type: 's3_mount',
          bucket: 'private',
          mountStrategy: inContainerMountStrategy(),
        },
      },
      environment: {
        AWS_ACCESS_KEY_ID: 'AMBIENT_ACCESS_SENTINEL',
        AWS_SECRET_ACCESS_KEY: 'AMBIENT_SECRET_SENTINEL',
        SAFE_ENV: 'visible',
      },
    }).withInContainerMountBroadCredentialExposureAcknowledged('remote');

    const serialized = await client.serializeSessionState({
      containerId: 'legacy',
      workspaceRootPath: rootDir,
      workspaceRootOwned: false,
      image: 'test:image',
      manifest,
      environment: await manifest.resolveEnvironment(),
    });
    const serializedText = JSON.stringify(serialized);

    expect(serializedText).not.toContain('AMBIENT_ACCESS_SENTINEL');
    expect(serializedText).not.toContain('AMBIENT_SECRET_SENTINEL');
    expect(serialized.environment).toEqual({ SAFE_ENV: 'visible' });
  });

  it('reports Docker availability and container startup failures', async () => {
    processMocks.runSandboxProcess.mockResolvedValueOnce(failure('no docker'));
    const client = new DockerSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(client.create(new Manifest())).rejects.toThrow(
      /requires a working Docker CLI and daemon/,
    );

    processMocks.runSandboxProcess
      .mockResolvedValueOnce(success('Docker version test'))
      .mockResolvedValueOnce(failure('pull failed'));

    await expect(client.create(new Manifest())).rejects.toThrow(
      /Failed to start Docker sandbox container: pull failed/,
    );
  });
});
