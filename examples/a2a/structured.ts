import { Part, TaskState } from '@a2a-js/sdk';
import { warehouse } from './warehouse.js';

const client = warehouse();
const acceptedOutputModes = ['application/json'];
const pending = await client.sendMessage('select warehouse', {
  acceptedOutputModes,
});
if (
  'status' in pending &&
  pending.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED
) {
  const answer = Part.fromJSON({ data: { site: 'east' } });
  const result = await client.continueTask(pending.id, [answer], {
    contextId: pending.contextId,
    acceptedOutputModes,
  });
  if (
    'status' in result &&
    result.status?.state === TaskState.TASK_STATE_COMPLETED
  ) {
    console.log(result.artifacts[0].parts[0].content?.value);
  }
}
