import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import * as voice from '@openai/agents/realtime';
import * as sandbox from '@openai/agents/sandbox';
import { scriptedSandboxSession } from '@openai/agents/testing';
import { ScriptedRealtimeTransport } from '@openai/agents/realtime/testing';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ScriptedModel,
  functionCall,
  assistantMessage,
} from '@openai/agents/testing';

import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as esm from '@openai/agents';

const require = createRequire(import.meta.url);
const cjs = require('@openai/agents');
esm.setTracingDisabled(true);
cjs.setTracingDisabled(true);

test('loads ordinary agents with a non-extensible global', () => {
  execFileSync(
    process.execPath,
    [
      '--input-type=commonjs',
      '-e',
      `
      require('zod');
      require('openai');
      Object.preventExtensions(globalThis);
      const { Agent } = require('@openai/agents');
      new Agent({ name: 'desk' });
    `,
    ],
    { cwd: new URL('../../', import.meta.url) },
  );
});

test('retains the catalog of an unused agent tool across module formats', async () => {
  const childModel = new ScriptedModel([[assistantMessage('unreachable')]]);
  const child = new cjs.Agent({
    model: childModel,
    name: 'returns',
    skills: [
      cjs.Skill.fromMarkdown(
        '---\nname: policy\ndescription: Check returns.\n---\nCheck order date.',
      ),
    ],
  });
  const pause = cjs.tool({
    name: 'pause',
    description: 'Ask before proceeding.',
    parameters: z.object({}),
    needsApproval: true,
    execute: () => 'ok',
  });
  const review = child.asTool({
    toolName: 'review',
    toolDescription: 'Review a return.',
  });
  const desk = new cjs.Agent({
    name: 'desk',
    model: new ScriptedModel([
      [functionCall('pause', {}, { callId: 'wait' })],
      [functionCall('review', { input: 'return' }, { callId: 'review' })],
      [assistantMessage('done')],
    ]),
    tools: [pause, review],
  });
  const runner = new cjs.Runner({ tracingDisabled: true });
  const result = await runner.run(desk, 'pause');
  const saved = result.state.toString();
  const restored = await esm.RunState.fromString(desk, saved);
  restored.approve(restored.getInterruptions()[0]);
  await assert.rejects(
    new esm.Runner({ tracingDisabled: true }).run(desk, restored),
    /same SDK module/,
  );
  assert.equal(childModel.calls.length, 0);
  await assert.rejects(
    esm.RunState.fromString(desk.clone({ tools: [pause] }), saved),
    /pinned/,
  );
});

test('keeps the released handoff identity with unused same-name agent tools', async () => {
  const model = new ScriptedModel([
    [functionCall('to_bravo', {}, { callId: 'transfer' })],
    [functionCall('pause', {}, { callId: 'wait' })],
    [assistantMessage('done')],
  ]);
  const called = [];
  const desk = (instructions, sdk = esm) =>
    new sdk.Agent({
      name: 'Desk',
      model,
      instructions,
      tools: [
        sdk.tool({
          name: 'pause',
          description: 'Pause for review.',
          parameters: z.object({}),
          needsApproval: true,
          execute: () => {
            called.push(instructions);
            return 'ok';
          },
        }),
      ],
    });
  const root = new esm.Agent({
    name: 'Root',
    model,
    handoffs: [
      esm.handoff(desk('bravo'), { toolNameOverride: 'to_bravo' }),
      desk('alpha', cjs),
    ],
    tools: [
      new cjs.Agent({ name: 'Desk', instructions: 'alpha' }).asTool({
        toolName: 'other',
        toolDescription: 'Other desk.',
      }),
      ...esm.toolNamespace({
        name: 'helpers',
        description: 'Helpers',
        tools: [
          desk('alpha').asTool({
            toolName: 'review',
            toolDescription: 'Review a return.',
          }),
        ],
      }),
    ],
  });
  const runner = new esm.Runner({ tracingDisabled: true });
  const result = await runner.run(root, 'transfer');
  const saved = result.state.toJSON();
  assert.deepEqual(saved.currentAgent, { name: 'Desk' });
  const restored = await esm.RunState.fromString(root, JSON.stringify(saved));
  restored.approve(restored.getInterruptions()[0]);
  await runner.run(root, restored);
  assert.deepEqual(called, ['bravo']);
});

test('rejects a wrapped SandboxAgent from another SDK module before model dispatch', async () => {
  const target = new ScriptedModel([[assistantMessage('unreachable')]]);
  const child = new (require('@openai/agents/sandbox').SandboxAgent)({
    name: 'desk',
    model: target,
    skills: [
      cjs.Skill.fromMarkdown(
        '---\nname: policy\ndescription: Check orders.\n---\nCheck order date.',
      ),
    ],
  });
  const root = new esm.Agent({
    name: 'Root',
    model: new ScriptedModel([
      [functionCall('transfer_to_desk', {}, { callId: 'transfer' })],
    ]),
    handoffs: [cjs.handoff(child)],
  });
  await assert.rejects(
    new esm.Runner({ tracingDisabled: true }).run(root, 'transfer'),
    /same SDK module for the Runner and SandboxAgent/,
  );
  assert.equal(target.calls.length, 0);
});

test('consumes a skill from the other Node module format', async () => {
  for (const [producer, consumer] of [
    [esm, cjs],
    [cjs, esm],
  ]) {
    const policy = producer.Skill.fromMarkdown(
      '---\nname: policy\ndescription: Check returns.\n---\nUnworn items only.',
    );
    const desk = new consumer.Agent({
      name: 'desk',
      skills: [policy],
      skillConfig: { selectedSkills: ['policy'] },
    });
    assert.match(
      await desk.getSystemPrompt(new consumer.RunContext()),
      /Unworn items only/,
    );
  }
});

test('binds saved script approval to the same runtime across module formats', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-approval-'));
  try {
    await mkdir(join(dir, 'scripts'));
    await writeFile(
      join(dir, 'SKILL.md'),
      '---\nname: badge\ndescription: Print badges\n---\nRender a badge.',
    );
    await writeFile(join(dir, 'scripts/render.sql'), 'SELECT 1');
    for (const [producer, consumer] of [
      [esm, cjs],
      [cjs, esm],
    ]) {
      const model = new ScriptedModel([
        [functionCall('transfer_to_print', {}, { callId: 'delegate' })],
        [
          functionCall(
            'run_skill_script',
            { skill_name: 'badge', path: 'scripts/render.sql', args: [] },
            { callId: 'render' },
          ),
        ],
        [assistantMessage('done')],
      ]);
      const skill = await producer.Skill.fromDirectory(dir);
      const runner = new consumer.Runner({ tracingDisabled: true });
      const executions = [];
      const makeAgent = (runtimeId) => {
        const child = (recipient) =>
          new producer.Agent({
            name: 'print',
            skills: [skill],
            model,
            skillConfig: {
              selectedSkills: ['badge'],
              allowScripts: true,
              scriptRuntime: new producer.ScriptRuntime({
                runtimeId,
                extensions: ['.sql'],
                needsApproval: true,
                runner: async () => {
                  executions.push(recipient);
                  return 'created';
                },
              }),
            },
          });
        return new producer.Agent({
          name: 'desk',
          model,
          handoffs: [
            producer.handoff(child('primary'), {
              toolNameOverride: 'transfer_to_print',
            }),
            producer.handoff(child('backup'), {
              toolNameOverride: 'transfer_to_backup',
            }),
          ],
        });
      };
      const agent = makeAgent('original');
      const result = await runner.run(agent, 'print');
      assert.equal(result.interruptions.length, 1);
      const saved = result.state.toString();
      await assert.rejects(
        consumer.RunState.fromString(makeAgent('replacement'), saved),
        /pinned/,
      );
      const state = await consumer.RunState.fromString(agent, saved);
      state.approve(state.getInterruptions()[0]);
      assert.equal((await runner.run(agent, state)).finalOutput, 'done');
      assert.deepEqual(executions, ['primary']);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('accepts voice catalogs and detects workspace overlaps across Node exports', async () => {
  const otherVoice = require('@openai/agents/realtime');
  const otherSandbox = require('@openai/agents/sandbox');
  const document =
    '---\nname: policy\ndescription: Check returns.\n---\nCheck order date.';
  const skill = esm.Skill.fromMarkdown(document);
  for (const [source, receiver] of [
    [voice, otherVoice],
    [otherVoice, voice],
  ]) {
    const agent = new source.RealtimeAgent({ name: 'voice', skills: [skill] });
    const config = await receiver.RealtimeSession.computeInitialSessionConfig(
      agent,
      { transport: new ScriptedRealtimeTransport(), tracingDisabled: true },
    );
    assert.ok(config.tools.some((t) => t.name === 'read_skill'));
  }
  for (const [source, receiver, core] of [
    [sandbox, otherSandbox, cjs],
    [otherSandbox, sandbox, esm],
  ]) {
    const model = new ScriptedModel([[assistantMessage('unreachable')]]);
    const desk = new receiver.SandboxAgent({
      name: 'desk',
      model,
      skills: [skill],
      capabilities: [
        source.skills({
          skills: [
            {
              name: 'policy',
              description: 'Check returns.',
              content: document,
            },
          ],
        }),
      ],
    });
    const runner = new core.Runner({
      tracingDisabled: true,
      sandbox: {
        session: scriptedSandboxSession([
          { method: 'applyManifest', result: undefined },
        ]),
      },
    });
    await assert.rejects(runner.run(desk, 'check'), /overlap/);
    assert.equal(model.calls.length, 0);
  }
});
