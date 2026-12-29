import { Agent, Plugin, run } from '@openai/agents';
import { fileURLToPath } from 'node:url';

const conference = await Plugin.fromDirectory(
  fileURLToPath(new URL('../assets/conference', import.meta.url)),
);
const venue = new Agent({
  name: 'Venue',
  handoffDescription: 'Conference directions and accessibility',
  plugins: [conference],
  skillConfig: { selectedSkills: ['directions'] },
});
const reception = new Agent({
  name: 'Reception',
  instructions: 'Transfer all directions requests to Venue.',
  handoffs: [venue],
});
const result = await run(
  reception,
  'How do I get from Central Station to Cedar Hall without stairs?',
);
console.log(result.lastAgent?.name, result.finalOutput);
