import { isProxy } from '@openai/agents-core/_shims';
import { UserError } from '../errors';

/** Internal configuration failure that must not become a manual approval. */
export class FunctionToolApprovalInputError extends UserError {
  constructor() {
    super(
      'Conditional tool approval requires copyable plain normalized input. Return plain data from the schema and resolve application objects inside execute.',
    );
  }
}

/**
 * Copy plain data for approval or execution without exposing retained input.
 * Reject other schema outputs before approval; validation must not run again
 * merely to obtain a second, potentially different, approval value.
 *
 * Shared by SDK runners through the internal utilities entry point.
 */
export function getFunctionToolApprovalInput(value: unknown): unknown {
  try {
    return copyPlainInput(value, false);
  } catch {
    throw new FunctionToolApprovalInputError();
  }
}

/** Make a complete display snapshot or omit it without affecting approval. */
export function snapshotPreparedArguments(
  value: unknown,
): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return undefined;
    return copyPlainInput(value, true) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function copyPlainInput(value: unknown, preview: boolean): unknown {
  const unsupported = Symbol('unsupported approval input');
  const copies = new Map<object, object>();
  const copy = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object') {
      if (
        typeof input === 'function' ||
        typeof input === 'symbol' ||
        (preview &&
          (input === undefined ||
            typeof input === 'bigint' ||
            (typeof input === 'number' && !Number.isFinite(input))))
      ) {
        throw unsupported;
      }
      return input;
    }
    if (preview && isProxy?.(input) !== false) throw unsupported;
    const prototype = Object.getPrototypeOf(input);
    const array = Array.isArray(input);
    if (
      array
        ? prototype !== Array.prototype
        : prototype !== Object.prototype && prototype !== null
    ) {
      throw unsupported;
    }
    const existing = copies.get(input);
    if (existing) {
      if (preview) throw unsupported;
      return existing;
    }
    const result = array ? [] : Object.create(prototype);
    copies.set(input, result);
    const keys = Reflect.ownKeys(input);
    if (preview && array && keys.length !== input.length + 1) throw unsupported;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
      if (preview && !(array && key === 'length')) {
        // Arrays must have dense indices and no extra properties.
        if (
          typeof key !== 'string' ||
          !descriptor.enumerable ||
          (array && key !== String(result.length))
        )
          throw unsupported;
      }
      if (!('value' in descriptor)) {
        throw unsupported;
      }
      Object.defineProperty(result, key, {
        ...descriptor,
        value: copy(descriptor.value),
      });
    }
    if (!Object.isExtensible(input)) Object.preventExtensions(result);
    return result;
  };
  return copy(value);
}
