import { AgentCard, Role, SendMessageRequest } from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  InMemoryTaskStore,
  JsonRpcTransportHandler,
  ServerCallContext,
} from '@a2a-js/sdk/server';
import { Agent } from '@openai/agents';
import { assistantMessage, ScriptedModel } from '@openai/agents/testing';
import { A2AExecutor, withPublisher } from '@openai/agents-extensions/a2a';
import Fastify from 'fastify';
import { z } from 'zod';

const card = AgentCard.fromJSON({
  name: 'Warehouse',
  description: 'Check stock for blue mugs.',
  version: '1.0.0',
  supportedInterfaces: [
    {
      url: 'http://127.0.0.1:8765/rpc',
      protocolBinding: 'JSONRPC',
      protocolVersion: '1.0',
    },
  ],
  capabilities: {},
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['application/json'],
  skills: [
    {
      id: 'inventory',
      name: 'Inventory',
      description: 'Count blue mugs.',
      tags: ['stock'],
    },
  ],
});

const model = new ScriptedModel();
const agent = new Agent({
  name: card.name,
  model,
  outputType: z.object({ product: z.string(), available: z.number().int() }),
});
const executor = new A2AExecutor(agent, {
  runConfig: { tracingDisabled: true },
  inputMapper(message) {
    const part = message.parts[0]?.content;
    if (
      message.parts.length !== 1 ||
      part?.$case !== 'text' ||
      part.value !== 'blue mugs'
    ) {
      throw new Error('Expected blue mugs.');
    }
    return part.value;
  },
  prepare() {
    // Queue one deterministic answer per lookup.
    model.enqueue([assistantMessage('{"product":"blue mugs","available":7}')]);
    return {
      hooks: withPublisher((publish) => (runner) => {
        runner.on('agent_start', () => publish('Checking stock'));
      }),
    };
  },
});
const handler = new DefaultRequestHandler(
  card,
  new InMemoryTaskStore(),
  executor,
);
const rpc = new JsonRpcTransportHandler(handler);
const app = Fastify();
app.get('/.well-known/agent-card.json', async () => AgentCard.toJSON(card));

type RpcBody = {
  method: unknown;
  params?: { message?: { parts?: unknown } };
};

// Only accept local demo lookups and task reads.
app.post<{ Body: RpcBody }>('/rpc', async ({ body }, reply) => {
  if (body.method === 'SendMessage') {
    // The A2A decoder expects raw bytes as a base64 string.
    const parts = body.params?.message?.parts;
    if (
      Array.isArray(parts) &&
      parts.some((part) => part?.raw != null && typeof part.raw !== 'string')
    ) {
      return reply.code(400).send();
    }
    const { message } = SendMessageRequest.fromJSON(body.params);
    if (message?.role !== Role.ROLE_USER || message.taskId) {
      return reply.code(400).send();
    }
  } else if (body.method !== 'GetTask') {
    return reply.code(400).send();
  }
  return rpc.handle(body, new ServerCallContext());
});
app
  .listen({ host: '127.0.0.1', port: 8765 })
  .then(console.log)
  .catch(() => {
    console.error('Could not start the warehouse on port 8765.');
    process.exitCode = 1;
  });
