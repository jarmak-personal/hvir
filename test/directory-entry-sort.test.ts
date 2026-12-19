import { describe, expect, it } from 'vitest'

import {
  compareDirectoryEntries,
  countDirectoryLikePrefix,
  directoryEntriesEqualChunked,
  extractDirOnlyEntriesChunked,
  extractDirOnlyEntriesSync,
  prepareDirectoryListingChunked,
  prepareDirectoryListingSync,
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

  it('slices initial array copy and long merge remainder runs under the work budget', async () => {
    // Disjoint halves force every merge pass at the boundary to exhaust one run
    // completely and drain hundreds of items through the remainder copy loops.
    const lowHalf: DirEntry[] = Array.from({ length: 600 }, (_, index) => ({
      name: `a-${String(index).padStart(4, '0')}.ts`,
      type: 'file',
    }))
    const highHalf: DirEntry[] = Array.from({ length: 600 }, (_, index) => ({
      name: `z-${String(index).padStart(4, '0')}.ts`,
      type: 'file',
    }))
    const rightRemainderInput = [...lowHalf, ...highHalf]
    const leftRemainderInput = [...highHalf, ...lowHalf]

    let rightSlices = 0
    const rightSorted = await sortDirectoryEntriesChunked(rightRemainderInput, {
      maxWorkPerSlice: 128,
      maxSliceMs: Number.POSITIVE_INFINITY,
      yieldSlice: async () => {
        rightSlices += 1
        await Promise.resolve()
      },
    })
    expect(rightSorted).toEqual(sortDirectoryEntriesSync(rightRemainderInput))
    // 1,200 init ticks + 11 merge passes * 1,200 ticks = 14,400 ticks -> > 100 slices
    expect(rightSlices).toBeGreaterThan(100)

    let leftSlices = 0
    const leftSorted = await sortDirectoryEntriesChunked(leftRemainderInput, {
      maxWorkPerSlice: 128,
      maxSliceMs: Number.POSITIVE_INFINITY,
      yieldSlice: async () => {
        leftSlices += 1
        await Promise.resolve()
      },
    })
    expect(leftSorted).toEqual(sortDirectoryEntriesSync(leftRemainderInput))
    expect(leftSlices).toBeGreaterThan(100)

    // Cancelling during the very first slice aborts during array initialization.
    let initCancelSlices = 0
    let cancelled = false
    const aborted = await sortDirectoryEntriesChunked(rightRemainderInput, {
      maxWorkPerSlice: 128,
      maxSliceMs: Number.POSITIVE_INFINITY,
      isCancelled: () => cancelled,
      yieldSlice: async () => {
        initCancelSlices += 1
        cancelled = true
        await Promise.resolve()
      },
    })
    expect(aborted).toBeUndefined()
    expect(initCancelSlices).toBe(1)
  })

  it('chunks wide directory-only projection and equality checks and honours mid-projection cancellation', async () => {
    const rawEntries: DirEntry[] = [
      ...Array.from({ length: 1_200 }, (_, index) => ({
        name: `dir-${1_199 - index}`,
        type: 'dir' as const,
      })),
      ...Array.from({ length: 400 }, (_, index) => ({
        name: `link-${399 - index}`,
        type: 'symlink' as const,
      })),
      ...Array.from({ length: 300 }, (_, index) => ({
        name: `file-${299 - index}.ts`,
        type: 'file' as const,
      })),
    ]
    const expected = prepareDirectoryListingSync(rawEntries)
    expect(countDirectoryLikePrefix(expected.entries)).toBe(1_600)
    expect(expected.dirOnlyEntries).toHaveLength(1_200)

    // Direct chunked projection over the 1,600-item directory-like prefix yields across slices.
    let projectSlices = 0
    const projected = await extractDirOnlyEntriesChunked(
      expected.entries,
      expected.directoryLikeCount,
      {
        maxWorkPerSlice: 160,
        maxSliceMs: Number.POSITIVE_INFINITY,
        yieldSlice: async () => {
          projectSlices += 1
          await Promise.resolve()
        },
      },
    )
    expect(projected).toEqual(
      extractDirOnlyEntriesSync(expected.entries, expected.directoryLikeCount),
    )
    expect(projectSlices).toBe(10)

    // Mid-projection cancellation stops promptly without scanning the rest of the prefix.
    let cancelProjectSlices = 0
    let cancelProjection = false
    const cancelledProjection = await extractDirOnlyEntriesChunked(
      expected.entries,
      expected.directoryLikeCount,
      {
        maxWorkPerSlice: 160,
        maxSliceMs: Number.POSITIVE_INFINITY,
        isCancelled: () => cancelProjection,
        yieldSlice: async () => {
          cancelProjectSlices += 1
          if (cancelProjectSlices === 2) cancelProjection = true
          await Promise.resolve()
        },
      },
    )
    expect(cancelledProjection).toBeUndefined()
    expect(cancelProjectSlices).toBe(2)

    // End-to-end prepareDirectoryListingChunked matches sync and reuses previous on identical refresh.
    let prepareSlices = 0
    const prepared = await prepareDirectoryListingChunked(rawEntries, {
      maxWorkPerSlice: 256,
      maxSliceMs: Number.POSITIVE_INFINITY,
      yieldSlice: async () => {
        prepareSlices += 1
        await Promise.resolve()
      },
    })
    expect(prepared).toEqual(expected)
    expect(prepareSlices).toBeGreaterThan(10)

    let equalSlices = 0
    const isEqual = await directoryEntriesEqualChunked(
      prepared!.entries,
      expected.entries,
      {
        maxWorkPerSlice: 256,
        maxSliceMs: Number.POSITIVE_INFINITY,
        yieldSlice: async () => {
          equalSlices += 1
          await Promise.resolve()
        },
      },
    )
    expect(isEqual).toBe(true)
    expect(equalSlices).toBeGreaterThan(5)

    const reused = await prepareDirectoryListingChunked(rawEntries, {
      previous: prepared,
      maxWorkPerSlice: 256,
      maxSliceMs: Number.POSITIVE_INFINITY,
      yieldSlice: async () => {
        await Promise.resolve()
      },
    })
    expect(reused).toBe(prepared)

    // Cancelling after sort finishes, during directory-only projection inside
    // prepareDirectoryListingChunked, aborts cleanly.
    let sortOnlySlices = 0
    await sortDirectoryEntriesChunked(rawEntries, {
      maxWorkPerSlice: 256,
      maxSliceMs: Number.POSITIVE_INFINITY,
      yieldSlice: async () => {
        sortOnlySlices += 1
        await Promise.resolve()
      },
    })
    let combinedSlices = 0
    let cancelDuringProjection = false
    const abortedDuringProjection = await prepareDirectoryListingChunked(rawEntries, {
      maxWorkPerSlice: 256,
      maxSliceMs: Number.POSITIVE_INFINITY,
      isCancelled: () => cancelDuringProjection,
      yieldSlice: async () => {
        combinedSlices += 1
        if (combinedSlices === sortOnlySlices + 2) cancelDuringProjection = true
        await Promise.resolve()
      },
    })
    expect(abortedDuringProjection).toBeUndefined()
    expect(combinedSlices).toBe(sortOnlySlices + 2)
  })
})
