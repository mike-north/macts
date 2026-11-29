/** A failed asynchronous rotation cannot absorb and roll back another mutation. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const writeGate = vi.hoisted(() => ({
  enabled: false,
  reached: () => {
    /* Replaced by the test. */
  },
  release: Promise.resolve(),
  error: new Error('injected rotation write failure'),
}))

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      if (writeGate.enabled && String(args[0]).includes('.api-key-secret-')) {
        handle.writeFile = async () => {
          writeGate.reached()
          await writeGate.release
          throw writeGate.error
        }
      }
      return handle
    },
  }
})

let home: string
let previousHome: string | undefined
let storage: typeof import('./storage.js')

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'macts-mutation-serialization-'))
  previousHome = process.env['MACTS_HOME']
  process.env['MACTS_HOME'] = home
  delete process.env['MACTS_API_KEY_SECRET']
  writeGate.enabled = false
  vi.resetModules()
  storage = await import('./storage.js')
  storage.addKeyMetadata({
    id: 'key_revoke_during_rotation',
    name: 'Revoke during rotation',
    permissions: ['calendar:events:list'],
    originalPermissions: ['calendar:events:list'],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    revoked: false,
    keyPrefix: 'rotation-prefix',
  })
})

afterEach(() => {
  writeGate.enabled = false
  storage.closeKeyStore()
  if (previousHome === undefined) delete process.env['MACTS_HOME']
  else process.env['MACTS_HOME'] = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

it('regression: a rotation write failure cannot roll back a successful revocation', async () => {
  let release = () => {
    /* Replaced by the barrier. */
  }
  writeGate.release = new Promise<void>((resolve) => {
    release = resolve
  })
  const reached = new Promise<void>((resolve) => {
    writeGate.reached = resolve
  })
  writeGate.enabled = true

  const rotation = storage.setSigningSecret('replacement-secret')
  await reached
  expect(storage.revokeKey('key_revoke_during_rotation')).toBe(true)
  release()

  await expect(rotation).rejects.toBe(writeGate.error)
  expect(storage.getKeyRecordStatus('key_revoke_during_rotation')).toBe('revoked')
})
