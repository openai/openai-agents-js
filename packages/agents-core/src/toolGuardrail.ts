import { isBrowserEnvironment } from '@openai/agents-core/_shims';
import type { Agent } from './agent';
import { type RunContext, withIndependentInspection } from './runContext';
import type * as protocol from './types/protocol';
import type { UnknownContext } from './types';

/**
 * The action a tool guardrail should take after evaluation.
 *
 * - `allow`: proceed to the next guardrail or tool execution/output handling.
 * - `rejectContent`: treat the guardrail as rejecting the call/output and short‑circuit with a message.
 * - `throwException`: escalate immediately as a tripwire to fail fast and surface diagnostics.
 */
export type ToolGuardrailBehavior =
  | { type: 'allow' }
  | { type: 'rejectContent'; message: string }
  | { type: 'throwException' };

/**
 * The output of a tool guardrail function.
 *
 * `behavior` drives runner control flow; `outputInfo` is optional, structured metadata for tracing or debugging.
 */
export interface ToolGuardrailFunctionOutput {
  /**
   * Additional data about the guardrail evaluation.
   */
  outputInfo?: any;
  /**
   * The behavior the runner should take in response to this guardrail.
   */
  behavior: ToolGuardrailBehavior;
}

export interface ToolGuardrailMetadata {
  type: 'tool_input' | 'tool_output';
  name: string;
}

export interface ToolGuardrailBase {
  name: string;
}

/**
 * Input data passed to a tool input guardrail function.
 */
export interface ToolInputGuardrailData<TContext = UnknownContext> {
  context: RunContext<TContext>;
  agent: Agent<any, any>;
  toolCall: protocol.FunctionCallItem;
}

/**
 * Input data passed to a tool output guardrail function.
 */
export interface ToolOutputGuardrailData<
  TContext = UnknownContext,
> extends ToolInputGuardrailData<TContext> {
  output: unknown;
}

export type ToolInputGuardrailFunction<TContext = UnknownContext> = (
  data: ToolInputGuardrailData<TContext>,
) => Promise<ToolGuardrailFunctionOutput>;

export type ToolOutputGuardrailFunction<TContext = UnknownContext> = (
  data: ToolOutputGuardrailData<TContext>,
) => Promise<ToolGuardrailFunctionOutput>;

export interface ToolInputGuardrailDefinition<
  TContext = UnknownContext,
> extends ToolGuardrailBase {
  type: 'tool_input';
  run: ToolInputGuardrailFunction<TContext>;
}

export interface ToolOutputGuardrailDefinition<
  TContext = UnknownContext,
> extends ToolGuardrailBase {
  type: 'tool_output';
  run: ToolOutputGuardrailFunction<TContext>;
}

export interface ToolInputGuardrailResult {
  guardrail: ToolGuardrailMetadata & { type: 'tool_input' };
  output: ToolGuardrailFunctionOutput;
}

export interface ToolOutputGuardrailResult {
  guardrail: ToolGuardrailMetadata & { type: 'tool_output' };
  output: ToolGuardrailFunctionOutput;
}

// A tool guardrail called directly has no private runner invocation.
// Keep the original callback available to the runner for the duration of
// its own call, including guardrails copied with an object spread.
type GuardrailRun = ToolOutputGuardrailFunction<any>;
// A runner and a callback may come from different builds (ESM/CJS).
// Keep only the original function on the wrapper, never a caller or decision.
const ORIGINAL_GUARDRAIL_RUN = Symbol.for(
  'openai.agents.core.toolGuardrailRun',
);
function originalGuardrailRun(fn: GuardrailRun): GuardrailRun | undefined {
  return Object.getOwnPropertyDescriptor(fn, ORIGINAL_GUARDRAIL_RUN)?.value;
}

function independentGuardrail<T extends GuardrailRun>(run: T): T {
  if (!isBrowserEnvironment() || originalGuardrailRun(run)) return run;
  const standalone = function (
    this: unknown,
    data: ToolOutputGuardrailData<any>,
  ) {
    return withIndependentInspection(data.context, () => run.call(this, data));
  };
  Object.defineProperty(standalone, ORIGINAL_GUARDRAIL_RUN, { value: run });
  return standalone as T;
}

/** @internal */
export function runnerGuardrail<T extends GuardrailRun>(run: T): T {
  return (originalGuardrailRun(run) ?? run) as T;
}

export function defineToolInputGuardrail<TContext = UnknownContext>(args: {
  name: string;
  run: ToolInputGuardrailFunction<TContext>;
}): ToolInputGuardrailDefinition<TContext> {
  return {
    type: 'tool_input',
    name: args.name,
    run: independentGuardrail(args.run),
  };
}

export function defineToolOutputGuardrail<TContext = UnknownContext>(args: {
  name: string;
  run: ToolOutputGuardrailFunction<TContext>;
}): ToolOutputGuardrailDefinition<TContext> {
  return {
    type: 'tool_output',
    name: args.name,
    run: independentGuardrail(args.run),
  };
}

export const ToolGuardrailFunctionOutputFactory = {
  allow(outputInfo?: any): ToolGuardrailFunctionOutput {
    return {
      behavior: { type: 'allow' },
      outputInfo,
    };
  },
  rejectContent(
    message: string,
    outputInfo?: any,
  ): ToolGuardrailFunctionOutput {
    return {
      behavior: { type: 'rejectContent', message },
      outputInfo,
    };
  },
  throwException(outputInfo?: any): ToolGuardrailFunctionOutput {
    return {
      behavior: { type: 'throwException' },
      outputInfo,
    };
  },
};

type ToolInputGuardrailInit<TContext = UnknownContext> =
  | ToolInputGuardrailDefinition<TContext>
  | {
      name: string;
      run: ToolInputGuardrailFunction<TContext>;
    };

type ToolOutputGuardrailInit<TContext = UnknownContext> =
  | ToolOutputGuardrailDefinition<TContext>
  | {
      name: string;
      run: ToolOutputGuardrailFunction<TContext>;
    };

export function resolveToolInputGuardrails<TContext = UnknownContext>(
  guardrails?: ToolInputGuardrailInit<TContext>[],
): ToolInputGuardrailDefinition<TContext>[] {
  if (!guardrails) {
    return [];
  }
  return guardrails.map((gr) =>
    'type' in gr && gr.type === 'tool_input'
      ? (gr as ToolInputGuardrailDefinition<TContext>)
      : defineToolInputGuardrail(gr as { name: string; run: any }),
  );
}

export function resolveToolOutputGuardrails<TContext = UnknownContext>(
  guardrails?: ToolOutputGuardrailInit<TContext>[],
): ToolOutputGuardrailDefinition<TContext>[] {
  if (!guardrails) {
    return [];
  }
  return guardrails.map((gr) =>
    'type' in gr && gr.type === 'tool_output'
      ? (gr as ToolOutputGuardrailDefinition<TContext>)
      : defineToolOutputGuardrail(gr as { name: string; run: any }),
  );
}
