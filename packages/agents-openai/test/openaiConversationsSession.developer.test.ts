import { Agent, Runner } from '@openai/agents-core';
import OpenAI from 'openai';
import { expect, it } from 'vitest';
import { OpenAIConversationsSession, OpenAIResponsesModel } from '../src';

const message: OpenAI.Conversations.Message = {
  id: 'msg_1',
  type: 'message',
  role: 'developer',
  status: 'completed',
  content: [{ type: 'input_text', text: 'Answer in French.' }],
};

it('replays a stored developer instruction with its original role', async () => {
  // Capture the Responses request after both real wire conversions.
  let input: unknown;
  const client = new OpenAI({
    apiKey: 'test',
    fetch: async (url, init) => {
      if (new URL(String(url)).pathname.endsWith('/responses')) {
        input = JSON.parse(String(init?.body)).input;
        return Response.json({
          id: 'resp_1',
          object: 'response',
          status: 'completed',
          output: [
            {
              id: 'msg_2',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                { type: 'output_text', text: 'Bonjour', annotations: [] },
              ],
            },
          ],
        });
      }
      const data = init?.method === 'GET' ? [message] : [];
      return Response.json({ object: 'list', data, has_more: false });
    },
  });
  const session = new OpenAIConversationsSession({
    client,
    conversationId: 'conv_1',
  });
  const agent = new Agent({
    name: 'Assistant',
    model: new OpenAIResponsesModel(client, 'gpt-5.4'),
  });
  await new Runner({ tracingDisabled: true }).run(agent, 'Hello', { session });
  expect(input).toEqual([message, { role: 'user', content: 'Hello' }]);
});

it('returns and deletes the newest developer message by its conversation item ID', async () => {
  let deleted: string | undefined;
  const client = new OpenAI({
    apiKey: 'test',
    fetch: async (url, init) => {
      if (init?.method === 'DELETE') {
        deleted = new URL(String(url)).pathname;
        return Response.json({ id: 'conv_1', object: 'conversation' });
      }
      return Response.json({
        object: 'list',
        data: [message],
        has_more: false,
      });
    },
  });
  const session = new OpenAIConversationsSession({
    client,
    conversationId: 'conv_1',
  });
  const [item] = await session.getItems();
  expect(item).toMatchObject({
    type: 'unknown',
    id: message.id,
    providerData: { role: 'developer', content: message.content },
  });
  expect(await session.popItem()).toEqual(item);
  expect(deleted).toBe('/v1/conversations/conv_1/items/msg_1');
});
