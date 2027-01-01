import { mkdtemp, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { expect, it, vi } from 'vitest';
import {
  Agent,
  Plugin,
  Skill,
  SkillConfig,
  ScriptRuntime,
  Runner,
  RunState,
  RunContext,
  tool,
} from '../../src';
import {
  ScriptedModel,
  functionCall,
  assistantMessage,
} from '../../src/testing';
import { SandboxAgent } from '../../src/sandbox';
import { fileURLToPath } from 'node:url';

const path = (name: string) =>
  fileURLToPath(new URL('../../../../examples/' + name, import.meta.url));
const badges = () => Skill.fromDirectory(path('skills/assets/badges'));
const read = (name: string, callId = 'read') =>
  functionCall('read_skill', { skill_name: name }, { callId });
const readResource = (callId: string) =>
  functionCall(
    'read_skill_resource',
    { skill_name: 'badges', path: 'references/limits.txt', offset: 0 },
    { callId },
  );
const resource = readResource('ref');
const render = functionCall(
  'run_skill_script',
  { skill_name: 'badges', path: 'scripts/render.sql', args: ['4'] },
  { callId: 'render' },
);
const done = assistantMessage('done');
const runner = new Runner({ tracingDisabled: true });

it.each([
  ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  [
    'café 🚀',
    '22b8c9581c75829df9ef018ebff80267c35f980ae1501f77d8a93ee193bede78',
  ],
])('hashes skill Markdown as UTF-8: %s', (markdown, expectedSha256) => {
  const skill = new Skill({ name: 'guide', description: 'Check.', markdown });
  expect(skill.sha256).toBe(expectedSha256);
});

it('delivers a complete boundary-sized document and rejects larger inline skills', async () => {
  const markdown = '界'.repeat(21845) + '!';
  const options = { name: 'guide', description: 'x'.repeat(1024), markdown };
  const model = new ScriptedModel([[read('guide')], [done]]);
  const agent = new Agent({
    name: 'desk',
    skills: [new Skill(options)],
    model,
  });
  await runner.run(agent, 'guide');
  expect(JSON.stringify(model.calls[1].request.input)).toContain(markdown);
  expect(() => new Skill({ ...options, markdown: markdown + '!' })).toThrow(
    '64 KiB',
  );
  expect(() => new Skill({ ...options, source: 'x'.repeat(65) })).toThrow(
    'Skill metadata',
  );
});

it.each(['full', 'compact'] as const)(
  'bounds descriptions across a %s catalog including plugin skills',
  (catalog) => {
    const skills = Array.from(
      { length: 22 },
      (_, index) =>
        new Skill({
          name: 'guide' + index,
          description: '界'.repeat(1024),
          markdown: 'Check.',
        }),
    );
    const plugin = new Plugin({ name: 'desk', skills: skills.slice(11) });
    expect(
      () =>
        new Agent({
          name: 'desk',
          skills: skills.slice(0, 11),
          plugins: [plugin],
          skillConfig: { catalog },
        }),
    ).toThrow('64 KiB');
  },
);

it('counts selected sections and tool guidance against the size limit', async () => {
  const skills = ['one', 'two'].map(
    (name) =>
      new Skill({
        name,
        description: 'Check.',
        markdown: 'x'.repeat(32768),
        manualOnly: true,
      }),
  );
  const agent = new Agent({ name: 'desk', skills });
  expect(await agent.getSystemPrompt(new RunContext())).not.toContain(
    'Selected procedure',
  );
  expect(() =>
    agent.clone({ skillConfig: { selectedSkills: ['one', 'two'] } }),
  ).toThrow('64 KiB');
  const directory = await mkdtemp(join(tmpdir(), 'bounded-skill-'));
  try {
    await cp(path('skills/assets/badges'), directory, { recursive: true });
    await writeFile(
      join(directory, 'SKILL.md'),
      '---\nname: badges\ndescription: Print.\n---\n'.padEnd(65536, 'x'),
    );
    const skill = await Skill.fromDirectory(directory);
    expect(() => new Agent({ name: 'desk', skills: [skill] })).toThrow(
      '64 KiB',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('resolves direct and plugin aliases before selecting or hiding a document', async () => {
  const plugin = await Plugin.fromDirectory(path('plugins/assets/returns'));
  const shipping = await Skill.fromFile(path('skills/assets/status/SKILL.md'), {
    source: 'shipping',
    manualOnly: true,
  });
  const desk = new Agent({
    name: 'desk',
    plugins: [plugin],
    skills: [shipping],
    instructions: async () => 'Help.',
    skillConfig: { allowResources: false },
  });
  const ctx = new RunContext();
  const prompt = await desk.getSystemPrompt(ctx);
  expect(prompt).toContain('Help.');
  expect(prompt).toContain('returns:status');
  expect(prompt).not.toContain('shipping:status');
  expect(() =>
    desk.clone({ skillConfig: { selectedSkills: ['status'] } }),
  ).toThrow('ambiguous');
  const selected = desk.clone({
    skillConfig: desk.skillConfig.replace({
      catalog: 'compact',
      selectedSkills: ['shipping:status'],
    }),
  });
  expect(await selected.getSystemPrompt(ctx)).toContain(shipping.markdown);
  expect((await selected.getAllTools(ctx)).map((t) => t.name)).toEqual([
    'read_skill',
    'list_skills',
  ]);
  expect(() => desk.clone({ plugins: [plugin, plugin] })).toThrow('Duplicate');
  expect(() => new SkillConfig({ allowScripts: true })).toThrow(
    'scriptRuntime',
  );
});

it.each([false, true])(
  'gates resources on the current run, streaming %s',
  async (stream) => {
    const context = new RunContext({});
    const model = new ScriptedModel([
      [read('badges')],
      [resource],
      [done],
      [resource],
      [done],
    ]);
    const agent = new Agent({ name: 'print', skills: [await badges()], model });
    if (stream) {
      const result = await runner.run(agent, 'badges', {
        stream: true,
        context,
      });
      for await (const event of result) void event;
      await result.completed;
    } else await runner.run(agent, 'badges', { context });
    expect(JSON.stringify(model.calls[2].request.input)).toContain(
      'Allow up to ten badges',
    );
    await runner.run(agent, 'new request', { context });
    expect(JSON.stringify(model.calls[4].request.input)).toContain(
      'unselected',
    );
  },
);

it.each([false, true])(
  'keeps same-named skills distinct across a handoff and approval resume (serialized %s)',
  async (serialized) => {
    const skill = await badges();
    const model = new ScriptedModel([
      [read('badges')],
      [functionCall('transfer_to_Target', {}, { callId: 'out' })],
      [readResource('before')],
      [read('badges', 'target-read')],
      [render],
      [functionCall('transfer_to_Source', {}, { callId: 'back' })],
      [resource],
      [done],
    ]);
    const source = new Agent({
      name: 'Source',
      model,
      plugins: [new Plugin({ name: 'shipping', skills: [skill] })],
    });
    const target = new Agent({
      name: 'Target',
      model,
      plugins: [new Plugin({ name: 'returns', skills: [skill] })],
      handoffs: [source],
      skillConfig: {
        allowScripts: true,
        scriptRuntime: new ScriptRuntime({
          runtimeId: 'print',
          extensions: ['.sql'],
          needsApproval: true,
          runner: async () => 'created',
        }),
      },
    });
    source.handoffs = [target];
    const paused = await runner.run(source, 'print badges');
    expect(JSON.stringify(model.calls[3].request.input)).toContain(
      'unselected skill',
    );
    const state = serialized
      ? await RunState.fromString<undefined, typeof source>(
          source,
          paused.state.toString(),
        )
      : paused.state;
    state.approve(state.getInterruptions()[0]);
    await runner.run(source, state);
    expect(JSON.stringify(model.calls[7].request.input)).toContain(
      'Allow up to ten badges',
    );
  },
);

it.each([true, false])(
  'restores approval for only the original script runtime (approved %s)',
  async (approve) => {
    const model = new ScriptedModel([[read('badges')], [render], [done]]);
    const execute = vi.fn(async () => 'created');
    const config = (runtimeId: string) =>
      new SkillConfig({
        allowScripts: ['standalone:*'],
        scriptRuntime: new ScriptRuntime({
          runtimeId,
          extensions: ['.sql'],
          needsApproval: true,
          runner: execute,
        }),
      });
    const agent = new Agent({
      name: 'print',
      skills: [await badges()],
      model,
      skillConfig: config('test'),
    });
    const result = await runner.run(agent, 'print four');
    expect(result.interruptions).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    const saved = result.state.toString();
    const snapshot = JSON.parse(saved);
    expect(snapshot.$schemaVersion).toBe('1.29');
    snapshot.skillCatalog.selections[0][1] = 'changed';
    await expect(
      RunState.fromString(agent, JSON.stringify(snapshot)),
    ).rejects.toThrow('pinned skill selection');
    await expect(
      RunState.fromString(agent.clone({ skillConfig: config('other') }), saved),
    ).rejects.toThrow('pinned');
    const restored = await RunState.fromString(agent, saved);
    const [request] = restored.getInterruptions();
    if (approve) restored.approve(request);
    else restored.reject(request);
    const resumed = await runner.run(agent, restored);
    expect(resumed.finalOutput).toBe('done');
    expect(execute).toHaveBeenCalledTimes(approve ? 1 : 0);
  },
);

it.each([false, true])(
  'keeps a discovered skill selected after a script approval (serialized %s)',
  async (serialized) => {
    const next = functionCall(
      'run_skill_script',
      { skill_name: 'badges', path: 'scripts/render.sql', args: ['2'] },
      { callId: 'second' },
    );
    const model = new ScriptedModel([
      [read('badges')],
      [render],
      [resource],
      [next],
      [done],
    ]);
    const execute = vi.fn(async () => 'created');
    const agent = new Agent({
      name: 'print',
      model,
      skills: [await badges()],
      skillConfig: {
        allowScripts: true,
        scriptRuntime: new ScriptRuntime({
          runtimeId: 'print',
          extensions: ['.sql'],
          needsApproval: true,
          runner: execute,
        }),
      },
    });
    const first = await runner.run(agent, 'print badges');
    const state = serialized
      ? await RunState.fromString<undefined, typeof agent>(
          agent,
          first.state.toString(),
        )
      : first.state;
    state.approve(state.getInterruptions()[0]);
    const second = await runner.run(agent, state);
    expect(JSON.stringify(model.calls[3].request.input)).toContain(
      'Allow up to ten badges',
    );
    expect(second.interruptions).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);
    second.state.approve(second.interruptions[0]);
    expect((await runner.run(agent, second.state)).finalOutput).toBe('done');
    expect(execute).toHaveBeenCalledTimes(2);
  },
);

it('does not promote a local grant on a sandbox clone', async () => {
  const skill = await Skill.fromDirectory(path('skills/assets/postage'), {
    allowScripts: true,
  });
  const ctx = new RunContext();
  const agent = new SandboxAgent({
    name: 'post',
    skills: [skill],
    capabilities: [],
  });
  expect(
    (await agent.clone({}).getAllTools(ctx)).map((t) => t.name),
  ).not.toContain('run_skill_script');
});
it.each([true, false])(
  'keeps a same-turn script ineligible even when the read runs first (approval %s)',
  async (needsApproval) => {
    const model = new ScriptedModel([[read('badges'), render], [done]]);
    const execute = vi.fn(async () => 'unexpected');
    const print = new Agent({
      name: 'print',
      model,
      skills: [await badges()],
      skillConfig: {
        allowScripts: true,
        scriptRuntime: new ScriptRuntime({
          runtimeId: 'print',
          extensions: ['.sql'],
          runner: execute,
          needsApproval,
        }),
      },
    });
    const result = await runner.run(print, 'parallel', {
      toolExecution: { maxFunctionToolConcurrency: 1 },
    });
    expect(result.finalOutput).toBe('done');
    expect(JSON.stringify(model.calls[1].request.input)).toContain(
      'unselected skill',
    );
    expect(execute).not.toHaveBeenCalled();
  },
);

it('rejects a conflicting tool before model dispatch', async () => {
  const model = new ScriptedModel([]);
  const agent = new Agent({
    name: 'test',
    skills: [await badges()],
    model,
    tools: [
      tool({
        name: 'read_skill',
        description: 'conflict',
        parameters: z.object({}),
        execute: () => '',
      }),
    ],
  });
  await expect(runner.run(agent, 'test')).rejects.toThrow(
    /read_skill|collision|Duplicate enabled/,
  );
  expect(model.calls).toHaveLength(0);
});

it('cannot redirect a retained local grant to the host by replacing config', async () => {
  const runtime = new ScriptRuntime({
    runtimeId: 'restricted',
    extensions: ['.mjs'],
    runner: async () => '',
    needsApproval: true,
  });
  const skill = await Skill.fromDirectory(path('skills/assets/postage'), {
    allowScripts: true,
  });
  const agent = new Agent({
    name: 'post',
    skills: [skill],
    skillConfig: { scriptRuntime: runtime },
  });
  expect(() =>
    agent.clone({ skillConfig: { selectedSkills: ['postage'] } }),
  ).toThrow('host execution');
  expect(
    agent.clone({
      skillConfig: agent.skillConfig.replace({ catalog: 'compact' }),
    }).skillConfig.scriptRuntime,
  ).toBe(runtime);
  const denied = agent.clone({ skillConfig: { allowScripts: false } });
  expect(
    (await denied.getAllTools(new RunContext())).map((t) => t.name),
  ).not.toContain('run_skill_script');
});

async function withShippingPlugin(test: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'shipping-'));
  try {
    await writeFile(
      join(root, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'shipping',
      }),
    );
    await test(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('runs only the selected local plugin child with the built-in runtime', async () => {
  await withShippingPlugin(async (root) => {
    for (const name of ['postage', 'other']) {
      const child = join(root, 'skills', name);
      await cp(path('skills/assets/postage'), child, { recursive: true });
      await writeFile(
        join(child, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Quote shipping.\n---\nQuote shipping.`,
      );
    }
    const plugin = await Plugin.fromDirectory(root, {
      allowScripts: ['postage'],
    });
    const quote = (skill_name: string) =>
      functionCall(
        'run_skill_script',
        {
          skill_name,
          path: 'scripts/quote.mjs',
          args: ['2'],
        },
        { callId: skill_name },
      );
    const model = new ScriptedModel([
      [quote('postage'), quote('other')],
      [done],
    ]);
    const agent = new Agent({
      name: 'ship',
      plugins: [plugin],
      model,
      skillConfig: { selectedSkills: ['postage', 'other'] },
    });
    await runner.run(agent, 'quote shipping');
    const input = model.calls[1].request.input;
    for (const [callId, text] of [
      ['postage', 'Shipping quote - USD 5.55'],
      ['other', 'Unknown script'],
    ]) {
      expect(input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_result',
          callId,
          output: { type: 'text', text: expect.stringContaining(text) },
        }),
      );
    }
  });
});

it('preserves a plugin execution boundary when replacing default runtime settings', async () => {
  await withShippingPlugin(async (root) => {
    await cp(path('skills/assets/postage'), join(root, 'skills', 'postage'), {
      recursive: true,
    });
    const options = { allowScripts: false };
    const first = Plugin.fromDirectory(root, options);
    const direct = Skill.fromDirectory(join(root, 'skills/postage'), options);
    options.allowScripts = true;
    const plugin = await Plugin.fromDirectory(root, options);
    for (const config of [
      { plugins: [await first] },
      { skills: [await direct] },
      { plugins: [plugin] },
    ]) {
      const tools = await new Agent({ name: 'post', ...config }).getAllTools(
        new RunContext(),
      );
      expect(tools.some((t) => t.name === 'run_skill_script')).toBe(
        config.plugins?.[0] === plugin,
      );
    }
    const scriptRuntime = new ScriptRuntime({
      runtimeId: 'approval',
      extensions: ['.mjs'],
      runner: async () => '',
      needsApproval: true,
    });
    const agent = new Agent({
      name: 'ship',
      plugins: [plugin],
      skillConfig: { scriptRuntime },
    });
    await writeFile(
      join(root, 'skills/postage/references'),
      'invalid resource directory',
    );
    const docs = await Plugin.fromDirectory(root, {
      allowResources: [],
      allowScripts: false,
    });
    expect(docs.skills.map((s) => s.name)).toEqual(['postage']);
    expect(docs.skills[0].paths).toEqual([]);
    expect(() => agent.clone({ skillConfig: undefined })).toThrow(
      'host execution',
    );
    expect(() =>
      agent.clone({ skillConfig: { allowScripts: false } }),
    ).not.toThrow();
  });
});

it('pages UTF-8 resources by code point and rejects invalid suffixes before listing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdk-pages-'));
  try {
    await cp(path('skills/assets/badges'), root, { recursive: true });
    const name = 'references/limits.txt';
    const prefix = 'a'.repeat(16380);
    const last = '🙂'.repeat(4) + '\uFEFFend';
    await writeFile(join(root, name), '\uFEFF' + prefix + last);
    for (const byte of [0, 0xc3])
      await writeFile(
        join(root, 'references/bad' + byte + '.txt'),
        Buffer.concat([Buffer.alloc(17000, 97), Buffer.from([byte])]),
      );
    const page = (offset: number, path = name) =>
      functionCall(
        'read_skill_resource',
        { skill_name: 'badges', path, offset },
        { callId: path + offset },
      );
    const model = new ScriptedModel([
      [read('badges')],
      [
        page(0, ''),
        page(12288),
        page(16384),
        page(16381),
        page(16388),
        page(0, 'references/bad195.txt'),
      ],
      [done],
    ]);
    const agent = new Agent({
      name: 'desk',
      skills: [await Skill.fromDirectory(root)],
      model,
    });
    const result = await runner.run(agent, 'check');
    const [listing, ...pages] = result.newItems
      .flatMap((item) =>
        item.type === 'tool_call_output_item' ? [item.output] : [],
      )
      .slice(1);
    expect(listing).toContain(name);
    expect(listing).not.toContain('bad195.txt');
    expect(listing).not.toContain('bad0.txt');
    expect(pages).toEqual([
      JSON.stringify({
        text: 'a'.repeat(4092) + '🙂'.repeat(4),
        next_offset: 16384,
      }),
      JSON.stringify({ text: '\uFEFFend', next_offset: null }),
      JSON.stringify({ text: '🙂'.repeat(3) + '\uFEFFend', next_offset: null }),
      JSON.stringify({ text: '', next_offset: null }),
      'Resource unavailable.',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
