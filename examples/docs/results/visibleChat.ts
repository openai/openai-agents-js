import { Agent, run, system } from '@openai/agents';
import { OpenAI } from 'openai';

const router = new Agent({
  name: 'Router',
  instructions:
    "Choose a tutor for the latest question. Reply with only 'math' or 'writing'.",
});
const tutors = {
  math: new Agent({
    name: 'Math tutor',
    instructions: 'Explain the calculation.',
  }),
  writing: new Agent({
    name: 'Writing tutor',
    instructions: 'Help the user improve their prose.',
  }),
};

const client = new OpenAI();
const { id: conversationId } = await client.conversations.create({});
const question = 'How many minutes are in two hours?';
const route = await run(router, question, { conversationId });
if (route.finalOutput !== 'math' && route.finalOutput !== 'writing') {
  throw new Error('Expected a tutor name');
}

const answer = await run(
  tutors[route.finalOutput],
  [system('Answer the latest user question.')],
  { conversationId },
);
if (typeof answer.finalOutput !== 'string') {
  throw new Error('Expected a text answer');
}

const visibleChat = [
  { role: 'user', content: question },
  { role: 'assistant', content: answer.finalOutput },
];
console.log(visibleChat);
