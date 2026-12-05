import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  connectPortableVoiceBrowser,
  NativeVoiceWebRTC,
} from '@openai/agents/voice/browser';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function microphone() {
  const track = Object.assign(new EventTarget(), {
    enabled: true,
    readyState: 'live',
    stop: vi.fn(),
  });
  return {
    track,
    stream: {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    } as unknown as MediaStream,
  };
}
class Peer {
  static latest: Peer;
  localDescription: RTCSessionDescriptionInit | null = null;
  connectionState = 'new';
  ontrack: ((event: { streams: MediaStream[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  channel = Object.assign(new EventTarget(), {
    onmessage: null as ((event: { data: string }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    close: vi.fn(),
  });
  createDataChannel = vi.fn(() => this.channel);
  addTrack = vi.fn();
  createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'offer' }));
  setLocalDescription = vi.fn(async (offer: RTCSessionDescriptionInit) => {
    this.localDescription = offer;
  });
  setRemoteDescription = vi.fn(
    async (_answer: RTCSessionDescriptionInit) => {},
  );
  close = vi.fn();
  constructor() {
    Peer.latest = this;
  }
}

describe('native-backed browser voice media', () => {
  beforeEach(() => {
    vi.stubGlobal('RTCPeerConnection', Peer);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    [
      'calls/rtc_relative?ref=safe',
      'rtc_relative',
      'https://api.openai.com/v1/realtime/calls',
    ],
    ['//api.openai.com/v1/realtime/calls/rtc_network', 'rtc_network'],
    ['rtc_gateway', 'rtc_gateway', 'https://gateway.invalid/team/calls/'],
    ['realtime/rtc_proxy', 'rtc_proxy'],
    ['//api.openai.com:443/v1/calls/rtc_default', 'rtc_default'],
    ['//foreign.invalid/v1/calls/rtc_other', undefined],
    ['//user@api.openai.com/v1/calls/rtc_other', undefined],
    ['//api.openai.com:444/v1/calls/rtc_other', undefined],
    ['///api.openai.com/v1/calls/rtc_other', undefined],
    ['http://api.openai.com/v1/calls/rtc_other', undefined],
    ['https:realtime/rtc_malformed', undefined],
    ['../v1/calls/rtc_wrong', undefined],
    ['%2e%2e/v1/calls/rtc_wrong', undefined],
    ['realtime/../realtime/rtc_wrong', undefined],
    ['realtime/rtc_wrong?x=1,//api.openai.com/v1/calls/rtc_two', undefined],
    ['realtime/rtc_wrong?bad=<private>', undefined],
    ['unrelated/rtc_wrong', undefined],
    ['/v1/realtime/calls/rtc_browser', 'rtc_browser'],
    ['https://api.openai.com/v1/calls/rtc_app?private=example', 'rtc_app'],
    ['/gateway/realtime/rtc_proxy', 'rtc_proxy'],
    ['https://api.openai.com:443/v1/calls/rtc_1', 'rtc_1'],
    ['https://API.OPENAI.COM/v1/calls/rtc_2', 'rtc_2'],
    [
      '/team%20x/calls/rtc_3?ref=one%20two',
      'rtc_3',
      'https://gateway.invalid/team%20x/calls',
    ],
    ['/rtc_4', 'rtc_4', 'https://gateway.invalid/'],
    ['/v1/unrelated/calls/rtc_wrong', undefined],
    ['/v1/calls/history', undefined],
    ['/v1/calls/../calls/rtc_wrong', undefined],
    ['/v1/calls/%2e%2e/calls/rtc_wrong', undefined],
    ['/v1/calls/rtc_%31', undefined],
    ['/v1/calls/rtc_one?bad=%xx', undefined],
    ['/v1/calls/rtc_one?next=<private>', undefined],
    ['/v1/calls/rtc_one?state={"ref":1}', undefined],
    ["/v1/calls/rtc_one?ref=one's/next?value=%3Cprivate%3E", 'rtc_one'],
    ['/v1/calls/rtc_one?ref=a b', undefined],
    ['/v1/calls/rtc_one?ref=a\tb', undefined],
    ['/v1/calls?next=/v1/calls/rtc_wrong', undefined],
    [
      '/v1/calls/rtc_one?x=1, https://other.invalid/v1/calls/rtc_two',
      undefined,
    ],
    ['https://other.invalid/v1/calls/rtc_other', undefined],
    ['https://api.openai.com:444/v1/calls/rtc_other', undefined],
    ['https://user@api.openai.com/v1/calls/rtc_user', undefined],
    ['https://[invalid', undefined],
    [undefined, undefined],
  ])(
    'reads an optional call ID from %s',
    async (location, expected, endpoint?: string) => {
      const mic = microphone();
      const exchange = vi.fn(
        async () =>
          new Response('answer', {
            headers: location ? { Location: location } : {},
          }),
      );
      vi.stubGlobal('fetch', exchange);
      const call = await connectPortableVoiceBrowser({
        control: { apply: () => [{ type: 'ready' }] },
        apiKey: 'ek_example',
        callUrl: endpoint ?? 'https://api.openai.com/gateway/realtime',
        agent: { model: 'test', instructions: 'Help' },
        media: { mediaStream: mic.stream },
      });
      await call.session.close();
      expect(call.callId).toBe(expected);
      expect(exchange).toHaveBeenCalledOnce();
      expect(mic.track.stop).not.toHaveBeenCalled();
    },
  );

  it('exchanges SDP, observes data and preserves caller media after close', async () => {
    const mic = microphone();
    const audio = {
      srcObject: null as MediaStream | null,
      play: vi.fn(async () => {}),
    };
    const events = vi.fn();
    const exchange = vi.fn(async () => 'answer');
    const media = new NativeVoiceWebRTC({
      mediaStream: mic.stream,
      audioElement: audio,
      onTransportEvent: events,
    });
    await media.connect({ exchangeSdp: exchange });
    expect(exchange).toHaveBeenCalledWith('offer', expect.any(AbortSignal));
    expect(Peer.latest.setRemoteDescription).toHaveBeenCalledWith({
      type: 'answer',
      sdp: 'answer',
    });
    expect(Peer.latest.createDataChannel).toHaveBeenCalledWith('oai-events');
    Peer.latest.channel.dispatchEvent(
      new MessageEvent('message', {
        data: '{"type":"session.updated","unknown":7}',
      }),
    );
    expect(events).toHaveBeenCalledWith({
      type: 'session.updated',
      unknown: 7,
    });
    Peer.latest.ontrack!({ streams: [mic.stream] });
    expect(audio.play).toHaveBeenCalledOnce();
    media.setMuted(true);
    expect(media.muted).toBe(true);
    expect(mic.track.enabled).toBe(false);
    media.setMuted(false);
    expect(mic.track.enabled).toBe(true);
    media.close();
    media.close();
    expect(mic.track.stop).not.toHaveBeenCalled();
    expect(Peer.latest.close).toHaveBeenCalledOnce();
    expect(Peer.latest.channel.close).toHaveBeenCalledOnce();
    expect(audio.srcObject).toBeNull();
    await expect(media.connect({ exchangeSdp: exchange })).rejects.toThrow(
      'new NativeVoiceWebRTC',
    );
  });

  it('stops its acquired microphone on a failed exchange', async () => {
    const mic = microphone();
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: vi.fn(async () => mic.stream) },
    });
    const media = new NativeVoiceWebRTC({
      audioElement: { srcObject: null, play: async () => {} },
    });
    const failure = new Error('Native sideband was not ready');
    await expect(
      media.connect({
        exchangeSdp: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(mic.track.stop).toHaveBeenCalledOnce();
    expect(Peer.latest.close).toHaveBeenCalledOnce();
    expect(media.status).toBe('closed');
  });

  it('aborts pending exchange promptly and never applies a late answer', async () => {
    const mic = microphone();
    const answer = deferred<string>();
    let signal!: AbortSignal;
    const exchange = vi.fn((_sdp: string, input: AbortSignal) => {
      signal = input;
      return answer.promise;
    });
    const media = new NativeVoiceWebRTC({
      mediaStream: mic.stream,
      audioElement: { srcObject: null, play: async () => {} },
    });
    const connecting = media.connect({ exchangeSdp: exchange });
    const rejected = expect(connecting).rejects.toThrow('closed');
    await vi.waitFor(() => expect(exchange).toHaveBeenCalledOnce());
    media.close();
    await rejected;
    expect(signal.aborted).toBe(true);
    answer.resolve('late');
    await answer.promise;
    await Promise.resolve();
    expect(Peer.latest.setRemoteDescription).not.toHaveBeenCalled();
    expect(mic.track.stop).not.toHaveBeenCalled();
  });

  it('stops an owned microphone acquired after close', async () => {
    const mic = microphone();
    const acquisition = deferred<MediaStream>();
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: () => acquisition.promise },
    });
    const media = new NativeVoiceWebRTC({
      audioElement: { srcObject: null, play: async () => {} },
    });
    const connecting = media.connect({ exchangeSdp: async () => 'answer' });
    const rejected = expect(connecting).rejects.toThrow('closed');
    media.close();
    await rejected;
    acquisition.resolve(mic.stream);
    await vi.waitFor(() => expect(mic.track.stop).toHaveBeenCalledOnce());
  });

  it('closes on microphone end without taking caller track ownership', async () => {
    const mic = microphone();
    const onError = vi.fn();
    const media = new NativeVoiceWebRTC({
      mediaStream: mic.stream,
      audioElement: { srcObject: null, play: async () => {} },
      onError,
    });
    await media.connect({ exchangeSdp: async () => 'answer' });
    mic.track.dispatchEvent(new Event('ended'));
    expect(media.status).toBe('closed');
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Voice microphone ended.' }),
    );
    expect(mic.track.stop).not.toHaveBeenCalled();
  });

  it('keeps transient disconnection alive and closes a terminal media failure', async () => {
    vi.useFakeTimers();
    const mic = microphone();
    const error = vi.fn();
    const media = new NativeVoiceWebRTC({
      mediaStream: mic.stream,
      audioElement: { srcObject: null, play: async () => {} },
      onError: error,
    });
    await media.connect({ exchangeSdp: async () => 'answer' });
    Peer.latest.connectionState = 'disconnected';
    Peer.latest.onconnectionstatechange!();
    expect(media.status).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(1000);
    Peer.latest.connectionState = 'connected';
    Peer.latest.onconnectionstatechange!();
    await vi.advanceTimersByTimeAsync(10000);
    expect(media.status).toBe('connected');
    expect(error).not.toHaveBeenCalled();
    Peer.latest.connectionState = 'failed';
    Peer.latest.onconnectionstatechange!();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Voice peer connection failed.' }),
    );
    expect(media.status).toBe('closed');
    expect(mic.track.stop).not.toHaveBeenCalled();
  });
});

it('uses injected peer/media factories without browser global shims', async () => {
  vi.stubGlobal('RTCPeerConnection', undefined);
  vi.stubGlobal('navigator', undefined);
  const mic = microphone();
  const peer = new Peer();
  const remote = vi.fn();
  const media = new NativeVoiceWebRTC({
    createPeerConnection: async () => peer as unknown as RTCPeerConnection,
    getUserMedia: async () => mic.stream,
    onRemoteStream: remote,
  });
  try {
    await media.connect({ exchangeSdp: async () => 'answer' });
    peer.ontrack!({ streams: [mic.stream] });
    expect(remote).toHaveBeenCalledWith(mic.stream);
    media.setMuted(true);
    expect(mic.track.enabled).toBe(false);
    media.close();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(mic.track.stop).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('closes a customized peer returned after connection cancellation', async () => {
  const mic = microphone();
  const peer = new Peer();
  const customized = deferred<RTCPeerConnection>();
  const media = new NativeVoiceWebRTC({
    mediaStream: mic.stream,
    createPeerConnection: () => customized.promise,
  });
  const connecting = media.connect({ exchangeSdp: async () => 'answer' });
  const rejected = expect(connecting).rejects.toThrow('closed');
  await Promise.resolve();
  media.close();
  await rejected;
  customized.resolve(peer as unknown as RTCPeerConnection);
  await vi.waitFor(() => expect(peer.close).toHaveBeenCalledOnce());
  expect(peer.createDataChannel).not.toHaveBeenCalled();
  expect(mic.track.stop).not.toHaveBeenCalled();
});

it.each([false, true])(
  'retires a microphone ending during delayed peer acquisition (owned=%s)',
  async (owned) => {
    const mic = microphone();
    const peer = new Peer();
    peer.connectionState = 'connected';
    const customized = deferred<RTCPeerConnection>();
    const createPeerConnection = vi.fn(() => customized.promise);
    const exchange = vi.fn(async () => 'answer');
    const onError = vi.fn();
    const media = new NativeVoiceWebRTC({
      ...(owned
        ? { getUserMedia: async () => mic.stream }
        : { mediaStream: mic.stream }),
      createPeerConnection,
      onError,
    });
    let failure: unknown;
    const connecting = media
      .connect({ exchangeSdp: exchange })
      .catch((error) => {
        failure = error;
      });
    try {
      await vi.waitFor(() =>
        expect(createPeerConnection).toHaveBeenCalledOnce(),
      );
      mic.track.readyState = 'ended';
      mic.track.dispatchEvent(new Event('ended'));
      await vi.waitFor(() =>
        expect(failure).toEqual(new Error('Voice microphone ended.')),
      );
      expect(media.status).toBe('closed');
      expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
      expect(mic.track.stop).toHaveBeenCalledTimes(owned ? 1 : 0);
      expect(exchange).not.toHaveBeenCalled();
      customized.resolve(peer as unknown as RTCPeerConnection);
      await vi.waitFor(() => expect(peer.close).toHaveBeenCalledOnce());
      expect(peer.createDataChannel).not.toHaveBeenCalled();
      expect(peer.addTrack).not.toHaveBeenCalled();
    } finally {
      customized.resolve(peer as unknown as RTCPeerConnection);
      await connecting;
      media.close();
    }
  },
);

it('creates default audio playback and clears its stream after close', async () => {
  const mic = microphone();
  const peer = new Peer();
  const audio = {
    srcObject: null as MediaStream | null,
    play: vi.fn(async () => {}),
  };
  const createElement = vi.fn(() => audio);
  vi.stubGlobal('document', { createElement });
  try {
    const media = new NativeVoiceWebRTC({
      mediaStream: mic.stream,
      createPeerConnection: () => peer as unknown as RTCPeerConnection,
    });
    await media.connect({ exchangeSdp: async () => 'answer' });
    peer.ontrack?.({ streams: [mic.stream] });
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledOnce());
    expect(createElement).toHaveBeenCalledWith('audio');
    expect(audio.srcObject).toBe(mic.stream);
    media.close();
    expect(audio.srcObject).toBeNull();
    expect(mic.track.stop).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['throw', 'reject'])(
  'closes media when custom browser playback fails by %s',
  async (failure) => {
    const mic = microphone();
    const peer = new Peer();
    const errors = vi.fn();
    const media = new NativeVoiceWebRTC({
      mediaStream: mic.stream,
      createPeerConnection: () => peer as unknown as RTCPeerConnection,
      onRemoteStream: () => {
        const error = new Error('application playback failed');
        if (failure === 'throw') throw error;
        return Promise.reject(error);
      },
      onError: errors,
    });
    await media.connect({ exchangeSdp: async () => 'answer' });
    peer.ontrack!({ streams: [mic.stream] });
    await vi.waitFor(() => expect(media.status).toBe('closed'));
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'Voice audio playback failed.' }),
    );
    expect(peer.close).toHaveBeenCalledOnce();
    expect(mic.track.stop).not.toHaveBeenCalled();
  },
);

it.each(['throw', 'reject'])(
  'isolates passive media observers that %s and preserves application channel handlers',
  async (failure) => {
    const mic = microphone();
    const peer = new Peer();
    const observe = vi.fn(() => {
      const error = new Error('application observation failed');
      if (failure === 'throw') throw error;
      return Promise.reject(error);
    });
    const onMessage = vi.fn();
    const onError = vi.fn();
    const onClose = vi.fn();
    const media = new NativeVoiceWebRTC({
      mediaStream: mic.stream,
      createPeerConnection: () => peer as unknown as RTCPeerConnection,
      onDataChannel: (channel) => {
        channel.onmessage = onMessage;
        channel.onerror = onError;
        channel.onclose = onClose;
      },
      onTransportEvent: observe,
      onError: observe,
    });
    await media.connect({ exchangeSdp: async () => 'answer' });
    peer.channel.dispatchEvent(
      new MessageEvent('message', { data: '{"type":"session.updated"}' }),
    );
    expect(observe).toHaveBeenCalledTimes(1);
    expect(media.status).not.toBe('closed');
    peer.channel.dispatchEvent(new Event('error'));
    expect(media.status).toBe('closed');
    expect(observe).toHaveBeenCalledTimes(2);
    expect(peer.channel.onmessage).toBe(onMessage);
    expect(peer.channel.onerror).toBe(onError);
    expect(peer.channel.onclose).toBe(onClose);
    // Removed SDK listeners cannot report a second failure after retirement.
    peer.channel.dispatchEvent(new Event('error'));
    expect(observe).toHaveBeenCalledTimes(2);
    expect(peer.close).toHaveBeenCalledOnce();
    expect(mic.track.stop).not.toHaveBeenCalled();
    await Promise.resolve();
  },
);

it('preserves synchronous channel setup failures and cleans acquired media', async () => {
  const mic = microphone();
  const peer = new Peer();
  const failure = new Error('application channel setup failed');
  const media = new NativeVoiceWebRTC({
    getUserMedia: async () => mic.stream,
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    onDataChannel: () => {
      throw failure;
    },
  });
  await expect(
    media.connect({ exchangeSdp: async () => 'answer' }),
  ).rejects.toBe(failure);
  expect(peer.close).toHaveBeenCalledOnce();
  expect(mic.track.stop).toHaveBeenCalledOnce();
});

it('does not attach audio after pending custom playback outlives close', async () => {
  const mic = microphone();
  const peer = new Peer();
  const playback = deferred<void>();
  const audio = {
    srcObject: null as MediaStream | null,
    play: vi.fn(async () => {}),
  };
  const media = new NativeVoiceWebRTC({
    mediaStream: mic.stream,
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    onRemoteStream: () => playback.promise,
    audioElement: audio,
  });
  await media.connect({ exchangeSdp: async () => 'answer' });
  peer.ontrack!({ streams: [mic.stream] });
  media.close();
  playback.resolve();
  await playback.promise;
  await Promise.resolve();
  expect(audio.srcObject).toBeNull();
  expect(audio.play).not.toHaveBeenCalled();
});

it('keeps the latest remote stream when playback callbacks finish out of order', async () => {
  const mic = microphone();
  const peer = new Peer();
  const firstStream = microphone().stream;
  const secondStream = microphone().stream;
  const first = deferred<void>();
  const second = deferred<void>();
  const audio = {
    srcObject: null as MediaStream | null,
    play: vi.fn(async () => {}),
  };
  const media = new NativeVoiceWebRTC({
    mediaStream: mic.stream,
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    onRemoteStream: (stream) =>
      stream === firstStream ? first.promise : second.promise,
    audioElement: audio,
  });
  await media.connect({ exchangeSdp: async () => 'answer' });
  try {
    peer.ontrack!({ streams: [firstStream] });
    peer.ontrack!({ streams: [secondStream] });
    second.resolve();
    await second.promise;
    expect(audio.srcObject).toBe(secondStream);
    first.resolve();
    await first.promise;
    expect(audio.srcObject).toBe(secondStream);
    expect(audio.play).toHaveBeenCalledOnce();
  } finally {
    media.close();
  }
  expect(audio.srcObject).toBeNull();
});

it.each([false, true])(
  'cleans attached audio while replacement playback is pending (caller replacement=%s)',
  async (callerReplacement) => {
    const mic = microphone();
    const peer = new Peer();
    const firstStream = microphone().stream;
    const secondStream = microphone().stream;
    const callerStream = microphone().stream;
    const pending = deferred<void>();
    const audio = {
      srcObject: null as MediaStream | null,
      play: vi.fn(async () => {}),
    };
    const media = new NativeVoiceWebRTC({
      mediaStream: mic.stream,
      createPeerConnection: () => peer as unknown as RTCPeerConnection,
      onRemoteStream: (stream) =>
        stream === secondStream ? pending.promise : undefined,
      audioElement: audio,
    });
    await media.connect({ exchangeSdp: async () => 'answer' });
    peer.ontrack!({ streams: [firstStream] });
    await Promise.resolve();
    expect(audio.srcObject).toBe(firstStream);
    peer.ontrack!({ streams: [secondStream] });
    if (callerReplacement) audio.srcObject = callerStream;
    media.close();
    expect(audio.srcObject).toBe(callerReplacement ? callerStream : null);
    pending.resolve();
    await pending.promise;
    expect(audio.srcObject).toBe(callerReplacement ? callerStream : null);
    expect(audio.play).toHaveBeenCalledOnce();
  },
);

it.each(['remote callback', 'audio element'])(
  'keeps newer playback alive when a stale %s rejects',
  async (failureSource) => {
    const mic = microphone();
    const peer = new Peer();
    const firstStream = microphone().stream;
    const secondStream = microphone().stream;
    const first = deferred<void>();
    const errors = vi.fn();
    const audio = {
      srcObject: null as MediaStream | null,
      play: vi.fn((): Promise<void> =>
        failureSource === 'audio element' && audio.srcObject === firstStream
          ? first.promise
          : Promise.resolve(),
      ),
    };
    const media = new NativeVoiceWebRTC({
      mediaStream: mic.stream,
      createPeerConnection: () => peer as unknown as RTCPeerConnection,
      onRemoteStream: (stream) =>
        failureSource === 'remote callback' && stream === firstStream
          ? first.promise
          : undefined,
      audioElement: audio,
      onError: errors,
    });
    await media.connect({ exchangeSdp: async () => 'answer' });
    try {
      peer.ontrack!({ streams: [firstStream] });
      await Promise.resolve();
      peer.ontrack!({ streams: [secondStream] });
      await Promise.resolve();
      expect(audio.srcObject).toBe(secondStream);
      first.reject(new Error('stale playback failed'));
      // Join the rejection and allow any scheduled media retirement to finish.
      await first.promise.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(media.status).not.toBe('closed');
      expect(audio.srcObject).toBe(secondStream);
      expect(errors).not.toHaveBeenCalled();
      expect(peer.close).not.toHaveBeenCalled();
    } finally {
      media.close();
    }
    expect(audio.srcObject).toBeNull();
    expect(mic.track.stop).not.toHaveBeenCalled();
  },
);

it('closes media when the current audio element playback rejects', async () => {
  const mic = microphone();
  const peer = new Peer();
  const errors = vi.fn();
  const audio = {
    srcObject: null as MediaStream | null,
    play: vi.fn(async () => {
      throw new Error('current playback failed');
    }),
  };
  const media = new NativeVoiceWebRTC({
    mediaStream: mic.stream,
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    audioElement: audio,
    onError: errors,
  });
  await media.connect({ exchangeSdp: async () => 'answer' });
  peer.ontrack!({ streams: [microphone().stream] });
  await vi.waitFor(() => expect(media.status).toBe('closed'));
  expect(errors).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'Voice audio playback failed.' }),
  );
  expect(peer.close).toHaveBeenCalledOnce();
  expect(audio.srcObject).toBeNull();
  expect(mic.track.stop).not.toHaveBeenCalled();
});
