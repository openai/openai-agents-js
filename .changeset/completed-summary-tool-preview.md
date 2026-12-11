---
'@openai/agents-extensions': patch
---

fix(extensions): Opt in to reasoningOrder: 'before-tool' on the AI SDK UI helpers to show completed summaries from received reasoning events before function previews. Preserve default timing, reasoning filters and immediate tool inputs (#2841).
