import { Agent } from './agent';
import { getAgentToolSource } from './agentToolSourceRegistry';
import { getStaticHandoffEnablement } from './handoff';
import type { Tool } from './tool';
import { getFunctionToolStateKey } from './toolIdentity';

export type AgentIdentityMap = {
  byIdentity: Map<string, Agent<any, any>>;
  byAgent: Map<Agent<any, any>, string>;
  ambiguousCopyNames: Set<string>;
  relativeApprovalOwners: Set<string>;
  ambiguousApprovalOwners: Set<Agent<any, any>>;
};

type TraversedAgent = {
  agent: Agent<any, any>;
  index: number;
  deferred: boolean;
};

export function buildAgentIdentityMap(
  initialAgent: Agent<any, any>,
): AgentIdentityMap {
  const identities: AgentIdentityMap = {
    byIdentity: new Map(),
    byAgent: new Map(),
    ambiguousCopyNames: new Set(),
    relativeApprovalOwners: new Set(),
    ambiguousApprovalOwners: new Set(),
  };
  // Reserve released identities before considering namespaced copies. Even a
  // literal name like "Booking#2" must not renumber a previously reachable agent.
  const original = collectAgentGraph(initialAgent, false);
  const graph = original.copies.size
    ? collectAgentGraph(initialAgent, true)
    : undefined;
  assignAgentIdentities(
    original.agents,
    identities,
    initialAgent,
    graph?.copies,
  );
  if (graph) {
    // Canonicalize every level of the path, including handoffs above a
    // completed agent tool whose only remaining state is a saved grant.
    assignAgentIdentities(
      graph.agents.filter(({ agent }) => !identities.byAgent.has(agent)),
      identities,
    );
  }
  return identities;
}

function assignAgentIdentities(
  agents: TraversedAgent[],
  {
    byIdentity,
    byAgent,
    ambiguousCopyNames,
    relativeApprovalOwners,
    ambiguousApprovalOwners,
  }: AgentIdentityMap,
  legacyRoot?: Agent<any, any>,
  copies?: ReadonlySet<Agent<any, any>>,
) {
  const groups = new Map<string, TraversedAgent[]>();
  const literalNames = new Set<string>();

  for (const entry of agents) {
    literalNames.add(entry.agent.name);
    const group = groups.get(entry.agent.name) ?? [];
    group.push(entry);
    groups.set(entry.agent.name, group);
  }

  for (const [agentName, group] of groups) {
    // Only the released graph uses signatures, which can contain mutable model state.
    const sortedGroup =
      !legacyRoot || group.length === 1
        ? group
        : [...group].sort((left, right) => {
            if (left.agent === legacyRoot) return -1;
            if (right.agent === legacyRoot) return 1;

            const leftSignature = getAgentIdentitySignature(left.agent);
            const rightSignature = getAgentIdentitySignature(right.agent);
            if (leftSignature !== rightSignature) {
              return leftSignature < rightSignature ? -1 : 1;
            }
            return left.index - right.index;
          });

    const unstable =
      legacyRoot &&
      group.filter(({ agent }) => agent !== legacyRoot).length > 1;
    // A plain registration reserves a released ID for a copied source.
    // Rebuilding the graph can reorder even unequal signatures. Require
    // route evidence for every peer that could have held the same ID.
    const mixed =
      unstable &&
      group.some(({ agent }) => agent !== legacyRoot && copies?.has(agent));
    // Once the unique routes are exhausted, remaining namesakes have no
    // stable ordering. Their ordinals cannot identify an approval owner.
    const ambiguous = group.filter((entry) => entry.deferred).length > 1;
    let nextSuffix = 0;
    for (const { agent, deferred } of sortedGroup) {
      let identity: string;
      do {
        identity =
          nextSuffix === 0 ? agentName : `${agentName}#${nextSuffix + 1}`;
        nextSuffix += 1;
      } while (
        byIdentity.has(identity) ||
        (identity !== agent.name && literalNames.has(identity))
      );

      // Only newly reachable agents could have lost their identity in an
      // older parent checkpoint. Leave existing duplicate names alone.
      if (!legacyRoot && identity !== agentName)
        ambiguousCopyNames.add(agentName);
      if (unstable && agent !== legacyRoot) {
        relativeApprovalOwners.add(identity);
        if (mixed) ambiguousApprovalOwners.add(agent);
      }
      if (ambiguous && deferred) ambiguousApprovalOwners.add(agent);
      byIdentity.set(identity, agent);
      byAgent.set(agent, identity);
    }
  }
}

function collectAgentGraph(
  initialAgent: Agent<any, any>,
  includeCopies: boolean,
) {
  const agents: TraversedAgent[] = [];
  const visitedAgents = new Set<Agent<any, any>>();
  const queue = [initialAgent];
  const deferred: Agent<any, any>[] = [];
  const copies = new Set<Agent<any, any>>();
  let deferredPath = false;

  function visitOriginalChildren(
    agent: Agent<any, any>,
    visit: (child: Agent<any, any>) => void,
  ) {
    for (const handoff of agent.handoffs) {
      const target = handoff instanceof Agent ? handoff : handoff.agent;
      if (target) visit(target);
    }
    for (const tool of agent.tools) {
      const source = getAgentToolSource(tool);
      if (!source) continue;
      if (source.tool === tool) visit(source.agent);
      else copies.add(source.agent);
    }
  }

  while (queue.length || deferred.length) {
    if (!queue.length) deferredPath = true;
    const currentAgent = queue.shift() ?? deferred.shift()!;
    if (visitedAgents.has(currentAgent)) continue;
    visitedAgents.add(currentAgent);
    agents.push({
      agent: currentAgent,
      index: agents.length,
      deferred: deferredPath,
    });

    if (includeCopies) {
      enqueueGraphChildren(currentAgent, queue, deferred, copies);
      continue;
    }
    visitOriginalChildren(currentAgent, (child) => queue.push(child));
  }
  // A copied tool may delegate again. Its descendants can also have
  // released IDs through a plain alias. The set terminates cycles.
  if (includeCopies) {
    for (const agent of copies)
      visitOriginalChildren(agent, (child) => copies.add(child));
  }
  return { agents, copies };
}

// A shared alias can tie two destinations on their first edge. Order each
// destination by all its registrations without evaluating enablement callbacks.
function enqueueGraphChildren(
  parent: Agent<any, any>,
  queue: Agent<any, any>[],
  deferred: Agent<any, any>[],
  copies: Set<Agent<any, any>>,
) {
  const routes = new Map<Agent<any, any>, string[]>();
  function add(
    target: Agent<any, any>,
    kind: 'handoff' | 'tool',
    key: string | undefined,
    disabled: boolean,
  ) {
    const keys = routes.get(target) ?? [];
    keys.push(JSON.stringify([disabled, kind, key]));
    routes.set(target, keys);
  }

  for (const entry of parent.handoffs) {
    const target = entry instanceof Agent ? entry : entry.agent;
    if (!target) continue;
    add(
      target,
      'handoff',
      entry instanceof Agent ? undefined : entry.toolName,
      !(entry instanceof Agent) && getStaticHandoffEnablement(entry) === false,
    );
  }
  for (const tool of parent.tools) {
    if (tool.type !== 'function') continue;
    const source = getAgentToolSource(tool);
    if (!source) continue;
    if (source.tool !== tool) copies.add(source.agent);
    add(
      source.agent,
      'tool',
      getFunctionToolStateKey(tool),
      source.config.disabledPredicate === tool.isEnabled,
    );
  }
  const children = Array.from(routes, ([agent, keys]) => ({
    agent,
    key: JSON.stringify([agent.name, keys.sort()]),
  })).sort((a, b) => (a.key === b.key ? 0 : a.key < b.key ? -1 : 1));
  // An indistinguishable alias must not take precedence over a unique path
  // through another parent, even if that path takes more hops.
  for (const [index, child] of children.entries()) {
    const tied =
      children[index - 1]?.key === child.key ||
      children[index + 1]?.key === child.key;
    (tied ? deferred : queue).push(child.agent);
  }
}

function getAgentIdentitySignature(agent: Agent<any, any>): string {
  const sandboxAgent = agent as Agent<any, any> & {
    defaultManifest?: unknown;
    baseInstructions?: unknown;
    capabilities?: unknown[];
    runAs?: unknown;
  };
  return stableStringify({
    type: agent.constructor?.name,
    name: agent.name,
    handoffDescription: agent.handoffDescription,
    instructions: summarizeIdentityValue(agent.instructions),
    prompt: summarizeIdentityValue(agent.prompt),
    model: summarizeIdentityValue(agent.model),
    modelSettings: summarizeIdentityValue(agent.modelSettings),
    tools: agent.tools.map(summarizeToolIdentity),
    handoffs: agent.handoffs.map((entry) =>
      entry instanceof Agent
        ? { type: 'agent', name: entry.name }
        : {
            type: 'handoff',
            toolName: entry.toolName,
            agentName: entry.agentName,
            targetName: entry.agent?.name,
          },
    ),
    mcpServers: agent.mcpServers.map(summarizeIdentityValue),
    mcpConfig: summarizeIdentityValue(agent.mcpConfig),
    inputGuardrails: agent.inputGuardrails.map(summarizeIdentityValue),
    outputGuardrails: agent.outputGuardrails.map(summarizeIdentityValue),
    outputType: summarizeIdentityValue(agent.outputType),
    toolUseBehavior: summarizeIdentityValue(agent.toolUseBehavior),
    resetToolChoice: agent.resetToolChoice,
    defaultManifest: summarizeIdentityValue(sandboxAgent.defaultManifest),
    baseInstructions: summarizeIdentityValue(sandboxAgent.baseInstructions),
    capabilities: sandboxAgent.capabilities?.map(summarizeIdentityValue),
    runAs: summarizeIdentityValue(sandboxAgent.runAs),
  });
}

function summarizeToolIdentity(tool: Tool<any>): unknown {
  return {
    type: tool.type,
    name: (tool as { name?: unknown }).name,
    namespace: (tool as { namespace?: unknown }).namespace,
    strict: (tool as { strict?: unknown }).strict,
    parameters: summarizeIdentityValue(
      (tool as { parameters?: unknown }).parameters,
    ),
  };
}

function summarizeIdentityValue(value: unknown): unknown {
  return normalizeForIdentity(value, new WeakSet(), 0);
}

function normalizeForIdentity(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (value === null || typeof value === 'undefined') return value;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'function') {
    return `[function:${value.name || 'anonymous'}]`;
  }
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[circular]';
  if (depth >= 4) return `[${value.constructor?.name ?? 'Object'}]`;

  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForIdentity(item, seen, depth + 1));
  }
  if (value instanceof Map) {
    return [...value.entries()]
      .map(([key, entryValue]) => [
        normalizeForIdentity(key, seen, depth + 1),
        normalizeForIdentity(entryValue, seen, depth + 1),
      ])
      .sort((left, right) =>
        stableStringify(left).localeCompare(stableStringify(right)),
      );
  }
  if (value instanceof Set) {
    return [...value.values()]
      .map((entry) => normalizeForIdentity(entry, seen, depth + 1))
      .sort((left, right) =>
        stableStringify(left).localeCompare(stableStringify(right)),
      );
  }

  const record = value as Record<string, unknown>;
  const normalized: Record<string, unknown> = {
    constructor: value.constructor?.name,
  };
  for (const key of Object.keys(record).sort()) {
    normalized[key] = normalizeForIdentity(record[key], seen, depth + 1);
  }
  return normalized;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, currentValue) => {
    if (
      !currentValue ||
      typeof currentValue !== 'object' ||
      Array.isArray(currentValue)
    ) {
      return currentValue;
    }
    return Object.fromEntries(
      Object.entries(currentValue as Record<string, unknown>).sort(
        ([left], [right]) => left.localeCompare(right),
      ),
    );
  });
}
