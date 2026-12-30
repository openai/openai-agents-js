import { Agent, run, webSearchTool, withTrace } from '@openai/agents';

async function main() {
  const agent = new Agent({
    name: 'OAI website searcher',
    model: 'gpt-6.2-sol',
    instructions:
      'You are a helpful agent that can search openai.com resources.',
    tools: [
      webSearchTool({
        // https://platform.openai.com/docs/guides/tools-web-search?api-mode=responses#domain-filtering
        filters: {
          allowedDomains: [
            'openai.com',
            'developers.openai.com',
            'platform.openai.com',
            'help.openai.com',
          ],
        },
        searchContextSize: 'medium',
      }),
    ],
    modelSettings: {
      reasoning: { effort: 'low' },
      text: { verbosity: 'low' },
      providerData: {
        // https://platform.openai.com/docs/guides/tools-web-search?api-mode=responses#sources
        include: ['web_search_call.action.sources'],
      },
    },
  });

  await withTrace('OpenAI website search example', async () => {
    const today = new Date().toISOString().split('T')[0];
    const query = `Write a summary of the latest OpenAI Platform updates for developers in the last few weeks (today is ${today}).`;
    const result = await run(agent, query);
    const statuses: string[] = [];
    const retrievedUrls = new Set<string>();
    for (const item of result.newItems) {
      if (
        item.type !== 'tool_call_item' ||
        item.rawItem.type !== 'hosted_tool_call' ||
        item.rawItem.name !== 'web_search_call'
      ) {
        continue;
      }
      statuses.push(item.rawItem.status ?? 'unknown');
      for (const source of item.rawItem.providerData?.action?.sources ?? []) {
        if (typeof source.url === 'string') retrievedUrls.add(source.url);
      }
    }

    const citedUrls = new Set<string>();
    const messages = result.newItems.filter(
      (item) => item.type === 'message_output_item',
    );
    const answer = messages[messages.length - 1];
    for (const part of answer?.rawItem.content ?? []) {
      if (part.type !== 'output_text') continue;
      for (const annotation of part.providerData?.annotations ?? []) {
        if (
          annotation.type === 'url_citation' &&
          typeof annotation.url === 'string'
        ) {
          citedUrls.add(annotation.url);
        }
      }
    }

    console.log('Web search calls:', statuses.join(', ') || 'none');
    console.log('\n----- Cited URLs -----\n');
    if (!citedUrls.size) console.log('none');
    for (const url of citedUrls) {
      const note = retrievedUrls.has(url)
        ? ''
        : ' (not listed in retrieved sources)';
      console.log(`- ${url}${note}`);
    }
    console.log('\n----- Retrieved sources -----\n');
    if (!retrievedUrls.size) console.log('none');
    for (const url of retrievedUrls) console.log(`- ${url}`);
    console.log('\n----- Final Output -----\n');
    console.log(result.finalOutput);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
