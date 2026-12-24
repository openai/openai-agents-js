import type { FunctionTool, FunctionToolInputParserRegistration } from './tool';
import type { MCPServer, MCPTool } from './mcp';
import type { FunctionCallItem } from './types/protocol';
import { UserError } from './errors';
import { toolDisplayName, toolQualifiedName } from './tooling';
export { toolDisplayName, toolQualifiedName } from './tooling';

/** @internal Logical routing identity, not transport or snapshot authentication. */
export type McpToolBinding = Readonly<{
  serverName: string;
  toolName: string;
  serverIndex: number | null;
  // Only tools with a per-call approval policy carry a definition digest.
  // A child agent can rediscover tools while resuming a pending parent call.
  approvalDefinitionHash?: string;
}>;

/**
 * @internal Keep SDK provenance on the invocation function so namespace copies
 * and supported ESM/CJS composition retain the original server and definition.
 */
export const MCP_TOOL_SOURCE = Symbol.for('openai.agents.core.mcpToolSource');
/** @internal */
export type McpToolSource = {
  server: MCPServer;
  definition: MCPTool;
  readonly binding: McpToolBinding;
  strictInputParser?: FunctionToolInputParserRegistration;
};

/** @internal */
export function getMcpToolSource(
  invoke: FunctionTool<any, any, any>['invoke'],
): McpToolSource | undefined {
  return Object.getOwnPropertyDescriptor(invoke, MCP_TOOL_SOURCE)?.value;
}

// A policy wrapper can add a definition hash to the original tool binding.
// Prefer the wrapper's own binding even when another module created it.
const MCP_APPROVAL_BINDING = Symbol.for(
  'openai.agents.core.mcpApprovalBinding',
);

// Key by the invocation function so supported namespace/preparation copies retain identity.
const mcpToolBindings = new WeakMap<FunctionTool['invoke'], McpToolBinding>();

/** @internal */
export function bindMcpTool<T extends FunctionTool<any, any, any>>(
  tool: T,
  binding: McpToolBinding,
): T {
  const snapshot = Object.freeze({ ...binding });
  mcpToolBindings.set(tool.invoke, snapshot);
  if (snapshot.approvalDefinitionHash) {
    Object.defineProperty(tool.invoke, MCP_APPROVAL_BINDING, {
      value: snapshot,
    });
  }
  return tool;
}

/** @internal */
export function getMcpToolBinding(
  tool: FunctionTool<any, any, any>,
): McpToolBinding | null {
  const invoke = tool.invoke;
  if (typeof invoke !== 'function') return null;
  return (
    mcpToolBindings.get(invoke) ??
    Object.getOwnPropertyDescriptor(invoke, MCP_APPROVAL_BINDING)?.value ??
    // CommonJS and ESM have separate WeakMaps. The source reads the creator's binding.
    getMcpToolSource(invoke)?.binding ??
    null
  );
}

/** @internal */
export function isMcpToolApprovalRequiredPerCall(tool: {
  name: string;
}): boolean {
  return (
    getMcpToolBinding(tool as FunctionTool)?.approvalDefinitionHash !==
    undefined
  );
}

/** @internal Missing historical provenance is never inferred from current configuration. */
export type FunctionToolRecipient = McpToolBinding | null | 'unknown';

/** @internal */
export function matchesFunctionToolRecipient(
  original: FunctionToolRecipient,
  tool: FunctionTool<any, any, any>,
): boolean {
  const current = getMcpToolBinding(tool);
  if (original === 'unknown') return false;
  if (original === null || current === null) return original === current;
  return (
    original.approvalDefinitionHash === current.approvalDefinitionHash &&
    original.serverName === current.serverName &&
    original.toolName === current.toolName &&
    original.serverIndex === current.serverIndex
  );
}

export const FUNCTION_TOOL_NAMESPACE = Symbol('functionToolNamespace');
export const FUNCTION_TOOL_NAMESPACE_DESCRIPTION = Symbol(
  'functionToolNamespaceDescription',
);

type MaybeFunctionToolWithNamespaceMetadata = {
  name?: unknown;
  deferLoading?: unknown;
  [FUNCTION_TOOL_NAMESPACE]?: unknown;
  [FUNCTION_TOOL_NAMESPACE_DESCRIPTION]?: unknown;
};

type MaybeToolCallWithNamespace = {
  name?: unknown;
  namespace?: unknown;
};

type MaybeHostedMcpApprovalRequest = {
  type?: unknown;
  id?: unknown;
  itemId?: unknown;
  name?: unknown;
  providerData?: unknown;
  rawItem?: unknown;
  server_label?: unknown;
  serverLabel?: unknown;
};

export type HostedMcpApprovalRequestIdentity = {
  requestId?: string;
  serverLabel?: string;
  toolName?: string;
};

declare const FUNCTION_TOOL_LOOKUP_KEY: unique symbol;

/** @internal */
export type FunctionToolLookupKey = string & {
  readonly [FUNCTION_TOOL_LOOKUP_KEY]: true;
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Shared by the runner and approval stream adapters via utils/internal. */
export function getHostedMcpApprovalRequestIdentity(
  value: unknown,
): HostedMcpApprovalRequestIdentity | undefined {
  const candidate = value as MaybeHostedMcpApprovalRequest;
  const rawItem =
    candidate?.rawItem && typeof candidate.rawItem === 'object'
      ? (candidate.rawItem as MaybeHostedMcpApprovalRequest)
      : candidate;
  if (rawItem?.type !== 'hosted_tool_call') {
    return undefined;
  }

  const providerData = rawItem.providerData as
    MaybeHostedMcpApprovalRequest | undefined;
  if (!providerData) {
    return undefined;
  }
  if (
    providerData.type !== undefined &&
    providerData.type !== 'mcp_approval_request'
  ) {
    return undefined;
  }
  if (
    providerData.type === undefined &&
    !isNonEmptyString(providerData.server_label) &&
    !(
      isNonEmptyString(providerData.serverLabel) &&
      isNonEmptyString(providerData.itemId)
    )
  ) {
    return undefined;
  }

  return {
    ...(isNonEmptyString(providerData.id)
      ? { requestId: providerData.id }
      : isNonEmptyString(providerData.itemId)
        ? { requestId: providerData.itemId }
        : isNonEmptyString(rawItem.id)
          ? { requestId: rawItem.id }
          : {}),
    ...(isNonEmptyString(providerData.server_label)
      ? { serverLabel: providerData.server_label }
      : isNonEmptyString(providerData.serverLabel)
        ? { serverLabel: providerData.serverLabel }
        : {}),
    ...(isNonEmptyString(providerData.name)
      ? { toolName: providerData.name }
      : isNonEmptyString(rawItem.name) &&
          rawItem.name !== 'mcp_approval_request'
        ? { toolName: rawItem.name }
        : {}),
  };
}

/** @internal */
export function getHostedMcpApprovalStateKey(
  identity: HostedMcpApprovalRequestIdentity,
): string | undefined {
  if (identity.serverLabel && identity.toolName) {
    return JSON.stringify([
      'hosted_mcp',
      identity.serverLabel,
      identity.toolName,
    ]);
  }
  return undefined;
}

/** @internal */
export function getHostedMcpApprovalRequestKey(
  identity: HostedMcpApprovalRequestIdentity,
): string | undefined {
  if (identity.serverLabel && identity.toolName && identity.requestId) {
    return JSON.stringify([
      'hosted_mcp_request',
      identity.serverLabel,
      identity.toolName,
      identity.requestId,
    ]);
  }
  return undefined;
}

/** @internal */
export function getHostedMcpApprovalIdentityFromStateKey(
  stateKey: string,
): HostedMcpApprovalRequestIdentity | undefined {
  try {
    const value = JSON.parse(stateKey);
    if (
      Array.isArray(value) &&
      value.length === 3 &&
      value[0] === 'hosted_mcp' &&
      isNonEmptyString(value[1]) &&
      isNonEmptyString(value[2])
    ) {
      return { serverLabel: value[1], toolName: value[2] };
    }
  } catch {
    // Non-JSON keys are not hosted MCP approval identities.
  }
  return undefined;
}

function encodeFunctionToolLookupKey(parts: string[]): FunctionToolLookupKey {
  return JSON.stringify(parts) as FunctionToolLookupKey;
}

export function getToolCallNamespace(
  toolCall: MaybeToolCallWithNamespace,
): string | undefined {
  return isNonEmptyString(toolCall.namespace) ? toolCall.namespace : undefined;
}

export function getToolCallName(
  toolCall: MaybeToolCallWithNamespace,
): string | undefined {
  return isNonEmptyString(toolCall.name) ? toolCall.name : undefined;
}

export function getToolCallQualifiedName(
  toolCall: MaybeToolCallWithNamespace,
): string | undefined {
  return toolQualifiedName(
    getToolCallName(toolCall),
    getToolCallNamespace(toolCall),
  );
}

export function getToolCallDisplayName(
  toolCall: MaybeToolCallWithNamespace,
): string | undefined {
  return toolDisplayName(
    getToolCallName(toolCall),
    getToolCallNamespace(toolCall),
  );
}

/** @internal */
export function getFunctionToolLookupKey(
  name: string | undefined,
  namespace?: string,
): FunctionToolLookupKey | undefined {
  if (!isNonEmptyString(name)) {
    return undefined;
  }
  if (namespace === name) {
    return encodeFunctionToolLookupKey(['deferred_top_level', name]);
  }
  if (isNonEmptyString(namespace)) {
    return encodeFunctionToolLookupKey(['namespaced', namespace, name]);
  }
  return encodeFunctionToolLookupKey(['bare', name]);
}

/** @internal */
export function getFunctionToolLookupKeyForCall(
  toolCall: MaybeToolCallWithNamespace,
): FunctionToolLookupKey | undefined {
  return getFunctionToolLookupKey(
    getToolCallName(toolCall),
    getToolCallNamespace(toolCall),
  );
}

/** @internal */
export function isDeferredTopLevelFunctionTool(tool: unknown): boolean {
  const candidate = tool as MaybeFunctionToolWithNamespaceMetadata;
  return (
    candidate?.deferLoading === true &&
    !getExplicitFunctionToolNamespace(tool) &&
    isNonEmptyString(candidate?.name)
  );
}

/** @internal */
export function getBareTopLevelFunctionToolName(
  tool: unknown,
): string | undefined {
  const name = getFunctionToolName(tool);
  if (
    !name ||
    getExplicitFunctionToolNamespace(tool) ||
    isDeferredTopLevelFunctionTool(tool)
  ) {
    return undefined;
  }
  return name;
}

/** @internal */
export function getFunctionToolLookupKeyForTool(
  tool: Pick<FunctionTool<any, any, any>, 'name'> | unknown,
): FunctionToolLookupKey | undefined {
  const name = getFunctionToolName(tool);
  if (isDeferredTopLevelFunctionTool(tool)) {
    return encodeFunctionToolLookupKey(['deferred_top_level', name!]);
  }
  return getFunctionToolLookupKey(name, getExplicitFunctionToolNamespace(tool));
}

/** @internal */
export function assertFunctionToolLookupConfiguration(
  tools: readonly unknown[],
): void {
  const strictOwners = new Map<FunctionToolLookupKey, unknown>();
  for (const tool of tools) {
    const name = getFunctionToolName(tool);
    const namespace = getExplicitFunctionToolNamespace(tool);
    if (name && namespace === name) {
      throw new UserError(
        'Responses tool search reserves same-name namespaces for deferred top-level function tools. Rename the namespace or tool name to avoid ambiguous dispatch.',
      );
    }

    if (!namespace && !isDeferredTopLevelFunctionTool(tool)) {
      continue;
    }
    const key = getFunctionToolLookupKeyForTool(tool);
    if (!key) {
      continue;
    }
    if (strictOwners.has(key)) {
      throw new UserError(
        'Ambiguous function tool configuration. Assign unique names within each namespace and for deferred top-level tools.',
      );
    }
    strictOwners.set(key, tool);
  }
}

/** @internal */
export function buildFunctionToolLookupMap<TTool>(
  tools: readonly TTool[],
): Map<FunctionToolLookupKey, TTool> {
  assertFunctionToolLookupConfiguration(tools);
  const lookup = new Map<FunctionToolLookupKey, TTool>();
  for (const tool of tools) {
    const key = getFunctionToolLookupKeyForTool(tool);
    if (key) {
      lookup.set(key, tool);
    }
  }
  return lookup;
}

/** @internal */
export function resolveFunctionToolCall<TTool>(
  toolCall: MaybeToolCallWithNamespace,
  availableTools: ReadonlyMap<FunctionToolLookupKey, TTool>,
): TTool | undefined {
  const key = getFunctionToolLookupKeyForCall(toolCall);
  const directMatch = key ? availableTools.get(key) : undefined;
  if (directMatch || getToolCallNamespace(toolCall)) {
    return directMatch;
  }

  const name = getToolCallName(toolCall);
  const deferredKey = name
    ? encodeFunctionToolLookupKey(['deferred_top_level', name])
    : undefined;
  const deferredMatch = deferredKey
    ? availableTools.get(deferredKey)
    : undefined;
  if (deferredMatch || !name) {
    return deferredMatch;
  }

  let flattenedNamespaceMatch: TTool | undefined;
  for (const tool of availableTools.values()) {
    if (
      !getExplicitFunctionToolNamespace(tool) ||
      getFunctionToolQualifiedName(tool) !== name
    ) {
      continue;
    }
    if (flattenedNamespaceMatch && flattenedNamespaceMatch !== tool) {
      return undefined;
    }
    flattenedNamespaceMatch = tool;
  }
  return flattenedNamespaceMatch;
}

/** @internal */
export function getFunctionToolStateKey(
  tool: Pick<FunctionTool<any, any, any>, 'name'> | unknown,
): string | undefined {
  const name = getFunctionToolName(tool);
  if (!name) {
    return undefined;
  }
  return getFunctionToolLookupKeyForTool(tool);
}

/** @internal */
export function getFunctionToolLegacyStateKeyFromStateKey(
  stateKey: string,
): string | undefined {
  let parts: unknown;
  try {
    parts = JSON.parse(stateKey);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parts)) {
    return undefined;
  }
  if (
    (parts[0] === 'bare' || parts[0] === 'deferred_top_level') &&
    parts.length === 2 &&
    isNonEmptyString(parts[1])
  ) {
    return parts[1];
  }
  if (
    parts[0] === 'namespaced' &&
    parts.length === 3 &&
    isNonEmptyString(parts[1]) &&
    isNonEmptyString(parts[2])
  ) {
    return toolQualifiedName(parts[2], parts[1]);
  }
  return undefined;
}

/** @internal */
export function getFunctionToolStateKeyForCall(
  toolCall: MaybeToolCallWithNamespace,
  fallbackName?: string,
): string | undefined {
  const name = getToolCallName(toolCall);
  const namespace = getToolCallNamespace(toolCall);
  return (
    getFunctionToolLookupKey(name ?? fallbackName, namespace) ?? fallbackName
  );
}

/** @internal */
export function getFunctionToolStateKeyForResolvedCall(
  toolCall: MaybeToolCallWithNamespace,
  tool: Pick<FunctionTool<any, any, any>, 'name'> | unknown,
  resolvedToolStateKey = getFunctionToolStateKey(tool),
): string | undefined {
  const callStateKey = getFunctionToolStateKeyForCall(toolCall);
  if (!callStateKey || !resolvedToolStateKey) {
    return undefined;
  }
  if (callStateKey === resolvedToolStateKey) {
    return resolvedToolStateKey;
  }

  return !getToolCallNamespace(toolCall) &&
    isDeferredTopLevelFunctionTool(tool) &&
    getToolCallName(toolCall) === getFunctionToolName(tool)
    ? resolvedToolStateKey
    : undefined;
}

/** @internal */
export function getFunctionToolStateKeys(
  tool: Pick<FunctionTool<any, any, any>, 'name'> | unknown,
  availableTools: readonly unknown[] = [],
): string[] {
  const primary = getFunctionToolStateKey(tool);
  if (!primary) {
    return [];
  }
  const name = getFunctionToolName(tool);
  if (!name) {
    return [primary];
  }
  const legacyKey = getFunctionToolLegacyStateKey(tool);
  if (!legacyKey || legacyKey === primary) {
    return [primary];
  }
  const hasLegacyCollision = availableTools.some(
    (candidate) =>
      candidate !== tool &&
      getFunctionToolLegacyStateKey(candidate) === legacyKey &&
      getFunctionToolStateKey(candidate) !== primary,
  );
  return hasLegacyCollision ? [primary] : [primary, legacyKey];
}

function getFunctionToolLegacyStateKey(tool: unknown): string | undefined {
  const name = getFunctionToolName(tool);
  if (!name) {
    return undefined;
  }
  const namespace = getExplicitFunctionToolNamespace(tool);
  return namespace ? toolQualifiedName(name, namespace) : name;
}

export function getExplicitFunctionToolNamespace(
  tool: unknown,
): string | undefined {
  const candidate = tool as MaybeFunctionToolWithNamespaceMetadata;
  return isNonEmptyString(candidate?.[FUNCTION_TOOL_NAMESPACE])
    ? candidate[FUNCTION_TOOL_NAMESPACE]
    : undefined;
}

export function getFunctionToolNamespace(tool: unknown): string | undefined {
  return getExplicitFunctionToolNamespace(tool);
}

export function normalizeFunctionToolCallForStorage(
  toolCall: FunctionCallItem,
  tool: FunctionTool<any>,
): FunctionCallItem {
  const namespace = getToolCallNamespace(toolCall);
  const explicitNamespace = getFunctionToolNamespace(tool);
  const qualifiedToolName = getFunctionToolQualifiedName(tool);

  if (
    namespace ||
    !explicitNamespace ||
    !qualifiedToolName ||
    toolCall.name !== qualifiedToolName
  ) {
    return toolCall;
  }

  return {
    ...toolCall,
    name: tool.name,
    namespace: explicitNamespace,
  };
}

export function getFunctionToolNamespaceDescription(
  tool: unknown,
): string | undefined {
  const candidate = tool as MaybeFunctionToolWithNamespaceMetadata;
  return isNonEmptyString(candidate?.[FUNCTION_TOOL_NAMESPACE_DESCRIPTION])
    ? candidate[FUNCTION_TOOL_NAMESPACE_DESCRIPTION]
    : undefined;
}

export function getFunctionToolQualifiedName(
  tool: Pick<FunctionTool<any, any, any>, 'name'> | unknown,
): string | undefined {
  const candidate = tool as MaybeFunctionToolWithNamespaceMetadata;
  return toolQualifiedName(
    isNonEmptyString(candidate?.name) ? candidate.name : undefined,
    getFunctionToolNamespace(tool),
  );
}

export function getFunctionToolDisplayName(
  tool: Pick<FunctionTool<any, any, any>, 'name'> | unknown,
): string | undefined {
  const candidate = tool as MaybeFunctionToolWithNamespaceMetadata;
  return toolDisplayName(
    isNonEmptyString(candidate?.name) ? candidate.name : undefined,
    getFunctionToolNamespace(tool),
  );
}

export function matchesFunctionToolName(
  tool: Pick<FunctionTool<any, any, any>, 'name'> | unknown,
  candidate: string | undefined,
): boolean {
  if (!isNonEmptyString(candidate)) {
    return false;
  }

  const bareName = getFunctionToolName(tool);
  if (bareName === candidate) {
    return true;
  }

  return getFunctionToolQualifiedName(tool) === candidate;
}

function getFunctionToolName(
  tool: Pick<FunctionTool<any, any, any>, 'name'> | unknown,
): string | undefined {
  const candidate = tool as MaybeFunctionToolWithNamespaceMetadata;
  return isNonEmptyString(candidate?.name) ? candidate.name : undefined;
}
