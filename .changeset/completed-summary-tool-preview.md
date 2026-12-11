---
'@openai/agents-extensions': patch
---

fix(extensions): Pass `{ reasoningOrder: 'before-tool' }` to `createAiSdkUiMessageStream` to show completed summaries before function previews without delaying tool input. The default order stays the same (#2841).
