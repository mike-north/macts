import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { linkHostDependencies } from './shared-deps.js'
import { findInstalledPluginPackages } from './manager.js'

describe('linkHostDependencies', () => {
  let nodeModules: string

  beforeEach(() => {
    nodeModules = join(mkdtempSync(join(tmpdir(), 'macts-shared-deps-')), 'node_modules')
    mkdirSync(nodeModules, { recursive: true })
  })

  afterEach(() => {
    rmSync(join(nodeModules, '..'), { recursive: true, force: true })
  })

  it("links the host's clipanion and typanion into the plugins tree", () => {
    linkHostDependencies(nodeModules)
    for (const name of ['clipanion', 'typanion']) {
      expect(existsSync(join(nodeModules, name, 'package.json'))).toBe(true)
    }
    // One physical copy: the link resolves into the host's tree, not a new install.
    expect(realpathSync(join(nodeModules, 'clipanion'))).not.toContain(nodeModules)
  })

  it('leaves a copy the plugins tree already provides alone', () => {
    mkdirSync(join(nodeModules, 'clipanion'))
    writeFileSync(join(nodeModules, 'clipanion', 'marker'), 'own')
    linkHostDependencies(nodeModules)
    expect(existsSync(join(nodeModules, 'clipanion', 'marker'))).toBe(true)
  })

  it('replaces a dangling link left by a removed host installation', () => {
    symlinkSync(join(nodeModules, 'gone'), join(nodeModules, 'clipanion'), 'junction')
    linkHostDependencies(nodeModules)
    expect(existsSync(join(nodeModules, 'clipanion', 'package.json'))).toBe(true)
  })

  it("repoints a link made for another host's copy", () => {
    const other = join(nodeModules, '..', 'other-host', 'clipanion')
    mkdirSync(other, { recursive: true })
    symlinkSync(other, join(nodeModules, 'clipanion'), 'junction')
    linkHostDependencies(nodeModules)
    expect(realpathSync(join(nodeModules, 'clipanion'))).not.toBe(realpathSync(other))
  })

  it('does not write through a symlinked node_modules', () => {
    const elsewhere = join(nodeModules, '..', 'elsewhere')
    mkdirSync(elsewhere)
    const linked = join(nodeModules, '..', 'linked_modules')
    symlinkSync(elsewhere, linked, 'dir')
    linkHostDependencies(linked)
    expect(existsSync(join(elsewhere, 'clipanion'))).toBe(false)
  })

  it('does not write when the plugins directory itself is a symlink', () => {
    const elsewhere = join(nodeModules, '..', 'elsewhere')
    mkdirSync(join(elsewhere, 'node_modules'), { recursive: true })
    const pluginsDir = join(nodeModules, '..', 'plugins-link')
    symlinkSync(elsewhere, pluginsDir, 'dir')
    linkHostDependencies(join(pluginsDir, 'node_modules'))
    expect(existsSync(join(elsewhere, 'node_modules', 'clipanion'))).toBe(false)
  })

  it('does not write through a symlinked @macts scope', () => {
    const elsewhere = join(nodeModules, '..', 'elsewhere')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(nodeModules, '@macts'), 'dir')
    linkHostDependencies(nodeModules)
    expect(existsSync(join(elsewhere, 'cli'))).toBe(false)
  })

  it('does nothing when the plugins node_modules does not exist', () => {
    const missing = join(nodeModules, 'nope')
    linkHostDependencies(missing)
    expect(existsSync(missing)).toBe(false)
  })
})

describe('findInstalledPluginPackages', () => {
  it('skips support packages installed as dependencies of an app package', () => {
    const root = mkdtempSync(join(tmpdir(), 'macts-infra-'))
    try {
      const nodeModules = join(root, 'node_modules')
      for (const name of ['calendar', 'calendar-server', 'contracts', 'runtime', 'sdk']) {
        mkdirSync(join(nodeModules, '@macts', name), { recursive: true })
      }
      expect(findInstalledPluginPackages(nodeModules)).toEqual(['@macts/calendar'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
