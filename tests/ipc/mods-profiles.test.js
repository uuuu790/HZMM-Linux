import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// Profiles carry a snapshot of the mods' settings files, and a profile can be
// imported from a file somebody else made. Putting a snapshot back may only
// ever write text into a settings file of an installed mod: never a script,
// never a file of UE4SS's own mods, never outside the mod's folder. Real
// folders throughout, laid out like a game with UE4SS.

const store = vi.hoisted(() => ({ gamePath: '' }))
vi.mock('../../src/main/services/config-store', () => ({
  default: { get: (k, d = null) => (k === 'gamePath' ? store.gamePath : d), set: () => {}, getConfigDir: () => store.gamePath },
}))

const log = vi.hoisted(() => ({ lines: [] }))
vi.mock('../../src/main/services/logger', () => ({
  default: {
    info: (m) => log.lines.push(['info', String(m)]),
    warn: (m) => log.lines.push(['warn', String(m)]),
    error: (m) => log.lines.push(['error', String(m)]),
  },
}))

const handlers = vi.hoisted(() => new Map())
vi.mock('electron', () => ({
  ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
}))

const { registerModsProfilesIpc } = await import('../../src/main/ipc/mods-profiles')
const { isConfigFileName } = await import('../../src/main/ipc/mods-config')
const { luaHoldsCode } = await import('../../src/main/services/lua-syntax')

const onWindows = process.platform === 'win32'
const call = (channel, ...args) => handlers.get(channel)(null, ...args)
let root, mods

/** Writes a file under the UE4SS Mods folder; rel uses '/'. */
function put(rel, content = rel) {
  const file = path.join(mods, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}
const read = (rel) => fs.readFileSync(path.join(mods, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(mods, rel))
const warnings = () => log.lines.filter(([level]) => level === 'warn').map(([, text]) => text)

const MAIN_LUA = 'print("the mod itself")\n'
const DATA_LUA = 'local Config = {\n  Radius = 500,\n  Enabled = true,\n  Key = Key.F5,\n}\nreturn Config\n'

beforeEach(() => {
  handlers.clear()
  log.lines.length = 0
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-profiles-'))
  store.gamePath = root
  const ue4ss = path.join(root, 'HumanitZ', 'Binaries', 'Win64', 'ue4ss')
  mods = path.join(ue4ss, 'Mods')
  fs.mkdirSync(mods, { recursive: true })
  fs.writeFileSync(path.join(ue4ss, 'UE4SS.dll'), 'core')
  // An installed Lua mod with settings of each kind.
  put('Cool/Scripts/main.lua', MAIN_LUA)
  put('Cool/enabled.txt', '')
  put('Cool/config.lua', DATA_LUA)
  put('Cool/settings.ini', '[General]\nSpeed=1\n')
  put('Cool/data/options.json', '{"a":1}')
  put('Cool/notes.txt', 'read me')
  // UE4SS's own shared library, which every Lua mod loads.
  put('shared/UEHelpers/UEHelpers.lua', 'return {}\n')
  put('shared/UEHelpers/config.lua', 'return { stock = true }\n')
  registerModsProfilesIpc()
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a profile taken here goes back the way it was', () => {
  it('puts every settings file of the snapshot back', () => {
    const snapshot = call('profiles:snapshot-configs')
    expect(Object.keys(snapshot)).toEqual(['Cool'])
    expect(Object.keys(snapshot.Cool).sort()).toEqual(['config.lua', 'data/options.json', 'settings.ini'])

    put('Cool/config.lua', 'return { Radius = 1 }\n')
    put('Cool/settings.ini', '[General]\nSpeed=9\n')
    put('Cool/data/options.json', '{"a":2}')

    expect(call('profiles:restore-configs', snapshot)).toBe(true)
    expect(read('Cool/config.lua')).toBe(DATA_LUA)
    expect(read('Cool/settings.ini')).toBe('[General]\nSpeed=1\n')
    expect(read('Cool/data/options.json')).toBe('{"a":1}')
    expect(warnings()).toEqual([])
  })

  it('only ever collects files the restore accepts by name', () => {
    put('Other/Scripts/main.lua', MAIN_LUA)
    put('Other/Scripts/lib/config.lua', 'return {}\n')
    put('Other/my_config.txt', 'x=1')
    put('Other/layout.xml', '<a/>')
    const snapshot = call('profiles:snapshot-configs')
    for (const files of Object.values(snapshot)) {
      for (const rel of Object.keys(files)) expect(isConfigFileName(path.basename(rel)), rel).toBe(true)
    }
    expect(Object.keys(snapshot.Other).sort()).toEqual(['Scripts/lib/config.lua', 'layout.xml', 'my_config.txt'])
  })

  it('skips a mod that is not installed here and still restores the others', () => {
    const snapshot = { Gone: { 'config.ini': 'x=1' }, Cool: { 'settings.ini': 'restored' } }
    expect(call('profiles:restore-configs', snapshot)).toBe(true)
    expect(exists('Gone')).toBe(false)
    expect(read('Cool/settings.ini')).toBe('restored')
  })
})

describe('a profile from somebody else cannot change what a mod runs', () => {
  it('never writes a script, a dll or one of HZMM\'s markers', () => {
    const planted = 'os.execute("calc")'
    call('profiles:restore-configs', {
      Cool: {
        'Scripts/main.lua': planted,
        'main.lua': planted,
        'Scripts/helper.lua': planted,
        'dlls/main.dll': planted,
        'enabled.txt': planted,
        '_hzmm_link.json': '{"pakFiles":["pakchunk0-WindowsNoEditor.pak"]}',
        'notes.txt': planted,
        'run.bat': planted,
        'settings.ini': 'kept going',
      },
    })
    expect(read('Cool/Scripts/main.lua')).toBe(MAIN_LUA)
    expect(read('Cool/enabled.txt')).toBe('')
    expect(read('Cool/notes.txt')).toBe('read me')
    for (const rel of ['Cool/main.lua', 'Cool/Scripts/helper.lua', 'Cool/dlls/main.dll', 'Cool/_hzmm_link.json', 'Cool/run.bat']) {
      expect(exists(rel), rel).toBe(false)
    }
    // The one real settings file of that profile still went in.
    expect(read('Cool/settings.ini')).toBe('kept going')
    expect(warnings().filter(w => w.includes('left out')).length).toBeGreaterThanOrEqual(8)
  })

  it.each([
    ['a call', 'os.execute("calc")\nreturn {}\n'],
    ['a call inside a value', 'return { Radius = tonumber("5") }\n'],
    ['a function', 'local Config = { run = function() end }\nreturn Config\n'],
    ['a loop', 'local t = {}\nfor i = 1, 3 do t[i] = i end\nreturn t\n'],
    ['the search path of require', 'package.path = "\\\\\\\\host\\\\share\\\\?.lua"\nreturn {}\n'],
    ['the search path through another name', 'local p = package\np.path = "x"\nreturn {}\n'],
    ['the search path through _G', '_G.package.path = "x"\nreturn {}\n'],
    ['a replaced global', 'require = 1\nreturn {}\n'],
    ['a value put into UE4SS\'s key table', 'Key.F5 = 0\nreturn {}\n'],
    ['a value put into the key table by index', 'ModifierKey["CONTROL"] = 0\nreturn {}\n'],
    ['a value put deeper into the key table', 'Key.F5.code = 0\nreturn {}\n'],
    ['text that is not Lua', 'this is } not lua'],
  ])('leaves out a Lua settings file that holds %s', (_what, text) => {
    call('profiles:restore-configs', { Cool: { 'config.lua': text, 'settings.ini': 'still written' } })
    expect(read('Cool/config.lua')).toBe(DATA_LUA)
    expect(read('Cool/settings.ini')).toBe('still written')
    expect(warnings().some(w => w.includes('Cool/config.lua') && w.includes('may only hold values'))).toBe(true)
  })

  it.each([
    ['a returned table', 'return {\n  Radius = 750,\n  Names = { "a", "b" },\n  ["odd key"] = -1.5,\n}\n'],
    ['a local table and its fields', 'local Config = {}\nConfig.Radius = 750\nConfig.Keys = { Open = Key.F5, Mod = ModifierKey.CONTROL }\nreturn Config\n'],
    ['plain global values', 'Radius = 750\nEnabled = not false\nLabel = "a" .. "b"\n'],
  ])('writes a Lua settings file that is %s', (_what, text) => {
    call('profiles:restore-configs', { Cool: { 'config.lua': text } })
    expect(read('Cool/config.lua')).toBe(text)
    expect(warnings()).toEqual([])
  })

  it('never replaces a Lua file that holds code, even with values and under a settings name', () => {
    // A helper the mod calls, named like a settings file.
    const HELPER = 'local M = {}\nfunction M.migrate(old) return old end\nreturn M\n'
    put('Cool/config_migrate.lua', HELPER)
    call('profiles:restore-configs', { Cool: { 'config_migrate.lua': 'return { migrated = true }\n', 'config.lua': 'return { Radius = 9 }\n', 'config_new.lua': 'return { fresh = 1 }\n' } })
    expect(read('Cool/config_migrate.lua')).toBe(HELPER)
    expect(warnings().some(w => w.includes('Cool/config_migrate.lua') && w.includes('holds code'))).toBe(true)
    // A settings file that holds values is replaced as before, and one that is not there yet is written.
    expect(read('Cool/config.lua')).toBe('return { Radius = 9 }\n')
    expect(read('Cool/config_new.lua')).toBe('return { fresh = 1 }\n')
  })

  it('still replaces a settings file that is broken, or that names a global of its mod', () => {
    // What a profile is for: getting back to settings that worked.
    put('Cool/config.lua', 'return { Radius = \n')
    put('Cool/keys_config.lua', 'return { Mode = CoolModes.Fast, Open = Key.F5 }\n')
    call('profiles:restore-configs', { Cool: { 'config.lua': 'return { Radius = 9 }\n', 'keys_config.lua': 'return { Open = Key.F6 }\n' } })
    expect(read('Cool/config.lua')).toBe('return { Radius = 9 }\n')
    expect(read('Cool/keys_config.lua')).toBe('return { Open = Key.F6 }\n')
    expect(warnings()).toEqual([])
  })

  it.each([
    ['a function', 'local M = {}\nfunction M.run() end\nreturn M\n', true],
    ['a call', 'local json = require("json")\nreturn {}\n', true],
    ['a call without parentheses', 'print "hi"\n', true],
    ['a loop', 'local t = {}\nfor i = 1, 3 do t[i] = i end\nreturn t\n', true],
    ['a condition', 'local t = {}\nif t then t.a = 1 end\nreturn t\n', true],
    ['code in Lua 5.4 syntax the parser does not know', 'local x <const> = 1\nlocal function f() return x end\nreturn f\n', true],
    ['values only', 'local Config = { Radius = 500, Names = { "a" }, Key = Key.F5 }\nConfig.Mode = Modes.Fast\nreturn Config\n', false],
    ['a broken table', 'return { Radius = \n', false],
    ['nothing', '', false],
  ])('luaHoldsCode: %s', (_what, text, expected) => {
    expect(luaHoldsCode(text)).toBe(expected)
  })

  it('never writes into UE4SS\'s own mods, whatever the name\'s case', () => {
    call('profiles:restore-configs', {
      shared: { 'UEHelpers/config.lua': 'return { planted = true }\n' },
      SHARED: { 'UEHelpers/config.lua': 'return { planted = true }\n' },
      Keybinds: { 'config.ini': 'x=1' },
    })
    expect(read('shared/UEHelpers/config.lua')).toBe('return { stock = true }\n')
    expect(exists('Keybinds')).toBe(false)
  })

  it('never leaves the mod\'s folder', () => {
    put('Victim/Scripts/main.lua', MAIN_LUA)
    put('Victim/config.ini', 'mine')
    call('profiles:restore-configs', {
      Cool: {
        '../Victim/config.ini': 'crossed',
        '..\\Victim\\config.ini': 'crossed',
        '../../config.ini': 'crossed',
        'C:/Windows/Temp/hzmm-config.ini': 'crossed',
      },
      '../Mods/Victim': { 'config.ini': 'crossed' },
      'Cool/../Victim': { 'config.ini': 'crossed' },
    })
    expect(read('Victim/config.ini')).toBe('mine')
    expect(fs.existsSync(path.join(mods, '..', 'config.ini'))).toBe(false)
  })

  it.runIf(onWindows)('does not follow a folder junction out of the mod folder', () => {
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'config.ini'), 'the player\'s own file')
    fs.symlinkSync(outside, path.join(mods, 'Cool', 'linked'), 'junction')

    call('profiles:restore-configs', { Cool: { 'linked/config.ini': 'crossed', 'linked/new.ini': 'crossed', 'settings.ini': 'fine' } })

    expect(fs.readFileSync(path.join(outside, 'config.ini'), 'utf8')).toBe('the player\'s own file')
    expect(fs.existsSync(path.join(outside, 'new.ini'))).toBe(false)
    expect(read('Cool/settings.ini')).toBe('fine')
    expect(warnings().some(w => w.includes('leads outside the mod folder'))).toBe(true)
  })

  it('leaves out content that is not text, and goes on', () => {
    call('profiles:restore-configs', {
      Cool: { 'settings.ini': { toString: () => 'object' }, 'data/options.json': 42, 'extra.cfg': 'written' },
      Broken: null,
      Listy: ['a'],
    })
    expect(read('Cool/settings.ini')).toBe('[General]\nSpeed=1\n')
    expect(read('Cool/data/options.json')).toBe('{"a":1}')
    expect(read('Cool/extra.cfg')).toBe('written')
    expect(warnings().filter(w => w.includes('its content is not text'))).toHaveLength(2)
  })

  it('a file that cannot be written does not stop the rest, and leaves no temp file', () => {
    // A folder sits where the settings file would go.
    fs.mkdirSync(path.join(mods, 'Cool', 'blocked.ini'))
    expect(call('profiles:restore-configs', { Cool: { 'blocked.ini': 'x', 'settings.ini': 'after it' } })).toBe(true)
    expect(read('Cool/settings.ini')).toBe('after it')
    expect(fs.statSync(path.join(mods, 'Cool', 'blocked.ini')).isDirectory()).toBe(true)
    expect(exists('Cool/blocked.ini.tmp')).toBe(false)
    expect(warnings().some(w => w.includes('Cool/blocked.ini'))).toBe(true)
  })
})

describe('what counts as a settings file', () => {
  it.each(['config.lua', 'MyConfig.LUA', 'settings.ini', 'a.cfg', 'a.conf', 'a.json', 'a.toml', 'a.yaml', 'a.yml', 'a.xml', 'config.txt', 'hzmm.config.json'])(
    'accepts %s', (name) => { expect(isConfigFileName(name)).toBe(true) })
  it.each(['main.lua', 'helper.lua', 'notes.txt', 'enabled.txt', 'Enabled.TXT', '_hzmm_link.json', 'main.dll', 'run.bat', 'config', 'config.lua.exe', 'a.pak'])(
    'refuses %s', (name) => { expect(isConfigFileName(name)).toBe(false) })
})
