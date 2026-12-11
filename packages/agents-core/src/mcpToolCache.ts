import type { MCPTool } from './mcpShared';

// Agent approval applies only to the definition used to make the decision.
export const APPROVAL_TOOL_DEFINITION = Symbol.for(
  'openai.agents.core.approvalToolDefinition',
);
export type WithApprovalToolDefinition = {
  [APPROVAL_TOOL_DEFINITION]?: MCPTool;
};

// The public wrapper checks its own lifecycle before publishing transport metadata.
export const PREPARE_TOOLS_LIST = Symbol.for(
  'openai.agents.core.prepareToolsList',
);
// Only an opaque key crosses snapshots and module copies. The issuing transport
// owns the original wire definition and decides whether it is still current.
export const LISTED_TOOL_KEY = Symbol.for('openai.agents.core.listedToolKey');
export type WithListedToolKey = { [LISTED_TOOL_KEY]?: object };
// Preserve the definition accepted by a callable filter across discovery copies.
export const FILTERED_TOOL_DEFINITION = Symbol.for(
  'openai.agents.core.filteredToolDefinition',
);
export type WithFilteredToolDefinition = {
  [FILTERED_TOOL_DEFINITION]?: MCPTool;
};
export type PreparedToolsList = {
  tools: MCPTool[];
  publish?: (listedTools: MCPTool[], wrapperCachesTools?: boolean) => void;
};

export function snapshotMcpTools(tools: MCPTool[]): MCPTool[] {
  const snapshot = structuredClone(tools);
  // structuredClone omits symbols. Keep the private wire binding on each copy.
  tools.forEach((tool, index) => {
    const key = (tool as WithListedToolKey)[LISTED_TOOL_KEY];
    if (key)
      Object.defineProperty(snapshot[index], LISTED_TOOL_KEY, { value: key });
    const filteredDefinition = (tool as WithFilteredToolDefinition)[
      FILTERED_TOOL_DEFINITION
    ];
    if (filteredDefinition)
      Object.defineProperty(snapshot[index], FILTERED_TOOL_DEFINITION, {
        value: structuredClone(filteredDefinition),
      });
  });
  return snapshot;
}

const cachedMcpTools: Record<string, MCPTool[]> = Object.create(null);
const cachedMcpToolKeysByServer: Record<string, Set<string>> = Object.create(
  null,
);
type ActiveServerToolsCacheListing = {
  kind: 'discovery' | 'binding';
  invalidated: boolean;
};

// Only the built-in getter supplies a generated name. A subclass can supply
// its own name, even with the same spelling.
const GENERATED_NAME = Symbol.for('openai.agents.core.generatedServerName');
type DiscoveryIdentity = {
  generation: number;
  // A custom key can also be this server's default. Only the server that
  // discovered a shared list may use it as its own default.
  discovered?: WeakSet<MCPTool[]>;
};
type GeneratedName = {
  owner: object;
  generation: () => number;
  identity: (name: string, create: boolean) => DiscoveryIdentity | undefined;
};

export function markGeneratedName(
  server: object,
  owner: object,
  generation: () => number,
) {
  // A different copy of core may be reading the cache. Issue its weak key
  // here so clearing this name or reconnecting also retires the old key.
  const identities = new WeakMap<LocalToolLists, DiscoveryIdentity>();
  function identity(name: string, create: boolean) {
    const lists = create ? listsForName(name) : localToolLists.get(name);
    if (!lists) return;
    const current = generation();
    let id = identities.get(lists);
    if (!id || id.generation !== current) {
      id = { generation: current };
      identities.set(lists, id);
    }
    return id;
  }
  Object.defineProperty(server, GENERATED_NAME, {
    value: { owner, generation, identity },
  });
}

export function inheritGeneratedName(
  server: object,
  owner: object,
  transport: object,
) {
  const source = generatedNameSource(transport);
  if (source) markGeneratedName(server, owner, source.generation);
}

function generatedNameSource(server: object): GeneratedName | undefined {
  if (!(GENERATED_NAME in server)) return;
  const source = (server as { [GENERATED_NAME]: GeneratedName })[
    GENERATED_NAME
  ];
  for (let p: object | null = server; p; p = Object.getPrototypeOf(p)) {
    if (Object.prototype.hasOwnProperty.call(p, 'name')) {
      return p === source.owner ? source : undefined;
    }
  }
}

// Only tools actually discovered on this server can satisfy its default lookup.
// An explicit key opts into sharing. Reusing a local snapshot under that same
// key can share it, but reading another server's snapshot never makes it ours.
export function discoveryToolsCache(
  server: { name: string; cacheToolsList: boolean },
  name: string,
  key: string,
  custom: boolean,
) {
  const source = generatedNameSource(server);
  const share = !source || custom;
  const id = source?.identity(name, false);
  const shared = server.cacheToolsList ? cachedMcpTools[key] : undefined;
  if (shared && (share || id?.discovered?.has(shared)))
    return { tools: shared };

  function privateEntries() {
    const identity = source?.identity(name, false);
    return identity && localToolLists.get(name)?.discovery?.get(identity);
  }
  const tools = server.cacheToolsList ? privateEntries()?.get(key) : undefined;
  if (tools && !share) return { tools };

  const generation = source?.generation();
  return {
    tools,
    store(fetched: MCPTool[]) {
      if (source?.generation() !== generation) return;
      // A filter can yield while another caller fills or clears this key.
      const current = cachedMcpTools[key];
      if (tools && (current || privateEntries()?.get(key) !== tools)) return;

      const snapshot = tools ?? snapshotMcpTools(fetched);
      const identity = source?.identity(name, true);
      // Even private discovery counts as a publication by name. An empty
      // index prevents clearing an unrelated caller key equal to that name.
      const keys = (cachedMcpToolKeysByServer[name] ??= new Set());
      // Once this server has offered this key for sharing, overlapping lists
      // still update the same entry in completion order.
      if (share || (current && identity?.discovered?.has(current))) {
        cachedMcpTools[key] = snapshot;
        keys.add(key);
        if (identity) {
          (identity.discovered ??= new WeakSet()).add(snapshot);
          privateEntries()?.delete(key);
        }
      } else if (identity) {
        const lists = listsForName(name);
        const discovery = (lists.discovery ??= new WeakMap());
        let entries = discovery.get(identity);
        if (!entries) {
          entries = new Map();
          discovery.set(identity, entries);
        }
        entries.set(key, snapshot);
      }
    },
  };
}

// Wrappers and transports cache separate lists. Dropping a server's set
// invalidates both layers without retaining the servers or their tool lists.
type LocalToolLists = {
  lists: WeakSet<MCPTool[]>;
  discovery?: WeakMap<DiscoveryIdentity, Map<string, MCPTool[]>>;
};
const localToolLists = new Map<string, LocalToolLists>();

function listsForName(name: string) {
  const lists = localToolLists.get(name) ?? { lists: new WeakSet<MCPTool[]>() };
  localToolLists.set(name, lists);
  return lists;
}

export function localToolsCache(server: {
  name: string;
  cacheToolsList: boolean;
}) {
  if (!server.cacheToolsList) return undefined;
  const name = server.name;
  const { lists } = listsForName(name);
  return {
    has: (tools: MCPTool[]) => lists.has(tools),
    store(tools: MCPTool[]): MCPTool[] {
      if (localToolLists.get(name)?.lists !== lists) {
        throw new Error('MCP tool listing became stale before it completed.');
      }
      lists.add(tools);
      return tools;
    },
  };
}

// A CJS caller can invalidate bindings issued by an ESM server, and vice versa.
// Share only live invalidation records, never tools or clients.
function getActiveListings() {
  const key = Symbol.for('openai.agents.core.activeServerToolsCacheListings');
  type Listings = Map<string, Set<ActiveServerToolsCacheListing>>;
  const scope = globalThis as typeof globalThis & { [key]?: Listings };
  if (scope[key]) return scope[key];
  const listings: Listings = new Map();
  if (Object.isExtensible(scope)) {
    Object.defineProperty(scope, key, { value: listings });
  }
  return listings;
}
const activeServerToolsCacheListings = getActiveListings();

export function beginServerToolsCacheListing(
  serverName: string,
  kind: ActiveServerToolsCacheListing['kind'] = 'discovery',
): {
  isCurrent: () => boolean;
  release: () => void;
} {
  const listing = { kind, invalidated: false };
  let activeListings = activeServerToolsCacheListings.get(serverName);
  if (!activeListings) {
    activeListings = new Set();
    activeServerToolsCacheListings.set(serverName, activeListings);
  }
  activeListings.add(listing);

  let released = false;
  return {
    isCurrent: () => !listing.invalidated,
    release: () => {
      if (released) {
        return;
      }
      released = true;
      activeListings.delete(listing);
      if (activeListings.size === 0) {
        activeServerToolsCacheListings.delete(serverName);
      }
    },
  };
}

/**
 * Remove cached tools for the given server so the next lookup fetches fresh data.
 *
 * @param serverName - Name of the MCP server whose cache should be cleared.
 */
export function invalidateServerToolsCache(serverName: string) {
  return clearServerToolsCache(serverName, 'all');
}

// Connection changes clear discovery by name. Only explicit invalidation by
// name also retires tools already returned by other live servers of that name.
export async function clearServerToolsCache(
  serverName: string,
  scope: 'discovery' | 'all' = 'discovery',
) {
  localToolLists.delete(serverName);
  const activeListings = activeServerToolsCacheListings.get(serverName);
  if (activeListings) {
    for (const listing of activeListings) {
      if (scope === 'all' || listing.kind === 'discovery') {
        listing.invalidated = true;
      }
    }
  }
  const cachedKeys = cachedMcpToolKeysByServer[serverName];
  if (cachedKeys) {
    for (const cacheKey of cachedKeys) {
      delete cachedMcpTools[cacheKey];
    }
    delete cachedMcpToolKeysByServer[serverName];
    return;
  }

  delete cachedMcpTools[serverName];
}
