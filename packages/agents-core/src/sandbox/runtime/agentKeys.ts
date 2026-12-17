import type { Agent, AgentOutputType } from '../../agent';
import { Handoff } from '../../handoff';
import {
  checkpointIdentities,
  isMemoryWorker,
  routeSource,
} from '../../runStateIdentity';
import type { SandboxAgent } from '../agent';
import { SANDBOX_AGENT_BRAND } from '../brand';

// Internal handoff between sandbox preparation and the scheduled invocation.
export const rebindSandboxAgent = Symbol('rebindSandboxAgent');
export const endSandboxPreparation = Symbol('endSandboxPreparation');

type SandboxConcurrencyGuard = {
  activeRuns: number;
};

const sandboxConcurrencyGuards = new WeakMap<object, SandboxConcurrencyGuard>();
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

export function allocateAgentKeys<TContext>(
  startingAgent: Agent<TContext, AgentOutputType>,
  inheritedMemoryRoutes?: Agent<any, any>,
): Map<number, string> {
  const keys = new Map<number, string>();
  const counts = new Map<string, number>();
  const usedKeys = new Set<string>();
  const reachable = collectReachableAgents(startingAgent);
  // Reserve every routed owner before assigning ordinals. Even a locally
  // unique name such as worker_2 can collide with an unrelated worker.
  if (
    inheritedMemoryRoutes ||
    reachable.some(
      (agent) =>
        isMemoryWorker(agent, startingAgent) || agent.tools.some(routeSource),
    )
  ) {
    const identities = checkpointIdentities(
      startingAgent,
      inheritedMemoryRoutes,
    );
    // Tool-only ancestors share the checkpoint namespace even though
    // their workspaces belong to separate child runs.
    for (const [agent, key] of identities.byAgent) {
      if (!identities.memoryOwners?.has(agent)) continue;
      keys.set(getObjectId(agent), key);
      usedKeys.add(key);
    }
  }
  for (const agent of reachable) {
    const id = getObjectId(agent);
    if (!keys.has(id)) {
      keys.set(id, allocateUniqueAgentKey(agent.name, counts, usedKeys));
    }
  }
  return keys;
}

export function indexAgentsByKey<TContext>(
  startingAgent: Agent<TContext, AgentOutputType>,
  keys: ReadonlyMap<number, string>,
): Map<string, Agent<TContext, AgentOutputType>> {
  return new Map(
    collectReachableAgents(startingAgent).flatMap((agent) => {
      const key = keys.get(getObjectId(agent));
      return key ? [[key, agent]] : [];
    }),
  );
}

function collectReachableAgents<TContext>(
  startingAgent: Agent<TContext, AgentOutputType>,
): Agent<TContext, AgentOutputType>[] {
  const agents: Agent<TContext, AgentOutputType>[] = [];
  const queue: Agent<TContext, AgentOutputType>[] = [startingAgent];
  const visited = new Set<Agent<TContext, AgentOutputType>>();

  while (queue.length > 0) {
    const agent = queue.shift()!;
    if (visited.has(agent)) {
      continue;
    }
    visited.add(agent);
    agents.push(agent);

    for (const handoff of agent.handoffs) {
      queue.push(
        handoff instanceof Handoff
          ? (handoff.agent as Agent<TContext, AgentOutputType>)
          : (handoff as Agent<TContext, AgentOutputType>),
      );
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
  return (
    Object.prototype.hasOwnProperty.call(agent, SANDBOX_AGENT_BRAND) &&
    (agent as unknown as Record<symbol, unknown>)[SANDBOX_AGENT_BRAND] === true
  );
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
