---
'@openai/agents-core': patch
'@openai/agents-realtime': patch
---

Use GPT-6 Luna for sandbox memory extraction and GPT-6.2 Sol for consolidation by default. A phase with custom model settings and no selected model keeps its previous model.

Give same-name memory workers distinct handoff or agent-tool routes. Finish ambiguous older runs on their original SDK and graph. When a checkpoint needs the new route information, use the same SDK module for the runner and its agent tools so the parent can receive child approvals and sandbox sessions.

In browsers, use a separate `RunContext` for each concurrent run. When overlapping runs share a context and disagree about a tool approval or rejection reason, inspecting that decision throws an error. A Realtime session owns its context, including between voice turns. To run a text agent alongside it, pass a new `RunContext` with the same application data. Realtime reports an approval conflict again if the transport redelivers the same call. Check for completed effects before starting another call. If parallel tools in one run need to inspect conflicting decisions, set `toolExecution.maxFunctionToolConcurrency` to `1`.
