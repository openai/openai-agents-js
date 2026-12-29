import { isProviderRecord } from '@openai/agents-core/utils/internal';
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionContentPart,
  ChatCompletionContentPartInputAudio,
  ChatCompletionMessageParam,
  ChatCompletionTool,
  ChatCompletionToolChoiceOption,
} from 'openai/resources/chat';
import {
  SerializedHandoff,
  SerializedTool,
  ModelRequest,
  protocol,
  UserError,
} from '@openai/agents-core';
import {
  getProviderDataWithoutReservedKeys,
  leadingToolCallMarker,
} from './utils/providerData';
import logger from './logger';

const CHAT_COMPLETIONS_FUNCTION_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const OMITTED_TOOL_OUTPUT_PLACEHOLDER = '[tool output omitted]';

type ItemsToMessagesOptions = {
  strictFeatureValidation?: boolean;
};

type ChatCompletionAssistantMessageWithReasoning =
  ChatCompletionAssistantMessageParam & {
    reasoning?: string;
  };

// Only the producer knows whether this reasoning had a message or calls in
// the same response. Keep that boundary on the raw text across history replay.
export function prependReasoning(
  output: protocol.OutputModelItem[],
  text: string,
) {
  output.unshift({
    type: 'reasoning',
    content: [],
    rawContent: [
      {
        type: 'reasoning_text',
        text,
        ...(output.length === 0
          ? { providerData: { chatCompletionsStandalone: true } }
          : {}),
      },
    ],
  });
}

export function convertToolChoice(
  toolChoice: 'auto' | 'required' | 'none' | (string & {}) | undefined | null,
): ChatCompletionToolChoiceOption | undefined {
  if (toolChoice == undefined || toolChoice == null) return undefined;
  if (toolChoice === 'auto') return 'auto';
  if (toolChoice === 'required') return 'required';
  if (toolChoice === 'none') return 'none';
  return {
    type: 'function',
    function: { name: toolChoice },
  };
}

export function getCompatibleToolChoice(
  toolChoice: 'auto' | 'required' | 'none' | (string & {}) | undefined | null,
  tools: ChatCompletionTool[],
): ChatCompletionToolChoiceOption | undefined {
  const converted = convertToolChoice(toolChoice);
  if (converted == undefined || converted === 'auto' || converted === 'none') {
    return converted;
  }

  if (converted === 'required') {
    if (tools.length === 0) {
      throw new UserError(
        'modelSettings.toolChoice="required" requires at least one available tool in Chat Completions mode.',
      );
    }
    return converted;
  }

  if (typeof converted !== 'object' || !('function' in converted)) {
    return converted;
  }

  const availableToolNames = new Set(
    tools
      .map((tool) =>
        tool.type === 'function' && 'function' in tool
          ? tool.function.name
          : undefined,
      )
      .filter((name): name is string => typeof name === 'string'),
  );
  if (!availableToolNames.has(converted.function.name)) {
    throw new UserError(
      `modelSettings.toolChoice="${converted.function.name}" does not match any available tool or handoff in Chat Completions mode.`,
    );
  }

  return converted;
}

export function extractAllAssistantContent(
  content: protocol.AssistantMessageItem['content'],
): string | ChatCompletionAssistantMessageParam['content'] {
  if (typeof content === 'string') {
    return content;
  }
  const out: ChatCompletionAssistantMessageParam['content'] = [];
  for (const c of content) {
    if (c.type === 'output_text') {
      out.push({
        type: 'text',
        text: c.text,
        ...getProviderDataWithoutReservedKeys(c.providerData, ['type', 'text']),
      });
    } else if (c.type === 'refusal') {
      out.push({
        type: 'refusal',
        refusal: c.refusal,
        ...getProviderDataWithoutReservedKeys(c.providerData, [
          'type',
          'refusal',
        ]),
      });
    } else if (c.type === 'audio' || c.type === 'image') {
      // ignoring audio as it is handled on the assistant message level
      continue;
    } else {
      const exhaustive = c satisfies never; // ensures that the type is exhaustive
      throw new Error(`Unknown content: ${JSON.stringify(exhaustive)}`);
    }
  }
  return out;
}

export function extractAllUserContent(
  content: protocol.UserMessageItem['content'],
): string | ChatCompletionContentPart[] {
  if (typeof content === 'string') {
    return content;
  }

  const out: ChatCompletionContentPart[] = [];
  for (const c of content) {
    if (c.type === 'input_text') {
      out.push({
        type: 'text',
        text: c.text,
        ...(c.promptCacheBreakpoint
          ? { prompt_cache_breakpoint: c.promptCacheBreakpoint }
          : {}),
        ...getProviderDataWithoutReservedKeys(c.providerData, ['type', 'text']),
      });
    } else if (c.type === 'input_image') {
      // The Chat Completions API only accepts image URLs. If we see a file reference we reject it
      // early so callers get an actionable error instead of a cryptic API response.
      const imageSource =
        typeof c.image === 'string'
          ? c.image
          : typeof (c as any).imageUrl === 'string'
            ? (c as any).imageUrl
            : undefined;

      if (!imageSource) {
        throw new Error(
          `Only image URLs are supported for input_image: ${JSON.stringify(c)}`,
        );
      }
      const rest = getProviderDataWithoutReservedKeys(c.providerData, [
        'type',
        'image_url',
      ]);
      const imageUrl = getProviderDataWithoutReservedKeys(
        c.providerData?.image_url,
        ['url'],
      );
      out.push({
        type: 'image_url',
        image_url: {
          url: imageSource,
          // Honor the top-level `detail` field, matching the Responses path
          // (openaiResponsesModel) and the Python SDK. `providerData.image_url.detail`
          // still takes precedence (spread last) to preserve existing behavior.
          ...(c.detail !== undefined
            ? { detail: c.detail as 'auto' | 'low' | 'high' }
            : {}),
          ...imageUrl,
        },
        ...(c.promptCacheBreakpoint
          ? { prompt_cache_breakpoint: c.promptCacheBreakpoint }
          : {}),
        ...rest,
      });
    } else if (c.type === 'input_file') {
      // Chat Completions API supports file inputs via the "file" content part type.
      // See: https://platform.openai.com/docs/guides/pdf-files?api-mode=chat
      const file: ChatCompletionContentPart.File['file'] = {};

      if (typeof c.file === 'string') {
        const value = c.file.trim();
        if (value.startsWith('data:')) {
          file.file_data = value;
        } else {
          throw new UserError(
            `Chat Completions only supports data URLs for file input. If you're trying to pass an uploaded file's ID, use an object with the id property instead: ${JSON.stringify(c)}`,
          );
        }
      } else if (c.file && typeof c.file === 'object' && 'id' in c.file) {
        file.file_id = (c.file as { id: string }).id;
      } else {
        throw new UserError(
          `File input requires a data URL or file ID: ${JSON.stringify(c)}`,
        );
      }

      // Handle filename from the content item or providerData
      if (c.filename) {
        file.filename = c.filename;
      } else if (c.providerData?.filename) {
        file.filename = c.providerData.filename;
      }

      const rest = getProviderDataWithoutReservedKeys(c.providerData, [
        'type',
        'file',
        'filename',
      ]);
      out.push({
        type: 'file',
        file,
        ...(c.promptCacheBreakpoint
          ? { prompt_cache_breakpoint: c.promptCacheBreakpoint }
          : {}),
        ...rest,
      });
    } else if (c.type === 'audio') {
      if (typeof c.audio !== 'string') {
        throw new UserError(
          `Chat Completions only supports inline audio data for input_audio: ${JSON.stringify(c)}`,
        );
      }
      const inputAudioFormat =
        c.format === 'wav' || c.format === 'mp3'
          ? c.format
          : c.providerData?.input_audio?.format === 'wav' ||
              c.providerData?.input_audio?.format === 'mp3'
            ? c.providerData.input_audio.format
            : undefined;
      if (!inputAudioFormat) {
        throw new UserError(
          `Chat Completions input_audio requires format "wav" or "mp3": ${JSON.stringify(c)}`,
        );
      }
      const rest = getProviderDataWithoutReservedKeys(c.providerData, [
        'type',
        'input_audio',
      ]);
      const inputAudio = getProviderDataWithoutReservedKeys(
        c.providerData?.input_audio,
        ['data', 'format'],
      );
      out.push({
        type: 'input_audio',
        input_audio: {
          data: c.audio,
          format: inputAudioFormat,
          ...inputAudio,
        } as ChatCompletionContentPartInputAudio['input_audio'],
        ...(c.promptCacheBreakpoint
          ? { prompt_cache_breakpoint: c.promptCacheBreakpoint }
          : {}),
        ...rest,
      });
    } else {
      const exhaustive = c satisfies never; // ensures that the type is exhaustive
      throw new Error(`Unknown content: ${JSON.stringify(exhaustive)}`);
    }
  }
  return out;
}

function isMessageItem(item: protocol.ModelItem): item is protocol.MessageItem {
  if (item.type === 'message') {
    return true;
  }

  if (typeof item.type === 'undefined' && typeof item.role === 'string') {
    return true;
  }

  return false;
}

// Record the boundary before flattening responses into history. Chunk order
// and item IDs cannot reliably distinguish separate assistant turns.
export function markLeadingToolCalls(output: protocol.OutputModelItem[]): void {
  for (const item of output) {
    if (item.type === 'message') break;
    if (item.type === 'function_call') {
      item.providerData = {
        ...item.providerData,
        [leadingToolCallMarker]: true,
      };
    }
  }
}

export function itemsToMessages(
  items: ModelRequest['input'],
  options: ItemsToMessagesOptions = {},
): ChatCompletionMessageParam[] {
  if (typeof items === 'string') {
    return [{ role: 'user', content: items }];
  }
  const result: ChatCompletionMessageParam[] = [];
  const fileSearches = new Map<
    ChatCompletionAssistantMessageParam,
    Set<string>
  >();
  let currentAssistantMsg: ChatCompletionAssistantMessageWithReasoning | null =
    null;
  let pendingAssistantFunctionCallProviderData: Record<string, unknown> = {};
  const flushAssistantMessage = () => {
    if (currentAssistantMsg) {
      if (
        !currentAssistantMsg.tool_calls ||
        currentAssistantMsg.tool_calls.length === 0
      ) {
        delete currentAssistantMsg.tool_calls;
      }
      result.push(currentAssistantMsg);
      currentAssistantMsg = null;
    }
    pendingAssistantFunctionCallProviderData = {};
  };
  const ensureAssistantMessage = () => {
    if (!currentAssistantMsg) {
      currentAssistantMsg = {
        role: 'assistant',
        content: null,
        tool_calls: [],
      };
    }
    return currentAssistantMsg;
  };
  // A reasoning item is emitted right before the assistant message it belongs
  // to, so hand its reasoning back to that message instead of flushing an
  // assistant turn that carries no content and no tool calls.
  const takeReasoningOnlyAssistantMessage = () => {
    const pending: ChatCompletionAssistantMessageWithReasoning | null =
      currentAssistantMsg;
    if (
      !pending ||
      pending.content !== null ||
      (pending.tool_calls && pending.tool_calls.length > 0) ||
      !('reasoning' in pending)
    ) {
      return undefined;
    }
    currentAssistantMsg = null;
    return pending;
  };
  for (const item of items) {
    if (isMessageItem(item)) {
      const { content, role, providerData } = item;
      const pendingAssistantToolCallMessage =
        role === 'assistant' &&
        currentAssistantMsg?.content === null &&
        currentAssistantMsg.tool_calls &&
        currentAssistantMsg.tool_calls.length > 0
          ? currentAssistantMsg
          : undefined;
      const pendingReasoningMsg =
        role === 'assistant' && !pendingAssistantToolCallMessage
          ? takeReasoningOnlyAssistantMessage()
          : undefined;
      if (!pendingAssistantToolCallMessage) {
        flushAssistantMessage();
      }
      if (role === 'assistant') {
        const phase = item.phase ?? providerData?.phase;
        if (typeof phase !== 'undefined' && phase !== null) {
          if (phase !== 'commentary' && phase !== 'final_answer') {
            throw new UserError(
              `Invalid assistant message phase: ${JSON.stringify(phase)}. Expected "commentary" or "final_answer".`,
            );
          }

          const message =
            'Assistant message phase is not supported by the Chat Completions API. Use the Responses API to preserve assistant message phases.';
          if (options.strictFeatureValidation) {
            throw new UserError(message);
          }
          logger.warn(`${message} The phase will be dropped.`);
        }
        const assistant: ChatCompletionAssistantMessageWithReasoning = {
          role: 'assistant',
          content: extractAllAssistantContent(content),
          ...(typeof (
            pendingReasoningMsg?.reasoning ??
            pendingAssistantToolCallMessage?.reasoning
          ) === 'string'
            ? {
                reasoning:
                  pendingReasoningMsg?.reasoning ??
                  pendingAssistantToolCallMessage?.reasoning,
              }
            : {}),
          ...getProviderDataWithoutReservedKeys(providerData, [
            'role',
            'content',
            'tool_calls',
            'audio',
            'phase',
          ]),
        };

        if (Array.isArray(content)) {
          const audio = content.find((c) => c.type === 'audio');
          if (audio) {
            assistant.audio = {
              id: '', // setting this to empty ID and expecting that the user sets providerData.id
              ...audio.providerData,
            };
          }
        }

        if (pendingAssistantToolCallMessage) {
          // A streamed turn may place its function calls before its assistant
          // message. Keep the pending tool calls on the same Chat Completions
          // assistant message instead of emitting two consecutive assistants.
          // Reapply function-call provider data last so streamed and
          // non-streamed orderings preserve the released message-first
          // precedence for overlapping provider extension fields.
          Object.assign(
            pendingAssistantToolCallMessage,
            assistant,
            pendingAssistantFunctionCallProviderData,
          );
        } else {
          // Keep the assistant message pending so following tool calls from the
          // same turn can attach before the next turn boundary flushes it.
          currentAssistantMsg = assistant;
        }
      } else if (role === 'user') {
        result.push({
          role,
          content: extractAllUserContent(content),
          ...getProviderDataWithoutReservedKeys(providerData, [
            'role',
            'content',
            'phase',
          ]),
        });
      } else if (role === 'system') {
        result.push({
          role: 'system',
          content: content,
          ...getProviderDataWithoutReservedKeys(providerData, [
            'role',
            'content',
            'phase',
          ]),
        });
      }
    } else if (item.type === 'reasoning') {
      const raw = item.rawContent?.[0];
      const standalone = raw?.providerData?.chatCompletionsStandalone === true;
      if (standalone || currentAssistantMsg?.content !== null) {
        // A reasoning item starts the next assistant turn. Do not let a
        // completed content-bearing assistant message absorb its reasoning or
        // following tool calls while waiting for a later flush boundary.
        flushAssistantMessage();
      }
      const asst = ensureAssistantMessage();
      // Some third-party providers support reasoning on assistant messages even
      // though it is not part of the official Chat Completions API type.
      asst.reasoning = raw?.text;
      if (standalone) {
        flushAssistantMessage();
      }
      continue;
    } else if (item.type === 'hosted_tool_call') {
      if (item.name === 'file_search_call') {
        const asst = ensureAssistantMessage();
        const toolCalls = asst.tool_calls ?? [];
        const id = item.id ?? '';
        const searchIds = fileSearches.get(asst) ?? new Set<string>();
        searchIds.add(id);
        fileSearches.set(asst, searchIds);
        const { function: functionData, ...rest } = item.providerData ?? {};
        const { arguments: argumentData, ...remainingFunctionData } =
          functionData ?? {};

        toolCalls.push({
          id,
          type: 'function',
          function: {
            name: 'file_search_call',
            arguments: JSON.stringify({
              queries: item.providerData?.queries ?? [],
              status: item.status,
              ...getProviderDataWithoutReservedKeys(argumentData, [
                'queries',
                'status',
              ]),
            }),
            ...getProviderDataWithoutReservedKeys(remainingFunctionData, [
              'name',
              'arguments',
            ]),
          },
          ...getProviderDataWithoutReservedKeys(rest, [
            'id',
            'type',
            'function',
            'queries',
            'results',
          ]),
        });
        asst.tool_calls = toolCalls;
        continue;
      } else {
        throw new UserError(
          'Hosted tool calls are not supported for chat completions. Got item: ' +
            JSON.stringify(item),
        );
      }
    } else if (
      item.type === 'computer_call' ||
      item.type === 'computer_call_result' ||
      item.type === 'shell_call' ||
      item.type === 'shell_call_output' ||
      item.type === 'apply_patch_call' ||
      item.type === 'apply_patch_call_output'
    ) {
      throw new UserError(
        'Computer use calls are not supported for chat completions. Got item: ' +
          JSON.stringify(item),
      );
    } else if (
      item.type === 'tool_search_call' ||
      item.type === 'tool_search_output'
    ) {
      throw new UserError(
        'Tool search items are not supported for chat completions. Please use the Responses API when replaying tool search history.',
      );
    } else if (item.type === 'function_call') {
      if (item.caller?.type === 'program') {
        throw new UserError(
          'Programmatic Tool Calling history is not supported for chat completions. Please use the Responses API.',
        );
      }
      const hasQualifiedOrInvalidName =
        typeof item.name === 'string' &&
        !CHAT_COMPLETIONS_FUNCTION_NAME_PATTERN.test(item.name);
      if (
        hasQualifiedOrInvalidName ||
        (typeof item.namespace === 'string' && item.namespace.trim().length > 0)
      ) {
        throw new UserError(
          'Namespaced function call history is not supported for chat completions. Please use the Responses API when replaying namespaced tool calls.',
        );
      }
      // Keep pending reasoning and parallel calls together. Unmarked histories
      // retain positional grouping, including text followed by calls.
      if (
        item.providerData?.[leadingToolCallMarker] === true &&
        currentAssistantMsg &&
        currentAssistantMsg.content !== null
      ) {
        flushAssistantMessage();
      }
      const asst = ensureAssistantMessage();
      const toolCalls = asst.tool_calls ?? [];
      const funcCall = item;
      const toolCallProviderData = getProviderDataWithoutReservedKeys(
        funcCall.providerData,
        [
          'id',
          'type',
          'function',
          'role',
          'content',
          'tool_calls',
          'audio',
          leadingToolCallMarker,
        ],
      );
      const functionProviderData = getProviderDataWithoutReservedKeys(
        funcCall.providerData?.function,
        ['name', 'arguments'],
      );
      toolCalls.push({
        id: funcCall.callId,
        type: 'function',
        function: {
          name: funcCall.name,
          arguments: funcCall.arguments ?? '{}',
          ...functionProviderData,
        },
        ...toolCallProviderData,
      });
      asst.tool_calls = toolCalls;
      Object.assign(
        pendingAssistantFunctionCallProviderData,
        toolCallProviderData,
      );
      Object.assign(asst, toolCallProviderData);
    } else if (item.type === 'function_call_result') {
      if (item.caller?.type === 'program') {
        throw new UserError(
          'Programmatic Tool Calling history is not supported for chat completions. Please use the Responses API.',
        );
      }
      flushAssistantMessage();
      const funcOutput = item;
      const toolContent = normalizeFunctionCallOutputForChat(
        funcOutput.output,
        options,
      );

      result.push({
        role: 'tool',
        tool_call_id: funcOutput.callId,
        content: toolContent,
        ...getProviderDataWithoutReservedKeys(funcOutput.providerData, [
          'role',
          'tool_call_id',
          'content',
        ]),
      });
    } else if (item.type === 'unknown') {
      // An unknown provider item ends the current assistant turn. Flushing here
      // keeps it in history order and stops reasoning from carrying across it
      // to an assistant message it does not belong to.
      flushAssistantMessage();
      result.push({
        ...item.providerData,
      } as any);
    } else if (isProviderRecord(item)) {
      throw new UserError('Provider records require the Responses API.');
    } else if (item.type === 'compaction') {
      throw new UserError(
        'Compaction items are not supported for chat completions. Please use the Responses API when working with compaction.',
      );
    } else if (item.type === 'program' || item.type === 'program_output') {
      throw new UserError(
        'Programmatic Tool Calling history is not supported for chat completions. Please use the Responses API.',
      );
    } else {
      const exhaustive = item satisfies never; // ensures that the type is exhaustive
      throw new Error(`Unknown item type: ${JSON.stringify(exhaustive)}`);
    }
  }
  flushAssistantMessage();
  if (!fileSearches.size) return result;

  // Hosted searches have no separate output. Complete the assistant's reply
  // group without forwarding retrieved files or duplicating explicit replies.
  const paired: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < result.length; i++) {
    const message = result[i];
    paired.push(message);
    if (message.role !== 'assistant') continue;
    const searchIds = fileSearches.get(message);
    if (!searchIds) continue;

    const replies = new Map<string, number>();
    for (let j = i + 1; j < result.length; j++) {
      const reply = result[j];
      if (reply.role !== 'tool') break;
      replies.set(reply.tool_call_id, j);
    }
    for (const call of message.tool_calls ?? []) {
      const replyIndex = replies.get(call.id);
      if (replyIndex !== undefined) {
        // Keep existing replies in their original order.
        while (i < replyIndex) paired.push(result[++i]);
      } else if (searchIds.has(call.id)) {
        paired.push({
          role: 'tool',
          tool_call_id: call.id,
          content: OMITTED_TOOL_OUTPUT_PLACEHOLDER,
        });
      }
    }
  }
  return paired;
}

function normalizeFunctionCallOutputForChat(
  output: protocol.FunctionCallResultItem['output'],
  options: ItemsToMessagesOptions,
): string {
  if (typeof output === 'string') {
    return output;
  }

  if (Array.isArray(output)) {
    const textItems = output.filter((item) => item.type === 'input_text');

    if (textItems.length === 0) {
      return handleEmptyOrNonTextToolOutput(options);
    }

    if (options.strictFeatureValidation && textItems.length !== output.length) {
      throw new UserError(
        'Only text tool outputs are supported for chat completions.',
      );
    }

    return textItems.map((item) => item.text).join('');
  }

  if (
    isRecord(output) &&
    output.type === 'text' &&
    typeof output.text === 'string'
  ) {
    return output.text;
  }

  if (isRecord(output) && (output.type === 'image' || output.type === 'file')) {
    return handleEmptyOrNonTextToolOutput(options);
  }

  throw new UserError(
    'Only text tool outputs are supported for chat completions. Got item: ' +
      JSON.stringify(output),
  );
}

function handleEmptyOrNonTextToolOutput(
  options: ItemsToMessagesOptions,
): string {
  const message =
    'Chat Completions tool outputs cannot be empty or contain only non-text content.';

  if (options.strictFeatureValidation) {
    throw new UserError(message);
  }

  logger.warn(
    `${message} Replacing the tool output with a placeholder; enable strict feature validation to raise an error instead.`,
  );
  return OMITTED_TOOL_OUTPUT_PLACEHOLDER;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null;
}

export function toolToOpenAI(tool: SerializedTool): ChatCompletionTool {
  if (tool.type === 'function') {
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.parameters,
        strict: tool.strict,
      },
    };
  }
  throw new Error(
    `Hosted tools are not supported with the ChatCompletions API. Got tool type: ${tool.type}. Use the Responses API instead.`,
  );
}

export function convertHandoffTool(
  handoff: SerializedHandoff,
): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: handoff.toolName,
      description: handoff.toolDescription || '',
      parameters: handoff.inputJsonSchema,
    },
  };
}
