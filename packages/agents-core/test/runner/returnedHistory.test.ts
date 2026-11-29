import { expect, it } from 'vitest';
import { Agent, Runner } from '../../src';
import { assistantMessage, ScriptedModel } from '../../src/testing';
import type { AgentInputItem } from '../../src/types';

// Text replies from result.history have been carrying both metadata records.
function reply(
  text: string,
  id: string,
  phase?: 'commentary' | 'final_answer',
) {
  return {
    providerData: phase ? { phase } : {},
    id,
    type: 'message' as const,
    role: 'assistant' as const,
    ...(phase ? { phase } : {}),
    status: 'completed' as const,
    content: [
      {
        providerData: {
          annotations: [] as unknown[],
          logprobs: [] as unknown[],
        },
        type: 'output_text' as const,
        text,
      },
    ],
  };
}
function history(): AgentInputItem[] {
  return Array.from({ length: 40 }, (_, index) => ({
    role: 'user',
    content: `row-${index}`,
  }));
}
function objects(value: unknown, found = new Set<object>()) {
  if (value && typeof value === 'object' && !found.has(value)) {
    found.add(value);
    for (const item of Object.values(value)) objects(item, found);
  }
  return found;
}

it.each([
  [false, undefined],
  [true, undefined],
  [false, 'commentary'],
  [true, 'final_answer'],
] as const)(
  'keeps returned text histories independently writable (stream %s, phase %s)',
  async (stream, phase) => {
    const model = new ScriptedModel([
      [reply('reply', 'response', phase)],
      [assistantMessage('done')],
      [assistantMessage('done')],
    ]);
    const runner = new Runner({ tracingDisabled: true });
    const agent = new Agent({ name: 'Returned replies', model });
    const returned = (await runner.run(agent, 'start')).history.at(-1)!;
    expect(returned).toEqual(reply('reply', 'response', phase));
    expect(Object.keys(returned)).toEqual([
      'providerData',
      'id',
      'type',
      'role',
      ...(phase ? ['phase'] : []),
      'status',
      'content',
    ]);
    const input = history();
    input[35] = returned;
    const first = stream
      ? await runner.run(agent, input, { stream: true })
      : await runner.run(agent, input);
    if ('completed' in first) {
      for await (const event of first) void event;
      await first.completed;
    }
    const saved = first.state._currentTurnSessionHistoryTransactionInputItems;
    if (!saved) throw new Error('Missing saved input');
    const firstHistory = first.history;
    const second = await runner.run(agent, input);
    expect(saved).toEqual(input);
    expect(firstHistory.slice(0, input.length)).toEqual(input);
    expect(
      second.state._currentTurnSessionHistoryTransactionInputItems,
    ).toEqual(input);
    const nextSaved =
      second.state._currentTurnSessionHistoryTransactionInputItems;
    if (!nextSaved) throw new Error('Missing saved input');
    const graphs = [input[35], saved[35], nextSaved[35]].map((value) =>
      objects(value),
    );
    for (let index = 0; index < graphs.length; index++) {
      expect(graphs[index].size).toBe(7);
      for (const other of graphs.slice(index + 1))
        for (const object of graphs[index])
          expect(other.has(object)).toBe(false);
    }
    const snapshot = structuredClone(firstHistory);
    const row = input[35] as ReturnType<typeof reply>;
    row.id = 'edited';
    row.content[0].text = 'changed';
    Object.assign(row.providerData, { changed: true });
    if (phase)
      row.providerData.phase =
        phase === 'commentary' ? 'final_answer' : 'commentary';
    row.content[0].providerData.annotations.push({ changed: true });
    row.content[0].providerData.logprobs.push(1);
    expect(first.history).toEqual(snapshot);
  },
);

it.each(['within reply', 'between replies'] as const)(
  'keeps native state aliases %s',
  async (mode) => {
    const left = reply('left', 'left'),
      right = reply('right', 'right');
    if (mode === 'within reply')
      right.content[0].providerData.logprobs =
        right.content[0].providerData.annotations;
    else right.providerData = left.providerData;
    const input = history();
    input[35] = left;
    input[36] = right;
    const runner = new Runner({ tracingDisabled: true });
    let shared: boolean | undefined;
    runner.on('agent_start', (_context, _agent, items) => {
      if (!items) throw new Error('Missing editable input');
      const rows = items as ReturnType<typeof reply>[];
      shared =
        mode === 'within reply'
          ? rows[36].content[0].providerData.annotations ===
            rows[36].content[0].providerData.logprobs
          : rows[35].providerData === rows[36].providerData;
    });
    const model = new ScriptedModel([[assistantMessage('done')]]);
    const result = await runner.run(
      new Agent({ name: 'Returned replies', model }),
      input,
    );
    expect(shared).toBe(true);
    expect(result.input).toEqual(input);
    expect(
      result.state._currentTurnSessionHistoryTransactionInputItems,
    ).toEqual(input);
  },
);
