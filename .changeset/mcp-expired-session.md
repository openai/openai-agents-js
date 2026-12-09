---
'@openai/agents-core': patch
---

fix(mcp): Renew expired Streamable HTTP sessions on the next request after pending calls finish. The SDK refreshes tool definitions before calling a tool and never replays the failed request (#2897).
