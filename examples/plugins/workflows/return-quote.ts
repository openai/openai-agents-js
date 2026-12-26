import { Agent, Plugin, Skill, run, user } from '@openai/agents';
import { fileURLToPath } from 'node:url';

const returns = await Plugin.fromDirectory(
  fileURLToPath(new URL('../assets/returns', import.meta.url)),
  { allowScripts: false },
);
// Only this local calculator is trusted to run on the host.
const postage = await Skill.fromDirectory(
  fileURLToPath(new URL('../../skills/assets/postage', import.meta.url)),
  { allowScripts: true },
);
const desk = new Agent({
  name: 'Support',
  plugins: [returns],
  skills: [postage],
  skillConfig: { selectedSkills: ['returns:policy'] },
  instructions:
    'Explain eligibility and ask for the missing weight. Quote only the price from the calculator. Do not buy a label or issue a refund.',
});
const first = await run(
  desk,
  'Can I return an unworn jacket delivered ten days ago? What will shipping cost?',
);
console.log(first.finalOutput);
// History carries the conversation. Select the procedures again for the follow-up.
const quote = desk.clone({
  skillConfig: { selectedSkills: ['returns:policy', 'postage'] },
});
const second = await run(quote, [...first.history, user('It weighs 1.2 kg.')]);
console.log('Draft', second.finalOutput, 'Expected USD 5.55');
