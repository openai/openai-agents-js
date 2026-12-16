import { TaskState } from '@a2a-js/sdk';
import { A2AClient, A2AError } from '@openai/agents-extensions/a2a';
import { rpcUrl, cardUrl, warehouse } from './warehouse.js';

const pending = await warehouse().sendMessage('recount', {
  returnImmediately: true,
});
if (!('status' in pending)) throw new Error('Expected a recount task.');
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
    if (method === 'CancelTask') {
      await response.body?.cancel();
      throw new Error('Simulated lost reply.');
    }
    return response;
  },
});
try {
  await client.cancelTask(id, { contextId });
} catch (error) {
  if (!(error instanceof A2AError && error.outcomeUnknown)) throw error;
  const current = await warehouse().getTask(id, { contextId });
  console.log(TaskState[current.status!.state]);
}
