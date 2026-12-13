import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { sevenZipPath } from '../../src/main/services/seven-zip'
import {
  isSafePath,
  validateEntries,
  analyzeArchiveStructure,
  buildEntryNameMap,
  validateArchiveLimits,
  resolveCollisionFreePath,
  extractZip,
  detectArchiveFormat,
  extract7z,
  isHostAllowed,
  downloadFile,
  MAX_TOTAL_UNCOMPRESSED_BYTES,
  MAX_ENTRY_COUNT,
} from '../../src/main/services/archive'

const IS_WINDOWS = process.platform === 'win32'
// The 7zzs HZMM ships (resources/7zip/) runs on Linux only.
const IS_LINUX = process.platform === 'linux'
const DEST = IS_WINDOWS ? 'C:\\tmp\\hzmm-extract' : '/tmp/hzmm-extract'

describe('archive.isHostAllowed — download allowlist matching (every redirect hop)', () => {
  it('matches listed hosts exactly', () => {
    expect(isHostAllowed('github.com', ['github.com'])).toBe(true)
    expect(isHostAllowed('files.nexus-cdn.com', ['files.nexus-cdn.com'])).toBe(true)
  })

  it('does NOT match subdomains of a bare entry (the old wildcard hole)', () => {
    // Regression: endsWith('.' + host) let a redirect hop reach gist.github.com
    // when only github.com was listed — contradicting the exact-match rule the
    // mod allowlist documents and tests.
    expect(isHostAllowed('gist.github.com', ['github.com'])).toBe(false)
    expect(isHostAllowed('evil.files.nexus-cdn.com', ['files.nexus-cdn.com'])).toBe(false)
  })

  it('matches subdomains only via an explicit *. entry, never the bare domain', () => {
    expect(isHostAllowed('objects.githubusercontent.com', ['*.githubusercontent.com'])).toBe(true)
    expect(isHostAllowed('release-assets.githubusercontent.com', ['*.githubusercontent.com'])).toBe(true)
    expect(isHostAllowed('githubusercontent.com', ['*.githubusercontent.com'])).toBe(false)
    expect(isHostAllowed('evilgithubusercontent.com', ['*.githubusercontent.com'])).toBe(false)
  })

  it('fails closed on a missing or empty allowlist', () => {
    expect(isHostAllowed('github.com', undefined)).toBe(false)
    expect(isHostAllowed('github.com', [])).toBe(false)
  })

  // Pins that downloadFile actually delegates to this matcher: a disallowed
  // initial URL rejects BEFORE any request is made, so no network is needed.
  it('downloadFile rejects a subdomain of a bare allowlist entry up front', async () => {
    await expect(
      downloadFile('https://gist.github.com/x.zip', path.join(os.tmpdir(), 'never-written.zip'), null, ['github.com'])
    ).rejects.toThrow(/not in the allowed list/)
  })

  it('downloadFile rejects http and a missing allowlist up front', async () => {
    const dest = path.join(os.tmpdir(), 'never-written.zip')
    await expect(downloadFile('http://github.com/x.zip', dest, null, ['github.com'])).rejects.toThrow(/not in the allowed list/)
    await expect(downloadFile('https://github.com/x.zip', dest, null, undefined)).rejects.toThrow(/not in the allowed list/)
  })
})

describe('archive.isSafePath — zip slip defense', () => {
  const safeEntries = [
    'file.txt',
    'folder/file.txt',
    'a/b/c/deep.pak',
    './root.txt',
    'HumanitZ/Content/Paks/mod.pak',
  ]

  for (const entry of safeEntries) {
    it(`allows safe entry "${entry}"`, () => {
      expect(isSafePath(entry, DEST)).toBe(true)
    })
  }

  const maliciousEntries = [
    '../escape.txt',
    '../../../../../../etc/passwd',
    IS_WINDOWS ? '..\\..\\..\\Windows\\System32\\drivers\\etc\\hosts' : '../../../../etc/hosts',
    'foo/../../../etc/shadow',
    'normal/../../../escape.txt',
    IS_WINDOWS ? 'C:\\Windows\\System32\\evil.dll' : '/etc/evil',
  ]

  for (const entry of maliciousEntries) {
    it(`blocks zip slip entry "${entry}"`, () => {
      expect(isSafePath(entry, DEST)).toBe(false)
    })
  }

  it('validateEntries throws with the offending name in the message', () => {
    expect(() => validateEntries(['../../escape.txt'], DEST)).toThrow(/escape\.txt/)
  })

  it('validateEntries passes when all entries are safe', () => {
    expect(() => validateEntries(['a.txt', 'b/c.pak'], DEST)).not.toThrow()
  })
})

describe('archive.analyzeArchiveStructure — mod type detection', () => {
  it('detects pak-only mod', () => {
    const result = analyzeArchiveStructure(['mod.pak', 'mod.ucas', 'mod.utoc'])
    expect(result.type).toBe('pak-only')
    expect(result.pakFiles).toHaveLength(3)
  })

  it('detects UE4SS mod with enabled.txt + lua', () => {
    const result = analyzeArchiveStructure(['MyMod/enabled.txt', 'MyMod/Scripts/main.lua'])
    expect(result.type).toBe('ue4ss-mod')
  })

  it('detects DLL-only UE4SS mod', () => {
    const result = analyzeArchiveStructure(['mod.dll'])
    expect(result.type).toBe('ue4ss-mod')
  })

  it('detects hybrid mod (PAK + UE4SS)', () => {
    const result = analyzeArchiveStructure([
      'MyMod/enabled.txt',
      'MyMod/Scripts/main.lua',
      'content.pak',
    ])
    expect(result.type).toBe('hybrid')
  })

  it('detects game-structure archive', () => {
    const result = analyzeArchiveStructure([
      'HumanitZ/Content/Paks/mod.pak',
      'HumanitZ/Binaries/Win64/stuff.dll',
    ])
    // Game structure with a DLL + no lua/pak is classified as ue4ss-mod by current
    // priority. The important thing is it's not 'complex' or undefined.
    expect(['game-structure', 'ue4ss-mod', 'hybrid']).toContain(result.type)
  })

  it('does not false-positive on just a pak file under a nested folder', () => {
    const result = analyzeArchiveStructure(['modA/assets/data.pak'])
    expect(result.type).toBe('pak-only')
  })
})

// Some mod archives ship a whole UE4SS beside the mod. Report 7TF7-7TAT
// (2026-11-29): HZMM read the bundled UE4SS as mods named after its folders
// (Win64 for dwmapi.dll, ue4ss for UE4SS.dll, UE4SS_v3.0.1-... in Bailing's
// pack) and its default mods (BPModLoaderMod ...) as the archive's own — which
// then rotated the player's copies out and deleted them. Entry lists below are
// the real files of Nexus mods 182 and 126.
describe('archive.analyzeArchiveStructure — a UE4SS bundled beside the mod', () => {
  const THINGS_ARE_LOOKING_UP = [
    'HumanitZ/Binaries/Win64/dwmapi.dll',
    'HumanitZ/Binaries/Win64/ue4ss/LICENSE',
    'HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/README.txt',
    'HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/Scripts/main.lua',
    'HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/data/hz_guns.txt',
    'HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/enabled.txt',
    'HumanitZ/Binaries/Win64/ue4ss/UE4SS-settings.ini',
    'HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll',
    'HumanitZ/Binaries/Win64/ue4ss/UE4SS_SDK_Backends/UE4SS.json',
  ]
  const BAILING_LUT = [
    'Bailing_LUT Color Enhancement Mod/Bailing_LutVisual_Client/Scripts/main.lua',
    'Bailing_LUT Color Enhancement Mod/Bailing_LutVisual_Client/dlls/main.dll',
    'Bailing_LUT Color Enhancement Mod/Bailing_LutVisual_Client/enabled.txt',
    'Bailing_LUT Color Enhancement Mod/Bailing_LutVisual_Client_p.pak',
    'Bailing_LUT Color Enhancement Mod/LUT_MOD Preview.pdf',
    'Bailing_LUT Color Enhancement Mod/UE4SS_v3.0.1-1028-gd7e7826d/dwmapi.dll',
    'Bailing_LUT Color Enhancement Mod/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/LICENSE',
    'Bailing_LUT Color Enhancement Mod/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/Mods/BPML_GenericFunctions/Scripts/main.lua',
    'Bailing_LUT Color Enhancement Mod/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/Mods/BPModLoaderMod/Scripts/main.lua',
    'Bailing_LUT Color Enhancement Mod/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/Mods/Keybinds/Scripts/main.lua',
    'Bailing_LUT Color Enhancement Mod/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/Mods/mods.txt',
    'Bailing_LUT Color Enhancement Mod/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/Mods/shared/UEHelpers/UEHelpers.lua',
    'Bailing_LUT Color Enhancement Mod/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/UE4SS-settings.ini',
    'Bailing_LUT Color Enhancement Mod/UE4SS_v3.0.1-1028-gd7e7826d/ue4ss/UE4SS.dll',
  ]
  const names = (r) => r.mods.map(m => `${m.modType}:${m.name}`)

  it('a game-layout pack: only the mod folder is a mod, the rest is the bundled UE4SS', () => {
    const r = analyzeArchiveStructure(THINGS_ARE_LOOKING_UP)
    expect(r.type).toBe('ue4ss-mod')
    expect(r.hasGameStructure).toBe(true)
    expect(names(r)).toEqual(['UE4SS:HZ_Camera'])
    expect(r.bundledUe4ssEntries.sort()).toEqual([
      'HumanitZ/Binaries/Win64/dwmapi.dll',
      'HumanitZ/Binaries/Win64/ue4ss/LICENSE',
      'HumanitZ/Binaries/Win64/ue4ss/UE4SS-settings.ini',
      'HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll',
      'HumanitZ/Binaries/Win64/ue4ss/UE4SS_SDK_Backends/UE4SS.json',
    ])
    expect(r.readmeFiles).toEqual(['HumanitZ/Binaries/Win64/ue4ss/Mods/HZ_Camera/README.txt'])
  })

  it('a wrapped pack: UE4SS\'s default mods are bundled, not the archive\'s mods', () => {
    const r = analyzeArchiveStructure(BAILING_LUT)
    expect(r.type).toBe('hybrid')
    expect(r.hasGameStructure).toBe(false)
    expect(names(r)).toEqual(['PAK:Bailing_LutVisual_Client_p', 'UE4SS:Bailing_LutVisual_Client'])
    const bundled = new Set(r.bundledUe4ssEntries)
    for (const e of BAILING_LUT.filter(n => n.includes('/UE4SS_v3.0.1-1028-gd7e7826d/'))) expect(bundled.has(e)).toBe(true)
    expect([...bundled].some(e => e.includes('Bailing_LutVisual_Client'))).toBe(false)
  })

  it('the flat layout (UE4SS.dll and Mods directly in Win64)', () => {
    const r = analyzeArchiveStructure([
      'HumanitZ/Binaries/Win64/UE4SS.dll',
      'HumanitZ/Binaries/Win64/xinput1_3.dll',
      'HumanitZ/Binaries/Win64/UE4SS-settings.ini',
      'HumanitZ/Binaries/Win64/Mods/Keybinds/Scripts/main.lua',
      'HumanitZ/Binaries/Win64/Mods/mods.txt',
      'HumanitZ/Binaries/Win64/Mods/MyMod/Scripts/main.lua',
    ])
    expect(names(r)).toEqual(['UE4SS:MyMod'])
    expect(r.bundledUe4ssEntries).toHaveLength(5)
    expect(r.bundledUe4ssEntries).not.toContain('HumanitZ/Binaries/Win64/Mods/MyMod/Scripts/main.lua')
  })

  it('a stray loader dll is not a mod; a shipped BPModLoaderMod without a bundled UE4SS still is', () => {
    expect(names(analyzeArchiveStructure(['Pack/dwmapi.dll', 'Pack/MyMod/Scripts/main.lua']))).toEqual(['UE4SS:MyMod'])
    const patched = analyzeArchiveStructure(['BPModLoaderMod/Scripts/main.lua'])
    expect(names(patched)).toEqual(['UE4SS:BPModLoaderMod'])
    expect(patched.bundledUe4ssEntries).toEqual([])
  })

  it('a plain mod has nothing bundled', () => {
    const r = analyzeArchiveStructure(['MyMod/enabled.txt', 'MyMod/Scripts/main.lua', 'MyMod/README.txt'])
    expect(r.bundledUe4ssEntries).toEqual([])
    expect(names(r)).toEqual(['UE4SS:MyMod'])
    expect(r.readmeFiles).toEqual(['MyMod/README.txt'])
  })

  // Review 2026-11-29 (Codex), findings 2, 4 and 5.
  it('entries stored with a leading "./": the flat UE4SS at the root is still bundled, Keybinds included', () => {
    const r = analyzeArchiveStructure([
      './UE4SS.dll',
      './UE4SS-settings.ini',
      './xinput1_3.dll',
      './Mods/Keybinds/Scripts/main.lua',
      './Mods/mods.txt',
      './Mods/MyMod/Scripts/main.lua',
    ])
    expect(names(r)).toEqual(['UE4SS:MyMod'])
    expect(r.bundledUe4ssEntries).toContain('./Mods/Keybinds/Scripts/main.lua')
    expect(r.bundledUe4ssEntries).not.toContain('./Mods/MyMod/Scripts/main.lua')
  })

  it('a C++ mod shipped with its pak and a bundled UE4SS is a hybrid, not "complex"', () => {
    const r = analyzeArchiveStructure([
      'Pack/MyCpp/dlls/main.dll',
      'Pack/MyCpp_P.pak',
      'Pack/UE4SS_v3/dwmapi.dll',
      'Pack/UE4SS_v3/ue4ss/UE4SS.dll',
      'Pack/UE4SS_v3/ue4ss/Mods/BPModLoaderMod/Scripts/main.lua',
    ])
    expect(r.type).toBe('hybrid')
    expect(names(r)).toEqual(['PAK:MyCpp', 'UE4SS:MyCpp'])
  })

  it('a loose pak beside a game-layout UE4SS is pak-only: the layout is judged by the mod\'s own files', () => {
    const entries = [
      'Cool_P.pak',
      'HumanitZ/', 'HumanitZ/Binaries/', 'HumanitZ/Binaries/Win64/',
      'HumanitZ/Binaries/Win64/dwmapi.dll',
      'HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll',
      'HumanitZ/Binaries/Win64/ue4ss/Mods/BPModLoaderMod/Scripts/main.lua',
    ]
    expect(analyzeArchiveStructure(entries).type).toBe('pak-only')
    // rar lists folders without the trailing slash
    expect(analyzeArchiveStructure(entries.map(e => e.replace(/\/$/, ''))).type).toBe('pak-only')
  })

  it('a helper dll beside the game exe is no mod (no "Win64" mod)', () => {
    const r = analyzeArchiveStructure([...THINGS_ARE_LOOKING_UP, 'HumanitZ/Binaries/Win64/dxgi.dll'])
    expect(names(r)).toEqual(['UE4SS:HZ_Camera'])
    const helperOnly = analyzeArchiveStructure(['HumanitZ/Binaries/Win64/dxgi.dll'])
    expect(helperOnly.type).toBe('game-structure')
    expect(helperOnly.mods).toEqual([])
  })

  it('UE4SS alone: nothing of the archive\'s own, its layout read from the whole archive', () => {
    const r = analyzeArchiveStructure([
      'HumanitZ/Binaries/Win64/dwmapi.dll',
      'HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll',
      'HumanitZ/Binaries/Win64/ue4ss/Mods/BPModLoaderMod/Scripts/main.lua',
      'README.txt',
    ])
    expect(r.mods).toEqual([])
    expect(r.type).toBe('game-structure')
    expect(r.bundledUe4ssEntries).toHaveLength(3)
  })
})

// Regression guard for zip-slip: validateEntries is the ONLY zip-slip defense
// (every StreamZip uses skipEntryNameValidation). A future refactor that drops
// the guard, or feeds it an unsafe entry, must fail here.
describe('archive.validateEntries — zip slip regression', () => {
  const rejectedEntries = [
    IS_WINDOWS ? '..\\..\\evil.dll' : '../../evil.dll',
    '../../../escape.txt',
    'good/../../escape.txt',
    IS_WINDOWS ? 'C:\\Windows\\System32\\evil.dll' : '/etc/evil',
  ]

  for (const entry of rejectedEntries) {
    it(`rejects entry "${entry}"`, () => {
      expect(() => validateEntries([entry], DEST)).toThrow()
    })

    it(`rejects "${entry}" even alongside safe entries`, () => {
      expect(() => validateEntries(['safe.pak', entry, 'also/safe.txt'], DEST)).toThrow()
    })
  }

  it('allows a fully-safe entry list', () => {
    expect(() => validateEntries(['a.pak', 'sub/b.pak'], DEST)).not.toThrow()
  })
})

// Regression for the backslash pak-only extraction bug: entries are validated
// and analyzed with `\`→`/` normalized names, but node-stream-zip / node-unrar-js
// key entries by the ORIGINAL raw name. buildEntryNameMap must round-trip
// normalized→original so the pak-only branch hands the raw name back to the
// extractor instead of the normalized one (which misses and writes nothing).
describe('archive.buildEntryNameMap — normalized→original mapping', () => {
  it('normalizes backslashes for analysis but preserves the original name', () => {
    const { entryNames, originalByNormalized } = buildEntryNameMap(['MyMod\\Cool_P.pak'])
    expect(entryNames).toEqual(['MyMod/Cool_P.pak'])
    expect(originalByNormalized.get('MyMod/Cool_P.pak')).toBe('MyMod\\Cool_P.pak')
  })

  it('leaves forward-slash names untouched', () => {
    const { entryNames, originalByNormalized } = buildEntryNameMap(['a/b/mod.pak'])
    expect(entryNames).toEqual(['a/b/mod.pak'])
    expect(originalByNormalized.get('a/b/mod.pak')).toBe('a/b/mod.pak')
  })

  it('keeps the first original when two names normalize to the same key', () => {
    const { originalByNormalized } = buildEntryNameMap(['dir\\x.pak', 'dir/x.pak'])
    expect(originalByNormalized.get('dir/x.pak')).toBe('dir\\x.pak')
  })
})

// Decompression-bomb guard: reject archives whose declared uncompressed totals
// blow past the ceilings, before any byte is written.
describe('archive.validateArchiveLimits — decompression bomb defense', () => {
  it('passes for a normal archive', () => {
    expect(() => validateArchiveLimits([1024, 2048, 4096])).not.toThrow()
  })

  it('passes at exactly the byte ceiling', () => {
    expect(() => validateArchiveLimits([MAX_TOTAL_UNCOMPRESSED_BYTES])).not.toThrow()
  })

  it('rejects when total uncompressed size exceeds the byte ceiling', () => {
    expect(() => validateArchiveLimits([MAX_TOTAL_UNCOMPRESSED_BYTES + 1])).toThrow(/decompression bomb/)
  })

  it('rejects when summed sizes exceed the byte ceiling', () => {
    const half = Math.ceil(MAX_TOTAL_UNCOMPRESSED_BYTES / 2) + 1
    expect(() => validateArchiveLimits([half, half])).toThrow(/decompression bomb/)
  })

  it('rejects when entry count exceeds the limit', () => {
    const tiny = new Array(MAX_ENTRY_COUNT + 1).fill(1)
    expect(() => validateArchiveLimits(tiny)).toThrow(/decompression bomb/)
  })

  it('passes at exactly the entry-count limit', () => {
    const sizes = new Array(MAX_ENTRY_COUNT).fill(1)
    expect(() => validateArchiveLimits(sizes)).not.toThrow()
  })
})

// Same-basename paks from different subfolders must not silently overwrite.
describe('archive.resolveCollisionFreePath — basename collision', () => {
  it('returns the path unchanged when nothing exists there', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-collide-'))
    try {
      const p = path.join(dir, 'mod.pak')
      expect(resolveCollisionFreePath(p)).toBe(p)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('appends " (2)" before the extension when the path is taken', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-collide-'))
    try {
      const p = path.join(dir, 'mod.pak')
      fs.writeFileSync(p, 'a')
      expect(resolveCollisionFreePath(p)).toBe(path.join(dir, 'mod (2).pak'))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps incrementing the suffix for repeated collisions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-collide-'))
    try {
      fs.writeFileSync(path.join(dir, 'mod.pak'), 'a')
      fs.writeFileSync(path.join(dir, 'mod (2).pak'), 'b')
      expect(resolveCollisionFreePath(path.join(dir, 'mod.pak'))).toBe(path.join(dir, 'mod (3).pak'))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Regression: archives produced by Windows built-in zip / PowerShell
// Compress-Archive store backslash separators (the exact case
// skipEntryNameValidation was turned on for). Extract-by-normalized-name used
// to find no entry and "succeed" with zero files; bulk extract used to write
// literal `a\b\c.pak` files on Linux. Fixtures are real zips (base64-embedded)
// whose entry names contain backslashes.
describe('archive.extractZip — backslash entry names', () => {
  // Single entry: Mods\CoolMod_P.pak ("FAKE PAK CONTENT")
  const PAK_ONLY_ZIP =
    'UEsDBBQAAAAAAKkM7lx5Ht2kEAAAABAAAAASAAAATW9kc1xDb29sTW9kX1AucGFrRkFLRSBQQUsgQ09OVEVOVFBLAQIUAxQAAAAAAKkM7lx5Ht2kEAAAABAAAAASAAAAAAAAAAAAAACAAQAAAABNb2RzXENvb2xNb2RfUC5wYWtQSwUGAAAAAAEAAQBAAAAAQAAAAAAA'
  // Two entries under HumanitZ\... (game-structure/hybrid layout)
  const GAME_STRUCTURE_ZIP =
    'UEsDBBQAAAAAAKkM7lyTR7zvBwAAAAcAAAAkAAAASHVtYW5pdFpcQ29udGVudFxQYWtzXH5tb2RzXENvb2wucGFrUEFLREFUQVBLAwQUAAAAAACpDO5c+R2jugYAAAAGAAAAOwAAAEh1bWFuaXRaXEJpbmFyaWVzXFdpbjY0XHVlNHNzXE1vZHNcQ29vbE1vZFxTY3JpcHRzXG1haW4ubHVhLS0gbHVhUEsBAhQDFAAAAAAAqQzuXJNHvO8HAAAABwAAACQAAAAAAAAAAAAAAIABAAAAAEh1bWFuaXRaXENvbnRlbnRcUGFrc1x+bW9kc1xDb29sLnBha1BLAQIUAxQAAAAAAKkM7lz5HaO6BgAAAAYAAAA7AAAAAAAAAAAAAACAAUkAAABIdW1hbml0WlxCaW5hcmllc1xXaW42NFx1ZTRzc1xNb2RzXENvb2xNb2RcU2NyaXB0c1xtYWluLmx1YVBLBQYAAAAAAgACALsAAACoAAAAAAA='

  const writeFixture = (dir, b64) => {
    const p = path.join(dir, 'fixture.zip')
    fs.writeFileSync(p, Buffer.from(b64, 'base64'))
    return p
  }
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true })
    .flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])

  it('pak-only: lands the pak at the destination root with real content', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-bszip-'))
    try {
      const zip = writeFixture(dir, PAK_ONLY_ZIP)
      const dest = path.join(dir, 'out')
      const analysis = await extractZip(zip, dest)
      expect(analysis.type).toBe('pak-only')
      const pak = path.join(dest, 'CoolMod_P.pak')
      expect(fs.existsSync(pak)).toBe(true)
      expect(fs.readFileSync(pak, 'utf-8')).toBe('FAKE PAK CONTENT')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('full extraction: restores the directory tree instead of literal backslash names', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-bszip-'))
    try {
      const zip = writeFixture(dir, GAME_STRUCTURE_ZIP)
      const dest = path.join(dir, 'out')
      await extractZip(zip, dest)
      const rel = walk(dest).map(f => path.relative(dest, f)).sort()
      expect(rel).toEqual([
        path.join('HumanitZ', 'Binaries', 'Win64', 'ue4ss', 'Mods', 'CoolMod', 'Scripts', 'main.lua'),
        path.join('HumanitZ', 'Content', 'Paks', '~mods', 'Cool.pak'),
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('analysis dedupes an IoStore trio into one mod entry', () => {
    const analysis = analyzeArchiveStructure(['X_P.pak', 'X_P.ucas', 'X_P.utoc'])
    expect(analysis.mods).toEqual([{ name: 'X', modType: 'PAK' }])
  })

  it('classifies uppercase extensions the same as lowercase', () => {
    const analysis = analyzeArchiveStructure(['MODS/BIGGUN.PAK'])
    expect(analysis.type).toBe('pak-only')
  })
})

// The Nexus CDN increasingly serves GUID paths with no extension, and the
// download flow falls back to naming everything .zip — so the installer must
// trust file content (magic bytes), never the extension.
describe('archive.detectArchiveFormat — magic byte sniffing', () => {
  let dir
  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-detect-')) })
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  const write = (name, bytes) => {
    const p = path.join(dir, name)
    fs.writeFileSync(p, Buffer.from(bytes))
    return p
  }

  it('detects zip (PK\x03\x04 local file header)', () => {
    expect(detectArchiveFormat(write('a.bin', [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]))).toBe('zip')
  })

  it('detects empty zip (PK\x05\x06 end-of-central-directory)', () => {
    expect(detectArchiveFormat(write('b.bin', [0x50, 0x4b, 0x05, 0x06, ...Array(18).fill(0)]))).toBe('zip')
  })

  it('detects rar v4 despite a .zip extension', () => {
    expect(detectArchiveFormat(write('c.zip', [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 0x01]))).toBe('rar')
  })

  it('detects rar v5 despite a .zip extension', () => {
    expect(detectArchiveFormat(write('d.zip', [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]))).toBe('rar')
  })

  it('detects 7z despite a .zip extension', () => {
    expect(detectArchiveFormat(write('e.zip', [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]))).toBe('7z')
  })

  it('returns unknown for an HTML error page saved as .zip', () => {
    expect(detectArchiveFormat(write('f.zip', Buffer.from('<html><body>403 Forbidden</body></html>')))).toBe('unknown')
  })

  it('returns unknown for an empty file', () => {
    expect(detectArchiveFormat(write('g.zip', []))).toBe('unknown')
  })

  it('returns unknown for a missing file instead of throwing', () => {
    expect(detectArchiveFormat(path.join(dir, 'does-not-exist.zip'))).toBe('unknown')
  })
})

describe.runIf(IS_LINUX)('archive.extract7z — 7z extraction', () => {
  let dir, pakOnly7z, ue4ss7z
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-7z-'))

    // pak-only fixture: sub/TestMod_P.pak + readme.txt
    const pakSrc = path.join(dir, 'pak-src')
    fs.mkdirSync(path.join(pakSrc, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(pakSrc, 'sub', 'TestMod_P.pak'), 'PAKDATA')
    fs.writeFileSync(path.join(pakSrc, 'readme.txt'), 'hello')
    pakOnly7z = path.join(dir, 'pak-only.7z')
    execFileSync(sevenZipPath(), ['a', pakOnly7z, '.'], { cwd: pakSrc })

    // ue4ss fixture: MyMod/Scripts/main.lua
    const ueSrc = path.join(dir, 'ue-src')
    fs.mkdirSync(path.join(ueSrc, 'MyMod', 'Scripts'), { recursive: true })
    fs.writeFileSync(path.join(ueSrc, 'MyMod', 'Scripts', 'main.lua'), 'print("hi")')
    ue4ss7z = path.join(dir, 'ue4ss.7z')
    execFileSync(sevenZipPath(), ['a', ue4ss7z, '.'], { cwd: ueSrc })
  })
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  it('is detected as 7z by magic bytes even when named .zip', () => {
    const disguised = path.join(dir, 'disguised.zip')
    fs.copyFileSync(pakOnly7z, disguised)
    expect(detectArchiveFormat(disguised)).toBe('7z')
  })

  it('analyzeOnly reports pak-only type with forward-slash entry names', async () => {
    const analysis = await extract7z(pakOnly7z, null, true)
    expect(analysis.type).toBe('pak-only')
    expect(analysis.mods).toEqual([{ name: 'TestMod', modType: 'PAK' }])
    expect(analysis.entryNames).toContain('sub/TestMod_P.pak')
  })

  it('pak-only extraction lands paks at destDir root and leaves no extras', async () => {
    const dest = path.join(dir, 'out-pak')
    await extract7z(pakOnly7z, dest)
    expect(fs.existsSync(path.join(dest, 'TestMod_P.pak'))).toBe(true)
    expect(fs.readFileSync(path.join(dest, 'TestMod_P.pak'), 'utf8')).toBe('PAKDATA')
    expect(fs.existsSync(path.join(dest, 'readme.txt'))).toBe(false)
    expect(fs.existsSync(path.join(dest, 'sub'))).toBe(false)
    expect(fs.readdirSync(dest).filter(n => n.startsWith('_hzmm'))).toEqual([])
  })

  it('non-pak-only extraction preserves directory structure', async () => {
    const dest = path.join(dir, 'out-ue')
    const analysis = await extract7z(ue4ss7z, dest)
    expect(analysis.type).toBe('ue4ss-mod')
    expect(fs.existsSync(path.join(dest, 'MyMod', 'Scripts', 'main.lua'))).toBe(true)
  })
})

describe.runIf(IS_LINUX)('archive.extract7z — links in a .7z never reach the destination', () => {
  // tests/fixtures/7z/README.md says what each archive holds and how it was
  // made. Each case extracts into <case>/dest, which already holds a mod of
  // the player's; the escaping links point at <case>/victim.
  const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/7z')
  let root
  beforeAll(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-7z-links-')) })
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

  function makeCase(name) {
    const dest = path.join(root, name, 'dest')
    const victim = path.join(root, name, 'victim')
    fs.mkdirSync(dest, { recursive: true })
    fs.mkdirSync(victim)
    fs.writeFileSync(path.join(dest, 'Players_P.pak'), 'PLAYER')
    return { dest, victim }
  }
  function linksIn(dir) {
    const found = []
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry)
      const st = fs.lstatSync(full)
      if (st.isSymbolicLink()) found.push(full)
      else if (st.isDirectory()) found.push(...linksIn(full))
    }
    return found
  }
  async function expectRejectedUntouched(fixture, type) {
    const archive = path.join(FIXTURES, fixture)
    expect((await extract7z(archive, null, true)).type).toBe(type)
    const { dest, victim } = makeCase(fixture)
    await expect(extract7z(archive, dest)).rejects.toThrow()
    expect(fs.readdirSync(victim)).toEqual([])
    expect(fs.readdirSync(dest)).toEqual(['Players_P.pak'])
    expect(fs.readFileSync(path.join(dest, 'Players_P.pak'), 'utf8')).toBe('PLAYER')
    expect(linksIn(path.dirname(dest))).toEqual([])
  }

  it('a pak-only archive: a link out of the folder, then a file through it', async () => {
    await expectRejectedUntouched('symlink-escape-pak.7z', 'pak-only')
  })

  it('a UE4SS mod: a link out of the folder, then a file through it', async () => {
    await expectRejectedUntouched('symlink-escape-mod.7z', 'ue4ss-mod')
  })

  it('a link that stays inside the mod (made on Linux)', async () => {
    await expectRejectedUntouched('symlink-inside-linux.7z', 'ue4ss-mod')
  })

  it('a link that stays inside the mod (a Windows symbolic link)', async () => {
    await expectRejectedUntouched('symlink-inside-windows.7z', 'ue4ss-mod')
  })
})

// The bundled 7zzs is a Linux binary: these run on Linux only.
describe.runIf(IS_LINUX)('archive.extract7z — names and errors that are not plain English', () => {
  // archive.ts asks 7-Zip for UTF-8 console text (-sccUTF-8) whatever the
  // system locale, and node-7z reads it as UTF-8: names in Chinese, and the
  // reason an extraction failed, must come back as they are, not as U+FFFD
  // or "?" (the Windows build hit both before it asked).
  let dir, cjk7z, clash7z
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-7z-names-'))
    const src = path.join(dir, 'src')
    fs.mkdirSync(path.join(src, '中文模組', 'Scripts'), { recursive: true })
    fs.writeFileSync(path.join(src, '中文模組', 'Scripts', 'main.lua'), 'print("hi")')
    fs.writeFileSync(path.join(src, '中文模組', '說明.txt'), 'read me')
    cjk7z = path.join(dir, 'cjk.7z')
    execFileSync(sevenZipPath(), ['a', cjk7z, '.'], { cwd: src })

    // A file and a folder of the same name: extracting it ends in an error
    // from the system itself.
    const src2 = path.join(dir, 'src2')
    fs.mkdirSync(path.join(src2, 'ClashMod', 'Scripts'), { recursive: true })
    fs.writeFileSync(path.join(src2, 'ClashMod', 'Scripts', 'main.lua'), 'print("hi")')
    fs.writeFileSync(path.join(src2, 'ClashMod', 'Other'), 'x')
    clash7z = path.join(dir, 'clash.7z')
    execFileSync(sevenZipPath(), ['a', clash7z, '.'], { cwd: src2 })
    execFileSync(sevenZipPath(), ['rn', clash7z, 'ClashMod/Other', 'ClashMod/Scripts'])
  })
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  it('reads entries named in Chinese as they are', async () => {
    const analysis = await extract7z(cjk7z, null, true)
    expect(analysis.entryNames).toEqual(expect.arrayContaining(['中文模組/', '中文模組/Scripts/main.lua', '中文模組/說明.txt']))
    expect(analysis.type).toBe('ue4ss-mod')
    expect(analysis.mods).toEqual([{ name: '中文模組', modType: 'UE4SS' }])
  })

  it('extracts them under the same names', async () => {
    const dest = path.join(dir, 'out')
    await extract7z(cjk7z, dest)
    expect(fs.readFileSync(path.join(dest, '中文模組', 'Scripts', 'main.lua'), 'utf8')).toBe('print("hi")')
    expect(fs.readFileSync(path.join(dest, '中文模組', '說明.txt'), 'utf8')).toBe('read me')
  })

  it('a failed extraction says why in readable text', async () => {
    const err = await extract7z(clash7z, path.join(dir, 'out-clash')).then(() => null, (e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toMatch(/\S/)
    expect(err.message).not.toContain('�')
  })
})
