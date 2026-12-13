import { ipcMain } from 'electron'
import fs from 'fs'
import path from 'path'
import configStore from '../services/config-store'
import { listPaksDirs, type PaksDir } from '../services/steam-detector'
import { readPakIndex } from '../services/pak-parser'
import { pakLoadKey, pickWinningNameAt } from './mods-order'
import logger from '../services/logger'
import type { PakConflict } from './types'

// Pure conflict detection: walk paksPaths, collect every PAK's resource list,
// flag resources that appear in more than one PAK. Skips engine packs
// (`pakchunk*` / `global*`) and disabled `.pak.disabled` files.
//
// `readIndex` is injectable so unit tests can stub the binary PAK parser —
// the conflict-collection logic itself doesn't depend on file format.
//
// Returns: `[{ resource: string, mods: string[] }]` (only entries with >1 mod).
//
// readPakIndex does a synchronous footer read + full index parse on the main
// thread, so unchanged paks are cached by path+mtime+size to keep repeat scans
// cheap.
//
// The cache value is a PAK's full resource-path list (up to 1M strings — see
// pak-parser.ts), so it's bounded two ways to stay flat over a long
// tray-resident session: (1) a per-path sweep drops a PAK's stale entries when
// it's rebuilt in place (new mtime/size → new key), keeping at most one entry
// per path; (2) an LRU cap evicts the oldest once distinct paths pile up.
// Mirrors the bounded-cache pattern in nexus-cache.ts.
//
// Exposed as a factory with an injectable `read` so the bounding logic is
// unit-testable without real PAK binaries; production uses one shared instance
// backed by the real synchronous parser.
export const MAX_PAK_CACHE = 256

/** A PAK path → its resource paths (pak-parser's readPakIndex). */
export type PakIndexReader = (filePath: string) => string[]

export function createPakIndexCache(read: PakIndexReader = readPakIndex): (filePath: string, stat: { mtimeMs: number; size: number }) => string[] {
  const cache = new Map<string, string[]>()
  return function readCached(filePath, stat) {
    const key = `${filePath}:${stat.mtimeMs}:${stat.size}`
    const hit = cache.get(key)
    if (hit) return hit

    const entries = read(filePath)

    // Same PAK, changed on disk → its previous index is dead weight. Drop any
    // entry sharing this path before inserting the fresh one.
    const prefix = `${filePath}:`
    for (const k of cache.keys()) {
      if (k.startsWith(prefix)) cache.delete(k)
    }
    // LRU cap: Map preserves insertion order, so the first key is the oldest.
    if (cache.size >= MAX_PAK_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }

    cache.set(key, entries)
    return entries
  }
}

const defaultPakIndexCache = createPakIndexCache()

// The last full answer of the real scan, under the list of every pak it read
// (folder, path, mtime, size, in scan order). A rescan with nothing changed on
// disk — the refresh after a Lua toggle, the dialog opened again — hands back a
// copy instead of walking every resource of every pak again. A scan that had
// to skip an unreadable pak is not kept: the next one tries that pak again.
let lastScan: { signature: string; conflicts: PakConflict[] } | null = null

/** Forget the kept answer (unit tests; a scan never needs it). */
export function resetConflictScanMemo(): void {
  lastScan = null
}

// Folders given as PaksDir (with their place under Content/Paks) also get each
// conflict's mount-order verdict: the folder of every pak, the pak the game
// actually loads the resource from, and which others a rename can make win.
// Plain path strings keep the bare { resource, mods } shape.
export function findConflicts(paksPaths: Array<string | PaksDir>, readIndex: PakIndexReader = readPakIndex): PakConflict[] {
  const located = paksPaths.some(p => typeof p !== 'string')
  const real = readIndex === readPakIndex

  // The paks to read, in scan order: folder by folder, as readdir lists them.
  const paks: Array<{ filePath: string; file: string; rel: string; stat: fs.Stats }> = []
  let skipped = false
  for (const entry of paksPaths) {
    const paksDir = typeof entry === 'string' ? entry : entry.dir
    const rel = typeof entry === 'string' ? '' : entry.rel
    if (!fs.existsSync(paksDir)) continue

    const files = fs.readdirSync(paksDir)
    for (const file of files) {
      const lower = file.toLowerCase()
      if (!lower.endsWith('.pak')) continue
      if (lower.startsWith('pakchunk') || lower.startsWith('global')) continue

      const filePath = path.join(paksDir, file)
      // A file can vanish between readdir and statSync (a concurrent install/
      // remove/toggle), and readPakIndex can throw on a malformed footer. Skip
      // the one bad/rotating pak instead of failing the whole scan — mirrors the
      // per-entry guards in mods-scan.ts.
      try {
        const stat = fs.statSync(filePath)
        if (!stat.isFile()) continue
        paks.push({ filePath, file, rel, stat })
      } catch (err) {
        skipped = true
        logger.warn(`Conflict scan: skipping unreadable pak "${file}": ${(err as Error).message}`)
      }
    }
  }

  const signature = real
    ? JSON.stringify([located, paks.map(p => [p.rel, p.filePath, p.stat.mtimeMs, p.stat.size])])
    : ''
  if (real && !skipped && lastScan && lastScan.signature === signature) {
    return structuredClone(lastScan.conflicts)
  }

  // Every resource is met once per pak that ships it. Only its first owner is
  // noted (by the order the resource was first met in); a resource met again
  // gets an owner list. No list or object per resource that only one pak has.
  const owners: Array<{ file: string; rel: string }> = []
  const firstMet = new Map<string, number>()
  const firstOwner: number[] = []
  const shared = new Map<string, number[]>()
  for (const pak of paks) {
    let entries: string[]
    try {
      entries = real ? defaultPakIndexCache(pak.filePath, pak.stat) : readIndex(pak.filePath)
    } catch (err) {
      skipped = true
      logger.warn(`Conflict scan: skipping unreadable pak "${pak.file}": ${(err as Error).message}`)
      continue
    }
    const owner = owners.push({ file: pak.file, rel: pak.rel }) - 1
    for (const resource of entries) {
      const met = firstMet.get(resource)
      if (met === undefined) {
        firstMet.set(resource, firstOwner.length)
        firstOwner.push(owner)
        continue
      }
      const list = shared.get(resource)
      if (list) list.push(owner)
      else shared.set(resource, [firstOwner[met], owner])
    }
  }

  // Conflicts come out in the order their resource was first met.
  const resources = [...shared.keys()].sort((a, b) => firstMet.get(a)! - firstMet.get(b)!)
  const conflicts: PakConflict[] = []
  for (const resource of resources) {
    const own = shared.get(resource)!.map(i => owners[i])
    const mods = own.map(o => o.file)
    if (!located) {
      conflicts.push({ resource, mods })
      continue
    }
    const keys = own.map(o => pakLoadKey(o.rel, o.file))
    const top = keys.reduce((best, k, i) => (k > keys[best] ? i : best), 0)
    const canWin = own
      .filter((o, i) => i !== top && pickWinningNameAt(o.file, o.rel, keys.filter((_, j) => j !== i)) !== null)
      .map(o => o.file)
    conflicts.push({ resource, mods, dirs: own.map(o => o.rel), winner: mods[top], canWin })
  }

  if (real) lastScan = skipped ? null : { signature, conflicts: structuredClone(conflicts) }
  return conflicts
}

function registerConflictsIpc(): void {
  ipcMain.handle('conflicts:scan', () => {
    const gamePath = configStore.get('gamePath')
    if (!gamePath) return []
    const paksDirs = listPaksDirs(gamePath)
    const conflicts = findConflicts(paksDirs)
    logger.info(`Conflict scan complete: ${conflicts.length} conflicts found across ${paksDirs.length} directories`)
    return conflicts
  })
}

export { registerConflictsIpc }
