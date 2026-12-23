import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cli } from 'clipanion'
import { dirname } from 'node:path'
import * as runtime from '@macts/runtime'
import { createMockStreams } from '../mcp/test-helpers.js'
import { createPluginsFixture, writeInstalledApp } from '../../host/installed-apps-fixtures.js'
import type { PluginsFixture } from '../../host/installed-apps-fixtures.js'
import { ApiKeyCreateCommand } from './create.js'

vi.mock('@macts/runtime', async (original) => {
  const actual = await original<typeof import('@macts/runtime')>()
  return { ...actual, createApiKey: vi.fn() }
})

/**
 * The case issue 406 reported: a normal install, where the apps come from the
 * macts plugins directory and no `manifests/` directory describes them.
 */
describe('api-key create against installed apps', () => {
  let plugins: PluginsFixture
  let previousHome: string | undefined
  let cli: Cli

  beforeEach(() => {
    vi.clearAllMocks()
    plugins = createPluginsFixture()
    writeInstalledApp(plugins.nodeModules, 'widgets')
    previousHome = process.env['MACTS_HOME']
    process.env['MACTS_HOME'] = dirname(dirname(plugins.nodeModules))
    cli = new Cli({ binaryLabel: 'macts', binaryName: 'macts' })
    cli.register(ApiKeyCreateCommand)
  })

  afterEach(() => {
    if (previousHome === undefined) delete process.env['MACTS_HOME']
    else process.env['MACTS_HOME'] = previousHome
    plugins.dispose()
  })

  it('rejects a one-edit typo of an installed app permission and mints no key', async () => {
    const { stdout, stderr, getStderr } = createMockStreams()
    const exitCode = await cli.run(
      ['api-key', 'create', '--name', 'typo', '--permission', 'widgets:widgets:lst'],
      { stdout, stderr }
    )
    expect(exitCode).toBe(1)
    expect(getStderr()).toContain(
      '"widgets:widgets:lst" is not a permission any known widgets route requires. Did you mean "widgets:widgets:list"?'
    )
    expect(runtime.createApiKey).not.toHaveBeenCalled()
  })

  it('grants the real permission of an installed app', async () => {
    vi.mocked(runtime.createApiKey).mockResolvedValue({
      token: 'tok',
      keyId: 'key_1',
      metadata: { name: 'ok', permissions: ['widgets:widgets:list'], createdAt: new Date() },
    } as unknown as Awaited<ReturnType<typeof runtime.createApiKey>>)
    const { stdout, stderr, getStderr } = createMockStreams()
    const exitCode = await cli.run(
      ['api-key', 'create', '--name', 'ok', '--permission', 'widgets:widgets:list'],
      { stdout, stderr }
    )
    expect(exitCode, getStderr()).toBe(0)
    expect(getStderr()).not.toContain('warning:')
    expect(runtime.createApiKey).toHaveBeenCalledTimes(1)
  })

  it('warns, without rejecting, a permission three edits from anything installed', async () => {
    vi.mocked(runtime.createApiKey).mockResolvedValue({
      token: 'tok',
      keyId: 'key_1',
      metadata: { name: 'w', permissions: ['widgets:widgets:create'], createdAt: new Date() },
    } as unknown as Awaited<ReturnType<typeof runtime.createApiKey>>)
    const { stdout, stderr, getStderr } = createMockStreams()
    const exitCode = await cli.run(
      ['api-key', 'create', '--name', 'w', '--permission', 'widgets:widgets:purge'],
      { stdout, stderr }
    )
    expect(exitCode, getStderr()).toBe(0)
    expect(getStderr()).toContain(
      'warning: "widgets:widgets:purge" is not a permission any known widgets route requires.'
    )
  })
})
