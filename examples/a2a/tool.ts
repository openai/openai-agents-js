import { Agent, Runner } from '@openai/agents';
import { stock } from './stock-tool.js';

const agent = new Agent({
  name: 'Inventory',
  model: 'gpt-6.2-sol',
  tools: [stock],
  modelSettings: { toolChoice: 'required', parallelToolCalls: false },
  toolUseBehavior: 'stop_on_first_tool',
});
const result = await new Runner({ tracingDisabled: true }).run(
  agent,
  'How many blue mugs are available?',
);
console.log(result.finalOutput);
