import { Agent, Plugin, run } from '@openai/agents';
import { fileURLToPath } from 'node:url';

const returns = await Plugin.fromDirectory(
  fileURLToPath(new URL('./assets/returns', import.meta.url)),
);
console.log(
  returns.name,
  returns.skills.map((skill) => skill.name),
  returns.skipped,
);
const desk = new Agent({ name: 'Returns', plugins: [returns] });
desk.on('agent_tool_start', (_, tool) => console.log('Calling', tool.name));
console.log(
  (await run(desk, 'My card refund was issued yesterday. Is it late?'))
    .finalOutput,
);
