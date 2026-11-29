---
'@macts/runtime': patch
'@macts/cli': patch
---

Keep API-key records readable and revocable across signing-secret rotations by encrypting metadata with an independent database key, fencing legacy writers, retrying retained migrations, and serializing store mutations across processes.
