import { Agent, Runner } from '@openai/agents-core';
import OpenAI from 'openai';
import { expect, it } from 'vitest';
import { OpenAIConversationsSession, OpenAIResponsesModel } from '../src';

const screenshot = { type: 'screenshot' } as const;
const image = 'data:image/png;base64,aW1n';

it.each(
  [[screenshot], [{ type: 'wait' } as const, screenshot]].map((actions) => ({
    actions,
  })),
)(
  'replays stored computer actions $actions with their screenshot',
  async ({ actions }) => {
    // Exercise both OpenAI wire formats without contacting either endpoint.
    let stored: Record<string, unknown>[] = [];
    let input: unknown[] = [];
    const client = new OpenAI({
      apiKey: 'test',
      fetch: async (url, init) => {
        const request = new URL(String(url));
        if (request.pathname.endsWith('/responses')) {
          input = JSON.parse(String(init?.body)).input;
          return Response.json({
            id: 'resp_1',
            object: 'response',
            status: 'completed',
            output: [
              {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                status: 'completed',
                content: [
                  { type: 'output_text', text: 'Done', annotations: [] },
                ],
              },
            ],
          });
        }
        if (init?.method === 'POST') {
          stored = JSON.parse(String(init.body)).items;
          return Response.json({ object: 'list', data: [], has_more: false });
        }
        expect(request.search).toContain(
          'computer_call_output.output.image_url',
        );
        const data = stored.map((item, i) => ({
          ...item,
          id: 'item_' + i,
          status: 'completed',
          current_url: 'https://example.com',
        }));
        return Response.json({
          object: 'list',
          data:
            request.searchParams.get('order') === 'desc'
              ? data.reverse()
              : data,
          has_more: false,
        });
      },
    });
    const session = new OpenAIConversationsSession({
      client,
      conversationId: 'conv_1',
    });
    const checks = [{ id: 'check_1', code: 'confirm', message: 'Confirm' }];
    await session.addItems([
      {
        type: 'computer_call',
        id: 'cu_1',
        callId: 'call_1',
        status: 'completed',
        action: actions[0],
        actions,
        providerData: { pendingSafetyChecks: checks },
      },
      {
        type: 'computer_call_result',
        callId: 'call_1',
        output: { type: 'computer_screenshot', data: image },
        providerData: { acknowledgedSafetyChecks: checks },
      },
    ]);
    const output = {
      type: 'computer_call_output',
      call_id: 'call_1',
      output: { type: 'computer_screenshot', image_url: image },
      acknowledged_safety_checks: checks,
    };
    const call = {
      type: 'computer_call',
      call_id: 'call_1',
      status: 'completed',
      pending_safety_checks: checks,
      ...(actions.length === 1 ? { action: screenshot } : { actions }),
    };
    expect(stored).toEqual([call, output]);
    expect(
      session.prepareHistoryItemsForPersistenceComparison(
        await session.getItems(),
      ),
    ).toEqual(stored);
    expect(await session.getItems(2)).toMatchObject([
      { type: 'computer_call', callId: 'call_1' },
      {
        id: 'item_1',
        type: 'computer_call_result',
        callId: 'call_1',
        output: { type: 'computer_screenshot', data: image },
      },
    ]);
    const agent = new Agent({
      name: 'Computer',
      model: new OpenAIResponsesModel(client, 'gpt-5.4'),
    });
    await new Runner({ tracingDisabled: true }).run(agent, 'Continue', {
      session,
    });
    expect(input.slice(0, 2)).toEqual([
      { ...call, id: 'item_0', action: actions[0] },
      { ...output, id: 'item_1', status: 'completed' },
    ]);
  },
);
