import { setTimeout as delay } from 'node:timers/promises';
import { type Task, TaskState } from '@a2a-js/sdk';
import type { A2AClient } from '@openai/agents-extensions/a2a';

export async function poll(
  client: A2AClient,
  task: Task,
  signal: AbortSignal,
): Promise<Task> {
  for (let i = 0; i < 5; i++) {
    const state = task.status?.state;
    if (
      state !== TaskState.TASK_STATE_SUBMITTED &&
      state !== TaskState.TASK_STATE_WORKING
    ) {
      break;
    }
    await delay(500, undefined, { signal });
    task = await client.refreshTask(task, { signal });
  }
  return task;
}
