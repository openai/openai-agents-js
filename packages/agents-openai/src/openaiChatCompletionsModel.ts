import { rejectPersistentReasoning } from '@openai/agents-core/utils/internal';
import {
  isOfficialOpenAIEndpoint,
  isRegionalOpenAIBaseURL,
  requiresChatCompletionFinishReason,
} from './utils/openaiEndpoint';
import {
  Model,
  ModelBehaviorError,
  NoopSpan,
  Usage,
  UserError,
  withGenerationSpan,
  resetCurrentSpan,
  createGenerationSpan,
  setCurrentSpan,
} from '@openai/agents-core';
import type {
  GenerationSpanData,
  ModelRetryAdvice,
  ModelRetryAdviceRequest,
  ModelRequest,
  ModelResponse,
  ResponseStreamEvent,
  SerializedOutputType,
  Span,
  UsageInput,
} from '@openai/agents-core';
import OpenAI from 'openai';
import type { Stream } from 'openai/streaming';
import logger from './logger';
import { HEADERS } from './defaults';
import { CompletionUsage } from 'openai/resources/completions';
import type {
  ResponseFormatText,
  ResponseFormatJSONSchema,
  ResponseFormatJSONObject,
} from 'openai/resources/shared';
import { convertChatCompletionsStreamToResponses } from './openaiChatCompletionsStreaming';
import {
  getCompatibleToolChoice,
  toolToOpenAI,
  convertHandoffTool,
  itemsToMessages,
  prependReasoning,
  markLeadingToolCalls,
} from './openaiChatCompletionsConverter';

import { protocol } from '@openai/agents-core';
import { getOpenAIRetryAdvice } from './retryAdvice';
import {
  normalizePromptCacheRetention,
  shouldDefaultLunaSamplingEffort,
} from './utils/modelSettings';
import type { OpenAIClient } from './openaiClient';
import {
  contentFilterRefusal,
  redactContentFilterReasons,
} from './openaiChatCompletionsContentFilter';
import {
  reportModelFailureUsage,
  snapshotRawUsage,
} from '@openai/agents-core/utils/internal';
import { FAKE_ID } from './openaiItemIds';
import {
  createChatCompletionTruncationError,
  isTruncatedEmptyChatCompletion,
  isChatCompletionTruncationError,
} from './openaiChatCompletionsTruncation';

export { FAKE_ID };

type ModelTracingParent = Parameters<typeof createGenerationSpan>[1];

function getModelTracingParent(request: ModelRequest): ModelTracingParent {
  return (
    request as ModelRequest & {
      _internal?: { tracingParent?: ModelTracingParent };
    }
  )._internal?.tracingParent;
}

const GPT_56_MODEL_PATTERN =
  /^gpt-5\.6(?:-(?:sol|terra|luna)(?:-\d{4}-\d{2}-\d{2})?)?$/;

type ChatCompletionStreamResult = {
  requireFinishReason: boolean;
  stream: Stream<OpenAI.Chat.Completions.ChatCompletionChunk>;
  requestId?: string;
};

type ChatCompletionStreamWithRequestId = PromiseLike<
  Stream<OpenAI.Chat.Completions.ChatCompletionChunk>
> & {
  withResponse?: () => Promise<{
    data: Stream<OpenAI.Chat.Completions.ChatCompletionChunk>;
    request_id: string | null;
    response?: { url?: string };
  }>;
};

function chatCompletionUsageForTracing(
  usage: UsageInput,
  tracing: ModelRequest['tracing'],
): GenerationSpanData['usage'] {
  if (tracing !== 'enabled_without_data') {
    return usage;
  }
  // Provider-owned counters may contain text. Filter only the trace copy.
  const numericValues = (values: object): Record<string, number> =>
    Object.fromEntries(
      Object.entries(values).filter(([, value]) => typeof value === 'number'),
    );
  return {
    ...numericValues(usage),
    input_tokens_details: numericValues(usage.input_tokens_details ?? {}),
    output_tokens_details: numericValues(usage.output_tokens_details ?? {}),
  };
}

function reportChatCompletionFailureUsage(
  request: ModelRequest,
  error: ModelBehaviorError,
  usage: CompletionUsage | undefined,
  span: Span<GenerationSpanData> | undefined,
): void {
  const failureUsage = toResponseUsage(
    usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  );
  const normalizedUsage = new Usage(failureUsage);
  if (span) {
    if (
      failureUsage.total_tokens === undefined &&
      typeof failureUsage.input_tokens === 'number' &&
      typeof failureUsage.output_tokens === 'number'
    ) {
      failureUsage.total_tokens = normalizedUsage.totalTokens;
    }
    span.spanData.usage = chatCompletionUsageForTracing(
      failureUsage,
      request.tracing,
    );
  }
  reportModelFailureUsage(request, error, normalizedUsage);
}

function normalizeRequestId(requestId: unknown): string | undefined {
  return typeof requestId === 'string' && requestId.length > 0
    ? requestId
    : undefined;
}

// Some Chat Completions API compatible providers return a reasoning property on the message
// If that's the case we handle them separately
type OpenAIMessageWithReasoning =
  OpenAI.Chat.Completions.ChatCompletionMessage & {
    reasoning: string;
  };

function hasReasoningContent(
  message: OpenAI.Chat.Completions.ChatCompletionMessage,
): message is OpenAIMessageWithReasoning {
  return (
    'reasoning' in message &&
    typeof message.reasoning === 'string' &&
    message.reasoning !== ''
  );
}

/**
 * A model that uses (or is compatible with) OpenAI's Chat Completions API.
 */
export type OpenAIChatCompletionsModelOptions = {
  /**
   * When true, reject Responses-only features that Chat Completions cannot
   * honor. Defaults to false, which preserves the previous ignore-and-warn
   * behavior.
   */
  strictFeatureValidation?: boolean;
  /**
   * Recognize `content_filter:<reason>` finishes from compatible endpoints.
   * Treat empty filtered turns as refusals even without a message or delta.
   * Strip suffixes from raw events and provider data and include only known
   * block codes in synthesized refusals. Defaults to false.
   */
  recognizeExtendedContentFilter?: boolean;
};

export class OpenAIChatCompletionsModel implements Model {
  getLiveInputMode(): ReturnType<NonNullable<Model['getLiveInputMode']>> {
    return 'steer';
  }

  /** @internal */
  readonly persistentReasoningMode = 'unsupported' as const;
  #client: OpenAI;
  #model: string;
  #strictFeatureValidation: boolean;
  #recognizeExtendedContentFilter: boolean;
  #hasWarnedUnsupportedPrompt = false;
  #hasWarnedUnsupportedConversationState = false;
  #hasWarnedUnsupportedReasoningSettings = false;

  constructor(
    client: OpenAIClient,
    model: string,
    options: OpenAIChatCompletionsModelOptions = {},
  ) {
    this.#client = client as OpenAI;
    this.#model = model;
    this.#strictFeatureValidation = options.strictFeatureValidation ?? false;
    this.#recognizeExtendedContentFilter =
      options.recognizeExtendedContentFilter === true;
  }

  getRetryAdvice(args: ModelRetryAdviceRequest): ModelRetryAdvice | undefined {
    return getOpenAIRetryAdvice(args);
  }

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    rejectPersistentReasoning(request.modelSettings, request.input);
    this.#handleUnsupportedServerManagedConversationState(request);
    this.#handleUnsupportedPrompt(request);
    this.#handleUnsupportedReasoningSettings(request);

    const withSpan: typeof withGenerationSpan =
      request.tracing === false
        ? (fn) => fn(createGenerationSpan({ disabled: true }))
        : withGenerationSpan;
    const { response, rawResponse, rawUsage, preservedUsage, requestId } =
      await withSpan(
        async (span) => {
          span.spanData.model = this.#model;
          span.spanData.model_config = request.modelSettings
            ? {
                temperature: request.modelSettings.temperature,
                top_p: request.modelSettings.topP,
                frequency_penalty: request.modelSettings.frequencyPenalty,
                presence_penalty: request.modelSettings.presencePenalty,
                reasoning_effort: request.modelSettings.reasoning?.effort,
                verbosity: request.modelSettings.text?.verbosity,
              }
            : { base_url: this.#client.baseURL };
          const completion = await this.#fetchResponse(
            request,
            span,
            false,
          ).catch((error: unknown) => {
            if (request.tracing !== true) {
              // Provider and conversion errors may echo the submitted schemas.
              span.setError({ message: 'Error requesting response' });
            }
            throw error;
          });
          const rawResponse = this.#recognizeExtendedContentFilter
            ? redactContentFilterReasons(completion)
            : completion;
          if (request.outputType === 'text' && !rawResponse.choices?.[0]) {
            const error = new ModelBehaviorError(
              'Chat Completions response has no choices.',
            );
            Object.defineProperties(error, {
              unsafeToReplay: { value: true },
              responseStarted: { value: true },
            });
            reportChatCompletionFailureUsage(
              request,
              error,
              rawResponse.usage,
              span,
            );
            throw error;
          }
          const rawUsage =
            request.modelSettings.preserveRawUsage === true
              ? snapshotRawUsage(rawResponse.usage)
              : undefined;
          const preservedUsage =
            rawUsage !== undefined
              ? new Usage(
                  toResponseUsage(rawUsage as unknown as CompletionUsage),
                )
              : undefined;
          let response = rawResponse;
          const firstChoice = rawResponse.choices?.[0];
          const message = firstChoice?.message;
          const refusal = contentFilterRefusal(
            completion.choices?.[0]?.finish_reason,
            this.#recognizeExtendedContentFilter,
          );
          if (
            firstChoice &&
            refusal &&
            (message || this.#recognizeExtendedContentFilter) &&
            !message?.content &&
            !message?.tool_calls?.length &&
            !message?.audio &&
            (!message?.refusal ||
              (this.#recognizeExtendedContentFilter && message.content === ''))
          ) {
            response = {
              ...rawResponse,
              choices: [
                {
                  ...firstChoice,
                  message: {
                    ...(message ?? { role: 'assistant' }),
                    content: null,
                    refusal: message?.refusal || refusal,
                  },
                },
                ...rawResponse.choices.slice(1),
              ],
            };
          }
          if (span && request.tracing === true) {
            span.spanData.output = [response];
          }
          const normalizedMessage = response.choices?.[0]?.message;
          const hasStrictCustomToolCall = Boolean(
            this.#strictFeatureValidation &&
            normalizedMessage?.tool_calls?.some(
              (toolCall) => toolCall.type === 'custom',
            ),
          );
          if (
            normalizedMessage &&
            !hasStrictCustomToolCall &&
            isTruncatedEmptyChatCompletion({
              finishReason: response.choices[0]?.finish_reason,
              hasText:
                typeof normalizedMessage.content === 'string' &&
                normalizedMessage.content.length > 0,
              hasRefusal:
                typeof normalizedMessage.refusal === 'string' &&
                normalizedMessage.refusal.length > 0,
              hasAudio: normalizedMessage.audio != null,
              hasReasoning: hasReasoningContent(normalizedMessage),
              hasFunctionCall: Boolean(
                normalizedMessage.tool_calls?.some(
                  (toolCall) => toolCall.type === 'function',
                ),
              ),
            })
          ) {
            const error = createChatCompletionTruncationError();
            reportChatCompletionFailureUsage(
              request,
              error,
              response.usage,
              span,
            );
            throw error;
          }
          const requestId = normalizeRequestId(
            (completion as { _request_id?: unknown })._request_id,
          );
          return { response, rawResponse, rawUsage, preservedUsage, requestId };
        },
        undefined,
        getModelTracingParent(request),
      );

    const output: protocol.OutputModelItem[] = [];
    if (response.choices && response.choices[0]) {
      const message = response.choices[0].message;

      const hasContent =
        message.content !== undefined &&
        message.content !== null &&
        // Azure OpenAI returns empty string instead of null for tool calls, causing parser rejection
        !(message.tool_calls && message.content === '');

      if (hasContent) {
        const { content, ...rest } = message;
        output.push({
          id: response.id,
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: content || '',
              providerData: rest,
            },
          ],
          status: 'completed',
        });
      } else if (message.refusal) {
        const { refusal, ...rest } = message;
        output.push({
          id: response.id,
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'refusal',
              refusal: refusal || '',
              providerData: rest,
            },
          ],
          status: 'completed',
        });
      } else if (message.audio) {
        const { data, ...remainingAudioData } = message.audio;
        output.push({
          id: response.id,
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'audio',
              audio: data,
              providerData: remainingAudioData,
            },
          ],
          status: 'completed',
        });
      }

      if (message.tool_calls) {
        for (const tool_call of message.tool_calls) {
          if (tool_call.type === 'function') {
            // Note: custom tools are not supported for now
            const { id: callId, ...remainingToolCallData } = tool_call;
            const {
              arguments: args,
              name,
              ...remainingFunctionData
            } = tool_call.function;
            output.push({
              id: response.id,
              type: 'function_call',
              arguments: args,
              name: name,
              callId: callId,
              status: 'completed',
              providerData: {
                ...remainingToolCallData,
                ...remainingFunctionData,
              },
            });
          } else if (tool_call.type === 'custom') {
            if (this.#strictFeatureValidation) {
              throw new UserError(
                'Custom tool calls are not supported by the Chat Completions converter.',
              );
            }
          }
        }
      }
      if (hasReasoningContent(message)) {
        prependReasoning(output, message.reasoning);
      }
    }
    markLeadingToolCalls(output);
    const modelResponse: ModelResponse = {
      usage:
        preservedUsage ??
        (response.usage
          ? new Usage(toResponseUsage(response.usage))
          : new Usage({ requests: 1 })),
      output,
      responseId: response.id,
      requestId,
      providerData: rawResponse,
      ...(rawUsage !== undefined ? { rawUsage } : {}),
    };

    return modelResponse;
  }

  async *getStreamedResponse(
    request: ModelRequest,
  ): AsyncIterable<ResponseStreamEvent> {
    rejectPersistentReasoning(request.modelSettings, request.input);
    this.#handleUnsupportedServerManagedConversationState(request);
    this.#handleUnsupportedPrompt(request);
    this.#handleUnsupportedReasoningSettings(request);

    const span = request.tracing
      ? createGenerationSpan(undefined, getModelTracingParent(request))
      : undefined;
    let response: OpenAI.Chat.Completions.ChatCompletion | undefined;
    try {
      if (span) {
        span.spanData.model = this.#model;
        span.spanData.model_config = request.modelSettings
          ? {
              temperature: request.modelSettings.temperature,
              top_p: request.modelSettings.topP,
              frequency_penalty: request.modelSettings.frequencyPenalty,
              presence_penalty: request.modelSettings.presencePenalty,
              reasoning_effort: request.modelSettings.reasoning?.effort,
              verbosity: request.modelSettings.text?.verbosity,
            }
          : { base_url: this.#client.baseURL };
        span.start();
        setCurrentSpan(span);
      }
      const { stream, requestId, requireFinishReason } =
        await this.#fetchResponse(request, span, true);

      response = {
        id: FAKE_ID,
        created: Math.floor(Date.now() / 1000),
        model: this.#model,
        object: 'chat.completion',
        choices: [],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        },
      };
      let finalEvent: protocol.StreamEventResponseCompleted | undefined;
      for await (const event of convertChatCompletionsStreamToResponses(
        response,
        stream,
        {
          requireFinishReason,
          signal: request.signal,
          strictFeatureValidation: this.#strictFeatureValidation,
          recognizeExtendedContentFilter: this.#recognizeExtendedContentFilter,
          ...(request.modelSettings.preserveRawUsage === true
            ? { preserveRawUsage: true }
            : {}),
        },
      )) {
        if (event.type !== 'response_done') {
          yield event;
          continue;
        }
        if (response.usage?.total_tokens === 0) {
          response.usage = {
            prompt_tokens: event.response.usage.inputTokens,
            completion_tokens: event.response.usage.outputTokens,
            total_tokens: event.response.usage.totalTokens,
            prompt_tokens_details: Array.isArray(
              event.response.usage.inputTokensDetails,
            )
              ? event.response.usage.inputTokensDetails[0]
              : event.response.usage.inputTokensDetails,
            completion_tokens_details: Array.isArray(
              event.response.usage.outputTokensDetails,
            )
              ? event.response.usage.outputTokensDetails[0]
              : event.response.usage.outputTokensDetails,
          };
        }
        if (requestId) {
          event.response.requestId = requestId;
        }
        finalEvent = event;
      }

      if (span && request.tracing === true) {
        span.spanData.output = [response];
      }
      // Consumers may close the iterator as soon as they receive response_done.
      if (finalEvent) {
        yield finalEvent;
      }
    } catch (error) {
      const truncatedResponse =
        response !== undefined && isChatCompletionTruncationError(error)
          ? response
          : undefined;
      if (truncatedResponse) {
        reportModelFailureUsage(
          request,
          error,
          new Usage(
            toResponseUsage(
              truncatedResponse.usage ?? {
                prompt_tokens: 0,
                completion_tokens: 0,
                total_tokens: 0,
              },
            ),
          ),
        );
      }
      if (span) {
        if (truncatedResponse) {
          if (request.tracing === true) {
            span.spanData.output = [truncatedResponse];
          }
          span.spanData.usage = chatCompletionUsageForTracing(
            toResponseUsage(
              truncatedResponse.usage ?? {
                prompt_tokens: 0,
                completion_tokens: 0,
                total_tokens: 0,
              },
            ),
            request.tracing,
          );
        }
        span.setError({
          message: 'Error streaming response',
          data: {
            error:
              request.tracing === true
                ? String(error)
                : error instanceof Error
                  ? error.name
                  : undefined,
          },
        });
      }
      throw error;
    } finally {
      if (span) {
        span.end();
        resetCurrentSpan();
      }
    }
  }

  #handleUnsupportedServerManagedConversationState(request: ModelRequest) {
    const unsupported: string[] = [];
    if (request.previousResponseId) {
      unsupported.push('previousResponseId');
    }
    if (request.conversationId) {
      unsupported.push('conversationId');
    }

    if (unsupported.length === 0) {
      return;
    }

    const message =
      'OpenAIChatCompletionsModel does not support server-managed conversation state ' +
      `(${unsupported.join(', ')}). Chat Completions requires callers to pass the full ` +
      'conversation history; use a Responses API model for previousResponseId or a ' +
      'conversation-capable model for conversationId.';

    if (this.#strictFeatureValidation) {
      throw new UserError(message);
    }

    if (!this.#hasWarnedUnsupportedConversationState) {
      logger.warn(
        `${message} Ignoring unsupported server-managed conversation state; ` +
          'enable strict feature validation to raise an error instead.',
      );
      this.#hasWarnedUnsupportedConversationState = true;
    }
  }

  #handleUnsupportedPrompt(request: ModelRequest) {
    if (!request.prompt) {
      return;
    }

    const message =
      'Reusable prompts are not supported by OpenAIChatCompletionsModel. ' +
      "OpenAI's Responses API also rejects `prompt` (`saved_prompts_deprecated`). " +
      'Remove `prompt` and render the instructions and input in code. ' +
      'Preserve the message roles, model, tools and settings.';

    if (this.#strictFeatureValidation) {
      throw new UserError(message);
    }

    if (!this.#hasWarnedUnsupportedPrompt) {
      logger.warn(
        `${message} Ignoring prompt; enable strict feature validation to raise an error instead.`,
      );
      this.#hasWarnedUnsupportedPrompt = true;
    }
  }

  #handleUnsupportedReasoningSettings(request: ModelRequest) {
    const reasoning = request.modelSettings.reasoning;
    if (!reasoning) {
      return;
    }

    const unsupported = (['mode', 'context'] as const).filter(
      (name) => reasoning[name] !== undefined && reasoning[name] !== null,
    );
    if (unsupported.length === 0) {
      return;
    }

    const unsupportedParams = unsupported
      .map((name) => `reasoning.${name}`)
      .join(', ');
    const message =
      `OpenAIChatCompletionsModel does not support ${unsupportedParams}. ` +
      'These reasoning settings require the Responses API; Chat Completions only uses reasoning.effort.';

    if (this.#strictFeatureValidation) {
      throw new UserError(message);
    }

    if (!this.#hasWarnedUnsupportedReasoningSettings) {
      logger.warn(
        `${message} Ignoring unsupported reasoning settings; ` +
          'enable strict feature validation to raise an error instead.',
      );
      this.#hasWarnedUnsupportedReasoningSettings = true;
    }
  }

  /**
   * @internal
   */
  async #fetchResponse(
    request: ModelRequest,
    span: Span<GenerationSpanData> | undefined,
    stream: true,
  ): Promise<ChatCompletionStreamResult>;
  async #fetchResponse(
    request: ModelRequest,
    span: Span<GenerationSpanData> | undefined,
    stream: false,
  ): Promise<OpenAI.Chat.Completions.ChatCompletion>;
  async #fetchResponse(
    request: ModelRequest,
    span: Span<GenerationSpanData> | undefined,
    stream: boolean,
  ): Promise<
    ChatCompletionStreamResult | OpenAI.Chat.Completions.ChatCompletion
  > {
    const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [];
    if (request.tools) {
      for (const tool of request.tools) {
        if (
          (tool.type === 'function' ||
            tool.type === 'shell' ||
            tool.type === 'apply_patch') &&
          tool.allowedCallers?.some((caller) => caller === 'programmatic')
        ) {
          throw new UserError(
            'Tools callable from Programmatic Tool Calling are only supported with the Responses API.',
          );
        }
        if (tool.type === 'function' && tool.outputSchema) {
          throw new UserError(
            'Function tool outputSchema is only supported with the Responses API.',
          );
        }
        if (
          tool.type === 'hosted_tool' &&
          (tool.providerData?.type === 'programmatic_tool_calling' ||
            (Array.isArray(tool.providerData?.allowed_callers) &&
              tool.providerData.allowed_callers.includes('programmatic')))
        ) {
          throw new UserError(
            'Programmatic Tool Calling is only supported with the Responses API.',
          );
        }
        if (tool.type === 'function') {
          if (
            typeof tool.namespace === 'string' &&
            tool.namespace.trim().length > 0
          ) {
            throw new UserError(
              'Namespaced function tools created with toolNamespace() are only supported with the Responses API.',
            );
          }
          if (tool.deferLoading === true) {
            throw new UserError(
              'Function tools with deferLoading: true are only supported with the Responses API.',
            );
          }
        }
        tools.push(toolToOpenAI(tool));
      }
    }
    if (request.handoffs) {
      for (const handoff of request.handoffs) {
        tools.push(convertHandoffTool(handoff));
      }
    }
    const responseFormat = getResponseFormat(request.outputType);
    const parallelToolCalls = request.modelSettings.parallelToolCalls;

    const messages = itemsToMessages(request.input, {
      strictFeatureValidation: this.#strictFeatureValidation,
    });
    if (request.systemInstructions) {
      messages.unshift({
        content: request.systemInstructions,
        role: 'system',
      });
    }

    if (span && request.tracing === true) {
      span.spanData.input = messages;
    }

    const providerData = { ...(request.modelSettings.providerData ?? {}) };
    const requestInternal = (
      request as ModelRequest & {
        _internal?: {
          reasoningEffortImplicit?: boolean;
          guardedHandoff?: boolean;
          protectedInput?: boolean;
        };
      }
    )._internal;
    if (requestInternal?.guardedHandoff && 'messages' in providerData) {
      throw new UserError(
        'A guarded handoff cannot override the checked messages.',
      );
    }
    if (requestInternal?.protectedInput && 'messages' in providerData) {
      throw new UserError(
        'Cannot override messages when sending pending input or tool decisions.',
      );
    }
    const omitImplicitReasoningEffort =
      requestInternal?.reasoningEffortImplicit === true &&
      (providerData.reasoning_effort !== undefined ||
        (tools.length > 0 && GPT_56_MODEL_PATTERN.test(this.#model)));
    if (
      request.modelSettings.reasoning &&
      request.modelSettings.reasoning.effort &&
      !omitImplicitReasoningEffort
    ) {
      // merge the top-level reasoning.effort into provider data
      providerData.reasoning_effort = request.modelSettings.reasoning.effort;
    }
    if (request.modelSettings.text && request.modelSettings.text.verbosity) {
      // merge the top-level text.verbosity into provider data
      providerData.verbosity = request.modelSettings.text.verbosity;
    }

    type ChatCompletionRequestParams =
      | (OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming &
          Record<string, unknown>)
      | (OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming &
          Record<string, unknown>);

    // Keep the existing mapping for compatible providers, explicit overrides, and predicted outputs.
    const { maxTokens } = request.modelSettings;
    const tokenLimitField =
      maxTokens !== undefined &&
      isOfficialOpenAIEndpoint(this.#client.baseURL, 'http') &&
      ![
        'max_tokens',
        'max_completion_tokens',
        'prediction',
        'predictive_response',
        'speculative_completion',
      ].some((key) => Object.prototype.hasOwnProperty.call(providerData, key))
        ? 'max_completion_tokens'
        : 'max_tokens';

    const requestData: ChatCompletionRequestParams = {
      model: this.#model,
      messages,
      tools: tools.length ? tools : undefined,
      temperature: request.modelSettings.temperature,
      top_p: request.modelSettings.topP,
      frequency_penalty: request.modelSettings.frequencyPenalty,
      presence_penalty: request.modelSettings.presencePenalty,
      [tokenLimitField]: maxTokens,
      tool_choice: getCompatibleToolChoice(
        request.modelSettings.toolChoice,
        tools,
      ),
      ...(tools.length > 0 && typeof parallelToolCalls === 'boolean'
        ? { parallel_tool_calls: parallelToolCalls }
        : {}),
      stream: stream ? true : false,
      stream_options: stream ? { include_usage: true } : undefined,
      store: request.modelSettings.store,
      prompt_cache_retention: normalizePromptCacheRetention(
        request.modelSettings.promptCacheRetention,
      ),
      prompt_cache_options: request.modelSettings.promptCacheOptions,
      ...providerData,
    };

    // These Chat Completions models require non-reasoning mode for function tools.
    const defaultForTools =
      (requestData.model === 'gpt-6-sol' ||
        requestData.model === 'gpt-6-luna') &&
      requestData.tools === tools &&
      (requestInternal?.reasoningEffortImplicit ??
        request.modelSettings.reasoning?.effort === undefined) &&
      request.modelSettings.providerData?.reasoning_effort === undefined;
    const defaultForSampling =
      requestData.reasoning_effort === undefined &&
      shouldDefaultLunaSamplingEffort(
        request,
        this.#model,
        requestData,
        'chat_completions',
      );
    if (
      ((defaultForTools || defaultForSampling) &&
        isOfficialOpenAIEndpoint(this.#client.baseURL, 'http')) ||
      (defaultForTools &&
        requestData.model === 'gpt-6-luna' &&
        isRegionalOpenAIBaseURL(this.#client.baseURL))
    ) {
      requestData.reasoning_effort = 'none';
    }

    if (!requestData.tools?.length) {
      delete requestData.parallel_tool_calls;
    }

    if (responseFormat) {
      requestData.response_format = responseFormat;
    }

    if (logger.dontLogModelData || logger.dontLogToolData) {
      logger.debug('Calling LLM');
    } else {
      logger.debug(
        `Calling LLM. Request data: ${JSON.stringify(requestData, null, 2)}`,
      );
    }

    const requestOptions: {
      headers: typeof HEADERS;
      signal: AbortSignal | undefined;
      maxRetries?: number;
    } = {
      headers: HEADERS,
      signal: request.signal,
    };
    if (
      (
        request as ModelRequest & {
          _internal?: { runnerManagedRetry?: boolean };
        }
      )._internal?.runnerManagedRetry === true
    ) {
      requestOptions.maxRetries = 0;
    }

    if (
      request.tracing === true &&
      span &&
      !(span instanceof NoopSpan) &&
      Array.isArray(requestData.tools) &&
      requestData.tools.length > 0
    ) {
      try {
        // A compatible client may rewrite nested request schemas during dispatch.
        span.spanData.tools = structuredClone(requestData.tools);
      } catch {
        // A provider-specific value that cannot be copied must not prevent dispatch.
      }
    }

    // Snapshot the global fallback before a shared client can change during dispatch.
    let requireFinishReason =
      stream && isOfficialOpenAIEndpoint(this.#client.baseURL, 'http');
    const completionPromise = this.#client.chat.completions.create(
      requestData,
      requestOptions,
    );

    let completion:
      | Stream<OpenAI.Chat.Completions.ChatCompletionChunk>
      | OpenAI.Chat.Completions.ChatCompletion;
    let requestId: string | undefined;
    if (stream) {
      const withResponse = (
        completionPromise as ChatCompletionStreamWithRequestId
      ).withResponse;
      if (typeof withResponse === 'function') {
        const streamedResponse = await withResponse.call(completionPromise);
        completion = streamedResponse.data;
        // The final destination can differ after a retry or redirect.
        const responseURL = streamedResponse.response?.url;
        if (responseURL) {
          requireFinishReason = requiresChatCompletionFinishReason(responseURL);
        }
        requestId = normalizeRequestId(streamedResponse.request_id);
      } else {
        completion =
          (await completionPromise) as Stream<OpenAI.Chat.Completions.ChatCompletionChunk>;
      }
    } else {
      completion =
        (await completionPromise) as OpenAI.Chat.Completions.ChatCompletion;
    }

    // The completion may still contain arbitrary provider filter reasons here.
    if (
      this.#recognizeExtendedContentFilter ||
      logger.dontLogModelData ||
      logger.dontLogToolData
    ) {
      logger.debug('Response received');
    } else {
      logger.debug(`Response received: ${JSON.stringify(completion, null, 2)}`);
    }
    return stream
      ? {
          stream:
            completion as Stream<OpenAI.Chat.Completions.ChatCompletionChunk>,
          requireFinishReason,
          ...(requestId ? { requestId } : {}),
        }
      : (completion as OpenAI.Chat.Completions.ChatCompletion);
  }
}

function getResponseFormat(
  outputType: SerializedOutputType,
):
  | ResponseFormatText
  | ResponseFormatJSONSchema
  | ResponseFormatJSONObject
  | undefined {
  if (outputType === 'text') {
    // Avoid sending response_format for plain text responses because some Chat Completions
    // compatible providers (e.g., Claude) reject non-json_schema values here. OpenAI's API
    // already treats text as the default when the field is omitted.
    return undefined;
  }

  if (outputType.type === 'json_schema') {
    return {
      type: 'json_schema',
      json_schema: {
        name: outputType.name,
        strict: outputType.strict,
        schema: outputType.schema,
      },
    };
  }

  return { type: 'json_object' };
}

function toResponseUsage(
  usage: CompletionUsage,
): UsageInput & { requests: number } {
  return {
    requests: 1,
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
    input_tokens_details: {
      cached_tokens: usage.prompt_tokens_details?.cached_tokens || 0,
      ...(typeof usage.prompt_tokens_details?.cache_write_tokens === 'number'
        ? { cache_write_tokens: usage.prompt_tokens_details.cache_write_tokens }
        : {}),
    },
    output_tokens_details: {
      reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens || 0,
    },
  };
}
