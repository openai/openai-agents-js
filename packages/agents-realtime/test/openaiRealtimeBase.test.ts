import type OpenAI from 'openai';
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  expectTypeOf,
} from 'vitest';
import type { MessageEvent as WebSocketMessageEvent } from 'ws';
import type {
  RealtimeClientMessage,
  RealtimeSessionConfig,
  RealtimeSessionEventTypes,
} from '../src';
import { waitForEvent } from './realtimeSessionTestUtils';
import {
  DEFAULT_OPENAI_REALTIME_SESSION_CONFIG,
  OpenAIRealtimeBase,
} from '../src/openaiRealtimeBase';
import { OpenAIRealtimeWebSocket } from '../src/openaiRealtimeWebsocket';
import { OpenAIRealtimeSIP } from '../src/openaiRealtimeSip';
import logger from '../src/logger';
import { responseDoneEventSchema } from '../src/openaiRealtimeEvents';
import { hostedMcpTool, tool } from '@openai/agents-core';
import { z } from 'zod';
import { RealtimeAgent } from '../src/realtimeAgent';
import { RealtimeSession } from '../src/realtimeSession';
import type { RealtimeTransportLayer } from '../src/transportLayer';

class TestBase extends OpenAIRealtimeBase {
  status: 'connected' | 'disconnected' | 'connecting' | 'disconnecting' =
    'connected';
  events: RealtimeClientMessage[] = [];
  afterAudioDoneCalled = 0;
  connect = vi.fn<RealtimeTransportLayer['connect']>(async () => {});
  sendEvent(event: RealtimeClientMessage) {
    this.events.push(event);
  }
  mute = vi.fn();
  close = vi.fn();
  interrupt = vi.fn();
  get muted() {
    return false;
  }

  protected _afterAudioDoneEvent(): void {
    this.afterAudioDoneCalled += 1;
  }
}

class VoidMessageOverrideTransport extends TestBase {
  protected override _onMessage(
    event: MessageEvent | WebSocketMessageEvent,
  ): void {
    super._onMessage(event);
  }
}

function createToolCall() {
  return {
    type: 'function_call' as const,
    id: '1',
    callId: 'c1',
    name: 'tool',
    arguments: '{}',
    responseId: 'response-1',
  };
}

describe('session payload defaults', () => {
  const build = () => new OpenAIRealtimeWebSocket().buildSessionPayload({});

  it('isolates edits from earlier and later WebSocket payloads and SDK defaults', () => {
    const defaults = structuredClone(DEFAULT_OPENAI_REALTIME_SESSION_CONFIG);
    const earlier = build();
    const baseline = structuredClone(earlier);
    const payload = build();

    payload.audio.input.format.rate = 8000;
    payload.audio.output.format.type = 'audio/pcmu';
    payload.audio.input.turn_detection.create_response = false;
    payload.audio.input.transcription.language = 'en';
    payload.output_modalities[0] = 'text';

    expect(earlier).toEqual(baseline);
    expect(build()).toEqual(baseline);
    expect(DEFAULT_OPENAI_REALTIME_SESSION_CONFIG).toEqual(defaults);
  });

  it('isolates SIP payloads with only a voice override', async () => {
    const agent = new RealtimeAgent({ name: 'Assistant' });
    const payload = await OpenAIRealtimeSIP.buildInitialConfig(agent, {
      config: { audio: { output: { voice: 'marin' } } },
    });
    payload.audio.input.turn_detection.eagerness = 'high';

    const next = await OpenAIRealtimeSIP.buildInitialConfig(agent);
    expect(next.audio.input.turn_detection).toEqual({ type: 'semantic_vad' });
    expect(build().audio.input.turn_detection).toEqual({
      type: 'semantic_vad',
    });
  });
});

describe('OpenAIRealtimeBase helpers', () => {
  beforeEach(() => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    vi.spyOn(logger, 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolves api keys from options', async () => {
    const base = new TestBase({ apiKey: () => 'fromCtor' });
    const key1 = await (base as any)._getApiKey({});
    const key2 = await (base as any)._getApiKey({ apiKey: 'override' });

    expect(key1).toBe('fromCtor');
    expect(key2).toBe('override');
  });

  it('allows void-returning _onMessage overrides for subclasses', () => {
    const transport = new VoidMessageOverrideTransport();

    expect(transport).toBeInstanceOf(OpenAIRealtimeBase);
    expectTypeOf(transport).toMatchTypeOf<OpenAIRealtimeBase>();
  });

  it.each([
    'function_call',
    'item_update',
    'item_deleted',
    'usage_update',
    'turn_started',
    'turn_done',
    'mcp_tools_listed',
    'mcp_approval_request',
    'mcp_tool_call_completed',
    'connected',
    'disconnected',
    'connection_change',
    'audio',
    'audio_done',
    'audio_interrupted',
    'audio_transcript_delta',
    'output_text_delta',
  ])('does not dispatch provider frames into the local %s channel', (type) => {
    const base = new TestBase();
    const raw = vi.fn();
    const local = vi.fn();
    base.on('*', raw);
    base.on(type, local);
    const payload = {
      type,
      id: 'i',
      itemId: 'i',
      responseId: 'r',
      callId: 'c',
      name: 'tool',
      arguments: '{}',
    };
    (base as any)._onMessage({ data: JSON.stringify(payload) });
    expect(raw).toHaveBeenCalledExactlyOnceWith(payload);
    expect(local).not.toHaveBeenCalled();
    expect(base.events).toEqual([]);
  });

  it('delivers future provider notifications without duplicating wildcard events', () => {
    const base = new TestBase();
    const raw = vi.fn();
    const future = vi.fn();
    base.on('*', raw);
    base.on('future.notification', future);
    const payload = { type: 'future.notification', extra: true };
    (base as any)._onMessage({ data: JSON.stringify(payload) });
    expect(future).toHaveBeenCalledExactlyOnceWith(payload);
    (base as any)._onMessage({ data: JSON.stringify({ type: '*' }) });
    expect(raw).toHaveBeenCalledTimes(2);
  });

  it('isolates typed events from mutations to raw wildcard events', () => {
    const base = new TestBase();
    const typedEvents: any[] = [];
    const payload = {
      type: 'session.updated',
      event_id: 'evt_1',
      session: {
        id: 'session_1',
        instructions: 'original instructions',
        provider_nested: { value: 'original value' },
      },
      provider_top_level: 123,
    };
    const rawListener = vi.fn((event: any) => {
      expect(event).toEqual(payload);
      event.session.instructions = 'mutated by raw listener';
      event.session.provider_nested.value = 'mutated by raw listener';
    });
    base.on('*', rawListener);
    base.on('session.updated', (event) => typedEvents.push(event));

    (base as any)._onMessage({ data: JSON.stringify(payload) });

    expect(rawListener).toHaveBeenCalledOnce();
    expect(typedEvents).toEqual([payload]);
    expect((base as any)._rawSessionConfig).toEqual(payload.session);
  });

  it('clones raw events when structuredClone is unavailable', () => {
    vi.stubGlobal('structuredClone', undefined);
    const base = new TestBase();
    const rawListener = vi.fn();
    base.on('*', rawListener);

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'session.updated',
        session: { id: 'session_1', instructions: 'hello' },
      }),
    });

    expect(rawListener).toHaveBeenCalledWith({
      type: 'session.updated',
      session: { id: 'session_1', instructions: 'hello' },
    });
  });

  it('merges session config defaults', () => {
    const base = new TestBase();
    const config = (base as any)._getMergedSessionConfig({
      instructions: 'hi',
    });
    expect(config.instructions).toBe('hi');
    expect(Array.isArray(config.output_modalities)).toBe(true);
    expect(config.output_modalities.length).toBeGreaterThan(0);
    expect(config.audio?.input?.format).toBeDefined();
    expect(config.audio?.output?.format).toBeDefined();
    expect(config.audio?.output?.voice).toBeUndefined();
  });

  it('uses gpt-realtime-2.1 as the default model', () => {
    const base = new TestBase();
    const config = (base as any)._getMergedSessionConfig({});

    expect(config.model).toBe('gpt-realtime-2.1');
  });

  it('maps reasoning-capable realtime session settings', () => {
    const base = new TestBase();
    const config = (base as any)._getMergedSessionConfig({
      model: 'gpt-realtime-2.1',
      parallelToolCalls: false,
      reasoning: { effort: 'low' },
    });

    expect(config.model).toBe('gpt-realtime-2.1');
    expect(config.parallel_tool_calls).toBe(false);
    expect(config.reasoning).toEqual({ effort: 'low' });
  });

  it('forwards GA input audio transcription options', () => {
    const base = new TestBase();
    const contextualTranscriptionConfig = {
      audio: {
        input: {
          transcription: {
            model: 'gpt-transcribe',
            keywords: ['LegalOn', 'TomoniAI'],
            languages: ['ja', 'en'],
            prompt: 'A Japanese conversation about LegalOn and TomoniAI.',
          },
        },
      },
    } satisfies Partial<RealtimeSessionConfig>;
    const lowLatencyTranscriptionConfig = {
      audio: {
        input: {
          transcription: {
            model: 'gpt-live-transcribe',
            delay: 'low',
          },
        },
      },
    } satisfies Partial<RealtimeSessionConfig>;

    const contextualPayload = base.buildSessionPayload(
      contextualTranscriptionConfig,
    );
    const lowLatencyPayload = base.buildSessionPayload(
      lowLatencyTranscriptionConfig,
    );

    expect(contextualPayload.audio?.input?.transcription).toEqual(
      contextualTranscriptionConfig.audio.input.transcription,
    );
    expect(lowLatencyPayload.audio?.input?.transcription).toEqual(
      lowLatencyTranscriptionConfig.audio.input.transcription,
    );
  });

  it('preserves explicit null audio input config values', () => {
    const base = new TestBase();
    const config = (base as any)._getMergedSessionConfig({
      audio: {
        input: {
          noiseReduction: null,
          transcription: null,
          turnDetection: null,
        },
      },
    });

    expect(config.audio?.input?.noise_reduction).toBeNull();
    expect(config.audio?.input?.transcription).toBeNull();
    expect(config.audio?.input?.turn_detection).toBeNull();
  });

  it('treats null audio channels as unset when building config', () => {
    const base = new TestBase();
    const config = (base as any)._getMergedSessionConfig({
      audio: {
        input: null,
        output: null,
      },
    });

    expect(config.audio?.input?.format).toEqual(
      DEFAULT_OPENAI_REALTIME_SESSION_CONFIG.audio?.input?.format,
    );
    expect(config.audio?.input?.transcription).toEqual({
      model: 'gpt-live-transcribe',
    });
    expect(config.audio?.output?.format).toEqual(
      DEFAULT_OPENAI_REALTIME_SESSION_CONFIG.audio?.output?.format,
    );
    expect(config.audio?.output?.speed).toEqual(
      DEFAULT_OPENAI_REALTIME_SESSION_CONFIG.audio?.output?.speed,
    );
  });

  it('preserves falsy turn detection values when building payload', () => {
    const base = new TestBase();
    const config = (base as any)._getMergedSessionConfig({
      audio: {
        input: {
          turnDetection: {
            type: 'semantic_vad',
            createResponse: false,
            interruptResponse: false,
            prefixPaddingMs: 0,
            silenceDurationMs: 0,
            idleTimeoutMs: 0,
            threshold: 0,
            modelVersion: 'default',
          },
        },
      },
    });

    expect(config.audio?.input?.turn_detection).toEqual({
      type: 'semantic_vad',
      create_response: false,
      interrupt_response: false,
      prefix_padding_ms: 0,
      silence_duration_ms: 0,
      idle_timeout_ms: 0,
      threshold: 0,
      model_version: 'default',
    });
  });

  it('updateSessionConfig sends session.update', () => {
    const base = new TestBase();
    base.updateSessionConfig({ voice: 'echo' });
    expect(base.events[0]?.type).toBe('session.update');
    const session = (base.events[0] as any)?.session;
    expect(session?.audio?.output?.voice).toBe('echo');
  });

  it('preserves released omission for empty tools and supports raw tool overrides', () => {
    const base = new TestBase();
    base.updateSessionConfig({ instructions: 'Updated instructions' });
    expect(base.events[0]).toMatchObject({ type: 'session.update' });
    expect(base.events[0]).toHaveProperty('session');
    expect(base.events[0]).not.toHaveProperty('session.tools');

    base.updateSessionConfig({ tools: [] });
    expect(base.events[1]).not.toHaveProperty('session.tools');

    base.updateSessionConfig({ tools: [], providerData: { tools: [] } });
    expect(base.events[2]).toHaveProperty('session.tools', []);
  });

  it.each(['omitted', 'empty', 'disabled'] as const)(
    'preserves initial tool configuration when tools are %s',
    async (toolConfig) => {
      const tools =
        toolConfig === 'omitted'
          ? undefined
          : toolConfig === 'empty'
            ? []
            : [
                tool({
                  name: 'disabled',
                  description: 'A disabled tool.',
                  parameters: z.object({}),
                  isEnabled: false,
                  execute: async () => 'disabled',
                }),
              ];
      const agent = new RealtimeAgent({
        name: 'Prompt agent',
        prompt: { promptId: 'pmpt_example' },
        tools,
      });
      const transport = new TestBase();
      transport.connect.mockImplementation(async (options) => {
        transport.updateSessionConfig(options.initialSessionConfig ?? {});
      });
      const session = new RealtimeSession(agent, { transport });

      try {
        const initialConfig = await RealtimeSession.computeInitialSessionConfig(
          agent,
          { transport },
        );
        const initialPayload = transport.buildSessionPayload(initialConfig);
        expect(initialPayload).toMatchObject({
          prompt: { id: 'pmpt_example' },
        });
        expect(initialConfig.tools).toEqual([]);
        expect(initialPayload).not.toHaveProperty('tools');

        await session.connect({ apiKey: 'test-key' });
        expect(transport.events[0]).toMatchObject({
          type: 'session.update',
          session: { prompt: { id: 'pmpt_example' } },
        });
        expect(transport.events[0]).not.toHaveProperty('session.tools');

        await session.updateAgent(new RealtimeAgent({ name: 'Target' }));
        expect(transport.events[1]).toMatchObject({
          type: 'session.update',
          session: { tools: [] },
        });
      } finally {
        session.close();
      }
    },
  );

  describe.each(['updateAgent', 'handoff'] as const)(
    '%s tool ownership',
    (transition) => {
      it.each([
        {
          label: 'tool-less',
          prompt: undefined,
          tools: undefined,
          inherits: false,
        },
        {
          label: 'prompt-owned',
          prompt: async () => ({ promptId: 'pmpt_target' }),
          tools: undefined,
          inherits: true,
        },
        {
          label: 'explicit empty',
          prompt: { promptId: 'pmpt_target' },
          tools: [],
          inherits: true,
        },
        {
          label: 'all disabled',
          prompt: { promptId: 'pmpt_target' },
          tools: [
            tool({
              name: 'disabled',
              description: 'A disabled tool.',
              parameters: z.object({}),
              isEnabled: false,
              execute: async () => 'disabled',
            }),
          ],
          inherits: true,
        },
      ])(
        'sends the expected tools for a $label target',
        async ({ prompt, tools, inherits }) => {
          const target = new RealtimeAgent({ name: 'Target', prompt, tools });
          const source = new RealtimeAgent({
            name: 'Source',
            tools: [
              hostedMcpTool({
                serverLabel: 'example',
                serverUrl: 'https://example.invalid/mcp',
                requireApproval: 'always',
              }),
            ],
            handoffs: [target],
          });
          // Mock network I/O while retaining the provider's session payload conversion.
          const transport = new TestBase();
          transport.connect.mockImplementation(async (options) => {
            transport.updateSessionConfig(options.initialSessionConfig ?? {});
          });
          const session = new RealtimeSession(source, {
            transport,
            config: { providerData: { max_output_tokens: 256 } },
          });

          try {
            await session.connect({ apiKey: 'test-key' });
            expect(transport.events).toContainEqual(
              expect.objectContaining({
                type: 'session.update',
                session: expect.objectContaining({
                  tools: expect.arrayContaining([
                    expect.objectContaining({
                      type: 'mcp',
                      server_label: 'example',
                    }),
                    expect.objectContaining({
                      type: 'function',
                      name: 'transfer_to_Target',
                    }),
                  ]),
                }),
              }),
            );
            transport.events.length = 0;

            if (transition === 'updateAgent') {
              await session.updateAgent(target);
            } else {
              transport.emit('function_call', {
                type: 'function_call',
                name: 'transfer_to_Target',
                callId: 'handoff-call',
                arguments: '{}',
                responseId: 'handoff-response',
              });
              await vi.waitFor(() =>
                expect(session.currentAgent === target).toBe(true),
              );
            }

            const update = transport.events.find(
              (event) => event.type === 'session.update',
            );
            expect(update).toBeDefined();
            expect(update).toHaveProperty('session.max_output_tokens', 256);
            if (prompt) {
              expect(update).toHaveProperty('session.prompt', {
                id: 'pmpt_target',
              });
            }
            if (inherits) {
              expect(update).not.toHaveProperty('session.tools');
            } else {
              expect(update).toHaveProperty('session.tools', []);

              await session.updateAgent(
                new RealtimeAgent({
                  name: 'Prompt successor',
                  prompt: { promptId: 'pmpt_successor' },
                  tools: [],
                }),
              );
              const successorUpdate = transport.events
                .filter((event) => event.type === 'session.update')
                .at(-1);
              expect(successorUpdate).toHaveProperty(
                'session.prompt.id',
                'pmpt_successor',
              );
              expect(successorUpdate).not.toHaveProperty('session.tools');
              expect(successorUpdate).toHaveProperty(
                'session.max_output_tokens',
                256,
              );

              await session.updateAgent(source);
              const restoredUpdate = transport.events
                .filter((event) => event.type === 'session.update')
                .at(-1);
              expect(restoredUpdate).toHaveProperty(
                'session.tools',
                expect.arrayContaining([
                  expect.objectContaining({
                    type: 'mcp',
                    server_label: 'example',
                  }),
                ]),
              );
            }
          } finally {
            session.close();
          }
        },
      );
    },
  );

  it('whitelists function tools in session payload', () => {
    const base = new TestBase();
    const payload = (base as any)._getMergedSessionConfig({
      instructions: 'hi',
      model: 'gpt-realtime-1.5',
      tools: [
        {
          type: 'function',
          name: 'foo',
          description: 'desc',
          parameters: { type: 'object', properties: {}, required: [] },
          inputGuardrails: [{ name: 'ig' }],
          outputGuardrails: [{ name: 'og' }],
          needsApproval: true,
          handler: () => {},
        },
      ],
    });

    expect(payload.tools).toEqual([
      {
        type: 'function',
        name: 'foo',
        description: 'desc',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    ]);
  });

  it('whitelists mcp tools in session payload', () => {
    const base = new TestBase();
    const payload = (base as any)._getMergedSessionConfig({
      instructions: 'hi',
      model: 'gpt-realtime-1.5',
      tools: [
        {
          type: 'mcp',
          server_label: 'deepwiki',
          server_url: 'https://mcp.deepwiki.com/sse',
          server_description: 'desc',
          connector_id: 'connector_dropbox',
          authorization: 'token',
          headers: { Authorization: 'Bearer t' },
          allowed_tools: ['a'],
          require_approval: 'always',
          inputGuardrails: [{ name: 'ig' }],
        },
      ],
    });

    expect(payload.tools).toEqual([
      {
        type: 'mcp',
        server_label: 'deepwiki',
        server_url: 'https://mcp.deepwiki.com/sse',
        server_description: 'desc',
        connector_id: 'connector_dropbox',
        authorization: 'token',
        headers: { Authorization: 'Bearer t' },
        allowed_tools: ['a'],
        require_approval: 'always',
      },
    ]);
  });

  it('omits mcp require_approval when realtime config leaves it undefined', () => {
    const base = new TestBase();
    const payload = (base as any)._getMergedSessionConfig({
      instructions: 'hi',
      model: 'gpt-realtime-1.5',
      tools: [
        {
          type: 'mcp',
          server_label: 'deepwiki',
          server_url: 'https://mcp.deepwiki.com/sse',
        },
      ],
    });

    expect(payload.tools).toEqual([
      {
        type: 'mcp',
        server_label: 'deepwiki',
        server_url: 'https://mcp.deepwiki.com/sse',
      },
    ]);
  });

  it('preserves mcp require_approval read_only filters in realtime config', () => {
    const base = new TestBase();
    const payload = (base as any)._getMergedSessionConfig({
      instructions: 'hi',
      model: 'gpt-realtime-1.5',
      tools: [
        {
          type: 'mcp',
          server_label: 'deepwiki',
          server_url: 'https://mcp.deepwiki.com/sse',
          require_approval: {
            always: { read_only: false },
            never: { tool_names: ['search'], read_only: true },
          },
        },
      ],
    });

    expect(payload.tools).toEqual([
      {
        type: 'mcp',
        server_label: 'deepwiki',
        server_url: 'https://mcp.deepwiki.com/sse',
        require_approval: {
          always: { read_only: false },
          never: { tool_names: ['search'], read_only: true },
        },
      },
    ]);
  });

  it('sendFunctionCallOutput emits item_update and response.create', () => {
    const base = new TestBase();
    const updates: any[] = [];
    base.on('item_update', (e) => updates.push(e));
    base.sendFunctionCallOutput(createToolCall(), 'output', true);

    expect(base.events[0]).toEqual({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', output: 'output', call_id: 'c1' },
    });
    expect(base.events[1]).toEqual({ type: 'response.create' });
    expect(updates.length).toBe(1);
  });

  it.each([false, true])(
    'completes the pending history item and routes output by call ID (needsApproval=%s)',
    async (needsApproval) => {
      // Exercise the real output and history updates that scripted transports omit.
      const transport = new TestBase();
      const call = createToolCall();
      const lookup = tool({
        name: call.name,
        description: 'Look up an order',
        parameters: z.object({}),
        needsApproval,
        execute: () => 'done',
      });
      const agent = new RealtimeAgent({ name: 'Support', tools: [lookup] });
      const session = new RealtimeSession(agent, { transport });

      try {
        await session.connect({ apiKey: 'synthetic' });
        transport.emit('item_update', {
          type: call.type,
          itemId: call.id,
          name: call.name,
          arguments: call.arguments,
          status: 'in_progress',
          output: null,
        });
        expect(session.history).toMatchObject([
          { itemId: call.id, status: 'in_progress', output: null },
        ]);

        const approval = needsApproval
          ? waitForEvent<RealtimeSessionEventTypes['tool_approval_requested']>(
              session,
              'tool_approval_requested',
            )
          : undefined;
        const updated = waitForEvent(session, 'history_updated');
        transport.emit('function_call', call);
        if (approval) {
          const [, , request] = await approval;
          await session.approve(request.approvalItem);
        }
        await updated;

        expect(session.history).toMatchObject([
          { itemId: call.id, status: 'completed', output: 'done' },
        ]);
        expect(transport.events).toContainEqual({
          type: 'conversation.item.create',
          item: {
            type: 'function_call_output',
            call_id: call.callId,
            output: 'done',
          },
        });
      } finally {
        session.close();
      }
    },
  );

  it('sendFunctionCallOutput logs errors when tool call parsing fails', () => {
    const base = new TestBase();
    const toolCall = {
      type: 'function_call',
      id: '1',
      callId: 'c1',
      name: 'tool',
      arguments: 123,
    } as any;

    base.sendFunctionCallOutput(toolCall, 'output', false);

    expect(logger.error).toHaveBeenCalled();
  });

  it.each([true, false])(
    'applies tool-data logging policy to malformed function call items (%s)',
    (redactToolData) => {
      const secret = 'SECRET_REALTIME_TOOL_VALUE_123';
      vi.spyOn(logger, 'dontLogToolData', 'get').mockReturnValue(
        redactToolData,
      );
      const base = new TestBase();
      const toolCall = {
        type: 'function_call',
        id: '1',
        callId: 'c1',
        name: 'tool',
        arguments: 123,
        secret,
      } as any;

      base.sendFunctionCallOutput(toolCall, secret, false);

      if (redactToolData) {
        expect(logger.error).toHaveBeenCalledWith(
          'Error parsing tool call item',
          'object',
        );
        expect(
          JSON.stringify(vi.mocked(logger.error).mock.calls),
        ).not.toContain(secret);
      } else {
        expect(logger.error).toHaveBeenCalledWith(
          'Error parsing tool call item',
          expect.any(Error),
          toolCall,
        );
      }
    },
  );

  it.each([true, false])(
    'applies model-data logging policy to invalid response events (%s)',
    (redactModelData) => {
      const secret = 'SECRET_REALTIME_MODEL_VALUE_123';
      vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(
        redactModelData,
      );
      vi.spyOn(responseDoneEventSchema, 'safeParse').mockReturnValueOnce({
        success: false,
        error: new Error(secret),
      } as any);
      const base = new TestBase();

      (base as any)._onMessage({
        data: JSON.stringify({
          type: 'response.done',
          event_id: 'response-invalid',
          response: { status: 'completed' },
        }),
      });

      if (redactModelData) {
        expect(logger.error).toHaveBeenCalledWith(
          'Error parsing response done event',
          'object',
        );
        expect(
          JSON.stringify(vi.mocked(logger.error).mock.calls),
        ).not.toContain(secret);
      } else {
        expect(logger.error).toHaveBeenCalledWith(
          'Error parsing response done event',
          expect.any(Error),
        );
      }
    },
  );

  it('sendAudio optionally commits', () => {
    const base = new TestBase();
    const buf = new TextEncoder().encode('a').buffer;
    base.sendAudio(buf, { commit: true });
    expect(base.events[0]).toEqual({
      type: 'input_audio_buffer.append',
      audio: expect.any(String),
    });
    expect(base.events[1]).toEqual({ type: 'input_audio_buffer.commit' });
  });

  it('resetHistory sends delete and create events', () => {
    const base = new TestBase();
    const oldHist = [
      {
        itemId: '1',
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [{ type: 'input_text', text: 'a' }],
      },
    ];
    const newHist = [
      {
        itemId: '2',
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [{ type: 'input_text', text: 'b' }],
      },
    ];
    base.resetHistory(oldHist as any, newHist as any);

    expect(base.events[0]).toEqual({
      type: 'conversation.item.delete',
      // Carried so a delete that ends in an error can be matched back to it.
      event_id: expect.stringMatching(/^agents_delete_\d+$/),
      item_id: '1',
    });
    expect(base.events[1]).toEqual({
      type: 'conversation.item.create',
      event_id: expect.stringMatching(/^agents_create_\d+$/),
      item: {
        id: '2',
        role: 'user',
        type: 'message',
        status: 'completed',
        content: [{ type: 'input_text', text: 'b' }],
      },
    });
  });

  it('resetHistory warns on function call additions', () => {
    const base = new TestBase();
    const newHist = [
      {
        itemId: 'f1',
        type: 'function_call',
        status: 'completed',
        arguments: '{}',
        name: 'calc',
        output: null,
      },
    ];

    base.resetHistory([], newHist as any);

    expect(logger.warn).toHaveBeenCalledWith(
      'Function calls cannot be manually added or updated at the moment. Ignoring.',
    );
    expect(base.events).toHaveLength(0);
  });

  describe('resetHistory item placement', () => {
    // `conversation.item.create` appends when `previous_item_id` is omitted, so
    // a corrected or inserted item has to name the item it follows or it lands
    // behind everything after it.
    const message = (itemId: string, text: string) =>
      ({
        itemId,
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [{ type: 'input_text', text }],
      }) as any;

    const functionCall = (itemId: string) =>
      ({
        itemId,
        type: 'function_call',
        name: 'f',
        callId: itemId,
        arguments: '{}',
        status: 'completed',
      }) as any;

    function creates(oldHistory: any[], newHistory: any[]) {
      const base = new TestBase();
      base.resetHistory(oldHistory, newHistory);
      return base.events
        .filter((event: any) => event.type === 'conversation.item.create')
        .map((event: any) =>
          'previous_item_id' in event
            ? `${event.item.id} after ${event.previous_item_id}`
            : `${event.item.id} appended`,
        );
    }

    it('anchors a corrected item to the one before it', () => {
      expect(
        creates(
          [message('a', '1'), message('b', '2'), message('c', '3')],
          [message('a', '1'), message('b', 'edited'), message('c', '3')],
        ),
      ).toEqual(['b after a']);
    });

    it('anchors an inserted item to the one before it', () => {
      expect(
        creates(
          [message('a', '1'), message('c', '3')],
          [message('a', '1'), message('b', '2'), message('c', '3')],
        ),
      ).toEqual(['b after a']);
    });

    it('chains consecutive corrections in history order', () => {
      expect(
        creates(
          [
            message('a', '1'),
            message('b', '2'),
            message('c', '3'),
            message('d', '4'),
          ],
          [
            message('a', '1'),
            message('b', 'B'),
            message('c', 'C'),
            message('d', '4'),
          ],
        ),
      ).toEqual(['b after a', 'c after b']);
    });

    it('places an item with nothing before it at the beginning', () => {
      expect(
        creates(
          [message('a', '1'), message('b', '2')],
          [message('a', 'edited'), message('b', '2')],
        ),
      ).toEqual(['a after root']);
    });

    it('does not anchor to a function call it could not create', () => {
      expect(
        creates(
          [message('a', '1'), message('d', '4')],
          [
            message('a', '1'),
            functionCall('f'),
            message('c', '3'),
            message('d', '4'),
          ],
        ),
      ).toEqual(['c after a']);
    });

    it('anchors to a function call that is already in the conversation', () => {
      expect(
        creates(
          [message('a', '1'), functionCall('f'), message('d', '4')],
          [
            message('a', '1'),
            functionCall('f'),
            message('c', '3'),
            message('d', '4'),
          ],
        ),
      ).toEqual(['c after f']);
    });

    it('does not anchor to a removed item', () => {
      expect(
        creates(
          [message('a', '1'), message('b', '2'), message('d', '4')],
          [message('a', '1'), message('c', '3'), message('d', '4')],
        ),
      ).toEqual(['c after a']);
    });

    // An anchor is only needed to sit in front of something the server keeps.
    // Past the last of those, the plain append these always had is both correct
    // and the only safe thing: the item a trailing create would name may be one
    // the server has already dropped for a delete it has not acknowledged yet.
    it('appends a trailing create without an anchor', () => {
      expect(
        creates(
          [message('a', '1'), message('b', '2')],
          [message('a', '1'), message('b', '2'), message('c', '3')],
        ),
      ).toEqual(['c appended']);
    });

    it('appends consecutive trailing creates in order', () => {
      expect(
        creates(
          [message('a', '1')],
          [message('a', '1'), message('b', '2'), message('c', '3')],
        ),
      ).toEqual(['b appended', 'c appended']);
    });

    it('appends a create that follows an unacknowledged deletion', () => {
      // Local history still lists `b` because the deletion has not come back
      // yet. Anchoring `c` to it would name an item the server has dropped.
      expect(
        creates(
          [message('a', '1'), message('b', '2')],
          [message('a', '1'), message('b', '2'), message('c', '3')],
        ),
      ).toEqual(['c appended']);
    });

    it('does not anchor a middle insert to an item awaiting deletion', () => {
      // The delete for `b` went out on an earlier call and has not come back,
      // so local history still lists it. Anchoring `x` to `b` names an item the
      // conversation has already dropped and the create is refused.
      const base = new TestBase();
      base.resetHistory(
        [message('a', '1'), message('b', '2'), message('c', '3')],
        [message('a', '1'), message('c', '3')],
      );
      base.events.length = 0;
      base.resetHistory(
        [message('a', '1'), message('b', '2'), message('c', '3')],
        [
          message('a', '1'),
          message('b', '2'),
          message('x', 'X'),
          message('c', '3'),
        ],
      );
      expect(
        base.events
          .filter((event: any) => event.type === 'conversation.item.create')
          .map((event: any) =>
            'previous_item_id' in event
              ? `${event.item.id} after ${event.previous_item_id}`
              : `${event.item.id} appended`,
          ),
      ).toEqual(['x after a']);
    });

    it('anchors on an item awaiting deletion again once the server confirms it', () => {
      const base = new TestBase();
      base.resetHistory([message('a', '1')], [message('a', '1')]);
      base.events.length = 0;
      // A delete that was acknowledged leaves nothing in flight, so the item is
      // gone from history and cannot be an anchor for the opposite reason.
      base.resetHistory(
        [message('a', '1'), message('b', '2'), message('c', '3')],
        [message('a', '1'), message('c', '3')],
      );
      (base as any)._onMessage({
        data: JSON.stringify({
          type: 'conversation.item.deleted',
          event_id: 'evt_deleted_b',
          item_id: 'b',
        }),
      });
      base.events.length = 0;
      base.resetHistory(
        [message('a', '1'), message('c', '3')],
        [message('a', '1'), message('x', 'X'), message('c', '3')],
      );
      expect(
        base.events
          .filter((event: any) => event.type === 'conversation.item.create')
          .map(
            (event: any) => `${event.item.id} after ${event.previous_item_id}`,
          ),
      ).toEqual(['x after a']);
    });

    it('keeps an item excluded until every outstanding delete is acknowledged', () => {
      // Correcting `b` removes and re-adds it; removing it afterwards queues a
      // second delete. One acknowledgement must not make the id an anchor again
      // while the other delete is still on its way.
      const base = new TestBase();
      let acks = 0;
      const ack = (itemId: string) =>
        (base as any)._onMessage({
          data: JSON.stringify({
            type: 'conversation.item.deleted',
            event_id: `evt_deleted_${(acks += 1)}`,
            item_id: itemId,
          }),
        });

      base.resetHistory(
        [message('a', '1'), message('b', '2'), message('c', '3')],
        [message('a', '1'), message('b', 'corrected'), message('c', '3')],
      );
      base.resetHistory(
        [message('a', '1'), message('b', 'corrected'), message('c', '3')],
        [message('a', '1'), message('c', '3')],
      );
      ack('b');
      base.events.length = 0;

      base.resetHistory(
        [message('a', '1'), message('b', 'corrected'), message('c', '3')],
        [
          message('a', '1'),
          message('b', 'corrected'),
          message('x', 'X'),
          message('c', '3'),
        ],
      );
      expect(
        base.events
          .filter((event: any) => event.type === 'conversation.item.create')
          .map((event: any) =>
            'previous_item_id' in event
              ? `${event.item.id} after ${event.previous_item_id}`
              : `${event.item.id} appended`,
          ),
      ).toEqual(['x after a']);
    });

    it('releases a delete that failed instead of being acknowledged', () => {
      // Deleting an item the conversation has already dropped comes back as an
      // error naming the request, not as conversation.item.deleted. Without
      // that reply releasing the count, the id stays excluded as an anchor for
      // the rest of the connection.
      const base = new TestBase();
      const errors: unknown[] = [];
      base.on('error', (event) => errors.push(event));
      const deleteIds = () =>
        base.events
          .filter((event: any) => event.type === 'conversation.item.delete')
          .map((event: any) => event.event_id);

      base.resetHistory(
        [message('a', '1'), message('b', '2'), message('c', '3')],
        [message('a', '1'), message('b', 'corrected'), message('c', '3')],
      );
      base.resetHistory(
        [message('a', '1'), message('b', 'corrected'), message('c', '3')],
        [message('a', '1'), message('c', '3')],
      );
      const [firstDelete, secondDelete] = deleteIds();
      expect(firstDelete).toBeDefined();
      expect(secondDelete).toBeDefined();

      (base as any)._onMessage({
        data: JSON.stringify({
          type: 'conversation.item.deleted',
          event_id: 'evt_deleted_b',
          item_id: 'b',
        }),
      });
      (base as any)._onMessage({
        data: JSON.stringify({
          type: 'error',
          event_id: 'evt_error',
          error: {
            type: 'invalid_request_error',
            code: 'item_not_found',
            event_id: secondDelete,
          },
        }),
      });
      expect(errors).toHaveLength(1);
      base.events.length = 0;

      // `b` is restored, so it is a legitimate anchor again.
      base.resetHistory(
        [message('a', '1'), message('b', '2'), message('c', '3')],
        [
          message('a', '1'),
          message('b', '2'),
          message('x', 'X'),
          message('c', '3'),
        ],
      );
      expect(
        base.events
          .filter((event: any) => event.type === 'conversation.item.create')
          .map(
            (event: any) => `${event.item.id} after ${event.previous_item_id}`,
          ),
      ).toEqual(['x after b']);
    });

    it('forgets outstanding deletes when the connection ends', () => {
      // The acknowledgement never arrives because the connection drops. The id
      // belongs to that connection: carrying it into the next one would
      // suppress an anchor the restored history legitimately has.
      const base = new TestBase();
      base.resetHistory(
        [message('a', '1'), message('b', '2'), message('c', '3')],
        [message('a', '1'), message('c', '3')],
      );
      (base as any)._onClose();
      base.events.length = 0;

      base.resetHistory(
        [message('a', '1'), message('b', '2'), message('c', '3')],
        [
          message('a', '1'),
          message('b', '2'),
          message('x', 'X'),
          message('c', '3'),
        ],
      );
      expect(
        base.events
          .filter((event: any) => event.type === 'conversation.item.create')
          .map(
            (event: any) => `${event.item.id} after ${event.previous_item_id}`,
          ),
      ).toEqual(['x after b']);
    });

    it('still anchors when a surviving item has to stay behind the create', () => {
      expect(
        creates(
          [message('a', '1'), message('c', '3')],
          [message('a', '1'), message('b', '2'), message('c', '3')],
        ),
      ).toEqual(['b after a']);
    });
  });

  it('sendMcpResponse emits approval response items', () => {
    const base = new TestBase();
    base.sendMcpResponse(
      {
        itemId: 'mcp1',
        type: 'mcp_approval_request',
        serverLabel: 'srv',
        name: 'tool',
        arguments: { foo: 'bar' },
        approved: null,
      },
      true,
    );

    expect(base.events[0]).toEqual({
      type: 'conversation.item.create',
      previous_item_id: 'mcp1',
      item: {
        type: 'mcp_approval_response',
        approval_request_id: 'mcp1',
        approve: true,
      },
    });
  });

  it('sendMcpResponse includes rejection reasons when provided', () => {
    const base = new TestBase();
    base.sendMcpResponse(
      {
        itemId: 'mcp2',
        type: 'mcp_approval_request',
        serverLabel: 'srv',
        name: 'tool',
        arguments: { foo: 'bar' },
        approved: null,
      },
      false,
      'Denied by policy',
    );

    expect(base.events[0]).toEqual({
      type: 'conversation.item.create',
      previous_item_id: 'mcp2',
      item: {
        type: 'mcp_approval_response',
        approval_request_id: 'mcp2',
        approve: false,
        reason: 'Denied by policy',
      },
    });
  });

  it('routes response.done usage and turn events', () => {
    const base = new TestBase();
    const usages: any[] = [];
    const turns: any[] = [];
    base.on('usage_update', (u) => usages.push(u));
    base.on('turn_done', (t) => turns.push(t));

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'response.done',
        event_id: 'e1',
        response: {
          id: 'r1',
          output: [{ type: 'output_text', text: 'hi' }],
          usage: { input_tokens: 2, output_tokens: 3 },
        },
      }),
    });

    expect(usages[0]?.totalTokens).toBe(5);
    expect(turns[0]?.response.id).toBe('r1');
    expect(turns[0]?.response.output).toHaveLength(1);
  });

  it('handles audio done and fires afterAudioDoneEvent', () => {
    const base = new TestBase();
    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'response.output_audio.done',
        event_id: 'e2',
        item_id: 'it1',
        content_index: 0,
        output_index: 0,
        response_id: 'r2',
      }),
    });
    expect(base.afterAudioDoneCalled).toBe(1);
    expect(base.events).toHaveLength(0);
  });

  it('requests item retrieval on transcription completion or truncation', () => {
    const completedBase = new TestBase();
    (completedBase as any)._onMessage({
      data: JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        event_id: 'c_done',
        item_id: 'x2',
        content_index: 0,
        transcript: 'done',
      }),
    });
    expect(completedBase.events[0]).toEqual({
      type: 'conversation.item.retrieve',
      item_id: 'x2',
    });

    const truncatedBase = new TestBase();
    (truncatedBase as any)._onMessage({
      data: JSON.stringify({
        type: 'conversation.item.truncated',
        event_id: 'c_trunc',
        item_id: 'x3',
        audio_end_ms: 10,
        content_index: 0,
      }),
    });
    expect(truncatedBase.events[0]).toEqual({
      type: 'conversation.item.retrieve',
      item_id: 'x3',
    });
  });

  it('emits message and mcp approval items on item updates', () => {
    const base = new TestBase();
    const updates: any[] = [];
    base.on('item_update', (item) => updates.push(item));
    const approvals: any[] = [];
    base.on('mcp_approval_request', (req) => approvals.push(req));

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'conversation.item.added',
        event_id: 'c1',
        item: {
          id: 'm1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'hello' }],
          status: 'in_progress',
        },
        previous_item_id: null,
      }),
    });

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'conversation.item.done',
        event_id: 'c2',
        item: {
          id: 'a1',
          type: 'mcp_approval_request',
          server_label: 's1',
          name: 'tool',
          arguments: '{"x":1}',
          approved: null,
        },
      }),
    });

    expect(updates.some((u) => u.type === 'message')).toBe(true);
    expect(approvals[0]?.serverLabel).toBe('s1');
  });

  it('settles malformed MCP approvals without an error listener and preserves subsequent approvals', async () => {
    const transport = new TestBase();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'a' }), {
      transport,
    });
    const approvals: any[] = [];
    session.on('tool_approval_requested', (_context, _agent, request) => {
      approvals.push(request.approvalItem);
    });
    await session.connect({ apiKey: 'synthetic' });
    const receive = (id: string, args: string) =>
      (transport as any)._onMessage({
        data: JSON.stringify({
          type: 'conversation.item.done',
          event_id: `event-${id}`,
          item: {
            id,
            type: 'mcp_approval_request',
            server_label: 'synthetic-server',
            name: 'synthetic-tool',
            arguments: args,
            approved: null,
          },
        }),
      });

    receive('malformed', '{');
    expect(transport.events).toContainEqual({
      type: 'conversation.item.create',
      previous_item_id: 'malformed',
      item: {
        type: 'mcp_approval_response',
        approval_request_id: 'malformed',
        approve: false,
        reason: 'Invalid MCP approval arguments.',
      },
    });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      'Invalid MCP approval arguments.',
    );
    expect(approvals).toHaveLength(0);

    receive('valid-next', '{"city":"Example"}');
    expect(approvals).toHaveLength(1);
    await session.approve(approvals[0]);
    expect(transport.events).toContainEqual({
      type: 'conversation.item.create',
      previous_item_id: 'valid-next',
      item: {
        type: 'mcp_approval_response',
        approval_request_id: 'valid-next',
        approve: true,
      },
    });
    expect(
      transport.events.filter(
        (event) => event.type === 'conversation.item.create',
      ),
    ).toHaveLength(2);
    session.close();
  });

  it('rejects malformed MCP approval arguments and preserves subsequent approvals', () => {
    const base = new TestBase();
    const updates = vi.fn();
    const approvals = vi.fn();
    const rawEvents = vi.fn();
    base.on('item_update', updates);
    base.on('mcp_approval_request', approvals);
    base.on('*', rawEvents);

    const receive = (id: string, args: string | undefined) =>
      (base as any)._onMessage({
        data: JSON.stringify({
          type: 'conversation.item.done',
          event_id: `event-${id}`,
          item: {
            id,
            type: 'mcp_approval_request',
            server_label: 'synthetic-server',
            name: 'synthetic-tool',
            arguments: args,
            approved: null,
          },
        }),
      });

    expect(() => receive('malformed', '{')).not.toThrow();
    expect(updates).not.toHaveBeenCalled();
    expect(approvals).not.toHaveBeenCalled();
    expect(rawEvents).toHaveBeenCalledTimes(1);

    // Valid JSON that is not an argument object remains rejected by the schema.
    receive('non-object', 'null');
    expect(updates).not.toHaveBeenCalled();
    expect(approvals).not.toHaveBeenCalled();

    receive('valid', '{"city":"Example"}');
    receive('empty', '');
    receive('omitted', undefined);
    const expected = [
      { itemId: 'valid', arguments: { city: 'Example' } },
      { itemId: 'empty', arguments: {} },
      { itemId: 'omitted', arguments: {} },
    ].map((item) => ({
      ...item,
      type: 'mcp_approval_request',
      serverLabel: 'synthetic-server',
      name: 'synthetic-tool',
      approved: null,
    }));
    expect(approvals.mock.calls.map(([item]) => item)).toEqual(expected);
    expect(updates.mock.calls.map(([item]) => item)).toEqual(expected);
    expect(rawEvents).toHaveBeenCalledTimes(5);
  });

  it('reaches session history when the server omits status', async () => {
    const { RealtimeSession } = await import('../src/realtimeSession');
    const { RealtimeAgent } = await import('../src/realtimeAgent');

    const transport = new TestBase();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'a' }), {
      transport,
    });
    await session.connect({ apiKey: 'test' });
    const historyEvents: any[][] = [];
    session.on('history_updated', (history) =>
      historyEvents.push([...history]),
    );

    (transport as any)._onMessage({
      data: JSON.stringify({
        type: 'conversation.item.added',
        event_id: 'e1',
        item: {
          id: 'u1',
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'hello' }],
        },
        previous_item_id: null,
      }),
    });

    expect(session.history.map((item) => item.itemId)).toEqual(['u1']);
    expect(session.history[0]).toMatchObject({ status: 'in_progress' });
    expect(historyEvents.at(-1)?.map((item) => item.itemId)).toEqual(['u1']);
  });

  it('retains input audio without a transcript in session history', async () => {
    const transport = new TestBase();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'a' }), {
      transport,
    });
    await session.connect({ apiKey: 'test' });
    (transport as any)._onMessage({
      data: JSON.stringify({
        type: 'conversation.item.added',
        event_id: 'audio_contract',
        previous_item_id: null,
        item: {
          id: 'audio1',
          type: 'message',
          role: 'user',
          content: [{ type: 'input_audio' }],
        },
      }),
    });
    expect(session.history).toMatchObject([
      {
        itemId: 'audio1',
        role: 'user',
        content: [{ type: 'input_audio', transcript: null }],
      },
    ]);
  });

  it('preserves SDK image content through session history and replay', async () => {
    const transport = new TestBase();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'a' }), {
      transport,
    });
    await session.connect({ apiKey: 'test' });
    const content = [
      {
        type: 'input_image' as const,
        image_url: 'data:image/png;base64,abc',
        detail: 'high' as const,
      },
    ];
    const event = {
      type: 'conversation.item.added',
      event_id: 'image_event',
      previous_item_id: null,
      item: { id: 'image1', type: 'message', role: 'user', content },
    } satisfies OpenAI.Realtime.ConversationItemAdded;
    (transport as any)._onMessage({ data: JSON.stringify(event) });
    expect(session.history).toMatchObject([{ itemId: 'image1', content }]);
    transport.resetHistory([], session.history);
    expect(transport.events.at(-1)).toMatchObject({
      type: 'conversation.item.create',
      item: { id: 'image1', content },
    });
    session.close();
  });

  it('preserves optional and nullable SDK MCP descriptions in discovery', async () => {
    const transport = new TestBase();
    const session = new RealtimeSession(
      new RealtimeAgent({
        name: 'a',
        tools: [
          hostedMcpTool({
            serverLabel: 'server',
            serverUrl: 'https://example.invalid/mcp',
          }),
        ],
      }),
      { transport },
    );
    await session.connect({ apiKey: 'test' });
    const tools = [
      { name: 'no_description', input_schema: {} },
      {
        name: 'null_description',
        description: null,
        input_schema: {},
        annotations: { future: true },
      },
    ] satisfies OpenAI.Realtime.RealtimeMcpListTools.Tool[];
    const event = {
      type: 'conversation.item.done',
      event_id: 'mcp_event',
      item: { type: 'mcp_list_tools', server_label: 'server', tools },
    } satisfies OpenAI.Realtime.ConversationItemDone;
    (transport as any)._onMessage({ data: JSON.stringify(event) });
    expect(session.availableMcpTools).toEqual(tools);
    session.close();
  });

  it.each([
    {
      type: 'message',
      id: 'bad',
      role: 'user',
      content: [{ type: 'future_content' }],
    },
    {
      type: 'function_call',
      id: 'bad',
      status: 'completed',
      name: 'run',
      arguments: {},
      call_id: 'call',
    },
    {
      type: 'function_call',
      id: 'bad',
      status: 'completed',
      name: 'run',
      arguments: '{}',
      call_id: 1,
    },
  ])(
    'retains unsupported items as provider events without local actions: $type',
    (item) => {
      const base = new TestBase();
      const raw = vi.fn();
      const update = vi.fn();
      const execute = vi.fn();
      base.on('*', raw);
      base.on('item_update', update);
      base.on('function_call', execute);
      const payload = {
        type: 'response.output_item.done',
        response_id: 'r',
        item,
      };
      expect(() =>
        (base as any)._onMessage({ data: JSON.stringify(payload) }),
      ).not.toThrow();
      expect(raw).toHaveBeenCalledWith(payload);
      expect(update).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it('normalizes missing statuses and preserves explicit statuses', () => {
    const base = new TestBase();
    const updates: any[] = [];
    base.on('item_update', (item) => updates.push(item));

    const send = (type: string, id: string, status?: string) =>
      (base as any)._onMessage({
        data: JSON.stringify({
          type,
          event_id: `e_${id}`,
          item: {
            id,
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'hi' }],
            ...(status ? { status } : {}),
          },
          previous_item_id: null,
        }),
      });

    send('conversation.item.added', 'a1');
    send('conversation.item.done', 'd1');
    send('conversation.item.retrieved', 'r1');
    send('conversation.item.done', 'p1', 'in_progress');
    send('conversation.item.done', 'i1', 'incomplete');

    expect(updates.map((update) => [update.itemId, update.status])).toEqual([
      ['a1', 'in_progress'],
      ['d1', 'completed'],
      ['r1', 'completed'],
      ['p1', 'in_progress'],
      ['i1', 'incomplete'],
    ]);
  });

  it('emits function_call and mcp call updates on output items', () => {
    const base = new TestBase();
    const funcs: any[] = [];
    base.on('function_call', (f) => funcs.push(f));
    const updates: any[] = [];
    base.on('item_update', (i) => updates.push(i));

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'response.output_item.done',
        event_id: 'o1',
        response_id: 'r3',
        output_index: 0,
        item: {
          id: 'f1',
          type: 'function_call',
          status: 'completed',
          arguments: '{}',
          name: 'calc',
          call_id: 'c1',
        },
      }),
    });

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'response.output_item.added',
        event_id: 'o2',
        response_id: 'r4',
        output_index: 0,
        item: {
          id: 'mcp1',
          type: 'mcp_call',
          status: 'in_progress',
          arguments: '{}',
          name: 'list',
          output: null,
        },
      }),
    });

    expect(funcs[0]?.name).toBe('calc');
    expect(funcs[0]?.responseId).toBe('r3');
    expect(updates.find((u) => (u as any).itemId === 'mcp1')).toBeTruthy();
  });

  it('preserves GA output_audio content on output item messages', () => {
    const base = new TestBase();
    const updates: any[] = [];
    base.on('item_update', (i) => updates.push(i));

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'response.output_item.added',
        event_id: 'o3',
        response_id: 'r5',
        output_index: 0,
        item: {
          id: 'audio1',
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_audio',
              audio: 'base64data',
              transcript: 'hi',
            },
          ],
        },
      }),
    });

    expect(updates[0]).toMatchObject({
      itemId: 'audio1',
      type: 'message',
      role: 'assistant',
      status: 'in_progress',
      content: [
        {
          type: 'output_audio',
          audio: 'base64data',
          transcript: 'hi',
        },
      ],
    });
  });

  it('normalizes legacy audio content on output item messages', () => {
    const base = new TestBase();
    const updates: any[] = [];
    base.on('item_update', (i) => updates.push(i));

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'response.output_item.done',
        event_id: 'o4',
        response_id: 'r6',
        output_index: 0,
        item: {
          id: 'audio2',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'audio',
              audio: 'legacydata',
              transcript: 'hello',
            },
          ],
        },
      }),
    });

    expect(updates[0]).toMatchObject({
      itemId: 'audio2',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [
        {
          type: 'output_audio',
          audio: 'legacydata',
          transcript: 'hello',
        },
      ],
    });
  });

  it('retrieves MCP tool call items on in-progress signals', () => {
    const base = new TestBase();

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'response.mcp_call.in_progress',
        event_id: 'm1',
        response_id: 'r5',
        output_index: 0,
        item_id: 'm1',
      }),
    });
    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'mcp_list_tools.in_progress',
        item_id: 'tools1',
      }),
    });

    expect(base.events).toEqual([
      { type: 'conversation.item.retrieve', item_id: 'm1' },
      { type: 'conversation.item.retrieve', item_id: 'tools1' },
    ]);
  });

  it('emits audio transcript delta events', () => {
    const base = new TestBase();
    const deltas: any[] = [];
    base.on('audio_transcript_delta', (delta) => deltas.push(delta));

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'response.output_audio_transcript.delta',
        event_id: 'd1',
        item_id: 'item1',
        content_index: 0,
        delta: 'hi',
        output_index: 0,
        response_id: 'r1',
      }),
    });

    expect(deltas[0]).toMatchObject({
      delta: 'hi',
      itemId: 'item1',
      responseId: 'r1',
    });
  });

  it('emits output text delta events', () => {
    const base = new TestBase();
    const deltas: any[] = [];
    base.on('output_text_delta', (delta) => deltas.push(delta));

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'response.output_text.delta',
        event_id: 'd1',
        item_id: 'item1',
        content_index: 0,
        delta: 'hi',
        output_index: 0,
        response_id: 'r1',
      }),
    });

    expect(deltas[0]).toMatchObject({
      type: 'output_text_delta',
      delta: 'hi',
      itemId: 'item1',
      responseId: 'r1',
    });
  });

  it('emits mcp_tools_listed for completed list tools items', () => {
    const base = new TestBase();
    const listed: any[] = [];
    base.on('mcp_tools_listed', (event) => listed.push(event));

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'conversation.item.done',
        event_id: 'c3',
        item: {
          id: 'tools1',
          type: 'mcp_list_tools',
          server_label: 'srv',
          tools: [{ name: 'tool', description: 'desc' }],
        },
      }),
    });

    expect(listed[0]).toMatchObject({
      serverLabel: 'srv',
      tools: [{ name: 'tool', description: 'desc' }],
    });
  });

  it.each([true, false])(
    'applies tool-data logging policy when MCP tool events fail (%s)',
    (redactToolData) => {
      const secret = 'SECRET_MCP_EVENT_VALUE_123';
      vi.spyOn(logger, 'dontLogToolData', 'get').mockReturnValue(
        redactToolData,
      );
      const base = new TestBase();
      base.on('mcp_tools_listed', () => {
        throw new Error(secret);
      });

      (base as any)._onMessage({
        data: JSON.stringify({
          type: 'conversation.item.done',
          event_id: 'mcp-secret-event',
          item: {
            id: 'tools1',
            type: 'mcp_list_tools',
            server_label: 'srv',
            tools: [{ name: 'tool', description: secret }],
          },
        }),
      });

      if (redactToolData) {
        expect(logger.error).toHaveBeenCalledWith(
          'Error emitting mcp_tools_listed',
          'object',
        );
        expect(
          JSON.stringify(vi.mocked(logger.error).mock.calls),
        ).not.toContain(secret);
      } else {
        expect(logger.error).toHaveBeenCalledWith(
          'Error emitting mcp_tools_listed',
          expect.any(Error),
          expect.objectContaining({
            tools: [{ name: 'tool', description: secret }],
          }),
        );
      }
    },
  );

  it('emits error events when server reports errors', () => {
    const base = new TestBase();
    const errors: any[] = [];
    base.on('error', (err) => errors.push(err));

    (base as any)._onMessage({
      data: JSON.stringify({
        type: 'error',
        event_id: 'e1',
        error: { message: 'nope' },
      }),
    });

    expect(errors[0]?.error?.error?.message).toBe('nope');
  });

  it('maps input_image content and merges provider data', () => {
    const base = new TestBase();
    base.sendMessage(
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_image',
            image: 'data:image/png;base64,abc',
            providerData: { detail: 'high' },
          },
        ],
      },
      { extra: 'meta' },
      { triggerResponse: false },
    );

    expect(base.events[0]).toEqual({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_image',
            image_url: 'data:image/png;base64,abc',
            detail: 'high',
          },
        ],
      },
      extra: 'meta',
    });
    expect(base.events).toHaveLength(1);
  });

  it('emits connection events on open/close hooks', () => {
    const base = new TestBase();
    const connected: any[] = [];
    const disconnected: any[] = [];
    base.on('connected', () => connected.push(true));
    base.on('disconnected', () => disconnected.push(true));

    (base as any)._onOpen();
    (base as any)._onClose();

    expect(connected).toHaveLength(1);
    expect(disconnected).toHaveLength(1);
  });

  it('enforces tracing config transitions', () => {
    const base = new TestBase();
    const sendSpy = vi.spyOn(base, 'sendEvent');

    // turn on auto
    (base as any)._updateTracingConfig('auto');
    // set explicit config first time
    (base as any)._updateTracingConfig({
      group_id: 'g1',
      workflow_name: 'wf',
      metadata: { a: 1 },
    });
    (base as any)._tracingConfig = {
      group_id: 'g1',
      workflow_name: 'wf',
      metadata: { a: 1 },
    };
    // attempt incompatible change should warn and not send
    (base as any)._updateTracingConfig({
      group_id: 'g2',
      workflow_name: 'wf2',
    });
    expect(logger.warn).toHaveBeenCalled();

    // disable tracing
    (base as any)._updateTracingConfig(null);

    const sentTypes = sendSpy.mock.calls.map((c) => c[0].type);
    expect(sentTypes).toContain('session.update');
  });
});
