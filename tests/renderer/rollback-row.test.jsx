// @vitest-environment happy-dom
// Which Library rows show "Roll back". A Nexus mod page can have several files
// installed side by side; a kept earlier version belongs to one of them. The
// button used to appear on every row of the page with the page's newest kept
// version: pressed on file A's row, it rolled file B back.
import { describe, it, expect, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { useNexusSources } from '../../src/renderer/src/hooks/useNexusSources.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const mounted = []

const MODULES = [{ filename: 'PageA_P.pak' }, { filename: 'PageB_P.pak.disabled' }, { filename: 'Manual_P.pak' }]
const SOURCES = [
  { filename: 'PageA_P.pak', modId: 42, fileId: 1, version: '1.0', displayName: 'A' },
  { filename: 'PageB_P.pak', modId: 42, fileId: 3, version: '2.0', displayName: 'B' },
]

async function rollbackRows(versions) {
  window.api = { nexus: { resolveProfileSources: async () => SOURCES, listModVersions: async () => versions } }
  let seen = null
  function Probe() {
    seen = useNexusSources({ modules: MODULES })
    return null
  }
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  mounted.push({ root, el })
  await act(async () => { root.render(<Probe />) })
  await act(async () => { await Promise.resolve() })
  return Object.fromEntries([...seen.rollbackMap].map(([filename, info]) => [filename, info.dir]))
}

afterEach(() => {
  for (const { root, el } of mounted.splice(0)) {
    act(() => root.unmount())
    el.remove()
  }
  delete window.api
})

describe('the rows a kept version is offered on', () => {
  it('only the rows the main process names for it', async () => {
    const rows = await rollbackRows({ 42: [{ dir: 'b-v1', version: '1.0', fileId: 2, savedAt: 2000, appliesTo: ['PageB_P.pak'] }] })
    expect(rows).toEqual({ 'PageB_P.pak': 'b-v1' })
  })

  it('each row gets the newest kept version that is its own file\'s', async () => {
    const rows = await rollbackRows({
      42: [
        { dir: 'b-v1', version: '1.0', fileId: 2, savedAt: 2000, appliesTo: ['PageB_P.pak'] },
        { dir: 'a-v0', version: '0.9', fileId: 0, savedAt: 1000, appliesTo: ['PageA_P.pak'] },
        { dir: 'b-v0', version: '0.9', fileId: 5, savedAt: 500, appliesTo: ['PageB_P.pak'] },
      ],
    })
    expect(rows).toEqual({ 'PageA_P.pak': 'a-v0', 'PageB_P.pak': 'b-v1' })
  })

  it('a kept version no installed file is the successor of is offered nowhere', async () => {
    expect(await rollbackRows({ 42: [{ dir: 'gone', version: '1.0', fileId: 2, savedAt: 2000, appliesTo: [] }] })).toEqual({})
  })

  it('a list without the rows (an older main process) is shown as before', async () => {
    const rows = await rollbackRows({ 42: [{ dir: 'v1', version: '1.0', fileId: 2, savedAt: 2000 }] })
    expect(rows).toEqual({ 'PageA_P.pak': 'v1', 'PageB_P.pak': 'v1' })
  })
})
