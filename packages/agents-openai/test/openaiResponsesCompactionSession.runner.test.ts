import { describe, expect, it, vi } from 'vitest';
import OpenAI from 'openai';
import { z } from 'zod';
import {
  Agent,
  InputGuardrailTripwireTriggered,
  MemorySession,
  Runner,
  RunContext,
  RunState,
  RunInputQueue,
  UserError,
  applyPatchTool,
  computerTool,
  hostedMcpTool,
  shellTool,
  tool,
  type AgentInputItem,
  type NonStreamRunOptions,
} from '@openai/agents-core';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  modelStreamResponder,
  modelResponder,
} from '@openai/agents-core/testing';
import {
  OpenAIConversationsSession,
  OpenAIResponsesCompactionSession,
  OpenAIResponsesModel,
} from '../src';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function user(text: string): AgentInputItem {
  return {
    type: 'message',
    role: 'user',
    content: text,
  };
}

function setup(
  underlyingSession = new MemorySession(),
  compactionMode: 'auto' | 'input' | 'previous_response_id' = 'auto',
  maxRollbackItems?: number,
) {
  const compacted = assistantMessage('compacted history');
  const compact = vi.fn().mockResolvedValue({
    output: [compacted],
    usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
  });
  const decision = vi.fn(() => true);
  const session = new OpenAIResponsesCompactionSession({
    underlyingSession,
    compactionMode,
    maxRollbackItems,
    client: { responses: { compact } } as any,
    shouldTriggerCompaction: decision,
  });
  const runner = new Runner({ tracingDisabled: true });
  return { session, runner, compact, compacted, decision };
}

function startRun(
  runner: Runner,
  agent: Agent,
  stream: boolean,
  options: NonStreamRunOptions<unknown, Agent>,
) {
  return stream
    ? runner.run<Agent, unknown>(agent, 'hello', { ...options, stream: true })
    : runner.run<Agent, unknown>(agent, 'hello', options);
}

describe('Runner compaction ownership', () => {
  it('keeps a message from another wrapper until a later turn covers it', async () => {
    const store = new MemorySession();
    const { session, runner, compact, compacted, decision } = setup(store);
    const other = setup(store).session;
    decision.mockReturnValue(false);
    const model = new ScriptedModel([
      [assistantMessage('Booked.')],
      [assistantMessage('Updated.')],
    ]);
    const agent = new Agent({ name: 'Worker', model });
    await runner.run(agent, 'Dinner for two.', { session });
    const note = user('No nuts, please.');
    await other.addItems([note]);
    const before = await other.getItems();

    await expect(session.runCompaction({ force: true })).resolves.toBeNull();
    await session.runCompaction();
    expect(compact).not.toHaveBeenCalled();
    expect(await other.getItems()).toEqual(before);

    await runner.run(agent, 'Confirm.', { session });
    expect(model.calls[1].request.input).toContainEqual(note);
    await session.runCompaction({ force: true });
    expect(compact).toHaveBeenCalledExactlyOnceWith({
      model: expect.any(String),
      previous_response_id: 'scripted-response-2',
    });
    expect(await other.getItems()).toEqual([compacted]);
  });

  it.each([undefined, 2])(
    'does not revive an uncovered ID after undoing an append (budget %s)',
    async (budget) => {
      const store = new MemorySession();
      const { session, runner, compact, decision } = setup(
        store,
        'auto',
        budget,
      );
      const other = setup(store).session;
      decision.mockReturnValue(false);
      const model = new ScriptedModel([[assistantMessage('Done.')]]);
      await runner.run(new Agent({ name: 'Worker', model }), 'Hello.', {
        session,
      });
      const original = await session.getItems();
      await other.addItems([user('New note.')]);
      const attempt = session.runCompaction({ force: true });
      if (budget) {
        await expect(attempt).rejects.toThrow('exceeds maxRollbackItems');
      } else {
        await expect(attempt).resolves.toBeNull();
      }
      await other.popItem();
      await session.runCompaction({ force: true });
      expect(compact).not.toHaveBeenCalled();
      expect(await session.getItems()).toEqual(original);

      await session.runCompaction({
        force: true,
        compactionMode: 'previous_response_id',
      });
      expect(compact).toHaveBeenCalledExactlyOnceWith({
        model: expect.any(String),
        previous_response_id: 'scripted-response-1',
      });
    },
  );

  it('reports manual usage without replacing history changed during the request', async () => {
    const reasoning: AgentInputItem = {
      type: 'reasoning',
      id: 'old-reasoning',
      content: [],
      providerData: { encrypted_content: 'synthetic' },
    };
    const store = new MemorySession({ initialItems: [reasoning] });
    const { session, runner, compact, decision } = setup(store);
    const other = setup(store).session;
    decision.mockReturnValue(false);
    const model = new ScriptedModel([[assistantMessage('Done.')]]);
    const resultStream = await runner.run(
      new Agent({ name: 'Worker', model }),
      'Hello.',
      {
        session,
        stream: true,
        reasoningItemIdPolicy: 'omit',
      },
    );
    await resultStream.completed;
    expect(model.calls[0].request.input[0]).not.toHaveProperty('id');
    const note = user('Correction.');
    compact.mockImplementationOnce(async () => {
      // Keep the row count unchanged while replacing the last message.
      await other.popItem();
      await other.addItems([note]);
      return {
        output: [assistantMessage('Stale summary.')],
        usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
      };
    });

    const result = await session.runCompaction({ force: true });
    expect(result?.usage).toMatchObject({
      endpoint: 'responses.compact',
      totalTokens: 10,
    });
    expect(await other.getItems()).toEqual([reasoning, user('Hello.'), note]);
    await other.clearSession();
    await expect(session.runCompaction({ force: true })).resolves.toBeNull();
    expect(compact).toHaveBeenCalledExactlyOnceWith({
      model: expect.any(String),
      previous_response_id: 'scripted-response-1',
    });
    expect(await other.getItems()).toEqual([]);
  });

  it.each([
    { mode: 'reference', stream: false },
    { mode: 'reference', stream: true },
    { mode: 'previous_response_id', stream: false },
    { mode: 'input', stream: true },
  ])(
    'includes omitted history in manual compaction ($mode, stream=$stream)',
    async ({ mode, stream }) => {
      const earlier = user('Earlier');
      const store = new MemorySession({ initialItems: [earlier] });
      const { runner, session, compact, decision, compacted } = setup(store);
      decision.mockReturnValue(false);
      // Exercise the Responses adapter because provider overrides apply after Runner input preparation.
      const response = {
        id: 'resp_latest',
        status: 'completed',
        output: [assistantMessage('Done.', { id: 'msg_done' })],
      };
      const create = vi
        .fn()
        .mockResolvedValue(
          stream ? [{ type: 'response.completed', response }] : response,
        );
      const client = { responses: { create } } as unknown as OpenAI;
      const current = { role: 'user', content: 'Current' };
      const agent = new Agent({
        name: 'Worker',
        model: new OpenAIResponsesModel(client, 'gpt-5'),
        modelSettings: {
          store: true,
          providerData:
            mode === 'reference'
              ? {}
              : mode === 'input'
                ? { input: [current] }
                : { previous_response_id: 'resp_other' },
        },
      });
      const input = [user('Current')];
      if (mode === 'reference') {
        input.unshift({
          type: 'unknown',
          id: 'msg_other',
          providerData: { type: 'item_reference' },
        });
      }
      const options: NonStreamRunOptions<unknown, Agent> = {
        session,
        sessionInputCallback:
          mode === 'input' ? undefined : (_history, items) => items,
      };
      const result = stream
        ? await runner.run(agent, input, { ...options, stream: true })
        : await runner.run(agent, input, options);
      if ('completed' in result) await result.completed;

      const sent =
        mode === 'reference'
          ? [{ type: 'item_reference', id: 'msg_other' }, current]
          : [current];
      expect(create.mock.calls[0][0].input).toEqual(sent);
      if (mode === 'previous_response_id') {
        expect(create.mock.calls[0][0].previous_response_id).toBe('resp_other');
      }
      expect((await store.getItems())[0]).toEqual(earlier);
      expect(compact).not.toHaveBeenCalled();

      const retained = {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Earlier' }],
      };
      compact.mockImplementationOnce(async ({ input }) => ({
        output:
          input?.[0]?.content === 'Earlier'
            ? [retained, compacted]
            : [compacted],
      }));
      await session.runCompaction({ force: true });
      expect(compact).toHaveBeenCalledExactlyOnceWith({
        model: expect.any(String),
        input: [
          { role: 'user', content: 'Earlier' },
          ...sent,
          expect.objectContaining({ id: 'msg_done' }),
        ],
      });
      expect(await store.getItems()).toEqual([retained, compacted]);
    },
  );

  async function runWithOmittedHistory() {
    const store = new MemorySession({ initialItems: [user('Earlier')] });
    const { runner, session, compact, decision, compacted } = setup(store);
    decision.mockReturnValue(false);
    const agent = new Agent({
      name: 'Worker',
      model: new ScriptedModel([[assistantMessage('Done.')]]),
      modelSettings: {
        store: true,
        providerData: { previous_response_id: 'resp_other' },
      },
    });
    await runner.run(agent, 'Current', {
      session,
      sessionInputCallback: (_history, items) => items,
    });
    return { store, session, compact, compacted };
  }

  it('rechecks local history before sending and replacing a skipped turn', async () => {
    const { store, session, compact, compacted } =
      await runWithOmittedHistory();
    const other = setup(store).session;
    await session.runCompaction();
    const correct = async (text: string) => {
      await other.popItem();
      await other.addItems([user(text)]);
    };
    await correct('Correction');
    await expect(session.runCompaction({ force: true })).resolves.toBeNull();
    expect(compact).not.toHaveBeenCalled();

    compact.mockImplementationOnce(async () => {
      await correct('Final correction');
      return {
        output: [compacted],
        usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
      };
    });
    const result = await session.runCompaction({ force: true });
    expect(result?.usage.totalTokens).toBe(10);
    expect(compact.mock.calls[0][0].input.at(-1)).toMatchObject({
      content: 'Correction',
    });
    expect((await store.getItems()).at(-1)).toEqual(user('Final correction'));
    await session.runCompaction({ force: true });
    expect(compact.mock.calls[1][0].input.at(-1)).toMatchObject({
      content: 'Final correction',
    });
    expect(await store.getItems()).toEqual([compacted]);
  });

  it('allows explicit response chaining after skipping an uncovered turn', async () => {
    const { session, compact } = await runWithOmittedHistory();
    await session.runCompaction({
      force: true,
      compactionMode: 'previous_response_id',
    });
    expect(compact).toHaveBeenCalledExactlyOnceWith({
      model: expect.any(String),
      previous_response_id: 'scripted-response-1',
    });
  });

  it.each(['typed', 'legacy', 'reference', 'override'])(
    'keeps manual compaction current when skipping %s history',
    async (mode) => {
      const { runner, session, compact, decision } = setup();
      const model = new ScriptedModel([
        [assistantMessage('A')],
        [assistantMessage('B')],
      ]);
      const agent = new Agent({
        name: 'Worker',
        model,
        modelSettings: { store: true },
      });
      decision.mockReturnValue(false);
      await runner.run(agent, 'first', { session });
      decision.mockClear();
      decision.mockReturnValue(true);
      const update = OpenAIResponsesModel.persistentReasoningUpdate();
      const input: AgentInputItem[] =
        mode === 'typed'
          ? [update]
          : mode === 'legacy'
            ? [{ type: 'unknown', providerData: update }]
            : mode === 'reference'
              ? [{ type: 'unknown', id: 'ref', providerData: {} }]
              : [user('again')];
      agent.modelSettings.reasoning = {
        experimental: { persistent: { deadline: '24h' } },
      };
      if (mode === 'override')
        agent.modelSettings.providerData = { previous_response_id: 'external' };
      if (mode === 'typed') agent.modelSettings.store = false;
      await runner.run(agent, input, { session });
      expect(decision).not.toHaveBeenCalled();
      expect(compact).not.toHaveBeenCalled();
      await session.runCompaction({ force: true });
      expect(compact).toHaveBeenCalledOnce();
      if (mode === 'typed')
        expect(compact.mock.calls[0][0].input).toContainEqual(update);
      else
        expect(compact.mock.calls[0][0].previous_response_id).toBe(
          'scripted-response-2',
        );
    },
  );
  it('rejects an incompatible wrapper before retrying a failed streamed input write', async () => {
    const underlying = new MemorySession();
    const { session, runner } = setup(underlying);
    const controller = new AbortController();
    const failure = new Error('append failed');
    vi.spyOn(underlying, 'addItems').mockRejectedValueOnce(failure);
    const reply = assistantMessage('done');
    const agent = new Agent({
      name: 'Worker',
      model: new ScriptedModel([
        modelStreamResponder(() => {
          controller.abort();
          throw new DOMException('stopped', 'AbortError');
        }),
        [reply],
      ]),
    });
    const result = await runner.run(agent, 'hello', {
      session: underlying,
      stream: true,
      signal: controller.signal,
    });
    await expect(result.completed).rejects.toBe(failure);

    // The wrapper shares the store and ID but cannot apply history transactions.
    await expect(runner.run(agent, result.state, { session })).rejects.toThrow(
      'transaction-aware',
    );
    expect(await underlying.getItems()).toEqual([]);

    const resumed = await runner.run(agent, result.state, {
      session: underlying,
    });
    expect(resumed.finalOutput).toBe('done');
    expect(await underlying.getItems()).toMatchObject([user('hello'), reply]);
  });

  it('reconciles an acknowledged-lost append without regaining compaction ownership', async () => {
    class UnacknowledgedSession extends MemorySession {
      failNextAppend = false;
      override async addItems(items: AgentInputItem[]) {
        await super.addItems(items);
        if (this.failNextAppend) {
          this.failNextAppend = false;
          throw new Error('append acknowledgement lost');
        }
      }
    }
    const underlying = new UnacknowledgedSession();
    const { session, runner, compact, decision } = setup(underlying);
    decision.mockReturnValue(false);
    const execute = vi.fn(async () => 'tool done');
    const agent = new Agent({
      name: 'approval recovery',
      model: new ScriptedModel([
        [functionCall('approved', '{}', { callId: 'call-1' })],
      ]),
      tools: [
        tool({
          name: 'approved',
          description: 'Approved action.',
          parameters: z.object({}),
          needsApproval: true,
          execute,
        }),
      ],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const paused = await runner.run(agent, 'hello', { session });
    paused.state.approve(paused.interruptions[0]);
    underlying.failNextAppend = true;
    decision.mockReturnValue(true);
    await expect(runner.run(agent, paused.state, { session })).rejects.toThrow(
      'append acknowledgement lost',
    );
    const committed = await session.getItems();
    const result = await runner.run(agent, paused.state, { session });
    expect(result.finalOutput).toBe('tool done');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await session.getItems()).toEqual(committed);
    expect(compact).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'skips a stale history read (stream=%s)',
    async (stream) => {
      const { session, runner, compact, decision } = setup();
      const read = deferred();
      const proceed = deferred();
      const reply = assistantMessage('done');
      const agent = new Agent({
        name: 'test',
        model: new ScriptedModel([[reply]]),
      });
      const running = startRun(runner, agent, stream, {
        session,
        sessionInputCallback: async (history, input) => {
          read.resolve();
          await proceed.promise;
          return [...history, ...input];
        },
      });
      await read.promise;
      const foreign = user('concurrent write');
      await session.addItems([foreign]);
      proceed.resolve();
      const result = await running;
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      expect(await session.getItems()).toEqual([foreign, user('hello'), reply]);
      expect(decision).not.toHaveBeenCalled();
      expect(compact).not.toHaveBeenCalled();
      expect(
        (result.runContext.usage.requestUsageEntries ?? []).filter(
          (entry) => entry.endpoint === 'responses.compact',
        ),
      ).toEqual([]);
    },
  );

  it.each([false, true])(
    'skips compaction after a queued append (stream=%s)',
    async (stream) => {
      // Gate the real backend acknowledgement while the wrapper owns its mutation queue.
      class GatedSession extends MemorySession {
        readonly appended = deferred();
        readonly proceed = deferred();
        private gated = false;
        override async addItems(items: AgentInputItem[]) {
          await super.addItems(items);
          if (!this.gated) {
            this.gated = true;
            this.appended.resolve();
            await this.proceed.promise;
          }
        }
      }
      const underlying = new GatedSession();
      const { session, runner, compact } = setup(underlying);
      const reply = assistantMessage('done');
      const running = startRun(
        runner,
        new Agent({ name: 'test', model: new ScriptedModel([[reply]]) }),
        stream,
        { session },
      );
      await underlying.appended.promise;
      const foreign = user('concurrent write');
      const mutation = session.addItems([foreign]);
      underlying.proceed.resolve();
      await mutation;
      const result = await running;
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      const items = await session.getItems();
      expect(
        items.filter((item) => item.type === 'message' && item.role === 'user'),
      ).toEqual([user('hello'), foreign]);
      expect(
        items.filter(
          (item) => item.type === 'message' && item.role === 'assistant',
        ),
      ).toEqual([reply]);
      expect(items).toHaveLength(3);
      expect(compact).not.toHaveBeenCalled();
    },
  );

  it.each(['pop', 'clear'] as const)(
    'revokes a read after %s',
    async (mutation) => {
      const original = user('original');
      const { session, runner, compact } = setup(
        new MemorySession({ initialItems: [original] }),
      );
      const reply = assistantMessage('done');
      const result = await startRun(
        runner,
        new Agent({ name: 'test', model: new ScriptedModel([[reply]]) }),
        false,
        {
          session,
          sessionInputCallback: async (history, input) => {
            if (mutation === 'pop') await session.popItem();
            else await session.clearSession();
            return [...history, ...input];
          },
        },
      );
      expect(result.finalOutput).toBe('done');
      expect(await session.getItems()).toEqual([user('hello'), reply]);
      expect(compact).not.toHaveBeenCalled();
    },
  );

  it('isolates concurrent runs sharing a caller RunContext and preserves manual compaction', async () => {
    const { session, runner, compact, compacted } = setup();
    const context = new RunContext({ shared: true });
    const read = deferred();
    const proceed = deferred();
    const firstReply = assistantMessage('first reply');
    const first = runner.run(
      new Agent({ name: 'first', model: new ScriptedModel([[firstReply]]) }),
      'first',
      {
        session,
        context,
        sessionInputCallback: async (history, input) => {
          read.resolve();
          await proceed.promise;
          return [...history, ...input];
        },
      },
    );
    await read.promise;
    await runner.run(
      new Agent({
        name: 'second',
        model: new ScriptedModel([[assistantMessage('second reply')]]),
      }),
      'second',
      { session, context },
    );
    expect(compact).toHaveBeenCalledTimes(1);
    proceed.resolve();
    await first;
    expect(compact).toHaveBeenCalledTimes(1);
    expect(await session.getItems()).toEqual([
      compacted,
      user('first'),
      firstReply,
    ]);
    await session.runCompaction({ force: true, compactionMode: 'input' });
    expect(compact).toHaveBeenCalledTimes(2);
    expect(compact.mock.calls[1][0].input).toHaveLength(3);
  });

  it.each([false, true])(
    'compacts an uncontended run and accounts usage once (stream=%s)',
    async (stream) => {
      const { session, runner, compact, compacted } = setup();
      const result = await startRun(
        runner,
        new Agent({
          name: 'test',
          model: new ScriptedModel([[assistantMessage('done')]]),
        }),
        stream,
        { session },
      );
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      expect(compact).toHaveBeenCalledTimes(1);
      expect(await session.getItems()).toEqual([compacted]);
      expect(
        (result.runContext.usage.requestUsageEntries ?? []).filter(
          (entry) => entry.endpoint === 'responses.compact',
        ),
      ).toHaveLength(1);
      expect(result.runContext.usage.totalTokens).toBe(10);
    },
  );

  it('includes a terminal local tool result in manual compaction after a stored turn', async () => {
    const { session, runner, compact, compacted, decision } = setup();
    decision.mockReturnValue(false);
    const agent = new Agent({
      name: 'test',
      model: new ScriptedModel([
        [assistantMessage('first answer')],
        [functionCall('lookup', '{}', { callId: 'lookup-1' })],
      ]),
      modelSettings: { store: true },
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up a record.',
          parameters: z.object({}),
          execute: () => 'found',
        }),
      ],
      toolUseBehavior: 'stop_on_first_tool',
    });

    await runner.run(agent, 'first', { session });
    const result = await runner.run(agent, 'look it up', { session });
    expect(result.finalOutput).toBe('found');
    expect(compact).not.toHaveBeenCalled();

    await session.runCompaction({ force: true });
    expect(compact).toHaveBeenCalledTimes(1);
    const request = compact.mock.calls[0][0];
    expect(request).not.toHaveProperty('previous_response_id');
    expect(request.input).toMatchObject([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: [{ text: 'first answer' }] },
      { role: 'user', content: 'look it up' },
      { type: 'function_call', name: 'lookup', call_id: 'lookup-1' },
      { type: 'function_call_output', call_id: 'lookup-1', output: 'found' },
    ]);
    expect(await session.getItems()).toEqual([compacted]);
  });

  it.each([false, true])(
    'preserves terminal tool output absent from the model exchange (serialized=%s)',
    async (serialized) => {
      const { session, runner, compact, decision } = setup();
      decision.mockReturnValue(false);
      const execute = vi.fn(async () => 'tool done');
      const agent = new Agent({
        name: 'approval',
        model: new ScriptedModel([
          [functionCall('approved', '{}', { callId: 'call-1' })],
        ]),
        tools: [
          tool({
            name: 'approved',
            description: 'Approved action.',
            parameters: z.object({}),
            needsApproval: true,
            execute,
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const paused = await runner.run<typeof agent, unknown>(agent, 'hello', {
        session,
      });
      paused.state.approve(paused.interruptions[0]);
      decision.mockReturnValue(true);
      const state = serialized
        ? await RunState.fromString(agent, paused.state.toString())
        : paused.state;
      const result = await runner.run(agent, state, { session });
      expect(result.finalOutput).toBe('tool done');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(compact).not.toHaveBeenCalled();
      expect(await session.getItems()).toEqual([
        user('hello'),
        expect.objectContaining({
          type: 'function_call',
          name: 'approved',
          arguments: '{}',
          callId: 'call-1',
        }),
        expect.objectContaining({
          type: 'function_call_result',
          callId: 'call-1',
        }),
      ]);
    },
  );
});

describe('Standalone compaction replay', () => {
  const texts = ['Check inventory for SKU-204.', 'Confirm the lookup.'];
  const retained = texts.map(
    (text) =>
      ({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      }) satisfies AgentInputItem,
  );
  const marker = {
    type: 'compaction',
    id: 'cmp_inventory',
    encrypted_content: 'synthetic-marker',
  } as const;
  const compacted = [...retained, marker];

  it.each([false, true])(
    'compacts another ten turns after a retained window (stream=%s)',
    async (stream) => {
      const store = new MemorySession();
      const questions = Array.from({ length: 20 }, (_, i) => ({
        type: 'message' as const,
        role: 'user' as const,
        content: [{ type: 'input_text' as const, text: `question ${i + 1}` }],
      }));
      const firstWindow: AgentInputItem[] = questions.slice(0, 10);
      // Exercise both user-only and mixed histories returned before the marker.
      if (!stream) firstWindow.splice(1, 0, assistantMessage('answer 1'));
      const secondWindow = questions.slice(10);
      const nextMarker = { ...marker, id: 'cmp_second' };
      const compact = vi
        .fn()
        .mockResolvedValueOnce({ output: [...firstWindow, marker] })
        .mockResolvedValueOnce({ output: [...secondWindow, nextMarker] });
      const model = new ScriptedModel(
        Array.from({ length: 21 }, (_, i) => [
          assistantMessage(`answer ${i + 1}`),
        ]),
      );
      const agent = new Agent({
        name: 'Chat',
        model,
        modelSettings: { store: stream },
      });
      const runner = new Runner({ tracingDisabled: true });
      const wrap = () =>
        new OpenAIResponsesCompactionSession({
          client: { responses: { compact } } as any,
          underlyingSession: store,
        });
      const shared = wrap();
      for (let turn = 1; turn <= 21; turn++) {
        const session = stream ? wrap() : shared;
        const question = `question ${turn}`;
        if (stream) {
          const result = await runner.run(agent, question, {
            session,
            stream: true,
          });
          await result.completed;
        } else {
          await runner.run(agent, question, { session });
        }
        if (turn === 19) expect(compact).toHaveBeenCalledTimes(1);
        if (turn === 20)
          expect(await store.getItems()).toEqual([
            ...firstWindow,
            ...secondWindow,
            nextMarker,
          ]);
      }
      expect(compact).toHaveBeenCalledTimes(2);
      const request = compact.mock.calls[1][0];
      if (stream) {
        expect(request.previous_response_id).toBe('scripted-response-20');
      } else {
        expect(request.input).toHaveLength(21);
        expect(request.input[0]).toEqual(marker);
        expect(
          request.input
            .filter((item: { role?: string }) => item.role === 'user')
            .map((item: { content: string }) => item.content),
        ).toEqual(Array.from({ length: 10 }, (_, i) => `question ${i + 11}`));
      }
      expect(model.calls[20].request.input).toEqual([
        nextMarker,
        user('question 21'),
      ]);
    },
  );

  async function setupReplay(
    Session = OpenAIResponsesCompactionSession,
    underlyingSession = new MemorySession({ initialItems: texts.map(user) }),
  ) {
    const session = new Session({
      underlyingSession,
      client: {
        responses: { compact: async () => ({ output: compacted }) },
      } as any,
      compactionMode: 'input',
      replayRetainedUserMessages: true,
      shouldTriggerCompaction: () => false,
    });
    await session.runCompaction({ force: true });
    const model = new ScriptedModel([
      [assistantMessage('done')],
      [assistantMessage('done')],
    ]);
    const agent = new Agent({ name: 'Inventory', model });
    const runner = new Runner({ tracingDisabled: true });
    return { session, model, agent, runner };
  }

  it.each([false, true])(
    'replays retained users after steering the first request (stream=%s)',
    async (stream) => {
      const { session, agent, runner } = await setupReplay();
      const inputQueue = new RunInputQueue();
      class Interruptible extends ScriptedModel {
        getLiveInputMode() {
          return 'steer' as const;
        }
      }
      const model = new Interruptible([
        modelResponder(async ({ request }) => {
          inputQueue.steer('correction');
          request.signal!.throwIfAborted();
          return [];
        }),
        [assistantMessage('updated')],
      ]);
      agent.model = model;
      const options = { inputQueue, session };
      const result = stream
        ? await runner.run(agent, 'task', { ...options, stream: true })
        : await runner.run(agent, 'task', options);
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('updated');
      expect(model.calls[0].request.input).toMatchObject([
        ...retained,
        marker,
        { content: 'task' },
      ]);
      expect(model.calls[1].request.input).toMatchObject([
        ...retained,
        marker,
        { content: 'task' },
        { content: 'correction' },
      ]);
    },
  );

  it.each([
    { replay: undefined, stream: false },
    { replay: true, stream: false },
    { replay: true, stream: true },
  ])(
    'replays retained users only to the model and guardrail when enabled (replay=$replay, stream=$stream)',
    async ({ replay, stream }) => {
      const requests: OpenAI.Responses.ResponseCreateParams[] = [];
      // Use the client's fetch boundary to check the serialized Responses input.
      const client = new OpenAI({
        apiKey: 'test-key',
        fetch: async (url, init) => {
          if (new URL(String(url)).pathname.endsWith('/responses/compact')) {
            return Response.json({
              object: 'response.compaction',
              output: compacted,
            });
          }
          const body = JSON.parse(init!.body as string);
          requests.push(body);
          const response = {
            id: `resp_${requests.length}`,
            object: 'response',
            status: 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                id: `msg_${requests.length}`,
                status: 'completed',
                content: [
                  { type: 'output_text', text: 'Done.', annotations: [] },
                ],
              },
            ],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          };
          if (!body.stream) return Response.json(response);
          const event = {
            type: 'response.completed',
            sequence_number: 0,
            response,
          };
          return new Response(
            `event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,
            {
              headers: { 'content-type': 'text/event-stream' },
            },
          );
        },
      });
      const session = new OpenAIResponsesCompactionSession({
        client,
        underlyingSession: new MemorySession(),
        compactionMode: 'input',
        shouldTriggerCompaction: () => requests.length === 1,
        ...(replay === undefined ? {} : { replayRetainedUserMessages: replay }),
      });
      const guardrailInputs: unknown[] = [];
      const guardrailModel = new ScriptedModel([
        [assistantMessage('ok')],
        [assistantMessage('ok')],
      ]);
      const guardrailAgent = new Agent({
        name: 'Check',
        model: guardrailModel,
      });
      const runner = new Runner({ tracingDisabled: true });
      const agent = new Agent({
        name: 'Inventory',
        model: new OpenAIResponsesModel(client, 'gpt-5'),
        inputGuardrails: [
          {
            name: 'Record input',
            runInParallel: stream,
            execute: async ({ input, context }) => {
              guardrailInputs.push(input);
              if (stream) {
                const check = await runner.run(guardrailAgent, input, {
                  context,
                  stream: true,
                });
                await check.completed;
              } else {
                await runner.run(guardrailAgent, input, { context });
              }
              return { tripwireTriggered: false, outputInfo: null };
            },
          },
        ],
      });
      await runner.run(agent, texts.map(user), { session });
      expect(await session.getItems()).toEqual(compacted);

      const question = 'Continue with the lookup.';
      const result = stream
        ? await runner.run(agent, question, { session, stream: true })
        : await runner.run(agent, question, { session });
      if ('completed' in result) await result.completed;
      const originalInput = [marker, user(question)];
      expect(requests[1].input).toEqual([
        ...(replay
          ? retained.map(({ role, content }) => ({ role, content }))
          : []),
        marker,
        { role: 'user', content: question },
      ]);
      expect(guardrailInputs[1]).toEqual([
        ...(replay ? retained : []),
        ...originalInput,
      ]);
      expect(guardrailModel.calls[1].request.input).toEqual(guardrailInputs[1]);
      expect(result.input).toEqual(originalInput);
      expect(result.state.toJSON().originalInput).toEqual(originalInput);
      expect(await session.getItems()).toEqual([
        ...compacted,
        user(question),
        expect.objectContaining({ role: 'assistant', id: 'msg_2' }),
      ]);
    },
  );

  it.each([
    { guarded: true, stream: false },
    { guarded: true, stream: true },
    { guarded: false, stream: false },
  ])(
    'checks compacted history on handoff (guarded=$guarded, stream=$stream)',
    async ({ guarded, stream }) => {
      const { session, runner } = await setupReplay();
      const create = vi.fn().mockResolvedValue({
        id: 'resp_done',
        output: [assistantMessage('done')],
      });
      const client = { responses: { create } } as unknown as OpenAI;
      const target = new Agent({
        name: 'Target',
        model: new OpenAIResponsesModel(client, 'test'),
        inputGuardrails: [
          {
            name: 'allow',
            execute: async () => ({
              tripwireTriggered: false,
              outputInfo: null,
            }),
          },
        ],
      });
      const source = new Agent({
        name: 'Source',
        model: new ScriptedModel([
          [functionCall('transfer_to_Target', '{}', { callId: 'transfer' })],
        ]),
        handoffs: [target],
      });
      const output = startRun(runner, source, stream, {
        session,
        runHandoffInputGuardrails: guarded,
      }).then(async (result) => {
        if ('completed' in result) await result.completed;
        return result.finalOutput;
      });
      if (guarded) {
        await expect(output).rejects.toThrow(/guarded handoff.*compaction/);
        expect(create).not.toHaveBeenCalled();
      } else {
        await expect(output).resolves.toBe('done');
        expect(create.mock.calls[0][0].input).toContainEqual(marker);
      }
    },
  );

  it('lets a blocking agent check retained users without enabling replay outside the guardrail', async () => {
    const { session, model, runner } = await setupReplay();
    const checkModel = new ScriptedModel([
      {
        type: 'responder',
        respond: ({ request }) => [
          assistantMessage(
            JSON.stringify(request.input).includes(texts[0]) ? 'stop' : 'ok',
          ),
        ],
      },
      [assistantMessage('ok')],
    ]);
    const check = new Agent({ name: 'Check inventory', model: checkModel });
    let savedInput: string | AgentInputItem[] = [];
    const agent = new Agent({
      name: 'Inventory',
      model,
      inputGuardrails: [
        {
          name: 'Review lookup',
          runInParallel: false,
          execute: async ({ input, context }) => {
            savedInput = input;
            const result = await runner.run(check, input, { context });
            return {
              tripwireTriggered: result.finalOutput === 'stop',
              outputInfo: null,
            };
          },
        },
      ],
    });
    await expect(
      runner.run(agent, 'Continue', { session }),
    ).rejects.toBeInstanceOf(InputGuardrailTripwireTriggered);
    expect(model.calls).toHaveLength(0);
    expect(await session.getItems()).toEqual(compacted);
    await runner.run(check, savedInput);
    expect(checkModel.calls[1].request.input).toEqual([
      marker,
      user('Continue'),
    ]);
  });

  async function setupAutomaticReplay(
    maxRollbackItems: number | undefined,
    underlyingSession = new MemorySession(),
  ) {
    const compact = vi.fn().mockResolvedValue({ output: compacted });
    const session = new OpenAIResponsesCompactionSession({
      underlyingSession,
      client: { responses: { compact } } as any,
      compactionMode: 'input',
      replayRetainedUserMessages: true,
      maxRollbackItems,
      shouldTriggerCompaction: () => true,
    });
    const reply = assistantMessage('done');
    const model = new ScriptedModel([[assistantMessage('first')], [reply]]);
    const agent = new Agent({ name: 'Inventory', model });
    const runner = new Runner({ tracingDisabled: true });
    await runner.run(agent, texts.map(user), { session });
    expect(await session.getItems()).toEqual(compacted);
    return { session, compact, model, reply, agent, runner };
  }

  it.each([false, true])(
    'returns the saved answer when retained replay exceeds the rollback budget (stream=%s)',
    async (stream) => {
      const { session, compact, model, reply, agent, runner } =
        await setupAutomaticReplay(4);
      const result = await startRun(runner, agent, stream, { session });
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      expect(model.calls.map((call) => call.request.input)).toEqual([
        texts.map(user),
        [...compacted, user('hello')],
      ]);
      await expect(session.runCompaction({ force: true })).rejects.toThrow(
        'exceeds maxRollbackItems',
      );
      expect(compact).toHaveBeenCalledTimes(1);
      expect(await session.getItems()).toEqual([
        ...compacted,
        user('hello'),
        reply,
      ]);
    },
  );

  it.each([5, undefined])(
    'compacts replayed history at the rollback limit or without one (budget=%s)',
    async (budget) => {
      const { session, compact, agent, runner } =
        await setupAutomaticReplay(budget);
      const result = await runner.run(agent, 'hello', { session });
      expect(result.finalOutput).toBe('done');
      expect(compact).toHaveBeenCalledTimes(2);
      expect(await session.getItems()).toEqual(compacted);
    },
  );

  class ExpiringSession extends MemorySession {
    expired = 0;
    override async clearSession() {
      await super.clearSession();
      this.expired = 0;
    }
    override async getItems(limit?: number) {
      const items = (await super.getItems()).slice(this.expired);
      return limit === undefined
        ? items
        : items.slice(Math.max(0, items.length - limit));
    }
  }

  it('keeps filtered turns until the full active history is covered', async () => {
    const archived = [retained[0], assistantMessage('saved')];
    const visible = user('earlier');
    const store = new MemorySession({
      initialItems: [...archived, marker, visible],
    });
    const { session, runner, compact, decision } = setup(store, 'input');
    const next = { ...marker, id: 'cmp_next' };
    compact.mockResolvedValue({ output: [next] });
    const first = assistantMessage('first');
    const second = assistantMessage('second');
    const agent = new Agent({
      name: 'Chat',
      model: new ScriptedModel([[first], [second]]),
    });
    await runner.run(agent, 'hello', {
      session,
      callModelInputFilter: ({ modelData }) => ({
        ...modelData,
        input: [marker, user('hello')],
      }),
    });
    expect(compact).not.toHaveBeenCalled();
    await runner.run(agent, 'again', { session });
    expect(decision).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionItems: [
          ...archived,
          marker,
          visible,
          user('hello'),
          first,
          user('again'),
          second,
        ],
        compactionCandidateItems: [first, second],
      }),
    );
    expect(compact.mock.calls[0][0].input[1]).toMatchObject({
      role: 'user',
      content: 'earlier',
    });
    expect(await store.getItems()).toEqual([...archived, next]);
  });

  it.each([1, 2])(
    'replays only a fully verified replacement after %i archived rows expire',
    async (expired) => {
      const store = new ExpiringSession({ initialItems: compacted });
      const next = { ...marker, id: 'cmp_next' };
      const fresh = {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }],
      } satisfies AgentInputItem;
      const started = deferred();
      const proceed = deferred();
      const compact = vi.fn(async () => {
        started.resolve();
        await proceed.promise;
        return { output: [fresh, next] };
      });
      const session = new OpenAIResponsesCompactionSession({
        client: { responses: { compact } } as any,
        underlyingSession: store,
        replayRetainedUserMessages: true,
        shouldTriggerCompaction: () => compact.mock.calls.length === 0,
      });
      const runner = new Runner({ tracingDisabled: true });
      const model = new ScriptedModel([
        [assistantMessage('one')],
        [assistantMessage('two')],
      ]);
      const agent = new Agent({ name: 'Chat', model });
      const pending = runner.run(agent, 'hello', { session });
      await started.promise;
      store.expired = expired;
      proceed.resolve();
      await pending;
      const surviving = retained.slice(expired);
      expect(await store.getItems()).toEqual([...surviving, fresh, next]);
      await runner.run(agent, 'again', { session });
      expect(model.calls[1].request.input).toEqual([
        ...(surviving.length ? [] : [fresh]),
        next,
        user('again'),
      ]);
    },
  );

  it('restores archived content when the failed replacement consumes the batch', async () => {
    const failure = new Error('replacement failed');
    const next = { ...marker, id: 'cmp_next' };
    class ConsumingSession extends MemorySession {
      override async addItems(items: AgentInputItem[]) {
        if (
          items.some(
            (item) => item.type === 'compaction' && item.id === next.id,
          )
        ) {
          const first = items[0];
          if (first.type === 'message' && Array.isArray(first.content))
            first.content.splice(0);
          throw failure;
        }
        await super.addItems(items);
      }
    }
    const store = new ConsumingSession({ initialItems: compacted });
    const { session, runner, compact } = setup(store, 'input');
    compact.mockResolvedValue({ output: [next] });
    const reply = assistantMessage('done');
    const agent = new Agent({
      name: 'Chat',
      model: new ScriptedModel([[reply]]),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(runner.run(agent, 'hello', { session })).rejects.toBe(
        failure,
      );
    } finally {
      warn.mockRestore();
    }
    expect(await store.getItems()).toEqual([
      ...compacted,
      user('hello'),
      reply,
    ]);
  });

  const invalidImage = {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_image' }],
  };
  it.each([
    {
      name: 'initial image',
      history: [],
      output: [invalidImage, marker],
      error: 'Compaction input_image item missing',
    },
    {
      name: 'retained image',
      history: compacted,
      output: [invalidImage, marker],
      error: 'Compaction input_image item missing',
    },
    {
      name: 'replacement marker',
      history: compacted,
      output: [{ type: 'compaction', id: 'cmp_invalid' }],
      error: 'missing encrypted_content',
    },
  ])(
    'preserves history and records usage once for an invalid $name',
    async ({ history, output, error }) => {
      const store = new MemorySession({ initialItems: history });
      const clear = vi.spyOn(store, 'clearSession');
      const { session, runner, compact } = setup(store, 'input');
      compact.mockResolvedValue({
        output,
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      });
      const reply = assistantMessage('done');
      const agent = new Agent({
        name: 'Chat',
        model: new ScriptedModel([[reply]]),
      });
      const context = new RunContext();
      await expect(
        runner.run(agent, 'hello', { session, context }),
      ).rejects.toThrow(error);
      expect(clear).not.toHaveBeenCalled();
      expect(await store.getItems()).toEqual([
        ...history,
        user('hello'),
        reply,
      ]);
      expect(
        context.usage.requestUsageEntries?.filter(
          (entry) => entry.endpoint === 'responses.compact',
        ),
      ).toEqual([expect.objectContaining({ totalTokens: 7 })]);
    },
  );

  it('keeps the surviving history if the marker expires during compaction', async () => {
    const store = new ExpiringSession({ initialItems: compacted });
    const { session, runner, compact } = setup(store, 'input');
    compact.mockImplementationOnce(async () => {
      store.expired = compacted.length;
      return {
        output: [{ ...marker, id: 'cmp_stale' }],
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      };
    });
    const reply = assistantMessage('done');
    const agent = new Agent({
      name: 'Chat',
      model: new ScriptedModel([[reply]]),
    });
    const result = await runner.run(agent, 'hello', { session });
    expect(result.runContext.usage.requestUsageEntries).toContainEqual(
      expect.objectContaining({
        endpoint: 'responses.compact',
        totalTokens: 7,
      }),
    );
    expect(await session.getItems()).toEqual([user('hello'), reply]);
  });

  it('uses full input for manual compaction after a declined automatic request', async () => {
    const compact = vi.fn().mockResolvedValue({ output: [marker] });
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession: new MemorySession({ initialItems: compacted }),
      maxRollbackItems: 5,
      shouldTriggerCompaction: () => false,
    });
    const runner = new Runner({ tracingDisabled: true });
    const agent = new Agent({
      name: 'Chat',
      model: new ScriptedModel([[assistantMessage('one')]]),
    });
    await runner.run(agent, 'hello', { session });
    await session.runCompaction({ force: true });
    expect(compact.mock.calls[0][0].input).toHaveLength(5);
    expect(compact.mock.calls[0][0].input[2]).toEqual(marker);
  });

  it('skips an oversized automatic replacement without losing the saved answer', async () => {
    const compact = vi.fn();
    const session = new OpenAIResponsesCompactionSession({
      client: { responses: { compact } } as any,
      underlyingSession: new MemorySession({ initialItems: compacted }),
      maxRollbackItems: 4,
      shouldTriggerCompaction: () => true,
    });
    const runner = new Runner({ tracingDisabled: true });
    const reply = assistantMessage('one');
    const agent = new Agent({
      name: 'Chat',
      model: new ScriptedModel([[reply]]),
    });
    const result = await runner.run(agent, 'hello', { session });
    expect(result.finalOutput).toBe('one');
    expect(compact).not.toHaveBeenCalled();
    expect(await session.getItems()).toEqual([
      ...compacted,
      user('hello'),
      reply,
    ]);
  });

  it.each(['manual', 'automatic'])(
    'keeps surviving rows when input expires during the first %s compaction',
    async (mode) => {
      const store = new ExpiringSession({ initialItems: [retained[0]] });
      const {
        session,
        runner,
        compact,
        compacted: replacement,
      } = setup(store, 'input');
      const reply = assistantMessage('done');
      compact.mockImplementationOnce(async () => {
        store.expired = 1;
        return {
          output: compacted,
          usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
        };
      });

      if (mode === 'manual') {
        await session.addItems([user(texts[1]), reply]);
        const result = await session.runCompaction({ force: true });
        expect(result?.usage.totalTokens).toBe(10);
      } else {
        const agent = new Agent({
          name: 'Inventory',
          model: new ScriptedModel([[reply]]),
        });
        const result = await runner.run(agent, texts[1], { session });
        expect(result.finalOutput).toBe('done');
        expect(result.runContext.usage.totalTokens).toBe(10);
      }

      expect(compact.mock.calls[0][0].input[0]).toMatchObject({
        role: 'user',
        content: retained[0].content,
      });
      expect(await session.getItems()).toEqual([user(texts[1]), reply]);

      await session.runCompaction({ force: true });
      expect(compact.mock.calls[1][0].input).toMatchObject([
        { role: 'user', content: texts[1] },
        { role: 'assistant' },
      ]);
      expect(await session.getItems()).toEqual([replacement]);
    },
  );

  it('reloads surviving history for manual compaction after an over-budget replay skip', async () => {
    const store = new ExpiringSession();
    const { session, compact, agent, runner } = await setupAutomaticReplay(
      4,
      store,
    );
    const result = await runner.run(agent, 'hello', { session });
    expect(result.finalOutput).toBe('done');
    expect(compact).toHaveBeenCalledTimes(1);

    store.expired = retained.length;
    await session.runCompaction({ force: true });
    expect(compact.mock.calls[1][0].input).toMatchObject([
      marker,
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: [{ type: 'output_text', text: 'done' }],
      },
    ]);
  });

  it('keeps the budget error when retained users expired before the run', async () => {
    const store = new ExpiringSession();
    const { session, compact, model, reply, agent, runner } =
      await setupAutomaticReplay(3, store);
    store.expired = retained.length;
    const input = [user('next'), user('continue')];
    await expect(runner.run(agent, input, { session })).rejects.toThrow(
      'exceeds maxRollbackItems',
    );
    expect(model.calls[1].request.input).toEqual([marker, ...input]);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(await session.getItems()).toEqual([marker, ...input, reply]);
  });

  it('keeps the session callback authoritative over marker-first history', async () => {
    const { session, model, agent, runner } = await setupReplay();
    await runner.run(agent, 'next', {
      session,
      sessionInputCallback: (history, input) => {
        expect(history).toEqual([marker]);
        return input;
      },
    });
    expect(model.calls[0].request.input).toEqual([user('next')]);
  });

  it('keeps the model filter authoritative over marker-first input', async () => {
    const { session, model, agent, runner } = await setupReplay();
    await runner.run(agent, 'next', {
      session,
      callModelInputFilter: ({ modelData }) => {
        expect(modelData.input).toEqual([marker, user('next')]);
        return { ...modelData, input: modelData.input.slice(1) };
      },
    });
    expect(model.calls[0].request.input).toEqual([user('next')]);
  });

  it.each(['remove', 'replace'])(
    'honors an overridden history read that changes the prefix (%s)',
    async (edit) => {
      class EditedSession extends OpenAIResponsesCompactionSession {
        override async getItemsWithCompactionOwnership() {
          const read = await super.getItemsWithCompactionOwnership();
          if (edit === 'remove') read.items.shift();
          else read.items[0] = user('replacement');
          read.items[read.items.length - 1] = user('selected suffix');
          return read;
        }
      }
      const { session, model, agent, runner } =
        await setupReplay(EditedSession);
      await session.addItems([user('stored suffix')]);
      await runner.run(agent, 'next', { session });
      expect(model.calls[0].request.input).toEqual([
        marker,
        user('selected suffix'),
        user('next'),
      ]);
    },
  );

  it.each(['replacement', 'append', 'inline'])(
    'captures %s before the backing store consumes the batch',
    async (mode) => {
      class ConsumingStore extends MemorySession {
        consume = mode === 'replacement';
        override async addItems(items: AgentInputItem[]) {
          await super.addItems(this.consume ? items.splice(0) : items);
        }
        override async getItems(limit?: number) {
          return super.getItems(limit ?? (mode === 'inline' ? 3 : undefined));
        }
      }
      const store = new ConsumingStore({ initialItems: texts.map(user) });
      const { session, model, agent, runner } = await setupReplay(
        OpenAIResponsesCompactionSession,
        store,
      );
      store.consume = true;
      if (mode === 'inline') await session.addItems([...compacted]);
      if (mode === 'append') await session.addItems([user('suffix')]);
      await runner.run(agent, 'next', { session });
      expect(model.calls[0].request.input).toEqual([
        ...(mode === 'inline' ? [marker] : compacted),
        ...(mode === 'append' ? [user('suffix')] : []),
        user('next'),
      ]);
    },
  );

  it('retires the retained window after popping and re-adding the same marker', async () => {
    const { session, model, agent, runner } = await setupReplay();
    const popped = await session.popItem();
    await session.addItems([popped!]);
    await runner.run(agent, 'next', { session });
    expect(model.calls[0].request.input).toEqual([marker, user('next')]);
  });

  it('keeps overlapping selections separate when they share retained rows', async () => {
    const started = deferred();
    const proceed = deferred();
    let shared: AgentInputItem[] | undefined;
    class OverlappingSession extends OpenAIResponsesCompactionSession {
      override async getItemsWithCompactionOwnership() {
        const read = await super.getItemsWithCompactionOwnership();
        if (!shared) {
          shared = read.items.slice();
          read.items.shift();
          started.resolve();
          await proceed.promise;
        } else {
          read.items = shared.slice();
        }
        return read;
      }
    }
    const { session, model, agent, runner } =
      await setupReplay(OverlappingSession);
    const first = runner.run(agent, 'first', { session });
    await started.promise;
    try {
      await runner.run(agent, 'second', { session });
    } finally {
      proceed.resolve();
    }
    await first;
    expect(model.calls[0].request.input).toEqual([
      ...compacted,
      user('second'),
    ]);
    expect(model.calls[1].request.input).toEqual([marker, user('first')]);
  });
});

describe('Runner compaction model visibility', () => {
  it('retains a function call until a later exchange covers its result', async () => {
    const { session, runner, compact, compacted } = setup();
    const agent = new Agent({
      name: 'approval',
      model: new ScriptedModel([
        [functionCall('lookup', '{}', { callId: 'lookup-1' })],
        [assistantMessage('resolved')],
        [assistantMessage('done')],
      ]),
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up a record.',
          parameters: z.object({}),
          needsApproval: true,
          execute: () => 'found',
        }),
      ],
      modelSettings: { store: false },
    });
    const paused = await runner.run(agent, 'hello', { session });
    expect(paused.interruptions).toHaveLength(1);
    expect(compact).not.toHaveBeenCalled();
    expect(await session.getItems()).toEqual([
      user('hello'),
      expect.objectContaining({ type: 'function_call', callId: 'lookup-1' }),
    ]);
    paused.state.approve(paused.interruptions[0]);
    const restored = await RunState.fromString(agent, paused.state.toString());
    await runner.run(agent, restored, { session });
    await runner.run(agent, 'again', { session });
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0][0].input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'function_call', call_id: 'lookup-1' }),
        expect.objectContaining({
          type: 'function_call_output',
          call_id: 'lookup-1',
        }),
      ]),
    );
    expect(await session.getItems()).toEqual([compacted]);
  });

  const approvalShell = () =>
    shellTool({
      needsApproval: true,
      shell: {
        run: async () => ({
          output: [
            {
              stdout: 'ok',
              stderr: '',
              outcome: { type: 'exit', exitCode: 0 },
            },
          ],
        }),
      },
    });

  const localApprovalCases = [
    {
      approvalTool: approvalShell(),
      call: {
        type: 'shell_call',
        callId: 'call-1',
        status: 'in_progress',
        action: { commands: ['ls'] },
      },
      outputType: 'shell_call_output',
    },
    {
      approvalTool: applyPatchTool({
        needsApproval: true,
        editor: {
          createFile: async () => ({ status: 'completed' }),
          updateFile: async () => ({ status: 'completed' }),
          deleteFile: async () => ({ status: 'completed' }),
        },
      }),
      call: {
        type: 'apply_patch_call',
        callId: 'call-1',
        status: 'completed',
        operation: { type: 'update_file', path: 'README.md', diff: '+b\n' },
      },
      outputType: 'apply_patch_call_output',
    },
    {
      approvalTool: computerTool({
        needsApproval: true,
        computer: {
          environment: 'mac',
          dimensions: [1, 1],
          screenshot: async () => 'img',
          click: async () => {},
          doubleClick: async () => {},
          drag: async () => {},
          keypress: async () => {},
          move: async () => {},
          scroll: async () => {},
          type: async () => {},
          wait: async () => {},
        },
      }),
      call: {
        type: 'computer_call',
        callId: 'call-1',
        status: 'completed',
        action: { type: 'screenshot' },
      },
      outputType: 'computer_call_output',
    },
  ] as const;
  it.each(localApprovalCases)(
    'retains an approval-paused $call.type until a later exchange covers its output',
    async ({ approvalTool, call, outputType }) => {
      const { session, runner, compact, compacted } = setup();
      const agent = new Agent({
        name: 'approval',
        model: new ScriptedModel([
          [call as AgentInputItem],
          [assistantMessage('resolved')],
          [assistantMessage('done')],
        ]),
        tools: [approvalTool],
        modelSettings: { store: false },
      });
      const paused = await runner.run(agent, 'hello', { session });
      expect(paused.interruptions).toHaveLength(1);
      expect(compact).not.toHaveBeenCalled();
      expect(await session.getItems()).toEqual([
        user('hello'),
        expect.objectContaining({ type: call.type, callId: 'call-1' }),
      ]);
      paused.state.approve(paused.interruptions[0]);
      const restored = await RunState.fromString(
        agent,
        paused.state.toString(),
      );
      await runner.run(agent, restored, { session });
      await runner.run(agent, 'again', { session });
      expect(compact).toHaveBeenCalledTimes(1);
      expect(compact.mock.calls[0][0].input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: call.type, call_id: 'call-1' }),
          expect.objectContaining({ type: outputType, call_id: 'call-1' }),
        ]),
      );
      expect(await session.getItems()).toEqual([compacted]);
    },
  );

  const marker = {
    type: 'compaction' as const,
    id: 'cmp_1',
    encrypted_content: 'synthetic',
  };
  const shellCall = (callId: string) => ({
    type: 'shell_call' as const,
    callId,
    status: 'in_progress' as const,
    action: { commands: ['ls'] },
  });
  const localShell = (...items: AgentInputItem[]) =>
    new Agent({
      name: 'local',
      model: new ScriptedModel([items, [assistantMessage('done')]]),
      tools: [approvalShell()],
      modelSettings: { store: false },
    });
  const otherAgent = () =>
    new Agent({
      name: 'other',
      model: new ScriptedModel([[assistantMessage('later')]]),
      modelSettings: { store: false },
    });

  it.each(['append', 'replace', 'replace with fresh IDs'] as const)(
    'allows compaction of a hosted call after a same-ID local shell write fails (%s)',
    async (operation) => {
      const freshIds = operation === 'replace with fresh IDs';
      class FailOnce extends MemorySession {
        fail = false;
        private messageId = 0;
        prepareHistoryItemsForPersistenceComparison(items: AgentInputItem[]) {
          return items.map((item) => {
            if (item.type !== 'message' || item.role !== 'assistant')
              return item;
            const { id: _id, ...message } = item;
            return message;
          });
        }
        override async addItems(items: AgentInputItem[]) {
          if (this.fail && items.some((item) => item.type === 'shell_call')) {
            this.fail = false;
            throw new Error('write failed');
          }
          await super.addItems(
            items.map((item) =>
              freshIds && item.type === 'message' && item.role === 'assistant'
                ? { ...item, id: 'backend-' + ++this.messageId }
                : item,
            ),
          );
        }
      }
      const runner = new Runner({ tracingDisabled: true });
      const session = new FailOnce();
      const hosted = new Agent({
        name: 'Hosted',
        tools: [shellTool({ environment: { type: 'container_auto' } })],
        model: new ScriptedModel([
          [shellCall('same')],
          [assistantMessage('waiting')],
        ]),
      });
      await runner.run(hosted, 'start', { session });
      const before = await session.getItems();
      expect(before).toContainEqual(shellCall('same'));
      session.fail = true;
      const call = shellCall('same');
      const local =
        operation !== 'append' ? localShell(marker, call) : localShell(call);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(runner.run(local, 'local', { session })).rejects.toThrow(
          'write failed',
        );
        if (operation !== 'append')
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('Restored session history'),
            expect.anything(),
          );
      } finally {
        warn.mockRestore();
      }
      expect(await session.getItems()).toEqual(
        freshIds
          ? [
              ...before.slice(0, -1),
              assistantMessage('waiting', { id: 'backend-2' }),
            ]
          : before,
      );
      const done = assistantMessage('finished');
      const model = new ScriptedModel([
        [marker, done],
        [assistantMessage('next answer')],
      ]);
      const agent = new Agent({ name: 'Compacting', model });
      await runner.run(agent, 'next', { session });
      const compacted = [
        marker,
        freshIds ? { ...done, id: 'backend-3' } : done,
      ];
      expect(await session.getItems()).toEqual(compacted);
      await runner.run(agent, [user('again')], { session });
      expect(model.calls[1].request.input).toEqual([
        ...compacted,
        user('again'),
      ]);
    },
  );

  it.each([true, false])(
    'checks uncertain Conversations shell calls in SDK history (committed=%s)',
    async (committed) => {
      // Exercise the adapter's wire conversion and a lost create acknowledgement.
      const records: { type: string; id: string }[] = [];
      const session = new OpenAIConversationsSession({
        conversationId: 'conv',
        client: {
          conversations: {
            items: {
              list: (_id: string, query: { order: string }) =>
                query.order === 'desc'
                  ? records.slice().reverse()
                  : records.slice(),
              create: async (
                _id: string,
                body: { items: { type: string }[] },
              ) => {
                const pause = body.items.some(
                  (item) => item.type === 'shell_call',
                );
                if (!pause || committed) {
                  for (const item of body.items)
                    records.push({ ...item, id: 'item_' + records.length });
                }
                if (pause) throw new Error('lost acknowledgement');
              },
            },
          },
        } as any,
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(
        localShell(shellCall('pending')),
        [user('local')],
        { session, stream: true },
      );
      await expect(paused.completed).rejects.toThrow('lost acknowledgement');
      const model = new ScriptedModel([
        [marker, assistantMessage('done')],
        [assistantMessage('next answer')],
      ]);
      const other = new Agent({ name: 'Other', model });
      await runner.run(other, [user('other')], { session });
      expect(records.some((item) => item.type === 'compaction')).toBe(
        !committed,
      );
      await runner.run(other, [user('next')], { session });
      expect(model.calls[1].request.input).toContainEqual(
        expect.objectContaining(
          committed
            ? { type: 'shell_call', callId: 'pending' }
            : { type: 'compaction' },
        ),
      );
    },
  );

  it('protects a streamed shell pause after its append lost acknowledgement', async () => {
    class LostAck extends MemorySession {
      override async addItems(items: AgentInputItem[]) {
        await super.addItems(items);
        if (items.some((item) => item.type === 'shell_call'))
          throw new Error('append failed');
      }
    }
    const runner = new Runner({ tracingDisabled: true });
    const session = new LostAck();
    const local = localShell(shellCall('pending'));
    const paused = await runner.run(local, 'local', { session, stream: true });
    await expect(paused.completed).rejects.toThrow('append failed');
    const before = await session.getItems();
    expect(before).toContainEqual(shellCall('pending'));
    const waiting = assistantMessage('waiting');
    const model = new ScriptedModel([[marker, waiting]]);
    await runner.run(new Agent({ name: 'Compacting', model }), 'other', {
      session,
    });
    expect(await session.getItems()).toEqual([
      ...before,
      user('other'),
      waiting,
    ]);
  });

  it('protects a pending shell call and rolls back a failed replacement after approval', async () => {
    class FailReplacement extends MemorySession {
      override async addItems(items: AgentInputItem[]) {
        if (items[0]?.type === 'compaction')
          throw new Error('replacement failed');
        return super.addItems(items);
      }
    }
    const { session, runner, compact, decision } = setup(new FailReplacement());
    const local = localShell(shellCall('call-1'));
    const paused = await runner.run(local, 'hello', {
      session,
    });
    expect(paused.interruptions).toHaveLength(1);
    const pending = await session.getItems();
    const replace = new Agent({
      name: 'replace',
      model: new ScriptedModel([
        [marker, assistantMessage('waiting')],
        [marker, assistantMessage('new')],
      ]),
    });
    await runner.run(replace, 'other', { session });
    expect(await session.getItems()).toMatchObject([
      ...pending,
      { role: 'user', content: 'other' },
      assistantMessage('waiting'),
    ]);
    expect(compact).not.toHaveBeenCalled();

    // Keep the completed pair in storage for the rollback check.
    decision.mockReturnValue(false);
    paused.state.approve(paused.interruptions[0]);
    await runner.run(local, paused.state, { session });
    const before = await session.getItems();
    expect(before).toContainEqual(
      expect.objectContaining({ type: 'shell_call_output' }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(runner.run(replace, 'replace', { session })).rejects.toThrow(
        'replacement failed',
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Restored session history'),
        expect.anything(),
      );
    } finally {
      warn.mockRestore();
    }
    expect(await session.getItems()).toEqual(before);
  });

  it.each([false, true])(
    'remembers outstanding approvals after resuming on a new wrapper (partial approval=%s)',
    async (approveFirst) => {
      const store = new MemorySession();
      const first = setup(store);
      const local = localShell(shellCall('a'), shellCall('b'));
      const paused = await first.runner.run(local, 'hello', {
        session: first.session,
      });
      const state = await RunState.fromString(local, paused.state.toString());
      if (approveFirst) state.approve(state.getInterruptions()[0]);
      const { session, runner, compact } = setup(store);
      const resumed = await runner.run(local, state, { session });
      expect(resumed.interruptions).toHaveLength(approveFirst ? 1 : 2);
      await runner.run(otherAgent(), 'another turn', { session });
      expect(compact).not.toHaveBeenCalled();
    },
  );

  it.each(['clear', 'compact'] as const)(
    'permits a hosted shell to reuse a past local call ID after %s',
    async (mode) => {
      const { session, runner, compact } = setup();
      const local = localShell(shellCall('call-1'));
      const paused = await runner.run(local, 'hello', { session });
      expect(paused.interruptions).toHaveLength(1);
      if (mode === 'clear') await session.clearSession();
      else {
        paused.state.approve(paused.interruptions[0]);
        await runner.run(local, paused.state, { session });
        expect(compact).toHaveBeenCalledTimes(1);
      }
      const hosted = new Agent({
        name: 'hosted',
        model: new ScriptedModel([
          [shellCall('call-1')],
          [assistantMessage('done')],
        ]),
        tools: [shellTool({ environment: { type: 'container_auto' } })],
        modelSettings: { store: false },
      });
      await runner.run(hosted, 'again', { session });
      expect(compact).toHaveBeenCalledTimes(mode === 'clear' ? 1 : 2);
    },
  );

  class RollingSession extends MemorySession {
    constructor(
      private capacity: number,
      private window?: number,
    ) {
      super();
    }
    override async getItems(limit?: number) {
      return super.getItems(limit ?? this.window);
    }
    override async addItems(items: AgentInputItem[]) {
      const kept = [...(await super.getItems()), ...items].slice(
        -this.capacity,
      );
      await super.clearSession();
      return super.addItems(kept);
    }
  }

  it.each([1, 2])(
    'uses the stored replacement for the next manual compaction (capacity=%i)',
    async (capacity) => {
      const { session, compact, decision } = setup(
        new RollingSession(capacity),
        'input',
      );
      const first = assistantMessage('first');
      const last = assistantMessage('last');
      compact.mockResolvedValueOnce({ output: [first, last] });
      await session.addItems([user('hello')]);
      await session.runCompaction({ force: true });

      const expected = capacity === 1 ? [last] : [first, last];
      expect(await session.getItems()).toEqual(expected);
      await session.runCompaction();

      expect(decision).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionItems: expected,
          compactionCandidateItems: expected,
        }),
      );
      expect(compact.mock.calls[1][0].input).toMatchObject(expected);
    },
  );

  it('refuses forced compaction when a default read hides part of the replacement', async () => {
    const { session, compact } = setup(new RollingSession(2, 1), 'input');
    const output = [assistantMessage('first'), assistantMessage('last')];
    compact.mockResolvedValueOnce({ output });
    await session.addItems([user('hello')]);
    await session.runCompaction({ force: true });

    await expect(session.runCompaction({ force: true })).rejects.toThrow(
      'Manual compaction input may be incomplete',
    );
    expect(compact).toHaveBeenCalledTimes(1);
    expect(await session.getItems(2)).toEqual(output);
  });

  it('uses only the history retained by the store after an append', async () => {
    const { session, compact, compacted, decision } = setup(
      new RollingSession(2),
    );
    await session.addItems([user('expired'), user('retained')]);
    decision.mockReturnValueOnce(false);
    await session.runCompaction({ responseId: 'resp_old' });

    await session.addItems([user('new')]);
    await session.runCompaction();

    expect(decision).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionItems: [user('retained'), user('new')],
        compactionMode: 'input',
        responseId: undefined,
      }),
    );
    expect(compact.mock.calls[0][0].input).toMatchObject([
      { role: 'user', content: 'retained' },
      { role: 'user', content: 'new' },
    ]);
    expect(await session.getItems()).toEqual([compacted]);
  });

  it.each([false, true])(
    'keeps the approval pair when a guardrail defers the first session write (stream=%s)',
    async (stream) => {
      const { session, runner, compact, decision } = setup(
        new RollingSession(4),
      );
      decision.mockReturnValue(false);
      const local = new Agent({
        name: 'guarded',
        model: new ScriptedModel([
          [shellCall('call-1')],
          [assistantMessage('done')],
        ]),
        modelSettings: { store: false },
        tools: [approvalShell()],
        toolUseBehavior: 'stop_on_first_tool',
        outputGuardrails: [
          {
            name: 'accept',
            execute: async () => ({ tripwireTriggered: false, outputInfo: {} }),
          },
        ],
      });
      const paused = stream
        ? await runner.run(local, 'hello', { session, stream: true })
        : await runner.run(local, 'hello', { session });
      if ('completed' in paused) await paused.completed;
      expect(paused.interruptions).toHaveLength(1);
      expect(
        (await session.getItems()).some((item) => item.type === 'shell_call'),
      ).toBe(false);
      paused.state.approve(paused.interruptions[0]);
      const resumed = stream
        ? await runner.run(local, paused.state, { session, stream: true })
        : await runner.run(local, paused.state, { session });
      if ('completed' in resumed) await resumed.completed;
      expect(
        (await session.getItems()).slice(-3).map((item) => item.type),
      ).toEqual(['shell_call', 'shell_call_output', 'message']);
      decision.mockReturnValue(true);
      await runner.run(otherAgent(), 'next', { session });
      expect(compact).not.toHaveBeenCalled();
      expect((await session.getItems())[0]).toMatchObject({
        type: 'shell_call_output',
      });
    },
  );

  it.each([true, false])(
    'keeps the shell result paired when a default read window hides the paused call (approve=%s)',
    async (approve) => {
      const store = new RollingSession(4, 3);
      const first = setup(store);
      const local = localShell(shellCall('call-1'));
      const paused = await first.runner.run(local, 'hello', {
        session: first.session,
      });
      const filler = ['x', 'y', 'z'].map((text) => assistantMessage(text));
      await first.session.addItems(filler);
      expect(await store.getItems()).toEqual(filler);
      expect((await store.getItems(4))[0].type).toBe('shell_call');
      const state = await RunState.fromString(local, paused.state.toString());
      if (approve) state.approve(state.getInterruptions()[0]);
      else state.reject(state.getInterruptions()[0]);
      const { session, runner, compact } = setup(store);
      await runner.run(local, state, { session });
      await runner.run(otherAgent(), 'again', { session });
      expect((await store.getItems(4))[0].type).toBe('shell_call_output');
      expect(compact).not.toHaveBeenCalled();
    },
  );

  it.each(localApprovalCases)(
    'does not pair separate $call.type approvals that reuse a call ID after eviction',
    async ({ call, approvalTool, outputType }) => {
      const store = new RollingSession(7);
      const first = setup(store);
      const local = (name: string) =>
        new Agent({
          name,
          model: new ScriptedModel([
            [call as AgentInputItem],
            [assistantMessage('done')],
          ]),
          tools: [approvalTool],
          modelSettings: { store: false },
        });
      const a = local('a'),
        b = local('b');
      const pauseA = await first.runner.run(a, 'a', { session: first.session });
      await store.addItems([assistantMessage('x'), assistantMessage('y')]);
      const pauseB = await first.runner.run(b, 'b', { session: first.session });
      expect(pauseB.interruptions).toHaveLength(1);
      const restored = await RunState.fromString(a, pauseA.state.toString());
      restored.approve(restored.getInterruptions()[0]);
      const { session, runner, compact } = setup(store);
      await runner.run(a, restored, { session });
      await store.addItems([assistantMessage('pad')]);
      await runner.run(otherAgent(), 'again', { session });
      const remaining = await store.getItems();
      expect(remaining.filter((item) => item.type === call.type)).toHaveLength(
        1,
      );
      const storedOutputType =
        call.type === 'computer_call' ? 'computer_call_result' : outputType;
      expect(
        remaining.filter((item) => item.type === storedOutputType),
      ).toHaveLength(1);
      expect(compact).not.toHaveBeenCalled();
    },
  );

  it.each(localApprovalCases)(
    'omits local $call.type storage metadata from explicit manual compaction',
    async ({ call, approvalTool }) => {
      const { session, runner, compact } = setup();
      const local = new Agent({
        name: 'local',
        model: new ScriptedModel([[call as AgentInputItem]]),
        tools: [approvalTool],
        modelSettings: { store: false },
      });
      const paused = await runner.run(local, 'hello', { session });
      expect(paused.interruptions).toHaveLength(1);
      await session.runCompaction({ force: true, compactionMode: 'input' });
      expect(compact).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(compact.mock.calls[0][0])).not.toMatch(
        /openai.?agents.?compaction.?approval/i,
      );
    },
  );

  it.each([true, false])(
    'keeps an unmarked pause and its result eligible across an upgrade (approve=%s)',
    async (approve) => {
      // A plain Session writes the same unmarked shell pair as an earlier SDK.
      const store = new MemorySession();
      const { session, runner, compact } = setup(store);
      const local = localShell(shellCall('old'));
      const paused = await runner.run(local, 'old', { session: store });
      const state = await RunState.fromString(local, paused.state.toString());
      if (approve) state.approve(state.getInterruptions()[0]);
      else state.reject(state.getInterruptions()[0]);
      await runner.run(local, state, { session });
      await runner.run(otherAgent(), 'covered', { session });
      expect(compact).toHaveBeenCalledTimes(1);
      expect(compact.mock.calls[0][0].input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'shell_call', call_id: 'old' }),
          expect.objectContaining({
            type: 'shell_call_output',
            call_id: 'old',
          }),
        ]),
      );
    },
  );

  const hostedOutput = {
    type: 'shell_call_output' as const,
    callId: 'call-1',
    output: [
      {
        stdout: 'hosted',
        stderr: '',
        outcome: { type: 'exit' as const, exitCode: 0 },
      },
    ],
  };

  it.each(['local', 'hosted'] as const)(
    'keeps a pending shell call when another %s result uses its ID',
    async (source) => {
      const runner = new Runner({ tracingDisabled: true });
      const session = new MemorySession();
      const other = localShell(shellCall('same'));
      const first =
        source === 'local'
          ? await runner.run(other, 'first', { session })
          : undefined;
      const local = localShell(shellCall('same'));
      const paused = await runner.run(local, 'pending', { session });
      const saved = paused.state.toString();
      if (first) {
        first.state.approve(first.interruptions[0]);
        await runner.run(other, first.state, { session });
      } else {
        await runner.run(
          localShell(
            { ...hostedOutput, callId: 'same' },
            assistantMessage('done'),
          ),
          'hosted',
          { session },
        );
      }

      const before = await session.getItems();
      const waiting = assistantMessage('waiting');
      const done = assistantMessage('finished');
      const model = new ScriptedModel([
        [marker, waiting],
        [marker, done],
      ]);
      const compacting = new Agent({ name: 'Compacting', model });
      await runner.run(compacting, 'other', { session });
      expect(await session.getItems()).toEqual([
        ...before,
        user('other'),
        waiting,
      ]);

      const restored = await RunState.fromString(local, saved);
      restored.approve(restored.getInterruptions()[0]);
      await runner.run(local, restored, { session });
      const history = [
        ...before,
        user('other'),
        waiting,
        expect.objectContaining({ type: 'shell_call_output', callId: 'same' }),
        assistantMessage('done'),
      ];
      expect(await session.getItems()).toEqual(history);
      await runner.run(compacting, 'next', { session });
      // Model replay keeps the latest pair for a reused call ID at the
      // original call position. Storage retains both occurrences.
      expect(model.calls[1].request.input).toEqual([
        user(first ? 'first' : 'pending'),
        shellCall('same'),
        user(first ? 'pending' : 'hosted'),
        assistantMessage('done'),
        user('other'),
        waiting,
        expect.objectContaining({
          type: 'shell_call_output',
          callId: 'same',
          output: [expect.objectContaining({ stdout: 'ok' })],
        }),
        assistantMessage('done'),
        user('next'),
      ]);
      expect(await session.getItems()).toEqual([marker, done]);
    },
  );

  it.each(['req', 'other'])(
    'checks the Conversations MCP decision against the pending request (%s)',
    async (id) => {
      const records = [
        {
          type: 'mcp_approval_request',
          id: 'req',
          server_label: 'records',
          name: 'lookup',
          arguments: '{}',
        },
        {
          type: 'mcp_approval_response',
          id: 'decision',
          approval_request_id: id,
          approve: true,
        },
      ];
      const source = new OpenAIConversationsSession({
        conversationId: 'conv',
        client: { conversations: { items: { list: () => records } } } as any,
      });
      const items = await source.getItems();
      const session = new MemorySession();
      await session.addItems(items);
      const answer = assistantMessage('done');
      const model = new ScriptedModel([[marker, answer]]);
      const runner = new Runner({ tracingDisabled: true });
      await runner.run(new Agent({ name: 'Compacting', model }), 'task', {
        session,
      });
      expect(await session.getItems()).toEqual(
        id === 'req' ? [marker, answer] : [...items, user('task'), answer],
      );
    },
  );

  it('does not let a hosted result answer a different local call with the same ID', async () => {
    const { session, runner, compact } = setup();
    const paused = await runner.run(localShell(shellCall('call-1')), 'pause', {
      session,
    });
    expect(paused.interruptions).toHaveLength(1);
    const hosted = new Agent({
      name: 'hosted',
      model: new ScriptedModel([
        [
          {
            ...shellCall('call-1'),
            status: 'completed',
            action: { commands: ['pwd'] },
          },
          hostedOutput,
          assistantMessage('done'),
        ],
        [assistantMessage('done')],
      ]),
      tools: [shellTool({ environment: { type: 'container_auto' } })],
      modelSettings: { store: false },
    });
    await runner.run(hosted, 'unrelated', { session });
    expect(compact).not.toHaveBeenCalled();
  });

  it('allows standalone provider shell output even when the agent has a local shell', async () => {
    const { session, runner, compact } = setup();
    await runner.run(
      localShell(hostedOutput, assistantMessage('done')),
      'hello',
      { session },
    );
    expect(compact).toHaveBeenCalledTimes(1);
  });

  class FailFirstShellResult extends MemorySession {
    fail = true;
    constructor(private readonly commitFirst: boolean) {
      super();
    }
    override async addItems(items: AgentInputItem[]) {
      if (this.fail && items.some((i) => i.type === 'shell_call_output')) {
        this.fail = false;
        if (this.commitFirst) await super.addItems(items);
        throw new Error('append failed');
      }
      return super.addItems(items);
    }
  }

  it('allows inline compaction after a restored shell write reconciles a lost acknowledgement', async () => {
    const session = new FailFirstShellResult(true);
    const runner = new Runner({ tracingDisabled: true });
    const local = localShell(shellCall('call-1'));
    const paused = await runner.run(local, 'pause', { session });
    paused.state.approve(paused.interruptions[0]);
    await expect(runner.run(local, paused.state, { session })).rejects.toThrow(
      'append failed',
    );
    const retry = await RunState.fromString(local, paused.state.toString());
    await runner.run(local, retry, { session });
    const done = assistantMessage('finished');
    const model = new ScriptedModel([[marker, done]]);
    await runner.run(new Agent({ name: 'Compacting', model }), 'next', {
      session,
    });
    expect(await session.getItems()).toEqual([marker, done]);
  });

  it('rejects an append retry when the saved call was replaced by another identical pause', async () => {
    const { session, runner, compact } = setup(new FailFirstShellResult(false));
    const a = localShell(shellCall('same'));
    const pauseA = await runner.run(a, 'same input', { session });
    pauseA.state.approve(pauseA.interruptions[0]);
    await expect(runner.run(a, pauseA.state, { session })).rejects.toThrow(
      'append failed',
    );
    const retryA = await RunState.fromString(a, pauseA.state.toString());

    await session.clearSession();
    const b = localShell(shellCall('same'));
    const pauseB = await runner.run(b, 'same input', { session });
    expect(pauseB.interruptions).toHaveLength(1);
    const before = await session.getItems();
    await expect(runner.run(a, retryA, { session })).rejects.toThrow(
      'Session history changed while a resumed write was unacknowledged',
    );
    expect(await session.getItems()).toEqual(before);
    expect(compact).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'rejects an append retry when another pause wrote an otherwise identical result (wrapper=%s)',
    async (wrapped) => {
      const store = new FailFirstShellResult(false);
      const { session: wrapper, runner, compact } = setup(store);
      const session = wrapped ? wrapper : store;
      const a = localShell(shellCall('same'));
      const b = localShell(shellCall('same'), shellCall('other'));
      const pauseA = await runner.run(a, 'a', { session });
      const pauseB = await runner.run(b, 'b', { session });
      pauseA.state.approve(pauseA.interruptions[0]);
      await expect(runner.run(a, pauseA.state, { session })).rejects.toThrow(
        'append failed',
      );
      const retryA = await RunState.fromString(a, pauseA.state.toString());

      pauseB.state.approve(pauseB.interruptions[0]);
      const partialB = await runner.run(b, pauseB.state, { session });
      expect(partialB.interruptions).toHaveLength(1);
      const before = await session.getItems();
      expect(
        before.filter((item) => item.type === 'shell_call_output'),
      ).toHaveLength(1);
      await expect(runner.run(a, retryA, { session })).rejects.toThrow(
        'Session history changed while a resumed write was unacknowledged',
      );
      expect(await session.getItems()).toEqual(before);
      expect(compact).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'preserves a resumed shell result across serialized append retry (committed=%s)',
    async (committed) => {
      const store = new FailFirstShellResult(committed);
      const { session, runner } = setup(store);
      const local = localShell(shellCall('call-1'));
      const paused = await runner.run(local, 'pause', { session });
      paused.state.approve(paused.interruptions[0]);
      await expect(
        runner.run(local, paused.state, { session }),
      ).rejects.toThrow('append failed');
      const state = await RunState.fromString(local, paused.state.toString());
      const next = setup(store);
      await next.runner.run(local, state, { session: next.session });
      await next.runner.run(otherAgent(), 'later', { session: next.session });
      expect(next.compact).toHaveBeenCalled();
      const request = next.compact.mock.calls[0][0];
      expect(
        request.input.filter((i: any) => i.type === 'shell_call_output'),
      ).toHaveLength(1);
      expect(JSON.stringify(request)).not.toContain(
        '__openaiAgentsCompactionApproval',
      );
    },
  );

  it.each([undefined, {}, { environment: { type: 'local' }, extra: 'keep' }])(
    'replays the original shell data to models and manual compaction (providerData=%j)',
    async (providerData) => {
      const store = new MemorySession();
      const first = setup(store);
      const call = {
        ...shellCall('call-1'),
        ...(providerData ? { providerData } : {}),
      };
      const paused = await first.runner.run(
        localShell(...(providerData ? [marker] : []), call),
        'hello',
        {
          session: first.session,
          stream: true,
        },
      );
      await paused.completed;
      expect(paused.interruptions).toHaveLength(1);
      const { session, runner, compact } = setup(store);
      const model = new ScriptedModel([[assistantMessage('later')]]);
      const request = vi.spyOn(model, 'getResponse');
      let callbackCall: AgentInputItem | undefined;
      await runner.run(
        new Agent({ name: 'other', model, modelSettings: { store: false } }),
        'later',
        {
          session,
          sessionInputCallback: (history, input) => {
            callbackCall = history.find((i) => i.type === 'shell_call');
            return [...history, ...input];
          },
        },
      );
      expect(compact).not.toHaveBeenCalled();
      const input = request.mock.calls[0][0].input as AgentInputItem[];
      expect(callbackCall).toStrictEqual(call);
      expect(input.find((i) => i.type === 'shell_call')).toStrictEqual(call);
      await session.runCompaction({ force: true, compactionMode: 'input' });
      expect(compact).toHaveBeenCalledTimes(1);
      expect(
        compact.mock.calls[0][0].input.find(
          (i: any) => i.type === 'shell_call',
        ),
      ).toEqual({
        type: 'shell_call',
        call_id: 'call-1',
        status: 'in_progress',
        action: { commands: ['ls'], timeout_ms: null, max_output_length: null },
        ...(providerData && 'environment' in providerData
          ? { environment: providerData.environment }
          : {}),
      });
    },
  );

  it.each([
    undefined,
    { environment: { type: 'container_reference', container_id: 'c' } },
  ])(
    'keeps compacting history with hosted shell calls (providerData=%j)',
    async (providerData) => {
      const { session, runner, compact } = setup();
      const agent = new Agent({
        name: 'hosted',
        model: new ScriptedModel([
          [
            {
              type: 'shell_call',
              callId: 'call-0',
              status: 'completed',
              action: { commands: ['pwd'] },
              ...(providerData ? { providerData } : {}),
            },
            {
              type: 'shell_call_output',
              callId: 'call-0',
              output: [
                {
                  stdout: '/',
                  stderr: '',
                  outcome: { type: 'exit', exitCode: 0 },
                },
              ],
            },
            {
              type: 'shell_call',
              callId: 'call-1',
              status: 'in_progress',
              action: { commands: ['ls'] },
              ...(providerData ? { providerData } : {}),
            },
          ],
          [assistantMessage('done')],
        ]),
        tools: [shellTool({ environment: { type: 'container_auto' } })],
        modelSettings: { store: false },
      });
      await runner.run(agent, 'hello', { session });
      expect(compact).toHaveBeenCalledTimes(1);
    },
  );

  it('retains a streamed hosted MCP request until the rejection is covered', async () => {
    const { session, runner, compact } = setup();
    const request = {
      type: 'hosted_tool_call' as const,
      name: 'mcp_approval_request',
      id: 'req-1',
      status: 'completed' as const,
      providerData: {
        type: 'mcp_approval_request',
        id: 'req-1',
        server_label: 'records',
        name: 'lookup',
        arguments: '{}',
      },
    };
    const model = new ScriptedModel([
      [request],
      [assistantMessage('resolved')],
    ]);
    const agent = new Agent({
      name: 'approval',
      model,
      tools: [
        hostedMcpTool({
          serverLabel: 'records',
          serverUrl: 'https://records.example/mcp',
          requireApproval: 'always',
        }),
      ],
    });
    const paused = await runner.run(agent, 'hello', { session, stream: true });
    await paused.completed;
    expect(paused.interruptions).toHaveLength(1);
    expect(compact).not.toHaveBeenCalled();
    expect(await session.getItems()).toContainEqual(request);
    await expect(
      session.runCompaction({ force: true, compactionMode: 'input' }),
    ).resolves.toBeNull();
    await expect(
      session.runCompaction({ compactionMode: 'previous_response_id' }),
    ).resolves.toBeNull();
    expect(compact).not.toHaveBeenCalled();
    expect(await session.getItems()).toContainEqual(request);
    paused.state.reject(paused.interruptions[0]);
    await runner.run(agent, paused.state, { session });
    expect(model.calls[1].request.input).toContainEqual(
      expect.objectContaining({
        name: 'mcp_approval_response',
        providerData: expect.objectContaining({
          approve: false,
          approval_request_id: 'req-1',
        }),
      }),
    );
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0][0]).toHaveProperty(
      'previous_response_id',
      'scripted-response-2',
    );
  });

  it.each([false, true])(
    'defers forced compaction until the paused exchange is resolved (store=%s)',
    async (store) => {
      const { session, runner, compact, decision } = setup();
      decision.mockReturnValue(false);
      const agent = new Agent({
        name: 'approval',
        model: new ScriptedModel([
          [assistantMessage('first')],
          [functionCall('lookup', '{}', { callId: 'lookup-1' })],
          [assistantMessage('resolved')],
        ]),
        tools: [
          tool({
            name: 'lookup',
            description: 'Look up a record.',
            parameters: z.object({}),
            needsApproval: true,
            execute: () => 'found',
          }),
        ],
        modelSettings: { store: true },
      });
      await runner.run(agent, 'first', { session });
      decision.mockClear();
      const current = agent.clone({ modelSettings: { store } });
      const paused = await runner.run<typeof current, unknown>(
        current,
        'again',
        { session },
      );
      expect(paused.interruptions).toHaveLength(1);
      expect(decision).not.toHaveBeenCalled();
      expect(compact).not.toHaveBeenCalled();
      const pending = await session.getItems();
      await expect(session.runCompaction({ force: true })).resolves.toBeNull();
      expect(decision).not.toHaveBeenCalled();
      expect(compact).not.toHaveBeenCalled();
      expect(await session.getItems()).toEqual(pending);

      const state = store
        ? paused.state
        : await RunState.fromString(current, paused.state.toString());
      if (store) state.approve(state.getInterruptions()[0]);
      else state.reject(state.getInterruptions()[0]);
      await runner.run(current, state, { session });
      await session.runCompaction({ force: true });
      expect(compact).toHaveBeenCalledTimes(1);
      if (store) {
        expect(compact.mock.calls[0][0]).toHaveProperty(
          'previous_response_id',
          'scripted-response-3',
        );
      } else {
        expect(compact.mock.calls[0][0].input).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'function_call',
              call_id: 'lookup-1',
            }),
            expect.objectContaining({
              type: 'function_call_output',
              call_id: 'lookup-1',
            }),
          ]),
        );
      }
    },
  );

  it('retains history when a stream fails after its completed response event', async () => {
    const hidden = user('retained');
    const { session, runner, compact } = setup(
      new MemorySession({ initialItems: [hidden] }),
    );
    const model = new ScriptedModel([
      {
        type: 'stream',
        events: (async function* () {
          yield {
            type: 'response_done' as const,
            response: {
              id: 'failed-stream',
              output: [assistantMessage('partial')],
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            },
          };
          throw new Error('stream failed after completion event');
        })(),
      },
    ]);
    const result = await runner.run(
      new Agent({ name: 'test', model }),
      'hello',
      { session, stream: true },
    );
    await expect(result.completed).rejects.toThrow(
      'stream failed after completion event',
    );
    expect((await session.getItems())[0]).toEqual(hidden);
    expect(compact).not.toHaveBeenCalled();
  });

  it('compacts a later exchange that includes previously omitted history', async () => {
    const hidden = user('earlier');
    const { session, runner, compact } = setup(
      new MemorySession({ initialItems: [hidden] }),
    );
    const model = new ScriptedModel([
      [assistantMessage('first')],
      [assistantMessage('second')],
    ]);
    const agent = new Agent({
      name: 'test',
      model,
      modelSettings: { store: false },
    });
    await runner.run(agent, 'hello', {
      session,
      sessionInputCallback: (_history, input) => input,
    });
    expect(compact).not.toHaveBeenCalled();
    await runner.run(agent, 'again', { session });
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0][0].input[0]).toMatchObject({
      role: 'user',
      content: 'earlier',
    });
  });

  it('uses the actual replay representation when reasoning IDs are omitted', async () => {
    const reasoning: AgentInputItem = {
      type: 'reasoning',
      id: 'old-reasoning',
      content: [],
      providerData: { encrypted_content: 'synthetic' },
    };
    const { session, runner, compact } = setup(
      new MemorySession({ initialItems: [reasoning] }),
      'input',
    );
    const model = new ScriptedModel([[assistantMessage('done')]]);
    await runner.run(new Agent({ name: 'test', model }), 'hello', {
      session,
      reasoningItemIdPolicy: 'omit',
    });
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0][0].input[0].id).toBeUndefined();
    expect(model.calls[0].request.input[0]).not.toHaveProperty('id');
  });
  it.each([
    { stream: false, mode: 'input' as const },
    { stream: true, mode: 'input' as const },
    { stream: false, mode: 'previous_response_id' as const },
    { stream: true, mode: 'previous_response_id' as const },
  ])(
    'retains callback-omitted history ($mode, stream=$stream)',
    async ({ stream, mode }) => {
      const hidden = user('private earlier history');
      const { session, runner, compact } = setup(
        new MemorySession({ initialItems: [hidden] }),
        mode,
      );
      const reply = assistantMessage('done');
      const model = new ScriptedModel([[reply]]);
      const result = await startRun(
        runner,
        new Agent({ name: 'test', model }),
        stream,
        {
          session,
          sessionInputCallback: (_history, input) => input,
        },
      );
      if ('completed' in result) await result.completed;
      expect(model.calls[0].request.input).toEqual([user('hello')]);
      expect(await session.getItems()).toEqual([hidden, user('hello'), reply]);
      expect(compact).not.toHaveBeenCalled();
      expect(
        (result.runContext.usage.requestUsageEntries ?? []).filter(
          (entry) => entry.endpoint === 'responses.compact',
        ),
      ).toEqual([]);
    },
  );

  it.each([false, true])(
    'retains filtered and redacted stored history (stream=%s)',
    async (stream) => {
      for (const redact of [false, true]) {
        const hidden = user('original private text');
        const { session, runner, compact } = setup(
          new MemorySession({ initialItems: [hidden] }),
        );
        const reply = assistantMessage('done');
        const model = new ScriptedModel([[reply]]);
        const result = await startRun(
          runner,
          new Agent({ name: 'test', model }),
          stream,
          {
            session,
            callModelInputFilter: ({ modelData }) => ({
              ...modelData,
              input: redact
                ? [user('redacted'), ...modelData.input.slice(1)]
                : modelData.input.slice(1),
            }),
          },
        );
        if ('completed' in result) await result.completed;
        expect(model.calls[0].request.input).toEqual(
          redact ? [user('redacted'), user('hello')] : [user('hello')],
        );
        expect((await session.getItems())[0]).toEqual(hidden);
        expect(compact).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['duplicate', 'reordered'] as const)(
    'rejects incomplete %s coverage',
    async (scenario) => {
      const first = user('first');
      const second = user('second');
      const history =
        scenario === 'duplicate' ? [first, first] : [first, second];
      const { session, runner, compact } = setup(
        new MemorySession({ initialItems: history }),
      );
      const result = await runner.run(
        new Agent({
          name: 'test',
          model: new ScriptedModel([[assistantMessage('done')]]),
        }),
        'hello',
        {
          session,
          sessionInputCallback: (stored, input) => [
            ...(scenario === 'duplicate' ? stored.slice(1) : stored.reverse()),
            ...input,
          ],
        },
      );
      expect(result.finalOutput).toBe('done');
      expect((await session.getItems()).slice(0, 2)).toEqual(history);
      expect(compact).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'compacts covered history with additional filtered context (store=%s)',
    async (store) => {
      const history = [user('earlier'), assistantMessage('earlier answer')];
      const { session, runner, compact, compacted } = setup(
        new MemorySession({ initialItems: history }),
      );
      const reply = assistantMessage('done');
      const model = new ScriptedModel([[reply]]);
      await runner.run(
        new Agent({ name: 'test', model, modelSettings: { store } }),
        'hello',
        {
          session,
          callModelInputFilter: ({ modelData }) => ({
            ...modelData,
            input: [
              ...modelData.input.slice(0, 2),
              user('model-only context'),
              ...modelData.input.slice(2),
            ],
          }),
        },
      );
      expect(compact).toHaveBeenCalledTimes(1);
      if (store) {
        expect(compact.mock.calls[0][0]).toMatchObject({
          previous_response_id: 'scripted-response-1',
        });
      } else {
        expect(compact.mock.calls[0][0].input).toMatchObject([
          { role: 'user', content: 'earlier' },
          {
            role: 'assistant',
            content: [{ type: 'output_text', text: 'earlier answer' }],
          },
          { role: 'user', content: 'model-only context' },
          { role: 'user', content: 'hello' },
          {
            role: 'assistant',
            content: [{ type: 'output_text', text: 'done' }],
          },
        ]);
        expect(compact.mock.calls[0][0]).not.toHaveProperty(
          'previous_response_id',
        );
      }
      expect(await session.getItems()).toEqual([compacted]);
    },
  );

  it.each([false, true])(
    'does not compact a failed model request (stream=%s)',
    async (stream) => {
      const hidden = user('retained');
      const { session, runner, compact } = setup(
        new MemorySession({ initialItems: [hidden] }),
      );
      const model = new ScriptedModel([
        { type: 'error', error: new Error('model failed') },
      ]);
      const running = startRun(
        runner,
        new Agent({ name: 'test', model }),
        stream,
        { session },
      );
      if (stream) {
        const result = await running;
        if ('completed' in result)
          await expect(result.completed).rejects.toThrow('model failed');
      } else {
        await expect(running).rejects.toThrow('model failed');
      }
      expect((await session.getItems())[0]).toEqual(hidden);
      expect(compact).not.toHaveBeenCalled();
    },
  );
});

describe('Runner compaction rollback budget', () => {
  it.each([false, true])(
    'keeps completed turns below the default trigger even above the budget (stream=%s)',
    async (stream) => {
      const initialItems = [
        user('one'),
        assistantMessage('one'),
        user('two'),
        assistantMessage('two'),
      ];
      const underlying = new MemorySession({ initialItems });
      const compact = vi.fn();
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession: underlying,
        maxRollbackItems: 5,
        client: { responses: { compact } } as any,
      });
      const reply = assistantMessage('done');
      const result = await startRun(
        new Runner({ tracingDisabled: true }),
        new Agent({
          name: 'default trigger',
          model: new ScriptedModel([[reply]]),
        }),
        stream,
        { session },
      );
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      expect(compact).not.toHaveBeenCalled();
      await expect(underlying.getItems()).resolves.toEqual([
        ...initialItems,
        user('hello'),
        reply,
      ]);
    },
  );

  it.each([false, true])(
    'records paid compaction usage once when the post-request snapshot overflows (stream=%s)',
    async (stream) => {
      const started = deferred();
      const proceed = deferred();
      const underlying = new MemorySession();
      const clear = vi.spyOn(underlying, 'clearSession');
      const compact = vi.fn(async () => {
        started.resolve();
        await proceed.promise;
        return {
          output: [],
          usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
        };
      });
      const session = new OpenAIResponsesCompactionSession({
        underlyingSession: underlying,
        maxRollbackItems: 2,
        shouldTriggerCompaction: () => true,
        client: { responses: { compact } } as any,
      });
      const reply = assistantMessage('done');
      const context = new RunContext();
      const running = startRun(
        new Runner({ tracingDisabled: true }),
        new Agent({
          name: 'paid overflow',
          model: new ScriptedModel([[reply]]),
        }),
        stream,
        { session, context },
      );
      const completion = running.then(async (result) => {
        if ('completed' in result) await result.completed;
      });
      const failed = completion.catch((error: unknown) => error);
      await started.promise;
      await underlying.addItems([user('external')]);
      proceed.resolve();
      const error = await failed;
      expect(error).toBeInstanceOf(UserError);
      expect((error as UserError).message).toContain(
        'exceeds maxRollbackItems',
      );
      const usage = context.usage;
      expect(usage.requests).toBe(2);
      expect(usage.inputTokens).toBe(7);
      expect(usage.outputTokens).toBe(3);
      expect(usage.totalTokens).toBe(10);
      expect(
        usage.requestUsageEntries?.filter(
          (entry) => entry.endpoint === 'responses.compact',
        ),
      ).toEqual([
        expect.objectContaining({
          inputTokens: 7,
          outputTokens: 3,
          totalTokens: 10,
        }),
      ]);
      expect(compact).toHaveBeenCalledTimes(1);
      expect(clear).not.toHaveBeenCalled();
      await expect(underlying.getItems()).resolves.toEqual([
        user('hello'),
        reply,
        user('external'),
      ]);
    },
  );

  it.each([
    ['clear', false],
    ['clear', true],
    ['append', false],
    ['append', true],
  ] as const)(
    'records compaction usage once after a failed replacement %s (stream=%s)',
    async (operation, stream) => {
      const failure = new Error('replacement failed');
      const underlying = new MemorySession();
      const { session, runner, compact } = setup(underlying, 'input');
      const clear = underlying.clearSession.bind(underlying);
      vi.spyOn(underlying, 'clearSession').mockImplementationOnce(async () => {
        await clear();
        if (operation === 'clear') throw failure;
        vi.spyOn(underlying, 'addItems').mockRejectedValueOnce(failure);
      });
      const context = new RunContext();
      const reply = assistantMessage('done');
      const agent = new Agent({
        name: 'failed replacement',
        model: new ScriptedModel([[reply]]),
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const completion = startRun(runner, agent, stream, {
          session,
          context,
        }).then(async (result) => {
          if ('completed' in result) await result.completed;
        });
        await expect(completion).rejects.toBe(failure);
      } finally {
        warn.mockRestore();
      }
      expect(compact).toHaveBeenCalledTimes(1);
      await expect(session.getItems()).resolves.toEqual([user('hello'), reply]);
      expect(context.usage).toMatchObject({
        requests: 2,
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
      });
      expect(
        context.usage.requestUsageEntries?.filter(
          (entry) => entry.endpoint === 'responses.compact',
        ),
      ).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'honors the budget after turn persistence (stream=%s)',
    async (stream) => {
      for (const maxRollbackItems of [1, 2]) {
        const underlying = new MemorySession();
        const compact = vi.fn().mockResolvedValue({ output: [] });
        const clear = vi.spyOn(underlying, 'clearSession');
        const session = new OpenAIResponsesCompactionSession({
          underlyingSession: underlying,
          maxRollbackItems,
          shouldTriggerCompaction: () => true,
          client: { responses: { compact } } as any,
        });
        const reply = assistantMessage('done');
        const running = startRun(
          new Runner({ tracingDisabled: true }),
          new Agent({ name: 'budget', model: new ScriptedModel([[reply]]) }),
          stream,
          { session },
        );
        const completion = stream
          ? running.then((result) =>
              'completed' in result ? result.completed : undefined,
            )
          : running;
        if (maxRollbackItems === 1) {
          await expect(completion).rejects.toThrow('exceeds maxRollbackItems');
          expect(compact).not.toHaveBeenCalled();
          expect(clear).not.toHaveBeenCalled();
          await expect(underlying.getItems()).resolves.toEqual([
            user('hello'),
            reply,
          ]);
        } else {
          await completion;
          expect(compact).toHaveBeenCalledTimes(1);
          await expect(underlying.getItems()).resolves.toEqual([]);
        }
      }
    },
  );

  it('keeps the model-visibility skip before budget enforcement', async () => {
    const hidden = user('retained');
    const underlying = new MemorySession({ initialItems: [hidden] });
    const compact = vi.fn();
    const session = new OpenAIResponsesCompactionSession({
      underlyingSession: underlying,
      maxRollbackItems: 1,
      shouldTriggerCompaction: () => true,
      client: { responses: { compact } } as any,
    });
    const reply = assistantMessage('done');
    const result = await new Runner({ tracingDisabled: true }).run(
      new Agent({ name: 'filtered', model: new ScriptedModel([[reply]]) }),
      'hello',
      { session, sessionInputCallback: (_history, input) => input },
    );
    expect(result.finalOutput).toBe('done');
    expect(compact).not.toHaveBeenCalled();
    await expect(underlying.getItems()).resolves.toEqual([
      hidden,
      user('hello'),
      reply,
    ]);
  });
});

it('records failed compaction usage from a separately loaded session', async () => {
  // An ESM runner and a CommonJS session load separate copies of core.
  vi.resetModules();
  const { OpenAIResponsesCompactionSession: SeparateSession } =
    await import('../src');
  expect(SeparateSession).not.toBe(OpenAIResponsesCompactionSession);
  const compact = vi.fn().mockResolvedValue({
    output: [
      { type: 'message', role: 'user', content: [{ type: 'input_file' }] },
    ],
    usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
  });
  const session = new SeparateSession({
    client: { responses: { compact } } as any,
    shouldTriggerCompaction: () => true,
  });
  const context = new RunContext();
  const runner = new Runner({ tracingDisabled: true });
  const agent = new Agent({
    name: 'Chat',
    model: new ScriptedModel([[assistantMessage('done')]]),
  });
  await expect(
    runner.run(agent, 'hello', { session, context }),
  ).rejects.toThrow('Compaction input_file item missing');
  expect(
    context.usage.requestUsageEntries?.filter(
      (entry) => entry.endpoint === 'responses.compact',
    ),
  ).toEqual([expect.objectContaining({ totalTokens: 7 })]);
});
