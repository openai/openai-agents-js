import { Agent, run, withTrace } from '@openai/agents';
import type { AgentInputItem } from '@openai/agents';
import { z } from 'zod';
import readline from 'node:readline/promises';
import { pathToFileURL } from 'node:url';

// Define the agents
const storyOutlineGenerator = new Agent({
  name: 'story_outline_generator',
  instructions:
    "You generate a very short story outline based on the user's input. If there is any feedback provided, use it to improve the outline.",
});

const EvaluationFeedback = z.object({
  feedback: z.string(),
  score: z.enum(['pass', 'needs_improvement', 'fail']),
});

const evaluator = new Agent({
  name: 'evaluator',
  instructions:
    "You evaluate a story outline and decide if it's good enough to start writing the story. If it's not good enough, you provide feedback on what needs to be improved.",
  outputType: EvaluationFeedback,
});

export async function generateOutline(inputPrompt: string) {
  let inputItems: AgentInputItem[] = [{ content: inputPrompt, role: 'user' }];
  const maxRounds = 5;

  await withTrace('LLM as a judge', async () => {
    for (let round = 1; round <= maxRounds; round++) {
      const storyOutlineResult = await run(storyOutlineGenerator, inputItems);
      const outline = storyOutlineResult.finalOutput;
      if (!outline) {
        throw new Error('No story outline');
      }
      inputItems = storyOutlineResult.history;
      console.log('Story outline generated');

      const evaluatorResult = await run(evaluator, inputItems);
      const result = evaluatorResult.finalOutput;
      if (!result) {
        throw new Error('No evaluation');
      }
      console.log(`Evaluator score: ${result.score}`);

      if (result.score === 'pass') {
        console.log(`Final story outline: ${outline}`);
        return;
      }

      if (round === maxRounds) {
        console.log(`No outline passed after ${maxRounds} rounds.`);
        console.log(`Last draft (not approved): ${outline}`);
        return;
      }

      console.log('Re-running with feedback');
      inputItems.push({
        content: `Feedback: ${result.feedback}`,
        role: 'user',
      });
    }
  });
}

async function main() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const inputPrompt = await rl
    .question('What kind of story would you like to hear? ')
    .finally(() => rl.close());
  if (!inputPrompt) {
    throw new Error('No input prompt provided');
  }
  await generateOutline(inputPrompt);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
