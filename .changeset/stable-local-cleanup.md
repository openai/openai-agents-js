---
'@openai/agents-core': patch
---

fix(sandbox): Preserve both local workspaces when a session's path changes, and remove the original workspace only while the current path matches and cleanup ownership remains enabled.
