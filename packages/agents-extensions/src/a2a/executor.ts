import {
  type AgentCard,
  Artifact,
  Message,
  type Part,
  Role,
  type SendMessageRequest,
  type StreamResponse,
  Task,
  TaskState,
} from '@a2a-js/sdk';
import {
  RequestMalformedError,
  TaskNotCancelableError,
} from '@a2a-js/sdk/errors';
import { DefaultRequestHandler } from '@a2a-js/sdk/server';
import type {
  AgentExecutor,
  ExecutionEventBus,
  RequestContext,
  ServerCallContext,
  TaskStore,
} from '@a2a-js/sdk/server';
import {
  type Agent,
  type AgentInputItem,
  type AgentOutputType,
  type RunConfig,
  Runner,
  type RunResult,
  RunState,
  type Session,
  type UnknownContext,
  type TextOutput,
} from '@openai/agents-core';

type MaybePromise<T> = T | Promise<T>;
type Input = string | AgentInputItem[];

type Result<C, A extends Agent<C, any>> = RunResult<C, A>;
type Hooks = (runner: Pick<Runner, 'on'>) => MaybePromise<void>;

/** Publish public progress or a complete artifact synchronously during a run. */
export type A2APublisher = (update: string | Artifact) => void;

class PublisherFactory<T> {
  constructor(readonly create: (publish: A2APublisher) => T) {}
}

/** Bind a request-local publisher to a context or hook factory after preparation. */
export function withPublisher<T>(create: (publish: A2APublisher) => T) {
  return new PublisherFactory(create);
}

function bind<T>(value: T | PublisherFactory<T>, publish: A2APublisher): T {
  if (!(value instanceof PublisherFactory)) return value;
  const bound = value.create(publish);
  if (typeof (bound as PromiseLike<unknown> | undefined)?.then === 'function') {
    // Observe a rejected async factory even though its value cannot be used.
    void Promise.resolve(bound).catch(() => undefined);
    throw new TypeError(
      'Publisher factories must be synchronous. Await setup in prepare().',
    );
  }
  return bound;
}

export type A2ARunOptions<C = UnknownContext> = {
  context?: C | PublisherFactory<C>;
  session?: Session;
  /** Register listeners on the request's Runner before execution. */
  hooks?: Hooks | PublisherFactory<Hooks>;
};

/**
 * Throw during resume preparation or claim only if no decision was consumed
 * and repeating both steps is safe. The executor never retries automatically.
 */
export class A2ARetryableResumeError extends Error {}

export interface A2AApprovalHandler<
  C = UnknownContext,
  O extends AgentOutputType = TextOutput,
> {
  /**
   * Persist privately, bound to the authenticated owner, task, context and approval generation.
   * Throw on failure. The executor reports a new pause only after this save succeeds.
   */
  save(request: RequestContext, state: RunState<C, Agent<C, O>>): Promise<void>;
  /**
   * Restore trusted state with the prepared context and apply authorized decisions.
   * Atomically claim the live generation before returning it. Return null only
   * while awaiting a decision. Never treat message content as authorization.
   * The executor never retries or releases a claim, even on cancellation.
   */
  claim(
    request: RequestContext,
    context: C | undefined,
  ): Promise<RunState<C, Agent<C, O>> | null>;
}

export type A2AExecutorOptions<
  C = UnknownContext,
  O extends AgentOutputType = TextOutput,
> = {
  /** Keep preparation repeatable. It runs before each claim, even while approval is pending. */
  prepare?: (request: RequestContext) => MaybePromise<A2ARunOptions<C>>;
  approvals?: A2AApprovalHandler<C, O>;
  runConfig?: Partial<RunConfig>;
  maxTurns?: number | null;
  /** Receives decoded parts. The SDK 1.3.0 JSON-RPC decoder loses top-level null data. */
  inputMapper?: (message: Message) => MaybePromise<Input>;
  /** Custom mappers own output mode negotiation. */
  outputMapper?: (
    result: Result<C, Agent<C, O>>,
    request: RequestContext,
  ) => MaybePromise<readonly Artifact[]>;
};

function mapInput(message: Message) {
  const values: string[] = [];
  for (const { content } of message.parts) {
    if (content?.$case === 'text') values.push(content.value);
    else if (content?.$case === 'data')
      values.push(JSON.stringify(content.value));
    else return undefined;
  }
  return values.join('\n');
}

function outputModes(request: RequestContext) {
  const modes = request.request.configuration?.acceptedOutputModes;
  const accepted = modes?.map((mode) =>
    mode.split(';')[0].trim().toLowerCase(),
  );
  return {
    text: !accepted?.length || accepted.includes('text/plain'),
    json: !accepted?.length || accepted.includes('application/json'),
  };
}

function mapOutput(value: unknown, modes: ReturnType<typeof outputModes>) {
  const encoded = JSON.stringify(value);
  if (!encoded) throw new Error('Missing final output.');
  const text = typeof value === 'string' && modes.text;
  // The SDK's fromJSON codec loses a top-level null data part.
  const part: Part =
    text || !modes.json
      ? {
          content: { $case: 'text', value: text ? value : encoded },
          mediaType: 'text/plain',
          filename: '',
          metadata: undefined,
        }
      : {
          content: { $case: 'data', value: JSON.parse(encoded) },
          mediaType: 'application/json',
          filename: '',
          metadata: undefined,
        };
  const artifact = Artifact.fromJSON({
    artifactId: crypto.randomUUID(),
    name: 'Result',
  });
  artifact.parts.push(part);
  return [artifact];
}

class Publication {
  readonly controller = new AbortController();
  running = false;
  failed = false;
  paused = false;
  readonly ids: Set<string>;
  constructor(
    readonly bus: ExecutionEventBus,
    readonly taskId: string,
    readonly contextId: string,
    task?: Task,
  ) {
    this.ids = new Set(task?.artifacts.map((a) => a.artifactId));
  }

  readonly publish: A2APublisher = (update) => {
    if (!this.running || this.failed || this.controller.signal.aborted)
      throw new Error('This A2A publisher is closed.');
    try {
      if (typeof update === 'string')
        this.status(TaskState.TASK_STATE_WORKING, update);
      else this.artifacts([update]);
    } catch (error) {
      // Tool error handlers can turn an unsuccessful publication into ordinary output.
      this.failed = true;
      throw error;
    }
  };

  pause(text = 'Awaiting application approval.') {
    this.paused = true;
    this.status(TaskState.TASK_STATE_INPUT_REQUIRED, text);
  }

  status(state: TaskState, text?: string) {
    const { taskId, contextId } = this;
    const message = text?.trim()
      ? Message.fromJSON({
          taskId,
          contextId,
          messageId: crypto.randomUUID(),
          role: Role.ROLE_AGENT,
          parts: [{ text }],
        })
      : undefined;
    this.bus.publish({
      kind: 'statusUpdate',
      data: {
        taskId,
        contextId,
        metadata: undefined,
        status: { state, message, timestamp: new Date().toISOString() },
      },
    });
  }

  artifacts(values: readonly Artifact[]) {
    const batch = structuredClone(values);
    for (const artifact of batch) {
      if (
        !artifact.artifactId.trim() ||
        this.ids.has(artifact.artifactId) ||
        !artifact.parts.length ||
        artifact.parts.some((part) => !part.content) ||
        !artifact.parts.some(
          ({ content }) => content?.$case !== 'text' || content.value.trim(),
        )
      )
        throw new Error('Expected nonempty artifacts with unique IDs.');
      this.ids.add(artifact.artifactId);
    }
    if (!this.ids.size) throw new Error('Missing artifact.');
    for (const artifact of batch) {
      this.controller.signal.throwIfAborted();
      this.bus.publish({
        kind: 'artifactUpdate',
        data: {
          taskId: this.taskId,
          contextId: this.contextId,
          artifact,
          append: false,
          lastChunk: true,
          metadata: undefined,
        },
      });
    }
  }
}

// The default handler saves follow-ups before calling the executor. Keep the
// checked role stable while the handler awaits storage or stream iteration.
function userRequest(request: SendMessageRequest): SendMessageRequest {
  const message = request.message && { ...request.message };
  if (message?.role !== Role.ROLE_USER)
    throw new RequestMalformedError('Expected a message with role ROLE_USER.');
  return { ...request, message };
}

// Forward the optional arguments after the card, task store and executor.
type HandlerOptions =
  ConstructorParameters<typeof DefaultRequestHandler> extends [
    unknown,
    unknown,
    unknown,
    ...infer Options,
  ]
    ? Options
    : never;

/**
 * Expose an Agent through the official A2A DefaultRequestHandler.
 * Authenticate and serialize requests for each task in the application.
 * Runner streaming is intentionally unsupported. The handler owns event bus
 * settlement and each request awaits its own non-streaming Runner.
 */
export class A2ARequestHandler<
  C = UnknownContext,
  O extends AgentOutputType = TextOutput,
> extends DefaultRequestHandler {
  constructor(
    card: AgentCard,
    store: TaskStore,
    agent: Agent<C, O>,
    options?: A2AExecutorOptions<C, O>,
    ...handlerOptions: HandlerOptions
  ) {
    super(card, store, new A2AExecutor(agent, options), ...handlerOptions);
  }

  override async sendMessage(
    request: SendMessageRequest,
    context: ServerCallContext,
  ): Promise<Message | Task> {
    return super.sendMessage(userRequest(request), context);
  }

  override sendMessageStream(
    request: SendMessageRequest,
    context: ServerCallContext,
  ): AsyncGenerator<StreamResponse, void, undefined> {
    return super.sendMessageStream(userRequest(request), context);
  }
}

class A2AExecutor<
  C = UnknownContext,
  O extends AgentOutputType = TextOutput,
> implements AgentExecutor {
  readonly #active = new WeakMap<ExecutionEventBus, Publication>();

  constructor(
    private readonly agent: Agent<C, O>,
    private readonly options: A2AExecutorOptions<C, O> = {},
  ) {}

  async execute(request: RequestContext, bus: ExecutionEventBus) {
    const { taskId, contextId, userMessage: message, task } = request;
    // The handler can load a paused task, then await history storage while
    // cancellation succeeds on the retained bus. Do not reopen that task.
    if (task && this.#active.get(bus)?.controller.signal.aborted) {
      const snapshot = structuredClone(task);
      snapshot.status = {
        state: TaskState.TASK_STATE_CANCELED,
        message: undefined,
        timestamp: new Date().toISOString(),
      };
      bus.publish({ kind: 'task', data: snapshot });
      return;
    }
    const publication = new Publication(bus, taskId, contextId, task);
    const { signal } = publication.controller;
    this.#active.set(bus, publication);
    try {
      // The handler trims history on the first event for immediate replies.
      // Keep its response separate from the task used to authorize a claim.
      if (task && task.status?.state !== TaskState.TASK_STATE_INPUT_REQUIRED) {
        bus.publish({ kind: 'task', data: structuredClone(task) });
        return;
      }
      const snapshot = task
        ? structuredClone(task)
        : Task.fromJSON({ id: taskId, contextId });
      snapshot.status = {
        state: task
          ? TaskState.TASK_STATE_WORKING
          : TaskState.TASK_STATE_SUBMITTED,
        message: undefined,
        timestamp: new Date().toISOString(),
      };
      bus.publish({ kind: 'task', data: snapshot });
      signal.throwIfAborted();
      const {
        approvals,
        prepare,
        inputMapper,
        outputMapper,
        runConfig,
        maxTurns,
      } = this.options;
      const modes = outputModes(request);
      if (
        !message.messageId.trim() ||
        !message.parts.length ||
        (task && (!approvals || !mapInput(message)?.trim()))
      ) {
        if (task) publication.pause();
        else publication.status(TaskState.TASK_STATE_REJECTED);
        return;
      }

      if (!outputMapper && !modes.text && !modes.json) {
        const reason = 'Request text/plain or application/json.';
        if (task) publication.pause(reason);
        else publication.status(TaskState.TASK_STATE_FAILED, reason);
        return;
      }

      let input: Input | RunState<C, Agent<C, O>> | null = null;
      if (!task) {
        input = inputMapper
          ? await inputMapper(message)
          : (mapInput(message) ?? '');
        signal.throwIfAborted();
        if (typeof input === 'string' ? !input.trim() : !input.length)
          throw new Error('Empty input.');
      }
      const runner = new Runner(runConfig);
      let context: C | undefined;
      let session: Session | undefined;
      try {
        const prepared = await prepare?.(request);
        signal.throwIfAborted();
        session = prepared?.session;
        context = bind<C | undefined>(prepared?.context, publication.publish);
        const hooks = bind<Hooks | undefined>(
          prepared?.hooks,
          publication.publish,
        );
        if (hooks) await hooks(runner);
        signal.throwIfAborted();
        if (task && approvals) {
          input = await approvals.claim(request, context);
          signal.throwIfAborted();
          // Runner treats a serialized checkpoint string as a new user message.
          if (input !== null && !(input instanceof RunState))
            throw new TypeError('Expected a RunState or null from claim().');
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!task || !(error instanceof A2ARetryableResumeError)) throw error;
        publication.pause('This task could not be resumed. Try again later.');
        return;
      }
      if (input === null) {
        publication.pause();
        return;
      }
      if (!task) publication.status(TaskState.TASK_STATE_WORKING);
      signal.throwIfAborted();
      publication.running = true;
      const result = await runner
        .run<Agent<C, O>, C>(this.agent, input, {
          context,
          session,
          signal,
          cooperativeCancellation: true,
          maxTurns,
        })
        .finally(() => {
          publication.running = false;
        });
      signal.throwIfAborted();
      if (publication.failed) throw new Error('A2A publication failed.');
      if (result.interruptions.length) {
        if (!approvals) throw new Error('Approval required.');
        await approvals.save(request, result.state);
        signal.throwIfAborted();
        publication.pause();
        return;
      }
      const artifacts = outputMapper
        ? await outputMapper(result, request)
        : mapOutput(result.finalOutput, modes);
      signal.throwIfAborted();
      publication.artifacts(artifacts);
      signal.throwIfAborted();
      publication.status(TaskState.TASK_STATE_COMPLETED);
    } catch {
      // The handler includes rejected executor error messages in public tasks.
      if (!signal.aborted) publication.status(TaskState.TASK_STATE_FAILED);
    } finally {
      if (!publication.paused && this.#active.get(bus) === publication)
        this.#active.delete(bus);
    }
  }

  async cancelTask(taskId: string, bus: ExecutionEventBus) {
    const active = this.#active.get(bus);
    if (!active || active.taskId !== taskId || active.controller.signal.aborted)
      throw new TaskNotCancelableError();
    active.controller.abort();
    active.status(TaskState.TASK_STATE_CANCELED);
  }
}
