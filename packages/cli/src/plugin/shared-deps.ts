/**
 * Sharing the host's `clipanion` and `typanion` with installed plugins.
 *
 * App packages declare `clipanion` and `typanion` as optional peer
 * dependencies, so `npm install` into the managed plugins directory does not
 * fetch them and importing a plugin's `./cli` entry fails with
 * "Cannot find package 'clipanion'". Installing a second copy would not help:
 * clipanion's option marker is realm-local, so commands built by a separate
 * copy lose their flags in the host's parser. Instead the plugins directory's
 * `node_modules` gets links to the host's own copies, so exactly one instance
 * exists.
 *
 * @packageDocumentation
 */

import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const SHARED_PACKAGES = ['clipanion', 'typanion'] as const

/**
 * Find the directory of the host's copy of a package, or null if unresolvable.
 */
function findHostPackageDir(name: string): string | null {
  let entry: string
  try {
    entry = createRequire(import.meta.url).resolve(name)
  } catch {
    return null
  }
  let dir = dirname(entry)
  for (;;) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf-8'))
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          'name' in parsed &&
          parsed.name === name
        ) {
          return dir
        }
      } catch {
        // Not a readable manifest; keep walking up.
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * Link the host's `clipanion` and `typanion` into a plugins `node_modules`
 * directory when the plugins tree does not already provide them.
 *
 * Best effort: any failure leaves the tree as it was, and a plugin that then
 * cannot load is reported by the loader as usual.
 *
 * @param pluginsNodeModules - The managed plugins directory's `node_modules`.
 * @internal
 */
export function linkHostDependencies(pluginsNodeModules: string): void {
  if (!existsSync(pluginsNodeModules)) return
  for (const name of SHARED_PACKAGES) {
    const target = join(pluginsNodeModules, name)
    if (existsSync(target)) continue
    const hostDir = findHostPackageDir(name)
    if (!hostDir) continue
    try {
      mkdirSync(dirname(target), { recursive: true })
      symlinkSync(hostDir, target, 'junction')
    } catch {
      // Read-only tree or a race with another process; nothing to do.
    }
  }
}
