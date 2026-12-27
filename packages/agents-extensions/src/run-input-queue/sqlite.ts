import { DatabaseSync } from 'node:sqlite';
import { RemoteRunInputQueue, UserError } from '@openai/agents-core';

/** Share a file between processes on one host. Close the connection after use. */
export class SQLiteRunInputQueue extends RemoteRunInputQueue {
  readonly #db: DatabaseSync;
  readonly #runId: string;
  constructor(
    runId: string,
    {
      dbPath,
      pollIntervalMs = 100,
    }: { dbPath: string; pollIntervalMs?: number },
  ) {
    super({ pollIntervalMs });
    if (!runId || Buffer.from(runId).toString() !== runId)
      throw new UserError('Expected a UTF-8 run ID.');
    this.#runId = runId;
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS run_input_queue (
        run_id TEXT NOT NULL, field TEXT NOT NULL, value BLOB NOT NULL,
        PRIMARY KEY (run_id, field))`);
      this.#db = db;
    } catch {
      db.close();
      throw new UserError('Cannot initialize the SQLite input queue.');
    }
  }
  close() {
    this.#db.close();
  }
  async readFields(names: readonly string[]) {
    // node:sqlite truncates TEXT results at embedded NULs in message IDs.
    const rows = this.#db
      .prepare(
        `SELECT CAST(field AS BLOB) AS field, value FROM run_input_queue WHERE run_id = ? AND field IN (${names.map(() => '?').join(',')})`,
      )
      .all(this.#runId, ...names);
    return new Map(
      rows.map((row) => [
        Buffer.from(row.field as Uint8Array).toString('utf8'),
        row.value as Uint8Array,
      ]),
    );
  }
  async commit(
    expectedHead: Uint8Array | undefined,
    changes: ReadonlyMap<string, Uint8Array | null>,
  ) {
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db
        .prepare(
          "SELECT value FROM run_input_queue WHERE run_id = ? AND field = 'head'",
        )
        .get(this.#runId);
      if (
        expectedHead === undefined
          ? row !== undefined
          : !row || Buffer.compare(row.value as Uint8Array, expectedHead) !== 0
      ) {
        db.exec('ROLLBACK');
        return false;
      }
      const put = db.prepare(
        'INSERT INTO run_input_queue(run_id, field, value) VALUES (?,?,?) ON CONFLICT(run_id,field) DO UPDATE SET value=excluded.value',
      );
      const remove = db.prepare(
        'DELETE FROM run_input_queue WHERE run_id=? AND field=?',
      );
      for (const [field, value] of changes) {
        if (value === null) remove.run(this.#runId, field);
        else put.run(this.#runId, field, value);
      }
      db.exec('COMMIT');
      return true;
    } catch {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw new UserError('Cannot commit SQLite input.');
    }
  }
}
