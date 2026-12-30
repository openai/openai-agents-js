import { HandoffInputData } from '../handoff';
import {
  RunHandoffCallItem,
  RunHandoffOutputItem,
  RunInputItem,
  RunMessageOutputItem,
  RunItem,
  RunReasoningItem,
  RunProviderItem,
  RunToolApprovalItem,
  RunToolCallItem,
  RunToolCallOutputItem,
  RunToolSearchCallItem,
  RunToolSearchOutputItem,
} from '../items';
import { AgentInputItem } from '../types';

const TIMING_TYPES = new Set([
  'reasoning_deadline',
  'current_time_reminder',
  'clock_call',
  'clock_call_output',
]);

const TOOL_TYPES = new Set([
  'function_call',
  'function_call_result',
  'tool_search_call',
  'tool_search_output',
  'computer_call',
  'computer_call_result',
  'shell_call',
  'shell_call_output',
  'apply_patch_call',
  'apply_patch_call_output',
  'program',
  'program_output',
  'hosted_tool_call',
  'reasoning',
  ...TIMING_TYPES,
]);

/**
 * Filters out tool-related history and run items before a handoff.
 *
 * @param handoffInputData The collected handoff input to sanitize.
 * @returns Handoff input without tool calls, tool outputs, or tool search items.
 */
export function removeAllTools(
  handoffInputData: HandoffInputData,
): HandoffInputData {
  const { inputHistory, preHandoffItems, newItems, runContext } =
    handoffInputData;

  const filteredHistory = Array.isArray(inputHistory)
    ? removeToolTypesFromInput(inputHistory)
    : inputHistory;

  const filteredPreHandoffItems = removeToolsFromItems(preHandoffItems);
  const filteredNewItems = removeToolsFromItems(newItems);

  return {
    inputHistory: filteredHistory,
    preHandoffItems: filteredPreHandoffItems,
    newItems: filteredNewItems,
    runContext,
  };
}

// Keep the original identity for already saved or streamed messages.
// The provider ID must not be serialized with the replacement message.
const filteredMessageSources = new WeakMap<RunItem, RunMessageOutputItem>();

/** @internal Match a filtered reply against the items observed before a handoff. */
export function resolveHandoffItem(
  item: RunItem,
  originals: ReadonlySet<RunItem>,
) {
  const source = filteredMessageSources.get(item);
  return source && originals.has(source) ? source : item;
}

function removeToolsFromItems(items: RunItem[]): RunItem[] {
  return items
    .map((item, index) => {
      if (
        item instanceof RunMessageOutputItem &&
        item.rawItem.id &&
        items[index - 1] instanceof RunReasoningItem
      ) {
        const { id: _id, ...message } = item.rawItem;
        const replay = new RunMessageOutputItem(message, item.agent);
        filteredMessageSources.set(replay, item);
        return replay;
      }
      return item;
    })
    .filter(
      (item) =>
        !(item instanceof RunHandoffCallItem) &&
        !(item instanceof RunHandoffOutputItem) &&
        !(item instanceof RunToolSearchCallItem) &&
        !(item instanceof RunToolSearchOutputItem) &&
        !(item instanceof RunToolCallItem) &&
        !(item instanceof RunToolCallOutputItem) &&
        !(item instanceof RunReasoningItem) &&
        !(
          (item instanceof RunProviderItem || item instanceof RunInputItem) &&
          TIMING_TYPES.has(item.rawItem.type ?? '')
        ) &&
        !(item instanceof RunToolApprovalItem),
    );
}

function removeToolTypesFromInput(items: AgentInputItem[]): AgentInputItem[] {
  // A stored assistant message can require its preceding reasoning item.
  // Replay its content as a fresh message when we remove that reasoning.
  return items
    .map((item, index) => {
      if (
        items[index - 1]?.type === 'reasoning' &&
        'role' in item &&
        item.role === 'assistant' &&
        item.id
      ) {
        const { id: _id, ...message } = item;
        return message;
      }
      return item;
    })
    .filter((item) => !TOOL_TYPES.has(item.type ?? ''));
}
