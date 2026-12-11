import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Agent, type protocol, Runner } from '@openai/agents';
import {
  assistantMessage,
  modelError,
  ScriptedModel,
  type ScriptedModelInput,
} from '@openai/agents/testing';
import { main } from './reasoning';

const run = vi.hoisted(() => vi.fn());
vi.mock('@openai/agents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@openai/agents')>()),
  run,
}));

function reasoning(...texts: string[]): protocol.ReasoningItem {
  return {
    type: 'reasoning',
    content: texts.map((text) => ({ type: 'input_text', text })),
  };
}

function runExample(step: ScriptedModelInput) {
  const model = new ScriptedModel([step]);
  const runner = new Runner({ tracingDisabled: true });
  run.mockImplementation((agent: Agent, input: string) =>
    runner.run(agent.clone({ model }), input),
  );
  return main();
}

describe('reasoning example', () => {
  const lines: string[] = [];

  beforeEach(() => {
    lines.length = 0;
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(stripVTControlCharacters(line));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { name: 'no reasoning item', items: [] },
    { name: 'an empty summary', items: [reasoning()] },
  ])('prints the answer with $name', async ({ items }) => {
    await runExample([...items, assistantMessage('326')]);
    expect(lines).toEqual([
      'No reasoning summary was returned.',
      'Assistant: 326',
    ]);
  });

  it('prints summary entries in order before the answer', async () => {
    await runExample([
      reasoning('Sum the terms.', '', 'Add the initial value.'),
      assistantMessage('326'),
    ]);
    expect(lines).toEqual([
      'Thought: Sum the terms.',
      'Thought: Add the initial value.',
      'Assistant: 326',
    ]);
  });

  it('fails when a summary is present but the answer is empty', async () => {
    await expect(
      runExample([reasoning('Sum the terms.'), assistantMessage('')]),
    ).rejects.toThrow(/no final output/i);
    expect(lines).toEqual([]);
  });

  it('propagates a failed run', async () => {
    const error = new Error('Model unavailable');
    await expect(runExample(modelError(error))).rejects.toBe(error);
    expect(lines).toEqual([]);
  });
});
