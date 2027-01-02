# @openai/agents-core

## 0.26.0

### Minor Changes

- db033d9: fix(session): Defer manual Responses compaction even with force when function results or hosted MCP approval responses are pending (openai/openai-agents-python#7023).
- 807221b: feat: switch the default OpenAI model from `gpt-5.6-luna` to `gpt-6-luna` and leave Responses reasoning effort to the API
- d63ca82: fix(sandbox): protect UnixLocal and Docker mounts during snapshots and restore. Live Docker workspace hydration with nested mounts now requires Python 3 in the container (#3083)

### Patch Changes

- fbf4a5c: fix(core): reduce memory use when `applyDiff` edits files with many unchanged lines
- 3a00b0c: fix: default reasoning effort to `none` for sampling requests on the default `gpt-6-luna` model in Responses and Chat Completions (openai/openai-agents-python#7036)
- c95141f: fix(core): preserve named sandbox snapshots and incoming checkpoints when resumed runs fail
- c751043: fix(agents-core): Prevent saving RunState while a failed streamed input write still needs reconciliation with the same Session (#3054, openai/openai-agents-python#6894).
- 3919d9e: fix(sandbox): Recommend explicit ripgrep search paths and clarify the default PTY behavior (#3201).
- cd821ee: fix(openai): preserve omitted session history during manual Responses compaction after item references or history overrides
- 1461aab: fix(core): Keep all items from the handoff turn in newItems when a run resumes after tool approval (openai/openai-agents-python#6883).
- 74d508b: feat(sandbox): opt into restoring named remote snapshots on UnixLocal and Docker creation with `restoreOnCreate` and signal missing snapshots with `SandboxSnapshotNotFoundError` (openai/openai-agents-python#7100)
- e464c38: fix(agents-core): Reconcile failed streamed compaction input replacements on live resume and block unsafe RunState saves (#3054, #3082).
- 09bddda: fix: prevent resuming a cancelled server-managed stream when doing so would resend a function result after the final response arrived (openai/openai-agents-python#7104).
- 9a28b49: fix(core): Keep completed tool calls and results in the session when a stream is cancelled (#3170).
- 8a02f70: feat(core): add `Runner` option `inputGuardrailInputFormat` to pass strings as user message arrays to initial input guardrails (openai/openai-agents-python#6951)
- 441e7e5: fix(deps): bump tar from 8.1.1 to 8.1.2
- dddabc5: fix(sandbox): reject conflicting remote snapshot IDs before saving UnixLocal or Docker handoff workspaces. Omit the ID to let the store allocate a separate snapshot for each workspace.
- dcffcda: perf(sandbox): speed up UTF-8 truncation of large command outputs
- 331c69f: fix(core): Reconcile failed Session writes at the first streamed approval pause (#3198).
- f001251: feat: support live follow-ups and steering with in-memory, SQLite, Redis and custom remote run input queues (openai/openai-agents-python#6777, openai/openai-agents-python#7024)
- 8f58b19: fix(sandbox): skip non-UTF-8 SKILL.md files during lazy local skill discovery (openai/openai-agents-python#7000)
- 9484f7f: feat(core): report per-agent model calls, usage and local tool starts to tracing processors (openai/openai-agents-python#6993)
- f8bcc2d: fix(core): Recover new approvals after a resumed Session append fails without repeating tool calls (openai/openai-agents-python#6976). Checkpoints with a new approval continuation or unpublished approvals require a RunState 1.29 reader.
- 8825126: fix(core): omit strict null placeholders before Zod coercion in optional tool parameters, including unions and intersections (#3273)
- e44e9f8: fix(core): preserve literal trailing carriage returns in V4A diffs and freeform sandbox patches
- dd3a5a7: fix(core): preserve CommonJS and UTF-8 skill fingerprints with the hashing update and reduce large-output truncation overhead
- 1106c60: feat(core): restore approvals for custom handoff destinations declared with targetAgents (openai/openai-agents-python#7046)
- 58665d5: fix(core): prevent resuming paused runs after a failed sandbox save
- d89d268: fix(tracing): Record input and output guardrail decisions under function tool spans (openai/openai-agents-python#6880).
- 1f0a3af: test(sandbox): shorten rollback test names, speed up Docker cases and tolerate slow Git and Python startup
- 5b2b8cb: fix(core): allow RunState.addInput before function tool approval when a handoff takes precedence over tool finalization
- faa9666: fix(sandbox): check remote snapshot ownership across nested agent tool branches on resume
- 1935d34: fix(sandbox): honor client and per-run snapshot settings in runner-created UnixLocal and Docker sessions (#3258). Review these settings before upgrading. A fresh run can overwrite a fixed remote snapshot ID without loading its files first. Set `restoreOnCreate: true` to load existing files. Docker cannot restore a workspace from a serialized `RunState` saved with `noop` because no snapshot was created.
- 7a15131: fix(core): Honor reasoning ID omission for Session history on resume (openai/openai-agents-python#7105). Checkpoints tracking these IDs require a RunState 1.29 reader and must be saved with `state.toString()` or `JSON.stringify(state)`.
- fb46d9b: fix(core): Require the MCP client so Node.js imports work when optional dependencies are omitted (#3204).
- 803f99f: fix(core): allow tools to append deferred input and avoid replaying completed calls on resume (openai/openai-agents-python#6752)
- 9205cb7: fix(core): reject stale Session history when recovering an unacknowledged append
- d23cf2c: feat(core): Add `RunToolApprovalItem.getPreparedArguments()` to review normalized function arguments without saving them in RunState (openai/openai-agents-python#7133).
- d3c71dc: fix(core): Preserve turns saved by overlapping runs on the same session during server-side compaction (#3221).
- 7c2b7b6: fix(core): reject ambiguous handoff destinations when restoring a pending Session write (openai/openai-agents-python#7079)
- 9a6f330: fix(sandbox): reject nested approval resumes when separate workspaces reference the same saved ID in the same remote snapshot store.
- 7f24b17: fix(core): preserve replaced lines' original line endings in mixed LF and CRLF files with `applyDiff` (openai/openai-agents-python#6889).
- 30f1ea7: fix(sandbox): persist consolidated memory, generated skills and live edits to the configured memory store (#3231)
- 7116f66: fix(sandbox): Correct the line count in truncated output ending with a newline (#3150).
- c555e6a: feat: Support persistent reasoning progress, deadline checkpoints, and explicit resume
- 93cbd81: fix(sandbox): preserve queued PTY output when a command exits
- 5c83c6c: feat(agents): add direct skills and plugins with scoped resources and scripts

  UnixLocal and Docker now wait for pending writes and remove the new workspace if staging fails.

- a87f015: fix(core): preserve Zod constraints when optional fields trigger schema fallback (#3214)
- 9150021: perf(core): Index tool calls and outputs by agent and call ID to speed up RunState checkpoints and tool completion tracking (#3065, #3069).
- 27ea68f: fix(core): reject ambiguous RunState owners after a default model update
- 1a105af: test: Seed sandbox runner snapshots in memory to avoid redundant workspace setup.
- 95ed28f: fix: update tar to 8.1.4 for Docker sandbox archives.
- 039041f: fix: update tar to 8.1.3 for PAX record parsing fixes.
- b4a3e4b: fix(core): Save completed tool calls and results to the Session when a run reaches maxTurns (#3187)
- 4a259fb: fix: allow repeated automatic Responses compaction while preserving earlier history and recording usage when response processing fails (#3167)
- 92280bc: fix(core): replay assistant messages without stale IDs when removeAllTools removes their reasoning
- efde39f: fix(core): preserve nested approval decisions for namespaced agent tools across RunState restoration (#3075)
- d069ae2: fix(core): Filter resumed timing records from handoffs without duplicating session history
- 38b2598: fix(deps): update tar to 8.1.12 for sandbox archive encoding
- 47e0df6: fix(core): preserve sandbox checkpoints when resumed runs fail
- 9379eb8: fix(sandbox): verify Blaxel Drive mounts, reject paths Blaxel cannot list, and preserve cleanup across live Runner resumes (openai/openai-agents-python#6686)
- 0b62078: fix(core): avoid saving copied history again when `sessionInputCallback` reorders object keys (#3212)
- 5c00c6e: fix(core): keep sibling sandbox approval checkpoints separate when agent tools share a named remote snapshot. On approval resume in a turn with multiple agent tools, only a workspace already using the configured ID can reuse it.
- 7c3cc63: fix: keep local PTY output flowing and preserve input order during large writes
- 0d74678: fix(core): give each guardrail its own user message for initial and queued text with `inputGuardrailInputFormat: 'input_items'` (#3133)
- 9dfa15c: fix(core): Ask callers to check for tool side effects before starting a new run when unfinished tool work blocks recovery (openai/openai-agents-python#7010).
- b3c26af: fix(core): Preserve named remote snapshots during fresh sandbox failures, cancellation, and pending Session approval writes.
- 72bc6bf: fix(core): restore saved runs stopped before the handoff destination responds (#3168)
- 8ec19a2: test(core): cover stream cancellation during computer disposal (openai/openai-agents-python#6923)
- dd8868c: fix(sandbox): reject ambiguous remote snapshot restores for pending sibling agent tools
- 8c4487f: fix(sandbox): show effective mount paths in manifest descriptions and agent instructions
- 6251c52: fix(sandbox): avoid splitting surrogate pairs when truncating unread process output in UnixLocal, Docker, and Modal
- 3d8d1b6: fix(core): prevent overlapping memory runs from hanging on a shared sandbox session (#3215)
- 12545a8: fix: update tar to 8.1.10 while preserving the workspace dependency graph
- 56a1f49: fix(deps): update tar to 8.1.5
- 40732e9: fix: update tar to 8.1.6 for strict checksum parsing and signed-checksum compatibility.
- 688190b: fix(deps): bump tar from 8.1.6 to 8.1.7
- 4216fdf: fix(deps): bump tar from 8.1.8 to 8.1.9
- 5a10259: fix(core): recover resumed Session appends after a competing write finishes
- 7035010: fix(core): preserve sandbox snapshots when resumed sessions fail to start
- 67c2a3a: fix(core): Preserve `this` when evaluating `isEnabled` on configured function tools and their namespace copies.
- 3a640fa: fix: Preserve lifecycle and stream typing with Node.js 26 development types.
- f367fa8: fix(deps): update compatible dependencies while retaining supported docs, Expo, Daytona, and Modal versions.
- 2e1491f: fix(core): keep nested sandbox checkpoints separate when parent and child workspaces share a remote snapshot ID
- 5f1babc: fix: Require hosted MCP servers for pending nested approvals and allow completed approvals to resume without their original servers.
- 224fd39: fix(core): preserve named remote snapshots when a resumed workflow creates its first sandbox and then fails or is cancelled.

## 0.25.0

### Minor Changes

- 825a3d9: fix(mcp): Align strict local MCP approvals and input guardrails with dispatch while preserving explicit nulls. Reject unverifiable requests or restore again to review them. The SDK blocks changed arguments after approval. Upgrade workers before sharing RunState 1.28 checkpoints for tool-level approvals with null arguments and save them with state.toString() or JSON.stringify(state) (openai/openai-agents-python#6830).

### Patch Changes

- 4ee7865: fix(core): Isolate computer creation and cleanup across runs sharing a context (openai/openai-agents-python#6856).
- 6f259ac: fix(openai): Explain how to replace saved prompts in agent configuration and Chat Completions diagnostics.
- e5a3a6e: feat(core): add opt-in cooperative cancellation to non-streaming runs
- ffa3a8a: fix(deps): bump tar from 8.1.0 to 8.1.1
- 943aca0: docs(core): clarify that the sending agent emits `agent_handoff` with the receiving agent as `nextAgent` (openai/openai-agents-python#6726)
- e6ecda0: fix(agents-core): preserve streamed run failures during cleanup and reconcile failed input appends on live resume, including plain text in Conversations (openai/openai-agents-python#6831, openai/openai-agents-python#6775, openai/openai-agents-python#6771)
- 89b6170: feat(tracing): Let integrations inspect registered trace processors and remove their own instances without shutting them down, following openai/openai-agents-python#6688. Use `supportsTraceProcessorManagement()` before registering if an older SDK may have installed the global provider.
- dd57782: test(core): cover patch result and hosted MCP approval delivery after serialized resume (openai/openai-agents-python#6862)
- f207890: fix: improve tool tracing, session cleanup, and approval handling across SDKs
- d0a1dfd: feat(core): Identify terminal model and guardrail failures with `StreamedRunResult.failureStage` (openai/openai-agents-python#6727).
- ffb0c77: fix(core): reject equally strong matches across repeated anchors in applyDiff (openai/openai-agents-python#6861)
- 3ec770d: fix(core): recheck pending shell and apply_patch tools on approval resume

## 0.24.0

### Minor Changes

- 23366d1: fix(sandbox): replace in-container Docker storage mounts with create-time volumes or trusted host binds in a fresh session (openai/openai-agents-python#6189)

### Patch Changes

- e3ac5dc: docs: correct runner model settings precedence documentation (#2950).
- 08907ec: fix(retries): Read retry delays and OpenAI retry advice from custom fetch implementations such as Undici (#2898).
- 3b9207f: fix(deps): bump tar from 8.0.4 to 8.0.5.
- 1f4590c: docs(agents-core): Clarify that `toTextStream()` can include intermediate messages. Await `completed` and read `finalOutput` for the final answer.
- 149e519: test(sandbox): make Docker permission tests portable across bind mounts
- 6023ef2: fix(sandbox): select the newest raw memories across UTC offsets (openai/openai-agents-python#6066)
- 2492a13: feat(mcp): Set `mcpConfig.toolNeedsApproval` to `true` on an agent to ask for approval for each local MCP tool call. Pass a callback to select which calls need approval. Upgrade all workers before enabling the policy. If the listed tool changes, start a new run. Restore the pending run before approving a call. Saved approvals cannot authorize these calls (#2903).
- 28cdd2a: feat(tracing): Let processors opt in to function tool call IDs, following openai/openai-agents-python#6526.
- 20ddcb8: fix(mcp): Renew expired Streamable HTTP sessions on the next request after pending calls finish. The SDK refreshes tool definitions before calling a tool and never replays the failed request (#2897).
- 082b4f5: fix: Require rediscovery of changed callable-filtered MCP tool definitions after session renewal.
- 57aa3a0: fix: enforce consuming agent approval policies on prefetched MCP tools and forward the approved definition through resumed calls.
- 828aa96: fix(tracing): omit nonnumeric usage from redacted Chat Completions failure spans and exported runner counters without changing usage accounting.
- 0e60824: fix(openai): stop on non-streaming text Chat Completions responses with no choices and count failed requests across ESM and CommonJS (#2910).
- 5d5057c: fix(sandbox): preserve skill descriptions that start on the next line.
- d93b7b5: fix(tracing): Record cancellation on tool spans that would otherwise have no error, following openai/openai-agents-python#6451 and openai/openai-agents-python#6536.
- 466eb1d: fix(sandbox): omit missing eager skills from automatically generated instructions
- 57df016: feat: opt in to destination input guardrails on handoff (openai/openai-agents-python#6291)
- d860dd6: perf(core): skip unused function tool custom data copies (openai/openai-agents-python#6217)
- 429ee0b: fix(deps): bump tar from 8.0.5 to 8.1.0
- 461d01b: perf(core): skip sandbox agent indexing for runs without sandbox configuration or saved sandbox state (openai/openai-agents-python#6188)

## 0.23.2

### Patch Changes

- ab6167e: fix(deps): update SDK dependencies and preserve filesystem snapshot timeouts and nonexpiring images with Modal 0.7 and 0.11.
- 1e6f260: fix: preserve replayed user messages when an input guardrail forwards its input to another agent after standalone compaction.
- 735ee42: fix(build): Preserve ESM and CommonJS SDK builds and declarations with TypeScript 6.
- 11fa1d1: fix(tracing): When tracing or a span is disabled, the debug logger gets a fixed message. It no longer receives trace objects, span objects, or creation options.
- c47bb2d: fix: prevent stack overflows when tool parameters use recursive Zod object getters (#2883)
- 0992265: fix: let callers opt into replaying retained user messages from standalone compaction on fresh runs with the same session wrapper (#2851)
- 9558baa: fix: skip automatic compaction after replaying retained user messages when the saved history already exceeds maxRollbackItems (#2851, #2855)
- 8fde5ee: fix(sandbox): Record the exit code on a Unix local shell span when a command run without a TTY exits normally. The span for the call that collects the result gets the code. Thanks to @aikins01 for the report and polling tests (#2183).
- f2abc2c: fix: keep cached MCP tool lists separate when generated server names collide under the default cache key (#2846)
- 85a13c3: fix(deps): update tar to 8.0.4
- b6570db: fix: update the tar dependency to 8.0.3.
- 02e97a0: fix: update the tar dependency to 8.0.2.
- 6653c6c: fix(core): expose hosted MCP request arguments on RunToolApprovalItem

## 0.23.1

### Patch Changes

- 5c708cf: feat(core): Pass the tool call ID to apply_patch editors, including the sandbox function fallback (#2094).
- dad5f76: fix(core): Require `@modelcontextprotocol/client` ^2.3.0 for its default redirect restrictions in SSE and Streamable HTTP (#2794). Modern tool listing stops on a repeated cursor only when the tools also repeat. If the tools change, listing continues and can hit `maxListPages`. Legacy clients still reject repeated cursors.
- 90fc5e5: fix(mcp): Keep refused redirects out of tool discovery traces and tool output. Redirect errors now report the operation and HTTP status without the response body, reason phrase or destination. HTTP errors keep their SDK code and status (follow-up to #2794).
- fb98a1f: fix(core): Preserve response-level `providerData` in `rawResponses` for streamed runs (#2808).
- d8ecae1: docs(core): Clarify when the runner uses an agent's model or the runner default (#2707).
- 8720442: fix: Preserve exact tool approval decisions when changing defaults, including saved runs.
- 93f5dc6: fix(realtime): honor OPENAI_AGENTS_DISABLE_TRACING for Realtime API tracing (#2768)
- c8eb1d7: fix(core): stop model retries once a parallel input guardrail has tripped (#2770)

## 0.23.0

### Minor Changes

- ccceb64: fix(sandbox): require current trusted manifests when restoring environment values and reject unbound persisted secret references

### Patch Changes

- 5bd88d8: fix: keep nested approvals from `Agent.asTool()` when a `customOutputExtractor` is set by skipping the extractor until the nested run completes (#2099).
- 31ca2f0: fix(tracing): keep logging valid spans when the console exporter skips an unserializable span (#2383)
- efe1bde: Update compatible dependencies and preserve nested response usage details with the existing bounded schema.
- 57d891f: fix(session): defer automatic compaction for pending shell, apply_patch, and computer approvals (#2784)
- 78b7d5d: fix(core): end owned traces when the traced operation throws
- 32e078b: fix(core): Respect `maxBatchSize` when flushing traces or shutting down the batch trace processor.
- 90a6b52: fix: preserve sandbox permission checks in macOS test fixtures.
- 3262619: fix(core): Allow MCP server names and custom tool cache keys such as `constructor` and `__proto__` during discovery and invalidation.
- 049dbb3: fix(core): retain redacted tool results in session history after out-of-order approvals
- d8ae689: fix: require replay-safety evidence before retrying hosted MCP requests
- ad5567d: fix(core): preserve completed sibling results and callback values on approval resume (#2267)
- 63db723: fix(core): do not emit agent_tool_end when an input guardrail stops a function tool before agent_tool_start (#2101)
- f096f03: fix: Stream function-tool input to AI SDK UI as arguments arrive (#2317).
- 624e535: Preserve permission checks in macOS test fixtures.
- a5dc41f: fix(core): refresh cached MCP tools after invalidation by server name
- fbc3175: fix(core): release pending and replaced stdio and SSE MCP connections without closing a newer client
- 704b121: fix(core): Block retries of timed-out streams when the provider explicitly marks replay as unsafe.
- 7e73b67: fix: preserve rejected tool results on session resume and cancel pending AI SDK UI stream reads
- 28b6f80: fix(core): close SDK-owned sandbox sessions when startup fails
- b9d6542: fix(core): allow overlapping tool listings on sessionless Streamable HTTP MCP servers (#2047)
- 7e17ce6: fix(core): skip shell and apply_patch actions cancelled before execution
- 4abbb83: fix(openai): snapshot appended messages before queuing compaction session writes
- ebcef75: fix(core): exclude assistant commentary from structured final output (#2095)

## 0.22.0

### Minor Changes

- be4f1f9: fix: Preserve bounded JSON usage metadata and reuse OpenAI wire types; breaking types require narrowing usage details, Realtime image content, nullable MCP descriptions, unknown schemas/tracing metadata, and optional transcription breakdowns; saved states retain schema 1.23 when compatible and use 1.24 for richer metadata or newer nested runs.

### Patch Changes

- 50f6b68: fix: refresh compatible SDK, toolchain, and example dependencies
- 9b33d73: fix: materialize resources added to running Docker sessions inside the container with the sandbox user's permissions and enforce resource copy limits.
- c1fd369: feat: Expose MCP discovery annotations on converted function tools for application use.
- 409df96: fix(session): defer automatic Responses compaction for pending tool approvals
- 52fcb57: fix: allow sandbox clients to prepare manifest environments in their execution context (#2077).
- c1764e7: fix(agents-core): Resume guarded terminal tool runs after a nested approval.
- 7589b9c: fix(sandbox): validate workspace archives before replacing existing files
- 56e5365: fix(openai): Default reasoning effort to `none` for function tools and handoffs on the OpenAI Chat Completions API with `gpt-6-sol` and `gpt-6-luna`, matching openai/openai-agents-python#5420.
- 3fdc610: fix: remove retry advice from the default tool error message (openai/openai-agents-python#5632)
- a6cc47e: feat(tracing): Expose offered Chat Completions tool definitions on generation spans when sensitive data capture is enabled. Custom processors and custom export destinations can inspect the definitions. Hosted OpenAI trace exports omit them.
- 6da8df7: feat(core): allow source agents to recover from handoff invocation errors (openai/openai-agents-python#5418)
- ef68227: fix: Reject unfinished official Chat Completions streams and describe missing stream completion (openai/openai-agents-python#5211, openai/openai-agents-python#5457).
- 85e7d05: fix: preserve edited files during case-only moves in the UnixLocal sandbox
- 35b24d7: Update Zod to 4.6.6 while preserving saved guardrail checkpoints with omitted metadata.

## 0.21.0

### Minor Changes

- 989513a: fix: Preserve bounded nested numeric token usage breakdowns across streamed runs, usage accounting, and saved run state (schema 1.23, with backward reads of earlier snapshots; #2082); usage detail values now require narrowing to numbers before arithmetic.
- 7b05470: feat: Remove the Runloop sandbox provider and its public API; see the [migration guide](https://github.com/openai/openai-agents-js/tree/main/examples/sandbox/extensions#migrating-from-runloop) for supported alternatives.

### Patch Changes

- 976579e: fix: recognize GPT-6 Astra, Sol, Luna, and GPT-6.1 Sol in sandbox dynamic compaction thresholds (#2068).

## 0.20.0

### Minor Changes

- 836cb50: fix: default automatic MCP tool discovery to 64 pages; set maxListPages explicitly for larger listings
- 8ee5055: fix: Require trusted Python 3 for UnixLocal file operations and reject disabled protection. Honor `runAs` for file tools and replace edited files without modifying other hardlinks. Updates now require writable parent directories and preserve ordinary permissions and ownership.
- 8567e09: fix: count model calls after approval resumes toward maxTurns; callers needing a follow-up model response at the limit must increase maxTurns.

### Patch Changes

- 40f7de2: fix: redact unchecked terminal tool output in cancelled session checkpoints while preserving completion history; defer validation for caller-owned RunState resumes
- 05241c7: fix: preserve hosted MCP discovery provenance across tool identity collisions and session reuse; older namespace-only history requires rediscovery.
- 4137680: fix: recognize namespace-shaped tool search discovery for deferred hosted MCP calls (#2044).
- b89905c: fix: Preserve computer tool initializers and serialize each run's resolved computer across overlapping runs.
- d8fa6c3: fix: Warn when computer calls have pending safety checks without an onSafetyCheck handler, and clarify the callback's opt-in behavior.
- 9e32e88: fix: Bound streamable HTTP session termination by the client session timeout and cancel stalled cleanup requests.
- 2f3591b: fix: preserve sticky permission bits through manifest normalization and local and remote materialization, and reapply manifest sticky intent to restored Unix-local and Docker snapshot directories

## 0.19.0

### Minor Changes

- 39d5e9e: fix: bound agent tool streaming callbacks to 1024 pending events by default, with onStreamMaxPendingEvents to adjust the limit or restore unlimited buffering with null.
- f0f3066: fix: reject started checkpoints without completed initial input validation, including older snapshots without completion evidence; restart with the original input and context.
- aeef9e1: fix: bind resumed MCP calls to their original recipients and require a fresh run for historical pending function calls without recipient provenance.
- 39decd7: fix: bind conditional tool approvals to isolated normalized execution input in core and Realtime, re-evaluate current policies on durable approval resumes, reject uncopyable normalized values before conditional approval, and preserve invalid-input handling (#1914, #1915).
- 3515c29: fix: redact default function-tool and Realtime approval parse failures; require explicit invocation policy for sensitive error traces and clarify when custom errorFunction feedback applies.

### Patch Changes

- c55d64d: fix: add an optional rollback item budget for Responses session compaction.
- c345409: feat: add optional page limits for automatic MCP tool listing
- a0b1c6f: fix: Preserve current permanent function approval decisions when restoring nested runs from saved state.
- 9c94138: fix: honor the invoking Runner's sensitive-data tracing policy in Codex spans, including mixed CommonJS and ESM applications.
- c3e02d2: fix: Refresh cached sandbox application tools and preserve public agent identity in tool filters.
- f80c91c: fix: Preserve guarded final outputs, including empty strings, in default Agent.asTool output extraction.
- 3949bb1: fix: Apply static MCP tool filters when discovering tools without full agent and run context.
- 186f6ec: fix: Trim local workspace logical path separators in linear time.
- fdaf0a6: fix: handle MCP tools from one server whose names normalize to the same function tool name
- 817161d: build: Generate package metadata with native Node.js TypeScript support.
- 20e5946: chore: Run PTY signal regression tests with native Node.js instead of the tsx CLI.
- ec8bb33: fix: Preserve post-construction agent storage settings through model requests and cloning.
- 9623a22: fix: preserve multiline skill frontmatter descriptions and keep nested fields out of skill index metadata.
- 58844c7: fix: Withhold unvetted final assistant output from session history when output guardrails fail to complete.
- d0e5d43: fix: Keep parent transport overrides out of agent tool runs with an explicit Model while preserving common settings and explicit child overrides.
- 2127475: fix: preserve stored history excluded from the latest successful model exchange during automatic compaction.
- b9a4fb8: fix: respect sensitive-data trace settings for escaping tool callbacks.
- 7f135af: fix: update compatible runtime and development dependencies.
- ee65014: fix: Reject read-only host binds combined with privileged in-container Docker storage before provider or filesystem effects.
- 00eef0c: fix: Reject selected handoff input filters with server-managed conversationId or previousResponseId before handoff side effects; use client-managed history or a Session without continuation options instead.
- 218a2b8: fix: snapshot configured tool candidates during asynchronous enablement so in-place array changes do not duplicate or skip tools.
- 8ac97df: fix: Reject computer calls without aborting the run when onSafetyCheck explicitly returns false.
- 96aa754: fix: respect sensitive tracing settings for computer safety-check callback errors and enclosing run-span error names.
- 7efc536: fix: update compatible workspace dependencies while preserving supported provider and Expo versions.
- 8a26e30: fix: Serialize hosted MCP approval tool references without live configuration.
- 4ef9008: fix: Preserve cached MCP tools for unrelated servers with colon-suffixed names when invalidating another server's cache (#1976).
- f507590: fix: accept deferred hosted MCP listings before tool-search results (#1978)
- d187747: fix: Apply current MCP tool filters on every lookup while reusing cached tool discovery.
- fc2d2a4: feat: allow configuring phase-two memory consolidation turns.
- 0bdea85: fix: Compute sandbox parent paths in linear time while preserving existing path semantics.
- a9b543b: fix: preserve prompt formatting when rendering large multiline skill descriptions.
- 06bbcc0: chore: migrate tracing test mocks to Vitest 5.

## 0.18.0

### Minor Changes

- 064fcb2: fix: protect UnixLocal file/editor operations with optional auto/required/off Python support, and run Docker file APIs inside a running container with GNU utilities and mounted path grants; Docker editor updates enforce a 10 MB source limit.

### Patch Changes

- b665b0e: fix: recover unloaded deferred calls through opt-in model-visible errors and built-in client search, with required Responses wire defaults, live source-Agent ownership, and server-side search preserved for deferred hosted MCP tools (#1855).
- 19d0b5f: fix: capture the final computer screenshot once per action batch (#1735)

## 0.17.2

### Patch Changes

- 8d1f019: fix: preserve explicit settings for GPT-5-and-newer models and concrete model instances, default gpt-6-astra reasoning to low, and use adapter-declared prompt model selection when applying implicit defaults (#1849).

## 0.17.1

### Patch Changes

- dd1becb: feat: allow labels on Docker sandbox containers
- 0b94437: fix: detach source usage records during aggregation
- d7ed6b2: feat: allow custom messages for output guardrail-blocked tool results
- b09622f: fix: deduplicate MCP server ownership and refresh active server state after close
- 6721ccd: fix: isolate cached MCP tool definitions from caller and filter mutations
- c15c3ac: fix: correct typo in agent tools JSDoc comment
- 3261264: fix: preserve buffered PTY output without waiting for background descendants.
- 9be3e39: fix: prevent sandbox Git repository inputs from being interpreted as host Git options.
- b4fa898: fix: handle rejected async tracing processor hooks from synchronous span lifecycle methods
- 8e862b3: fix: honor end-of-file hunks when the file ends in a newline
- 05e5851: feat: add server-wide MCP tool guardrails
- 0b949bc: fix: preserve serialized approval resume ownership
- c0a6718: fix: preserve pending approvals before handoffs and recover resumed handoffs after Session append failures
- b1a41cf: fix: preserve concurrent wrapper writes by skipping automatic session compaction when the run no longer owns its history snapshot.
- 5c3c3b4: fix: preserve CRLF line endings when applyDiff inserts or replaces lines in CRLF files. (#1804)
- cd5a2c8: fix(core): preserve handoff callback errors after input validation
- e668ea1: refactor: isolate historical RunState compaction restoration without changing snapshot compatibility or session reconciliation.
- eb690a4: fix: recover failed resumed Session writes before continuing runs
- c3bfb2c: fix: reject unsuccessful OpenAI Responses terminal states without losing billed usage
- d364ef2: refactor: share Zod description lookup across structured agent input and JSON Schema conversion.
- 0035d33: fix: strip output-only created_by metadata at replay boundaries
- d19101e: fix: preserve deferred tool identity across approval checkpoints
- a9e3214: fix: bound WebSocket startup cleanup, settle acquired PTY resources, and stabilize local PTY exit regression coverage
- 92d1d9c: fix: Preserve tool-search Agent attribution across handoffs and history replay; persisted discovery requires a unique logical Agent name, and unattributed or ambiguous history requires a new search.
- 2dc21b6: fix(core): wait for in-flight trace exports during force flush (#1812)

## 0.17.0

### Minor Changes

- 33fe55c: fix: redact blocked tool outputs and aliases from replay state

## 0.16.1

### Patch Changes

- 2896600: feat: add run-scoped sandbox working directories
- acedac3: feat: allow Docker sandboxes to disable networking
- b93163b: feat: add Modal sandbox CPU and memory options
- 8ece061: docs: document Agent.clone list property sharing
- 937fb98: fix(sandbox): trace effective run-scoped sandbox paths
- 861ba39: fix: honor exact call approval decisions before sticky defaults
- f4bd821: fix: validate dynamic sandbox compaction threshold ratios before use
- 51fb859: feat: add provider-neutral model call timeouts (#894)
- e3aaeea: fix: require raster signatures for view_image output

## 0.16.0

### Minor Changes

- b727790: feat: add scripted model, sandbox session, and Realtime testing utilities

### Patch Changes

- bedb045: fix: isolate interruption result arrays from pending approvals
- 442cedb: fix: finalize max-turn handler items after guardrails and persistence
- ede1fb9: fix: detach RunState interruption snapshots
- f639953: fix: detach Manifest arguments in scripted sandbox call snapshots
- e2cbca8: fix: reject partially matched stacked apply-diff anchors
- c5eda7e: feat: allow model-input filters to preserve item identity
- d4ef614: fix: detach automatically generated scripted model stream events
- 77343dd: fix: redact invalid structured tool output diagnostics
- 200c20e: fix: snapshot sandbox HTTP event sink headers
- 85a5ddb: fix: apply stacked diff anchors sequentially
- d385c10: fix: avoid redundant Standard Schema validation without dynamic approval
- aa6dd2d: feat: support Standard Schema tool inputs and structured agent outputs
- d7fd0cf: fix: keep cached MCP tool arrays private from callers
- 26bc638: fix: describe and test granted view_image paths

## 0.15.0

### Minor Changes

- 442cfe3: feat: require OpenAI Node SDK v7.2 or later
- 41f5011: feat: switch the default OpenAI model to gpt-5.6-luna when no model is explicitly configured
- 5b5a7cb: feat: support MCP 2026-07-28 negotiation with legacy fallback

### Patch Changes

- 00def07: feat: allow applications to explicitly approve unsafe model request replays
- d1c585d: feat: support React Native package conditions for portable core and Realtime shims
- ba85cda: fix: redact structured final-output errors
- daefc63: fix: preserve complete AI SDK response text and item ordering (#1593)
- 2ce5c25: test: cover trusted external rclone config paths
- 398a592: fix: normalize strict tool arguments without widening unsupported JSON schemas
- 75af3ee: feat: add durable pending input to resumable run state
- 1f617f9: fix: bind tool approvals and completed replays to canonical invocations
- d308e1d: fix: make `StreamedRunResult.currentTurn` report only model turns that reach the request boundary, including across resumed runs
- 09d5065: fix: preserve free-form MCP object schemas
- 81e0066: feat: pass run context to opted-in custom sessions
- c122399: fix: invalidate MCP tool caches and metadata across lifecycle changes and concurrent listings
- 9b97dd2: fix: publish completed guardrail results when a sibling fails
- 8249c45: fix: serialize MCP manager lifecycle operations
- e006790: test: add immutable historical RunState compatibility coverage
- 512f340: test: enforce silent unit test output
- 066a03c: fix: restrict sandbox mount credentials and preserve final local process output
- b7cb351: fix: reject overly deep strict JSON schemas safely
- d48b2b0: fix: scope persistent hosted MCP approvals by server and tool identity
- 96201ba: fix: preserve structured tool outputs in RunState
- c7a91e6: feat: preserve raw provider usage payloads on request

## 0.14.3

### Patch Changes

- 31bc820: feat: add idempotent session history transactions
- 90781d8: fix: preserve committed tool effects when output guardrails block final output
- 08169df: fix: cancel and drain sibling tool work after a concurrent failure
- 1154aa0: fix: include every paginated MCP tool in agent tool discovery
- 15ac711: fix: resolve ambiguous tool and handoff names consistently with a warning by default and an opt-in error policy, including owner-scoped approvals for nested agents
- 59fa3fc: fix: preserve completed tool guardrail results on run errors
- 2d5d040: fix: deduplicate provider-identified model inputs without breaking causal item order
- 427331f: fix: preserve repeated session history provenance
- 4bb80e4: fix: name Runner task spans after their configured or restored workflow
- 78f8581: fix: preserve inline compaction items across turns
- b4a90f9: test: capture expected MCP and session recovery logs without stderr noise
- 9416c96: test: split RunState coverage into parallel suites and silence collision warnings
- f431475: fix: redact invalid tool argument errors by default
- 9cbba54: fix: preserve approved tool results when output guardrails trip
- 0f9b12e: fix: normalize closed typeless object schemas in strict tools
- 92a0809: fix: enforce sandbox output budgets across core and extension providers
- 1eaa425: fix: ignore invalid environment paths for default sandbox snapshots

## 0.14.2

### Patch Changes

- e8de524: fix: clean MCP servers before reconnecting
- b4b8b21: fix: redact MCP URL credentials from external metadata
- 7255289: fix: redact endpoint credentials from MCP transport errors
- 25e1cf0: feat: preserve sandbox environment secret references

## 0.14.1

### Patch Changes

- e4158f1: fix: allow Docker command workdirs within sandbox path grants (#1539)
- 73abbdc: fix: support native Windows host paths in sandbox path grants (#1537)
- 48094d0: fix: preserve Docker path-grant sessions with verified live reuse and safe snapshot fallback
- 58e3a43: fix: export lifecycle hook and agent tool helper types (#1534)

## 0.14.0

### Minor Changes

- f7771c1: feat: add default task and turn tracing with a per-run opt-out
- 67e9733: feat: disable sensitive model and tool data logging by default with a programmatic opt-in

### Patch Changes

- 457166e: fix: redact sensitive tool and model data from error logs
- b907917: fix: propagate run cancellation to MCP tool requests (#1530)
- 02ef342: feat: add Programmatic Tool Calling with caller-aware replay, runtime-validated Zod outputs, configuration preflight, examples, and explicit unsupported-adapter errors
- b45fd21: fix: preserve assistant message phases across Responses history and replay
- efdd60e: fix: fail closed when dynamic tool approval receives invalid arguments
- e4f3293: fix(core): reconcile non-streaming function tool cancellation safely (#1521)
- fa7c36f: fix: honor sensitive logging flags across runtime error and payload paths
- a3092ca: fix: distinguish missing sandbox paths from inaccessible files and provider failures
- 68cc86b: fix: parse SELinux security-context markers in permission strings
- 4461a35: fix(core): wait for cancelled stream cleanup before resolving completion (#1521)
- 84aed6e: fix(core): propagate streamed cancellation to function tools without replaying settled work (#1521)

## 0.13.5

### Patch Changes

- 2437c35: feat: add AI SDK provider-executed tool search support (#1479)
- 72ca4bc: fix: correlate streamed text deltas with completed output items (#1484)
- f1ae0b4: fix: decode persisted binary sandbox manifest content without host base64 globals

## 0.13.4

### Patch Changes

- a1670ce: fix: fail zodJsonSchemaCompat union/tuple conversion instead of silently dropping unconvertible members

  When the fallback zod-to-JSON-schema converter met a union (or tuple) member it could not convert — for example a discriminated-union variant containing `z.preprocess` — it silently filtered the member out and emitted the remaining schema. The result looked valid but forbade outputs the Zod schema accepts: an agent whose `outputType` union lost a variant could never emit that action under structured outputs. Conversion now fails the whole union/tuple so the caller raises the existing descriptive `UserError` instead of degrading the model's output space.

## 0.13.3

### Patch Changes

- a1ea36f: test: improve retry, MCP approval, and Realtime sequencing coverage
- 4292ecc: fix: avoid installing tracing process-lifecycle listeners in workerd and browsers

## 0.13.2

### Patch Changes

- 4c14038: fix: remove the MCP shim initialization cycle
- e5b75e1: feat: support GPT-5.6 reasoning and prompt-cache request controls
- 240b6eb: fix: restore run usage when deserializing RunState

## 0.13.1

### Patch Changes

- 532ab2b: fix: support openai-node v6.46.0 usage types
- ec48462: feat: add GPT-5.6 model defaults, reasoning, and sandbox compaction support

## 0.13.0

## 0.12.1

### Patch Changes

- f064c56: fix: prevent acknowledged tool results from replaying on resume (#1435)
- b65face: chore: correct explicit model flag spelling
- 59a67c4: fix: reject invalid handoff input filters before invoking handoffs
- 81d654f: feat: add invalid final output recovery handler
- 5f57fe1: test: improve agents-core and agents-extensions coverage
- dc7864a: refactor: consolidate internal runtime helpers and adapter normalization

## 0.12.0

### Patch Changes

- e044d14: fix: tailor remote mount edit guidance to writable editor paths
- a8f81cd: fix: avoid reevaluating resolved tool approvals
- c450c2b: fix: parse special filesystem permission bits by position
- 5350aad: fix: await sibling guardrails after execution failures
- 395699e: chore: upgrade openai package to the latest version
- f990172: fix: preserve empty array tool outputs as text

## 0.11.8

### Patch Changes

- dd64ba6: feat: add opt-in pre-approval tool input guardrails
- b740fb3: feat: add SDK-only custom data for tool outputs

## 0.11.7

### Patch Changes

- edd0a07: fix: expose sandbox error retryability metadata
- dfbc3b0: feat(mcp): expose serializable full tool results

## 0.11.6

### Patch Changes

- 13f7662: feat: add tracing span lifecycle dispatch helpers

## 0.11.5

### Patch Changes

- 8dc0069: feat: add configurable tracing ID generation
- d2a4687: feat: add Handoff clone overrides
- 1ce5404: feat: add opt-in recovery for missing function tools
- 60bba25: fix: make Runner modelProvider optional
- 4f28a02: feat: add RunState trace clearing for resumed runs
- 647810d: feat: add scoped trace context helpers
- 26624a5: fix: guard session persistence debug env access
- b84c1c4: feat: add completed tracing lifecycle dispatch helpers
- cb0b532: fix: restore browser tracing context and add context storage injection
- 1151713: fix: add public Usage JSON restoration helpers

## 0.11.4

### Patch Changes

- 087ce4b: fix: preserve Conversations reasoning identities without replaying omitted IDs
- 2c993cf: fix: preserve local approval rejection reasons
- f36e7b2: fix: abort active tracing exports on shutdown timeout

## 0.11.3

### Patch Changes

- 2d39801: fix: make tracing shutdown best-effort on process exit

## 0.11.2

### Patch Changes

- 3f855d4: fix: allow callback-only handoff hooks without input schemas
- 077876e: fix: keep output guardrail tripwires behind sibling completion
- 9e6d1e3: fix: drop reasoning items orphaned by dropped tool calls
- 2b5c8d2: fix: exclude computer instances from provider detection
- 398b21f: test: isolate and speed up slow sandbox tests
- 8e59259: fix: add configurable sandbox archive extraction limits
- c5731d1: fix: guard no-op tracing span ids
- 81508e8: fix: preserve GitRepo root subpath aliases while validating unsafe subpaths
- 8d2f707: fix: preserve latest response id when resuming server-managed runs
- 6883833: fix: keep trace batch processing alive after exporter errors
- b0d2a68: fix: validate sandbox GitRepo subpaths before materialization

## 0.11.1

### Patch Changes

- e4a7557: fix: align Blaxel sandbox errors, timeouts, and pause-on-exit behavior
- 1a61a5c: fix: preserve sandbox environment resolvers across manifest merges

## 0.11.0

### Minor Changes

- eb81397: fix: require extra path grants for local sandbox sources outside the base directory
- 295229c: fix: upgrade realtime defaults and model support for gpt-realtime-2

## 0.10.1

### Patch Changes

- 0cd060f: fix: validate hosted MCP approval policies

## 0.10.0

### Minor Changes

- 2e7e48a: feat: switch the default model to gpt-5.4-mini

### Patch Changes

- 3546add: feat: allow maxTurns null to disable turn limits
- 0e7cbf0: feat: add function tool execution concurrency config
- d31526b: feat: accept manifest init shorthands in sandbox configuration
- 0630108: feat: align local MCP config with the Python SDK

## 0.9.1

### Patch Changes

- 06f425a: fix: avoid replaying assistant conversation item IDs from OpenAI Conversations history
- dde1037: fix: preserve duplicate-name agent identity in RunState serialization
- a081190: fix: #1190 reconcile streamed function calls when server-managed runs abort

## 0.9.0

### Minor Changes

- 00b4032: fix: align sandbox mounts with Python and protect rclone credentials
- 2e1d626: feat: add sandbox agents core runtime and extension provider package groundwork
- 6e50eca: fix: narrow sandbox public entrypoint

### Patch Changes

- 16c26e7: fix: keep public sandbox agent identity in model filters
- 2d2501a: fix: support sandbox filesystem runAs for compatible providers
- a34f506: feat: add model settings support for context management
- 30681be: fix: surface model refusals during run resolution
- 4a879bb: feat: add tool item convenience accessors

## 0.8.5

## 0.8.4

### Patch Changes

- 34c07ef: test: stabilize streamed run result leak tests
- 4b13496: fix: deduplicate trace provider shutdown cleanup.
- 7929f7a: fix: handle legacy discriminated union fallback schemas

## 0.8.3

### Patch Changes

- 850c91c: fix: #1148 reject duplicate agent names in RunState serialization

## 0.8.2

### Patch Changes

- 4b99d53: chore: format agents-core and agents-realtime sources
- fe67fb3: test: remove flaky concurrent streamable HTTP reconnect coverage
- 8424092: fix: avoid reconnect barrier false positives in MCP retry test
- 88d2539: docs: fix typo in hosted MCP comment
- 50edd08: fix: harden streamable HTTP reconnect test barriers
- 1531038: fix: update default reasoning effort for newer models

## 0.8.1

### Patch Changes

- 1227865: fix: harden streamable HTTP reconnect test synchronization
- 6f49230: fix: hide streamed final output after output guardrail failures
- 4470af6: fix: #1122 hide ignored handoffs without breaking managed continuations

## 0.8.0

### Patch Changes

- e2e434a: fix: recover segmented assistant output in agent tools and finalization
- 4f1824f: fix: remove reasoning and approval placeholders from handoff filters
- 0ff9a25: feat: add MCP resource wrappers and streamable session ids
- 05dd513: fix(mcp): resolve MCP server wrapper issues

## 0.7.2

### Patch Changes

- 5f86461: fix: avoid replaying orphan hosted shell calls across turns
- dc97919: fix: prune orphan hosted shell calls from public history

## 0.7.1

### Patch Changes

- 7fc871a: feat: #279 add OpenAI raw model stream event narrowing helpers

## 0.7.0

### Minor Changes

- 9bcc3f3: feat: #855 add opt-in model retry policies across models

## 0.6.0

### Patch Changes

- 8a5135a: fix: #1070 preserve MCP image mimeType in tool outputs
- b2e5236: fix: rehydrate custom client tool_search runtime tools on RunState resume
- 94c18cd: fix: fold unreleased run state schema changes into 1.8
- 98a62a2: test: add coverage for helper edge cases and conversation session branches
- 559f3d8: fix: allow GA computer tools without display metadata
- 4e6b3fb: fix: migrate ComputerTool to the GA computer tool
- ddd97d5: feat: add Responses tool search support

## 0.5.4

### Patch Changes

- 7ff108b: feat: add custom rejection messages for approval rejects

## 0.5.3

### Patch Changes

- b9c0378: perf: speed up tracing and realtime unit tests
- e9f701e: feat: expose agent tool invocation metadata in custom output extractors

## 0.5.2

### Patch Changes

- 85cdea4: fix: preserve OpenAI Responses request IDs in raw responses
- 3da9364: fix: include `type` in `buildEnum` fallback schema for enum definitions

  The fallback JSON Schema converter omitted the `type` field from enum schemas, producing `{ enum: [...] }` instead of `{ type: "string", enum: [...] }`. Providers following OpenAPI 3.0 conventions (e.g. Google Gemini) rejected these schemas. The fix infers the type from enum values, matching the behavior of the primary path's vendored zod-to-json-schema parsers.

## 0.5.1

## 0.5.0

### Minor Changes

- c590057: feat: add responses websocket transport and scoped websocket session helper

## 0.4.15

### Patch Changes

- 40c1709: fix(agents-core): respect tracingDisabled for function tool calls

  `buildApprovalRejectionResult` and `runApprovedFunctionTool` called `withFunctionSpan()` directly, bypassing the `tracingDisabled` / `getCurrentTrace()` guard that the existing `withToolFunctionSpan` helper provides. This caused span creation even when `tracingDisabled: true` was set in `RunConfig`, and could trigger "No existing trace found" errors.

  Both functions now use `withToolFunctionSpan`, consistent with `executeShellActions`, `executeApplyPatchOperations`, and `executeComputerActions`.

## 0.4.14

### Patch Changes

- 76a695e: fix: preserve nested agent tool approval agent after run state restore

## 0.4.13

### Patch Changes

- cbadc0f: Fix parallel input guardrail tripwire being preempted by ModelBehaviorError when using structured output in non-streaming run
- 5dfe016: fix: rehydrate RunState interruptions and type getInterruptions
- 6698105: fix(agents-core): persist reasoning item ID policy across resumes and clarify filter interaction (enhancing #977)

## 0.4.12

### Patch Changes

- 2cd336a: fix: #116 respect toolChoice none overrides after tool lifecycle updates
- 7a05c7b: feat: #987 pass run context into applyPatch editor operations
- 883a114: fix: #302 propagate output guardrail context types to OutputGuardrailFunctionArgs
- deb282d: fix: #479 avoid Bun browser startup crash when shim modules are temporarily unresolved

## 0.4.11

### Patch Changes

- afed6f7: fix: #972 emit tracing function spans for shell, apply_patch, and computer tools

## 0.4.10

### Patch Changes

- de6a5f3: feat(core,realtime): add function tool timeouts and trace metadata propagation

## 0.4.9

### Patch Changes

- 0ca2612: fix(tracing): expose trace metadata on spans for processors

## 0.4.8

### Patch Changes

- 4bb2dde: fix(tracing): #955 preserve generation usage metadata via usage.details

## 0.4.7

### Patch Changes

- 219a361: fix: preserve ShellTool compatibility while keeping factory environment and hosted polling
- d3aa44f: feat: support shell tool environment selection for local and container runtimes

## 0.4.6

### Patch Changes

- 8a7b58a: feat: add run-context Codex thread reuse with normalized codex tool naming

## 0.4.5

### Patch Changes

- 239bc4f: feat: #763 add onSafetyCheck hook for computer safety checks
- 085eebb: feat: #663 add computer tool approvals and run context arg
- 752d36f: fix: #932 consider traceIncludeSensitiveData option
- bf9a5b4: fix: include zod descriptions in json schema output
- c1fbe95: feat: add MCP server errorFunction support
- 35ab4bd: feat: add MCP tool meta resolver support
- 3e20bbd: feat: #921 add structured input builders for agent tools
- 75c92eb: feat: add toolErrorFormatter callback for approval rejection tool outputs

## 0.4.4

### Patch Changes

- 14315e3: fix: #680 resume nested agent tool approvals after interruptions

## 0.4.3

### Patch Changes

- 657cda6: fix(agents-core): #905 detach abort listeners after streaming completion
- e28d181: test: fail on unexpected stdout/stderr in Vitest
- 709fa6f: test(agents-core): silence expected MCP server error logs in tests

## 0.4.2

### Patch Changes

- d76dcfd: fix: prefer error handler output for agent tools (ref #896)
- 605670e: test(realtime,core,extensions): add coverage for approvals, tracing, MCP, and codex helpers
- f1b6f7f: feat(agents-core): add maxTurns error handlers with runData snapshots
- 7a1fc88: feat: add MCPServers lifecycle helper
- 3a2bd9e: feat: add AI SDK data/text stream response adapters for streamed runs
- 9d10652: fix(agents-core): prefer run tracing config when resuming run state

## 0.4.1

### Patch Changes

- 60a48d7: Default compaction mode to auto and switch to input when store is false.
- 648a461: fix: handle legacy fileId fallback and expand coverage
- 6cc01be: fix: #723 handle invalid JSON in tool call arguments gracefully to prevent agent crashes

## 0.4.0

### Minor Changes

- 2bce164: feat: #561 Drop Zod v3 support and require Zod v4 for schema-based tools and outputs
- 4feaaae: feat(agents-core): update gpt-5.1/5.2 defaults and reasoning effort types

## 0.3.9

### Patch Changes

- f0ad706: fix(agents-core): #670 set subclass error names

## 0.3.8

### Patch Changes

- 3b368cb: fix: #829 Ensure generated declarations are type-checked and expose PreparedInputWithSessionResult
- 303e95e: feat: Add per-run tracing API key support
- d18eb0b: Add regression tests covering agent scenarios
- 5d9b751: fix: #799 Expose raw input and validation error in tool parsing failures
- a0fc1dc: feat: #794 Expose `ToolInputParameters` and `ToolOptions` from the top-level exports so wrappers can import the tool types
- da82f9c: fix: sanitize conversation items for non-OpenAI models in HITL flow
- 20cb95f: feat: Add tool input/output guardrails to TS SDK
- 762d98c: fix: Refactor run.ts/runImplementation.ts internals
- c8a9c1d: fix: #709 Share tracing context across runtimes to prevent Deno aisdk context loss
- e0ba932: fix: opt-in run state enhancement for #813
- 41c1b89: fix: terminate streamable HTTP MCP sessions safely with typed guard
- b233ea5: fix: Fix streaming cancellation to abort promptly and resolve completion on cancel

## 0.3.7

### Patch Changes

- af1c6c9: fix: Fix a bug where MCP servers don't use clientSessionTimeoutSeconds (re-fix for #781)

## 0.3.6

### Patch Changes

- af20625: fix: Fix a bug where MCP servers don't use clientSessionTimeoutSeconds
- e89a54a: fix: Add usage data integration to #760 feature addition
- c536421: fix: #775 tracing: previousSpan is not correctly set
- 12d4e44: fix: Enable creating and disposing Computer per request ref: #663
- b1ca7c3: feat: Literal unions: preserve completions by narrowing string branches
- f7159aa: feat: Add responses.compact-wired session feature

## 0.3.5

### Patch Changes

- 2cb61b0: feat: Add onStream handler to agents as tools
- 2a4a696: feat: #762 Add turnInput (optional) to agent_start event hooks
- 820fbce: feat: track token usage while streaming responses for openai models
- 970b086: chore(deps): bump @modelcontextprotocol/sdk from 1.12.1 to 1.24.0
- dccc9b3: fix: #753 Emit agent_tool_end event when function tools throw errors
- 378d421: fix: #701 prevent duplicate function_call items in session history after resuming from interruption
- bdbc87d: fix: event data adjustment for #749
- dd1a813: SpanData types are exported from distribution types for use when writing custom TracingExporters and Tracingprocessors

## 0.3.4

### Patch Changes

- 2e09baf: fix: #699 Forward fetch parameter to SSEClientTransport in MCPServerSSE
- d1d7842: feat: Add ToolOptions to agents-core package export
- c252cb5: feat: #713 Access tool call items in an output guardrail
- 0345a4c: feat: #695 Customizable MCP list tool caching

## 0.3.3

### Patch Changes

- 18fec56: feat: #679 Add runInParallel option to input guardrail initialization
- b94432b: fix: #683 Failing to run MCP servers when deserializing run state data
- 0404173: fix: #316 developer-friendly message for output type errors
- ef0a6d8: feat: Add prompt_cache_retention option to ModelSettings
- 22865ae: feat: #678 Add a list of per-request usage data to Usage

## 0.3.2

### Patch Changes

- 184e5d0: feat: Add reasoning.effort: none parameter for gpt-5.1
- 0a808d2: fix: Omit tools parameter when prompt ID is set but tools in the agent is absent

## 0.3.1

### Patch Changes

- 2b57c4e: introduce new shell and apply_patch tools

## 0.3.0

### Minor Changes

- 1a5326f: feat: fix #272 add memory feature

## 0.2.1

### Patch Changes

- 76e5adb: fix: ugprade openai package from v5 to v6

## 0.2.0

### Minor Changes

- 0e01da0: feat: #313 Enable tools to return image/file data to an Agent
- 27915f7: feat: #561 support both zod3 and zod4

## 0.1.11

### Patch Changes

- 3417f25: fix: #597 hostedMcpTool fails to send authorization parameter to Responses API

## 0.1.10

### Patch Changes

- 73ee587: fix: #563 enable explicit model override for prompt
- e0b46c4: fix: improve the compatibility for conversationId / previousResponseId + tool calls

  ref: https://github.com/openai/openai-agents-python/pull/1827

- 3023dc0: Fixes a bug where `onTraceEnd` was called immediately after `onTraceStart` when streaming is enabled

## 0.1.8

### Patch Changes

- f3d1ff8: Revert "feat(mcp): support structuredContent via useStructuredContent; return full CallToolResult"

## 0.1.7

### Patch Changes

- becabb9: fix: #247 logging for a sub-agent w/ stopAtToolNames
- 0fd8b6e: feat: #478 add isEnabled to handoffs & agents as tools
- be686e9: feat(mcp): add structuredContent support behind `useStructuredContent`; return full CallToolResult from `callTool`
  - `MCPServer#callTool` now returns the full `CallToolResult` (was `content[]`), exposing optional `structuredContent`.
  - Add `useStructuredContent` option to MCP servers (stdio/streamable-http/SSE), default `false` to avoid duplicate data by default.
  - When enabled, function tool outputs return JSON strings for consistency with Python SDK implementation.

- 74a6ca3: fix: #526 separate tool_call_item and tool_call_output_item in stream events

## 0.1.6

### Patch Changes

- 3115177: Add typed reasoning / text options to ModelSettings
- 8516799: fix(randomUUID): add fallback when crypto.randomUUID is unavailable

## 0.1.4

### Patch Changes

- 5f4e139: fix: #485 Abort during streaming throws “ReadableStream is locked” in StreamedRunResult
- 9147a6a: feat: #460 Enable to customize the internal runner for an agent as tool

## 0.1.3

### Patch Changes

- 74dd52e: fix: #473 upgrade openai package to the latest and fix breaking errors

## 0.1.2

### Patch Changes

- 01fad84: Fix #243 by enabling unified HITL interruptions from both agents and their agents as tools
- 3d652e8: fix: delay final output until tools complete

## 0.1.1

### Patch Changes

- b4d315b: feat: Fix #412 add optional details data to function tool execution
- a1c43dd: feat: enable mcp exports for cloudflare workers
- 2c43bcc: fix: #417 ensure BrowserEventEmitter off removes listeners

## 0.1.0

### Minor Changes

- f1e2f60: moving realtime to the new GA API and add MCP support

### Patch Changes

- 2260e21: Upgrade openai package to the latest version
- 94f606c: Fix #371 streaming agents not calling agent_end lifecycle hook
- 79a1999: Make docs and comments more consistent using Codex
- 42702c0: #366 Add conversations API support
- ecea142: Fix #374 add connector support
- 2b10adc: Fix #393 add domain filtering and sources to web search tool & upgrade openai package to the latest version
- 8fc01fc: Add a quick opt-in option to switch to gpt-5
- 6f1677c: fix(tracing): Fix #361 include groupId in trace export log message

## 0.0.17

### Patch Changes

- 1cd3266: feat: expose the `history` getter on `RunState` to access input and generated items.
- f825f71: Fix #187 Agent outputType type error with zod@3.25.68+
- 5d247a5: Fix #245 CJS resolution failure

## 0.0.16

### Patch Changes

- 1bb4d86: Fix #233 - eliminate confusion with "input_text" type items with role: "assistant"
- 4818d5e: fix: support snake_case usage fields from OpenAI responses
- 0858c98: fix: prevent crash when importing in cloudflare workers

  An export was missed in https://github.com/openai/openai-agents-js/pull/290 for the workerd shim, this prevents the crash when importing there. Long term we should just add an implementation for cloudflare workers (and I suspect the node implementation might just work)

- 4bfd911: Add custom fetch support to StreamableHTTP MCP transport
- c42a0a9: refactor: restructure mcp tools fetching with options object pattern

## 0.0.15

### Patch Changes

- 5f7d0d6: Add run context to handoff input filter to align with Python SDK
- 7b437d9: feat: add reasoning handling in chat completions
- b65315f: feat: add timeout parameter to callTool method
- 0fe38c0: feat: add sse server implementation for mcp

## 0.0.14

### Patch Changes

- 08dd469: agents-core, agents-realtime: add MCP tool-filtering support (fixes #162)
- d9c4ddf: include JsonSchema definitions in mcpTool inputSchema
- fba44d9: Fix #246 by exposing RunHandoffOutputItem type

## 0.0.13

### Patch Changes

- bd463ef: Fix #219 MCPServer#invalidateToolsCache() not exposed while being mentioned in the documents

## 0.0.12

### Patch Changes

- af73bfb: Rebinds cached tools to the current MCP server to avoid stale tool invocation (fixes #195)
- 046f8cc: Fix typos across repo
- ed66acf: Fixes handling of `agent_updated_stream_event` in run implementation and adds corresponding test coverage.
- 40dc0be: Fix #216 Publicly accessible PDF file URL is not yet supported in the input_file content data

## 0.0.11

### Patch Changes

- a60eabe: Fix #131 Human in the Loop MCP approval fails
- a153963: Tentative fix for #187 : Lock zod version to <=3.25.67
- 17077d8: Fix #175 by removing internal system.exit calls

## 0.0.10

### Patch Changes

- c248a7d: Fix #138 by checking the unexpected absence of state.currentAgent.handoffs
- ff63127: Fix #129 The model in run config should be used over an agent's default setting
- 9c60282: Fix a bug where some of the exceptions thrown from runImplementation.ts could be unhandled
- f61fd18: Don't enable `cacheToolsList` per default for MCP servers
- c248a7d: Fix #138 by checking the unexpected absence of currentAgent.handoffs

## 0.0.9

### Patch Changes

- 9028df4: Adjust Usage object to accept empty data
- ce62f7c: Fix #117 by adding groupId, metadata to trace data

## 0.0.8

### Patch Changes

- 6e1d67d: Add OpenAI Response object on ResponseSpanData for other exporters.
- 52eb3f9: fix(interruptions): avoid double outputting function calls for approval requests
- 9e6db14: Adding support for prompt configuration to agents
- 0565bf1: Add details to output guardrail execution
- 52eb3f9: fix(interruptions): avoid accidental infinite loop if all interruptions were not cleared. expose interruptions helper on state

## 0.0.7

### Patch Changes

- 0580b9b: Add remote MCP server (Streamable HTTP) support
- 77c603a: Add allowed_tools and headers to hosted mcp server factory method
- 1fccdca: Publishes types that were marked as internal but caused build errors when not exported in typings.
- 2fae25c: Add hosted MCP server support

## 0.0.6

### Patch Changes

- 2c6cfb1: Pass through signal to model call
- 36a401e: Add force flush to global provider. Consistently default disable logging loop in Cloudflare Workers and Browser

## 0.0.5

### Patch Changes

- 544ed4b: Continue agent execution when function calls are pending

## 0.0.4

### Patch Changes

- 25165df: fix: Process hangs on SIGINT because `process.exit` is never called
- 6683db0: fix(shims): Naively polyfill AsyncLocalStorage in browser
- 78811c6: fix(shims): Bind crypto to randomUUID
- 426ad73: ensure getTransferMessage returns valid JSON

## 0.0.3

### Patch Changes

- d7fd8dc: Export CURRENT_SCHEMA_VERSION constant and use it when serializing run state.
- 284d0ab: Update internal module in agents-core to accept a custom logger

## 0.0.2

### Patch Changes

- a2979b6: fix: ensure process.on exists and is a function before adding event handlers

## 0.0.1

### Patch Changes

- aaa6d08: Initial release

## 0.0.1-next.0

### Patch Changes

- Initial release
