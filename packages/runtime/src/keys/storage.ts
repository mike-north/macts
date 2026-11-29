/**
 * Storage utilities for API key management.
 *
 * Handles:
 * - Signing secret storage and generation (file-based)
 * - Key metadata storage for listing and revocation (SQLite)
 * - Optional per-key governance policies, keyed by key id (SQLite)
 *
 * Uses SQLite for key metadata to provide:
 * - Atomic transactions
 * - Concurrent access safety
 * - Efficient queries by key ID
 *
 * The database is Node's built-in `node:sqlite`, loaded through
 * {@link loadSqlite}, so the store needs no native addon. Rows come back as
 * null-prototype objects; nothing here relies on `Object.prototype` methods on
 * them.
 *
 * @packageDocumentation
 */

import * as fs from 'node:fs/promises'
import * as fsSync from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import type { ApiKeyMetadata, GovernancePolicy } from '@macts/core'
import { parsePolicy } from '@macts/core'
import { getLogger } from '../logger.js'
import { getMactsHome } from '../paths.js'
import { deriveEncryptionKey, generateEncryptionKey, encrypt, decrypt } from './encryption.js'
import {
  loadSqlite,
  retryWhileBusy,
  runInTransaction,
  type SqliteDatabase,
} from '../storage/sqlite.js'
import { clearKeyStatusCache, invalidateKeyStatus } from './key-status-cache.js'

/**
 * Default directory for macts configuration.
 *
 * Resolved via {@link getMactsHome} so the signing secret and key database
 * live in the same place as plugins and other configuration: `MACTS_HOME`
 * when set, otherwise `~/.macts` (via `os.homedir()`). Never a cwd-relative
 * `./~/.macts`, which the previous `process.env['HOME'] ?? '~'` fallback
 * produced when `HOME` was unset.
 */
const MACTS_DIR = getMactsHome()

/** Directory for secrets */
const SECRETS_DIR = path.join(MACTS_DIR, 'secrets')

/** File path for API key signing secret */
const SECRET_FILE = path.join(SECRETS_DIR, 'api-key-secret')

/**
 * Stable key for metadata encryption. This identity is deliberately separate
 * from the signing secret so token rotation never makes stored records unreadable.
 */
const DATABASE_KEY_FILE = path.join(SECRETS_DIR, 'api-key-database-key')

/** File path for SQLite database */
const DB_FILE = path.join(MACTS_DIR, 'api-keys.db')

/** Legacy JSON file path (for migration) */
const LEGACY_JSON_FILE = path.join(MACTS_DIR, 'api-keys.json')

/** Environment variable for overriding the signing secret */
const SECRET_ENV_VAR = 'MACTS_API_KEY_SECRET'

/** Singleton database instance */
let db: SqliteDatabase | null = null

/** Database key already observed by this process; its identity may never change. */
let cachedDatabaseEncryptionKey: Buffer | null = null

/** Once used, a missing database key must fail closed rather than mint a new identity. */
let hasSeenDatabaseKeyFile = false

/** Once a file has been used, its disappearance must not create a new identity. */
let hasSeenSecretFile = false

/** Observation can change during asynchronous file operations. */
function hasUsedSecretFile(): boolean {
  return hasSeenSecretFile
}

/** Concurrent asynchronous initializers share the same candidate publication. */
let pendingSecretCreation: Promise<string> | null = null

/** Same-process mutations queue before taking the cross-process SQLite writer lock. */
let keyMutationTail: Promise<void> = Promise.resolve()

/** Current schema version (bump when adding migrations) */
const SCHEMA_VERSION = 4

/** Persistent metadata key holding the adopted database-key identity. */
const DATABASE_KEY_FINGERPRINT_NAME = 'database-key-fingerprint-v1'

/** Domain separator for the non-reversible database-key fingerprint. */
const DATABASE_KEY_FINGERPRINT_CONTEXT = 'macts api-key database encryption key v1'

/** Row is plaintext and will be encrypted lazily with the database key. */
const ENCRYPTION_PLAINTEXT = 0

/** Row was encrypted with the signing-secret-derived key used by schema v1. */
const ENCRYPTION_SIGNING_DERIVED = 1

/** Row is encrypted with the stable database key. */
const ENCRYPTION_DATABASE_KEY = 2

/**
 * How long, in milliseconds, a statement waits for another connection's lock
 * before failing with `SQLITE_BUSY`. The CLI and a running server can open the
 * same database at once; a short wait turns brief contention into a delay
 * rather than an error.
 */
const BUSY_TIMEOUT_MS = 5000

/**
 * Database row type for key metadata.
 */
interface KeyRow {
  id: string
  name: string
  permissions: string // JSON array or encrypted blob
  original_permissions: string // JSON array or encrypted blob
  created_at: number // Unix timestamp in milliseconds
  expires_at: number | null // Unix timestamp in milliseconds, or null
  revoked: number // 0 or 1
  key_prefix: string // plaintext or encrypted blob
  encrypted: number // ENCRYPTION_* generation marker
}

/**
 * Ensure the macts directory exists.
 */
function ensureMactsDir(): void {
  if (!fsSync.existsSync(MACTS_DIR)) {
    fsSync.mkdirSync(MACTS_DIR, { recursive: true, mode: 0o700 })
  }
}

/** Open and fully initialize one database connection. */
function openDatabaseConnection(): SqliteDatabase {
  ensureMactsDir()

  const { DatabaseSync } = loadSqlite()
  const database = new DatabaseSync(DB_FILE)

  try {
    // The busy timeout comes first so every later statement waits for another
    // connection's lock instead of failing.
    database.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}`)

    // WAL gives concurrent readers and a writer. The busy timeout does not cover
    // this switch on a fresh database: when several processes open it at once,
    // each holding a read lock and needing the exclusive one, SQLite refuses some
    // as busy immediately rather than risk a deadlock. Retry until it succeeds or
    // the busy timeout's worth of time has passed.
    retryWhileBusy(
      () => {
        database.exec('PRAGMA journal_mode = WAL')
      },
      { deadline: Date.now() + BUSY_TIMEOUT_MS }
    )

    // Create table if it doesn't exist
    database.exec(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        permissions TEXT NOT NULL,
        original_permissions TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked INTEGER NOT NULL DEFAULT 0,
        key_prefix TEXT NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 0
      )
    `)

    // Create index for efficient revocation checks
    database.exec(`
      CREATE INDEX IF NOT EXISTS idx_api_keys_revoked ON api_keys(id, revoked)
    `)

    // Per-key governance policies, keyed by the key id (`ApiKeyPayload.sub`) and
    // stored in the same database as the key metadata they belong to, so a key and
    // its policy are always written, read, and deleted through one store.
    //
    // No `user_version` migration is needed: `CREATE TABLE IF NOT EXISTS` runs on
    // every open, so a database created before per-key policies existed picks the
    // table up the next time it is opened. A key's policy is removed with the key
    // by {@link deleteKeyMetadata} rather than left as an orphan.
    database.exec(`
      CREATE TABLE IF NOT EXISTS api_key_policies (
        key_id TEXT PRIMARY KEY,
        policy TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 1
      )
    `)

    database.exec(`
      CREATE TABLE IF NOT EXISTS api_key_store_metadata (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `)

    const upgraded = migrateSchema(database)
    if (!upgraded) {
      verifyExistingDatabaseEncryptionKey(database)
      if (hasSigningDerivedRows(database)) {
        runImmediateTransaction(database, () => {
          migrateSigningDerivedRows(database)
        })
      }
    }

    migrateFromJson(database)
    return database
  } catch (error) {
    try {
      database.close()
    } catch {
      // Preserve the initialization error; a later call opens a fresh handle.
    }
    throw error
  }
}

/** Get the process's shared read connection after successful initialization. */
function getDb(): SqliteDatabase {
  if (db) return db
  const database = openDatabaseConnection()
  db = database
  return database
}

/**
 * Run schema migrations based on user_version pragma.
 */
function migrateSchema(database: SqliteDatabase): boolean {
  const observed = database.prepare('PRAGMA user_version').get() as
    | { user_version: number }
    | undefined
  if ((observed?.user_version ?? 0) >= SCHEMA_VERSION) return false

  runImmediateTransaction(database, () => {
    const versionRow = database.prepare('PRAGMA user_version').get() as
      | { user_version: number }
      | undefined
    let currentVersion = versionRow?.user_version ?? 0

    if (currentVersion < 1) {
      const columns = database.prepare("PRAGMA table_info('api_keys')").all() as {
        name: string
      }[]
      if (!columns.some((column) => column.name === 'encrypted')) {
        database.exec('ALTER TABLE api_keys ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0')
      }
      database.exec('PRAGMA user_version = 1')
      currentVersion = 1
    }

    installLegacyWriteGuards(database)
    ensureDatabaseEncryptionKey(database)
    migrateSigningDerivedRows(database)
    database.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION)}`)
  })
  return true
}

/** Run one synchronous store mutation under the cross-process writer lock. */
function runImmediateTransaction<T>(database: SqliteDatabase, work: () => T): T {
  return retryWhileBusy(() => runInTransaction(database, work, { immediate: true }), {
    deadline: Date.now() + BUSY_TIMEOUT_MS,
  })
}

/** Keep pre-v3 clients from writing signing-derived ciphertext after migration. */
function installLegacyWriteGuards(database: SqliteDatabase): void {
  const upgradeMessage = 'Legacy API key format is read-only; upgrade macts before writing.'
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS api_keys_reject_legacy_insert
    BEFORE INSERT ON api_keys
    WHEN NEW.encrypted = ${String(ENCRYPTION_SIGNING_DERIVED)}
    BEGIN
      SELECT RAISE(ABORT, '${upgradeMessage}');
    END;

    CREATE TRIGGER IF NOT EXISTS api_keys_reject_legacy_ciphertext_update
    BEFORE UPDATE ON api_keys
    WHEN NEW.encrypted = ${String(ENCRYPTION_SIGNING_DERIVED)} AND (
      OLD.encrypted IS NOT ${String(ENCRYPTION_SIGNING_DERIVED)} OR
      NEW.permissions IS NOT OLD.permissions OR
      NEW.original_permissions IS NOT OLD.original_permissions OR
      NEW.key_prefix IS NOT OLD.key_prefix
    )
    BEGIN
      SELECT RAISE(ABORT, '${upgradeMessage}');
    END;

    CREATE TRIGGER IF NOT EXISTS api_key_policies_reject_legacy_insert
    BEFORE INSERT ON api_key_policies
    WHEN NEW.encrypted = ${String(ENCRYPTION_SIGNING_DERIVED)}
    BEGIN
      SELECT RAISE(ABORT, '${upgradeMessage}');
    END;

    CREATE TRIGGER IF NOT EXISTS api_key_policies_reject_legacy_ciphertext_update
    BEFORE UPDATE ON api_key_policies
    WHEN NEW.encrypted = ${String(ENCRYPTION_SIGNING_DERIVED)} AND (
      OLD.encrypted IS NOT ${String(ENCRYPTION_SIGNING_DERIVED)} OR
      NEW.policy IS NOT OLD.policy
    )
    BEGIN
      SELECT RAISE(ABORT, '${upgradeMessage}');
    END;
  `)
}

/**
 * Serialize signing-identity mutations with issuance. The SQLite immediate
 * transaction is the cross-process mutex; the promise queue orders asynchronous
 * signing-identity operations in this process. Each operation owns a dedicated
 * connection, so a synchronous store mutation can never join and later be
 * rolled back by an unrelated operation whose work awaits.
 */
export async function withKeyMutationLock<T>(work: (database: SqliteDatabase) => T): Promise<T> {
  const predecessor = keyMutationTail
  let release!: () => void
  keyMutationTail = new Promise<void>((resolve) => {
    release = resolve
  })
  await predecessor

  let database: SqliteDatabase | undefined
  try {
    const mutationDatabase = openDatabaseConnection()
    database = mutationDatabase
    retryWhileBusy(
      () => {
        mutationDatabase.exec('BEGIN IMMEDIATE')
      },
      {
        deadline: Date.now() + BUSY_TIMEOUT_MS,
      }
    )
    try {
      // Deliberately synchronous: JavaScript cannot run another same-process
      // store call between BEGIN IMMEDIATE and COMMIT.
      const result = work(mutationDatabase)
      mutationDatabase.exec('COMMIT')
      return result
    } catch (error) {
      try {
        mutationDatabase.exec('ROLLBACK')
      } catch {
        // SQLite may already have ended the transaction; preserve the work error.
      }
      throw error
    }
  } finally {
    database?.close()
    release()
  }
}

/**
 * Prepare signing asynchronously, then read, sign and insert synchronously
 * while holding the cross-process signing-identity lock.
 */
export async function withKeyIssuanceLock<T>(
  work: (database: SqliteDatabase, signingSecret: string) => T
): Promise<T> {
  await getSigningSecret()
  return withKeyMutationLock((database) => work(database, refreshSigningSecret()))
}

/**
 * Validate the complete database key stored on disk.
 */
function requireDatabaseEncryptionKey(contents: string): Buffer {
  const encoded = contents.trim()
  const key = Buffer.from(encoded, 'base64')
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new Error('The API key database encryption key file is invalid.')
  }
  return key
}

/** A private database-key candidate in the publication directory. */
function databaseKeyCandidatePath(): string {
  return path.join(SECRETS_DIR, `.api-key-database-key-${crypto.randomBytes(16).toString('hex')}`)
}

/** Report cleanup failures without exposing key material or replacing the operation result. */
function warnDatabaseKeyCleanup(candidate: string, action: string, error: unknown): void {
  process.emitWarning(`Could not ${action} database key candidate ${candidate}: ${String(error)}`)
}

/** Persist directory entries that must survive with the database ciphertext. */
function syncDirectory(directory: string): void {
  const fd = fsSync.openSync(directory, 'r')
  try {
    fsSync.fsyncSync(fd)
  } finally {
    fsSync.closeSync(fd)
  }
}

/** True when losing the published key would make existing ciphertext unreadable. */
function databaseUsesEncryptionKey(database: SqliteDatabase): boolean {
  const keyRow = database
    .prepare('SELECT 1 AS found FROM api_keys WHERE encrypted = ? LIMIT 1')
    .get(ENCRYPTION_DATABASE_KEY) as { found: number } | undefined
  if (keyRow !== undefined) return true
  const policyRow = database
    .prepare('SELECT 1 AS found FROM api_key_policies WHERE encrypted = ? LIMIT 1')
    .get(ENCRYPTION_DATABASE_KEY) as { found: number } | undefined
  return policyRow !== undefined
}

/** A stable, non-reversible identity for one database encryption key. */
function databaseKeyFingerprint(key: Buffer): string {
  return crypto.createHmac('sha256', key).update(DATABASE_KEY_FINGERPRINT_CONTEXT).digest('base64')
}

/** Read the database-key identity already adopted by this store. */
function getDatabaseKeyFingerprint(database: SqliteDatabase): string | undefined {
  const row = database
    .prepare('SELECT value FROM api_key_store_metadata WHERE name = ?')
    .get(DATABASE_KEY_FINGERPRINT_NAME) as { value: string } | undefined
  return row?.value
}

/** Refuse a valid but unrelated key restored beside this database. */
function verifyDatabaseKeyFingerprint(database: SqliteDatabase, key: Buffer): void {
  const expected = getDatabaseKeyFingerprint(database)
  if (expected === undefined) {
    throw new Error('The API key database encryption key fingerprint is missing.')
  }
  const observed = databaseKeyFingerprint(key)
  const expectedBytes = Buffer.from(expected)
  const observedBytes = Buffer.from(observed)
  if (
    expectedBytes.length !== observedBytes.length ||
    !crypto.timingSafeEqual(expectedBytes, observedBytes)
  ) {
    throw new Error('The API key database encryption key does not match this database.')
  }
}

/** Adopt a key during schema migration, or verify the identity already adopted. */
function adoptDatabaseEncryptionKey(database: SqliteDatabase, key: Buffer): void {
  const expected = getDatabaseKeyFingerprint(database)
  if (expected === undefined) {
    database
      .prepare('INSERT INTO api_key_store_metadata (name, value) VALUES (?, ?)')
      .run(DATABASE_KEY_FINGERPRINT_NAME, databaseKeyFingerprint(key))
    return
  }
  verifyDatabaseKeyFingerprint(database, key)
}

/** Remember one observed key identity and reject replacement in this process. */
function rememberDatabaseEncryptionKey(key: Buffer): Buffer {
  if (cachedDatabaseEncryptionKey !== null && !cachedDatabaseEncryptionKey.equals(key)) {
    throw new Error('The API key database encryption key changed unexpectedly.')
  }
  cachedDatabaseEncryptionKey = key
  hasSeenDatabaseKeyFile = true
  return key
}

/**
 * Read or atomically publish the stable database key while holding SQLite's
 * writer lock. Existing marker-2 rows prove a key was already published, so a
 * missing file is a restore error rather than permission to mint a replacement.
 */
function ensureDatabaseEncryptionKey(database: SqliteDatabase): Buffer {
  try {
    const key = requireDatabaseEncryptionKey(fsSync.readFileSync(DATABASE_KEY_FILE, 'utf8'))
    adoptDatabaseEncryptionKey(database, key)
    return rememberDatabaseEncryptionKey(key)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (
    hasSeenDatabaseKeyFile ||
    getDatabaseKeyFingerprint(database) !== undefined ||
    databaseUsesEncryptionKey(database)
  ) {
    hasSeenDatabaseKeyFile = true
    throw new Error(
      'The API key database encryption key is missing. Restore the database encryption key; refusing to create a replacement.'
    )
  }

  fsSync.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 })
  const candidate = databaseKeyCandidatePath()
  const fd = fsSync.openSync(candidate, 'wx', 0o600)
  try {
    try {
      fsSync.writeFileSync(fd, generateEncryptionKey().toString('base64'))
      fsSync.fsyncSync(fd)
    } catch (error) {
      try {
        fsSync.closeSync(fd)
      } catch (closeError) {
        warnDatabaseKeyCleanup(candidate, 'close', closeError)
      }
      throw error
    }
    fsSync.closeSync(fd)
    try {
      fsSync.linkSync(candidate, DATABASE_KEY_FILE)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    // The file contents and every directory entry leading to them must reach
    // stable storage before the surrounding SQLite transaction can commit.
    syncDirectory(SECRETS_DIR)
    syncDirectory(MACTS_DIR)
    syncDirectory(path.dirname(MACTS_DIR))
    const key = requireDatabaseEncryptionKey(fsSync.readFileSync(DATABASE_KEY_FILE, 'utf8'))
    adoptDatabaseEncryptionKey(database, key)
    return rememberDatabaseEncryptionKey(key)
  } finally {
    try {
      fsSync.unlinkSync(candidate)
    } catch (error) {
      warnDatabaseKeyCleanup(candidate, 'remove', error)
    }
  }
}

/** Get the initialized metadata key, rejecting disappearance or replacement. */
function getEncryptionKey(database: SqliteDatabase = getDb()): Buffer {
  let key: Buffer
  try {
    key = requireDatabaseEncryptionKey(fsSync.readFileSync(DATABASE_KEY_FILE, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        'The API key database encryption key is missing. Restore the database encryption key; refusing to create a replacement.'
      )
    }
    throw error
  }
  verifyDatabaseKeyFingerprint(database, key)
  return rememberDatabaseEncryptionKey(key)
}

/** Verify a current-schema store without taking SQLite's writer lock. */
function verifyExistingDatabaseEncryptionKey(database: SqliteDatabase): void {
  getEncryptionKey(database)
}

/** Existing signing sources that may decrypt schema-v1 rows, in signing priority order. */
function getSigningDerivedEncryptionKeys(): Buffer[] {
  const secrets: string[] = []
  const environmentSecret = process.env[SECRET_ENV_VAR]
  if (environmentSecret) secrets.push(environmentSecret)
  try {
    const fileSecret = requireStoredSecret(fsSync.readFileSync(SECRET_FILE, 'utf8'))
    if (!secrets.includes(fileSecret)) secrets.push(fileSecret)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // A damaged optional migration source must not hide another usable source.
      getLogger().warn('Could not read the signing-secret file while migrating legacy rows')
    }
  }
  return secrets.map((secret) => deriveEncryptionKey(secret))
}

/** Whether opening this store has legacy rows worth retrying under a writer lock. */
function hasSigningDerivedRows(database: SqliteDatabase): boolean {
  const retainedKey = database
    .prepare('SELECT 1 AS found FROM api_keys WHERE encrypted = ? LIMIT 1')
    .get(ENCRYPTION_SIGNING_DERIVED) as { found: number } | undefined
  if (retainedKey !== undefined) return true
  const retainedPolicy = database
    .prepare('SELECT 1 AS found FROM api_key_policies WHERE encrypted = ? LIMIT 1')
    .get(ENCRYPTION_SIGNING_DERIVED) as { found: number } | undefined
  return retainedPolicy !== undefined
}

/** Re-encrypt every readable v1 row, retaining and marking rows from older rotations. */
function migrateSigningDerivedRows(
  database: SqliteDatabase,
  only: { readonly keyId?: string; readonly policyKeyId?: string } = {}
): void {
  const keyRows = (only.policyKeyId !== undefined
    ? []
    : only.keyId === undefined
      ? database
          .prepare('SELECT * FROM api_keys WHERE encrypted = ?')
          .all(ENCRYPTION_SIGNING_DERIVED)
      : database
          .prepare('SELECT * FROM api_keys WHERE encrypted = ? AND id = ?')
          .all(ENCRYPTION_SIGNING_DERIVED, only.keyId)) as unknown as KeyRow[]
  const policyRows = (only.keyId !== undefined
    ? []
    : only.policyKeyId === undefined
      ? database
          .prepare('SELECT * FROM api_key_policies WHERE encrypted = ?')
          .all(ENCRYPTION_SIGNING_DERIVED)
      : database
          .prepare('SELECT * FROM api_key_policies WHERE encrypted = ? AND key_id = ?')
          .all(ENCRYPTION_SIGNING_DERIVED, only.policyKeyId)) as unknown as KeyPolicyRow[]
  if (keyRows.length === 0 && policyRows.length === 0) return
  const databaseKey = ensureDatabaseEncryptionKey(database)
  const signingDerivedKeys = getSigningDerivedEncryptionKeys()

  for (const row of keyRows) {
    const decrypted = signingDerivedKeys.flatMap((candidate) => {
      try {
        return [
          {
            permissions: decrypt(row.permissions, candidate),
            originalPermissions: decrypt(row.original_permissions, candidate),
            keyPrefix: decrypt(row.key_prefix, candidate),
          },
        ]
      } catch {
        return []
      }
    })[0]
    if (decrypted === undefined) {
      getLogger().warn(
        { keyId: row.id },
        'Could not migrate API key metadata to the database encryption key; retaining the row'
      )
      continue
    }
    const encrypted = encryptRow(
      decrypted.permissions,
      decrypted.originalPermissions,
      decrypted.keyPrefix,
      databaseKey
    )
    database
      .prepare(
        `UPDATE api_keys SET permissions = ?, original_permissions = ?, key_prefix = ?, encrypted = ?
         WHERE id = ?`
      )
      .run(
        encrypted.permissions,
        encrypted.originalPermissions,
        encrypted.keyPrefix,
        ENCRYPTION_DATABASE_KEY,
        row.id
      )
  }

  for (const row of policyRows) {
    const decrypted = signingDerivedKeys.flatMap((candidate) => {
      try {
        return [decrypt(row.policy, candidate)]
      } catch {
        return []
      }
    })[0]
    if (decrypted === undefined) {
      getLogger().warn(
        { keyId: row.key_id },
        'Could not migrate API key policy to the database encryption key; retaining the row'
      )
      continue
    }
    database
      .prepare('UPDATE api_key_policies SET policy = ?, encrypted = ? WHERE key_id = ?')
      .run(encrypt(decrypted, databaseKey), ENCRYPTION_DATABASE_KEY, row.key_id)
  }
}

/**
 * Encrypt sensitive fields for a key row before writing to the database.
 */
function encryptRow(
  permissions: string,
  originalPermissions: string,
  keyPrefix: string,
  key: Buffer = getEncryptionKey()
): {
  permissions: string
  originalPermissions: string
  keyPrefix: string
} {
  return {
    permissions: encrypt(permissions, key),
    originalPermissions: encrypt(originalPermissions, key),
    keyPrefix: encrypt(keyPrefix, key),
  }
}

/**
 * Decrypt sensitive fields from a current key row. A retained v1 row returns
 * undefined because its signing-derived key is no longer available.
 */
function decryptRow(row: KeyRow): KeyRow | undefined {
  if (row.encrypted === ENCRYPTION_PLAINTEXT) {
    return row
  }
  if (row.encrypted === ENCRYPTION_SIGNING_DERIVED) {
    return undefined
  }
  if (row.encrypted !== ENCRYPTION_DATABASE_KEY) {
    throw new Error(`Unsupported API key encryption generation: ${String(row.encrypted)}`)
  }
  const key = getEncryptionKey()
  return {
    ...row,
    permissions: decrypt(row.permissions, key),
    original_permissions: decrypt(row.original_permissions, key),
    key_prefix: decrypt(row.key_prefix, key),
  }
}

/**
 * Auto-migrate an unencrypted row to encrypted form.
 * Called lazily on read when an unencrypted row is encountered.
 */
function autoEncryptRow(database: SqliteDatabase, row: KeyRow): KeyRow {
  if (row.encrypted !== ENCRYPTION_PLAINTEXT) {
    return row
  }

  const encrypted = encryptRow(row.permissions, row.original_permissions, row.key_prefix)

  runImmediateTransaction(database, () => {
    database
      .prepare(
        `UPDATE api_keys SET
          permissions = ?,
          original_permissions = ?,
          key_prefix = ?,
          encrypted = ?
        WHERE id = ?`
      )
      .run(
        encrypted.permissions,
        encrypted.originalPermissions,
        encrypted.keyPrefix,
        ENCRYPTION_DATABASE_KEY,
        row.id
      )
  })

  return {
    ...row,
    permissions: encrypted.permissions,
    original_permissions: encrypted.originalPermissions,
    key_prefix: encrypted.keyPrefix,
    encrypted: ENCRYPTION_DATABASE_KEY,
  }
}

/**
 * Migrate data from legacy JSON file to SQLite.
 */
function migrateFromJson(database: SqliteDatabase): void {
  if (!fsSync.existsSync(LEGACY_JSON_FILE)) {
    return
  }

  try {
    const data = fsSync.readFileSync(LEGACY_JSON_FILE, 'utf-8')
    const storage = JSON.parse(data) as { keys?: ApiKeyMetadata[] }

    if (!storage.keys || storage.keys.length === 0) {
      // Empty file, just remove it
      fsSync.unlinkSync(LEGACY_JSON_FILE)
      return
    }

    // Check if we've already migrated (table has data)
    const count = database.prepare('SELECT COUNT(*) as count FROM api_keys').get() as {
      count: number
    }
    if (count.count > 0) {
      // Already have data, don't migrate again but remove legacy file
      fsSync.unlinkSync(LEGACY_JSON_FILE)
      return
    }

    // Insert all keys in a transaction (encrypted)
    const insert = database.prepare(`
      INSERT OR IGNORE INTO api_keys
      (id, name, permissions, original_permissions, created_at, expires_at, revoked, key_prefix, encrypted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    const keys = storage.keys
    const databaseKey = getEncryptionKey(database)
    runImmediateTransaction(database, () => {
      for (const key of keys) {
        const encrypted = encryptRow(
          JSON.stringify(key.permissions),
          JSON.stringify(key.originalPermissions),
          key.keyPrefix,
          databaseKey
        )
        insert.run(
          key.id,
          key.name,
          encrypted.permissions,
          encrypted.originalPermissions,
          new Date(key.createdAt).getTime(),
          key.expiresAt ? new Date(key.expiresAt).getTime() : null,
          key.revoked ? 1 : 0,
          encrypted.keyPrefix,
          ENCRYPTION_DATABASE_KEY
        )
      }
    })

    // Remove legacy file after successful migration
    fsSync.unlinkSync(LEGACY_JSON_FILE)
  } catch (err) {
    // If migration fails, leave the JSON file and continue
    // Log the error so users know something went wrong
    getLogger().error({ err }, 'Failed to migrate API keys from JSON to SQLite')
    getLogger().error({ path: LEGACY_JSON_FILE }, 'Your keys are still in this location')
    getLogger().error('Please report this issue if it persists.')
  }
}

/**
 * Convert a database row to ApiKeyMetadata.
 * Handles decryption of encrypted rows transparently.
 */
function rowToMetadata(row: KeyRow): ApiKeyMetadata | undefined {
  const decrypted = decryptRow(row)
  if (decrypted === undefined) return undefined
  return {
    id: decrypted.id,
    name: decrypted.name,
    permissions: JSON.parse(decrypted.permissions) as string[],
    originalPermissions: JSON.parse(decrypted.original_permissions) as string[],
    createdAt: new Date(decrypted.created_at),
    expiresAt: decrypted.expires_at !== null ? new Date(decrypted.expires_at) : undefined,
    revoked: decrypted.revoked === 1,
    keyPrefix: decrypted.key_prefix,
  }
}

/**
 * Close the API-key store's database connection.
 *
 * The connection is opened lazily on first use and kept for the life of the
 * process; it is also closed automatically on exit and on `SIGINT`/`SIGTERM`.
 * Call this from a long-lived host that wants to release the database file
 * deterministically (graceful shutdown, or before switching `MACTS_HOME`).
 * The next store operation reopens it, possibly on a different database, so
 * cached key statuses are dropped with the connection.
 */
export function closeKeyStore(): void {
  if (db) {
    db.close()
    db = null
  }
  clearKeyStatusCache()
}

// =============================================================================
// Signing Secret Storage (file-based)
// =============================================================================

/**
 * Ensure the secrets directory exists with appropriate permissions.
 */
async function ensureSecretsDir(): Promise<void> {
  await fs.mkdir(SECRETS_DIR, { recursive: true, mode: 0o700 })
}

/** A stored secret must contain meaningful material; never replace a damaged file. */
function requireStoredSecret(contents: string): string {
  const secret = contents.trim()
  if (!secret) {
    throw new Error('The API key signing secret file is empty.')
  }
  return secret
}

/**
 * Select the current secret for both signing and metadata. Reading through one
 * descriptor on each access observes complete atomic replacements and detects
 * changes that file metadata cannot distinguish. A missing or
 * blank file after first use fails closed rather than creating a new secret.
 * The environment override does not consult the file.
 *
 * Rotation takes effect on the next key operation in each process. It
 * invalidates old tokens without changing the independent database key.
 */
function refreshSigningSecret(): string {
  const envSecret = process.env[SECRET_ENV_VAR]
  if (envSecret) {
    return envSecret
  }
  const fd = fsSync.openSync(SECRET_FILE, 'r')
  try {
    const secret = requireStoredSecret(fsSync.readFileSync(fd, 'utf8'))
    hasSeenSecretFile = true
    return secret
  } finally {
    fsSync.closeSync(fd)
  }
}

/** A private candidate name in the same directory permits atomic hard-link publication. */
function secretCandidatePath(): string {
  return path.join(SECRETS_DIR, `.api-key-secret-${crypto.randomBytes(16).toString('hex')}`)
}

/** Report cleanup failures without replacing the result of publication. */
function warnSecretCleanup(candidate: string, action: string, error: unknown): void {
  process.emitWarning(`Could not ${action} signing secret candidate ${candidate}: ${String(error)}`)
}

/**
 * Publish only a fully written candidate. Linking in the same directory is an
 * atomic no-overwrite operation, so readers see either no file or all of the
 * winning secret. Removal is attempted on every path; refused cleanup is
 * reported without replacing an operation failure or a successful result.
 */
async function readOrCreateSecret(): Promise<string> {
  try {
    return requireStoredSecret(await fs.readFile(SECRET_FILE, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  pendingSecretCreation ??= createSecret().finally(() => {
    pendingSecretCreation = null
  })
  return pendingSecretCreation
}

/**
 * A process that has used a file secret may adopt an existing secret but must
 * not publish a new one. Async callers share creation; checks before candidate
 * creation and immediately before synchronous linking prevent publication
 * after use. Refreshing after cleanup adopts the current winner or fails if
 * it is missing or blank, including when another path won the race.
 */
async function createSecret(): Promise<string> {
  await ensureSecretsDir()
  if (hasSeenSecretFile) return refreshSigningSecret()
  const candidate = secretCandidatePath()
  const handle = await fs.open(candidate, 'wx', 0o600)
  try {
    try {
      const generated = generateSecret()
      await handle.writeFile(generated)
      await handle.sync()
    } catch (error) {
      try {
        await handle.close()
      } catch (closeError) {
        warnSecretCleanup(candidate, 'close', closeError)
      }
      throw error
    }
    await handle.close()
    if (!hasUsedSecretFile()) {
      try {
        fsSync.linkSync(candidate, SECRET_FILE)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
  } finally {
    try {
      await fs.unlink(candidate)
    } catch (error) {
      warnSecretCleanup(candidate, 'remove', error)
    }
  }
  return refreshSigningSecret()
}

/**
 * Generate a new cryptographically secure signing secret.
 *
 * @returns 256-bit secret as base64 string
 */
export function generateSecret(): string {
  return crypto.randomBytes(32).toString('base64')
}

/**
 * Get the signing secret, generating one if it doesn't exist.
 *
 * Priority:
 * 1. Environment variable MACTS_API_KEY_SECRET
 * 2. File at ~/.macts/secrets/api-key-secret
 * 3. Generate new secret and store in file
 *
 * @returns The signing secret
 */
export async function getSigningSecret(): Promise<string> {
  if (!process.env[SECRET_ENV_VAR] && !hasSeenSecretFile) {
    await readOrCreateSecret()
    hasSeenSecretFile = true
  }
  return refreshSigningSecret()
}

/**
 * Set a custom signing secret.
 *
 * @param secret - The secret to store
 */
export async function setSigningSecret(secret: string): Promise<void> {
  requireStoredSecret(secret)
  await ensureSecretsDir()
  const candidate = secretCandidatePath()
  const handle = await fs.open(candidate, 'wx', 0o600)
  let prepared = false
  try {
    try {
      await handle.writeFile(secret)
      await handle.sync()
    } catch (error) {
      try {
        await handle.close()
      } catch (closeError) {
        warnSecretCleanup(candidate, 'close', closeError)
      }
      throw error
    }
    await handle.close()
    prepared = true

    // Candidate I/O may yield, so complete it before taking the database lock.
    // Publication itself is synchronous: no other same-process mutation can
    // accidentally run on this operation's transaction.
    await withKeyMutationLock(() => {
      fsSync.renameSync(candidate, SECRET_FILE)
      syncDirectory(SECRETS_DIR)
      hasSeenSecretFile = true
      prepared = false
    })
  } finally {
    if (prepared || fsSync.existsSync(candidate)) {
      try {
        await fs.unlink(candidate)
      } catch (error) {
        warnSecretCleanup(candidate, 'remove', error)
      }
    }
  }
}

// =============================================================================
// Key Metadata Storage (SQLite)
// =============================================================================

/**
 * Load all key metadata from storage.
 *
 * @returns Array of key metadata
 */
export function loadKeyMetadata(): ApiKeyMetadata[] {
  const database = getDb()
  // node:sqlite types every row as an untyped column record; the `api_keys`
  // schema created in getDb() fixes its actual shape to KeyRow.
  let rows = database
    .prepare('SELECT * FROM api_keys ORDER BY created_at DESC')
    .all() as unknown as KeyRow[]
  if (rows.some((row) => row.encrypted === ENCRYPTION_SIGNING_DERIVED)) {
    runImmediateTransaction(database, () => {
      migrateSigningDerivedRows(database)
    })
    rows = database
      .prepare('SELECT * FROM api_keys ORDER BY created_at DESC')
      .all() as unknown as KeyRow[]
  }
  return rows.flatMap((row) => {
    const migrated = autoEncryptRow(database, row)
    const metadata = rowToMetadata(migrated)
    return metadata === undefined ? [] : [metadata]
  })
}

/**
 * Store the record of a newly issued key.
 *
 * Internal to the package: `createApiKey` is the only caller, and it passes
 * exactly the grant it signed into the token, so the stored record always
 * matches the token. It is deliberately not exported from the package entry
 * point; a public way to insert arbitrary records would let a stored grant
 * differ from the token it describes.
 *
 * @param metadata - The issued key's metadata
 */
export function addKeyMetadata(metadata: ApiKeyMetadata, lockedDatabase?: SqliteDatabase): void {
  const database = lockedDatabase ?? getDb()
  const encrypted = encryptRow(
    JSON.stringify(metadata.permissions),
    JSON.stringify(metadata.originalPermissions),
    metadata.keyPrefix
  )

  const write = (database: SqliteDatabase): void => {
    database
      .prepare(
        `INSERT INTO api_keys
         (id, name, permissions, original_permissions, created_at, expires_at, revoked, key_prefix, encrypted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        metadata.id,
        metadata.name,
        encrypted.permissions,
        encrypted.originalPermissions,
        metadata.createdAt.getTime(),
        metadata.expiresAt ? metadata.expiresAt.getTime() : null,
        metadata.revoked ? 1 : 0,
        encrypted.keyPrefix,
        ENCRYPTION_DATABASE_KEY
      )
  }
  if (lockedDatabase !== undefined) write(database)
  else {
    runImmediateTransaction(database, () => {
      write(database)
    })
  }
}

/**
 * The fields of a stored key record that may change after the key is issued.
 *
 * Only the display name. A key's permissions and expiry are carried by its
 * signed token and fixed when it is issued; the stored record is the receipt of
 * that grant, so the grant cannot be edited. To narrow what a key may do, set
 * its policy with {@link setKeyPolicy}. To change its grant, revoke it with
 * {@link revokeKey} and issue a new one.
 *
 * Every other `ApiKeyMetadata` field is declared as `never`, derived from
 * `ApiKeyMetadata` itself, so a value that carries one is a type error even
 * when it is not a fresh object literal (a variable holding
 * `{ name, permissions }`, or a `Partial<ApiKeyMetadata>`), and a field added
 * to `ApiKeyMetadata` later is refused the same way.
 */
export interface KeyMetadataUpdate extends Readonly<
  Partial<Record<Exclude<keyof ApiKeyMetadata, 'name'>, never>>
> {
  /** A new human-readable name for the key. */
  readonly name?: string
}

/** The only field an update may carry, checked at runtime for JavaScript callers. */
const UPDATABLE_KEY_FIELD = 'name'

/**
 * Validate an update that may not have been type-checked, and return the new
 * name it carries, if any.
 *
 * `name` is read exactly once, so the value checked is the value written.
 *
 * @returns The new name, or `undefined` when the update leaves the name as is.
 * @throws TypeError when `updates` is not an object, names a field other than
 *   `name`, or carries a `name` that is not a string.
 */
function readKeyMetadataUpdate(updates: unknown): string | undefined {
  if (typeof updates !== 'object' || updates === null || Array.isArray(updates)) {
    throw new TypeError('updateKeyMetadata expects an object of fields to update.')
  }
  const refused = Object.keys(updates).filter((field) => field !== UPDATABLE_KEY_FIELD)
  if (refused.length > 0) {
    const fields = refused.map((field) => `"${field}"`).join(', ')
    throw new TypeError(
      `updateKeyMetadata can change only "name", not ${fields}. ` +
        "A key's permissions and expiry are fixed by its token: to narrow a key, set its policy; " +
        'to change its grant, revoke it and issue a new one.'
    )
  }
  const name: unknown = (updates as { name?: unknown }).name
  if (name !== undefined && typeof name !== 'string') {
    throw new TypeError('updateKeyMetadata expects "name" to be a string.')
  }
  return name
}

/**
 * Rename a stored key.
 *
 * Only the fields of {@link KeyMetadataUpdate} can change. Revoking a key is
 * {@link revokeKey}; a key's permissions, expiry, creation time and prefix
 * describe the issued token and never change.
 *
 * @param keyId - Key ID to update
 * @param updates - The fields to change; omitted fields keep their value
 * @returns The stored metadata after the update, or undefined if not found
 * @throws TypeError when `updates` holds anything other than a string `name`;
 *   nothing is written.
 */
export function updateKeyMetadata(
  keyId: string,
  updates: KeyMetadataUpdate
): ApiKeyMetadata | undefined {
  const name = readKeyMetadataUpdate(updates)

  if (name !== undefined) {
    const database = getDb()
    const result = runImmediateTransaction(database, () =>
      database.prepare('UPDATE api_keys SET name = ? WHERE id = ?').run(name, keyId)
    )
    if (result.changes === 0) {
      return undefined
    }
  }

  return getKeyMetadata(keyId)
}

/**
 * Get key metadata by ID.
 *
 * @param keyId - Key ID to find
 * @returns Key metadata, or undefined if not found
 */
export function getKeyMetadata(keyId: string): ApiKeyMetadata | undefined {
  const database = getDb()
  let row = database.prepare('SELECT * FROM api_keys WHERE id = ?').get(keyId) as KeyRow | undefined

  if (!row) {
    return undefined
  }

  if (row.encrypted === ENCRYPTION_SIGNING_DERIVED) {
    runImmediateTransaction(database, () => {
      migrateSigningDerivedRows(database, { keyId })
    })
    row = database.prepare('SELECT * FROM api_keys WHERE id = ?').get(keyId) as KeyRow | undefined
    if (!row) return undefined
  }

  const migrated = autoEncryptRow(database, row)
  return rowToMetadata(migrated)
}

/**
 * Revoke a key by ID.
 *
 * @param keyId - Key ID to revoke
 * @returns True if key was found and revoked
 */
export function revokeKey(keyId: string): boolean {
  const database = openStatusDatabase()
  if (database === undefined) return false
  let changes = 0
  try {
    const result = runImmediateTransaction(database, () =>
      database.prepare('UPDATE api_keys SET revoked = 1 WHERE id = ?').run(keyId)
    )
    changes = Number(result.changes)
  } finally {
    if (database !== db) database.close()
  }
  invalidateKeyStatus(keyId)
  return changes > 0
}

/**
 * Delete key metadata by ID.
 *
 * @param keyId - Key ID to delete
 * @returns True if key was found and deleted
 */
export function deleteKeyMetadata(keyId: string): boolean {
  const database = getDb()
  const result = runImmediateTransaction(database, () => {
    // A key's policy is part of the key; deleting one without the other would
    // leave a governance document with nothing to govern.
    database.prepare('DELETE FROM api_key_policies WHERE key_id = ?').run(keyId)
    return database.prepare('DELETE FROM api_keys WHERE id = ?').run(keyId)
  })
  invalidateKeyStatus(keyId)
  return result.changes > 0
}

/**
 * What the key store holds for a key id.
 *
 * - `active`: a stored record exists and is not revoked.
 * - `revoked`: a stored record exists and is marked revoked.
 * - `missing`: no record is stored, because the key was deleted or was never
 *   stored. A key's record is what keeps it usable, so a correctly signed key
 *   in this state is refused like a revoked one.
 */
export type KeyRecordStatus = 'active' | 'revoked' | 'missing'

/**
 * Open only the existing SQLite file, without migrations or encryption-key I/O.
 * Status checks and emergency revocation deliberately use this narrow path.
 */
function openStatusDatabase(): SqliteDatabase | undefined {
  if (db !== null) return db
  if (!fsSync.existsSync(DB_FILE)) return undefined
  const { DatabaseSync } = loadSqlite()
  const database = new DatabaseSync(DB_FILE)
  database.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}`)
  return database
}

/**
 * Look up the stored status of a key id.
 *
 * Reads only the revocation column, so it is cheap enough to run on every
 * validation. It always reads the database; validation's per-process cache sits
 * in front of it.
 *
 * This reports a stored record's status; it is not an authorization check. A
 * key may be used only when its token also verifies, which `validateApiKey`
 * decides.
 *
 * @param keyId - Key ID to look up (the token's `sub` claim)
 * @returns The key's {@link KeyRecordStatus}
 */
export function getKeyRecordStatus(keyId: string): KeyRecordStatus {
  const database = openStatusDatabase()
  if (database === undefined) return 'missing'
  let row: { revoked: number } | undefined
  try {
    row = database.prepare('SELECT revoked FROM api_keys WHERE id = ?').get(keyId) as
      | { revoked: number }
      | undefined
  } finally {
    if (database !== db) database.close()
  }

  if (row === undefined) {
    return 'missing'
  }
  return row.revoked === 1 ? 'revoked' : 'active'
}

/**
 * Check whether a key id has a stored record that is marked revoked.
 *
 * @remarks
 * Never use this to decide whether a key may be used. It returns `false` for a
 * key with no stored record, which validation refuses. It answers only "is
 * there a stored record marked revoked". Use `validateApiKey` to authorize a
 * key, and {@link getKeyRecordStatus} to tell active, revoked and missing keys
 * apart.
 *
 * @deprecated Use {@link getKeyRecordStatus}; `isKeyRevoked(id)` equals
 *   `getKeyRecordStatus(id) === 'revoked'`.
 * @param keyId - Key ID to check
 * @returns True if the key has a stored record and it is revoked
 */
export function isKeyRevoked(keyId: string): boolean {
  return getKeyRecordStatus(keyId) === 'revoked'
}

// =============================================================================
// Per-Key Governance Policy Storage (SQLite)
// =============================================================================

/**
 * Database row type for a per-key governance policy.
 */
interface KeyPolicyRow {
  key_id: string
  policy: string // JSON document, plaintext or encrypted per generation marker
  updated_at: number // Unix timestamp in milliseconds
  encrypted: number // ENCRYPTION_* generation marker
}

/**
 * Thrown when a stored per-key policy cannot be read back as a valid policy
 * document.
 *
 * Surfaced rather than swallowed: silently dropping an unreadable key policy
 * would fall back to the host policy alone, which is *wider* than what the
 * operator declared for that key. A key policy that cannot be read is a hard
 * error, and callers fail the request closed.
 */
export class KeyPolicyError extends Error {
  constructor(
    /** The key id whose policy could not be read. */
    public readonly keyId: string,
    message: string
  ) {
    super(`Invalid stored governance policy for API key "${keyId}": ${message}`)
    this.name = 'KeyPolicyError'
  }
}

/**
 * Store (or replace) the governance policy attached to an API key.
 *
 * The policy is validated before it is written, so an invalid document can
 * never reach the database, and is encrypted at rest with the stable database
 * key shared by the rest of the key metadata.
 *
 * @param keyId - The key id (`ApiKeyPayload.sub`) the policy belongs to.
 * @param policy - The governance policy document to attach.
 * @param updatedAt - When the policy was set. Injected so callers (and tests)
 *   control the clock; defaults to now.
 * @throws {@link KeyPolicyError} when `policy` is not a valid policy document.
 */
export function setKeyPolicy(
  keyId: string,
  policy: GovernancePolicy,
  updatedAt: Date = new Date()
): void {
  const validated = parsePolicy(policy)
  if (!validated.success) {
    const summary = validated.issues.map((i) => `${i.path}: ${i.message}`).join('; ')
    throw new KeyPolicyError(keyId, summary)
  }

  const database = getDb()
  const encrypted = encrypt(JSON.stringify(validated.data), getEncryptionKey(database))

  runImmediateTransaction(database, () => {
    database
      .prepare(
        `INSERT INTO api_key_policies (key_id, policy, updated_at, encrypted)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key_id) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at, encrypted = excluded.encrypted`
      )
      .run(keyId, encrypted, updatedAt.getTime(), ENCRYPTION_DATABASE_KEY)
  })
}

/**
 * Read the governance policy attached to an API key.
 *
 * @param keyId - The key id (`ApiKeyPayload.sub`) to look up.
 * @returns The stored policy, or `undefined` when the key has none (the common
 *   case — a per-key policy is opt-in, and its absence means the host policy
 *   alone governs).
 * @throws {@link KeyPolicyError} when a policy is stored but cannot be
 *   decrypted, parsed, or validated.
 */
export function getKeyPolicy(keyId: string): GovernancePolicy | undefined {
  const database = getDb()
  let row = database.prepare('SELECT * FROM api_key_policies WHERE key_id = ?').get(keyId) as
    | KeyPolicyRow
    | undefined

  if (!row) {
    return undefined
  }

  if (row.encrypted === ENCRYPTION_SIGNING_DERIVED) {
    runImmediateTransaction(database, () => {
      migrateSigningDerivedRows(database, { policyKeyId: keyId })
    })
    row = database.prepare('SELECT * FROM api_key_policies WHERE key_id = ?').get(keyId) as
      | KeyPolicyRow
      | undefined
    if (!row) return undefined
  }

  let document: string
  try {
    if (row.encrypted === ENCRYPTION_SIGNING_DERIVED) {
      throw new Error('the legacy signing-derived key is no longer available')
    }
    if (row.encrypted === ENCRYPTION_DATABASE_KEY) {
      document = decrypt(row.policy, getEncryptionKey(database))
    } else if (row.encrypted === ENCRYPTION_PLAINTEXT) {
      document = row.policy
    } else {
      throw new Error(`unknown encryption marker ${String(row.encrypted)}`)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new KeyPolicyError(keyId, `could not be decrypted: ${message}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(document) as unknown
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new KeyPolicyError(keyId, `not valid JSON: ${message}`)
  }

  const result = parsePolicy(parsed)
  if (!result.success) {
    throw new KeyPolicyError(keyId, result.issues.map((i) => `${i.path}: ${i.message}`).join('; '))
  }
  return result.data
}

/**
 * Remove the governance policy attached to an API key.
 *
 * The key itself is untouched; it simply falls back to the host policy alone.
 *
 * @param keyId - The key id (`ApiKeyPayload.sub`) whose policy to remove.
 * @returns True when a policy was found and removed.
 */
export function deleteKeyPolicy(keyId: string): boolean {
  const database = getDb()
  const result = runImmediateTransaction(database, () =>
    database.prepare('DELETE FROM api_key_policies WHERE key_id = ?').run(keyId)
  )
  return result.changes > 0
}

/**
 * List the key ids that currently carry their own governance policy.
 *
 * Reads only the ids, so it never has to decrypt policy documents — enough for
 * management surfaces to show which keys are individually governed.
 *
 * @returns Key ids with a stored policy, most recently updated first.
 */
export function listKeyPolicyIds(): string[] {
  const database = getDb()
  const rows = database
    .prepare('SELECT key_id FROM api_key_policies ORDER BY updated_at DESC')
    .all() as { key_id: string }[]
  return rows.map((row) => row.key_id)
}

/**
 * Generate a unique key ID.
 *
 * @returns Unique key ID prefixed with "key_"
 */
export function generateKeyId(): string {
  return `key_${crypto.randomBytes(12).toString('base64url')}`
}

// =============================================================================
// Process Cleanup
// =============================================================================

/**
 * Global symbol to track cleanup handler registration across module reloads.
 * This ensures we don't register multiple handlers even if the module is re-imported.
 */
const CLEANUP_REGISTERED_KEY = Symbol.for('macts.storage.cleanupRegistered')

/**
 * Register cleanup handlers for graceful shutdown.
 * Ensures database is properly closed when process exits.
 * Safe to call multiple times - only registers once per process.
 */
function registerCleanupHandlers(): void {
  if (typeof process === 'undefined') {
    return
  }

  // Use global symbol to track registration across module reloads (in tests)
  const globalObj = globalThis as Record<symbol, boolean>
  if (globalObj[CLEANUP_REGISTERED_KEY]) {
    return
  }
  globalObj[CLEANUP_REGISTERED_KEY] = true

  process.on('exit', () => {
    closeKeyStore()
  })

  // Handle SIGINT (Ctrl+C) and SIGTERM gracefully
  const handleSignal = (): void => {
    closeKeyStore()
    process.exit(0)
  }

  process.on('SIGINT', handleSignal)
  process.on('SIGTERM', handleSignal)
}

// Register cleanup handlers when module is loaded
registerCleanupHandlers()
