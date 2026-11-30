---
'@openai/agents-realtime': patch
---

fix(realtime): Reject `updateHistory()` edits with a `function_call` replacement before deleting any items (#645).
