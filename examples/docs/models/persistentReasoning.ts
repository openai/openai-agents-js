import { Agent, OpenAIResponsesModel, run, RunState } from '@openai/agents';

const analyst = new Agent({
  name: 'Analyst',
  model: 'gpt-6.3-astra',
  modelSettings: {
    reasoning: { experimental: { persistent: { deadline: '24h' } } },
  },
});

export async function schedule() {
  const result = await run(
    analyst,
    'Design and verify a 12-team league schedule.',
  );

  // This application allows one renewal.
  if (
    result.checkpointReason === 'reasoning_deadline_exceeded' &&
    result.state.hasRemainingTurns
  ) {
    const snapshot = result.state.toString();
    const state = await RunState.fromString(analyst, snapshot);
    state.addInput([OpenAIResponsesModel.persistentReasoningUpdate()]);
    return run(analyst, state);
  }
  return result;
}
