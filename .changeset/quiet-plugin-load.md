---
'@macts/cli': patch
---

After `macts mcp install <app>`, commands no longer print "Failed to load plugin" warnings. Support packages such as `@macts/contracts`, `@macts/runtime` and `@macts/sdk` are no longer treated as CLI plugins, and installed plugins now share the CLI's own `clipanion` and `typanion` instead of failing to find them.
