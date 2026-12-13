import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// The Library's switch on a UE4SS mod (mods:toggle). UE4SS loads a mod that
// has an enabled.txt marker, and also one that mods.txt / mods.json lists as
// enabled — the way a mod installed by hand usually is. The Library shows both
// as on; the switch looked at the marker alone, so the first click on such a
// mod "enabled" it (wrote a marker) and it took a second click to switch it off.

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
const { isUe4ssModEnabled, setUe4ssModEnabled } = await import('../../src/main/ipc/mods-registry')

let root, modsPaks, ue4ssMods
const call = (channel, ...args) => handlers.get(channel)(null, ...args)

function put(file, content = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
function luaMod(name, { marker = false } = {}) {
  put(path.join(ue4ssMods, name, 'Scripts', 'main.lua'), `-- ${name}`)
  if (marker) put(path.join(ue4ssMods, name, 'enabled.txt'))
}
const hasMarker = (name) => fs.existsSync(path.join(ue4ssMods, name, 'enabled.txt'))
const registryTxt = () => fs.readFileSync(path.join(ue4ssMods, 'mods.txt'), 'utf8')
const shownAs = async (name) => (await call('mods:scan')).find(m => m.filename === name)?.enabled

beforeEach(() => {
  handlers.clear()
  store.data = {}
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-toggle-'))
  store.dir = path.join(root, 'config')
  fs.mkdirSync(store.dir, { recursive: true })
  const game = path.join(root, 'game')
  store.data.gamePath = game
  modsPaks = path.join(game, 'HumanitZ', 'Content', 'Paks', '~mods')
  const ue4ss = path.join(game, 'HumanitZ', 'Binaries', 'Win64', 'ue4ss')
  ue4ssMods = path.join(ue4ss, 'Mods')
  fs.mkdirSync(modsPaks, { recursive: true })
  put(path.join(ue4ss, 'UE4SS.dll'), 'core')
  registerModsIpc(null)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('mods:toggle on a mod enabled in the registry alone', () => {
  beforeEach(() => {
    luaMod('HandMade')
    put(path.join(ue4ssMods, 'mods.txt'), 'HandMade : 1\n\n; Built-in keybinds, do not move up!\nKeybinds : 1\n')
  })

  it('one click switches it off', async () => {
    expect(await shownAs('HandMade')).toBe(true)

    const result = await call('mods:toggle', 'HandMade')

    expect(result.enabled).toBe(false)
    expect(hasMarker('HandMade')).toBe(false)
    expect(registryTxt()).toContain('HandMade : 0')
    expect(await shownAs('HandMade')).toBe(false)
  })

  it('and the next click switches it back on', async () => {
    await call('mods:toggle', 'HandMade')
    const result = await call('mods:toggle', 'HandMade')
    expect(result.enabled).toBe(true)
    expect(registryTxt()).toContain('HandMade : 1')
    expect(await shownAs('HandMade')).toBe(true)
  })

  it('mods.json counts the same', async () => {
    fs.rmSync(path.join(ue4ssMods, 'mods.txt'))
    put(path.join(ue4ssMods, 'mods.json'), JSON.stringify([{ mod_name: 'HandMade', mod_enabled: true }]))
    expect((await call('mods:toggle', 'HandMade')).enabled).toBe(false)
    expect(JSON.parse(fs.readFileSync(path.join(ue4ssMods, 'mods.json'), 'utf8'))).toEqual([{ mod_name: 'HandMade', mod_enabled: false }])
  })
})

describe('what the review of the registry switch found', () => {
  beforeEach(() => { luaMod('HandMade') })
  afterEach(() => { vi.restoreAllMocks() })

  it('an indented line is the mod\'s line too', async () => {
    put(path.join(ue4ssMods, 'mods.txt'), '  HandMade : 1\nKeybinds : 1\n')
    expect(await shownAs('HandMade')).toBe(true)
    expect((await call('mods:toggle', 'HandMade')).enabled).toBe(false)
    expect(registryTxt()).toBe('HandMade : 0\nKeybinds : 1\n')
    expect(await shownAs('HandMade')).toBe(false)
  })

  it('every line of the mod is switched, whatever case it is written in', async () => {
    put(path.join(ue4ssMods, 'mods.txt'), 'handmade : 1\nHandMade : 1\nHandMadeToo : 1\n')
    expect((await call('mods:toggle', 'HandMade')).enabled).toBe(false)
    expect(registryTxt()).toBe('HandMade : 0\nHandMade : 0\nHandMadeToo : 1\n')
  })

  it('every entry of the mod in mods.json is switched', async () => {
    put(path.join(ue4ssMods, 'mods.json'), JSON.stringify([
      { mod_name: 'HandMade', mod_enabled: true }, { mod_name: 'handmade', mod_enabled: true }, { mod_name: 'Other', mod_enabled: true },
    ]))
    expect((await call('mods:toggle', 'HandMade')).enabled).toBe(false)
    expect(JSON.parse(fs.readFileSync(path.join(ue4ssMods, 'mods.json'), 'utf8')).map(m => m.mod_enabled)).toEqual([false, false, true])
  })

  it('a registry that cannot be written: the switch fails and says so, and the mod is still shown as on', async () => {
    put(path.join(ue4ssMods, 'mods.txt'), 'HandMade : 1\n')
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      // What replacing a read-only mods.txt does.
      if (path.basename(String(to)) === 'mods.txt') throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      return rename(from, to)
    })

    await expect(call('mods:toggle', 'HandMade')).rejects.toThrow(/Could not switch HandMade off/)

    vi.restoreAllMocks()
    expect(registryTxt()).toBe('HandMade : 1\n')
    expect(await shownAs('HandMade')).toBe(true)
    expect(fs.readdirSync(ue4ssMods).filter(n => n.endsWith('.tmp'))).toEqual([])
    // Once the file can be written the same click works.
    expect((await call('mods:toggle', 'HandMade')).enabled).toBe(false)
  })

  it('setUe4ssModEnabled: on always takes (the marker), also when the registry cannot be written', () => {
    put(path.join(ue4ssMods, 'mods.txt'), 'HandMade : 0\n')
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === 'mods.txt') throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      return rename(from, to)
    })
    expect(() => setUe4ssModEnabled(ue4ssMods, 'HandMade', true)).not.toThrow()
    expect(isUe4ssModEnabled(ue4ssMods, 'HandMade')).toBe(true)
    expect(hasMarker('HandMade')).toBe(true)
  })
})

describe('mods:toggle on a mod with a marker works as before', () => {
  it('off removes the marker, on writes it', async () => {
    luaMod('Marked', { marker: true })
    put(path.join(ue4ssMods, 'mods.txt'), 'Keybinds : 1\n')

    expect((await call('mods:toggle', 'Marked')).enabled).toBe(false)
    expect(hasMarker('Marked')).toBe(false)
    expect((await call('mods:toggle', 'Marked')).enabled).toBe(true)
    expect(hasMarker('Marked')).toBe(true)
    expect(registryTxt()).toContain('Marked : 1')
  })

  it('a marker and a registry entry both go off together', async () => {
    luaMod('Both', { marker: true })
    put(path.join(ue4ssMods, 'mods.txt'), 'Both : 1\nKeybinds : 1\n')
    expect((await call('mods:toggle', 'Both')).enabled).toBe(false)
    expect(hasMarker('Both')).toBe(false)
    expect(registryTxt()).toContain('Both : 0')
  })
})

describe('a hybrid\'s pak switch carries a registry-enabled UE4SS half along', () => {
  it('switching the pak off switches the linked mod off in the registry', async () => {
    luaMod('HybridLua')
    put(path.join(ue4ssMods, 'HybridLua', '_hzmm_link.json'), JSON.stringify({ pakFiles: ['Hybrid_P.pak'] }))
    put(path.join(ue4ssMods, 'mods.txt'), 'HybridLua : 1\nKeybinds : 1\n')
    put(path.join(modsPaks, 'Hybrid_P.pak'), 'PAK')

    await call('mods:toggle', 'Hybrid_P.pak')
    expect(registryTxt()).toContain('HybridLua : 0')
    expect(isUe4ssModEnabled(ue4ssMods, 'HybridLua')).toBe(false)

    await call('mods:toggle', 'Hybrid_P.pak.disabled')
    expect(isUe4ssModEnabled(ue4ssMods, 'HybridLua')).toBe(true)
  })
})

describe('isUe4ssModEnabled / setUe4ssModEnabled', () => {
  it('on by the marker, by the registry, or both; off only when neither says on', () => {
    luaMod('A', { marker: true })
    luaMod('B')
    luaMod('C')
    put(path.join(ue4ssMods, 'mods.txt'), 'B : 1\nC : 0\n')
    expect(isUe4ssModEnabled(ue4ssMods, 'A')).toBe(true)
    expect(isUe4ssModEnabled(ue4ssMods, 'B')).toBe(true)
    expect(isUe4ssModEnabled(ue4ssMods, 'C')).toBe(false)
    expect(isUe4ssModEnabled(ue4ssMods, 'B', new Set())).toBe(false)

    setUe4ssModEnabled(ue4ssMods, 'B', false)
    setUe4ssModEnabled(ue4ssMods, 'A', false)
    expect(isUe4ssModEnabled(ue4ssMods, 'A')).toBe(false)
    expect(isUe4ssModEnabled(ue4ssMods, 'B')).toBe(false)
    // Switching off never adds an entry for a mod the registry did not list.
    expect(registryTxt()).toBe('B : 0\nC : 0\n')
  })
})
