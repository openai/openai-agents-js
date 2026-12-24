import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { SendMessageRequest, Task, TaskState } from '@a2a-js/sdk';
import {
  DefaultExecutionEventBus,
  ExecutionEventQueue,
  InMemoryTaskStore,
  RequestContext,
  ResultManager,
  ServerCallContext,
} from '@a2a-js/sdk/server';
import { Agent, tool } from '@openai/agents';
import { functionCall, ScriptedModel } from '@openai/agents/testing';
import { A2AExecutor } from '@openai/agents-extensions/a2a';
import { z } from 'zod';

type Order = {
  contextId: string;
  messageId: string;
  revision: number;
  quantity: number;
};

export class Warehouse {
  // Each worker lifetime has its own identity.
  readonly worker = crypto.randomUUID();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS requests (
        owner TEXT NOT NULL, context_id TEXT NOT NULL, message_id TEXT NOT NULL,
        revision INTEGER NOT NULL, quantity INTEGER NOT NULL, task_id TEXT NOT NULL UNIQUE,
        worker TEXT, dispatched INTEGER NOT NULL DEFAULT 0, reply TEXT,
        PRIMARY KEY (owner, context_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS reservations (task_id TEXT PRIMARY KEY, receipt TEXT NOT NULL);
    `);
  }

  lookup(
    owner: string,
    contextId: string,
    messageId: string,
  ): Task | undefined {
    const row = this.db
      .prepare(
        `
          SELECT task_id, reply FROM requests
          WHERE owner = ? AND context_id = ? AND message_id = ?
        `,
      )
      .get(owner, contextId, messageId);
    if (!row) return undefined;
    if (typeof row.reply === 'string')
      return Task.fromJSON(JSON.parse(row.reply));
    return Task.fromJSON({
      id: row.task_id,
      contextId,
      status: { state: TaskState.TASK_STATE_WORKING },
    });
  }

  claim(owner: string, order: Order): { task: Task; claimed: boolean } {
    const { contextId, messageId, revision, quantity } = order;
    const key = [owner, contextId, messageId];
    // A single statement assigns the task and its worker before any await.
    const claim = this.db
      .prepare(
        `
          INSERT INTO requests (owner, context_id, message_id, revision, quantity, task_id, worker)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(owner, context_id, message_id) DO UPDATE SET worker = excluded.worker
          WHERE worker IS NULL AND reply IS NULL AND dispatched = 0
            AND revision = excluded.revision AND quantity = excluded.quantity
        `,
      )
      .run(...key, revision, quantity, crypto.randomUUID(), this.worker);
    if (!claim.changes) {
      const saved = this.db
        .prepare(
          `
            SELECT revision, quantity FROM requests
            WHERE owner = ? AND context_id = ? AND message_id = ?
          `,
        )
        .get(...key);
      if (saved?.revision !== revision || saved.quantity !== quantity) {
        throw new Error('The request key already belongs to different input.');
      }
    }
    return {
      task: this.lookup(owner, contextId, messageId)!,
      claimed: claim.changes === 1,
    };
  }

  dispatch(taskId: string) {
    // Commit intent before a warehouse could accept a reservation.
    const row = this.db
      .prepare(
        `
          UPDATE requests SET dispatched = 1
          WHERE task_id = ? AND worker = ? AND dispatched = 0 AND reply IS NULL
          RETURNING quantity
        `,
      )
      .get(taskId, this.worker);
    if (!row) throw new Error('Lost ownership or already dispatched.');
    return row.quantity;
  }

  reserve(taskId: string) {
    const quantity = this.dispatch(taskId);
    const receipt = `Reserved ${quantity} blue mugs.`;
    // A separate commit simulates the warehouse's own durable record.
    this.db
      .prepare('INSERT INTO reservations VALUES (?, ?)')
      .run(taskId, receipt);
    return receipt;
  }

  private publish(task: Task, worker: string) {
    const change = this.db
      .prepare(
        `
          UPDATE requests SET reply = ? WHERE task_id = ? AND worker = ? AND reply IS NULL
        `,
      )
      .run(JSON.stringify(Task.toJSON(task)), task.id, worker);
    if (!change.changes) throw new Error('Lost ownership of the task.');
  }

  // Only a supervisor that confirmed this worker stopped may initiate recovery.
  recover(stoppedWorker: string) {
    const review: string[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `
            UPDATE requests SET worker = NULL
            WHERE worker = ? AND dispatched = 0 AND reply IS NULL
          `,
        )
        .run(stoppedWorker);
      const unfinished = this.db
        .prepare(
          `
            SELECT task_id, context_id, receipt FROM requests
            LEFT JOIN reservations USING (task_id)
            WHERE worker = ? AND reply IS NULL
          `,
        )
        .all(stoppedWorker);
      for (const row of unfinished) {
        if (row.receipt === null) {
          review.push(String(row.task_id));
          continue;
        }
        this.publish(
          Task.fromJSON({
            id: row.task_id,
            contextId: row.context_id,
            status: { state: TaskState.TASK_STATE_COMPLETED },
            artifacts: [
              {
                artifactId: crypto.randomUUID(),
                name: 'Result',
                parts: [{ text: row.receipt, mediaType: 'text/plain' }],
              },
            ],
          }),
          stoppedWorker,
        );
      }
      this.db.exec('COMMIT');
      return review;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async send(owner: string, order: Order): Promise<Task> {
    const { task, claimed } = this.claim(owner, order);
    if (!claimed) return task;

    const reserve = tool({
      name: 'reserve',
      description: 'Reserve the authorized order.',
      parameters: z.object({}),
      errorFunction: null,
      execute: async () => this.reserve(task.id),
    });
    const agent = new Agent({
      name: 'Inventory',
      model: new ScriptedModel([
        [functionCall('reserve', {}, { callId: 'reservation' })],
      ]),
      tools: [reserve],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const executor = new A2AExecutor(agent, {
      runConfig: { tracingDisabled: true },
    });
    const request = SendMessageRequest.fromJSON({
      message: {
        role: 'ROLE_USER',
        contextId: order.contextId,
        messageId: order.messageId,
        parts: [{ text: `Reserve ${order.quantity} blue mugs.` }],
      },
    });
    // The default handler generates new IDs. Use our already committed ID instead.
    const call = new ServerCallContext();
    const context = new RequestContext(request, task.id, task.contextId, call);
    const results = new ResultManager(new InMemoryTaskStore(), call);
    results.setContext(context.userMessage);
    const bus = new DefaultExecutionEventBus();
    const queue = new ExecutionEventQueue(bus);
    try {
      await executor.execute(context, bus);
    } finally {
      bus.finished();
    }
    for await (const event of queue.events()) await results.processEvent(event);
    const result = results.getCurrentTask();
    // A failed tool may already have reserved stock.
    if (
      result?.id !== task.id ||
      result.status?.state !== TaskState.TASK_STATE_COMPLETED
    ) {
      throw new Error('Check the reservation before retrying.');
    }
    this.publish(result, this.worker);
    return result;
  }
}

async function main() {
  const { DatabaseSync } = await import('node:sqlite');
  const owner = 'alice'; // Supplied by the service's authentication layer.
  const order = {
    contextId: 'cart',
    messageId: 'order-7',
    revision: 1,
    quantity: 2,
  };
  const dir = mkdtempSync(join(tmpdir(), 'a2a-'));
  const path = join(dir, 'warehouse.db');
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    // Discard the entire first reply, including the task ID.
    await new Warehouse(db).send(owner, order);
    db.close();
    db = new DatabaseSync(path);
    const service = new Warehouse(db);
    const task = service.lookup(owner, order.contextId, order.messageId);
    console.log(
      'Recovered without resending:',
      task?.artifacts[0]?.parts[0]?.content?.value,
    );
    await service.send(owner, order);
    console.log(
      'Reservations after replay:',
      db.prepare('SELECT count(*) AS n FROM reservations').get()?.n,
    );

    // Simulate two interrupted requests before the worker saves their replies.
    const committed = service.claim(owner, { ...order, messageId: 'order-8' });
    service.reserve(committed.task.id);
    const uncertain = service.claim(owner, { ...order, messageId: 'order-9' });
    service.dispatch(uncertain.task.id);
    db.close();
    db = new DatabaseSync(path);
    const replacement = new Warehouse(db);
    const review = replacement.recover(service.worker);
    const recovered = replacement.lookup(owner, order.contextId, 'order-8');
    console.log(
      'Recovered from receipt:',
      recovered?.artifacts[0]?.parts[0]?.content?.value,
    );
    if (review.includes(uncertain.task.id))
      console.log('Needs review: order-9');
  } finally {
    if (db?.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
