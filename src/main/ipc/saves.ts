import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import configStore from '../services/config-store'
import logger from '../services/logger'
import { assertSafeSegment } from '../services/path-safety'
import { getProtonPrefix } from '../services/steam-detector'
import type { BackupInfo, SaveFileInfo, WorldBackup } from './types'

// The Windows build keeps saves under %LOCALAPPDATA%. On Linux the game runs
// through Proton, so that same tree lives inside the game's Wine prefix at
// drive_c/users/steamuser/AppData/Local. LOCALAPPDATA is still probed first
// for the (unusual) case of the manager itself running under Wine.
function getSaveRoots(): string[] {
  const roots: string[] = []
  if (process.env.LOCALAPPDATA) roots.push(process.env.LOCALAPPDATA)
  const prefix = getProtonPrefix()
  if (prefix) {
    roots.push(path.join(prefix, 'drive_c', 'users', 'steamuser', 'AppData', 'Local'))
  }
  return roots
}

function getSavePath(): string | null {
  for (const root of getSaveRoots()) {
    const primary = path.join(root, 'HumanitZ', 'Saved', 'SaveGames', 'SaveList', 'Default')
    if (fs.existsSync(primary)) return primary
    const fallback = path.join(root, 'TSSGame', 'Saved', 'SaveGames')
    if (fs.existsSync(fallback)) return fallback
  }
  return null
}

// The folder of one backup, for a path the window sends back for Restore or
// Delete: a folder directly in the backups folder, named like a backup. null
// for anything else. "Somewhere inside the backups folder" is not enough —
// that also holds for the backups folder itself, and deleting that deletes
// every backup the player has.
function ownBackupFolder(backupPath: unknown): string | null {
  if (typeof backupPath !== 'string' || !backupPath) return null
  const backupDir = path.resolve(configStore.getConfigDir(), 'backups')
  const resolved = path.resolve(backupPath)
  // Compared without case, as Windows paths are.
  if (path.dirname(resolved).toLowerCase() !== backupDir.toLowerCase()) return null
  if (!/^(save|mods)_backup_/i.test(path.basename(resolved))) return null
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : null
  } catch {
    return null
  }
}

// Non-world save files that must never be treated as world names.
const GLOBAL_SAVE_FILES = new Set(['CC_Presets.sav', 'LocalGlobal.sav', 'SaveCache.sav', 'DedSave_ResGlobal.sav', 'SavedSettings.sav', 'steam_autocloud.vdf', 'Save_ClanData.sav'])

// Where the game keeps a world's files in the save folder has changed twice,
// and a world stays the way it was last saved until it is played again:
//   flat        Save_<world>.sav, <world>_CharPreview.sav, <world>_Foliage.sav
//   in between  the main save still flat, the rest in <world>\ (CharPreview.sav,
//               Host_Offline.sav, NodeAIData.sav, the minimap files, ...)
//   now         everything in <world>\, the main save included
// The game leaves the old flat CharPreview / Foliage files behind when it
// moves a world on, and takes the flat main save away.
//
// Two things of a world are the game's own safety copies and not part of a
// backup the player makes: Save_<world>_BK_.sav (the save before the last one,
// the size of the world again) and <world>\_Backup (its rotating backups,
// about ten times the size of the world). The backup a restore makes first
// does take the previous save: it holds everything that restore may remove.
const GAME_ROTATION_DIR = '_Backup'
// What a restore names the file it copies before renaming it onto the save.
const RESTORE_TEMP_SUFFIX = '.hzmm-tmp'
const mainSaveName = (world: string): string => `Save_${world}.sav`
const previousSaveName = (world: string): string => `Save_${world}_BK_.sav`

function isSafeName(name: string): boolean {
  try {
    assertSafeSegment('name', name)
    return true
  } catch {
    return false
  }
}

// The game runs on Windows, where Save_Camp.sav and save_camp.sav are one file.
const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

const isMissing = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException)?.code ?? '')

/** What an entry of a folder is, a link or junction counting as what it points at; null when it is neither or can't be read. */
function entryKind(dir: string, entry: fs.Dirent): 'file' | 'dir' | null {
  if (entry.isFile()) return 'file'
  if (entry.isDirectory()) return 'dir'
  if (!entry.isSymbolicLink()) return null
  try {
    const stat = fs.statSync(path.join(dir, entry.name))
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : null
  } catch {
    return null
  }
}

/** The worlds in the save folder, whichever way the game keeps each. Throws when the folder can't be read. */
function findWorldNames(savePath: string): string[] {
  const names: string[] = []
  const add = (name: string): void => {
    if (isSafeName(name) && !names.some(known => sameName(known, name))) names.push(name)
  }
  for (const entry of fs.readdirSync(savePath, { withFileTypes: true })) {
    // A world's folder may be a junction (a world moved to another drive).
    const kind = entryKind(savePath, entry)
    if (kind === 'dir') {
      if (fs.existsSync(path.join(savePath, entry.name, mainSaveName(entry.name)))) add(entry.name)
    } else if (kind === 'file' && !GLOBAL_SAVE_FILES.has(entry.name) && !entry.name.startsWith('Minimap')) {
      const match = entry.name.match(/^Save_(.+)\.sav$/)
      // Save_<world>_BK_.sav is the game's previous save of <world>, not a world.
      if (match && !match[1].endsWith('_BK_')) add(match[1])
    }
  }
  return names
}

/** A file of a world: its path from the save folder ('/' between segments), size and modified time. */
interface WorldFile { rel: string; size: number; mtimeMs: number }

/**
 * Every file of a world that a backup takes, wherever the game keeps it.
 * withPreviousSave: the game's Save_<world>_BK_.sav too.
 * strict: a file or folder that is there but can't be read is an error (a
 * backup must not pass for whole without it); otherwise it is left out.
 */
function worldFiles(savePath: string, world: string, opts: { withPreviousSave?: boolean; strict?: boolean } = {}): WorldFile[] {
  const files: WorldFile[] = []
  const unreadable = (rel: string, err: unknown): void => {
    if (opts.strict && !isMissing(err)) throw new Error(`Could not read ${rel}: ${(err as Error).message}`)
  }
  const add = (rel: string): void => {
    try {
      const stat = fs.statSync(path.join(savePath, rel))
      if (stat.isFile()) files.push({ rel, size: stat.size, mtimeMs: stat.mtimeMs })
    } catch (err) {
      unreadable(rel, err)
    }
  }
  for (const name of [mainSaveName(world), `${world}_CharPreview.sav`, `${world}_Foliage.sav`]) add(name)
  if (opts.withPreviousSave) add(previousSaveName(world))
  // The world's own folder: all of it but the game's safety copies.
  const walk = (relDir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(savePath, relDir), { withFileTypes: true })
    } catch (err) {
      unreadable(relDir, err)
      return
    }
    const top = relDir === world
    for (const entry of entries) {
      // A restore only puts back plain names (readBackupWorlds), so only those
      // are taken; and not what a restore that was cut off left half written.
      if (!isSafeName(entry.name) || entry.name.endsWith(RESTORE_TEMP_SUFFIX)) continue
      const rel = `${relDir}/${entry.name}`
      if (entry.isDirectory()) {
        if (!(top && sameName(entry.name, GAME_ROTATION_DIR))) walk(rel)
      } else if (entry.isFile() && (opts.withPreviousSave || !(top && sameName(entry.name, previousSaveName(world))))) {
        add(rel)
      }
    }
  }
  walk(world)
  return files
}

const hasMainSave = (world: string, rels: readonly string[]): boolean =>
  rels.some(rel => sameName(rel, mainSaveName(world)) || sameName(rel, `${world}/${mainSaveName(world)}`))

/** A world's files as a backup or a world list has them: every one that can be read, or an error naming the first that can't. */
function worldToBackUp(savePath: string, name: string): BackupEntry {
  const files = worldFiles(savePath, name, { strict: true })
  if (!hasMainSave(name, files.map(f => f.rel))) throw new Error(`World save not found: ${name}`)
  return { name, files }
}

interface CreatedBackup { path: string; timestamp: string; worlds: WorldBackup[]; totalSize: number }

// 'manual': the player's own. 'auto': before a profile is applied.
// 'before-restore': what a restore is about to replace, the game's previous
// save included. The last two are the automatic ones (pruneAutoBackups).
type BackupKind = 'manual' | 'auto' | 'before-restore'
interface BackupEntry { name: string; files: WorldFile[] }

interface BackupRecord { kind?: unknown; seq?: unknown; version?: unknown; mods?: unknown[]; worlds?: unknown }

function readRecord(backupPath: string): BackupRecord | null {
  try {
    const record: unknown = JSON.parse(fs.readFileSync(path.join(backupPath, 'backup.json'), 'utf-8'))
    return record && typeof record === 'object' ? record as BackupRecord : null
  } catch {
    return null
  }
}

/** The automatic backups in backupDir, with what each says about itself (defaults for one without a readable record). */
function automaticBackups(backupDir: string): Array<{ name: string; beforeRestore: boolean; seq: number }> {
  let dirs: string[]
  try { dirs = fs.readdirSync(backupDir).filter(d => d.startsWith('save_backup_auto_')) } catch { return [] }
  return dirs.map(name => {
    const record = readRecord(path.join(backupDir, name))
    return { name, beforeRestore: record?.kind === 'before-restore', seq: typeof record?.seq === 'number' ? record.seq : -1 }
  })
}

/**
 * Copies the given files of each world into a new folder under backups\. Each
 * file keeps its place: worlds\<world>\ mirrors what the save folder holds of
 * that world, so a restore puts every file back where it came from.
 * backup.json is written last and lists every file with the size of its copy;
 * a restore refuses a backup that does not match its record. A backup that
 * fails partway is removed.
 */
function createBackup(savePath: string, entries: readonly BackupEntry[], kind: BackupKind): CreatedBackup {
  const backupDir = path.join(configStore.getConfigDir(), 'backups')
  fs.mkdirSync(backupDir, { recursive: true })
  const auto = kind !== 'manual'
  // The order the automatic backups were made in, kept apart from the clock:
  // their names carry the time, and the clock may have been wrong.
  const seq = auto ? Math.max(0, ...automaticBackups(backupDir).map(b => b.seq)) + 1 : 0
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  // Two backups in the same second each get a folder of their own.
  const baseName = `save_backup_${auto ? 'auto_' : ''}${timestamp}`
  let backupPath = path.join(backupDir, baseName)
  for (let n = 2; fs.existsSync(backupPath); n++) backupPath = path.join(backupDir, `${baseName}_${n}`)
  try {
    const worlds: WorldBackup[] = []
    let totalSize = 0
    for (const entry of entries) {
      const copied: SaveFileInfo[] = []
      for (const file of entry.files) {
        const dest = path.join(backupPath, 'worlds', entry.name, file.rel)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.copyFileSync(path.join(savePath, file.rel), dest)
        // The size of the copy: the file may have been written since it was listed.
        const size = fs.statSync(dest).size
        copied.push({ filename: file.rel, size })
        totalSize += size
      }
      worlds.push({ name: entry.name, files: copied })
    }
    // version 2: files of a world's own folder are in the backup too (version 1 held the flat files only).
    const meta = {
      type: 'save_backup', version: 2,
      ...(auto ? { auto: true, seq } : {}), ...(kind === 'before-restore' ? { kind } : {}),
      timestamp, date: new Date().toISOString(), savePath, worlds, totalSize,
    }
    fs.writeFileSync(path.join(backupPath, 'backup.json'), JSON.stringify(meta, null, 2))
    return { path: backupPath, timestamp, worlds, totalSize }
  } catch (err) {
    try { fs.rmSync(backupPath, { recursive: true, force: true }) } catch { /* what is left has no backup.json: a restore refuses it */ }
    throw err
  }
}

/** true when `copy` is there and as large as `file`: checked before `file` is removed. */
function hasWholeCopy(file: string, copy: string): boolean {
  try {
    const stat = fs.statSync(copy)
    return stat.isFile() && stat.size === fs.statSync(file).size
  } catch {
    return false
  }
}

/**
 * A backup's record, once the backup is seen to be whole: backup.json is
 * written last, so a folder without one was not finished, and every file the
 * record lists has to be there (from version 2 on, with the recorded size).
 */
function readWholeBackup(backupPath: string, worldsDir: string): BackupRecord {
  const record = readRecord(backupPath)
  if (!record) throw new Error('This backup was not finished (its backup.json is missing or unreadable), so it was not restored')
  const sized = typeof record.version === 'number' && record.version >= 2
  for (const world of Array.isArray(record.worlds) ? record.worlds as Array<Partial<WorldBackup> | null> : []) {
    if (!world || typeof world.name !== 'string' || !isSafeName(world.name) || !Array.isArray(world.files)) continue
    for (const file of world.files as Array<Partial<SaveFileInfo> | null>) {
      const rel = file?.filename
      if (typeof rel !== 'string' || !rel.split('/').every(isSafeName)) continue
      let size = -1
      try {
        const stat = fs.statSync(path.join(worldsDir, world.name, rel))
        if (stat.isFile()) size = stat.size
      } catch { /* not there */ }
      if (size < 0 || (sized && typeof file?.size === 'number' && file.size !== size)) {
        throw new Error(`This backup is not complete (${world.name}/${rel} is missing or cut short), so it was not restored`)
      }
    }
  }
  return record
}

/** The files a backup holds of each world, as paths from the save folder. */
function readBackupWorlds(worldsDir: string): Array<{ name: string; files: string[] }> {
  const worlds: Array<{ name: string; files: string[] }> = []
  // Names come from disk, but the backup folder is user-modifiable: only flat
  // segments are joined into the save folder, so a hand-edited backup can't
  // write outside it.
  const collect = (dir: string, rel: string, into: string[]): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!isSafeName(entry.name)) continue
      if (entry.isFile()) into.push(`${rel}/${entry.name}`)
      else if (entry.isDirectory()) collect(path.join(dir, entry.name), `${rel}/${entry.name}`, into)
    }
  }
  for (const entry of fs.readdirSync(worldsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSafeName(entry.name)) continue
    const name = entry.name
    const worldDir = path.join(worldsDir, name)
    // Flat files go into the folder all worlds share: only this world's own
    // four names, so a backup can't write over another world's save.
    const ownFlat = [mainSaveName(name), previousSaveName(name), `${name}_CharPreview.sav`, `${name}_Foliage.sav`]
    const files: string[] = []
    for (const item of fs.readdirSync(worldDir, { withFileTypes: true })) {
      if (!isSafeName(item.name)) continue
      if (item.isFile() && ownFlat.some(own => sameName(own, item.name))) files.push(item.name)
      // The world's own folder; no other folder is this world's to put back.
      if (item.isDirectory() && sameName(item.name, name)) collect(path.join(worldDir, item.name), item.name, files)
    }
    if (files.length > 0) worlds.push({ name, files })
  }
  return worlds
}

// Keeps the newest `keep` automatic backups made before a profile was applied
// and, apart from those, the newest `keepBeforeRestore` made before a restore:
// applying profiles must not push out what a restore set aside. Newest by the
// order they were made in (the record's seq), then by name (the time) for
// those from before there was one. The folders named in `alwaysKeep` stay
// whatever their age and count towards their kind's number. Manual backups are
// untouched. Exported for unit tests.
export function pruneAutoBackups(backupDir: string, keep = 5, alwaysKeep: readonly string[] = [], keepBeforeRestore = 3): number {
  const all = automaticBackups(backupDir)
  let pruned = 0
  for (const [group, limit] of [
    [all.filter(b => !b.beforeRestore), keep],
    [all.filter(b => b.beforeRestore), keepBeforeRestore],
  ] as const) {
    const staying = group.filter(b => alwaysKeep.includes(b.name)).length
    const others = group.filter(b => !alwaysKeep.includes(b.name)).sort((a, b) => (b.seq - a.seq) || b.name.localeCompare(a.name))
    for (const b of others.slice(Math.max(0, limit - staying))) {
      try {
        fs.rmSync(path.join(backupDir, b.name), { recursive: true, force: true })
        pruned++
      } catch (err) {
        logger.warn(`Auto-backup prune failed for ${b.name}: ${(err as Error).message}`)
      }
    }
  }
  return pruned
}

function registerSavesIpc(_mainWindow?: BrowserWindow | null): void {
  ipcMain.handle('saves:list-worlds', () => {
    const savePath = getSavePath()
    if (!savePath) return []
    let names: string[]
    try { names = findWorldNames(savePath) } catch { return [] }
    return names.map(name => {
      const files = worldFiles(savePath, name)
      const totalSize = files.reduce((sum, f) => sum + f.size, 0)
      const lastModified = files.reduce((latest, f) => Math.max(latest, f.mtimeMs), 0)
      return {
        name,
        files: files.map((f): SaveFileInfo => ({ filename: f.rel, size: f.size })),
        totalSize,
        lastModified: new Date(lastModified).toISOString(),
      }
    }).sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime())
  })

  ipcMain.handle('saves:backup', (_: IpcMainInvokeEvent, worldNames: unknown) => {
    if (!Array.isArray(worldNames) || worldNames.length === 0) throw new Error('No worlds selected')
    // Validate every name up front, before creating any directory.
    for (const name of worldNames) assertSafeSegment('worldName', name)
    const savePath = getSavePath()
    if (!savePath) throw new Error('Save path not found')
    // Every world read in full first: a world that can't be is an error, not a smaller backup.
    const entries = (worldNames as string[]).map(name => worldToBackUp(savePath, name))
    const backup = createBackup(savePath, entries, 'manual')
    logger.info(`Save backup created: ${backup.path} (${backup.worlds.length} worlds, ${backup.totalSize} bytes)`)
    return backup
  })

  // Silent safety net fired before a profile apply. Backs up every world with
  // an `auto_` dir marker and keeps only the newest 5 so they can't pile up.
  // Best-effort by contract: callers fire-and-forget; a miss must never block
  // the apply, so "nothing to back up" returns a skipped marker, not a throw.
  ipcMain.handle('saves:auto-backup', () => {
    const savePath = getSavePath()
    if (!savePath) return { skipped: true, reason: 'no-save-path' }
    let worldNames: string[]
    try { worldNames = findWorldNames(savePath) } catch { return { skipped: true, reason: 'unreadable' } }
    if (worldNames.length === 0) return { skipped: true, reason: 'no-worlds' }
    // A world that can't be read in full is left out (and logged) so the others are still backed up.
    const entries: BackupEntry[] = []
    for (const name of worldNames) {
      try {
        entries.push(worldToBackUp(savePath, name))
      } catch (err) {
        logger.warn(`Auto save backup: ${name} left out: ${(err as Error).message}`)
      }
    }
    if (entries.length === 0) return { skipped: true, reason: 'unreadable' }
    const backup = createBackup(savePath, entries, 'auto')
    pruneAutoBackups(path.dirname(backup.path), 5, [path.basename(backup.path)])
    logger.info(`Auto save backup created: ${backup.path} (${backup.worlds.length} worlds, ${backup.totalSize} bytes)`)
    return { path: backup.path, timestamp: backup.timestamp, worlds: backup.worlds.length, totalSize: backup.totalSize }
  })

  ipcMain.handle('saves:list-backups', () => {
    const backupDir = path.join(configStore.getConfigDir(), 'backups')
    if (!fs.existsSync(backupDir)) return []
    // readdir can throw (EACCES, or the dir replaced mid-read). This handler is
    // awaited by the renderer's startup init() Promise.all, so an unhandled throw
    // would leave the splash screen up forever — degrade to "no backups" instead.
    let names: string[]
    try { names = fs.readdirSync(backupDir) } catch (err) { logger.warn(`Failed to read backups dir: ${(err as Error).message}`); return [] }
    return names
      .filter(d => d.startsWith('save_backup_') || d.startsWith('mods_backup_'))
      .map((d): BackupInfo | null => {
        const bp = path.join(backupDir, d)
        try { if (!fs.statSync(bp).isDirectory()) return null } catch { return null }
        const isLegacy = d.startsWith('mods_backup_')
        // Which folder a row stands for comes from the folder, never from what
        // its backup.json says: Restore and Delete act on this path, and a
        // record naming another folder (or the backups folder itself) would
        // point them there.
        const own = { name: d, path: bp, legacy: isLegacy }
        let info: BackupInfo = { ...own, timestamp: d.replace(/^(save|mods)_backup_/, '') }
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(bp, 'backup.json'), 'utf-8'))
          info = { ...info, ...meta, ...own }
        } catch { /* missing/corrupt backup.json — use dirname-derived defaults */ }
        return info
      })
      .filter((info): info is BackupInfo => Boolean(info))
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  })

  // backupPath: a path the renderer got from saves:list-backups; it has to be
  // one of the backup folders (ownBackupFolder) before anything is read.
  ipcMain.handle('saves:restore-backup', (_: IpcMainInvokeEvent, backupPath: string) => {
    const savePath = getSavePath()
    if (!savePath) throw new Error('Save path not found')
    const backupDir = path.join(configStore.getConfigDir(), 'backups')
    const resolved = ownBackupFolder(backupPath)
    if (!resolved) throw new Error('Invalid backup path')
    const worldsDir = path.join(resolved, 'worlds')
    if (!fs.existsSync(worldsDir)) throw new Error('No worlds directory in backup')
    const record = readWholeBackup(resolved, worldsDir)

    // What goes where, and what has to make way. The game may have moved a
    // world's main save since the backup (see the layouts above), which would
    // leave the world with a main save in two places; which of the two the
    // game loads is not known. So the one this backup does not hold makes way,
    // and the game's previous save beside it: left there, the game could load
    // either in place of the restored save.
    const worlds = readBackupWorlds(worldsDir).map(world => {
      const holds = (rel: string): boolean => world.files.some(file => sameName(file, rel))
      const flat = mainSaveName(world.name)
      const inFolder = `${world.name}/${flat}`
      let makesWay: string[] = []
      if (holds(flat) && !holds(inFolder)) makesWay = [inFolder, `${world.name}/${previousSaveName(world.name)}`]
      else if (holds(inFolder) && !holds(flat)) makesWay = [flat, previousSaveName(world.name)]
      // Never something this backup puts back itself.
      return { ...world, makesWay: makesWay.filter(rel => !holds(rel)) }
    })

    // First, a backup of what those worlds are now: a restore replaces them,
    // and picking the wrong backup must not cost the player a world. It is
    // taken from the places this restore writes to, not from a list of
    // worlds: every file of each world as it is now, and whatever else this
    // restore will write over or remove. Listed with the other automatic
    // backups; nothing is restored without it.
    let kept: CreatedBackup | null = null
    try {
      const entries: BackupEntry[] = []
      for (const world of worlds) {
        const files = worldFiles(savePath, world.name, { withPreviousSave: true, strict: true })
        for (const rel of [...world.files, ...world.makesWay]) {
          if (files.some(file => sameName(file.rel, rel))) continue
          try {
            const stat = fs.statSync(path.join(savePath, rel))
            if (stat.isFile()) files.push({ rel, size: stat.size, mtimeMs: stat.mtimeMs })
          } catch (err) {
            if (!isMissing(err)) throw new Error(`Could not read ${rel}: ${(err as Error).message}`)
          }
        }
        if (files.length > 0) entries.push({ name: world.name, files })
      }
      if (entries.length > 0) kept = createBackup(savePath, entries, 'before-restore')
    } catch (err) {
      throw new Error(`Nothing was restored: the current saves could not be backed up first (${(err as Error).message})`)
    }
    if (kept) logger.info(`Saves kept before restore: ${kept.path} (${kept.worlds.length} worlds, ${kept.totalSize} bytes)`)

    const restoredWorlds: string[] = []
    const leftInPlace: string[] = []
    try {
      for (const world of worlds) {
        for (const rel of world.files) {
          // Atomic restore: copy to a temp file then rename onto the live save, so
          // a process kill mid-copy can't leave the existing save truncated/corrupt.
          // The temp name is this restore's own: nothing already there is written
          // over, or cleaned away when the copy fails.
          const dest = path.join(savePath, rel)
          fs.mkdirSync(path.dirname(dest), { recursive: true })
          const tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}${RESTORE_TEMP_SUFFIX}`
          try {
            fs.copyFileSync(path.join(worldsDir, world.name, rel), tmp, fs.constants.COPYFILE_EXCL)
            fs.renameSync(tmp, dest)
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
              try { fs.rmSync(tmp, { force: true }) } catch { /* stays beside the save it was for */ }
            }
            throw err
          }
        }
        // Each file only once its copy in the backup made above is seen to be whole.
        for (const rel of world.makesWay) {
          const live = path.join(savePath, rel)
          if (!fs.existsSync(live)) continue
          if (kept && hasWholeCopy(live, path.join(kept.path, 'worlds', world.name, rel))) fs.rmSync(live, { force: true })
          else leftInPlace.push(rel)
        }
        restoredWorlds.push(world.name)
      }
    } catch (err) {
      const where = kept ? ` The saves from before it are in the backup ${path.basename(kept.path)}.` : ''
      throw new Error(`The restore stopped partway (${(err as Error).message}).${where}`)
    }
    // Only now: the backup being restored may itself be one of the automatic
    // ones. It stays, and so does the one made above.
    pruneAutoBackups(backupDir, 5, [path.basename(resolved), ...(kept ? [path.basename(kept.path)] : [])])
    if (leftInPlace.length > 0) {
      // Its size changed between the backup above and now: something is writing to it.
      throw new Error(`The backup was put back, but ${leftInPlace.join(', ')} changed meanwhile and was left where it is, beside the restored save. Close the game, then restore again.`)
    }
    logger.info(`Save backup restored: ${resolved} (${restoredWorlds.length} worlds)`)
    return { restored: true, worlds: restoredWorlds, mods: record.mods || [] }
  })

  ipcMain.handle('saves:delete-backup', (_: IpcMainInvokeEvent, backupPath: string) => {
    const resolved = ownBackupFolder(backupPath)
    if (!resolved) return false
    fs.rmSync(resolved, { recursive: true, force: true })
    logger.info(`Backup deleted: ${resolved}`)
    return true
  })
}

export { registerSavesIpc }
