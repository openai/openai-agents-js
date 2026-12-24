import { UserError } from '../../errors';
import { Agent, type AgentOutputType } from '../../agent';
import { isHandoff } from '../../handoff';
import { collectHandoffRoutes } from '../../runStateIdentity';
import type { SandboxAgent } from '../agent';
import { SANDBOX_AGENT_BRAND } from '../brand';

type SandboxConcurrencyGuard = {
  activeRuns: number;
};

const sandboxConcurrencyGuards = new WeakMap<object, SandboxConcurrencyGuard>();
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

export function allocateAgentKeys<TContext>(
  startingAgent: Agent<TContext, AgentOutputType>,
): Map<number, string> {
  const keys = new Map<number, string>();
  const counts = new Map<string, number>();
  const usedKeys = new Set<string>();
  for (const [agent, key] of collectReachableAgents(startingAgent)) {
    keys.set(getObjectId(agent), allocateUniqueAgentKey(key, counts, usedKeys));
  }
  return keys;
}

export function indexAgentsByKey<TContext>(
  startingAgent: Agent<TContext, AgentOutputType>,
  keys: ReadonlyMap<number, string>,
): Map<string, Agent<TContext, AgentOutputType>> {
  return new Map(
    collectReachableAgents(startingAgent).flatMap(([agent]) => {
      const key = keys.get(getObjectId(agent));
      return key ? [[key, agent]] : [];
    }),
  );
}

function collectReachableAgents<TContext>(
  startingAgent: Agent<TContext, AgentOutputType>,
): [Agent<TContext, AgentOutputType>, string][] {
  const agents: [Agent<TContext, AgentOutputType>, string][] = [];
  const queue: Agent<TContext, AgentOutputType>[] = [startingAgent];
  const visited = new Set<Agent<TContext, AgentOutputType>>();
  let hasTargets = false;

  while (queue.length > 0) {
    const agent = queue.shift()!;
    if (visited.has(agent)) {
      continue;
    }
    visited.add(agent);
    agents.push([agent, agent.name]);

    for (const handoff of agent.handoffs) {
      if (isHandoff(handoff)) {
        if (handoff.targetAgents?.length) hasTargets = true;
        queue.push(handoff.agent);
      } else queue.push(handoff);
    }
  }

  // Reserve existing keys first. A declared worker can be reached in a
  // different order on resume, so bind its workspace to its handoff path.
  if (hasTargets) {
    for (const { agent, path, deferred } of collectHandoffRoutes(
      startingAgent,
    )) {
      if (visited.has(agent) || !isSandboxAgent(agent)) continue;
      // A tie anywhere on the route can change which workspace is selected.
      if (deferred) {
        throw new UserError(
          'Declared sandbox handoff destinations need distinct routes.',
        );
      }
      agents.push([agent, path]);
    }
  }
  return agents;
}

function allocateUniqueAgentKey(
  agentName: string,
  counts: Map<string, number>,
  usedKeys: Set<string>,
): string {
  while (true) {
    const count = counts.get(agentName) ?? 0;
    counts.set(agentName, count + 1);
    const candidate = count === 0 ? agentName : `${agentName}_${count + 1}`;
    if (!usedKeys.has(candidate)) {
      usedKeys.add(candidate);
      return candidate;
    }
  }
}

export function acquireSandboxAgent<TContext>(
  agent: SandboxAgent<TContext, AgentOutputType>,
): number {
  const agentId = getObjectId(agent);
  const guard = sandboxConcurrencyGuards.get(agent) ?? { activeRuns: 0 };
  sandboxConcurrencyGuards.set(agent, guard);
  if (guard.activeRuns > 0) {
    throw new Error(
      `SandboxAgent '${agent.name}' cannot be reused concurrently across runs`,
    );
  }

  guard.activeRuns += 1;
  return agentId;
}

export function releaseSandboxAgents<TContext>(
  agents: Iterable<SandboxAgent<TContext, AgentOutputType>>,
): void {
  for (const agent of agents) {
    const guard = sandboxConcurrencyGuards.get(agent);
    if (guard) {
      guard.activeRuns = Math.max(0, guard.activeRuns - 1);
    }
  }
}

export function isSandboxAgent<TContext>(
  agent: Agent<TContext, AgentOutputType>,
): agent is SandboxAgent<TContext, AgentOutputType> {
  const branded =
    Object.prototype.hasOwnProperty.call(agent, SANDBOX_AGENT_BRAND) &&
    (agent as unknown as Record<symbol, unknown>)[SANDBOX_AGENT_BRAND] === true;
  // Sandbox concurrency and session ownership are local to one SDK instance.
  if (branded && !(agent instanceof Agent)) {
    throw new UserError(
      'Use the same SDK module for the Runner and SandboxAgent.',
    );
  }
  return branded;
}

export function getObjectId(value: object): number {
  const existing = objectIds.get(value);
  if (existing) {
    return existing;
  }

  const assigned = nextObjectId++;
  objectIds.set(value, assigned);
  return assigned;
}
