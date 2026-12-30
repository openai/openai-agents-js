import { run } from '@openai/agents';
import {
  filesystem,
  Manifest,
  memory,
  SandboxAgent,
  shell,
} from '@openai/agents/sandbox';
import {
  UnixLocalSandboxClient,
  type UnixLocalSandboxSession,
} from '@openai/agents/sandbox/local';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_MODEL,
  getStringArg,
  requireOpenAIKey,
  runExampleMain,
} from './support.ts';

const SUMMARY_PATH = 'memories/memory_summary.md';
const SUMMARY_HEADING = '# Memory Summary';
const FIRST_PROMPT =
  'Inspect the workspace, fix the invoice total bug in src/acme_metrics/report.mjs, run node --test, and update the existing memories/MEMORY.md plus memories/memory_summary.md files with the bug, root cause, changed file, and verification command.';
const SECOND_PROMPT =
  'Add a regression test for the previous bug in tests/invoice_regression.test.mjs, run node --test, and summarize how the memory helped.';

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
      'memories/MEMORY.md': {
        type: 'file',
        content: '# Workspace Memory\n\n',
      },
      [SUMMARY_PATH]: {
        type: 'file',
        content: `${SUMMARY_HEADING}\n\n`,
      },
    },
  });
}

async function checkResumedMemory(session: UnixLocalSandboxSession) {
  let bytes: Uint8Array;
  try {
    // Read the same prefix that the memory capability uses for instructions.
    bytes = await session.readFile({ path: SUMMARY_PATH, maxBytes: 1_000_000 });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`${SUMMARY_PATH} is missing after resume.`);
    }
    throw new Error(`Could not read ${SUMMARY_PATH} after resume.`);
  }

  const summary = new TextDecoder().decode(bytes).trim();
  if (!summary) {
    throw new Error(`${SUMMARY_PATH} is empty after resume.`);
  }
  if (summary === SUMMARY_HEADING) {
    throw new Error(`${SUMMARY_PATH} contains only the initial heading.`);
  }
}

async function main() {
  requireOpenAIKey();

  const model = getStringArg('--model', DEFAULT_MODEL);
  const snapshotBaseDir = await mkdtemp(
    join(tmpdir(), 'openai-agents-sandbox-memory-snapshots-'),
  );
  const manifest = buildManifest();
  const client = new UnixLocalSandboxClient({
    snapshot: {
      type: 'local',
      baseDir: snapshotBaseDir,
    },
  });
  const initialSession = await client.create({ manifest });
  const resumableClient = client as {
    serializeSessionState: (
      state: typeof initialSession.state,
    ) => Promise<Record<string, unknown>>;
    deserializeSessionState: (
      state: Record<string, unknown>,
    ) => Promise<typeof initialSession.state>;
    resume: (
      state: typeof initialSession.state,
    ) => Promise<typeof initialSession>;
  };

  const agent = new SandboxAgent({
    name: 'Sandbox Workspace Memory Demo',
    model,
    instructions:
      'Answer questions about the sandbox workspace. Inspect files before answering, make minimal edits, verify with node --test, and keep durable workspace notes by updating the existing memories/MEMORY.md and memories/memory_summary.md files.',
    defaultManifest: manifest,
    capabilities: [filesystem(), shell(), memory({ generate: false })],
  });

  let resumedSession:
    Awaited<ReturnType<typeof resumableClient.resume>> | undefined;

  try {
    const first = await run(agent, FIRST_PROMPT, {
      maxTurns: 30,
      sandbox: { session: initialSession },
    });

    const serializedState = await resumableClient.serializeSessionState(
      initialSession.state,
    );
    resumedSession = await resumableClient.resume(
      await resumableClient.deserializeSessionState(serializedState),
    );

    await checkResumedMemory(resumedSession);
    const second = await run(agent, SECOND_PROMPT, {
      maxTurns: 30,
      sandbox: { session: resumedSession },
    });
    const verification = await resumedSession.exec!({
      cmd: 'node --test',
      yieldTimeMs: 15_000,
      maxOutputTokens: 600,
    });
    if (verification.sessionId !== undefined || verification.exitCode !== 0) {
      throw new Error(`Expected node --test to pass:\n${verification.output}`);
    }
    if (!/^.*\bpass 2\s*$/m.test(verification.stdout)) {
      throw new Error(
        `Expected node --test to discover 2 tests:\n${verification.output}`,
      );
    }

    const memoryText = await readFile(
      join(resumedSession.state.workspaceRootPath, 'memories/MEMORY.md'),
      'utf8',
    );

    console.log('[first run]');
    console.log(first.finalOutput);
    console.log('\n[second run]');
    console.log(second.finalOutput);
    console.log('\n[memories/MEMORY.md]');
    console.log(memoryText.trim());
    console.log('\n[verification]');
    console.log(verification.output);
  } finally {
    if (resumedSession) {
      await resumedSession.close?.().catch(() => {});
    }
    await initialSession.close?.().catch(() => {});
    await rm(snapshotBaseDir, { recursive: true, force: true }).catch(() => {});
  }
}

await runExampleMain(main);
