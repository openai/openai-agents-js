# Send input to a running agent

Run these examples from the repository root after `pnpm build`. Each uses a scripted model with tracing disabled. No OpenAI API key is needed.

```sh
pnpm -F run-input-queue start:local
pnpm -F run-input-queue start:sqlite
pnpm -F run-input-queue start:redis
pnpm -F run-input-queue start:redis --polling
```

Each command runs the same scenario twice, first with `Runner.run()` and then with `Runner.run(..., { stream: true })`. The editor finishes the first draft after `addInput()`. A correction sent with `steer()` interrupts the second request. The replacement request gets both updates.

```text
InMemoryRunInputQueue | same event loop | no polling

Runner.run
  Request 1    Announce the meeting.
  addInput()   Include Room 2.
  Draft        Meeting at 6 PM.
  Request 2    Revising the draft with the room number...
  steer()      Start at 7 PM.
  Request 2    Interrupted by steer().
  Request 3    Include Room 2. Start at 7 PM.
  Final        Meeting at 7 PM in Room 2.
```

[The shared scenario](./scenario.ts) checks the recorded requests, interruption, final answer and queue state. SQLite and Redis use a separate sender process for each update. Before running the editor they test conditional writes and isolation on disposable keys. Never put probe bytes into a real queue.

To print only the final answer from a single run, use `pnpm -F agent-patterns start:remote-input sqlite stream`. Replace `sqlite` with `local`, `redis` or `polling`. Omit `stream` for a regular run. For a streamed example that lets two complete answers finish, see [live-input.ts](../agent-patterns/live-input.ts).

## Choose a queue

| Where input arrives | Example | How the runner notices a correction |
| --- | --- | --- |
| Same event loop | [InMemoryRunInputQueue](./local.ts) | Direct signal |
| Separate processes on one host | [SQLiteRunInputQueue](./sqlite-queue.ts) | Poll every 100 ms |
| Separate hosts | [RedisRunInputQueue](./redis-queue.ts) | Pub/Sub with a five-second fallback check, or 100 ms polling with `--polling` |

Omitting `inputQueue` performs no queue I/O. `RunInputQueue` and `InMemoryRunInputQueue` from `@openai/agents` are the same constructor. The in-memory methods and `pendingInput` property are synchronous. Remote operations are asynchronous. The JS runner manages ownership for regular and streamed runs. Only one worker can consume a queue at a time.

If the model needs a correction on its first request, include it in the initial input to `Runner.run()`. Calling `steer()` on an in-memory queue before starting a fresh run only queues the correction. The agent can call a tool before the model sees it.

If all pending messages belong in the initial input, call `takePendingInput()` on the in-memory queue before starting the run and append each returned string as a user message. Copying `pendingInput` leaves the messages in the queue, so the model can receive them twice.

The SQLite example creates and removes a temporary database. Keep the file on a local filesystem. Synchronous SQLite operations can briefly block the event loop on contention.

For Redis, use a disposable, writable primary that supports Lua. Set `QUEUE_REDIS_URL` to override `redis://127.0.0.1:6379`. Use `redis://` for a local server or `rediss://` for TLS. To select a nondefault database, append its index to the URL, for example `redis://127.0.0.1:6379/1`. Grant `SELECT` to both workers. Each worker confirms the selection before writing or deleting keys. Omit query parameters and fragments so the example controls timeouts and command replay. Unset `DEBUG` and `NODE_DEBUG` before launching the command. Client and process diagnostics can expose credentials. The demos also support `REDIS_PORT` when no URL is set. The demo creates unique keys and removes them after use. Allow `HMGET`, `HGET`, `HSET`, `HDEL` and `EVAL`, plus `DEL` for demo cleanup. Notifications use `PUBLISH` and `SUBSCRIBE`. Reserve an extra connection per active subscription. Keep the caller-owned client open until cleanup finishes, set a finite command timeout and disable automatic command replay and key prefixes. Redis command arguments include message text. Configure redaction in client instrumentation separately from SDK tracing.

## Send updates from another worker

Generate a unique run ID on the server and authorize both workers for that tenant and run. Use the same ID and store on both workers. For example, a producer sharing a local file with the runner can send updates as follows.

```ts
import { randomUUID } from 'node:crypto';
import { SQLiteRunInputQueue } from '@openai/agents-extensions/run-input-queue/sqlite';

const sender = new SQLiteRunInputQueue(runId, { dbPath });
try {
  const messageId = randomUUID();
  await sender.addInput('Include Room 2.', { messageId });
  await sender.steer('Start at 7 PM.', { messageId: randomUUID() });
} finally {
  sender.close();
}
```

If you need retries, persist each ID with the operation and text before submitting it. Reuse an ID only for the same submission. IDs accept 1 to 128 UTF-8 bytes. The queue remembers outstanding IDs and the last 256 settled IDs. Both operations share limits of 64 outstanding messages and 64 KiB of text. Limit producer rates, protect the store like conversation history and prevent expiry or eviction.

The runner checks for input at eligible boundaries. Only models that support safe request cancellation can interrupt an active request. Tools finish normally. Hosted tools and server-managed continuations can delay delivery. Dispatched requests consume the turn budget and events already emitted remain visible. Publish the final answer only after completion.

## Implement a custom store

Extend `RemoteRunInputQueue` from `@openai/agents` and bind one instance to an authorized run. Use the [SQLite](../../packages/agents-extensions/src/run-input-queue/sqlite.ts) and [Redis](../../packages/agents-extensions/src/run-input-queue/redis.ts) adapters as references.

- `readFields(names)` returns a consistent snapshot of the requested fields as opaque bytes. Omit missing fields and throw on storage errors.
- `commit(expectedHead, changes, { notify })` compares the stored head byte for byte, with `undefined` requiring absence. Apply the entire patch atomically, deleting fields mapped to `null`. Return `true` on success or `false` for a definite conflict that changed nothing. Throw on uncertain outcomes.
- The default watcher polls every 250 ms. Override `watchChanges(signal)` for push notifications. Wake on subscription, notification and periodic timeout. Release resources on cancellation. Notifications can omit text because the SDK rechecks storage.

## Resume and recover

Save the authorized run ID alongside a paused `RunState`. Unread messages stay in the queue. Open the same queue on resume. A Session may already own a message when dispatch fails.

To transfer unread input, exclude competing consumers, read `getPendingInput()`, stage eligible texts with `state.addInput()`, durably save the state and ordered IDs together, then call `confirmTransfer(ids)`. Reconcile an uncertain reply before resuming. A destructive drain can lose messages if the caller crashes before saving. After an uncertain drain, inspect `interruptedTransfer` on the same instance and reconcile candidates by ID.

If a worker crashes, stop it before calling `inspectRecovery()`. Reconcile each applying ID against independent Session, model or application evidence. Call `recover({ generation, revision, dispositions })` with the observed values and a map of decisions. Use `retry` for untouched messages and `settle` for confirmed effects. Leave unknown outcomes blocked. Queue receipts cannot guarantee exactly-once external effects.
