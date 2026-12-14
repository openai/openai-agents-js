import { Agent, run } from '@openai/agents';

const agent = new Agent({
  name: 'Storyteller',
  instructions:
    'You are a storyteller. You will be given a topic and you will tell a story about it.',
});

const stream = await run(agent, 'Tell me a story about a cat.', {
  stream: true,
});

await stream.completed;
if (
  !stream.cancelled &&
  stream.interruptions.length === 0 &&
  typeof stream.finalOutput === 'string'
) {
  console.log(stream.finalOutput);
}
