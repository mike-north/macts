/** Issuance and signing-secret replacement share one cross-process writer lock. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PROCESS_UAT_TIMEOUT_MS, runTestChild } from '../child-process-test-helper.js'
import { loadSqlite } from '../storage/sqlite.js'

const entry = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/index.js')
).href
async function waitFor(file: string): Promise<void> {
  for (let attempt = 0; attempt < 3000; attempt += 1) {
    if (existsSync(file)) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for ${file}`)
}

let work: string
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'macts-issuance-rotation-'))
})
afterEach(() => {
  rmSync(work, { recursive: true, force: true })
})

it(
  'regression: concurrent rotation waits for the issuance lock and the returned token validates',
  async () => {
    const home = join(work, 'home')
    const secrets = join(home, 'secrets')
    mkdirSync(secrets, { recursive: true })
    writeFileSync(join(secrets, 'api-key-secret'), 'old-signing-secret', { mode: 0o600 })
    const script = join(work, 'child.mjs')
    writeFileSync(
      script,
      `
import fs, { existsSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
const [dir, role] = process.argv.slice(2)
const wait = file => { while (!existsSync(file)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2) }
if (role === 'issue') {
  const readFileSync = fs.readFileSync
  const openSync = fs.openSync
  const secretFds = new Set()
  const isSecret = file => String(file).endsWith('/api-key-secret')
  fs.openSync = (file, ...args) => {
    const fd = openSync(file, ...args)
    if (isSecret(file)) secretFds.add(fd)
    return fd
  }
  let paused = false
  let secretReads = 0
  fs.readFileSync = (file, ...args) => {
    const value = readFileSync(file, ...args)
    if (isSecret(file) || secretFds.has(file)) secretReads += 1
    if (!paused && secretReads >= 2) {
      paused = true
      writeFileSync(dir + '/issuance-read-secret', '')
      wait(dir + '/release-issuance')
    }
    return value
  }
  syncBuiltinESMExports()
}
if (role === 'rotate') {
  let paused = false
  const pauseBeforePublication = () => {
    if (paused) return
    paused = true
    writeFileSync(dir + '/rotation-lock-acquired', '')
    wait(dir + '/release-rotation')
  }
  const renameSync = fs.renameSync
  fs.renameSync = (...args) => { pauseBeforePublication(); return renameSync(...args) }
  const rename = fsp.rename
  fsp.rename = async (...args) => { pauseBeforePublication(); return rename(...args) }
  syncBuiltinESMExports()
}
const m = await import(${JSON.stringify(entry)})
if (role === 'setup') { m.loadKeyMetadata(); m.closeKeyStore() }
if (role === 'rotate') {
  writeFileSync(dir + '/rotation-started', '')
  await m.setSigningSecret('new-signing-secret')
  writeFileSync(dir + '/rotation-done', '')
}
if (role === 'issue') {
  m.loadKeyMetadata()
  const created = await m.createApiKey({ name: 'concurrent', permissions: ['calendar:events:list'] })
  writeFileSync(dir + '/issuance-result', JSON.stringify({ token: created.token, validBeforeRotation: (await m.validateApiKey(created.token)).valid }))
}
if (role === 'verify') {
  writeFileSync(dir + '/verification-result', String((await m.validateApiKey(process.argv[4])).valid))
}
`
    )
    const child = (role: string, token?: string) =>
      runTestChild(`issuance rotation ${role}`, [script, work, role, token ?? ''], {
        env: { MACTS_HOME: home },
      })

    await child('setup')
    const issuance = child('issue')
    let rotation: ReturnType<typeof child> | undefined
    try {
      await waitFor(join(work, 'issuance-read-secret'))
      const probe = new (loadSqlite().DatabaseSync)(join(home, 'api-keys.db'))
      try {
        probe.exec('PRAGMA busy_timeout = 0')
        expect(() => {
          probe.exec('BEGIN IMMEDIATE')
        }).toThrow(/busy|locked/i)
      } finally {
        probe.close()
      }

      rotation = child('rotate')
      await waitFor(join(work, 'rotation-started'))
      expect(existsSync(join(work, 'rotation-lock-acquired'))).toBe(false)

      writeFileSync(join(work, 'release-issuance'), '')
      await waitFor(join(work, 'rotation-lock-acquired'))
      await waitFor(join(work, 'issuance-result'))
      await issuance
      const issued = JSON.parse(readFileSync(join(work, 'issuance-result'), 'utf8')) as {
        token: string
        validBeforeRotation: boolean
      }
      expect(issued.validBeforeRotation).toBe(true)

      writeFileSync(join(work, 'release-rotation'), '')
      await rotation
      await child('verify', issued.token)
      const validAfterRotation = readFileSync(join(work, 'verification-result'), 'utf8')
      expect(validAfterRotation).toBe('false')
    } finally {
      writeFileSync(join(work, 'release-issuance'), '')
      writeFileSync(join(work, 'release-rotation'), '')
      await Promise.allSettled(rotation === undefined ? [issuance] : [issuance, rotation])
    }
  },
  PROCESS_UAT_TIMEOUT_MS
)
