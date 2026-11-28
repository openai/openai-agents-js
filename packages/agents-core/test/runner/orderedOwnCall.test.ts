import { expect, it } from 'vitest';
import { Agent, Runner } from '../../src';
import type { AgentInputItem } from '../../src/types';
import { assistantMessage, ScriptedModel } from '../../src/testing';

it('preserves input copies before an indirect call observer runs', async () => {
  const input = Array.from({ length: 40 }, (_, i) => ({
    role: 'user' as const,
    content: String(i),
  }));
  const owns = Object.prototype.hasOwnProperty;
  const prior = Object.getOwnPropertyDescriptor(owns, 'call');
  const restore = () => {
    if (prior) Object.defineProperty(owns, 'call', prior);
    else Reflect.deleteProperty(owns, 'call');
  };
  let live: AgentInputItem[] = [];
  let reads = 0;
  const model = new ScriptedModel([[assistantMessage('ok')]]);
  const runner = new Runner({ tracingDisabled: true });
  runner.on('agent_start', (_context, _agent, items) => {
    live = items!;
  });
  const agent = new Agent({
    name: 'Input observer',
    model,
    instructions() {
      Object.defineProperty(owns, 'call', {
        configurable: true,
        get() {
          restore();
          reads++;
          Object.assign(live[1], { content: 'changed' });
          return Function.prototype.call;
        },
      });
      return 'Reply';
    },
  });
  try {
    const result = await runner.run(agent, input);
    expect(result.finalOutput).toBe('ok');
    expect(reads).toBe(1);
    expect(model.calls[0].request.input).toStrictEqual(input);
    expect(
      result.state._currentTurnSessionHistoryTransactionInputItems,
    ).toStrictEqual(input);
    expect(input[1].content).toBe('1');
  } finally {
    restore();
  }
});
