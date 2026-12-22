import { TaskState } from '@a2a-js/sdk';
import { A2AClient } from '@openai/agents-extensions/a2a';
import { z } from 'zod';

const client = new A2AClient({
  rpcUrl: 'http://127.0.0.1:8765/rpc',
  cardUrl: 'http://127.0.0.1:8765/.well-known/agent-card.json',
});
const stock = z.object({
  product: z.literal('blue mugs'),
  available: z.number().int().nonnegative(),
});

async function lookup() {
  const reply = await client.sendMessage('blue mugs', {
    acceptedOutputModes: ['application/json'],
  });
  if ('parts' in reply) {
    throw new Error('Expected a task, received a direct message.');
  }
  if (reply.status?.state !== TaskState.TASK_STATE_COMPLETED) {
    throw new Error('Stock lookup did not complete.');
  }
  const content = reply.artifacts[0]?.parts[0]?.content;
  if (content?.$case !== 'data') throw new Error('Expected a JSON report.');
  const report = stock.parse(content.value);
  console.log(`${report.product}: ${report.available} available`);
}

lookup().catch(() => {
  console.error(
    'Stock lookup failed. Check the warehouse service and report format.',
  );
  process.exitCode = 1;
});
