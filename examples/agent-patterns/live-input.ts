import { pathToFileURL } from 'node:url';
import { Agent, Runner, RunInputQueue } from '@openai/agents';
import { ScriptedModel, assistantMessage } from '@openai/agents/testing';

export async function main() {
  const inputQueue = new RunInputQueue();
  const model = new ScriptedModel([
    [assistantMessage('Book club starts at 6 PM.')],
    [assistantMessage('Book club starts at 6 PM in Room 2.')],
  ]);
  const runner = new Runner({ tracingDisabled: true });
  let answers = 0;
  runner.on('agent_end', () => answers++);
  const result = await runner.run(
    new Agent({ name: 'Editor', model }),
    'Announce that book club starts at 6 PM.',
    { stream: true, inputQueue },
  );

  // Simulate a user adding a detail when the first answer arrives.
  let sent = false;
  for await (const event of result) {
    if (
      !sent &&
      event.type === 'run_item_stream_event' &&
      event.name === 'message_output_created'
    ) {
      inputQueue.addInput('Include the location: Room 2.');
      sent = true;
    }
  }

  // Publish only the final revision after the stream finishes.
  console.log(`Answers: ${answers}`);
  console.log(result.finalOutput);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
