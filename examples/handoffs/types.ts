import { Agent, run } from '@openai/agents';
import { z } from 'zod';

const FirstOutput = z.object({
  first: z.string(),
});

// Agent<unknown, typeof FirstOutput>
const firstAgent = new Agent({
  name: 'First Assistant',
  instructions: 'Be a helpful assistant.',
  outputType: FirstOutput,
});

const SecondOutput = z.object({
  second: z.string(),
});

// Agent<unknown, typeof SecondOutput>
const secondAgent = new Agent({
  name: 'Second Assistant',
  instructions: 'Be a helpful assistant.',
  outputType: SecondOutput,
});

const triageAgent = Agent.create({
  name: 'Triage Assistant',
  instructions:
    'For "first", transfer to First Assistant. For "second", transfer to Second Assistant. For "last", answer directly.',
  handoffs: [firstAgent, secondAgent],
});

async function main() {
  for (const [keyword, expectedAgent] of [
    ['first', firstAgent],
    ['second', secondAgent],
    ['last', triageAgent],
  ] as const) {
    const result = await run(triageAgent, keyword);
    const finalOutput = result.finalOutput;
    if (
      result.lastAgent !== expectedAgent ||
      (keyword === 'last'
        ? typeof finalOutput !== 'string'
        : !finalOutput ||
          typeof finalOutput === 'string' ||
          !(keyword in finalOutput))
    ) {
      throw new Error(
        `Expected a ${keyword} response from ${expectedAgent.name}.`,
      );
    }
    console.log(expectedAgent.name, finalOutput);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
