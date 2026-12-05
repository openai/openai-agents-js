---
'@openai/agents-core': patch
'@openai/agents-openai': patch
---

fix: preserve replayed user messages when an input guardrail forwards its input to another agent after standalone compaction.
