---
'@openai/agents-core': patch
'@openai/agents-openai': patch
---

fix(openai): stop on non-streaming text Chat Completions responses with no choices and count failed requests across ESM and CommonJS (#2910).
