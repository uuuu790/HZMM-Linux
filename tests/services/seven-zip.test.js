import { describe, it, expect } from 'vitest'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { sevenZipPath } from '../../src/main/services/seven-zip'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const IS_LINUX = process.platform === 'linux'

// The 7zzs HZMM ships (resources/7zip/README.md). A new one means new values
// here and in that README.
const VERSION = '26.06'
const SHA256 = '0b58a64e71ebdf53751cd954cad1cc552c6a11ef51336bee6acafbdc54c28c1f'

describe('seven-zip — the 7-Zip HZMM opens .7z mods with', () => {
  it('is the repo\'s resources/7zip/7zzs when running from the source', () => {
    expect(sevenZipPath()).toBe(path.join(REPO, 'resources', '7zip', '7zzs'))
  })

  it(`is the official 7-Zip ${VERSION} for Linux x64 (7zzs), byte for byte`, () => {
    expect(crypto.createHash('sha256').update(fs.readFileSync(sevenZipPath())).digest('hex')).toBe(SHA256)
  })

  // Only Linux runs it. The checkout must keep its executable bit (git mode
  // 100755): the packaged app carries the file as it is.
  it.runIf(IS_LINUX)(`is executable and says it is 7-Zip ${VERSION}`, () => {
    const bin = sevenZipPath()
    expect(() => fs.accessSync(bin, fs.constants.X_OK)).not.toThrow()
    const banner = spawnSync(bin, [], { encoding: 'utf8' }).stdout
    expect(banner).toContain(`7-Zip (z) ${VERSION} (x64)`)
  })

  it('has its license beside it', () => {
    const license = fs.readFileSync(path.join(path.dirname(sevenZipPath()), 'License.txt'), 'utf8')
    expect(license).toContain('7-Zip for Linux')
    expect(license).toContain('GNU LGPL')
  })
})
