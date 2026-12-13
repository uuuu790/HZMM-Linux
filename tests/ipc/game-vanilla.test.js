import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { disableModsOnDisk, restoreModsOnDisk } from '../../src/main/ipc/game'
import { pruneAutoBackups } from '../../src/main/ipc/saves'

let root, paksA, paksB, ue4ss

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-vanilla-'))
  paksA = path.join(root, 'PaksA')
  paksB = path.join(root, 'PaksB')
  ue4ss = path.join(root, 'Mods')
  for (const d of [paksA, paksB, ue4ss]) fs.mkdirSync(d, { recursive: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

const P = () => ({ paksPaths: [paksA, paksB], ue4ssModsPath: ue4ss })

function makeUe4ssMod(name, enabled) {
  const dir = path.join(ue4ss, name)
  fs.mkdirSync(dir, { recursive: true })
  if (enabled) fs.writeFileSync(path.join(dir, 'enabled.txt'), '', 'utf-8')
  return dir
}

describe('disableModsOnDisk', () => {
  it('disables enabled PAK and UE4SS mods and returns the restore entries', () => {
    fs.writeFileSync(path.join(paksB, 'CoolMod_P.pak'), 'x')
    makeUe4ssMod('CoolLua', true)
    fs.writeFileSync(path.join(ue4ss, 'mods.txt'), 'CoolLua : 1\n', 'utf-8')

    const disabled = disableModsOnDisk(P(), [
      { type: 'PAK', filename: 'CoolMod_P.pak', enabled: true },
      { type: 'UE4SS', filename: 'CoolLua', enabled: true },
    ])

    expect(disabled).toEqual([
      { type: 'PAK', filename: 'CoolMod_P.pak' },
      { type: 'UE4SS', filename: 'CoolLua' },
    ])
    expect(fs.existsSync(path.join(paksB, 'CoolMod_P.pak.disabled'))).toBe(true)
    expect(fs.existsSync(path.join(paksB, 'CoolMod_P.pak'))).toBe(false)
    expect(fs.existsSync(path.join(ue4ss, 'CoolLua', 'enabled.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(ue4ss, 'mods.txt'), 'utf-8')).toContain('CoolLua : 0')
  })

  it('skips already-disabled, missing, and unsafe entries', () => {
    fs.writeFileSync(path.join(paksA, 'Off.pak.disabled'), 'x')
    const disabled = disableModsOnDisk(P(), [
      { type: 'PAK', filename: 'Off.pak.disabled', enabled: false },
      { type: 'PAK', filename: 'Ghost.pak', enabled: true },
      { type: 'PAK', filename: '../evil.pak', enabled: true },
      null,
    ])
    expect(disabled).toEqual([])
    expect(fs.existsSync(path.join(paksA, 'Off.pak.disabled'))).toBe(true)
  })
})

describe('restoreModsOnDisk', () => {
  it('round-trips a disable → restore back to the original state', () => {
    fs.writeFileSync(path.join(paksA, 'CoolMod_P.pak'), 'x')
    makeUe4ssMod('CoolLua', true)
    fs.writeFileSync(path.join(ue4ss, 'mods.txt'), 'CoolLua : 1\n', 'utf-8')

    const entries = disableModsOnDisk(P(), [
      { type: 'PAK', filename: 'CoolMod_P.pak', enabled: true },
      { type: 'UE4SS', filename: 'CoolLua', enabled: true },
    ])
    const restored = restoreModsOnDisk(P(), entries)

    expect(restored).toBe(2)
    expect(fs.existsSync(path.join(paksA, 'CoolMod_P.pak'))).toBe(true)
    expect(fs.existsSync(path.join(paksA, 'CoolMod_P.pak.disabled'))).toBe(false)
    expect(fs.existsSync(path.join(ue4ss, 'CoolLua', 'enabled.txt'))).toBe(true)
    expect(fs.readFileSync(path.join(ue4ss, 'mods.txt'), 'utf-8')).toContain('CoolLua : 1')
  })

  it('tolerates entries whose files vanished (mod removed while playing)', () => {
    makeUe4ssMod('StillHere', false)
    const restored = restoreModsOnDisk(P(), [
      { type: 'PAK', filename: 'Gone.pak' },
      { type: 'UE4SS', filename: 'AlsoGone' },
      { type: 'UE4SS', filename: 'StillHere' },
    ])
    expect(restored).toBe(1)
    expect(fs.existsSync(path.join(ue4ss, 'StillHere', 'enabled.txt'))).toBe(true)
  })
})

describe('pruneAutoBackups', () => {
  it('keeps the newest N auto-backups and never touches manual ones', () => {
    const backupDir = path.join(root, 'backups')
    fs.mkdirSync(backupDir, { recursive: true })
    for (let i = 1; i <= 7; i++) {
      fs.mkdirSync(path.join(backupDir, `save_backup_auto_2026-07-0${i}T00-00-00`), { recursive: true })
    }
    fs.mkdirSync(path.join(backupDir, 'save_backup_2026-07-01T00-00-00'), { recursive: true })

    const pruned = pruneAutoBackups(backupDir, 5)

    expect(pruned).toBe(2)
    const left = fs.readdirSync(backupDir).sort()
    expect(left).toContain('save_backup_2026-07-01T00-00-00')
    expect(left.filter(d => d.startsWith('save_backup_auto_'))).toHaveLength(5)
    // the two OLDEST auto dirs are the ones that went
    expect(left).not.toContain('save_backup_auto_2026-07-01T00-00-00')
    expect(left).not.toContain('save_backup_auto_2026-07-02T00-00-00')
  })

  it('returns 0 when the backup dir does not exist', () => {
    expect(pruneAutoBackups(path.join(root, 'nope'), 5)).toBe(0)
  })
})

// Review 2026-12-03 (Codex), finding 14: a mod that is on through mods.txt
// alone was skipped, so a "vanilla" launch still ran it.
describe('vanilla launch and a mod enabled in the registry alone', () => {
  const readRegistry = () => fs.readFileSync(path.join(ue4ss, 'mods.txt'), 'utf-8')

  it('switches it off, and puts it back as it was: on in the registry, without a marker', () => {
    makeUe4ssMod('HandMade', false)
    makeUe4ssMod('Marked', true)
    makeUe4ssMod('AlreadyOff', false)
    fs.writeFileSync(path.join(ue4ss, 'mods.txt'), 'HandMade : 1\nMarked : 1\nAlreadyOff : 0\nKeybinds : 1\n', 'utf-8')

    // The Library lists all three; the first two as on.
    const entries = disableModsOnDisk(P(), [
      { type: 'UE4SS', filename: 'HandMade', enabled: true },
      { type: 'UE4SS', filename: 'Marked', enabled: true },
      { type: 'UE4SS', filename: 'AlreadyOff', enabled: true },
    ])

    expect(entries).toEqual([
      { type: 'UE4SS', filename: 'HandMade', marker: false },
      { type: 'UE4SS', filename: 'Marked' },
    ])
    expect(readRegistry()).toBe('HandMade : 0\nMarked : 0\nAlreadyOff : 0\nKeybinds : 1\n')
    expect(fs.existsSync(path.join(ue4ss, 'Marked', 'enabled.txt'))).toBe(false)

    expect(restoreModsOnDisk(P(), entries)).toBe(2)
    expect(readRegistry()).toBe('HandMade : 1\nMarked : 1\nAlreadyOff : 0\nKeybinds : 1\n')
    expect(fs.existsSync(path.join(ue4ss, 'HandMade', 'enabled.txt'))).toBe(false)
    expect(fs.existsSync(path.join(ue4ss, 'Marked', 'enabled.txt'))).toBe(true)
  })

  it('when the registry cannot be written on the way back, the marker brings the mod back on', () => {
    makeUe4ssMod('HandMade', false)
    fs.writeFileSync(path.join(ue4ss, 'mods.txt'), 'HandMade : 1\n', 'utf-8')
    const entries = disableModsOnDisk(P(), [{ type: 'UE4SS', filename: 'HandMade', enabled: true }])
    expect(entries).toEqual([{ type: 'UE4SS', filename: 'HandMade', marker: false }])

    const rename = fs.renameSync
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === 'mods.txt') throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      return rename(from, to)
    })
    try {
      expect(restoreModsOnDisk(P(), entries)).toBe(1)
    } finally {
      spy.mockRestore()
    }
    // Still "HandMade : 0" in the file, so without the marker it would have stayed off.
    expect(readRegistry()).toBe('HandMade : 0\n')
    expect(fs.existsSync(path.join(ue4ss, 'HandMade', 'enabled.txt'))).toBe(true)
  })

  it('a mod that cannot be switched off for a vanilla launch is not listed for the restore', () => {
    makeUe4ssMod('HandMade', false)
    fs.writeFileSync(path.join(ue4ss, 'mods.txt'), 'HandMade : 1\n', 'utf-8')
    const rename = fs.renameSync
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === 'mods.txt') throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      return rename(from, to)
    })
    try {
      expect(disableModsOnDisk(P(), [{ type: 'UE4SS', filename: 'HandMade', enabled: true }])).toEqual([])
    } finally {
      spy.mockRestore()
    }
    expect(readRegistry()).toBe('HandMade : 1\n')
  })

  it('reads mods.json the same way', () => {
    makeUe4ssMod('HandMade', false)
    const json = path.join(ue4ss, 'mods.json')
    fs.writeFileSync(json, JSON.stringify([{ mod_name: 'HandMade', mod_enabled: true }, { mod_name: 'Keybinds', mod_enabled: true }]), 'utf-8')

    const entries = disableModsOnDisk(P(), [{ type: 'UE4SS', filename: 'HandMade', enabled: true }])
    expect(entries).toEqual([{ type: 'UE4SS', filename: 'HandMade', marker: false }])
    expect(JSON.parse(fs.readFileSync(json, 'utf-8'))[0]).toEqual({ mod_name: 'HandMade', mod_enabled: false })

    restoreModsOnDisk(P(), entries)
    expect(JSON.parse(fs.readFileSync(json, 'utf-8'))[0]).toEqual({ mod_name: 'HandMade', mod_enabled: true })
  })
})
