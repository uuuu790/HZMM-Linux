import { describe, it, expect, beforeEach, vi } from 'vitest'

// The UE4SS card's startup status waits on GitHub's release list. main asks
// for it at launch and callers share that one request; the answer is kept a
// few minutes (GitHub allows 60 calls an hour per address without a token).
// An install asks for a fresh one, because it downloads what it points at.

const net = vi.hoisted(() => ({ calls: 0, fail: false, gate: null, tag: 'experimental-latest', published: '2026-12-01T00:00:00Z' }))
vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0-test' } }))
vi.mock('../../src/main/services/archive', () => ({ downloadFile: async () => '' }))
vi.mock('../../src/main/services/net-client', () => ({
  netRequest: async () => {
    net.calls++
    if (net.gate) await net.gate
    if (net.fail) throw new Error('net::ERR_INTERNET_DISCONNECTED')
    return {
      statusCode: 200,
      headers: {},
      bodyText: JSON.stringify([{
        tag_name: net.tag, name: 'Experimental', prerelease: true, published_at: net.published, body: '',
        assets: [{ name: 'UE4SS_v3.0.1-123.zip', browser_download_url: 'https://github.com/x/UE4SS.zip', size: 10 }],
      }]),
    }
  },
}))

const { getLatestRelease, prefetchLatestRelease, resetLatestReleaseMemo } = await import('../../src/main/services/github-release')

beforeEach(() => {
  resetLatestReleaseMemo()
  net.calls = 0
  net.fail = false
  net.gate = null
  net.published = '2026-12-01T00:00:00Z'
  vi.useRealTimers()
})

describe('getLatestRelease', () => {
  it('reads the release the same way as before', async () => {
    const r = await getLatestRelease()
    expect(r).toEqual({
      version: 'experimental-latest',
      publishedAt: '2026-12-01T00:00:00Z',
      name: 'Experimental',
      downloadUrl: 'https://github.com/x/UE4SS.zip',
      assetName: 'UE4SS_v3.0.1-123.zip',
      size: 10,
    })
  })

  it('callers asking while a request runs share it', async () => {
    let open
    net.gate = new Promise((r) => { open = r })
    const a = getLatestRelease()
    const b = getLatestRelease()
    open()
    const [ra, rb] = await Promise.all([a, b])
    expect(net.calls).toBe(1)
    expect(rb).toEqual(ra)
  })

  it('the launch prefetch is the request the startup status then gets', async () => {
    prefetchLatestRelease()
    await getLatestRelease()
    expect(net.calls).toBe(1)
  })

  it('keeps the answer for 10 minutes, then asks again', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-06T10:00:00Z') })
    await getLatestRelease()
    vi.setSystemTime(new Date('2026-12-06T10:09:00Z'))
    await getLatestRelease()
    expect(net.calls).toBe(1)

    net.published = '2026-12-06T10:05:00Z'
    vi.setSystemTime(new Date('2026-12-06T10:10:01Z'))
    expect((await getLatestRelease()).publishedAt).toBe('2026-12-06T10:05:00Z')
    expect(net.calls).toBe(2)
  })

  it('an install gets a fresh answer, and later callers get that one', async () => {
    await getLatestRelease()
    net.published = '2026-12-06T12:00:00Z'
    expect((await getLatestRelease({ fresh: true })).publishedAt).toBe('2026-12-06T12:00:00Z')
    expect(net.calls).toBe(2)
    expect((await getLatestRelease()).publishedAt).toBe('2026-12-06T12:00:00Z')
    expect(net.calls).toBe(2)
  })

  it('a failed request is not kept: the next caller asks again', async () => {
    net.fail = true
    prefetchLatestRelease()
    await expect(getLatestRelease()).rejects.toThrow('net::ERR_INTERNET_DISCONNECTED')
    net.fail = false
    await expect(getLatestRelease()).resolves.toMatchObject({ version: 'experimental-latest' })
    expect(net.calls).toBe(2)
  })
})
