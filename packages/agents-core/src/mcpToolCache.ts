import type { MCPTool } from './mcpShared';

// The public wrapper checks its own lifecycle before publishing transport metadata.
export const PREPARE_TOOLS_LIST = Symbol.for(
  'openai.agents.core.prepareToolsList',
);
// Only an opaque key crosses snapshots and module copies. The issuing transport
// owns the original wire definition and decides whether it is still current.
export const LISTED_TOOL_KEY = Symbol.for('openai.agents.core.listedToolKey');
export type WithListedToolKey = { [LISTED_TOOL_KEY]?: object };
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
  });
  return snapshot;
}

export const cachedMcpTools: Record<string, MCPTool[]> = Object.create(null);
export const cachedMcpToolKeysByServer: Record<
  string,
  Set<string>
> = Object.create(null);
type ActiveServerToolsCacheListing = {
  kind: 'discovery' | 'binding';
  invalidated: boolean;
};
// Wrappers and transports cache separate lists. Dropping a server's set
// invalidates both layers without retaining the servers or their tool lists.
const localToolLists = new Map<string, WeakSet<MCPTool[]>>();

export function localToolsCache(server: {
  name: string;
  cacheToolsList: boolean;
}) {
  if (!server.cacheToolsList) return undefined;
  const name = server.name;
  const lists = localToolLists.get(name) ?? new WeakSet<MCPTool[]>();
  localToolLists.set(name, lists);
  return {
    has: (tools: MCPTool[]) => lists.has(tools),
    store(tools: MCPTool[]): MCPTool[] {
      if (localToolLists.get(name) !== lists) {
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
