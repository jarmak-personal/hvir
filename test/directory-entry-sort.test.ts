import { describe, expect, it } from 'vitest'

import {
  compareDirectoryEntries,
  sortDirectoryEntriesChunked,
  sortDirectoryEntriesSync,
} from '../src/renderer/src/tree/directory-entry-sort'
import type { DirEntry } from '../src/shared'

describe('directory entry sorting', () => {
  it('sorts numeric filename segments by value', () => {
    const entries: DirEntry[] = [
      { name: '1000.txt', type: 'file' },
      { name: '10.txt', type: 'file' },
      { name: '2.txt', type: 'file' },
      { name: '100.txt', type: 'file' },
      { name: '1.txt', type: 'file' },
    ]

    expect(entries.sort(compareDirectoryEntries).map((entry) => entry.name)).toEqual([
      '1.txt',
      '2.txt',
      '10.txt',
      '100.txt',
      '1000.txt',
    ])
  })

  it('keeps directories and directory-like symlinks ahead of files', () => {
    const entries: DirEntry[] = [
      { name: '1.txt', type: 'file' },
      { name: '20-dir', type: 'dir' },
      { name: '3-link', type: 'symlink' },
      { name: '2.txt', type: 'file' },
    ]

    expect(entries.sort(compareDirectoryEntries)).toEqual([
      { name: '3-link', type: 'symlink' },
      { name: '20-dir', type: 'dir' },
      { name: '1.txt', type: 'file' },
      { name: '2.txt', type: 'file' },
    ])
  })

  it('bounds synchronous work via chunked sorting while preserving exact order', async () => {
    const entries: DirEntry[] = Array.from({ length: 1_500 }, (_, index) => {
      const id = (index * 7919) % 1_500
      return {
        name: id % 9 === 0 ? `dir-${id}` : `file-${id}.ts`,
        type: id % 9 === 0 ? 'dir' : id % 23 === 0 ? 'symlink' : 'file',
      }
    })
    let slices = 0
    const sorted = await sortDirectoryEntriesChunked(entries, {
      maxComparisonsPerSlice: 512,
      maxSliceMs: Number.POSITIVE_INFINITY,
      yieldSlice: async () => {
        slices += 1
        await Promise.resolve()
      },
    })

    expect(slices).toBeGreaterThan(5)
    expect(sorted).toEqual(sortDirectoryEntriesSync(entries))
  })

  it('aborts chunked sorting promptly when cancelled mid-flight', async () => {
    const entries: DirEntry[] = Array.from({ length: 1_200 }, (_, index) => ({
      name: `file-${1_200 - index}.ts`,
      type: 'file',
    }))
    let slices = 0
    let cancelled = false
    const sorted = await sortDirectoryEntriesChunked(entries, {
      maxComparisonsPerSlice: 256,
      maxSliceMs: Number.POSITIVE_INFINITY,
      isCancelled: () => cancelled,
      yieldSlice: async () => {
        slices += 1
        if (slices === 2) cancelled = true
        await Promise.resolve()
      },
    })

    expect(sorted).toBeUndefined()
    expect(slices).toBe(2)
  })
})
