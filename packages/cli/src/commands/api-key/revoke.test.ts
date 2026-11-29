import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Cli } from 'clipanion'
import * as runtime from '@macts/runtime'
import { createMockStreams } from '../mcp/test-helpers.js'
import { ApiKeyRevokeCommand } from './revoke.js'

vi.mock('@macts/runtime', async (original) => {
  const actual = await original<typeof import('@macts/runtime')>()
  return {
    ...actual,
    getKeyRecordStatus: vi.fn(),
    getKeyMetadata: vi.fn(),
    revokeKey: vi.fn(),
  }
})

describe('ApiKeyRevokeCommand', () => {
  let cli: Cli

  beforeEach(() => {
    vi.clearAllMocks()
    cli = new Cli({ binaryLabel: 'macts', binaryName: 'macts' })
    cli.register(ApiKeyRevokeCommand)
  })

  it('regression: revokes by id without ever reading encrypted metadata', async () => {
    vi.mocked(runtime.getKeyRecordStatus).mockReturnValue('active')
    vi.mocked(runtime.getKeyMetadata).mockImplementation(() => {
      throw new Error('database encryption key is unavailable')
    })
    vi.mocked(runtime.revokeKey).mockReturnValue(true)
    const { stdout, stderr, getStdout, getStderr } = createMockStreams()

    const exitCode = await cli.run(['api-key', 'revoke', 'key_retained', '--json'], {
      stdout,
      stderr,
    })

    expect(exitCode).toBe(0)
    expect(runtime.revokeKey).toHaveBeenCalledWith('key_retained')
    expect(runtime.getKeyMetadata).not.toHaveBeenCalled()
    expect(getStderr()).toBe('')
    expect(getStdout()).toContain('key_retained')
  })
})
