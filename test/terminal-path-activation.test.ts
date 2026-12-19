import { describe, expect, it, vi } from 'vitest'

import {
  TerminalPathActivationCoordinator,
  type TerminalBareNamePickerRequest,
  type TerminalPathActivationPorts,
} from '../src/renderer/src/workbench/use-terminal-path-activation'
import {
  asHostId,
  hostPath,
  localPath,
  type FilenameSearchResponse,
  type HostPath,
  type ResolveEntryResponse,
} from '../src/shared'

describe('terminal path activation', () => {
  it.each([
    ['local', localPath('/repo'), localPath('/repo/src/renderer')],
    [
      'SSH',
      hostPath(asHostId('ssh-dev'), '/srv/repo'),
      hostPath(asHostId('ssh-dev'), '/srv/repo/src/renderer'),
    ],
  ])(
    'reveals a host-qualified directory through the active %s workspace',
    async (_label, root, directory) => {
      const ports = fixturePorts('dir')
      const coordinator = coordinatorAt(root, ports)

      await coordinator.activate({ path: directory })

      expect(ports.resolveEntry).toHaveBeenCalledWith(directory)
      expect(ports.revealDirectory).toHaveBeenCalledWith(directory)
      expect(ports.openFile).not.toHaveBeenCalled()
    },
  )

  it('keeps file activation and line-column navigation unchanged', async () => {
    const root = localPath('/repo')
    const file = localPath('/repo/src/main.ts')
    const ports = fixturePorts('file')
    const coordinator = coordinatorAt(root, ports)

    await coordinator.activate({ path: file, line: 19, column: 7 })

    expect(ports.openFile).toHaveBeenCalledWith(file, { line: 19, column: 7 })
    expect(ports.revealDirectory).not.toHaveBeenCalled()
  })

  it('routes external, symlink, and special-file failures to the viewer, ignoring foreign hosts', async () => {
    const root = localPath('/repo')
    const ports = fixturePorts('dir')
    const coordinator = coordinatorAt(root, ports)

    await coordinator.activate({ path: localPath('/outside') })
    await coordinator.activate({
      path: hostPath(asHostId('ssh-dev'), '/repo/src'),
    })
    expect(ports.resolveEntry).not.toHaveBeenCalled()

    ports.resolveEntry.mockRejectedValueOnce(
      new Error('Path escapes the project root through a symlink'),
    )
    await coordinator.activate({ path: localPath('/repo/linked-outside') })
    ports.resolveEntry.mockResolvedValueOnce({
      path: localPath('/repo/socket'),
      type: 'other',
    })
    await coordinator.activate({ path: localPath('/repo/socket') })

    expect(ports.openFile).toHaveBeenCalledTimes(3)
    for (const path of ['/outside', '/repo/linked-outside', '/repo/socket']) {
      expect(ports.openFile).toHaveBeenCalledWith(localPath(path), undefined)
    }
    expect(ports.revealDirectory).not.toHaveBeenCalled()
  })

  it('drops a late classification after the active workspace changes', async () => {
    const firstRoot = localPath('/repo')
    const secondRoot = localPath('/repo-other')
    const directory = localPath('/repo/src')
    const pending = deferred<{
      readonly path: HostPath
      readonly type: 'dir'
    }>()
    const ports = fixturePorts('dir')
    ports.resolveEntry.mockReturnValueOnce(pending.promise)
    const coordinator = coordinatorAt(firstRoot, ports)

    const activation = coordinator.activate({ path: directory })
    coordinator.update(secondRoot, ports)
    pending.resolve({ path: directory, type: 'dir' })
    await activation

    expect(ports.revealDirectory).not.toHaveBeenCalled()
    expect(ports.openFile).not.toHaveBeenCalled()
  })

  it('lets a newer activation revoke an older request in the same workspace', async () => {
    const root = localPath('/repo')
    const first = localPath('/repo/first')
    const second = localPath('/repo/second')
    const pending = deferred<ResolveEntryResponse>()
    const ports = fixturePorts('dir')
    ports.resolveEntry.mockReturnValueOnce(pending.promise)
    const coordinator = coordinatorAt(root, ports)

    const firstActivation = coordinator.activate({ path: first })
    await coordinator.activate({ path: second })
    pending.resolve({ path: first, type: 'dir' })
    await firstActivation

    expect(ports.revealDirectory).toHaveBeenCalledOnce()
    expect(ports.revealDirectory).toHaveBeenCalledWith(second)
  })

  it.each([
    [
      'local',
      localPath('/repo'),
      localPath('/repo/docs/design.md'),
      'ENOENT: no such file',
    ],
    [
      'SSH',
      hostPath(asHostId('ssh-dev'), '/srv/repo'),
      hostPath(asHostId('ssh-dev'), '/srv/repo/docs/design.md'),
      'No such file',
    ],
  ])(
    'opens a single bare-name match in a %s workspace and preserves line/column',
    async (_label, root, resolved, missingMessage) => {
      const ports = bareNamePorts({
        results: [{ path: resolved, name: 'design.md', parentPath: 'docs' }],
        traversalTruncated: false,
        resultsTruncated: false,
      })
      ports.resolveEntry.mockRejectedValueOnce(new Error(missingMessage))
      const coordinator = coordinatorAt(root, ports)

      await coordinator.activate({
        path: hostPath(root.hostId, `${root.path}/design.md`),
        bareName: 'design.md',
        line: 24,
        column: 3,
      })

      expect(ports.searchBareName).toHaveBeenCalledWith(
        root,
        'design.md',
        expect.any(Number),
      )
      expect(ports.openFile).toHaveBeenCalledExactlyOnceWith(resolved, {
        line: 24,
        column: 3,
      })
      expect(ports.showBareNamePicker).not.toHaveBeenCalled()
    },
  )

  it('opens a bare name directly when it exists at the workspace root without searching', async () => {
    const root = localPath('/repo')
    const rootFile = localPath('/repo/design.md')
    const ports = bareNamePorts({
      results: [],
      traversalTruncated: false,
      resultsTruncated: false,
    })
    ports.resolveEntry.mockResolvedValueOnce({ path: rootFile, type: 'file' })
    const coordinator = coordinatorAt(root, ports)

    await coordinator.activate({ path: rootFile, bareName: 'design.md', line: 5 })

    expect(ports.searchBareName).not.toHaveBeenCalled()
    expect(ports.openFile).toHaveBeenCalledExactlyOnceWith(rootFile, {
      line: 5,
      column: undefined,
    })
  })

  it('shows the picker for multiple matches, opens a selected row with position, and handles dismiss', async () => {
    const root = localPath('/repo')
    const newer = localPath('/repo/packages/b/design.md')
    const older = localPath('/repo/docs/design.md')
    const ports = bareNamePorts({
      results: [
        { path: newer, name: 'design.md', parentPath: 'packages/b', mtimeMs: 2_000 },
        { path: older, name: 'design.md', parentPath: 'docs', mtimeMs: 1_000 },
      ],
      traversalTruncated: false,
      resultsTruncated: false,
    })
    ports.resolveEntry.mockRejectedValue(new Error('ENOENT: no such file'))
    const coordinator = coordinatorAt(root, ports)

    await coordinator.activate({
      path: localPath('/repo/design.md'),
      bareName: 'design.md',
      line: 12,
      column: 4,
    })

    expect(ports.openFile).not.toHaveBeenCalled()
    expect(ports.showBareNamePicker).toHaveBeenCalledExactlyOnceWith({
      bareName: 'design.md',
      root,
      incomplete: false,
      position: { line: 12, column: 4 },
      matches: [
        { path: newer, relativePath: 'packages/b/design.md' },
        { path: older, relativePath: 'docs/design.md' },
      ],
    } satisfies TerminalBareNamePickerRequest)

    coordinator.selectBareNameMatch(older)
    expect(ports.clearBareNamePicker).toHaveBeenCalledOnce()
    expect(ports.openFile).toHaveBeenCalledExactlyOnceWith(older, {
      line: 12,
      column: 4,
    })

    // Dismiss opens nothing and clears picker state.
    ports.openFile.mockClear()
    ports.clearBareNamePicker.mockClear()
    await coordinator.activate({
      path: localPath('/repo/design.md'),
      bareName: 'design.md',
    })
    coordinator.dismissBareNamePicker()
    coordinator.selectBareNameMatch(newer)
    expect(ports.clearBareNamePicker).toHaveBeenCalledOnce()
    expect(ports.openFile).not.toHaveBeenCalled()
  })

  it('falls through to the current not-found result when bare-name search finds no match', async () => {
    const root = localPath('/repo')
    const missing = localPath('/repo/nonexistent.md')
    const ports = bareNamePorts({
      results: [],
      traversalTruncated: false,
      resultsTruncated: false,
    })
    ports.resolveEntry.mockRejectedValueOnce(new Error('ENOENT: no such file'))
    const coordinator = coordinatorAt(root, ports)

    await coordinator.activate({ path: missing, bareName: 'nonexistent.md', line: 3 })

    expect(ports.showBareNamePicker).not.toHaveBeenCalled()
    expect(ports.openFile).toHaveBeenCalledExactlyOnceWith(missing, {
      line: 3,
      column: undefined,
    })
  })

  it.each([
    ['traversalTruncated', { traversalTruncated: true, resultsTruncated: false }],
    ['resultsTruncated', { traversalTruncated: false, resultsTruncated: true }],
  ])(
    'never auto-opens a single match when search is incomplete (%s)',
    async (_label, flags) => {
      const root = localPath('/repo')
      const match = localPath('/repo/docs/design.md')
      const ports = bareNamePorts({
        results: [{ path: match, name: 'design.md', parentPath: 'docs' }],
        ...flags,
      })
      ports.resolveEntry.mockRejectedValueOnce(new Error('ENOENT: no such file'))
      const coordinator = coordinatorAt(root, ports)

      await coordinator.activate({
        path: localPath('/repo/design.md'),
        bareName: 'design.md',
      })

      expect(ports.openFile).not.toHaveBeenCalled()
      expect(ports.showBareNamePicker).toHaveBeenCalledExactlyOnceWith({
        bareName: 'design.md',
        root,
        incomplete: true,
        matches: [{ path: match, relativePath: 'docs/design.md' }],
      })
    },
  )

  it.each([
    ['traversalTruncated', { traversalTruncated: true, resultsTruncated: false }],
    ['resultsTruncated', { traversalTruncated: false, resultsTruncated: true }],
  ])(
    'shows the incomplete picker instead of definitive not-found when an incomplete search returns zero matches (%s)',
    async (_label, flags) => {
      const root = localPath('/repo')
      const ports = bareNamePorts({
        results: [],
        ...flags,
      })
      ports.resolveEntry.mockRejectedValueOnce(new Error('ENOENT: no such file'))
      const coordinator = coordinatorAt(root, ports)

      await coordinator.activate({
        path: localPath('/repo/design.md'),
        bareName: 'design.md',
      })

      expect(ports.openFile).not.toHaveBeenCalled()
      expect(ports.showBareNamePicker).toHaveBeenCalledExactlyOnceWith({
        bareName: 'design.md',
        root,
        incomplete: true,
        matches: [],
      })
    },
  )

  it('does not search for non-bare relative paths or escaping symlinks', async () => {
    const root = localPath('/repo')
    const ports = bareNamePorts({
      results: [
        {
          path: localPath('/repo/docs/design.md'),
          name: 'design.md',
          parentPath: 'docs',
        },
      ],
      traversalTruncated: false,
      resultsTruncated: false,
    })
    ports.resolveEntry.mockRejectedValueOnce(new Error('ENOENT: no such file'))
    const coordinator = coordinatorAt(root, ports)

    await coordinator.activate({ path: localPath('/repo/src/index.ts') })
    expect(ports.searchBareName).not.toHaveBeenCalled()
    expect(ports.openFile).toHaveBeenCalledWith(
      localPath('/repo/src/index.ts'),
      undefined,
    )

    ports.resolveEntry.mockRejectedValueOnce(
      new Error('Path escapes the project root through a symlink'),
    )
    await coordinator.activate({
      path: localPath('/repo/design.md'),
      bareName: 'design.md',
    })
    expect(ports.searchBareName).not.toHaveBeenCalled()
    expect(ports.openFile).toHaveBeenCalledWith(localPath('/repo/design.md'), undefined)
  })

  it('rejects a late bare-name search result after workspace change and cancels it', async () => {
    const firstRoot = localPath('/repo-a')
    const secondRoot = localPath('/repo-b')
    const pendingSearch = deferred<FilenameSearchResponse>()
    const ports = bareNamePorts({
      results: [],
      traversalTruncated: false,
      resultsTruncated: false,
    })
    ports.resolveEntry.mockRejectedValueOnce(new Error('ENOENT: no such file'))
    ports.searchBareName.mockReturnValueOnce(pendingSearch.promise)
    const coordinator = coordinatorAt(firstRoot, ports)

    const activation = coordinator.activate({
      path: localPath('/repo-a/design.md'),
      bareName: 'design.md',
    })
    await vi.waitFor(() => expect(ports.searchBareName).toHaveBeenCalledOnce())
    const requestId = ports.searchBareName.mock.calls[0]![2]
    coordinator.update(secondRoot, ports)
    pendingSearch.resolve({
      results: [
        {
          path: localPath('/repo-a/docs/design.md'),
          name: 'design.md',
          parentPath: 'docs',
        },
      ],
      traversalTruncated: false,
      resultsTruncated: false,
    })
    await activation

    expect(ports.cancelBareNameSearch).toHaveBeenCalledWith(requestId)
    expect(ports.openFile).not.toHaveBeenCalled()
    expect(ports.showBareNamePicker).not.toHaveBeenCalled()
  })

  it('dismisses an open picker when workspace changes and ignores stale selection', async () => {
    const firstRoot = localPath('/repo-a')
    const secondRoot = localPath('/repo-b')
    const first = localPath('/repo-a/a/design.md')
    const second = localPath('/repo-a/b/design.md')
    const ports = bareNamePorts({
      results: [
        { path: first, name: 'design.md', parentPath: 'a' },
        { path: second, name: 'design.md', parentPath: 'b' },
      ],
      traversalTruncated: false,
      resultsTruncated: false,
    })
    ports.resolveEntry.mockRejectedValueOnce(new Error('ENOENT: no such file'))
    const coordinator = coordinatorAt(firstRoot, ports)

    await coordinator.activate({
      path: localPath('/repo-a/design.md'),
      bareName: 'design.md',
    })
    expect(ports.showBareNamePicker).toHaveBeenCalledOnce()

    coordinator.update(secondRoot, ports)
    expect(ports.clearBareNamePicker).toHaveBeenCalledOnce()

    coordinator.selectBareNameMatch(first)
    expect(ports.openFile).not.toHaveBeenCalled()
  })
})

function fixturePorts(type: 'file' | 'dir') {
  const resolveEntry = vi.fn<(path: HostPath) => Promise<ResolveEntryResponse>>((path) =>
    Promise.resolve({ path, type }),
  )
  return {
    resolveEntry,
    openFile: vi.fn(),
    revealDirectory: vi.fn(),
  } satisfies TerminalPathActivationPorts
}

function bareNamePorts(response: FilenameSearchResponse) {
  const resolveEntry = vi.fn<(path: HostPath) => Promise<ResolveEntryResponse>>((path) =>
    Promise.resolve({ path, type: 'file' }),
  )
  const searchBareName = vi.fn<
    (
      root: HostPath,
      bareName: string,
      requestId: number,
    ) => Promise<FilenameSearchResponse>
  >(() => Promise.resolve(response))
  const cancelBareNameSearch = vi.fn<(requestId: number) => void>()
  const showBareNamePicker = vi.fn<(request: TerminalBareNamePickerRequest) => void>()
  const clearBareNamePicker = vi.fn<() => void>()
  return {
    resolveEntry,
    searchBareName,
    cancelBareNameSearch,
    openFile: vi.fn(),
    revealDirectory: vi.fn(),
    showBareNamePicker,
    clearBareNamePicker,
  } satisfies TerminalPathActivationPorts
}

function coordinatorAt(root: HostPath, ports: TerminalPathActivationPorts) {
  const coordinator = new TerminalPathActivationCoordinator(ports)
  coordinator.update(root, ports)
  return coordinator
}

function deferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

it.each(['local', 'ssh-dev'])(
  'opens %s temporary candidates so the viewer can report read failures',
  async (id) => {
    const root = hostPath(asHostId(id), '/repo')
    const path = hostPath(root.hostId, '/tmp/missing.md')
    const ports = fixturePorts('file')
    const coordinator = coordinatorAt(root, ports)
    await coordinator.activate({ path })
    expect(ports.openFile).toHaveBeenCalledWith(path, undefined)
    expect(ports.resolveEntry).not.toHaveBeenCalled()
    ports.openFile.mockClear()
    await coordinator.activate({ path: hostPath(asHostId('foreign'), '/tmp/plan.md') })
    expect(ports.openFile).not.toHaveBeenCalled()
  },
)

it('invalidates a pending project classification when a temporary document is activated', async () => {
  const root = localPath('/repo')
  const pending = deferred<ResolveEntryResponse>()
  const ports = fixturePorts('file')
  ports.resolveEntry.mockReturnValueOnce(pending.promise)
  const coordinator = coordinatorAt(root, ports)
  const first = coordinator.activate({ path: localPath('/repo/old.md') })
  await coordinator.activate({ path: localPath('/tmp/plan.md') })
  pending.resolve({ path: localPath('/repo/old.md'), type: 'file' })
  await first
  expect(ports.openFile).toHaveBeenCalledOnce()
  expect(ports.openFile).toHaveBeenCalledWith(localPath('/tmp/plan.md'), undefined)
})
