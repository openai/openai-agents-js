import { Agent, run, tool } from '@openai/agents';
import { aisdk } from '@openai/agents-extensions/ai-sdk';
import { wrapLanguageModel, type LanguageModelMiddleware } from 'ai';
import { z } from 'zod';

const stringLength = tool({
  name: 'string_length',
  description: 'Return the length of a string without side effects.',
  parameters: z.object({ text: z.string() }),
  execute: async ({ text }) => text.length,
});

const removeStrict: LanguageModelMiddleware = {
  async transformParams({ params }) {
    return {
      ...params,
      tools: params.tools?.map((tool) => {
        if (tool.type !== 'function' || tool.name !== stringLength.name) {
          return tool;
        }
        const { strict: _strict, ...rest } = tool;
        return rest;
      }),
    };
  },
};

export function createLengthAgent(
  model: Parameters<typeof wrapLanguageModel>[0]['model'],
) {
  return new Agent({
    name: 'String length agent',
    model: aisdk(wrapLanguageModel({ model, middleware: removeStrict })),
    tools: [stringLength],
  });
}
