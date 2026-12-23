---
'@openai/agents-core': patch
---

fix(core): Recover new approvals after a resumed Session append fails without repeating tool calls (openai/openai-agents-python#6976). Checkpoints with a new approval continuation or unpublished approvals require a RunState 1.29 reader.
