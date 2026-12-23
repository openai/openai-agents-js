import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';

import { RedisRunInputQueue } from '../src/run-input-queue/redis';
import { Agent, Runner, RemoteRunInputQueue } from '@openai/agents-core';
import {
  ScriptedModel,
  modelResponder,
  assistantMessage,
} from '@openai/agents-core/testing';

it('loads explicit queue subpaths without installing a Redis client in core', () => {
  expect(RedisRunInputQueue.prototype).toBeInstanceOf(RemoteRunInputQueue);
});
it('shares one ordered SQLite queue across connections and separates run keys', async () => {
  // Only the first import on some Node versions emits this experimental warning.
  const emit = process.emitWarning.bind(process);
  const warning = vi
    .spyOn(process, 'emitWarning')
    .mockImplementation((message, ...args: unknown[]) => {
      if (
        typeof message === 'string' &&
        message.startsWith('SQLite is an experimental feature')
      )
        return;
      Reflect.apply(emit, process, [message, ...args]);
    });
  const { SQLiteRunInputQueue } =
    await import('../src/run-input-queue/sqlite').finally(() =>
      warning.mockRestore(),
    );
  const dir = await mkdtemp(join(tmpdir(), 'agents-inbox-'));
  const dbPath = join(dir, 'queue.db');
  const a = new SQLiteRunInputQueue('one', { dbPath });
  const b = new SQLiteRunInputQueue('one', { dbPath });
  const c = new SQLiteRunInputQueue('two', { dbPath });
  try {
    await Promise.all([a.addInput('a'), b.addInput('b')]);
    expect((await a.getPendingInput()).map((m) => m.text).sort()).toEqual([
      'a',
      'b',
    ]);
    expect(await c.getPendingInput()).toEqual([]);
    const model = new ScriptedModel([
      modelResponder(async () => {
        await expect(b.takePendingInput()).rejects.toThrow();
        return [assistantMessage('first')];
      }),
      [assistantMessage('last')],
    ]);
    const result = await new Runner({ tracingDisabled: true }).run(
      new Agent({ name: 'local', model }),
      'task',
      { inputQueue: a },
    );
    expect(result.finalOutput).toBe('last');
    expect(await b.takePendingInput()).toEqual([]);

    const messageId = 'tenant\0submission';
    await a.addInput('next', { messageId });
    expect(await b.getPendingInput()).toMatchObject([
      { id: messageId, text: 'next' },
    ]);
    await b.confirmTransfer([messageId]);
    await a.addInput('next', { messageId });
    expect(await b.getPendingInput()).toEqual([]);

    for (const messageId of ['1', '2', '12'])
      await a.addInput('same', { messageId });
    // @ts-expect-error JavaScript callers can pass a single ID instead of an array.
    await expect(a.confirmTransfer('12')).rejects.toThrow(/messageIds/);
    expect((await b.getPendingInput()).map((item) => item.id)).toEqual([
      '1',
      '2',
      '12',
    ]);
    await b.confirmTransfer(['1', '2']);
    expect((await a.getPendingInput()).map((item) => item.id)).toEqual(['12']);
  } finally {
    a.close();
    b.close();
    c.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'allows subscription during connect and stops without waiting for an acknowledgement (lost=%s)',
  async (lost) => {
    const disconnect = vi.fn();
    const subscribe = vi.fn(async () => {
      if (lost) await new Promise(() => {});
    });
    const client = {
      options: {
        enableOfflineQueue: false,
        autoResendUnfulfilledCommands: false,
      },
      hmgetBuffer: vi.fn(),
      eval: vi.fn(),
      duplicate: vi.fn(() => ({
        on: vi.fn(),
        off: vi.fn(),
        disconnect,
        subscribe,
      })),
    };
    const queue = new RedisRunInputQueue('test', { client });
    const controller = new AbortController();
    const watcher = queue.watchChanges(controller.signal);
    expect((await watcher.next()).done).toBe(false);
    controller.abort();
    await watcher.return(undefined);
    expect(client.duplicate).toHaveBeenCalledWith(
      expect.objectContaining({ enableOfflineQueue: true }),
    );
    expect(subscribe).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalled();
    expect(client.options.enableOfflineQueue).toBe(false);
  },
);

it('retries a stale Redis header with stringNumbers enabled', async () => {
  const client = {
    options: { autoResendUnfulfilledCommands: false, stringNumbers: true },
    hmgetBuffer: vi.fn(async (_key: string, ...fields: string[]) =>
      fields.map(() => null),
    ),
    eval: vi.fn().mockResolvedValueOnce('0').mockResolvedValueOnce('1'),
    duplicate: vi.fn(),
  };
  const queue = new RedisRunInputQueue('test', { client });
  expect(await queue.addInput('detail', { messageId: 'a' })).toBe('a');
  expect(client.eval).toHaveBeenCalledTimes(2);
  client.eval.mockResolvedValueOnce('01');
  await expect(
    queue.commit(undefined, new Map(), { notify: false }),
  ).rejects.toThrow(/Unknown Redis/);
});
