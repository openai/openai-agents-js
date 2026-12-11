import { beforeAll, expect, it, vi } from 'vitest';
import { Agent, Runner, setTracingDisabled, user } from '@openai/agents-core';
import { ScriptedModel, functionCall } from '@openai/agents-core/testing';
import type OpenAI from 'openai';
import { OpenAIChatCompletionsModel } from '../src/openaiChatCompletionsModel';
import {
  OpenAIResponsesModel,
  OpenAIResponsesWSModel,
} from '../src/openaiResponsesModel';

beforeAll(() => setTracingDisabled(true));

it.each([
  { Model: OpenAIResponsesModel, providerData: { input: 'replacement' } },
  {
    Model: OpenAIResponsesModel,
    providerData: { extraBody: { conversation: 'opaque' } },
  },
  {
    Model: OpenAIResponsesWSModel,
    providerData: { extra_body: { previous_response_id: 'opaque' } },
  },
  { Model: OpenAIChatCompletionsModel, providerData: { messages: [] } },
  { Model: OpenAIResponsesModel, providerData: {}, reference: true },
])(
  'rejects unchecked handoff history before transport ($providerData)',
  async ({ Model, providerData, reference }) => {
    const create = vi.fn();
    const client = {
      baseURL: 'https://example.invalid/v1',
      responses: { create },
      chat: { completions: { create } },
    } as unknown as OpenAI;
    const execute = vi.fn(async () => ({
      tripwireTriggered: false,
      outputInfo: null,
    }));
    const target = new Agent({
      name: 'Target',
      model: new Model(client, 'test'),
      modelSettings: { providerData },
      inputGuardrails: [{ name: 'guard', execute }],
    });
    const source = new Agent({
      name: 'Source',
      model: new ScriptedModel([
        [functionCall('transfer_to_Target', '{}', { callId: 'transfer' })],
      ]),
      handoffs: [target],
    });
    const runner = new Runner({
      runHandoffInputGuardrails: true,
      callModelInputFilter: ({ agent, modelData }) =>
        agent === target
          ? {
              input: reference
                ? [
                    {
                      type: 'unknown',
                      id: 'item',
                      providerData: { type: 'item_reference' },
                    },
                  ]
                : [user('checked')],
            }
          : modelData,
    });
    await expect(runner.run(source, 'start')).rejects.toThrow(
      /guarded handoff/,
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  },
);
