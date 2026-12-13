// @vitest-environment happy-dom
// Report 6WPP-HMEA (2026-12-04): a player turned on one-click installs from
// Nexus without an API key, pressed "Mod Manager Download", read "set your
// Nexus API key in Settings first", and pressed the toast's only button,
// "Report this problem". The toast's button is now "Go to Settings": it opens
// Settings and points out the card with the key. The toast's text is as it was.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import SettingsTab from '../../src/renderer/src/components/tabs/SettingsTab.jsx'
import ToastContainer from '../../src/renderer/src/components/common/ToastContainer.jsx'
import { useToast, TOAST_LONG_DURATION_MS } from '../../src/renderer/src/hooks/useToast.js'
import { useNxm } from '../../src/renderer/src/hooks/useNxm.js'
import { setReportOpener } from '../../src/renderer/src/utils/report-bridge.js'
import { setNexusKeyOpener } from '../../src/renderer/src/utils/nexus-key-bridge.js'
import { UI_TEXT } from '../../src/renderer/src/constants/i18n/index.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = UI_TEXT['zh-TW']
const NO_KEY = { type: 'failed', modId: 62, error: 'NEXUS_API_KEY_REQUIRED' }
const mounted = []
let emit = null

async function mount(node) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => { root.render(node) })
  mounted.push({ root, el })
  return el
}

beforeEach(() => {
  emit = null
  window.api = {
    nxm: {
      getStatus: async () => ({ enabled: true, isDefault: true }),
      setEnabled: async () => ({ enabled: true, isDefault: true }),
      answerGameRunning: async () => true,
      pendingGameRunning: async () => [],
      onEvent: (cb) => { emit = cb; return () => { emit = null } },
    },
  }
})

afterEach(async () => {
  for (const { root, el } of mounted.splice(0)) {
    await act(async () => root.unmount())
    el.remove()
  }
  setNexusKeyOpener(null)
  setReportOpener(null)
  delete window.api
})

const buttonByText = (el, text) => [...el.querySelectorAll('button')].find(b => b.textContent === text)

/** useNxm as App wires it, its toasts recorded as they are added. */
function Recorded({ calls }) {
  useNxm({ addToast: (...a) => calls.push(a), queueConfirm: () => {}, t, refreshMods: async () => {}, recheckUpdates: async () => {} })
  return null
}

/** useNxm with the real toasts on screen. */
function OnScreen() {
  const { toasts, addToast, dismissToast } = useToast()
  useNxm({ addToast, queueConfirm: () => {}, t, refreshMods: async () => {}, recheckUpdates: async () => {} })
  return <ToastContainer toasts={toasts} onDismiss={dismissToast} />
}

describe('the "set your Nexus API key first" toast', () => {
  it('says what it said before, and offers "Go to Settings" instead of "Report this problem"', async () => {
    const calls = []
    await mount(<Recorded calls={calls} />)
    await act(async () => { emit(NO_KEY) })
    const [message, type, options] = calls[0]
    expect(message).toBe(`${t.nxmInstallFailed}: ${t.nxmNeedApiKey}`)
    expect(type).toBe('error')
    expect(options.action.label).toBe(t.nexusGoToSettings)
    expect(options.duration).toBe(TOAST_LONG_DURATION_MS)
  })

  it('its button opens the key in Settings, not the report dialog, and closes the toast', async () => {
    const opened = vi.fn()
    const reported = vi.fn()
    setNexusKeyOpener(opened)
    setReportOpener(reported)
    const el = await mount(<OnScreen />)
    await act(async () => { emit(NO_KEY) })

    expect(el.textContent).toContain(t.nxmNeedApiKey)
    expect(buttonByText(el, t.reportThisProblem)).toBeUndefined()
    await act(async () => { buttonByText(el, t.nexusGoToSettings).click() })

    expect(opened).toHaveBeenCalledTimes(1)
    expect(reported).not.toHaveBeenCalled()
    expect(el.textContent).not.toContain(t.nxmNeedApiKey)
  })

  it('does nothing harmful when no page has registered the opener yet', async () => {
    const calls = []
    await mount(<Recorded calls={calls} />)
    await act(async () => { emit(NO_KEY) })
    expect(() => calls[0][2].action.onClick()).not.toThrow()
  })

  it('other failed Nexus links keep "Report this problem"', async () => {
    const calls = []
    await mount(<Recorded calls={calls} />)
    for (const error of ['Download stalled (no data for 60s)', 'EBUSY: resource busy or locked, rename X', 'INSTALL_INCOMPLETE']) {
      await act(async () => { emit({ type: 'failed', modId: 62, error }) })
      expect(calls.at(-1)[2].action.label, error).toBe(t.reportThisProblem)
    }
  })

  it('has its own button text in every language', () => {
    for (const [lang, text] of Object.entries(UI_TEXT)) {
      expect(text.nexusGoToSettings, lang).toBeTruthy()
      expect(text.nexusGoToSettings, lang).not.toBe(text.reportThisProblem)
    }
  })
})

describe('the Nexus API key card in Settings', () => {
  const card = (el) => el.querySelector('[data-nexus-key-card]')
  const settings = (props = {}) => (
    <SettingsTab
      t={t} lang="zh-TW" isDark={false} themeId="ember"
      toggleDark={() => {}} changeTheme={() => {}}
      gamePath="" detecting={false}
      handleDetectPath={() => {}} handleBrowsePath={() => {}}
      handleConflictScan={() => {}} handleOpenLogs={() => {}}
      handleReportProblem={() => {}}
      appVersion="1.7.8" updateState="idle"
      updateInfo={null} updateProgress={0}
      handleCheckUpdate={() => {}} handleDownloadUpdate={() => {}} handleInstallUpdate={() => {}}
      backups={[]} backupLoading={false}
      handleBackup={() => {}} handleListBackups={() => {}}
      handleRestoreBackup={() => {}} handleDeleteBackup={() => {}}
      nexusApiKey="" handleSetNexusApiKey={() => {}}
      nxmEnabled={true} handleSetNxmEnabled={() => {}}
      minimizeToTray={true} handleSetMinimizeToTray={() => {}}
      autoStart={false} handleSetAutoStart={() => {}}
      skipInstallPreview={false} handleSetSkipInstallPreview={() => {}}
      uiZoom={1} handleSetUiZoom={() => {}}
      {...props}
    />
  )

  it('is pointed out and brought on screen when the toast sent the player there', async () => {
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    try {
      const el = await mount(settings({ nexusKeyCallout: true }))
      expect(card(el).firstElementChild.className).toContain('animate-card-callout')
      expect(scrolled).toHaveBeenCalledTimes(1)
      expect(scrolled.mock.instances[0]).toBe(card(el))
      // What the player needs next is on that card: the key's field and "Get Key".
      expect(card(el).querySelector(`input[aria-label="${t.nexusApiKey}"]`)).not.toBeNull()
      expect([...card(el).querySelectorAll('button')].some(b => b.textContent.trim() === t.nexusGetKey)).toBe(true)
    } finally {
      scrolled.mockRestore()
    }
  })

  it('looks as it always did otherwise', async () => {
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    try {
      const el = await mount(settings())
      expect(card(el).firstElementChild.className).not.toContain('animate-card-callout')
      expect(scrolled).not.toHaveBeenCalled()
    } finally {
      scrolled.mockRestore()
    }
  })
})
