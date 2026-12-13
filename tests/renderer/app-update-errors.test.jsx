// @vitest-environment happy-dom
// HZMM's own update going wrong, as the player sees it: the Settings card
// reads the two update codes as plain sentences (and nothing else), offers the
// manual download, and the report keeps the raw error; an old version started
// again by updater.bat says so once, in a toast that waits to be closed (the
// renderer is shared with Windows; on Linux app-update:take-install-failure
// always answers null, since a failed AppImage swap rejects the install itself).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import SettingsTab from '../../src/renderer/src/components/tabs/SettingsTab.jsx'
import ToastContainer from '../../src/renderer/src/components/common/ToastContainer.jsx'
import { useToast } from '../../src/renderer/src/hooks/useToast.js'
import { useUpdateFailureNotice } from '../../src/renderer/src/hooks/useUpdateHandlers.js'
import { friendlyErrorText, friendlyUpdateErrorText } from '../../src/renderer/src/utils/error-toast.js'
import { setReportOpener } from '../../src/renderer/src/utils/report-bridge.js'
import { UI_TEXT } from '../../src/renderer/src/constants/i18n/index.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = UI_TEXT['zh-TW']

const RELEASES_URL = 'https://github.com/uuuu790/HZMM-Linux/releases/latest'
// What the Settings card gets from a rejected app-update:install (Electron wraps the handler's error).
const RAW_NOT_WRITABLE = "Error invoking remote method 'app-update:install': Error: UPDATE_EXE_NOT_WRITABLE: Failed to replace AppImage: EACCES: permission denied, open '/opt/HZMM/HZMM Manager.AppImage.hzmm-new'"
// What app-update:take-install-failure hands over after updater.bat gave up.
const RAW_COPY_FAILED = 'UPDATE_COPY_FAILED: updater.bat could not replace the program file, so the previous version was started again'

const mounted = []
async function mount(node) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => root.render(node))
  mounted.push({ root, el })
  return { el, rerender: (next) => act(async () => root.render(next)) }
}

let opened
beforeEach(() => {
  opened = []
  setReportOpener((req) => opened.push(req))
})

afterEach(() => {
  for (const { root, el } of mounted.splice(0)) {
    act(() => root.unmount())
    el.remove()
  }
  setReportOpener(null)
  delete window.api
  vi.useRealTimers()
})

const buttonByText = (el, text) => [...el.querySelectorAll('button')].find(b => b.textContent.trim() === text)
const click = async (node) => { await act(async () => { node.click() }) }

describe('the update error texts', () => {
  it('each update code reads as its own sentence', () => {
    expect(friendlyErrorText(t, RAW_NOT_WRITABLE)).toBe(t.errorUpdateNotWritable)
    expect(friendlyErrorText(t, RAW_COPY_FAILED)).toBe(t.errorUpdateCopyFailed)
    expect(friendlyUpdateErrorText(t, RAW_NOT_WRITABLE)).toBe(t.errorUpdateNotWritable)
    expect(friendlyUpdateErrorText(t, new Error(RAW_COPY_FAILED))).toBe(t.errorUpdateCopyFailed)
  })

  it('an update code wins over an EBUSY in the same message', () => {
    const raw = 'UPDATE_EXE_NOT_WRITABLE: Cannot write to current executable: EBUSY: resource busy or locked, access \'C:\\x\\HZMM.exe\''
    expect(friendlyErrorText(t, raw)).toBe(t.errorUpdateNotWritable)
    expect(friendlyUpdateErrorText(t, raw)).toBe(t.errorUpdateNotWritable)
  })

  it('the update-only reading leaves every other error as it is', () => {
    const busy = "EBUSY: resource busy or locked, open 'C:\\Users\\p\\AppData\\Roaming\\hzmm-manager\\hzmm-update.exe'"
    expect(friendlyUpdateErrorText(t, busy)).toBe(busy)
    expect(friendlyErrorText(t, busy)).toBe(t.errorFileInUse)
    expect(friendlyUpdateErrorText(t, 'ARCHIVE_ONLY_UE4SS')).toBe('ARCHIVE_ONLY_UE4SS')
    expect(friendlyUpdateErrorText(t, 'Update file not found. Please download first.')).toBe('Update file not found. Please download first.')
  })

  it('every language has its own text for the four new keys', () => {
    for (const [lang, text] of Object.entries(UI_TEXT)) {
      for (const key of ['errorUpdateNotWritable', 'errorUpdateCopyFailed', 'appUpdateFailed', 'updateDownloadManual']) {
        expect(typeof text[key], `${lang}.${key}`).toBe('string')
        expect(text[key].trim(), `${lang}.${key}`).not.toBe('')
      }
    }
  })
})

describe('the update card in Settings', () => {
  const renderSettings = (props) => mount(
    <SettingsTab
      t={t} lang="zh-TW" isDark={false} themeId="ember"
      toggleDark={() => {}} changeTheme={() => {}}
      gamePath="" detecting={false}
      handleDetectPath={() => {}} handleBrowsePath={() => {}}
      handleConflictScan={() => {}} handleOpenLogs={() => {}}
      handleReportProblem={() => {}}
      appVersion="2.0.0" updateState="ready"
      updateInfo={{ latestVersion: 'v2.1.0', changelog: '', autoInstall: true }} updateProgress={100}
      handleCheckUpdate={() => {}} handleDownloadUpdate={() => {}} handleInstallUpdate={() => {}}
      backups={[]} backupLoading={false}
      handleBackup={() => {}} handleListBackups={() => {}}
      handleRestoreBackup={() => {}} handleDeleteBackup={() => {}}
      nexusApiKey="" handleSetNexusApiKey={() => {}}
      nxmEnabled={false} handleSetNxmEnabled={() => {}}
      minimizeToTray={true} handleSetMinimizeToTray={() => {}}
      autoStart={false} handleSetAutoStart={() => {}}
      skipInstallPreview={false} handleSetSkipInstallPreview={() => {}}
      uiZoom={1} handleSetUiZoom={() => {}}
      {...props}
    />,
  )

  beforeEach(() => {
    window.api = { system: { openExternal: vi.fn(async () => {}), openPath: vi.fn() } }
  })

  it('a not-writable exe: the plain sentence, no code; the report sends the raw error', async () => {
    const { el } = await renderSettings({ updateError: RAW_NOT_WRITABLE })
    expect(el.textContent).toContain(t.errorUpdateNotWritable)
    expect(el.textContent).not.toContain('UPDATE_EXE_NOT_WRITABLE')
    expect(el.textContent).not.toContain('EACCES')
    await click(buttonByText(el, t.reportThisProblem))
    expect(opened).toEqual([{ source: 'error-toast', context: RAW_NOT_WRITABLE }])
  })

  it('"Download manually" opens the latest release page, and sits above "Report this problem"', async () => {
    const { el } = await renderSettings({ updateError: RAW_NOT_WRITABLE })
    const manual = buttonByText(el, t.updateDownloadManual)
    const report = buttonByText(el, t.reportThisProblem)
    expect(manual).toBeTruthy()
    expect(manual.compareDocumentPosition(report) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(manual.className).toBe(report.className)
    await click(manual)
    expect(window.api.system.openExternal).toHaveBeenCalledTimes(1)
    expect(window.api.system.openExternal).toHaveBeenCalledWith(RELEASES_URL)
    expect(opened).toEqual([])
  })

  it('any other update error stays as it is (an EBUSY here is not a mod file in use)', async () => {
    const busy = "Error invoking remote method 'app-update:install': Error: EBUSY: resource busy or locked, open 'C:\\x\\hzmm-update.exe'"
    const { el } = await renderSettings({ updateError: busy })
    expect(el.textContent).toContain(busy)
    expect(el.textContent).not.toContain(t.errorFileInUse)
    expect(buttonByText(el, t.updateDownloadManual)).toBeTruthy()
  })

  it('no error: neither link', async () => {
    const { el } = await renderSettings({ updateError: null })
    expect(buttonByText(el, t.installUpdate)).toBeTruthy()
    expect(buttonByText(el, t.updateDownloadManual)).toBeUndefined()
    expect(buttonByText(el, t.reportThisProblem)).toBeUndefined()
  })
})

describe('startup after updater.bat gave up', () => {
  let toastCalls
  function Harness({ ready, text = t }) {
    const { toasts, addToast, dismissToast } = useToast()
    const recordingAddToast = (...a) => { toastCalls.push(a); addToast(...a) }
    useUpdateFailureNotice({ ready, addToast: recordingAddToast, t: text })
    return <ToastContainer toasts={toasts} onDismiss={dismissToast} />
  }

  beforeEach(() => {
    toastCalls = []
  })

  const settle = () => act(async () => { await Promise.resolve() })

  it('once the interface is up: an error toast that stays, plain text, reporting the raw message', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const takeInstallFailure = vi.fn()
      .mockResolvedValueOnce(RAW_COPY_FAILED)
      .mockResolvedValue(null)
    window.api = { appUpdate: { takeInstallFailure } }

    const { el, rerender } = await mount(<Harness ready={false} />)
    await settle()
    expect(takeInstallFailure).not.toHaveBeenCalled()
    expect(el.textContent).toBe('')

    await rerender(<Harness ready={true} />)
    await settle()
    expect(takeInstallFailure).toHaveBeenCalledTimes(1)
    expect(toastCalls).toHaveLength(1)
    const [message, type, options] = toastCalls[0]
    expect(message).toBe(`${t.appUpdateFailed}: ${t.errorUpdateCopyFailed}`)
    expect(type).toBe('error')
    expect(options.duration).toBe(0)
    expect(el.textContent).toContain(`${t.appUpdateFailed}: ${t.errorUpdateCopyFailed}`)
    expect(el.textContent).not.toContain('UPDATE_COPY_FAILED')

    // Still there long after any timed toast would have gone
    await act(async () => { vi.advanceTimersByTime(10 * 60 * 1000) })
    expect(el.textContent).toContain(t.errorUpdateCopyFailed)

    // Shown once: a later render (another language) does not ask again
    await rerender(<Harness ready={true} text={UI_TEXT.en} />)
    await settle()
    expect(takeInstallFailure).toHaveBeenCalledTimes(1)
    expect(toastCalls).toHaveLength(1)

    // The report carries the raw message, code included
    await click(buttonByText(el, t.reportThisProblem))
    expect(opened).toHaveLength(1)
    expect(opened[0].source).toBe('error-toast')
    expect(opened[0].context).toContain(RAW_COPY_FAILED)
    expect(el.textContent).not.toContain(t.errorUpdateCopyFailed)
  })

  it('nothing to tell: no toast', async () => {
    const takeInstallFailure = vi.fn().mockResolvedValue(null)
    window.api = { appUpdate: { takeInstallFailure } }
    const { el } = await mount(<Harness ready={true} />)
    await settle()
    expect(takeInstallFailure).toHaveBeenCalledTimes(1)
    expect(toastCalls).toEqual([])
    expect(el.textContent).toBe('')
  })

  it('the main process does not answer: no toast, no unhandled rejection', async () => {
    window.api = { appUpdate: { takeInstallFailure: vi.fn().mockRejectedValue(new Error('No handler registered')) } }
    const { el } = await mount(<Harness ready={true} />)
    await settle()
    expect(toastCalls).toEqual([])
    expect(el.textContent).toBe('')
  })
})
