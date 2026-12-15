import { Agent, Runner } from '@openai/agents';
import { z } from 'zod';
import { stock } from './stock-tool.js';

const agent = new Agent({
  name: 'Inventory planner',
  model: 'gpt-6.2-sol',
  instructions:
    'Check stock, then compute the shortage for the requested quantity.',
  tools: [stock],
  outputType: z.object({ available: z.number(), shortage: z.number() }),
});
const result = await new Runner({ tracingDisabled: true }).run(
  agent,
  'We need 8 green mugs.',
);
console.log(result.finalOutput);
