import { Runner } from '@openai/agents';
import {
  filesystem,
  Manifest,
  memory,
  SandboxAgent,
  shell,
} from '@openai/agents/sandbox';
import { UnixLocalSandboxClient } from '@openai/agents/sandbox/local';
import {
  DEFAULT_MODEL,
  getStringArg,
  requireOpenAIKey,
  runExampleMain,
} from './support.ts';

const TASK_PROMPT =
  'Inspect the workspace, fix the invoice total bug in src/acme_metrics/report.mjs, run node --test, and summarize the fix. For future invoice work in this repository, always run the full Node test suite and report the passing count. Remember this workflow preference.';

function buildManifest() {
  return new Manifest({
    entries: {
      'README.md': {
        type: 'file',
        content:
          '# Acme Metrics\n\nSmall demo package for validating invoice total formatting.\n',
      },
      'package.json': {
        type: 'file',
        content: `{
  "name": "acme-metrics",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`,
      },
      'src/acme_metrics/report.mjs': {
        type: 'file',
        content: `export function formatInvoiceTotal(subtotal, taxRate) {
  const total = subtotal + taxRate;
  return \`$\${total.toFixed(2)}\`;
}
`,
      },
      'tests/report.test.mjs': {
        type: 'file',
        content: `import assert from 'node:assert/strict';
import test from 'node:test';
import { formatInvoiceTotal } from '../src/acme_metrics/report.mjs';

test('formatInvoiceTotal applies the tax rate', () => {
  assert.equal(formatInvoiceTotal(100, 0.075), '$107.50');
});
`,
      },
    },
  });
}

async function main() {
  requireOpenAIKey();

  const model = getStringArg('--model', DEFAULT_MODEL);
  const phaseOneModel = getStringArg('--phase-one-model', 'gpt-6-luna');
  const phaseTwoModel = getStringArg('--phase-two-model', 'gpt-6.2-sol');
  const manifest = buildManifest();
  const client = new UnixLocalSandboxClient();
  const session = await client.create({ manifest });
  const agent = new SandboxAgent({
    name: 'Sandbox Memory Generation Demo',
    model,
    instructions:
      'Inspect files before editing, make minimal changes, and verify with node --test.',
    defaultManifest: manifest,
    capabilities: [
      filesystem(),
      shell(),
      memory({
        read: false,
        generate: {
          phaseOneModel,
          phaseTwoModel,
          extraPrompt:
            'Preserve exact verification commands, changed files, root causes, and durable user workflow preferences.',
        },
      }),
    ],
  });

  try {
    const runner = new Runner({ groupId: 'sandbox-memory-generation-example' });
    runner.on('agent_end', (_, finished) => {
      if (finished === agent)
        console.log('Invoice task finished. Waiting for memory generation.');
    });
    console.log('Starting the invoice task.');
    const result = await runner.run(agent, TASK_PROMPT, {
      maxTurns: 30,
      sandbox: { session },
    });

    console.log('Checking the generated memory files.');

    // This demo intentionally supplies a durable workflow preference.
    async function readMemory(path: string) {
      if (!(await session.pathExists(path)))
        throw new Error(`Missing generated file: ${path}`);
      const text = new TextDecoder()
        .decode(await session.readFile({ path }))
        .trim();
      if (!text) throw new Error(`Empty generated file: ${path}`);
      return text;
    }
    const rawMemories = await readMemory('memories/raw_memories.md');
    const memorySummary = await readMemory('memories/memory_summary.md');
    const handbook = await readMemory('memories/MEMORY.md');
    console.log('[run result]');
    console.log(result.finalOutput);
    console.log('\n[memories/raw_memories.md]');
    console.log(rawMemories);
    console.log('\n[memories/memory_summary.md]');
    console.log(memorySummary);
    console.log('\n[memories/MEMORY.md]');
    console.log(handbook);
  } finally {
    await session.close?.().catch(() => {});
  }
}

await runExampleMain(main);
