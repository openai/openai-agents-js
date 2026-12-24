import { createHash } from 'node:crypto';
import {
  chmod,
  open,
  rename,
  truncate,
  mkdir,
  writeFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as skillFiles from '../../src/skills/files';
import { UnixLocalSandboxClient } from '../../src/sandbox/local';
import { ScriptRuntime } from '../../src';
import { expect, it, vi } from 'vitest';
import { ZipWriter, Uint8ArrayWriter, TextReader } from '@zip.js/zip.js';
import OpenAI from 'openai';
import { MCPServerStreamableHttp, Plugin, Skill, GitSource } from '../../src';

// Pause after the kernel opens a test file, before the importer reads it.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const doc =
  '\n---\nname: status\ndescription: Track returns\n---\nLook up the order.';
async function zip(files: Record<string, string>) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useWebWorkers: false,
  });
  for (const [key, value] of Object.entries(files))
    await writer.add(key, new TextReader(value));
  return writer.close();
}

it('bounds imported skill metadata and UTF-8 Markdown before registration', async () => {
  for (const markdown of [
    doc.replace('status', 'x'.repeat(65)),
    doc.replace('Track returns', 'x'.repeat(1025)),
    doc + '界'.repeat(22000),
  ]) {
    await expect(
      Skill.fromZip(await zip({ 'SKILL.md': markdown })),
    ).rejects.toThrow(/Skill .*exceed/);
  }
});

it('keeps the original document and snapshots only recognized directories', async () => {
  const bytes = await zip({
    'bundle/SKILL.md': doc,
    'bundle/assets/test.txt': 'sample',
    'bundle/other': 'private',
  });
  const skill = await Skill.fromZip(bytes);
  expect(skill.markdown).toBe(doc);
  expect(skill.paths).toEqual(['assets/test.txt']);
  skill.resourceBytes(skill.paths[0]).fill(0);
  expect(new TextDecoder().decode(skill.resourceBytes(skill.paths[0]))).toBe(
    'sample',
  );
  await expect(Skill.fromZip(bytes, { expectedSha256: 'bad' })).rejects.toThrow(
    'digest',
  );
  await expect(
    Skill.fromZip(await zip({ 'SKILL.md': doc, 'assets/../file': 'invalid' })),
  ).rejects.toThrow();
});

it('pins Git imports and rejects a different commit before fetching content', async () => {
  const fetch = vi.fn(async () => zip({ 'SKILL.md': doc }));
  const git = new GitSource({ resolve: async () => 'a'.repeat(40), fetch });
  await expect(Skill.fromGit(git, { ref: 'b'.repeat(40) })).rejects.toThrow(
    'pinned',
  );
  expect(fetch).not.toHaveBeenCalled();
  const skill = await Skill.fromGit(git, {
    ref: 'main',
    subpath: 'tools/status',
  });
  expect(skill.revision).toBe('a'.repeat(40));
  expect(fetch).toHaveBeenCalledWith(
    skill.revision,
    'tools/status',
    undefined,
    true,
  );
});

it('checks the OpenAI version and package metadata with the actual client', async () => {
  const bytes = await zip({ 'SKILL.md': doc });
  const paths: string[] = [];
  const client = new OpenAI({
    apiKey: 'dummy',
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path.endsWith('/content')) return new Response(new Uint8Array(bytes));
      return Response.json(
        path.endsWith('/7')
          ? {
              skill_id: 'skill_123',
              version: '7',
              name: 'status',
              description: 'Track returns',
            }
          : { id: 'skill_123', default_version: '7', latest_version: '8' },
      );
    },
  });
  expect((await Skill.fromOpenAI('skill_123', { client })).revision).toBe('7');
  expect(paths).toEqual([
    '/v1/skills/skill_123',
    '/v1/skills/skill_123/versions/7',
    '/v1/skills/skill_123/versions/7/content',
  ]);
});

it('binds only matching HTTPS clients and reports unsupported entries', async () => {
  const url = 'https://example.com/mcp';
  const client = new MCPServerStreamableHttp({ url });
  const schema = 'https://agent-plugins.org/schemas/1.1.0/';
  const plugin = await Plugin.fromZip(
    await zip({
      'skills/large/SKILL.md':
        doc.replace('status', 'large') + '界'.repeat(22000),
      'plugin.json': JSON.stringify({
        $schema: schema + 'plugin.schema.json',
        name: 'returns',
      }),
      'hooks.json': '{}',
      'mcp.json': JSON.stringify({
        $schema: schema + 'mcp.schema.json',
        mcpServers: {
          ok: { type: 'streamable-http', url },
          other: { type: 'streamable-http', url: url + '/other' },
        },
      }),
      'skills/status/SKILL.md': doc,
      'skills/wrong/SKILL.md': doc,
    }),
    { servers: { ok: client, other: client }, alias: 'desk' },
  );
  expect(plugin.servers).toEqual([client]);
  expect(plugin.skipped).toHaveLength(4);
  expect(plugin.skipped).toContain('Invalid skill: large');
  expect(plugin.skills.map((s) => s.source)).toEqual(['desk']);
  expect(plugin.declaredName).toBe('returns');
});

it('limits plugin manifests by UTF-8 bytes and preserves skills when optional MCP data is too large', async () => {
  const schema = 'https://agent-plugins.org/schemas/1.1.0/';
  const root = JSON.stringify({
    $schema: schema + 'plugin.schema.json',
    name: 'returns',
    description: '界',
  });
  const url = 'https://example.com/mcp';
  const client = new MCPServerStreamableHttp({ url });
  const mcp = JSON.stringify({
    $schema: schema + 'mcp.schema.json',
    mcpServers: { desk: { type: 'streamable-http', url } },
  });
  const padded = (text: string) =>
    text + ' '.repeat(65536 - Buffer.byteLength(text));
  const load = async (manifest: string, servers: string) =>
    Plugin.fromZip(
      await zip({
        'plugin.json': manifest,
        'mcp.json': servers,
        'skills/status/SKILL.md': doc,
      }),
      { servers: { desk: client } },
    );
  expect((await load(padded(root), padded(mcp))).servers).toEqual([client]);
  await expect(
    Plugin.fromZip(await zip({ 'plugin.json': padded(root) + ' ' })),
  ).rejects.toThrow('plugin.json');
  const plugin = await load(root, padded(mcp) + ' ');
  expect(plugin.servers.length).toBe(0);
  expect(plugin.skipped).toEqual(['Invalid mcp.json.']);
  expect(plugin.skills.map((skill) => skill.name)).toEqual(['status']);
});

it('counts unbound MCP declarations before binding any clients', async () => {
  const schema = 'https://agent-plugins.org/schemas/1.1.0/';
  const url = 'https://example.com/mcp';
  const client = new MCPServerStreamableHttp({ url });
  const declarations: Record<string, unknown> = {
    desk: { type: 'streamable-http', url },
  };
  for (let i = 1; i < 256; i++) declarations['other' + i] = {};
  const git = new GitSource({
    resolve: async () => 'a'.repeat(40),
    fetch: async () =>
      new Map([
        [
          'plugin.json',
          Buffer.from(
            JSON.stringify({
              $schema: schema + 'plugin.schema.json',
              name: 'desk',
            }),
          ),
        ],
        [
          'mcp.json',
          Buffer.from(
            JSON.stringify({
              $schema: schema + 'mcp.schema.json',
              mcpServers: declarations,
            }),
          ),
        ],
      ]),
  });
  const options = { ref: 'main', servers: { desk: client } };
  const accepted = await Plugin.fromGit(git, options);
  expect(accepted.servers).toEqual([client]);
  expect(accepted.skipped).toHaveLength(255);
  declarations.extra = {};
  const skipped = await Plugin.fromGit(git, options);
  expect(skipped.servers.length).toBe(0);
  expect(skipped.skipped).toEqual(['Invalid mcp.json.']);
});

it('reads GitHub blobs from the resolved tree without requesting unrelated files', async () => {
  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const blob = 'c'.repeat(40);
  const responses = new Map<string, unknown>([
    ['commits/main', { sha }],
    ['git/commits/' + sha, { sha, tree: { sha: tree } }],
    [
      'git/trees/' + tree + '?recursive=1',
      {
        sha: tree,
        truncated: false,
        tree: [
          { type: 'blob', path: 'SKILL.md', mode: '100644', sha: blob },
          {
            type: 'blob',
            path: 'extra.txt',
            mode: '100644',
            sha: 'd'.repeat(40),
          },
        ],
      },
    ],
    [
      'git/blobs/' + blob,
      { sha: blob, encoding: 'base64', content: btoa(doc) },
    ],
  ]);
  const paths: string[] = [];
  const git = GitSource.github('demo/repo', {
    fetch: async (url) => {
      const path = String(url).split('/repos/demo/repo/')[1];
      paths.push(path);
      return Response.json(responses.get(path));
    },
  });
  expect((await Skill.fromGit(git, { ref: 'main' })).markdown).toBe(doc);
  expect(paths).toEqual([...responses.keys()]);
  responses.set('git/trees/' + tree + '?recursive=1', {
    sha: tree,
    truncated: false,
    tree: [
      {
        type: 'blob',
        path: 'SKILL.md',
        mode: '100644',
        sha: blob,
        size: 2 * 1024 * 1024,
      },
    ],
  });
  paths.length = 0;
  await expect(Skill.fromGit(git, { ref: 'main' })).rejects.toThrow(
    'pinned Git package',
  );
  expect(paths).not.toContain('git/blobs/' + blob);
  responses.set('git/trees/' + tree + '?recursive=1', {
    sha: tree,
    truncated: false,
    tree: [
      { type: 'blob', path: 'plugin.json', mode: '100644', sha: blob },
      {
        type: 'blob',
        path: 'skills/broken',
        mode: '100644',
        sha: 'd'.repeat(40),
      },
    ],
  });
  responses.set('git/blobs/' + blob, {
    sha: blob,
    encoding: 'base64',
    content: btoa(
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'example',
      }),
    ),
  });
  expect((await Plugin.fromGit(git, { ref: 'main' })).skipped).toEqual([
    'Invalid skill: broken',
  ]);
});

it.each(['tree', 'blob'])(
  'cancels an oversized GitHub %s response at the byte limit',
  async (kind) => {
    const sha = 'a'.repeat(40);
    const tree = 'b'.repeat(40);
    const blob = 'c'.repeat(40);
    const listing = {
      sha: tree,
      truncated: false,
      tree: [{ type: 'blob', path: 'SKILL.md', mode: '100644', sha: blob }],
    };
    const file = {
      sha: blob,
      encoding: 'base64',
      content: btoa(doc).replace(/.{60}/g, '$&\n'),
    };
    const body = JSON.stringify(kind === 'tree' ? listing : file).padEnd(
      2 * 1024 * 1024,
    );
    const cancel = vi.fn();
    let overflow = false;
    let blobs = 0;
    const git = GitSource.github('demo/repo', {
      fetch: async (url) => {
        if (String(url).endsWith(blob)) {
          blobs++;
          if (kind === 'tree') return Response.json(file);
        } else if (String(url).includes('/git/trees/')) {
          if (kind === 'blob') return Response.json(listing);
        } else return Response.json({ sha, tree: { sha: tree } });
        return new Response(
          new ReadableStream(
            {
              start(controller) {
                controller.enqueue(new TextEncoder().encode(body));
                if (overflow) controller.enqueue(new Uint8Array([32]));
              },
              pull(controller) {
                controller.close();
              },
              cancel,
            },
            { highWaterMark: 0 },
          ),
        );
      },
    });
    expect((await Skill.fromGit(git, { ref: 'main' })).markdown).toBe(doc);
    overflow = true;
    await expect(Skill.fromGit(git, { ref: 'main' })).rejects.toThrow(
      'pinned Git package',
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(blobs).toBe(kind === 'tree' ? 1 : 2);
  },
);

it('honors cancellation after receiving OpenAI content', async () => {
  const bytes = await zip({ 'SKILL.md': doc });
  const cancel = new AbortController();
  const client = new OpenAI({
    apiKey: 'dummy',
    fetch: async (url) => {
      if (!String(url).endsWith('/content'))
        return Response.json({
          skill_id: 'skill_123',
          version: '7',
          name: 'status',
          description: 'Track returns',
        });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(bytes));
            controller.close();
            queueMicrotask(() => cancel.abort());
          },
        }),
      );
    },
  });
  await expect(
    Skill.fromOpenAI('skill_123', {
      version: '7',
      client,
      signal: cancel.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

it('skips remote attachments when both permission lists are empty', async () => {
  const fetch = vi.fn(async () =>
    zip({
      'plugin.json': JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'support',
      }),
      'skills/status/SKILL.md': doc,
    }),
  );
  const git = new GitSource({ resolve: async () => 'a'.repeat(40), fetch });
  const plugin = await Plugin.fromGit(git, {
    ref: 'main',
    allowResources: false,
    allowScripts: [],
  });
  expect(plugin.skills[0].name).toBe('status');
  expect(fetch.mock.calls[0]).toEqual(['a'.repeat(40), '', undefined, false]);
});

it.skipIf(process.platform === 'win32')(
  'removes a failed local skill workspace after staging an oversized filename',
  async () => {
    const workspaceBaseDir = await mkdtemp(join(tmpdir(), 'skill-sandbox-'));
    try {
      const skill = await Skill.fromZip(
        await zip({
          'SKILL.md': doc,
          'scripts/run.mjs': '',
          ['assets/' + 'x'.repeat(256)]: 'data',
        }),
      );
      const runtime = ScriptRuntime.sandbox({
        runtimeId: 'local-test',
        client: new UnixLocalSandboxClient({ workspaceBaseDir }),
        options: {},
        extensions: ['.mjs'],
        command: ['node'],
      });
      await expect(
        runtime.runner(skill, 'scripts/run.mjs', [], () => {}),
      ).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
      expect(await readdir(workspaceBaseDir)).toEqual([]);
    } finally {
      await rm(workspaceBaseDir, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'keeps bound plugin clients when the optional skills directory is unreadable',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'private-skills-'));
    const skills = join(root, 'skills');
    const url = 'https://example.com/mcp';
    const client = new MCPServerStreamableHttp({ url });
    const schema = 'https://agent-plugins.org/schemas/1.1.0/';
    try {
      await mkdir(skills);
      await writeFile(
        join(root, 'plugin.json'),
        JSON.stringify({
          $schema: schema + 'plugin.schema.json',
          name: 'support',
        }),
      );
      await writeFile(
        join(root, 'mcp.json'),
        JSON.stringify({
          $schema: schema + 'mcp.schema.json',
          mcpServers: { desk: { type: 'streamable-http', url } },
        }),
      );
      await chmod(skills, 0);
      const plugin = await Plugin.fromDirectory(root, {
        servers: { desk: client },
      });
      expect(plugin.skipped).toEqual(['Invalid skills directory.']);
      expect(plugin.servers).toEqual([client]);
    } finally {
      await chmod(skills, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'terminates the UnixLocal script interpreter after a sandbox timeout',
  async () => {
    const client = new UnixLocalSandboxClient();
    const create = client.create.bind(client);
    let pid: number | undefined;
    // Shorten only the yield interval. Use the real process and session teardown.
    vi.spyOn(client, 'create').mockImplementation(async (...args) => {
      const session = await create(...args);
      const exec = session.exec.bind(session);
      vi.spyOn(session, 'exec').mockImplementation(async (request) => {
        const result = await exec({ ...request, yieldTimeMs: 1 });
        await vi.waitFor(
          async () => {
            pid = Number(
              await readFile(
                join(session.state.workspaceRootPath, 'ready'),
                'utf8',
              ),
            );
            expect(pid).toBeGreaterThan(1);
          },
          { timeout: 3000 },
        );
        return result;
      });
      return session;
    });
    const skill = await Skill.fromZip(
      await zip({
        'SKILL.md': doc,
        'scripts/wait.mjs': `import { writeFileSync } from 'node:fs';
writeFileSync('ready', String(process.pid));
setTimeout(() => {}, 10000);`,
      }),
    );
    const runtime = ScriptRuntime.sandbox({
      runtimeId: 'timeout',
      client,
      options: {},
      extensions: ['.mjs'],
      command: [process.execPath],
    });
    expect(await runtime.runner(skill, 'scripts/wait.mjs', [], () => {})).toBe(
      'Skill script failed.',
    );
    expect(() => process.kill(pid!, 0)).toThrowError(
      expect.objectContaining({ code: 'ESRCH' }),
    );
  },
);

it('rejects a replaced resource parent even when the open file is unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdk-parents-'));
  const child = join(root, 'status');
  const assets = join(child, 'assets');
  const real =
    await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises',
    );
  try {
    await mkdir(assets, { recursive: true });
    await writeFile(join(child, 'SKILL.md'), doc);
    await writeFile(join(assets, 'example.txt'), 'example');
    const [skill] = await Skill.fromDirectories(root);
    expect(skill.paths).toEqual(['assets/example.txt']);
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      const handle = await real.open(path, flags, mode);
      if (String(path).endsWith('example.txt')) {
        await rename(assets, join(child, 'previous'));
        await mkdir(assets);
      }
      return handle;
    });
    await expect(Skill.fromDirectories(root)).rejects.toThrow(
      'Package changed during import',
    );
  } finally {
    vi.mocked(open).mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['collection', 'plugin'])(
  'shares the byte limit across local skills in a %s',
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'sdk-collection-'));
    const base = kind === 'plugin' ? join(root, 'skills') : root;
    const load = async (allowResources = true) =>
      kind === 'plugin'
        ? (await Plugin.fromDirectory(root, { allowResources })).skills
        : Skill.fromDirectories(root, { allowResources });
    // Keep the full 16 MiB fixture without instrumenting the SHA-256 loop under V8 coverage.
    const digest = vi
      .spyOn(skillFiles, 'digest')
      .mockImplementation((data) =>
        createHash('sha256').update(data).digest('hex'),
      );
    try {
      const manifest = JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'desk',
      });
      let remaining = 16 * 1024 * 1024;
      if (kind === 'plugin') {
        await writeFile(join(root, 'plugin.json'), manifest);
        remaining -= Buffer.byteLength(manifest);
      }
      for (const name of ['first', 'second']) {
        await mkdir(join(base, name, 'assets'), { recursive: true });
        const text = doc.replace('status', name);
        await writeFile(join(base, name, 'SKILL.md'), text);
        remaining -= Buffer.byteLength(text);
        await writeFile(join(base, name, 'assets', 'data'), '');
      }
      const half = 8 * 1024 * 1024;
      await truncate(join(base, 'first', 'assets', 'data'), half);
      const second = join(base, 'second', 'assets', 'data');
      await truncate(second, remaining - half);
      expect((await load()).map((skill) => skill.name)).toEqual([
        'first',
        'second',
      ]);
      await truncate(second, remaining - half + 1);
      await expect(load()).rejects.toThrow('16 MiB');
      expect((await load(false)).map((skill) => skill.paths)).toEqual([[], []]);
    } finally {
      digest.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('bounds optional plugin children even when they contain no data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdk-plugin-entries-'));
  try {
    await writeFile(
      join(root, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'desk',
      }),
    );
    const base = join(root, 'skills');
    await mkdir(base);
    // The root manifest and skills directory take two of the 1,024 entries.
    await mkdir(join(base, 'empty'));
    const files = 1021;
    for (let i = 0; i < files; i += 32)
      await Promise.all(
        Array.from({ length: Math.min(32, files - i) }, (_, j) =>
          writeFile(join(base, String(i + j)), ''),
        ),
      );
    const load = () => Plugin.fromDirectory(root, { allowResources: false });
    const { skipped } = await load();
    expect(skipped).toHaveLength(files + 1);
    expect(skipped).toContain('Invalid skill: empty');
    await writeFile(join(base, 'extra'), '');
    await expect(load()).rejects.toThrow('1024 entries');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
