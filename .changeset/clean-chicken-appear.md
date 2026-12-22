---
'@openai/agents-core': patch
---

fix(agents-core): Prevent saving RunState while a failed streamed input write still needs reconciliation with the same Session (#3054, openai/openai-agents-python#6894).
