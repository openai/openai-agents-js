---
'@openai/agents-core': minor
'@openai/agents-extensions': minor
---

fix(sandbox): Protect remote mounts during workspace capture and restore. TAR operations with attached workspace mounts require Python 3 and Linux procfs (#3083, #3190, openai/openai-agents-python#6884, openai/openai-agents-python#6897).
