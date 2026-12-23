import { Agent, Runner, tool } from '@openai/agents';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
} from '@openai/agents/testing';
import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

test('counts function starts and successes', async () => {
  const executionIds: (string | undefined)[] = [];
  let succeeded = 0;
  const divide = tool({
    name: 'divide',
    description: 'Divide 10 by the given number.',
    parameters: z.object({ divisor: z.number() }),
    execute({ divisor }, _context, details) {
      executionIds.push(details?.toolCall?.callId);
      if (divisor === 0) {
        throw new Error('Cannot divide by zero.');
      }
      const result = 10 / divisor;
      succeeded++;
      return result;
    },
  });

  const model = new ScriptedModel([
    [
      functionCall('divide', { divisor: 2 }, { callId: 'valid' }),
      functionCall('divide', { divisor: 'abc' }, { callId: 'invalid' }),
      functionCall('divide', { divisor: 0 }, { callId: 'zero' }),
    ],
    [assistantMessage('Done.')],
  ]);
  const agent = new Agent({ name: 'Calculator', model, tools: [divide] });
  const runner = new Runner({ tracingDisabled: true });
  let startEvents = 0;
  let endEvents = 0;
  runner.on('agent_tool_start', () => startEvents++);
  runner.on('agent_tool_end', () => endEvents++);

  await runner.run(agent, 'Divide 10 by each value.');
  model.assertComplete();
  assert.equal(startEvents, 3);
  assert.equal(endEvents, 3);
  assert.deepEqual(executionIds.sort(), ['valid', 'zero']);
  assert.equal(succeeded, 1);
});
