// Profile snapshot / restore IPC. Uses the same scanConfigDir / resolve
// helpers as mods-config.ts so that "take a snapshot of every UE4SS mod's
// config" and "replay a snapshot" share the same traversal-safe path
// resolution logic.
//
// Split out of mods.js as part of the 651-line refactor.

import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import fs from 'fs'
import path from 'path'
import configStore from '../services/config-store'
import { getUe4ssModsPath } from '../services/steam-detector'
import { assertSafeSegment, isRealPathWithin } from '../services/path-safety'
import { getLuaDataError, luaHoldsCode } from '../services/lua-syntax'
import logger from '../services/logger'
import { BUILTIN_MODS, CONFIG_EXTENSIONS } from './constants'
import { invalidateCache } from './mods-scan'
import { scanConfigDir, resolveModConfigPath, isConfigFileName, NON_CONFIG_FILES } from './mods-config'
import type { ConfigSnapshot } from './types'

const BUILTIN_MODS_LOWER: ReadonlySet<string> = new Set([...BUILTIN_MODS].map(name => name.toLowerCase()))

// Why one file of a snapshot is not written back, or null when it is fine.
// A snapshot reaches this handler from a saved profile, and a profile can be
// imported from a file somebody else made: it is only allowed to do what a
// snapshot taken here could do — put text into a settings file of a mod. Left
// unchecked it could replace a mod's script (Scripts/main.lua), which the game
// then runs.
function whyNotRestored(relativePath: string, content: unknown): string | null {
  if (typeof content !== 'string') return 'its content is not text'
  const name = path.basename(relativePath.replace(/\\/g, '/'))
  if (!isConfigFileName(name)) return 'it is not a settings file'
  // A .lua settings file is run by its mod: only one that holds nothing but
  // values goes in.
  if (/\.lua$/i.test(name)) {
    const problem = getLuaDataError(content)
    if (problem) return `as a Lua settings file it may only hold values (${problem})`
  }
  return null
}

// Whether the Lua file at `file` holds code (functions, calls, control flow).
// A file that is not there holds none; one that can't be read is taken to (it
// is left alone).
function holdsLuaCode(file: string): boolean {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf-8')
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
  return luaHoldsCode(text)
}

export function registerModsProfilesIpc(): void {
  ipcMain.handle('profiles:snapshot-configs', (): ConfigSnapshot => {
    const gamePath = configStore.get('gamePath')
    if (!gamePath) return {}

    const ue4ssModsPath = getUe4ssModsPath(gamePath)
    if (!ue4ssModsPath) return {}

    const configExts = new Set(CONFIG_EXTENSIONS)
    const snapshot: ConfigSnapshot = {}

    const dirs = fs.readdirSync(ue4ssModsPath)
    for (const dir of dirs) {
      if (BUILTIN_MODS.has(dir)) continue
      const modDir = path.join(ue4ssModsPath, dir)
      if (!fs.statSync(modDir).isDirectory()) continue

      const modConfigs: Record<string, string> = {}

      scanConfigDir(modDir, '', configExts, NON_CONFIG_FILES, (relPath, fullPath) => {
        try {
          modConfigs[relPath] = fs.readFileSync(fullPath, 'utf-8')
        } catch {
          // 讀不到就跳過
        }
      })
      if (Object.keys(modConfigs).length > 0) {
        snapshot[dir] = modConfigs
      }
    }

    return snapshot
  })

  // configSnapshot: a saved profile's snapshot from profiles:snapshot-configs —
  // or whatever an imported profile file put in its place. Every mod name,
  // relative path and content is checked before anything is written (see
  // whyNotRestored); what does not pass is left out and logged, the rest goes in.
  ipcMain.handle('profiles:restore-configs', (_: IpcMainInvokeEvent, configSnapshot: ConfigSnapshot | null | undefined) => {
    if (!configSnapshot || typeof configSnapshot !== 'object') return false

    const gamePath = configStore.get('gamePath')
    if (!gamePath) throw new Error('Game path not set')

    const ue4ssModsPath = getUe4ssModsPath(gamePath)
    if (!ue4ssModsPath) throw new Error('UE4SS Mods folder not found')

    let written = 0
    let leftOut = 0
    const leaveOut = (what: string, why: string): void => {
      leftOut++
      logger.warn(`Profile restore: ${what} left out — ${why}`)
    }

    for (const [modName, configs] of Object.entries(configSnapshot)) {
      if (typeof modName !== 'string' || !modName) continue
      try {
        assertSafeSegment('modName', modName)
      } catch (err) {
        leaveOut(modName, (err as Error).message)
        continue
      }
      // UE4SS's own mods are never in a snapshot taken here.
      if (BUILTIN_MODS_LOWER.has(modName.toLowerCase())) {
        leaveOut(modName, 'it is one of UE4SS\'s own mods')
        continue
      }
      const modDir = path.join(ue4ssModsPath, modName)
      let isDir = false
      try { isDir = fs.statSync(modDir).isDirectory() } catch { /* not installed here */ }
      if (!isDir || !configs || typeof configs !== 'object') continue

      for (const [relativePath, content] of Object.entries(configs as Record<string, unknown>)) {
        const what = `${modName}/${relativePath}`
        let resolved: string
        try {
          resolved = resolveModConfigPath(ue4ssModsPath, modName, relativePath)
        } catch (err) {
          leaveOut(what, (err as Error).message)
          continue
        }
        const refusal = whyNotRestored(relativePath, content)
        if (refusal) {
          leaveOut(what, refusal)
          continue
        }
        // A folder junction inside the mod folder would carry the write elsewhere.
        if (!isRealPathWithin(modDir, resolved)) {
          leaveOut(what, 'it leads outside the mod folder')
          continue
        }
        // The file it would replace has to be a settings file too: a Lua file
        // named like one that holds code (a helper the mod calls) is part of
        // the mod's program, and values put in its place would break the mod.
        if (/\.lua$/i.test(resolved) && holdsLuaCode(resolved)) {
          leaveOut(what, 'the file it would replace holds code, not settings')
          continue
        }

        // Atomic write: tmp + rename. A crash / power-loss mid-write would
        // otherwise leave a truncated, corrupt config file. The tmp sits next
        // to the target (same dir/volume) so renameSync never hits EXDEV.
        const tmp = `${resolved}.tmp`
        try {
          fs.mkdirSync(path.dirname(resolved), { recursive: true })
          fs.writeFileSync(tmp, content as string, 'utf-8')
          fs.renameSync(tmp, resolved)
          written++
        } catch (err) {
          // One file that can't be written (open elsewhere, read-only) must not
          // keep the rest of the profile from going in.
          try { fs.rmSync(tmp, { force: true }) } catch { /* never written */ }
          leaveOut(what, (err as Error).message)
        }
      }
    }

    invalidateCache()
    if (leftOut > 0) logger.warn(`Profile restore: ${written} settings files written, ${leftOut} left out`)
    return true
  })
}
