import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { TaskState, type Task } from '@a2a-js/sdk';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { Warehouse } from './recovery.js';

const order = {
  contextId: 'cart',
  messageId: 'order-7',
  revision: 1,
  quantity: 2,
};
const owner = 'alice';

// Some supported Node versions warn on the first import of node:sqlite.
let sqlite: typeof import('node:sqlite');
beforeAll(async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    sqlite = await import('node:sqlite');
    await setImmediate();
    for (const [chunk] of stderr.mock.calls) {
      expect(String(chunk)).toContain(
        'ExperimentalWarning: SQLite is an experimental feature',
      );
    }
  } finally {
    stderr.mockRestore();
  }
});

function database() {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-'));
  const connections: DatabaseSync[] = [];
  function open() {
    const db = new sqlite.DatabaseSync(join(dir, 'warehouse.db'));
    connections.push(db);
    return db;
  }
  function close() {
    for (const db of connections.splice(0)) db.close();
  }
  return { open, close, dir };
}

let store: ReturnType<typeof database>;
beforeEach(() => {
  store = database();
});
afterEach(() => {
  store.close();
  rmSync(store.dir, { recursive: true, force: true });
});

function expectReservation(task: Task | undefined, id: string) {
  expect(task).toMatchObject({
    id,
    contextId: order.contextId,
    status: { state: TaskState.TASK_STATE_COMPLETED },
    artifacts: [
      {
        parts: [{ content: { $case: 'text', value: 'Reserved 2 blue mugs.' } }],
      },
    ],
  });
}

it('looks up a lost first reply after competing sends and a restart', async () => {
  const first = new Warehouse(store.open());
  const second = new Warehouse(store.open());
  const pending = first.send(owner, order);
  const competing = await second.send(owner, order);
  expect(competing.status?.state).toBe(TaskState.TASK_STATE_WORKING);
  expectReservation(await pending, competing.id);
  store.close();

  const db = store.open();
  const service = new Warehouse(db);
  const task = service.lookup(owner, order.contextId, order.messageId);
  expectReservation(task, competing.id);
  expect(await service.send(owner, order)).toEqual(task);
  for (const change of [{ quantity: 3 }, { revision: 2 }]) {
    await expect(service.send(owner, { ...order, ...change })).rejects.toThrow(
      'different input',
    );
  }
  expect(db.prepare('SELECT count(*) AS n FROM reservations').get()?.n).toBe(1);
  expect(
    service.lookup('bob', order.contextId, order.messageId),
  ).toBeUndefined();
  expect((await service.send('bob', order)).id).not.toBe(competing.id);
});

// Stop at the service's durable boundaries to simulate a worker exiting mid-request.
it.each(['claimed', 'dispatched', 'committed'])(
  'recovers a stopped worker after %s',
  async (stage) => {
    const previous = new Warehouse(store.open());
    const { task } = previous.claim(owner, order);
    if (stage === 'dispatched') previous.dispatch(task.id);
    if (stage === 'committed') previous.reserve(task.id);
    store.close();

    const db = store.open();
    const service = new Warehouse(db);
    expect(service.recover('another-worker')).toEqual([]);
    expect(await service.send(owner, order)).toEqual(task);

    const review = service.recover(previous.worker);
    if (stage === 'dispatched') {
      expect(review).toEqual([task.id]);
      expect(await service.send(owner, order)).toEqual(task);
      expect(
        db.prepare('SELECT count(*) AS n FROM reservations').get()?.n,
      ).toBe(0);
      return;
    }
    expect(review).toEqual([]);
    if (stage === 'committed') {
      expectReservation(
        service.lookup(owner, order.contextId, order.messageId),
        task.id,
      );
    }
    expectReservation(await service.send(owner, order), task.id);
    expect(db.prepare('SELECT count(*) AS n FROM reservations').get()?.n).toBe(
      1,
    );
  },
);

it('checks ownership again when a superseded worker tries to dispatch', async () => {
  const old = new Warehouse(store.open());
  const current = new Warehouse(store.open());
  const { task } = old.claim(owner, order);
  current.recover(old.worker);
  const pending = current.send(owner, order);
  expect(() => old.reserve(task.id)).toThrow('Lost ownership');
  expectReservation(await pending, task.id);
});

it('restores a receipt even when the tool fails after the write', async () => {
  class LostReceipt extends Warehouse {
    override reserve(taskId: string): string {
      super.reserve(taskId);
      throw new Error('Warehouse reply timed out.');
    }
  }
  const previous = new LostReceipt(store.open());
  await expect(previous.send(owner, order)).rejects.toThrow(
    'Check the reservation',
  );
  const task = previous.lookup(owner, order.contextId, order.messageId)!;
  expect(task.status?.state).toBe(TaskState.TASK_STATE_WORKING);
  store.close();

  const db = store.open();
  const service = new Warehouse(db);
  expect(service.recover(previous.worker)).toEqual([]);
  expectReservation(
    service.lookup(owner, order.contextId, order.messageId),
    task.id,
  );
  expect(db.prepare('SELECT count(*) AS n FROM reservations').get()?.n).toBe(1);
});
