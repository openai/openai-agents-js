import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import OpenAI from 'openai';
import type { ResponseStreamEvent as OpenAIResponseStreamEvent } from 'openai/resources/responses/responses';
import {
  ModelBehaviorError,
  Agent,
  run,
  Runner,
  RunState,
  RunInputQueue,
  type ModelRequest,
  setTraceProcessors,
  setTracingDisabled,
  type Span,
  type ResponseStreamEvent,
  withTrace,
} from '@openai/agents-core';
import { HEADERS } from '../src/defaults';
import { OpenAIProvider } from '../src/openaiProvider';
import { OpenAIResponsesWSModel } from '../src/openaiResponsesModel';
import { ResponsesWebSocketConnection } from '../src/responsesWebSocketConnection';

type Listener = (event: any) => void;

class TestWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: TestWebSocket[] = [];
  static onCreate: ((socket: TestWebSocket) => void) | undefined;

  CONNECTING = TestWebSocket.CONNECTING;
  OPEN = TestWebSocket.OPEN;
  CLOSING = TestWebSocket.CLOSING;
  CLOSED = TestWebSocket.CLOSED;

  readonly url: string;
  readonly init: any;
  readyState = TestWebSocket.CONNECTING;
  sent: string[] = [];
  pings = 0;
  autoPong = true;
  private listeners = new Map<string, Set<Listener>>();

  constructor(url: string, init?: unknown) {
    this.url = url;
    this.init = init;
    TestWebSocket.instances.push(this);
    TestWebSocket.onCreate?.(this);

    Promise.resolve().then(() => {
      if (this.readyState !== TestWebSocket.CONNECTING) {
        return;
      }
      this.readyState = TestWebSocket.OPEN;
      this.emit('open', { type: 'open' });
    });
  }

  static reset() {
    TestWebSocket.instances = [];
    TestWebSocket.onCreate = undefined;
  }

  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string) {
    this.sent.push(String(data));
    this.emit('send', { data: String(data) });
  }

  ping() {
    this.pings += 1;
    if (this.autoPong) {
      this.emit('pong', { type: 'pong' });
    }
  }

  close() {
    if (this.readyState === TestWebSocket.CLOSED) {
      return;
    }

    this.readyState = TestWebSocket.CLOSED;
    this.emit('close', { type: 'close' });
  }

  terminate() {
    this.close();
  }

  queueJSON(payload: unknown) {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  queueRaw(data: unknown) {
    this.emit('message', { data });
  }

  onSend(handler: (data: string) => void) {
    this.addEventListener('send', (event) => {
      handler(String(event.data));
    });
  }

  private emit(type: string, event: any) {
    const listeners = [...(this.listeners.get(type) ?? [])];
    for (const listener of listeners) {
      listener(event);
    }
  }
}

function createFakeClient(): OpenAI & {
  _callApiKey: ReturnType<typeof vi.fn>;
} {
  const callApiKey = vi.fn().mockResolvedValue(false);
  const client = {
    apiKey: 'sk-test',
    baseURL: 'https://api.openai.example/v1',
    organization: 'org_test',
    project: 'proj_test',
    responses: {
      create: vi.fn(),
    },
    _callApiKey: callApiKey,
    async authHeaders() {
      await callApiKey();
      return { Authorization: `Bearer ${client.apiKey}` };
    },
    _options: {
      defaultHeaders: {
        'X-Client-Header': 'client',
      },
    },
  } as unknown as OpenAI & { _callApiKey: ReturnType<typeof vi.fn> };
  return client;
}

function captureResponseSpans(): Span<any>[] {
  const responseSpans: Span<any>[] = [];
  setTracingDisabled(false);
  setTraceProcessors([
    {
      async onTraceStart() {},
      async onTraceEnd() {},
      async onSpanStart() {},
      async onSpanEnd(span: Span<any>) {
        if (span.spanData.type === 'response') {
          responseSpans.push(span);
        }
      },
      async shutdown() {},
      async forceFlush() {},
    },
  ]);
  return responseSpans;
}

function getSerializedResponseSpanData(span: Span<any>): Record<string, any> {
  return (span.toJSON() as { span_data: Record<string, any> }).span_data;
}

describe('OpenAIResponsesWSModel', () => {
  const originalWebSocket = (globalThis as any).WebSocket;

  beforeAll(() => {
    setTracingDisabled(true);
  });

  beforeEach(() => {
    TestWebSocket.reset();
    (globalThis as any).WebSocket = TestWebSocket as any;
  });

  afterEach(() => {
    setTracingDisabled(true);
    setTraceProcessors([]);
    if (typeof originalWebSocket === 'undefined') {
      delete (globalThis as any).WebSocket;
    } else {
      (globalThis as any).WebSocket = originalWebSocket;
    }
    TestWebSocket.reset();
  });

  it('rejects inherited prompt tools before opening a WebSocket for the clock', async () => {
    const model = new OpenAIResponsesWSModel(createFakeClient(), 'gpt-ws');
    const agent = new Agent({
      name: 'Worker',
      model,
      prompt: { promptId: 'pmpt_test' },
      modelSettings: {
        reasoning: { experimental: { persistent: { deadline: '24h' } } },
      },
    });
    await expect(run(agent, 'Start')).rejects.toThrow('explicit tools');
    expect(TestWebSocket.instances).toHaveLength(0);
  });

  it.each([false, true])(
    'validates the actual WebSocket terminal and retains completed slots, stream=%s',
    async (stream) => {
      const model = new OpenAIResponsesWSModel(createFakeClient(), 'gpt-ws');
      const request: ModelRequest = {
        systemInstructions: undefined,
        input: 'ping',
        modelSettings: {
          reasoning: { experimental: { persistent: { deadline: '24h' } } },
        },
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      };
      const reason = 'reasoning_deadline_exceeded';
      const item = {
        type: 'reasoning',
        id: 'rs',
        summary: [],
        encrypted_content: 'opaque',
      };
      let terminal = 'response.incomplete';
      TestWebSocket.onCreate = (socket) =>
        socket.onSend(() => {
          socket.queueJSON({
            type: 'response.output_item.done',
            output_index: 0,
            item,
            sequence_number: 0,
          });
          socket.queueJSON({
            type: terminal,
            response: {
              id: 'resp',
              status: 'incomplete',
              incomplete_details: { reason },
              output: [],
            },
            sequence_number: 1,
          });
        });
      const read = async () => {
        if (!stream) return withTrace('test', () => model.getResponse(request));
        for await (const event of model.getStreamedResponse(request))
          if (event.type === 'response_done') return event.response;
        throw new Error('Missing terminal response.');
      };
      try {
        expect(await read()).toMatchObject({
          checkpointReason: reason,
          output: [{ id: 'rs' }],
        });
        terminal = 'response.failed';
        await expect(read()).rejects.toThrow('response.failed');
      } finally {
        await model.close();
      }
    },
  );

  it.each([false, true])(
    'preserves the last turn when steered during WS setup (stream=%s)',
    async (stream) => {
      const inputQueue = new RunInputQueue();
      const model = new OpenAIResponsesWSModel(createFakeClient(), 'gpt-ws');
      const agent = new Agent({
        name: 'Worker',
        model,
        modelSettings: {
          reasoning: { experimental: { persistent: { deadline: '24h' } } },
        },
      });
      TestWebSocket.onCreate = (socket) => {
        if (TestWebSocket.instances.length === 1)
          inputQueue.steer('correction');
        socket.onSend(() =>
          socket.queueJSON({
            type: 'response.completed',
            sequence_number: 0,
            response: {
              id: 'resp',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  id: 'msg',
                  status: 'completed',
                  content: [
                    { type: 'output_text', text: 'updated', annotations: [] },
                  ],
                },
              ],
            },
          }),
        );
      };
      try {
        const options = { inputQueue, maxTurns: 1 };
        const result = stream
          ? await run(agent, 'start', { ...options, stream: true })
          : await run(agent, 'start', options);
        if ('completed' in result) await result.completed;
        expect(result.finalOutput).toBe('updated');
        const frames = TestWebSocket.instances.flatMap((socket) => socket.sent);
        expect(frames).toHaveLength(1);
        expect(frames[0]).toContain('correction');
      } finally {
        await model.close();
      }
    },
  );

  it.each([
    { sent: false, timeoutMs: 5000 },
    { sent: true, timeoutMs: 5000 },
    { sent: false, timeoutMs: undefined },
    { sent: false, timeoutMs: 5000, reconnect: true },
  ])(
    'counts a renewal only after WS dispatch, sent=$sent, timeout=$timeoutMs, reconnect=$reconnect',
    async ({ sent, timeoutMs, reconnect }) => {
      const client = createFakeClient();
      const model = new OpenAIResponsesWSModel(client, 'gpt-ws');
      const agent = new Agent({
        name: 'Worker',
        model,
        modelSettings: {
          timeoutMs,
          reasoning: { experimental: { persistent: { deadline: '24h' } } },
        },
      });
      const controller = new AbortController();
      let sends = 0;
      TestWebSocket.onCreate = (socket) =>
        socket.onSend(() => {
          if (++sends === 1)
            socket.queueJSON({
              type: 'response.incomplete',
              sequence_number: 0,
              response: {
                id: 'paused',
                status: 'incomplete',
                incomplete_details: { reason: 'reasoning_deadline_exceeded' },
                output: [],
              },
            });
          else controller.abort();
        });
      try {
        const pause = await run(agent, 'Go', { maxTurns: 2 });
        pause.state.addInput([
          OpenAIResponsesWSModel.persistentReasoningUpdate(),
        ]);
        if (reconnect) {
          const socket = TestWebSocket.instances[0]!;
          socket.send = () => {
            socket.close();
            throw new Error('WebSocket is not open: readyState 2 (CLOSING)');
          };
          TestWebSocket.onCreate = () => controller.abort();
        } else if (!sent)
          client._callApiKey.mockImplementationOnce(async () => {
            controller.abort();
            return false;
          });
        const result = await run(agent, pause.state, {
          stream: true,
          signal: controller.signal,
        });
        if (timeoutMs === undefined)
          await expect(result.completed).rejects.toThrow('Request was aborted');
        else await result.completed;
        if (reconnect) expect(TestWebSocket.instances[1].sent).toHaveLength(0);
        expect(sends).toBe(sent ? 2 : 1);
        expect(result.currentTurn).toBe(sends);
        const restored = await RunState.fromString(
          agent,
          result.state.toString(),
        );
        expect(restored.hasRemainingTurns).toBe(!sent);
        if (!sent)
          expect(restored.checkpointReason).toBe('reasoning_deadline_exceeded');
      } finally {
        await model.close();
      }
    },
  );

  it('preserves envelope success on collapsed WebSocket local shell turns', async () => {
    const model = new OpenAIResponsesWSModel(createFakeClient(), 'gpt-ws');
    const message = {
      type: 'message',
      id: 'm',
      role: 'assistant',
      status: 'completed',
      phase: 'commentary',
      content: [{ type: 'output_text', text: 'Working', annotations: [] }],
    };
    const call = {
      type: 'shell_call',
      id: 's',
      call_id: 'c',
      action: { commands: ['echo offline'] },
      status: 'completed',
    };
    TestWebSocket.onCreate = (socket) =>
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.output_item.done',
          item: message,
          output_index: 0,
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: { id: 'resp', output: [call] },
          sequence_number: 1,
        });
      });
    const read = (hosted: boolean) =>
      withTrace('test', () =>
        model.getResponse({
          input: 'Go',
          systemInstructions: undefined,
          tracing: false,
          outputType: 'text',
          handoffs: [],
          tools: [
            {
              type: 'shell',
              name: 'shell',
              environment: hosted
                ? { type: 'container_auto' }
                : { type: 'local' },
            },
          ],
          modelSettings: {
            reasoning: { experimental: { persistent: { deadline: '24h' } } },
          },
        }),
      );
    try {
      expect((await read(false)).output.map((i) => i.type)).toEqual([
        'message',
        'shell_call',
      ]);
      await expect(read(true)).rejects.toBeInstanceOf(ModelBehaviorError);
    } finally {
      await model.close();
    }
  });
  it('sends keepalive pings and clears heartbeat timeouts on pong', async () => {
    vi.useFakeTimers();
    try {
      const connection = await ResponsesWebSocketConnection.connect(
        'wss://proxy.example.test/v1/responses',
        { Authorization: 'Bearer sk-test' },
        undefined,
        undefined,
        undefined,
        { pingIntervalMs: 1000, pingTimeoutMs: 500 },
      );

      await vi.advanceTimersByTimeAsync(2500);

      expect(TestWebSocket.instances).toHaveLength(1);
      expect(TestWebSocket.instances[0]?.pings).toBe(2);

      await connection.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the websocket when a keepalive pong times out', async () => {
    vi.useFakeTimers();
    try {
      TestWebSocket.onCreate = (socket) => {
        socket.autoPong = false;
      };

      const connection = await ResponsesWebSocketConnection.connect(
        'wss://proxy.example.test/v1/responses',
        { Authorization: 'Bearer sk-test' },
        undefined,
        undefined,
        undefined,
        { pingIntervalMs: 1000, pingTimeoutMs: 500 },
      );

      await vi.advanceTimersByTimeAsync(1500);

      expect(TestWebSocket.instances[0]?.pings).toBe(1);
      await expect(connection.nextFrame(undefined)).rejects.toThrow(
        'Responses websocket pong timeout.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reset an outstanding keepalive timeout before pong arrives', async () => {
    vi.useFakeTimers();
    try {
      TestWebSocket.onCreate = (socket) => {
        socket.autoPong = false;
      };

      const connection = await ResponsesWebSocketConnection.connect(
        'wss://proxy.example.test/v1/responses',
        { Authorization: 'Bearer sk-test' },
        undefined,
        undefined,
        undefined,
        { pingIntervalMs: 500, pingTimeoutMs: 1000 },
      );

      await vi.advanceTimersByTimeAsync(1000);

      expect(TestWebSocket.instances[0]?.pings).toBe(1);

      await vi.advanceTimersByTimeAsync(500);

      await expect(connection.nextFrame(undefined)).rejects.toThrow(
        'Responses websocket pong timeout.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the websocket when keepalive options are invalid', async () => {
    await expect(
      ResponsesWebSocketConnection.connect(
        'wss://proxy.example.test/v1/responses',
        { Authorization: 'Bearer sk-test' },
        undefined,
        undefined,
        undefined,
        { pingIntervalMs: 0 },
      ),
    ).rejects.toThrow(
      'Responses websocket pingIntervalMs must be a positive number of milliseconds or null.',
    );

    expect(TestWebSocket.instances).toHaveLength(1);
    expect(TestWebSocket.instances[0]?.readyState).toBe(TestWebSocket.CLOSED);
  });

  it('passes model keepalive options to websocket connections', async () => {
    vi.useFakeTimers();
    const fakeClient = createFakeClient();
    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      websocketOptions: { pingIntervalMs: 1000, pingTimeoutMs: null },
    });

    try {
      TestWebSocket.onCreate = (socket) => {
        socket.onSend(() => {
          socket.queueJSON({
            type: 'response.created',
            response: { id: 'resp_init' },
            sequence_number: 0,
          });
        });
      };

      const request = {
        systemInstructions: undefined,
        input: 'hello',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
        signal: undefined,
      };
      const consumePromise = (async () => {
        for await (const _event of model.getStreamedResponse(request as any)) {
          // Consume stream until the test sends the terminal response.
        }
      })();

      await vi.advanceTimersByTimeAsync(2500);

      expect(TestWebSocket.instances).toHaveLength(1);
      expect(TestWebSocket.instances[0]?.pings).toBe(2);

      TestWebSocket.instances[0]?.queueJSON({
        type: 'response.completed',
        response: {
          id: 'resp_done',
          output: [],
          usage: {},
        },
        sequence_number: 1,
      });
      await consumePromise;
    } finally {
      await model.close();
      vi.useRealTimers();
    }
  });

  it.each([
    ['https://api.openai.com/v1', undefined, 'none'],
    ['https://proxy.example.test/v1', 'wss://eu.api.openai.com/v1', 'none'],
    ['https://eu.api.openai.com/v1', 'wss://proxy.example.test/v1', undefined],
  ] as const)('Luna socket sampling (%s, %s)', async (...args) => {
    const [baseURL, websocketBaseURL, effort] = args;
    const modelProvider = new OpenAIProvider({
      apiKey: 'test-key',
      baseURL,
      websocketBaseURL,
      useResponsesWebSocket: true,
    });
    // Capture the serialized frame after the transport applies body overrides.
    const frames: unknown[] = [];
    TestWebSocket.onCreate = (socket) =>
      socket.onSend((raw) => {
        frames.push(JSON.parse(raw));
        socket.queueJSON({
          type: 'response.completed',
          sequence_number: 0,
          response: {
            id: 'resp_luna',
            output: [
              {
                type: 'message',
                id: 'msg_1',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'hello' }],
              },
            ],
          },
        });
      });
    vi.stubEnv('OPENAI_DEFAULT_MODEL', undefined);
    try {
      const runner = new Runner({ modelProvider, tracingDisabled: true });
      const agent = new Agent({
        name: 'Worker',
        modelSettings: {
          temperature: 0,
          providerData: { extra_body: { model: 'gpt-6-luna' } },
        },
      });
      await runner.run(agent, 'Hi');
      expect(frames).toMatchObject([
        {
          type: 'response.create',
          model: 'gpt-6-luna',
          temperature: 0,
        },
      ]);
      if (effort) expect(frames[0]).toMatchObject({ reasoning: { effort } });
      else expect(frames[0]).not.toHaveProperty('reasoning');
    } finally {
      vi.unstubAllEnvs();
      await modelProvider.close();
    }
  });

  it('streams responses over websocket and maps events', async () => {
    const fakeClient = createFakeClient();
    const sentFrames: Record<string, any>[] = [];

    TestWebSocket.onCreate = (socket) => {
      socket.onSend((rawFrame) => {
        const frame = JSON.parse(rawFrame);
        sentFrames.push(frame);

        const createdEvent: OpenAIResponseStreamEvent = {
          type: 'response.created',
          response: { id: 'resp_init' } as any,
          sequence_number: 0,
        };
        const deltaEvent: OpenAIResponseStreamEvent = {
          type: 'response.output_text.delta',
          content_index: 0,
          delta: 'hello',
          item_id: 'item_1',
          logprobs: [],
          output_index: 0,
          sequence_number: 1,
        } as any;
        const completedEvent: OpenAIResponseStreamEvent = {
          type: 'response.completed',
          response: {
            id: 'resp_done',
            output: [
              {
                id: 'msg_1',
                type: 'message',
                status: 'completed',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'hello' }],
              },
            ],
            usage: {
              input_tokens: 2,
              output_tokens: 1,
              total_tokens: 3,
            },
          } as any,
          sequence_number: 2,
        } as any;

        socket.queueJSON(createdEvent);
        socket.queueJSON(deltaEvent);
        socket.queueJSON(completedEvent);
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      websocketBaseURL: 'wss://proxy.example.test/v1?base_param=1',
    });

    const request = {
      systemInstructions: 'inst',
      input: 'hello',
      modelSettings: {
        providerData: {
          extra_headers: { 'X-Extra-Header': 'extra' },
          extra_query: { tenant: 'acme' },
          extra_body: { metadata: { transport: 'ws' } },
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const received: ResponseStreamEvent[] = [];
    for await (const event of model.getStreamedResponse(request as any)) {
      received.push(event);
    }

    expect(fakeClient.responses.create as any).not.toHaveBeenCalled();
    expect(fakeClient._callApiKey).toHaveBeenCalledTimes(1);
    expect(TestWebSocket.instances).toHaveLength(1);
    expect(TestWebSocket.instances[0]?.url).toBe(
      'wss://proxy.example.test/v1/responses?base_param=1&tenant=acme',
    );
    expect(TestWebSocket.instances[0]?.init).toMatchObject({
      headers: {
        Authorization: 'Bearer sk-test',
        'OpenAI-Organization': 'org_test',
        'OpenAI-Project': 'proj_test',
        'X-Client-Header': 'client',
        'X-Extra-Header': 'extra',
        'User-Agent': HEADERS['User-Agent'],
      },
    });

    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toMatchObject({
      type: 'response.create',
      model: 'gpt-ws',
      stream: true,
      instructions: 'inst',
      metadata: { transport: 'ws' },
    });
    expect(sentFrames[0]?.extra_headers).toBeUndefined();
    expect(sentFrames[0]?.extra_query).toBeUndefined();
    expect(sentFrames[0]?.extra_body).toBeUndefined();

    expect(received.some((event) => event.type === 'response_started')).toBe(
      true,
    );
    expect(received.some((event) => event.type === 'output_text_delta')).toBe(
      true,
    );
    const responseDone = received.find(
      (event) => event.type === 'response_done',
    );
    expect(responseDone).toBeDefined();
    expect((responseDone as any).response.id).toBe('resp_done');
  });

  it('resolves a real SDK async API key once per websocket handshake', async () => {
    const apiKey = vi.fn().mockResolvedValue('dynamic-key');
    const client = new OpenAI({ apiKey });
    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.completed',
          response: { id: 'resp_auth', output: [], usage: {} },
          sequence_number: 0,
        });
      });
    };
    const model = new OpenAIResponsesWSModel(client, 'gpt-ws');
    try {
      await withTrace('test', () =>
        model.getResponse({
          input: 'hello',
          modelSettings: {},
          tools: [],
          outputType: 'text',
          handoffs: [],
          tracing: false,
        } as any),
      );
      expect(apiKey).toHaveBeenCalledTimes(1);
      expect(
        new Headers(TestWebSocket.instances[0]?.init.headers).get(
          'authorization',
        ),
      ).toBe('Bearer dynamic-key');
    } finally {
      await model.close();
    }
  });

  it('serializes websocket query array params with bracket-style encoding', async () => {
    const fakeClient = createFakeClient();

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      websocketBaseURL: 'wss://proxy.example.test/v1',
    });

    const request = {
      systemInstructions: undefined,
      input: 'hello',
      modelSettings: {
        providerData: {
          extra_query: {
            scopes: ['alpha', 'beta'],
          },
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const _event of model.getStreamedResponse(request as any)) {
      // Consume stream to capture the websocket URL.
    }

    const wsURL = new URL(TestWebSocket.instances[0]!.url);
    expect(wsURL.searchParams.getAll('scopes[]')).toEqual(['alpha', 'beta']);
    expect(wsURL.searchParams.getAll('scopes')).toEqual([]);
  });

  it('serializes nested websocket query params with bracket-style object encoding', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient._options.defaultQuery = {
      filters: {
        tenant: 'client',
        tags: ['client-a'],
      },
    };

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      websocketBaseURL: 'wss://proxy.example.test/v1',
    });

    const request = {
      systemInstructions: undefined,
      input: 'hello',
      modelSettings: {
        providerData: {
          extra_query: {
            filters: {
              tenant: 'request',
              tags: ['alpha', 'beta'],
              nested: {
                region: 'us',
              },
            },
          },
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const _event of model.getStreamedResponse(request as any)) {
      // Consume stream to capture the websocket URL.
    }

    const wsURL = new URL(TestWebSocket.instances[0]!.url);
    expect(wsURL.searchParams.get('filters[tenant]')).toBe('request');
    expect(wsURL.searchParams.getAll('filters[tags][]')).toEqual([
      'alpha',
      'beta',
    ]);
    expect(wsURL.searchParams.get('filters[nested][region]')).toBe('us');
    expect(wsURL.searchParams.get('filters')).toBeNull();
    expect(Array.from(wsURL.searchParams.values())).not.toContain(
      '[object Object]',
    );
  });

  it('uses the client authHeaders strategy for websocket handshakes', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient._options.defaultQuery = { client_default: '1' };
    const authHeadersSpy = vi.fn().mockResolvedValue({
      values: new Headers({ 'api-key': 'azure-key' }),
      nulls: new Set<string>(),
    });
    fakeClient.authHeaders = authHeadersSpy;

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      websocketBaseURL: 'wss://proxy.example.test/v1?base_param=1',
    });
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {
        providerData: {
          extra_query: {
            tenant: 'acme',
          },
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const _event of model.getStreamedResponse(request as any)) {
      // Consume the stream to trigger the websocket handshake.
    }

    expect(authHeadersSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'get',
        path: '/v1/responses',
        query: expect.objectContaining({
          base_param: '1',
          client_default: '1',
          tenant: 'acme',
        }),
      }),
    );
    expect(TestWebSocket.instances[0]?.init).toMatchObject({
      headers: {
        'api-key': 'azure-key',
      },
    });
    expect(
      TestWebSocket.instances[0]?.init?.headers?.Authorization,
    ).toBeUndefined();
  });

  it('does not suggest retrying deterministic pre-send auth failures', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient.authHeaders = vi.fn(() => {
      const error = new Error('auth callback failed');
      error.name = 'InvalidStateError';
      throw error;
    });

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const error = await (model as any)
      ._fetchResponse(request as any, false)
      .catch((caughtError: unknown) => caughtError);

    expect(
      model.getRetryAdvice({
        error,
        request: request as any,
        stream: false,
        attempt: 1,
      }),
    ).toMatchObject({
      suggested: false,
      replaySafety: 'safe',
    });
  });

  it('preserves NullableHeaders null unsets across websocket header merges', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient.authHeaders = vi.fn().mockResolvedValue({
      values: new Headers({ 'api-key': 'azure-key' }),
      nulls: new Set<string>([
        'OpenAI-Organization',
        'OpenAI-Project',
        'X-Client-Header',
        'User-Agent',
      ]),
    });

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const _event of model.getStreamedResponse(request as any)) {
      // Consume the stream to trigger the websocket handshake.
    }

    const wsHeaders = TestWebSocket.instances[0]?.init?.headers ?? {};
    expect(wsHeaders['api-key']).toBe('azure-key');
    expect(wsHeaders['OpenAI-Organization']).toBeUndefined();
    expect(wsHeaders['OpenAI-Project']).toBeUndefined();
    expect(wsHeaders['X-Client-Header']).toBeUndefined();
    expect(wsHeaders['User-Agent']).toBeUndefined();
  });

  it.each([
    ['response.incomplete', 'incomplete'],
    ['response.failed', 'failed'],
    ['error', undefined],
  ] as const)(
    'rejects terminal websocket stream event %s without response_done',
    async (terminalEventType, expectedStatus) => {
      const fakeClient = createFakeClient();

      TestWebSocket.onCreate = (socket) => {
        socket.onSend(() => {
          socket.queueJSON({
            type: 'response.created',
            response: { id: 'resp_init', status: 'in_progress' },
            sequence_number: 0,
          } as any);
          socket.queueJSON(
            terminalEventType === 'error'
              ? {
                  type: 'error',
                  code: 'server_error',
                  message: 'sensitive websocket error',
                  param: null,
                  sequence_number: 1,
                }
              : {
                  type: terminalEventType,
                  response: {
                    id: 'resp_terminal',
                    status: expectedStatus,
                    output: [],
                    usage: {},
                    ...(terminalEventType === 'response.incomplete'
                      ? {
                          incomplete_details: {
                            reason: 'max_output_tokens',
                          },
                        }
                      : {}),
                  },
                  sequence_number: 1,
                },
          );
        });
      };

      const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
      const request = {
        systemInstructions: undefined,
        input: 'ping',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
        signal: undefined,
      };

      const received: ResponseStreamEvent[] = [];
      const error = await (async () => {
        try {
          for await (const event of model.getStreamedResponse(request as any)) {
            received.push(event);
          }
        } catch (caught) {
          return caught;
        }
      })();

      expect(received.some((event) => event.type === 'response_started')).toBe(
        true,
      );
      expect(error).toBeInstanceOf(ModelBehaviorError);
      expect((error as Error).message).toContain(terminalEventType);
      expect((error as Error).message).not.toContain(
        'sensitive websocket error',
      );
      expect(received.some((event) => event.type === 'response_done')).toBe(
        false,
      );
      expect(
        received.some(
          (event) =>
            event.type === 'model' &&
            (event as any).event?.type === terminalEventType,
        ),
      ).toBe(true);
      expect(TestWebSocket.instances[0]?.sent).toHaveLength(1);
      expect(
        model.getRetryAdvice({
          error,
          request: request as any,
          stream: true,
          attempt: 1,
        }),
      ).toMatchObject({
        suggested: false,
        replaySafety: 'unsafe',
        responseStarted: true,
      });
    },
  );

  it.each(['response.incomplete', 'error'] as const)(
    'reuses the websocket after terminal stream event %s',
    async (firstTerminalEventType) => {
      const fakeClient = createFakeClient();
      let requestCount = 0;

      TestWebSocket.onCreate = (socket) => {
        socket.onSend(() => {
          requestCount += 1;
          socket.queueJSON(
            requestCount === 1 && firstTerminalEventType === 'error'
              ? {
                  type: 'error',
                  code: 'server_error',
                  message: 'retry with a new request',
                  param: null,
                  sequence_number: 0,
                }
              : {
                  type:
                    requestCount === 1
                      ? 'response.incomplete'
                      : 'response.completed',
                  response: {
                    id: `resp_${requestCount}`,
                    status: requestCount === 1 ? 'incomplete' : 'completed',
                    output: [],
                    usage: {},
                  },
                  sequence_number: 0,
                },
          );
        });
      };

      const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
      const request = {
        systemInstructions: undefined,
        input: 'ping',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
        signal: undefined,
      };
      const consume = async () => {
        for await (const _event of model.getStreamedResponse(request as any)) {
          // Consume the entire stream so the request lock can be released.
        }
      };

      await expect(consume()).rejects.toThrow(ModelBehaviorError);
      const result = await withTrace('test', () =>
        model.getResponse(request as any),
      );

      expect(result.responseId).toBe('resp_2');
      expect(TestWebSocket.instances).toHaveLength(1);
      expect(TestWebSocket.instances[0]?.sent).toHaveLength(2);
    },
  );

  it('merges client defaultQuery into websocket request URLs', async () => {
    const fakeClient = createFakeClient();
    (fakeClient as any)._options.defaultQuery = {
      client_param: 'client',
      tenant: 'client',
    };

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      websocketBaseURL: 'wss://proxy.example.test/v1?base_param=1',
    });
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {
        providerData: {
          extra_query: {
            tenant: 'request',
            request_param: 'request',
          },
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const _event of model.getStreamedResponse(request as any)) {
      // Consume stream.
    }

    const wsURL = new URL(TestWebSocket.instances[0]!.url);
    expect(wsURL.searchParams.get('base_param')).toBe('1');
    expect(wsURL.searchParams.get('client_param')).toBe('client');
    expect(wsURL.searchParams.get('tenant')).toBe('request');
    expect(wsURL.searchParams.get('request_param')).toBe('request');
  });

  it('preserves explicit websocketBaseURL query params over client defaultQuery', async () => {
    const fakeClient = createFakeClient();
    (fakeClient as any)._options.defaultQuery = {
      'api-version': '2024-01-01',
      tenant: 'client',
      client_param: 'client',
    };

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      websocketBaseURL:
        'wss://proxy.example.test/v1?base_param=1&api-version=2025-02-01-preview&tenant=base',
    });
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {
        providerData: {
          extra_query: {
            tenant: 'request',
          },
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const _event of model.getStreamedResponse(request as any)) {
      // Consume stream.
    }

    const wsURL = new URL(TestWebSocket.instances[0]!.url);
    expect(wsURL.searchParams.get('base_param')).toBe('1');
    expect(wsURL.searchParams.get('client_param')).toBe('client');
    expect(wsURL.searchParams.get('api-version')).toBe('2025-02-01-preview');
    expect(wsURL.searchParams.get('tenant')).toBe('request');
  });

  it('does not append /responses twice when websocketBaseURL already targets /responses', async () => {
    const fakeClient = createFakeClient();

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      websocketBaseURL: 'wss://proxy.example.test/v1/responses?base_param=1',
    });
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {
        providerData: {
          extra_query: { tenant: 'acme' },
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const _event of model.getStreamedResponse(request as any)) {
      // Consume stream.
    }

    expect(TestWebSocket.instances[0]?.url).toBe(
      'wss://proxy.example.test/v1/responses?base_param=1&tenant=acme',
    );
  });

  it.each([
    {
      label: 'official HTTPS base URL',
      websocketBaseURL: 'https://api.openai.com/v1',
      expectedURL: 'wss://api.openai.com/v1/responses',
      expectedResponseId: 'resp_ws_redacted',
    },
    {
      label: 'official WSS base URL',
      websocketBaseURL: 'wss://api.openai.com/v1',
      expectedURL: 'wss://api.openai.com/v1/responses',
      expectedResponseId: 'resp_ws_redacted',
    },
    {
      label: 'custom WSS base URL',
      websocketBaseURL: 'wss://provider.example.test/v1',
      expectedURL: 'wss://provider.example.test/v1/responses',
      expectedResponseId: undefined,
    },
  ])(
    'gates redacted response IDs for an explicit $label',
    async ({ websocketBaseURL, expectedURL, expectedResponseId }) => {
      const responseSpans = captureResponseSpans();
      const fakeClient = createFakeClient();
      TestWebSocket.onCreate = (socket) => {
        socket.onSend(() => {
          socket.queueJSON({
            type: 'response.completed',
            response: {
              id: 'resp_ws_redacted',
              status: 'completed',
              output: [],
              usage: {},
            },
            sequence_number: 0,
          });
        });
      };
      const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
        websocketBaseURL,
      });

      const result = await withTrace('test', () =>
        model.getResponse({
          systemInstructions: undefined,
          input: 'ping',
          modelSettings: {},
          tools: [],
          outputType: 'text',
          handoffs: [],
          tracing: 'enabled_without_data',
          signal: undefined,
        } as any),
      );

      expect(result.responseId).toBe('resp_ws_redacted');
      expect(TestWebSocket.instances[0]?.url).toBe(expectedURL);
      expect(responseSpans).toHaveLength(1);
      expect(getSerializedResponseSpanData(responseSpans[0]!).response_id).toBe(
        expectedResponseId,
      );
      await model.close();
    },
  );

  it('omits a redacted websocket response ID when the client endpoint changes during the request', async () => {
    const responseSpans = captureResponseSpans();
    const fakeClient = createFakeClient();
    fakeClient.baseURL = 'https://api.openai.com/v1';
    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        fakeClient.baseURL = 'https://provider.example.test/v1';
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_ws_mutated',
            status: 'completed',
            output: [],
            usage: {},
          },
          sequence_number: 0,
        });
      });
    };
    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');

    const result = await withTrace('test', () =>
      model.getResponse({
        systemInstructions: undefined,
        input: 'ping',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: 'enabled_without_data',
        signal: undefined,
      } as any),
    );

    expect(result.responseId).toBe('resp_ws_mutated');
    expect(TestWebSocket.instances[0]?.url).toBe(
      'wss://api.openai.com/v1/responses',
    );
    expect(responseSpans).toHaveLength(1);
    expect(
      getSerializedResponseSpanData(responseSpans[0]!).response_id,
    ).toBeUndefined();
    await model.close();
  });

  it('binds redacted websocket response ID trust to the URL used for the request', async () => {
    const responseSpans = captureResponseSpans();
    const fakeClient = createFakeClient();
    fakeClient.baseURL = 'https://api.openai.com/v1';
    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        fakeClient.baseURL = 'https://api.openai.com/v1';
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'tenant-customer-response-id',
            status: 'completed',
            output: [],
            usage: {},
          },
          sequence_number: 0,
        });
      });
    };
    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');

    const resultPromise = withTrace('test', () =>
      model.getResponse({
        systemInstructions: undefined,
        input: 'ping',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: 'enabled_without_data',
        signal: undefined,
      } as any),
    );
    fakeClient.baseURL = 'https://provider.example.test/v1';
    const result = await resultPromise;

    expect(result.responseId).toBe('tenant-customer-response-id');
    expect(TestWebSocket.instances[0]?.url).toBe(
      'wss://provider.example.test/v1/responses',
    );
    expect(fakeClient.baseURL).toBe('https://api.openai.com/v1');
    expect(responseSpans).toHaveLength(1);
    expect(
      getSerializedResponseSpanData(responseSpans[0]!).response_id,
    ).toBeUndefined();
    await model.close();
  });

  it.each([
    ['response.incomplete', 'incomplete'],
    ['response.failed', 'failed'],
  ] as const)(
    'rejects terminal websocket responses in non-stream mode (%s)',
    async (terminalEventType, expectedStatus) => {
      const fakeClient = createFakeClient();

      TestWebSocket.onCreate = (socket) => {
        socket.onSend(() => {
          socket.queueJSON({
            type: 'response.created',
            response: { id: 'resp_init' },
            sequence_number: 0,
          } as any);
          socket.queueJSON({
            type: terminalEventType,
            response: {
              id: 'resp_done',
              status: expectedStatus,
              output: [],
              usage: {},
            },
            sequence_number: 1,
          } as any);
        });
      };

      const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
      const request = {
        systemInstructions: undefined,
        input: 'ping',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
        signal: undefined,
      };

      const error = await withTrace('test', () =>
        model.getResponse(request as any),
      ).catch((caught: unknown) => caught as any);

      expect(error).toBeInstanceOf(ModelBehaviorError);
      expect(error.message).toContain(`response.${expectedStatus}`);
      expect(TestWebSocket.instances[0]?.sent).toHaveLength(1);
      expect(
        model.getRetryAdvice({
          error,
          request: request as any,
          stream: false,
          attempt: 1,
        }),
      ).toMatchObject({
        suggested: false,
        replaySafety: 'unsafe',
        responseStarted: true,
      });
    },
  );

  it.each([false, true])(
    'rejects a missing terminal response payload (stream=%s)',
    async (stream) => {
      const fakeClient = createFakeClient();

      TestWebSocket.onCreate = (socket) => {
        socket.onSend(() => {
          socket.queueJSON({
            type: 'response.completed',
            ...(socket.sent.length > 1
              ? { response: { id: 'resp_recovered', output: [], usage: {} } }
              : {}),
            sequence_number: 0,
          });
        });
      };

      const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
      const request = {
        systemInstructions: undefined,
        input: 'ping',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
        signal: undefined,
      };

      const received: ResponseStreamEvent[] = [];
      const error = await withTrace('test', async () => {
        if (!stream) {
          return model.getResponse(request as any);
        }
        for await (const event of model.getStreamedResponse(request as any)) {
          received.push(event);
        }
      }).catch((err: unknown) => err as any);

      expect(error).toBeInstanceOf(ModelBehaviorError);
      expect(error.message).toBe(
        'OpenAI Responses terminal event "response.completed" is missing its required response payload.',
      );
      expect(error.unsafeToReplay).toBe(true);
      expect(error.responseStarted).toBe(true);
      expect(
        model.getRetryAdvice({
          error,
          request: request as any,
          stream,
          attempt: 1,
        }),
      ).toMatchObject({
        suggested: false,
        replaySafety: 'unsafe',
        responseStarted: true,
      });
      expect(
        received.filter((event) => event.type === 'response_done'),
      ).toEqual([]);
      expect(received.filter((event) => event.type === 'model')).toHaveLength(
        stream ? 1 : 0,
      );
      const recovered = await withTrace('test', () =>
        model.getResponse(request as any),
      );
      expect(recovered.responseId).toBe('resp_recovered');
      expect(TestWebSocket.instances).toHaveLength(1);
      expect(TestWebSocket.instances[0]?.sent).toHaveLength(2);
    },
  );

  it('rejects a first-frame websocket error with a redacted model error', async () => {
    const fakeClient = createFakeClient();

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'error',
          code: 'server_error',
          message: 'sensitive invalid request',
          param: null,
          sequence_number: 0,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const error = await withTrace('test', () =>
      model.getResponse(request as any),
    ).catch((err: unknown) => err as any);

    expect(error).toBeInstanceOf(ModelBehaviorError);
    expect(error.message).toBe(
      'OpenAI Responses request ended with unsuccessful terminal state "error".',
    );
    expect(error.message).not.toContain('sensitive invalid request');
    expect(error.unsafeToReplay).toBe(true);
    expect(error.responseStarted).toBe(true);
    expect(
      model.getRetryAdvice({
        error,
        request: request as any,
        stream: false,
        attempt: 1,
      }),
    ).toMatchObject({
      suggested: false,
      replaySafety: 'unsafe',
      responseStarted: true,
    });
  });

  it('marks a consumed websocket frame unsafe before payload parsing', async () => {
    const fakeClient = createFakeClient();

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueRaw('{invalid json');
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const error = await (model as any)
      ._fetchResponse(request as any, false)
      .catch(
        (err: unknown) =>
          err as Error & {
            unsafeToReplay?: boolean;
            responseStarted?: boolean;
          },
      );

    expect(error).toBeInstanceOf(SyntaxError);
    expect(error.unsafeToReplay).toBe(true);
    expect(error.responseStarted).toBe(true);
    expect(
      model.getRetryAdvice({
        error,
        request: request as any,
        stream: false,
        attempt: 1,
      }),
    ).toMatchObject({
      suggested: false,
      replaySafety: 'unsafe',
      responseStarted: true,
    });
  });

  it('marks non-streaming websocket failures as unsafe to replay after any response event', async () => {
    const fakeClient = createFakeClient();

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        } as any);
        void Promise.resolve().then(() => {
          socket.close();
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const error = await (model as any)
      ._fetchResponse(request as any, false)
      .catch(
        (err: unknown) =>
          err as Error & {
            unsafeToReplay?: boolean;
            responseStarted?: boolean;
          },
      );

    expect(error.message).toBe(
      'Responses websocket connection closed before a terminal response event.',
    );
    expect(error.unsafeToReplay).toBe(true);
    expect(error.responseStarted).toBe(true);
  });

  it.each([false, true])(
    'omits the rejected websocket URL from parse errors (stream=%s)',
    async (stream) => {
      const client = createFakeClient();
      const model = new OpenAIResponsesWSModel(client, 'gpt-ws', {
        websocketBaseURL: 'wss://proxy.example.test:bad/v1?key=private-query',
      });
      const request: ModelRequest = {
        input: 'ping',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
      };

      const error = await withTrace('test', async () => {
        if (!stream) {
          return model.getResponse(request);
        }
        for await (const _event of model.getStreamedResponse(request)) {
          // Consume the stream until request preparation fails.
        }
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(TypeError);
      expect(error).toMatchObject({ code: 'ERR_INVALID_URL' });
      expect(error).not.toHaveProperty('input');
      expect(error).not.toHaveProperty('cause');
      expect(String(error)).not.toContain('private-query');
      expect(client._callApiKey).not.toHaveBeenCalled();
      expect(TestWebSocket.instances).toHaveLength(0);
      expect(
        model.getRetryAdvice({ error, request, stream, attempt: 1 }),
      ).toMatchObject({ suggested: false, replaySafety: 'safe' });
    },
  );

  it('preserves local websocket setup errors before first event', async () => {
    const fakeClient = createFakeClient();
    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      websocketBaseURL: 'ftp://proxy.example.test/v1',
    });
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const error = await (model as any)
      ._fetchResponse(request as any, false)
      .catch((err: unknown) => err as Error);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(
      'Unsupported websocket base URL protocol: ftp:',
    );
    expect(error.message).not.toContain('feature may not be enabled');
  });

  it('preserves websocket constructor errors as the cause of header-support failures', async () => {
    class ThrowingCtorWebSocket {
      constructor(_url: string, _init?: unknown) {
        throw new Error('ctor exploded');
      }
    }

    (globalThis as any).WebSocket = ThrowingCtorWebSocket as any;
    const fakeClient = createFakeClient();
    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const error = await (model as any)
      ._fetchResponse(request as any, false)
      .catch((err: unknown) => err as Error & { cause?: unknown });

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(
      'Responses websocket transport requires a WebSocket implementation that supports custom headers.',
    );
    expect((error.cause as Error | undefined)?.message).toBe('ctor exploded');
    expect(error.message).not.toContain('feature may not be enabled');
  });

  it('keeps generic pre-send websocket open errors safe but non-suggested', async () => {
    TestWebSocket.onCreate = (socket) => {
      void Promise.resolve().then(() => {
        (socket as any).emit('error', {
          message: 'Responses websocket connection error.',
        });
      });
    };

    const fakeClient = createFakeClient();
    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const error = await (model as any)
      ._fetchResponse(request as any, false)
      .catch((caughtError: unknown) => caughtError);

    expect(
      model.getRetryAdvice({
        error,
        request: request as any,
        stream: false,
        attempt: 1,
      }),
    ).toMatchObject({
      suggested: false,
      replaySafety: 'safe',
    });
  });

  it('fails fast when websocket closes before waitForOpen attaches listeners', async () => {
    class FailFastCloseWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      CONNECTING = FailFastCloseWebSocket.CONNECTING;
      OPEN = FailFastCloseWebSocket.OPEN;
      CLOSING = FailFastCloseWebSocket.CLOSING;
      CLOSED = FailFastCloseWebSocket.CLOSED;

      readyState = FailFastCloseWebSocket.CONNECTING;
      private listeners = new Map<string, Set<(event: any) => void>>();

      constructor(_url: string, _init?: unknown) {}

      addEventListener(type: string, listener: (event: any) => void) {
        const set = this.listeners.get(type) ?? new Set<(event: any) => void>();
        set.add(listener);
        this.listeners.set(type, set);

        // Trigger a fail-fast close after the connection object's persistent close
        // listener is attached but before waitForOpen() registers its temporary listeners.
        if (
          type === 'close' &&
          this.readyState === FailFastCloseWebSocket.CONNECTING
        ) {
          this.readyState = FailFastCloseWebSocket.CLOSED;
          this.emit('close', { type: 'close' });
        }
      }

      removeEventListener(type: string, listener: (event: any) => void) {
        this.listeners.get(type)?.delete(listener);
      }

      send(_data: string) {
        throw new Error('unexpected send');
      }

      close() {
        if (this.readyState === FailFastCloseWebSocket.CLOSED) {
          return;
        }
        this.readyState = FailFastCloseWebSocket.CLOSED;
        this.emit('close', { type: 'close' });
      }

      private emit(type: string, event: any) {
        const listeners = [...(this.listeners.get(type) ?? [])];
        for (const listener of listeners) {
          listener(event);
        }
      }
    }

    (globalThis as any).WebSocket = FailFastCloseWebSocket as any;
    const fakeClient = createFakeClient();
    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const result = await Promise.race([
      (model as any)._fetchResponse(request as any, false).then(
        () => ({ kind: 'resolved' as const }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) =>
        setTimeout(() => resolve({ kind: 'timeout' }), 100),
      ),
    ]);

    expect(result.kind).toBe('rejected');
    expect((result as any).error).toBeInstanceOf(Error);
    expect(((result as any).error as Error).message).toContain(
      'feature may not be enabled',
    );
    expect(
      (((result as any).error as Error & { cause?: unknown }).cause as Error)
        ?.message ?? '',
    ).toContain('closed before opening');
  });

  it('times out a stalled websocket handshake and unblocks queued requests', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient.timeout = 25;
    fakeClient._options = { ...(fakeClient._options ?? {}), timeout: 25 };
    let socketCreateCount = 0;
    let resolveFirstSocketCreated!: () => void;
    const firstSocketCreated = new Promise<void>((resolve) => {
      resolveFirstSocketCreated = resolve;
    });

    TestWebSocket.onCreate = (socket) => {
      socketCreateCount += 1;
      if (socketCreateCount === 1) {
        socket.readyState = 99 as any;
        resolveFirstSocketCreated();
        return;
      }

      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init_2' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done_2',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const baseRequest = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const firstResponsePromise = (model as any)._fetchResponse(
      {
        ...baseRequest,
        input: 'first',
      } as any,
      false,
    );
    const firstErrorPromise = firstResponsePromise.catch(
      (error: unknown) => error,
    );
    await firstSocketCreated;

    // The second request snapshots timeout at request start (before queue wait),
    // so give it a larger budget explicitly to keep this test focused on lock
    // release/unblocking behavior after the first handshake timeout.
    fakeClient.timeout = 1000;
    fakeClient._options.timeout = 1000;

    const secondResponsePromise = (model as any)._fetchResponse(
      {
        ...baseRequest,
        input: 'second',
      } as any,
      false,
    );

    const firstError = await firstErrorPromise;
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toContain(
      'Responses websocket connection timed out before opening after 25ms.',
    );
    expect(
      model.getRetryAdvice({
        error: firstError,
        request: baseRequest as any,
        stream: false,
        attempt: 1,
      }),
    ).toMatchObject({
      suggested: true,
      replaySafety: 'safe',
    });
    await expect(secondResponsePromise).resolves.toMatchObject({
      id: 'resp_done_2',
    });
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(TestWebSocket.instances[0]?.sent).toHaveLength(0);
    expect(TestWebSocket.instances[1]?.sent).toHaveLength(1);
  });

  it('times out stalled websocket auth header preparation and unblocks queued requests', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient.timeout = 25;
    fakeClient._options = { ...(fakeClient._options ?? {}), timeout: 25 };
    let authHeadersCallCount = 0;
    let resolveFirstAuthHeadersStarted!: () => void;
    const firstAuthHeadersStarted = new Promise<void>((resolve) => {
      resolveFirstAuthHeadersStarted = resolve;
    });

    fakeClient.authHeaders = vi.fn(async () => {
      authHeadersCallCount += 1;
      if (authHeadersCallCount === 1) {
        resolveFirstAuthHeadersStarted();
        return await new Promise<never>(() => {
          // Intentionally never resolves; timeout handling should release the lock.
        });
      }

      return {
        values: new Headers({ 'api-key': 'azure-key' }),
        nulls: new Set<string>(),
      };
    });

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init_auth' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done_auth',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const baseRequest = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const firstResponsePromise = (model as any)._fetchResponse(
      {
        ...baseRequest,
        input: 'first',
      } as any,
      false,
    );
    await firstAuthHeadersStarted;

    // Timeout is captured at request start, so explicitly give the queued
    // request enough budget to wait for the first timeout and then proceed.
    fakeClient.timeout = 1000;
    fakeClient._options.timeout = 1000;

    const secondResponsePromise = (model as any)._fetchResponse(
      {
        ...baseRequest,
        input: 'second',
      } as any,
      false,
    );

    await expect(firstResponsePromise).rejects.toThrow(
      'Responses websocket auth header preparation timed out after 25ms.',
    );
    await expect(secondResponsePromise).resolves.toMatchObject({
      id: 'resp_done_auth',
    });
    expect(fakeClient.authHeaders).toHaveBeenCalledTimes(2);
    expect(TestWebSocket.instances).toHaveLength(1);
    expect(TestWebSocket.instances[0]?.sent).toHaveLength(1);
  });

  it('prevents request providerData from overriding websocket frame type', async () => {
    const fakeClient = createFakeClient();
    const sentFrames: Record<string, any>[] = [];

    TestWebSocket.onCreate = (socket) => {
      socket.onSend((rawFrame) => {
        sentFrames.push(JSON.parse(rawFrame));
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {
        providerData: {
          extra_body: {
            type: 'user.overridden.type',
            metadata: { transport: 'ws' },
          },
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    await (model as any)._fetchResponse(request as any, false);

    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toMatchObject({
      type: 'response.create',
      metadata: { transport: 'ws' },
      stream: true,
    });
  });

  it('reuses the websocket connection across sequential requests', async () => {
    const fakeClient = createFakeClient();
    let sendCount = 0;

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        sendCount += 1;
        socket.queueJSON({
          type: 'response.created',
          response: { id: `resp_init_${sendCount}` },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: `resp_done_${sendCount}`,
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const consumeStream = async () => {
      let responseId = '';
      for await (const event of model.getStreamedResponse(request as any)) {
        if (event.type === 'response_done') {
          responseId = event.response.id;
        }
      }
      return responseId;
    };

    const first = await consumeStream();
    const second = await consumeStream();

    expect(first).toBe('resp_done_1');
    expect(second).toBe('resp_done_2');
    expect(TestWebSocket.instances).toHaveLength(1);
    expect(fakeClient._callApiKey).toHaveBeenCalledTimes(2);
  });

  it('drops the websocket connection after terminal events when reuse is disabled', async () => {
    const fakeClient = createFakeClient();
    let sendCount = 0;

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        sendCount += 1;
        socket.queueJSON({
          type: 'response.created',
          response: { id: `resp_init_${sendCount}` },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: `resp_done_${sendCount}`,
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      reuseConnection: false,
    });
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const consumeStream = async () => {
      let responseId = '';
      for await (const event of model.getStreamedResponse(request as any)) {
        if (event.type === 'response_done') {
          responseId = event.response.id;
        }
      }
      return responseId;
    };

    const first = await consumeStream();
    expect(TestWebSocket.instances[0]?.readyState).toBe(TestWebSocket.CLOSED);
    const second = await consumeStream();

    expect(first).toBe('resp_done_1');
    expect(second).toBe('resp_done_2');
    expect(TestWebSocket.instances).toHaveLength(2);
  });

  it('releases the request lock before awaiting websocket close', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient.timeout = 25;
    fakeClient._options = { ...(fakeClient._options ?? {}), timeout: 25 };
    let sendCount = 0;
    let resolveFirstCloseStarted!: () => void;
    let releaseFirstClose!: () => void;

    const firstCloseStarted = new Promise<void>((resolve) => {
      resolveFirstCloseStarted = resolve;
    });
    const firstCloseReleased = new Promise<void>((resolve) => {
      releaseFirstClose = resolve;
    });

    TestWebSocket.onCreate = (socket) => {
      const socketId = TestWebSocket.instances.length;
      if (socketId === 1) {
        let closeDelayed = false;
        socket.close = (() => {
          if (socket.readyState === TestWebSocket.CLOSED) {
            return;
          }
          if (closeDelayed) {
            return;
          }
          closeDelayed = true;
          socket.readyState = TestWebSocket.CLOSING;
          resolveFirstCloseStarted();
          void firstCloseReleased.then(() => {
            socket.readyState = TestWebSocket.CLOSED;
            (socket as any).emit('close', { type: 'close' });
          });
        }) as TestWebSocket['close'];
      }

      socket.onSend(() => {
        sendCount += 1;
        socket.queueJSON({
          type: 'response.created',
          response: { id: `resp_init_${socketId}` },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: `resp_done_${socketId}`,
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws', {
      reuseConnection: false,
    });
    const baseRequest = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const firstResponsePromise = (model as any)._fetchResponse(
      { ...baseRequest, input: 'first' } as any,
      false,
    );
    void firstResponsePromise.catch(() => undefined);

    await firstCloseStarted;

    const secondResponsePromise = (model as any)._fetchResponse(
      { ...baseRequest, input: 'second' } as any,
      false,
    );
    void secondResponsePromise.catch(() => undefined);

    const queuedOutcome = await Promise.race([
      secondResponsePromise.then(
        (response: any) => ({ kind: 'resolved' as const, response }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        setTimeout(() => resolve({ kind: 'timeout' }), 200);
      }),
    ]);

    try {
      expect(queuedOutcome.kind).toBe('resolved');
      if (queuedOutcome.kind === 'resolved') {
        expect(queuedOutcome.response).toMatchObject({ id: 'resp_done_2' });
      }
      expect(sendCount).toBe(2);
      expect(TestWebSocket.instances).toHaveLength(2);
    } finally {
      releaseFirstClose();
    }

    await expect(firstResponsePromise).resolves.toMatchObject({
      id: 'resp_done_1',
    });
  });

  it('reconnects before reuse when the cached websocket has been closed', async () => {
    const fakeClient = createFakeClient();
    let socketCreateCount = 0;

    TestWebSocket.onCreate = (socket) => {
      const socketId = ++socketCreateCount;
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: `resp_init_${socketId}` },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: `resp_done_${socketId}`,
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const consumeStream = async () => {
      let responseId = '';
      for await (const event of model.getStreamedResponse(request as any)) {
        if (event.type === 'response_done') {
          responseId = event.response.id;
        }
      }
      return responseId;
    };

    const first = await consumeStream();
    TestWebSocket.instances[0]?.close();
    const second = await consumeStream();

    expect(first).toBe('resp_done_1');
    expect(second).toBe('resp_done_2');
    expect(TestWebSocket.instances).toHaveLength(2);
  });

  it('reconnects when a reused websocket closes before the request frame is sent', async () => {
    const fakeClient = createFakeClient();
    let socketCreateCount = 0;

    TestWebSocket.onCreate = (socket) => {
      const socketId = ++socketCreateCount;
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: `resp_init_${socketId}` },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: `resp_done_${socketId}`,
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const consumeStream = async () => {
      let responseId = '';
      for await (const event of model.getStreamedResponse(request as any)) {
        if (event.type === 'response_done') {
          responseId = event.response.id;
        }
      }
      return responseId;
    };

    const first = await consumeStream();
    const firstSocket = TestWebSocket.instances[0];
    expect(firstSocket).toBeDefined();

    let readyState = firstSocket!.readyState;
    let closeBeforeSendScheduled = false;
    Object.defineProperty(firstSocket!, 'readyState', {
      configurable: true,
      get() {
        if (!closeBeforeSendScheduled && readyState === TestWebSocket.OPEN) {
          closeBeforeSendScheduled = true;
          void Promise.resolve().then(() => {
            firstSocket!.close();
          });
        }
        return readyState;
      },
      set(value) {
        readyState = value as number;
      },
    });

    const second = await consumeStream();

    expect(first).toBe('resp_done_1');
    expect(second).toBe('resp_done_2');
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(TestWebSocket.instances[0]?.sent).toHaveLength(1);
    expect(TestWebSocket.instances[1]?.sent).toHaveLength(1);
  });

  it('does not replay after a reused websocket closes post-send before the first response frame', async () => {
    const fakeClient = createFakeClient();
    let socketCreateCount = 0;

    TestWebSocket.onCreate = (socket) => {
      const socketId = ++socketCreateCount;
      let sendCount = 0;
      socket.onSend(() => {
        sendCount += 1;
        if (socketId === 1 && sendCount === 2) {
          void Promise.resolve().then(() => {
            socket.close();
          });
          return;
        }

        socket.queueJSON({
          type: 'response.created',
          response: { id: `resp_init_${socketId}` },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: `resp_done_${socketId}`,
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const consumeStream = async () => {
      let responseId = '';
      for await (const event of model.getStreamedResponse(request as any)) {
        if (event.type === 'response_done') {
          responseId = event.response.id;
        }
      }
      return responseId;
    };

    const first = await consumeStream();
    let error:
      | (Error & { unsafeToReplay?: boolean; responseStarted?: boolean })
      | undefined;
    try {
      await consumeStream();
    } catch (caught) {
      error = caught as Error & {
        unsafeToReplay?: boolean;
        responseStarted?: boolean;
      };
    }

    expect(first).toBe('resp_done_1');
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain(
      'The request may have been accepted, so the SDK will not automatically retry this websocket request.',
    );
    expect(error?.unsafeToReplay).toBe(true);
    expect(error?.responseStarted).toBeUndefined();
    expect(
      model.getRetryAdvice({
        error,
        request: request as any,
        stream: true,
        attempt: 1,
      }),
    ).toMatchObject({
      suggested: false,
      replaySafety: 'unsafe',
    });
    expect(
      model.getRetryAdvice({
        error,
        request: request as any,
        stream: true,
        attempt: 1,
      })?.responseStarted,
    ).toBeUndefined();
    expect(TestWebSocket.instances).toHaveLength(1);
    expect(TestWebSocket.instances[0]?.sent).toHaveLength(2);
  });

  it('reconnects when a reused websocket send throws native InvalidStateError', async () => {
    const fakeClient = createFakeClient();
    let socketCreateCount = 0;

    TestWebSocket.onCreate = (socket) => {
      const socketId = ++socketCreateCount;
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: `resp_init_${socketId}` },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: `resp_done_${socketId}`,
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const consumeStream = async () => {
      let responseId = '';
      for await (const event of model.getStreamedResponse(request as any)) {
        if (event.type === 'response_done') {
          responseId = event.response.id;
        }
      }
      return responseId;
    };

    const first = await consumeStream();
    const firstSocket = TestWebSocket.instances[0];
    expect(firstSocket).toBeDefined();

    const originalSend = firstSocket!.send.bind(firstSocket!);
    let throwNativeInvalidStateOnce = true;
    firstSocket!.send = ((data: string) => {
      if (throwNativeInvalidStateOnce) {
        throwNativeInvalidStateOnce = false;
        firstSocket!.close();
        const invalidStateError = new Error(
          'WebSocket is already in CLOSING or CLOSED state.',
        );
        invalidStateError.name = 'InvalidStateError';
        throw invalidStateError;
      }
      originalSend(data);
    }) as TestWebSocket['send'];

    const second = await consumeStream();

    expect(first).toBe('resp_done_1');
    expect(second).toBe('resp_done_2');
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(TestWebSocket.instances[0]?.sent).toHaveLength(1);
    expect(TestWebSocket.instances[1]?.sent).toHaveLength(1);
  });

  it('suggests retry after a pre-send race followed by transient reconnect failure', async () => {
    const fakeClient = createFakeClient();
    let socketCreateCount = 0;

    TestWebSocket.onCreate = (socket) => {
      socketCreateCount += 1;
      if (socketCreateCount === 2) {
        socket.readyState = -1;
        return;
      }
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init_1' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done_1',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    await (model as any)._fetchResponse(request as any, false);
    (fakeClient as any).timeout = 25;
    (fakeClient as any)._options = {
      ...((fakeClient as any)._options ?? {}),
      timeout: 25,
    };
    const firstSocket = TestWebSocket.instances[0]!;
    firstSocket.send = (() => {
      firstSocket.close();
      const error = new Error('WebSocket closed before send');
      error.name = 'InvalidStateError';
      throw error;
    }) as TestWebSocket['send'];

    const error = await (model as any)
      ._fetchResponse(request as any, false)
      .catch((caughtError: unknown) => caughtError);

    expect(
      model.getRetryAdvice({
        error,
        request: request as any,
        stream: false,
        attempt: 1,
      }),
    ).toMatchObject({
      suggested: true,
      replaySafety: 'safe',
    });
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(TestWebSocket.instances[1]?.sent).toHaveLength(0);
  });

  it('reconnects when a reused websocket send throws ws readyState error', async () => {
    const fakeClient = createFakeClient();
    let socketCreateCount = 0;

    TestWebSocket.onCreate = (socket) => {
      const socketId = ++socketCreateCount;
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: `resp_init_${socketId}` },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: `resp_done_${socketId}`,
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const consumeStream = async () => {
      let responseId = '';
      for await (const event of model.getStreamedResponse(request as any)) {
        if (event.type === 'response_done') {
          responseId = event.response.id;
        }
      }
      return responseId;
    };

    const first = await consumeStream();
    const firstSocket = TestWebSocket.instances[0];
    expect(firstSocket).toBeDefined();

    const originalSend = firstSocket!.send.bind(firstSocket!);
    let throwWsReadyStateErrorOnce = true;
    firstSocket!.send = ((data: string) => {
      if (throwWsReadyStateErrorOnce) {
        throwWsReadyStateErrorOnce = false;
        firstSocket!.close();
        throw new Error('WebSocket is not open: readyState 2 (CLOSING)');
      }
      originalSend(data);
    }) as TestWebSocket['send'];

    const second = await consumeStream();

    expect(first).toBe('resp_done_1');
    expect(second).toBe('resp_done_2');
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(TestWebSocket.instances[0]?.sent).toHaveLength(1);
    expect(TestWebSocket.instances[1]?.sent).toHaveLength(1);
  });

  it('times out silent websocket frame reads and unblocks queued requests', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient.timeout = 25;
    fakeClient._options = { ...(fakeClient._options ?? {}), timeout: 25 };
    let sendCount = 0;
    let resolveFirstFrameWaitStarted!: () => void;
    const firstFrameWaitStarted = new Promise<void>((resolve) => {
      resolveFirstFrameWaitStarted = resolve;
    });
    const originalNextFrame = ResponsesWebSocketConnection.prototype.nextFrame;
    let sawFirstNextFrameCall = false;
    const nextFrameSpy = vi
      .spyOn(ResponsesWebSocketConnection.prototype, 'nextFrame')
      .mockImplementation(function (
        this: ResponsesWebSocketConnection,
        signal,
      ) {
        if (!sawFirstNextFrameCall) {
          sawFirstNextFrameCall = true;
          resolveFirstFrameWaitStarted();
        }
        return originalNextFrame.call(this, signal);
      });

    try {
      TestWebSocket.onCreate = (socket) => {
        socket.onSend(() => {
          sendCount += 1;
          if (sendCount === 1) {
            return;
          }

          socket.queueJSON({
            type: 'response.created',
            response: { id: 'resp_init_2' },
            sequence_number: 0,
          });
          socket.queueJSON({
            type: 'response.completed',
            response: {
              id: 'resp_done_2',
              output: [],
              usage: {},
            },
            sequence_number: 1,
          });
        });
      };

      const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
      const baseRequest = {
        systemInstructions: undefined,
        input: 'ping',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: false,
        signal: undefined,
      };

      const firstResponsePromise = (model as any)._fetchResponse(
        {
          ...baseRequest,
          input: 'first',
        } as any,
        false,
      );
      await firstFrameWaitStarted;

      // Keep the first request on a short frame-read timeout while allowing the
      // queued request to wait long enough to proceed after the first fails.
      fakeClient.timeout = 1000;
      fakeClient._options.timeout = 1000;

      const secondResponsePromise = (model as any)._fetchResponse(
        {
          ...baseRequest,
          input: 'second',
        } as any,
        false,
      );
      void secondResponsePromise.catch(() => undefined);

      await expect(firstResponsePromise).rejects.toThrow(
        'Responses websocket frame read timed out after 25ms.',
      );
      await expect(secondResponsePromise).resolves.toMatchObject({
        id: 'resp_done_2',
      });
      expect(TestWebSocket.instances).toHaveLength(2);
      expect(TestWebSocket.instances[0]?.sent).toHaveLength(1);
      expect(TestWebSocket.instances[1]?.sent).toHaveLength(1);
    } finally {
      nextFrameSpy.mockRestore();
    }
  });

  it('bounds websocket requests by the total client timeout even while frames keep arriving', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient.timeout = 25;
    fakeClient._options = { ...(fakeClient._options ?? {}), timeout: 25 };
    let deltaInterval: ReturnType<typeof setInterval> | undefined;

    TestWebSocket.onCreate = (socket) => {
      let startedStreaming = false;
      let sequenceNumber = 1;
      socket.onSend(() => {
        if (startedStreaming) {
          return;
        }
        startedStreaming = true;

        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init' },
          sequence_number: 0,
        });

        deltaInterval = setInterval(() => {
          socket.queueJSON({
            type: 'response.output_text.delta',
            content_index: 0,
            delta: '.',
            item_id: 'item_1',
            logprobs: [],
            output_index: 0,
            sequence_number: sequenceNumber++,
          } as any);
        }, 5);
      });
      socket.addEventListener('close', () => {
        if (deltaInterval) {
          clearInterval(deltaInterval);
          deltaInterval = undefined;
        }
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const responsePromise = (model as any)._fetchResponse(
      request as any,
      false,
    );
    const outcome = await Promise.race([
      responsePromise.then(
        (response: any) => ({ kind: 'resolved' as const, response }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        setTimeout(() => resolve({ kind: 'timeout' }), 150);
      }),
    ]);

    try {
      expect(outcome.kind).toBe('rejected');
      if (outcome.kind === 'rejected') {
        expect(outcome.error).toBeInstanceOf(Error);
        expect((outcome.error as Error).message).toContain(
          'Responses websocket frame read timed out after 25ms.',
        );
      }
    } finally {
      if (deltaInterval) {
        clearInterval(deltaInterval);
      }
      await model.close();
    }
  });

  it('applies the client timeout while waiting for queued websocket requests', async () => {
    const fakeClient = createFakeClient() as any;
    fakeClient.timeout = 1000;
    fakeClient._options = { ...(fakeClient._options ?? {}), timeout: 1000 };
    let sendCount = 0;
    let resolveFirstSend!: () => void;
    let resolveFirstRequest!: () => void;
    const firstSendSeen = new Promise<void>((resolve) => {
      resolveFirstSend = resolve;
    });
    const firstRequestReleased = new Promise<void>((resolve) => {
      resolveFirstRequest = resolve;
    });

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        sendCount += 1;
        if (sendCount === 1) {
          resolveFirstSend();
          socket.queueJSON({
            type: 'response.created',
            response: { id: 'resp_init_1' },
            sequence_number: 0,
          });
          void firstRequestReleased.then(() => {
            socket.queueJSON({
              type: 'response.completed',
              response: {
                id: 'resp_done_1',
                output: [],
                usage: {},
              },
              sequence_number: 1,
            });
          });
          return;
        }

        socket.queueJSON({
          type: 'response.created',
          response: { id: `resp_init_${sendCount}` },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: `resp_done_${sendCount}`,
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const baseRequest = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const firstResponsePromise = (model as any)._fetchResponse(
      {
        ...baseRequest,
        input: 'first',
      } as any,
      false,
    );
    await firstSendSeen;

    fakeClient.timeout = 25;
    fakeClient._options.timeout = 25;

    const queuedResponsePromise = (model as any)._fetchResponse(
      {
        ...baseRequest,
        input: 'queued',
      } as any,
      false,
    );
    void queuedResponsePromise.catch(() => undefined);

    const queuedOutcome = await Promise.race([
      queuedResponsePromise.then(
        () => ({ kind: 'resolved' as const }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        setTimeout(() => resolve({ kind: 'timeout' }), 200);
      }),
    ]);

    try {
      expect(queuedOutcome.kind).toBe('rejected');
      expect((queuedOutcome as any).error).toBeInstanceOf(Error);
      expect(((queuedOutcome as any).error as Error).message).toContain(
        'Responses websocket request queue wait timed out after 25ms.',
      );
      expect(sendCount).toBe(1);
      expect(TestWebSocket.instances).toHaveLength(1);
      expect(TestWebSocket.instances[0]?.sent).toHaveLength(1);
    } finally {
      resolveFirstRequest();
    }

    await expect(firstResponsePromise).resolves.toMatchObject({
      id: 'resp_done_1',
    });
    await expect(queuedResponsePromise).rejects.toThrow(
      'Responses websocket request queue wait timed out after 25ms.',
    );
    expect(
      model.getRetryAdvice({
        error: (queuedOutcome as any).error,
        request: baseRequest as any,
        stream: false,
        attempt: 1,
      }),
    ).toMatchObject({
      suggested: true,
      replaySafety: 'safe',
    });
  });

  it('does not send an already-aborted queued websocket request', async () => {
    const fakeClient = createFakeClient();
    let sendCount = 0;
    let resolveFirstRequest!: () => void;
    let resolveFirstSend!: () => void;

    const firstRequestReleased = new Promise<void>((resolve) => {
      resolveFirstRequest = resolve;
    });
    const firstSendSeen = new Promise<void>((resolve) => {
      resolveFirstSend = resolve;
    });

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        sendCount += 1;
        if (sendCount === 1) {
          resolveFirstSend();
          socket.queueJSON({
            type: 'response.created',
            response: { id: 'resp_init_1' },
            sequence_number: 0,
          });
          void firstRequestReleased.then(() => {
            socket.queueJSON({
              type: 'response.completed',
              response: {
                id: 'resp_done_1',
                output: [],
                usage: {},
              },
              sequence_number: 1,
            });
          });
        }
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const baseRequest = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    };

    const firstResponsePromise = (model as any)._fetchResponse(
      {
        ...baseRequest,
        signal: undefined,
      } as any,
      false,
    );
    await firstSendSeen;

    const abortController = new AbortController();
    const queuedAbortedResponsePromise = (model as any)._fetchResponse(
      {
        ...baseRequest,
        input: 'queued',
        signal: abortController.signal,
      } as any,
      false,
    );
    abortController.abort();

    const queuedAbortOutcome = await Promise.race([
      queuedAbortedResponsePromise.then(
        () => 'resolved' as const,
        () => 'rejected' as const,
      ),
      new Promise<'timeout'>((resolve) => {
        setTimeout(() => resolve('timeout'), 50);
      }),
    ]);
    try {
      expect(queuedAbortOutcome).toBe('rejected');
    } finally {
      resolveFirstRequest();
    }

    await expect(firstResponsePromise).resolves.toMatchObject({
      id: 'resp_done_1',
    });
    await expect(queuedAbortedResponsePromise).rejects.toThrow();
    expect(TestWebSocket.instances).toHaveLength(1);
    expect(TestWebSocket.instances[0]?.sent).toHaveLength(1);
  });

  it('does not emit unhandled rejection when aborted between websocket events', async () => {
    const fakeClient = createFakeClient();

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init_1' },
          sequence_number: 0,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const abortController = new AbortController();
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: abortController.signal,
    };

    const rawStream = (await (model as any)._fetchResponse(
      request as any,
      true,
    )) as AsyncIterable<OpenAIResponseStreamEvent>;
    const iterator = rawStream[Symbol.asyncIterator]();
    const rejections: unknown[] = [];
    const handler = (error: unknown) => {
      rejections.push(error);
    };
    process.on('unhandledRejection', handler);

    try {
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect((first.value as any).type).toBe('response.created');

      abortController.abort();

      await expect(iterator.next()).rejects.toThrow();

      // Give socket cleanup a tick to surface any orphaned waiter rejection.
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', handler);
      await iterator.return?.();
    }
  });

  it('marks an abort after sending response.create as unsafe to replay', async () => {
    const fakeClient = createFakeClient();
    const abortController = new AbortController();

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        abortController.abort();
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: abortController.signal,
    };
    const rawStream = (await (model as any)._fetchResponse(
      request as any,
      true,
    )) as AsyncIterable<OpenAIResponseStreamEvent>;

    let error: unknown;
    try {
      await rawStream[Symbol.asyncIterator]().next();
    } catch (caughtError) {
      error = caughtError;
    }

    expect(
      model.getRetryAdvice({
        error,
        request: request as any,
        stream: true,
        attempt: 1,
      }),
    ).toMatchObject({
      replaySafety: 'unsafe',
    });
  });

  it('refreshes auth only after a queued websocket request acquires the request lock', async () => {
    const fakeClient = createFakeClient();
    let sendCount = 0;
    let resolveFirstRequest!: () => void;
    let resolveFirstSend!: () => void;

    fakeClient._callApiKey.mockImplementation(async () => {
      const callIndex = fakeClient._callApiKey.mock.calls.length;
      (fakeClient as any).apiKey = `sk-dynamic-${callIndex}`;
      return true;
    });

    const firstRequestReleased = new Promise<void>((resolve) => {
      resolveFirstRequest = resolve;
    });
    const firstSendSeen = new Promise<void>((resolve) => {
      resolveFirstSend = resolve;
    });

    TestWebSocket.onCreate = (socket) => {
      socket.onSend(() => {
        sendCount += 1;
        if (sendCount === 1) {
          resolveFirstSend();
          socket.queueJSON({
            type: 'response.created',
            response: { id: 'resp_init_1' },
            sequence_number: 0,
          });
          void firstRequestReleased.then(() => {
            socket.queueJSON({
              type: 'response.completed',
              response: {
                id: 'resp_done_1',
                output: [],
                usage: {},
              },
              sequence_number: 1,
            });
          });
          return;
        }

        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init_2' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done_2',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const baseRequest = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const firstResponsePromise = (model as any)._fetchResponse(
      baseRequest as any,
      false,
    );
    await firstSendSeen;
    expect(fakeClient._callApiKey).toHaveBeenCalledTimes(1);

    const queuedResponsePromise = (model as any)._fetchResponse(
      {
        ...baseRequest,
        input: 'queued',
      } as any,
      false,
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(fakeClient._callApiKey).toHaveBeenCalledTimes(1);

    resolveFirstRequest();

    await expect(firstResponsePromise).resolves.toMatchObject({
      id: 'resp_done_1',
    });
    await expect(queuedResponsePromise).resolves.toMatchObject({
      id: 'resp_done_2',
    });
    expect(fakeClient._callApiKey).toHaveBeenCalledTimes(2);
  });

  it('drops the websocket connection when a stream is ended early', async () => {
    const fakeClient = createFakeClient();
    let socketCreateCount = 0;

    TestWebSocket.onCreate = (socket) => {
      const socketId = ++socketCreateCount;
      socket.onSend(() => {
        if (socketId === 1) {
          socket.queueJSON({
            type: 'response.created',
            response: { id: 'resp_init_1' },
            sequence_number: 0,
          });
          socket.queueJSON({
            type: 'response.output_text.delta',
            delta: 'partial',
            content_index: 0,
            item_id: 'item_1',
            logprobs: [],
            output_index: 0,
            sequence_number: 1,
          });
          socket.queueJSON({
            type: 'response.completed',
            response: {
              id: 'resp_done_1',
              output: [],
              usage: {},
            },
            sequence_number: 2,
          });
          return;
        }

        socket.queueJSON({
          type: 'response.created',
          response: { id: 'resp_init_2' },
          sequence_number: 0,
        });
        socket.queueJSON({
          type: 'response.completed',
          response: {
            id: 'resp_done_2',
            output: [],
            usage: {},
          },
          sequence_number: 1,
        });
      });
    };

    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');
    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    for await (const _event of model.getStreamedResponse(request as any)) {
      break;
    }

    expect(TestWebSocket.instances[0]?.readyState).toBe(TestWebSocket.CLOSED);

    let secondResponseId = '';
    for await (const event of model.getStreamedResponse(request as any)) {
      if (event.type === 'response_done') {
        secondResponseId = event.response.id;
      }
    }

    expect(secondResponseId).toBe('resp_done_2');
    expect(TestWebSocket.instances).toHaveLength(2);
  });

  it('validates extra_query transport overrides', async () => {
    const fakeClient = createFakeClient();
    const model = new OpenAIResponsesWSModel(fakeClient, 'gpt-ws');

    const request = {
      systemInstructions: undefined,
      input: 'ping',
      modelSettings: {
        providerData: {
          extra_query: 'not-a-mapping',
        },
      },
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
      signal: undefined,
    };

    const consumeStream = async () => {
      for await (const _event of model.getStreamedResponse(request as any)) {
        // No-op.
      }
    };

    await expect(consumeStream()).rejects.toThrow(
      'Responses websocket extra query must be a mapping.',
    );
    expect(TestWebSocket.instances).toHaveLength(0);
  });
});
