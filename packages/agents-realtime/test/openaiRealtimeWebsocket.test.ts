import { tool } from '@openai/agents-core';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAIRealtimeBase } from '../src/openaiRealtimeBase';
import { OpenAIRealtimeWebSocket } from '../src/openaiRealtimeWebsocket';
import type { TransportLayerAudio } from '../src/transportLayerEvents';
import { OpenAIRealtimeSIP } from '../src/openaiRealtimeSip';
import { RealtimeAgent } from '../src/realtimeAgent';
import { RealtimeSession } from '../src/realtimeSession';

let lastFakeSocket: any;
let fakeSockets: any[] = [];

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function sentPayloads() {
  return (lastFakeSocket?.sent ?? []).map((payload: string) =>
    JSON.parse(payload),
  );
}

async function connectForPlayback(
  client: RealtimeSession | OpenAIRealtimeWebSocket,
) {
  const connect = client.connect({ apiKey: 'ek_test' });
  await vi.runAllTimersAsync();
  await connect;
  lastFakeSocket.sent.length = 0;
}

// Deliver wire events in order through the WebSocket handler, including during callbacks.
function emitServerEvent(type: string, fields: Record<string, unknown>) {
  lastFakeSocket.emit('message', { data: JSON.stringify({ type, ...fields }) });
}

function emitAudioDelta(responseId: string, itemId: string) {
  emitServerEvent('response.output_audio.delta', {
    response_id: responseId,
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    delta: Buffer.alloc(9600).toString('base64'), // 200 ms of 24 kHz PCM16.
  });
}

function emitAudioDone(responseId: string, itemId: string) {
  emitServerEvent('response.output_audio.done', {
    response_id: responseId,
    item_id: itemId,
    output_index: 0,
    content_index: 0,
  });
}

vi.mock('ws', () => {
  return {
    WebSocket: class {
      url: string;
      listeners: Record<string, ((ev: any) => void)[]> = {};
      sent: any[] = [];
      closeCalls = 0;
      closeError: Error | undefined;
      emitCloseOnClose = true;
      sendHook: (() => void) | undefined;
      constructor(url: string, _args?: any) {
        this.url = url;
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        lastFakeSocket = this;
        fakeSockets.push(this);
        setTimeout(() => this.emit('open', {}));
      }
      addEventListener(type: string, listener: (ev: any) => void) {
        this.listeners[type] = this.listeners[type] || [];
        this.listeners[type].push(listener);
      }
      send(data: any) {
        this.sent.push(data);
        this.sendHook?.();
      }
      close() {
        this.closeCalls += 1;
        if (this.closeError) {
          throw this.closeError;
        }
        if (this.emitCloseOnClose) {
          this.emit('close', {});
        }
      }
      emit(type: string, ev: any) {
        (this.listeners[type] || []).forEach((fn) => fn(ev));
      }
    },
  };
});

describe('OpenAIRealtimeWebSocket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.restoreAllMocks();
    lastFakeSocket = undefined;
    fakeSockets = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('muted getter returns null', () => {
    const ws = new OpenAIRealtimeWebSocket();
    expect(ws.muted).toBeNull();
  });

  it.each(['alloy', undefined])(
    'discards the preview voice when connecting with agent voice %s',
    async (voice) => {
      const session = new RealtimeSession(
        new RealtimeAgent({ name: 'A', voice }),
        { transport: 'websocket' },
      );
      const preview = await session.getInitialSessionConfig({
        audio: { output: { voice: 'marin', speed: 1.2 } },
      });

      // Check the serialized update because nested voice takes precedence on the wire.
      const connecting = session.connect({ apiKey: 'ek_test' });
      await vi.runAllTimersAsync();
      await connecting;
      const output = sentPayloads()[0].session.audio.output;
      expect(output.voice).toBe(voice);
      expect(output.speed).toBe(1.2);
      expect(preview).toMatchObject({ audio: { output: { voice: 'marin' } } });
      session.close();
    },
  );

  it.each([undefined, 'auto'] as const)(
    'preserves tool choice %s when previewing during API key resolution',
    async (toolChoice) => {
      const session = new RealtimeSession(
        new RealtimeAgent({ name: 'First' }),
        {
          transport: 'websocket',
        },
      );
      if (toolChoice) {
        await session.getInitialSessionConfig({ toolChoice });
      }

      const connecting = session.connect({
        apiKey: async () => {
          const preview = await session.getInitialSessionConfig({
            toolChoice: 'none',
          });
          expect(preview.toolChoice).toBe('none');
          return 'ek_test';
        },
      });
      await vi.runAllTimersAsync();
      await connecting;
      await session.updateAgent(
        new RealtimeAgent({
          name: 'Next',
          tools: [
            tool({
              name: 'get_weather',
              description: 'Get the weather.',
              parameters: z.object({}),
              execute: async () => 'Sunny',
            }),
          ],
        }),
      );

      const [initial, updated] = sentPayloads();
      expect(initial.session.tool_choice).toBe(toolChoice);
      expect(updated.session.tools).toMatchObject([{ name: 'get_weather' }]);
      expect(updated.session.tool_choice).toBe(toolChoice);
      session.close();
    },
  );

  it('allows a new configuration seed after API key resolution fails', async () => {
    const session = new RealtimeSession(new RealtimeAgent({ name: 'First' }), {
      transport: 'websocket',
    });
    await expect(
      session.connect({
        apiKey: async () => {
          throw new Error('Key unavailable');
        },
      }),
    ).rejects.toThrow('Key unavailable');

    await session.getInitialSessionConfig({ toolChoice: 'none' });
    const retry = session.connect({ apiKey: 'ek_retry' });
    await vi.runAllTimersAsync();
    await retry;
    expect(sentPayloads()[0].session.tool_choice).toBe('none');
    session.close();
  });

  it('keeps a retry isolated when a closed connection settles during setup', async () => {
    const session = new RealtimeSession(new RealtimeAgent({ name: 'First' }), {
      transport: 'websocket',
    });
    const started = createDeferred<void>();
    const key = createDeferred<string>();
    const first = session.connect({
      apiKey: () => {
        started.resolve();
        return key.promise;
      },
    });
    await started.promise;
    session.close();
    const closed = expect(first).rejects.toThrow(
      'closed before setup completed',
    );
    const retry = session.connect({
      apiKey: async () => {
        await closed;
        await session.getInitialSessionConfig({ toolChoice: 'none' });
        return 'ek_retry';
      },
    });
    key.resolve('ek_stale');
    await vi.runAllTimersAsync();
    await retry;
    await session.updateAgent(new RealtimeAgent({ name: 'Next' }));
    expect(sentPayloads()[1].session.tool_choice).toBeUndefined();
    session.close();
  });

  it('restores the transport model after a connection override', async () => {
    const session = new RealtimeSession(new RealtimeAgent({ name: 'A' }), {
      transport: new OpenAIRealtimeWebSocket({ model: 'gpt-realtime-mini' }),
    });

    async function connect(model?: string) {
      const connecting = session.connect({ apiKey: 'ek_test', model });
      await vi.runAllTimersAsync();
      await connecting;
      return {
        model: new URL(lastFakeSocket.url).searchParams.get('model'),
        update: JSON.parse(lastFakeSocket.sent[0]),
      };
    }

    expect(await connect('gpt-realtime')).toMatchObject({
      model: 'gpt-realtime',
      update: { type: 'session.update', session: { model: 'gpt-realtime' } },
    });
    session.close();

    expect(await connect()).toMatchObject({
      model: 'gpt-realtime-mini',
      update: {
        type: 'session.update',
        session: { model: 'gpt-realtime-mini' },
      },
    });
    session.close();
  });

  it('connection flow emits connection_change events', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const statuses: string[] = [];
    ws.on('connection_change', (s) => statuses.push(s));
    const p = ws.connect({ apiKey: 'ek_test', model: 'm' });
    await vi.runAllTimersAsync();
    await p;
    expect(statuses).toEqual(['connecting', 'connected']);
  });

  it('rejects and cleans up when a connected-state observer throws', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const observerError = new Error('connected-state observer failed');
    let shouldThrow = true;
    ws.on('connection_change', (status) => {
      if (status === 'connected' && shouldThrow) {
        shouldThrow = false;
        throw observerError;
      }
    });

    const failedConnect = expect(
      ws.connect({ apiKey: 'ek_test', model: 'first-model' }),
    ).rejects.toBe(observerError);
    await vi.runAllTimersAsync();
    await failedConnect;

    expect(fakeSockets[0].closeCalls).toBe(1);
    expect(ws.status).toBe('disconnected');

    const retry = ws.connect({ apiKey: 'ek_retry', model: 'retry-model' });
    await vi.runAllTimersAsync();
    await retry;
    expect(ws.status).toBe('connected');
  });

  it('rejects when a connected observer closes the active attempt', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    let shouldClose = true;
    ws.on('connected', () => {
      if (shouldClose) {
        shouldClose = false;
        ws.close();
      }
    });

    const failedConnect = expect(
      ws.connect({ apiKey: 'ek_test', model: 'first-model' }),
    ).rejects.toThrow('closed before setup completed');
    await vi.runAllTimersAsync();
    await failedConnect;
    expect(ws.status).toBe('disconnected');

    const retry = ws.connect({ apiKey: 'ek_retry', model: 'retry-model' });
    await vi.runAllTimersAsync();
    await retry;
    expect(ws.status).toBe('connected');
  });

  it('attempts both disconnection notifications when the first throws', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const notificationError = new Error('connection change failed');
    const disconnected = vi.fn();
    ws.on('disconnected', disconnected);
    ws.on('connection_change', (status) => {
      if (status === 'disconnected') {
        throw notificationError;
      }
    });

    const connect = ws.connect({ apiKey: 'ek_test', model: 'first-model' });
    await vi.runAllTimersAsync();
    await connect;

    expect(() => ws.close()).toThrow(notificationError);
    expect(disconnected).toHaveBeenCalledOnce();
    expect(ws.status).toBe('disconnected');
    expect(fakeSockets[0].closeCalls).toBe(1);
  });

  it('cleans up failed session setup and restores connection options for retry', async () => {
    const ws = new OpenAIRealtimeWebSocket({ model: 'initial-model' });
    const setupError = new Error('session setup failed');
    vi.spyOn(ws, 'updateSessionConfig').mockImplementationOnce(() => {
      throw setupError;
    });

    const failedConnect = expect(
      ws.connect({
        apiKey: 'ek_test',
        model: 'failed-model',
        url: 'ws://failed-attempt',
      }),
    ).rejects.toBe(setupError);
    await vi.runAllTimersAsync();
    await failedConnect;

    const failedSocket = fakeSockets[0];
    expect(failedSocket.closeCalls).toBe(1);
    expect(ws.status).toBe('disconnected');
    expect(ws.currentModel).toBe('initial-model');

    const retry = ws.connect({ apiKey: 'ek_test' });
    await vi.runAllTimersAsync();
    await retry;

    expect(fakeSockets).toHaveLength(2);
    expect(lastFakeSocket.url).toBe(
      'wss://api.openai.com/v1/realtime?model=initial-model',
    );
    expect(ws.status).toBe('connected');
  });

  it('preserves the setup error when failed connection cleanup throws', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const setupError = new Error('session setup failed');
    const cleanupError = new Error('socket close failed');
    const errors: unknown[] = [];
    ws.on('error', (event) => errors.push(event.error));
    ws.on('error', () => {
      throw new Error('cleanup error listener failed');
    });
    vi.spyOn(ws, 'updateSessionConfig').mockImplementationOnce(() => {
      lastFakeSocket.closeError = cleanupError;
      throw setupError;
    });

    const failedConnect = expect(
      ws.connect({ apiKey: 'ek_test', model: 'failed-model' }),
    ).rejects.toBe(setupError);
    await vi.runAllTimersAsync();
    await failedConnect;

    expect(fakeSockets[0].closeCalls).toBe(1);
    expect(errors).toContain(cleanupError);
    expect(ws.status).toBe('disconnected');

    const retry = ws.connect({ apiKey: 'ek_test' });
    await vi.runAllTimersAsync();
    await retry;
    expect(ws.status).toBe('connected');
  });

  it('preserves the setup error when cleanup observers close again', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const setupError = new Error('session setup failed');
    let closeAgain = true;
    ws.on('connection_change', (status) => {
      if (status === 'disconnected' && closeAgain) {
        closeAgain = false;
        ws.close();
      }
    });
    vi.spyOn(ws, 'updateSessionConfig').mockImplementationOnce(() => {
      throw setupError;
    });

    const failedConnect = expect(
      ws.connect({ apiKey: 'ek_test', model: 'failed-model' }),
    ).rejects.toBe(setupError);
    await vi.runAllTimersAsync();
    await failedConnect;

    expect(ws.status).toBe('disconnected');

    const retry = ws.connect({ apiKey: 'ek_retry', model: 'retry-model' });
    await vi.runAllTimersAsync();
    await retry;
    expect(ws.status).toBe('connected');
  });

  it.each([undefined, null])(
    'preserves a %s setup failure when cleanup observers close again',
    async (setupFailure) => {
      const ws = new OpenAIRealtimeWebSocket();
      let closeAgain = true;
      ws.on('connection_change', (status) => {
        if (status === 'disconnected' && closeAgain) {
          closeAgain = false;
          ws.close();
        }
      });
      vi.spyOn(ws, 'updateSessionConfig').mockImplementationOnce(() => {
        throw setupFailure;
      });

      const result = ws
        .connect({ apiKey: 'ek_test', model: 'failed-model' })
        .then(
          () => ({ rejected: false, error: undefined }),
          (error) => ({ rejected: true, error }),
        );
      await vi.runAllTimersAsync();

      await expect(result).resolves.toEqual({
        rejected: true,
        error: setupFailure,
      });
      expect(ws.status).toBe('disconnected');
    },
  );

  it('does not roll back a retry started by a cleanup observer', async () => {
    const ws = new OpenAIRealtimeWebSocket({ model: 'initial-model' });
    const setupError = new Error('session setup failed');
    let retry: Promise<void> | undefined;
    ws.on('connection_change', (status) => {
      if (status === 'disconnected' && !retry) {
        ws.close();
        retry = ws.connect({
          apiKey: 'ek_retry',
          model: 'retry-model',
        });
      }
    });
    vi.spyOn(ws, 'updateSessionConfig').mockImplementationOnce(() => {
      throw setupError;
    });

    const failedConnect = expect(
      ws.connect({ apiKey: 'ek_test', model: 'failed-model' }),
    ).rejects.toBe(setupError);
    await vi.runAllTimersAsync();
    await failedConnect;
    await retry;

    expect(fakeSockets).toHaveLength(2);
    expect(fakeSockets[1].url).toBe(
      'wss://api.openai.com/v1/realtime?model=retry-model',
    );
    expect(JSON.parse(fakeSockets[1].sent[0])).toMatchObject({
      type: 'session.update',
      session: { model: 'retry-model' },
    });
    expect(ws.currentModel).toBe('retry-model');
    expect(ws.status).toBe('connected');
  });

  it('restores connection defaults before a cleanup observer retries', async () => {
    const ws = new OpenAIRealtimeWebSocket({ model: 'initial-model' });
    const setupError = new Error('session setup failed');
    let retry: Promise<void> | undefined;
    ws.on('connection_change', (status) => {
      if (status === 'disconnected' && !retry) {
        retry = ws.connect({ apiKey: 'ek_retry' });
      }
    });
    vi.spyOn(ws, 'updateSessionConfig').mockImplementationOnce(() => {
      throw setupError;
    });

    const failedConnect = expect(
      ws.connect({
        apiKey: 'ek_test',
        model: 'failed-model',
        url: 'ws://failed-attempt',
      }),
    ).rejects.toBe(setupError);
    await vi.runAllTimersAsync();
    await failedConnect;
    await retry;

    expect(fakeSockets).toHaveLength(2);
    expect(fakeSockets[1].url).toBe(
      'wss://api.openai.com/v1/realtime?model=initial-model',
    );
    expect(JSON.parse(fakeSockets[1].sent[0])).toMatchObject({
      type: 'session.update',
      session: { model: 'initial-model' },
    });
    expect(ws.currentModel).toBe('initial-model');
    expect(ws.status).toBe('connected');
  });

  it('rejects overlapping connection attempts before opening another socket', async () => {
    const apiKey = createDeferred<string>();
    const ws = new OpenAIRealtimeWebSocket();
    const firstConnect = ws.connect({
      apiKey: () => apiKey.promise,
      model: 'first-model',
    });

    await expect(
      ws.connect({ apiKey: 'ek_second', model: 'second-model' }),
    ).rejects.toThrow('already connected or connecting');
    expect(fakeSockets).toHaveLength(0);

    apiKey.resolve('ek_first');
    await vi.runAllTimersAsync();
    await firstConnect;

    expect(fakeSockets).toHaveLength(1);
    expect(ws.currentModel).toBe('first-model');
  });

  it('rejects and cleans up socket errors without an error listener', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const socketError = new Error('socket failed');
    const connect = ws.connect({ apiKey: 'ek_test', model: 'first-model' });
    const failedConnect = expect(connect).rejects.toBe(socketError);

    await Promise.resolve();
    await Promise.resolve();
    const socket = fakeSockets[0];
    socket.emit('error', socketError);

    await failedConnect;
    await vi.runAllTimersAsync();
    expect(socket.closeCalls).toBe(1);
    expect(ws.status).toBe('disconnected');
  });

  it('preserves a socket error raised during initial session setup', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const socketError = new Error('socket failed during session setup');
    const connect = ws.connect({ apiKey: 'ek_test', model: 'first-model' });
    const failedConnect = expect(connect).rejects.toBe(socketError);

    await Promise.resolve();
    await Promise.resolve();
    const failedSocket = fakeSockets[0];
    failedSocket.sendHook = () => failedSocket.emit('error', socketError);

    await vi.runAllTimersAsync();
    await failedConnect;
    expect(failedSocket.closeCalls).toBe(1);
    expect(ws.status).toBe('disconnected');

    const retry = ws.connect({ apiKey: 'ek_retry', model: 'retry-model' });
    await vi.runAllTimersAsync();
    await retry;
    expect(ws.status).toBe('connected');
  });

  it('preserves a socket error when its observer closes the transport', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const socketError = new Error('socket setup failed');
    ws.on('error', () => ws.close());
    const connect = ws.connect({ apiKey: 'ek_test', model: 'first-model' });
    const failedConnect = expect(connect).rejects.toBe(socketError);

    await Promise.resolve();
    await Promise.resolve();
    fakeSockets[0].emit('error', socketError);

    await failedConnect;
    await vi.runAllTimersAsync();
    expect(ws.status).toBe('disconnected');
  });

  it('preserves a pre-open close error when its observer closes again', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    ws.on('connection_change', (status) => {
      if (status === 'disconnected') {
        ws.close();
      }
    });
    const connect = ws.connect({ apiKey: 'ek_test', model: 'first-model' });
    const failedConnect = expect(connect).rejects.toThrow(
      'WebSocket closed before the connection was ready.',
    );

    await Promise.resolve();
    await Promise.resolve();
    fakeSockets[0].emit('close', {});

    await failedConnect;
    await vi.runAllTimersAsync();
    expect(ws.status).toBe('disconnected');
  });

  it('close invalidates an attempt waiting for its API key', async () => {
    const apiKey = createDeferred<string>();
    const ws = new OpenAIRealtimeWebSocket({ model: 'initial-model' });
    const connect = ws.connect({
      apiKey: () => apiKey.promise,
      model: 'failed-model',
    });
    const closedConnect = expect(connect).rejects.toThrow(
      'closed before setup completed',
    );

    ws.close();
    await closedConnect;
    expect(ws.status).toBe('disconnected');
    expect(ws.currentModel).toBe('initial-model');

    apiKey.resolve('ek_stale');
    await Promise.resolve();
    await Promise.resolve();
    expect(fakeSockets).toHaveLength(0);

    const retry = ws.connect({ apiKey: 'ek_retry' });
    await vi.runAllTimersAsync();
    await retry;
    expect(ws.status).toBe('connected');
  });

  it('close rejects an attempt waiting for the socket to open', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const connect = ws.connect({ apiKey: 'ek_test', model: 'first-model' });
    const closedConnect = expect(connect).rejects.toThrow(
      'closed before setup completed',
    );

    await Promise.resolve();
    await Promise.resolve();
    const socket = fakeSockets[0];
    ws.close();

    await closedConnect;
    await vi.runAllTimersAsync();
    expect(socket.closeCalls).toBe(1);
    expect(ws.status).toBe('disconnected');

    const retry = ws.connect({ apiKey: 'ek_retry' });
    await vi.runAllTimersAsync();
    await retry;
    expect(ws.status).toBe('connected');
  });

  it('rejects connect while already connected', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const firstConnect = ws.connect({
      apiKey: 'ek_test',
      model: 'first-model',
    });
    await vi.runAllTimersAsync();
    await firstConnect;

    await expect(
      ws.connect({ apiKey: 'ek_second', model: 'second-model' }),
    ).rejects.toThrow('already connected or connecting');
    expect(fakeSockets).toHaveLength(1);
    expect(ws.currentModel).toBe('first-model');
  });

  it('stays disconnected when close does not emit and ignores a stale close event', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const firstConnect = ws.connect({
      apiKey: 'ek_test',
      model: 'first-model',
    });
    await vi.runAllTimersAsync();
    await firstConnect;

    const firstSocket = fakeSockets[0];
    firstSocket.emitCloseOnClose = false;
    ws.close();
    expect(ws.status).toBe('disconnected');

    const retry = ws.connect({ apiKey: 'ek_test', model: 'second-model' });
    await vi.runAllTimersAsync();
    await retry;
    expect(ws.status).toBe('connected');

    firstSocket.emit('close', {});
    expect(ws.status).toBe('connected');
  });

  it('uses custom url from constructor', async () => {
    const ws = new OpenAIRealtimeWebSocket({ url: 'ws://test' });
    const p = ws.connect({ apiKey: 'ek_test', model: 'm' });
    await vi.runAllTimersAsync();
    await p;
    expect(lastFakeSocket!.url).toBe('ws://test');
  });

  it('ignores malformed JSON and binary non-JSON messages', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const events: any[] = [];
    ws.on('*', (event) => events.push(event));
    const p = ws.connect({ apiKey: 'ek_test', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    expect(() => lastFakeSocket!.emit('message', { data: '{' })).not.toThrow();
    expect(() =>
      lastFakeSocket!.emit('message', { data: new Uint8Array([0, 1, 2]) }),
    ).not.toThrow();
    expect(events).toEqual([]);
  });

  it('emits unknown valid events as generic messages', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const events: any[] = [];
    ws.on('*', (event) => events.push(event));
    const p = ws.connect({ apiKey: 'ek_test', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    const payload = {
      type: 'unknown.event',
      event_id: 'evt_x',
      foo: 'bar',
    };
    lastFakeSocket!.emit('message', { data: JSON.stringify(payload) });

    expect(events).toEqual([payload]);
  });

  it('preserves known server payloads on wildcard events', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const events: any[] = [];
    ws.on('*', (event) => events.push(event));
    const p = ws.connect({ apiKey: 'ek_test', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    const payload = {
      type: 'conversation.created',
      event_id: 'evt_known',
      conversation: {
        id: 'conv_1',
        provider_nested: { value: true },
      },
      provider_top_level: 123,
    };
    lastFakeSocket!.emit('message', { data: JSON.stringify(payload) });

    expect(events).toEqual([payload]);
  });

  it('handles audio delta, speech started and created/done events', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const audioSpy = vi.fn();
    ws.on('audio', audioSpy);
    const sendSpy = vi.spyOn(ws as any, 'sendEvent');
    const interruptSpy = vi.spyOn(ws, 'interrupt');
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    // ongoing response started
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: '1',
        response: {},
      }),
    });
    // audio arrives
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.output_audio.delta',
        event_id: '2',
        item_id: 'i',
        content_index: 0,
        delta: 'AA==',
        output_index: 0,
        response_id: 'r',
      }),
    });

    expect(audioSpy).toHaveBeenCalled();
    // speech started triggers interrupt
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'input_audio_buffer.speech_started',
        event_id: '3',
        item_id: 'i',
        audio_start_ms: 0,
      }),
    });
    expect(interruptSpy).toHaveBeenCalled();
    expect(
      sentPayloads().some((payload: any) => payload.type === 'response.cancel'),
    ).toBe(true);
    expect(
      sendSpy.mock.calls.some(
        (c: unknown[]) => (c[0] as any).type === 'conversation.item.truncate',
      ),
    ).toBe(true);

    sendSpy.mockClear();
    lastFakeSocket!.sent.length = 0;
    // mark done and ensure no cancel next time
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.done',
        event_id: '4',
        response: {},
        test: false,
      }),
    });
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.output_audio.delta',
        event_id: '5',
        item_id: 'i2',
        content_index: 0,
        delta: 'AA==',
        output_index: 0,
        response_id: 'r2',
      }),
    });
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'input_audio_buffer.speech_started',
        event_id: '6',
        item_id: 'i2',
        audio_start_ms: 0,
      }),
    });
    expect(
      sentPayloads().every(
        (payload: any) => payload.type !== 'response.cancel',
      ),
    ).toBe(true);
  });

  it.each([
    { debounceTextLength: -1, sip: false, contentType: 'output_audio' },
    { debounceTextLength: 1, sip: false, contentType: 'output_audio' },
    { debounceTextLength: -1, sip: true, contentType: 'output_audio' },
    { debounceTextLength: -1, sip: false, contentType: 'audio' },
  ])(
    'stops buffered audio after generation ends (debounce=$debounceTextLength, sip=$sip, content=$contentType)',
    async ({ debounceTextLength, sip, contentType }) => {
      const check = createDeferred<{
        tripwireTriggered: boolean;
        outputInfo: null;
      }>();
      const execute = vi.fn(() => check.promise);
      const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
        transport: sip ? new OpenAIRealtimeSIP() : 'websocket',
        outputGuardrails: [{ name: 'test-policy', execute }],
        outputGuardrailSettings: { debounceTextLength },
      });
      const interrupted = vi.fn();
      session.on('audio_interrupted', interrupted);
      const connect = session.connect({
        apiKey: 'ek_test',
        ...(sip ? { callId: 'call_test' } : {}),
      });
      await vi.runAllTimersAsync();
      await connect;
      const emit = (event: Record<string, unknown>) =>
        lastFakeSocket.emit('message', { data: JSON.stringify(event) });
      emit({
        type: 'response.created',
        event_id: 'created',
        response: { id: 'r' },
      });
      if (!sip) {
        emit({
          type: 'response.output_audio.delta',
          event_id: 'audio',
          response_id: 'r',
          item_id: 'i',
          output_index: 0,
          content_index: 0,
          delta: Buffer.alloc(48000).toString('base64'), // One second of PCM16.
        });
      }
      emit({
        type: 'response.output_audio_transcript.delta',
        event_id: 'transcript',
        response_id: 'r',
        item_id: 'i',
        output_index: 0,
        content_index: 0,
        delta: 'Synthetic blocked output',
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(execute).toHaveBeenCalledTimes(debounceTextLength === -1 ? 0 : 1);
      emit({
        type: 'response.output_audio.done',
        event_id: 'audio-done',
        response_id: 'r',
        item_id: 'i',
        output_index: 0,
        content_index: 0,
      });
      emit({
        type: 'response.done',
        event_id: 'done',
        response: {
          id: 'r',
          status: 'completed',
          output: [
            {
              type: 'message',
              id: 'i',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: contentType,
                  transcript: 'Synthetic blocked output',
                },
              ],
            },
          ],
        },
      });
      check.resolve({ tripwireTriggered: true, outputInfo: null });
      await vi.advanceTimersByTimeAsync(0);
      if (sip) {
        expect(sentPayloads()).toContainEqual({
          type: 'output_audio_buffer.clear',
        });
        expect(
          sentPayloads().some(
            (event: any) => event.type === 'conversation.item.truncate',
          ),
        ).toBe(false);
      } else {
        expect(interrupted).toHaveBeenCalledTimes(1);
        expect(sentPayloads()).toContainEqual({
          type: 'conversation.item.truncate',
          item_id: 'i',
          content_index: 0,
          audio_end_ms: 100,
        });
        expect(
          sentPayloads().some(
            (event: any) => event.type === 'output_audio_buffer.clear',
          ),
        ).toBe(false);
        session.interrupt();
        expect(interrupted).toHaveBeenCalledTimes(1);
      }
      expect(
        sentPayloads().filter((event: any) => event.type === 'response.cancel'),
      ).toEqual([]);
      session.close();
    },
  );

  it.each([
    { name: 'missing content', output: [{ type: 'message' }] },
    { name: 'non-array content', output: [{ type: 'message', content: {} }] },
    { name: 'null output member', output: [null] },
    {
      name: 'malformed content members',
      output: [{ type: 'message', content: [null, 7] }],
    },
  ])('handles final output with $name without throwing', async ({ output }) => {
    const execute = vi.fn(async () => ({
      tripwireTriggered: true,
      outputInfo: null,
    }));
    const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
      transport: 'websocket',
      outputGuardrails: [{ name: 'test-policy', execute }],
      outputGuardrailSettings: { debounceTextLength: -1 },
    });
    const interrupted = vi.fn();
    const tripped = vi.fn();
    session.on('audio_interrupted', interrupted);
    session.on('guardrail_tripped', tripped);
    const connect = session.connect({ apiKey: 'ek_test' });
    await vi.runAllTimersAsync();
    await connect;
    const emit = (event: Record<string, unknown>) =>
      lastFakeSocket.emit('message', { data: JSON.stringify(event) });
    emit({
      type: 'response.created',
      event_id: 'created',
      response: { id: 'r' },
    });
    expect(() =>
      emit({
        type: 'response.done',
        event_id: 'done',
        response: { id: 'r', status: 'completed', output },
      }),
    ).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ agentOutput: '' }),
    );
    expect(tripped).toHaveBeenCalledTimes(1);
    expect(interrupted).not.toHaveBeenCalled();
    expect(
      sentPayloads().some(
        (event: any) => event.type === 'conversation.item.create',
      ),
    ).toBe(true);
    session.close();
  });

  it.each(['text', 'tool'])(
    'preserves buffered audio when a later %s response trips a final guardrail',
    async (outputKind) => {
      const execute = vi.fn(
        async ({ agentOutput }: { agentOutput: string }) => ({
          tripwireTriggered:
            agentOutput === 'Blocked text' || agentOutput === '',
          outputInfo: null,
        }),
      );
      const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
        transport: 'websocket',
        outputGuardrails: [{ name: 'test-policy', execute }],
        outputGuardrailSettings: { debounceTextLength: -1 },
      });
      const interrupted = vi.fn();
      const tripped = vi.fn();
      session.on('audio_interrupted', interrupted);
      session.on('guardrail_tripped', tripped);
      const connect = session.connect({ apiKey: 'ek_test' });
      await vi.runAllTimersAsync();
      await connect;
      const emit = (event: Record<string, unknown>) =>
        lastFakeSocket.emit('message', { data: JSON.stringify(event) });
      emit({
        type: 'response.created',
        event_id: 'created-a',
        response: { id: 'a' },
      });
      emit({
        type: 'response.output_audio.delta',
        event_id: 'audio-a',
        response_id: 'a',
        item_id: 'audio-item',
        output_index: 0,
        content_index: 0,
        delta: Buffer.alloc(48000).toString('base64'),
      });
      emit({
        type: 'response.output_audio.done',
        event_id: 'audio-done-a',
        response_id: 'a',
        item_id: 'audio-item',
        output_index: 0,
        content_index: 0,
      });
      emit({
        type: 'response.done',
        event_id: 'done-a',
        response: {
          id: 'a',
          status: 'completed',
          output: [
            {
              type: 'message',
              id: 'audio-item',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_audio', transcript: 'Safe audio' }],
            },
          ],
        },
      });
      await vi.advanceTimersByTimeAsync(100);
      session.transport.requestResponse!(
        outputKind === 'text' ? { output_modalities: ['text'] } : {},
      );
      emit({
        type: 'response.created',
        event_id: 'created-b',
        response: { id: 'b' },
      });
      emit({
        type: 'response.done',
        event_id: 'done-b',
        response: {
          id: 'b',
          status: 'completed',
          output: [
            outputKind === 'text'
              ? {
                  type: 'message',
                  id: 'text-item',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'Blocked text' }],
                }
              : {
                  type: 'function_call',
                  id: 'tool-item',
                  call_id: 'call-b',
                  name: 'test_tool',
                  arguments: '{}',
                  status: 'completed',
                },
          ],
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(tripped).toHaveBeenCalledTimes(1);
      expect(interrupted).not.toHaveBeenCalled();
      expect(
        sentPayloads().some(
          (event: any) => event.type === 'conversation.item.truncate',
        ),
      ).toBe(false);
      expect(
        sentPayloads().some(
          (event: any) => event.type === 'conversation.item.create',
        ),
      ).toBe(true);
      session.interrupt();
      expect(interrupted).toHaveBeenCalledTimes(1);
      expect(sentPayloads()).toContainEqual({
        type: 'conversation.item.truncate',
        item_id: 'audio-item',
        content_index: 0,
        audio_end_ms: 100,
      });
      session.close();
    },
  );

  it.each([
    {
      sessionFormat: { type: 'audio/pcm', rate: 24000 },
      responseFormat: { type: 'audio/pcmu' },
      bytes: 8000,
      elapsed: 500,
      truncate: true,
    },
    {
      sessionFormat: { type: 'audio/pcmu' },
      responseFormat: { type: 'audio/pcm', rate: 24000 },
      bytes: 48000,
      elapsed: 1500,
      truncate: false,
    },
  ])(
    'uses the response audio format for interruption ($responseFormat.type)',
    async ({ sessionFormat, responseFormat, bytes, elapsed, truncate }) => {
      const ws = new OpenAIRealtimeWebSocket();
      const connect = ws.connect({ apiKey: 'ek_test', model: 'm' });
      await vi.runAllTimersAsync();
      await connect;
      const emit = (event: Record<string, unknown>) =>
        lastFakeSocket.emit('message', { data: JSON.stringify(event) });
      emit({
        type: 'session.updated',
        event_id: 'session',
        session: { audio: { output: { format: sessionFormat } } },
      });
      ws.requestResponse({ audio: { output: { format: responseFormat } } });
      emit({
        type: 'response.created',
        event_id: 'created',
        response: { id: 'r', audio: { output: { format: responseFormat } } },
      });
      emit({
        type: 'response.output_audio.delta',
        event_id: 'audio',
        response_id: 'r',
        item_id: 'i',
        output_index: 0,
        content_index: 0,
        delta: Buffer.alloc(bytes).toString('base64'),
      });
      emit({
        type: 'response.output_audio.done',
        event_id: 'audio-done',
        response_id: 'r',
        item_id: 'i',
        output_index: 0,
        content_index: 0,
      });
      emit({
        type: 'response.done',
        event_id: 'done',
        response: { id: 'r', output: [] },
      });
      await vi.advanceTimersByTimeAsync(elapsed);
      ws.interrupt();
      const truncations = sentPayloads().filter(
        (event: any) => event.type === 'conversation.item.truncate',
      );
      expect(truncations).toEqual(
        truncate
          ? [
              {
                type: 'conversation.item.truncate',
                item_id: 'i',
                content_index: 0,
                audio_end_ms: 500,
              },
            ]
          : [],
      );
      ws.close();
    },
  );

  it('cancels active SIP generation before clearing server playback', async () => {
    const sip = new OpenAIRealtimeSIP();
    expect(() => sip.interrupt()).not.toThrow();
    const connect = sip.connect({ apiKey: 'ek_test', callId: 'call_test' });
    await vi.runAllTimersAsync();
    await connect;
    lastFakeSocket.emit('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: 'created',
        response: { id: 'r' },
      }),
    });
    lastFakeSocket.sent.length = 0;
    sip.interrupt();
    expect(sentPayloads()).toEqual([
      { type: 'response.cancel' },
      { type: 'output_audio_buffer.clear' },
    ]);
    sip.close();
    expect(() => sip.interrupt()).not.toThrow();
  });

  it('starts a fresh playback clock for the next audio item', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const connect = ws.connect({ apiKey: 'ek_test', model: 'm' });
    await vi.runAllTimersAsync();
    await connect;
    const emit = (event: Record<string, unknown>) =>
      lastFakeSocket.emit('message', { data: JSON.stringify(event) });
    for (const itemId of ['first', 'second']) {
      emit({
        type: 'response.output_audio.delta',
        event_id: `delta-${itemId}`,
        response_id: `response-${itemId}`,
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta: Buffer.alloc(48000).toString('base64'),
      });
      emit({
        type: 'response.output_audio.done',
        event_id: `done-${itemId}`,
        response_id: `response-${itemId}`,
        item_id: itemId,
        output_index: 0,
        content_index: 0,
      });
      await vi.advanceTimersByTimeAsync(itemId === 'first' ? 1500 : 100);
    }
    ws.interrupt();
    expect(
      sentPayloads().filter(
        (event: any) => event.type === 'conversation.item.truncate',
      ),
    ).toEqual([
      {
        type: 'conversation.item.truncate',
        item_id: 'second',
        content_index: 0,
        audio_end_ms: 100,
      },
    ]);
    ws.close();
  });

  it('does not send truncate events once audio playback completed', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const interrupted = vi.fn();
    ws.on('audio_interrupted', interrupted);
    const sendSpy = vi.spyOn(ws as any, 'sendEvent');
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.output_audio.delta',
        event_id: 'delta-1',
        item_id: 'item-a',
        content_index: 0,
        delta: 'AA==',
        output_index: 0,
        response_id: 'resp-a',
      }),
    });

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.output_audio.done',
        event_id: 'done-1',
        item_id: 'item-a',
        content_index: 0,
        output_index: 0,
        response_id: 'resp-a',
      }),
    });

    await vi.advanceTimersByTimeAsync(1);
    sendSpy.mockClear();

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'input_audio_buffer.speech_started',
        event_id: 'speech-1',
        item_id: 'unused',
        audio_start_ms: 0,
      }),
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(interrupted).toHaveBeenCalledTimes(1);
    ws.close();
  });

  it('sendEvent throws when not connected', () => {
    const ws = new OpenAIRealtimeWebSocket();
    expect(() => ws.sendEvent({ type: 'noop' } as any)).toThrow();
  });

  it('close resets state so interrupt does nothing', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const sendSpy = vi
      .spyOn(OpenAIRealtimeWebSocket.prototype as any, 'sendEvent')
      .mockImplementation(() => {});
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.output_audio.delta',
        event_id: '7',
        item_id: 'i',
        content_index: 0,
        delta: 'AA==',
        output_index: 0,
        response_id: 'r',
      }),
    });
    ws.close();
    sendSpy.mockClear();
    ws.interrupt();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('mute throws expected error', () => {
    const ws = new OpenAIRealtimeWebSocket();
    expect(() => ws.mute(true)).toThrow('Mute is not supported');
  });

  it('disables tracing when initial config sets tracing to null', async () => {
    const updateSpy = vi.spyOn(
      OpenAIRealtimeBase.prototype as any,
      '_updateTracingConfig',
    );
    const ws = new OpenAIRealtimeWebSocket();
    const connectPromise = ws.connect({
      apiKey: 'ek',
      model: 'm',
      initialSessionConfig: {
        tracing: null,
      },
    });
    await vi.runAllTimersAsync();
    await connectPromise;

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'session.created',
        event_id: 'evt_1',
        session: {
          tracing: 'auto',
        },
      }),
    });

    expect(updateSpy).toHaveBeenCalled();
    const lastCall = updateSpy.mock.calls.at(-1);
    expect(lastCall?.[0]).toBeNull();
  });

  it('sendAudio only sends when connected', async () => {
    const baseSpy = vi.spyOn(OpenAIRealtimeBase.prototype, 'sendAudio');
    const ws = new OpenAIRealtimeWebSocket();
    const dummy = new ArrayBuffer(1);
    ws.sendAudio(dummy);
    expect(baseSpy).not.toHaveBeenCalled();
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;
    ws.sendAudio(dummy);
    expect(baseSpy).toHaveBeenCalled();
  });

  it.each([0, 2, 1024 * 1024 + 2])(
    'sendAudio preserves a %i-byte buffer and commits it',
    async (size) => {
      const ws = new OpenAIRealtimeWebSocket();
      const connection = ws.connect({ apiKey: 'ek_test', model: 'm' });
      await vi.runAllTimersAsync();
      await connection;
      const audio = new Uint8Array(size);
      for (let i = 0; i < audio.length; i++) {
        audio[i] = i % 256;
      }

      ws.sendAudio(audio.buffer, { commit: true });

      expect(sentPayloads().slice(-2)).toEqual([
        {
          type: 'input_audio_buffer.append',
          audio: Buffer.from(audio).toString('base64'),
        },
        { type: 'input_audio_buffer.commit' },
      ]);
      ws.close();
    },
  );

  it('_interrupt floors fractional audio length when clamping', () => {
    const ws = new OpenAIRealtimeWebSocket();
    const sendSpy = vi
      .spyOn(OpenAIRealtimeWebSocket.prototype as any, 'sendEvent')
      .mockImplementation(() => {});
    // @ts-expect-error - testing protected field.
    ws._audioLengthMs = 42.8;
    ws._interrupt(100, false);
    const call = sendSpy.mock.calls.find(
      (c: unknown[]) => (c[0] as any).type === 'conversation.item.truncate',
    );
    expect((call?.[0] as any).audio_end_ms).toBe(42);
    expect(Number.isInteger((call?.[0] as any).audio_end_ms)).toBe(true);
    sendSpy.mockRestore();
  });

  it('_interrupt quantizes and clamps elapsedTime', () => {
    const ws = new OpenAIRealtimeWebSocket();
    const sendSpy = vi
      .spyOn(OpenAIRealtimeWebSocket.prototype as any, 'sendEvent')
      .mockImplementation(() => {});
    // @ts-expect-error - testing protected field.
    ws._audioLengthMs = 100;
    ws._interrupt(110.9, false);
    let call = sendSpy.mock.calls.find(
      (c: unknown[]) => (c[0] as any).type === 'conversation.item.truncate',
    );
    expect((call?.[0] as any).audio_end_ms).toBe(100);
    sendSpy.mockClear();
    // @ts-expect-error - testing protected field.
    ws._audioLengthMs = 200;
    ws._interrupt(123.7, false);
    call = sendSpy.mock.calls.find(
      (c: unknown[]) => (c[0] as any).type === 'conversation.item.truncate',
    );
    expect((call?.[0] as any).audio_end_ms).toBe(123);
    sendSpy.mockRestore();
  });

  it('_interrupt floors sub-millisecond elapsedTime', () => {
    const ws = new OpenAIRealtimeWebSocket();
    const sendSpy = vi
      .spyOn(OpenAIRealtimeWebSocket.prototype as any, 'sendEvent')
      .mockImplementation(() => {});
    // @ts-expect-error - testing protected field.
    ws._audioLengthMs = 100;
    ws._interrupt(0.9, false);
    const call = sendSpy.mock.calls.find(
      (c: unknown[]) => (c[0] as any).type === 'conversation.item.truncate',
    );
    expect((call?.[0] as any).audio_end_ms).toBe(0);
    expect(Number.isInteger((call?.[0] as any).audio_end_ms)).toBe(true);
    sendSpy.mockRestore();
  });

  it('_interrupt clamps overshoot elapsedTime', () => {
    const ws = new OpenAIRealtimeWebSocket();
    const sendSpy = vi
      .spyOn(OpenAIRealtimeWebSocket.prototype as any, 'sendEvent')
      .mockImplementation(() => {});
    // @ts-expect-error - testing protected field.
    ws._audioLengthMs = 42;
    ws._interrupt(42.6, false);
    const call = sendSpy.mock.calls.find(
      (c: unknown[]) => (c[0] as any).type === 'conversation.item.truncate',
    );
    expect((call?.[0] as any).audio_end_ms).toBe(42);
    expect(Number.isInteger((call?.[0] as any).audio_end_ms)).toBe(true);
    sendSpy.mockRestore();
  });

  it('interrupt payload is integer with fractional speed', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const sendSpy = vi
      .spyOn(OpenAIRealtimeWebSocket.prototype as any, 'sendEvent')
      .mockImplementation(() => {});
    const p = ws.connect({
      apiKey: 'ek',
      model: 'm',
      initialSessionConfig: { speed: 1.1 },
    } as any);
    await vi.runAllTimersAsync();
    await p;
    // @ts-expect-error - testing protected field.
    ws._audioLengthMs = 200;
    ws._interrupt(123.4, false);
    const call = sendSpy.mock.calls.find(
      (c: unknown[]) => (c[0] as any).type === 'conversation.item.truncate',
    );
    expect(Number.isInteger((call?.[0] as any).audio_end_ms)).toBe(true);
    sendSpy.mockRestore();
  });

  it('interrupt payload is integer with speed 1', () => {
    const ws = new OpenAIRealtimeWebSocket();
    const sendSpy = vi
      .spyOn(OpenAIRealtimeWebSocket.prototype as any, 'sendEvent')
      .mockImplementation(() => {});
    // @ts-expect-error - testing protected field.
    ws._audioLengthMs = 200;
    ws._interrupt(123.4, false);
    const call = sendSpy.mock.calls.find(
      (c: unknown[]) => (c[0] as any).type === 'conversation.item.truncate',
    );
    expect((call?.[0] as any).audio_end_ms).toBe(123);
    expect(Number.isInteger((call?.[0] as any).audio_end_ms)).toBe(true);
    sendSpy.mockRestore();
  });

  it('full interrupt/_interrupt flow', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const sendSpy = vi.spyOn(ws, 'sendEvent');
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: '1',
        response: {},
      }),
    });
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.output_audio.delta',
        event_id: '2',
        item_id: 'i',
        content_index: 0,
        delta: 'AA==',
        output_index: 0,
        response_id: 'r',
      }),
    });
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'input_audio_buffer.speech_started',
        event_id: '3',
        item_id: 'i',
        audio_start_ms: 0,
      }),
    });
    expect(
      sentPayloads().some((payload: any) => payload.type === 'response.cancel'),
    ).toBe(true);
    expect(
      sendSpy.mock.calls.some(
        (c: unknown[]) => (c[0] as any).type === 'conversation.item.truncate',
      ),
    ).toBe(true);
    sendSpy.mockClear();
    ws.interrupt();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it.each([
    { modality: 'text', interruptResponse: true },
    { modality: 'audio', interruptResponse: false },
  ] as const)(
    'cancels an active $modality response on explicit interrupt before audio arrives',
    async ({ modality, interruptResponse }) => {
      const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
        transport: 'websocket',
        config: {
          outputModalities: [modality],
          audio: {
            input: { turnDetection: { type: 'server_vad', interruptResponse } },
          },
        },
      });
      const interrupted = vi.fn();
      session.on('audio_interrupted', interrupted);
      const connect = session.connect({ apiKey: 'ek_test' });
      await vi.runAllTimersAsync();
      await connect;
      const emit = (event: Record<string, unknown>) =>
        lastFakeSocket.emit('message', { data: JSON.stringify(event) });
      emit({
        type: 'session.updated',
        event_id: 'session',
        session: sentPayloads().find(
          (event: any) => event.type === 'session.update',
        ).session,
      });
      lastFakeSocket.sent.length = 0;

      session.interrupt();
      emit({
        type: 'response.created',
        event_id: 'created',
        response: { id: 'r', output_modalities: [modality] },
      });
      if (!interruptResponse) {
        emit({
          type: 'input_audio_buffer.speech_started',
          event_id: 'speech-started',
          item_id: 'input',
          audio_start_ms: 0,
        });
      }
      expect(sentPayloads()).toEqual([]);

      session.interrupt();
      session.interrupt();
      expect(sentPayloads()).toEqual([{ type: 'response.cancel' }]);
      expect(interrupted).not.toHaveBeenCalled();

      session.sendMessage('Next question');
      await vi.runAllTimersAsync();
      const sentTypes = () => sentPayloads().map((event: any) => event.type);
      expect(sentTypes()).toEqual([
        'response.cancel',
        'conversation.item.create',
      ]);
      emit({
        type: 'response.done',
        event_id: 'done',
        response: { id: 'r', status: 'cancelled', output: [] },
      });
      session.interrupt();
      await vi.runAllTimersAsync();
      expect(sentTypes()).toEqual([
        'response.cancel',
        'conversation.item.create',
        'response.create',
      ]);
      session.close();
    },
  );

  it.each(['agent_start', 'agent_end'] as const)(
    'uses the current response state when a %s listener interrupts',
    async (event) => {
      const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
        transport: 'websocket',
        config: { outputModalities: ['text'] },
      });
      const connect = session.connect({ apiKey: 'ek_test' });
      await vi.runAllTimersAsync();
      await connect;
      lastFakeSocket.sent.length = 0;
      const stop = vi.fn(() => session.interrupt());
      session.on(event, stop);
      for (const type of ['response.created', 'response.done']) {
        lastFakeSocket.emit('message', {
          data: JSON.stringify({
            type,
            event_id: type,
            response: { id: 'r', output: [] },
          }),
        });
      }
      expect(stop).toHaveBeenCalledOnce();
      expect(sentPayloads()).toEqual(
        event === 'agent_start' ? [{ type: 'response.cancel' }] : [],
      );
      session.close();
    },
  );

  it('keeps late audio observable without restarting interrupted playback', async () => {
    const transport = new OpenAIRealtimeWebSocket();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
      transport,
    });
    const playback: string[] = [];
    const raw: string[] = [];
    const named = vi.fn();
    const done = vi.fn();
    transport.on('audio_done', done);
    session.on('audio_start', () => playback.push('start'));
    session.on('audio', ({ responseId }) => playback.push(responseId));
    session.on('audio_interrupted', () => playback.push('interrupted'));
    session.on('transport_event', (event) => {
      if (event.type === 'response.output_audio.delta') raw.push(event.item_id);
    });
    transport.on('response.output_audio.delta', named);
    await connectForPlayback(session);

    emitServerEvent('response.created', { response: { id: 'a' } });
    emitAudioDelta('a', 'first');
    await vi.advanceTimersByTimeAsync(100);
    // An out-of-band response does not own the default conversation's cancellation.
    emitServerEvent('response.created', {
      response: { id: 'other', conversation_id: null },
    });
    session.interrupt();
    emitAudioDelta('a', 'first');
    emitAudioDone('a', 'first');
    expect(done).toHaveBeenCalledOnce();
    emitAudioDelta('a', 'another');
    session.interrupt();
    expect(playback).toEqual(['start', 'a', 'interrupted']);
    expect(raw).toEqual(['first', 'first', 'another']);
    expect(named).toHaveBeenCalledTimes(3);
    expect(sentPayloads()).toEqual([
      { type: 'response.cancel' },
      {
        type: 'conversation.item.truncate',
        item_id: 'first',
        content_index: 0,
        audio_end_ms: 100,
      },
    ]);

    emitServerEvent('conversation.item.truncated', { item_id: 'first' });
    expect(sentPayloads().at(-1)).toMatchObject({
      type: 'conversation.item.retrieve',
      item_id: 'first',
    });
    emitServerEvent('conversation.item.retrieved', {
      item: {
        id: 'first',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_audio', transcript: 'Heard' }],
      },
    });
    expect(session.history).toMatchObject([
      { itemId: 'first', content: [{ transcript: 'Heard' }] },
    ]);

    emitServerEvent('response.done', {
      response: { id: 'a', status: 'cancelled' },
    });
    emitServerEvent('response.created', { response: { id: 'b' } });
    emitAudioDelta('b', 'second');
    expect(playback).toEqual(['start', 'a', 'interrupted', 'start', 'b']);
    session.close();
  });

  it.each(['transport audio', 'adapter audio', 'audio_start'])(
    'does not deliver the first buffer after a stop from %s',
    async (source) => {
      // Twilio owns its playback and emits the stop without calling super.interrupt().
      class Adapter extends OpenAIRealtimeWebSocket {
        override interrupt() {
          this.emit('audio_interrupted');
        }
      }
      const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
        transport: source === 'adapter audio' ? new Adapter() : 'websocket',
      });
      const playback: string[] = [];
      session.on('audio_start', () => playback.push('start'));
      if (source !== 'audio_start') {
        session.transport.once('audio', () => session.interrupt());
      } else {
        session.once('audio_start', () => session.interrupt());
      }
      session.on('audio_interrupted', () => playback.push('interrupted'));
      session.on('audio', ({ responseId }) => playback.push(responseId));
      await connectForPlayback(session);
      emitServerEvent('response.created', { response: { id: 'a' } });
      emitAudioDelta('a', 'first');
      emitServerEvent('response.done', {
        response: { id: 'a', status: 'cancelled' },
      });
      emitServerEvent('response.created', { response: { id: 'b' } });
      emitAudioDelta('b', 'second');
      expect(playback).toEqual([
        ...(source === 'audio_start' ? ['start'] : []),
        'interrupted',
        'start',
        'b',
      ]);
      session.close();
    },
  );

  it('only counts audio delivered to the session before an earlier transport listener stops it', async () => {
    const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
      transport: 'websocket',
    });
    let received = 0;
    session.transport.on('audio', () => {
      if (++received === 2) session.interrupt();
    });
    const audio = vi.fn();
    session.on('audio', audio);
    await connectForPlayback(session);
    emitServerEvent('response.created', { response: { id: 'a' } });
    emitAudioDelta('a', 'first');
    await vi.advanceTimersByTimeAsync(250);
    emitAudioDelta('a', 'first');
    expect(audio).toHaveBeenCalledOnce();
    expect(sentPayloads().at(-1)).toMatchObject({
      type: 'conversation.item.truncate',
      item_id: 'first',
      audio_end_ms: 200,
    });
    session.close();
  });

  it('silences the sole remaining response before audio after another turn finishes', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const audio: string[] = [];
    ws.on('audio', ({ responseId }) => audio.push(responseId));
    await connectForPlayback(ws);
    emitServerEvent('response.created', {
      response: { id: 'a', conversation_id: null },
    });
    emitServerEvent('response.created', { response: { id: 'b' } });
    emitServerEvent('response.done', { response: { id: 'b' } });
    ws.interrupt();
    emitAudioDelta('a', 'late');
    emitServerEvent('response.created', { response: { id: 'c' } });
    emitAudioDelta('c', 'next');
    expect(audio).toEqual(['c']);
    ws.close();
  });

  it('keeps playing and truncates the current response after an older audio completion', async () => {
    const transport = new OpenAIRealtimeWebSocket();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
      transport,
    });
    const playback: string[] = [];
    const done = vi.fn();
    transport.on('audio_done', done);
    session.on('audio_start', () => playback.push('start'));
    session.on('audio', ({ responseId }) => playback.push(responseId));
    session.on('audio_stopped', () => playback.push('stopped'));
    await connectForPlayback(session);

    emitServerEvent('response.created', {
      response: { id: 'a', conversation_id: null },
    });
    session.interrupt();
    emitServerEvent('response.created', { response: { id: 'b' } });
    emitAudioDelta('b', 'second');
    emitAudioDelta('a', 'late');
    emitAudioDone('a', 'late');
    emitAudioDelta('b', 'second');
    // Both received buffers have elapsed, but B is still generating.
    await vi.advanceTimersByTimeAsync(450);
    session.interrupt();
    expect(done).toHaveBeenCalledOnce();
    expect.soft(playback).toEqual(['start', 'b', 'b']);
    expect(sentPayloads().at(-1)).toEqual({
      type: 'conversation.item.truncate',
      item_id: 'second',
      content_index: 0,
      audio_end_ms: 400,
    });
    session.close();
  });

  it.each(['none', 'before cancel', 'during cancel'])(
    'checks for unheard audio when cancellation completes generation (late frame: %s)',
    async (lateFrame) => {
      const ws = new OpenAIRealtimeWebSocket();
      await connectForPlayback(ws);
      emitServerEvent('response.created', { response: { id: 'a' } });
      emitAudioDelta('a', 'first');
      await vi.advanceTimersByTimeAsync(250);
      const extraAudio = vi.fn();
      ws.on('audio', extraAudio);
      lastFakeSocket.sendHook = () => {
        lastFakeSocket.sendHook = undefined;
        if (lateFrame === 'during cancel') emitAudioDelta('a', 'first');
        emitAudioDone('a', 'first');
      };
      if (lateFrame === 'before cancel') {
        ws.once('response.output_audio.delta', () => ws.interrupt());
        emitAudioDelta('a', 'first');
      } else {
        ws.interrupt();
      }
      expect(extraAudio).not.toHaveBeenCalled();
      if (lateFrame !== 'none') {
        expect(sentPayloads().at(-1)).toMatchObject({
          type: 'conversation.item.truncate',
          item_id: 'first',
          audio_end_ms: 200,
        });
      } else {
        expect(sentPayloads()).toEqual([{ type: 'response.cancel' }]);
      }
      ws.close();
    },
  );

  it('completes the audio an adapter forwarded when it discards a late frame', async () => {
    // Like Twilio, this adapter decides which frames reach the session.
    class FilteringTransport extends OpenAIRealtimeWebSocket {
      protected override _onAudio(event: TransportLayerAudio) {
        if (event.responseId !== 'a') super._onAudio(event);
      }
    }
    const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
      transport: new FilteringTransport(),
    });
    const playback: string[] = [];
    session.on('audio_start', () => playback.push('start'));
    session.on('audio', ({ responseId }) => playback.push(responseId));
    session.on('audio_stopped', () => playback.push('stopped'));
    await connectForPlayback(session);
    emitServerEvent('response.created', {
      response: { id: 'b', conversation_id: null },
    });
    emitAudioDelta('b', 'second');
    emitServerEvent('response.created', { response: { id: 'a' } });
    emitAudioDelta('a', 'late');
    emitAudioDone('a', 'late');
    expect(playback).toEqual(['start', 'b']);
    emitAudioDelta('b', 'second');
    emitAudioDone('b', 'second');
    expect(playback).toEqual(['start', 'b', 'b', 'stopped']);
    session.close();
  });

  it('allows a stop to be retried after a playback listener throws', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    await connectForPlayback(ws);
    emitServerEvent('response.created', { response: { id: 'a' } });
    emitAudioDelta('a', 'first');
    const error = new Error('Player failed to stop');
    ws.once('audio_interrupted', () => {
      throw error;
    });
    expect(() => ws.interrupt()).toThrow(error);
    ws.once('audio_interrupted', () => ws.interrupt());
    ws.interrupt();
    expect(
      sentPayloads().filter(
        (event: any) => event.type === 'conversation.item.truncate',
      ),
    ).toEqual([
      {
        type: 'conversation.item.truncate',
        item_id: 'first',
        content_index: 0,
        audio_end_ms: 0,
      },
    ]);
    ws.close();
  });

  it('honors a stop in a raw audio listener even if cancellation completes synchronously', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const audio = vi.fn();
    ws.on('audio', audio);
    await connectForPlayback(ws);
    emitServerEvent('response.created', { response: { id: 'a' } });
    ws.once('response.output_audio.delta', () => ws.interrupt());
    lastFakeSocket.sendHook = () => {
      lastFakeSocket.sendHook = undefined;
      emitServerEvent('response.done', {
        response: { id: 'a', status: 'cancelled' },
      });
    };
    emitAudioDelta('a', 'first');
    expect(sentPayloads().at(-1)).toEqual({ type: 'response.cancel' });
    expect(audio).not.toHaveBeenCalled();
    ws.close();
  });

  it('retires playback after a custom interruption hook returns', async () => {
    class CustomPlayer extends OpenAIRealtimeWebSocket {
      stopped: (string | undefined)[] = [];
      override _interrupt() {
        this.stopped.push(this.currentItemId);
        this.emit('audio_interrupted');
      }
    }
    const ws = new CustomPlayer();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
      transport: ws,
    });
    const playback: string[] = [];
    session.on('audio_interrupted', () => playback.push('interrupted'));
    session.on('audio', ({ responseId }) => playback.push(responseId));
    session.once('audio_start', () => session.interrupt());
    await connectForPlayback(session);
    emitServerEvent('response.created', { response: { id: 'a' } });
    emitAudioDelta('a', 'first');
    session.interrupt();
    expect(ws.stopped).toEqual(['first']);
    emitServerEvent('response.done', {
      response: { id: 'a', status: 'cancelled' },
    });
    emitServerEvent('response.created', { response: { id: 'b' } });
    emitAudioDelta('b', 'second');
    expect(playback).toEqual(['interrupted', 'b']);
    session.close();
  });

  it('keeps new playback intact when an interruption listener advances the turn', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const audio: string[] = [];
    ws.on('audio', ({ responseId }) => audio.push(responseId));
    await connectForPlayback(ws);
    emitServerEvent('response.created', { response: { id: 'a' } });
    emitAudioDelta('a', 'first');
    ws.once('audio_interrupted', () => {
      emitAudioDelta('a', 'late');
      emitServerEvent('response.done', {
        response: { id: 'a', status: 'cancelled' },
      });
      emitServerEvent('response.created', { response: { id: 'b' } });
      emitAudioDelta('b', 'second');
    });

    ws.interrupt();
    await vi.advanceTimersByTimeAsync(50);
    ws.interrupt();
    expect(audio).toEqual(['a', 'b']);
    expect(sentPayloads()).toEqual([
      { type: 'response.cancel' },
      {
        type: 'conversation.item.truncate',
        item_id: 'first',
        content_index: 0,
        audio_end_ms: 0,
      },
      { type: 'response.cancel' },
      {
        type: 'conversation.item.truncate',
        item_id: 'second',
        content_index: 0,
        audio_end_ms: 50,
      },
    ]);
    ws.close();
  });

  it('scopes a stop at agent_start to the interrupted response and socket', async () => {
    const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
      transport: 'websocket',
    });
    const audio: string[] = [];
    session.on('audio', ({ responseId }) => audio.push(responseId));
    session.once('agent_start', () => session.interrupt());
    await connectForPlayback(session);
    const oldSocket = lastFakeSocket;
    emitServerEvent('response.created', { response: { id: 'a' } });
    emitAudioDelta('a', 'late');
    expect(audio).toEqual([]);
    expect(sentPayloads()).toEqual([{ type: 'response.cancel' }]);

    // An independent response can finish before the interrupted response.
    emitServerEvent('response.created', {
      response: { id: 'other', conversation_id: null },
    });
    emitAudioDelta('other', 'other-item');
    session.interrupt();
    emitAudioDelta('other', 'other-late');
    emitServerEvent('response.done', { response: { id: 'other' } });
    emitAudioDelta('a', 'still-late');
    expect(audio).toEqual(['other']);

    session.close();
    await connectForPlayback(session);
    emitServerEvent('response.created', { response: { id: 'a' } });
    oldSocket.emit('message', {
      data: JSON.stringify({ type: 'response.done', response: { id: 'a' } }),
    });
    oldSocket.emit('close', {});
    emitAudioDelta('a', 'fresh');
    expect(audio).toEqual(['other', 'a']);
    session.once('audio_interrupted', () => session.close());
    expect(() => session.interrupt()).not.toThrow();
    expect(sentPayloads().at(-1)).toEqual({ type: 'response.cancel' });
  });

  it('allows first audio after speech detection with interrupt_response disabled', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const audio = vi.fn();
    ws.on('audio', audio);
    await connectForPlayback(ws);
    emitServerEvent('session.updated', {
      session: {
        audio: {
          input: {
            turn_detection: { type: 'server_vad', interrupt_response: false },
          },
        },
      },
    });
    emitServerEvent('response.created', { response: { id: 'a' } });
    emitServerEvent('input_audio_buffer.speech_started', {
      item_id: 'input',
      audio_start_ms: 0,
    });
    emitAudioDelta('a', 'first');
    expect(audio).toHaveBeenCalledOnce();
    ws.close();
  });

  it('keeps the voice guardrail follow-up pending when parallel text ends last', async () => {
    // The socket exposes the gap between sending a create and receiving its acknowledgement.
    const check = createDeferred<boolean>();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'Agent' }), {
      transport: 'websocket',
      outputGuardrails: [
        {
          name: 'policy',
          execute: async ({ agentOutput }) => ({
            tripwireTriggered:
              agentOutput === 'blocked' && (await check.promise),
            outputInfo: null,
          }),
        },
      ],
      outputGuardrailSettings: { debounceTextLength: 1 },
    });
    await connectForPlayback(session);
    const text = {
      id: 'text',
      conversation_id: null,
      output_modalities: ['text'],
    };
    emitServerEvent('response.created', { response: { id: 'voice' } });
    emitAudioDelta('voice', 'spoken');
    emitServerEvent('response.output_audio_transcript.delta', {
      response_id: 'voice',
      item_id: 'spoken',
      delta: 'blocked',
    });
    emitServerEvent('response.created', { response: text });
    emitServerEvent('response.done', { response: { id: 'voice' } });
    emitServerEvent('response.output_text.delta', {
      response_id: 'text',
      item_id: 'item',
      delta: 'safe',
    });
    check.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentPayloads().map((event: any) => event.type)).toEqual([
      'conversation.item.truncate',
      'conversation.item.create',
      'response.create',
    ]);
    emitServerEvent('response.done', { response: text });
    session.sendMessage('next');
    const creates = () =>
      sentPayloads().filter((event: any) => event.type === 'response.create');
    await vi.advanceTimersByTimeAsync(0);
    expect(creates()).toHaveLength(1);
    emitServerEvent('response.created', { response: { id: 'follow-up' } });
    emitServerEvent('response.done', { response: { id: 'follow-up' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(creates()).toHaveLength(2);
    session.close();
  });

  it('keeps default cancellation independent of an out-of-band response', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    await connectForPlayback(ws);
    emitServerEvent('response.created', { response: { id: 'voice' } });
    const other = { id: 'other', conversation_id: null };
    emitServerEvent('response.created', { response: other });
    ws.sendEvent({ type: 'response.cancel', response_id: other.id });
    emitServerEvent('response.done', { response: other });
    ws.interrupt();
    expect(sentPayloads()).toEqual([
      { type: 'response.cancel', response_id: other.id },
      { type: 'response.cancel' },
    ]);
    ws.close();
  });

  it('does not cancel twice when a parallel response starts during interruption', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    await connectForPlayback(ws);
    emitServerEvent('response.created', { response: { id: 'voice' } });
    ws.interrupt();
    emitServerEvent('response.created', {
      response: { id: 'other', conversation_id: null },
    });
    ws.interrupt();
    expect(sentPayloads()).toEqual([{ type: 'response.cancel' }]);
    ws.close();
  });

  it('defers follow-up response.create until response.done after interrupt', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: 'r1',
        response: {},
      }),
    });
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.output_audio.delta',
        event_id: 'a1',
        item_id: 'item-1',
        content_index: 0,
        delta: 'AA==',
        output_index: 0,
        response_id: 'resp-1',
      }),
    });

    lastFakeSocket!.sent.length = 0;
    ws.interrupt();
    ws.sendMessage('blocked', {});
    await vi.runAllTimersAsync();

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'response.cancel',
      'conversation.item.truncate',
      'conversation.item.create',
    ]);

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.done',
        event_id: 'r1_done',
        response: {},
      }),
    });
    await vi.runAllTimersAsync();

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'response.cancel',
      'conversation.item.truncate',
      'conversation.item.create',
      'response.create',
    ]);
  });

  it.each(['response.created', 'response.done'])(
    'retires coalesced session requests after %s without closing',
    async (acceptanceEvent) => {
      const ws = new OpenAIRealtimeWebSocket();
      const session = new RealtimeSession(new RealtimeAgent({ name: 'test' }), {
        transport: ws,
      });
      const connecting = ws.connect({ apiKey: 'ek_test', model: 'm' });
      await vi.runAllTimersAsync();
      await connecting;

      const emitResponse = (type: string) => {
        lastFakeSocket!.emit('message', {
          data: JSON.stringify({ type, event_id: type, response: {} }),
        });
      };

      try {
        emitResponse('response.created');
        // Observe the resolver set during one synchronous queued send, without
        // adding production diagnostics or changing the sequencer's state.
        const add = Set.prototype.add;
        const registrations: Set<unknown>[] = [];
        try {
          Set.prototype.add = function (value) {
            if (typeof value === 'function') {
              registrations.push(this);
            }
            return add.call(this, value);
          };
          session.sendMessage('first');
        } finally {
          Set.prototype.add = add;
        }
        expect(registrations).toHaveLength(1);
        const waiters = registrations[0];

        for (let round = 0; round < 3; round++) {
          if (round > 0) {
            emitResponse('response.created');
            session.sendMessage('first');
          }
          await vi.runAllTimersAsync();
          session.sendMessage('second');
          await vi.runAllTimersAsync();
          session.sendMessage('third');
          await vi.runAllTimersAsync();
          expect(waiters.size).toBe(3);

          lastFakeSocket!.sent.length = 0;
          emitResponse('response.done');
          await vi.runAllTimersAsync();
          expect(sentPayloads()).toEqual([
            { type: 'response.create', event_id: expect.any(String) },
          ]);

          emitResponse(acceptanceEvent);
          await vi.runAllTimersAsync();
          expect(waiters.size).toBe(0);
          emitResponse('response.done');
          await vi.runAllTimersAsync();
          expect(waiters.size).toBe(0);
          expect(ws.status).toBe('connected');
          expect(sentPayloads()).toHaveLength(1);
        }
      } finally {
        session.close();
      }
    },
  );

  it('sends automatic response.create synchronously before later same-tick events', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    lastFakeSocket!.sent.length = 0;
    ws.sendMessage('first', {});
    ws.sendMessage('second', {});

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'conversation.item.create',
      'response.create',
      'conversation.item.create',
    ]);
  });

  it('sends manual response.create synchronously before later same-tick events', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    lastFakeSocket!.sent.length = 0;
    ws.sendEvent({ type: 'response.create' } as any);
    ws.sendEvent({
      type: 'input_audio_buffer.append',
      audio: 'AA==',
    } as any);

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'response.create',
      'input_audio_buffer.append',
    ]);
  });

  it('queues manual response.create until the previous turn is done', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: 'r1',
        response: {},
      }),
    });

    lastFakeSocket!.sent.length = 0;
    ws.sendEvent({
      type: 'response.create',
      response: { instructions: 'Say hello.' },
    } as any);
    await vi.runAllTimersAsync();

    expect(sentPayloads()).toEqual([]);

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.done',
        event_id: 'r1_done',
        response: {},
      }),
    });
    await vi.runAllTimersAsync();

    expect(sentPayloads()).toEqual([
      {
        type: 'response.create',
        event_id: expect.any(String),
        response: { instructions: 'Say hello.' },
      },
    ]);
  });

  it('releases queued response.create when the server rejects the pending one', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    ws.on('error', () => {});
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: 'r1',
        response: {},
      }),
    });

    lastFakeSocket!.sent.length = 0;
    ws.sendMessage('first', {});
    await vi.runAllTimersAsync();

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'conversation.item.create',
    ]);

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.done',
        event_id: 'r1_done',
        response: {},
      }),
    });
    await vi.runAllTimersAsync();

    const firstResponseCreate = sentPayloads().find(
      (payload: any) => payload.type === 'response.create',
    );
    expect(firstResponseCreate?.event_id).toEqual(expect.any(String));

    ws.sendMessage('second', {});
    await vi.runAllTimersAsync();

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'conversation.item.create',
      'response.create',
      'conversation.item.create',
    ]);

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'error',
        event_id: 'err-1',
        error: {
          code: 'bad_response_create',
          message: 'bad response.create',
          event_id: firstResponseCreate.event_id,
        },
      }),
    });
    await vi.runAllTimersAsync();

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'conversation.item.create',
      'response.create',
      'conversation.item.create',
      'response.create',
    ]);
  });

  it('keeps queued requestResponse overrides distinct from automatic follow-ups', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: 'r1',
        response: {},
      }),
    });

    lastFakeSocket!.sent.length = 0;
    ws.sendMessage('auto', {});
    ws.requestResponse({ instructions: 'Use the override.' });
    await vi.runAllTimersAsync();

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'conversation.item.create',
    ]);

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.done',
        event_id: 'r1_done',
        response: {},
      }),
    });
    await vi.runAllTimersAsync();

    expect(
      sentPayloads().filter(
        (payload: any) => payload.type === 'response.create',
      ),
    ).toEqual([
      {
        type: 'response.create',
        event_id: expect.any(String),
      },
    ]);

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: 'r2',
        response: {},
      }),
    });
    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.done',
        event_id: 'r2_done',
        response: {},
      }),
    });
    await vi.runAllTimersAsync();

    expect(
      sentPayloads().filter(
        (payload: any) => payload.type === 'response.create',
      ),
    ).toEqual([
      {
        type: 'response.create',
        event_id: expect.any(String),
      },
      {
        type: 'response.create',
        event_id: expect.any(String),
        response: { instructions: 'Use the override.' },
      },
    ]);
  });

  it('retries later coalesced auto response.create requests after a failure', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    ws.on('error', () => {});
    const p = ws.connect({ apiKey: 'ek', model: 'm' });
    await vi.runAllTimersAsync();
    await p;

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: 'r1',
        response: {},
      }),
    });

    lastFakeSocket!.sent.length = 0;
    ws.sendMessage('first', {});
    ws.sendMessage('second', {});
    ws.sendMessage('third', {});
    await vi.runAllTimersAsync();

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'conversation.item.create',
      'conversation.item.create',
      'conversation.item.create',
    ]);

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'response.done',
        event_id: 'r1_done',
        response: {},
      }),
    });
    await vi.runAllTimersAsync();

    const firstResponseCreate = sentPayloads().find(
      (payload: any) => payload.type === 'response.create',
    );
    expect(firstResponseCreate?.event_id).toEqual(expect.any(String));
    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'conversation.item.create',
      'conversation.item.create',
      'conversation.item.create',
      'response.create',
    ]);

    lastFakeSocket!.emit('message', {
      data: JSON.stringify({
        type: 'error',
        event_id: 'err-coalesced',
        error: {
          code: 'bad_response_create',
          message: 'bad response.create',
          event_id: firstResponseCreate.event_id,
        },
      }),
    });
    await vi.runAllTimersAsync();

    expect(sentPayloads().map((payload: any) => payload.type)).toEqual([
      'conversation.item.create',
      'conversation.item.create',
      'conversation.item.create',
      'response.create',
      'response.create',
    ]);
  });

  it('connects using callId when provided', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const p = ws.connect({ apiKey: 'ek_test', callId: 'call_abc' });
    await vi.runAllTimersAsync();
    await p;
    expect(lastFakeSocket!.url).toBe(
      'wss://api.openai.com/v1/realtime?call_id=call_abc',
    );
    ws.close();
  });

  it('updates cached URL when callId changes', async () => {
    const ws = new OpenAIRealtimeWebSocket();
    const first = ws.connect({ apiKey: 'ek_test', callId: 'call_one' });
    await vi.runAllTimersAsync();
    await first;
    expect(lastFakeSocket!.url).toBe(
      'wss://api.openai.com/v1/realtime?call_id=call_one',
    );
    ws.close();

    const second = ws.connect({ apiKey: 'ek_test', callId: 'call_two' });
    await vi.runAllTimersAsync();
    await second;
    expect(lastFakeSocket!.url).toBe(
      'wss://api.openai.com/v1/realtime?call_id=call_two',
    );
    ws.close();
  });

  it('OpenAIRealtimeSIP requires callId', async () => {
    const sip = new OpenAIRealtimeSIP();
    await expect(sip.connect({ apiKey: 'ek_test' } as any)).rejects.toThrow(
      'callId',
    );

    const p = sip.connect({ apiKey: 'ek_test', callId: 'call_xyz' });
    await vi.runAllTimersAsync();
    await p;
    expect(lastFakeSocket!.url).toBe(
      'wss://api.openai.com/v1/realtime?call_id=call_xyz',
    );
    sip.close();
  });

  it('OpenAIRealtimeSIP buildInitialConfig returns realtime payload seeded from agent', async () => {
    const agent = new RealtimeAgent({
      name: 'sip-agent',
      handoffs: [],
      instructions: 'Respond politely.',
    });
    const payload = await OpenAIRealtimeSIP.buildInitialConfig(
      agent,
      {
        model: 'gpt-realtime-1.5',
        config: { audio: { output: { speed: 1.5 } } },
      },
      { audio: { output: { speed: 2 } } },
    );
    expect(payload.type).toBe('realtime');
    expect(payload.model).toBe('gpt-realtime-1.5');
    expect(payload.instructions).toBe('Respond politely.');
    expect(payload.audio?.output?.speed).toBe(2);
  });

  it('OpenAIRealtimeSIP sendAudio throws', () => {
    const sip = new OpenAIRealtimeSIP();
    expect(() => sip.sendAudio(new ArrayBuffer(1))).toThrow(
      'OpenAIRealtimeSIP does not support sending audio buffers',
    );
  });
});
