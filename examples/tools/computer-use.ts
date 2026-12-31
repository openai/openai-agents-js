import {
  AGENT_INSTRUCTIONS,
  WEATHER_PROMPT,
  handleComputerUseError,
  isComputerUseCli,
  LocalPlaywrightComputer,
  weatherModelOptions,
} from './playwrightComputer';
import { Agent, run, withTrace, computerTool } from '@openai/agents';

const isCli = isComputerUseCli(import.meta.url);

async function singletonComputer() {
  // If your app never runs multiple computer using agents at the same time,
  // you can create a singleton computer and use it in all your agents.
  const modelOptions = weatherModelOptions(isCli);
  const computer = await new LocalPlaywrightComputer().init();
  try {
    const agent = new Agent({
      name: 'Browser user',
      ...modelOptions,
      instructions: AGENT_INSTRUCTIONS,
      tools: [computerTool({ computer, onSafetyCheck: async () => false })],
    });
    await withTrace('CUA Example', async () => {
      const result = await run(agent, WEATHER_PROMPT);
      console.log(`\nFinal response:\n${result.finalOutput}`);
    });
  } finally {
    await computer.dispose();
  }
}

async function computerPerRequest() {
  // If your app runs multiple computer using agents at the same time,
  // you can create a computer per request.
  const agent = new Agent({
    name: 'Browser user',
    ...weatherModelOptions(isCli),
    instructions: AGENT_INSTRUCTIONS,
    tools: [
      computerTool({
        onSafetyCheck: async () => false,
        computer: {
          create: async () => new LocalPlaywrightComputer().init(),
          dispose: async ({ computer }) => computer.dispose(),
        },
      }),
    ],
  });
  await withTrace('CUA Example', async () => {
    const result = await run(agent, WEATHER_PROMPT);
    console.log(`\nFinal response:\n${result.finalOutput}`);
  });
}

if (isCli) {
  const mode = (process.argv[2] ?? '').toLowerCase();

  if (mode === 'singleton') {
    // Choose singleton mode for cases where concurrent runs are not expected.
    singletonComputer().catch(handleComputerUseError);
  } else {
    // Default to per-request mode to avoid sharing state across runs.
    computerPerRequest().catch(handleComputerUseError);
  }
}
