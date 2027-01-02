---
'@openai/agents-core': patch
---

fix(core): keep sibling sandbox approval checkpoints separate when agent tools share a named remote snapshot. On approval resume in a turn with multiple agent tools, only a workspace already using the configured ID can reuse it.
