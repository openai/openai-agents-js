import { afterEach, expect, it, vi } from 'vitest';
import { setDefaultModelProvider, setTracingDisabled } from '@openai/agents';
import {
  assistantMessage,
  functionCall,
  ScriptedModel,
} from '@openai/agents/testing';
import { main as runWeather } from './forcing-tool-use';
import { generateOutline } from './llm-as-a-judge';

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
