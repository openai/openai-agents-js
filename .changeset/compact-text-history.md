---
'@openai/agents-core': patch
---

perf(agents-core): reduce copying for long text histories, including SDK helper messages and reordered fields, while preserving mutation isolation and live clone validation.
