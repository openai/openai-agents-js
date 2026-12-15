import { TaskState } from '@a2a-js/sdk';
import { warehouse } from './warehouse.js';

const result = await warehouse().sendMessage('recount', {
  returnImmediately: true,
});
if ('status' in result) {
  const client = warehouse();
  const { id, contextId } = result;
  const current = await client.getTask(id, { contextId });
  if (current.status?.state === TaskState.TASK_STATE_WORKING) {
    const updated = await client.cancelTask(id, { contextId });
    console.log(TaskState[updated.status!.state]);
  }
}
