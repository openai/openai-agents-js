import { tool } from '@openai/agents';
import { z } from 'zod';

function flatTool<T extends z.ZodObject>(
  name: string,
  description: string,
  schema: T,
  handler: (args: z.output<T>) => string,
) {
  const json = z.toJSONSchema(schema, { io: 'input' });
  if (json.$defs || json.definitions) {
    throw new Error('This helper cannot resolve schema references.');
  }

  return tool({
    name,
    description,
    strict: false,
    parameters: {
      type: 'object',
      properties: json.properties ?? {},
      required: json.required ?? [],
      additionalProperties: true,
    },
    execute(input) {
      const result = schema.safeParse(input);
      if (!result.success)
        return 'Invalid arguments. Check the tool parameters.';
      return handler(result.data);
    },
  });
}

const listItems = flatTool(
  'list_items',
  'List items. Omit the limit to use the default.',
  z.object({ limit: z.number().int().positive().optional() }),
  ({ limit }) => String(limit ?? 10),
);
