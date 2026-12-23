import { expect, it, vi } from 'vitest';
import { Agent, Runner, RunInputQueue, tool } from '@openai/agents-core';
import { assistantMessage, ScriptedModel } from '@openai/agents-core/testing';
import { z } from 'zod';
import OpenAI from 'openai';
import { OpenAIChatCompletionsModel } from '../src/openaiChatCompletionsModel';
import {
  OpenAIResponsesModel,
  OpenAIResponsesWSModel,
} from '../src/openaiResponsesModel';

it.each([
  { Model: OpenAIResponsesModel, providerData: { input: 'replacement' } },
  {
    Model: OpenAIResponsesWSModel,
    providerData: { extraBody: { input: 'replacement' } },
  },
  { Model: OpenAIChatCompletionsModel, providerData: { messages: [] } },
])(
  'rejects a raw request overriding live input ($providerData)',
  async ({ Model, providerData }) => {
    const create = vi.fn();
    const client = {
      baseURL: 'https://example.invalid/v1',
      responses: { create },
      chat: { completions: { create } },
    } as unknown as OpenAI;
    const inputQueue = new RunInputQueue();
    const runner = new Runner({ tracingDisabled: true });
    const agent = new Agent({
      name: 'Editor',
      modelSettings: { providerData },
      model: new ScriptedModel([[assistantMessage('first')]]),
    });
    runner.on('agent_end', () => {
      agent.model = new Model(client, 'test');
      inputQueue.addInput('detail');
    });
    await expect(runner.run(agent, 'start', { inputQueue })).rejects.toThrow(
      /Cannot override/,
    );
    expect(create).not.toHaveBeenCalled();
    expect(inputQueue.takePendingInput()).toEqual(['detail']);
  },
);

it.each([false, true])(
  'reissues a steered OpenAI request after transport abort (stream=%s)',
  async (stream) => {
    const inputQueue = new RunInputQueue();
    // Exercise the actual SDK abort exception without making a transport call.
    const create =
      vi.fn<
        (_body: unknown, options: { signal: AbortSignal }) => Promise<never>
      >();
    const client = {
      baseURL: 'https://example.invalid/v1',
      responses: { create },
    } as unknown as OpenAI;
    const model = new OpenAIResponsesModel(client, 'test');
    const agent = new Agent({ name: 'Editor', model });
    const replacement = new ScriptedModel([[assistantMessage('updated')]]);
    const runner = new Runner({ tracingDisabled: true });
    create.mockImplementationOnce(async (_body, options) => {
      agent.model = replacement;
      inputQueue.steer('new detail');
      expect(options.signal.aborted).toBe(true);
      throw new OpenAI.APIUserAbortError();
    });
    const result = stream
      ? await runner.run(agent, 'draft', { inputQueue, stream: true })
      : await runner.run(agent, 'draft', { inputQueue });
    if ('completed' in result) await result.completed;
    expect(result.finalOutput).toBe('updated');
    expect(replacement.calls[0].request.input).toMatchObject([
      { content: 'draft' },
      { content: 'new detail' },
    ]);
  },
);

it('discards a buffered tool call on quiet compatible stream abort', async () => {
  const execute = vi.fn(async () => 'sent');
  const inputQueue = new RunInputQueue();
  const replacement = new ScriptedModel([[assistantMessage('updated')]]);
  async function* chunks() {
    yield {
      id: 'draft',
      choices: [
        {
          index: 0,
          finish_reason: null,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call',
                type: 'function',
                function: { name: 'send', arguments: '{}' },
              },
            ],
          },
        },
      ],
    };
    agent.model = replacement;
    inputQueue.steer('cancel send');
  }
  const client = {
    baseURL: 'https://example.invalid/v1',
    chat: { completions: { create: () => chunks() } },
  } as unknown as OpenAI;
  const agent = new Agent({
    name: 'editor',
    model: new OpenAIChatCompletionsModel(client, 'test'),
    tools: [
      tool({
        name: 'send',
        description: 'Send',
        parameters: z.object({}),
        execute,
      }),
    ],
  });
  const result = await new Runner({ tracingDisabled: true }).run(
    agent,
    'draft',
    { stream: true, inputQueue },
  );
  let raw = false;
  for await (const event of result)
    if (event.type === 'raw_model_stream_event') raw = true;
  expect(raw).toBe(true);
  expect(execute).not.toHaveBeenCalled();
  expect(result.finalOutput).toBe('updated');
  expect(replacement.calls[0].request.input).toMatchObject([
    { content: 'draft' },
    { content: 'cancel send' },
  ]);
});
