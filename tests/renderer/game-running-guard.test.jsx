// @vitest-environment happy-dom
// Report W5F5-T1DD (2026-11-29): a player updated a mod from a Nexus link
// while HumanitZ ran, and got "EBUSY: resource busy or locked, rename ...".
// The link now asks first through the confirm dialog — its answer, Cancel
// included, goes back to the main process — and a file-in-use failure reads
// as a sentence the player can act on. Review 2026-11-29 (Codex): the link's
// question names the download and waits its turn instead of taking over a
// dialog on screen (finding 7), a reloaded window gets the open questions back
// (finding 9), and the Nexus guard reads the game's state when called, so a
// memoized card that kept an old handler still asks (finding 6).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import ConfirmModal from '../../src/renderer/src/components/common/ConfirmModal.jsx'
import { useConfirmModal } from '../../src/renderer/src/hooks/useConfirmModal.js'
import { useNxm } from '../../src/renderer/src/hooks/useNxm.js'
import { useGameRunningGuard } from '../../src/renderer/src/hooks/useGameRunningGuard.js'
import { friendlyErrorText, showErrorToast } from '../../src/renderer/src/utils/error-toast.js'
import { UI_TEXT } from '../../src/renderer/src/constants/i18n/index.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = UI_TEXT['zh-TW']

let emit = null
let answers = []
let toasts = []
let pendingList = []
const mounted = []

function Harness({ onReady, isGameRunning = false }) {
  const { confirmModal, showConfirm, queueConfirm, closeConfirm } = useConfirmModal()
  useNxm({ addToast: (...a) => toasts.push(a), queueConfirm, t, refreshMods: async () => {}, recheckUpdates: async () => {} })
  // As App wires it: the guard asks through the queue.
  const guard = useGameRunningGuard({ isGameRunning, showConfirm: queueConfirm, t })
  onReady?.({ showConfirm, guard })
  return (
    <ConfirmModal
      isOpen={confirmModal.isOpen}
      title={confirmModal.title}
      description={confirmModal.description}
      onConfirm={confirmModal.onConfirm}
      onCancel={closeConfirm}
      t={t}
      confirmVariant={confirmModal.variant}
    />
  )
}

async function mount(props = {}) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => { root.render(<Harness {...props} />) })
  mounted.push({ root, el })
  return { el, rerender: (next) => act(async () => { root.render(<Harness {...next} />) }) }
}

const button = (label) => [...document.querySelectorAll('button')].find(b => b.textContent === label)
const dialogTitle = () => document.getElementById('confirm-modal-title')?.textContent ?? null
const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? ''
// The gap a queued dialog waits after the previous one closed.
const nextDialog = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })
const nxmDesc = (modId, fileId = 368) => t.nxmGameRunningDesc.replace('{modId}', String(modId)).replace('{fileId}', String(fileId))

beforeEach(() => {
  emit = null
  answers = []
  toasts = []
  pendingList = []
  window.api = {
    nxm: {
      getStatus: async () => ({ enabled: true, isDefault: true }),
      setEnabled: async () => ({ enabled: true, isDefault: true }),
      answerGameRunning: async (requestId, proceed) => { answers.push([requestId, proceed]); return true },
      pendingGameRunning: async () => pendingList,
      onEvent: (cb) => { emit = cb; return () => { emit = null } },
    },
  }
})

afterEach(async () => {
  for (const { root, el } of mounted.splice(0)) {
    await act(async () => root.unmount())
    el.remove()
  }
  delete window.api
})

describe('a Nexus link while the game runs', () => {
  it('asks with a dialog that names the download; Cancel answers "no"', async () => {
    await mount()
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'r1', modId: 62, fileId: 368 }) })
    expect(dialogTitle()).toBe(t.gameRunningWarning)
    expect(dialogText()).toContain(nxmDesc(62))
    expect(dialogText()).toContain('62')

    await act(async () => { button(t.confirmCancel).click() })
    expect(answers).toEqual([['r1', false]])
    expect(dialogTitle()).toBeNull()
  })

  it('Continue answers "yes", once', async () => {
    await mount()
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'r2', modId: 62, fileId: 368 }) })
    await act(async () => { button(t.confirmYes).click() })
    expect(answers).toEqual([['r2', true]])
  })

  it('Escape counts as "no", and only closes this dialog', async () => {
    await mount()
    let otherModalClosed = 0
    const otherModal = (e) => { if (e.key === 'Escape') otherModalClosed++ }
    document.addEventListener('keydown', otherModal)
    try {
      await act(async () => { emit({ type: 'confirm-game-running', requestId: 'r3', modId: 62, fileId: 368 }) })
      await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    } finally {
      document.removeEventListener('keydown', otherModal)
    }
    expect(answers).toEqual([['r3', false]])
    expect(otherModalClosed).toBe(0)
  })

  it('a second link waits for the first question instead of replacing it', async () => {
    await mount()
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'a', modId: 1, fileId: 368 }) })
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'b', modId: 2, fileId: 368 }) })
    expect(answers).toEqual([])
    expect(dialogText()).toContain(nxmDesc(1))

    await act(async () => { button(t.confirmYes).click() })
    expect(answers).toEqual([['a', true]])
    await nextDialog()
    expect(dialogText()).toContain(nxmDesc(2))
    await act(async () => { button(t.confirmCancel).click() })
    expect(answers).toEqual([['a', true], ['b', false]])
  })

  it("never takes over the Library's own question on screen (finding 7)", async () => {
    let api
    await mount({ onReady: (a) => { api = a } })
    let toggled = 0
    await act(async () => { api.showConfirm(t.gameRunningWarning, t.gameRunningWarningDesc, () => { toggled++ }, 'warning') })
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'link', modId: 62, fileId: 368 }) })
    expect(dialogText()).toContain(t.gameRunningWarningDesc)

    await act(async () => { button(t.confirmYes).click() })
    expect(toggled).toBe(1)
    expect(answers).toEqual([])
    await nextDialog()
    expect(dialogText()).toContain(nxmDesc(62))
  })

  it('the same question sent again (the link clicked twice) shows one dialog', async () => {
    await mount()
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'r4', modId: 62, fileId: 368 }) })
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'r4', modId: 62, fileId: 368 }) })
    expect(answers).toEqual([])
    await act(async () => { button(t.confirmYes).click() })
    await nextDialog()
    expect(dialogTitle()).toBeNull()
    expect(answers).toEqual([['r4', true]])
  })

  it('a window that (re)loaded gets the questions still open (finding 9)', async () => {
    pendingList = [{ requestId: 'r5', modId: 62, fileId: 368 }]
    await mount()
    await act(async () => { await Promise.resolve() })
    expect(dialogText()).toContain(nxmDesc(62))
    await act(async () => { button(t.confirmYes).click() })
    expect(answers).toEqual([['r5', true]])
  })

  it('a failed link install with EBUSY reads as "close the game", the report keeps the raw error', async () => {
    await mount()
    const raw = "EBUSY: resource busy or locked, rename 'C:\\Games\\HumanitZ\\Content\\Paks\\~mods\\X_P.pak'"
    await act(async () => { emit({ type: 'failed', modId: 62, error: raw }) })
    const [message, type, options] = toasts.at(-1)
    expect(type).toBe('error')
    expect(message).toBe(`${t.nxmInstallFailed}: ${t.errorFileInUse}`)
    expect(options.action.label).toBe(t.reportThisProblem)
  })
})

describe('the Nexus guard (finding 6)', () => {
  it('a handler kept from before the game started still asks', async () => {
    let api
    const { rerender } = await mount({ onReady: (a) => { api = a }, isGameRunning: false })
    const keptGuard = api.guard // a memoized card keeps the handler built now
    await rerender({ onReady: (a) => { api = a }, isGameRunning: true })
    expect(api.guard).toBe(keptGuard)

    const runs = []
    await act(async () => { keptGuard((asked) => runs.push(asked)) })
    expect(runs).toEqual([])
    expect(dialogText()).toContain(t.gameRunningWarningDesc)
    await act(async () => { button(t.confirmYes).click() })
    expect(runs).toEqual([true])
  })

  it('runs at once, unasked, while the game is not running', async () => {
    let api
    await mount({ onReady: (a) => { api = a } })
    const runs = []
    await act(async () => { api.guard((asked) => runs.push(asked)) })
    expect(runs).toEqual([false])
    expect(dialogTitle()).toBeNull()
  })
})

describe('the confirm dialog without a dismiss callback', () => {
  it('behaves as before: Cancel just closes it', async () => {
    let api
    await mount({ onReady: (a) => { api = a } })
    let confirmed = 0
    await act(async () => { api.showConfirm('Title', 'Body', () => { confirmed++ }, 'warning') })
    await act(async () => { button(t.confirmCancel).click() })
    expect(confirmed).toBe(0)
    expect(dialogTitle()).toBeNull()
    await act(async () => { api.showConfirm('Title', 'Body', () => { confirmed++ }, 'warning') })
    await act(async () => { button(t.confirmYes).click() })
    expect(confirmed).toBe(1)
  })
})

describe('friendlyErrorText', () => {
  it('rewords errors a player can act on and leaves others as they are', () => {
    expect(friendlyErrorText(t, new Error('EBUSY: resource busy or locked, unlink X'))).toBe(t.errorFileInUse)
    expect(friendlyErrorText(t, "Error invoking remote method 'mods:install': Error: ARCHIVE_ONLY_UE4SS")).toBe(t.errorArchiveOnlyUe4ss)
    expect(friendlyErrorText(t, 'UE4SS Mods folder not found. Please install UE4SS first.')).toBe(t.errorUe4ssRequired)
    // The folder set as the game's is not a HumanitZ install: the sentence choosing such a folder shows.
    expect(friendlyErrorText(t, "Error invoking remote method 'mods:install': Error: GAME_FOLDER_INVALID")).toBe(t.pathInvalid)
    expect(friendlyErrorText(t, 'Download stalled (no data for 60s)')).toBe('Download stalled (no data for 60s)')
  })

  it('showErrorToast shows the readable text and reports the raw one', () => {
    const calls = []
    showErrorToast((...a) => calls.push(a), t, t.toastInstallFailed, 'EBUSY: resource busy or locked')
    const [message, , options] = calls[0]
    expect(message).toBe(`${t.toastInstallFailed}: ${t.errorFileInUse}`)
    expect(typeof options.action.onClick).toBe('function')
  })
})

describe('second review: link questions (finding 10)', () => {
  it('a question already answered and sent again (the link clicked twice) is not shown again', async () => {
    await mount()
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'r6', modId: 62, fileId: 368 }) })
    await act(async () => { button(t.confirmCancel).click() })
    expect(answers).toEqual([['r6', false]])
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'r6', modId: 62, fileId: 368 }) })
    await nextDialog()
    expect(dialogTitle()).toBeNull()
    expect(answers).toEqual([['r6', false]])
  })

  it('names the file as well as the mod', async () => {
    await mount()
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'r7', modId: 62, fileId: 999 }) })
    expect(dialogText()).toContain(nxmDesc(62, 999))
  })
})

describe('third review: the guard and open questions (findings 7 and 8)', () => {
  it('a guard reached while a link question is open waits behind it instead of answering it "no"', async () => {
    let api
    await mount({ onReady: (a) => { api = a }, isGameRunning: true })
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'link', modId: 62, fileId: 368 }) })
    const runs = []
    await act(async () => { api.guard((asked) => runs.push(asked)) })
    expect(answers).toEqual([])
    expect(dialogText()).toContain(nxmDesc(62))

    await act(async () => { button(t.confirmYes).click() })
    expect(answers).toEqual([['link', true]])
    await nextDialog()
    expect(dialogText()).toContain(t.gameRunningWarningDesc)
    await act(async () => { button(t.confirmYes).click() })
    expect(runs).toEqual([true])
  })

  it('a question still open is not forgotten however many others arrive', async () => {
    // useNxm alone, its questions counted as they are queued.
    const queued = []
    function NxmOnly() {
      useNxm({ addToast: () => {}, queueConfirm: (...args) => queued.push(args), t, refreshMods: async () => {}, recheckUpdates: async () => {} })
      return null
    }
    const el = document.createElement('div')
    document.body.appendChild(el)
    const root = createRoot(el)
    await act(async () => { root.render(<NxmOnly />) })
    mounted.push({ root, el })

    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'first', modId: 1, fileId: 1 }) })
    await act(async () => {
      for (let i = 0; i < 205; i++) emit({ type: 'confirm-game-running', requestId: `q${i}`, modId: 2, fileId: i })
    })
    await act(async () => { emit({ type: 'confirm-game-running', requestId: 'first', modId: 1, fileId: 1 }) })
    expect(queued.filter(([, desc]) => desc === nxmDesc(1, 1))).toHaveLength(1)
  })
})
