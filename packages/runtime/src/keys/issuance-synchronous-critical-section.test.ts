/** Issuance performs no asynchronous work while holding SQLite's writer lock. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const secretReadGate = vi.hoisted(() => ({
  enabled: false,
  reached: () => {
    /* Replaced by the test. */
  },
  release: Promise.resolve(),
}))

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const target = typeof args[0] === 'string' ? args[0] : ''
      if (secretReadGate.enabled && target.endsWith('/api-key-secret')) {
        secretReadGate.reached()
        await secretReadGate.release
      }
      return actual.readFile(...args)
    },
  }
})

let home: string
let previousHome: string | undefined
let storage: typeof import('./storage.js')
let generator: typeof import('./generator.js')

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'macts-synchronous-issuance-'))
  previousHome = process.env['MACTS_HOME']
  process.env['MACTS_HOME'] = home
  delete process.env['MACTS_API_KEY_SECRET']
  const secrets = path.join(home, 'secrets')
  fs.mkdirSync(secrets, { recursive: true })
  fs.writeFileSync(path.join(secrets, 'api-key-secret'), 'issuance-secret', { mode: 0o600 })
  secretReadGate.enabled = false
  vi.resetModules()
  storage = await import('./storage.js')
  generator = await import('./generator.js')
  storage.addKeyMetadata({
    id: 'key_revoke_while_issuance_prepares',
    name: 'Revoke while issuance prepares',
    permissions: ['calendar:events:list'],
    originalPermissions: ['calendar:events:list'],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    revoked: false,
    keyPrefix: 'revoke-prefix',
  })
})

afterEach(() => {
  secretReadGate.enabled = false
  storage.closeKeyStore()
  if (previousHome === undefined) delete process.env['MACTS_HOME']
  else process.env['MACTS_HOME'] = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

it('regression: a synchronous mutation cannot block issuance during asynchronous setup', async () => {
  let release = () => {
    /* Replaced by the barrier. */
  }
  secretReadGate.release = new Promise<void>((resolve) => {
    release = resolve
  })
  const reached = new Promise<void>((resolve) => {
    secretReadGate.reached = resolve
  })
  secretReadGate.enabled = true

  const issuance = generator.createApiKey({
    name: 'Issued without awaiting under lock',
    permissions: ['calendar:events:list'],
  })
  await reached
  expect(storage.revokeKey('key_revoke_while_issuance_prepares')).toBe(true)
  release()

  await expect(issuance).resolves.toMatchObject({
    metadata: { name: 'Issued without awaiting under lock' },
  })
})
