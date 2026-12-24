import { MCPServerStreamableHttp } from '@openai/agents';

async function listRemoteTools(url: string) {
  const server = new MCPServerStreamableHttp({ url });
  try {
    await server.connect();
    const tools = await server.listTools();
    return tools.map((tool) => tool.name);
  } finally {
    await server.close();
  }
}
