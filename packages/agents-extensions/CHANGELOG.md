# @openai/agents-extensions

## 0.26.0

### Patch Changes

- 767704a: test(sandbox): Cover resuming an existing Daytona sandbox without reapplying a saved local file (openai/openai-agents-python#6874).
- 583cc16: fix(deps): bump ws from 8.23.2 to 8.23.3
- f001251: feat: support live follow-ups and steering with in-memory, SQLite, Redis and custom remote run input queues (openai/openai-agents-python#6777, openai/openai-agents-python#7024)
- b750617: fix(sandbox): avoid duplicate E2B termination while allowing retries after failed cleanup
- 24404e9: chore: refresh development dependencies for extensions and realtime
- 9624730: fix(openai): keep tool-only Chat Completions replies separate from earlier assistant messages during history replay
- 1f0a3af: test(sandbox): shorten rollback test names, speed up Docker cases and tolerate slow Git and Python startup
- d068ac2: fix(extensions): preserve surrogate pairs when splitting transformed AI SDK output (#3095)
- 0839d42: fix(sandbox): protect shared Blaxel Drives and replacement sandboxes during mount cleanup (openai/openai-agents-python#7019)
- 5ff1273: fix(ai-sdk): allow direct `getResponse()` calls without an active trace when tracing is disabled (#3099)
- 76a61a9: fix(sandbox): Keep delayed PTY output from reporting stale E2B session IDs or terminating processes that reuse an ID.
- c555e6a: feat: Support persistent reasoning progress, deadline checkpoints, and explicit resume
- 7b77677: fix(sandbox): clear setuid and setgid on regular files during remote TAR restores (openai/openai-agents-python#6690, openai/openai-agents-python#6731)
- 0479c7d: fix(extensions): preserve empty and whitespace-only text in A2A task artifacts (#3135)
- 9379eb8: fix(sandbox): verify Blaxel Drive mounts, reject paths Blaxel cannot list, and preserve cleanup across live Runner resumes (openai/openai-agents-python#6686)
- be42fe3: fix(sandbox): coordinate E2B PTY startup and input with session shutdown
- 13d2e8d: fix(realtime): preserve voice interruption on Twilio when an out-of-band response overlaps the default turn (#3172)
- 3080b01: fix(sandbox): wait for E2B workspace saves and restores before releasing the session
- 6251c52: fix(sandbox): avoid splitting surrogate pairs when truncating unread process output in UnixLocal, Docker, and Modal
- cf48c17: fix(deps): update ws to 8.23.4
- f367fa8: fix(deps): update compatible dependencies while retaining supported docs, Expo, Daytona, and Modal versions.
- 2f406c6: fix(ai-sdk-ui): Allow reusing the assistant message ID when resuming a stream after tool approval (#3239).
- Updated dependencies [fbf4a5c]
- Updated dependencies [3a00b0c]
- Updated dependencies [c95141f]
- Updated dependencies [c751043]
- Updated dependencies [3919d9e]
- Updated dependencies [cd821ee]
- Updated dependencies [1461aab]
- Updated dependencies [74d508b]
- Updated dependencies [db033d9]
- Updated dependencies [e464c38]
- Updated dependencies [09bddda]
- Updated dependencies [9a28b49]
- Updated dependencies [807221b]
- Updated dependencies [8a02f70]
- Updated dependencies [441e7e5]
- Updated dependencies [dddabc5]
- Updated dependencies [dcffcda]
- Updated dependencies [331c69f]
- Updated dependencies [f001251]
- Updated dependencies [8f58b19]
- Updated dependencies [9484f7f]
- Updated dependencies [f8bcc2d]
- Updated dependencies [8825126]
- Updated dependencies [e44e9f8]
- Updated dependencies [dd3a5a7]
- Updated dependencies [1106c60]
- Updated dependencies [58665d5]
- Updated dependencies [d89d268]
- Updated dependencies [1f0a3af]
- Updated dependencies [5b2b8cb]
- Updated dependencies [faa9666]
- Updated dependencies [1935d34]
- Updated dependencies [d63ca82]
- Updated dependencies [7a15131]
- Updated dependencies [fb46d9b]
- Updated dependencies [803f99f]
- Updated dependencies [9205cb7]
- Updated dependencies [d23cf2c]
- Updated dependencies [d3c71dc]
- Updated dependencies [7c2b7b6]
- Updated dependencies [9a6f330]
- Updated dependencies [7f24b17]
- Updated dependencies [30f1ea7]
- Updated dependencies [7116f66]
- Updated dependencies [c555e6a]
- Updated dependencies [93cbd81]
- Updated dependencies [5c83c6c]
- Updated dependencies [a87f015]
- Updated dependencies [9150021]
- Updated dependencies [27ea68f]
- Updated dependencies [1a105af]
- Updated dependencies [95ed28f]
- Updated dependencies [039041f]
- Updated dependencies [b4a3e4b]
- Updated dependencies [4a259fb]
- Updated dependencies [92280bc]
- Updated dependencies [efde39f]
- Updated dependencies [d069ae2]
- Updated dependencies [38b2598]
- Updated dependencies [47e0df6]
- Updated dependencies [9379eb8]
- Updated dependencies [0b62078]
- Updated dependencies [5c00c6e]
- Updated dependencies [7c3cc63]
- Updated dependencies [0d74678]
- Updated dependencies [9dfa15c]
- Updated dependencies [b3c26af]
- Updated dependencies [72bc6bf]
- Updated dependencies [8ec19a2]
- Updated dependencies [dd8868c]
- Updated dependencies [8c4487f]
- Updated dependencies [6251c52]
- Updated dependencies [3d8d1b6]
- Updated dependencies [12545a8]
- Updated dependencies [56a1f49]
- Updated dependencies [40732e9]
- Updated dependencies [688190b]
- Updated dependencies [4216fdf]
- Updated dependencies [5a10259]
- Updated dependencies [7035010]
- Updated dependencies [67c2a3a]
- Updated dependencies [3a640fa]
- Updated dependencies [f367fa8]
- Updated dependencies [2e1491f]
- Updated dependencies [5f1babc]
- Updated dependencies [224fd39]
  - @openai/agents-core@0.26.0

## 0.25.0

### Patch Changes

- d8b2b10: fix(a2a): reject oversized requests before copying content or reading a continuation task (openai/openai-agents-python#6784)
- 294cada: fix(codex): Respect explicit `codexOptions.env` values, including `{}`, when resolving API keys in `codexTool()` (openai/openai-agents-python#6685).
- 81bcee5: fix(ai-sdk): honor `x-should-retry: false` when OpenAI Responses or Chat Completions returns HTTP 429 and the agent follows provider retry advice
- f207890: fix: improve tool tracing, session cleanup, and approval handling across SDKs
- 23004bd: feat(extensions): expose local agents as A2A tasks with progress, cancellation and private approval resumption
- f1f51ac: fix: show hosted MCP tool names, arguments, and failures in AI SDK UI without dispatching client tools (#3035)
- Updated dependencies [4ee7865]
- Updated dependencies [6f259ac]
- Updated dependencies [e5a3a6e]
- Updated dependencies [ffa3a8a]
- Updated dependencies [943aca0]
- Updated dependencies [825a3d9]
- Updated dependencies [e6ecda0]
- Updated dependencies [89b6170]
- Updated dependencies [dd57782]
- Updated dependencies [f207890]
- Updated dependencies [d0a1dfd]
- Updated dependencies [ffb0c77]
- Updated dependencies [3ec770d]
  - @openai/agents-core@0.25.0

## 0.24.0

### Minor Changes

- 3c00b28: fix(extensions): require `local_image.path` to reference an image registered in `codexTool({ imageAttachments })` (openai/openai-agents-python#6171)

### Patch Changes

- a08a51a: fix(extensions): reject malformed A2A agent card entries during discovery

  Discovery rejects cards with more than 28,339 skills. Omitted skill fields still use their defaults.

- c01d6fa: feat(extensions): add an optional A2A 1.0 JSON-RPC client with explicit task control
- c7b1203: fix(extensions): validate nested workspace tar paths by component (openai/openai-agents-python#6175)
- 66e252d: fix(extensions): Pass `{ reasoningOrder: 'before-tool' }` to `createAiSdkUiMessageStream` to show completed summaries before function previews without delaying tool input. The default order stays the same (#2841).
- e559be5: docs: use GPT-6.2 Sol in the AI SDK adapter and Responses compaction examples.
- 11d37e7: fix(deps): bump ws from 8.23.1 to 8.23.2.
- 87ea870: fix(sandbox): isolate verified GCSFuse installation for Blaxel mounts
- 6bbeed0: fix(realtime): use `gpt-live-transcribe` for Realtime input captions by default. Set `audio.input.transcription` to select another model or pass `null` to disable transcription.
- 7fa3bca: fix(extensions): stop A2A transfers when fetch exposes no response body
- Updated dependencies [e3ac5dc]
- Updated dependencies [08907ec]
- Updated dependencies [3b9207f]
- Updated dependencies [1f4590c]
- Updated dependencies [149e519]
- Updated dependencies [6023ef2]
- Updated dependencies [2492a13]
- Updated dependencies [28cdd2a]
- Updated dependencies [20ddcb8]
- Updated dependencies [082b4f5]
- Updated dependencies [57aa3a0]
- Updated dependencies [828aa96]
- Updated dependencies [0e60824]
- Updated dependencies [5d5057c]
- Updated dependencies [d93b7b5]
- Updated dependencies [466eb1d]
- Updated dependencies [57df016]
- Updated dependencies [23366d1]
- Updated dependencies [d860dd6]
- Updated dependencies [429ee0b]
- Updated dependencies [461d01b]
  - @openai/agents-core@0.24.0

## 0.23.2

### Patch Changes

- c03ba24: fix: restore Blaxel PTY connections in Cloudflare Workers
- b568254: fix: use header authentication for Blaxel PTY connections
- ab6167e: fix(deps): update SDK dependencies and preserve filesystem snapshot timeouts and nonexpiring images with Modal 0.7 and 0.11.
- 735ee42: fix(build): Preserve ESM and CommonJS SDK builds and declarations with TypeScript 6.
- c63c4c3: fix: include the WebSocket dependency for sandbox PTY connections
- fc01c9b: fix(logging): require both model and tool logging for full provider dumps and honor opt-outs during tracing error reads
- e6c39ab: fix(extensions): Blaxel resume has been selecting its terminal destination from the current provider SDK, including its runtime URL when metadata omits one.
- deef7bb: fix: support Vercel Sandbox 5 while preserving legacy runtime and session behavior.
- Updated dependencies [ab6167e]
- Updated dependencies [1e6f260]
- Updated dependencies [735ee42]
- Updated dependencies [11fa1d1]
- Updated dependencies [c47bb2d]
- Updated dependencies [0992265]
- Updated dependencies [9558baa]
- Updated dependencies [8fde5ee]
- Updated dependencies [f2abc2c]
- Updated dependencies [85a13c3]
- Updated dependencies [b6570db]
- Updated dependencies [02e97a0]
- Updated dependencies [6653c6c]
  - @openai/agents-core@0.23.2

## 0.23.1

### Patch Changes

- b74effb: fix(extensions): report AI SDK content-filter turns without usable output as refusals after one request. Use `errorHandlers.modelRefusal` to recover instead of `maxTurns` or `invalidFinalOutput` (#2769).
- Updated dependencies [5c708cf]
- Updated dependencies [dad5f76]
- Updated dependencies [90fc5e5]
- Updated dependencies [fb98a1f]
- Updated dependencies [d8ecae1]
- Updated dependencies [8720442]
- Updated dependencies [93f5dc6]
- Updated dependencies [c8eb1d7]
  - @openai/agents-core@0.23.1

## 0.23.0

### Minor Changes

- ccceb64: fix(sandbox): require current trusted manifests when restoring environment values and reject unbound persisted secret references

### Patch Changes

- 4b9a1fd: feat(tracing): Record function and handoff definitions on AI SDK generation spans when sensitive data capture is enabled. Custom processors and custom exports can inspect names, descriptions, strictness, and input schema structure. The snapshot omits provider-specific tools and options, defaults, examples, and unknown schema keywords. Hosted OpenAI trace exports omit the definitions. (#2185)
- efe1bde: Update compatible dependencies and preserve nested response usage details with the existing bounded schema.
- c3bb9a9: fix(extensions): assign distinct IDs to streamed AI SDK reasoning items so each turn replays with its own signature (#2128)
- f05a899: fix(extensions): group parallel function results for Gemini without changing other providers' message-level options (#2048)
- f096f03: fix: Stream function-tool input to AI SDK UI as arguments arrive (#2317).
- 7e73b67: fix: preserve rejected tool results on session resume and cancel pending AI SDK UI stream reads
- Updated dependencies [5bd88d8]
- Updated dependencies [31ca2f0]
- Updated dependencies [efe1bde]
- Updated dependencies [57d891f]
- Updated dependencies [78b7d5d]
- Updated dependencies [32e078b]
- Updated dependencies [90a6b52]
- Updated dependencies [3262619]
- Updated dependencies [049dbb3]
- Updated dependencies [d8ae689]
- Updated dependencies [ad5567d]
- Updated dependencies [63db723]
- Updated dependencies [f096f03]
- Updated dependencies [624e535]
- Updated dependencies [a5dc41f]
- Updated dependencies [fbc3175]
- Updated dependencies [704b121]
- Updated dependencies [7e73b67]
- Updated dependencies [28b6f80]
- Updated dependencies [b9d6542]
- Updated dependencies [7e17ce6]
- Updated dependencies [4abbb83]
- Updated dependencies [ebcef75]
- Updated dependencies [ccceb64]
  - @openai/agents-core@0.23.0

## 0.22.0

### Patch Changes

- 50f6b68: fix: refresh compatible SDK, toolchain, and example dependencies
- a95511b: fix(sandbox): avoid login shells for hosted workspace file operations (openai/openai-agents-python#5406)
- 3fdc610: fix: remove retry advice from the default tool error message (openai/openai-agents-python#5632)
- e063b38: chore: update development WebSocket types to undici-types 8.12.3.
- 35b24d7: Update Zod to 4.6.6 while preserving saved guardrail checkpoints with omitted metadata.
- Updated dependencies [50f6b68]
- Updated dependencies [9b33d73]
- Updated dependencies [c1fd369]
- Updated dependencies [409df96]
- Updated dependencies [52fcb57]
- Updated dependencies [c1764e7]
- Updated dependencies [7589b9c]
- Updated dependencies [56e5365]
- Updated dependencies [3fdc610]
- Updated dependencies [a6cc47e]
- Updated dependencies [6da8df7]
- Updated dependencies [ef68227]
- Updated dependencies [be4f1f9]
- Updated dependencies [85e7d05]
- Updated dependencies [35b24d7]
  - @openai/agents-core@0.22.0

## 0.21.0

### Minor Changes

- 7b05470: feat: Remove the Runloop sandbox provider and its public API; see the [migration guide](https://github.com/openai/openai-agents-js/tree/main/examples/sandbox/extensions#migrating-from-runloop) for supported alternatives.

### Patch Changes

- 4521cf5: fix: refresh WebSocket dependencies and development tooling.
- 980423f: fix: preserve Twilio audio format defaults when session audio configuration is omitted (#2072).
- Updated dependencies [989513a]
- Updated dependencies [7b05470]
- Updated dependencies [976579e]
  - @openai/agents-core@0.21.0

## 0.20.0

### Minor Changes

- edfa410: fix: Use current Vercel authentication configuration for restored sessions and disable legacy authentication fallback when current authentication is configured; retain per-create authentication choices for live sessions. Keep restoration credentials runtime-only and honor per-run resume overrides.

### Patch Changes

- 2f3591b: fix: preserve sticky permission bits through manifest normalization and local and remote materialization, and reapply manifest sticky intent to restored Unix-local and Docker snapshot directories
- Updated dependencies [40f7de2]
- Updated dependencies [836cb50]
- Updated dependencies [05241c7]
- Updated dependencies [4137680]
- Updated dependencies [8ee5055]
- Updated dependencies [b89905c]
- Updated dependencies [d8fa6c3]
- Updated dependencies [9e32e88]
- Updated dependencies [2f3591b]
- Updated dependencies [8567e09]
  - @openai/agents-core@0.20.0

## 0.19.0

### Minor Changes

- 38cee6d: fix: require Daytona SDK ^0.201.0 for patched OpenTelemetry dependencies while preserving polling-based sandbox lifecycle behavior.

### Patch Changes

- 742423e: fix: treat a blank CODEX_API_KEY as unconfigured so OPENAI_API_KEY can be used
- 9c94138: fix: honor the invoking Runner's sensitive-data tracing policy in Codex spans, including mixed CommonJS and ESM applications.
- 817161d: build: Generate package metadata with native Node.js TypeScript support.
- 194fea9: fix: omit supported generation reasoning from default OpenAI trace exports while preserving original spans and custom destinations
- 5edcc76: fix: Redact MCP authentication and headers from AI SDK UI tool-search output while preserving server-side replay configuration.
- 3515c29: fix: redact default function-tool and Realtime approval parse failures; require explicit invocation policy for sensitive error traces and clarify when custom errorFunction feedback applies.
- 7f135af: fix: update compatible runtime and development dependencies.
- 610fd72: fix: update AI SDK development dependencies to use patched provider response handling.
- 130a8d3: fix: honor configured archive limits when creating remote sandbox sessions.
- 056bef8: fix: trim Blaxel S3-compatible bucket prefixes in linear time while preserving mount targets.
- 7efc536: fix: update compatible workspace dependencies while preserving supported provider and Expo versions.
- 649f3b4: fix: trim Blaxel GCS mount prefixes in linear time while preserving mount behavior.
- a73577e: fix: omit raw provider response bodies, headers, and causes from AI SDK error traces while preserving caller errors.
- e6e43dd: fix: Honor local directory file concurrency across recursive sandbox source copies and drain active work before cleanup.
- 12d1b92: fix: preserve tar name trimming with a linear suffix scan.
- a01f687: fix: remove unused dependency declarations while retaining shared logging through agents-core.
- Updated dependencies [39d5e9e]
- Updated dependencies [c55d64d]
- Updated dependencies [c345409]
- Updated dependencies [a0b1c6f]
- Updated dependencies [9c94138]
- Updated dependencies [f0f3066]
- Updated dependencies [c3e02d2]
- Updated dependencies [f80c91c]
- Updated dependencies [3949bb1]
- Updated dependencies [186f6ec]
- Updated dependencies [fdaf0a6]
- Updated dependencies [aeef9e1]
- Updated dependencies [817161d]
- Updated dependencies [20e5946]
- Updated dependencies [39decd7]
- Updated dependencies [ec8bb33]
- Updated dependencies [9623a22]
- Updated dependencies [58844c7]
- Updated dependencies [d0e5d43]
- Updated dependencies [2127475]
- Updated dependencies [3515c29]
- Updated dependencies [b9a4fb8]
- Updated dependencies [7f135af]
- Updated dependencies [ee65014]
- Updated dependencies [00eef0c]
- Updated dependencies [218a2b8]
- Updated dependencies [8ac97df]
- Updated dependencies [96aa754]
- Updated dependencies [7efc536]
- Updated dependencies [8a26e30]
- Updated dependencies [4ef9008]
- Updated dependencies [f507590]
- Updated dependencies [d187747]
- Updated dependencies [fc2d2a4]
- Updated dependencies [0bdea85]
- Updated dependencies [a9b543b]
- Updated dependencies [06bbcc0]
  - @openai/agents-core@0.19.0

## 0.18.0

### Patch Changes

- a0f48ff: fix: Preserve the requested working directory for Cloudflare and Runloop shell command lists and stop execution if the directory transition fails.
- Updated dependencies [b665b0e]
- Updated dependencies [19d0b5f]
- Updated dependencies [064fcb2]
  - @openai/agents-core@0.18.0

## 0.17.2

### Patch Changes

- Updated dependencies [8d1f019]
  - @openai/agents-core@0.17.2

## 0.17.1

### Patch Changes

- 9be3e39: fix: prevent sandbox Git repository inputs from being interpreted as host Git options.
- e6c3663: Decode sandbox PTY output with a streaming decoder so multi-byte UTF-8 characters split across WebSocket frames are no longer corrupted
- 49b3b34: fix: retain final PTY output until collection completes
- 85e6304: refactor: organize AI SDK message conversion and its tests without changing adapter behavior.
- a9e3214: fix: bound WebSocket startup cleanup, settle acquired PTY resources, and stabilize local PTY exit regression coverage
- Updated dependencies [dd1becb]
- Updated dependencies [0b94437]
- Updated dependencies [d7ed6b2]
- Updated dependencies [b09622f]
- Updated dependencies [6721ccd]
- Updated dependencies [c15c3ac]
- Updated dependencies [3261264]
- Updated dependencies [9be3e39]
- Updated dependencies [b4fa898]
- Updated dependencies [8e862b3]
- Updated dependencies [05e5851]
- Updated dependencies [0b949bc]
- Updated dependencies [c0a6718]
- Updated dependencies [b1a41cf]
- Updated dependencies [5c3c3b4]
- Updated dependencies [cd5a2c8]
- Updated dependencies [e668ea1]
- Updated dependencies [eb690a4]
- Updated dependencies [c3bfb2c]
- Updated dependencies [d364ef2]
- Updated dependencies [0035d33]
- Updated dependencies [d19101e]
- Updated dependencies [a9e3214]
- Updated dependencies [92d1d9c]
- Updated dependencies [2dc21b6]
  - @openai/agents-core@0.17.1

## 0.17.0

### Patch Changes

- Updated dependencies [33fe55c]
  - @openai/agents-core@0.17.0

## 0.16.1

### Patch Changes

- 2896600: feat: add run-scoped sandbox working directories
- b93163b: feat: add Modal sandbox CPU and memory options
- e3aaeea: fix: require raster signatures for view_image output
- Updated dependencies [2896600]
- Updated dependencies [acedac3]
- Updated dependencies [b93163b]
- Updated dependencies [8ece061]
- Updated dependencies [937fb98]
- Updated dependencies [861ba39]
- Updated dependencies [f4bd821]
- Updated dependencies [51fb859]
- Updated dependencies [e3aaeea]
  - @openai/agents-core@0.16.1

## 0.16.0

### Minor Changes

- b727790: feat: add scripted model, sandbox session, and Realtime testing utilities

### Patch Changes

- 34bd6a5: fix: Forward function-tool strict settings through the AI SDK adapter.
- aa6dd2d: feat: support Standard Schema tool inputs and structured agent outputs
- Updated dependencies [bedb045]
- Updated dependencies [442cedb]
- Updated dependencies [ede1fb9]
- Updated dependencies [f639953]
- Updated dependencies [e2cbca8]
- Updated dependencies [c5eda7e]
- Updated dependencies [d4ef614]
- Updated dependencies [77343dd]
- Updated dependencies [b727790]
- Updated dependencies [200c20e]
- Updated dependencies [85a5ddb]
- Updated dependencies [d385c10]
- Updated dependencies [aa6dd2d]
- Updated dependencies [d7fd0cf]
- Updated dependencies [26bc638]
  - @openai/agents-core@0.16.0

## 0.15.0

### Patch Changes

- 432b1e3: feat: #630 support PDF file inputs in the AI SDK adapter
- 4fb5efd: fix(extensions): forward AI SDK prompt cache retention
- daefc63: fix: preserve complete AI SDK response text and item ordering (#1593)
- c43354a: fix: align Twilio playback ownership and recover missing input silence
- 512f340: test: enforce silent unit test output
- b397b9d: fix: redact Modal inline mount credential failures
- 066a03c: fix: restrict sandbox mount credentials and preserve final local process output
- db484f6: fix: transform complete AI SDK text within tool boundaries
- c7a91e6: feat: preserve raw provider usage payloads on request
- Updated dependencies [00def07]
- Updated dependencies [d1c585d]
- Updated dependencies [ba85cda]
- Updated dependencies [daefc63]
- Updated dependencies [2ce5c25]
- Updated dependencies [398a592]
- Updated dependencies [75af3ee]
- Updated dependencies [1f617f9]
- Updated dependencies [442cfe3]
- Updated dependencies [d308e1d]
- Updated dependencies [09d5065]
- Updated dependencies [41f5011]
- Updated dependencies [81e0066]
- Updated dependencies [c122399]
- Updated dependencies [5b5a7cb]
- Updated dependencies [9b97dd2]
- Updated dependencies [8249c45]
- Updated dependencies [e006790]
- Updated dependencies [512f340]
- Updated dependencies [066a03c]
- Updated dependencies [b7cb351]
- Updated dependencies [d48b2b0]
- Updated dependencies [96201ba]
- Updated dependencies [c7a91e6]
  - @openai/agents-core@0.15.0

## 0.14.3

### Patch Changes

- 6e32cdd: fix: preserve streamed reasoning provider metadata across events
- 15ac711: fix: resolve ambiguous tool and handoff names consistently with a warning by default and an opt-in error policy, including owner-scoped approvals for nested agents
- 92a0809: fix: enforce sandbox output budgets across core and extension providers
- Updated dependencies [31bc820]
- Updated dependencies [90781d8]
- Updated dependencies [08169df]
- Updated dependencies [1154aa0]
- Updated dependencies [15ac711]
- Updated dependencies [59fa3fc]
- Updated dependencies [2d5d040]
- Updated dependencies [427331f]
- Updated dependencies [4bb80e4]
- Updated dependencies [78f8581]
- Updated dependencies [b4a90f9]
- Updated dependencies [9416c96]
- Updated dependencies [f431475]
- Updated dependencies [9cbba54]
- Updated dependencies [0f9b12e]
- Updated dependencies [92a0809]
- Updated dependencies [1eaa425]
  - @openai/agents-core@0.14.3

## 0.14.2

### Patch Changes

- 0134edc: fix: reject ephemeral manifest paths during sandbox archive hydration
- 25e1cf0: feat: preserve sandbox environment secret references
- Updated dependencies [e8de524]
- Updated dependencies [b4b8b21]
- Updated dependencies [7255289]
- Updated dependencies [25e1cf0]
  - @openai/agents-core@0.14.2

## 0.14.1

### Patch Changes

- 73abbdc: fix: support native Windows host paths in sandbox path grants (#1537)
- Updated dependencies [e4158f1]
- Updated dependencies [73abbdc]
- Updated dependencies [48094d0]
- Updated dependencies [58e3a43]
  - @openai/agents-core@0.14.1

## 0.14.0

### Minor Changes

- 67e9733: feat: disable sensitive model and tool data logging by default with a programmatic opt-in

### Patch Changes

- 929160b: feat: add Vercel S3 bucket mount support
- f7771c1: feat: add default task and turn tracing with a per-run opt-out
- b0aaeec: fix: preserve AI SDK v3 image tool outputs as image URLs, data, and file IDs
- 02ef342: feat: add Programmatic Tool Calling with caller-aware replay, runtime-validated Zod outputs, configuration preflight, examples, and explicit unsupported-adapter errors
- b04baf0: fix(ai-sdk): flush the pending assistant message before user and system turns

  Provider-executed tool search folds its result into the in-progress assistant message and leaves it pending (no flush). The `user` and `system` message branches in `itemsToLanguageV2Messages` did not flush that pending assistant message before pushing their own, so a server tool-search turn followed by a new user turn emitted the assistant message last — the request ended on an assistant message and Anthropic rejected it as an unintended prefill. Route all turn-boundary branches through a shared `flushCurrentAssistantMessage()` helper so the pending assistant is always flushed first.

- e8a4ffa: fix: support AI SDK v4 models and AI SDK 7 peers (#1499)
- c939119: fix: preserve refusal messages in AI SDK history
- fa7c36f: fix: honor sensitive logging flags across runtime error and payload paths
- a3092ca: fix: distinguish missing sandbox paths from inaccessible files and provider failures
- d601be6: fix: pin and verify rclone sandbox installs
- Updated dependencies [f7771c1]
- Updated dependencies [457166e]
- Updated dependencies [b907917]
- Updated dependencies [02ef342]
- Updated dependencies [b45fd21]
- Updated dependencies [efdd60e]
- Updated dependencies [e4f3293]
- Updated dependencies [fa7c36f]
- Updated dependencies [67e9733]
- Updated dependencies [a3092ca]
- Updated dependencies [68cc86b]
- Updated dependencies [4461a35]
- Updated dependencies [84aed6e]
  - @openai/agents-core@0.14.0

## 0.13.5

### Patch Changes

- 2437c35: feat: add AI SDK provider-executed tool search support (#1479)
- 72ca4bc: fix: correlate streamed text deltas with completed output items (#1484)
- f86acf5: chore: bump E2B version
- Updated dependencies [2437c35]
- Updated dependencies [72ca4bc]
- Updated dependencies [f1ae0b4]
  - @openai/agents-core@0.13.5

## 0.13.4

### Patch Changes

- 6c12d5c: fix: concatenate all text parts in AI SDK non-streaming responses instead of keeping only the first
- Updated dependencies [a1670ce]
  - @openai/agents-core@0.13.4

## 0.13.3

### Patch Changes

- Updated dependencies [a1ea36f]
- Updated dependencies [4292ecc]
  - @openai/agents-core@0.13.3

## 0.13.2

### Patch Changes

- Updated dependencies [4c14038]
- Updated dependencies [e5b75e1]
- Updated dependencies [240b6eb]
  - @openai/agents-core@0.13.2

## 0.13.1

### Patch Changes

- Updated dependencies [532ab2b]
- Updated dependencies [ec48462]
  - @openai/agents-core@0.13.1

## 0.13.0

### Patch Changes

- @openai/agents-core@0.13.0

## 0.12.1

### Patch Changes

- 5f57fe1: test: improve agents-core and agents-extensions coverage
- dc7864a: refactor: consolidate internal runtime helpers and adapter normalization
- f105eff: test: tighten Twilio transport test fakes
- Updated dependencies [f064c56]
- Updated dependencies [b65face]
- Updated dependencies [59a67c4]
- Updated dependencies [81d654f]
- Updated dependencies [5f57fe1]
- Updated dependencies [dc7864a]
  - @openai/agents-core@0.12.1

## 0.12.0

### Patch Changes

- 8f6a84b: fix: update the ws dependency to 8.21.0
- Updated dependencies [e044d14]
- Updated dependencies [a8f81cd]
- Updated dependencies [c450c2b]
- Updated dependencies [5350aad]
- Updated dependencies [395699e]
- Updated dependencies [f990172]
  - @openai/agents-core@0.12.0

## 0.11.8

### Patch Changes

- Updated dependencies [dd64ba6]
- Updated dependencies [b740fb3]
  - @openai/agents-core@0.11.8

## 0.11.7

### Patch Changes

- 9c6db7c: fix: preserve complete Vercel PAT credentials while delegating incomplete authentication
- e87c017: Update the Modal sandbox provider for the Modal SDK 0.7.6 sandbox command, filesystem, secrets, and cloud bucket mount APIs.
- edd0a07: fix: expose sandbox error retryability metadata
- 6d9152d: fix: recover expired credentials in legacy Vercel sandbox sessions through SDK authentication
- Updated dependencies [edd0a07]
- Updated dependencies [dfbc3b0]
  - @openai/agents-core@0.11.7

## 0.11.6

### Patch Changes

- Updated dependencies [13f7662]
  - @openai/agents-core@0.11.6

## 0.11.5

### Patch Changes

- 6d61675: fix: #1340 preserve AI SDK output token details in usage tracing
- Updated dependencies [8dc0069]
- Updated dependencies [d2a4687]
- Updated dependencies [1ce5404]
- Updated dependencies [60bba25]
- Updated dependencies [4f28a02]
- Updated dependencies [647810d]
- Updated dependencies [26624a5]
- Updated dependencies [b84c1c4]
- Updated dependencies [cb0b532]
- Updated dependencies [1151713]
  - @openai/agents-core@0.11.5

## 0.11.4

### Patch Changes

- Updated dependencies [087ce4b]
- Updated dependencies [2c993cf]
- Updated dependencies [f36e7b2]
  - @openai/agents-core@0.11.4

## 0.11.3

### Patch Changes

- Updated dependencies [2d39801]
  - @openai/agents-core@0.11.3

## 0.11.2

### Patch Changes

- 19b36e7: fix: avoid duplicating reasoning across parallel tool calls
- 6abf0c8: fix: include Cloudflare sandbox exec and cleanup error details
- f87864c: fix: declare missing undici-types dependency
- c793dfe: fix: include structured sandbox provider error details
- 398b21f: test: isolate and speed up slow sandbox tests
- 8e59259: fix: add configurable sandbox archive extraction limits
- Updated dependencies [3f855d4]
- Updated dependencies [077876e]
- Updated dependencies [9e6d1e3]
- Updated dependencies [2b5c8d2]
- Updated dependencies [398b21f]
- Updated dependencies [8e59259]
- Updated dependencies [c5731d1]
- Updated dependencies [81508e8]
- Updated dependencies [8d2f707]
- Updated dependencies [6883833]
- Updated dependencies [b0d2a68]
  - @openai/agents-core@0.11.2

## 0.11.1

### Patch Changes

- e4a7557: fix: align Blaxel sandbox errors, timeouts, and pause-on-exit behavior
- Updated dependencies [e4a7557]
- Updated dependencies [1a61a5c]
  - @openai/agents-core@0.11.1

## 0.11.0

### Minor Changes

- eb81397: fix: require extra path grants for local sandbox sources outside the base directory

### Patch Changes

- Updated dependencies [eb81397]
- Updated dependencies [295229c]
  - @openai/agents-core@0.11.0

## 0.10.1

### Patch Changes

- Updated dependencies [0cd060f]
  - @openai/agents-core@0.10.1

## 0.10.0

### Patch Changes

- 54f1c85: fix: reject external symlink targets during Cloudflare workspace hydrate
- Updated dependencies [3546add]
- Updated dependencies [0e7cbf0]
- Updated dependencies [2e7e48a]
- Updated dependencies [d31526b]
- Updated dependencies [0630108]
  - @openai/agents-core@0.10.0

## 0.9.1

### Patch Changes

- Updated dependencies [06f425a]
- Updated dependencies [dde1037]
- Updated dependencies [a081190]
  - @openai/agents-core@0.9.1

## 0.9.0

### Minor Changes

- 00b4032: fix: align sandbox mounts with Python and protect rclone credentials
- 2e1d626: feat: add Blaxel sandbox provider
- 2e1d626: feat: add Cloudflare sandbox provider
- 2e1d626: feat: add Daytona sandbox provider
- 2e1d626: feat: add E2B sandbox provider
- 2e1d626: feat: add Modal sandbox provider
- 2e1d626: feat: add Runloop sandbox provider
- 2e1d626: feat: add Vercel sandbox provider
- 6e50eca: fix: narrow sandbox public entrypoint

### Patch Changes

- 42aec36: fix: reject symlink ancestors in remote local sources
- 2e1d626: feat: add sandbox agents core runtime and extension provider package groundwork
- d60993c: fix: support remote sandbox concurrency limits
- 2d2501a: fix: support sandbox filesystem runAs for compatible providers
- Updated dependencies [00b4032]
- Updated dependencies [2e1d626]
- Updated dependencies [16c26e7]
- Updated dependencies [21de64d]
- Updated dependencies [2d2501a]
- Updated dependencies [6e50eca]
- Updated dependencies [a34f506]
- Updated dependencies [30681be]
- Updated dependencies [4a879bb]
  - @openai/agents-core@0.9.0
  - @openai/agents@0.9.0

## 0.8.5

### Patch Changes

- f7dba06: feat: #1186 expose createAiSdkUiMessageStream for AI SDK UI chunks
  - @openai/agents@0.8.5
  - @openai/agents-core@0.8.5

## 0.8.4

### Patch Changes

- d17da19: test: add AI SDK UI boundary coverage
- dde9797: fix: preserve nested audio config in Twilio transport
- Updated dependencies [34c07ef]
- Updated dependencies [4b13496]
- Updated dependencies [7929f7a]
  - @openai/agents-core@0.8.4
  - @openai/agents@0.8.4

## 0.8.3

### Patch Changes

- Updated dependencies [850c91c]
  - @openai/agents-core@0.8.3
  - @openai/agents@0.8.3

## 0.8.2

### Patch Changes

- Updated dependencies [4b99d53]
- Updated dependencies [fe67fb3]
- Updated dependencies [8424092]
- Updated dependencies [88d2539]
- Updated dependencies [50edd08]
- Updated dependencies [1531038]
  - @openai/agents-core@0.8.2
  - @openai/agents@0.8.2

## 0.8.1

### Patch Changes

- Updated dependencies [1227865]
- Updated dependencies [6f49230]
- Updated dependencies [4470af6]
  - @openai/agents-core@0.8.1
  - @openai/agents@0.8.1

## 0.8.0

### Patch Changes

- Updated dependencies [e2e434a]
- Updated dependencies [4f1824f]
- Updated dependencies [0ff9a25]
- Updated dependencies [05dd513]
  - @openai/agents-core@0.8.0
  - @openai/agents@0.8.0

## 0.7.2

### Patch Changes

- Updated dependencies [5f86461]
- Updated dependencies [dc97919]
  - @openai/agents-core@0.7.2
  - @openai/agents@0.7.2

## 0.7.1

### Patch Changes

- Updated dependencies [7fc871a]
  - @openai/agents@0.7.1
  - @openai/agents-core@0.7.1

## 0.7.0

### Minor Changes

- 9bcc3f3: feat: #855 add opt-in model retry policies across models

### Patch Changes

- Updated dependencies [9bcc3f3]
  - @openai/agents-core@0.7.0
  - @openai/agents@0.7.0

## 0.6.0

### Minor Changes

- 09ab47e: fix: remove deprecated top-level AI SDK exports from agents-extensions

  Import `aisdk` and `AiSdkModel` from `@openai/agents-extensions/ai-sdk` instead of `@openai/agents-extensions`.

### Patch Changes

- 559f3d8: fix: allow GA computer tools without display metadata
- ddd97d5: feat: add Responses tool search support
- Updated dependencies [8a5135a]
- Updated dependencies [b2e5236]
- Updated dependencies [94c18cd]
- Updated dependencies [98a62a2]
- Updated dependencies [559f3d8]
- Updated dependencies [4e6b3fb]
- Updated dependencies [ddd97d5]
  - @openai/agents-core@0.6.0
  - @openai/agents@0.6.0

## 0.5.4

### Patch Changes

- Updated dependencies [7ff108b]
  - @openai/agents@0.5.4
  - @openai/agents-core@0.5.4

## 0.5.3

### Patch Changes

- 04b2049: feat: #261 add ai-sdk output text transform hook for provider compatibility
- c1f7a71: docs: update README files
- Updated dependencies [b9c0378]
- Updated dependencies [e9f701e]
- Updated dependencies [c1f7a71]
  - @openai/agents-core@0.5.3
  - @openai/agents@0.5.3

## 0.5.2

### Patch Changes

- Updated dependencies [85cdea4]
- Updated dependencies [3da9364]
  - @openai/agents-core@0.5.2
  - @openai/agents@0.5.2

## 0.5.1

### Patch Changes

- @openai/agents@0.5.1
- @openai/agents-core@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies [c590057]
  - @openai/agents@0.5.0
  - @openai/agents-core@0.5.0

## 0.4.15

### Patch Changes

- Updated dependencies [40c1709]
  - @openai/agents-core@0.4.15
  - @openai/agents@0.4.15

## 0.4.14

### Patch Changes

- Updated dependencies [76a695e]
  - @openai/agents-core@0.4.14
  - @openai/agents@0.4.14

## 0.4.13

### Patch Changes

- Updated dependencies [cbadc0f]
- Updated dependencies [5dfe016]
- Updated dependencies [6698105]
  - @openai/agents-core@0.4.13
  - @openai/agents@0.4.13

## 0.4.12

### Patch Changes

- d9f99b3: fix: #722 normalize data URL images for AI SDK providers
- Updated dependencies [2cd336a]
- Updated dependencies [7a05c7b]
- Updated dependencies [883a114]
- Updated dependencies [deb282d]
  - @openai/agents-core@0.4.12
  - @openai/agents@0.4.12

## 0.4.11

### Patch Changes

- Updated dependencies [afed6f7]
  - @openai/agents-core@0.4.11
  - @openai/agents@0.4.11

## 0.4.10

### Patch Changes

- Updated dependencies [de6a5f3]
  - @openai/agents-core@0.4.10
  - @openai/agents@0.4.10

## 0.4.9

### Patch Changes

- Updated dependencies [0ca2612]
  - @openai/agents-core@0.4.9
  - @openai/agents@0.4.9

## 0.4.8

### Patch Changes

- 4bb2dde: fix(tracing): #955 preserve generation usage metadata via usage.details
- Updated dependencies [4bb2dde]
  - @openai/agents-core@0.4.8
  - @openai/agents@0.4.8

## 0.4.7

### Patch Changes

- 6d202c3: fix(agents-extensions): #945 map AI SDK cacheRead usage to cached_tokens
- Updated dependencies [219a361]
- Updated dependencies [d3aa44f]
  - @openai/agents-core@0.4.7
  - @openai/agents@0.4.7

## 0.4.6

### Patch Changes

- 8a7b58a: feat: add run-context Codex thread reuse with normalized codex tool naming
- Updated dependencies [8a7b58a]
  - @openai/agents-core@0.4.6
  - @openai/agents@0.4.6

## 0.4.5

### Patch Changes

- Updated dependencies [239bc4f]
- Updated dependencies [085eebb]
- Updated dependencies [752d36f]
- Updated dependencies [bf9a5b4]
- Updated dependencies [c1fbe95]
- Updated dependencies [35ab4bd]
- Updated dependencies [3e20bbd]
- Updated dependencies [75c92eb]
  - @openai/agents-core@0.4.5
  - @openai/agents@0.4.5

## 0.4.4

### Patch Changes

- Updated dependencies [14315e3]
  - @openai/agents-core@0.4.4
  - @openai/agents@0.4.4

## 0.4.3

### Patch Changes

- e28d181: test: fail on unexpected stdout/stderr in Vitest
- Updated dependencies [657cda6]
- Updated dependencies [e28d181]
- Updated dependencies [709fa6f]
  - @openai/agents-core@0.4.3
  - @openai/agents@0.4.3

## 0.4.2

### Patch Changes

- 605670e: test(realtime,core,extensions): add coverage for approvals, tracing, MCP, and codex helpers
- 3a2bd9e: feat: add AI SDK data/text stream response adapters for streamed runs
- Updated dependencies [d76dcfd]
- Updated dependencies [605670e]
- Updated dependencies [f1b6f7f]
- Updated dependencies [7a1fc88]
- Updated dependencies [3a2bd9e]
- Updated dependencies [9d10652]
  - @openai/agents-core@0.4.2
  - @openai/agents@0.4.2

## 0.4.1

### Patch Changes

- Updated dependencies [60a48d7]
- Updated dependencies [648a461]
- Updated dependencies [6cc01be]
  - @openai/agents-core@0.4.1
  - @openai/agents@0.4.1

## 0.4.0

### Minor Changes

- e8935bf: chore: #868 make @ai-sdk/provider an optional peer dependency to support v2 and v3
- 2bce164: feat: #561 Drop Zod v3 support and require Zod v4 for schema-based tools and outputs

### Patch Changes

- Updated dependencies [2bce164]
- Updated dependencies [4feaaae]
  - @openai/agents@0.4.0
  - @openai/agents-core@0.4.0

## 0.3.9

### Patch Changes

- da85934: Improve Codex tool ergonomics: support onStream event hooks, handle additional Codex item types, and fix output schema/inputs validation.
- da85934: feat: Add experimental codex tool module
- Updated dependencies [f0ad706]
  - @openai/agents-core@0.3.9
  - @openai/agents@0.3.9

## 0.3.8

### Patch Changes

- c6f0211: Fix : correctly extract token counts when AI SDK providers return them as objects instead of numbers (e.g. @ai-sdk/google)
- d18eb0b: Add regression tests covering agent scenarios
- c8a9c1d: fix: #709 Share tracing context across runtimes to prevent Deno aisdk context loss
- a752980: feat: Add ai-sdk v3 support and improve other provider compatibility
- Updated dependencies [3b368cb]
- Updated dependencies [303e95e]
- Updated dependencies [d18eb0b]
- Updated dependencies [5d9b751]
- Updated dependencies [a0fc1dc]
- Updated dependencies [da82f9c]
- Updated dependencies [20cb95f]
- Updated dependencies [762d98c]
- Updated dependencies [c8a9c1d]
- Updated dependencies [e0ba932]
- Updated dependencies [41c1b89]
- Updated dependencies [b233ea5]
  - @openai/agents-core@0.3.8
  - @openai/agents@0.3.8

## 0.3.7

### Patch Changes

- Updated dependencies [af1c6c9]
  - @openai/agents-core@0.3.7
  - @openai/agents@0.3.7

## 0.3.6

### Patch Changes

- Updated dependencies [af20625]
- Updated dependencies [e89a54a]
- Updated dependencies [c536421]
- Updated dependencies [12d4e44]
- Updated dependencies [b1ca7c3]
- Updated dependencies [f7159aa]
  - @openai/agents-core@0.3.6
  - @openai/agents@0.3.6

## 0.3.5

### Patch Changes

- 9e1549a: feat(agents-extensions): #628 add Anthropic extended thinking support
- 2a77585: Improve AI SDK error messages in tracing to include comprehensive error details like responseBody, statusCode, and responseHeaders when tracing is enabled.
- Updated dependencies [2cb61b0]
- Updated dependencies [2a4a696]
- Updated dependencies [820fbce]
- Updated dependencies [970b086]
- Updated dependencies [dccc9b3]
- Updated dependencies [378d421]
- Updated dependencies [bdbc87d]
- Updated dependencies [dd1a813]
  - @openai/agents-core@0.3.5
  - @openai/agents@0.3.5

## 0.3.4

### Patch Changes

- 870cc20: fix: preserve Gemini thought_signature in multi-turn tool calls
- 4ea9550: fix: #708 data: string in an input_image message item does not work with some providers
- Updated dependencies [2e09baf]
- Updated dependencies [d1d7842]
- Updated dependencies [c252cb5]
- Updated dependencies [0345a4c]
  - @openai/agents-core@0.3.4
  - @openai/agents@0.3.4

## 0.3.3

### Patch Changes

- 22865ae: feat: #678 Add a list of per-request usage data to Usage
- Updated dependencies [18fec56]
- Updated dependencies [b94432b]
- Updated dependencies [0404173]
- Updated dependencies [ef0a6d8]
- Updated dependencies [22865ae]
  - @openai/agents-core@0.3.3
  - @openai/agents@0.3.3

## 0.3.2

### Patch Changes

- Updated dependencies [184e5d0]
- Updated dependencies [0a808d2]
  - @openai/agents-core@0.3.2
  - @openai/agents@0.3.2

## 0.3.1

### Patch Changes

- 2b57c4e: introduce new shell and apply_patch tools
- Updated dependencies [2b57c4e]
  - @openai/agents-core@0.3.1
  - @openai/agents@0.3.1

## 0.3.0

### Patch Changes

- b3148a2: Fix open ai compatible models misuse '' in tools arguments call when an empty object is the valid option
- Updated dependencies [1a5326f]
  - @openai/agents-core@0.3.0
  - @openai/agents@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies [76e5adb]
  - @openai/agents-core@0.2.1
  - @openai/agents@0.2.1

## 0.2.0

### Minor Changes

- 0e01da0: feat: #313 Enable tools to return image/file data to an Agent
- 27915f7: feat: #561 support both zod3 and zod4

### Patch Changes

- Updated dependencies [0e01da0]
- Updated dependencies [27915f7]
  - @openai/agents-core@0.2.0
  - @openai/agents@0.2.0

## 0.1.5

### Patch Changes

- 2dfb4fd: feat: add factory-based Cloudflare support.
  - Realtime (WebSocket): add `createWebSocket` and `skipOpenEventListeners` options to enable custom socket creation and connection state control for specialized runtimes.
  - Extensions: add `CloudflareRealtimeTransportLayer`, which performs a `fetch()`-based WebSocket upgrade on Cloudflare/workerd and integrates via the WebSocket factory.
  - @openai/agents@0.1.5

## 0.1.2

### Patch Changes

- ffcd204: fix: #239 enable to pass toolChoice through ai-sdk
  - @openai/agents@0.1.2

## 0.1.0

### Minor Changes

- 2e6933a: Fix #283 #291 #300 migrate ai-sdk/provider to v2
- f1e2f60: moving realtime to the new GA API and add MCP support

### Patch Changes

- 03ebbaa: Loosen the `@openai/agents` dep's version range
- Updated dependencies [80e1fc1]
- Updated dependencies [2260e21]
- Updated dependencies [79a1999]
  - @openai/agents@0.1.0

## 0.0.17

### Patch Changes

- f825f71: Fix #187 Agent outputType type error with zod@3.25.68+
- 5d247a5: Fix #245 CJS resolution failure
- Updated dependencies [f825f71]
- Updated dependencies [5d247a5]
  - @openai/agents@0.0.17

## 0.0.16

### Patch Changes

- 1bb4d86: Fix #233 - eliminate confusion with "input_text" type items with role: "assistant"
- 191b82a: fix: the aisdk extension should grab output when toolCalls is a blank array

  When the output of a provider includes an empty tool calls array, we'd mistakenly skip over the text result. This patch checks for that condition.

- b487db1: Fix: clamp and floor `audio_end_ms` in interrupts to prevent Realtime API error with fractional speeds (#315)
  - @openai/agents@0.0.16

## 0.0.15

### Patch Changes

- @openai/agents@0.0.15

## 0.0.14

### Patch Changes

- 63e534b: Fix #259 Failing to send trace data with usage for ai-sdk models
  - @openai/agents@0.0.14

## 0.0.13

### Patch Changes

- @openai/agents@0.0.13

## 0.0.12

### Patch Changes

- f6e68f4: fix(realtime-ws): stop accidental cancellation error
  - @openai/agents@0.0.12

## 0.0.11

### Patch Changes

- a153963: Tentative fix for #187 : Lock zod version to <=3.25.67
- 0664056: Add tracing usage telemetry to aiSdk
  - @openai/agents@0.0.11

## 0.0.10

### Patch Changes

- 955e6f1: Fix #152 empty arguments parsing error in ai-sdk extension
- 787968b: fix: use web standard event apis for twilio websocket
- Updated dependencies [787968b]
  - @openai/agents@0.0.10

## 0.0.9

### Patch Changes

- fb9ca4f: fix(aisdk): make providerData less opinionated and pass to content
  - @openai/agents@0.0.9

## 0.0.8

### Patch Changes

- ef64938: fix(aisdk): handle non number token values
- 0565bf1: Add details to output guardrail execution
  - @openai/agents@0.0.8

## 0.0.7

### Patch Changes

- @openai/agents@0.0.7

## 0.0.6

### Patch Changes

- @openai/agents@0.0.6

## 0.0.5

### Patch Changes

- @openai/agents@0.0.5

## 0.0.4

### Patch Changes

- 0f4850e: Fix #34 by adjusting the internals of ai-sdk integration
  - @openai/agents@0.0.4

## 0.0.3

### Patch Changes

- @openai/agents@0.0.3

## 0.0.2

### Patch Changes

- @openai/agents@0.0.2

## 0.0.1

### Patch Changes

- aaa6d08: Initial release
- Updated dependencies [aaa6d08]
  - @openai/agents@0.0.1

## 0.0.1-next.0

### Patch Changes

- Initial release
- Updated dependencies
  - @openai/agents@0.0.1-next.0
