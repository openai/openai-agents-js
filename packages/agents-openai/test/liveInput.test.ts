import { expect, it, vi } from 'vitest';
import { Agent, Runner, RunInputQueue } from '@openai/agents-core';
import { assistantMessage, ScriptedModel } from '@openai/agents-core/testing';
import type OpenAI from 'openai';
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
