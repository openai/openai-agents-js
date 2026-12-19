---
'@openai/agents-realtime': patch
---

fix(realtime): Honor the model passed to `RealtimeSession.connect()` for one connection and restore the configured model on reconnect (#2978).
