import { Agent, Runner, Skill } from '@openai/agents';
import { fileURLToPath } from 'node:url';

const policy = await Skill.fromDirectory(
  fileURLToPath(new URL('./assets/policy', import.meta.url)),
);
const desk = new Agent({ name: 'Returns', skills: [policy] });
for (const agent of [
  desk,
  desk.clone({ skillConfig: { selectedSkills: ['policy'] } }),
]) {
  const runner = new Runner({
    tracingDisabled: true,
    callModelInputFilter({ modelData }) {
      console.log(
        'Policy in instructions',
        modelData.instructions?.includes(policy.markdown),
      );
      console.log(
        'Reader result in history',
        modelData.input.some(
          (item) =>
            item.type === 'function_call_result' && item.name === 'read_skill',
        ),
      );
      return modelData;
    },
  });
  const result = await runner.run(
    agent,
    'Can I return unworn shoes delivered 24 days ago?',
  );
  console.log(result.finalOutput);
}
