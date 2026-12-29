import { Agent, type AgentInputItem, Runner, tool } from '@openai/agents-core';
import OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { OpenAIChatCompletionsModel } from '../src/openaiChatCompletionsModel';
import { getInputItems } from '../src/openaiResponsesModel';

it.each([
  { stream: false, reply: 'tool-only' },
  { stream: true, reply: 'tool-only' },
  { stream: true, reply: 'with text' },
  { stream: false, reply: 'with reasoning' },
  { stream: false, reply: 'after user input' },
])(
  'replays a $reply tool turn across runs and saved history (stream=$stream)',
  async ({ stream, reply }) => {
    const text = reply === 'with text' ? 'Looking up.' : null;
    const reasoning =
      reply === 'with reasoning' ? { reasoning: 'Check both.' } : {};
    const extra = { google: { thought_signature: 'signature' } };
    const calls = ['a', 'b'].map((key, index) => ({
      id: 'call_' + key,
      type: 'function',
      function: { name: 'lookup', arguments: JSON.stringify({ key }) },
      ...(index === 0 ? { extra_content: extra } : {}),
    }));
    // Capture the serialized requests and exercise the client stream parser, which ScriptedModel bypasses.
    const requests: ChatCompletionMessageParam[][] = [];
    const client = new OpenAI({
      apiKey: 'test',
      baseURL: 'https://example.test/v1',
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init!.body as string).messages);
        const turn = requests.length;
        const calling = turn === 2;
        const message = calling
          ? {
              role: 'assistant',
              content: text,
              ...reasoning,
              tool_calls: calls,
            }
          : { role: 'assistant', content: turn === 1 ? 'Earlier.' : 'Done.' };
        const finish_reason = calling ? 'tool_calls' : 'stop';
        // Compatible providers may reuse an ID across turns.
        const id = 'shared';
        if (!stream) {
          return Response.json({
            id,
            choices: [{ index: 0, message, finish_reason }],
          });
        }
        const delta = calling
          ? {
              content: text,
              tool_calls: calls.map((call, index) => ({ ...call, index })),
            }
          : message;
        const chunk = { id, choices: [{ index: 0, delta, finish_reason }] };
        return new Response(
          `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
          {
            headers: { 'content-type': 'text/event-stream' },
          },
        );
      },
    });
    const runner = new Runner({ tracingDisabled: true });
    const agent = new Agent({
      name: 'Lookup',
      model: new OpenAIChatCompletionsModel(client, 'example'),
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up a key.',
          parameters: z.object({ key: z.string() }),
          execute: async ({ key }) => key.toUpperCase(),
        }),
      ],
    });
    const run = async (input: string | AgentInputItem[]) => {
      const result = stream
        ? await runner.run(agent, input, { stream: true })
        : await runner.run(agent, input);
      if ('completed' in result) await result.completed;
      return result.history;
    };

    const first = await run('Start');
    const next: AgentInputItem[] =
      reply === 'after user input'
        ? [{ role: 'user', content: 'Look up' }]
        : [];
    const second = await run([...first, ...next]);
    const expected = [
      { role: 'user', content: 'Start' },
      {
        role: 'assistant',
        content: [expect.objectContaining({ type: 'text', text: 'Earlier.' })],
      },
      ...next,
      {
        role: 'assistant',
        content: text
          ? [expect.objectContaining({ type: 'text', text })]
          : null,
        ...reasoning,
        tool_calls: calls,
        extra_content: extra,
      },
      { role: 'tool', tool_call_id: 'call_a', content: 'A' },
      { role: 'tool', tool_call_id: 'call_b', content: 'B' },
    ];
    expect(requests[2]).toEqual(expected);
    const saved: AgentInputItem[] = JSON.parse(JSON.stringify(second));
    await run([...saved, { role: 'user', content: 'Next' }]);
    expect(requests[3].slice(0, expected.length)).toEqual(expected);
    const responseCalls = getInputItems(saved).filter(
      (item) => item.type === 'function_call',
    );
    expect(responseCalls).toHaveLength(2);
    for (const call of responseCalls) {
      expect(call).not.toHaveProperty(
        '__openai_agents_chat_completions_leading_call',
      );
    }
  },
);
