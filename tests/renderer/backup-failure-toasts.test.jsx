// @vitest-environment happy-dom
// A world save backup or restore that fails, as the player sees it: the toast
// says why (without Electron's wrapper around the reason) and offers
// "Report this problem", which carries the same text.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { useBackupHandlers } from '../../src/renderer/src/hooks/useBackupHandlers.js'
import { setReportOpener } from '../../src/renderer/src/utils/report-bridge.js'
import { UI_TEXT } from '../../src/renderer/src/constants/i18n/index.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = UI_TEXT['zh-TW']

// What a rejected invoke looks like in the renderer.
const wrapped = (channel, message) => new Error(`Error invoking remote method '${channel}': Error: ${message}`)

let root, el, handlers, toasts, opened, confirmed

function Harness() {
  handlers = useBackupHandlers({
    addToast: (...args) => toasts.push(args),
    // The player says yes at once
    showConfirm: (_title, _desc, onYes) => { confirmed = onYes() },
    t,
  })
  return null
}

beforeEach(async () => {
  toasts = []
  opened = []
  confirmed = null
  setReportOpener((req) => opened.push(req))
  el = document.createElement('div')
  document.body.appendChild(el)
  root = createRoot(el)
  await act(async () => root.render(<Harness />))
})

afterEach(() => {
  act(() => root.unmount())
  el.remove()
  setReportOpener(null)
  delete window.api
})

describe('a backup that fails', () => {
  it('the toast gives the reason after "備份失敗", and the report carries the same text', async () => {
    window.api = { saves: { backup: async () => { throw wrapped('saves:backup', 'World save not found: t1') }, listBackups: async () => [] } }
    await act(async () => { await handlers.handleConfirmBackup(['t1']) })

    expect(toasts).toHaveLength(1)
    const [text, type, options] = toasts[0]
    expect(text).toBe(`${t.toastBackupFailed}: World save not found: t1`)
    expect(type).toBe('error')
    expect(options.action.label).toBe(t.reportThisProblem)
    options.action.onClick()
    expect(opened).toEqual([{ source: 'error-toast', context: `${t.toastBackupFailed}: World save not found: t1` }])
  })

  it('no reason to give: "備份失敗" alone', async () => {
    window.api = { saves: { backup: async () => { throw new Error('') }, listBackups: async () => [] } }
    await act(async () => { await handlers.handleConfirmBackup(['t1']) })
    expect(toasts.map(([text]) => text)).toEqual([t.toastBackupFailed])
  })
})

describe('a restore that fails', () => {
  it('the toast is what happened to the saves, in the handler\'s own words', async () => {
    const said = 'The restore stopped partway (EBUSY: resource busy or locked, copyfile). The saves from before it are in the backup save_backup_auto_2026-12-01T10-00-00.'
    const madeFirst = { name: 'save_backup_auto_2026-12-01T10-00-00', path: 'p', timestamp: '2026-12-01T10-00-00', legacy: false, auto: true }
    window.api = { saves: { restoreBackup: async () => { throw wrapped('saves:restore-backup', said) }, listBackups: async () => [madeFirst] } }
    await act(async () => { handlers.handleRestoreBackup('C:\\backups\\save_backup_x'); await confirmed })

    expect(toasts).toHaveLength(1)
    const [text, type, options] = toasts[0]
    expect(text).toBe(said)
    expect(type).toBe('error')
    options.action.onClick()
    expect(opened).toEqual([{ source: 'error-toast', context: said }])
    // The backup the toast names is in the list: it was read again although the restore failed
    expect(handlers.backups.map(b => b.name)).toEqual([madeFirst.name])
  })

  it('...and the list failing to load after that does not hide what the restore said', async () => {
    window.api = { saves: { restoreBackup: async () => { throw wrapped('saves:restore-backup', 'Nothing was restored: the current saves could not be backed up first (ENOSPC)') }, listBackups: async () => { throw new Error('EACCES') } } }
    await act(async () => { handlers.handleRestoreBackup('p'); await confirmed })
    expect(toasts.map(([text]) => text)).toEqual(['Nothing was restored: the current saves could not be backed up first (ENOSPC)'])
  })

  it('a restore that works still says so, and the list is read again (the backup made first is in it)', async () => {
    let lists = 0
    window.api = { saves: { restoreBackup: async () => ({ restored: true, worlds: ['t1'], mods: [] }), listBackups: async () => { lists++; return [{ name: 'save_backup_auto_x', path: 'p', timestamp: 'x', legacy: false }] } } }
    await act(async () => { handlers.handleRestoreBackup('p'); await confirmed })
    expect(toasts).toEqual([[t.toastRestoreSuccess, 'success']])
    expect(lists).toBe(1)
    expect(handlers.backups.map(b => b.name)).toEqual(['save_backup_auto_x'])
  })
})
