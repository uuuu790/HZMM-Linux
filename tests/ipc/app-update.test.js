import { describe, it, expect, beforeEach, vi } from 'vitest'
import { compareVersions } from '../../src/main/services/app-updater'

// ---------------------------------------------------------------------------
// Linux fork: the Windows exe-swap updater (updater.bat and everything around
// it) does not exist here. Linux updates an AppImage in place — download,
// verify, rename over the running file, relaunch — and deb / dev runs open the
// releases page instead (installing a deb needs root). So this file tests the
// version comparison that decides "is there an update?", and the IPC handlers
// of src/main/ipc/app-update.ts the shared renderer drives.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// compareVersions(current, latest) -> boolean
//   Returns true when `latest` is strictly newer than `current`. This is the
//   single decision that determines whether the app reports an available
//   update. It is pure (no I/O), so it can be unit-tested directly.
// ---------------------------------------------------------------------------
describe('compareVersions — update-available decision', () => {
  it('reports an update when latest is a newer patch', () => {
    expect(compareVersions('1.0.0', '1.0.1')).toBe(true)
  })

  it('reports an update when latest is a newer minor', () => {
    expect(compareVersions('1.0.0', '1.1.0')).toBe(true)
  })

  it('reports an update when latest is a newer major', () => {
    expect(compareVersions('1.9.9', '2.0.0')).toBe(true)
  })

  it('reports NO update when versions are identical', () => {
    expect(compareVersions('1.3.7', '1.3.7')).toBe(false)
  })

  it('reports NO update when latest is older (downgrade)', () => {
    expect(compareVersions('2.0.0', '1.9.9')).toBe(false)
    expect(compareVersions('1.0.1', '1.0.0')).toBe(false)
  })

  it('strips a leading "v" on either side before comparing', () => {
    expect(compareVersions('v1.0.0', 'v1.0.1')).toBe(true)
    expect(compareVersions('v1.2.0', '1.2.0')).toBe(false)
    expect(compareVersions('1.2.0', 'v1.2.0')).toBe(false)
  })

  it('compares numerically, not lexically (10 > 9)', () => {
    // A lexical/string compare would wrongly rank "1.0.9" above "1.0.10".
    expect(compareVersions('1.0.9', '1.0.10')).toBe(true)
    expect(compareVersions('1.0.10', '1.0.9')).toBe(false)
  })

  it('treats a missing trailing segment as 0 (1.2 === 1.2.0)', () => {
    expect(compareVersions('1.2', '1.2.0')).toBe(false)
    expect(compareVersions('1.2.0', '1.2')).toBe(false)
    expect(compareVersions('1.2', '1.2.1')).toBe(true)
  })

  it('ignores a pre-release suffix on the latest tag', () => {
    // `1.0.0-beta.1` strips to `1.0.0`, which is not newer than `1.0.0`.
    expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBe(false)
    // A pre-release of a genuinely newer version still counts as newer.
    expect(compareVersions('1.0.0', '1.1.0-rc.2')).toBe(true)
  })

  it('ignores a pre-release suffix on the current version', () => {
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBe(false)
    expect(compareVersions('1.0.0-beta.1', '1.0.1')).toBe(true)
  })

  it('is decisive at the first differing segment (does not over-read)', () => {
    // Major differs in current's favor, so later segments must not flip it.
    expect(compareVersions('2.0.0', '1.99.99')).toBe(false)
    expect(compareVersions('1.99.99', '2.0.0')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// The IPC handlers, with the updater service and Electron faked.
// ---------------------------------------------------------------------------
const STAGED = '/tmp/hzmm-test-update.AppImage'

const svc = vi.hoisted(() => ({
  appImage: true,
  verified: null,
  hash: 'h1',
  install: () => {},
  installCalls: 0,
}))
vi.mock('../../src/main/services/app-updater', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    checkForUpdate: async () => ({ hasUpdate: true, autoInstall: svc.appImage, currentVersion: '2.0.0', latestVersion: '2.1.0', downloadUrl: 'https://github.com/uuuu790/HZMM-Linux/releases/download/v2.1.0/HZMM.AppImage', expectedHash: 'h1' }),
    downloadUpdate: async () => STAGED,
    computeFileHash: async () => svc.hash,
    getVerifiedUpdate: () => svc.verified,
    isAppImageInstall: () => svc.appImage,
    installAppImageUpdate: (p) => { svc.installCalls++; svc.install(p) },
  }
})

const logs = vi.hoisted(() => ({ errors: [] }))
vi.mock('../../src/main/services/logger', () => ({
  default: { info: () => {}, warn: () => {}, error: (m) => logs.errors.push(m) },
}))

const handlers = vi.hoisted(() => new Map())
const opened = vi.hoisted(() => [])
vi.mock('electron', () => ({
  app: { getVersion: () => '2.0.0' },
  ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
  shell: { openExternal: async (url) => { opened.push(url) } },
}))

const { registerAppUpdateIpc } = await import('../../src/main/ipc/app-update')

const win = { isDestroyed: () => false, webContents: { send: () => {} } }
const download = () => handlers.get('app-update:download')({})
const install = () => handlers.get('app-update:install')({})
const failureOf = (p) => p.then(() => null, (e) => e)

beforeEach(() => {
  handlers.clear()
  registerAppUpdateIpc(win)
  svc.appImage = true
  svc.verified = { path: STAGED, hash: 'h1' }
  svc.hash = 'h1'
  svc.install = () => {}
  svc.installCalls = 0
  logs.errors.length = 0
  opened.length = 0
})

describe('app-update:take-install-failure', () => {
  it('always hands over nothing: a failed swap rejects the install while the app is still open', () => {
    expect(handlers.get('app-update:take-install-failure')()).toBeNull()
  })
})

describe('app-update:install', () => {
  it('deb / dev run: opens the releases page and tells the renderer it was manual', async () => {
    svc.appImage = false
    expect(await download()).toEqual({ filePath: null })
    expect(await install()).toEqual({ manual: true, url: 'https://github.com/uuuu790/HZMM-Linux/releases/latest' })
    expect(opened).toEqual(['https://github.com/uuuu790/HZMM-Linux/releases/latest'])
    expect(svc.installCalls).toBe(0)
  })

  it('AppImage: swaps the verified download in place', async () => {
    expect(await download()).toEqual({ filePath: STAGED })
    expect(await install()).toEqual({ manual: false })
    expect(svc.installCalls).toBe(1)
    expect(logs.errors).toEqual([])
  })

  it('a download that changed since it was verified is not installed; the error is logged once', async () => {
    await download()
    svc.hash = 'tampered'
    const err = await failureOf(install())
    expect(err.message).toMatch(/failed re-verification/)
    expect(svc.installCalls).toBe(0)
    expect(logs.errors).toEqual([`Update install failed: ${err.message}`])
  })

  it('an AppImage HZMM cannot overwrite: UPDATE_EXE_NOT_WRITABLE reaches the renderer and the log, and it can be tried again', async () => {
    await download()
    svc.install = () => { throw new Error("UPDATE_EXE_NOT_WRITABLE: Failed to replace AppImage: EACCES: permission denied, open '/opt/HZMM.AppImage.hzmm-new'") }
    const err = await failureOf(install())
    expect(err.message).toMatch(/^UPDATE_EXE_NOT_WRITABLE: Failed to replace AppImage/)
    expect(logs.errors).toEqual([`Update install failed: ${err.message}`])
    // The guard was reset: a second try runs the swap again.
    expect((await failureOf(install())).message).toMatch(/^UPDATE_EXE_NOT_WRITABLE/)
    expect(svc.installCalls).toBe(2)
  })

  it('a second click while a swap runs is turned away, and is not logged as a failure', async () => {
    await download()
    const first = install() // runs up to its hash check, then waits
    const second = await failureOf(install())
    expect(second.message).toBe('Update install already in progress')
    expect(await first).toEqual({ manual: false })
    expect(svc.installCalls).toBe(1)
    expect(logs.errors).toEqual([])
  })
})
