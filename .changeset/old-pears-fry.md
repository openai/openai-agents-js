---
'@openai/agents-extensions': patch
---

fix(ai-sdk): honor `x-should-retry: false` when OpenAI Responses or Chat Completions returns HTTP 429 and the agent follows provider retry advice
