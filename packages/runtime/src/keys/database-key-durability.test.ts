/** The database key's directory entry is durable before SQLite depends on it. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const directorySyncs = vi.hoisted(() => new Set<string>())

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  const directoryDescriptors = new Map<number, string>()
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args)
      const target = String(args[0])
      if (actual.statSync(target).isDirectory()) directoryDescriptors.set(fd, target)
      return fd
    },
    fsyncSync: (fd: number) => {
      actual.fsyncSync(fd)
      const directory = directoryDescriptors.get(fd)
      if (directory !== undefined) directorySyncs.add(directory)
    },
    closeSync: (fd: number) => {
      directoryDescriptors.delete(fd)
      actual.closeSync(fd)
    },
  }
})

let home: string
let previousHome: string | undefined
let storage: typeof import('./storage.js')

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'macts-database-durability-'))
  previousHome = process.env['MACTS_HOME']
  process.env['MACTS_HOME'] = home
  delete process.env['MACTS_API_KEY_SECRET']
  directorySyncs.clear()
  vi.resetModules()
  storage = await import('./storage.js')
})

afterEach(() => {
  storage.closeKeyStore()
  if (previousHome === undefined) delete process.env['MACTS_HOME']
  else process.env['MACTS_HOME'] = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

it('regression: syncs the database-key directory entry before initialization commits', () => {
  storage.loadKeyMetadata()

  expect(directorySyncs).toContain(path.join(home, 'secrets'))
  expect(directorySyncs).toContain(home)
})
