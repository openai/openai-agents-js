import { Agent, Skill, run } from '@openai/agents';
import { fileURLToPath } from 'node:url';

const skills = await Skill.fromDirectories(
  fileURLToPath(new URL('../assets/incident', import.meta.url)),
  { manualOnly: true },
);
const desk = new Agent({ name: 'Incident communications', skills });
for (const audience of ['customer-update', 'shift-brief']) {
  const author = desk.clone({ skillConfig: { selectedSkills: [audience] } });
  const result = await run(
    author,
    'Write an update. Receipts are delayed 12 minutes. We paused imports. Billing Ops will check the queue and update everyone at 15:00 UTC.',
  );
  console.log(audience, result.finalOutput);
}
