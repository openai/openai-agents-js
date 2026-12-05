---
'@openai/agents-core': patch
'@openai/agents-openai': patch
---

fix: let callers opt into replaying retained user messages from standalone compaction on fresh runs with the same session wrapper (#2851)
