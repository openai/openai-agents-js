import { type Message, Part, type Task, TaskState } from '@a2a-js/sdk';
import type { A2AClient } from '@openai/agents-extensions/a2a';

export async function chooseWarehouse(
  client: A2AClient,
  task: Task,
): Promise<Message | Task> {
  if (task.status?.state !== TaskState.TASK_STATE_INPUT_REQUIRED) {
    throw new Error('The task is not waiting for input.');
  }
  const site = Part.fromJSON({ data: { site: 'east' } });
  return client.continueTask(task.id, [site], {
    contextId: task.contextId || undefined,
    acceptedOutputModes: ['application/json'],
  });
}
