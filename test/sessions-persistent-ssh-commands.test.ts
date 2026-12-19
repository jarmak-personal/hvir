import { describe, expect, it, vi } from 'vitest'

import { waitForHostConnectionState } from '../src/renderer/src/terminal/host-connection-waiter'
import { SessionsTerminalCommandCoordinator } from '../src/renderer/src/terminal/sessions-terminal-command-coordinator'
import type { TerminalWorkspaceController } from '../src/renderer/src/terminal/terminal-workspace-command-port'
import {
  SESSIONS_PROJECTION_VERSION,
  asHarnessProviderId,
  asHostId,
  asSessionsProjectHandle,
  asSessionsTerminalHandle,
  asSessionsWorkspaceHandle,
  asSessionsWorkspaceRuntimeId,
  hostPath,
  sessionsWorkspaceQualifier,
  type HvirApi,
  type ProjectState,
  type SessionsProjectionRow,
  type SessionsProjectionSnapshot,
} from '../src/shared'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFixture(
  connectionState: 'connected' | 'disconnected' = 'disconnected',
  persistenceState: 'unknown' | 'live' | 'termination-pending' = 'unknown',
) {
  const hostId = asHostId('ssh:remote-1')
  const root = hostPath(hostId, '/srv/app')
  let state: ProjectState = {
    revision: 1,
    root,
    connectionState,
    watchTier: 'polling',
    activeProjectId: 'proj-1',
    activeWorkspaceId: 'ws-other',
    projects: [
      {
        id: 'proj-1',
        registeredRoot: root,
        displayName: 'Remote App',
        connectionState,
        watchTier: 'polling',
        activeWorkspaceId: 'ws-1',
        workspaces: [
          {
            id: 'ws-1',
            root,
            name: 'main',
            main: true,
            closed: false,
            missing: false,
            repository: true,
            changedFiles: 0,
          },
        ],
      },
    ],
  }
  const unsupported = { status: 'unsupported' as const }
  const targetHandle = asSessionsTerminalHandle('ssh-target')
  const siblingHandle = asSessionsTerminalHandle('ssh-sibling')
  const qualifier = sessionsWorkspaceQualifier(1, 0, 0)
  const makeRow = (handle: typeof targetHandle): SessionsProjectionRow => ({
    handle,
    project: { id: asSessionsProjectHandle('proj-opaque'), name: 'Remote App' },
    workspace: {
      id: asSessionsWorkspaceHandle('ws-opaque'),
      name: 'main',
      main: true,
      qualifier,
    },
    host: {
      id: hostId,
      label: 'remote-1',
      kind: 'ssh',
      connectionState,
    },
    provider: { id: asHarnessProviderId('claude-code'), name: 'Claude', kind: 'agent' },
    profile: unsupported,
    title: 'Claude',
    lifecycle: 'retained',
    connectionState,
    persistence: { state: persistenceState },
    attention: unsupported,
    working: unsupported,
    model: unsupported,
    context: unsupported,
    turn: unsupported,
    telemetryFreshness: unsupported,
    usage: unsupported,
  })

  const row = makeRow(targetHandle)
  const sibling = makeRow(siblingHandle)
  let snapshot: SessionsProjectionSnapshot = {
    version: SESSIONS_PROJECTION_VERSION,
    demandGeneration: 2,
    revision: 4,
    sourceRevision: 4,
    status: 'available',
    rows: [row, sibling],
    workspaces: [
      {
        projectId: row.project.id,
        projectName: 'Remote App',
        workspaceId: row.workspace.id,
        qualifier,
        workspaceName: 'main',
        main: true,
        closed: false,
        missing: false,
        host: row.host,
      },
    ],
  }

  const controller: TerminalWorkspaceController = {
    hasSession: vi.fn((id: string) => id === targetHandle || id === siblingHandle),
    selectSession: vi.fn(() => true),
    launchSession: vi.fn(),
    demandPersistentSession: vi.fn(() => true),
    releasePersistentDemand: vi.fn(),
    transferOut: vi.fn(),
    transferIn: vi.fn(),
  }

  return {
    hostId,
    row,
    sibling,
    getState: () => state,
    setState: (next: ProjectState) => {
      state = next
    },
    getSnapshot: () => snapshot,
    setSnapshot: (next: SessionsProjectionSnapshot) => {
      snapshot = next
    },
    controller,
  }
}

describe('SessionsTerminalCommandCoordinator persistent SSH commands', () => {
  it('coalesces overlapping reconnect and interact calls, isolates single-caller abort, and wakes only the target session', async () => {
    const fx = makeFixture('disconnected', 'unknown')
    const connectGate = deferred<void>()
    const reattachGate = deferred<{ outcome: 'attached'; instanceId: string }>()

    const invoke = vi.fn((channel: string) => {
      if (channel === 'sessions:persistent-action') {
        return Promise.resolve({
          outcome: 'resolved' as const,
          handle: fx.row.handle,
          workspaceQualifier: fx.row.workspace.qualifier,
          workspaceRuntimeId: asSessionsWorkspaceRuntimeId('ws-1'),
          hostId: fx.hostId,
          persistence: { state: 'unknown' as const },
        })
      }
      return Promise.reject(new Error(`Unexpected IPC ${channel}`))
    })
    const connectHost = vi.fn(() => connectGate.promise)
    const prepare = vi.fn(() => Promise.resolve())
    const release = vi.fn()
    const waitForSession = vi.fn(() => Promise.resolve())
    const reattachSession = vi.fn(() => reattachGate.promise)

    const coordinator = new SessionsTerminalCommandCoordinator({
      api: { invoke } as Pick<HvirApi, 'invoke'>,
      state: fx.getState,
      snapshot: fx.getSnapshot,
      accept: fx.setState,
      connectHost,
      prepare,
      release,
      waitForSession,
      reattachSession,
      controller: () => fx.controller,
      complete: vi.fn(),
    })

    const ac1 = new AbortController()
    const ac2 = new AbortController()

    const first = coordinator.reconnectPersistent(fx.row, fx.getSnapshot(), ac1.signal)
    const second = coordinator.interactPersistent(fx.row, fx.getSnapshot(), ac2.signal)

    // Aborting caller 1 must reject caller 1 without killing caller 2's coalesced workflow.
    ac1.abort(new Error('caller-1-cancelled'))
    await expect(first).rejects.toThrow('caller-1-cancelled')

    connectGate.resolve()
    reattachGate.resolve({ outcome: 'attached', instanceId: 'pty-1' })

    const attachedResult = await second
    expect(attachedResult).toMatchObject({
      outcome: 'attached',
      handle: fx.row.handle,
      workspaceRuntimeId: 'ws-1',
    })

    // Only ONE IPC resolve, ONE connectHost, ONE prepare, ONE single-target demand, ONE reattach, ZERO fresh launches.
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(connectHost).toHaveBeenCalledTimes(1)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(reattachSession).toHaveBeenCalledTimes(1)
    expect(fx.controller.demandPersistentSession).toHaveBeenCalledTimes(1)
    expect(fx.controller.demandPersistentSession).toHaveBeenCalledWith(fx.row.handle)
    expect(fx.controller.launchSession).not.toHaveBeenCalled()
    // Demand stays held only while caller 2's revocable Interact lease is active.
    expect(fx.controller.releasePersistentDemand).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledWith('ws-1')

    // Releasing caller 2's view-owned Interact lease releases persistentDemanded immediately.
    if (attachedResult.outcome !== 'attached') throw new Error('expected attached')
    attachedResult.releaseDemand?.()
    expect(fx.controller.releasePersistentDemand).toHaveBeenCalledTimes(1)
    expect(fx.controller.releasePersistentDemand).toHaveBeenCalledWith(fx.row.handle)
  })

  it('binds late-coalescing Interact demand after demandPersistentSession and releases it on lease drop', async () => {
    const fx = makeFixture('connected', 'unknown')
    const reattachGate = deferred<{ outcome: 'attached'; instanceId: string }>()
    const coordinator = new SessionsTerminalCommandCoordinator({
      api: {
        invoke: vi.fn(() =>
          Promise.resolve({
            outcome: 'resolved' as const,
            handle: fx.row.handle,
            workspaceQualifier: fx.row.workspace.qualifier,
            workspaceRuntimeId: asSessionsWorkspaceRuntimeId('ws-1'),
            hostId: fx.hostId,
            persistence: { state: 'unknown' as const },
          }),
        ),
      } as Pick<HvirApi, 'invoke'>,
      state: fx.getState,
      snapshot: fx.getSnapshot,
      accept: fx.setState,
      connectHost: vi.fn(() => Promise.resolve()),
      prepare: vi.fn(() => Promise.resolve()),
      release: vi.fn(),
      waitForSession: vi.fn(() => Promise.resolve()),
      reattachSession: vi.fn(() => reattachGate.promise),
      controller: () => fx.controller,
      complete: vi.fn(),
    })

    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const reconnect = coordinator.reconnectPersistent(
      fx.row,
      fx.getSnapshot(),
      ac1.signal,
    )
    await vi.waitFor(() =>
      expect(fx.controller.demandPersistentSession).toHaveBeenCalledTimes(1),
    )

    // Interact joins AFTER demandPersistentSession already ran.
    const interact = coordinator.interactPersistent(fx.row, fx.getSnapshot(), ac2.signal)
    reattachGate.resolve({ outcome: 'attached', instanceId: 'pty-late' })

    await reconnect
    const interactResult = await interact
    expect(interactResult.outcome).toBe('attached')
    expect(fx.controller.releasePersistentDemand).not.toHaveBeenCalled()

    if (interactResult.outcome !== 'attached') throw new Error('expected attached')
    interactResult.releaseDemand?.()
    expect(fx.controller.releasePersistentDemand).toHaveBeenCalledTimes(1)
    expect(fx.controller.releasePersistentDemand).toHaveBeenCalledWith(fx.row.handle)
  })

  it('releases persistentDemanded when a coalesced Interact caller aborts before attach settles', async () => {
    const fx = makeFixture('disconnected', 'unknown')
    const reattachGate = deferred<{ outcome: 'attached'; instanceId: string }>()
    const coordinator = new SessionsTerminalCommandCoordinator({
      api: {
        invoke: vi.fn(() =>
          Promise.resolve({
            outcome: 'resolved' as const,
            handle: fx.row.handle,
            workspaceQualifier: fx.row.workspace.qualifier,
            workspaceRuntimeId: asSessionsWorkspaceRuntimeId('ws-1'),
            hostId: fx.hostId,
            persistence: { state: 'unknown' as const },
          }),
        ),
      } as Pick<HvirApi, 'invoke'>,
      state: fx.getState,
      snapshot: fx.getSnapshot,
      accept: fx.setState,
      connectHost: vi.fn(() => Promise.resolve()),
      prepare: vi.fn(() => Promise.resolve()),
      release: vi.fn(),
      waitForSession: vi.fn(() => Promise.resolve()),
      reattachSession: vi.fn(() => reattachGate.promise),
      controller: () => fx.controller,
      complete: vi.fn(),
    })

    const reconnectAc = new AbortController()
    const interactAc = new AbortController()
    const reconnectPromise = coordinator.reconnectPersistent(
      fx.row,
      fx.getSnapshot(),
      reconnectAc.signal,
    )
    const interactPromise = coordinator.interactPersistent(
      fx.row,
      fx.getSnapshot(),
      interactAc.signal,
    )

    // Interact caller aborts while reconnect caller remains active.
    interactAc.abort(new Error('interact-view-departed'))
    await expect(interactPromise).rejects.toThrow('interact-view-departed')

    reattachGate.resolve({ outcome: 'attached', instanceId: 'pty-1' })
    await expect(reconnectPromise).resolves.toMatchObject({ outcome: 'attached' })

    // Because no active Interact demand lease remains, persistentDemanded MUST be released!
    expect(fx.controller.releasePersistentDemand).toHaveBeenCalledWith(fx.row.handle)
  })

  it('revokes demand and cleans up on cancellation at each async boundary without touching remote process', async () => {
    for (const stage of [
      'resolve',
      'connect',
      'prepare',
      'waitForSession',
      'reattach',
    ] as const) {
      const fx = makeFixture('disconnected', 'unknown')
      const gate = deferred<void>()
      const ac = new AbortController()

      const invoke = vi.fn(async (_channel: string, _req?: unknown) => {
        if (stage === 'resolve') {
          ac.abort(new Error('cancelled-at-resolve'))
          await gate.promise
        }
        return {
          outcome: 'resolved' as const,
          handle: fx.row.handle,
          workspaceQualifier: fx.row.workspace.qualifier,
          workspaceRuntimeId: asSessionsWorkspaceRuntimeId('ws-1'),
          hostId: fx.hostId,
          persistence: { state: 'unknown' as const },
        }
      })
      const connectHost = vi.fn((_hostId: string, signal?: AbortSignal) => {
        if (stage === 'connect') {
          ac.abort(new Error('cancelled-at-connect'))
          try {
            signal?.throwIfAborted()
          } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error('aborted'))
          }
        }
        return Promise.resolve()
      })
      const prepare = vi.fn((_ws: string, _launch?: boolean, signal?: AbortSignal) => {
        if (stage === 'prepare') {
          ac.abort(new Error('cancelled-at-prepare'))
          try {
            signal?.throwIfAborted()
          } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error('aborted'))
          }
        }
        return Promise.resolve()
      })
      const release = vi.fn()
      const waitForSession = vi.fn((_ws: string, _id: string, signal?: AbortSignal) => {
        if (stage === 'waitForSession') {
          ac.abort(new Error('cancelled-at-wait'))
          try {
            signal?.throwIfAborted()
          } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error('aborted'))
          }
        }
        return Promise.resolve()
      })
      const reattachSession = vi.fn(() => {
        if (stage === 'reattach') {
          ac.abort(new Error('cancelled-at-reattach'))
        }
        return Promise.resolve({ outcome: 'attached' as const, instanceId: 'pty-1' })
      })

      const coordinator = new SessionsTerminalCommandCoordinator({
        api: { invoke } as Pick<HvirApi, 'invoke'>,
        state: fx.getState,
        snapshot: fx.getSnapshot,
        accept: fx.setState,
        connectHost,
        prepare,
        release,
        waitForSession,
        reattachSession,
        controller: () => fx.controller,
        complete: vi.fn(),
      })

      const promise = coordinator.interactPersistent(fx.row, fx.getSnapshot(), ac.signal)
      if (stage === 'resolve') gate.resolve()
      await expect(promise).rejects.toThrow(
        `cancelled-at-${stage === 'waitForSession' ? 'wait' : stage}`,
      )

      if (stage === 'prepare' || stage === 'waitForSession' || stage === 'reattach') {
        expect(release).toHaveBeenCalledWith('ws-1')
      }
      if (stage === 'reattach') {
        expect(fx.controller.releasePersistentDemand).toHaveBeenCalledWith(fx.row.handle)
      }
      // Never sends terminate or abandon on cancellation.
      expect(
        invoke.mock.calls.some(
          ([, req]) =>
            typeof req === 'object' &&
            req !== null &&
            'action' in req &&
            (req.action === 'terminate' || req.action === 'abandon'),
        ),
      ).toBe(false)
    }
  })

  it('refreshes sourceRevision after connectHost before retrying termination, and treats vanished rows as terminated', async () => {
    const fx = makeFixture('disconnected', 'termination-pending')
    const invoke = vi.fn(() => Promise.resolve({ outcome: 'terminated' as const }))
    const connectHost = vi.fn(() => {
      // Simulate main bumping sourceRevision once SSH reconnects.
      const prev = fx.getSnapshot()
      fx.setSnapshot({
        ...prev,
        revision: 7,
        sourceRevision: 7,
      })
      return Promise.resolve()
    })

    const coordinator = new SessionsTerminalCommandCoordinator({
      api: { invoke } as Pick<HvirApi, 'invoke'>,
      state: fx.getState,
      snapshot: fx.getSnapshot,
      accept: fx.setState,
      connectHost,
      prepare: vi.fn(() => Promise.resolve()),
      release: vi.fn(),
      controller: () => fx.controller,
      complete: vi.fn(),
    })

    const res = await coordinator.resolvePersistentTermination(
      fx.row,
      fx.getSnapshot(),
      'retry',
      new AbortController().signal,
    )
    expect(res).toEqual({ outcome: 'terminated' })
    expect(connectHost).toHaveBeenCalledWith(fx.hostId, expect.any(AbortSignal))
    expect(invoke).toHaveBeenCalledWith(
      'sessions:persistent-action',
      expect.objectContaining({
        sourceRevision: 7,
        handle: fx.row.handle,
        action: 'terminate',
      }),
    )

    // Case 2: row already reconciled away during connectHost.
    const fx2 = makeFixture('disconnected', 'termination-pending')
    const invoke2 = vi.fn()
    const coordinator2 = new SessionsTerminalCommandCoordinator({
      api: { invoke: invoke2 } as Pick<HvirApi, 'invoke'>,
      state: fx2.getState,
      snapshot: fx2.getSnapshot,
      accept: fx2.setState,
      connectHost: vi.fn(() => {
        fx2.setSnapshot({ ...fx2.getSnapshot(), rows: [fx2.sibling], sourceRevision: 8 })
        return Promise.resolve()
      }),
      prepare: vi.fn(() => Promise.resolve()),
      release: vi.fn(),
      controller: () => fx2.controller,
      complete: vi.fn(),
    })
    await expect(
      coordinator2.resolvePersistentTermination(
        fx2.row,
        fx2.getSnapshot(),
        'retry',
        new AbortController().signal,
      ),
    ).resolves.toEqual({ outcome: 'terminated' })
    expect(invoke2).not.toHaveBeenCalled()
  })

  it('waits for asynchronous projection refresh after connectHost and retries once on stale-projection', async () => {
    const fx = makeFixture('disconnected', 'termination-pending')
    const listeners = new Set<() => void>()
    const subscribeSnapshot = (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
    const publishSnapshot = (next: SessionsProjectionSnapshot) => {
      fx.setSnapshot(next)
      for (const listener of [...listeners]) listener()
    }

    const invoke = vi.fn((_channel: string, req?: { sourceRevision?: number }) => {
      // Simulate one more concurrent revision bump on revision 9, succeeding on revision 10.
      if (req?.sourceRevision === 9) {
        setTimeout(() => {
          publishSnapshot({
            ...fx.getSnapshot(),
            revision: 10,
            sourceRevision: 10,
          })
        }, 5)
        return Promise.resolve({
          outcome: 'unavailable' as const,
          reason: 'stale-projection' as const,
        })
      }
      return Promise.resolve({ outcome: 'terminated' as const })
    })

    // connectHost resolves BEFORE the refreshed Sessions projection arrives asynchronously!
    const connectHost = vi.fn(() => {
      setTimeout(() => {
        publishSnapshot({
          ...fx.getSnapshot(),
          revision: 9,
          sourceRevision: 9,
          rows: fx.getSnapshot().rows.map((candidate) => ({
            ...candidate,
            connectionState: 'connected',
          })),
        })
      }, 10)
      return Promise.resolve()
    })

    const coordinator = new SessionsTerminalCommandCoordinator({
      api: { invoke } as Pick<HvirApi, 'invoke'>,
      state: fx.getState,
      snapshot: fx.getSnapshot,
      subscribeSnapshot,
      accept: fx.setState,
      connectHost,
      prepare: vi.fn(() => Promise.resolve()),
      release: vi.fn(),
      controller: () => fx.controller,
      complete: vi.fn(),
    })

    const result = await coordinator.resolvePersistentTermination(
      fx.row,
      fx.getSnapshot(),
      'retry',
      new AbortController().signal,
    )
    expect(result).toEqual({ outcome: 'terminated' })
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'sessions:persistent-action',
      expect.objectContaining({ sourceRevision: 9, action: 'terminate' }),
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'sessions:persistent-action',
      expect.objectContaining({ sourceRevision: 10, action: 'terminate' }),
    )
  })

  it('rejects waitForHostConnectionState on timeout instead of treating timeout as connected, and surfaces retryable unavailable', async () => {
    vi.useFakeTimers()
    try {
      const fx = makeFixture('disconnected', 'unknown')
      const waiters = new Set<() => void>()

      // Timeout when host stays disconnected must REJECT, never resolve as connected.
      const timedOut = waitForHostConnectionState({
        hostId: fx.hostId,
        getState: fx.getState,
        waiters,
        timeoutMs: 100,
      })
      const assertion = expect(timedOut).rejects.toThrow('Timed out waiting')
      await vi.advanceTimersByTimeAsync(100)
      await assertion
      expect(waiters.size).toBe(0)

      // Abort rejects immediately and cleans up listeners.
      const ac = new AbortController()
      const aborted = waitForHostConnectionState({
        hostId: fx.hostId,
        getState: fx.getState,
        waiters,
        signal: ac.signal,
        timeoutMs: 1000,
      })
      ac.abort(new Error('view-left'))
      await expect(aborted).rejects.toThrow('view-left')
      expect(waiters.size).toBe(0)

      // Coordinator maps host connect timeout to a retryable unavailable result.
      const coordinator = new SessionsTerminalCommandCoordinator({
        api: {
          invoke: vi.fn(() =>
            Promise.resolve({
              outcome: 'resolved' as const,
              handle: fx.row.handle,
              workspaceQualifier: fx.row.workspace.qualifier,
              workspaceRuntimeId: asSessionsWorkspaceRuntimeId('ws-1'),
              hostId: fx.hostId,
              persistence: { state: 'unknown' as const },
            }),
          ),
        } as Pick<HvirApi, 'invoke'>,
        state: fx.getState,
        snapshot: fx.getSnapshot,
        accept: fx.setState,
        connectHost: vi.fn(() =>
          Promise.reject(new Error('Timed out waiting for SSH host connection')),
        ),
        prepare: vi.fn(() => Promise.resolve()),
        release: vi.fn(),
        reattachSession: vi.fn(() =>
          Promise.resolve({ outcome: 'attached' as const, instanceId: 'pty-1' }),
        ),
        controller: () => fx.controller,
        complete: vi.fn(),
      })
      await expect(
        coordinator.reconnectPersistent(
          fx.row,
          fx.getSnapshot(),
          new AbortController().signal,
        ),
      ).resolves.toEqual({
        outcome: 'unavailable',
        message: 'Timed out waiting for SSH host connection',
        retryable: true,
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
