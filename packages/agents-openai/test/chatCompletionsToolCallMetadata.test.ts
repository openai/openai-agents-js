import { describe, expect, it } from 'vitest';
import OpenAI from 'openai';
import { Agent, Runner, tool } from '@openai/agents-core';
import { z } from 'zod';
import { OpenAIProvider } from '../src/openaiProvider';

describe('streamed Chat Completions tool call metadata', () => {
  const signature = { google: { thought_signature: 'sig' } };
  const weather = (id: string, city: string) => ({
    id,
    type: 'function',
    function: { name: 'get_weather', arguments: JSON.stringify({ city }) },
  });

  it.each([
    {
      name: 'one call without an index',
      deltas: [[{ ...weather('call_1', 'Taipei'), extra_content: signature }]],
      expected: [signature],
    },
    {
      name: 'a call whose raw event is redacted before replay',
      deltas: [[{ ...weather('call_1', 'Taipei'), extra_content: signature }]],
      redactRawCalls: true,
      expected: [signature],
    },
    {
      name: 'parallel indexed calls and later metadata on the first call',
      deltas: [
        [
          {
            ...weather('call_1', 'Taipei'),
            index: 0,
            extra_content: signature,
          },
          { ...weather('call_2', 'Kaohsiung'), index: 1 },
        ],
        [
          {
            index: 0,
            extra_content: {
              google: { other: 'later' },
              vendor: { tag: 'value' },
            },
          },
        ],
      ],
      expected: [
        {
          google: { thought_signature: 'sig', other: 'later' },
          vendor: { tag: 'value' },
        },
        undefined,
      ],
    },
  ])(
    'replays metadata on $name',
    async ({ deltas, expected, redactRawCalls }) => {
      const bodies: any[] = [];
      const client = new OpenAI({
        apiKey: 'test-key',
        baseURL: 'https://example.test/v1/',
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(init!.body as string));
          const first = bodies.length === 1;
          const parts = first
            ? deltas.map((tool_calls) => ({ role: 'assistant', tool_calls }))
            : [{ role: 'assistant', content: 'Sunny.' }];
          const chunks = [...parts, {}].map(
            (delta, i) =>
              'data: ' +
              JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta,
                    finish_reason:
                      i === parts.length
                        ? first
                          ? 'tool_calls'
                          : 'stop'
                        : null,
                  },
                ],
              }) +
              '\n\n',
          );
          return new Response(chunks.join('') + 'data: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      });
      const agent = new Agent({
        name: 'Weather',
        model: 'gemini-3-flash-preview',
        tools: [
          tool({
            name: 'get_weather',
            description: 'Gets the weather for a city.',
            parameters: z.object({ city: z.string() }),
            execute: async ({ city }) => `Sunny in ${city}.`,
          }),
        ],
      });
      const runner = new Runner({
        modelProvider: new OpenAIProvider({
          openAIClient: client,
          useResponses: false,
        }),
        tracingDisabled: true,
      });
      const result = await runner.run(agent, 'Weather?', { stream: true });
      if (redactRawCalls) {
        let redacted = false;
        for await (const event of result) {
          if (
            event.type === 'raw_model_stream_event' &&
            event.data.type === 'response_started'
          ) {
            const delta = event.data.providerData?.choices[0].delta;
            if (delta?.tool_calls) {
              delta.tool_calls = delta.tool_calls.map(
                ({ id, type, function: fn }: any) => ({
                  id,
                  type,
                  function: fn,
                }),
              );
              redacted = true;
            }
          }
        }
        expect(redacted).toBe(true);
      }
      await result.completed;
      expect(result.finalOutput).toBe('Sunny.');
      expect(bodies).toHaveLength(2);
      const replay = bodies[1].messages.find(
        (message: any) => message.tool_calls,
      );
      expect(replay.tool_calls.map((call: any) => call.extra_content)).toEqual(
        expected,
      );
    },
  );
});
