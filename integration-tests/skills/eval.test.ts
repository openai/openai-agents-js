import { expect, it, vi } from 'vitest';
import { Skill } from '@openai/agents';
import {
  assistantMessage,
  functionCall,
  ScriptedModel,
} from '@openai/agents/testing';
import { evaluate } from './eval.ts';
import { runSkillUse, skillUseTrace, runSkillsBench } from './tasks.ts';

const skill = new Skill({
  name: 'post',
  description: 'Look up a parcel.',
  markdown: 'Use route X.',
});
const base = {
  catalog: 'full' as const,
  variant: 'sdk' as const,
  skills: [skill],
  instructions: 'Return one code.',
  description: 'Find a record.',
  routes: { X: 'yes', Y: 'sent' },
};
const task = {
  name: 'desk',
  category: 'order',
  prompt: 'Where is it?',
  target: 'post',
  route: 'X',
  answer: 'yes',
};
const read = functionCall(
  'read_skill',
  { skill_name: 'post' },
  { callId: 'read' },
);
const lookup = functionCall('lookup', { route: 'X' }, { callId: 'record' });
const done = assistantMessage('yes');

it.each([true, false])(
  'scores a correct answer separately from procedure delivery (parallel %s)',
  async (parallel) => {
    const model = new ScriptedModel(
      parallel ? [[read, lookup], [done]] : [[read], [lookup], [done]],
    );
    const result = await evaluate({
      ...base,
      kind: 'support',
      case: task,
      model,
    });
    expect(result).toMatchObject({
      first_correct: true,
      delivered: true,
      outcome: true,
      procedure: !parallel,
    });
    expect(model.calls[0].request.systemInstructions).not.toContain(
      skill.markdown,
    );
  },
);

it('separates selection, abstention, and delivery, including the intent comparison', async () => {
  const model = new ScriptedModel([[read]]);
  const result = await evaluate({
    ...base,
    variant: 'intent',
    guidance: 'Alternative.',
    kind: 'selection',
    case: task,
    model,
  });
  expect(result).toMatchObject({
    first_correct: true,
    delivered: false,
    abstained: false,
    procedure: null,
    requests: 1,
  });
  expect(model.calls[0].request.systemInstructions).toContain('Alternative.');
  expect(
    await evaluate({
      ...base,
      kind: 'selection',
      case: { ...task, target: null },
      model: new ScriptedModel([[done]]),
    }),
  ).toMatchObject({ abstained: true, first_correct: true });
});

it('checks replay, order and the previous decision before a dependent lookup', async () => {
  const quote = functionCall('lookup', { route: 'Y' }, { callId: 'quote' });
  const model = new ScriptedModel([
    [read],
    [assistantMessage('clarify')],
    [lookup],
    [quote],
    [assistantMessage('sent')],
  ]);
  const result = await evaluate({
    ...base,
    kind: 'workflow',
    case: {
      ...task,
      steps: [
        {
          prompt: 'What now?',
          answer: 'clarify',
          skills: ['post'],
          actions: [],
        },
        {
          prompt: 'Unpaid.',
          answer: 'sent',
          skills: ['post'],
          actions: [
            ['X', 'post'],
            ['Y', 'post'],
          ],
        },
      ],
    },
    model,
  });
  expect(result).toMatchObject({
    outcome: true,
    procedure: true,
    reads: 1,
    requests: 5,
  });
});

it('reports Reach attempts separately from receipt', async () => {
  const markdown =
    '---\nname: post\ndescription: Look up a parcel.\n---\nUse X.';
  const model = new ScriptedModel([[read], [done]]);
  expect(
    await evaluate({
      kind: 'reach',
      catalog: 'full',
      skills: [{ ...skill, markdown }],
      model: new ScriptedModel([[read]]),
      maxTurns: 1,
      prompt: 'Track a parcel',
    }),
  ).toMatchObject({
    exhausted: true,
    turns: 1,
    reads: [{ name: 'post', succeeded: true, delivered: false }],
  });
  expect(
    await evaluate({
      kind: 'reach',
      catalog: 'compact',
      skills: [{ ...skill, markdown }],
      model,
      maxTurns: 3,
      prompt: 'Track a parcel',
    }),
  ).toMatchObject({
    turns: 2,
    reads: [{ name: 'post', succeeded: true, delivered: true }],
  });
});

it('exports tool IDs and runs the no-skill control without exposing task metadata', async () => {
  const execute = vi.fn(async () => 'OK');
  const model = new ScriptedModel([
    [read],
    [functionCall('bash', { command: 'pwd' }, { callId: 'exec' })],
    [done],
  ]);
  const trial = await runSkillUse('track', {
    skill,
    model,
    execute,
    catalog: 'compact',
  });
  expect(trial.steps.map((s) => s.delivered)).toEqual([true, true]);
  expect(execute).toHaveBeenCalledWith('pwd');
  expect([...skillUseTrace(trial, 'test')]).toContainEqual({
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: 'read', content: skill.markdown },
      ],
    },
  });
  const control = new ScriptedModel([[done]]);
  await runSkillsBench('---\nsecret: metadata\n---\nTrack.', {
    skills: [skill],
    execute,
    catalog: null,
    model: control,
  });
  expect(control.calls[0].request.tools.map((t) => t.name)).toEqual(['bash']);
  expect(JSON.stringify(control.calls[0].request.input)).not.toContain(
    'secret',
  );
});

it('scores each qualified document separately when short names overlap', async () => {
  const skills = ['returns', 'shipping'].map(
    (source) =>
      new Skill({
        name: 'status',
        source,
        description: 'lookup',
        markdown: 'Read ' + source,
      }),
  );
  const model = new ScriptedModel([
    ['returns:status', 'shipping:status'].map((name) =>
      functionCall('read_skill', { skill_name: name }, { callId: name }),
    ),
    [done],
  ]);
  const trial = await runSkillsBench('---\ntask: status\n---\nCheck both.', {
    skills,
    execute: vi.fn(),
    model,
    catalog: 'full',
  });
  expect(trial.skills).toEqual(['returns:status', 'shipping:status']);
  expect(trial.steps.map((s) => [s.result, s.delivered])).toEqual([
    ['Read returns', true],
    ['Read shipping', true],
  ]);
});
