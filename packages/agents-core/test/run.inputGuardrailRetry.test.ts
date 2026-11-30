import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  InputGuardrailTripwireTriggered,
  MemorySession,
  Runner,
} from '../src';
import { ScriptedModel, assistantMessage, modelError } from '../src/testing';
import { attachModelFailureUsage } from '../src/runner/usageTracking';
import { Usage } from '../src/usage';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const retryDelayMs = 20;

// Adapted from sarptandoven/openai-agents-js#8, with policy timing and usage coverage.
function createRetryingAgent(tripwireTriggered: boolean) {
  const guardrail = gate();
  const policyStarted = gate();
  const policy = gate();
  const error = new Error('Upstream temporarily unavailable.');
  attachModelFailureUsage(
    error,
    new Usage({ requests: 1, inputTokens: 3, outputTokens: 4, totalTokens: 7 }),
  );
  const model = new ScriptedModel([
    modelError(error, { suggested: true, replaySafety: 'safe' }),
    [assistantMessage('Done.')],
  ]);
  const agent = new Agent({
    name: 'Guarded',
    model,
    inputGuardrails: [
      {
        name: 'policy_check',
        execute: async () => {
          await guardrail.promise;
          return { tripwireTriggered, outputInfo: null };
        },
      },
    ],
    modelSettings: {
      retry: {
        maxRetries: 1,
        policy: async () => {
          policyStarted.release();
          await policy.promise;
          return { retry: true, delayMs: retryDelayMs };
        },
      },
    },
  });
  return { agent, model, guardrail, policyStarted, policy };
}

async function runAgent(agent: Agent, stream: boolean, session: MemorySession) {
  const runner = new Runner({ tracingDisabled: true });
  if (!stream) {
    return await runner.run(agent, 'Hello.', { session });
  }
  const result = await runner.run(agent, 'Hello.', { stream: true, session });
  await result.completed;
  return result;
}

describe.each([false, true])(
  'input guardrails and model retries (stream=%s)',
  (stream) => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each(['policy', 'delay'] as const)(
      'does not retry after a parallel guardrail trips during the retry %s',
      async (phase) => {
        const { agent, model, guardrail, policyStarted, policy } =
          createRetryingAgent(true);
        const session = new MemorySession();
        const run = runAgent(agent, stream, session).catch(
          (caught: unknown) => caught,
        );

        await policyStarted.promise;
        if (phase === 'delay') {
          policy.release();
          await vi.advanceTimersByTimeAsync(1);
        }
        guardrail.release();
        await vi.advanceTimersByTimeAsync(0);
        if (phase === 'policy') {
          policy.release();
        }
        await vi.advanceTimersByTimeAsync(retryDelayMs);
        const error = await run;

        expect(error).toBeInstanceOf(InputGuardrailTripwireTriggered);
        expect(model.calls).toHaveLength(1);
        expect(
          (error as InputGuardrailTripwireTriggered).state!.usage,
        ).toMatchObject({
          requests: 1,
          totalTokens: 7,
        });
        expect(await session.getItems()).toEqual([]);
      },
    );

    it('skips the retry while draining a sibling and preserves guardrail order', async () => {
      const { agent, model, guardrail, policyStarted, policy } =
        createRetryingAgent(true);
      const sibling = gate();
      agent.inputGuardrails.unshift({
        name: 'slow_first',
        execute: async () => {
          await sibling.promise;
          return { tripwireTriggered: true, outputInfo: null };
        },
      });
      let settled = false;
      const run = runAgent(agent, stream, new MemorySession())
        .catch((caught: unknown) => caught)
        .finally(() => {
          settled = true;
        });

      await policyStarted.promise;
      policy.release();
      await vi.advanceTimersByTimeAsync(1);
      guardrail.release();
      await vi.advanceTimersByTimeAsync(retryDelayMs);
      const settledBeforeSibling = settled;
      sibling.release();
      const error = await run;

      expect(model.calls).toHaveLength(1);
      expect(settledBeforeSibling).toBe(false);
      expect(error).toBeInstanceOf(InputGuardrailTripwireTriggered);
      const tripwire = error as InputGuardrailTripwireTriggered;
      expect(tripwire.result.guardrail.name).toBe('slow_first');
      expect(tripwire.state!.toJSON().inputGuardrailResults).toMatchObject([
        { guardrail: { name: 'slow_first' } },
        { guardrail: { name: 'policy_check' } },
      ]);
    });

    it.each(['passed', 'pending'] as const)(
      'still retries when the guardrail is %s',
      async (status) => {
        const { agent, model, guardrail, policyStarted, policy } =
          createRetryingAgent(false);
        const run = runAgent(agent, stream, new MemorySession());

        await policyStarted.promise;
        if (status === 'passed') {
          guardrail.release();
        }
        policy.release();
        await vi.advanceTimersByTimeAsync(retryDelayMs);
        const callsAtRetry = model.calls.length;
        if (status === 'pending') {
          guardrail.release();
        }

        expect((await run).finalOutput).toBe('Done.');
        expect(callsAtRetry).toBe(2);
      },
    );
  },
);
