import {
  resolvePortableVoiceApiKey,
  type PortableVoiceApiKey,
} from './portable-credentials';
import {
  PortableVoiceSession,
  type PortableVoiceControl,
  type PortableVoiceOptions,
} from './portable-session';
import {
  listenVoiceChannel,
  type NativeVoiceDataChannel,
  type VoiceSdpExchange,
} from './webrtc';

interface PortableVoiceDataChannel extends NativeVoiceDataChannel {
  readonly readyState: string;
  send(frame: string): void;
}
interface MediaCallbacks {
  onDataChannel(channel: NativeVoiceDataChannel): void;
  onTransportEvent(event: unknown): void;
  onError(error: Error): void;
}
interface MediaConnection {
  connect(options: { exchangeSdp: VoiceSdpExchange }): Promise<void>;
  close(): void;
}

function providerCallId(response: Response, endpoint: URL): string | undefined {
  const location = response.headers?.get('Location');
  // Fetch joins repeated headers with commas, even after a query.
  if (!location || /[^\x21-\x7e]|[,\\#]|%(?![\da-f]{2})/i.test(location))
    return;
  // URL would silently encode malformed query text. Accept only URI query characters.
  const reference =
    /^(?:(?:https:)?\/\/[^/@%?]+(?=\/))?(\/(?!\/)[^?]*|[^/:?]+(?:\/[^?]*)?)(?:\?[\w.!$%&'()*+/:;=?@~-]*)?$/i.exec(
      location,
    )?.[1];
  if (!reference || /%2f|%5c/i.test(reference)) return;
  // Resolve relative paths against the request directory without normalizing dot segments.
  const path = reference.startsWith('/')
    ? reference
    : endpoint.pathname.slice(0, endpoint.pathname.lastIndexOf('/') + 1) +
      reference;
  try {
    const url = new URL(location, endpoint);
    // Normalize the authority, but reject rewritten paths such as ../calls.
    if (
      url.origin !== endpoint.origin ||
      url.username ||
      url.password ||
      url.pathname !== path
    )
      return;
  } catch {
    return;
  }

  const slash = path.lastIndexOf('/');
  const collection = path.slice(0, slash);
  const id = path.slice(slash + 1);
  if (!/^rtc_[\w-]+$/.test(id)) return;
  if (
    collection === endpoint.pathname.replace(/\/$/, '') ||
    collection === '/v1/realtime/calls' ||
    collection === '/v1/calls'
  )
    return id;
}

/** Shared direct-client connection; media and Rust control stay application-owned. */
export async function connectPortableVoiceWebRTC<Media extends MediaConnection>(
  options: {
    control: PortableVoiceControl;
    apiKey: PortableVoiceApiKey;
    useInsecureApiKey?: boolean;
    agent: PortableVoiceOptions;
    media: {
      enableAudio?: false;
      onDataChannel?: (channel: NativeVoiceDataChannel) => void;
      onTransportEvent?: (event: unknown) => void;
      onError?: (error: Error) => void;
    };
    callUrl?: string;
    signal?: AbortSignal;
  },
  createMedia: (callbacks: MediaCallbacks) => Media,
): Promise<{ session: PortableVoiceSession; media: Media; callId?: string }> {
  if (options.signal?.aborted)
    throw options.signal.reason ?? new Error('Voice connection aborted.');
  const apiKey = await resolvePortableVoiceApiKey(
    options.apiKey,
    options.signal,
  );
  if (options.signal?.aborted)
    throw options.signal.reason ?? new Error('Voice connection aborted.');
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]+$/.test(apiKey))
    throw new TypeError(
      'Voice credential must be nonempty text without whitespace or control characters.',
    );
  const isClientKey = apiKey.startsWith('ek_') && apiKey.length > 3;
  if (!isClientKey && options.useInsecureApiKey !== true)
    throw new TypeError(
      'Browser voice requires an ephemeral client key. To explicitly use a regular API key, set useInsecureApiKey: true.',
    );
  const sessionConfig = isClientKey
    ? undefined
    : JSON.stringify({ type: 'realtime', model: options.agent.model });
  const endpoint = new URL(
    options.callUrl ?? 'https://api.openai.com/v1/realtime/calls',
  );
  if (endpoint.protocol !== 'https:')
    throw new TypeError('Provider call URL must use https.');
  let channel: PortableVoiceDataChannel | undefined;
  let removeOpenListener: (() => void) | undefined;
  let openResolve!: () => void;
  let openReject!: (error: unknown) => void;
  const opened = new Promise<void>((resolve, reject) => {
    openResolve = resolve;
    openReject = reject;
  });
  void opened.catch(() => {});
  const session = new PortableVoiceSession(
    options.control,
    {
      clearOutputAudioOnInterrupt: options.media.enableAudio !== false,
      async send(frame) {
        await opened;
        if (!channel || channel.readyState !== 'open')
          throw new Error('Voice data channel is not open.');
        channel.send(frame);
      },
      close() {
        openReject(new Error('Voice data channel closed.'));
        removeOpenListener?.();
        removeOpenListener = undefined;
        options.signal?.removeEventListener('abort', abort);
        media.close();
      },
    },
    options.agent,
  );
  const abort = () =>
    session.fail(
      options.signal?.reason ?? new Error('Voice connection aborted.'),
    );
  const media = createMedia({
    onDataChannel(dataChannel) {
      channel = dataChannel as PortableVoiceDataChannel;
      removeOpenListener = listenVoiceChannel(channel, 'open', openResolve);
      if (channel.readyState === 'open') openResolve();
      options.media.onDataChannel?.(channel);
    },
    onTransportEvent(event) {
      session.receive(event);
      return options.media.onTransportEvent?.(event);
    },
    onError(error) {
      session.fail(error);
      return options.media.onError?.(error);
    },
  });
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    let callId: string | undefined;
    await media.connect({
      exchangeSdp: async (offer, signal) => {
        let body: string | FormData = offer;
        if (!isClientKey) {
          body = new FormData();
          body.set('sdp', offer);
          body.set('session', sessionConfig!);
        }
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            ...(isClientKey ? { 'Content-Type': 'application/sdp' } : {}),
          },
          body,
          signal,
          redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`Voice SDP exchange failed (${response.status}).`);
        }
        callId = providerCallId(response, endpoint);
        return response.text();
      },
    });
    await session.start();
    return callId ? { session, media, callId } : { session, media };
  } catch (error) {
    try {
      await session.close();
    } catch {
      // Preserve the opening error while releasing the acquired media.
    }
    throw error;
  }
}
