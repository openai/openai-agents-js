---
'@openai/agents-core': patch
---

perf(core): Index tool calls and outputs by agent and call ID to speed up RunState checkpoints and tool completion tracking (#3065, #3069).
