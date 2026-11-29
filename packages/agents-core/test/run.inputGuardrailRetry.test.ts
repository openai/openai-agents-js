import { describe, expect, it } from 'vitest';
import { Agent, InputGuardrailTripwireTriggered, Runner } from '../src';
import { ScriptedModel, assistantMessage, modelError } from '../src/testing';

// The guardrail verdict lands during the retry delay, as it can when the guardrail is slower than
// the first model attempt.
function createRetryingAgent(tripwireTriggered: boolean) {
  let releaseGuardrail!: () => void;
  const guardrailReleased = new Promise<void>((resolve) => {
    releaseGuardrail = resolve;
  });
  const model = new ScriptedModel([
    modelError(new Error('Upstream temporarily unavailable.'), {
      suggested: true,
      replaySafety: 'safe',
    }),
    [assistantMessage('Done.')],
  ]);
  const agent = new Agent({
    name: 'Guarded',
    model,
    inputGuardrails: [
      {
        name: 'policy_check',
        execute: async () => {
          await guardrailReleased;
          return { tripwireTriggered, outputInfo: null };
        },
      },
    ],
    modelSettings: {
      retry: {
        maxRetries: 1,
        policy: async () => {
          setTimeout(releaseGuardrail, 0);
          return { retry: true, delayMs: 20 };
        },
      },
    },
  });
  return { agent, model };
}

async function runAgent(agent: Agent, stream: boolean) {
  const runner = new Runner({ tracingDisabled: true });
  if (!stream) {
    return await runner.run(agent, 'Hello.');
  }
  const result = await runner.run(agent, 'Hello.', { stream: true });
  for await (const _event of result.toStream()) {
    // Drain the stream so the run finishes.
  }
  await result.completed;
  if (result.error) {
    throw result.error;
  }
  return result;
}

describe.each([false, true])(
  'input guardrails and model retries (stream=%s)',
  (stream) => {
    it('does not retry the model after a parallel guardrail trips', async () => {
      const { agent, model } = createRetryingAgent(true);

      await expect(runAgent(agent, stream)).rejects.toBeInstanceOf(
        InputGuardrailTripwireTriggered,
      );
      expect(model.calls).toHaveLength(1);
    });

    it('still retries when the guardrail passes', async () => {
      const { agent, model } = createRetryingAgent(false);

      const result = await runAgent(agent, stream);

      expect(result.finalOutput).toBe('Done.');
      expect(model.calls).toHaveLength(2);
    });
  },
);
