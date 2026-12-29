import { describe, expect, it, vi } from 'vitest';

import {
  MemorySession,
  UserError,
  type AgentInputItem,
  type Session,
} from '@openai/agents-core';

import {
  OpenAIConversationsSession,
  OpenAIResponsesCompactionSession,
} from '../src';
import { OPENAI_SESSION_API } from '../src/memory/openaiSessionApi';
import { assistantMessage, functionCall } from '@openai/agents-core/testing';

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

class PartiallyFailingReplacementSession extends MemorySession {
  addCalls = 0;
  clearCalls = 0;
  failureMessage = 'replacement failed';

  async addItems(items: AgentInputItem[]): Promise<void> {
    this.addCalls += 1;
    if (this.addCalls === 1) {
      await super.addItems(items.slice(0, 1));
      throw new Error(this.failureMessage);
    }
    await super.addItems(items);
  }

  async clearSession(): Promise<void> {
    this.clearCalls += 1;
    await super.clearSession();
  }
}

class FailingClearBeforeMutationSession extends MemorySession {
  addCalls = 0;
  clearCalls = 0;

  async addItems(items: AgentInputItem[]): Promise<void> {
    this.addCalls += 1;
    await super.addItems(items);
  }

  async clearSession(): Promise<void> {
    this.clearCalls += 1;
    throw new Error('clear failed');
  }
}

class FailingClearAfterMutationSession extends MemorySession {
  addCalls = 0;
  clearCalls = 0;
  popCalls = 0;

  async addItems(items: AgentInputItem[]): Promise<void> {
    this.addCalls += 1;
    await super.addItems(items);
  }

  async popItem(): Promise<AgentInputItem | undefined> {
    this.popCalls += 1;
    return super.popItem();
  }

  async clearSession(): Promise<void> {
    this.clearCalls += 1;
    await super.clearSession();
    throw new Error('clear failed');
  }
}

class FailingRestoreSession extends MemorySession {
  addCalls = 0;
  clearCalls = 0;

  async addItems(items: AgentInputItem[]): Promise<void> {
    this.addCalls += 1;
    if (this.addCalls === 1) {
      await super.addItems(items.slice(0, 1));
      throw new Error('replacement failed');
    }
    throw new Error('restore failed');
  }

  async clearSession(): Promise<void> {
    this.clearCalls += 1;
    await super.clearSession();
  }
}

class CommitThenRejectAppendSession extends MemorySession {
  failNextAppend = false;
  comparisonCalls = 0;

  override async addItems(items: AgentInputItem[]): Promise<void> {
    const shouldFail = this.failNextAppend;
    const persistedItems = shouldFail
      ? items.map(
          (item) =>
            ({
              ...item,
              providerData: {
                ...((item as any).providerData ?? {}),
                session_marker: 'assigned',
              },
            }) as AgentInputItem,
        )
      : items;
    await super.addItems(persistedItems);
    if (shouldFail) {
      this.failNextAppend = false;
      throw new Error('append acknowledgement lost');
    }
  }

  prepareHistoryItemsForPersistenceComparison(
    items: AgentInputItem[],
  ): AgentInputItem[] {
    this.comparisonCalls += 1;
    return items.map((item) => {
      const detached = structuredClone(item) as any;
      if (detached.providerData?.session_marker === 'assigned') {
        delete detached.providerData.session_marker;
        if (Object.keys(detached.providerData).length === 0) {
          delete detached.providerData;
        }
      }
      return detached as AgentInputItem;
    });
  }
}

class CommitThenRejectPopSession extends MemorySession {
  failNextPop = false;

  override async popItem(): Promise<AgentInputItem | undefined> {
    const popped = await super.popItem();
    if (this.failNextPop) {
      this.failNextPop = false;
      throw new Error('pop acknowledgement lost');
    }
    return popped;
  }
}

class CloningPopSessionWithRefreshFailure extends MemorySession {
  failNextHistoryRead = false;

  override async getItems(limit?: number): Promise<AgentInputItem[]> {
    if (this.failNextHistoryRead) {
      this.failNextHistoryRead = false;
      throw new Error('history refresh failed');
    }
    return structuredClone(await super.getItems(limit));
  }

  override async popItem(): Promise<AgentInputItem | undefined> {
    const popped = await super.popItem();
    if (popped) {
      this.failNextHistoryRead = true;
      return structuredClone(popped);
    }
    return popped;
  }
}

describe('OpenAIResponsesCompactionSession', () => {
  it('forgets response-chain state when the session is cleared', async () => {
    const compact = vi.fn();
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      model: 'gpt-4.1',
      shouldTriggerCompaction: () => false,
    });

    await expect(
      session.runCompaction({ responseId: 'resp_old', store: false }),
    ).resolves.toBeNull();
    await session.clearSession();

    await expect(
      session.runCompaction({
        force: true,
        compactionMode: 'previous_response_id',
      }),
    ).rejects.toThrow(/requires a responseId/);
    expect(compact).not.toHaveBeenCalled();

    compact.mockResolvedValueOnce({ output: [], usage: undefined });
    await session.runCompaction({
      responseId: 'resp_new',
      force: true,
    });
    expect(compact).toHaveBeenCalledWith({
      model: 'gpt-4.1',
      previous_response_id: 'resp_new',
    });
  });

  it('forgets response-chain state when session history is popped', async () => {
    const compact = vi.fn();
    const underlyingSession = new MemorySession({
      initialItems: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'old' }],
        },
      ] as AgentInputItem[],
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      shouldTriggerCompaction: () => false,
    });

    await session.runCompaction({ responseId: 'resp_old', store: true });
    await expect(session.popItem()).resolves.toBeDefined();

    await expect(
      session.runCompaction({
        force: true,
        compactionMode: 'previous_response_id',
      }),
    ).rejects.toThrow(/requires a responseId/);
    expect(compact).not.toHaveBeenCalled();

    compact.mockResolvedValueOnce({ output: [], usage: undefined });
    await session.runCompaction({ responseId: 'resp_new', force: true });
    expect(compact).toHaveBeenCalledWith({
      model: expect.any(String),
      previous_response_id: 'resp_new',
    });
  });

  it('invalidates response and history state when pop commits before rejecting', async () => {
    const first = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'first' }],
    } as AgentInputItem;
    const second = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'second' }],
    } as AgentInputItem;
    const underlyingSession = new CommitThenRejectPopSession({
      initialItems: [first, second],
    });
    const snapshots: AgentInputItem[][] = [];
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact: vi.fn() } } as any,
      underlyingSession,
      compactionMode: 'input',
      shouldTriggerCompaction: ({ sessionItems }) => {
        snapshots.push(sessionItems);
        return false;
      },
    });

    await session.runCompaction({ responseId: 'resp_old', store: true });
    underlyingSession.failNextPop = true;
    await expect(session.popItem()).rejects.toThrow('pop acknowledgement lost');
    await expect(underlyingSession.getItems()).resolves.toEqual([first]);

    await expect(
      session.runCompaction({ compactionMode: 'previous_response_id' }),
    ).rejects.toThrow(/requires a responseId/);
    await expect(
      session.runCompaction({ compactionMode: 'input' }),
    ).resolves.toBeNull();
    expect(snapshots).toEqual([[first, second], [first]]);
  });

  it('reloads persisted history after a successful pop when the first refresh fails', async () => {
    const first = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'first' }],
    } as AgentInputItem;
    const second = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'second' }],
    } as AgentInputItem;
    const underlyingSession = new CloningPopSessionWithRefreshFailure({
      initialItems: [first, second],
    });
    const compact = vi.fn().mockResolvedValue({ output: [], usage: undefined });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      compactionMode: 'input',
      shouldTriggerCompaction: () => false,
    });

    // Seed both wrapper caches with cloned values, then remove the newest item.
    await session.runCompaction({ compactionMode: 'input' });
    await expect(session.popItem()).resolves.toEqual(second);

    // The backing store fails the first history read after the committed pop.
    await expect(
      session.runCompaction({ force: true, compactionMode: 'input' }),
    ).rejects.toThrow('history refresh failed');
    expect(compact).not.toHaveBeenCalled();

    // A retry reloads authoritative persisted history and cannot reintroduce the pop.
    await session.runCompaction({ force: true, compactionMode: 'input' });
    expect(compact).toHaveBeenCalledTimes(1);
    const compactRequest = compact.mock.calls[0][0];
    expect(compactRequest.model).toEqual(expect.any(String));
    expect(compactRequest.input).toHaveLength(1);
    expect(compactRequest.input?.[0]).toMatchObject({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'first' }],
    });
    expect(JSON.stringify(compactRequest.input)).not.toContain('second');
  });

  it('keeps response-chain state when popItem is a no-op', async () => {
    const compact = vi.fn().mockResolvedValueOnce({
      output: [],
      usage: undefined,
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      shouldTriggerCompaction: () => false,
    });

    await session.runCompaction({ responseId: 'resp_old', store: true });
    await expect(session.popItem()).resolves.toBeUndefined();
    await session.runCompaction({
      force: true,
      compactionMode: 'previous_response_id',
    });

    expect(compact).toHaveBeenCalledWith({
      model: expect.any(String),
      previous_response_id: 'resp_old',
    });
  });

  it.each([
    'openai/gpt-4.1',
    'gateway/openai/o3',
    'openai/ft:gpt-4.1:org:proj:id',
  ])('forwards the full compaction model ID %s', async (model) => {
    const compact = vi.fn().mockResolvedValue({ output: [] });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      model,
    });

    await session.runCompaction({ compactionMode: 'input', force: true });
    expect(compact).toHaveBeenCalledExactlyOnceWith({ model, input: [] });
  });

  it.each(['yet-another-model', 'anthropic/claude-3', 'openai/'])(
    'rejects unsupported compaction model ID %s',
    (model) => {
      expect(() => {
        new OpenAIResponsesCompactionSession({
          client: {} as any,
          model,
        });
      }).toThrow(/Unsupported model/);
    },
  );

  it('rejects whitespace-only model names', () => {
    expect(() => {
      new OpenAIResponsesCompactionSession({
        client: {} as any,
        model: '   ',
      });
    }).toThrow(/Unsupported model/);
  });

  it('rejects conversations-backed sessions', () => {
    const underlyingSession = new MemorySession();
    Object.defineProperty(underlyingSession, OPENAI_SESSION_API, {
      value: 'conversations',
    });

    expect(() => {
      new OpenAIResponsesCompactionSession({
        client: {} as any,
        underlyingSession,
      });
    }).toThrow(UserError);
  });

  it('allows unknown gpt-* model names', () => {
    expect(() => {
      new OpenAIResponsesCompactionSession({
        client: {} as any,
        model: 'gpt-9999-super-new-model',
      });
    }).not.toThrow();
  });

  it('allows fine-tuned gpt-* model ids', () => {
    expect(() => {
      new OpenAIResponsesCompactionSession({
        client: {} as any,
        model: 'ft:gpt-4.1-nano-2025-04-14:org:proj:suffix',
      });
    }).not.toThrow();
  });

  it('allows o* model names', () => {
    expect(() => {
      new OpenAIResponsesCompactionSession({
        client: {} as any,
        model: 'o1-pro',
      });
    }).not.toThrow();
  });

  it('delegates session identity and keeps cached candidates in sync', async () => {
    const assistantItem = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'first answer' }],
    } as AgentInputItem;
    const followUpItem = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'follow-up answer' }],
    } as AgentInputItem;
    const underlyingSession = new MemorySession({
      sessionId: 'compaction-session',
      initialItems: [
        {
          type: 'message',
          role: 'user',
          content: 'hello',
        },
        assistantItem,
      ] as AgentInputItem[],
    });
    const candidateSnapshots: AgentInputItem[][] = [];
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact: vi.fn() } } as any,
      underlyingSession,
      shouldTriggerCompaction: ({ compactionCandidateItems }) => {
        candidateSnapshots.push(compactionCandidateItems);
        return false;
      },
    });

    await expect(session.getSessionId()).resolves.toBe('compaction-session');
    await expect(session.getItems(1)).resolves.toEqual([assistantItem]);
    await session.addItems([]);
    await expect(session.runCompaction({ responseId: 'resp_1' })).resolves.toBe(
      null,
    );

    await session.addItems([followUpItem]);
    await expect(session.popItem()).resolves.toEqual(followUpItem);
    await expect(session.runCompaction()).resolves.toBe(null);

    await session.clearSession();
    await expect(session.popItem()).resolves.toBeUndefined();
    await expect(session.runCompaction()).resolves.toBe(null);

    expect(candidateSnapshots).toEqual([[assistantItem], [assistantItem], []]);
    await expect(session.getItems()).resolves.toEqual([]);
  });

  it.each(['while queued', 'after append'] as const)(
    'compacts the original message if the caller edits it %s',
    async (timing) => {
      const compact = vi.fn().mockResolvedValue({ output: [] });
      const session = new OpenAIResponsesCompactionSession({
        client: { responses: { compact } } as any,
        compactionMode: 'input',
        shouldTriggerCompaction: () => false,
      });
      await session.runCompaction();
      const content = [{ type: 'input_text' as const, text: 'original' }];
      const items: AgentInputItem[] = [
        { type: 'message', role: 'user', content },
      ];
      const append = session.addItems(items);
      if (timing === 'after append') await append;
      content[0].text = 'edited';
      items.length = 0;
      await append;

      const stored = await session.getItems();
      expect(stored).toMatchObject([{ content: [{ text: 'original' }] }]);
      await session.runCompaction({ force: true });
      expect(compact.mock.calls[0][0].input).toMatchObject([
        { content: [{ text: 'original' }] },
      ]);
    },
  );

  it('preserves opaque provider metadata through a custom JSON session', async () => {
    class Key {
      constructor(readonly value: string) {}
      toJSON() {
        return this.value;
      }
    }
    const url = new URL('https://example.test/record');
    const key = new Key('key-42');
    const jsonHook = { toJSON: () => 'note-42' };
    const hiddenHook = Object.defineProperty({ value: 'hidden-42' }, 'toJSON', {
      value() {
        return this.value;
      },
    });
    const jsonList = Object.defineProperty(['entry'], 'toJSON', {
      value() {
        return { values: [...this] };
      },
    });
    const date = new Date('2026-01-01T00:00:00.000Z');
    const map = new Map([['key', 'value']]);
    let stored: AgentInputItem[] = [];
    let received: AgentInputItem[] = [];
    const underlyingSession: Session = {
      getSessionId: async () => 'custom-json',
      getItems: async () => JSON.parse(JSON.stringify(stored)),
      addItems: async (items) => {
        received = items;
        stored.push(...JSON.parse(JSON.stringify(items)));
      },
      popItem: async () => stored.pop(),
      clearSession: async () => {
        stored = [];
      },
    };
    const session = new OpenAIResponsesCompactionSession({
      underlyingSession,
      client: { responses: { compact: vi.fn() } } as any,
    });
    const metadata = { url, key, jsonHook, hiddenHook, jsonList, date, map };
    await session.addItems([
      {
        type: 'message',
        role: 'user',
        content: 'hello',
        providerData: metadata,
      },
    ]);
    const receivedMetadata = received[0].providerData!;
    expect(receivedMetadata).not.toBe(metadata);
    expect(receivedMetadata.url).toBe(url);
    expect(receivedMetadata.key).toBe(key);
    expect(receivedMetadata.jsonHook.toJSON).toBe(jsonHook.toJSON);
    expect(receivedMetadata.hiddenHook).not.toBe(hiddenHook);
    expect(
      Object.getOwnPropertyDescriptor(receivedMetadata.hiddenHook, 'toJSON')
        ?.enumerable,
    ).toBe(false);
    expect(receivedMetadata.jsonList).not.toBe(jsonList);
    expect(receivedMetadata.jsonList.toJSON()).toEqual({ values: ['entry'] });
    jsonList.push('edited');
    expect(receivedMetadata.jsonList.toJSON()).toEqual({ values: ['entry'] });
    hiddenHook.value = 'edited';
    expect(receivedMetadata.hiddenHook.toJSON()).toBe('hidden-42');
    expect(receivedMetadata.date).toBe(date);
    expect(receivedMetadata.map).toBe(map);
    expect((await session.getItems())[0].providerData).toEqual({
      url: 'https://example.test/record',
      key: 'key-42',
      jsonHook: 'note-42',
      hiddenHook: 'hidden-42',
      jsonList: { values: ['entry'] },
      date: '2026-01-01T00:00:00.000Z',
      map: {},
    });
  });

  it('detaches binary metadata while preserving shared view backing buffers', async () => {
    let received: AgentInputItem[] = [];
    const underlyingSession: Session = {
      getSessionId: async () => 'binary',
      getItems: async () => received,
      addItems: async (items) => {
        received = items;
      },
      popItem: async () => received.pop(),
      clearSession: async () => {
        received = [];
      },
    };
    const session = new OpenAIResponsesCompactionSession({
      underlyingSession,
      client: { responses: { compact: vi.fn() } } as any,
    });
    const buffer = new SharedArrayBuffer(4);
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer, 1, 2);
    bytes.set([1, 2, 3, 4]);
    Object.defineProperty(bytes, 'toJSON', {
      value() {
        return Array.from(this);
      },
    });
    Object.defineProperty(view, 'toJSON', {
      value() {
        return this.getUint8(0);
      },
    });
    Object.defineProperty(buffer, 'toJSON', {
      value() {
        return this.byteLength;
      },
    });
    const append = session.addItems([
      {
        type: 'message',
        role: 'user',
        content: 'hello',
        providerData: { bytes, view, buffer },
      },
    ]);
    bytes.fill(9);
    await append;
    const metadata = received[0].providerData!;
    expect(Array.from(metadata.bytes)).toEqual([1, 2, 3, 4]);
    expect(metadata.view.getUint8(0)).toBe(2);
    expect(metadata.bytes.buffer).toBe(metadata.view.buffer);
    expect(metadata.bytes.buffer).not.toBe(buffer);
    expect(metadata.bytes.buffer).toBe(metadata.buffer);
    expect(JSON.parse(JSON.stringify(metadata))).toEqual({
      bytes: [1, 2, 3, 4],
      view: 2,
      buffer: 4,
    });
  });

  it('reloads cached input history after an underlying append commits and rejects', async () => {
    const initialItem = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'initial answer' }],
    } as AgentInputItem;
    const committedItem = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'committed answer' }],
    } as AgentInputItem;
    const committedStoredItem = {
      ...committedItem,
      providerData: { session_marker: 'assigned' },
    } as AgentInputItem;
    const underlyingSession = new CommitThenRejectAppendSession({
      initialItems: [initialItem],
    });
    const snapshots: AgentInputItem[][] = [];
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact: vi.fn() } } as any,
      underlyingSession,
      compactionMode: 'input',
      shouldTriggerCompaction: ({ sessionItems }) => {
        snapshots.push(sessionItems);
        return false;
      },
    });

    await session.runCompaction();
    underlyingSession.failNextAppend = true;
    await expect(session.addItems([committedItem])).rejects.toThrow(
      'append acknowledgement lost',
    );
    await session.runCompaction({ compactionMode: 'input' });

    expect(snapshots).toEqual([
      [initialItem],
      [initialItem, committedStoredItem],
    ]);
    expect(
      session.prepareHistoryItemsForPersistenceComparison([
        committedStoredItem,
      ]),
    ).toEqual([committedItem]);
    expect(underlyingSession.comparisonCalls).toBe(1);
  });

  it('uses the default compaction threshold for candidate items', async () => {
    const compact = vi.fn().mockResolvedValue({
      output: [],
      usage: {
        input_tokens: 10,
        output_tokens: 1,
        total_tokens: 11,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      compactionMode: 'input',
    });
    await session.addItems(
      Array.from({ length: 10 }, (_, index) => ({
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: `answer ${index}` }],
      })) as AgentInputItem[],
    );

    await expect(session.runCompaction()).resolves.not.toBeNull();
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it('skips compaction when the decision hook declines', async () => {
    const compact = vi.fn();
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      shouldTriggerCompaction: () => false,
    });

    await session.addItems([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'hello' }],
      },
    ]);

    await session.runCompaction({ responseId: 'resp_1' });
    expect(compact).not.toHaveBeenCalled();
  });

  it('compacts using input mode without a response id', async () => {
    const compact = vi.fn().mockResolvedValue({
      output: [],
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      compactionMode: 'input',
    });

    await session.addItems([
      {
        type: 'message',
        role: 'user',
        content: 'hello',
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'world' }],
      },
    ] as any);

    await session.runCompaction({ force: true });

    expect(compact).toHaveBeenCalledTimes(1);
    const [request] = compact.mock.calls[0] ?? [];
    expect(request).toMatchObject({ model: 'gpt-6-luna' });
    expect(request.previous_response_id).toBeUndefined();
    expect(request.input).toHaveLength(2);
    expect(request.input[0]).toMatchObject({
      role: 'user',
      content: 'hello',
    });
    expect(request.input[1]).toMatchObject({
      type: 'message',
      role: 'assistant',
    });
  });

  it('defaults to auto compaction and uses input without a response id', async () => {
    const compact = vi.fn().mockResolvedValue({
      output: [],
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
    });

    await session.addItems([
      {
        type: 'message',
        role: 'user',
        content: 'hello',
      },
    ] as any);

    await session.runCompaction({ force: true });

    expect(compact).toHaveBeenCalledTimes(1);
    const [request] = compact.mock.calls[0] ?? [];
    expect(request.previous_response_id).toBeUndefined();
    expect(request.input).toHaveLength(1);
  });

  it('auto mode uses input when store is false', async () => {
    const compact = vi.fn().mockResolvedValue({
      output: [],
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      compactionMode: 'auto',
    });

    await session.addItems([
      {
        type: 'message',
        role: 'user',
        content: 'hello',
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'world' }],
      },
    ] as any);

    await session.runCompaction({
      responseId: 'resp_auto',
      store: false,
      force: true,
    });

    expect(compact).toHaveBeenCalledTimes(1);
    const [request] = compact.mock.calls[0] ?? [];
    expect(request).toMatchObject({ model: 'gpt-6-luna' });
    expect(request.previous_response_id).toBeUndefined();
    expect(request.input).toHaveLength(2);
  });

  it('auto mode remembers store settings when store is omitted', async () => {
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted output' }],
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      compactionMode: 'auto',
    });

    await session.addItems([
      {
        type: 'message',
        role: 'user',
        content: 'hello',
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'world' }],
      },
    ] as any);

    await session.runCompaction({
      responseId: 'resp_auto',
      store: false,
      force: true,
    });
    await session.runCompaction({ force: true });

    expect(compact).toHaveBeenCalledTimes(2);
    const [firstRequest] = compact.mock.calls[0] ?? [];
    const [secondRequest] = compact.mock.calls[1] ?? [];
    expect(firstRequest.previous_response_id).toBeUndefined();
    expect(secondRequest.previous_response_id).toBeUndefined();
    expect(secondRequest.input).toHaveLength(1);
  });

  it('allows custom compaction decisions using the stored history', async () => {
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted output' }],
        },
      ],
      usage: {
        input_tokens: 7,
        output_tokens: 11,
      },
    });
    const underlyingSession = new MemorySession();
    const decisionHistoryLengths: number[] = [];
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      shouldTriggerCompaction: async ({ compactionCandidateItems }) => {
        decisionHistoryLengths.push(compactionCandidateItems.length);
        const estimatedTokens = compactionCandidateItems.reduce(
          (total, item) => total + JSON.stringify(item).length,
          0,
        );
        return estimatedTokens > 40;
      },
    });

    await session.addItems([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'This reply is intentionally long to trigger compaction.',
          },
        ],
      },
    ]);

    await session.runCompaction({ responseId: 'resp_2' });

    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact).toHaveBeenCalledWith({
      previous_response_id: 'resp_2',
      model: 'gpt-6-luna',
    });
    expect(decisionHistoryLengths).toEqual([1]);

    const storedItems = await session.getItems();
    expect(storedItems).toEqual([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'compacted output' }],
      },
    ]);

    const compactionResult = await session.runCompaction({
      responseId: 'resp_2',
      force: true,
    });
    expect(compactionResult?.usage).toMatchObject({
      inputTokens: 7,
      outputTokens: 11,
      totalTokens: 18,
      endpoint: 'responses.compact',
    });
  });

  it('provides compaction candidates to the decision hook', async () => {
    const compact = vi.fn();
    const receivedCandidates: unknown[][] = [];
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      shouldTriggerCompaction: async ({ compactionCandidateItems }) => {
        receivedCandidates.push(compactionCandidateItems);
        return false;
      },
    });

    const userItem = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'hello' }],
    };
    const assistantItem = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'world' }],
    };

    await session.addItems([userItem, assistantItem] as any);
    await session.runCompaction({ responseId: 'resp_3' });

    expect(receivedCandidates).toEqual([[assistantItem]]);
    expect(compact).not.toHaveBeenCalled();
  });

  it('keeps the stored response id across an empty append', async () => {
    const compact = vi.fn().mockResolvedValue({ output: [] });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      shouldTriggerCompaction: () => false,
    });

    await session.runCompaction({ responseId: 'resp_old' });
    await session.addItems([]);
    await session.runCompaction({ force: true });

    expect(compact).toHaveBeenCalledWith({
      model: expect.any(String),
      previous_response_id: 'resp_old',
    });
  });

  it.each([false, true])(
    'requires a fresh response id after an append (lost acknowledgement=%s)',
    async (failNextAppend) => {
      const compact = vi.fn().mockResolvedValue({ output: [] });
      const underlyingSession = new CommitThenRejectAppendSession();
      const session = new OpenAIResponsesCompactionSession({
        client: { responses: { compact } } as any,
        underlyingSession,
        compactionMode: 'previous_response_id',
        shouldTriggerCompaction: () => false,
      });

      await session.runCompaction({ responseId: 'resp_old' });
      underlyingSession.failNextAppend = failNextAppend;
      const append = session.addItems([
        { type: 'message', role: 'user', content: 'new note' },
      ]);
      if (failNextAppend) {
        await expect(append).rejects.toThrow('append acknowledgement lost');
      } else {
        await append;
      }

      await expect(
        session.runCompaction({ force: true }),
      ).rejects.toBeInstanceOf(UserError);
      expect(compact).not.toHaveBeenCalled();
      expect(await session.getItems()).toMatchObject([{ content: 'new note' }]);

      await session.runCompaction({ force: true, responseId: 'resp_new' });
      expect(compact).toHaveBeenCalledWith({
        model: expect.any(String),
        previous_response_id: 'resp_new',
      });
    },
  );

  it('compacts the replaced history and its follow-up together', async () => {
    const compact = vi
      .fn()
      .mockResolvedValueOnce({
        output: [
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'compacted output' }],
          },
        ],
        usage: {
          input_tokens: 2,
          output_tokens: 3,
          total_tokens: 5,
        },
      })
      .mockResolvedValueOnce({
        output: [
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'second pass' }],
          },
        ],
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
        },
      });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
    });

    await session.addItems([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'first output' }],
      },
    ] as any);

    await session.runCompaction({ responseId: 'resp_store', force: true });

    expect(compact).toHaveBeenCalledWith({
      previous_response_id: 'resp_store',
      model: 'gpt-6-luna',
    });
    expect(await session.getItems()).toEqual([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'compacted output' }],
      },
    ]);

    await session.addItems([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'follow up' }],
      },
    ] as any);

    await session.runCompaction({ force: true });

    expect(compact).toHaveBeenCalledTimes(2);
    const request = compact.mock.calls[1][0];
    expect(request).not.toHaveProperty('previous_response_id');
    expect(request.input).toMatchObject([
      { role: 'assistant', content: [{ text: 'compacted output' }] },
      { role: 'assistant', content: [{ text: 'follow up' }] },
    ]);
    expect(await session.getItems()).toEqual([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'second pass' }],
      },
    ]);
  });

  it('restores history before a newer wrapper addItems mutation', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const history = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'original' }],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'original reply' }],
      },
    ] as AgentInputItem[];
    const newerItem = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'newer reply' }],
    } as AgentInputItem;

    class GatedRollbackSession extends MemorySession {
      addCalls = 0;
      clearCalls = 0;
      readonly restoreClearStarted = createDeferred();
      readonly allowRestoreClear = createDeferred();

      async addItems(items: AgentInputItem[]): Promise<void> {
        this.addCalls += 1;
        if (this.addCalls === 1) {
          await super.addItems(items.slice(0, 1));
          throw new Error('replacement failed');
        }
        await super.addItems(items);
      }

      async clearSession(): Promise<void> {
        this.clearCalls += 1;
        if (this.clearCalls === 2) {
          this.restoreClearStarted.resolve();
          await this.allowRestoreClear.promise;
        }
        await super.clearSession();
      }
    }

    const underlyingSession = new GatedRollbackSession({
      initialItems: history,
    });
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted' }],
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
      },
    });
    const decisionSnapshots: Array<{
      compactionCandidateItems: AgentInputItem[];
      sessionItems: AgentInputItem[];
    }> = [];
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      compactionMode: 'input',
      shouldTriggerCompaction: ({ compactionCandidateItems, sessionItems }) => {
        decisionSnapshots.push({ compactionCandidateItems, sessionItems });
        return false;
      },
    });

    try {
      const compaction = session.runCompaction({ force: true });
      await underlyingSession.restoreClearStarted.promise;

      const newerWrite = session.addItems([newerItem]);
      expect(underlyingSession.addCalls).toBe(1);

      underlyingSession.allowRestoreClear.resolve();

      await expect(compaction).rejects.toThrow('replacement failed');
      await newerWrite;

      const expectedItems = [...history, newerItem];
      await expect(underlyingSession.getItems()).resolves.toEqual(
        expectedItems,
      );
      expect(underlyingSession.clearCalls).toBe(2);
      expect(underlyingSession.addCalls).toBe(3);

      await expect(session.runCompaction()).resolves.toBeNull();
      expect(decisionSnapshots).toEqual([
        {
          compactionCandidateItems: [history[1], newerItem],
          sessionItems: expectedItems,
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['addItems', 'popItem', 'clearSession'] as const)(
    'orders a concurrent wrapper %s mutation after an in-flight compaction request',
    async (operationName) => {
      const compactedItem = {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'compacted' }],
      } as AgentInputItem;
      const newerItem = {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'newer reply' }],
      } as AgentInputItem;

      class CountingSession extends MemorySession {
        addCalls = 0;
        clearCalls = 0;
        popCalls = 0;

        async addItems(items: AgentInputItem[]): Promise<void> {
          this.addCalls += 1;
          await super.addItems(items);
        }

        async clearSession(): Promise<void> {
          this.clearCalls += 1;
          await super.clearSession();
        }

        async popItem(): Promise<AgentInputItem | undefined> {
          this.popCalls += 1;
          return super.popItem();
        }
      }

      const underlyingSession = new CountingSession({
        initialItems: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'original' }],
          },
        ] as AgentInputItem[],
      });
      const compactRequestStarted = createDeferred();
      const allowCompactResponse = createDeferred();
      const compact = vi.fn(async () => {
        compactRequestStarted.resolve();
        await allowCompactResponse.promise;
        return {
          output: [compactedItem],
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            total_tokens: 2,
          },
        };
      });
      const decisionSnapshots: Array<{
        compactionCandidateItems: AgentInputItem[];
        sessionItems: AgentInputItem[];
      }> = [];
      const session = new OpenAIResponsesCompactionSession({
        client: { responses: { compact } } as any,
        underlyingSession,
        compactionMode: 'input',
        shouldTriggerCompaction: ({
          compactionCandidateItems,
          sessionItems,
        }) => {
          decisionSnapshots.push({ compactionCandidateItems, sessionItems });
          return false;
        },
      });

      const compaction = session.runCompaction({ force: true });
      await compactRequestStarted.promise;
      const callsBeforeMutation = {
        addCalls: underlyingSession.addCalls,
        clearCalls: underlyingSession.clearCalls,
        popCalls: underlyingSession.popCalls,
      };

      const mutation =
        operationName === 'addItems'
          ? session.addItems([newerItem])
          : operationName === 'popItem'
            ? session.popItem()
            : session.clearSession();

      expect({
        addCalls: underlyingSession.addCalls,
        clearCalls: underlyingSession.clearCalls,
        popCalls: underlyingSession.popCalls,
      }).toEqual(callsBeforeMutation);

      allowCompactResponse.resolve();
      await compaction;
      const mutationResult = await mutation;

      const expectedItems =
        operationName === 'addItems' ? [compactedItem, newerItem] : [];
      await expect(underlyingSession.getItems()).resolves.toEqual(
        expectedItems,
      );
      if (operationName === 'popItem') {
        expect(mutationResult).toEqual(compactedItem);
      }

      await expect(session.runCompaction()).resolves.toBeNull();
      expect(decisionSnapshots).toEqual([
        {
          compactionCandidateItems: expectedItems,
          sessionItems: expectedItems,
        },
      ]);
    },
  );

  it('restores history when replacement addItems fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const history = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'original' }],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'private records' }],
      },
    ] as AgentInputItem[];
    const underlyingSession = new PartiallyFailingReplacementSession({
      initialItems: history,
    });
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted one' }],
        },
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted two' }],
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      compactionMode: 'input',
    });

    try {
      await expect(
        session.runCompaction({ force: true, compactionMode: 'input' }),
      ).rejects.toThrow('replacement failed');

      expect(await underlyingSession.getItems()).toEqual(history);
      expect(underlyingSession.clearCalls).toBe(2);
      expect(underlyingSession.addCalls).toBe(2);
      expect(warn).toHaveBeenCalledWith(
        'Restored previous session history after compaction replacement failed.',
        'object',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('redacts replacement errors while restoring the previous session history', async () => {
    const original = process.env.OPENAI_AGENTS_DONT_LOG_MODEL_DATA;
    process.env.OPENAI_AGENTS_DONT_LOG_MODEL_DATA = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const secret = 'SECRET_COMPACTION_REPLACEMENT_123';
    const history = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: secret }],
      },
    ] as AgentInputItem[];
    const underlyingSession = new PartiallyFailingReplacementSession({
      initialItems: history,
    });
    underlyingSession.failureMessage = secret;
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted' }],
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      compactionMode: 'input',
    });

    try {
      await expect(
        session.runCompaction({ force: true, compactionMode: 'input' }),
      ).rejects.toThrow(secret);
      expect(await underlyingSession.getItems()).toEqual(history);
      expect(warn).toHaveBeenCalledWith(
        'Restored previous session history after compaction replacement failed.',
        'object',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    } finally {
      warn.mockRestore();
      if (typeof original === 'undefined') {
        delete process.env.OPENAI_AGENTS_DONT_LOG_MODEL_DATA;
      } else {
        process.env.OPENAI_AGENTS_DONT_LOG_MODEL_DATA = original;
      }
    }
  });

  it('does not restore when clearSession fails without mutation', async () => {
    const history = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'original' }],
      },
    ] as AgentInputItem[];
    const underlyingSession = new FailingClearBeforeMutationSession({
      initialItems: history,
    });
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted' }],
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      compactionMode: 'input',
    });

    await expect(
      session.runCompaction({ force: true, compactionMode: 'input' }),
    ).rejects.toThrow('clear failed');

    expect(await underlyingSession.getItems()).toEqual(history);
    expect(underlyingSession.clearCalls).toBe(1);
    expect(underlyingSession.addCalls).toBe(0);

    const newerItem = {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'newer reply' }],
    } as AgentInputItem;
    await session.addItems([newerItem]);
    await expect(underlyingSession.getItems()).resolves.toEqual([
      ...history,
      newerItem,
    ]);
  });

  it('restores history when clearSession fails after mutation', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const history = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'original' }],
      },
    ] as AgentInputItem[];
    const underlyingSession = new FailingClearAfterMutationSession({
      initialItems: history,
    });
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted' }],
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      compactionMode: 'input',
    });

    try {
      await expect(
        session.runCompaction({ force: true, compactionMode: 'input' }),
      ).rejects.toThrow('clear failed');

      expect(await underlyingSession.getItems()).toEqual(history);
      expect(underlyingSession.clearCalls).toBe(1);
      expect(underlyingSession.addCalls).toBe(1);
      expect(underlyingSession.popCalls).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        'Restored previous session history after compaction replacement failed.',
        'object',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('clears partial history before restoring after clearSession fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const history = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'survived clear' }],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'removed by partial clear' }],
      },
    ] as AgentInputItem[];

    class PartiallyFailingClearSession extends MemorySession {
      addCalls = 0;
      clearCalls = 0;
      popCalls = 0;

      async addItems(items: AgentInputItem[]): Promise<void> {
        this.addCalls += 1;
        await super.addItems(items);
      }

      async popItem(): Promise<AgentInputItem | undefined> {
        this.popCalls += 1;
        return super.popItem();
      }

      async clearSession(): Promise<void> {
        this.clearCalls += 1;
        await super.popItem();
        throw new Error('clear failed');
      }
    }

    const underlyingSession = new PartiallyFailingClearSession({
      initialItems: history,
    });
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted' }],
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      compactionMode: 'input',
    });

    try {
      await expect(
        session.runCompaction({ force: true, compactionMode: 'input' }),
      ).rejects.toThrow('clear failed');

      expect(await underlyingSession.getItems()).toEqual(history);
      expect(underlyingSession.clearCalls).toBe(1);
      expect(underlyingSession.popCalls).toBe(1);
      expect(underlyingSession.addCalls).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        'Restored previous session history after compaction replacement failed.',
        'object',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('reraises replacement errors when restore fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const history = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'original' }],
      },
    ] as AgentInputItem[];
    const underlyingSession = new FailingRestoreSession({
      initialItems: history,
    });
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted one' }],
        },
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'compacted two' }],
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession,
      compactionMode: 'input',
    });

    try {
      await expect(
        session.runCompaction({ force: true, compactionMode: 'input' }),
      ).rejects.toThrow('replacement failed');
      expect(warn).toHaveBeenCalledWith(
        'Failed to restore session history after compaction replacement failed.',
        'object',
      );
      expect(underlyingSession.clearCalls).toBe(2);
      expect(underlyingSession.addCalls).toBe(2);

      await session.clearSession();
      await expect(underlyingSession.getItems()).resolves.toEqual([]);
      expect(underlyingSession.clearCalls).toBe(3);
    } finally {
      warn.mockRestore();
    }
  });

  it('normalizes compacted user image messages before reusing them as input', async () => {
    const dataUrl = 'data:image/jpeg;base64,abc123';
    const compact = vi
      .fn()
      .mockResolvedValueOnce({
        output: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'analyse these images' },
              {
                type: 'input_image',
                detail: 'auto',
                file_id: null,
                image_url: dataUrl,
              },
            ],
          },
        ],
        usage: {
          input_tokens: 2,
          output_tokens: 1,
          total_tokens: 3,
        },
      })
      .mockResolvedValueOnce({
        output: [],
        usage: {
          input_tokens: 1,
          output_tokens: 0,
          total_tokens: 1,
        },
      });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      compactionMode: 'input',
    });

    await session.addItems([
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'analyse these images' },
          {
            type: 'input_image',
            image: dataUrl,
          },
        ],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'how can I help?' }],
      },
    ] as any);

    await session.runCompaction({ force: true, compactionMode: 'input' });

    expect(await session.getItems()).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'analyse these images' },
          {
            type: 'input_image',
            image: dataUrl,
            detail: 'auto',
          },
        ],
      },
    ]);

    await session.runCompaction({ force: true, compactionMode: 'input' });

    const [secondRequest] = compact.mock.calls[1] ?? [];
    expect(secondRequest.input).toHaveLength(1);
    expect(secondRequest.input[0]).toMatchObject({
      role: 'user',
      content: [
        { type: 'input_text', text: 'analyse these images' },
        {
          type: 'input_image',
          image_url: dataUrl,
          detail: 'auto',
        },
      ],
    });
    expect(secondRequest.input[0].content[1].file_id).toBeUndefined();
  });

  it('normalizes compacted user file_data messages before reusing them as input', async () => {
    const base64 = Buffer.from('inline-file').toString('base64');
    const compact = vi
      .fn()
      .mockResolvedValueOnce({
        output: [
          {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_file',
                file_data: base64,
                filename: 'notes.txt',
              },
            ],
          },
        ],
        usage: {
          input_tokens: 2,
          output_tokens: 1,
          total_tokens: 3,
        },
      })
      .mockResolvedValueOnce({
        output: [],
        usage: {
          input_tokens: 1,
          output_tokens: 0,
          total_tokens: 1,
        },
      });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      compactionMode: 'input',
    });

    await session.addItems([
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_file',
            file: base64,
            filename: 'notes.txt',
          },
        ],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'ready' }],
      },
    ] as any);

    await session.runCompaction({ force: true, compactionMode: 'input' });

    expect(await session.getItems()).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_file',
            file: base64,
            filename: 'notes.txt',
          },
        ],
      },
    ]);

    await session.runCompaction({ force: true, compactionMode: 'input' });

    const [secondRequest] = compact.mock.calls[1] ?? [];
    expect(secondRequest.input).toHaveLength(1);
    expect(secondRequest.input[0]).toMatchObject({
      role: 'user',
      content: [
        {
          type: 'input_file',
          file_data: base64,
          filename: 'notes.txt',
        },
      ],
    });
    expect(secondRequest.input[0].content[0].file_id).toBeUndefined();
    expect(secondRequest.input[0].content[0].file_url).toBeUndefined();
  });

  it('normalizes compacted image and file references', async () => {
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_image',
              file_id: 'file_image',
              image_url: null,
              detail: null,
            },
            {
              type: 'input_file',
              file_url: 'https://example.com/notes.txt',
              filename: 'notes.txt',
            },
            {
              type: 'input_file',
              file_id: 'file_document',
              filename: 'document.pdf',
            },
          ],
        },
      ],
      usage: {
        input_tokens: 3,
        output_tokens: 1,
        total_tokens: 4,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      compactionMode: 'input',
    });
    await session.addItems([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'ready' }],
      },
    ] as AgentInputItem[]);

    await session.runCompaction({ force: true });

    await expect(session.getItems()).resolves.toEqual([
      {
        id: undefined,
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_image',
            image: { id: 'file_image' },
          },
          {
            type: 'input_file',
            file: 'https://example.com/notes.txt',
            filename: 'notes.txt',
          },
          {
            type: 'input_file',
            file: { id: 'file_document' },
            filename: 'document.pdf',
          },
        ],
      },
    ]);
  });

  it.each([
    [
      { type: 'input_file' },
      'Compaction input_file item missing file_data, file_url, or file_id.',
    ],
    [
      { type: 'input_audio', audio: 'abc123' },
      'Unsupported compaction message content type:',
    ],
  ])(
    'preserves history when compacted content cannot be normalized',
    async (content, error) => {
      const history = [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'original' }],
        },
      ] as AgentInputItem[];
      const compact = vi.fn().mockResolvedValue({
        output: [
          {
            type: 'message',
            role: 'user',
            content: [content],
          },
        ],
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
        },
      });
      const session = new OpenAIResponsesCompactionSession({
        client: { responses: { compact } } as any,
        underlyingSession: new MemorySession({ initialItems: history }),
        compactionMode: 'input',
      });

      await expect(session.runCompaction({ force: true })).rejects.toThrow(
        error,
      );
      await expect(session.getItems()).resolves.toEqual(history);
    },
  );

  it('preserves existing history when compacted output normalization fails', async () => {
    const history = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'world' }],
      },
    ] as const;
    const compact = vi.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', detail: 'auto' }],
        },
      ],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
      },
    });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      compactionMode: 'input',
    });

    await session.addItems([...history] as any);

    await expect(
      session.runCompaction({ force: true, compactionMode: 'input' }),
    ).rejects.toThrow(
      'Compaction input_image item missing image_url or file_id.',
    );

    expect(await session.getItems()).toEqual(history);
  });

  it('throws when runCompaction is called without a responseId in previous_response_id mode', async () => {
    const compact = vi.fn();
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      compactionMode: 'previous_response_id',
    });

    await expect(session.runCompaction({} as any)).rejects.toBeInstanceOf(
      UserError,
    );
  });
});

describe('OpenAIResponsesCompactionSession rollback item budget', () => {
  // An omitted limit models an ordinary backend retrieval default, not complete history.
  class WindowedSession extends MemorySession {
    window = 1;

    override getItems(limit = this.window) {
      return super.getItems(limit);
    }
  }

  const history: AgentInputItem[] = [
    { type: 'message', role: 'user', content: 'first' },
    { type: 'message', role: 'user', content: 'second' },
  ];
  const output = [
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'summary' }],
    },
  ];

  it.each([undefined, 4])(
    'waits for every parallel call outside the decision window (budget %s)',
    async (maxRollbackItems) => {
      const result = (callId: string): AgentInputItem => ({
        type: 'function_call_result',
        name: 'lookup',
        callId,
        status: 'completed',
        output: 'found',
      });
      const items = [
        functionCall('lookup', '{}', { callId: 'pending' }),
        functionCall('lookup', '{}', { callId: 'done' }),
        result('done'),
      ];
      const underlyingSession = new WindowedSession({ initialItems: items });
      const compact = vi.fn().mockResolvedValue({ output });
      const decision = vi.fn(() => true);
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession,
        maxRollbackItems,
        shouldTriggerCompaction: decision,
        client: { responses: { compact } } as any,
      });

      await expect(
        session.runCompaction({ responseId: 'resp_pending' }),
      ).resolves.toBeNull();
      expect(decision).toHaveBeenCalledWith(
        expect.objectContaining({ sessionItems: [result('done')] }),
      );
      expect(compact).not.toHaveBeenCalled();
      expect(await session.getItems(4)).toEqual(items);

      await session.addItems([result('pending')]);
      await session.runCompaction({ force: true, responseId: 'resp_complete' });
      expect(compact).toHaveBeenCalledTimes(1);
      expect(compact.mock.calls[0][0]).toMatchObject({
        previous_response_id: 'resp_complete',
      });
      expect(compact.mock.calls[0][0]).not.toHaveProperty('input');
    },
  );

  it('matches hosted MCP decisions copied from Conversations by request ID', async () => {
    const request = {
      type: 'mcp_approval_request',
      id: 'req',
      server_label: 'records',
      name: 'lookup',
      arguments: '{}',
    };
    const decision = {
      type: 'mcp_approval_response',
      id: 'decision',
      approval_request_id: 'req',
      approve: true,
    };
    const source = new OpenAIConversationsSession({
      conversationId: 'conv',
      client: {
        conversations: { items: { list: () => [request, decision] } },
      } as any,
    });
    const [call, response] = await source.getItems();
    const compact = vi.fn().mockResolvedValue({ output });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
    });
    await session.addItems([
      call,
      {
        type: 'hosted_tool_call',
        name: 'mcp_approval_response',
        providerData: { approval_request_id: 'other', approve: false },
      },
    ]);
    await expect(session.runCompaction({ force: true })).resolves.toBeNull();
    expect(compact).not.toHaveBeenCalled();
    await session.addItems([response]);
    await session.runCompaction({ force: true });
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0][0].input).toContainEqual(
      expect.objectContaining(decision),
    );
  });

  it('allows manual input with only the results left after filtering', async () => {
    const compact = vi.fn().mockResolvedValue({ output });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
    });
    await session.addItems([
      {
        type: 'function_call_result',
        name: 'lookup',
        callId: 'filtered',
        status: 'completed',
        output: 'ok',
      },
      {
        type: 'hosted_tool_call',
        name: 'mcp_approval_response',
        providerData: { approval_request_id: 'req', approve: true },
      },
    ]);
    await session.runCompaction({ force: true, compactionMode: 'input' });
    expect(compact.mock.calls[0][0].input).toMatchObject([
      { type: 'function_call_output', call_id: 'filtered' },
      { type: 'mcp_approval_response', approval_request_id: 'req' },
    ]);
  });

  it.each([0, -1, 1.5])(
    'rejects an invalid item budget: %s',
    (maxRollbackItems) => {
      expect(
        () => new OpenAIResponsesCompactionSession({ maxRollbackItems }),
      ).toThrow(UserError);
    },
  );

  it.each([
    { maxRollbackItems: 2, items: history },
    { maxRollbackItems: 1, items: [] },
    { maxRollbackItems: undefined, items: history },
  ])(
    'compacts at the budget, empty history, or without a budget (%j)',
    async ({ maxRollbackItems, items }) => {
      const underlyingSession = new MemorySession({ initialItems: items });
      const reads = vi.spyOn(underlyingSession, 'getItems');
      const compact = vi.fn().mockResolvedValue({ output: [] });
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession,
        maxRollbackItems,
        client: { responses: { compact } } as any,
      });
      await session.runCompaction({ force: true });
      expect(compact).toHaveBeenCalledTimes(1);
      expect(reads.mock.calls.map(([limit]) => limit)).toEqual(
        maxRollbackItems === undefined
          ? [undefined, items.length + 1, Number.MAX_SAFE_INTEGER]
          : [maxRollbackItems + 1, undefined, maxRollbackItems + 1],
      );
      await expect(underlyingSession.getItems()).resolves.toEqual([]);
    },
  );

  it.each(['input', 'previous_response_id'] as const)(
    'rejects overflow before candidate reads, API calls, or writes in %s mode',
    async (compactionMode) => {
      const underlyingSession = new WindowedSession({ initialItems: history });
      const reads = vi.spyOn(underlyingSession, 'getItems');
      const clear = vi.spyOn(underlyingSession, 'clearSession');
      const add = vi.spyOn(underlyingSession, 'addItems');
      const compact = vi.fn();
      const decision = vi.fn(() => true);
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession,
        maxRollbackItems: 1,
        compactionMode,
        client: { responses: { compact } } as any,
        shouldTriggerCompaction: decision,
      });
      await expect(
        session.runCompaction({ force: true, responseId: 'resp_budget' }),
      ).rejects.toThrow('exceeds maxRollbackItems');
      expect(reads.mock.calls).toEqual([[2]]);
      expect(compact).not.toHaveBeenCalled();
      expect(decision).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
      await expect(underlyingSession.getItems(3)).resolves.toEqual(history);
      // A rejected operation must release the wrapper's mutation queue.
      await expect(session.popItem()).resolves.toEqual(history[1]);
    },
  );

  it.each([undefined, 2])(
    'refuses forced input compaction with a partial history window (budget %s)',
    async (maxRollbackItems) => {
      const underlyingSession = new WindowedSession({ initialItems: history });
      const compact = vi.fn().mockResolvedValue({ output });
      const clear = vi.spyOn(underlyingSession, 'clearSession');
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession,
        maxRollbackItems,
        compactionMode: 'input',
        client: { responses: { compact } } as any,
      });

      await expect(session.runCompaction({ force: true })).rejects.toThrow(
        UserError,
      );
      expect(compact).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      await expect(underlyingSession.getItems(3)).resolves.toEqual(history);

      // The caller can retry after configuring the store to return complete history.
      underlyingSession.window = history.length;
      await session.runCompaction({ force: true });
      expect(compact.mock.calls[0][0].input).toMatchObject([
        { role: 'user', content: 'first' },
        { role: 'user', content: 'second' },
      ]);
      await expect(underlyingSession.getItems(3)).resolves.toEqual(output);
    },
  );

  it('checks cached manual input only after the decision hook opts in', async () => {
    const underlyingSession = new WindowedSession({ initialItems: history });
    const reads = vi.spyOn(underlyingSession, 'getItems');
    const compact = vi.fn().mockResolvedValue({ output });
    const decision = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const session = new OpenAIResponsesCompactionSession({
      underlyingSession,
      maxRollbackItems: 2,
      shouldTriggerCompaction: decision,
      client: { responses: { compact } } as any,
    });

    await expect(session.runCompaction()).resolves.toBeNull();
    expect(reads.mock.calls).toEqual([[]]);
    await expect(session.runCompaction()).rejects.toThrow('incomplete');
    expect(
      decision.mock.calls.map(([context]) => context.sessionItems),
    ).toEqual([history.slice(-1), history.slice(-1)]);
    expect(reads.mock.calls).toEqual([[], [3]]);
    expect(compact).not.toHaveBeenCalled();
    await expect(underlyingSession.getItems(3)).resolves.toEqual(history);
  });

  it('skips over-budget history when the decision hook declines compaction', async () => {
    const underlyingSession = new MemorySession({ initialItems: history });
    const compact = vi.fn();
    const decision = vi.fn(() => false);
    const session = new OpenAIResponsesCompactionSession({
      underlyingSession,
      maxRollbackItems: 1,
      shouldTriggerCompaction: decision,
      client: { responses: { compact } } as any,
    });
    await expect(session.runCompaction()).resolves.toBeNull();
    expect(decision).toHaveBeenCalledTimes(1);
    expect(compact).not.toHaveBeenCalled();
    await expect(underlyingSession.getItems()).resolves.toEqual(history);
  });

  it('does not send a cached pending call after it expires from storage', async () => {
    const pending = functionCall('lookup', '{}', { callId: 'expired' });
    const underlyingSession = new MemorySession({ initialItems: [pending] });
    const compact = vi.fn().mockResolvedValue({ output });
    const session = new OpenAIResponsesCompactionSession({
      underlyingSession,
      client: { responses: { compact } } as any,
      shouldTriggerCompaction: () => false,
    });
    await session.runCompaction();
    await underlyingSession.popItem();
    await expect(session.runCompaction({ force: true })).resolves.toBeNull();
    expect(compact).not.toHaveBeenCalled();
    await session.runCompaction({ force: true });
    expect(compact.mock.calls[0][0].input).toEqual([]);
  });

  it('keeps a call first visible on rollback refresh and reports the paid request', async () => {
    const pending = functionCall('lookup', '{}', { callId: 'late' });
    const underlyingSession = new MemorySession({ initialItems: history });
    const clear = vi.spyOn(underlyingSession, 'clearSession');
    const add = vi.spyOn(underlyingSession, 'addItems');
    const compact = vi.fn(async () => {
      // Simulate a row becoming visible while the provider request is outstanding.
      await underlyingSession.addItems([pending]);
      return {
        output,
        usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
      };
    });
    const decision = vi.fn(() => true);
    const session = new OpenAIResponsesCompactionSession({
      underlyingSession,
      shouldTriggerCompaction: decision,
      client: { responses: { compact } } as any,
    });

    const result = await session.runCompaction({
      force: true,
      responseId: 'resp_before',
    });
    expect(result?.usage.totalTokens).toBe(10);
    expect(clear).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledTimes(1);
    const current = [...history, pending];
    expect(await session.getItems()).toEqual(current);
    await expect(session.runCompaction()).resolves.toBeNull();
    expect(decision).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: undefined,
        sessionItems: current,
        compactionCandidateItems: [pending],
      }),
    );
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it('reloads history and candidates after growth rejects a post-request snapshot', async () => {
    const started = createDeferred();
    const proceed = createDeferred();
    const underlyingSession = new MemorySession({
      initialItems: history.slice(0, 1),
    });
    const clear = vi.spyOn(underlyingSession, 'clearSession');
    const compact = vi.fn(async (_request: { input?: unknown }) => {
      started.resolve();
      await proceed.promise;
      return { output };
    });
    const session = new OpenAIResponsesCompactionSession({
      underlyingSession,
      maxRollbackItems: 1,
      shouldTriggerCompaction: ({ compactionCandidateItems }) =>
        compactionCandidateItems.length > 0,
      client: { responses: { compact } } as any,
    });
    const operation = session.runCompaction({ force: true });
    await started.promise;
    // The wrapper lock cannot serialize an external writer using the backend directly.
    await underlyingSession.addItems(history.slice(1));
    proceed.resolve();
    await expect(operation).rejects.toThrow('exceeds maxRollbackItems');
    expect(compact).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();
    await expect(underlyingSession.getItems()).resolves.toEqual(history);

    // Model a backend expiry/retention update without touching the wrapper's caches.
    const survivor = assistantMessage('current surviving reply');
    await underlyingSession.clearSession();
    await underlyingSession.addItems([survivor]);
    await session.runCompaction();
    expect(compact).toHaveBeenCalledTimes(2);
    expect(compact.mock.calls[1][0].input).toEqual([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'current surviving reply',
            annotations: [],
          },
        ],
      },
    ]);
    await expect(underlyingSession.getItems()).resolves.toEqual([
      expect.objectContaining({ content: output[0].content }),
    ]);
  });

  it.each([
    ['clear', undefined],
    ['clear', 2],
    ['add', undefined],
    ['add', 2],
  ] as const)(
    'restores history after an in-place clear and a failed %s (budget %s)',
    async (failureStage, maxRollbackItems) => {
      const expected: AgentInputItem[] = [
        history[0],
        { ...history[1], providerData: { source: 'original' } },
      ];
      const stored = structuredClone(expected);
      const error = new Error('replacement failed');
      let failAdd = failureStage === 'add';
      const underlyingSession: Session = {
        getSessionId: async () => 'in-place',
        getItems: async (limit) =>
          limit === undefined || limit >= stored.length
            ? stored
            : stored.slice(stored.length - limit),
        clearSession: async () => {
          stored.length = 0;
          if (failureStage === 'clear') {
            throw error;
          }
        },
        addItems: async (items) => {
          if (failAdd) {
            failAdd = false;
            throw error;
          }
          stored.push(...items);
        },
        popItem: async () => stored.pop(),
      };
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession,
        maxRollbackItems,
        client: {
          responses: { compact: vi.fn().mockResolvedValue({ output }) },
        } as any,
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(session.runCompaction({ force: true })).rejects.toBe(
          error,
        );
        await expect(session.getItems()).resolves.toEqual(expected);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each(['clear', 'add'] as const)(
    'restores the post-API snapshot after a failing %s without reviving removed items',
    async (failureStage) => {
      const started = createDeferred();
      const proceed = createDeferred();
      const underlyingSession =
        failureStage === 'clear'
          ? new FailingClearAfterMutationSession({ initialItems: history })
          : new PartiallyFailingReplacementSession({ initialItems: history });
      const compact = vi.fn(async () => {
        started.resolve();
        await proceed.promise;
        return { output };
      });
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession,
        maxRollbackItems: 2,
        client: { responses: { compact } } as any,
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // Use the server chain so shrinking local input does not skip replacement.
        const operation = session.runCompaction({
          force: true,
          responseId: 'resp_rollback',
        });
        await started.promise;
        await underlyingSession.popItem();
        proceed.resolve();
        await expect(operation).rejects.toThrow(
          failureStage === 'clear' ? 'clear failed' : 'replacement failed',
        );
        await expect(underlyingSession.getItems()).resolves.toEqual(
          history.slice(0, 1),
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([undefined, 2])(
    'restores complete history despite a default retrieval window (budget %s)',
    async (maxRollbackItems) => {
      class WindowedFailingSession extends PartiallyFailingReplacementSession {
        override getItems(limit = 1) {
          return super.getItems(limit);
        }
      }
      const underlyingSession = new WindowedFailingSession({
        initialItems: history,
      });
      const compact = vi.fn().mockResolvedValue({ output });
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession,
        maxRollbackItems,
        client: { responses: { compact } } as any,
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // A server-managed chain can compact even when the ordinary read is windowed.
        await expect(
          session.runCompaction({ force: true, responseId: 'resp_rollback' }),
        ).rejects.toThrow('replacement failed');
        expect(compact.mock.calls[0][0]).toMatchObject({
          previous_response_id: 'resp_rollback',
        });
        await expect(underlyingSession.getItems(3)).resolves.toEqual(history);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([
    FailingClearBeforeMutationSession,
    FailingClearAfterMutationSession,
  ])(
    'bounds failed-clear inspection and retains the primary error (%s)',
    async (SessionClass) => {
      const underlyingSession = new SessionClass({ initialItems: history });
      const reads = vi.spyOn(underlyingSession, 'getItems');
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession,
        maxRollbackItems: 2,
        client: {
          responses: { compact: vi.fn().mockResolvedValue({ output: [] }) },
        } as any,
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(session.runCompaction({ force: true })).rejects.toThrow(
          'clear failed',
        );
        expect(reads.mock.calls.map(([limit]) => limit)).toEqual([
          3,
          undefined,
          3,
          3,
        ]);
        await expect(underlyingSession.getItems()).resolves.toEqual(history);
      } finally {
        warn.mockRestore();
      }
    },
  );
});
