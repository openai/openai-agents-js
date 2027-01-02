# @openai/agents-realtime

## 0.26.0

### Patch Changes

- cac2f1e: fix(realtime): require both model and tool logging opt-ins for function call error details
- 583cc16: fix(deps): bump ws from 8.23.2 to 8.23.3
- 4675696: test(realtime): cover disconnects during an approved tool's input guardrail (openai/openai-agents-python#6868)
- 24404e9: chore: refresh development dependencies for extensions and realtime
- 6527cbb: fix(realtime): Keep voice guardrails and follow-up responses independent of parallel text cancellation (openai/openai-agents-python#7078).
- 5c83c6c: feat(agents): add direct skills and plugins with scoped resources and scripts

  UnixLocal and Docker now wait for pending writes and remove the new workspace if staging fails.

- 2707442: fix(realtime): Preserve edits to messages made before their creation is acknowledged (#3096).
- 13d2e8d: fix(realtime): preserve voice interruption on Twilio when an out-of-band response overlaps the default turn (#3172)
- da09e3c: fix(realtime): preserve tool choice across agent updates when previewing session settings during connection setup (#3097).
- cf48c17: fix(deps): update ws to 8.23.4
- 3a640fa: fix: Preserve lifecycle and stream typing with Node.js 26 development types.
- 8d091bd: fix(realtime): reject repeated item IDs in one history update before sending any changes
- f367fa8: fix(deps): update compatible dependencies while retaining supported docs, Expo, Daytona, and Modal versions.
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

- bfb48c0: fix(realtime): isolate default audio settings and output modalities so editing a session payload cannot change other sessions (#2983).
- 825a3d9: fix(mcp): Align strict local MCP approvals and input guardrails with dispatch while preserving explicit nulls. Reject unverifiable requests or restore again to review them. The SDK blocks changed arguments after approval. Upgrade workers before sharing RunState 1.28 checkpoints for tool-level approvals with null arguments and save them with state.toString() or JSON.stringify(state) (openai/openai-agents-python#6830).
- 1a68a6d: fix(realtime): preserve the active agent and tool dispatch when reading the initial session config (#2981)
- c8ed47d: fix(realtime): Ignore object key order when comparing history items so retained audio and MCP items no longer block unrelated deletions.
- 87a8069: fix(realtime): prevent duplicate ScriptedRealtimeTransport.once() calls during nested emissions (#2977)
- 75866e9: fix(realtime): preserve video track state when muting or unmuting WebRTC audio (#2986)
- f207890: fix: improve tool tracing, session cleanup, and approval handling across SDKs
- 03071a0: fix(realtime): Honor the model passed to `RealtimeSession.connect()` for one connection and restore the configured model on reconnect (#2978).
- 8b07745: fix(realtime): Reject reordering existing history items before sending any changes (#2982).
- 363a4d0: fix(realtime): keep tool dispatch consistent after handoff listener errors, skip MCP follow-ups after close, and allow reconnecting when a WebRTC data channel closes (#3016, #3013, #3018)
- 47deca2: fix(realtime): Avoid duplicate creates when a history update repeats a pending message correction (#2988).
- f4bd1bc: fix(realtime): prevent a preview voice from overriding the next connection (#3015)
- 050ca5b: fix(realtime): cancel the active WebRTC response when an `agent_start` listener interrupts synchronously (#3014)
- 313f59a: fix(realtime): Keep the active agent and tool dispatch consistent when session updates fail or overlap (#2984, #2987).
- a84924c: docs(realtime): document the item and call IDs custom transports need for tool results (#3017)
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

### Patch Changes

- 11d37e7: fix(deps): bump ws from 8.23.1 to 8.23.2.
- 6bbeed0: fix(realtime): use `gpt-live-transcribe` for Realtime input captions by default. Set `audio.input.transcription` to select another model or pass `null` to disable transcription.
- 2492a13: feat(mcp): Set `mcpConfig.toolNeedsApproval` to `true` on an agent to ask for approval for each local MCP tool call. Pass a callback to select which calls need approval. Upgrade all workers before enabling the policy. If the listed tool changes, start a new run. Restore the pending run before approving a call. Saved approvals cannot authorize these calls (#2903).
- 8bffb21: fix(realtime): Prevent late WebSocket audio from restarting playback after a manual interruption (openai/openai-agents-python#6227).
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

- ab6167e: fix(deps): update SDK dependencies and preserve filesystem snapshot timeouts and nonexpiring images with Modal 0.7 and 0.11.
- 735ee42: fix(build): Preserve ESM and CommonJS SDK builds and declarations with TypeScript 6.
- 013843d: fix: Reject Realtime MCP approval requests with malformed arguments and log a warning. Valid requests still reach the approval handler.
- 6f8fbaa: fix: update the ws dependency to 8.23.0.
- 6653c6c: fix(core): expose hosted MCP request arguments on RunToolApprovalItem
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

- 93f5dc6: fix(realtime): honor OPENAI_AGENTS_DISABLE_TRACING for Realtime API tracing (#2768)
- 569f5c7: fix(realtime): Reject `updateHistory()` edits with a `function_call` replacement before deleting any items (#645).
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

### Patch Changes

- efe1bde: Update compatible dependencies and preserve nested response usage details with the existing bounded schema.
- 5c18e71: fix(realtime): clean up WebRTC peer replacements and owned microphone tracks
- 4ba85d2: fix(realtime): ignore pending agent updates after close or reconnect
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

### Minor Changes

- be4f1f9: fix: Preserve bounded JSON usage metadata and reuse OpenAI wire types; breaking types require narrowing usage details, Realtime image content, nullable MCP descriptions, unknown schemas/tracing metadata, and optional transcription breakdowns; saved states retain schema 1.23 when compatible and use 1.24 for richer metadata or newer nested runs.

### Patch Changes

- 50f6b68: fix: refresh compatible SDK, toolchain, and example dependencies
- 870954a: fix(realtime): Cancel active WebSocket responses on manual interrupt before audio starts.
- 2bb5fbf: chore: refresh the Vite development dependency.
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

### Patch Changes

- 4521cf5: fix: refresh WebSocket dependencies and development tooling.
- 9687b54: fix: Reject WebRTC connections when the server reports an error before the initial session configuration is acknowledged (#466).
- 980423f: fix: preserve Twilio audio format defaults when session audio configuration is omitted (#2072).
- 0dd1ef8: fix: update the Realtime browser bundler to Vite 8.
- Updated dependencies [989513a]
- Updated dependencies [7b05470]
- Updated dependencies [976579e]
  - @openai/agents-core@0.21.0

## 0.20.0

### Patch Changes

- df20529: fix: Preserve audio interruption after generation with transport-appropriate buffer clearing and response-specific playback duration.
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

- 39decd7: fix: bind conditional tool approvals to isolated normalized execution input in core and Realtime, re-evaluate current policies on durable approval resumes, reject uncopyable normalized values before conditional approval, and preserve invalid-input handling (#1914, #1915).
- 3515c29: fix: redact default function-tool and Realtime approval parse failures; require explicit invocation policy for sensitive error traces and clarify when custom errorFunction feedback applies.

### Patch Changes

- 506f736: fix: prevent stack overflow when encoding large Realtime audio buffers.
- 817161d: build: Generate package metadata with native Node.js TypeScript support.
- 734144c: fix: release waiting tasks after automatic realtime response requests are satisfied by coalescing.
- 7b534bb: fix(realtime): keep conversation order when updateHistory corrects or inserts items, including overlapping edits
- 7f135af: fix: update compatible runtime and development dependencies.
- 7efc536: fix: update compatible workspace dependencies while preserving supported provider and Expo versions.
- efd907f: fix: Clear stale tools when switching to a tool-less Realtime agent without a prompt while preserving existing empty-tool configuration behavior.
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

- f3bfca2: fix: attribute Realtime turn completion to its response agent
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

- b55e89f: chore: organize Realtime session tool execution, approval, and timeout tests by responsibility.
- a690858: fix: reject mcp_call, mcp_tool_call, and mcp_approval_request additions/updates in resetHistory with a UserError

  Previously, adding a new MCP item in `resetHistory()` was silently ignored, while updating an existing MCP item sent `conversation.item.delete` without ever recreating it, permanently dropping the item from the live conversation and, after the server ack, from local history too. Neither case produced a warning. `resetHistory()` now throws before sending any client event when an MCP item would be added or updated, including a same-ID replacement that swaps an MCP item for a different item type; unchanged MCP items still no-op and explicit removals still send their delete as before.

- b0bc62d: fix(realtime): keep guardrail feedback generation safe for non-JSON output info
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

- 2918ec0: fix: reject unsupported assistant audio history replay before remote history mutation
- d85dd2c: fix: fall back to 24kHz PCM for non-finite realtime audio rates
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

- d1c585d: feat: support React Native package conditions for portable core and Realtime shims
- 1f617f9: fix: bind tool approvals and completed replays to canonical invocations
- 49fe593: feat: support GA Realtime transcription options in session configuration
- 1a3d6e6: fix(agents-realtime): accept `{ type: "duration", seconds }` usage on `conversation.item.input_audio_transcription.completed` so `whisper-1` (duration-billed) transcripts no longer fall through to the generic-event path and skip the typed emit and retrieve fallback
- 21ec503: fix(realtime): keep a caller-supplied WebRTC media stream alive on close

  `OpenAIRealtimeWebRTC.close()` no longer stops the tracks of a `mediaStream` passed in through the transport options. That stream now stays owned by the application, so it remains usable for a level meter, a recorder, or a later reconnect, and the application is responsible for calling `stop()` on its tracks when it is done with it. A microphone the transport opens itself, when `mediaStream` is omitted, is still stopped by `close()` as before.

  `close()` leaves the mute state alone. A caller-supplied track keeps whatever `enabled` value it had, and `muted` keeps reporting what it reported before the close, matching the default microphone path.

- d48b2b0: fix: scope persistent hosted MCP approvals by server and tool identity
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

- 00bfb9d: fix: clean up failed Realtime connection attempts
- a94f376: fix: accept status-less and incomplete Realtime conversation message items (#1571)
- 73cce94: fix: apply realtime output guardrails to text deltas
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

- a835a59: fix: preserve raw Realtime server event payloads
- Updated dependencies [e8de524]
- Updated dependencies [b4b8b21]
- Updated dependencies [7255289]
- Updated dependencies [25e1cf0]
  - @openai/agents-core@0.14.2

## 0.14.1

### Patch Changes

- Updated dependencies [e4158f1]
- Updated dependencies [73abbdc]
- Updated dependencies [48094d0]
- Updated dependencies [58e3a43]
  - @openai/agents-core@0.14.1

## 0.14.0

### Minor Changes

- 67e9733: feat: disable sensitive model and tool data logging by default with a programmatic opt-in

### Patch Changes

- 457166e: fix: redact sensitive tool and model data from error logs
- 02ef342: feat: add Programmatic Tool Calling with caller-aware replay, runtime-validated Zod outputs, configuration preflight, examples, and explicit unsupported-adapter errors
- efdd60e: fix: fail closed when dynamic tool approval receives invalid arguments
- fa7c36f: fix: honor sensitive logging flags across runtime error and payload paths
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

- Updated dependencies [2437c35]
- Updated dependencies [72ca4bc]
- Updated dependencies [f1ae0b4]
  - @openai/agents-core@0.13.5

## 0.13.4

### Patch Changes

- Updated dependencies [a1670ce]
  - @openai/agents-core@0.13.4

## 0.13.3

### Patch Changes

- a1ea36f: test: improve retry, MCP approval, and Realtime sequencing coverage
- Updated dependencies [a1ea36f]
- Updated dependencies [4292ecc]
  - @openai/agents-core@0.13.3

## 0.13.2

### Patch Changes

- 760ef8e: fix(realtime): surface the provider error when the WebRTC `/realtime/calls` request fails

  The WebRTC transport now checks `response.ok` before treating the `/realtime/calls` response as an SDP answer. On a non-2xx response it throws an error carrying the provider's message (e.g. `insufficient_quota`, invalid ephemeral key) instead of passing the error body to `setRemoteDescription`, which previously surfaced as an opaque "Failed to parse SessionDescription".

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

### Minor Changes

- 00b418e: feat: update realtime model support and default to gpt-realtime-2.1

### Patch Changes

- @openai/agents-core@0.13.0

## 0.12.1

### Patch Changes

- dc7864a: refactor: consolidate internal runtime helpers and adapter normalization
- Updated dependencies [f064c56]
- Updated dependencies [b65face]
- Updated dependencies [59a67c4]
- Updated dependencies [81d654f]
- Updated dependencies [5f57fe1]
- Updated dependencies [dc7864a]
  - @openai/agents-core@0.12.1

## 0.12.0

### Minor Changes

- 1a5e2c0: fix: prevent ambiguous Realtime tool dispatch across agent handoffs

### Patch Changes

- 90d46ee: fix: ignore malformed realtime messages without throwing an error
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

- dd64ba6: feat: add opt-in pre-approval tool input guardrails
- Updated dependencies [dd64ba6]
- Updated dependencies [b740fb3]
  - @openai/agents-core@0.11.8

## 0.11.7

### Patch Changes

- Updated dependencies [edd0a07]
- Updated dependencies [dfbc3b0]
  - @openai/agents-core@0.11.7

## 0.11.6

### Patch Changes

- Updated dependencies [13f7662]
  - @openai/agents-core@0.11.6

## 0.11.5

### Patch Changes

- 5610234: fix: add realtime MCP tracing regression coverage
- 989a458: fix: delay WebRTC close for transient peer disconnects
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

- 3dc9b90: fix: avoid auto responses for unknown realtime tools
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

- 454f0b7: fix: preserve realtime output audio content from output item events
- a3d28b1: fix: treat null realtime audio channels as unset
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

- Updated dependencies [e4a7557]
- Updated dependencies [1a61a5c]
  - @openai/agents-core@0.11.1

## 0.11.0

### Minor Changes

- 295229c: fix: upgrade realtime defaults and model support for gpt-realtime-2

### Patch Changes

- Updated dependencies [eb81397]
- Updated dependencies [295229c]
  - @openai/agents-core@0.11.0

## 0.10.1

### Patch Changes

- 0cd060f: fix: validate hosted MCP approval policies
- Updated dependencies [0cd060f]
  - @openai/agents-core@0.10.1

## 0.10.0

### Patch Changes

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

### Patch Changes

- Updated dependencies [00b4032]
- Updated dependencies [2e1d626]
- Updated dependencies [16c26e7]
- Updated dependencies [2d2501a]
- Updated dependencies [6e50eca]
- Updated dependencies [a34f506]
- Updated dependencies [30681be]
- Updated dependencies [4a879bb]
  - @openai/agents-core@0.9.0

## 0.8.5

### Patch Changes

- @openai/agents-core@0.8.5

## 0.8.4

### Patch Changes

- 6ad32cb: fix: fail fast on unsupported SIP VAD fields (#741)
- Updated dependencies [34c07ef]
- Updated dependencies [4b13496]
- Updated dependencies [7929f7a]
  - @openai/agents-core@0.8.4

## 0.8.3

### Patch Changes

- Updated dependencies [850c91c]
  - @openai/agents-core@0.8.3

## 0.8.2

### Patch Changes

- 4b99d53: chore: format agents-core and agents-realtime sources
- Updated dependencies [4b99d53]
- Updated dependencies [fe67fb3]
- Updated dependencies [8424092]
- Updated dependencies [88d2539]
- Updated dependencies [50edd08]
- Updated dependencies [1531038]
  - @openai/agents-core@0.8.2

## 0.8.1

### Patch Changes

- 36a368b: fix: defer realtime response.create until the previous turn finishes
- Updated dependencies [1227865]
- Updated dependencies [6f49230]
- Updated dependencies [4470af6]
  - @openai/agents-core@0.8.1

## 0.8.0

### Minor Changes

- 3ccd31c: fix: upgrade the default realtime model to gpt-realtime-1.5

### Patch Changes

- 05dd513: fix(mcp): resolve MCP server wrapper issues
- Updated dependencies [e2e434a]
- Updated dependencies [4f1824f]
- Updated dependencies [0ff9a25]
- Updated dependencies [05dd513]
  - @openai/agents-core@0.8.0

## 0.7.2

### Patch Changes

- Updated dependencies [5f86461]
- Updated dependencies [dc97919]
  - @openai/agents-core@0.7.2

## 0.7.1

### Patch Changes

- Updated dependencies [7fc871a]
  - @openai/agents-core@0.7.1

## 0.7.0

### Patch Changes

- Updated dependencies [9bcc3f3]
  - @openai/agents-core@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [8a5135a]
- Updated dependencies [b2e5236]
- Updated dependencies [94c18cd]
- Updated dependencies [98a62a2]
- Updated dependencies [559f3d8]
- Updated dependencies [4e6b3fb]
- Updated dependencies [ddd97d5]
  - @openai/agents-core@0.6.0

## 0.5.4

### Patch Changes

- 7ff108b: feat: add custom rejection messages for approval rejects
- Updated dependencies [7ff108b]
  - @openai/agents-core@0.5.4

## 0.5.3

### Patch Changes

- b9c0378: perf: speed up tracing and realtime unit tests
- Updated dependencies [b9c0378]
- Updated dependencies [e9f701e]
  - @openai/agents-core@0.5.3

## 0.5.2

### Patch Changes

- Updated dependencies [85cdea4]
- Updated dependencies [3da9364]
  - @openai/agents-core@0.5.2

## 0.5.1

### Patch Changes

- 36bb158: fix: sync OpenAI realtime model autocomplete names
  - @openai/agents-core@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies [c590057]
  - @openai/agents-core@0.5.0

## 0.4.15

### Patch Changes

- Updated dependencies [40c1709]
  - @openai/agents-core@0.4.15

## 0.4.14

### Patch Changes

- Updated dependencies [76a695e]
  - @openai/agents-core@0.4.14

## 0.4.13

### Patch Changes

- Updated dependencies [cbadc0f]
- Updated dependencies [5dfe016]
- Updated dependencies [6698105]
  - @openai/agents-core@0.4.13

## 0.4.12

### Patch Changes

- e1f1805: fix: #582 prevent duplicate realtime session events after reconnect
- 9dca060: fix: #551 preserve pre-tool assistant transcript in realtime agent_end events
- Updated dependencies [2cd336a]
- Updated dependencies [7a05c7b]
- Updated dependencies [883a114]
- Updated dependencies [deb282d]
  - @openai/agents-core@0.4.12

## 0.4.11

### Patch Changes

- 58e2334: fix: normalize realtime turnDetection modelVersion to model_version
- Updated dependencies [afed6f7]
  - @openai/agents-core@0.4.11

## 0.4.10

### Patch Changes

- de6a5f3: feat(core,realtime): add function tool timeouts and trace metadata propagation
- Updated dependencies [de6a5f3]
  - @openai/agents-core@0.4.10

## 0.4.9

### Patch Changes

- Updated dependencies [0ca2612]
  - @openai/agents-core@0.4.9

## 0.4.8

### Patch Changes

- 1228138: fix(agents-realtime): wait for session.updated ack before resolving connect()

  WebRTC `connect()` previously resolved immediately after sending session config, before the server acknowledged it. This caused a race where audio could flow to the server before instructions, tools, and modalities were applied — the server would silently use defaults instead.

  `connect()` now waits for the `session.updated` event from the server before resolving, with a 5-second hard timeout as a safety net. No consumer code changes required.

- Updated dependencies [4bb2dde]
  - @openai/agents-core@0.4.8

## 0.4.7

### Patch Changes

- Updated dependencies [219a361]
- Updated dependencies [d3aa44f]
  - @openai/agents-core@0.4.7

## 0.4.6

### Patch Changes

- Updated dependencies [8a7b58a]
  - @openai/agents-core@0.4.6

## 0.4.5

### Patch Changes

- 75c92eb: feat: add toolErrorFormatter callback for approval rejection tool outputs
- Updated dependencies [239bc4f]
- Updated dependencies [085eebb]
- Updated dependencies [752d36f]
- Updated dependencies [bf9a5b4]
- Updated dependencies [c1fbe95]
- Updated dependencies [35ab4bd]
- Updated dependencies [3e20bbd]
- Updated dependencies [75c92eb]
  - @openai/agents-core@0.4.5

## 0.4.4

### Patch Changes

- Updated dependencies [14315e3]
  - @openai/agents-core@0.4.4

## 0.4.3

### Patch Changes

- e28d181: test: fail on unexpected stdout/stderr in Vitest
- Updated dependencies [657cda6]
- Updated dependencies [e28d181]
- Updated dependencies [709fa6f]
  - @openai/agents-core@0.4.3

## 0.4.2

### Patch Changes

- 605670e: test(realtime,core,extensions): add coverage for approvals, tracing, MCP, and codex helpers
- Updated dependencies [d76dcfd]
- Updated dependencies [605670e]
- Updated dependencies [f1b6f7f]
- Updated dependencies [7a1fc88]
- Updated dependencies [3a2bd9e]
- Updated dependencies [9d10652]
  - @openai/agents-core@0.4.2

## 0.4.1

### Patch Changes

- 648a461: fix: handle legacy fileId fallback and expand coverage
- Updated dependencies [60a48d7]
- Updated dependencies [648a461]
- Updated dependencies [6cc01be]
  - @openai/agents-core@0.4.1

## 0.4.0

### Minor Changes

- 2bce164: feat: #561 Drop Zod v3 support and require Zod v4 for schema-based tools and outputs

### Patch Changes

- Updated dependencies [2bce164]
- Updated dependencies [4feaaae]
  - @openai/agents-core@0.4.0

## 0.3.9

### Patch Changes

- Updated dependencies [f0ad706]
  - @openai/agents-core@0.3.9

## 0.3.8

### Patch Changes

- 65880e8: fix(realtime): #820 null values for noise_reduction / transcription / turn_detection are ignored
- d18eb0b: Add regression tests covering agent scenarios
- f2ccd93: fix: whitelist realtime session tool payload to documented fields
- 20cb95f: feat: Add tool input/output guardrails to TS SDK
- ba4a612: fix: #816 preserve falsy turn detection config values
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

## 0.3.7

### Patch Changes

- Updated dependencies [af1c6c9]
  - @openai/agents-core@0.3.7

## 0.3.6

### Patch Changes

- Updated dependencies [af20625]
- Updated dependencies [e89a54a]
- Updated dependencies [c536421]
- Updated dependencies [12d4e44]
- Updated dependencies [b1ca7c3]
- Updated dependencies [f7159aa]
  - @openai/agents-core@0.3.6

## 0.3.5

### Patch Changes

- 1300121: feat(realtime): Add usage field to input audio transcription completed event
- 2a4a696: feat: #762 Add turnInput (optional) to agent_start event hooks
- Updated dependencies [2cb61b0]
- Updated dependencies [2a4a696]
- Updated dependencies [820fbce]
- Updated dependencies [970b086]
- Updated dependencies [dccc9b3]
- Updated dependencies [378d421]
- Updated dependencies [bdbc87d]
- Updated dependencies [dd1a813]
  - @openai/agents-core@0.3.5

## 0.3.4

### Patch Changes

- Updated dependencies [2e09baf]
- Updated dependencies [d1d7842]
- Updated dependencies [c252cb5]
- Updated dependencies [0345a4c]
  - @openai/agents-core@0.3.4

## 0.3.3

### Patch Changes

- 46df17d: fix: #523 transcript removal issue when being interrupted
- d84976a: fix: #675 top-level voice param in realtime session confid does not work
- Updated dependencies [18fec56]
- Updated dependencies [b94432b]
- Updated dependencies [0404173]
- Updated dependencies [ef0a6d8]
- Updated dependencies [22865ae]
  - @openai/agents-core@0.3.3

## 0.3.2

### Patch Changes

- Updated dependencies [184e5d0]
- Updated dependencies [0a808d2]
  - @openai/agents-core@0.3.2

## 0.3.1

### Patch Changes

- 2b57c4e: introduce new shell and apply_patch tools
- Updated dependencies [2b57c4e]
  - @openai/agents-core@0.3.1

## 0.3.0

### Patch Changes

- 642a79b: fix: #639 Type issue with realtime agent handoffs
- 4c1192d: fix: #633 fix a bug where tracingDisabled in realtime config does not work
- 14016fd: feat: #439 add SIP support for realtime agent runner
- 8c93873: fix: #613 Listen to peerConnection state in `OpenAIRealtimeWebRTC` to detect disconnects
- Updated dependencies [1a5326f]
  - @openai/agents-core@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies [76e5adb]
  - @openai/agents-core@0.2.1

## 0.2.0

### Minor Changes

- 27915f7: feat: #561 support both zod3 and zod4

### Patch Changes

- Updated dependencies [0e01da0]
- Updated dependencies [27915f7]
  - @openai/agents-core@0.2.0

## 0.1.11

### Patch Changes

- Updated dependencies [3417f25]
  - @openai/agents-core@0.1.11

## 0.1.10

### Patch Changes

- cad0baa: Resolved typo with usage events
- Updated dependencies [73ee587]
- Updated dependencies [e0b46c4]
- Updated dependencies [3023dc0]
  - @openai/agents-core@0.1.10

## 0.1.8

### Patch Changes

- bb18a43: fix: #552 WebSocket Realtime Agent: invalid_request_error with decimal audio_end_ms data
- Updated dependencies [f3d1ff8]
  - @openai/agents-core@0.1.8

## 0.1.7

### Patch Changes

- 0fd8b6e: feat: #478 add isEnabled to handoffs & agents as tools
- 926bc13: fix: #494 Voice input transcription failing in realtime-demo
- Updated dependencies [becabb9]
- Updated dependencies [0fd8b6e]
- Updated dependencies [be686e9]
- Updated dependencies [74a6ca3]
  - @openai/agents-core@0.1.7

## 0.1.6

### Patch Changes

- Updated dependencies [3115177]
- Updated dependencies [8516799]
  - @openai/agents-core@0.1.6

## 0.1.5

### Patch Changes

- 2dfb4fd: feat: add factory-based Cloudflare support.
  - Realtime (WebSocket): add `createWebSocket` and `skipOpenEventListeners` options to enable custom socket creation and connection state control for specialized runtimes.
  - Extensions: add `CloudflareRealtimeTransportLayer`, which performs a `fetch()`-based WebSocket upgrade on Cloudflare/workerd and integrates via the WebSocket factory.

## 0.1.4

### Patch Changes

- 18fd902: fix: #495 Realtime session config falls back to legacy format when voice is set
- 1d4984b: Realtime: expose Call ID in OpenAIRealtimeWebRTC
- Updated dependencies [5f4e139]
- Updated dependencies [9147a6a]
  - @openai/agents-core@0.1.4

## 0.1.3

### Patch Changes

- Updated dependencies [74dd52e]
  - @openai/agents-core@0.1.3

## 0.1.2

### Patch Changes

- Updated dependencies [01fad84]
- Updated dependencies [3d652e8]
  - @openai/agents-core@0.1.2

## 0.1.1

### Patch Changes

- b4d315b: feat: Fix #412 add optional details data to function tool execution
- 1cb6188: fix: allow setting an initial tracing configuration for Realtime
- Updated dependencies [b4d315b]
- Updated dependencies [a1c43dd]
- Updated dependencies [2c43bcc]
  - @openai/agents-core@0.1.1

## 0.1.0

### Minor Changes

- f1e2f60: moving realtime to the new GA API and add MCP support

### Patch Changes

- 79a1999: Make docs and comments more consistent using Codex
- 8cf5356: Fix: ensure assistant message items from `response.output_item.done` preserve API status and default to `"completed"` when missing, so `history_updated` no longer stays `"in_progress"` after completion.
- f1e2f60: Add backgroundResult as an option to return tool results without triggering a new response
- Updated dependencies [2260e21]
- Updated dependencies [94f606c]
- Updated dependencies [79a1999]
- Updated dependencies [42702c0]
- Updated dependencies [ecea142]
- Updated dependencies [2b10adc]
- Updated dependencies [f1e2f60]
- Updated dependencies [8fc01fc]
- Updated dependencies [6f1677c]
  - @openai/agents-core@0.1.0

## 0.0.17

### Patch Changes

- f825f71: Fix #187 Agent outputType type error with zod@3.25.68+
- 5d247a5: Fix #245 CJS resolution failure
- Updated dependencies [1cd3266]
- Updated dependencies [f825f71]
- Updated dependencies [5d247a5]
  - @openai/agents-core@0.0.17

## 0.0.16

### Patch Changes

- b487db1: Fix: clamp and floor `audio_end_ms` in interrupts to prevent Realtime API error with fractional speeds (#315)
- a0b1f3b: fix(realtime-session): preserve audio format & other session config fields on agent update
- Updated dependencies [1bb4d86]
- Updated dependencies [4818d5e]
- Updated dependencies [0858c98]
- Updated dependencies [4bfd911]
- Updated dependencies [c42a0a9]
  - @openai/agents-core@0.0.16

## 0.0.15

### Patch Changes

- Updated dependencies [5f7d0d6]
- Updated dependencies [7b437d9]
- Updated dependencies [b65315f]
- Updated dependencies [0fe38c0]
  - @openai/agents-core@0.0.15

## 0.0.14

### Patch Changes

- 08dd469: agents-core, agents-realtime: add MCP tool-filtering support (fixes #162)
- Updated dependencies [08dd469]
- Updated dependencies [d9c4ddf]
- Updated dependencies [fba44d9]
  - @openai/agents-core@0.0.14

## 0.0.13

### Patch Changes

- 9fdecdb: Expose configurable URL in OpenAIRealtimeWebSocket constructor and RealtimeSession.connect.
- 25241e4: Fix missing `audio_start` event; now emitted on first audio chunk per turn
- Updated dependencies [bd463ef]
  - @openai/agents-core@0.0.13

## 0.0.12

### Patch Changes

- a2f78fe: support noise reduction argument
- d9b94b3: Adds support for the speed parameter
- f6e68f4: fix(realtime-ws): stop accidental cancellation error
- 046f8cc: Fix typos across repo
- Updated dependencies [af73bfb]
- Updated dependencies [046f8cc]
- Updated dependencies [ed66acf]
- Updated dependencies [40dc0be]
  - @openai/agents-core@0.0.12

## 0.0.11

### Patch Changes

- 07939c0: Correct typo in RealtimeTransportEventTypes in code and docs
- a153963: Tentative fix for #187 : Lock zod version to <=3.25.67
- 6e0d1bd: Fixes issue #106 where overlapping user inputs caused null transcripts in history
- Updated dependencies [a60eabe]
- Updated dependencies [a153963]
- Updated dependencies [17077d8]
  - @openai/agents-core@0.0.11

## 0.0.10

### Patch Changes

- 787968b: fix: use web standard event apis for twilio websocket
- Updated dependencies [c248a7d]
- Updated dependencies [ff63127]
- Updated dependencies [9c60282]
- Updated dependencies [f61fd18]
- Updated dependencies [c248a7d]
  - @openai/agents-core@0.0.10

## 0.0.9

### Patch Changes

- 49bfe25: Improve the types of turnDetection and inputAudioTranscription in RealtimeAgent configuration
- Updated dependencies [9028df4]
- Updated dependencies [ce62f7c]
  - @openai/agents-core@0.0.9

## 0.0.8

### Patch Changes

- 0565bf1: Add details to output guardrail execution
- Updated dependencies [6e1d67d]
- Updated dependencies [52eb3f9]
- Updated dependencies [9e6db14]
- Updated dependencies [0565bf1]
- Updated dependencies [52eb3f9]
  - @openai/agents-core@0.0.8

## 0.0.7

### Patch Changes

- Updated dependencies [0580b9b]
- Updated dependencies [77c603a]
- Updated dependencies [1fccdca]
- Updated dependencies [2fae25c]
  - @openai/agents-core@0.0.7

## 0.0.6

### Patch Changes

- Updated dependencies [2c6cfb1]
- Updated dependencies [36a401e]
  - @openai/agents-core@0.0.6

## 0.0.5

### Patch Changes

- 6e2445a: Add `changePeerConnection` option to `OpenAIRealtimeWebRTC` allowing interception and replacement of the created `RTCPeerConnection` before the offer is made.
- ca5cf8b: fix(realtime): add zod dependency to package.json
- Updated dependencies [544ed4b]
  - @openai/agents-core@0.0.5

## 0.0.4

### Patch Changes

- Updated dependencies [25165df]
- Updated dependencies [6683db0]
- Updated dependencies [78811c6]
- Updated dependencies [426ad73]
  - @openai/agents-core@0.0.4

## 0.0.3

### Patch Changes

- 68ff0ba: fix: avoid realtime guardrail race condition and detect ongoing response
- Updated dependencies [d7fd8dc]
- Updated dependencies [284d0ab]
  - @openai/agents-core@0.0.3

## 0.0.2

### Patch Changes

- Updated dependencies [a2979b6]
  - @openai/agents-core@0.0.2

## 0.0.1

### Patch Changes

- aaa6d08: Initial release
- Updated dependencies [aaa6d08]
  - @openai/agents-core@0.0.1

## 0.0.1-next.0

### Patch Changes

- Initial release
- Updated dependencies
  - @openai/agents-core@0.0.1-next.0
