---
'@openai/agents': patch
'@openai/agents-core': patch
---

feat(tracing): Let integrations inspect registered trace processors and remove their own instances without shutting them down, following openai/openai-agents-python#6688. Use `supportsTraceProcessorManagement()` before registering if an older SDK may have installed the global provider.
