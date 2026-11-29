/** Issuance and signing-secret replacement share one cross-process writer lock. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadSqlite } from '../storage/sqlite.js'
import { PROCESS_UAT_TIMEOUT_MS, runTestChild } from '../child-process-test-helper.js'

const entry = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/index.js')
).href
const { DatabaseSync } = loadSqlite()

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
import { writeFileSync } from 'node:fs'
import * as m from ${JSON.stringify(entry)}
const [dir, role] = process.argv.slice(2)
if (role === 'setup') { m.loadKeyMetadata(); m.closeKeyStore() }
if (role === 'rotate') {
  writeFileSync(dir + '/rotation-started', '')
  await m.setSigningSecret('new-signing-secret')
  writeFileSync(dir + '/rotation-done', '')
}
if (role === 'issue') {
  const created = await m.createApiKey({ name: 'concurrent', permissions: ['calendar:events:list'] })
  process.stdout.write(created.token)
}
if (role === 'verify') {
  process.stdout.write(String((await m.validateApiKey(process.argv[4])).valid))
}
`
    )
    const child = (role: string, token?: string) =>
      runTestChild(`issuance rotation ${role}`, [script, work, role, token ?? ''], {
        env: { MACTS_HOME: home },
      })

    await child('setup')
    const database = new DatabaseSync(join(home, 'api-keys.db'))
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE')
    const rotation = child('rotate')
    await waitFor(join(work, 'rotation-started'))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(existsSync(join(work, 'rotation-done'))).toBe(false)
    const issuance = child('issue')
    await new Promise((resolve) => setTimeout(resolve, 100))
    database.exec('COMMIT')
    database.close()

    await rotation
    const { stdout: token } = await issuance
    const { stdout: valid } = await child('verify', token)
    expect(valid).toBe('true')
  },
  PROCESS_UAT_TIMEOUT_MS
)
