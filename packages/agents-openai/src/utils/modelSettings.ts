type PromptCacheRetention =
  'in-memory' | 'in_memory' | '24h' | null | undefined;

// Request-body spreads copy own enumerable fields, including explicit undefined.
export function hasRequestBodyField(body: unknown, key: string): boolean {
  return body != null && Object.prototype.propertyIsEnumerable.call(body, key);
}

export function normalizePromptCacheRetention(
  value: PromptCacheRetention,
): 'in_memory' | '24h' | null | undefined {
  return value === 'in-memory' ? 'in_memory' : value;
}
