import {
  chmod,
  link,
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
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SANDBOX_ARCHIVE_LIMITS } from '../../src/sandbox/client';
import * as workspaceArchive from '../../src/sandbox/sandboxes/shared/workspaceArchive';
import {
  EnvValueReference,
  inContainerMountStrategy,
  Manifest,
  InMemoryRemoteSnapshotStore,
  NoopSnapshotSpec,
  registerEnvValueReference,
  SandboxMountError,
  SandboxSnapshotNotFoundError,
  s3Mount,
  skills,
  UnixLocalSandboxClient,
  UnixLocalSandboxSession,
  urlForExposedPort,
} from '../../src/sandbox/local';
import {
  applyOwnershipRecursive,
  materializeLocalWorkspaceManifest,
  materializeLocalWorkspaceManifestMounts,
  pathExists,
} from '../../src/sandbox/sandboxes/shared/localWorkspace';
import { rebindPersistedMountCredentials } from '../../src/sandbox/internal';

const ONE_BY_ONE_PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==',
    'base64',
  ),
);
const ACTIVE_PROCESS_POLL_MS = 50;
const ACTIVE_PROCESS_MAX_POLLS = 80;

describe('UnixLocalSandboxClient', () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'agents-core-sandbox-test-'));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('distinguishes missing local paths from invalid and recursive symbolic links', async () => {
    const missingPath = join(rootDir, 'missing');
    const brokenPath = join(rootDir, 'broken');
    const invalidPath = join(rootDir, 'invalid');
    const recursivePath = join(rootDir, 'recursive');
    await writeFile(join(rootDir, 'not-a-directory'), 'hello');
    await symlink('missing-target', brokenPath);
    await symlink('not-a-directory/child', invalidPath);
    await symlink('recursive', recursivePath);

    await expect(pathExists(missingPath)).resolves.toBe(false);
    await expect(pathExists(rootDir)).resolves.toBe(true);
    await expect(pathExists(brokenPath)).resolves.toBe(false);
    await expect(pathExists(invalidPath)).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
    await expect(pathExists(recursivePath)).rejects.toMatchObject({
      code: 'ELOOP',
    });
  });

  it('materializes manifest entries and runs commands in the workspace', async () => {
    const client = new UnixLocalSandboxClient({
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
            content: 'hello sandbox\n',
          },
          assets: {
            type: 'dir',
            children: {
              'pixel.png': {
                type: 'file',
                content: ONE_BY_ONE_PNG,
              },
            },
          },
        },
      }),
    );

    const initialOutput = await session.execCommand({
      cmd: 'pwd && cat /workspace/notes.txt && ls /workspace/assets',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 500,
    });
    const sessionId = Number(
      initialOutput.match(/Process running with session ID (\d+)/)?.[1],
    );
    const output = Number.isFinite(sessionId)
      ? `${initialOutput}${await writeUntilExit(
          {
            writeStdin: (args) => session.writeStdin(args),
          },
          sessionId,
          '',
        )}`
      : initialOutput;

    expect(output).toContain('Process exited with code 0');
    expect(output).toContain('/workspace');
    expect(output).toContain('hello sandbox');
    expect(output).toContain('pixel.png');
  });

  it('rejects replacing active mounts before local filesystem effects', async () => {
    const manifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    });
    const session = new UnixLocalSandboxSession({
      state: {
        manifest,
        workspaceRootPath: rootDir,
        workspaceRootOwned: false,
        environment: {},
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

    expect(session.state.manifest.entries.remote?.type).toBe('s3_mount');
    await expect(stat(join(rootDir, 'remote'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('translates command paths only at the manifest root boundary', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest({ root: '/workspace' }));
    const siblingWorkspace = `${session.state.workspaceRootPath}2`;
    await mkdir(siblingWorkspace);
    await writeFile(join(siblingWorkspace, 'leak.txt'), 'outside');

    const output = await session.execCommand({
      cmd: 'if test -e /workspace2/leak.txt; then printf bad; else printf ok; fi',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 1_000,
    });

    expect(output).toMatch(/Output:\s*ok\s*$/u);
  });

  it('translates real workspace paths in command output back to the manifest root', async () => {
    const realBaseDir = await mkdtemp(
      join(tmpdir(), 'agents-core-sandbox-real-'),
    );
    const linkedBaseDir = join(rootDir, 'linked-base');
    await symlink(realBaseDir, linkedBaseDir, 'dir');

    try {
      const client = new UnixLocalSandboxClient({
        workspaceBaseDir: linkedBaseDir,
      });
      const session = await client.create(new Manifest({ root: '/workspace' }));
      const workspaceRootRealPath = await realpath(
        session.state.workspaceRootPath,
      );
      expect(workspaceRootRealPath).not.toBe(session.state.workspaceRootPath);

      const output = await session.execCommand({
        cmd: 'pwd -P',
        shell: '/bin/sh',
        login: false,
        yieldTimeMs: 1_000,
      });

      expect(output).toContain('/workspace');
      expect(output).not.toContain(workspaceRootRealPath);
      expect(output).not.toContain(session.state.workspaceRootPath);
    } finally {
      await rm(realBaseDir, { recursive: true, force: true });
    }
  });

  it('returns structured exec results before model-facing formatting', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const session = await client.create(new Manifest());

    const result = await session.exec({
      cmd: 'printf stdout; printf stderr >&2; exit 7',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 1_000,
    });

    expect(result.exitCode).toBe(7);
    expect(result.sessionId).toBeUndefined();
    expect(result.stdout).toBe('stdout');
    expect(result.stderr).toBe('stderr');
    expect(result.output).toContain('stdout');
    expect(result.output).toContain('stderr');
    expect(result.wallTimeSeconds).toEqual(expect.any(Number));

    const formatted = await session.execCommand({
      cmd: 'printf formatted',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 1_000,
    });
    expect(formatted).toContain('Process exited with code 0');
    expect(formatted).toContain('formatted');
  });

  it('does not inherit host process environment variables', async () => {
    const originalOpenAIKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'host-secret';

    try {
      const client = new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      });
      const session = await client.create(
        new Manifest({
          environment: {
            SANDBOX_FLAG: 'manifest',
          },
        }),
      );

      const output = await session.execCommand({
        cmd: 'printf "key=%s flag=%s" "${OPENAI_API_KEY:-}" "$SANDBOX_FLAG"',
        shell: '/bin/sh',
        login: false,
        yieldTimeMs: 2_000,
      });

      expect(output).toContain('key= flag=manifest');
      expect(output).not.toContain('host-secret');
    } finally {
      if (typeof originalOpenAIKey === 'undefined') {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenAIKey;
      }
    }
  });

  it('resolves async manifest environment values before starting commands', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'local',
        baseDir: rootDir,
      },
    });
    const session = await client.create(
      new Manifest({
        environment: {
          RESOLVED_ENV: {
            value: 'placeholder',
            resolve: async () => 'runtime-value',
            ephemeral: true,
          },
        },
      }),
    );

    const output = await session.execCommand({
      cmd: 'printf "%s" "$RESOLVED_ENV"',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 1_000,
    });

    const serialized = await client.serializeSessionState(session.state);

    expect(output).toContain('runtime-value');
    expect(serialized.environment).not.toHaveProperty('RESOLVED_ENV');
  });

  it('rejects symbolic links inside local_dir entries', async () => {
    const sourceDir = join(rootDir, 'source');
    const outsideFile = join(rootDir, 'outside.txt');
    await mkdir(sourceDir);
    await writeFile(join(sourceDir, 'safe.txt'), 'safe');
    await writeFile(outsideFile, 'outside');
    await symlink(outsideFile, join(sourceDir, 'link.txt'));

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          extraPathGrants: [{ path: sourceDir, readOnly: true }],
          entries: {
            data: {
              type: 'local_dir',
              src: sourceDir,
            },
          },
        }),
      ),
    ).rejects.toThrow(/local_dir entries do not support symbolic links/);
  });

  it('rejects symbolic links in local_file entries', async () => {
    const outsideFile = join(rootDir, 'outside.txt');
    const linkFile = join(rootDir, 'link.txt');
    await writeFile(outsideFile, 'outside');
    await symlink(outsideFile, linkFile);

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          extraPathGrants: [{ path: rootDir, readOnly: true }],
          entries: {
            copied: {
              type: 'local_file',
              src: linkFile,
            },
          },
        }),
      ),
    ).rejects.toThrow(/local_file entries do not support symbolic links/);
  });

  it('rejects symbolic link ancestors in local_file entries', async () => {
    const targetDir = join(rootDir, 'target');
    await mkdir(join(targetDir, 'sub'), { recursive: true });
    await writeFile(join(targetDir, 'sub', 'secret.txt'), 'secret');
    await symlink(targetDir, join(rootDir, 'link'), 'dir');

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          extraPathGrants: [{ path: rootDir, readOnly: true }],
          entries: {
            copied: {
              type: 'local_file',
              src: join(rootDir, 'link', 'sub', 'secret.txt'),
            },
          },
        }),
      ),
    ).rejects.toThrow(
      /local_file entries do not support symbolic link ancestors/,
    );
  });

  it('rejects symbolic link ancestors in local_dir entries', async () => {
    const targetDir = join(rootDir, 'target');
    await mkdir(join(targetDir, 'sub'), { recursive: true });
    await writeFile(join(targetDir, 'sub', 'safe.txt'), 'safe');
    await symlink(targetDir, join(rootDir, 'link'), 'dir');

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          extraPathGrants: [{ path: rootDir, readOnly: true }],
          entries: {
            data: {
              type: 'local_dir',
              src: join(rootDir, 'link', 'sub'),
            },
          },
        }),
      ),
    ).rejects.toThrow(
      /local_dir entries do not support symbolic link ancestors/,
    );
  });

  it('skips symlinks when applying recursive ownership', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return;
    }
    const outsideFile = join(rootDir, 'outside.txt');
    const linkPath = join(rootDir, 'link.txt');
    await writeFile(outsideFile, 'outside');
    await symlink(outsideFile, linkPath);

    await expect(applyOwnershipRecursive(linkPath, 0, 0)).resolves.toBe(
      undefined,
    );
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
  });

  it('validates materialization concurrency limits', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      concurrencyLimits: {
        manifestEntries: 0,
      },
    });

    await expect(
      client.create(
        new Manifest({
          entries: {
            'notes.txt': {
              type: 'file',
              content: 'hello sandbox\n',
            },
          },
        }),
      ),
    ).rejects.toThrow(/Sandbox concurrency limits must be positive numbers/);
  });

  it('rejects local_file sources outside the local source base directory without a grant', async () => {
    const outside = join(rootDir, 'outside');
    const workspaceRootPath = join(rootDir, 'workspace');
    await mkdir(outside);
    await writeFile(join(outside, 'secret.txt'), 'secret');

    await expect(
      materializeLocalWorkspaceManifest(
        new Manifest({
          entries: {
            copied: {
              type: 'local_file',
              src: join(outside, 'secret.txt'),
            },
          },
        }),
        workspaceRootPath,
      ),
    ).rejects.toThrow(/local_file source must stay within/);

    await expect(
      readFile(join(workspaceRootPath, 'copied'), 'utf8'),
    ).rejects.toThrow();
  });

  it('allows local_file sources outside the local source base directory with a grant', async () => {
    const outside = join(rootDir, 'outside-granted');
    const workspaceRootPath = join(rootDir, 'workspace');
    await mkdir(outside);
    await writeFile(join(outside, 'secret.txt'), 'secret');

    await materializeLocalWorkspaceManifest(
      new Manifest({
        extraPathGrants: [{ path: outside, readOnly: true }],
        entries: {
          copied: {
            type: 'local_file',
            src: join(outside, 'secret.txt'),
          },
        },
      }),
      workspaceRootPath,
    );

    await expect(
      readFile(join(workspaceRootPath, 'copied'), 'utf8'),
    ).resolves.toBe('secret');
  });

  it('allows local_dir sources inside the local source base directory without a grant', async () => {
    const base = join(rootDir, 'base');
    const source = join(base, 'source');
    const workspaceRootPath = join(rootDir, 'workspace');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'safe.txt'), 'safe');

    await materializeLocalWorkspaceManifest(
      new Manifest({
        entries: {
          copied: {
            type: 'local_dir',
            src: source,
          },
        },
      }),
      workspaceRootPath,
      {
        localSourceBaseDir: base,
      },
    );

    await expect(
      readFile(join(workspaceRootPath, 'copied', 'safe.txt'), 'utf8'),
    ).resolves.toBe('safe');
  });

  it('allows local_dir sources outside the local source base directory with a grant', async () => {
    const outside = join(rootDir, 'absolute-outside');
    const workspaceRootPath = join(rootDir, 'workspace');
    await mkdir(outside);
    await writeFile(join(outside, 'secret.txt'), 'secret');

    await materializeLocalWorkspaceManifest(
      new Manifest({
        extraPathGrants: [{ path: outside, readOnly: true }],
        entries: {
          copied: {
            type: 'local_dir',
            src: outside,
          },
        },
      }),
      workspaceRootPath,
    );

    await expect(
      readFile(join(workspaceRootPath, 'copied', 'secret.txt'), 'utf8'),
    ).resolves.toBe('secret');
  });

  it('applies explicit entry permissions during materialization', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          bin: {
            type: 'dir',
            permissions: 'drwxr-x---',
            children: {
              'run.sh': {
                type: 'file',
                content: '#!/bin/sh\n',
                permissions: '-rwx------',
              },
            },
          },
        },
      }),
    );

    const binStat = await stat(join(session.state.workspaceRootPath, 'bin'));
    const runStat = await stat(
      join(session.state.workspaceRootPath, 'bin', 'run.sh'),
    );

    expect(binStat.mode & 0o777).toBe(0o750);
    expect(runStat.mode & 0o777).toBe(0o700);
  });

  it('applies default entry permissions during materialization', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          bin: {
            type: 'dir',
            children: {
              'run.sh': {
                type: 'file',
                content: '#!/bin/sh\n',
              },
            },
          },
        },
      }),
    );

    const binStat = await stat(join(session.state.workspaceRootPath, 'bin'));
    const runStat = await stat(
      join(session.state.workspaceRootPath, 'bin', 'run.sh'),
    );

    expect(binStat.mode & 0o777).toBe(0o755);
    expect(runStat.mode & 0o777).toBe(0o755);
  });

  it.each([
    ['drwxrwxrwt', 0o1777],
    ['drwxrwxrwT', 0o1776],
    [0o41777, 0o1777],
  ])(
    'materializes and serializes sticky directory permissions: %s',
    async (permissions, mode) => {
      const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
      const session = await client.create(
        new Manifest({
          entries: { shared: { type: 'dir', permissions } },
        }),
        { snapshot: new NoopSnapshotSpec() },
      );
      try {
        expect(
          (await stat(join(session.state.workspaceRootPath, 'shared'))).mode &
            0o7777,
        ).toBe(mode);
        const serialized = JSON.parse(
          JSON.stringify(await client.serializeSessionState(session.state)),
        );
        const restored = await client.deserializeSessionState(serialized);
        const recreated = await client.create(restored.manifest, {
          snapshot: new NoopSnapshotSpec(),
        });
        try {
          expect(
            (await stat(join(recreated.state.workspaceRootPath, 'shared')))
              .mode & 0o7777,
          ).toBe(mode);
        } finally {
          await recreated.close();
        }
      } finally {
        await session.close();
      }
    },
  );

  it('rejects non-boolean sticky values in persisted session manifests', async () => {
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(
      new Manifest({
        entries: { shared: { type: 'dir', permissions: 'drwxrwxrwt' } },
      }),
      { snapshot: new NoopSnapshotSpec() },
    );
    try {
      const serialized = JSON.parse(
        JSON.stringify(await client.serializeSessionState(session.state)),
      );
      for (const sticky of ['false', 1, null]) {
        serialized.manifest.entries.shared.permissions.sticky = sticky;
        await expect(
          client.deserializeSessionState(serialized),
        ).rejects.toThrow('Permission sticky must be a boolean.');
      }
    } finally {
      await session.close();
    }
  });

  it('rejects manifest identity metadata that cannot be enforced locally', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          users: [{ name: 'sandbox-user' }],
        }),
      ),
    ).rejects.toThrow(/does not support manifest users yet/);
    await expect(
      client.create(
        new Manifest({
          entries: {
            data: {
              type: 'mount',
              source: 's3://bucket/data',
              mountStrategy: { type: 'in_container' },
            },
          },
        }).withInContainerMountCredentialExposureAcknowledged('data'),
      ),
    ).rejects.toThrow(/SDK-supported strategy/u);

    const session = await client.create(new Manifest());
    await expect(
      session.materializeEntry({
        path: 'notes.txt',
        entry: {
          type: 'file',
          content: 'hello\n',
          group: { name: 'sandbox-group' },
        },
      }),
    ).rejects.toThrow(/does not support sandbox entry group ownership yet/);

    await session.close();
  });

  it('supports explicit read-write local bind mounts', async () => {
    const sourceDir = join(rootDir, 'bind-source');
    await mkdir(sourceDir);
    await writeFile(join(sourceDir, 'input.txt'), 'mounted\n');

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          external: {
            type: 'mount',
            source: sourceDir,
            readOnly: false,
            mountPath: 'mounted/external',
            mountStrategy: { type: 'local_bind' },
          },
        },
      }),
      {
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      },
    );

    expect(await session.pathExists('mounted/external/input.txt')).toBe(true);
    await session.createEditor().createFile({
      type: 'create_file',
      path: 'mounted/external/output.txt',
      diff: '+created',
    });
    expect(await readFile(join(sourceDir, 'output.txt'), 'utf8')).toBe(
      'created',
    );
    const serialized = await client.serializeSessionState(session.state);
    const serializedManifest = serialized.manifest as Manifest;
    expect(serializedManifest.entries.external).toMatchObject({
      type: 'mount',
      source: sourceDir,
      readOnly: false,
      mountPath: 'mounted/external',
      mountStrategy: { type: 'local_bind' },
    });
    const snapshot = serialized.snapshot as { type: 'local'; path: string };
    await expect(
      stat(join(snapshot.path, 'mounted/external/input.txt')),
    ).rejects.toThrow();

    await session.close();
    const resumed = await client.resume(
      rebindPersistedMountCredentials(
        await client.deserializeSessionState(serialized),
        session.state.manifest,
      ),
    );
    const initialOutput = await resumed.execCommand({
      cmd: 'cat mounted/external/input.txt',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 500,
    });
    const output = await collectActiveCommandOutput(resumed, initialOutput);
    expect(output).toContain('mounted');
    await resumed.close();
  });

  it('protects retained local binds and checks older snapshots before clearing siblings', async () => {
    const source = join(rootDir, 'source');
    await mkdir(source);
    await writeFile(join(source, 'data'), 'external');
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(
      new Manifest({
        entries: {
          alias: {
            type: 'mount',
            source,
            readOnly: false,
            ephemeral: false,
            mountPath: 'nested/store',
          },
          'nested/store-other': { type: 'file', content: 'sibling' },
        },
      }),
      { snapshot: { type: 'local', baseDir: rootDir } },
    );
    const root = session.state.workspaceRootPath;
    const target = join(root, 'nested/store');
    const saved = await client.serializeSessionState(session.state);
    const snapshot = saved.snapshot as { path: string };
    expect(await readdir(join(snapshot.path, 'nested'))).toEqual([
      'store-other',
    ]);
    await client.resume(session.state);
    await rm(target);
    const resumed = await client.resume(session.state);
    expect(await realpath(target)).toBe(await realpath(source));
    const archive = await resumed.persistWorkspace();
    const sibling = join(root, 'nested/store-other');
    await writeFile(sibling, 'live');
    for (const path of ['nested/store/file', 'nested', 'nested/./store']) {
      await expect(
        resumed.hydrateWorkspace(
          JSON.stringify({
            version: 1,
            directories: [],
            files: [{ path, data: '' }],
          }),
        ),
      ).rejects.toThrow(/protected/);
      expect(await readFile(sibling, 'utf8')).toBe('live');
    }
    const ignoresCase = await pathExists(join(root, 'Nested/STORE'));
    const conflict = join(
      snapshot.path,
      ignoresCase ? 'nested/STORE' : 'nested/store',
    );
    await mkdir(conflict);
    await expect(client.resume(resumed.state)).rejects.toThrow(/protected/);
    expect(await readFile(sibling, 'utf8')).toBe('live');
    await resumed.hydrateWorkspace(archive);
    expect(await readFile(sibling, 'utf8')).toBe('sibling');
    await resumed.close();
    const before = await readdir(rootDir);
    await expect(client.resume(resumed.state)).rejects.toThrow(/protected/);
    expect(await readdir(rootDir)).toEqual(before);
    expect(await readFile(join(source, 'data'), 'utf8')).toBe('external');
  });

  it('rechecks retained binds after loading a remote snapshot before clearing siblings', async () => {
    const source = join(rootDir, 'source');
    const other = join(rootDir, 'other');
    await mkdir(source);
    await mkdir(other);
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: { type: 'remote', store },
    });
    const session = await client.create(
      new Manifest({
        entries: {
          data: { type: 'mount', source, readOnly: false },
          note: { type: 'file', content: 'snapshot' },
        },
      }),
    );
    const root = session.state.workspaceRootPath;
    const target = join(root, 'data');
    const sibling = join(root, 'note');
    await client.serializeSessionState(session.state);
    await writeFile(sibling, 'live');
    const load = store.load.bind(store);
    store.load = async (args) => {
      await rm(target);
      await symlink(other, target, 'dir');
      return load(args);
    };
    await expect(client.resume(session.state)).rejects.toThrow(
      /bind target changed/,
    );
    expect(await realpath(target)).toBe(await realpath(other));
    expect(await readFile(sibling, 'utf8')).toBe('live');
    store.load = load;
    await rm(target);
    const resumed = await client.resume(session.state);
    expect(await realpath(target)).toBe(await realpath(source));
    expect(await readFile(sibling, 'utf8')).toBe('snapshot');
    await resumed.close();
  });

  it('keeps a bind added during snapshot loading on both retained handles', async () => {
    const source = await mkdtemp(join(rootDir, 'source-'));
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: { type: 'remote', store },
    });
    const first = await client.create(new Manifest());
    const root = first.state.workspaceRootPath;
    const archive = await first.persistWorkspace();
    await client.serializeSessionState(first.state);
    await writeFile(join(root, 'note'), 'drift');
    const load = store.load.bind(store);
    let pending!: Promise<void>;
    store.load = async (args) => {
      pending = first.materializeEntry({
        path: 'data',
        entry: { type: 'mount', source, readOnly: false },
      });
      return load(args);
    };
    const second = await client.resume(first.state);
    await pending;
    await second.hydrateWorkspace(archive);
    expect(await realpath(join(root, 'data'))).toBe(await realpath(source));
    await second.materializeEntry({
      path: 'another',
      entry: { type: 'mount', source, readOnly: false },
    });
    await first.hydrateWorkspace(archive);
    expect(await realpath(join(root, 'another'))).toBe(await realpath(source));
    await second.close();
  });

  it.each(['create', 'applyManifest'] as const)(
    'retains the installed bind when an environment resolver redirects the source during %s',
    async (operation) => {
      const source = await mkdtemp(join(rootDir, 'source-'));
      const other = await mkdtemp(join(rootDir, 'other-'));
      const alias = join(rootDir, 'alias');
      await symlink(source, alias);
      const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
      const manifest = new Manifest({
        entries: { data: { type: 'mount', source: alias, readOnly: false } },
        environment: {
          RESOLVED: async () => {
            await rm(alias);
            await symlink(other, alias);
            return 'yes';
          },
        },
      });
      const session = await client.create(
        operation === 'create' ? manifest : new Manifest(),
      );
      if (operation === 'applyManifest') await session.applyManifest(manifest);
      const target = join(session.state.workspaceRootPath, 'data');
      expect(await realpath(target)).toBe(await realpath(source));
      await rm(target);
      await expect(client.resume(session.state)).rejects.toThrow(
        /bind source changed/,
      );
      expect(await pathExists(target)).toBe(false);
      await rm(alias);
      await symlink(source, alias);
      const resumed = await client.resume(session.state);
      expect(await realpath(target)).toBe(await realpath(source));
      await resumed.close();
    },
  );

  it('repairs a missing live bind only from its original source', async () => {
    const source = await mkdtemp(join(rootDir, 'source-'));
    const other = await mkdtemp(join(rootDir, 'other-'));
    const alias = join(rootDir, 'alias');
    await symlink(source, alias);
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: { type: 'local', baseDir: rootDir },
    });
    const session = await client.create(
      new Manifest({
        entries: { data: { type: 'mount', source: alias, readOnly: false } },
      }),
    );
    const root = session.state.workspaceRootPath;
    const archive = await session.persistWorkspace();
    await writeFile(join(root, 'note'), 'live');
    await rm(join(root, 'data'));
    await rm(alias);
    await symlink(other, alias);
    await expect(client.resume(session.state)).rejects.toThrow(
      /bind source changed/,
    );
    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
      /bind source changed/,
    );
    expect(await readFile(join(root, 'note'), 'utf8')).toBe('live');
    await expect(lstat(join(root, 'data'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await rm(alias);
    await symlink(source, alias);
    const resumed = await client.resume(session.state);
    expect(await realpath(join(root, 'data'))).toBe(await realpath(source));
    await client.serializeSessionState(resumed.state);
    await resumed.close();
    // Replacing the missing workspace still uses the live bind authority.
    await rm(alias);
    await symlink(other, alias);
    await expect(client.resume(resumed.state)).rejects.toThrow(
      /bind source changed/,
    );
  });

  it('repairs a missing bind when a drifted checkpoint expires during resume', async () => {
    const source = join(rootDir, 'source');
    await mkdir(source);
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: { type: 'remote', store },
    });
    const session = await client.create(
      new Manifest({
        entries: { data: { type: 'mount', source, readOnly: false } },
      }),
    );
    const root = session.state.workspaceRootPath;
    await client.serializeSessionState(session.state);
    await rm(join(root, 'data'));
    await writeFile(join(root, 'note'), 'live');
    const exists = store.exists.bind(store);
    store.exists = async (args) => {
      const available = await exists(args);
      await store.delete(args);
      return available;
    };
    const resumed = await client.resume(session.state);
    expect(await realpath(join(root, 'data'))).toBe(await realpath(source));
    expect(await readFile(join(root, 'note'), 'utf8')).toBe('live');
    await resumed.close();
  });

  it('keeps live siblings when a bind changes during direct hydration', async () => {
    const source = join(rootDir, 'source');
    const other = join(rootDir, 'other');
    await mkdir(source);
    await mkdir(other);
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(
      new Manifest({
        entries: {
          data: { type: 'mount', source, readOnly: false },
          note: { type: 'file', content: 'snapshot' },
        },
      }),
    );
    const root = session.state.workspaceRootPath;
    const archive = await session.persistWorkspace();
    await writeFile(join(root, 'note'), 'live');
    // Schedule a real link change at the archive preparation boundary without a timing race.
    const restore = workspaceArchive.restoreWorkspaceArchive;
    const preparing = vi
      .spyOn(workspaceArchive, 'restoreWorkspaceArchive')
      .mockImplementationOnce(async (...args) => {
        await rm(join(root, 'data'));
        await symlink(other, join(root, 'data'), 'dir');
        return restore(...args);
      });
    try {
      await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
        /bind target changed/,
      );
      expect(await readFile(join(root, 'note'), 'utf8')).toBe('live');
      expect(await realpath(join(root, 'data'))).toBe(await realpath(other));
    } finally {
      preparing.mockRestore();
      await session.close();
    }
  });

  it('refuses a redirected workspace base before bind reuse, restore or cleanup', async () => {
    const base = join(rootDir, 'base');
    const other = join(rootDir, 'other');
    const linked = join(rootDir, 'linked');
    const source = join(rootDir, 'source');
    await mkdir(base);
    await mkdir(other);
    await mkdir(source);
    await symlink(base, linked, 'dir');
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: linked,
      snapshot: new NoopSnapshotSpec(),
    });
    const session = await client.create(
      new Manifest({
        entries: { data: { type: 'mount', source, readOnly: false } },
      }),
    );
    const archive = await session.persistWorkspace();
    const serialized = await client.serializeSessionState(session.state);
    await client.resume(session.state);
    const root = session.state.workspaceRootPath;
    await rm(linked);
    await symlink(other, linked, 'dir');
    await mkdir(root);
    await writeFile(join(root, 'keep'), 'external');
    await expect(client.resume(session.state)).rejects.toThrow(
      /workspace root/,
    );
    await expect(
      client.resume(
        rebindPersistedMountCredentials(
          await client.deserializeSessionState(serialized),
          session.state.manifest,
        ),
      ),
    ).rejects.toThrow(/workspace root/);
    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
      /workspace root/,
    );
    await expect(session.persistWorkspace()).rejects.toThrow(/workspace root/);
    await expect(session.close()).rejects.toThrow(/workspace root/);
    expect(await readdir(root)).toEqual(['keep']);
    expect(await readFile(join(root, 'keep'), 'utf8')).toBe('external');
  });

  it('keeps the captured checkpoint and releases fresh roots when the base moves during store calls', async () => {
    const base = join(rootDir, 'base');
    const other = join(rootDir, 'other');
    const linked = join(rootDir, 'linked');
    await mkdir(base);
    await mkdir(other);
    await symlink(base, linked, 'dir');
    const redirect = async (path: string) => {
      await rm(linked);
      await symlink(path, linked, 'dir');
    };
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: linked,
      snapshot: { type: 'remote', store },
    });
    const session = await client.create(new Manifest());
    const first = await client.serializeSessionState(session.state);
    await writeFile(join(session.state.workspaceRootPath, 'data'), 'saved');
    const save = store.save.bind(store);
    store.save = async (args) => {
      await redirect(other);
      return save(args);
    };
    const next = await client.serializeSessionState(session.state);
    expect(next.snapshot).not.toEqual(first.snapshot);
    await redirect(base);
    await session.close();
    const load = store.load.bind(store);
    store.load = async (args) => {
      await redirect(other);
      return load(args);
    };
    await expect(
      client.resume(await client.deserializeSessionState(next)),
    ).rejects.toThrow(/workspace root/);
    expect(await readdir(base)).toEqual([]);
    expect(await readdir(other)).toEqual([]);
    await redirect(base);
    store.load = load;
    const recovered = await client.resume(
      await client.deserializeSessionState(next),
    );
    expect(
      await readFile(join(recovered.state.workspaceRootPath, 'data'), 'utf8'),
    ).toBe('saved');
    await recovered.close();
  });

  it('validates the retained root and every existing bind before changing files', async () => {
    const source = join(rootDir, 'source');
    const other = join(rootDir, 'other');
    await mkdir(source);
    await mkdir(other);
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const bind = { type: 'mount' as const, source, readOnly: false };
    const session = await client.create(
      new Manifest({ entries: { first: bind, second: bind } }),
    );
    const root = session.state.workspaceRootPath;
    const archive = await session.persistWorkspace();
    await writeFile(join(root, 'keep'), 'live');
    await rm(join(root, 'first'));
    await rm(join(root, 'second'));
    await symlink(other, join(root, 'second'), 'dir');
    await expect(client.resume(session.state)).rejects.toThrow(
      /bind target changed/,
    );
    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
      /bind target changed/,
    );
    expect((await readdir(root)).sort()).toEqual(['keep', 'second']);
    expect(await readFile(join(root, 'keep'), 'utf8')).toBe('live');
    await rm(root, { recursive: true });
    await symlink(other, root, 'dir');
    await expect(client.resume(session.state)).rejects.toThrow(
      /snapshot|workspace/i,
    );
    expect(await readdir(other)).toEqual([]);
  });

  it('keeps a distinct hard link when the ephemeral name changes case on a case-insensitive host', async () => {
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(
      new Manifest({
        entries: {
          scratch: { type: 'file', content: 'retained', ephemeral: true },
        },
      }),
      { snapshot: { type: 'local', baseDir: rootDir } },
    );
    const root = session.state.workspaceRootPath;
    const scratch = join(root, 'scratch');
    const ordinary = join(root, 'Archive');
    await link(scratch, ordinary);
    // On case-sensitive hosts exercise the exact-name control.
    const alias = join(root, 'Scratch');
    if (await pathExists(alias)) await rename(scratch, alias);
    const archive = await session.persistWorkspace();
    await client.serializeSessionState(session.state);
    await session.hydrateWorkspace(archive);
    expect(await readdir(root)).toEqual(['Archive']);
    expect(await readFile(ordinary, 'utf8')).toBe('retained');
    await writeFile(ordinary, 'drifted');
    const resumed = await client.resume(session.state);
    expect(await readFile(ordinary, 'utf8')).toBe('retained');
    await resumed.close();
  });

  it('round-trips a file replacing a directory with only ephemeral children', async () => {
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(
      new Manifest({
        entries: {
          'cache/scratch': {
            type: 'file',
            content: 'discard',
            ephemeral: true,
          },
        },
      }),
      { snapshot: { type: 'local', baseDir: rootDir } },
    );
    const path = join(session.state.workspaceRootPath, 'cache');
    await rm(path, { recursive: true });
    await writeFile(path, 'ordinary');
    const archive = await session.persistWorkspace();
    await client.serializeSessionState(session.state);
    await writeFile(path, 'stale');
    await session.hydrateWorkspace(archive);
    expect(await readFile(path, 'utf8')).toBe('ordinary');
    await writeFile(path, 'drifted');
    const resumed = await client.resume(session.state);
    expect(await readFile(path, 'utf8')).toBe('ordinary');
    await resumed.close();
  });

  it('persists and hydrates local workspace archives', async () => {
    const sourceDir = join(rootDir, 'bind-source');
    await mkdir(sourceDir);
    await writeFile(join(sourceDir, 'input.txt'), 'mounted\n');
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'keep.txt': {
            type: 'file',
            content: 'keep\n',
          },
          // An empty directory can be removed without permission to list it.
          privateScratch: { type: 'dir', ephemeral: true, permissions: 0o300 },
          scratch: {
            type: 'dir',
            ephemeral: true,
            children: {
              'temp.txt': {
                type: 'file',
                content: 'temp\n',
              },
            },
          },
          external: {
            type: 'mount',
            source: sourceDir,
            readOnly: false,
            mountPath: 'mounted/external',
            mountStrategy: { type: 'local_bind' },
          },
        },
      }),
    );

    const assets = join(session.state.workspaceRootPath, 'assets');
    await mkdir(join(assets, 'empty'), { recursive: true });
    await writeFile(join(assets, 'image.png'), ONE_BY_ONE_PNG);
    const archive = await session.persistWorkspace();
    await rm(assets, { recursive: true });
    await writeFile(
      join(session.state.workspaceRootPath, 'keep.txt'),
      'mutated\n',
    );
    await writeFile(
      join(session.state.workspaceRootPath, 'stale.txt'),
      'stale\n',
    );

    await session.hydrateWorkspace(archive);

    expect(await readFile(join(assets, 'image.png'))).toEqual(
      Buffer.from(ONE_BY_ONE_PNG),
    );
    expect(await readdir(join(assets, 'empty'))).toEqual([]);
    await expect(
      readFile(join(session.state.workspaceRootPath, 'keep.txt'), 'utf8'),
    ).resolves.toBe('keep\n');
    await expect(
      stat(join(session.state.workspaceRootPath, 'stale.txt')),
    ).rejects.toThrow();
    await expect(
      stat(join(session.state.workspaceRootPath, 'scratch')),
    ).rejects.toThrow();
    await expect(
      lstat(join(session.state.workspaceRootPath, 'privateScratch')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await session.pathExists('mounted/external/input.txt')).toBe(true);

    await session.close();
  });

  it.each([
    ['invalid file data', [], [{ path: 'bad', data: null }]],
    ['invalid directory list', 'bad', []],
    ['escaping directory', ['../outside'], []],
    ['absolute file path', [], [{ path: '/bad', data: '' }]],
    ['file with a directory suffix', [], [{ path: 'bad/', data: '' }]],
    ['file at a directory path', ['incoming/child'], []],
    [
      'file below another file',
      [],
      [
        { path: 'incoming!', data: '' },
        { path: 'incoming/child', data: '' },
      ],
    ],
    [
      'file at an implicit directory',
      [],
      [
        { path: 'nested/child', data: '' },
        { path: 'nested', data: '' },
      ],
    ],
  ] as const)(
    'preserves the workspace on %s',
    async (_case, directories, files) => {
      const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
      const session = await client.create(new Manifest());
      const root = session.state.workspaceRootPath;
      await mkdir(join(root, 'original'));
      await writeFile(join(root, 'original', 'note'), 'keep');
      const archive = JSON.stringify({
        version: 1,
        directories,
        files: [{ path: 'incoming', data: '' }, ...files],
      });

      await expect(
        session.hydrateWorkspace(archive, { archiveLimits: null }),
      ).rejects.toThrow();
      expect(await readdir(root)).toEqual(['original']);
      expect(await readFile(join(root, 'original', 'note'), 'utf8')).toBe(
        'keep',
      );
      await session.close();
    },
  );

  it.for(['file', 'directory', 'implicit directory'])(
    'preserves the workspace when an archive %s name exceeds the filesystem limit',
    async (kind, { skip }) => {
      const name = 'x'.repeat(256);
      const probe = join(rootDir, name);
      try {
        await mkdir(probe);
        await rm(probe, { recursive: true });
        skip('This filesystem accepts 256-character names.');
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENAMETOOLONG')
          throw error;
      }
      const session = await new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      }).create(new Manifest());
      const root = session.state.workspaceRootPath;
      try {
        await writeFile(join(root, 'original'), 'keep');
        const archive = JSON.stringify({
          version: 1,
          directories: kind === 'directory' ? [name] : [],
          files:
            kind === 'directory'
              ? []
              : [
                  {
                    path: kind === 'file' ? name : `missing/${name}/leaf`,
                    data: '',
                  },
                ],
        });
        await expect(session.hydrateWorkspace(archive)).rejects.toThrow();
        expect(await readdir(root)).toEqual(['original']);
        expect(await readFile(join(root, 'original'), 'utf8')).toBe('keep');
      } finally {
        await session.close();
      }
    },
  );

  it('uses the workspace filesystem to detect aliased archive paths', async () => {
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(new Manifest());
    const root = session.state.workspaceRootPath;
    try {
      await writeFile(join(root, 'Original'), 'keep');
      const ignoresCase = await pathExists(join(root, 'original'));
      const archive = JSON.stringify({
        version: 1,
        directories: ['Folder'],
        files: [{ path: 'folder', data: 'AQI=' }],
      });
      if (ignoresCase) {
        await expect(session.hydrateWorkspace(archive)).rejects.toThrow();
        expect(await readdir(root)).toEqual(['Original']);
        expect(await readFile(join(root, 'Original'), 'utf8')).toBe('keep');
      } else {
        await session.hydrateWorkspace(archive);
        expect(await readdir(join(root, 'Folder'))).toEqual([]);
        expect(await readFile(join(root, 'folder'))).toEqual(
          Buffer.from([1, 2]),
        );
      }
    } finally {
      await session.close();
    }
  });

  it('compares descendants of directories with different spellings', async () => {
    const session = await new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    }).create(new Manifest());
    const root = session.state.workspaceRootPath;
    try {
      await writeFile(join(root, 'Original'), 'keep');
      const archive = JSON.stringify({
        version: 1,
        directories: ['Folder/nested'],
        files: [{ path: 'folder/nested', data: '' }],
      });
      if (await pathExists(join(root, 'original'))) {
        await expect(session.hydrateWorkspace(archive)).rejects.toThrow();
        expect(await readdir(root)).toEqual(['Original']);
      } else {
        await session.hydrateWorkspace(archive);
        expect((await stat(join(root, 'Folder/nested'))).isDirectory()).toBe(
          true,
        );
        expect((await stat(join(root, 'folder/nested'))).isFile()).toBe(true);
      }
    } finally {
      await session.close();
    }
  });

  it.skipIf(process.platform !== 'darwin')(
    'preserves the workspace when a complete destination exceeds the pathname limit',
    async () => {
      const session = await new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      }).create(new Manifest());
      const root = session.state.workspaceRootPath;
      try {
        await writeFile(join(root, 'original'), 'keep');
        const path = Array(12).fill('d'.repeat(100)).join('/');
        await expect(
          session.hydrateWorkspace(
            JSON.stringify({ version: 1, directories: [path], files: [] }),
          ),
        ).rejects.toThrow();
        expect(await readdir(root)).toEqual(['original']);
        expect(await readFile(join(root, 'original'), 'utf8')).toBe('keep');
      } finally {
        await session.close();
      }
    },
  );

  it.skipIf(process.platform !== 'darwin')(
    'preserves the workspace when an aliased directory makes the installed path too long',
    async ({ skip }) => {
      const base = await realpath(rootDir);
      const stored = 'e\u0301'.repeat(50);
      const alias = stored.normalize('NFC');
      await mkdir(join(base, stored));
      if (!(await pathExists(join(base, alias))))
        skip('The filesystem distinguishes Unicode spellings.');
      const session = await new UnixLocalSandboxClient({
        workspaceBaseDir: base,
      }).create(new Manifest());
      const root = session.state.workspaceRootPath;
      let parent = alias;
      while (Buffer.byteLength(join(root, parent)) < 800)
        parent = join(parent, 'd'.repeat(100));
      const path = join(
        parent,
        'f'.repeat(1021 - Buffer.byteLength(join(root, parent))),
      );
      try {
        await writeFile(join(root, 'original'), 'keep');
        await expect(
          session.hydrateWorkspace(
            JSON.stringify({
              version: 1,
              directories: [stored],
              files: [{ path, data: '' }],
            }),
          ),
        ).rejects.toThrow();
        expect(await readdir(root)).toEqual(['original']);
        expect(await readFile(join(root, 'original'), 'utf8')).toBe('keep');
      } finally {
        await rm(join(root, path), { force: true });
        await session.close();
      }
    },
  );

  it.skipIf(process.platform !== 'darwin')(
    'restores a directory with a trailing slash at the macOS pathname limit',
    async () => {
      const session = await new UnixLocalSandboxClient({
        workspaceBaseDir: await realpath(rootDir),
      }).create(new Manifest());
      const root = await realpath(session.state.workspaceRootPath);
      try {
        let parent = '';
        while (Buffer.byteLength(join(root, parent)) < 800) {
          parent = join(parent, 'd'.repeat(100));
        }
        const directory = join(
          parent,
          'd'.repeat(1022 - Buffer.byteLength(join(root, parent))),
        );
        await session.hydrateWorkspace(
          JSON.stringify({
            version: 1,
            directories: [directory + '/'],
            files: [],
          }),
        );
        expect((await lstat(join(root, directory))).isDirectory()).toBe(true);
      } finally {
        await session.close();
      }
    },
  );

  it.skipIf(process.platform !== 'darwin')(
    'restores an archive close to the macOS pathname limit',
    async () => {
      const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
      const session = await client.create(new Manifest());
      let parent = await realpath(session.state.workspaceRootPath);
      try {
        while (Buffer.byteLength(parent) < 800) {
          parent = join(parent, 'd'.repeat(100));
        }
        await mkdir(parent, { recursive: true });
        const file = join(parent, 'f'.repeat(1022 - Buffer.byteLength(parent)));
        await writeFile(file, 'before');
        const archive = await session.persistWorkspace();
        await writeFile(file, 'after');
        await chmod(rootDir, 0o555);
        try {
          await session.hydrateWorkspace(archive);
          expect(await readFile(file, 'utf8')).toBe('before');
        } finally {
          await chmod(rootDir, 0o700);
        }
      } finally {
        await session.close();
      }
    },
  );

  it.skipIf(process.platform !== 'darwin')(
    'restores a nested file when the workspace root is near the pathname limit',
    async () => {
      let base = await realpath(rootDir);
      while (Buffer.byteLength(base) < 800) base = join(base, 'd'.repeat(100));
      const suffix = '/openai-agents-sandbox-XXXXXX';
      base = join(
        base,
        'b'.repeat(1018 - Buffer.byteLength(base + suffix) - 1),
      );
      await mkdir(base, { recursive: true });
      const client = new UnixLocalSandboxClient({ workspaceBaseDir: base });
      const session = await client.create(new Manifest());
      const root = session.state.workspaceRootPath;
      try {
        await mkdir(join(root, 'd'));
        await mkdir(join(root, 'Long'));
        await writeFile(join(root, 'note'), 'top level');
        const file = join(root, 'd', 'f');
        await writeFile(file, 'before');
        const archive = await session.persistWorkspace();
        await writeFile(file, 'after');
        await chmod(base, 0o555);
        try {
          await session.hydrateWorkspace(archive);
          expect(await readFile(file, 'utf8')).toBe('before');
          expect(await readdir(join(root, 'Long'))).toEqual([]);
          expect(await readFile(join(root, 'note'), 'utf8')).toBe('top level');
        } finally {
          await chmod(base, 0o700);
        }
      } finally {
        await session.close();
      }
    },
  );

  it('rejects local workspace archive hydration over resource limits', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'one.txt': {
            type: 'file',
            content: '1',
          },
          'two.txt': {
            type: 'file',
            content: '2',
          },
        },
      }),
    );

    const archive = await session.persistWorkspace();

    await expect(
      session.hydrateWorkspace(archive, {
        archiveLimits: {
          maxInputBytes: null,
          maxExtractedBytes: null,
          maxMembers: 1,
        },
      }),
    ).rejects.toMatchObject({
      details: {
        reason: 'archive member count exceeds limit',
        limit: 1,
        actual: 2,
        member: 'two.txt',
      },
    });
    await expect(
      session.hydrateWorkspace(archive, {
        archiveLimits: {
          maxInputBytes: null,
          maxExtractedBytes: null,
          maxMembers: 2,
        },
      }),
    ).resolves.toBeUndefined();

    await session.close();
  });

  it('rejects read-only local bind mounts because host symlinks cannot enforce them', async () => {
    const sourceDir = join(rootDir, 'bind-source');
    await mkdir(sourceDir);
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });

    await expect(
      client.create(
        new Manifest({
          entries: {
            external: {
              type: 'mount',
              source: sourceDir,
              mountStrategy: { type: 'local_bind' },
            },
          },
        }),
      ),
    ).rejects.toThrow(/cannot enforce read-only local bind mounts/);
  });

  it('allows filesystem helpers to use extra path grants', async () => {
    const readGrantDir = join(rootDir, 'read-grant');
    const writeGrantDir = join(rootDir, 'write-grant');
    const outsideDir = join(rootDir, 'outside');
    await mkdir(readGrantDir);
    await mkdir(writeGrantDir);
    await mkdir(outsideDir);
    await writeFile(join(readGrantDir, 'input.txt'), 'granted\n');
    await writeFile(join(outsideDir, 'secret.txt'), 'blocked\n');

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [
          {
            path: readGrantDir,
            readOnly: true,
          },
          {
            path: writeGrantDir,
          },
        ],
      }),
    );

    expect(await session.pathExists(join(readGrantDir, 'input.txt'))).toBe(
      true,
    );
    await expect(
      session.pathExists(join(outsideDir, 'secret.txt')),
    ).rejects.toThrow(/escapes the workspace root/);

    const editor = session.createEditor();
    await expect(
      editor.createFile({
        type: 'create_file',
        path: join(readGrantDir, 'blocked.txt'),
        diff: '+blocked',
      }),
    ).rejects.toThrow(/read-only extra path grant/);

    await editor.createFile({
      type: 'create_file',
      path: join(writeGrantDir, 'created.txt'),
      diff: '+created',
    });
    expect(await readFile(join(writeGrantDir, 'created.txt'), 'utf8')).toBe(
      'created',
    );
  });

  it('allows view_image only for explicitly granted absolute paths', async () => {
    const grantedDir = join(rootDir, 'granted-images');
    await mkdir(grantedDir);
    const grantedImagePath = join(grantedDir, 'granted.png');
    const ungrantedImagePath = join(
      rootDir,
      'ungranted-images',
      'ungranted.png',
    );
    await writeFile(grantedImagePath, ONE_BY_ONE_PNG);

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [{ path: grantedDir, readOnly: true }],
      }),
    );

    await expect(
      session.viewImage({ path: grantedImagePath }),
    ).resolves.toMatchObject({
      type: 'image',
      image: {
        data: expect.any(Uint8Array),
        mediaType: 'image/png',
      },
    });
    await expect(
      session.viewImage({ path: ungrantedImagePath }),
    ).rejects.toThrow(/escapes the workspace root/);
  });

  it('rejects symlink escapes in filesystem helpers', async () => {
    const outsideDir = join(rootDir, 'outside');
    await mkdir(outsideDir);
    await writeFile(join(outsideDir, 'secret.png'), ONE_BY_ONE_PNG);
    await writeFile(join(outsideDir, 'secret.txt'), 'outside\n');

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());
    await symlink(outsideDir, join(session.state.workspaceRootPath, 'escape'));
    await symlink(
      join(outsideDir, 'secret.txt'),
      join(session.state.workspaceRootPath, 'secret-link.txt'),
    );

    await expect(session.pathExists('escape/secret.png')).rejects.toThrow(
      /escapes the workspace root/,
    );
    await expect(
      session.viewImage({ path: 'escape/secret.png' }),
    ).rejects.toThrow(/escapes the workspace root/);

    const editor = session.createEditor();
    await expect(
      editor.createFile({
        type: 'create_file',
        path: 'escape/created.txt',
        diff: '+created',
      }),
    ).rejects.toThrow(/escapes the workspace root/);
    await expect(
      editor.updateFile({
        type: 'update_file',
        path: 'secret-link.txt',
        diff: '@@\n-outside\n+patched\n',
      }),
    ).rejects.toThrow(/escapes the workspace root/);

    await expect(
      readFile(join(outsideDir, 'created.txt'), 'utf8'),
    ).rejects.toThrow();
    expect(await readFile(join(outsideDir, 'secret.txt'), 'utf8')).toBe(
      'outside\n',
    );
  });

  it('rejects symlink escapes during materialization', async () => {
    const outsideDir = join(rootDir, 'outside');
    await mkdir(outsideDir);
    await writeFile(join(outsideDir, 'target.txt'), 'outside\n');

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());
    await symlink(outsideDir, join(session.state.workspaceRootPath, 'escape'));

    await expect(
      session.materializeEntry({
        path: 'escape/created.txt',
        entry: {
          type: 'file',
          content: 'created\n',
        },
      }),
    ).rejects.toThrow(/escapes the workspace root/);
    await expect(
      readFile(join(outsideDir, 'created.txt'), 'utf8'),
    ).rejects.toThrow();

    await mkdir(join(session.state.workspaceRootPath, 'data'));
    await symlink(
      join(outsideDir, 'target.txt'),
      join(session.state.workspaceRootPath, 'data', 'target.txt'),
    );

    await expect(
      session.materializeEntry({
        path: 'data/target.txt',
        entry: {
          type: 'file',
          content: 'patched\n',
        },
      }),
    ).rejects.toThrow(/symbolic link/);
    expect(await readFile(join(outsideDir, 'target.txt'), 'utf8')).toBe(
      'outside\n',
    );
  });

  it('rejects credentialed mount mutations before resolving runAs', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    await expect(
      session.materializeEntry({
        path: 'remote',
        entry: s3Mount({
          bucket: 'private',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountStrategy: inContainerMountStrategy(),
        }),
        runAs: 'missing-sandbox-user',
      }),
    ).rejects.toBeInstanceOf(SandboxMountError);
    expect(session.state.manifest.entries).not.toHaveProperty('remote');
  });

  it('supports apply_patch and view_image inside the sandbox', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'hello sandbox\n',
          },
          'pixel.png': {
            type: 'file',
            content: ONE_BY_ONE_PNG,
          },
          'vector.svg': {
            type: 'file',
            content:
              '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>',
          },
        },
      }),
    );

    await session.createEditor().updateFile({
      type: 'update_file',
      path: 'notes.txt',
      diff: '@@\n-hello sandbox\n+hello patched\n',
      moveTo: 'renamed/notes.txt',
    });
    await expect(
      session.createEditor().createFile({
        type: 'create_file',
        path: 'renamed/notes.txt',
        diff: '+overwrite\n',
      }),
    ).rejects.toThrow(/EEXIST|file already exists/i);

    const initialOutput = await session.execCommand({
      cmd: 'test ! -e notes.txt; cat renamed/notes.txt',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 500,
    });
    const sessionId = Number(
      initialOutput.match(/Process running with session ID (\d+)/)?.[1],
    );
    const output = Number.isFinite(sessionId)
      ? `${initialOutput}${await writeUntilExit(
          {
            writeStdin: (args) => session.writeStdin(args),
          },
          sessionId,
          '',
        )}`
      : initialOutput;
    const image = await session.viewImage({
      path: 'pixel.png',
    });
    const svg = await session.viewImage({
      path: 'vector.svg',
    });

    expect(output).toContain('hello patched');
    expect(image).toMatchObject({
      type: 'image',
      image: {
        data: expect.any(Uint8Array),
        mediaType: 'image/png',
      },
    });
    expect(svg).toMatchObject({
      type: 'image',
      image: {
        data: expect.any(Uint8Array),
        mediaType: 'image/svg+xml',
      },
    });
  });

  it('validates raster content while preserving SVG filename compatibility', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'fake.png': {
            type: 'file',
            content: 'not an image\n',
          },
          'payload.bin': {
            type: 'file',
            content: ONE_BY_ONE_PNG,
          },
          'commented.svg': {
            type: 'file',
            content: '<!-- generated -->\n<svg></svg>',
          },
          'vector.svgz': {
            type: 'file',
            content: Uint8Array.from(gzipSync('<svg></svg>')),
          },
        },
      }),
    );

    await expect(session.viewImage({ path: 'fake.png' })).rejects.toThrow(
      'Unsupported image format for view_image: fake.png',
    );
    await expect(
      session.viewImage({ path: 'payload.bin' }),
    ).resolves.toMatchObject({
      type: 'image',
      image: { mediaType: 'image/png' },
    });
    await expect(
      session.viewImage({ path: 'commented.svg' }),
    ).resolves.toMatchObject({
      type: 'image',
      image: { mediaType: 'image/svg+xml' },
    });
    await expect(
      session.viewImage({ path: 'vector.svgz' }),
    ).resolves.toMatchObject({
      type: 'image',
      image: { mediaType: 'image/svg+xml' },
    });
  });

  it('applies stacked anchors through the sandbox editor', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'stacked.py': {
            type: 'file',
            content: [
              'class First',
              '    def target():',
              '        return 0',
              '',
              'class Second',
              '    def helper():',
              '        pass',
              '',
              '    def target():',
              '        pass',
              '',
            ].join('\n'),
          },
        },
      }),
    );

    await session.createEditor().updateFile({
      type: 'update_file',
      path: 'stacked.py',
      diff: [
        '@@ class Second',
        '@@     def target():',
        '-        pass',
        '+        return 1',
      ].join('\n'),
    });

    await expect(
      readFile(join(session.state.workspaceRootPath, 'stacked.py'), 'utf8'),
    ).resolves.toBe(
      [
        'class First',
        '    def target():',
        '        return 0',
        '',
        'class Second',
        '    def helper():',
        '        pass',
        '',
        '    def target():',
        '        return 1',
        '',
      ].join('\n'),
    );
  });

  it('leaves the file unchanged when a later hunk is ambiguous before a bare marker', async () => {
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const original = 'group\na\nsetup\nb\nother\na\ngroup\na\n';
    const session = await client.create(
      new Manifest({
        entries: { 'groups.txt': { type: 'file', content: original } },
      }),
    );

    await expect(
      session.createEditor().updateFile({
        type: 'update_file',
        path: 'groups.txt',
        diff: '@@ setup\n-b\n+B\n@@ group\n@@\n-a\n+A\n',
      }),
    ).rejects.toThrow('Ambiguous anchor');
    await expect(
      readFile(join(session.state.workspaceRootPath, 'groups.txt'), 'utf8'),
    ).resolves.toBe(original);
  });

  it('rejects hostPath before applying a manifest delta', async () => {
    const client = new UnixLocalSandboxClient({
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
              readOnly: true,
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({
      code: 'unsupported_feature',
      details: {
        provider: 'UnixLocalSandboxClient',
        feature: 'manifest.extraPathGrants.hostPath',
        path: '/mnt/shared-data',
      },
    });
    expect(session.state.manifest.extraPathGrants).toEqual([]);

    await session.close();
  });

  it('supports incremental filesystem operations and manifest application', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        remoteMountCommandAllowlist: ['cat'],
      }),
    );

    expect(session.supportsPty()).toBe(true);
    expect(await session.pathExists('missing.txt')).toBe(false);
    expect(() => session.resolveSandboxPath('../outside.txt')).toThrow(
      /must not escape root/,
    );
    expect(session.resolveSandboxPath('..data')).toBe(
      join(session.state.workspaceRootPath, '..data'),
    );
    await expect(
      session.execCommand({
        cmd: 'pwd',
        workdir: '/tmp',
      }),
    ).rejects.toThrow(/escapes the workspace root/);
    expect(await session.writeStdin({ sessionId: 999 })).toContain(
      'session not found: 999',
    );

    await session.materializeEntry({
      path: 'nested/materialized.txt',
      entry: {
        type: 'file',
        content: 'materialized\n',
      },
    });
    expect(await session.pathExists('nested/materialized.txt')).toBe(true);
    expect(session.state.manifest.remoteMountCommandAllowlist).toEqual(['cat']);
    await session.materializeEntry({
      path: '..config',
      entry: {
        type: 'file',
        content: 'valid top-level dot path\n',
      },
    });
    expect(await session.pathExists('..config')).toBe(true);

    const editor = session.createEditor();
    await editor.createFile({
      type: 'create_file',
      path: 'created/file.txt',
      diff: '+created',
    });
    await editor.deleteFile({
      type: 'delete_file',
      path: 'created/file.txt',
    });
    expect(await session.pathExists('created/file.txt')).toBe(false);

    await session.applyManifest(
      new Manifest({
        entries: {
          'applied.txt': {
            type: 'file',
            content: 'applied\n',
          },
        },
        environment: {
          APPLIED_VALUE: 'yes',
        },
      }),
    );
    const output = await session.execCommand({
      cmd: 'printf "%s\\n" "$APPLIED_VALUE"; cat applied.txt nested/materialized.txt',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 2_000,
    });

    expect(output).toContain('yes');
    expect(output).toContain('applied');
    expect(output).toContain('materialized');
    expect(session.state.manifest.remoteMountCommandAllowlist).toEqual(['cat']);
    await expect(session.viewImage({ path: 'missing.png' })).rejects.toThrow(
      /Image file not found/,
    );
    await expect(session.viewImage({ path: 'nested' })).rejects.toThrow(
      /Image path is not a file/,
    );
    await expect(session.viewImage({ path: 'applied.txt' })).rejects.toThrow(
      /Unsupported image format/,
    );
    expect(() => session.resolveSandboxPath('/tmp')).toThrow(
      /escapes the workspace root/,
    );
  });

  it('resolves localhost endpoints for exposed ports', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      exposedPorts: [4173, 4173],
      snapshot: new NoopSnapshotSpec(),
    });
    const session = await client.create(new Manifest());

    const endpoint = await session.resolveExposedPort(4173);

    expect(session.state.configuredExposedPorts).toEqual([4173]);
    expect(endpoint).toEqual({
      host: '127.0.0.1',
      port: 4173,
      tls: false,
      query: '',
    });
    expect(session.state.exposedPorts).toEqual({
      '4173': endpoint,
    });
    expect(urlForExposedPort(endpoint, 'http')).toBe('http://127.0.0.1:4173/');
    expect(urlForExposedPort(endpoint, 'ws')).toBe('ws://127.0.0.1:4173/');
    await expect(session.resolveExposedPort(3000)).rejects.toThrow(
      /was not configured to expose port 3000/,
    );
    await expect(session.resolveExposedPort(0)).rejects.toThrow(
      /Exposed ports must be integers between 1 and 65535/,
    );

    const serialized = await client.serializeSessionState(session.state);
    expect(serialized.configuredExposedPorts).toEqual([4173]);
    const roundTripped = await client.deserializeSessionState(serialized);
    expect(roundTripped.configuredExposedPorts).toEqual([4173]);
  });

  it('accepts absolute sandbox paths when the manifest root is slash', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        root: '/',
        entries: {
          'tmp/notes.txt': {
            type: 'file',
            content: 'root path\n',
          },
        },
      }),
    );

    expect(session.resolveSandboxPath('/tmp/notes.txt')).toBe(
      join(session.state.workspaceRootPath, 'tmp/notes.txt'),
    );
    expect(await session.pathExists('/tmp/notes.txt')).toBe(true);

    const absoluteOutput = await session.execCommand({
      cmd: 'cat /tmp/notes.txt',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 2_000,
    });
    expect(absoluteOutput).toContain('root path');

    const output = await session.execCommand({
      cmd: 'printf "%s" "$PWD"',
      workdir: '/tmp',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 2_000,
    });

    expect(output).toContain('/tmp');
    await expect(session.pathExists('/../outside.txt')).rejects.toThrow(
      /must not escape root/,
    );
  });

  it.each(['local', 'remote'] as const)(
    'reapplies manifest sticky intent when restoring a %s snapshot',
    async (type) => {
      const client = new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
        snapshot:
          type === 'local'
            ? { type, baseDir: rootDir }
            : { type, store: new InMemoryRemoteSnapshotStore() },
      });
      const session = await client.create(
        new Manifest({
          entries: {
            parent: {
              type: 'dir',
              children: {
                shared: {
                  type: 'dir',
                  permissions: 'drwxrwxrwt',
                  children: {
                    'value.txt': { type: 'file', content: 'original' },
                  },
                },
                deleted: { type: 'dir', permissions: 'drwxrwxrwt' },
                replaced: {
                  type: 'dir',
                  permissions: 'drwxrwxrwt',
                  children: {
                    nested: { type: 'dir', permissions: 'drwxrwxrwt' },
                  },
                },
                ordinary: { type: 'dir', permissions: 0o777 },
              },
            },
          },
        }),
      );
      let restored: UnixLocalSandboxSession | undefined;
      try {
        const parent = join(session.state.workspaceRootPath, 'parent');
        // The manifest policy intentionally reinstates sticky after runtime removal.
        await chmod(join(parent, 'shared'), 0o777);
        await writeFile(join(parent, 'shared/value.txt'), 'snapshot contents');
        await rm(join(parent, 'deleted'), { recursive: true });
        await rm(join(parent, 'replaced'), { recursive: true });
        await writeFile(join(parent, 'replaced'), 'now a file');
        const serialized = JSON.parse(
          JSON.stringify(await client.serializeSessionState(session.state)),
        );
        await rm(session.state.workspaceRootPath, {
          recursive: true,
          force: true,
        });
        restored = await client.resume(
          await client.deserializeSessionState(serialized),
        );
        const restoredParent = join(restored.state.workspaceRootPath, 'parent');
        const mode = (await stat(join(restoredParent, 'shared'))).mode & 0o7777;
        expect(mode).toBe((0o777 & ~process.umask()) | 0o1000);
        expect(
          (await stat(join(restoredParent, 'ordinary'))).mode & 0o7777,
        ).toBe(0o777 & ~process.umask());
        expect(
          await readFile(join(restoredParent, 'shared/value.txt'), 'utf8'),
        ).toBe('snapshot contents');
        await expect(
          stat(join(restoredParent, 'deleted')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readFile(join(restoredParent, 'replaced'), 'utf8')).toBe(
          'now a file',
        );
        expect(
          (await stat(join(restoredParent, 'replaced'))).mode & 0o1000,
        ).toBe(0);
      } finally {
        await restored?.close();
        await session.close();
      }
    },
  );

  it('reattaches to a live workspace and falls back to a local snapshot restore', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'before\n',
          },
        },
      }),
      {
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      },
    );

    await session.createEditor().updateFile({
      type: 'update_file',
      path: 'notes.txt',
      diff: '@@\n-before\n+after\n',
    });

    const serialized = await client.serializeSessionState(session.state);
    const reattached = await client.resume(
      await client.deserializeSessionState(serialized),
    );
    const reattachedOutput = await reattached.execCommand({
      cmd: 'cat notes.txt',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 500,
    });
    const completedReattachedOutput = await collectActiveCommandOutput(
      reattached,
      reattachedOutput,
    );

    expect(completedReattachedOutput).toContain('after');

    const priorWorkspaceRoot = session.state.workspaceRootPath;
    await rm(priorWorkspaceRoot, { recursive: true, force: true });
    const restored = await client.resume(
      await client.deserializeSessionState(serialized),
    );
    const restoredOutput = await restored.execCommand({
      cmd: 'cat notes.txt',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 500,
    });
    const completedRestoredOutput = await collectActiveCommandOutput(
      restored,
      restoredOutput,
    );

    expect(restored.state.workspaceRootPath).not.toBe(priorWorkspaceRoot);
    expect(restored.state.snapshotSpec).toEqual({
      type: 'local',
      baseDir: rootDir,
    });
    expect(completedRestoredOutput).toContain('after');
  });

  it('restores a local snapshot over a drifted live workspace', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'before\n',
          },
        },
      }),
      {
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      },
    );

    await session.createEditor().updateFile({
      type: 'update_file',
      path: 'notes.txt',
      diff: '@@\n-before\n+snapshot\n',
    });

    const serialized = await client.serializeSessionState(session.state);
    expect(serialized.snapshotFingerprint).toEqual(expect.any(String));
    expect(serialized.snapshotFingerprintVersion).toBe(
      'workspace_tree_sha256_v1',
    );

    await writeFile(
      join(session.state.workspaceRootPath, 'notes.txt'),
      'drifted\n',
      'utf8',
    );

    const restored = await client.resume(
      await client.deserializeSessionState(serialized),
    );
    const initialRestoredOutput = await restored.execCommand({
      cmd: 'cat notes.txt',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 500,
    });
    const restoredOutput = await collectActiveCommandOutput(
      restored,
      initialRestoredOutput,
    );

    expect(restored.state.workspaceRootPath).toBe(
      session.state.workspaceRootPath,
    );
    expect(restoredOutput).toContain('snapshot');
    expect(restoredOutput).not.toContain('drifted');
  });

  it('serializes persistent state without ephemeral manifest data', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'keep.txt': {
            type: 'file',
            content: 'keep\n',
          },
          'tmp.txt': {
            type: 'file',
            content: 'tmp\n',
            ephemeral: true,
          },
          dir: {
            type: 'dir',
            children: {
              'nested.tmp': {
                type: 'file',
                content: 'nested\n',
                ephemeral: true,
              },
            },
          },
        },
        environment: {
          KEEP_ENV: 'keep',
          SECRET_ENV: {
            value: 'secret',
            ephemeral: true,
          },
        },
      }),
      {
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      },
    );
    session.state.environment.KEEP_ENV = 'runtime-keep';
    session.state.environment.RUNTIME_ENV = 'runtime-only';
    session.state.environment.SECRET_ENV = 'runtime-secret';

    const firstSerialized = await client.serializeSessionState(session.state);
    const firstSnapshot = firstSerialized.snapshot as {
      type: 'local';
      path: string;
    };
    await expect(
      stat(join(firstSnapshot.path, 'keep.txt')),
    ).resolves.toBeTruthy();

    const serialized = await client.serializeSessionState(session.state);
    const serializedManifest = serialized.manifest as Manifest;
    const snapshot = serialized.snapshot as { type: 'local'; path: string };

    expect(serializedManifest.entries).toHaveProperty('keep.txt');
    expect(serializedManifest.entries).toHaveProperty('dir');
    expect(serializedManifest.entries).not.toHaveProperty('tmp.txt');
    expect(
      (
        serializedManifest.entries.dir as {
          children: Record<string, unknown>;
        }
      ).children,
    ).not.toHaveProperty('nested.tmp');
    expect(serialized.environment).toEqual({
      KEEP_ENV: 'runtime-keep',
      RUNTIME_ENV: 'runtime-only',
    });
    const resumed = await client.resume(
      await client.deserializeSessionState(serialized),
    );
    const output = await resumed.execCommand({
      cmd: 'printf "%s:%s:%s\\n" "$KEEP_ENV" "$RUNTIME_ENV" "$SECRET_ENV"',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 500,
    });

    expect(output).toContain('runtime-keep:runtime-only:');
    expect(output).not.toContain('runtime-secret');
    expect(snapshot).toMatchObject({
      type: 'local',
    });
    expect(snapshot.path).not.toBe(firstSnapshot.path);
    await expect(stat(firstSnapshot.path)).rejects.toThrow();
    await expect(stat(join(snapshot.path, 'keep.txt'))).resolves.toBeTruthy();
    await expect(stat(join(snapshot.path, 'tmp.txt'))).rejects.toThrow();
    await expect(stat(join(snapshot.path, 'dir/nested.tmp'))).rejects.toThrow();
  });

  it('requires trusted binding before re-resolving persisted environment references', async () => {
    let currentSecret = 'activity-secret';
    class LocalSecretReference extends EnvValueReference {
      static readonly type = 'test.local_secret_reference';

      constructor(readonly key: string) {
        super();
      }

      serialize(): Record<string, unknown> {
        return { key: this.key };
      }

      async resolve(): Promise<string> {
        return `${currentSecret}:${this.key}`;
      }
    }
    const unregister = registerEnvValueReference(
      LocalSecretReference,
      (payload) => {
        if (typeof payload.key !== 'string') {
          throw new TypeError('Local secret reference key must be a string.');
        }
        return new LocalSecretReference(payload.key);
      },
    );
    try {
      const client = new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      });
      const session = await client.create(
        new Manifest({
          environment: {
            TOKEN: new LocalSecretReference('openai-key'),
          },
        }),
      );

      const serialized = await client.serializeSessionState(session.state);
      const serializedJson = JSON.stringify(serialized);
      expect(serializedJson).not.toContain('activity-secret');
      expect(JSON.parse(serializedJson).manifest).toMatchObject({
        environment: {
          TOKEN: {
            type: LocalSecretReference.type,
            key: 'openai-key',
          },
        },
      });
      expect(serialized.environment).toEqual({});

      currentSecret = 'worker-secret';
      await expect(
        client.deserializeSessionState(JSON.parse(serializedJson)),
      ).rejects.toThrow(/trusted manifest/);
      const restoredState = await client.deserializeSessionState({
        ...JSON.parse(serializedJson),
        manifest: {
          ...JSON.parse(serializedJson).manifest,
          environment: session.state.manifest.environment,
        },
      });
      expect(restoredState.manifest.environment.TOKEN).toBeInstanceOf(
        LocalSecretReference,
      );
      expect(restoredState.environment).toEqual({
        TOKEN: 'worker-secret:openai-key',
      });

      const restored = await client.resume(restoredState);
      const output = await restored.execCommand({
        cmd: 'printf "%s\\n" "$TOKEN"',
        shell: '/bin/sh',
        login: false,
        yieldTimeMs: 500,
      });
      expect(output).toContain('worker-secret:openai-key');
    } finally {
      unregister();
    }
  });

  it('excludes an ephemeral root entry from local snapshots', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          '.': {
            type: 'dir',
            ephemeral: true,
            children: {
              'keep.txt': {
                type: 'file',
                content: 'skip root\n',
              },
              dir: {
                type: 'dir',
                children: {
                  'nested.txt': {
                    type: 'file',
                    content: 'skip nested\n',
                  },
                },
              },
            },
          },
        },
      }),
      {
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      },
    );

    const serialized = await client.serializeSessionState(session.state);
    const snapshot = serialized.snapshot as { type: 'local'; path: string };

    await expect(stat(join(snapshot.path, 'keep.txt'))).rejects.toThrow();
    await expect(stat(join(snapshot.path, 'dir'))).rejects.toThrow();
  });

  it('calls custom mount materializers once per mount target', async () => {
    const workspaceRootPath = join(rootDir, 'workspace');
    await mkdir(workspaceRootPath, { recursive: true });
    const calls: Array<{ logicalPath: string; source?: string }> = [];
    const manifest = new Manifest({
      entries: {
        data: {
          type: 'mount',
          mountStrategy: { type: 'in_container' },
        },
      },
    });

    await materializeLocalWorkspaceManifestMounts(manifest, workspaceRootPath, {
      supportsMount: () => true,
      materializeMount: async ({ logicalPath, entry }) => {
        calls.push({
          logicalPath,
          source: entry.type === 'mount' ? entry.source : undefined,
        });
      },
    });

    expect(calls).toEqual([{ logicalPath: 'data', source: undefined }]);
  });

  it('materializes parent mount targets before nested targets', async () => {
    const workspaceRootPath = join(rootDir, 'workspace');
    await mkdir(workspaceRootPath, { recursive: true });
    const calls: string[] = [];
    const manifest = new Manifest({
      entries: {
        parent: {
          type: 'mount',
          mountPath: 'mounted',
          mountStrategy: { type: 'in_container' },
        },
        child: {
          type: 'mount',
          mountPath: 'mounted/cache',
          mountStrategy: { type: 'in_container' },
        },
        other: {
          type: 'mount',
          mountStrategy: { type: 'in_container' },
        },
      },
    });

    await materializeLocalWorkspaceManifestMounts(manifest, workspaceRootPath, {
      supportsMount: () => true,
      materializeMount: async ({ logicalPath }) => {
        calls.push(logicalPath);
      },
    });

    expect(calls).toEqual(['parent', 'other', 'child']);
  });

  it('materializes initial manifest mounts after normal entries in parent-first order', async () => {
    const workspaceRootPath = join(rootDir, 'workspace');
    const calls: string[] = [];
    const manifest = new Manifest({
      entries: {
        child: {
          type: 'mount',
          mountPath: 'mounted/cache',
          mountStrategy: { type: 'in_container' },
        },
        notes: {
          type: 'file',
          content: 'notes',
        },
        parent: {
          type: 'mount',
          mountPath: 'mounted',
          mountStrategy: { type: 'in_container' },
        },
      },
    });

    await materializeLocalWorkspaceManifest(manifest, workspaceRootPath, {
      supportsMount: () => true,
      materializeMount: async ({ logicalPath }) => {
        calls.push(logicalPath);
      },
    });

    expect(await readFile(join(workspaceRootPath, 'notes'), 'utf8')).toBe(
      'notes',
    );
    expect(calls).toEqual(['parent', 'child']);
  });

  it('uses the stable default local snapshot directory when baseDir is omitted', async () => {
    const originalSnapshotDir = process.env.OPENAI_AGENTS_SANDBOX_SNAPSHOT_DIR;
    const snapshotBaseDir = join(rootDir, 'stable-snapshots');
    process.env.OPENAI_AGENTS_SANDBOX_SNAPSHOT_DIR = snapshotBaseDir;

    try {
      const client = new UnixLocalSandboxClient({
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

  it('does not follow symlinks when creating local snapshots', async () => {
    const hostSecretPath = join(rootDir, 'host-secret.txt');
    await writeFile(hostSecretPath, 'host secret\n', 'utf8');

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'safe.txt': {
            type: 'file',
            content: 'safe\n',
          },
        },
      }),
      {
        snapshot: {
          type: 'local',
          baseDir: rootDir,
        },
      },
    );
    await symlink(
      hostSecretPath,
      join(session.state.workspaceRootPath, 'link'),
    );

    const serialized = await client.serializeSessionState(session.state);
    const snapshot = serialized.snapshot as { type: 'local'; path: string };

    await expect(lstat(join(snapshot.path, 'safe.txt'))).resolves.toBeTruthy();
    await expect(lstat(join(snapshot.path, 'link'))).rejects.toThrow();
    await expect(
      readFile(join(snapshot.path, 'link'), 'utf8'),
    ).rejects.toThrow();
  });

  it('skips and clears local snapshots for noop snapshot specs', async () => {
    const client = new UnixLocalSandboxClient({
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
            content: 'keep\n',
          },
        },
      }),
    );

    const firstSerialized = await client.serializeSessionState(session.state);
    const firstSnapshot = firstSerialized.snapshot as {
      type: 'local';
      path: string;
    };
    await expect(
      stat(join(firstSnapshot.path, 'notes.txt')),
    ).resolves.toBeTruthy();

    session.state.snapshotSpec = new NoopSnapshotSpec();
    const serialized = await client.serializeSessionState(session.state);

    expect(serialized.snapshotSpec).toEqual({ type: 'noop' });
    expect(serialized.snapshot).toBeNull();
    await expect(stat(firstSnapshot.path)).rejects.toThrow();

    const priorWorkspaceRoot = session.state.workspaceRootPath;
    await rm(priorWorkspaceRoot, { recursive: true, force: true });
    await expect(
      client.resume(await client.deserializeSessionState(serialized)),
    ).rejects.toThrow(/no local snapshot could be restored/);
  });

  it('keeps named remote snapshots save-only by default without exists', async () => {
    const backing = new InMemoryRemoteSnapshotStore();
    const store = {
      load: vi.fn(backing.load.bind(backing)),
      save: backing.save.bind(backing),
    };
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: { type: 'remote', id: 'project', store },
    });
    const first = await client.create(
      new Manifest({ entries: { note: { type: 'file', content: 'old' } } }),
    );
    await client.serializeSessionState(first.state);
    await first.close();
    const second = await client.create(new Manifest());
    expect(await second.pathExists('note')).toBe(false);
    expect(store.load).not.toHaveBeenCalled();
    await second.close();
  });

  it('restores default modes only for matching manifest entries', async () => {
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const manifest = new Manifest({
      entries: {
        bin: {
          type: 'dir',
          children: { 'run.sh': { type: 'file', content: '#!/bin/sh\n' } },
        },
      },
    });
    const snapshot = {
      type: 'remote' as const,
      id: 'project',
      store: new InMemoryRemoteSnapshotStore(),
      restoreOnCreate: true,
    };
    const first = await client.create({ manifest, snapshot });
    const root = first.state.workspaceRootPath;
    expect((await stat(join(root, 'bin/run.sh'))).mode & 0o777).toBe(0o755);
    await writeFile(join(root, 'bin/output'), 'saved');
    await client.serializeSessionState(first.state);
    await first.close();

    const second = await client.create({ manifest, snapshot });
    try {
      const bin = join(second.state.workspaceRootPath, 'bin');
      expect((await stat(bin)).mode & 0o777).toBe(0o755);
      expect((await stat(join(bin, 'run.sh'))).mode & 0o777).toBe(0o755);
      expect((await stat(join(bin, 'output'))).mode & 0o111).toBe(0);
    } finally {
      await second.close();
    }
  });

  it('skips default modes on native aliases of a bind without following the link', async () => {
    const source = join(rootDir, 'source');
    await mkdir(source);
    const ignoresCase = await pathExists(join(rootDir, 'Source'));
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'remote',
        id: 'project',
        store: new InMemoryRemoteSnapshotStore(),
        restoreOnCreate: true,
      },
    });
    const manifest = new Manifest({
      entries: {
        Data: {
          type: 'dir',
          children: { input: { type: 'file', content: 'placeholder' } },
        },
        external: {
          type: 'mount',
          source,
          readOnly: false,
          mountPath: 'data',
          mountStrategy: { type: 'local_bind' },
        },
      },
    });
    const first = await client.create(manifest);
    await client.serializeSessionState(first.state);
    await first.close();
    await writeFile(join(source, 'input'), 'bound');
    await chmod(join(source, 'input'), 0o600);
    await chmod(source, 0o700);
    const second = await client.create(manifest);
    try {
      const root = second.state.workspaceRootPath;
      expect(await readFile(join(root, 'data/input'), 'utf8')).toBe('bound');
      expect((await stat(source)).mode & 0o777).toBe(0o700);
      expect((await stat(join(source, 'input'))).mode & 0o777).toBe(0o600);
      if (!ignoresCase) {
        expect(await readFile(join(root, 'Data/input'), 'utf8')).toBe(
          'placeholder',
        );
        expect((await stat(join(root, 'Data/input'))).mode & 0o777).toBe(0o755);
      }
    } finally {
      await second.close();
    }
  });

  it('restores the saved tree with current ephemeral inputs and binds', async () => {
    const store = new InMemoryRemoteSnapshotStore();
    const snapshot = {
      type: 'remote' as const,
      id: 'project',
      store,
      restoreOnCreate: true,
    };
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot,
    });
    const source = join(rootDir, 'source');
    await mkdir(source);
    await chmod(source, 0o755);
    const manifest = (token: string) =>
      new Manifest({
        entries: {
          note: { type: 'file', content: 'original' },
          removed: { type: 'file', content: 'remove' },
          scratch: { type: 'dir', ephemeral: true },
          'scratch/input.txt': { type: 'file', content: token },
          config: {
            type: 'dir',
            children: {
              token: { type: 'file', content: token, ephemeral: true },
            },
          },
          parent: { type: 'dir', permissions: 0o700 },
          'parent/data': {
            type: 'dir',
            permissions: 0o700,
            children: {
              live: {
                type: 'file',
                content: 'placeholder',
                permissions: 0o600,
              },
            },
          },
          external: {
            mountPath: 'parent/data',
            type: 'mount',
            source,
            readOnly: false,
            mountStrategy: { type: 'local_bind' },
          },
        },
      });
    const first = await client.create(manifest('old'));
    await writeFile(join(first.state.workspaceRootPath, 'note'), 'edited');
    await writeFile(join(first.state.workspaceRootPath, 'empty'), '');
    await rm(join(first.state.workspaceRootPath, 'removed'));
    const saved = await client.serializeSessionState(first.state);
    expect((saved.manifest as Manifest).entries).not.toHaveProperty([
      'scratch/input.txt',
    ]);
    expect((saved.manifest as Manifest).entries).toHaveProperty('note');
    expect(saved.snapshotSpec).toEqual({ type: 'remote', id: 'project' });
    await first.close();
    await writeFile(join(source, 'live'), 'current');
    await chmod(join(source, 'live'), 0o644);
    const load = vi.spyOn(store, 'load');
    const second = await client.create(manifest('current'));
    const root = second.state.workspaceRootPath;
    expect(await readFile(join(root, 'note'), 'utf8')).toBe('edited');
    expect(await readFile(join(root, 'empty'), 'utf8')).toBe('');
    expect(await second.pathExists('removed')).toBe(false);
    expect(await readFile(join(root, 'scratch/input.txt'), 'utf8')).toBe(
      'current',
    );
    expect(await readFile(join(root, 'config/token'), 'utf8')).toBe('current');
    expect(await readFile(join(root, 'parent/data/live'), 'utf8')).toBe(
      'current',
    );
    expect((await stat(join(root, 'parent'))).mode & 0o777).toBe(0o700);
    expect((await stat(source)).mode & 0o777).toBe(0o755);
    expect((await stat(join(source, 'live'))).mode & 0o777).toBe(0o644);
    expect(load).toHaveBeenCalledOnce();
    const next = await client.serializeSessionState(second.state);
    expect((next.manifest as Manifest).entries).not.toHaveProperty([
      'scratch/input.txt',
    ]);
    await second.close();
    await expect(
      client.create(
        new Manifest({
          entries: {
            note: { type: 'file', content: 'temporary', ephemeral: true },
          },
        }),
      ),
    ).rejects.toThrow(/overlaps a protected workspace path/);
  });

  it('keeps a restored workspace bound to its original store and ID', async () => {
    const store = new InMemoryRemoteSnapshotStore();
    const snapshot = {
      type: 'remote' as const,
      id: 'first',
      store,
      restoreOnCreate: true,
    };
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const first = await client.create({ snapshot });
    await client.serializeSessionState(first.state);
    await first.close();
    const restored = await client.create({ snapshot });
    const save = vi.spyOn(store, 'save');
    snapshot.id = 'other';
    snapshot.store = new InMemoryRemoteSnapshotStore();
    await client.serializeSessionState(restored.state);
    await restored.close();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'first' }));
    expect(await snapshot.store.exists({ id: 'other' })).toBe(false);
  });

  it('requires a remote snapshot ID for restoreOnCreate', async () => {
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    await expect(
      client.create({
        snapshot: { type: 'remote', store, restoreOnCreate: true },
      }),
    ).rejects.toThrow(/requires a remote snapshot ID/);
  });

  it('aborts on lookup failure or disappearance after a confirmed hit', async () => {
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const snapshot = {
      type: 'remote' as const,
      store,
      id: 'project',
      restoreOnCreate: true,
    };
    const failure = new Error('Storage unavailable');
    const exists = vi
      .spyOn(store, 'exists')
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(true);
    await expect(client.create({ snapshot })).rejects.toBe(failure);
    await expect(client.create({ snapshot })).rejects.toBeInstanceOf(
      SandboxSnapshotNotFoundError,
    );
    expect(exists).toHaveBeenCalledTimes(2);
    const loadOnly = {
      load: async () => {
        throw failure;
      },
      save: store.save.bind(store),
    };
    await expect(
      client.create({ snapshot: { ...snapshot, store: loadOnly } }),
    ).rejects.toBe(failure);
    expect(await readdir(rootDir)).toEqual([]);
  });

  it('persists and restores remote snapshots through a snapshot store', async () => {
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'remote',
        id: 'remote-snapshot',
        store,
      },
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'keep.txt': {
            type: 'file',
            content: 'keep\n',
          },
          'skip.txt': {
            type: 'file',
            content: 'skip\n',
            ephemeral: true,
          },
        },
      }),
    );

    const serialized = JSON.parse(
      JSON.stringify(await client.serializeSessionState(session.state)),
    ) as Record<string, unknown>;
    const snapshot = serialized.snapshot as { type: 'remote'; id: string };
    expect(serialized.snapshotSpec).toEqual({
      type: 'remote',
      id: 'remote-snapshot',
    });
    await rm(session.state.workspaceRootPath, { recursive: true, force: true });

    const deserialized = await client.deserializeSessionState(serialized);
    expect((deserialized.snapshotSpec as any)?.store).toBe(store);
    const restored = await client.resume(deserialized);

    expect(snapshot).toEqual({ type: 'remote', id: 'remote-snapshot' });
    await expect(
      readFile(join(restored.state.workspaceRootPath, 'keep.txt'), 'utf8'),
    ).resolves.toBe('keep\n');
    await expect(
      readFile(join(restored.state.workspaceRootPath, 'skip.txt'), 'utf8'),
    ).rejects.toThrow();
  });

  it('bounds automatic snapshot restoration unless explicitly disabled', async () => {
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const snapshot = {
      type: 'remote' as const,
      id: 'project',
      store: new InMemoryRemoteSnapshotStore(),
      restoreOnCreate: true,
    };
    const first = await client.create({ snapshot });
    await writeFile(join(first.state.workspaceRootPath, 'note'), 'saved');
    await client.serializeSessionState(first.state);
    await first.close();

    // Exercise the default input limit with a small SDK-generated archive.
    const original = DEFAULT_SANDBOX_ARCHIVE_LIMITS.maxInputBytes;
    DEFAULT_SANDBOX_ARCHIVE_LIMITS.maxInputBytes = 1;
    try {
      await expect(client.create({ snapshot })).rejects.toMatchObject({
        details: { reason: 'archive input size exceeds limit', limit: 1 },
      });
      expect(await readdir(rootDir)).toEqual([]);

      const restored = await client.create({ snapshot, archiveLimits: null });
      try {
        expect(
          await readFile(
            join(restored.state.workspaceRootPath, 'note'),
            'utf8',
          ),
        ).toBe('saved');
      } finally {
        await restored.close();
      }
    } finally {
      DEFAULT_SANDBOX_ARCHIVE_LIMITS.maxInputBytes = original;
    }
  });

  it('applies archive limits before restoring remote snapshots', async () => {
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'remote',
        id: 'remote-snapshot',
        store,
      },
      archiveLimits: {
        maxInputBytes: null,
        maxExtractedBytes: 4,
        maxMembers: null,
      },
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'keep.txt': {
            type: 'file',
            content: 'keep\n',
          },
        },
      }),
    );

    const serialized = JSON.parse(
      JSON.stringify(await client.serializeSessionState(session.state)),
    ) as Record<string, unknown>;
    await rm(session.state.workspaceRootPath, { recursive: true, force: true });

    await expect(
      client.resume(await client.deserializeSessionState(serialized)),
    ).rejects.toMatchObject({
      details: {
        reason: 'archive extracted size exceeds limit',
        limit: 4,
        actual: 5,
        member: 'keep.txt',
      },
    });
  });

  it('rejects restoring remote snapshots into a symlinked workspace root', async () => {
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
      snapshot: {
        type: 'remote',
        id: 'remote-snapshot',
        store,
      },
    });
    const session = await client.create(
      new Manifest({
        entries: {
          'keep.txt': {
            type: 'file',
            content: 'keep\n',
          },
        },
      }),
    );

    const serialized = JSON.parse(
      JSON.stringify(await client.serializeSessionState(session.state)),
    ) as Record<string, unknown>;
    const priorWorkspaceRoot = session.state.workspaceRootPath;
    const outsideDir = join(rootDir, 'outside-root');
    await mkdir(outsideDir);
    await writeFile(join(outsideDir, 'outside.txt'), 'outside\n');
    await rm(priorWorkspaceRoot, { recursive: true, force: true });
    await symlink(outsideDir, priorWorkspaceRoot);

    await expect(
      client.resume(await client.deserializeSessionState(serialized)),
    ).rejects.toThrow(/snapshot path changed while copying/);
    await expect(
      readFile(join(outsideDir, 'outside.txt'), 'utf8'),
    ).resolves.toBe('outside\n');
    await expect(
      readFile(join(outsideDir, 'keep.txt'), 'utf8'),
    ).rejects.toThrow();
  });

  it('tears down owned workspaces when the session closes', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());
    const workspaceRootPath = session.state.workspaceRootPath;

    await session.close();

    await expect(stat(workspaceRootPath)).rejects.toThrow();
  });

  it('materializes lazy skills through sandbox session hooks', async () => {
    const skillsRoot = join(rootDir, 'skills');
    const dynamicSkillDir = join(skillsRoot, 'dynamic-skill');
    await mkdir(dynamicSkillDir, { recursive: true });
    await writeFile(
      join(dynamicSkillDir, 'SKILL.md'),
      '# dynamic skill\n',
      'utf8',
    );

    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(
      new Manifest({
        extraPathGrants: [{ path: skillsRoot, readOnly: true }],
      }),
    );
    const capability = skills({
      lazyFrom: {
        source: {
          type: 'local_dir',
          src: skillsRoot,
        },
        index: [
          {
            name: 'dynamic-skill',
            description: 'dynamic',
          },
        ],
      },
    });
    capability.bind(session);
    const [tool] = capability.tools();

    const first = await (tool as any).invoke(
      undefined,
      JSON.stringify({ skill_name: 'dynamic-skill' }),
    );
    const second = await (tool as any).invoke(
      undefined,
      JSON.stringify({ skill_name: 'dynamic-skill' }),
    );
    const output = await session.execCommand({
      cmd: 'cat .agents/dynamic-skill/SKILL.md',
    });

    expect(first).toEqual({
      status: 'loaded',
      skill_name: 'dynamic-skill',
      path: '.agents/dynamic-skill',
    });
    expect(second).toEqual({
      status: 'already_loaded',
      skill_name: 'dynamic-skill',
      path: '.agents/dynamic-skill',
    });
    expect(output).toContain('# dynamic skill');
  });
});

async function writeUntilExit(
  session: {
    writeStdin(args: {
      sessionId: number;
      chars?: string;
      yieldTimeMs?: number;
    }): Promise<string>;
  },
  sessionId: number,
  chars: string,
): Promise<string> {
  let output = await session.writeStdin({
    sessionId,
    chars,
    yieldTimeMs: ACTIVE_PROCESS_POLL_MS,
  });
  let combinedOutput = output;

  for (
    let attempt = 0;
    attempt < ACTIVE_PROCESS_MAX_POLLS &&
    !output.includes('Process exited with code');
    attempt += 1
  ) {
    output = await session.writeStdin({
      sessionId,
      chars: '',
      yieldTimeMs: ACTIVE_PROCESS_POLL_MS,
    });
    combinedOutput += output;
  }

  return combinedOutput;
}

async function collectActiveCommandOutput(
  session: {
    writeStdin(args: {
      sessionId: number;
      chars?: string;
      yieldTimeMs?: number;
    }): Promise<string>;
  },
  initialOutput: string,
): Promise<string> {
  const sessionId = Number(
    initialOutput.match(/Process running with session ID (\d+)/)?.[1],
  );
  if (!Number.isFinite(sessionId)) {
    return initialOutput;
  }

  return `${initialOutput}${await writeUntilExit(session, sessionId, '')}`;
}
