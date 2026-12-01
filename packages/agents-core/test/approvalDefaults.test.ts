import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  RunContext,
  RunState,
  RunToolApprovalItem,
  Runner,
  tool,
  shellTool,
} from '../src';
import {
  getFunctionToolStateKeyForCall,
  getHostedMcpApprovalStateKey,
  getHostedMcpApprovalRequestIdentity,
} from '../src/toolIdentity';
import { ScriptedModel, modelResponse } from '../src/testing';
import { getToolInvocationFingerprint } from '../src/toolInvocation';
import { FakeShell } from './stubs';

const agent = new Agent({ name: 'Approval defaults' });
const factories = {
  function: (id: string) => ({
    type: 'function_call',
    name: 'toolX',
    callId: id,
    arguments: '{}',
  }),
  shell: (id: string) => ({
    type: 'shell_call',
    name: 'shell',
    callId: id,
    status: 'completed',
    action: { commands: ['echo ok'] },
  }),
  computer: (id: string) => ({
    type: 'computer_call',
    callId: id,
    status: 'completed',
    action: { type: 'screenshot' },
    pendingSafetyChecks: [],
  }),
  apply_patch: (id: string) => ({
    type: 'apply_patch_call',
    callId: id,
    status: 'completed',
    operation: { type: 'delete_file', path: 'test.txt' },
  }),
  hosted_mcp: (id: string) => ({
    type: 'hosted_tool_call',
    id: `output-${id}`,
    name: 'toolX',
    arguments: '{}',
    status: 'in_progress',
    providerData: {
      itemId: id,
      serverLabel: 'server-1',
      type: 'mcp_approval_request',
    },
  }),
};

function approval(kind: keyof typeof factories, id: string, owner = agent) {
  return new RunToolApprovalItem(
    factories[kind](id) as any,
    owner,
    kind === 'computer'
      ? 'computer'
      : kind === 'apply_patch'
        ? 'apply_patch'
        : undefined,
  );
}
function key(item: RunToolApprovalItem): string {
  const identity = getHostedMcpApprovalRequestIdentity(item);
  if (identity) return getHostedMcpApprovalStateKey(identity)!;
  if (item.rawItem.type === 'function_call')
    return getFunctionToolStateKeyForCall(item.rawItem)!;
  return item.rawItem.type === 'computer_call'
    ? 'computer'
    : item.rawItem.type === 'apply_patch_call'
      ? 'apply_patch'
      : (item.toolName ??
        ('name' in item.rawItem ? item.rawItem.name : 'shell'));
}
function decision(context: RunContext, item: RunToolApprovalItem) {
  return context._resolveToolInvocationApproval(agent, key(item), item.rawItem);
}

// v0.23.0 default setters emitted boolean records and bound the setter's
// invocation without retaining its same-side exact ID.
function legacyDefaultSnapshot(item: RunToolApprovalItem, approved: boolean) {
  const json = new RunState(new RunContext(), '', agent, 1).toJSON();
  const record = {
    approved: approved ? true : false,
    rejected: approved ? ([] as string[]) : true,
    ...(!approved
      ? {
          messages: { b: 'Legacy default denial' },
          stickyRejectMessage: 'Legacy default denial',
        }
      : {}),
  };
  if (item.rawItem.type === 'function_call') {
    json.context.functionApprovals = [
      { agentIdentity: agent.name, approvals: { [key(item)]: record } },
    ];
  } else if (getHostedMcpApprovalRequestIdentity(item)) {
    json.context.hostedMcpApprovals = { [key(item)]: record };
  } else {
    json.context.approvals = { [key(item)]: record };
  }
  json.context.approvalInvocations = [
    {
      agentIdentity: agent.name,
      invocations: { b: getToolInvocationFingerprint(key(item), item.rawItem) },
      approvals: {},
    },
  ];
  return JSON.stringify(json);
}

// These are the approval variants accepted by the shared public decision writer.
describe.each(Object.keys(factories) as (keyof typeof factories)[])(
  '%s approval defaults',
  (kind) => {
    it.each([true, false])(
      'retains exact decisions through default flips starting with %s',
      (initial) => {
        const context = new RunContext();
        const a = approval(kind, 'a');
        const b = approval(kind, 'b');
        const c = approval(kind, 'c');
        const future = approval(kind, 'future');
        const decide = (
          item: RunToolApprovalItem,
          approved: boolean,
          sticky = false,
        ) => {
          if (approved) context.approveTool(item, { alwaysApprove: sticky });
          else
            context.rejectTool(item, {
              alwaysReject: sticky,
              message: `Denied ${item === a ? 'a' : item === b ? 'b' : 'c'}`,
            });
        };
        decide(a, !initial);
        decide(b, initial, true);
        expect(decision(context, a)).toBe(!initial);
        expect(decision(context, b)).toBe(initial);
        expect(decision(context, future)).toBe(initial);
        // A same-side exact decision must remain exact after the default changes.
        decide(c, initial);
        decide(b, !initial, true);
        expect(decision(context, a)).toBe(!initial);
        expect(decision(context, b)).toBe(!initial);
        expect(decision(context, c)).toBe(initial);
        expect(decision(context, future)).toBe(!initial);
        decide(b, initial);
        expect(decision(context, b)).toBe(initial);
        expect(decision(context, future)).toBe(!initial);
        decide(b, !initial, true);
        expect(decision(context, b)).toBe(!initial);
        expect(decision(context, c)).toBe(initial);
        decide(b, initial, true);
        expect(decision(context, a)).toBe(!initial);
        expect(decision(context, c)).toBe(initial);
        expect(decision(context, future)).toBe(initial);
        decide(b, !initial, true);
        expect(decision(context, a)).toBe(!initial);
        expect(decision(context, c)).toBe(initial);
        expect(decision(context, future)).toBe(!initial);
        const rejected = initial ? a : c;
        expect(
          context._getToolInvocationRejectionMessage(
            agent,
            key(rejected),
            rejected.rawItem,
          ),
        ).toBe(initial ? 'Denied a' : 'Denied c');
      },
    );

    it.each([true, false])(
      'keeps the current exact %s decision over a saved setter decision',
      async (approved) => {
        const a = approval(kind, 'same-call');
        const saved = new RunContext();
        if (approved)
          saved.rejectTool(a, {
            alwaysReject: true,
            message: 'Saved default denial',
          });
        else saved.approveTool(a, { alwaysApprove: true });
        const distinct = approval(kind, 'saved-distinct');
        saved.rejectTool(distinct, { message: 'Saved distinct denial' });
        const current = new RunContext();
        if (approved) current.approveTool(a);
        else current.rejectTool(a, { message: 'Current exact denial' });
        const restored = await RunState.fromStringWithContext(
          agent,
          new RunState(saved, '', agent, 1).toString(),
          current,
          { contextStrategy: 'merge' },
        );
        expect(decision(restored._context, a)).toBe(approved);
        expect(decision(restored._context, distinct)).toBe(false);
        expect(decision(restored._context, approval(kind, 'future'))).toBe(
          !approved,
        );
        expect(
          restored._context._getToolInvocationRejectionMessage(
            agent,
            key(a),
            a.rawItem,
          ),
        ).toBe(approved ? undefined : 'Current exact denial');
        const again = await RunState.fromString(agent, restored.toString());
        expect(decision(again._context, a)).toBe(approved);
        expect(decision(again._context, distinct)).toBe(false);
      },
    );

    it.each([
      [true, 'saved'],
      [false, 'saved'],
      [true, 'current'],
      [false, 'current'],
    ] as const)(
      'retains same-side exact %s decisions when the %s default uses legacy booleans',
      async (approved, defaultOwner) => {
        const a = approval(kind, 'a');
        const b = approval(kind, 'b');
        const legacyBytes = legacyDefaultSnapshot(b, approved);
        const legacy = await RunState.fromString(agent, legacyBytes);
        // Reading a pure legacy record does not itself upgrade its representation.
        expect(legacy.toJSON().$schemaVersion).toBe('1.23');
        const exact = new RunContext();
        if (approved) exact.approveTool(a);
        else exact.rejectTool(a, { message: 'Exact A denial' });
        const merged =
          defaultOwner === 'saved'
            ? await RunState.fromStringWithContext(agent, legacyBytes, exact, {
                contextStrategy: 'merge',
              })
            : await RunState.fromStringWithContext(
                agent,
                new RunState(exact, '', agent, 1).toString(),
                legacy._context,
                { contextStrategy: 'merge' },
              );
        expect(decision(merged._context, a)).toBe(approved);
        if (approved) merged.reject(b, { alwaysReject: true });
        else merged.approve(b, { alwaysApprove: true });
        expect(decision(merged._context, a)).toBe(approved);
        expect(decision(merged._context, b)).toBe(!approved);
        expect(decision(merged._context, approval(kind, 'future'))).toBe(
          !approved,
        );
        expect(
          merged._context._getToolInvocationRejectionMessage(
            agent,
            key(a),
            a.rawItem,
          ),
        ).toBe(approved ? undefined : 'Exact A denial');
        const restored = await RunState.fromString(agent, merged.toString());
        expect(decision(restored._context, a)).toBe(approved);
        expect(decision(restored._context, b)).toBe(!approved);
      },
    );

    it.each([false, true])(
      "keeps another owner's reason private (own exact denial: %s)",
      async (ownExact) => {
        const other = new Agent({ name: 'Other reason owner' });
        const owner = new Agent({
          name: 'Private reason owner',
          handoffs: [other],
        });
        const context = new RunContext();
        const a = approval(kind, 'shared-id', owner);
        const otherA = approval(kind, 'shared-id', other);
        if (ownExact) context.rejectTool(otherA);
        context.rejectTool(a, { message: 'Private reason for first owner' });
        context.rejectTool(approval(kind, 'default-id', owner), {
          alwaysReject: true,
          message: 'General rule',
        });
        const assertReasons = (current: RunContext) => {
          expect(
            current._resolveToolInvocationApproval(
              other,
              key(otherA),
              otherA.rawItem,
            ),
          ).toBe(kind === 'function' && !ownExact ? undefined : false);
          expect(
            current._getToolInvocationRejectionMessage(
              other,
              key(otherA),
              otherA.rawItem,
            ),
          ).toBe(ownExact || kind === 'function' ? undefined : 'General rule');
          expect(
            current._getToolInvocationRejectionMessage(
              owner,
              key(a),
              a.rawItem,
            ),
          ).toBe('Private reason for first owner');
        };
        assertReasons(context);
        const restored = await RunState.fromString(
          owner,
          new RunState(context, '', owner, 1).toString(),
        );
        assertReasons(restored._context);
        restored.reject(otherA);
        restored.reject(otherA);
        expect(
          restored._context._getToolInvocationRejectionMessage(
            other,
            key(otherA),
            otherA.rawItem,
          ),
        ).toBeUndefined();
        restored.reject(otherA, { message: 'Other owner reason' });
        restored.reject(otherA);
        expect(
          restored._context._getToolInvocationRejectionMessage(
            other,
            key(otherA),
            otherA.rawItem,
          ),
        ).toBe('Other owner reason');
        expect(
          restored._context._getToolInvocationRejectionMessage(
            owner,
            key(a),
            a.rawItem,
          ),
        ).toBe('Private reason for first owner');
      },
    );

    it('keeps exact reasons independent of defaults and preserves omitted repeat messages', async () => {
      const context = new RunContext();
      const a = approval(kind, 'no-reason');
      const b = approval(kind, 'default-reason');
      context.rejectTool(a);
      context.rejectTool(b, { alwaysReject: true, message: 'Reason for B' });
      const reason = (item: RunToolApprovalItem) =>
        context._getToolInvocationRejectionMessage(
          agent,
          key(item),
          item.rawItem,
        );
      expect(reason(a)).toBeUndefined();
      expect(reason(b)).toBe('Reason for B');
      expect(reason(approval(kind, 'future'))).toBe('Reason for B');
      context.rejectTool(a, { message: 'Old custom reason' });
      expect(reason(a)).toBe('Old custom reason');
      context.rejectTool(a);
      expect(reason(a)).toBe('Old custom reason');
      context.rejectTool(a, { message: 'Updated custom reason' });
      context.rejectTool(a);
      expect(reason(a)).toBe('Updated custom reason');
      context.rejectTool(a, { message: '' });
      context.rejectTool(a);
      expect(reason(a)).toBe('');
      const repeated = await RunState.fromString(
        agent,
        new RunState(context, '', agent, 1).toString(),
      );
      repeated.reject(a);
      expect(
        repeated._context._getToolInvocationRejectionMessage(
          agent,
          key(a),
          a.rawItem,
        ),
      ).toBe('');
      context.approveTool(a);
      context.rejectTool(a);
      expect(reason(a)).toBeUndefined();
      context.rejectTool(a, { message: 'Cleared by a default update' });
      context.rejectTool(a, { alwaysReject: true });
      expect(reason(a)).toBeUndefined();
      const restored = await RunState.fromString(
        agent,
        new RunState(context, '', agent, 1).toString(),
      );
      expect(
        restored._context._getToolInvocationRejectionMessage(
          agent,
          key(a),
          a.rawItem,
        ),
      ).toBeUndefined();
      expect(
        restored._context._getToolInvocationRejectionMessage(
          agent,
          key(b),
          b.rawItem,
        ),
      ).toBe('Reason for B');
    });

    it('preserves decisions, reasons, and invocation bindings across saved state', async () => {
      const context = new RunContext();
      const a = approval(kind, 'a');
      const b = approval(kind, 'b');
      context.rejectTool(a, { message: 'Explicit denial' });
      context.approveTool(b, { alwaysApprove: true });
      const state = new RunState(context, '', agent, 1);
      const json = state.toJSON();
      expect(json.$schemaVersion).toBe('1.26');
      const restored = await RunState.fromString(agent, JSON.stringify(json));
      expect(decision(restored._context, a)).toBe(false);
      expect(decision(restored._context, b)).toBe(true);
      expect(decision(restored._context, approval(kind, 'future'))).toBe(true);
      expect(
        restored._context._getToolInvocationRejectionMessage(
          agent,
          key(a),
          a.rawItem,
        ),
      ).toBe('Explicit denial');
      restored.reject(b, { alwaysReject: true });
      expect(decision(restored._context, a)).toBe(false);
      expect(decision(restored._context, approval(kind, 'future'))).toBe(false);
      json.$schemaVersion = '1.25';
      await expect(
        RunState.fromString(agent, JSON.stringify(json)),
      ).rejects.toThrow('independent approval defaults');
    });
  },
);

it('merges distinct saved exact decisions while keeping current function authority', async () => {
  const saved = new RunContext();
  const a = approval('function', 'saved-rejected');
  const c = approval('function', 'saved-approved');
  const b = approval('function', 'default');
  saved.rejectTool(a, { message: 'Saved exact denial' });
  saved.approveTool(c);
  saved.approveTool(b, { alwaysApprove: true });
  const current = new RunContext();
  current.rejectTool(b, {
    alwaysReject: true,
    message: 'Current default denial',
  });
  const restored = await RunState.fromStringWithContext(
    agent,
    new RunState(saved, '', agent, 1).toString(),
    current,
    { contextStrategy: 'merge' },
  );
  expect(decision(restored._context, a)).toBe(false);
  expect(decision(restored._context, c)).toBe(true);
  expect(decision(restored._context, b)).toBe(false);
  expect(decision(restored._context, approval('function', 'future'))).toBe(
    false,
  );
  expect(
    restored._context._getToolInvocationRejectionMessage(
      agent,
      key(a),
      a.rawItem,
    ),
  ).toBe('Saved exact denial');
  expect(
    restored._context._getToolInvocationRejectionMessage(
      agent,
      key(b),
      b.rawItem,
    ),
  ).toBe('Current default denial');
});

it.each([false, true])(
  'executes only the approved function after resume (stream=%s)',
  async (stream) => {
    const executed: string[] = [];
    const guarded = tool({
      name: 'guarded',
      description: 'Approval test',
      parameters: z.object({ value: z.string() }),
      needsApproval: true,
      execute: async ({ value }) => {
        executed.push(value);
        return value;
      },
    });
    const call = (id: string) => ({
      type: 'function_call' as const,
      name: 'guarded',
      callId: id,
      arguments: JSON.stringify({ value: id }),
    });
    const owner = new Agent({
      name: 'Caller',
      tools: [guarded],
      model: new ScriptedModel([
        modelResponse([call('a'), call('b')]),
        modelResponse([call('future')]),
        modelResponse([
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'done' }],
          },
        ]),
      ]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(owner, 'start');
    const [a, b] = paused.interruptions;
    paused.state.reject(a, { message: 'Explicit denial' });
    paused.state.approve(b, { alwaysApprove: true });
    const restored = await RunState.fromString(owner, paused.state.toString());
    if (stream) {
      const result = await runner.run(owner, restored, { stream: true });
      for await (const _event of result) {
        /* Drain the supported streaming resume path. */
      }
      await result.completed;
      expect(result.interruptions).toEqual([]);
    } else {
      const result = await runner.run(owner, restored);
      expect(result.interruptions).toEqual([]);
    }
    expect(executed).toEqual(['b', 'future']);
  },
);

it('uses the configured fallback for an exact denial without a message after a later default denial', async () => {
  const guarded = tool({
    name: 'guarded',
    description: 'Approval test',
    parameters: z.object({}),
    needsApproval: true,
    execute: async () => {
      throw new Error('Rejected tool executed');
    },
  });
  const model = new ScriptedModel([
    modelResponse(
      ['a', 'b'].map((callId) => ({
        type: 'function_call' as const,
        name: 'guarded',
        callId,
        arguments: '{}',
      })),
    ),
    modelResponse([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'done' }],
      },
    ]),
  ]);
  const owner = new Agent({
    name: 'Reason fallback caller',
    tools: [guarded],
    model,
  });
  const runner = new Runner({
    tracingDisabled: true,
    toolErrorFormatter: ({ callId }) => `Fallback for ${callId}`,
  });
  const paused = await runner.run(owner, 'start');
  const [a, b] = paused.interruptions;
  paused.state.reject(a, { message: 'Stale custom reason' });
  paused.state.approve(a);
  paused.state.reject(a);
  paused.state.reject(b, { alwaysReject: true, message: 'Reason for B' });
  const restored = await RunState.fromString(owner, paused.state.toString());
  await runner.run(owner, restored);
  expect(model.lastCall?.request.input).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'function_call_result',
        callId: 'a',
        output: expect.objectContaining({ text: 'Fallback for a' }),
      }),
      expect.objectContaining({
        type: 'function_call_result',
        callId: 'b',
        output: expect.objectContaining({ text: 'Reason for B' }),
      }),
    ]),
  );
});

it.each([false, true])(
  'keeps private owner reasons out of public shell outputs (own exact denial: %s)',
  async (ownExact) => {
    const shell = new FakeShell();
    const guarded = shellTool({ shell, needsApproval: true });
    const call = {
      type: 'shell_call' as const,
      callId: 'shared-id',
      status: 'completed' as const,
      action: { commands: ['mock'] },
    };
    const model = new ScriptedModel([
      modelResponse([call]),
      modelResponse([
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'done' }],
        },
      ]),
    ]);
    const other = new Agent({
      name: 'Other shell owner',
      tools: [guarded],
      model,
    });
    const owner = new Agent({
      name: 'Private shell owner',
      tools: [guarded],
      handoffs: [other],
    });
    const context = new RunContext();
    if (ownExact)
      context.rejectTool(new RunToolApprovalItem(call, other, guarded.name));
    context.rejectTool(new RunToolApprovalItem(call, owner, guarded.name), {
      message: 'Private owner reason',
    });
    context.rejectTool(
      new RunToolApprovalItem(
        { ...call, callId: 'default-id' },
        owner,
        guarded.name,
      ),
      { alwaysReject: true, message: 'General rule' },
    );
    const restored = await RunState.fromString(
      owner,
      new RunState(context, '', owner, 1).toString(),
    );
    const runner = new Runner({
      tracingDisabled: true,
      toolErrorFormatter: () => 'Configured fallback',
    });
    const result = await runner.run(other, 'start', {
      context: restored._context,
    });
    expect(result.finalOutput).toBe('done');
    expect(result.interruptions).toEqual([]);
    expect(model.lastCall?.request.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'shell_call_output',
          callId: 'shared-id',
          output: [
            expect.objectContaining({
              stderr: ownExact ? 'Configured fallback' : 'General rule',
            }),
          ],
        }),
      ]),
    );
    expect(JSON.stringify(model.lastCall?.request.input)).not.toContain(
      'Private owner reason',
    );
    expect(shell.calls).toEqual([]);
  },
);
