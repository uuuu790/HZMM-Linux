import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { sevenZipPath } from '../../src/main/services/seven-zip'

// The bundled 7zzs is a Linux binary: what builds or extracts an archive runs on Linux only.
const IS_LINUX = process.platform === 'linux'

// Report 7TF7-7TAT (2026-11-29). A pack that ships a whole UE4SS beside the
// mod used to overwrite the player's UE4SS (a game-layout pack was extracted
// straight into the game folder) or delete the player's default mods (their
// names were read as the pack's mods, rotated out "for the update", dropped
// on success). And with UE4SS installed but its Mods folder gone, every UE4SS
// mod install failed with "install UE4SS first".

// In-memory config store so the tests never touch the developer's config.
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
  app: { isPackaged: false, getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test' },
  net: {},
  shell: {},
}))

const { installMods } = await import('../../src/main/ipc/mods-install')
const { scanMods, invalidateCache } = await import('../../src/main/ipc/mods-scan')

let root, game

function write(base, rel, content) {
  const full = path.join(base, ...rel.split('/'))
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}
const read = (rel) => fs.readFileSync(path.join(game, ...rel.split('/')), 'utf8')
const exists = (rel) => fs.existsSync(path.join(game, ...rel.split('/')))

// A zip holding `files` (archive path → content), built the way packs are.
function makeZip(name, files) {
  const src = path.join(root, `src-${name}`)
  for (const [rel, content] of Object.entries(files)) write(src, rel, content)
  const zip = path.join(root, `${name}.zip`)
  execFileSync(sevenZipPath(), ['a', '-tzip', zip, '*'], { cwd: src })
  return zip
}

// UE4SS as the player has it. Returns the folder holding UE4SS.dll.
function installPlayerUe4ss({ flat = false, withMods = true } = {}) {
  const core = flat ? 'HumanitZ/Binaries/Win64' : 'HumanitZ/Binaries/Win64/ue4ss'
  write(game, 'HumanitZ/Binaries/Win64/dwmapi.dll', 'PLAYER-PROXY')
  write(game, `${core}/UE4SS.dll`, 'PLAYER-UE4SS')
  write(game, `${core}/UE4SS-settings.ini`, 'player settings')
  if (withMods) {
    write(game, `${core}/Mods/BPModLoaderMod/Scripts/main.lua`, 'player bpml')
    write(game, `${core}/Mods/Keybinds/Scripts/main.lua`, 'player keybinds')
    write(game, `${core}/Mods/mods.txt`, 'BPModLoaderMod : 1\nKeybinds : 1\n')
  }
  return core
}

// Nexus mod 182 "Things Are Looking Up - Manual Install", shape for shape.
const MANUAL_INSTALL_PACK = {
  'HumanitZ/Binaries/Win64/dwmapi.dll': 'PACK-PROXY',
  'HumanitZ/Binaries/Win64/ue4ss/LICENSE': 'pack license',
  'HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/README.txt': 'camera readme',
  'HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/Scripts/main.lua': 'camera main',
  'HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/enabled.txt': '',
  'HumanitZ/Binaries/Win64/ue4ss/UE4SS-settings.ini': 'pack settings',
  'HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll': 'PACK-UE4SS',
  'HumanitZ/Binaries/Win64/ue4ss/UE4SS_SDK_Backends/UE4SS.json': '{}',
}

// Nexus mod 126 "Bailing LUT Color Enhancement Mod", shape for shape.
const WRAPPED_HYBRID_PACK = {
  'Bailing LUT/Bailing_LutVisual_Client/Scripts/main.lua': 'lut main',
  'Bailing LUT/Bailing_LutVisual_Client/enabled.txt': '',
  'Bailing LUT/Bailing_LutVisual_Client_p.pak': 'LUT PAK',
  'Bailing LUT/UE4SS_v3.0.1-1028-gd7e7826d/dwmapi.dll': 'PACK-PROXY',
  'Bailing LUT/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/UE4SS.dll': 'PACK-UE4SS',
  'Bailing LUT/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/UE4SS-settings.ini': 'pack settings',
  'Bailing LUT/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/Mods/BPModLoaderMod/Scripts/main.lua': 'pack bpml',
  'Bailing LUT/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/Mods/Keybinds/Scripts/main.lua': 'pack keybinds',
  'Bailing LUT/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/Mods/mods.txt': 'BPModLoaderMod : 1\n',
}

const PLAIN_LUA_MOD = { 'MyMod/Scripts/main.lua': 'my main', 'MyMod/enabled.txt': '' }

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-bundled-ue4ss-'))
  game = path.join(root, 'HumanitZ')
  const paks = path.join(game, 'HumanitZ', 'Content', 'Paks')
  fs.mkdirSync(path.join(paks, '~mods'), { recursive: true })
  fs.writeFileSync(path.join(paks, 'pakchunk0-WindowsNoEditor.pak'), 'BASE')
  store.dir = path.join(root, 'config')
  fs.mkdirSync(store.dir, { recursive: true })
  store.data = { gamePath: game }
  invalidateCache()
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe.runIf(IS_LINUX)('a game-layout pack that bundles UE4SS', () => {
  it("installs only the mod, into the player's Mods, and leaves the player's UE4SS alone", async () => {
    const core = installPlayerUe4ss()
    const installed = await installMods([makeZip('things', MANUAL_INSTALL_PACK)], null)

    expect(read('HumanitZ/Binaries/Win64/dwmapi.dll')).toBe('PLAYER-PROXY')
    expect(read(`${core}/UE4SS.dll`)).toBe('PLAYER-UE4SS')
    expect(read(`${core}/UE4SS-settings.ini`)).toBe('player settings')
    expect(exists(`${core}/LICENSE`)).toBe(false)
    expect(exists(`${core}/UE4SS_SDK_Backends`)).toBe(false)
    expect(read(`${core}/Mods/HZ_Camera/Scripts/main.lua`)).toBe('camera main')
    expect(read(`${core}/Mods/BPModLoaderMod/Scripts/main.lua`)).toBe('player bpml')
    expect(exists(`${core}/Mods/Win64`)).toBe(false)
    expect(exists(`${core}/Mods/ue4ss`)).toBe(false)
    expect(installed[0].mods).toEqual([{ name: 'HZ_Camera', modType: 'UE4SS' }])
    expect(fs.readdirSync(path.join(store.dir, 'readmes'))).toEqual(['HZ_Camera.txt'])
    expect(read(`${core}/Mods/mods.txt`)).not.toMatch(/^(Win64|ue4ss)\s*:/m)
  })

  it('puts the mod where a flat-layout UE4SS reads mods (Win64/Mods)', async () => {
    const core = installPlayerUe4ss({ flat: true })
    await installMods([makeZip('things', MANUAL_INSTALL_PACK)], null)

    expect(read(`${core}/Mods/HZ_Camera/Scripts/main.lua`)).toBe('camera main')
    expect(read(`${core}/UE4SS.dll`)).toBe('PLAYER-UE4SS')
    expect(exists('HumanitZ/Binaries/Win64/ue4ss')).toBe(false)
  })

  it('without UE4SS installed, lands whole as before — the mod needs that UE4SS to run', async () => {
    await installMods([makeZip('things', MANUAL_INSTALL_PACK)], null)

    expect(read('HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll')).toBe('PACK-UE4SS')
    expect(read('HumanitZ/Binaries/Win64/dwmapi.dll')).toBe('PACK-PROXY')
    expect(read('HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/Scripts/main.lua')).toBe('camera main')
  })
})

describe.runIf(IS_LINUX)('a wrapped pack that bundles UE4SS', () => {
  it("keeps the player's default mods and installs only the mod and its pak", async () => {
    const core = installPlayerUe4ss()
    const installed = await installMods([makeZip('lut', WRAPPED_HYBRID_PACK)], null)

    expect(read(`${core}/Mods/BPModLoaderMod/Scripts/main.lua`)).toBe('player bpml')
    expect(read(`${core}/Mods/Keybinds/Scripts/main.lua`)).toBe('player keybinds')
    expect(read(`${core}/Mods/Bailing_LutVisual_Client/Scripts/main.lua`)).toBe('lut main')
    expect(exists(`${core}/Mods/UE4SS_v3.0.1-1028-gd7e7826d`)).toBe(false)
    expect(read(`${core}/UE4SS.dll`)).toBe('PLAYER-UE4SS')
    expect(read('HumanitZ/Content/Paks/~mods/Bailing_LutVisual_Client_p.pak')).toBe('LUT PAK')
    expect(installed[0].mods.map(m => m.name).sort()).toEqual(['Bailing_LutVisual_Client', 'Bailing_LutVisual_Client_p'])
  })
})

describe.runIf(IS_LINUX)('UE4SS installed but its Mods folder gone', () => {
  it('recreates Mods and installs, instead of "install UE4SS first"', async () => {
    const core = installPlayerUe4ss({ withMods: false })
    await installMods([makeZip('plain', PLAIN_LUA_MOD)], null)

    expect(read(`${core}/Mods/MyMod/Scripts/main.lua`)).toBe('my main')
  })

  // Linux: a core in Win64 is HZMM's own Proton layout first — flattenUe4ssLayout
  // moves only the core up and keeps the Mods folder at Win64/ue4ss/Mods — so
  // that is where the folder comes back (ensureUe4ssModsPath).
  it('recreates it at ue4ss/Mods for a flattened core (HZMM\'s Proton layout)', async () => {
    const core = installPlayerUe4ss({ flat: true, withMods: false })
    await installMods([makeZip('plain', PLAIN_LUA_MOD)], null)

    expect(read('HumanitZ/Binaries/Win64/ue4ss/Mods/MyMod/Scripts/main.lua')).toBe('my main')
    expect(exists(`${core}/Mods`)).toBe(false)
  })

  it('still asks for UE4SS when there is none at all', async () => {
    await expect(installMods([makeZip('plain', PLAIN_LUA_MOD)], null)).rejects.toThrow('Please install UE4SS first')
  })
})

// Reports FXS6-GCB7 / 227F-X7QG (2026-12-03): a player without UE4SS installed
// three pak-only archives and one that needs UE4SS. The log listed the three
// and said nothing about the fourth, so the report could not name it.
describe.runIf(IS_LINUX)('an install that fails', () => {
  // The shape of the archive it most likely was: a Lua mod folder beside a pak.
  const LUA_MOD_WITH_PAK = {
    'VehicleStorageMod/Scripts/main.lua': 'storage main',
    'VehicleStorageMod/enabled.txt': '',
    'VehicleStorageScrollbar_P.pak': 'SCROLLBAR PAK',
  }
  const lastLogLine = async () => (await import('../../src/main/services/logger')).default.readRecent(1)[0]

  it('is logged with the file, its type and the reason', async () => {
    await expect(installMods([makeZip('needs-ue4ss', LUA_MOD_WITH_PAK)], null)).rejects.toThrow('Please install UE4SS first')

    expect(await lastLogLine()).toContain('[WARN] Mod install failed: needs-ue4ss.zip (type: hybrid): UE4SS Mods folder not found. Please install UE4SS first.')
    expect(exists('HumanitZ/Content/Paks/VehicleStorageScrollbar_P.pak')).toBe(false)
    expect(exists('HumanitZ/Content/Paks/~mods/VehicleStorageScrollbar_P.pak')).toBe(false)
  })

  it('names the file that failed, not the ones installed before it', async () => {
    const pak = path.join(root, 'Fine_P.pak')
    fs.writeFileSync(pak, 'FINE')
    await expect(installMods([pak, makeZip('needs-ue4ss', PLAIN_LUA_MOD)], null)).rejects.toThrow('Please install UE4SS first')

    const line = await lastLogLine()
    expect(line).toContain('Mod install failed: needs-ue4ss.zip')
    expect(line).not.toContain('Fine_P.pak')
  })

  it('a file that is not an archive at all is logged without a type', async () => {
    const fake = path.join(root, 'broken.zip')
    fs.writeFileSync(fake, 'this is not a zip')
    await expect(installMods([fake], null)).rejects.toThrow('not a valid zip/rar/7z archive')

    expect(await lastLogLine()).toContain('[WARN] Mod install failed: broken.zip: broken.zip is not a valid zip/rar/7z archive')
  })
})

// Review 2026-11-29 (Codex): the findings on the fixes above.
describe.runIf(IS_LINUX)('review: game-layout packs and the Mods folder UE4SS reads', () => {
  const CAMERA_UPDATE = {
    'HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/Scripts/main.lua': 'new camera',
    'HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/enabled.txt': '',
  }

  it('finding 1: a pack built for ue4ss/Mods updates a flat-layout player\'s mod where UE4SS reads it', async () => {
    const core = installPlayerUe4ss({ flat: true })
    write(game, `${core}/Mods/HZ_Camera/Scripts/main.lua`, 'old camera')
    write(game, `${core}/Mods/HZ_Camera/enabled.txt`, '')
    await installMods([makeZip('camera', CAMERA_UPDATE)], null)

    expect(read(`${core}/Mods/HZ_Camera/Scripts/main.lua`)).toBe('new camera')
    expect(exists('HumanitZ/Binaries/Win64/ue4ss')).toBe(false)
  })

  // Linux: with the core flattened, both Mods folders there — the one HZMM's
  // Proton layout keeps (ue4ss/Mods) is read and installed into, as
  // getUe4ssModsPath has always ordered them on Linux; Win64/Mods is left alone.
  it('finding 1: with a flattened core and both Mods folders, only ue4ss/Mods is read and installed into', async () => {
    const core = installPlayerUe4ss({ flat: true })
    write(game, 'HumanitZ/Binaries/Win64/ue4ss/Mods/Leftover/Scripts/main.lua', 'stale')
    await installMods([makeZip('plain', PLAIN_LUA_MOD)], null)

    expect(read('HumanitZ/Binaries/Win64/ue4ss/Mods/MyMod/Scripts/main.lua')).toBe('my main')
    expect(exists(`${core}/Mods/MyMod`)).toBe(false)
    invalidateCache()
    expect(scanMods().filter(m => m.type === 'UE4SS').map(m => m.filename).sort()).toEqual(['Leftover', 'MyMod'])
  })

  it('finding 2: a helper dll lands beside the game exe and the mod in Mods — no "Win64" mod', async () => {
    const core = installPlayerUe4ss()
    const installed = await installMods([makeZip('helper', { ...MANUAL_INSTALL_PACK, 'HumanitZ/Binaries/Win64/dxgi.dll': 'HELPER' })], null)

    expect(read('HumanitZ/Binaries/Win64/dxgi.dll')).toBe('HELPER')
    expect(read(`${core}/Mods/HZ_Camera/Scripts/main.lua`)).toBe('camera main')
    expect(exists(`${core}/Mods/Win64`)).toBe(false)
    expect(installed[0].mods).toEqual([{ name: 'HZ_Camera', modType: 'UE4SS' }])
    expect(read(`${core}/Mods/mods.txt`)).not.toMatch(/^Win64\s*:/m)
  })

  it('finding 5: a loose pak beside a game-layout UE4SS replaces the one in ~mods', async () => {
    const core = installPlayerUe4ss()
    write(game, 'HumanitZ/Content/Paks/~mods/Cool_P.pak', 'OLD COOL')
    await installMods([makeZip('cool', {
      'Cool_P.pak': 'NEW COOL',
      'HumanitZ/Binaries/Win64/dwmapi.dll': 'PACK-PROXY',
      'HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll': 'PACK-UE4SS',
      'HumanitZ/Binaries/Win64/ue4ss/Mods/BPModLoaderMod/Scripts/main.lua': 'pack bpml',
    })], null)

    expect(read('HumanitZ/Content/Paks/~mods/Cool_P.pak')).toBe('NEW COOL')
    expect(exists('Cool_P.pak')).toBe(false)
    expect(read(`${core}/UE4SS.dll`)).toBe('PLAYER-UE4SS')
  })

  it('finding 5: a wrapped C++ mod with its pak and a bundled UE4SS lands as a hybrid', async () => {
    const core = installPlayerUe4ss()
    await installMods([makeZip('cpp', {
      'Pack/MyCpp/dlls/main.dll': 'CPP',
      'Pack/MyCpp_P.pak': 'CPP PAK',
      'Pack/UE4SS_v3/dwmapi.dll': 'PACK-PROXY',
      'Pack/UE4SS_v3/ue4ss/UE4SS.dll': 'PACK-UE4SS',
      'Pack/UE4SS_v3/ue4ss/Mods/BPModLoaderMod/Scripts/main.lua': 'pack bpml',
    })], null)

    expect(read('HumanitZ/Content/Paks/~mods/MyCpp_P.pak')).toBe('CPP PAK')
    expect(read(`${core}/Mods/MyCpp/dlls/main.dll`)).toBe('CPP')
    expect(exists('Pack')).toBe(false)
    expect(read(`${core}/Mods/BPModLoaderMod/Scripts/main.lua`)).toBe('player bpml')
  })
})

describe.runIf(IS_LINUX)('review: an archive holding UE4SS and no mod of its own (finding 3)', () => {
  const UE4SS_ONLY = {
    'HumanitZ/Binaries/Win64/dwmapi.dll': 'PACK-PROXY',
    'HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll': 'PACK-UE4SS',
    'HumanitZ/Binaries/Win64/ue4ss/UE4SS-settings.ini': 'pack settings',
    'HumanitZ/Binaries/Win64/ue4ss/Mods/BPModLoaderMod/Scripts/main.lua': 'pack bpml',
    'HumanitZ/Binaries/Win64/ue4ss/Mods/mods.txt': 'BPModLoaderMod : 1\n',
  }

  it("is refused with UE4SS installed, and the player's UE4SS stays as it is", async () => {
    const core = installPlayerUe4ss()
    await expect(installMods([makeZip('ue4ss-only', UE4SS_ONLY)], null)).rejects.toThrow('ARCHIVE_ONLY_UE4SS')

    expect(read(`${core}/UE4SS.dll`)).toBe('PLAYER-UE4SS')
    expect(read(`${core}/UE4SS-settings.ini`)).toBe('player settings')
    expect(read(`${core}/Mods/BPModLoaderMod/Scripts/main.lua`)).toBe('player bpml')
    expect(read(`${core}/Mods/mods.txt`)).toBe('BPModLoaderMod : 1\nKeybinds : 1\n')
  })

  it('a UE4SS release zip is refused rather than dumped into the game folder', async () => {
    await expect(installMods([makeZip('release', {
      'dwmapi.dll': 'PACK-PROXY',
      'ue4ss/UE4SS.dll': 'PACK-UE4SS',
      'ue4ss/Mods/BPModLoaderMod/Scripts/main.lua': 'pack bpml',
    })], null)).rejects.toThrow('ARCHIVE_ONLY_UE4SS')

    expect(exists('dwmapi.dll')).toBe(false)
    expect(exists('ue4ss')).toBe(false)
  })

  it('without UE4SS, a game-layout copy still installs as packed', async () => {
    await installMods([makeZip('ue4ss-only', UE4SS_ONLY)], null)
    expect(read('HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll')).toBe('PACK-UE4SS')
  })

  it('a mod bundled with UE4SS asks for UE4SS when there is none and it could not land in place', async () => {
    await expect(installMods([makeZip('cool', {
      'Cool_P.pak': 'COOL',
      'UE4SS/dwmapi.dll': 'PACK-PROXY',
      'UE4SS/ue4ss/UE4SS.dll': 'PACK-UE4SS',
    })], null)).rejects.toThrow('Please install UE4SS first')
    expect(exists('HumanitZ/Content/Paks/~mods/Cool_P.pak')).toBe(false)
  })
})

describe.runIf(IS_LINUX)('review: staging failures (findings 3 and 8)', () => {
  it("a bundled file that can't be deleted fails the install instead of replacing the player's", async () => {
    const core = installPlayerUe4ss()
    const realRm = fs.rmSync
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((p, opts) => {
      if (String(p).includes('_hzmm_install_temp') && /ue4ss-settings\.ini$/i.test(String(p))) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      }
      return realRm(p, opts)
    })
    try {
      await expect(installMods([makeZip('things', MANUAL_INSTALL_PACK)], null)).rejects.toThrow('EBUSY')
    } finally {
      spy.mockRestore()
    }
    expect(read(`${core}/UE4SS-settings.ini`)).toBe('player settings')
    expect(exists(`${core}/Mods/HZ_Camera`)).toBe(false)
  })

  it("a bundled file that outlived the prune is still never copied over the player's", async () => {
    const core = installPlayerUe4ss()
    const realRm = fs.rmSync
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((p, opts) => {
      if (String(p).includes('_hzmm_install_temp') && /ue4ss\.dll$/i.test(String(p))) return undefined
      return realRm(p, opts)
    })
    try {
      await installMods([makeZip('things', MANUAL_INSTALL_PACK)], null)
    } finally {
      spy.mockRestore()
    }
    expect(read(`${core}/UE4SS.dll`)).toBe('PLAYER-UE4SS')
    expect(read(`${core}/Mods/HZ_Camera/Scripts/main.lua`)).toBe('camera main')
  })

  // The disk fills while the pack's pak is copied — after its mod folder went in.
  async function installFailingOnThePak() {
    const realCopy = fs.copyFileSync
    const spy = vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      if (/~mods[\\/]Cam_P\.pak$/i.test(String(to))) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      return realCopy(from, to, mode)
    })
    try {
      await expect(installMods([makeZip('things-pak', {
        ...MANUAL_INSTALL_PACK,
        'HumanitZ/Content/Paks/~mods/Cam_P.pak': 'CAM PAK',
      })], null)).rejects.toThrow('ENOSPC')
    } finally {
      spy.mockRestore()
    }
  }

  it('a failure after the mod folder was copied removes that new folder again', async () => {
    const core = installPlayerUe4ss()
    await installFailingOnThePak()

    expect(exists(`${core}/Mods/HZ_Camera`)).toBe(false)
    expect(read(`${core}/Mods/BPModLoaderMod/Scripts/main.lua`)).toBe('player bpml')
  })

  it('a failure restores a mod folder that existed before', async () => {
    const core = installPlayerUe4ss()
    write(game, `${core}/Mods/HZ_Camera/Scripts/main.lua`, 'old camera')
    await installFailingOnThePak()

    expect(read(`${core}/Mods/HZ_Camera/Scripts/main.lua`)).toBe('old camera')
  })
})

describe.runIf(IS_LINUX)('review: a mod installed into a recreated Mods folder stays enabled (finding 10)', () => {
  it('writes enabled.txt for a mod that came without one when no registry lists it', async () => {
    const core = installPlayerUe4ss({ withMods: false })
    await installMods([makeZip('bare', { 'BareMod/Scripts/main.lua': 'bare' })], null)

    expect(exists(`${core}/Mods/BareMod/enabled.txt`)).toBe(true)
    invalidateCache()
    expect(scanMods().find(m => m.filename === 'BareMod')?.enabled).toBe(true)
  })

  it('enables through mods.txt where there is one, adding no enabled.txt', async () => {
    const core = installPlayerUe4ss()
    await installMods([makeZip('bare', { 'BareMod/Scripts/main.lua': 'bare' })], null)

    expect(read(`${core}/Mods/mods.txt`)).toMatch(/^BareMod : 1$/m)
    expect(exists(`${core}/Mods/BareMod/enabled.txt`)).toBe(false)
  })
})

describe.runIf(IS_LINUX)('a flat-layout UE4SS (Mods beside UE4SS.dll in Win64)', () => {
  it('lists its mods and installs into its Mods folder', async () => {
    const core = installPlayerUe4ss({ flat: true })
    write(game, `${core}/Mods/OldMod/Scripts/main.lua`, 'old main')
    // The Library hides UE4SS's own default mods (BPModLoaderMod, Keybinds ...).
    const ue4ssNames = () => scanMods().filter(m => m.type === 'UE4SS').map(m => m.filename).sort()
    expect(ue4ssNames()).toEqual(['OldMod'])

    await installMods([makeZip('plain', PLAIN_LUA_MOD)], null)
    invalidateCache()
    expect(read(`${core}/Mods/MyMod/Scripts/main.lua`)).toBe('my main')
    expect(ue4ssNames()).toEqual(['MyMod', 'OldMod'])
  })
})

// 2026-11-30: the recreated Mods folder is empty — UE4SS's shared Lua
// libraries are gone with the old one — so the window is told to offer a repair.
describe.runIf(IS_LINUX)('an install that recreated the Mods folder', () => {
  const windowSpy = () => {
    const sent = []
    return { sent, win: { isDestroyed: () => false, webContents: { send: (channel, payload) => sent.push([channel, payload]) } } }
  }

  it('tells the window UE4SS needs a repair', async () => {
    installPlayerUe4ss({ withMods: false })
    const { sent, win } = windowSpy()
    await installMods([makeZip('plain', PLAIN_LUA_MOD)], win)
    expect(sent).toContainEqual(['ue4ss:needs-repair', { missing: 'mods' }])
  })

  it('says nothing of the kind when the Mods folder was there', async () => {
    installPlayerUe4ss()
    const { sent, win } = windowSpy()
    await installMods([makeZip('plain', PLAIN_LUA_MOD)], win)
    expect(sent.map(([channel]) => channel)).not.toContain('ue4ss:needs-repair')
  })
})

// Review 2026-11-30 (Codex), findings 2 to 6.
describe.runIf(IS_LINUX)('second review: rollback, misread layouts and leftovers', () => {
  it("finding 2: a failed install keeps a player's mod folder it couldn't rotate (flat core quarantined)", async () => {
    // Flat layout, UE4SS.dll gone: the player's Win64/Mods is invisible to rotation.
    write(game, 'HumanitZ/Binaries/Win64/xinput1_3.dll', 'PLAYER-PROXY')
    write(game, 'HumanitZ/Binaries/Win64/Mods/Camera/config.ini', 'player tuning')
    // A file where the pack needs a folder: the extract fails after the core and the mod landed.
    write(game, 'HumanitZ/Binaries/Win64/zz', 'in the way')
    await expect(installMods([makeZip('flat-pack', {
      'HumanitZ/Binaries/Win64/UE4SS.dll': 'PACK-UE4SS',
      'HumanitZ/Binaries/Win64/Mods/Camera/Scripts/main.lua': 'pack camera',
      'HumanitZ/Binaries/Win64/zz/inner.txt': 'x',
    })], null)).rejects.toThrow()

    expect(read('HumanitZ/Binaries/Win64/Mods/Camera/config.ini')).toBe('player tuning')
  })

  it('finding 3: a pack whose Lua mod sits outside the game tree fails and gives back the working mod', async () => {
    const core = installPlayerUe4ss()
    write(game, `${core}/Mods/Camera/Scripts/main.lua`, 'working camera')
    await expect(installMods([makeZip('mixed', {
      'HumanitZ/Content/Paks/~mods/Camera_P.pak': 'CAM PAK',
      'HumanitZ/Binaries/Win64/dwmapi.dll': 'PACK-PROXY',
      'HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll': 'PACK-UE4SS',
      'Camera/Scripts/main.lua': 'new camera',
    })], null)).rejects.toThrow('INSTALL_INCOMPLETE')

    expect(read(`${core}/Mods/Camera/Scripts/main.lua`)).toBe('working camera')
    expect(read(`${core}/UE4SS.dll`)).toBe('PLAYER-UE4SS')
  })

  it("finding 3: a pack with the mod for both layouts installs the player's layout's copy only", async () => {
    const core = installPlayerUe4ss()
    await installMods([makeZip('both', {
      ...MANUAL_INSTALL_PACK,
      'HumanitZ/Binaries/Win64/Mods/HZ_Camera/Scripts/main.lua': 'flat camera',
      'HumanitZ/Binaries/Win64/Mods/HZ_Camera/flat-only.txt': 'flat',
    })], null)

    expect(read(`${core}/Mods/HZ_Camera/Scripts/main.lua`)).toBe('camera main')
    expect(exists(`${core}/Mods/HZ_Camera/flat-only.txt`)).toBe(false)
  })

  // Linux: the folder recreated for a flattened core is HZMM's own layout's
  // (ue4ss/Mods), and a repair — a reinstall, flattened again — fills it back in.
  it('finding 4: a Mods folder recreated for a flattened core offers a repair', async () => {
    installPlayerUe4ss({ flat: true, withMods: false })
    const sent = []
    const win = { isDestroyed: () => false, webContents: { send: (channel, payload) => sent.push([channel, payload]) } }
    await installMods([makeZip('plain', PLAIN_LUA_MOD)], win)
    expect(sent).toContainEqual(['ue4ss:needs-repair', { missing: 'mods' }])
  })

  it('finding 5: a wrapped hybrid\'s pak lands in ~mods whatever the case of its extension', async () => {
    const core = installPlayerUe4ss()
    await installMods([makeZip('upper', {
      'Pack/MyCpp/dlls/main.dll': 'CPP',
      'Pack/MyCpp_P.PAK': 'CPP PAK',
    })], null)

    expect(read('HumanitZ/Content/Paks/~mods/MyCpp_P.PAK')).toBe('CPP PAK')
    expect(read(`${core}/Mods/MyCpp/dlls/main.dll`)).toBe('CPP')
  })

  it("finding 6: a bundled file the prune can't look at fails the install", async () => {
    const core = installPlayerUe4ss()
    const realLstat = fs.lstatSync
    // Only the prune's own look at the file fails (the extract also looks at paths).
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation((p, ...rest) => {
      if (/ue4ss\.dll$/i.test(String(p)) && String(new Error().stack).includes('pruneBundledUe4ss')) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      }
      return realLstat(p, ...rest)
    })
    try {
      await expect(installMods([makeZip('things', MANUAL_INSTALL_PACK)], null)).rejects.toThrow('EPERM')
    } finally {
      spy.mockRestore()
    }
    expect(read(`${core}/UE4SS.dll`)).toBe('PLAYER-UE4SS')
  })

  it("finding 6: a bundled default mod that outlived the prune never replaces the player's", async () => {
    const core = installPlayerUe4ss()
    const realRm = fs.rmSync
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((p, opts) => {
      if (String(p).includes('_hzmm_install_temp') && /keybinds[\\/]scripts[\\/]main\.lua$/i.test(String(p))) return undefined
      return realRm(p, opts)
    })
    try {
      await installMods([makeZip('things-kb', {
        ...MANUAL_INSTALL_PACK,
        'HumanitZ/Binaries/Win64/ue4ss/Mods/Keybinds/Scripts/main.lua': 'pack keybinds',
      })], null)
    } finally {
      spy.mockRestore()
    }
    expect(read(`${core}/Mods/Keybinds/Scripts/main.lua`)).toBe('player keybinds')
    expect(read(`${core}/Mods/HZ_Camera/Scripts/main.lua`)).toBe('camera main')
  })
})

// Review 2026-11-30, third pass (Codex), findings 3 to 5.
describe.runIf(IS_LINUX)('third review: what a failed or misread install leaves', () => {
  it("finding 3: a failed install puts back a flat-layout mod's script it overwrote (core quarantined)", async () => {
    write(game, 'HumanitZ/Binaries/Win64/xinput1_3.dll', 'PLAYER-PROXY')
    write(game, 'HumanitZ/Binaries/Win64/Mods/Camera/Scripts/main.lua', 'player camera')
    write(game, 'HumanitZ/Binaries/Win64/zz', 'in the way')
    await expect(installMods([makeZip('flat-pack', {
      'HumanitZ/Binaries/Win64/UE4SS.dll': 'PACK-UE4SS',
      'HumanitZ/Binaries/Win64/Mods/Camera/Scripts/main.lua': 'pack camera',
      'HumanitZ/Binaries/Win64/zz/inner.txt': 'x',
    })], null)).rejects.toThrow()

    expect(read('HumanitZ/Binaries/Win64/Mods/Camera/Scripts/main.lua')).toBe('player camera')
  })

  it("finding 4: a pak whose IoStore files land outside Paks fails, and the old set comes back", async () => {
    for (const ext of ['pak', 'ucas', 'utoc']) write(game, `HumanitZ/Content/Paks/~mods/Cam_P.${ext}`, `OLD ${ext}`)
    await expect(installMods([makeZip('split', {
      'HumanitZ/Content/Paks/~mods/Cam_P.pak': 'NEW pak',
      'Cam_P.ucas': 'NEW ucas',
      'Cam_P.utoc': 'NEW utoc',
    })], null)).rejects.toThrow('INSTALL_INCOMPLETE')

    for (const ext of ['pak', 'ucas', 'utoc']) expect(read(`HumanitZ/Content/Paks/~mods/Cam_P.${ext}`)).toBe(`OLD ${ext}`)
    expect(exists('Cam_P.ucas')).toBe(false)
    expect(exists('Cam_P.utoc')).toBe(false)
  })

  it('finding 4: a replacement that is only config files is no mod — the working one comes back', async () => {
    const core = installPlayerUe4ss()
    write(game, `${core}/Mods/Camera/Scripts/main.lua`, 'working camera')
    await expect(installMods([makeZip('config-only', {
      ...MANUAL_INSTALL_PACK,
      'HumanitZ/Binaries/Win64/ue4ss/Mods/Camera/config.ini': 'cfg',
      'HumanitZ/Binaries/Win64/Mods/Camera/Scripts/main.lua': 'flat camera',
    })], null)).rejects.toThrow('INSTALL_INCOMPLETE')

    expect(read(`${core}/Mods/Camera/Scripts/main.lua`)).toBe('working camera')
  })

  it('finding 4: an IoStore partition with no .pak of its own updates fine', async () => {
    write(game, 'HumanitZ/Content/Paks/~mods/Big_1_P.ucas', 'OLD ucas')
    write(game, 'HumanitZ/Content/Paks/~mods/Big_1_P.utoc', 'OLD utoc')
    await installMods([makeZip('partition', { 'Big_1_P.ucas': 'NEW ucas', 'Big_1_P.utoc': 'NEW utoc' })], null)

    expect(read('HumanitZ/Content/Paks/~mods/Big_1_P.ucas')).toBe('NEW ucas')
    expect(read('HumanitZ/Content/Paks/~mods/Big_1_P.utoc')).toBe('NEW utoc')
  })

  it("finding 5: a mod's empty folder comes along", async () => {
    const core = installPlayerUe4ss()
    const src = path.join(root, 'src-presets')
    for (const [rel, content] of Object.entries(MANUAL_INSTALL_PACK)) write(src, rel, content)
    fs.mkdirSync(path.join(src, 'HumanitZ', 'Binaries', 'Win64', 'ue4ss', 'Mods', 'HZ_Camera', 'presets'), { recursive: true })
    const zip = path.join(root, 'presets.zip')
    execFileSync(sevenZipPath(), ['a', '-tzip', zip, '*'], { cwd: src })
    await installMods([zip], null)

    expect(fs.statSync(path.join(game, ...`${core}/Mods/HZ_Camera/presets`.split('/'))).isDirectory()).toBe(true)
  })
})
