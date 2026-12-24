import {
  Agent,
  Runner,
  tool,
  type Model,
  type ModelSettings,
  type Skill,
} from '@openai/agents';
import { z } from 'zod';
import { calls, outputs, skillDocuments } from './eval.ts';

type Options = {
  model: string | Model;
  settings?: ModelSettings;
  maxTurns?: number;
  execute: (command: string) => Promise<string>;
};
type Catalog = 'full' | 'compact';

/** The caller must provide a fresh isolated executor. Keep skill files out of the control workspace. */
export function runSkillsBench(
  markdown: string,
  options: Options & { skills: Skill[]; catalog: Catalog | null },
) {
  const text = markdown.replaceAll('\r\n', '\n');
  const end = text.indexOf('\n---\n');
  if (!text.startsWith('---\n') || end < 0 || !text.slice(end + 5).trim())
    throw new Error('Expected task.md metadata and instructions.');
  return trial(
    text.slice(end + 5).trim(),
    options.catalog ? options.skills : [],
    options.catalog ?? 'full',
    options,
  );
}

export function runSkillUse(
  prompt: string,
  options: Options & { skill: Skill; catalog: Catalog },
) {
  return trial(prompt, [options.skill], options.catalog, options);
}

async function trial(
  prompt: string,
  skills: Skill[],
  catalog: Catalog,
  { model, settings, maxTurns = 20, execute }: Options,
) {
  const bash = tool({
    name: 'bash',
    description:
      'Run a bash command in the task workspace. Use it to inspect, edit and test files.',
    parameters: z.object({ command: z.string() }),
    execute: ({ command }) => execute(command),
    errorFunction: null,
  });
  const agent = new Agent({
    name: 'Task',
    model,
    tools: [bash],
    skills,
    skillConfig: { catalog, allowScripts: false },
    modelSettings: settings ?? { store: false },
  });
  const requests: Map<string, string>[] = [];
  const runner = new Runner({
    tracingDisabled: true,
    callModelInputFilter: ({ modelData }) => {
      requests.push(outputs(modelData.input));
      return modelData;
    },
  });
  const result = await runner.run(agent, prompt, { maxTurns });
  const items = outputs(result.history);
  const docs = skillDocuments(skills);
  const steps = [...calls(result.rawResponses)].map(
    ({ callId, name, args, turn }) => {
      const value = items.get(callId);
      const body = docs.get(String(args.skill_name));
      const delivered =
        value !== undefined &&
        requests.some((r, i) => i > turn && r.get(callId) === value) &&
        (name !== 'read_skill' ||
          (!!body && (value === body || value.startsWith(body + '\n\n'))));
      return { callId, name, args, result: value, delivered };
    },
  );
  return {
    answer: result.finalOutput,
    steps,
    usage: result.state.usage,
    turns: requests.length,
    skills: [...docs.keys()],
  };
}

/** The external scorer detects attempts. Check step.delivered separately before claiming receipt. */
export function* skillUseTrace(
  run: Awaited<ReturnType<typeof trial>>,
  model: string,
) {
  yield {
    type: 'system',
    subtype: 'init',
    model,
    skills: run.skills,
    tools: ['Skill', 'Bash'],
  };
  for (const [index, step] of run.steps.entries()) {
    if (step.result === undefined) throw new Error('Missing tool result.');
    const name =
      step.name === 'read_skill'
        ? 'Skill'
        : step.name === 'bash'
          ? 'Bash'
          : step.name;
    const args = name === 'Skill' ? { skill: step.args.skill_name } : step.args;
    for (const event of [
      {
        type: 'content_block_start',
        content_block: { type: 'tool_use', id: step.callId, name },
      },
      {
        type: 'content_block_delta',
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) },
      },
      { type: 'content_block_stop' },
    ])
      yield { type: 'stream_event', event: { index, ...event } };
    yield {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: step.callId,
            content: step.result,
          },
        ],
      },
    };
  }
  yield {
    type: 'result',
    result: run.answer,
    num_turns: run.turns,
    is_error: false,
  };
}
