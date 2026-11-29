---
'@openai/agents-core': patch
---

perf(agents-core): The runner has been copying long text histories more efficiently while preserving independent, editable messages. It has been using the regular copy path for custom runtime hooks.
