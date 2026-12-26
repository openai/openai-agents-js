import {
  Agent,
  Runner,
  Skill,
  tool,
  user,
  MaxTurnsExceededError,
  type Model,
  type RunItem,
  type AgentInputItem,
  type ModelInputData,
  type ModelResponse,
} from '@openai/agents';
import { z } from 'zod';

type Step = {
  prompt: string;
  answer: string;
  skills: string[];
  actions: [string, string | null][];
};
type Case = {
  name: string;
  category: string;
  prompt: string;
  target: string | null;
  route: string | null;
  answer: string | null;
  steps?: Step[];
};
type Settings = {
  skills: ConstructorParameters<typeof Skill>[0][];
  catalog: 'compact' | 'full';
  model: string | Model;
};
export type Trial = Settings &
  (
    | {
        kind: 'reach';
        maxTurns: number;
        prompt: string;
      }
    | {
        kind: 'selection' | 'support' | 'transfer' | 'workflow';
        case: Case;
        variant: 'intent' | 'sdk';
        guidance?: string;
        description: string;
        routes: Record<string, string>;
        instructions: string;
      }
  );

export function outputs(input: AgentInputItem[]) {
  const items = new Map<string, string>();
  for (const item of input) {
    if (item.type !== 'function_call_result') continue;
    const result = Array.isArray(item.output) ? item.output[0] : item.output;
    const value =
      typeof result === 'string'
        ? result
        : result && 'text' in result
          ? result.text
          : undefined;
    if (typeof value === 'string') items.set(item.callId, value);
  }
  return items;
}

function override(data: ModelInputData, guidance: string) {
  const marker = '## Direct skills\n';
  const prompt = data.instructions ?? '';
  const index = prompt.lastIndexOf(marker);
  const start = index + marker.length;
  const end = prompt.indexOf('\n', start);
  if (index < 0 || end < 0)
    throw new Error('Check the skill guidance comparison adapter.');
  data.instructions = prompt.slice(0, start) + guidance + prompt.slice(end);
}

export function* calls(responses: ModelResponse[]) {
  for (const [turn, response] of responses.entries()) {
    for (const item of response.output) {
      if (item.type !== 'function_call') continue;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(item.arguments) ?? {};
      } catch {
        /* Malformed attempts get no credit. */
      }
      yield { turn, callId: item.callId, name: item.name, args };
    }
  }
}

export function skillDocuments(skills: Skill[]) {
  const names = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { name } of skills) {
    if (names.has(name)) ambiguous.add(name);
    names.add(name);
  }
  return new Map(
    skills.map((s) => [
      ambiguous.has(s.name) ? s.source + ':' + s.name : s.name,
      s.markdown,
    ]),
  );
}

export async function evaluate(t: Trial) {
  const routing = t.kind === 'selection';
  const routes = new Map(t.kind === 'reach' ? [] : Object.entries(t.routes));
  const actions: string[] = [];
  const requests: Map<string, string>[] = [];
  const skills = t.skills.map((s) => {
    if (t.kind !== 'reach') return new Skill(s);
    const doc = Skill.fromMarkdown(s.markdown);
    if (doc.name !== s.name || doc.description !== s.description)
      throw new Error('Catalog metadata differs from SKILL.md.');
    return doc;
  });
  const documents = skillDocuments(skills);
  const tools =
    routing || t.kind === 'reach'
      ? []
      : [
          tool({
            name: 'lookup',
            description: t.description,
            parameters: z.object({ route: z.string() }),
            execute: ({ route }) => {
              actions.push(route);
              return routes.get(route) ?? 'unknown';
            },
          }),
        ];
  const agent = new Agent({
    name: 'Desk',
    model: t.model,
    modelSettings: { maxTokens: 512, parallelToolCalls: false, store: false },
    instructions: t.kind === 'reach' ? undefined : t.instructions,
    skills,
    skillConfig: { catalog: t.catalog },
    tools,
    toolUseBehavior: routing
      ? { stopAtToolNames: ['read_skill'] }
      : 'run_llm_again',
  });
  const runner = new Runner({
    tracingDisabled: true,
    callModelInputFilter: ({ modelData }) => {
      if (t.kind !== 'reach' && t.guidance) override(modelData, t.guidance);
      requests.push(outputs(modelData.input));
      return modelData;
    },
  });
  const usage = {
    requests: 0,
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    usage_complete: true,
  };
  const start = performance.now();
  const stats = () => ({
    ...usage,
    seconds: Math.round(performance.now() - start) / 1000,
  });
  let history: AgentInputItem[] = [];
  async function step(prompt: string, maxTurns: number) {
    actions.length = 0;
    requests.length = 0;
    let answer: string | null = null;
    let responses: ModelResponse[];
    let items: RunItem[];
    const results = new Map<string, unknown>();
    try {
      const run = await runner.run(agent, [...history, user(prompt)], {
        maxTurns,
      });
      answer = String(run.finalOutput).trim();
      history = run.history;
      responses = run.rawResponses;
      items = run.newItems;
    } catch (error) {
      if (!(error instanceof MaxTurnsExceededError) || !error.state)
        throw error;
      responses = error.state._modelResponses;
      items = error.state._generatedItems;
    }
    for (const item of items)
      if (
        item.type === 'tool_call_output_item' &&
        item.rawItem.type === 'function_call_result'
      )
        results.set(item.rawItem.callId, item.output);
    usage.requests += requests.length;
    usage.usage_complete &&= requests.length === responses.length;
    for (const { usage: u } of responses) {
      usage.input_tokens += u.inputTokens;
      usage.output_tokens += u.outputTokens;
      usage.cached_tokens += u.inputTokensDetails.reduce(
        (sum, row) =>
          sum + (typeof row.cached_tokens === 'number' ? row.cached_tokens : 0),
        0,
      );
      usage.usage_complete &&= u.inputTokens > 0 && u.outputTokens > 0;
    }
    return { answer, results, events: [...calls(responses)] };
  }
  if (t.kind === 'workflow') {
    const loaded = new Map<string, { id: string; turn: number }>();
    const turns = [];
    for (const task of t.case.steps!) {
      for (const previous of loaded.values()) previous.turn = -1;
      const { answer, events } = await step(task.prompt, 8);
      function received(key: string, turn: number) {
        const read = loaded.get(key);
        return (
          !!read &&
          read.turn < turn &&
          requests[turn]?.get(read.id) === documents.get(key)
        );
      }
      let ready = true;
      const reads: string[] = [];
      let index = 0;
      let last: string | undefined;
      for (const { name, args, callId, turn } of events) {
        if (name === 'read_skill') {
          const key = String(args.skill_name);
          reads.push(key);
          if (documents.has(key)) loaded.set(key, { id: callId, turn });
        } else if (name === 'lookup') {
          const dependency = task.actions[index]?.[1];
          if (dependency) {
            ready &&= received(dependency, turn);
            if (last && dependency === task.actions[index - 1][1])
              ready &&= requests[turn]?.get(last) === 'yes';
          }
          last = callId;
          index++;
        }
      }
      const delivered = task.skills.every((k) =>
        received(k, requests.length - 1),
      );
      const correct =
        actions.length === task.actions.length &&
        task.actions.every(([route], i) => route === actions[i]);
      turns.push({
        outcome: correct && answer === task.answer,
        reads: reads.length,
        delivered,
        ready,
        correct_actions: correct,
        procedure:
          answer !== null &&
          ready &&
          delivered &&
          correct &&
          reads.every((k) => task.skills.includes(k)) &&
          new Set(reads).size === reads.length,
      });
      if (answer === null) break;
    }
    return {
      ...stats(),
      turns,
      outcome: turns.every((s) => s.outcome),
      procedure: turns.every((s) => s.procedure),
      positive: t.case.steps!.some((s) => s.skills.length > 0),
      reads: turns.reduce((n, s) => n + s.reads, 0),
    };
  }
  const { answer, events, results } = await step(
    t.kind === 'reach' ? t.prompt : t.case.prompt,
    t.kind === 'reach' ? t.maxTurns : routing ? 3 : 5,
  );
  const reads = events
    .filter((e) => e.name === 'read_skill')
    .map(({ args, callId, turn }) => {
      const name = String(args.skill_name);
      const doc = documents.get(name);
      const at = doc
        ? requests.findIndex((req, i) => i > turn && req.get(callId) === doc)
        : -1;
      return {
        name: doc ? name : null,
        succeeded: !!doc && (results.get(callId) === doc || at >= 0),
        delivered: at >= 0,
        at,
      };
    });
  if (t.kind === 'reach')
    return {
      reads: reads.map(({ name, succeeded, delivered }) => ({
        name,
        succeeded,
        delivered,
      })),
      tools: events.map((e) => e.name),
      turns: requests.length,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cached_tokens: usage.cached_tokens,
      exhausted: answer === null,
    };
  const c = t.case;
  const target = reads.find((r) => r.name && r.name === c.target);
  const correct = c.route
    ? actions.length === 1 && actions[0] === c.route
    : !actions.length;
  const abstained = answer !== null && !reads.length;
  const firstAction =
    events.find((e) => e.name === 'lookup')?.turn ?? requests.length;
  const followed = c.target
    ? reads.length === 1 && !!target?.delivered && target.at <= firstAction
    : !reads.length;
  return {
    ...stats(),
    case: c.name,
    category: c.category,
    catalog: t.catalog,
    variant: t.variant,
    catalog_size: skills.length,
    positive: c.target !== null,
    exhausted: answer === null,
    reads: reads.length,
    browses: events.filter((e) => e.name === 'list_skills').length,
    first_correct: c.target ? reads[0]?.name === c.target : abstained,
    target_read: !!target,
    delivered: !!target?.delivered,
    procedure: routing ? null : answer !== null && followed && correct,
    outcome: routing ? null : answer === c.answer && correct,
    abstained: routing ? abstained : null,
  };
}
