import { MemorySession, run } from '@openai/agents';
import {
  filesystem,
  Manifest,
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

const GTM_TURN_1 =
  'Analyze data/leads.csv. Find one promising GTM segment, explain why, and write durable notes to memories/gtm/notes.md.';
const GTM_TURN_2 =
  'Using your previous GTM analysis, write a short outreach hypothesis to gtm_hypothesis.md and update memories/gtm/notes.md.';
const ENGINEERING_TURN =
  'Fix the invoice total bug in src/acme_metrics/report.mjs, run node --test, and write durable notes to memories/engineering/notes.md.';

function buildManifest() {
  return new Manifest({
    entries: {
      'data/leads.csv': {
        type: 'file',
        content: `account,segment,seats,trial_events,monthly_spend
Northstar Health,healthcare,240,98,18000
Beacon Retail,retail,75,18,4200
Apex Fintech,financial-services,180,76,13500
Summit Labs,healthcare,52,22,3900
`,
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
      memories: {
        type: 'dir',
        children: {
          gtm: {
            type: 'dir',
            children: {
              'notes.md': { type: 'file', content: '# GTM Notes\n\n' },
            },
          },
          engineering: {
            type: 'dir',
            children: {
              'notes.md': {
                type: 'file',
                content: '# Engineering Notes\n\n',
              },
            },
          },
        },
      },
    },
  });
}

function buildGtmAgent(model: string, manifest: Manifest) {
  return new SandboxAgent({
    name: 'GTM Analyst',
    model,
    instructions:
      'You are a GTM analyst. Inspect workspace data before answering, cite file paths, and maintain durable notes in memories/gtm/notes.md. Keep GTM notes separate from engineering notes.',
    defaultManifest: manifest,
    capabilities: [filesystem(), shell()],
  });
}

function buildEngineeringAgent(model: string, manifest: Manifest) {
  return new SandboxAgent({
    name: 'Engineering Fixer',
    model,
    instructions:
      'You are an engineer. Inspect files before editing, make minimal changes, verify with node --test, and maintain durable notes in memories/engineering/notes.md. Keep engineering notes separate from GTM notes.',
    defaultManifest: manifest,
    capabilities: [filesystem(), shell()],
  });
}

async function verifyConversation(
  team: string,
  conversation: MemorySession,
  prompts: string[],
) {
  const messages = (await conversation.getItems()).filter(
    (item) => 'role' in item && item.role === 'user',
  );
  if (messages.length !== prompts.length) {
    throw new Error(`Unexpected number of user messages for ${team}.`);
  }
  for (const [index, prompt] of prompts.entries()) {
    if (messages[index].content !== prompt) {
      throw new Error(`Unexpected user input for ${team} turn ${index + 1}.`);
    }
  }
}

async function main() {
  requireOpenAIKey();

  const model = getStringArg('--model', DEFAULT_MODEL);
  const manifest = buildManifest();
  const client = new UnixLocalSandboxClient();
  const session = await client.create(manifest);
  const gtmAgent = buildGtmAgent(model, manifest);
  const engineeringAgent = buildEngineeringAgent(model, manifest);
  const gtmConversation = new MemorySession({
    sessionId: 'sandbox-gtm-memory-example',
  });
  const engineeringConversation = new MemorySession({
    sessionId: 'sandbox-engineering-memory-example',
  });

  async function readNotes(path: string, heading: string) {
    const text = new TextDecoder()
      .decode(await session.readFile({ path }))
      .trim();
    if (!text.replace(heading, '').trim())
      throw new Error(`Expected notes in ${path}.`);
    return text;
  }

  try {
    console.log('Analyzing leads.');
    const gtmFirst = await run(gtmAgent, GTM_TURN_1, {
      maxTurns: 18,
      sandbox: { session },
      session: gtmConversation,
    });
    const firstNotes = await readNotes('memories/gtm/notes.md', '# GTM Notes');
    console.log('Writing the outreach hypothesis.');
    const gtmSecond = await run(gtmAgent, GTM_TURN_2, {
      maxTurns: 18,
      sandbox: { session },
      session: gtmConversation,
    });
    const gtmMemory = await readNotes('memories/gtm/notes.md', '# GTM Notes');
    if (gtmMemory === firstNotes)
      throw new Error('Expected updated GTM notes after turn two.');
    console.log('Fixing the invoice calculation.');
    const engineering = await run(engineeringAgent, ENGINEERING_TURN, {
      maxTurns: 30,
      sandbox: { session },
      session: engineeringConversation,
    });

    await verifyConversation('GTM', gtmConversation, [GTM_TURN_1, GTM_TURN_2]);
    await verifyConversation('Engineering', engineeringConversation, [
      ENGINEERING_TURN,
    ]);

    console.log('Verifying the fix and workspace notes.');
    const verification = await session.exec!({
      cmd: 'node --test',
      yieldTimeMs: 15_000,
      maxOutputTokens: 600,
    });
    if (verification.sessionId !== undefined || verification.exitCode !== 0) {
      throw new Error(`Expected node --test to pass:\n${verification.output}`);
    }
    if (!/^.*\bpass 1\s*$/m.test(verification.stdout)) {
      throw new Error(
        `Expected node --test to discover 1 test:\n${verification.output}`,
      );
    }

    if (
      gtmMemory !== (await readNotes('memories/gtm/notes.md', '# GTM Notes'))
    ) {
      throw new Error('GTM notes changed during the engineering turn.');
    }
    const hypothesis = await session.readFile({ path: 'gtm_hypothesis.md' });
    if (!new TextDecoder().decode(hypothesis).trim())
      throw new Error('Expected a nonempty GTM hypothesis.');
    const engineeringMemory = await readNotes(
      'memories/engineering/notes.md',
      '# Engineering Notes',
    );

    console.log('\n[gtm turn 1]');
    console.log(gtmFirst.finalOutput);
    console.log('\n[gtm turn 2]');
    console.log(gtmSecond.finalOutput);
    console.log('\n[engineering]');
    console.log(engineering.finalOutput);
    console.log('\n[memories/gtm/notes.md]');
    console.log(gtmMemory);
    console.log('\n[memories/engineering/notes.md]');
    console.log(engineeringMemory);
    console.log('\n[verification]');
    console.log(verification.output);
  } finally {
    await session.close?.().catch(() => {});
  }
}

await runExampleMain(main);
