import { describe, expect, it } from 'vitest'

import { sortDirectoryEntriesSync } from '../src/renderer/src/tree/directory-entry-sort'
import {
  applyDirectoryEntries,
  applyDirectoryError,
  applyIgnoredBatch,
  applySymlinkResolution,
  buildTreeMetrics,
  closeDirectorySubtree,
  collectUncheckedIgnoreBatches,
  createInitialTreeState,
  findPathFlatIndex,
  markDirectoryLoading,
  nextRevealStep,
  openDirectoryState,
  resolveTreeKeyboardTarget,
  sliceTreeRows,
  treePathKey,
  treeRowDomKey,
} from '../src/renderer/src/tree/directory-tree-model'
import { asHostId, hostPath, localPath, type DirEntry } from '../src/shared'

function makeFiles(prefix: string, count: number): readonly DirEntry[] {
  return sortDirectoryEntriesSync(
    Array.from({ length: count }, (_, index) => ({
      name: `${prefix}-${index}.ts`,
      type: 'file' as const,
    })),
  )
}

function makeDirs(prefix: string, count: number): readonly DirEntry[] {
  return sortDirectoryEntriesSync(
    Array.from({ length: count }, (_, index) => ({
      name: `${prefix}-${index}`,
      type: 'dir' as const,
    })),
  )
}

describe('directory tree model', () => {
  it('windows a 10,000-entry directory and resolves exact paths without flattening', () => {
    const root = localPath('/repo')
    let state = createInitialTreeState(root)
    state = markDirectoryLoading(state, root, 1)
    state = applyDirectoryEntries(state, root, 1, makeFiles('file', 10_000))

    const metrics = buildTreeMetrics(state, true, false)
    expect(metrics.totalRows).toBe(10_001)

    const head = sliceTreeRows(state, metrics, {
      rootLabel: 'repo',
      showFiles: true,
      hasResolveEntry: false,
      start: 0,
      end: 5,
    })
    expect(head.map((row) => (row.kind === 'error' ? '' : row.label))).toEqual([
      'repo',
      'file-0.ts',
      'file-1.ts',
      'file-2.ts',
      'file-3.ts',
    ])

    const tail = sliceTreeRows(state, metrics, {
      rootLabel: 'repo',
      showFiles: true,
      hasResolveEntry: false,
      start: 9_998,
      end: 10_005,
    })
    expect(tail.map((row) => (row.kind === 'error' ? '' : row.label))).toEqual([
      'file-9997.ts',
      'file-9998.ts',
      'file-9999.ts',
    ])
    expect(tail.at(-1)?.flatIndex).toBe(10_000)

    expect(findPathFlatIndex(state, metrics, localPath('/repo/file-9999.ts'), true)).toBe(
      10_000,
    )
    expect(findPathFlatIndex(state, metrics, localPath('/repo/file-4200.ts'), true)).toBe(
      4_201,
    )
  })

  it('slices accurately across several simultaneously expanded wide directories', () => {
    const root = localPath('/repo')
    const dirA = localPath('/repo/a')
    const dirB = localPath('/repo/b')
    const dirC = localPath('/repo/c')

    let state = createInitialTreeState(root)
    state = markDirectoryLoading(state, root, 1)
    state = applyDirectoryEntries(
      state,
      root,
      1,
      sortDirectoryEntriesSync([
        { name: 'a', type: 'dir' },
        { name: 'b', type: 'dir' },
        { name: 'c', type: 'dir' },
        { name: 'root.md', type: 'file' },
      ]),
    )
    for (const [index, dir] of [dirA, dirB, dirC].entries()) {
      const gen = index + 2
      state = openDirectoryState(state, dir, 0, gen, gen)
      state = markDirectoryLoading(state, dir, gen)
      state = applyDirectoryEntries(state, dir, gen, makeFiles(`d${index}`, 4_000))
    }

    const metrics = buildTreeMetrics(state, true, false)
    expect(metrics.totalRows).toBe(1 + 4 + 3 * 4_000)

    // Boundary between end of dirA (index 4001) and start of dirB (index 4002)
    const boundary = sliceTreeRows(state, metrics, {
      rootLabel: 'repo',
      showFiles: true,
      hasResolveEntry: false,
      start: 4_000,
      end: 4_005,
    })
    expect(boundary.map((row) => (row.kind === 'error' ? '' : row.path.path))).toEqual([
      '/repo/a/d0-3998.ts',
      '/repo/a/d0-3999.ts',
      '/repo/b',
      '/repo/b/d1-0.ts',
      '/repo/b/d1-1.ts',
    ])

    expect(findPathFlatIndex(state, metrics, localPath('/repo/root.md'), true)).toBe(
      12_004,
    )
    expect(findPathFlatIndex(state, metrics, localPath('/repo/c/d2-500.ts'), true)).toBe(
      8_504,
    )
  })

  it('supports folder-picker mode and SSH root paths with wide directory listings', () => {
    const sshHost = asHostId('ssh:prod')
    const root = hostPath(sshHost, '/')
    const srv = hostPath(sshHost, '/srv')

    let state = createInitialTreeState(root)
    state = markDirectoryLoading(state, root, 1)
    state = applyDirectoryEntries(
      state,
      root,
      1,
      sortDirectoryEntriesSync([
        { name: 'srv', type: 'dir' },
        { name: 'readme.txt', type: 'file' },
      ]),
    )
    state = openDirectoryState(state, srv, 0, 2, 2)
    state = markDirectoryLoading(state, srv, 2)
    state = applyDirectoryEntries(state, srv, 2, [
      ...makeDirs('project', 5_000),
      { name: 'ignored.txt', type: 'file' },
    ])

    const metrics = buildTreeMetrics(state, false, false)
    // root '/' + '/srv' + 5000 dirs under '/srv' (files excluded)
    expect(metrics.totalRows).toBe(5_002)
    expect(
      findPathFlatIndex(state, metrics, hostPath(sshHost, '/srv/project-4999'), false),
    ).toBe(5_001)

    const tail = sliceTreeRows(state, metrics, {
      rootLabel: '/',
      showFiles: false,
      hasResolveEntry: false,
      start: 5_000,
      end: 5_002,
    })
    expect(tail.map((row) => (row.kind === 'error' ? '' : row.path.path))).toEqual([
      '/srv/project-4998',
      '/srv/project-4999',
    ])
  })

  it('resolves keyboard navigation across off-screen targets and skips error rows', () => {
    const root = localPath('/repo')
    const broken = localPath('/repo/broken')
    let state = createInitialTreeState(root)
    state = markDirectoryLoading(state, root, 1)
    state = applyDirectoryEntries(
      state,
      root,
      1,
      sortDirectoryEntriesSync([
        { name: 'broken', type: 'dir' },
        ...makeFiles('item', 5_000),
      ]),
    )
    state = openDirectoryState(state, broken, 0, 2, 2)
    state = markDirectoryLoading(state, broken, 2)
    state = applyDirectoryError(state, broken, 2, 'Permission denied')

    const metrics = buildTreeMetrics(state, true, false)
    const options = { rootLabel: 'repo', showFiles: true, hasResolveEntry: false }
    const [rootRow, brokenRow, errorRow, firstFileRow] = sliceTreeRows(state, metrics, {
      ...options,
      start: 0,
      end: 4,
    })
    expect(errorRow?.kind).toBe('error')
    expect(brokenRow?.kind).toBe('directory')
    expect(firstFileRow?.kind).toBe('file')

    // ArrowDown from brokenRow skips the error row directly to item-0.ts
    expect(
      resolveTreeKeyboardTarget(
        state,
        metrics,
        brokenRow as Extract<typeof brokenRow, { kind: 'directory' }>,
        'ArrowDown',
        options,
      ),
    ).toEqual({
      kind: 'focus',
      flatIndex: 3,
      rowKey: treeRowDomKey(localPath('/repo/item-0.ts')),
    })

    // End from root jumps to the very last off-screen row (item-4999.ts)
    expect(
      resolveTreeKeyboardTarget(
        state,
        metrics,
        rootRow as Extract<typeof rootRow, { kind: 'directory' }>,
        'End',
        options,
      ),
    ).toEqual({
      kind: 'focus',
      flatIndex: metrics.totalRows - 1,
      rowKey: treeRowDomKey(localPath('/repo/item-4999.ts')),
    })

    // ArrowLeft from a deep leaf resolves directly to its off-screen parent (root)
    const [lastRow] = sliceTreeRows(state, metrics, {
      ...options,
      start: metrics.totalRows - 1,
      end: metrics.totalRows,
    })
    expect(
      resolveTreeKeyboardTarget(
        state,
        metrics,
        lastRow as Extract<typeof lastRow, { kind: 'file' }>,
        'ArrowLeft',
        options,
      ),
    ).toEqual({
      kind: 'focus',
      flatIndex: 0,
      rowKey: treeRowDomKey(root),
    })
  })

  it('closes subtrees, releases descendants, and rejects stale async completions', () => {
    const root = localPath('/repo')
    const wide = localPath('/repo/wide')
    const nested = localPath('/repo/wide/nested')
    const link = localPath('/repo/wide/link')

    let state = createInitialTreeState(root)
    state = markDirectoryLoading(state, root, 1)
    state = applyDirectoryEntries(state, root, 1, [{ name: 'wide', type: 'dir' }])

    state = openDirectoryState(state, wide, 0, 2, 2)
    state = markDirectoryLoading(state, wide, 2)
    state = applyDirectoryEntries(
      state,
      wide,
      2,
      sortDirectoryEntriesSync([
        { name: 'nested', type: 'dir' },
        { name: 'link', type: 'symlink' },
        ...makeFiles('f', 1_000),
      ]),
    )
    state = applySymlinkResolution(state, link, 0, 3, { ok: true, targetType: 'file' })
    state = openDirectoryState(state, nested, 0, 4, 4)
    state = markDirectoryLoading(state, nested, 4)
    state = applyDirectoryEntries(state, nested, 4, makeFiles('n', 50))

    // Collapse wide: must delete wide, nested, and link from state
    const closed = closeDirectorySubtree(state, wide, 0)
    expect(closed.directories.has(treePathKey(wide))).toBe(false)
    expect(closed.directories.has(treePathKey(nested))).toBe(false)
    expect(closed.symlinks.has(treePathKey(link))).toBe(false)

    // Late completions for closed wide/nested/link must be rejected
    expect(applyDirectoryEntries(closed, wide, 2, makeFiles('late', 10))).toBe(closed)
    expect(applyDirectoryError(closed, nested, 4, 'late error')).toBe(closed)
    expect(applyIgnoredBatch(closed, wide, 2, ['f-0.ts'], new Set(['f-0.ts']))).toBe(
      closed,
    )
    expect(
      applySymlinkResolution(closed, link, 0, 5, { ok: true, targetType: 'dir' }),
    ).toBe(closed)
  })

  it('collects ignore checks only for rendered rows and open ancestors', () => {
    const root = localPath('/repo')
    const wide = localPath('/repo/wide')
    let state = createInitialTreeState(root)
    state = markDirectoryLoading(state, root, 1)
    state = applyDirectoryEntries(state, root, 1, [{ name: 'wide', type: 'dir' }])
    state = openDirectoryState(state, wide, 0, 2, 2)
    state = markDirectoryLoading(state, wide, 2)
    state = applyDirectoryEntries(state, wide, 2, makeFiles('f', 10_000))

    const metrics = buildTreeMetrics(state, true, false)
    const rows = sliceTreeRows(state, metrics, {
      rootLabel: 'repo',
      showFiles: true,
      hasResolveEntry: false,
      start: 5_000,
      end: 5_010,
    })
    const batches = collectUncheckedIgnoreBatches(state, rows, 0)
    const wideBatch = batches.find((batch) => batch.directory.path === '/repo/wide')
    const rootBatch = batches.find((batch) => batch.directory.path === '/repo')

    expect(wideBatch?.names).toHaveLength(10)
    expect(rootBatch?.names).toEqual(['wide'])

    // Once root marks 'wide' as gitignored, children under 'wide' inherit without querying Git
    const ignoredRoot = applyIgnoredBatch(state, root, 0, ['wide'], new Set(['wide']))
    const ignoredRows = sliceTreeRows(ignoredRoot, metrics, {
      rootLabel: 'repo',
      showFiles: true,
      hasResolveEntry: false,
      start: 5_000,
      end: 5_010,
    })
    expect(ignoredRows.every((row) => row.kind === 'file' && row.gitIgnored)).toBe(true)
    expect(collectUncheckedIgnoreBatches(ignoredRoot, ignoredRows, 0)).toEqual([])
  })

  it('plans reveal steps through nested directories and symlink directories', () => {
    const root = localPath('/repo')
    const linkDir = localPath('/repo/link-dir')
    const target = localPath('/repo/link-dir/deep.ts')

    let state = createInitialTreeState(root)
    state = markDirectoryLoading(state, root, 1)
    state = applyDirectoryEntries(state, root, 1, [{ name: 'link-dir', type: 'symlink' }])

    expect(nextRevealStep(state, target, true, true)).toEqual({
      kind: 'resolve-symlink',
      path: linkDir,
    })

    state = applySymlinkResolution(state, linkDir, 0, 2, { ok: true, targetType: 'dir' })
    expect(nextRevealStep(state, target, true, true)).toEqual({
      kind: 'open-directory',
      path: linkDir,
    })

    state = openDirectoryState(state, linkDir, 0, 3, 3)
    expect(nextRevealStep(state, target, true, true)).toEqual({ kind: 'wait' })

    state = markDirectoryLoading(state, linkDir, 3)
    state = applyDirectoryEntries(state, linkDir, 3, [{ name: 'deep.ts', type: 'file' }])
    expect(nextRevealStep(state, target, true, true)).toEqual({
      kind: 'ready',
      targetPath: target,
    })
  })
})
