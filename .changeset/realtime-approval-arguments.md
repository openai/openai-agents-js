---
'@openai/agents-realtime': patch
---

fix: Reject Realtime MCP approval requests with malformed arguments and log a warning. Valid requests still reach the approval handler.
