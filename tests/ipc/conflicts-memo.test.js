import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// The real conflict scan (the PAK parser, not a stub reader) keeps its last
// answer under the list of paks it read (folder, path, mtime, size). Nothing
// changed on disk → a copy of that answer, without walking every resource of
// every pak again. Any change → a full scan. A scan that skipped an unreadable
// pak is not kept, so the next one tries that pak again.

const idx = vi.hoisted(() => ({ reads: [], fail: new Set() }))
vi.mock('../../src/main/services/pak-parser', async () => {
  const fsx = await import('fs')
  return {
    readPakIndex: (filePath) => {
      const name = filePath.split(/[\\/]/).pop()
      idx.reads.push(name)
      if (idx.fail.has(name)) throw new Error('EBUSY: resource busy or locked')
      return JSON.parse(fsx.readFileSync(filePath, 'utf8'))
    },
  }
})
const keyCalls = vi.hoisted(() => ({ n: 0 }))
vi.mock('../../src/main/ipc/mods-order', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, pakLoadKey: (...args) => { keyCalls.n++; return actual.pakLoadKey(...args) } }
})
vi.mock('../../src/main/services/logger', () => ({ default: { info: () => {}, warn: () => {}, error: () => {} } }))

const { findConflicts, resetConflictScanMemo } = await import('../../src/main/ipc/conflicts')

let root, tilde
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-conflict-memo-'))
  tilde = path.join(root, '~mods')
  fs.mkdirSync(tilde)
  idx.reads = []
  idx.fail = new Set()
  keyCalls.n = 0
  resetConflictScanMemo()
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

// A stand-in pak: its "index" is a JSON list of resource paths.
const pak = (name, resources) => fs.writeFileSync(path.join(tilde, name), JSON.stringify(resources))
const scan = () => findConflicts([{ dir: tilde, rel: '~mods' }])

describe('the real conflict scan keeps its last answer', () => {
  it('a rescan with nothing changed returns the same answer without recomputing it', () => {
    pak('A_P.pak', ['x.uasset', 'y.uasset'])
    pak('B_P.pak', ['x.uasset'])
    const first = scan()
    expect(first).toEqual([{ resource: 'x.uasset', mods: ['A_P.pak', 'B_P.pak'], dirs: ['~mods', '~mods'], winner: 'B_P.pak', canWin: ['A_P.pak'] }])
    const computed = keyCalls.n
    expect(computed).toBeGreaterThan(0)

    const second = scan()
    expect(second).toEqual(first)
    expect(keyCalls.n).toBe(computed) // no load-order work: the kept answer
  })

  it('hands out copies: changing one answer does not change the next', () => {
    pak('A_P.pak', ['x.uasset'])
    pak('B_P.pak', ['x.uasset'])
    const first = scan()
    first[0].mods.push('Ghost.pak')
    first.push({ resource: 'z', mods: [] })
    expect(scan()).toEqual([{ resource: 'x.uasset', mods: ['A_P.pak', 'B_P.pak'], dirs: ['~mods', '~mods'], winner: 'B_P.pak', canWin: ['A_P.pak'] }])
  })

  it('a pak added, changed or switched off gives a fresh answer', () => {
    pak('A_P.pak', ['x.uasset'])
    pak('B_P.pak', ['y.uasset'])
    expect(scan()).toEqual([])

    pak('C_P.pak', ['y.uasset'])
    expect(scan().map(c => c.resource)).toEqual(['y.uasset'])

    pak('A_P.pak', ['x.uasset', 'y.uasset', 'extra.uasset']) // rebuilt: new size
    expect(scan()[0].mods).toEqual(['A_P.pak', 'B_P.pak', 'C_P.pak'])

    fs.renameSync(path.join(tilde, 'C_P.pak'), path.join(tilde, 'C_P.pak.disabled'))
    expect(scan()[0].mods).toEqual(['A_P.pak', 'B_P.pak'])
  })

  it('a pak that could not be read is tried again on the next scan', () => {
    pak('A_P.pak', ['x.uasset'])
    pak('B_P.pak', ['x.uasset'])
    idx.fail.add('B_P.pak')
    expect(scan()).toEqual([])

    idx.fail.clear() // the lock is gone; nothing changed on disk
    expect(scan().map(c => c.mods)).toEqual([['A_P.pak', 'B_P.pak']])
  })

  it('the plain and the located forms are kept apart', () => {
    pak('A_P.pak', ['x.uasset'])
    pak('B_P.pak', ['x.uasset'])
    expect(findConflicts([tilde])).toEqual([{ resource: 'x.uasset', mods: ['A_P.pak', 'B_P.pak'] }])
    expect(scan()[0]).toHaveProperty('winner', 'B_P.pak')
    expect(findConflicts([tilde])).toEqual([{ resource: 'x.uasset', mods: ['A_P.pak', 'B_P.pak'] }])
  })
})
