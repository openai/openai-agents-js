---
'@openai/agents-extensions': patch
---

fix(sandbox): Keep delayed PTY output from reporting stale E2B session IDs or terminating processes that reuse an ID.
