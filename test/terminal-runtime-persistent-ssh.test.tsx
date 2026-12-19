// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { terminalThemeForAppearance } from '../src/renderer/src/terminal/terminal-palette'
import type { TerminalRuntimeOptions } from '../src/renderer/src/terminal/terminal-runtime-options'
import { TerminalRuntimeRegistry } from '../src/renderer/src/terminal/terminal-runtime-registry'
import { useTerminalSessionCommands } from '../src/renderer/src/terminal/use-terminal-session-commands'
import {
  initialTerminalWorkspaceModel,
  terminalWorkspaceReducer,
  type TerminalSession,
  type TerminalWorkspaceAction,
  type TerminalWorkspaceModel,
} from '../src/renderer/src/terminal/terminal-workspace-model'
import { CloseWorkspaceDialog } from '../src/renderer/src/workspaces/WorkspaceCatalogDialogs'
import {
  asHarnessProfileId,
  asHarnessProviderId,
  asHostId,
  hostPath,
  localPath,
  type HostConnectionState,
  type HostPath,
  type IpcEventChannel,
  type IpcEventPayload,
  type TerminalPersistenceSummary,
  type WorkspaceState,
} from '../src/shared'
import { paneState } from './fixtures/terminal-pane'

vi.mock(
  '../src/renderer/src/terminal/terminal-pane-factory',
  () => import('./fixtures/terminal-pane'),
)

const SSH_HOST = asHostId('ssh:remote-box')
const SSH_ROOT = hostPath(SSH_HOST, '/srv/repo')
const LOCAL_ROOT = localPath('/local/repo')

type Listener = (payload: unknown) => void

function sizedContainer(): HTMLDivElement {
  const el = document.createElement('div')
  el.getBoundingClientRect = () => ({
    width: 640,
    height: 384,
    left: 0,
    top: 0,
    right: 640,
    bottom: 384,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
  document.body.append(el)
  return el
}

async function waitUntil(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function installHvirMock(
  invokeImpl: (channel: string, req: unknown) => Promise<unknown>,
) {
  const listeners = new Map<string, Set<Listener>>()
  const invoke = vi.fn(invokeImpl)
  const on = vi.fn((channel: string, listener: Listener) => {
    let set = listeners.get(channel)
    if (!set) {
      set = new Set()
      listeners.set(channel, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
    }
  })
  const emit = <C extends IpcEventChannel>(channel: C, payload: IpcEventPayload<C>) => {
    for (const listener of [...(listeners.get(channel) ?? [])]) {
      listener(payload)
    }
  }
  const send = vi.fn()
  vi.stubGlobal('window', Object.assign(window, { hvir: { invoke, on, send } }))
  return { invoke, on, send, emit }
}

function startedPersistentResponse(id: string, instanceId: string) {
  return {
    outcome: 'started' as const,
    id,
    instanceId,
    pid: 4242,
    resumed: false,
    reattached: true,
    harnessSessionId: undefined,
    identityStatus: 'unsupported' as const,
    capabilities: {
      sessionIdentity: 'none' as const,
      exactResume: false,
      contextPresentation: 'none' as const,
    },
    persistence: { state: 'live' as const },
  }
}

function runtimeOptions(
  id: string,
  overrides: Partial<TerminalRuntimeOptions> = {},
): TerminalRuntimeOptions {
  return {
    sessionId: id,
    profileId: asHarnessProfileId('claude-default'),
    launchRevision: 1,
    supportsResume: true,
    fallbackTitle: 'Claude',
    resumeOnStart: false,
    persistence: { state: 'live' },
    startMode: 'interactive',
    position: 0,
    active: true,
    presentation: 'visible',
    composerSubmitMode: 'enter',
    theme: terminalThemeForAppearance('dark'),
    typography: { fontFamily: 'ui-monospace, monospace', fontSize: 13 },
    cursorDefaults: { shape: 'block', blink: 'terminal' },
    ligatures: true,
    cwd: SSH_ROOT,
    workspaceRoot: SSH_ROOT,
    connectionState: 'connected',
    onTitle: vi.fn(),
    onStatus: vi.fn(),
    onTelemetry: vi.fn(),
    onIdentity: vi.fn(),
    onStarted: vi.fn(),
    onFreshStarted: vi.fn(),
    onCapabilities: vi.fn(),
    onDetached: vi.fn(),
    onReattached: vi.fn(),
    onPersistence: vi.fn(),
    onInput: vi.fn(),
    onOutput: vi.fn(),
    onBell: vi.fn(),
    onFocus: vi.fn(),
    onLink: vi.fn(),
    ...overrides,
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

let activeRoot: Root | undefined
let activeContainer: HTMLElement | undefined

beforeEach(() => {
  paneState.instances.splice(0)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => {
  if (activeRoot) {
    act(() => activeRoot?.unmount())
    activeRoot = undefined
  }
  activeContainer?.remove()
  activeContainer = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('TerminalRuntime persistent SSH lifecycle, visibility, and input gating', () => {
  it('handles pty:detached without pty:kill, disposes pane, and reattaches profile-independently', async () => {
    let instanceSeq = 0
    const mock = installHvirMock((channel) => {
      if (channel === 'terminal:reattach-persistent') {
        instanceSeq += 1
        return Promise.resolve(startedPersistentResponse('ssh-1', `pty-${instanceSeq}`))
      }
      return Promise.resolve({ ok: true })
    })

    const registry = new TerminalRuntimeRegistry()
    const opts = runtimeOptions('ssh-1', {
      launchRevision: 1,
      persistence: { state: 'unknown' },
      connectionState: 'connected',
      presentation: 'visible',
    })
    const runtime = registry.acquire(opts)
    const container = sizedContainer()

    runtime.attach(container)
    await waitUntil(() => runtime.live)

    expect(mock.invoke).toHaveBeenCalledWith(
      'terminal:reattach-persistent',
      expect.objectContaining({
        id: 'ssh-1',
        workspaceRoot: SSH_ROOT,
      }),
    )
    expect(runtime.snapshot()).toMatchObject({
      detached: false,
      attaching: false,
      exited: false,
    })

    // Simulate single-terminal transport drop while host remains connected.
    mock.emit('pty:detached', {
      id: 'ssh-1',
      reason: 'transport-lost',
    })
    await flushMicrotasks()

    expect(runtime.live).toBe(false)
    expect(opts.onDetached).toHaveBeenCalledTimes(1)
    expect(runtime.snapshot()).toMatchObject({
      detached: true,
      attaching: false,
      exited: false,
      unavailableRetryable: true,
    })
    expect(mock.invoke).not.toHaveBeenCalledWith('pty:kill', expect.anything())

    // Explicit reattach works profile-independently.
    const outcome = await runtime.reattach(false)
    expect(outcome).toEqual({ outcome: 'attached', instanceId: 'pty-2' })
    expect(runtime.live).toBe(true)
    expect(opts.onReattached).toHaveBeenCalled()
    expect(runtime.snapshot()).toMatchObject({
      detached: false,
      attaching: false,
    })

    // Disposing runtime locally never sends pty:kill for persistent SSH.
    registry.dispose()
    container.remove()
    expect(mock.invoke).not.toHaveBeenCalledWith('pty:kill', expect.anything())
  })

  it('auto-reattaches visible SSH row on host reconnect while keeping hidden SSH row dormant without pane allocation', async () => {
    const mock = installHvirMock((channel, req) => {
      if (channel === 'terminal:reattach-persistent') {
        const id = (req as { id: string }).id
        return Promise.resolve(startedPersistentResponse(id, `pty-${id}`))
      }
      return Promise.resolve({ ok: true })
    })

    const registry = new TerminalRuntimeRegistry()
    const visibleOpts = runtimeOptions('ssh-visible', {
      connectionState: 'disconnected',
      persistence: { state: 'unknown' },
      presentation: 'visible',
    })
    const hiddenOpts = runtimeOptions('ssh-hidden', {
      connectionState: 'disconnected',
      persistence: { state: 'unknown' },
      presentation: 'hidden',
      active: false,
    })

    const visibleRuntime = registry.acquire(visibleOpts)
    const hiddenRuntime = registry.acquire(hiddenOpts)
    const visibleContainer = sizedContainer()
    visibleRuntime.attach(visibleContainer)

    visibleRuntime.synchronizeLifecycle()
    hiddenRuntime.synchronizeLifecycle()
    await flushMicrotasks()

    // While disconnected: zero reattach calls.
    expect(mock.invoke).not.toHaveBeenCalledWith(
      'terminal:reattach-persistent',
      expect.anything(),
    )

    // Host reconnects: visible row auto-reattaches; hidden row stays detached with zero attach.
    visibleRuntime.update({ ...visibleOpts, connectionState: 'connected' })
    hiddenRuntime.update({ ...hiddenOpts, connectionState: 'connected' })
    visibleRuntime.synchronizeLifecycle()
    hiddenRuntime.synchronizeLifecycle()
    await waitUntil(() => visibleRuntime.live)

    const reattachCalls = mock.invoke.mock.calls.filter(
      ([ch]) => ch === 'terminal:reattach-persistent',
    )
    expect(reattachCalls).toHaveLength(1)
    expect(reattachCalls[0]![1]).toMatchObject({ id: 'ssh-visible' })
    expect(hiddenRuntime.live).toBe(false)
    expect(hiddenRuntime.snapshot().detached).toBe(true)

    // Explicit demand reattach wakes ONLY the hidden row via demand container.
    const hiddenOutcome = await hiddenRuntime.reattach(true)
    expect(hiddenOutcome).toEqual({ outcome: 'attached', instanceId: 'pty-ssh-hidden' })
    expect(
      mock.invoke.mock.calls.filter(([ch]) => ch === 'terminal:reattach-persistent'),
    ).toHaveLength(2)

    registry.dispose()
    visibleContainer.remove()
  })

  it('rejects input during disconnected and termination-pending states without queuing replay on attach', async () => {
    const mock = installHvirMock((channel) => {
      if (channel === 'terminal:reattach-persistent') {
        return Promise.resolve(startedPersistentResponse('ssh-input', 'pty-live'))
      }
      return Promise.resolve({ ok: true })
    })

    const registry = new TerminalRuntimeRegistry()
    const opts = runtimeOptions('ssh-input', {
      connectionState: 'disconnected',
      persistence: { state: 'unknown' },
      presentation: 'visible',
    })
    const runtime = registry.acquire(opts)
    const container = sizedContainer()
    runtime.attach(container)
    runtime.synchronizeLifecycle()
    await flushMicrotasks()

    // Disconnected: runtime is not live, zero panes allocated, no input/paste target exists.
    expect(runtime.live).toBe(false)
    expect(paneState.instances).toHaveLength(0)
    expect(runtime.interactions.contextMenuTarget()).toBeUndefined()
    container.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
    expect(mock.send).not.toHaveBeenCalled()

    // termination-pending even on connected host: never auto-reattaches, zero panes allocated, and rejects input.
    runtime.update({
      ...opts,
      connectionState: 'connected',
      persistence: { state: 'termination-pending' },
    })
    runtime.synchronizeLifecycle()
    await flushMicrotasks()
    expect(runtime.live).toBe(false)
    expect(paneState.instances).toHaveLength(0)
    expect(runtime.interactions.contextMenuTarget()).toBeUndefined()
    container.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(mock.send).not.toHaveBeenCalled()
    expect(mock.invoke).not.toHaveBeenCalledWith(
      'terminal:reattach-persistent',
      expect.anything(),
    )

    // Returning to attached live state must NEVER replay earlier rejected input.
    runtime.update({
      ...opts,
      connectionState: 'connected',
      persistence: { state: 'live' },
    })
    await runtime.reattach(false)
    expect(runtime.live).toBe(true)
    expect(paneState.instances).toHaveLength(1)
    expect(paneState.instances[0]!.paste).not.toHaveBeenCalled()
    expect(mock.send).not.toHaveBeenCalled()

    registry.dispose()
    container.remove()
  })

  it('keeps pane input disallowed while terminal:reattach-persistent is pending and enables it only after bind completes', async () => {
    let resolveReattach!: (value: ReturnType<typeof startedPersistentResponse>) => void
    const reattachPromise = new Promise<ReturnType<typeof startedPersistentResponse>>(
      (resolve) => {
        resolveReattach = resolve
      },
    )
    installHvirMock((channel) => {
      if (channel === 'terminal:reattach-persistent') return reattachPromise
      return Promise.resolve({ ok: true })
    })

    const registry = new TerminalRuntimeRegistry()
    const opts = runtimeOptions('ssh-attaching', {
      connectionState: 'connected',
      persistence: { state: 'unknown' },
      presentation: 'visible',
    })
    const runtime = registry.acquire(opts)
    const container = sizedContainer()
    runtime.attach(container)

    await waitUntil(() => paneState.instances.length === 1)
    const pane = paneState.instances[0]!
    // While terminal:reattach-persistent is unresolved, pane input MUST be disallowed.
    expect(pane.setInputAllowed).toHaveBeenCalledWith(false)
    expect(pane.setInputAllowed).not.toHaveBeenCalledWith(true)

    resolveReattach(startedPersistentResponse('ssh-attaching', 'pty-attached-1'))
    await waitUntil(() => runtime.live)
    // Only after attachment & pane.bind complete is input allowed.
    expect(pane.setInputAllowed).toHaveBeenLastCalledWith(true)

    // Subsequent React prop updates carrying pre-attach 'unknown' persistence must not re-lock an attached live pane.
    runtime.update({ ...opts, persistence: { state: 'unknown' } })
    expect(pane.setInputAllowed).toHaveBeenLastCalledWith(true)

    registry.dispose()
    container.remove()
  })
})

describe('useTerminalSessionCommands mixed local and persistent SSH close semantics', () => {
  function makeSession(
    id: string,
    cwd: HostPath,
    persistence?: TerminalPersistenceSummary,
  ): TerminalSession {
    return {
      id,
      providerId: asHarnessProviderId('plain-shell'),
      profileId: asHarnessProfileId('plain-shell-default'),
      launchRevision: 1,
      capabilities: {
        sessionIdentity: 'none',
        exactResume: false,
        contextPresentation: 'none',
      },
      fallbackTitle: 'Shell',
      title: 'Shell',
      status: persistence ? 'Attached' : 'running',
      identityStatus: 'none',
      resumeOnStart: false,
      persistence,
      pane: 'primary',
      cwd,
    }
  }

  it('retains offline persistent SSH row on termination-pending until confirmed or abandoned, while local close removes immediately', async () => {
    let terminateOutcome: 'termination-pending' | 'terminated' = 'termination-pending'
    const mock = installHvirMock((channel) => {
      if (channel === 'terminal:terminate-persistent') {
        return Promise.resolve({ outcome: terminateOutcome })
      }
      if (channel === 'terminal:abandon-persistent' || channel === 'terminal:forget') {
        return Promise.resolve(undefined)
      }
      return Promise.resolve(undefined)
    })

    let model: TerminalWorkspaceModel = {
      ...initialTerminalWorkspaceModel,
      sessions: [
        makeSession('ssh-1', SSH_ROOT, { state: 'unknown' }),
        makeSession('local-1', LOCAL_ROOT),
      ],
      activeId: 'ssh-1',
      activeByPane: { primary: 'ssh-1', secondary: undefined },
    }
    const modelRef = { current: model }
    const send = (action: TerminalWorkspaceAction) => {
      model = terminalWorkspaceReducer(model, action)
      modelRef.current = model
    }
    const detachSession = vi.fn()
    const disposeSession = vi.fn()
    const runtimes = {
      detachSession,
      disposeSession,
    } as unknown as TerminalRuntimeRegistry
    let commands!: ReturnType<typeof useTerminalSessionCommands>
    let connectionState: HostConnectionState = 'disconnected'

    function Harness() {
      commands = useTerminalSessionCommands({
        available: true,
        connectionState,
        workspaceRoot: SSH_ROOT,
        profiles: [],
        providers: [],
        probes: [],
        modelRef,
        send,
        closeLaunchMenu: vi.fn(),
        focusAttention: vi.fn(),
        forgetAttention: vi.fn(),
        runtimes,
        onConnectHost: vi.fn(() => {
          connectionState = 'connected'
          return Promise.resolve()
        }),
        onError: vi.fn(),
      })
      return null
    }

    activeContainer = document.createElement('div')
    document.body.append(activeContainer)
    activeRoot = createRoot(activeContainer)
    act(() => activeRoot?.render(<Harness />))

    // 1. Local/non-persistent terminal close removes immediately and forgets record (unchanged behavior).
    act(() => commands.close('local-1'))
    expect(disposeSession).toHaveBeenCalledWith('local-1')
    expect(mock.invoke).toHaveBeenCalledWith('terminal:forget', {
      id: 'local-1',
      root: SSH_ROOT,
    })
    expect(model.sessions.map((s) => s.id)).toEqual(['ssh-1'])

    // 2. Offline persistent SSH close detaches locally, invokes terminate-persistent, and retains row as termination-pending!
    await act(async () => {
      commands.close('ssh-1')
      await flushMicrotasks()
    })
    expect(detachSession).toHaveBeenCalledWith('ssh-1')
    expect(mock.invoke).toHaveBeenCalledWith('terminal:terminate-persistent', {
      id: 'ssh-1',
      workspaceRoot: SSH_ROOT,
    })
    expect(model.sessions).toHaveLength(1)
    expect(model.sessions[0]!.persistence?.state).toBe('termination-pending')

    // 3. Retry termination once host reconnects removes row only after main confirms terminated.
    terminateOutcome = 'terminated'
    await act(async () => {
      await commands.retryTermination('ssh-1')
      await flushMicrotasks()
    })
    expect(model.sessions).toHaveLength(0)

    // 4. Explicit abandon removes a stuck termination-pending row after invoking terminal:abandon-persistent.
    model = {
      ...model,
      sessions: [makeSession('ssh-stuck', SSH_ROOT, { state: 'termination-pending' })],
      activeId: 'ssh-stuck',
      activeByPane: { primary: 'ssh-stuck', secondary: undefined },
    }
    modelRef.current = model
    await act(async () => {
      await commands.abandonSession('ssh-stuck')
      await flushMicrotasks()
    })
    expect(mock.invoke).toHaveBeenCalledWith('terminal:abandon-persistent', {
      id: 'ssh-stuck',
    })
    expect(model.sessions).toHaveLength(0)
  })
})

describe('WorkspaceCatalogDialogs SSH vs local close copy', () => {
  const makeWorkspace = (root: HostPath): WorkspaceState => ({
    id: 'ws-1',
    root,
    name: 'feature',
    main: false,
    closed: false,
    missing: false,
    repository: true,
    changedFiles: 0,
  })

  it('explains remote SSH termination and unresolved-session retention while leaving local copy unchanged', () => {
    activeContainer = document.createElement('div')
    document.body.append(activeContainer)
    activeRoot = createRoot(activeContainer)

    act(() => {
      activeRoot?.render(
        <CloseWorkspaceDialog
          workspace={makeWorkspace(SSH_ROOT)}
          plan={{ terminalCount: 2 }}
          busy={false}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      )
    })
    expect(activeContainer.textContent).toContain(
      '2 remote SSH terminals will be terminated',
    )
    expect(activeContainer.textContent).toContain(
      'unresolved sessions remain visible in Sessions',
    )

    act(() => {
      activeRoot?.render(
        <CloseWorkspaceDialog
          workspace={makeWorkspace(LOCAL_ROOT)}
          plan={{ terminalCount: 2 }}
          busy={false}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      )
    })
    expect(activeContainer.textContent).toContain('2 hvir terminals will be terminated.')
    expect(activeContainer.textContent).not.toContain('unresolved sessions')
  })

  it('discloses bounded hydration truncation and unavailability without implying process exit', async () => {
    let call = 0
    const mock = installHvirMock((channel) => {
      if (channel === 'terminal:reattach-persistent') {
        call += 1
        return Promise.resolve({
          ...startedPersistentResponse('ssh-trunc', `pty-trunc-${call}`),
          ...(call === 1
            ? { historyTruncated: true as const }
            : { hydrationUnavailable: true as const }),
        })
      }
      return Promise.resolve({ ok: true })
    })
    const registry = new TerminalRuntimeRegistry()
    const runtime = registry.acquire(
      runtimeOptions('ssh-trunc', {
        persistence: { state: 'unknown' },
        connectionState: 'connected',
        presentation: 'visible',
      }),
    )
    const container = sizedContainer()
    runtime.attach(container)
    await waitUntil(() => runtime.live)
    expect(runtime.snapshot()).toMatchObject({
      exited: false,
      detached: false,
      historyTruncated: true,
      status: 'Reattached · pid 4242 · history truncated',
    })

    // Detach and reattach when hydration is unavailable: discloses non-exit unavailability.
    mock.emit('pty:detached', { id: 'ssh-trunc', reason: 'transport-lost' })
    await waitUntil(() => !runtime.live)
    const secondOutcome = await runtime.reattach(false)
    expect(secondOutcome).toEqual({ outcome: 'attached', instanceId: 'pty-trunc-2' })
    expect(runtime.live).toBe(true)
    expect(call).toBe(2)
    expect(runtime.snapshot()).toMatchObject({
      exited: false,
      detached: false,
      status: 'Reattached · pid 4242 · history unavailable',
    })
    expect(runtime.snapshot().historyTruncated).toBeUndefined()
    registry.dispose()
    container.remove()
  })
})
