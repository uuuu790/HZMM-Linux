import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { sevenZipPath } from '../../src/main/services/seven-zip'

// The bundled 7zzs is a Linux binary: what builds or extracts an archive runs on Linux only.
const IS_LINUX = process.platform === 'linux'

// Reports 7TF7-7TAT and VHXQ-VDQM (2026-11-29/30): UE4SS.dll was there but its
// Mods folder was gone. HZMM now recreates Mods to install into, but the
// shared Lua libraries most mods load (Mods/shared/UEHelpers ...) are gone
// with it — so UE4SS shows as needing repair, and the repair (a reinstall)
// keeps the player's mods, settings and Mods registry.
//
// Linux: a deploy ends in HZMM's Proton layout — the core (UE4SS.dll,
// UE4SS-settings.ini ...) flattened into Win64, the Mods folder left at
// Win64/ue4ss/Mods (flattenUe4ssLayout) — so after a deploy that went through
// the core and the settings are read from Win64, the mods from ue4ss/Mods.

const store = vi.hoisted(() => ({ data: {}, dir: '' }))
vi.mock('../../src/main/services/config-store', () => ({
  default: {
    get: (k, d = null) => (Object.hasOwn(store.data, k) ? store.data[k] : d),
    set: (k, v) => { store.data[k] = v },
    remove: (k) => { delete store.data[k] },
    getConfigDir: () => store.dir,
  },
}))
vi.mock('electron', () => ({
  ipcMain: { handle: () => {} },
  dialog: {},
  app: { isPackaged: false, getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test' },
  net: {},
  shell: {},
}))

const { checkUe4ssStatus, deployZip, ue4ssZipLayout } = await import('../../src/main/ipc/ue4ss')

let root, game, win64

function write(base, rel, content) {
  const full = path.join(base, ...rel.split('/'))
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}
const read = (rel) => fs.readFileSync(path.join(win64, ...rel.split('/')), 'utf8')
const exists = (rel) => fs.existsSync(path.join(win64, ...rel.split('/')))

function makeZip(name, files) {
  const src = path.join(root, `src-${name}`)
  for (const [rel, content] of Object.entries(files)) write(src, rel, content)
  const zip = path.join(root, `${name}.zip`)
  execFileSync(sevenZipPath(), ['a', '-tzip', zip, '*'], { cwd: src })
  return zip
}

const STOCK_TXT = 'ConsoleEnablerMod : 1\nBPModLoaderMod : 1\n\n; Built-in keybinds, do not move up!\nKeybinds : 1\n'
const STOCK_JSON = JSON.stringify([
  { mod_name: 'ConsoleEnablerMod', mod_enabled: true },
  { mod_name: 'BPModLoaderMod', mod_enabled: true },
  { mod_name: 'Keybinds', mod_enabled: true },
], null, 4)
// An experimental-layout UE4SS release, shape for shape.
const RELEASE = {
  'dwmapi.dll': 'NEW-PROXY',
  'ue4ss/UE4SS.dll': 'NEW-UE4SS',
  'ue4ss/UE4SS-settings.ini': 'stock settings',
  'ue4ss/Mods/shared/UEHelpers/UEHelpers.lua': 'helpers',
  'ue4ss/Mods/BPModLoaderMod/Scripts/main.lua': 'stock bpml',
  'ue4ss/Mods/Keybinds/Scripts/main.lua': 'stock keybinds',
  'ue4ss/Mods/mods.txt': STOCK_TXT,
  'ue4ss/Mods/mods.json': STOCK_JSON,
}
const PLAYER_TXT = 'ConsoleEnablerMod : 0\nMyMod : 1\n\n; Built-in keybinds, do not move up!\nKeybinds : 1\n'

// The player's UE4SS in today's layout; `mods`: 'full', 'no-shared' or 'none'.
function playerUe4ss(mods = 'full') {
  write(win64, 'dwmapi.dll', 'OLD-PROXY')
  write(win64, 'ue4ss/UE4SS.dll', 'OLD-UE4SS')
  write(win64, 'ue4ss/UE4SS-settings.ini', 'player settings')
  if (mods === 'none') return
  write(win64, 'ue4ss/Mods/MyMod/Scripts/main.lua', 'my main')
  write(win64, 'ue4ss/Mods/mods.txt', PLAYER_TXT)
  write(win64, 'ue4ss/Mods/mods.json', JSON.stringify([
    { mod_name: 'ConsoleEnablerMod', mod_enabled: false },
    { mod_name: 'MyMod', mod_enabled: true },
  ]))
  if (mods === 'full') write(win64, 'ue4ss/Mods/shared/UEHelpers/UEHelpers.lua', 'helpers')
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-ue4ss-repair-'))
  game = path.join(root, 'HumanitZ')
  win64 = path.join(game, 'HumanitZ', 'Binaries', 'Win64')
  fs.mkdirSync(win64, { recursive: true })
  store.dir = path.join(root, 'config')
  fs.mkdirSync(store.dir, { recursive: true })
  store.data = { gamePath: game, ue4ssVersion: 'experimental-latest' }
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('checkUe4ssStatus — a UE4SS that needs repair', () => {
  it('its Mods folder gone', () => {
    playerUe4ss('none')
    expect(checkUe4ssStatus()).toMatchObject({ status: 'repair', missing: 'mods', structure: 'experimental' })
  })

  it('only Mods/shared gone', () => {
    playerUe4ss('no-shared')
    expect(checkUe4ssStatus()).toMatchObject({ status: 'repair', missing: 'shared' })
  })

  it('a complete install is installed', () => {
    playerUe4ss('full')
    expect(checkUe4ssStatus()).toMatchObject({ status: 'installed', structure: 'experimental' })
  })

  // Linux: a flat core is HZMM's own Proton layout, and a reinstall ends in
  // that layout again — so with no Mods folder it is offered a repair.
  it('a flat core with no Mods folder at all is offered a repair', () => {
    write(win64, 'UE4SS.dll', 'OLD-UE4SS')
    write(win64, 'xinput1_3.dll', 'OLD-PROXY')
    expect(checkUe4ssStatus()).toMatchObject({ status: 'repair', missing: 'mods', structure: 'legacy' })
  })

  it('a flat UE4SS with its own Win64/Mods (installed by hand) is not offered a repair', () => {
    write(win64, 'UE4SS.dll', 'OLD-UE4SS')
    write(win64, 'xinput1_3.dll', 'OLD-PROXY')
    write(win64, 'Mods/MyMod/Scripts/main.lua', 'my main')
    expect(checkUe4ssStatus()).toMatchObject({ status: 'installed', structure: 'legacy' })
  })
})

describe.runIf(IS_LINUX)('deployZip — the repair', () => {
  it("brings back UE4SS's own mods and keeps the player's mods, settings and registry entries", async () => {
    playerUe4ss('no-shared')
    await deployZip(win64, makeZip('release', RELEASE))

    expect(read('UE4SS.dll')).toBe('NEW-UE4SS')
    expect(read('ue4ss/Mods/shared/UEHelpers/UEHelpers.lua')).toBe('helpers')
    expect(read('ue4ss/Mods/MyMod/Scripts/main.lua')).toBe('my main')
    expect(read('UE4SS-settings.ini')).toBe('player settings')
    expect(read('ue4ss/Mods/mods.txt')).toBe(
      'ConsoleEnablerMod : 0\nBPModLoaderMod : 1\n\nMyMod : 1\n; Built-in keybinds, do not move up!\nKeybinds : 1\n')
    expect(JSON.parse(read('ue4ss/Mods/mods.json'))).toEqual([
      { mod_name: 'ConsoleEnablerMod', mod_enabled: false },
      { mod_name: 'BPModLoaderMod', mod_enabled: true },
      { mod_name: 'MyMod', mod_enabled: true },
      { mod_name: 'Keybinds', mod_enabled: true },
    ])
    expect(checkUe4ssStatus().status).toBe('installed')
  })

  it('with the Mods folder gone, puts the release\'s Mods in place', async () => {
    playerUe4ss('none')
    await deployZip(win64, makeZip('release', RELEASE))

    expect(read('ue4ss/Mods/mods.txt')).toBe(STOCK_TXT)
    expect(exists('ue4ss/Mods/shared/UEHelpers/UEHelpers.lua')).toBe(true)
    expect(checkUe4ssStatus().status).toBe('installed')
  })

  it("a deploy that fails partway leaves the player's registry as it was", async () => {
    playerUe4ss('no-shared')
    // A file where the release needs a folder: the extract fails after mods.txt landed.
    write(win64, 'ue4ss/Mods/zz', 'a file in the way')
    const broken = makeZip('broken', { ...RELEASE, 'ue4ss/Mods/zz/inner.txt': 'x' })
    await expect(deployZip(win64, broken)).rejects.toThrow()

    expect(read('ue4ss/Mods/mods.txt')).toBe(PLAYER_TXT)
    expect(read('ue4ss/UE4SS.dll')).toBe('OLD-UE4SS')
    expect(read('ue4ss/UE4SS-settings.ini')).toBe('player settings')
  })
})

// Review 2026-11-30 (Codex), findings 1 and 7.
describe.runIf(IS_LINUX)('deployZip — what the review found', () => {
  it('a Mods folder spelled "mods" stays where it is, with every mod in it', async () => {
    playerUe4ss('none')
    write(win64, 'ue4ss/mods/MyMod/Scripts/main.lua', 'my main')
    await deployZip(win64, makeZip('release', RELEASE))

    expect(read('ue4ss/mods/MyMod/Scripts/main.lua')).toBe('my main')
    expect(exists('_hzmm_ue4ss_backup')).toBe(false)
  })

  it('a rename that fails partway puts back the files already moved', async () => {
    playerUe4ss('no-shared')
    const realRename = fs.renameSync
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (/UE4SS-settings\.ini$/i.test(String(from)) && String(to).includes('_hzmm_ue4ss_backup')) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      }
      return realRename(from, to)
    })
    try {
      await expect(deployZip(win64, makeZip('release', RELEASE))).rejects.toThrow('EBUSY')
    } finally {
      spy.mockRestore()
    }
    expect(read('dwmapi.dll')).toBe('OLD-PROXY')
    expect(read('ue4ss/UE4SS.dll')).toBe('OLD-UE4SS')
    expect(read('ue4ss/UE4SS-settings.ini')).toBe('player settings')
  })

  it('originals an earlier deploy left in its backup are put back, settings included', async () => {
    playerUe4ss('no-shared')
    fs.rmSync(path.join(win64, 'ue4ss', 'UE4SS-settings.ini'))
    write(win64, '_hzmm_ue4ss_backup/ue4ss/UE4SS-settings.ini', 'player settings from before')
    await deployZip(win64, makeZip('release', RELEASE))

    expect(read('UE4SS-settings.ini')).toBe('player settings from before')
    expect(exists('_hzmm_ue4ss_backup')).toBe(false)
  })

  it("a registry it can't read stops the deploy before anything changes", async () => {
    playerUe4ss('no-shared')
    const realRead = fs.readFileSync
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      if (/mods\.txt$/i.test(String(p))) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      return realRead(p, ...rest)
    })
    try {
      await expect(deployZip(win64, makeZip('release', RELEASE))).rejects.toThrow('EBUSY')
    } finally {
      spy.mockRestore()
    }
    expect(read('ue4ss/UE4SS.dll')).toBe('OLD-UE4SS')
    expect(read('ue4ss/Mods/mods.txt')).toBe(PLAYER_TXT)
  })
})

// Review 2026-11-30, third pass (Codex), findings 1 and 2.
describe.runIf(IS_LINUX)('deployZip — third review', () => {
  it("an interrupted repair's backup is merged back: the player's mods and settings return, nothing of it is deleted", async () => {
    // Live: a release half-installed over the player's UE4SS. Backup: the player's originals.
    write(win64, 'dwmapi.dll', 'NEW-PROXY')
    write(win64, 'ue4ss/UE4SS.dll', 'NEW-UE4SS')
    write(win64, 'ue4ss/UE4SS-settings.ini', 'stock settings')
    write(win64, 'ue4ss/Mods/shared/UEHelpers/UEHelpers.lua', 'helpers')
    write(win64, '_hzmm_ue4ss_backup/ue4ss/UE4SS.dll', 'OLD-UE4SS')
    write(win64, '_hzmm_ue4ss_backup/ue4ss/UE4SS-settings.ini', 'player settings')
    write(win64, '_hzmm_ue4ss_backup/ue4ss/mods/MyMod/Scripts/main.lua', 'my main')
    await deployZip(win64, makeZip('release', RELEASE))

    // Linux: names are case-sensitive, so the backup's "mods" comes back as a
    // folder of its own beside the release's Mods (Wine reads either as Mods).
    expect(read('ue4ss/mods/MyMod/Scripts/main.lua')).toBe('my main')
    expect(read('UE4SS-settings.ini')).toBe('player settings')
    // The settings file it replaced is kept in HZMM's folder (the deploy clears ue4ss/ but Mods).
    const replacedDir = path.join(store.dir, 'ue4ss-settings-replaced')
    expect(fs.readdirSync(replacedDir).map(f => fs.readFileSync(path.join(replacedDir, f), 'utf8'))).toEqual(['stock settings'])
    const kept = fs.readdirSync(win64).filter(n => n.startsWith('_hzmm_ue4ss_backup-'))
    expect(kept).toHaveLength(1)
    expect(fs.readFileSync(path.join(win64, kept[0], 'ue4ss', 'UE4SS.dll'), 'utf8')).toBe('OLD-UE4SS')
  })

  it("a merged registry that can't be written keeps the player's beside it, and the next repair brings it back", async () => {
    playerUe4ss('no-shared')
    const realWrite = fs.writeFileSync
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((p, ...rest) => {
      if (/mods\.txt\.hzmm-tmp$/i.test(String(p))) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      return realWrite(p, ...rest)
    })
    let notKept
    try {
      notKept = await deployZip(win64, makeZip('release', RELEASE))
    } finally {
      spy.mockRestore()
    }
    expect(notKept).toHaveLength(1)
    expect(notKept[0]).toMatch(/mods\.txt$/)
    expect(read('ue4ss/Mods/mods.txt.hzmm-before')).toBe(PLAYER_TXT)

    await expect(deployZip(win64, makeZip('release2', RELEASE))).resolves.toEqual([])
    expect(read('ue4ss/Mods/mods.txt')).toContain('MyMod : 1')
    expect(read('ue4ss/Mods/mods.txt')).toContain('ConsoleEnablerMod : 0')
    expect(exists('ue4ss/Mods/mods.txt.hzmm-before')).toBe(false)
  })
})

// Review 2026-12-03 (Codex), finding 12: a zip the player picks by hand. One
// with UE4SS inside one more folder used to pass ("some file named UE4SS.dll"),
// extract into that folder under Win64 — where the game loads nothing — and
// then drop the working UE4SS that had been moved aside, reporting success.
describe.runIf(IS_LINUX)('a hand-picked UE4SS zip', () => {
  const wrapped = (folder) => Object.fromEntries(Object.entries(RELEASE).map(([rel, content]) => [`${folder}/${rel}`, content]))

  it('ue4ssZipLayout only accepts UE4SS at the top of the zip', () => {
    expect(ue4ssZipLayout(Object.keys(RELEASE))).toBe('experimental')
    expect(ue4ssZipLayout(['UE4SS.dll', 'xinput1_3.dll', 'Mods/mods.txt'])).toBe('legacy')
    // Names as zip tools write them.
    expect(ue4ssZipLayout(['dwmapi.dll', 'ue4ss\\UE4SS.dll'])).toBe('experimental')
    expect(ue4ssZipLayout(['./dwmapi.dll', './ue4ss/ue4ss.DLL'])).toBe('experimental')

    expect(ue4ssZipLayout(Object.keys(wrapped('UE4SS_v3.0.1')))).toBeNull()
    expect(ue4ssZipLayout(['HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll'])).toBeNull()
    expect(ue4ssZipLayout(['NotUE4SS.dll', 'readme.txt'])).toBeNull()
    expect(ue4ssZipLayout(['MyMod/Scripts/main.lua'])).toBeNull()
    expect(ue4ssZipLayout([])).toBeNull()
  })

  it('a zip that leaves no UE4SS where the game loads it is undone: the working UE4SS comes back', async () => {
    playerUe4ss('full')
    await expect(deployZip(win64, makeZip('wrapped', wrapped('UE4SS_v3.0.1')))).rejects.toThrow('INVALID_UE4SS_ZIP')

    expect(read('dwmapi.dll')).toBe('OLD-PROXY')
    expect(read('ue4ss/UE4SS.dll')).toBe('OLD-UE4SS')
    expect(read('ue4ss/UE4SS-settings.ini')).toBe('player settings')
    expect(read('ue4ss/Mods/mods.txt')).toBe(PLAYER_TXT)
    expect(read('ue4ss/Mods/MyMod/Scripts/main.lua')).toBe('my main')
    expect(exists('_hzmm_ue4ss_backup')).toBe(false)
    expect(checkUe4ssStatus().status).toBe('installed')
  })

  it('a zip that brings the core without the proxy dll is undone: the working UE4SS comes back', async () => {
    playerUe4ss('full')
    const coreOnly = { ...RELEASE }
    delete coreOnly['dwmapi.dll']
    await expect(deployZip(win64, makeZip('core-only', coreOnly))).rejects.toThrow('INVALID_UE4SS_ZIP')

    expect(read('dwmapi.dll')).toBe('OLD-PROXY')
    expect(read('ue4ss/UE4SS.dll')).toBe('OLD-UE4SS')
    expect(read('ue4ss/UE4SS-settings.ini')).toBe('player settings')
    expect(read('ue4ss/Mods/mods.txt')).toBe(PLAYER_TXT)
    expect(exists('_hzmm_ue4ss_backup')).toBe(false)
  })

  it("a settings file that can't be read stops the install before anything is moved", async () => {
    playerUe4ss('full')
    const zip = makeZip('release', RELEASE)
    const settings = path.join(win64, 'ue4ss', 'UE4SS-settings.ini')
    const realRead = fs.readFileSync
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      if (path.normalize(String(p)).toLowerCase() === settings.toLowerCase()) throw Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY' })
      return realRead(p, ...rest)
    })
    try {
      await expect(deployZip(win64, zip)).rejects.toThrow('EBUSY')
    } finally {
      spy.mockRestore()
    }
    // It used to go on without the file: rotated aside with the rest, replaced
    // by the release's stock settings, and deleted with the backup.
    expect(read('dwmapi.dll')).toBe('OLD-PROXY')
    expect(read('ue4ss/UE4SS.dll')).toBe('OLD-UE4SS')
    expect(read('ue4ss/UE4SS-settings.ini')).toBe('player settings')
    expect(exists('_hzmm_ue4ss_backup')).toBe(false)
  })

  it('a flat-layout release still installs', async () => {
    write(win64, 'UE4SS.dll', 'OLD-UE4SS')
    write(win64, 'dwmapi.dll', 'OLD-PROXY')
    await deployZip(win64, makeZip('flat', { 'UE4SS.dll': 'NEW-UE4SS', 'dwmapi.dll': 'NEW-PROXY', 'UE4SS-settings.ini': 'stock settings' }))
    expect(read('UE4SS.dll')).toBe('NEW-UE4SS')
    expect(exists('_hzmm_ue4ss_backup')).toBe(false)
  })

  it("settings that can't be written back are not lost: their copy stays, and the next repair restores them", async () => {
    playerUe4ss('full')
    const zip = makeZip('release', RELEASE)
    const realWrite = fs.writeFileSync
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((p, ...rest) => {
      if (/ue4ss[\\/]UE4SS-settings\.ini$/i.test(String(p))) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      return realWrite(p, ...rest)
    })
    try {
      await deployZip(win64, zip)
    } finally {
      spy.mockRestore()
    }
    // The release's stock settings are live for now; the player's are still in the backup.
    expect(read('UE4SS-settings.ini')).toBe('stock settings')
    expect(read('_hzmm_ue4ss_backup/ue4ss/UE4SS-settings.ini')).toBe('player settings')

    // The next repair puts them over the stock copy UE4SS reads (Win64), not
    // beside it in ue4ss/ (fileBackupUnderFlatNames).
    await deployZip(win64, makeZip('release2', RELEASE))
    expect(read('UE4SS-settings.ini')).toBe('player settings')
    expect(exists('_hzmm_ue4ss_backup')).toBe(false)
  })
})
