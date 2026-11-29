---
'@openai/agents-core': patch
---

perf(agents-core): The runner has been copying fewer saved messages after callers edit a long history during a run, while honoring custom serialization hooks.
