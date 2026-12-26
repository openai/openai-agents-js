import {
  Agent,
  Runner,
  RunState,
  ScriptRuntime,
  Skill,
  type Model,
} from '@openai/agents';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function badges(approve: boolean, model?: Model) {
  const created: string[] = [];
  let authorized = false;
  const runtime = new ScriptRuntime({
    runtimeId: 'badge-template-v1',
    extensions: ['.sql'],
    allowedScripts: ['scripts/render.sql'],
    needsApproval: true,
    async runner(skill, path, args, check) {
      // This tiny renderer recognizes one reviewed template. It never runs arbitrary SQL.
      const text = (key: string) =>
        new TextDecoder().decode(skill.resourceBytes(key)).trim();
      if (
        text(path) !== "SELECT replace(:layout, '{count}', :count)" ||
        args.length !== 1 ||
        args[0] !== '4' ||
        !authorized ||
        created.length
      )
        throw new Error('Unapproved batch.');
      const badge = text('assets/badge.txt').replace('{count}', args[0]);
      check();
      created.push(badge);
      return badge;
    },
  });
  const skill = await Skill.fromDirectory(
    fileURLToPath(new URL('../assets/badges', import.meta.url)),
    { allowScripts: true, scriptRuntime: runtime },
  );
  const desk = new Agent<undefined>({
    name: 'Badges',
    model,
    skills: [skill],
    instructions: 'Use the badge procedure. Do not retry a rejected request.',
  });
  const runner = new Runner({ tracingDisabled: true });
  let result = await runner.run(desk, 'Please prepare four event badges.');
  if (result.interruptions.length) {
    const state = await RunState.fromString<undefined, typeof desk>(
      desk,
      result.state.toString(),
    );
    for (const request of state.getInterruptions()) {
      authorized = false;
      if (
        approve &&
        request.name === 'run_skill_script' &&
        request.rawItem.type === 'function_call'
      ) {
        const input = JSON.parse(request.rawItem.arguments);
        authorized =
          input.skill_name === 'badges' &&
          input.path === 'scripts/render.sql' &&
          JSON.stringify(input.args) === '["4"]';
      }
      if (authorized) state.approve(request);
      else state.reject(request);
    }
    result = await runner.run(desk, state);
  }
  return { authorized, created, answer: result.finalOutput };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(await badges(!process.argv.includes('--reject')));
