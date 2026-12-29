import { Agent, run, Skill } from '@openai/agents';
import { fileURLToPath } from 'node:url';

// Review the script before enabling it. This runs with your host privileges.
const postage = await Skill.fromDirectory(
  fileURLToPath(new URL('./assets/postage', import.meta.url)),
  { allowScripts: true },
);
const desk = new Agent({ name: 'Shipping', skills: [postage] });
desk.on('agent_tool_start', (_, tool) => console.log('Calling', tool.name));
const result = await run(
  desk,
  'Quote standard postage for a 2.1 kilogram parcel.',
);
console.log(
  result.finalOutput,
  'Expected USD 6.70 for three billable kilograms.',
);
