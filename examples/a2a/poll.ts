import { setTimeout as delay } from 'node:timers/promises';
import { TaskState } from '@a2a-js/sdk';
import { warehouse } from './warehouse.js';

const client = warehouse();
let report = await client.sendMessage('report', { returnImmediately: true });
if (!('status' in report)) throw new Error('Expected a report task.');
for (
  let i = 0;
  i < 5 && report.status?.state === TaskState.TASK_STATE_WORKING;
  i++
) {
  await delay(100);
  report = await client.refreshTask(report);
}
console.log(
  report.artifacts[0]?.parts[0].content?.value ?? report.status?.state,
);
