---
'@openai/agents-core': patch
'@openai/agents-openai': patch
---

fix(openai): Send raw Base64 user images as data URLs for Chat Completions and Responses on OpenAI HTTP clients created by `OpenAIProvider` and on OpenAI Responses WebSockets. Keep using full data URLs with injected HTTP clients.
