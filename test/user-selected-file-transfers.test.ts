import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ExternalFileGrantRegistry,
  ProjectFileOperationCoordinator,
} from '../src/main/project-file-operations'
import {
  LocalHost,
  type ProjectFileTransferPort,
  type ProjectHost,
} from '../src/main/project-host'
import {
  asHostId,
  containsHostPath,
  hostPath,
  joinHostPath,
  localPath,
  type HostConnectionState,
  type HostPath,
  type ProjectFileOperationProgress,
  type ProjectFileOperationResult,
} from '../src/shared'

const owner = { id: 21, generation: 5 }
const remoteHostId = asHostId('ssh:transfer-fixture')

describe('user-selected file transfers through coordinator (ADR-101)', () => {
  let directory: string
  let localProjectDir: string
  let remoteBackingDir: string
  let localHost: LocalHost
  let coordinator: ProjectFileOperationCoordinator | undefined

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'hvir-transfers-')))
    localProjectDir = join(directory, 'local-project')
    remoteBackingDir = join(directory, 'remote-project')
    await Promise.all([mkdir(localProjectDir), mkdir(remoteBackingDir)])
    localHost = new LocalHost({ trashItem: (path) => rm(path.path, { recursive: true }) })
  })

  afterEach(async () => {
    await coordinator?.dispose()
    coordinator = undefined
    await localHost.dispose()
    await rm(directory, { recursive: true, force: true })
  })

  function setup(options: { readonly downloadDirectory?: string } = {}) {
    let rendererCurrent = true
    let workspaceOpen = true
    let remoteConnection: HostConnectionState = 'connected'
    const revokers = new Set<() => void>()
    const connectionListeners = new Set<(state: HostConnectionState) => void>()

    const localRoot = localPath(localProjectDir)
    const remoteRoot = hostPath(remoteHostId, '/srv/remote-project')
    const remoteHost = createRemoteHostProxy(
      localHost,
      localPath(remoteBackingDir),
      remoteRoot,
      () => remoteConnection,
      connectionListeners,
    )

    const externalFiles = new ExternalFileGrantRegistry({
      sourceHost: localHost,
      registeredRoots: () => [localRoot],
      resources: {
        isRendererCurrent: () => rendererCurrent,
        registerGrant(_owner, _id, revoke) {
          revokers.add(revoke)
          return {
            release: () => {
              revokers.delete(revoke)
            },
          }
        },
      },
    })

    const picker = {
      pick: vi
        .fn<() => Promise<string | undefined>>()
        .mockResolvedValue(options.downloadDirectory ?? localProjectDir),
    }

    coordinator = new ProjectFileOperationCoordinator({
      localHost,
      downloadPicker: picker,
      externalFiles,
      resolveWorkspace: (root) => {
        if (!workspaceOpen) return undefined
        if (root.hostId === localRoot.hostId && root.path === localRoot.path) {
          return {
            projectId: 'proj-local',
            workspaceId: 'ws-local',
            root: localRoot,
            host: localHost,
          }
        }
        if (root.hostId === remoteRoot.hostId && root.path === remoteRoot.path) {
          return {
            projectId: 'proj-ssh',
            workspaceId: 'ws-ssh',
            root: remoteRoot,
            host: remoteHost,
          }
        }
        return undefined
      },
      resources: {
        isRendererCurrent: () => rendererCurrent,
        registerOperation(_owner, _root, _id, revoke) {
          revokers.add(revoke)
          return {
            release: () => {
              revokers.delete(revoke)
            },
          }
        },
      },
    })

    return {
      coordinator,
      localRoot,
      remoteRoot,
      remoteHost,
      picker,
      revokeRenderer() {
        rendererCurrent = false
        for (const revoke of [...revokers]) revoke()
      },
      closeWorkspaces() {
        workspaceOpen = false
        for (const revoke of [...revokers]) revoke()
      },
      disconnectRemote() {
        remoteConnection = 'disconnected'
        for (const listener of connectionListeners) listener(remoteConnection)
      },
    }
  }

  it('uploads selected files (including HTML) and directories from a local registered project to an SSH project', async () => {
    const f = setup()
    const htmlFile = join(localProjectDir, 'report.html')
    const folder = join(localProjectDir, 'assets')
    await writeFile(htmlFile, '<!doctype html><h1>Report</h1>')
    await mkdir(join(folder, 'nested'), { recursive: true })
    await writeFile(join(folder, 'nested', 'app.js'), 'console.log(1)\n')

    const grant = await f.coordinator.acquireDropped(owner, [htmlFile, folder])
    expect(grant.outcome).toBe('available')
    if (grant.outcome !== 'available') throw new Error('expected grant')

    const { result } = await runOperation((publish) =>
      f.coordinator.copyExternal({
        owner,
        workspaceRoot: f.remoteRoot,
        destinationDirectory: f.remoteRoot,
        grantId: grant.grant.grantId,
        grantGeneration: grant.grant.generation,
        publish,
      }),
    )

    expect(result.outcome).toBe('completed')
    expect(result.items).toMatchObject([
      { status: 'completed', effect: 'copied-file' },
      { status: 'completed', effect: 'copied-directory' },
    ])
    expect(await readFile(join(remoteBackingDir, 'report.html'), 'utf8')).toBe(
      '<!doctype html><h1>Report</h1>',
    )
    expect(
      await readFile(join(remoteBackingDir, 'assets', 'nested', 'app.js'), 'utf8'),
    ).toBe('console.log(1)\n')
    expect(await readdir(remoteBackingDir)).toEqual(['assets', 'report.html'])
  })

  it('downloads selected files and directories from an SSH project into a registered local project', async () => {
    const f = setup({ downloadDirectory: localProjectDir })
    await writeFile(join(remoteBackingDir, 'artifact.html'), '<p>remote</p>')
    await mkdir(join(remoteBackingDir, 'bundle', 'sub'), { recursive: true })
    await writeFile(join(remoteBackingDir, 'bundle', 'sub', 'data.json'), '{"ok":true}')

    const fileRun = await runOperation((publish) =>
      f.coordinator.download({
        owner,
        workspaceRoot: f.remoteRoot,
        source: joinHostPath(f.remoteRoot, 'artifact.html'),
        publish,
      }),
    )
    expect(fileRun.result.items).toMatchObject([
      { status: 'completed', effect: 'copied-file' },
    ])
    expect(await readFile(join(localProjectDir, 'artifact.html'), 'utf8')).toBe(
      '<p>remote</p>',
    )

    const dirRun = await runOperation((publish) =>
      f.coordinator.download({
        owner,
        workspaceRoot: f.remoteRoot,
        source: joinHostPath(f.remoteRoot, 'bundle'),
        publish,
      }),
    )
    expect(dirRun.result.items).toMatchObject([
      { status: 'completed', effect: 'copied-directory' },
    ])
    expect(
      await readFile(join(localProjectDir, 'bundle', 'sub', 'data.json'), 'utf8'),
    ).toBe('{"ok":true}')
  })

  it('blocks same-host self-copy, copy-into-self, and destination-contains-source without prompting', async () => {
    const f = setup()
    const file = join(localProjectDir, 'same.html')
    const folder = join(localProjectDir, 'folder')
    const nested = join(folder, 'nested')
    const nestedSame = join(nested, 'folder')
    const siblingTarget = join(localProjectDir, 'other')
    await writeFile(file, 'original')
    await mkdir(nestedSame, { recursive: true })
    await writeFile(join(nestedSame, 'deep.txt'), 'deep')
    await mkdir(siblingTarget)

    const grant1 = await f.coordinator.acquireDropped(owner, [file, nestedSame])
    if (grant1.outcome !== 'available') throw new Error('expected grant')
    const run1 = await runOperation((publish) =>
      f.coordinator.copyExternal({
        owner,
        workspaceRoot: f.localRoot,
        destinationDirectory: f.localRoot,
        grantId: grant1.grant.grantId,
        grantGeneration: grant1.grant.generation,
        publish,
      }),
    )
    expect(run1.events.some((event) => event.phase === 'awaiting-conflict')).toBe(false)
    expect(run1.result.items).toMatchObject([
      { status: 'skipped', effect: 'none' },
      { status: 'skipped', effect: 'none' },
    ])
    expect(run1.result.items[0]?.reason).toContain('itself')
    expect(run1.result.items[1]?.reason).toContain('contains the selected source')
    expect(await readFile(file, 'utf8')).toBe('original')

    const grant2 = await f.coordinator.acquireDropped(owner, [folder])
    if (grant2.outcome !== 'available') throw new Error('expected grant')
    const run2 = await runOperation((publish) =>
      f.coordinator.copyExternal({
        owner,
        workspaceRoot: f.localRoot,
        destinationDirectory: localPath(nested),
        grantId: grant2.grant.grantId,
        grantGeneration: grant2.grant.generation,
        publish,
      }),
    )
    expect(run2.events.some((event) => event.phase === 'awaiting-conflict')).toBe(false)
    expect(run2.result.items).toMatchObject([{ status: 'skipped', effect: 'none' }])
    expect(run2.result.items[0]?.reason).toContain('descendants')

    const grant3 = await f.coordinator.acquireDropped(owner, [file])
    if (grant3.outcome !== 'available') throw new Error('expected grant')
    const run3 = await runOperation((publish) =>
      f.coordinator.copyExternal({
        owner,
        workspaceRoot: f.localRoot,
        destinationDirectory: localPath(siblingTarget),
        grantId: grant3.grant.grantId,
        grantGeneration: grant3.grant.generation,
        publish,
      }),
    )
    expect(run3.result.items).toMatchObject([
      { status: 'completed', effect: 'copied-file' },
    ])
    expect(await readFile(join(siblingTarget, 'same.html'), 'utf8')).toBe('original')
  })

  it('asks per conflict in a batch (Replace, Skip, Cancel) and replaces directories cleanly without merging', async () => {
    const f = setup()
    const dirSrc = join(localProjectDir, 'dir')
    const skipSrc = join(localProjectDir, 'keep.txt')
    const cleanSrc = join(localProjectDir, 'fresh.txt')
    await mkdir(dirSrc)
    await writeFile(join(dirSrc, 'new.txt'), 'new')
    await writeFile(skipSrc, 'incoming-keep')
    await writeFile(cleanSrc, 'fresh')

    await mkdir(join(remoteBackingDir, 'dir'))
    await writeFile(join(remoteBackingDir, 'dir', 'stale.txt'), 'stale')
    await writeFile(join(remoteBackingDir, 'keep.txt'), 'existing-keep')

    const grant = await f.coordinator.acquireDropped(owner, [dirSrc, skipSrc, cleanSrc])
    if (grant.outcome !== 'available') throw new Error('expected grant')

    const decisions: string[] = []
    const run = await runOperation(
      (publish) =>
        f.coordinator.copyExternal({
          owner,
          workspaceRoot: f.remoteRoot,
          destinationDirectory: f.remoteRoot,
          grantId: grant.grant.grantId,
          grantGeneration: grant.grant.generation,
          publish,
        }),
      (event) => {
        if (event.phase !== 'awaiting-conflict' || !event.conflict) return
        decisions.push(event.conflict.name)
        const decision = event.conflict.name === 'dir' ? 'replace' : 'skip'
        f.coordinator.resolveConflict(
          owner,
          event.operationId,
          event.generation,
          event.conflict.conflictId,
          decision,
        )
      },
    )

    expect(decisions).toEqual(['dir', 'keep.txt'])
    expect(run.result.items).toMatchObject([
      { status: 'completed', effect: 'copied-directory' },
      { status: 'skipped', effect: 'none', reason: 'Skipped existing destination' },
      { status: 'completed', effect: 'copied-file' },
    ])
    expect(await readdir(join(remoteBackingDir, 'dir'))).toEqual(['new.txt'])
    expect(await readFile(join(remoteBackingDir, 'keep.txt'), 'utf8')).toBe(
      'existing-keep',
    )
    expect(await readFile(join(remoteBackingDir, 'fresh.txt'), 'utf8')).toBe('fresh')
    await vi.waitFor(async () => {
      expect(await readdir(remoteBackingDir)).toEqual(['dir', 'fresh.txt', 'keep.txt'])
    })
  })

  it('settles replacement promptly without blocking on slow backup removal and releases workspace capacity', async () => {
    const f = setup()
    const incomingDir = join(localProjectDir, 'replace-dir')
    const followUpFile = join(localProjectDir, 'followup.txt')
    await mkdir(incomingDir)
    await writeFile(join(incomingDir, 'new.txt'), 'new-content')
    await writeFile(followUpFile, 'follow-up')
    await mkdir(join(remoteBackingDir, 'replace-dir'))
    await writeFile(join(remoteBackingDir, 'replace-dir', 'old.txt'), 'old-content')

    let releaseBackupRemoval!: () => void
    const backupRemovalGate = new Promise<void>((resolve) => {
      releaseBackupRemoval = resolve
    })
    let backupRemovalStarted!: () => void
    const backupStarted = new Promise<void>((resolve) => {
      backupRemovalStarted = resolve
    })
    const originalRemoveFile = f.remoteHost.removeFile.bind(f.remoteHost)
    f.remoteHost.removeFile = async (path, opts) => {
      if (path.path.includes('.hvir-import-replace-')) {
        backupRemovalStarted()
        await backupRemovalGate
      }
      return originalRemoveFile(path, opts)
    }

    const grant = await f.coordinator.acquireDropped(owner, [incomingDir])
    if (grant.outcome !== 'available') throw new Error('expected grant')
    const run = await runOperation(
      (publish) =>
        f.coordinator.copyExternal({
          owner,
          workspaceRoot: f.remoteRoot,
          destinationDirectory: f.remoteRoot,
          grantId: grant.grant.grantId,
          grantGeneration: grant.grant.generation,
          publish,
        }),
      (event) => {
        if (event.phase === 'awaiting-conflict' && event.conflict) {
          f.coordinator.resolveConflict(
            owner,
            event.operationId,
            event.generation,
            event.conflict.conflictId,
            'replace',
          )
        }
      },
    )

    // Replacement settles immediately while backup removal is still gated!
    expect(run.result.items).toMatchObject([
      { status: 'completed', effect: 'copied-directory' },
    ])
    expect(await readdir(join(remoteBackingDir, 'replace-dir'))).toEqual(['new.txt'])
    await backupStarted

    // Workspace operation slot is already free for a follow-up upload!
    const followUpGrant = await f.coordinator.acquireDropped(owner, [followUpFile])
    if (followUpGrant.outcome !== 'available') throw new Error('expected grant')
    const followUpRun = await runOperation((publish) =>
      f.coordinator.copyExternal({
        owner,
        workspaceRoot: f.remoteRoot,
        destinationDirectory: f.remoteRoot,
        grantId: followUpGrant.grant.grantId,
        grantGeneration: followUpGrant.grant.generation,
        publish,
      }),
    )
    expect(followUpRun.result.items).toMatchObject([
      { status: 'completed', effect: 'copied-file' },
    ])

    // Unblock background cleanup and prove ProjectFileStagingCleanup removes the backup cleanly.
    releaseBackupRemoval()
    await vi.waitFor(async () => {
      expect(await readdir(remoteBackingDir)).toEqual(['followup.txt', 'replace-dir'])
    })
  })

  it('preserves earlier completed batch items when the user cancels a later conflict', async () => {
    const f = setup()
    const first = join(localProjectDir, 'one.txt')
    const second = join(localProjectDir, 'two.txt')
    const third = join(localProjectDir, 'three.txt')
    await Promise.all([
      writeFile(first, 'one'),
      writeFile(second, 'two-new'),
      writeFile(third, 'three'),
      writeFile(join(remoteBackingDir, 'two.txt'), 'two-old'),
    ])
    const grant = await f.coordinator.acquireDropped(owner, [first, second, third])
    if (grant.outcome !== 'available') throw new Error('expected grant')

    const run = await runOperation(
      (publish) =>
        f.coordinator.copyExternal({
          owner,
          workspaceRoot: f.remoteRoot,
          destinationDirectory: f.remoteRoot,
          grantId: grant.grant.grantId,
          grantGeneration: grant.grant.generation,
          publish,
        }),
      (event) => {
        if (event.phase !== 'awaiting-conflict' || !event.conflict) return
        f.coordinator.resolveConflict(
          owner,
          event.operationId,
          event.generation,
          event.conflict.conflictId,
          'cancel',
        )
      },
    )

    expect(run.result.items).toMatchObject([
      { status: 'completed', effect: 'copied-file' },
      { status: 'cancelled', effect: 'none' },
      { status: 'cancelled', effect: 'none' },
    ])
    expect(await readFile(join(remoteBackingDir, 'one.txt'), 'utf8')).toBe('one')
    expect(await readFile(join(remoteBackingDir, 'two.txt'), 'utf8')).toBe('two-old')
    expect(await readdir(remoteBackingDir)).toEqual(['one.txt', 'two.txt'])
  })

  it('continues skipping symbolic links clearly while copying unrelated sibling items', async () => {
    const f = setup()
    const good = join(localProjectDir, 'good.txt')
    const treeWithLink = join(localProjectDir, 'linked-dir')
    await writeFile(good, 'good')
    await mkdir(treeWithLink)
    await writeFile(join(treeWithLink, 'ok.txt'), 'ok')
    await symlink(good, join(treeWithLink, 'sym.txt'))

    const grant = await f.coordinator.acquireDropped(owner, [treeWithLink, good])
    if (grant.outcome !== 'available') throw new Error('expected grant')

    const run = await runOperation((publish) =>
      f.coordinator.copyExternal({
        owner,
        workspaceRoot: f.remoteRoot,
        destinationDirectory: f.remoteRoot,
        grantId: grant.grant.grantId,
        grantGeneration: grant.grant.generation,
        publish,
      }),
    )

    expect(run.result.items).toMatchObject([
      { status: 'skipped', effect: 'none' },
      { status: 'completed', effect: 'copied-file' },
    ])
    expect(run.result.items[0]?.reason).toContain(
      'Symbolic links are unsupported at sym.txt',
    )
    expect(await readdir(remoteBackingDir)).toEqual(['good.txt'])
  })

  it('lifts the depth-32 cap for user-selected uploads and downloads', async () => {
    const f = setup()
    let current = join(localProjectDir, 'deep-tree')
    await mkdir(current)
    for (let depth = 1; depth <= 40; depth += 1) {
      current = join(current, `d${depth}`)
      await mkdir(current)
    }
    await writeFile(join(current, 'leaf.txt'), 'depth-40-payload')

    const grant = await f.coordinator.acquireDropped(owner, [
      join(localProjectDir, 'deep-tree'),
    ])
    if (grant.outcome !== 'available') throw new Error('expected grant')

    const run = await runOperation((publish) =>
      f.coordinator.copyExternal({
        owner,
        workspaceRoot: f.remoteRoot,
        destinationDirectory: f.remoteRoot,
        grantId: grant.grant.grantId,
        grantGeneration: grant.grant.generation,
        publish,
      }),
    )

    expect(run.result.items).toMatchObject([
      { status: 'completed', effect: 'copied-directory' },
    ])
    const leafSegments = Array.from({ length: 40 }, (_, idx) => `d${idx + 1}`)
    expect(
      await readFile(
        join(remoteBackingDir, 'deep-tree', ...leafSegments, 'leaf.txt'),
        'utf8',
      ),
    ).toBe('depth-40-payload')
  })

  it('lifts the ten-minute wall-clock cap for user-selected transfers while preserving cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const f = setup()
      const sourcePath = join(localProjectDir, 'slow-upload.bin')
      await writeFile(sourcePath, 'slow-bytes')

      let releaseWrite!: () => void
      const writePaused = new Promise<void>((resolve) => {
        releaseWrite = resolve
      })
      let writeEntered!: () => void
      const entered = new Promise<void>((resolve) => {
        writeEntered = resolve
      })

      const originalWrite = f.remoteHost.fileTransfer!.writeFileChunksExclusive.bind(
        f.remoteHost.fileTransfer,
      )
      f.remoteHost.fileTransfer!.writeFileChunksExclusive = async (
        path,
        chunks,
        opts,
      ) => {
        writeEntered()
        await writePaused
        return originalWrite(path, chunks, opts)
      }

      const grant = await f.coordinator.acquireDropped(owner, [sourcePath])
      if (grant.outcome !== 'available') throw new Error('expected grant')

      const runPromise = runOperation((publish) =>
        f.coordinator.copyExternal({
          owner,
          workspaceRoot: f.remoteRoot,
          destinationDirectory: f.remoteRoot,
          grantId: grant.grant.grantId,
          grantGeneration: grant.grant.generation,
          publish,
        }),
      )

      await vi.advanceTimersByTimeAsync(10)
      await entered
      await vi.advanceTimersByTimeAsync(15 * 60 * 1_000)
      releaseWrite()

      const run = await runPromise
      expect(run.result.items).toMatchObject([
        { status: 'completed', effect: 'copied-file' },
      ])
      expect(await readFile(join(remoteBackingDir, 'slow-upload.bin'), 'utf8')).toBe(
        'slow-bytes',
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['closeWorkspaces', 'disconnectRemote'] as const)(
    'aborts a pending conflict wait cleanly on %s without modifying the destination',
    async (retire) => {
      const f = setup()
      const src = join(localProjectDir, 'wait.txt')
      await writeFile(src, 'incoming')
      await writeFile(join(remoteBackingDir, 'wait.txt'), 'untouched')
      const grant = await f.coordinator.acquireDropped(owner, [src])
      if (grant.outcome !== 'available') throw new Error('expected grant')

      const run = await runOperation(
        (publish) =>
          f.coordinator.copyExternal({
            owner,
            workspaceRoot: f.remoteRoot,
            destinationDirectory: f.remoteRoot,
            grantId: grant.grant.grantId,
            grantGeneration: grant.grant.generation,
            publish,
          }),
        (event) => {
          if (event.phase === 'awaiting-conflict') f[retire]()
        },
      )

      expect(run.result.items).toMatchObject([{ status: 'cancelled', effect: 'none' }])
      expect(await readFile(join(remoteBackingDir, 'wait.txt'), 'utf8')).toBe('untouched')
    },
  )

  it('validates conflict resolution identity and rejects stale or invalid decisions', async () => {
    const f = setup()
    const src = join(localProjectDir, 'auth.txt')
    await writeFile(src, 'incoming')
    await writeFile(join(remoteBackingDir, 'auth.txt'), 'existing')
    const grant = await f.coordinator.acquireDropped(owner, [src])
    if (grant.outcome !== 'available') throw new Error('expected grant')

    const run = await runOperation(
      (publish) =>
        f.coordinator.copyExternal({
          owner,
          workspaceRoot: f.remoteRoot,
          destinationDirectory: f.remoteRoot,
          grantId: grant.grant.grantId,
          grantGeneration: grant.grant.generation,
          publish,
        }),
      (event) => {
        if (event.phase !== 'awaiting-conflict' || !event.conflict) return
        const { conflictId } = event.conflict
        expect(
          f.coordinator.resolveConflict(
            { id: owner.id, generation: owner.generation + 1 },
            event.operationId,
            event.generation,
            conflictId,
            'replace',
          ),
        ).toBe(false)
        expect(
          f.coordinator.resolveConflict(
            owner,
            event.operationId,
            event.generation,
            'wrong-conflict',
            'replace',
          ),
        ).toBe(false)
        expect(() =>
          f.coordinator.resolveConflict(
            owner,
            event.operationId,
            event.generation,
            conflictId,
            'merge' as never,
          ),
        ).toThrow('Invalid project file conflict decision')
        expect(
          f.coordinator.resolveConflict(
            owner,
            event.operationId,
            event.generation,
            conflictId,
            'skip',
          ),
        ).toBe(true)
        expect(
          f.coordinator.resolveConflict(
            owner,
            event.operationId,
            event.generation,
            conflictId,
            'replace',
          ),
        ).toBe(false)
      },
    )
    expect(run.result.items).toMatchObject([{ status: 'skipped', effect: 'none' }])
    expect(await readFile(join(remoteBackingDir, 'auth.txt'), 'utf8')).toBe('existing')
  })
})

async function runOperation(
  start: (publish: (event: ProjectFileOperationProgress) => void) => Promise<unknown>,
  onEvent?: (event: ProjectFileOperationProgress) => void,
): Promise<{
  readonly events: readonly ProjectFileOperationProgress[]
  readonly result: ProjectFileOperationResult
}> {
  const events: ProjectFileOperationProgress[] = []
  let settle!: (result: ProjectFileOperationResult) => void
  const done = new Promise<ProjectFileOperationResult>((resolve) => {
    settle = resolve
  })
  await start((event) => {
    events.push(event)
    onEvent?.(event)
    if (event.phase === 'completed' && event.result) settle(event.result)
  })
  return { events, result: await done }
}

function createRemoteHostProxy(
  localHost: LocalHost,
  backingRoot: HostPath,
  remoteRoot: HostPath,
  getConnection: () => HostConnectionState,
  connectionListeners: Set<(state: HostConnectionState) => void>,
): ProjectHost {
  const toLocal = (path: HostPath): HostPath => {
    if (!containsHostPath(remoteRoot, path)) {
      throw new Error(`Remote fixture path escaped root: ${path.path}`)
    }
    const suffix = path.path.slice(remoteRoot.path.length).replace(/^\//, '')
    return suffix ? joinHostPath(backingRoot, suffix) : backingRoot
  }
  const toRemote = (path: HostPath): HostPath => {
    if (!containsHostPath(backingRoot, path)) {
      throw new Error(`Backing path escaped root: ${path.path}`)
    }
    const suffix = path.path.slice(backingRoot.path.length).replace(/^\//, '')
    return suffix ? joinHostPath(remoteRoot, suffix) : remoteRoot
  }
  const transfer: ProjectFileTransferPort = {
    readFileChunks: (path, opts) =>
      localHost.fileTransfer.readFileChunks(toLocal(path), opts),
    writeFileChunksExclusive: (path, chunks, opts) =>
      localHost.fileTransfer.writeFileChunksExclusive(toLocal(path), chunks, opts),
    setMetadata: (path, opts) => localHost.fileTransfer.setMetadata(toLocal(path), opts),
    renameNoReplace: (source, destination, opts) =>
      localHost.fileTransfer.renameNoReplace(toLocal(source), toLocal(destination), opts),
    removeDirectory: (path, opts) =>
      localHost.fileTransfer.removeDirectory(toLocal(path), opts),
  }
  return {
    hostId: remoteRoot.hostId,
    get connectionState() {
      return getConnection()
    },
    watchTier: 'polling',
    fileTransfer: transfer,
    fileDeletion: { capability: 'permanent' },
    onConnectionState(listener: (state: HostConnectionState) => void) {
      connectionListeners.add(listener)
      return () => {
        connectionListeners.delete(listener)
      }
    },
    realpath: async (path: HostPath) => toRemote(await localHost.realpath(toLocal(path))),
    stat: (path: HostPath) => localHost.stat(toLocal(path)),
    readdir: (path: HostPath) => localHost.readdir(toLocal(path)),
    createDirectoryExclusive: (
      path: HostPath,
      opts: Parameters<ProjectHost['createDirectoryExclusive']>[1],
    ) => localHost.createDirectoryExclusive(toLocal(path), opts),
    removeFile: (path: HostPath, opts?: Parameters<ProjectHost['removeFile']>[1]) =>
      localHost.removeFile(toLocal(path), opts),
  } as unknown as ProjectHost
}
