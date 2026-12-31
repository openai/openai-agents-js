import { afterEach, expect, it, vi } from 'vitest';
import { setDefaultModelProvider, setTracingDisabled } from '@openai/agents';
import {
  assistantMessage,
  functionCall,
  modelError,
  ScriptedModel,
  scriptedSandboxSession,
} from '@openai/agents/testing';
import { main } from './sandbox-agents-as-tools.ts';
import * as support from './support.ts';

const create = vi.hoisted(() => vi.fn());
vi.mock('@openai/agents/sandbox/local', () => ({
  UnixLocalSandboxClient: class {
    create = create;
  },
}));

const getModel = vi.fn();
setDefaultModelProvider({ getModel });
setTracingDisabled(true);

afterEach(() => {
  vi.restoreAllMocks();
  create.mockReset();
});

const pricing = 'review_pricing_packet';
const rollout = 'review_rollout_risk';
const discount = 'get_discount_approval_rule';

function setup() {
  const model = new ScriptedModel();
  getModel.mockReturnValue(model);
  vi.spyOn(support, 'requireOpenAIKey').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const sessions = [pricing, rollout].map(() =>
    // The shell capability requires execCommand even when the model answers directly.
    Object.assign(
      scriptedSandboxSession([{ method: 'close', result: undefined }]),
      { execCommand: vi.fn() },
    ),
  );
  for (const session of sessions) {
    create.mockImplementationOnce(async (manifest) => {
      session.state.manifest = manifest;
      return session;
    });
  }
  return { model, log, sessions };
}

const pricingCall = functionCall(
  pricing,
  { input: 'Review pricing' },
  { callId: 'pricing' },
);
const rolloutCall = functionCall(
  rollout,
  { input: 'Review rollout' },
  { callId: 'rollout' },
);
const discountCall = functionCall(
  discount,
  { discount_percent: 15 },
  { callId: 'rule' },
);
const pricingResult = assistantMessage(
  JSON.stringify({
    requested_discount_percent: 15,
    requested_term_months: 24,
    pricing_risk: 'medium',
    summary: 'Discount requires approval.',
    recommended_next_step: 'Request approval.',
    evidence_files: ['pricing_summary.md'],
  }),
);
const rolloutResult = assistantMessage(
  JSON.stringify({
    rollout_risk: 'high',
    summary: 'Training is pending.',
    blockers: ['Training'],
    recommended_next_step: 'Schedule training.',
    evidence_files: ['rollout_plan.md'],
  }),
);

it('prints the recommendation after both reviews and the discount lookup', async () => {
  const { model, log, sessions } = setup();
  model.enqueue(
    [pricingCall],
    [pricingResult],
    [rolloutCall, discountCall],
    [rolloutResult],
    [assistantMessage('Request approval and schedule training.')],
  );
  await main();
  model.assertComplete();
  expect(log.mock.calls).toEqual([
    [`[tools used] ${pricing}, ${rollout}, ${discount}`],
    ['Request approval and schedule training.'],
  ]);
  for (const session of sessions) session.assertComplete();
});

it.each([pricing, rollout])(
  'stops before another coordinator request when %s fails',
  async (name) => {
    const { model, log, sessions } = setup();
    if (name === rollout) model.enqueue([pricingCall], [pricingResult]);
    model.enqueue(
      name === pricing ? [pricingCall] : [rolloutCall, discountCall],
      modelError(new Error('Private review details')),
      [assistantMessage('Incomplete recommendation')],
    );
    const review = main();
    await expect(review).rejects.toThrow(
      new Error(`Required review failed: ${name}`),
    );
    await expect(review).rejects.not.toHaveProperty('cause');
    expect(model.remainingSteps).toBe(1);
    expect(log).not.toHaveBeenCalled();
    for (const session of sessions) session.assertComplete();
  },
);

it.each([
  { reason: 'missing discount_percent', args: {} },
  { reason: 'malformed JSON', args: '{' },
])('stops before another coordinator request on $reason', async ({ args }) => {
  const { model, log, sessions } = setup();
  model.enqueue(
    [pricingCall],
    [pricingResult],
    [rolloutCall],
    [rolloutResult],
    [functionCall(discount, args, { callId: 'rule' })],
    [assistantMessage('Incomplete recommendation')],
  );
  const review = main();
  await expect(review).rejects.toThrow(
    new Error(`Required lookup failed: ${discount}`),
  );
  await expect(review).rejects.not.toHaveProperty('cause');
  await expect(review).rejects.not.toHaveProperty('state');
  expect(model.remainingSteps).toBe(1);
  expect(log).not.toHaveBeenCalled();
  for (const session of sessions) session.assertComplete();
});

it('still rejects a recommendation that skips the discount rule', async () => {
  const { model, log, sessions } = setup();
  model.enqueue(
    [pricingCall],
    [pricingResult],
    [rolloutCall],
    [rolloutResult],
    [assistantMessage('Incomplete recommendation')],
  );
  await expect(main()).rejects.toThrow('Expected get_discount_approval_rule');
  expect(log).not.toHaveBeenCalled();
  for (const session of sessions) session.assertComplete();
});
