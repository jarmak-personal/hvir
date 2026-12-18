import { execFile } from 'node:child_process'
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat as fsStat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  RemoteImagePasteCoordinator,
  RemoteImagePasteStorage,
  REMOTE_IMAGE_PASTE_MAX_HOST_BYTES,
  REMOTE_IMAGE_PASTE_MAX_HOST_ITEMS,
  type ClipboardPngSource,
  type RemoteImagePasteLeaseMetadata,
  type RemoteImagePasteReconcileEntry,
  type RemoteImagePasteStoragePort,
} from '../src/main/harness/remote-image-paste'
import { leasePathFor } from '../src/main/harness/remote-image-paste-storage'
import type { ProjectHost, PtyExit } from '../src/main/project-host/project-host'
import type { ManagedPty } from '../src/main/pty/pty-contract'
import type {
  RendererOwner,
  RendererResourceLease,
} from '../src/main/renderer-resource-scopes'
import { TerminalLifecyclePublication } from '../src/main/terminal/terminal-lifecycle-publication'
import {
  asHarnessProviderId,
  asHostId,
  hostPath,
  type HostConnectionState,
  type HostPath,
} from '../src/shared'

const execFileAsync = promisify(execFile)

const OWNER: RendererOwner = { id: 11, generation: 4 }
const REMOTE_ID = asHostId('ssh:persist-box')
const REMOTE_ROOT = hostPath(REMOTE_ID, '/srv/repo')

const tempDirs: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function persistentTerminal(id: string, overrides: Partial<ManagedPty> = {}): ManagedPty {
  return {
    instanceId: `inst-${id}-1`,
    id,
    ownerId: OWNER.id,
    ownerGeneration: OWNER.generation,
    hostId: REMOTE_ID,
    cwd: REMOTE_ROOT,
    workspaceRoot: REMOTE_ROOT,
    providerId: asHarnessProviderId('codex'),
    capabilities: {
      sessionIdentity: 'discovered',
      exactResume: true,
      contextPresentation: 'none',
    },
    pid: 42,
    startedAt: 1,
    resumed: false,
    identityStatus: 'identified',
    persistent: true,
    ownerLineage: 'lineage-a',
    remoteIncarnation: `inc-${id}`,
    attachmentGeneration: 1,
    connectionGeneration: 'conn-1',
    ...overrides,
  }
}

function persistentPath(suffix: string): HostPath {
  return hostPath(REMOTE_ID, `/tmp/hvir-1000/image-paste/paste.${suffix}/image.png`)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createFixture(options: {
  readonly terminals: readonly ManagedPty[]
  readonly reconciledEntries?: readonly RemoteImagePasteReconcileEntry[]
  readonly imageBytes?: Uint8Array
  readonly now?: () => number
  readonly hostAvailable?: () => boolean
}) {
  const terminals = new Map(options.terminals.map((t) => [t.id, t]))
  const connectionListeners = new Set<(state: HostConnectionState) => void>()
  const exitListeners = new Set<(info: ManagedPty, exit: PtyExit) => void>()
  let connectionState: HostConnectionState = 'connected'
  let hostPresent = true
  let stageSeq = 0
  const host = {
    hostId: REMOTE_ID,
    get connectionState() {
      return connectionState
    },
    onConnectionState: (listener: (state: HostConnectionState) => void) => {
      connectionListeners.add(listener)
      return () => connectionListeners.delete(listener)
    },
  } as unknown as ProjectHost

  const write = vi.fn()
  const reconcile = vi.fn<NonNullable<RemoteImagePasteStoragePort['reconcile']>>(() =>
    Promise.resolve({ entries: options.reconciledEntries ?? [] }),
  )
  const stage = vi.fn<RemoteImagePasteStoragePort['stage']>(() =>
    Promise.resolve(persistentPath(`seq${++stageSeq}`)),
  )
  const remove = vi.fn<RemoteImagePasteStoragePort['remove']>(() => Promise.resolve())
  const clipboard: ClipboardPngSource = {
    read: vi.fn(() => ({
      width: 4,
      height: 4,
      bytes: options.imageBytes ?? new Uint8Array([1, 2, 3, 4]),
    })),
  }
  const registered: Array<{ active: boolean; dispose: () => void | Promise<void> }> = []
  const resources = {
    assertCurrent: vi.fn(),
    register: vi.fn(
      (
        _owner: RendererOwner,
        _qualifier: unknown,
        dispose: () => void | Promise<void>,
      ): RendererResourceLease => {
        const rec = { active: true, dispose }
        registered.push(rec)
        return {
          release: () => {
            rec.active = false
          },
          dispose: async () => {
            if (!rec.active) return
            rec.active = false
            await dispose()
          },
        }
      },
    ),
  }
  const lifecycle = new TerminalLifecyclePublication()
  const coordinator = new RemoteImagePasteCoordinator({
    clipboard,
    storage: { reconcile, stage, remove },
    getHost: (hostId) =>
      hostId === REMOTE_ID &&
      (options.hostAvailable ? options.hostAvailable() : hostPresent)
        ? host
        : undefined,
    resources,
    lifecycle,
    now: options.now,
    ptys: {
      get: (id) => terminals.get(id),
      isOwnedBy: (id, ownerId, ownerGeneration) => {
        const t = terminals.get(id)
        return t?.ownerId === ownerId && t.ownerGeneration === ownerGeneration
      },
      write,
      onExit: (cb) => {
        exitListeners.add(cb)
        return () => {
          exitListeners.delete(cb)
        }
      },
    },
  })

  return {
    coordinator,
    lifecycle,
    terminals,
    host,
    write,
    reconcile,
    stage,
    remove,
    disposeRegistered: async () => {
      for (const rec of registered) {
        if (!rec.active) continue
        rec.active = false
        await rec.dispose()
      }
    },
    emitConnection: (state: HostConnectionState) => {
      connectionState = state
      for (const listener of [...connectionListeners]) listener(state)
    },
    setHostPresent: (present: boolean) => {
      hostPresent = present
    },
    connectionListenerCount: () => connectionListeners.size,
  }
}

describe('RemoteImagePasteStorage persistent SSH root and cross-restart reconciliation', () => {
  it('avoids XDG_RUNTIME_DIR for persistent SSH and falls back to /tmp when TMPDIR is unsafe', async () => {
    const exec = vi
      .fn<ProjectHost['exec']>()
      .mockResolvedValueOnce({ code: 0, signal: null, stdout: '', stderr: '' })
      .mockResolvedValueOnce({
        code: 0,
        signal: null,
        stdout: `${persistentPath('abc123').path}\n`,
        stderr: '',
      })
    const host = {
      hostId: REMOTE_ID,
      exec,
      writeFile: vi.fn(() => Promise.resolve()),
      removeFile: vi.fn(() => Promise.resolve()),
      stat: vi.fn(() =>
        Promise.resolve({ type: 'file', size: 3, mtimeMs: 1, mode: 0o100600 }),
      ),
    } as unknown as ProjectHost

    const storage = new RemoteImagePasteStorage()
    const path = await storage.stage(
      host,
      new Uint8Array([1, 2, 3]),
      new AbortController().signal,
      { persistent: true },
    )
    expect(path).toEqual(persistentPath('abc123'))
    expect(exec.mock.calls[0]?.[1]?.[1]).not.toContain('XDG_RUNTIME_DIR')
    expect(exec.mock.calls[0]?.[1]?.[1]).toContain('TMPDIR:-/tmp')
    expect(exec.mock.calls[1]?.[1]?.[1]).not.toContain('XDG_RUNTIME_DIR')
    expect(exec.mock.calls[1]?.[1]?.[1]).toContain('hvir-$uid')
  })

  it('reaps only >=24h paste.* entries while preserving <24h entries and unrelated files on real POSIX shell', async () => {
    const fakeTmp = await mkdtemp(join(tmpdir(), 'hvir-img-rec-'))
    tempDirs.push(fakeTmp)
    const uid = process.getuid!()
    const base = join(fakeTmp, `hvir-${uid}`)
    const root = join(base, 'image-paste')
    const freshLeaf = join(root, 'paste.fresh1')
    const expiredLeaf = join(root, 'paste.old1')
    const unrelatedDir = join(root, 'keep-unrelated')
    await mkdir(freshLeaf, { recursive: true, mode: 0o700 })
    await mkdir(expiredLeaf, { recursive: true, mode: 0o700 })
    await mkdir(unrelatedDir, { recursive: true, mode: 0o700 })
    const freshImg = join(freshLeaf, 'image.png')
    const expiredImg = join(expiredLeaf, 'image.png')
    const unrelatedFile = join(unrelatedDir, 'notes.txt')
    await writeFile(freshImg, Buffer.alloc(1234, 7), { mode: 0o600 })
    await writeFile(expiredImg, Buffer.alloc(999, 8), { mode: 0o600 })
    await writeFile(unrelatedFile, 'keep me', { mode: 0o600 })
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000)
    await utimes(expiredImg, twoDaysAgo, twoDaysAgo)

    const host = {
      hostId: REMOTE_ID,
      exec: async (cmd: string, args: readonly string[]) => {
        const { stdout, stderr } = await execFileAsync(cmd, [...args], {
          env: {
            ...process.env,
            TMPDIR: fakeTmp,
            XDG_RUNTIME_DIR: '/should/not/be/used',
          },
        })
        return { code: 0, signal: null, stdout, stderr }
      },
    } as unknown as ProjectHost

    const storage = new RemoteImagePasteStorage()
    const summary = await storage.reconcile(host, new AbortController().signal, {
      persistent: true,
    })
    expect(summary.entries).toHaveLength(1)
    expect(summary.entries[0]?.path).toEqual(hostPath(REMOTE_ID, freshImg))
    expect(summary.entries[0]?.byteLength).toBe(1234)
    // Verify expired file was removed while unrelated file and fresh image survived.
    await expect(fsStat(expiredImg)).rejects.toThrow()
    await expect(fsStat(freshImg)).resolves.toBeDefined()
    await expect(fsStat(unrelatedFile)).resolves.toBeDefined()
  })

  it('persists private 0600 lease.json metadata, restores it on reconcile, fails closed on tampered metadata, and removes leaf cleanly', async () => {
    const fakeTmp = await mkdtemp(join(tmpdir(), 'hvir-img-lease-'))
    tempDirs.push(fakeTmp)
    const host = {
      hostId: REMOTE_ID,
      exec: async (cmd: string, args: readonly string[]) => {
        const { stdout, stderr } = await execFileAsync(cmd, [...args], {
          env: {
            ...process.env,
            TMPDIR: fakeTmp,
            XDG_RUNTIME_DIR: '/should/not/be/used',
          },
        })
        return { code: 0, signal: null, stdout, stderr }
      },
      writeFile: async (path: HostPath, bytes: Uint8Array) => {
        await writeFile(path.path, bytes)
      },
      stat: async (path: HostPath) => {
        const info = await fsStat(path.path)
        return {
          type: info.isFile() ? ('file' as const) : ('other' as const),
          size: info.size,
          mtimeMs: info.mtimeMs,
          mode: info.mode,
        }
      },
      removeFile: async (path: HostPath) => {
        await rm(path.path, { force: true })
      },
    } as unknown as ProjectHost

    const lease: RemoteImagePasteLeaseMetadata = {
      hostId: REMOTE_ID,
      terminalId: 'term-persisted',
      remoteIncarnation: 'inc-persisted-1',
      workspaceRoot: REMOTE_ROOT,
    }
    const writerStorage = new RemoteImagePasteStorage()
    const stagedPath = await writerStorage.stage(
      host,
      new Uint8Array([9, 8, 7, 6]),
      new AbortController().signal,
      { persistent: true, lease },
    )
    const stagedLeasePath = leasePathFor(stagedPath)
    const leaseInfo = await fsStat(stagedLeasePath.path)
    expect(leaseInfo.mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(stagedLeasePath.path, 'utf8'))).toEqual({
      hostId: REMOTE_ID,
      terminalId: 'term-persisted',
      remoteIncarnation: 'inc-persisted-1',
      workspaceRoot: { hostId: REMOTE_ID, path: REMOTE_ROOT.path },
    })

    // Add a foreign-host lease, corrupt lease, non-0600 lease, and expired lease to verify fail-closed parsing & reaping.
    const uid = process.getuid!()
    const root = join(fakeTmp, `hvir-${uid}`, 'image-paste')
    const corruptLeaf = join(root, 'paste.corrupt1')
    const foreignLeaf = join(root, 'paste.foreign1')
    const laxModeLeaf = join(root, 'paste.laxmode1')
    const expiredLeaf = join(root, 'paste.expired1')
    for (const dir of [corruptLeaf, foreignLeaf, laxModeLeaf, expiredLeaf]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(join(dir, 'image.png'), Buffer.alloc(12, 1), { mode: 0o600 })
    }
    await writeFile(join(corruptLeaf, 'lease.json'), '{not-json', { mode: 0o600 })
    await writeFile(
      join(foreignLeaf, 'lease.json'),
      JSON.stringify({
        hostId: 'ssh:other-box',
        terminalId: 'term-foreign',
        remoteIncarnation: 'inc-foreign',
        workspaceRoot: { hostId: 'ssh:other-box', path: '/srv/other' },
      }),
      { mode: 0o600 },
    )
    await writeFile(
      join(laxModeLeaf, 'lease.json'),
      JSON.stringify({
        hostId: REMOTE_ID,
        terminalId: 'term-lax',
        remoteIncarnation: 'inc-lax',
        workspaceRoot: { hostId: REMOTE_ID, path: '/srv/repo' },
      }),
      { mode: 0o600 },
    )
    await chmod(join(laxModeLeaf, 'lease.json'), 0o644)
    await writeFile(
      join(expiredLeaf, 'lease.json'),
      JSON.stringify({
        hostId: REMOTE_ID,
        terminalId: 'term-old',
        remoteIncarnation: 'inc-old',
        workspaceRoot: { hostId: REMOTE_ID, path: '/srv/repo' },
      }),
      { mode: 0o600 },
    )
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000)
    await utimes(join(expiredLeaf, 'image.png'), twoDaysAgo, twoDaysAgo)

    // Fresh storage instance (simulating app restart) reconciles and restores exact lease metadata.
    const restartedStorage = new RemoteImagePasteStorage()
    const summary = await restartedStorage.reconcile(host, new AbortController().signal, {
      persistent: true,
    })
    const byPath = new Map(summary.entries.map((entry) => [entry.path.path, entry]))
    expect(byPath.get(stagedPath.path)?.lease).toEqual(lease)
    expect(byPath.get(join(corruptLeaf, 'image.png'))?.lease).toBeUndefined()
    expect(byPath.get(join(foreignLeaf, 'image.png'))?.lease).toBeUndefined()
    expect(byPath.get(join(laxModeLeaf, 'image.png'))?.lease).toBeUndefined()
    expect(byPath.has(join(expiredLeaf, 'image.png'))).toBe(false)
    await expect(fsStat(expiredLeaf)).rejects.toThrow()

    // Removing the staged path cleans up image.png, lease.json, and the leaf directory.
    await restartedStorage.remove(host, stagedPath)
    await expect(fsStat(stagedPath.path)).rejects.toThrow()
    await expect(fsStat(stagedLeasePath.path)).rejects.toThrow()
    await expect(fsStat(stagedPath.path.slice(0, -'/image.png'.length))).rejects.toThrow()
  })
})

describe('RemoteImagePasteCoordinator persistent SSH leases and cross-restart bounds', () => {
  it('retains inserted persistent SSH images across detach, renderer revocation, and clean app shutdown', async () => {
    const terminal = persistentTerminal('term-survive')
    const fixture = createFixture({ terminals: [terminal] })

    await expect(fixture.coordinator.paste(terminal.id, OWNER)).resolves.toEqual({
      outcome: 'path-inserted',
    })
    expect(fixture.stage).toHaveBeenCalledWith(
      fixture.host,
      expect.any(Uint8Array),
      expect.any(AbortSignal),
      {
        persistent: true,
        lease: {
          hostId: REMOTE_ID,
          terminalId: terminal.id,
          remoteIncarnation: 'inc-term-survive',
          workspaceRoot: REMOTE_ROOT,
        },
      },
    )
    expect(fixture.remove).not.toHaveBeenCalled()

    // SSH disconnect (`detached`) leaves retained image intact.
    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: terminal.id,
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-term-survive',
      workspaceRoot: REMOTE_ROOT,
      attachmentGeneration: 1,
      phase: 'detached',
      occurredAt: Date.now(),
    })
    // Renderer / workspace revocation leaves retained image intact.
    await fixture.disposeRegistered()
    // Clean application shutdown leaves retained persistent SSH image intact.
    await fixture.coordinator.dispose()

    expect(fixture.remove).not.toHaveBeenCalled()
  })

  it('aborts interrupted in-flight staging on detach/replacement without writing to replacement or touching another incarnation', async () => {
    const first = persistentTerminal('term-race', {
      instanceId: 'inst-1',
      remoteIncarnation: 'inc-1',
      attachmentGeneration: 1,
    })
    const fixture = createFixture({ terminals: [first] })

    // Paste #1 succeeds and is retained for inc-1.
    await expect(fixture.coordinator.paste(first.id, OWNER)).resolves.toEqual({
      outcome: 'path-inserted',
    })
    const retainedPath = persistentPath('seq1')

    // Paste #2 starts staging on attachment generation 1, then detaches & reattaches at generation 2.
    const inflight = deferred<HostPath>()
    fixture.stage.mockReturnValueOnce(inflight.promise)
    const secondPaste = fixture.coordinator.paste(first.id, OWNER)
    await vi.waitFor(() => expect(fixture.stage).toHaveBeenCalledTimes(2))

    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: first.id,
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-1',
      workspaceRoot: REMOTE_ROOT,
      attachmentGeneration: 1,
      phase: 'detached',
      occurredAt: Date.now(),
    })
    fixture.terminals.set(
      first.id,
      persistentTerminal(first.id, {
        instanceId: 'inst-2',
        remoteIncarnation: 'inc-1',
        attachmentGeneration: 2,
      }),
    )

    const stalePath = persistentPath('stale2')
    inflight.resolve(stalePath)
    await expect(secondPaste).resolves.toEqual({
      outcome: 'failed',
      reason: 'target-changed',
    })

    // Only paste #1 wrote to PTY; stale paste #2 was cleaned up without touching retained paste #1.
    expect(fixture.write).toHaveBeenCalledTimes(1)
    expect(fixture.remove).toHaveBeenCalledExactlyOnceWith(fixture.host, stalePath)
    expect(fixture.remove).not.toHaveBeenCalledWith(fixture.host, retainedPath)
    await fixture.coordinator.dispose()
  })

  it('cleans retained images on termination, confirmed loss, workspace removal, and offline reconnect', async () => {
    const t1 = persistentTerminal('term-1', { remoteIncarnation: 'inc-1' })
    const t2 = persistentTerminal('term-2', { remoteIncarnation: 'inc-2' })
    const t3 = persistentTerminal('term-3', { remoteIncarnation: 'inc-3' })
    const fixture = createFixture({ terminals: [t1, t2, t3] })

    await fixture.coordinator.paste(t1.id, OWNER) // seq1
    await fixture.coordinator.paste(t2.id, OWNER) // seq2
    await fixture.coordinator.paste(t3.id, OWNER) // seq3

    // Mismatched incarnation event cannot delete inc-1's retained file.
    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: t1.id,
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-other',
      workspaceRoot: REMOTE_ROOT,
      phase: 'terminated',
      occurredAt: Date.now(),
    })
    expect(fixture.remove).not.toHaveBeenCalled()

    // Explicit termination removes inc-1's file.
    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: t1.id,
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-1',
      workspaceRoot: REMOTE_ROOT,
      phase: 'terminated',
      occurredAt: Date.now(),
    })
    await vi.waitFor(() =>
      expect(fixture.remove).toHaveBeenCalledWith(fixture.host, persistentPath('seq1')),
    )

    // Confirmed loss while offline queues pending cleanup and drains on reconnect.
    fixture.emitConnection('disconnected')
    fixture.remove.mockRejectedValueOnce(new Error('offline'))
    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: t2.id,
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-2',
      workspaceRoot: REMOTE_ROOT,
      phase: 'confirmed-exited',
      occurredAt: Date.now(),
    })
    await vi.waitFor(() => expect(fixture.connectionListenerCount()).toBe(1))

    fixture.emitConnection('connected')
    await vi.waitFor(() =>
      expect(fixture.remove).toHaveBeenCalledWith(fixture.host, persistentPath('seq2')),
    )
    await vi.waitFor(() => expect(fixture.connectionListenerCount()).toBe(0))

    // Workspace removal deletes inc-3's file.
    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: t3.id,
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-3',
      workspaceRoot: REMOTE_ROOT,
      phase: 'workspace-removed',
      occurredAt: Date.now(),
    })
    await vi.waitFor(() =>
      expect(fixture.remove).toHaveBeenCalledWith(fixture.host, persistentPath('seq3')),
    )
    await fixture.coordinator.dispose()
  })

  it('honors eventual-cleanup limitation on offline host removal without leaking observers', async () => {
    const t1 = persistentTerminal('term-drop')
    const fixture = createFixture({ terminals: [t1] })

    await fixture.coordinator.paste(t1.id, OWNER)
    fixture.emitConnection('disconnected')
    fixture.setHostPresent(false)

    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: t1.id,
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-term-drop',
      workspaceRoot: REMOTE_ROOT,
      phase: 'host-removed',
      occurredAt: Date.now(),
    })

    expect(fixture.remove).not.toHaveBeenCalled()
    expect(fixture.connectionListenerCount()).toBe(0)
    await fixture.coordinator.dispose()
  })

  it('counts reconciled cross-restart <24h images against 16-item and 64-MiB limits and preserves original TTL', async () => {
    vi.useFakeTimers()
    const startMs = 1_750_000_000_000
    vi.setSystemTime(startMs)

    // 16 surviving images from 20 hours ago -> only 4 hours of TTL remain!
    const existingCountEntries: RemoteImagePasteReconcileEntry[] = Array.from(
      { length: REMOTE_IMAGE_PASTE_MAX_HOST_ITEMS },
      (_, idx) => ({
        path: persistentPath(`prior${idx}`),
        byteLength: 1024,
        mtimeMs: startMs - 20 * 60 * 60_000,
      }),
    )
    const terminal = persistentTerminal('term-cap')
    const fixture = createFixture({
      terminals: [terminal],
      reconciledEntries: existingCountEntries,
      now: () => Date.now(),
    })

    // Admission fails closed at 16 retained items without staging or deleting surviving files.
    await expect(fixture.coordinator.paste(terminal.id, OWNER)).resolves.toEqual({
      outcome: 'failed',
      reason: 'busy',
    })
    expect(fixture.stage).not.toHaveBeenCalled()
    expect(fixture.remove).not.toHaveBeenCalled()

    // Advancing 4 hours expires their ORIGINAL 24h TTL (not a reset 24h TTL), reclaiming capacity!
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000)
    expect(fixture.remove).toHaveBeenCalledTimes(REMOTE_IMAGE_PASTE_MAX_HOST_ITEMS)

    await expect(fixture.coordinator.paste(terminal.id, OWNER)).resolves.toEqual({
      outcome: 'path-inserted',
    })
    expect(fixture.stage).toHaveBeenCalledOnce()
    await fixture.coordinator.dispose()
  })

  it('enforces the 64-MiB per-host byte limit across reconciled cross-restart images', async () => {
    const now = Date.now()
    const existingBytes: RemoteImagePasteReconcileEntry[] = [
      {
        path: persistentPath('big1'),
        byteLength: REMOTE_IMAGE_PASTE_MAX_HOST_BYTES - 500,
        mtimeMs: now - 60_000,
      },
    ]
    const terminal = persistentTerminal('term-bytes')
    const fixture = createFixture({
      terminals: [terminal],
      reconciledEntries: existingBytes,
      imageBytes: new Uint8Array(600),
      now: () => now,
    })

    await expect(fixture.coordinator.paste(terminal.id, OWNER)).resolves.toEqual({
      outcome: 'failed',
      reason: 'busy',
    })
    expect(fixture.stage).not.toHaveBeenCalled()
    expect(fixture.remove).not.toHaveBeenCalled()
    await fixture.coordinator.dispose()
  })

  it('fails closed cleanly if cross-restart reconciliation throws', async () => {
    const terminal = persistentTerminal('term-rec-fail')
    const fixture = createFixture({ terminals: [terminal] })
    fixture.reconcile.mockRejectedValueOnce(new Error('unsafe directory'))

    await expect(fixture.coordinator.paste(terminal.id, OWNER)).resolves.toEqual({
      outcome: 'failed',
      reason: 'transfer-failed',
    })
    expect(fixture.stage).not.toHaveBeenCalled()
    await fixture.coordinator.dispose()
  })

  it('releases surviving cross-restart leases on explicit termination, confirmed loss, and workspace removal while preserving unrelated sessions', async () => {
    const now = Date.now()
    const otherRoot = hostPath(REMOTE_ID, '/srv/other-repo')
    const survivingEntries: RemoteImagePasteReconcileEntry[] = [
      {
        path: persistentPath('surv1'),
        byteLength: 1024,
        mtimeMs: now - 60_000,
        lease: {
          hostId: REMOTE_ID,
          terminalId: 'term-term',
          remoteIncarnation: 'inc-term',
          workspaceRoot: REMOTE_ROOT,
        },
      },
      {
        path: persistentPath('surv2'),
        byteLength: 1024,
        mtimeMs: now - 60_000,
        lease: {
          hostId: REMOTE_ID,
          terminalId: 'term-lost',
          remoteIncarnation: 'inc-lost',
          workspaceRoot: REMOTE_ROOT,
        },
      },
      {
        path: persistentPath('surv3'),
        byteLength: 1024,
        mtimeMs: now - 60_000,
        lease: {
          hostId: REMOTE_ID,
          terminalId: 'term-ws',
          remoteIncarnation: 'inc-ws',
          workspaceRoot: REMOTE_ROOT,
        },
      },
      {
        path: persistentPath('keep1'),
        byteLength: 1024,
        mtimeMs: now - 60_000,
        lease: {
          hostId: REMOTE_ID,
          terminalId: 'term-keep',
          remoteIncarnation: 'inc-keep',
          workspaceRoot: otherRoot,
        },
      },
      {
        path: persistentPath('anon1'),
        byteLength: 512,
        mtimeMs: now - 60_000,
      },
    ]

    // Fresh coordinator after restart — NO post-restart paste has occurred yet!
    const fixture = createFixture({
      terminals: [],
      reconciledEntries: survivingEntries,
      now: () => now,
    })

    // 1. Explicit termination triggers persistent reconciliation and deletes only matching lease.
    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: 'term-term',
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-term',
      workspaceRoot: REMOTE_ROOT,
      phase: 'terminated',
      occurredAt: now,
    })
    await vi.waitFor(() =>
      expect(fixture.remove).toHaveBeenCalledWith(fixture.host, persistentPath('surv1')),
    )
    expect(fixture.reconcile).toHaveBeenCalledOnce()

    // 2. Confirmed loss releases matching reconciled lease (retrying on reconnect if offline).
    fixture.emitConnection('disconnected')
    fixture.remove.mockRejectedValueOnce(new Error('offline'))
    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: 'term-lost',
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-lost',
      workspaceRoot: REMOTE_ROOT,
      phase: 'confirmed-absent',
      occurredAt: now,
    })
    await vi.waitFor(() => expect(fixture.connectionListenerCount()).toBe(1))
    fixture.emitConnection('connected')
    await vi.waitFor(() =>
      expect(fixture.remove).toHaveBeenCalledWith(fixture.host, persistentPath('surv2')),
    )
    await vi.waitFor(() => expect(fixture.connectionListenerCount()).toBe(0))

    // 3. Workspace removal with mismatched workspaceRoot cannot delete term-ws; exact workspaceRoot does.
    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: 'term-ws',
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-ws',
      workspaceRoot: otherRoot,
      phase: 'workspace-removed',
      occurredAt: now,
    })
    expect(fixture.remove).not.toHaveBeenCalledWith(fixture.host, persistentPath('surv3'))
    fixture.lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: 'term-ws',
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-ws',
      workspaceRoot: REMOTE_ROOT,
      phase: 'workspace-removed',
      occurredAt: now,
    })
    await vi.waitFor(() =>
      expect(fixture.remove).toHaveBeenCalledWith(fixture.host, persistentPath('surv3')),
    )

    // Unrelated session lease and anonymous lease remain completely untouched.
    expect(fixture.remove).not.toHaveBeenCalledWith(fixture.host, persistentPath('keep1'))
    expect(fixture.remove).not.toHaveBeenCalledWith(fixture.host, persistentPath('anon1'))
    await fixture.coordinator.dispose()
  })

  it('applies lifecycle snapshot release phases and offline pre-reconcile events once connected after restart', async () => {
    const now = Date.now()
    const survivingEntries: RemoteImagePasteReconcileEntry[] = [
      {
        path: persistentPath('snap1'),
        byteLength: 512,
        mtimeMs: now - 30_000,
        lease: {
          hostId: REMOTE_ID,
          terminalId: 'term-snap',
          remoteIncarnation: 'inc-snap',
          workspaceRoot: REMOTE_ROOT,
        },
      },
      {
        path: persistentPath('offline1'),
        byteLength: 512,
        mtimeMs: now - 30_000,
        lease: {
          hostId: REMOTE_ID,
          terminalId: 'term-offline',
          remoteIncarnation: 'inc-offline',
          workspaceRoot: REMOTE_ROOT,
        },
      },
      {
        path: persistentPath('keep2'),
        byteLength: 512,
        mtimeMs: now - 30_000,
        lease: {
          hostId: REMOTE_ID,
          terminalId: 'term-alive',
          remoteIncarnation: 'inc-alive',
          workspaceRoot: REMOTE_ROOT,
        },
      },
    ]

    const lifecycle = new TerminalLifecyclePublication()
    // Pre-populate snapshot before coordinator constructs (e.g., workspace already marked removed).
    lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: 'term-snap',
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-snap',
      workspaceRoot: REMOTE_ROOT,
      phase: 'workspace-removed',
      occurredAt: now,
    })

    let connectionState: HostConnectionState = 'disconnected'
    const connectionListeners = new Set<(state: HostConnectionState) => void>()
    const host = {
      hostId: REMOTE_ID,
      get connectionState() {
        return connectionState
      },
      onConnectionState: (listener: (state: HostConnectionState) => void) => {
        connectionListeners.add(listener)
        return () => connectionListeners.delete(listener)
      },
    } as unknown as ProjectHost
    const reconcile = vi.fn<NonNullable<RemoteImagePasteStoragePort['reconcile']>>(() =>
      Promise.resolve({ entries: survivingEntries }),
    )
    const remove = vi.fn<RemoteImagePasteStoragePort['remove']>(() => Promise.resolve())
    const coordinator = new RemoteImagePasteCoordinator({
      clipboard: { read: vi.fn(() => undefined) },
      storage: {
        reconcile,
        stage: vi.fn(),
        remove,
      },
      getHost: (hostId) => (hostId === REMOTE_ID ? host : undefined),
      resources: { assertCurrent: vi.fn(), register: vi.fn() },
      lifecycle,
      now: () => now,
      ptys: {
        get: () => undefined,
        isOwnedBy: () => false,
        write: vi.fn(),
        onExit: () => () => undefined,
      },
    })

    // Confirmed loss arrives while host is still offline after restart.
    lifecycle.publish({
      hostId: REMOTE_ID,
      terminalId: 'term-offline',
      ownerLineage: 'lineage-a',
      remoteIncarnation: 'inc-offline',
      workspaceRoot: REMOTE_ROOT,
      phase: 'confirmed-exited',
      occurredAt: now,
    })
    expect(reconcile).not.toHaveBeenCalled()
    expect(connectionListeners.size).toBe(1)

    // Host reconnects -> coordinator reconciles once and deletes both snap1 and offline1 while preserving keep2.
    connectionState = 'connected'
    for (const listener of [...connectionListeners]) listener('connected')
    await vi.waitFor(() => {
      expect(remove).toHaveBeenCalledWith(host, persistentPath('snap1'))
      expect(remove).toHaveBeenCalledWith(host, persistentPath('offline1'))
    })
    expect(remove).not.toHaveBeenCalledWith(host, persistentPath('keep2'))
    await vi.waitFor(() => expect(connectionListeners.size).toBe(0))
    await coordinator.dispose()
  })
})
