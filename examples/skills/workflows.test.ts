import { compareCapabilities } from './sandbox-bridge.ts';
import { expect, it } from 'vitest';
import {
  assistantMessage,
  functionCall,
  ScriptedModel,
} from '@openai/agents/testing';
import { badges } from './workflows/badge-approval.ts';
import { refund } from './workflows/refund.ts';

it.each([true, false])(
  'resumes only the approved badge batch (approval %s)',
  async (approve) => {
    const model = new ScriptedModel([
      [
        functionCall(
          'read_skill',
          { skill_name: 'badges' },
          { callId: 'read' },
        ),
      ],
      [
        functionCall(
          'run_skill_script',
          { skill_name: 'badges', path: 'scripts/render.sql', args: ['4'] },
          { callId: 'print' },
        ),
      ],
      [assistantMessage(approve ? 'Rejected.' : 'Created.')],
    ]);
    expect(await badges(approve, model)).toEqual({
      authorized: approve,
      created: approve ? ['Admit 4'] : [],
      answer: approve
        ? 'Created badge batch: Admit 4'
        : 'Badge request rejected.',
    });
  },
);

it.each([true, false])(
  'keeps a compacted history and an independent reviewer decision (approval %s)',
  async (approve) => {
    const model = new ScriptedModel([
      [
        functionCall(
          'read_skill',
          { skill_name: 'policy' },
          { callId: 'read' },
        ),
      ],
      [functionCall('lookup_order', { id: 'R7' }, { callId: 'lookup' })],
      [functionCall('issue_refund', {}, { callId: 'issue' })],
      [assistantMessage('Approval is pending.')],
    ]);
    const result = await refund(approve, true, model);
    expect(JSON.stringify(model.calls[0].request.input)).toContain(
      'A jacket purchase.',
    );
    expect(result.ledger.get('R7')).toBe(approve ? 30 : undefined);
    expect(result.answer).toBe(
      approve
        ? 'Simulated refund approved and recorded.'
        : 'No simulated refund recorded.',
    );
    expect(result.pendingApproval).toBe(false);
    expect(result.events).toContain('read_skill');
  },
);

it.each([true, false])(
  'reports a further refund request without reviewing it again (approval %s)',
  async (approve) => {
    const model = new ScriptedModel([
      [functionCall('issue_refund', {}, { callId: 'first' })],
      [functionCall('issue_refund', {}, { callId: 'second' })],
    ]);
    const result = await refund(approve, true, model);
    expect(result.pendingApproval).toBe(true);
    expect(result.ledger.get('R7')).toBe(approve ? 30 : undefined);
    expect(result.answer).toBe(
      approve
        ? 'Simulated refund approved and recorded.'
        : 'No simulated refund recorded.',
    );
    expect(result.events).toEqual(approve ? ['issue_refund'] : []);
    expect(model.calls).toHaveLength(2);
  },
);

it('reads the same direct policy with default, shell-only and no workspace capabilities', async () => {
  const model = new ScriptedModel(
    ['default', 'shell', 'none'].flatMap((id) => [
      [functionCall('read_skill', { skill_name: 'policy' }, { callId: id })],
      [assistantMessage('done')],
    ]),
  );
  expect((await compareCapabilities(model)).map((r) => r.answer)).toEqual([
    'done',
    'done',
    'done',
  ]);
  for (const i of [1, 3, 5])
    expect(JSON.stringify(model.calls[i].request.input)).toContain(
      '30 days of delivery',
    );
});
