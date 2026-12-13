import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { mergeLinkIntoReceipts, selectReceiptForRollback } from '../../src/main/ipc/nexus-install-tracker'
import {
  archiveModVersion,
  listModVersions,
  noteSnapshotSuccessor,
  pruneModVersions,
  readSnapshot,
  restoreArchivedVersion,
} from '../../src/main/ipc/mod-versions'

describe('mergeLinkIntoReceipts', () => {
  it('creates a new receipt for an unknown mod', () => {
    const out = mergeLinkIntoReceipts([], 42, { modType: 'PAK', name: 'Cool' }, { fileId: 7, version: '1.2', now: 1000 })
    expect(out).toEqual([{ modId: 42, fileId: 7, installedAt: 1000, version: '1.2', localMods: [{ modType: 'PAK', name: 'Cool' }] }])
  })

  it('merges a new localMod into an existing receipt without duplicating', () => {
    const receipts = [{ modId: 42, fileId: 7, installedAt: 1, version: '1.0', localMods: [{ modType: 'PAK', name: 'Cool' }] }]
    const once = mergeLinkIntoReceipts(receipts, 42, { modType: 'UE4SS', name: 'CoolLua' }, { now: 2 })
    expect(once[0].localMods).toHaveLength(2)
    const twice = mergeLinkIntoReceipts(once, 42, { modType: 'UE4SS', name: 'CoolLua' }, { now: 3 })
    expect(twice[0].localMods).toHaveLength(2)
  })

  it('fills fileId/version only when the receipt had none — a real install outranks a link', () => {
    const noFile = [{ modId: 42, fileId: null, installedAt: 1, version: null, localMods: [] }]
    const filled = mergeLinkIntoReceipts(noFile, 42, { modType: 'PAK', name: 'X' }, { fileId: 9, version: '2.0' })
    expect(filled[0].fileId).toBe(9)
    expect(filled[0].version).toBe('2.0')

    const hasFile = [{ modId: 42, fileId: 7, installedAt: 1, version: '1.0', localMods: [] }]
    const kept = mergeLinkIntoReceipts(hasFile, 42, { modType: 'PAK', name: 'X' }, { fileId: 9, version: '2.0' })
    expect(kept[0].fileId).toBe(7)
    expect(kept[0].version).toBe('1.0')
  })
})

describe('mod-versions (fs)', () => {
  let root, paksA, ue4ss, retention

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-versions-'))
    paksA = path.join(root, 'Paks')
    ue4ss = path.join(root, 'Mods')
    retention = path.join(root, 'mod-versions')
    for (const d of [paksA, ue4ss, retention]) fs.mkdirSync(d, { recursive: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const P = () => ({ paksPaths: [paksA], ue4ssModsPath: ue4ss, primaryPaksPath: paksA })
  // Files in transit wait in a folder made under `root`.
  const O = (extra = {}) => ({ stagingRoot: root, ...extra })
  const stagingLeft = () => fs.readdirSync(root).filter(n => n.startsWith('_hzmm_rollback_'))
  const errno = (code) => Object.assign(new Error(`${code}: simulated`), { code })

  function seedMod() {
    fs.writeFileSync(path.join(paksA, 'Cool_P.pak'), 'OLD-PAK')
    const dir = path.join(ue4ss, 'CoolLua')
    fs.mkdirSync(path.join(dir, 'Scripts'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'Scripts', 'main.lua'), 'OLD-LUA')
    fs.writeFileSync(path.join(dir, 'enabled.txt'), '')
  }

  const RECEIPT = { modId: 42, fileId: 7, version: '1.0', localMods: [{ modType: 'PAK', name: 'Cool' }, { modType: 'UE4SS', name: 'CoolLua' }] }

  it('archives, lists, and restores a full snapshot (rollback roundtrip)', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    expect(archived).not.toBeNull()
    expect(archived.entries).toBe(2)

    const listed = listModVersions(retention)
    expect(listed['42']).toHaveLength(1)
    expect(listed['42'][0]).toMatchObject({ version: '1.0', fileId: 7, savedAt: 1000 })

    // Simulate the update replacing everything with a new version
    fs.writeFileSync(path.join(paksA, 'Cool_P.pak'), 'NEW-PAK')
    fs.writeFileSync(path.join(ue4ss, 'CoolLua', 'Scripts', 'main.lua'), 'NEW-LUA')

    const restored = restoreArchivedVersion(P(), listed['42'][0].dir, O())
    expect(restored).toMatchObject({ modId: 42, fileId: 7, version: '1.0' })
    expect(restored.localMods).toHaveLength(2)
    expect(fs.readFileSync(path.join(paksA, 'Cool_P.pak'), 'utf-8')).toBe('OLD-PAK')
    expect(fs.readFileSync(path.join(ue4ss, 'CoolLua', 'Scripts', 'main.lua'), 'utf-8')).toBe('OLD-LUA')
    expect(stagingLeft()).toEqual([])
  })

  it('preserves the disabled form through archive and restore', () => {
    fs.writeFileSync(path.join(paksA, 'Cool_P.pak.disabled'), 'OLD')
    const archived = archiveModVersion(P(), retention, { ...RECEIPT, localMods: [{ modType: 'PAK', name: 'Cool' }] }, 2000)
    expect(archived.entries).toBe(1)
    fs.rmSync(path.join(paksA, 'Cool_P.pak.disabled'))
    fs.writeFileSync(path.join(paksA, 'Cool_P.pak'), 'NEW')

    const listed = listModVersions(retention)
    restoreArchivedVersion(P(), listed['42'][0].dir, O())
    expect(fs.existsSync(path.join(paksA, 'Cool_P.pak.disabled'))).toBe(true)
    expect(fs.existsSync(path.join(paksA, 'Cool_P.pak'))).toBe(false)
  })

  it('keeps only the newest KEEP snapshots per mod', () => {
    seedMod()
    for (let i = 1; i <= 4; i++) archiveModVersion(P(), retention, RECEIPT, i * 1000)
    const snaps = fs.readdirSync(path.join(retention, '42')).sort()
    expect(snaps).toEqual(['3000', '4000'])
  })

  it('prune: false defers retention so a failed update cannot evict an older slot', () => {
    // The update flow archives BEFORE installing; on install failure it deletes
    // the fresh snapshot again. With eager pruning that ordering would already
    // have evicted the genuinely older version — deferring keeps it alive.
    seedMod()
    archiveModVersion(P(), retention, RECEIPT, 1000)
    archiveModVersion(P(), retention, RECEIPT, 2000)
    const archived = archiveModVersion(P(), retention, RECEIPT, 3000, { prune: false })
    expect(fs.readdirSync(path.join(retention, '42')).sort()).toEqual(['1000', '2000', '3000'])
    // Failed install: the flow removes the new snapshot — both old slots survive.
    fs.rmSync(archived.dir, { recursive: true, force: true })
    expect(fs.readdirSync(path.join(retention, '42')).sort()).toEqual(['1000', '2000'])
    // Successful install: the flow prunes afterwards — newest KEEP remain.
    archiveModVersion(P(), retention, RECEIPT, 4000, { prune: false })
    pruneModVersions(path.join(retention, '42'))
    expect(fs.readdirSync(path.join(retention, '42')).sort()).toEqual(['2000', '4000'])
  })

  it('returns null when nothing from the receipt is on disk', () => {
    expect(archiveModVersion(P(), retention, RECEIPT, 5000)).toBeNull()
    expect(listModVersions(retention)).toEqual({})
  })

  it('a traversal name planted in a tampered manifest: the snapshot is not put back at all', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 6000)
    const manifestPath = path.join(archived.dir, 'manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
    manifest.entries.push({ kind: 'UE4SS', name: '../evil' })
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))
    updateTo()

    expect(readSnapshot(archived.dir)).toMatchObject({ complete: false })
    expect(() => restoreArchivedVersion(P(), archived.dir, O())).toThrow(/incomplete/)
    expect(liveNow()).toEqual(NEW_STATE)
    expect(fs.existsSync(path.join(root, 'evil'))).toBe(false)
    expect(stagingLeft()).toEqual([])
  })

  it('pruneModVersions tolerates a missing dir', () => {
    expect(pruneModVersions(path.join(root, 'nope'))).toBe(0)
  })

  // --- A rollback is all or nothing ---

  // The version installed now, after an update replaced what seedMod put down.
  function updateTo(tag = 'NEW') {
    fs.writeFileSync(path.join(paksA, 'Cool_P.pak'), `${tag}-PAK`)
    fs.writeFileSync(path.join(ue4ss, 'CoolLua', 'Scripts', 'main.lua'), `${tag}-LUA`)
    fs.writeFileSync(path.join(ue4ss, 'CoolLua', 'preset.json'), `${tag}-PRESET`)
  }
  const liveNow = () => ({
    pak: fs.readFileSync(path.join(paksA, 'Cool_P.pak'), 'utf-8'),
    lua: fs.readFileSync(path.join(ue4ss, 'CoolLua', 'Scripts', 'main.lua'), 'utf-8'),
    preset: fs.existsSync(path.join(ue4ss, 'CoolLua', 'preset.json')) ? fs.readFileSync(path.join(ue4ss, 'CoolLua', 'preset.json'), 'utf-8') : null,
  })
  const NEW_STATE = { pak: 'NEW-PAK', lua: 'NEW-LUA', preset: 'NEW-PRESET' }

  it('takes everything of the newer version out, files the saved one never had included', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    updateTo()
    restoreArchivedVersion(P(), archived.dir, O())
    expect(liveNow()).toEqual({ pak: 'OLD-PAK', lua: 'OLD-LUA', preset: null })
  })

  it('a pak the running game holds: nothing changes, and the error is the real one', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    updateTo()
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.resolve(String(from)) === path.join(paksA, 'Cool_P.pak')) throw errno('EBUSY')
      return rename(from, to)
    })
    expect(() => restoreArchivedVersion(P(), archived.dir, O())).toThrow(/EBUSY/)
    expect(liveNow()).toEqual(NEW_STATE)
    expect(stagingLeft()).toEqual([])
    // The saved version is still there to try again with.
    expect(readSnapshot(archived.dir).items).toHaveLength(2)
  })

  it('a mod folder that cannot be moved (a dll the game loaded): the pak already moved goes back', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    updateTo()
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.resolve(String(from)) === path.join(ue4ss, 'CoolLua')) throw errno('EPERM')
      return rename(from, to)
    })
    expect(() => restoreArchivedVersion(P(), archived.dir, O())).toThrow(/EPERM/)
    expect(liveNow()).toEqual(NEW_STATE)
    expect(stagingLeft()).toEqual([])
  })

  it('a full disk while the saved version is copied: nothing live is touched', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    updateTo()
    const copy = fs.copyFileSync
    const renameSpy = vi.spyOn(fs, 'renameSync')
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      if (String(to).includes('_hzmm_rollback_') && String(to).endsWith('main.lua')) throw errno('ENOSPC')
      return copy(from, to, mode)
    })
    expect(() => restoreArchivedVersion(P(), archived.dir, O())).toThrow(/ENOSPC/)
    expect(renameSpy).not.toHaveBeenCalled()
    expect(liveNow()).toEqual(NEW_STATE)
    expect(stagingLeft()).toEqual([])
  })

  it('a failure while the saved version moves in: what was moved out comes back', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    updateTo()
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      // The second thing to move in (the mod folder) fails; the pak is already in.
      if (String(from).includes(`${path.sep}new${path.sep}`) && path.resolve(String(to)) === path.join(ue4ss, 'CoolLua')) throw errno('EACCES')
      return rename(from, to)
    })
    expect(() => restoreArchivedVersion(P(), archived.dir, O())).toThrow(/EACCES/)
    expect(liveNow()).toEqual(NEW_STATE)
    expect(stagingLeft()).toEqual([])
  })

  it('a saved pak that already moved in is taken out again when a later step fails', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    // The newer version has its pak under another name, so the saved pak
    // moves in beside nothing — and must not stay there if the rollback fails.
    fs.rmSync(path.join(paksA, 'Cool_P.pak'))
    fs.writeFileSync(path.join(paksA, 'z1_CoolV2_P.pak'), 'NEW-PAK')
    fs.writeFileSync(path.join(ue4ss, 'CoolLua', 'Scripts', 'main.lua'), 'NEW-LUA')
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).includes(`${path.sep}new${path.sep}`) && path.resolve(String(to)) === path.join(ue4ss, 'CoolLua')) throw errno('EACCES')
      return rename(from, to)
    })

    expect(() => restoreArchivedVersion(P(), archived.dir, O({ currentPaks: ['z1_CoolV2'] }))).toThrow(/EACCES/)

    expect(fs.readdirSync(paksA)).toEqual(['z1_CoolV2_P.pak'])
    expect(fs.readFileSync(path.join(paksA, 'z1_CoolV2_P.pak'), 'utf-8')).toBe('NEW-PAK')
    expect(fs.readFileSync(path.join(ue4ss, 'CoolLua', 'Scripts', 'main.lua'), 'utf-8')).toBe('NEW-LUA')
    expect(stagingLeft()).toEqual([])
  })

  it('when a moved file cannot go back either, the folder holding it stays and the error names it', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    updateTo()
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.resolve(String(from)) === path.join(ue4ss, 'CoolLua')) throw errno('EPERM')
      // …and the pak moved out before it cannot be moved back.
      if (String(from).includes(`${path.sep}old${path.sep}`)) throw errno('EBUSY')
      return rename(from, to)
    })
    let message = ''
    try { restoreArchivedVersion(P(), archived.dir, O()) } catch (err) { message = err.message }
    const [kept] = stagingLeft()
    expect(kept).toBeTruthy()
    expect(message).toContain('EPERM')
    expect(message).toContain(path.join(root, kept))
    // The only copy of the pak that was installed is in that folder.
    expect(fs.readdirSync(path.join(root, kept, 'old')).some(n => n.endsWith('Cool_P.pak'))).toBe(true)
  })

  it('takes the current version\'s paks out under whatever name they have now', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, { ...RECEIPT, localMods: [{ modType: 'PAK', name: 'Cool' }] }, 1000)
    // The update shipped the pak under a new name; then the player made it win a conflict.
    fs.rmSync(path.join(paksA, 'Cool_P.pak'))
    fs.writeFileSync(path.join(paksA, 'z1_CoolV2_P.pak'), 'NEW-PAK')
    // Another file of the same mod page, which this rollback is not about.
    fs.writeFileSync(path.join(paksA, 'CoolExtras_P.pak'), 'SIBLING')

    restoreArchivedVersion(P(), archived.dir, O({ currentPaks: ['z1_CoolV2'] }))

    expect(fs.readdirSync(paksA).sort()).toEqual(['CoolExtras_P.pak', 'Cool_P.pak'])
    expect(fs.readFileSync(path.join(paksA, 'Cool_P.pak'), 'utf-8')).toBe('OLD-PAK')
    expect(fs.readFileSync(path.join(paksA, 'CoolExtras_P.pak'), 'utf-8')).toBe('SIBLING')
  })

  it('refuses a snapshot that holds nothing, and one whose UE4SS half has nowhere to go', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    expect(() => restoreArchivedVersion({ ...P(), ue4ssModsPath: null }, archived.dir, O())).toThrow('UE4SS Mods folder not found')
    expect(liveNow().pak).toBe('OLD-PAK')

    // A record edited to name a file that is no pak (it is there in the
    // snapshot), and a pak that is not.
    const manifestPath = path.join(archived.dir, 'manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
    fs.writeFileSync(path.join(archived.dir, 'paks', 'Cool_P.exe'), 'not a pak')
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, entries: [{ kind: 'PAK', name: 'Cool', filename: 'Cool_P.exe' }, { kind: 'PAK', name: 'Gone', filename: 'Gone_P.pak' }] }))
    expect(() => restoreArchivedVersion(P(), archived.dir, O())).toThrow(/nothing that can be put back/)
    expect(liveNow().pak).toBe('OLD-PAK')
    expect(fs.existsSync(path.join(paksA, 'Cool_P.exe'))).toBe(false)
    expect(stagingLeft()).toEqual([])
  })

  // --- What the review of the rollback found ---

  it('a saved version missing one of its files is not put back: the installed one stays whole', () => {
    // A mod of two paks. One of the saved paks never made it (a snapshot
    // copied from another PC, a cleaner tool): putting the other back used to
    // take both installed paks out for it.
    const two = { modId: 42, fileId: 7, version: '1.0', localMods: [{ modType: 'PAK', name: 'CoolA' }, { modType: 'PAK', name: 'CoolB' }] }
    fs.writeFileSync(path.join(paksA, 'CoolA_P.pak'), 'OLD-A')
    fs.writeFileSync(path.join(paksA, 'CoolB_P.pak'), 'OLD-B')
    const archived = archiveModVersion(P(), retention, two, 1000)
    fs.writeFileSync(path.join(paksA, 'CoolA_P.pak'), 'NEW-A')
    fs.writeFileSync(path.join(paksA, 'CoolB_P.pak'), 'NEW-B')
    fs.rmSync(path.join(archived.dir, 'paks', 'CoolB_P.pak'))

    expect(readSnapshot(archived.dir)).toMatchObject({ complete: false })
    expect(() => restoreArchivedVersion(P(), archived.dir, O({ currentPaks: ['CoolA', 'CoolB'] }))).toThrow(/incomplete/)

    expect(fs.readFileSync(path.join(paksA, 'CoolA_P.pak'), 'utf-8')).toBe('NEW-A')
    expect(fs.readFileSync(path.join(paksA, 'CoolB_P.pak'), 'utf-8')).toBe('NEW-B')
    expect(stagingLeft()).toEqual([])
  })

  it('a whole snapshot reads as complete', () => {
    seedMod()
    expect(readSnapshot(archiveModVersion(P(), retention, RECEIPT, 1000).dir)).toMatchObject({ complete: true })
  })

  it('a folder named like the pak, in another paks folder, is not taken for the pak', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, { ...RECEIPT, localMods: [{ modType: 'PAK', name: 'Cool' }] }, 1000)
    fs.writeFileSync(path.join(paksA, 'Cool_P.pak'), 'NEW-PAK')
    // The player unpacked the pak into a folder of the same name to edit it.
    const paksB = path.join(root, 'PaksB')
    fs.mkdirSync(path.join(paksB, 'Cool_P.pak'), { recursive: true })
    fs.writeFileSync(path.join(paksB, 'Cool_P.pak', 'edited.uasset'), 'HOURS OF WORK')

    restoreArchivedVersion({ ...P(), paksPaths: [paksA, paksB] }, archived.dir, O({ currentPaks: ['Cool'] }))

    expect(fs.readFileSync(path.join(paksA, 'Cool_P.pak'), 'utf-8')).toBe('OLD-PAK')
    expect(fs.readFileSync(path.join(paksB, 'Cool_P.pak', 'edited.uasset'), 'utf-8')).toBe('HOURS OF WORK')
  })

  it('a folder sitting where the saved pak goes stops the rollback before anything moves', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    updateTo()
    fs.rmSync(path.join(paksA, 'Cool_P.pak'))
    fs.mkdirSync(path.join(paksA, 'Cool_P.pak'))
    fs.writeFileSync(path.join(paksA, 'Cool_P.pak', 'edited.uasset'), 'HOURS OF WORK')
    const renameSpy = vi.spyOn(fs, 'renameSync')

    expect(() => restoreArchivedVersion(P(), archived.dir, O())).toThrow(/in the way/)

    expect(renameSpy).not.toHaveBeenCalled()
    expect(fs.readFileSync(path.join(paksA, 'Cool_P.pak', 'edited.uasset'), 'utf-8')).toBe('HOURS OF WORK')
    expect(fs.readFileSync(path.join(ue4ss, 'CoolLua', 'Scripts', 'main.lua'), 'utf-8')).toBe('NEW-LUA')
    expect(stagingLeft()).toEqual([])
  })

  it('commit runs once the saved version is in place, with what was restored', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    updateTo()
    let seen = null
    const restored = restoreArchivedVersion(P(), archived.dir, O({
      commit: (done) => { seen = { done, live: liveNow(), staging: stagingLeft().length } },
    }))
    expect(seen.done).toBe(restored)
    expect(seen.done).toMatchObject({ modId: 42, fileId: 7, version: '1.0' })
    // The files are already the saved version, and the outgoing ones not yet let go.
    expect(seen.live).toEqual({ pak: 'OLD-PAK', lua: 'OLD-LUA', preset: null })
    expect(seen.staging).toBe(1)
    expect(stagingLeft()).toEqual([])
  })

  it('a commit that fails undoes the rollback: every file as before, and the snapshot kept', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    updateTo()
    expect(() => restoreArchivedVersion(P(), archived.dir, O({ commit: () => { throw new Error('ENOSPC: the receipt could not be written') } }))).toThrow(/ENOSPC/)
    expect(liveNow()).toEqual(NEW_STATE)
    expect(stagingLeft()).toEqual([])
    expect(readSnapshot(archived.dir)).toMatchObject({ complete: true })
    expect(readSnapshot(archived.dir).items).toHaveLength(2)
  })

  it('notes which Nexus file replaced a snapshot', () => {
    seedMod()
    const archived = archiveModVersion(P(), retention, RECEIPT, 1000)
    expect(readSnapshot(archived.dir).supersededBy).toBeNull()
    noteSnapshotSuccessor(archived.dir, 9)
    expect(readSnapshot(archived.dir)).toMatchObject({ modId: 42, fileId: 7, version: '1.0', supersededBy: 9 })
    // Nothing else of the manifest is lost.
    expect(readSnapshot(archived.dir).items.map(i => i.name)).toEqual(['Cool', 'CoolLua'])
    expect(() => noteSnapshotSuccessor(path.join(root, 'nope'), 9)).not.toThrow()
  })
})

describe('selectReceiptForRollback', () => {
  const A = { modId: 42, fileId: 1, localMods: [{ modType: 'PAK', name: 'CoolA' }] }
  const B = { modId: 42, fileId: 3, localMods: [{ modType: 'PAK', name: 'CoolB' }] }
  const OTHER = { modId: 7, fileId: 1, localMods: [{ modType: 'PAK', name: 'CoolB' }] }

  it('takes the receipt of the file the snapshot says replaced it', () => {
    expect(selectReceiptForRollback([A, B, OTHER], 42, { supersededBy: 3, localMods: [{ modType: 'PAK', name: 'Unrelated' }] })).toBe(B)
  })

  it('without that note, takes the receipt tracking the snapshot\'s own files — not the page\'s first', () => {
    expect(selectReceiptForRollback([A, B, OTHER], 42, { localMods: [{ modType: 'PAK', name: 'CoolB' }] })).toBe(B)
    // A load-order prefix on the installed pak is the same pak.
    const prefixed = { modId: 42, fileId: 3, localMods: [{ modType: 'PAK', name: 'z1_CoolB' }] }
    expect(selectReceiptForRollback([A, prefixed], 42, { localMods: [{ modType: 'PAK', name: 'CoolB' }] })).toBe(prefixed)
    // The noted file is no longer installed: back to the names.
    expect(selectReceiptForRollback([A, B], 42, { supersededBy: 99, localMods: [{ modType: 'PAK', name: 'CoolB' }] })).toBe(B)
  })

  it('takes a lone receipt of the page when the new version renamed its files', () => {
    expect(selectReceiptForRollback([B, OTHER], 42, { localMods: [{ modType: 'PAK', name: 'OldName' }] })).toBe(B)
  })

  it('when the file the snapshot names as its successor is gone, a sibling file of the page is not taken for it', () => {
    // B was updated (the snapshot says: replaced by file 99) and then removed;
    // only A is left of the page. A is not what replaced the snapshot.
    expect(selectReceiptForRollback([A], 42, { supersededBy: 99, localMods: [{ modType: 'PAK', name: 'CoolB' }] })).toBeNull()
    expect(selectReceiptForRollback([A, OTHER], 42, { supersededBy: 99, localMods: [{ modType: 'PAK', name: 'Renamed' }] })).toBeNull()
  })

  it('returns null when the page has no receipt', () => {
    expect(selectReceiptForRollback([OTHER], 42, { localMods: [{ modType: 'PAK', name: 'CoolB' }] })).toBeNull()
    expect(selectReceiptForRollback(null, 42, { localMods: [] })).toBeNull()
  })

  it('refuses to guess between several files of one page', () => {
    expect(() => selectReceiptForRollback([A, B], 42, { localMods: [{ modType: 'PAK', name: 'OldName' }] })).toThrow(/cannot be told/)
    const alsoB = { modId: 42, fileId: 5, localMods: [{ modType: 'PAK', name: 'CoolB' }] }
    expect(() => selectReceiptForRollback([B, alsoB], 42, { localMods: [{ modType: 'PAK', name: 'CoolB' }] })).toThrow(/cannot be told/)
  })
})
