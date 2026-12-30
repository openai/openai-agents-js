import { Agent, run, withTrace } from '@openai/agents';
import type { AgentInputItem } from '@openai/agents';
import type { StreamedRunResult } from '@openai/agents';
import readline from 'node:readline/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

function isExitCommand(input: string): boolean {
  const normalized = input.trim().toLowerCase();
  return normalized === 'exit' || normalized === 'quit';
}

async function promptUser(
  rl: readline.Interface,
  question: string,
): Promise<string | null> {
  try {
    return await rl.question(question);
  } catch (error: any) {
    if (error?.code === 'ERR_USE_AFTER_CLOSE') {
      return null;
    }
    throw error;
  }
}

const frenchAgent = new Agent({
  name: 'french_agent',
  instructions: 'You only speak French',
});

const spanishAgent = new Agent({
  name: 'spanish_agent',
  instructions: 'You only speak Spanish',
});

const englishAgent = new Agent({
  name: 'english_agent',
  instructions: 'You only speak English',
});

const triageAgent = new Agent({
  name: 'triage_agent',
  instructions:
    'Handoff to the appropriate agent based on the language of the request.',
  handoffs: [frenchAgent, spanishAgent, englishAgent],
});

export async function main() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const conversationId = randomUUID().replace(/-/g, '').slice(0, 16);

    let userMsg = await promptUser(
      rl,
      'Hi! We speak French, Spanish and English. How can I help?\n',
    );
    if (userMsg === null || isExitCommand(userMsg)) {
      return;
    }

    let agent: Agent<any, any> = triageAgent;
    let inputs: AgentInputItem[] = [{ role: 'user', content: userMsg }];

    while (true) {
      let result: StreamedRunResult<any, Agent<any, any>> | undefined;
      await withTrace(
        'Routing example',
        async () => {
          result = await run(agent, inputs, { stream: true });

          for await (const event of result) {
            if (event.type === 'agent_updated_stream_event') {
              process.stdout.write(`\nActive agent: ${event.agent.name}\n`);
            } else if (
              event.type === 'raw_model_stream_event' &&
              event.data.type === 'output_text_delta'
            ) {
              process.stdout.write(event.data.delta);
            }
          }

          await result.completed;
        },
        { groupId: conversationId },
      );

      if (!result) {
        throw new Error('No result');
      }

      inputs = result.history;
      process.stdout.write('\n');

      userMsg = await promptUser(rl, 'Enter a message:\n');
      if (userMsg === null || isExitCommand(userMsg)) {
        return;
      }

      inputs.push({ role: 'user', content: userMsg });
      agent = result.currentAgent ?? agent;
    }
  } finally {
    rl.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
