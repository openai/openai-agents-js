import { Agent, Runner } from '@openai/agents-core';
import OpenAI from 'openai';
import { expect, it } from 'vitest';
import {
  fileSearchTool,
  OpenAIConversationsSession,
  OpenAIResponsesModel,
} from '../src';

it('preserves the file search ID when saving a turn to Conversations', async () => {
  const search = {
    type: 'file_search_call',
    id: 'fs_1',
    status: 'completed',
    queries: ['returns'],
    results: null,
  };
  const answer = {
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: '37 days.', annotations: [] }],
  };
  // Capture the serialized write after both real OpenAI conversions.
  let saved: unknown;
  const client = new OpenAI({
    apiKey: 'test',
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/responses') {
        return Response.json({
          id: 'resp_1',
          object: 'response',
          status: 'completed',
          output: [search, { ...answer, id: 'msg_1' }],
        });
      }
      if (
        path === '/v1/conversations/conv_1/items' &&
        init?.method === 'POST'
      ) {
        saved = JSON.parse(String(init.body)).items;
      }
      return Response.json({ object: 'list', data: [], has_more: false });
    },
  });
  const session = new OpenAIConversationsSession({
    client,
    conversationId: 'conv_1',
  });
  const agent = new Agent({
    name: 'Assistant',
    model: new OpenAIResponsesModel(client, 'gpt-5.4'),
    tools: [fileSearchTool('vs_1')],
  });
  const input = 'What is the return period?';
  await new Runner({ tracingDisabled: true }).run(agent, input, { session });
  expect(saved).toEqual([{ role: 'user', content: input }, search, answer]);
});
