---
'@openai/agents-openai': patch
---

fix(openai): Send `maxTokens` as `max_completion_tokens` for the built-in default model on regional Chat Completions endpoints when `OpenAIProvider` creates the client.
