import { createOpenAI } from '@ai-sdk/openai';
import { expect, it, vi } from 'vitest';
import { AiSdkModel, type ModelRequest } from '../src/runtime/models';
import type { JsonObject } from '../src/runtime/binding';

function request(tool: JsonObject): ModelRequest {
  return {
    body: { model: 'fixture', input: [], tools: [tool] },
    sessionId: 'session',
    turnId: 'turn',
    context: undefined,
    signal: new AbortController().signal,
  };
}

const declaration = {
  type: 'function',
  name: 'lookup',
  description: 'Lookup.',
  parameters: { type: 'object', properties: {} },
};

it.each([false, true])(
  'rejects Responses-only execution controls before the AI SDK send (stream=%s)',
  async (stream) => {
    const send = vi.fn(() => {
      throw new Error('Sent a request with unsupported controls');
    });
    const model = new AiSdkModel(
      {
        specificationVersion: 'v4',
        provider: 'fixture',
        modelId: 'fixture',
        doGenerate: send,
        doStream: send,
      },
      {},
      { stream },
    );
    const tools: JsonObject[] = [
      { ...declaration, defer_loading: true },
      { ...declaration, allowed_callers: ['direct', 'programmatic'] },
      {
        type: 'namespace',
        name: 'crm',
        tools: [{ ...declaration, defer_loading: true }],
      },
      { type: 'programmatic_tool_calling' },
      { type: 'tool_search', execution: 'client' },
    ];
    for (const tool of tools) {
      const input = request(tool);
      const result = stream
        ? Array.fromAsync(model.stream!(input))
        : model.complete(input);
      await expect(result).rejects.toThrow('AiSdkModel');
      expect(send).not.toHaveBeenCalled();
    }
  },
);

it('keeps directly callable, nondeferred functions available', async () => {
  const model = new AiSdkModel({
    specificationVersion: 'v4',
    provider: 'fixture',
    modelId: 'fixture',
    doGenerate(options) {
      expect(options.tools).toContainEqual(
        expect.objectContaining({ name: 'lookup' }),
      );
      return { content: [{ type: 'text', text: 'ok' }], finishReason: 'stop' };
    },
  });
  await model.complete(
    request({
      ...declaration,
      defer_loading: false,
      allowed_callers: ['direct'],
    }),
  );
});

const search = {
  type: 'tool_search',
  execution: 'server',
  aiSdkProviderTool: { id: 'fixture.search', args: {} },
};
const searchCall = {
  type: 'tool-call',
  toolName: 'tool_search',
  toolCallId: 'search',
  input: '{"query":"lookup"}',
  providerExecuted: true,
};
const searchResult = {
  type: 'tool-result',
  toolName: 'tool_search',
  toolCallId: 'search',
  result: [],
};

function responseModel(content: unknown[]) {
  return new AiSdkModel({
    specificationVersion: 'v4',
    provider: 'fixture',
    modelId: 'fixture',
    doGenerate: () => ({ finishReason: 'stop', content }),
  });
}

it('rejects ambiguous tool names and programmatic history before a provider call', async () => {
  const model = responseModel([]);
  const send = vi.spyOn(model.model, 'doGenerate');
  const collision = { ...declaration, name: 'tool_search' };
  for (const tools of [
    [search, collision],
    [collision, search],
  ]) {
    const input = request(search);
    input.body.tools = tools;
    await expect(model.complete(input)).rejects.toThrow('AiSdkModel');
  }
  const input = request(declaration);
  input.body.input = [
    {
      type: 'function_call',
      name: 'lookup',
      call_id: 'lookup',
      arguments: '{}',
      caller: { type: 'program', caller_id: 'program' },
    },
  ];
  await expect(model.complete(input)).rejects.toThrow('AiSdkModel');
  expect(send).not.toHaveBeenCalled();
});

it('rejects incomplete, unmatched or malformed search results without exposing argument text', async () => {
  for (const content of [
    [searchCall],
    [searchResult],
    [searchCall, searchResult, searchResult],
    [{ ...searchCall, providerExecuted: false }, searchResult],
    [searchCall, { ...searchResult, result: ['invalid'] }],
    [searchCall, { ...searchResult, toolCallId: 'other' }],
    [{ ...searchCall, input: 'private-argument' }, searchResult],
  ]) {
    await expect(
      responseModel(content).complete(request(search)),
    ).rejects.toThrow(/^AiSdkModel (?!.*private-argument)/);
  }
});

it('replays provider search failures as error records without calling a function', async () => {
  const error = {
    type: 'tool_search_tool_result_error',
    errorCode: 'invalid_pattern',
  };
  const model = responseModel([
    searchCall,
    { ...searchResult, result: error, isError: true },
  ]);
  const first = await model.complete(request(search));
  expect(first.output[1]).toMatchObject({
    type: 'tool_search_output',
    status: 'failed',
    tools: [error],
  });
  const input = request(search);
  input.body.input = [...first.output];
  const next = vi.spyOn(model.model, 'doGenerate');
  await model.complete(input);
  expect(next.mock.calls[0][0].prompt[0].content[1]).toMatchObject({
    type: 'tool-result',
    toolCallId: 'search',
    output: { type: 'error-json', value: error },
  });
});

it.each([false, true])(
  'blocks provider-specific Responses overrides before dispatch (stream=%s)',
  async (stream) => {
    const fetch = vi.fn(async () => {
      throw Error('Unexpected provider request');
    });
    const client = createOpenAI({ apiKey: 'synthetic', fetch });
    const overrides: JsonObject[] = [
      { deferLoading: true },
      { allowedCallers: ['direct', 'programmatic'] },
      { outputSchema: { type: 'object' } },
    ];
    for (const options of overrides) {
      for (const [name, definition] of [
        ['lookup', declaration],
        ['apply_patch', { type: 'apply_patch' }],
      ] as const) {
        const model = new AiSdkModel(
          client.responses('gpt-5.5'),
          {},
          { stream, toolProviderOptions: { [name]: { openai: options } } },
        );
        const input = request(definition);
        const response = stream
          ? Array.fromAsync(model.stream!(input))
          : model.complete(input);
        await expect(response).rejects.toThrow('AiSdkModel');
        expect(fetch).not.toHaveBeenCalled();
      }
    }
    const model = new AiSdkModel(client.responses('gpt-5.5'), {}, { stream });
    const conflicts: JsonObject[] = [
      { id: 'openai.tool_search', args: { execution: 'client' } },
      { id: 'openai.programmatic_tool_calling', args: {} },
      { id: 'openai.web_search', args: {} },
    ];
    for (const aiSdkProviderTool of conflicts) {
      const input = request({ ...search, aiSdkProviderTool });
      const response = stream
        ? Array.fromAsync(model.stream!(input))
        : model.complete(input);
      await expect(response).rejects.toThrow('AiSdkModel');
      expect(fetch).not.toHaveBeenCalled();
    }
  },
);

it('requires original OpenAI search evidence when the provider only returns normalized parts', async () => {
  const model = responseModel([searchCall, searchResult]);
  const input = request({
    ...search,
    aiSdkProviderTool: { id: 'openai.tool_search', args: {} },
  });
  await expect(model.complete(input)).rejects.toThrow('ResponsesModel');
  const missing = new AiSdkModel(
    {
      specificationVersion: 'v4',
      provider: 'openai.responses',
      modelId: 'fixture',
      doGenerate: () => ({
        finishReason: 'stop',
        content: [searchCall, searchResult],
      }),
      doStream: () => ({
        stream: new ReadableStream({
          start(controller) {
            for (const part of [
              searchCall,
              searchResult,
              { type: 'finish', finishReason: 'stop' },
            ])
              controller.enqueue(part);
            controller.close();
          },
        }),
      }),
    },
    {},
    { stream: true },
  );
  await expect(missing.complete(input)).rejects.toThrow('ResponsesModel');
  await expect(Array.fromAsync(missing.stream!(input))).rejects.toThrow(
    'ResponsesModel',
  );
});
