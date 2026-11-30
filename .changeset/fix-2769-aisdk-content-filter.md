---
'@openai/agents-extensions': patch
---

fix(extensions): report AI SDK content-filter turns without usable output as refusals after one request. Use `errorHandlers.modelRefusal` to recover instead of `maxTurns` or `invalidFinalOutput` (#2769).
