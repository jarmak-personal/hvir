import { describe, expect, it, vi } from 'vitest'

import { FilenameSearchCoordinator } from '../src/main/filename-search/filename-search-coordinator'
import type { ProjectHost } from '../src/main/project-host'
import {
  asHostId,
  hostPath,
  localPath,
  type DirEntry,
  type HostConnectionState,
  type HostPath,
  type Stat,
} from '../src/shared'

const owner = { id: 7, generation: 2 }

describe('FilenameSearchCoordinator', () => {
  it('rejects stale query completion while sharing one bounded workspace scan', async () => {
    let release!: (entries: DirEntry[]) => void
    const entries = new Promise<DirEntry[]>((resolve) => {
      release = resolve
    })
    const host = fakeHost(() => entries)
    const search = coordinator()
    const first = search.search(input(host, 'alpha', 1))
    const second = search.search(input(host, 'beta', 2))
    release([
      { name: 'alpha.ts', type: 'file' },
      { name: 'beta.ts', type: 'file' },
    ])

    await expect(first).rejects.toThrow('superseded')
    await expect(second).resolves.toMatchObject({
      results: [{ name: 'beta.ts' }],
    })
    expect(host.readDirectory).toHaveBeenCalledOnce()
  })

  it('cancels owned work on revocation and host disconnect', async () => {
    const pending = new Promise<DirEntry[]>(() => undefined)
    const firstHost = fakeHost(() => pending)
    const firstCoordinator = coordinator()
    const revoked = firstCoordinator.search(input(firstHost, 'file'))
    firstCoordinator.revoke(owner)
    await expect(revoked).rejects.toThrow('superseded')

    const secondHost = fakeHost(() => pending)
    const secondCoordinator = coordinator()
    const disconnected = secondCoordinator.search(input(secondHost, 'file'))
    secondHost.disconnect()
    await expect(disconnected).rejects.toThrow('Reconnect')
  })

  it('rejects a request cancelled while root authority is still resolving', async () => {
    let resolveRoot!: (root: HostPath) => void
    const canonicalRoot = new Promise<HostPath>((resolve) => {
      resolveRoot = resolve
    })
    const host = fakeHost(() => Promise.resolve([]))
    const search = coordinator()
    const pending = search.search({ ...input(host, 'file', 5), canonicalRoot })
    search.cancel(owner, 5)
    resolveRoot(localPath('/project'))

    await expect(pending).rejects.toThrow('superseded')
    expect(host.readDirectory).not.toHaveBeenCalled()
  })

  it('does not retain cancellation state for an owner without a search', async () => {
    const host = fakeHost(() => Promise.resolve([{ name: 'file.ts', type: 'file' }]))
    const search = coordinator()
    search.cancel(owner, 5)

    await expect(search.search(input(host, 'file', 5))).resolves.toMatchObject({
      results: [{ name: 'file.ts' }],
    })
  })

  it('reports disconnected hosts as unavailable and invalidates on refresh', async () => {
    const host = fakeHost(() => Promise.resolve([{ name: 'file.ts', type: 'file' }]))
    const search = coordinator()
    await search.search(input(host, 'file', 1))
    await search.search(input(host, 'file', 2))
    expect(host.readDirectory).toHaveBeenCalledOnce()
    await search.search({ ...input(host, 'file', 3), refreshVersion: 2 })
    expect(host.readDirectory).toHaveBeenCalledTimes(2)
    host.disconnect()
    await expect(search.search(input(host, 'file', 4))).rejects.toThrow('Reconnect')
  })

  it('matches exact bare names case-insensitively, skips stat for single match, and respects ignore filter', async () => {
    const host = fakeTreeHost(
      {
        '/project': [
          { name: 'docs', type: 'dir' },
          { name: 'dist', type: 'dir' },
        ],
        '/project/docs': [
          { name: 'Design.MD', type: 'file' },
          { name: 'design.md.bak', type: 'file' },
        ],
        '/project/dist': [{ name: 'design.md', type: 'file' }],
      },
      new Map(),
    )
    const search = new FilenameSearchCoordinator({
      ignoredPaths: (_root, paths) =>
        Promise.resolve(new Set(paths.filter((path) => path.startsWith('dist')))),
    })

    const result = await search.search({
      ...input(host, 'design.md', 1),
      gitIgnoreAvailable: true,
      consumer: 'terminal-link',
      exactName: true,
      sortByMtime: true,
    })

    expect(result.results.map((entry) => entry.path.path)).toEqual([
      '/project/docs/Design.MD',
    ])
    expect(host.statSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['local', localPath('/project')],
    ['SSH', hostPath(asHostId('ssh-dev'), '/srv/project')],
  ])(
    'sorts multi-match exact results by bounded stat mtime descending for %s hosts',
    async (_label, root) => {
      const mtimes = new Map<string, number | Error>([
        [`${root.path}/a/design.md`, 1_000],
        [`${root.path}/b/design.md`, 5_000],
        [`${root.path}/c/design.md`, new Error('EACCES')],
        [`${root.path}/d/Design.md`, 3_000],
      ])
      const host = fakeTreeHost(
        {
          [root.path]: [
            { name: 'a', type: 'dir' },
            { name: 'b', type: 'dir' },
            { name: 'c', type: 'dir' },
            { name: 'd', type: 'dir' },
          ],
          [`${root.path}/a`]: [{ name: 'design.md', type: 'file' }],
          [`${root.path}/b`]: [{ name: 'design.md', type: 'file' }],
          [`${root.path}/c`]: [{ name: 'design.md', type: 'file' }],
          [`${root.path}/d`]: [{ name: 'Design.md', type: 'file' }],
        },
        mtimes,
        root.hostId,
      )
      const search = coordinator()

      const result = await search.search({
        owner,
        host,
        root,
        canonicalRoot: root,
        query: 'design.md',
        includeIgnored: false,
        gitIgnoreAvailable: false,
        refreshVersion: 1,
        requestId: 1,
        consumer: 'terminal-link',
        exactName: true,
        sortByMtime: true,
      })

      expect(result.results.map((entry) => `${entry.parentPath}/${entry.name}`)).toEqual([
        'b/design.md',
        'd/Design.md',
        'a/design.md',
        'c/design.md',
      ])
      expect(host.statSpy).toHaveBeenCalledTimes(4)
    },
  )

  it('keeps tree and terminal-link request sequences independent while sharing one workspace index', async () => {
    const host = fakeHost(() => Promise.resolve([{ name: 'design.md', type: 'file' }]))
    const search = coordinator()

    await search.search(input(host, 'design', 5))
    const terminalResult = await search.search({
      ...input(host, 'design.md', 1),
      consumer: 'terminal-link',
      exactName: true,
      sortByMtime: true,
    })

    expect(terminalResult.results.map((entry) => entry.path.path)).toEqual([
      '/project/design.md',
    ])
    expect(host.readDirectory).toHaveBeenCalledOnce()
  })

  it('keeps concurrent scans with different index keys isolated across consumers', async () => {
    const releases: Array<(entries: DirEntry[]) => void> = []
    const host = fakeHost(
      () =>
        new Promise<DirEntry[]>((resolve) => {
          releases.push(resolve)
        }),
    )
    const search = new FilenameSearchCoordinator({
      ignoredPaths: (_root, paths) =>
        Promise.resolve(new Set(paths.filter((path) => path === 'ignored.md'))),
    })

    const treeSearch = search.search({
      ...input(host, 'ignored', 1),
      includeIgnored: true,
      gitIgnoreAvailable: true,
      consumer: 'tree',
    })
    const terminalSearch = search.search({
      ...input(host, 'design.md', 1),
      includeIgnored: false,
      gitIgnoreAvailable: true,
      consumer: 'terminal-link',
      exactName: true,
      sortByMtime: true,
    })

    await vi.waitFor(() => expect(releases).toHaveLength(2))
    releases[0]!([
      { name: 'ignored.md', type: 'file' },
      { name: 'design.md', type: 'file' },
    ])
    releases[1]!([
      { name: 'ignored.md', type: 'file' },
      { name: 'design.md', type: 'file' },
    ])

    await expect(treeSearch).resolves.toMatchObject({
      results: [{ name: 'ignored.md' }],
    })
    await expect(terminalSearch).resolves.toMatchObject({
      results: [{ name: 'design.md' }],
    })

    // Cancelling one consumer's different-key scan does not abort the other consumer's scan.
    const nextReleases: Array<(entries: DirEntry[]) => void> = []
    const secondHost = fakeHost(
      () =>
        new Promise<DirEntry[]>((resolve) => {
          nextReleases.push(resolve)
        }),
    )
    const cancelledTree = search.search({
      ...input(secondHost, 'ignored', 2),
      includeIgnored: true,
      gitIgnoreAvailable: true,
      refreshVersion: 2,
      consumer: 'tree',
    })
    const survivingTerminal = search.search({
      ...input(secondHost, 'design.md', 2),
      includeIgnored: false,
      gitIgnoreAvailable: true,
      refreshVersion: 2,
      consumer: 'terminal-link',
      exactName: true,
      sortByMtime: true,
    })

    await vi.waitFor(() => expect(nextReleases).toHaveLength(2))
    search.cancel(owner, 2, 'tree')
    nextReleases[0]!([{ name: 'ignored.md', type: 'file' }])
    nextReleases[1]!([{ name: 'design.md', type: 'file' }])

    await expect(cancelledTree).rejects.toThrow()
    await expect(survivingTerminal).resolves.toMatchObject({
      results: [{ name: 'design.md' }],
    })
  })

  it('refreshes once when a cached index has no exact bare-name match', async () => {
    let entries: DirEntry[] = [{ name: 'old.md', type: 'file' }]
    const host = fakeHost(() => Promise.resolve(entries))
    const search = coordinator()

    await search.search(input(host, 'old', 1))
    entries = [
      { name: 'old.md', type: 'file' },
      { name: 'fresh.md', type: 'file' },
    ]
    const result = await search.search({
      ...input(host, 'fresh.md', 1),
      consumer: 'terminal-link',
      exactName: true,
      sortByMtime: true,
    })

    expect(result.results.map((entry) => entry.path.path)).toEqual(['/project/fresh.md'])
    expect(host.readDirectory).toHaveBeenCalledTimes(2)
  })

  it('rejects late bounded stat completion after owner revocation', async () => {
    let releaseStat!: (stat: Stat) => void
    const pendingStat = new Promise<Stat>((resolve) => {
      releaseStat = resolve
    })
    const host = fakeTreeHost(
      {
        '/project': [
          { name: 'a', type: 'dir' },
          { name: 'b', type: 'dir' },
        ],
        '/project/a': [{ name: 'design.md', type: 'file' }],
        '/project/b': [{ name: 'design.md', type: 'file' }],
      },
      new Map(),
      localPath('/').hostId,
      () => pendingStat,
    )
    const search = coordinator()
    const pending = search.search({
      ...input(host, 'design.md', 1),
      consumer: 'terminal-link',
      exactName: true,
      sortByMtime: true,
    })
    await vi.waitFor(() => expect(host.statSpy).toHaveBeenCalled())
    search.revoke(owner)
    releaseStat({ type: 'file', size: 1, mtimeMs: 100, mode: 0o644 })

    await expect(pending).rejects.toThrow('superseded')
  })
})

function coordinator(): FilenameSearchCoordinator {
  return new FilenameSearchCoordinator({
    ignoredPaths: () => Promise.resolve(new Set()),
  })
}

function input(host: ProjectHost, query: string, requestId = 1) {
  const root = localPath('/project')
  return {
    owner,
    host,
    root,
    canonicalRoot: root,
    query,
    includeIgnored: false,
    gitIgnoreAvailable: false,
    refreshVersion: 1,
    requestId,
  }
}

function fakeHost(read: () => Promise<DirEntry[]>): ProjectHost & {
  readDirectory: ReturnType<typeof vi.fn<() => Promise<DirEntry[]>>>
  disconnect(): void
} {
  let connectionState: HostConnectionState = 'connected'
  const listeners = new Set<(state: HostConnectionState) => void>()
  const readDirectory = vi.fn(read)
  return {
    hostId: localPath('/').hostId,
    get connectionState() {
      return connectionState
    },
    watchTier: 'native',
    readdir: readDirectory,
    readDirectory,
    realpath: (path: HostPath) => Promise.resolve(path),
    stat: () => Promise.resolve({ type: 'file', size: 0, mtimeMs: 0, mode: 0 }),
    onConnectionState: (listener: (state: HostConnectionState) => void) => {
      listeners.add(listener)
      listener(connectionState)
      return () => listeners.delete(listener)
    },
    disconnect() {
      connectionState = 'disconnected'
      for (const listener of listeners) listener(connectionState)
    },
  } as unknown as ProjectHost & {
    readDirectory: ReturnType<typeof vi.fn<() => Promise<DirEntry[]>>>
    disconnect(): void
  }
}

function fakeTreeHost(
  tree: Record<string, DirEntry[]>,
  mtimes: ReadonlyMap<string, number | Error>,
  hostId = localPath('/').hostId,
  statOverride?: (path: HostPath) => Promise<Stat>,
): ProjectHost & {
  statSpy: ReturnType<typeof vi.fn<(path: HostPath) => Promise<Stat>>>
} {
  const connectionState: HostConnectionState = 'connected'
  const listeners = new Set<(state: HostConnectionState) => void>()
  const statSpy = vi.fn<(path: HostPath) => Promise<Stat>>((path) => {
    if (statOverride) return statOverride(path)
    const entry = mtimes.get(path.path)
    if (entry instanceof Error) return Promise.reject(entry)
    return Promise.resolve({ type: 'file', size: 10, mtimeMs: entry ?? 0, mode: 0o644 })
  })
  return {
    hostId,
    get connectionState() {
      return connectionState
    },
    watchTier: 'native',
    readdir: (path: HostPath) => Promise.resolve(tree[path.path] ?? []),
    realpath: (path: HostPath) => Promise.resolve(path),
    stat: statSpy,
    statSpy,
    onConnectionState: (listener: (state: HostConnectionState) => void) => {
      listeners.add(listener)
      listener(connectionState)
      return () => listeners.delete(listener)
    },
  } as unknown as ProjectHost & {
    statSpy: ReturnType<typeof vi.fn<(path: HostPath) => Promise<Stat>>>
  }
}
