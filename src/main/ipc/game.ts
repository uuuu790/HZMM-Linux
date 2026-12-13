import { ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import fs from 'fs'
import path from 'path'
import { detectGamePath, isGameFolder, getPaksPath, getAllPaksPaths, getUe4ssModsPath, getGameVersion, getGameVersionCached, HUMANITZ_APP_ID } from '../services/steam-detector'
import configStore from '../services/config-store'
import { isGameRunning } from '../services/process-detector'
import { assertSafeSegment } from '../services/path-safety'
import { serializeModWrite } from './mods-install'
import { scanMods, invalidateCache } from './mods-scan'
import { syncUe4ssModRegistry, readUe4ssEnabledNames, isUe4ssModEnabled, setUe4ssModEnabled } from './mods-registry'
import logger from '../services/logger'
import type { PakLocations } from './mods-order'
import type { ScannedMod, VanillaEntry } from './types'

// Shared launch core for game:launch and game:launch-vanilla. Always through
// Steam's URL protocol so Steam orchestrates Proton — no direct-exe fallback
// on Linux (a Windows .exe can't be bare-spawned without a Wine wrapper).
async function launchGame(): Promise<boolean> {
  await shell.openExternal(`steam://rungameid/${HUMANITZ_APP_ID}`)
  logger.info('Game launch dispatched via Steam')
  return true
}

// --- Vanilla launch: disable everything, play clean, restore on exit ---

const VANILLA_RESTORE_KEY = 'vanillaLaunchRestore'
// While the game is NOT running, a pending restore is only applied after this
// grace period — a slow Steam bootstrap must not get its mods handed back
// mid-startup. The true→false exit transition restores immediately.
const VANILLA_RESTORE_GRACE_MS = 2 * 60 * 1000

// Disable every enabled mod directly on disk. No hybrid cascade needed — the
// scan list contains both halves of a pair, each disabled on its own. Injected
// paths keep both helpers unit-testable; per-mod failures are logged and
// skipped so one locked file can't abort the vanilla launch.
export function disableModsOnDisk({ paksPaths, ue4ssModsPath }: PakLocations, mods: ScannedMod[] | null | undefined): VanillaEntry[] {
  const disabled: VanillaEntry[] = []
  // Read once, before any of it is rewritten below: each mod's own entry is
  // all a switch-off changes.
  const registryEnabled = ue4ssModsPath ? readUe4ssEnabledNames(ue4ssModsPath) : new Set<string>()
  for (const mod of Array.isArray(mods) ? mods : []) {
    if (!mod || !mod.enabled || !mod.filename) continue
    try { assertSafeSegment('filename', mod.filename) } catch { continue }
    try {
      if (mod.type === 'PAK') {
        for (const pp of paksPaths || []) {
          const from = path.join(pp, mod.filename)
          if (!fs.existsSync(from)) continue
          fs.renameSync(from, `${from}.disabled`)
          disabled.push({ type: 'PAK', filename: mod.filename })
          break
        }
      } else if (mod.type === 'UE4SS' && ue4ssModsPath) {
        // A mod is on by its marker or by the registry alone (one installed
        // by hand): either way it has to be off for a vanilla launch. Whether
        // it had a marker is kept, so the restore puts back exactly that.
        const hadMarker = fs.existsSync(path.join(ue4ssModsPath, mod.filename, 'enabled.txt'))
        if (!hadMarker && !registryEnabled.has(mod.filename)) continue
        setUe4ssModEnabled(ue4ssModsPath, mod.filename, false)
        disabled.push(hadMarker ? { type: 'UE4SS', filename: mod.filename } : { type: 'UE4SS', filename: mod.filename, marker: false })
      }
    } catch (err) {
      logger.warn(`Vanilla launch: could not disable ${mod.filename}: ${(err as Error).message}`)
    }
  }
  return disabled
}

// `entries` is read back from the settings store, so each one is re-checked.
export function restoreModsOnDisk({ paksPaths, ue4ssModsPath }: PakLocations, entries: Array<Partial<VanillaEntry> | null> | null | undefined): number {
  let restored = 0
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.filename) continue
    try { assertSafeSegment('filename', entry.filename) } catch { continue }
    try {
      if (entry.type === 'PAK') {
        for (const pp of paksPaths || []) {
          const from = path.join(pp, `${entry.filename}.disabled`)
          if (!fs.existsSync(from)) continue
          fs.renameSync(from, path.join(pp, entry.filename))
          restored++
          break
        }
      } else if (entry.type === 'UE4SS' && ue4ssModsPath) {
        const modDir = path.join(ue4ssModsPath, entry.filename)
        if (!fs.existsSync(modDir)) continue
        // A mod that was on through the registry alone goes back on there,
        // without a marker it never had.
        if (entry.marker === false) syncUe4ssModRegistry(ue4ssModsPath, entry.filename, true)
        // The registry could not be written (read-only, open elsewhere): the
        // marker brings the mod back on all the same.
        if (entry.marker !== false || !isUe4ssModEnabled(ue4ssModsPath, entry.filename)) setUe4ssModEnabled(ue4ssModsPath, entry.filename, true)
        restored++
      }
    } catch (err) {
      logger.warn(`Vanilla restore: could not re-enable ${entry.filename}: ${(err as Error).message}`)
    }
  }
  return restored
}

// Re-enable a pending vanilla-launch set. Called from the running poller:
// immediately on the exit transition (force), and after the grace period
// otherwise (failed launch / app restarted while the set was pending).
let vanillaRestoreInFlight = false
function maybeRestoreVanilla(mainWindow: BrowserWindow, { force = false }: { force?: boolean } = {}): void {
  if (vanillaRestoreInFlight) return
  const pending = configStore.get(VANILLA_RESTORE_KEY, null)
  if (!pending || !Array.isArray(pending.entries) || pending.entries.length === 0) return
  if (!force && Date.now() - (pending.at || 0) < VANILLA_RESTORE_GRACE_MS) return
  const gamePath = configStore.get('gamePath')
  if (!gamePath) return
  vanillaRestoreInFlight = true
  serializeModWrite(() => {
    const modPaths = { paksPaths: getAllPaksPaths(gamePath), ue4ssModsPath: getUe4ssModsPath(gamePath) }
    const restored = restoreModsOnDisk(modPaths, pending.entries)
    configStore.set(VANILLA_RESTORE_KEY, null)
    invalidateCache()
    logger.info(`Vanilla launch: restored ${restored} mods`)
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('game:vanilla-restored', { restored })
      mainWindow.webContents.send('mods:updated')
    }
  }).catch((err) => {
    logger.warn(`Vanilla restore failed: ${(err as Error).message}`)
  }).finally(() => {
    vanillaRestoreInFlight = false
  })
}

function registerGameIpc(): void {
  ipcMain.handle('game:detect-path', () => {
    // Check cache first
    const cached = configStore.get('gamePath')
    if (cached) {
      if (fs.existsSync(cached)) return cached
    }

    const detected = detectGamePath()
    if (detected) {
      configStore.set('gamePath', detected)
      logger.info(`Game path detected: ${detected}`)
    }
    return detected
  })

  ipcMain.handle('game:get-path', () => {
    return configStore.get('gamePath', null)
  })

  ipcMain.handle('game:set-path', (_: IpcMainInvokeEvent, gamePath: unknown) => {
    if (typeof gamePath !== 'string' || !gamePath) return { valid: false, reason: 'path-not-found' }
    // Reject UNC / network paths (\\host\share or //host/share). gamePath is the
    // trust anchor for every extraction target and is the exe that game:launch
    // spawns — a remote share here means launching an attacker-hosted binary.
    // Require a local path.
    if (/^[\\/]{2}/.test(gamePath)) return { valid: false, reason: 'not-game-folder' }
    if (!fs.existsSync(gamePath)) return { valid: false, reason: 'path-not-found' }

    // The game's folder is known by the game's content in it (isGameFolder).
    // "It has an exe" used to be enough, which nearly any folder passes: with
    // a downloads folder set as the game, mods were installed into it (and
    // reported as installed) and Launch started whatever exe sat there.
    if (!isGameFolder(gamePath)) {
      // One level off is a common slip — the folder above the game
      // (steamapps/common) or one inside it (the inner HumanitZ folder, Paks,
      // ~mods): point the window at the game folder itself, which it then sets.
      const sub = path.join(gamePath, 'HumanitZ')
      if (isGameFolder(sub)) return { valid: false, reason: 'select-subfolder', suggestion: sub }
      let above = path.dirname(path.resolve(gamePath))
      for (let i = 0; i < 6; i++) {
        if (isGameFolder(above)) return { valid: false, reason: 'select-subfolder', suggestion: above }
        const next = path.dirname(above)
        if (next === above) break
        above = next
      }
      return { valid: false, reason: 'not-game-folder' }
    }

    configStore.set('gamePath', gamePath)
    logger.info(`Game path set manually: ${gamePath}`)
    return { valid: true }
  })

  ipcMain.handle('game:get-paks-path', () => {
    const gamePath = configStore.get('gamePath')
    if (!gamePath) return null
    return getPaksPath(gamePath)
  })

  ipcMain.handle('game:get-version-cached', () => {
    return getGameVersionCached()
  })

  ipcMain.handle('game:get-version', () => {
    const gamePath = configStore.get('gamePath')
    if (!gamePath) return null
    return getGameVersion(gamePath)
  })

  ipcMain.handle('game:launch', async () => {
    // Always launch through Steam's URL protocol so Steam orchestrates Proton —
    // applies the user's per-game launch options (WINEDLLOVERRIDES etc.), wires
    // up the Wine prefix, and enables the Steam overlay. HumanitZ ships no
    // steam_appid.txt, so bypassing Steam leaves the Steam API uninitialised →
    // multiplayer host bind failure (Could not bind local address). Unlike the
    // Windows manager there is no direct-exe fallback: a Windows .exe can't be
    // bare-spawned on Linux without a Wine wrapper, and a non-Steam copy has no
    // Proton prefix to run through. Tradeoff: requires Steam installed + signed in.
    try {
      return await launchGame()
    } catch (err) {
      logger.error('Game launch failed: ' + (err as Error).message)
      throw err
    }
  })

  // Vanilla launch: disable every enabled mod, persist the restore list, then
  // launch. The restore fires from the game-running poller (exit transition or
  // grace-expired crash recovery) — see maybeRestoreVanilla above.
  ipcMain.handle('game:launch-vanilla', async () => {
    const gamePath = configStore.get('gamePath')
    if (!gamePath) throw new Error('Game path not set')
    const modPaths = { paksPaths: getAllPaksPaths(gamePath), ue4ssModsPath: getUe4ssModsPath(gamePath) }
    const disabled = await serializeModWrite(() => {
      const entries = disableModsOnDisk(modPaths, scanMods())
      if (entries.length > 0) {
        configStore.set(VANILLA_RESTORE_KEY, { entries, at: Date.now() })
      }
      invalidateCache()
      return entries
    })
    await launchGame()
    return { ok: true, disabledCount: disabled.length }
  })

  ipcMain.handle('game:is-running', () => isGameRunning())
}

// Game-running detection lives in the main process. Node timers are NOT subject
// to the renderer's background throttling, which on Windows is unreliable while
// the window is hidden/minimized (electron#31016) — so renderer-side polling
// could miss the game exiting while HZMM sat in the tray and show a stale
// "running" state on reopen. We poll here, push only on change, and re-assert
// the current state on window 'show' so reopening from the tray is never stale.
//
// This is WINDOW-SCOPED and must be (re)started on every createWindow() — NOT
// folded into the one-time registerGameIpc() above — otherwise a window rebuilt
// from the tray gets a dead interval bound to the first (destroyed) window and
// game-running detection silently stops. Any prior interval is torn down first.
//
// Each check starts a pgrep process, so the timer only checks while someone
// can see the answer: the window shown and not minimized. In the tray or on the
// taskbar it skips — unless a vanilla-launch set waits for the game to exit —
// and checks again the moment the window comes back.
let runningTimer: ReturnType<typeof setInterval> | null = null
let lastRunning: boolean | null = null

export function shouldPollGameRunning(window: Pick<BrowserWindow, 'isVisible' | 'isMinimized'>, vanillaRestorePending: boolean): boolean {
  return vanillaRestorePending || (window.isVisible() && !window.isMinimized())
}

function vanillaRestorePending(): boolean {
  const pending = configStore.get(VANILLA_RESTORE_KEY, null)
  return !!pending && Array.isArray(pending.entries) && pending.entries.length > 0
}

function startGameRunningPolling(mainWindow: BrowserWindow): void {
  if (runningTimer) { clearInterval(runningTimer); runningTimer = null }
  lastRunning = null
  const pushRunning = async () => {
    if (mainWindow.isDestroyed()) return
    let running: boolean
    try { running = await isGameRunning() } catch { return }
    // isGameRunning() shells out to `tasklist` (tens–hundreds ms); the window
    // may have been closed during that await. Re-check before sending or
    // webContents.send throws "Object has been destroyed" as an unhandled
    // rejection (this runs from setInterval, not an awaited caller).
    if (mainWindow.isDestroyed()) return
    // Vanilla-launch restore: immediately on the true→false exit transition,
    // otherwise (steady idle / app start with a stale pending set) only after
    // the grace period. Checked BEFORE the no-change early return so the
    // steady-false state keeps retrying until the grace elapses.
    if (running === false) {
      maybeRestoreVanilla(mainWindow, { force: lastRunning === true })
    }
    if (running === lastRunning) return
    lastRunning = running
    mainWindow.webContents.send('game:running', running)
  }
  runningTimer = setInterval(() => {
    if (mainWindow.isDestroyed()) return
    if (shouldPollGameRunning(mainWindow, vanillaRestorePending())) pushRunning()
  }, 5000)
  pushRunning()
  mainWindow.on('show', () => {
    if (!mainWindow.isDestroyed() && lastRunning !== null) {
      mainWindow.webContents.send('game:running', lastRunning)
    }
    // The timer skipped while the window was away: check now, not in 5 s.
    pushRunning()
  })
  mainWindow.on('restore', () => { pushRunning() })
  mainWindow.on('closed', () => {
    if (runningTimer) { clearInterval(runningTimer); runningTimer = null }
  })
}

export { registerGameIpc, startGameRunningPolling }
