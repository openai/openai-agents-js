import { afterEach, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Codex, type CodexOptions } from '@openai/codex-sdk';
import {
  invokeFunctionTool,
  registerToolSessionOwner,
} from '../../src/runtime/tools';
import { RunContext } from '@openai/agents/classic';
import {
  codexTool,
  nativeCodexTool,
} from '../../../agents-extensions/src/experimental/codex';
import { usageReportBinding } from '../../src/runtime/run-events';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it
  .skipIf(process.platform === 'win32')
  .each(['default', 'empty', 'explicit', 'inherited', 'provided'])(
  'isolates the native CLI environment with %s configuration',
  async (configuration) => {
    const root = await mkdtemp(join(tmpdir(), 'native-codex-environment-'));
    roots.push(root);
    const selected = {
      SDK_UNRELATED_TOKEN: 'synthetic-unrelated-token',
      CODEX_API_KEY: 'synthetic-codex-key',
      HOME: root,
      HTTPS_PROXY: 'http://127.0.0.1:9',
      PYTHONPATH: '/synthetic-module-search-path',
    };
    for (const [name, value] of Object.entries(selected))
      vi.stubEnv(name, value);
    const cli = join(root, 'codex');
    await writeFile(
      cli,
      `#!${process.execPath}\n` +
        `const observed = Object.fromEntries(${JSON.stringify(Object.keys(selected))}.map(name => [name, process.env[name] ?? null]));\n` +
        `console.log(JSON.stringify({type: 'thread.started', thread_id: 'environment-thread'}));\n` +
        `console.log(JSON.stringify({type: 'item.completed', item: {id: 'message', type: 'agent_message', text: JSON.stringify(observed)}}));\n` +
        `console.log(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 1, cached_input_tokens: 0, output_tokens: 1}}));\n`,
    );
    await chmod(cli, 0o700);
    const options: CodexOptions = { codexPathOverride: cli };
    if (configuration === 'empty') {
      options.env = {};
    } else if (configuration === 'explicit') {
      options.env = {
        SDK_UNRELATED_TOKEN: 'explicit-token',
        CODEX_API_KEY: 'explicit-key',
      };
    } else if (configuration === 'inherited') {
      options.env = Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      );
    }
    const tool = nativeCodexTool(
      configuration === 'provided'
        ? { codex: new Codex(options) }
        : { codexOptions: options },
    );
    const usage = vi.fn();
    const context = {
      [usageReportBinding]: usage,
      context: undefined,
      submission: {
        sessionId: 'session',
        childId: 'child',
        instanceId: 'instance',
        turnId: 'turn',
        submissionId: 'submission',
      },
      threadId: 'session',
      turnId: 'turn',
      callId: 'call',
      signal: new AbortController().signal,
    };
    registerToolSessionOwner(context, {});
    const result = await invokeFunctionTool(
      tool,
      { prompt: 'Inspect the selected test variables', threadId: null },
      context,
      () => {},
    );
    expect(usage).toHaveBeenCalledOnce();
    expect(usage).toHaveBeenCalledWith(
      {
        inputTokens: 1,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 1,
        reasoningOutputTokens: 0,
        totalTokens: 2,
      },
      undefined,
    );
    const content = result.contentItems?.[0];
    expect(content?.type).toBe('inputText');
    if (content?.type !== 'inputText')
      throw new Error('Expected CLI text output');
    const observed = JSON.parse(JSON.parse(content.text).response);
    expect(observed).toEqual(
      configuration === 'empty'
        ? {
            SDK_UNRELATED_TOKEN: null,
            CODEX_API_KEY: null,
            HOME: null,
            HTTPS_PROXY: null,
            PYTHONPATH: null,
          }
        : configuration === 'explicit'
          ? {
              SDK_UNRELATED_TOKEN: 'explicit-token',
              CODEX_API_KEY: 'explicit-key',
              HOME: null,
              HTTPS_PROXY: null,
              PYTHONPATH: null,
            }
          : {
              ...selected,
              SDK_UNRELATED_TOKEN:
                configuration === 'default'
                  ? null
                  : selected.SDK_UNRELATED_TOKEN,
              PYTHONPATH:
                configuration === 'default' ? null : selected.PYTHONPATH,
            },
    );
  },
);

it.skipIf(process.platform === 'win32')(
  'does not launch a second Classic CLI conversation before the first thread has an ID',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-persistent-start-'));
    roots.push(root);
    const cli = join(root, 'codex');
    const calls = join(root, 'calls');
    const release = join(root, 'release');
    await writeFile(
      cli,
      `#!${process.execPath}
const fs = require('node:fs');
const calls = ${JSON.stringify(calls)};
const release = ${JSON.stringify(release)};
process.stdin.resume();
process.stdin.on('end', () => {
  const first = !fs.existsSync(calls);
  const resume = process.argv.indexOf('resume');
  fs.appendFileSync(calls, (resume < 0 ? 'new' : process.argv[resume + 1]) + '\\n');
  const finish = () => {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'shared' }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
  };
  if (!first) return finish();
  const gate = setInterval(() => {
    if (!fs.existsSync(release)) return;
    clearInterval(gate);
    finish();
  }, 10);
  setTimeout(() => process.exit(1), 10000).unref();
});
`,
    );
    await chmod(cli, 0o700);
    const tool = codexTool({
      codex: new Codex({ codexPathOverride: cli, env: {} }),
      persistSession: true,
    });
    const input = JSON.stringify({ inputs: [{ type: 'text', text: 'Run' }] });
    const invoke = () => tool.invoke(new RunContext(), input);
    const first = invoke();
    let overlap: unknown;
    try {
      await vi.waitFor(
        async () => expect(await readFile(calls, 'utf8')).toBe('new\n'),
        { timeout: 5000 },
      );
      overlap = await invoke();
    } finally {
      await writeFile(release, '');
      await first;
    }
    expect(await first).toMatchObject({ threadId: 'shared' });
    expect(await invoke()).toMatchObject({ threadId: 'shared' });
    expect(await readFile(calls, 'utf8')).toBe('new\nshared\n');
    expect(overlap).toBe(
      'An error occurred while running the tool. Please try again.',
    );
  },
  15000,
);
