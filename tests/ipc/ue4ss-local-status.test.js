import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// ue4ss:local-status answers from the disk alone, so the window's start-up
// no longer waits on GitHub: on a network that dropped the request instead of
// refusing it, the splash stayed up for the request's whole 10 s timeout.
// ue4ss:status keeps adding the comparison with the latest release.

const store = vi.hoisted(() => ({ data: {} }))
vi.mock('../../src/main/services/config-store', () => ({
  default: {
    get: (k, d = null) => (Object.hasOwn(store.data, k) ? store.data[k] : d),
    set: (k, v) => { store.data[k] = v },
    getConfigDir: () => os.tmpdir(),
  },
}))
const handlers = vi.hoisted(() => ({}))
vi.mock('electron', () => ({
  ipcMain: { handle: (channel, fn) => { handlers[channel] = fn } },
  dialog: {},
  app: { isPackaged: false, getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test' },
  net: {},
  shell: {},
}))
const github = vi.hoisted(() => ({ calls: 0, answer: null }))
vi.mock('../../src/main/services/github-release', () => ({
  getLatestRelease: () => { github.calls++; return github.answer },
  downloadRelease: async () => { throw new Error('not in this test') },
}))
vi.mock('../../src/main/services/logger', () => ({ default: { info: () => {}, warn: () => {}, error: () => {} } }))

const { registerUe4ssIpc } = await import('../../src/main/ipc/ue4ss')
registerUe4ssIpc(null)

let game
function write(rel, content = 'x') {
  const full = path.join(game, ...rel.split('/'))
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}

beforeEach(() => {
  game = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-ue4ss-local-'))
  store.data = { gamePath: game, ue4ssVersion: 'experimental-latest', ue4ssPublishedAt: '2026-10-01T00:00:00Z' }
  github.calls = 0
  github.answer = new Promise(() => {}) // GitHub never answers
})
afterEach(() => { fs.rmSync(game, { recursive: true, force: true }) })

function installUe4ss({ shared = true } = {}) {
  write('HumanitZ/Binaries/Win64/dwmapi.dll')
  write('HumanitZ/Binaries/Win64/ue4ss/UE4SS.dll')
  if (shared) write('HumanitZ/Binaries/Win64/ue4ss/Mods/shared/UEHelpers/UEHelpers.lua')
  else fs.mkdirSync(path.join(game, 'HumanitZ/Binaries/Win64/ue4ss/Mods'), { recursive: true })
}

describe('ue4ss:local-status', () => {
  it('answers at once from the disk while GitHub never answers', async () => {
    installUe4ss()
    const status = await handlers['ue4ss:local-status']()
    expect(status).toEqual({ status: 'installed', version: 'experimental-latest', publishedAt: '2026-10-01T00:00:00Z', structure: 'experimental' })
    expect(github.calls).toBe(0)
  })

  it('reports a missing UE4SS and a broken one as ue4ss:status would', async () => {
    fs.mkdirSync(path.join(game, 'HumanitZ/Binaries/Win64'), { recursive: true })
    expect((await handlers['ue4ss:local-status']()).status).toBe('uninstalled')
    installUe4ss({ shared: false })
    expect(await handlers['ue4ss:local-status']()).toMatchObject({ status: 'repair', missing: 'shared' })
    expect(github.calls).toBe(0)
  })
})

describe('ue4ss:status still compares with the latest release', () => {
  it('asks GitHub and says "update" when a newer build is out', async () => {
    installUe4ss()
    github.answer = Promise.resolve({ version: 'experimental-latest', publishedAt: '2026-11-20T00:00:00Z' })
    const status = await handlers['ue4ss:status']()
    expect(github.calls).toBe(1)
    expect(status).toMatchObject({ status: 'update', latestVersion: 'experimental-latest' })
  })

  it('falls back to the disk when GitHub fails', async () => {
    installUe4ss()
    github.answer = Promise.reject(new Error('GitHub API request timed out'))
    const status = await handlers['ue4ss:status']()
    expect(status).toEqual(await handlers['ue4ss:local-status']())
  })
})
