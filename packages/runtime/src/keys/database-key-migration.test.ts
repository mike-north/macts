/** Regression coverage for moving metadata encryption off the rotating signing secret. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { loadSqlite } from '../storage/sqlite.js'
import { decrypt, deriveEncryptionKey, encrypt } from './encryption.js'

const log = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}))

vi.mock('../logger.js', () => ({ getLogger: () => log }))

const { DatabaseSync } = loadSqlite()

describe('database encryption key migration', () => {
  let home: string
  let previousHome: string | undefined
  let storage: typeof import('./storage.js')

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'macts-database-key-'))
    previousHome = process.env['MACTS_HOME']
    process.env['MACTS_HOME'] = home
    delete process.env['MACTS_API_KEY_SECRET']
    vi.clearAllMocks()
    vi.resetModules()
  })

  afterEach(() => {
    storage.closeKeyStore()
    if (previousHome === undefined) delete process.env['MACTS_HOME']
    else process.env['MACTS_HOME'] = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('regression: migrates readable v1 rows and skips an undecryptable row without losing either', async () => {
    const secrets = path.join(home, 'secrets')
    fs.mkdirSync(secrets, { recursive: true, mode: 0o700 })
    const signingSecret = 'v1-signing-secret'
    fs.writeFileSync(path.join(secrets, 'api-key-secret'), signingSecret, { mode: 0o600 })
    const oldKey = deriveEncryptionKey(signingSecret)
    const wrongKey = deriveEncryptionKey('an-earlier-signing-secret')
    const databaseFile = path.join(home, 'api-keys.db')
    const database = new DatabaseSync(databaseFile)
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
    const insert = database.prepare(`
      INSERT INTO api_keys
      (id, name, permissions, original_permissions, created_at, expires_at, revoked, key_prefix, encrypted)
      VALUES (?, ?, ?, ?, ?, NULL, 0, ?, 1)
    `)
    insert.run(
      'key_readable',
      'Readable',
      encrypt(JSON.stringify(['calendar:events:list']), oldKey),
      encrypt(JSON.stringify(['calendar:events:list']), oldKey),
      Date.UTC(2026, 0, 1),
      encrypt('readable', oldKey)
    )
    const unreadablePermissions = encrypt(JSON.stringify(['notes:notes:list']), wrongKey)
    insert.run(
      'key_unreadable',
      'Unreadable',
      unreadablePermissions,
      encrypt(JSON.stringify(['notes:notes:list']), wrongKey),
      Date.UTC(2026, 0, 2),
      encrypt('unreadable', wrongKey)
    )
    const policy = {
      version: '1',
      defaultDisposition: 'forbidden',
      apps: [],
      tags: [],
    }
    database
      .prepare(
        'INSERT INTO api_key_policies (key_id, policy, updated_at, encrypted) VALUES (?, ?, ?, 1)'
      )
      .run('key_readable', encrypt(JSON.stringify(policy), oldKey), Date.UTC(2026, 0, 1))
    database.close()

    storage = await import('./storage.js')

    expect(storage.loadKeyMetadata().map((key) => key.id)).toEqual(['key_readable'])
    expect(storage.getKeyPolicy('key_readable')).toEqual(policy)

    const migrated = new DatabaseSync(databaseFile)
    const readable = migrated
      .prepare('SELECT permissions, encrypted FROM api_keys WHERE id = ?')
      .get('key_readable') as { permissions: string; encrypted: number }
    const unreadable = migrated
      .prepare('SELECT permissions, encrypted FROM api_keys WHERE id = ?')
      .get('key_unreadable') as { permissions: string; encrypted: number }
    const version = migrated.prepare('PRAGMA user_version').get() as { user_version: number }
    migrated.close()

    const databaseKey = Buffer.from(
      fs.readFileSync(path.join(secrets, 'api-key-database-key'), 'utf8').trim(),
      'base64'
    )
    expect(decrypt(readable.permissions, databaseKey)).toBe(
      JSON.stringify(['calendar:events:list'])
    )
    expect(() => decrypt(readable.permissions, oldKey)).toThrow()
    expect(readable.encrypted).toBe(2)
    expect(unreadable).toEqual({ permissions: unreadablePermissions, encrypted: 1 })
    expect(version.user_version).toBe(2)
    expect(log.warn).toHaveBeenCalledWith(
      { keyId: 'key_unreadable' },
      expect.stringMatching(/could not migrate/i)
    )
  })
})
