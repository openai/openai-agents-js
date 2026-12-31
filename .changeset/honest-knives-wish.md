---
'@openai/agents-core': patch
---

fix(sandbox): honor client and per-run snapshot settings in runner-created UnixLocal and Docker sessions (#3258). Review these settings before upgrading. A fresh run can overwrite a fixed remote snapshot ID without loading its files first. Set `restoreOnCreate: true` to load existing files. Docker cannot restore a workspace from a serialized `RunState` saved with `noop` because no snapshot was created.
