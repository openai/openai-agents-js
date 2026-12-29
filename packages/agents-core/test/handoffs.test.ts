import { describe, it, expect, beforeAll, vi } from 'vitest';
import {
  Agent,
  MaxTurnsExceededError,
  type ModelRequest,
  RunState,
  tool,
  run,
  setDefaultModelProvider,
  setTracingDisabled,
} from '../src/index';
import {
  assistantMessage,
  functionCall,
  modelStreamResponder,
  ScriptedModel,
} from '../src/testing';
import { z } from 'zod';
import { ScriptedModelProvider } from './stubs';
import { getTransferMessage, handoff } from '../src/handoff';
import { RunContext } from '../src/runContext';

describe('Agent + handoffs', () => {
  beforeAll(() => {
    setTracingDisabled(true);
    setDefaultModelProvider(new ScriptedModelProvider());
  });

  it('should resolve its valid finalOuptut type', async () => {
    const agentA = new Agent({
      name: 'Agent A',
      outputType: z.object({
        a: z.string(),
      }),
    });
    const agentB = new Agent({
      name: 'Agent B',
      outputType: z.object({
        b: z.optional(z.number()),
      }),
    });
    const agentC = Agent.create({
      name: 'Agent C',
      outputType: z.object({
        c: z.boolean(),
      }),
      handoffs: [agentA, agentB],
    });
    const agentD = Agent.create({
      name: 'Agent D',
      outputType: z.object({
        d: z.string(),
      }),
      handoffs: [agentC],
    });
    // The default scripted model returns text output.
    const agentE = Agent.create({
      name: 'Agent E',
      handoffs: [agentD],
    });

    const result = await run(agentE, 'Hey!');

    // Verifying the types of the final output
    // If it does not work here, TS transpilation fails
    const finalOutput:
      | string
      | { a: string }
      | { b?: number }
      | { c: boolean }
      | { d: string }
      | undefined = result.finalOutput;
    expect(finalOutput).toBeDefined();
  });

  it('getTransferMessage', async () => {
    const result = getTransferMessage(
      new Agent({
        name: 'Agent A',
        outputType: z.object({ a: z.string() }),
      }),
    );
    expect(result).toBe('{"assistant":"Agent A"}');
  });

  it('getTransferMessage produces valid JSON', () => {
    const result = getTransferMessage(
      new Agent({
        name: 'Agent A',
        outputType: z.object({ a: z.string() }),
      }),
    );
    expect(JSON.parse(result)).toEqual({ assistant: 'Agent A' });
  });

  it('Handoff#getHandoffAsFunctionTool', async () => {
    const agent = new Agent({
      name: 'Agent A',
      outputType: z.object({
        a: z.string(),
      }),
    });
    const result = handoff(agent).getHandoffAsFunctionTool();
    expect(result).toEqual({
      type: 'function' as const,
      name: 'transfer_to_Agent_A',
      description: 'Handoff to the Agent A agent to handle the request. ',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
      strict: true,
    });
  });

  it('filters handoffs using isEnabled predicates', async () => {
    const subAgent = new Agent({
      name: 'Sub Agent',
      instructions: 'sub',
    });

    const mainAgent = new Agent<{ allow: boolean }>({
      name: 'Main',
      instructions: 'main',
      handoffs: [
        handoff(subAgent, {
          isEnabled: ({
            runContext,
          }: {
            runContext: RunContext<unknown>;
            agent: Agent<any, any>;
          }) => (runContext.context as { allow: boolean }).allow,
        }),
      ],
    });

    const disabled = await mainAgent.getEnabledHandoffs(
      new RunContext({ allow: false }),
    );
    expect(disabled).toEqual([]);

    const enabled = await mainAgent.getEnabledHandoffs(
      new RunContext({ allow: true }),
    );
    expect(enabled.map((h) => h.agentName)).toEqual(['Sub Agent']);
  });

  it('supports object argument in handoff isEnabled option', async () => {
    const subAgent = new Agent({
      name: 'Obj Agent',
      instructions: 'sub',
    });

    const mainAgent = new Agent<{ allow: boolean }>({
      name: 'Main',
      instructions: 'main',
      handoffs: [
        handoff(subAgent, {
          isEnabled: ({
            runContext,
            agent,
          }: {
            runContext: RunContext<unknown>;
            agent: Agent<any, any>;
          }) => {
            expect(agent).toBe(mainAgent);
            return (runContext.context as { allow: boolean }).allow;
          },
        }),
      ],
    });

    const enabled = await mainAgent.getEnabledHandoffs(
      new RunContext({ allow: true }),
    );
    expect(enabled.map((h) => h.agentName)).toEqual(['Obj Agent']);

    const disabled = await mainAgent.getEnabledHandoffs(
      new RunContext({ allow: false }),
    );
    expect(disabled).toEqual([]);
  });

  it('enables layered handoffs based on language preference', async () => {
    type LanguagePreference = 'spanish_only' | 'french_spanish' | 'european';

    type AppContext = {
      languagePreference: LanguagePreference;
    };

    const spanishAgent = new Agent<AppContext>({
      name: 'spanish_agent',
      instructions: 'Reply in Spanish.',
    });
    const frenchAgent = new Agent<AppContext>({
      name: 'french_agent',
      instructions: 'Reply in French.',
    });
    const italianAgent = new Agent<AppContext>({
      name: 'italian_agent',
      instructions: 'Reply in Italian.',
    });

    const triageAgent = new Agent<AppContext>({
      name: 'triage',
      instructions: 'Delegate to specialists when available.',
      handoffs: [
        handoff(spanishAgent, {
          isEnabled: true,
        }),
        handoff(frenchAgent, {
          isEnabled: ({ runContext }) =>
            ['french_spanish', 'european'].includes(
              runContext.context.languagePreference,
            ),
        }),
        handoff(italianAgent, {
          isEnabled: ({ runContext }) =>
            runContext.context.languagePreference === 'european',
        }),
      ],
    });

    const collect = async (preference: LanguagePreference) =>
      (
        await triageAgent.getEnabledHandoffs(
          new RunContext<AppContext>({ languagePreference: preference }),
        )
      ).map((handoffInstance) => handoffInstance.agentName);

    await expect(collect('spanish_only')).resolves.toEqual(['spanish_agent']);
    await expect(collect('french_spanish')).resolves.toEqual([
      'spanish_agent',
      'french_agent',
    ]);
    await expect(collect('european')).resolves.toEqual([
      'spanish_agent',
      'french_agent',
      'italian_agent',
    ]);
  });

  async function stopAtTurnLimit(source: Agent, conversationId?: string) {
    const error = await run(source, 'refund', {
      conversationId,
      maxTurns: 1,
    }).catch((e: unknown) => e);
    if (!(error instanceof MaxTurnsExceededError) || !error.state) throw error;
    return error.state.toString();
  }

  it.each(['maxTurns', 'cancel', 'error'])(
    'resumes a saved handoff after %s before the destination answers',
    async (stop) => {
      const controller = new AbortController();
      const targetModel = new ScriptedModel();
      if (stop !== 'maxTurns') {
        targetModel.enqueue(
          modelStreamResponder(async ({ request }) => {
            if (stop === 'error') throw new Error('destination failed');
            controller.abort();
            request.signal?.throwIfAborted();
            return [];
          }),
        );
      }
      targetModel.enqueue([assistantMessage('done')]);
      const target = new Agent({ name: 'Billing', model: targetModel });
      const lookup = vi.fn(async () => 'found');
      const onHandoff = vi.fn(async () => {});
      const source = new Agent({
        name: 'Triage',
        model: new ScriptedModel([
          [
            functionCall('lookup', {}, { callId: 'lookup' }),
            functionCall('transfer_to_Billing', {}, { callId: 'transfer' }),
          ],
        ]),
        handoffs: [handoff(target, { onHandoff })],
        tools: [
          tool({
            name: 'lookup',
            description: 'Look up order.',
            parameters: z.object({}),
            execute: lookup,
          }),
        ],
      });

      let saved: string;
      if (stop === 'maxTurns') {
        saved = await stopAtTurnLimit(source);
      } else {
        const result = await run(source, 'refund', {
          stream: true,
          signal: controller.signal,
        });
        if (stop === 'error') {
          await expect(result.completed).rejects.toThrow('destination failed');
        } else {
          await result.completed;
          expect(result.cancelled).toBe(true);
        }
        saved = result.state.toString();
      }

      const state = await RunState.fromString(source, saved);
      expect(state.currentAgent).toBe(target);
      const resumed = await run(source, state, { maxTurns: 3 });
      expect(resumed.lastAgent).toBe(target);
      expect(resumed.finalOutput).toBe('done');
      expect(lookup).toHaveBeenCalledOnce();
      expect(onHandoff).toHaveBeenCalledOnce();
      expect(targetModel.lastCall?.request.input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_result',
          callId: 'transfer',
        }),
      );
    },
  );

  it('preserves ignored handoff acknowledgements across managed retries', async () => {
    const targetModel = new ScriptedModel([[assistantMessage('done')]]);
    const target = new Agent({ name: 'Billing', model: targetModel });
    let enabled = true;
    const source = new Agent({
      name: 'Triage',
      model: new ScriptedModel([
        [
          functionCall('transfer_to_Billing', {}, { callId: 'selected' }),
          functionCall('transfer_to_Sales', {}, { callId: 'ignored' }),
        ],
      ]),
      handoffs: [
        handoff(target, {
          isEnabled: () => enabled,
          onHandoff: () => {
            enabled = false;
          },
        }),
        new Agent({ name: 'Sales' }),
      ],
    });

    const saved = await stopAtTurnLimit(source, 'conv_1');
    const state = await RunState.fromString(source, saved);
    const restored = await RunState.fromString(source, state.toString());
    const result = await run(source, restored, { maxTurns: 2 });
    expect(result.finalOutput).toBe('done');
    expect(targetModel.firstCall?.request.conversationId).toBe('conv_1');
    expect(targetModel.firstCall?.request.input).toEqual([
      expect.objectContaining({
        type: 'function_call_result',
        callId: 'selected',
      }),
      expect.objectContaining({
        type: 'function_call_result',
        callId: 'ignored',
        output: {
          type: 'text',
          text: 'Multiple handoffs detected, ignoring this one.',
        },
      }),
    ]);
  });

  it('resumes a completed one-shot route back to the same agent', async () => {
    const router = new Agent({
      name: 'Router',
      model: new ScriptedModel([
        [functionCall('route', {}, { callId: 'choice' })],
        [assistantMessage('done')],
      ]),
    });
    const select = vi.fn(() => router);
    router.handoffs = [
      handoff(new Agent({ name: 'Other' }), {
        toolNameOverride: 'route',
        isEnabled: () => select.mock.calls.length === 0,
      }).clone({ targetAgents: [router], onInvokeHandoff: select }),
    ];
    const restored = await RunState.fromString(
      router,
      await stopAtTurnLimit(router),
    );
    expect((await run(router, restored, { maxTurns: 2 })).finalOutput).toBe(
      'done',
    );
    expect(select).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'checks a rebuilt same-name destination (ambiguous=%s)',
    async (ambiguous) => {
      // Public counters can change the ordering of same-name models between workers.
      class CountingModel extends ScriptedModel {
        requests = 0;
        override getStreamedResponse(request: ModelRequest) {
          this.requests++;
          return super.getStreamedResponse(request);
        }
      }
      function graph() {
        const model = new CountingModel();
        const selected = new Agent({ name: 'Support', model });
        const other = new Agent({
          name: 'Support',
          model: new CountingModel(),
        });
        const source = new Agent({
          name: 'Triage',
          model: new ScriptedModel([
            [
              functionCall('route', {}, { callId: 'route' }),
              functionCall('ignored', {}, { callId: 'ignored' }),
            ],
          ]),
          handoffs: [
            handoff(selected, { toolNameOverride: 'route' }),
            handoff(other, { toolNameOverride: 'ignored' }),
            handoff(
              new Agent({ name: 'Support', model: new CountingModel() }),
              {
                toolNameOverride: ambiguous ? 'route' : 'other',
                isEnabled: false,
              },
            ),
          ],
        });
        return { source, selected, model };
      }
      const first = graph();
      first.model.enqueue(
        modelStreamResponder(async () => {
          throw new Error('destination failed');
        }),
      );
      const result = await run(first.source, 'help', {
        stream: true,
        conversationId: 'conv_2',
      });
      await expect(result.completed).rejects.toThrow('destination failed');
      const fresh = graph();
      const restored = RunState.fromString(
        fresh.source,
        result.state.toString(),
      );
      if (ambiguous) {
        await expect(restored).rejects.toThrow(/ambiguous.*handoff/);
      } else {
        const state = await RunState.fromString(
          fresh.source,
          (await restored).toString(),
        );
        expect(state.currentAgent).toBe(fresh.selected);
        fresh.model.enqueue([assistantMessage('done')]);
        const resumed = await run(fresh.source, state);
        expect(resumed.finalOutput).toBe('done');
        expect(fresh.model.firstCall?.request.input).toEqual([
          expect.objectContaining({
            type: 'function_call_result',
            callId: 'route',
          }),
          expect.objectContaining({
            type: 'function_call_result',
            callId: 'ignored',
          }),
        ]);
      }
    },
  );
});
