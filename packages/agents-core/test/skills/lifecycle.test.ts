import { cp, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi, afterEach } from 'vitest';
import { Agent, Runner, Skill, ScriptRuntime } from '../../src';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  scriptedSandboxSession,
} from '../../src/testing';
import { setTraceProcessors, setTracingDisabled } from '../../src/tracing';
import { defaultProcessor } from '../../src/tracing/processor';
import type { TurnSpanData } from '../../src/tracing/spans';
import { SandboxAgent, skills as workspaceSkills } from '../../src/sandbox';

const path = fileURLToPath(
  new URL('../../../../examples/skills/assets/postage', import.meta.url),
);
const call = functionCall(
  'run_skill_script',
  { skill_name: 'postage', path: 'scripts/quote.mjs', args: ['2.1'] },
  { callId: 'quote' },
);
const done = assistantMessage('done');
const runner = new Runner({ tracingDisabled: true });
afterEach(() => {
  setTraceProcessors([defaultProcessor()]);
  setTracingDisabled(true);
});

it('executes the trusted local example in a private working directory', async () => {
  const model = new ScriptedModel([[call], [done]]);
  const skill = await Skill.fromDirectory(path, { allowScripts: true });
  await runner.run(
    new Agent({
      name: 'post',
      model,
      skills: [skill],
      skillConfig: { selectedSkills: ['postage'] },
    }),
    'quote',
  );
  expect(JSON.stringify(model.calls[1].request.input)).toContain(
    'Shipping quote - USD 6.70 for 3 billable kg',
  );
});

it.each([false, true])(
  'deletes the sandbox after execution, failing start %s',
  async (fail) => {
    const session = scriptedSandboxSession([
      ...(fail
        ? [
            {
              method: 'start' as const,
              error: new Error('private provider detail'),
            },
          ]
        : [
            { method: 'start' as const, result: undefined },
            {
              method: 'exec' as const,
              result: {
                output: 'calculated',
                stdout: 'calculated',
                stderr: '',
                wallTimeSeconds: 1,
                exitCode: 0,
              },
            },
          ]),
      { method: 'delete' as const, result: undefined },
    ]);
    // Keep the exec capability present when startup fails before the first command.
    if (fail) Object.assign(session, { exec: vi.fn() });
    const create = vi.fn(async () => session);
    const scriptRuntime = ScriptRuntime.sandbox({
      client: { backendId: 'mock', create },
      options: {},
      command: ['node'],
      runtimeId: 'test',
      extensions: ['.mjs'],
    });
    const skill = await Skill.fromDirectory(path, {
      allowScripts: true,
      scriptRuntime,
    });
    const model = new ScriptedModel([[call], [done]]);
    await runner.run(
      new Agent({
        name: 'desk',
        model,
        skills: [skill],
        skillConfig: { selectedSkills: ['postage'] },
      }),
      'quote',
    );
    expect(JSON.stringify(model.calls[1].request.input)).toContain(
      fail ? 'Skill script failed.' : 'calculated',
    );
    expect(session.calls.map((c) => c.method)).toEqual(
      fail ? ['start', 'delete'] : ['start', 'exec', 'delete'],
    );
  },
);

it('limits sandbox staging and callable scripts while keeping shared assets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'postage-'));
  try {
    await cp(path, root, { recursive: true });
    await writeFile(join(root, 'scripts/helper.mjs'), 'export const rate = 1;');
    await writeFile(join(root, 'scripts/rates.json'), '{}');
    const session = scriptedSandboxSession([
      {
        method: 'exec',
        result: {
          output: 'ok',
          stdout: 'ok',
          stderr: '',
          wallTimeSeconds: 1,
          exitCode: 0,
        },
      },
      { method: 'delete', result: undefined },
    ]);
    const create = vi.fn(async () => session);
    const scriptRuntime = ScriptRuntime.sandbox({
      client: { backendId: 'mock', create },
      options: {},
      command: ['node'],
      runtimeId: 'quote',
      extensions: ['.mjs'],
      allowedScripts: ['scripts/quote.mjs'],
    });
    const skill = await Skill.fromDirectory(root, {
      allowScripts: true,
      scriptRuntime,
    });
    const model = new ScriptedModel([
      [
        functionCall(
          'run_skill_script',
          { skill_name: 'postage', path: 'scripts/helper.mjs', args: [] },
          { callId: 'helper' },
        ),
      ],
      [call],
      [done],
    ]);
    await runner.run(
      new Agent({
        name: 'desk',
        skills: [skill],
        skillConfig: { selectedSkills: ['postage'] },
        model,
      }),
      'quote',
    );
    expect(JSON.stringify(model.calls[1].request.input)).toContain(
      'Unknown script',
    );
    expect(JSON.stringify(model.calls[2].request.input)).toContain('ok');
    expect(create).toHaveBeenCalledExactlyOnceWith({
      manifest: {
        entries: {
          'SKILL.md': expect.anything(),
          'assets/rates.json': expect.anything(),
          'scripts/quote.mjs': expect.anything(),
        },
      },
      options: {},
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('stops a disposable sandbox on abort while the command is still pending', async () => {
  const controller = new AbortController();
  let rejectCommand!: (error: Error) => void;
  const session = scriptedSandboxSession([
    {
      method: 'exec',
      respond: () =>
        new Promise<never>((_, reject) => {
          rejectCommand = reject;
        }),
    },
    { method: 'shutdown', result: undefined },
    { method: 'delete', result: undefined },
  ]);
  const scriptRuntime = ScriptRuntime.sandbox({
    client: { backendId: 'mock', create: async () => session },
    options: {},
    command: ['node'],
    runtimeId: 'cancel',
    extensions: ['.mjs'],
  });
  const skill = await Skill.fromDirectory(path, {
    allowScripts: true,
    scriptRuntime,
  });
  const model = new ScriptedModel([[call]]);
  const agent = new Agent({
    name: 'desk',
    model,
    skills: [skill],
    skillConfig: { selectedSkills: ['postage'] },
  });
  const reason = new Error('cancel quote');
  const run = runner.run(agent, 'quote', { signal: controller.signal });
  const rejection = expect(run).rejects.toBe(reason);
  await vi.waitFor(() => expect(session.calls[0]?.method).toBe('exec'));
  controller.abort(reason);
  try {
    await vi.waitFor(() =>
      expect(session.calls.map((c) => c.method)).toEqual([
        'exec',
        'shutdown',
        'delete',
      ]),
    );
  } finally {
    rejectCommand(new Error('command stopped'));
    await rejection;
  }
  expect(session.calls).toHaveLength(3);
  expect(model.calls).toHaveLength(1);
});

it('rejects overlapping workspace and direct skill names before dispatch', async () => {
  const skill = await Skill.fromDirectory(path);
  const model = new ScriptedModel([[done]]);
  const agent = new SandboxAgent({
    name: 'desk',
    model,
    skills: [skill],
    capabilities: [
      workspaceSkills({
        skills: [
          { name: 'postage', description: 'Post', content: skill.markdown },
        ],
      }),
    ],
  });
  await expect(
    new Runner({
      sandbox: {
        session: scriptedSandboxSession([
          { method: 'applyManifest', result: undefined },
        ]),
      },
      tracingDisabled: true,
    }).run(agent, 'quote'),
  ).rejects.toThrow(/overlap/);
  expect(model.calls).toHaveLength(0);
});

it.each([
  { sensitive: true, filter: false },
  { sensitive: false, filter: false },
  { sensitive: true, filter: true },
])(
  'traces only delivered procedures with the configured data policy %j',
  async ({ sensitive, filter }) => {
    const turns: TurnSpanData[] = [];
    const custom: string[] = [];
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {},
        async shutdown() {},
        async forceFlush() {},
        async onSpanEnd(span) {
          if (span.spanData.type === 'custom') custom.push(span.spanData.name);
          if (span.spanData.type === 'turn')
            turns.push(span.spanData as TurnSpanData);
        },
      },
    ]);
    const model = new ScriptedModel([
      [
        functionCall(
          'read_skill',
          { skill_name: 'shipping' },
          { callId: 'read' },
        ),
      ],
      [done],
    ]);
    const shipping = new Skill({
      name: 'shipping',
      description: 'quote',
      markdown: 'private rates',
    });
    const policy = new Skill({
      name: 'policy',
      description: 'returns',
      markdown: 'private policy',
    });
    const desk = new Agent({
      name: 'desk',
      model,
      skills: [shipping, policy],
      skillConfig: { selectedSkills: ['policy'], diagnostics: true },
    });
    await new Runner({
      traceIncludeSensitiveData: sensitive,
      callModelInputFilter: ({ modelData }) =>
        filter
          ? {
              instructions: 'trimmed',
              input: modelData.input.filter(
                (i) =>
                  i.type !== 'function_call_result' &&
                  i.type !== 'function_call',
              ),
            }
          : modelData,
    }).run(desk, 'quote');
    expect(turns).toHaveLength(2);
    expect(custom.filter((n) => n === 'skill_resolution')).toHaveLength(1);
    expect(custom.filter((n) => n === 'skill_read')).toHaveLength(2);
    expect(turns[1].skills).toEqual(
      filter
        ? undefined
        : {
            instructions: [sensitive ? 'standalone:policy' : null],
            read_skill: [sensitive ? 'standalone:shipping' : null],
          },
    );
  },
);

it('refuses transcript-only sessions before start and still cleans up for untyped clients', async () => {
  const session = scriptedSandboxSession([
    { method: 'delete', result: undefined },
  ]);
  const scriptRuntime = ScriptRuntime.sandbox({
    // @ts-expect-error A structured exec result is required even if the client has execCommand.
    client: { backendId: 'text-only', create: async () => session },
    options: {},
    command: ['node'],
    runtimeId: 'invalid',
    extensions: ['.mjs'],
  });
  const skill = await Skill.fromDirectory(path, {
    allowScripts: true,
    scriptRuntime,
  });
  const model = new ScriptedModel([[call], [done]]);
  await runner.run(
    new Agent({
      name: 'desk',
      model,
      skills: [skill],
      skillConfig: { selectedSkills: ['postage'] },
    }),
    'quote',
  );
  expect(session.calls.map((c) => c.method)).toEqual(['delete']);
  expect(JSON.stringify(model.calls[1].request.input)).toContain(
    'Skill script failed.',
  );
});

it('lets the tool parser handle null arguments before any script runs', async () => {
  const execute = vi.fn(async () => 'unreachable');
  const skill = await Skill.fromDirectory(path, {
    allowScripts: true,
    scriptRuntime: new ScriptRuntime({
      runtimeId: 'test',
      runner: execute,
      extensions: ['.mjs'],
      needsApproval: true,
    }),
  });
  const model = new ScriptedModel([
    [functionCall('run_skill_script', 'null', { callId: 'bad' })],
    [done],
  ]);
  const result = await runner.run(
    new Agent({
      name: 'post',
      skills: [skill],
      model,
      skillConfig: { selectedSkills: ['postage'] },
    }),
    'quote',
  );
  expect(result.finalOutput).toBe('done');
  expect(execute).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')(
  'finishes when a local script leaves a helper holding stdout',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'postage-'));
    try {
      await cp(path, root, { recursive: true });
      await writeFile(
        join(root, 'scripts/quote.mjs'),
        `
    import { spawn } from 'node:child_process';
    const helper=spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{stdio:['ignore','inherit','ignore']});
    helper.unref();
    console.log('finished quote');
  `,
      );
      const skill = await Skill.fromDirectory(root, { allowScripts: true });
      const model = new ScriptedModel([[call], [done]]);
      await runner.run(
        new Agent({
          name: 'desk',
          skills: [skill],
          model,
          skillConfig: { selectedSkills: ['postage'] },
        }),
        'quote',
      );
      expect(JSON.stringify(model.calls[1].request.input)).toContain(
        'finished quote',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  5000,
);
