---
'@openai/agents-core': minor
'@openai/agents-realtime': patch
---

fix(mcp): Align strict local MCP approvals and input guardrails with dispatch while preserving explicit nulls. Reject unverifiable requests or restore again to review them. The SDK blocks changed arguments after approval. Upgrade workers before sharing RunState 1.28 checkpoints for tool-level approvals with null arguments and save them with state.toString() or JSON.stringify(state) (openai/openai-agents-python#6830).
