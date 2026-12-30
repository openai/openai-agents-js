import {
  Agent,
  run,
  type RunItem,
  webSearchTool,
  withTrace,
} from '@openai/agents';

function printWebSearchCalls(items: RunItem[]) {
  const statuses: string[] = [];
  for (const item of items) {
    if (
      item.type === 'tool_call_item' &&
      item.rawItem.type === 'hosted_tool_call' &&
      item.rawItem.name === 'web_search_call'
    ) {
      statuses.push(item.rawItem.status ?? 'unknown');
    }
  }
  console.log('Web search calls:', statuses.join(', ') || 'none');
}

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
    printWebSearchCalls(result.newItems);
    console.log(result.finalOutput);

    const messages = result.history;
    messages.push({
      role: 'user',
      content:
        'Search the web for more details about the sports story you just reported.',
    });

    const result2 = await run(agent, messages);
    console.log();
    // The history also contains the first run's search calls.
    printWebSearchCalls(result2.newItems);
    console.log(result2.finalOutput);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
