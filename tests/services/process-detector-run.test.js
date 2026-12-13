import { describe, it, expect, beforeEach, vi } from 'vitest'

// Each game-running check starts pgrep. It runs pgrep itself (no /bin/sh in
// front of it — through dash, pgrep -f matched the shell's own command line),
// and checks asked for while one runs share it: at startup the poller and the
// renderer's first query always ask together.

const proc = vi.hoisted(() => ({ calls: [], pending: [] }))
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    execFile: (file, args, opts, cb) => { proc.calls.push({ file, args, opts }); proc.pending.push(cb) },
    exec: () => { throw new Error('a check must not go through a shell') },
  }
})

const { isGameRunning } = await import('../../src/main/services/process-detector')

const RUNNING = '12345 wine64-preloader Z:\\drive_c\\game\\HumanitZ-Win64-Shipping.exe -fullscreen\n'
const answer = (stdout) => { const cb = proc.pending.shift(); cb(null, stdout, '') }
// pgrep exits 1 with no output when nothing matches.
const noMatch = () => { const cb = proc.pending.shift(); cb(Object.assign(new Error('Command failed'), { code: 1 }), '', '') }

beforeEach(() => {
  proc.calls = []
  proc.pending = []
})

describe('isGameRunning', () => {
  it('asks pgrep itself for the shipping exe in any command line', async () => {
    const check = isGameRunning()
    expect(proc.calls).toHaveLength(1)
    const { file, args, opts } = proc.calls[0]
    expect(file).toBe('pgrep')
    expect(args).toEqual(['-af', 'HumanitZ-Win64-Shipping.exe'])
    expect(opts).toMatchObject({ timeout: 3000 })
    answer(RUNNING)
    expect(await check).toBe(true)
  })

  it('checks asked for while one runs share its answer', async () => {
    const a = isGameRunning()
    const b = isGameRunning()
    expect(proc.calls).toHaveLength(1)
    noMatch()
    expect(await a).toBe(false)
    expect(await b).toBe(false)
  })

  it('a check after the last one finished runs pgrep again', async () => {
    const first = isGameRunning()
    noMatch()
    expect(await first).toBe(false)
    const second = isGameRunning()
    expect(proc.calls).toHaveLength(2)
    answer(RUNNING)
    expect(await second).toBe(true)
  })

  it('a failed pgrep reads as not running, and the next check tries again', async () => {
    const first = isGameRunning()
    proc.pending.shift()(new Error('timed out'), '', '')
    expect(await first).toBe(false)
    const second = isGameRunning()
    expect(proc.calls).toHaveLength(2)
    answer(RUNNING)
    expect(await second).toBe(true)
  })

  it('only its own search in the output is not the game', async () => {
    const check = isGameRunning()
    answer('28919 pgrep -af HumanitZ-Win64-Shipping.exe\n')
    expect(await check).toBe(false)
  })
})
