import { A2AClient } from '@openai/agents-extensions/a2a';
import { baseUrl } from './warehouse.js';

// These labels have meaning only to the local demo server.
const client = new A2AClient({
  rpcUrl: baseUrl + '/private/rpc',
  cardUrl: baseUrl + '/private/card',
  cardHeaders: { 'X-Demo-Role': 'card-reader' },
  rpcHeaders: { 'X-Demo-Role': 'stock-reader' },
});
const reply = await client.sendMessage('blue mugs');
if ('parts' in reply) console.log(reply.parts[0].content?.value);
