---
'@openai/agents-core': patch
'@openai/agents-realtime': patch
---

feat(mcp): Use `mcpConfig: mcpToolApproval(true)` on an agent to ask for approval for each local MCP tool call. Pass a callback to select which calls need approval. For agents that opt in, restore saved runs on workers that support the policy (#2903).
