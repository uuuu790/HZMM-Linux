import fs from 'fs'
import path from 'path'
import logger from '../services/logger'
import type { Ue4ssModsJsonEntry } from './types'

// Atomic write (tmp + rename) so a crash/power-loss mid-write can't truncate the
// UE4SS registry and corrupt which mods are enabled. Mirrors config-store.ts.
function atomicWrite(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp`
  fs.writeFileSync(tmp, content, 'utf-8')
  try {
    fs.renameSync(tmp, filePath)
  } catch (err) {
    // Rename fails when the target is locked (game/UE4SS holding the file).
    // Drop the tmp so failed syncs don't accumulate orphans, then rethrow
    // into the callers' warn-and-continue handling.
    try { fs.unlinkSync(tmp) } catch { /* best-effort */ }
    throw err
  }
}

// Sync mods.txt and mods.json with mod enabled state
function syncUe4ssModRegistry(ue4ssModsPath: string, modName: string, enabled: boolean): void {
  // --- mods.txt ---
  const modsTxtPath = path.join(ue4ssModsPath, 'mods.txt')
  if (fs.existsSync(modsTxtPath)) {
    try {
      let content = fs.readFileSync(modsTxtPath, 'utf-8')
      // Every line of this mod: indented ones too (readUe4ssEnabledNames
      // counts them), and whatever case it is written in — to Windows, and so
      // to UE4SS, `mymod` and `MyMod` are the same folder.
      const regex = new RegExp(`^[ \\t]*(${modName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})[ \\t]*:[ \\t]*\\d+`, 'gmi')
      const newLine = `${modName} : ${enabled ? '1' : '0'}`
      // Use function replacements so `$`-sequences in a mod name (e.g. a folder
      // literally named `Mod$1`) are written verbatim instead of being
      // interpreted as regex replacement patterns ($1, $&, $`, …).
      if (content.search(regex) !== -1) {
        content = content.replace(regex, () => newLine)
      } else if (enabled) {
        // Only add if enabling — don't clutter mods.txt with disabled entries
        const keybindsMatch = content.match(/^;.*keybinds.*$/im)
        if (keybindsMatch) {
          content = content.replace(keybindsMatch[0], () => `${newLine}\n${keybindsMatch[0]}`)
        } else {
          content = content.trimEnd() + `\n${newLine}\n`
        }
      }
      atomicWrite(modsTxtPath, content)
    } catch (err) { logger.warn(`Failed to sync mods.txt: ${(err as Error).message}`) }
  }

  // --- mods.json ---
  const modsJsonPath = path.join(ue4ssModsPath, 'mods.json')
  if (fs.existsSync(modsJsonPath)) {
    try {
      const mods: Ue4ssModsJsonEntry[] = JSON.parse(fs.readFileSync(modsJsonPath, 'utf-8'))
      if (!Array.isArray(mods)) { logger.warn('mods.json is not an array, skipping sync'); return }
      const existing = mods.filter(m => m && typeof m.mod_name === 'string' && m.mod_name.toLowerCase() === modName.toLowerCase())
      if (existing.length > 0) {
        for (const entry of existing) entry.mod_enabled = enabled
      } else if (enabled) {
        mods.push({ mod_name: modName, mod_enabled: true })
      }
      atomicWrite(modsJsonPath, JSON.stringify(mods, null, 4))
    } catch (err) { logger.warn(`Failed to sync mods.json: ${(err as Error).message}`) }
  }
}

// Remove mod entry from mods.txt and mods.json
function removeFromUe4ssModRegistry(ue4ssModsPath: string, modName: string): void {
  const modsTxtPath = path.join(ue4ssModsPath, 'mods.txt')
  if (fs.existsSync(modsTxtPath)) {
    try {
      let content = fs.readFileSync(modsTxtPath, 'utf-8')
      // Match trailing CR + LF so UE4SS-written CRLF files don't leave an orphan \r
      const regex = new RegExp(`^${modName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*\\d+[ \\t]*\\r?\\n?`, 'm')
      content = content.replace(regex, '')
      atomicWrite(modsTxtPath, content)
    } catch (err) { logger.warn(`Failed to remove from mods.txt: ${(err as Error).message}`) }
  }

  const modsJsonPath = path.join(ue4ssModsPath, 'mods.json')
  if (fs.existsSync(modsJsonPath)) {
    try {
      const mods: Ue4ssModsJsonEntry[] = JSON.parse(fs.readFileSync(modsJsonPath, 'utf-8'))
      if (!Array.isArray(mods)) { logger.warn('mods.json is not an array, skipping remove'); return }
      const filtered = mods.filter(m => m.mod_name !== modName)
      atomicWrite(modsJsonPath, JSON.stringify(filtered, null, 4))
    } catch (err) { logger.warn(`Failed to remove from mods.json: ${(err as Error).message}`) }
  }
}

// Read the set of UE4SS mod names marked enabled in the registry files
// (mods.json preferred, mods.txt as fallback). UE4SS itself uses these as its
// load list, and a mod can be enabled here without an `enabled.txt` marker
// (e.g. enabled outside HZMM or shipped pre-enabled) — so the scanner consults
// this alongside enabled.txt to avoid showing a loaded mod as "disabled".
function readUe4ssEnabledNames(ue4ssModsPath: string): Set<string> {
  const enabled = new Set<string>()
  const jsonPath = path.join(ue4ssModsPath, 'mods.json')
  if (fs.existsSync(jsonPath)) {
    try {
      // Written by UE4SS or by hand: entries are checked one by one below.
      const mods: unknown = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'))
      if (Array.isArray(mods)) {
        for (const m of mods as Array<Partial<Ue4ssModsJsonEntry> | null>) {
          if (m && typeof m.mod_name === 'string' && m.mod_enabled === true) enabled.add(m.mod_name)
        }
      }
    } catch { /* corrupt mods.json — ignore, fall back to enabled.txt / mods.txt */ }
  }
  const txtPath = path.join(ue4ssModsPath, 'mods.txt')
  if (fs.existsSync(txtPath)) {
    try {
      const content = fs.readFileSync(txtPath, 'utf-8')
      for (const line of content.split(/\r?\n/)) {
        // `Name : 1` = enabled. Skip comment lines (`;`) and disabled (`: 0`).
        const m = line.match(/^([^:;]+?)\s*:\s*1\b/)
        if (m) enabled.add(m[1].trim())
      }
    } catch { /* unreadable mods.txt — ignore */ }
  }
  return enabled
}

// Whether UE4SS loads a mod: its enabled.txt marker is there, or the registry
// lists it as enabled. The Library shows a mod by this answer; switching it,
// the vanilla launch and an update's "leave it as it was" go by the same one.
// (They used to look at the marker alone: a mod enabled only in mods.txt —
// one installed by hand, the usual way outside HZMM — showed as on, took two
// clicks to switch off, stayed on in a vanilla launch, and could come out of
// an update switched off.) `registryEnabled`: readUe4ssEnabledNames' set, when
// the caller already read it.
function isUe4ssModEnabled(ue4ssModsPath: string, modName: string, registryEnabled?: ReadonlySet<string>): boolean {
  if (fs.existsSync(path.join(ue4ssModsPath, modName, 'enabled.txt'))) return true
  return (registryEnabled || readUe4ssEnabledNames(ue4ssModsPath)).has(modName)
}

// Switch a UE4SS mod on or off for good: the marker AND the registry, so the
// two can't disagree afterwards. Off removes the marker and sets the mod's
// registry entry (where it has one) to disabled; on writes both.
function setUe4ssModEnabled(ue4ssModsPath: string, modName: string, enabled: boolean): void {
  const marker = path.join(ue4ssModsPath, modName, 'enabled.txt')
  if (enabled) {
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, '', 'utf-8')
  } else if (fs.existsSync(marker)) {
    fs.unlinkSync(marker)
  }
  syncUe4ssModRegistry(ue4ssModsPath, modName, enabled)
  // The registry is written best-effort (a read-only or open mods.txt only
  // logs): a mod that is still on through it has not been switched off, and
  // the caller must not report or act as if it had.
  if (isUe4ssModEnabled(ue4ssModsPath, modName) !== enabled) {
    throw new Error(`Could not switch ${modName} ${enabled ? 'on' : 'off'}: mods.txt / mods.json in the UE4SS Mods folder could not be changed (read-only, or open in another program?)`)
  }
}

// A UE4SS release carries a stock mods.txt / mods.json; installing it over the
// player's would switch off every mod enabled only there. Merge instead: the
// stock file's lines and order stay (UE4SS wants Keybinds last), an entry both
// list takes the player's value, and the player's other entries go in before
// Keybinds. Names match case-insensitively, as Windows folder names do.
// An entry: a name, ':', a number, and whatever follows it — a trailing
// "; comment" is allowed, as readUe4ssEnabledNames allows it.
const TXT_ENTRY = /^\s*([^:;\r\n]+?)\s*:\s*(\d+)\b(.*)$/

function mergeModsTxt(player: string, stock: string): string {
  const eol = stock.includes('\r\n') ? '\r\n' : '\n'
  // The player's line per name, as written. A name listed more than once
  // keeps an enabled line if it has one — readUe4ssEnabledNames counts any
  // "1" as enabled, and that is what the Library showed.
  const playerEntries = new Map<string, { line: string; value: string; rest: string }>()
  for (const line of player.split(/\r?\n/)) {
    const m = line.match(TXT_ENTRY)
    if (!m) continue
    const key = m[1].toLowerCase()
    const prev = playerEntries.get(key)
    if (!prev || (prev.value !== '1' && m[2] === '1')) playerEntries.set(key, { line, value: m[2], rest: m[3] })
  }
  const inStock = new Set<string>()
  const lines = stock.split(/\r?\n/).map((line) => {
    const m = line.match(TXT_ENTRY)
    if (!m) return line
    inStock.add(m[1].toLowerCase())
    const mine = playerEntries.get(m[1].toLowerCase())
    // The stock spelling (the folder the release ships), the player's value and
    // comment — on every line the stock file has for that name, so a repeated
    // stock line can't switch back on a mod the player switched off.
    return mine ? `${m[1]} : ${mine.value}${mine.rest || m[3]}` : line
  })
  const extra = [...playerEntries].filter(([key]) => !inStock.has(key)).map(([, e]) => e.line)
  if (extra.length === 0) return lines.join(eol)
  // Before the keybinds comment, or else the Keybinds entry, or else after the last line with text.
  let at = lines.findIndex(l => /^\s*;.*keybinds/i.test(l))
  if (at < 0) at = lines.findIndex(l => /^\s*keybinds\s*:/i.test(l))
  if (at < 0) {
    at = lines.length
    while (at > 0 && lines[at - 1].trim() === '') at--
  }
  lines.splice(at, 0, ...extra)
  return lines.join(eol)
}

function mergeModsJson(player: string, stock: string): string {
  let mine: unknown
  let theirs: unknown
  try { theirs = JSON.parse(stock) } catch { return player }
  try { mine = JSON.parse(player) } catch { return stock }
  if (!Array.isArray(theirs)) return player
  if (!Array.isArray(mine)) return stock
  const isEntry = (e: unknown): e is Ue4ssModsJsonEntry =>
    !!e && typeof e === 'object' && typeof (e as Ue4ssModsJsonEntry).mod_name === 'string'
  const mineByName = new Map<string, Ue4ssModsJsonEntry>()
  for (const e of mine) if (isEntry(e) && !mineByName.has(e.mod_name.toLowerCase())) mineByName.set(e.mod_name.toLowerCase(), e)
  const inStock = new Set<string>()
  const out: unknown[] = theirs.map((e) => {
    if (!isEntry(e)) return e
    inStock.add(e.mod_name.toLowerCase())
    const m = mineByName.get(e.mod_name.toLowerCase())
    return m && typeof m.mod_enabled === 'boolean' ? { ...e, mod_enabled: m.mod_enabled } : e
  })
  const extra = [...mineByName].filter(([key]) => !inStock.has(key)).map(([, e]) => e)
  if (extra.length > 0) {
    const keybinds = out.findIndex(e => isEntry(e) && e.mod_name.toLowerCase() === 'keybinds')
    out.splice(keybinds >= 0 ? keybinds : out.length, 0, ...extra)
  }
  return JSON.stringify(out, null, 4)
}

export { syncUe4ssModRegistry, removeFromUe4ssModRegistry, readUe4ssEnabledNames, isUe4ssModEnabled, setUe4ssModEnabled, mergeModsTxt, mergeModsJson }
