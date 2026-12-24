// Keep CommonJS and ESM bindings together when the host permits global registration.
export function sharedRegistry<T extends object>(
  name: string,
  create: () => T,
): T {
  const key = Symbol.for('openai.agents.core.' + name);
  const scope = globalThis as typeof globalThis & Record<symbol, T | undefined>;
  const existing = scope[key];
  if (existing) return existing;
  const value = create();
  if (Object.isExtensible(scope)) {
    Object.defineProperty(scope, key, { value });
  }
  return value;
}
