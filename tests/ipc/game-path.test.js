import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// Setting the game folder by hand. "The folder has an exe" used to be enough,
// which nearly any folder passes: with a downloads folder set as the game,
// mods were installed into a HumanitZ tree made inside it (and reported as
// installed) and Launch started whatever exe sat there. A game folder is known
// by the game's content in it.

const store = vi.hoisted(() => ({ data: {}, dir: '' }))
vi.mock('../../src/main/services/config-store', () => ({
  default: {
    get: (k, d = null) => (Object.hasOwn(store.data, k) ? store.data[k] : d),
    set: (k, v) => { store.data[k] = v },
    remove: (k) => { delete store.data[k] },
    getConfigDir: () => store.dir,
  },
}))
vi.mock('../../src/main/services/logger', () => ({
  default: { info: () => {}, warn: () => {}, error: () => {}, getPath: () => '', readRecent: () => [] },
}))
const handlers = vi.hoisted(() => new Map())
vi.mock('electron', () => ({
  ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
  app: { isPackaged: false, getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test' },
  net: {},
  shell: {},
}))

const { registerGameIpc } = await import('../../src/main/ipc/game')
const { getPaksPath, isGameFolder } = await import('../../src/main/services/steam-detector')
const { installMods } = await import('../../src/main/ipc/mods-install')

let root, common, game
const call = (channel, ...args) => handlers.get(channel)(null, ...args)

function put(file, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

beforeEach(() => {
  handlers.clear()
  store.data = {}
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-gamepath-'))
  store.dir = path.join(root, 'config')
  fs.mkdirSync(store.dir, { recursive: true })
  // A Steam library with the game in it, as it is on disk.
  common = path.join(root, 'SteamLibrary', 'steamapps', 'common')
  game = path.join(common, 'HumanitZ')
  put(path.join(game, 'HumanitZ.exe'))
  put(path.join(game, 'HumanitZ', 'Binaries', 'Win64', 'HumanitZ-Win64-Shipping.exe'))
  put(path.join(game, 'HumanitZ', 'Content', 'Paks', 'pakchunk0-WindowsNoEditor.pak'))
  registerGameIpc()
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('game:set-path', () => {
  it('accepts the game folder', () => {
    expect(call('game:set-path', game)).toEqual({ valid: true })
    expect(store.data.gamePath).toBe(game)
  })

  it('refuses a folder that merely has an exe in it', () => {
    const downloads = path.join(root, 'Downloads')
    put(path.join(downloads, 'HZMM Manager.exe'))
    put(path.join(downloads, 'SomeInstaller.exe'))
    expect(call('game:set-path', downloads)).toEqual({ valid: false, reason: 'not-game-folder' })
    expect(store.data.gamePath).toBeUndefined()
    // Nothing was made in it either.
    expect(fs.readdirSync(downloads).sort()).toEqual(['HZMM Manager.exe', 'SomeInstaller.exe'])
  })

  it('refuses another game\'s folder', () => {
    const other = path.join(common, 'OtherGame')
    put(path.join(other, 'OtherGame.exe'))
    put(path.join(other, 'OtherGame', 'Content', 'Paks', 'a.pak'))
    expect(call('game:set-path', other)).toEqual({ valid: false, reason: 'not-game-folder' })
  })

  it('points at the game folder when the one above it was chosen', () => {
    expect(call('game:set-path', common)).toEqual({ valid: false, reason: 'select-subfolder', suggestion: game })
    expect(store.data.gamePath).toBeUndefined()
  })

  it.each([
    ['the inner HumanitZ folder', ['HumanitZ']],
    ['the Paks folder', ['HumanitZ', 'Content', 'Paks']],
    ['Win64', ['HumanitZ', 'Binaries', 'Win64']],
  ])('points at the game folder when %s was chosen', (_what, parts) => {
    expect(call('game:set-path', path.join(game, ...parts))).toEqual({ valid: false, reason: 'select-subfolder', suggestion: game })
  })

  it('still refuses what it always refused', () => {
    expect(call('game:set-path', '')).toEqual({ valid: false, reason: 'path-not-found' })
    expect(call('game:set-path', 42)).toEqual({ valid: false, reason: 'path-not-found' })
    expect(call('game:set-path', path.join(root, 'nope'))).toEqual({ valid: false, reason: 'path-not-found' })
    expect(call('game:set-path', '\\\\server\\share\\HumanitZ')).toEqual({ valid: false, reason: 'not-game-folder' })
  })
})

describe('a folder that is not the game gets nothing installed into it', () => {
  it('isGameFolder goes by the game\'s content folder', () => {
    expect(isGameFolder(game)).toBe(true)
    expect(isGameFolder(common)).toBe(false)
    expect(isGameFolder(path.join(game, 'HumanitZ'))).toBe(false)
    expect(isGameFolder(path.join(root, 'nope'))).toBe(false)
    // A file named like the folder is not it.
    const fake = path.join(root, 'fake')
    put(path.join(fake, 'HumanitZ', 'Content'))
    expect(isGameFolder(fake)).toBe(false)
  })

  it('getPaksPath makes ~mods\' parent only inside a game folder', () => {
    // A game folder whose Paks folder is missing: made, as before.
    const bare = path.join(root, 'bare')
    fs.mkdirSync(path.join(bare, 'HumanitZ', 'Content'), { recursive: true })
    expect(getPaksPath(bare)).toBe(path.join(bare, 'HumanitZ', 'Content', 'Paks'))

    const downloads = path.join(root, 'Downloads')
    put(path.join(downloads, 'Tool.exe'))
    expect(getPaksPath(downloads)).toBeNull()
    expect(fs.readdirSync(downloads)).toEqual(['Tool.exe'])
  })

  it('an install with a wrong folder stored from before fails and says so', async () => {
    const downloads = path.join(root, 'Downloads')
    put(path.join(downloads, 'Tool.exe'))
    const pak = path.join(root, 'Cool_P.pak')
    put(pak, 'PAK')
    store.data.gamePath = downloads

    await expect(installMods([pak], null)).rejects.toThrow('GAME_FOLDER_INVALID')
    expect(fs.readdirSync(downloads)).toEqual(['Tool.exe'])
  })
})
