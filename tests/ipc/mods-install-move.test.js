import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// Before an install replaces a mod, the player's copy is moved into a backup
// folder under %APPDATA%. With the game on another drive that move is a copy
// and a delete — and a folder can be copied whole and then refuse to go (a dll
// in it that the running game has loaded), after other files of it are gone.
// The whole copy was then thrown away with the backup folder, and the mod
// folder stayed half empty: the player's settings file among what was lost.

const store = vi.hoisted(() => ({ data: {}, dir: '' }))
vi.mock('../../src/main/services/config-store', () => ({
  default: {
    get: (k, d = null) => (Object.hasOwn(store.data, k) ? store.data[k] : d),
    set: (k, v) => { store.data[k] = v },
    remove: (k) => { delete store.data[k] },
    getConfigDir: () => store.dir,
  },
}))
vi.mock('../../src/main/services/logger', () => ({
  default: { info: () => {}, warn: () => {}, error: () => {}, getPath: () => '', readRecent: () => [] },
}))
vi.mock('electron', () => ({
  ipcMain: { handle: () => {} },
  app: { isPackaged: false, getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test' },
  net: {},
  shell: {},
}))

const { moveAcrossVolume, withRollback } = await import('../../src/main/ipc/mods-install')

let root
const errno = (code) => Object.assign(new Error(`${code}: simulated`), { code })

function put(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
/** Every file under dir as { 'rel/path': content }. */
function tree(dir) {
  const out = {}
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(d, e.name), r)
      else out[r] = fs.readFileSync(path.join(d, e.name), 'utf8')
    }
  }
  if (fs.existsSync(dir)) walk(dir, '')
  return out
}

// The two folders are on different drives: a rename between them is refused.
function onDifferentDrives() {
  vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw errno('EXDEV') })
}
// Removing `folder` deletes `gone` (paths relative to it) and then hits a file
// that is held — what fs.rmSync does with a folder holding a loaded dll.
function heldPartway(folder, gone) {
  const rm = fs.rmSync
  vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (path.resolve(String(target)) !== path.resolve(folder)) return rm(target, options)
    for (const rel of gone) rm(path.join(folder, rel), { force: true })
    throw errno('EBUSY')
  })
}

const MOD = { 'config.ini': 'the player\'s settings', 'dlls/main.dll': 'DLL', 'enabled.txt': '', 'data/presets/one.json': '{"a":1}' }

beforeEach(() => {
  store.data = {}
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-move-'))
  store.dir = path.join(root, 'config')
  fs.mkdirSync(store.dir, { recursive: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('moveAcrossVolume', () => {
  let src, dest
  beforeEach(() => {
    src = path.join(root, 'game', 'Mods', 'CppMod')
    dest = path.join(root, 'backup', '0_ue4ss_CppMod')
    for (const [rel, content] of Object.entries(MOD)) put(path.join(src, rel), content)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
  })

  it('on one drive it is a rename', () => {
    moveAcrossVolume(src, dest)
    expect(fs.existsSync(src)).toBe(false)
    expect(tree(dest)).toEqual(MOD)
  })

  it('across drives it moves a folder whole, and a file', () => {
    onDifferentDrives()
    moveAcrossVolume(src, dest)
    expect(fs.existsSync(src)).toBe(false)
    expect(tree(dest)).toEqual(MOD)

    const file = path.join(root, 'game', 'Cool_P.pak')
    put(file, 'PAK')
    moveAcrossVolume(file, path.join(root, 'backup', '1_Cool_P.pak'))
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(path.join(root, 'backup', '1_Cool_P.pak'), 'utf8')).toBe('PAK')
  })

  it('a copy that fails partway leaves the source whole and no partial copy', () => {
    onDifferentDrives()
    const copy = fs.copyFileSync
    let copies = 0
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      if (++copies === 3) throw errno('ENOSPC')
      return copy(from, to, mode)
    })
    expect(() => moveAcrossVolume(src, dest)).toThrow(/ENOSPC/)
    expect(tree(src)).toEqual(MOD)
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('a folder that will not go after part of it is gone is put back together, and the move is off', () => {
    onDifferentDrives()
    heldPartway(src, ['config.ini', 'data/presets/one.json'])

    let thrown
    try { moveAcrossVolume(src, dest) } catch (err) { thrown = err }

    expect(thrown?.code).toBe('EBUSY')
    expect(thrown.copyKeptAt).toBeUndefined()
    // Everything the removal took is back, from the copy; the copy is gone.
    expect(tree(src)).toEqual(MOD)
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('when the source cannot be put back together either, the whole copy stays and the error says where', () => {
    onDifferentDrives()
    heldPartway(src, ['config.ini'])
    const copy = fs.copyFileSync
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      // Copying back into the source fails; the first copy (into dest) works.
      if (path.resolve(String(to)).startsWith(path.resolve(src) + path.sep)) throw errno('EACCES')
      return copy(from, to, mode)
    })

    let thrown
    try { moveAcrossVolume(src, dest) } catch (err) { thrown = err }

    expect(thrown?.code).toBe('EBUSY')
    expect(thrown.copyKeptAt).toBe(dest)
    expect(tree(dest)).toEqual(MOD)
  })

  it('a file whose source cannot be removed stays where it was, without a stray copy', () => {
    onDifferentDrives()
    const file = path.join(root, 'game', 'Cool_P.pak')
    const copyAt = path.join(root, 'backup', '1_Cool_P.pak')
    put(file, 'PAK')
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw errno('EBUSY') })
    expect(() => moveAcrossVolume(file, copyAt)).toThrow(/EBUSY/)
    expect(fs.readFileSync(file, 'utf8')).toBe('PAK')
    expect(fs.existsSync(copyAt)).toBe(false)
  })

  it('leaveSource: a backup moved home counts as moved even if its folder will not go', () => {
    onDifferentDrives()
    heldPartway(src, ['config.ini'])
    expect(() => moveAcrossVolume(src, dest, { leaveSource: true })).not.toThrow()
    expect(tree(dest)).toEqual(MOD)
  })
})

describe('an update of a mod whose dll the running game has loaded, game on another drive', () => {
  let game, modDir
  const rollbackDirs = () => {
    const dir = path.join(store.dir, 'install-rollback')
    return fs.existsSync(dir) ? fs.readdirSync(dir) : []
  }

  beforeEach(() => {
    game = path.join(root, 'game')
    store.data.gamePath = game
    const ue4ss = path.join(game, 'HumanitZ', 'Binaries', 'Win64', 'ue4ss')
    put(path.join(ue4ss, 'UE4SS.dll'), 'core')
    modDir = path.join(ue4ss, 'Mods', 'CppMod')
    for (const [rel, content] of Object.entries(MOD)) put(path.join(modDir, rel), content)
    fs.mkdirSync(path.join(game, 'HumanitZ', 'Content', 'Paks', '~mods'), { recursive: true })
  })

  it('fails with the mod folder as it was — the settings file included — and installs nothing', async () => {
    onDifferentDrives()
    heldPartway(modDir, ['config.ini', 'data/presets/one.json'])
    const install = vi.fn()

    await expect(withRollback(game, [{ name: 'CppMod', modType: 'UE4SS' }], install)).rejects.toThrow(/EBUSY/)

    expect(install).not.toHaveBeenCalled()
    expect(tree(modDir)).toEqual(MOD)
    expect(rollbackDirs()).toEqual([])
  })

  it('keeps the backup folder when the mod folder could not be put back together', async () => {
    onDifferentDrives()
    heldPartway(modDir, ['config.ini'])
    const copy = fs.copyFileSync
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      if (path.resolve(String(to)).startsWith(path.resolve(modDir) + path.sep)) throw errno('EACCES')
      return copy(from, to, mode)
    })

    let thrown
    try { await withRollback(game, [{ name: 'CppMod', modType: 'UE4SS' }], vi.fn()) } catch (err) { thrown = err }

    expect(thrown?.code).toBe('EBUSY')
    const [kept] = rollbackDirs()
    expect(kept).toBeTruthy()
    expect(thrown.backupRetained).toBe(path.join(store.dir, 'install-rollback', kept))
    // The whole copy — the settings file with it — is still there.
    expect(tree(path.join(thrown.backupRetained, '0_ue4ss_CppMod'))).toEqual(MOD)
  })

  it('a failed install puts the mod back even when the backup\'s own folder then will not go', async () => {
    onDifferentDrives()
    const failing = async () => {
      // The install fails after it began to write; from here on, removing the
      // backup's copy of the mod stops partway.
      put(path.join(modDir, 'dlls', 'main.dll'), 'HALF-WRITTEN')
      const [kept] = rollbackDirs()
      heldPartway(path.join(store.dir, 'install-rollback', kept, '0_ue4ss_CppMod'), ['config.ini'])
      throw errno('ENOSPC')
    }

    await expect(withRollback(game, [{ name: 'CppMod', modType: 'UE4SS' }], failing)).rejects.toThrow(/ENOSPC/)

    // The player's copy is home and whole; the leftover in the backup folder is only a leftover.
    expect(tree(modDir)).toEqual(MOD)
  })

  it('still updates normally when nothing is held', async () => {
    onDifferentDrives()
    const result = await withRollback(game, [{ name: 'CppMod', modType: 'UE4SS' }], () => {
      // The install: the new version lands where the old one was.
      put(path.join(modDir, 'dlls', 'main.dll'), 'NEW-DLL')
      return 'installed'
    })
    expect(result).toBe('installed')
    expect(tree(modDir)).toEqual({ 'dlls/main.dll': 'NEW-DLL' })
    expect(rollbackDirs()).toEqual([])
  })
})
