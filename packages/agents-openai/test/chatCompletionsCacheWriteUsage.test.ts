import { describe, expect, it } from 'vitest';
import OpenAI from 'openai';
import { Agent, Runner } from '@openai/agents-core';
import { OpenAIProvider } from '../src/openaiProvider';

const usage = {
  prompt_tokens: 2000,
  completion_tokens: 5,
  total_tokens: 2005,
  prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 1800 },
  completion_tokens_details: { reasoning_tokens: 0 },
};

function chatCompletionsClient(stream: boolean) {
  const message = { role: 'assistant', content: 'Hello.' };
  // Serve the wire format so the real SDK parses the response.
  return new OpenAI({
    apiKey: 'test-key',
    fetch: async () => {
      if (!stream) {
        return Response.json({
          id: 'chatcmpl_1',
          object: 'chat.completion',
          created: 0,
          model: 'gpt-5.4',
          choices: [{ index: 0, finish_reason: 'stop', message }],
          usage,
        });
      }
      const chunks = [
        { choices: [{ index: 0, delta: message }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { choices: [], usage },
      ].map(
        (chunk) =>
          `data: ${JSON.stringify({
            id: 'chatcmpl_1',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'gpt-5.4',
            ...chunk,
          })}\n\n`,
      );
      return new Response(`${chunks.join('')}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
}

describe('Chat Completions cache write usage', () => {
  it.each([false, true])(
    'keeps prompt cache write tokens in run usage (stream=%s)',
    async (stream) => {
      const runner = new Runner({
        modelProvider: new OpenAIProvider({
          openAIClient: chatCompletionsClient(stream),
          useResponses: false,
        }),
        tracingDisabled: true,
      });
      const agent = new Agent({ name: 'Assistant', model: 'gpt-5.4' });

      const result = stream
        ? await runner.run(agent, 'Hi', { stream: true })
        : await runner.run(agent, 'Hi');
      if ('completed' in result) {
        await result.completed;
      }

      expect(result.finalOutput).toBe('Hello.');
      expect(result.state.usage.inputTokensDetails).toEqual([
        { cached_tokens: 200, cache_write_tokens: 1800 },
      ]);
    },
  );
});
