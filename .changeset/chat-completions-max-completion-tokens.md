---
'@openai/agents-openai': patch
---

fix: send `maxTokens` as `max_completion_tokens` on the official OpenAI Chat Completions endpoint while preserving explicit provider settings and predicted outputs (#2843)
