---
'@openai/agents-extensions': patch
---

fix(extensions): Blaxel resume has been selecting its terminal destination from the current provider SDK, including its runtime URL when metadata omits one.
