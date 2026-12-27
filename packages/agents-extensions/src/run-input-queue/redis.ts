import { RemoteRunInputQueue, UserError } from '@openai/agents-core';

// A single primary executes the comparison and patch. Notifications contain no input.
const commitScript = `
local head = redis.call('HGET', KEYS[1], 'head')
if (ARGV[1] == 'absent' and head) or (ARGV[1] == 'present' and head ~= ARGV[2]) then return 0 end
local put, del = {}, {}
for i=4,#ARGV,3 do
  if ARGV[i+1] == 'remove' then
    table.insert(del,ARGV[i])
  else
    table.insert(put,ARGV[i])
    table.insert(put,ARGV[i+2])
  end
end
-- A failed Lua command does not roll back prior writes. Check permission
-- on a reserved, absent field before publishing a revision with deletions.
if #del>0 then redis.call('HDEL',KEYS[1],'_delete_probe') end
redis.call('HSET',KEYS[1],unpack(put))
if #del>0 then redis.call('HDEL',KEYS[1],unpack(del)) end
if ARGV[3] == 'notify' then redis.pcall('PUBLISH',KEYS[1],'1') end
return 1`;

type Subscriber = {
  subscribe(channel: string): Promise<unknown>;
  on(event: 'message', listener: () => void): unknown;
  off(event: 'message', listener: () => void): unknown;
  disconnect(): void;
};
type Client = {
  hmgetBuffer(key: string, ...fields: string[]): Promise<(Buffer | null)[]>;
  eval(
    script: string,
    keyCount: number,
    key: string,
    ...args: (Buffer | string)[]
  ): Promise<unknown>;
  duplicate(options: {
    enableOfflineQueue: true;
    retryStrategy: () => null;
  }): Subscriber;
  options: { autoResendUnfulfilledCommands?: boolean; keyPrefix?: string };
};

/**
 * Pass a caller-owned ioredis primary client without key prefixes or command replay.
 * Reserve an additional connection per active watcher when using Pub/Sub.
 */
export class RedisRunInputQueue extends RemoteRunInputQueue {
  readonly #client: Client;
  readonly #key: string;
  readonly #pubsub: boolean;
  constructor(
    runId: string,
    {
      client,
      notificationMode = 'pubsub',
      pollIntervalMs,
    }: {
      client: Client;
      notificationMode?: 'pubsub' | 'polling';
      pollIntervalMs?: number;
    },
  ) {
    super({
      pollIntervalMs:
        pollIntervalMs ?? (notificationMode === 'pubsub' ? 5000 : 100),
    });
    if (!runId || Buffer.from(runId).toString() !== runId)
      throw new UserError('Expected a UTF-8 run ID.');
    if (
      client.options.autoResendUnfulfilledCommands !== false ||
      client.options.keyPrefix
    )
      throw new UserError(
        'Disable Redis command replay and key prefixes for remote input.',
      );
    this.#client = client;
    this.#key = 'agents:run-input:' + runId;
    this.#pubsub = notificationMode === 'pubsub';
  }
  async readFields(names: readonly string[]) {
    const values = await this.#client.hmgetBuffer(this.#key, ...names);
    const fields = new Map<string, Uint8Array>();
    for (const [i, value] of values.entries())
      if (value !== null) fields.set(names[i], value);
    return fields;
  }
  async commit(
    expected: Uint8Array | undefined,
    changes: ReadonlyMap<string, Uint8Array | null>,
    { notify }: { notify: boolean },
  ) {
    const args: (Buffer | string)[] = [
      expected ? 'present' : 'absent',
      expected ? Buffer.from(expected) : '',
      notify ? 'notify' : 'silent',
    ];
    for (const [field, value] of changes)
      args.push(
        field,
        value === null ? 'remove' : 'write',
        value === null ? '' : Buffer.from(value),
      );
    const reply = await this.#client.eval(commitScript, 1, this.#key, ...args);
    // ioredis can return integer replies as strings with stringNumbers.
    if (reply === 0 || reply === '0') return false;
    if (reply === 1 || reply === '1') return true;
    throw new UserError('Unknown Redis input commit outcome.');
  }
  override async *watchChanges(signal: AbortSignal): AsyncGenerator<void> {
    if (!this.#pubsub) {
      yield* super.watchChanges(signal);
      return;
    }
    if (signal.aborted) return;
    const sub = this.#client.duplicate({
      enableOfflineQueue: true,
      retryStrategy: () => null,
    });
    let pending = false;
    let wake: (() => void) | undefined;
    const notify = () => {
      pending = true;
      wake?.();
    };
    try {
      signal.addEventListener('abort', notify, { once: true });
      sub.on('message', notify);
      // Pub/Sub is a hint. Poll immediately, re-read after registration and
      // never wait for a lost SUBSCRIBE reply during shutdown.
      void sub.subscribe(this.#key).then(notify, notify);
      while (!signal.aborted) {
        pending = false;
        yield;
        if (!pending && !signal.aborted) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, this.pollIntervalMs);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = undefined;
        }
      }
    } finally {
      signal.removeEventListener('abort', notify);
      sub.off('message', notify);
      sub.disconnect();
    }
  }
}
