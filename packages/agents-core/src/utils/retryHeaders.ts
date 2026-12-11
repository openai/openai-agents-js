// A custom fetch (for example, Undici) can use a different Headers constructor.
// A plain header record or Map must not be mistaken for Fetch retry advice.
export function getFetchHeaderReader(
  value: unknown,
): ((name: string) => string | undefined) | undefined {
  if (!value || typeof value !== 'object') return undefined;
  try {
    if (
      !(typeof Headers !== 'undefined' && value instanceof Headers) &&
      Object.prototype.toString.call(value) !== '[object Headers]'
    ) {
      return undefined;
    }
    const get = 'get' in value ? value.get : undefined;
    if (typeof get !== 'function') return undefined;
    return (name) => {
      try {
        const result = get.call(value, name);
        return typeof result === 'string' ? result : undefined;
      } catch {
        return undefined;
      }
    };
  } catch {
    return undefined;
  }
}
