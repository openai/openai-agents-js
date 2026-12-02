import { ModelSettings } from '../model';

const NESTED_MODEL_SETTINGS_MERGE_KEYS = [
  'reasoning',
  'text',
  'promptCacheOptions',
] as const;

function isPlainObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeRetrySettings(
  targetRecord: Record<string, unknown>,
  inheritedRecord: Record<string, unknown>,
  overrideRecord: Record<string, unknown>,
): void {
  if (
    !isPlainObjectLike(inheritedRecord.retry) ||
    !isPlainObjectLike(overrideRecord.retry)
  ) {
    return;
  }

  const inheritedRetry = inheritedRecord.retry;
  const overrideRetry = overrideRecord.retry;
  const mergedRetry = {
    ...inheritedRetry,
    ...overrideRetry,
  };

  if (
    isPlainObjectLike(inheritedRetry.backoff) &&
    isPlainObjectLike(overrideRetry.backoff)
  ) {
    mergedRetry.backoff = {
      ...inheritedRetry.backoff,
      ...overrideRetry.backoff,
    };
  }

  targetRecord.retry = mergedRetry;
}

export function mergeModelSettings(
  inheritedModelSettings?: ModelSettings,
  overrideModelSettings?: ModelSettings,
  {
    mergeBase = inheritedModelSettings,
    ownOverrides = overrideModelSettings,
  }: { mergeBase?: ModelSettings; ownOverrides?: ModelSettings } = {},
): ModelSettings {
  const mergedModelSettings: ModelSettings = {
    ...inheritedModelSettings,
    ...ownOverrides,
  };

  if (!inheritedModelSettings || !overrideModelSettings || !mergeBase) {
    return mergedModelSettings;
  }

  const inheritedModelSettingsRecord = inheritedModelSettings as Record<
    string,
    unknown
  >;
  const overrideModelSettingsRecord = overrideModelSettings as Record<
    string,
    unknown
  >;
  const mergedModelSettingsRecord = mergedModelSettings as Record<
    string,
    unknown
  >;

  // The original defaults determine which caller groups were merged. Only
  // the values in that merge come from the selected model's defaults.
  for (const key of NESTED_MODEL_SETTINGS_MERGE_KEYS) {
    if (
      isPlainObjectLike(mergeBase[key]) &&
      isPlainObjectLike(overrideModelSettings[key])
    ) {
      mergedModelSettingsRecord[key] = {
        ...inheritedModelSettings[key],
        ...overrideModelSettings[key],
      };
    }
  }
  mergeRetrySettings(
    mergedModelSettingsRecord,
    inheritedModelSettingsRecord,
    overrideModelSettingsRecord,
  );

  return mergedModelSettings;
}
