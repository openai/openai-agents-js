import {
  type AgentCard,
  Message,
  Part,
  Role,
  Task,
  TaskState,
} from '@a2a-js/sdk';
import {
  A2AError,
  type A2AClientOptions,
  configure,
  object,
  operate,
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

function checkParts(
  parts: unknown,
  reason: 'request' | 'protocol',
  decoded?: Part[],
) {
  requireValue(Array.isArray(parts), reason);
  let nonempty = false;
  for (const [index, value] of parts.entries()) {
    const part = object(value);
    const fields = ['text', 'data', 'url', 'raw'].filter((key) => key in part);
    requireValue(fields.length === 1, reason);
    const key = fields[0];
    requireValue(
      key === 'data' ? part.data !== undefined : typeof part[key] === 'string',
      reason,
    );
    // The official decoder treats an explicit JSON null as an absent oneof.
    if (decoded && part.data === null)
      decoded[index].content = { $case: 'data', value: null };
    if (key !== 'text' || id(part.text)) nonempty = true;
  }
  requireValue(nonempty, reason);
}

function checkContext(raw: Record<string, unknown>, contextId?: string) {
  requireValue(
    !('context_id' in raw) &&
      (raw.contextId === undefined || id(raw.contextId)),
  );
  requireValue(contextId === undefined || raw.contextId === contextId);
}

function parseTask(value: unknown, taskId?: string, contextId?: string): Task {
  const raw = object(value);
  requireValue(id(raw.id) && (taskId === undefined || raw.id === taskId));
  checkContext(raw, contextId);
  const task = Task.fromJSON(raw);
  requireValue(
    task.status && task.status.state > TaskState.TASK_STATE_UNSPECIFIED,
  );
  for (const key of ['artifacts', 'history'] as const) {
    const items = raw[key];
    if (items === undefined) continue;
    requireValue(Array.isArray(items));
    items.forEach((item, index) =>
      checkParts(object(item).parts, 'protocol', task[key][index].parts),
    );
  }
  if (task.status.message) {
    checkParts(
      object(object(raw.status).message).parts,
      'protocol',
      task.status.message.parts,
    );
  }
  return task;
}

async function read(rpc: Rpc, taskId: string, contextId?: string) {
  requireValue(
    id(taskId) && (contextId === undefined || id(contextId)),
    'request',
  );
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
  requireValue(
    id(messageId) && (contextId === undefined || id(contextId)),
    'request',
  );
  const parts =
    typeof content === 'string'
      ? [{ text: content }]
      : content.map((part) => Part.toJSON(part));
  checkParts(parts, 'request');
  const params = structuredClone({
    message: { role: 'ROLE_USER', messageId, contextId, taskId, parts },
    configuration: { historyLength: 0, acceptedOutputModes, returnImmediately },
  });
  if (taskId !== undefined) {
    const current = await read(rpc, taskId, contextId);
    requireValue(
      current.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED,
      'request',
    );
    contextId = current.contextId || undefined;
    params.message.contextId = contextId;
  }
  const result = await rpc('SendMessage', params);
  requireValue('task' in result !== 'message' in result);
  if ('task' in result) return parseTask(result.task, taskId, contextId);
  const raw = object(result.message);
  requireValue(
    id(raw.messageId) &&
      (raw.role === 'ROLE_AGENT' || raw.role === Role.ROLE_AGENT),
  );
  requireValue(
    !('task_id' in raw) && (raw.taskId === undefined || id(raw.taskId)),
  );
  requireValue(taskId === undefined || raw.taskId === taskId);
  checkContext(raw, contextId);
  const reply = Message.fromJSON(raw);
  checkParts(raw.parts, 'protocol', reply.parts);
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
      requireValue(id(taskId), 'request');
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
      requireValue(id(taskId), 'request');
      if (contextId !== undefined) await read(rpc, taskId, contextId);
      return parseTask(
        await rpc('CancelTask', { id: taskId }),
        taskId,
        contextId,
      );
    });
  }
}
