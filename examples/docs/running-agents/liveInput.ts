import { Agent, run, RunInputQueue } from '@openai/agents';

const editor = new Agent({ name: 'Editor' });
const inputQueue = new RunInputQueue();
const stream = await run(editor, 'Announce the meeting at 6 PM.', {
  stream: true,
  inputQueue,
});

// In a chat app, call these from the handlers for incoming messages.
inputQueue.addInput('Include Room 2.');
inputQueue.steer('Correction: the meeting starts at 7 PM.');

await stream.completed;
if (
  !stream.cancelled &&
  !stream.checkpointReason &&
  !stream.interruptions.length
) {
  console.log(stream.finalOutput);
}
