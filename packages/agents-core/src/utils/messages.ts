import { isProviderRecord } from '../runner/providerRecords';
import { ResponseOutputItem } from '../types';
import { ModelResponse } from '../model';
import type { AssistantMessageItem } from '../types/protocol';

function getAssistantMessage(
  outputMessage: ResponseOutputItem,
): AssistantMessageItem | null {
  if (outputMessage.type !== 'message') {
    return null;
  }

  if (!('role' in outputMessage) || outputMessage.role !== 'assistant') {
    return null;
  }

  return outputMessage as AssistantMessageItem;
}

/**
 * Get the last text from the output message.
 * @param outputMessage
 * @returns
 */
export function getLastTextFromOutputMessage(
  outputMessage: ResponseOutputItem,
): string | undefined {
  const assistantMessage = getAssistantMessage(outputMessage);
  if (!assistantMessage) {
    return undefined;
  }

  const lastItem =
    assistantMessage.content[assistantMessage.content.length - 1];
  if (lastItem.type !== 'output_text') {
    return undefined;
  }

  return lastItem.text;
}

/**
 * Get all text from the output message.
 * @param outputMessage
 * @returns
 */
export function getTextFromOutputMessage(
  outputMessage: ResponseOutputItem,
): string | undefined {
  const assistantMessage = getAssistantMessage(outputMessage);
  if (!assistantMessage) {
    return undefined;
  }

  let sawText = false;
  const text = assistantMessage.content.reduce((acc, item) => {
    if (item.type !== 'output_text') {
      return acc;
    }

    sawText = true;
    return acc + item.text;
  }, '');

  return sawText ? text : undefined;
}

/**
 * Get all refusal text from the output message.
 * @param outputMessage
 * @returns
 */
export function getRefusalFromOutputMessage(
  outputMessage: ResponseOutputItem,
): string | undefined {
  const assistantMessage = getAssistantMessage(outputMessage);
  if (!assistantMessage) {
    return undefined;
  }

  let sawRefusal = false;
  const refusal = assistantMessage.content.reduce((acc, item) => {
    if (item.type !== 'refusal') {
      return acc;
    }

    sawRefusal = true;
    return acc + item.refusal;
  }, '');

  return sawRefusal ? refusal : undefined;
}

/**
 * Get the final text from the model response.
 */
export function getOutputText(
  response: ModelResponse,
  options?: { excludeCommentary?: boolean },
) {
  const items = response.output.filter(
    (item) =>
      !isProviderRecord(item) &&
      (!options?.excludeCommentary ||
        getAssistantMessage(item)?.phase !== 'commentary'),
  );
  if (items.length === 0) {
    return '';
  }

  const isSegmentedAssistantResponse =
    items.some(
      (item) =>
        item.type === 'reasoning' ||
        item.type === 'tool_search_call' ||
        item.type === 'tool_search_output',
    ) &&
    items.every(
      (item) =>
        item.type === 'message' ||
        item.type === 'reasoning' ||
        item.type === 'tool_search_call' ||
        item.type === 'tool_search_output',
    );
  if (!isSegmentedAssistantResponse) {
    return getTextFromOutputMessage(items[items.length - 1]) ?? '';
  }

  return items.map((item) => getTextFromOutputMessage(item) ?? '').join('');
}
