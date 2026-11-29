import { markAsUncloneable } from 'node:worker_threads';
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

// Seed through a public run, then replay the actual returned history record.
async function returnedMultipartReply() {
  const output = reply('first', 'two-parts', 'commentary');
  output.content.push(reply('second', 'unused').content[0]);
  const result = await new Runner({ tracingDisabled: true }).run(
    new Agent({
      name: 'Returned multipart seed',
      model: new ScriptedModel([[output]]),
    }),
    'seed',
  );
  const row = result.history.at(-1) as ReturnType<typeof reply>;
  expect(row.content).toHaveLength(2);
  expect(row).toStrictEqual(output);
  return row;
}

it.each([false, true])(
  'keeps returned multipart owner graphs writable and separate (stream %s)',
  async (stream) => {
    const input = history();
    input[35] = await returnedMultipartReply();
    const expected = structuredClone(input);
    let editable: AgentInputItem | undefined;
    let requested: AgentInputItem | undefined;
    const model = new ScriptedModel([
      [assistantMessage('done')],
      [assistantMessage('done')],
    ]);
    // Observe the actual SDK-to-model boundary, before ScriptedModel snapshots it.
    const inspect = (value: AgentInputItem) => {
      if (requested) return;
      requested = value;
      const row = value as ReturnType<typeof reply>;
      row.content[1].text = 'model only';
      row.content[1].providerData.logprobs.push('model score');
      expect(input).toStrictEqual(expected);
      expect(editable).toStrictEqual(expected[35]);
    };
    const response = model.getResponse;
    model.getResponse = function (request) {
      if (typeof request.input === 'string')
        throw new Error('Expected history');
      inspect(request.input[35]);
      return response.call(this, request);
    };
    const streamedResponse = model.getStreamedResponse;
    model.getStreamedResponse = async function* (request) {
      if (typeof request.input === 'string')
        throw new Error('Expected history');
      inspect(request.input[35]);
      yield* streamedResponse.call(this, request);
    };
    const runner = new Runner({ tracingDisabled: true });
    runner.on('agent_start', (_context, _agent, items) => {
      editable ??= items?.[35];
    });
    const agent = new Agent({ name: 'Returned multipart owners', model });
    const first = stream
      ? await runner.run(agent, input, { stream: true })
      : await runner.run(agent, input);
    if ('completed' in first) {
      for await (const event of first) void event;
      await first.completed;
    }
    const saved = first.state._currentTurnSessionHistoryTransactionInputItems;
    if (!saved || !editable || !requested)
      throw new Error('Missing owner graph');
    const firstHistory = first.history;
    const second = await runner.run(agent, input);
    const nextSaved =
      second.state._currentTurnSessionHistoryTransactionInputItems;
    if (!nextSaved) throw new Error('Missing next recovery');
    expect(first.input).toStrictEqual(expected);
    expect(saved).toStrictEqual(expected);
    expect(nextSaved).toStrictEqual(expected);
    expect(firstHistory.slice(0, input.length)).toStrictEqual(expected);
    expect(editable).toBe(first.input[35]);
    expect(firstHistory[35]).toBe(first.input[35]);
    const graphs = [
      input[35],
      requested,
      first.input[35],
      saved[35],
      second.input[35],
      nextSaved[35],
    ].map((value) => objects(value));
    for (let index = 0; index < graphs.length; index++) {
      expect(graphs[index].size).toBe(11);
      for (const other of graphs.slice(index + 1))
        for (const object of graphs[index])
          expect(other.has(object)).toBe(false);
    }
    const held = structuredClone(firstHistory);
    const caller = input[35] as ReturnType<typeof reply>;
    caller.content[1].providerData.annotations.push('caller only');
    Object.assign(caller.providerData, { callerOnly: true });
    const recovery = saved[35] as ReturnType<typeof reply>;
    recovery.content[1].providerData.logprobs.push('recovery only');
    Object.assign(recovery.providerData, { recoveryOnly: true });
    expect(firstHistory).toStrictEqual(held);
    expect(nextSaved).toStrictEqual(expected);
  },
);

it.each(['symbol', 'late mark'] as const)(
  'keeps native returned multipart behavior for %s',
  async (mode) => {
    const input = history();
    input[35] = await returnedMultipartReply();
    let editable: AgentInputItem | undefined;
    let reads = 0;
    const runner = new Runner({ tracingDisabled: true });
    runner.on('agent_start', (_context, _agent, items) => {
      editable = items?.[35];
    });
    const model = new ScriptedModel([[assistantMessage('done')]]);
    const agent = new Agent({
      name: 'Returned multipart boundaries',
      model,
      instructions() {
        if (!editable) throw new Error('Missing editable reply');
        const row = editable as ReturnType<typeof reply>;
        if (mode === 'symbol')
          Object.defineProperty(row, Symbol('returned observer'), {
            enumerable: true,
            get() {
              reads++;
              throw new Error('Symbol getter has been running');
            },
          });
        else markAsUncloneable(row.content[1]);
        return 'Reply';
      },
    });
    if (mode === 'late mark') {
      await expect(runner.run(agent, input)).rejects.toMatchObject({
        name: 'DataCloneError',
      });
      expect(model.calls).toHaveLength(0);
    } else {
      const result = await runner.run(agent, input);
      expect(reads).toBe(0);
      expect(model.calls).toHaveLength(1);
      expect(
        result.state._currentTurnSessionHistoryTransactionInputItems,
      ).toStrictEqual(input);
    }
  },
);
