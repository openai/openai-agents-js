---
'@openai/agents-core': patch
'@openai/agents-realtime': patch
---

feat(mcp): Set `mcpConfig.toolNeedsApproval` to `true` on an agent to ask for approval for each local MCP tool call. Pass a callback to select which calls need approval. Upgrade all workers before enabling the policy. If the listed tool changes, start a new run. Restore the pending run before approving a call. Saved approvals cannot authorize these calls (#2903).
