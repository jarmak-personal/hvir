/**
 * Focused persistent SSH lifecycle concurrency, initial-attach confirmed-loss,
 * connection-generation reconciliation coalescing, and launch-reconciliation
 * race tests (ADR-097).
 */

import { describe, expect, it, vi } from 'vitest'

import {
  asHarnessProfileId,
  asHarnessProviderId,
  asHostId,
  hostPath,
  localPath,
  type HostConnectionState,
  type HostPath,
} from '../src/shared'
import type {
  PersistentTerminalAttachment,
  PersistentTerminalAttachResult,
  PersistentTerminalCreateResult,
  PersistentTerminalCreateSpec,
  PersistentTerminalLaunchOpResult,
  PersistentTerminalPort,
  PersistentTerminalQueryResult,
  PersistentTerminalRemoteIdentity,
  PersistentTerminalTerminateResult,
  ProjectHost,
} from '../src/main/project-host'
import { plainShellProvider } from '../src/main/harness/harness-provider'
import {
  PtyPersistentLossError,
  PtyPersistentUnavailableError,
  PtySupervisor,
} from '../src/main/pty/pty-supervisor'
import { PersistentAttachTracker } from '../src/main/pty/pty-persistent-lifetime'
import { TerminalSessionRegistry } from '../src/main/terminal/session-registry'
import { TerminalLifecyclePublication } from '../src/main/terminal/terminal-lifecycle-publication'
import { PersistentSshLifecycleCoordinator } from '../src/main/terminal/persistent-ssh-lifecycle'
import type { TerminalLifecycleEvent } from '../src/main/terminal/terminal-lifecycle-contract'

const STORAGE_FILE = localPath('/user-data/terminal-sessions.json')
const SSH_HOST_ID = asHostId('ssh-race')
const SSH_ROOT = hostPath(SSH_HOST_ID, '/srv/app')
const PROVIDER_SHELL = asHarnessProviderId('plain-shell')
const PROFILE_SHELL = asHarnessProfileId('plain-shell-default')

function createMemoryStorageHost(): ProjectHost {
  let content: string | undefined
  return {
    hostId: asHostId('local'),
    connectionState: 'connected',
    watchTier: 'native',
    fileDeletion: { capability: 'unavailable' },
    readTextFile: vi.fn(() => {
      if (content === undefined) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        return Promise.reject(err)
      }
      return Promise.resolve(content)
    }),
    writeFile: vi.fn((_path: HostPath, data: string | Uint8Array) => {
      content = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
      return Promise.resolve()
    }),
  } as unknown as ProjectHost
}

function createControllableSshHost(options: {
  initialGeneration?: string
  onCreate?: (
    spec: PersistentTerminalCreateSpec,
    signal?: AbortSignal,
  ) => Promise<PersistentTerminalCreateResult>
  onAttach?: () => Promise<PersistentTerminalAttachResult>
  onQueryByLaunchOp?: (signal?: AbortSignal) => Promise<PersistentTerminalLaunchOpResult>
  onQueryExact?: (signal?: AbortSignal) => Promise<PersistentTerminalQueryResult>
  onTerminateExact?: (signal?: AbortSignal) => Promise<PersistentTerminalTerminateResult>
}) {
  let state: HostConnectionState = 'connected'
  let generation = options.initialGeneration ?? 'gen-1'
  const terminateExactSpy = vi.fn(
    (
      _target: unknown,
      signal?: AbortSignal,
    ): Promise<PersistentTerminalTerminateResult> =>
      options.onTerminateExact
        ? options.onTerminateExact(signal)
        : Promise.resolve({ status: 'terminated' as const }),
  )
  const createSpy = vi.fn(
    (
      spec: PersistentTerminalCreateSpec,
      signal?: AbortSignal,
    ): Promise<PersistentTerminalCreateResult> => {
      if (options.onCreate) return options.onCreate(spec, signal)
      const identity: PersistentTerminalRemoteIdentity = {
        hostId: spec.hostId,
        ownerLineage: spec.ownerLineage,
        terminalId: spec.terminalId,
        launchOperationId: spec.launchOperationId,
        incarnation: spec.incarnation,
        serverPid: 7001,
        serverStartTime: 1700000700,
        sessionId: '$1',
        paneId: '%1',
        panePid: 7002,
      }
      return Promise.resolve({ status: 'created', identity })
    },
  )
  const attachSpy = vi.fn(() =>
    options.onAttach
      ? options.onAttach()
      : Promise.resolve<PersistentTerminalAttachResult>({ status: 'absent' }),
  )
  const queryByLaunchOpSpy = vi.fn(
    (_query: unknown, signal?: AbortSignal): Promise<PersistentTerminalLaunchOpResult> =>
      options.onQueryByLaunchOp
        ? options.onQueryByLaunchOp(signal)
        : Promise.resolve<PersistentTerminalLaunchOpResult>({ status: 'absent' }),
  )
  const queryExactSpy = vi.fn(
    (_target: unknown, signal?: AbortSignal): Promise<PersistentTerminalQueryResult> =>
      options.onQueryExact
        ? options.onQueryExact(signal)
        : Promise.resolve<PersistentTerminalQueryResult>({ status: 'absent' }),
  )
  const port: PersistentTerminalPort = {
    probe: vi.fn(() =>
      Promise.resolve({
        available: true as const,
        tmuxVersion: '3.6',
        defaultTerminal: 'tmux-256color' as const,
      }),
    ),
    create: createSpy,
    queryByLaunchOp: queryByLaunchOpSpy,
    queryExact: queryExactSpy,
    attach: attachSpy,
    terminateExact: terminateExactSpy,
  }
  const host = {
    hostId: SSH_HOST_ID,
    get connectionState() {
      return state
    },
    get streamLocal() {
      return {
        generation,
        forward: vi.fn(),
        dispose: vi.fn(),
      }
    },
    watchTier: 'poll',
    persistentTerminals: port,
    defaultShell: () => Promise.resolve('/bin/sh'),
    spawnPty: vi.fn(),
  } as unknown as ProjectHost

  return {
    host,
    createSpy,
    attachSpy,
    queryByLaunchOpSpy,
    queryExactSpy,
    terminateExactSpy,
    setState: (next: HostConnectionState) => {
      state = next
    },
    setGeneration: (next: string) => {
      generation = next
    },
  }
}

describe('PersistentSshLifecycleCoordinator race and confirmed-loss contracts', () => {
  it('durably transitions and publishes confirmed-exited and confirmed-absent during initial attach', async () => {
    const storage = createMemoryStorageHost()
    const sessions = await TerminalSessionRegistry.load(storage, STORAGE_FILE)
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()
    const events: TerminalLifecycleEvent[] = []
    lifecycle.subscribe((e) => events.push(e))
    const persistenceChanges: Array<{ id: string; state?: string }> = []

    let nextAttachResult: PersistentTerminalAttachResult = {
      status: 'exited',
      metadata: {
        title: 'sh',
        alternateScreen: false,
        historySize: 0,
        historyLimit: 5000,
        cols: 80,
        rows: 24,
        paneDead: true,
        exitCode: 42,
        signal: 'TERM',
      },
      exitCode: 42,
      signal: 'TERM',
    }
    const ssh = createControllableSshHost({
      onAttach: () => Promise.resolve(nextAttachResult),
    })
    const coordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions,
      lifecycle,
      getHost: (id) => (id === SSH_HOST_ID ? ssh.host : undefined),
      onPersistenceChanged: (e) =>
        persistenceChanges.push({ id: e.id, state: e.persistence?.state }),
    })

    // Case 1: initial attach observes authoritative exited status.
    const exitedSpawnRecord = {
      id: 'init-exit-1',
      providerId: PROVIDER_SHELL,
      profileId: PROFILE_SHELL,
      launchRevision: 1,
      workspaceRoot: SSH_ROOT,
      cwd: SSH_ROOT,
      title: 'Remote Shell',
      position: 0,
      active: true,
    }
    await expect(
      supervisor.spawn({
        host: ssh.host,
        provider: plainShellProvider,
        cwd: SSH_ROOT,
        workspaceRoot: SSH_ROOT,
        ownerId: 1,
        sessionId: 'init-exit-1',
        persistent: coordinator.buildSpawnCallbacks(exitedSpawnRecord),
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PtyPersistentLossError &&
        err.status === 'confirmed-exited' &&
        err.exitCode === 42 &&
        err.signal === 'TERM',
    )
    const persistedExit = sessions.getPersistentSession('init-exit-1')
    expect(persistedExit?.persistence.state).toBe('confirmed-exited')
    expect(persistedExit?.persistence.exitCode).toBe(42)
    expect(persistedExit?.persistence.signal).toBe('TERM')
    expect(
      persistenceChanges.some(
        (c) => c.id === 'init-exit-1' && c.state === 'confirmed-exited',
      ),
    ).toBe(true)
    expect(
      events.some(
        (e) =>
          e.terminalId === 'init-exit-1' &&
          e.phase === 'confirmed-exited' &&
          e.exitCode === 42 &&
          e.signal === 'TERM',
      ),
    ).toBe(true)

    // Case 2: initial attach observes authoritative absent status.
    nextAttachResult = { status: 'absent' }
    const absentSpawnRecord = {
      ...exitedSpawnRecord,
      id: 'init-absent-1',
      position: 1,
    }
    await expect(
      supervisor.spawn({
        host: ssh.host,
        provider: plainShellProvider,
        cwd: SSH_ROOT,
        workspaceRoot: SSH_ROOT,
        ownerId: 1,
        sessionId: 'init-absent-1',
        persistent: coordinator.buildSpawnCallbacks(absentSpawnRecord),
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PtyPersistentLossError && err.status === 'confirmed-absent',
    )
    expect(sessions.getPersistentSession('init-absent-1')?.persistence.state).toBe(
      'confirmed-absent',
    )
    expect(
      events.some(
        (e) => e.terminalId === 'init-absent-1' && e.phase === 'confirmed-absent',
      ),
    ).toBe(true)

    coordinator.dispose()
    lifecycle.dispose()
    await supervisor.disposeAllAndWait()
  })

  it('re-runs reconciliation on a newer connection generation instead of coalescing into a stale generation', async () => {
    const storage = createMemoryStorageHost()
    const sessions = await TerminalSessionRegistry.load(storage, STORAGE_FILE)
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()

    await sessions.reservePersistentSshLaunch({
      id: 'reconcile-gen-1',
      providerId: PROVIDER_SHELL,
      profileId: PROFILE_SHELL,
      launchRevision: 1,
      workspaceRoot: SSH_ROOT,
      cwd: SSH_ROOT,
      title: 'Remote Shell',
      position: 0,
      active: true,
      launchOperationId: 'op-reconcile-gen',
      incarnation: 'inc-reconcile-gen',
    })
    await sessions.confirmPersistentSshCreated('reconcile-gen-1', 'op-reconcile-gen', {
      serverPid: 7001,
      serverStartTime: 1700000700,
      sessionId: '$1',
      paneId: '%1',
    })
    await sessions.markPersistentSshUnknown('reconcile-gen-1', 'inc-reconcile-gen')

    let resolveGen1!: (value: PersistentTerminalQueryResult) => void
    let callCount = 0
    const ssh = createControllableSshHost({
      initialGeneration: 'gen-1',
      onQueryExact: () => {
        callCount += 1
        if (callCount === 1) {
          return new Promise<PersistentTerminalQueryResult>((resolve) => {
            resolveGen1 = resolve
          })
        }
        return Promise.resolve({
          status: 'exited',
          metadata: {
            title: 'sh',
            alternateScreen: false,
            historySize: 0,
            historyLimit: 5000,
            cols: 80,
            rows: 24,
            paneDead: true,
            exitCode: 7,
          },
          exitCode: 7,
          signal: undefined,
        })
      },
    })
    const coordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions,
      lifecycle,
      getHost: (id) => (id === SSH_HOST_ID ? ssh.host : undefined),
    })

    // Start gen-1 reconciliation and a same-generation concurrent call (which should coalesce).
    const gen1Run = coordinator.reconcileHost(ssh.host)
    const gen1Coalesced = coordinator.reconcileHost(ssh.host)
    while (callCount === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(callCount).toBe(1)

    // Reconnect arrives on gen-2 while gen-1 query is still hung.
    ssh.setGeneration('gen-2')
    const gen2Run = coordinator.reconcileHost(ssh.host)

    // Gen-1 fails as unreachable; coordinator MUST immediately run gen-2 reconciliation.
    resolveGen1({ status: 'unreachable', message: 'stale socket dropped' })
    await Promise.all([gen1Run, gen1Coalesced, gen2Run])

    expect(callCount).toBe(2)
    const finalRecord = sessions.getPersistentSession('reconcile-gen-1')
    expect(finalRecord?.persistence.state).toBe('confirmed-exited')
    expect(finalRecord?.persistence.exitCode).toBe(7)

    coordinator.dispose()
    lifecycle.dispose()
    await supervisor.disposeAllAndWait()
  })

  it('does not publish detached after queryByLaunchOp when the launch was concurrently terminated or abandoned', async () => {
    const storage = createMemoryStorageHost()
    const sessions = await TerminalSessionRegistry.load(storage, STORAGE_FILE)
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()
    const events: TerminalLifecycleEvent[] = []
    lifecycle.subscribe((e) => events.push(e))

    // Subcase A: concurrent terminate() while queryByLaunchOp is pending.
    await sessions.reservePersistentSshLaunch({
      id: 'launch-term-race',
      providerId: PROVIDER_SHELL,
      profileId: PROFILE_SHELL,
      launchRevision: 1,
      workspaceRoot: SSH_ROOT,
      cwd: SSH_ROOT,
      title: 'Remote Shell',
      position: 0,
      active: true,
      launchOperationId: 'op-term-race',
      incarnation: 'inc-term-race',
    })

    let resolveTermQuery!: (value: PersistentTerminalLaunchOpResult) => void
    let resolveAbandonQuery!: (value: PersistentTerminalLaunchOpResult) => void
    let queryIdx = 0
    const ssh = createControllableSshHost({
      onQueryByLaunchOp: () => {
        const idx = queryIdx++
        if (idx === 0) {
          return new Promise<PersistentTerminalLaunchOpResult>((resolve) => {
            resolveTermQuery = resolve
          })
        }
        if (idx === 1) {
          // Follow-up query from terminate() while offline/connected.
          return Promise.resolve({
            status: 'unreachable',
            message: 'still querying',
          })
        }
        return new Promise<PersistentTerminalLaunchOpResult>((resolve) => {
          resolveAbandonQuery = resolve
        })
      },
    })
    const coordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions,
      lifecycle,
      getHost: (id) => (id === SSH_HOST_ID ? ssh.host : undefined),
    })

    const termReconcile = coordinator.reconcileHost(ssh.host)
    while (queryIdx === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }

    // Request termination while the launch-op reconciliation is in flight.
    const termOutcome = await coordinator.terminate('launch-term-race', SSH_ROOT)
    expect(termOutcome.outcome).toBe('termination-pending')

    // Now the original queryByLaunchOp resolves as live: MUST NOT publish 'detached',
    // and MUST finish terminating the newly-bound remote target!
    resolveTermQuery({
      status: 'found',
      identity: {
        hostId: SSH_HOST_ID,
        ownerLineage: sessions.ownerLineage,
        terminalId: 'launch-term-race',
        launchOperationId: 'op-term-race',
        incarnation: 'inc-term-race',
        serverPid: 8001,
        serverStartTime: 1700000800,
        sessionId: '$5',
        paneId: '%5',
        panePid: 8002,
      },
      metadata: {
        cols: 80,
        rows: 24,
        paneDead: false,
        alternateScreen: false,
        historySize: 0,
        historyLimit: 5000,
        title: 'sh',
      },
    })
    await termReconcile

    expect(
      events.some((e) => e.terminalId === 'launch-term-race' && e.phase === 'detached'),
    ).toBe(false)
    expect(ssh.terminateExactSpy).toHaveBeenCalledOnce()
    expect(sessions.get('launch-term-race')).toBeUndefined()

    // Subcase B: concurrent abandon() while queryByLaunchOp is pending.
    await sessions.reservePersistentSshLaunch({
      id: 'launch-abandon-race',
      providerId: PROVIDER_SHELL,
      profileId: PROFILE_SHELL,
      launchRevision: 1,
      workspaceRoot: SSH_ROOT,
      cwd: SSH_ROOT,
      title: 'Remote Shell',
      position: 1,
      active: false,
      launchOperationId: 'op-abandon-race',
      incarnation: 'inc-abandon-race',
    })
    const abandonReconcile = coordinator.reconcileHost(ssh.host)
    while (queryIdx < 3) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(await coordinator.abandon('launch-abandon-race')).toBe(true)

    resolveAbandonQuery({
      status: 'found',
      identity: {
        hostId: SSH_HOST_ID,
        ownerLineage: sessions.ownerLineage,
        terminalId: 'launch-abandon-race',
        launchOperationId: 'op-abandon-race',
        incarnation: 'inc-abandon-race',
        serverPid: 8002,
        serverStartTime: 1700000801,
        sessionId: '$6',
        paneId: '%6',
        panePid: 8003,
      },
      metadata: {
        cols: 80,
        rows: 24,
        paneDead: false,
        alternateScreen: false,
        historySize: 0,
        historyLimit: 5000,
        title: 'sh',
      },
    })
    await abandonReconcile

    expect(
      events.some(
        (e) => e.terminalId === 'launch-abandon-race' && e.phase === 'detached',
      ),
    ).toBe(false)
    expect(sessions.get('launch-abandon-race')).toBeUndefined()

    coordinator.dispose()
    lifecycle.dispose()
    await supervisor.disposeAllAndWait()
  })

  it('fails closed without raw spawnPty fallback when req.persistent is set without host.persistentTerminals', async () => {
    const spawnPty = vi.fn()
    const host = {
      hostId: SSH_HOST_ID,
      connectionState: 'connected',
      watchTier: 'poll',
      defaultShell: () => Promise.resolve('/bin/sh'),
      spawnPty,
    } as unknown as ProjectHost
    const supervisor = new PtySupervisor()
    const reserveBeforeDispatch = vi.fn(() => Promise.resolve())

    await expect(
      supervisor.spawn({
        host,
        provider: plainShellProvider,
        cwd: SSH_ROOT,
        ownerId: 1,
        sessionId: 'persistent-missing-port',
        persistent: {
          ownerLineage: 'lineage-1',
          launchOperationId: 'op-missing-port',
          incarnation: 'inc-missing-port',
          reserveBeforeDispatch,
          confirmCreated: () => Promise.resolve({ terminationPending: false }),
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PtyPersistentUnavailableError &&
        err.reason === 'transport-unavailable',
    )
    expect(spawnPty).not.toHaveBeenCalled()
    expect(reserveBeforeDispatch).not.toHaveBeenCalled()
  })

  it('fences initial persistent create/attach under the same generation tracker as concurrent attachPersistent and cleans up settled entries', async () => {
    let resolveInitialAttach!: () => void
    const initialAttachReady = new Promise<void>((resolve) => {
      resolveInitialAttach = resolve
    })
    let attachCalls = 0
    const detachSpies = [vi.fn(), vi.fn()]
    const target = {
      hostId: SSH_HOST_ID,
      ownerLineage: 'lineage-race',
      terminalId: 'ssh-race-1',
      incarnation: 'inc-race-1',
      serverPid: 5001,
      serverStartTime: 1700000000,
      sessionId: '$1',
      paneId: '%1',
    }
    const makeAttachment = (idx: number): PersistentTerminalAttachment => ({
      attachmentId: `att-race-${idx}`,
      target,
      pty: {
        pid: 4000 + idx,
        onData: () => () => undefined,
        write: vi.fn(),
        writeConfirmed: vi.fn(() => Promise.resolve()),
        pause: vi.fn(),
        resume: vi.fn(),
        resize: vi.fn(),
      },
      hydration: {
        available: true,
        scrollback: '',
        historyTruncated: false,
      },
      metadata: {
        cols: 80,
        rows: 24,
        paneDead: false,
        alternateScreen: false,
        historySize: 0,
        historyLimit: 5000,
        title: 'sh',
      },
      onRemoteExit: () => () => undefined,
      onDetached: () => () => undefined,
      detach: detachSpies[idx]!,
    })
    const ssh = createControllableSshHost({
      onCreate: (spec) =>
        Promise.resolve({
          status: 'created',
          identity: {
            ...target,
            launchOperationId: spec.launchOperationId,
            panePid: 5002,
          },
        }),
      onAttach: async () => {
        const call = attachCalls++
        if (call === 0) {
          await initialAttachReady
          return { status: 'attached', attachment: makeAttachment(0) }
        }
        return { status: 'attached', attachment: makeAttachment(1) }
      },
    })

    const supervisor = new PtySupervisor()
    const initialSpawn = supervisor.spawn({
      host: ssh.host,
      provider: plainShellProvider,
      cwd: SSH_ROOT,
      ownerId: 1,
      ownerGeneration: 1,
      sessionId: target.terminalId,
      persistent: {
        ownerLineage: target.ownerLineage,
        launchOperationId: 'op-race-1',
        incarnation: target.incarnation,
        reserveBeforeDispatch: () => Promise.resolve(),
        confirmCreated: () => Promise.resolve({ terminationPending: false }),
      },
    })
    while (attachCalls === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }

    const reattached = await supervisor.attachPersistent({
      host: ssh.host,
      target,
      provider: plainShellProvider,
      cwd: SSH_ROOT,
      workspaceRoot: SSH_ROOT,
      ownerId: 1,
      ownerGeneration: 2,
    })
    expect(reattached.status).toBe('attached')
    const winningInstanceId =
      reattached.status === 'attached' ? reattached.info.instanceId : ''
    const winningGen =
      reattached.status === 'attached' ? reattached.info.attachmentGeneration : 0

    resolveInitialAttach()
    await expect(initialSpawn).rejects.toBeInstanceOf(PtyPersistentUnavailableError)
    expect(detachSpies[0]).toHaveBeenCalledOnce()
    expect(detachSpies[1]).not.toHaveBeenCalled()
    expect(supervisor.get(target.terminalId)?.instanceId).toBe(winningInstanceId)
    expect(supervisor.get(target.terminalId)?.attachmentGeneration).toBe(winningGen)
    await supervisor.disposeAllAndWait()

    // Verify PersistentAttachTracker cleans up settled entries and abortAll() clears all entries.
    const tracker = new PersistentAttachTracker()
    const lease1 = tracker.begin('sess-a')
    const lease2 = tracker.begin('sess-b')
    expect(tracker.activeCount).toBe(2)
    lease1.release()
    expect(tracker.activeCount).toBe(1)
    const lease3 = tracker.begin('sess-b')
    expect(lease2.isCurrent()).toBe(false)
    expect(lease3.attachmentGeneration).toBeGreaterThan(lease2.attachmentGeneration)
    expect(tracker.activeCount).toBe(1)
    lease2.release()
    expect(tracker.activeCount).toBe(1)
    tracker.abortAll()
    expect(tracker.activeCount).toBe(0)
    expect(lease3.isCurrent()).toBe(false)
  })

  it('cancels the durable launching reservation on pre-dispatch create abort and preserves it after onDispatched fires', async () => {
    const storage = createMemoryStorageHost()
    const sessions = await TerminalSessionRegistry.load(storage, STORAGE_FILE)
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()

    let fireOnDispatched = false
    const ssh = createControllableSshHost({
      onCreate: (spec) => {
        if (fireOnDispatched) spec.onDispatched?.()
        return Promise.reject(new Error('SSH create aborted'))
      },
    })
    const coordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions,
      lifecycle,
      getHost: (id) => (id === SSH_HOST_ID ? ssh.host : undefined),
    })

    // Case 1: Abort/error inside port.create() BEFORE onDispatched fires rolls back the launching record.
    const preDispatchSpy = vi.fn()
    await expect(
      supervisor.spawn({
        host: ssh.host,
        provider: plainShellProvider,
        cwd: SSH_ROOT,
        workspaceRoot: SSH_ROOT,
        ownerId: 1,
        sessionId: 'pre-dispatch-abort',
        onDispatch: preDispatchSpy,
        persistent: coordinator.buildSpawnCallbacks({
          id: 'pre-dispatch-abort',
          providerId: PROVIDER_SHELL,
          profileId: PROFILE_SHELL,
          launchRevision: 1,
          workspaceRoot: SSH_ROOT,
          cwd: SSH_ROOT,
          title: 'Pre-dispatch abort',
          position: 0,
          active: true,
        }),
      }),
    ).rejects.toThrow('SSH create aborted')
    expect(preDispatchSpy).not.toHaveBeenCalled()
    expect(sessions.getPersistentSession('pre-dispatch-abort')).toBeUndefined()

    // Case 2: Error AFTER onDispatched fires preserves the durable launching record for @hvir_launch_op reconciliation.
    fireOnDispatched = true
    const postDispatchSpy = vi.fn()
    await expect(
      supervisor.spawn({
        host: ssh.host,
        provider: plainShellProvider,
        cwd: SSH_ROOT,
        workspaceRoot: SSH_ROOT,
        ownerId: 1,
        sessionId: 'post-dispatch-error',
        onDispatch: postDispatchSpy,
        persistent: coordinator.buildSpawnCallbacks({
          id: 'post-dispatch-error',
          providerId: PROVIDER_SHELL,
          profileId: PROFILE_SHELL,
          launchRevision: 1,
          workspaceRoot: SSH_ROOT,
          cwd: SSH_ROOT,
          title: 'Post-dispatch error',
          position: 1,
          active: false,
        }),
      }),
    ).rejects.toThrow('SSH create aborted')
    expect(postDispatchSpy).toHaveBeenCalledOnce()
    expect(sessions.getPersistentSession('post-dispatch-error')?.persistence.state).toBe(
      'launching',
    )

    coordinator.dispose()
    lifecycle.dispose()
    await supervisor.disposeAllAndWait()
  })

  it('aborts in-flight reconciles on dispose() and fences late queryByLaunchOp, queryExact, and terminateExact completions', async () => {
    // Exercise each remote reconciliation path independently with a fresh coordinator.
    const runDisposeFenceCase = async (
      kind: 'launching' | 'unknown' | 'termination-pending',
    ) => {
      const storage = createMemoryStorageHost()
      const writeSpy = vi.spyOn(storage, 'writeFile')
      const sessions = await TerminalSessionRegistry.load(storage, STORAGE_FILE)
      const supervisor = new PtySupervisor()
      const lifecycle = new TerminalLifecyclePublication()
      const events: TerminalLifecycleEvent[] = []
      lifecycle.subscribe((e) => events.push(e))

      const id = `dispose-${kind}`
      await sessions.reservePersistentSshLaunch({
        id,
        providerId: PROVIDER_SHELL,
        profileId: PROFILE_SHELL,
        launchRevision: 1,
        workspaceRoot: SSH_ROOT,
        cwd: SSH_ROOT,
        title: id,
        position: 0,
        active: true,
        launchOperationId: `op-${kind}`,
        incarnation: `inc-${kind}`,
      })
      if (kind !== 'launching') {
        await sessions.confirmPersistentSshCreated(id, `op-${kind}`, {
          serverPid: 9101,
          serverStartTime: 1700000900,
          sessionId: '$9',
          paneId: '%9',
        })
        if (kind === 'unknown') {
          await sessions.markPersistentSshUnknown(id, `inc-${kind}`)
        } else {
          await sessions.requestPersistentSshTermination(id, `stop-${kind}`)
        }
      }

      let capturedSignal: AbortSignal | undefined
      let resolveRemote!: () => void
      const remoteGate = new Promise<void>((resolve) => {
        resolveRemote = resolve
      })

      const ssh = createControllableSshHost({
        onQueryByLaunchOp: async (signal) => {
          capturedSignal = signal
          await remoteGate
          return {
            status: 'found',
            identity: {
              hostId: SSH_HOST_ID,
              ownerLineage: sessions.ownerLineage,
              terminalId: id,
              launchOperationId: `op-${kind}`,
              incarnation: `inc-${kind}`,
              serverPid: 9101,
              serverStartTime: 1700000900,
              sessionId: '$9',
              paneId: '%9',
              panePid: 9102,
            },
            metadata: {
              cols: 80,
              rows: 24,
              paneDead: false,
              alternateScreen: false,
              historySize: 0,
              historyLimit: 5000,
              title: 'sh',
            },
          }
        },
        onQueryExact: async (signal) => {
          capturedSignal = signal
          await remoteGate
          return {
            status: 'exited',
            metadata: {
              cols: 80,
              rows: 24,
              paneDead: true,
              alternateScreen: false,
              historySize: 0,
              historyLimit: 5000,
              title: 'sh',
              exitCode: 9,
            },
            exitCode: 9,
            signal: undefined,
          }
        },
        onTerminateExact: async (signal) => {
          capturedSignal = signal
          await remoteGate
          return { status: 'terminated' }
        },
      })

      const persistenceChanges: unknown[] = []
      const coordinator = new PersistentSshLifecycleCoordinator({
        ptySupervisor: supervisor,
        sessions,
        lifecycle,
        getHost: (hostId) => (hostId === SSH_HOST_ID ? ssh.host : undefined),
        onPersistenceChanged: (e) => persistenceChanges.push(e),
      })

      const reconcilePromise = coordinator.reconcileHost(ssh.host)
      while (!capturedSignal) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      expect(capturedSignal.aborted).toBe(false)

      const writesBeforeDispose = writeSpy.mock.calls.length
      const eventsBeforeDispose = events.length
      const changesBeforeDispose = persistenceChanges.length
      const stateBeforeDispose = sessions.getPersistentSession(id)?.persistence.state

      coordinator.dispose()
      expect(capturedSignal.aborted).toBe(true)

      resolveRemote()
      await reconcilePromise

      expect(writeSpy.mock.calls.length).toBe(writesBeforeDispose)
      expect(events.length).toBe(eventsBeforeDispose)
      expect(persistenceChanges.length).toBe(changesBeforeDispose)
      expect(sessions.getPersistentSession(id)?.persistence.state).toBe(
        stateBeforeDispose,
      )

      lifecycle.dispose()
      await supervisor.disposeAllAndWait()
    }

    await runDisposeFenceCase('launching')
    await runDisposeFenceCase('unknown')
    await runDisposeFenceCase('termination-pending')
  })
})
