import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { syncUe4ssModRegistry, removeFromUe4ssModRegistry, mergeModsTxt, mergeModsJson } from '../../src/main/ipc/mods-registry'
import fs from 'fs'
import path from 'path'
import os from 'os'

let tempDir

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-test-'))
})

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('syncUe4ssModRegistry — mods.txt', () => {
  it('adds enabled mod to mods.txt', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.txt'), 'ExistingMod : 1\n')
    syncUe4ssModRegistry(tempDir, 'NewMod', true)
    const content = fs.readFileSync(path.join(tempDir, 'mods.txt'), 'utf-8')
    expect(content).toContain('NewMod : 1')
    expect(content).toContain('ExistingMod : 1')
  })

  it('updates existing mod entry to disabled', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.txt'), 'MyMod : 1\n')
    syncUe4ssModRegistry(tempDir, 'MyMod', false)
    const content = fs.readFileSync(path.join(tempDir, 'mods.txt'), 'utf-8')
    expect(content).toContain('MyMod : 0')
    expect(content).not.toContain('MyMod : 1')
  })

  it('updates existing mod entry to enabled', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.txt'), 'MyMod : 0\n')
    syncUe4ssModRegistry(tempDir, 'MyMod', true)
    const content = fs.readFileSync(path.join(tempDir, 'mods.txt'), 'utf-8')
    expect(content).toContain('MyMod : 1')
  })

  it('does not add disabled mod if not already in file', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.txt'), 'OtherMod : 1\n')
    syncUe4ssModRegistry(tempDir, 'NewMod', false)
    const content = fs.readFileSync(path.join(tempDir, 'mods.txt'), 'utf-8')
    expect(content).not.toContain('NewMod')
  })

  it('inserts before keybinds comment if present', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.txt'), 'ExistingMod : 1\n; shared keybinds\nKeybindMod : 1\n')
    syncUe4ssModRegistry(tempDir, 'NewMod', true)
    const content = fs.readFileSync(path.join(tempDir, 'mods.txt'), 'utf-8')
    const newModPos = content.indexOf('NewMod : 1')
    const keybindPos = content.indexOf('; shared keybinds')
    expect(newModPos).toBeLessThan(keybindPos)
  })

  it('does nothing if mods.txt does not exist', () => {
    // Should not throw
    syncUe4ssModRegistry(tempDir, 'MyMod', true)
    expect(fs.existsSync(path.join(tempDir, 'mods.txt'))).toBe(false)
  })

  it('handles mod names with special regex characters', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.txt'), 'Mod(v1.0) : 1\n')
    syncUe4ssModRegistry(tempDir, 'Mod(v1.0)', false)
    const content = fs.readFileSync(path.join(tempDir, 'mods.txt'), 'utf-8')
    expect(content).toContain('Mod(v1.0) : 0')
  })
})

describe('syncUe4ssModRegistry — mods.json', () => {
  it('adds enabled mod to mods.json', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.json'), '[]')
    syncUe4ssModRegistry(tempDir, 'NewMod', true)
    const mods = JSON.parse(fs.readFileSync(path.join(tempDir, 'mods.json'), 'utf-8'))
    expect(mods).toContainEqual({ mod_name: 'NewMod', mod_enabled: true })
  })

  it('updates existing mod in mods.json', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.json'), '[{"mod_name":"MyMod","mod_enabled":true}]')
    syncUe4ssModRegistry(tempDir, 'MyMod', false)
    const mods = JSON.parse(fs.readFileSync(path.join(tempDir, 'mods.json'), 'utf-8'))
    expect(mods[0].mod_enabled).toBe(false)
  })

  it('does not add disabled mod if not already present', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.json'), '[]')
    syncUe4ssModRegistry(tempDir, 'MyMod', false)
    const mods = JSON.parse(fs.readFileSync(path.join(tempDir, 'mods.json'), 'utf-8'))
    expect(mods).toEqual([])
  })
})

describe('removeFromUe4ssModRegistry', () => {
  it('removes mod line from mods.txt', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.txt'), 'KeepMod : 1\nRemoveMod : 1\nOtherMod : 0\n')
    removeFromUe4ssModRegistry(tempDir, 'RemoveMod')
    const content = fs.readFileSync(path.join(tempDir, 'mods.txt'), 'utf-8')
    expect(content).not.toContain('RemoveMod')
    expect(content).toContain('KeepMod : 1')
    expect(content).toContain('OtherMod : 0')
  })

  it('removes mod from mods.json', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.json'), '[{"mod_name":"Keep","mod_enabled":true},{"mod_name":"Remove","mod_enabled":false}]')
    removeFromUe4ssModRegistry(tempDir, 'Remove')
    const mods = JSON.parse(fs.readFileSync(path.join(tempDir, 'mods.json'), 'utf-8'))
    expect(mods).toHaveLength(1)
    expect(mods[0].mod_name).toBe('Keep')
  })

  it('does nothing if mod not found', () => {
    fs.writeFileSync(path.join(tempDir, 'mods.txt'), 'OnlyMod : 1\n')
    fs.writeFileSync(path.join(tempDir, 'mods.json'), '[{"mod_name":"OnlyMod","mod_enabled":true}]')
    removeFromUe4ssModRegistry(tempDir, 'NonExistent')
    expect(fs.readFileSync(path.join(tempDir, 'mods.txt'), 'utf-8')).toContain('OnlyMod : 1')
    const mods = JSON.parse(fs.readFileSync(path.join(tempDir, 'mods.json'), 'utf-8'))
    expect(mods).toHaveLength(1)
  })
})

// A UE4SS reinstall lands the release's stock mods.txt / mods.json over the
// player's Mods folder (2026-11-30, "UE4SS needs repair"): the player's
// entries must survive, merged into the stock file.
describe('mergeModsTxt — the player\'s mods.txt into a release\'s stock one', () => {
  const STOCK = [
    'CheatManagerEnablerMod : 1',
    'ConsoleEnablerMod : 1',
    'BPModLoaderMod : 1',
    '',
    '; Built-in keybinds, do not move up!',
    'Keybinds : 1',
    '',
  ].join('\r\n')

  it('keeps the stock order and comments, takes the player\'s values, adds the player\'s mods before the keybinds', () => {
    const player = 'ConsoleEnablerMod : 0\nMyMod : 1\nOtherMod : 0\nKeybinds : 1\n'
    expect(mergeModsTxt(player, STOCK)).toBe([
      'CheatManagerEnablerMod : 1',
      'ConsoleEnablerMod : 0',
      'BPModLoaderMod : 1',
      '',
      'MyMod : 1',
      'OtherMod : 0',
      '; Built-in keybinds, do not move up!',
      'Keybinds : 1',
      '',
    ].join('\r\n'))
  })

  it('matches names case-insensitively and keeps the stock spelling', () => {
    const merged = mergeModsTxt('bpmodloadermod : 0\n', STOCK)
    expect(merged).toContain('BPModLoaderMod : 0')
    expect(merged).not.toMatch(/^bpmodloadermod/m)
  })

  it('without a keybinds line, appends after the last entry', () => {
    expect(mergeModsTxt('MyMod : 1\n', 'A : 1\nB : 0\n\n')).toBe('A : 1\nB : 0\nMyMod : 1\n\n')
  })

  it('the same file merged into itself is unchanged', () => {
    expect(mergeModsTxt(STOCK, STOCK)).toBe(STOCK)
  })
})

describe('mergeModsJson — the player\'s mods.json into a release\'s stock one', () => {
  const STOCK = JSON.stringify([
    { mod_name: 'ConsoleEnablerMod', mod_enabled: true },
    { mod_name: 'BPModLoaderMod', mod_enabled: true },
    { mod_name: 'Keybinds', mod_enabled: true },
  ])

  it('keeps the stock entries, takes the player\'s values, adds the player\'s mods before Keybinds', () => {
    const player = JSON.stringify([
      { mod_name: 'ConsoleEnablerMod', mod_enabled: false },
      { mod_name: 'MyMod', mod_enabled: true },
    ])
    expect(JSON.parse(mergeModsJson(player, STOCK))).toEqual([
      { mod_name: 'ConsoleEnablerMod', mod_enabled: false },
      { mod_name: 'BPModLoaderMod', mod_enabled: true },
      { mod_name: 'MyMod', mod_enabled: true },
      { mod_name: 'Keybinds', mod_enabled: true },
    ])
  })

  it('a broken file on either side leaves the other as it is', () => {
    expect(mergeModsJson('{not json', STOCK)).toBe(STOCK)
    expect(mergeModsJson(STOCK, '{not json')).toBe(STOCK)
    expect(mergeModsJson('{"a":1}', STOCK)).toBe(STOCK)
  })
})

// Review 2026-11-30 (Codex), finding 8: lines the Library reads as enabled must survive the merge.
describe('mergeModsTxt — comments and repeated names', () => {
  const STOCK = 'BPModLoaderMod : 1\n\n; Built-in keybinds, do not move up!\nKeybinds : 1\n'

  it('keeps an entry with a trailing comment, as the player wrote it', () => {
    const merged = mergeModsTxt('Camera : 1 ; photo mode\nBPModLoaderMod : 0 ; off for now\n', STOCK)
    expect(merged).toContain('Camera : 1 ; photo mode')
    expect(merged).toContain('BPModLoaderMod : 0 ; off for now')
  })

  it('a name listed twice keeps its enabled line, once', () => {
    const merged = mergeModsTxt('Camera : 0\nCamera : 1\n', STOCK)
    expect(merged.match(/^Camera : \d/gm)).toEqual(['Camera : 1'])
  })
})

// Review 2026-11-30, third pass (Codex), finding 6.
it('mergeModsTxt: a name the stock file lists twice takes the player\'s value on both lines', () => {
  const merged = mergeModsTxt('Camera : 0\n', 'Camera : 1\nOther : 1\nCamera : 1\n')
  expect(merged.match(/^Camera : \d/gm)).toEqual(['Camera : 0', 'Camera : 0'])
})
