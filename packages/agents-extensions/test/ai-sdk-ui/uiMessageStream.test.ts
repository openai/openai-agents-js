import { describe, expect, test, vi } from 'vitest';
import {
  Agent,
  MemorySession,
  OpenAIResponsesModel,
  Runner,
  hostedMcpTool,
  tool,
  toolSearchTool,
  RunItemStreamEvent,
  RunRawModelStreamEvent,
  RunMessageOutputItem,
  RunReasoningItem,
  RunToolApprovalItem,
  RunToolCallItem,
  RunToolCallOutputItem,
  RunToolSearchCallItem,
  RunToolSearchOutputItem,
} from '@openai/agents';
import type { RunStreamEvent } from '@openai/agents';
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider';
import {
  DefaultChatTransport,
  readUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
} from 'ai';
import OpenAI from 'openai';
import { z } from 'zod';
import { aisdk } from '../../src/ai-sdk';
import { stubModel } from '../ai-sdk/fixtures';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  modelStream,
} from '@openai/agents-core/testing';
import {
  createAiSdkUiMessageStream,
  createAiSdkUiMessageStreamResponse,
} from '../../src/ai-sdk-ui/index';

async function readResponseText(response: Response): Promise<string> {
  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    output += decoder.decode(value, { stream: true });
  }

  output += decoder.decode();
  return output;
}

async function readUiMessageChunks(
  response: Response,
): Promise<UIMessageChunk[]> {
  const raw = await readResponseText(response);
  const chunks: UIMessageChunk[] = [];

  for (const block of raw.split('\n\n')) {
    const line = block.trim();
    if (!line) {
      continue;
    }
    if (!line.startsWith('data: ')) {
      continue;
    }

    const payload = line.slice('data: '.length);
    if (payload === '[DONE]') {
      continue;
    }

    chunks.push(JSON.parse(payload));
  }

  return chunks;
}

async function readUiMessageStream(
  stream: ReadableStream<UIMessageChunk>,
): Promise<UIMessageChunk[]> {
  const reader = stream.getReader();
  const chunks: UIMessageChunk[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return chunks;
}

function createRunEventStream(
  events: RunStreamEvent[],
): ReadableStream<RunStreamEvent> {
  return new ReadableStream<RunStreamEvent>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(event);
      }
      controller.close();
    },
  });
}

describe('createAiSdkUiMessageStreamResponse', () => {
  test('continues the same assistant message after tool approval', async () => {
    const agent = new Agent({
      name: 'Dispatcher',
      model: new ScriptedModel([
        [
          assistantMessage('Ready.'),
          functionCall('dispatch', {}, { callId: 'call_1' }),
        ],
        [assistantMessage('Sent.')],
      ]),
      tools: [
        tool({
          name: 'dispatch',
          description: 'Dispatch the order.',
          parameters: z.object({}),
          needsApproval: true,
          execute: async () => 'ok',
        }),
      ],
    });
    const runner = new Runner({ tracingDisabled: true });
    const first = await runner.run(agent, 'Send it.', { stream: true });
    let message: UIMessage | undefined;
    for await (const update of readUIMessageStream({
      stream: createAiSdkUiMessageStream(first),
      terminateOnError: true,
    })) {
      message = update;
    }
    await first.completed;
    if (!message?.id) throw new Error('Expected a generated assistant ID.');
    const messageId = message.id;
    first.state.approve(first.interruptions[0]);
    const resumed = await runner.run(agent, first.state, { stream: true });
    const transport = new DefaultChatTransport({
      fetch: async () =>
        createAiSdkUiMessageStreamResponse(resumed, { messageId }),
    });
    const stream = await transport.sendMessages({
      trigger: 'submit-message',
      chatId: 'chat',
      messages: [message],
      messageId,
      abortSignal: undefined,
    });
    for await (const update of readUIMessageStream({
      stream,
      message,
      terminateOnError: true,
    })) {
      message = update;
    }
    expect(message.id).toBe(messageId);
    expect(
      message.parts.filter((part) => part.type === 'dynamic-tool'),
    ).toMatchObject([
      { toolCallId: 'call_1', state: 'output-available', output: 'ok' },
    ]);
    expect(
      message.parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text),
    ).toEqual(['Ready.', 'Sent.']);
  });

  test('creates a raw UI message chunk stream from toStream sources', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const messageOutput = new RunMessageOutputItem(
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Raw stream message' }],
      },
      agent,
    );

    const stream = createAiSdkUiMessageStream(
      {
        toStream: () =>
          createRunEventStream([
            new RunItemStreamEvent('message_output_created', messageOutput),
          ]),
      },
      { messageId: 'assistant-1' },
    );

    const chunks = await readUiMessageStream(stream);

    expect(chunks[0]).toEqual({ type: 'start', messageId: 'assistant-1' });
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      'start',
      'start-step',
      'text-start',
      'text-delta',
      'text-end',
      'finish-step',
      'finish',
    ]);

    const textDelta = chunks.find((chunk) => chunk.type === 'text-delta');
    expect(textDelta).toMatchObject({ delta: 'Raw stream message' });
  });

  test('streams interleaved function arguments before the provider completes', async () => {
    // Control the provider stream so the UI must render progress before the final calls exist.
    let provider!: ReadableStreamDefaultController<LanguageModelV2StreamPart>;
    const wire = new ReadableStream<LanguageModelV2StreamPart>({
      start(controller) {
        provider = controller;
      },
    });
    const agent = new Agent({
      name: 'Weather',
      model: aisdk(stubModel({ doStream: async () => ({ stream: wire }) })),
      tools: [
        tool({
          name: 'weather',
          description: 'Look up the weather for a city.',
          parameters: z.object({ city: z.string() }),
          execute: ({ city }) => city,
        }),
      ],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const runner = new Runner({ tracingDisabled: true });
    const result = await runner.run(agent, 'Compare the weather.', {
      stream: true,
    });
    const [frames, clientStream] = createAiSdkUiMessageStream(result).tee();
    const allChunks = readUiMessageStream(frames);
    const messages = readUIMessageStream({
      stream: clientStream,
      terminateOnError: true,
    });
    const reader = messages.getReader();
    const calls = [
      { id: 'b', city: 'Oslo' },
      { id: 'a', city: 'Lima' },
    ];
    for (const id of ['a', 'b']) {
      provider.enqueue({ type: 'tool-input-start', id, toolName: 'weather' });
    }
    for (const { id, city } of calls) {
      provider.enqueue({
        type: 'tool-input-delta',
        id,
        delta: `{"city":"${city}"`,
      });
    }

    for (;;) {
      const { value: message, done } = await reader.read();
      if (done)
        throw new Error(
          'The stream closed before rendering partial tool input.',
        );
      const parts = message.parts.filter(
        (part) => part.type === 'dynamic-tool',
      );
      if (
        parts.length === 2 &&
        parts.every((part) => part.input !== undefined)
      ) {
        expect(parts).toMatchObject([
          {
            toolCallId: 'a',
            toolName: 'weather',
            state: 'input-streaming',
            input: { city: 'Lima' },
          },
          {
            toolCallId: 'b',
            toolName: 'weather',
            state: 'input-streaming',
            input: { city: 'Oslo' },
          },
        ]);
        break;
      }
    }
    reader.releaseLock();

    provider.enqueue({ type: 'text-delta', id: 'text', delta: 'Checking.' });
    for (const { id, city } of calls) {
      provider.enqueue({ type: 'tool-input-delta', id, delta: '}' });
      provider.enqueue({ type: 'tool-input-end', id });
      provider.enqueue({
        type: 'tool-call',
        toolCallId: id,
        toolName: 'weather',
        input: JSON.stringify({ city }),
      });
    }
    provider.enqueue({
      type: 'finish',
      finishReason: 'tool-calls',
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    });
    provider.close();

    let finalParts;
    for await (const message of messages) {
      finalParts = message.parts.filter((part) => part.type === 'dynamic-tool');
    }
    expect(finalParts).toMatchObject([
      {
        toolCallId: 'a',
        state: 'output-available',
        input: { city: 'Lima' },
        output: 'Lima',
      },
      {
        toolCallId: 'b',
        state: 'output-available',
        input: { city: 'Oslo' },
        output: 'Oslo',
      },
    ]);
    const chunks = await allChunks;
    expect(
      chunks.filter((chunk) => chunk.type === 'tool-input-start'),
    ).toHaveLength(2);
    expect(
      chunks
        .filter((chunk) => chunk.type === 'tool-input-available')
        .map((chunk) => chunk.toolCallId),
    ).toEqual(['b', 'a']);
    expect(chunks.slice(-2).map((chunk) => chunk.type)).toEqual([
      'finish-step',
      'finish',
    ]);
    await result.completed;
  });

  test('ignores replayed input and renders a new call with the same ID after a handoff', async () => {
    const sameId = { callId: 'call-1' };
    const weather = functionCall('weather', { city: 'Oslo' }, sameId);
    const trains = functionCall('trains', { city: 'Lima' }, sameId);
    const toolTurn = (id: string, call: typeof weather) =>
      modelStream([
        { type: 'response_started' },
        {
          type: 'model',
          event: {},
          toolInput: { type: 'start', callId: call.callId, name: call.name },
        },
        {
          type: 'model',
          event: {},
          toolInput: {
            type: 'delta',
            callId: call.callId,
            delta: call.arguments,
          },
        },
        {
          type: 'response_done',
          response: {
            id,
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            output: [call],
          },
        },
      ]);
    const model = new ScriptedModel([
      toolTurn('first', weather),
      toolTurn('replay', weather),
      [functionCall('transfer_to_travel', {}, { callId: 'handoff' })],
      toolTurn('after-handoff', trains),
      [assistantMessage('Done')],
    ]);
    const cityTool = (name: string, output: string) =>
      tool({
        name,
        description: `Look up ${name} for a city.`,
        parameters: z.object({ city: z.string() }),
        execute: () => output,
      });
    const travel = new Agent({
      name: 'travel',
      model,
      tools: [cityTool('trains', 'On time')],
    });
    const agent = new Agent({
      name: 'Weather',
      model,
      tools: [cityTool('weather', 'Sunny')],
      handoffs: [travel],
    });
    const runner = new Runner({ tracingDisabled: true });
    const result = await runner.run(agent, 'Weather in Oslo?', {
      stream: true,
    });

    let finalParts;
    let travelPreview;
    for await (const message of readUIMessageStream({
      stream: createAiSdkUiMessageStream(result),
      terminateOnError: true,
    })) {
      finalParts = message.parts.filter((part) => part.type === 'dynamic-tool');
      const preview = finalParts.find(
        (part) =>
          part.toolName === 'trains' && part.state === 'input-streaming',
      );
      if (preview?.input !== undefined) travelPreview = preview.input;
    }
    await result.completed;
    expect(result.finalOutput).toBe('Done');
    expect(travelPreview).toEqual({ city: 'Lima' });
    expect(finalParts).toMatchObject([
      {
        toolCallId: 'call-1',
        toolName: 'weather',
        state: 'output-available',
        input: { city: 'Oslo' },
        output: 'Sunny',
      },
      {
        toolCallId: 'call-1',
        toolName: 'trains',
        state: 'output-available',
        input: { city: 'Lima' },
        output: 'On time',
      },
    ]);
  });

  test('cancels the underlying event iterator when a raw stream is cancelled', async () => {
    let cancelled = false;

    const events = (async function* () {
      try {
        yield new RunRawModelStreamEvent({ type: 'response_started' });
        yield new RunRawModelStreamEvent({
          type: 'output_text_delta',
          delta: 'unread',
        });
      } finally {
        cancelled = true;
      }
    })();

    const stream = createAiSdkUiMessageStream(events);
    const reader = stream.getReader();

    const first = await reader.read();
    expect(first).toMatchObject({
      done: false,
      value: { type: 'start' },
    });

    await reader.cancel();

    expect(cancelled).toBe(true);
  });

  test('cancels a pending source read without waiting for another event', async () => {
    let reading!: () => void;
    const pending = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const cancel = vi.fn();
    const source = new ReadableStream<RunStreamEvent>(
      { pull: () => reading(), cancel },
      { highWaterMark: 0 },
    );
    const reader = createAiSdkUiMessageStream(source).getReader();
    const read = reader.read();
    await pending;
    await reader.cancel('stop');

    expect(await read).toMatchObject({ done: true });
    expect(cancel).toHaveBeenCalledExactlyOnceWith('stop');
    expect(source.locked).toBe(false);
  });

  test('maps run stream events to UI message chunks', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const toolCall = new RunToolCallItem(
      {
        type: 'function_call',
        callId: 'call-1',
        name: 'get_weather',
        arguments: JSON.stringify({ city: 'Berlin' }),
      },
      agent,
    );

    const toolOutput = new RunToolCallOutputItem(
      {
        type: 'function_call_result',
        callId: 'call-1',
        name: 'get_weather',
        status: 'completed',
        output: 'Clear skies',
      },
      agent,
      'Clear skies',
    );

    const reasoningItem = new RunReasoningItem(
      {
        type: 'reasoning',
        content: [{ type: 'input_text', text: 'Reasoning summary' }],
      },
      agent,
    );

    const events = (async function* () {
      yield new RunRawModelStreamEvent({ type: 'response_started' });
      yield new RunRawModelStreamEvent({
        type: 'output_text_delta',
        delta: 'Hello',
      });
      yield new RunItemStreamEvent('tool_called', toolCall);
      yield new RunItemStreamEvent('tool_output', toolOutput);
      yield new RunItemStreamEvent('reasoning_item_created', reasoningItem);
      yield new RunRawModelStreamEvent({
        type: 'response_done',
        response: {
          id: 'resp-1',
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
          },
          output: [{ type: 'unknown' }],
        },
      });
    })();

    const response = createAiSdkUiMessageStreamResponse(events);

    expect(response.headers.get('content-type')).toBe('text/event-stream');

    const chunks = await readUiMessageChunks(response);
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      'start',
      'start-step',
      'text-start',
      'text-delta',
      'tool-input-start',
      'tool-input-available',
      'tool-output-available',
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-end',
      'finish-step',
      'finish',
    ]);

    const textStart = chunks.find((chunk) => chunk.type === 'text-start') as
      { id: string } | undefined;
    const textEnd = chunks.find((chunk) => chunk.type === 'text-end');
    const textDelta = chunks.find((chunk) => chunk.type === 'text-delta');
    const textStartId = textStart?.id;

    expect(textStart).toBeDefined();
    expect(textEnd).toBeDefined();
    expect(textDelta).toMatchObject({ delta: 'Hello' });
    expect(textEnd).toMatchObject({ id: textStartId });

    const toolInput = chunks.find(
      (chunk) => chunk.type === 'tool-input-available',
    );
    const toolOutputChunk = chunks.find(
      (chunk) => chunk.type === 'tool-output-available',
    );

    expect(toolInput?.providerExecuted).not.toBe(true);
    expect(toolInput).toMatchObject({
      toolCallId: 'call-1',
      toolName: 'get_weather',
      input: { city: 'Berlin' },
      dynamic: true,
    });

    expect(toolOutputChunk).toMatchObject({
      toolCallId: 'call-1',
      output: 'Clear skies',
      dynamic: true,
    });

    const reasoningDelta = chunks.find(
      (chunk) => chunk.type === 'reasoning-delta',
    );
    expect(reasoningDelta).toMatchObject({ delta: 'Reasoning summary' });
  });

  test('maps Programmatic Tool Calling to one tool lifecycle', async () => {
    const agent = new Agent({ name: 'Test Agent' });
    const programCall = new RunToolCallItem(
      {
        type: 'program',
        callId: 'call-program-1',
        code: 'text("done")',
        fingerprint: 'program-fingerprint',
      },
      agent,
    );
    const programOutput = new RunToolCallOutputItem(
      {
        type: 'program_output',
        callId: 'call-program-1',
        output: 'done',
        status: 'completed',
      },
      agent,
      'done',
    );
    const events = (async function* () {
      yield new RunItemStreamEvent('tool_called', programCall);
      yield new RunItemStreamEvent('tool_output', programOutput);
    })();

    const chunks = await readUiMessageChunks(
      createAiSdkUiMessageStreamResponse(events),
    );
    const programInputIndex = chunks.findIndex(
      (chunk) => chunk.type === 'tool-input-available',
    );
    const programOutputIndex = chunks.findIndex(
      (chunk) => chunk.type === 'tool-output-available',
    );

    expect(programInputIndex).toBeGreaterThan(-1);
    expect(programOutputIndex).toBeGreaterThan(programInputIndex);
    expect(chunks[programInputIndex]).toMatchObject({
      toolCallId: 'call-program-1',
      toolName: 'programmatic_tool_calling',
      input: { code: 'text("done")' },
      dynamic: true,
    });
    expect(chunks[programOutputIndex]).toMatchObject({
      toolCallId: 'call-program-1',
      output: 'done',
      dynamic: true,
    });
  });

  test('emits finish after run-item events when response_done arrives early', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const toolCall = new RunToolCallItem(
      {
        type: 'function_call',
        callId: 'call-early',
        name: 'get_weather',
        arguments: JSON.stringify({ city: 'Tokyo' }),
      },
      agent,
    );

    const toolOutput = new RunToolCallOutputItem(
      {
        type: 'function_call_result',
        callId: 'call-early',
        name: 'get_weather',
        status: 'completed',
        output: 'Sunny',
      },
      agent,
      'Sunny',
    );

    const reasoningItem = new RunReasoningItem(
      {
        type: 'reasoning',
        content: [{ type: 'input_text', text: 'Tool follow-up' }],
      },
      agent,
    );

    const events = (async function* () {
      yield new RunRawModelStreamEvent({ type: 'response_started' });
      yield new RunRawModelStreamEvent({
        type: 'output_text_delta',
        delta: 'Hi',
      });
      yield new RunRawModelStreamEvent({
        type: 'response_done',
        response: {
          id: 'resp-early',
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
          },
          output: [{ type: 'unknown' }],
        },
      });
      yield new RunItemStreamEvent('tool_called', toolCall);
      yield new RunItemStreamEvent('tool_output', toolOutput);
      yield new RunItemStreamEvent('reasoning_item_created', reasoningItem);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);
    const types = chunks.map((chunk) => chunk.type);

    expect(types.at(-1)).toBe('finish');
    expect(types.indexOf('tool-input-available')).toBeGreaterThan(-1);
    expect(types.indexOf('tool-output-available')).toBeGreaterThan(-1);
    expect(types.indexOf('reasoning-delta')).toBeGreaterThan(-1);
    expect(types.indexOf('finish')).toBe(types.length - 1);
  });

  test('emits message output when no text deltas are streamed', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const messageOutput = new RunMessageOutputItem(
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Fallback message' }],
      },
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('message_output_created', messageOutput);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);

    expect(chunks.map((chunk) => chunk.type)).toEqual([
      'start',
      'start-step',
      'text-start',
      'text-delta',
      'text-end',
      'finish-step',
      'finish',
    ]);

    const textDelta = chunks.find((chunk) => chunk.type === 'text-delta');
    expect(textDelta).toMatchObject({ delta: 'Fallback message' });
  });

  test('shows hosted MCP calls as provider-executed tools in AI SDK UI', async () => {
    // Exercise the Responses converter, which stores MCP details in providerData.
    const call = {
      type: 'mcp_call',
      server_label: 'inventory',
      name: 'lookup_sku',
      arguments: '{"sku":"A-1"}',
    };
    const output = [
      {
        ...call,
        id: 'ok',
        status: 'completed',
        output: 'in stock',
        error: null,
      },
      {
        ...call,
        id: 'failed',
        status: 'failed',
        output: null,
        error: {
          type: 'http_error',
          code: 503,
          message: 'Upstream unavailable',
        },
      },
      {
        ...call,
        id: 'execution',
        error: {
          type: 'mcp_tool_execution_error',
          content: [{ type: 'text', text: 'private details' }],
        },
      },
      {
        type: 'message',
        id: 'msg',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Done', annotations: [] }],
      },
    ];
    const response = { id: 'resp', status: 'completed', output };
    const client = new OpenAI({
      apiKey: 'stub',
      fetch: async () =>
        new Response(
          `data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    });
    const agent = new Agent({
      name: 'Inventory',
      model: new OpenAIResponsesModel(client, 'gpt-5'),
      tools: [
        hostedMcpTool({
          serverLabel: 'inventory',
          serverUrl: 'https://mcp.example.test',
          requireApproval: 'never',
        }),
      ],
    });
    const result = await new Runner({ tracingDisabled: true }).run(
      agent,
      'Check stock',
      { stream: true },
    );
    const [wire, ui] = createAiSdkUiMessageStream(result).tee();
    const chunks = await readUiMessageStream(wire);
    await result.completed;
    const inputs = chunks.filter(
      (chunk) =>
        chunk.type === 'tool-input-start' ||
        chunk.type === 'tool-input-available',
    );
    expect(inputs).toHaveLength(6);
    for (const input of inputs) {
      expect(input).toMatchObject({
        toolName: 'lookup_sku',
        providerExecuted: true,
      });
    }
    expect(JSON.stringify(chunks)).not.toContain('private details');

    let tools;
    for await (const message of readUIMessageStream({
      stream: ui,
      terminateOnError: true,
    })) {
      tools = message.parts.filter((part) => part.type === 'dynamic-tool');
    }
    expect(tools).toMatchObject([
      {
        toolCallId: 'ok',
        state: 'output-available',
        output: 'in stock',
        input: { serverLabel: 'inventory', arguments: { sku: 'A-1' } },
      },
      {
        toolCallId: 'failed',
        state: 'output-error',
        errorText: 'Upstream unavailable',
      },
      {
        toolCallId: 'execution',
        state: 'output-error',
        errorText: 'Hosted MCP tool call failed.',
      },
    ]);
  });

  test('emits hosted tool output from tool_called when output is inline', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const toolCall = new RunToolCallItem(
      {
        type: 'hosted_tool_call',
        id: 'call-1',
        name: 'web_search_call',
        status: 'completed',
        arguments: JSON.stringify({ query: 'OpenAI' }),
        output: 'Inline results',
      },
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_called', toolCall);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);

    expect(chunks.map((chunk) => chunk.type)).toEqual([
      'start',
      'tool-input-start',
      'tool-input-available',
      'tool-output-available',
      'finish',
    ]);

    const toolOutput = chunks.find(
      (chunk) => chunk.type === 'tool-output-available',
    );
    expect(toolOutput).toMatchObject({
      toolCallId: 'call-1',
      output: 'Inline results',
      dynamic: true,
    });
  });

  test.each([false, true])(
    'redacts MCP configuration from browser output without changing replay (custom: %s)',
    async (custom) => {
      const authorization = 'synthetic-mcp-token';
      const headers = {
        'X-Api-Key': 'synthetic-mcp-header',
        'X-Api-Version': '2026-01',
      };
      const mcp = hostedMcpTool({
        serverLabel: 'private_server',
        serverUrl: 'https://mcp.example.test',
        serverDescription: 'Private records.',
        authorization,
        headers,
        deferLoading: true,
      });
      const discover = vi.fn(async () => [mcp]);
      const search = toolSearchTool({
        execution: 'client',
        ...(custom ? { execute: discover } : {}),
      });
      const model = new ScriptedModel([
        [
          {
            type: 'tool_search_call',
            execution: 'client',
            callId: 'discover-private-server',
            arguments: { paths: ['private_server'] },
          },
        ],
        [assistantMessage('DONE')],
        [assistantMessage('DONE')],
        [assistantMessage('DONE')],
        [assistantMessage('DONE')],
      ]);
      const agent = new Agent({
        name: 'McpSearchAgent',
        model,
        tools: custom ? [search] : [search, mcp],
      });
      const runner = new Runner({ tracingDisabled: true });
      const session = new MemorySession();
      const result = await runner.run(agent, 'find records', {
        stream: true,
        session,
      });
      const chunks = await readUiMessageChunks(
        createAiSdkUiMessageStreamResponse(result),
      );
      await result.completed;
      expect(result.finalOutput).toBe('DONE');
      const serializedChunks = JSON.stringify(chunks);
      expect(serializedChunks).not.toContain(authorization);
      for (const value of Object.values(headers)) {
        expect(serializedChunks).not.toContain(value);
      }
      expect(chunks).toContainEqual({
        type: 'tool-output-available',
        toolCallId: 'discover-private-server',
        output: [
          {
            type: 'mcp',
            server_label: 'private_server',
            server_url: 'https://mcp.example.test',
            server_description: 'Private records.',
            require_approval: 'never',
            defer_loading: true,
          },
        ],
        dynamic: true,
      });
      const history = result.history;
      const searchOutput = history.find(
        (item) => item.type === 'tool_search_output',
      );
      expect(searchOutput).toMatchObject({
        tools: [{ authorization, headers }],
      });
      expect(await session.getItems()).toContainEqual(searchOutput);
      expect(mcp.providerData).toMatchObject({ authorization, headers });
      expect(model.calls[1].request.tools).toContainEqual(
        expect.objectContaining({
          providerData: expect.objectContaining({ authorization, headers }),
        }),
      );

      // Continue with the original Agent, including callback-only discovery.
      await runner.run(agent, history);
      await runner.run(agent, JSON.parse(JSON.stringify(history)));
      await runner.run(agent, 'continue', { session });
      expect(discover).toHaveBeenCalledTimes(custom ? 1 : 0);
      for (const call of model.calls.slice(2)) {
        expect(call.request.input).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'tool_search_output',
              tools: [expect.objectContaining({ authorization, headers })],
            }),
          ]),
        );
      }
    },
  );

  test('preserves namespaced tool names and emits tool_search events', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const toolSearchCall = new RunToolSearchCallItem(
      {
        type: 'tool_search_call',
        id: 'tool-search-call-1',
        status: 'completed',
        arguments: {
          paths: ['crm'],
          query: 'lookup account',
        },
      },
      agent,
    );

    const toolSearchOutput = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-1',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account',
            namespace: 'crm',
          },
        ],
      },
      agent,
    );

    const namespacedToolCall = new RunToolCallItem(
      {
        type: 'function_call',
        callId: 'call-namespace-1',
        name: 'lookup_account',
        namespace: 'crm',
        arguments: JSON.stringify({ accountId: 'acct_42' }),
      },
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_search_called', toolSearchCall);
      yield new RunItemStreamEvent(
        'tool_search_output_created',
        toolSearchOutput,
      );
      yield new RunItemStreamEvent('tool_called', namespacedToolCall);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);

    expect(chunks.map((chunk) => chunk.type)).toEqual([
      'start',
      'tool-input-start',
      'tool-input-available',
      'tool-output-available',
      'tool-input-start',
      'tool-input-available',
      'finish',
    ]);

    const toolSearchInput = chunks.find(
      (chunk) =>
        chunk.type === 'tool-input-available' &&
        (chunk as any).toolName === 'tool_search',
    );
    const toolSearchOutputChunk = chunks.find(
      (chunk) => chunk.type === 'tool-output-available',
    );
    const namespacedInput = chunks.find(
      (chunk) =>
        chunk.type === 'tool-input-available' &&
        (chunk as any).toolName === 'crm.lookup_account',
    );

    expect(toolSearchInput).toMatchObject({
      toolCallId: 'tool-search-call-1',
      toolName: 'tool_search',
      input: {
        paths: ['crm'],
        query: 'lookup account',
      },
      dynamic: true,
    });
    expect(toolSearchOutputChunk).toMatchObject({
      toolCallId: 'tool-search-call-1',
      output: [
        {
          type: 'tool_reference',
          functionName: 'lookup_account',
          namespace: 'crm',
        },
      ],
      dynamic: true,
    });
    expect(namespacedInput).toMatchObject({
      toolCallId: 'call-namespace-1',
      toolName: 'crm.lookup_account',
      input: { accountId: 'acct_42' },
      dynamic: true,
    });
  });

  test('matches tool_search outputs by call_id when outputs arrive out of order', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const toolSearchCall1 = new RunToolSearchCallItem(
      {
        type: 'tool_search_call',
        id: 'tool-search-call-1',
        status: 'completed',
        arguments: {
          paths: ['crm'],
          query: 'lookup account',
        },
        providerData: {
          call_id: 'call-ts-1',
        },
      },
      agent,
    );
    const toolSearchCall2 = new RunToolSearchCallItem(
      {
        type: 'tool_search_call',
        id: 'tool-search-call-2',
        status: 'completed',
        arguments: {
          paths: ['billing'],
          query: 'lookup invoice',
        },
        providerData: {
          call_id: 'call-ts-2',
        },
      },
      agent,
    );

    const toolSearchOutput2 = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-2',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_invoice',
            namespace: 'billing',
          },
        ],
        providerData: {
          call_id: 'call-ts-2',
        },
      },
      agent,
    );
    const toolSearchOutput1 = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-1',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account',
            namespace: 'crm',
          },
        ],
        providerData: {
          call_id: 'call-ts-1',
        },
      },
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_search_called', toolSearchCall1);
      yield new RunItemStreamEvent('tool_search_called', toolSearchCall2);
      yield new RunItemStreamEvent(
        'tool_search_output_created',
        toolSearchOutput2,
      );
      yield new RunItemStreamEvent(
        'tool_search_output_created',
        toolSearchOutput1,
      );
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);
    const outputs = chunks.filter(
      (chunk) => chunk.type === 'tool-output-available',
    );

    expect(outputs).toEqual([
      {
        type: 'tool-output-available',
        toolCallId: 'call-ts-2',
        output: [
          {
            type: 'tool_reference',
            functionName: 'lookup_invoice',
            namespace: 'billing',
          },
        ],
        dynamic: true,
      },
      {
        type: 'tool-output-available',
        toolCallId: 'call-ts-1',
        output: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account',
            namespace: 'crm',
          },
        ],
        dynamic: true,
      },
    ]);
  });

  test('does not let server tool_search outputs without call_id consume pending client searches', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const toolSearchCall = new RunToolSearchCallItem(
      {
        type: 'tool_search_call',
        id: 'tool-search-call-client',
        status: 'completed',
        arguments: {
          paths: ['crm'],
          query: 'lookup account',
        },
        providerData: {
          execution: 'client',
        },
      },
      agent,
    );
    const serverOutput = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-server',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_invoice',
            namespace: 'billing',
          },
        ],
        providerData: {
          execution: 'server',
        },
      },
      agent,
    );
    const clientOutput = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-client',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account',
            namespace: 'crm',
          },
        ],
        providerData: {
          execution: 'client',
        },
      },
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_search_called', toolSearchCall);
      yield new RunItemStreamEvent('tool_search_output_created', serverOutput);
      yield new RunItemStreamEvent('tool_search_output_created', clientOutput);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);
    const outputs = chunks.filter(
      (chunk) => chunk.type === 'tool-output-available',
    );

    expect(outputs).toEqual([
      {
        type: 'tool-output-available',
        toolCallId: 'tool-search-output-server',
        output: [
          {
            type: 'tool_reference',
            functionName: 'lookup_invoice',
            namespace: 'billing',
          },
        ],
        dynamic: true,
      },
      {
        type: 'tool-output-available',
        toolCallId: 'tool-search-call-client',
        output: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account',
            namespace: 'crm',
          },
        ],
        dynamic: true,
      },
    ]);
  });

  test('does not queue hosted tool_search calls as pending client searches in streamed events', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const serverCall = new RunToolSearchCallItem(
      {
        type: 'tool_search_call',
        id: 'tool-search-call-server',
        status: 'completed',
        arguments: {
          paths: ['billing'],
          query: 'lookup invoice',
        },
        providerData: {
          call_id: 'ts_call_server',
          execution: 'server',
        },
      },
      agent,
    );
    const serverOutput = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-server',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_invoice',
            namespace: 'billing',
          },
        ],
        providerData: {
          execution: 'server',
        },
      },
      agent,
    );
    const clientCall = new RunToolSearchCallItem(
      {
        type: 'tool_search_call',
        id: 'tool-search-call-client',
        status: 'completed',
        arguments: {
          paths: ['crm'],
          query: 'lookup account',
        },
        providerData: {
          call_id: 'ts_call_client',
          execution: 'client',
        },
      },
      agent,
    );
    const clientOutput = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-client',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account',
            namespace: 'crm',
          },
        ],
        providerData: {
          execution: 'client',
        },
      },
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_search_called', serverCall);
      yield new RunItemStreamEvent('tool_search_output_created', serverOutput);
      yield new RunItemStreamEvent('tool_search_called', clientCall);
      yield new RunItemStreamEvent('tool_search_output_created', clientOutput);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);
    const outputs = chunks.filter(
      (chunk) => chunk.type === 'tool-output-available',
    );

    expect(outputs).toEqual([
      {
        type: 'tool-output-available',
        toolCallId: 'ts_call_server',
        output: [
          {
            type: 'tool_reference',
            functionName: 'lookup_invoice',
            namespace: 'billing',
          },
        ],
        dynamic: true,
      },
      {
        type: 'tool-output-available',
        toolCallId: 'ts_call_client',
        output: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account',
            namespace: 'crm',
          },
        ],
        dynamic: true,
      },
    ]);
  });

  test('reuses hosted tool_search call ids when streamed server outputs omit call_id', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const serverCall = new RunToolSearchCallItem(
      {
        type: 'tool_search_call',
        id: 'tool-search-call-server',
        status: 'completed',
        arguments: {
          paths: ['billing'],
          query: 'lookup invoice',
        },
        providerData: {
          execution: 'server',
        },
      },
      agent,
    );
    const serverOutput = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-server',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_invoice',
            namespace: 'billing',
          },
        ],
        providerData: {
          execution: 'server',
        },
      },
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_search_called', serverCall);
      yield new RunItemStreamEvent('tool_search_output_created', serverOutput);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);
    const outputs = chunks.filter(
      (chunk) => chunk.type === 'tool-output-available',
    );

    expect(outputs).toEqual([
      {
        type: 'tool-output-available',
        toolCallId: 'tool-search-call-server',
        output: [
          {
            type: 'tool_reference',
            functionName: 'lookup_invoice',
            namespace: 'billing',
          },
        ],
        dynamic: true,
      },
    ]);
  });

  test('emits updated tool_search outputs when the same call_id repeats', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const toolSearchCall = new RunToolSearchCallItem(
      {
        type: 'tool_search_call',
        id: 'tool-search-call-1',
        status: 'completed',
        arguments: {
          paths: ['crm'],
          query: 'lookup account',
        },
        providerData: {
          call_id: 'call-ts-1',
        },
      },
      agent,
    );
    const staleOutput = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-stale',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account_old',
            namespace: 'crm',
          },
        ],
        providerData: {
          call_id: 'call-ts-1',
        },
      },
      agent,
    );
    const freshOutput = new RunToolSearchOutputItem(
      {
        type: 'tool_search_output',
        id: 'tool-search-output-fresh',
        status: 'completed',
        tools: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account',
            namespace: 'crm',
          },
        ],
        providerData: {
          call_id: 'call-ts-1',
        },
      },
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_search_called', toolSearchCall);
      yield new RunItemStreamEvent('tool_search_output_created', staleOutput);
      yield new RunItemStreamEvent('tool_search_output_created', freshOutput);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);
    const outputs = chunks.filter(
      (chunk) => chunk.type === 'tool-output-available',
    );

    expect(outputs).toEqual([
      {
        type: 'tool-output-available',
        toolCallId: 'call-ts-1',
        output: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account_old',
            namespace: 'crm',
          },
        ],
        dynamic: true,
      },
      {
        type: 'tool-output-available',
        toolCallId: 'call-ts-1',
        output: [
          {
            type: 'tool_reference',
            functionName: 'lookup_account',
            namespace: 'crm',
          },
        ],
        dynamic: true,
      },
    ]);
  });

  test('collapses same-name namespace tool names in streamed events', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const namespacedToolCall = new RunToolCallItem(
      {
        type: 'function_call',
        callId: 'call-namespace-self-1',
        name: 'lookup_account',
        namespace: 'lookup_account',
        arguments: JSON.stringify({ accountId: 'acct_42' }),
      },
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_called', namespacedToolCall);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);

    const namespacedInput = chunks.find(
      (chunk) =>
        chunk.type === 'tool-input-available' &&
        (chunk as any).toolCallId === 'call-namespace-self-1',
    );

    expect(namespacedInput).toMatchObject({
      toolCallId: 'call-namespace-self-1',
      toolName: 'lookup_account',
      input: { accountId: 'acct_42' },
      dynamic: true,
    });
  });

  test('does not duplicate text when deltas already streamed', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const messageOutput = new RunMessageOutputItem(
      {
        id: 'message-1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Hello again' }],
      },
      agent,
    );

    const events = (async function* () {
      yield new RunRawModelStreamEvent({ type: 'response_started' });
      yield new RunRawModelStreamEvent({
        type: 'output_text_delta',
        delta: 'Hello again',
        itemId: 'message-1',
      });
      yield new RunRawModelStreamEvent({
        type: 'response_done',
        response: {
          id: 'resp-dupe',
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
          },
          output: [{ type: 'unknown' }],
        },
      });
      yield new RunItemStreamEvent('message_output_created', messageOutput);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);
    const deltas = chunks.filter((chunk) => chunk.type === 'text-delta');

    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({
      id: 'message-1',
      delta: 'Hello again',
    });
  });

  test('emits a completed message with a different item ID', async () => {
    const agent = new Agent({ name: 'Test Agent' });
    const messageOutput = new RunMessageOutputItem(
      {
        id: 'message-2',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Separate message' }],
      },
      agent,
    );

    const events = (async function* () {
      yield new RunRawModelStreamEvent({ type: 'response_started' });
      yield new RunRawModelStreamEvent({
        type: 'output_text_delta',
        delta: 'Streamed message',
        itemId: 'message-1',
      });
      yield new RunRawModelStreamEvent({
        type: 'response_done',
        response: {
          id: 'resp-distinct',
          usage: {
            inputTokens: 1,
            outputTokens: 2,
            totalTokens: 3,
          },
          output: [{ type: 'unknown' }],
        },
      });
      yield new RunItemStreamEvent('message_output_created', messageOutput);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);
    const deltas = chunks.filter((chunk) => chunk.type === 'text-delta');

    expect(deltas).toEqual([
      { type: 'text-delta', id: 'message-1', delta: 'Streamed message' },
      { type: 'text-delta', id: 'message-2', delta: 'Separate message' },
    ]);
  });

  test('falls back for invalid JSON arguments and maps non-function tool inputs', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const invalidFunctionCall = new RunToolCallItem(
      {
        type: 'function_call',
        name: 'broken_json',
        arguments: '{not valid json',
      } as any,
      agent,
    );
    const computerCall = new RunToolCallItem(
      {
        type: 'computer_call',
        callId: 'computer-call-1',
        action: { type: 'click', x: 1, y: 2, button: 'left' },
      } as any,
      agent,
    );
    const shellCall = new RunToolCallItem(
      {
        type: 'shell_call',
        callId: 'shell-call-1',
        action: {
          command: 'pwd',
          cwd: '/tmp',
        },
      } as any,
      agent,
    );
    const applyPatchCall = new RunToolCallItem(
      {
        type: 'apply_patch_call',
        callId: 'apply-patch-call-1',
        operation: '*** Begin Patch\n*** End Patch\n',
      } as any,
      agent,
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_called', invalidFunctionCall);
      yield new RunItemStreamEvent('tool_called', computerCall);
      yield new RunItemStreamEvent('tool_called', shellCall);
      yield new RunItemStreamEvent('tool_called', applyPatchCall);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);

    expect(
      chunks.filter((chunk) => chunk.type === 'tool-input-available'),
    ).toMatchObject([
      {
        toolCallId: expect.stringMatching(/^broken_json-call-/),
        toolName: 'broken_json',
        input: { raw: '{not valid json' },
        dynamic: true,
      },
      {
        toolCallId: 'computer-call-1',
        toolName: 'computer_call',
        input: { type: 'click', x: 1, y: 2, button: 'left' },
        dynamic: true,
      },
      {
        toolCallId: 'shell-call-1',
        toolName: 'shell_call',
        input: {
          command: 'pwd',
          cwd: '/tmp',
        },
        dynamic: true,
      },
      {
        toolCallId: 'apply-patch-call-1',
        toolName: 'apply_patch_call',
        input: '*** Begin Patch\n*** End Patch\n',
        dynamic: true,
      },
    ]);
  });

  test('shows the full computer action batch before requesting approval', async () => {
    const agent = new Agent({ name: 'Browser' });
    const actions = [
      { type: 'move', x: 1, y: 2 },
      { type: 'click', x: 3, y: 4, button: 'left' },
    ] as const;
    const raw = {
      type: 'computer_call' as const,
      callId: 'batch',
      status: 'completed' as const,
      action: actions[0],
      actions: [...actions],
    };
    const events = (async function* () {
      yield new RunItemStreamEvent(
        'tool_called',
        new RunToolCallItem(raw, agent),
      );
      yield new RunItemStreamEvent(
        'tool_approval_requested',
        new RunToolApprovalItem(raw, agent, 'computer'),
      );
    })();
    const chunks = await readUiMessageChunks(
      createAiSdkUiMessageStreamResponse(events),
    );
    expect(
      chunks.filter(
        (chunk) =>
          chunk.type === 'tool-input-available' ||
          chunk.type === 'tool-approval-request',
      ),
    ).toMatchObject([
      { type: 'tool-input-available', toolCallId: 'batch', input: { actions } },
      { type: 'tool-approval-request', toolCallId: 'batch' },
    ]);
  });

  const largeIdArgs = '{"records":[{"id":9007199254740993}]}';
  test.each([
    [true, '{"id":7}', { id: 7 }],
    [false, '{"id":7}', { id: 7 }],
    [true, largeIdArgs, largeIdArgs],
    [false, largeIdArgs, largeIdArgs],
  ] as const)(
    'shows exact MCP arguments without provider credentials (source call present %s, input %s)',
    async (withSource, args, expected) => {
      const agent = new Agent({ name: 'MCP' });
      const providerData = {
        ...(withSource ? { type: 'mcp_approval_request' } : {}),
        id: 'request',
        name: 'lookup',
        server_label: 'inventory',
        arguments: args,
        authorization: 'synthetic-token',
      };
      const approval = new RunToolApprovalItem(
        {
          type: 'hosted_tool_call',
          name: providerData.name,
          status: 'in_progress',
          id: providerData.id,
          providerData,
        },
        agent,
      );
      const events = (async function* () {
        if (withSource)
          yield new RunItemStreamEvent(
            'tool_called',
            new RunToolCallItem(
              {
                type: 'hosted_tool_call',
                status: 'completed',
                name: 'mcp_approval_request',
                id: 'outer',
                providerData,
              },
              agent,
            ),
          );
        yield new RunItemStreamEvent('tool_approval_requested', approval);
      })();
      const chunks = await readUiMessageChunks(
        createAiSdkUiMessageStreamResponse(events),
      );
      expect(
        chunks.filter(
          (chunk) =>
            chunk.type === 'tool-input-start' ||
            chunk.type === 'tool-input-available' ||
            chunk.type === 'tool-approval-request',
        ),
      ).toMatchObject([
        {
          type: 'tool-input-start',
          toolCallId: 'request',
          toolName: 'lookup',
          providerExecuted: true,
        },
        {
          type: 'tool-input-available',
          toolCallId: 'request',
          toolName: 'lookup',
          providerExecuted: true,
          input: { serverLabel: 'inventory', arguments: expected },
        },
        { type: 'tool-approval-request', toolCallId: 'request' },
      ]);
      expect(JSON.stringify(chunks)).not.toContain('synthetic-token');
    },
  );

  test('emits approval requests with generated fallback ids', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const approvalItem = new RunToolApprovalItem(
      {
        type: 'shell_call',
        action: {
          command: 'rm -rf /tmp/nope',
        },
      } as any,
      agent,
      'shell',
    );

    const events = (async function* () {
      yield new RunItemStreamEvent('tool_approval_requested', approvalItem);
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);
    expect(
      chunks.find((chunk) => chunk.type === 'tool-input-available'),
    ).toMatchObject({
      providerExecuted: true,
    });
    const approvalRequest = chunks.find(
      (chunk) => chunk.type === 'tool-approval-request',
    );

    expect(approvalRequest).toMatchObject({
      type: 'tool-approval-request',
      toolCallId: expect.stringMatching(/^shell-call-/),
      approvalId: expect.stringMatching(/^shell-call-/),
    });
  });

  test('closes pending empty steps when response_done arrives before empty message output', async () => {
    const agent = new Agent({ name: 'Test Agent' });

    const emptyMessageOutput = new RunMessageOutputItem(
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [],
      },
      agent,
    );

    const events = (async function* () {
      yield new RunRawModelStreamEvent({ type: 'response_started' });
      yield new RunRawModelStreamEvent({
        type: 'response_done',
        response: {
          id: 'resp-empty',
          usage: {
            inputTokens: 1,
            outputTokens: 0,
            totalTokens: 1,
          },
          output: [],
        },
      });
      yield new RunItemStreamEvent(
        'message_output_created',
        emptyMessageOutput,
      );
    })();

    const response = createAiSdkUiMessageStreamResponse(events);
    const chunks = await readUiMessageChunks(response);

    expect(chunks.map((chunk) => chunk.type)).toEqual([
      'start',
      'start-step',
      'finish-step',
      'finish',
    ]);
  });
});
