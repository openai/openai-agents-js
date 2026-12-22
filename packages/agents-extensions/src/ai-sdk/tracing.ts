import {
  withGenerationSpan,
  type GenerationSpanData,
  type ModelRequest,
  type Span,
} from '@openai/agents';
import type { LanguageModelV2CallOptionsCompat } from './modelTypes';

export function withOptionalGenerationSpan<T>(
  tracing: ModelRequest['tracing'],
  generate: (span?: Span<GenerationSpanData>) => Promise<T>,
): Promise<T> {
  return tracing ? withGenerationSpan(generate) : generate();
}

// Only read data properties. Capturing a trace must not run user getters.
function own(object: object, key: string | number): unknown {
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    Number.isFinite(value)
  );
}

// JSON Schema allows arbitrary extensions at every level. Copy only recognized
// schema positions, never opaque values, defaults, examples, or serialization hooks.
function snapshotSchema(input: unknown): unknown {
  // Bound expansion of cyclic or heavily shared schemas. The model still gets
  // its original input if the schema is too large to trace.
  let remaining = 10_000;
  function spend(count: number) {
    remaining -= count;
    if (remaining < 0) throw new RangeError('Schema too large to trace');
  }
  function values(array: unknown[]): unknown[] {
    const length = array.length;
    spend(length);
    return Array.from({ length }, (_, i) => own(array, i));
  }
  function visit(schema: unknown, depth: number): unknown {
    if (typeof schema === 'boolean') return schema;
    if (!isRecord(schema)) return undefined;
    if (depth > 100) throw new RangeError('Schema too deep to trace');
    const keys = Object.keys(schema);
    spend(keys.length + 1);
    const result: Record<string, unknown> = {};
    for (const key of keys) {
      const value = own(schema, key);
      switch (key) {
        case 'type':
          if (typeof value === 'string') result.type = value;
          else if (Array.isArray(value)) {
            const types = values(value);
            if (types.every((t) => typeof t === 'string')) result.type = types;
          }
          break;
        case '$anchor':
        case '$dynamicAnchor':
        case 'title':
        case 'description':
        case 'format':
        case 'pattern':
          if (typeof value === 'string') result[key] = value;
          break;
        case '$ref':
        case '$dynamicRef':
          if (typeof value === 'string' && value.startsWith('#')) {
            result[key] = value;
          }
          break;
        case 'minimum':
        case 'maximum':
        case 'exclusiveMinimum':
        case 'exclusiveMaximum':
        case 'multipleOf':
        case 'minLength':
        case 'maxLength':
        case 'minItems':
        case 'maxItems':
        case 'minProperties':
        case 'maxProperties':
        case 'minContains':
        case 'maxContains':
          if (Number.isFinite(value)) result[key] = value;
          break;
        case 'uniqueItems':
          if (typeof value === 'boolean') result[key] = value;
          break;
        case 'const':
          if (isScalar(value)) result[key] = value;
          break;
        case 'enum':
        case 'required':
          if (Array.isArray(value)) {
            const list = values(value);
            if (
              list.every((v) =>
                key === 'enum' ? isScalar(v) : typeof v === 'string',
              )
            ) {
              result[key] = list;
            }
          }
          break;
        case 'properties':
        case 'patternProperties':
        case '$defs':
        case 'definitions':
        case 'dependentSchemas':
          if (isRecord(value)) {
            const names = Object.keys(value);
            spend(names.length);
            result[key] = Object.fromEntries(
              names.flatMap((name) => {
                const child = visit(own(value, name), depth + 1);
                return child === undefined ? [] : [[name, child]];
              }),
            );
          }
          break;
        case 'allOf':
        case 'anyOf':
        case 'oneOf':
        case 'prefixItems':
        case 'items':
          if (Array.isArray(value)) {
            const children = values(value).map((item) =>
              visit(item, depth + 1),
            );
            if (children.every((child) => child !== undefined)) {
              result[key] = children;
            }
          } else if (key === 'items') {
            const child = visit(value, depth + 1);
            if (child !== undefined) result[key] = child;
          }
          break;
        case 'additionalProperties':
        case 'additionalItems':
        case 'propertyNames':
        case 'contains':
        case 'unevaluatedProperties':
        case 'unevaluatedItems':
        case 'not':
        case 'if':
        case 'then':
        case 'else': {
          const child = visit(value, depth + 1);
          if (child !== undefined) result[key] = child;
          break;
        }
      }
    }
    return result;
  }
  try {
    return visit(input, 0);
  } catch {
    return undefined;
  }
}

// Snapshot the final function and handoff definitions before provider dispatch.
// Provider tools can carry credentials in their arguments and are never traced.
export function recordOfferedTools(
  span: Span<GenerationSpanData> | undefined,
  tracing: ModelRequest['tracing'],
  tools: LanguageModelV2CallOptionsCompat['tools'],
): void {
  // Both paths have started the span. No-op spans stay unstarted across SDK copies.
  if (!span?.startedAt || tracing !== true) return;
  try {
    if (!Array.isArray(tools)) return;
    const definitions: Record<string, unknown>[] = [];
    for (let i = 0; i < tools.length; i++) {
      const tool = own(tools, i);
      if (!isRecord(tool) || own(tool, 'type') !== 'function') continue;
      const name = own(tool, 'name');
      if (typeof name !== 'string') continue;
      const definition: Record<string, unknown> = { type: 'function', name };
      const description = own(tool, 'description');
      if (typeof description === 'string') definition.description = description;
      const strict = own(tool, 'strict');
      if (typeof strict === 'boolean') definition.strict = strict;
      const schema = snapshotSchema(own(tool, 'inputSchema'));
      if (schema !== undefined) definition.inputSchema = schema;
      definitions.push(definition);
    }
    if (definitions.length) span.spanData.tools = definitions;
  } catch {
    // A provider-specific value that cannot be inspected must not prevent dispatch.
  }
}
