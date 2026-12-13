import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// A hybrid is a UE4SS mod paired with paks through _hzmm_link.json in its
// folder. Removing or switching the mod carries the linked paks along. Two
// things that went wrong there: a pack with several UE4SS mods links each of
// them to ALL of its paks, so removing one mod deleted the paks the others
// still need; and the link file can be shipped by a mod itself, naming the
// game's own pak.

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
const handlers = vi.hoisted(() => new Map())
vi.mock('electron', () => ({
  ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
  app: { isPackaged: false, getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test' },
  net: {},
  shell: {},
}))

const { registerModsIpc } = await import('../../src/main/ipc/mods')
const { readLinkedPaks, isGamePak } = await import('../../src/main/ipc/mods-scan')

let root, game, paksRoot, modsPaks, ue4ssMods
const call = (channel, ...args) => handlers.get(channel)(null, ...args)
const GAME_PAK = 'pakchunk0-WindowsNoEditor.pak'

function put(file, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
function luaMod(name, linkedPaks) {
  put(path.join(ue4ssMods, name, 'Scripts', 'main.lua'), `-- ${name}`)
  put(path.join(ue4ssMods, name, 'enabled.txt'), '')
  if (linkedPaks) put(path.join(ue4ssMods, name, '_hzmm_link.json'), JSON.stringify({ pakFiles: linkedPaks }))
}
const modPaks = () => fs.readdirSync(modsPaks).sort()
const installedMods = () => fs.readdirSync(ue4ssMods).filter(n => fs.statSync(path.join(ue4ssMods, n)).isDirectory()).sort()

beforeEach(() => {
  handlers.clear()
  store.data = {}
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-hybrid-'))
  store.dir = path.join(root, 'config')
  fs.mkdirSync(store.dir, { recursive: true })
  game = path.join(root, 'game')
  store.data.gamePath = game
  paksRoot = path.join(game, 'HumanitZ', 'Content', 'Paks')
  modsPaks = path.join(paksRoot, '~mods')
  const ue4ss = path.join(game, 'HumanitZ', 'Binaries', 'Win64', 'ue4ss')
  ue4ssMods = path.join(ue4ss, 'Mods')
  fs.mkdirSync(modsPaks, { recursive: true })
  fs.mkdirSync(ue4ssMods, { recursive: true })
  put(path.join(ue4ss, 'UE4SS.dll'), 'core')
  put(path.join(ue4ssMods, 'mods.txt'), 'Keybinds : 1\n')
  put(path.join(paksRoot, GAME_PAK), 'THE GAME')
  registerModsIpc(null)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('removing one mod of a pack that shares its paks', () => {
  // What installing a pack with two Lua mods and two paks leaves: each mod
  // linked to both paks.
  beforeEach(() => {
    put(path.join(modsPaks, 'PackUI_P.pak'), 'UI')
    put(path.join(modsPaks, 'PackData_P.pak'), 'DATA')
    luaMod('PackCore', ['PackUI_P.pak', 'PackData_P.pak'])
    luaMod('PackExtras', ['PackUI_P.pak', 'PackData_P.pak'])
  })

  it('keeps the paks the other mod is still linked to', async () => {
    await call('mods:remove', 'PackExtras')
    expect(installedMods()).toEqual(['PackCore'])
    expect(modPaks()).toEqual(['PackData_P.pak', 'PackUI_P.pak'])
    expect(fs.readFileSync(path.join(modsPaks, 'PackUI_P.pak'), 'utf8')).toBe('UI')
  })

  it('removes them with the last mod linked to them', async () => {
    await call('mods:remove', 'PackExtras')
    await call('mods:remove', 'PackCore')
    expect(installedMods()).toEqual([])
    expect(modPaks()).toEqual([])
  })

  // Linux: folder names are case-sensitive, and the window removes a mod by the
  // folder name the scan gave it — the pak names in the links still compare
  // without regard to case (a pak kept for nothing beats one deleted from under a mod).
  it('tells the pak names apart without regard to case, and ignores the mod\'s own link', async () => {
    put(path.join(ue4ssMods, 'PackCore', '_hzmm_link.json'), JSON.stringify({ pakFiles: ['PACKUI_p.PAK'] }))
    await call('mods:remove', 'PackExtras')
    // PackUI is still needed by PackCore; PackData was only linked from the removed mod.
    expect(modPaks()).toEqual(['PackUI_P.pak'])
  })
})

describe('what the review of the pack removal found', () => {
  beforeEach(() => {
    put(path.join(modsPaks, 'PackUI_P.pak'), 'UI')
    put(path.join(modsPaks, 'PackData_P.pak'), 'DATA')
    luaMod('PackCore', ['PackUI_P.pak', 'PackData_P.pak'])
    luaMod('PackExtras', ['PackUI_P.pak', 'PackData_P.pak'])
  })
  const row = async (filename) => (await call('mods:scan')).find(m => m.filename === filename)

  it('another mod\'s link file that cannot be read keeps every linked pak', async () => {
    // Half-written, or damaged: it may well name these paks.
    put(path.join(ue4ssMods, 'PackCore', '_hzmm_link.json'), '{ "pakFiles": ["PackUI_P')
    await call('mods:remove', 'PackExtras')
    expect(installedMods()).toEqual(['PackCore'])
    expect(modPaks()).toEqual(['PackData_P.pak', 'PackUI_P.pak'])
  })

  it('a pak several mods share names no single linked mod, and removing it removes none of them', async () => {
    const shared = await row('PackUI_P.pak')
    expect(shared.hybrid).toBe(true)
    expect(shared.linkedUe4ss).toBeUndefined()

    await call('mods:remove', 'PackUI_P.pak')

    // It used to delete whichever linked folder came first — not the one the
    // confirmation named — with the settings the player kept in it.
    expect(installedMods()).toEqual(['PackCore', 'PackExtras'])
    expect(modPaks()).toEqual(['PackData_P.pak'])
  })

  it('a pak with one linked mod still names it and takes it along', async () => {
    put(path.join(modsPaks, 'Solo_P.pak'), 'SOLO')
    luaMod('SoloLua', ['Solo_P.pak'])
    expect((await row('Solo_P.pak')).linkedUe4ss).toBe('SoloLua')

    await call('mods:remove', 'Solo_P.pak')

    expect(installedMods()).toEqual(['PackCore', 'PackExtras'])
    expect(modPaks()).toEqual(['PackData_P.pak', 'PackUI_P.pak'])
  })
})

describe('a single hybrid still takes its pak along', () => {
  it('when removed, enabled or switched off', async () => {
    put(path.join(modsPaks, 'Solo_P.pak'), 'SOLO')
    put(path.join(modsPaks, 'Other_P.pak.disabled'), 'OTHER')
    put(path.join(modsPaks, 'Unrelated_P.pak'), 'UNRELATED')
    luaMod('Solo', ['Solo_P.pak'])
    luaMod('Other', ['Other_P.pak'])

    await call('mods:remove', 'Solo')
    await call('mods:remove', 'Other')

    expect(modPaks()).toEqual(['Unrelated_P.pak'])
  })

  it('when switched off and on', async () => {
    put(path.join(modsPaks, 'Solo_P.pak'), 'SOLO')
    luaMod('Solo', ['Solo_P.pak'])
    await call('mods:toggle', 'Solo')
    expect(modPaks()).toEqual(['Solo_P.pak.disabled'])
    expect(fs.existsSync(path.join(ue4ssMods, 'Solo', 'enabled.txt'))).toBe(false)
    await call('mods:toggle', 'Solo')
    expect(modPaks()).toEqual(['Solo_P.pak'])
  })
})

describe('a link file a mod ships itself cannot reach the game\'s paks', () => {
  const planted = [GAME_PAK, `${GAME_PAK}.disabled`, 'global.utoc', '../Paks/' + GAME_PAK, 'notes.txt', 'Tool.exe', 42, null, 'Mine_P.pak']

  beforeEach(() => {
    put(path.join(modsPaks, 'Mine_P.pak'), 'MINE')
    put(path.join(modsPaks, 'notes.txt'), 'notes')
    put(path.join(paksRoot, 'global.utoc'), 'GAME TOC')
    luaMod('Planted', planted)
  })

  it('removing the mod leaves the game\'s paks and other files alone, and takes its real pak', async () => {
    await call('mods:remove', 'Planted')
    expect(fs.readFileSync(path.join(paksRoot, GAME_PAK), 'utf8')).toBe('THE GAME')
    expect(fs.existsSync(path.join(paksRoot, 'global.utoc'))).toBe(true)
    expect(modPaks()).toEqual(['notes.txt'])
  })

  it('switching the mod off does not switch the game\'s pak off', async () => {
    await call('mods:toggle', 'Planted')
    expect(fs.existsSync(path.join(paksRoot, GAME_PAK))).toBe(true)
    expect(fs.existsSync(path.join(paksRoot, `${GAME_PAK}.disabled`))).toBe(false)
    expect(fs.existsSync(path.join(paksRoot, 'global.utoc'))).toBe(true)
    expect(modPaks()).toEqual(['Mine_P.pak.disabled', 'notes.txt'])
  })

  it('readLinkedPaks hands back only flat names of mod pak files', () => {
    expect(readLinkedPaks(path.join(ue4ssMods, 'Planted'))).toEqual(['Mine_P.pak'])
    luaMod('Family', ['A_P.pak', 'A_P.ucas', 'A_P.utoc', 'A_P.PAK.disabled'])
    expect(readLinkedPaks(path.join(ue4ssMods, 'Family'))).toEqual(['A_P.pak', 'A_P.ucas', 'A_P.utoc', 'A_P.PAK'])
    luaMod('NoLink')
    expect(readLinkedPaks(path.join(ue4ssMods, 'NoLink'))).toEqual([])
    put(path.join(ue4ssMods, 'Broken', '_hzmm_link.json'), '{ not json')
    expect(readLinkedPaks(path.join(ue4ssMods, 'Broken'))).toEqual([])
    expect(readLinkedPaks(path.join(ue4ssMods, 'mods.txt'))).toEqual([])
  })

  it('isGamePak knows the game\'s own files', () => {
    for (const name of [GAME_PAK, 'pakchunk1-WindowsNoEditor.utoc', 'PAKCHUNK0.pak', 'global.ucas', 'Global.utoc']) expect(isGamePak(name), name).toBe(true)
    for (const name of ['Cool_P.pak', 'z1_Cool_P.pak', 'MyPakchunk_P.pak']) expect(isGamePak(name), name).toBe(false)
  })
})
