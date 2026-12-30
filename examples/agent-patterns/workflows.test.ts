import { once } from 'node:events';
import readline from 'node:readline/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  setDefaultModelProvider,
  setTracingDisabled,
  Usage,
} from '@openai/agents';
import {
  assistantMessage,
  functionCall,
  modelError,
  modelStreamResponder,
  ScriptedModel,
} from '@openai/agents/testing';
import { main as runTranslation } from './agents-as-tools-structured';
import { DemoServices, runBooking } from './background-booking';
import { main as runWeather } from './forcing-tool-use';
import { main as runLiveInput } from './live-input';
import { generateOutline } from './llm-as-a-judge';
import { analyze } from './persistent-reasoning';
import { main as runRouting } from './routing';
import { ask, main as runCitations } from './runnable-citations';
import { main as runStreamingGuardrails } from './streaming-guardrails';

const getModel = vi.fn();
setDefaultModelProvider({ getModel });
setTracingDisabled(true);

afterEach(() => {
  vi.restoreAllMocks();
});

it('shows only validated field names for the delegated translation', async () => {
  const model = new ScriptedModel([
    [assistantMessage('Direct answer')],
    [
      functionCall(
        'translate_text',
        {
          text: 'Private text',
          source: 'Spanish',
          target: 'French',
        },
        { callId: 'translate' },
      ),
    ],
    [assistantMessage('Nested answer')],
    [assistantMessage('Delegated answer')],
  ]);
  getModel.mockReturnValue(model);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});

  await runTranslation();

  model.assertComplete();
  expect(log.mock.calls).toEqual([
    ['Translator agent direct run:', 'Direct answer'],
    ['Validated translation fields:', 'text, source, target'],
    ['Translator agent as tool:', 'Delegated answer'],
  ]);
});

it('shows the handoff once and keeps the routed agent for the next message', async () => {
  const model = new ScriptedModel([
    [functionCall('transfer_to_spanish_agent', {}, { callId: 'route' })],
    [assistantMessage('Hola!')],
    [assistantMessage('Bien.')],
  ]);
  getModel.mockReturnValue(model);
  vi.spyOn(readline.Interface.prototype, 'question')
    .mockResolvedValueOnce('Hola')
    .mockResolvedValueOnce('¿Cómo estás?')
    .mockResolvedValue('exit');
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  await runRouting();

  model.assertComplete();
  expect(
    write.mock.calls
      .map(([text]) => text)
      .join('')
      .trim(),
  ).toBe('Active agent: spanish_agent\nHola!\nBien.');
  expect(model.calls[2].request.systemInstructions).toBe(
    'You only speak Spanish',
  );
  expect(model.calls[2].request.input).toContainEqual(
    expect.objectContaining({ role: 'user', content: 'Hola' }),
  );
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

it('escapes terminal controls in the preview and final display without changing the result', async () => {
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const citation = { document: 'policy\u009b2K\u202e.pdf', page: 3 };
  await runCitations(async function* () {
    yield { answer: 'Café\t\u001b' };
    yield { answer: '[2K\rOK\n', citations: [citation] };
  });

  expect(write.mock.calls.map(([text]) => text).join('')).toBe(
    'Preview: Café\t\\u001b[2K\\u000dOK\n',
  );
  const display = log.mock.calls[0][1];
  expect(display).toContain('policy\\u009b2K\\u202e.pdf');
  expect(JSON.parse(display)).toEqual({
    answer: 'Café\t\u001b[2K\rOK\n',
    citations: [citation],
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

const booking = { requestId: 'approved', calendarId: 'team', slot: 'noon' };

function bookingCall(callId: string) {
  return functionCall('book_meeting', {}, { callId });
}

it('retries only the save after losing the queue acknowledgement', async () => {
  const services = new DemoServices();
  services.loseNextAck = true;
  const model = new ScriptedModel([[bookingCall('first')]]);

  expect(await runBooking(booking, services, model)).toBe(
    'Your meeting is booked for noon.',
  );
  const event = services.events.get('approved')!;
  expect(services.pending.get('approved')).toEqual(event);
  expect(services.bookings.size).toBe(0);

  await services.submitSave(event);
  expect(services.pending.size).toBe(0);
  expect(services.jobs).toEqual([event, event]);
  for (const job of services.jobs) services.saveBooking(job);
  expect([...services.bookings.values()]).toEqual([event]);
  expect(services.events.size).toBe(1);
});

it('reuses an approved booking across calls and rejects conflicting details', async () => {
  const services = new DemoServices();
  const model = new ScriptedModel([
    [bookingCall('first')],
    [bookingCall('retry')],
    [bookingCall('changed')],
  ]);

  await runBooking(booking, services, model);
  await runBooking(booking, services, model);
  expect(services.events.size).toBe(1);
  expect(services.jobs).toHaveLength(2);
  expect(services.jobs[1]).toEqual(services.jobs[0]);

  await expect(
    runBooking({ ...booking, slot: 'evening' }, services, model),
  ).rejects.toMatchObject({
    error: { message: 'This request ID belongs to a different booking.' },
  });
  expect(services.jobs).toHaveLength(2);
  expect(services.events.get('approved')?.slot).toBe('noon');
});

it('keeps unconfirmed calendar events out of the queue', async () => {
  const services = new DemoServices();
  services.events.set('approved', {
    ...booking,
    eventId: 'declined',
    confirmed: false,
  });
  const model = new ScriptedModel([[bookingCall('first')]]);

  expect(await runBooking(booking, services, model)).toBe(
    'The calendar did not confirm the booking.',
  );
  expect(services.pending.size).toBe(0);
  expect(services.jobs).toHaveLength(0);
});

it('requires a booking tool result in each run even with unrelated output items', async () => {
  const services = new DemoServices();
  const unrelated = {
    type: 'shell_call_output' as const,
    callId: 'unrelated',
    status: 'completed' as const,
    output: [],
  };
  const claim = assistantMessage('Your meeting is booked for midnight.');
  const model = new ScriptedModel([
    [claim],
    [unrelated, claim, bookingCall('real')],
    [unrelated, claim],
  ]);

  await expect(runBooking(booking, services, model)).rejects.toThrow(
    'booking tool did not execute',
  );
  expect(services.events.size).toBe(0);
  expect(await runBooking(booking, services, model)).toBe(
    'Your meeting is booked for noon.',
  );
  await expect(runBooking(booking, services, model)).rejects.toThrow(
    'booking tool did not execute',
  );
  expect(services.jobs).toHaveLength(1);
  expect(services.pending.size).toBe(0);
  model.assertComplete();
});

it('rejects a tool argument error before any booking executes', async () => {
  const services = new DemoServices();
  const model = new ScriptedModel([
    [functionCall('book_meeting', '{', { callId: 'invalid' })],
  ]);

  await expect(runBooking(booking, services, model)).rejects.toThrow(
    'booking tool did not execute',
  );
  expect(services.events.size).toBe(0);
  expect(services.jobs).toHaveLength(0);
});

it('renews the analysis on the second worker without resetting the turn budget', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const first = new ScriptedModel([
    {
      output: [
        assistantMessage('Checking the total.', { phase: 'commentary' }),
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
  const second = new ScriptedModel([[assistantMessage('25%')]]);

  const result = await analyze(first, second);

  first.assertComplete();
  second.assertComplete();
  expect(log).toHaveBeenCalledWith('Progress:', 'Checking the total.');
  expect(result.finalOutput).toBe('25%');
  expect(result.state.hasRemainingTurns).toBe(false);
  const reasoning = { experimental: { persistent: { deadline: '24h' } } };
  expect(second.calls[0].request.modelSettings.reasoning).toEqual(reasoning);
  expect(second.calls[0].request.input.at(-1)).toEqual({
    type: 'configuration_update',
    reasoning,
  });
});

it('prints only the last of two answers without a live model', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await runLiveInput();
  expect(log.mock.calls).toEqual([
    ['Answers: 2'],
    ['Book club starts at 6 PM in Room 2.'],
  ]);
});

function verdict(isReadableByTenYearOld: boolean) {
  return [
    assistantMessage(
      JSON.stringify({ reasoning: 'readability', isReadableByTenYearOld }),
    ),
  ];
}

it.each([
  { lengths: [0], checks: [] },
  { lengths: [299], checks: [299] },
  { lengths: [301], checks: [301] },
  { lengths: [300, 300, 4], checks: [300, 600, 604] },
  { lengths: [900, 1, 1], checks: [900, 902] },
])(
  'checks cumulative streaming text once at each interval and tail for $lengths',
  async ({ lengths, checks }) => {
    const chunks = lengths.map((length, index) => String(index).repeat(length));
    const model = new ScriptedModel([
      chunks.map((text) => assistantMessage(text)),
      ...checks.map(() => verdict(true)),
    ]);
    getModel.mockReturnValue(model);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await runStreamingGuardrails();

    model.assertComplete();
    const text = chunks.join('');
    expect(write.mock.calls.map(([chunk]) => chunk).join('')).toBe(text);
    expect(model.calls.slice(1).map((call) => call.request.input)).toEqual(
      checks.map((length) => [
        expect.objectContaining({
          role: 'user',
          content: text.slice(0, length),
        }),
      ]),
    );
  },
);

it.each([
  { stage: 'interval', chunks: ['a'.repeat(300), 'tail'] },
  { stage: 'tail', chunks: ['tail'] },
])(
  'reports a violation once and skips final output at the $stage',
  async ({ chunks }) => {
    const model = new ScriptedModel([
      chunks.map((chunk) => assistantMessage(chunk)),
      verdict(false),
    ]);
    getModel.mockReturnValue(model);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runStreamingGuardrails();

    model.assertComplete();
    expect(write.mock.calls.map(([chunk]) => chunk).join('')).toBe(chunks[0]);
    expect(log.mock.calls).toEqual([
      ['\n\nGuardrail tripped. Reasoning: readability'],
    ]);
  },
);

it.each(['violation', 'checker error'])(
  'stops an active producer on %s',
  async (outcome) => {
    const error = new Error('checker failed');
    let markStopped!: () => void;
    const stopped = new Promise<void>((resolve) => {
      markStopped = resolve;
    });
    const model = new ScriptedModel([
      modelStreamResponder(async function* ({ request: { signal } }) {
        yield { type: 'output_text_delta' as const, delta: 'a'.repeat(300) };
        if (!signal) {
          throw new Error('Expected an abort signal');
        }
        if (!signal.aborted) {
          await once(signal, 'abort');
        }
        markStopped();
        if (outcome === 'checker error') {
          throw new Error('producer cleanup failed');
        }
      }),
      outcome === 'violation' ? verdict(false) : modelError(error),
    ]);
    getModel.mockReturnValue(model);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    if (outcome === 'violation') {
      await runStreamingGuardrails();
    } else {
      await expect(runStreamingGuardrails()).rejects.toBe(error);
    }
    await stopped;
    model.assertComplete();
  },
);
