import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OpenAI from 'openai';
import { Agent, Runner, setTracingDisabled } from '@openai/agents-core';
import type { ModelSettings } from '@openai/agents-core';
import { OpenAIProvider } from '../src/openaiProvider';
import { OpenAIResponsesModel } from '../src/openaiResponsesModel';
import logger from '../src/logger';

describe('Runner GPT-5-and-newer settings', () => {
  beforeEach(() => {
    setTracingDisabled(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const cases: {
    name: string;
    settings?: ModelSettings;
    model?: string;
    modelSource?: 'agent-instance' | 'runner-instance' | 'runner-name';
    prompt?: Agent['prompt'];
    runnerSettings?: ModelSettings;
    defaultModel?: string;
    expectedModel?: string;
    baseURL?: string;
    expectedFields?: Record<string, unknown>;
    expectedVerbosity?: string;
    expectedReasoning?: Record<string, unknown>;
  }[] = [
    ...(['low', 'high'] as const).map((effort) => ({
      name: `provider reasoning ${effort}`,
      model: 'gpt-6-astra',
      settings: { providerData: { reasoning: { effort, summary: 'auto' } } },
      expectedReasoning: { effort, summary: 'auto' },
    })),
    {
      name: 'mixed reasoning with provider overrides',
      model: 'gpt-6-astra',
      settings: {
        reasoning: { effort: 'high', summary: 'auto', mode: 'pro' },
        providerData: { reasoning: { effort: 'low' } },
      },
      expectedReasoning: { effort: 'low', summary: 'auto', mode: 'pro' },
    },
    {
      name: 'the built-in Luna default without a reasoning override',
      expectedVerbosity: 'low',
    },
    {
      name: 'zero temperature on the runner with default Luna',
      runnerSettings: { temperature: 0 },
      expectedFields: { temperature: 0 },
      expectedReasoning: { effort: 'none' },
      expectedVerbosity: 'low',
    },
    {
      name: 'runner sampling on a regional OpenAI root',
      baseURL: 'https://eu.api.openai.com/v1',
      runnerSettings: { temperature: 0.2 },
      expectedFields: { temperature: 0.2 },
      expectedReasoning: { effort: 'none' },
      expectedVerbosity: 'low',
    },
    {
      name: 'explicit effort with regional sampling',
      baseURL: 'https://eu.api.openai.com/v1',
      runnerSettings: { temperature: 0.2, reasoning: { effort: 'low' } },
      expectedReasoning: { effort: 'low' },
      expectedVerbosity: 'low',
    },
    {
      name: 'default Luna repeated in provider data',
      settings: { temperature: 0, providerData: { model: 'gpt-6-luna' } },
      expectedFields: { temperature: 0 },
      expectedReasoning: { effort: 'none' },
    },
    {
      name: 'default Luna repeated in the transport body',
      settings: {
        temperature: 0,
        providerData: { extraBody: { model: 'gpt-6-luna' } },
      },
      expectedFields: { temperature: 0 },
      expectedReasoning: { effort: 'none' },
    },
    {
      name: 'a transport override from default Luna to Sol',
      settings: {
        temperature: 0,
        providerData: { extraBody: { model: 'gpt-6-sol' } },
      },
      expectedModel: 'gpt-6-sol',
      expectedFields: { temperature: 0 },
    },
    {
      name: 'a provider override from default Sol to Luna',
      defaultModel: 'gpt-6-sol',
      settings: { temperature: 0, providerData: { model: 'gpt-6-luna' } },
      expectedModel: 'gpt-6-luna',
      expectedFields: { temperature: 0 },
    },
    {
      name: 'agent sampling with Luna selected by the environment',
      defaultModel: 'gpt-6-luna',
      settings: { topP: 0.85 },
      expectedFields: { top_p: 0.85 },
      expectedReasoning: { effort: 'none' },
    },
    {
      name: 'provider logprobs on default Luna',
      settings: { providerData: { top_logprobs: 3 } },
      expectedFields: { top_logprobs: 3 },
      expectedReasoning: { effort: 'none' },
    },
    {
      name: 'logprobs requested through the transport body',
      settings: {
        providerData: {
          extraBody: { include: ['message.output_text.logprobs'] },
        },
      },
      expectedFields: { include: ['message.output_text.logprobs'] },
      expectedReasoning: { effort: 'none' },
    },
    {
      name: 'sampling cleared by a transport override',
      settings: {
        temperature: 0,
        providerData: { extra_body: { temperature: null } },
      },
      expectedFields: { temperature: null },
    },
    {
      name: 'explicit reasoning alongside sampling',
      runnerSettings: { reasoning: { effort: 'high' } },
      settings: { temperature: 0 },
      expectedReasoning: { effort: 'high' },
    },
    {
      name: 'provider-owned reasoning without effort',
      settings: {
        temperature: 0,
        providerData: { reasoning: { summary: 'auto' } },
      },
      expectedReasoning: { summary: 'auto' },
    },
    {
      name: 'transport-owned reasoning with sampling',
      settings: {
        topP: 0.5,
        providerData: { extraBody: { reasoning: { effort: 'high' } } },
      },
      expectedReasoning: { effort: 'high' },
    },
    {
      name: 'explicit Luna with sampling',
      model: 'gpt-6-luna',
      settings: { temperature: 0 },
    },
    {
      name: 'prompt-owned model with sampling',
      prompt: { promptId: 'pmpt_sampling' },
      settings: { temperature: 0 },
    },
    {
      name: 'a compatible endpoint with sampling',
      baseURL: 'https://compatible.example/v1',
      settings: { temperature: 0 },
    },
    {
      name: 'Astra defaults',
      model: 'gpt-6-astra',
      expectedReasoning: { effort: 'low' },
      expectedVerbosity: 'low',
    },
    {
      name: 'Astra environment defaults',
      defaultModel: 'gpt-6-astra',
      expectedReasoning: { effort: 'low' },
      expectedVerbosity: 'low',
    },
    {
      name: 'explicit reasoning without a registered default',
      model: 'gpt-5-mini',
      settings: {
        providerData: { reasoning: { effort: 'high', summary: 'auto' } },
      },
      expectedReasoning: { effort: 'high', summary: 'auto' },
    },
    {
      name: 'shared defaults without an invented effort',
      model: 'gpt-5-mini',
      expectedVerbosity: 'low',
    },
    {
      name: 'legacy cleanup with an Astra environment default',
      model: 'gpt-4.1',
      defaultModel: 'gpt-6-astra',
      settings: { providerData: { reasoning: { effort: 'low' } } },
    },
    {
      name: 'stored prompt model defaults',
      defaultModel: 'gpt-6-astra',
      prompt: { promptId: 'pmpt_legacy' },
    },
    {
      name: 'dynamic stored prompt model defaults',
      defaultModel: 'gpt-6-astra',
      prompt: async () => ({ promptId: 'pmpt_legacy' }),
    },
    {
      name: 'explicit agent settings for a prompt-owned model',
      defaultModel: 'gpt-6-astra',
      prompt: { promptId: 'pmpt_reasoning' },
      settings: { providerData: { reasoning: { effort: 'high' } } },
      expectedReasoning: { effort: 'high' },
    },
    {
      name: 'explicit runner settings for a prompt-owned model',
      defaultModel: 'gpt-6-astra',
      prompt: { promptId: 'pmpt_reasoning' },
      runnerSettings: { reasoning: { effort: 'high' } },
      expectedReasoning: { effort: 'high' },
    },
    {
      name: 'agent model override of a stored prompt',
      model: 'gpt-6-astra',
      prompt: { promptId: 'pmpt_legacy' },
      expectedReasoning: { effort: 'low' },
      expectedVerbosity: 'low',
    },
    {
      name: 'runner model override of a stored prompt',
      model: 'gpt-6-astra',
      modelSource: 'runner-name',
      prompt: { promptId: 'pmpt_legacy' },
      expectedReasoning: { effort: 'low' },
      expectedVerbosity: 'low',
    },
    {
      name: 'concrete instance without implicit defaults',
      modelSource: 'agent-instance',
      model: 'gpt-6-astra',
      defaultModel: 'gpt-6-astra',
    },
    ...(['agent-instance', 'runner-instance'] as const).map((modelSource) => ({
      name: `explicit settings for a concrete ${modelSource}`,
      modelSource,
      model: 'gpt-6-astra',
      defaultModel: 'gpt-6-astra',
      settings: {
        providerData: { reasoning: { effort: 'high', summary: 'auto' } },
      },
      expectedReasoning: { effort: 'high', summary: 'auto' },
    })),
  ];

  describe.each([false, true])('stream=%s', (stream) => {
    it.each(cases)(
      'preserves $name',
      async ({
        settings,
        expectedReasoning,
        model: selectedModel,
        modelSource,
        prompt,
        runnerSettings,
        defaultModel,
        expectedModel,
        expectedVerbosity,
        expectedFields,
        baseURL,
      }) => {
        vi.stubEnv('OPENAI_DEFAULT_MODEL', defaultModel);
        const originalSettings = structuredClone(settings);
        const originalRunnerSettings = structuredClone(runnerSettings);
        const promptCallback =
          typeof prompt === 'function' ? vi.fn(prompt) : undefined;
        const bodies: Record<string, any>[] = [];
        const response = {
          id: 'resp_astra',
          object: 'response',
          status: 'completed',
          output: [
            {
              id: 'msg_astra',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: '391', annotations: [] }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        };
        // Exercise client serialization; a ScriptedModel bypasses the provider wire boundary.
        const client = new OpenAI({
          apiKey: 'test-key',
          baseURL: baseURL ?? 'https://api.openai.com/v1',
          fetch: async (_url, init) => {
            bodies.push(JSON.parse(init!.body as string));
            return new Response(
              stream
                ? `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 0, response })}\n\n`
                : JSON.stringify(response),
              {
                headers: {
                  'content-type': stream
                    ? 'text/event-stream'
                    : 'application/json',
                },
              },
            );
          },
        });
        const configuredModel = modelSource?.endsWith('instance')
          ? new OpenAIResponsesModel(client, selectedModel!)
          : selectedModel;
        const modelOnRunner = modelSource?.startsWith('runner');
        const runner = new Runner({
          model: modelOnRunner ? configuredModel : undefined,
          modelSettings: runnerSettings,
          modelProvider: new OpenAIProvider({ openAIClient: client }),
          tracingDisabled: true,
        });
        const agent = new Agent({
          name: 'Astra',
          model: modelOnRunner ? undefined : configuredModel,
          prompt: promptCallback ?? prompt,
          modelSettings: settings,
        });

        const result = stream
          ? await runner.run(agent, 'What is 17 * 23?', { stream: true })
          : await runner.run(agent, 'What is 17 * 23?');
        if ('completed' in result) {
          await result.completed;
        }
        expect(result.finalOutput).toBe('391');
        expect(bodies).toHaveLength(1);
        expect(bodies[0].model).toBe(
          prompt && !selectedModel
            ? undefined
            : (expectedModel ?? selectedModel ?? defaultModel ?? 'gpt-6-luna'),
        );
        if (prompt) expect(bodies[0].prompt).toBeDefined();
        if (promptCallback) expect(promptCallback).toHaveBeenCalledTimes(1);
        expect(bodies[0].stream).toBe(stream);
        if (expectedFields) expect(bodies[0]).toMatchObject(expectedFields);
        expect(bodies[0].reasoning).toEqual(expectedReasoning);
        expect(bodies[0].text?.verbosity).toBe(expectedVerbosity);
        expect(settings).toEqual(originalSettings);
        expect(runnerSettings).toEqual(originalRunnerSettings);
      },
    );
  });

  function chatClient(
    stream: boolean,
    bodies: Record<string, any>[],
    baseURL = 'https://api.openai.com/v1',
  ) {
    const message = { role: 'assistant', content: '391' };
    // Capture client serialization at the Chat Completions boundary.
    return new OpenAI({
      baseURL,
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        const body = JSON.parse(init!.body as string);
        bodies.push(body);
        const response = {
          id: 'chatcmpl_prompt',
          object: 'chat.completion',
          created: 1,
          model: body.model,
          choices: [{ index: 0, message, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        };
        const chunk = {
          ...response,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: message, finish_reason: 'stop' }],
        };
        return new Response(
          stream
            ? `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`
            : JSON.stringify(response),
          {
            headers: {
              'content-type': stream ? 'text/event-stream' : 'application/json',
            },
          },
        );
      },
    });
  }

  it.each([false, true])(
    'defaults Chat effort only for sampling on implicit Luna (stream=%s)',
    async (stream) => {
      vi.stubEnv('OPENAI_DEFAULT_MODEL', undefined);
      const bodies: Record<string, any>[] = [];
      const agent = new Agent({ name: 'Chat' });
      async function runChat(
        modelSettings?: ModelSettings,
        target = agent,
        baseURL?: string,
      ) {
        const runner = new Runner({
          modelProvider: new OpenAIProvider({
            openAIClient: chatClient(stream, bodies, baseURL),
            useResponses: false,
          }),
          modelSettings,
          tracingDisabled: true,
        });
        const result = stream
          ? await runner.run(target, 'Hi', { stream: true })
          : await runner.run(target, 'Hi');
        if ('completed' in result) await result.completed;
        expect(result.finalOutput).toBe('391');
        expect(bodies).toHaveLength(1);
        return bodies.pop()!;
      }

      expect(await runChat({ temperature: 0 })).toMatchObject({
        model: 'gpt-6-luna',
        temperature: 0,
        reasoning_effort: 'none',
        verbosity: 'low',
        stream,
      });
      const regional = 'https://eu.api.openai.com/v1';
      expect(
        await runChat({ temperature: 0.2 }, agent, regional),
      ).toMatchObject({
        model: 'gpt-6-luna',
        temperature: 0.2,
        reasoning_effort: 'none',
        stream,
      });
      expect(await runChat(undefined, agent, regional)).not.toHaveProperty(
        'reasoning_effort',
      );
      expect(
        await runChat(
          { temperature: 0.2 },
          agent,
          'https://compatible.example/v1',
        ),
      ).not.toHaveProperty('reasoning_effort');
      expect(await runChat()).not.toHaveProperty('reasoning_effort');
      const sampled = new Agent({
        name: 'Sample',
        modelSettings: { topP: 0.85 },
      });
      expect(await runChat(undefined, sampled)).toMatchObject({
        top_p: 0.85,
        reasoning_effort: 'none',
      });
      expect(await runChat({ providerData: { logprobs: true } })).toMatchObject(
        {
          logprobs: true,
          reasoning_effort: 'none',
        },
      );
      expect(
        await runChat({ providerData: { logprobs: false } }),
      ).not.toHaveProperty('reasoning_effort');
      expect(
        await runChat({ temperature: 0, reasoning: { effort: null } }),
      ).not.toHaveProperty('reasoning_effort');
      expect(
        await runChat({
          temperature: 0,
          providerData: { reasoning_effort: 'high' },
        }),
      ).toHaveProperty('reasoning_effort', 'high');
      expect(
        await runChat({ temperature: 0, providerData: { model: 'gpt-6-sol' } }),
      ).not.toHaveProperty('reasoning_effort');
      const repeatLuna = {
        temperature: 0,
        providerData: { model: 'gpt-6-luna' },
      };
      expect(await runChat(repeatLuna)).toMatchObject({
        model: 'gpt-6-luna',
        temperature: 0,
        reasoning_effort: 'none',
      });
      vi.stubEnv('OPENAI_DEFAULT_MODEL', 'gpt-6-sol');
      const switched = await runChat(repeatLuna);
      expect(switched).toMatchObject({ model: 'gpt-6-luna', temperature: 0 });
      expect(switched).not.toHaveProperty('reasoning_effort');
      expect(agent.modelSettings.reasoning).toBeUndefined();
    },
  );

  it.each([false, true])(
    'keeps defaults when Chat Completions ignores a prompt (stream=%s)',
    async (stream) => {
      const bodies: Record<string, any>[] = [];
      vi.stubEnv('OPENAI_DEFAULT_MODEL', 'gpt-5.6-luna');
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const client = chatClient(stream, bodies);
      const runner = new Runner({
        modelProvider: new OpenAIProvider({
          openAIClient: client,
          useResponses: false,
        }),
        tracingDisabled: true,
      });
      const agent = new Agent({
        name: 'Chat prompt',
        prompt: { promptId: 'pmpt_legacy' },
      });
      const result = stream
        ? await runner.run(agent, 'What is 17 * 23?', { stream: true })
        : await runner.run(agent, 'What is 17 * 23?');
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('391');
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({
        model: 'gpt-5.6-luna',
        reasoning_effort: 'none',
        verbosity: 'low',
        stream,
      });
      expect(bodies[0]).not.toHaveProperty('prompt');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Ignoring prompt'),
      );
    },
  );
});
