/**
 * Unit tests for `manifestsDirCandidates`.
 *
 * Verifies that the user home directory candidate uses `os.homedir()` rather
 * than `process.env['HOME']`, so the path is always absolute even when HOME is
 * unset in the environment.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { bundledManifestsDir, manifestsDirCandidates, resolveManifestsDir } from './registry.js'

describe('manifestsDirCandidates', () => {
  it('includes a candidate rooted at os.homedir() for the user config dir', () => {
    const candidates = manifestsDirCandidates()
    const homeDir = os.homedir()
    const userConfigCandidate = candidates.find((c) => c.includes('.macts'))
    expect(userConfigCandidate).toBeDefined()
    // Must be absolute and rooted at the real home dir — never an empty-string
    // relative path that arises when HOME is unset.
    expect(userConfigCandidate).toMatch(/^\//)
    expect(userConfigCandidate).toContain(homeDir)
    expect(userConfigCandidate).toContain('.macts/manifests')
  })

  it('prepends the explicit override when provided', () => {
    const candidates = manifestsDirCandidates('/custom/manifests')
    expect(candidates[0]).toBe('/custom/manifests')
  })

  it('includes the cwd-relative manifests/ as the first non-explicit candidate', () => {
    const candidates = manifestsDirCandidates()
    // Without an explicit override, first candidate is <cwd>/manifests
    expect(candidates[0]).toContain('manifests')
    expect(candidates[0]).toMatch(/^\//) // always absolute
  })

  it('includes the manifests bundled next to the built CLI (dist/manifests)', () => {
    expect(manifestsDirCandidates()).toContain(bundledManifestsDir())
    expect(bundledManifestsDir().endsWith(path.join(path.sep, 'manifests'))).toBe(true)
  })

  it('does not let an empty manifests/ directory hide the catalog', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macts-empty-'))
    fs.mkdirSync(path.join(dir, 'manifests'))
    const cwd = process.cwd()
    try {
      process.chdir(dir)
      const resolved = resolveManifestsDir()
      expect(resolved).not.toBe(path.join(fs.realpathSync(dir), 'manifests'))
      expect(resolved).not.toBe(path.join(dir, 'manifests'))
    } finally {
      process.chdir(cwd)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
