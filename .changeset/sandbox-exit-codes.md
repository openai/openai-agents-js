---
'@openai/agents-core': patch
---

fix(sandbox): Record the exit code on a Unix local shell span when a command run without a TTY exits normally. The span for the call that collects the result gets the code. Thanks to @aikins01 for the report and polling tests (#2183).
