---
'@macts/cli': patch
---

Ship the app manifests inside the published CLI so `macts capabilities search`, `macts capabilities inspect` and the MCP capability-discovery tool work on a plain npm install, not only from a repository checkout.
