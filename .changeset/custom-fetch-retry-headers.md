---
'@openai/agents-core': patch
'@openai/agents-openai': patch
---

fix(retries): Read retry delays and OpenAI retry advice from custom fetch implementations such as Undici (#2898).
