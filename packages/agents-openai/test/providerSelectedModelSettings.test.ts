import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  getDefaultModelSettings,
  resolveModelWithSettings,
  ModelProvider,
  ModelSettings,
  Runner,
  setTracingDisabled,
  tool,
} from '@openai/agents-core';
import { z } from 'zod';
import { OpenAIChatCompletionsModel } from '../src/openaiChatCompletionsModel';
import { OpenAIResponsesModel } from '../src/openaiResponsesModel';
import { OpenAIProvider } from '../src/openaiProvider';

// Strict OpenAI-compatible servers reject fields they do not know. Fireworks
// answers this for `verbosity` (openai/openai-agents-python#5414).
const STANDARD_FIELDS = new Set([
  'model',
  'messages',
  'tools',
  'tool_choice',
  'stream',
  'stream_options',
  'parallel_tool_calls',
]);

function makeChatClient(stream: boolean) {
  const create = vi.fn().mockImplementation(async (body: any) => {
    const extra = Object.keys(body).filter(
      (key) => body[key] !== undefined && !STANDARD_FIELDS.has(key),
    );
    if (extra.length > 0) {
      throw Object.assign(
        new Error(`400 Extra inputs are not permitted, field: '${extra[0]}'`),
        { status: 400 },
      );
    }
    const hasToolOutput = body.messages.some((m: any) => m.role === 'tool');
    const toolCall = {
      id: 'call_1',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' },
    };
    if (!stream) {
      return {
        id: 'chatcmpl-1',
        choices: [
          {
            index: 0,
            message: hasToolOutput
              ? { role: 'assistant', content: 'Sunny in Tokyo.' }
              : { role: 'assistant', content: null, tool_calls: [toolCall] },
            finish_reason: hasToolOutput ? 'stop' : 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
    }
    const chunk = (delta: any, finish: string | null = null) => ({
      id: 'chatcmpl-1',
      created: 0,
      model: body.model,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    return {
      async *[Symbol.asyncIterator]() {
        if (hasToolOutput) {
          yield chunk({ content: 'Sunny in Tokyo.' });
          yield chunk({}, 'stop');
          return;
        }
        yield chunk({ tool_calls: [{ index: 0, ...toolCall }] });
        yield chunk({}, 'tool_calls');
      },
    };
  });
  return {
    create,
    client: {
      chat: { completions: { create } },
      baseURL: 'https://api.fireworks.ai/inference/v1',
    },
  };
}

function makeResponsesClient() {
  const create = vi.fn().mockResolvedValue({
    id: 'resp_1',
    object: 'response',
    created_at: 0,
    status: 'completed',
    model: 'm',
    output: [
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Hello.', annotations: [] }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  });
  return {
    create,
    client: {
      responses: { create },
      baseURL: 'https://api.openai.com/v1',
    },
  };
}

const getWeather = () =>
  tool({
    name: 'get_weather',
    description: 'Get the weather for a city.',
    parameters: z.object({ city: z.string() }),
    execute: async ({ city }) => `sunny in ${city}`,
  });

async function runWith(
  modelProvider: ModelProvider,
  agent: Agent,
  stream: boolean,
  modelSettings?: ModelSettings,
) {
  const runner = new Runner({ modelProvider, modelSettings });
  if (stream) {
    const result = await runner.run(agent, "What's the weather?", {
      stream: true,
    });
    await result.completed;
    return result;
  }
  return runner.run(agent, "What's the weather?");
}

describe('model settings when a model provider picks the model', () => {
  beforeEach(() => {
    vi.stubEnv('OPENAI_DEFAULT_MODEL', 'gpt-5.6-luna');
    setTracingDisabled(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  for (const stream of [false, true]) {
    it(`does not send the SDK default model's settings to a custom provider's model (stream: ${stream})`, async () => {
      // A dynamic provider opts out of SDK defaults for this selection.
      const { create, client } = makeChatClient(stream);
      const provider: ModelProvider = {
        getModel: (name?: string) =>
          new OpenAIChatCompletionsModel(
            client as any,
            name || 'accounts/fireworks/models/gpt-oss-120b',
          ),
        async [resolveModelWithSettings]() {
          return { model: await this.getModel(), defaultModelSettings: {} };
        },
      };
      const agent = new Agent({
        name: 'Assistant',
        instructions: 'You only respond in haikus.',
        tools: [getWeather()],
      });

      const result = await runWith(provider, agent, stream);

      expect(result.finalOutput).toBe('Sunny in Tokyo.');
      expect(create).toHaveBeenCalledTimes(2);
      for (const [body] of create.mock.calls) {
        expect(body.reasoning_effort).toBeUndefined();
        expect(body.verbosity).toBeUndefined();
      }
    });

    it(`keeps legacy settings for an explicit Chat wire model (stream: ${stream})`, async () => {
      vi.stubEnv('OPENAI_DEFAULT_MODEL', 'gpt-4o');
      const { create, client } = makeChatClient(stream);
      const result = await runWith(
        {
          getModel: () =>
            new OpenAIChatCompletionsModel(client as any, 'gpt-5'),
          [resolveModelWithSettings]: () => ({
            model: new OpenAIChatCompletionsModel(client as any, 'gpt-5'),
            defaultModelSettings: getDefaultModelSettings('gpt-5'),
          }),
        },
        new Agent({ name: 'Assistant', tools: [getWeather()] }),
        stream,
        { providerData: { model: 'gpt-4o' } },
      );
      expect(result.finalOutput).toBe('Sunny in Tokyo.');
      expect(create.mock.calls[0][0].model).toBe('gpt-4o');
    });
  }

  it("uses the provider-selected model's own defaults", async () => {
    const { create, client } = makeResponsesClient();
    const provider: ModelProvider = {
      getModel: () => new OpenAIResponsesModel(client as any, 'gpt-5'),
      [resolveModelWithSettings]: () => ({
        model: new OpenAIResponsesModel(client as any, 'gpt-5'),
        defaultModelSettings: getDefaultModelSettings('gpt-5'),
      }),
    };

    await runWith(provider, new Agent({ name: 'Assistant' }), false);

    const body = create.mock.calls[0][0];
    expect(body.reasoning).toEqual({ effort: 'low' });
    expect(body.text).toEqual({ verbosity: 'low' });
  });

  it('keeps the SDK default model settings for the default OpenAI provider', async () => {
    const { create, client } = makeResponsesClient();
    const provider = new OpenAIProvider({
      openAIClient: client as any,
      useResponses: true,
    });

    await runWith(provider, new Agent({ name: 'Assistant' }), false);

    const body = create.mock.calls[0][0];
    expect(body.model).toBe('gpt-5.6-luna');
    expect(body.reasoning).toEqual({ effort: 'none' });
    expect(body.text).toEqual({ verbosity: 'low' });
  });

  it('keeps explicit agent settings', async () => {
    const { create, client } = makeChatClient(false);
    const provider: ModelProvider = {
      getModel: () =>
        new OpenAIChatCompletionsModel(client as any, 'some-provider-model'),
      [resolveModelWithSettings]: () => ({
        model: new OpenAIChatCompletionsModel(
          client as any,
          'some-provider-model',
        ),
        defaultModelSettings: {},
      }),
    };
    const agent = new Agent({
      name: 'Assistant',
      modelSettings: { reasoning: { effort: 'low' } },
    });

    await expect(runWith(provider, agent, false)).rejects.toThrow(
      /reasoning_effort/,
    );
    expect(create.mock.calls[0][0].reasoning_effort).toBe('low');
  });
});
