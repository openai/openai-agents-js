import { expect, it } from 'vitest';
import { z } from 'zod';
import OpenAI from 'openai';
import { Agent, Runner, tool } from '@openai/agents-core';
import { OpenAIChatCompletionsModel } from '../src/openaiChatCompletionsModel';
import { OpenAIResponsesModel } from '../src/openaiResponsesModel';
import { fileSearchTool } from '../src/tools';

it.each([false, true])(
  'pairs a Responses file search in Chat Completions history (stream=%s)',
  async (stream) => {
    const results = [{ filename: 'private.txt', text: 'private excerpt' }];
    const search = {
      type: 'file_search_call',
      id: 'fs_1',
      queries: ['policy'],
      status: 'completed',
      results,
    };
    const answer = {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'One week.', annotations: [] }],
    };
    // Capture the serialized request across both adapters, which ScriptedModel bypasses.
    const requests: string[] = [];
    const call = {
      type: 'function',
      id: 'call_1',
      function: { name: 'lookup', arguments: '{}' },
    };
    const client = new OpenAI({
      apiKey: 'test-key',
      fetch: async (url, init) => {
        if (String(url).endsWith('/responses')) {
          return Response.json({
            id: 'resp_1',
            object: 'response',
            status: 'completed',
            output: [search, answer],
          });
        }
        requests.push(init!.body as string);
        const calling = requests.length === 2;
        const message = calling
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [stream ? { ...call, index: 0 } : call],
            }
          : { role: 'assistant', content: 'Yes.' };
        const completion = {
          id: 'chat_1',
          choices: [
            {
              index: 0,
              [stream ? 'delta' : 'message']: message,
              finish_reason: calling ? 'tool_calls' : 'stop',
            },
          ],
        };
        return stream
          ? new Response(
              `data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`,
              {
                headers: { 'content-type': 'text/event-stream' },
              },
            )
          : Response.json(completion);
      },
    });
    const runner = new Runner({ tracingDisabled: true });
    const first = await runner.run(
      new Agent({
        name: 'Search',
        model: new OpenAIResponsesModel(client, 'gpt-5'),
        tools: [fileSearchTool('vs_1', { includeSearchResults: true })],
      }),
      'What is the policy?',
    );
    const history = first.history;
    expect(history).toContainEqual(
      expect.objectContaining({
        type: 'hosted_tool_call',
        providerData: expect.objectContaining({ results }),
      }),
    );
    const original = structuredClone(history);
    const chat = new Agent({
      name: 'Follow-up',
      model: new OpenAIChatCompletionsModel(client, 'gpt-4o'),
    });
    const input = [
      ...history,
      { role: 'user' as const, content: 'For everyone?' },
    ];
    const next = stream
      ? await runner.run(chat, input, { stream: true })
      : await runner.run(chat, input);
    if ('completed' in next) await next.completed;

    expect(history).toEqual(original);
    expect(requests).toHaveLength(1);
    const body = JSON.parse(requests[0]);
    expect(body.tools).toBeUndefined();
    expect(requests[0]).not.toContain('private');
    expect(body.messages).toEqual([
      { role: 'user', content: 'What is the policy?' },
      {
        role: 'assistant',
        content: [expect.objectContaining({ type: 'text', text: 'One week.' })],
        tool_calls: [
          {
            id: 'fs_1',
            type: 'function',
            function: {
              name: 'file_search_call',
              arguments: JSON.stringify({
                queries: ['policy'],
                status: 'completed',
              }),
            },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'fs_1', content: '[tool output omitted]' },
      { role: 'user', content: 'For everyone?' },
    ]);

    // Replay the same search answer without a user message to delimit the next tool turn.
    const lookup = new Agent({
      name: 'Lookup',
      model: chat.model,
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up the policy.',
          parameters: z.object({}),
          execute: async () => 'Confirmed.',
        }),
      ],
    });
    const direct = stream
      ? await runner.run(lookup, history, { stream: true })
      : await runner.run(lookup, history);
    if ('completed' in direct) await direct.completed;
    expect(JSON.parse(requests[2]).messages).toEqual([
      ...body.messages.slice(0, -1),
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: 'call_1', content: 'Confirmed.' },
    ]);
  },
);
