import { Agent, Plugin, run } from '@openai/agents';
import { fileURLToPath } from 'node:url';

const conference = await Plugin.fromDirectory(
  fileURLToPath(new URL('../assets/conference', import.meta.url)),
  { allowResources: ['sessions'] },
);
const planner = new Agent({
  name: 'Planner',
  plugins: [conference],
  instructions: 'Plan from the program only. Include the IDs and times.',
});
planner.on('agent_tool_start', (_, tool) => console.log('Calling', tool.name));
const result = await run(
  planner,
  'I want to attend both a design session and a testing session in full. What works?',
);
console.log(result.finalOutput, 'Expected D1 then T2.');
