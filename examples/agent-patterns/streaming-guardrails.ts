import { pathToFileURL } from 'node:url';
import { Agent, run } from '@openai/agents';
import { z } from 'zod';

export async function main() {
  const agent = new Agent({
    name: 'Assistant',
    instructions:
      'You are a helpful assistant. You ALWAYS write long responses, making sure to be verbose and detailed.',
  });

  const GuardrailOutput = z.object({
    reasoning: z.string(),
    isReadableByTenYearOld: z.boolean(),
  });

  const guardrailAgent = new Agent({
    name: 'Checker',
    model: 'gpt-6.2-sol',
    instructions:
      'You will be given a question and a response. Your goal is to judge whether the response is simple enough to be understood by a ten year old.',
    outputType: GuardrailOutput,
  });

  async function guardrailTripped(text: string) {
    const { finalOutput } = await run(guardrailAgent, text);
    if (finalOutput && !finalOutput.isReadableByTenYearOld) {
      console.log(`\n\nGuardrail tripped. Reasoning: ${finalOutput.reasoning}`);
      return true;
    }
    return false;
  }

  let currentText = '';
  let checkedLength = 0;
  const result = await run(
    agent,
    'What is a black hole, and how does it behave?',
    { stream: true },
  );
  // Each check pauses consumption while the model can keep generating.
  // Exiting the loop cancels an active stream. Printed text stays visible.
  for await (const event of result) {
    if (
      event.type !== 'raw_model_stream_event' ||
      event.data.type !== 'output_text_delta'
    ) {
      continue;
    }
    process.stdout.write(event.data.delta);
    currentText += event.data.delta;
    if (currentText.length - checkedLength >= 300) {
      if (await guardrailTripped(currentText)) {
        return;
      }
      checkedLength = currentText.length;
    }
  }

  if (
    currentText.length > checkedLength &&
    (await guardrailTripped(currentText))
  ) {
    return;
  }
  console.log(`\n\n${result.finalOutput}`);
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
