import type { RunToolApprovalItem } from './items';
import type { Agent } from './agent';
import type {
  FunctionTool,
  FunctionToolPreparedInput,
  Tool,
  ToolCallDetails,
} from './tool';
import type { RunContext } from './runContext';
import type { RunState } from './runState';
import type { ToolRunFunction } from './runner/types';

type ChildState = RunState<any, any>;
type AgentToolHandoffConfig = {
  disabledPredicate?: FunctionTool<any>['isEnabled'];
  checksHandoffs: () => boolean;
  resumeContext: (
    context: RunContext<any>,
    input: unknown,
  ) => {
    contextOverride?: RunContext<any>;
    contextStrategy?: 'merge' | 'replace';
  };
  restore: (
    serialized: string,
    context: RunContext<any>,
    input: unknown,
    parentRequests: readonly RunToolApprovalItem[],
  ) => Promise<ChildState>;
};

// toolNamespace clones the tool but retains its invocation closure.
const agentToolSources = new WeakMap<
  FunctionTool<any, any, any>['invoke'],
  {
    tool: FunctionTool<any, any, any>;
    agent: Agent<any, any>;
    config: AgentToolHandoffConfig;
  }
>();

export function registerAgentToolSourceAgent(
  tool: FunctionTool<any, any, any>,
  agent: Agent<any, any>,
  config: AgentToolHandoffConfig,
): void {
  agentToolSources.set(tool.invoke, { tool, agent, config });
}

// Only the bound invocation can consume the state whose enabled tools we checked.
export const preparedAgentToolResumes = new WeakMap<
  ToolRunFunction<any>,
  {
    serialized: string;
    state: ChildState;
    input?: FunctionToolPreparedInput;
  }
>();

export const preparedAgentToolState = Symbol('preparedAgentToolState');

export function getPreparedAgentToolState(details: ToolCallDetails) {
  return (
    details as ToolCallDetails & { [preparedAgentToolState]?: ChildState }
  )[preparedAgentToolState];
}

export function getAgentToolSource(tool: Tool<any>) {
  return tool.type === 'function'
    ? agentToolSources.get(tool.invoke)
    : undefined;
}

export function getAgentToolSourceAgent(tool: Tool<any>) {
  return getAgentToolSource(tool)?.agent;
}

export function getAgentToolHandoffConfig(tool: Tool<any>) {
  return getAgentToolSource(tool)?.config;
}
