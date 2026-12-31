import { getRunStateParameters } from './utils/tools';
import { catalogOf } from './skills/catalog';
import { Agent, configuredModelSettings } from './agent';
import { getGraphSource } from './agentToolSourceRegistry';
import {
  getDeclaredHandoffTargets,
  getHandoff,
  isHandoff,
  type Handoff,
} from './handoff';
import type { Tool } from './tool';
import { getFunctionToolStateKey } from './toolIdentity';

export type AgentIdentityMap = {
  byIdentity: Map<string, Agent<any, any>>;
  byAgent: Map<Agent<any, any>, string>;
  ambiguousCopyNames: Set<string>;
  relativeApprovalOwners: Set<string>;
  // Proof is required for a saved ID even when route binding swaps its live agent.
  unresolvedApprovalIds: Set<string>;
};

type AgentRoute = {
  agent: Agent<any, any>;
  path: string;
};

type TraversedAgent = AgentRoute & {
  index: number;
  deferred: boolean;
};

// Existing snapshots used module-local agent and tool identity. Opt in to
// cross-module traversal only when a reachable catalog requires a binding.
export function graphHasSkills(root: Agent<any, any>): boolean {
  const reachable = new Set([root]);
  for (const agent of reachable) {
    if (catalogOf(agent)) return true;
    for (const entry of agent.handoffs) {
      if (isHandoff(entry)) {
        if (entry.agent) reachable.add(entry.agent);
        for (const target of entry.targetAgents ?? []) reachable.add(target);
      } else reachable.add(entry);
    }
    for (const tool of agent.tools) {
      const source = getGraphSource(tool, true);
      if (source) reachable.add(source.agent);
    }
  }
  return false;
}

function directAgent(
  entry: Agent<any, any> | Handoff<any, any>,
  skills: boolean,
): entry is Agent<any, any> {
  return skills ? !isHandoff(entry) : entry instanceof Agent;
}

export function buildAgentIdentityMap(
  initialAgent: Agent<any, any>,
): AgentIdentityMap {
  const skills = graphHasSkills(initialAgent);
  const identities: AgentIdentityMap = {
    byIdentity: new Map(),
    byAgent: new Map(),
    ambiguousCopyNames: new Set(),
    relativeApprovalOwners: new Set(),
    unresolvedApprovalIds: new Set(),
  };
  // Reserve released identities before considering namespaced copies. Even a
  // literal name like "Booking#2" must not renumber a previously reachable agent.
  const original = collectAgentGraph(initialAgent, 'original', skills);
  const graph = original.copies.size
    ? collectAgentGraph(initialAgent, 'copies', skills)
    : undefined;
  assignAgentIdentities(
    skills,
    original.agents,
    identities,
    initialAgent,
    graph?.copies,
  );
  if (graph) {
    // Canonicalize every level of the path, including handoffs above a
    // completed agent tool whose only remaining state is a saved grant.
    assignAgentIdentities(
      skills,
      graph.agents.filter(({ agent }) => !identities.byAgent.has(agent)),
      identities,
    );
  }
  // Reserve both original and copied tool identities before adding routes
  // that are reachable only through custom handoff declarations.
  if (
    (graph ?? original).agents.some(({ agent }) =>
      agent.handoffs.some(
        (entry) => isHandoff(entry) && entry.targetAgents?.length,
      ),
    )
  ) {
    const expanded = collectAgentGraph(initialAgent, 'targets', skills);
    assignAgentIdentities(
      skills,
      expanded.agents.filter(({ agent }) => !identities.byAgent.has(agent)),
      identities,
    );
  }
  return identities;
}

function assignAgentIdentities(
  skills: boolean,
  agents: TraversedAgent[],
  {
    byIdentity,
    byAgent,
    ambiguousCopyNames,
    relativeApprovalOwners,
    unresolvedApprovalIds,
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

            const leftSignature = getAgentIdentitySignature(left.agent, skills);
            const rightSignature = getAgentIdentitySignature(
              right.agent,
              skills,
            );
            if (leftSignature !== rightSignature) {
              return leftSignature < rightSignature ? -1 : 1;
            }
            return left.index - right.index;
          });

    const unstable =
      legacyRoot &&
      group.filter(({ agent }) => agent !== legacyRoot).length > 1;
    // A released ordinal can name either a copied source registered through
    // a plain alias or its parent reached through a plain router tool. Both
    // require independent route evidence before restoring their approvals.
    const needsRoute =
      unstable &&
      group.some(
        ({ agent }) =>
          agent !== legacyRoot &&
          (copies?.has(agent) ||
            agent.tools.some((tool) => {
              const source = getGraphSource(tool, skills);
              return source && source.tool !== tool;
            })),
      );
    // Once the unique routes are exhausted, remaining namesakes have no
    // stable ordering. Their ordinals cannot identify an approval owner.
    const ambiguous = group.filter((entry) => entry.deferred).length > 1;
    if (!legacyRoot && (group.length > 1 || byIdentity.has(agentName))) {
      ambiguousCopyNames.add(agentName);
    }
    let nextSuffix = 2;
    for (const { agent, deferred, path } of sortedGroup) {
      // A new sibling can change any ordinal, even under canonical ordering.
      // Only the released graph keeps the historic name-based allocation.
      const base = legacyRoot ? agentName : path;

      let identity = base;
      while (
        byIdentity.has(identity) ||
        (identity !== agent.name && literalNames.has(identity))
      ) {
        identity = `${base}#${nextSuffix++}`;
      }

      if (unstable && agent !== legacyRoot) {
        relativeApprovalOwners.add(identity);
        if (needsRoute) unresolvedApprovalIds.add(identity);
      }
      if (ambiguous && deferred) unresolvedApprovalIds.add(identity);
      byIdentity.set(identity, agent);
      byAgent.set(agent, identity);
    }
  }
}

// Each agent tool starts its own sandbox runtime. Only handoff paths belong
// to the current runtime, including handoffs below a declared destination.
export function collectHandoffRoutes(initialAgent: Agent<any, any>) {
  return collectAgentGraph(initialAgent, 'handoffs', false).agents;
}

function collectAgentGraph(
  initialAgent: Agent<any, any>,
  mode: 'original' | 'copies' | 'targets' | 'handoffs',
  skills: boolean,
) {
  const agents: TraversedAgent[] = [];
  const visitedAgents = new Set<Agent<any, any>>();
  const queue: AgentRoute[] = [{ agent: initialAgent, path: '' }];
  const deferred: AgentRoute[] = [];
  const copies = new Set<Agent<any, any>>();
  let deferredPath = false;

  function visitOriginalChildren(
    agent: Agent<any, any>,
    visit: (child: Agent<any, any>) => void,
  ) {
    for (const handoff of agent.handoffs) {
      const target = directAgent(handoff, skills) ? handoff : handoff.agent;
      if (target) visit(target);
    }
    for (const tool of agent.tools) {
      const source = getGraphSource(tool, skills);
      if (!source) continue;
      if (source.tool === tool) visit(source.agent);
      else copies.add(source.agent);
    }
  }

  while (queue.length || deferred.length) {
    if (!queue.length) deferredPath = true;
    const { agent: currentAgent, path } = queue.shift() ?? deferred.shift()!;
    if (visitedAgents.has(currentAgent)) continue;
    visitedAgents.add(currentAgent);
    agents.push({
      agent: currentAgent,
      path,
      index: agents.length,
      deferred: deferredPath,
    });

    if (mode !== 'original') {
      enqueueGraphChildren(
        currentAgent,
        path,
        queue,
        deferred,
        copies,
        mode,
        skills,
      );
      continue;
    }
    visitOriginalChildren(currentAgent, (child) =>
      queue.push({ agent: child, path }),
    );
  }
  // A copied tool may delegate again. Its descendants can also have
  // released IDs through a plain alias. The set terminates cycles.
  if (mode === 'copies') {
    for (const agent of copies)
      visitOriginalChildren(agent, (child) => copies.add(child));
  }
  return { agents, copies };
}

// A shared alias can tie two destinations on their first edge. Order each
// destination by all its registrations without evaluating enablement callbacks.
function enqueueGraphChildren(
  parent: Agent<any, any>,
  path: string,
  queue: AgentRoute[],
  deferred: AgentRoute[],
  copies: Set<Agent<any, any>>,
  mode: 'copies' | 'targets' | 'handoffs',
  skills: boolean,
) {
  // Current enablement governs future calls. It cannot identify the owner
  // of a completed call when two registrations share the same path.
  const routes = new Map<Agent<any, any>, string[]>();
  function add(
    target: Agent<any, any>,
    kind: 'handoff' | 'tool' | 'target',
    key: string | undefined,
  ) {
    const keys = routes.get(target) ?? [];
    keys.push(JSON.stringify([kind, key]));
    routes.set(target, keys);
  }

  for (const entry of parent.handoffs) {
    const handoff = getHandoff(entry);
    const { agent, toolName } = handoff;
    if (agent) add(agent, 'handoff', toolName);
    if (mode !== 'copies') {
      for (const target of getDeclaredHandoffTargets(handoff) ?? []) {
        if (target !== agent) add(target, 'target', toolName);
      }
    }
  }
  for (const tool of mode === 'handoffs' ? [] : parent.tools) {
    if (tool.type !== 'function') continue;
    const source = getGraphSource(tool, skills);
    if (!source) continue;
    if (source.tool !== tool) copies.add(source.agent);
    add(source.agent, 'tool', getFunctionToolStateKey(tool));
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
    (tied ? deferred : queue).push({
      agent: child.agent,
      path: path + child.key,
    });
  }
}

// Bound the released signature across all registration orders. Sorting
// the fixed projections in both directions gives the extrema without
// enumerating permutations. A mutable field ends both known prefixes.
function approvalOrderBounds(
  fields: ReturnType<typeof getAgentIdentityFields>,
  unknownReasoning = false,
) {
  let low = '';
  let high = '';
  for (const [key, value] of Object.entries(fields).sort(compareIdentityKeys)) {
    if (value === undefined) continue;
    const field = JSON.stringify(key) + ':';
    low += field;
    high += field;
    if (key === 'modelSettings' && unknownReasoning) {
      // v0.25.0 included reasoning. Conditional defaults can add or omit
      // the entire suffix, so only settings before reasoning prove order.
      const prefix = stableStringify(
        Object.fromEntries(
          Object.entries(value as object).filter(
            ([name]) => name.localeCompare('reasoning') < 0,
          ),
        ),
      );
      // The suffix can start at reasoning or the object can end here.
      const start = prefix === '{}' ? '{' : prefix.slice(0, -1) + ',';
      return { low: low + start + '"reasoning":', high: high + prefix };
    }
    if (Array.isArray(value) && value.length) {
      if (key === 'handoffs' || key === 'tools') {
        const entries = value.map(stableStringify).sort();
        low += '[' + entries.join(',') + '],';
        high += '[' + entries.reverse().join(',') + '],';
        continue;
      }
      const start = key === 'capabilities' ? '[' : '[{';
      return { low: low + start, high: high + start };
    }
    if (
      !Array.isArray(value) &&
      value !== null &&
      typeof value === 'object' &&
      key !== 'mcpConfig' &&
      key !== 'modelSettings'
    ) {
      return { low: low + '{', high: high + '{' };
    }
    const fixed = stableStringify(value) + ',';
    low += fixed;
    high += fixed;
  }
  return { low, high };
}

// A shared prefix can still be ordered either way by its unknown suffix.
function strictlyBefore(high: string, low: string) {
  return high < low && !low.startsWith(high);
}

function ownerBounds(agent: Agent<any, any>, skills: boolean) {
  const fields = getAgentIdentityFields(agent, skills);
  const current = approvalOrderBounds(fields);
  const configured = configuredModelSettings.get(agent);
  // Replacing the settings or overwriting them with a full defaults copy
  // breaks the association with the explicitly selected model.
  if (
    configured === 'environment' ||
    (configured?.settings === agent.modelSettings &&
      configured.text === agent.modelSettings.text)
  )
    return { current, ...current, unknownReasoning: false };

  return {
    current,
    ...approvalOrderBounds(fields, true),
    unknownReasoning: true,
  };
}

export function markUnstableApprovalIds(
  identities: AgentIdentityMap,
  checkApprovals = true,
) {
  type Bounds = ReturnType<typeof ownerBounds>;
  const groups = new Map<string, Map<string, Bounds>>();
  const uncertain = new Set<string>();
  const skills = Array.from(identities.byAgent.keys()).some(catalogOf);
  // Relative IDs are allocated in current signature order, excluding the root.
  for (const id of identities.relativeApprovalOwners) {
    const agent = identities.byIdentity.get(id)!;
    const group = groups.get(agent.name) ?? new Map<string, Bounds>();
    const bounds = ownerBounds(agent, skills);
    for (const [peerId, peer] of group) {
      // Even clones sharing settings today could have had different summaries.
      const maySwap =
        (peer.unknownReasoning || bounds.unknownReasoning) &&
        !strictlyBefore(peer.high, bounds.low);
      if (maySwap) {
        uncertain.add(peerId);
        uncertain.add(id);
      }
      if (
        maySwap ||
        (checkApprovals &&
          !strictlyBefore(peer.current.high, bounds.current.low))
      ) {
        identities.unresolvedApprovalIds.add(peerId);
        identities.unresolvedApprovalIds.add(id);
      }
    }
    group.set(id, bounds);
    groups.set(agent.name, group);
  }
  return uncertain;
}

function getAgentIdentitySignature(
  agent: Agent<any, any>,
  skills: boolean,
): string {
  return stableStringify(getAgentIdentityFields(agent, skills));
}

function getAgentIdentityFields(agent: Agent<any, any>, skills: boolean) {
  const sandboxAgent = agent as Agent<any, any> & {
    defaultManifest?: unknown;
    baseInstructions?: unknown;
    capabilities?: unknown[];
    runAs?: unknown;
  };
  return {
    type: agent.constructor?.name,
    name: agent.name,
    handoffDescription: agent.handoffDescription,
    instructions: summarizeIdentityValue(agent.instructions),
    prompt: summarizeIdentityValue(agent.prompt),
    model: summarizeIdentityValue(agent.model),
    modelSettings: summarizeIdentityValue(agent.modelSettings),
    tools: agent.tools.map(summarizeToolIdentity),
    handoffs: agent.handoffs.map((entry) =>
      directAgent(entry, skills)
        ? { type: 'agent', name: entry.name }
        : {
            type: 'handoff',
            toolName: entry.toolName,
            agentName: entry.agentName,
            targetName: entry.agent?.name,
          },
    ),
    ...(catalogOf(agent) ? { skillCatalog: catalogOf(agent)?.pin } : {}),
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
  };
}

function summarizeToolIdentity(tool: Tool<any>): unknown {
  return {
    type: tool.type,
    name: (tool as { name?: unknown }).name,
    namespace: (tool as { namespace?: unknown }).namespace,
    strict: (tool as { strict?: unknown }).strict,
    parameters: summarizeIdentityValue(
      getRunStateParameters((tool as { parameters?: unknown }).parameters),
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

function compareIdentityKeys(
  [left]: [string, unknown],
  [right]: [string, unknown],
) {
  return left.localeCompare(right);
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
        compareIdentityKeys,
      ),
    );
  });
}
