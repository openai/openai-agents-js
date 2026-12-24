import { Runner, Skill, type Model } from '@openai/agents';
import { SandboxAgent, shell } from '@openai/agents/sandbox';
import { scriptedSandboxSession } from '@openai/agents/testing';
import { pathToFileURL, fileURLToPath } from 'node:url';

export async function compareCapabilities(model?: Model) {
  const outcomes = [];
  const policy = await Skill.fromDirectory(
    fileURLToPath(new URL('./assets/policy', import.meta.url)),
  );
  const desk = new SandboxAgent({
    name: 'Default',
    model,
    instructions: 'Use the returns policy. No workspace access is needed.',
    skills: [policy],
  });
  for (const agent of [
    desk,
    desk.clone({ name: 'Shell only', capabilities: [shell()] }),
    desk.clone({ name: 'None', capabilities: [] }),
  ]) {
    // The workspace is simulated. Only the policy is real.
    const blocked = async () => {
      throw new Error('Workspace access is disabled in this demo.');
    };
    // Each turn can prepare the capabilities again, in any order.
    const session = {
      ...scriptedSandboxSession(),
      createEditor: () => ({
        createFile: blocked,
        updateFile: blocked,
        deleteFile: blocked,
      }),
      execCommand: async () => 'Workspace access is disabled in this demo.',
    };
    const runner = new Runner({ tracingDisabled: true, sandbox: { session } });
    const result = await runner.run(agent, 'Can I return my order?');
    outcomes.push({
      name: agent.name,
      items: result.newItems.map((item) => item.type),
      answer: result.finalOutput,
    });
  }
  return outcomes;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(await compareCapabilities());
