import { createServer } from 'node:http';
import { Agent, Runner, tool, ToolCallError } from '@openai/agents';
import { ScriptedModel, functionCall } from '@openai/agents/testing';
import { z } from 'zod';
import { AgentCard, Message, Part, Task, TaskState } from '@a2a-js/sdk';
import { describe, it, expect, vi } from 'vitest';
import { A2AClient, A2AError } from '../src/a2a';

const rpcUrl = 'https://warehouse.example/rpc';
const cardUrl = 'https://warehouse.example/card';
const route = {
  url: rpcUrl,
  protocolBinding: 'JSONRPC',
  protocolVersion: '1.0.1',
};
const advertised = {
  supportedInterfaces: [{ ...route, url: 'https://other.example' }, route],
};
const skill = { id: 'stock', name: 'Inventory', description: 'Count mugs' };
const cardLimit = 1024 * 1024;
const emptySkill = { id: '', name: '', description: '' };
const maxSkills = Math.floor(
  cardLimit / (JSON.stringify(emptySkill).length + 1),
);
const card = AgentCard.fromJSON(advertised);
const task = { id: 'order/1', contextId: 'conversation', status: { state: 6 } };
const message = {
  role: 2,
  messageId: 'reply',
  contextId: 'conversation',
  parts: [{ text: '7' }],
};
async function requestBody(init?: RequestInit) {
  return JSON.parse(await new Response(init?.body).text());
}
function envelope(req: { id: string }, result: unknown) {
  return Response.json({
    jsonrpc: '2.0',
    id: req.id,
    result,
  });
}

describe('A2AClient', () => {
  it('negotiates every hop, checks input state and preserves structured content and opaque IDs', async () => {
    const calls: RequestInit[] = [];
    const requests: Awaited<ReturnType<typeof requestBody>>[] = [];
    const data = { site: 'east', nested: ['東京', '9007199254740993'] };
    const artifacts = [
      {
        artifactId: 'a',
        parts: [{ text: 'inventory' }, { data, metadata: { unit: 'item' } }],
      },
      { artifactId: 'b', parts: [{ text: 'end' }] },
    ];
    const client = new A2AClient({
      rpcUrl,
      cardUrl,
      cardHeaders: { 'X-Role': 'reader' },
      rpcHeaders: { 'X-Role': 'writer' },
      fetch: async (url, init = {}) => {
        calls.push(init);
        if (url === cardUrl) return Response.json(advertised);
        const req = await requestBody(init);
        requests.push(req);
        return envelope(
          req,
          req.method === 'GetTask'
            ? task
            : req.params.message.taskId
              ? {
                  task: {
                    ...task,
                    status: { state: 'TASK_STATE_COMPLETED' },
                    artifacts,
                  },
                }
              : { message },
        );
      },
    });
    const modes = ['application/json'];
    const first = await client.sendMessage('stock', {
      acceptedOutputModes: modes,
    });
    expect(first).toMatchObject({
      parts: [{ content: { $case: 'text', value: '7' } }],
    });
    const result = await client.continueTask(
      task.id,
      [Part.fromJSON({ data }), Part.fromJSON({ text: 'check' })],
      {
        messageId: 'answer',
        acceptedOutputModes: modes,
        returnImmediately: true,
      },
    );
    expect(result).toMatchObject({
      status: { state: TaskState.TASK_STATE_COMPLETED },
      artifacts: [
        {
          parts: [
            { content: { value: 'inventory' } },
            { content: { value: data }, metadata: { unit: 'item' } },
          ],
        },
        { artifactId: 'b' },
      ],
    });
    await client.sendMessage('new', { contextId: result.contextId });
    expect(calls.map((c) => c.method)).toEqual(
      Array(4).fill(['GET', 'POST']).flat(),
    );
    for (const call of calls) {
      expect(call).toMatchObject({ redirect: 'manual', credentials: 'omit' });
      const headers = new Headers(call.headers);
      expect(headers.get('a2a-version')).toBe('1.0');
      expect(headers.get('x-role')).toBe(
        call.method === 'GET' ? 'reader' : 'writer',
      );
    }
    expect(requests.map((r) => r.method)).toEqual([
      'SendMessage',
      'GetTask',
      'SendMessage',
      'SendMessage',
    ]);
    expect(new Set(requests.map((r) => r.id)).size).toBe(4);
    expect(requests[0].params.configuration).toEqual({
      historyLength: 0,
      acceptedOutputModes: modes,
    });
    expect(requests[1].params).toEqual({ id: task.id, historyLength: 0 });
    expect(requests[2].params).toEqual({
      message: {
        messageId: 'answer',
        role: 'ROLE_USER',
        taskId: task.id,
        contextId: task.contextId,
        parts: [{ data }, { text: 'check' }],
      },
      configuration: {
        historyLength: 0,
        acceptedOutputModes: modes,
        returnImmediately: true,
      },
    });
    expect(requests[3].params.message).not.toHaveProperty('taskId');
    expect(requests[3].params.message.contextId).toBe(task.contextId);
    expect(requests[3].params.message.messageId).not.toBe(
      requests[0].params.message.messageId,
    );
  });

  it.each([
    { skills: [0] },
    { skills: [null] },
    { skills: Array(maxSkills + 1).fill({}) },
    { skills: [{ ...skill, description: 7 }] },
    { supportedInterfaces: [route, 0] },
    { signatures: [[]] },
    { capabilities: { extensions: [false] } },
    { securitySchemes: [0] },
    { security_schemes: { auth: 0 } },
    { securityRequirements: [{ schemes: [0] }] },
    { skills: [{ ...skill, security_requirements: [0] }] },
  ])(
    'rejects malformed discovery entries before conversion and dispatch (%#)',
    async (invalid) => {
      const fetch = vi.fn(async () =>
        Response.json({ ...advertised, ...invalid }),
      );
      const client = new A2AClient({ rpcUrl, cardUrl, fetch });
      const decode = vi.spyOn(AgentCard, 'fromJSON');
      try {
        await expect(client.sendMessage('stock')).rejects.toMatchObject({
          reason: 'protocol',
          outcomeUnknown: false,
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(decode).not.toHaveBeenCalled();
      } finally {
        decode.mockRestore();
      }
    },
  );

  it('keeps the order and defaults of skills serialized by the A2A SDK', async () => {
    const source = AgentCard.fromJSON({
      ...advertised,
      skills: [
        { ...skill, id: '' },
        { ...skill, name: '' },
        { ...skill, description: '' },
        { id: 'other' },
        emptySkill,
      ],
    });
    const client = new A2AClient({
      rpcUrl,
      cardUrl,
      fetch: async () => Response.json(AgentCard.toJSON(source)),
    });
    expect(await client.discover()).toEqual(source);
  });

  it('accepts a full card and the corresponding compact skill count', async () => {
    const complete = { ...emptySkill, tags: ['stock'] };
    const available =
      cardLimit - JSON.stringify({ ...advertised, skills: [] }).length;
    const count = Math.floor(
      (available + 1) / (JSON.stringify(complete).length + 1),
    );
    for (const skills of [
      Array(count).fill(complete),
      Array(maxSkills).fill({}),
    ]) {
      const client = new A2AClient({
        rpcUrl,
        cardUrl,
        fetch: async () => Response.json({ ...advertised, skills }),
      });
      expect((await client.discover()).skills).toHaveLength(skills.length);
    }
  });

  it('preserves discovered skills, security requirements and extension data', async () => {
    const requirements = [{ schemes: { auth: { list: ['read'] } } }];
    const extensions = [{ uri: 'urn:stock', params: { values: [0, 1] } }];
    const client = new A2AClient({
      rpcUrl,
      cardUrl,
      fetch: async () =>
        Response.json({
          ...advertised,
          skills: [
            { ...skill, security_requirements: requirements },
            { id: null, name: null, description: null },
          ],
          capabilities: { extensions },
        }),
    });
    expect(await client.discover()).toMatchObject({
      skills: [
        { ...skill, tags: [], securityRequirements: requirements },
        emptySkill,
      ],
      capabilities: { extensions },
    });
  });

  it('copies fixed cards and rejects unsafe destinations', async () => {
    const copy = structuredClone(card);
    const fetch = vi.fn();
    const client = new A2AClient({ rpcUrl, card: copy, fetch });
    copy.supportedInterfaces.length = 0;
    (await client.discover()).supportedInterfaces.length = 0;
    expect(await client.discover()).toEqual(card);
    expect(fetch).not.toHaveBeenCalled();
    for (const url of [
      'http://warehouse.example',
      'https://x@warehouse.example',
      rpcUrl + '?a',
      rpcUrl + '#a',
    ]) {
      expect(() => new A2AClient({ rpcUrl: url, cardUrl: url })).toThrow();
    }
    expect(
      () => new A2AClient({ rpcUrl, cardUrl: 'https://another.example' }),
    ).toThrow();
  });

  it.each([
    { ...route, tenant: 'other' },
    { ...route, protocolVersion: '0.3' },
    { ...route, url: rpcUrl + '/new' },
    route,
  ])('rechecks the card between read and write (%j)', async (next) => {
    const calls: string[] = [];
    const client = new A2AClient({
      rpcUrl,
      cardUrl,
      fetch: async (url, init) => {
        if (url !== cardUrl) {
          const req = await requestBody(init);
          calls.push(req.method);
          return envelope(req, task);
        }
        calls.push('card');
        return Response.json(
          calls.length === 1
            ? advertised
            : {
                supportedInterfaces: [next],
                capabilities: {
                  extensions: next === route ? [{ required: true }] : [],
                },
              },
        );
      },
    });
    await expect(client.continueTask(task.id, 'confirm')).rejects.toMatchObject(
      { reason: 'protocol', outcomeUnknown: false },
    );
    expect(calls).toEqual(['card', 'GetTask', 'card']);
  });

  it.each([6.5, 42, 0, 8, 'TASK_STATE_COMPLETED'])(
    'never answers state %s',
    async (state) => {
      const fetch = vi.fn(async (_url: unknown, init?: RequestInit) =>
        envelope(await requestBody(init), { ...task, status: { state } }),
      );
      await expect(
        new A2AClient({ rpcUrl, card, fetch }).continueTask(task.id, 'confirm'),
      ).rejects.toMatchObject({ outcomeUnknown: false });
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it('checks context across refresh, cancellation and readback', async () => {
    const calls: string[] = [];
    let current: unknown = task;
    const client = new A2AClient({
      rpcUrl,
      card,
      fetch: async (_url, init) => {
        const req = await requestBody(init);
        const { method } = req;
        calls.push(method);
        return envelope(
          req,
          method === 'CancelTask' ? { ...task, status: { state: 5 } } : current,
        );
      },
    });
    const original = await client.getTask(task.id);
    current = { id: task.id, status: { state: 4 } };
    await expect(client.refreshTask(original)).rejects.toMatchObject({
      outcomeUnknown: false,
    });
    await expect(
      client.cancelTask(task.id, { contextId: task.contextId }),
    ).rejects.toMatchObject({ outcomeUnknown: false });
    expect((await client.getTask(task.id)).status?.state).toBe(
      TaskState.TASK_STATE_FAILED,
    );
    current = task;
    expect(
      (await client.cancelTask(task.id, { contextId: task.contextId })).status
        ?.state,
    ).toBe(TaskState.TASK_STATE_CANCELED);
    expect(calls).toEqual([...Array(5).fill('GetTask'), 'CancelTask']);
  });

  it('rejects oversized caller fields before conversion or discovery', async () => {
    const fetch = vi.fn();
    const client = new A2AClient({ rpcUrl, cardUrl, fetch });
    const huge = 'a'.repeat(65537);
    const convert = vi.spyOn(Part, 'toJSON');
    try {
      for (const part of [
        Part.fromJSON({ raw: 'AAAA'.repeat(16385) }),
        Part.fromJSON({ data: { nested: [huge] } }),
        Part.fromJSON({ text: 'ok', metadata: { [huge]: true } }),
      ]) {
        await expect(
          client.continueTask(task.id, [part]),
        ).rejects.toMatchObject({ reason: 'request', outcomeUnknown: false });
      }
      expect(convert).not.toHaveBeenCalled();
    } finally {
      convert.mockRestore();
    }
    await expect(
      client.continueTask(task.id, 'ok', { acceptedOutputModes: [huge] }),
    ).rejects.toThrow(A2AError);
    await expect(
      client.refreshTask(Task.fromJSON({ ...task, id: huge })),
    ).rejects.toThrow(A2AError);
    await expect(
      client.cancelTask(huge, { contextId: task.contextId }),
    ).rejects.toThrow(A2AError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('snapshots nested content before reading a continuation context', async () => {
    const data = { message: { text: 'original' } };
    const modes = ['text/plain'];
    const contextId = 'quote"\\$&';
    const client = new A2AClient({
      rpcUrl,
      card,
      fetch: async (_, init) => {
        const req = await requestBody(init);
        if (req.method === 'GetTask') {
          data.message.text = 'changed';
          modes.length = 0;
          return envelope(req, { ...task, contextId });
        }
        expect(req.params.message).toMatchObject({
          contextId,
          parts: [{ data: { message: { text: 'original' } } }],
        });
        expect(req.params.configuration.acceptedOutputModes).toEqual([
          'text/plain',
        ]);
        return envelope(req, { task: { ...task, contextId } });
      },
    });
    await client.continueTask(task.id, [Part.fromJSON({ data })], {
      acceptedOutputModes: modes,
    });
  });

  it('checks exact UTF-8 size before GetTask and again with the returned context', async () => {
    const calls: string[] = [];
    let bytes = 0;
    const client = new A2AClient({
      rpcUrl,
      card,
      fetch: async (_, init) => {
        const body = await new Response(init?.body).arrayBuffer();
        const req = JSON.parse(new TextDecoder().decode(body));
        calls.push(req.method);
        if (req.method === 'GetTask') return envelope(req, task);
        bytes = body.byteLength;
        return envelope(req, { task });
      },
    });
    const send = (text: string, contextId?: string) =>
      client.continueTask(task.id, text, { messageId: 'm', contextId });
    await send('東', task.contextId);
    const exact = '東' + 'x'.repeat(65536 - bytes);
    await send(exact, task.contextId);
    expect(bytes).toBe(65536);
    calls.length = 0;
    await expect(send(exact + 'x', task.contextId)).rejects.toMatchObject({
      reason: 'request',
      outcomeUnknown: false,
    });
    await expect(send('東'.repeat(23000))).rejects.toThrow(A2AError);
    expect(calls).toEqual([]);
    await expect(send(exact + 'x')).rejects.toMatchObject({
      reason: 'request',
      outcomeUnknown: false,
    });
    expect(calls).toEqual(['GetTask']);
  });

  it('rejects empty input, blank IDs and oversized UTF-8 before dispatch', async () => {
    const fetch = vi.fn();
    const client = new A2AClient({ rpcUrl, cardUrl, fetch });
    for (const value of [' ', '東'.repeat(23000), [], [Part.fromJSON({})]]) {
      await expect(client.sendMessage(value)).rejects.toMatchObject({
        reason: 'request',
        outcomeUnknown: false,
      });
    }
    await expect(client.continueTask(' ', 'confirm')).rejects.toThrow(A2AError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'authorization'],
    [307, 'protocol'],
    [502, 'remote'],
  ] as const)(
    'distinguishes HTTP %i before and after dispatch',
    async (status, reason) => {
      const fetch = async () => new Response('private', { status });
      for (const source of [{ cardUrl }, { card }]) {
        await expect(
          new A2AClient({ rpcUrl, ...source, fetch }).sendMessage('confirm'),
        ).rejects.toMatchObject({ reason, outcomeUnknown: 'card' in source });
      }
    },
  );

  it.each([
    { id: 'wrong' },
    { jsonrpc: '1.0' },
    { error: {} },
    { result: {} },
    { result: { message, task } },
    { result: { message: { ...message, parts: [{ text: ' ' }] } } },
    { result: { message: { ...message, role: 1 } } },
    { result: { task: { ...task, contextId: 'other' } } },
  ])('does not accept an ambiguous write reply (%j)', async (change) => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) =>
      Response.json({
        jsonrpc: '2.0',
        id: (await requestBody(init)).id,
        result: { message },
        ...change,
      }),
    );
    await expect(
      new A2AClient({ rpcUrl, card, fetch }).sendMessage('confirm', {
        contextId: task.contextId,
      }),
    ).rejects.toMatchObject({ reason: 'protocol', outcomeUnknown: true });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('bounds the stream without Content-Length and preserves failure if cleanup fails', async () => {
    const cancel = vi.fn(() => Promise.reject(new Error('private')));
    const response = new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(1048576));
          c.enqueue(new Uint8Array(1));
        },
        cancel,
      }),
    );
    await expect(
      new A2AClient({ rpcUrl, card, fetch: async () => response }).getTask('t'),
    ).rejects.toMatchObject({ reason: 'protocol', outcomeUnknown: false });
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });

  it('shares a single deadline across preflight and the second discovery', async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return url === cardUrl
          ? Response.json(advertised)
          : envelope(await requestBody(init), task);
      });
      const client = new A2AClient({ rpcUrl, cardUrl, timeoutMs: 100, fetch });
      const check = expect(
        client.continueTask(task.id, 'confirm'),
      ).rejects.toMatchObject({ reason: 'timeout', outcomeUnknown: false });
      await vi.advanceTimersByTimeAsync(150);
      await check;
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts just one operation and never retries or cancels remotely', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const cancel = vi.fn();
    const client = new A2AClient({
      rpcUrl,
      card,
      fetch: async (_url, init) => {
        const req = await requestBody(init);
        calls.push(req.method);
        return calls.length === 1
          ? new Response(new ReadableStream({ cancel }))
          : envelope(req, { message });
      },
    });
    const pending = client.sendMessage('confirm', {
      signal: controller.signal,
    });
    await expect(client.sendMessage('stock')).resolves.toMatchObject({
      messageId: 'reply',
    });
    controller.abort(new Error('interrupted'));
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(calls).toEqual(['SendMessage', 'SendMessage']);
  });
  it('propagates a lost confirmation through Runner and reconciles without another tool call', async () => {
    const calls: string[] = [];
    let reservations = 0;
    const client = new A2AClient({
      rpcUrl,
      card,
      fetch: async (_url, init) => {
        const req = await requestBody(init);
        const { method } = req;
        calls.push(method);
        if (method === 'SendMessage') {
          reservations++;
          throw new Error('private transport detail');
        }
        return envelope(req, {
          ...task,
          status: { state: reservations ? 3 : 6 },
        });
      },
    });
    const confirm = tool({
      name: 'confirm',
      description: 'Confirm one order.',
      parameters: z.object({}),
      errorFunction: null,
      execute: async () =>
        client.continueTask(task.id, 'confirm', { contextId: task.contextId }),
    });
    const model = new ScriptedModel([
      [functionCall('confirm', {}, { callId: 'one' })],
    ]);
    const agent = new Agent({
      name: 'Buyer',
      model,
      tools: [confirm],
      toolUseBehavior: 'stop_on_first_tool',
      modelSettings: { parallelToolCalls: false, toolChoice: 'required' },
    });
    const error = await new Runner({ tracingDisabled: true })
      .run(agent, 'Confirm')
      .catch((e) => e);
    expect(error).toBeInstanceOf(ToolCallError);
    expect(error.error).toBeInstanceOf(A2AError);
    expect(error.error).toMatchObject({
      reason: 'transport',
      outcomeUnknown: true,
    });
    expect(String(error)).not.toContain('private');
    expect((await client.getTask(task.id)).status?.state).toBe(
      TaskState.TASK_STATE_COMPLETED,
    );
    expect(calls).toEqual(['GetTask', 'SendMessage', 'GetTask']);
    expect(model.calls).toHaveLength(1);
    expect(reservations).toBe(1);
  });

  it('keeps a deadline while reading the write response and releases the stream', async () => {
    const cancel = vi.fn();
    const fetch = vi.fn(
      async () => new Response(new ReadableStream({ cancel })),
    );
    await expect(
      new A2AClient({ rpcUrl, card, timeoutMs: 50, fetch }).cancelTask(task.id),
    ).rejects.toMatchObject({ reason: 'timeout', outcomeUnknown: true });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects an encoded card without dispatching the RPC', async () => {
    const fetch = vi.fn(async () =>
      Response.json(advertised, { headers: { 'Content-Encoding': 'gzip' } }),
    );
    await expect(
      new A2AClient({ rpcUrl, cardUrl, fetch }).sendMessage('stock'),
    ).rejects.toMatchObject({ reason: 'protocol', outcomeUnknown: false });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('checks the task identity before allowing writes and redacts RPC errors', async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const req = await requestBody(init);
      if (req.method === 'GetTask')
        return envelope(req, { ...task, id: 'other' });
      return Response.json({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32603, message: 'private' },
      });
    });
    const client = new A2AClient({ rpcUrl, card, fetch });
    await expect(client.continueTask(task.id, 'confirm')).rejects.toMatchObject(
      { reason: 'protocol', outcomeUnknown: false },
    );
    await expect(client.cancelTask(task.id)).rejects.toMatchObject({
      reason: 'remote',
      outcomeUnknown: true,
      message: expect.not.stringContaining('private'),
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('closes an unfinished HTTP 205 even when fetch exposes no body', async () => {
    const closed = vi.fn();
    const server = createServer((_request, response) => {
      response.once('close', closed);
      response.writeHead(205, { 'Transfer-Encoding': 'chunked' });
      response.write('x');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing test port.');
      const url = `http://127.0.0.1:${address.port}`;
      const client = new A2AClient({ rpcUrl: url, cardUrl: url });
      await expect(client.discover()).rejects.toMatchObject({
        reason: 'protocol',
        outcomeUnknown: false,
      });
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sends each write only once when the peer responds with HTTP 421', async () => {
    const received: string[] = [];
    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      received.push(JSON.parse(body).method);
      response.writeHead(421).end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing test port.');
      const url = `http://127.0.0.1:${address.port}/rpc`;
      const client = new A2AClient({
        rpcUrl: url,
        card: AgentCard.fromJSON({ supportedInterfaces: [{ ...route, url }] }),
      });
      const expected = { reason: 'remote', outcomeUnknown: true };
      await expect(client.sendMessage('confirm')).rejects.toMatchObject(
        expected,
      );
      await expect(client.cancelTask(task.id)).rejects.toMatchObject(expected);
      expect(received).toEqual(['SendMessage', 'CancelTask']);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([{ text: 7 }, { raw: [1, 2] }])(
    'rejects malformed direct replies before message conversion (%#)',
    async (part) => {
      const client = new A2AClient({
        rpcUrl,
        card,
        fetch: async (_url, init) =>
          envelope(await requestBody(init), {
            message: { ...message, parts: [part] },
          }),
      });
      const decode = vi.spyOn(Message, 'fromJSON');
      try {
        await expect(client.sendMessage('stock')).rejects.toMatchObject({
          reason: 'protocol',
          outcomeUnknown: true,
        });
        expect(decode).not.toHaveBeenCalled();
      } finally {
        decode.mockRestore();
      }
    },
  );

  it.each([
    { artifacts: [{ artifactId: 'a', parts: [] }] },
    { artifacts: [{ artifactId: 'a', parts: [{}] }] },
    { artifacts: [{ artifactId: 'a', parts: [{ raw: 'not base64' }] }] },
    { history: [{ ...message, parts: [{ url: 42 }] }] },
    {
      status: {
        state: 6,
        message: { ...message, parts: [{ text: '7', data: null }] },
      },
    },
    { history: [{ ...message, messageId: 7 }] },
    { artifacts: [{ artifactId: 'a', parts: [{ text: '7', mediaType: 7 }] }] },
  ])(
    'rejects malformed task content before task conversion (%#)',
    async (invalid) => {
      const fetch = vi.fn(async (_url: unknown, init?: RequestInit) =>
        envelope(await requestBody(init), { ...task, ...invalid }),
      );
      const client = new A2AClient({ rpcUrl, card, fetch });
      const decode = vi.spyOn(Task, 'fromJSON');
      try {
        await expect(
          client.continueTask(task.id, 'confirm'),
        ).rejects.toMatchObject({
          reason: 'protocol',
          outcomeUnknown: false,
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(decode).not.toHaveBeenCalled();
      } finally {
        decode.mockRestore();
      }
    },
  );

  it('accepts padded and URL-safe unpadded bytes in a reply', async () => {
    const client = new A2AClient({
      rpcUrl,
      card,
      fetch: async (_url, init) =>
        envelope(await requestBody(init), {
          message: { ...message, parts: [{ raw: '/w==' }, { raw: '_w' }] },
        }),
    });
    const bytes = { content: { $case: 'raw', value: Buffer.from([255]) } };
    await expect(client.sendMessage('files')).resolves.toMatchObject({
      parts: [bytes, bytes],
    });
  });

  it('preserves explicit null data in messages and task results', async () => {
    const parts = [{ data: null }];
    const reply = { ...message, parts };
    const client = new A2AClient({
      rpcUrl,
      card,
      fetch: async (_url, init) => {
        const req = await requestBody(init);
        if (req.method === 'SendMessage')
          return envelope(req, {
            message: { ...message, parts: req.params.message.parts },
          });
        return envelope(req, {
          ...task,
          artifacts: [{ artifactId: 'lookup', parts }],
          status: { state: 3, message: reply },
          history: [{ ...reply, role: 'ROLE_USER' }],
        });
      },
    });
    const content = { $case: 'data', value: null } as const;
    const input = { ...Part.fromJSON({}), content };
    await expect(client.sendMessage([input])).resolves.toMatchObject({
      parts: [{ content }],
    });
    const result = await client.getTask(task.id);
    expect(result.status?.message?.parts[0].content).toEqual(content);
    expect(result.artifacts[0].parts[0].content).toEqual(content);
    expect(result.history[0].parts[0].content).toEqual(content);
  });
});
