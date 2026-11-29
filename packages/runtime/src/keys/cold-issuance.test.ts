/** Cold issuance must use only the SQLite connection that owns the writer lock. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { loadSqlite } from '../storage/sqlite.js'
import { deriveEncryptionKey, encrypt } from './encryption.js'

const { DatabaseSync } = loadSqlite()

let home: string
let previousHome: string | undefined
let storage: typeof import('./storage.js') | undefined

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'macts-cold-issuance-'))
  previousHome = process.env['MACTS_HOME']
  process.env['MACTS_HOME'] = home
  delete process.env['MACTS_API_KEY_SECRET']
  vi.resetModules()
})

afterEach(() => {
  storage?.closeKeyStore()
  if (previousHome === undefined) delete process.env['MACTS_HOME']
  else process.env['MACTS_HOME'] = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

it('regression: cold issuance succeeds with a permanently retained legacy row', async () => {
  const secrets = path.join(home, 'secrets')
  fs.mkdirSync(secrets, { recursive: true })
  fs.writeFileSync(path.join(secrets, 'api-key-secret'), 'current-signing-secret', {
    mode: 0o600,
  })
  const legacyKey = deriveEncryptionKey('unavailable-legacy-secret')
  const database = new DatabaseSync(path.join(home, 'api-keys.db'))
  database.exec(`
    CREATE TABLE api_keys (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, permissions TEXT NOT NULL,
      original_permissions TEXT NOT NULL, created_at INTEGER NOT NULL,
      expires_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0,
      key_prefix TEXT NOT NULL, encrypted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE api_key_policies (
      key_id TEXT PRIMARY KEY, policy TEXT NOT NULL,
      updated_at INTEGER NOT NULL, encrypted INTEGER NOT NULL DEFAULT 1
    );
    PRAGMA user_version = 1;
  `)
  database
    .prepare(
      `INSERT INTO api_keys
       (id, name, permissions, original_permissions, created_at, expires_at, revoked, key_prefix, encrypted)
       VALUES (?, ?, ?, ?, ?, NULL, 0, ?, 1)`
    )
    .run(
      'key_retained',
      'Retained',
      encrypt(JSON.stringify(['calendar:events:list']), legacyKey),
      encrypt(JSON.stringify(['calendar:events:list']), legacyKey),
      Date.UTC(2026, 0, 1),
      encrypt('retained-prefix', legacyKey)
    )
  database.close()

  storage = await import('./storage.js')
  expect(storage.loadKeyMetadata()).toEqual([])
  storage.closeKeyStore()
  vi.resetModules()
  storage = await import('./storage.js')
  const generator = await import('./generator.js')

  await expect(
    generator.createApiKey({
      name: 'Cold issuance',
      permissions: ['calendar:events:list'],
    })
  ).resolves.toMatchObject({ metadata: { name: 'Cold issuance' } })
})
