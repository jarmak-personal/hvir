import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import {
  archive,
  downloadArchive,
  downloadZigArchive,
} from '../scripts/native-terminal/source.mts'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'hvir-native-download-test-'))
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})
const url = 'https://example.invalid/source.tar.gz'
const bytes = 'selected immutable input'
const expected = createHash('sha256').update(bytes).digest('hex')
describe('native input download policy', () => {
  it('returns the observed digest for inspection and reuses bytes for pinned verification', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(bytes))
    vi.stubGlobal('fetch', fetch)
    const file = join(root, 'source.tar.gz')
    expect(await downloadArchive(url, file)).toBe(expected)
    await archive(url, expected, file)
    expect(fetch).toHaveBeenCalledTimes(1)
  })
  it('never overwrites a corrupt cached input to manufacture a matching pin', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const file = join(root, 'source.tar.gz')
    await writeFile(file, 'different bytes')
    await expect(archive(url, expected, file)).rejects.toThrow(
      'native-download: checksum mismatch',
    )
    expect(await readFile(file, 'utf8')).toBe('different bytes')
    expect(fetch).not.toHaveBeenCalled()
  })
  it('bounds declared downloads before reading their body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('x', {
          headers: { 'content-length': String(256 * 1024 * 1024 + 1) },
        }),
      ),
    )
    await expect(downloadArchive(url, join(root, 'source.tar.gz'))).rejects.toThrow(
      'native-download: oversized archive',
    )
  })
  it('refuses an insecure download URL', async () => {
    await expect(
      downloadArchive('http://example.invalid/input', join(root, 'source.tar.gz')),
    ).rejects.toThrow('native-download: HTTPS required')
  })
})

describe('pinned Zig download', () => {
  const entry = {
    url: 'https://ziglang.org/download/0.17.0/zig-aarch64-macos-0.17.0.tar.xz',
    sha256: expected,
  }
  beforeEach(() => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    return () => warning.mockRestore()
  })
  const timeout = new DOMException('download timed out', 'TimeoutError')

  it('retries a timeout once with the same digest and destination', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(new Response(bytes))
    vi.stubGlobal('fetch', fetch)
    const file = join(root, 'zig.tar.xz')
    await downloadZigArchive(entry, file)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      entry.url,
      'https://pkg.hexops.org/zig/zig-aarch64-macos-0.17.0.tar.xz',
    ])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Hexops'))
    expect(await readFile(file, 'utf8')).toBe(bytes)
  })

  it.each([false, true])(
    'rejects corrupt bytes without another attempt (mirror %s)',
    async (mirror) => {
      const fetch = vi.fn()
      if (mirror) fetch.mockRejectedValueOnce(timeout)
      fetch.mockResolvedValueOnce(new Response('wrong archive'))
      vi.stubGlobal('fetch', fetch)
      await expect(downloadZigArchive(entry, join(root, 'zig.tar.xz'))).rejects.toThrow(
        'checksum mismatch',
      )
      expect(fetch).toHaveBeenCalledTimes(mirror ? 2 : 1)
    },
  )

  it('stops after a second timeout', async () => {
    const fetch = vi.fn().mockRejectedValue(timeout)
    vi.stubGlobal('fetch', fetch)
    await expect(downloadZigArchive(entry, join(root, 'zig.tar.xz'))).rejects.toBe(
      timeout,
    )
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
