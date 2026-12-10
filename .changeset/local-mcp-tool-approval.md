---
'@openai/agents-core': patch
'@openai/agents-realtime': patch
---

feat(mcp): Set `mcpConfig.needsApproval` to `true` on an agent to ask for approval for each local MCP tool call. Pass a callback to select which calls need approval. Upgrade all workers before enabling the policy. Restore the pending run before approving a call. Saved approvals cannot authorize these calls (#2903).
