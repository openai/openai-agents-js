---
'@openai/agents-core': patch
---

fix(tracing): Record cancellation on tool spans that would otherwise have no error, following openai/openai-agents-python#6451 and openai/openai-agents-python#6536.
