import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import logger from '../src/logger';
import { RealtimeAgent } from '../src/realtimeAgent';
import { RealtimeSession } from '../src/realtimeSession';
import { OpenAIRealtimeWebRTC } from '../src/openaiRealtimeWebRtc';

class FakeRTCDataChannel extends EventTarget {
  sent: string[] = [];
  readyState = 'open';
  emitCloseOnClose = true;
  send(data: string) {
    this.sent.push(data);
    // Simulate server acking session.update with session.updated
    const parsed = JSON.parse(data);
    if (parsed.type === 'session.update') {
      setTimeout(() => {
        this.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ type: 'session.updated', session: {} }),
          }),
        );
      }, 0);
    }
  }
  close() {
    this.readyState = 'closed';
    if (this.emitCloseOnClose) {
      this.dispatchEvent(new Event('close'));
    }
  }
}

let lastChannel: FakeRTCDataChannel | null = null;

function waitForAsyncResponseCreate() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class FakeRTCPeerConnection extends EventTarget {
  ontrack: ((ev: any) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  connectionState = 'new';

  constructor() {
    super();
    this.addEventListener('track', (event) => this.ontrack?.(event));
  }

  createDataChannel(_name: string) {
    const dataChannel = new FakeRTCDataChannel();
    lastChannel = dataChannel;
    // simulate async open event
    setTimeout(() => {
      this._simulateStateChange('connected');
      dataChannel.dispatchEvent(new Event('open'));
    }, 0);
    return dataChannel as unknown as RTCDataChannel;
  }
  addTrack() {}
  async createOffer() {
    this._simulateStateChange('connecting');
    return { sdp: 'offer', type: 'offer' };
  }
  async setLocalDescription(_desc: any) {}
  async setRemoteDescription(_desc: any) {}
  close() {
    this._simulateStateChange('closed');
  }
  getSenders() {
    return [] as any;
  }

  _simulateStateChange(
    state:
      'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed',
  ) {
    if (this.connectionState === state) return;
    this.connectionState = state;
    setTimeout(() => {
      if (this.onconnectionstatechange) {
        this.onconnectionstatechange();
      }
    }, 0);
  }
}

describe('OpenAIRealtimeWebRTC.interrupt', () => {
  const originals: Record<string, any> = {};

  beforeEach(() => {
    originals.RTCPeerConnection = (global as any).RTCPeerConnection;
    originals.navigator = (global as any).navigator;
    originals.document = (global as any).document;
    originals.fetch = (global as any).fetch;

    (global as any).RTCPeerConnection = FakeRTCPeerConnection as any;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia: async () => ({
            getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: { createElement: () => ({ autoplay: true }) },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => ({
        ok: true,
        status: 200,
        text: async () => 'answer',
        headers: {
          get: (headerKey: string) => {
            if (headerKey === 'Location') {
              return 'https://api.openai.com/v1/calls/rtc_u1_1234567890';
            }
            return null;
          },
        },
      }),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    (global as any).RTCPeerConnection = originals.RTCPeerConnection;
    Object.defineProperty(globalThis, 'navigator', {
      value: originals.navigator,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: originals.document,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: originals.fetch,
      configurable: true,
      writable: true,
    });
    lastChannel = null;
  });

  it('disconnects when the established data channel closes and can reconnect', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    const disconnected = vi.fn();
    rtc.on('disconnected', disconnected);
    await rtc.connect({ apiKey: 'ek_test' });
    const previous = lastChannel as FakeRTCDataChannel;
    previous.close();
    expect(rtc.status).toBe('disconnected');
    expect(disconnected).toHaveBeenCalledOnce();

    await rtc.connect({ apiKey: 'ek_test' });
    expect(lastChannel).not.toBe(previous);
    previous.dispatchEvent(new Event('close'));
    rtc.sendEvent({ type: 'input_audio_buffer.clear' });
    expect(JSON.parse(lastChannel!.sent.at(-1)!)).toEqual({
      type: 'input_audio_buffer.clear',
    });
    expect(disconnected).toHaveBeenCalledOnce();
    rtc.close();
  });

  it('sends response.cancel when interrupting during a response', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    await rtc.connect({ apiKey: 'ek_test' });

    // ensure channel exists
    const channel = lastChannel as FakeRTCDataChannel;
    const event = new MessageEvent('message', {
      data: JSON.stringify({
        type: 'response.created',
        event_id: '1',
        response: {},
      }),
    });
    channel.dispatchEvent(event);

    rtc.interrupt();

    expect(channel.sent.length).toBe(3);
    expect(JSON.parse(channel.sent[0]).type).toBe('session.update');
    expect(JSON.parse(channel.sent[1])).toEqual({ type: 'response.cancel' });
    expect(JSON.parse(channel.sent[2])).toEqual({
      type: 'output_audio_buffer.clear',
    });
  });

  it('keeps voice cancellation and follow-up ordering after a parallel text guardrail trips', async () => {
    // Only a data channel exposes which cancellations reach the wire and when the queue drains.
    const session = new RealtimeSession(new RealtimeAgent({ name: 'Agent' }), {
      transport: new OpenAIRealtimeWebRTC(),
      outputGuardrails: [
        {
          name: 'policy',
          execute: async ({ agentOutput }) => ({
            tripwireTriggered: agentOutput === 'blocked',
            outputInfo: null,
          }),
        },
      ],
      outputGuardrailSettings: { debounceTextLength: 1 },
    });
    await session.connect({ apiKey: 'ek_test' });
    const channel = lastChannel!;
    channel.sent.length = 0;
    const emit = (event: object) =>
      channel.dispatchEvent(
        new MessageEvent('message', { data: JSON.stringify(event) }),
      );
    const sent = () => channel.sent.map((data) => JSON.parse(data));
    const voice = { id: 'voice' };
    const text = {
      id: 'text',
      conversation_id: null,
      output_modalities: ['text'],
    };
    emit({ type: 'response.created', response: voice });
    emit({ type: 'response.created', response: text });
    emit({
      type: 'response.output_text.delta',
      response_id: text.id,
      item_id: 'item',
      delta: 'blocked',
    });
    await waitForAsyncResponseCreate();
    session.interrupt();
    expect(sent()).toEqual([
      { type: 'response.cancel', response_id: 'text' },
      { type: 'response.cancel' },
      { type: 'output_audio_buffer.clear' },
    ]);
    session.sendMessage('next');
    emit({ type: 'response.done', response: text });
    await waitForAsyncResponseCreate();
    expect(sent().map((event) => event.type)).toEqual([
      'response.cancel',
      'response.cancel',
      'output_audio_buffer.clear',
      'conversation.item.create',
    ]);
    emit({ type: 'response.done', response: voice });
    await waitForAsyncResponseCreate();
    expect(sent().slice(4)).toEqual([
      expect.objectContaining({ type: 'response.create' }),
    ]);
    session.close();
  });

  it('cancels the response once when agent_start interrupts synchronously', async () => {
    const session = new RealtimeSession(new RealtimeAgent({ name: 'Agent' }), {
      transport: new OpenAIRealtimeWebRTC(),
    });
    session.on('agent_start', () => session.interrupt());
    await session.connect({ apiKey: 'ek_test' });

    // Observe the WebRTC messages sent during synchronous session event delivery.
    const channel = lastChannel as FakeRTCDataChannel;
    channel.sent.length = 0;
    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.created',
          event_id: 'created',
          response: { id: 'resp_1', status: 'in_progress', output: [] },
        }),
      }),
    );

    expect(channel.sent.map((data) => JSON.parse(data))).toEqual([
      { type: 'response.cancel' },
      { type: 'output_audio_buffer.clear' },
    ]);

    channel.sent.length = 0;
    session.interrupt();
    expect(channel.sent.map((data) => JSON.parse(data))).toEqual([
      { type: 'output_audio_buffer.clear' },
    ]);
    session.close();
  });

  it('preserves known server payloads on wildcard events', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    await rtc.connect({ apiKey: 'ek_test' });
    const events: any[] = [];
    rtc.on('*', (event) => events.push(event));
    const payload = {
      type: 'conversation.created',
      event_id: 'evt_known',
      conversation: {
        id: 'conv_1',
        provider_nested: { value: true },
      },
      provider_top_level: 123,
    };

    const channel = lastChannel as FakeRTCDataChannel;
    channel.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify(payload) }),
    );

    expect(events).toEqual([payload]);
  });

  it('rejects with the provider error message when /realtime/calls fails', async () => {
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => ({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        text: async () =>
          JSON.stringify({
            error: {
              message: 'You exceeded your current quota.',
              type: 'insufficient_quota',
              code: 'insufficient_quota',
            },
          }),
        headers: { get: () => null },
      }),
      configurable: true,
      writable: true,
    });

    const rtc = new OpenAIRealtimeWebRTC();
    rtc.on('error', () => {});
    await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toThrow(
      'Realtime call request failed with status 429: You exceeded your current quota.',
    );
  });

  it('stops sending response.cancel once audio playback is done', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    await rtc.connect({ apiKey: 'ek_test' });

    const channel = lastChannel as FakeRTCDataChannel;
    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.created',
          event_id: 'rc-1',
          response: {},
        }),
      }),
    );

    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.output_audio.done',
          event_id: 'rc-done-1',
          item_id: 'item-1',
          content_index: 0,
          output_index: 0,
          response_id: 'resp-1',
        }),
      }),
    );

    channel.sent.length = 0;
    rtc.interrupt();

    expect(channel.sent).toHaveLength(1);
    expect(JSON.parse(channel.sent[0])).toEqual({
      type: 'output_audio_buffer.clear',
    });
  });

  it('defers follow-up response.create until response.done after interrupt', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    await rtc.connect({ apiKey: 'ek_test' });

    const channel = lastChannel as FakeRTCDataChannel;
    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.created',
          event_id: 'r1',
          response: {},
        }),
      }),
    );

    channel.sent.length = 0;
    rtc.interrupt();
    rtc.sendMessage('blocked', {});
    await waitForAsyncResponseCreate();

    expect(channel.sent.map((payload) => JSON.parse(payload).type)).toEqual([
      'response.cancel',
      'output_audio_buffer.clear',
      'conversation.item.create',
    ]);

    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.done',
          event_id: 'r1_done',
          response: {},
        }),
      }),
    );
    await waitForAsyncResponseCreate();

    expect(channel.sent.map((payload) => JSON.parse(payload).type)).toEqual([
      'response.cancel',
      'output_audio_buffer.clear',
      'conversation.item.create',
      'response.create',
    ]);
  });

  it('keeps queued requestResponse overrides distinct from automatic follow-ups', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    await rtc.connect({ apiKey: 'ek_test' });

    const channel = lastChannel as FakeRTCDataChannel;
    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.created',
          event_id: 'r1',
          response: {},
        }),
      }),
    );

    channel.sent.length = 0;
    rtc.sendMessage('auto', {});
    rtc.requestResponse({ instructions: 'Use the override.' });
    await waitForAsyncResponseCreate();

    expect(channel.sent.map((payload) => JSON.parse(payload).type)).toEqual([
      'conversation.item.create',
    ]);

    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.done',
          event_id: 'r1_done',
          response: {},
        }),
      }),
    );
    await waitForAsyncResponseCreate();

    expect(
      channel.sent.filter(
        (payload) => JSON.parse(payload).type === 'response.create',
      ),
    ).toHaveLength(1);
    expect(JSON.parse(channel.sent[channel.sent.length - 1])).toMatchObject({
      type: 'response.create',
    });

    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.created',
          event_id: 'r2',
          response: {},
        }),
      }),
    );
    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.done',
          event_id: 'r2_done',
          response: {},
        }),
      }),
    );
    await waitForAsyncResponseCreate();

    const responseCreates = channel.sent
      .map((payload) => JSON.parse(payload))
      .filter((payload) => payload.type === 'response.create');
    expect(responseCreates).toEqual([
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

  it('does not treat response.output_audio.done as response.done for sequencing', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    await rtc.connect({ apiKey: 'ek_test' });

    const channel = lastChannel as FakeRTCDataChannel;
    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.created',
          event_id: 'r1',
          response: {},
        }),
      }),
    );

    channel.sent.length = 0;
    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.output_audio.done',
          event_id: 'r1_audio_done',
          item_id: 'item-1',
          content_index: 0,
          output_index: 0,
          response_id: 'resp-1',
        }),
      }),
    );

    rtc.requestResponse();
    await waitForAsyncResponseCreate();

    expect(channel.sent).toEqual([]);

    channel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'response.done',
          event_id: 'r1_done',
          response: {},
        }),
      }),
    );
    await waitForAsyncResponseCreate();

    expect(channel.sent).toHaveLength(1);
    expect(JSON.parse(channel.sent[0])).toMatchObject({
      type: 'response.create',
    });
  });

  it('keeps the first connect model when WebRTC joins a pending connection', async () => {
    const transport = new OpenAIRealtimeWebRTC();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'A' }), {
      transport,
      model: 'gpt-realtime',
    });
    const key = createDeferred<string>();
    const connect = vi.spyOn(transport, 'connect');
    const first = session.connect({
      apiKey: () => key.promise,
      model: 'gpt-realtime-mini',
    });
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    const second = session.connect({ apiKey: 'ek_second' });
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    key.resolve('ek_first');
    await Promise.all([first, second]);

    const channel = lastChannel as FakeRTCDataChannel;
    const expected = {
      type: 'session.update',
      session: { model: 'gpt-realtime-mini' },
    };
    expect(JSON.parse(channel.sent[0])).toMatchObject(expected);
    await session.updateAgent(new RealtimeAgent({ name: 'B' }));
    expect(JSON.parse(channel.sent.at(-1)!)).toMatchObject(expected);
    session.close();
  });

  it('updates currentModel on connect', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    await rtc.connect({ apiKey: 'ek_test', model: 'rtc-model' });
    expect(rtc.currentModel).toBe('rtc-model');
  });

  it('coalesces overlapping connect calls before API key resolution', async () => {
    const apiKey = createDeferred<string>();
    const firstApiKey = vi.fn(() => apiKey.promise);
    const secondApiKey = vi.fn(async () => 'ek_second');
    let peerConnectionCount = 0;

    class CountingPeerConnection extends FakeRTCPeerConnection {
      constructor() {
        super();
        peerConnectionCount += 1;
      }
    }

    (global as any).RTCPeerConnection = CountingPeerConnection as any;
    const rtc = new OpenAIRealtimeWebRTC();
    const firstConnect = rtc.connect({
      apiKey: firstApiKey,
      model: 'first-model',
    });
    const overlappingConnect = rtc.connect({
      apiKey: secondApiKey,
      model: 'second-model',
    });

    expect(firstApiKey).toHaveBeenCalledOnce();
    expect(secondApiKey).not.toHaveBeenCalled();

    apiKey.resolve('ek_first');
    await Promise.all([firstConnect, overlappingConnect]);

    expect(peerConnectionCount).toBe(1);
    expect(rtc.currentModel).toBe('first-model');
    expect(rtc.status).toBe('connected');
  });

  it('rejects close while API key resolution is pending', async () => {
    const apiKey = createDeferred<string>();
    let peerConnectionCount = 0;

    class CountingPeerConnection extends FakeRTCPeerConnection {
      constructor() {
        super();
        peerConnectionCount += 1;
      }
    }

    (global as any).RTCPeerConnection = CountingPeerConnection as any;
    const rtc = new OpenAIRealtimeWebRTC();
    const connectPromise = rtc.connect({
      apiKey: () => apiKey.promise,
      model: 'failed-model',
    });
    const rejection = expect(connectPromise).rejects.toThrow(
      'Connection closed before setup completed',
    );

    rtc.close();

    await rejection;
    const retry = rtc.connect({ apiKey: 'ek_retry' });
    apiKey.resolve('ek_late');
    await retry;

    expect(peerConnectionCount).toBe(1);
    expect(rtc.status).toBe('connected');
  });

  it('rejects initial session config send failures and retries', async () => {
    const setupError = new Error('initial session config send failed');
    let instanceCount = 0;
    let failedChannel: FakeRTCDataChannel | undefined;

    class ThrowingSendPeerConnection extends FakeRTCPeerConnection {
      override createDataChannel(_name: string) {
        const dataChannel = new FakeRTCDataChannel();
        lastChannel = dataChannel;
        instanceCount += 1;
        if (instanceCount === 1) {
          failedChannel = dataChannel;
          dataChannel.send = () => {
            throw setupError;
          };
        }
        setTimeout(() => {
          this._simulateStateChange('connected');
          dataChannel.dispatchEvent(new Event('open'));
        }, 0);
        return dataChannel as unknown as RTCDataChannel;
      }
    }

    (global as any).RTCPeerConnection = ThrowingSendPeerConnection as any;
    const rtc = new OpenAIRealtimeWebRTC();
    const previousModel = rtc.currentModel;
    let modelBeforeRetry: string | undefined;
    let retry: Promise<void> | undefined;
    rtc.on('connection_change', (status) => {
      if (status === 'disconnected' && !retry) {
        modelBeforeRetry = rtc.currentModel;
        retry = rtc.connect({ apiKey: 'ek_retry' });
      }
    });

    await expect(
      rtc.connect({ apiKey: 'ek_test', model: 'failed-model' }),
    ).rejects.toBe(setupError);
    expect(failedChannel?.readyState).toBe('closed');
    await retry;
    expect(instanceCount).toBe(2);
    expect(modelBeforeRetry).toBe(previousModel);
    expect(rtc.currentModel).toBe(previousModel);
    expect(rtc.status).toBe('connected');
  });

  it('restores the model when API key resolution fails', async () => {
    const apiKeyError = new Error('API key resolution failed');
    const rtc = new OpenAIRealtimeWebRTC();
    const previousModel = rtc.currentModel;

    await expect(
      rtc.connect({
        apiKey: async () => {
          throw apiKeyError;
        },
        model: 'failed-model',
      }),
    ).rejects.toBe(apiKeyError);

    expect(rtc.currentModel).toBe(previousModel);
    await rtc.connect({ apiKey: 'ek_retry' });
    expect(rtc.currentModel).toBe(previousModel);
  });

  it('keeps the successful model after a later transport error', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    rtc.on('error', () => {});

    await rtc.connect({ apiKey: 'ek_test', model: 'successful-model' });
    (lastChannel as FakeRTCDataChannel).dispatchEvent(new Event('error'));

    expect(rtc.status).toBe('disconnected');
    expect(rtc.currentModel).toBe('successful-model');
  });

  it('reports setup failures after transitioning to disconnected', async () => {
    const setupError = new Error('connection setup failed');
    const statuses: string[] = [];
    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: async () => {
        throw setupError;
      },
    });
    rtc.on('error', () => statuses.push(rtc.status));

    await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toBe(setupError);
    expect(statuses).toEqual(['disconnected']);
  });

  it('rejects and cleans up when a connected-state observer throws', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    const observerError = new Error('connected-state observer failed');
    let shouldThrow = true;
    rtc.on('connection_change', (status) => {
      if (status === 'connected' && shouldThrow) {
        shouldThrow = false;
        throw observerError;
      }
    });

    await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toBe(
      observerError,
    );
    expect(rtc.status).toBe('disconnected');

    await rtc.connect({ apiKey: 'ek_retry' });
    expect(rtc.status).toBe('connected');
  });

  it('rejects when a connected observer closes the active attempt', async () => {
    let peerConnectionCount = 0;
    class NonEmittingClosePeerConnection extends FakeRTCPeerConnection {
      constructor() {
        super();
        peerConnectionCount += 1;
      }

      override createDataChannel(name: string) {
        const dataChannel = super.createDataChannel(
          name,
        ) as unknown as FakeRTCDataChannel;
        if (peerConnectionCount === 1) {
          dataChannel.emitCloseOnClose = false;
        }
        return dataChannel as unknown as RTCDataChannel;
      }
    }

    (global as any).RTCPeerConnection = NonEmittingClosePeerConnection as any;
    const rtc = new OpenAIRealtimeWebRTC();
    const previousModel = rtc.currentModel;
    let shouldClose = true;
    let modelBeforeRetry: string | undefined;
    let retry: Promise<void> | undefined;
    rtc.on('connected', () => {
      if (shouldClose) {
        shouldClose = false;
        rtc.close();
      }
    });
    rtc.on('connection_change', (status) => {
      if (status === 'disconnected' && !retry) {
        modelBeforeRetry = rtc.currentModel;
        retry = rtc.connect({ apiKey: 'ek_retry' });
      }
    });

    await expect(
      rtc.connect({ apiKey: 'ek_test', model: 'failed-model' }),
    ).rejects.toThrow('closed before session config was acknowledged');
    await retry;
    expect(peerConnectionCount).toBe(2);
    expect(modelBeforeRetry).toBe(previousModel);
    expect(rtc.currentModel).toBe(previousModel);
    expect(rtc.status).toBe('connected');
  });

  it('rejects when a connecting observer closes the active attempt', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    let shouldClose = true;
    rtc.on('connection_change', (status) => {
      if (status === 'connecting' && shouldClose) {
        shouldClose = false;
        rtc.close();
      }
    });

    await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toThrow(
      'closed before setup completed',
    );
    expect(rtc.status).toBe('disconnected');

    await rtc.connect({ apiKey: 'ek_retry' });
    expect(rtc.status).toBe('connected');
  });

  it('ignores stale data channel errors after a failed connect is retried', async () => {
    let shouldFailConnection = true;
    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: async (peerConnection) => {
        if (shouldFailConnection) {
          shouldFailConnection = false;
          throw new Error('first connection failed');
        }
        return peerConnection;
      },
    });
    rtc.on('error', () => {});

    await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toThrow(
      'first connection failed',
    );
    const failedChannel = lastChannel as FakeRTCDataChannel;

    await rtc.connect({ apiKey: 'ek_test' });
    const survivingChannel = lastChannel as FakeRTCDataChannel;
    expect(rtc.status).toBe('connected');

    failedChannel.dispatchEvent(new Event('error'));

    expect(rtc.status).toBe('connected');
    expect(rtc.connectionState.dataChannel).toBe(survivingChannel);
  });

  it('does not let abandoned preparation close a retry', async () => {
    const replacement = createDeferred<RTCPeerConnection>();
    const changeStarted = createDeferred<void>();
    const lateError = new Error('abandoned preparation failed');
    let changeCalls = 0;
    let retry: Promise<void> | undefined;
    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: async (peerConnection) => {
        changeCalls += 1;
        if (changeCalls === 1) {
          changeStarted.resolve();
          return replacement.promise;
        }
        return peerConnection;
      },
    });
    rtc.on('connection_change', (status) => {
      if (status === 'disconnected' && !retry) {
        retry = rtc.connect({ apiKey: 'ek_retry' });
      }
    });

    const firstConnect = rtc.connect({ apiKey: 'ek_test' });
    const failedConnect = expect(firstConnect).rejects.toBeInstanceOf(Event);
    await changeStarted.promise;
    const failedChannel = lastChannel as FakeRTCDataChannel;
    failedChannel.dispatchEvent(new Event('error'));
    await failedConnect;

    replacement.reject(lateError);
    await Promise.resolve();
    await Promise.resolve();
    await retry;

    expect(changeCalls).toBe(2);
    expect(rtc.status).toBe('connected');
    expect(rtc.connectionState.dataChannel).not.toBe(failedChannel);
  });

  it('rejects close while peer replacement is pending', async () => {
    const replacement = createDeferred<RTCPeerConnection>();
    const changeStarted = createDeferred<void>();
    let changeCalls = 0;
    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: async (peerConnection) => {
        changeCalls += 1;
        if (changeCalls === 1) {
          changeStarted.resolve();
          return replacement.promise;
        }
        return peerConnection;
      },
    });
    const connectPromise = rtc.connect({ apiKey: 'ek_test' });
    const rejection = expect(connectPromise).rejects.toThrow(
      'Connection closed before setup completed',
    );
    await changeStarted.promise;
    const failedChannel = lastChannel as FakeRTCDataChannel;

    rtc.close();

    await rejection;
    expect(failedChannel.readyState).toBe('closed');
    const retry = rtc.connect({ apiKey: 'ek_retry' });
    replacement.resolve(
      new FakeRTCPeerConnection() as unknown as RTCPeerConnection,
    );
    await retry;

    expect(changeCalls).toBe(2);
    expect(rtc.status).toBe('connected');
  });

  it('does not close a shared peer returned by abandoned preparation', async () => {
    const firstReplacement = createDeferred<RTCPeerConnection>();
    const changeStarted = createDeferred<void>();
    const sharedPeerConnection = new FakeRTCPeerConnection();
    const closeSharedPeer = vi.spyOn(sharedPeerConnection, 'close');
    let changeCalls = 0;
    let retry: Promise<void> | undefined;
    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: async () => {
        changeCalls += 1;
        if (changeCalls === 1) {
          changeStarted.resolve();
          return firstReplacement.promise;
        }
        return sharedPeerConnection as unknown as RTCPeerConnection;
      },
    });
    rtc.on('connection_change', (status) => {
      if (status === 'disconnected' && !retry) {
        retry = rtc.connect({ apiKey: 'ek_retry' });
      }
    });

    const firstConnect = rtc.connect({ apiKey: 'ek_test' });
    const failedConnect = expect(firstConnect).rejects.toBeInstanceOf(Event);
    await changeStarted.promise;
    const failedChannel = lastChannel as FakeRTCDataChannel;
    failedChannel.dispatchEvent(new Event('error'));
    await failedConnect;
    await retry;

    firstReplacement.resolve(
      sharedPeerConnection as unknown as RTCPeerConnection,
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(changeCalls).toBe(2);
    expect(rtc.status).toBe('connected');
    expect(rtc.connectionState.peerConnection).toBe(sharedPeerConnection);
    expect(closeSharedPeer).not.toHaveBeenCalled();
  });

  it('resets state on connection failure', async () => {
    class FailingRTCPeerConnection extends FakeRTCPeerConnection {
      createDataChannel(_name: string) {
        // do not open the channel automatically
        lastChannel = new FakeRTCDataChannel();
        return lastChannel as unknown as RTCDataChannel;
      }
    }

    (global as any).RTCPeerConnection = FailingRTCPeerConnection as any;
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => {
        throw new Error('connect failed');
      },
      configurable: true,
      writable: true,
    });

    const rtc = new OpenAIRealtimeWebRTC();
    rtc.on('error', () => {});
    const events: string[] = [];
    rtc.on('connection_change', (status) => events.push(status));

    await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toThrow();
    expect(rtc.status).toBe('disconnected');
    expect(rtc.callId).toBeUndefined();
    expect(events).toEqual(['connecting', 'disconnected']);
  });

  it('closes mic on connection failure', async () => {
    const stop = vi.fn();
    class StopTrackPeerConnection extends FakeRTCPeerConnection {
      getSenders() {
        return [{ track: { stop } } as any];
      }
      createDataChannel(_name: string) {
        lastChannel = new FakeRTCDataChannel();
        return lastChannel as unknown as RTCDataChannel;
      }
    }

    (global as any).RTCPeerConnection = StopTrackPeerConnection as any;
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => {
        throw new Error('connect failed');
      },
      configurable: true,
      writable: true,
    });

    (global as any).navigator.mediaDevices.getUserMedia = async () => ({
      getAudioTracks: () => [{ enabled: true, stop }],
    });

    const rtc = new OpenAIRealtimeWebRTC();
    rtc.on('error', () => {});
    await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toThrow();

    expect(stop).toHaveBeenCalled();
    expect(rtc.status).toBe('disconnected');
    expect(rtc.callId).toBeUndefined();
  });

  it('preserves setup failure and retries when every cleanup step throws', async () => {
    const setupError = new Error('connection setup failed');
    let instanceCount = 0;
    let dataChannelCloseCalls = 0;
    let trackStopCalls = 0;
    let peerConnectionCloseCalls = 0;

    class ThrowingCleanupPeerConnection extends FakeRTCPeerConnection {
      readonly instance = ++instanceCount;

      override createDataChannel(name: string) {
        const dataChannel = super.createDataChannel(
          name,
        ) as unknown as FakeRTCDataChannel;
        if (this.instance === 1) {
          dataChannel.close = () => {
            dataChannelCloseCalls += 1;
            throw new Error('data channel close failed');
          };
        }
        return dataChannel as unknown as RTCDataChannel;
      }

      override close() {
        peerConnectionCloseCalls += 1;
        if (this.instance === 1) {
          throw new Error('peer connection close failed');
        }
        super.close();
      }
    }

    (global as any).RTCPeerConnection = ThrowingCleanupPeerConnection as any;
    (global as any).navigator.mediaDevices.getUserMedia = async () => ({
      getAudioTracks: () => [
        {
          enabled: true,
          stop: () => {
            trackStopCalls += 1;
            throw new Error('track stop failed');
          },
        },
      ],
    });
    let failSetup = true;
    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: async (peerConnection) => {
        if (failSetup) {
          failSetup = false;
          throw setupError;
        }
        return peerConnection;
      },
    });

    await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toBe(setupError);
    expect(dataChannelCloseCalls).toBe(1);
    expect(trackStopCalls).toBe(1);
    expect(peerConnectionCloseCalls).toBe(1);
    expect(rtc.status).toBe('disconnected');
    expect(rtc.callId).toBeUndefined();

    await rtc.connect({ apiKey: 'ek_test' });
    expect(rtc.status).toBe('connected');
  });

  it('sendEvent throws when not connected', () => {
    const rtc = new OpenAIRealtimeWebRTC();
    expect(() => rtc.sendEvent({ type: 'test' } as any)).toThrow();
  });

  it('allows overriding the peer connection', async () => {
    class NewPeerConnection extends FakeRTCPeerConnection {}
    const custom = new NewPeerConnection();
    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: async () => custom as any,
    });
    await rtc.connect({ apiKey: 'ek_test' });
    expect(rtc.connectionState.peerConnection).toBe(custom as any);
  });
});

describe('OpenAIRealtimeWebRTC.connectionState', () => {
  const originals: Record<string, any> = {};

  beforeEach(() => {
    originals.RTCPeerConnection = (global as any).RTCPeerConnection;
    originals.navigator = (global as any).navigator;
    originals.document = (global as any).document;
    originals.fetch = (global as any).fetch;

    (global as any).RTCPeerConnection = FakeRTCPeerConnection as any;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia: async () => ({
            getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: { createElement: () => ({ autoplay: true }) },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => ({
        ok: true,
        status: 200,
        text: async () => 'answer',
        headers: {
          get: (headerKey: string) => {
            if (headerKey === 'Location') {
              return 'https://api.openai.com/v1/calls/rtc_u1_1234567890';
            }
            return null;
          },
        },
      }),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    (global as any).RTCPeerConnection = originals.RTCPeerConnection;
    Object.defineProperty(globalThis, 'navigator', {
      value: originals.navigator,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: originals.document,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: originals.fetch,
      configurable: true,
      writable: true,
    });
    lastChannel = null;
  });

  it('fires connection_change and disconnects on peer connection failure', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    const events: string[] = [];
    rtc.on('connection_change', (status) => events.push(status));
    await rtc.connect({ apiKey: 'ek_test' });
    expect(rtc.status).toBe('connected');
    expect(events).toEqual(['connecting', 'connected']);
    const pc = rtc.connectionState
      .peerConnection as unknown as FakeRTCPeerConnection;
    expect(pc).toBeInstanceOf(FakeRTCPeerConnection);
    pc._simulateStateChange('failed');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rtc.status).toBe('disconnected');
    expect(events).toEqual(['connecting', 'connected', 'disconnected']);
  });

  it('keeps the connection open when peer connection disconnection recovers', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    const closeSpy = vi.spyOn(rtc, 'close');
    const events: string[] = [];
    rtc.on('connection_change', (status) => events.push(status));
    await rtc.connect({ apiKey: 'ek_test' });
    expect(rtc.status).toBe('connected');

    const pc = rtc.connectionState
      .peerConnection as unknown as FakeRTCPeerConnection;

    vi.useFakeTimers();
    pc._simulateStateChange('disconnected');
    await vi.advanceTimersByTimeAsync(0);

    expect(closeSpy).not.toHaveBeenCalled();
    expect(rtc.status).toBe('connected');

    pc._simulateStateChange('connected');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000);

    expect(closeSpy).not.toHaveBeenCalled();
    expect(rtc.status).toBe('connected');
    expect(events).toEqual(['connecting', 'connected']);
  });

  it('closes when peer connection disconnection exceeds the grace period', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    const closeSpy = vi.spyOn(rtc, 'close');
    const events: string[] = [];
    rtc.on('connection_change', (status) => events.push(status));
    await rtc.connect({ apiKey: 'ek_test' });

    const pc = rtc.connectionState
      .peerConnection as unknown as FakeRTCPeerConnection;

    vi.useFakeTimers();
    pc._simulateStateChange('disconnected');
    await vi.advanceTimersByTimeAsync(0);

    expect(closeSpy).not.toHaveBeenCalled();
    expect(rtc.status).toBe('connected');

    await vi.advanceTimersByTimeAsync(5000);

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(rtc.status).toBe('disconnected');
    expect(events).toEqual(['connecting', 'connected', 'disconnected']);
  });

  it('migrates connection state handler when peer connection is replaced', async () => {
    class CustomFakePeerConnection extends FakeRTCPeerConnection {}
    const customPC = new CustomFakePeerConnection();

    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: async () => customPC as any,
    });

    const closeSpy = vi.spyOn(rtc, 'close');
    const events: string[] = [];
    rtc.on('connection_change', (status) => events.push(status));

    await rtc.connect({ apiKey: 'ek_test' });

    expect(rtc.status).toBe('connected');
    expect(rtc.connectionState.peerConnection).toBe(customPC as any);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(events).toEqual(['connecting', 'connected']);

    customPC._simulateStateChange('failed');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(closeSpy).toHaveBeenCalled();
    expect(rtc.status).toBe('disconnected');
    expect(events).toEqual(['connecting', 'connected', 'disconnected']);
  });
});

describe('OpenAIRealtimeWebRTC.callId', () => {
  const originals: Record<string, any> = {};
  const callId = 'rtc_u1_1234567890';
  beforeEach(() => {
    originals.RTCPeerConnection = (global as any).RTCPeerConnection;
    originals.navigator = (global as any).navigator;
    originals.document = (global as any).document;
    originals.fetch = (global as any).fetch;

    (global as any).RTCPeerConnection = FakeRTCPeerConnection as any;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia: async () => ({
            getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: { createElement: () => ({ autoplay: true }) },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => ({
        ok: true,
        status: 200,
        text: async () => 'answer',
        headers: {
          get: (headerName: string) => {
            if (headerName === 'Location') {
              return 'https://api.openai.com/v1/calls/' + callId;
            }
            return null;
          },
        },
      }),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    (global as any).RTCPeerConnection = originals.RTCPeerConnection;
    Object.defineProperty(globalThis, 'navigator', {
      value: originals.navigator,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: originals.document,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: originals.fetch,
      configurable: true,
      writable: true,
    });
    lastChannel = null;
  });

  it('returns the callId', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    expect(rtc.callId).toBeUndefined();
    await rtc.connect({ apiKey: 'ek_test' });
    expect(rtc.callId).toBe(callId);
    rtc.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rtc.callId).toBeUndefined();
  });

  it('honors changePeerConnection hook and preserves callId', async () => {
    class CustomRTCPeerConnection extends FakeRTCPeerConnection {
      closed = false;
      close() {
        this.closed = true;
        super.close();
      }
    }

    (global as any).RTCPeerConnection = CustomRTCPeerConnection as any;

    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: async (pc) => {
        const custom = new CustomRTCPeerConnection();
        // carry over listeners from the original instance
        custom.onconnectionstatechange = pc.onconnectionstatechange as any;
        custom.ontrack = pc.ontrack as any;
        return custom as any;
      },
    });

    await rtc.connect({ apiKey: 'ek_test', model: 'rtc-model' });

    const state = rtc.connectionState;
    expect(state.peerConnection).toBeInstanceOf(CustomRTCPeerConnection);
    expect(rtc.callId).toBe(callId);

    rtc.close();
    expect((state.peerConnection as any).closed).toBe(true);
  });
});

describe('OpenAIRealtimeWebRTC session.updated ack', () => {
  const originals: Record<string, any> = {};

  // A data channel that does NOT auto-ack session.update
  class NoAckRTCDataChannel extends EventTarget {
    sent: string[] = [];
    readyState = 'open';
    emitCloseOnClose = true;
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 'closed';
      if (this.emitCloseOnClose) {
        this.dispatchEvent(new Event('close'));
      }
    }
  }

  let noAckChannel: NoAckRTCDataChannel | null = null;

  class NoAckPeerConnection {
    ontrack: ((ev: any) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    connectionState = 'new';

    createDataChannel(_name: string) {
      noAckChannel = new NoAckRTCDataChannel();
      setTimeout(() => {
        this._simulateStateChange('connected');
        noAckChannel?.dispatchEvent(new Event('open'));
      }, 0);
      return noAckChannel as unknown as RTCDataChannel;
    }
    addTrack() {}
    async createOffer() {
      this._simulateStateChange('connecting');
      return { sdp: 'offer', type: 'offer' };
    }
    async setLocalDescription(_desc: any) {}
    async setRemoteDescription(_desc: any) {}
    close() {
      this._simulateStateChange('closed');
    }
    getSenders() {
      return [] as any;
    }

    _simulateStateChange(
      state:
        | 'new'
        | 'connecting'
        | 'connected'
        | 'disconnected'
        | 'failed'
        | 'closed',
    ) {
      if (this.connectionState === state) return;
      this.connectionState = state;
      setTimeout(() => {
        if (this.onconnectionstatechange) {
          this.onconnectionstatechange();
        }
      }, 0);
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    vi.spyOn(logger, 'debug').mockImplementation(() => {});
    originals.RTCPeerConnection = (global as any).RTCPeerConnection;
    originals.navigator = (global as any).navigator;
    originals.document = (global as any).document;
    originals.fetch = (global as any).fetch;

    (global as any).RTCPeerConnection = NoAckPeerConnection as any;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia: async () => ({
            getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: { createElement: () => ({ autoplay: true }) },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => ({
        ok: true,
        status: 200,
        text: async () => 'answer',
        headers: {
          get: (headerKey: string) => {
            if (headerKey === 'Location') {
              return 'https://api.openai.com/v1/calls/rtc_u1_1234567890';
            }
            return null;
          },
        },
      }),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    (global as any).RTCPeerConnection = originals.RTCPeerConnection;
    Object.defineProperty(globalThis, 'navigator', {
      value: originals.navigator,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: originals.document,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: originals.fetch,
      configurable: true,
      writable: true,
    });
    noAckChannel = null;
  });

  it('resolves connect() after timeout when server never sends session.updated', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    const connectPromise = rtc.connect({ apiKey: 'ek_test' });

    // Flush microtasks so the data channel 'open' fires and session.update is sent.
    await vi.advanceTimersByTimeAsync(0);

    // Verify session.update was sent but no ack arrived
    expect(noAckChannel!.sent.length).toBe(1);
    expect(JSON.parse(noAckChannel!.sent[0]).type).toBe('session.update');

    // Advance past the 5s timeout
    await vi.advanceTimersByTimeAsync(5000);

    // connect() should have resolved via the timeout path
    await connectPromise;
    expect(rtc.status).toBe('connected');
  });

  it('rejects session.connect() on a server error before acknowledgement and permits retry', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    const session = new RealtimeSession(
      new RealtimeAgent({
        name: 'Assistant',
        instructions: 'Use the configured instructions.',
      }),
      { transport: rtc },
    );
    const errors = vi.fn();
    const rawEvents = vi.fn();
    session.on('error', errors);
    rtc.on('*', rawEvents);
    const serverError = {
      type: 'error',
      event_id: 'server_error',
      error: {
        type: 'invalid_request_error',
        code: 'unknown_parameter',
        param: 'session.type',
        message: "Unknown parameter: 'session.type'",
      },
    };
    const stopTrack = vi.fn();
    (global as any).navigator.mediaDevices.getUserMedia = async () => ({
      getAudioTracks: () => [{ enabled: true, stop: stopTrack }],
    });
    const connecting = session.connect({ apiKey: 'ek_test' });
    const rejection = expect(connecting).rejects.toEqual(serverError);
    await vi.advanceTimersByTimeAsync(0);
    const failedChannel = noAckChannel!;
    const peer = rtc.connectionState.peerConnection!;
    const closePeer = vi.spyOn(peer, 'close');
    expect(JSON.parse(failedChannel.sent[0]).session.instructions).toBe(
      'Use the configured instructions.',
    );
    failedChannel.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify(serverError) }),
    );
    await rejection;
    expect(rtc.status).toBe('disconnected');
    expect(failedChannel.readyState).toBe('closed');
    expect(closePeer).toHaveBeenCalledOnce();
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(errors).toHaveBeenCalledOnce();
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({ error: serverError }),
    );
    expect(rawEvents).toHaveBeenCalledWith(serverError);

    const retry = session.connect({ apiKey: 'ek_retry' });
    await vi.advanceTimersByTimeAsync(0);
    noAckChannel!.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ type: 'session.updated', session: {} }),
      }),
    );
    await retry;
    // A late acknowledgement and the failed attempt's old timeout cannot affect the retry.
    failedChannel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ type: 'session.updated', session: {} }),
      }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(rtc.status).toBe('connected');
    expect(noAckChannel!.readyState).toBe('open');

    // Established sessions retain the existing nonfatal server-error behavior.
    noAckChannel!.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify(serverError) }),
    );
    expect(rtc.status).toBe('connected');
    expect(errors).toHaveBeenCalledTimes(2);
    session.close();
  });

  it('preserves a retry started by an error listener during acknowledgement wait', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    let retry: Promise<void> | undefined;
    rtc.on('error', () => {
      rtc.close();
      retry = rtc.connect({ apiKey: 'ek_retry' });
    });
    const connecting = rtc.connect({ apiKey: 'ek_test' });
    const rejection = expect(connecting).rejects.toMatchObject({
      type: 'error',
      error: { message: 'Invalid session configuration' },
    });
    await vi.advanceTimersByTimeAsync(0);
    const failedChannel = noAckChannel!;
    failedChannel.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'error',
          error: { message: 'Invalid session configuration' },
        }),
      }),
    );
    await rejection;
    await vi.advanceTimersByTimeAsync(0);
    expect(noAckChannel).not.toBe(failedChannel);
    noAckChannel!.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ type: 'session.updated', session: {} }),
      }),
    );
    await retry;
    await vi.advanceTimersByTimeAsync(5000);
    expect(rtc.status).toBe('connected');
    rtc.close();
  });

  it('ignores malformed messages while waiting for session.updated', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    const connectPromise = rtc.connect({ apiKey: 'ek_test' });

    // Flush microtasks so the data channel 'open' fires and session.update is sent
    await vi.advanceTimersByTimeAsync(0);

    expect(() =>
      noAckChannel!.dispatchEvent(new MessageEvent('message', { data: '{' })),
    ).not.toThrow();
    expect(() =>
      noAckChannel!.dispatchEvent(
        new MessageEvent('message', { data: new Uint8Array([0, 1, 2]) }),
      ),
    ).not.toThrow();

    noAckChannel!.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'session.updated',
          event_id: 'session_ack',
          session: {},
        }),
      }),
    );

    await connectPromise;
    expect(rtc.status).toBe('connected');
  });

  it('rejects connect() when close() is called during ack wait', async () => {
    const rtc = new OpenAIRealtimeWebRTC();
    const previousModel = rtc.currentModel;
    rtc.on('error', () => {});
    let modelBeforeRetry: string | undefined;
    let retry: Promise<void> | undefined;
    rtc.on('connection_change', (status) => {
      if (status === 'disconnected' && !retry) {
        modelBeforeRetry = rtc.currentModel;
        retry = rtc.connect({ apiKey: 'ek_retry' });
      }
    });
    const connectPromise = rtc.connect({
      apiKey: 'ek_test',
      model: 'failed-model',
    });

    // Attach rejection handler before advancing timers to avoid unhandled rejection
    const rejection = expect(connectPromise).rejects.toThrow(
      'Connection closed before session config was acknowledged',
    );

    // Flush microtasks so the data channel 'open' fires
    await vi.advanceTimersByTimeAsync(0);
    const failedChannel = noAckChannel!;
    failedChannel.emitCloseOnClose = false;

    // close() while waiting for session.updated ack without relying on a
    // synchronous dataChannel close event.
    rtc.close();

    expect(modelBeforeRetry).toBe(previousModel);

    // Flush microtasks so the retry creates and opens a fresh data channel.
    await vi.advanceTimersByTimeAsync(0);
    expect(noAckChannel).not.toBe(failedChannel);
    noAckChannel!.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ type: 'session.updated', session: {} }),
      }),
    );

    await rejection;
    await retry;
    expect(rtc.currentModel).toBe(previousModel);
    expect(rtc.status).toBe('connected');
  });
});

describe('OpenAIRealtimeWebRTC microphone track ownership', () => {
  const originals: Record<string, any> = {};

  class TrackTrackingPeerConnection extends FakeRTCPeerConnection {
    tracks: any[] = [];
    override addTrack(track?: any) {
      this.tracks.push(track);
    }
    override getSenders() {
      return this.tracks.map((track) => ({ track })) as any;
    }
  }

  function createFakeTrack() {
    return { kind: 'audio', enabled: true, readyState: 'live', stop: vi.fn() };
  }

  function installGlobals(microphoneTrack: any) {
    (global as any).RTCPeerConnection = TrackTrackingPeerConnection as any;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia: async () => ({
            getAudioTracks: () => [microphoneTrack],
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: { createElement: () => ({ autoplay: true }) },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => ({
        ok: true,
        status: 200,
        text: async () => 'answer',
        headers: {
          get: (headerKey: string) =>
            headerKey === 'Location'
              ? 'https://api.openai.com/v1/calls/rtc_u1_1234567890'
              : null,
        },
      }),
      configurable: true,
      writable: true,
    });
  }

  beforeEach(() => {
    originals.RTCPeerConnection = (global as any).RTCPeerConnection;
    originals.navigator = (global as any).navigator;
    originals.document = (global as any).document;
    originals.fetch = (global as any).fetch;
  });

  afterEach(() => {
    (global as any).RTCPeerConnection = originals.RTCPeerConnection;
    for (const key of ['navigator', 'document', 'fetch']) {
      Object.defineProperty(globalThis, key, {
        value: originals[key],
        configurable: true,
        writable: true,
      });
    }
    lastChannel = null;
  });

  // This double models peer-owned channels and sender removal, which the general fake omits.
  class ReplacementPeerConnection extends TrackTrackingPeerConnection {
    channel: FakeRTCDataChannel | undefined;
    closed = false;

    override createDataChannel(name: string) {
      const channel = super.createDataChannel(name);
      this.channel = channel as unknown as FakeRTCDataChannel;
      return channel;
    }

    removeTrack(sender: RTCRtpSender) {
      this.tracks = this.tracks.filter((track) => track !== sender.track);
    }

    override close() {
      this.closed = true;
      this.channel?.close();
      super.close();
    }
  }

  it.each([false, true])(
    'rewires a replacement peer and preserves media ownership (caller stream: %s)',
    async (callerOwned) => {
      const track = createFakeTrack();
      const extraTrack = createFakeTrack();
      const audioElement = { autoplay: false, srcObject: null };
      installGlobals(track);
      (global as any).RTCPeerConnection = ReplacementPeerConnection;
      let original: ReplacementPeerConnection;
      let replacement: ReplacementPeerConnection;
      const rtc = new OpenAIRealtimeWebRTC({
        audioElement: audioElement as unknown as HTMLAudioElement,
        ...(callerOwned
          ? {
              mediaStream: {
                getAudioTracks: () => [track],
              } as unknown as MediaStream,
            }
          : {}),
        changePeerConnection: (pc) => {
          original = pc as unknown as ReplacementPeerConnection;
          replacement = new ReplacementPeerConnection();
          replacement.addTrack(extraTrack);
          replacement.addTrack(pc.getSenders()[0].track);
          rtc.mute(true);
          return replacement as unknown as RTCPeerConnection;
        },
      });

      await rtc.connect({ apiKey: 'ek_test' });
      expect(original!.closed).toBe(true);
      expect(original!.channel!.readyState).toBe('closed');
      expect(original!.ontrack).toBeNull();
      expect(original!.onconnectionstatechange).toBeNull();
      expect(rtc.connectionState.peerConnection).toBe(replacement!);
      expect(rtc.connectionState.dataChannel).toBe(replacement!.channel);
      expect(replacement!.tracks).toContain(track);
      expect(track.stop).not.toHaveBeenCalled();
      expect(track.enabled).toBe(false);
      expect(extraTrack.enabled).toBe(false);
      const remoteStream = {};
      replacement!.ontrack!({ streams: [remoteStream] });
      expect(audioElement.srcObject).toBe(remoteStream);
      rtc.sendEvent({ type: 'response.cancel' });
      expect(JSON.parse(replacement!.channel!.sent.at(-1)!)).toEqual({
        type: 'response.cancel',
      });
      original!.channel!.dispatchEvent(new Event('error'));
      expect(rtc.status).toBe('connected');
      rtc.mute(false);
      expect(track.enabled).toBe(true);
      expect(extraTrack.enabled).toBe(true);
      rtc.close();
      expect(replacement!.closed).toBe(true);
      expect(replacement!.channel!.readyState).toBe('closed');
      expect(replacement!.ontrack).toBeNull();
      expect(rtc.status).toBe('disconnected');
      expect(track.stop).toHaveBeenCalledTimes(callerOwned ? 0 : 1);
      expect(extraTrack.stop).not.toHaveBeenCalled();
    },
  );

  it('preserves custom replacement playback through track delivery and close', async () => {
    installGlobals(createFakeTrack());
    const replacement = new ReplacementPeerConnection();
    const playback = { srcObject: null };
    const onTrack = vi.fn((event) => {
      playback.srcObject = event.streams[0];
    });
    replacement.ontrack = onTrack;
    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: () => replacement as unknown as RTCPeerConnection,
    });

    await rtc.connect({ apiKey: 'ek_test' });
    const remoteStream = {};
    const event = Object.assign(new Event('track'), {
      streams: [remoteStream],
    });
    replacement.dispatchEvent(event);
    expect(playback.srcObject).toBe(remoteStream);
    expect(onTrack).toHaveBeenCalledWith(event);
    rtc.close();
    expect(replacement.ontrack).toBe(onTrack);
  });

  it('cleans both peers when a replacement cannot create its data channel', async () => {
    const microphoneTrack = createFakeTrack();
    const callerTrack = createFakeTrack();
    installGlobals(microphoneTrack);
    (global as any).RTCPeerConnection = ReplacementPeerConnection;
    const channelError = new Error('data channel creation failed');
    class FailingChannelPeerConnection extends ReplacementPeerConnection {
      override createDataChannel(): RTCDataChannel {
        throw channelError;
      }
    }
    const replacement = new FailingChannelPeerConnection();
    replacement.addTrack(callerTrack);
    const onTrack = vi.fn();
    replacement.ontrack = onTrack;
    let original: ReplacementPeerConnection;
    const rtc = new OpenAIRealtimeWebRTC({
      changePeerConnection: (pc) => {
        original = pc as unknown as ReplacementPeerConnection;
        return replacement as unknown as RTCPeerConnection;
      },
    });
    rtc.on('error', () => {});

    await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toBe(channelError);
    expect(original!.closed).toBe(true);
    expect(original!.channel!.readyState).toBe('closed');
    expect(original!.ontrack).toBeNull();
    expect(original!.onconnectionstatechange).toBeNull();
    expect(replacement.closed).toBe(true);
    expect(replacement.ontrack).toBe(onTrack);
    expect(microphoneTrack.stop).toHaveBeenCalledTimes(1);
    expect(callerTrack.stop).not.toHaveBeenCalled();
    expect(rtc.status).toBe('disconnected');
    expect(rtc.connectionState.peerConnection).toBeUndefined();
    expect(rtc.connectionState.dataChannel).toBeUndefined();
  });

  it.each([false, true])(
    'releases only discarded SDK media on replacement (caller stream: %s)',
    async (callerOwned) => {
      const discardedTrack = createFakeTrack();
      const replacementTrack = createFakeTrack();
      installGlobals(discardedTrack);
      (global as any).RTCPeerConnection = ReplacementPeerConnection;
      const replacement = new ReplacementPeerConnection();
      replacement.addTrack(replacementTrack);
      const rtc = new OpenAIRealtimeWebRTC({
        ...(callerOwned
          ? {
              mediaStream: {
                getAudioTracks: () => [discardedTrack],
              } as unknown as MediaStream,
            }
          : {}),
        changePeerConnection: () => replacement as unknown as RTCPeerConnection,
      });
      await rtc.connect({ apiKey: 'ek_test' });
      expect(replacement.tracks).toEqual([replacementTrack]);
      expect(discardedTrack.stop).toHaveBeenCalledTimes(callerOwned ? 0 : 1);
      rtc.close();
      expect(discardedTrack.stop).toHaveBeenCalledTimes(callerOwned ? 0 : 1);
      expect(replacementTrack.stop).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'cleans an SDK microphone removed by the hook (setup failure: %s)',
    async (failSetup) => {
      const track = createFakeTrack();
      installGlobals(track);
      (global as any).RTCPeerConnection = ReplacementPeerConnection;
      const rtc = new OpenAIRealtimeWebRTC({
        changePeerConnection: (pc) => {
          pc.removeTrack(pc.getSenders()[0]);
          if (failSetup) throw new Error('hook failed');
          return pc;
        },
      });
      if (failSetup) {
        await expect(rtc.connect({ apiKey: 'ek_test' })).rejects.toThrow(
          'hook failed',
        );
      } else {
        await rtc.connect({ apiKey: 'ek_test' });
        rtc.close();
      }
      expect(track.stop).toHaveBeenCalledTimes(1);
      expect(rtc.status).toBe('disconnected');
    },
  );

  it('keeps a caller-supplied media stream alive after close()', async () => {
    const callerTrack = createFakeTrack();
    installGlobals(createFakeTrack());

    const rtc = new OpenAIRealtimeWebRTC({
      mediaStream: {
        getAudioTracks: () => [callerTrack],
      } as unknown as MediaStream,
    });
    await rtc.connect({ apiKey: 'ek_test' });
    rtc.close();

    // The application still owns this stream and may reuse it, so the transport must not end it.
    expect(callerTrack.stop).not.toHaveBeenCalled();
  });

  it('stops the microphone track it opened itself on close()', async () => {
    const microphoneTrack = createFakeTrack();
    installGlobals(microphoneTrack);

    const rtc = new OpenAIRealtimeWebRTC();
    await rtc.connect({ apiKey: 'ek_test' });
    rtc.close();

    expect(microphoneTrack.stop).toHaveBeenCalled();
  });

  it.each([false, true])(
    'mutes only audio when a video sender is attached (video enabled: %s)',
    async (enabled) => {
      const audio = createFakeTrack();
      const video = { ...createFakeTrack(), kind: 'video', enabled };
      installGlobals(audio);
      const rtc = new OpenAIRealtimeWebRTC({
        changePeerConnection(pc) {
          pc.addTrack(video as unknown as MediaStreamTrack);
          return pc;
        },
      });
      await rtc.connect({ apiKey: 'ek_test' });

      rtc.mute(true);
      expect(audio.enabled).toBe(false);
      expect(video.enabled).toBe(enabled);
      rtc.mute(false);
      expect(audio.enabled).toBe(true);
      expect(video.enabled).toBe(enabled);
      rtc.close();
    },
  );

  it('preserves the mute state of a caller-supplied stream across close()', async () => {
    const callerTrack = createFakeTrack();
    installGlobals(createFakeTrack());

    const rtc = new OpenAIRealtimeWebRTC({
      mediaStream: {
        getAudioTracks: () => [callerTrack],
      } as unknown as MediaStream,
    });
    await rtc.connect({ apiKey: 'ek_test' });
    rtc.mute(true);
    expect(callerTrack.enabled).toBe(false);
    expect(rtc.muted).toBe(true);

    rtc.close();

    // The stream stays owned by the application, so close() reports the session as muted and
    // hands the track back exactly as it was rather than deciding to re-enable capture.
    expect(callerTrack.enabled).toBe(false);
    expect(rtc.muted).toBe(true);
    expect(callerTrack.stop).not.toHaveBeenCalled();
  });

  it('preserves a caller-supplied track the application disabled itself', async () => {
    const callerTrack = createFakeTrack();
    callerTrack.enabled = false;
    installGlobals(createFakeTrack());

    const rtc = new OpenAIRealtimeWebRTC({
      mediaStream: {
        getAudioTracks: () => [callerTrack],
      } as unknown as MediaStream,
    });
    await rtc.connect({ apiKey: 'ek_test' });
    rtc.close();

    expect(callerTrack.enabled).toBe(false);
    expect(rtc.muted).toBe(false);
  });

  it('leaves the mute state alone on the transport-owned microphone path too', async () => {
    const microphoneTrack = createFakeTrack();
    installGlobals(microphoneTrack);

    const rtc = new OpenAIRealtimeWebRTC();
    await rtc.connect({ apiKey: 'ek_test' });
    rtc.mute(true);

    rtc.close();

    // Both paths agree: close() stops the track it owns but does not rewrite `muted`.
    expect(rtc.muted).toBe(true);
    expect(microphoneTrack.stop).toHaveBeenCalled();
  });
});
