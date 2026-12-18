---
'@openai/agents-openai': patch
---

fix(openai): When `OpenAIProvider` creates the Chat Completions client, apply the default reasoning effort for function tools and handoffs and map `maxTokens` to `max_completion_tokens` on regional OpenAI endpoints as on the global endpoint.
