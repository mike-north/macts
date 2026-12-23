/**
 * Names (without the `@macts/` scope) of packages that are not app packages.
 *
 * These can appear in the managed plugins directory as dependencies of an app
 * package (for example `@macts/contracts`), but they carry no `./cli` export
 * and are never CLI plugins or MCP host packages.
 *
 * @packageDocumentation
 */

/**
 * Infrastructure packages that are not CLI plugins.
 *
 * @internal
 */
export const INFRASTRUCTURE_PACKAGES: ReadonlySet<string> = new Set([
  'core',
  'api',
  'cli',
  'mcp',
  'contracts',
  'runtime',
  'sdk',
])
