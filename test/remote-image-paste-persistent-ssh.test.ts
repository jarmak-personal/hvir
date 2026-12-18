import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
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
  type RemoteImagePasteReconcileEntry,
  type RemoteImagePasteStoragePort,
} from '../src/main/harness/remote-image-paste'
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
    const { stat } = await import('node:fs/promises')
    await expect(stat(expiredImg)).rejects.toThrow()
    await expect(stat(freshImg)).resolves.toBeDefined()
    await expect(stat(unrelatedFile)).resolves.toBeDefined()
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
      { persistent: true },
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
})
