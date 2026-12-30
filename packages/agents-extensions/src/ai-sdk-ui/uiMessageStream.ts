import type {
  RunStreamEvent,
  StreamedRunResult,
  RunMessageOutputItem,
  RunToolCallItem,
  RunToolCallOutputItem,
  RunReasoningItem,
  RunToolApprovalItem,
  RunToolSearchCallItem,
  RunToolSearchOutputItem,
} from '@openai/agents';
import {
  getToolCallDisplayName,
  getToolSearchExecution,
  getToolSearchProviderCallId,
  resolveToolSearchCallId,
  shouldQueuePendingToolSearchCall,
  takePendingToolSearchCallId,
} from '@openai/agents-core/utils';
import { getHostedMcpApprovalRequestIdentity } from '@openai/agents-core/utils/internal';
import type { UIMessageChunk } from 'ai';
import { getCompletedReasoningId } from '../ai-sdk/reasoningIdentity';
import { createUIMessageStreamResponse } from 'ai';

export type AiSdkUiMessageStreamSource =
  | StreamedRunResult<any, any>
  | ReadableStream<RunStreamEvent>
  | AsyncIterable<RunStreamEvent>
  | { toStream: () => ReadableStream<RunStreamEvent> };

export type AiSdkUiMessageStreamHeaders =
  Headers | Record<string, string> | Array<[string, string]>;

export type AiSdkUiMessageStreamOptions = {
  /**
   * Pass the existing assistant message ID to continue it after tool approval.
   * Omit this option to generate a new ID.
   */
  messageId?: string;
  /**
   * By default, the UI waits for the final reasoning item. Set `before-tool`
   * to show a completed summary before the next function preview, even if the
   * run later stops or fails. Tool input never waits for a summary.
   *
   * To hide summaries in this mode, filter both raw reasoning events and final
   * reasoning items. Copying or serializing the AI SDK event data can prevent
   * the helper from matching a summary to its final item. In that case, the UI
   * waits for the final item.
   */
  reasoningOrder?: 'completed' | 'before-tool';
};

export type AiSdkUiMessageStreamResponseOptions = {
  /**
   * Pass the existing assistant message ID to continue it after tool approval.
   * Omit this option to generate a new ID.
   */
  messageId?: string;
  headers?: AiSdkUiMessageStreamHeaders;
  status?: number;
  statusText?: string;
};

type ToolInputPayload = {
  toolCallId: string;
  toolName: string;
  input: unknown;
  providerExecuted?: true;
};

type ToolOutputPayload = {
  toolCallId: string;
  output: unknown;
};

function resolveToolName(raw: any): string {
  return getToolCallDisplayName(raw) ?? String(raw.type ?? 'tool');
}

function resolveToolCallId(raw: any, toolName: string): string {
  return raw.callId || raw.id || `${toolName}-${createId('call')}`;
}

function resolveEventSource(source: AiSdkUiMessageStreamSource): {
  events: AsyncIterable<RunStreamEvent>;
  cancel?: (reason?: unknown) => Promise<void>;
} {
  const events =
    'toStream' in source && typeof source.toStream === 'function'
      ? source.toStream()
      : (source as AsyncIterable<RunStreamEvent>);
  const stream = events as ReadableStream<RunStreamEvent>;
  if (typeof stream.getReader !== 'function') {
    return { events };
  }

  // An async generator queues return() behind next(). Own the reader so
  // cancellation can settle a pending read before closing the generator.
  const reader = stream.getReader();
  let active = true;
  async function cancel(reason?: unknown) {
    if (!active) return;
    active = false;
    try {
      await reader.cancel(reason);
    } finally {
      reader.releaseLock();
    }
  }

  async function* readEvents() {
    try {
      while (active) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      await cancel();
    }
  }
  return { events: readEvents(), cancel };
}

let idCounter = 0;
function createId(prefix: string) {
  const randomUUID =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : undefined;
  if (randomUUID) {
    return `${prefix}-${randomUUID}`;
  }
  idCounter += 1;
  return `${prefix}-${Date.now()}-${idCounter}`;
}

function parseJsonArgs(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

function parseMcpArgs(raw: string): unknown {
  try {
    let exact = true;
    const args = JSON.parse(
      raw,
      (_key, value, context?: { source?: string }) => {
        // The server executes the original arguments. Keep the text if a
        // number would change on display or its source is unavailable.
        if (typeof value === 'number' && String(value) !== context?.source) {
          exact = false;
        }
        return value;
      },
    );
    return exact ? args : raw;
  } catch {
    return raw;
  }
}

function extractToolInput(
  item: RunToolCallItem | RunToolApprovalItem,
): ToolInputPayload | null {
  const raw = item.rawItem as any;
  const toolName = resolveToolName(raw);
  const toolCallId = resolveToolCallId(raw, toolName);

  if (raw.type === 'function_call' && typeof raw.arguments === 'string') {
    return {
      toolCallId,
      toolName,
      input: parseJsonArgs(raw.arguments),
    };
  }

  if (raw.type === 'program' && typeof raw.code === 'string') {
    return {
      toolCallId,
      toolName: 'programmatic_tool_calling',
      input: { code: raw.code },
    };
  }

  const request = getHostedMcpApprovalRequestIdentity(raw);
  const call =
    raw.type === 'hosted_tool_call' && raw.providerData?.type === 'mcp_call'
      ? raw.providerData
      : undefined;
  const mcpToolName = request?.toolName ?? call?.name;
  const serverLabel = request?.serverLabel ?? call?.server_label;
  if (
    typeof mcpToolName === 'string' &&
    typeof serverLabel === 'string' &&
    typeof raw.providerData?.arguments === 'string'
  ) {
    return {
      toolCallId: request?.requestId ?? toolCallId,
      toolName: mcpToolName,
      // Chat dispatches client tools as soon as their input is available.
      providerExecuted: true,
      input: {
        serverLabel,
        arguments: parseMcpArgs(raw.providerData.arguments),
      },
    };
  }

  if (raw.type === 'hosted_tool_call') {
    const input =
      typeof raw.arguments === 'string' ? parseJsonArgs(raw.arguments) : {};
    return { toolCallId, toolName, input };
  }

  if (raw.type === 'computer_call') {
    // One approval covers all actions, even when a compatibility action is present.
    const input =
      raw.actions?.length > 1
        ? { actions: raw.actions }
        : (raw.actions?.[0] ?? raw.action);
    return { toolCallId, toolName, input };
  }

  if (raw.type === 'shell_call') {
    return { toolCallId, toolName, input: raw.action };
  }

  if (raw.type === 'apply_patch_call') {
    return { toolCallId, toolName, input: raw.operation };
  }

  return null;
}

function extractToolSearchInput(
  item: RunToolSearchCallItem,
): ToolInputPayload | null {
  const raw = item.rawItem as any;
  const toolName = 'tool_search';
  const toolCallId = resolveToolSearchCallId(
    raw,
    () => `tool_search-${createId('call')}`,
  );
  return {
    toolCallId,
    toolName,
    input: raw.arguments ?? {},
  };
}

function extractHostedToolOutput(
  item: RunToolCallItem,
  toolCallId: string,
): Extract<
  UIMessageChunk,
  { type: 'tool-output-available' | 'tool-output-error' }
> | null {
  const raw = item.rawItem;
  if (raw.type !== 'hosted_tool_call') {
    return null;
  }
  const call =
    raw.providerData?.type === 'mcp_call' ? raw.providerData : undefined;
  if (call && (call.error != null || call.status === 'failed')) {
    // Tool execution errors can contain arbitrary server content instead of a message.
    const message =
      typeof call.error === 'string' ? call.error : call.error?.message;
    return {
      type: 'tool-output-error',
      toolCallId,
      errorText:
        typeof message === 'string' && message.trim()
          ? message
          : 'Hosted MCP tool call failed.',
      providerExecuted: true,
      dynamic: true,
    };
  }
  if (raw.status !== 'completed' || typeof raw.output === 'undefined') {
    return null;
  }
  return {
    type: 'tool-output-available',
    toolCallId,
    output: raw.output,
    dynamic: true,
    ...(call && { providerExecuted: true }),
  };
}

function extractToolOutput(
  item: RunToolCallOutputItem,
): ToolOutputPayload | null {
  const raw = item.rawItem as any;
  const toolCallId: string = raw.callId || raw.id;
  if (!toolCallId) {
    return null;
  }
  const output = typeof item.output !== 'undefined' ? item.output : raw.output;
  return { toolCallId, output };
}

function extractToolSearchOutput(
  item: RunToolSearchOutputItem,
  toolCallId: string,
): ToolOutputPayload {
  const raw = item.rawItem;
  return {
    toolCallId,
    output: Array.isArray(raw.tools)
      ? raw.tools.map((tool) => {
          if (tool.type !== 'mcp') {
            return tool;
          }
          // Browser output is a presentation copy; replay retains the original configuration.
          const {
            authorization: _authorization,
            headers: _headers,
            ...output
          } = tool;
          void _authorization;
          void _headers;
          return output;
        })
      : [],
  };
}

function takeQueuedToolSearchResultCallId(
  rawItem: {
    providerData?: unknown;
    call_id?: unknown;
    callId?: unknown;
    id?: unknown;
  },
  pendingCallIds: string[],
  generateFallbackId?: () => string,
): string {
  const explicitCallId = getToolSearchProviderCallId(rawItem);
  if (explicitCallId) {
    const pendingIndex = pendingCallIds.indexOf(explicitCallId);
    if (pendingIndex >= 0) {
      pendingCallIds.splice(pendingIndex, 1);
    }
    return explicitCallId;
  }

  return (
    pendingCallIds.shift() ??
    resolveToolSearchCallId(rawItem, generateFallbackId)
  );
}

async function* buildUiMessageStream(
  events: AsyncIterable<RunStreamEvent>,
  showReasoningBeforeTool: boolean,
  messageId?: string,
): AsyncIterable<UIMessageChunk> {
  let messageStarted = false;
  let stepOpen = false;
  let pendingStepClose = false;
  let responseHasText = false;
  let responseHasUnkeyedText = false;
  let stepHasTextOutput = false;
  let stepHasStreamedToolInput = false;
  let textOpen = false;
  let currentTextId = '';
  const streamedTextItemIds = new Set<string>();
  const startedToolCalls = new Set<string>();
  const availableToolInputs = new Set<string>();
  const emittedToolOutputs = new Set<string>();
  const emittedReasoningIds = new Set<string>();
  const pendingReasoning = new Map<string, string>();
  const aiSdkReasoning = new Map<string, string>();
  // FIFO fallback for tool_search outputs that do not carry an explicit call_id.
  const pendingToolSearchCallIds: string[] = [];
  const pendingServerToolSearchCallIds: string[] = [];

  const ensureMessageStart = function* (): Generator<
    UIMessageChunk,
    void,
    void
  > {
    if (!messageStarted) {
      messageStarted = true;
      yield { type: 'start', messageId: messageId ?? createId('message') };
    }
  };

  const ensureStepStart = function* (): Generator<UIMessageChunk, void, void> {
    if (!stepOpen) {
      stepOpen = true;
      pendingStepClose = false;
      stepHasTextOutput = false;
      stepHasStreamedToolInput = false;
      yield { type: 'start-step' };
    }
  };

  const finishStep = function* (): Generator<UIMessageChunk, void, void> {
    if (stepOpen) {
      stepOpen = false;
      pendingStepClose = false;
      yield { type: 'finish-step' };
    }
  };

  const ensureToolInputStart = function* (
    toolCallId: string,
    toolName: string,
    providerExecuted?: true,
  ): Generator<UIMessageChunk, void, void> {
    if (!startedToolCalls.has(toolCallId)) {
      startedToolCalls.add(toolCallId);
      yield {
        type: 'tool-input-start',
        toolCallId,
        toolName,
        dynamic: true,
        providerExecuted,
      };
    }
  };

  const emitToolInput = function* (
    payload: ToolInputPayload,
  ): Generator<UIMessageChunk, void, void> {
    const { toolCallId, toolName, providerExecuted } = payload;
    yield* ensureToolInputStart(toolCallId, toolName, providerExecuted);
    availableToolInputs.add(toolCallId);
    yield { type: 'tool-input-available', ...payload, dynamic: true };
  };

  const emitReasoning = function* (
    item: RunReasoningItem['rawItem'],
  ): Generator<UIMessageChunk, void, void> {
    yield* ensureMessageStart();
    const id = createId('reasoning');
    const text = item.content
      .map((entry) => (entry.type === 'input_text' ? entry.text : ''))
      .join('');
    if (!text) return;
    yield { type: 'reasoning-start', id };
    yield { type: 'reasoning-delta', id, delta: text };
    yield { type: 'reasoning-end', id };
  };

  for await (const event of events) {
    if (event.type === 'agent_updated_stream_event') {
      // Call IDs belong to an agent; the handoff target can reuse them.
      yield* finishStep();
      startedToolCalls.clear();
      availableToolInputs.clear();
      emittedToolOutputs.clear();
      emittedReasoningIds.clear();
      pendingReasoning.clear();
      aiSdkReasoning.clear();
    }

    if (event.type === 'raw_model_stream_event') {
      const data = event.data;
      if (data.type === 'response_started') {
        if (stepHasStreamedToolInput) {
          yield* finishStep();
        }
        yield* ensureMessageStart();
        responseHasText = false;
        responseHasUnkeyedText = false;
        streamedTextItemIds.clear();
        emittedReasoningIds.clear();
        pendingReasoning.clear();
        aiSdkReasoning.clear();
        currentTextId = '';
        yield* ensureStepStart();
      }

      if (data.type === 'output_text_delta') {
        yield* ensureMessageStart();
        yield* ensureStepStart();
        responseHasText = true;
        stepHasTextOutput = true;
        if (data.itemId) {
          streamedTextItemIds.add(data.itemId);
        } else {
          responseHasUnkeyedText = true;
        }
        const nextTextId = data.itemId ?? (currentTextId || createId('text'));
        if (textOpen && currentTextId !== nextTextId) {
          yield { type: 'text-end', id: currentTextId };
          textOpen = false;
        }
        if (!textOpen) {
          currentTextId = nextTextId;
          textOpen = true;
          yield { type: 'text-start', id: currentTextId };
        }
        yield {
          type: 'text-delta',
          id: currentTextId,
          delta: data.delta,
        };
      }

      if (showReasoningBeforeTool && data.type === 'model') {
        const raw = data.event;
        if (raw && typeof raw === 'object') {
          if (event.source === 'openai-responses') {
            if (
              raw.type === 'response.output_item.done' &&
              !('agent' in raw) &&
              raw.item?.type === 'reasoning' &&
              !('agent' in raw.item) &&
              (raw.item.status === undefined ||
                raw.item.status === 'completed') &&
              typeof raw.item.id === 'string' &&
              Array.isArray(raw.item.summary)
            ) {
              const text = raw.item.summary
                .filter(
                  (part: any) =>
                    part?.type === 'summary_text' &&
                    typeof part.text === 'string',
                )
                .map((part: any) => part.text)
                .join('');
              if (text) pendingReasoning.set(raw.item.id, text);
            }
          } else if (typeof raw.id === 'string') {
            if (raw.type === 'reasoning-start') {
              if (!aiSdkReasoning.has(raw.id)) aiSdkReasoning.set(raw.id, '');
            } else if (
              raw.type === 'reasoning-delta' &&
              typeof raw.delta === 'string'
            ) {
              aiSdkReasoning.set(
                raw.id,
                (aiSdkReasoning.get(raw.id) ?? '') + raw.delta,
              );
            } else if (raw.type === 'reasoning-end') {
              const id = getCompletedReasoningId(data);
              const text = aiSdkReasoning.get(raw.id);
              if (id && text) pendingReasoning.set(id, text);
              aiSdkReasoning.delete(raw.id);
            }
          }
        }
      }

      if (data.type === 'model' && data.toolInput) {
        const input = data.toolInput;
        if (input.type === 'start') {
          yield* ensureMessageStart();
          yield* ensureStepStart();
          stepHasStreamedToolInput = true;
          for (const [id, text] of pendingReasoning) {
            if (emittedReasoningIds.has(id)) continue;
            emittedReasoningIds.add(id);
            yield* emitReasoning({
              type: 'reasoning',
              id,
              content: [{ type: 'input_text', text }],
            });
          }
          pendingReasoning.clear();
          yield* ensureToolInputStart(input.callId, input.name);
        } else if (startedToolCalls.has(input.callId)) {
          yield {
            type: 'tool-input-delta',
            toolCallId: input.callId,
            inputTextDelta: input.delta,
          };
        }
      }

      if (data.type === 'response_done') {
        if (textOpen) {
          textOpen = false;
          yield { type: 'text-end', id: currentTextId };
        }
        // Late tool_called items must finalize their partial inputs in the same UI step.
        if (stepOpen && !stepHasStreamedToolInput) {
          if (stepHasTextOutput) {
            yield* finishStep();
          } else {
            pendingStepClose = true;
          }
        }
      }
    }

    if (event.type === 'run_item_stream_event') {
      if (event.name === 'message_output_created') {
        yield* ensureMessageStart();
        const item = event.item as RunMessageOutputItem;
        const itemId = item.rawItem.id;
        const alreadyStreamed =
          responseHasUnkeyedText ||
          (typeof itemId === 'string' && streamedTextItemIds.has(itemId));
        if (!responseHasText || !alreadyStreamed) {
          if (!stepOpen) {
            yield* ensureStepStart();
          }
          const content = item.content;
          if (content) {
            const textId = itemId ?? createId('text');
            yield { type: 'text-start', id: textId };
            yield { type: 'text-delta', id: textId, delta: content };
            yield { type: 'text-end', id: textId };
            stepHasTextOutput = true;
            responseHasText = true;
          }
        }
        if (pendingStepClose) {
          yield* finishStep();
        }
      }

      if (event.name === 'tool_called') {
        yield* ensureMessageStart();
        const item = event.item as RunToolCallItem;
        const payload = extractToolInput(item);
        if (payload) {
          yield* emitToolInput(payload);
          const hostedOutput = extractHostedToolOutput(
            item,
            payload.toolCallId,
          );
          if (
            hostedOutput &&
            !emittedToolOutputs.has(hostedOutput.toolCallId)
          ) {
            emittedToolOutputs.add(hostedOutput.toolCallId);
            yield hostedOutput;
          }
        }
      }

      if (event.name === 'tool_search_called') {
        yield* ensureMessageStart();
        const payload = extractToolSearchInput(
          event.item as RunToolSearchCallItem,
        );
        if (payload) {
          if (
            shouldQueuePendingToolSearchCall(
              (event.item as RunToolSearchCallItem).rawItem,
            )
          ) {
            pendingToolSearchCallIds.push(payload.toolCallId);
          } else {
            pendingServerToolSearchCallIds.push(payload.toolCallId);
          }
          yield* ensureToolInputStart(payload.toolCallId, payload.toolName);
          yield {
            type: 'tool-input-available',
            toolCallId: payload.toolCallId,
            toolName: payload.toolName,
            input: payload.input,
            dynamic: true,
          };
        }
      }

      if (event.name === 'tool_search_output_created') {
        yield* ensureMessageStart();
        const item = event.item as RunToolSearchOutputItem;
        const rawItem = (item.rawItem as any) ?? {};
        const explicitToolCallId = getToolSearchProviderCallId(rawItem);
        if (explicitToolCallId) {
          const pendingIndex =
            pendingToolSearchCallIds.indexOf(explicitToolCallId);
          if (pendingIndex >= 0) {
            pendingToolSearchCallIds.splice(pendingIndex, 1);
          }
        }
        const toolCallId =
          getToolSearchExecution(rawItem) === 'server'
            ? takeQueuedToolSearchResultCallId(
                rawItem,
                pendingServerToolSearchCallIds,
                () => `tool_search-${createId('call')}`,
              )
            : takePendingToolSearchCallId(
                rawItem,
                pendingToolSearchCallIds,
                () => `tool_search-${createId('call')}`,
              );
        // Prefer explicit call_id matching first; the queue only covers older
        // payloads that omit call_id metadata.
        const payload = extractToolSearchOutput(item, toolCallId);
        // tool_search outputs can legitimately update the same call_id more than
        // once, so emit every event instead of suppressing later replacements.
        yield {
          type: 'tool-output-available',
          toolCallId: payload.toolCallId,
          output: payload.output,
          dynamic: true,
        };
      }

      if (event.name === 'tool_output') {
        yield* ensureMessageStart();
        const payload = extractToolOutput(event.item as RunToolCallOutputItem);
        if (payload && !emittedToolOutputs.has(payload.toolCallId)) {
          emittedToolOutputs.add(payload.toolCallId);
          yield {
            type: 'tool-output-available',
            toolCallId: payload.toolCallId,
            output: payload.output,
            dynamic: true,
          };
        }
      }

      if (event.name === 'tool_approval_requested') {
        yield* ensureMessageStart();
        const item = event.item as RunToolApprovalItem;
        const raw = item.rawItem as any;
        const requestId = getHostedMcpApprovalRequestIdentity(raw)?.requestId;
        const toolCallId: string =
          requestId ||
          raw.callId ||
          raw.id ||
          `${item.toolName ?? 'tool'}-${createId('call')}`;
        // Hosted approvals may arrive without a preceding tool_called event.
        if (!availableToolInputs.has(toolCallId)) {
          const payload = extractToolInput(item);
          // The approval preview must not invoke a same-named client tool.
          if (payload) {
            yield* emitToolInput({
              ...payload,
              toolCallId,
              providerExecuted: true,
            });
          }
        }
        const approvalId: string = requestId || raw.id || toolCallId;
        yield {
          type: 'tool-approval-request',
          toolCallId,
          approvalId,
        };
      }

      if (event.name === 'reasoning_item_created') {
        yield* ensureMessageStart();
        const item = (event.item as RunReasoningItem).rawItem;
        if (item.id) pendingReasoning.delete(item.id);
        if (!item.id || !emittedReasoningIds.has(item.id)) {
          yield* emitReasoning(item);
        }
      }
    }
  }

  if (textOpen) {
    yield { type: 'text-end', id: currentTextId };
  }
  if (stepOpen) {
    yield* finishStep();
  }

  yield { type: 'finish', finishReason: 'stop' };
}

/**
 * Creates a UI message stream compatible with the AI SDK data stream protocol.
 * To return an HTTP response with custom ordering, pass this stream to
 * `createUIMessageStreamResponse` from `ai`.
 */
export function createAiSdkUiMessageStream(
  source: AiSdkUiMessageStreamSource,
  options: AiSdkUiMessageStreamOptions,
): ReadableStream<UIMessageChunk>;
export function createAiSdkUiMessageStream(
  source: AiSdkUiMessageStreamSource,
): ReadableStream<UIMessageChunk>;
export function createAiSdkUiMessageStream(
  source: AiSdkUiMessageStreamSource,
  options: AiSdkUiMessageStreamOptions = {},
): ReadableStream<UIMessageChunk> {
  const showReasoningBeforeTool = options?.reasoningOrder === 'before-tool';
  const { events, cancel } = resolveEventSource(source);
  const iterator = buildUiMessageStream(
    events,
    showReasoningBeforeTool,
    options?.messageId,
  )[Symbol.asyncIterator]();
  let cancelled = false;

  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (cancelled) return;
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
    },
    async cancel(reason) {
      cancelled = true;
      try {
        await cancel?.(reason);
      } finally {
        await iterator.return?.();
      }
    },
  });
}

/**
 * Creates a UI message stream Response compatible with the AI SDK data stream protocol.
 */
export function createAiSdkUiMessageStreamResponse(
  source: AiSdkUiMessageStreamSource,
  options: AiSdkUiMessageStreamResponseOptions = {},
): Response {
  const stream = createAiSdkUiMessageStream(source, {
    messageId: options.messageId,
  });

  return createUIMessageStreamResponse({
    stream,
    status: options.status,
    statusText: options.statusText,
    headers: options.headers,
  });
}
