---
'@openai/agents-core': patch
---

fix(mcp): Keep refused redirects out of tool discovery traces and tool output. Redirect errors now report the operation and HTTP status without the response body, reason phrase or destination. HTTP errors keep their SDK code and status (follow-up to #2794).
