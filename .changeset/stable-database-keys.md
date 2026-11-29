---
'@macts/runtime': patch
---

Keep API-key records readable across signing-secret rotations by encrypting metadata with an independent database key, and serialize rotation with key issuance across processes.
