---
'@openai/agents-realtime': patch
---

fix(realtime): keep tool dispatch consistent after handoff listener errors, skip MCP follow-ups after close, and allow reconnecting when a WebRTC data channel closes (#3016, #3013, #3018)
