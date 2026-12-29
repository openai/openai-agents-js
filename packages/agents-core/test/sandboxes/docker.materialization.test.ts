import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { skills, type Entry } from '../../src/sandbox';
import { RunContext } from '../../src/runContext';
import { shellQuote } from '../../src/sandbox/shared/shell';
import * as localWorkspace from '../../src/sandbox/sandboxes/shared/localWorkspace';
import {
  DockerSandboxClient,
  Manifest,
  NoopSnapshotSpec,
} from '../../src/sandbox/local';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

// Match the client's default image, including its GNU filesystem utilities.
const DOCKER_TEST_IMAGE = 'python:3.14-slim';
const DOCKER_CLI_TIMEOUT_MS = 30_000;
const DOCKER_TEST_TIMEOUT_MS = 180_000;
const dockerAvailable = isDockerAvailable();
const itIfDocker = dockerAvailable ? it : it.skip;

describe('Docker resource materialization', { concurrent: false }, () => {
  let rootDir: string;
  const cleanupContainerIds = new Set<string>();

  afterEach(async ({ task }) => {
    // Concurrent cases register cleanup on their own test context.
    if (task.concurrent) return;
    vi.restoreAllMocks();
    for (const containerId of cleanupContainerIds) {
      removeDockerContainer(containerId);
    }
    cleanupContainerIds.clear();

    if (rootDir) {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  itIfDocker(
    'waits for the container writer before reporting a source failure or starting the next copy',
    async () => {
      const session = await new DockerSandboxClient({
        image: DOCKER_TEST_IMAGE,
        snapshot: new NoopSnapshotSpec(),
      }).create(new Manifest());
      const cid = session.state.containerId;
      cleanupContainerIds.add(cid);
      const command = (...args: string[]) =>
        spawnSync('docker', ['exec', cid, ...args], {
          encoding: 'utf8',
          timeout: DOCKER_CLI_TIMEOUT_MS,
        });
      let pid = '';
      let signalFailure!: () => void;
      const failureReady = new Promise<void>((resolve) => {
        signalFailure = resolve;
      });
      const reader = vi.spyOn(localWorkspace, 'readLocalWorkspaceEntry');
      reader.mockImplementationOnce(async function* () {
        yield { type: 'dir', path: '' };
        await expect
          .poll(
            () => {
              pid = command(
                'python3',
                '-c',
                "import os;print(' '.join(p for p in os.listdir('/proc') if p.isdigit() and open('/proc/'+p+'/comm').read().strip()=='tar'))",
              ).stdout.trim();
              return pid;
            },
            { timeout: 10000 },
          )
          .toMatch(/^\d+$/);
        expect(
          command(
            'python3',
            '-c',
            `import os,signal;os.kill(${pid},signal.SIGSTOP)`,
          ).status,
        ).toBe(0);
        yield { type: 'file', path: 'value', content: Buffer.from('old copy') };
        signalFailure();
        throw new Error('source failed during copy');
      });
      let finished = false;
      const copy = session
        .materializeEntry({ path: 'resource', entry: { type: 'dir' } })
        .then(
          () => undefined,
          (error: unknown) => error,
        )
        .finally(() => {
          finished = true;
        });
      let successor: Promise<void> | undefined;
      try {
        await Promise.race([
          failureReady,
          copy.then(() => {
            throw new Error('Copy finished before the controlled failure');
          }),
        ]);
        successor = session.materializeEntry({
          path: 'resource/value',
          entry: { type: 'file', content: 'new copy' },
        });
        // Observe the queue while the actual container writer is paused.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(finished).toBe(false);
        expect(
          command(
            'python3',
            '-c',
            "import os;print(os.path.exists('/workspace/resource/value'))",
          ).stdout.trim(),
        ).toBe('False');
      } finally {
        if (pid)
          command(
            'python3',
            '-c',
            `import os,signal;os.kill(${pid},signal.SIGCONT)`,
          );
        const error = await copy;
        await successor;
        reader.mockRestore();
        try {
          expect(error).toBeInstanceOf(Error);
          expect(String(error)).toContain('source failed during copy');
          expect(
            Buffer.from(
              await session.readFile({ path: 'resource/value' }),
            ).toString(),
          ).toBe('new copy');
        } finally {
          await session.close();
          cleanupContainerIds.delete(cid);
        }
      }
    },
    DOCKER_TEST_TIMEOUT_MS,
  );

  itIfDocker.concurrent.for([
    ['local_dir', false, 'skill'],
    ['local_dir', true, 'skill'],
    ['dir', false, 'skill'],
    ['dir', true, 'skill'],
    ['git_repo', false, 'skill'],
    ['git_repo', true, 'skill'],
    ['local_dir', false, 'manifest'],
    ['local_dir', true, 'manifest'],
  ] as const)(
    'loads a %s resource inside Docker (path swaps: %s, route: %s)',
    { timeout: DOCKER_TEST_TIMEOUT_MS },
    async ([sourceType, race, route], { expect, onTestFinished }) => {
      const rootDir = await mkdtemp(
        join(process.cwd(), '.docker-skill-source-'),
      );
      onTestFinished(() => rm(rootDir, { recursive: true, force: true }));
      const source = join(rootDir, 'skills');
      const demo = join(source, 'demo');
      await mkdir(demo, { recursive: true });
      await writeFile(join(demo, 'SKILL.md'), 'Configured skill');
      const literalName = "quote'; $(touch INJECTED); `touch INJECTED`";
      const longName = 'ü'.repeat(80);
      // Only the non-racing cases inspect the extra files and directories.
      // Each additional entry requires multiple Docker commands per copy.
      if (!race) {
        await mkdir(join(demo, 'empty'));
        await writeFile(join(demo, literalName), 'Literal shell syntax');
        await writeFile(join(demo, longName), 'Long Unicode name');
        await writeFile(join(demo, 'asset.bin'), Buffer.from([0, 255, 128]));
        if (sourceType === 'local_dir') {
          await writeFile(join(demo, 'SKILL.md '), 'Trailing space');
          await mkdir(join(demo, ' '));
          await writeFile(join(demo, ' ', ' leading\\name\n'), 'Literal name');
        }
      }
      const outside = join(rootDir, 'host-only');
      await mkdir(join(outside, 'demo'), { recursive: true });
      const victim = join(outside, 'demo', 'SKILL.md');
      await writeFile(victim, 'host marker');
      await chmod(victim, 0o640);
      const session = await new DockerSandboxClient({
        image: DOCKER_TEST_IMAGE,
        snapshot: new NoopSnapshotSpec(),
      }).create(new Manifest());
      onTestFinished(async () => {
        try {
          await session.close();
        } catch (error) {
          removeDockerContainer(session.state.containerId);
          throw error;
        }
      }, DOCKER_TEST_TIMEOUT_MS);
      let skillSource: Entry = { type: 'local_dir', src: source };
      if (sourceType === 'dir') {
        skillSource = {
          type: 'dir',
          children: {
            demo: {
              type: 'dir',
              children: {
                'SKILL.md': { type: 'file', content: 'Configured skill' },
                ...(!race && {
                  [literalName]: {
                    type: 'file',
                    content: 'Literal shell syntax',
                  },
                  [longName]: { type: 'file', content: 'Long Unicode name' },
                  asset: {
                    type: 'local_dir',
                    src: join(demo, 'empty'),
                  },
                  empty: { type: 'dir' },
                  'asset.bin': {
                    type: 'local_file',
                    src: join(demo, 'asset.bin'),
                  },
                }),
              },
            },
          },
        };
      } else if (sourceType === 'git_repo') {
        for (const args of [
          ['init'],
          ['add', '.'],
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.invalid',
            'commit',
            '-m',
            'skill',
          ],
        ]) {
          expect(spawnSync('git', ['-C', source, ...args]).status).toBe(0);
        }
        skillSource = { type: 'git_repo', repo: `file://${source}` };
      }
      const materialization = vi.spyOn(session, 'materializeEntry');
      onTestFinished(() => {
        materialization.mockRestore();
      });
      const capability = skills({
        lazyFrom: {
          source: skillSource,
          index: [{ name: 'demo', description: 'Configured skill' }],
        },
      }).bind(session);
      const tool = capability
        .tools()
        .find((tool) => tool.name === 'load_skill');
      if (!tool || tool.type !== 'function')
        throw new Error('Missing load_skill');
      if (race) {
        const script = `import os, time, ctypes
libc = ctypes.CDLL(None, use_errno=True)
os.makedirs('/workspace/.agents', exist_ok=True)
os.symlink(${JSON.stringify(outside)}, '/workspace/agents-swap')
count = 0
deadline = time.monotonic() + 30
while time.monotonic() < deadline and not os.path.exists('/workspace/stop-swaps'):
 for delay in (.0003, .001):
  if libc.renameat2(-100, b'/workspace/.agents', -100, b'/workspace/agents-swap', 2):
   raise OSError(ctypes.get_errno(), 'renameat2 failed')
  count += 1
  time.sleep(delay)
open('/workspace/swaps-done', 'w').write(str(count))
`;
        expect(
          await session.execCommand({
            cmd: `test ! -e ${shellQuote(outside)} && echo host-unavailable`,
          }),
        ).toContain('host-unavailable');
        await session.execCommand({
          cmd: `python3 -c ${shellQuote(script)}`,
          yieldTimeMs: 100,
        });
      }
      for (let attempt = 0; attempt < (race ? 20 : 1); attempt++) {
        const result =
          route === 'skill'
            ? await tool.invoke(
                new RunContext(),
                JSON.stringify({ skill_name: 'demo' }),
              )
            : await session
                .applyManifest(
                  new Manifest({
                    entries: {
                      '.agents/demo': {
                        type: 'local_dir',
                        src: demo,
                      },
                    },
                  }),
                )
                .then(() => ({ status: 'loaded', skill_name: 'demo' }))
                .catch((error) => {
                  if (!race) throw error;
                  return String(error);
                });
        if (!race) {
          if (typeof result === 'string')
            await materialization.mock.results.at(-1)?.value;
          expect(result).toMatchObject({
            status: 'loaded',
            skill_name: 'demo',
          });
          expect(
            Buffer.from(
              await session.readFile({ path: '.agents/demo/SKILL.md' }),
            ).toString(),
          ).toBe('Configured skill');
          const copied = join(
            session.state.workspaceRootPath,
            '.agents',
            'demo',
          );
          if (sourceType === 'local_dir')
            expect(await readFile(join(copied, 'SKILL.md '), 'utf8')).toBe(
              'Trailing space',
            );
          expect(await readFile(join(copied, literalName), 'utf8')).toBe(
            'Literal shell syntax',
          );
          expect(await readFile(join(copied, longName), 'utf8')).toBe(
            'Long Unicode name',
          );
          if (typeof process.getuid === 'function') {
            expect((await stat(join(copied, 'SKILL.md'))).uid).toBe(
              process.getuid(),
            );
          }
          if (sourceType === 'local_dir') {
            expect(
              await readFile(join(copied, ' ', ' leading\\name\n'), 'utf8'),
            ).toBe('Literal name');
          }
          expect(
            Buffer.from(
              await session.readFile({ path: '.agents/demo/asset.bin' }),
            ),
          ).toEqual(Buffer.from([0, 255, 128]));
          if (sourceType !== 'git_repo')
            expect(await session.directoryExists('.agents/demo/empty')).toBe(
              true,
            );
        } else {
          // Ensure a successful earlier load does not skip all later copies.
          await session.execCommand({
            cmd: 'rm -f /workspace/.agents/demo/SKILL.md',
          });
        }
        expect(await readFile(victim, 'utf8')).toBe('host marker');
        expect((await stat(victim)).mode & 0o777).toBe(0o640);
      }
      if (race) {
        await session.execCommand({ cmd: 'touch /workspace/stop-swaps' });
        await expect
          .poll(() => session.pathExists('swaps-done'), { timeout: 10_000 })
          .toBe(true);
        expect(
          Number(
            Buffer.from(
              await session.readFile({ path: 'swaps-done' }),
            ).toString(),
          ),
        ).toBeGreaterThan(0);
      }
    },
  );

  (dockerAvailable &&
    typeof process.getuid === 'function' &&
    process.getuid() !== 0
    ? it
    : it.skip)(
    'cannot load a skill over files protected from the sandbox and SDK user',
    async () => {
      rootDir = await mkdtemp(
        join(process.cwd(), '.docker-skill-permissions-'),
      );
      await mkdir(join(rootDir, 'demo'));
      await writeFile(join(rootDir, 'demo', 'SKILL.md'), 'Configured skill');
      await writeFile(join(rootDir, 'demo', 'protected.txt'), 'Replacement');
      const session = await new DockerSandboxClient({
        image: DOCKER_TEST_IMAGE,
      }).create(new Manifest());
      const cid = session.state.containerId;
      cleanupContainerIds.add(cid);
      const demo = join(session.state.workspaceRootPath, '.agents/demo');
      const target = join(demo, 'protected.txt');
      let hostOwnsFixture = false;
      try {
        expect(
          spawnSync('docker', [
            'exec',
            '-u',
            '0',
            cid,
            'python3',
            '-c',
            "import os;os.makedirs('/workspace/.agents/demo',exist_ok=True);open('/workspace/.agents/demo/protected.txt','w').write('Protected');os.chmod('/workspace/.agents/demo',0o755);os.chmod('/workspace/.agents/demo/protected.txt',0o644)",
          ]).status,
        ).toBe(0);
        // Docker Desktop can map root-created bind mount files to the host user.
        hostOwnsFixture = (await stat(target)).uid === process.getuid?.();
        if (hostOwnsFixture) {
          await chmod(target, 0o444);
          await chmod(demo, 0o555);
        }
        await expect(writeFile(target, 'SDK write')).rejects.toMatchObject({
          code: 'EACCES',
        });
        expect(
          spawnSync('docker', [
            'exec',
            cid,
            'python3',
            '-c',
            "open('/workspace/.agents/demo/protected.txt','w').write('Agent write')",
          ]).status,
        ).not.toBe(0);
        const load = skills({
          lazyFrom: {
            source: { type: 'local_dir', src: rootDir },
            index: [{ name: 'demo', description: 'Configured skill' }],
          },
        })
          .bind(session)
          .tools()
          .find((tool) => tool.name === 'load_skill');
        if (!load || load.type !== 'function')
          throw new Error('Missing load_skill');
        const previousManifest = session.state.manifest;
        const result = await load.invoke(
          new RunContext(),
          JSON.stringify({ skill_name: 'demo' }),
        );
        expect(result).not.toMatchObject({ status: 'loaded' });
        expect(await readFile(target, 'utf8')).toBe('Protected');
        await expect(stat(join(demo, 'SKILL.md'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(session.state.manifest).toBe(previousManifest);
      } finally {
        if (hostOwnsFixture) {
          await chmod(demo, 0o755);
        } else {
          expect(
            spawnSync('docker', [
              'exec',
              '-u',
              '0',
              cid,
              'chown',
              '-R',
              session.state.defaultUser!,
              '/workspace',
            ]).status,
          ).toBe(0);
        }
        await session.close();
        cleanupContainerIds.delete(cid);
      }
    },
    DOCKER_TEST_TIMEOUT_MS,
  );

  itIfDocker(
    'materializes a nested Git repository with executable files and links',
    async () => {
      rootDir = await mkdtemp(join(process.cwd(), '.docker-git-source-'));
      const largeFile = Buffer.alloc(2 * 1024 * 1024 + 17, 0x5a);
      await writeFile(join(rootDir, 'large.bin'), largeFile);
      await writeFile(join(rootDir, 'run.sh'), 'echo configured script\n');
      await chmod(join(rootDir, 'run.sh'), 0o755);
      await symlink('run.sh', join(rootDir, 'run-link'));
      for (const args of [
        ['init'],
        ['add', '.'],
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          'commit',
          '-m',
          'source',
        ],
      ])
        expect(spawnSync('git', ['-C', rootDir, ...args]).status).toBe(0);
      const session = await new DockerSandboxClient({
        image: DOCKER_TEST_IMAGE,
      }).create(new Manifest());
      cleanupContainerIds.add(session.state.containerId);
      const entry: Entry = {
        type: 'dir',
        children: {
          app: { type: 'git_repo', repo: `file://${rootDir}` },
        },
      };
      const wholeFileReads = vi.mocked(fs.readFile);
      wholeFileReads.mockClear();
      try {
        await session.materializeEntry({ path: 'skill', entry });
        expect(
          wholeFileReads.mock.calls.filter(([path]) =>
            String(path).endsWith('/large.bin'),
          ),
        ).toEqual([]);
      } finally {
        wholeFileReads.mockClear();
      }
      const copied = join(session.state.workspaceRootPath, 'skill/app');
      expect(await readFile(join(copied, 'large.bin'))).toEqual(largeFile);
      expect(await readFile(join(copied, 'run.sh'), 'utf8')).toBe(
        'echo configured script\n',
      );
      // Git checks out an executable with the host umask. Docker should
      // preserve those permissions, including any restricted group access.
      expect((await stat(join(copied, 'run.sh'))).mode & 0o777).toBe(
        0o777 & ~process.umask(),
      );
      expect((await lstat(join(copied, 'run-link'))).isSymbolicLink()).toBe(
        true,
      );
      expect(await readlink(join(copied, 'run-link'))).toBe('run.sh');
      const manifest = session.state.manifest;
      await expect(
        session.materializeEntry({ path: 'skill', entry }),
      ).rejects.toThrow('git_repo destination must be an empty directory');
      expect(session.state.manifest).toBe(manifest);
      await session.close();
      cleanupContainerIds.delete(session.state.containerId);
    },
    DOCKER_TEST_TIMEOUT_MS,
  );

  itIfDocker(
    'bounds Git resource members and removes the private checkout on failure',
    async () => {
      rootDir = await mkdtemp(join(process.cwd(), '.docker-git-limit-'));
      for (let index = 0; index < 20; index++) {
        await writeFile(join(rootDir, `file-${index}`), 'configured content');
      }
      for (const args of [
        ['init'],
        ['add', '.'],
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          'commit',
          '-m',
          'source',
        ],
      ])
        expect(spawnSync('git', ['-C', rootDir, ...args]).status).toBe(0);
      const session = await new DockerSandboxClient({
        image: DOCKER_TEST_IMAGE,
        archiveLimits: { maxMembers: 3 },
      }).create(new Manifest());
      cleanupContainerIds.add(session.state.containerId);
      const reader = vi.spyOn(localWorkspace, 'readLocalWorkspaceEntry');
      const previous = session.state.manifest;
      await expect(
        session.materializeEntry({
          path: 'repo',
          entry: { type: 'git_repo', repo: `file://${rootDir}` },
        }),
      ).rejects.toThrow('member count exceeds limit');
      expect(session.state.manifest).toBe(previous);
      const privateRoot = reader.mock.calls[0]![2]!;
      expect(privateRoot).toBeTruthy();
      await expect(lstat(privateRoot)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await session.materializeEntry({
        path: 'after-failure',
        entry: { type: 'file', content: 'still usable' },
      });
      expect(
        await readFile(
          join(session.state.workspaceRootPath, 'after-failure'),
          'utf8',
        ),
      ).toBe('still usable');
      await session.close();
      cleanupContainerIds.delete(session.state.containerId);
    },
    DOCKER_TEST_TIMEOUT_MS,
  );

  itIfDocker(
    'updates a writable skill file without needing to delete it',
    async () => {
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      if (uid === undefined || gid === undefined || uid === 0) return;
      rootDir = await mkdtemp(join(process.cwd(), '.docker-writable-source-'));
      await mkdir(join(rootDir, 'nested'));
      await writeFile(join(rootDir, 'nested/value'), 'configured');
      const session = await new DockerSandboxClient({
        image: DOCKER_TEST_IMAGE,
      }).create(new Manifest());
      cleanupContainerIds.add(session.state.containerId);
      const destination = join(
        session.state.workspaceRootPath,
        'skill/nested/value',
      );
      try {
        const setup = spawnSync('docker', [
          'exec',
          '-u',
          '0',
          session.state.containerId,
          'python3',
          '-c',
          `import os;os.makedirs('/workspace/skill/nested');os.chown('/workspace/skill',${uid},${gid});os.chmod('/workspace/skill/nested',0o755);open('/workspace/skill/nested/value','w').write('old');os.chmod('/workspace/skill/nested/value',0o666)`,
        ]);
        expect(setup.status).toBe(0);
        const before = await stat(destination);
        await writeFile(destination, 'SDK write');
        const direct = spawnSync('docker', [
          'exec',
          '-u',
          `${uid}:${gid}`,
          session.state.containerId,
          'python3',
          '-c',
          "open('/workspace/skill/nested/value','w').write('Agent write')",
        ]);
        expect(direct.status).toBe(0);
        await session.materializeEntry({
          path: 'skill',
          entry: { type: 'local_dir', src: rootDir },
        });
        expect(await readFile(destination, 'utf8')).toBe('configured');
        const after = await stat(destination);
        expect(after.uid).toBe(before.uid);
        expect(after.mode & 0o777).toBe(0o666);
      } finally {
        spawnSync('docker', [
          'exec',
          '-u',
          '0',
          session.state.containerId,
          'chown',
          '-R',
          `${uid}:${gid}`,
          '/workspace/skill',
        ]);
        await session.close();
        cleanupContainerIds.delete(session.state.containerId);
      }
    },
    DOCKER_TEST_TIMEOUT_MS,
  );

  itIfDocker(
    'applies restrictive directory modes after its child permissions',
    async () => {
      const session = await new DockerSandboxClient({
        image: DOCKER_TEST_IMAGE,
      }).create(new Manifest());
      cleanupContainerIds.add(session.state.containerId);
      const destination = join(session.state.workspaceRootPath, 'locked');
      try {
        await session.materializeEntry({
          path: 'locked',
          entry: {
            type: 'dir',
            permissions: 0o400,
            children: {
              value: {
                type: 'file',
                permissions: 0o600,
                content: 'configured',
              },
            },
          },
        });
        // Docker Desktop can report different bind mount modes on the host.
        const mode = await session.exec({
          cmd: 'stat -c %a /workspace/locked',
        });
        expect(mode.exitCode).toBe(0);
        expect(mode.stdout?.trim()).toBe('400');
        await chmod(destination, 0o700);
        expect((await stat(join(destination, 'value'))).mode & 0o777).toBe(
          0o600,
        );
        expect(await readFile(join(destination, 'value'), 'utf8')).toBe(
          'configured',
        );
      } finally {
        await chmod(destination, 0o700).catch(() => {});
        await session.close();
        cleanupContainerIds.delete(session.state.containerId);
      }
    },
    DOCKER_TEST_TIMEOUT_MS,
  );

  itIfDocker(
    'keeps Git preparation private and retains modes when merging Git resources',
    async () => {
      rootDir = await mkdtemp(join(process.cwd(), '.docker-git-modes-'));
      const repo = join(rootDir, 'repo');
      const scratch = join(rootDir, 'scratch');
      await mkdir(join(repo, 'assets/child'), { recursive: true });
      await mkdir(scratch);
      await writeFile(join(repo, 'assets/child/value'), 'configured');
      for (const args of [
        ['init'],
        ['add', '.'],
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          'commit',
          '-m',
          'source',
        ],
      ]) {
        expect(spawnSync('git', ['-C', repo, ...args]).status).toBe(0);
      }
      const ref = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).stdout.trim();
      const session = await new DockerSandboxClient({
        image: DOCKER_TEST_IMAGE,
      }).create(
        new Manifest({
          entries: {
            scratch: {
              type: 'mount',
              source: scratch,
              mountPath: '/scratch',
              readOnly: false,
              mountStrategy: { type: 'local_bind' },
            },
          },
        }),
      );
      cleanupContainerIds.add(session.state.containerId);
      const originalTmp = process.env.TMPDIR;
      try {
        for (const variant of ['subpath', 'commit'] as const) {
          const destination = join(session.state.workspaceRootPath, variant);
          const child = join(
            destination,
            variant === 'subpath' ? 'child' : 'assets/child',
          );
          await mkdir(child, { recursive: true });
          await chmod(child, 0o700);
          await writeFile(join(child, 'value'), 'old', { mode: 0o600 });
          await session.materializeEntry({
            path: variant,
            entry: {
              type: 'git_repo',
              repo: `file://${repo}`,
              ...(variant === 'subpath' ? { subpath: 'assets' } : { ref }),
            },
          });
          expect((await stat(child)).mode & 0o777).toBe(0o700);
          expect((await stat(join(child, 'value'))).mode & 0o777).toBe(0o600);
          expect(await readFile(join(child, 'value'), 'utf8')).toBe(
            'configured',
          );
        }
        // A shared TMPDIR cannot own a trusted Git checkout, even for matching UIDs.
        process.env.TMPDIR = scratch;
        const manifest = session.state.manifest;
        await expect(
          session.materializeEntry({
            path: 'unsafe',
            entry: {
              type: 'dir',
              children: {
                repo: { type: 'git_repo', repo: `file://${repo}`, ref },
              },
            },
          }),
        ).rejects.toThrow('temporary directory outside the sandbox mounts');
        expect(await readdir(scratch)).toEqual([]);
        expect(session.state.manifest).toBe(manifest);
        // Inline resources need no private checkout and continue to work.
        await session.materializeEntry({
          path: 'inline',
          entry: { type: 'file', content: 'configured' },
        });
        expect(
          await readFile(
            join(session.state.workspaceRootPath, 'inline'),
            'utf8',
          ),
        ).toBe('configured');
      } finally {
        if (originalTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = originalTmp;
        await session.close();
        cleanupContainerIds.delete(session.state.containerId);
      }
    },
    DOCKER_TEST_TIMEOUT_MS,
  );
});

function isDockerAvailable(): boolean {
  const result = spawnSync('docker', ['version'], {
    stdio: 'ignore',
    timeout: DOCKER_CLI_TIMEOUT_MS,
  });

  return result.status === 0;
}

function removeDockerContainer(containerId: string): void {
  spawnSync('docker', ['rm', '-f', containerId], {
    stdio: 'ignore',
    timeout: DOCKER_CLI_TIMEOUT_MS,
  });
}
