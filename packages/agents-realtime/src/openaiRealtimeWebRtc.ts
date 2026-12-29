/// <reference lib="dom" />

import { isBrowserEnvironment } from '@openai/agents-core/_shims';
import {
  RealtimeTransportLayer,
  RealtimeTransportLayerConnectOptions,
} from './transportLayer';

import { UserError } from '@openai/agents-core';
import logger from './logger';
import { RealtimeClientMessage, RealtimeSessionConfig } from './clientMessages';
import {
  OpenAIRealtimeBase,
  OpenAIRealtimeBaseOptions,
} from './openaiRealtimeBase';
import { parseRealtimeEvent } from './openaiRealtimeEvents';
import { ResponseCreateSequencer } from './responseCreateSequencer';
import { HEADERS } from './utils';

const PEER_CONNECTION_DISCONNECTED_GRACE_MS = 5000;

/**
 * The connection state of the WebRTC connection.
 */
export type WebRTCState =
  | {
      status: 'disconnected';
      peerConnection: undefined;
      dataChannel: undefined;
      callId: string | undefined;
    }
  | {
      status: 'connecting';
      peerConnection: RTCPeerConnection;
      dataChannel: RTCDataChannel;
      callId: string | undefined;
    }
  | {
      status: 'connected';
      peerConnection: RTCPeerConnection;
      dataChannel: RTCDataChannel;
      callId: string | undefined;
    };

/**
 * The options for the OpenAI Realtime WebRTC transport layer.
 */
export type OpenAIRealtimeWebRTCOptions = {
  /**
   * Override of the base URL for the Realtime API
   */
  baseUrl?: string;
  /**
   * The audio element to use for audio playback. If not provided, a new audio element will be
   * created.
   */
  audioElement?: HTMLAudioElement;
  /**
   * The media stream to use for audio input. If not provided, the default microphone will be used.
   *
   * A stream you pass here stays owned by your application. `close()` will not stop its tracks,
   * so the stream remains usable for a level meter, a recorder, or a later reconnect. Keep a
   * reference to it and call `stop()` on its tracks once you are actually done with it, otherwise
   * the microphone stays open after the session ends. A microphone the transport opens for you
   * because this option is omitted is still stopped by `close()`.
   */
  mediaStream?: MediaStream;
  /**
   * **Important**: Do not use this option unless you know what you are doing.
   *
   * Whether to use an insecure API key. This has to be set if you are trying to use a regular
   * OpenAI API key instead of a client ephemeral key.
   * @see https://platform.openai.com/docs/guides/realtime#creating-an-ephemeral-token
   */
  useInsecureApiKey?: boolean;
  /**
   * Optional hook invoked with the freshly created peer connection. Returning a
   * different connection will override the one created by the transport layer.
   * This is called right before the offer is created and can be asynchronous.
   */
  changePeerConnection?: (
    peerConnection: RTCPeerConnection,
  ) => RTCPeerConnection | Promise<RTCPeerConnection>;
} & OpenAIRealtimeBaseOptions;

/**
 * Transport layer that's handling the connection between the client and OpenAI's Realtime API
 * via WebRTC. While this transport layer is designed to be used within a RealtimeSession, it can
 * also be used standalone if you want to have a direct connection to the Realtime API.
 *
 * Unless you specify a `mediaStream` or `audioElement` option, the transport layer will
 * automatically configure the microphone and audio output to be used by the session.
 */
export class OpenAIRealtimeWebRTC
  extends OpenAIRealtimeBase
  implements RealtimeTransportLayer
{
  #url: string;
  #state: WebRTCState = {
    status: 'disconnected',
    peerConnection: undefined,
    dataChannel: undefined,
    callId: undefined,
  };
  #useInsecureApiKey: boolean;
  #cancelOngoingResponse = false;
  #muted = false;
  #ownedAudioTracks: MediaStreamTrack[] = [];
  #audioPlaybackHandler: ((event: RTCTrackEvent) => void) | undefined;
  #detachDataChannelHandlers: (() => void) | undefined;
  #connectPromise: Promise<void> | undefined;
  #cancelConnectionAttempt: (() => void) | undefined;
  #connectAttemptId = 0;
  #peerConnectionDisconnectedTimeout: ReturnType<typeof setTimeout> | undefined;
  #responseCreateSequencer = new ResponseCreateSequencer(
    (event) => this.#sendEventNow(event),
    (error) => this._onError(error),
  );

  #reportError(error: unknown) {
    try {
      this._onError(error);
    } catch {
      // Error observers must not interrupt connection state cleanup.
    }
  }

  #cleanupFailedConnection(error: unknown, reportError = true) {
    let cleanupFailed = false;
    let cleanupError: unknown;
    try {
      this.close();
    } catch (caughtError) {
      cleanupFailed = true;
      cleanupError = caughtError;
    }

    if (reportError) {
      this.#reportError(error);
    }
    if (cleanupFailed) {
      this.#reportError(cleanupError);
    }
  }

  constructor(private readonly options: OpenAIRealtimeWebRTCOptions = {}) {
    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('WebRTC is not supported in this environment');
    }
    super(options);
    this.#url = options.baseUrl ?? `https://api.openai.com/v1/realtime/calls`;
    this.#useInsecureApiKey = options.useInsecureApiKey ?? false;
  }

  /**
   * The current call ID of the WebRTC connection.
   */
  get callId() {
    return this.#state.callId;
  }

  /**
   * The current status of the WebRTC connection.
   */
  get status() {
    return this.#state.status;
  }

  /**
   * The current connection state of the WebRTC connection including the peer connection and data
   * channel.
   */
  get connectionState(): WebRTCState {
    return this.#state;
  }

  /**
   * Whether the session is muted.
   */
  get muted(): boolean {
    return this.#muted;
  }

  /**
   * Connect to the Realtime API. This will establish the connection to the OpenAI Realtime API
   * via WebRTC.
   *
   * If you are using a browser, the transport layer will also automatically configure the
   * microphone and audio output to be used by the session.
   *
   * @param options - The options for the connection.
   */
  async connect(options: RealtimeTransportLayerConnectOptions) {
    if (this.#state.status === 'connected') {
      return;
    }

    if (this.#connectPromise) {
      return this.#connectPromise;
    }

    if (this.#state.status === 'connecting') {
      logger.warn(
        'Realtime connection already in progress but no promise found',
      );
      return;
    }

    const previousModel = this.currentModel;
    const model = options.model ?? previousModel;
    this.currentModel = model;
    const baseUrl = options.url ?? this.#url;
    const attemptId = ++this.#connectAttemptId;
    let resolveConnection: () => void;
    let rejectConnection: (reason?: unknown) => void;
    const connectionReady = new Promise<void>((resolve, reject) => {
      resolveConnection = resolve;
      rejectConnection = reject;
    });
    let shouldRestoreModel = true;
    const isActiveAttempt = () => this.#connectAttemptId === attemptId;
    const releaseConnectionAttempt = () => {
      if (!isActiveAttempt()) {
        return false;
      }

      if (shouldRestoreModel) {
        this.currentModel = previousModel;
      }
      this.#connectPromise = undefined;
      this.#cancelConnectionAttempt = undefined;
      this.#connectAttemptId += 1;
      return true;
    };

    const prepareConnection = async () => {
      let apiKey: string | undefined;
      try {
        apiKey = await this._getApiKey(options);
      } catch (error) {
        releaseConnectionAttempt();
        rejectConnection(error);
        return;
      }
      if (!isActiveAttempt()) {
        return;
      }

      const isClientKey =
        typeof apiKey === 'string' && apiKey.startsWith('ek_');
      if (isBrowserEnvironment() && !this.#useInsecureApiKey && !isClientKey) {
        releaseConnectionAttempt();
        rejectConnection(
          new UserError(
            'Using the WebRTC connection in a browser environment requires an ephemeral client key. If you need to use a regular API key, use the WebSocket transport or set the `useInsecureApiKey` option to true.',
          ),
        );
        return;
      }

      try {
        const userSessionConfig: Partial<RealtimeSessionConfig> = {
          ...(options.initialSessionConfig || {}),
          model: this.currentModel,
        };

        const connectionUrl = new URL(baseUrl);

        let peerConnection: RTCPeerConnection = new RTCPeerConnection();
        const dataChannel = peerConnection.createDataChannel('oai-events');
        let callId: string | undefined = undefined;

        const attachConnectionStateHandler = (
          connection: RTCPeerConnection,
        ) => {
          connection.onconnectionstatechange = () => {
            this.#handlePeerConnectionStateChange(connection);
          };
        };
        attachConnectionStateHandler(peerConnection);

        this.#state = {
          status: 'connecting',
          peerConnection,
          dataChannel,
          callId,
        };
        this.emit('connection_change', this.#state.status);
        if (
          this.#connectAttemptId !== attemptId ||
          this.#state.dataChannel !== dataChannel
        ) {
          throw new Error('Connection closed before setup completed');
        }

        const attachDataChannelHandlers = (dataChannel: RTCDataChannel) => {
          let detachOpenHandlers: (() => void) | undefined;
          const onOpen = () => {
            if (
              this.#connectAttemptId !== attemptId ||
              this.#state.dataChannel !== dataChannel
            ) {
              return;
            }

            this.#state = {
              status: 'connecting',
              peerConnection,
              dataChannel,
              callId,
            };

            // Wait for session.updated acknowledgement before resolving connect().
            // Without this, audio can flow to the server before config (instructions,
            // tools, modalities) is applied, causing the server to use defaults.
            let settled = false;
            // eslint-disable-next-line prefer-const -- declared before finish() to avoid TDZ if a callback fires synchronously
            let timeoutId: ReturnType<typeof setTimeout> | undefined;
            const removeConfigAckListeners = () => {
              if (timeoutId !== undefined) clearTimeout(timeoutId);
              dataChannel.removeEventListener('message', onConfigAck);
            };
            const fail = (
              error: unknown,
              cleanupTransport = true,
              reportError = true,
            ) => {
              if (settled) return;
              settled = true;
              removeConfigAckListeners();
              rejectConnection(error);
              const released = releaseConnectionAttempt();
              if (
                cleanupTransport &&
                released &&
                this.#state.dataChannel === dataChannel
              ) {
                this.#cleanupFailedConnection(error, reportError);
              } else if (cleanupTransport && reportError) {
                this.#reportError(error);
              }
            };
            this.#cancelConnectionAttempt = () => {
              fail(
                new Error(
                  'Connection closed before session config was acknowledged',
                ),
                false,
              );
            };
            const isActiveConnection = () =>
              this.#connectAttemptId === attemptId &&
              this.#state.status === 'connected' &&
              this.#state.dataChannel === dataChannel &&
              dataChannel.readyState === 'open';
            const finish = () => {
              if (settled) return;
              removeConfigAckListeners();
              // Reject if the transport was closed/errored while waiting,
              // the dataChannel is no longer open, or a different connection
              // attempt is now active (stale timeout from an earlier connect).
              if (
                this.#state.status !== 'connecting' ||
                this.#state.dataChannel !== dataChannel ||
                dataChannel.readyState !== 'open'
              ) {
                const error = new Error(
                  'Connection closed before session config was acknowledged',
                );
                fail(error);
                return;
              }
              this.#state = {
                status: 'connected',
                peerConnection,
                dataChannel,
                callId,
              };
              if (this.#connectAttemptId === attemptId) {
                this.#connectPromise = undefined;
              }
              try {
                this.emit('connection_change', this.#state.status);
                if (!isActiveConnection()) {
                  fail(
                    new Error(
                      'Connection closed before session config was acknowledged',
                    ),
                  );
                  return;
                }
                this._onOpen();
                if (!isActiveConnection()) {
                  fail(
                    new Error(
                      'Connection closed before session config was acknowledged',
                    ),
                  );
                  return;
                }
              } catch (error) {
                fail(error);
                return;
              }
              shouldRestoreModel = false;
              if (isActiveAttempt()) {
                this.#cancelConnectionAttempt = undefined;
              }
              settled = true;
              resolveConnection();
            };
            const onConfigAck = (ackEvent: MessageEvent) => {
              const { data: parsed } = parseRealtimeEvent(ackEvent);
              if (parsed?.type === 'session.updated') {
                finish();
              }
            };
            const onClose = () => {
              if (
                !isActiveAttempt() ||
                this.#state.dataChannel !== dataChannel
              ) {
                return;
              }
              if (settled) {
                this.close();
              } else {
                finish();
              }
            };
            timeoutId = setTimeout(() => {
              if (!settled) {
                logger.warn(
                  'Timed out waiting for session.updated ack — resolving connect() anyway',
                );
                finish();
              }
            }, 5000);
            dataChannel.addEventListener('message', onConfigAck);
            dataChannel.addEventListener('close', onClose);

            // Register the general message handler AFTER onConfigAck so that
            // finish() resolves connect() before _onMessage emits the
            // session.updated event to external listeners.
            const onMessage = (event: MessageEvent) => {
              if (
                this.#connectAttemptId !== attemptId ||
                this.#state.dataChannel !== dataChannel
              ) {
                return;
              }
              const { data: parsed } = parseRealtimeEvent(event);
              if (parsed?.type === 'error' && !settled) {
                // A server rejection during setup must not become a successful
                // connection through the acknowledgement timeout fallback.
                fail(parsed, true, false);
                this._onMessage(event);
                return;
              }
              // Listeners can interrupt synchronously as soon as they see the response.
              if (
                parsed?.type === 'response.created' &&
                this.#responseCreateSequencer.markResponseCreated(
                  parsed.response,
                )
              ) {
                this.#cancelOngoingResponse = true;
              }
              this._onMessage(event);
              if (
                this.#connectAttemptId !== attemptId ||
                this.#state.dataChannel !== dataChannel
              ) {
                return;
              }
              if (!parsed) {
                return;
              }

              if (parsed.type === 'error') {
                this.#responseCreateSequencer.handleResponseCreateError(parsed);
              }

              if (
                parsed.type === 'response.done' &&
                this.#responseCreateSequencer.markResponseDone(
                  parsed.response.id,
                )
              ) {
                this.#cancelOngoingResponse = false;
              }

              if (parsed.type === 'session.created') {
                this._tracingConfig =
                  'tracing' in parsed.session
                    ? (parsed.session.tracing ?? null)
                    : null;
                // Trying to turn on tracing after the session is created
                const tracingConfig =
                  typeof userSessionConfig.tracing === 'undefined'
                    ? 'auto'
                    : userSessionConfig.tracing;
                this._updateTracingConfig(tracingConfig);
              }
            };
            dataChannel.addEventListener('message', onMessage);
            detachOpenHandlers = () => {
              removeConfigAckListeners();
              dataChannel.removeEventListener('message', onMessage);
              dataChannel.removeEventListener('close', onClose);
            };

            try {
              this.updateSessionConfig(userSessionConfig);
            } catch (error) {
              fail(error);
            }
          };

          const onError = (event: Event) => {
            if (
              this.#connectAttemptId !== attemptId ||
              this.#state.dataChannel !== dataChannel
            ) {
              return;
            }
            rejectConnection(event);
            releaseConnectionAttempt();
            this.#cleanupFailedConnection(event);
          };
          dataChannel.addEventListener('open', onOpen);
          dataChannel.addEventListener('error', onError);
          return () => {
            dataChannel.removeEventListener('open', onOpen);
            dataChannel.removeEventListener('error', onError);
            detachOpenHandlers?.();
          };
        };
        this.#detachDataChannelHandlers =
          attachDataChannelHandlers(dataChannel);

        // set up audio playback
        const audioElement =
          this.options.audioElement ?? document.createElement('audio');
        audioElement.autoplay = true;
        this.#audioPlaybackHandler = (event) => {
          audioElement.srcObject = event.streams[0];
        };
        peerConnection.ontrack = this.#audioPlaybackHandler;

        // get microphone stream
        const stream =
          this.options.mediaStream ??
          (await navigator.mediaDevices.getUserMedia({
            audio: true,
          }));
        if (!isActiveAttempt()) {
          if (!this.options.mediaStream) {
            for (const track of stream.getAudioTracks()) {
              try {
                track.stop();
              } catch (error) {
                this.#reportError(error);
              }
            }
          }
          return;
        }
        const audioTracks = stream.getAudioTracks();
        if (!this.options.mediaStream) {
          this.#ownedAudioTracks = audioTracks;
        }
        peerConnection.addTrack(audioTracks[0]);

        if (this.options.changePeerConnection) {
          const originalPeerConnection = peerConnection;
          const changedPeerConnection =
            await this.options.changePeerConnection(peerConnection);
          if (!isActiveAttempt()) {
            return;
          }
          if (originalPeerConnection !== changedPeerConnection) {
            const detachOriginalHandlers = this.#detachDataChannelHandlers;
            let replacementChannel: RTCDataChannel;
            try {
              replacementChannel =
                changedPeerConnection.createDataChannel('oai-events');
            } catch (error) {
              try {
                changedPeerConnection.close();
              } catch (cleanupError) {
                this.#reportError(cleanupError);
              }
              throw error;
            }
            peerConnection = changedPeerConnection;
            this.#state = {
              ...this.#state,
              peerConnection,
              dataChannel: replacementChannel,
            };
            try {
              this.#detachDataChannelHandlers =
                attachDataChannelHandlers(replacementChannel);
              if (!peerConnection.ontrack) {
                peerConnection.ontrack = this.#audioPlaybackHandler;
              }
              attachConnectionStateHandler(peerConnection);
              const senderTracks = peerConnection
                .getSenders()
                .map((sender) => sender.track);
              const ownedAudioTracks = this.#ownedAudioTracks;
              this.#ownedAudioTracks = ownedAudioTracks.filter((track) =>
                senderTracks.includes(track),
              );
              for (const track of ownedAudioTracks) {
                if (!senderTracks.includes(track)) {
                  try {
                    track.stop();
                  } catch (error) {
                    this.#reportError(error);
                  }
                }
              }
            } finally {
              detachOriginalHandlers?.();
              originalPeerConnection.onconnectionstatechange = null;
              if (
                originalPeerConnection.ontrack === this.#audioPlaybackHandler
              ) {
                originalPeerConnection.ontrack = null;
              }
              try {
                dataChannel.close();
              } finally {
                originalPeerConnection.close();
              }
            }
          } else {
            attachConnectionStateHandler(peerConnection);
          }
        }
        if (this.#muted) {
          this.mute(true);
        }

        const offer = await peerConnection.createOffer();
        if (!isActiveAttempt()) {
          return;
        }
        await peerConnection.setLocalDescription(offer);
        if (!isActiveAttempt()) {
          return;
        }

        if (!offer.sdp) {
          throw new Error('Failed to create offer');
        }

        const sdpResponse = await fetch(connectionUrl, {
          method: 'POST',
          body: offer.sdp,
          headers: {
            'Content-Type': 'application/sdp',
            Authorization: `Bearer ${apiKey}`,
            'X-OpenAI-Agents-SDK': HEADERS['X-OpenAI-Agents-SDK'],
          },
        });
        if (!isActiveAttempt()) {
          return;
        }

        if (!sdpResponse.ok) {
          // Without this the error body is passed to setRemoteDescription and
          // surfaces as an opaque "Failed to parse SessionDescription", hiding
          // the real cause (e.g. insufficient_quota, invalid ephemeral key).
          const detail = await readSdpErrorDetail(sdpResponse);
          if (!isActiveAttempt()) {
            return;
          }
          throw new Error(
            `Realtime call request failed with status ${sdpResponse.status}${detail}`,
          );
        }

        callId = sdpResponse.headers?.get('Location')?.split('/').pop();
        this.#state = { ...this.#state, callId };

        const answerSdp = await sdpResponse.text();
        if (!isActiveAttempt()) {
          return;
        }
        const answer: RTCSessionDescriptionInit = {
          type: 'answer',
          sdp: answerSdp,
        };

        await peerConnection.setRemoteDescription(answer);
      } catch (error) {
        rejectConnection(error);
        if (releaseConnectionAttempt()) {
          this.#cleanupFailedConnection(error);
        } else {
          this.#reportError(error);
        }
      }
    };

    this.#cancelConnectionAttempt = () => {
      rejectConnection(new Error('Connection closed before setup completed'));
      releaseConnectionAttempt();
    };
    this.#connectPromise = connectionReady.finally(() => {
      // Only clear if this is still the active connection attempt.
      // A newer connect() may have already replaced #connectPromise.
      if (this.#connectAttemptId === attemptId) {
        this.#connectPromise = undefined;
        this.#cancelConnectionAttempt = undefined;
      }
    });
    void prepareConnection();
    return this.#connectPromise;
  }

  /**
   * Send an event to the Realtime API. This will stringify the event and send it directly to the
   * API. This can be used if you want to take control over the connection and send events manually.
   *
   * @param event - The event to send.
   */
  sendEvent(event: RealtimeClientMessage): void {
    this.#assertConnected();

    if (event.type === 'response.create') {
      this.#responseCreateSequencer.requestResponseCreate(event, {
        manual: true,
      });
      return;
    }

    if (event.type === 'response.cancel') {
      this.#responseCreateSequencer.beginCancelResponse(event.response_id);
    }

    this.#sendEventNow(event);
  }

  override requestResponse(response?: Record<string, any>): void {
    this.#assertConnected();
    this.#responseCreateSequencer.requestResponseCreate(
      {
        type: 'response.create',
        ...(response ? { response } : {}),
      },
      { manual: response !== undefined },
    );
  }

  #assertConnected(): void {
    if (
      !this.#state.dataChannel ||
      this.#state.dataChannel.readyState !== 'open'
    ) {
      throw new Error(
        'WebRTC data channel is not connected. Make sure you call `connect()` before sending events.',
      );
    }
  }

  #sendEventNow(event: RealtimeClientMessage): void {
    this.#assertConnected();
    this.#state.dataChannel!.send(JSON.stringify(event));
  }

  #handlePeerConnectionStateChange(connection: RTCPeerConnection): void {
    if (this.#state.peerConnection !== connection) {
      return;
    }

    switch (connection.connectionState) {
      case 'connected':
        this.#clearPeerConnectionDisconnectedTimeout();
        break;
      case 'disconnected':
        this.#schedulePeerConnectionDisconnectedClose(connection);
        break;
      case 'failed':
      case 'closed':
        this.#clearPeerConnectionDisconnectedTimeout();
        this.close();
        break;
      // 'new' and 'connecting' are intermediate states and do not require action here.
    }
  }

  #schedulePeerConnectionDisconnectedClose(
    connection: RTCPeerConnection,
  ): void {
    this.#clearPeerConnectionDisconnectedTimeout();
    this.#peerConnectionDisconnectedTimeout = setTimeout(() => {
      if (
        this.#state.peerConnection === connection &&
        connection.connectionState === 'disconnected'
      ) {
        this.close();
      }
    }, PEER_CONNECTION_DISCONNECTED_GRACE_MS);
  }

  #clearPeerConnectionDisconnectedTimeout(): void {
    if (this.#peerConnectionDisconnectedTimeout === undefined) {
      return;
    }

    clearTimeout(this.#peerConnectionDisconnectedTimeout);
    this.#peerConnectionDisconnectedTimeout = undefined;
  }

  /**
   * Mute or unmute the session.
   * @param muted - Whether to mute the session.
   */
  mute(muted: boolean) {
    this.#muted = muted;
    if (this.#state.peerConnection) {
      const peerConnection = this.#state.peerConnection;
      peerConnection.getSenders().forEach((sender) => {
        if (sender.track?.kind === 'audio') {
          sender.track.enabled = !muted;
        }
      });
    }
  }

  protected override _afterAudioDoneEvent() {
    this.#cancelOngoingResponse = false;
  }

  /**
   * Close the connection to the Realtime API and disconnects the underlying WebRTC connection.
   */
  close() {
    this.#clearPeerConnectionDisconnectedTimeout();
    this.#cancelConnectionAttempt?.();
    const { dataChannel, peerConnection } = this.#state;
    const ownedAudioTracks = this.#ownedAudioTracks;
    const audioPlaybackHandler = this.#audioPlaybackHandler;
    const detachDataChannelHandlers = this.#detachDataChannelHandlers;
    this.#ownedAudioTracks = [];
    this.#audioPlaybackHandler = undefined;
    this.#detachDataChannelHandlers = undefined;
    const shouldNotify = this.#state.status !== 'disconnected';

    this.#state = {
      status: 'disconnected',
      peerConnection: undefined,
      dataChannel: undefined,
      callId: undefined,
    };

    let cleanupError: unknown;
    const runCleanup = (cleanup: () => void) => {
      try {
        cleanup();
      } catch (error) {
        cleanupError ??= error;
      }
    };

    runCleanup(() => this.#responseCreateSequencer.releaseWaiters());
    this.#cancelOngoingResponse = false;
    runCleanup(() => detachDataChannelHandlers?.());
    if (dataChannel) {
      runCleanup(() => dataChannel.close());
    }

    for (const track of ownedAudioTracks) {
      runCleanup(() => track.stop());
    }

    if (peerConnection) {
      runCleanup(() => {
        peerConnection.onconnectionstatechange = null;
      });
      runCleanup(() => {
        if (peerConnection.ontrack === audioPlaybackHandler) {
          peerConnection.ontrack = null;
        }
      });
      runCleanup(() => peerConnection.close());
    }

    if (shouldNotify) {
      runCleanup(() => this.emit('connection_change', this.#state.status));
      runCleanup(() => this._onClose());
    }

    if (cleanupError) {
      throw cleanupError;
    }
  }

  /**
   * Interrupt the current response if one is ongoing and clear the audio buffer so that the agent
   * stops talking.
   */
  interrupt() {
    if (
      this.#cancelOngoingResponse &&
      this.#responseCreateSequencer.beginCancelResponse()
    ) {
      this.#sendEventNow({
        type: 'response.cancel',
      });
      this.#cancelOngoingResponse = false;
    }

    this.#sendEventNow({
      type: 'output_audio_buffer.clear',
    });
  }
}

async function readSdpErrorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (text) {
      try {
        const message = JSON.parse(text)?.error?.message;
        if (typeof message === 'string' && message) {
          return `: ${message}`;
        }
      } catch {
        // Non-JSON body — fall through to the raw text below.
      }
      return `: ${text}`;
    }
  } catch {
    // Ignore response body read failures and use the status text below.
  }

  return response.statusText ? `: ${response.statusText}` : '';
}
