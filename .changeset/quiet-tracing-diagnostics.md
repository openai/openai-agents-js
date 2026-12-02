---
'@openai/agents-core': patch
---

fix(tracing): When tracing or a span is disabled, the debug logger gets a fixed message. It no longer receives trace objects, span objects, or creation options.
