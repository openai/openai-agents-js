import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ScriptedRealtimeTransport } from '../src/testing';
import { RealtimeSession } from '../src/realtimeSession';
import { RealtimeAgent } from '../src/realtimeAgent';
import type { RealtimeItem } from '../src/items';
import { FakeTransport, fakeModelMessage } from './stubs';
import * as guardrailModule from '../src/guardrail';
import {
  Usage,
  ModelBehaviorError,
  UserError,
  handoff,
  hostedMcpTool,
  tool,
  type MCPServer,
} from '@openai/agents-core';
import * as utils from '../src/utils';
import type { TransportToolCallEvent } from '../src/transportLayerEvents';
import {
  DEFAULT_OPENAI_REALTIME_SESSION_CONFIG,
  OpenAIRealtimeBase,
} from '../src/openaiRealtimeBase';
import { OpenAIRealtimeWebRTC } from '../src/openaiRealtimeWebRtc';
import { OpenAIRealtimeWebSocket } from '../src/openaiRealtimeWebsocket';
import { toNewSessionConfig } from '../src/clientMessages';
import { z } from 'zod';
import logger from '../src/logger';
import { waitForEvent } from './realtimeSessionTestUtils';

function createMessage(id: string, text: string): RealtimeItem {
  return {
    itemId: id,
    type: 'message',
    role: 'user',
    status: 'completed',
    content: [{ type: 'input_text', text }],
  } as RealtimeItem;
}

class FakeMCPServer implements MCPServer {
  cacheToolsList = false;
  name = 'test-mcp-server';

  connect = vi.fn(async () => {});
  close = vi.fn(async () => {});
  invalidateToolsCache = vi.fn(async () => {});
  callTool = vi.fn(async () => [{ type: 'text', text: 'ok' }] as any);
  listTools: MCPServer['listTools'] = vi.fn(async () => [
    {
      name: 'lookup_account',
      description: 'Look up an account',
      inputSchema: {
        type: 'object' as const,
        properties: {},
        required: [] as string[],
        additionalProperties: false,
      },
    },
  ]);
}

describe('RealtimeSession connection model', () => {
  it.each([undefined, 'gpt-realtime'])(
    'uses the connect override and falls back to %s on reconnect',
    async (model) => {
      const transport = new ScriptedRealtimeTransport();
      const session = new RealtimeSession(new RealtimeAgent({ name: 'A' }), {
        transport,
        model,
      });

      await session.connect({ apiKey: 'test', model: 'gpt-realtime-mini' });
      const first = await transport.expectCall('connect');
      expect(first.options.model).toBe('gpt-realtime-mini');
      expect(first.options.initialSessionConfig?.model).toBe(
        'gpt-realtime-mini',
      );

      await session.updateAgent(new RealtimeAgent({ name: 'B' }));
      const update = await transport.expectCall('updateSessionConfig');
      expect(update.config.model).toBe('gpt-realtime-mini');
      session.close();
      await transport.expectCall('close');

      await session.connect({ apiKey: 'test' });
      const second = await transport.expectCall('connect');
      expect(second.options.model).toBe(model);
      expect(second.options.initialSessionConfig?.model).toBe(model);
      session.close();
    },
  );
});

describe('RealtimeSession out-of-band text guardrails', () => {
  const text = {
    id: 'text',
    conversation_id: null,
    output_modalities: ['text'],
  };
  const voice = { id: 'voice' };

  async function setup() {
    const transport = new ScriptedRealtimeTransport();
    const agent = new RealtimeAgent({ name: 'A' });
    const checks = new Map<string, () => void>();
    const session = new RealtimeSession(agent, {
      transport,
      outputGuardrailSettings: { debounceTextLength: 1 },
      outputGuardrails: [
        {
          name: 'policy',
          async execute({ agentOutput }) {
            await new Promise<void>((resolve) =>
              checks.set(String(agentOutput), resolve),
            );
            return { tripwireTriggered: true, outputInfo: null };
          },
        },
      ],
    });
    await session.connect({ apiKey: 'test' });
    const start = (response: { id: string }) =>
      transport.emit('turn_started', {
        type: 'response_started',
        providerData: { response },
      });
    const delta = () =>
      transport.emit('output_text_delta', {
        type: 'output_text_delta',
        itemId: 'classifier',
        responseId: text.id,
        delta: 'classify',
      });
    const finish = (output: string) => checks.get(output)!();
    async function trip(output: string) {
      const event = waitForEvent<unknown[]>(session, 'guardrail_tripped');
      finish(output);
      return event;
    }
    return { session, transport, agent, start, delta, trip, finish };
  }

  it.each(['classify', 'final'])(
    'preserves voice interruption when the %s check trips after parallel text finishes',
    async (output) => {
      const { session, transport, agent, start, delta, trip, finish } =
        await setup();
      const starts = vi.fn();
      session.on('agent_start', starts);
      const ends = vi.fn();
      session.on('agent_end', ends);
      start(voice);
      transport.emit('audio_transcript_delta', {
        type: 'transcript_delta',
        responseId: voice.id,
        itemId: 'spoken',
        delta: 'voice',
      });
      const classifier = new RealtimeAgent({ name: 'B' });
      await session.updateAgent(classifier);
      start(text);
      expect(starts.mock.calls.map(([, source]) => source)).toEqual([
        agent,
        classifier,
      ]);
      delta();
      transport.emit('usage_update', new Usage({ totalTokens: 7 }));
      transport.emit('turn_done', {
        type: 'response_done',
        response: {
          id: text.id,
          output: [fakeModelMessage('final')],
          usage: new Usage(),
        },
      });
      expect(ends).toHaveBeenCalledWith(session.context, classifier, 'final');
      expect(session.usage.totalTokens).toBe(7);
      expect((await trip(output))[1]).toBe(classifier);
      // Release the other check as well. Only the first trip may have effects.
      finish(output === 'final' ? 'classify' : 'final');
      expect(transport.calls.map((c) => c.method)).toEqual([
        'connect',
        'updateSessionConfig',
      ]);
      const [, source, , details] = await trip('voice');
      expect(source).toBe(agent);
      expect(details).toEqual({ itemId: 'spoken' });
      expect(transport.calls.slice(2).map((c) => c.method)).toEqual([
        'interrupt',
        'sendMessage',
      ]);
      session.close();
    },
  );

  it.each(['voice first', 'text first', 'text alone'])(
    'targets the text response with %s',
    async (order) => {
      const { session, transport, start, delta, trip } = await setup();
      if (order === 'voice first') start(voice);
      start(text);
      delta();
      if (order === 'text first') start(voice);
      await trip('classify');
      expect(transport.calls.slice(1)).toEqual([
        expect.objectContaining({
          method: 'sendEvent',
          event: { type: 'response.cancel', response_id: text.id },
        }),
        ...(order === 'text alone'
          ? [expect.objectContaining({ method: 'sendMessage' })]
          : []),
      ]);
      session.close();
    },
  );
});

describe('RealtimeSession', () => {
  let transport: FakeTransport;
  let session: RealtimeSession;

  beforeEach(async () => {
    vi.stubEnv('OPENAI_AGENTS_DISABLE_TRACING', undefined);
    transport = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    session = new RealtimeSession(agent, { transport });
    await session.connect({ apiKey: 'test' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rejects programmatic function tools before connecting', async () => {
    const execute = vi.fn(async () => 'should not run');
    const programmaticTool = tool({
      name: 'program_only',
      description: 'Only callable from a program.',
      parameters: z.object({}),
      allowedCallers: ['programmatic'],
      execute,
    });
    const agent = new RealtimeAgent({
      name: 'Programmatic tool agent',
      tools: [programmaticTool],
    });
    const localTransport = new FakeTransport();
    const localSession = new RealtimeSession(agent, {
      transport: localTransport,
    });

    await expect(localSession.connect({ apiKey: 'test' })).rejects.toThrow(
      "Realtime does not support function tool 'program_only' with allowedCallers including 'programmatic'. Programmatic Tool Calling is only supported with the Responses API.",
    );
    expect(localTransport.connectCalls).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects duplicate function tool and handoff names before connecting', async () => {
    const targetAgent = new RealtimeAgent({ name: 'Billing' });
    const duplicateTool = tool({
      name: 'transfer_to_Billing',
      description: 'Conflicts with the billing handoff.',
      parameters: z.object({}),
      execute: async () => 'function tool',
    });
    const sourceAgent = new RealtimeAgent({
      name: 'Triage',
      tools: [duplicateTool],
      handoffs: [targetAgent],
    });
    const localTransport = new FakeTransport();
    const localSession = new RealtimeSession(sourceAgent, {
      transport: localTransport,
    });

    await expect(localSession.connect({ apiKey: 'test' })).rejects.toThrow(
      new UserError(
        "Duplicate Realtime tool name found: 'transfer_to_Billing' (function tool and handoff). Realtime function tool and handoff names must be unique. Rename one of them before starting the session.",
      ),
    );
    expect(localTransport.connectCalls).toHaveLength(0);
  });

  it('reports duplicate same-kind Realtime tool names deterministically', async () => {
    const duplicateOne = tool({
      name: 'lookup',
      description: 'First lookup tool.',
      parameters: z.object({}),
      execute: async () => 'first',
    });
    const duplicateTwo = tool({
      name: 'lookup',
      description: 'Second lookup tool.',
      parameters: z.object({}),
      execute: async () => 'second',
    });
    const firstTarget = new RealtimeAgent({ name: 'First' });
    const secondTarget = new RealtimeAgent({ name: 'Second' });
    const sourceAgent = new RealtimeAgent({
      name: 'Triage',
      tools: [duplicateOne, duplicateTwo],
      handoffs: [
        handoff(firstTarget, { toolNameOverride: 'delegate' }),
        handoff(secondTarget, { toolNameOverride: 'delegate' }),
      ],
    });
    const localSession = new RealtimeSession(sourceAgent, {
      transport: new FakeTransport(),
    });

    await expect(localSession.connect({ apiKey: 'test' })).rejects.toThrow(
      "Duplicate Realtime tool names found: 'delegate' (2 handoffs), 'lookup' (2 function tools)",
    );
  });

  it('ignores disabled tools when validating Realtime tool names', async () => {
    const targetAgent = new RealtimeAgent({ name: 'Billing' });
    const disabledTool = tool({
      name: 'transfer_to_Billing',
      description: 'Disabled conflicting tool.',
      parameters: z.object({}),
      isEnabled: false,
      execute: async () => 'disabled',
    });
    const sourceAgent = new RealtimeAgent({
      name: 'Triage',
      tools: [disabledTool],
      handoffs: [targetAgent],
    });
    const localTransport = new FakeTransport();
    const localSession = new RealtimeSession(sourceAgent, {
      transport: localTransport,
    });

    await localSession.connect({ apiKey: 'test' });

    expect(localTransport.connectCalls).toHaveLength(1);
    expect(
      localTransport.connectCalls[0]?.initialSessionConfig?.tools,
    ).toHaveLength(1);
  });

  it('dispatches delayed sibling calls against the source response snapshot', async () => {
    const sourceExecute = vi.fn(async () => 'source tool output');
    const targetExecute = vi.fn(async () => 'target tool output');
    const originalTool = tool({
      name: 'finish_original_work',
      description: 'Finish work owned by the original agent.',
      parameters: z.object({}),
      execute: sourceExecute,
    });
    const targetTool = tool({
      name: 'finish_original_work',
      description: 'A same-named tool owned by the target agent.',
      parameters: z.object({}),
      execute: targetExecute,
    });
    const targetAgent = new RealtimeAgent({
      name: 'Billing',
      tools: [targetTool],
    });
    const sourceAgent = new RealtimeAgent({
      name: 'Triage',
      tools: [originalTool],
      handoffs: [targetAgent],
    });
    const sourceToolStart = vi.fn();
    const targetToolStart = vi.fn();
    sourceAgent.on('agent_tool_start', sourceToolStart);
    targetAgent.on('agent_tool_start', targetToolStart);
    const localTransport = new FakeTransport();
    const localSession = new RealtimeSession(sourceAgent, {
      transport: localTransport,
    });
    await localSession.connect({ apiKey: 'test' });

    localTransport.emit('turn_started', {
      type: 'response_started',
      providerData: { response: { id: 'source-response' } },
    });
    localTransport.emit('function_call', {
      type: 'function_call',
      name: 'transfer_to_Billing',
      callId: 'handoff-call',
      arguments: '{}',
      responseId: 'source-response',
    } as any);

    await vi.waitFor(() => {
      expect(localSession.currentAgent).toBe(targetAgent);
    });

    localTransport.emit('turn_started', {
      type: 'response_started',
      providerData: { response: { id: 'target-response' } },
    });
    localTransport.emit('function_call', {
      type: 'function_call',
      name: 'finish_original_work',
      callId: 'tool-call',
      arguments: '{}',
      responseId: 'source-response',
    } as any);

    await vi.waitFor(() => {
      expect(localTransport.sendFunctionCallOutputCalls).toHaveLength(2);
    });

    expect(localSession.currentAgent).toBe(targetAgent);
    expect(sourceExecute).toHaveBeenCalledTimes(1);
    expect(targetExecute).not.toHaveBeenCalled();
    expect(sourceToolStart).toHaveBeenCalledTimes(1);
    expect(targetToolStart).not.toHaveBeenCalled();
    expect(
      localTransport.sendFunctionCallOutputCalls.map(
        ([toolCall]) => toolCall.callId,
      ),
    ).toEqual(expect.arrayContaining(['handoff-call', 'tool-call']));

    const errors: unknown[] = [];
    localSession.on('error', (event) => errors.push(event.error));
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    localTransport.emit('function_call', {
      type: 'function_call',
      name: 'finish_original_work',
      callId: 'missing-response-id-call',
      arguments: '{}',
    } as any);

    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    });
    expect(errors[0]).toEqual(
      new ModelBehaviorError(
        'Realtime function call is missing a responseId and cannot be dispatched safely.',
      ),
    );
    expect(sourceExecute).toHaveBeenCalledTimes(1);
    expect(targetExecute).not.toHaveBeenCalled();
    expect(localTransport.sendFunctionCallOutputCalls).toHaveLength(2);
    errorSpy.mockRestore();
  });

  it('resumes an approved tool call with its original agent snapshot', async () => {
    const execute = vi.fn(async () => 'approved original output');
    const approvalTool = tool({
      name: 'approve_original_work',
      description: 'Run work after approval.',
      parameters: z.object({}),
      needsApproval: true,
      execute,
    });
    const targetAgent = new RealtimeAgent({ name: 'Billing' });
    const sourceAgent = new RealtimeAgent({
      name: 'Triage',
      tools: [approvalTool],
      handoffs: [targetAgent],
    });
    const localTransport = new FakeTransport();
    const localSession = new RealtimeSession(sourceAgent, {
      transport: localTransport,
    });
    await localSession.connect({ apiKey: 'test' });

    const approvalRequest = waitForEvent<any[]>(
      localSession,
      'tool_approval_requested',
    );
    localTransport.emit('function_call', {
      type: 'function_call',
      name: 'approve_original_work',
      callId: 'approval-call',
      arguments: '{}',
      responseId: 'approval-response',
    } as any);
    const [, approvalAgent, approvalPayload] = await approvalRequest;

    const handoffOutput = localTransport.waitForNextFunctionCallOutput();
    localTransport.emit('function_call', {
      type: 'function_call',
      name: 'transfer_to_Billing',
      callId: 'approval-handoff-call',
      arguments: '{}',
      responseId: 'approval-response',
    } as any);
    await handoffOutput;
    expect(localSession.currentAgent).toBe(targetAgent);

    const toolOutput = localTransport.waitForNextFunctionCallOutput();
    await localSession.approve(approvalPayload.approvalItem);
    const [toolCall, output] = await toolOutput;

    expect(approvalAgent).toBe(sourceAgent);
    expect(toolCall.callId).toBe('approval-call');
    expect(output).toBe('approved original output');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('places a server-confirmed first item at the front of local history', async () => {
    // A corrected first item is re-created with `previous_item_id: 'root'`, and
    // the server answers with no predecessor. Local history has to agree with
    // the conversation the server now holds.
    const localTransport = new FakeTransport();
    const localSession = new RealtimeSession(new RealtimeAgent({ name: 'A' }), {
      transport: localTransport,
    });
    await localSession.connect({ apiKey: 'test' });

    const message = (
      itemId: string,
      text: string,
      previousItemId?: string | null,
    ) =>
      ({
        itemId,
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [{ type: 'input_text', text }],
        ...(previousItemId === undefined ? {} : { previousItemId }),
      }) as any;

    localTransport.emit('item_update', message('a', 'one'));
    localTransport.emit('item_update', message('b', 'two', 'a'));
    localTransport.emit('item_deleted', { itemId: 'a' } as any);
    localTransport.emit('item_update', message('a', 'one corrected', null));

    await vi.waitFor(() => {
      expect(localSession.history.map((item) => item.itemId)).toEqual([
        'a',
        'b',
      ]);
    });
  });

  it('calls transport.resetHistory with correct arguments', () => {
    const item = createMessage('1', 'hi');
    session.updateHistory([item]);

    expect(transport.resetHistoryCalls.length).toBe(1);
    const [oldHist, newHist] = transport.resetHistoryCalls[0];
    expect(oldHist).toEqual([]);
    expect(newHist).toEqual([item]);
  });

  it('sets the trace config correctly', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    transport.connectCalls = [];
    session.options.tracingDisabled = true;
    session.options.workflowName = 'test';
    session.options.groupId = 'test';
    session.options.traceMetadata = { test: 'test' };
    await session.connect({ apiKey: 'test' });
    expect(transport.connectCalls[0]?.initialSessionConfig?.tracing).toEqual(
      null,
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'In order to set traceMetadata or a groupId you need to specify a workflowName.',
    );
    warnSpy.mockClear();

    transport.connectCalls = [];
    session.options.tracingDisabled = undefined;
    session.options.workflowName = undefined;
    session.options.groupId = undefined;
    session.options.traceMetadata = undefined;
    await session.connect({ apiKey: 'test' });
    expect(transport.connectCalls[0]?.initialSessionConfig?.tracing).toEqual(
      'auto',
    );
    expect(warnSpy).not.toHaveBeenCalled();
    transport.connectCalls = [];
    session.options.tracingDisabled = undefined;
    session.options.workflowName = 'test';
    session.options.groupId = 'test';
    session.options.traceMetadata = undefined;
    await session.connect({ apiKey: 'test' });
    expect(transport.connectCalls[0]?.initialSessionConfig?.tracing).toEqual({
      workflow_name: 'test',
      group_id: 'test',
    });
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it.each([
    ['1', null],
    ['true', null],
    ['0', { workflow_name: 'test' }],
  ])(
    'applies OPENAI_AGENTS_DISABLE_TRACING=%s to Realtime tracing',
    async (flag, expected) => {
      vi.stubEnv('OPENAI_AGENTS_DISABLE_TRACING', flag);
      transport.connectCalls = [];
      session.options.workflowName = 'test';
      await session.connect({ apiKey: 'test' });
      expect(transport.connectCalls[0]?.initialSessionConfig?.tracing).toEqual(
        expected,
      );
    },
  );

  it('connects with MCP tools when tracing is disabled', async () => {
    const mcpServer = new FakeMCPServer();
    const agent = new RealtimeAgent({
      name: 'MCP',
      handoffs: [],
      mcpServers: [mcpServer],
    });
    const t = new FakeTransport();
    const s = new RealtimeSession(agent, {
      transport: t,
      tracingDisabled: true,
    });

    await expect(s.connect({ apiKey: 'test' })).resolves.toBeUndefined();

    expect(mcpServer.listTools).toHaveBeenCalledTimes(1);
    expect(t.connectCalls[0]?.initialSessionConfig?.tracing).toBeNull();
    expect(t.connectCalls[0]?.initialSessionConfig?.tools).toEqual([
      expect.objectContaining({
        name: 'lookup_account',
        type: 'function',
      }),
    ]);
  });

  it('retains history after a failed reconnect and clears it on success', async () => {
    const message = createMessage('old', 'hello');
    transport.emit('item_update', message);
    session.close();
    const update = vi.fn();
    session.on('history_updated', update);
    vi.spyOn(transport, 'connect').mockRejectedValueOnce(new Error('offline'));
    await expect(session.connect({ apiKey: 'test' })).rejects.toThrow(
      'offline',
    );
    expect(session.history).toEqual([message]);
    expect(session.context.context.history).toEqual([message]);
    expect(update).not.toHaveBeenCalled();
    await session.connect({ apiKey: 'test' });
    expect(session.history).toEqual([]);
    expect(session.context.context.history).toEqual([]);
    expect(update).toHaveBeenCalledWith([]);
  });

  it('keeps history if the transport disconnects before connect settles', async () => {
    const peer = new ScriptedRealtimeTransport();
    const current = new RealtimeSession(new RealtimeAgent({ name: 'A' }), {
      transport: peer,
    });
    await current.connect({ apiKey: 'test' });
    const message = createMessage('old', 'hello');
    peer.emit('item_update', message);
    peer.disconnect();

    const update = vi.fn();
    current.on('history_updated', update);
    const disconnectOnOpen = (status: string) => {
      if (status === 'connected') queueMicrotask(() => peer.disconnect());
    };
    peer.on('connection_change', disconnectOnOpen);
    await current.connect({ apiKey: 'test' });
    expect(peer.status).toBe('disconnected');
    expect(current.history).toEqual([message]);
    expect(current.context.context.history).toEqual([message]);
    expect(update).not.toHaveBeenCalled();

    peer.off('connection_change', disconnectOnOpen);
    await current.connect({ apiKey: 'test' });
    expect(current.history).toEqual([]);
    expect(update).toHaveBeenCalledExactlyOnceWith([]);
    current.close();
  });

  it('updates history and emits history_updated', () => {
    const historyEvents: RealtimeItem[][] = [];
    session.on('history_updated', (h) => {
      historyEvents.push([...h]);
    });
    const historyAdded: RealtimeItem[] = [];
    session.on('history_added', (item) => {
      historyAdded.push(item);
    });

    const item = createMessage('1', 'hi');
    transport.emit('item_update', item);
    expect(session.history).toEqual([item]);
    expect(session['context'].context.history).toEqual(session.history);
    expect(historyEvents[0]).toEqual([item]);
    expect(historyAdded[0]).toEqual(item);

    transport.emit('item_deleted', { itemId: '1' });
    expect(session.history).toEqual([]);
    expect(session['context'].context.history).toEqual(session.history);
    expect(historyEvents[1]).toEqual([]);
  });

  it('delegates simple actions to transport', () => {
    const buf = new TextEncoder().encode('a').buffer;
    session.sendMessage('hi');
    session.mute(true);
    session.sendAudio(buf, { commit: true });
    session.interrupt();
    session.close();

    expect(transport.sendMessageCalls[0]).toEqual(['hi', {}]);
    expect(transport.muteCalls[0]).toBe(true);
    expect(transport.sendAudioCalls.length).toBe(1);
    expect(transport.interruptCalls).toBe(1);
    expect(transport.closeCalls).toBe(1);
  });

  it('forwards raw transport payloads unchanged', async () => {
    const payload = {
      type: 'conversation.created',
      event_id: 'evt_known',
      conversation: {
        id: 'conv_1',
        provider_nested: { value: true },
      },
      provider_top_level: 123,
    };
    const forwardedEvent = waitForEvent<[typeof payload]>(
      session,
      'transport_event',
    );

    transport.emit('*', payload);

    await expect(forwardedEvent).resolves.toEqual([payload]);
  });

  it('selects transport based on environment and options', () => {
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });

    const defaultSession = new RealtimeSession(agent, {});
    expect(defaultSession.transport).toBeInstanceOf(OpenAIRealtimeWebSocket);

    const customTransport = new FakeTransport();
    const customSession = new RealtimeSession(agent, {
      transport: customTransport,
    });
    expect(customSession.transport).toBe(customTransport);

    const originalPeerConnection = (global as any).RTCPeerConnection;
    (global as any).RTCPeerConnection = function () {};
    try {
      const webrtcSession = new RealtimeSession(agent, {
        transport: 'webrtc',
      });
      expect(webrtcSession.transport).toBeInstanceOf(OpenAIRealtimeWebRTC);
    } finally {
      (global as any).RTCPeerConnection = originalPeerConnection;
    }
  });

  it('rejects invalid realtime pre-approval input guardrail config', () => {
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    expect(
      () =>
        new RealtimeSession(agent, {
          transport: new FakeTransport(),
          toolExecution: { preApprovalInputGuardrails: 'yes' as any },
        }),
    ).toThrow(
      'toolExecution.preApprovalInputGuardrails must be a boolean when provided.',
    );
  });

  it('exposes transport and session state via getters', () => {
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    const customTransport = new FakeTransport();
    customTransport.muted = true;
    const customSession = new RealtimeSession(agent, {
      transport: customTransport,
    });

    expect(customSession.transport).toBe(customTransport);
    expect(customSession.currentAgent).toBe(agent);
    expect(customSession.muted).toBe(true);
    expect(customSession.history).toEqual([]);
    expect(customSession.availableMcpTools).toEqual([]);
    expect(customSession.context.context.history).toEqual([]);
  });

  it('forwards url in connect options to transport', async () => {
    const t = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    const s = new RealtimeSession(agent, { transport: t });
    await s.connect({ apiKey: 'test', url: 'ws://example' });
    expect(t.connectCalls[0]?.url).toBe('ws://example');
  });

  it('forwards callId in connect options to transport', async () => {
    const t = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    const s = new RealtimeSession(agent, { transport: t });
    await s.connect({ apiKey: 'test', callId: 'call_123' });
    expect(t.connectCalls[0]?.callId).toBe('call_123');
  });

  it('does not duplicate event handlers when reconnecting', async () => {
    const t = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    const s = new RealtimeSession(agent, { transport: t });
    const historyUpdatedListener = vi.fn();

    s.on('history_updated', historyUpdatedListener);

    await s.connect({ apiKey: 'test' });
    await s.connect({ apiKey: 'test' });

    historyUpdatedListener.mockClear();

    t.emit('item_update', createMessage('1', 'hi'));

    expect(historyUpdatedListener).toHaveBeenCalledTimes(1);
    expect(s.history).toEqual([createMessage('1', 'hi')]);
  });

  it('includes default transcription config when connecting', async () => {
    const t = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    const s = new RealtimeSession(agent, { transport: t });
    await s.connect({ apiKey: 'test' });

    const normalizedConfig = toNewSessionConfig(
      t.connectCalls[0]?.initialSessionConfig ?? {},
    );

    expect(normalizedConfig.audio?.input?.transcription).toEqual(
      DEFAULT_OPENAI_REALTIME_SESSION_CONFIG.audio?.input?.transcription,
    );
  });

  it.each([
    ['manual update', 'branch_hours'],
    ['handoff', 'hours'],
  ])(
    'preserves tool dispatch when reading initial config after a %s',
    async (transition, name) => {
      const hours = (name: string, value: string) =>
        tool({
          name,
          description: 'Office hours.',
          parameters: z.object({}),
          execute: async () => value,
        });
      const branch = new RealtimeAgent({
        name: 'Branch',
        tools: [hours(name, '10-18')],
      });
      const main = new RealtimeAgent({
        name: 'Main',
        instructions: 'Main office',
        tools: [hours('hours', '9-17')],
        handoffs: [branch],
      });
      const transport = new ScriptedRealtimeTransport();
      const session = new RealtimeSession(main, { transport });
      const errors = vi.fn();
      session.on('error', errors);
      await session.connect({ apiKey: 'test' });
      await transport.expectCall('connect');
      if (transition === 'manual update') {
        await session.updateAgent(branch);
      } else {
        transport.emit('function_call', {
          type: 'function_call',
          name: 'transfer_to_Branch',
          callId: 'transfer',
          responseId: 'first',
          arguments: '{}',
        });
      }
      await transport.expectCall('updateSessionConfig');
      if (transition === 'handoff') {
        await transport.expectCall('sendFunctionCallOutput');
      }
      expect(session.currentAgent).toBe(branch);
      const initial = await session.getInitialSessionConfig({
        providerData: { preview: true },
      });
      expect(initial.instructions).toBe('Main office');
      expect(initial.tools).toContainEqual(
        expect.objectContaining({ name: 'hours' }),
      );
      const started = vi.fn();
      session.on('agent_start', started);
      transport.emit('turn_started', {
        type: 'response_started',
        providerData: { response: { id: 'next' } },
      });
      transport.emit('function_call', {
        type: 'function_call',
        name,
        callId: 'lookup',
        arguments: '{}',
        responseId: 'next',
      });
      expect(
        (await transport.expectCall('sendFunctionCallOutput')).output,
      ).toBe('10-18');
      expect(session.currentAgent).toBe(branch);
      expect(started).toHaveBeenCalledWith(session.context, branch);
      expect(errors).not.toHaveBeenCalled();
      await session.updateAgent(main);
      expect(
        (await transport.expectCall('updateSessionConfig')).config.providerData
          ?.preview,
      ).toBeUndefined();
      session.close();
    },
  );

  it('preserves a pre-connect tool restriction across connect and agent updates', async () => {
    const transport = new ScriptedRealtimeTransport();
    const agent = new RealtimeAgent({
      name: 'First',
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up hours.',
          parameters: z.object({}),
          execute: async () => '9-17',
        }),
      ],
    });
    const session = new RealtimeSession(agent, { transport });
    const preview = await session.getInitialSessionConfig({
      toolChoice: 'none',
    });
    expect(preview.toolChoice).toBe('none');
    await session.connect({ apiKey: 'test' });
    const { options } = await transport.expectCall('connect');
    expect(options.initialSessionConfig?.toolChoice).toBe('none');
    await session.updateAgent(new RealtimeAgent({ name: 'Next' }));
    expect(
      (await transport.expectCall('updateSessionConfig')).config.toolChoice,
    ).toBe('none');
    session.close();
  });

  it('ignores a stale preview that finishes after a connection closes', async () => {
    let started!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (started = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const agent = new RealtimeAgent({
      name: 'First',
      instructions: vi
        .fn(async () => 'Ready')
        .mockImplementationOnce(async () => {
          started();
          await released;
          return 'Preview';
        }),
    });
    const transport = new ScriptedRealtimeTransport();
    const session = new RealtimeSession(agent, { transport });
    const stale = session.getInitialSessionConfig({ toolChoice: 'auto' });
    await waiting;
    await session.getInitialSessionConfig({ toolChoice: 'none' });
    await session.connect({ apiKey: 'test' });
    await transport.expectCall('connect');
    session.close();
    await transport.expectCall('close');
    release();
    expect((await stale).toolChoice).toBe('auto');
    await session.connect({ apiKey: 'test' });
    const { options } = await transport.expectCall('connect');
    expect(options.initialSessionConfig?.toolChoice).toBe('none');
    session.close();
  });

  it('preserves PCM defaults for custom transports and initial configuration', async () => {
    const transport = new FakeTransport();
    const session = new RealtimeSession(new RealtimeAgent({ name: 'First' }), {
      transport,
    });
    const initialConfig = await session.getInitialSessionConfig();
    await session.connect({ apiKey: 'test' });
    await session.updateAgent(new RealtimeAgent({ name: 'Next' }));

    for (const config of [
      initialConfig,
      transport.connectCalls[0].initialSessionConfig!,
      transport.updateSessionConfigCalls.at(-1)!,
    ]) {
      const normalized = toNewSessionConfig(config);
      expect(normalized.audio?.input?.format).toEqual({
        type: 'audio/pcm',
        rate: 24000,
      });
      expect(normalized.audio?.output?.format).toEqual({
        type: 'audio/pcm',
        rate: 24000,
      });
    }
    session.close();
  });

  it.each([false, true])(
    'retains custom transport codecs with partial audio config (explicit input: %s)',
    async (explicitInput) => {
      class PcmaTransport extends FakeTransport {
        getDefaultAudioFormat(): 'g711_alaw' {
          return 'g711_alaw';
        }
      }
      const transport = new PcmaTransport();
      const session = new RealtimeSession(
        new RealtimeAgent({ name: 'First' }),
        {
          transport,
          config: {
            audio: {
              ...(explicitInput
                ? {
                    input: {
                      format: { type: 'audio/pcm' as const, rate: 24000 },
                    },
                  }
                : {}),
              output: { voice: 'verse' },
            },
          },
        },
      );
      const initialConfig = await session.getInitialSessionConfig();
      await session.connect({ apiKey: 'test' });
      await session.updateAgent(new RealtimeAgent({ name: 'Next' }));

      for (const config of [
        initialConfig,
        transport.connectCalls[0].initialSessionConfig!,
        transport.updateSessionConfigCalls.at(-1)!,
      ]) {
        const normalized = toNewSessionConfig(config);
        expect(normalized.audio?.input?.format).toEqual(
          explicitInput
            ? { type: 'audio/pcm', rate: 24000 }
            : { type: 'audio/pcma' },
        );
        expect(normalized.audio?.output?.format).toEqual({
          type: 'audio/pcma',
        });
        expect(normalized.audio?.output?.voice).toBe('verse');
      }
      session.close();
    },
  );

  it('computes initial session config with tracing metadata and prompt', async () => {
    const agent = new RealtimeAgent({
      name: 'A',
      handoffs: [],
      prompt: () => ({
        promptId: 'prompt-1',
        version: '1',
        variables: { foo: 'bar' },
      }),
    });
    const t = new FakeTransport();
    const s = new RealtimeSession(agent, {
      transport: t,
      workflowName: 'wf',
      groupId: 'group-1',
      traceMetadata: { region: 'us' },
    });

    const config = await s.getInitialSessionConfig();
    expect(config.tracing).toEqual({
      workflow_name: 'wf',
      group_id: 'group-1',
      metadata: { region: 'us' },
    });
    expect(config.prompt).toEqual({
      promptId: 'prompt-1',
      version: '1',
      variables: { foo: 'bar' },
    });
  });

  it('updateHistory accepts callback', () => {
    const item = createMessage('1', 'hi');
    session.updateHistory([item]);
    session.updateHistory((hist) => hist.slice(1));
    const [oldHist, newHist] = transport.resetHistoryCalls[1];
    expect(oldHist).toEqual([]);
    expect(newHist).toEqual([]);
  });

  it('triggers final text guardrail and emits feedback without interrupting audio', async () => {
    const runMock = vi.fn(async () => ({
      guardrail: { name: 'test', version: '1', policyHint: 'bad' },
      output: { tripwireTriggered: true, outputInfo: { r: 'bad' } },
    }));
    vi.spyOn(guardrailModule, 'defineRealtimeOutputGuardrail').mockReturnValue({
      run: runMock,
    } as any);
    transport = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    session = new RealtimeSession(agent, {
      transport,
      outputGuardrails: [
        {
          name: 'test',
          execute: async () => ({ tripwireTriggered: true }),
        } as any,
      ],
      outputGuardrailSettings: { debounceTextLength: -1 },
    });
    await session.connect({ apiKey: 'test' });

    const guardrailTripped = waitForEvent<any[]>(session, 'guardrail_tripped');
    transport.emit('turn_done', {
      response: {
        output: [fakeModelMessage('bad output')],
        usage: new Usage(),
      },
    } as any);
    const [, , , details] = await guardrailTripped;
    expect(transport.interruptCalls).toBe(0);
    expect(transport.sendMessageCalls.at(-1)?.[0]).toContain('blocked');
    expect(details).toEqual({ itemId: '123' });
    vi.restoreAllMocks();
  });

  it('derives text response ownership from deltas for generic start events', async () => {
    const runMock = vi.fn(async (_args: any) => ({
      guardrail: { name: 'test', version: '1', policyHint: 'bad' },
      output: { tripwireTriggered: true, outputInfo: { r: 'bad' } },
    }));
    vi.spyOn(guardrailModule, 'defineRealtimeOutputGuardrail').mockReturnValue({
      run: runMock,
    } as any);
    const localTransport = new FakeTransport();
    const sourceAgent = new RealtimeAgent({ name: 'Source', handoffs: [] });
    const newerAgent = new RealtimeAgent({ name: 'Newer', handoffs: [] });
    const localSession = new RealtimeSession(sourceAgent, {
      transport: localTransport,
      outputGuardrails: [
        {
          name: 'test',
          execute: async () => ({ tripwireTriggered: true }),
        } as any,
      ],
      outputGuardrailSettings: { debounceTextLength: 3 },
    });
    await localSession.connect({ apiKey: 'test' });

    localTransport.emit('turn_started', {
      type: 'response_started',
    });
    await localSession.updateAgent(newerAgent);
    const guardrailTripped = waitForEvent<any[]>(
      localSession,
      'guardrail_tripped',
    );
    localTransport.emit('output_text_delta', {
      type: 'output_text_delta',
      delta: 'bad',
      itemId: 'item-1',
      responseId: 'response-1',
    });

    const [, eventAgent, , details] = await guardrailTripped;
    expect(eventAgent).toBe(sourceAgent);
    expect(details).toEqual({ itemId: 'item-1' });
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(runMock.mock.calls[0]?.[0].agent).toBe(sourceAgent);
    expect(localTransport.sendEventCalls).toContainEqual({
      type: 'response.cancel',
      response_id: 'response-1',
    });
    expect(localTransport.interruptCalls).toBe(0);
    expect(localTransport.sendMessageCalls.at(-1)?.[0]).toContain('blocked');
    vi.restoreAllMocks();
  });

  it('does not let a stale text guardrail interrupt a newer response', async () => {
    const resolvers = new Map<
      string,
      (result: {
        guardrail: { name: string; version: string; policyHint: string };
        output: { tripwireTriggered: boolean; outputInfo: { text: string } };
      }) => void
    >();
    const runMock = vi.fn(
      async ({ agentOutput }: { agentOutput: unknown }) =>
        new Promise<any>((resolve) => {
          resolvers.set(String(agentOutput), resolve);
        }),
    );
    vi.spyOn(guardrailModule, 'defineRealtimeOutputGuardrail').mockReturnValue({
      run: runMock,
    } as any);
    const localTransport = new FakeTransport();
    const sourceAgent = new RealtimeAgent({ name: 'Source', handoffs: [] });
    const newerAgent = new RealtimeAgent({ name: 'Newer', handoffs: [] });
    const localSession = new RealtimeSession(sourceAgent, {
      transport: localTransport,
      outputGuardrails: [{ name: 'test', execute: async () => ({}) } as any],
      outputGuardrailSettings: { debounceTextLength: 1 },
    });
    const trippedAgents: unknown[] = [];
    localSession.on('guardrail_tripped', (_context, agent) => {
      trippedAgents.push(agent);
    });
    await localSession.connect({ apiKey: 'test' });

    localTransport.emit('turn_started', {
      type: 'response_started',
      providerData: { response: { id: 'response-a' } },
    });
    localTransport.emit('output_text_delta', {
      type: 'output_text_delta',
      delta: 'alpha',
      itemId: 'item-a',
      responseId: 'response-a',
    });
    await vi.waitFor(() => expect(resolvers.has('alpha')).toBe(true));

    await localSession.updateAgent(newerAgent);
    localTransport.emit('turn_started', {
      type: 'response_started',
      providerData: { response: { id: 'response-b' } },
    });
    localTransport.emit('output_text_delta', {
      type: 'output_text_delta',
      delta: 'bravo',
      itemId: 'item-b',
      responseId: 'response-b',
    });
    await vi.waitFor(() => expect(resolvers.has('bravo')).toBe(true));

    resolvers.get('bravo')!({
      guardrail: { name: 'test', version: '1', policyHint: 'bad' },
      output: { tripwireTriggered: true, outputInfo: { text: 'bravo' } },
    });
    await vi.waitFor(() => expect(trippedAgents).toEqual([newerAgent]));
    expect(localTransport.sendEventCalls).toEqual([
      { type: 'response.cancel', response_id: 'response-b' },
    ]);
    expect(localTransport.sendMessageCalls).toHaveLength(1);

    resolvers.get('alpha')!({
      guardrail: { name: 'test', version: '1', policyHint: 'bad' },
      output: { tripwireTriggered: true, outputInfo: { text: 'alpha' } },
    });
    await vi.waitFor(() =>
      expect(trippedAgents).toEqual([newerAgent, sourceAgent]),
    );
    expect(localTransport.sendEventCalls).toEqual([
      { type: 'response.cancel', response_id: 'response-b' },
    ]);
    expect(localTransport.sendMessageCalls).toHaveLength(1);
    expect(localTransport.interruptCalls).toBe(0);
    vi.restoreAllMocks();
  });

  it('ignores guardrail results from a closed connection', async () => {
    let resolveGuardrail!: (result: any) => void;
    const runMock = vi.fn(
      async () =>
        new Promise<any>((resolve) => {
          resolveGuardrail = resolve;
        }),
    );
    vi.spyOn(guardrailModule, 'defineRealtimeOutputGuardrail').mockReturnValue({
      run: runMock,
    } as any);
    const localTransport = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    const localSession = new RealtimeSession(agent, {
      transport: localTransport,
      outputGuardrails: [{ name: 'test', execute: async () => ({}) } as any],
      outputGuardrailSettings: { debounceTextLength: 1 },
    });
    const guardrailTripped = vi.fn();
    localSession.on('guardrail_tripped', guardrailTripped);
    await localSession.connect({ apiKey: 'test' });
    localTransport.emit('turn_started', {
      type: 'response_started',
      providerData: { response: { id: 'response-1' } },
    });
    localTransport.emit('output_text_delta', {
      type: 'output_text_delta',
      delta: 'bad',
      itemId: 'item-1',
      responseId: 'response-1',
    });
    await vi.waitFor(() => expect(runMock).toHaveBeenCalledTimes(1));

    localSession.close();
    resolveGuardrail({
      guardrail: { name: 'test', version: '1', policyHint: 'bad' },
      output: { tripwireTriggered: true, outputInfo: { text: 'bad' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(guardrailTripped).not.toHaveBeenCalled();
    expect(localTransport.sendEventCalls).toHaveLength(0);
    expect(localTransport.sendMessageCalls).toHaveLength(0);
    expect(localTransport.interruptCalls).toBe(0);
    vi.restoreAllMocks();
  });

  it('emits assistant transcript on agent_end when a tool call follows', async () => {
    const transport = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'Listener' });
    const scenarioSession = new RealtimeSession(agent, { transport });
    const sessionAgentEnd = vi.fn();
    const agentAgentEnd = vi.fn();
    const transcript = 'Sure, let me get that for you. One moment.';

    scenarioSession.on('agent_end', sessionAgentEnd);
    agent.on('agent_end', agentAgentEnd);

    await scenarioSession.connect({ apiKey: 'test-key' });

    transport.emit('turn_done', {
      response: {
        id: 'resp-1',
        output: [
          {
            id: 'msg-1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_audio', transcript }],
          },
          {
            id: 'call-1',
            type: 'function_call',
            callId: 'call-1',
            name: 'getCallerPhone',
            arguments: '{}',
            status: 'completed',
          },
        ],
        usage: new Usage(),
      },
    } as any);

    expect(sessionAgentEnd).toHaveBeenCalledTimes(1);
    expect(sessionAgentEnd.mock.calls[0][2]).toBe(transcript);
    expect(agentAgentEnd).toHaveBeenCalledTimes(1);
    expect(agentAgentEnd.mock.calls[0][1]).toBe(transcript);
  });

  it('attributes agent_end to the response agent after a handoff', async () => {
    const transport = new FakeTransport();
    const targetAgent = new RealtimeAgent({ name: 'Billing' });
    const sourceAgent = new RealtimeAgent({
      name: 'Triage',
      handoffs: [targetAgent],
    });
    const scenarioSession = new RealtimeSession(sourceAgent, { transport });
    const sessionAgentEnd = vi.fn();
    const sourceAgentEnd = vi.fn();
    const targetAgentEnd = vi.fn();
    const transcript = 'I will transfer you to billing.';

    scenarioSession.on('agent_end', sessionAgentEnd);
    sourceAgent.on('agent_end', sourceAgentEnd);
    targetAgent.on('agent_end', targetAgentEnd);
    await scenarioSession.connect({ apiKey: 'test-key' });

    transport.emit('turn_started', {
      type: 'response_started',
      providerData: { response: { id: 'source-response' } },
    });
    transport.emit('function_call', {
      type: 'function_call',
      name: 'transfer_to_Billing',
      callId: 'handoff-call',
      arguments: '{}',
      responseId: 'source-response',
    } as any);

    await vi.waitFor(() => {
      expect(scenarioSession.currentAgent).toBe(targetAgent);
    });

    transport.emit('turn_done', {
      response: {
        id: 'source-response',
        output: [
          {
            id: 'msg-1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_audio', transcript }],
          },
        ],
        usage: new Usage(),
      },
    } as any);

    expect(sessionAgentEnd).toHaveBeenCalledWith(
      expect.anything(),
      sourceAgent,
      transcript,
    );
    expect(sourceAgentEnd).toHaveBeenCalledWith(expect.anything(), transcript);
    expect(targetAgentEnd).not.toHaveBeenCalled();
    expect(scenarioSession.currentAgent).toBe(targetAgent);
  });

  it('merges completed audio transcripts into history', async () => {
    const transport = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'Listener' });
    const scenarioSession = new RealtimeSession(agent, { transport });
    const historyEvents: any[] = [];
    scenarioSession.on('history_updated', (h) => historyEvents.push([...h]));

    await scenarioSession.connect({ apiKey: 'test-key' });

    transport.emit('item_update', {
      itemId: 'audio-1',
      type: 'message',
      role: 'user',
      status: 'in_progress',
      content: [
        {
          type: 'input_audio',
          audio: 'AA==',
          transcript: null,
        },
      ],
    } as any);

    expect(scenarioSession.history[0]?.itemId).toBe('audio-1');
    const historyUpdated = waitForEvent<[RealtimeItem[]]>(
      scenarioSession,
      'history_updated',
    );
    transport.emit('*', {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'audio-1',
      transcript: 'hello audio',
    });

    const [updatedHistory] = await historyUpdated;
    const updatedMessage = updatedHistory[0] as any;
    expect(historyEvents.at(-1)?.[0]?.content?.[0]?.transcript).toBe(
      'hello audio',
    );
    expect(updatedMessage.content[0]?.transcript).toBe('hello audio');
    expect(updatedMessage.status).toBe('completed');
  });

  it('resets guardrail debounce per transcript item', async () => {
    let guardrailRuns = 0;
    let resolveSecondRun!: () => void;
    const secondRunSeen = new Promise<void>((resolve) => {
      resolveSecondRun = resolve;
    });
    const runMock = vi.fn(async () => {
      guardrailRuns += 1;
      if (guardrailRuns === 2) {
        resolveSecondRun();
      }
      return { output: {} };
    });
    vi.spyOn(guardrailModule, 'defineRealtimeOutputGuardrail').mockReturnValue({
      run: runMock,
    } as any);
    const t = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    const s = new RealtimeSession(agent, {
      transport: t,
      outputGuardrails: [{ name: 'test', execute: async () => ({}) } as any],
      outputGuardrailSettings: { debounceTextLength: 1 },
    });
    await s.connect({ apiKey: 'test' });
    t.emit('audio_transcript_delta', {
      delta: 'a',
      itemId: '1',
      responseId: 'z',
    } as any);
    t.emit('audio_transcript_delta', {
      delta: 'a',
      itemId: '2',
      responseId: 'z',
    } as any);
    await secondRunSeen;
    expect(runMock).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it('emits errors for item update/delete failures', () => {
    const errors: any[] = [];
    session.on('error', (e) => errors.push(e));
    const spy = vi
      .spyOn(utils, 'updateRealtimeHistory')
      .mockImplementation(() => {
        throw new Error('update');
      });
    transport.emit('item_update', createMessage('1', 'hi'));
    expect(errors[0].error).toBeInstanceOf(Error);
    expect(errors[0].error.message).toBe('update');
    spy.mockRestore();

    const filterSpy = vi
      .spyOn(Array.prototype, 'filter')
      .mockImplementationOnce(() => {
        throw new Error('delete');
      });
    transport.emit('item_deleted', { itemId: '1' } as any);
    expect(errors[1].error.message).toBe('delete');
    filterSpy.mockRestore();
  });

  it.each(['tools', 'instructions'] as const)(
    'ignores an agent update still preparing %s when the session reconnects',
    async (pending) => {
      let started!: () => void;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => (started = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      async function pause() {
        started();
        await released;
      }
      const initial = new RealtimeAgent({
        name: 'First',
        instructions: 'First',
      });
      const next = new RealtimeAgent({
        name: 'Next',
        instructions: async () => {
          if (pending === 'instructions') await pause();
          return 'Next';
        },
        tools: [
          tool({
            name: 'next_only',
            description: 'Only available to the next agent',
            parameters: z.object({}),
            isEnabled: async () => {
              if (pending === 'tools') await pause();
              return true;
            },
            execute: async () => 'done',
          }),
        ],
      });
      const transport = new FakeTransport();
      const session = new RealtimeSession(initial, { transport });
      await session.connect({ apiKey: 'test' });
      const updating = session.updateAgent(next);
      await waiting;
      session.close();
      await session.connect({ apiKey: 'test' });
      release();
      await updating;

      expect(session.currentAgent).toBe(initial);
      expect(
        transport.connectCalls.at(-1)?.initialSessionConfig?.instructions,
      ).toBe('First');
      expect(transport.updateSessionConfigCalls).toHaveLength(0);
      session.close();
    },
  );

  it('does not apply a handoff that resolves after reconnecting', async () => {
    let markHandoffStarted: () => void = () => {};
    let releaseHandoff: () => void = () => {};
    const handoffStarted = new Promise<void>((resolve) => {
      markHandoffStarted = resolve;
    });
    const handoffReleased = new Promise<void>((resolve) => {
      releaseHandoff = resolve;
    });
    const targetAgent = new RealtimeAgent({ name: 'StaleHandoffTarget' });
    const delayedHandoff = handoff(targetAgent, {
      onHandoff: async () => {
        markHandoffStarted();
        await handoffReleased;
      },
    });
    const sourceAgent = new RealtimeAgent({
      name: 'StaleHandoffSource',
      handoffs: [delayedHandoff],
    });
    const localTransport = new FakeTransport();
    const localSession = new RealtimeSession(sourceAgent, {
      transport: localTransport,
    });
    const sessionHandoff = vi.fn();
    const sourceHandoff = vi.fn();
    localSession.on('agent_handoff', sessionHandoff);
    sourceAgent.on('agent_handoff', sourceHandoff);
    await localSession.connect({ apiKey: 'test' });

    localTransport.emit('function_call', {
      type: 'function_call',
      name: delayedHandoff.toolName,
      callId: 'stale-handoff-call',
      arguments: '{}',
      responseId: 'stale-handoff-response',
    } as any);
    await handoffStarted;

    localSession.close();
    await localSession.connect({ apiKey: 'test' });
    releaseHandoff();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(localSession.currentAgent).toBe(sourceAgent);
    expect(sessionHandoff).not.toHaveBeenCalled();
    expect(sourceHandoff).not.toHaveBeenCalled();
    expect(localTransport.updateSessionConfigCalls).toHaveLength(0);
    expect(localTransport.sendFunctionCallOutputCalls).toHaveLength(0);
  });

  it.each(['agent', 'session'])(
    'keeps the submitted handoff when a %s listener throws',
    async (observer) => {
      const sourceCall = vi.fn(async () => 'source');
      const targetCall = vi.fn(async () => 'target');
      const lookup = (execute: () => Promise<string>) =>
        tool({
          name: 'lookup',
          description: 'Look up an order',
          parameters: z.object({}),
          execute,
        });
      const target = new RealtimeAgent({
        name: 'Billing',
        tools: [lookup(targetCall)],
      });
      const source = new RealtimeAgent({
        name: 'Support',
        tools: [lookup(sourceCall)],
        handoffs: [target],
      });
      const wire = new FakeTransport();
      const active = new RealtimeSession(source, { transport: wire });
      const failure = new Error('observer failed');
      const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const fail = () => {
        throw failure;
      };
      if (observer === 'agent') source.on('agent_handoff', fail);
      else active.on('agent_handoff', fail);
      const errors = vi.fn();
      active.on('error', errors);
      await active.connect({ apiKey: 'test' });

      wire.emit('function_call', {
        type: 'function_call',
        name: 'transfer_to_Billing',
        callId: 'handoff',
        arguments: '{}',
        responseId: 'first',
      });
      await vi.waitFor(() =>
        expect(errors).toHaveBeenCalledWith({ type: 'error', error: failure }),
      );
      expect(log).toHaveBeenCalledOnce();
      log.mockRestore();
      expect(active.currentAgent.name).toBe(target.name);
      expect(wire.sendFunctionCallOutputCalls).toHaveLength(1);

      const result = wire.waitForNextFunctionCallOutput();
      wire.emit('function_call', {
        type: 'function_call',
        name: 'lookup',
        callId: 'order',
        arguments: '{}',
        responseId: 'next',
      });
      expect((await result)[1]).toBe('target');
      expect(targetCall).toHaveBeenCalledOnce();
      expect(sourceCall).not.toHaveBeenCalled();
      active.close();
    },
  );

  it('preserves the handoff error and caches the transfer when an MCP listener also throws', async () => {
    const target = new RealtimeAgent({ name: 'Billing' });
    const source = new RealtimeAgent({
      name: 'Support',
      handoffs: [target],
      tools: [
        hostedMcpTool({
          serverLabel: 'example',
          serverUrl: 'https://example.invalid/mcp',
          requireApproval: 'always',
        }),
      ],
    });
    const wire = new FakeTransport();
    const active = new RealtimeSession(source, { transport: wire });
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const errors = vi.fn();
    active.on('error', errors);
    await active.connect({ apiKey: 'test' });
    wire.emit('mcp_tools_listed', {
      serverLabel: 'example',
      tools: [
        {
          name: 'lookup',
          description: 'Look up an order',
          input_schema: { type: 'object' },
        },
      ],
    });
    const failure = new Error('handoff failed');
    active.on('agent_handoff', () => {
      throw failure;
    });
    active.on('mcp_tools_changed', () => {
      throw new Error('tools changed');
    });
    const call = {
      type: 'function_call',
      name: 'transfer_to_Billing',
      callId: 'handoff',
      arguments: '{}',
      responseId: 'first',
    } as const;
    wire.emit('function_call', call);
    await vi.waitFor(() =>
      expect(errors).toHaveBeenCalledWith({ type: 'error', error: failure }),
    );
    expect(wire.sendFunctionCallOutputCalls).toHaveLength(1);
    const updates = wire.updateSessionConfigCalls.length;
    wire.emit('function_call', call);
    await vi.waitFor(() =>
      expect(wire.sendFunctionCallOutputCalls).toHaveLength(2),
    );
    expect(wire.updateSessionConfigCalls).toHaveLength(updates);
    expect(errors).toHaveBeenCalledOnce();
    log.mockRestore();
    active.close();
  });

  it('skips the automatic MCP response when the completion listener closes the session', () => {
    const completed = {
      itemId: 'mcp',
      type: 'mcp_call',
      name: 'end_call',
      arguments: '{}',
      output: 'done',
      status: 'completed',
    } as const;
    transport.emit('mcp_tool_call_completed', completed);
    expect(transport.sendEventCalls).toEqual([{ type: 'response.create' }]);
    session.on('mcp_tool_call_completed', () => session.close());
    transport.emit('mcp_tool_call_completed', {
      ...completed,
      itemId: 'terminal',
    });
    expect(transport.sendEventCalls).toHaveLength(1);
  });

  it.each([false, true])(
    'respects a session close during handoff (source listener throws: %s)',
    async (throws) => {
      const targetAgent = new RealtimeAgent({ name: 'CloseHandoffTarget' });
      const localHandoff = handoff(targetAgent);
      const sourceAgent = new RealtimeAgent({
        name: 'CloseHandoffSource',
        handoffs: [localHandoff],
      });
      const localTransport = new FakeTransport();
      const localSession = new RealtimeSession(sourceAgent, {
        transport: localTransport,
      });
      const close = vi.fn(() => localSession.close());
      localSession.on('agent_handoff', close);
      const errors = vi.fn();
      localSession.on('error', errors);
      const failure = new Error('source listener failed');
      const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
      if (throws) {
        sourceAgent.on('agent_handoff', () => {
          throw failure;
        });
      }
      await localSession.connect({ apiKey: 'test' });

      localTransport.emit('function_call', {
        type: 'function_call',
        name: localHandoff.toolName,
        callId: 'close-handoff-call',
        arguments: '{}',
        responseId: 'close-handoff-response',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      log.mockRestore();
      expect(close).toHaveBeenCalledOnce();
      if (throws)
        expect(errors).toHaveBeenCalledWith({ type: 'error', error: failure });
      else expect(errors).not.toHaveBeenCalled();
      expect(localSession.currentAgent).toBe(sourceAgent);
      expect(localTransport.sendFunctionCallOutputCalls).toHaveLength(0);
    },
  );

  it('replays a committed realtime handoff without invoking it twice', async () => {
    const targetAgent = new RealtimeAgent({ name: 'ReplayTarget' });
    const sourceAgent = new RealtimeAgent({
      name: 'ReplaySource',
      handoffs: [targetAgent],
    });
    const handoffSpy = vi.fn();
    sourceAgent.on('agent_handoff', handoffSpy);
    const localTransport = new FakeTransport();
    const localSession = new RealtimeSession(sourceAgent, {
      transport: localTransport,
    });
    await localSession.connect({ apiKey: 'test' });
    localTransport.emit('turn_started', {
      type: 'response_started',
      providerData: { response: { id: 'handoff-replay-response' } },
    });
    const toolCall: TransportToolCallEvent = {
      type: 'function_call',
      name: 'transfer_to_ReplayTarget',
      callId: 'realtime-handoff-replay',
      arguments: '{}',
      responseId: 'handoff-replay-response',
    };

    const firstOutput = localTransport.waitForNextFunctionCallOutput();
    localTransport.emit('function_call', toolCall);
    await firstOutput;
    const replayOutput = localTransport.waitForNextFunctionCallOutput();
    localTransport.emit('function_call', toolCall);
    await replayOutput;

    expect(localSession.currentAgent).toBe(targetAgent);
    expect(handoffSpy).toHaveBeenCalledTimes(1);
    expect(localTransport.sendFunctionCallOutputCalls).toHaveLength(2);
  });

  it('handles usage and audio interrupted events', () => {
    const usage = new Usage({ totalTokens: 5 });
    transport.emit('usage_update', usage);
    expect(session.usage.totalTokens).toBe(5);

    let audioEvents = 0;
    session.on('audio_interrupted', () => audioEvents++);
    transport.emit('audio_interrupted');
    expect(audioEvents).toBe(1);
  });

  it('emits audio_start when audio begins', () => {
    let startEvents = 0;
    session.on('audio_start', () => startEvents++);
    transport.emit('turn_started', {} as any);
    transport.emit('audio', {
      type: 'audio',
      data: new ArrayBuffer(1),
      responseId: 'r',
    } as any);
    transport.emit('audio', {
      type: 'audio',
      data: new ArrayBuffer(1),
      responseId: 'r',
    } as any);
    expect(startEvents).toBe(1);
    transport.emit('audio_done');
    transport.emit('turn_started', {} as any);
    transport.emit('audio', {
      type: 'audio',
      data: new ArrayBuffer(1),
      responseId: 'r2',
    } as any);
    expect(startEvents).toBe(2);
  });

  it.each([
    'instructions',
    'transport',
    'superseded',
    'late failure',
    'tool handoff',
  ])(
    'keeps new responses on the committed agent after an update (%s)',
    async (scenario) => {
      const lookup = (name: string) =>
        tool({
          name: 'lookup',
          description: name,
          parameters: z.object({}),
          execute: async () => name,
        });
      const latest = new RealtimeAgent({
        name: 'Latest',
        instructions: 'Latest',
        tools: [lookup('Latest')],
      });
      const first = new RealtimeAgent({
        name: 'First',
        tools: [lookup('First')],
        handoffs: [latest],
      });
      const transport = new FakeTransport();
      const session = new RealtimeSession(first, { transport });
      await session.connect({ apiKey: 'test' });
      const handoff = vi.fn();
      const sourceHandoff = vi.fn();
      session.on('agent_handoff', handoff);
      first.on('agent_handoff', sourceHandoff);
      const failure = new Error('update failed');
      let entered!: () => void;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => (entered = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const candidate = new RealtimeAgent({
        name: 'Candidate',
        tools: [lookup('Candidate')],
        instructions: async () => {
          entered();
          await gate;
          if (scenario === 'instructions' || scenario === 'late failure')
            throw failure;
          return 'Candidate';
        },
      });
      const pending = session.updateAgent(candidate);
      await waiting;
      expect(session.currentAgent).toBe(first);
      const superseded =
        scenario === 'superseded' || scenario === 'tool handoff';
      const overlap = superseded || scenario === 'late failure';
      if (scenario === 'tool handoff') {
        const transferred = transport.waitForNextFunctionCallOutput();
        transport.emit('function_call', {
          type: 'function_call',
          name: 'transfer_to_Latest',
          arguments: '{}',
          callId: 'transfer',
          responseId: 'original',
        } as any);
        await transferred;
      } else if (overlap) await session.updateAgent(latest);
      if (scenario === 'transport') {
        vi.spyOn(transport, 'updateSessionConfig').mockImplementationOnce(
          () => {
            throw failure;
          },
        );
      }
      release();
      if (superseded) await expect(pending).resolves.toBe(candidate);
      else await expect(pending).rejects.toBe(failure);

      const active = overlap ? latest : first;
      expect(session.currentAgent).toBe(active);
      expect(handoff).toHaveBeenCalledTimes(overlap ? 1 : 0);
      expect(sourceHandoff).toHaveBeenCalledTimes(overlap ? 1 : 0);
      expect(transport.updateSessionConfigCalls).toHaveLength(overlap ? 1 : 0);
      if (overlap) {
        expect(transport.updateSessionConfigCalls[0]).toMatchObject({
          instructions: 'Latest',
          tools: [{ name: 'lookup', description: 'Latest' }],
        });
      }
      transport.emit('turn_started', {
        type: 'response_started',
        providerData: { response: { id: 'fresh' } },
      });
      const output = transport.waitForNextFunctionCallOutput();
      transport.emit('function_call', {
        type: 'function_call',
        name: 'lookup',
        arguments: '{}',
        callId: 'lookup-call',
        responseId: 'fresh',
      } as any);
      expect((await output)[1]).toBe(active.name);
      session.close();
    },
  );

  it('completes a superseded handoff without transferring away from a newer agent', async () => {
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const target = new RealtimeAgent({
      name: 'Target',
      instructions: 'Target',
    });
    const isEnabled = vi.fn(async () => true);
    const transfer = handoff(target, { isEnabled });
    const first = new RealtimeAgent({ name: 'First', handoffs: [transfer] });
    const latest = new RealtimeAgent({
      name: 'Latest',
      instructions: 'Latest',
    });
    const transport = new FakeTransport();
    const session = new RealtimeSession(first, { transport });
    await session.connect({ apiKey: 'test' });
    isEnabled.mockImplementationOnce(async () => {
      entered();
      await gate;
      return true;
    });
    const output = transport.waitForNextFunctionCallOutput();
    transport.emit('function_call', {
      type: 'function_call',
      name: 'transfer_to_Target',
      arguments: '{}',
      callId: 'transfer',
      responseId: 'original',
    } as any);
    await waiting;
    await session.updateAgent(latest);
    release();
    expect((await output)[1]).toContain('superseded');
    expect(session.currentAgent).toBe(latest);
    expect(
      transport.updateSessionConfigCalls.map((config) => config.instructions),
    ).toEqual(['Latest']);
    session.close();
  });

  it('keeps a pending update when a typed handoff fails validation', async ({
    onTestFinished,
  }) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => {
      logged.mockRestore();
    });
    const transfer = handoff(new RealtimeAgent({ name: 'Target' }), {
      inputType: z.object({ reason: z.string() }),
      onHandoff: vi.fn(),
    });
    const first = new RealtimeAgent({ name: 'First', handoffs: [transfer] });
    const transport = new FakeTransport();
    const session = new RealtimeSession(first, { transport });
    await session.connect({ apiKey: 'test' });
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const next = new RealtimeAgent({
      name: 'Next',
      instructions: async () => {
        entered();
        await gate;
        return 'Next';
      },
    });
    const pending = session.updateAgent(next);
    await waiting;
    const error = new Promise<unknown>((resolve) =>
      session.on('error', (event) => resolve(event.error)),
    );
    transport.emit('function_call', {
      type: 'function_call',
      name: transfer.toolName,
      arguments: '{}',
      callId: 'invalid',
      responseId: 'original',
    } as TransportToolCallEvent);
    expect(await error).toBeInstanceOf(ModelBehaviorError);
    expect(logged).toHaveBeenCalled();
    release();
    await pending;
    expect(session.currentAgent.name).toBe(next.name);
    expect(transport.updateSessionConfigCalls).toMatchObject([
      { instructions: 'Next', tools: [] },
    ]);
    session.close();
  });

  it('binds queued turns and MCP approvals to the new agent after a synchronous send', async () => {
    const agent = (name: string) =>
      new RealtimeAgent({
        name,
        tools: [
          tool({
            name: 'lookup',
            description: name,
            parameters: z.object({}),
            execute: async () => name,
          }),
        ],
      });
    const transport = new FakeTransport();
    const session = new RealtimeSession(agent('First'), { transport });
    await session.connect({ apiKey: 'test' });
    const next = agent('Next');
    const approval = waitForEvent<any[]>(session, 'tool_approval_requested');
    // Queue both events at the transport boundary before the caller resumes.
    const send = transport.updateSessionConfig.bind(transport);
    vi.spyOn(transport, 'updateSessionConfig').mockImplementationOnce(
      (config) => {
        send(config);
        queueMicrotask(() => {
          transport.emit('turn_started', {
            type: 'response_started',
            providerData: { response: { id: 'fresh' } },
          });
          transport.emit('mcp_approval_request', {
            itemId: 'approval',
            type: 'mcp_approval_request',
            serverLabel: 'server',
            name: 'lookup',
            arguments: {},
            approved: null,
          });
        });
      },
    );
    await session.updateAgent(next);
    const [, owner, request] = await approval;
    expect(owner.name).toBe('Next');
    expect(request.approvalItem.agent).toBe(next);
    const output = transport.waitForNextFunctionCallOutput();
    transport.emit('function_call', {
      type: 'function_call',
      name: 'lookup',
      arguments: '{}',
      callId: 'lookup-call',
      responseId: 'fresh',
    } as TransportToolCallEvent);
    expect((await output)[1]).toBe('Next');
    session.close();
  });

  it('preserves custom audio formats across updateAgent', async () => {
    const t = new FakeTransport();
    const agent = new RealtimeAgent({ name: 'Orig', handoffs: [] });
    const s = new RealtimeSession(agent, {
      transport: t,
      config: {
        audio: {
          input: { format: 'g711_ulaw' },
          output: { format: 'g711_ulaw' },
        },
      },
    });
    await s.connect({ apiKey: 'test' });
    const newAgent = new RealtimeAgent({ name: 'Next', handoffs: [] });
    await s.updateAgent(newAgent);
    // Find the last updateSessionConfig call
    const last = t.updateSessionConfigCalls.at(-1)!;
    expect((last as any).audio?.input?.format).toBe('g711_ulaw');
    expect((last as any).audio?.output?.format).toBe('g711_ulaw');
  });

  it('defaults item status to completed for done output items without status', async () => {
    class TestTransport extends OpenAIRealtimeBase {
      status: 'connected' | 'disconnected' | 'connecting' | 'disconnecting' =
        'connected';
      connect = vi.fn(async () => {});
      sendEvent = vi.fn();
      mute = vi.fn();
      close = vi.fn();
      interrupt = vi.fn();
      get muted() {
        return false;
      }
    }
    const transport = new TestTransport();
    const agent = new RealtimeAgent({ name: 'A', handoffs: [] });
    const session = new RealtimeSession(agent, { transport });
    await session.connect({ apiKey: 'test' });
    const historyEvents: RealtimeItem[][] = [];
    session.on('history_updated', (h) => historyEvents.push([...h]));
    (transport as any)._onMessage({
      data: JSON.stringify({
        type: 'response.output_item.done',
        event_id: 'e',
        item: {
          id: 'm1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'hi' }],
        },
        output_index: 0,
        response_id: 'r1',
      }),
    });
    const latest = historyEvents.at(-1)!;
    const msg = latest.find(
      (i): i is Extract<RealtimeItem, { type: 'message'; role: 'assistant' }> =>
        i.type === 'message' &&
        i.role === 'assistant' &&
        (i as any).itemId === 'm1',
    );
    expect(msg).toBeDefined();
    expect(msg!.status).toBe('completed');
  });

  it('preserves explicit completed status on done', async () => {
    class TestTransport extends OpenAIRealtimeBase {
      status: 'connected' | 'disconnected' | 'connecting' | 'disconnecting' =
        'connected';
      connect = vi.fn(async () => {});
      sendEvent = vi.fn();
      mute = vi.fn();
      close = vi.fn();
      interrupt = vi.fn();
      get muted() {
        return false;
      }
    }
    const transport = new TestTransport();
    const session = new RealtimeSession(
      new RealtimeAgent({ name: 'A', handoffs: [] }),
      { transport },
    );
    await session.connect({ apiKey: 'test' });

    const historyEvents: RealtimeItem[][] = [];
    session.on('history_updated', (h) => historyEvents.push([...h]));

    (transport as any)._onMessage({
      data: JSON.stringify({
        type: 'response.output_item.done',
        event_id: 'e',
        item: {
          id: 'm2',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'hi again' }],
        },
        output_index: 0,
        response_id: 'r2',
      }),
    });

    const latest = historyEvents.at(-1)!;
    const msg = latest.find(
      (i): i is Extract<RealtimeItem, { type: 'message'; role: 'assistant' }> =>
        i.type === 'message' &&
        i.role === 'assistant' &&
        (i as any).itemId === 'm2',
    );
    expect(msg).toBeDefined();
    expect(msg!.status).toBe('completed'); // ensure we didn't overwrite server status
  });
});
