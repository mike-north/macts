/**
 * Sharing the host's `clipanion`, `typanion` and `@macts/cli` with installed plugins.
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

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SHARED_PACKAGES = ['clipanion', 'typanion', '@macts/cli'] as const

/**
 * Find the directory of the host's copy of a package, or null if unresolvable.
 */
function findHostPackageDir(name: string, from: string[]): string | null {
  let dir: string | null = null
  for (const base of from) {
    try {
      dir = dirname(createRequire(base).resolve(name))
      break
    } catch {
      // Try the next place to resolve from.
    }
  }
  // The CLI itself may not resolve its own name; it is the package that
  // contains this file.
  dir ??= name === '@macts/cli' ? dirname(fileURLToPath(import.meta.url)) : null
  if (dir === null) return null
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

function lstatSafe(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/**
 * Whether `target` needs no link: it is already a link to this host's copy, or
 * it is a real directory or file that the plugins tree provides itself (which
 * is never touched). A link to another host's copy, or a dangling link, needs
 * replacing and returns false.
 */
function isCurrentOrForeign(target: string, hostDir: string): boolean {
  const stat = lstatSafe(target)
  if (!stat) return false
  if (!stat.isSymbolicLink()) return true
  try {
    return realpathSync(target) === realpathSync(hostDir)
  } catch {
    return false
  }
}

/**
 * Whether `dir` is `root` itself or a real directory beneath it, with no link
 * on the way that leads outside.
 */
function isContained(dir: string, root: string): boolean {
  try {
    const realRoot = realpathSync(root)
    const realDir = realpathSync(dir)
    return realDir === realRoot || realDir.startsWith(realRoot + sep)
  } catch {
    return false
  }
}

/**
 * Link the host's `clipanion` and `typanion` into a plugins `node_modules`
 * directory, replacing a link to another host's copy or a dangling link. A
 * copy the plugins tree provides itself is left alone.
 *
 * Best effort: any failure leaves the tree as it was, and a plugin that then
 * cannot load is reported by the loader as usual.
 *
 * @param pluginsNodeModules - The managed plugins directory's `node_modules`.
 * @internal
 */
export function linkHostDependencies(pluginsNodeModules: string): void {
  if (!existsSync(pluginsNodeModules)) return
  // Neither `node_modules` nor the plugins directory that holds it may be a
  // link, since either could lead into another project.
  if (lstatSafe(pluginsNodeModules)?.isSymbolicLink()) return
  if (lstatSafe(dirname(pluginsNodeModules))?.isSymbolicLink()) return
  for (const name of SHARED_PACKAGES) {
    const target = join(pluginsNodeModules, name)
    // typanion is a peer of clipanion, so it may only resolve from there.
    const clipanionDir =
      name === 'typanion' ? findHostPackageDir('clipanion', [import.meta.url]) : null
    const from = [import.meta.url, ...(clipanionDir ? [join(clipanionDir, 'package.json')] : [])]
    const hostDir = findHostPackageDir(name, from)
    if (!hostDir) continue
    if (isCurrentOrForeign(target, hostDir)) continue
    try {
      mkdirSync(dirname(target), { recursive: true })
      // Never write through a symlinked or junctioned parent (for example a
      // `node_modules` or `@macts` that points into another project).
      if (!isContained(dirname(target), pluginsNodeModules)) continue
      // A link this module made for another host (or a dangling one) is
      // replaced so the running host's copy is the one plugins resolve.
      if (lstatSafe(target)?.isSymbolicLink()) unlinkSync(target)
      symlinkSync(hostDir, target, 'junction')
    } catch {
      // Read-only tree or a race with another process; nothing to do.
    }
  }
}
