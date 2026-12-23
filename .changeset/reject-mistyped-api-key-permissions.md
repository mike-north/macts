---
'@macts/cli': patch
'@macts/core': patch
---

`macts api-key create` now rejects a permission that is one or two edits from a real permission of a known app, such as `calendar:evnts:list`, and names the one you probably meant. The check also works on a plain install, where it learns the known permissions from the apps installed with `macts mcp install` instead of needing a `manifests/` directory. Permissions further from anything known are still accepted with a warning. `suggestPermissions` takes an optional `maxDistance`.
