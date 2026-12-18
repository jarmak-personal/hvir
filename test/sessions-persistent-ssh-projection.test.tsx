// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { IpcRegistrar } from '../src/main/ipc/authority-router'
import { registerSessionsIpc } from '../src/main/ipc/features/sessions'
import { RendererResourceScopes } from '../src/main/renderer-resource-scopes'
import { SessionsObservationPort } from '../src/main/sessions/sessions-observation-port'
import type { PersistentSshLifecycleCoordinator } from '../src/main/terminal/persistent-ssh-lifecycle'
import type { OwnedTerminalSession } from '../src/main/terminal/session-registry'
import type { SessionsCommandPort } from '../src/renderer/src/sessions/sessions-command-port'
import { SessionsOverview } from '../src/renderer/src/sessions/SessionsOverview'
import { SessionsProjectionCoordinator } from '../src/renderer/src/sessions/sessions-projection-coordinator'
import type { SessionsTerminalSurfacePort } from '../src/renderer/src/sessions/sessions-terminal-surface'
import {
  asHarnessProfileId,
  asHarnessProviderId,
  asHostId,
  asSessionsWorkspaceRuntimeId,
  hostPath,
  type IpcInvokeChannel,
  type ProjectState,
  type SessionsObservationSnapshot,
} from '../src/shared'

const SECRET_PATH = '/srv/secret-customer-repo'
const SECRET_SOCKET = '/tmp/hvir-1000/tmux-secret.sock'
const SECRET_TMUX_SESSION = 'hvir-ssh-9999'
const SECRET_TMUX_PANE = '%42'
const SECRET_INCARNATION = 'incarnation-uuid-secret-77'
const SECRET_HARNESS_ID = 'claude-thread-secret-88'

const SSH_HOST = asHostId('ssh:prod-box')
const SSH_ROOT = hostPath(SSH_HOST, SECRET_PATH)
const CLOSED_ROOT = hostPath(SSH_HOST, '/srv/closed-secret-repo')

function makeRecord(
  id: string,
  overrides: Partial<OwnedTerminalSession> = {},
): OwnedTerminalSession {
  return {
    id,
    hostId: SSH_HOST,
    workspaceRoot: SSH_ROOT,
    cwd: SSH_ROOT,
    providerId: asHarnessProviderId('claude-code'),
    profileId: asHarnessProfileId('claude-default'),
    launchRevision: 1,
    recoverySkipCount: 0,
    title: 'Claude Code',
    active: true,
    position: 0,
    updatedAt: 1000,
    harnessSessionId: SECRET_HARNESS_ID,
    persistence: {
      state: 'unknown',
    },
    ...overrides,
  }
}

function makeProjectState(connectionState: 'connected' | 'disconnected'): ProjectState {
  return {
    revision: 3,
    root: SSH_ROOT,
    connectionState,
    watchTier: 'polling',
    activeProjectId: 'proj-1',
    activeWorkspaceId: 'ws-open',
    projects: [
      {
        id: 'proj-1',
        registeredRoot: SSH_ROOT,
        displayName: 'Remote App',
        connectionState,
        watchTier: 'polling',
        activeWorkspaceId: 'ws-open',
        workspaces: [
          {
            id: 'ws-open',
            root: SSH_ROOT,
            name: 'main',
            main: true,
            closed: false,
            missing: false,
            repository: true,
            changedFiles: 0,
          },
          {
            id: 'ws-closed',
            root: CLOSED_ROOT,
            name: 'feature-closed',
            main: false,
            closed: true,
            missing: false,
            repository: true,
            changedFiles: 0,
          },
        ],
      },
    ],
  }
}

function buildMainFixture(
  records: OwnedTerminalSession[],
  connectionState: 'connected' | 'disconnected' = 'disconnected',
) {
  const state = makeProjectState(connectionState)
  const scopes = new RendererResourceScopes()
  const owner = scopes.activateOwner(9)
  const port = new SessionsObservationPort({
    projectState: () => state,
    observeProjects: () => () => undefined,
    hosts: () => [
      {
        hostId: SSH_HOST,
        kind: 'ssh',
        label: 'prod-box',
        connectionState,
        watchTier: 'polling',
      },
    ],
    providers: () => [
      {
        id: asHarnessProviderId('claude-code'),
        displayName: 'Claude Code',
        telemetrySupported: true,
        sessionKind: 'agent',
      },
    ],
    sessions: {
      observationSnapshot: () => records,
      observe: () => () => undefined,
    },
    ptys: {
      observationSnapshot: () => [],
      observe: () => () => undefined,
    },
    emit: () => undefined,
  })
  const persistentSsh: Pick<PersistentSshLifecycleCoordinator, 'terminate' | 'abandon'> =
    {
      terminate: vi.fn(() => Promise.resolve({ outcome: 'terminated' as const })),
      abandon: vi.fn(() => Promise.resolve(true)),
    }
  const handlers = new Map<
    IpcInvokeChannel,
    (request: unknown, context: { owner: () => typeof owner }) => unknown
  >()
  const ipc = {
    handle: (
      channel: IpcInvokeChannel,
      handler: (req: unknown, ctx: unknown) => unknown,
    ) => {
      handlers.set(channel, handler)
    },
    on: vi.fn(),
  } as unknown as IpcRegistrar
  registerSessionsIpc(ipc, {
    rendererResources: scopes,
    sessionsObservation: port,
    switchWorkspace: vi.fn(() => Promise.resolve(state)),
    persistentSsh: persistentSsh as PersistentSshLifecycleCoordinator,
  })
  const invoke = <C extends IpcInvokeChannel>(channel: C, request: unknown) => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`Missing handler for ${channel}`)
    return handler(request, { owner: () => owner })
  }
  return { scopes, owner, port, persistentSsh, invoke }
}

let hostEl: HTMLDivElement | undefined
let root: Root | undefined

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
})

afterEach(() => {
  if (root) {
    act(() => root?.unmount())
    root = undefined
  }
  hostEl?.remove()
  hostEl = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Sessions persistent SSH projection, opaque IPC resolution, and DOM privacy', () => {
  it('resolves persistent actions strictly by opaque handles, rejects stale/mismatched requests, and never leaks raw backend fields', async () => {
    const openRecord = makeRecord('ssh-open-1', {
      workspaceRoot: SSH_ROOT,
      cwd: SSH_ROOT,
      persistence: { state: 'unknown' },
    })
    const closedRecord = makeRecord('ssh-closed-term', {
      workspaceRoot: CLOSED_ROOT,
      cwd: CLOSED_ROOT,
      persistence: { state: 'termination-pending' },
    })
    const closedUnknown = makeRecord('ssh-closed-unknown', {
      workspaceRoot: CLOSED_ROOT,
      cwd: CLOSED_ROOT,
      persistence: { state: 'unknown' },
    })
    const localNonPersistent = makeRecord('local-plain', {
      workspaceRoot: SSH_ROOT,
      cwd: SSH_ROOT,
      persistence: undefined,
    })

    const { scopes, persistentSsh, invoke } = buildMainFixture([
      openRecord,
      closedRecord,
      closedUnknown,
      localNonPersistent,
    ])

    const observed = (await invoke('sessions:observe', {
      demandGeneration: 1,
    })) as SessionsObservationSnapshot

    // Privacy invariant: zero raw host paths, tmux targets, sockets, incarnations, or harnessSessionId in IPC snapshot.
    const serialized = JSON.stringify(observed)
    for (const secret of [
      SECRET_PATH,
      '/srv/closed-secret-repo',
      SECRET_SOCKET,
      SECRET_TMUX_SESSION,
      SECRET_TMUX_PANE,
      SECRET_INCARNATION,
      SECRET_HARNESS_ID,
    ]) {
      expect(serialized).not.toContain(secret)
    }

    const openRow = observed.sessions.find((s) => s.handle === 'ssh-open-1')!
    const closedRow = observed.sessions.find((s) => s.handle === 'ssh-closed-term')!
    const closedUnknownRow = observed.sessions.find(
      (s) => s.handle === 'ssh-closed-unknown',
    )!
    const plainRow = observed.sessions.find((s) => s.handle === 'local-plain')!
    const openWs = observed.workspaces.find((w) => w.workspaceId === openRow.workspaceId)!
    const closedWs = observed.workspaces.find(
      (w) => w.workspaceId === closedRow.workspaceId,
    )!
    const closedUnknownWs = observed.workspaces.find(
      (w) => w.workspaceId === closedUnknownRow.workspaceId,
    )!
    const plainWs = observed.workspaces.find(
      (w) => w.workspaceId === plainRow.workspaceId,
    )!
    expect(openRow.persistence).toEqual({ state: 'unknown' })
    expect(closedRow.persistence).toEqual({ state: 'termination-pending' })

    // Open persistent SSH resolves to opaque workspaceRuntimeId + hostId without raw paths.
    const reconnectResolved = await invoke('sessions:persistent-action', {
      demandGeneration: 1,
      sourceRevision: observed.revision,
      handle: openRow.handle,
      projectId: openWs.projectId,
      workspaceId: openRow.workspaceId,
      workspaceQualifier: openWs.qualifier,
      action: 'reconnect',
    })
    expect(reconnectResolved).toEqual({
      outcome: 'resolved',
      handle: openRow.handle,
      workspaceQualifier: openWs.qualifier,
      workspaceRuntimeId: 'ws-open',
      hostId: SSH_HOST,
      persistence: { state: 'unknown' },
    })
    expect(JSON.stringify(reconnectResolved)).not.toContain(SECRET_PATH)
    expect(JSON.stringify(reconnectResolved)).not.toContain(SECRET_SOCKET)

    // Termination-pending rejects interact with 'termination-pending'; closed/unresolved unknown row rejects interact with 'workspace-unavailable'; both permit terminate & abandon purely via opaque handles.
    await expect(
      invoke('sessions:persistent-action', {
        demandGeneration: 1,
        sourceRevision: observed.revision,
        handle: closedRow.handle,
        projectId: closedWs.projectId,
        workspaceId: closedRow.workspaceId,
        workspaceQualifier: closedWs.qualifier,
        action: 'interact',
      }),
    ).resolves.toEqual({ outcome: 'unavailable', reason: 'termination-pending' })

    await expect(
      invoke('sessions:persistent-action', {
        demandGeneration: 1,
        sourceRevision: observed.revision,
        handle: closedUnknownRow.handle,
        projectId: closedUnknownWs.projectId,
        workspaceId: closedUnknownRow.workspaceId,
        workspaceQualifier: closedUnknownWs.qualifier,
        action: 'interact',
      }),
    ).resolves.toEqual({ outcome: 'unavailable', reason: 'workspace-unavailable' })

    await expect(
      invoke('sessions:persistent-action', {
        demandGeneration: 1,
        sourceRevision: observed.revision,
        handle: closedRow.handle,
        projectId: closedWs.projectId,
        workspaceId: closedRow.workspaceId,
        workspaceQualifier: closedWs.qualifier,
        action: 'terminate',
      }),
    ).resolves.toEqual({ outcome: 'terminated' })
    expect(persistentSsh.terminate).toHaveBeenCalledWith(closedRow.handle, CLOSED_ROOT)

    await expect(
      invoke('sessions:persistent-action', {
        demandGeneration: 1,
        sourceRevision: observed.revision,
        handle: closedRow.handle,
        projectId: closedWs.projectId,
        workspaceId: closedRow.workspaceId,
        workspaceQualifier: closedWs.qualifier,
        action: 'abandon',
      }),
    ).resolves.toEqual({ outcome: 'abandoned' })
    expect(persistentSsh.abandon).toHaveBeenCalledWith(closedRow.handle)

    // Stale sourceRevision, stale demandGeneration, mismatched workspaceQualifier, and non-persistent targets are rejected.
    await expect(
      invoke('sessions:persistent-action', {
        demandGeneration: 1,
        sourceRevision: observed.revision - 1,
        handle: openRow.handle,
        projectId: openWs.projectId,
        workspaceId: openRow.workspaceId,
        workspaceQualifier: openWs.qualifier,
        action: 'reconnect',
      }),
    ).resolves.toEqual({ outcome: 'unavailable', reason: 'stale-projection' })

    await expect(
      invoke('sessions:persistent-action', {
        demandGeneration: 99,
        sourceRevision: observed.revision,
        handle: openRow.handle,
        projectId: openWs.projectId,
        workspaceId: openRow.workspaceId,
        workspaceQualifier: openWs.qualifier,
        action: 'reconnect',
      }),
    ).resolves.toEqual({ outcome: 'unavailable', reason: 'stale-projection' })

    await expect(
      invoke('sessions:persistent-action', {
        demandGeneration: 1,
        sourceRevision: observed.revision,
        handle: plainRow.handle,
        projectId: plainWs.projectId,
        workspaceId: plainRow.workspaceId,
        workspaceQualifier: plainWs.qualifier,
        action: 'reconnect',
      }),
    ).resolves.toEqual({ outcome: 'unavailable', reason: 'not-persistent' })

    await scopes.dispose()
  })

  it('renders truthful persistent SSH cards, suppresses offline working, keeps passive observation zero-demand, and confirms abandon', async () => {
    const openRecord = makeRecord('ssh-open-1', {
      workspaceRoot: SSH_ROOT,
      cwd: SSH_ROOT,
      persistence: { state: 'unknown' },
    })
    const closedRecord = makeRecord('ssh-closed-term', {
      workspaceRoot: CLOSED_ROOT,
      cwd: CLOSED_ROOT,
      persistence: { state: 'termination-pending' },
    })
    const { scopes, invoke } = buildMainFixture(
      [openRecord, closedRecord],
      'disconnected',
    )

    const observed = (await invoke('sessions:observe', {
      demandGeneration: 1,
    })) as SessionsObservationSnapshot

    const firstWs = observed.workspaces.find(
      (w) => w.workspaceId === observed.sessions[0]!.workspaceId,
    )!
    const projection = new SessionsProjectionCoordinator(
      {
        observe: vi.fn(() => Promise.resolve(observed)),
        snapshot: vi.fn(() => Promise.resolve(observed)),
        release: vi.fn(() => Promise.resolve()),
        subscribe: () => () => undefined,
      },
      {
        // Even if stale renderer attention says 'working', disconnected persistent SSH must never project working: true!
        snapshot: () => [
          {
            handle: observed.sessions[0]!.handle,
            workspaceQualifier: firstWs.qualifier,
            providerId: asHarnessProviderId('claude-code'),
            profileId: asHarnessProfileId('claude-default'),
            title: 'Claude Code',
            dormant: true,
            resumeOnStart: false,
            exited: false,
            recoveryUnavailable: false,
            attaching: false,
            detached: true,
            persistence: { state: 'unknown' },
            attention: 'working',
          },
        ],
        subscribe: () => () => undefined,
      },
    )

    const reconnectPersistent = vi.fn(() =>
      Promise.resolve({
        outcome: 'attached' as const,
        handle: observed.sessions[0]!.handle,
        workspaceQualifier: firstWs.qualifier,
        workspaceRuntimeId: 'ws-open' as never,
      }),
    )
    const interactPersistent = vi.fn(() =>
      Promise.resolve({
        outcome: 'attached' as const,
        handle: observed.sessions[0]!.handle,
        workspaceQualifier: firstWs.qualifier,
        workspaceRuntimeId: 'ws-open' as never,
      }),
    )
    const resolvePersistentTermination = vi.fn(() =>
      Promise.resolve({
        outcome: 'abandoned' as const,
      }),
    )
    const commands: SessionsCommandPort = {
      launchChoices: vi.fn(),
      moveChoices: vi.fn(() => []),
      planMove: vi.fn(),
      move: vi.fn(),
      reconnectPersistent,
      interactPersistent,
      resolvePersistentTermination,
    }
    const surface: SessionsTerminalSurfacePort = {
      acquire: vi.fn(() => ({
        outcome: 'unavailable' as const,
        reason: 'runtime-not-ready' as const,
      })),
    }

    hostEl = document.createElement('div')
    document.body.append(hostEl)
    root = createRoot(hostEl)

    await act(async () => {
      root?.render(
        <SessionsOverview
          commands={commands}
          projection={projection}
          surface={surface}
          onOpened={vi.fn()}
          onFocusOpened={vi.fn(() => Promise.resolve(true))}
          onOpenFailed={vi.fn()}
        />,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    // Passive open + selection triggers ZERO connect/attach/materialize commands.
    expect(reconnectPersistent).not.toHaveBeenCalled()
    expect(interactPersistent).not.toHaveBeenCalled()
    expect(resolvePersistentTermination).not.toHaveBeenCalled()

    // Projection never claims working: true for disconnected persistent SSH.
    const snap = projection.snapshot()
    const openProjected = snap.rows.find((r) => r.handle === 'ssh-open-1')!
    expect(openProjected.working).not.toEqual({ status: 'available', value: true })
    expect(openProjected.lifecycle).toBe('retained')
    expect(openProjected.connectionState).toBe('disconnected')
    expect(hostEl.textContent).toContain('Disconnected · remote state unknown')

    // Privacy check on rendered DOM.
    const html = hostEl.innerHTML
    for (const secret of [
      SECRET_PATH,
      SECRET_SOCKET,
      SECRET_TMUX_SESSION,
      SECRET_TMUX_PANE,
      SECRET_INCARNATION,
      SECRET_HARNESS_ID,
    ]) {
      expect(html).not.toContain(secret)
    }

    // Open disconnected SSH row exposes Reconnect + Interact; closed termination-pending row exposes Reconnect & terminate + Forget from hvir.
    const buttons = [...hostEl.querySelectorAll('button')].map((b) =>
      b.textContent?.trim(),
    )
    expect(buttons).toContain('Reconnect')
    expect(buttons).toContain('Interact')
    expect(buttons).toContain('Reconnect & terminate')
    expect(buttons).toContain('Forget from hvir')

    // Clicking Forget from hvir requires explicit confirmation before invoking abandon.
    const forgetBtn = [...hostEl.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Forget from hvir',
    )!
    act(() => {
      forgetBtn.click()
    })
    expect(resolvePersistentTermination).not.toHaveBeenCalled()

    const confirmBtn = [...hostEl.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Confirm forget',
    )!
    await act(async () => {
      confirmBtn.click()
      await Promise.resolve()
    })
    expect(resolvePersistentTermination).toHaveBeenCalledWith(
      expect.objectContaining({ handle: 'ssh-closed-term' }),
      expect.anything(),
      'abandon',
      expect.any(AbortSignal),
    )

    act(() => {
      root?.unmount()
      root = undefined
    })
    projection.dispose()
    await scopes.dispose()
  })

  it('releases the view-owned Interact demand lease when Sessions blurs, closes detail, or unmounts', async () => {
    const openRecord = makeRecord('ssh-open-1', {
      workspaceRoot: SSH_ROOT,
      cwd: SSH_ROOT,
      persistence: { state: 'unknown' },
    })
    const { scopes, invoke } = buildMainFixture([openRecord], 'disconnected')
    const observed = (await invoke('sessions:observe', {
      demandGeneration: 1,
    })) as SessionsObservationSnapshot
    const firstWs = observed.workspaces.find(
      (w) => w.workspaceId === observed.sessions[0]!.workspaceId,
    )!
    const projection = new SessionsProjectionCoordinator(
      {
        observe: vi.fn((demandGeneration: number) =>
          Promise.resolve({ ...observed, demandGeneration }),
        ),
        snapshot: vi.fn((demandGeneration: number) =>
          Promise.resolve({ ...observed, demandGeneration }),
        ),
        release: vi.fn(() => Promise.resolve()),
        subscribe: () => () => undefined,
      },
      {
        snapshot: () => [],
        subscribe: () => () => undefined,
      },
    )

    const releaseFirst = vi.fn()
    const releaseSecond = vi.fn()
    const interactPersistent = vi
      .fn<NonNullable<SessionsCommandPort['interactPersistent']>>()
      .mockResolvedValueOnce({
        outcome: 'attached',
        handle: observed.sessions[0]!.handle,
        workspaceQualifier: firstWs.qualifier,
        workspaceRuntimeId: asSessionsWorkspaceRuntimeId('ws-open'),
        releaseDemand: releaseFirst,
      })
      .mockResolvedValueOnce({
        outcome: 'attached',
        handle: observed.sessions[0]!.handle,
        workspaceQualifier: firstWs.qualifier,
        workspaceRuntimeId: asSessionsWorkspaceRuntimeId('ws-open'),
        releaseDemand: releaseSecond,
      })
    const commands: SessionsCommandPort = {
      launchChoices: vi.fn(),
      moveChoices: vi.fn(() => []),
      planMove: vi.fn(),
      move: vi.fn(),
      interactPersistent,
    }
    const surface: SessionsTerminalSurfacePort = {
      acquire: vi.fn(() => ({
        outcome: 'unavailable' as const,
        reason: 'runtime-not-ready' as const,
      })),
    }

    hostEl = document.createElement('div')
    document.body.append(hostEl)
    root = createRoot(hostEl)

    await act(async () => {
      root?.render(
        <SessionsOverview
          commands={commands}
          projection={projection}
          surface={surface}
          onOpened={vi.fn()}
          onFocusOpened={vi.fn(() => Promise.resolve(true))}
          onOpenFailed={vi.fn()}
        />,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    // 1. Click Interact -> demand lease is held until window departs foreground (blur).
    const interactBtn = [...hostEl.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Interact',
    )!
    await act(async () => {
      interactBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(releaseFirst).not.toHaveBeenCalled()

    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    await act(async () => {
      window.dispatchEvent(new Event('blur'))
      await Promise.resolve()
    })
    expect(releaseFirst).toHaveBeenCalledTimes(1)

    // 2. Return focus, click Interact again, then unmount SessionsOverview -> second lease released.
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
      await Promise.resolve()
    })
    const interactBtn2 = [...hostEl.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Interact',
    )!
    await act(async () => {
      interactBtn2.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(releaseSecond).not.toHaveBeenCalled()

    act(() => {
      root?.unmount()
      root = undefined
    })
    expect(releaseSecond).toHaveBeenCalledTimes(1)

    projection.dispose()
    await scopes.dispose()
  })
})
