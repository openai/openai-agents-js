import { AgentCard, SendMessageRequest } from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  InMemoryTaskStore,
  ServerCallContext,
} from '@a2a-js/sdk/server';
import { Agent } from '@openai/agents';
import { assistantMessage, ScriptedModel } from '@openai/agents/testing';
import { A2AExecutor, withPublisher } from '@openai/agents-extensions/a2a';

// A deterministic model keeps this single-user example entirely in process.
const agent = new Agent({
  name: 'Warehouse',
  model: new ScriptedModel([[assistantMessage('7 blue mugs')]]),
});
const executor = new A2AExecutor(agent, {
  runConfig: { tracingDisabled: true },
  prepare: () => ({
    hooks: withPublisher((publish) => (runner) => {
      runner.on('agent_start', () => publish('Checking stock'));
    }),
  }),
});
const handler = new DefaultRequestHandler(
  AgentCard.fromJSON({ name: agent.name, capabilities: { streaming: true } }),
  new InMemoryTaskStore(),
  executor,
);
const request = SendMessageRequest.fromJSON({
  message: {
    role: 'ROLE_USER',
    messageId: crypto.randomUUID(),
    parts: [{ text: 'How many blue mugs are left?' }],
  },
});

for await (const { payload } of handler.sendMessageStream(
  request,
  new ServerCallContext(),
)) {
  if (payload?.$case === 'statusUpdate') {
    const status = payload.value.status;
    console.log(status?.message?.parts[0]?.content?.value ?? status?.state);
  } else if (payload?.$case === 'artifactUpdate') {
    console.log(payload.value.artifact?.parts[0]?.content?.value);
  }
}
