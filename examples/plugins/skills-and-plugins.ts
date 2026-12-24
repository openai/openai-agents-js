import { Agent, Plugin, Skill, run } from '@openai/agents';
import { fileURLToPath } from 'node:url';

const returns = await Plugin.fromDirectory(
  fileURLToPath(new URL('./assets/returns', import.meta.url)),
);
const shipping = await Skill.fromDirectory(
  fileURLToPath(new URL('../skills/assets/status', import.meta.url)),
  { source: 'shipping' },
);
const desk = new Agent({
  name: 'Support',
  plugins: [returns],
  skills: [shipping],
  skillConfig: { catalog: 'compact' },
});
for (const question of [
  'Track my replacement shipment.',
  'How long should I wait for a card refund?',
]) {
  const result = await run(desk, question);
  for (const item of result.newItems)
    if (
      item.type === 'tool_call_item' &&
      item.rawItem.type === 'function_call' &&
      item.rawItem.name === 'read_skill'
    )
      console.log('Selected', JSON.parse(item.rawItem.arguments).skill_name);
  console.log(result.finalOutput);
}
