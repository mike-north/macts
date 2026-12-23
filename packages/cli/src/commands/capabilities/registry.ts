/**
 * Shared helpers for the `macts capabilities` commands: locating the manifests
 * directory and loading the capability registry from it.
 *
 * @packageDocumentation
 */

import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { loadCapabilityRegistry, type CapabilityRegistry } from '@macts/core'

/**
 * The manifests directory bundled into the published package (`dist/manifests`).
 *
 * @returns The absolute path of the bundled directory (it may not exist when
 * running from source)
 * @internal
 */
export function bundledManifestsDir(): string {
  return path.resolve(import.meta.dirname, 'manifests')
}

/**
 * Does the directory hold at least one `<app>/app.yaml`? An empty or unrelated
 * `manifests/` directory (for example in the working directory) must not hide
 * the bundled catalog.
 */
function hasManifests(dir: string): boolean {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .some((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'app.yaml')))
  } catch {
    return false
  }
}

/**
 * Candidate manifests-directory locations, in priority order. Mirrors the
 * resolution strategy the root `--serve` command uses for a single manifest, so
 * discovery works whether run from the repo, an installed CLI, or via tsx.
 *
 * @param explicit - An explicit `--manifests-dir` override (highest priority)
 * @returns Ordered candidate directories
 */
export function manifestsDirCandidates(explicit?: string): string[] {
  const candidates: string[] = []
  if (explicit) {
    candidates.push(path.resolve(explicit))
  }
  // 1. Current working directory's manifests/.
  candidates.push(path.join(process.cwd(), 'manifests'))
  // 2. User's macts config directory.
  // os.homedir() is more robust than process.env['HOME']: it never returns an
  // empty string and works correctly when HOME is unset (e.g. some CI envs).
  candidates.push(path.join(os.homedir(), '.macts', 'manifests'))
  // 3. Manifests bundled into the published package (dist/manifests), which is
  // what an npm install has. Every built chunk lives directly in dist/.
  candidates.push(bundledManifestsDir())
  // 4. Relative to the built CLI inside the repo (packages/cli/dist/...).
  candidates.push(path.resolve(import.meta.dirname, '../../../manifests'))
  // 5. Relative to source (packages/cli/src/commands/capabilities/...).
  candidates.push(path.resolve(import.meta.dirname, '../../../../../manifests'))
  return candidates
}

/**
 * Resolve the first usable manifests directory from the candidate list.
 *
 * An explicit override is used as long as it is a directory. Implicit
 * candidates must contain at least one `<app>/app.yaml`.
 *
 * @param explicit - Optional explicit override
 * @param options - `writable: true` skips the bundled copy inside the installed
 * package, for commands that write back to the manifest
 * @returns The resolved directory, or `null` if none exist
 */
export function resolveManifestsDir(
  explicit?: string,
  options: { writable?: boolean } = {}
): string | null {
  const explicitDir = explicit ? path.resolve(explicit) : undefined
  for (const dir of manifestsDirCandidates(explicit)) {
    if (options.writable && dir === bundledManifestsDir()) continue
    if (dir === explicitDir) {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir
    } else if (hasManifests(dir)) {
      return dir
    }
  }
  return null
}

/**
 * Result of {@link loadRegistry}.
 */
export interface LoadRegistryResult {
  registry: CapabilityRegistry
  manifestsDir: string
  loadErrors: { app: string; message: string }[]
}

/**
 * Locate the manifests directory and load the capability registry from it.
 *
 * @param explicit - Optional explicit `--manifests-dir`
 * @returns The registry plus the directory used and any per-manifest errors
 * @throws Error if no manifests directory can be found
 */
export async function loadRegistry(explicit?: string): Promise<LoadRegistryResult> {
  const manifestsDir = resolveManifestsDir(explicit)
  if (!manifestsDir) {
    throw new Error(
      'Could not locate a manifests directory. Pass --manifests-dir <path> or run from a directory containing manifests/.'
    )
  }
  const { registry, errors } = await loadCapabilityRegistry(manifestsDir)
  return { registry, manifestsDir, loadErrors: errors }
}
