---
'@openai/agents-core': patch
---

fix(core): Require `@modelcontextprotocol/client` ^2.3.0 for its default redirect restrictions in SSE and Streamable HTTP (#2794). Modern tool listing stops on a repeated cursor only when the tools also repeat. If the tools change, listing continues and can hit `maxListPages`. Legacy clients still reject repeated cursors.
