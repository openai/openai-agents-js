import { Agent, run, webSearchTool, withTrace } from '@openai/agents';

async function main() {
  const agent = new Agent({
    name: 'Web searcher',
    instructions: 'You are a helpful agent.',
    tools: [
      webSearchTool({
        userLocation: { type: 'approximate', city: 'New York' },
      }),
    ],
  });

  await withTrace('Web search example', async () => {
    const result = await run(
      agent,
      "search the web for 'local sports news' and give me 1 interesting update in a sentence.",
    );
    console.log(result.finalOutput);

    const messages = result.history;
    messages.push({
      role: 'user',
      content:
        'Search the web for more details about the sports story you just reported.',
    });

    const result2 = await run(agent, messages);
    console.log();
    console.log(result2.finalOutput);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
