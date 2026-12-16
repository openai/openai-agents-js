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
