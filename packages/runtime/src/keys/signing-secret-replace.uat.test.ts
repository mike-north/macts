/** Separate processes observe complete secrets and pick up rotations. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  PROCESS_UAT_TIMEOUT_MS,
  rejectOnTestChildFailure,
  runTestChild,
  runTestChildGroup,
} from '../child-process-test-helper.js'

const entry = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/index.js')
).href
const oldSecret = 'old-test-signing-secret'
const newSecret = 'new-test-signing-secret-with-more-bytes'
const hash = (s: string): string => createHash('sha256').update(s).digest('hex')

/** Run the built package in a separate process with the same guarded environment. */
function child(script: string, dir: string, role: string): Promise<string> {
  return runTestChild(`replacement ${role}`, [script, dir, role], {
    env: { MACTS_HOME: join(dir, 'home') },
  }).then((result) => result.stdout)
}

/** Wait for a child to reach a named synchronization point. */
async function waitFor(file: string): Promise<void> {
  for (let i = 0; i < 3000; i++) {
    if (existsSync(file)) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for child')
}

describe('signing secret replacement across processes', () => {
  let work: string
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'macts-replace-'))
  })
  afterEach(() => {
    rmSync(work, { recursive: true, force: true })
  })

  it(
    'keeps both reader paths on complete secrets during a paused write',
    async () => {
      const home = join(work, 'home', 'secrets')
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'api-key-secret'), oldSecret)
      const script = join(work, 'child.mjs')
      writeFileSync(
        script,
        `
import fs from 'node:fs/promises'
import { existsSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
const [dir, role] = process.argv.slice(2)
const pause = async () => { writeFileSync(dir + '/paused', ''); while (!existsSync(dir + '/go')) await new Promise(r => setTimeout(r, 2)) }
if (role === 'replace') {
  const write = fs.writeFile
  fs.writeFile = async (file, data, options) => { await write(file, data.slice(0, 4), options); await pause(); await write(file, data, options) }
  const open = fs.open
  fs.open = async (...args) => { const h = await open(...args); h.writeFile = async data => { await h.write(data.slice(0, 4)); await pause(); await h.write(data.slice(4)) }; return h }
  syncBuiltinESMExports()
}
const m = await import(${JSON.stringify(entry)})
if (role === 'replace') await m.setSigningSecret(${JSON.stringify(newSecret)})
else if (role === 'async') process.stdout.write(createHash('sha256').update(await m.getSigningSecret()).digest('hex'))
`
      )
      const replacing = child(script, work, 'replace')
      const replacementFailure = rejectOnTestChildFailure([replacing])
      let readers: Promise<string>[] = []
      let failure: unknown
      try {
        await Promise.race([waitFor(join(work, 'paused')), replacementFailure])
        readers = [child(script, work, 'async')]
        const results = await Promise.race([
          runTestChildGroup(readers),
          rejectOnTestChildFailure([replacing, ...readers]),
        ])
        expect(results).toEqual([hash(oldSecret)])
      } catch (error) {
        failure = error
      } finally {
        writeFileSync(join(work, 'go'), '')
        try {
          await runTestChildGroup([replacing, ...readers])
        } catch (error) {
          if (failure === undefined) failure = error
        }
      }
      if (failure instanceof Error) throw failure
      if (failure !== undefined) throw new Error('Child operation failed', { cause: failure })
      const results = await runTestChildGroup([child(script, work, 'async')])
      expect(results).toEqual([hash(newSecret)])
      expect(statSync(join(home, 'api-key-secret')).mode & 0o777).toBe(0o600)
    },
    PROCESS_UAT_TIMEOUT_MS
  )

  it(
    'refreshes a running process on its next async signing-secret operation',
    async () => {
      const home = join(work, 'home', 'secrets')
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'api-key-secret'), oldSecret)
      const script = join(work, 'rotation.mjs')
      writeFileSync(
        script,
        `
import { existsSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import * as m from ${JSON.stringify(entry)}
const [dir, role] = process.argv.slice(2)
if (role === 'replace') await m.setSigningSecret(${JSON.stringify(newSecret)})
else {
  await m.getSigningSecret()
  writeFileSync(dir + '/ready', '')
  while (!existsSync(dir + '/go')) await new Promise(r => setTimeout(r, 2))
  process.stdout.write(createHash('sha256').update(await m.getSigningSecret()).digest('hex'))
}
`
      )
      const reader = child(script, work, 'async')
      const readerFailure = rejectOnTestChildFailure([reader])
      let replacing: Promise<string> | undefined
      let failure: unknown
      try {
        await Promise.race([waitFor(join(work, 'ready')), readerFailure])
        replacing = child(script, work, 'replace')
        await Promise.race([replacing, rejectOnTestChildFailure([reader, replacing])])
      } catch (error) {
        failure = error
      } finally {
        writeFileSync(join(work, 'go'), '')
        try {
          await runTestChildGroup(replacing ? [reader, replacing] : [reader])
        } catch (error) {
          if (failure === undefined) failure = error
        }
      }
      if (failure instanceof Error) throw failure
      if (failure !== undefined) throw new Error('Child operation failed', { cause: failure })
      expect(await reader).toBe(hash(newSecret))
    },
    PROCESS_UAT_TIMEOUT_MS
  )
})
