import { zodResponsesFunction, zodTextFormat } from 'openai/helpers/zod';
import { UserError } from '../errors';
import type { ToolInputParameters } from '../tool';
import { JsonObjectSchema, JsonSchemaDefinition, TextOutput } from '../types';
import { isZodObject } from './typeGuards';
import type { AgentOutputType } from '../agent';
import {
  zodJsonSchemaCompat,
  zodJsonSchemaCompatForOpenAIStrict,
  assertLosslessOpenAIStrictZodSchemaConversion,
  hasJsonSchemaObjectShape,
  mergeJsonSchemaDescriptions,
} from './zodJsonSchemaCompat';
import type { ZodObjectLike } from './zodCompat';
import { asZodType } from './zodCompat';
import {
  prepareOpenAIStrictToolSchema,
  stripStrictNullsForZodSchema,
  toOpenAIStrictToolSchema,
} from './strictToolSchema';
import {
  assertStandardSchemaObjectRoot,
  hasStandardSchemaMarker,
  isStandardSchemaWithJSON,
  standardSchemaToJsonSchema,
  validateStandardSchema,
  unsupportedStandardSchemaError,
} from './standardSchema';

// TypeScript struggles to infer the heavily generic types returned by the OpenAI
// helpers, so we provide minimal wrappers that sidestep the deep instantiation.
type MinimalParseableResponseTool = {
  parameters: unknown;
  $parseRaw: (input: string) => unknown;
};

type ZodResponsesFunctionOptions = {
  name: string;
  parameters: unknown;
  function?: (...args: any[]) => unknown;
  description?: string;
};

const zodResponsesFunctionCompat: (
  options: ZodResponsesFunctionOptions,
) => MinimalParseableResponseTool = zodResponsesFunction as unknown as (
  options: ZodResponsesFunctionOptions,
) => MinimalParseableResponseTool;

type MinimalParseableTextFormat = {
  type: 'json_schema';
  name: string;
  strict?: boolean;
  schema: unknown;
};

// The `.schema` payload is all we need, so a lightweight signature keeps the compiler happy.
const zodTextFormatCompat: (
  zodObject: unknown,
  name: string,
  props?: unknown,
) => MinimalParseableTextFormat = zodTextFormat as unknown as (
  zodObject: unknown,
  name: string,
  props?: unknown,
) => MinimalParseableTextFormat;

export type FunctionToolName = string & { __brand?: 'ToolName' } & {
  readonly __pattern?: '^[a-zA-Z0-9_]+$';
};

// openai/helpers/zod cannot emit strict schemas for every Zod runtime
// (notably Zod v4), so we delegate to a small local converter living in
// zodJsonSchemaCompat.ts whenever its output is missing the required JSON Schema bits.
function buildJsonSchemaFromZod(
  inputType: ZodObjectLike,
): JsonObjectSchema<any> | undefined {
  return zodJsonSchemaCompat(inputType);
}

/**
 * Convert a string to a function tool name by replacing spaces with underscores and
 * non-alphanumeric characters with underscores.
 * @param name - The name of the tool.
 * @returns The function tool name.
 */
export function toFunctionToolName(name: string): FunctionToolName {
  // Replace spaces with underscores
  name = name.replace(/\s/g, '_');

  // Replace non-alphanumeric characters with underscores
  name = name.replace(/[^a-zA-Z0-9]/g, '_');

  // Ensure the name is not empty
  if (name.length === 0) {
    throw new Error('Tool name cannot be empty');
  }

  return name as FunctionToolName;
}

// RunState sorts same-name agents by their tools' parameter schemas. Keep the
// released fallback for that comparison, including across ESM and CJS copies.
const RUN_STATE_PARAMETERS = Symbol.for(
  'openai.agents.core.runStateParameters',
);

export function getRunStateParameters(parameters: unknown): unknown {
  if (typeof parameters !== 'object' || parameters === null) return parameters;
  return (
    Object.getOwnPropertyDescriptor(parameters, RUN_STATE_PARAMETERS)?.value ??
    parameters
  );
}

/**
 * Get the schema and parser from an input type. Supported Standard Schema and Zod values are
 * converted to JSON Schema and retain runtime validation. Plain JSON Schema values use JSON.parse.
 * @param inputType - The input type to get the schema and parser from.
 * @param name - The name of the tool.
 * @returns The schema and parser.
 */
export function getSchemaAndParserFromInputType<T extends ToolInputParameters>(
  inputType: T,
  name: string,
  options: {
    strict?: boolean;
    usage?: 'functionParameters' | 'parsedValue';
  } = {},
): {
  schema: JsonObjectSchema<any>;
  parser: (input: string) => any | Promise<any>;
} {
  const parser = (input: string) => JSON.parse(input);

  if (isZodObject(inputType)) {
    const useFallback = (originalError?: unknown) => {
      // Tool results and nested agent prompts describe parsed values.
      // Defaults and catch handlers can bypass input constraints.
      const strictFallback = options.strict
        ? zodJsonSchemaCompatForOpenAIStrict(
            inputType,
            options.usage !== 'parsedValue',
          )
        : undefined;
      if (
        strictFallback?.loweredObjectIntersection ||
        strictFallback?.loweredPrimitiveIntersection
      ) {
        assertLosslessOpenAIStrictZodSchemaConversion(strictFallback);
      }
      const fallbackSchema = options.strict
        ? strictFallback?.schema
        : buildJsonSchemaFromZod(inputType);
      if (fallbackSchema) {
        const schema = options.strict
          ? toOpenAIStrictToolSchema(fallbackSchema)
          : fallbackSchema;
        if (strictFallback && options.usage === 'functionParameters') {
          // Only the local fallback changed. Preserve existing constraints on
          // plain JSON Schema and schemas produced by the upstream helper.
          const previous = zodJsonSchemaCompatForOpenAIStrict(inputType);
          if (previous) {
            Object.defineProperty(schema, RUN_STATE_PARAMETERS, {
              value: toOpenAIStrictToolSchema(previous.schema),
            });
          }
        }
        return {
          schema,
          parser: (rawInput: string) =>
            options.strict
              ? inputType.parse(
                  stripStrictNullsForZodSchema(inputType, JSON.parse(rawInput)),
                )
              : inputType.parse(JSON.parse(rawInput)),
        };
      }

      const errorMessage =
        originalError instanceof Error
          ? ` Upstream helper error: ${originalError.message}`
          : '';

      throw new UserError(
        `Unable to convert the provided Zod schema to JSON Schema. Ensure that the \`zod\` package is available at runtime or provide a JSON schema object instead.${errorMessage}`,
      );
    };

    let formattedFunction: MinimalParseableResponseTool;
    try {
      formattedFunction = zodResponsesFunctionCompat({
        name,
        parameters: asZodType(inputType),
        function: () => {}, // empty function here to satisfy the OpenAI helper
        description: '',
      });
    } catch (error) {
      return useFallback(error);
    }

    if (hasJsonSchemaObjectShape(formattedFunction.parameters)) {
      const strictFallback = options.strict
        ? zodJsonSchemaCompatForOpenAIStrict(inputType)
        : undefined;
      const fallbackSchema =
        strictFallback?.schema ?? buildJsonSchemaFromZod(inputType);
      if (fallbackSchema) {
        mergeJsonSchemaDescriptions(
          formattedFunction.parameters as JsonObjectSchema<any>,
          fallbackSchema,
        );
      }
      const upstreamSchema =
        formattedFunction.parameters as JsonObjectSchema<any>;
      const strictSchemaSource =
        strictFallback?.loweredObjectIntersection ||
        (strictFallback?.loweredPrimitiveIntersection &&
          containsJsonSchemaAllOf(upstreamSchema))
          ? useLosslessStrictFallback(strictFallback)
          : upstreamSchema;
      return {
        schema: options.strict
          ? toOpenAIStrictToolSchema(strictSchemaSource)
          : (formattedFunction.parameters as JsonObjectSchema<any>),
        parser: options.strict
          ? (rawInput: string) =>
              inputType.parse(
                stripStrictNullsForZodSchema(inputType, JSON.parse(rawInput)),
              )
          : formattedFunction.$parseRaw,
      };
    }

    return useFallback();
  } else if (isStandardSchemaWithJSON(inputType)) {
    if (!options.strict) {
      throw new UserError(
        'Strict mode is required for Standard Schema parameters',
      );
    }
    const inputSchema = standardSchemaToJsonSchema(inputType, 'input');
    assertStandardSchemaObjectRoot(inputSchema, 'Tool parameter');
    const preparedSchema = prepareOpenAIStrictToolSchema(
      inputSchema as JsonObjectSchema<any>,
    );
    return {
      schema: preparedSchema.schema,
      parser: (rawInput: string) =>
        validateStandardSchema(
          inputType,
          preparedSchema.normalizeInput(JSON.parse(rawInput)),
        ),
    };
  } else if (hasStandardSchemaMarker(inputType)) {
    throw unsupportedStandardSchemaError();
  } else if (typeof inputType === 'object' && inputType !== null) {
    const jsonSchema = inputType as JsonObjectSchema<any>;
    const preparedSchema = options.strict
      ? prepareOpenAIStrictToolSchema(jsonSchema)
      : undefined;
    return {
      schema: preparedSchema?.schema ?? jsonSchema,
      parser: preparedSchema
        ? (rawInput: string) =>
            preparedSchema.normalizeInput(JSON.parse(rawInput))
        : parser,
    };
  }

  throw new UserError(
    'Input type is not a supported Standard Schema or a valid JSON schema',
  );
}

function useLosslessStrictFallback(
  conversion: NonNullable<
    ReturnType<typeof zodJsonSchemaCompatForOpenAIStrict>
  >,
): JsonObjectSchema<any> {
  assertLosslessOpenAIStrictZodSchemaConversion(conversion);
  return conversion.schema;
}

function containsJsonSchemaAllOf(
  value: unknown,
  visited: WeakSet<object> = new WeakSet(),
): boolean {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    visited.has(value)
  ) {
    return false;
  }
  visited.add(value);
  const schema = value as Record<string, unknown>;
  if (Array.isArray(schema.allOf)) {
    return true;
  }

  for (const key of [
    'additionalItems',
    'additionalProperties',
    'contains',
    'contentSchema',
    'else',
    'if',
    'items',
    'not',
    'propertyNames',
    'then',
    'unevaluatedItems',
    'unevaluatedProperties',
  ]) {
    const nested = schema[key];
    if (Array.isArray(nested)) {
      if (nested.some((entry) => containsJsonSchemaAllOf(entry, visited))) {
        return true;
      }
    } else if (containsJsonSchemaAllOf(nested, visited)) {
      return true;
    }
  }

  for (const key of ['anyOf', 'oneOf', 'prefixItems']) {
    const nested = schema[key];
    if (
      Array.isArray(nested) &&
      nested.some((entry) => containsJsonSchemaAllOf(entry, visited))
    ) {
      return true;
    }
  }

  for (const key of [
    '$defs',
    'definitions',
    'dependencies',
    'dependentSchemas',
    'patternProperties',
    'properties',
  ]) {
    const nested = schema[key];
    if (
      typeof nested === 'object' &&
      nested !== null &&
      !Array.isArray(nested) &&
      Object.values(nested).some((entry) =>
        containsJsonSchemaAllOf(entry, visited),
      )
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Converts the agent output type provided to a serializable version
 */
export function convertAgentOutputTypeToSerializable(
  outputType: AgentOutputType,
): JsonSchemaDefinition | TextOutput {
  if (outputType === 'text') {
    return 'text';
  }

  if (isZodObject(outputType)) {
    const useFallback = (
      existing?: MinimalParseableTextFormat,
      originalError?: unknown,
    ): JsonSchemaDefinition => {
      const fallbackSchema = buildJsonSchemaFromZod(outputType);
      if (fallbackSchema) {
        return {
          type: existing?.type ?? 'json_schema',
          name: existing?.name ?? 'output',
          strict: existing?.strict ?? false,
          schema: fallbackSchema,
        };
      }

      const errorMessage =
        originalError instanceof Error
          ? ` Upstream helper error: ${originalError.message}`
          : '';

      throw new UserError(
        `Unable to convert the provided Zod schema to JSON Schema. Ensure that the \`zod\` package is available at runtime or provide a JSON schema object instead.${errorMessage}`,
      );
    };

    let output: MinimalParseableTextFormat;
    try {
      output = zodTextFormatCompat(asZodType(outputType), 'output');
    } catch (error) {
      return useFallback(undefined, error);
    }

    if (hasJsonSchemaObjectShape(output.schema)) {
      return {
        type: output.type,
        name: output.name,
        strict: output.strict || false,
        schema: output.schema as JsonObjectSchema<any>,
      };
    }

    return useFallback(output);
  }

  if (isStandardSchemaWithJSON(outputType)) {
    const schema = standardSchemaToJsonSchema(outputType, 'input');
    assertStandardSchemaObjectRoot(schema, 'Agent output');
    return {
      type: 'json_schema',
      name: 'output',
      strict: true,
      schema: prepareOpenAIStrictToolSchema(schema as JsonObjectSchema<any>)
        .schema,
    };
  }

  if (hasStandardSchemaMarker(outputType)) {
    throw unsupportedStandardSchemaError();
  }

  return outputType as JsonSchemaDefinition;
}
