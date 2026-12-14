import {
  Agent,
  tool,
  run,
  type ToolsToFinalOutputResult,
  type ToolToFinalOutputFunction,
  RunContext,
  type FunctionToolResult,
  type ToolUseBehavior,
} from '@openai/agents';
import { z } from 'zod';
import { pathToFileURL } from 'node:url';

type Weather = {
  city: string;
  temperature_range: string;
  conditions: string;
};

const getWeather = tool({
  name: 'get_weather',
  description: 'Get the weather for a given city',
  parameters: z.object({
    city: z.string(),
  }),
  execute: async ({ city }): Promise<Weather> => {
    return {
      city,
      temperature_range: '14-20C',
      conditions: 'Sunny with wind',
    };
  },
});

const customToolUseBehavior: ToolToFinalOutputFunction = async (
  _context: RunContext,
  results: FunctionToolResult[],
): Promise<ToolsToFinalOutputResult> => {
  const outputResult = results.find((r) => r.type === 'function_output');
  if (!outputResult) {
    return { isFinalOutput: false, isInterrupted: undefined };
  }
  const weather = outputResult.output as Weather;
  return {
    isFinalOutput: true,
    isInterrupted: undefined,
    finalOutput: `${weather.city} is ${weather.conditions}.`,
  };
};

type WeatherMode = 'default' | 'first_tool' | 'custom';

export async function main(toolUseBehaviorOption: WeatherMode = 'default') {
  let toolUseBehavior: ToolUseBehavior;

  if (toolUseBehaviorOption === 'default') {
    // The SDK resets tool choice after the lookup so the model can answer.
    toolUseBehavior = 'run_llm_again';
  } else if (toolUseBehaviorOption === 'first_tool') {
    toolUseBehavior = 'stop_on_first_tool';
  } else {
    toolUseBehavior = customToolUseBehavior;
  }

  const agent = new Agent({
    name: 'Weather agent',
    instructions: 'You are a helpful agent.',
    tools: [getWeather],
    toolUseBehavior,
    modelSettings: { toolChoice: 'required' },
  });

  const result = await run(agent, "What's the weather in Tokyo?");
  console.log(result.finalOutput);
}

function parseMode(args: string[]): WeatherMode {
  const flagIndex = args.findIndex(
    (arg) => arg === '-t' || arg === '--tool-use-behavior',
  );
  if (flagIndex === -1) {
    return 'default';
  }

  const value = args[flagIndex + 1];
  if (!value) {
    console.error(
      'Missing value for --tool-use-behavior. Use one of: default, first_tool, custom.',
    );
    process.exit(1);
  }
  if (value === 'default' || value === 'first_tool' || value === 'custom') {
    return value;
  }
  console.error('Invalid tool use behavior:', value);
  console.error(
    'Valid options: default (send tool outputs back to the model), first_tool (use the first tool result as the final output), custom (run a custom tool use behavior).',
  );
  process.exit(1);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(parseMode(process.argv.slice(2))).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
