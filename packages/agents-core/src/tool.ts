import { isBrowserEnvironment } from '@openai/agents-core/_shims';
import type { Agent } from './agent';
import type { MCPTool } from './mcpShared';
import type { Computer } from './computer';
import type { Shell, ShellAction } from './shell';
import type { Editor, ApplyPatchOperation } from './editor';
import {
  JsonObjectSchema,
  JsonObjectSchemaNonStrict,
  JsonObjectSchemaStrict,
  UnknownContext,
} from './types';
import { toFunctionToolName } from './utils/tools';
import { getFunctionToolApprovalInput } from './utils/functionToolApproval';
import { getSchemaAndParserFromInputType } from './utils/tools';
import { isZodObject } from './utils/typeGuards';
import {
  combineAbortSignals,
  isAbortError,
  isSiblingCancellationSignal,
} from './utils/abortSignals';
import {
  isAmbiguousApprovalError,
  type RunContext,
  withIndependentInspection,
} from './runContext';
import type { RunConfig } from './run';
import type { RunResult } from './result';
import { ToolTimeoutError, UserError } from './errors';
import {
  createInvalidToolInputDisposition,
  createInvalidToolInputFailure,
  getInvalidToolInputFailure,
  type InvalidToolInputDisposition,
  isRedactedInvalidToolInputError,
  refreshInvalidToolInputFailure,
} from './toolInputError';
import {
  createInvalidToolOutputError,
  getInvalidToolOutputFailure,
  type InvalidToolOutputFailure,
  isRedactedInvalidToolOutputError,
  refreshInvalidToolOutputFailure,
} from './toolOutputError';
import logger, { logToolActionWarning } from './logger';
import { getCurrentSpan } from './tracing';
import {
  includesFunctionToolErrorDetails,
  REDACTED_TOOL_ERROR_MESSAGE,
} from './functionToolTracing';
import { RunToolApprovalItem, RunToolCallOutputItem } from './items';
import { toSmartString } from './utils/smartString';
import { normalizeHostedMcpRequireApproval } from './utils/mcpApproval';
import * as ProviderData from './types/providerData';
import * as protocol from './types/protocol';
import type { ZodInfer, ZodObjectLike } from './utils/zodCompat';
import type {
  StandardSchemaOutput,
  StandardSchemaWithJSON,
} from './utils/standardSchema';
import {
  isAsyncStandardSchemaValidationError,
  isStandardSchemaWithJSON,
} from './utils/standardSchema';
import {
  FUNCTION_TOOL_NAMESPACE,
  FUNCTION_TOOL_NAMESPACE_DESCRIPTION,
  getFunctionToolLookupKeyForTool,
  getFunctionToolQualifiedName,
} from './toolIdentity';
import {
  resolveToolInputGuardrails,
  resolveToolOutputGuardrails,
  ToolInputGuardrailDefinition,
  ToolOutputGuardrailDefinition,
  ToolInputGuardrailFunction,
  ToolOutputGuardrailFunction,
} from './toolGuardrail';
import type { ToolOutputCustomDataExtractor } from './utils/customData';
import {
  normalizeToolAllowedCallers,
  type ToolAllowedCallers,
} from './utils/toolCallers';

export type {
  ToolAllowedCaller,
  ToolAllowedCallers,
} from './utils/toolCallers';

export type { ToolOutputCustomData } from './utils/customData';

export type {
  ToolOutputText,
  ToolOutputImage,
  ToolOutputFileContent,
  ToolCallStructuredOutput,
  ToolCallOutputContent,
} from './types/protocol';

/**
 * A function that determines if a tool call should be approved.
 * Conditional policies receive an isolated copy of schema-normalized plain data.
 * Outputs that cannot be copied as plain data are rejected before approval.
 * Copyable arrays and primitives require manual approval instead of calling the
 * policy. Validation can run application code before approval.
 * After state restoration, the policy is evaluated again on the current
 * normalized input before applying a manual decision for the same tool call.
 * Return a plain object for conditional approval that must survive restoration;
 * use `needsApproval: true` for durable manual approvals without a policy.
 *
 * @param runContext The current run context
 * @param input The input to the tool
 * @param callId The ID of the tool call
 * @returns True if the tool call should be approved, false otherwise
 */
export type ToolApprovalFunction<TParameters extends ToolInputParameters> = (
  runContext: RunContext,
  input: ToolExecuteArgument<TParameters>,
  callId?: string,
) => Promise<boolean>;

export const FUNCTION_TOOL_PARSED_INPUT_CALLBACK = Symbol(
  'openai.agents.functionToolParsedInputCallback',
);
export const FUNCTION_TOOL_INVALID_OUTPUT_FAILURE_CALLBACK = Symbol(
  'openai.agents.functionToolInvalidOutputFailureCallback',
);
const FUNCTION_TOOL_OUTPUT_VALIDATOR = Symbol(
  'openai.agents.functionToolOutputValidator',
);
const STATIC_FUNCTION_TOOL_APPROVAL_POLICIES = new WeakSet<
  ToolApprovalFunction<any>
>();
// A policy retrieved from a public tool may be called directly, even
// while the same receiver is inspecting a private approval. Only the
// runner can associate that callback with a particular invocation.
type ApprovalPolicy = (
  context: RunContext<any>,
  ...args: any[]
) => Promise<boolean>;
// A runner and a callback may come from different builds (ESM/CJS).
// Keep only the original function on the wrapper, never a caller or decision.
const ORIGINAL_APPROVAL_POLICY = Symbol.for(
  'openai.agents.core.toolApprovalPolicy',
);
function originalApprovalPolicy(
  fn: ApprovalPolicy,
): ApprovalPolicy | undefined {
  return Object.getOwnPropertyDescriptor(fn, ORIGINAL_APPROVAL_POLICY)?.value;
}

/** @internal */
export function publicApprovalPolicy<T extends ApprovalPolicy>(policy: T): T {
  if (!isBrowserEnvironment() || originalApprovalPolicy(policy)) return policy;
  const standalone = function (
    this: unknown,
    context: RunContext<any>,
    ...args: any[]
  ) {
    return withIndependentInspection(context, () =>
      policy.call(this, context, ...args),
    );
  };
  Object.defineProperty(standalone, ORIGINAL_APPROVAL_POLICY, {
    value: policy,
  });
  return standalone as T;
}

/** @internal */
export function runnerApprovalPolicy<T extends ApprovalPolicy>(policy: T): T {
  return (originalApprovalPolicy(policy) ?? policy) as T;
}

type FunctionToolInputParserRegistration = {
  parser: (input: string) => any;
  token: object;
  validationMode: 'standard' | 'other';
};

type FunctionToolInputParseResult =
  { success: true; value: any } | { success: false; error: unknown };

export type FunctionToolPreparedInput = {
  consumed: boolean;
  input: string;
  token: object;
  validationMode: 'standard' | 'other';
  disposition?: InvalidToolInputDisposition;
  result: { success: true; value: any } | { success: false; error: unknown };
};

const functionToolInputParsers = new WeakMap<
  object,
  FunctionToolInputParserRegistration
>();
const functionToolPreparedInputs = new WeakMap<
  object,
  FunctionToolPreparedInput
>();

function parseFunctionToolInput(
  parser: (input: string) => any,
  input: string,
): FunctionToolInputParseResult {
  try {
    return { success: true, value: parser(input) };
  } catch (error) {
    if (isAmbiguousApprovalError(error)) throw error;
    return { success: false, error };
  }
}

/** Prepare input for SDK runners through the internal utilities entry point. */
export function prepareFunctionToolInput(
  tool: Pick<FunctionTool<any, any, any>, 'invoke' | 'needsApproval'>,
  input: string,
): FunctionToolPreparedInput | undefined {
  const registration = functionToolInputParsers.get(tool.invoke);
  if (!registration) {
    return undefined;
  }
  const result = parseFunctionToolInput(registration.parser, input);
  if (!result.success && isAsyncStandardSchemaValidationError(result.error)) {
    throw result.error;
  }
  const base = {
    consumed: false,
    input,
    token: registration.token,
    validationMode: registration.validationMode,
  };
  if (result.success) {
    if (hasDynamicFunctionToolApprovalPolicy(tool)) {
      // Snapshot application-owned transform output before any policy can await.
      const value = getFunctionToolApprovalInput(result.value);
      return { ...base, result: { success: true, value } };
    }
    return { ...base, result };
  }
  return {
    ...base,
    result,
    disposition: createInvalidToolInputDisposition(),
  };
}

/** Attach prepared input for SDK runners through the internal utilities entry point. */
export function setFunctionToolPreparedInput(
  details: object,
  preparedInput: FunctionToolPreparedInput,
): void {
  functionToolPreparedInputs.set(details, preparedInput);
}

function copyFunctionToolPreparedInput(
  source: object | undefined,
  target: object | undefined,
): void {
  if (!source || !target) {
    return;
  }
  const preparedInput = functionToolPreparedInputs.get(source);
  if (preparedInput) {
    functionToolPreparedInputs.set(target, preparedInput);
  }
}

export function hasDynamicFunctionToolApprovalPolicy(
  tool: Pick<FunctionTool<any, any, any>, 'needsApproval'>,
): boolean {
  return !STATIC_FUNCTION_TOOL_APPROVAL_POLICIES.has(tool.needsApproval);
}

export function hasInspectableFunctionToolArguments(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type ToolCallDetails = {
  toolCall?: protocol.FunctionCallItem;
  resumeState?: string;
  signal?: AbortSignal;
  [FUNCTION_TOOL_PARSED_INPUT_CALLBACK]?: (input: unknown) => void;
  [FUNCTION_TOOL_INVALID_OUTPUT_FAILURE_CALLBACK]?: (
    failure: InvalidToolOutputFailure,
  ) => void;
  /**
   * Internal: parent runner config for nested agent-tool runs (Agent.asTool).
   */
  parentRunConfig?: Partial<RunConfig>;
};

export type FunctionToolCustomDataContext<
  Context = UnknownContext,
  TParameters extends ToolInputParameters = ToolInputParameters,
  Result = unknown,
> = {
  runContext: RunContext<Context>;
  tool: FunctionTool<Context, TParameters, Result>;
  toolCall: protocol.FunctionCallItem;
  input: unknown;
  output: unknown;
  rawItem: protocol.FunctionCallResultItem;
};

export type FunctionToolCustomDataExtractor<
  Context = UnknownContext,
  TParameters extends ToolInputParameters = ToolInputParameters,
  Result = unknown,
> = ToolOutputCustomDataExtractor<
  FunctionToolCustomDataContext<Context, TParameters, Result>
>;

export type ComputerToolCustomDataContext<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = {
  runContext: RunContext<Context>;
  tool: ComputerTool<Context, TComputer>;
  toolCall: protocol.ComputerUseCallItem;
  output: string;
  rawItem: protocol.ComputerCallResultItem;
};

export type ComputerToolCustomDataExtractor<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = ToolOutputCustomDataExtractor<
  ComputerToolCustomDataContext<Context, TComputer>
>;

export type ApplyPatchToolCustomDataContext = {
  runContext: RunContext;
  tool: ApplyPatchTool;
  operation: ApplyPatchOperation;
  output: string;
  status: protocol.ApplyPatchCallResultItem['status'];
  rawItem: protocol.ApplyPatchCallResultItem;
};

export type ApplyPatchToolCustomDataExtractor =
  ToolOutputCustomDataExtractor<ApplyPatchToolCustomDataContext>;

export type FunctionToolTimeoutBehavior = 'error_as_result' | 'raise_exception';

export type ToolTimeoutErrorFunction<
  Context = UnknownContext,
  Result = string,
> = (
  context: RunContext<Context>,
  error: ToolTimeoutError,
  details?: ToolCallDetails,
) => Promise<Result> | Result;

export type ShellApprovalFunction = (
  runContext: RunContext,
  action: ShellAction,
  callId?: string,
) => Promise<boolean>;

export type ShellOnApprovalFunction = (
  runContext: RunContext,
  approvalItem: RunToolApprovalItem,
) => Promise<{ approve: boolean; reason?: string }>;

export type ShellToolLocalSkill = {
  description: string;
  name: string;
  path: string;
};

export type ShellToolSkillReference = {
  type: 'skill_reference';
  skillId: string;
  version?: string;
};

export type ShellToolInlineSkillSource = {
  data: string;
  mediaType: 'application/zip';
  type: 'base64';
};

export type ShellToolInlineSkill = {
  description: string;
  name: string;
  source: ShellToolInlineSkillSource;
  type: 'inline';
};

export type ShellToolContainerSkill =
  ShellToolSkillReference | ShellToolInlineSkill;

export type ShellToolContainerNetworkPolicyDomainSecret = {
  domain: string;
  name: string;
  value: string;
};

export type ShellToolContainerNetworkPolicyAllowlist = {
  allowedDomains: string[];
  domainSecrets?: ShellToolContainerNetworkPolicyDomainSecret[];
  type: 'allowlist';
};

export type ShellToolContainerNetworkPolicyDisabled = {
  type: 'disabled';
};

export type ShellToolContainerNetworkPolicy =
  | ShellToolContainerNetworkPolicyAllowlist
  | ShellToolContainerNetworkPolicyDisabled;

export type ShellToolLocalEnvironment = {
  type: 'local';
  skills?: ShellToolLocalSkill[];
};

export type ShellToolContainerAutoEnvironment = {
  type: 'container_auto';
  fileIds?: string[];
  memoryLimit?: '1g' | '4g' | '16g' | '64g' | null;
  networkPolicy?: ShellToolContainerNetworkPolicy;
  skills?: ShellToolContainerSkill[];
};

export type ShellToolContainerReferenceEnvironment = {
  type: 'container_reference';
  containerId: string;
};

export type ShellToolHostedEnvironment =
  ShellToolContainerAutoEnvironment | ShellToolContainerReferenceEnvironment;

export type ShellToolEnvironment =
  ShellToolLocalEnvironment | ShellToolHostedEnvironment;

export type ApplyPatchApprovalFunction = (
  runContext: RunContext,
  operation: ApplyPatchOperation,
  callId?: string,
) => Promise<boolean>;

export type ApplyPatchOnApprovalFunction = (
  runContext: RunContext,
  approvalItem: RunToolApprovalItem,
) => Promise<{ approve: boolean; reason?: string }>;

export type ComputerApprovalFunction = (
  runContext: RunContext,
  action: protocol.ComputerAction,
  callId?: string,
) => Promise<boolean>;

export type ComputerSafetyCheck = {
  id: string;
  code: string;
  message?: string;
  [key: string]: unknown;
};

/**
 * Return true to acknowledge all pending checks, or false to reject the computer
 * call without executing it. Rejection returns a tool result and lets the run
 * continue. Returning void leaves the checks unacknowledged and allows execution.
 */
export type ComputerSafetyCheckResult =
  | void
  | boolean
  | { acknowledgedSafetyChecks: ComputerSafetyCheck[] }
  | { acknowledged_safety_checks: ComputerSafetyCheck[] };

export type ComputerOnSafetyCheckFunction = (args: {
  runContext: RunContext;
  pendingSafetyChecks: ComputerSafetyCheck[];
  toolCall: protocol.ComputerUseCallItem;
}) => Promise<ComputerSafetyCheckResult>;

export type ToolEnabledFunction<Context = UnknownContext> = (
  runContext: RunContext<Context>,
  agent: Agent<any, any>,
) => Promise<boolean>;

type ToolEnabledPredicate<Context = UnknownContext> = (args: {
  runContext: RunContext<Context>;
  agent: Agent<any, any>;
}) => boolean | Promise<boolean>;

type ToolEnabledOption<Context = UnknownContext> =
  boolean | ToolEnabledPredicate<Context>;

/**
 * Exposes a function to the agent as a tool to be called
 *
 * @param Context The context of the tool
 * @param Result The result of the tool
 */
export type FunctionTool<
  Context = UnknownContext,
  TParameters extends ToolInputParameters = undefined,
  Result = unknown,
> = {
  type: 'function';
  /**
   * The name of the tool.
   */
  name: string;
  /**
   * The description of the tool that helps the model to understand when to use the tool
   */
  description: string;
  /**
   * A JSON schema describing the parameters of the tool.
   */
  parameters: JsonObjectSchema<any>;
  /**
   * Whether the tool is strict. If true, the model must try to strictly follow the schema (might result in slower response times).
   */
  strict: boolean;

  /**
   * Responses API only. Hides a top-level function tool definition until tool search loads it.
   */
  deferLoading?: boolean;

  /**
   * A fresh copy of the untrusted annotations supplied by the MCP server at discovery.
   * Absent for ordinary function tools and when the server omits annotations.
   * Missing hints stay omitted. The application decides which servers to trust
   * and when to approve or retry a call.
   */
  readonly mcpAnnotations?: Readonly<NonNullable<MCPTool['annotations']>>;

  /**
   * Additional provider-specific metadata forwarded with the function tool definition.
   */
  providerData?: Record<string, any>;

  /**
   * Responses API only. Controls which execution contexts can invoke the tool.
   * When omitted, the Responses API defaults to direct calls only.
   */
  allowedCallers?: ToolAllowedCallers;

  /**
   * Responses API only. Describes the JSON value encoded in string outputs.
   * Zod schemas also validate the tool result at runtime.
   */
  outputSchema?: JsonObjectSchema<any>;

  /**
   * The function to invoke when the tool is called.
   */
  invoke: (
    runContext: RunContext<Context>,
    input: string,
    details?: ToolCallDetails,
  ) => Promise<string | Result>;

  /**
   * Optional model-visible fallback for execution errors and pre-execution
   * failures. Structured tools use this to preserve their output contract.
   */
  errorFunction?: ToolErrorFunction<Context, string | Result> | null;

  /**
   * Whether the tool needs human approval before it can be called. If this is true, the run will result in an `interruption` that the
   * program has to resolve by approving or rejecting the tool call.
   */
  needsApproval: ToolApprovalFunction<TParameters>;

  /**
   * Optional timeout in milliseconds for each tool invocation.
   */
  timeoutMs?: number;

  /**
   * Defines how timeout errors are handled.
   *
   * - `error_as_result`: return a model-visible timeout message.
   * - `raise_exception`: raise `ToolTimeoutError` and fail the run.
   *
   * Tools created with an output schema default to `raise_exception`; other
   * function tools default to `error_as_result`.
   */
  timeoutBehavior?: FunctionToolTimeoutBehavior;

  /**
   * Optional formatter for timeout errors when timeoutBehavior is `error_as_result`.
   */
  timeoutErrorFunction?: ToolTimeoutErrorFunction<Context, Result>;

  /**
   * Determines whether the tool should be made available to the model for the current run.
   */
  isEnabled: ToolEnabledFunction<Context>;
  /**
   * Guardrails that run before the tool executes.
   */
  inputGuardrails?: ToolInputGuardrailDefinition<Context>[];
  /**
   * Guardrails that run after the tool executes.
   */
  outputGuardrails?: ToolOutputGuardrailDefinition<Context>[];

  /**
   * Optional callback that attaches SDK-only custom data to the emitted tool output item.
   */
  customDataExtractor?: FunctionToolCustomDataExtractor<
    Context,
    TParameters,
    Result
  >;

  /** @internal */
  [FUNCTION_TOOL_OUTPUT_VALIDATOR]?: (
    output: unknown,
    runContext: RunContext<Context>,
    details?: ToolCallDetails,
  ) => Result;
};

/**
 * Arguments provided to computer initializers.
 */
export type ComputerInitializerArgs<Context = UnknownContext> = {
  runContext: RunContext<Context>;
};

/**
 * A function that initializes a computer for the current run.
 */
type BivariantComputerCreate<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = {
  // Use the conventional "bivarianceHack" pattern so user callbacks can accept
  // narrower Computer types without contravariant parameter errors in TS.
  // See: https://www.typescriptlang.org/docs/handbook/type-compatibility.html#function-parameter-bivariance
  bivarianceHack: (
    args: ComputerInitializerArgs<Context>,
  ) => TComputer | Promise<TComputer>;
}['bivarianceHack'];

// Keep initializer/disposer bivariant so user code can specify narrower Computer types without
// forcing contravariant function argument types downstream.
export type ComputerCreate<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = BivariantComputerCreate<Context, TComputer>;

/**
 * Optional cleanup invoked after a run finishes when the computer was created via an initializer.
 */
type BivariantComputerDispose<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = {
  // Apply the same bivariance pattern to cleanup callbacks for consistent ergonomics.
  bivarianceHack: (
    args: ComputerInitializerArgs<Context> & { computer: TComputer },
  ) => void | Promise<void>;
}['bivarianceHack'];

export type ComputerDispose<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = BivariantComputerDispose<Context, TComputer>;

/**
 * Initializes a computer for the current run and optionally tears it down after the run.
 */
export type ComputerProvider<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = {
  create: ComputerCreate<Context, TComputer>;
  dispose?: ComputerDispose<Context, TComputer>;
};

type ComputerInitializer<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = ComputerCreate<Context, TComputer> | ComputerProvider<Context, TComputer>;

export type ComputerConfig<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = Computer | ComputerInitializer<Context, TComputer>;

function isComputerProvider<Context, TComputer extends Computer>(
  candidate: unknown,
): candidate is ComputerProvider<Context, TComputer> {
  if (isComputerInstance(candidate)) {
    return false;
  }

  return (
    !!candidate &&
    typeof candidate === 'object' &&
    typeof (candidate as { create?: unknown }).create === 'function'
  );
}

function isComputerInstance(candidate: unknown): candidate is Computer {
  if (!candidate || typeof candidate !== 'object') {
    return false;
  }

  const maybeComputer = candidate as Partial<Record<keyof Computer, unknown>>;
  return (
    typeof maybeComputer.screenshot === 'function' &&
    typeof maybeComputer.click === 'function' &&
    typeof maybeComputer.doubleClick === 'function' &&
    typeof maybeComputer.drag === 'function' &&
    typeof maybeComputer.keypress === 'function' &&
    typeof maybeComputer.move === 'function' &&
    typeof maybeComputer.scroll === 'function' &&
    typeof maybeComputer.type === 'function' &&
    typeof maybeComputer.wait === 'function'
  );
}

/**
 * Exposes a computer to the model as a tool to be called
 *
 * @param Context The context of the tool
 * @param Result The result of the tool
 */
export type ComputerTool<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
> = {
  type: 'computer';
  /**
   * The name of the tool.
   */
  name: 'computer_use_preview' | (string & {});

  /**
   * The computer to use.
   */
  computer: ComputerConfig<Context, TComputer>;

  /**
   * Predicate determining whether this computer action requires approval.
   */
  needsApproval: ComputerApprovalFunction;

  /**
   * Optional handler invoked before execution when the model reports pending safety checks.
   * If omitted, the checks remain unacknowledged and execution continues with a warning.
   * Return false to reject the call, or true to acknowledge all checks.
   * Returning void allows execution without acknowledgment.
   */
  onSafetyCheck?: ComputerOnSafetyCheckFunction;

  /**
   * Optional callback that attaches SDK-only custom data to the emitted tool output item.
   */
  customDataExtractor?: ComputerToolCustomDataExtractor<Context, TComputer>;
};

/**
 * Exposes a computer to the agent as a tool to be called.
 *
 * @param options Additional configuration for the computer tool like specifying the location of your agent
 * @returns a computer tool definition
 */
export function computerTool<
  Context = UnknownContext,
  TComputer extends Computer = Computer,
>(options: {
  name?: string;
  computer: ComputerConfig<Context, TComputer>;
  needsApproval?: boolean | ComputerApprovalFunction;
  onSafetyCheck?: ComputerOnSafetyCheckFunction;
  customDataExtractor?: ComputerToolCustomDataExtractor<Context, TComputer>;
}): ComputerTool<Context, TComputer> {
  if (!options.computer) {
    throw new UserError(
      'computerTool requires a computer instance or an initializer function.',
    );
  }

  const needsApproval: ComputerApprovalFunction =
    typeof options.needsApproval === 'function'
      ? publicApprovalPolicy(options.needsApproval)
      : async () =>
          typeof options.needsApproval === 'boolean'
            ? options.needsApproval
            : false;

  const tool: ComputerTool<Context, TComputer> = {
    type: 'computer',
    name: options.name ?? 'computer_use_preview',
    computer: options.computer,
    needsApproval,
    onSafetyCheck: options.onSafetyCheck,
    customDataExtractor: options.customDataExtractor,
  };

  if (
    typeof options.computer === 'function' ||
    isComputerProvider(options.computer)
  ) {
    computerInitializerMap.set(
      tool as AnyComputerTool,
      options.computer as ComputerInitializer<Context, any>,
    );
  }

  return tool;
}

// A failed parallel startup can leave another provider inside initRun.
// Detach its cache immediately but wait for that callback before closing.
const startingComputers = new WeakMap<Computer, Set<Promise<void>>>();

/** @internal */
export function trackComputerStartup(computer: Computer, init: Promise<void>) {
  const pending = startingComputers.get(computer) ?? new Set<Promise<void>>();
  startingComputers.set(computer, pending);
  pending.add(init);
  const done = () => pending.delete(init);
  void init.then(done, done);
}

type ResolvedComputer<Context> = {
  owners: Set<string>;
  computer: Computer;
  dispose?: ComputerDispose<Context, Computer>;
};

type AnyComputerTool = ComputerTool<any, Computer>;

// Keeps per-tool cache of computer instances keyed by RunContext so each run gets its own instance.
const computerCache = new WeakMap<
  AnyComputerTool,
  WeakMap<RunContext<any>, ResolvedComputer<any>>
>();
// Tracks the initializer so we do not overwrite the callable on the tool when we memoize the resolved instance.
const computerInitializerMap = new WeakMap<
  AnyComputerTool,
  ComputerInitializer<any, any>
>();
// Allows cleanup routines to find all resolved computer instances for a given run context.
const computersByRunContext = new WeakMap<
  RunContext<any>,
  Map<AnyComputerTool, ResolvedComputer<any>>
>();

// Each lease belongs to one concrete receiver and one invocation. A
// replacement context can use the same saved call ID with a new device.
export type ComputerLease = {
  caller: RunContext<any>;
  release: () => Promise<void>;
  onRelease: Set<() => void>;
};
const computerLeases = new WeakMap<
  RunContext<any>,
  Map<string, ComputerLease>
>();

/** @internal */
export function pendingComputerCleanup(
  runContext: RunContext<any>,
  owner: string,
) {
  const leases =
    computerLeases.get(runContext) ?? new Map<string, ComputerLease>();
  const previous = leases.get(owner);
  if (previous) return previous;
  const devices = computersByRunContext.get(runContext);
  if (
    !devices ||
    !Array.from(devices.values()).some((device) => device.owners.has(owner))
  )
    return;
  const lease: ComputerLease = {
    caller: runContext,
    onRelease: new Set(),
    release: async () => {
      if (leases.get(owner) === lease) {
        await withIndependentInspection(runContext, () =>
          disposeResolvedComputers({ runContext, owner }),
        );
      }
    },
  };
  leases.set(owner, lease);
  computerLeases.set(runContext, leases);
  return lease;
}

function getComputerInitializer<Context>(
  tool: ComputerTool<Context, any>,
): ComputerInitializer<Context, any> | undefined {
  const initializer = computerInitializerMap.get(tool as AnyComputerTool);
  if (initializer) {
    return initializer as ComputerInitializer<Context, any>;
  }
  if (
    typeof tool.computer === 'function' ||
    isComputerProvider(tool.computer)
  ) {
    computerInitializerMap.set(tool as AnyComputerTool, tool.computer);
    return tool.computer as ComputerInitializer<Context, any>;
  }
  return undefined;
}

function trackResolvedComputer<Context>(
  tool: ComputerTool<Context, any>,
  runContext: RunContext<Context>,
  resolved: ResolvedComputer<Context>,
) {
  let resolvedByRun = computersByRunContext.get(runContext);
  if (!resolvedByRun) {
    resolvedByRun = new Map();
    computersByRunContext.set(runContext, resolvedByRun);
  }
  resolvedByRun.set(tool as AnyComputerTool, resolved);
}

/**
 * Returns a computer instance for the provided run context. Caches per run to avoid sharing across runs.
 * @internal
 */
export async function resolveComputer<
  Context,
  TComputer extends Computer = Computer,
>(args: {
  tool: ComputerTool<Context, TComputer>;
  runContext: RunContext<Context>;
  owner?: string;
  startup?: AbortSignal;
}): Promise<TComputer> {
  const { tool, runContext } = args;
  // Cache instances per RunContext so a single Computer is not shared across simultaneous runs.
  const toolKey = tool as AnyComputerTool;
  let perContext = computerCache.get(toolKey);
  if (!perContext) {
    perContext = new WeakMap();
    computerCache.set(toolKey, perContext);
  }

  const cached = perContext.get(runContext);
  if (cached) {
    if (args.owner) cached.owners.add(args.owner);
    trackResolvedComputer(tool, runContext, cached);
    return cached.computer as TComputer;
  }

  const initializerConfig = getComputerInitializer(tool);
  const lifecycle =
    initializerConfig && isComputerProvider(initializerConfig)
      ? initializerConfig
      : isComputerProvider(tool.computer)
        ? (tool.computer as ComputerProvider<Context, any>)
        : undefined;
  const initializer =
    typeof initializerConfig === 'function'
      ? initializerConfig
      : (lifecycle?.create ??
        (typeof tool.computer === 'function'
          ? (tool.computer as ComputerCreate<Context, TComputer>)
          : undefined));
  const disposer = lifecycle?.dispose;

  const computer =
    initializer && typeof initializer === 'function'
      ? await initializer({ runContext })
      : (tool.computer as Computer);

  if (!computer) {
    throw new UserError(
      'The computer tool did not provide a computer instance.',
    );
  }

  // Another run may have won the cache while create() was pending.
  // A late result belongs to this attempt alone. Never publish it over
  // a receiver that is already using a different device.
  const current = perContext.get(runContext);
  if (args.startup?.aborted || current) {
    if (current && !args.startup?.aborted && args.owner)
      current.owners.add(args.owner);
    if (current?.computer !== computer) {
      await disposer?.({ runContext, computer });
    }
    return (current?.computer ?? computer) as TComputer;
  }

  const resolved: ResolvedComputer<Context> = {
    owners: new Set(args.owner ? [args.owner] : []),
    computer,
    dispose: disposer,
  };
  perContext.set(runContext, resolved);
  trackResolvedComputer(tool, runContext, resolved);
  tool.computer = computer as ComputerConfig<Context, TComputer>;
  return computer as TComputer;
}

/**
 * Disposes any computer instances created for the provided run context.
 * @internal
 */
export async function disposeResolvedComputers<Context>({
  runContext,
  owner,
}: {
  runContext: RunContext<Context>;
  owner?: string;
}): Promise<void> {
  const resolvedByRun = computersByRunContext.get(runContext);
  if (!resolvedByRun) {
    return;
  }

  const leases = computerLeases.get(runContext);
  for (const [key, lease] of leases ?? []) {
    if (owner && key !== owner) continue;
    leases?.delete(key);
    for (const forget of lease.onRelease) forget();
    lease.onRelease.clear();
  }

  const disposers: Array<() => Promise<void>> = [];

  for (const [tool, resolved] of resolvedByRun.entries()) {
    if (owner && (!resolved.owners.delete(owner) || resolved.owners.size))
      continue;
    resolvedByRun.delete(tool);
    const perContext = computerCache.get(tool);
    perContext?.delete(runContext);

    const storedInitializer = getComputerInitializer(tool);
    if (storedInitializer) {
      tool.computer = storedInitializer;
    }

    if (resolved.dispose) {
      disposers.push(async () => {
        const dispose = () =>
          withIndependentInspection(runContext, async () =>
            resolved.dispose?.({ runContext, computer: resolved.computer }),
          );
        const pending = startingComputers.get(resolved.computer);
        if (pending?.size) {
          void Promise.allSettled(pending)
            .then(dispose)
            .catch((error) =>
              logToolActionWarning(
                logger,
                'Failed to dispose computer after startup:',
                error,
              ),
            );
        } else {
          await dispose();
        }
      });
    }
  }

  if (!resolvedByRun.size) computersByRunContext.delete(runContext);

  let conflict: unknown;
  for (const dispose of disposers) {
    try {
      await dispose();
    } catch (error) {
      if (isAmbiguousApprovalError(error)) {
        conflict ??= error;
        continue;
      }
      logToolActionWarning(
        logger,
        'Failed to dispose computer for run context:',
        error,
      );
    }
  }
  if (conflict) throw conflict;
}

type ShellToolBase = {
  type: 'shell';
  /**
   * Public name exposed to the model. Defaults to `shell`.
   */
  name: string;
  /**
   * Predicate determining whether this shell action requires approval.
   */
  needsApproval: ShellApprovalFunction;
  /**
   * Optional handler to auto-approve or reject when approval is required.
   * If provided, it will be invoked immediately when an approval is needed.
   */
  onApproval?: ShellOnApprovalFunction;
  /**
   * Responses API only. Controls which execution contexts can invoke the tool.
   */
  allowedCallers?: ToolAllowedCallers;
};

type LocalShellTool = ShellToolBase & {
  /**
   * Optional for backward compatibility with direct `ShellTool` literals.
   * When omitted, local mode is assumed.
   */
  environment?: ShellToolLocalEnvironment;
  /**
   * The shell implementation to execute commands in local mode.
   */
  shell: Shell;
};

type NormalizedLocalShellTool = Omit<LocalShellTool, 'environment'> & {
  environment: ShellToolLocalEnvironment;
};

type HostedShellTool = ShellToolBase & {
  environment: ShellToolHostedEnvironment;
  /**
   * Hosted environments do not accept local shell implementations.
   */
  shell?: never;
};

export type ShellTool = LocalShellTool | HostedShellTool;

type LocalShellToolOptions = {
  name?: string;
  environment?: ShellToolLocalEnvironment;
  shell: Shell;
  needsApproval?: boolean | ShellApprovalFunction;
  onApproval?: ShellOnApprovalFunction;
  allowedCallers?: ToolAllowedCallers;
};

type HostedShellToolOptions = {
  name?: string;
  environment: ShellToolHostedEnvironment;
  shell?: never;
  needsApproval?: never;
  onApproval?: never;
  allowedCallers?: ToolAllowedCallers;
};

function normalizeShellToolSkillReference(
  skill: ShellToolSkillReference,
): ShellToolSkillReference {
  if (!skill.skillId) {
    throw new UserError('shellTool skill_reference requires a skillId.');
  }

  return skill;
}

function normalizeShellToolInlineSkill(
  skill: ShellToolInlineSkill,
): ShellToolInlineSkill {
  const sourceCandidate = (skill as { source?: unknown }).source;
  if (!sourceCandidate || typeof sourceCandidate !== 'object') {
    throw new UserError('shellTool inline skill source is required.');
  }

  const source = sourceCandidate as ShellToolInlineSkillSource;
  if (source.mediaType !== 'application/zip') {
    throw new UserError(
      'shellTool inline skill source.mediaType must be application/zip.',
    );
  }

  return {
    type: 'inline',
    name: skill.name,
    description: skill.description,
    source: {
      type: 'base64',
      data: source.data,
      mediaType: source.mediaType,
    },
  };
}

function normalizeShellToolContainerSkill(
  skill: ShellToolContainerSkill,
): ShellToolContainerSkill {
  if (skill.type === 'skill_reference') {
    return normalizeShellToolSkillReference(skill);
  }

  return normalizeShellToolInlineSkill(skill);
}

function normalizeShellToolContainerNetworkPolicy(
  policy: ShellToolContainerNetworkPolicy | undefined,
): ShellToolContainerNetworkPolicy | undefined {
  if (!policy) {
    return undefined;
  }

  if (policy.type === 'disabled') {
    return policy;
  }

  return {
    type: 'allowlist',
    allowedDomains: policy.allowedDomains,
    domainSecrets: policy.domainSecrets,
  };
}

function normalizeShellToolEnvironment(
  environment: ShellToolEnvironment | undefined,
): ShellToolEnvironment {
  if (!environment || environment.type === 'local') {
    return environment ?? { type: 'local' };
  }

  if (environment.type === 'container_auto') {
    return {
      type: 'container_auto',
      fileIds: environment.fileIds,
      memoryLimit: environment.memoryLimit,
      networkPolicy: normalizeShellToolContainerNetworkPolicy(
        environment.networkPolicy,
      ),
      skills: environment.skills?.map(normalizeShellToolContainerSkill),
    };
  }

  const containerId = environment.containerId;
  if (!containerId) {
    throw new UserError(
      'shellTool with container_reference environment requires a containerId.',
    );
  }

  return {
    type: 'container_reference',
    containerId,
  };
}

export function shellTool(
  options: LocalShellToolOptions,
): NormalizedLocalShellTool;
export function shellTool(options: HostedShellToolOptions): HostedShellTool;
export function shellTool(
  options: LocalShellToolOptions | HostedShellToolOptions,
): NormalizedLocalShellTool | HostedShellTool {
  const environment = normalizeShellToolEnvironment(options.environment);
  const allowedCallers = normalizeToolAllowedCallers(
    options.allowedCallers,
    options.name ?? 'shell',
  );
  const needsApproval: ShellApprovalFunction =
    typeof options.needsApproval === 'function'
      ? publicApprovalPolicy(options.needsApproval)
      : async () =>
          typeof options.needsApproval === 'boolean'
            ? options.needsApproval
            : false;

  if (environment.type === 'local') {
    const localShell = options.shell;
    if (!localShell) {
      throw new UserError(
        'shellTool with local environment requires a shell implementation.',
      );
    }

    return {
      type: 'shell',
      name: options.name ?? 'shell',
      environment,
      shell: localShell,
      needsApproval,
      onApproval: options.onApproval,
      ...(allowedCallers ? { allowedCallers } : {}),
    };
  }

  if (typeof (options as { shell?: unknown }).shell !== 'undefined') {
    throw new UserError(
      'shellTool with hosted environment does not accept a shell implementation.',
    );
  }

  if (
    typeof (options as { needsApproval?: unknown }).needsApproval !==
      'undefined' ||
    typeof (options as { onApproval?: unknown }).onApproval !== 'undefined'
  ) {
    throw new UserError(
      'shellTool with hosted environment does not support needsApproval or onApproval.',
    );
  }

  return {
    type: 'shell',
    name: options.name ?? 'shell',
    environment,
    needsApproval,
    ...(allowedCallers ? { allowedCallers } : {}),
  };
}

export type ApplyPatchTool = {
  type: 'apply_patch';
  /**
   * Public name exposed to the model. Defaults to `apply_patch`.
   */
  name: string;
  /**
   * Diff applier invoked when the tool is called.
   */
  editor: Editor;
  /**
   * Predicate determining whether this apply_patch operation requires approval.
   */
  needsApproval: ApplyPatchApprovalFunction;
  /**
   * Optional handler to auto-approve or reject when approval is required.
   */
  onApproval?: ApplyPatchOnApprovalFunction;

  /**
   * Responses API only. Controls which execution contexts can invoke the tool.
   */
  allowedCallers?: ToolAllowedCallers;

  /**
   * Optional callback that attaches SDK-only custom data to the emitted tool output item.
   */
  customDataExtractor?: ApplyPatchToolCustomDataExtractor;
};

export function applyPatchTool(
  options: Partial<
    Omit<ApplyPatchTool, 'type' | 'editor' | 'needsApproval'>
  > & {
    editor: Editor;
    needsApproval?: boolean | ApplyPatchApprovalFunction;
    onApproval?: ApplyPatchOnApprovalFunction;
    customDataExtractor?: ApplyPatchToolCustomDataExtractor;
  },
): ApplyPatchTool {
  const name = options.name ?? 'apply_patch';
  const allowedCallers = normalizeToolAllowedCallers(
    options.allowedCallers,
    name,
  );
  const needsApproval: ApplyPatchApprovalFunction =
    typeof options.needsApproval === 'function'
      ? publicApprovalPolicy(options.needsApproval)
      : async () =>
          typeof options.needsApproval === 'boolean'
            ? options.needsApproval
            : false;

  return {
    type: 'apply_patch',
    name,
    editor: options.editor,
    needsApproval,
    onApproval: options.onApproval,
    ...(allowedCallers ? { allowedCallers } : {}),
    customDataExtractor: options.customDataExtractor,
  };
}

export type HostedMCPApprovalFunction<Context = UnknownContext> = (
  context: RunContext<Context>,
  data: RunToolApprovalItem,
) => Promise<{ approve: boolean; reason?: string }>;

/**
 * A hosted MCP tool that lets the model call a remote MCP server directly
 * without a round trip back to your code.
 */
export type HostedMCPTool<Context = UnknownContext> = HostedTool & {
  name: 'hosted_mcp';
  providerData: ProviderData.HostedMCPTool<Context>;
};

/**
 * Creates a hosted MCP tool definition.
 *
 * @param options - Configuration for the hosted MCP tool, including server connection details
 * and approval requirements.
 */
export function hostedMcpTool<Context = UnknownContext>(
  options: {
    allowedTools?: string[] | { toolNames?: string[] };
    allowedCallers?: ToolAllowedCallers;
    deferLoading?: boolean;
    serverDescription?: string;
  } &
    // MCP server
    (
      | {
          serverLabel: string;
          serverUrl?: string;
          authorization?: string;
          headers?: Record<string, string>;
        }
      // OpenAI Connector
      | {
          serverLabel: string;
          connectorId: string;
          authorization?: string;
          headers?: Record<string, string>;
        }
    ) &
    (
      | { requireApproval?: never }
      | { requireApproval: 'never' }
      | {
          requireApproval:
            | 'always'
            | {
                never?: { toolNames?: string[]; readOnly?: boolean };
                always?: { toolNames?: string[]; readOnly?: boolean };
              };
          onApproval?: HostedMCPApprovalFunction<Context>;
        }
    ),
): HostedMCPTool<Context> {
  const allowedCallers = normalizeToolAllowedCallers(
    options.allowedCallers,
    options.serverLabel,
  );
  const providerAllowedCallers = allowedCallers
    ? [...allowedCallers]
    : undefined;
  if ('serverUrl' in options) {
    // the MCP servers compatible with the specification
    const providerData: ProviderData.HostedMCPTool<Context> =
      typeof options.requireApproval === 'undefined' ||
      options.requireApproval === 'never'
        ? {
            type: 'mcp',
            server_label: options.serverLabel,
            server_url: options.serverUrl,
            authorization: options.authorization,
            require_approval: 'never',
            allowed_tools: toMcpAllowedToolsFilter(options.allowedTools),
            allowed_callers: providerAllowedCallers,
            defer_loading: options.deferLoading,
            headers: options.headers,
            server_description: options.serverDescription,
          }
        : {
            type: 'mcp',
            server_label: options.serverLabel,
            server_url: options.serverUrl,
            authorization: options.authorization,
            allowed_tools: toMcpAllowedToolsFilter(options.allowedTools),
            allowed_callers: providerAllowedCallers,
            defer_loading: options.deferLoading,
            headers: options.headers,
            require_approval: buildRequireApproval(options.requireApproval),
            on_approval: options.onApproval,
            server_description: options.serverDescription,
          };
    return {
      type: 'hosted_tool',
      name: 'hosted_mcp',
      providerData,
    };
  } else if ('connectorId' in options) {
    // OpenAI's connectors
    const providerData: ProviderData.HostedMCPTool<Context> =
      typeof options.requireApproval === 'undefined' ||
      options.requireApproval === 'never'
        ? {
            type: 'mcp',
            server_label: options.serverLabel,
            connector_id: options.connectorId,
            authorization: options.authorization,
            require_approval: 'never',
            allowed_tools: toMcpAllowedToolsFilter(options.allowedTools),
            allowed_callers: providerAllowedCallers,
            defer_loading: options.deferLoading,
            headers: options.headers,
            server_description: options.serverDescription,
          }
        : {
            type: 'mcp',
            server_label: options.serverLabel,
            connector_id: options.connectorId,
            authorization: options.authorization,
            allowed_tools: toMcpAllowedToolsFilter(options.allowedTools),
            allowed_callers: providerAllowedCallers,
            defer_loading: options.deferLoading,
            headers: options.headers,
            require_approval: buildRequireApproval(options.requireApproval),
            on_approval: options.onApproval,
            server_description: options.serverDescription,
          };
    return {
      type: 'hosted_tool',
      name: 'hosted_mcp',
      providerData,
    };
  } else {
    // the MCP servers compatible with the specification
    const providerData: ProviderData.HostedMCPTool<Context> =
      typeof options.requireApproval === 'undefined' ||
      options.requireApproval === 'never'
        ? {
            type: 'mcp',
            server_label: options.serverLabel,
            require_approval: 'never',
            allowed_tools: toMcpAllowedToolsFilter(options.allowedTools),
            allowed_callers: providerAllowedCallers,
            defer_loading: options.deferLoading,
            server_description: options.serverDescription,
          }
        : {
            type: 'mcp',
            server_label: options.serverLabel,
            allowed_tools: toMcpAllowedToolsFilter(options.allowedTools),
            allowed_callers: providerAllowedCallers,
            defer_loading: options.deferLoading,
            require_approval: buildRequireApproval(options.requireApproval),
            on_approval: options.onApproval,
            server_description: options.serverDescription,
          };
    return {
      type: 'hosted_tool',
      name: 'hosted_mcp',
      providerData,
    };
  }
}

/**
 * A built-in hosted tool that will be executed directly by the model during the request and won't result in local code executions.
 * Examples of these are `web_search_call` or `file_search_call`.
 *
 * @param Context The context of the tool
 * @param Result The result of the tool
 */
export type HostedTool = {
  type: 'hosted_tool';
  /**
   * A unique name for the tool.
   */
  name: string;
  /**
   * Additional configuration data that gets passed to the tool
   */
  providerData?: Record<string, any>;
};

export type ClientToolSearchLoadDefaultFunction<Context = UnknownContext> = (
  paths: string[],
) => Tool<Context>[];

export type ClientToolSearchExecutorArgs<Context = UnknownContext> = {
  agent: Agent<Context, any>;
  availableTools: Tool<Context>[];
  loadDefault: ClientToolSearchLoadDefaultFunction<Context>;
  runContext: RunContext<Context>;
  toolCall: protocol.ToolSearchCallItem;
};

export type ClientToolSearchExecutorResult<Context = UnknownContext> =
  Tool<Context> | Tool<Context>[] | null | undefined;

export type ClientToolSearchExecutor<Context = UnknownContext> = (
  args: ClientToolSearchExecutorArgs<Context>,
) =>
  | ClientToolSearchExecutorResult<Context>
  | Promise<ClientToolSearchExecutorResult<Context>>;

export const CLIENT_TOOL_SEARCH_EXECUTOR = Symbol('clientToolSearchExecutor');

type HostedToolWithClientToolSearchExecutor<Context = UnknownContext> =
  HostedTool & {
    [CLIENT_TOOL_SEARCH_EXECUTOR]?: ClientToolSearchExecutor<Context>;
  };

export function attachClientToolSearchExecutor<Context = UnknownContext>(
  tool: HostedTool,
  executor: ClientToolSearchExecutor<Context>,
): HostedTool {
  Object.defineProperty(tool, CLIENT_TOOL_SEARCH_EXECUTOR, {
    value: executor,
    enumerable: false,
    configurable: true,
  });
  return tool;
}

export function getClientToolSearchExecutor<Context = UnknownContext>(
  tool: Tool<Context>,
): ClientToolSearchExecutor<Context> | undefined {
  if (tool.type !== 'hosted_tool') {
    return undefined;
  }

  return (tool as HostedToolWithClientToolSearchExecutor<Context>)[
    CLIENT_TOOL_SEARCH_EXECUTOR
  ];
}

export function getToolSearchRuntimeToolKey<Context = UnknownContext>(
  tool: Tool<Context>,
): string | undefined {
  if (tool.type === 'function') {
    return getFunctionToolQualifiedName(tool) ?? tool.name;
  }

  if (
    tool.type === 'hosted_tool' &&
    tool.providerData?.type === 'mcp' &&
    typeof tool.providerData.server_label === 'string' &&
    tool.providerData.server_label.length > 0
  ) {
    return `mcp:${tool.providerData.server_label}`;
  }

  return undefined;
}

/** @internal */
export function getToolSearchRuntimeRoutingKey<Context = UnknownContext>(
  tool: Tool<Context>,
): string | undefined {
  if (tool.type === 'function') {
    return getFunctionToolLookupKeyForTool(tool);
  }
  return getToolSearchRuntimeToolKey(tool);
}

/**
 * A tool that can be called by the model.
 * @template Context The context passed to the tool
 */
export type Tool<Context = unknown> =
  | FunctionTool<Context, any, any>
  | ComputerTool<Context, any>
  | ShellTool
  | ApplyPatchTool
  | HostedTool;

/**
 * The result of invoking a function tool. Either the actual output of the execution or a tool
 * approval request.
 *
 * These get passed for example to the `toolUseBehavior` option of the `Agent` constructor.
 */
export type FunctionToolResult<
  Context = UnknownContext,
  TParameters extends ToolInputParameters = any,
  Result = any,
> =
  | {
      type: 'function_output';
      /**
       * The tool that was called.
       */
      tool: FunctionTool<Context, TParameters, Result>;
      /**
       * The output of the tool call. This can be a string or a stringifable item.
       */
      output: string | unknown;
      /**
       * The run item representing the tool call output.
       */
      runItem: RunToolCallOutputItem;
      /**
       * The result returned when the tool execution runs another agent. Populated when the
       * invocation originated from {@link Agent.asTool} and the nested agent completed a run.
       */
      agentRunResult?: RunResult<Context, Agent<Context, any>>;
      /**
       * Any interruptions collected while the nested agent executed. These are surfaced to allow
       * callers to pause and resume workflows that require approvals.
       */
      interruptions?: RunToolApprovalItem[];
    }
  | {
      /**
       * Indicates that the tool requires approval before it can be called.
       */
      type: 'function_approval';
      /**
       * The tool that is requiring to be approved.
       */
      tool: FunctionTool<Context, TParameters, Result>;
      /**
       * The item representing the tool call that is requiring approval.
       */
      runItem: RunToolApprovalItem;
    }
  | {
      /**
       * Indicates that the tool requires approval before it can be called.
       */
      type: 'hosted_mcp_tool_approval';
      /**
       * The tool that is requiring to be approved.
       */
      tool: HostedMCPTool<Context>;
      /**
       * The item representing the tool call that is requiring approval.
       */
      runItem: RunToolApprovalItem;
    };

/**
 * The parameters of a tool.
 *
 * This can be a supported Standard Schema, a Zod schema, a JSON schema or undefined.
 *
 * If a supported Standard Schema or Zod schema is provided, the arguments to the tool will
 * automatically be parsed and validated against the schema.
 *
 * If a JSON schema is provided, the arguments to the tool will be passed as is.
 *
 * If undefined is provided, the arguments to the tool will be passed as a string.
 */
export type ToolInputParameters =
  | undefined
  | ZodObjectLike
  | StandardSchemaWithJSON<any, any>
  | JsonObjectSchema<any>;

/**
 * The parameters of a tool that has strict mode enabled.
 *
 * This can be a supported Standard Schema, a Zod schema, a JSON schema or undefined.
 *
 * If a supported Standard Schema or Zod schema is provided, the arguments to the tool will
 * automatically be parsed and validated against the schema.
 *
 * If a JSON schema is provided, the arguments to the tool will be parsed as JSON but not validated.
 *
 * If undefined is provided, the arguments to the tool will be passed as a string.
 */
export type ToolInputParametersStrict =
  | undefined
  | ZodObjectLike
  | StandardSchemaWithJSON<any, any>
  | JsonObjectSchemaStrict<any>;

/**
 * The parameters of a tool that has strict mode disabled.
 *
 * If a JSON schema is provided, the arguments to the tool will be parsed as JSON but not validated.
 *
 * Zod schemas are not supported without strict: true.
 */
export type ToolInputParametersNonStrict =
  undefined | JsonObjectSchemaNonStrict<any>;

/**
 * A schema describing the JSON object encoded in a function tool output.
 *
 * Zod schemas are converted to JSON Schema when the tool is created. Plain
 * JSON Schema objects are passed through unchanged.
 */
export type ToolOutputSchema = ZodObjectLike | JsonObjectSchema<any>;

type ToolExecuteResult<
  TOutputSchema extends ToolOutputSchema | undefined,
  Result,
> = TOutputSchema extends ZodObjectLike
  ? ZodInfer<TOutputSchema>
  : TOutputSchema extends JsonObjectSchema<any>
    ? unknown
    : Result;

type ToolFallbackResult<TOutputSchema extends ToolOutputSchema | undefined> =
  TOutputSchema extends undefined
    ? string
    : ToolExecuteResult<TOutputSchema, unknown>;

/**
 * The arguments to a tool.
 *
 * The type of the arguments are derived from the parameters passed to the tool definition.
 *
 * If the parameters are passed as a JSON schema the type is `unknown`. For Standard Schema and
 * Zod schemas it will match the inferred validation output type. Otherwise the type is `string`.
 */
export type ToolExecuteArgument<TParameters extends ToolInputParameters> =
  TParameters extends StandardSchemaWithJSON<any, any>
    ? StandardSchemaOutput<TParameters>
    : TParameters extends ZodObjectLike
      ? ZodInfer<TParameters>
      : TParameters extends JsonObjectSchema<any>
        ? unknown
        : string;

/**
 * The function to invoke when the tool is called.
 *
 * @param input The arguments to the tool (see ToolExecuteArgument)
 * @param context An instance of the current RunContext
 */
type ToolExecuteFunction<
  TParameters extends ToolInputParameters,
  Context = UnknownContext,
  Result = unknown,
> = (
  input: ToolExecuteArgument<TParameters>,
  context?: RunContext<Context>,
  details?: ToolCallDetails,
) => Promise<Result> | Result;

/**
 * The function to invoke when an error or model-visible pre-execution rejection
 * occurs. This can provide additional context or a fallback value.
 *
 * @param context An instance of the current RunContext
 * @param error The error that occurred
 */
type ToolErrorFunction<Context = UnknownContext, Result = string> = (
  context: RunContext<Context>,
  error: Error | unknown,
  details?: ToolCallDetails,
) => Promise<Result> | Result;

type ToolTimeoutOptions<
  Context,
  TOutputSchema extends ToolOutputSchema | undefined,
> = [TOutputSchema] extends [undefined]
  ? {
      /** Optional timeout in milliseconds for each tool call. */
      timeoutMs?: number;
      /** Determines whether a timeout becomes a result or an exception. */
      timeoutBehavior?: FunctionToolTimeoutBehavior;
      /** Optional formatter for model-visible timeout results. */
      timeoutErrorFunction?: ToolTimeoutErrorFunction<Context, string>;
    }
  : | {
        /** Optional timeout in milliseconds for each tool call. */
        timeoutMs?: number;
        /** Structured tools raise timeout exceptions by default. */
        timeoutBehavior?: 'raise_exception';
        timeoutErrorFunction?: never;
      }
    | {
        /** Optional timeout in milliseconds for each tool call. */
        timeoutMs?: number;
        /** Return a schema-compatible timeout result. */
        timeoutBehavior: 'error_as_result';
        /** Required formatter for schema-compatible timeout results. */
        timeoutErrorFunction: ToolTimeoutErrorFunction<
          Context,
          ToolFallbackResult<TOutputSchema>
        >;
      };

const FUNCTION_TOOL_TIMEOUT_BEHAVIORS = [
  'error_as_result',
  'raise_exception',
] as const satisfies ReadonlyArray<FunctionToolTimeoutBehavior>;
// A runner and an ordinary function tool may use different module formats.
// Share the invocation boundary so the factory does not time out or
// establish an independent approval reader twice.
const FUNCTION_TOOL_TIMEOUT_ALREADY_ENFORCED = Symbol.for(
  '@openai/agents-core/functionToolTimeoutAlreadyEnforced',
);

type ToolGuardrailOptions<Context = UnknownContext> = {
  /**
   * Guardrails that validate or block tool invocation before it runs.
   */
  inputGuardrails?:
    | ToolInputGuardrailDefinition<Context>[]
    | {
        name: string;
        run: ToolInputGuardrailFunction<Context>;
      }[];
  /**
   * Guardrails that validate or alter tool output after it runs.
   */
  outputGuardrails?:
    | ToolOutputGuardrailDefinition<Context>[]
    | {
        name: string;
        run: ToolOutputGuardrailFunction<Context>;
      }[];
};

/**
 * The default function to invoke when an error occurs while running the tool.
 *
 * Returns a fixed message without inspecting the exception. Provide a custom
 * `errorFunction` to return application-approved details to the model.
 */
function defaultToolErrorFunction() {
  return 'An error occurred while running the tool.';
}

function defaultFunctionToolTimeoutErrorMessage(args: {
  toolName: string;
  timeoutMs: number;
}): string {
  return `Tool '${args.toolName}' timed out after ${args.timeoutMs}ms.`;
}

const MAX_FUNCTION_TOOL_TIMEOUT_MS = 2_147_483_647;

/**
 * The options for a tool that has strict mode enabled.
 *
 * @param TParameters The parameters of the tool
 * @param Context The context of the tool
 */
type StrictToolOptionsBase<
  TParameters extends ToolInputParametersStrict,
  Context = UnknownContext,
  TOutputSchema extends ToolOutputSchema | undefined = undefined,
> = {
  /**
   * The name of the tool. Must be unique within the agent.
   */
  name?: string;

  /**
   * The description of the tool. This is used to help the model understand when to use the tool.
   */
  description: string;

  /**
   * A supported Standard Schema, Zod schema, or JSON schema describing the parameters of the tool.
   * Standard Schema and Zod parameters are automatically parsed and validated synchronously.
   */
  parameters: TParameters;

  /**
   * Whether the tool is strict. If true, the model must try to strictly follow the schema (might result in slower response times).
   */
  strict?: true;

  /**
   * Responses API only. Hides a top-level function tool definition until tool search loads it.
   */
  deferLoading?: boolean;

  /**
   * Additional provider-specific metadata forwarded with the function tool definition.
   */
  providerData?: Record<string, any>;

  /**
   * Responses API only. Controls which execution contexts can invoke the tool.
   */
  allowedCallers?: ToolAllowedCallers;

  /**
   * Responses API only. Describes the JSON object encoded in string outputs.
   * Zod object schemas are converted to JSON Schema and constrain the return
   * type of `execute` to the inferred Zod output type. They also validate the
   * result at runtime.
   */
  outputSchema?: TOutputSchema;

  /**
   * The function to invoke when the tool is called.
   */
  execute: ToolExecuteFunction<
    TParameters,
    Context,
    ToolExecuteResult<TOutputSchema, unknown>
  >;

  /**
   * The function to invoke when an error or model-visible pre-execution
   * rejection occurs. Tools with an output schema rethrow by default so they
   * cannot emit an unstructured error string. Provide this callback to return
   * a schema-compatible fallback. Without an output schema, the default returns
   * a fixed generic error message. For failures handled during tool invocation,
   * provide this callback for application-approved details, or set it to `null`
   * to propagate the error. Without an output schema, `Runner` handles malformed
   * JSON before invoking the tool and returns fixed feedback without calling this
   * callback, even when it is `null`.
   */
  errorFunction?: ToolErrorFunction<
    Context,
    ToolFallbackResult<TOutputSchema>
  > | null;

  /**
   * Whether the tool needs human approval before it can be called. If this is true, the run will result in an `interruption` that the
   * program has to resolve by approving or rejecting the tool call.
   */
  needsApproval?: boolean | ToolApprovalFunction<TParameters>;

  /**
   * Determines whether the tool should be exposed to the model for the current run.
   */
  isEnabled?: ToolEnabledOption<Context>;

  /**
   * Optional callback that attaches SDK-only custom data to the emitted tool output item.
   */
  customDataExtractor?: FunctionToolCustomDataExtractor<
    Context,
    TParameters,
    ToolExecuteResult<TOutputSchema, unknown>
  >;
};

type StrictToolOptions<
  TParameters extends ToolInputParametersStrict,
  Context = UnknownContext,
  TOutputSchema extends ToolOutputSchema | undefined = undefined,
> = StrictToolOptionsBase<TParameters, Context, TOutputSchema> &
  ToolGuardrailOptions<Context> &
  ToolTimeoutOptions<Context, TOutputSchema>;

/**
 * The options for a tool that has strict mode disabled.
 *
 * @param TParameters The parameters of the tool
 * @param Context The context of the tool
 */
type NonStrictToolOptionsBase<
  TParameters extends ToolInputParametersNonStrict,
  Context = UnknownContext,
  TOutputSchema extends ToolOutputSchema | undefined = undefined,
> = {
  /**
   * The name of the tool. Must be unique within the agent.
   */
  name?: string;

  /**
   * The description of the tool. This is used to help the model understand when to use the tool.
   */
  description: string;

  /**
   * A JSON schema of the tool. To use a Zod schema, you need to use a `strict` schema.
   */
  parameters: TParameters;

  /**
   * Whether the tool is strict  If true, the model must try to strictly follow the schema (might result in slower response times).
   */
  strict: false;

  /**
   * Responses API only. Hides a top-level function tool definition until tool search loads it.
   */
  deferLoading?: boolean;

  /**
   * Additional provider-specific metadata forwarded with the function tool definition.
   */
  providerData?: Record<string, any>;

  /**
   * Responses API only. Controls which execution contexts can invoke the tool.
   */
  allowedCallers?: ToolAllowedCallers;

  /**
   * Responses API only. Describes the JSON object encoded in string outputs.
   * Zod object schemas are converted to JSON Schema and constrain the return
   * type of `execute` to the inferred Zod output type. They also validate the
   * result at runtime.
   */
  outputSchema?: TOutputSchema;

  /**
   * The function to invoke when the tool is called.
   */
  execute: ToolExecuteFunction<
    TParameters,
    Context,
    ToolExecuteResult<TOutputSchema, unknown>
  >;

  /**
   * The function to invoke when an error or model-visible pre-execution
   * rejection occurs. Tools with an output schema rethrow by default so they
   * cannot emit an unstructured error string. Provide this callback to return
   * a schema-compatible fallback. Without an output schema, the default returns
   * a fixed generic error message. For failures handled during tool invocation,
   * provide this callback for application-approved details, or set it to `null`
   * to propagate the error. Without an output schema, `Runner` handles malformed
   * JSON before invoking the tool and returns fixed feedback without calling this
   * callback, even when it is `null`.
   */
  errorFunction?: ToolErrorFunction<
    Context,
    ToolFallbackResult<TOutputSchema>
  > | null;

  /**
   * Whether the tool needs human approval before it can be called. If this is true, the run will result in an `interruption` that the
   * program has to resolve by approving or rejecting the tool call.
   */
  needsApproval?: boolean | ToolApprovalFunction<TParameters>;

  /**
   * Determines whether the tool should be exposed to the model for the current run.
   */
  isEnabled?: ToolEnabledOption<Context>;

  /**
   * Optional callback that attaches SDK-only custom data to the emitted tool output item.
   */
  customDataExtractor?: FunctionToolCustomDataExtractor<
    Context,
    TParameters,
    ToolExecuteResult<TOutputSchema, unknown>
  >;
};

type NonStrictToolOptions<
  TParameters extends ToolInputParametersNonStrict,
  Context = UnknownContext,
  TOutputSchema extends ToolOutputSchema | undefined = undefined,
> = NonStrictToolOptionsBase<TParameters, Context, TOutputSchema> &
  ToolGuardrailOptions<Context> &
  ToolTimeoutOptions<Context, TOutputSchema>;

/**
 * The options for a tool.
 *
 * @param TParameters The parameters of the tool
 * @param Context The context of the tool
 */
export type ToolOptions<
  TParameters extends ToolInputParameters,
  Context = UnknownContext,
  TOutputSchema extends ToolOutputSchema | undefined = undefined,
> =
  | StrictToolOptions<
      Extract<TParameters, ToolInputParametersStrict>,
      Context,
      TOutputSchema
    >
  | NonStrictToolOptions<
      Extract<TParameters, ToolInputParametersNonStrict>,
      Context,
      TOutputSchema
    >;

export type ToolOptionsWithGuardrails<
  TParameters extends ToolInputParameters,
  Context = UnknownContext,
  TOutputSchema extends ToolOutputSchema | undefined = undefined,
> = ToolOptions<TParameters, Context, TOutputSchema>;

type NamespacedFunctionTool<
  Context = UnknownContext,
  TParameters extends ToolInputParameters = ToolInputParameters,
  Result = unknown,
> = FunctionTool<Context, TParameters, Result> & {
  [FUNCTION_TOOL_NAMESPACE]?: string;
  [FUNCTION_TOOL_NAMESPACE_DESCRIPTION]?: string;
};

type AnyFunctionTool = FunctionTool<any, any, any>;

type FunctionToolInvocationArgs<
  Context = UnknownContext,
  TParameters extends ToolInputParameters = ToolInputParameters,
  Result = unknown,
> = {
  tool: FunctionTool<Context, TParameters, Result>;
  runContext: RunContext<Context>;
  input: string;
  details?: ToolCallDetails;
};

type FunctionToolInvokeFunction<Context = UnknownContext, Result = unknown> = (
  runContext: RunContext<Context>,
  input: string,
  details?: ToolCallDetails,
) => Promise<string | Result>;
type ToolCallDetailsWithTimeoutFlag = ToolCallDetails & {
  [FUNCTION_TOOL_TIMEOUT_ALREADY_ENFORCED]?: true;
};

function cloneObjectWithDescriptorsAndOverrides<
  TBase extends object,
  TOverrides extends object,
>(value: TBase, overrides: TOverrides): TBase & TOverrides {
  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
    PropertyKey,
    PropertyDescriptor
  >;
  for (const key of Reflect.ownKeys(overrides)) {
    delete descriptors[key];
  }
  const clone = Object.create(
    Object.getPrototypeOf(value),
    descriptors,
  ) as TBase & TOverrides;
  return Object.assign(clone, overrides);
}

function normalizeFunctionToolTimeoutConfig<
  Context = UnknownContext,
  Result = string,
>(args: {
  toolName: string;
  timeoutMs?: number;
  timeoutBehavior?: FunctionToolTimeoutBehavior;
  timeoutErrorFunction?: ToolTimeoutErrorFunction<Context, Result>;
}): {
  timeoutMs?: number;
  timeoutBehavior: FunctionToolTimeoutBehavior;
  timeoutErrorFunction?: ToolTimeoutErrorFunction<Context, Result>;
} {
  const { toolName, timeoutMs, timeoutBehavior, timeoutErrorFunction } = args;

  if (typeof timeoutMs !== 'undefined') {
    if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs)) {
      throw new UserError(
        `Function tool '${toolName}' timeoutMs must be a finite number in milliseconds.`,
      );
    }
    if (!Number.isFinite(timeoutMs)) {
      throw new UserError(
        `Function tool '${toolName}' timeoutMs must be finite.`,
      );
    }
    if (timeoutMs <= 0) {
      throw new UserError(
        `Function tool '${toolName}' timeoutMs must be greater than 0.`,
      );
    }
    if (timeoutMs > MAX_FUNCTION_TOOL_TIMEOUT_MS) {
      throw new UserError(
        `Function tool '${toolName}' timeoutMs must be less than or equal to ${MAX_FUNCTION_TOOL_TIMEOUT_MS}.`,
      );
    }
  }

  const resolvedBehavior = timeoutBehavior ?? 'error_as_result';
  if (!FUNCTION_TOOL_TIMEOUT_BEHAVIORS.includes(resolvedBehavior)) {
    throw new UserError(
      `Function tool '${toolName}' timeoutBehavior must be one of: ${FUNCTION_TOOL_TIMEOUT_BEHAVIORS.join(', ')}.`,
    );
  }

  if (
    typeof timeoutErrorFunction !== 'undefined' &&
    typeof timeoutErrorFunction !== 'function'
  ) {
    throw new UserError(
      `Function tool '${toolName}' timeoutErrorFunction must be a function when provided.`,
    );
  }

  return {
    timeoutMs,
    timeoutBehavior: resolvedBehavior,
    timeoutErrorFunction,
  };
}

async function invokeFunctionToolWithTimeout<
  Context = UnknownContext,
  Result = unknown,
>(args: {
  toolName: string;
  invoke: FunctionToolInvokeFunction<Context, Result>;
  runContext: RunContext<Context>;
  input: string;
  details?: ToolCallDetails;
  timeoutMs?: number;
  timeoutBehavior?: FunctionToolTimeoutBehavior;
  timeoutErrorFunction?: ToolTimeoutErrorFunction<Context, Result>;
}): Promise<string | Result> {
  const {
    toolName,
    invoke,
    runContext,
    input,
    details,
    timeoutMs: configuredTimeoutMs,
    timeoutBehavior: configuredTimeoutBehavior,
    timeoutErrorFunction: configuredTimeoutErrorFunction,
  } = args;
  const { timeoutMs, timeoutBehavior, timeoutErrorFunction } =
    normalizeFunctionToolTimeoutConfig({
      toolName,
      timeoutMs: configuredTimeoutMs,
      timeoutBehavior: configuredTimeoutBehavior,
      timeoutErrorFunction: configuredTimeoutErrorFunction,
    });

  if (typeof timeoutMs === 'undefined') {
    return invoke(runContext, input, details);
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timeoutTriggered = false;
  const timeoutController = new AbortController();
  const { signal: invocationSignal, cleanup: cleanupAbortSignals } =
    combineAbortSignals(details?.signal, timeoutController.signal);
  const invokeDetails: ToolCallDetails | undefined = invocationSignal
    ? details
      ? cloneObjectWithDescriptorsAndOverrides(details, {
          signal: invocationSignal,
        })
      : { signal: invocationSignal }
    : details;
  copyFunctionToolPreparedInput(details, invokeDetails);
  const timeoutError = new ToolTimeoutError({
    toolName,
    timeoutMs,
  });

  let invocationPromise: Promise<string | Result> | undefined;
  try {
    invocationPromise = Promise.resolve(
      invoke(runContext, input, invokeDetails),
    );
    return await Promise.race([
      invocationPromise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          timeoutTriggered = true;
          // A timeout ends the wait for the tool, not the handler itself.
          // Keep its receiver independent until asynchronous cleanup settles.
          const pending = invocationPromise;
          if (pending && typeof runContext?._withRunInspection === 'function') {
            void runContext
              ._applicationContext()
              ._withRunInspection(() => pending)
              .catch(() => undefined);
          }
          reject(timeoutError);
          timeoutController.abort(timeoutError);
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    const isTimeoutError =
      error === timeoutError ||
      (timeoutTriggered && timeoutController.signal.reason === timeoutError);
    if (!isTimeoutError) {
      throw error;
    }

    const siblingCancellationSignal = details?.signal;
    if (
      siblingCancellationSignal &&
      isSiblingCancellationSignal(siblingCancellationSignal)
    ) {
      throw siblingCancellationSignal.reason;
    }

    if (timeoutBehavior === 'raise_exception') {
      throw timeoutError;
    }

    if (timeoutErrorFunction) {
      try {
        return await timeoutErrorFunction(runContext, timeoutError, details);
      } catch (error) {
        const invalidOutputFailure = getInvalidToolOutputFailure(error);
        if (invalidOutputFailure) {
          details?.[FUNCTION_TOOL_INVALID_OUTPUT_FAILURE_CALLBACK]?.(
            invalidOutputFailure,
          );
          if (refreshInvalidToolOutputFailure(invalidOutputFailure)) {
            throw invalidOutputFailure.error;
          }
        }
        throw error;
      }
    }

    return defaultFunctionToolTimeoutErrorMessage({
      toolName,
      timeoutMs,
    });
  } finally {
    if (typeof timeoutId !== 'undefined') {
      clearTimeout(timeoutId);
    }
    cleanupAbortSignals();
  }
}

/**
 * Validate a function tool output when the tool was created with a runtime
 * output schema.
 */
export function validateFunctionToolOutput<
  Context = UnknownContext,
  TParameters extends ToolInputParameters = ToolInputParameters,
  Result = unknown,
>(args: {
  tool: FunctionTool<Context, TParameters, Result>;
  output: unknown;
  runContext: RunContext<Context>;
  details?: ToolCallDetails;
}): unknown {
  const validator = args.tool[FUNCTION_TOOL_OUTPUT_VALIDATOR];
  if (!validator) {
    return args.output;
  }
  return validator(args.output, args.runContext, args.details);
}

/**
 * Invoke a function tool while enforcing optional per-tool timeout settings.
 */
export async function invokeFunctionTool<
  Context = UnknownContext,
  TParameters extends ToolInputParameters = ToolInputParameters,
  Result = unknown,
>(
  args: FunctionToolInvocationArgs<Context, TParameters, Result>,
): Promise<string | Result> {
  const work = () => invokeRunnerFunctionTool(args);
  return typeof args.runContext?._withRunInspection === 'function'
    ? args.runContext._withRunInspection(work)
    : work();
}

// The runner has already installed its per-call inspection. A direct
// invocation above must instead run as an independent reader.
/** @internal */
export async function invokeRunnerFunctionTool<
  Context = UnknownContext,
  TParameters extends ToolInputParameters = ToolInputParameters,
  Result = unknown,
>(
  args: FunctionToolInvocationArgs<Context, TParameters, Result>,
): Promise<string | Result> {
  const { tool, runContext, input, details } = args;
  const invokeWithTimeoutFlag: FunctionToolInvokeFunction<Context, Result> = (
    invocationRunContext,
    invocationInput,
    invocationDetails,
  ) => {
    const detailsWithFlag: ToolCallDetailsWithTimeoutFlag | undefined =
      typeof invocationDetails === 'undefined'
        ? undefined
        : cloneObjectWithDescriptorsAndOverrides(invocationDetails, {
            [FUNCTION_TOOL_TIMEOUT_ALREADY_ENFORCED]: true as const,
          });
    copyFunctionToolPreparedInput(invocationDetails, detailsWithFlag);

    return tool.invoke(invocationRunContext, invocationInput, detailsWithFlag);
  };

  return invokeFunctionToolWithTimeout<Context, Result>({
    toolName: tool.name,
    invoke: invokeWithTimeoutFlag,
    runContext,
    input,
    details,
    timeoutMs: tool.timeoutMs,
    timeoutBehavior: tool.timeoutBehavior,
    timeoutErrorFunction: tool.timeoutErrorFunction,
  });
}

/**
 * Exposes a function to the agent as a tool to be called
 *
 * @param options The options for the tool
 * @returns A new tool
 */
export function tool<
  TParameters extends ToolInputParameters = undefined,
  Context = UnknownContext,
  Result = string,
  TOutputSchema extends ToolOutputSchema | undefined = undefined,
>(
  options: ToolOptions<TParameters, Context, TOutputSchema>,
): FunctionTool<
  Context,
  TParameters,
  ToolExecuteResult<TOutputSchema, Result>
> {
  const name = options.name
    ? toFunctionToolName(options.name)
    : toFunctionToolName(options.execute.name);

  if (!name) {
    throw new Error(
      'Tool name cannot be empty. Either name your function or provide a name in the options.',
    );
  }
  const strictMode = options.strict ?? true;
  if (!strictMode && isZodObject(options.parameters)) {
    throw new UserError('Strict mode is required for Zod parameters');
  }
  if (!strictMode && isStandardSchemaWithJSON(options.parameters)) {
    throw new UserError(
      'Strict mode is required for Standard Schema parameters',
    );
  }
  const hasOutputSchema = typeof options.outputSchema !== 'undefined';
  const toolErrorFunction =
    typeof options.errorFunction === 'undefined'
      ? hasOutputSchema
        ? null
        : defaultToolErrorFunction
      : options.errorFunction;
  const {
    timeoutMs,
    timeoutBehavior,
    timeoutErrorFunction: configuredTimeoutErrorFunction,
  } = normalizeFunctionToolTimeoutConfig<
    Context,
    ToolFallbackResult<TOutputSchema>
  >({
    toolName: name,
    timeoutMs: options.timeoutMs,
    timeoutBehavior:
      options.timeoutBehavior ??
      (hasOutputSchema ? 'raise_exception' : undefined),
    timeoutErrorFunction: options.timeoutErrorFunction as
      | ToolTimeoutErrorFunction<Context, ToolFallbackResult<TOutputSchema>>
      | undefined,
  });
  if (
    hasOutputSchema &&
    timeoutBehavior === 'error_as_result' &&
    !configuredTimeoutErrorFunction
  ) {
    throw new UserError(
      `Function tool '${name}' with an output schema requires timeoutErrorFunction when timeoutBehavior is 'error_as_result'.`,
    );
  }
  const allowedCallers = normalizeToolAllowedCallers(
    options.allowedCallers,
    name,
  );

  const { parser, schema: parameters } = getSchemaAndParserFromInputType(
    options.parameters,
    name,
    { strict: strictMode },
  );
  const inputParserToken = {};
  const zodOutputSchema = isZodObject(options.outputSchema)
    ? options.outputSchema
    : undefined;
  const outputSchema: JsonObjectSchema<any> | undefined = zodOutputSchema
    ? getSchemaAndParserFromInputType(zodOutputSchema, `${name}_output`, {
        strict: true,
      }).schema
    : (options.outputSchema as JsonObjectSchema<any> | undefined);

  function validateOutput(
    output: unknown,
    runContext: RunContext<Context>,
    details?: ToolCallDetails,
  ): ToolExecuteResult<TOutputSchema, Result> {
    if (!zodOutputSchema) {
      return output as ToolExecuteResult<TOutputSchema, Result>;
    }

    try {
      return zodOutputSchema.parse(output) as ToolExecuteResult<
        TOutputSchema,
        Result
      >;
    } catch (error) {
      if (isAmbiguousApprovalError(error)) throw error;
      throw createInvalidToolOutputError(
        `Invalid output for function tool '${name}'.`,
        error,
        { runContext, output, details },
      );
    }
  }

  const timeoutErrorFunction = configuredTimeoutErrorFunction
    ? async (
        runContext: RunContext<Context>,
        error: ToolTimeoutError,
        details?: ToolCallDetails,
      ) =>
        validateOutput(
          await configuredTimeoutErrorFunction(runContext, error, details),
          runContext,
          details,
        )
    : undefined;

  async function _invoke(
    runContext: RunContext<Context>,
    input: string,
    details?: ToolCallDetails,
  ): Promise<ToolExecuteResult<TOutputSchema, Result>> {
    const preparedInput = details
      ? functionToolPreparedInputs.get(details)
      : undefined;
    const canUsePreparedInput =
      preparedInput !== undefined &&
      !preparedInput.consumed &&
      preparedInput.input === input &&
      preparedInput.token === inputParserToken;
    if (canUsePreparedInput) {
      preparedInput.consumed = true;
    }
    const parseResult =
      canUsePreparedInput && preparedInput
        ? preparedInput.result
        : parseFunctionToolInput(parser, input);
    if (!parseResult.success) {
      // supply the same context as options.execute for consuming
      // downstream code to implement self-healing and/or tracing
      const failure = createInvalidToolInputFailure({
        message: 'Invalid JSON input for tool',
        originalError: parseResult.error,
        toolInvocation: { runContext, input, details },
        disposition:
          canUsePreparedInput && preparedInput
            ? preparedInput.disposition
            : undefined,
        fatal: isAsyncStandardSchemaValidationError(parseResult.error),
      });
      if (failure.redacted || logger.dontLogToolData) {
        refreshInvalidToolInputFailure(failure);
        logger.debug(`Invalid JSON input for tool ${name}`);
      } else {
        logger.debug(`Invalid JSON input for tool ${name}: ${input}`);
      }
      throw failure.error;
    }
    const parsed = parseResult.value;

    if (logger.dontLogToolData) {
      logger.debug(`Invoking tool ${name}`);
    } else {
      logger.debug(`Invoking tool ${name} with input ${input}`);
    }

    details?.[FUNCTION_TOOL_PARSED_INPUT_CALLBACK]?.(parsed);
    const result = validateOutput(
      await options.execute(parsed, runContext, details),
      runContext,
      details,
    );
    const stringResult = toSmartString(result);

    if (logger.dontLogToolData) {
      logger.debug(`Tool ${name} completed`);
    } else {
      logger.debug(`Tool ${name} returned: ${stringResult}`);
    }

    return result as ToolExecuteResult<TOutputSchema, Result>;
  }

  async function invokeWithoutTimeout(
    runContext: RunContext<Context>,
    input: string,
    details?: ToolCallDetails,
  ): Promise<string | ToolExecuteResult<TOutputSchema, Result>> {
    return _invoke(runContext, input, details).catch(async (error) => {
      if (
        details?.signal?.aborted &&
        (isSiblingCancellationSignal(details.signal) ||
          error === details.signal.reason ||
          isAbortError(error) ||
          details.signal.reason instanceof ToolTimeoutError)
      ) {
        throw error;
      }

      if (getInvalidToolInputFailure(error)?.fatal) {
        throw error;
      }

      return resolveToolFailure(runContext, error, details);
    });
  }

  async function resolveToolFailure(
    runContext: RunContext<Context>,
    error: any,
    details?: ToolCallDetails,
  ): Promise<ToolExecuteResult<TOutputSchema, Result>> {
    if (isAmbiguousApprovalError(error)) throw error;
    const invalidOutputFailure = getInvalidToolOutputFailure(error);
    if (invalidOutputFailure) {
      details?.[FUNCTION_TOOL_INVALID_OUTPUT_FAILURE_CALLBACK]?.(
        invalidOutputFailure,
      );
    }
    if (!toolErrorFunction) {
      if (
        invalidOutputFailure &&
        refreshInvalidToolOutputFailure(invalidOutputFailure)
      ) {
        throw invalidOutputFailure.error;
      }
      throw error;
    }
    const invalidInputFailure = getInvalidToolInputFailure(error);
    const redactedInputBeforeCallback = invalidInputFailure
      ? refreshInvalidToolInputFailure(invalidInputFailure)
      : isRedactedInvalidToolInputError(error);
    const redactedOutputBeforeCallback = invalidOutputFailure
      ? refreshInvalidToolOutputFailure(invalidOutputFailure)
      : isRedactedInvalidToolOutputError(error);
    const redactedBeforeCallback =
      redactedInputBeforeCallback || redactedOutputBeforeCallback;
    const callbackError =
      invalidInputFailure?.error ?? invalidOutputFailure?.error ?? error;
    const errorDetails = redactedBeforeCallback ? undefined : details;
    const currentSpan = getCurrentSpan();
    const includeErrorDetails =
      toolErrorFunction !== defaultToolErrorFunction &&
      !redactedBeforeCallback &&
      includesFunctionToolErrorDetails(details);
    currentSpan?.setError({
      message: 'Error running tool (non-fatal)',
      data: {
        tool_name: name,
        error: includeErrorDetails
          ? callbackError.toString()
          : REDACTED_TOOL_ERROR_MESSAGE,
      },
    });
    try {
      const output = await toolErrorFunction(
        runContext,
        callbackError,
        errorDetails,
      );
      if (
        invalidInputFailure &&
        !redactedInputBeforeCallback &&
        refreshInvalidToolInputFailure(invalidInputFailure)
      ) {
        throw invalidInputFailure.error;
      }
      if (
        invalidOutputFailure &&
        !redactedOutputBeforeCallback &&
        refreshInvalidToolOutputFailure(invalidOutputFailure)
      ) {
        throw invalidOutputFailure.error;
      }
      const validatedOutput = validateOutput(output, runContext, errorDetails);
      if (
        invalidInputFailure &&
        !redactedInputBeforeCallback &&
        refreshInvalidToolInputFailure(invalidInputFailure)
      ) {
        throw invalidInputFailure.error;
      }
      if (
        invalidOutputFailure &&
        !redactedOutputBeforeCallback &&
        refreshInvalidToolOutputFailure(invalidOutputFailure)
      ) {
        throw invalidOutputFailure.error;
      }
      return validatedOutput;
    } catch (callbackFailure) {
      if (isAmbiguousApprovalError(callbackFailure)) throw callbackFailure;
      if (
        invalidInputFailure &&
        refreshInvalidToolInputFailure(invalidInputFailure)
      ) {
        throw invalidInputFailure.error;
      }
      if (
        invalidOutputFailure &&
        refreshInvalidToolOutputFailure(invalidOutputFailure)
      ) {
        throw invalidOutputFailure.error;
      }
      const callbackInvalidOutputFailure =
        getInvalidToolOutputFailure(callbackFailure);
      if (callbackInvalidOutputFailure) {
        details?.[FUNCTION_TOOL_INVALID_OUTPUT_FAILURE_CALLBACK]?.(
          callbackInvalidOutputFailure,
        );
        if (refreshInvalidToolOutputFailure(callbackInvalidOutputFailure)) {
          throw callbackInvalidOutputFailure.error;
        }
      }
      throw callbackFailure;
    }
  }

  async function invoke(
    runContext: RunContext<Context>,
    input: string,
    details?: ToolCallDetails,
  ): Promise<string | ToolExecuteResult<TOutputSchema, Result>> {
    const detailsWithFlag = details as
      ToolCallDetailsWithTimeoutFlag | undefined;
    if (detailsWithFlag?.[FUNCTION_TOOL_TIMEOUT_ALREADY_ENFORCED]) {
      return invokeWithoutTimeout(runContext, input, details);
    }

    const work = () =>
      invokeFunctionToolWithTimeout<
        Context,
        ToolExecuteResult<TOutputSchema, Result>
      >({
        toolName: name,
        invoke: invokeWithoutTimeout,
        runContext,
        input,
        details,
        timeoutMs,
        timeoutBehavior,
        timeoutErrorFunction,
      });
    return typeof runContext?._withRunInspection === 'function'
      ? runContext._withRunInspection(work)
      : work();
  }

  const needsApproval: ToolApprovalFunction<TParameters> =
    typeof options.needsApproval === 'function'
      ? publicApprovalPolicy(options.needsApproval)
      : async () =>
          typeof options.needsApproval === 'boolean'
            ? options.needsApproval
            : false;
  if (typeof options.needsApproval !== 'function') {
    STATIC_FUNCTION_TOOL_APPROVAL_POLICIES.add(needsApproval);
  }
  functionToolInputParsers.set(invoke, {
    parser,
    token: inputParserToken,
    validationMode:
      !isZodObject(options.parameters) &&
      isStandardSchemaWithJSON(options.parameters)
        ? 'standard'
        : 'other',
  });

  const isEnabled: ToolEnabledFunction<Context> =
    typeof options.isEnabled === 'function'
      ? async (runContext, agent) => {
          const predicate = options.isEnabled as ToolEnabledPredicate<Context>;
          return withIndependentInspection(runContext, async () =>
            Boolean(await predicate({ runContext, agent })),
          );
        }
      : async () =>
          typeof options.isEnabled === 'boolean' ? options.isEnabled : true;

  return {
    type: 'function',
    name,
    description: options.description,
    parameters,
    strict: strictMode,
    deferLoading: options.deferLoading ?? false,
    providerData: options.providerData,
    ...(allowedCallers ? { allowedCallers } : {}),
    ...(outputSchema ? { outputSchema } : {}),
    invoke,
    ...(hasOutputSchema
      ? {
          errorFunction: toolErrorFunction as ToolErrorFunction<
            Context,
            string | ToolExecuteResult<TOutputSchema, Result>
          > | null,
        }
      : {}),
    needsApproval,
    timeoutMs,
    timeoutBehavior,
    timeoutErrorFunction,
    isEnabled,
    inputGuardrails: resolveToolInputGuardrails(options.inputGuardrails),
    outputGuardrails: resolveToolOutputGuardrails(options.outputGuardrails),
    customDataExtractor: options.customDataExtractor,
    ...(zodOutputSchema
      ? { [FUNCTION_TOOL_OUTPUT_VALIDATOR]: validateOutput }
      : {}),
  };
}

export type ToolNamespaceOptions<
  TTools extends readonly AnyFunctionTool[] = readonly AnyFunctionTool[],
> = {
  /**
   * The namespace name to expose to the model.
   */
  name: string;

  /**
   * Description shared by all tools in the namespace.
   */
  description: string;

  /**
   * Function tools to attach to the namespace.
   */
  tools: TTools;
};

/**
 * Responses API only. Group function tools under a shared namespace.
 *
 * @param options - Namespace metadata and function tools to attach.
 * @returns shallow-cloned function tools carrying namespace metadata.
 */
export function toolNamespace<TTools extends readonly AnyFunctionTool[]>(
  options: ToolNamespaceOptions<TTools>,
): TTools {
  if (typeof options !== 'object' || options === null) {
    throw new UserError('toolNamespace() requires a namespace config object.');
  }

  const { name, description, tools } = options;

  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new UserError('toolNamespace() requires a non-empty namespace name.');
  }
  if (typeof description !== 'string' || description.trim().length === 0) {
    throw new UserError(
      'toolNamespace() requires a non-empty description because the Responses API requires namespace descriptions.',
    );
  }
  if (!Array.isArray(tools)) {
    throw new UserError('toolNamespace() requires an array of function tools.');
  }
  if (tools.some((tool) => tool?.type !== 'function')) {
    throw new UserError(
      'toolNamespace() only supports FunctionTool instances.',
    );
  }

  const namespaceName = toFunctionToolName(name.trim());
  if (tools.some((tool) => tool.name === namespaceName)) {
    throw new UserError(
      `toolNamespace() does not allow a tool named "${namespaceName}" inside namespace "${namespaceName}" because Responses self-namespaced calls would be ambiguous.`,
    );
  }
  const normalizedDescription = description.trim();

  return tools.map((tool) =>
    cloneObjectWithDescriptorsAndOverrides(tool as NamespacedFunctionTool, {
      [FUNCTION_TOOL_NAMESPACE]: namespaceName,
      [FUNCTION_TOOL_NAMESPACE_DESCRIPTION]: normalizedDescription,
    }),
  ) as unknown as TTools;
}

function buildRequireApproval(
  requireApproval:
    | 'always'
    | {
        never?: { toolNames?: string[]; readOnly?: boolean };
        always?: { toolNames?: string[]; readOnly?: boolean };
      },
): Exclude<
  ProviderData.HostedMCPTool['require_approval'],
  'never' | undefined
> {
  const normalized = normalizeHostedMcpRequireApproval(requireApproval);
  if (normalized === 'never') {
    throw new UserError(
      'Invalid hosted MCP requireApproval: approval-required branch cannot normalize to "never".',
    );
  }
  return normalized;
}

function toMcpAllowedToolsFilter(
  allowedTools: string[] | { toolNames?: string[] } | undefined,
): { tool_names: string[] } | undefined {
  if (typeof allowedTools === 'undefined') {
    return undefined;
  }
  if (Array.isArray(allowedTools)) {
    return { tool_names: allowedTools };
  }
  return { tool_names: allowedTools?.toolNames ?? [] };
}
