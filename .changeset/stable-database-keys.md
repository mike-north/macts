---
'@macts/runtime': patch
'@macts/cli': patch
---

Keep API-key records readable and revocable across signing-secret rotations by encrypting metadata with a fingerprinted independent database key, fencing legacy writers, retrying retained migrations from either signing-secret source, providing metadata-free emergency revocation, and serializing signing and store mutations across processes.
