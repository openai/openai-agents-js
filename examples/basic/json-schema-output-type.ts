import { Agent, run, type JsonSchemaDefinition } from '@openai/agents';

const WeatherSchema: JsonSchemaDefinition = {
  type: 'json_schema',
  name: 'Weather',
  strict: true,
  schema: {
    type: 'object',
    properties: { city: { type: 'string' }, forecast: { type: 'string' } },
    required: ['city', 'forecast'],
    additionalProperties: false,
  },
};

async function main() {
  const agent = new Agent({
    name: 'Weather reporter',
    instructions:
      'Extract the city and forecast exactly as provided in the bulletin.',
    outputType: WeatherSchema,
  });

  const result = await run(
    agent,
    'Weather bulletin for London: Light rain this afternoon.',
  );
  console.log(result.finalOutput);
  // { city: 'London', forecast: 'Light rain this afternoon.' }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
