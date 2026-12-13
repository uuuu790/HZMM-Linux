import { describe, it, expect, beforeEach, vi } from 'vitest'

// A Nexus "Mod Manager Download" link clicked while HumanitZ ran went straight
// to the install; replacing the installed mod's pak then failed with EBUSY —
// the game keeps it open (report W5F5-T1DD, 2026-11-29). The link now asks
// first, like every other mod action: main → renderer (the confirm dialog) →
// main through nxm:answer-game-running.

const state = vi.hoisted(() => ({ running: false, handlers: new Map(), sent: [], installs: 0, config: {} }))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '',
    setAsDefaultProtocolClient: () => true,
    removeAsDefaultProtocolClient: () => true,
    isDefaultProtocolClient: () => true,
  },
  ipcMain: { handle: (channel, fn) => state.handlers.set(channel, fn) },
  net: {},
}))
vi.mock('../../src/main/services/config-store', () => ({
  default: {
    get: (k, d = null) => (Object.hasOwn(state.config, k) ? state.config[k] : d),
    set: (k, v) => { state.config[k] = v },
    getConfigDir: () => '',
  },
}))
vi.mock('../../src/main/services/process-detector', () => ({ isGameRunning: async () => state.running }))
vi.mock('../../src/main/ipc/mods-download', () => ({
  resolveNexusDownloadUrl: async () => ({ url: 'https://example.invalid/mod.zip' }),
  downloadAndInstallResolvedFile: async () => { state.installs++; return [] },
}))
vi.mock('../../src/main/ipc/nexus-install-tracker', () => ({ recordInstall: () => {}, flattenLandedMods: () => [] }))
vi.mock('../../src/main/ipc/mods-update-flow', () => ({
  runUpdateWithStateRestore: async (_modId, _fileId, install) => ({ result: await install(), wasUpdate: false }),
}))

const { handleNxmUrl, initNxmHandler, registerNxmIpc } = await import('../../src/main/ipc/nxm')
registerNxmIpc()

const win = {
  shown: 0,
  isDestroyed: () => false,
  isMinimized: () => false,
  isVisible: () => false, // in the tray
  restore() {},
  show() { this.shown++ },
  focus() {},
  webContents: { send: (channel, payload) => state.sent.push([channel, payload]) },
}
initNxmHandler(win)

const LINK = 'nxm://humanitz/mods/62/files/368?key=abc&expires=1999999999'
const channels = () => state.sent.map(([channel]) => channel)
const question = () => state.sent.find(([channel]) => channel === 'nxm:confirm-game-running')?.[1]
const answer = (requestId, proceed) => state.handlers.get('nxm:answer-game-running')(null, requestId, proceed)
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  state.running = false
  state.sent.length = 0
  state.installs = 0
  state.config = { nxmHandlerEnabled: true, nexusApiKey: 'test-key' }
  win.shown = 0
})

describe('a Nexus link while the game runs', () => {
  it('installs without asking when the game is not running', async () => {
    await handleNxmUrl(LINK)
    expect(channels()).toEqual(['nxm:install-started', 'nxm:install-done'])
    expect(state.installs).toBe(1)
  })

  it('asks first — bringing HZMM out of the tray — and installs nothing when the player cancels', async () => {
    state.running = true
    const pending = handleNxmUrl(LINK)
    await settle()
    // Names the mod and the file: two files of one mod page are two questions.
    expect(question()).toMatchObject({ modId: 62, fileId: 368 })
    expect(win.shown).toBe(1)
    expect(state.installs).toBe(0)

    expect(await answer(question().requestId, false)).toBe(true)
    await pending
    expect(channels()).toEqual(['nxm:confirm-game-running'])
    expect(state.installs).toBe(0)
  })

  it('installs after the player confirms', async () => {
    state.running = true
    const pending = handleNxmUrl(LINK)
    await settle()
    await answer(question().requestId, true)
    await pending
    expect(channels()).toEqual(['nxm:confirm-game-running', 'nxm:install-started', 'nxm:install-done'])
    expect(state.installs).toBe(1)
  })

  it('the same link clicked again shows its question again, and still installs once', async () => {
    state.running = true
    const pending = handleNxmUrl(LINK)
    await settle()
    const first = question()
    await handleNxmUrl(LINK)
    const asked = state.sent.filter(([channel]) => channel === 'nxm:confirm-game-running').map(([, payload]) => payload)
    expect(asked).toEqual([first, first])
    expect(win.shown).toBe(2)

    await answer(first.requestId, true)
    await pending
    expect(state.installs).toBe(1)
  })

  it('hands the open questions to a renderer that (re)loaded after they were sent', async () => {
    const pendingQuestions = () => state.handlers.get('nxm:pending-game-running')()
    state.running = true
    const pending = handleNxmUrl(LINK)
    await settle()
    expect(await pendingQuestions()).toEqual([{ requestId: question().requestId, modId: 62, fileId: 368 }])

    await answer(question().requestId, false)
    await pending
    expect(await pendingQuestions()).toEqual([])
  })

  it('gives up after 10 minutes without an answer', async () => {
    vi.useFakeTimers()
    try {
      state.running = true
      const pending = handleNxmUrl(LINK)
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      await pending
      expect(channels()).toEqual(['nxm:confirm-game-running'])
      expect(state.installs).toBe(0)
      // A late answer finds nothing to settle.
      expect(await answer(question().requestId, true)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects answers that match no open question', async () => {
    expect(await answer('not-a-request', true)).toBe(false)
    expect(await answer(42, true)).toBe(false)
  })
})

describe('a Nexus link with no API key set', () => {
  // Report 6WPP-HMEA (2026-12-04). The window turns this code into "set your
  // Nexus API key first", with a button to the key in Settings.
  it('tells the window the key is missing, and installs nothing', async () => {
    delete state.config.nexusApiKey
    await handleNxmUrl(LINK)
    expect(state.sent).toEqual([['nxm:install-failed', { modId: 62, error: 'NEXUS_API_KEY_REQUIRED' }]])
    expect(state.installs).toBe(0)
  })
})
