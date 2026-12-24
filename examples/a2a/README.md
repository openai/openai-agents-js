# Call an A2A warehouse

Use `A2AClient` from `@openai/agents-extensions/a2a` to call an application-approved A2A 1.0 JSON-RPC service. Install `@a2a-js/sdk@^1.3.0` alongside `@openai/agents-extensions` in your application. The extension uses the official Part, Message, Task and AgentCard types. The client needs no server package or OpenAI API key.

## Run on loopback

Use Node 24 and pnpm. From the JavaScript repository root run `pnpm install --frozen-lockfile` and `pnpm build`. In a separate terminal, from an [Agents SDK for Python checkout with the warehouse example](https://github.com/openai/openai-agents-python/tree/80deee41e4bd6c40b640707853f8197756b584bb/examples/a2a/client), start the single-user demo with uv.

```sh
uv run --extra a2a --with uvicorn python -m uvicorn examples.a2a.client.server:app --host 127.0.0.1 --port 8754
```

Keep the warehouse on loopback. It stores simulated tasks in memory until you stop it. The JS examples share the local addresses in `warehouse.ts`. They are opt-in because they need a running peer. Run these commands from the JS root.

| Command | Expected result |
| --- | --- |
| `pnpm -F a2a exec tsx direct.ts` | A direct message reports 7 blue mugs. |
| `pnpm -F a2a exec tsx conversation.ts` | A new request in the same context reports 3 green mugs after 7 blue mugs. |
| `pnpm -F a2a exec tsx discovery.ts` | A copied card retains one skill and a lookup returns 3. |
| `pnpm -F a2a exec tsx authenticated.ts` | Separate demo labels for the private card and RPC return 7. |
| `pnpm -F a2a exec tsx structured.ts` | A data part selects the east warehouse. The JSON artifact reports 7 available. |
| `pnpm -F a2a exec tsx poll.ts` | Up to five reads retrieve a report of 10 mugs. |
| `pnpm -F a2a exec tsx cancel.ts` | Another client reads a working recount and explicitly cancels it. |
| `pnpm -F a2a exec tsx parallel.ts` | One request returns 7 while the closed site returns a failed task. |
| `pnpm -F a2a exec tsx reconcile.ts` | After a simulated lost cancellation reply, a fresh read shows TASK_STATE_CANCELED. |

## Choose the operation

Supply a fixed `rpcUrl` and either a same-origin `cardUrl` or a trusted `card` snapshot. The client checks the advertised endpoint before every RPC with a URL. A snapshot stays fixed until you replace the client. Use HTTPS outside loopback. Card requests are anonymous by default. Supply `cardHeaders` and `rpcHeaders` separately. RPCs use single-use request streams to prevent automatic POST replay on HTTP 421. Use a runtime and gateway that support streaming request bodies. An injected `fetch` must preserve the single-use body, honor the signal, avoid redirects and retries, and keep credentials scoped to the intended endpoint. Fetch implementations can buffer or decompress before exposing the body. The client rejects non-identity encodings, limits each exposed response to 1 MiB and limits each JSON-RPC request to 64 KiB.

Use `sendMessage` for a new request. Supply only the saved `contextId` to stay in a conversation. A reply with `parts` is a Message. A Task has an `id` and a status. Check the state even with `returnImmediately: true`. Use `getTask` with a stored ID or `refreshTask` with a task from this peer. Control polling and storage in the application.

Use `continueTask` only for INPUT_REQUIRED. The client reads the task first and carries forward its context. A supplied context also triggers a check before `cancelTask`. These reads cannot lock remote state. Serialize competing answers, authorize actions locally and check the returned state. Treat remote content as untrusted data. FAILED, REJECTED and CANCELED are task states. AUTH_REQUIRED needs separate handling.

Each operation has one deadline (`timeoutMs`, default 30000) and accepts a caller `signal`. Caller aborts propagate the signal reason and can leave work running remotely. The client never retries a send or issues an automatic cancellation. For `A2AError`, use `reason` to distinguish request, authorization, timeout, transport, protocol and remote failures. Check `outcomeUnknown` separately before deciding what to do about a write.

## Delegate through a function tool

With the same warehouse running, configure an OpenAI API key in your client environment. These examples make billable calls to `gpt-6.2-sol` with tracing disabled. Model results can vary.

```sh
pnpm -F a2a exec tsx tool.ts
pnpm -F a2a exec tsx stock-report.ts
pnpm -F a2a exec tsx reservation.ts
pnpm -F a2a exec tsx reservation.ts --lose-reply
```

The stock tool accepts a color and returns a validated count. Expect 7 blue mugs and a shortage of 5 when ordering 8 green mugs with 3 available.

Each reservation run prepares one simulated order. The app chooses the authorized task and context. Parallel calls are disabled and the run stops at the first tool result. The tool uses `errorFunction: null` so a failure reaches the application through `ToolCallError.error`. Default tool error handling can let the model issue another call. The normal run prints Reservation confirmed. The second run discards the confirmation reply and reads the original task to observe TASK_STATE_COMPLETED.

Persist the order, user, peer, context and task identifiers before confirming. If the reply disappears or the caller aborts, reconcile before taking further action. A waiting task alone cannot prove that a previous write failed. When the initial reply was lost before a task ID arrived, use a service-specific lookup with a saved business identifier or stop for manual review. Reusing a messageId alone does not guarantee deduplication.

## Recover a lost first reply

If the first reply never arrives, the client may have no task ID for `getTask()`. [recovery.ts](recovery.ts) shows how a service can look up an order using identifiers the client saved before sending it. After building the workspace, run the example on Node 24. It uses a scripted agent and a temporary SQLite database and needs no server or credentials.

```sh
pnpm -F a2a exec tsx recovery.ts
```

```text
Recovered without resending: Reserved 2 blue mugs.
Reservations after replay: 1
Recovered from receipt: Reserved 2 blue mugs.
Needs review: order-9
```

The service gets the owner from its authentication layer, simulated here by a fixed user. Before the agent runs, one SQLite statement binds the owner, context ID and message ID to a task ID, quantity, revision and worker. The service passes that task ID to `A2AExecutor` through `RequestContext`. The A2A task store is in memory. The application keeps its own request records and warehouse receipts on disk.

The example discards the first reply, reopens the database and looks up the result using the same owner, context ID and message ID. A separate replay demonstrates that the reservation count stays at one. Changing the quantity or revision under the same key fails before the agent runs.

The service saves only completed replies. A failed tool may already have reserved stock, so unresolved orders stay `WORKING`. That status alone tells you neither whether a worker stopped nor whether the warehouse accepted the order. Call `recover()` only after a supervisor confirms that the specific worker has stopped.

| Evidence for that worker's unfinished order | Action |
| --- | --- |
| Dispatch never started. | Allow a new worker to claim the same task on replay. |
| The warehouse saved a receipt. | Restore the completed result without running the agent again. |
| Dispatch started but no receipt is available. | Keep the order pending for manual review. |

The [restart tests](recovery.test.ts) exercise all three cases. For an external warehouse, check its own records before retrying. A local transaction cannot establish whether a remote write succeeded.

## Expose a local agent

Run `pnpm -F a2a exec tsx executor.ts` after building the workspace. This in-process example needs no warehouse server or credentials. The official JS handler streams task events, including "Checking stock" and a final artifact containing "7 blue mugs". Replace the scripted model with your own configured agent for real work.

Pass `new A2AExecutor(agent)` to the official `DefaultRequestHandler`. The default mapping joins decoded text and JSON parts with newlines and returns a text or JSON artifact. Use `inputMapper(message)` for other initial inputs and `outputMapper(result, request)` to choose your own accepted media types and complete artifacts. Each artifact needs a unique ID within the task. Only publish information intended for the caller.

With the `@a2a-js/sdk` 1.3.0 JSON-RPC handler, send a nullable value inside an object, for example `{ "data": { "value": null } }`. The handler decodes `{ "data": null }` as a part with no content before the executor or `inputMapper` sees it. The default mapper fails a new task before preparation. On an approval follow-up, the task stays in `INPUT_REQUIRED` and the executor skips `claim`.

The handler can save the empty part in task history. If you later cancel that task, `A2AClient.cancelTask()` can report a protocol error while reading the history even if cancellation succeeded. Call `getTask()` to confirm the outcome before retrying.

With the default output mapper, omit `acceptedOutputModes` or include `text/plain` or `application/json`. If none of the requested formats are supported, a new task fails before preparation. A paused task stays in `INPUT_REQUIRED` without consuming the approval. Send a follow-up with a supported format on the same task.

Use `prepare(request)` to select application context, session and Runner listeners per request. Wrap a context or hook factory in `withPublisher` to send progress or complete artifacts synchronously during the run. Pass a Session instance in `session`. Resolve lookup keys and await asynchronous setup in `prepare`. Keep publisher factories synchronous. The executor enables cooperative cancellation on every non-streaming run, including approval resumes. While the executor is active, cancellation stops new publications. Callers can see `CANCELED` before cleanup finishes. Cancellation cannot undo tool effects or stop a write that has already started.

When a parallel tool fails, the task stays `WORKING` while the Runner waits for sibling tools to finish cleanup. A tool that ignores its abort signal can delay completion indefinitely, even past its timeout. An unhandled failure then produces `FAILED`. A parent agent that handles a delegated agent's error can still return a result and finish with `COMPLETED`. If the handler accepts cancellation during cleanup, the task stays `CANCELED` when Runner exits.

Drain `sendMessageStream()` through completion or interruption even if a downstream client disconnects. In @a2a-js/sdk 1.3.0, stopping iteration stops the handler from storing subsequent events while the run can continue. If you only need the task ID, use `sendMessage()` with `returnImmediately` and poll the task.

In `@a2a-js/sdk` 1.3.0, the handler can accept cancellation after the executor finishes but before the handler stores the last event. The stream can still deliver a buffered `COMPLETED` or `FAILED` event for a task stored as `CANCELED`. If cancellation races with delivery, drain the stream and use `getTask()` to determine the final task status. Check application side effects before retrying. Services that require the stream and store to agree must coordinate cancellation through the final store update.

### Approval boundary

Authenticate and authorize before dispatch. With `@a2a-js/sdk` 1.3.0, check the decoded message role before calling `DefaultRequestHandler.sendMessage()` or `DefaultRequestHandler.sendMessageStream()`. Reject any message whose role is not `Role.ROLE_USER`. The handler can save a follow-up in task history before `A2AExecutor` checks the role. Without this check at the service boundary, caller-supplied text can appear in history as an agent message.

Serialize sends per task through the handler's final store update, including across workers. Keep private data out of messages and task history. Use the same in-process bus manager for execution and cancellation. Route cancellation to the worker owning the run.

The default handler retains the event bus at an approval pause. The executor uses it to detect cancellation while the handler saves a follow-up. After canceling a paused task, clean up the retained bus once all pending sends settle.

Serialize cancellation of a paused task with follow-up dispatch if you replace the bus, route the follow-up to another worker, or set `taskPushNotificationConfig` on a streaming follow-up. A replacement bus loses the cancellation signal. In SDK 1.3.0, the stream can receive a cancellation status before its initial task event while the handler saves push settings, causing a stream error. You can also configure push notifications separately.

If tools require approval, supply an `approvals` handler. Without one an interruption fails the task. In `save(request, state)`, privately persist the checkpoint for the authenticated owner, task, context and current approval generation before returning. Check task liveness and expire stale or canceled checkpoints in your service. In `claim(request, context)`, restore only trusted state, apply the authorized approval or rejection and atomically claim that generation before returning the state. To bind a fresh runtime context, use `RunState.fromStringWithContext(agent, snapshot, new RunContext(context), { contextStrategy: 'replace' })`. Return the restored `RunState` itself. A serialized checkpoint fails the task before it can become model input. The resumed Runner uses the context in the returned state. Never treat a message as an approval.

Follow-ups must contain nonempty text or JSON. They trigger an approval check and never become a new model turn. Return `null` only while awaiting a decision. Keep preparation repeatable because it runs before every claim, even while approval is pending.

During approval resumption, throw `A2ARetryableResumeError` from preparation (including publisher factories and hook registration) or `claim` only if no decision was consumed and both steps can safely run again. The task stays in `INPUT_REQUIRED` with a generic retry message. Other preparation and claim errors fail the task, including unknown claim outcomes. The exception has no special effect on new tasks or after a successful claim. The executor never retries or releases a claim automatically. Resolve conflicting sends before dispatch and reconcile uncertain operations in the application.

For example, a warehouse can reserve stock before the approval store fails to save a new checkpoint for shipping. Throw from `save` if the checkpoint cannot be stored. The task reports `FAILED` and the executor never reuses the reservation approval. Check the original order in the warehouse before submitting new work.
