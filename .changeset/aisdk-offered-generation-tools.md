---
'@openai/agents-extensions': patch
---

feat(tracing): Record function and handoff definitions on AI SDK generation spans when sensitive data capture is enabled. Custom processors and custom exports can inspect names, descriptions, strictness, and input schema structure. The snapshot omits provider-specific tools and options, defaults, examples, and unknown schema keywords. Hosted OpenAI trace exports omit the definitions. (#2185)
