import { Agent } from './agent';
import { getHandoff } from './handoff';
import { UserError } from './errors';
import {
  getFunctionToolLookupKeyForTool,
  getFunctionToolNamespace,
} from './toolIdentity';
import {
  getAgentToolSourceAgent,
  getAgentToolInvocationSource,
} from './agentToolSourceRegistry';
import type { Tool } from './tool';

export type AgentIdentityMap = {
  byIdentity: Map<string, Agent<any, any>>;
  byAgent: Map<Agent<any, any>, string>;
  memoryRoutes?: string[];
  memoryOwners?: ReadonlyMap<Agent<any, any>, string>;
  memoryKeys?: string[] | null;
};

type TraversedAgent = {
  agent: Agent<any, any>;
  index: number;
};

export function buildAgentIdentityMap(
  initialAgent: Agent<any, any>,
): AgentIdentityMap {
  return checkpointIdentities(initialAgent);
}

/** @internal Workers can compete across branches but be unique inside a child.
 * Use the full inherited routes when assigning parent and session identities. */
export function checkpointIdentities(
  initialAgent: Agent<any, any>,
  inherited?: Agent<any, any>,
): AgentIdentityMap {
  const published = collectAgentGraph(initialAgent);
  // Keep the published traversal order for unrelated checkpoints. Look
  // through copied tools and direct handoffs from another SDK module when
  // checking for competing workers.
  const needsFullGraph = published.some(
    ({ agent }) =>
      agent.tools.some(
        (tool) => routeSource(tool) !== getAgentToolSourceAgent(tool),
      ) ||
      agent.handoffs.some(
        (entry) => isDirectAgent(entry) && !(entry instanceof Agent),
      ),
  );
  const graph = needsFullGraph
    ? collectAgentGraph(initialAgent, true)
    : published;
  const routing = memoryWorkerRoutes(initialAgent, graph, inherited);
  // A copied delegate can hand off to an ordinary helper outside the
  // memory route. Its interruption and approvals still belong to that
  // helper, so protected runs must index the entire reachable graph.
  const agents = routing ? graph : published;
  let memoryKeys: string[] | null = [];
  const groups = new Map<string, TraversedAgent[]>();
  const literalNames = new Set<string>();

  for (const entry of agents) {
    literalNames.add(entry.agent.name);
    const group = groups.get(entry.agent.name) ?? [];
    group.push(entry);
    groups.set(entry.agent.name, group);
  }

  const byIdentity = new Map<string, Agent<any, any>>();
  const byAgent = new Map<Agent<any, any>, string>();
  const usedIdentities = new Set<string>();

  for (const [agentName, entries] of groups) {
    let group = entries;
    // The parent can own the approval for a worker exposed as a tool.
    // Bind every same-name owner along the route, not just the leaf.
    if (routing && group.length > 1) {
      const routed = group.filter(({ agent }) => routing.roles.has(agent));
      const roles = new Map<string, Agent<any, any>>();
      for (const { agent } of routed) {
        roles.set(agentName + '#memory-v1:' + routing.roles.get(agent)!, agent);
      }
      if (
        roles.size !== routed.length ||
        [...roles.keys()].some((key) => literalNames.has(key))
      ) {
        memoryKeys = null;
      } else {
        for (const [key, agent] of roles) {
          byIdentity.set(key, agent);
          byAgent.set(agent, key);
          usedIdentities.add(key);
          memoryKeys?.push(key);
        }
        group = group.filter((entry) => !byAgent.has(entry.agent));
      }
    }
    const sortedGroup =
      group.length === 1
        ? group
        : [...group].sort((left, right) => {
            if (left.agent === initialAgent) return -1;
            if (right.agent === initialAgent) return 1;

            const leftSignature = getAgentIdentitySignature(left.agent);
            const rightSignature = getAgentIdentitySignature(right.agent);
            if (leftSignature !== rightSignature) {
              return leftSignature < rightSignature ? -1 : 1;
            }
            return left.index - right.index;
          });

    let nextSuffix = 0;
    for (const { agent } of sortedGroup) {
      let identity: string;
      do {
        identity =
          nextSuffix === 0 ? agentName : `${agentName}#${nextSuffix + 1}`;
        nextSuffix += 1;
      } while (
        usedIdentities.has(identity) ||
        (identity !== agent.name && literalNames.has(identity))
      );

      usedIdentities.add(identity);
      byIdentity.set(identity, agent);
      byAgent.set(agent, identity);
    }
  }

  return {
    byIdentity,
    byAgent,
    ...(routing && {
      memoryRoutes: routing.table,
      memoryKeys,
      memoryOwners: routing.roles,
    }),
  };
}

/** @internal */
export function isMemoryWorker(
  agent: Agent<any, any>,
  root: Agent<any, any>,
): boolean {
  const capabilities = (
    agent as Agent<any, any> & {
      capabilities?: { type: string; generate?: unknown }[];
    }
  ).capabilities;
  return (
    agent !== root &&
    Array.isArray(capabilities) &&
    capabilities.some((cap) => cap.type === 'memory' && cap.generate != null)
  );
}

/** @internal A failed binding must propagate through agent tool formatters. */
export class MemoryCheckpointError extends UserError {}

/** @internal */
export function memoryCheckpointKeys(identities: AgentIdentityMap): string[] {
  if (identities.memoryKeys === null) {
    throw new MemoryCheckpointError(
      'Cannot distinguish sandbox memory workers. Use unique agent names or distinct handoff or tool names before saving a run.',
    );
  }
  return identities.memoryKeys?.slice().sort() ?? [];
}

/** @internal */
export function routeSource(tool: Tool<any>) {
  // Namespaces and sandbox capabilities can both copy the tool object.
  // Its registered invocation selects the agent that actually runs.
  return getAgentToolInvocationSource(tool);
}

// Direct agents and handoff wrappers can come from a different ESM or
// CommonJS copy. Only an agent has its own handoff list.
function isDirectAgent(
  entry: Agent<any, any>['handoffs'][number],
): entry is Agent<any, any> {
  return 'handoffs' in entry;
}

function collectAgentGraph(
  initialAgent: Agent<any, any>,
  includeForeignRoutes = false,
): TraversedAgent[] {
  const agents: TraversedAgent[] = [];
  const visitedAgents = new Set<Agent<any, any>>();
  const queue: Agent<any, any>[] = [initialAgent];

  while (queue.length > 0) {
    const currentAgent = queue.shift()!;
    if (visitedAgents.has(currentAgent)) continue;
    visitedAgents.add(currentAgent);
    agents.push({ agent: currentAgent, index: agents.length });

    for (const handoff of currentAgent.handoffs) {
      if (isDirectAgent(handoff)) {
        if (includeForeignRoutes || handoff instanceof Agent)
          queue.push(handoff);
      } else if (handoff.agent) queue.push(handoff.agent);
    }

    for (const tool of currentAgent.tools) {
      const sourceAgent = includeForeignRoutes
        ? routeSource(tool)
        : getAgentToolSourceAgent(tool);
      if (sourceAgent) queue.push(sourceAgent);
    }
  }
  return agents;
}

// The runner may own the namespace even when another SDK copy made
// the parent. A foreign nested router can also own its own namespace.
function routeToolKey(agent: Agent<any, any>, tool: Tool<any>): string {
  const local = getFunctionToolLookupKeyForTool(tool);
  if (local && getFunctionToolNamespace(tool)) return local;
  return agent._declaredToolKey?.(tool) ?? local ?? tool.name;
}

// FNV-1a 128 is a synchronous consistency check for trusted configurations.
// Keep instruction text out of the route table. Applications are responsible
// for authenticating the checkpoint itself.
function descriptionChecksum(agent: Agent<any, any>): string {
  return checkpointChecksum([
    agent.handoffDescription,
    // Ordinary outgoing aliases can distinguish otherwise identical parents.
    agent.handoffs
      .map((entry) =>
        JSON.stringify(
          isDirectAgent(entry)
            ? [getHandoff(entry).toolName, entry.name]
            : [entry.toolName, entry.agent?.name ?? entry.agentName],
        ),
      )
      .sort(),
    agent.tools
      .map((tool) =>
        tool.type === 'function' ? routeToolKey(agent, tool) : tool.name,
      )
      .sort(),
    summarizeIdentityValue(agent.instructions),
    summarizeIdentityValue(
      (agent as { baseInstructions?: unknown }).baseInstructions,
    ),
  ]);
}

/** @internal */
export function checkpointChecksum(value: unknown): string {
  const description = stableStringify(value, true);
  let hash = 0x6c62272e07bb014262b821756295c58dn;
  for (const byte of new TextEncoder().encode(description)) {
    hash = BigInt.asUintN(
      128,
      (hash ^ BigInt(byte)) * 0x1000000000000000000013bn,
    );
  }
  return hash.toString(16).padStart(32, '0');
}

/** @internal Capture live routes before the application can reassign an approval. */
export function memoryOwnerRoutes(
  root: Agent<any, any>,
  inherited?: Agent<any, any>,
): AgentIdentityMap['memoryOwners'] {
  return memoryWorkerRoutes(root, collectAgentGraph(root, true), inherited)
    ?.roles;
}

function memoryWorkerRoutes(
  root: Agent<any, any>,
  agents: TraversedAgent[],
  inherited?: Agent<any, any>,
) {
  const workers = agents
    .map(({ agent }) => agent)
    .filter((agent) => isMemoryWorker(agent, root));
  const counts = new Map<string, number>();
  for (const agent of workers)
    counts.set(agent.name, (counts.get(agent.name) ?? 0) + 1);
  const relevant = new Set(
    workers.filter((agent) => inherited || counts.get(agent.name)! > 1),
  );
  // A child can reach two workers through one label, or reach only
  // its own root through a gateway. Both cases need the enclosing
  // graph's routes before considering local descriptions or ordinals.
  const enclosing = inherited && memoryOwnerRoutes(inherited);
  if (enclosing) {
    for (const { agent } of agents) {
      if (enclosing.has(agent)) relevant.add(agent);
    }
  }
  if (!relevant.size) return undefined;

  // The protected graph also includes helpers behind copied tools. Any
  // duplicate name here can own an approval, even without a memory route.
  // Bind these owners before walking their ancestors, so reordering a
  // namespace cannot move a decision to another helper.
  const firstByName = new Map<string, Agent<any, any>>();
  for (const { agent } of agents) {
    const first = firstByName.get(agent.name);
    if (first) {
      relevant.add(first);
      relevant.add(agent);
    } else {
      firstByName.set(agent.name, agent);
    }
  }

  const incoming = new Map<
    Agent<any, any>,
    Map<Agent<any, any>, Set<string>>
  >();
  for (const { agent } of agents) incoming.set(agent, new Map());
  for (const { agent: parent } of agents) {
    // Never evaluate context-dependent predicates while saving or restoring.
    // Group aliases by target so an overlapping disabled handoff does not
    // obscure a distinct route to a same-name sibling.
    const add = (target: Agent<any, any>, kind: string, name: string) => {
      const sources = incoming.get(target);
      if (!sources) return;
      const aliases = sources.get(parent) ?? new Set<string>();
      aliases.add(JSON.stringify([kind, name]));
      sources.set(parent, aliases);
    };
    for (const entry of parent.handoffs) {
      if (isDirectAgent(entry))
        add(entry, 'handoff', getHandoff(entry).toolName);
      else if (entry.agent) add(entry.agent, 'handoff', entry.toolName);
    }
    for (const tool of parent.tools) {
      const target = routeSource(tool);
      if (target && tool.type === 'function') {
        add(target, 'tool', routeToolKey(parent, tool));
      }
    }
  }

  // Include all ancestors of the competing owners.
  const outgoing = new Map<
    Agent<any, any>,
    Map<Agent<any, any>, Set<string>>
  >();
  for (const node of relevant) {
    for (const [parent, labels] of incoming.get(node)!) {
      relevant.add(parent);
      const children = outgoing.get(parent) ?? new Map();
      children.set(node, labels);
      outgoing.set(parent, children);
    }
  }

  // Refine equal names by all incoming routes, including longer paths hidden
  // by disabled shortcuts. Retaining the prior group prevents merging groups.
  // Each pass splits at least one group or stops, even on cyclic graphs.
  const groups = new Map<Agent<any, any>, number>();
  let count = 1;
  const descriptions = new Map<Agent<any, any>, string>();
  for (;;) {
    const roles = new Map<Agent<any, any>, string>();
    for (const node of relevant) {
      const describe = (edges: Map<Agent<any, any>, Set<string>> | undefined) =>
        Array.from(edges ?? [], ([other, aliases]) =>
          JSON.stringify([groups.get(other) ?? 0, [...aliases].sort()]),
        ).sort();
      roles.set(
        node,
        JSON.stringify([
          node.name,
          node === root,
          groups.get(node) ?? 0,
          describe(incoming.get(node)),
          describe(outgoing.get(node)),
          descriptions.get(node),
          enclosing?.get(node),
        ]),
      );
    }
    const table = [...new Set(roles.values())].sort();
    if (table.length === count) {
      if (descriptions.size || count === roles.size) return { roles, table };
      // Even a boolean isEnabled can change. Break ties only with independent
      // descriptions and bind their values to each role, not just their order.
      const counts = new Map<string, number>();
      for (const role of roles.values())
        counts.set(role, (counts.get(role) ?? 0) + 1);
      for (const [node, role] of roles) {
        if (counts.get(role)! > 1)
          descriptions.set(node, descriptionChecksum(node));
      }
      continue;
    }
    const ids = new Map(table.map((entry, index) => [entry, index]));
    for (const [node, role] of roles) groups.set(node, ids.get(role)!);
    count = table.length;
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

function stableStringify(value: unknown, canonical = false): string {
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
        ([left], [right]) =>
          canonical
            ? left < right
              ? -1
              : left > right
                ? 1
                : 0
            : left.localeCompare(right),
      ),
    );
  });
}
