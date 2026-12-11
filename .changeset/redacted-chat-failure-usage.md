---
'@openai/agents-core': patch
'@openai/agents-openai': patch
---

fix(tracing): omit nonnumeric usage from redacted Chat Completions failure spans and exported runner counters without changing usage accounting.
