import {
  UserMessageItem,
  AssistantMessageItem,
  SystemMessageItem,
  HostedToolCallItem,
  FunctionCallItem,
  ToolSearchCallItem,
  ToolSearchOutputItem,
  ComputerUseCallItem,
  ShellCallItem,
  FunctionCallResultItem,
  ComputerCallResultItem,
  ShellCallResultItem,
  ApplyPatchCallItem,
  ApplyPatchCallResultItem,
  ReasoningItem,
  ProviderItem,
  CompactionItem,
  UnknownItem,
  ProgramCallItem,
  ProgramCallResultItem,
} from './protocol';

/**
 * Context that is being passed around as part of the session is unknown
 */
export type UnknownContext = unknown;

/**
 * Agent is expected to output text
 */
export type TextOutput = 'text';

/**
 * Agent output items
 */
export type AgentOutputItem =
  | UserMessageItem
  | AssistantMessageItem
  | SystemMessageItem
  | ToolSearchCallItem
  | ToolSearchOutputItem
  | HostedToolCallItem
  | ProgramCallItem
  | ProgramCallResultItem
  | FunctionCallItem
  | ComputerUseCallItem
  | ShellCallItem
  | ApplyPatchCallItem
  | FunctionCallResultItem
  | ComputerCallResultItem
  | ShellCallResultItem
  | ApplyPatchCallResultItem
  | ReasoningItem
  | ProviderItem
  | CompactionItem
  | UnknownItem;

/**
 * Agent input
 */
export type AgentInputItem =
  | UserMessageItem
  | AssistantMessageItem
  | SystemMessageItem
  | ToolSearchCallItem
  | ToolSearchOutputItem
  | HostedToolCallItem
  | ProgramCallItem
  | ProgramCallResultItem
  | FunctionCallItem
  | ComputerUseCallItem
  | ShellCallItem
  | ApplyPatchCallItem
  | FunctionCallResultItem
  | ComputerCallResultItem
  | ShellCallResultItem
  | ApplyPatchCallResultItem
  | ReasoningItem
  | ProviderItem
  | CompactionItem
  | UnknownItem;
