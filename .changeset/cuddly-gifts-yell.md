---
'@openai/agents-core': patch
---

fix: prevent resuming a cancelled server-managed stream when doing so would resend a function result after the final response arrived (openai/openai-agents-python#7104).
