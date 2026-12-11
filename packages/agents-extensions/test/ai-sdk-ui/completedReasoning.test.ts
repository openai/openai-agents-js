import { describe, expect, test, vi } from 'vitest';
import {
  Agent,
  Runner,
  tool,
  RunRawModelStreamEvent,
  RunItemStreamEvent,
  RunReasoningItem,
  RunAgentUpdatedStreamEvent,
  OpenAIResponsesModel,
} from '@openai/agents';
import type OpenAI from 'openai';
import { z } from 'zod';
import { createUIMessageStreamResponse, type UIMessageChunk } from 'ai';
import type { RunStreamEvent } from '@openai/agents';
import { aisdk } from '../../src/ai-sdk';
import { stubModel } from '../ai-sdk/fixtures';
import {
  createAiSdkUiMessageStream,
  createAiSdkUiMessageStreamResponse,
  type AiSdkUiMessageStreamOptions,
} from '../../src/ai-sdk-ui';

// A controlled wire stream proves that the preview arrives before response completion.
function providerFixture(kind: 'responses' | 'aisdk') {
  let controller!: ReadableStreamDefaultController<any>;
  const wire = new ReadableStream<any>({
    start(value) {
      controller = value;
    },
  });
  const model =
    kind === 'aisdk'
      ? aisdk(stubModel({ doStream: async () => ({ stream: wire }) }))
      : new OpenAIResponsesModel(
          {
            responses: { create: vi.fn().mockResolvedValue(wire) },
          } as unknown as OpenAI,
          'gpt-5',
        );
  const reasoning = (id: string, text: string, status = 'completed') => ({
    type: 'reasoning',
    id,
    status,
    summary: [{ type: 'summary_text', text }],
  });
  const completed: ReturnType<typeof reasoning>[] = [];
  let answer = '';
  return {
    model,
    event(event: unknown) {
      controller.enqueue(event);
    },
    summary(
      id: string,
      text: string,
      complete: boolean | 'without-status' = true,
    ) {
      if (kind === 'aisdk') {
        controller.enqueue({ type: 'reasoning-start', id });
        controller.enqueue({ type: 'reasoning-delta', id, delta: text });
        if (complete)
          controller.enqueue({
            type: 'reasoning-end',
            id,
            providerMetadata: { anthropic: { signature: 'not-visible' } },
          });
      } else {
        controller.enqueue({
          type: 'response.output_item.added',
          output_index: completed.length,
          item: reasoning(id, '', 'in_progress'),
        });
        controller.enqueue({
          type: 'response.reasoning_summary_text.delta',
          item_id: id,
          output_index: completed.length,
          summary_index: 0,
          delta: text,
        });
        const { status: _status, ...withoutStatus } = reasoning(id, text);
        controller.enqueue({
          type: 'response.output_item.done',
          output_index: completed.length,
          item:
            complete === 'without-status'
              ? withoutStatus
              : reasoning(id, text, complete ? 'completed' : 'incomplete'),
        });
      }
      completed.push(reasoning(id, text));
    },
    toolStart() {
      controller.enqueue(
        kind === 'aisdk'
          ? { type: 'tool-input-start', id: 'call', toolName: 'lookup' }
          : {
              type: 'response.output_item.added',
              output_index: completed.length,
              item: {
                type: 'function_call',
                id: 'fc',
                call_id: 'call',
                name: 'lookup',
                arguments: '',
                status: 'in_progress',
              },
            },
      );
      controller.enqueue(
        kind === 'aisdk'
          ? { type: 'tool-input-delta', id: 'call', delta: '{}' }
          : {
              type: 'response.function_call_arguments.delta',
              output_index: completed.length,
              item_id: 'fc',
              delta: '{}',
            },
      );
    },
    text(text: string) {
      answer += text;
      controller.enqueue(
        kind === 'aisdk'
          ? { type: 'text-delta', id: 'message', delta: text }
          : {
              type: 'response.output_text.delta',
              item_id: 'message',
              delta: text,
            },
      );
    },
    finish(withTool = true) {
      if (kind === 'aisdk') {
        if (withTool)
          controller.enqueue({
            type: 'tool-call',
            toolCallId: 'call',
            toolName: 'lookup',
            input: '{}',
          });
        controller.enqueue({
          type: 'finish',
          finishReason: withTool ? 'tool-calls' : 'stop',
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      } else {
        controller.enqueue({
          type: 'response.completed',
          response: {
            id: 'resp',
            status: 'completed',
            output: [
              ...completed,
              ...(answer
                ? [
                    {
                      type: 'message',
                      id: 'message',
                      role: 'assistant',
                      status: 'completed',
                      content: [
                        { type: 'output_text', text: answer, annotations: [] },
                      ],
                    },
                  ]
                : []),
              ...(withTool
                ? [
                    {
                      type: 'function_call',
                      id: 'fc',
                      call_id: 'call',
                      name: 'lookup',
                      arguments: '{}',
                      status: 'completed',
                    },
                  ]
                : []),
            ],
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              total_tokens: 2,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        });
      }
      controller.close();
    },
    fail() {
      controller.error(new Error('provider failed'));
    },
  };
}

async function start(
  kind: 'responses' | 'aisdk',
  config: {
    options?: AiSdkUiMessageStreamOptions;
    filter?: (event: RunStreamEvent) => boolean;
    copy?: 'outer' | 'serialized';
    create?: typeof createAiSdkUiMessageStream;
  } = {},
) {
  const fixture = providerFixture(kind);
  const abort = new AbortController();
  const agent = new Agent({
    name: 'Lookup',
    model: fixture.model,
    tools: [
      tool({
        name: 'lookup',
        description: 'Look up a value.',
        parameters: z.object({}),
        execute: () => 'found',
      }),
    ],
    toolUseBehavior: 'stop_on_first_tool',
  });
  const result = await new Runner({ tracingDisabled: true }).run(
    agent,
    'Find it.',
    { stream: true, signal: abort.signal },
  );
  const seen: UIMessageChunk[] = [];
  const loggedToolStarts: string[] = [];
  async function* events() {
    for await (const event of result.toStream()) {
      if (config.filter && !config.filter(event)) continue;
      if (
        event.type === 'raw_model_stream_event' &&
        event.data.type === 'model' &&
        event.data.toolInput?.type === 'start'
      ) {
        loggedToolStarts.push(JSON.stringify(event.data.toolInput));
      }
      yield config.copy === 'serialized'
        ? JSON.parse(JSON.stringify(event))
        : config.copy === 'outer'
          ? { ...event }
          : event;
    }
  }
  const consume = (async () => {
    for await (const chunk of (config.create ?? createAiSdkUiMessageStream)(
      events(),
      config.options ?? { reasoningOrder: 'before-tool' },
    ))
      seen.push(chunk);
  })();
  // Observe failures immediately even when the test inspects chunks first.
  void consume.catch(() => {});
  return { fixture, seen, consume, abort, loggedToolStarts };
}

describe.each(['responses', 'aisdk'] as const)(
  '%s completed reasoning',
  (kind) => {
    test('shows completed summaries once before immediate tool input, across provider/final ID changes', async () => {
      const { fixture, seen, consume, loggedToolStarts } = await start(kind);
      fixture.summary('0', 'First summary.');
      fixture.summary('1', 'Second summary.');
      fixture.toolStart();
      await vi.waitFor(() =>
        expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(
          true,
        ),
      );
      expect(
        seen.filter((chunk) => chunk.type === 'reasoning-delta'),
      ).toMatchObject([
        { delta: 'First summary.' },
        { delta: 'Second summary.' },
      ]);
      const types = seen.map((chunk) => chunk.type);
      expect(types.lastIndexOf('reasoning-end')).toBeLessThan(
        types.indexOf('tool-input-start'),
      );
      expect(loggedToolStarts).toEqual([
        JSON.stringify({ type: 'start', callId: 'call', name: 'lookup' }),
      ]);
      fixture.finish();
      await consume;
      expect(
        seen.filter((chunk) => chunk.type === 'reasoning-delta'),
      ).toHaveLength(2);
      expect(JSON.stringify(seen)).not.toContain('not-visible');
      expect(
        seen.filter((chunk) => chunk.type === 'tool-input-start'),
      ).toHaveLength(1);
      expect(
        seen.filter((chunk) => chunk.type === 'tool-output-available'),
      ).toHaveLength(1);
    });

    test('keeps unfinished summaries private and preserves immediate tool input', async () => {
      const { fixture, seen, consume } = await start(kind);
      fixture.summary('0', 'Unfinished.', false);
      fixture.toolStart();
      await vi.waitFor(() =>
        expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(
          true,
        ),
      );
      expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(
        false,
      );
      fixture.fail();
      await expect(consume).rejects.toThrow('provider failed');
      expect(JSON.stringify(seen)).not.toContain('Unfinished.');
    });

    test('does not change summary timing when failure precedes the tool preview', async () => {
      const { fixture, seen, consume } = await start(kind);
      fixture.summary('0', 'Completed but not yet displayed.');
      fixture.fail();
      await expect(consume).rejects.toThrow('provider failed');
      expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(
        false,
      );
    });

    test('keeps end-only summaries after the preview and emits them once', async () => {
      const { fixture, seen, consume } = await start(kind);
      fixture.summary('0', 'Final summary.', false);
      fixture.toolStart();
      await vi.waitFor(() =>
        expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(
          true,
        ),
      );
      expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(
        false,
      );
      fixture.finish();
      await consume;
      const types = seen.map((chunk) => chunk.type);
      expect(types.indexOf('reasoning-start')).toBeGreaterThan(
        types.indexOf('tool-input-start'),
      );
      expect(
        seen.filter((chunk) => chunk.type === 'reasoning-delta'),
      ).toMatchObject([{ delta: 'Final summary.' }]);
    });

    test('retains final-item timing on a turn without a function preview', async () => {
      const { fixture, seen, consume } = await start(kind);
      fixture.summary('0', 'No tool needed.');
      fixture.text('Answer.');
      await vi.waitFor(() =>
        expect(seen.some((chunk) => chunk.type === 'text-delta')).toBe(true),
      );
      expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(
        false,
      );
      fixture.finish(false);
      await consume;
      expect(
        seen.filter((chunk) => chunk.type === 'reasoning-delta'),
      ).toMatchObject([{ delta: 'No tool needed.' }]);
      expect(seen.some((chunk) => chunk.type === 'tool-input-start')).toBe(
        false,
      );
    });

    test('does not expose an unfinished summary when the run is cancelled', async () => {
      const { fixture, seen, consume, abort } = await start(kind);
      fixture.summary('0', 'Unfinished on cancellation.', false);
      fixture.toolStart();
      await vi.waitFor(() =>
        expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(
          true,
        ),
      );
      abort.abort();
      fixture.fail();
      await consume;
      expect(JSON.stringify(seen)).not.toContain('Unfinished on cancellation.');
    });
  },
);

test('ignores nested, encrypted-only and uncompleted raw reasoning before the preview', async () => {
  const { fixture, seen, consume } = await start('responses');
  fixture.event({
    type: 'response.output_item.done',
    output_index: 0,
    agent: { agent_name: 'child' },
    item: {
      type: 'reasoning',
      id: 'nested',
      status: 'completed',
      summary: [{ type: 'summary_text', text: 'Child summary.' }],
    },
  });
  fixture.event({
    type: 'response.output_item.done',
    output_index: 1,
    item: {
      type: 'reasoning',
      id: 'nested-item',
      agent: { agent_name: 'child' },
      status: 'completed',
      summary: [{ type: 'summary_text', text: 'Child item summary.' }],
    },
  });
  fixture.event({
    type: 'response.output_item.done',
    output_index: 2,
    item: {
      type: 'reasoning',
      id: 'encrypted',
      status: 'completed',
      encrypted_content: 'encrypted-private-value',
      summary: [],
    },
  });
  fixture.event({
    type: 'response.reasoning_text.delta',
    item_id: 'raw',
    delta: 'Private raw reasoning.',
  });
  fixture.event({
    type: 'response.reasoning_summary_text.done',
    item_id: 'partial-item',
    text: 'Only one part is done.',
  });
  fixture.toolStart();
  await vi.waitFor(() =>
    expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(true),
  );
  expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(false);
  fixture.finish();
  await consume;
  expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(false);
});

function isReasoningEvent(event: RunStreamEvent): boolean {
  if (event.type === 'run_item_stream_event')
    return event.name === 'reasoning_item_created';
  if (event.type !== 'raw_model_stream_event' || event.data.type !== 'model')
    return false;
  const raw = event.data.event;
  return (
    typeof raw?.type === 'string' &&
    (raw.type.includes('reasoning') || raw.item?.type === 'reasoning')
  );
}

for (const kind of ['responses', 'aisdk'] as const) {
  test(`${kind}: omitted option preserves released final-item timing`, async () => {
    const { fixture, seen, consume } = await start(kind, { options: {} });
    fixture.summary('0', 'Final summary.');
    fixture.toolStart();
    await vi.waitFor(() =>
      expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(
        true,
      ),
    );
    expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(
      false,
    );
    fixture.finish();
    await consume;
    expect(
      seen.filter((chunk) => chunk.type === 'reasoning-delta'),
    ).toMatchObject([{ delta: 'Final summary.' }]);
    const types = seen.map((chunk) => chunk.type);
    expect(types.indexOf('reasoning-start')).toBeGreaterThan(
      types.indexOf('tool-input-start'),
    );
  });

  test.each([
    {},
    { reasoningOrder: 'before-tool' },
  ] satisfies AiSdkUiMessageStreamOptions[])(
    `${kind}: reasoning filters suppress all text with options %j`,
    async (options) => {
      const { fixture, seen, consume } = await start(kind, {
        options,
        filter: (event) => !isReasoningEvent(event),
      });
      fixture.summary('0', 'FILTERED SUMMARY');
      fixture.toolStart();
      await vi.waitFor(() =>
        expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(
          true,
        ),
      );
      fixture.finish();
      await consume;
      expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(
        false,
      );
      expect(JSON.stringify(seen)).not.toContain('FILTERED SUMMARY');
      expect(
        seen.filter((chunk) => chunk.type === 'tool-output-available'),
      ).toHaveLength(1);
    },
  );

  test(`${kind}: default still honors filters that remove only final reasoning items`, async () => {
    const { fixture, seen, consume } = await start(kind, {
      options: {},
      filter: (event) =>
        !(
          event.type === 'run_item_stream_event' &&
          event.name === 'reasoning_item_created'
        ),
    });
    fixture.summary('0', 'FILTERED FINAL SUMMARY');
    fixture.toolStart();
    fixture.finish();
    await consume;
    expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(
      false,
    );
  });

  test(`${kind}: raw reasoning filters retain the final-item fallback`, async () => {
    const { fixture, seen, consume } = await start(kind, {
      filter: (event) =>
        event.type === 'run_item_stream_event' || !isReasoningEvent(event),
    });
    fixture.summary('0', 'Final summary.');
    fixture.toolStart();
    await vi.waitFor(() =>
      expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(
        true,
      ),
    );
    expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(
      false,
    );
    fixture.finish();
    await consume;
    expect(
      seen.filter((chunk) => chunk.type === 'reasoning-delta'),
    ).toMatchObject([{ delta: 'Final summary.' }]);
  });

  test.each(['outer', 'serialized'] as const)(
    `${kind}: copied %s events do not duplicate summaries`,
    async (copy) => {
      const { fixture, seen, consume } = await start(kind, { copy });
      fixture.summary('0', 'Visible summary.');
      fixture.toolStart();
      await vi.waitFor(() =>
        expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(
          true,
        ),
      );
      const early = kind === 'responses' || copy === 'outer';
      expect(
        seen.filter((chunk) => chunk.type === 'reasoning-delta'),
      ).toHaveLength(early ? 1 : 0);
      fixture.finish();
      await consume;
      expect(
        seen.filter((chunk) => chunk.type === 'reasoning-delta'),
      ).toMatchObject([{ delta: 'Visible summary.' }]);
    },
  );

  test(`${kind}: identical text from distinct reasoning items remains distinct`, async () => {
    const { fixture, seen, consume } = await start(kind);
    fixture.summary('0', 'Same summary.');
    fixture.summary('1', 'Same summary.');
    fixture.toolStart();
    fixture.finish();
    await consume;
    expect(
      seen.filter((chunk) => chunk.type === 'reasoning-delta'),
    ).toMatchObject([{ delta: 'Same summary.' }, { delta: 'Same summary.' }]);
  });
}

test('a separately loaded AI SDK UI consumer retains final-item timing when private IDs are unavailable', async () => {
  vi.resetModules();
  const fresh = await import('../../src/ai-sdk-ui');
  const { fixture, seen, consume } = await start('aisdk', {
    create: fresh.createAiSdkUiMessageStream,
  });
  fixture.summary('0', 'Visible summary.');
  fixture.toolStart();
  await vi.waitFor(() =>
    expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(true),
  );
  expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(false);
  fixture.finish();
  await consume;
  expect(
    seen.filter((chunk) => chunk.type === 'reasoning-delta'),
  ).toMatchObject([{ delta: 'Visible summary.' }]);
});

function completedResponse(id: string, text: string) {
  return new RunRawModelStreamEvent({
    type: 'model',
    providerData: { rawModelEventSource: 'openai-responses' },
    event: {
      type: 'response.output_item.done',
      item: {
        type: 'reasoning',
        id,
        status: 'completed',
        summary: [{ type: 'summary_text', text }],
      },
    },
  });
}

test.each(['response', 'handoff'] as const)(
  'scopes early summary identity to each %s',
  async (boundary) => {
    const agent = new Agent({ name: 'Lookup' });
    async function* events() {
      for (let turn = 0; turn < 2; turn++) {
        if (turn && boundary === 'handoff')
          yield new RunAgentUpdatedStreamEvent(agent);
        yield new RunRawModelStreamEvent({ type: 'response_started' });
        yield completedResponse('reused', `Summary ${turn}.`);
        yield new RunRawModelStreamEvent({
          type: 'model',
          event: {},
          toolInput: { type: 'start', callId: `call-${turn}`, name: 'lookup' },
        });
        yield new RunItemStreamEvent(
          'reasoning_item_created',
          new RunReasoningItem(
            {
              type: 'reasoning',
              id: 'reused',
              content: [{ type: 'input_text', text: `Summary ${turn}.` }],
            },
            agent,
          ),
        );
      }
    }
    const chunks: UIMessageChunk[] = [];
    for await (const chunk of createAiSdkUiMessageStream(events(), {
      reasoningOrder: 'before-tool',
    }))
      chunks.push(chunk);
    expect(
      chunks.filter((chunk) => chunk.type === 'reasoning-delta'),
    ).toMatchObject([{ delta: 'Summary 0.' }, { delta: 'Summary 1.' }]);
  },
);

test.each([
  {},
  { reasoningOrder: 'before-tool' },
] satisfies AiSdkUiMessageStreamOptions[])(
  'ignores unknown final reasoning content types with options %j',
  async (options) => {
    const agent = new Agent({ name: 'Lookup' });
    async function* events() {
      yield new RunItemStreamEvent(
        'reasoning_item_created',
        new RunReasoningItem(
          {
            type: 'reasoning',
            content: [
              { type: 'private_reasoning', text: 'DO NOT DISPLAY' },
              { type: 'input_text', text: 'Visible summary.' },
            ],
          } as any,
          agent,
        ),
      );
    }
    const chunks: UIMessageChunk[] = [];
    for await (const chunk of createAiSdkUiMessageStream(events(), options))
      chunks.push(chunk);
    expect(
      chunks.filter((chunk) => chunk.type === 'reasoning-delta'),
    ).toMatchObject([{ delta: 'Visible summary.' }]);
    expect(JSON.stringify(chunks)).not.toContain('DO NOT DISPLAY');
  },
);

test('each stream keeps the ordering selected when it was created', async () => {
  const options: AiSdkUiMessageStreamOptions = {};
  const first = await start('responses', {
    options,
    filter: (event) =>
      event.type !== 'run_item_stream_event' ||
      event.name !== 'reasoning_item_created',
  });
  options.reasoningOrder = 'before-tool';
  const second = await start('responses', { options });
  for (const { fixture } of [first, second]) {
    fixture.summary('0', 'Summary');
    fixture.toolStart();
    fixture.finish();
  }
  await Promise.all([first.consume, second.consume]);
  expect(first.seen.some((chunk) => chunk.type === 'reasoning-delta')).toBe(
    false,
  );
  const order = second.seen.map((chunk) => chunk.type);
  expect(order).toContain('reasoning-end');
  expect(order.indexOf('reasoning-end')).toBeLessThan(
    order.indexOf('tool-input-start'),
  );
});

test('the AI SDK can return an opted-in stream with HTTP options', async () => {
  async function* events() {
    yield completedResponse('summary', 'Visible summary.');
    yield new RunRawModelStreamEvent({
      type: 'model',
      event: {},
      toolInput: { type: 'start', callId: 'call', name: 'lookup' },
    });
  }
  const response = createUIMessageStreamResponse({
    stream: createAiSdkUiMessageStream(events(), {
      reasoningOrder: 'before-tool',
    }),
    status: 201,
    headers: { 'x-example': 'yes' },
  });
  expect(response.status).toBe(201);
  expect(response.headers.get('x-example')).toBe('yes');
  const text = await response.text();
  expect(text).toContain('reasoning-end');
  expect(text.indexOf('reasoning-end')).toBeLessThan(
    text.indexOf('tool-input-start'),
  );
});

test('legacy default AI SDK blocks keep their idless final-only behavior', async () => {
  const { fixture, seen, consume } = await start('aisdk');
  fixture.summary('default', 'Legacy summary.');
  fixture.toolStart();
  await vi.waitFor(() =>
    expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(true),
  );
  expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(false);
  fixture.finish();
  await consume;
  expect(
    seen.filter((chunk) => chunk.type === 'reasoning-delta'),
  ).toMatchObject([{ delta: 'Legacy summary.' }]);
});

test('the single-argument helper remains usable as an Array.map callback', async () => {
  async function* events() {}
  const args: Parameters<typeof createAiSdkUiMessageStream> = [events()];
  await createAiSdkUiMessageStream(...args).cancel();
  const streams = [events()].map(createAiSdkUiMessageStream);
  const chunks: UIMessageChunk[] = [];
  for await (const chunk of streams[0]) chunks.push(chunk);
  expect(chunks).toEqual([{ type: 'finish', finishReason: 'stop' }]);
});

test('an ignored null second argument keeps the legacy runtime behavior', async () => {
  async function* events() {
    yield new RunRawModelStreamEvent({
      type: 'model',
      event: {},
      toolInput: { type: 'start', callId: 'call', name: 'lookup' },
    });
  }
  const stream = Reflect.apply(createAiSdkUiMessageStream, undefined, [
    events(),
    null,
  ]);
  const chunks: UIMessageChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  expect(
    chunks.filter((chunk) => chunk.type === 'tool-input-start'),
  ).toMatchObject([{ toolCallId: 'call', toolName: 'lookup' }]);
});

test('existing Response options objects retain their status and headers', async () => {
  async function* events() {}
  const options = {
    status: 202,
    statusText: 'Accepted',
    headers: new Headers({ 'x-existing': 'yes' }),
  };
  const response = createAiSdkUiMessageStreamResponse(events(), options);
  expect(response.status).toBe(202);
  expect(response.statusText).toBe('Accepted');
  expect(response.headers.get('x-existing')).toBe('yes');
  await response.text();
});

test('AI SDK reasoning-end without an ID retains final-only behavior', async () => {
  const { fixture, seen, consume } = await start('aisdk');
  fixture.event({ type: 'reasoning-start' });
  fixture.event({ type: 'reasoning-delta', delta: 'Legacy summary.' });
  fixture.event({ type: 'reasoning-end' });
  fixture.toolStart();
  await vi.waitFor(() =>
    expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(true),
  );
  expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(false);
  fixture.finish();
  await consume;
  expect(
    seen.filter((chunk) => chunk.type === 'reasoning-delta'),
  ).toMatchObject([{ delta: 'Legacy summary.' }]);
});

test('completed Responses items with an omitted optional status precede the preview', async () => {
  const { fixture, seen, consume } = await start('responses');
  fixture.summary('0', 'Completed summary.', 'without-status');
  fixture.toolStart();
  await vi.waitFor(() =>
    expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(true),
  );
  expect(
    seen.filter((chunk) => chunk.type === 'reasoning-delta'),
  ).toMatchObject([{ delta: 'Completed summary.' }]);
  fixture.finish();
  await consume;
  expect(seen.filter((chunk) => chunk.type === 'reasoning-delta')).toHaveLength(
    1,
  );
});

test('Responses items explicitly still in progress do not expose a summary', async () => {
  const { fixture, seen, consume } = await start('responses');
  fixture.event({
    type: 'response.output_item.done',
    item: {
      type: 'reasoning',
      id: 'partial',
      status: 'in_progress',
      summary: [{ type: 'summary_text', text: 'Unfinished summary.' }],
    },
  });
  fixture.toolStart();
  await vi.waitFor(() =>
    expect(seen.some((chunk) => chunk.type === 'tool-input-delta')).toBe(true),
  );
  fixture.finish();
  await consume;
  expect(seen.some((chunk) => chunk.type.startsWith('reasoning-'))).toBe(false);
});
