// @vitest-environment happy-dom
// 2026-11-30: UE4SS.dll there but its Mods folder (or Mods/shared) gone — the
// Home card says it needs repair and offers the reinstall as "Repair".
import { describe, it, expect, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import DashboardTab from '../../src/renderer/src/components/tabs/DashboardTab.jsx'
import { UI_TEXT } from '../../src/renderer/src/constants/i18n/index.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = UI_TEXT['zh-TW']
const mounted = []

async function renderCard(ue4ssStatus, handleUe4ssAction = () => {}) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => {
    root.render(
      <DashboardTab
        t={t}
        modules={[]}
        isDragging={false}
        setIsDragging={() => {}}
        fileInputRef={{ current: null }}
        handleDrop={() => {}}
        handleImportFiles={() => {}}
        ue4ssStatus={ue4ssStatus}
        ue4ssProgress={0}
        ue4ssVersion="experimental-latest"
        isProcessing={false}
        handleUe4ssAction={handleUe4ssAction}
        handleUe4ssManualInstall={() => {}}
        handleInstallWithPreview={() => {}}
        conflicts={[]}
        handleConflictScan={() => {}}
        handleBackup={() => {}}
        onOpenModules={() => {}}
      />,
    )
  })
  mounted.push({ root, el })
  return el
}

afterEach(async () => {
  for (const { root, el } of mounted.splice(0)) {
    await act(async () => root.unmount())
    el.remove()
  }
})

// The UE4SS card: the block around its "UE4SS 腳本引擎" heading (the stat
// cards below also say "已安裝").
const ue4ssCard = (el) => [...el.querySelectorAll('h4')].find(h => h.textContent === t.engine).parentElement.parentElement.parentElement

describe('the UE4SS card when UE4SS needs repair', () => {
  it('says so and offers Repair, which runs the reinstall', async () => {
    let ran = 0
    const card = ue4ssCard(await renderCard('repair', () => { ran++ }))
    expect(card.textContent).toContain(t.needsRepair)
    expect(card.textContent).toContain(t.status_repair)
    expect(card.textContent).not.toContain(t.installed)
    const repair = [...card.querySelectorAll('button')].find(b => b.textContent.includes(t.repair))
    expect(repair).toBeTruthy()
    await act(async () => { repair.click() })
    expect(ran).toBe(1)
  })

  it('a complete install shows as installed, with no Repair', async () => {
    const card = ue4ssCard(await renderCard('installed'))
    expect(card.textContent).toContain(t.installed)
    expect(card.textContent).not.toContain(t.needsRepair)
    expect([...card.querySelectorAll('button')].some(b => b.textContent.includes(t.repair))).toBe(false)
  })
})
