import type { BrowserWindow } from 'electron'

import {
  asHarnessProfileId,
  type ConnectedHost,
  type HarnessProviderId,
  type HostPath,
  type ProjectState,
} from '../../shared'
import type { EmitRendererEvent } from '../ipc/deps'
import type {
  PersistentTerminalAttachment,
  PersistentTerminalDetachedEvent,
  PersistentTerminalPort,
  PersistentTerminalTarget,
  ProjectHost,
} from '../project-host'
import type { PtySupervisor } from '../pty/pty-supervisor'
import { PersistentSshLifecycleCoordinator } from '../terminal/persistent-ssh-lifecycle'
import type { TerminalSessionRegistry } from '../terminal/session-registry'
import { TerminalLifecyclePublication } from '../terminal/terminal-lifecycle-publication'

const VISIBLE_ID = 'ssh-smoke-visible'
const HIDDEN_ID = 'ssh-smoke-hidden'
const SECRET_INCARNATION = 'smoke-secret-incarnation-9812'
const SECRET_SESSION_ID = '$991'
const SECRET_PANE_ID = '%881'

interface FakeRemoteEntry {
  readonly terminalId: string
  readonly incarnation: string
  readonly sessionId: string
  readonly paneId: string
  readonly pid: number
  readonly serverPid: number
  readonly serverStartTime: number
  readonly writes: string[]
  alive: boolean
  activeAttachment?: {
    readonly detach: (reason: PersistentTerminalDetachedEvent['reason']) => void
  }
}

export interface PersistentSshSmokeHarness {
  readonly host: ProjectHost
  readonly coordinator: PersistentSshLifecycleCoordinator
  connectRemoteHost(): Promise<ConnectedHost>
  switchToRemoteWorkspace(): ProjectState
  verify(win: BrowserWindow, baseState: ProjectState): Promise<string>
  dispose(): void
}

export function createPersistentSshSmokeHarness(options: {
  readonly baseHost: ProjectHost
  readonly remoteRoot: HostPath
  readonly providerId: HarnessProviderId
  readonly supervisor: PtySupervisor
  readonly sessions: TerminalSessionRegistry
  readonly emit: EmitRendererEvent
  readonly getProjectState: () => ProjectState
  readonly publishState: (state: ProjectState) => void
}): PersistentSshSmokeHarness {
  const {
    baseHost,
    remoteRoot,
    providerId,
    supervisor,
    sessions,
    emit,
    getProjectState,
    publishState,
  } = options
  const lifecycle = new TerminalLifecyclePublication()
  const remotes = new Map<string, FakeRemoteEntry>()
  const attachCalls: string[] = []
  let connected = false
  let attachmentSeq = 0

  const matchTarget = (target: PersistentTerminalTarget): FakeRemoteEntry | undefined => {
    const entry = remotes.get(target.terminalId)
    if (!entry) return undefined
    if (
      entry.incarnation !== target.incarnation ||
      entry.sessionId !== target.sessionId ||
      entry.paneId !== target.paneId
    ) {
      return undefined
    }
    return entry
  }

  const port: PersistentTerminalPort = {
    probe: () =>
      Promise.resolve(
        connected
          ? { available: true, tmuxVersion: '3.5a', defaultTerminal: 'tmux-256color' }
          : {
              available: false,
              code: 'transport-unavailable',
              message: 'SSH host is disconnected',
            },
      ),
    create: () =>
      Promise.resolve({
        status: 'unavailable',
        code: 'transport-unavailable',
        message: 'Smoke fixture seeds persistent records directly',
      }),
    queryByLaunchOp: () =>
      Promise.resolve(
        connected
          ? { status: 'absent' }
          : { status: 'unreachable', message: 'SSH host is disconnected' },
      ),
    queryExact: (target) => {
      if (!connected)
        return Promise.resolve({
          status: 'unreachable',
          message: 'SSH host is disconnected',
        })
      const entry = matchTarget(target)
      if (!entry || !entry.alive) return Promise.resolve({ status: 'absent' })
      return Promise.resolve({
        status: 'live',
        metadata: {
          title: 'Smoke SSH Shell',
          alternateScreen: false,
          historySize: 1,
          historyLimit: 5000,
          cols: 80,
          rows: 24,
          paneDead: false,
        },
      })
    },
    attach: (target) => {
      if (!connected)
        return Promise.resolve({
          status: 'unreachable',
          message: 'SSH host is disconnected',
        })
      const entry = matchTarget(target)
      if (!entry || !entry.alive) return Promise.resolve({ status: 'absent' })
      attachCalls.push(entry.terminalId)
      const attachmentId = `smoke-att-${++attachmentSeq}`
      const dataListeners = new Set<(data: string) => void>()
      const detachListeners = new Set<(event: PersistentTerminalDetachedEvent) => void>()
      let detached = false
      const triggerDetach = (reason: PersistentTerminalDetachedEvent['reason']): void => {
        if (detached) return
        detached = true
        if (entry.activeAttachment?.detach === triggerDetach) {
          entry.activeAttachment = undefined
        }
        for (const listener of [...detachListeners]) {
          listener({ attachmentId, reason })
        }
      }
      entry.activeAttachment = { detach: triggerDetach }
      const attachment: PersistentTerminalAttachment = {
        attachmentId,
        target,
        hydration: {
          available: true,
          scrollback: `HVIR_SMOKE_HYDRATED_${entry.terminalId}\r\n`,
          historyTruncated: false,
        },
        metadata: {
          title: 'Smoke SSH Shell',
          alternateScreen: false,
          historySize: 1,
          historyLimit: 5000,
          cols: 80,
          rows: 24,
          paneDead: false,
        },
        pty: {
          pid: entry.pid,
          onData: (cb) => {
            dataListeners.add(cb)
            return () => {
              dataListeners.delete(cb)
            }
          },
          write: (data) => {
            if (detached || !connected) return
            const text =
              typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
            entry.writes.push(text)
            for (const listener of [...dataListeners]) listener(text)
          },
          writeConfirmed: (data) => {
            if (detached || !connected)
              return Promise.reject(new Error('Persistent SSH attachment closed'))
            const text =
              typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
            entry.writes.push(text)
            for (const listener of [...dataListeners]) listener(text)
            return Promise.resolve()
          },
          pause: () => undefined,
          resume: () => undefined,
          resize: () => undefined,
        },
        detach: () => triggerDetach('detached'),
        onDetached: (cb) => {
          detachListeners.add(cb)
          return () => {
            detachListeners.delete(cb)
          }
        },
        onRemoteExit: () => () => undefined,
      }
      return Promise.resolve({ status: 'attached', attachment })
    },
    terminateExact: (target) => {
      if (!connected)
        return Promise.resolve({
          status: 'uncertain',
          message: 'SSH host is disconnected',
        })
      const entry = matchTarget(target)
      if (!entry || !entry.alive) return Promise.resolve({ status: 'already-absent' })
      entry.alive = false
      entry.activeAttachment?.detach('session-ended')
      return Promise.resolve({ status: 'terminated' })
    },
  }

  const hostPrototype = Object.getPrototypeOf(baseHost) as object | null
  const host = Object.assign(
    Object.create(hostPrototype) as Record<string, unknown>,
    baseHost,
    {
      persistentTerminals: port,
      ...(typeof baseHost.exec === 'function'
        ? {}
        : { exec: () => Promise.resolve({ code: 1, stdout: '', stderr: '' }) }),
    },
  ) as unknown as ProjectHost
  Object.defineProperty(host, 'connectionState', {
    get: () => (connected ? 'connected' : 'disconnected'),
    enumerable: true,
    configurable: true,
  })

  const coordinator = new PersistentSshLifecycleCoordinator({
    ptySupervisor: supervisor,
    sessions,
    lifecycle,
    getHost: (hostId) => (hostId === host.hostId ? host : undefined),
    onPersistenceChanged: ({ id, root, persistence }) =>
      emit('terminal:persistence-changed', { id, root, persistence }),
  })

  const updateRemoteProjectConnection = (
    nextState: 'connected' | 'disconnected',
    selectRemote = false,
  ): ProjectState => {
    const current = getProjectState()
    const remoteProject = current.projects.find(
      (project) => project.registeredRoot.hostId === host.hostId,
    )
    const remoteWorkspace = remoteProject?.workspaces[0]
    const updated: ProjectState = {
      ...current,
      revision: current.revision + 1,
      ...(selectRemote && remoteProject && remoteWorkspace
        ? {
            root: remoteWorkspace.root,
            connectionState: nextState,
            activeProjectId: remoteProject.id,
            activeWorkspaceId: remoteWorkspace.id,
          }
        : current.activeProjectId === remoteProject?.id
          ? { connectionState: nextState }
          : {}),
      projects: current.projects.map((project) =>
        project.registeredRoot.hostId === host.hostId
          ? { ...project, connectionState: nextState }
          : project,
      ),
    }
    publishState(updated)
    return updated
  }

  const connectRemoteHost = (): Promise<ConnectedHost> => {
    connected = true
    updateRemoteProjectConnection('connected')
    return Promise.resolve({
      host: {
        hostId: host.hostId,
        label: 'Smoke Remote',
        kind: 'ssh',
        connectionState: 'connected',
        watchTier: host.watchTier,
      },
      suggestedPath: remoteRoot.path,
    })
  }

  const disconnectRemoteHost = (): void => {
    connected = false
    for (const entry of remotes.values()) {
      entry.activeAttachment?.detach('transport-lost')
    }
    updateRemoteProjectConnection('disconnected')
  }

  const seedSession = async (
    terminalId: string,
    active: boolean,
    position: number,
    suffix: string,
  ): Promise<FakeRemoteEntry> => {
    const incarnation = `${SECRET_INCARNATION}-${suffix}`
    const sessionId = `${SECRET_SESSION_ID}-${suffix}`
    const paneId = `${SECRET_PANE_ID}-${suffix}`
    const entry: FakeRemoteEntry = {
      terminalId,
      incarnation,
      sessionId,
      paneId,
      pid: 7000 + position,
      serverPid: 5500,
      serverStartTime: 1700000000,
      writes: [],
      alive: true,
    }
    remotes.set(terminalId, entry)
    await sessions.reservePersistentSshLaunch({
      id: terminalId,
      workspaceRoot: remoteRoot,
      cwd: remoteRoot,
      providerId,
      profileId: asHarnessProfileId(`${providerId}-default`),
      launchRevision: 1,
      title: `Smoke SSH ${suffix}`,
      active,
      position,
      launchOperationId: `smoke-op-${suffix}`,
      incarnation,
    })
    await sessions.confirmPersistentSshCreated(terminalId, `smoke-op-${suffix}`, {
      serverPid: entry.serverPid,
      serverStartTime: entry.serverStartTime,
      sessionId,
      paneId,
      panePid: entry.pid,
    })
    await sessions.markPersistentSshUnknown(terminalId)
    return entry
  }

  return {
    host,
    coordinator,
    connectRemoteHost,
    switchToRemoteWorkspace: () =>
      updateRemoteProjectConnection(connected ? 'connected' : 'disconnected', true),
    async verify(win: BrowserWindow, baseState: ProjectState): Promise<string> {
      const visible = await seedSession(VISIBLE_ID, true, 0, 'vis')
      const hidden = await seedSession(HIDDEN_ID, false, 1, 'hid')
      try {
        connected = false
        publishState({
          ...baseState,
          revision: Math.max(getProjectState().revision, baseState.revision) + 1,
        })
        updateRemoteProjectConnection('disconnected')
        win.show()
        win.focus()
        await waitForRenderer(
          win,
          'document.hasFocus()',
          'persistent SSH smoke window did not focus',
        )

        // 1. Ensure Sessions overview is active (close any open detail from earlier checks).
        await win.webContents.executeJavaScript(`(() => {
          const close = [...document.querySelectorAll('.sessions-terminal-detail button')]
            .find((b) => b.textContent?.trim() === 'Close');
          if (close instanceof HTMLButtonElement) close.click();
          document.querySelector('.sessions-destination')?.click();
        })()`)
        await waitForRenderer(
          win,
          `Boolean(!document.querySelector('.sessions-terminal-detail') && document.querySelector('[data-hvir-smoke-session="${VISIBLE_ID}"]') && document.querySelector('[data-hvir-smoke-session="${HIDDEN_ID}"]'))`,
          'persistent SSH smoke cards did not render in Sessions',
        )
        const currentAttaches = (): readonly string[] => [...attachCalls]
        if (currentAttaches().length !== 0) {
          throw new Error(
            `Passive Sessions observation triggered unexpected attaches: ${attachCalls.join(',')}`,
          )
        }
        const privacyLeaked = (await win.webContents.executeJavaScript(`(() => {
          const html = document.querySelector('.sessions-overview')?.innerHTML ?? '';
          return [${JSON.stringify(SECRET_INCARNATION)}, ${JSON.stringify(SECRET_SESSION_ID)}, ${JSON.stringify(SECRET_PANE_ID)}, ${JSON.stringify(remoteRoot.path)}].filter((s) => html.includes(s));
        })()`)) as string[]
        if (privacyLeaked.length > 0) {
          throw new Error(
            `Persistent SSH Sessions DOM leaked private backend data: ${privacyLeaked.join(', ')}`,
          )
        }

        // 2. Explicit Interact on visible row from Sessions: connects host, attaches ONLY visible row, borrows native terminal surface, routes live input.
        const interactClick = (await win.webContents.executeJavaScript(`(() => {
          const card = document.querySelector('[data-hvir-smoke-session="${VISIBLE_ID}"]');
          const buttons = [...(card?.querySelectorAll('button') ?? [])].map((b) => b.textContent?.trim() ?? '');
          const btn = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Interact');
          if (!(btn instanceof HTMLButtonElement)) {
            return { ok: false, reason: 'Missing Interact button; buttons=' + JSON.stringify(buttons) + ' text=' + (card?.textContent ?? '') };
          }
          btn.click();
          return { ok: true };
        })()`)) as { ok: boolean; reason?: string }
        if (!interactClick.ok) {
          throw new Error(interactClick.reason ?? 'Interact button click failed')
        }
        await waitForRenderer(
          win,
          `(() => {
            const input = document.querySelector('.sessions-detail-terminal-container');
            const engine = input?.querySelector('.terminal-engine-host');
            return Boolean(
              engine &&
              input.__hvirTerminalDelivery?.presentation === 'visible' &&
              engine.__hvirNativeTerminalAppearance?.applied &&
              (document.activeElement === engine || engine.contains(document.activeElement))
            );
          })()`,
          'Sessions Interact did not materialize, borrow, and focus persistent SSH native terminal surface',
          15_000,
        )
        const afterInteract = currentAttaches()
        if (
          afterInteract.length !== 1 ||
          afterInteract[0] !== VISIBLE_ID ||
          afterInteract.includes(HIDDEN_ID)
        ) {
          throw new Error(
            `Expected single-target attach for ${VISIBLE_ID}, got: ${afterInteract.join(',')}`,
          )
        }

        // Route real keyboard input into the borrowed native terminal surface.
        for (const ch of ['h', 'i']) {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: ch })
          win.webContents.sendInputEvent({ type: 'char', keyCode: ch })
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: ch })
        }
        await waitForHost(
          () => visible.writes.join('').includes('hi'),
          'Borrowed persistent SSH surface did not deliver live keyboard input',
        )

        // Release borrowed surface cleanly via Close.
        const closeClick = (await win.webContents.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('.sessions-terminal-detail button')].find((b) => b.textContent?.trim() === 'Close');
          if (!(btn instanceof HTMLButtonElement)) return { ok: false };
          btn.click();
          return { ok: true };
        })()`)) as { ok: boolean }
        if (!closeClick.ok) {
          throw new Error('Missing Close button in Sessions detail')
        }
        await waitForRenderer(
          win,
          `!document.querySelector('.sessions-terminal-detail')`,
          'Sessions detail did not close cleanly',
        )
        if (!visible.alive) {
          throw new Error(
            'Closing Sessions detail terminated remote persistent SSH session',
          )
        }

        // 3. Open the live SSH session in its remote workspace, disconnect host, verify input rejection + no queued replay + auto-reattach of ONLY visible row on reconnect.
        const openClick = (await win.webContents.executeJavaScript(`(() => {
          const card = document.querySelector('[data-hvir-smoke-session="${VISIBLE_ID}"]');
          const btn = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Open');
          if (!(btn instanceof HTMLButtonElement)) {
            return { ok: false, buttons: [...(card?.querySelectorAll('button') ?? [])].map((b) => b.textContent?.trim()) };
          }
          btn.click();
          return { ok: true };
        })()`)) as { ok: boolean; buttons?: unknown }
        if (!openClick.ok) {
          throw new Error(
            `Missing Open button on live SSH card; buttons=${JSON.stringify(openClick.buttons)}`,
          )
        }
        await waitForRenderer(
          win,
          `Boolean(document.querySelector('.workbench .terminal-surface'))`,
          'Remote workspace terminal surface did not present',
        )
        disconnectRemoteHost()
        await waitForRenderer(
          win,
          `document.body.textContent?.includes('Disconnected · remote state unknown') === true`,
          'Disconnected persistent SSH status bar did not appear',
        )
        const writesBeforeDisconnect = visible.writes.join('')
        for (const ch of ['z', 'q']) {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: ch })
          win.webContents.sendInputEvent({ type: 'char', keyCode: ch })
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: ch })
        }
        await sleep(150)
        if (visible.writes.join('') !== writesBeforeDisconnect) {
          throw new Error(
            'Disconnected persistent SSH surface admitted input while offline',
          )
        }

        await connectRemoteHost()
        await waitForHost(
          () => attachCalls.length === 2,
          'Visible persistent SSH row did not auto-reattach after host reconnect',
        )
        await sleep(150)
        if (attachCalls.includes(HIDDEN_ID)) {
          throw new Error(
            'Hidden persistent SSH row unexpectedly attached on host reconnect',
          )
        }
        if (visible.writes.join('') !== writesBeforeDisconnect) {
          throw new Error('Rejected offline input was replayed after reattach')
        }

        // 4. Offline termination retains row as termination-pending in Sessions until explicitly forgotten.
        disconnectRemoteHost()
        const termResult = await coordinator.terminate(VISIBLE_ID, remoteRoot)
        if (termResult.outcome !== 'termination-pending') {
          throw new Error(
            `Expected offline termination-pending, got ${termResult.outcome}`,
          )
        }
        await win.webContents.executeJavaScript(
          `document.querySelector('.sessions-destination')?.click()`,
        )
        await waitForRenderer(
          win,
          `(() => {
            const card = document.querySelector('[data-hvir-smoke-session="${VISIBLE_ID}"]');
            return Boolean(card && card.textContent?.includes('Forget from hvir') && card.textContent?.includes('Reconnect & terminate'));
          })()`,
          'Termination-pending SSH card did not remain visible with resolution actions in Sessions',
        )
        await win.webContents.executeJavaScript(`(() => {
          const card = document.querySelector('[data-hvir-smoke-session="${VISIBLE_ID}"]');
          const forget = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Forget from hvir');
          if (!(forget instanceof HTMLButtonElement)) throw new Error('Missing Forget from hvir button');
          forget.click();
        })()`)
        await waitForRenderer(
          win,
          `(() => {
            const card = document.querySelector('[data-hvir-smoke-session="${VISIBLE_ID}"]');
            const confirm = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Confirm forget');
            if (confirm instanceof HTMLButtonElement) {
              confirm.click();
              return true;
            }
            return false;
          })()`,
          'Confirm forget button did not appear for termination-pending SSH card',
        )
        await waitForRenderer(
          win,
          `!document.querySelector('[data-hvir-smoke-session="${VISIBLE_ID}"]')`,
          'Abandoned persistent SSH card was not removed from Sessions',
        )

        // Clean up hidden session via reconnect + confirmed termination.
        await connectRemoteHost()
        const hiddenTerm = await coordinator.terminate(HIDDEN_ID, remoteRoot)
        if (hiddenTerm.outcome !== 'terminated' || hidden.alive) {
          throw new Error(
            `Expected hidden SSH termination to succeed, got ${hiddenTerm.outcome}`,
          )
        }
        await waitForRenderer(
          win,
          `!document.querySelector('[data-hvir-smoke-session="${HIDDEN_ID}"]')`,
          'Confirmed terminated SSH card did not disappear from Sessions',
        )
        return `persistent-ssh=ok attaches=${attachCalls.length} hidden-untouched=true`
      } finally {
        await coordinator.abandon(VISIBLE_ID).catch(() => undefined)
        await coordinator.abandon(HIDDEN_ID).catch(() => undefined)
        disconnectRemoteHost()
      }
    },
    dispose() {
      coordinator.dispose()
      lifecycle.dispose()
    },
  }
}

async function waitForRenderer(
  win: BrowserWindow,
  expression: string,
  errorMessage: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = Boolean(await win.webContents.executeJavaScript(expression))
    if (ok) return
    await sleep(30)
  }
  throw new Error(errorMessage)
}

async function waitForHost(
  predicate: () => boolean,
  errorMessage: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(25)
  }
  throw new Error(errorMessage)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
