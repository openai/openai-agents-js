---
'@openai/agents-codex': patch
'@openai/agents-extensions': patch
---

fix: Limit default native CLI environment inheritance to platform, authentication and transport settings. Both CLI tools honor a replacement environment during API key lookup. The Classic tool now requires a completed CLI turn before returning a result or retaining a new thread. With `persistSession`, a concurrent call fails while the first call is waiting for its thread ID. On Node with `module-sync`, `require` and `import` load the same experimental Codex tools.
