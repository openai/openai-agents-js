import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { setDefaultModelProvider, setTracingDisabled } from '@openai/agents';
import {
  assistantMessage,
  functionCall,
  ScriptedModel,
} from '@openai/agents/testing';
import { main as runWeather } from './forcing-tool-use';
import { generateOutline } from './llm-as-a-judge';
import { ask } from './runnable-citations';

const getModel = vi.fn();
setDefaultModelProvider({ getModel });
setTracingDisabled(true);

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ['default', 'Forecast received.'],
  ['first_tool', '14-20C'],
  ['custom', 'Tokyo is Sunny with wind.'],
] as const)('requires a weather lookup in %s mode', async (mode, expected) => {
  const model = new ScriptedModel();
  getModel.mockReturnValue(model);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  model.enqueue([
    functionCall('get_weather', { city: 'Tokyo' }, { callId: 'weather' }),
  ]);
  if (mode === 'default') {
    model.enqueue([assistantMessage('Forecast received.')]);
  }

  await runWeather(mode);

  model.assertComplete();
  const choices = model.calls.map(
    (call) => call.request.modelSettings.toolChoice ?? 'auto',
  );
  expect(choices).toEqual(
    mode === 'default' ? ['required', 'auto'] : ['required'],
  );
  expect(log).toHaveBeenCalledWith(expect.stringContaining(expected));
});

it.each([
  { rounds: 1, approved: true },
  { rounds: 2, approved: true },
  { rounds: 5, approved: true },
  { rounds: 5, approved: false },
])(
  'grades $rounds draft(s) with approval=$approved',
  async ({ rounds, approved }) => {
    const model = new ScriptedModel();
    getModel.mockReturnValue(model);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (let round = 1; round <= rounds; round++) {
      let score = round === 1 ? 'needs_improvement' : 'fail';
      if (approved && round === rounds) {
        score = 'pass';
      }
      const feedback = { score, feedback: `Revise draft ${round}` };
      model.enqueue([assistantMessage(`Outline ${round}`)]);
      model.enqueue([assistantMessage(JSON.stringify(feedback))]);
    }

    await generateOutline('A story about a lighthouse');

    model.assertComplete();
    for (let round = 1; round < rounds; round++) {
      expect(model.calls[2 * round].request.input).toContainEqual(
        expect.objectContaining({
          role: 'user',
          content: `Feedback: Revise draft ${round}`,
        }),
      );
    }
    const lines = log.mock.calls.map(([line]) => line);
    expect(
      lines.filter((line) => line === 'Re-running with feedback'),
    ).toHaveLength(rounds - 1);
    if (approved) {
      expect(lines).toContain(`Final story outline: Outline ${rounds}`);
      expect(lines).not.toContain(
        `Last draft (not approved): Outline ${rounds}`,
      );
    } else {
      expect(lines).toContain('No outline passed after 5 rounds.');
      expect(lines).toContain('Last draft (not approved): Outline 5');
      expect(lines).not.toContainEqual(
        expect.stringContaining('Final story outline:'),
      );
    }
  },
);

it('previews search text as it arrives and preserves citation metadata in one turn', async () => {
  const model = new ScriptedModel([
    [functionCall('search_documents', {}, { callId: 'search' })],
  ]);
  const preview: string[] = [];
  const citation = {
    document: 'policy.pdf',
    page: 7,
    metadata: { section: 'Returns' },
  };
  const result = await ask(
    {
      question: 'Am I eligible?',
      async *stream(input) {
        expect(input).toEqual({ question: 'Am I eligible?' });
        yield { answer: 'Yes, ' };
        expect(preview).toEqual(['Yes, ']);
        yield { answer: 'within 30 days.', citations: [citation] };
      },
      onText: (text) => preview.push(text),
    },
    model,
  );

  expect(preview).toEqual(['Yes, ', 'within 30 days.']);
  expect(result).toEqual({
    answer: 'Yes, within 30 days.',
    citations: [citation],
  });
  expect(model.calls).toHaveLength(1);
  expect(model.calls[0].request.modelSettings).toMatchObject({
    toolChoice: 'required',
    parallelToolCalls: false,
  });
});

it('propagates a search failure after a partial preview', async () => {
  const model = new ScriptedModel([
    [functionCall('search_documents', {}, { callId: 'search' })],
  ]);
  const preview: string[] = [];
  await expect(
    ask(
      {
        question: 'Am I eligible?',
        async *stream() {
          yield { answer: 'Partial answer' };
          throw new Error('Retrieval timed out.');
        },
        onText: (text) => preview.push(text),
      },
      model,
    ),
  ).rejects.toThrow('Retrieval timed out.');
  expect(preview).toEqual(['Partial answer']);
});

it('rejects an answer without citations', async () => {
  const model = new ScriptedModel([
    [functionCall('search_documents', {}, { callId: 'search' })],
  ]);
  await expect(
    ask(
      {
        question: 'Am I eligible?',
        async *stream() {
          yield { answer: 'Uncited text' };
        },
        onText: vi.fn(),
      },
      model,
    ),
  ).rejects.toBeInstanceOf(z.ZodError);
});

it('rejects a mixed preview even when the first search has citations', async () => {
  const model = new ScriptedModel([
    [
      functionCall('search_documents', {}, { callId: 'first' }),
      functionCall('search_documents', {}, { callId: 'second' }),
    ],
  ]);
  const preview: string[] = [];
  let searches = 0;
  await expect(
    ask(
      {
        question: 'Am I eligible?',
        async *stream() {
          if (++searches === 1) {
            yield {
              answer: 'Yes',
              citations: [{ document: 'policy.pdf', page: 7 }],
            };
          } else {
            yield { answer: 'No' };
          }
        },
        onText: (text) => preview.push(text),
      },
      model,
    ),
  ).rejects.toThrow('Expected exactly one search result');
  expect(preview).toContain('Yes');
  expect(preview).toContain('No');
});

it('requires a real search in each run regardless of model-supplied citations', async () => {
  const fabricated = assistantMessage(
    JSON.stringify({
      answer: 'Fabricated answer',
      citations: [{ document: 'fake.pdf', page: 1 }],
    }),
  );
  const model = new ScriptedModel([
    [fabricated],
    [fabricated, functionCall('search_documents', {}, { callId: 'real' })],
    [fabricated],
  ]);
  const search = {
    question: 'Am I eligible?',
    async *stream() {
      yield {
        answer: 'Real answer',
        citations: [{ document: 'real.pdf', page: 2 }],
      };
    },
    onText: vi.fn(),
  };

  await expect(ask(search, model)).rejects.toThrow(
    'did not call the search tool',
  );
  expect(search.onText).not.toHaveBeenCalled();
  await expect(ask(search, model)).resolves.toEqual({
    answer: 'Real answer',
    citations: [{ document: 'real.pdf', page: 2 }],
  });
  await expect(ask(search, model)).rejects.toThrow(
    'did not call the search tool',
  );
  expect(search.onText).toHaveBeenCalledExactlyOnceWith('Real answer');
});
