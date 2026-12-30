import { boundedListing } from '../../src/sandbox/internal/directoryListing';
import * as childProcess from 'node:child_process';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Manifest,
  UnixLocalSandboxClient,
  UnixLocalSandboxSession,
  type LocalFileIOProtection,
} from '../../src/sandbox/local';
import { markRunStateSessionState } from '../../src/sandbox/internal/sessionStateTrust';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
}));

describe.skipIf(process.platform === 'win32')(
  'UnixLocal file protection selection',
  () => {
    let root: string;
    const sessions: UnixLocalSandboxSession[] = [];
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'unix-local-file-mode-'));
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      for (const session of sessions.splice(0)) await session.close();
      await rm(root, { recursive: true, force: true });
    });
    async function create(mode?: LocalFileIOProtection) {
      const session = await new UnixLocalSandboxClient({
        workspaceBaseDir: root,
        fileIOProtection: mode,
        snapshot: { type: 'local', baseDir: join(root, 'snapshots') },
      }).create(
        new Manifest({
          entries: { 'note.txt': { type: 'file', content: 'before\n' } },
        }),
      );
      sessions.push(session);
      return session;
    }

    it('selects Python by default once, and ignores manifest interpreter configuration', async () => {
      const probe = vi.spyOn(childProcess, 'spawnSync');
      const session = await create();
      expect(session.fileIOBackend).toBe('python');
      const calls = probe.mock.calls.length;
      expect(calls).toBeGreaterThan(0);
      session.state.environment.OPENAI_AGENTS_PYTHON =
        '/missing-manifest-python';
      vi.stubEnv('OPENAI_AGENTS_PYTHON', '/missing-host-python');
      expect(
        Buffer.from(await session.readFile({ path: 'note.txt' })).toString(),
      ).toBe('before\n');
      expect(await session.pathExists('note.txt')).toBe(true);
      expect(probe).toHaveBeenCalledTimes(calls);
    });

    it('filters automatic listings and rejects overflow without changing ordinary listings', async () => {
      const session = await create();
      await session.materializeEntry({
        path: 'note2txt',
        entry: { type: 'file', content: 'other' },
      });
      const args = { path: '.' };
      const files = await session.listDir(args);
      expect(files.length).toBeGreaterThan(1);
      expect(
        await session.listDir(boundedListing(args, 1, ['note.txt'])),
      ).toEqual([expect.objectContaining({ name: 'note.txt' })]);
      await expect(session.listDir(boundedListing(args, 1))).rejects.toThrow(
        'Too many sandbox directory entries',
      );
    });

    it('limits bytes transferred from the file worker for prefix reads', async () => {
      const session = await create();
      const spawn = vi.spyOn(childProcess, 'spawn');
      const prefix = await session.readFile({ path: 'note.txt', maxBytes: 3 });
      expect(Buffer.from(prefix).toString()).toBe('bef');
      // Inspect the stream before any slicing in the session adapter.
      expect(spawn.mock.results.at(-1)?.value.stdout.bytesRead).toBe(3);
    });

    it.each(['auto', 'required'] as const)(
      'preserves protected file and editor behavior in %s mode',
      // Each protected operation starts a separate Python worker.
      { timeout: 10_000 },
      async (mode) => {
        const session = await create(mode);
        expect(session.fileIOBackend).toBe('python');
        const editor = session.createEditor();
        await editor.createFile({
          type: 'create_file',
          path: 'nested/new.txt',
          diff: '+before\n+',
        });
        expect(await session.directoryExists('nested')).toBe(true);
        expect(
          Buffer.from(
            await session.readFile({ path: 'nested/new.txt', maxBytes: 3 }),
          ).toString(),
        ).toBe('bef');
        expect(await session.listDir({ path: 'nested' })).toEqual([
          { name: 'new.txt', path: 'nested/new.txt', type: 'file' },
        ]);
        await symlink(
          'new.txt',
          join(session.state.workspaceRootPath, 'nested/link.txt'),
        );
        await editor.deleteFile({
          type: 'delete_file',
          path: 'nested/link.txt',
        });
        expect(await session.pathExists('nested/new.txt')).toBe(true);
        await editor.updateFile({
          type: 'update_file',
          path: 'nested/new.txt',
          moveTo: 'moved.txt',
          diff: '@@\n-before\n+after\n',
        });
        expect(
          await readFile(
            join(session.state.workspaceRootPath, 'moved.txt'),
            'utf8',
          ),
        ).toBe('after\n');
        expect(await session.pathExists('nested/new.txt')).toBe(false);
        await editor.deleteFile({ type: 'delete_file', path: 'moved.txt' });
        expect(await session.pathExists('moved.txt')).toBe(false);
        const png = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==',
          'base64',
        );
        await writeFile(
          join(session.state.workspaceRootPath, 'image.png'),
          png,
        );
        expect(await session.viewImage({ path: 'image.png' })).toMatchObject({
          image: { data: Uint8Array.from(png), mediaType: 'image/png' },
        });
        expect(session.fileIOBackend).toBe('python');
      },
    );

    it('rejects off mode even with a usable installation', async () => {
      const probe = vi.spyOn(childProcess, 'spawnSync');
      await expect(create('off')).rejects.toThrow(/cannot be disabled/);
      expect(probe).not.toHaveBeenCalled();
      expect(await readdir(root)).toEqual([]);
    });

    it.each([undefined, 'auto', 'required'] as const)(
      'rejects missing Python before setup in %s mode',
      async (mode) => {
        vi.stubEnv('OPENAI_AGENTS_PYTHON', join(root, 'missing-python'));
        const manifest = new Manifest();
        const environment = vi.spyOn(manifest, 'resolveEnvironment');
        await expect(
          new UnixLocalSandboxClient({ workspaceBaseDir: root }).create(
            manifest,
            { fileIOProtection: mode },
          ),
        ).rejects.toThrow(/Required file I\/O protection/);
        expect(environment).not.toHaveBeenCalled();
        expect(await readdir(root)).toEqual([]);
      },
    );

    it.each([undefined, 'auto', 'required'] as const)(
      'rejects an unsuccessful capability probe in %s mode',
      async (mode) => {
        // Model an installed interpreter without the worker's OS capabilities.
        vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
          status: 1,
          signal: null,
          pid: 1,
          output: [],
          stdout: '',
          stderr: 'unsupported',
        });
        await expect(create(mode)).rejects.toThrow(
          /descriptor-relative filesystem support/,
        );
        expect(await readdir(root)).toEqual([]);
      },
    );

    it('rejects a relative host interpreter path', async () => {
      vi.stubEnv('OPENAI_AGENTS_PYTHON', './python3');
      await expect(create()).rejects.toThrow(/absolute executable path/);
      expect(await readdir(root)).toEqual([]);
    });

    it('rejects Python without search-only directory descriptors before setup', async () => {
      const spawnSync = childProcess.spawnSync;
      vi.spyOn(childProcess, 'spawnSync').mockImplementation(((
        command: string,
        args: string[],
        options: childProcess.SpawnSyncOptions,
      ) => {
        const rewritten = [...args];
        rewritten[3] = `import os
for flag in ("O_SEARCH", "O_PATH"):
    if hasattr(os, flag):
        delattr(os, flag)
${rewritten[3]}`;
        return spawnSync(command, rewritten, options);
      }) as typeof childProcess.spawnSync);
      await expect(create()).rejects.toThrow(
        /descriptor-relative filesystem support/,
      );
      expect(await readdir(root)).toEqual([]);
    });

    it.skipIf(process.platform === 'darwin')(
      'rejects Python without file metadata preservation before setup',
      async () => {
        const spawnSync = childProcess.spawnSync;
        vi.spyOn(childProcess, 'spawnSync').mockImplementation(((
          command: string,
          args: string[],
          options: childProcess.SpawnSyncOptions,
        ) => {
          const rewritten = [...args];
          rewritten[3] = `import os
if hasattr(os, "removexattr"):
    del os.removexattr
${rewritten[3]}`;
          return spawnSync(command, rewritten, options);
        }) as typeof childProcess.spawnSync);
        await expect(create()).rejects.toThrow(
          /descriptor-relative filesystem support/,
        );
        expect(await readdir(root)).toEqual([]);
      },
    );

    it('does not retry failed Python writes with Node in auto mode', async () => {
      const session = await create();
      const spawn = childProcess.spawn;
      // Fail in the selected worker before writing an otherwise valid file.
      vi.spyOn(childProcess, 'spawn').mockImplementation(((
        command: string,
        args: string[],
        options: childProcess.SpawnOptions,
      ) =>
        spawn(
          command,
          ['-I', '-S', '-c', 'raise PermissionError("worker denied")'],
          options,
        )) as typeof childProcess.spawn);
      await expect(
        session.createEditor().createFile({
          type: 'create_file',
          path: 'new.txt',
          diff: '+blocked',
        }),
      ).rejects.toThrow();
      expect(await readdir(session.state.workspaceRootPath)).toEqual([
        'note.txt',
      ]);
      expect(session.fileIOBackend).toBe('python');
    });

    it('reselects from current resume options and ignores serialized protection fields', async () => {
      const original = await create();
      const client = new UnixLocalSandboxClient({
        fileIOProtection: 'required',
      });
      const serialized = await client.serializeSessionState(original.state);
      expect(serialized).not.toHaveProperty('fileIOProtection');
      expect(serialized).not.toHaveProperty('fileIOBackend');
      const state = await client.deserializeSessionState({
        ...serialized,
        fileIOProtection: 'off',
        fileIOBackend: 'node',
      });
      const restored = await client.resume(state);
      sessions.push(restored);
      expect(restored.fileIOBackend).toBe('python');
      await expect(
        client.resume(state, {
          clientOptions: { fileIOProtection: 'off' },
        }),
      ).rejects.toThrow(/cannot be disabled/);
      const trusted = markRunStateSessionState(state, {
        clientOptions: { fileIOProtection: 'required' },
      });
      const resumed = await new UnixLocalSandboxClient({
        fileIOProtection: 'off',
      }).resume(trusted);
      sessions.push(resumed);
      expect(resumed.fileIOBackend).toBe('python');
    });

    it('prepares direct session constructors from current options', async () => {
      const original = await create();
      const direct = new UnixLocalSandboxSession({
        state: original.state,
      });
      sessions.push(direct);
      expect(direct.fileIOBackend).toBe('python');
    });
    it('rejects missing Python on resume and direct construction', async () => {
      const original = await create();
      const client = new UnixLocalSandboxClient();
      vi.stubEnv('OPENAI_AGENTS_PYTHON', join(root, 'missing-python'));
      await expect(client.resume(original.state)).rejects.toThrow(
        /Required file I\/O protection/,
      );
      expect(
        () => new UnixLocalSandboxSession({ state: original.state }),
      ).toThrow(/Required file I\/O protection/);
      expect(
        () =>
          new UnixLocalSandboxSession({
            state: original.state,
            fileIOProtection: 'off',
          }),
      ).toThrow(/cannot be disabled/);
    });
  },
);
