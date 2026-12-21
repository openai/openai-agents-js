---
'@openai/agents-extensions': patch
---

fix(codex): Respect explicit `codexOptions.env` values, including `{}`, when resolving API keys in `codexTool()` (openai/openai-agents-python#6685).
