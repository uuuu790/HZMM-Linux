// @vitest-environment happy-dom
// Start-up shows UE4SS as the disk has it and does not wait for GitHub: on a
// network that dropped the request instead of refusing it, the splash stayed
// up for the request's whole 10 s timeout (13 s to a usable window instead of
// 5). The comparison with the latest release lands on the card when it
// comes, unless the player has acted on UE4SS since.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { useAppInit } from '../../src/renderer/src/hooks/useAppInit.js'
import { UI_TEXT } from '../../src/renderer/src/constants/i18n/index.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = UI_TEXT['zh-TW']

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

let remote, install, needsRepair, hook
const mounted = []

function Harness() {
  hook = useAppInit({ addToast: () => {}, t, refreshMods: async () => {} })
  return <p id="status">{hook.ue4ssStatus}</p>
}

async function mount() {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => { root.render(<Harness />) })
  mounted.push({ root, el })
}
const shown = () => document.getElementById('status').textContent

beforeEach(() => {
  remote = deferred()
  install = deferred()
  needsRepair = null
  window.api = {
    game: {
      detectPath: async () => 'C:/Games/HumanitZ',
      getVersionCached: async () => null,
      getVersion: async () => null,
      isRunning: async () => false,
      onRunning: () => () => {},
      onVanillaRestored: () => () => {},
    },
    ue4ss: {
      getLocalStatus: async () => ({ status: 'installed', version: 'experimental-latest' }),
      getStatus: () => remote.promise,
      update: () => install.promise,
      install: () => install.promise,
      onProgress: () => () => {},
      onNeedsRepair: (cb) => { needsRepair = cb; return () => {} },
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

describe('UE4SS status at start-up', () => {
  it('start-up waits for the disk only, not for GitHub', async () => {
    await mount()
    let done = false
    await act(async () => { await hook.initGame(); done = true })
    expect(done).toBe(true)
    expect(shown()).toBe('installed')
  })

  it("GitHub's answer lands on the card when it comes", async () => {
    await mount()
    await act(async () => { await hook.initGame() })
    await act(async () => { remote.resolve({ status: 'update', version: 'experimental-latest' }) })
    expect(shown()).toBe('update')
  })

  it("a failed comparison leaves the disk's answer", async () => {
    await mount()
    await act(async () => { await hook.initGame() })
    await act(async () => { remote.reject(new Error('GitHub API request timed out')) })
    expect(shown()).toBe('installed')
  })

  it("an update the player ran meanwhile is not undone by the late answer", async () => {
    await mount()
    await act(async () => { await hook.initGame() })
    await act(async () => { hook.handleUe4ssAction() })
    expect(shown()).toBe('updating')
    await act(async () => { install.resolve({ version: 'experimental-latest' }) })
    expect(shown()).toBe('installed')
    await act(async () => { remote.resolve({ status: 'update', version: 'experimental-latest' }) })
    expect(shown()).toBe('installed')
  })

  it('a repair notice meanwhile is not undone by the late answer', async () => {
    await mount()
    await act(async () => { await hook.initGame() })
    await act(async () => { needsRepair() })
    expect(shown()).toBe('repair')
    await act(async () => { remote.resolve({ status: 'installed', version: 'experimental-latest' }) })
    expect(shown()).toBe('repair')
  })
})
