// Mod version retention for one-click rollback. Before nexus:update-file
// replaces a mod, the outgoing files are archived under
// <configDir>/mod-versions/<modId>/<timestamp>/ with a manifest; only the
// newest KEEP_VERSIONS snapshots per mod are retained (paks can be large).
//
// Pure fs + injected paths — no configStore/Electron — so unit tests drive
// everything against temp dirs. IPC handlers live in nexus.ts.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { assertSafeSegment } from '../services/path-safety'
import { copyDirSync } from './mods-install'
import logger from '../services/logger'
import type { PakLocations } from './mods-order'
import type { LocalModRef, ModType, ModVersionInfo, NexusInstallReceipt } from './types'

export const KEEP_VERSIONS = 2

/** One archived pak / UE4SS folder in a snapshot manifest. */
interface VersionEntry {
  kind: ModType
  name: string
  /** PAK only: the on-disk name it had (may be `.disabled`). */
  filename?: string
}

interface ModVersionManifest {
  type: 'mod-version'
  version: 1
  modId: number
  fileId: number | null
  modVersion: string | null
  savedAt: number
  entries: VersionEntry[]
  /** The Nexus file whose install replaced this version (written once that
   *  install succeeded): a rollback takes that file's paks out, not those of
   *  another file of the same mod page. Absent on snapshots made before 1.7.6. */
  supersededBy?: number | null
}

// Locate a receipt-recorded PAK on disk in whatever form it currently has.
// Candidate names mirror rotateModsToBackup / mods-update-state.
function findPakFile(paksPaths: string[] | null | undefined, name: string): { dir: string; onDiskName: string } | null {
  for (const base of [`${name}_P.pak`, `${name}.pak`]) {
    for (const dir of paksPaths || []) {
      if (fs.existsSync(path.join(dir, base))) return { dir, onDiskName: base }
      if (fs.existsSync(path.join(dir, `${base}.disabled`))) return { dir, onDiskName: `${base}.disabled` }
    }
  }
  return null
}

// Every on-disk variant (`_P` or plain, enabled or disabled, in any paks dir)
// of a receipt PAK name.
function findPakVariants(paksPaths: readonly string[] | null | undefined, name: string): string[] {
  const found: string[] = []
  for (const base of [`${name}_P.pak`, `${name}.pak`]) {
    for (const dir of paksPaths || []) {
      for (const variant of [base, `${base}.disabled`]) {
        const p = path.join(dir, variant)
        // Files only: a folder that happens to be named like the pak is not
        // it, and must never be moved out (and deleted) in its place.
        try { if (fs.statSync(p).isFile()) found.push(p) } catch { /* not there */ }
      }
    }
  }
  return found
}

// Keep only the newest `keep` snapshots for one mod (dir names are epoch ms).
export function pruneModVersions(modVersionsDir: string, keep = KEEP_VERSIONS): number {
  let dirs: string[] = []
  try { dirs = fs.readdirSync(modVersionsDir).filter(d => /^\d+$/.test(d)) } catch { return 0 }
  dirs.sort((a, b) => Number(b) - Number(a))
  let pruned = 0
  for (const d of dirs.slice(keep)) {
    try {
      fs.rmSync(path.join(modVersionsDir, d), { recursive: true, force: true })
      pruned++
    } catch (err) {
      logger.warn(`mod-versions: prune failed for ${d}: ${(err as Error).message}`)
    }
  }
  return pruned
}

// Snapshot the CURRENT on-disk files of a receipt before an update replaces
// them. Returns { dir, entries } or null when nothing was found to archive.
// `prune: false` defers retention pruning to the caller — the update flow
// prunes only AFTER the install succeeds, so a failed attempt (whose snapshot
// it deletes again) can never evict a genuinely older version's rollback slot.
export function archiveModVersion(
  { paksPaths, ue4ssModsPath }: PakLocations,
  retentionRoot: string,
  receipt: NexusInstallReceipt | null | undefined,
  now = Date.now(),
  { prune = true }: { prune?: boolean } = {},
): { dir: string; entries: number } | null {
  if (!receipt || !Number.isInteger(receipt.modId)) return null
  const snapshotDir = path.join(retentionRoot, String(receipt.modId), String(now))
  const entries: VersionEntry[] = []
  for (const lm of Array.isArray(receipt.localMods) ? receipt.localMods : []) {
    if (!lm || !lm.name || !lm.modType) continue
    try { assertSafeSegment('modName', lm.name) } catch { continue }
    try {
      if (lm.modType === 'PAK') {
        const found = findPakFile(paksPaths, lm.name)
        if (!found) continue
        const outDir = path.join(snapshotDir, 'paks')
        fs.mkdirSync(outDir, { recursive: true })
        fs.copyFileSync(path.join(found.dir, found.onDiskName), path.join(outDir, found.onDiskName))
        entries.push({ kind: 'PAK', filename: found.onDiskName, name: lm.name })
      } else if (lm.modType === 'UE4SS' && ue4ssModsPath) {
        const modDir = path.join(ue4ssModsPath, lm.name)
        let isDir = false
        try { isDir = fs.statSync(modDir).isDirectory() } catch { /* not on disk */ }
        if (!isDir) continue
        copyDirSync(modDir, path.join(snapshotDir, 'ue4ss', lm.name))
        entries.push({ kind: 'UE4SS', name: lm.name })
      }
    } catch (err) {
      logger.warn(`mod-versions: archive failed for ${lm.name}: ${(err as Error).message}`)
    }
  }
  if (entries.length === 0) {
    try { fs.rmSync(snapshotDir, { recursive: true, force: true }) } catch { /* nothing landed */ }
    return null
  }
  const manifest: ModVersionManifest = {
    type: 'mod-version',
    version: 1,
    modId: receipt.modId,
    fileId: receipt.fileId ?? null,
    modVersion: receipt.version ?? null,
    savedAt: now,
    entries,
  }
  fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8')
  if (prune) pruneModVersions(path.join(retentionRoot, String(receipt.modId)))
  logger.info(`mod-versions: archived mod ${receipt.modId} (${entries.length} entries)`)
  return { dir: snapshotDir, entries: entries.length }
}

// Enumerate every retained snapshot: { [modId]: [{ dir, version, fileId,
// savedAt }] } newest first. (IPC/structured-clone keys are strings.)
export function listModVersions(retentionRoot: string): Record<string, ModVersionInfo[]> {
  const out: Record<string, ModVersionInfo[]> = {}
  let modDirs: string[] = []
  try { modDirs = fs.readdirSync(retentionRoot).filter(d => /^\d+$/.test(d)) } catch { return out }
  for (const modId of modDirs) {
    const modDir = path.join(retentionRoot, modId)
    let snaps: string[] = []
    try { snaps = fs.readdirSync(modDir).filter(d => /^\d+$/.test(d)) } catch { continue }
    const versions: ModVersionInfo[] = []
    for (const snap of snaps) {
      try {
        const manifest: Partial<ModVersionManifest> = JSON.parse(fs.readFileSync(path.join(modDir, snap, 'manifest.json'), 'utf-8'))
        versions.push({
          dir: path.join(modDir, snap),
          version: manifest.modVersion ?? null,
          fileId: manifest.fileId ?? null,
          savedAt: manifest.savedAt || Number(snap),
        })
      } catch { /* corrupt/partial snapshot — skip */ }
    }
    if (versions.length > 0) {
      versions.sort((a, b) => b.savedAt - a.savedAt)
      out[modId] = versions
    }
  }
  return out
}

// Once the install that replaced a snapshot's version has succeeded: note which
// Nexus file that was. Best-effort — a snapshot without the note is matched to
// its receipt by file names instead (selectReceiptForRollback).
export function noteSnapshotSuccessor(snapshotDir: string, fileId: number | null): void {
  if (fileId == null) return
  const file = path.join(snapshotDir, 'manifest.json')
  try {
    const manifest: ModVersionManifest = JSON.parse(fs.readFileSync(file, 'utf-8'))
    manifest.supersededBy = fileId
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf-8')
    fs.renameSync(tmp, file)
  } catch (err) {
    logger.warn(`mod-versions: could not note the successor of ${snapshotDir}: ${(err as Error).message}`)
  }
}

/** One thing a snapshot puts back: a pak file, or a UE4SS mod folder. */
interface SnapshotItem {
  kind: ModType
  name: string
  /** PAK only: the file name it goes back under (may be `.disabled`). */
  filename?: string
  /** Where it is in the snapshot. */
  src: string
}

export interface Snapshot {
  modId: number
  fileId: number | null
  version: string | null
  supersededBy: number | null
  items: SnapshotItem[]
  /** false when an entry the manifest lists could not be taken (its file is
   *  not in the snapshot, its name does not pass): such a snapshot is not put
   *  back — it would take the installed version out for part of an older one. */
  complete: boolean
}

// A snapshot as it can be put back: every name from the manifest re-validated
// (the retention dir is user-modifiable on disk), and only the entries whose
// files are there.
export function readSnapshot(snapshotDir: string): Snapshot {
  const manifest: Partial<ModVersionManifest> = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf-8'))
  const items: SnapshotItem[] = []
  let complete = true
  for (const entry of (Array.isArray(manifest.entries) ? manifest.entries : []) as Array<Partial<VersionEntry> | null>) {
    try {
      if (!entry || (entry.kind !== 'PAK' && entry.kind !== 'UE4SS')) throw new Error('not an entry of a known kind')
      assertSafeSegment('modName', entry.name)
      if (entry.kind === 'PAK') {
        assertSafeSegment('filename', entry.filename)
        if (!/\.pak(\.disabled)?$/i.test(entry.filename)) throw new Error('not a pak file name')
        const src = path.join(snapshotDir, 'paks', entry.filename)
        if (!fs.statSync(src).isFile()) throw new Error('its file is not in the snapshot')
        items.push({ kind: 'PAK', name: entry.name, filename: entry.filename, src })
      } else {
        const src = path.join(snapshotDir, 'ue4ss', entry.name)
        if (!fs.statSync(src).isDirectory()) throw new Error('its folder is not in the snapshot')
        items.push({ kind: 'UE4SS', name: entry.name, src })
      }
    } catch (err) {
      complete = false
      logger.warn(`mod-versions: snapshot entry ${String(entry?.name || entry?.filename)} left out: ${(err as Error).message}`)
    }
  }
  return {
    modId: manifest.modId as number,
    fileId: manifest.fileId ?? null,
    version: manifest.modVersion ?? null,
    supersededBy: typeof manifest.supersededBy === 'number' ? manifest.supersededBy : null,
    items,
    complete,
  }
}

export interface RollbackOptions {
  /** A folder on the game's drive and OUTSIDE Content/Paks (the game mounts
   *  every pak below that): the files in transit wait in a folder made here. */
  stagingRoot: string
  /** Receipt names of the paks of the version installed now: every on-disk
   *  form of them makes way too — a load-order rename, or a new version that
   *  renamed its pak, gave them names the snapshot's entries don't cover. */
  currentPaks?: readonly string[]
  /** The caller's own record of the change (the install receipt), written
   *  while the outgoing files can still be put back: if it throws, the
   *  rollback is undone like any other failure, so the files on disk and the
   *  record never tell different stories. */
  commit?: (restored: RolledBack) => void
}

export interface RolledBack {
  modId: number
  fileId: number | null
  version: string | null
  localMods: LocalModRef[]
}

// Replace the mod's current files with an archived snapshot — all of it, or
// nothing. The saved version is first copied whole to a folder beside the
// game; only then is what is installed now moved out of the way (moved, not
// deleted) and the saved version moved in. Anything that fails on the way — a
// full disk, a pak the running game holds, a dll it has loaded — puts every
// moved file back and throws: the installed version and the snapshot are both
// as they were, and the caller reports the failure instead of "rolled back".
// Returns { modId, fileId, version, localMods } for the receipt rewrite (also
// handed to `commit`, which runs before the outgoing files are let go).
export function restoreArchivedVersion(
  { paksPaths, ue4ssModsPath, primaryPaksPath }: PakLocations & { primaryPaksPath: string },
  snapshotDir: string,
  { stagingRoot, currentPaks = [], commit }: RollbackOptions,
): RolledBack {
  const snapshot = readSnapshot(snapshotDir)
  if (snapshot.items.length === 0) throw new Error('This saved version holds nothing that can be put back')
  // Part of a version is not a version: the installed one would make way for it.
  if (!snapshot.complete) throw new Error('This saved version is incomplete (some of its files are missing) — nothing was changed')
  if (!ue4ssModsPath && snapshot.items.some(item => item.kind === 'UE4SS')) throw new Error('UE4SS Mods folder not found')
  const restored: RolledBack = {
    modId: snapshot.modId,
    fileId: snapshot.fileId,
    version: snapshot.version,
    localMods: snapshot.items.map(item => ({ modType: item.kind, name: item.name })),
  }

  const staging = path.join(stagingRoot, `_hzmm_rollback_${crypto.randomBytes(4).toString('hex')}`)
  const incomingDir = path.join(staging, 'new')
  const outgoingDir = path.join(staging, 'old')
  const placed: string[] = []
  const displaced: Array<{ from: string; to: string }> = []
  try {
    fs.mkdirSync(incomingDir, { recursive: true })
    fs.mkdirSync(outgoingDir, { recursive: true })

    // 1. The whole saved version, copied beside the game before anything live is touched.
    const incoming = snapshot.items.map((item, i) => {
      const at = path.join(incomingDir, `${i}_${item.filename || item.name}`)
      if (item.kind === 'PAK') fs.copyFileSync(item.src, at)
      else copyDirSync(item.src, at)
      // ue4ssModsPath is set when there is a UE4SS item: checked above.
      const dest = item.kind === 'PAK' ? path.join(primaryPaksPath, item.filename as string) : path.join(ue4ssModsPath as string, item.name)
      return { at, dest, kind: item.kind }
    })

    // 2. What is installed now makes way.
    const outgoing = new Map<string, string>()
    const makesWay = (file: string): void => { outgoing.set(path.resolve(file).toLowerCase(), file) }
    for (const name of [...currentPaks, ...snapshot.items.filter(item => item.kind === 'PAK').map(item => item.name)]) {
      try { assertSafeSegment('modName', name) } catch { continue }
      for (const file of findPakVariants(paksPaths, name)) makesWay(file)
    }
    for (const { dest, kind } of incoming) {
      let there: fs.Stats | null = null
      try { there = fs.statSync(dest) } catch { /* nothing in the way */ }
      if (!there) continue
      // Where a pak goes only a file makes way, where a mod folder goes only a
      // folder: anything else under that name is not this mod's to move out.
      if (kind === 'PAK' ? !there.isFile() : !there.isDirectory()) {
        throw new Error(`${path.basename(dest)} is in the way and is not ${kind === 'PAK' ? 'a file' : 'a folder'} — nothing was changed`)
      }
      makesWay(dest)
    }
    for (const from of outgoing.values()) {
      const to = path.join(outgoingDir, `${displaced.length}_${path.basename(from)}`)
      fs.renameSync(from, to)
      displaced.push({ from, to })
    }

    // 3. The saved version goes in.
    for (const { at, dest } of incoming) {
      fs.renameSync(at, dest)
      placed.push(dest)
    }

    // 4. The caller's record, while everything can still go back.
    if (commit) commit(restored)
  } catch (err) {
    let undone = true
    for (const dest of placed.reverse()) {
      try { fs.rmSync(dest, { recursive: true, force: true }) } catch { undone = false }
    }
    for (const { from, to } of displaced.reverse()) {
      try {
        fs.renameSync(to, from)
      } catch (backErr) {
        undone = false
        logger.error(`mod-versions: could not put ${from} back (it is at ${to}): ${(backErr as Error).message}`)
      }
    }
    if (!undone) {
      // What could not go back has its only copy there: the folder stays.
      throw new Error(`${(err as Error).message} — and not every file could be put back: what is missing is in ${staging}`)
    }
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch { /* only copies of the snapshot are left in it */ }
    throw err
  }
  try {
    fs.rmSync(staging, { recursive: true, force: true })
  } catch (err) {
    logger.warn(`mod-versions: could not remove ${staging} (it holds the version that was rolled back from): ${(err as Error).message}`)
  }
  return restored
}
