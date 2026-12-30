import assert from 'node:assert/strict';
import { z } from 'zod';
import { Agent, run, tool, type RunItem } from '@openai/agents';

const Weather = z.object({
  city: z.string(),
  result: z.string(),
});
type Weather = z.infer<typeof Weather>;

const getWeatherTool = tool({
  name: 'get_weather',
  description: 'Get the weather for a given city',
  parameters: z.object({ city: z.string() }),
  execute: async ({ city }): Promise<Weather> => ({ city, result: 'sunny' }),
});

const saySomethingTool = tool({
  name: 'say_something',
  description: 'Say something',
  parameters: z.object({}),
  execute: async () => 'Thanks for asking!',
});

const instructions =
  'Call get_weather first. Only after receiving its result, call say_something. Include both results in your final response.';

const agent = new Agent({
  name: 'Data agent',
  instructions,
  modelSettings: { parallelToolCalls: false },
  toolUseBehavior: { stopAtToolNames: ['get_weather'] },
  outputType: Weather,
  tools: [getWeatherTool, saySomethingTool],
});

const agent2 = new Agent({
  name: 'Data agent',
  instructions,
  modelSettings: { parallelToolCalls: false },
  outputType: Weather,
  tools: [getWeatherTool, saySomethingTool],
});

const agent3 = new Agent({
  name: 'Data agent',
  instructions,
  modelSettings: { parallelToolCalls: false },
  outputType: 'text',
  tools: [getWeatherTool, saySomethingTool],
});

function showCalls(items: RunItem[], expected: string[]) {
  const calls = items.flatMap((item) =>
    item.type === 'tool_call_output_item' &&
    item.rawItem.type === 'function_call_result'
      ? [item.rawItem.name]
      : [],
  );
  console.log('Tools called:', calls);
  assert.deepEqual(calls, expected);
}

async function main() {
  const input = 'What is the weather in San Francisco?';
  const result = await run(agent, input);
  showCalls(result.newItems, ['get_weather']);
  console.log(result.finalOutput);

  const result2 = await run(agent2, input);
  showCalls(result2.newItems, ['get_weather', 'say_something']);
  console.log(result2.finalOutput);

  const result3 = await run(agent3, input);
  showCalls(result3.newItems, ['get_weather', 'say_something']);
  console.log(result3.finalOutput);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
