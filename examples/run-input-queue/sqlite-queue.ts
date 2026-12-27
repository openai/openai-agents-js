import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQLiteRunInputQueue } from '@openai/agents-extensions/run-input-queue/sqlite';
import { checkStorage, demo, runModes, send } from './scenario.ts';

export async function main(single?: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-input-'));
  const dbPath = join(dir, 'example.db');
  try {
    const probe = new SQLiteRunInputQueue('probe', { dbPath });
    try {
      const other = new SQLiteRunInputQueue('other', { dbPath });
      try {
        await checkStorage(probe, other);
      } finally {
        other.close();
      }
    } finally {
      probe.close();
    }

    await runModes(
      'SQLiteRunInputQueue | separate sender processes | polling',
      async (stream, verbose) => {
        const runId = randomUUID();
        const queue = new SQLiteRunInputQueue(runId, { dbPath });
        try {
          await demo(queue, stream, verbose, {
            module: import.meta.url,
            args: [dbPath, runId],
          });
        } finally {
          queue.close();
        }
      },
      single,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [flag, dbPath, runId, action] = process.argv.slice(2);
  if (flag === '--send') {
    const queue = new SQLiteRunInputQueue(runId, { dbPath });
    try {
      await send(queue, action);
    } finally {
      queue.close();
    }
  } else await main();
}
