import fs from 'fs'
import path from 'path'
import configStore from '../services/config-store'
import { getPaksPath, getAllPaksPaths, getUe4ssCoreDir, getUe4ssModsPath } from '../services/steam-detector'
import { extractZip, extractRar, extract7z, detectArchiveFormat, copyFile, canonEntry } from '../services/archive'
import logger from '../services/logger'
import { normalizeReadme } from '../services/readme-utils'
import { invalidateCache, isUe4ssMod } from './mods-scan'
import { syncUe4ssModRegistry, readUe4ssEnabledNames } from './mods-registry'
import { isPakFormOfMod } from './mods-order'
import { assertSafeSegment } from '../services/path-safety'
import type { BrowserWindow } from 'electron'
import type { InstalledArchive, InstallError } from './types'

/** A mod's identity as rotation / partial cleanup need it (archive analysis or receipt). */
interface ModRef {
  name: string
  modType: string
}

interface MovedFile {
  from: string
  to: string
  /** What rotateModsToBackup moved, and for which mod (absent elsewhere). */
  kind?: 'pak' | 'ue4ss' | 'readme'
  mod?: string
}

// Serializes the on-disk write phase of every mod mutation. installMods (this
// file) wraps its work in this; mods.ts imports it for toggle/remove. Sharing
// ONE chain across all of them stops concurrent IPC calls (e.g. a Nexus install
// landing while the user toggles a mod) from interleaving on the same
// ~mods / enabled.txt / mods.json / hybrid-link files and corrupting state.
let modWriteChain: Promise<unknown> = Promise.resolve()
function serializeModWrite<T>(task: () => T | Promise<T>): Promise<T> {
  const next = modWriteChain.then(() => task())
  modWriteChain = next.catch(() => {})
  return next
}

function copyDirSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true })
  const entries = fs.readdirSync(src)
  for (const entry of entries) {
    const srcPath = path.join(src, entry)
    const destPath = path.join(dest, entry)
    const stat = fs.statSync(srcPath)
    if (stat.isDirectory()) {
      copyDirSync(srcPath, destPath)
    } else {
      fs.copyFileSync(srcPath, destPath)
    }
  }
}

// Copy into `to` every file of `from` that `to` lacks (folders made as needed).
function copyMissingInto(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from)) {
    const src = path.join(from, entry)
    const dest = path.join(to, entry)
    if (fs.statSync(src).isDirectory()) copyMissingInto(src, dest)
    else if (!fs.existsSync(dest)) fs.copyFileSync(src, dest)
  }
}

// renameSync throws EXDEV across volumes (e.g. game on D:, %APPDATA% on C:).
// Fall back to copy + remove so the rotate-on-overwrite flow works regardless
// of which drive the user installs HumanitZ on.
//
// Copy + remove is not one step the way a rename is, so it is made to end like
// one: either `src` is at `dest`, or it throws with `src` as it was and nothing
// at `dest`. A folder can be copied whole and still refuse to go — a dll in it
// that the running game has loaded can be read but not deleted — after other
// files of it are already gone. The copy is whole by then, so what went missing
// is put back from it before the error goes on. (Callers record a move only
// once it returned: the copy of a move that threw is nobody's, and was being
// deleted with the backup folder while the source sat there half empty.)
//
// `leaveSource`: for moving a backup back into place — once the copy is whole
// the files are home, and a source that won't go is only a leftover.
function moveAcrossVolume(src: string, dest: string, { leaveSource = false }: { leaveSource?: boolean } = {}): void {
  try {
    fs.renameSync(src, dest)
    return
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
  }
  const isDir = fs.statSync(src).isDirectory()
  try {
    if (isDir) copyDirSync(src, dest)
    else fs.copyFileSync(src, dest)
  } catch (err) {
    // A partial copy (disk full) is not a backup of anything.
    try { fs.rmSync(dest, { recursive: true, force: true }) } catch { /* best-effort */ }
    throw err
  }
  try {
    if (isDir) fs.rmSync(src, { recursive: true, force: true })
    else fs.unlinkSync(src)
  } catch (err) {
    if (leaveSource) {
      logger.warn(`Moved ${src} to ${dest}, but the source could not be removed: ${(err as Error).message}`)
      return
    }
    try {
      if (isDir) copyMissingInto(dest, src)
      fs.rmSync(dest, { recursive: true, force: true })
    } catch (backErr) {
      // The whole copy stays where it is, and the caller is told: it may hold
      // the only copy of what the source lost.
      (err as InstallError).copyKeptAt = dest
      logger.error(`Could not put ${src} back together after a failed move (a whole copy is at ${dest}): ${(backErr as Error).message}`)
    }
    throw err
  }
}

// UE4SS's own loader dlls: a folder holding only these (a bundled UE4SS, or
// Win64 in a game-layout pack) is not a mod.
const UE4SS_LOADER_DLLS = new Set(['ue4ss.dll', 'dwmapi.dll', 'xinput1_3.dll', 'd3d11.dll', 'dsound.dll'])

// Recursively find UE4SS mod folders (those containing Scripts/main.lua, main.lua, or .dll)
function findUe4ssFolders(dir: string): Array<{ name: string; path: string }> {
  const results: Array<{ name: string; path: string }> = []
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry)
    // Skip entries that can't be stat'd (broken symlink in a hand-made zip)
    // instead of aborting the whole install.
    let stat
    try { stat = fs.statSync(full) } catch { continue }
    if (!stat.isDirectory()) continue
    const hasScripts = fs.existsSync(path.join(full, 'Scripts', 'main.lua'))
    const hasMain = fs.existsSync(path.join(full, 'main.lua'))
    // UE4SS cppmod entry point is `<Mod>/dlls/main.dll`; first-level .dll
    // is a fallback in case the zip was packed unusually. Case-insensitive:
    // Linux won't paper over `MOD.DLL`.
    const hasDll = fs.existsSync(path.join(full, 'dlls', 'main.dll'))
      || fs.readdirSync(full).some(f => f.toLowerCase().endsWith('.dll') && !UE4SS_LOADER_DLLS.has(f.toLowerCase()))
    if (hasScripts || hasMain || hasDll) {
      results.push({ name: entry, path: full })
    } else {
      // Recurse into subdirectories (zip may have a wrapper folder)
      results.push(...findUe4ssFolders(full))
    }
  }
  return results
}

// UE4SS installed but its Mods folder gone (deleted by hand, an antivirus, a
// tool): recreate it where that UE4SS reads mods, instead of failing with
// "install UE4SS first" while HZMM shows UE4SS as installed. null = no UE4SS.
// The recreated folder is empty — UE4SS's own shared Lua libraries are gone
// with the old one — so the install tells the window to offer a repair
// (ue4ss:needs-repair, sent by installModsLocked).
let modsFolderRecreated = false

function ensureUe4ssModsPath(gamePath: string): string | null {
  const existing = getUe4ssModsPath(gamePath)
  if (existing) return existing
  const coreDir = getUe4ssCoreDir(gamePath)
  if (!coreDir) return null
  // Linux: Win64/ue4ss/Mods whichever of the two places the core is in — where
  // HZMM's Proton layout keeps the Mods folder (flattenUe4ssLayout moves only
  // the core up into Win64), where getUe4ssModsPath looks first, and the folder
  // a repair (a reinstall, flattened again) fills back in. No Mods folder was
  // left anywhere, so the repair leaves no mods behind in either layout.
  const modsPath = path.join(gamePath, 'HumanitZ', 'Binaries', 'Win64', 'ue4ss', 'Mods')
  fs.mkdirSync(modsPath, { recursive: true })
  modsFolderRecreated = true
  logger.warn(`UE4SS Mods folder was missing — recreated: ${modsPath}`)
  return modsPath
}

// An archive entry's path under `root`; null for names that would leave it.
function entryPath(root: string, entry: string): string | null {
  const parts = canonEntry(entry).split('/').filter(Boolean)
  if (parts.length === 0 || parts.includes('..')) return null
  return path.join(root, ...parts)
}

// Delete a bundled UE4SS's files (analysis.bundledUe4ssEntries) from an
// extracted tree so only the mod is left to install. Files only: a folder in
// that list may also hold the mod itself (ue4ss/Mods/<the mod>). A file that
// can't be deleted (a scanner holding a just-extracted dll past the retries)
// fails the install: left behind, it could be copied over the player's UE4SS
// or taken for a mod.
function pruneBundledUe4ss(root: string, entries: readonly string[]): void {
  for (const entry of entries) {
    const file = entryPath(root, entry)
    if (!file) continue
    let isFile = false
    try {
      isFile = fs.lstatSync(file).isFile()
    } catch (err) {
      // Only "not there" means not extracted; a file a scanner holds is still there.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    if (isFile) fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 100 })
  }
}

// The child folder of `dir` named `name` (any case), or null.
function childDirCI(dir: string, name: string): string | null {
  let entries: string[]
  try { entries = fs.readdirSync(dir) } catch { return null }
  const hit = entries.find(e => e.toLowerCase() === name)
  if (!hit) return null
  const full = path.join(dir, hit)
  try { return fs.lstatSync(full).isDirectory() ? full : null } catch { return null }
}

// The UE4SS Mods folders of an extracted game-layout tree: the
// HumanitZ/Binaries/Win64/ue4ss/Mods of today's layout and the flat
// HumanitZ/Binaries/Win64/Mods.
function findPackModsDirs(root: string): string[] {
  let win64: string | null = root
  for (const seg of ['humanitz', 'binaries', 'win64']) win64 = win64 ? childDirCI(win64, seg) : null
  if (!win64) return []
  const ue4ss = childDirCI(win64, 'ue4ss')
  return [ue4ss ? childDirCI(ue4ss, 'mods') : null, childDirCI(win64, 'mods')].filter((d): d is string => d !== null)
}

// Whether `dir` holds a file other than those in `skipFiles` (resolved, lowercased).
function holdsAFile(dir: string, skipFiles: ReadonlySet<string>): boolean {
  return fs.readdirSync(dir).some(e => {
    const full = path.join(dir, e)
    const st = fs.lstatSync(full)
    return (st.isFile() && !skipFiles.has(path.resolve(full).toLowerCase())) || (st.isDirectory() && holdsAFile(full, skipFiles))
  })
}

// The mod folders in a pack's Mods folder: every subfolder that still holds a
// file of its own (a bundled default mod is left empty by the prune, and holds
// only bundled files should one outlive it).
function listPackModFolders(modsDir: string, skipFiles: ReadonlySet<string>): Array<{ name: string; path: string }> {
  return fs.readdirSync(modsDir)
    .map(name => ({ name, path: path.join(modsDir, name) }))
    .filter(f => fs.lstatSync(f.path).isDirectory() && holdsAFile(f.path, skipFiles))
}

// Copy an extracted tree into the game folder file by file, leaving out the
// folders in `skipDirs` (installed elsewhere) and the files in `skipFiles` —
// both as resolved, lowercased paths. Folders are made as files need them;
// `keepEmptyDirs` (a mod's own folder) makes every folder it enters — a mod
// may ship an empty one it writes into later (presets, saves).
function copyTreeInto(src: string, dest: string, skipDirs: ReadonlySet<string>, skipFiles: ReadonlySet<string>, keepEmptyDirs = false): void {
  if (keepEmptyDirs) fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src)) {
    const from = path.join(src, entry)
    const key = path.resolve(from).toLowerCase()
    const st = fs.lstatSync(from)
    if (st.isDirectory()) {
      if (!skipDirs.has(key)) copyTreeInto(from, path.join(dest, entry), skipDirs, skipFiles, keepEmptyDirs)
    } else if (st.isFile() && !skipFiles.has(key)) {
      fs.mkdirSync(dest, { recursive: true })
      fs.copyFileSync(from, path.join(dest, entry))
    }
  }
}

// Install an archive meant for the game folder through a temp folder, with
// UE4SS installed: the player's UE4SS stays as it is. A bundled UE4SS is
// dropped (its files are also kept out of the final copy, should one outlive
// the prune); the pack's UE4SS mods go to the Mods folder the player's UE4SS
// reads, whatever layout the pack was built for; the pack's Mods registry
// (mods.txt / mods.json) never replaces the player's. Everything else lands
// where the pack's layout puts it.
async function installArchiveStaged(
  extractFn: typeof extractZip, filePath: string, gamePath: string, bundled: readonly string[],
): Promise<void> {
  const tempDir = path.join(gamePath, '_hzmm_install_temp')
  try {
    // Stale leftovers from a crashed install would otherwise land in the game.
    fs.rmSync(tempDir, { recursive: true, force: true })
    await extractFn(filePath, tempDir)
    pruneBundledUe4ss(tempDir, bundled)
    // Bundled files are kept out of every copy below, should one outlive the prune.
    const bundledFiles = new Set(bundled.map(e => entryPath(tempDir, e)).filter((p): p is string => p !== null)
      .map(p => path.resolve(p).toLowerCase()))
    const packModsDirs = findPackModsDirs(tempDir)
    // A pack carrying a mod for both layouts: the variant of the player's layout
    // wins, instead of the two being copied one over the other.
    // Linux: told by the Mods folder in use, not by the core — HZMM's Proton
    // layout has its core in Win64 and its Mods folder in Win64/ue4ss/Mods
    // (none yet: ensureUe4ssModsPath makes that one).
    const modsInUse = getUe4ssModsPath(gamePath)
    const playerFlat = !!modsInUse && path.basename(path.dirname(modsInUse)).toLowerCase() !== 'ue4ss'
    const matchesPlayer = (dir: string) => (path.basename(path.dirname(dir)).toLowerCase() === 'ue4ss') !== playerFlat
    const modFolders = new Map<string, { name: string; path: string }>()
    for (const dir of [...packModsDirs].sort((a, b) => Number(matchesPlayer(a)) - Number(matchesPlayer(b)))) {
      for (const folder of listPackModFolders(dir, bundledFiles)) modFolders.set(folder.name.toLowerCase(), folder)
    }
    if (modFolders.size > 0) {
      const modsPath = ensureUe4ssModsPath(gamePath)
      if (!modsPath) throw new Error('UE4SS Mods folder not found. Please install UE4SS first.')
      for (const folder of modFolders.values()) copyTreeInto(folder.path, path.join(modsPath, folder.name), new Set(), bundledFiles, true)
    }
    copyTreeInto(tempDir, gamePath, new Set(packModsDirs.map(d => path.resolve(d).toLowerCase())), bundledFiles)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

// Move (not delete) existing mod files into a backup folder so a failed
// install can restore them. Pushes each { from, to } into the caller-supplied
// `moved` array IMMEDIATELY after every successful move (and returns it), so a
// throw partway through (EPERM/EBUSY on a locked pak, ENOSPC in the cross-volume
// branch) still leaves the already-rotated entries visible to withRollback's
// catch — otherwise those originals would be silently destroyed.
function rotateModsToBackup(gamePath: string, mods: readonly ModRef[], backupRoot: string, moved: MovedFile[] = []): MovedFile[] {
  const allPaksPaths = getAllPaksPaths(gamePath)
  const ue4ssModsPath = getUe4ssModsPath(gamePath)
  let counter = 0

  for (const mod of mods) {
    // Defense in depth: mod.name is derived from archive entry paths and reaches
    // moveAcrossVolume (a destructive move) and the path.join targets below.
    // analyzeArchiveStructure already drops traversal names; re-check here so no
    // crafted name can build an fs target that escapes the mods/paks roots.
    try {
      assertSafeSegment('modName', mod.name)
    } catch {
      logger.warn(`Skipping mod with unsafe name during rollback rotation: ${String(mod.name)}`)
      continue
    }
    if (mod.modType === 'PAK') {
      // Directory scan with the prefix-aware matcher, not a fixed candidate
      // list: mod.name comes from the NEW archive (no order prefix), but the
      // outgoing file may carry one (z1_Cool for Cool, via conflict "make it
      // win"). Missing it would leave old and new pak side by side — and the
      // z1_ old version keeps winning the alphabetical mount order.
      for (const pp of allPaksPaths) {
        let names: string[] = []
        try { names = fs.readdirSync(pp) } catch { continue /* paks dir missing/unreadable */ }
        for (const fn of names) {
          if (!isPakFormOfMod(fn, mod.name)) continue
          const fp = path.join(pp, fn)
          const bp = path.join(backupRoot, `${counter++}_${fn}`)
          moveAcrossVolume(fp, bp)
          moved.push({ from: fp, to: bp, kind: 'pak', mod: mod.name })
        }
      }
      const readmePath = path.join(configStore.getConfigDir(), 'readmes', `${mod.name}.txt`)
      if (fs.existsSync(readmePath)) {
        const bp = path.join(backupRoot, `${counter++}_readme_${mod.name}.txt`)
        try { moveAcrossVolume(readmePath, bp); moved.push({ from: readmePath, to: bp, kind: 'readme', mod: mod.name }) } catch { /* best-effort */ }
      }
    } else if (mod.modType === 'UE4SS' && ue4ssModsPath) {
      const modDir = path.join(ue4ssModsPath, mod.name)
      if (fs.existsSync(modDir)) {
        const bp = path.join(backupRoot, `${counter++}_ue4ss_${mod.name}`)
        moveAcrossVolume(modDir, bp)
        moved.push({ from: modDir, to: bp, kind: 'ue4ss', mod: mod.name })
      }
    }
  }
  return moved
}

// Remove (partial) files a failed extract wrote under the archive's ORIGINAL
// pak names. restoreFromBackup only cleans each entry's rotated `from` path —
// which since the prefix-aware rotation may be z1_Cool_P.pak while the extract
// wrote Cool_P.pak, so a corrupt half-written pak would otherwise survive next
// to the restored original. Paths restoreFromBackup owns are skipped.
function removeLandedPakPartials(gamePath: string, mods: readonly ModRef[], moved: readonly MovedFile[]): void {
  const movedFrom = new Set(moved.map(m => String(m.from).toLowerCase()))
  const allPaksPaths = getAllPaksPaths(gamePath)
  for (const mod of mods) {
    if (mod.modType !== 'PAK') continue
    try { assertSafeSegment('modName', mod.name) } catch { continue }
    for (const pp of allPaksPaths) {
      // Every landed-name form the extract can write: pak plus its IoStore
      // siblings (.ucas/.utoc travel with the pak into the paks dir).
      for (const body of [`${mod.name}_P`, mod.name]) {
        for (const ext of ['pak', 'ucas', 'utoc']) {
          const fp = path.join(pp, `${body}.${ext}`)
          if (movedFrom.has(fp.toLowerCase())) continue
          try {
            if (fs.existsSync(fp)) fs.unlinkSync(fp)
          } catch { /* best-effort */ }
        }
      }
    }
  }
}

// Every place a UE4SS mod folder of these names could sit — the Mods folder in
// use and those of both layouts — as resolved, lowercased paths of the folders
// that exist. Taken before an install: the Mods folder in use can change
// during it (a bundled UE4SS landing), so "not rotated" alone doesn't prove a
// folder new.
function existingUe4ssModDirs(gamePath: string, mods: readonly ModRef[]): Set<string> {
  const win64 = path.join(gamePath, 'HumanitZ', 'Binaries', 'Win64')
  const roots = [getUe4ssModsPath(gamePath), path.join(win64, 'ue4ss', 'Mods'), path.join(win64, 'Mods'),
    path.join(gamePath, 'ue4ss', 'Mods'), path.join(gamePath, 'Mods')].filter((r): r is string => !!r)
  const found = new Set<string>()
  for (const mod of mods) {
    if (mod.modType !== 'UE4SS') continue
    try { assertSafeSegment('modName', mod.name) } catch { continue }
    for (const root of roots) {
      const dir = path.join(root, mod.name)
      if (fs.existsSync(dir)) found.add(path.resolve(dir).toLowerCase())
    }
  }
  return found
}

/** What an install writes, as far as its rollback needs to know. */
interface InstallPlan {
  /** Each pak-family file the archive puts down, where it lands, and its mod. */
  landings?: ReadonlyArray<{ mod: string; dest: string }>
  /** The UE4SS mod folders a game-layout archive extracted whole writes into
   *  (either layout's Mods folder, whatever UE4SS is installed). */
  ue4ssDests?: ReadonlyArray<{ mod: string; dest: string }>
}

const PAK_FAMILY = /\.(pak|ucas|utoc)$/i
// The mod a pak-family file belongs to, named as analyzeArchiveStructure names it.
const pakModName = (file: string): string => path.basename(file).replace(PAK_FAMILY, '').replace(/_P$/, '')

// Whether the engine mounts a file there: anywhere under Content/Paks.
function isMountedPak(gamePath: string, file: string): boolean {
  const f = path.resolve(file).toLowerCase()
  return [path.join(gamePath, 'HumanitZ', 'Content', 'Paks'), path.join(gamePath, 'Content', 'Paks')]
    .some(root => f.startsWith(path.resolve(root).toLowerCase() + path.sep))
}

// The UE4SS mod folders a game-layout archive extracted as a whole writes
// into: HumanitZ/Binaries/Win64/(ue4ss/)Mods/<name> for each of its UE4SS mods.
function packUe4ssDests(gamePath: string, entryNames: readonly string[], mods: readonly ModRef[]): Array<{ mod: string; dest: string }> {
  const out = new Map<string, { mod: string; dest: string }>()
  for (const mod of mods) {
    if (mod.modType !== 'UE4SS') continue
    try { assertSafeSegment('modName', mod.name) } catch { continue }
    for (const n of entryNames) {
      const m = canonEntry(n).match(/^(HumanitZ\/Binaries\/Win64\/(?:ue4ss\/)?Mods)\/([^/]+)\//i)
      if (!m || m[2].toLowerCase() !== mod.name.toLowerCase()) continue
      const dest = entryPath(gamePath, `${m[1]}/${m[2]}`)
      if (dest) out.set(path.resolve(dest).toLowerCase(), { mod: mod.name, dest })
    }
  }
  return [...out.values()]
}

// Move aside what the install will write over that rotation by name doesn't
// see: a pak at the archive's own destination (deeper than the Paks scan
// reaches, or outside it), a mod folder of the other layout or of a UE4SS
// that isn't found. Recorded like the rest, so a failure puts them back.
function rotatePlanDestinations(plan: InstallPlan, backupRoot: string, moved: MovedFile[]): void {
  let counter = 0
  const stash = (from: string, kind: 'pak' | 'ue4ss', mod: string) => {
    if (!fs.existsSync(from)) return
    const to = path.join(backupRoot, `plan${counter++}_${kind}_${path.basename(from)}`)
    moveAcrossVolume(from, to)
    moved.push({ from, to, kind, mod })
  }
  for (const l of plan.landings || []) stash(l.dest, 'pak', l.mod)
  for (const d of plan.ue4ssDests || []) stash(d.dest, 'ue4ss', d.mod)
}

// Remove what a failed install created from nothing: UE4SS mod folders (in the
// Mods folder in use and at the archive's own destinations) and pak-family
// files at their landing places. Originals, where there were any, are in
// `moved` and come back through restoreFromBackup; whatever existed before the
// install (`before`) is the player's even if it couldn't be moved, and stays.
// A half-copied new mod folder left in Mods would be loaded by UE4SS.
function removeLandedPartials(gamePath: string, mods: readonly ModRef[], moved: readonly MovedFile[], before: ReadonlySet<string>, plan: InstallPlan): void {
  const movedFrom = new Set(moved.map(m => path.resolve(m.from).toLowerCase()))
  const isNew = (p: string) => !movedFrom.has(path.resolve(p).toLowerCase()) && !before.has(path.resolve(p).toLowerCase())
  const ue4ssModsPath = getUe4ssModsPath(gamePath)
  const dirs = (plan.ue4ssDests || []).map(d => d.dest)
  for (const mod of mods) {
    if (mod.modType !== 'UE4SS' || !ue4ssModsPath) continue
    try { assertSafeSegment('modName', mod.name) } catch { continue }
    dirs.push(path.join(ue4ssModsPath, mod.name))
  }
  for (const dir of dirs) {
    if (!isNew(dir)) continue
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort */ }
  }
  for (const l of plan.landings || []) {
    if (!isNew(l.dest)) continue
    try { fs.rmSync(l.dest, { force: true }) } catch { /* best-effort */ }
  }
}

// What existed before the install, of everything removeLandedPartials may
// remove: the UE4SS mod folders of the archive's names in any candidate Mods
// folder (the one in use can change during an install — a bundled UE4SS
// landing), and the landing places of its pak-family files.
function existingBeforeInstall(gamePath: string, mods: readonly ModRef[], plan: InstallPlan): Set<string> {
  const found = existingUe4ssModDirs(gamePath, mods)
  for (const p of [...(plan.ue4ssDests || []), ...(plan.landings || [])].map(x => x.dest)) {
    if (fs.existsSync(p)) found.add(path.resolve(p).toLowerCase())
  }
  return found
}

// The mods whose working copy was moved aside but whose replacement is not
// where the game loads it — an archive laid out in a way the install misreads
// would otherwise cost the player that mod once the backup is dropped. A pak
// mod: every pak-family file the archive has for it must have landed under
// Content/Paks. A UE4SS mod: its folder in the Mods folder in use must be a
// mod (an entry point, not only config files).
function findMissingReplacements(gamePath: string, mods: readonly ModRef[], moved: readonly MovedFile[], plan: InstallPlan): string[] {
  const rotated = (kind: MovedFile['kind']) => new Set(moved.filter(m => m.kind === kind && m.mod).map(m => String(m.mod).toLowerCase()))
  const rotatedPaks = rotated('pak')
  const rotatedUe4ss = rotated('ue4ss')
  const ue4ssModsPath = getUe4ssModsPath(gamePath)
  const missing = new Set<string>()
  for (const mod of mods) {
    const key = mod.name.toLowerCase()
    if (mod.modType === 'PAK' && rotatedPaks.has(key)) {
      const mine = (plan.landings || []).filter(l => l.mod.toLowerCase() === key)
      const landed = mine.length > 0
        ? mine.every(l => fs.existsSync(l.dest) && isMountedPak(gamePath, l.dest))
        : getAllPaksPaths(gamePath).some(pp => {
          let names: string[] = []
          try { names = fs.readdirSync(pp) } catch { /* unreadable */ }
          return names.some(fn => /\.pak(\.disabled)?$/i.test(fn) && isPakFormOfMod(fn, mod.name))
        })
      if (!landed) missing.add(mod.name)
    } else if (mod.modType === 'UE4SS' && rotatedUe4ss.has(key)) {
      const dir = ue4ssModsPath ? path.join(ue4ssModsPath, mod.name) : null
      if (!dir || !fs.existsSync(dir) || !isUe4ssMod(dir)) missing.add(mod.name)
    }
  }
  return [...missing]
}

// Put backed-up originals back where they were (removing partial-extract
// leftovers at the destination first). Returns the entries that FAILED to
// restore so the caller can decide whether the backup folder is still needed —
// a failed move means the original's only surviving copy is still in backup.
function restoreFromBackup(moved: readonly MovedFile[]): MovedFile[] {
  const failed: MovedFile[] = []
  for (const { from, to } of moved) {
    try {
      if (fs.existsSync(from)) {
        if (fs.statSync(from).isDirectory()) fs.rmSync(from, { recursive: true, force: true })
        else fs.unlinkSync(from)
      }
      moveAcrossVolume(to, from, { leaveSource: true })
    } catch (err) {
      logger.error(`Rollback failed for ${from}: ${(err as Error).message}`)
      failed.push({ from, to })
    }
  }
  return failed
}

// Run `work` with all of `mods`' existing on-disk artifacts moved aside.
// On success: drop the backup. On throw: restore the originals (after
// cleaning any partial new files) and rethrow. Use instead of
// cleanExistingMod so a mid-extract failure doesn't leave the user with
// no old version AND no working new version.
async function withRollback<T>(gamePath: string, mods: readonly ModRef[] | null | undefined, work: () => T | Promise<T>, plan: InstallPlan = {}): Promise<T> {
  if (!mods || mods.length === 0) return work()
  const backupRoot = path.join(configStore.getConfigDir(), 'install-rollback', String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8))
  fs.mkdirSync(backupRoot, { recursive: true })
  // Build the `moved` list here and hand it to rotateModsToBackup so entries
  // are recorded incrementally: a mid-rotation throw still leaves the partial
  // list visible to the catch below, which then restores those originals.
  const moved: MovedFile[] = []
  const before = existingBeforeInstall(gamePath, mods, plan)
  // Partial-cleanup is only safe once rotation COMPLETED: before that, a file
  // at a landed name may be the ORIGINAL that a mid-rotation throw (EBUSY /
  // ENOSPC) left in place — deleting it would destroy the only copy.
  let rotated = false
  try {
    rotateModsToBackup(gamePath, mods, backupRoot, moved)
    rotatePlanDestinations(plan, backupRoot, moved)
    rotated = true
    const result = await work()
    const missing = findMissingReplacements(gamePath, mods, moved, plan)
    if (missing.length > 0) throw new Error(`INSTALL_INCOMPLETE: ${missing.join(', ')}`)
    fs.rmSync(backupRoot, { recursive: true, force: true })
    return result
  } catch (err) {
    if (rotated) {
      removeLandedPakPartials(gamePath, mods, moved)
      removeLandedPartials(gamePath, mods, moved, before, plan)
    }
    const failedRestores = restoreFromBackup(moved)
    // A move that failed and could not be undone left its whole copy in
    // backupRoot without an entry in `moved` (moveAcrossVolume).
    const strandedCopy = (err as InstallError).copyKeptAt
    if (failedRestores.length === 0 && !strandedCopy) {
      try { fs.rmSync(backupRoot, { recursive: true, force: true }) } catch { /* best-effort */ }
    } else {
      // Some originals couldn't be put back — their only copy is still in
      // backupRoot. Do NOT delete it (that would lose both the old version AND
      // the failed new one); surface the location so the user can recover.
      (err as InstallError).backupRetained = backupRoot
      logger.error(`Install rollback incomplete — originals preserved at ${backupRoot}`)
    }
    throw err
  }
}

// On startup, surface any leftover install-rollback dirs. They persist only
// when a restore couldn't complete (originals deliberately preserved, see
// err.backupRetained above) OR the process was hard-killed mid-install
// (originals rotated aside, extract never finished). We do NOT auto-delete
// recent ones — they may hold a mod's ONLY copy — but we log the location so
// the user can recover, and sweep ones old enough (>7 days) to be abandoned.
function cleanupStaleRollback(): void {
  try {
    const rollbackRoot = path.join(configStore.getConfigDir(), 'install-rollback')
    if (!fs.existsSync(rollbackRoot)) return
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000
    for (const name of fs.readdirSync(rollbackRoot)) {
      const dir = path.join(rollbackRoot, name)
      let stat: fs.Stats
      try { stat = fs.statSync(dir) } catch { continue }
      if (!stat.isDirectory()) continue
      if (Date.now() - stat.mtimeMs > WEEK_MS) {
        try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort */ }
        logger.info(`Swept abandoned install-rollback dir (>7d): ${dir}`)
      } else {
        logger.warn(`Leftover install-rollback dir may hold recoverable mod files: ${dir}`)
      }
    }
  } catch (err) {
    logger.warn(`Failed to scan install-rollback: ${(err as Error).message}`)
  }
}

type MainWindow = BrowserWindow | null | undefined

function installMods(filePaths: unknown, mainWindow: MainWindow): Promise<InstalledArchive[]> {
  // Validate renderer-supplied paths BEFORE taking the write lock. Normal
  // callers pass dialog / drag-drop paths or our own temp downloads, but this
  // is a trust boundary — reject anything that isn't an absolute
  // .zip/.rar/.7z/.pak so a compromised renderer can't copy/extract arbitrary
  // files into the game.
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw new Error('No files provided to install')
  }
  for (const fp of filePaths) {
    if (typeof fp !== 'string' || !path.isAbsolute(fp)) {
      throw new Error(`Invalid file path: ${String(fp)}`)
    }
    const ext = path.extname(fp).toLowerCase()
    if (ext !== '.zip' && ext !== '.rar' && ext !== '.7z' && ext !== '.pak') {
      throw new Error(`Unsupported file type: ${path.basename(fp)}`)
    }
  }
  // Serialize the on-disk write phase across ALL install paths (mods:install,
  // Nexus install-mod/install-file, URL install) and with toggle/remove, which
  // share this chain. Downloads run before this call, so they never hold the lock.
  // Every entry was checked to be an absolute archive / pak path above.
  return serializeModWrite(() => installModsLocked(filePaths as string[], mainWindow))
}

async function installModsLocked(filePaths: string[], mainWindow: MainWindow): Promise<InstalledArchive[]> {
  const gamePath = configStore.get('gamePath')
  if (!gamePath) throw new Error('Game path not set')

  // null when the folder set as the game's is not (or no longer) a HumanitZ
  // install: nothing is installed into such a folder.
  const paksPath = getPaksPath(gamePath)
  if (!paksPath) throw new Error('GAME_FOLDER_INVALID')
  const installed: InstalledArchive[] = []
  let thrown: InstallError | null = null
  // The file being installed and, once known, its type: a failure is logged with both.
  let currentFile = ''
  let currentType = ''
  modsFolderRecreated = false

  try {
  for (const filePath of filePaths) {
    const ext = path.extname(filePath).toLowerCase()
    currentFile = path.basename(filePath)
    currentType = ext === '.pak' ? 'pak-only' : ''

    if (ext === '.pak') {
      const name = path.basename(filePath).replace(/\.(pak|pak\.disabled)$/i, '').replace(/_P$/, '')
      const pakMods = [{ name, modType: 'PAK' as const }]
      await withRollback(gamePath, pakMods, () => {
        copyFile(filePath, paksPath)
      }, { landings: [{ mod: name, dest: path.join(paksPath, path.basename(filePath)) }] })
      // `mods` carries the actual landed identifiers so Nexus tracking can
      // reconcile its install list against what's currently on disk (lets
      // the "已安裝" badge auto-clear when the user removes the mod).
      installed.push({ name: path.basename(filePath), type: 'pak-only', mods: pakMods })
      logger.info(`Mod installed: ${path.basename(filePath)} (type: pak-only)`)
    } else if (ext === '.zip' || ext === '.rar' || ext === '.7z') {
      // The extension is advisory only: Nexus's newer CDN serves GUID URLs
      // with no extension and the download flow names those .zip regardless
      // of content, so a RAR/7z payload can arrive as "mod.zip". Pick the
      // extractor from the file's magic bytes and fail with a clear message
      // when the content isn't a recognizable archive at all.
      const format = detectArchiveFormat(filePath)
      const extractors: Partial<Record<string, typeof extractZip>> = { zip: extractZip, rar: extractRar, '7z': extract7z }
      const extractFn = extractors[format]
      if (!extractFn) {
        throw new Error(`${path.basename(filePath)} is not a valid zip/rar/7z archive — the download may be corrupted or in an unsupported format`)
      }

      const analysis = await extractFn(filePath, null, true)
      const { type } = analysis
      currentType = type
      const gameLayout = type === 'game-structure' || !!analysis.hasGameStructure
      const archiveMods = analysis.mods || []
      const bundled = analysis.bundledUe4ssEntries || []
      const playerHasUe4ss = getUe4ssCoreDir(gamePath) !== null
      if (bundled.length > 0) {
        // UE4SS and no mod of its own: never over the player's UE4SS, and
        // outside the game layout there's no telling where it would go.
        if (archiveMods.length === 0 && (playerHasUe4ss || !gameLayout)) throw new Error('ARCHIVE_ONLY_UE4SS')
        // The mod needs the UE4SS it bundles; only a game-layout pack brings
        // that to the right place.
        if (!playerHasUe4ss && !gameLayout) throw new Error('UE4SS Mods folder not found. Please install UE4SS first.')
      }
      // With UE4SS installed, an archive meant for the game folder goes in
      // through a temp folder whenever it carries UE4SS or UE4SS mods: the
      // player's UE4SS stays as it is and the mods land in the Mods folder it
      // reads. Without UE4SS, a bundled copy is what lets the mod run, so the
      // pack lands whole.
      const staged = playerHasUe4ss && (bundled.length > 0 || archiveMods.some(m => m.modType === 'UE4SS'))
      const extractGameTree = (): Promise<unknown> => staged
        ? installArchiveStaged(extractFn, filePath, gamePath, bundled)
        : extractFn(filePath, gamePath)

      // Where the archive's pak-family files land: flat into the Paks folder
      // (pak-only, wrapped hybrid), or where its own paths put them. And the
      // mod folders an archive extracted whole writes into.
      const toPaksFolder = type === 'pak-only' || (type === 'hybrid' && !gameLayout)
      const plan: InstallPlan = {
        landings: (analysis.pakFiles || []).flatMap((entry) => {
          const dest = toPaksFolder ? path.join(paksPath, path.basename(entry)) : entryPath(gamePath, entry)
          return dest ? [{ mod: pakModName(entry), dest }] : []
        }),
        ue4ssDests: !staged && gameLayout ? packUe4ssDests(gamePath, analysis.entryNames || [], archiveMods) : [],
      }

      await withRollback(gamePath, archiveMods, async () => {
        if (type === 'pak-only') {
          await extractFn(filePath, paksPath)
        } else if (type === 'hybrid') {
          const pakNames = analysis.pakFiles.map(p => path.basename(p))
          let ue4ssModsPath: string | null

          if (gameLayout) {
            // Without UE4SS only a bundled copy, landing with the pack, runs it.
            if (!playerHasUe4ss && bundled.length === 0) throw new Error('UE4SS Mods folder not found. Please install UE4SS first.')
            await extractGameTree()
            ue4ssModsPath = getUe4ssModsPath(gamePath)
          } else {
            const modsPath = ensureUe4ssModsPath(gamePath)
            if (!modsPath) throw new Error('UE4SS Mods folder not found. Please install UE4SS first.')
            ue4ssModsPath = modsPath
            const tempDir = path.join(gamePath, '_hzmm_hybrid_temp')
            try {
              // Stale leftovers from a previous crashed install would otherwise
              // get walked into the game alongside the new mod's files.
              fs.rmSync(tempDir, { recursive: true, force: true })
              await extractFn(filePath, tempDir)
              // A bundled UE4SS here would be copied into Mods as a "mod".
              pruneBundledUe4ss(tempDir, bundled)
              const walkFiles = (dir: string): string[] => {
                const results: string[] = []
                for (const entry of fs.readdirSync(dir)) {
                  const full = path.join(dir, entry)
                  if (fs.statSync(full).isDirectory()) results.push(...walkFiles(full))
                  else results.push(full)
                }
                return results
              }
              for (const f of walkFiles(tempDir)) {
                // Any case, as the analysis matched them (Mod_P.PAK is a pak too).
                if (/\.(pak|ucas|utoc)$/i.test(f)) {
                  fs.copyFileSync(f, path.join(paksPath, path.basename(f)))
                }
              }
              for (const folder of findUe4ssFolders(tempDir)) {
                copyDirSync(folder.path, path.join(modsPath, folder.name))
              }
            } finally {
              fs.rmSync(tempDir, { recursive: true, force: true })
            }
          }

          // Walk `analysis.mods` (covers lua and cppmod folders) so cppmod-only
          // hybrid packs also get the link written, letting remove/toggle on
          // the UE4SS side carry the paired PAK along.
          for (const mod of archiveMods) {
            if (mod.modType !== 'UE4SS' || !ue4ssModsPath) continue
            const destDir = path.join(ue4ssModsPath, mod.name)
            if (fs.existsSync(destDir)) {
              fs.writeFileSync(path.join(destDir, '_hzmm_link.json'), JSON.stringify({ pakFiles: pakNames }), 'utf-8')
              logger.info(`Hybrid link saved: ${mod.name} ↔ ${pakNames.join(', ')}`)
            }
          }
        } else if (type === 'ue4ss-mod' && !gameLayout) {
          const ue4ssModsPath = ensureUe4ssModsPath(gamePath)
          if (!ue4ssModsPath) throw new Error('UE4SS Mods folder not found. Please install UE4SS first.')

          const tempDir = path.join(gamePath, '_hzmm_ue4ss_temp')
          try {
            // Stale leftovers from a previous crashed install would otherwise
            // get copied into the UE4SS Mods folder alongside the new mod.
            fs.rmSync(tempDir, { recursive: true, force: true })
            await extractFn(filePath, tempDir)
            pruneBundledUe4ss(tempDir, bundled)
            const folders = findUe4ssFolders(tempDir)
            for (const folder of folders) {
              copyDirSync(folder.path, path.join(ue4ssModsPath, folder.name))
            }
          } finally {
            fs.rmSync(tempDir, { recursive: true, force: true })
          }
        } else {
          // game-structure / ue4ss-mod with game structure / complex → 解壓到遊戲根目錄
          await extractGameTree()
        }
      }, plan)

      // Extract readme from archive and save for PAK mods
      if (analysis.readmeFiles && analysis.readmeFiles.length > 0 && analysis.mods) {
        try {
          const readmesDir = path.join(configStore.getConfigDir(), 'readmes')
          fs.mkdirSync(readmesDir, { recursive: true })
          const normalizedReadme = analysis.readmeFiles[0]
          if (format === 'zip') {
            const StreamZip = (await import('node-stream-zip')).default
            const zip = new StreamZip.async({ file: filePath, skipEntryNameValidation: true })
            try {
              const entries = await zip.entries()
              const match = Object.values(entries).find(e => e.name.replace(/\\/g, '/') === normalizedReadme)
              if (match) {
                const buf = await zip.entryData(match)
                const content = normalizeReadme(buf)
                for (const mod of analysis.mods) {
                  fs.writeFileSync(path.join(readmesDir, `${mod.name}.txt`), content, 'utf-8')
                  logger.info(`Readme saved for mod: ${mod.name}`)
                }
              }
            } finally { await zip.close() }
          } else {
            logger.info(`Readme found in ${format} but extraction not yet supported`)
          }
        } catch (err) { logger.warn(`Failed to extract readme: ${(err as Error).message}`) }
      }

      // Sync mods.txt / mods.json for installed UE4SS mods. An install leaves
      // the mod enabled: one that no registry lists (there is none — e.g. a
      // Mods folder just recreated — or it couldn't be written) and that came
      // without an enabled.txt gets one, or UE4SS would never load it.
      if (analysis.mods) {
        const ue4ssModsPath = getUe4ssModsPath(gamePath)
        if (ue4ssModsPath) {
          for (const mod of analysis.mods) {
            if (mod.modType === 'UE4SS') {
              syncUe4ssModRegistry(ue4ssModsPath, mod.name, true)
            }
          }
          const registryEnabled = readUe4ssEnabledNames(ue4ssModsPath)
          for (const mod of analysis.mods) {
            if (mod.modType !== 'UE4SS' || registryEnabled.has(mod.name)) continue
            const modDir = path.join(ue4ssModsPath, mod.name)
            const enabledFile = path.join(modDir, 'enabled.txt')
            try {
              if (fs.existsSync(modDir) && !fs.existsSync(enabledFile)) fs.writeFileSync(enabledFile, '', 'utf-8')
            } catch (err) {
              logger.warn(`Could not enable ${mod.name}: ${(err as Error).message}`)
            }
          }
        }
      }

      // `mods` echoes the archive analysis so downstream consumers (e.g.
      // Nexus tracking) know which local mod names actually landed, which
      // lets them later cross-check against scanMods() to auto-clear the
      // install badge when the user removes a mod via the Modules tab.
      installed.push({ name: path.basename(filePath), type, mods: analysis.mods || [] })
      logger.info(`Mod installed: ${path.basename(filePath)} (type: ${type})`)
    }
  }
  } catch (err) {
    thrown = err as InstallError
    // The player only sees a toast; without this line a problem report's log
    // can't tell which file did not install.
    logger.warn(`Mod install failed: ${currentFile}${currentType ? ` (type: ${currentType})` : ''}: ${(err as Error)?.message ?? String(err)}`)
  } finally {
    // Always refresh cache + notify renderer, even on partial failure,
    // so the UI reflects what actually landed on disk.
    invalidateCache()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('mods:updated')
      if (modsFolderRecreated) mainWindow.webContents.send('ue4ss:needs-repair', { missing: 'mods' as const })
    }
    modsFolderRecreated = false
  }

  if (thrown) {
    // Attach partial success info so caller can surface "X of Y installed"
    thrown.installed = installed
    throw thrown
  }

  return installed
}

export { installMods, copyDirSync, moveAcrossVolume, withRollback, serializeModWrite, cleanupStaleRollback }
