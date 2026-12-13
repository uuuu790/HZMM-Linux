import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// "Roll back" in the Library (nexus:rollback-mod), driven as the window drives
// it, against a temp game folder. A rollback that cannot be done in full must
// say so and leave the installed version, the saved version and the receipts
// as they were — it used to answer "rolled back" after deleting both. And on a
// mod page with several files installed it must take out the file the saved
// version belongs to, not the page's first.

// failSets: how many of the next writes fail. Like the real store, the value
// in memory changes before the write to disk throws.
const store = vi.hoisted(() => ({ data: {}, dir: '', failSets: 0 }))
vi.mock('../../src/main/services/config-store', () => ({
  default: {
    get: (k, d = null) => (Object.hasOwn(store.data, k) ? store.data[k] : d),
    set: (k, v) => {
      store.data[k] = v
      if (store.failSets > 0) {
        store.failSets--
        throw Object.assign(new Error('ENOSPC: no space left on device, write config.json'), { code: 'ENOSPC' })
      }
    },
    remove: (k) => { delete store.data[k] },
    getConfigDir: () => store.dir,
  },
}))
vi.mock('../../src/main/services/logger', () => ({
  default: { info: () => {}, warn: () => {}, error: () => {}, getPath: () => '', readRecent: () => [] },
}))
const handlers = vi.hoisted(() => new Map())
vi.mock('electron', () => ({
  ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
  app: { isPackaged: false, getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test' },
  net: {},
  shell: {},
}))

const { registerNexusIpc } = await import('../../src/main/ipc/nexus')
const { archiveModVersion, noteSnapshotSuccessor } = await import('../../src/main/ipc/mod-versions')

let root, game, paks, mods, retention
const sent = []
const window = { isDestroyed: () => false, webContents: { send: (channel) => sent.push(channel) } }

const call = (channel, ...args) => handlers.get(channel)(null, ...args)
const errno = (code) => Object.assign(new Error(`${code}: simulated`), { code })
const pak = (name) => path.join(paks, name)
const readPak = (name) => fs.readFileSync(pak(name), 'utf8')
const receipts = () => store.data.nexusInstalledMods
const snapshots = (modId) => {
  const dir = path.join(retention, String(modId))
  return fs.existsSync(dir) ? fs.readdirSync(dir) : []
}
const leftInGame = () => fs.readdirSync(game).filter(n => n.startsWith('_hzmm_'))
const P = () => ({ paksPaths: [paks], ue4ssModsPath: mods })

function putLua(name, text) {
  const dir = path.join(mods, name)
  fs.mkdirSync(path.join(dir, 'Scripts'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'Scripts', 'main.lua'), text)
}
const readLua = (name) => fs.readFileSync(path.join(mods, name, 'Scripts', 'main.lua'), 'utf8')

beforeEach(() => {
  handlers.clear()
  sent.length = 0
  store.data = {}
  store.failSets = 0
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-rollback-'))
  store.dir = path.join(root, 'config')
  retention = path.join(store.dir, 'mod-versions')
  game = path.join(root, 'game')
  paks = path.join(game, 'HumanitZ', 'Content', 'Paks', '~mods')
  const ue4ss = path.join(game, 'HumanitZ', 'Binaries', 'Win64', 'ue4ss')
  mods = path.join(ue4ss, 'Mods')
  for (const d of [retention, paks, mods]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(ue4ss, 'UE4SS.dll'), 'core')
  store.data.gamePath = game
  registerNexusIpc(window)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

// Mod 42: a pak and a Lua folder, v1.0 (file 7) updated to v2.0 (file 9).
// Returns the folder of the saved v1.0.
function updatedHybrid({ noteSuccessor = true } = {}) {
  fs.writeFileSync(pak('Cool_P.pak'), 'V1-PAK')
  putLua('CoolLua', 'V1-LUA')
  const v1 = { modId: 42, fileId: 7, version: '1.0', localMods: [{ modType: 'PAK', name: 'Cool' }, { modType: 'UE4SS', name: 'CoolLua' }] }
  const saved = archiveModVersion(P(), retention, v1, 1000)
  fs.writeFileSync(pak('Cool_P.pak'), 'V2-PAK')
  putLua('CoolLua', 'V2-LUA')
  if (noteSuccessor) noteSnapshotSuccessor(saved.dir, 9)
  store.data.nexusInstalledMods = [{ ...v1, fileId: 9, version: '2.0', installedAt: 5 }]
  return saved.dir
}

describe('nexus:rollback-mod', () => {
  it('puts the saved version back, rewrites the receipt and uses the snapshot up', async () => {
    const saved = updatedHybrid()
    await expect(call('nexus:rollback-mod', 42, saved)).resolves.toEqual({ ok: true, version: '1.0' })

    expect(readPak('Cool_P.pak')).toBe('V1-PAK')
    expect(readLua('CoolLua')).toBe('V1-LUA')
    expect(receipts()).toHaveLength(1)
    expect(receipts()[0]).toMatchObject({ modId: 42, fileId: 7, version: '1.0' })
    expect(receipts()[0].localMods).toEqual([{ modType: 'PAK', name: 'Cool' }, { modType: 'UE4SS', name: 'CoolLua' }])
    expect(fs.existsSync(saved)).toBe(false)
    expect(leftInGame()).toEqual([])
    expect(sent).toContain('mods:updated')
  })

  it.each([
    ['the game holds the pak', 'EBUSY', () => pak('Cool_P.pak')],
    ['the game has a file of the mod folder loaded', 'EPERM', () => path.join(mods, 'CoolLua')],
  ])('when %s it fails as a whole: installed version, saved version and receipt stay', async (_what, code, lockedPath) => {
    const saved = updatedHybrid()
    const before = JSON.stringify(receipts())
    const locked = lockedPath()
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.resolve(String(from)) === locked) throw errno(code)
      return rename(from, to)
    })

    await expect(call('nexus:rollback-mod', 42, saved)).rejects.toThrow(code)

    expect(readPak('Cool_P.pak')).toBe('V2-PAK')
    expect(readLua('CoolLua')).toBe('V2-LUA')
    expect(JSON.stringify(receipts())).toBe(before)
    expect(snapshots(42)).toEqual(['1000'])
    expect(fs.existsSync(path.join(saved, 'paks', 'Cool_P.pak'))).toBe(true)
    expect(leftInGame()).toEqual([])
    expect(sent).not.toContain('mods:updated')

    // Once the game is closed the same rollback goes through.
    vi.restoreAllMocks()
    await expect(call('nexus:rollback-mod', 42, saved)).resolves.toMatchObject({ ok: true })
    expect(readPak('Cool_P.pak')).toBe('V1-PAK')
  })

  it('a full disk while the saved version is copied over: fails, nothing touched', async () => {
    const saved = updatedHybrid()
    const copy = fs.copyFileSync
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      if (String(to).includes('_hzmm_rollback_')) throw errno('ENOSPC')
      return copy(from, to, mode)
    })
    await expect(call('nexus:rollback-mod', 42, saved)).rejects.toThrow('ENOSPC')
    expect(readPak('Cool_P.pak')).toBe('V2-PAK')
    expect(readLua('CoolLua')).toBe('V2-LUA')
    expect(snapshots(42)).toEqual(['1000'])
    expect(receipts()[0].fileId).toBe(9)
    expect(leftInGame()).toEqual([])
  })

  // One mod page, two files installed side by side: A (file 1), and B, which
  // was updated from file 2 to file 3. Rolling B back must leave A alone.
  function twoFilesOfOnePage({ noteSuccessor }) {
    fs.writeFileSync(pak('PageA_P.pak'), 'A')
    fs.writeFileSync(pak('PageB_P.pak'), 'B-V1')
    const a = { modId: 42, fileId: 1, version: '1.0', installedAt: 1, localMods: [{ modType: 'PAK', name: 'PageA' }] }
    const b1 = { modId: 42, fileId: 2, version: '1.0', installedAt: 2, localMods: [{ modType: 'PAK', name: 'PageB' }] }
    const saved = archiveModVersion(P(), retention, b1, 1000)
    fs.writeFileSync(pak('PageB_P.pak'), 'B-V2')
    if (noteSuccessor) noteSnapshotSuccessor(saved.dir, 3)
    // A's receipt is the page's first, as it is after B's update appended its own.
    store.data.nexusInstalledMods = [a, { ...b1, fileId: 3, version: '2.0', installedAt: 3 }]
    return saved.dir
  }

  it.each([
    ['a snapshot that says which file replaced it', true],
    ['a snapshot made by an earlier version (matched by its files)', false],
  ])('with two files of one page installed, rolls back only its own — %s', async (_what, noteSuccessor) => {
    const saved = twoFilesOfOnePage({ noteSuccessor })
    await expect(call('nexus:rollback-mod', 42, saved)).resolves.toMatchObject({ ok: true })

    expect(readPak('PageA_P.pak')).toBe('A')
    expect(readPak('PageB_P.pak')).toBe('B-V1')
    const byFile = Object.fromEntries(receipts().map(r => [r.fileId, r.localMods.map(lm => lm.name)]))
    expect(byFile).toEqual({ 1: ['PageA'], 2: ['PageB'] })
  })

  it('refuses when it cannot tell which installed file the saved version belongs to', async () => {
    const saved = twoFilesOfOnePage({ noteSuccessor: false })
    // B's new version came under a new pak name, so the names no longer say which receipt it is.
    fs.renameSync(pak('PageB_P.pak'), pak('PageB2_P.pak'))
    store.data.nexusInstalledMods[1].localMods = [{ modType: 'PAK', name: 'PageB2' }]
    const before = JSON.stringify(receipts())

    await expect(call('nexus:rollback-mod', 42, saved)).rejects.toThrow(/cannot be told/)

    expect(fs.readdirSync(paks).sort()).toEqual(['PageA_P.pak', 'PageB2_P.pak'])
    expect(JSON.stringify(receipts())).toBe(before)
    expect(snapshots(42)).toEqual(['1000'])
  })

  it('takes out a current pak that carries another name than the saved one', async () => {
    const saved = updatedHybrid()
    // The newer version shipped its pak renamed, and the player made it win a conflict.
    fs.renameSync(pak('Cool_P.pak'), pak('z1_CoolV2_P.pak'))
    store.data.nexusInstalledMods[0].localMods = [{ modType: 'PAK', name: 'z1_CoolV2' }, { modType: 'UE4SS', name: 'CoolLua' }]

    await expect(call('nexus:rollback-mod', 42, saved)).resolves.toMatchObject({ ok: true })

    expect(fs.readdirSync(paks)).toEqual(['Cool_P.pak'])
    expect(readPak('Cool_P.pak')).toBe('V1-PAK')
  })

  it('when the receipt cannot be written, the rollback is undone: files, receipt and saved version as before', async () => {
    const saved = updatedHybrid()
    const before = receipts()
    store.failSets = 1

    await expect(call('nexus:rollback-mod', 42, saved)).rejects.toThrow('ENOSPC')

    expect(readPak('Cool_P.pak')).toBe('V2-PAK')
    expect(readLua('CoolLua')).toBe('V2-LUA')
    // The receipts in memory are the ones from before, not the half-written new ones.
    expect(receipts()).toBe(before)
    expect(receipts()[0]).toMatchObject({ fileId: 9, version: '2.0' })
    expect(snapshots(42)).toEqual(['1000'])
    expect(leftInGame()).toEqual([])
    expect(sent).not.toContain('mods:updated')

    // With room on the disk again the same rollback goes through.
    await expect(call('nexus:rollback-mod', 42, saved)).resolves.toMatchObject({ ok: true })
    expect(readPak('Cool_P.pak')).toBe('V1-PAK')
  })

  it('a saved version missing one of its files is refused, and nothing changes', async () => {
    const saved = updatedHybrid()
    const before = JSON.stringify(receipts())
    fs.rmSync(path.join(saved, 'paks', 'Cool_P.pak'))

    await expect(call('nexus:rollback-mod', 42, saved)).rejects.toThrow(/incomplete/)

    expect(readPak('Cool_P.pak')).toBe('V2-PAK')
    expect(readLua('CoolLua')).toBe('V2-LUA')
    expect(JSON.stringify(receipts())).toBe(before)
    expect(snapshots(42)).toEqual(['1000'])
    expect(leftInGame()).toEqual([])
  })

  it('when the file that replaced the saved version is no longer installed, a sibling file of the page stays', async () => {
    const saved = twoFilesOfOnePage({ noteSuccessor: true })
    // The player removed B: its pak and its receipt are gone, A is all that is left of the page.
    fs.rmSync(pak('PageB_P.pak'))
    store.data.nexusInstalledMods = [store.data.nexusInstalledMods[0]]

    await expect(call('nexus:rollback-mod', 42, saved)).resolves.toMatchObject({ ok: true })

    expect(readPak('PageA_P.pak')).toBe('A')
    expect(readPak('PageB_P.pak')).toBe('B-V1')
    const byFile = Object.fromEntries(receipts().map(r => [r.fileId, r.localMods.map(lm => lm.name)]))
    expect(byFile).toEqual({ 1: ['PageA'], 2: ['PageB'] })
  })

  it('still refuses a snapshot path outside this mod\'s own snapshots', async () => {
    const saved = updatedHybrid()
    await expect(call('nexus:rollback-mod', 43, saved)).rejects.toThrow('Invalid snapshot path')
    await expect(call('nexus:rollback-mod', 42, path.join(saved, '..', '..', '..'))).rejects.toThrow('Invalid snapshot path')
    expect(readPak('Cool_P.pak')).toBe('V2-PAK')
  })

  // The window shows "Roll back" on a Library row when a kept version lists
  // that row (appliesTo). It used to show the page's newest kept version on
  // every row of the page: pressed on file A's row, it rolled file B back.
  describe('which rows a kept version is offered on (nexus:list-mod-versions)', () => {
    const listed = async () => (await call('nexus:list-mod-versions'))['42']

    it('a hybrid: its pak row and its mod folder row', async () => {
      const saved = updatedHybrid()
      const list = await listed()
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({ dir: saved, version: '1.0', fileId: 7 })
      expect([...list[0].appliesTo].sort()).toEqual(['CoolLua', 'Cool_P.pak'])
    })

    it.each([
      ['a snapshot that says which file replaced it', true],
      ['a snapshot made by an earlier version', false],
    ])('two files of one page: only the rows of the file it belongs to — %s', async (_what, noteSuccessor) => {
      twoFilesOfOnePage({ noteSuccessor })
      expect((await listed())[0].appliesTo).toEqual(['PageB_P.pak'])
    })

    it('a row that was switched off is still the same row', async () => {
      twoFilesOfOnePage({ noteSuccessor: true })
      fs.renameSync(pak('PageB_P.pak'), pak('PageB_P.pak.disabled'))
      expect((await listed())[0].appliesTo).toEqual(['PageB_P.pak'])
    })

    it('no row when the file that replaced it is gone, when it cannot be told, or when the snapshot is incomplete', async () => {
      const saved = twoFilesOfOnePage({ noteSuccessor: true })
      const [a, b] = store.data.nexusInstalledMods
      store.data.nexusInstalledMods = [a]
      expect((await listed())[0].appliesTo).toEqual([])

      // Two receipts and nothing that says which: the rollback would refuse.
      fs.writeFileSync(path.join(saved, 'manifest.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(saved, 'manifest.json'), 'utf8')), supersededBy: null }))
      store.data.nexusInstalledMods = [a, { ...b, localMods: [{ modType: 'PAK', name: 'PageB2' }] }]
      expect((await listed())[0].appliesTo).toEqual([])

      store.data.nexusInstalledMods = [a, b]
      expect((await listed())[0].appliesTo).toEqual(['PageB_P.pak'])
      fs.rmSync(path.join(saved, 'paks', 'PageB_P.pak'))
      expect((await listed())[0].appliesTo).toEqual([])
    })
  })
})
