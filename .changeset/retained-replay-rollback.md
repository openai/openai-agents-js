---
'@openai/agents-core': patch
'@openai/agents-openai': patch
---

fix: skip automatic compaction after replaying retained user messages when the saved history already exceeds maxRollbackItems (#2851, #2855)
