import { sharedRegistry } from './utils/sharedRegistry';
import { Agent, AgentOutputType } from './agent';
import { RunContext } from './runContext';
import {
  AgentInputItem,
  JsonObjectSchema,
  ResolveParsedToolParameters,
  TextOutput,
  UnknownContext,
} from './types';
import { RunItem } from './items';
import { ModelBehaviorError, UserError } from './errors';
import { ToolInputParameters } from './tool';
import { toFunctionToolName } from './utils/tools';
import { getSchemaAndParserFromInputType } from './utils/tools';
import { addErrorToCurrentSpan } from './tracing/context';
import logger from './logger';
import { isAbortError } from './utils/abortSignals';
import { isAsyncStandardSchemaValidationError } from './utils/standardSchema';

// Direct invocations retain their released parse error. Runner can propagate a fatal
// validator failure without attaching its potentially sensitive cause to that error.
const fatalHandoffInputErrors = sharedRegistry(
  'fatalHandoffInputErrors',
  () => new WeakMap<Error, unknown>(),
);

/** @internal */
export function getFatalHandoffInputError(error: unknown): unknown {
  return error instanceof Error
    ? fatalHandoffInputErrors.get(error)
    : undefined;
}

/**
 * Data passed to the handoff function.
 */
export type HandoffInputData = {
  /**
   * The input history before `Runner.run()` was called.
   */
  inputHistory: string | AgentInputItem[];

  /**
   * The items generated before the agent turn where the handoff was invoked.
   */
  preHandoffItems: RunItem[];

  /**
   * The new items generated during the current agent turn, including the item that triggered the
   * handoff and the tool output message representing the response from the handoff output.
   */
  newItems: RunItem[];
  /**
   * The context of the handoff.
   * Note that, since this property was added later on, it's optional to pass from users.
   */
  runContext?: RunContext<any>;
};

export type HandoffInputFilter = (input: HandoffInputData) => HandoffInputData;

/**
 * Generates the message that will be given as tool output to the model that requested the handoff.
 *
 * @param agent The agent to transfer to
 * @returns The message that will be given as tool output to the model that requested the handoff
 */
export function getTransferMessage<TContext, TOutput extends AgentOutputType>(
  agent: Agent<TContext, TOutput>,
) {
  return JSON.stringify({ assistant: agent.name });
}

/**
 * The default name of the tool that represents the handoff.
 *
 * @param agent The agent to transfer to
 * @returns The name of the tool that represents the handoff
 */
function defaultHandoffToolName<TContext, TOutput extends AgentOutputType>(
  agent: Agent<TContext, TOutput>,
) {
  return `transfer_to_${toFunctionToolName(agent.name)}`;
}

/**
 * Generates the description of the tool that represents the handoff.
 *
 * @param agent The agent to transfer to
 * @returns The description of the tool that represents the handoff
 */
function defaultHandoffToolDescription<
  TContext,
  TOutput extends AgentOutputType,
>(agent: Agent<TContext, TOutput>) {
  return `Handoff to the ${agent.name} agent to handle the request. ${
    agent.handoffDescription ?? ''
  }`;
}

/**
 * A handoff is when an agent delegates a task to another agent.
 * For example, in a customer support scenario you might have a "triage agent" that determines which
 * agent should handle the user's request, and sub-agents that specialize in different areas like
 * billing, account management, etc.
 *
 * @template TContext The context of the handoff
 * @template TOutput The output type of the handoff
 */
type HandoffEnabledPredicate<TContext = UnknownContext> = (args: {
  runContext: RunContext<TContext>;
  agent: Agent<any, any>;
}) => boolean | Promise<boolean>;

type HandoffEnabledOption<TContext> =
  boolean | HandoffEnabledPredicate<TContext>;

export type HandoffEnabledFunction<TContext = UnknownContext> = (args: {
  runContext: RunContext<TContext>;
  agent: Agent<any, any>;
}) => Promise<boolean>;

// Only SDK-created callbacks guarantee a fixed recipient. A custom callback
// can choose a different agent even when it has a declared target.
const fixedTargets = sharedRegistry(
  'fixedHandoffTargets',
  () => new WeakMap<Handoff<any, any>['onInvokeHandoff'], Agent<any, any>>(),
);

/** @internal */
export function getFixedHandoffTarget(handoff: Handoff<any, any>) {
  return fixedTargets.get(handoff.onInvokeHandoff);
}

/** @internal A custom destination list supplements the primary registration. */
export function getDeclaredHandoffTargets(handoff: Handoff<any, any>) {
  if (!handoff.targetAgents?.length) return undefined;
  return new Set([handoff.agent, ...handoff.targetAgents]);
}

// Clones preserve the enabled function unless explicitly overridden. Retain
// boolean configuration without evaluating a dynamic predicate during restore.
const booleanHandoffOptions = sharedRegistry(
  'booleanHandoffOptions',
  () =>
    new WeakMap<
      HandoffEnabledFunction<any>,
      { isEnabled?: HandoffEnabledOption<any> }
    >(),
);

/** @internal */
export function getStaticHandoffEnablement(
  handoff: Handoff<any, any>,
): boolean | undefined {
  const option = booleanHandoffOptions.get(handoff.isEnabled)?.isEnabled;
  return typeof option === 'boolean' ? option : undefined;
}

type HandoffErrorFunction<TContext> = (
  context: RunContext<TContext>,
  error: unknown,
) => string | Promise<string>;

export type HandoffCloneOptions<
  TContext = UnknownContext,
  TOutput extends AgentOutputType = TextOutput,
> = {
  /**
   * The agent that the cloned handoff should target.
   */
  agent?: Agent<TContext, TOutput>;

  /**
   * Replaces the possible RunState destinations. Pass an empty array to clear them.
   * A clone that replaces only the agent has a fixed destination and drops inherited candidates.
   */
  targetAgents?: readonly Agent<TContext, TOutput>[];

  /**
   * The callback that should run when the cloned handoff is invoked.
   */
  onInvokeHandoff?: (
    context: RunContext<TContext>,
    args: string,
  ) => Promise<Agent<TContext, TOutput>> | Agent<TContext, TOutput>;

  /**
   * The model-facing name of the target agent.
   */
  agentName?: string;

  /**
   * The name of the tool that represents the cloned handoff.
   */
  toolName?: string;

  /**
   * The description of the tool that represents the cloned handoff.
   */
  toolDescription?: string;

  /**
   * The JSON schema for the cloned handoff input.
   */
  inputJsonSchema?: JsonObjectSchema<any>;

  /**
   * Whether the cloned handoff input schema is strict.
   */
  strictJsonSchema?: boolean;

  /**
   * A function that filters the inputs that are passed to the cloned handoff's agent.
   */
  inputFilter?: HandoffInputFilter;

  /** See {@link Handoff.errorFunction}. */
  errorFunction?: HandoffErrorFunction<TContext>;

  /**
   * Determines whether the cloned handoff should be available for the current run.
   */
  isEnabled?: HandoffEnabledFunction<TContext>;
};

export class Handoff<
  TContext = UnknownContext,
  TOutput extends AgentOutputType = TextOutput,
> {
  /**
   * The name of the tool that represents the handoff.
   */
  public toolName: string;

  /**
   * The description of the tool that represents the handoff.
   */
  public toolDescription: string;

  /**
   * The JSON schema for the handoff input. Can be empty if the handoff does not take an input
   */
  public inputJsonSchema: JsonObjectSchema<any> = {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  };

  /**
   * Whether the input JSON schema is in strict mode. We **strongly** recommend setting this to
   * true, as it increases the likelihood of correct JSON input.
   */
  public strictJsonSchema: boolean = true;

  /**
   * The function that invokes the handoff. The parameters passed are:
   * 1. The handoff run context
   * 2. The arguments from the LLM, as a JSON string. Empty string if inputJsonSchema is empty.
   *
   * Must return an agent
   */
  public onInvokeHandoff: (
    context: RunContext<TContext>,
    args: string,
  ) => Promise<Agent<TContext, TOutput>> | Agent<TContext, TOutput>;

  /**
   * The name of the agent that is being handed off to.
   */
  public agentName: string;

  /**
   * A function that filters the inputs that are passed to the next agent. By default, the new agent
   * sees the entire conversation history. In some cases, you may want to filter inputs e.g. to
   * remove older inputs, or remove tools from existing inputs.
   *
   * The function will receive the entire conversation history so far, including the input item
   * that triggered the handoff and a tool call output item representing the handoff tool's output.
   *
   * You are free to modify the input history or new items as you see fit. The next agent that runs
   * will receive `handoffInputData.allItems`.
   * Filtered handoffs cannot use `conversationId` or `previousResponseId`, including no-op filters.
   * Use client-managed history or a Session without either continuation option instead.
   */
  public inputFilter?: HandoffInputFilter;

  /**
   * Lets Runner continue on the source agent after a failed invocation. Return only
   * application-approved feedback for the model, or throw to propagate the failure.
   * Omitting this callback propagates invocation errors. Cancellation, transfer hooks,
   * input filters and Realtime handoffs retain their existing behavior. Recovery
   * preserves any external effects already performed by the invocation.
   */
  public errorFunction?: HandoffErrorFunction<TContext>;

  /**
   * The agent that is being handed off to.
   */
  public agent: Agent<TContext, TOutput>;

  /**
   * Additional destinations a custom callback can return. Declare the same
   * agents when saving and restoring RunState, including inside agent tools.
   * The callback still chooses the destination. This list neither restricts
   * routing nor exposes more tools to the model.
   * With a sandbox runtime, give additional sandbox agents distinct handoff
   * paths so each workspace can be restored to its owner.
   */
  public targetAgents?: readonly Agent<TContext, TOutput>[];

  /**
   * Returns a function tool definition that can be used to invoke the handoff.
   */
  getHandoffAsFunctionTool() {
    return {
      type: 'function' as const,
      name: this.toolName,
      description: this.toolDescription,
      parameters: this.inputJsonSchema,
      strict: this.strictJsonSchema,
    };
  }

  /**
   * Makes a copy of this handoff, with the given fields changed.
   *
   * Tool name and description default to the original handoff's values so adapters can replace
   * the runtime target without changing the model-facing tool contract.
   */
  clone(
    overrides: HandoffCloneOptions<TContext, TOutput> = {},
  ): Handoff<TContext, TOutput> {
    const agent = overrides.agent ?? this.agent;
    const onInvokeHandoff =
      overrides.onInvokeHandoff ??
      (overrides.agent
        ? async (context: RunContext<TContext>, args: string) => {
            await this.onInvokeHandoff(context, args);
            return agent;
          }
        : this.onInvokeHandoff);
    const cloned = new Handoff(agent, onInvokeHandoff);
    const fixedReplacement = overrides.agent && !overrides.onInvokeHandoff;
    if (fixedReplacement) {
      fixedTargets.set(onInvokeHandoff, agent);
    }
    cloned.targetAgents =
      overrides.targetAgents ??
      (fixedReplacement ? undefined : this.targetAgents);

    cloned.agentName =
      overrides.agentName ??
      (overrides.agent ? overrides.agent.name : this.agentName);
    cloned.toolName = overrides.toolName ?? this.toolName;
    cloned.toolDescription = overrides.toolDescription ?? this.toolDescription;
    cloned.inputJsonSchema = overrides.inputJsonSchema ?? this.inputJsonSchema;
    cloned.strictJsonSchema =
      overrides.strictJsonSchema ?? this.strictJsonSchema;
    cloned.inputFilter = overrides.inputFilter ?? this.inputFilter;
    cloned.errorFunction = overrides.errorFunction ?? this.errorFunction;
    cloned.isEnabled = overrides.isEnabled ?? this.isEnabled;

    return cloned;
  }

  public isEnabled: HandoffEnabledFunction<TContext> = async () => true;

  constructor(
    agent: Agent<TContext, TOutput>,
    onInvokeHandoff: (
      context: RunContext<TContext>,
      args: string,
    ) => Promise<Agent<TContext, TOutput>> | Agent<TContext, TOutput>,
  ) {
    this.agentName = agent.name;
    this.onInvokeHandoff = onInvokeHandoff;
    this.toolName = defaultHandoffToolName(agent);
    this.toolDescription = defaultHandoffToolDescription(agent);
    this.agent = agent;
  }
}

/**
 * A function that runs when the handoff is invoked.
 */
export type OnHandoffCallback<TInputType extends ToolInputParameters> = (
  context: RunContext<any>,
  input?: ResolveParsedToolParameters<TInputType>,
) => Promise<void> | void;

/**
 * Configuration for a handoff.
 */
export type HandoffConfig<
  TInputType extends ToolInputParameters,
  TContext = UnknownContext,
> = {
  /**
   * Optional override for the name of the tool that represents the handoff.
   */
  toolNameOverride?: string;

  /**
   * Optional override for the description of the tool that represents the handoff.
   */
  toolDescriptionOverride?: string;

  /**
   * A function that runs when the handoff is invoked
   */
  onHandoff?: OnHandoffCallback<TInputType>;

  /**
   * The type of the input to the handoff. If provided as a validation schema, the input will be
   * validated against this type. Only relevant if you pass a function that takes an input.
   */
  inputType?: TInputType;

  /**
   * A function that filters the inputs that are passed to the next agent.
   * Cannot be combined with `conversationId` or `previousResponseId`; see `Handoff.inputFilter`.
   */
  inputFilter?: HandoffInputFilter;

  /** See {@link Handoff.errorFunction}. */
  errorFunction?: HandoffErrorFunction<TContext>;

  /**
   * Determines whether the handoff should be available to the model for the current run.
   */
  isEnabled?: HandoffEnabledOption<TContext>;
};

/**
 * Creates a handoff from an agent. Handoffs are automatically created when you pass an agent
 * into the `handoffs` option of the `Agent` constructor. Alternatively, you can use this function
 * to create a handoff manually, giving you more control over configuration.
 *
 * @template TContext The context of the handoff
 * @template TOutput The output type of the handoff
 * @template TInputType The input type of the handoff
 */
export function handoff<
  TContext = UnknownContext,
  TOutput extends AgentOutputType = TextOutput,
  TInputType extends ToolInputParameters = ToolInputParameters,
>(
  agent: Agent<TContext, TOutput>,
  config: HandoffConfig<TInputType, TContext> = {},
) {
  let parser: ((input: string) => any | Promise<any>) | undefined = undefined;

  const inputType = config.inputType;
  const hasInputType = inputType != null;

  if (hasInputType && config.onHandoff == null) {
    throw new UserError(
      'You must provide `onHandoff` when `inputType` is provided.',
    );
  }

  async function onInvokeHandoff(
    context: RunContext<any>,
    inputJsonString?: string,
  ) {
    if (parser) {
      if (!inputJsonString) {
        addErrorToCurrentSpan({
          message: `Handoff function expected non empty input but got: ${inputJsonString}`,
          data: {
            details: `input is empty`,
          },
        });
        throw new ModelBehaviorError(
          'Handoff function expected non empty input',
        );
      }
      let parsed: any;
      try {
        parsed = await parser(inputJsonString);
      } catch (error) {
        addErrorToCurrentSpan({
          message: `Invalid JSON provided`,
          data: {},
        });
        if (!logger.dontLogToolData) {
          logger.error(
            `Invalid JSON when parsing: ${inputJsonString}. Error: ${error}`,
          );
        }
        const invalidInput = new ModelBehaviorError('Invalid JSON provided');
        if (
          isAbortError(error) ||
          isAsyncStandardSchemaValidationError(error)
        ) {
          fatalHandoffInputErrors.set(invalidInput, error);
        }
        throw invalidInput;
      }
      if (config.onHandoff) {
        await config.onHandoff(context, parsed);
      }
    } else {
      await config.onHandoff?.(context);
    }

    return agent;
  }

  const handoff = new Handoff(agent, onInvokeHandoff);
  fixedTargets.set(onInvokeHandoff, agent);

  handoff.errorFunction = config.errorFunction;

  if (typeof config.isEnabled === 'function') {
    const predicate = config.isEnabled as HandoffEnabledPredicate<TContext>;
    handoff.isEnabled = async ({ runContext, agent }) => {
      const result = await predicate({ runContext, agent });
      return Boolean(result);
    };
  } else if (typeof config.isEnabled === 'boolean') {
    handoff.isEnabled = async () => config.isEnabled as boolean;
    booleanHandoffOptions.set(handoff.isEnabled, config);
  } else {
    booleanHandoffOptions.set(handoff.isEnabled, { isEnabled: true });
  }

  if (hasInputType) {
    const result = getSchemaAndParserFromInputType(
      inputType,
      handoff.toolName,
      { strict: true },
    );
    handoff.inputJsonSchema = result.schema;
    handoff.strictJsonSchema = true;
    parser = result.parser;
  }

  if (config.toolNameOverride) {
    handoff.toolName = config.toolNameOverride;
  }

  if (config.toolDescriptionOverride) {
    handoff.toolDescription = config.toolDescriptionOverride;
  }

  if (config.inputFilter != null) {
    handoff.inputFilter = config.inputFilter;
  }

  return handoff;
}

// The runner and a handoff can come from different Node export conditions.
export function isHandoff<TContext, TOutput extends AgentOutputType>(
  value: Agent<TContext, TOutput> | Handoff<TContext, TOutput>,
): value is Handoff<TContext, TOutput> {
  return 'getHandoffAsFunctionTool' in value;
}

/**
 * Returns a handoff for the given agent. If the agent is already wrapped into a handoff,
 * it will be returned as is. Otherwise, a new handoff instance will be created.
 *
 * @template TContext The context of the handoff
 * @template TOutput The output type of the handoff
 */
export function getHandoff<TContext, TOutput extends AgentOutputType>(
  agent: Agent<TContext, TOutput> | Handoff<TContext, TOutput>,
) {
  if (isHandoff(agent)) {
    return agent;
  }

  return handoff(agent);
}
