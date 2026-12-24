import { stdin } from 'node:process';
import { setDefaultOpenAIClient } from '@openai/agents';
import OpenAI from 'openai';
import { evaluate } from './eval.ts';

async function main() {
  if (
    process.env.OPENAI_API_KEY_SOURCE !== 'service-account' ||
    !process.env.OPENAI_API_KEY
  )
    throw new Error('A service account is required.');
  setDefaultOpenAIClient(
    new OpenAI({
      baseURL: 'https://api.openai.com/v1',
      maxRetries: 0,
      timeout: 90000,
    }),
  );
  let data = '';
  for await (const chunk of stdin.setEncoding('utf8')) data += chunk;
  console.log(JSON.stringify(await evaluate(JSON.parse(data))));
}
main().catch((error) => {
  console.error('Trial failed', error instanceof Error ? error.name : 'Error');
  process.exitCode = 1;
});
