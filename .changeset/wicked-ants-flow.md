---
'@openai/agents-openai': patch
---

fix(agents-openai): invalidate cached compaction response IDs after nonempty session appends so manual compaction includes new history
