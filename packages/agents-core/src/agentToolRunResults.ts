import type { RunToolApprovalItem } from './items';
import type { Agent } from './agent';
import type { RunResult, StreamedRunResult } from './result';
import type { ComputerScope, ToolCallDetails } from './tool';

type AnyAgentRunResult =
  RunResult<any, Agent<any, any>> | StreamedRunResult<any, Agent<any, any>>;

// A retry may reuse the model call object. The invocation details are fresh
// and their descriptors survive the timeout and input preparation wrappers.
const agentToolRun = Symbol('agentToolRun');

export type AgentToolRun = {
  result?: AnyAgentRunResult;
  /** @internal */
  resume?: () => ComputerScope | undefined;
  /** @internal */
  interrupted?: ComputerScope;
  closed: boolean;
};

// Keep the parent's pending requests private to this invocation, including
// through the tool wrappers that copy the details descriptor.
const parentRequests = new WeakMap<
  AgentToolRun,
  readonly RunToolApprovalItem[]
>();

export function getParentRequests(details: ToolCallDetails) {
  const run = getAgentToolRun(details);
  return run && parentRequests.get(run);
}

export function bindAgentToolRun(
  details: ToolCallDetails,
  requests?: readonly RunToolApprovalItem[],
): AgentToolRun {
  const run: AgentToolRun = { closed: false };
  if (requests) parentRequests.set(run, requests);
  Object.defineProperty(details, agentToolRun, { value: run });
  return run;
}

export function getAgentToolRun(details?: ToolCallDetails) {
  return (
    details as (ToolCallDetails & { [agentToolRun]?: AgentToolRun }) | undefined
  )?.[agentToolRun];
}

// Keep any interrupted scope until the parent's finally can dispose it.
export function closeAgentToolRun(run: AgentToolRun | undefined) {
  if (!run) return;
  parentRequests.delete(run);
  run.closed = true;
  run.result = undefined;
  run.resume = undefined;
}

export function saveAgentToolRunResult(
  details: ToolCallDetails | undefined,
  result: AnyAgentRunResult,
): void {
  const run = getAgentToolRun(details);
  if (run && !run.closed) run.result = result;
}
