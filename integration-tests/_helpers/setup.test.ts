import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { installNodeFixture } from './installNodeFixture';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { setup } from './setup';
import { execa } from 'execa';
import { waitForWrangler } from './prereqs';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

const fs =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const repositoryRoot = process.cwd();
const dependabotConfig = await fs.readFile(
  path.join(repositoryRoot, '.github/dependabot.yml'),
  'utf8',
);
const fixtureDirectories = [
  ...dependabotConfig.matchAll(/"\/integration-tests\/([^"\n]+)"/g),
].map((match) => match[1]);

let temporaryRoot: string;
let originals: Map<string, Buffer>;

beforeEach(async () => {
  temporaryRoot = await fs.mkdtemp(path.join(tmpdir(), 'agents-registry-'));
  originals = new Map();
  for (const directory of fixtureDirectories) {
    const file = path.join(
      temporaryRoot,
      'integration-tests',
      directory,
      '.npmrc',
    );
    const content = Buffer.from(
      '# Custom fixture configuration\n@openai:registry=https://registry.npmjs.org\npackage-lock=false',
    );
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    originals.set(file, content);
  }
  vi.spyOn(process, 'cwd').mockReturnValue(temporaryRoot);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
  vi.mocked(writeFile).mockClear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(writeFile).mockImplementation(fs.writeFile);
  await fs.rm(temporaryRoot, { recursive: true, force: true });
});

async function expectOriginals() {
  for (const [file, content] of originals) {
    expect(await fs.readFile(file)).toEqual(content);
  }
}

describe('Cloudflare worker startup', () => {
  it('accepts the readiness message before the process exits', async () => {
    const server = execa(process.execPath, [
      '-e',
      "console.log('Ready on http://localhost:8787')",
    ]);
    await expect(waitForWrangler(server)).resolves.toBeUndefined();
    await server;
  });

  it('reports failure without copying child output', async () => {
    const server = execa(process.execPath, [
      '-e',
      "console.error('private fixture output'); process.exitCode = 1;",
    ]);
    await expect(waitForWrangler(server)).rejects.toThrow(
      new Error('Wrangler exited before readiness (status: 1).'),
    );
  });

  it('ignores late readiness from a descendant holding stdout open', async () => {
    const gate = path.join(temporaryRoot, 'waiting');
    await fs.writeFile(gate, '');
    const descendant = `
      const { existsSync } = require('node:fs');
      function wait() {
        if (existsSync('waiting')) setTimeout(wait, 10);
        else console.log('Ready');
      }
      wait();
    `;
    const server = execa(
      process.execPath,
      [
        '-e',
        `require('node:child_process').spawn(process.execPath, [
        '-e', process.argv[1]
      ], { stdio: 'inherit' }).unref();`,
        descendant,
      ],
      { cwd: temporaryRoot },
    );
    await expect(waitForWrangler(server)).rejects.toThrow(
      'Wrangler exited before readiness (status: 0).',
    );
    await fs.unlink(gate);
    expect((await server).stdout).toBe('Ready');
  });
});

describe('integration registry setup', () => {
  it('keeps every hosted updater on public npm without a custom registry', async () => {
    expect(fixtureDirectories).toHaveLength(13);
    expect(dependabotConfig).not.toMatch(/^registries:/m);
    expect(dependabotConfig).not.toContain('registries: [');
    for (const directory of fixtureDirectories) {
      const config = await fs.readFile(
        path.join(repositoryRoot, 'integration-tests', directory, '.npmrc'),
        'utf8',
      );
      expect(config).not.toMatch(/registry\s*=/);
      expect(config).toContain('package-lock=false');
      expect(config).not.toContain('localhost');
    }
  });

  it('declares standalone npm maintenance for every fixture', async () => {
    for (const directory of fixtureDirectories) {
      const manifest = JSON.parse(
        await fs.readFile(
          path.join(
            repositoryRoot,
            'integration-tests',
            directory,
            'package.json',
          ),
          'utf8',
        ),
      );
      // Dependabot must not fall back to the ancestor pnpm lockfile/workspace.
      expect(manifest.packageManager).toMatch(/^npm@\d+\.\d+\.\d+$/);
    }
  });

  it('routes scoped fixtures locally for a run, then restores exact original bytes', async () => {
    const teardown = await setup();
    for (const [file, original] of originals) {
      if (file === path.join(temporaryRoot, 'integration-tests/node/.npmrc')) {
        expect(await fs.readFile(file)).toEqual(original);
        continue;
      }
      expect(await fs.readFile(file, 'utf8')).toContain(
        '\n@openai:registry=http://localhost:4873\n',
      );
    }
    // Verify npm's effective configuration, including duplicate-key precedence.
    const fixture = path.join(temporaryRoot, 'integration-tests/node-zod4');
    expect(
      execFileSync('npm', ['config', 'get', '@openai:registry'], {
        cwd: fixture,
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim(),
    ).toBe('http://localhost:4873');
    await teardown();
    await expectOriginals();
  });

  it('does not edit fixtures when the registry is unavailable', async () => {
    vi.mocked(fetch).mockResolvedValue({ status: 503 } as Response);
    await expect(setup()).rejects.toThrow('Local npm registry not running');
    expect(writeFile).not.toHaveBeenCalled();
    await expectOriginals();
  });

  it('reads all originals before performing any writes', async () => {
    await fs.rm([...originals.keys()].at(-1)!);
    await expect(setup()).rejects.toThrow();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('restores partial writes when setup fails', async () => {
    const failure = new Error('Fixture write failed');
    vi.mocked(writeFile)
      .mockImplementationOnce(fs.writeFile)
      .mockImplementationOnce(async (file) => {
        await fs.writeFile(file, 'partial');
        throw failure;
      });
    await expect(setup()).rejects.toBe(failure);
    await expectOriginals();
  });

  it('attempts every restoration and preserves setup and cleanup errors', async () => {
    const setupFailure = new Error('Fixture write failed');
    const cleanupFailure = new Error('Fixture restoration failed');
    vi.mocked(writeFile)
      .mockImplementationOnce(fs.writeFile)
      .mockRejectedValueOnce(setupFailure)
      .mockRejectedValueOnce(cleanupFailure);
    const error = await setup().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).cause).toBe(setupFailure);
    const errors = (error as AggregateError).errors;
    expect(errors[0]).toBe(setupFailure);
    expect((errors[1] as AggregateError).errors).toContain(cleanupFailure);
    const secondFile = [...originals.keys()][1];
    expect(await fs.readFile(secondFile)).toEqual(originals.get(secondFile));
    expect(writeFile).toHaveBeenCalledTimes(4);
  });
});

it('installs local SDK tarballs and authenticates only to the Codex mirror', async ({
  onTestFinished,
}) => {
  async function serve(handler: RequestListener) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    return `http://127.0.0.1:${address.port}`;
  }

  const cwd = path.join(temporaryRoot, 'integration-tests/node');
  await fs.copyFile(
    path.join(repositoryRoot, 'integration-tests/node/.npmrc'),
    path.join(cwd, '.npmrc'),
  );
  await fs.writeFile(
    path.join(cwd, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: {
        '@openai/agents': 'latest',
        '@openai/agents-extensions': 'latest',
        '@openai/codex-sdk': '1.0.0',
      },
    }),
  );
  // Serve minimal npm archives without depending on a workspace build or network.
  const packageDir = path.join(temporaryRoot, 'package');
  await fs.mkdir(packageDir);
  const archives = new Map<string, Buffer>();
  const sdk = [
    'agents',
    'agents-core',
    'agents-openai',
    'agents-realtime',
    'agents-extensions',
  ];
  const codexPackages = ['codex-sdk', 'codex'];
  for (const id of [...sdk, ...codexPackages]) {
    await fs.writeFile(
      path.join(packageDir, 'package.json'),
      JSON.stringify({
        name: `@openai/${id}`,
        version: '1.0.0',
      }),
    );
    archives.set(
      id,
      execFileSync('tar', ['-czf', '-', 'package'], {
        cwd: temporaryRoot,
        stdio: 'pipe',
      }),
    );
  }

  const localRequests = new Set<string>();
  let localAuth = false;
  const local = await serve((req, res) => {
    localAuth ||= !!req.headers.authorization;
    const id = req.url?.split('/')[2] ?? '';
    if (!sdk.includes(id)) return void res.writeHead(404).end();
    localRequests.add(id);
    res.end(archives.get(id));
  });

  let denied = false;
  const authenticated = new Set<string>();
  const mirror = await serve((req, res) => {
    if (req.headers.authorization !== 'Bearer fixture-only') {
      denied = true;
      res.writeHead(401).end('{}');
      return;
    }
    // npm escapes the slash in scoped package metadata requests.
    const route = (req.url ?? '').replace(/%2f/gi, '/');
    const id = codexPackages.find(
      (pkg) =>
        route === `/npm/@openai/${pkg}` ||
        route === `/npm/@openai/${pkg}/-/${pkg}.tgz`,
    );
    if (!id) return void res.writeHead(404).end();
    authenticated.add(route);
    if (route.endsWith('.tgz')) return void res.end(archives.get(id));
    const name = `@openai/${id}`;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        name,
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name,
            version: '1.0.0',
            dependencies:
              id === 'codex-sdk' ? { '@openai/codex': '1.0.0' } : {},
            dist: { tarball: `${mirror}/npm/${name}/-/${id}.tgz` },
          },
        },
      }),
    );
  });
  const userConfig = path.join(temporaryRoot, 'user.npmrc');
  const registryConfig = `registry=${mirror}/npm/\n`;
  await fs.writeFile(userConfig, registryConfig);
  for (const key of [
    'npm_config_registry',
    'NPM_CONFIG_REGISTRY',
    'NPM_CONFIG_USERCONFIG',
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv('npm_config_userconfig', userConfig);
  vi.stubEnv('npm_config_cache', path.join(temporaryRoot, 'cache'));
  vi.stubEnv('npm_config_audit', 'false');
  vi.stubEnv('npm_config_fetch_retries', '0');

  const teardown = await setup();
  try {
    vi.unstubAllGlobals();
    const unknown = await fetch(`${mirror}/npm/@openai/codex/unexpected`, {
      headers: { Authorization: 'Bearer fixture-only' },
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe('');

    await expect(installNodeFixture(cwd, local)).rejects.toThrow('E401');
    expect(denied).toBe(true);
    await fs.appendFile(
      userConfig,
      `//${new URL(mirror).host}/npm/:_authToken=fixture-only\n`,
    );
    await installNodeFixture(cwd, local);
    expect(localAuth).toBe(false);
    expect(localRequests).toEqual(new Set(sdk));
    for (const id of codexPackages) {
      expect(authenticated).toContain(`/npm/@openai/${id}`);
      expect(authenticated).toContain(`/npm/@openai/${id}/-/${id}.tgz`);
      await fs.access(
        path.join(cwd, 'node_modules/@openai', id, 'package.json'),
      );
    }
  } finally {
    await teardown();
  }
}, 20000);
