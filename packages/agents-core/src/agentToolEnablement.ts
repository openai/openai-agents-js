import type { Agent } from './agent';
import { getPublicAgent } from './agentToolConfiguration';
import { applyMcpToolApprovalPolicy } from './mcp';
import type { RunContext } from './runContext';
import { checkCancellation } from './runner/cooperativeCancellation';
import type { Tool, ToolEnabledFunction } from './tool';

/** @internal Apply the same enablement and approval policy to a scoped list of configured tools. */
export async function getEnabledAgentTools<TContext>(
  agent: Agent<TContext, any>,
  runContext: RunContext<TContext>,
  tools: Tool<TContext>[],
): Promise<Tool<TContext>[]> {
  const enabledTools: Tool<TContext>[] = [];

  for (const candidate of [...tools]) {
    checkCancellation(runContext);
    if (candidate.type === 'function') {
      const maybeIsEnabled = (
        candidate as { isEnabled?: ToolEnabledFunction<TContext> | boolean }
      ).isEnabled;

      const enabled =
        typeof maybeIsEnabled === 'function'
          ? await Reflect.apply(maybeIsEnabled, candidate, [
              runContext,
              getPublicAgent(agent),
            ])
          : typeof maybeIsEnabled === 'boolean'
            ? maybeIsEnabled
            : true;
      if (!enabled) {
        continue;
      }
    }
    checkCancellation(runContext);
    enabledTools.push(
      candidate.type === 'function'
        ? await applyMcpToolApprovalPolicy(candidate, agent)
        : candidate,
    );
  }

  return enabledTools;
}
