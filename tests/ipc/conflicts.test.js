import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { findConflicts, createPakIndexCache, MAX_PAK_CACHE } from '../../src/main/ipc/conflicts'

// findConflicts walks one or more paks directories, calls a PAK index reader
// per file, and reports any resource path that ≥2 mods both ship. The unit
// test stubs the index reader so we don't need real PAK binaries — we only
// validate the collision-detection / engine-pack-skipping logic.

let tempDir
beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-conflicts-test-'))
})
afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function makePak(name, dir = tempDir) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), 'fake-pak-bytes')
}

// Build a stub readIndex that maps filename → resource list.
function stubReader(map) {
  return (filePath) => map[path.basename(filePath)] || []
}

describe('findConflicts', () => {
  it('returns [] when no PAK files exist', () => {
    expect(findConflicts([tempDir], stubReader({}))).toEqual([])
  })

  it('returns [] when each resource appears in only one mod', () => {
    makePak('A.pak'); makePak('B.pak')
    const reader = stubReader({
      'A.pak': ['Game/Content/A.uasset'],
      'B.pak': ['Game/Content/B.uasset'],
    })
    expect(findConflicts([tempDir], reader)).toEqual([])
  })

  it('flags a resource shared by two PAK files', () => {
    makePak('A.pak'); makePak('B.pak')
    const reader = stubReader({
      'A.pak': ['Game/Content/Shared.uasset'],
      'B.pak': ['Game/Content/Shared.uasset'],
    })
    const out = findConflicts([tempDir], reader)
    expect(out).toEqual([{ resource: 'Game/Content/Shared.uasset', mods: ['A.pak', 'B.pak'] }])
  })

  it('reports multiple conflicts independently', () => {
    makePak('A.pak'); makePak('B.pak'); makePak('C.pak')
    const reader = stubReader({
      'A.pak': ['x.uasset', 'y.uasset'],
      'B.pak': ['x.uasset', 'z.uasset'],
      'C.pak': ['y.uasset'],
    })
    const out = findConflicts([tempDir], reader).sort((a, b) => a.resource.localeCompare(b.resource))
    expect(out).toEqual([
      { resource: 'x.uasset', mods: ['A.pak', 'B.pak'] },
      { resource: 'y.uasset', mods: ['A.pak', 'C.pak'] },
    ])
  })

  it('lists conflicts in the order their resource was first met', () => {
    makePak('A.pak'); makePak('B.pak'); makePak('C.pak')
    const reader = stubReader({
      'A.pak': ['x.uasset', 'y.uasset'],
      'B.pak': ['y.uasset'],
      'C.pak': ['x.uasset'],
    })
    expect(findConflicts([tempDir], reader)).toEqual([
      { resource: 'x.uasset', mods: ['A.pak', 'C.pak'] },
      { resource: 'y.uasset', mods: ['A.pak', 'B.pak'] },
    ])
  })

  it('a pak that lists one resource twice owns it twice, as before', () => {
    makePak('A.pak')
    const reader = stubReader({ 'A.pak': ['x.uasset', 'x.uasset'] })
    expect(findConflicts([tempDir], reader)).toEqual([{ resource: 'x.uasset', mods: ['A.pak', 'A.pak'] }])
  })

  it('skips engine pakchunk* files', () => {
    makePak('pakchunk0-WindowsNoEditor.pak')
    makePak('MyMod.pak')
    const reader = stubReader({
      'pakchunk0-WindowsNoEditor.pak': ['Game/Content/Shared.uasset'],
      'MyMod.pak': ['Game/Content/Shared.uasset'],
    })
    expect(findConflicts([tempDir], reader)).toEqual([])
  })

  it('skips engine global* files (case-insensitive)', () => {
    makePak('global.pak')
    makePak('Global.pak') // already covered by lowercase compare
    makePak('Mod.pak')
    const reader = stubReader({
      'global.pak': ['x.uasset'],
      'Global.pak': ['x.uasset'],
      'Mod.pak': ['x.uasset'],
    })
    // Only Mod.pak counts; engine packs are skipped → no collision
    expect(findConflicts([tempDir], reader)).toEqual([])
  })

  it('skips .pak.disabled files (no .pak suffix to match)', () => {
    makePak('A.pak.disabled')
    makePak('B.pak')
    const reader = stubReader({
      'A.pak.disabled': ['Shared.uasset'],
      'B.pak': ['Shared.uasset'],
    })
    expect(findConflicts([tempDir], reader)).toEqual([])
  })

  it('searches across multiple paks directories', () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-conflicts-test2-'))
    try {
      makePak('A.pak', tempDir)
      makePak('B.pak', dir2)
      const reader = stubReader({
        'A.pak': ['x.uasset'],
        'B.pak': ['x.uasset'],
      })
      const out = findConflicts([tempDir, dir2], reader)
      expect(out).toEqual([{ resource: 'x.uasset', mods: ['A.pak', 'B.pak'] }])
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true })
    }
  })

  it('skips a paks directory that does not exist (defensive)', () => {
    makePak('A.pak')
    const reader = stubReader({ 'A.pak': ['x.uasset'] })
    const ghost = path.join(tempDir, 'no-such-dir')
    expect(findConflicts([ghost, tempDir], reader)).toEqual([])
  })
})

// With each folder's place under Content/Paks known, a conflict carries the
// game's real verdict: the folder decides before the filename (~mods sorts
// after Paks/mods/), and a rename can only help a pak with no rival in a
// later folder.
describe('findConflicts — mount order across folders', () => {
  it('names the pak the game loads and who a rename can still make win', () => {
    const tilde = path.join(tempDir, '~mods')
    const mods = path.join(tempDir, 'mods')
    makePak('Alpha_P.pak', tilde)
    makePak('Beta_P.pak', tilde)
    makePak('Zeta_P.pak', mods)
    const reader = stubReader({
      'Alpha_P.pak': ['x.uasset'],
      'Beta_P.pak': ['x.uasset'],
      'Zeta_P.pak': ['x.uasset'],
    })
    const out = findConflicts([{ dir: tilde, rel: '~mods' }, { dir: tempDir, rel: '' }, { dir: mods, rel: 'mods' }], reader)
    expect(out).toEqual([{
      resource: 'x.uasset',
      mods: ['Alpha_P.pak', 'Beta_P.pak', 'Zeta_P.pak'],
      dirs: ['~mods', '~mods', 'mods'],
      // Zeta sorts last by name, but ~mods loads after Paks/mods/.
      winner: 'Beta_P.pak',
      canWin: ['Alpha_P.pak'],
    }])
  })

  it('a single-folder group matches the plain alphabetical verdict', () => {
    const tilde = path.join(tempDir, '~mods')
    makePak('A.pak', tilde)
    makePak('B.pak', tilde)
    const reader = stubReader({ 'A.pak': ['x.uasset'], 'B.pak': ['x.uasset'] })
    expect(findConflicts([{ dir: tilde, rel: '~mods' }], reader)).toEqual([
      { resource: 'x.uasset', mods: ['A.pak', 'B.pak'], dirs: ['~mods', '~mods'], winner: 'B.pak', canWin: ['A.pak'] },
    ])
  })
})

describe('createPakIndexCache (bounded PAK index cache)', () => {
  // A reader that records every path it's asked to parse, so tests assert cache
  // hits (no new call) vs misses (a new call) without needing real PAK binaries.
  function countingReader() {
    const calls = []
    const read = (filePath) => { calls.push(filePath); return [`${filePath}/res.uasset`] }
    read.calls = calls
    return read
  }

  it('returns the cached list on a repeat read with the same path+mtime+size', () => {
    const read = countingReader()
    const cache = createPakIndexCache(read)
    const stat = { mtimeMs: 100, size: 10 }
    const first = cache('A.pak', stat)
    const second = cache('A.pak', stat)
    expect(read.calls).toEqual(['A.pak']) // parsed once; the second read was a hit
    expect(second).toBe(first)            // same array instance handed back
  })

  it('keeps at most one entry per path: a changed PAK drops its own stale entry', () => {
    const read = countingReader()
    const cache = createPakIndexCache(read)
    cache('A.pak', { mtimeMs: 100, size: 10 }) // parse #1
    cache('A.pak', { mtimeMs: 200, size: 20 }) // changed on disk → parse #2, old entry swept
    cache('A.pak', { mtimeMs: 100, size: 10 }) // original stat is gone → parse #3 (a miss)
    expect(read.calls.length).toBe(3)
  })

  it('sweeping a stale entry does not evict a different path', () => {
    const read = countingReader()
    const cache = createPakIndexCache(read)
    cache('A.pak', { mtimeMs: 100, size: 10 })
    cache('B.pak', { mtimeMs: 100, size: 10 })
    cache('A.pak', { mtimeMs: 200, size: 20 }) // sweeps only A's old entry
    cache('B.pak', { mtimeMs: 100, size: 10 }) // B still cached → hit, no re-parse
    expect(read.calls).toEqual(['A.pak', 'B.pak', 'A.pak'])
  })

  it('evicts the oldest entry once MAX_PAK_CACHE distinct paths pile up', () => {
    const read = countingReader()
    const cache = createPakIndexCache(read)
    const stat = { mtimeMs: 1, size: 1 }
    for (let i = 0; i < MAX_PAK_CACHE; i++) cache(`pak${i}.pak`, stat)
    expect(read.calls.length).toBe(MAX_PAK_CACHE) // all distinct → all parsed

    cache('pak0.pak', stat)                        // oldest path, still cached → hit (no reorder)
    expect(read.calls.length).toBe(MAX_PAK_CACHE)

    cache(`pak${MAX_PAK_CACHE}.pak`, stat)         // one over cap → evicts the oldest (pak0)
    expect(read.calls.length).toBe(MAX_PAK_CACHE + 1)

    cache('pak0.pak', stat)                        // pak0 was evicted → now a miss, re-parsed
    expect(read.calls.length).toBe(MAX_PAK_CACHE + 2)
  })
})
