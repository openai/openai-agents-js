---
'@openai/agents-core': patch
'@openai/agents-openai': patch
---

fix(streaming): Settle early OpenAI stream cancellation and resume the unfinished turn without counting it twice (#2904).
