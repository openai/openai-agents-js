import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProtocolError,
  SdkErrorCode,
  SdkHttpError,
} from '@modelcontextprotocol/client';
import { z } from 'zod';
import {
  Agent,
  FunctionTool,
  Handoff,
  MCPServerSSE,
  type MCPServerStreamableHttp,
  ModelRequest,
  Runner,
  RunContext,
  RunState,
  ToolNameCollisionPolicy,
  Usage,
  UserError,
  handoff,
  protocol,
  run,
  shellTool,
  setDefaultModelProvider,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  toolNamespace,
  type Span,
  type Trace,
  type TracingProcessor,
} from '../../src';
import logger from '../../src/logger';
import { FUNCTION_TOOL_NAMESPACE } from '../../src/toolIdentity';
import { prepareAgentArtifacts } from '../../src/runner/modelPreparation';
import { withTrace } from '../../src/tracing/context';
import {
  TEST_MODEL_FUNCTION_CALL,
  TEST_MODEL_RESPONSE_BASIC,
  ScriptedModelProvider,
} from '../stubs';
import { ScriptedModel, modelResponse } from '../../src/testing';

class RecordingModel extends ScriptedModel {
  get requests(): readonly Readonly<ModelRequest>[] {
    return this.calls.map((call) => call.request);
  }
}

class RecordingTracingProcessor implements TracingProcessor {
  readonly spansEnded: Span<any>[] = [];

  async onTraceStart(_trace: Trace): Promise<void> {}
  async onTraceEnd(_trace: Trace): Promise<void> {}
  async onSpanStart(_span: Span<any>): Promise<void> {}
  async onSpanEnd(span: Span<any>): Promise<void> {
    this.spansEnded.push(span);
  }
  async shutdown(): Promise<void> {}
  async forceFlush(): Promise<void> {}
}

function functionTool(
  name: string,
  isEnabled: boolean = true,
  description: string = `Tool ${name}`,
  execute: () => string | Promise<string> = async () => name,
): FunctionTool<any, any, any> {
  return tool({
    name,
    description,
    parameters: z.object({}),
    isEnabled,
    execute,
  });
}

async function expectRejectedBeforeModelRequest(args: {
  tools?: FunctionTool<any, any, any>[];
  handoffs?: Handoff<any, any>[];
  expectedMessage: string;
  policy?: ToolNameCollisionPolicy;
}): Promise<void> {
  const model = new RecordingModel([modelResponse(TEST_MODEL_RESPONSE_BASIC)]);
  const agent = new Agent({
    name: 'Collision agent',
    model,
    tools: args.tools,
    handoffs: args.handoffs,
  });

  await expect(
    run(agent, 'hello', {
      toolNameCollisionPolicy: args.policy ?? 'error',
    }),
  ).rejects.toMatchObject({
    name: UserError.name,
    message: args.expectedMessage,
  });
  expect(model.requests).toHaveLength(0);
}

describe('MCP redirect errors in discovery and parent spans', () => {
  const body = 'synthetic redirect response body';
  const statusText = 'synthetic redirect status text';
  const url = 'https://example.test/mcp';
  const destination = 'https://other.invalid/mcp';

  async function streamableServer(
    endpoint = url,
    continuation = false,
    status = 307,
  ) {
    // The server and runner can come from different SDK copies (require and import).
    vi.resetModules();
    const { MCPServerStreamableHttp } = await import('../../src/mcp');
    let firstPage = true;
    return new MCPServerStreamableHttp({
      url: endpoint,
      sessionId: 'test-session',
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'DELETE')
          return new Response(null, { status: 200 });
        if (continuation && firstPage) {
          firstPage = false;
          const request = JSON.parse(String(init?.body));
          return Response.json({
            jsonrpc: '2.0',
            id: request.id,
            result: { tools: [], nextCursor: 'private-cursor' },
          });
        }
        return new Response(body, {
          status,
          statusText,
          headers: { location: destination },
        });
      },
    });
  }

  async function withDiscovery<T>(
    server: MCPServerStreamableHttp | MCPServerSSE,
    check: (agent: Agent, processor: RecordingTracingProcessor) => Promise<T>,
  ) {
    const processor = new RecordingTracingProcessor();
    setTracingDisabled(false);
    setTraceProcessors([processor]);
    try {
      await server.connect();
      const agent = new Agent({
        name: 'Discovery',
        model: new RecordingModel([]),
        mcpServers: [server],
      });
      const result = await check(agent, processor);
      const discovery = processor.spansEnded.find(
        (span) => span.spanData.type === 'mcp_tools',
      );
      const parent = processor.spansEnded.find(
        (span) => span.spanId === discovery?.parentId,
      );
      expect(parent?.spanData.type).toBe('agent');
      const serialized = JSON.stringify(processor.spansEnded);
      expect(serialized).not.toContain(body);
      expect(serialized).not.toContain(statusText);
      expect(serialized).not.toContain(destination);
      expect(discovery?.error?.data).toEqual({ status: 307 });
      expect(parent?.error?.data?.error).toContain('307');
      return result;
    } finally {
      await server.close();
      setTraceProcessors([]);
      setTracingDisabled(true);
    }
  }

  function checkDiscovery(
    server: MCPServerStreamableHttp | MCPServerSSE,
    stream: boolean,
  ) {
    return withDiscovery(server, async (agent) => {
      const completion = stream
        ? (await run(agent, 'hello', { stream: true })).completed
        : run(agent, 'hello');
      return completion.catch((error: unknown) => error);
    });
  }

  it.each([false, true])(
    'preserves the HTTP error class, code and status (stream: %s)',
    async (stream) => {
      const server = await streamableServer();
      const error = await checkDiscovery(server, stream);
      expect(error).toBeInstanceOf(SdkHttpError);
      expect(error).toMatchObject({
        status: 307,
        code: SdkErrorCode.ClientHttpNotImplemented,
      });
      expect((error as SdkHttpError).data).toEqual({ status: 307 });
      expect(String(error)).toContain('list tools');
      expect(String(error)).toContain('307');
      expect(String(error)).not.toContain(destination);
      expect(error).not.toHaveProperty('cause');
    },
  );

  it.each([false, true])(
    'keeps nested discovery details out of enclosing tool and runner spans (handled: %s)',
    async (handled) => {
      await withDiscovery(
        await streamableServer(),
        async (child, processor) => {
          let callbackError: unknown;
          const onError = (_context: unknown, error: unknown) => {
            callbackError = error;
            return 'handled';
          };
          const outer = new Agent({
            name: 'Outer',
            model: new RecordingModel([
              modelResponse({
                output: [{ ...TEST_MODEL_FUNCTION_CALL, arguments: '{}' }],
                usage: new Usage(),
              }),
              modelResponse(TEST_MODEL_RESPONSE_BASIC),
            ]),
            tools: [
              tool({
                name: TEST_MODEL_FUNCTION_CALL.name,
                description: 'Run discovery',
                parameters: z.object({}),
                execute: async () => (await run(child, 'hello')).finalOutput,
                errorFunction: handled ? onError : null,
              }),
            ],
          });
          const result = run(outer, 'hello');
          const expected = { status: 307, data: { status: 307 } };
          if (handled) {
            await result;
            expect(callbackError).toMatchObject(expected);
          } else {
            await expect(result).rejects.toMatchObject({ error: expected });
          }
          const enclosing = processor.spansEnded.find(
            (span) => span.spanData.type === 'function',
          );
          expect(enclosing?.error?.data?.error).toContain('307');
        },
      );
    },
  );

  it.each(['input guardrail', 'output guardrail'])(
    'keeps nested discovery details out of %s spans',
    async (path) => {
      await withDiscovery(await streamableServer(), async (child) => {
        const discover = async (): Promise<never> => {
          await run(child, 'hello');
          throw new Error('Expected discovery to fail');
        };
        const guardrail = {
          name: 'nested',
          execute: discover,
          runInParallel: false,
        };
        const outer = new Agent({
          name: 'Outer',
          model: new RecordingModel([modelResponse(TEST_MODEL_RESPONSE_BASIC)]),
          inputGuardrails: path === 'input guardrail' ? [guardrail] : [],
          outputGuardrails: path === 'output guardrail' ? [guardrail] : [],
        });
        await expect(run(outer, 'hello')).rejects.toThrow();
      });
    },
  );

  it('keeps nested discovery details out of SDK-generated shell output', async () => {
    await withDiscovery(await streamableServer(), async (child, processor) => {
      const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const outer = new Agent({
        name: 'Outer',
        model: new RecordingModel([
          modelResponse({
            output: [
              {
                type: 'shell_call',
                callId: 'nested',
                status: 'completed',
                action: { commands: ['inert'] },
              },
            ],
            usage: new Usage(),
          }),
          modelResponse(TEST_MODEL_RESPONSE_BASIC),
        ]),
        tools: [
          shellTool({
            shell: {
              run: async () => {
                await run(child, 'hello');
                throw new Error('Expected discovery to fail');
              },
            },
          }),
        ],
      });
      const result = await run(outer, 'hello').finally(() => log.mockRestore());
      const output = result.newItems.find(
        (item) => item.type === 'tool_call_output_item',
      );
      expect(JSON.stringify(output?.rawItem)).toContain('307');
      expect(JSON.stringify(output?.rawItem)).not.toContain(body);
      const enclosing = processor.spansEnded.find(
        (span) => span.spanData.type === 'function',
      );
      expect(enclosing?.error?.data?.error).toContain('307');
      expect(JSON.stringify(enclosing)).not.toContain(body);
    });
  });

  it.each([false, true])(
    'retains status on a refused continuation page (sensitive: %s)',
    async (sensitive) => {
      const server = await streamableServer(
        sensitive ? url + '?token=private' : url,
        true,
      );
      const error = await checkDiscovery(server, false);
      expect(String(error)).toContain(
        sensitive ? 'redacted' : 'continuation page',
      );
      expect(String(error)).not.toContain('private');
      expect(String(error)).not.toContain(body);
    },
  );

  it('recognizes a refused redirect when the fetch adapter consumes its options', async () => {
    const { MCPServerStreamableHttp } = await import('../../src/mcp');
    const server = new MCPServerStreamableHttp({
      url,
      sessionId: 'test-session',
      fetch: async (input: string | URL | Request, init: RequestInit) => {
        if (init.method === 'DELETE') return new Response(null);
        const request = new Request(input, init);
        delete init.body;
        const message = await request.json();
        expect(message.method).toBe('tools/list');
        return new Response(body, {
          status: 307,
          statusText,
          headers: { location: destination },
        });
      },
    });
    const error = await checkDiscovery(server, false);
    expect(error).toMatchObject({ status: 307, data: { status: 307 } });
    expect(String(error)).not.toContain(body);
  });

  it('leaves non-redirect HTTP failures unchanged', async () => {
    const server = await streamableServer(url, false, 400);
    try {
      await server.connect();
      await expect(server.listTools()).rejects.toMatchObject({
        status: 400,
        data: { text: body, statusText },
      });
    } finally {
      await server.close();
    }
  });

  it('retains the HTTP status when the configured endpoint needs redaction', async () => {
    const error = await checkDiscovery(
      await streamableServer(url + '?token=private'),
      false,
    );
    expect(error).toMatchObject({ name: 'MCPTransportError' });
    expect(String(error)).not.toContain('private');
    expect(String(error)).not.toContain(body);
  });

  function sseServer(
    sensitive: boolean,
    listResponse:
      | Response
      | { code: number; message: string; data: unknown }
      | (() => Promise<Response>),
  ) {
    const encoder = new TextEncoder();
    let events: ReadableStreamDefaultController<Uint8Array>;
    return new MCPServerSSE({
      url: sensitive ? url + '?token=private' : url,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method !== 'POST') {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              events = controller;
              events.enqueue(
                encoder.encode('event: endpoint\ndata: /messages\n\n'),
              );
            },
          });
          return new Response(stream, {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        const message = JSON.parse(String(init.body));
        const send = (reply: unknown) => {
          events.enqueue(encoder.encode(`data: ${JSON.stringify(reply)}\n\n`));
        };
        if (message.method === 'tools/list') {
          if (typeof listResponse === 'function') return listResponse();
          if (listResponse instanceof Response) return listResponse;
          send({ jsonrpc: '2.0', id: message.id, error: listResponse });
        }
        if (message.method === 'resources/list') {
          send({ jsonrpc: '2.0', id: message.id, result: { resources: [] } });
        }
        if (message.method === 'initialize') {
          const reply = {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'test', version: '1' },
            },
          };
          send(reply);
        }
        return new Response(null, { status: 202 });
      },
    });
  }

  it.each(['Error', 'AbortError'])(
    'preserves a custom SSE fetch rejection (%s) that quotes a redirect',
    async (name) => {
      const failure = Object.assign(
        new Error('Error POSTing to endpoint (HTTP 307): upstream failed'),
        { name, code: name === 'AbortError' ? 'ABORT_ERR' : 'APP_FAILURE' },
      );
      const server = sseServer(false, async () => {
        throw failure;
      });
      try {
        await server.connect();
        await expect(server.listTools()).rejects.toBe(failure);
      } finally {
        await server.close();
      }
    },
  );

  it('keeps a refused SSE response separate from an overlapping fetch rejection', async () => {
    let reading!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          reading();
          await resume;
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const failure = new Error(
      'Error POSTing to endpoint (HTTP 307): upstream failed',
    );
    let first = true;
    const server = sseServer(false, async () => {
      if (!first) throw failure;
      first = false;
      return new Response(stream, { status: 307 });
    });
    try {
      await server.connect();
      const refused = server.listTools().catch((error: unknown) => error);
      await started;
      await expect(server.listTools()).rejects.toBe(failure);
      release();
      const error = await refused;
      expect(error).toMatchObject({ data: { status: 307 } });
      expect(String(error)).not.toContain(body);
    } finally {
      release();
      await server.close();
    }
  });

  it('keeps the listing status when reading the response starts another MCP operation', async () => {
    let resourcesRead = false;
    const server = sseServer(false, async () => {
      const stream = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await server.listResources();
            resourcesRead = true;
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { status: 307 });
    });
    const error = await checkDiscovery(server, false);
    expect(resourcesRead).toBe(true);
    expect(error).toMatchObject({ data: { status: 307 } });
    expect(String(error)).not.toContain(body);
  });

  it('keeps the redirect status when a nested tool call refreshes its tool list', async () => {
    const { MCPServerStreamableHttp } = await import('../../src/mcp');
    let firstList = true;
    let firstCall = true;
    let nestedResult: unknown;
    const server: MCPServerStreamableHttp = new MCPServerStreamableHttp({
      url,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'DELETE') return new Response(null);
        const { id, method } = JSON.parse(String(init?.body));
        const reply = { jsonrpc: '2.0', id };
        const complete = {
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
        };
        if (method === 'server/discover') {
          return Response.json({
            ...reply,
            result: {
              ...complete,
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {} },
            },
          });
        }
        if (method === 'tools/list' && firstList) {
          firstList = false;
          const stream = new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                nestedResult = await server.callTool('nested', {});
                controller.enqueue(new TextEncoder().encode(body));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(stream, { status: 307 });
        }
        if (method === 'tools/call' && firstCall) {
          firstCall = false;
          // A header mismatch makes the MCP client refresh tools/list and retry.
          return Response.json(
            { ...reply, error: { code: -32020, message: 'Header mismatch' } },
            { status: 400 },
          );
        }
        if (method === 'tools/list') {
          return Response.json({
            ...reply,
            result: {
              ...complete,
              tools: [{ name: 'nested', inputSchema: { type: 'object' } }],
            },
          });
        }
        if (method === 'tools/call') {
          return Response.json({
            ...reply,
            result: { ...complete, content: [{ type: 'text', text: 'ok' }] },
          });
        }
        throw new Error(`Unexpected MCP method ${method}`);
      },
    });
    const error = await checkDiscovery(server, false);
    expect(nestedResult).toEqual([{ type: 'text', text: 'ok' }]);
    expect(error).toMatchObject({ data: { status: 307 } });
    expect(String(error)).not.toContain(body);
  });

  it('preserves an SSE protocol error that quotes a redirect failure', async () => {
    const failure = {
      code: -32603,
      message: 'Error POSTing to endpoint (HTTP 307): upstream failed',
      data: { detail: 'application error' },
    };
    const server = sseServer(false, failure);
    try {
      await server.connect();
      const listing = server.listTools();
      await expect(listing).rejects.toBeInstanceOf(ProtocolError);
      await expect(listing).rejects.toMatchObject(failure);
    } finally {
      await server.close();
    }
  });

  it.each([
    [undefined, false],
    ['http://[', false],
    [undefined, true],
  ] as const)(
    'preserves SSE caller diagnostics (Location: %s, sensitive endpoint: %s)',
    async (location, sensitive) => {
      const server = sseServer(
        sensitive,
        new Response(body, {
          status: 307,
          statusText,
          headers: location ? { location } : {},
        }),
      );
      const error = await checkDiscovery(server, false);
      expect(error).toBeInstanceOf(Error);
      if (sensitive) {
        expect(error).toMatchObject({ name: 'MCPTransportError' });
        expect(String(error)).not.toContain('private');
        expect(String(error)).not.toContain(body);
      } else {
        expect(error).toMatchObject({
          message: expect.stringContaining('307'),
          data: { status: 307 },
        });
        expect(String(error)).toContain('list tools');
        expect(String(error)).not.toContain(body);
        expect(error).not.toHaveProperty('cause');
      }
    },
  );
});

describe('model-visible tool name validation', () => {
  setTracingDisabled(true);
  setDefaultModelProvider(new ScriptedModelProvider());

  beforeEach(() => {
    vi.spyOn(logger, 'dontLogToolData', 'get').mockReturnValue(false);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const remediation =
    'Function tools and handoffs must have unique routed names. Assign unique tool names or toolNameOverride values, or use a namespace.';

  it.each([false, true])(
    'redacts collision names from runner span errors (stream: %s)',
    async (stream) => {
      const secretToolName = 'SECRET_COLLISION_TRACE';
      const processor = new RecordingTracingProcessor();
      const model = new RecordingModel([
        modelResponse(TEST_MODEL_RESPONSE_BASIC),
      ]);
      const agent = new Agent({
        name: 'Trace collision agent',
        model,
        tools: [functionTool(secretToolName), functionTool(secretToolName)],
      });
      const runner = new Runner({
        toolNameCollisionPolicy: 'error',
        traceIncludeSensitiveData: false,
      });
      setTraceProcessors([processor]);
      setTracingDisabled(false);

      try {
        if (stream) {
          const result = await runner.run(agent, 'hello', { stream: true });
          await expect(result.completed).rejects.toThrow(secretToolName);
        } else {
          await expect(runner.run(agent, 'hello')).rejects.toThrow(
            secretToolName,
          );
        }

        const spanErrors = processor.spansEnded
          .map((span) => span.error)
          .filter((error) => error !== null);
        expect(spanErrors.length).toBeGreaterThan(0);
        expect(JSON.stringify(spanErrors)).not.toContain(secretToolName);
      } finally {
        setTraceProcessors([]);
        setTracingDisabled(true);
      }
    },
  );

  it('rejects duplicate enabled function tools before a model request', async () => {
    await expectRejectedBeforeModelRequest({
      tools: [functionTool('duplicate'), functionTool('duplicate')],
      expectedMessage: `Duplicate enabled tool name found: 'duplicate' (2 function tools). ${remediation}`,
    });
  });

  it('rejects duplicate enabled function tools within the same namespace', async () => {
    const duplicateTools = toolNamespace({
      name: 'crm',
      description: 'CRM tools',
      tools: [functionTool('duplicate'), functionTool('duplicate')],
    });

    await expectRejectedBeforeModelRequest({
      tools: [...duplicateTools],
      policy: 'warn',
      expectedMessage: `Duplicate enabled tool name found: 'crm.duplicate' (2 function tools). ${remediation}`,
    });
  });

  it.each<ToolNameCollisionPolicy>(['warn', 'error'])(
    'rejects duplicate deferred top-level function tools under the %s policy',
    async (policy) => {
      const first = functionTool('duplicate');
      const second = functionTool('duplicate');
      first.deferLoading = true;
      second.deferLoading = true;

      await expectRejectedBeforeModelRequest({
        tools: [first, second],
        policy,
        expectedMessage: `Duplicate enabled tool name found: 'duplicate' (2 function tools). ${remediation}`,
      });
    },
  );

  it('keeps bare and deferred functions with the same public name distinct', async () => {
    const bare = functionTool('lookup');
    const deferred = functionTool('lookup');
    deferred.deferLoading = true;
    const model = new RecordingModel([
      modelResponse(TEST_MODEL_RESPONSE_BASIC),
    ]);
    const agent = new Agent({
      name: 'Category-aware function agent',
      model,
      tools: [bare, deferred],
    });

    await run(agent, 'hello');

    expect(model.requests[0]?.tools).toEqual([
      expect.objectContaining({ name: 'lookup', deferLoading: false }),
      expect.objectContaining({ name: 'lookup', deferLoading: true }),
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each<ToolNameCollisionPolicy>(['warn', 'error'])(
    'rejects a namespace reserved for deferred top-level tools under the %s policy',
    async (policy) => {
      const reservedNamespaceTool = functionTool('lookup');
      Object.defineProperty(reservedNamespaceTool, FUNCTION_TOOL_NAMESPACE, {
        value: 'lookup',
      });

      await expectRejectedBeforeModelRequest({
        tools: [reservedNamespaceTool],
        policy,
        expectedMessage:
          'Responses tool search reserves same-name namespaces for deferred top-level function tools. Rename the namespace or tool name to avoid ambiguous dispatch.',
      });
    },
  );

  it('rejects duplicate enabled handoffs before a model request', async () => {
    const first = handoff(new Agent({ name: 'First target' }), {
      toolNameOverride: 'duplicate',
    });
    const second = handoff(new Agent({ name: 'Second target' }), {
      toolNameOverride: 'duplicate',
    });

    await expectRejectedBeforeModelRequest({
      handoffs: [first, second],
      expectedMessage: `Duplicate enabled tool name found: 'duplicate' (2 handoffs). ${remediation}`,
    });
  });

  it('rejects mixed enabled function tool and handoff names before a model request', async () => {
    const duplicateHandoff = handoff(new Agent({ name: 'Target' }), {
      toolNameOverride: 'duplicate',
    });

    await expectRejectedBeforeModelRequest({
      tools: [functionTool('duplicate')],
      handoffs: [duplicateHandoff],
      expectedMessage: `Duplicate enabled tool name found: 'duplicate' (function tool and handoff). ${remediation}`,
    });
  });

  it('warns by default and exposes only the last function tool', async () => {
    const model = new RecordingModel([
      modelResponse(TEST_MODEL_RESPONSE_BASIC),
    ]);
    const agent = new Agent({
      name: 'Last function wins agent',
      model,
      tools: [
        functionTool('duplicate', true, 'First tool'),
        functionTool('duplicate', true, 'Second tool'),
      ],
    });

    await run(agent, 'hello');

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.tools).toEqual([
      expect.objectContaining({
        name: 'duplicate',
        description: 'Second tool',
      }),
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      `Duplicate enabled tool name found: 'duplicate' (2 function tools). ${remediation} Only the current dispatch winner will be exposed.`,
    );
  });

  it('dispatches the same last function tool that was exposed to the model', async () => {
    const firstExecute = vi.fn(async () => 'first');
    const secondExecute = vi.fn(async () => 'second');
    const model = new RecordingModel([
      modelResponse({
        output: [
          {
            ...TEST_MODEL_FUNCTION_CALL,
            name: 'duplicate',
            arguments: '{}',
          },
        ],
        usage: new Usage(),
      }),
      modelResponse(TEST_MODEL_RESPONSE_BASIC),
    ]);
    const agent = new Agent({
      name: 'Dispatch winner agent',
      model,
      tools: [
        functionTool('duplicate', true, 'First tool', firstExecute),
        functionTool('duplicate', true, 'Second tool', secondExecute),
      ],
    });

    await run(agent, 'hello');

    expect(model.requests[0]?.tools).toEqual([
      expect.objectContaining({ description: 'Second tool' }),
    ]);
    expect(firstExecute).not.toHaveBeenCalled();
    expect(secondExecute).toHaveBeenCalledTimes(1);
  });

  it('warns by default and gives handoffs priority over function tools', async () => {
    const firstHandoff = handoff(new Agent({ name: 'First target' }), {
      toolNameOverride: 'duplicate',
      toolDescriptionOverride: 'First handoff',
    });
    const secondHandoff = handoff(new Agent({ name: 'Second target' }), {
      toolNameOverride: 'duplicate',
      toolDescriptionOverride: 'Second handoff',
    });
    const model = new RecordingModel([
      modelResponse(TEST_MODEL_RESPONSE_BASIC),
    ]);
    const agent = new Agent({
      name: 'Handoff wins agent',
      model,
      tools: [functionTool('duplicate')],
      handoffs: [firstHandoff, secondHandoff],
    });

    await run(agent, 'hello');

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.tools).toEqual([]);
    expect(model.requests[0]?.handoffs).toEqual([
      expect.objectContaining({
        toolName: 'duplicate',
        toolDescription: 'Second handoff',
      }),
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      `Duplicate enabled tool name found: 'duplicate' (function tool and 2 handoffs). ${remediation} Only the current dispatch winner will be exposed.`,
    );
  });

  it('ignores disabled function tools and handoffs when checking names', async () => {
    const enabledHandoff = handoff(new Agent({ name: 'Enabled target' }), {
      toolNameOverride: 'handoff_duplicate',
    });
    const disabledHandoff = handoff(new Agent({ name: 'Disabled target' }), {
      toolNameOverride: 'handoff_duplicate',
      isEnabled: false,
    });
    const model = new RecordingModel([
      modelResponse(TEST_MODEL_RESPONSE_BASIC),
    ]);
    const agent = new Agent({
      name: 'Filtered capabilities agent',
      model,
      tools: [
        functionTool('function_duplicate'),
        functionTool('function_duplicate', false),
      ],
      handoffs: [enabledHandoff, disabledHandoff],
    });

    await run(agent, 'hello');

    expect(model.requests).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(model.requests[0]?.tools).toEqual([
      expect.objectContaining({ name: 'function_duplicate' }),
    ]);
    expect(model.requests[0]?.handoffs).toEqual([
      expect.objectContaining({ toolName: 'handoff_duplicate' }),
    ]);
  });

  it('omits a disabled namespace copy from the model request', async () => {
    const original = {
      ...functionTool('lookup'),
      enabled: true,
      async isEnabled() {
        return this?.enabled ?? true;
      },
    };
    const [copy] = toolNamespace({
      name: 'crm',
      description: 'CRM tools.',
      tools: [original] as const,
    });
    copy.enabled = false;
    const model = new RecordingModel([
      modelResponse(TEST_MODEL_RESPONSE_BASIC),
    ]);
    const agent = new Agent({ name: 'Lookup', model, tools: [original, copy] });

    await run(agent, 'hello');

    expect(model.requests[0]?.tools).toEqual([
      expect.objectContaining({ name: 'lookup' }),
    ]);
    expect(model.requests[0]?.tools[0]).not.toHaveProperty('namespace');
  });

  it('filters disabled runtime-loaded function tools before validation', async () => {
    const configured = functionTool('lookup');
    const disabledRuntime = functionTool('lookup', false);
    const model = new RecordingModel([
      modelResponse(TEST_MODEL_RESPONSE_BASIC),
    ]);
    const agent = new Agent({
      name: 'Runtime filtering agent',
      model,
      tools: [configured],
    });
    const state = new RunState(new RunContext(), 'hello', agent, 1);
    state.recordToolSearchRuntimeTools(
      agent,
      {
        type: 'tool_search_output',
        status: 'completed',
        tools: [],
      } as protocol.ToolSearchOutputItem,
      [disabledRuntime],
    );

    await run(agent, state);

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.tools).toEqual([
      expect.objectContaining({ name: 'lookup' }),
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('evaluates runtime-loaded tools against their public owning agent', async () => {
    const publicAgent = new Agent({
      name: 'Public sandbox agent',
    }) as Agent<unknown, any>;
    const executionAgent = new Agent({
      name: 'Prepared sandbox agent',
    }) as Agent<unknown, any>;
    const evaluatedAgents: Agent<any, any>[] = [];
    const runtimeTool = tool({
      name: 'runtime_lookup',
      description: 'Runtime lookup.',
      parameters: z.object({}),
      isEnabled: ({ agent }) => {
        evaluatedAgents.push(agent);
        return agent === publicAgent;
      },
      execute: async () => 'runtime',
    });
    const state = new RunState(new RunContext(), 'hello', publicAgent, 1);
    state.recordToolSearchRuntimeTools(
      publicAgent,
      {
        type: 'tool_search_output',
        status: 'completed',
        tools: [],
      } as protocol.ToolSearchOutputItem,
      [runtimeTool],
    );

    const artifacts = await withTrace('runtime tool owner test', async () =>
      prepareAgentArtifacts(state, executionAgent),
    );

    expect(evaluatedAgents).toEqual([publicAgent]);
    expect(artifacts.tools).toContain(runtimeTool);
  });

  it('keeps equal bare names distinct when namespaces disambiguate routing', async () => {
    const [crmLookup] = toolNamespace({
      name: 'crm',
      description: 'CRM tools',
      tools: [functionTool('lookup')],
    });
    const [billingLookup] = toolNamespace({
      name: 'billing',
      description: 'Billing tools',
      tools: [functionTool('lookup')],
    });
    const model = new RecordingModel([
      modelResponse(TEST_MODEL_RESPONSE_BASIC),
    ]);
    const dottedHandoff = handoff(new Agent({ name: 'Dotted target' }), {
      toolNameOverride: 'crm.lookup',
    });
    const agent = new Agent({
      name: 'Namespaced capabilities agent',
      model,
      tools: [functionTool('lookup'), crmLookup!, billingLookup!],
      handoffs: [dottedHandoff],
    });

    await run(agent, 'hello');

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.tools).toEqual([
      expect.objectContaining({ name: 'lookup' }),
      expect.objectContaining({ name: 'lookup', namespace: 'crm' }),
      expect.objectContaining({ name: 'lookup', namespace: 'billing' }),
    ]);
    expect(model.requests[0]?.handoffs).toEqual([
      expect.objectContaining({ toolName: 'crm.lookup' }),
    ]);
  });

  it('uses the same pre-request validation for streaming runs', async () => {
    const duplicateHandoff = handoff(new Agent({ name: 'Stream target' }), {
      toolNameOverride: 'duplicate',
    });
    const model = new ScriptedModel([modelResponse(TEST_MODEL_RESPONSE_BASIC)]);
    const getResponse = vi.spyOn(model, 'getResponse');
    const getStreamedResponse = vi.spyOn(model, 'getStreamedResponse');
    const agent = new Agent({
      name: 'Streaming collision agent',
      model,
      tools: [functionTool('duplicate')],
      handoffs: [duplicateHandoff],
    });

    const result = await run(agent, 'hello', {
      stream: true,
      toolNameCollisionPolicy: 'error',
    });

    await expect(result.completed).rejects.toMatchObject({
      name: UserError.name,
      message: `Duplicate enabled tool name found: 'duplicate' (function tool and handoff). ${remediation}`,
    });
    expect(getResponse).not.toHaveBeenCalled();
    expect(getStreamedResponse).not.toHaveBeenCalled();
  });

  it('redacts colliding names while keeping remediation actionable', async () => {
    const redaction = vi
      .spyOn(logger, 'dontLogToolData', 'get')
      .mockReturnValue(true);
    try {
      await expectRejectedBeforeModelRequest({
        tools: [
          functionTool('sensitive_duplicate'),
          functionTool('sensitive_duplicate'),
        ],
        expectedMessage:
          'Duplicate enabled function tool or handoff names found. ' +
          remediation,
        policy: 'error',
      });
    } finally {
      redaction.mockRestore();
    }
  });

  it('redacts warning details while keeping remediation actionable', async () => {
    vi.spyOn(logger, 'dontLogToolData', 'get').mockReturnValue(true);
    const model = new RecordingModel([
      modelResponse(TEST_MODEL_RESPONSE_BASIC),
    ]);
    const agent = new Agent({
      name: 'Redacted warning agent',
      model,
      tools: [
        functionTool('sensitive_duplicate'),
        functionTool('sensitive_duplicate'),
      ],
    });

    await run(agent, 'hello');

    expect(model.requests[0]?.tools).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Tool name collision detected. Assign unique routed tool names or enable tool data logging for details. Only the current dispatch winner will be exposed.',
    );
  });
});
