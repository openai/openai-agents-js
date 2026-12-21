---
'@openai/agents-core': patch
'@openai/agents-openai': patch
---

fix(agents-core): preserve streamed run failures during cleanup and reconcile failed input appends on live resume, including plain text in Conversations (openai/openai-agents-python#6831, openai/openai-agents-python#6775, openai/openai-agents-python#6771)
