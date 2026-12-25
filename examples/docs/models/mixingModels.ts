import { Agent, Runner } from '@openai/agents';

const specialist = new Agent({
  name: 'Billing specialist',
  model: 'gpt-6.2-sol',
  modelSettings: {
    reasoning: { effort: 'low' },
    text: { verbosity: 'low' },
  },
});

const triage = Agent.create({
  name: 'Triage',
  instructions: 'Hand off billing questions to the billing specialist.',
  handoffs: [specialist],
});

const runner = new Runner({ model: 'gpt-5.6-luna' });
const result = await runner.run(triage, 'Why was I charged twice?');
console.log(result.finalOutput);
