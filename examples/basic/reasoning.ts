import { pathToFileURL } from 'node:url';
import { styleText } from 'node:util';
import { Agent, run } from '@openai/agents';

const ASSISTANT_PREFIX = styleText(['bgGreen', 'black'], 'Assistant');
const THINKING_PREFIX = styleText(['bgGray', 'black'], 'Thought');

export async function main() {
  const agent = new Agent({
    name: 'Agent',
    model: process.env.REASONING_MODEL_NAME || 'gpt-6.3-astra',
    modelSettings: {
      reasoning: { effort: 'high', summary: 'auto' },
      text: { verbosity: 'high' },
    },
  });

  const { finalOutput, newItems } = await run(
    agent,
    'Let T(0) = 1 and T(n) = T(n - 1) + n for n > 0. Compute T(25), explain the recurrence pattern, and verify the result with a closed-form expression.',
  );

  if (!finalOutput) {
    throw new Error('The model returned no final output.');
  }

  let printedSummary = false;
  for (const item of newItems) {
    if (item.type === 'reasoning_item') {
      for (const entry of item.rawItem.content) {
        if (entry.type === 'input_text' && entry.text) {
          console.log(`${THINKING_PREFIX}: ${entry.text}`);
          printedSummary = true;
        }
      }
    }
  }
  if (!printedSummary) {
    console.log('No reasoning summary was returned.');
  }

  console.log(`${ASSISTANT_PREFIX}: ${finalOutput}`);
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
