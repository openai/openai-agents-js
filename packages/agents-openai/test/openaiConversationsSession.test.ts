import { describe, expect, it, beforeEach, vi } from 'vitest';
import type { OpenAIConversationsSessionOptions } from '../src';

const { convertToOutputItemMock, getInputItemsMock } = vi.hoisted(() => ({
  convertToOutputItemMock: vi.fn(),
  getInputItemsMock: vi.fn(),
}));

vi.mock('../src/openaiResponsesModel', () => ({
  convertToOutputItem: convertToOutputItemMock,
  getInputItems: getInputItemsMock,
}));

import { OpenAIConversationsSession } from '../src';

const createSession = (options: OpenAIConversationsSessionOptions) =>
  new OpenAIConversationsSession(options);

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve: Deferred<T>['resolve'];
  let reject: Deferred<T>['reject'];
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve: resolve!, reject: reject! };
}

describe('OpenAIConversationsSession', () => {
  beforeEach(() => {
    convertToOutputItemMock.mockReset();
    getInputItemsMock.mockReset();
  });

  it.each(['low', 'high', 'auto', undefined] as const)(
    'preserves image detail %s when reading user history',
    async (detail) => {
      const metadata = detail === undefined ? {} : { detail };
      const session = createSession({
        conversationId: 'conv-images',
        client: {
          conversations: {
            items: {
              list: vi.fn(() => ({
                async *[Symbol.asyncIterator]() {
                  yield {
                    id: 'user-images',
                    type: 'message',
                    role: 'user',
                    content: [
                      {
                        type: 'input_image',
                        image_url: 'https://example.com/image.png',
                        ...metadata,
                      },
                      {
                        type: 'input_image',
                        file_id: 'file-image',
                        ...metadata,
                      },
                    ],
                  };
                },
              })),
            },
          },
        } as any,
      });

      expect(await session.getItems()).toStrictEqual([
        {
          id: 'user-images',
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_image',
              image: 'https://example.com/image.png',
              ...metadata,
            },
            { type: 'input_image', image: { id: 'file-image' }, ...metadata },
          ],
        },
      ]);
    },
  );

  it('converts response items using their output payload', async () => {
    const responseOutput = [
      {
        id: 'resp-1-msg-1',
        type: 'message',
        role: 'assistant',
        content: [],
      },
    ];
    const convertedItems = [
      {
        id: 'converted-1',
        type: 'message',
        role: 'assistant',
        content: [],
      },
    ];

    convertToOutputItemMock.mockReturnValue(convertedItems as any);

    const items = [
      {
        type: 'response',
        id: 'resp-1',
        output: responseOutput,
      },
    ];

    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const item of items) {
          yield item as any;
        }
      },
    }));

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const result = await session.getItems();

    expect(list).toHaveBeenCalledWith('conv-123', {
      include: ['computer_call_output.output.image_url'],
      order: 'asc',
    });
    expect(convertToOutputItemMock).toHaveBeenCalledWith(responseOutput);
    expect(result).toEqual(convertedItems);
  });

  it('round-trips system message text parts without routing them through output conversion', async () => {
    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'sys-1',
          type: 'message',
          role: 'system',
          content: [
            {
              type: 'input_text',
              text: 'User info (session context): premium account',
            },
            {
              type: 'text',
              text: 'Always respond concisely.',
            },
          ],
        } as any;
      },
    }));

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const result = await session.getItems();

    expect(convertToOutputItemMock).not.toHaveBeenCalled();
    expect(result).toEqual([
      {
        id: 'sys-1',
        type: 'message',
        role: 'system',
        content:
          'User info (session context): premium account\nAlways respond concisely.',
      },
    ]);
  });

  it('round-trips limited system messages with string content', async () => {
    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'sys-1',
          type: 'message',
          role: 'system',
          content: 'User info (session context): premium account',
        } as any;
      },
    }));

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const result = await session.getItems(1);

    expect(list).toHaveBeenCalledWith('conv-123', {
      limit: 1,
      include: ['computer_call_output.output.image_url'],
      order: 'desc',
    });
    expect(convertToOutputItemMock).not.toHaveBeenCalled();
    expect(result).toEqual([
      {
        id: 'sys-1',
        type: 'message',
        role: 'system',
        content: 'User info (session context): premium account',
      },
    ]);
  });

  it('wraps string function_call_output payloads before converting', async () => {
    const convertedItems = [
      {
        id: 'converted-output',
        type: 'function_call_result',
      },
    ];

    convertToOutputItemMock.mockReturnValue(convertedItems as any);

    const items = [
      {
        type: 'function_call_output',
        id: 'resp-fn-output',
        call_id: 'call-1',
        output: 'Tool error message',
      },
    ];

    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const item of items) {
          yield item as any;
        }
      },
    }));

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const result = await session.getItems();

    expect(convertToOutputItemMock).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'resp-fn-output',
        type: 'function_call_output',
        call_id: 'call-1',
        output: 'Tool error message',
      }),
    ]);
    expect(result).toEqual(convertedItems);
  });

  it('wraps function_call_output structured content arrays before converting', async () => {
    const convertedItems = [
      {
        id: 'converted-output-array',
        type: 'function_call_result',
      },
    ];

    convertToOutputItemMock.mockReturnValue(convertedItems as any);

    const items = [
      {
        type: 'function_call_output',
        id: 'resp-fn-output-array',
        call_id: 'call-2',
        output: [
          {
            type: 'input_text',
            text: 'No customer found',
          },
        ],
      },
    ];

    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const item of items) {
          yield item as any;
        }
      },
    }));

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const result = await session.getItems();

    expect(convertToOutputItemMock).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'resp-fn-output-array',
        type: 'function_call_output',
        call_id: 'call-2',
        output: [
          {
            type: 'input_text',
            text: 'No customer found',
          },
        ],
      }),
    ]);
    expect(result).toEqual(convertedItems);
  });

  it('enforces the item limit after converting response items', async () => {
    convertToOutputItemMock.mockImplementation((raw) => {
      const id = raw[0]?.id ?? 'response';
      return [
        {
          id: `${id}-msg-1`,
          type: 'message',
          role: 'assistant',
          content: [],
        },
        {
          id: `${id}-msg-2`,
          type: 'message',
          role: 'assistant',
          content: [],
        },
        {
          id: `${id}-msg-3`,
          type: 'message',
          role: 'assistant',
          content: [],
        },
      ] as any;
    });

    const items = [
      {
        type: 'message',
        role: 'assistant',
        id: 'resp-1',
        content: [],
      },
      {
        type: 'message',
        role: 'assistant',
        id: 'resp-0',
        content: [],
      },
    ];

    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const item of items) {
          yield item as any;
        }
      },
    }));

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const result = await session.getItems(2);

    expect(list).toHaveBeenCalledWith('conv-123', {
      limit: 2,
      include: ['computer_call_output.output.image_url'],
      order: 'desc',
    });
    expect(convertToOutputItemMock).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(2);
    expect(result.map((item: any) => item.id)).toEqual([
      'resp-1-msg-2',
      'resp-1-msg-3',
    ]);
  });

  it('popItem deletes the newest converted item', async () => {
    convertToOutputItemMock.mockReturnValue([
      {
        id: 'resp-1-msg-1',
        type: 'message',
        role: 'assistant',
        content: [],
      },
      {
        id: 'resp-1-msg-2',
        type: 'message',
        role: 'assistant',
        content: [],
      },
      {
        id: 'resp-1-msg-3',
        type: 'message',
        role: 'assistant',
        content: [],
      },
    ] as any);

    const items = [
      {
        type: 'message',
        role: 'assistant',
        id: 'resp-1',
        content: [],
      },
    ];

    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const item of items) {
          yield item as any;
        }
      },
    }));

    const deleteMock = vi.fn();

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: deleteMock,
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const popped = await session.popItem();

    expect(list).toHaveBeenCalledWith('conv-123', {
      limit: 1,
      include: ['computer_call_output.output.image_url'],
      order: 'desc',
    });
    expect(deleteMock).toHaveBeenCalledWith('resp-1-msg-3', {
      conversation_id: 'conv-123',
    });
    expect(popped?.id).toBe('resp-1-msg-3');
  });

  it('preserves inline file data for user inputs', async () => {
    const items = [
      {
        type: 'message',
        role: 'user',
        id: 'user-1',
        content: [
          {
            type: 'input_file',
            file_data: 'data:application/pdf;base64,SGVsbG8=',
            filename: 'inline.pdf',
          },
        ],
      },
    ];

    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const item of items) {
          yield item as any;
        }
      },
    }));

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const result = await session.getItems();

    expect(result).toEqual([
      {
        id: 'user-1',
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_file',
            file: 'data:application/pdf;base64,SGVsbG8=',
            filename: 'inline.pdf',
          },
        ],
      },
    ]);
  });

  it('strips assistant conversation replay metadata only for model input', async () => {
    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const userItem = {
      id: 'conv-user',
      type: 'message',
      role: 'user',
      content: 'user history',
      providerData: { server: 'metadata' },
    };
    const assistantItem = {
      id: 'conv-assistant',
      type: 'message',
      role: 'assistant',
      content: [],
      phase: 'commentary',
      providerData: { server: 'metadata' },
      provider_data: { server: 'snake' },
    };
    const functionCallItem = {
      id: 'conv-call',
      type: 'function_call',
      name: 'lookup',
      callId: 'call-history',
      arguments: '{}',
    };

    expect(session.prepareHistoryItemForModelInput(userItem as any)).toEqual(
      userItem,
    );
    expect(
      session.prepareHistoryItemForModelInput(functionCallItem as any),
    ).toEqual(functionCallItem);
    expect(
      session.prepareHistoryItemForModelInput(assistantItem as any),
    ).toEqual({
      type: 'message',
      role: 'assistant',
      content: [],
      phase: 'commentary',
    });
  });

  it('preserves legacy assistant phases when stripping replay metadata', () => {
    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    expect(
      session.prepareHistoryItemForModelInput({
        id: 'conv-assistant',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [],
        providerData: { phase: 'final_answer', ignored: 'metadata' },
      } as any),
    ).toEqual({
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [],
      phase: 'final_answer',
    });
  });

  it('adds items without requesting additional response includes', async () => {
    const createMock = vi.fn();
    const inputItems = [
      {
        id: 'user-1',
        type: 'message',
        role: 'user',
        content: [],
        providerData: { model: 'some-model', extra: 'keep-me' },
      },
    ];
    const converted = [
      {
        id: 'payload-user-1',
        type: 'message',
        role: 'user',
        content: [],
        providerData: { extra: 'keep-me' },
      },
    ];

    getInputItemsMock.mockReturnValue(converted as any);

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: createMock,
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    await session.addItems(inputItems as any);

    expect(getInputItemsMock).toHaveBeenCalledWith(
      inputItems.map((item) => {
        const { providerData, ...rest } = item as any;
        if (rest.providerData) {
          const { model: _model, ...pdRest } = rest.providerData as any;
          rest.providerData = Object.keys(pdRest).length ? pdRest : undefined;
        } else if (providerData) {
          const { model: _model, ...pdRest } = providerData as any;
          rest.providerData = Object.keys(pdRest).length ? pdRest : undefined;
        }
        return rest;
      }),
    );
    expect(createMock).toHaveBeenCalledWith('conv-123', {
      items: [
        {
          type: 'message',
          role: 'user',
          content: [],
        },
      ],
    });
  });

  it('keeps a normalized append together across reads, pops and other writers', async () => {
    const messages = Array.from({ length: 21 }, (_, index) => ({
      type: 'message' as const,
      role: 'system' as const,
      content: String(index),
    }));
    const firstBatch = createDeferred<void>();
    const started = createDeferred<void>();
    const history: typeof messages = [];
    const create = vi.fn(
      async (_id: string, body: { items: typeof messages }) => {
        history.push(...body.items);
        if (history.length === 20) {
          started.resolve(undefined);
          await firstBatch.promise;
        }
      },
    );
    const session = createSession({
      conversationId: 'conv-order',
      client: {
        conversations: {
          items: {
            create,
            list: (_id: string, { order }: { order: string }) =>
              (order === 'desc' ? history.slice().reverse() : history).map(
                (item) => ({ ...item, id: item.content }),
              ),
            delete: (id: string) => {
              expect(history.pop()?.content).toBe(id);
            },
          },
        },
      } as any,
    });
    getInputItemsMock.mockImplementation((items) => items);
    const append = session.addItems([
      ...messages.slice(0, 19),
      { type: 'reasoning', content: [] },
      ...messages.slice(19),
    ]);
    await started.promise;
    const read = session.getItems();
    const pop = session.popItem();
    const next = session.addItems(messages.slice(0, 20));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(create).toHaveBeenCalledTimes(1);
    firstBatch.resolve(undefined);
    await append;
    expect(await read).toEqual(
      messages.map((item) => ({ ...item, id: item.content })),
    );
    expect(await pop).toEqual({ ...messages[20], id: '20' });
    await next;
    expect(create.mock.calls).toEqual([
      ['conv-order', { items: messages.slice(0, 20) }, { maxRetries: 0 }],
      ['conv-order', { items: [messages[20]] }, { maxRetries: 0 }],
      ['conv-order', { items: messages.slice(0, 20) }],
    ]);
    expect(history).toEqual([
      ...messages.slice(0, 20),
      ...messages.slice(0, 20),
    ]);
  });

  it('finishes an earlier pop before appending to the same conversation', async () => {
    const deleting = createDeferred<void>();
    const deleted = createDeferred<void>();
    const create = vi.fn();
    const session = createSession({
      conversationId: 'conv-pop',
      client: {
        conversations: {
          items: {
            list: () => [
              { id: 'old', type: 'message', role: 'system', content: 'old' },
            ],
            delete: async () => {
              deleting.resolve(undefined);
              await deleted.promise;
            },
            create,
          },
        },
      } as any,
    });
    const pop = session.popItem();
    await deleting.promise;
    getInputItemsMock.mockImplementation((items) => items);
    const append = session.addItems(
      Array.from({ length: 21 }, (_, index) => ({
        type: 'message',
        role: 'system',
        content: String(index),
      })),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(create).not.toHaveBeenCalled();
    deleted.resolve(undefined);
    expect(await pop).toMatchObject({ id: 'old' });
    await append;
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('stops after a rejected batch and lets a queued clear delete the conversation', async () => {
    const messages = Array.from({ length: 41 }, (_, index) => ({
      type: 'message' as const,
      role: 'system' as const,
      content: String(index),
    }));
    const secondBatch = createDeferred<void>();
    const started = createDeferred<void>();
    const accepted: typeof messages = [];
    const create = vi.fn(
      async (_id: string, { items }: { items: typeof messages }) => {
        if (accepted.length) {
          started.resolve(undefined);
          await secondBatch.promise;
        }
        accepted.push(...items);
      },
    );
    const remove = vi.fn();
    const session = createSession({
      conversationId: 'conv-failure',
      client: { conversations: { items: { create }, delete: remove } } as any,
    });
    getInputItemsMock.mockImplementation((items) => items);
    const append = session.addItems(messages);
    await started.promise;
    const clear = session.clearSession();
    const failure = new Error('Batch failed');
    secondBatch.reject(failure);
    await expect(append).rejects.toBe(failure);
    await clear;
    expect(accepted).toEqual(messages.slice(0, 20));
    expect(create.mock.calls).toHaveLength(2);
    expect(remove).toHaveBeenCalledWith('conv-failure');
    expect(session.sessionId).toBeUndefined();
  });

  it('preserves IDs required by program items when adding items', async () => {
    const createMock = vi.fn();
    const inputItems = [
      {
        id: 'program-item',
        type: 'program',
        callId: 'program-call',
        code: 'return tools.lookup({ sku: "A-1" });',
        fingerprint: 'program-fingerprint',
      },
      {
        id: 'program-output-item',
        type: 'program_output',
        callId: 'program-call',
        output: '{"available":42}',
        status: 'completed',
      },
      {
        id: 'message-item',
        type: 'message',
        role: 'assistant',
        content: [],
      },
    ];
    getInputItemsMock.mockReturnValue([
      {
        id: 'program-item',
        type: 'program',
        call_id: 'program-call',
        code: 'return tools.lookup({ sku: "A-1" });',
        fingerprint: 'program-fingerprint',
        providerData: { server: 'metadata' },
      },
      {
        id: 'program-output-item',
        type: 'program_output',
        call_id: 'program-call',
        result: '{"available":42}',
        status: 'completed',
        provider_data: { server: 'metadata' },
      },
      {
        id: 'message-item',
        type: 'message',
        role: 'assistant',
        content: [],
      },
    ] as any);

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: createMock,
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    await session.addItems(inputItems as any);

    expect(createMock).toHaveBeenCalledWith('conv-123', {
      items: [
        {
          id: 'program-item',
          type: 'program',
          call_id: 'program-call',
          code: 'return tools.lookup({ sku: "A-1" });',
          fingerprint: 'program-fingerprint',
        },
        {
          id: 'program-output-item',
          type: 'program_output',
          call_id: 'program-call',
          result: '{"available":42}',
          status: 'completed',
        },
        {
          type: 'message',
          role: 'assistant',
          content: [],
        },
      ],
    });
  });

  it.each([
    {
      name: 'a missing program ID',
      inputItem: {
        type: 'program',
        callId: 'program-call',
        code: 'return 42;',
        fingerprint: 'program-fingerprint',
      },
      convertedItem: {
        id: undefined,
        type: 'program',
        call_id: 'program-call',
        code: 'return 42;',
        fingerprint: 'program-fingerprint',
      },
    },
    {
      name: 'a non-string program ID',
      inputItem: {
        id: 42,
        type: 'program',
        callId: 'program-call',
        code: 'return 42;',
        fingerprint: 'program-fingerprint',
      },
      convertedItem: {
        id: 42,
        type: 'program',
        call_id: 'program-call',
        code: 'return 42;',
        fingerprint: 'program-fingerprint',
      },
    },
    {
      name: 'a non-string program output ID',
      inputItem: {
        id: 42,
        type: 'program_output',
        callId: 'program-call',
        output: '42',
        status: 'completed',
      },
      convertedItem: {
        id: 42,
        type: 'program_output',
        call_id: 'program-call',
        result: '42',
        status: 'completed',
      },
    },
  ])(
    'does not synthesize or coerce $name',
    async ({ inputItem, convertedItem }) => {
      const createMock = vi
        .fn()
        .mockRejectedValue(new Error('Conversation item ID is invalid'));
      getInputItemsMock.mockReturnValue([convertedItem] as any);

      const session = createSession({
        client: {
          conversations: {
            items: {
              list: vi.fn(),
              create: createMock,
              delete: vi.fn(),
            },
            create: vi.fn(),
            delete: vi.fn(),
          },
        } as any,
        conversationId: 'conv-123',
      });

      await expect(session.addItems([inputItem] as any)).rejects.toThrow(
        'Conversation item ID is invalid',
      );
      expect(createMock).toHaveBeenCalledWith('conv-123', {
        items: [convertedItem],
      });
    },
  );

  it('preserves existing history when a compaction replacement exceeds one request', async () => {
    const retained = Array.from({ length: 20 }, (_, index) => ({
      type: 'message' as const,
      role: 'system' as const,
      content: String(index),
    }));
    const history = retained.map((item) => ({ ...item, id: item.content }));
    const create = vi.fn();
    const session = createSession({
      conversationId: 'conv-compaction',
      client: {
        conversations: { items: { list: () => history, create } },
      } as any,
    });
    getInputItemsMock.mockImplementation((items) => items);
    await expect(
      session.replaceHistoryWithCompaction([
        { type: 'compaction', encrypted_content: 'summary' },
        ...retained,
      ]),
    ).rejects.toThrow('one request of 20 items');
    expect(create).not.toHaveBeenCalled();
    expect(await session.getItems()).toEqual(history);
  });

  it('preserves the conversation ID when replacing history with compaction', async () => {
    const createItems = vi.fn();
    const deleteConversation = vi.fn();
    const compaction = {
      type: 'compaction',
      id: 'cmp-preserve-conversation-id',
      encrypted_content: 'ciphertext',
    };
    const retained = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'retained' }],
    };
    const program = {
      id: 'program-item',
      type: 'program',
      call_id: 'program-call',
      code: 'return 42;',
      fingerprint: 'program-fingerprint',
    };
    const programOutput = {
      id: 'program-output-item',
      type: 'program_output',
      call_id: 'program-call',
      result: '42',
      status: 'completed',
    };
    getInputItemsMock.mockReturnValue([
      compaction,
      program,
      programOutput,
      retained,
    ] as any);
    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: createItems,
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: deleteConversation,
        },
      } as any,
      conversationId: 'conv-preserved',
    });

    await session.replaceHistoryWithCompaction([
      compaction,
      program,
      programOutput,
      retained,
    ] as any);

    expect(createItems).toHaveBeenCalledWith('conv-preserved', {
      items: [
        {
          type: 'compaction',
          encrypted_content: 'ciphertext',
        },
        program,
        programOutput,
        retained,
      ],
    });
    expect(deleteConversation).not.toHaveBeenCalled();
    await expect(session.getSessionId()).resolves.toBe('conv-preserved');
  });

  it('normalizes backend-assigned metadata for persistence comparison', () => {
    getInputItemsMock.mockImplementation((items) => items);
    const session = createSession({
      client: {} as any,
      conversationId: 'conv-persistence-comparison',
    });
    const expected = {
      type: 'function_call',
      id: 'response-function-call-id',
      callId: 'call-persistence-comparison',
      name: 'lookup',
      arguments: '{}',
      providerData: { model: 'gpt-5', source: 'response' },
    };
    const stored = {
      ...expected,
      id: 'backend-assigned-conversation-item-id',
      providerData: { source: 'conversation' },
    };

    expect(
      session.prepareHistoryItemsForPersistenceComparison([expected] as any),
    ).toEqual(
      session.prepareHistoryItemsForPersistenceComparison([stored] as any),
    );
    expect(
      session.prepareHistoryItemsForPersistenceComparison([expected] as any),
    ).toEqual([
      {
        type: 'function_call',
        callId: 'call-persistence-comparison',
        name: 'lookup',
        arguments: '{}',
      },
    ]);
    const program = {
      id: 'program-persistence-id',
      type: 'program',
      call_id: 'program-call',
      code: 'return 42;',
      fingerprint: 'program-fingerprint',
    };
    expect(
      session.prepareHistoryItemsForPersistenceComparison([program] as any),
    ).toEqual([program]);
  });

  it('preserves reasoning identity and encrypted content when adding items', async () => {
    const createMock = vi.fn();
    const inputItems = [
      {
        id: 'rs-input',
        type: 'reasoning',
        content: [],
        providerData: { model: 'some-model' },
      },
    ];
    const converted = [
      {
        id: 'rs-output',
        type: 'reasoning',
        summary: [],
        encrypted_content: 'encrypted',
        providerData: { server: 'metadata' },
        provider_data: { server: 'snake' },
      },
    ];

    getInputItemsMock.mockReturnValue(converted as any);

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: createMock,
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    await session.addItems(inputItems as any);

    expect(createMock).toHaveBeenCalledWith('conv-123', {
      items: [
        {
          id: 'rs-output',
          type: 'reasoning',
          summary: [],
          encrypted_content: 'encrypted',
        },
      ],
    });
  });

  it('drops reasoning items that Conversations cannot persist', async () => {
    const createMock = vi.fn();
    const inputItems = [
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'reasoning', id: 'rs-input', content: [] },
      { type: 'message', role: 'assistant', content: [] },
    ];
    const converted = [
      {
        id: 'msg-user',
        type: 'message',
        role: 'user',
        content: 'hello',
      },
      {
        type: 'reasoning',
        summary: [],
      },
      {
        id: 'msg-assistant',
        type: 'message',
        role: 'assistant',
        content: [],
      },
    ];

    getInputItemsMock.mockReturnValue(converted as any);

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: createMock,
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    await session.addItems(inputItems as any);

    expect(createMock).toHaveBeenCalledWith('conv-123', {
      items: [
        {
          type: 'message',
          role: 'user',
          content: 'hello',
        },
        {
          type: 'message',
          role: 'assistant',
          content: [],
        },
      ],
    });
  });

  it('skips the Conversations write when every item is unpersistable', async () => {
    const createMock = vi.fn();
    const inputItems = [{ type: 'reasoning', id: 'rs-input', content: [] }];
    const converted = [{ type: 'reasoning', summary: [] }];

    getInputItemsMock.mockReturnValue(converted as any);

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: createMock,
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    await session.addItems(inputItems as any);

    expect(createMock).not.toHaveBeenCalled();
  });

  it('strips persistence metadata after converting hosted tool calls', async () => {
    const createMock = vi.fn();
    const inputItems = [
      {
        id: 'call-1',
        type: 'function_call',
        name: 'search',
        callId: 'call-1',
        arguments: '{}',
        providerData: {
          type: 'web_search',
          user_location: 'JP',
          model: 'some-model',
        },
      },
    ];
    const converted = [
      {
        id: 'call-1',
        type: 'function_call',
        name: 'search',
        call_id: 'call-1',
        arguments: '{}',
        providerData: { type: 'web_search', user_location: 'JP' },
      },
    ];

    getInputItemsMock.mockReturnValue(converted as any);

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: createMock,
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    await session.addItems(inputItems as any);

    expect(getInputItemsMock).toHaveBeenCalledWith(
      inputItems.map((item) => {
        const { providerData, ...rest } = item as any;
        const { model: _model, ...pdRest } = providerData;
        return { ...rest, providerData: pdRest };
      }),
    );
    expect(createMock).toHaveBeenCalledWith('conv-123', {
      items: [
        {
          type: 'function_call',
          name: 'search',
          call_id: 'call-1',
          arguments: '{}',
        },
      ],
    });
  });

  it('returns an empty array for non-positive limits without listing items', async () => {
    const list = vi.fn();

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    await expect(session.getItems(0)).resolves.toEqual([]);
    await expect(session.getItems(-1)).resolves.toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });

  it('skips addItems when no items are provided', async () => {
    const createItems = vi.fn();
    const createConversation = vi.fn();

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: createItems,
            delete: vi.fn(),
          },
          create: createConversation,
          delete: vi.fn(),
        },
      } as any,
    });

    await session.addItems([]);

    expect(createItems).not.toHaveBeenCalled();
    expect(createConversation).not.toHaveBeenCalled();
    expect(getInputItemsMock).not.toHaveBeenCalled();
  });

  it('popItem returns undefined when no items are available', async () => {
    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {},
    }));
    const deleteMock = vi.fn();

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: deleteMock,
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    await expect(session.popItem()).resolves.toBeUndefined();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('popItem returns the newest item even when it has no id', async () => {
    convertToOutputItemMock.mockReturnValue([
      {
        type: 'message',
        role: 'assistant',
        content: [],
      },
    ] as any);

    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'resp-1',
          type: 'message',
          role: 'assistant',
          content: [],
        } as any;
      },
    }));
    const deleteMock = vi.fn();

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: deleteMock,
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const popped = await session.popItem();

    expect(popped).toEqual({
      type: 'message',
      role: 'assistant',
      content: [],
    });
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('clearSession is a no-op before a conversation is created', async () => {
    const createConversation = vi.fn();
    const deleteConversation = vi.fn();

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: createConversation,
          delete: deleteConversation,
        },
      } as any,
    });

    await session.clearSession();

    expect(createConversation).not.toHaveBeenCalled();
    expect(deleteConversation).not.toHaveBeenCalled();
    expect(session.sessionId).toBeUndefined();
  });

  it('shares one lazy conversation across concurrent getSessionId calls', async () => {
    let resolveCreate!: (value: { id: string }) => void;
    const createConversation = vi.fn(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveCreate = resolve;
        }),
    );

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: createConversation,
          delete: vi.fn(),
        },
      } as any,
    });

    const firstId = session.getSessionId();
    const secondId = session.getSessionId();

    await vi.waitFor(() => expect(createConversation).toHaveBeenCalledTimes(1));
    resolveCreate({ id: 'conv-shared' });

    await expect(Promise.all([firstId, secondId])).resolves.toEqual([
      'conv-shared',
      'conv-shared',
    ]);
    expect(createConversation).toHaveBeenCalledTimes(1);
    expect(session.sessionId).toBe('conv-shared');
  });

  it('retries lazy creation after a create failure', async () => {
    const createConversation = vi
      .fn()
      .mockRejectedValueOnce(new Error('Create failed'))
      .mockResolvedValueOnce({ id: 'conv-retry' });

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: createConversation,
          delete: vi.fn(),
        },
      } as any,
    });

    await expect(session.getSessionId()).rejects.toThrow('Create failed');
    expect(session.sessionId).toBeUndefined();

    await expect(session.getSessionId()).resolves.toBe('conv-retry');
    expect(createConversation).toHaveBeenCalledTimes(2);
    expect(session.sessionId).toBe('conv-retry');
  });

  it('retains and retries the same conversation ID after delete failure', async () => {
    const createConversation = vi.fn();
    const deleteConversation = vi
      .fn()
      .mockRejectedValueOnce(new Error('Delete failed'))
      .mockResolvedValueOnce({ deleted: true });

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: createConversation,
          delete: deleteConversation,
        },
      } as any,
      conversationId: 'conv-existing',
    });

    await expect(session.clearSession()).rejects.toThrow('Delete failed');
    expect(session.sessionId).toBe('conv-existing');

    await expect(session.clearSession()).resolves.toBeUndefined();
    expect(deleteConversation).toHaveBeenCalledTimes(2);
    expect(deleteConversation).toHaveBeenNthCalledWith(1, 'conv-existing');
    expect(deleteConversation).toHaveBeenNthCalledWith(2, 'conv-existing');
    expect(createConversation).not.toHaveBeenCalled();
    expect(session.sessionId).toBeUndefined();
  });

  it('creates a new conversation after a concurrent clear completes', async () => {
    let resolveDelete!: () => void;
    const deleteConversation = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const createConversation = vi.fn().mockResolvedValue({ id: 'conv-new' });

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: createConversation,
          delete: deleteConversation,
        },
      } as any,
      conversationId: 'conv-old',
    });

    const clear = session.clearSession();
    await vi.waitFor(() =>
      expect(deleteConversation).toHaveBeenCalledWith('conv-old'),
    );

    const getId = session.getSessionId();
    expect(createConversation).not.toHaveBeenCalled();

    resolveDelete();
    await expect(clear).resolves.toBeUndefined();
    await expect(getId).resolves.toBe('conv-new');
    expect(createConversation).toHaveBeenCalledTimes(1);
    expect(session.sessionId).toBe('conv-new');
  });

  it.each(['getItems', 'addItems', 'popItem'] as const)(
    'waits for an in-flight lazy %s operation before clearing',
    async (operationName) => {
      const createConversation = createDeferred<{ id: string }>();
      const itemOperation = createDeferred<void>();
      const itemOperationStarted = createDeferred<void>();
      const deleteConversation = vi.fn();
      const list = vi.fn(() => ({
        [Symbol.asyncIterator]() {
          return {
            async next() {
              itemOperationStarted.resolve(undefined);
              await itemOperation.promise;
              return { done: true, value: undefined };
            },
          };
        },
      }));
      const createItems = vi.fn(async () => {
        itemOperationStarted.resolve(undefined);
        await itemOperation.promise;
      });

      getInputItemsMock.mockReturnValue([
        { type: 'message', role: 'user', content: 'hello' },
      ] as any);

      const session = createSession({
        client: {
          conversations: {
            items: {
              list,
              create: createItems,
              delete: vi.fn(),
            },
            create: vi.fn(() => createConversation.promise),
            delete: deleteConversation,
          },
        } as any,
      });

      const operation =
        operationName === 'getItems'
          ? session.getItems()
          : operationName === 'addItems'
            ? session.addItems([
                { type: 'message', role: 'user', content: 'hello' },
              ] as any)
            : session.popItem();
      const clear = session.clearSession();

      createConversation.resolve({ id: 'conv-lazy' });
      await itemOperationStarted.promise;
      expect(deleteConversation).not.toHaveBeenCalled();

      itemOperation.resolve(undefined);
      await operation;
      await clear;

      expect(deleteConversation).toHaveBeenCalledOnce();
      expect(deleteConversation).toHaveBeenCalledWith('conv-lazy');
      expect(session.sessionId).toBeUndefined();
    },
  );

  it('releases a queued clear when an active item operation fails', async () => {
    const itemOperation = createDeferred<void>();
    const createItems = vi.fn(() => itemOperation.promise);
    const deleteConversation = vi.fn();

    getInputItemsMock.mockReturnValue([
      { type: 'message', role: 'user', content: 'hello' },
    ] as any);

    const session = createSession({
      client: {
        conversations: {
          items: {
            list: vi.fn(),
            create: createItems,
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: deleteConversation,
        },
      } as any,
      conversationId: 'conv-existing',
    });

    const addItems = session.addItems([
      { type: 'message', role: 'user', content: 'hello' },
    ] as any);
    const addItemsResult = expect(addItems).rejects.toThrow('Item failed');
    await vi.waitFor(() => expect(createItems).toHaveBeenCalledOnce());

    const clear = session.clearSession();
    expect(deleteConversation).not.toHaveBeenCalled();

    itemOperation.reject(new Error('Item failed'));
    await addItemsResult;
    await clear;

    expect(deleteConversation).toHaveBeenCalledWith('conv-existing');
    expect(session.sessionId).toBeUndefined();
  });

  it('treats input_* output arrays as raw items instead of response output arrays', async () => {
    const convertedItems = [
      {
        id: 'converted-raw-item',
        type: 'message',
        role: 'assistant',
        content: [],
      },
    ];

    convertToOutputItemMock.mockReturnValue(convertedItems as any);

    const items = [
      {
        type: 'response',
        id: 'resp-input-content',
        output: [
          {
            type: 'input_text',
            text: 'raw input payload',
          },
        ],
      },
    ];

    const list = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const item of items) {
          yield item as any;
        }
      },
    }));

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: vi.fn(),
            delete: vi.fn(),
          },
          create: vi.fn(),
          delete: vi.fn(),
        },
      } as any,
      conversationId: 'conv-123',
    });

    const result = await session.getItems();

    expect(convertToOutputItemMock).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'resp-input-content',
        output: [
          {
            type: 'input_text',
            text: 'raw input payload',
          },
        ],
      }),
    ]);
    expect(result).toEqual(convertedItems);
  });

  it('handles a conversation lifecycle across list, add, pop, and clear', async () => {
    convertToOutputItemMock.mockReturnValueOnce([
      {
        id: 'assistant-1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'hello' }],
      },
    ] as any);
    convertToOutputItemMock.mockReturnValueOnce([
      {
        id: 'assistant-2',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'newest' }],
      },
      {
        id: 'assistant-3',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'newest-2' }],
      },
    ] as any);
    getInputItemsMock.mockReturnValueOnce([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'follow-up' }],
      },
    ] as any);

    const list = vi.fn((_conversationId: string, options: any) => {
      if (options.order === 'asc') {
        return {
          async *[Symbol.asyncIterator]() {
            yield {
              id: 'user-1',
              type: 'message',
              role: 'user',
              content: [
                { type: 'input_text', text: 'hi' },
                { type: 'input_image', image_url: 'https://example.com/image' },
                { type: 'input_file', file_id: 'file_123', filename: 'a.txt' },
              ],
            } as any;
            yield {
              id: 'resp-1',
              type: 'message',
              role: 'assistant',
              content: [],
            } as any;
          },
        };
      }

      return {
        async *[Symbol.asyncIterator]() {
          yield {
            id: 'resp-2',
            type: 'message',
            role: 'assistant',
            content: [],
          } as any;
        },
      };
    });
    const createItems = vi.fn();
    const deleteItem = vi.fn();
    const createConversation = vi.fn().mockResolvedValue({ id: 'conv-new' });
    const deleteConversation = vi.fn();

    const session = createSession({
      client: {
        conversations: {
          items: {
            list,
            create: createItems,
            delete: deleteItem,
          },
          create: createConversation,
          delete: deleteConversation,
        },
      } as any,
    });

    const items = await session.getItems();

    expect(createConversation).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('conv-new', {
      include: ['computer_call_output.output.image_url'],
      order: 'asc',
    });
    expect(items).toEqual([
      {
        id: 'user-1',
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'hi' },
          { type: 'input_image', image: 'https://example.com/image' },
          { type: 'input_file', file: { id: 'file_123' }, filename: 'a.txt' },
        ],
      },
      {
        id: 'assistant-1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'hello' }],
      },
    ]);

    await session.addItems([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'follow-up' }],
      },
    ] as any);
    expect(getInputItemsMock).toHaveBeenCalled();
    expect(createItems).toHaveBeenCalledWith('conv-new', {
      items: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'follow-up' }],
        },
      ],
    });

    const popped = await session.popItem();
    expect(list).toHaveBeenCalledWith('conv-new', {
      limit: 1,
      include: ['computer_call_output.output.image_url'],
      order: 'desc',
    });
    expect(deleteItem).toHaveBeenCalledWith('assistant-3', {
      conversation_id: 'conv-new',
    });
    expect(popped?.id).toBe('assistant-3');

    await session.clearSession();
    expect(deleteConversation).toHaveBeenCalledWith('conv-new');
  });
});
