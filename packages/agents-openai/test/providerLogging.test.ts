import { afterEach, describe, it, expect, vi } from 'vitest';
import { withTrace, type ModelRequest } from '@openai/agents-core';
import { OpenAIResponsesModel, OpenAIChatCompletionsModel } from '../src';
import logger from '../src/logger';

const historySecret = 'private-lookup-result';
const argumentSecret = 'private-lookup-argument';
const args = JSON.stringify({ query: argumentSecret });
const request = {
  input: [
    {
      type: 'function_call',
      callId: 'prior',
      name: 'lookup',
      arguments: '{}',
      status: 'completed',
    },
    {
      type: 'function_call_result',
      callId: 'prior',
      name: 'lookup',
      output: historySecret,
      status: 'completed',
    },
  ],
  tools: [
    {
      type: 'function',
      name: 'lookup',
      description: 'Lookup',
      parameters: {
        type: 'object',
        required: [],
        additionalProperties: false,
        properties: { query: { type: 'string' } },
      },
      strict: false,
    },
  ],
  handoffs: [],
  modelSettings: {},
  outputType: 'text',
  tracing: false,
} satisfies ModelRequest;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(['Responses', 'Chat Completions'])(
  '%s provider logging',
  (mode) => {
    it.each([
      [true, false],
      [false, true],
      [true, true],
      [false, false],
    ])('suppresses model=%s tool=%s', async (modelFlag, toolFlag) => {
      vi.stubEnv('OPENAI_AGENTS_DONT_LOG_MODEL_DATA', String(modelFlag));
      vi.stubEnv('OPENAI_AGENTS_DONT_LOG_TOOL_DATA', String(toolFlag));

      const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const model =
        mode === 'Responses'
          ? new OpenAIResponsesModel(
              {
                responses: {
                  create: async () => ({
                    id: 'resp',
                    output: [
                      {
                        type: 'function_call',
                        call_id: 'next',
                        name: 'lookup',
                        arguments: args,
                        status: 'completed',
                      },
                    ],
                  }),
                },
              } as any,
              'test',
            )
          : new OpenAIChatCompletionsModel(
              {
                chat: {
                  completions: {
                    create: async () => ({
                      id: 'resp',
                      choices: [
                        {
                          message: {
                            role: 'assistant',
                            tool_calls: [
                              {
                                id: 'next',
                                type: 'function',
                                function: { name: 'lookup', arguments: args },
                              },
                            ],
                          },
                        },
                      ],
                    }),
                  },
                },
              } as any,
              'test',
            );
      const { output } = await withTrace('test', () =>
        model.getResponse(request),
      );
      expect(output?.[0]).toMatchObject({
        type: 'function_call',
        arguments: args,
      });
      if (modelFlag || toolFlag) {
        expect(debug.mock.calls).toEqual([
          ['Calling LLM'],
          ['Response received'],
        ]);
      }
      const logs = JSON.stringify(debug.mock.calls);
      for (const secret of [historySecret, argumentSecret]) {
        expect(logs.includes(secret), secret).toBe(!modelFlag && !toolFlag);
      }
    });
  },
);
