import {
  Agent,
  Runner,
  assistant,
  Skill,
  tool,
  type Model,
} from '@openai/agents';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { z } from 'zod';

export async function refund(
  approve: boolean,
  observe: boolean,
  model?: Model,
) {
  const order = { id: 'R7', amount: 30, destination: 'original-card' };
  const ledger = new Map<string, number>();
  const events: string[] = [];
  let authorized = false;
  const lookup = tool({
    name: 'lookup_order',
    description: 'Get the delivery date and amount for a jacket.',
    parameters: z.object({ id: z.string() }),
    execute: ({ id }) =>
      id === order.id
        ? 'Delivered yesterday. USD 30 paid by card.'
        : 'Unknown order.',
  });
  const issue = tool({
    name: 'issue_refund',
    description:
      'Request approval for a simulated refund to the original card.',
    parameters: z.object({}),
    needsApproval: true,
    execute: () => {
      // A production ledger should perform authorization and deduplication in one transaction.
      if (
        !authorized ||
        order.id !== 'R7' ||
        order.amount !== 30 ||
        order.destination !== 'original-card'
      )
        return 'New approval required.';
      if (ledger.has(order.id)) return 'Already recorded.';
      ledger.set(order.id, order.amount);
      return 'Recorded';
    },
  });
  const policy = await Skill.fromDirectory(
    fileURLToPath(new URL('../assets/policy', import.meta.url)),
  );
  const desk = new Agent({
    name: 'Returns',
    instructions:
      'Read the policy and check the order. Request an eligible refund once. Respect the decision.',
    model,
    skills: [policy],
    tools: [lookup, issue],
  });
  if (observe) desk.on('agent_tool_start', (_, tool) => events.push(tool.name));
  const runner = new Runner({
    tracingDisabled: true,
    callModelInputFilter: ({ modelData }) => {
      // Replace only the introductory exchange. Keep later tool pairs intact.
      const [first, second, ...rest] = modelData.input;
      if (
        first?.type === 'message' &&
        first.role === 'user' &&
        first.content === 'I bought a jacket.' &&
        second?.type === 'message' &&
        second.role === 'assistant'
      ) {
        return {
          ...modelData,
          input: [{ role: 'user', content: 'A jacket purchase.' }, ...rest],
        };
      }
      return modelData;
    },
  });
  let result = await runner.run(desk, [
    { type: 'message', role: 'user', content: 'I bought a jacket.' },
    assistant('What is the order ID and condition?'),
    { role: 'user', content: 'Refund my unworn jacket, order R7.' },
  ]);
  if (result.interruptions.length) {
    for (const request of result.interruptions) {
      if (approve && request.name === 'issue_refund') {
        authorized = true;
        result.state.approve(request);
      } else result.state.reject(request);
    }
    result = await runner.run(desk, result.state);
  }
  return {
    events,
    ledger,
    answer: ledger.has(order.id)
      ? 'Simulated refund approved and recorded.'
      : 'No simulated refund recorded.',
    pendingApproval: result.interruptions.length > 0,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(await refund(true, true));
