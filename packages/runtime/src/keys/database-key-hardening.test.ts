/** Adversarial regression coverage for the database-key schema transition. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { loadSqlite } from '../storage/sqlite.js'
import { deriveEncryptionKey, encrypt } from './encryption.js'

const { DatabaseSync } = loadSqlite()

interface SeedOptions {
  readonly signingSecret: string
  readonly installFailingUpdateTrigger?: boolean
}

function seedV1Database(home: string, options: SeedOptions): InstanceType<typeof DatabaseSync> {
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
  const key = deriveEncryptionKey(options.signingSecret)
  database
    .prepare(
      `INSERT INTO api_keys
       (id, name, permissions, original_permissions, created_at, expires_at, revoked, key_prefix, encrypted)
       VALUES (?, ?, ?, ?, ?, NULL, 0, ?, 1)`
    )
    .run(
      'key_legacy',
      'Legacy key',
      encrypt(JSON.stringify(['calendar:events:list']), key),
      encrypt(JSON.stringify(['calendar:events:list']), key),
      Date.UTC(2026, 0, 1),
      encrypt('legacy-prefix', key)
    )
  if (options.installFailingUpdateTrigger === true) {
    database.exec(`
      CREATE TRIGGER inject_migration_write_failure
      BEFORE UPDATE OF permissions ON api_keys
      BEGIN
        SELECT RAISE(ABORT, 'injected migration write failure');
      END;
    `)
  }
  return database
}

describe('database key hardening', () => {
  let home: string
  let previousHome: string | undefined
  let previousSecret: string | undefined
  let storage: typeof import('./storage.js') | undefined

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'macts-database-hardening-'))
    previousHome = process.env['MACTS_HOME']
    previousSecret = process.env['MACTS_API_KEY_SECRET']
    process.env['MACTS_HOME'] = home
    delete process.env['MACTS_API_KEY_SECRET']
    vi.resetModules()
  })

  afterEach(() => {
    storage?.closeKeyStore()
    vi.restoreAllMocks()
    if (previousHome === undefined) delete process.env['MACTS_HOME']
    else process.env['MACTS_HOME'] = previousHome
    if (previousSecret === undefined) delete process.env['MACTS_API_KEY_SECRET']
    else process.env['MACTS_API_KEY_SECRET'] = previousSecret
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('regression: fences legacy-format writes from a connection opened before migration', async () => {
    const signingSecret = 'legacy-fence-secret'
    const secrets = path.join(home, 'secrets')
    fs.mkdirSync(secrets, { recursive: true })
    fs.writeFileSync(path.join(secrets, 'api-key-secret'), signingSecret, { mode: 0o600 })
    const oldClient = seedV1Database(home, { signingSecret })

    storage = await import('./storage.js')
    expect(storage.loadKeyMetadata().map((key) => key.id)).toEqual(['key_legacy'])

    expect(() => {
      oldClient
        .prepare(
          `INSERT INTO api_keys
           (id, name, permissions, original_permissions, created_at, expires_at, revoked, key_prefix, encrypted)
           VALUES ('key_old_insert', 'old', 'ciphertext', 'ciphertext', 0, NULL, 0, 'ciphertext', 1)`
        )
        .run()
    }).toThrow(/upgrade macts/i)
    expect(() => {
      oldClient
        .prepare(
          `UPDATE api_keys
           SET permissions = 'double-encrypted', original_permissions = 'double-encrypted',
               key_prefix = 'double-encrypted', encrypted = 1
           WHERE id = 'key_legacy'`
        )
        .run()
    }).toThrow(/upgrade macts/i)
    expect(() => {
      oldClient
        .prepare(
          `INSERT INTO api_key_policies (key_id, policy, updated_at, encrypted)
           VALUES ('key_old_insert', 'ciphertext', 0, 1)`
        )
        .run()
    }).toThrow(/upgrade macts/i)
    oldClient.close()
  })

  it('regression: retries retained v1 rows when their signing secret becomes available', async () => {
    const correctSecret = 'environment-only-legacy-secret'
    const secrets = path.join(home, 'secrets')
    fs.mkdirSync(secrets, { recursive: true })
    fs.writeFileSync(path.join(secrets, 'api-key-secret'), 'wrong-file-secret', { mode: 0o600 })
    const legacyDatabase = seedV1Database(home, { signingSecret: correctSecret })
    const legacyKey = deriveEncryptionKey(correctSecret)
    const policy = {
      version: '1' as const,
      defaultDisposition: 'forbidden' as const,
      apps: [],
      tags: [],
    }
    legacyDatabase
      .prepare(
        `INSERT INTO api_key_policies (key_id, policy, updated_at, encrypted)
         VALUES ('key_legacy', ?, 0, 1)`
      )
      .run(encrypt(JSON.stringify(policy), legacyKey))
    legacyDatabase.close()

    storage = await import('./storage.js')
    expect(storage.loadKeyMetadata()).toEqual([])
    expect(storage.revokeKey('key_legacy')).toBe(true)
    expect(storage.getKeyRecordStatus('key_legacy')).toBe('revoked')

    process.env['MACTS_API_KEY_SECRET'] = correctSecret
    expect(storage.loadKeyMetadata().map((key) => [key.id, key.revoked])).toEqual([
      ['key_legacy', true],
    ])
    expect(storage.getKeyPolicy('key_legacy')).toEqual(policy)

    const database = new DatabaseSync(path.join(home, 'api-keys.db'))
    const row = database
      .prepare("SELECT encrypted FROM api_keys WHERE id = 'key_legacy'")
      .get() as {
      encrypted: number
    }
    database.close()
    expect(row.encrypted).toBe(2)
  })

  it('regression: tries the existing file secret after an environment override fails', async () => {
    const fileSecret = 'legacy-file-secret'
    const secrets = path.join(home, 'secrets')
    fs.mkdirSync(secrets, { recursive: true })
    fs.writeFileSync(path.join(secrets, 'api-key-secret'), fileSecret, { mode: 0o600 })
    seedV1Database(home, { signingSecret: fileSecret }).close()
    process.env['MACTS_API_KEY_SECRET'] = 'new-environment-signing-secret'

    storage = await import('./storage.js')

    expect(storage.loadKeyMetadata().map((key) => key.id)).toEqual(['key_legacy'])
    const database = new DatabaseSync(path.join(home, 'api-keys.db'))
    const row = database
      .prepare("SELECT encrypted FROM api_keys WHERE id = 'key_legacy'")
      .get() as { encrypted: number }
    database.close()
    expect(row.encrypted).toBe(2)
    expect(await storage.getSigningSecret()).toBe('new-environment-signing-secret')
  })

  it('regression: a cold unrelated policy miss does not retry retained rows or take a writer lock', async () => {
    const secrets = path.join(home, 'secrets')
    fs.mkdirSync(secrets, { recursive: true })
    fs.writeFileSync(path.join(secrets, 'api-key-secret'), 'wrong-secret', { mode: 0o600 })
    seedV1Database(home, { signingSecret: 'unavailable-legacy-secret' }).close()
    storage = await import('./storage.js')
    expect(storage.loadKeyMetadata()).toEqual([])
    storage.closeKeyStore()
    vi.resetModules()
    storage = await import('./storage.js')

    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec')
    execSpy.mockClear()
    expect(storage.getKeyPolicy('key_unrelated')).toBeUndefined()

    expect(execSpy.mock.calls.some(([sql]) => sql.includes('BEGIN IMMEDIATE'))).toBe(false)
  })

  it('regression: refuses to replace a missing database key in a fresh process', async () => {
    storage = await import('./storage.js')
    storage.addKeyMetadata({
      id: 'key_encrypted',
      name: 'Encrypted',
      permissions: ['calendar:events:list'],
      originalPermissions: ['calendar:events:list'],
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      revoked: false,
      keyPrefix: 'encrypted-prefix',
    })
    storage.closeKeyStore()
    const keyFile = path.join(home, 'secrets', 'api-key-database-key')
    fs.unlinkSync(keyFile)

    vi.resetModules()
    storage = await import('./storage.js')
    expect(() => storage?.loadKeyMetadata()).toThrow(/restore.*database encryption key/i)
    expect(fs.existsSync(keyFile)).toBe(false)
  })

  it.each(['missing', 'blank'] as const)(
    'regression: revokes by id with a %s database key file',
    async (damage) => {
      storage = await import('./storage.js')
      storage.addKeyMetadata({
        id: `key_${damage}_database_key`,
        name: 'Emergency revoke',
        permissions: ['calendar:events:list'],
        originalPermissions: ['calendar:events:list'],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        revoked: false,
        keyPrefix: 'emergency-prefix',
      })
      storage.closeKeyStore()
      const keyFile = path.join(home, 'secrets', 'api-key-database-key')
      if (damage === 'missing') fs.unlinkSync(keyFile)
      else fs.writeFileSync(keyFile, ' ')

      vi.resetModules()
      storage = await import('./storage.js')
      const id = `key_${damage}_database_key`
      expect(storage.revokeKey(id)).toBe(true)
      expect(storage.getKeyRecordStatus(id)).toBe('revoked')
    }
  )

  it('regression: persists database-key identity after encrypted rows are deleted', async () => {
    storage = await import('./storage.js')
    storage.loadKeyMetadata()
    storage.closeKeyStore()
    const keyFile = path.join(home, 'secrets', 'api-key-database-key')
    fs.writeFileSync(keyFile, Buffer.alloc(32, 19).toString('base64'))

    vi.resetModules()
    storage = await import('./storage.js')
    expect(() => storage?.loadKeyMetadata()).toThrow(/database encryption key.*does not match/i)
  })

  it('regression: a persisted fingerprint prevents regeneration after all rows are deleted', async () => {
    storage = await import('./storage.js')
    storage.loadKeyMetadata()
    storage.closeKeyStore()
    const keyFile = path.join(home, 'secrets', 'api-key-database-key')
    fs.unlinkSync(keyFile)

    vi.resetModules()
    storage = await import('./storage.js')
    expect(() => storage?.loadKeyMetadata()).toThrow(/restore.*database encryption key/i)
    expect(fs.existsSync(keyFile)).toBe(false)
  })

  it('regression: aborts migration when a decrypted row cannot be written', async () => {
    const signingSecret = 'migration-write-secret'
    const secrets = path.join(home, 'secrets')
    fs.mkdirSync(secrets, { recursive: true })
    fs.writeFileSync(path.join(secrets, 'api-key-secret'), signingSecret, { mode: 0o600 })
    seedV1Database(home, { signingSecret, installFailingUpdateTrigger: true }).close()

    storage = await import('./storage.js')
    expect(() => storage?.loadKeyMetadata()).toThrow(/injected migration write failure/i)

    const database = new DatabaseSync(path.join(home, 'api-keys.db'))
    const version = database.prepare('PRAGMA user_version').get() as { user_version: number }
    const row = database
      .prepare("SELECT encrypted FROM api_keys WHERE id = 'key_legacy'")
      .get() as {
      encrypted: number
    }
    database.close()
    expect(version.user_version).toBe(1)
    expect(row.encrypted).toBe(1)
  })

  it('regression: retries initialization after an invalid database key is repaired', async () => {
    const signingSecret = 'retry-initialization-secret'
    const secrets = path.join(home, 'secrets')
    fs.mkdirSync(secrets, { recursive: true })
    fs.writeFileSync(path.join(secrets, 'api-key-secret'), signingSecret, { mode: 0o600 })
    fs.writeFileSync(path.join(secrets, 'api-key-database-key'), ' ')
    seedV1Database(home, { signingSecret }).close()

    storage = await import('./storage.js')
    expect(() => storage?.loadKeyMetadata()).toThrow(/database encryption key file is invalid/i)

    fs.writeFileSync(
      path.join(secrets, 'api-key-database-key'),
      Buffer.alloc(32, 7).toString('base64')
    )
    expect(storage.loadKeyMetadata().map((key) => key.id)).toEqual(['key_legacy'])
  })
})
