import { pathToFileURL } from 'node:url';
import {
  Agent,
  type Model,
  OpenAIResponsesModel,
  Runner,
  RunState,
  Usage,
} from '@openai/agents';
import { assistantMessage, ScriptedModel } from '@openai/agents/testing';

function analyst(model: Model) {
  return new Agent({
    name: 'Analyst',
    model,
    // Every worker must supply the deadline, including after restoration.
    modelSettings: {
      reasoning: { experimental: { persistent: { deadline: '24h' } } },
    },
  });
}

export async function analyze(firstModel: Model, secondModel: Model) {
  const runner = new Runner({ tracingDisabled: true });
  const result = await runner.run(
    analyst(firstModel),
    'Orders rose from 120 to 150. Calculate and verify the percentage increase.',
    { maxTurns: 3 },
  );

  for (const item of result.newItems) {
    if (
      item.type === 'message_output_item' &&
      item.rawItem.phase === 'commentary'
    ) {
      console.log('Progress:', item.content);
    }
  }
  if (result.checkpointReason !== 'reasoning_deadline_exceeded') return result;
  console.log('Paused:', result.checkpointReason);

  // Pass the snapshot through trusted storage between workers. Never log it.
  const snapshot = result.state.toString();
  const nextAgent = analyst(secondModel);
  const state = await RunState.fromString(nextAgent, snapshot);

  // This application permits one renewal. Renewing does not reset maxTurns.
  if (!state.hasRemainingTurns) return result;
  state.addInput([OpenAIResponsesModel.persistentReasoningUpdate()]);
  console.log('Resuming on the second worker with a fresh 24-hour deadline.');
  return runner.run(nextAgent, state);
}

async function main() {
  // Simulate the deadline immediately instead of waiting for a hosted model.
  const firstModel = new ScriptedModel([
    {
      output: [
        assistantMessage('Orders increased by 30.', { phase: 'commentary' }),
      ],
      usage: new Usage({ requests: 1 }),
      endTurn: false,
    },
    {
      output: [],
      usage: new Usage({ requests: 1 }),
      checkpointReason: 'reasoning_deadline_exceeded',
    },
  ]);
  const secondModel = new ScriptedModel([
    [assistantMessage('The increase was 25%. Check: 120 x 1.25 = 150.')],
  ]);

  const result = await analyze(firstModel, secondModel);
  if (!result.finalOutput) throw new Error('The analysis did not finish.');
  console.log('Final answer:', result.finalOutput);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch(() => {
    console.error('The persistent reasoning demo failed.');
    process.exitCode = 1;
  });
}
