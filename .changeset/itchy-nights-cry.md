---
'@openai/agents-core': patch
---

fix(core): Honor reasoning ID omission for Session history on resume (openai/openai-agents-python#7105). Checkpoints tracking these IDs require a RunState 1.29 reader and must be saved with `state.toString()` or `JSON.stringify(state)`.
