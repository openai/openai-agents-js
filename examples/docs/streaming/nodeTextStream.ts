import { Agent, run } from '@openai/agents';

const agent = new Agent({
  name: 'Storyteller',
  instructions:
    'You are a storyteller. You will be given a topic and you will tell a story about it.',
});

const stream = await run(agent, 'Tell me a story about a cat.', {
  stream: true,
});

stream
  .toTextStream({
    compatibleWithNodeStreams: true,
  })
  .pipe(process.stdout);
await stream.completed;
