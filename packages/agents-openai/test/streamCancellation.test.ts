import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import OpenAI from 'openai';
import {
  Agent,
  MemorySession,
  retryPolicies,
  Runner,
  RunState,
  setTracingDisabled,
  withTrace,
  type ModelRequest,
} from '@openai/agents-core';
import { OpenAIResponsesModel } from '../src/openaiResponsesModel';
import { OpenAIChatCompletionsModel } from '../src/openaiChatCompletionsModel';

beforeAll(() => setTracingDisabled(true));

function fixture(adapter: 'responses' | 'chat', mode: 'pre' | 'early' | 'mid') {
  const controller = new AbortController();
  let resumed = false;
  let calls = 0;
  const item = {
    type: 'message',
    id: 'msg_cancel',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'resumed', annotations: [] }],
  };
  const response = {
    id: 'resp_cancel',
    object: 'response',
    created_at: 1,
    status: 'completed',
    model: 'test',
    output: [item],
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
  const client = new OpenAI({
    apiKey: 'synthetic-local-only',
    baseURL: 'http://localhost/never-contacted',
    maxRetries: 0,
    fetch: async (_input, init) => {
      calls++;
      if (!resumed && mode === 'early') {
        return new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener(
            'abort',
            () => reject(init!.signal!.reason),
            { once: true },
          );
          queueMicrotask(() => controller.abort(new Error('Caller stopped')));
        });
      }
      const events =
        adapter === 'responses'
          ? [
              {
                type: 'response.created',
                response: { ...response, status: 'in_progress', output: [] },
              },
              ...(resumed
                ? [
                    {
                      type: 'response.output_item.added',
                      output_index: 0,
                      item: { ...item, content: [] },
                    },
                    {
                      type: 'response.output_item.done',
                      output_index: 0,
                      item,
                    },
                    { type: 'response.completed', response },
                  ]
                : []),
            ]
          : [
              {
                id: 'chat_cancel',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'test',
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      content: resumed ? 'resumed' : 'partial',
                    },
                    finish_reason: resumed ? 'stop' : null,
                  },
                ],
              },
            ];
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          for (const [sequence_number, event] of events.entries()) {
            stream.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`,
              ),
            );
          }
          if (resumed) {
            stream.enqueue(encoder.encode('data: [DONE]\n\n'));
            stream.close();
          } else {
            init!.signal!.addEventListener(
              'abort',
              () => stream.error(new DOMException('Stopped', 'AbortError')),
              { once: true },
            );
          }
        },
      });
      return new Response(body, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const model =
    adapter === 'responses'
      ? new OpenAIResponsesModel(client, 'test')
      : new OpenAIChatCompletionsModel(client, 'test');
  return {
    model,
    controller,
    get calls() {
      return calls;
    },
    resume() {
      resumed = true;
    },
  };
}

describe.each(['responses', 'chat'] as const)(
  '%s stream cancellation',
  (adapter) => {
    it.each(['pre', 'early', 'mid'] as const)(
      'settles %s cancellation and resumes the serialized turn once',
      async (mode) => {
        const f = fixture(adapter, mode);
        const agent = new Agent({
          name: 'Cancellation',
          model: f.model,
          ...(mode !== 'mid'
            ? {
                modelSettings: {
                  retry: {
                    maxRetries: mode === 'pre' ? 0 : 1,
                    policy: retryPolicies.httpStatus([429]),
                  },
                },
              }
            : {}),
        });
        const session = new MemorySession();
        const runner = new Runner({ tracingDisabled: true });
        if (mode === 'pre') f.controller.abort();
        const stream = await runner.run(agent, 'hello', {
          stream: true,
          signal: f.controller.signal,
          maxTurns: 1,
          session,
        });
        stream.completed.catch(() => {});
        for await (const event of stream) {
          if (mode === 'mid' && event.type === 'raw_model_stream_event') {
            f.controller.abort();
          }
        }
        await expect(stream.completed).resolves.toBeUndefined();
        expect(stream.cancelled).toBe(true);
        expect(stream.error).toBeNull();
        expect(stream.currentTurn).toBe(1);
        expect(f.calls).toBe(mode === 'pre' ? 0 : 1);

        const restored = await RunState.fromString(
          agent,
          stream.state.toString(),
        );
        f.resume();
        const resumed = await runner.run(agent, restored, {
          stream: true,
          maxTurns: 1,
          session,
        });
        for await (const _event of resumed) {
          // Consume the resumed run through its public streaming interface.
        }
        await resumed.completed;
        expect(resumed.finalOutput).toBe('resumed');
        expect(resumed.currentTurn).toBe(1);
        expect(f.calls).toBe(mode === 'pre' ? 1 : 2);
        expect(
          (await session.getItems()).filter(
            (item) => 'role' in item && item.role === 'user',
          ),
        ).toHaveLength(1);
      },
    );

    it('recognizes an abort from the CommonJS client in an ESM app', async () => {
      const { OpenAI: CommonJSClient }: typeof import('openai') = createRequire(
        import.meta.url,
      )('openai');
      const client = new CommonJSClient({
        apiKey: 'synthetic-local-only',
        fetch: async () => {
          throw new Error(
            'An already aborted request should never reach fetch',
          );
        },
      });
      const model =
        adapter === 'responses'
          ? new OpenAIResponsesModel(client, 'test')
          : new OpenAIChatCompletionsModel(client, 'test');
      const signal = AbortSignal.abort();
      const stream = await new Runner({ tracingDisabled: true }).run(
        new Agent({ name: 'MixedModules', model }),
        'hello',
        { stream: true, signal },
      );
      await expect(stream.completed).resolves.toBeUndefined();
      expect(stream.cancelled).toBe(true);
    });

    it('preserves the client abort error for direct model callers', async () => {
      const f = fixture(adapter, 'pre');
      const reason = new Error('Caller stopped before the request');
      f.controller.abort(reason);
      const request: ModelRequest = {
        systemInstructions: undefined,
        input: 'hello',
        modelSettings: {},
        tools: [],
        handoffs: [],
        outputType: 'text',
        tracing: false,
        signal: f.controller.signal,
      };
      await withTrace('Direct cancellation', async () => {
        const error = await f.model
          .getResponse(request)
          .catch((error) => error);
        expect(error).toBeInstanceOf(OpenAI.APIUserAbortError);
        expect(error.cause).toBe(reason);
      });
      const consume = async () => {
        for await (const _event of f.model.getStreamedResponse(request)) {
          // The direct model error must remain the OpenAI client's error.
        }
      };
      await expect(consume()).rejects.toBeInstanceOf(OpenAI.APIUserAbortError);
      expect(f.calls).toBe(0);
    });

    it('does not hide an unrelated error that races with cancellation', async () => {
      const f = fixture(adapter, 'early');
      const error = new Error('Request was aborted.');
      f.model.getStreamedResponse = async function* () {
        yield* [];
        f.controller.abort();
        throw error;
      };
      const stream = await new Runner({ tracingDisabled: true }).run(
        new Agent({ name: 'UnrelatedFailure', model: f.model }),
        'hello',
        { stream: true, signal: f.controller.signal },
      );
      stream.completed.catch(() => {});
      for await (const _event of stream) {
        // Cancellation closes the consumer stream while completed retains errors.
      }
      await expect(stream.completed).rejects.toBe(error);
      expect(stream.error).toBe(error);
    });
  },
);
