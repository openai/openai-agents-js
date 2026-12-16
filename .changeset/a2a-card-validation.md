---
'@openai/agents-extensions': patch
---

fix(extensions): reject malformed A2A agent card entries during discovery

Discovery rejects cards with more than 28,339 skills. Omitted skill fields still use their defaults.
