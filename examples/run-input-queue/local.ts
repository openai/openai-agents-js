import { pathToFileURL } from 'node:url';
import { InMemoryRunInputQueue } from '@openai/agents';
import { demo, runModes } from './scenario.ts';

export async function main(single?: boolean) {
  await runModes(
    'InMemoryRunInputQueue | same event loop | no polling',
    (stream, verbose) => demo(new InMemoryRunInputQueue(), stream, verbose),
    single,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
