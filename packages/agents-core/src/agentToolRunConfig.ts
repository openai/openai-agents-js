import {
  parentSnapshotsKey,
  type ParentSnapshots,
} from './sandbox/internal/snapshotPersistence';
import type { RemoteSnapshotStore } from './sandbox/snapshot';
import type { RunConfig } from './run';
import type { Model } from './model';
import { mergeModelSettings } from './runner/modelSettingsMerge';
import { mergeTracingConfig } from './tracing/config';
import type { Span } from './tracing/spans';

const TRANSPORT_OVERRIDE_PROVIDER_DATA_ALIAS_KEYS = [
  ['extra_headers', 'extraHeaders'],
  ['extra_query', 'extraQuery'],
  ['extra_body', 'extraBody'],
] as const;
// Runner and tool adapters can load separate CJS/ESM copies of core.
const AGENT_TOOL_PARENT_RUN_CONFIG_SYMBOL = Symbol.for(
  'openai.agents.agentToolParentRunConfig',
);
const TOOL_CALL_PARENT_SPAN_SYMBOL = Symbol('openai.agents.toolCallParentSpan');

function isPlainObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export const snapshotsForAgentTool = Symbol('snapshotsForAgentTool');

// Share claims across concurrent and queued agent tools in the same turn.
export function siblingSnapshots(resuming: boolean): ParentSnapshots {
  const owners = new WeakMap<RemoteSnapshotStore, Map<string, object>>();
  return (store, id, workspace, previousId) => {
    if (workspace === 'resume') return false;
    // An unopened sibling or a timed-out write can still own a name after
    // approval. Only the workspace already using it may publish there.
    if (resuming && previousId !== id) return true;
    let claims = owners.get(store);
    if (!claims) owners.set(store, (claims = new Map()));
    const owner = claims.get(id);
    if (owner) return owner !== workspace;
    // Both save and retirement consult this guard before awaiting the store.
    claims.set(id, workspace);
    return false;
  };
}

export function setAgentToolParentRunConfigOnDetails(
  details: object,
  parentRunConfig:
    | (Partial<RunConfig> & {
        [snapshotsForAgentTool]?: () => ParentSnapshots | undefined;
      })
    | undefined,
  siblings?: ParentSnapshots,
): void {
  const ancestors = parentRunConfig?.[snapshotsForAgentTool]?.();
  const reserved: ParentSnapshots | undefined =
    ancestors && siblings
      ? (...args) => ancestors(...args) || siblings(...args)
      : (ancestors ?? siblings);
  if (reserved)
    Object.defineProperty(details, parentSnapshotsKey, { value: reserved });
  const safeParentRunConfig = {
    ...getInheritedAgentToolRunConfig(parentRunConfig, undefined),
    // The invoking tool needs this policy even though nested runners do not inherit it.
    ...(typeof parentRunConfig?.traceIncludeSensitiveData !== 'undefined'
      ? { traceIncludeSensitiveData: parentRunConfig.traceIncludeSensitiveData }
      : {}),
  };
  if (Object.keys(safeParentRunConfig).length === 0) {
    return;
  }

  Object.defineProperty(details, AGENT_TOOL_PARENT_RUN_CONFIG_SYMBOL, {
    value: safeParentRunConfig,
    enumerable: false,
    configurable: true,
    writable: false,
  });
}

export function getAgentToolParentRunConfigFromDetails(
  details: unknown,
): Partial<RunConfig> | undefined {
  if (!details || typeof details !== 'object') {
    return undefined;
  }

  const detailsRecord = details as Record<PropertyKey, unknown>;
  const internalParentRunConfig =
    detailsRecord[AGENT_TOOL_PARENT_RUN_CONFIG_SYMBOL];
  if (typeof internalParentRunConfig !== 'undefined') {
    return internalParentRunConfig as Partial<RunConfig>;
  }

  // Backward compatibility for direct/manual tool invocation tests and callers.
  const legacyParentRunConfig = detailsRecord.parentRunConfig;
  return isPlainObjectLike(legacyParentRunConfig)
    ? (legacyParentRunConfig as Partial<RunConfig>)
    : undefined;
}

export function setToolCallParentSpanOnDetails(
  details: object,
  parent: Span<any> | undefined,
): void {
  if (!parent) {
    return;
  }
  Object.defineProperty(details, TOOL_CALL_PARENT_SPAN_SYMBOL, {
    value: parent,
    enumerable: false,
    configurable: true,
    writable: false,
  });
}

export function getToolCallParentSpanFromDetails(
  details: unknown,
): Span<any> | undefined {
  if (!details || typeof details !== 'object') {
    return undefined;
  }
  return (details as Record<PropertyKey, unknown>)[
    TOOL_CALL_PARENT_SPAN_SYMBOL
  ] as Span<any> | undefined;
}

function getSafeInheritedAgentToolModelSettings(
  modelSettings: Partial<RunConfig>['modelSettings'],
  explicitModel: string | Model | undefined,
): Partial<RunConfig>['modelSettings'] | undefined {
  if (!modelSettings) {
    return undefined;
  }

  // Tool-selection settings are specific to the outer agent/tool set and can
  // break nested Agent.asTool runs when inherited blindly.
  const {
    toolChoice: _toolChoice,
    parallelToolCalls: _parallelToolCalls,
    ...safeModelSettings
  } = modelSettings;

  if (safeModelSettings.reasoning?.experimental?.persistent) {
    const { experimental: _experimental, ...reasoning } =
      safeModelSettings.reasoning;
    safeModelSettings.reasoning = reasoning;
  }
  // An explicit Model owns its client. Parent transport overrides must be
  // supplied explicitly again when crossing that boundary.
  if (typeof explicitModel === 'object' && safeModelSettings.providerData) {
    const providerData = { ...safeModelSettings.providerData };
    for (const aliases of TRANSPORT_OVERRIDE_PROVIDER_DATA_ALIAS_KEYS) {
      for (const key of aliases) {
        delete providerData[key];
      }
    }
    safeModelSettings.providerData = providerData;
  }

  return Object.keys(safeModelSettings).length > 0
    ? safeModelSettings
    : undefined;
}

function mergeNestedObjectMap(
  targetRecord: Record<string, unknown>,
  inheritedRecord: Record<string, unknown>,
  overrideRecord: Record<string, unknown>,
  key: string,
): void {
  if (
    isPlainObjectLike(inheritedRecord[key]) &&
    isPlainObjectLike(overrideRecord[key])
  ) {
    targetRecord[key] = {
      ...inheritedRecord[key],
      ...overrideRecord[key],
    };
  }
}

function getMergedProviderDataAliasMap(
  providerData: Record<string, unknown>,
  firstKey: string,
  secondKey: string,
): Record<string, unknown> | undefined {
  const firstValue = providerData[firstKey];
  const secondValue = providerData[secondKey];
  const hasFirst = typeof firstValue !== 'undefined';
  const hasSecond = typeof secondValue !== 'undefined';

  if (!hasFirst && !hasSecond) {
    return undefined;
  }

  if (
    (hasFirst && !isPlainObjectLike(firstValue)) ||
    (hasSecond && !isPlainObjectLike(secondValue))
  ) {
    return undefined;
  }

  return {
    ...(hasFirst ? (firstValue as Record<string, unknown>) : {}),
    ...(hasSecond ? (secondValue as Record<string, unknown>) : {}),
  };
}

function mergeTransportOverrideAliasMaps(
  targetProviderData: Record<string, unknown>,
  inheritedProviderData: Record<string, unknown>,
  toolProviderData: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
): void {
  const inheritedMerged = getMergedProviderDataAliasMap(
    inheritedProviderData,
    snakeKey,
    camelKey,
  );
  const toolMerged = getMergedProviderDataAliasMap(
    toolProviderData,
    snakeKey,
    camelKey,
  );

  if (!inheritedMerged || !toolMerged) {
    return;
  }

  const mergedAliasMap = {
    ...inheritedMerged,
    ...toolMerged,
  };

  const aliasKeys = [snakeKey, camelKey] as const;
  for (const aliasKey of aliasKeys) {
    if (
      hasOwn(inheritedProviderData, aliasKey) ||
      hasOwn(toolProviderData, aliasKey)
    ) {
      targetProviderData[aliasKey] = mergedAliasMap;
    }
  }
}

function mergeAgentToolProviderData(
  inheritedProviderData: Record<string, unknown>,
  toolProviderData: Record<string, unknown>,
): Record<string, unknown> {
  const mergedProviderData: Record<string, unknown> = {
    ...inheritedProviderData,
    ...toolProviderData,
  };

  for (const [
    snakeKey,
    camelKey,
  ] of TRANSPORT_OVERRIDE_PROVIDER_DATA_ALIAS_KEYS) {
    mergeNestedObjectMap(
      mergedProviderData,
      inheritedProviderData,
      toolProviderData,
      snakeKey,
    );
    mergeNestedObjectMap(
      mergedProviderData,
      inheritedProviderData,
      toolProviderData,
      camelKey,
    );
  }

  for (const [
    snakeKey,
    camelKey,
  ] of TRANSPORT_OVERRIDE_PROVIDER_DATA_ALIAS_KEYS) {
    mergeTransportOverrideAliasMaps(
      mergedProviderData,
      inheritedProviderData,
      toolProviderData,
      snakeKey,
      camelKey,
    );
  }

  return mergedProviderData;
}

function mergeAgentToolModelSettings(
  inheritedRunConfig: Partial<RunConfig>,
  toolRunConfigOverride: Partial<RunConfig>,
): Partial<RunConfig>['modelSettings'] | undefined {
  const inheritedModelSettings = inheritedRunConfig.modelSettings;
  const toolModelSettings = toolRunConfigOverride.modelSettings;
  const hasToolModelSettingsOverride = hasOwn(
    toolRunConfigOverride,
    'modelSettings',
  );

  if (
    !inheritedModelSettings ||
    !hasToolModelSettingsOverride ||
    !toolModelSettings
  ) {
    return undefined;
  }

  const mergedModelSettings = mergeModelSettings(
    inheritedModelSettings,
    toolModelSettings,
  ) as Record<string, unknown>;

  const inheritedProviderData = inheritedModelSettings.providerData;
  const toolProviderData = toolModelSettings.providerData;
  const hasToolProviderDataOverride = hasOwn(toolModelSettings, 'providerData');

  if (
    hasToolProviderDataOverride &&
    isPlainObjectLike(inheritedProviderData) &&
    isPlainObjectLike(toolProviderData)
  ) {
    mergedModelSettings.providerData = mergeAgentToolProviderData(
      inheritedProviderData,
      toolProviderData,
    );
  }

  return mergedModelSettings as Partial<RunConfig>['modelSettings'];
}

export function getInheritedAgentToolRunConfig(
  parentRunConfig: Partial<RunConfig> | undefined,
  toolRunConfigOverride: Partial<RunConfig> | undefined,
  explicitModel?: string | Model,
): Partial<RunConfig> | undefined {
  if (!parentRunConfig) {
    return undefined;
  }

  const inheritedRunConfig: Partial<RunConfig> = {};
  const overridesModelProvider =
    typeof toolRunConfigOverride?.modelProvider !== 'undefined';

  if (typeof parentRunConfig.modelProvider !== 'undefined') {
    inheritedRunConfig.modelProvider = parentRunConfig.modelProvider;
  }
  if (!overridesModelProvider && typeof parentRunConfig.model !== 'undefined') {
    inheritedRunConfig.model = parentRunConfig.model;
  }
  if (
    !overridesModelProvider &&
    typeof parentRunConfig.modelSettings !== 'undefined'
  ) {
    const inheritedModelSettings = getSafeInheritedAgentToolModelSettings(
      parentRunConfig.modelSettings,
      explicitModel,
    );
    if (typeof inheritedModelSettings !== 'undefined') {
      inheritedRunConfig.modelSettings = inheritedModelSettings;
    }
  }
  if (typeof parentRunConfig.sandbox !== 'undefined') {
    inheritedRunConfig.sandbox = parentRunConfig.sandbox;
  }
  if (typeof parentRunConfig.toolExecution !== 'undefined') {
    inheritedRunConfig.toolExecution = parentRunConfig.toolExecution;
  }
  if (typeof parentRunConfig.toolNotFoundBehavior !== 'undefined') {
    inheritedRunConfig.toolNotFoundBehavior =
      parentRunConfig.toolNotFoundBehavior;
  }
  if (typeof parentRunConfig.toolNameCollisionPolicy !== 'undefined') {
    inheritedRunConfig.toolNameCollisionPolicy =
      parentRunConfig.toolNameCollisionPolicy;
  }
  if (typeof parentRunConfig.tracing !== 'undefined') {
    inheritedRunConfig.tracing = parentRunConfig.tracing;
  }
  if (
    typeof parentRunConfig.tracingDisabled !== 'undefined' &&
    typeof toolRunConfigOverride?.tracingDisabled === 'undefined'
  ) {
    inheritedRunConfig.tracingDisabled = parentRunConfig.tracingDisabled;
  }

  return Object.keys(inheritedRunConfig).length > 0
    ? inheritedRunConfig
    : undefined;
}

export function mergeAgentToolRunConfig(
  inheritedRunConfig: Partial<RunConfig> | undefined,
  toolRunConfigOverride: Partial<RunConfig> | undefined,
): Partial<RunConfig> {
  if (!inheritedRunConfig) {
    return toolRunConfigOverride ?? {};
  }
  if (!toolRunConfigOverride) {
    return inheritedRunConfig;
  }

  const mergedRunConfig: Partial<RunConfig> = {
    ...inheritedRunConfig,
    ...toolRunConfigOverride,
  };
  const mergedModelSettings = mergeAgentToolModelSettings(
    inheritedRunConfig,
    toolRunConfigOverride,
  );
  if (typeof mergedModelSettings !== 'undefined') {
    mergedRunConfig.modelSettings = mergedModelSettings;
  }
  const mergedTracing = mergeTracingConfig(
    inheritedRunConfig.tracing,
    toolRunConfigOverride.tracing,
  );
  if (typeof mergedTracing !== 'undefined') {
    mergedRunConfig.tracing = mergedTracing;
  }

  return mergedRunConfig;
}
