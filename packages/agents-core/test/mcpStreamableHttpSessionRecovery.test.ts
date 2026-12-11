import { describe, expect, it, vi } from 'vitest';
import { getAllMcpTools, MCPServerStreamableHttp } from '../src/mcp';
import { Agent } from '../src/agent';
import { RunContext } from '../src/runContext';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Request = {
  method: string;
  sessionId: string | null;
  arguments?: Record<string, unknown>;
};

// Exercise the real MCP client and HTTP transport. A controlled fetch keeps
// response streams open to reproduce concurrent request and close boundaries.
function fixture(
  options: {
    sessionId?: string;
    stateless?: boolean;
    url?: string;
    beforeList?: () => Promise<void>;
    toolMetadata?: () => Record<string, unknown>;
  } = {},
) {
  let initializations = 0;
  let expire = false;
  let failInitialize = false;
  let failStatus = 404;
  let toolName = 'record';
  let taskRequired = false;
  const requests: Request[] = [];
  const effects: string[] = [];
  const pendingStarted = deferred<void>();
  const pendingResult = deferred<void>();
  const initializeStarted = deferred<void>();
  const initializeResult = deferred<void>();
  let holdInitialize = false;
  let pendingAborted = false;
  const logger = {
    namespace: 'mcp-recovery-test',
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    dontLogModelData: true,
    dontLogToolData: true,
  };
  const server = new MCPServerStreamableHttp({
    name: `session-recovery-${Math.random()}`,
    url: options.url ?? 'https://example.test/mcp',
    sessionId: options.sessionId,
    cacheToolsList: true,
    logger,
    fetch: async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const sessionId = new Headers(init?.headers).get('mcp-session-id');
      if (init?.method !== 'POST') {
        requests.push({ method: init?.method ?? 'GET', sessionId });
        // Existing POST-only servers sometimes use 404 for optional GET/SSE.
        return new Response(null, {
          status: init?.method === 'DELETE' ? 204 : 404,
        });
      }
      const body = JSON.parse(String(init.body));
      requests.push({
        method: body.method,
        sessionId,
        arguments: body.params?.arguments,
      });
      const success = (result: unknown, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
          headers: { 'content-type': 'application/json', ...headers },
        });
      if (body.method === 'server/discover') {
        return new Response('Legacy MCP server', { status: 404 });
      }
      if (body.method === 'initialize') {
        const id = ++initializations;
        if (holdInitialize) {
          initializeStarted.resolve();
          await initializeResult.promise;
        }
        if (failInitialize)
          return new Response('No such route', { status: 404 });
        return success(
          {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'fixture', version: '1' },
          },
          options.stateless ? {} : { 'mcp-session-id': `session-${id}` },
        );
      }
      if (body.method === 'notifications/initialized')
        return new Response(null, { status: 202 });
      if (
        body.method === 'tools/call' &&
        body.params.arguments?.ref === 'pending'
      ) {
        effects.push('pending');
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init.signal?.addEventListener(
              'abort',
              () => {
                pendingAborted = true;
                controller.error(new Error('Pending response aborted'));
              },
              { once: true },
            );
            pendingStarted.resolve();
            void pendingResult.promise.then(() => {
              if (pendingAborted) return;
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pending-result' }] } })}\n\n`,
                ),
              );
              controller.close();
            });
          },
        });
        return new Response(stream, {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (expire) {
        if (body.method === 'tools/call')
          effects.push(String(body.params.arguments.ref));
        return new Response('Session not found', { status: failStatus });
      }
      if (body.method === 'tools/list') {
        await options.beforeList?.();
        return success({
          tools: [
            {
              name: toolName,
              ...(taskRequired
                ? { execution: { taskSupport: 'required' } }
                : {}),
              inputSchema: {
                type: 'object',
                properties: { ref: { type: 'string' } },
              },
              ...options.toolMetadata?.(),
            },
          ],
        });
      }
      if (body.method === 'tools/call') {
        effects.push(String(body.params.arguments.ref));
        return success({
          content: [{ type: 'text', text: String(body.params.arguments.ref) }],
        });
      }
      if (body.method === 'resources/list') return success({ resources: [] });
      if (body.method === 'resources/templates/list')
        return success({ resourceTemplates: [] });
      if (body.method === 'resources/read')
        return success({
          contents: [{ uri: body.params.uri, text: 'resource' }],
        });
      throw new Error(`Unexpected request: ${body.method}`);
    },
  });
  return {
    server,
    requests,
    effects,
    pendingStarted,
    pendingResult,
    initializeStarted,
    initializeResult,
    get initializations() {
      return initializations;
    },
    get pendingAborted() {
      return pendingAborted;
    },
    set expire(value: boolean) {
      expire = value;
    },
    set failInitialize(value: boolean) {
      failInitialize = value;
    },
    set failStatus(value: number) {
      failStatus = value;
    },
    set taskRequired(value: boolean) {
      taskRequired = value;
    },
    set toolName(value: string) {
      toolName = value;
    },
    set holdInitialize(value: boolean) {
      holdInitialize = value;
    },
  };
}

const call = (f: ReturnType<typeof fixture>, ref: string) =>
  f.server.callTool('record', { ref });

describe('Streamable HTTP expired session recovery', () => {
  it.each([false, true])(
    'requires rediscovery of changed callable-filtered definitions (full result: %s)',
    async (fullResult) => {
      let readOnly = true;
      const f = fixture({
        toolMetadata: () => ({ annotations: { readOnlyHint: readOnly } }),
      });
      f.server.useStructuredContent = fullResult;
      f.server.errorFunction = null;
      f.server.toolFilter = async (_context, tool) =>
        tool.annotations?.readOnlyHint === true;
      const context = new RunContext({});
      const agent = new Agent({ name: 'Reader' });
      const discover = () =>
        getAllMcpTools({ mcpServers: [f.server], runContext: context, agent });
      await f.server.connect();
      try {
        const [oldTool] = await discover();
        if (oldTool.type !== 'function')
          throw new Error('Expected function tool');
        f.expire = true;
        await expect(f.server.listResources()).rejects.toMatchObject({
          data: { status: 404 },
        });
        f.expire = false;
        readOnly = false;
        await expect(oldTool.invoke(context, '{}')).rejects.toThrow(
          'definition changed',
        );
        expect(f.effects).toEqual([]);
        expect(await discover()).toEqual([]);

        f.server.toolFilter = async () => true;
        const [freshTool] = await discover();
        if (freshTool.type !== 'function')
          throw new Error('Expected function tool');
        await freshTool.invoke(context, JSON.stringify({ ref: 'fresh' }));
        expect(f.effects).toEqual(['fresh']);
      } finally {
        await f.server.close();
      }
    },
  );

  it.each([false, true])(
    'checks the definition used by the approval policy after recovery (changed=%s)',
    async (changed) => {
      let readOnly = true;
      const f = fixture({
        toolMetadata: () => ({ annotations: { readOnlyHint: readOnly } }),
      });
      f.server.errorFunction = null;
      const context = new RunContext({});
      const agent = new Agent({
        name: 'Reader',
        mcpServers: [f.server],
        mcpConfig: {
          toolNeedsApproval: (_, tool) =>
            tool.annotations?.readOnlyHint !== true,
        },
      });
      await f.server.connect();
      try {
        const [tool] = await agent.getMcpTools(context);
        if (tool.type !== 'function') throw new Error('Expected function tool');
        expect(await tool.needsApproval(context, {}, 'read')).toBe(false);
        f.expire = true;
        await expect(f.server.listResources()).rejects.toMatchObject({
          data: { status: 404 },
        });
        f.expire = false;
        readOnly = !changed;
        const result = tool.invoke(
          context,
          JSON.stringify({ ref: 'recorded' }),
        );
        if (changed) {
          await expect(result).rejects.toThrow('definition changed');
          expect(f.effects).toEqual([]);
        } else {
          await result;
          expect(f.effects).toEqual(['recorded']);
        }
      } finally {
        await f.server.close();
      }
    },
  );

  it.each(['callable', 'static', 'unfiltered'] as const)(
    'preserves %s wrapper recovery with supported metadata',
    async (filter) => {
      let renewed = false;
      const f = fixture({
        toolMetadata: () => ({
          annotations:
            filter === 'callable'
              ? renewed
                ? { title: 'Record', readOnlyHint: true }
                : { readOnlyHint: true, title: 'Record' }
              : { title: renewed ? 'New record' : 'Record' },
        }),
      });
      f.server.errorFunction = null;
      f.server.toolFilter =
        filter === 'callable'
          ? async (_context, tool) => tool.annotations?.readOnlyHint === true
          : filter === 'static'
            ? { allowedToolNames: ['record'] }
            : undefined;
      await f.server.connect();
      try {
        const context = new RunContext({});
        const [tool] = await getAllMcpTools({
          mcpServers: [f.server],
          runContext: context,
          agent: new Agent({ name: 'Reader' }),
        });
        if (tool.type !== 'function') throw new Error('Expected function tool');
        f.expire = true;
        await expect(f.server.listResources()).rejects.toMatchObject({
          data: { status: 404 },
        });
        f.expire = false;
        renewed = true;
        await tool.invoke(context, JSON.stringify({ ref: 'recorded' }));
        expect(f.effects).toEqual(['recorded']);
      } finally {
        await f.server.close();
      }
    },
  );

  it('returns the original 404 without replay, then initializes without the stale id', async () => {
    const f = fixture();
    await f.server.connect();
    try {
      await f.server.listTools();
      f.expire = true;
      await expect(call(f, 'failed')).rejects.toMatchObject({
        data: { status: 404 },
      });
      expect(f.initializations).toBe(1);
      expect(f.effects).toEqual(['failed']);
      f.expire = false;
      f.toolName = 'replacement';
      expect((await f.server.listTools()).map((t) => t.name)).toEqual([
        'replacement',
      ]);
      expect(
        f.requests
          .filter((r) => r.method === 'initialize')
          .map((r) => r.sessionId),
      ).toEqual([null, null]);
      expect(f.server.sessionId).toBe('session-2');
      expect(f.effects).toEqual(['failed']);
    } finally {
      await f.server.close();
    }
  });

  it('lets old SSE work settle before sharing a fresh session for new operations', async () => {
    const f = fixture();
    await f.server.connect();
    try {
      await f.server.listTools();
      const pending = call(f, 'pending');
      await f.pendingStarted.promise;
      f.expire = true;
      await expect(call(f, 'failed')).rejects.toMatchObject({
        data: { status: 404 },
      });
      f.expire = false;
      await expect(call(f, 'blocked')).rejects.toThrow(
        'other operations are in flight',
      );
      await expect(f.server.listTools()).rejects.toThrow(
        'other operations are in flight',
      );
      expect(f.initializations).toBe(1);
      expect(f.pendingAborted).toBe(false);
      f.pendingResult.resolve();
      await expect(pending).resolves.toEqual([
        { type: 'text', text: 'pending-result' },
      ]);
      const result = await Promise.all([
        call(f, 'new-one'),
        call(f, 'new-two'),
      ]);
      expect(result.map((r) => r[0])).toEqual([
        { type: 'text', text: 'new-one' },
        { type: 'text', text: 'new-two' },
      ]);
      expect(f.initializations).toBe(2);
      expect(f.effects).toEqual(['pending', 'failed', 'new-one', 'new-two']);
      expect(f.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
    } finally {
      f.pendingResult.resolve();
      await f.server.close();
    }
  });

  it.each(['tools', 'resources', 'templates', 'read'] as const)(
    'recovers after a failed %s request without retrying it',
    async (operation) => {
      const f = fixture();
      await f.server.connect();
      const run = () =>
        operation === 'tools'
          ? f.server.listTools()
          : operation === 'resources'
            ? f.server.listResources()
            : operation === 'templates'
              ? f.server.listResourceTemplates()
              : f.server.readResource('test://resource');
      try {
        f.expire = true;
        await expect(run()).rejects.toMatchObject({ data: { status: 404 } });
        expect(f.initializations).toBe(1);
        f.expire = false;
        await expect(run()).resolves.toBeDefined();
        expect(f.initializations).toBe(2);
      } finally {
        await f.server.close();
      }
    },
  );

  it.each([{ sessionId: 'pinned' }, { stateless: true }])(
    'keeps explicit and stateless sessions unchanged (%j)',
    async (options) => {
      const f = fixture(options);
      await f.server.connect();
      try {
        f.expire = true;
        await expect(call(f, 'first')).rejects.toMatchObject({
          data: { status: 404 },
        });
        await expect(call(f, 'second')).rejects.toMatchObject({
          data: { status: 404 },
        });
        expect(f.initializations).toBe(options.sessionId ? 0 : 1);
      } finally {
        await f.server.close();
      }
    },
  );

  it('does not renew for other HTTP failures or optional GET 404 responses', async () => {
    const f = fixture();
    await f.server.connect();
    try {
      await call(f, 'first');
      f.expire = true;
      f.failStatus = 500;
      await expect(call(f, 'failed')).rejects.toMatchObject({
        data: { status: 500 },
      });
      f.expire = false;
      await call(f, 'second');
      expect(f.initializations).toBe(1);
      expect(f.requests.some((r) => r.method === 'GET')).toBe(true);
    } finally {
      await f.server.close();
    }
  });

  it('retains recovery when endpoint diagnostics are redacted', async () => {
    const f = fixture({ url: 'https://example.test/mcp?token=secret' });
    await f.server.connect();
    try {
      f.expire = true;
      await expect(call(f, 'failed')).rejects.toMatchObject({
        name: 'MCPTransportError',
      });
      f.expire = false;
      await call(f, 'next');
      expect(f.initializations).toBe(2);
    } finally {
      await f.server.close();
    }
  });

  it('fails a fresh initialize without replaying the original tool or new work', async () => {
    const f = fixture();
    await f.server.connect();
    try {
      f.expire = true;
      await expect(call(f, 'failed')).rejects.toMatchObject({
        data: { status: 404 },
      });
      f.failInitialize = true;
      await expect(
        Promise.all([call(f, 'next-one'), call(f, 'next-two')]),
      ).rejects.toMatchObject({ data: { status: 404 } });
      expect(f.initializations).toBe(2);
      expect(f.effects).toEqual(['failed']);
    } finally {
      await f.server.close();
    }
  });

  it('closes pending expired work and prevents recovery on explicit close', async () => {
    const f = fixture();
    await f.server.connect();
    await f.server.listTools();
    const pending = call(f, 'pending');
    const pendingFailure = expect(pending).rejects.toBeDefined();
    await f.pendingStarted.promise;
    f.expire = true;
    await expect(call(f, 'failed')).rejects.toMatchObject({
      data: { status: 404 },
    });
    f.expire = false;
    await expect(call(f, 'next')).rejects.toThrow(
      'other operations are in flight',
    );
    await f.server.close();
    await pendingFailure;
    expect(f.pendingAborted).toBe(true);
    expect(f.server.sessionId).toBeUndefined();
    await expect(call(f, 'after-close')).rejects.toThrow(
      'Server not initialized',
    );
    expect(f.initializations).toBe(1);
  });

  it.each([
    ['task-only', 'direct'],
    ['task-only', 'resource'],
    ['removed', 'direct'],
    ['removed', 'resource'],
  ] as const)(
    'rejects a %s tool after %s recovery before dispatch',
    async (change, recovery) => {
      const f = fixture();
      await f.server.connect();
      try {
        await f.server.listTools();
        f.expire = true;
        await expect(call(f, 'failed')).rejects.toMatchObject({
          data: { status: 404 },
        });
        f.expire = false;
        f.taskRequired = change === 'task-only';
        if (change === 'removed') f.toolName = 'replacement';
        if (recovery === 'resource') await f.server.listResources();
        for (const ref of ['fresh-direct', 'second-direct']) {
          await expect(call(f, ref)).rejects.toThrow(
            change === 'task-only'
              ? 'requires task-based execution'
              : 'not available in the recovered MCP session',
          );
        }
        expect(f.initializations).toBe(2);
        expect(f.effects).toEqual(['failed']);
        expect(
          f.requests.filter((r) => r.method === 'tools/call'),
        ).toHaveLength(1);
      } finally {
        await f.server.close();
      }
    },
  );

  it('preserves fresh task-only definitions after old work settles', async () => {
    const f = fixture();
    await f.server.connect();
    try {
      await f.server.listTools();
      const pending = call(f, 'pending');
      await f.pendingStarted.promise;
      f.expire = true;
      await expect(call(f, 'failed')).rejects.toMatchObject({
        data: { status: 404 },
      });
      f.expire = false;
      f.taskRequired = true;
      await expect(f.server.listTools()).rejects.toThrow(
        'other operations are in flight',
      );
      f.pendingResult.resolve();
      await pending;
      await f.server.listTools();
      await expect(call(f, 'after-old-settles')).rejects.toThrow(
        'requires task-based execution',
      );
      expect(f.effects).toEqual(['pending', 'failed']);
    } finally {
      f.pendingResult.resolve();
      await f.server.close();
    }
  });

  it.each(['call', 'list'])(
    'keeps a pending %s on the new session valid when the renewing call finishes',
    async (operation) => {
      const first = deferred<void>();
      const second = deferred<void>();
      const firstStarted = deferred<void>();
      const secondStarted = deferred<void>();
      let lists = 0;
      const f = fixture({
        beforeList: async () => {
          if (++lists === 1) {
            firstStarted.resolve();
            return first.promise;
          }
          secondStarted.resolve();
          return second.promise;
        },
      });
      await f.server.connect();
      try {
        f.expire = true;
        await expect(call(f, 'expired')).rejects.toMatchObject({
          data: { status: 404 },
        });
        f.expire = false;
        const renewing = call(f, 'first');
        await firstStarted.promise;
        const pending =
          operation === 'call' ? call(f, 'second') : f.server.listTools();
        await secondStarted.promise;
        first.resolve();
        await renewing;
        second.resolve();
        await expect(pending).resolves.toMatchObject(
          operation === 'call' ? [{ text: 'second' }] : [{ name: 'record' }],
        );
        expect(f.initializations).toBe(2);
        expect(f.effects).toEqual(
          operation === 'call'
            ? ['expired', 'first', 'second']
            : ['expired', 'first'],
        );
      } finally {
        first.resolve();
        second.resolve();
        await f.server.close();
      }
    },
  );

  it('returns a failed fresh discovery without sending or retrying the tool', async () => {
    const f = fixture();
    await f.server.connect();
    try {
      f.expire = true;
      await expect(call(f, 'failed')).rejects.toMatchObject({
        data: { status: 404 },
      });
      f.expire = false;
      await f.server.listResources();
      f.expire = true;
      await expect(call(f, 'blocked-by-list')).rejects.toMatchObject({
        data: { status: 404 },
      });
      expect(f.initializations).toBe(2);
      expect(f.effects).toEqual(['failed']);
    } finally {
      await f.server.close();
    }
  });

  it('does not dispatch a queued call across immediate close', async () => {
    const f = fixture();
    await f.server.connect();
    const queued = call(f, 'queued');
    const rejected = expect(queued).rejects.toBeDefined();
    await f.server.close();
    await rejected;
    expect(f.effects).toEqual([]);
  });

  it('renews a replacement session even while an older renewal is pending', async () => {
    const f = fixture();
    await f.server.connect();
    try {
      f.expire = true;
      await expect(call(f, 'first')).rejects.toMatchObject({
        data: { status: 404 },
      });
      f.expire = false;
      f.holdInitialize = true;
      const stale = expect(call(f, 'stale')).rejects.toThrow(
        'changed during reconnect',
      );
      await f.initializeStarted.promise;
      f.holdInitialize = false;
      await f.server.connect();
      expect(f.server.sessionId).toBe('session-3');

      f.expire = true;
      await expect(call(f, 'second')).rejects.toMatchObject({
        data: { status: 404 },
      });
      f.expire = false;
      const current = call(f, 'current');
      f.initializeResult.resolve();
      await Promise.all([
        stale,
        expect(current).resolves.toEqual([{ type: 'text', text: 'current' }]),
      ]);
      expect(f.server.sessionId).toBe('session-4');
      expect(f.effects).toEqual(['first', 'second', 'current']);
    } finally {
      f.initializeResult.resolve();
      await f.server.close();
    }
  });

  it('does not cross explicit close while fresh initialization is pending', async () => {
    const f = fixture();
    await f.server.connect();
    f.expire = true;
    await expect(call(f, 'failed')).rejects.toMatchObject({
      data: { status: 404 },
    });
    f.expire = false;
    f.holdInitialize = true;
    const next = call(f, 'next');
    const failure = expect(next).rejects.toThrow('changed during reconnect');
    await f.initializeStarted.promise;
    const closed = f.server.close();
    f.initializeResult.resolve();
    await Promise.all([failure, closed]);
    expect(f.server.sessionId).toBeUndefined();
    await expect(call(f, 'after-close')).rejects.toThrow(
      'Server not initialized',
    );
    expect(f.effects).toEqual(['failed']);
  });
});
