import type { Runner } from '../run';
import type { RunState } from '../runState';
import type { GuardrailTracker } from './guardrails';
import { mergeModelSettings, selectModel } from './modelSettings';
import type {
  Model,
  ModelProvider,
  ModelRequest,
  ModelSettings,
  ModelResponse,
} from '../model';
import type { AgentInputItem } from '../types';
import { ModelBehaviorError, UserError } from '../errors';
import type { ProviderItem } from '../types/protocol';

export function isProviderRecord(item: {
  type?: string;
}): item is ProviderItem {
  if (!item) return false;
  return (
    item.type === 'configuration_update' ||
    item.type === 'clock_call' ||
    item.type === 'clock_call_output' ||
    item.type === 'reasoning_deadline' ||
    item.type === 'current_time_reminder'
  );
}

// Released readers preserved unfamiliar Responses records in this wrapper.
function wireItem(input: AgentInputItem): Record<string, any> | undefined {
  return input?.type === 'unknown' ? input.providerData : input;
}

function opaqueReference(input: AgentInputItem) {
  const item = wireItem(input);
  return (
    item?.type === 'item_reference' ||
    (input.type === 'unknown' && !!input.id && !item?.type && !item?.role)
  );
}

export function getHistoryOverride(settings?: ModelSettings) {
  const raw = settings?.providerData;
  const bodies = [raw, raw?.extraBody, raw?.extra_body];
  if (bodies.some((body) => body && ('input' in body || 'messages' in body)))
    return 'input';
  if (
    bodies.some(
      (body) =>
        body && ('conversation' in body || 'previous_response_id' in body),
    )
  )
    return 'context';
}

export function skipsAutomaticCompaction(input: AgentInputItem) {
  return (
    wireItem(input)?.type === 'configuration_update' || opaqueReference(input)
  );
}

export function isDeadlineRenewal(input: AgentInputItem): boolean {
  const item = wireItem(input);
  return (
    item?.type === 'configuration_update' &&
    item.reasoning?.experimental?.persistent?.deadline === '24h' &&
    item.reasoning.effort == null
  );
}

export function isTimingInput(input: AgentInputItem): boolean {
  const item = wireItem(input);
  return (
    !!item &&
    isProviderRecord(item) &&
    (item.type !== 'configuration_update' ||
      !!item.reasoning?.experimental?.persistent)
  );
}

export function requestsDeadline(
  settings: ModelSettings,
  input: string | AgentInputItem[] = [],
): boolean {
  const raw = settings.providerData;
  return (
    !!settings.reasoning?.experimental?.persistent ||
    (Array.isArray(input) && input.some(isTimingInput)) ||
    [raw, raw?.extraBody, raw?.extra_body].some(
      (body) =>
        body?.reasoning?.experimental?.persistent != null ||
        (Array.isArray(body?.input) && body.input.some(isTimingInput)),
    )
  );
}

export function rejectPersistentReasoning(
  settings: ModelSettings,
  input: string | AgentInputItem[],
) {
  if (requestsDeadline(settings, input))
    throw new UserError(
      'Persistent reasoning requires the standard Responses adapter.',
    );
}

// Check the whole response before tool discovery, approvals or execution.
export function validateModelDecision(response: ModelResponse) {
  for (const item of response.output) {
    if (
      response.checkpointReason &&
      item.type !== 'message' &&
      item.type !== 'reasoning' &&
      item.type !== 'compaction' &&
      !isProviderRecord(item)
    ) {
      throw new ModelBehaviorError(
        'Cannot checkpoint a response with pending actions.',
      );
    }
    if (item.type === 'configuration_update' && item.reasoning) {
      const previous = response.output[response.output.indexOf(item) - 1];
      if (
        response.checkpointReason ||
        previous?.type !== 'compaction' ||
        !previous.id ||
        !previous.encrypted_content ||
        !response._updatedEffort ||
        item.reasoning.effort !== response._updatedEffort ||
        item.reasoning.experimental != null
      )
        throw new ModelBehaviorError(
          'Only the application can change reasoning or renew a deadline.',
        );
    }
  }
}

export const nestedRunners = new WeakSet<object>();
const nonResumableRunners = new WeakSet<Runner>();

// Executors that cannot retain a model checkpoint must take the normal error cleanup path.
export function disableModelCheckpoints(runner: Runner) {
  nonResumableRunners.add(runner);
}

export const sessionApi: unique symbol = Symbol.for('openai.agents.sessionApi');

export class ChildCheckpointError extends UserError {
  // A tool may throw a proxy whose properties and prototype cannot be read.
  static #issued = new WeakMap<object, 'model' | 'sandbox'>();

  static is(error: unknown): boolean {
    return ChildCheckpointError.#issued.has(error as object);
  }

  static isSandboxConflict(error: unknown): boolean {
    return ChildCheckpointError.#issued.get(error as object) === 'sandbox';
  }

  // Preserve the fatal signal through SDK cleanup without reading arbitrary
  // tool errors or following caller-supplied cause chains.
  static registerSandboxCleanupError(error: AggregateError) {
    if (ChildCheckpointError.isSandboxConflict(error.cause)) {
      ChildCheckpointError.#issued.set(error, 'sandbox');
    }
  }

  constructor(source: 'model' | 'sandbox' = 'model') {
    super(
      source === 'sandbox'
        ? 'Cannot resume separate sandbox workspaces from the same remote snapshot. Start a new run with distinct snapshots.'
        : 'Persistent reasoning and model checkpoints require a top-level agent.',
    );
    ChildCheckpointError.#issued.set(this, source);
  }
}

export function validateProviderScope(
  runner: object,
  settings: ModelSettings,
  input: string | AgentInputItem[],
  conversation: boolean,
  expired = false,
  model?: Model | string,
) {
  const requested = requestsDeadline(settings, input);
  if (nestedRunners.has(runner) && (requested || expired))
    throw new ChildCheckpointError();
  if (conversation && (requested || expired))
    throw new UserError(
      'Conversations cannot store persistent reasoning history.',
    );
  if ((expired || requested) && !settings.reasoning?.experimental?.persistent)
    throw new UserError(
      'Set the persistent reasoning deadline in modelSettings.reasoning on every worker.',
    );
  if (
    requested &&
    typeof model === 'object' &&
    'persistentReasoningMode' in model &&
    model.persistentReasoningMode === 'unsupported'
  )
    rejectPersistentReasoning(settings, input);
  return requested;
}

function requestEffort(
  items: AgentInputItem[],
  settings: ModelSettings,
  previous?: ModelResponse,
) {
  if (getHistoryOverride(settings)) return;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = wireItem(items[i]);
    if (item?.type === 'compaction' || opaqueReference(items[i])) return;
    if (
      item?.type === 'configuration_update' &&
      item.reasoning &&
      typeof item.reasoning === 'object' &&
      'effort' in item.reasoning
    )
      return typeof item.reasoning.effort === 'string'
        ? item.reasoning.effort
        : undefined;
  }
  return previous?._updatedEffort;
}
export function prepareDispatch(
  model: Model,
  request: ModelRequest,
  state: RunState<any, any>,
  start: () => void,
) {
  const commit = () => {
    if (state.checkpointReason)
      state._currentStep = { type: 'next_step_run_again' };
    start();
  };
  if (
    requestsDeadline(request.modelSettings, request.input) &&
    'persistentReasoningMode' in model &&
    model.persistentReasoningMode === 'native'
  ) {
    request._internal = { ...request._internal, onDispatch: commit };
  } else commit();
}

export function recordDecision(
  runner: Runner,
  state: RunState<any, any>,
  request: ModelRequest,
  response: ModelResponse,
) {
  if (
    nestedRunners.has(runner) &&
    (response.checkpointReason || response.output.some(isTimingInput))
  )
    throw new ChildCheckpointError();
  if (response.checkpointReason && nonResumableRunners.has(runner))
    throw new UserError('This executor cannot resume a model checkpoint.');
  const previous = request.previousResponseId
    ? state._modelResponses.find(
        (r) => r.responseId === request.previousResponseId,
      )
    : undefined;
  const effort = Array.isArray(request.input)
    ? requestEffort(request.input, request.modelSettings, previous)
    : undefined;
  if (effort || response._updatedEffort)
    return { ...response, _updatedEffort: effort };
  return response;
}

export async function checkCheckpointInput(
  state: RunState<any, any>,
  sources: AgentInputItem[],
  tracker: GuardrailTracker,
) {
  await tracker.awaitCompletion();
  if (sources.some((item, i) => state._pendingInput[i] !== item))
    throw new UserError('Pending checkpoint input changed during validation.');
}

const conversationWorkers = new WeakSet<object>();

export function bindWorkerSession(
  state: RunState<any, any>,
  session: object | undefined,
) {
  if (
    (session as { [sessionApi]?: string } | undefined)?.[sessionApi] ===
    'conversations'
  )
    conversationWorkers.add(state);
  else conversationWorkers.delete(state);
}

// Only the provider that resolved this name can vouch for its adapter. This
// binding is local to the active worker and never travels with a snapshot.
const namedWorkers = new WeakMap<
  RunState<any, any>,
  {
    provider: ModelProvider;
    name: string;
    model: Model;
    agent: object;
    resumed: boolean;
  }
>();

export function bindWorkerModel(
  state: RunState<any, any>,
  provider: ModelProvider,
  name: string | undefined,
  model: Model,
  resumed = false,
) {
  if (name === undefined) namedWorkers.delete(state);
  else
    namedWorkers.set(state, {
      provider,
      name,
      model,
      agent: state._currentAgent,
      resumed,
    });
}

// Only the next model call on the resumed agent uses the preflight adapter.
// Normal model preparation replaces the binding for subsequent tool checks.
export function boundWorkerModel(
  state: RunState<any, any>,
  provider: ModelProvider,
  selection: string | Model,
  resumeOnly = false,
) {
  const bound = namedWorkers.get(state);
  if (
    bound &&
    (!resumeOnly || bound.resumed) &&
    bound.agent === state._currentAgent &&
    bound.provider === provider &&
    bound.name === selection
  )
    return bound.model;
}

export function validatePersistentEffort(
  settings: ModelSettings,
  implicit = false,
) {
  if (
    settings.reasoning?.experimental?.persistent &&
    ((!implicit && settings.reasoning.effort != null) ||
      settings.providerData?.reasoning_effort != null)
  )
    throw new UserError('Omit reasoning.effort for persistent reasoning.');
}

export function validateWorkerScope(
  runner: Runner,
  state: RunState<any, any>,
  conversation: boolean,
  model = selectModel(state._currentAgent.model, runner.config.model),
) {
  const agent = state._currentAgent;
  const settings = mergeModelSettings(
    runner.config.modelSettings,
    agent.hasExplicitModelSettings() ? agent.modelSettings : undefined,
  );
  validatePersistentEffort(settings);
  const persistent = validateProviderScope(
    runner,
    settings,
    [...state.history, ...state._pendingInput],
    conversation,
    state._modelResponses.some(
      (r) => r.checkpointReason === 'reasoning_deadline_exceeded',
    ),
    model,
  );
  return persistent && typeof model === 'string' ? model : undefined;
}

// Admission and approval hooks can change the selection after model resolution.
// Never authorize an effect with an adapter checked for a different name.
export function checkToolWorker(
  runner: Runner,
  state: RunState<any, any>,
  conversation = !!state._conversationId || conversationWorkers.has(state),
) {
  const selected = selectModel(state._currentAgent.model, runner.config.model);
  const model =
    boundWorkerModel(state, runner.config.modelProvider, selected) ?? selected;
  if (validateWorkerScope(runner, state, conversation, model) !== undefined)
    throw new UserError(
      'Persistent reasoning model selection changed. Retry with the intended worker.',
    );
}

export async function prepareInterruptedWorker(
  runner: Runner,
  state: RunState<any, any>,
  conversation: boolean,
) {
  namedWorkers.delete(state);
  if (state._currentStep?.type !== 'next_step_interruption') return;
  const name = validateWorkerScope(runner, state, conversation);
  if (name === undefined) return;
  const provider = runner.config.modelProvider;
  bindWorkerModel(state, provider, name, await provider.getModel(name), true);
  checkToolWorker(runner, state, conversation);
}
