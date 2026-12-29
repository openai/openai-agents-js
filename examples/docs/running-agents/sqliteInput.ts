import { Agent, run } from '@openai/agents';
import { SQLiteRunInputQueue } from '@openai/agents-extensions/run-input-queue/sqlite';

const dbPath = '/var/lib/editor/queue.db';

// The worker owns the queue until the run finishes.
export async function draft(runId: string, prompt: string) {
  const inputQueue = new SQLiteRunInputQueue(runId, { dbPath });
  try {
    return await run(new Agent({ name: 'Editor' }), prompt, { inputQueue });
  } finally {
    inputQueue.close();
  }
}

// The web server uses the same authorized run ID and file.
export async function correct(runId: string, messageId: string, text: string) {
  const sender = new SQLiteRunInputQueue(runId, { dbPath });
  try {
    await sender.steer(text, { messageId });
  } finally {
    sender.close();
  }
}
