---
'@openai/agents-core': patch
---

fix(sandbox): Closing a local session removes its original workspace if the session still owns it. Changing the live path no longer redirects cleanup. Set `workspaceRootOwned` to `false` before closing to keep the directory.
