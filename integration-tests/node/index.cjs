// @ts-check

const { strictEqual } = require('node:assert');
const { Agent, getGlobalTraceProvider, run, Skill } = require('@openai/agents');

strictEqual(
  new Skill({ name: 'guide', description: 'Check.', markdown: 'abc' }).sha256,
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
);

const agent = new Agent({
  name: 'Test Agent',
  instructions:
    'You will always only respond with "Hello there!". Not more not less.',
});

async function main() {
  try {
    const result = await run(agent, 'Hey there!');
    console.log(`[RESPONSE]${result.finalOutput}[/RESPONSE]`);
  } finally {
    await getGlobalTraceProvider().shutdown();
  }
}

main().catch(console.error);
