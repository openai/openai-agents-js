---
'@openai/agents-core': patch
---

fix(sandbox): reject conflicting remote snapshot IDs before saving UnixLocal or Docker handoff workspaces. Omit the ID to let the store allocate a separate snapshot for each workspace.
