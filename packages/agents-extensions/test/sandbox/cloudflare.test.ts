import {
  Manifest,
  SandboxMountError,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
} from '@openai/agents-core/sandbox';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ONE_BY_ONE_PNG } from './imageFixture';
import {
  CloudflareSandboxClient,
  CloudflareSandboxSession,
} from '../../src/sandbox/cloudflare';
import { CloudflareBucketMountStrategy } from '../../src/sandbox/cloudflare/mounts';
import * as workspaceTar from '../../src/sandbox/shared/archive';
import { resolvedRemotePathFromValidationCommand } from './remotePathValidation';
import { makePaxRecord, makeTarArchive } from './tarFixture';
import {
  shellWorkdirCases,
  withShellWorkdirFixture,
} from './shellWorkdirFixture';

const originalFetch = global.fetch;
const originalWebSocket = globalThis.WebSocket;

function jsonResponse(body: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}

function sseExecResponse(
  events: Array<{ event: string; data: string }>,
  options: { trailingDelimiter?: boolean; lineEnding?: '\n' | '\r\n' } = {},
): Response {
  const lineEnding = options.lineEnding ?? '\n';
  const delimiter = `${lineEnding}${lineEnding}`;
  let body = events
    .map(
      ({ event, data }) =>
        `event: ${event}${lineEnding}data: ${data}${delimiter}`,
    )
    .join('');
  if (options.trailingDelimiter === false) {
    body = body.endsWith(delimiter) ? body.slice(0, -delimiter.length) : body;
  }
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
    },
  });
}

test('Cloudflare workerd-facing source avoids static Node-only imports', async () => {
  const cloudflareSource = await readFile(
    new URL('../../src/sandbox/cloudflare/sandbox.ts', import.meta.url),
    'utf8',
  );
  const sharedIndexSource = await readFile(
    new URL('../../src/sandbox/shared/index.ts', import.meta.url),
    'utf8',
  );

  expect(cloudflareSource).not.toMatch(/from ['"]node:/u);
  expect(cloudflareSource).not.toMatch(/\bBuffer\b/u);
  expect(cloudflareSource).not.toMatch(/\bprocess\.env\b/u);
  expect(cloudflareSource).not.toMatch(
    /from ['"]\.\.\/shared\/localSources['"]/u,
  );
  expect(cloudflareSource).toMatch(
    /import\(['"]\.\.\/shared\/localSources['"]\)/u,
  );
  expect(sharedIndexSource).not.toMatch(/from ['"]node:/u);
  expect(sharedIndexSource).not.toMatch(/\bBuffer\b/u);
  expect(sharedIndexSource).not.toMatch(/\bprocess\.env\b/u);
  expect(sharedIndexSource).not.toContain('localSources');
});

describe('CloudflareSandboxClient', () => {
  beforeEach(() => {
    vi.doMock('ws', () => ({ WebSocket: TestWebSocket }));
    global.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/v1/sandbox') && method === 'POST') {
        return jsonResponse({ id: 'cf_test' });
      }

      if (url.includes('/exec') && method === 'POST') {
        const payload = JSON.parse(String(init?.body)) as {
          argv?: string[];
        };
        const shellCommand = payload.argv?.[2] ?? '';
        const resolvedPath =
          resolvedRemotePathFromValidationCommand(shellCommand);

        if (resolvedPath) {
          return sseExecResponse([
            {
              event: 'stdout',
              data: Buffer.from(`${resolvedPath}\n`).toString('base64'),
            },
            { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
          ]);
        }

        if (shellCommand.includes('mkdir -p')) {
          return sseExecResponse([
            { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
          ]);
        }

        if (shellCommand.includes('ls')) {
          return sseExecResponse([
            {
              event: 'stdout',
              data: Buffer.from('README.md\n').toString('base64'),
            },
            { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
          ]);
        }

        if (shellCommand.includes('unterminated-failure')) {
          return sseExecResponse(
            [
              {
                event: 'stderr',
                data: Buffer.from('tail output\n').toString('base64'),
              },
              { event: 'exit', data: JSON.stringify({ exit_code: 7 }) },
            ],
            { trailingDelimiter: false },
          );
        }

        return sseExecResponse([
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ]);
      }

      if (url.includes('/file/workspace/README.md') && method === 'PUT') {
        return new Response(null, { status: 200 });
      }

      if (url.includes('/file/workspace/local.txt') && method === 'PUT') {
        return new Response(null, { status: 200 });
      }

      if (url.includes('/file/tmp/data/note.txt') && method === 'GET') {
        return new Response('old\n', { status: 200 });
      }

      if (url.includes('/file/tmp/data/note.txt') && method === 'PUT') {
        return new Response(null, { status: 200 });
      }

      if (url.includes('/file/workspace/README.md') && method === 'GET') {
        return new Response('# Hello\n', { status: 200 });
      }

      if (url.includes('/file/workspace/pixel.png') && method === 'GET') {
        return sseExecResponse([
          {
            event: 'metadata',
            data: JSON.stringify({ isBinary: true }),
          },
          {
            event: 'chunk',
            data: Buffer.from(ONE_BY_ONE_PNG).toString('base64'),
          },
        ]);
      }

      if (url.includes('/file/workspace/commented.png') && method === 'GET') {
        return new Response(
          [
            ': keepalive',
            '',
            'event: metadata',
            `data: ${JSON.stringify({ isBinary: true })}`,
            '',
            'event: chunk',
            `data: ${Buffer.from(ONE_BY_ONE_PNG).toString('base64')}`,
            '',
          ].join('\n'),
          {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream',
            },
          },
        );
      }

      if (url.includes('/v1/sandbox/cf_test/persist') && method === 'POST') {
        return new Response(
          makeTarArchive([{ name: 'README.md', content: '# Hello\n' }]),
          { status: 200 },
        );
      }

      if (url.includes('/v1/sandbox/cf_test/hydrate') && method === 'POST') {
        return new Response(null, { status: 200 });
      }

      if (url.includes('/v1/sandbox/cf_test/mount') && method === 'POST') {
        return new Response(null, { status: 200 });
      }

      if (url.includes('/v1/sandbox/cf_test/unmount') && method === 'POST') {
        return new Response(null, { status: 200 });
      }

      if (url.includes('/v1/sandbox/cf_test/running') && method === 'GET') {
        return jsonResponse({ running: true });
      }

      if (url.includes('/v1/sandbox/cf_test') && method === 'GET') {
        return jsonResponse({ id: 'cf_test', status: 'running' });
      }

      if (url.includes('/v1/sandbox/cf_test') && method === 'DELETE') {
        return new Response(null, { status: 200 });
      }

      return new Response(null, { status: 404 });
    }) as typeof fetch;
  });

  afterEach(() => {
    vi.doUnmock('ws');
    vi.unstubAllEnvs();
    global.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    TestWebSocket.instances = [];
  });

  test.each(['constructor', 'create options', 'undefined override'] as const)(
    'enforces archive limits from %s before hydration side effects',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 1 };
      const client = new CloudflareSandboxClient({
        workerUrl: 'https://worker.example.com',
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
      vi.mocked(global.fetch).mockClear();
      await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
        'archive extracted size exceeds limit',
      );
      expect(vi.mocked(global.fetch)).not.toHaveBeenCalled();
    },
  );

  test.each(['constructor', 'create options', 'top-level'] as const)(
    'rejects invalid archive limits from %s before provisioning',
    async (source) => {
      const archiveLimits = { maxExtractedBytes: 0 };
      const client = new CloudflareSandboxClient({
        workerUrl: 'https://worker.example.com',
        archiveLimits: source === 'constructor' ? archiveLimits : undefined,
      });
      await expect(
        client.create({
          options: source === 'create options' ? { archiveLimits } : undefined,
          archiveLimits: source === 'top-level' ? archiveLimits : undefined,
        }),
      ).rejects.toThrow('archiveLimits.maxExtractedBytes must be at least 1.');
      expect(vi.mocked(global.fetch)).not.toHaveBeenCalled();
    },
  );

  test('rejects unsupported core create options instead of ignoring them', async () => {
    const client = new CloudflareSandboxClient();

    await expect(
      client.create({
        manifest: new Manifest(),
        snapshot: { type: 'remote' },
      }),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
  });

  test('wraps Cloudflare create worker failures as provider errors', async () => {
    const client = new CloudflareSandboxClient();
    vi.mocked(global.fetch).mockRejectedValueOnce(
      new TypeError('network down'),
    );

    const createPromise = client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    await expect(createPromise).rejects.toBeInstanceOf(SandboxProviderError);
    await expect(createPromise).rejects.toMatchObject({
      details: {
        provider: 'cloudflare',
        operation: 'create sandbox',
        workerUrl: 'https://worker.example.com',
        cause: 'network down',
      },
    });
  });

  test('creates a sandbox, materializes the manifest, and executes commands', async () => {
    const client = new CloudflareSandboxClient();
    const session = await client.create(
      new Manifest({
        entries: {
          'README.md': {
            type: 'file',
            content: '# Hello\n',
          },
        },
      }),
      {
        workerUrl: 'https://worker.example.com',
      },
    );

    const output = await session.execCommand({ cmd: 'ls' });

    expect(output).toContain('README.md');
    expect(session.state.sandboxId).toBe('cf_test');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox',
      expect.objectContaining({
        method: 'POST',
      }),
    );
  });

  describe.skipIf(process.platform === 'win32')(
    'shell command list workdirs',
    () => {
      for (const tty of [false, true]) {
        for (const directory of [
          'existing',
          'missing',
          'inaccessible',
        ] as const) {
          test
            .skipIf(directory === 'inaccessible' && process.getuid?.() === 0)
            .each(shellWorkdirCases)(
            `$name list with ${directory} workdir (tty=${tty})`,
            async ({ command }) => {
              await withShellWorkdirFixture(
                command,
                directory,
                async (fixture) => {
                  const created = await new CloudflareSandboxClient({
                    apiKey: '',
                  }).create(
                    new Manifest({ environment: fixture.environment }),
                    { workerUrl: 'https://worker.example.com' },
                  );
                  // Relocate only the execution fixture; the provider's /workspace does not exist on the test host.
                  const session = new CloudflareSandboxSession({
                    state: {
                      ...created.state,
                      manifest: new Manifest({ root: fixture.workdir }),
                    },
                    apiKey: '',
                  });
                  if (!tty) {
                    global.fetch = vi.fn(async (_input, init) => {
                      const { argv } = JSON.parse(String(init?.body));
                      const result = fixture.runShell(argv);
                      return sseExecResponse([
                        {
                          event: 'stdout',
                          data: Buffer.from(result.stdout).toString('base64'),
                        },
                        {
                          event: 'stderr',
                          data: Buffer.from(result.stderr).toString('base64'),
                        },
                        {
                          event: 'exit',
                          data: JSON.stringify({ exit_code: result.exitCode }),
                        },
                      ]);
                    });
                    return await session.execCommand({
                      cmd: fixture.cmd,
                      workdir: fixture.workdir,
                    });
                  }
                  globalThis.WebSocket =
                    TestWebSocket as unknown as typeof globalThis.WebSocket;
                  const pending = session.execCommand({
                    cmd: fixture.cmd,
                    workdir: fixture.workdir,
                    tty: true,
                    yieldTimeMs: 250,
                  });
                  const socket = await TestWebSocket.nextInstance();
                  const sent = socket.nextSend();
                  socket.open();
                  socket.message(JSON.stringify({ type: 'ready' }));
                  const payload = new TextDecoder().decode(
                    (await sent) as Uint8Array,
                  );
                  const result = fixture.runShell(['/bin/sh', '-c', payload]);
                  socket.message(
                    new TextEncoder().encode(result.stdout + result.stderr),
                  );
                  socket.message(
                    JSON.stringify({ type: 'exit', code: result.exitCode }),
                  );
                  socket.close();
                  return await pending;
                },
              );
            },
          );
        }
      }
    },
  );

  test('passes filesystem runAs through worker exec operations', async () => {
    const client = new CloudflareSandboxClient();
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });
    vi.mocked(global.fetch).mockClear();

    expect(() => session.createEditor('root')).not.toThrow();
    await expect(session.pathExists('README.md', 'root')).resolves.toBe(true);
    await expect(session.directoryExists('.', 'root')).resolves.toBe(true);

    for (const [url, init] of vi.mocked(global.fetch).mock.calls) {
      if (String(url).endsWith('/exec')) {
        const { argv } = JSON.parse(String(init?.body)) as { argv: string[] };
        expect(argv.slice(0, 2)).toEqual(['/bin/sh', '-c']);
        expect(argv[2]).not.toContain('sh -lc');
      }
    }
    expect(
      vi
        .mocked(global.fetch)
        .mock.calls.some(([, init]) =>
          String(init?.body).includes("target_user='root'"),
        ),
    ).toBe(true);
  });

  test.each([
    { status: 1, stderr: 'Permission denied' },
    { status: 2, stderr: 'Input/output error' },
  ])('preserves failed Cloudflare filesystem probes: %j', async (result) => {
    const client = new CloudflareSandboxClient();
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });
    const originalFetchImplementation = vi
      .mocked(global.fetch)
      .getMockImplementation();
    vi.mocked(global.fetch).mockImplementation(async (input, init) => {
      if (String(input).includes('/exec')) {
        const payload = JSON.parse(String(init?.body)) as { argv?: string[] };
        if (payload.argv?.[2]?.startsWith('test -e ')) {
          return sseExecResponse([
            {
              event: 'stderr',
              data: Buffer.from(result.stderr).toString('base64'),
            },
            {
              event: 'exit',
              data: JSON.stringify({ exit_code: result.status }),
            },
          ]);
        }
      }
      return await originalFetchImplementation!(input, init);
    });

    await expect(
      session.pathExists('/workspace/blocked'),
    ).rejects.toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'cloudflare',
        path: '/workspace/blocked',
        status: result.status,
      },
    });
  });

  test.each([undefined, 'root'])(
    'does not expose Cloudflare path probe stdout for runAs %s',
    async (runAs) => {
      const sensitiveOutput = 'sensitive login profile output';
      const client = new CloudflareSandboxClient();
      const session = await client.create(new Manifest(), {
        workerUrl: 'https://worker.example.com',
      });
      const originalFetchImplementation = vi
        .mocked(global.fetch)
        .getMockImplementation();
      vi.mocked(global.fetch).mockImplementation(async (input, init) => {
        if (String(input).includes('/exec')) {
          const payload = JSON.parse(String(init?.body)) as { argv?: string[] };
          if (payload.argv?.[2]?.includes('test -e ')) {
            return sseExecResponse([
              {
                event: 'stdout',
                data: Buffer.from(sensitiveOutput).toString('base64'),
              },
              {
                event: 'stderr',
                data: Buffer.from('Permission denied').toString('base64'),
              },
              {
                event: 'exit',
                data: JSON.stringify({ exit_code: 1 }),
              },
            ]);
          }
        }
        return await originalFetchImplementation!(input, init);
      });

      let thrown: unknown;
      try {
        await session.pathExists('/workspace/blocked', runAs);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(SandboxProviderError);
      expect(thrown).toMatchObject({
        details: {
          provider: 'cloudflare',
          path: '/workspace/blocked',
          status: 1,
          stdoutBytes: sensitiveOutput.length,
        },
      });
      expect((thrown as Error).message).toContain('Permission denied');
      expect((thrown as Error).message).not.toContain(sensitiveOutput);
    },
  );

  test('rejects invalid sandbox ids returned by create', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(
      jsonResponse({ id: '../cf_test' }),
    );
    const client = new CloudflareSandboxClient();

    await expect(
      client.create(new Manifest(), {
        workerUrl: 'https://worker.example.com',
      }),
    ).rejects.toThrow(SandboxProviderError);

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('rejects non-string sandbox ids returned by create', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ id: 123 }));
    const client = new CloudflareSandboxClient();

    await expect(
      client.create(new Manifest(), {
        workerUrl: 'https://worker.example.com',
      }),
    ).rejects.toThrow(SandboxProviderError);

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('treats missing command exit events as failures', async () => {
    const client = new CloudflareSandboxClient();
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });
    vi.mocked(global.fetch).mockResolvedValueOnce(
      sseExecResponse([
        {
          event: 'stdout',
          data: Buffer.from('lost exit\n').toString('base64'),
        },
      ]),
    );

    const output = await session.execCommand({ cmd: 'lost-exit' });

    expect(output).toContain('Process exited with code 1');
    expect(output).toContain('lost exit');
  });

  test('applies provider timeout bundles to Cloudflare requests', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
      timeouts: {
        execTimeoutMs: 101,
        createTimeoutMs: 202,
        requestTimeoutMs: 303,
      },
    });
    const session = await client.create(new Manifest());

    const createCall = vi
      .mocked(global.fetch)
      .mock.calls.find(([input]) => String(input).endsWith('/v1/sandbox'));
    const createInit = createCall?.[1] as RequestInit | undefined;
    expect(JSON.parse(String(createInit?.body))).toMatchObject({
      timeoutMs: 101,
      createTimeoutMs: 202,
    });
    expect(createInit?.signal).toBeInstanceOf(AbortSignal);

    await session.execCommand({ cmd: 'ls' });
    const execCall = vi
      .mocked(global.fetch)
      .mock.calls.find(([input]) => String(input).includes('/exec'));
    const execInit = execCall?.[1] as RequestInit | undefined;
    const execBody = JSON.parse(String(execInit?.body)) as Record<
      string,
      unknown
    >;
    expect(execBody).toMatchObject({ timeout_ms: 101 });
    expect(execBody).not.toHaveProperty('timeoutMs');
    expect(execInit?.signal).toBeInstanceOf(AbortSignal);
  });

  test('materializes local file entries through the Node local source path', async () => {
    const tempDir = await mkdtemp(
      join(process.cwd(), '.tmp-agents-cloudflare-test-'),
    );
    const sourceFile = join(tempDir, 'local.txt');
    await writeFile(sourceFile, 'local source\n');
    try {
      const client = new CloudflareSandboxClient();
      await client.create(
        new Manifest({
          entries: {
            'local.txt': {
              type: 'local_file',
              src: sourceFile,
            },
          },
        }),
        {
          workerUrl: 'https://worker.example.com',
        },
      );

      expect(global.fetch).toHaveBeenCalledWith(
        'https://worker.example.com/v1/sandbox/cf_test/file/workspace/local.txt',
        expect.objectContaining({
          method: 'PUT',
          body: new TextEncoder().encode('local source\n').buffer,
        }),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('deletes the sandbox when manifest application fails during create', async () => {
    global.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/v1/sandbox') && method === 'POST') {
        return jsonResponse({ id: 'cf_test' });
      }

      if (url.includes('/exec') && method === 'POST') {
        const payload = JSON.parse(String(init?.body)) as {
          argv?: string[];
        };
        const resolvedPath = resolvedRemotePathFromValidationCommand(
          payload.argv?.[2] ?? '',
        );
        if (resolvedPath) {
          return sseExecResponse([
            {
              event: 'stdout',
              data: Buffer.from(`${resolvedPath}\n`).toString('base64'),
            },
            { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
          ]);
        }
        return sseExecResponse([
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ]);
      }

      if (url.includes('/file/workspace/README.md') && method === 'PUT') {
        return new Response('write failed', { status: 500 });
      }

      if (url.includes('/v1/sandbox/cf_test') && method === 'DELETE') {
        return new Response(null, { status: 200 });
      }

      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const client = new CloudflareSandboxClient();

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
          workerUrl: 'https://worker.example.com',
        },
      ),
    ).rejects.toMatchObject({
      code: 'provider_error',
      retryable: true,
      details: {
        provider: 'cloudflare',
        operation: 'write file',
        status: 500,
        retryable: true,
        path: '/workspace/README.md',
      },
    });

    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox/cf_test',
      expect.objectContaining({
        method: 'DELETE',
      }),
    );
  });

  test('keeps Cloudflare exec and cleanup details when manifest apply fails', async () => {
    global.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/v1/sandbox') && method === 'POST') {
        return jsonResponse({ id: 'cf_test' });
      }

      if (url.includes('/exec') && method === 'POST') {
        const payload = JSON.parse(String(init?.body)) as {
          argv?: string[];
        };
        const resolvedPath = resolvedRemotePathFromValidationCommand(
          payload.argv?.[2] ?? '',
        );
        if (resolvedPath) {
          return sseExecResponse([
            {
              event: 'stdout',
              data: Buffer.from(`${resolvedPath}\n`).toString('base64'),
            },
            { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
          ]);
        }
        return jsonResponse({
          error: 'pool error: Failed to start container',
          code: 'pool_error',
        });
      }

      if (url.includes('/v1/sandbox/cf_test') && method === 'DELETE') {
        return jsonResponse(
          {
            error: 'pool error: Failed to stop container',
            code: 'pool_error',
          },
          502,
        );
      }

      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const client = new CloudflareSandboxClient();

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
          workerUrl: 'https://worker.example.com',
        },
      ),
    ).rejects.toThrow(
      /Manifest error: CloudflareSandboxClient failed to execute command\..*pool_error: pool error: Failed to start container.*Close error: CloudflareSandboxClient failed to delete sandbox.*"?status"?:\s*502.*pool_error: pool error: Failed to stop container/s,
    );
  });

  test('resolves environment before creating the remote sandbox', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });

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

    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('wraps Cloudflare exec, read, and delete failures as provider errors', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());

    vi.mocked(global.fetch).mockResolvedValueOnce(
      new Response('unavailable', { status: 503 }),
    );
    await expect(session.execCommand({ cmd: 'ls' })).rejects.toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'cloudflare',
        operation: 'execute command',
        status: 503,
        sandboxId: 'cf_test',
        cause: 'unavailable',
      },
    });

    vi.mocked(global.fetch).mockResolvedValueOnce(
      jsonResponse(
        {
          error: 'pool error: Failed to start container',
          code: 'pool_error',
        },
        200,
      ),
    );
    await expect(session.execCommand({ cmd: 'ls' })).rejects.toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'cloudflare',
        operation: 'execute command',
        sandboxId: 'cf_test',
        cause: 'pool_error: pool error: Failed to start container',
      },
    });

    vi.mocked(global.fetch).mockResolvedValueOnce(
      jsonResponse({
        error: 'pool error: Failed to start container',
        code: 'pool_error',
      }),
    );
    await expect(session.execCommand({ cmd: 'ls' })).rejects.toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'cloudflare',
        operation: 'execute command',
        sandboxId: 'cf_test',
        cause: 'pool_error: pool error: Failed to start container',
      },
    });

    vi.mocked(global.fetch)
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stdout',
            data: Buffer.from('/workspace/missing.png\n').toString('base64'),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ]),
      )
      .mockResolvedValueOnce(new Response('missing', { status: 404 }));
    await expect(
      session.viewImage({ path: 'missing.png' }),
    ).rejects.toMatchObject({
      code: 'workspace_read_not_found',
      details: {
        provider: 'cloudflare',
        status: 404,
        sandboxId: 'cf_test',
        path: '/workspace/missing.png',
      },
    });

    vi.mocked(global.fetch).mockResolvedValueOnce(
      jsonResponse(
        {
          error: 'pool error: Failed to stop container',
          code: 'pool_error',
        },
        502,
      ),
    );
    await expect(session.delete()).rejects.toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'cloudflare',
        operation: 'delete sandbox',
        status: 502,
        sandboxId: 'cf_test',
        cause: 'pool_error: pool error: Failed to stop container',
      },
    });
  });

  test('rejects non-workspace roots when applying manifests to sessions', async () => {
    const client = new CloudflareSandboxClient();
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });
    vi.mocked(global.fetch).mockClear();

    await expect(
      session.applyManifest(
        new Manifest({
          root: '/tmp',
          entries: {
            'next.txt': {
              type: 'file',
              content: 'next\n',
            },
          },
        }),
      ),
    ).rejects.toThrow(
      'Cloudflare sandboxes currently require manifest.root="/workspace".',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('fails fast when manifest directory creation exits non-zero', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stdout',
            data: Buffer.from('/workspace/new-dir\n').toString('base64'),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ]),
      )
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stderr',
            data: Buffer.from('permission denied\n').toString('base64'),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 13 }) },
        ]),
      );

    await expect(
      session.applyManifest(
        new Manifest({
          entries: {
            'new-dir': {
              type: 'dir',
            },
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'cloudflare',
        operation: 'create directory',
        path: '/workspace/new-dir',
        exitCode: 13,
        output: 'permission denied',
      },
    });
  });

  test('fails fast when file materialization parent mkdir exits non-zero', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stdout',
            data: Buffer.from('/workspace/nested/file.txt\n').toString(
              'base64',
            ),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ]),
      )
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stderr',
            data: Buffer.from('read-only filesystem\n').toString('base64'),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 30 }) },
        ]),
      );

    await expect(
      session.applyManifest(
        new Manifest({
          entries: {
            'nested/file.txt': {
              type: 'file',
              content: 'hello\n',
            },
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'cloudflare',
        operation: 'create parent directory',
        path: '/workspace/nested',
        exitCode: 30,
        output: 'read-only filesystem',
      },
    });
  });

  test('fails fast when editor mkdir exits non-zero', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stdout',
            data: Buffer.from('/workspace/nested/file.txt\n').toString(
              'base64',
            ),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ]),
      )
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stdout',
            data: Buffer.from('/workspace/nested/file.txt\n').toString(
              'base64',
            ),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ]),
      )
      .mockResolvedValueOnce(
        sseExecResponse([
          { event: 'exit', data: JSON.stringify({ exit_code: 1 }) },
        ]),
      )
      .mockResolvedValueOnce(
        sseExecResponse([
          { event: 'exit', data: JSON.stringify({ exit_code: 1 }) },
        ]),
      )
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stderr',
            data: Buffer.from('mkdir failed\n').toString('base64'),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 1 }) },
        ]),
      );

    await expect(
      session.createEditor().createFile({
        type: 'create_file',
        path: 'nested/file.txt',
        diff: '+hello\n',
      }),
    ).rejects.toMatchObject({
      code: 'provider_error',
      details: {
        provider: 'cloudflare',
        operation: 'create directory',
        path: '/workspace/nested',
        exitCode: 1,
        output: 'mkdir failed',
      },
    });
  });

  test('parses the trailing SSE frame before returning exec output', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });

    const output = await session.execCommand({ cmd: 'unterminated-failure' });

    expect(output).toContain('tail output');
    expect(output).toContain('Process exited with code 7');
  });

  test('parses CRLF-delimited SSE command output', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch).mockResolvedValueOnce(
      sseExecResponse(
        [
          {
            event: 'stdout',
            data: Buffer.from('crlf output\n').toString('base64'),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ],
        { lineEnding: '\r\n' },
      ),
    );

    const output = await session.execCommand({ cmd: 'crlf-output' });

    expect(output).toContain('crlf output');
    expect(output).not.toContain('Process exited with code 1');
  });

  test('decodes binary file SSE that starts with a metadata event', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });

    const image = await session.viewImage({ path: 'pixel.png' });
    const payload = image.image as { data: Uint8Array; mediaType?: string };

    expect(payload.mediaType).toBe('image/png');
    expect([...payload.data.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test('decodes multiline base64 SSE binary payloads', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stdout',
            data: Buffer.from('/workspace/multiline.png\n').toString('base64'),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ]),
      )
      .mockResolvedValueOnce(
        new Response(
          [
            'event: metadata',
            `data: ${JSON.stringify({ isBinary: true })}`,
            '',
            'event: chunk',
            'data: iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD',
            'data: 6AG1e1JrAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==',
            '',
          ].join('\n'),
          {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream',
            },
          },
        ),
      );

    const image = await session.viewImage({ path: 'multiline.png' });
    const payload = image.image as { data: Uint8Array; mediaType?: string };

    expect(payload.mediaType).toBe('image/png');
    expect([...payload.data.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test('returns raw SSE-like file payloads without binary metadata', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    const rawText = ['event: chunk', 'data: not base64', ''].join('\n');
    vi.mocked(global.fetch).mockResolvedValueOnce(
      new Response(rawText, {
        status: 200,
        headers: {
          'Content-Type': 'text/plain',
        },
      }),
    );
    const readFileBytes = (
      session as unknown as {
        readFileBytes(path: string): Promise<Uint8Array>;
      }
    ).readFileBytes.bind(session);

    const bytes = await readFileBytes('/workspace/sse-like.txt');

    expect(new TextDecoder().decode(bytes)).toBe(rawText);
  });

  test('decodes binary file SSE that starts with a comment frame', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });

    const image = await session.viewImage({ path: 'commented.png' });
    const payload = image.image as { data: Uint8Array; mediaType?: string };

    expect(payload.mediaType).toBe('image/png');
    expect([...payload.data.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test('decodes CRLF-delimited binary file SSE', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(
        sseExecResponse([
          {
            event: 'stdout',
            data: Buffer.from('/workspace/crlf.png\n').toString('base64'),
          },
          { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
        ]),
      )
      .mockResolvedValueOnce(
        sseExecResponse(
          [
            {
              event: 'metadata',
              data: JSON.stringify({ isBinary: true }),
            },
            {
              event: 'chunk',
              data: Buffer.from(ONE_BY_ONE_PNG).toString('base64'),
            },
          ],
          { lineEnding: '\r\n' },
        ),
      );

    const image = await session.viewImage({ path: 'crlf.png' });
    const payload = image.image as { data: Uint8Array; mediaType?: string };

    expect(payload.mediaType).toBe('image/png');
    expect([...payload.data.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test('rejects unsafe environment names before building shell commands', async () => {
    const client = new CloudflareSandboxClient();
    const session = await client.create(
      new Manifest({
        environment: {
          'X; touch /tmp/pwned; #': 'bad',
        },
      }),
      {
        workerUrl: 'https://worker.example.com',
      },
    );

    await expect(session.execCommand({ cmd: 'ls' })).rejects.toThrow(
      'Invalid environment variable name',
    );
  });

  test('closes PTY sockets when command building fails before registration', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient();
    const session = await client.create(
      new Manifest({
        environment: {
          'X; touch /tmp/pwned; #': 'bad',
        },
      }),
      {
        workerUrl: 'https://worker.example.com',
      },
    );

    const startedPromise = session.execCommand({
      cmd: 'ls',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));

    await expect(startedPromise).rejects.toThrow(
      'Invalid environment variable name',
    );
    expect(socket.readyState).toBe(3);
    expect(socket.sent).toHaveLength(0);
  });

  test('closes PTY sockets when initial command send fails before registration', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: '' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    socket.send = vi.fn(() => {
      throw new Error('send failed');
    });
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));

    await expect(startedPromise).rejects.toThrow('send failed');
    expect(socket.readyState).toBe(3);
  });

  test('supports PTY execution and stdin through the worker websocket', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: '' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));
    await firstSend;
    socket.message(new TextEncoder().encode('ready\n'));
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
    socket.message(new TextEncoder().encode('next\n'));
    socket.message(JSON.stringify({ type: 'exit', code: 0 }));
    socket.close();
    const next = await writePromise;

    expect(socket.url).toBe(
      'wss://worker.example.com/v1/sandbox/cf_test/pty?cols=80&rows=24',
    );
    expect(new TextDecoder().decode(socket.sent[0] as Uint8Array)).toBe(
      "/bin/sh -c 'cd '\\''/workspace'\\'' || exit $?\necho ready'\n",
    );
    expect(new TextDecoder().decode(socket.sent[1] as Uint8Array)).toBe(
      'echo next\n',
    );
    expect(started).toContain('ready');
    expect(next).toContain('next');
    expect(next).toContain('Process exited with code 0');
  });

  test('collects delayed final PTY bytes after exit status and before socket close', async () => {
    vi.useFakeTimers();
    try {
      globalThis.WebSocket =
        TestWebSocket as unknown as typeof globalThis.WebSocket;
      const client = new CloudflareSandboxClient({ apiKey: '' });
      const session = await client.create(new Manifest(), {
        workerUrl: 'https://worker.example.com',
      });
      const pending = session.execCommand({
        cmd: 'exit 7',
        tty: true,
        yieldTimeMs: 250,
      });
      const socket = await TestWebSocket.nextInstance();
      const firstSend = socket.nextSend();
      socket.open();
      socket.message(JSON.stringify({ type: 'ready' }));
      await firstSend;
      socket.message(new Uint8Array([0xe5]));
      socket.message(JSON.stringify({ type: 'exit', code: 7 }));
      await vi.advanceTimersByTimeAsync(250);
      const first = await pending;
      const sessionId = Number(
        first.match(/Process running with session ID (\d+)/)?.[1],
      );
      expect(sessionId).toBeGreaterThan(0);
      expect(first).not.toContain('\uFFFD');
      expect(socket.readyState).toBe(1);

      const lastPending = session.writeStdin({ sessionId, yieldTimeMs: 250 });
      socket.message(new Uint8Array([0xae, 0x8c]));
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.readyState).toBe(1);
      socket.close();
      const last = await lastPending;
      expect(last).toContain('完');
      expect(last).not.toContain('\uFFFD');
      expect(last).toContain('Process exited with code 7');
      await expect(session.writeStdin({ sessionId })).resolves.toContain(
        'session not found',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps the PTY exit status when session cleanup closes the socket during a poll', async () => {
    vi.useFakeTimers();
    try {
      globalThis.WebSocket =
        TestWebSocket as unknown as typeof globalThis.WebSocket;
      const client = new CloudflareSandboxClient({ apiKey: '' });
      const session = await client.create(new Manifest(), {
        workerUrl: 'https://worker.example.com',
      });
      const pending = session.execCommand({
        cmd: 'exit 7',
        tty: true,
        yieldTimeMs: 250,
      });
      const socket = await TestWebSocket.nextInstance();
      const firstSend = socket.nextSend();
      socket.open();
      socket.message(JSON.stringify({ type: 'ready' }));
      await firstSend;
      await vi.advanceTimersByTimeAsync(250);
      const sessionId = Number(
        (await pending).match(/Process running with session ID (\d+)/)?.[1],
      );
      const poll = session.writeStdin({ sessionId, chars: '' });
      socket.message(JSON.stringify({ type: 'exit', code: 7 }));
      socket.message(new TextEncoder().encode('last output'));
      await session.close();
      await vi.advanceTimersByTimeAsync(5_000);
      const last = await poll;
      expect(last).toContain('last output');
      expect(last).toContain('Process exited with code 7');
      await expect(session.writeStdin({ sessionId })).resolves.toContain(
        'session not found',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('preserves plain-text PTY websocket frames as output', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: '' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));
    await firstSend;
    socket.message('plain text output\n');
    const started = await startedPromise;

    expect(started).toContain('plain text output');
    expect(started).toContain('Process running with session ID');
  });

  test.each(['opening', 'ready'] as const)(
    'settles PTY socket cleanup after %s failure',
    async (phase) => {
      globalThis.WebSocket =
        TestWebSocket as unknown as typeof globalThis.WebSocket;
      const session = await new CloudflareSandboxClient({ apiKey: '' }).create(
        new Manifest(),
        { workerUrl: 'https://worker.example.com' },
      );
      let settled = false;
      const result = session
        .execCommand({ cmd: 'echo ready', tty: true })
        .catch((error) => {
          settled = true;
          return error;
        });
      const socket = await TestWebSocket.nextInstance();
      const finishClose = socket.close.bind(socket);
      const close = vi.spyOn(socket, 'close').mockImplementation(() => {});
      if (phase === 'ready') {
        socket.open();
        socket.message(
          JSON.stringify({ type: 'error', message: 'pty disabled' }),
        );
      } else {
        await vi.waitFor(() => expect(socket.listenerCount('open')).toBe(1));
        socket.error();
      }
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
      finishClose();
      const error = await result;
      expect(error.message).toContain(
        phase === 'ready' ? 'pty disabled' : 'failed to connect',
      );
      expect(socket.sent).toHaveLength(0);
      expect(socket.listenerCount()).toBe(0);
      await session.close();
      expect(close).toHaveBeenCalledOnce();
    },
  );

  test('preserves PTY ready failure when socket close throws', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const session = await new CloudflareSandboxClient({ apiKey: '' }).create(
      new Manifest(),
      { workerUrl: 'https://worker.example.com' },
    );
    const result = session.execCommand({ cmd: 'echo ready', tty: true });
    const socket = await TestWebSocket.nextInstance();
    vi.spyOn(socket, 'close').mockImplementation(() => {
      throw new Error('close failed');
    });
    socket.open();
    socket.message(JSON.stringify({ type: 'error', message: 'pty disabled' }));
    await expect(result).rejects.toThrow('pty disabled');
    expect(socket.listenerCount()).toBe(0);
    await session.close();
  });

  test('rejects PTY error control frames before ready', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: '' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    socket.open();
    socket.message(JSON.stringify({ type: 'error', message: 'pty disabled' }));

    await expect(startedPromise).rejects.toThrow(
      'CloudflareSandboxClient PTY failed before ready: pty disabled',
    );
    expect(socket.sent).toHaveLength(0);
  });

  test('captures binary PTY frames before the ready handshake completes', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: '' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    socket.message(new TextEncoder().encode('boot output\n'));
    socket.message(JSON.stringify({ type: 'ready' }));
    await firstSend;
    const started = await startedPromise;

    expect(started).toContain('boot output');
    expect(started).toContain('Process running with session ID');
  });

  test('parses PTY control messages delivered as binary websocket frames', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: '' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'exit 7',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));
    await firstSend;
    socket.message(Buffer.from(JSON.stringify({ type: 'exit', code: 7 })));
    socket.close();
    const started = await startedPromise;

    expect(started).toContain('Process exited with code 7');
  });

  test('passes PTY auth through the URL when WebSocket headers are unavailable', async () => {
    vi.doMock('ws', () => {
      throw new Error('ws unavailable');
    });
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: 'secret-token' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));
    await firstSend;
    socket.message(JSON.stringify({ type: 'exit', code: 0 }));
    socket.close();
    const started = await startedPromise;
    const socketUrl = new URL(socket.url);

    expect(socketUrl.searchParams.get('authorization')).toBe(
      'Bearer secret-token',
    );
    expect(socketUrl.searchParams.get('cols')).toBe('80');
    expect(socketUrl.searchParams.get('rows')).toBe('24');
    expect(socket.options).toBeUndefined();
    expect(started).toContain('Process exited with code 0');
  });

  test('direct session construction does not attach ambient credentials to HTTP or PTY requests', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const original = await client.create(new Manifest());
    const state = await client.deserializeSessionState(
      await client.serializeSessionState(original.state),
    );
    vi.stubEnv('CLOUDFLARE_SANDBOX_API_KEY', 'synthetic-secret');
    const session = new CloudflareSandboxSession({ state });
    vi.mocked(global.fetch).mockClear();
    await session.running();
    const [, init] = vi.mocked(global.fetch).mock.calls[0];
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    const started = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const sent = socket.nextSend();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));
    await sent;
    socket.message(JSON.stringify({ type: 'exit', code: 0 }));
    socket.close();
    await started;
    expect(new URL(socket.url).searchParams.has('authorization')).toBe(false);
    expect(new Headers(socket.options?.headers).has('Authorization')).toBe(
      false,
    );
  });

  test('passes PTY auth through WebSocket headers for native runtimes', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: 'secret-token' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));
    await firstSend;
    socket.message(JSON.stringify({ type: 'exit', code: 0 }));
    socket.close();
    const started = await startedPromise;
    const socketUrl = new URL(socket.url);

    expect(socketUrl.searchParams.has('authorization')).toBe(false);
    expect(socketUrl.searchParams.get('cols')).toBe('80');
    expect(socketUrl.searchParams.get('rows')).toBe('24');
    expect(socket.options?.headers).toEqual({
      Authorization: 'Bearer secret-token',
    });
    expect(started).toContain('Process exited with code 0');
  });

  test('preserves PTY exit codes after the worker websocket closes', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: '' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));
    await firstSend;
    socket.message(JSON.stringify({ type: 'exit', code: 0 }));
    socket.close();
    const started = await startedPromise;

    expect(started).toContain('Process exited with code 0');
    expect(started).not.toContain('Process exited with code 1');
  });

  test('does not clobber PTY exit codes on websocket errors after exit', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: '' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });

    const startedPromise = session.execCommand({
      cmd: 'echo ready',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));
    await firstSend;
    socket.message(JSON.stringify({ type: 'exit', code: 0 }));
    socket.error();
    const started = await startedPromise;

    expect(started).toContain('Process exited with code 0');
    expect(started).not.toContain('Process exited with code 1');
  });

  test('honors workdir and environment for PTY execution', async () => {
    globalThis.WebSocket =
      TestWebSocket as unknown as typeof globalThis.WebSocket;
    const client = new CloudflareSandboxClient({ apiKey: '' });
    const session = await client.create(
      new Manifest({
        environment: {
          NODE_ENV: 'test',
        },
      }),
      {
        workerUrl: 'https://worker.example.com',
      },
    );

    const startedPromise = session.execCommand({
      cmd: 'npm test',
      workdir: 'app',
      tty: true,
      yieldTimeMs: 250,
    });
    const socket = await TestWebSocket.nextInstance();
    const firstSend = socket.nextSend();
    socket.open();
    socket.message(JSON.stringify({ type: 'ready' }));
    await firstSend;
    socket.message(JSON.stringify({ type: 'exit', code: 0 }));
    await startedPromise;

    expect(new TextDecoder().decode(socket.sent[0] as Uint8Array)).toBe(
      "/bin/sh -c 'cd '\\''/workspace/app'\\'' || exit $?\nexport NODE_ENV='\\''test'\\'' && npm test'\n",
    );
  });

  test.each(['override-key', ''])(
    'preserves the per-worker credential %j through repeated live resume',
    async (apiKey) => {
      const client = new CloudflareSandboxClient({
        workerUrl: 'https://default.example.com',
        apiKey: 'default-key',
      });
      const session = await client.create(new Manifest(), {
        workerUrl: 'https://worker.example.com',
        apiKey,
      });
      vi.mocked(global.fetch).mockClear();
      const first = await client.resume(session.state);
      await client.resume(first.state);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      for (const [, init] of vi.mocked(global.fetch).mock.calls) {
        expect(new Headers(init?.headers).get('Authorization')).toBe(
          apiKey ? 'Bearer override-key' : null,
        );
      }
    },
  );

  test('a running check without credentials cannot authorize a worker for future keys', async () => {
    vi.stubEnv('CLOUDFLARE_SANDBOX_API_KEY', undefined);
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://default.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.stubEnv('CLOUDFLARE_SANDBOX_API_KEY', 'new-key');
    vi.mocked(global.fetch).mockClear();
    await expect(client.resume(session.state)).rejects.toThrow(
      /trusted workerUrl/,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('pins the live worker and sandbox ID without trusting copied or mutated state', async () => {
    const client = new CloudflareSandboxClient({ apiKey: 'client-key' });
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
    });
    const resumed = await client.resume(session.state);
    vi.mocked(global.fetch).mockClear();
    await expect(client.resume({ ...session.state })).rejects.toThrow(
      /trusted workerUrl/,
    );
    resumed.state.sandboxId = 'cf_other';
    await expect(client.resume(resumed.state)).rejects.toThrow(
      /trusted workerUrl/,
    );
    resumed.state.workerUrl = 'https://changed.example.test';
    await expect(client.resume(resumed.state)).rejects.toThrow(
      /trusted workerUrl/,
    );
    expect(global.fetch).not.toHaveBeenCalled();
    await resumed.running();
    await resumed.hydrateWorkspace(await resumed.persistWorkspace());
    await resumed.close();
    const url = 'https://worker.example.com/v1/sandbox/cf_test';
    expect(vi.mocked(global.fetch).mock.calls.map(([input]) => input)).toEqual([
      `${url}/running`,
      `${url}/persist`,
      `${url}/hydrate`,
      url,
    ]);
  });

  test('resumes from serialized state and deletes on close', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });

    await session.close();

    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox/cf_test',
      expect.objectContaining({
        method: 'DELETE',
      }),
    );
  });

  test('requires a sandbox id when resuming from serialized state', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });

    await expect(
      client.resume({
        manifest: new Manifest(),
        workerUrl: 'https://worker.example.com',
        sandboxId: '',
        environment: {},
      }),
    ).rejects.toThrow(
      'Cloudflare sandbox resume requires a persisted sandboxId.',
    );
  });

  test('requires a safe sandbox id when resuming from serialized state', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });

    await expect(
      client.resume({
        manifest: new Manifest(),
        workerUrl: 'https://worker.example.com',
        sandboxId: '../cf_test',
        environment: {},
      }),
    ).rejects.toThrow(
      'Cloudflare sandbox persisted sandboxId must be a safe path segment.',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('requires a string sandbox id when resuming from serialized state', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });

    await expect(
      client.resume({
        manifest: new Manifest(),
        workerUrl: 'https://worker.example.com',
        sandboxId: 123 as unknown as string,
        environment: {},
      }),
    ).rejects.toThrow(
      'Cloudflare sandbox persisted sandboxId must be a safe path segment.',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('requires an absolute worker URL when resuming serialized state', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });

    await expect(
      client.resume({
        manifest: new Manifest(),
        workerUrl: '/relative-worker',
        sandboxId: 'cf_test',
        environment: {},
      }),
    ).rejects.toThrow(
      'Cloudflare sandbox persisted workerUrl must be an absolute http(s) URL.',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('rejects invalid manifests when resuming serialized state', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });

    await expect(
      client.resume({
        manifest: new Manifest({ root: '/tmp' }),
        workerUrl: 'https://worker.example.com',
        sandboxId: 'cf_test',
        environment: {},
      }),
    ).rejects.toThrow(
      'Cloudflare sandboxes currently require manifest.root="/workspace".',
    );
    expect(global.fetch).not.toHaveBeenCalled();

    await expect(
      client.resume({
        manifest: new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'logs',
              region: 'us-east-1',
              accessKeyId: 'access-key',
              secretAccessKey: 'secret-key',
            },
          },
        }),
        workerUrl: 'https://worker.example.com',
        sandboxId: 'cf_test',
        environment: {},
      }),
    ).rejects.toBeInstanceOf(SandboxMountError);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('rejects stale sandboxes during resume before commands run', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });

    await expect(
      client.resume({
        manifest: new Manifest(),
        workerUrl: 'https://worker.example.com',
        sandboxId: 'cf_stale',
        environment: {},
      }),
    ).rejects.toThrow('Cloudflare sandbox cf_stale is no longer running.');

    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox/cf_stale/running',
      expect.objectContaining({
        method: 'GET',
      }),
    );
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/v1/sandbox/cf_stale/exec'),
      expect.anything(),
    );
  });

  test('wraps Cloudflare running lookup failures during resume as provider errors', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    vi.mocked(global.fetch).mockResolvedValueOnce(
      new Response(null, { status: 503 }),
    );

    const resumePromise = client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });

    await expect(resumePromise).rejects.toBeInstanceOf(SandboxProviderError);
    await expect(resumePromise).rejects.toMatchObject({
      details: {
        provider: 'cloudflare',
        operation: 'check running state',
        sandboxId: 'cf_test',
        status: 503,
      },
    });
  });

  test('checks running state through the worker status endpoint', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });

    await expect(session.running()).resolves.toBe(true);

    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox/cf_test/running',
      expect.objectContaining({
        method: 'GET',
      }),
    );
  });

  test('persists and hydrates workspaces through worker archive endpoints', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest({
        entries: {
          'tmp.txt': {
            type: 'file',
            content: 'tmp',
            ephemeral: true,
          },
        },
      }),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });

    const archive = await session.persistWorkspace();
    await session.hydrateWorkspace(archive);

    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox/cf_test/persist?excludes=tmp.txt',
      expect.objectContaining({
        method: 'POST',
      }),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox/cf_test/hydrate',
      expect.objectContaining({
        method: 'POST',
        body: expect.any(ArrayBuffer),
      }),
    );
  });

  test('clears file privilege bits only on the tar sent to the worker for hydration', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());
    const archiveWithMode = (mode: number, directoryType: '\0' | '5') =>
      makeTarArchive([
        { name: 'shared/', type: directoryType, mode: 0o2775 },
        { name: 'run', content: 'script', mode },
        { name: 'link', type: '2', linkName: 'run' },
      ]);
    const original = archiveWithMode(0o6775, '\0');
    vi.mocked(global.fetch).mockResolvedValueOnce(
      new Response(original.slice()),
    );

    const archive = await session.persistWorkspace();
    expect(archive).toEqual(original);
    // Bytes surrounding a caller-provided view must stay out of the request.
    const storage = new Uint8Array(archive.byteLength + 2).fill(0xff);
    const view = storage.subarray(1, -1);
    view.set(archive);
    await session.hydrateWorkspace(view);

    const request = vi.mocked(global.fetch).mock.lastCall?.[1];
    expect(request?.body).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(request?.body as ArrayBuffer)).toEqual(
      archiveWithMode(0o775, '5'),
    );
    expect(view).toEqual(original);
  });

  test('sends the prepared TAR buffer without copying it again or sharing caller storage', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());
    const original = makeTarArchive([{ name: 'run', mode: 0o6755 }]);
    const input = original.slice().buffer;
    // Observe the real preparation result to distinguish reuse from an equal copy.
    const prepare = vi.spyOn(workspaceTar, 'prepareWorkspaceTarForHydration');
    try {
      await session.hydrateWorkspace(input);
      const body = vi.mocked(global.fetch).mock.lastCall?.[1]?.body;
      expect(body).toBe(prepare.mock.results[0].value.buffer);
      expect(body).not.toBe(input);
      expect(new Uint8Array(input)).toEqual(original);
      expect(new Uint8Array(body as ArrayBuffer)).toEqual(
        makeTarArchive([{ name: 'run', mode: 0o755 }]),
      );
    } finally {
      prepare.mockRestore();
    }
  });

  test.each([
    ['BZh91AY&SY', 'compressed tar input not allowed'],
    ['intro\rbegin-base64 0644 notes\n', 'encoded tar input not allowed'],
  ])(
    'rejects an input filter signature before Worker upload (case %#)',
    async (name, reason) => {
      const client = new CloudflareSandboxClient({
        workerUrl: 'https://worker.example.com',
      });
      const session = await client.create(new Manifest());
      vi.mocked(global.fetch).mockClear();
      // Only the filename matches a filter signature. There is no payload.
      const archive = makeTarArchive([{ name }]);

      await expect(session.hydrateWorkspace(archive)).rejects.toMatchObject({
        details: { reason },
      });
      expect(global.fetch).not.toHaveBeenCalled();
    },
  );

  test('checks first-header metadata before sending the archive to the worker', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());
    vi.mocked(global.fetch).mockClear();
    const archive = makeTarArchive([
      { name: 'long', type: 'L', rawUid: 'invalid', content: 'report.txt\0' },
      { name: 'file' },
    ]);

    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
      /invalid octal uid/,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('checks extension header checksums before reading sizes or contacting the worker', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());
    vi.mocked(global.fetch).mockClear();
    const archive = makeTarArchive([
      { name: 'long', type: 'L', content: 'docs/readme\0' },
      { name: 'short', content: 'text' },
    ]);
    // Invalidate both the size and the checksum.
    archive[124] = 0x38;

    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
      /invalid tar header checksum/,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('rejects a symlink with a payload before contacting the worker', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());
    vi.mocked(global.fetch).mockClear();
    const archive = makeTarArchive([
      { name: 'link', type: '2', linkName: 'file', content: 'unexpected' },
    ]);

    await expect(session.hydrateWorkspace(archive)).rejects.toThrow(
      /nonzero symlink size/,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('rejects external symlink targets before hydrating workspace archives', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch).mockClear();

    await expect(
      session.hydrateWorkspace(
        makeTarArchive([{ name: 'link', type: '2', linkName: '/tmp/outside' }]),
      ),
    ).rejects.toThrow(/absolute symlink target not allowed/);

    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('rejects a late symlink parent before uploading a workspace archive', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch).mockClear();

    await expect(
      session.hydrateWorkspace(
        makeTarArchive([
          { name: 'link/child.txt' },
          { name: 'link', type: '2', linkName: 'safe' },
        ]),
      ),
    ).rejects.toMatchObject({
      code: 'archive_error',
      details: {
        member: 'link/child.txt',
        reason: 'archive path descends through non-directory: link',
      },
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('rejects ephemeral paths before hydrating workspace archives', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest({
        entries: {
          logs: { type: 'dir', ephemeral: true },
        },
      }),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch).mockClear();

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

    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('waits for a pending bucket mount before validating hydration', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());
    const fetch = global.fetch;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const mounting = new Promise<void>((resolve) => {
      started = resolve;
    });
    global.fetch = vi.fn(async (input, init) => {
      if (String(input).endsWith('/mount')) {
        started();
        await blocked;
      }
      return fetch(input, init);
    }) as typeof global.fetch;
    const applied = session.applyManifest(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            mountPath: 'nested/data',
            ephemeral: false,
            mountStrategy: new CloudflareBucketMountStrategy(),
          },
        },
      }),
    );
    await mounting;
    const hydration = session.hydrateWorkspace(
      makeTarArchive([{ name: 'nested/data/log' }]),
    );
    release();
    await applied;
    await expect(hydration).rejects.toThrow(/overlaps protected/);
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/hydrate'),
      expect.anything(),
    );
  });

  test('round-trips ordinary files and internal links with a bucket attached', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            mountPath: 'nested/data',
            ephemeral: false,
            mountStrategy: new CloudflareBucketMountStrategy(),
          },
        },
      }),
    );
    const fetch = global.fetch;
    const link = { name: 'nested/link', type: '2' as const, linkName: 'run' };
    const sibling = makeTarArchive([
      { name: 'nested/run', mode: 0o6755 },
      link,
    ]);
    const external = makeTarArchive([{ ...link, linkName: '/outside' }]);
    let download = sibling;
    let uploaded: Uint8Array | undefined;
    global.fetch = vi.fn(async (input, init) => {
      if (String(input).includes('/file/tmp/')) {
        if (init?.method === 'GET') return new Response(download);
        if (init?.method === 'PUT') {
          uploaded = new Uint8Array(init.body as ArrayBuffer);
          return new Response(null, { status: 200 });
        }
      }
      return fetch(input, init);
    }) as typeof global.fetch;
    const saved = await session.persistWorkspace();
    expect(saved).toEqual(sibling);
    await session.hydrateWorkspace(saved);
    expect(uploaded).toEqual(
      makeTarArchive([{ name: 'nested/run', mode: 0o755 }, link]),
    );
    // Python tarfile substitutes '?' for each non-ASCII character in the header.
    const paxPath = (path: string) => ({
      name: 'pax',
      type: 'x' as const,
      content: makePaxRecord('path', path),
    });
    const paxLink = (path: string, name = '?.txt') => [
      paxPath(path),
      { name, type: '2' as const, linkName: 'target' },
    ];
    const links = [...paxLink('é.txt'), ...paxLink('ø.txt')];
    download = makeTarArchive([{ name: 'target' }, ...links]);
    await session.hydrateWorkspace(await session.persistWorkspace());
    expect(uploaded).toEqual(
      makeTarArchive([
        { name: 'target' },
        { name: 'é.txt', type: '2', linkName: 'target' },
        { name: 'ø.txt', type: '2', linkName: 'target' },
      ]),
    );

    const longTarget = 'a'.repeat(130);
    const longLink = (target: string) =>
      makeTarArchive([
        { name: 'pax', type: 'x', content: makePaxRecord('linkpath', target) },
        { ...link, linkName: target.slice(0, 100) },
      ]);
    download = longLink(longTarget);
    await session.hydrateWorkspace(await session.persistWorkspace());
    expect(new TextDecoder().decode(uploaded)).toContain(longTarget);
    download = longLink('/' + longTarget);
    await expect(session.persistWorkspace()).rejects.toThrow(
      /absolute symlink target/,
    );
    await expect(session.hydrateWorkspace(download)).rejects.toThrow(
      /absolute symlink target/,
    );

    download = external;
    await expect(session.persistWorkspace()).rejects.toThrow(
      /absolute symlink target/,
    );
    uploaded = undefined;
    await expect(session.hydrateWorkspace(external)).rejects.toThrow(
      /absolute symlink target/,
    );
    expect(uploaded).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/hydrate'),
      expect.anything(),
    );

    vi.mocked(global.fetch).mockClear();
    await expect(
      session.hydrateWorkspace(makeTarArchive(paxLink('nested/data/link'))),
    ).rejects.toThrow(/overlaps protected/);
    await expect(
      session.hydrateWorkspace(
        makeTarArchive([...links, { name: 'é.txt/child' }]),
      ),
    ).rejects.toThrow(/non-directory/);
    await expect(
      session.hydrateWorkspace(makeTarArchive([...links, ...paxLink('é.txt')])),
    ).rejects.toThrow(/duplicate archive path/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('retains the opaque mount decision from the create request across reconnects', async () => {
    const mounts = [{ bucket: 'logs' }];
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
      mounts,
    });
    const fetch = global.fetch;
    global.fetch = vi.fn(async (input, init) => {
      if (String(input).endsWith('/v1/sandbox')) mounts.length = 0;
      return fetch(input, init);
    }) as typeof global.fetch;
    const session = await client.create(new Manifest());
    expect(client.canReusePreservedOwnedSession(session.state)).toBe(false);
    session.state.mounts!.length = 0;
    const resumed = await client.resume(session.state);
    vi.mocked(global.fetch).mockClear();
    await expect(session.persistWorkspace()).rejects.toThrow(/opaque mounts/);
    await expect(resumed.hydrateWorkspace(makeTarArchive([]))).rejects.toThrow(
      /opaque mounts/,
    );
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await client.serializeSessionState(resumed.state)).toMatchObject({
      __openaiAgentsNonResumableMountAuthority: true,
    });
  });

  test('refuses a direct bucket target outside the configured workspace after resolution', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());
    global.fetch = vi.fn(async () =>
      sseExecResponse([
        {
          event: 'stdout',
          data: Buffer.from('/srv/work/data\n').toString('base64'),
        },
        { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
      ]),
    ) as typeof global.fetch;
    await expect(
      session.mountBucket({
        bucket: 'logs',
        mountPath: 'data',
        options: {
          endpoint: 'https://s3.example.com',
          provider: 's3',
          readOnly: true,
        },
      }),
    ).rejects.toThrow(/workspace root/);
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/mount'),
      expect.anything(),
    );
  });

  test('blocks bucket changes and archives on other handles after a lost mount response', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());
    const fetch = global.fetch;
    let finish!: () => Promise<Response>;
    global.fetch = vi.fn(async (input, init) => {
      if (String(input).endsWith('/mount') && !finish) {
        finish = () => fetch(input, init);
        throw new Error('worker disconnected');
      }
      return fetch(input, init);
    }) as typeof global.fetch;
    const request = {
      bucket: 'logs',
      mountPath: 'data',
      options: {
        endpoint: 'https://s3.example.com',
        provider: 's3' as const,
        readOnly: true,
      },
    };
    await expect(session.mountBucket(request)).rejects.toThrow();
    const resumed = await client.resume(session.state);
    await expect(resumed.mountBucket(request)).rejects.toThrow(/uncertain/);
    await expect(resumed.unmountBucket('data')).rejects.toThrow(/uncertain/);
    await finish();
    vi.mocked(global.fetch).mockClear();
    await expect(session.persistWorkspace()).rejects.toThrow(/uncertain/);
    await expect(
      resumed.hydrateWorkspace(makeTarArchive([{ name: 'data/file' }])),
    ).rejects.toThrow(/uncertain/);
    expect(global.fetch).not.toHaveBeenCalled();
    await resumed.close();
  });

  test('cleans up a mounted archive PUT that finishes after the request deadline', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
      requestTimeoutMs: 100,
    });
    const session = await client.create(new Manifest());
    await session.mountBucket({
      bucket: 'logs',
      mountPath: 'data',
      options: {
        endpoint: 'https://s3.example.com',
        provider: 's3',
        readOnly: true,
      },
    });
    const fetch = global.fetch;
    const events: string[] = [];
    let finish!: () => void;
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    global.fetch = vi.fn(async (input, init) => {
      if (String(input).includes('/file/tmp/') && init?.method === 'PUT') {
        start();
        return new Promise<Response>((resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
          finish = () => {
            events.push('uploaded');
            resolve(new Response(null, { status: 200 }));
          };
        });
      }
      if (
        String(input).endsWith('/exec') &&
        JSON.parse(String(init?.body)).argv[2].includes('rm -f --')
      )
        events.push('cleanup');
      return fetch(input, init);
    }) as typeof global.fetch;
    vi.useFakeTimers();
    try {
      const restore = expect(
        session.hydrateWorkspace(makeTarArchive([])),
      ).rejects.toThrow(/timed out/);
      await started;
      await vi.advanceTimersByTimeAsync(101);
      await restore;
      await expect(session.persistWorkspace()).rejects.toThrow(/uncertain/);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(events).toEqual(['cleanup', 'uploaded', 'cleanup']);
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  test('blocks further mounts when a mounted restore stream ends without an exit', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const first = await client.create(new Manifest());
    const second = await client.resume(first.state);
    const options = {
      endpoint: 'https://s3.example.com',
      provider: 's3' as const,
      readOnly: true,
    };
    await first.mountBucket({ bucket: 'logs', mountPath: 'data', options });
    const fetch = global.fetch;
    let uploaded = false;
    global.fetch = vi.fn(async (input, init) => {
      if (String(input).includes('/file/tmp/') && init?.method === 'PUT') {
        uploaded = true;
        return new Response(null, { status: 200 });
      }
      if (uploaded && String(input).endsWith('/exec')) {
        return sseExecResponse([{ event: 'stdout', data: 'b2s=' }]);
      }
      return fetch(input, init);
    }) as typeof global.fetch;
    await expect(first.hydrateWorkspace(makeTarArchive([]))).rejects.toThrow();
    expect(uploaded).toBe(true);
    await expect(
      second.mountBucket({ bucket: 'other', mountPath: 'other', options }),
    ).rejects.toThrow(/uncertain/);
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/mount'),
      expect.anything(),
    );
    await first.close();
  });

  test.each(['disconnect', 'timeout'])(
    'blocks a queued mount if the worker can still finish an earlier hydration (%s)',
    async (failure) => {
      const client = new CloudflareSandboxClient({
        workerUrl: 'https://worker.example.com',
      });
      const first = await client.create(new Manifest());
      const second = await client.resume(first.state);
      const fetch = global.fetch;
      let failRequest!: () => void;
      let start!: () => void;
      const started = new Promise<void>((resolve) => {
        start = resolve;
      });
      global.fetch = vi.fn(async (input, init) => {
        if (String(input).endsWith('/hydrate')) {
          start();
          return new Promise<Response>((resolve, fail) => {
            failRequest = () =>
              failure === 'timeout'
                ? resolve(new Response(null, { status: 504 }))
                : fail(new Error('worker disconnected'));
          });
        }
        return fetch(input, init);
      }) as typeof global.fetch;
      const hydrate = first.hydrateWorkspace(makeTarArchive([]));
      await started;
      const mount = second.mountBucket({
        bucket: 'logs',
        mountPath: 'data',
        options: {
          endpoint: 'https://s3.example.com',
          provider: 's3',
          readOnly: true,
        },
      });
      failRequest();
      await Promise.all([
        expect(hydrate).rejects.toThrow(),
        expect(mount).rejects.toThrow(/uncertain/),
      ]);
      expect(global.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/mount'),
        expect.anything(),
      );
      await first.close();
    },
  );

  test('serializes hydration and direct bucket changes across clients without sharing credentials', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://shared-worker.example.com',
      apiKey: 'first-client',
    });
    const other = new CloudflareSandboxClient({
      workerUrl: 'https://shared-worker.example.com/',
      apiKey: 'second-client',
    });
    const state = {
      manifest: new Manifest(),
      workerUrl: 'https://shared-worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    };
    const session = await client.resume(state);
    const resumed = await other.resume({ ...state });
    const direct = new CloudflareSandboxSession({
      state: { ...session.state },
      apiKey: 'direct-client',
    });
    const archive = makeTarArchive([{ name: 'nested/data/item' }]);
    const fetch = global.fetch;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const hydrating = new Promise<void>((resolve) => {
      started = resolve;
    });
    const events: string[] = [];
    global.fetch = vi.fn(async (input, init) => {
      if (String(input).endsWith('/hydrate')) {
        started();
        await blocked;
        events.push('hydrate');
      }
      if (String(input).endsWith('/mount')) events.push('mount');
      if (String(input).includes('/file/tmp/'))
        return new Response(makeTarArchive([]));
      return fetch(input, init);
    }) as typeof global.fetch;
    const pending = resumed.hydrateWorkspace(archive);
    await hydrating;
    const mount = session.mountBucket({
      bucket: 'logs',
      mountPath: 'nested/data',
      options: {
        endpoint: 'https://s3.example.com',
        provider: 's3',
        readOnly: true,
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await Promise.all([pending, mount]);
    expect(events).toEqual(['hydrate', 'mount']);
    const auth = (endpoint: string) =>
      new Headers(
        vi
          .mocked(global.fetch)
          .mock.calls.find(([url]) => String(url).endsWith(endpoint))?.[1]
          ?.headers,
      ).get('Authorization');
    expect(auth('/hydrate')).toBe('Bearer second-client');
    expect(auth('/mount')).toBe('Bearer first-client');
    vi.mocked(global.fetch).mockClear();
    await expect(resumed.hydrateWorkspace(archive)).rejects.toThrow(
      /overlaps protected/,
    );
    expect(global.fetch).not.toHaveBeenCalled();
    await expect(direct.hydrateWorkspace(archive)).rejects.toThrow(
      /overlaps protected/,
    );
    await direct.persistWorkspace();
    await resumed.persistWorkspace();
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/persist'),
      expect.anything(),
    );
    await resumed.unmountBucket('nested/data');
    await resumed.hydrateWorkspace(archive);
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/hydrate'),
      expect.anything(),
    );
  });

  test('persists an empty tar when the workspace root is ephemeral', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.resume({
      manifest: new Manifest({
        entries: {
          '': { type: 'dir', ephemeral: true },
        },
      }),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
    });
    vi.mocked(global.fetch).mockClear();

    await expect(session.persistWorkspace()).resolves.toEqual(
      makeTarArchive([]),
    );

    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('rejects unsupported manifest metadata during resume', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });

    await expect(
      client.resume({
        manifest: new Manifest({
          extraPathGrants: [{ path: '/tmp/data' }],
        }),
        workerUrl: 'https://worker.example.com',
        sandboxId: 'cf_test',
        environment: {},
      }),
    ).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('reports configured exposed ports as unsupported until worker resolution exists', async () => {
    const client = new CloudflareSandboxClient();
    const session = await client.create(new Manifest(), {
      workerUrl: 'https://worker.example.com',
      exposedPorts: [3000],
    });

    await expect(session.resolveExposedPort(3000)).rejects.toBeInstanceOf(
      SandboxUnsupportedFeatureError,
    );
    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox',
      expect.objectContaining({
        body: JSON.stringify({ exposedPorts: [3000] }),
      }),
    );
  });

  test('omits opaque provider mount configuration from persisted state', async () => {
    const client = new CloudflareSandboxClient();

    const serialized = await client.serializeSessionState({
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
      mounts: [
        {
          bucket: 'private',
          secretAccessKey: 'CLOUDFLARE_MOUNT_SECRET_SENTINEL',
        },
      ],
    } as never);

    expect(serialized).not.toHaveProperty('mounts');
    expect(serialized).toHaveProperty(
      '__openaiAgentsNonResumableMountAuthority',
      true,
    );
    expect(JSON.stringify(serialized)).not.toContain(
      'CLOUDFLARE_MOUNT_SECRET_SENTINEL',
    );
  });

  test('reuses opaque provider mounts only with exact current options', () => {
    const mounts = [{ bucket: 'private', token: 'current-token' }];
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
      mounts,
    });
    const state = {
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
      mounts,
    } as never;

    expect(client.canReusePreservedOwnedSession(state)).toBe(true);
    expect(
      client.canReusePreservedOwnedSession(state, {
        clientOptions: {
          workerUrl: 'https://worker.example.com',
          mounts: [{ bucket: 'private', token: 'rotated-token' }],
        },
      }),
    ).toBe(false);
    expect(
      client.canReusePreservedOwnedSession(state, {
        clientOptions: {
          workerUrl: 'https://worker.example.com',
          mounts: undefined,
        },
      }),
    ).toBe(false);
  });

  test('rejects serialized opaque mount authority before provider effects', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });

    await expect(
      client.resume({
        manifest: new Manifest(),
        workerUrl: 'https://worker.example.com',
        sandboxId: 'cf_test',
        environment: {},
        __openaiAgentsNonResumableMountAuthority: true,
      }),
    ).rejects.toThrow(/non-resumable mount authority/u);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('rejects deserialized state even when an opaque mount marker is deleted', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const serialized = {
      manifest: new Manifest(),
      workerUrl: 'https://worker.example.com',
      sandboxId: 'cf_test',
      environment: {},
      __openaiAgentsNonResumableMountAuthority: true,
    } as Record<string, unknown>;
    delete serialized.__openaiAgentsNonResumableMountAuthority;
    const state = await client.deserializeSessionState(serialized);

    const otherClient = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
      apiKey: 'synthetic',
    });
    await expect(otherClient.resume(state)).rejects.toThrow(
      /cannot safely resume persisted session state/u,
    );
    await expect(client.resume(state)).rejects.toThrow(
      /cannot safely resume persisted session state/u,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('mounts Cloudflare bucket entries through worker endpoints', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    await client.create(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            prefix: '2026/04',
            region: 'us-east-1',
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key',
            mountPath: 'mounted/logs',
            mountStrategy: new CloudflareBucketMountStrategy(),
          },
        },
      }),
    );

    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox/cf_test/mount',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bucket: 'logs',
          mountPath: '/workspace/mounted/logs',
          options: {
            endpoint: 'https://s3.us-east-1.amazonaws.com',
            provider: 's3',
            readOnly: true,
            prefix: '2026/04',
            credentials: {
              accessKeyId: 'access-key',
              secretAccessKey: 'secret-key',
            },
          },
        }),
      }),
    );
  });

  test.each(['direct', 'manifest'])(
    'retains both paths of a %s bucket on an earlier Cloudflare handle until unmount',
    async (source) => {
      const client = new CloudflareSandboxClient({
        workerUrl: 'https://alias.example.com',
      });
      const owner = await client.create(
        new Manifest({
          entries: { logs: { type: 'dir', ephemeral: true } },
        }),
      );
      const peer = await client.resume({ ...owner.state });
      const fetch = global.fetch;
      const alias = 'alias/logs';
      const target = 'nested/logs';
      let download = makeTarArchive([]);
      global.fetch = vi.fn(async (input, init) => {
        if (String(input).endsWith('/exec')) {
          const command = JSON.parse(String(init?.body)).argv[2];
          if (
            resolvedRemotePathFromValidationCommand(command) ===
            '/workspace/' + alias
          ) {
            return sseExecResponse([
              {
                event: 'stdout',
                data: Buffer.from('/workspace/' + target + '\n').toString(
                  'base64',
                ),
              },
              { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
            ]);
          }
        }
        if (String(input).includes('/file/tmp/')) return new Response(download);
        return fetch(input, init);
      }) as typeof global.fetch;
      if (source === 'manifest') {
        await owner.applyManifest(
          new Manifest({
            entries: {
              data: {
                type: 's3_mount',
                bucket: 'logs',
                mountPath: alias,
                mountStrategy: new CloudflareBucketMountStrategy(),
              },
            },
          }),
        );
      } else {
        await owner.mountBucket({
          bucket: 'logs',
          mountPath: alias,
          options: {
            provider: 's3',
            endpoint: 'https://s3.example.com',
            readOnly: true,
          },
        });
      }
      for (const path of [alias, target]) {
        download = makeTarArchive([{ name: path + '/item' }]);
        await expect(peer.hydrateWorkspace(download)).rejects.toThrow(
          /overlaps protected/,
        );
        await expect(peer.persistWorkspace()).rejects.toThrow(
          /overlaps protected/,
        );
      }
      const longTarget = 'n'.repeat(130) + '\n';
      download = makeTarArchive([
        { name: 'pax', type: 'x', content: makePaxRecord('path', longTarget) },
        { name: longTarget.slice(0, 100), content: 'saved' },
        {
          name: 'pax',
          type: 'x',
          content: makePaxRecord('linkpath', longTarget),
        },
        { name: 'link', type: '2', linkName: longTarget.slice(0, 100) },
      ]);
      const saved = await peer.persistWorkspace();
      await peer.hydrateWorkspace(saved);
      await peer.hydrateWorkspace(makeTarArchive([]));
      expect(global.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/hydrate'),
        expect.anything(),
      );
      await peer.unmountBucket(target);
      await peer.hydrateWorkspace(saved);
      const request = vi
        .mocked(global.fetch)
        .mock.calls.find(([url]) => String(url).endsWith('/hydrate'));
      const sent = new TextDecoder().decode(request?.[1]?.body as ArrayBuffer);
      expect(sent).toContain(makePaxRecord('path', longTarget));
      expect(sent).toContain(makePaxRecord('linkpath', longTarget));
      await expect(
        peer.hydrateWorkspace(makeTarArchive([{ name: 'logs/item' }])),
      ).rejects.toThrow(/overlaps protected/);
      await peer.hydrateWorkspace(
        makeTarArchive([{ name: alias + '/item' }, { name: target + '/item' }]),
      );
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/hydrate'),
        expect.anything(),
      );
      await owner.close();
    },
  );

  test('uses one validated effective path for Cloudflare bucket mounts', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    const session = await client.create(new Manifest());
    let pathResolutions = 0;
    global.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes('/exec') && init?.method === 'POST') {
        const payload = JSON.parse(String(init.body)) as { argv?: string[] };
        if (resolvedRemotePathFromValidationCommand(payload.argv?.[2] ?? '')) {
          pathResolutions += 1;
          const resolvedPath =
            pathResolutions === 1
              ? '/workspace/trusted-target'
              : '/workspace/redirected-target';
          return sseExecResponse([
            {
              event: 'stdout',
              data: Buffer.from(`${resolvedPath}\n`).toString('base64'),
            },
            { event: 'exit', data: JSON.stringify({ exit_code: 0 }) },
          ]);
        }
      }
      if (url.includes('/v1/sandbox/cf_test/mount')) {
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    await session.applyManifest(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'logs',
            mountPath: 'mounted/logs',
            mountStrategy: new CloudflareBucketMountStrategy(),
          },
        },
      }),
    );

    expect(pathResolutions).toBe(1);
    const mountCall = vi
      .mocked(global.fetch)
      .mock.calls.find(([input]) => String(input).includes('/mount'));
    expect(JSON.parse(String(mountCall?.[1]?.body))).toMatchObject({
      mountPath: '/workspace/trusted-target',
    });
    vi.mocked(global.fetch).mockClear();
    await expect(
      session.hydrateWorkspace(
        makeTarArchive([{ name: 'trusted-target/file' }]),
      ),
    ).rejects.toThrow(/overlaps protected/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('forwards Cloudflare bucket provider hints for R2 custom domains', async () => {
    const client = new CloudflareSandboxClient({
      workerUrl: 'https://worker.example.com',
    });
    await client.create(
      new Manifest({
        entries: {
          data: {
            type: 'r2_mount',
            bucket: 'logs',
            accountId: 'account-id',
            customDomain: 'https://logs.example.com',
            mountPath: 'mounted/logs',
            mountStrategy: new CloudflareBucketMountStrategy(),
          },
        },
      }),
    );

    expect(global.fetch).toHaveBeenCalledWith(
      'https://worker.example.com/v1/sandbox/cf_test/mount',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bucket: 'logs',
          mountPath: '/workspace/mounted/logs',
          options: {
            endpoint: 'https://logs.example.com',
            provider: 'r2',
            readOnly: true,
          },
        }),
      }),
    );
  });
});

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

  listenerCount(type?: string): number {
    if (type) return this.listeners.get(type)?.size ?? 0;
    return [...this.listeners.values()].reduce(
      (count, listeners) => count + listeners.size,
      0,
    );
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
    const waiter = this.sendWaiters.shift();
    waiter?.(data);
  }

  close(): void {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.dispatch('close', {});
  }

  error(): void {
    this.dispatch('error', {});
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
