/**
 * Integration tests for API key storage.
 *
 * These tests use real SQLite operations with a temporary database.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { loadSqlite } from '../storage/sqlite.js'
import type { ApiKeyMetadata, GovernancePolicy, PolicyDisposition } from '@macts/core'
import type { KeyMetadataUpdate } from './storage.js'

/** Raw database access, for tests that inspect or corrupt the file behind the store. */
const { DatabaseSync } = loadSqlite()

// We need to reset the module state between tests
let storage: typeof import('./storage.js')

describe('storage integration', () => {
  let tempDir: string
  let originalHome: string | undefined
  let originalEnvSecret: string | undefined

  beforeEach(async () => {
    // Create temp directory
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macts-storage-test-'))

    // Override HOME to use temp directory
    originalHome = process.env['HOME']
    originalEnvSecret = process.env['MACTS_API_KEY_SECRET']
    process.env['HOME'] = tempDir
    delete process.env['MACTS_API_KEY_SECRET']

    // Reset module to clear singleton
    vi.resetModules()
    storage = await import('./storage.js')
  })

  afterEach(() => {
    // Close database and restore environment
    storage.closeKeyStore()
    process.env['HOME'] = originalHome
    if (originalEnvSecret === undefined) delete process.env['MACTS_API_KEY_SECRET']
    else process.env['MACTS_API_KEY_SECRET'] = originalEnvSecret

    // Clean up temp directory
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors
    }
  })

  describe('database initialization', () => {
    it('should create database on first access', () => {
      // Access database through a function
      storage.loadKeyMetadata()

      // Check database file exists
      const dbPath = path.join(tempDir, '.macts', 'api-keys.db')
      expect(fs.existsSync(dbPath)).toBe(true)
    })

    it('should create .macts directory with correct permissions', () => {
      storage.loadKeyMetadata()

      const mactsDir = path.join(tempDir, '.macts')
      const stats = fs.statSync(mactsDir)
      // 0o700 = owner rwx only
      expect(stats.mode & 0o777).toBe(0o700)
    })

    it('regression: creates the independent database encryption key with owner-only permissions', () => {
      storage.loadKeyMetadata()

      const keyPath = path.join(tempDir, '.macts', 'secrets', 'api-key-database-key')
      expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600)
      expect(Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64')).toHaveLength(32)
    })

    it('regression: keeps database encryption independent from the signing-secret environment', () => {
      process.env['MACTS_API_KEY_SECRET'] = 'first-signing-secret'
      storage.addKeyMetadata({
        id: 'key_environment_independent',
        name: 'Environment independent',
        permissions: ['calendar:events:list'],
        originalPermissions: ['calendar:events:list'],
        createdAt: new Date('2026-01-15T10:00:00.000Z'),
        revoked: false,
        keyPrefix: 'macts_sk_probe',
      })
      const keyPath = path.join(tempDir, '.macts', 'secrets', 'api-key-database-key')
      const databaseKey = fs.readFileSync(keyPath, 'utf8')

      process.env['MACTS_API_KEY_SECRET'] = 'replacement-signing-secret'

      expect(storage.getKeyMetadata('key_environment_independent')?.name).toBe(
        'Environment independent'
      )
      expect(fs.readFileSync(keyPath, 'utf8')).toBe(databaseKey)
    })

    it('regression: never silently replaces a database key that vanishes after first use', () => {
      storage.loadKeyMetadata()
      const keyPath = path.join(tempDir, '.macts', 'secrets', 'api-key-database-key')
      fs.unlinkSync(keyPath)

      expect(() => {
        storage.setKeyPolicy('probe', {
          version: '1',
          defaultDisposition: 'forbidden',
          apps: [],
          tags: [],
        })
      }).toThrow(/database encryption key is missing/i)
      expect(fs.existsSync(keyPath)).toBe(false)
    })
  })

  describe('key metadata CRUD', () => {
    const createTestMetadata = (overrides?: Partial<ApiKeyMetadata>): ApiKeyMetadata => ({
      id: 'key_test123',
      name: 'Test Key',
      permissions: ['calendar:events:list', 'calendar:events:get'],
      originalPermissions: ['calendar:events:read'],
      createdAt: new Date('2024-01-15T10:00:00Z'),
      expiresAt: undefined,
      revoked: false,
      keyPrefix: 'macts_sk_abc...',
      ...overrides,
    })

    describe('addKeyMetadata', () => {
      it('should insert key metadata', () => {
        const metadata = createTestMetadata()
        storage.addKeyMetadata(metadata)

        const retrieved = storage.getKeyMetadata('key_test123')
        expect(retrieved).toBeDefined()
        expect(retrieved?.name).toBe('Test Key')
      })

      it('should store permissions as JSON arrays', () => {
        const metadata = createTestMetadata({
          permissions: ['perm1', 'perm2', 'perm3'],
        })
        storage.addKeyMetadata(metadata)

        const retrieved = storage.getKeyMetadata('key_test123')
        expect(retrieved?.permissions).toEqual(['perm1', 'perm2', 'perm3'])
      })

      it('should handle undefined expiresAt', () => {
        const metadata = createTestMetadata({ expiresAt: undefined })
        storage.addKeyMetadata(metadata)

        const retrieved = storage.getKeyMetadata('key_test123')
        expect(retrieved?.expiresAt).toBeUndefined()
      })

      it('should handle defined expiresAt', () => {
        const expiresAt = new Date('2024-12-31T23:59:59Z')
        const metadata = createTestMetadata({ expiresAt })
        storage.addKeyMetadata(metadata)

        const retrieved = storage.getKeyMetadata('key_test123')
        expect(retrieved?.expiresAt).toEqual(expiresAt)
      })

      it('should convert Date to milliseconds timestamp', () => {
        const createdAt = new Date('2024-01-15T10:00:00Z')
        const metadata = createTestMetadata({ createdAt })
        storage.addKeyMetadata(metadata)

        const retrieved = storage.getKeyMetadata('key_test123')
        expect(retrieved?.createdAt.getTime()).toBe(createdAt.getTime())
      })
    })

    describe('getKeyMetadata', () => {
      it('should retrieve key by ID', () => {
        storage.addKeyMetadata(createTestMetadata())

        const retrieved = storage.getKeyMetadata('key_test123')

        expect(retrieved).toBeDefined()
        expect(retrieved?.id).toBe('key_test123')
      })

      it('should return undefined for non-existent ID', () => {
        const retrieved = storage.getKeyMetadata('key_nonexistent')
        expect(retrieved).toBeUndefined()
      })

      it('should parse JSON permissions arrays', () => {
        storage.addKeyMetadata(createTestMetadata())

        const retrieved = storage.getKeyMetadata('key_test123')
        expect(Array.isArray(retrieved?.permissions)).toBe(true)
        expect(Array.isArray(retrieved?.originalPermissions)).toBe(true)
      })

      it('should convert timestamps back to Date objects', () => {
        storage.addKeyMetadata(createTestMetadata())

        const retrieved = storage.getKeyMetadata('key_test123')
        expect(retrieved?.createdAt).toBeInstanceOf(Date)
      })
    })

    describe('loadKeyMetadata', () => {
      it('should return all keys', () => {
        storage.addKeyMetadata(createTestMetadata({ id: 'key_1' }))
        storage.addKeyMetadata(createTestMetadata({ id: 'key_2' }))
        storage.addKeyMetadata(createTestMetadata({ id: 'key_3' }))

        const keys = storage.loadKeyMetadata()

        expect(keys).toHaveLength(3)
      })

      it('should return keys ordered by created_at DESC', () => {
        storage.addKeyMetadata(
          createTestMetadata({ id: 'key_old', createdAt: new Date('2024-01-01') })
        )
        storage.addKeyMetadata(
          createTestMetadata({ id: 'key_new', createdAt: new Date('2024-06-01') })
        )
        storage.addKeyMetadata(
          createTestMetadata({ id: 'key_mid', createdAt: new Date('2024-03-01') })
        )

        const keys = storage.loadKeyMetadata()

        expect(keys[0]?.id).toBe('key_new')
        expect(keys[1]?.id).toBe('key_mid')
        expect(keys[2]?.id).toBe('key_old')
      })

      it('should return empty array when no keys exist', () => {
        const keys = storage.loadKeyMetadata()
        expect(keys).toEqual([])
      })
    })

    describe('updateKeyMetadata', () => {
      /** A stored key with a grant on every field, so any change to it is visible. */
      const storedKey = (): ApiKeyMetadata =>
        createTestMetadata({ expiresAt: new Date('2024-12-31T23:59:59Z') })

      it('should rename a key and leave its grant unchanged', () => {
        storage.addKeyMetadata(storedKey())

        const updated = storage.updateKeyMetadata('key_test123', { name: 'Updated Name' })

        const expected = { ...storedKey(), name: 'Updated Name' }
        expect(updated).toEqual(expected)
        expect(storage.getKeyMetadata('key_test123')).toEqual(expected)
      })

      it('should return undefined for non-existent key', () => {
        const updated = storage.updateKeyMetadata('key_nonexistent', {
          name: 'Updated',
        })
        expect(updated).toBeUndefined()
      })

      it('should return the stored record unchanged for an empty update', () => {
        storage.addKeyMetadata(storedKey())

        expect(storage.updateKeyMetadata('key_test123', {})).toEqual(storedKey())
      })

      /**
       * A key's grant lives in its signed token, so the stored record must keep
       * describing that token. These are the fields a JavaScript caller, which
       * the type does not reach, might still try to change.
       */
      const refusedUpdates: [field: string, value: unknown][] = [
        ['permissions', ['calendar:*:*']],
        ['originalPermissions', ['calendar:*:*']],
        ['expiresAt', new Date('2099-01-01T00:00:00Z')],
        ['revoked', true],
        ['createdAt', new Date('2020-01-01T00:00:00Z')],
        ['keyPrefix', 'other...'],
        ['id', 'key_other'],
      ]

      it.each(refusedUpdates)(
        'should reject an update to %s and leave the stored record unchanged',
        (field, value) => {
          storage.addKeyMetadata(storedKey())
          const update = { name: 'Renamed', [field]: value } as unknown as KeyMetadataUpdate

          expect(() => storage.updateKeyMetadata('key_test123', update)).toThrow(
            new TypeError(
              `updateKeyMetadata can change only "name", not "${field}". ` +
                "A key's permissions and expiry are fixed by its token: to narrow a key, set its policy; " +
                'to change its grant, revoke it and issue a new one.'
            )
          )
          expect(storage.getKeyMetadata('key_test123')).toEqual(storedKey())
        }
      )

      it('should reject a refused field even when the key does not exist', () => {
        const update = { permissions: [] } as unknown as KeyMetadataUpdate

        expect(() => storage.updateKeyMetadata('key_nonexistent', update)).toThrow(TypeError)
      })

      it('should leave revocation to revokeKey', () => {
        storage.addKeyMetadata(storedKey())
        const update = { revoked: true } as unknown as KeyMetadataUpdate

        expect(() => storage.updateKeyMetadata('key_test123', update)).toThrow(TypeError)
        expect(storage.getKeyRecordStatus('key_test123')).toBe('active')
      })

      it('should reject a name that is not a string', () => {
        storage.addKeyMetadata(storedKey())
        const update = { name: 42 } as unknown as KeyMetadataUpdate

        expect(() => storage.updateKeyMetadata('key_test123', update)).toThrow(
          new TypeError('updateKeyMetadata expects "name" to be a string.')
        )
        expect(storage.getKeyMetadata('key_test123')).toEqual(storedKey())
      })

      it('should reject an update that is not an object', () => {
        storage.addKeyMetadata(storedKey())

        for (const update of [null, 'Renamed', ['name']]) {
          expect(() =>
            storage.updateKeyMetadata('key_test123', update as unknown as KeyMetadataUpdate)
          ).toThrow(new TypeError('updateKeyMetadata expects an object of fields to update.'))
        }
        expect(storage.getKeyMetadata('key_test123')).toEqual(storedKey())
      })
    })

    describe('deleteKeyMetadata', () => {
      it('should remove key and return true', () => {
        storage.addKeyMetadata(createTestMetadata())

        const deleted = storage.deleteKeyMetadata('key_test123')

        expect(deleted).toBe(true)
        const retrieved = storage.getKeyMetadata('key_test123')
        expect(retrieved).toBeUndefined()
      })

      it('should return false for non-existent key', () => {
        const deleted = storage.deleteKeyMetadata('key_nonexistent')
        expect(deleted).toBe(false)
      })
    })
  })

  describe('revocation', () => {
    const createTestMetadata = (id: string): ApiKeyMetadata => ({
      id,
      name: 'Test Key',
      permissions: ['calendar:events:list'],
      originalPermissions: ['calendar:events:list'],
      createdAt: new Date(),
      expiresAt: undefined,
      revoked: false,
      keyPrefix: 'macts_sk_...',
    })

    it('should revoke key and return true', () => {
      storage.addKeyMetadata(createTestMetadata('key_torevoke'))

      const result = storage.revokeKey('key_torevoke')

      expect(result).toBe(true)
      const retrieved = storage.getKeyMetadata('key_torevoke')
      expect(retrieved?.revoked).toBe(true)
    })

    it('should return false for non-existent key', () => {
      const result = storage.revokeKey('key_nonexistent')
      expect(result).toBe(false)
    })

    describe('getKeyRecordStatus', () => {
      it('should report a revoked key as revoked', () => {
        storage.addKeyMetadata(createTestMetadata('key_revoked'))
        storage.revokeKey('key_revoked')

        expect(storage.getKeyRecordStatus('key_revoked')).toBe('revoked')
      })

      it('should report an unrevoked stored key as active', () => {
        storage.addKeyMetadata(createTestMetadata('key_active'))

        expect(storage.getKeyRecordStatus('key_active')).toBe('active')
      })

      it('should report a key that was never stored as missing, not as active', () => {
        expect(storage.getKeyRecordStatus('key_nonexistent')).toBe('missing')
      })

      it('should report a deleted key as missing', () => {
        storage.addKeyMetadata(createTestMetadata('key_deleted'))
        storage.deleteKeyMetadata('key_deleted')

        expect(storage.getKeyRecordStatus('key_deleted')).toBe('missing')
      })
    })

    describe('isKeyRevoked (deprecated)', () => {
      it('is true only for a stored record marked revoked', () => {
        storage.addKeyMetadata(createTestMetadata('key_revoked'))
        storage.revokeKey('key_revoked')
        storage.addKeyMetadata(createTestMetadata('key_active'))

        // eslint-disable-next-line @typescript-eslint/no-deprecated -- the deprecated function is the subject of this test
        expect(storage.isKeyRevoked('key_revoked')).toBe(true)
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- the deprecated function is the subject of this test
        expect(storage.isKeyRevoked('key_active')).toBe(false)
        // No record is not "revoked"; validation refuses such keys separately.
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- the deprecated function is the subject of this test
        expect(storage.isKeyRevoked('key_nonexistent')).toBe(false)
      })
    })
  })

  describe('signing secret', () => {
    it('should return env var if set', async () => {
      process.env['MACTS_API_KEY_SECRET'] = 'env-secret-value'

      const secret = await storage.getSigningSecret()

      expect(secret).toBe('env-secret-value')
    })

    it('should create file if not exists', async () => {
      const secret = await storage.getSigningSecret()

      expect(secret).toBeDefined()
      expect(secret.length).toBeGreaterThan(0)

      const secretPath = path.join(tempDir, '.macts', 'secrets', 'api-key-secret')
      expect(fs.existsSync(secretPath)).toBe(true)
    })

    it('should read existing file', async () => {
      // Create secret manually
      const secretsDir = path.join(tempDir, '.macts', 'secrets')
      fs.mkdirSync(secretsDir, { recursive: true })
      fs.writeFileSync(path.join(secretsDir, 'api-key-secret'), 'existing-secret')

      const secret = await storage.getSigningSecret()

      expect(secret).toBe('existing-secret')
    })

    it('should create secrets directory with mode 0o700', async () => {
      await storage.getSigningSecret()

      const secretsDir = path.join(tempDir, '.macts', 'secrets')
      const stats = fs.statSync(secretsDir)
      expect(stats.mode & 0o777).toBe(0o700)
    })

    it('should create file with mode 0o600', async () => {
      await storage.getSigningSecret()

      const secretPath = path.join(tempDir, '.macts', 'secrets', 'api-key-secret')
      const stats = fs.statSync(secretPath)
      expect(stats.mode & 0o777).toBe(0o600)
    })

    it('should set custom signing secret', async () => {
      await storage.setSigningSecret('custom-secret')

      const secret = await storage.getSigningSecret()
      expect(secret).toBe('custom-secret')
    })
  })

  describe('key ID generation', () => {
    it('should return unique IDs with key_ prefix', () => {
      const id1 = storage.generateKeyId()
      const id2 = storage.generateKeyId()

      expect(id1).toMatch(/^key_/)
      expect(id2).toMatch(/^key_/)
      expect(id1).not.toBe(id2)
    })

    it('should generate base64url encoded IDs', () => {
      const id = storage.generateKeyId()
      const suffix = id.slice(4) // Remove 'key_' prefix

      // base64url should not contain + or /
      expect(suffix).not.toMatch(/[+/]/)
    })
  })

  describe('secret generation', () => {
    it('should generate 32-byte base64 string', () => {
      const secret = storage.generateSecret()

      // 32 bytes = 44 base64 characters (with padding)
      expect(secret.length).toBe(44)

      // Should be valid base64
      const decoded = Buffer.from(secret, 'base64')
      expect(decoded.length).toBe(32)
    })
  })

  describe('database cleanup', () => {
    it('should close database connection', () => {
      // Access database
      storage.loadKeyMetadata()

      // Close should not throw
      expect(() => {
        storage.closeKeyStore()
      }).not.toThrow()

      // Can re-open by accessing again
      const keys = storage.loadKeyMetadata()
      expect(keys).toEqual([])
    })
  })

  describe('legacy migration', () => {
    it('regression: revocation imports a JSON-only key store before using the narrow status path', () => {
      const mactsDir = path.join(tempDir, '.macts')
      fs.mkdirSync(mactsDir, { recursive: true })
      const databasePath = path.join(mactsDir, 'api-keys.db')
      const legacyPath = path.join(mactsDir, 'api-keys.json')
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({
          keys: [
            {
              id: 'key_json_emergency',
              name: 'JSON emergency revoke',
              permissions: ['calendar:events:list'],
              originalPermissions: ['calendar:events:list'],
              createdAt: '2024-01-15T10:00:00.000Z',
              expiresAt: null,
              revoked: false,
              keyPrefix: 'macts_sk_json',
            },
          ],
        })
      )
      expect(fs.existsSync(databasePath)).toBe(false)

      expect(storage.getKeyRecordStatus('key_json_emergency')).toBe('active')
      expect(storage.revokeKey('key_json_emergency')).toBe(true)
      expect(storage.getKeyRecordStatus('key_json_emergency')).toBe('revoked')
      expect(fs.existsSync(databasePath)).toBe(true)
      expect(fs.existsSync(legacyPath)).toBe(false)
    })

    it('should migrate keys from legacy JSON file', () => {
      // Create legacy JSON file
      const mactsDir = path.join(tempDir, '.macts')
      fs.mkdirSync(mactsDir, { recursive: true })

      const legacyData = {
        keys: [
          {
            id: 'key_legacy1',
            name: 'Legacy Key 1',
            permissions: ['perm1'],
            originalPermissions: ['perm1'],
            createdAt: '2024-01-15T10:00:00.000Z',
            expiresAt: null,
            revoked: false,
            keyPrefix: 'macts_sk_...',
          },
          {
            id: 'key_legacy2',
            name: 'Legacy Key 2',
            permissions: ['perm2'],
            originalPermissions: ['perm2'],
            createdAt: '2024-02-15T10:00:00.000Z',
            expiresAt: '2024-12-31T23:59:59.000Z',
            revoked: true,
            keyPrefix: 'macts_sk_...',
          },
        ],
      }
      fs.writeFileSync(path.join(mactsDir, 'api-keys.json'), JSON.stringify(legacyData))

      // Access database triggers migration
      const keys = storage.loadKeyMetadata()

      expect(keys).toHaveLength(2)
      expect(keys.find((k) => k.id === 'key_legacy1')).toBeDefined()
      expect(keys.find((k) => k.id === 'key_legacy2')?.revoked).toBe(true)
    })

    it('should remove legacy file after successful migration', () => {
      const mactsDir = path.join(tempDir, '.macts')
      fs.mkdirSync(mactsDir, { recursive: true })

      const legacyPath = path.join(mactsDir, 'api-keys.json')
      fs.writeFileSync(legacyPath, JSON.stringify({ keys: [] }))

      storage.loadKeyMetadata()

      expect(fs.existsSync(legacyPath)).toBe(false)
    })

    it('should skip migration if database already has data', async () => {
      // First, add some data
      storage.addKeyMetadata({
        id: 'key_existing',
        name: 'Existing Key',
        permissions: ['perm1'],
        originalPermissions: ['perm1'],
        createdAt: new Date(),
        expiresAt: undefined,
        revoked: false,
        keyPrefix: 'macts_sk_...',
      })

      // Close and recreate with legacy file
      storage.closeKeyStore()

      const mactsDir = path.join(tempDir, '.macts')
      const legacyData = {
        keys: [
          {
            id: 'key_legacy',
            name: 'Legacy Key',
            permissions: ['perm2'],
            originalPermissions: ['perm2'],
            createdAt: '2024-01-15T10:00:00.000Z',
            expiresAt: null,
            revoked: false,
            keyPrefix: 'macts_sk_...',
          },
        ],
      }
      const legacyPath = path.join(mactsDir, 'api-keys.json')
      fs.writeFileSync(legacyPath, JSON.stringify(legacyData))

      // Re-import module to trigger migration
      vi.resetModules()
      storage = await import('./storage.js')

      const keys = storage.loadKeyMetadata()

      // Should only have the existing key, not the legacy one
      expect(keys).toHaveLength(1)
      expect(keys[0]?.id).toBe('key_existing')

      // Legacy file should be removed
      expect(fs.existsSync(legacyPath)).toBe(false)
    })
  })

  describe('per-key governance policy', () => {
    /** Build a single-app policy pinning `calendar` to `disposition`. */
    const policyFor = (disposition: PolicyDisposition): GovernancePolicy => ({
      version: '1',
      defaultDisposition: 'forbidden',
      apps: [
        {
          app: 'calendar',
          disposition,
          operations: [],
          restrictions: { pathsAllow: [], pathsDeny: [], urlsAllow: [], urlsDeny: [] },
          tags: [],
        },
      ],
      tags: [],
    })

    const createTestMetadata = (id: string): ApiKeyMetadata => ({
      id,
      name: 'Test Key',
      permissions: ['calendar:events:create'],
      originalPermissions: ['calendar:events:create'],
      createdAt: new Date('2024-01-15T10:00:00Z'),
      expiresAt: undefined,
      revoked: false,
      keyPrefix: 'macts_sk_abcd1234',
    })

    it('should return undefined for a key with no policy', () => {
      expect(storage.getKeyPolicy('key_without_policy')).toBeUndefined()
    })

    it('should round-trip a stored policy', () => {
      storage.setKeyPolicy('key_a', policyFor('confirm-first'))

      expect(storage.getKeyPolicy('key_a')).toEqual(policyFor('confirm-first'))
    })

    it('should keep policies distinct per key', () => {
      storage.setKeyPolicy('key_a', policyFor('forbidden'))
      storage.setKeyPolicy('key_b', policyFor('allowed'))

      expect(storage.getKeyPolicy('key_a')?.apps[0]?.disposition).toBe('forbidden')
      expect(storage.getKeyPolicy('key_b')?.apps[0]?.disposition).toBe('allowed')
    })

    it('should replace an existing policy for the same key', () => {
      storage.setKeyPolicy('key_a', policyFor('allowed'))
      storage.setKeyPolicy('key_a', policyFor('forbidden'))

      expect(storage.getKeyPolicy('key_a')?.apps[0]?.disposition).toBe('forbidden')
      expect(storage.listKeyPolicyIds()).toEqual(['key_a'])
    })

    it('should encrypt the policy document at rest', () => {
      storage.setKeyPolicy('key_a', policyFor('confirm-first'))
      storage.closeKeyStore()

      // Read the raw column: the policy must not be readable from the file.
      const raw = fs.readFileSync(path.join(tempDir, '.macts', 'api-keys.db'), 'utf-8')
      expect(raw).not.toContain('confirm-first')
    })

    it('should reject an invalid policy document at write time', () => {
      const invalid = { version: '1', defaultDisposition: 'sometimes' } as unknown

      expect(() => {
        storage.setKeyPolicy('key_a', invalid as GovernancePolicy)
      }).toThrow(storage.KeyPolicyError)
      expect(storage.getKeyPolicy('key_a')).toBeUndefined()
    })

    it('should throw rather than silently drop an unreadable stored policy', () => {
      storage.setKeyPolicy('key_a', policyFor('forbidden'))

      // Corrupt the stored blob behind the store's back. Reporting "no policy"
      // here would widen the key back to the host policy alone.
      const db = new DatabaseSync(path.join(tempDir, '.macts', 'api-keys.db'))
      db.prepare('UPDATE api_key_policies SET policy = ? WHERE key_id = ?').run('garbage', 'key_a')
      db.close()

      expect(() => storage.getKeyPolicy('key_a')).toThrow(storage.KeyPolicyError)
    })

    it('should delete a policy without touching the key', () => {
      storage.addKeyMetadata(createTestMetadata('key_a'))
      storage.setKeyPolicy('key_a', policyFor('forbidden'))

      expect(storage.deleteKeyPolicy('key_a')).toBe(true)
      expect(storage.getKeyPolicy('key_a')).toBeUndefined()
      expect(storage.getKeyMetadata('key_a')).toBeDefined()
    })

    it('should report false when deleting a policy that does not exist', () => {
      expect(storage.deleteKeyPolicy('key_missing')).toBe(false)
    })

    it('should delete a key’s policy along with the key', () => {
      storage.addKeyMetadata(createTestMetadata('key_a'))
      storage.setKeyPolicy('key_a', policyFor('forbidden'))

      expect(storage.deleteKeyMetadata('key_a')).toBe(true)
      expect(storage.getKeyPolicy('key_a')).toBeUndefined()
      expect(storage.listKeyPolicyIds()).toEqual([])
    })

    describe('removing a key', () => {
      it('should not let a re-issued key id inherit the old key’s policy', () => {
        storage.addKeyMetadata(createTestMetadata('key_reused'))
        storage.setKeyPolicy('key_reused', policyFor('forbidden'))

        // The key is removed, then the same id is issued again later.
        storage.deleteKeyMetadata('key_reused')
        storage.addKeyMetadata(createTestMetadata('key_reused'))

        expect(storage.getKeyPolicy('key_reused')).toBeUndefined()
      })

      it('should leave other keys’ policies alone on a targeted delete', () => {
        storage.addKeyMetadata(createTestMetadata('key_a'))
        storage.addKeyMetadata(createTestMetadata('key_b'))
        storage.setKeyPolicy('key_a', policyFor('forbidden'))
        storage.setKeyPolicy('key_b', policyFor('confirm-first'))

        storage.deleteKeyMetadata('key_a')

        expect(storage.getKeyPolicy('key_a')).toBeUndefined()
        expect(storage.getKeyPolicy('key_b')?.apps[0]?.disposition).toBe('confirm-first')
        expect(storage.listKeyPolicyIds()).toEqual(['key_b'])
      })
    })

    it('should list the keys that carry a policy, most recently updated first', () => {
      storage.setKeyPolicy('key_old', policyFor('allowed'), new Date('2024-01-15T10:00:00Z'))
      storage.setKeyPolicy('key_new', policyFor('forbidden'), new Date('2024-02-15T10:00:00Z'))

      expect(storage.listKeyPolicyIds()).toEqual(['key_new', 'key_old'])
    })

    it('should add the policy table to a database created before per-key policies', () => {
      // Simulate an older database: the key table exists, the policy table does not.
      storage.addKeyMetadata(createTestMetadata('key_a'))
      storage.closeKeyStore()

      const dbPath = path.join(tempDir, '.macts', 'api-keys.db')
      const db = new DatabaseSync(dbPath)
      db.exec('DROP TABLE api_key_policies')
      db.close()

      // Reopening creates it again, and existing keys are untouched.
      expect(storage.getKeyPolicy('key_a')).toBeUndefined()
      expect(storage.getKeyMetadata('key_a')).toBeDefined()
      storage.setKeyPolicy('key_a', policyFor('forbidden'))
      expect(storage.getKeyPolicy('key_a')?.apps[0]?.disposition).toBe('forbidden')
    })
  })
})
