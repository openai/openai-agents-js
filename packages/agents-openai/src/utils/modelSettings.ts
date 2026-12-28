import type { ModelRequest } from '@openai/agents-core';

// Check the serialized fields after provider and transport overrides have been applied.
export function shouldDefaultLunaSamplingEffort(
  request: ModelRequest,
  selectedModel: string | undefined,
  body: Record<string, unknown>,
  api: 'responses' | 'chat_completions',
): boolean {
  const internal = (
    request as ModelRequest & { _internal?: { modelImplicit?: boolean } }
  )._internal;
  if (
    !internal?.modelImplicit ||
    selectedModel !== 'gpt-6-luna' ||
    body.model !== selectedModel ||
    request.modelSettings.reasoning !== undefined
  ) {
    return false;
  }

  return (
    body.temperature != null ||
    body.top_p != null ||
    body.top_logprobs != null ||
    (api === 'responses'
      ? Array.isArray(body.include) &&
        body.include.includes('message.output_text.logprobs')
      : body.logprobs === true)
  );
}

type PromptCacheRetention =
  'in-memory' | 'in_memory' | '24h' | null | undefined;

export function normalizePromptCacheRetention(
  value: PromptCacheRetention,
): 'in_memory' | '24h' | null | undefined {
  return value === 'in-memory' ? 'in_memory' : value;
}
