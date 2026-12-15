import { A2AClient } from '@openai/agents-extensions/a2a';

export const baseUrl = 'http://127.0.0.1:8754';
export const rpcUrl = baseUrl + '/rpc';
export const cardUrl = baseUrl + '/.well-known/agent-card.json';

export function warehouse() {
  return new A2AClient({ rpcUrl, cardUrl });
}
