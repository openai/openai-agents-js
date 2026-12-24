import {
  AGENT_INSTRUCTIONS,
  WEATHER_PROMPT,
  LocalPlaywrightComputer,
} from './playwrightComputer';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { Agent, run, withTrace, computerTool } from '@openai/agents';

const AUTO_APPROVE_HITL = process.env.AUTO_APPROVE_HITL === '1';
async function confirm(question: string): Promise<boolean> {
  if (AUTO_APPROVE_HITL && !process.env.COMPUTER_USE_START_URL) {
    console.log(`[auto-approve] ${question}`);
    return true;
  }
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = (await rl.question(`${question} (y/n): `))
      .trim()
      .toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

// Show every proposed action and escape terminal controls and bidirectional text.
function describe(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export async function singletonComputer() {
  // If your app never runs multiple computer using agents at the same time,
  // you can create a singleton computer and use it in all your agents.
  const computer = await new LocalPlaywrightComputer().init();
  try {
    const agent = new Agent({
      name: 'Browser user',
      model: 'gpt-6.1-terra',
      instructions: AGENT_INSTRUCTIONS,
      modelSettings: { toolChoice: 'required' },
      tools: [
        computerTool({
          computer,
          onSafetyCheck: async ({ pendingSafetyChecks }) =>
            confirm(
              `Acknowledge these safety checks? ${describe(pendingSafetyChecks)}`,
            ),
          needsApproval: async (_ctx, action) =>
            ['click', 'double_click', 'drag', 'type', 'keypress'].includes(
              action.type,
            ),
        }),
      ],
    });
    await withTrace('CUA Example', async () => {
      const result = await runWithHitl(agent, WEATHER_PROMPT);
      console.log(`\nFinal response:\n${result.finalOutput}`);
    });
  } finally {
    await computer.dispose();
  }
}

export async function computerPerRequest() {
  // If your app runs multiple computer using agents at the same time,
  // you can create a computer per request.
  const agent = new Agent({
    name: 'Browser user',
    model: 'gpt-6.1-terra',
    instructions: AGENT_INSTRUCTIONS,
    modelSettings: { toolChoice: 'required' },
    tools: [
      computerTool({
        // initialize a new computer for each run and dispose it after the run is complete
        computer: {
          create: async () => new LocalPlaywrightComputer().init(),
          dispose: async ({ computer }) => computer.dispose(),
        },
        onSafetyCheck: async ({ pendingSafetyChecks }) =>
          confirm(
            `Acknowledge these safety checks? ${describe(pendingSafetyChecks)}`,
          ),
        needsApproval: async (_ctx, action) =>
          ['click', 'double_click', 'drag', 'type', 'keypress'].includes(
            action.type,
          ),
      }),
    ],
  });
  await withTrace('CUA Example', async () => {
    const result = await runWithHitl(agent, WEATHER_PROMPT);
    console.log(`\nFinal response:\n${result.finalOutput}`);
  });
}

async function runWithHitl(agent: Agent<unknown, any>, input: string) {
  let result = await run(agent, input);
  while (result.interruptions?.length) {
    const state = result.state;
    for (const interruption of result.interruptions) {
      const raw = interruption.rawItem;
      if (raw.type !== 'computer_call')
        throw new Error('Unexpected approval request.');
      const description = describe(
        raw.actions?.length ? raw.actions : [raw.action],
      );
      const approved = await confirm(
        `Agent ${interruption.agent.name} requested ${description}. Approve?`,
      );
      if (approved) {
        state.approve(interruption);
      } else {
        // Optional: provide a custom rejection message for the agent to see.
        // If not provided, toolErrorFormatter (if configured) or the SDK default is used.
        state.reject(interruption, {
          message: `Tool execution for "${interruption.name}" was dismissed by the user. You may ask to run it again if needed.`,
        });
      }
    }
    result = await run(agent, state);
  }
  return result;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const mode = (process.argv[2] ?? '').toLowerCase();

  if (mode === 'singleton') {
    // Choose singleton mode for cases where concurrent runs are not expected.
    singletonComputer().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  } else {
    // Default to per-request mode to avoid sharing state across runs.
    computerPerRequest().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  }
}
