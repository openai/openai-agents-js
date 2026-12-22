import { checkCancellation } from '../runner/cooperativeCancellation';
import type {
  ToolGuardrailFunctionOutput,
  ToolInputGuardrailDefinition,
  ToolInputGuardrailResult,
  ToolOutputGuardrailDefinition,
  ToolOutputGuardrailResult,
} from '../toolGuardrail';
import { createGuardrailSpan } from '../tracing/createSpans';
import { NoopSpan, type FunctionSpanData, type Span } from '../tracing/spans';
import type { Agent } from '../agent';
import type { RunContext } from '../runContext';
import type * as protocol from '../types/protocol';
import {
  ToolInputGuardrailTripwireTriggered,
  ToolOutputGuardrailTripwireTriggered,
} from '../errors';

function normalizeBehavior(
  output: ToolGuardrailFunctionOutput,
): ToolGuardrailFunctionOutput['behavior'] {
  return output.behavior ?? { type: 'allow' };
}

async function evaluateToolGuardrail(
  parent: Span<FunctionSpanData> | undefined,
  stage: 'input' | 'output',
  guardrail: { name: string },
  run: () => Promise<ToolGuardrailFunctionOutput>,
) {
  // Browser context storage is shared across concurrent calls. Keep the check
  // local so a sibling tool cannot record its errors on this span.
  const span =
    parent && !(parent instanceof NoopSpan)
      ? createGuardrailSpan(
          { data: { name: `Tool ${stage} (${guardrail.name})` } },
          parent,
        )
      : undefined;
  try {
    span?.start();
    const output = await run();
    const behavior = normalizeBehavior(output);
    if (span) {
      span.spanData.triggered = behavior.type !== 'allow';
    }
    return { output, behavior };
  } catch (error) {
    // Callback errors can contain the input or output being checked.
    span?.setError({ message: 'Guardrail execution failed' });
    throw error;
  } finally {
    span?.end();
  }
}

type ToolInputGuardrailOptions<TContext, TAgent extends Agent<any, any>> = {
  guardrails?: ToolInputGuardrailDefinition<TContext>[];
  context: RunContext<TContext>;
  agent: TAgent;
  toolCall: protocol.FunctionCallItem;
  onResult?: (result: ToolInputGuardrailResult) => void;
};

export function runToolInputGuardrails<
  TContext,
  TAgent extends Agent<any, any>,
>(options: ToolInputGuardrailOptions<TContext, TAgent>) {
  return runFunctionToolInputGuardrails(options);
}

export async function runFunctionToolInputGuardrails<
  TContext,
  TAgent extends Agent<any, any>,
>(
  {
    guardrails,
    context,
    agent,
    toolCall,
    onResult,
  }: ToolInputGuardrailOptions<TContext, TAgent>,
  parent?: Span<FunctionSpanData>,
): Promise<{ type: 'allow' } | { type: 'reject'; message: string }> {
  const list = guardrails ?? [];
  for (const guardrail of list) {
    checkCancellation(context);
    const { output, behavior } = await evaluateToolGuardrail(
      parent,
      'input',
      guardrail,
      () => guardrail.run({ context, agent, toolCall }),
    );
    const result: ToolInputGuardrailResult = {
      guardrail: { type: 'tool_input', name: guardrail.name },
      output: { ...output, behavior },
    };
    onResult?.(result);
    if (behavior.type === 'rejectContent') {
      return { type: 'reject', message: behavior.message };
    }
    if (behavior.type === 'throwException') {
      throw new ToolInputGuardrailTripwireTriggered(
        `Tool input guardrail triggered: ${guardrail.name}`,
        result,
      );
    }
  }
  return { type: 'allow' };
}

type ToolOutputGuardrailOptions<TContext, TAgent extends Agent<any, any>> = {
  guardrails?: ToolOutputGuardrailDefinition<TContext>[];
  context: RunContext<TContext>;
  agent: TAgent;
  toolCall: protocol.FunctionCallItem;
  toolOutput: unknown;
  onResult?: (result: ToolOutputGuardrailResult) => void;
};

export function runToolOutputGuardrails<
  TContext,
  TAgent extends Agent<any, any>,
>(options: ToolOutputGuardrailOptions<TContext, TAgent>) {
  return runFunctionToolOutputGuardrails(options);
}

export async function runFunctionToolOutputGuardrails<
  TContext,
  TAgent extends Agent<any, any>,
>(
  {
    guardrails,
    context,
    agent,
    toolCall,
    toolOutput,
    onResult,
  }: ToolOutputGuardrailOptions<TContext, TAgent>,
  parent?: Span<FunctionSpanData>,
): Promise<unknown> {
  const list = guardrails ?? [];
  let finalOutput = toolOutput;
  for (const guardrail of list) {
    checkCancellation(context);
    const { output, behavior } = await evaluateToolGuardrail(
      parent,
      'output',
      guardrail,
      () => guardrail.run({ context, agent, toolCall, output: toolOutput }),
    );
    const result: ToolOutputGuardrailResult = {
      guardrail: { type: 'tool_output', name: guardrail.name },
      output: { ...output, behavior },
    };
    onResult?.(result);
    if (behavior.type === 'rejectContent') {
      finalOutput = behavior.message;
      break;
    }
    if (behavior.type === 'throwException') {
      throw new ToolOutputGuardrailTripwireTriggered(
        `Tool output guardrail triggered: ${guardrail.name}`,
        result,
      );
    }
  }
  return finalOutput;
}
