import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  getDefaultOpenAIClient,
  setDefaultOpenAIClient,
  setDefaultModelProvider,
  OpenAIProvider,
  ModelTimeoutError,
  Runner,
  type protocol,
} from '@openai/agents';
import OpenAI from 'openai';
import { fileURLToPath } from 'node:url';
import { ScriptedModel, assistantMessage } from '@openai/agents/testing';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  question: vi.fn(),
  closePrompt: vi.fn(),
  closeBrowser: vi.fn(),
  launch: vi.fn(),
  getByRole: vi.fn(),
  goto: vi.fn(),
  mouse: {
    click: vi.fn(),
    dblclick: vi.fn(),
    move: vi.fn(),
    down: vi.fn(),
    up: vi.fn(),
  },
}));

vi.mock('@openai/agents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@openai/agents')>()),
  run: mocks.run,
  withTrace: async (_name: string, callback: () => Promise<unknown>) =>
    callback(),
}));

vi.mock('node:readline/promises', () => ({
  createInterface: () => ({
    question: mocks.question,
    close: mocks.closePrompt,
  }),
}));

vi.mock('playwright', () => ({
  chromium: {
    launch: mocks.launch.mockImplementation(async () => ({
      close: mocks.closeBrowser,
      newPage: async () => ({
        setViewportSize: async () => {},
        setContent: async () => {},
        waitForLoadState: async () => {},
        screenshot: async () => Buffer.from('synthetic screenshot'),
        mouse: mocks.mouse,
        getByRole: mocks.getByRole,
        goto: mocks.goto,
      }),
    })),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  vi.stubEnv('OPENAI_API_KEY', 'test-key');
  vi.stubEnv('OPENAI_BASE_URL', 'https://example.invalid/v1');
  vi.stubEnv('COMPUTER_USE_START_URL', '');
  vi.stubGlobal(
    'fetch',
    vi.fn().mockRejectedValue(new Error('Unexpected fetch')),
  );
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('does not start the ordinary CLI when imported', async () => {
  mocks.run.mockResolvedValue({ finalOutput: 'Done' });
  await import('./computer-use');
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.launch).not.toHaveBeenCalled();
});

it.each(['computer-use', 'computer-use-hitl'])(
  'uses the environment for the %s CLI and does not retry HTTP 429',
  async (name) => {
    const send = vi.fn(async () =>
      Response.json({ error: { message: 'Rate limited' } }, { status: 429 }),
    );
    vi.stubGlobal('fetch', send);
    const runner = new Runner({ tracingDisabled: true });
    // Capture the failure before the CLI exits, keeping both retry layers real.
    let failure: unknown;
    mocks.run.mockImplementation(async (agent, input) => {
      try {
        return await runner.run(agent, input);
      } catch (error) {
        failure = error;
        return { finalOutput: 'Done' };
      }
    });
    const argv = process.argv;
    try {
      process.argv = [
        argv[0],
        fileURLToPath(new URL(`./${name}.ts`, import.meta.url)),
      ];
      if (name === 'computer-use') await import('./computer-use');
      else await import('./computer-use-hitl');
      await vi.waitFor(() => expect(mocks.closeBrowser).toHaveBeenCalledOnce());
      expect(failure).toMatchObject({ status: 429 });
      expect(mocks.run.mock.calls[0][0].modelSettings).toMatchObject({
        toolChoice: 'required',
        timeoutMs: 30_000,
        retry: { maxRetries: 0 },
      });
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith(
        'https://example.invalid/v1/responses',
        expect.anything(),
      );
    } finally {
      process.argv = argv;
    }
  },
);

it('keeps run state and cause out of the CLI timeout diagnostic', async () => {
  const { handleComputerUseError } = await import('./playwrightComputer');
  const timeout = Object.assign(
    new ModelTimeoutError({
      timeoutMs: 30_000,
      cause: new Error('private cause'),
    }),
    { state: { screenshot: 'private screenshot' } },
  );
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('exit');
  });
  try {
    expect(() => handleComputerUseError(timeout)).toThrow('exit');
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'Model call timed out after 30000ms.',
    );
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  } finally {
    vi.restoreAllMocks();
  }
});

describe.each(['singletonComputer', 'computerPerRequest'] as const)(
  '%s approval policy',
  (mode) => {
    const child = {};
    const button = {
      contains: (node: unknown): boolean => node === button || node === child,
    };
    const elementFromPoint = vi.fn();
    let buttons: (typeof button)[];

    beforeEach(() => {
      // Run the example's page callback against a controllable hit target.
      buttons = [button];
      elementFromPoint.mockReturnValue(button);
      vi.stubGlobal('document', { elementFromPoint });
      mocks.getByRole.mockReturnValue({
        evaluateAll: async <T>(
          evaluate: (nodes: typeof buttons, arg: T) => boolean,
          arg: T,
        ) => evaluate(buttons, arg),
      });
      vi.stubEnv('AUTO_APPROVE_HITL', '0');
      mocks.question.mockImplementation(async () => {
        for (const mouseOperation of Object.values(mocks.mouse)) {
          expect(mouseOperation).not.toHaveBeenCalled();
        }
        return 'yes';
      });
    });

    async function runExample(
      actions: protocol.ComputerAction[],
      batched = false,
      providerData?: Record<string, unknown>,
    ) {
      const model = new ScriptedModel([
        [
          {
            type: 'computer_call',
            callId: 'synthetic-computer-call',
            status: 'completed',
            providerData,
            ...(batched ? { actions } : { action: actions[0] }),
          },
        ],
        [assistantMessage('Done')],
      ]);
      const runner = new Runner({ tracingDisabled: true });
      let configuredAgent: Agent | undefined;
      mocks.run.mockImplementation((agent, input) => {
        configuredAgent ??= agent.clone({ model });
        return runner.run(configuredAgent!, input);
      });
      const example = await import('./computer-use-hitl');
      // Importing an example for testing must not start a model/browser run.
      expect(mocks.run).not.toHaveBeenCalled();
      const previous = getDefaultOpenAIClient();
      setDefaultOpenAIClient(new OpenAI());
      try {
        await example[mode]();
      } finally {
        setDefaultOpenAIClient(previous!);
      }
      model.assertComplete();
      expect(mocks.closeBrowser).toHaveBeenCalledOnce();
    }

    it('refuses a provider-only route before opening the browser or sending data', async () => {
      mocks.run.mockResolvedValue({ finalOutput: 'Done' });
      setDefaultModelProvider(
        new OpenAIProvider({ baseURL: 'https://proxy.example.test/v1' }),
      );
      try {
        const example = await import('./computer-use-hitl');
        await expect(example[mode]()).rejects.toThrow('setDefaultOpenAIClient');
        expect(mocks.launch).not.toHaveBeenCalled();
        expect(mocks.run).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        setDefaultModelProvider(
          new OpenAIProvider({ cacheResponsesWebSocketModels: false }),
        );
      }
    });

    it('keeps the configured route through approval without retrying the screenshot', async () => {
      vi.stubEnv('OPENAI_API_KEY', undefined);
      const requests: string[] = [];
      const apiKey = vi.fn(async () => 'synthetic-key');
      const client = new OpenAI({
        apiKey,
        baseURL: 'https://proxy.example.test/v1',
        maxRetries: 2,
        fetch: async (url, init) => {
          requests.push(String(url));
          if (requests.length === 1) {
            return Response.json({
              id: 'resp_screen',
              status: 'completed',
              output: [
                {
                  type: 'computer_call',
                  id: 'cu_screen',
                  call_id: 'call_screen',
                  status: 'completed',
                  actions: [{ type: 'click', x: 10, y: 20, button: 'left' }],
                },
              ],
            });
          }
          expect(String(init?.body)).toContain(
            Buffer.from('synthetic screenshot').toString('base64'),
          );
          return Response.json(
            { error: { message: 'Rate limited' } },
            { status: 429 },
          );
        },
      });
      const previous = getDefaultOpenAIClient();
      setDefaultOpenAIClient(client);
      const replacement = new OpenAI({ apiKey: 'other-test-key' });
      mocks.question.mockImplementationOnce(async () => {
        setDefaultOpenAIClient(replacement);
        return 'yes';
      });
      try {
        const runner = new Runner({ tracingDisabled: true });
        mocks.run.mockImplementation((agent, input) =>
          runner.run(agent, input),
        );
        const example = await import('./computer-use-hitl');
        await expect(example[mode]()).rejects.toMatchObject({ status: 429 });
        expect(requests).toEqual([
          'https://proxy.example.test/v1/responses',
          'https://proxy.example.test/v1/responses',
        ]);
        expect(apiKey).toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(mocks.question).toHaveBeenCalledOnce();
        expect(getDefaultOpenAIClient()).toBe(replacement);
        expect(client.maxRetries).toBe(2);
        expect(mocks.closeBrowser).toHaveBeenCalledOnce();
      } finally {
        setDefaultOpenAIClient(previous!);
      }
    });

    const pointerActions: protocol.ComputerAction[] = [
      { type: 'click', x: 10, y: 20, button: 'left' },
      { type: 'double_click', x: 10, y: 20 },
      {
        type: 'drag',
        path: [
          { x: 10, y: 20 },
          { x: 30, y: 40 },
        ],
      },
    ];

    it.each(pointerActions)(
      'waits for approval before $type',
      async (action) => {
        await runExample([action]);
        expect(mocks.question).toHaveBeenCalledOnce();
        expect(mocks.closePrompt).toHaveBeenCalledOnce();
        expect(mocks.run).toHaveBeenCalledTimes(2);
        if (action.type === 'click') {
          expect(mocks.mouse.click).toHaveBeenCalledExactlyOnceWith(10, 20, {
            button: 'left',
          });
        } else if (action.type === 'double_click') {
          expect(mocks.mouse.dblclick).toHaveBeenCalledExactlyOnceWith(10, 20);
        } else {
          expect(mocks.mouse.down).toHaveBeenCalledOnce();
          expect(mocks.mouse.up).toHaveBeenCalledOnce();
          expect(mocks.mouse.move.mock.calls).toEqual([
            [10, 20],
            [30, 40],
          ]);
        }
      },
    );

    it.each(pointerActions)(
      'does not dispatch rejected $type',
      async (action) => {
        mocks.question.mockResolvedValue('no');
        await runExample([action]);
        expect(mocks.question).toHaveBeenCalledOnce();
        expect(mocks.run).toHaveBeenCalledTimes(2);
        expect(mocks.getByRole).not.toHaveBeenCalled();
        for (const mouseOperation of Object.values(mocks.mouse)) {
          expect(mouseOperation).not.toHaveBeenCalled();
        }
      },
    );

    it('skips the approved click when the safety check is declined', async () => {
      mocks.question.mockResolvedValueOnce('yes').mockResolvedValueOnce('no');
      await runExample([pointerActions[0]], false, {
        pendingSafetyChecks: [{ id: 'check-1', code: 'sensitive_domain' }],
      });
      expect(mocks.question).toHaveBeenCalledTimes(2);
      expect(mocks.getByRole).not.toHaveBeenCalled();
      expect(mocks.mouse.click).not.toHaveBeenCalled();
    });

    it('accepts a child of the exact forecast button at the requested point', async () => {
      elementFromPoint.mockReturnValue(child);
      await runExample([{ type: 'click', x: 30, y: 40, button: 'right' }]);
      expect(mocks.getByRole).toHaveBeenCalledExactlyOnceWith('button', {
        name: 'Refresh forecast',
        exact: true,
      });
      expect(elementFromPoint).toHaveBeenCalledExactlyOnceWith(30, 40);
      expect(mocks.mouse.click).toHaveBeenCalledExactlyOnceWith(30, 40, {
        button: 'right',
      });
    });

    it.each(['missing', 'duplicated', 'covered', 'outside the viewport'])(
      'blocks a click when the target becomes %s during approval',
      async (change) => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.question.mockImplementationOnce(async () => {
          expect(mocks.getByRole).not.toHaveBeenCalled();
          if (change === 'missing') buttons = [];
          if (change === 'duplicated') buttons.push({ contains: () => false });
          if (change === 'covered') elementFromPoint.mockReturnValue({});
          if (change === 'outside the viewport')
            elementFromPoint.mockReturnValue(null);
          return 'yes';
        });
        await runExample([pointerActions[0]]);
        expect(mocks.mouse.click).not.toHaveBeenCalled();
        expect(mocks.run).toHaveBeenCalledTimes(2);
        expect(log).toHaveBeenCalledOnce();
      },
    );

    it('checks again after the first click moves the button and stops the batch', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mocks.mouse.click.mockImplementationOnce(() => {
        elementFromPoint.mockReturnValue({});
      });
      await runExample(
        [pointerActions[0], pointerActions[1], { type: 'move', x: 3, y: 4 }],
        true,
      );
      expect(mocks.mouse.click).toHaveBeenCalledOnce();
      expect(elementFromPoint).toHaveBeenCalledTimes(2);
      expect(mocks.mouse.dblclick).not.toHaveBeenCalled();
      expect(mocks.mouse.move).not.toHaveBeenCalled();
    });

    it('requires approval and checks the target on a custom start page', async () => {
      vi.stubEnv('AUTO_APPROVE_HITL', '1');
      vi.stubEnv('COMPUTER_USE_START_URL', 'https://example.test/weather');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      buttons = [];
      await runExample([pointerActions[1]]);
      expect(mocks.goto).toHaveBeenCalledOnce();
      expect(mocks.question).toHaveBeenCalledOnce();
      expect(mocks.getByRole).toHaveBeenCalledOnce();
      expect(mocks.mouse.dblclick).not.toHaveBeenCalled();
    });

    it('pauses the entire batch before a later double click', async () => {
      await runExample(
        [
          { type: 'move', x: 1, y: 2 },
          { type: 'double_click', x: 10, y: 20 },
        ],
        true,
      );
      expect(mocks.question).toHaveBeenCalledOnce();
      expect(mocks.question.mock.calls[0][0]).toContain(
        '{"type":"double_click","x":10,"y":20}',
      );
      expect(mocks.mouse.move).toHaveBeenCalledExactlyOnceWith(1, 2);
      expect(mocks.mouse.dblclick).toHaveBeenCalledExactlyOnceWith(10, 20);
    });

    it('maps wheel to the middle button', async () => {
      await runExample([{ type: 'click', x: 1, y: 2, button: 'wheel' }]);
      expect(mocks.mouse.click).toHaveBeenCalledExactlyOnceWith(1, 2, {
        button: 'middle',
      });
    });

    it('never substitutes a left click for a browser navigation button', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      await runExample([{ type: 'click', x: 1, y: 2, button: 'back' }]);
      expect(log).toHaveBeenCalledOnce();
      expect(mocks.mouse.click).not.toHaveBeenCalled();
    });

    it('allows a pointer move without prompting', async () => {
      await runExample([{ type: 'move', x: 1, y: 2 }]);
      expect(mocks.question).not.toHaveBeenCalled();
      expect(mocks.run).toHaveBeenCalledOnce();
      expect(mocks.mouse.move).toHaveBeenCalledExactlyOnceWith(1, 2);
    });
  },
);
