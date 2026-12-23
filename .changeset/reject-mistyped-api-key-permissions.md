---
'@macts/cli': patch
'@macts/core': patch
---

`macts api-key create` now rejects a permission that is one or two edits from a real permission of a known app, such as `calendar:evnts:list`, and names the one you probably meant. It uses the app manifests that ship with the CLI, so the check works on a plain npm install. Permissions further from anything known are still accepted with a warning, and a permission for an app with no manifest gets a warning that it cannot be checked. `suggestPermissions` takes an optional `maxDistance`.
