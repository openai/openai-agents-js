import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { it, expect, vi } from 'vitest';
import {
  DockerSandboxClient,
  UnixLocalSandboxClient,
  Manifest,
} from '../../src/sandbox/local';

// Gate concurrent filesystem calls without requiring a Docker daemon.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), rm: vi.fn(actual.rm) };
});
vi.mock('../../src/sandbox/sandboxes/shared/runProcess', () => ({
  runSandboxProcess: async (_: string, args: string[]) => {
    if (args[0] !== 'version') throw new Error('Unexpected sandbox command.');
    return {
      status: 0,
      stdout: 'Docker version test',
      stderr: '',
      signal: null,
      timedOut: false,
    };
  },
}));

const clients = [
  { Client: UnixLocalSandboxClient },
  { Client: DockerSandboxClient },
];

it.each(clients)(
  'waits for staging writers and rolls back only the new workspace on failure with $Client.name',
  async ({ Client }) => {
    const base = await fs.mkdtemp(join(tmpdir(), 'sdk-staging-'));
    const real =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    try {
      const client = new Client({ workspaceBaseDir: base });
      await fs.writeFile(join(base, 'survivor'), 'retained');
      for (let attempt = 0; attempt < 2; attempt++) {
        const primary = new Error('Staging failed.');
        let started!: () => void;
        const lateWriter = new Promise<void>((resolve) => {
          started = resolve;
        });
        let failed!: () => void;
        const stagingFailure = new Promise<void>((resolve) => {
          failed = resolve;
        });
        const order: string[] = [];
        vi.mocked(fs.open).mockImplementation(async (path, ...args) => {
          if (basename(String(path)) === 'failure') {
            await lateWriter;
            failed();
            throw primary;
          }
          started();
          await stagingFailure;
          await new Promise<void>((resolve) => setImmediate(resolve));
          const handle = await real.open(path, ...args);
          order.push('writing');
          return handle;
        });
        vi.mocked(fs.rm).mockImplementation(async (...args) => {
          order.push('removing');
          return real.rm(...args);
        });
        const manifest = new Manifest({
          entries: {
            failure: { type: 'file', content: 'bad' },
            late: { type: 'file', content: 'pending' },
          },
        });
        await expect(client.create(manifest)).rejects.toBe(primary);
        expect(order).toEqual(['writing', 'removing']);
        expect(await fs.readdir(base)).toEqual(['survivor']);
      }
    } finally {
      vi.mocked(fs.open).mockReset();
      vi.mocked(fs.rm).mockReset();
      await real.rm(base, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32').each(clients)(
  'removes populated read-only directories when staging fails in $Client.name',
  async ({ Client }) => {
    const base = await fs.mkdtemp(join(tmpdir(), 'readonly-staging-'));
    try {
      const client = new Client({
        workspaceBaseDir: base,
        concurrencyLimits: { manifestEntries: 1 },
      });
      const manifest = new Manifest({
        entries: {
          locked: {
            type: 'dir',
            permissions: 0o555,
            children: { note: { type: 'file', content: 'private' } },
          },
          ['x'.repeat(256)]: { type: 'file', content: 'invalid' },
        },
      });
      await expect(client.create(manifest)).rejects.toMatchObject({
        code: 'ENAMETOOLONG',
      });
      expect(await fs.readdir(base)).toEqual([]);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  },
);
