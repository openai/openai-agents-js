import type {
  ChatCompletion,
  ChatCompletionChunk,
} from 'openai/resources/chat';

const CONTENT_FILTER_REFUSAL_MESSAGE =
  "Response withheld by the provider's content filter.";
const EXTENDED_PREFIX = 'content_filter:';
const BLOCK_CODES = new Set([
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'OTHER',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'IMAGE_OTHER',
]);

function isExtendedFilter(reason: unknown): reason is string {
  return typeof reason === 'string' && reason.startsWith(EXTENDED_PREFIX);
}

// Compatible endpoints can return finish reasons outside the client's union.
export function contentFilterRefusal(
  finishReason: unknown,
  recognizeExtended: boolean,
): string | undefined {
  if (finishReason === 'content_filter') return CONTENT_FILTER_REFUSAL_MESSAGE;
  if (!recognizeExtended || !isExtendedFilter(finishReason)) return undefined;

  const code = finishReason.slice(EXTENDED_PREFIX.length).trim();
  return BLOCK_CODES.has(code)
    ? `Response withheld by the provider's content filter (${code}).`
    : CONTENT_FILTER_REFUSAL_MESSAGE;
}

// Raw events and provider data expose every choice, even when only one drives output.
export function redactContentFilterReasons<
  T extends ChatCompletion | ChatCompletionChunk,
>(response: T): T {
  if (
    !response.choices?.some((choice) => isExtendedFilter(choice.finish_reason))
  ) {
    return response;
  }
  return {
    ...response,
    choices: response.choices.map((choice) =>
      isExtendedFilter(choice.finish_reason)
        ? { ...choice, finish_reason: 'content_filter' }
        : choice,
    ),
  };
}
