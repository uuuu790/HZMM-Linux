// @vitest-environment happy-dom
// Reports FXS6-GCB7 / 227F-X7QG (2026-12-03): a player without UE4SS installed
// a mod that needs it, read "install it from the UE4SS Engine card", and
// pressed the toast's only button, "Report this problem" — twice. The toast's
// button is now "Install UE4SS": it opens the Home page and points the card out.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import DashboardTab from '../../src/renderer/src/components/tabs/DashboardTab.jsx'
import ToastContainer from '../../src/renderer/src/components/common/ToastContainer.jsx'
import { useToast, TOAST_LONG_DURATION_MS } from '../../src/renderer/src/hooks/useToast.js'
import { showErrorToast } from '../../src/renderer/src/utils/error-toast.js'
import { setReportOpener } from '../../src/renderer/src/utils/report-bridge.js'
import { setUe4ssCardOpener } from '../../src/renderer/src/utils/ue4ss-card-bridge.js'
import { UI_TEXT } from '../../src/renderer/src/constants/i18n/index.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = UI_TEXT['zh-TW']
// The error exactly as the reports carried it.
const NEEDS_UE4SS = "Error invoking remote method 'mods:install': Error: UE4SS Mods folder not found. Please install UE4SS first."
const mounted = []

async function mount(node) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => { root.render(node) })
  mounted.push({ root, el })
  return el
}

afterEach(async () => {
  for (const { root, el } of mounted.splice(0)) {
    await act(async () => root.unmount())
    el.remove()
  }
  setUe4ssCardOpener(null)
  setReportOpener(null)
})

const buttonByText = (el, text) => [...el.querySelectorAll('button')].find(b => b.textContent === text)

function Toasts({ onReady }) {
  const { toasts, addToast, dismissToast } = useToast()
  onReady(addToast)
  return <ToastContainer toasts={toasts} onDismiss={dismissToast} />
}

describe('the "this mod needs UE4SS" toast', () => {
  it('offers "Install UE4SS" instead of "Report this problem", and stays up long enough to read', () => {
    const calls = []
    showErrorToast((...a) => calls.push(a), t, t.toastInstallFailed, NEEDS_UE4SS)
    const [message, type, options] = calls[0]
    expect(message).toBe(`${t.toastInstallFailed}: ${t.errorUe4ssRequired}`)
    expect(type).toBe('error')
    expect(options.action.label).toBe(t.installUe4ss)
    expect(options.duration).toBe(TOAST_LONG_DURATION_MS)
  })

  it('its button opens the UE4SS card, not the report dialog, and closes the toast', async () => {
    const opened = vi.fn()
    const reported = vi.fn()
    setUe4ssCardOpener(opened)
    setReportOpener(reported)
    let addToast
    const el = await mount(<Toasts onReady={(fn) => { addToast = fn }} />)
    await act(async () => { showErrorToast(addToast, t, t.toastInstallFailed, NEEDS_UE4SS) })

    expect(el.textContent).toContain(t.errorUe4ssRequired)
    expect(buttonByText(el, t.reportThisProblem)).toBeUndefined()
    await act(async () => { buttonByText(el, t.installUe4ss).click() })

    expect(opened).toHaveBeenCalledTimes(1)
    expect(reported).not.toHaveBeenCalled()
    expect(el.textContent).not.toContain(t.errorUe4ssRequired)
  })

  it('does nothing harmful when no page has registered the card yet', () => {
    const calls = []
    showErrorToast((...a) => calls.push(a), t, t.toastInstallFailed, NEEDS_UE4SS)
    expect(() => calls[0][2].action.onClick()).not.toThrow()
  })

  it('other install failures keep "Report this problem"', () => {
    for (const raw of ['EBUSY: resource busy or locked, rename X', 'ARCHIVE_ONLY_UE4SS', 'INSTALL_INCOMPLETE', 'Download stalled (no data for 60s)']) {
      const calls = []
      showErrorToast((...a) => calls.push(a), t, t.toastInstallFailed, raw)
      expect(calls[0][2].action.label, raw).toBe(t.reportThisProblem)
    }
  })

  it('has its own button text in every language', () => {
    for (const [lang, text] of Object.entries(UI_TEXT)) {
      expect(text.installUe4ss, lang).toMatch(/UE4SS/)
      expect(text.installUe4ss, lang).not.toBe(text.reportThisProblem)
    }
  })
})

describe('the UE4SS card on the Home page', () => {
  const card = (el) => el.querySelector('[data-ue4ss-card]')
  const home = (props = {}) => (
    <DashboardTab
      t={t}
      modules={[]}
      isDragging={false}
      setIsDragging={() => {}}
      fileInputRef={{ current: null }}
      handleDrop={() => {}}
      handleImportFiles={() => {}}
      ue4ssStatus="uninstalled"
      ue4ssProgress={0}
      ue4ssVersion=""
      isProcessing={false}
      handleUe4ssAction={() => {}}
      handleUe4ssManualInstall={() => {}}
      handleInstallWithPreview={() => {}}
      conflicts={[]}
      handleConflictScan={() => {}}
      handleBackup={() => {}}
      onOpenModules={() => {}}
      {...props}
    />
  )

  it('is pointed out and brought on screen when the toast sent the player there', async () => {
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    try {
      const el = await mount(home({ ue4ssCardCallout: true }))
      expect(card(el).className).toContain('animate-card-callout')
      expect(scrolled).toHaveBeenCalledTimes(1)
      expect(scrolled.mock.instances[0]).toBe(card(el))
      // What the player presses next is on that card.
      expect([...card(el).querySelectorAll('button')].some(b => b.textContent.includes(t.deploy))).toBe(true)
    } finally {
      scrolled.mockRestore()
    }
  })

  it('looks as it always did otherwise', async () => {
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    try {
      const el = await mount(home())
      expect(card(el).className).not.toContain('animate-card-callout')
      expect(scrolled).not.toHaveBeenCalled()
    } finally {
      scrolled.mockRestore()
    }
  })
})
