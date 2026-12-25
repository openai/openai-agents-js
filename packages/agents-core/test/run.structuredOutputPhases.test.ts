import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  MaxTurnsExceededError,
  ModelRefusalError,
  Runner,
  type ModelResponse,
} from '../src';
import { ScriptedModel, assistantMessage } from '../src/testing';

const reasoning = { type: 'reasoning' as const, content: [] };
const commentary = assistantMessage('{"answer":"checking"}', {
  phase: 'commentary',
});
const final = assistantMessage('{"answer":"done"}', { phase: 'final_answer' });
const outputType = z.object({ answer: z.string() });

function structuredAgent(output: ModelResponse['output']) {
  return new Agent({
    name: 'Structured',
    outputType,
    model: new ScriptedModel([output]),
  });
}

describe('Runner output phases', () => {
  it.each([false, true])(
    'excludes commentary from structured output but keeps it in history (stream: %s)',
    async (stream) => {
      const output = [reasoning, commentary, final];
      const runner = new Runner({ tracingDisabled: true });
      const agent = structuredAgent(output);
      const result = stream
        ? await runner.run(agent, 'test', { stream: true })
        : await runner.run(agent, 'test');

      if ('completed' in result) {
        const messages = [];
        for await (const event of result) {
          if (
            event.type === 'run_item_stream_event' &&
            event.name === 'message_output_created'
          ) {
            messages.push(event.item.rawItem);
          }
        }
        await result.completed;
        expect(messages).toEqual([commentary, final]);
      }
      expect(result.finalOutput).toEqual({ answer: 'done' });
      expect(result.history.slice(1)).toEqual(output);
    },
  );

  it('joins unphased and final answer fragments around reasoning', async () => {
    const agent = structuredAgent([
      assistantMessage('{"answer":'),
      reasoning,
      commentary,
      assistantMessage('"done"}', { phase: 'final_answer' }),
    ]);
    const result = await new Runner().run(agent, 'test');
    expect(result.finalOutput).toEqual({ answer: 'done' });
  });

  it.each([false, true])(
    'keeps timing metadata out of split answers, stream=%s',
    async (stream) => {
      const reminder = {
        type: 'current_time_reminder' as const,
        id: 'time',
        current_time: '2026-12-23T00:00:00Z',
      };
      const output = [
        reminder,
        assistantMessage('{"answer":'),
        reasoning,
        commentary,
        assistantMessage('"done"}', { phase: 'final_answer' }),
      ];
      const agent = structuredAgent(output).clone({
        modelSettings: {
          reasoning: { experimental: { persistent: { deadline: '24h' } } },
        },
      });
      const runner = new Runner();
      const result = stream
        ? await runner.run(agent, 'test', { stream: true })
        : await runner.run(agent, 'test');
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toEqual({ answer: 'done' });
      expect(result.history.slice(1)).toEqual(output);
    },
  );

  it('uses the last non-commentary message for an unsegmented structured response', async () => {
    const agent = structuredAgent([
      assistantMessage('Earlier text.'),
      assistantMessage('{"answer":"done"}'),
      commentary,
    ]);
    const result = await new Runner().run(agent, 'test');
    expect(result.finalOutput).toEqual({ answer: 'done' });
  });

  it('does not accept commentary alone as a structured answer', async () => {
    const agent = structuredAgent([reasoning, commentary]);
    await expect(
      new Runner().run(agent, 'test', { maxTurns: 1 }),
    ).rejects.toBeInstanceOf(MaxTurnsExceededError);
  });

  it('preserves a final refusal after commentary', async () => {
    const agent = structuredAgent([
      reasoning,
      commentary,
      {
        ...final,
        content: [{ type: 'refusal', refusal: 'Cannot answer.' }],
      },
    ]);
    await expect(new Runner().run(agent, 'test')).rejects.toBeInstanceOf(
      ModelRefusalError,
    );
  });

  it('keeps commentary in segmented plain text output', async () => {
    const agent = new Agent({
      name: 'Text',
      model: new ScriptedModel([[reasoning, commentary, final]]),
    });
    const result = await new Runner().run(agent, 'test');
    expect(result.finalOutput).toBe('{"answer":"checking"}{"answer":"done"}');
  });
});
