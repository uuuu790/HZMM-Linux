import { join, relative, resolve, sep } from 'path'
import fs from 'fs'
import os from 'os'
import { net } from 'electron'
import configStore from './config-store'
import type { GameVersionInfo } from '../ipc/types'

const HUMANITZ_APP_ID = '1766060' // 遊戲本體 app id：appmanifest / 啟動 / news 同一個
const HUMANITZ_FOLDER_NAME = 'HumanitZ'

// undefined = not probed yet; null = probed, Steam not found.
let cachedSteamPath: string | null | undefined = undefined

// Linux Steam ships through several distinct install channels, each placing
// the Steam data root in a different location. Order matters: we prefer
// native installs (least quirks) before Flatpak / Snap sandboxed variants.
function getSteamCandidatePaths(): string[] {
  const home = os.homedir()
  return [
    // Native packages — Debian/Ubuntu .deb, Arch steam, Fedora rpm
    // ~/.steam/steam is usually a symlink to ~/.local/share/Steam
    join(home, '.local', 'share', 'Steam'),
    join(home, '.steam', 'steam'),
    join(home, '.steam', 'debian-installation'),
    join(home, '.steam', 'root'),
    // Flatpak — com.valvesoftware.Steam
    join(home, '.var', 'app', 'com.valvesoftware.Steam', 'data', 'Steam'),
    // Snap — canonical/steam
    join(home, 'snap', 'steam', 'common', '.local', 'share', 'Steam'),
    // Custom / non-standard
    join(home, 'Steam')
  ]
}

function getSteamPath(): string | null {
  if (cachedSteamPath !== undefined) return cachedSteamPath

  for (const p of getSteamCandidatePaths()) {
    try {
      // Verify it's a Steam install by checking for steamapps folder —
      // bare ~/Steam directories without steamapps are common (logs, etc).
      if (fs.existsSync(p) && fs.existsSync(join(p, 'steamapps'))) {
        cachedSteamPath = p
        return cachedSteamPath
      }
    } catch {
      continue
    }
  }

  cachedSteamPath = null
  return null
}

function parseLibraryFolders(steamPath: string): string[] {
  const vdfPath = join(steamPath, 'steamapps', 'libraryfolders.vdf')
  if (!fs.existsSync(vdfPath)) return [steamPath]

  // Unreadable/corrupt vdf must not throw: game:detect-path runs inside the
  // renderer's startup init chain, and an exception there wedges the splash.
  let content
  try {
    content = fs.readFileSync(vdfPath, 'utf-8')
  } catch {
    return [steamPath]
  }
  const paths = [steamPath]

  // VDF library paths on Linux are forward-slash style and need no unescaping.
  // The replace is harmless for Linux-only input and keeps the parser robust
  // if a manifest was imported from a Windows install.
  const pathMatches = content.matchAll(/"path"\s+"([^"]+)"/g)
  for (const m of pathMatches) {
    const p = m[1].replace(/\\\\/g, '\\')
    if (!paths.includes(p)) paths.push(p)
  }

  return paths
}

function detectGamePath(): string | null {
  const steamPath = getSteamPath()
  if (!steamPath) return null

  const libraryPaths = parseLibraryFolders(steamPath)

  for (const libPath of libraryPaths) {
    const gamePath = join(libPath, 'steamapps', 'common', HUMANITZ_FOLDER_NAME)
    if (fs.existsSync(gamePath)) {
      // Game files are still .exe — Proton runs them through Wine — so the
      // verification heuristic is unchanged from the Windows manager.
      try {
        const hasExe = fs.readdirSync(gamePath).some(f => f.toLowerCase().endsWith('.exe'))
        if (hasExe) return gamePath
      } catch { continue }
    }
  }

  return null
}

// Whether gamePath is the Steam-managed copy (under a Steam library's
// steamapps/common). Only then is launching via steam:// correct — a
// manually-set non-Steam copy isn't orchestrated by Steam. On Linux this
// also gates Proton: a Steam-managed copy gets the user's Proton/launch
// options; a non-Steam path has no Wine prefix to run through.
function isSteamGame(gamePath: string | null | undefined): boolean {
  const steamPath = getSteamPath()
  if (!steamPath || !gamePath) return false
  const norm = resolve(gamePath).toLowerCase()
  for (const lib of parseLibraryFolders(steamPath)) {
    const common = resolve(join(lib, 'steamapps', 'common')).toLowerCase()
    if (norm === common || norm.startsWith(common + sep)) return true
  }
  return false
}

// Whether a folder is a HumanitZ install: it holds the game's content folder,
// <folder>/HumanitZ/Content. An exe in the folder says nothing — a downloads
// folder has one too, and taken for the game it had mods "installed" into it
// and its exe started by Launch.
function isGameFolder(gamePath: string): boolean {
  try {
    return fs.statSync(join(gamePath, 'HumanitZ', 'Content')).isDirectory()
  } catch {
    return false
  }
}

function getPaksPath(gamePath: string): string | null {
  // UE4 mod loader path is identical under Proton — Wine maps the Windows
  // path layout 1:1 onto the Linux filesystem inside the game directory.
  const candidates = [
    join(gamePath, 'HumanitZ', 'Content', 'Paks', '~mods'),
    join(gamePath, 'HumanitZ', 'Content', 'Paks'),
    join(gamePath, 'Content', 'Paks', '~mods'),
    join(gamePath, 'Content', 'Paks')
  ]

  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }

  // Fallback: 在正確的 UE 結構下建立 Paks 目錄 — in a game folder only. A
  // folder that isn't one (the game was moved or removed, or a wrong folder
  // was set by an earlier version) gets no HumanitZ tree made in it: an
  // install there would report success and reach no game.
  if (isGameFolder(gamePath)) {
    const defaultPaks = join(gamePath, 'HumanitZ', 'Content', 'Paks')
    fs.mkdirSync(defaultPaks, { recursive: true })
    return defaultPaks
  }

  return null
}

// The engine mounts every .pak anywhere under Content/Paks (UE4's pak search
// walks subfolders), so a mod in Paks/mods/, Paks/LogicMods/ or a wrapper
// folder inside ~mods is live in game. Scanning only ~mods and the Paks root
// hid those mods from the Library — and from toggle, remove, conflicts and
// vanilla launch, which all work through this list. The walk is bounded so an
// unpacked asset tree dropped under Paks can't stall a scan.
const PAKS_SUBDIR_MAX_DEPTH = 4
const PAKS_SUBDIR_MAX_DIRS = 256

function listSubdirs(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > PAKS_SUBDIR_MAX_DEPTH) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return // unreadable folder — skip it, keep the rest of the scan
    }
    // Dirent.isDirectory() is false for symlinks/junctions, so a link loop
    // can't recurse forever.
    const names = entries
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => e.name)
      .sort()
    for (const name of names) {
      if (out.length >= PAKS_SUBDIR_MAX_DIRS) return
      const full = join(dir, name)
      out.push(full)
      walk(full, depth + 1)
    }
  }
  walk(root, 1)
  return out
}

/** A folder that can hold pak mods, and where it sits under Content/Paks. */
export interface PaksDir {
  dir: string
  /** Path relative to Content/Paks, '/'-separated; '' for the Paks root. */
  rel: string
}

function listPaksDirs(gamePath: string): PaksDir[] {
  // 掃描用：回傳所有存在的 Paks 路徑（含子資料夾），避免漏掉 mod。
  // Order matters to callers that take the first match: ~mods, then the
  // Paks root, then every other subfolder.
  const roots = [
    join(gamePath, 'HumanitZ', 'Content', 'Paks'),
    join(gamePath, 'Content', 'Paks')
  ]
  const result: PaksDir[] = []
  const seen = new Set<string>()
  const add = (dir: string, rel: string): void => {
    // Case-sensitive: on Linux Paks/Mods and Paks/mods are two folders, and
    // the game (through Wine) mounts the paks of both.
    const key = resolve(dir)
    if (seen.has(key)) return
    seen.add(key)
    result.push({ dir, rel })
  }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue
    const tildeMods = join(root, '~mods')
    if (fs.existsSync(tildeMods)) add(tildeMods, '~mods')
    add(root, '')
    for (const sub of listSubdirs(root)) add(sub, relative(root, sub).split(sep).join('/'))
  }
  return result
}

function getAllPaksPaths(gamePath: string): string[] {
  return listPaksDirs(gamePath).map(d => d.dir)
}

function getGameExe(gamePath: string | null | undefined): string | null {
  if (!gamePath || !fs.existsSync(gamePath)) return null
  let files
  try { files = fs.readdirSync(gamePath) } catch { return null }
  // Case-sensitive filesystem on Linux — lowercase compare so we match
  // whatever casing the publisher actually shipped.
  const exe = files.find(f => {
    const lower = f.toLowerCase()
    return lower.endsWith('.exe') &&
      !lower.includes('crash') &&
      !lower.includes('unins') &&
      !lower.includes('ue4prereq') &&
      !lower.includes('redist')
  })
  return exe ? join(gamePath, exe) : null
}

// The folder holding UE4SS.dll: Win64/ue4ss in today's layout, Win64 itself in
// the flat one UE4SS used before (3.0.x and older). null = no UE4SS core.
function getUe4ssCoreDir(gamePath: string): string | null {
  const win64 = join(gamePath, 'HumanitZ', 'Binaries', 'Win64')
  for (const dir of [join(win64, 'ue4ss'), win64]) {
    if (fs.existsSync(join(dir, 'UE4SS.dll'))) return dir
  }
  return null
}

// The Mods folder HZMM installs UE4SS mods into. With the core in
// Win64/ue4ss (today's layout, as Windows installs it): the Mods folder beside
// it and no other, as on Windows — a Mods folder of the other layout is never
// loaded there. With the core in Win64: on Linux that is HZMM's own Proton
// layout first — flattenUe4ssLayout (ue4ss.ts) moves UE4SS.dll up into Win64
// and leaves the Mods folder at Win64/ue4ss/Mods — then a flat UE4SS installed
// by hand, which keeps Win64/Mods. The order is the one Linux HZMM has always
// used. null = no such folder.
function getUe4ssModsPath(gamePath: string): string | null {
  const win64 = join(gamePath, 'HumanitZ', 'Binaries', 'Win64')
  const core = getUe4ssCoreDir(gamePath)
  const candidates = core === join(win64, 'ue4ss')
    ? [join(core, 'Mods')]
    : core
      ? [join(win64, 'ue4ss', 'Mods'), join(win64, 'Mods')]
      // No UE4SS.dll (removed, or quarantined by an antivirus): still list the
      // mods where they were.
      : [join(win64, 'ue4ss', 'Mods'), join(win64, 'Mods'), join(gamePath, 'ue4ss', 'Mods'), join(gamePath, 'Mods')]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

// Detect which Steam install channel is in use — surfaced to the UI so the
// Proton setup guide can mention sandbox-specific quirks (Flatpak permissions,
// Snap home confinement, etc.) when the user hits problems.
function getSteamInstallType(): 'flatpak' | 'snap' | 'native' | 'unknown' {
  const steamPath = getSteamPath()
  if (!steamPath) return 'unknown'
  if (steamPath.includes('.var/app/com.valvesoftware.Steam')) return 'flatpak'
  if (steamPath.includes('/snap/steam/')) return 'snap'
  return 'native'
}

// Proton's per-game Wine prefix lives under
// steamapps/compatdata/<appid>/pfx — in whichever LIBRARY the game is
// installed in, not necessarily the default Steam root. Mod files go in the
// real Linux game directory, not inside the prefix; the prefix matters for
// data the Windows build keeps under %LOCALAPPDATA% (save games).
function getProtonPrefix(): string | null {
  const steamPath = getSteamPath()
  if (!steamPath) return null
  for (const libPath of parseLibraryFolders(steamPath)) {
    const prefix = join(libPath, 'steamapps', 'compatdata', HUMANITZ_APP_ID, 'pfx')
    try {
      if (fs.existsSync(prefix)) return prefix
    } catch { /* unreadable library — try the next one */ }
  }
  return null
}

function fetchGameVersionFromSteamNews(): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const url = `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${HUMANITZ_APP_ID}&count=20&maxlength=0`
    const request = net.request(url)
    let body = ''

    request.on('response', (response) => {
      response.on('data', (chunk: Buffer) => { body += chunk.toString() })
      response.on('end', () => {
        try {
          const data = JSON.parse(body)
          const items = data?.appnews?.newsitems || []
          for (const item of items) {
            const match = item.title.match(/(\d+\.\d+(?:\.\w+)?)\s*(Update|Patch|Hotfix)/i)
            if (match) {
              resolve(match[1])
              return
            }
          }
          resolve(null)
        } catch {
          resolve(null)
        }
      })
    })

    request.on('error', () => resolve(null))
    request.end()

    setTimeout(() => { try { request.abort() } catch { /* already completed */ } resolve(null) }, 3000)
  })
}

function getGameVersionCached(): GameVersionInfo | null {
  const cached = configStore.get('cachedGameVersion')
  return cached || null
}

async function getGameVersion(gamePath: string | null | undefined): Promise<GameVersionInfo | null> {
  if (!gamePath) return null

  // Method 1: Steam appmanifest — local, fast, identical on all platforms
  let buildId: string | null = null
  let lastUpdated: string | null = null
  const steamPath = getSteamPath()
  if (steamPath) {
    const libraryPaths = parseLibraryFolders(steamPath)
    for (const libPath of libraryPaths) {
      const manifestPath = join(libPath, 'steamapps', `appmanifest_${HUMANITZ_APP_ID}.acf`)
      if (fs.existsSync(manifestPath)) {
        const content = fs.readFileSync(manifestPath, 'utf-8')
        const buildMatch = content.match(/"buildid"\s+"(\d+)"/)
        const updatedMatch = content.match(/"LastUpdated"\s+"(\d+)"/)
        if (buildMatch) {
          buildId = buildMatch[1]
          lastUpdated = updatedMatch ? new Date(parseInt(updatedMatch[1]) * 1000).toLocaleDateString() : null
        }
        break
      }
    }
  }

  // Method 2: Steam News API — version name parsing
  const versionName = await fetchGameVersionFromSteamNews()

  if (versionName || buildId) {
    const result = { versionName, buildId, lastUpdated }
    configStore.set('cachedGameVersion', result)
    return result
  }

  // Method 3 (Windows PowerShell file version) intentionally omitted —
  // not portable without bundling pefile/objdump dependencies, and we
  // already have two independent version sources above.
  return null
}

export {
  detectGamePath,
  isGameFolder,
  isSteamGame,
  getPaksPath,
  getAllPaksPaths,
  listPaksDirs,
  getGameExe,
  getUe4ssCoreDir,
  getUe4ssModsPath,
  getGameVersion,
  getGameVersionCached,
  getSteamPath,
  getSteamInstallType,
  getProtonPrefix,
  HUMANITZ_APP_ID
}
