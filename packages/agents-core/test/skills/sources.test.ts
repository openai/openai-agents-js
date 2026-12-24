import {
  chmod,
  open,
  rename,
  mkdir,
  writeFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
