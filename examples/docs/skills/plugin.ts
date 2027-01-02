import { Agent, Plugin } from '@openai/agents';

const returns = await Plugin.fromDirectory('./plugins/returns');
if (
  returns.skipped.length ||
  !returns.skills.some((s) => s.name === 'policy')
) {
  throw new Error('The returns plugin is incomplete.');
}

const support = new Agent({
  name: 'Support',
  plugins: [returns],
  skillConfig: { selectedSkills: ['returns:policy'] },
});
