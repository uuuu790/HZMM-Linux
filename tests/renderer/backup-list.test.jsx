// @vitest-environment happy-dom
// The world save backup card in Settings: what it says it does, and how a
// backup HZMM made by itself (before a profile is applied, before a restore)
// is told apart from one the player made.
import { describe, it, expect, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import SettingsTab from '../../src/renderer/src/components/tabs/SettingsTab.jsx'
import { UI_TEXT } from '../../src/renderer/src/constants/i18n/index.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = UI_TEXT['zh-TW']

const mounted = []
async function renderSettings(props) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => root.render(
    <SettingsTab
      t={t} lang="zh-TW" isDark={false} themeId="ember"
      toggleDark={() => {}} changeTheme={() => {}}
      gamePath="" detecting={false}
      handleDetectPath={() => {}} handleBrowsePath={() => {}}
      handleConflictScan={() => {}} handleOpenLogs={() => {}}
      handleReportProblem={() => {}}
      appVersion="1.7.5" updateState="idle"
      updateInfo={null} updateProgress={0}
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
  ))
  mounted.push({ root, el })
  return el
}

afterEach(() => {
  for (const { root, el } of mounted.splice(0)) {
    act(() => root.unmount())
    el.remove()
  }
})

const backup = (name, extra = {}) => ({
  name, path: `C:\\backups\\${name}`, timestamp: name.replace(/^save_backup_(auto_)?/, ''), legacy: false,
  type: 'save_backup', version: 2, date: '2026-12-01T10:21:50.000Z', totalSize: 36115,
  worlds: [{ name: 'Dead City 2', files: [] }], ...extra,
})
/** The row of a backup: the element holding its "還原" button and its world chips. */
const rows = (el) => [...el.querySelectorAll('button')]
  .filter(b => b.textContent.trim() === t.backupRestore)
  .map(b => b.parentElement.parentElement)

describe('the backup card in Settings', () => {
  it('says what a backup is for, and no longer that it records the mod list', async () => {
    const el = await renderSettings({})
    expect(el.textContent).toContain('備份世界存檔，需要時可以還原。')
    expect(el.textContent).not.toContain('模組清單')
  })

  it('every language says so in its own words, and names the automatic tag', () => {
    const seen = new Set()
    for (const [lang, text] of Object.entries(UI_TEXT)) {
      for (const key of ['backupDesc', 'backupAuto']) {
        expect(typeof text[key], `${lang}.${key}`).toBe('string')
        expect(text[key].trim(), `${lang}.${key}`).not.toBe('')
      }
      expect(text.backupDesc, lang).not.toMatch(/\bmods?\b|MOD|모드|мод|模組/i)
      seen.add(text.backupDesc)
    }
    expect(seen.size).toBe(Object.keys(UI_TEXT).length)
  })

  it('a backup HZMM made by itself carries the "自動" tag; one the player made does not', async () => {
    const el = await renderSettings({
      backups: [
        backup('save_backup_auto_2026-12-01T10-21-50', { auto: true }),
        backup('save_backup_2026-12-01T10-21-49'),
      ],
    })
    const [auto, manual] = rows(el)
    expect(rows(el)).toHaveLength(2)
    const tags = (row) => [...row.querySelectorAll('span')].filter(s => s.textContent.trim() === t.backupAuto)
    expect(tags(auto)).toHaveLength(1)
    expect(tags(manual)).toHaveLength(0)
    // Both still name their world
    for (const row of [auto, manual]) expect(row.textContent).toContain('Dead City 2')
  })
})
