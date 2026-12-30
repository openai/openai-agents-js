---
'@openai/agents-core': patch
---

fix(sandbox): honor UnixLocal and Docker snapshot settings in runner-created sessions (#3258). With `noop`, serialized Docker runs have no snapshot to restore.
