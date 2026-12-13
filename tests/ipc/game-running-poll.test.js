import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'events'

// Each game-running check starts a tasklist process. The main-process poller
// checks every 5 s while the window can be seen; in the tray or minimized it
// skips (unless a vanilla-launch set waits for the game to exit) and checks
// the moment the window comes back.

const state = vi.hoisted(() => ({ running: false, checks: 0, config: {} }))
vi.mock('../../src/main/services/process-detector', () => ({
  isGameRunning: async () => { state.checks++; return state.running },
}))
vi.mock('../../src/main/services/config-store', () => ({
  default: {
    get: (k, d = null) => (Object.hasOwn(state.config, k) ? state.config[k] : d),
    set: (k, v) => { state.config[k] = v },
    getConfigDir: () => '',
  },
}))

const { startGameRunningPolling, shouldPollGameRunning } = await import('../../src/main/ipc/game')

function fakeWindow() {
  const w = new EventEmitter()
  Object.assign(w, {
    visible: true,
    minimized: false,
    sent: [],
    isVisible: () => w.visible,
    isMinimized: () => w.minimized,
    isDestroyed: () => false,
  })
  w.webContents = { send: (channel, value) => w.sent.push([channel, value]) }
  return w
}

let win
beforeEach(() => {
  vi.useFakeTimers()
  state.running = false
  state.checks = 0
  state.config = {}
  win = fakeWindow()
})
afterEach(() => {
  win.emit('closed')
  vi.useRealTimers()
})

describe('shouldPollGameRunning', () => {
  it('only while the window is shown and not minimized, or a vanilla restore waits', () => {
    expect(shouldPollGameRunning({ isVisible: () => true, isMinimized: () => false }, false)).toBe(true)
    expect(shouldPollGameRunning({ isVisible: () => false, isMinimized: () => false }, false)).toBe(false)
    expect(shouldPollGameRunning({ isVisible: () => true, isMinimized: () => true }, false)).toBe(false)
    expect(shouldPollGameRunning({ isVisible: () => false, isMinimized: () => false }, true)).toBe(true)
  })
})

describe('the game-running poller', () => {
  it('checks at start and every 5 s while the window is shown', async () => {
    startGameRunningPolling(win)
    await vi.advanceTimersByTimeAsync(0)
    expect(state.checks).toBe(1)
    expect(win.sent).toEqual([['game:running', false]])
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.checks).toBe(4)
  })

  it('in the tray it stops checking; shown again it checks at once and pushes the change', async () => {
    startGameRunningPolling(win)
    await vi.advanceTimersByTimeAsync(0)
    win.visible = false
    state.running = true // the game started while HZMM sat in the tray
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.checks).toBe(1)

    win.visible = true
    win.emit('show')
    await vi.advanceTimersByTimeAsync(0)
    expect(state.checks).toBe(2)
    // The last known state is re-asserted first, then the fresh answer.
    expect(win.sent).toEqual([['game:running', false], ['game:running', false], ['game:running', true]])
  })

  it('minimized it stops checking; restored it checks at once', async () => {
    startGameRunningPolling(win)
    await vi.advanceTimersByTimeAsync(0)
    win.minimized = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(state.checks).toBe(1)
    win.minimized = false
    win.emit('restore')
    await vi.advanceTimersByTimeAsync(0)
    expect(state.checks).toBe(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(state.checks).toBe(3)
  })

  it('keeps checking in the tray while a vanilla-launch set waits for the game to exit', async () => {
    state.config.vanillaLaunchRestore = { entries: [{ type: 'PAK', filename: 'A_P.pak' }], at: Date.now() }
    startGameRunningPolling(win)
    await vi.advanceTimersByTimeAsync(0)
    win.visible = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(state.checks).toBe(3)
  })
})
