# Agent Pattern Examples

This directory contains small scripts that demonstrate different agent patterns. Run them with `pnpm` using the commands shown below.

- `agents-as-tools.ts` – Orchestrate translator agents using them as tools.
  ```bash
  pnpm examples:agents-as-tools
  ```
- `agents-as-tools-structured.ts` – Use structured tool input with `Agent.asTool()`.
  ```bash
  pnpm examples:agents-as-tools-structured
  ```
- `agents-as-tools-conditional.ts` – Enable language tools based on user preference.
  ```bash
  pnpm examples:agents-as-tools-conditional
  ```
- `background-booking.ts` – Confirm a meeting before a worker saves it. The queue accepts a job but loses the acknowledgement. Retrying the save produces two deliveries and one saved row. This example uses an in-memory calendar, queue, and database and runs without an API key.
  ```bash
  pnpm -F agent-patterns start:background-booking
  ```
- `deterministic.ts` – Fixed agent flow with gating and quality checks.
  ```bash
  pnpm examples:deterministic
  ```
- `forcing-tool-use.ts` – Require a weather lookup on the first turn. By default, the SDK resets tool choice after the lookup so the model can answer without another call. Add `-t first_tool` to return the weather data directly or `-t custom` to format it in TypeScript.
  ```bash
  pnpm -F agent-patterns start:forcing-tool-use
  ```
- `human-in-the-loop.ts` – Manually approve certain tool calls.
  ```bash
  pnpm examples:human-in-the-loop
  ```
- `human-in-the-loop-server.ts` – Keep approval snapshots on the server and accept only owner-authorized decisions. This CLI simulates a client and server in one process; it is not an HTTP service. The store is confined to one event loop and requires a complete decision batch. Consumed requests cannot be retried, including after failure or cancellation. Production applications need authentication, request protections, bounded storage retention, atomic owner-checked consumption in shared storage, and recovery that reconciles tool side effects.
  ```bash
  pnpm -F agent-patterns start:human-in-the-loop-server
  ```
- `human-in-the-loop-stream.ts` – Streaming version of human approval.
  ```bash
  pnpm examples:streamed:human-in-the-loop
  ```
- `input-guardrails.ts` – Reject unwanted requests with guardrails.
  ```bash
  pnpm examples:input-guardrails
  ```
- `live-input.ts` – Queue a follow-up during a streamed run and publish only the last answer. This example uses a scripted model with tracing disabled and needs no API key. A queue belongs to one active run. Unread messages stay in memory across approval pauses and turn limits. Pass the queue again on resume or drain it with `takePendingInput()` after the run stops.
  ```bash
  pnpm -F agent-patterns start:live-input
  ```
- `llm-as-a-judge.ts` – Write and grade a story outline for up to five rounds. Stop when the judge approves it. If no outline passes, show the last draft as unapproved.
  ```bash
  pnpm -F agent-patterns start:llm-as-a-judge
  ```
- `output-guardrails.ts` – Block unsafe output using guardrails.
  ```bash
  pnpm examples:output-guardrails
  ```
- `parallelization.ts` – Run translations in parallel and pick the best.
  ```bash
  pnpm examples:parallelization
  ```
- `persistent-reasoning.ts` – Watch an analysis continue after a progress message, pause at a simulated reasoning deadline, and finish on a second worker. The scripted models run immediately without an API key.
  ```bash
  pnpm -F agent-patterns start:persistent-reasoning
  ```
  Both workers configure a 24-hour deadline. The application saves the paused `RunState`, restores it from trusted storage, and explicitly stages one renewal with `state.addInput([OpenAIResponsesModel.persistentReasoningUpdate()])`. Keep the update in the filtered model input. A renewal preserves the original turn limit.
- `runnable-citations.ts` – Preview answer text from a search tool and keep the citations returned by that tool. The scripted model and local search run without an API key.
  ```bash
  pnpm -F agent-patterns start:runnable-citations
  ```
  To connect a runnable, replace `demoStream` with an async generator that accepts `{ question }` and yields new answer text and citations in chunks or in one result. The tool sends text directly to `onText`. Treat that preview as provisional and discard it if `ask` fails. The example validates the citation fields but cannot verify that a source supports the answer.
- `routing.ts` – Route messages to language-specific agents.
  ```bash
  pnpm examples:routing
  ```
- `streamed.ts` – Stream agent output, both text and events.
  ```bash
  pnpm examples:streamed
  ```
- `streaming-guardrails.ts` – Check streaming output against guardrails.
  ```bash
  pnpm -F agent-patterns start:streaming-guardrails
  ```

## Runtime requirements

Use Node.js 22.18 or later within the 22.x line, Node.js 24.x, or Node.js 26 or later. The following commands execute TypeScript directly with Node.js: `start:agents-as-tools`, `start:agents-as-tools-conditional`, `start:agents-as-tools-structured`, `start:agents-as-tools-streaming`, `start:background-booking`, `start:deterministic`, `start:forcing-tool-use`, `start:human-in-the-loop-stream`, `start:human-in-the-loop`, `start:input-guardrails`, `start:llm-as-a-judge`, `start:output-guardrails`, `start:parallelization`, `start:persistent-reasoning`, `start:runnable-citations`, `start:routing`, `start:streamed`, `start:streaming-guardrails`.

## Sending live input from another process

See the [run input queue examples](../run-input-queue/README.md) to compare `addInput()` and `steer()` in regular and streamed runs. Choose in-memory delivery, SQLite, Redis Pub/Sub or Redis polling.

For just the final revision, run `pnpm -F agent-patterns start:remote-input sqlite stream` after building the SDK. Omit `stream` for a regular run. Replace `sqlite` with `local`, `redis` or `polling`. Redis needs a disposable primary. No OpenAI API key is required.
