import { describe, expect, it, vi } from 'vitest'

import {
  asHarnessProfileId,
  asHarnessProviderId,
  asHostId,
  hostPath,
  localPath,
  type HostConnectionState,
  type HostPath,
  type ProjectState,
} from '../src/shared'
import type {
  Disposer,
  PersistentTerminalAttachResult,
  PersistentTerminalAttachment,
  PersistentTerminalCreateResult,
  PersistentTerminalCreateSpec,
  PersistentTerminalDetachedEvent,
  PersistentTerminalLaunchOpQuery,
  PersistentTerminalLaunchOpResult,
  PersistentTerminalPort,
  PersistentTerminalProbeResult,
  PersistentTerminalQueryResult,
  PersistentTerminalRemoteExitEvent,
  PersistentTerminalTarget,
  PersistentTerminalTerminateResult,
  ProjectHost,
  PtyExit,
  PtyProcess,
} from '../src/main/project-host'
import { LocalHost } from '../src/main/project-host/local-host'
import { harnessProvider } from '../src/main/harness/harness-provider'
import {
  PtyPersistentUnavailableError,
  PtySupervisor,
} from '../src/main/pty/pty-supervisor'
import { TerminalSessionRegistry } from '../src/main/terminal/session-registry'
import { TerminalLifecyclePublication } from '../src/main/terminal/terminal-lifecycle-publication'
import type { TerminalLifecycleEvent } from '../src/main/terminal/terminal-lifecycle-contract'
import { PersistentSshLifecycleCoordinator } from '../src/main/terminal/persistent-ssh-lifecycle'
import { assembleSessionsObservation } from '../src/main/sessions/sessions-observation-port'
import { createWorkspaceCleanup } from '../src/main/workspace-cleanup'
import { WorkspaceRemovalCoordinator } from '../src/main/workspace-removal-coordinator'
import { RendererResourceScopes } from '../src/main/renderer-resource-scopes'
import type { WebPaneRouteRegistry } from '../src/main/web-pane/web-pane-route-registry'

const STORAGE_FILE = localPath('/user-data/terminal-sessions.json')
const SSH_HOST_ID = asHostId('ssh-dev')
const SSH_WORKSPACE = hostPath(SSH_HOST_ID, '/srv/repo')
const LOCAL_WORKSPACE = localPath('/tmp/local-repo')
const PROVIDER_SHELL = harnessProvider(asHarnessProviderId('plain-shell'))
const PROFILE_SHELL = asHarnessProfileId('plain-shell-default')

interface FakeAttachmentController {
  readonly attachment: PersistentTerminalAttachment
  readonly emitData: (data: string) => void
  readonly emitDetached: (reason: PersistentTerminalDetachedEvent['reason']) => void
  readonly emitRemoteExit: (exitCode?: number, signal?: string) => void
  readonly detachSpy: ReturnType<typeof vi.fn>
  readonly writeSpy: ReturnType<typeof vi.fn>
  readonly resizeSpy: ReturnType<typeof vi.fn>
}

function createFakeAttachment(
  target: PersistentTerminalTarget,
  attachmentId: string,
): FakeAttachmentController {
  const dataListeners = new Set<(data: string) => void>()
  const detachedListeners = new Set<(event: PersistentTerminalDetachedEvent) => void>()
  const exitListeners = new Set<(event: PersistentTerminalRemoteExitEvent) => void>()
  let closed = false
  const detachSpy = vi.fn(() => {
    closed = true
    dataListeners.clear()
  })
  const writeSpy = vi.fn()
  const resizeSpy = vi.fn()
  const attachment: PersistentTerminalAttachment = {
    attachmentId,
    target,
    hydration: { available: true, scrollback: '', historyTruncated: false },
    metadata: {
      title: 'shell',
      alternateScreen: false,
      historySize: 0,
      historyLimit: 5000,
      cols: 80,
      rows: 24,
      paneDead: false,
    },
    pty: {
      pid: 4242,
      get inputClosed() {
        return closed
      },
      onData: (cb) => {
        dataListeners.add(cb)
        return () => {
          dataListeners.delete(cb)
        }
      },
      write: (data) => {
        writeSpy(data)
      },
      writeConfirmed: (data) => {
        writeSpy(data)
        return Promise.resolve()
      },
      pause: vi.fn(),
      resume: vi.fn(),
      resize: (cols, rows) => {
        resizeSpy(cols, rows)
      },
    },
    detach: detachSpy,
    onDetached: (cb) => {
      detachedListeners.add(cb)
      return () => {
        detachedListeners.delete(cb)
      }
    },
    onRemoteExit: (cb) => {
      exitListeners.add(cb)
      return () => {
        exitListeners.delete(cb)
      }
    },
  }
  return {
    attachment,
    detachSpy,
    writeSpy,
    resizeSpy,
    emitData: (data) => {
      for (const cb of [...dataListeners]) cb(data)
    },
    emitDetached: (reason) => {
      for (const cb of [...detachedListeners]) cb({ attachmentId, reason })
    },
    emitRemoteExit: (exitCode, signal) => {
      for (const cb of [...exitListeners]) cb({ attachmentId, exitCode, signal })
    },
  }
}

function createFakeSshHost(
  options: {
    readonly hostId?: ReturnType<typeof asHostId>
    readonly create?: (
      spec: PersistentTerminalCreateSpec,
      signal?: AbortSignal,
    ) => Promise<PersistentTerminalCreateResult>
    readonly queryByLaunchOp?: (
      query: PersistentTerminalLaunchOpQuery,
      signal?: AbortSignal,
    ) => Promise<PersistentTerminalLaunchOpResult>
    readonly queryExact?: (
      target: PersistentTerminalTarget,
      signal?: AbortSignal,
    ) => Promise<PersistentTerminalQueryResult>
    readonly attach?: (
      target: PersistentTerminalTarget,
      opts?: { cols?: number; rows?: number },
      signal?: AbortSignal,
    ) => Promise<PersistentTerminalAttachResult>
    readonly terminateExact?: (
      target: PersistentTerminalTarget,
      signal?: AbortSignal,
    ) => Promise<PersistentTerminalTerminateResult>
  } = {},
) {
  const hostId = options.hostId ?? SSH_HOST_ID
  let state: HostConnectionState = 'connected'
  let generation = 1
  const stateListeners = new Set<(s: HostConnectionState) => void>()
  const spawnPtySpy = vi.fn<ProjectHost['spawnPty']>()
  let nextSessionNum = 1
  const attachments: FakeAttachmentController[] = []

  const createSpy = vi.fn(
    options.create ??
      ((spec: PersistentTerminalCreateSpec): Promise<PersistentTerminalCreateResult> => {
        const num = nextSessionNum++
        return Promise.resolve({
          status: 'created',
          identity: {
            hostId: spec.hostId,
            ownerLineage: spec.ownerLineage,
            terminalId: spec.terminalId,
            launchOperationId: spec.launchOperationId,
            incarnation: spec.incarnation,
            serverPid: 1001,
            serverStartTime: 1700000000,
            sessionId: `$${num}`,
            paneId: `%${num}`,
            panePid: 2000 + num,
          },
        })
      }),
  )
  const terminateExactSpy = vi.fn(
    options.terminateExact ??
      ((): Promise<PersistentTerminalTerminateResult> =>
        Promise.resolve({ status: 'terminated' })),
  )

  const port: PersistentTerminalPort = {
    probe: vi.fn((): Promise<PersistentTerminalProbeResult> =>
      Promise.resolve({
        available: true,
        tmuxVersion: '3.6',
        defaultTerminal: 'tmux-256color',
      }),
    ),
    create: createSpy,
    queryByLaunchOp: vi.fn(
      options.queryByLaunchOp ??
        ((): Promise<PersistentTerminalLaunchOpResult> =>
          Promise.resolve({ status: 'absent' })),
    ),
    queryExact: vi.fn(
      options.queryExact ??
        ((): Promise<PersistentTerminalQueryResult> =>
          Promise.resolve({
            status: 'live',
            metadata: {
              title: 'shell',
              alternateScreen: false,
              historySize: 0,
              historyLimit: 5000,
              cols: 80,
              rows: 24,
              paneDead: false,
            },
          })),
    ),
    attach: vi.fn(
      options.attach ??
        ((target: PersistentTerminalTarget): Promise<PersistentTerminalAttachResult> => {
          const ctrl = createFakeAttachment(target, `att-${attachments.length + 1}`)
          attachments.push(ctrl)
          return Promise.resolve({ status: 'attached', attachment: ctrl.attachment })
        }),
    ),
    terminateExact: terminateExactSpy,
  }

  const host = {
    hostId,
    get connectionState() {
      return state
    },
    watchTier: 'polling' as const,
    fileDeletion: { capability: 'unavailable' as const },
    get streamLocal() {
      return state === 'connected'
        ? {
            host: hostId,
            generation: `gen-${generation}`,
            signal: new AbortController().signal,
            assertCurrent: () => undefined,
            forward: vi.fn(),
          }
        : undefined
    },
    persistentTerminals: port,
    defaultShell: vi.fn(() => Promise.resolve('/bin/zsh')),
    spawnPty: spawnPtySpy,
    connect: vi.fn(() => {
      state = 'connected'
      generation += 1
      for (const cb of stateListeners) cb(state)
      return Promise.resolve()
    }),
    dispose: vi.fn(() => {
      state = 'disconnected'
      for (const cb of stateListeners) cb(state)
      return Promise.resolve()
    }),
    onConnectionState: (cb: (s: HostConnectionState) => void): Disposer => {
      stateListeners.add(cb)
      return () => {
        stateListeners.delete(cb)
      }
    },
  } as unknown as ProjectHost

  return {
    host,
    port,
    createSpy,
    terminateExactSpy,
    attachments,
    spawnPtySpy,
    setConnectionState: (next: HostConnectionState) => {
      state = next
      if (next === 'connected') generation += 1
      for (const cb of stateListeners) cb(state)
    },
  }
}

function createStorageHost() {
  let content: string | undefined
  const host = {
    hostId: asHostId('local'),
    connectionState: 'connected' as const,
    watchTier: 'native' as const,
    fileDeletion: { capability: 'unavailable' as const },
    readTextFile: vi.fn(() => {
      if (content === undefined) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        return Promise.reject(err)
      }
      return Promise.resolve(content)
    }),
    writeFile: vi.fn((_path, data: string | Uint8Array) => {
      content = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
      return Promise.resolve()
    }),
  } as unknown as ProjectHost
  return { host, readRaw: () => content }
}

function makeSpawnRecord(id: string, workspaceRoot: HostPath = SSH_WORKSPACE) {
  return {
    id,
    providerId: PROVIDER_SHELL.manifest.id,
    profileId: PROFILE_SHELL,
    launchRevision: 1,
    workspaceRoot,
    cwd: workspaceRoot,
    title: `Terminal ${id}`,
    position: 0,
    active: true,
  }
}

describe('Persistent SSH session lifetime, reconciliation, and lifecycle publication', () => {
  it('handles primary host disconnect and single pinned transport loss without emitting process exit, then reattaches to the same remote session', async () => {
    const storage = createStorageHost()
    const registry = await TerminalSessionRegistry.load(storage.host, STORAGE_FILE)
    const ssh = createFakeSshHost()
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()
    const events: TerminalLifecycleEvent[] = []
    lifecycle.subscribe((event) => events.push(event))

    const coordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions: registry,
      lifecycle,
      getHost: (id) => (id === SSH_HOST_ID ? ssh.host : undefined),
    })

    const exitEvents: Array<{ id: string; exit: PtyExit }> = []
    supervisor.onExit((info, exit) => exitEvents.push({ id: info.id, exit }))

    const spawn1 = makeSpawnRecord('ssh-1')
    const managed1 = await supervisor.spawn({
      host: ssh.host,
      provider: PROVIDER_SHELL,
      cwd: SSH_WORKSPACE,
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 1,
      ownerGeneration: 1,
      sessionId: 'ssh-1',
      persistent: coordinator.buildSpawnCallbacks(spawn1),
    })
    const spawn2 = makeSpawnRecord('ssh-2')
    const managed2 = await supervisor.spawn({
      host: ssh.host,
      provider: PROVIDER_SHELL,
      cwd: SSH_WORKSPACE,
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 1,
      ownerGeneration: 1,
      sessionId: 'ssh-2',
      persistent: coordinator.buildSpawnCallbacks(spawn2),
    })

    expect(ssh.spawnPtySpy).not.toHaveBeenCalled()
    expect(managed1.persistent).toBe(true)
    expect(managed2.persistent).toBe(true)

    const detachedReasons1: string[] = []
    const detachedReasons2: string[] = []
    supervisor.attach(
      'ssh-1',
      1,
      {
        onDetached: (reason) => detachedReasons1.push(reason),
      },
      1,
    )
    supervisor.attach(
      'ssh-2',
      1,
      {
        onDetached: (reason) => detachedReasons2.push(reason),
      },
      1,
    )

    // Loss of ONE pinned auxiliary terminal transport detaches ONLY ssh-1; ssh-2 stays attached!
    ssh.attachments[0]!.emitDetached('transport-lost')
    await Promise.resolve()
    await Promise.resolve()

    expect(exitEvents).toEqual([])
    expect(detachedReasons1).toEqual(['transport-lost'])
    expect(detachedReasons2).toEqual([])
    expect(supervisor.get('ssh-1')).toBeUndefined()
    expect(supervisor.get('ssh-2')).toBeDefined()
    expect(registry.get('ssh-1')?.persistence?.state).toBe('unknown')
    expect(registry.get('ssh-2')?.persistence?.state).toBe('live')

    // Reattaching ssh-1 keeps the exact same remote incarnation and does NOT call create() again.
    const reattached = await coordinator.reattach({
      id: 'ssh-1',
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 1,
      ownerGeneration: 2,
      cols: 100,
      rows: 30,
    })
    expect(reattached.outcome).toBe('started')
    if (reattached.outcome === 'started') {
      expect(reattached.reattached).toBe(true)
    }
    expect(ssh.createSpy).toHaveBeenCalledTimes(2)
    expect(supervisor.get('ssh-1')?.remoteIncarnation).toBe(managed1.remoteIncarnation)
    expect(registry.get('ssh-1')?.persistence?.state).toBe('live')

    // Primary host loss detaches both without emitting process exit.
    ssh.setConnectionState('disconnected')
    ssh.attachments[1]!.emitDetached('transport-lost')
    ssh.attachments[2]!.emitDetached('transport-lost')
    await coordinator.handleHostDisconnected(SSH_HOST_ID)
    expect(exitEvents).toEqual([])
    expect(registry.get('ssh-1')?.persistence?.state).toBe('unknown')
    expect(registry.get('ssh-2')?.persistence?.state).toBe('unknown')

    // Lifecycle publication recorded distinct attached -> detached -> attached transitions with zero raw tmux handles.
    expect(events.map((e) => `${e.terminalId}:${e.phase}`)).toContain('ssh-1:attached')
    expect(events.map((e) => `${e.terminalId}:${e.phase}`)).toContain('ssh-1:detached')
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain('$1')
    expect(serialized).not.toContain('%1')

    coordinator.dispose()
    await supervisor.disposeAllAndWait()
  })

  it('reconciles an interrupted launch via @hvir_launch_op without starting a duplicate process and refuses pre-create unavailability without falling back to raw spawnPty', async () => {
    const storage = createStorageHost()
    const registry = await TerminalSessionRegistry.load(storage.host, STORAGE_FILE)

    // 1. Pre-create refusal (tmux missing): never falls back to spawnPty, cleans up unstarted reservation.
    const unavailableSsh = createFakeSshHost({
      create: () =>
        Promise.resolve({
          status: 'unavailable',
          code: 'tmux-missing',
          message: 'tmux >= 3.4 is required on SSH hosts.',
        }),
    })
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()
    const coordinator1 = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions: registry,
      lifecycle,
      getHost: () => unavailableSsh.host,
    })

    await expect(
      supervisor.spawn({
        host: unavailableSsh.host,
        provider: PROVIDER_SHELL,
        cwd: SSH_WORKSPACE,
        workspaceRoot: SSH_WORKSPACE,
        ownerId: 1,
        ownerGeneration: 1,
        sessionId: 'ssh-no-tmux',
        persistent: coordinator1.buildSpawnCallbacks(makeSpawnRecord('ssh-no-tmux')),
      }),
    ).rejects.toBeInstanceOf(PtyPersistentUnavailableError)
    expect(unavailableSsh.spawnPtySpy).not.toHaveBeenCalled()
    expect(registry.get('ssh-no-tmux')).toBeUndefined()
    coordinator1.dispose()

    // 2. Lost launch acknowledgement ('uncertain' after dispatch): retains durable 'launching' across restart,
    // then reconciles via queryByLaunchOp without calling create() a second time.
    let capturedLaunchOp = ''
    let capturedIncarnation = ''
    const uncertainSsh = createFakeSshHost({
      create: (spec) => {
        capturedLaunchOp = spec.launchOperationId
        capturedIncarnation = spec.incarnation
        return Promise.resolve({
          status: 'uncertain',
          message: 'SSH transport dropped before create acknowledgement.',
        })
      },
      queryByLaunchOp: (query) => {
        if (query.launchOperationId !== capturedLaunchOp) {
          return Promise.resolve({ status: 'absent' })
        }
        return Promise.resolve({
          status: 'found',
          identity: {
            hostId: query.hostId,
            ownerLineage: query.ownerLineage,
            terminalId: 'ssh-lost-ack',
            launchOperationId: capturedLaunchOp,
            incarnation: capturedIncarnation,
            serverPid: 5050,
            serverStartTime: 1700001111,
            sessionId: '$7',
            paneId: '%7',
            panePid: 6060,
          },
          metadata: {
            title: 'recovered-shell',
            alternateScreen: false,
            historySize: 10,
            historyLimit: 5000,
            cols: 80,
            rows: 24,
            paneDead: false,
          },
        })
      },
    })
    const coordinator2 = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions: registry,
      lifecycle,
      getHost: () => uncertainSsh.host,
    })
    await expect(
      supervisor.spawn({
        host: uncertainSsh.host,
        provider: PROVIDER_SHELL,
        cwd: SSH_WORKSPACE,
        workspaceRoot: SSH_WORKSPACE,
        ownerId: 1,
        ownerGeneration: 1,
        sessionId: 'ssh-lost-ack',
        persistent: coordinator2.buildSpawnCallbacks(makeSpawnRecord('ssh-lost-ack')),
      }),
    ).rejects.toBeInstanceOf(PtyPersistentUnavailableError)
    coordinator2.dispose()

    // Simulate application restart by reloading registry from disk.
    const restartedRegistry = await TerminalSessionRegistry.load(
      storage.host,
      STORAGE_FILE,
    )
    expect(
      restartedRegistry.getPersistentSession('ssh-lost-ack')?.persistence.state,
    ).toBe('launching')

    const restartedCoordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions: restartedRegistry,
      lifecycle,
      getHost: () => uncertainSsh.host,
    })
    await restartedCoordinator.reconcileHost(uncertainSsh.host)
    expect(uncertainSsh.createSpy).toHaveBeenCalledTimes(1)
    expect(
      restartedRegistry.getPersistentSession('ssh-lost-ack')?.persistence.state,
    ).toBe('live')
    expect(
      restartedRegistry.getPersistentSession('ssh-lost-ack')?.target?.sessionId,
    ).toBe('$7')

    restartedCoordinator.dispose()
    await supervisor.disposeAllAndWait()
  })

  it('keeps exit during outage unknown until exact reconciliation proves exit, and leaves unknown on mismatch/unreachable', async () => {
    const storage = createStorageHost()
    const registry = await TerminalSessionRegistry.load(storage.host, STORAGE_FILE)
    let queryOutcome: PersistentTerminalQueryResult = {
      status: 'unreachable',
      message: 'offline',
    }
    const ssh = createFakeSshHost({
      queryExact: () => Promise.resolve(queryOutcome),
    })
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()
    const events: TerminalLifecycleEvent[] = []
    lifecycle.subscribe((event) => events.push(event))

    const coordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions: registry,
      lifecycle,
      getHost: () => ssh.host,
    })

    await supervisor.spawn({
      host: ssh.host,
      provider: PROVIDER_SHELL,
      cwd: SSH_WORKSPACE,
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 1,
      ownerGeneration: 1,
      sessionId: 'ssh-outage',
      persistent: coordinator.buildSpawnCallbacks(makeSpawnRecord('ssh-outage')),
    })
    ssh.attachments[0]!.emitDetached('transport-lost')
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.get('ssh-outage')?.persistence?.state).toBe('unknown')

    // Unreachable and mismatch MUST leave state unknown (never claim process loss).
    await coordinator.reconcileHost(ssh.host)
    expect(registry.get('ssh-outage')?.persistence?.state).toBe('unknown')

    queryOutcome = { status: 'mismatch', message: 'server pid changed' }
    await coordinator.reconcileHost(ssh.host)
    expect(registry.get('ssh-outage')?.persistence?.state).toBe('unknown')

    // Exact confirmed exit transitions to confirmed-exited and publishes lifecycle outcome.
    queryOutcome = {
      status: 'exited',
      metadata: {
        title: 'shell',
        alternateScreen: false,
        historySize: 0,
        historyLimit: 5000,
        cols: 80,
        rows: 24,
        paneDead: true,
        exitCode: 42,
      },
      exitCode: 42,
      signal: undefined,
    }
    await coordinator.reconcileHost(ssh.host)
    expect(registry.get('ssh-outage')?.persistence).toEqual({
      state: 'confirmed-exited',
      exitCode: 42,
    })
    expect(events.at(-1)?.phase).toBe('confirmed-exited')
    expect(events.at(-1)?.exitCode).toBe(42)

    coordinator.dispose()
    await supervisor.disposeAllAndWait()
  })

  it('enforces generation fences across concurrent/superseded attaches, late callbacks, and delayed stops for an old incarnation', async () => {
    const storage = createStorageHost()
    const registry = await TerminalSessionRegistry.load(storage.host, STORAGE_FILE)

    let resolveFirstAttach!: (result: PersistentTerminalAttachResult) => void
    let attachCalls = 0
    const controllers: FakeAttachmentController[] = []
    const ssh = createFakeSshHost({
      attach: async (target) => {
        attachCalls += 1
        if (attachCalls === 1) {
          const ctrl = createFakeAttachment(target, 'att-initial')
          controllers.push(ctrl)
          return { status: 'attached', attachment: ctrl.attachment }
        }
        if (attachCalls === 2) {
          return new Promise<PersistentTerminalAttachResult>((resolve) => {
            resolveFirstAttach = resolve
          })
        }
        const ctrl = createFakeAttachment(target, `att-${attachCalls}`)
        controllers.push(ctrl)
        return { status: 'attached', attachment: ctrl.attachment }
      },
    })
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()
    const coordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions: registry,
      lifecycle,
      getHost: () => ssh.host,
    })

    await supervisor.spawn({
      host: ssh.host,
      provider: PROVIDER_SHELL,
      cwd: SSH_WORKSPACE,
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 1,
      ownerGeneration: 1,
      sessionId: 'ssh-gen',
      persistent: coordinator.buildSpawnCallbacks(makeSpawnRecord('ssh-gen')),
    })
    // Detach initial attachment.
    controllers[0]!.emitDetached('transport-lost')
    await Promise.resolve()

    // Start attach #1 (ownerGen 2), coalesce a concurrent duplicate, then supersede with ownerGen 3!
    const p1 = coordinator.reattach({
      id: 'ssh-gen',
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 1,
      ownerGeneration: 2,
      cols: 80,
      rows: 24,
    })
    const p1Duplicate = coordinator.reattach({
      id: 'ssh-gen',
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 1,
      ownerGeneration: 2,
      cols: 80,
      rows: 24,
    })
    expect(p1Duplicate).toBe(p1)

    // Newer ownerGeneration 3 supersedes ownerGeneration 2!
    const p2 = coordinator.reattach({
      id: 'ssh-gen',
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 1,
      ownerGeneration: 3,
      cols: 120,
      rows: 40,
    })
    const res2 = await p2
    expect(res2.outcome).toBe('started')
    const activeAttachment = controllers[1]!
    const receivedOnNew: string[] = []
    supervisor.attach('ssh-gen', 1, { onData: (d) => receivedOnNew.push(d) }, 3)

    // Late resolution of superseded attach #1 MUST detach its own channel and NOT touch active gen 3!
    const target = registry.getPersistentSession('ssh-gen')!.target!
    const staleCtrl = createFakeAttachment(target, 'att-stale')
    resolveFirstAttach({ status: 'attached', attachment: staleCtrl.attachment })
    await p1
    expect(staleCtrl.detachSpy).toHaveBeenCalledOnce()
    expect(supervisor.get('ssh-gen')?.ownerGeneration).toBe(3)

    // Late data/detach/exit on initial attachment cannot affect active gen 3!
    controllers[0]!.emitData('stale-bytes')
    controllers[0]!.emitRemoteExit(99)
    activeAttachment.emitData('live-bytes')
    expect(receivedOnNew).toEqual(['live-bytes'])
    expect(supervisor.get('ssh-gen')?.ownerGeneration).toBe(3)

    // Delayed terminatePersistent for an OLD incarnation cannot detach the current incarnation!
    await supervisor.terminatePersistent(ssh.host, {
      ...target,
      incarnation: 'old-incarnation-token',
    })
    expect(supervisor.get('ssh-gen')?.ownerGeneration).toBe(3)
    expect(activeAttachment.detachSpy).not.toHaveBeenCalled()

    coordinator.dispose()
    await supervisor.disposeAllAndWait()
  })

  it('detaches on app shutdown and renderer disposal, while offline close, workspace close, and missing-workspace dismissal retain unresolved SSH records', async () => {
    const storage = createStorageHost()
    const registry = await TerminalSessionRegistry.load(storage.host, STORAGE_FILE)
    const ssh = createFakeSshHost()
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()
    const coordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions: registry,
      lifecycle,
      getHost: () => ssh.host,
    })

    await supervisor.spawn({
      host: ssh.host,
      provider: PROVIDER_SHELL,
      cwd: SSH_WORKSPACE,
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 10,
      ownerGeneration: 1,
      sessionId: 'ssh-stay',
      persistent: coordinator.buildSpawnCallbacks(makeSpawnRecord('ssh-stay')),
    })

    // Renderer disposal detaches ONLY — never calls terminateExact!
    supervisor.disposeOwner(10, 1)
    expect(ssh.attachments[0]!.detachSpy).toHaveBeenCalledOnce()
    expect(ssh.terminateExactSpy).not.toHaveBeenCalled()
    expect(registry.get('ssh-stay')?.persistence?.state).toBe('unknown')

    // Reattach, then simulate application shutdown (disposeAllAndWait): detaches ONLY!
    await coordinator.reattach({
      id: 'ssh-stay',
      workspaceRoot: SSH_WORKSPACE,
      ownerId: 10,
      ownerGeneration: 2,
      cols: 80,
      rows: 24,
    })
    await supervisor.disposeAllAndWait()
    expect(ssh.attachments[1]!.detachSpy).toHaveBeenCalledOnce()
    expect(ssh.terminateExactSpy).not.toHaveBeenCalled()

    // Offline close persists termination-pending and survives missing-workspace dismissal (ADR-033)
    // and confirmed workspace close (ADR-023), remaining visible in Sessions and unresolved list!
    const supervisor2 = new PtySupervisor()
    const coordinator2 = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor2,
      sessions: registry,
      lifecycle: new TerminalLifecyclePublication(),
      getHost: () => ssh.host,
    })
    ssh.setConnectionState('disconnected')
    const stopRes = await coordinator2.terminate('ssh-stay', SSH_WORKSPACE)
    expect(stopRes.outcome).toBe('termination-pending')
    expect(registry.getPersistentSession('ssh-stay')?.persistence.state).toBe(
      'termination-pending',
    )

    // Missing-workspace dismissal (ADR-033) forgets local/unprotected records but keeps unresolved SSH records!
    const scopes = new RendererResourceScopes()
    const cleanup = createWorkspaceCleanup({
      ptys: supervisor2,
      resources: scopes,
      sessions: registry,
      webPanes: {
        closeWorkspace: vi.fn(() => Promise.resolve()),
      } as unknown as WebPaneRouteRegistry,
      releaseHtmlPreviews: vi.fn(),
      persistentSsh: coordinator2,
    })
    const emptyProjectState: ProjectState = {
      revision: 1,
      activeProjectId: 'p-1',
      activeWorkspaceId: 'w-1',
      connectionState: 'disconnected',
      watchTier: 'polling',
      root: SSH_WORKSPACE,
      projects: [],
    }
    const removal = new WorkspaceRemovalCoordinator(
      {
        state: () => emptyProjectState,
        projectById: () => ({
          id: 'p-1',
          registeredRoot: SSH_WORKSPACE,
          displayName: 'Remote App',
          connectionState: 'disconnected',
          watchTier: 'polling',
          activeWorkspaceId: 'w-1',
          workspaces: [
            {
              id: 'w-1',
              root: SSH_WORKSPACE,
              name: 'repo',
              main: true,
              closed: false,
              missing: true,
              repository: false,
              changedFiles: 0,
            },
          ],
        }),
        dismissWorkspace: () => Promise.resolve(emptyProjectState),
      },
      cleanup,
    )
    await removal.removeMissingWorkspace('p-1', 'w-1')

    // Unresolved SSH session is STILL retained and reachable in unresolved list and Sessions projection!
    expect(coordinator2.listUnresolved().map((item) => item.id)).toEqual(['ssh-stay'])
    const sessionsProjection = assembleSessionsObservation({
      projectState: emptyProjectState,
      hosts: [
        {
          hostId: SSH_HOST_ID,
          label: 'ssh-dev',
          kind: 'ssh',
          connectionState: 'disconnected',
          watchTier: 'polling',
        },
      ],
      providers: [
        {
          id: PROVIDER_SHELL.manifest.id,
          displayName: 'Shell',
          telemetrySupported: false,
          sessionKind: 'shell',
        },
      ],
      sessions: registry.observationSnapshot(),
      ptys: supervisor2.observationSnapshot(),
    })
    expect(sessionsProjection.sessions).toHaveLength(1)
    expect(sessionsProjection.sessions[0]?.persistence?.state).toBe('termination-pending')

    // Reconnecting settles the pending termination cleanly!
    ssh.setConnectionState('connected')
    await coordinator2.reconcileHost(ssh.host)
    expect(ssh.terminateExactSpy).toHaveBeenCalledOnce()
    expect(registry.get('ssh-stay')).toBeUndefined()
    expect(coordinator2.listUnresolved()).toEqual([])

    coordinator2.dispose()
    await supervisor2.disposeAllAndWait()
  })

  it('preserves local direct-PTY behavior with zero tmux probes or persistentTerminals access', async () => {
    const localHost = new LocalHost()
    // Observable contract: LocalHost never exposes persistentTerminals.
    expect(Reflect.get(localHost, 'persistentTerminals')).toBeUndefined()

    const dataListeners = new Set<(d: string) => void>()
    const exitListeners = new Set<(e: PtyExit) => void>()
    const writeSpy = vi.fn()
    const resizeSpy = vi.fn()
    const killSpy = vi.fn()
    const fakeLocalPty: PtyProcess = {
      pid: 999,
      onData: (cb) => {
        dataListeners.add(cb)
        return () => {
          dataListeners.delete(cb)
        }
      },
      onExit: (cb) => {
        exitListeners.add(cb)
        return () => {
          exitListeners.delete(cb)
        }
      },
      write: writeSpy,
      writeConfirmed: (data) => {
        writeSpy(data)
        return Promise.resolve()
      },
      resize: resizeSpy,
      kill: killSpy,
    }
    const spawnPtySpy = vi.fn(() => Promise.resolve(fakeLocalPty))
    const fakeLocalHost = {
      hostId: asHostId('local'),
      connectionState: 'connected' as const,
      watchTier: 'native' as const,
      fileDeletion: { capability: 'unavailable' as const },
      persistentTerminals: undefined,
      defaultShell: () => Promise.resolve('/bin/zsh'),
      spawnPty: spawnPtySpy,
    } as unknown as ProjectHost

    const supervisor = new PtySupervisor()
    const managed = await supervisor.spawn({
      host: fakeLocalHost,
      provider: PROVIDER_SHELL,
      cwd: LOCAL_WORKSPACE,
      workspaceRoot: LOCAL_WORKSPACE,
      ownerId: 1,
      ownerGeneration: 1,
      sessionId: 'local-1',
    })
    expect(managed.persistent).toBeUndefined()
    expect(spawnPtySpy).toHaveBeenCalledOnce()
    supervisor.write('local-1', 1, 'echo hi\n', 1)
    supervisor.resize('local-1', 1, 100, 40, 1)
    expect(writeSpy).toHaveBeenCalledWith('echo hi\n')
    expect(resizeSpy).toHaveBeenCalledWith(100, 40)

    await supervisor.disposeAllAndWait()
    expect(killSpy).toHaveBeenCalledOnce()
  })
})
