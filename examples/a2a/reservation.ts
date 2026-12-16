import { TaskState } from '@a2a-js/sdk';
import { Agent, Runner, tool, ToolCallError } from '@openai/agents';
import { A2AClient, A2AError } from '@openai/agents-extensions/a2a';
import { z } from 'zod';
import { cardUrl, rpcUrl, warehouse } from './warehouse.js';

const pending = await warehouse().sendMessage('prepare reservation');
if (
  !('status' in pending) ||
  pending.status?.state !== TaskState.TASK_STATE_INPUT_REQUIRED ||
  !pending.contextId
) {
  throw new Error('Expected a pending reservation.');
}
// Persist these IDs with the authorized order before confirming in production.
const { id, contextId } = pending;
const client = new A2AClient({
  rpcUrl,
  cardUrl,
  fetch: async (url, init) => {
    const request = new Request(url, init);
    const method = request.body
      ? JSON.parse(await request.clone().text()).method
      : undefined;
    const response = await fetch(request);
    if (process.argv.includes('--lose-reply') && method === 'SendMessage') {
      await response.body?.cancel();
      throw new Error('Simulated lost confirmation.');
    }
    return response;
  },
});
let calls = 0;
const confirm = tool({
  name: 'confirm_reservation',
  description:
    'Confirm the one blue mug reservation authorized by the application.',
  parameters: z.object({}),
  errorFunction: null,
  async execute() {
    if (++calls > 1) throw new Error('Already attempted this confirmation.');
    const result = await client.continueTask(id, 'confirm', { contextId });
    return 'status' in result &&
      result.status?.state === TaskState.TASK_STATE_COMPLETED
      ? 'Reservation confirmed'
      : 'Check the order before taking further action';
  },
});
const agent = new Agent({
  name: 'Buyer',
  model: 'gpt-6.2-sol',
  tools: [confirm],
  modelSettings: { toolChoice: 'required', parallelToolCalls: false },
  toolUseBehavior: 'stop_on_first_tool',
});
try {
  const result = await new Runner({ tracingDisabled: true }).run(
    agent,
    'Confirm my reservation.',
  );
  console.log(result.finalOutput);
} catch (error) {
  const failure = error instanceof ToolCallError ? error.error : error;
  if (!(failure instanceof A2AError && failure.outcomeUnknown)) throw error;
  const observed = await warehouse().getTask(id, { contextId });
  console.log(
    'Confirmation outcome unknown. Observed',
    TaskState[observed.status!.state],
  );
}
console.log('Tool calls', calls);
