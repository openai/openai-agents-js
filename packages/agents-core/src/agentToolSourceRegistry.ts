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

// Internal registry that links Agent.asTool() function tools back to their source
// Agent instances so RunState reconstruction can traverse nested agent-tools
// without storing hidden metadata on the tool object itself.
const agentToolSourceRegistry = new WeakMap<
  FunctionTool<any, any, any>,
  Agent<any, any>
>();

type ChildState = RunState<any, any>;
type AgentToolHandoffConfig = {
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
  ) => Promise<ChildState>;
};

// toolNamespace clones the tool but retains its invocation closure.
const agentToolHandoffConfig = new WeakMap<
  FunctionTool<any, any, any>['invoke'],
  AgentToolHandoffConfig
>();

export function registerAgentToolSourceAgent(
  tool: FunctionTool<any, any, any>,
  agent: Agent<any, any>,
  config: AgentToolHandoffConfig,
): void {
  agentToolSourceRegistry.set(tool, agent);
  agentToolHandoffConfig.set(tool.invoke, config);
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

export function getAgentToolSourceAgent(
  tool: Tool<any>,
): Agent<any, any> | undefined {
  if (tool.type !== 'function') {
    return undefined;
  }
  return agentToolSourceRegistry.get(tool);
}

export function getAgentToolHandoffConfig(tool: Tool<any>) {
  return tool.type === 'function'
    ? agentToolHandoffConfig.get(tool.invoke)
    : undefined;
}
