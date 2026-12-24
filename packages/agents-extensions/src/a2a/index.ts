import {
  type AgentCard,
  Message,
  Part,
  Role,
  roleFromJSON,
  Task,
  TaskState,
  taskStateFromJSON,
} from '@a2a-js/sdk';
import {
  A2AError,
  type A2AClientOptions,
  configure,
  object,
  operate,
  requestLimit,
  type Rpc,
} from './transport';

export { A2AError, type A2AClientOptions };

type CallOptions = { signal?: AbortSignal };
type TaskOptions = CallOptions & { contextId?: string };
export type A2ASendOptions = TaskOptions & {
  messageId?: string;
  returnImmediately?: boolean;
  acceptedOutputModes?: readonly string[];
};
type Content = string | readonly Part[];

function requireValue(
  condition: unknown,
  reason: 'request' | 'protocol' = 'protocol',
): asserts condition {
  if (!condition) throw new A2AError(reason, false);
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkMetadata(value: unknown) {
  if (value !== undefined) object(value);
}

function checkOptionalStrings(...values: unknown[]) {
  for (const value of values)
    requireValue(value === undefined || typeof value === 'string');
}

function checkStringList(value: unknown) {
  if (value !== undefined)
    requireValue(
      Array.isArray(value) && value.every((item) => typeof item === 'string'),
    );
}

function checkParts(parts: unknown, kind: 'request' | 'message' | 'artifact') {
  const reason = kind === 'request' ? 'request' : 'protocol';
  requireValue(Array.isArray(parts), reason);
  let nonempty = false;
  for (const value of parts) {
    const part = object(value);
    const fields = ['text', 'data', 'url', 'raw'].filter((key) => key in part);
    requireValue(fields.length === 1, reason);
    const key = fields[0];
    requireValue(
      key === 'data' ? part.data !== undefined : typeof part[key] === 'string',
      reason,
    );
    if (reason === 'protocol') {
      checkMetadata(part.metadata);
      checkOptionalStrings(part.filename, part.mediaType, part.media_type);
      if (typeof part.raw === 'string') {
        // ProtoJSON allows standard or URL-safe base64, with or without padding.
        const raw = part.raw;
        requireValue(
          /^[a-zA-Z0-9+/_-]*={0,2}$/.test(raw) &&
            (raw.endsWith('=') ? raw.length % 4 === 0 : raw.length % 4 !== 1),
        );
      }
    }
    if (key !== 'text' || id(part.text)) nonempty = true;
  }
  requireValue(kind === 'artifact' ? parts.length > 0 : nonempty, reason);
}

// Only explicit JSON null can lose its content tag after validation.
function restoreNullData({ parts }: { parts: Part[] }) {
  for (const part of parts) {
    part.content ??= { $case: 'data', value: null };
  }
}

function checkContext(raw: Record<string, unknown>, contextId?: string) {
  requireValue(
    !('context_id' in raw) &&
      (raw.contextId === undefined || id(raw.contextId)),
  );
  requireValue(contextId === undefined || raw.contextId === contextId);
}

function checkMessage(
  value: unknown,
  direct = false,
  taskId?: string,
  contextId?: string,
) {
  const raw = object(value);
  const role = roleFromJSON(raw.role);
  requireValue(
    id(raw.messageId) &&
      (role === Role.ROLE_AGENT || (!direct && role === Role.ROLE_USER)),
  );
  requireValue(
    !('task_id' in raw) && (raw.taskId === undefined || id(raw.taskId)),
  );
  requireValue(taskId === undefined || raw.taskId === taskId);
  checkContext(raw, contextId);
  checkMetadata(raw.metadata);
  checkStringList(raw.extensions);
  checkStringList(raw.referenceTaskIds);
  checkStringList(raw.reference_task_ids);
  checkParts(raw.parts, 'message');
  return raw;
}

function parseTask(value: unknown, taskId?: string, contextId?: string): Task {
  const raw = object(value);
  requireValue(id(raw.id) && (taskId === undefined || raw.id === taskId));
  checkContext(raw, contextId);
  checkMetadata(raw.metadata);
  const status = object(raw.status);
  requireValue(
    taskStateFromJSON(status.state) > TaskState.TASK_STATE_UNSPECIFIED,
  );
  checkOptionalStrings(status.timestamp);
  if (status.message !== undefined) checkMessage(status.message);
  if (raw.history !== undefined) {
    requireValue(Array.isArray(raw.history));
    for (const item of raw.history) checkMessage(item);
  }
  if (raw.artifacts !== undefined) {
    requireValue(Array.isArray(raw.artifacts));
    for (const item of raw.artifacts) {
      const artifact = object(item);
      requireValue(id(artifact.artifactId));
      checkOptionalStrings(artifact.name, artifact.description);
      checkMetadata(artifact.metadata);
      checkStringList(artifact.extensions);
      checkParts(artifact.parts, 'artifact');
    }
  }
  const task = Task.fromJSON(raw);
  if (task.status?.message) restoreNullData(task.status.message);
  task.history.forEach(restoreNullData);
  task.artifacts.forEach(restoreNullData);
  return task;
}

function requestId(value: string) {
  requireValue(
    typeof value === 'string' && value.length <= requestLimit && id(value),
    'request',
  );
}

// Count only lower bounds for fields emitted by Part.toJSON. The transport
// accounts for escaping, UTF-8 and the full envelope.
function checkContent(
  content: Content,
  modes: readonly string[] | undefined,
  remaining: number,
) {
  function charge(size: number) {
    remaining -= size;
    requireValue(remaining >= 0, 'request');
  }
  function visit(value: unknown) {
    if (typeof value === 'string') charge(value.length + 2);
    else if (Array.isArray(value)) {
      charge(value.length + 1);
      for (const item of value) visit(item);
    } else if (value && typeof value === 'object') {
      charge(2);
      for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        const item = (value as Record<string, unknown>)[key];
        if (item === undefined) continue;
        charge(key.length + 3);
        visit(item);
      }
    } else charge(1);
  }
  if (modes) visit(modes);
  if (typeof content === 'string') return visit(content);
  charge(content.length * 2);
  for (const part of content) {
    charge((part.filename?.length ?? 0) + (part.mediaType?.length ?? 0));
    if (part.content?.$case === 'raw')
      charge(4 * Math.ceil(part.content.value.byteLength / 3));
    else visit(part.content?.value);
    if (part.metadata !== undefined) visit(part.metadata);
  }
}

async function read(rpc: Rpc, taskId: string, contextId?: string) {
  requestId(taskId);
  requireValue(contextId === undefined || id(contextId), 'request');
  return parseTask(
    await rpc('GetTask', { id: taskId, historyLength: 0 }),
    taskId,
    contextId,
  );
}

async function send(
  rpc: Rpc,
  content: Content,
  options: A2ASendOptions,
  taskId?: string,
) {
  const {
    messageId = crypto.randomUUID(),
    acceptedOutputModes,
    returnImmediately,
  } = options;
  let { contextId } = options;
  requestId(messageId);
  if (contextId !== undefined) requestId(contextId);
  checkContent(
    content,
    acceptedOutputModes,
    requestLimit -
      messageId.length -
      (contextId?.length ?? 0) -
      (taskId?.length ?? 0),
  );
  const parts =
    typeof content === 'string'
      ? [{ text: content }]
      : content.map((part) => Part.toJSON(part));
  checkParts(parts, 'request');
  const params = {
    message: { role: 'ROLE_USER', messageId, contextId, taskId, parts },
    configuration: { historyLength: 0, acceptedOutputModes, returnImmediately },
  };
  async function continueInContext() {
    if (taskId === undefined) return;
    const current = await read(rpc, taskId, contextId);
    requireValue(
      current.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED,
      'request',
    );
    if (contextId === undefined) {
      contextId = current.contextId || undefined;
      return contextId;
    }
  }
  const result = await rpc(
    'SendMessage',
    params,
    taskId === undefined ? undefined : continueInContext,
  );
  requireValue('task' in result !== 'message' in result);
  if ('task' in result) return parseTask(result.task, taskId, contextId);
  const raw = checkMessage(result.message, true, taskId, contextId);
  const reply = Message.fromJSON(raw);
  restoreNullData(reply);
  return reply;
}

/** A stateless A2A 1.0 JSON-RPC client for one application-approved peer. */
export class A2AClient {
  readonly #config: ReturnType<typeof configure>;

  constructor(options: A2AClientOptions) {
    this.#config = configure(options);
  }

  /** Fetch a fresh card or copy the configured snapshot. */
  discover({ signal }: CallOptions = {}): Promise<AgentCard> {
    return operate(this.#config, signal, (op) => op.discover());
  }

  /** Start a new request, optionally in an existing conversation. */
  sendMessage(
    content: Content,
    options: A2ASendOptions = {},
  ): Promise<Message | Task> {
    return operate(this.#config, options.signal, ({ rpc }) =>
      send(rpc, content, options),
    );
  }

  /** Answer a task awaiting input. Serialize competing answers in the application. */
  continueTask(
    taskId: string,
    content: Content,
    options: A2ASendOptions = {},
  ): Promise<Message | Task> {
    return operate(this.#config, options.signal, ({ rpc }) => {
      requestId(taskId);
      return send(rpc, content, options, taskId);
    });
  }

  /** Read once, verifying the context when supplied. */
  getTask(
    taskId: string,
    { signal, contextId }: TaskOptions = {},
  ): Promise<Task> {
    return operate(this.#config, signal, ({ rpc }) =>
      read(rpc, taskId, contextId),
    );
  }

  /** Read a task previously returned by this peer. */
  refreshTask(task: Task, { signal }: CallOptions = {}): Promise<Task> {
    return this.getTask(task.id, {
      signal,
      contextId: task.contextId || undefined,
    });
  }

  /** Verify any supplied context first. Inspect the returned state to confirm cancellation. */
  cancelTask(
    taskId: string,
    { signal, contextId }: TaskOptions = {},
  ): Promise<Task> {
    return operate(this.#config, signal, async ({ rpc }) => {
      requestId(taskId);
      if (contextId !== undefined) await read(rpc, taskId, contextId);
      return parseTask(
        await rpc('CancelTask', { id: taskId }),
        taskId,
        contextId,
      );
    });
  }
}

export * from './executor';
