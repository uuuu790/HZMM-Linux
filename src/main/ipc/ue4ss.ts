import { ipcMain, dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import fs from 'fs'
import path from 'path'
import configStore from '../services/config-store'
import logger from '../services/logger'
import { getLatestRelease, downloadRelease } from '../services/github-release'
import { extractZip, extractZipRaw, canonEntry } from '../services/archive'
import { resolveWithin } from '../services/path-safety'
import { mergeModsJson, mergeModsTxt } from './mods-registry'
import { mainText } from '../services/main-text'
import { currentLocale } from './locale'
import type { Ue4ssStatus } from './types'

type MainWindow = BrowserWindow | null | undefined

interface MovedFile {
  from: string
  to: string
}

interface SavedSettings {
  installPath: string
  rel: string
  content: Buffer
}

function getBinariesPath(): string | null {
  const gamePath = configStore.get('gamePath')
  if (!gamePath) return null

  // HumanitZ: gamePath/HumanitZ/Binaries/Win64/
  const candidates = [
    path.join(gamePath, 'HumanitZ', 'Binaries', 'Win64'),
    path.join(gamePath, 'Binaries', 'Win64')
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

// The proxy dlls a UE4SS release may ship (which one depends on its version).
const UE4SS_PROXY_DLLS = ['dwmapi.dll', 'xinput1_3.dll', 'd3d11.dll', 'dsound.dll']

function checkUe4ssStatus(): Ue4ssStatus {
  const binPath = getBinariesPath()
  if (!binPath) return { status: 'uninstalled', version: null }

  // experimental-latest: <proxy>.dll in Win64, UE4SS.dll in Win64/ue4ss/
  // 3.0.1: 全部在 Win64/
  // UE4SS ships different proxy DLLs depending on engine version; accept any
  // of the known names so we don't misreport an xinput-based install as
  // uninstalled and overwrite it.
  const PROXY_DLLS = UE4SS_PROXY_DLLS
  const hasNewStructure = fs.existsSync(path.join(binPath, 'ue4ss', 'UE4SS.dll'))
  const hasOldStructure = fs.existsSync(path.join(binPath, 'UE4SS.dll'))
  const hasProxy = PROXY_DLLS.some(name => fs.existsSync(path.join(binPath, name)))

  if (!hasProxy && !hasNewStructure && !hasOldStructure) {
    return { status: 'uninstalled', version: null }
  }

  const installedVersion = configStore.get('ue4ssVersion', null)
  // published_at of the release we installed. Older HZMM builds didn't record
  // it, so this may be null — the status handler treats a missing value as
  // "up-to-date" rather than nagging (see ue4ss:status).
  const installedPublishedAt = configStore.get('ue4ssPublishedAt', null)
  const structure = hasNewStructure ? 'experimental' : 'legacy'
  // UE4SS.dll there but its Mods folder gone, or the shared Lua libraries in
  // it (UEHelpers ...): most Lua mods then fail to load. A reinstall brings
  // them back and keeps the player's mods and settings.
  // Linux: a reinstall always ends in HZMM's Proton layout — the core
  // flattened into Win64, the Mods folder left at Win64/ue4ss/Mods — so that
  // is the folder checked, whichever of the two places the core is in. A flat
  // UE4SS with its own Win64/Mods (installed by hand) isn't offered a repair,
  // as on Windows: the reinstall would leave that Mods folder behind, and the
  // mods in it.
  if (hasNewStructure || hasOldStructure) {
    const modsDir = path.join(binPath, 'ue4ss', 'Mods')
    const ownFlatMods = !hasNewStructure && !fs.existsSync(modsDir) && fs.existsSync(path.join(binPath, 'Mods'))
    const missing = ownFlatMods ? null
      : !fs.existsSync(modsDir) ? 'mods' : !fs.existsSync(path.join(modsDir, 'shared')) ? 'shared' : null
    if (missing) return { status: 'repair', version: installedVersion, publishedAt: installedPublishedAt, structure, missing }
  }
  return { status: 'installed', version: installedVersion, publishedAt: installedPublishedAt, structure }
}

// Move (not delete) the existing UE4SS core files into backupDir so a failed
// extract can roll back to a working install instead of a half-deleted mess.
// Mirrors the old "keep the user's Mods folder" rule — whatever its spelling:
// Windows names are case-insensitive, and a "mods" folder rotated aside would
// be deleted with the backup, every mod in it. Backup lives next to the
// install (same volume) so renameSync never hits EXDEV. Each move is pushed
// into the caller's `moved` as it happens, so a rename that throws partway
// still leaves the earlier ones for restoreUe4ssBackup.
function rotateUe4ssToBackup(binPath: string, backupDir: string, moved: MovedFile[]): void {
  const stash = (from: string, key: string) => {
    const to = path.join(backupDir, key)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.renameSync(from, to)
    moved.push({ from, to })
  }
  const knownFiles = ['dwmapi.dll', 'UE4SS.dll', 'UE4SS-settings.ini']
  for (const file of knownFiles) {
    const filePath = path.join(binPath, file)
    if (fs.existsSync(filePath)) stash(filePath, file)
  }
  // experimental structure: ue4ss/ subdir — rotate everything except the
  // user's Mods folder.
  const ue4ssSubDir = path.join(binPath, 'ue4ss')
  if (fs.existsSync(ue4ssSubDir)) {
    for (const entry of fs.readdirSync(ue4ssSubDir)) {
      if (entry.toLowerCase() === 'mods') continue
      stash(path.join(ue4ssSubDir, entry), path.join('ue4ss', entry))
    }
  }
}

// Put rotated core files back after a failed extract. Returns how many could
// not be put back — their only copy is then still in the backup folder.
function restoreUe4ssBackup(moved: MovedFile[]): number {
  let failed = 0
  for (const { from, to } of moved) {
    try {
      if (fs.existsSync(from)) {
        if (fs.statSync(from).isDirectory()) fs.rmSync(from, { recursive: true, force: true })
        else fs.unlinkSync(from)
      }
      fs.mkdirSync(path.dirname(from), { recursive: true })
      fs.renameSync(to, from)
    } catch (err) {
      failed++
      logger.warn(`UE4SS rollback failed for ${from}: ${(err as Error).message}`)
    }
  }
  return failed
}

function holdsAnyFile(dir: string): boolean {
  try {
    return fs.readdirSync(dir).some(e => {
      const full = path.join(dir, e)
      return fs.lstatSync(full).isDirectory() ? holdsAnyFile(full) : true
    })
  } catch { return true /* can't tell: treat as holding something */ }
}

// Move back, at any depth, whatever of a backup is missing from the live
// install. Where both have a file the live one stays — except
// UE4SS-settings.ini: the backup holds the player's, the live one may be a
// release's stock copy (kept in HZMM's folder in case it was edited since —
// not beside it: the deploy replaces everything in ue4ss/ but Mods).
function keepReplacedSettings(live: string): void {
  const dir = path.join(configStore.getConfigDir(), 'ue4ss-settings-replaced')
  fs.mkdirSync(dir, { recursive: true })
  const kept = path.join(dir, `UE4SS-settings-${Date.now()}.ini`)
  fs.copyFileSync(live, kept)
  logger.info(`Kept the UE4SS-settings.ini it replaced at ${kept}`)
}

function mergeBackupInto(fromDir: string, liveDir: string): void {
  for (const name of fs.readdirSync(fromDir)) {
    const from = path.join(fromDir, name)
    const live = path.join(liveDir, name)
    try {
      if (!fs.existsSync(live)) {
        fs.mkdirSync(liveDir, { recursive: true })
        fs.renameSync(from, live)
        logger.info(`Recovered from an earlier UE4SS deploy's backup: ${live}`)
      } else if (fs.lstatSync(from).isDirectory()) {
        if (fs.statSync(live).isDirectory()) mergeBackupInto(from, live)
      } else if (/^ue4ss-settings\.ini$/i.test(name)) {
        keepReplacedSettings(live)
        fs.renameSync(from, live)
        logger.info(`Recovered the player's UE4SS-settings.ini from an earlier deploy's backup: ${live}`)
      }
    } catch (err) {
      logger.warn(`Could not recover ${from} from the UE4SS backup: ${(err as Error).message}`)
    }
  }
}

// Linux: a deploy that went through flattened the core into Win64
// (flattenUe4ssLayout), while its backup keeps each file under the path it was
// moved aside from — ue4ss/<file> for a release in the experimental layout. In
// a flattened install the live copy of such a file is the one in Win64, so it
// goes under that name first: the merge then puts the player's settings over
// the stock copy UE4SS reads, instead of beside it in ue4ss/ where nothing
// reads them, and keeps an old core file instead of mixing it into the install.
function fileBackupUnderFlatNames(binPath: string, backupDir: string): void {
  const flattened = fs.existsSync(path.join(binPath, 'UE4SS.dll')) && !fs.existsSync(path.join(binPath, 'ue4ss', 'UE4SS.dll'))
  const sub = path.join(backupDir, 'ue4ss')
  if (!flattened || !fs.existsSync(sub)) return
  for (const name of fs.readdirSync(sub)) {
    if (name.toLowerCase() === 'mods') continue
    const to = path.join(backupDir, name)
    if (fs.existsSync(to)) continue
    try {
      fs.renameSync(path.join(sub, name), to)
    } catch (err) {
      logger.warn(`Could not file ${name} of the UE4SS backup under its flattened name: ${(err as Error).message}`)
    }
  }
}

// A backup folder left by a deploy whose rollback didn't complete (or that was
// killed midway) may hold the player's only copy of a core file, of
// UE4SS-settings.ini, or of mods: merge it back before the next deploy, which
// would otherwise delete the folder. Whatever stays in it (the live copy won)
// may still be the player's: kept under a dated name, never deleted.
function recoverStaleUe4ssBackup(binPath: string, backupDir: string): void {
  if (!fs.existsSync(backupDir)) return
  fileBackupUnderFlatNames(binPath, backupDir)
  mergeBackupInto(backupDir, binPath)
  if (!holdsAnyFile(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true })
    return
  }
  const kept = `${backupDir}-${Date.now()}`
  fs.renameSync(backupDir, kept)
  logger.warn(`An earlier UE4SS backup still holds files the install has newer copies of — kept at ${kept}`)
}

// UE4SS-settings.ini lives in one of two places depending on the install
// layout. Both are user-editable (graphics API, console toggles, custom
// keybinds).
const UE4SS_SETTINGS_RELATIVE_PATHS = ['UE4SS-settings.ini', path.join('ue4ss', 'UE4SS-settings.ini')]

function snapshotUserSettings(installPath: string): SavedSettings[] {
  const saved: SavedSettings[] = []
  for (const rel of UE4SS_SETTINGS_RELATIVE_PATHS) {
    const full = path.join(installPath, rel)
    if (fs.existsSync(full)) {
      // Keep installPath + the relative path (not just the absolute target) so
      // restoreUserSettings can re-derive the write target under resolveWithin
      // rather than trusting a stored absolute path.
      // A settings file that is there and can't be read stops the install
      // (the caller has moved nothing yet): it would be rotated aside with
      // the rest and deleted with the backup, and nothing could put it back.
      saved.push({ installPath, rel, content: fs.readFileSync(full) })
    }
  }
  return saved
}

// Returns how many of the saved files could not be written back.
function restoreUserSettings(saved: SavedSettings[]): number {
  let failed = 0
  for (const { installPath, rel, content } of saved) {
    try {
      // Re-resolve the write target under the path guard. The rel paths come
      // from UE4SS_SETTINGS_RELATIVE_PATHS (not renderer input), so this is
      // defense-in-depth: it keeps the "writes stay inside installPath"
      // invariant explicit and refactor-proof rather than trusting a stored
      // absolute path.
      const full = resolveWithin(installPath, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content)
      logger.info(`Preserved UE4SS-settings.ini at ${full}`)
    } catch (err) {
      failed++
      logger.warn(`Failed to restore UE4SS-settings.ini: ${(err as Error).message}`)
    }
  }
  return failed
}

// Where a zip keeps UE4SS, by its entry names: 'experimental' (ue4ss/UE4SS.dll,
// the proxy dll beside that folder) or 'legacy' (UE4SS.dll at the top). null
// when UE4SS is not at the top of the zip — a release somebody zipped again
// inside a folder, a mod pack that brings UE4SS along, something else:
// extracted over Win64 it lands where the game never loads it, while the
// player's working UE4SS has made way for it.
export function ue4ssZipLayout(entryNames: readonly string[]): 'experimental' | 'legacy' | null {
  const names = new Set(entryNames.map(name => canonEntry(name.replace(/\\/g, '/')).toLowerCase()))
  if (names.has('ue4ss/ue4ss.dll')) return 'experimental'
  if (names.has('ue4ss.dll')) return 'legacy'
  return null
}

// UE4SS as the game loads it: its core dll, and beside the game's exe the
// proxy dll that loads it. A zip that brings the core without a proxy leaves
// the game without UE4SS once the old proxy has made way for it.
function hasUe4ssCore(installPath: string): boolean {
  const isFile = (...parts: string[]): boolean => {
    try { return fs.statSync(path.join(installPath, ...parts)).isFile() } catch { return false }
  }
  return (isFile('ue4ss', 'UE4SS.dll') || isFile('UE4SS.dll')) && UE4SS_PROXY_DLLS.some(name => isFile(name))
}

// The Mods registry, in either layout. The user's Mods folder is never rotated
// aside, so the release's stock mods.txt / mods.json would land straight over
// the player's — switching off every mod enabled only there.
const UE4SS_REGISTRY_RELATIVE_PATHS = [
  path.join('ue4ss', 'Mods', 'mods.txt'), path.join('ue4ss', 'Mods', 'mods.json'),
  path.join('Mods', 'mods.txt'), path.join('Mods', 'mods.json'),
]

interface SavedRegistry { installPath: string; rel: string; content: string }

// The player's registry, kept on disk beside it (<file>.hzmm-before) from
// before the extract until the merged file is written: the extract replaces
// the live file with the release's, so a copy only in memory would be lost
// with a crash or a failed write. A copy found there at the start is from a
// deploy that didn't finish, and is the player's — the live file may be stock.
const REGISTRY_KEPT_SUFFIX = '.hzmm-before'

// Write through a temp file and a rename, so a write that fails (disk full)
// leaves the file as it was instead of truncated.
function writeFileAtomic(full: string, text: string): void {
  const tmp = `${full}.hzmm-tmp`
  try {
    fs.writeFileSync(tmp, text, 'utf-8')
    fs.renameSync(tmp, full)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* never written */ }
    throw err
  }
}

function readIfThere(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

// A file that is there but can't be read (a scanner holding it), or a copy
// that can't be written, throws: the deploy must not go on and overwrite
// entries it couldn't save.
function snapshotModsRegistry(installPath: string): SavedRegistry[] {
  const saved: SavedRegistry[] = []
  for (const rel of UE4SS_REGISTRY_RELATIVE_PATHS) {
    const full = path.join(installPath, rel)
    let content = readIfThere(full + REGISTRY_KEPT_SUFFIX)
    if (content === null) {
      content = readIfThere(full)
      if (content === null) continue
      writeFileAtomic(full + REGISTRY_KEPT_SUFFIX, content)
    }
    saved.push({ installPath, rel, content })
  }
  return saved
}

// UE4SS 3.0+ ships DLLs under `Win64/ue4ss/`, which fails to load under
// Wine/Proton — Wine's DLL resolver doesn't follow the same subdirectory
// layout as the Windows loader. Flattening everything back into `Win64/`
// is the documented community workaround for UE4SS on Proton.
function flattenUe4ssLayout(binPath: string): void {
  const ue4ssDir = path.join(binPath, 'ue4ss')
  if (!fs.existsSync(ue4ssDir)) return

  const entries = fs.readdirSync(ue4ssDir)
  for (const entry of entries) {
    // Mods folder stays in place — UE4SS reads it from either location and
    // user-installed mods already live there, moving them risks collisions.
    // Whatever its spelling, as rotateUe4ssToBackup: Wine finds "mods" as
    // Mods, and every mod in it would move with it.
    if (entry.toLowerCase() === 'mods') continue

    const src = path.join(ue4ssDir, entry)
    const dest = path.join(binPath, entry)

    // UE4SS-settings.ini: an existing root copy is the user's restored
    // settings (restoreUserSettings runs before flatten, and a previously
    // flattened install keeps them at Win64/UE4SS-settings.ini) — keep it and
    // leave the archive default in ue4ss/ instead of clobbering.
    if (entry === 'UE4SS-settings.ini' && fs.existsSync(dest)) continue

    // Conflict guard: never overwrite a proxy DLL or existing file in Win64/.
    // If the release ever stops needing flattening this also prevents
    // re-flattening from clobbering hand-placed files.
    if (fs.existsSync(dest)) {
      fs.rmSync(dest, { recursive: true, force: true })
    }
    fs.renameSync(src, dest)
  }

  // Remove the now-empty (or Mods-only) ue4ss/ directory shell when safe.
  // If Mods is the only remaining entry, leave the directory; UE4SS will
  // still discover Win64/Mods via the flattened path.
  const remaining = fs.readdirSync(ue4ssDir)
  if (remaining.length === 0) {
    fs.rmdirSync(ue4ssDir)
  }
}

// After a deploy: the stock file merged with the player's (mergeModsTxt /
// mergeModsJson). After a failed one: the player's file as it was. Each kept
// copy goes once its file is written; returns the files that couldn't be —
// their kept copy stays, and the next deploy picks it up.
function restoreModsRegistry(saved: SavedRegistry[], { merge }: { merge: boolean }): string[] {
  const failed: string[] = []
  for (const { installPath, rel, content } of saved) {
    try {
      const full = resolveWithin(installPath, rel)
      const stock = readIfThere(full)
      const next = stock === content ? stock // the release didn't touch it
        : !merge || stock === null ? content
          : rel.endsWith('.json') ? mergeModsJson(content, stock) : mergeModsTxt(content, stock)
      if (next !== stock) {
        fs.mkdirSync(path.dirname(full), { recursive: true })
        writeFileAtomic(full, next)
        logger.info(`Kept the player's entries in ${rel}`)
      }
      fs.rmSync(full + REGISTRY_KEPT_SUFFIX, { force: true })
    } catch (err) {
      failed.push(rel)
      logger.warn(`Failed to keep the player's ${rel} (a copy stays as ${rel}${REGISTRY_KEPT_SUFFIX}): ${(err as Error).message}`)
    }
  }
  return failed
}

// Shared deploy: snapshot user settings and the Mods registry → rotate old
// core files aside → extract → restore settings → flatten for Proton → merge
// the registry. Used by both the GitHub download path and the local-zip
// fallback.
async function deployZip(installPath: string, zipPath: string): Promise<string[]> {
  // Originals an earlier deploy couldn't put back go back first, so the
  // snapshots below see them (and the backup folder's removal can't take them).
  const backupDir = path.join(installPath, '_hzmm_ue4ss_backup')
  recoverStaleUe4ssBackup(installPath, backupDir)

  // Capture user-customized UE4SS-settings.ini BEFORE rotate + extract.
  // The settings file is rotated aside with the rest, and the archive's fresh
  // settings.ini would overwrite during extract — so re-apply it afterwards.
  const savedSettings = snapshotUserSettings(installPath)
  const savedRegistry = snapshotModsRegistry(installPath)

  // Rotate old core files aside (keeping the user's Mods) instead of deleting,
  // so a failed extract rolls back to the working install rather than leaving
  // UE4SS half-deleted and unloadable.
  fs.rmSync(backupDir, { recursive: true, force: true })
  fs.mkdirSync(backupDir, { recursive: true })
  const rotated: MovedFile[] = []
  let settingsNotRestored = 0
  try {
    rotateUe4ssToBackup(installPath, backupDir, rotated)
    // Extract to game directory (不走 mod 分析，直接全部解壓)
    await extractZipRaw(zipPath, installPath)
    // Whatever the zip held: unless UE4SS is now where the game loads it, the
    // working copy that was moved aside comes back instead of being dropped.
    if (!hasUe4ssCore(installPath)) throw new Error('INVALID_UE4SS_ZIP')
    // Put user's settings back (overwriting freshly-extracted defaults) at
    // their original layout location, then flatten. If they were captured at
    // ue4ss/UE4SS-settings.ini, flatten moves them into Win64/; if a prior
    // flattened install had them at Win64/UE4SS-settings.ini, flatten keeps
    // that copy (it never clobbers an existing root ini). Both before the
    // backup folder goes — it holds the player's own settings file — and a
    // flatten that fails partway puts the working copy back like a failed
    // extract does.
    settingsNotRestored = restoreUserSettings(savedSettings)
    // Flatten Win64/ue4ss/* → Win64/* for Wine/Proton compatibility.
    flattenUe4ssLayout(installPath)
  } catch (err) {
    const notRestored = restoreUe4ssBackup(rotated)
    restoreModsRegistry(savedRegistry, { merge: false })
    // Anything not put back still has its only copy there: keep the folder
    // (the next deploy recovers from it).
    if (notRestored === 0) fs.rmSync(backupDir, { recursive: true, force: true })
    else logger.error(`UE4SS rollback incomplete — originals kept at ${backupDir}`)
    throw err
  }
  // The player's settings file that couldn't be written back above: the
  // backup folder is the copy that is left. It stays then, and the next
  // install or repair puts the file back first (recoverStaleUe4ssBackup).
  if (settingsNotRestored === 0) {
    fs.rmSync(backupDir, { recursive: true, force: true })
  } else {
    logger.warn(`The player's UE4SS-settings.ini could not be written back — it stays in ${backupDir} for the next install or repair`)
  }
  // The registry files whose merge couldn't be written: UE4SS itself is in
  // place, the player's entries wait in their kept copy (the caller reports it).
  return restoreModsRegistry(savedRegistry, { merge: true })
}

function registryNotKeptError(notKept: string[]): Error {
  return new Error(`UE4SS_REGISTRY_KEPT_ASIDE: ${notKept.join(', ')}`)
}

async function doInstall(mainWindow: MainWindow): Promise<{ version: string }> {
  const installPath = getBinariesPath()
  if (!installPath) throw new Error('GAME_PATH_NOT_FOUND')

  const release = await getLatestRelease({ fresh: true })
  if (!release.downloadUrl) throw new Error('No download URL found')

  const tempDir = configStore.getConfigDir()
  const tempZip = path.join(tempDir, 'ue4ss_temp.zip')

  try {
    // Download with progress
    await downloadRelease(release.downloadUrl, tempZip, (progress: number) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ue4ss:progress', progress)
      }
    })

    const notKept = await deployZip(installPath, tempZip)

    // Store version + published_at. The latter is what detects a fresh build
    // of the rolling 'experimental-latest' tag (whose version never changes).
    configStore.set('ue4ssVersion', release.version)
    configStore.set('ue4ssPublishedAt', release.publishedAt || null)

    logger.info(`UE4SS deployed (flattened for Proton): version ${release.version}`)
    if (notKept.length > 0) throw registryNotKeptError(notKept)
    return { version: release.version }
  } finally {
    // Cleanup temp file
    if (fs.existsSync(tempZip)) fs.unlinkSync(tempZip)
  }
}

// Fallback for users who can't reach GitHub from the app (blocked CDN, proxy
// the app can't use): they download a UE4SS release zip themselves and pick
// it here. Same rotate/extract/rollback path as the online install.
async function doInstallFromFile(mainWindow: MainWindow): Promise<{ canceled: true } | { version: string }> {
  const installPath = getBinariesPath()
  if (!installPath) throw new Error('GAME_PATH_NOT_FOUND')

  const text = mainText(currentLocale())
  const options: OpenDialogOptions = {
    title: text.ue4ssZipTitle,
    filters: [{ name: text.ue4ssZipFilter, extensions: ['zip'] }],
    properties: ['openFile']
  }
  // Same dialog as before: parented to the main window when there is one.
  const { canceled, filePaths } = mainWindow
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options)
  if (canceled || !filePaths || filePaths.length === 0) return { canceled: true }
  const zipPath = filePaths[0]

  // Refuse anything that doesn't hold UE4SS where a release does — rotating
  // the working install aside for a random zip, or for a release wrapped in
  // one more folder, would trash it for nothing. analyzeOnly reads the entry
  // table without writing a byte and resolves the structure analysis plus the
  // archive's entry names.
  const { entryNames } = await extractZip(zipPath, installPath, true) as { entryNames: string[] }
  if (!ue4ssZipLayout(entryNames)) {
    throw new Error('INVALID_UE4SS_ZIP')
  }

  const notKept = await deployZip(installPath, zipPath)

  // A hand-picked zip has no trustworthy version identity — record 'manual'
  // so ue4ss:status neither nags "update" forever (the download that update
  // needs is exactly what failed for these users) nor claims a real version.
  configStore.set('ue4ssVersion', 'manual')
  configStore.set('ue4ssPublishedAt', null)
  if (notKept.length > 0) {
    logger.info(`UE4SS deployed from local zip (flattened for Proton): ${zipPath}`)
    throw registryNotKeptError(notKept)
  }

  logger.info(`UE4SS deployed from local zip (flattened for Proton): ${zipPath}`)
  return { version: 'manual' }
}

function registerUe4ssIpc(mainWindow: MainWindow): void {
  ipcMain.handle('ue4ss:status', async (): Promise<Ue4ssStatus> => {
    const local = checkUe4ssStatus()

    try {
      const latest = await getLatestRelease()

      if (local.status === 'installed') {
        if (local.version === 'manual') {
          // Installed from a user-picked zip: no comparable version or
          // publishedAt, and nagging "update" would push these users back
          // into the download path that failed for them. Treat as current.
          return { ...local, latestVersion: latest.version }
        }
        if (!local.version) {
          // 非透過 HZMM 安裝的，標記為可更新/重新安裝
          return { ...local, status: 'update', latestVersion: latest.version }
        }
        if (latest.version !== local.version) {
          return { ...local, status: 'update', latestVersion: latest.version }
        }
        // Same version, but 'experimental-latest' reuses one tag forever — a
        // newer build only shows up as a changed published_at. Only flag it
        // when we actually recorded a publishedAt at install time; a missing
        // stored value (older HZMM install) is treated as up-to-date so we
        // don't nag on every launch — it backfills on the next install.
        if (local.publishedAt && latest.publishedAt && local.publishedAt !== latest.publishedAt) {
          return { ...local, status: 'update', latestVersion: latest.version }
        }
      }

      return { ...local, latestVersion: latest.version }
    } catch (err) {
      logger.warn(`UE4SS status check failed: ${(err as Error).message}`)
      return local
    }
  })
  // What the disk says, without asking GitHub. The window's start-up waits
  // on this one only: on a network that drops the request to GitHub instead
  // of refusing it, waiting for ue4ss:status held the splash for the
  // request's whole timeout. ue4ss:status then adds the comparison.
  ipcMain.handle('ue4ss:local-status', (): Ue4ssStatus => checkUe4ssStatus())

  const doInstallLogged = async () => {
    try { return await doInstall(mainWindow) }
    catch (e) { logger.error(`UE4SS deploy failed: ${(e as Error).message}`); throw e }
  }
  ipcMain.handle('ue4ss:install', doInstallLogged)
  ipcMain.handle('ue4ss:update', doInstallLogged)
  ipcMain.handle('ue4ss:install-from-file', async () => {
    try { return await doInstallFromFile(mainWindow) }
    catch (e) { logger.error(`UE4SS local-zip deploy failed: ${(e as Error).message}`); throw e }
  })
}

export { registerUe4ssIpc, checkUe4ssStatus, deployZip }
