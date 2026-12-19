import { hostPathEquals, type HostConnectionState, type HostPath } from '../../../shared'
import type { TerminalEventRouter } from './terminal-event-router'
import type { TerminalPane } from './terminal-pane'
import {
  applyLivePaneOptions,
  runtimeCanInteract,
} from './terminal-runtime-live-settings'
import {
  initialTerminalRuntimeSnapshot,
  resetTerminalRuntimeSnapshot,
  startingTerminalRuntimeSnapshot,
  terminalRuntimeSnapshotEquals,
  terminalStartFailureSnapshot,
  type TerminalReattachOutcome,
  type TerminalRuntimeSnapshot,
} from './terminal-runtime-presentation'
import { isAttachablePersistentSshState } from './persistent-ssh-policy'
import {
  applyPersistentRuntimeConnectionChange,
  assertCompatibleRuntimeOptions,
  persistentPersistenceUpdateSnapshot,
  persistentReattachImmediateOutcome,
  persistentShouldAutoAttach,
  synchronizePersistentPaneInputGate,
} from './terminal-runtime-persistent'
import type { TerminalRuntimeOptions } from './terminal-runtime-options'
import { TerminalRuntimeInteractions } from './terminal-runtime-interactions'
import { TerminalSurfaceAttachment } from './terminal-surface-attachment'
import type {
  SessionsTerminalSurfaceRequest,
  SessionsTerminalSurfaceRevocationReason,
} from '../sessions/sessions-terminal-surface'
import { TerminalSessionsSurfaceOwner } from './terminal-sessions-surface-owner'
import {
  bindTerminalRuntimePaneAndPtyEvents,
  runTerminalStartOrReattach,
  shouldReattachPersistentSession,
} from './terminal-runtime-launch'

export class TerminalRuntime {
  private options: TerminalRuntimeOptions
  private currentSnapshot: TerminalRuntimeSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly surface = new TerminalSurfaceAttachment()
  private pane?: TerminalPane
  private paneDisposers: Array<() => void | Promise<void>> = []
  private eventRoute?: ReturnType<TerminalEventRouter['register']>
  private startGeneration = 0
  private starting = false
  private started = false
  private hasStarted = false
  private disconnected = false
  private appliedConnectionState: HostConnectionState
  private restartRequested = false
  private pendingReplacementId?: string
  private boundPtyId?: string
  private activePtyInstanceId?: string
  private readonly sessionsSurface: TerminalSessionsSurfaceOwner
  private startController?: AbortController
  private inflightStart?: Promise<TerminalReattachOutcome>
  private awaitingVisibleReattach = false
  private demandContainer?: HTMLElement
  readonly interactions: TerminalRuntimeInteractions
  private terminateLateStart = true
  private disposed = false

  constructor(
    options: TerminalRuntimeOptions,
    private readonly terminalEvents: () => TerminalEventRouter,
    private readonly replaceSessionId: (
      previousId: string,
      nextId: string,
      runtime: TerminalRuntime,
    ) => void,
    private readonly admitBulkStart: (
      hostId: string,
      signal: AbortSignal,
    ) => Promise<() => void>,
  ) {
    this.options = options
    this.sessionsSurface = new TerminalSessionsSurfaceOwner(this.surface, () => ({
      disposed: this.disposed,
      sessionId: this.options.sessionId,
      started: this.started,
      ptyInstanceId: this.activePtyInstanceId,
      pane: this.pane,
      connected: this.options.connectionState === 'connected',
      focused: () => this.options.onFocus(),
    }))
    this.interactions = new TerminalRuntimeInteractions(
      options.fallbackTitle,
      () => this.surface.canFocus(),
      () => this.focus(),
      () => this.options.onFocus(),
    )
    this.interactions.updateAvailability(runtimeCanInteract(options))
    this.appliedConnectionState = 'connected'
    this.awaitingVisibleReattach = isAttachablePersistentSshState(
      options.persistence?.state,
    )
    this.currentSnapshot = initialTerminalRuntimeSnapshot(
      options.fallbackTitle,
      options.connectionState,
      options.persistence,
    )
  }

  get workspaceRoot(): HostPath {
    return this.options.workspaceRoot
  }

  get live(): boolean {
    return !this.disposed && this.started && Boolean(this.boundPtyId)
  }
  snapshot = (): TerminalRuntimeSnapshot => this.currentSnapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  update(options: TerminalRuntimeOptions): void {
    assertCompatibleRuntimeOptions(this.options, options)
    applyLivePaneOptions(this.pane, this.options, options)
    if (!hostPathEquals(options.workspaceRoot, this.options.workspaceRoot)) {
      this.sessionsSurface.revoke('workspace-unavailable')
    }
    const previousState = this.options.persistence?.state
    this.options = options
    this.interactions.updateAvailability(runtimeCanInteract(options))
    const persistentUpdate = persistentPersistenceUpdateSnapshot(
      this.currentSnapshot,
      options,
      previousState,
    )
    if (persistentUpdate && !this.disposed) {
      this.awaitingVisibleReattach = false
      this.releaseSurface(false, 'terminal-unavailable')
      this.updateSnapshot(persistentUpdate)
      return
    }
    this.syncPaneInputGate()
  }

  synchronizeLifecycle(): void {
    this.surface.synchronize(this.options.presentation)
    this.interactions.synchronizeAvailability()
    const connectionState = this.options.connectionState
    if (this.appliedConnectionState !== connectionState) {
      this.appliedConnectionState = connectionState
      applyPersistentRuntimeConnectionChange({
        connectionState,
        current: this.currentSnapshot,
        options: this.options,
        started: this.started,
        starting: this.starting,
        hasPane: Boolean(this.pane),
        setDisconnected: (value) => (this.disconnected = value),
        setAwaitingVisibleReattach: (value) => (this.awaitingVisibleReattach = value),
        revokeSessionsSurface: () =>
          this.sessionsSurface.revoke('connection-unavailable'),
        releaseSurface: (kill, reason) => this.releaseSurface(kill, reason),
        updateSnapshot: (snapshot) => this.updateSnapshot(snapshot),
        startReattach: (allowDemand) => void this.ensureStarted(undefined, allowDemand),
      })
      return
    }
    if (
      connectionState === 'connected' &&
      !this.started &&
      !this.starting &&
      persistentShouldAutoAttach(this.options) &&
      (this.awaitingVisibleReattach || this.options.persistentDemanded)
    ) {
      void this.ensureStarted(undefined, Boolean(this.options.persistentDemanded))
    }
  }

  attach(container: HTMLElement): void {
    if (this.disposed) return
    const changed = this.surface.attach(container, this.options.presentation)
    this.interactions.attachSurface(container)
    if (this.pane) {
      if (changed && this.options.active) this.focus()
      return
    }
    if (this.options.connectionState !== 'connected') return
    if (this.options.persistence && !persistentShouldAutoAttach(this.options)) return
    void this.ensureStarted(undefined, Boolean(this.options.persistentDemanded))
  }

  detach(container: HTMLElement): void {
    this.surface.detach(container)
    this.interactions.detachSurface(container)
  }

  focus(): void {
    if (
      this.disposed ||
      !this.surface.currentContainer ||
      this.options.presentation !== 'visible' ||
      !this.surface.isWorkspaceCurrent()
    ) {
      return
    }
    if (this.pane && this.surface.canWorkspaceFocus()) this.pane.focus()
    this.options.onFocus()
  }

  focusLiveInstance(instanceId: string): boolean {
    if (
      this.disposed ||
      !this.started ||
      this.activePtyInstanceId !== instanceId ||
      !this.pane ||
      !this.surface.currentContainer ||
      this.options.presentation !== 'visible' ||
      !this.surface.canWorkspaceFocus()
    ) {
      return false
    }
    this.pane.focus()
    this.options.onFocus()
    return true
  }

  acquireSessionsSurface(
    request: SessionsTerminalSurfaceRequest,
  ): ReturnType<TerminalSessionsSurfaceOwner['acquire']> {
    return this.sessionsSurface.acquire(request)
  }

  reattach(allowDemandContainer = false): Promise<TerminalReattachOutcome> {
    if (this.inflightStart) return this.inflightStart
    const immediate = persistentReattachImmediateOutcome({
      disposed: this.disposed,
      started: this.started,
      activePtyInstanceId: this.activePtyInstanceId,
      options: this.options,
    })
    if (immediate) return Promise.resolve(immediate)
    if (this.pane) this.releaseSurface(false)
    this.awaitingVisibleReattach = false
    return this.ensureStarted(undefined, allowDemandContainer)
  }

  restart(): void {
    if (this.disposed || this.starting || this.started || !this.currentSnapshot.exited) {
      return
    }
    this.restartRequested = true
    this.releaseSurface(!this.options.persistence)
    this.updateSnapshot(
      resetTerminalRuntimeSnapshot(this.options.fallbackTitle, 'Starting…'),
    )
    void this.ensureStarted()
  }

  startFresh(): void {
    if (
      this.disposed ||
      this.starting ||
      this.started ||
      !this.currentSnapshot.exited ||
      !this.options.supportsResume ||
      !this.options.harnessSessionId
    ) {
      return
    }
    const sessionId = crypto.randomUUID()
    this.pendingReplacementId = sessionId
    this.restartRequested = false
    this.releaseSurface(!this.options.persistence)
    this.updateSnapshot(
      resetTerminalRuntimeSnapshot(this.options.fallbackTitle, 'Starting fresh…'),
    )
    void this.ensureStarted({ sessionId, replacesSessionId: this.options.sessionId })
  }

  dispose(): void {
    this.disposeOwnedResources(!this.options.persistence)
  }
  detachOnly(): void {
    this.disposeOwnedResources(false)
  }
  disposeForRendererRollover(): void {
    this.disposeOwnedResources(false)
  }
  cancelPendingReplacement(): string | undefined {
    const id = this.pendingReplacementId
    this.pendingReplacementId = undefined
    return id
  }

  private disposeOwnedResources(terminatePty: boolean): void {
    if (this.disposed) return
    this.disposed = true
    this.terminateLateStart = terminatePty
    this.releaseSurface(terminatePty, 'owner-disposed')
    this.surface.dispose()
    this.listeners.clear()
  }

  private ensureStarted(
    replacement?: Readonly<{ sessionId: string; replacesSessionId: string }>,
    allowDemandContainer = false,
  ): Promise<TerminalReattachOutcome> {
    if (this.inflightStart) return this.inflightStart
    const run = this.runEnsureStarted(replacement, allowDemandContainer)
    this.inflightStart = run
    return run.finally(() => {
      if (this.inflightStart === run) this.inflightStart = undefined
    })
  }

  private async runEnsureStarted(
    replacement?: Readonly<{ sessionId: string; replacesSessionId: string }>,
    allowDemandContainer = false,
  ): Promise<TerminalReattachOutcome> {
    const manualRestart = !replacement && this.restartRequested
    const persistentReattach = shouldReattachPersistentSession(
      this.options,
      replacement,
      manualRestart,
    )
    const reconnect = this.disconnected && this.hasStarted
    const container =
      this.surface.currentContainer ??
      (reconnect || persistentReattach ? this.surface.retainedContainer : undefined) ??
      (allowDemandContainer
        ? (this.demandContainer ??= document.createElement('div'))
        : undefined)
    if (
      this.disposed ||
      this.starting ||
      this.started ||
      !container ||
      this.options.connectionState !== 'connected'
    ) {
      return {
        outcome: 'unavailable',
        message: 'Terminal is not ready to attach.',
        retryable: true,
      }
    }
    this.starting = true
    const generation = ++this.startGeneration
    const sessionId = replacement?.sessionId ?? this.options.sessionId
    const startController = new AbortController()
    this.startController = startController
    this.disconnected = false
    this.restartRequested = false
    this.awaitingVisibleReattach = false
    this.updateSnapshot(
      startingTerminalRuntimeSnapshot(this.currentSnapshot, persistentReattach),
    )
    this.options.onTelemetry(undefined)
    try {
      return await runTerminalStartOrReattach({
        options: () => this.options,
        snapshot: () => this.currentSnapshot,
        sessionId,
        replacement,
        persistentReattach,
        reconnect,
        manualRestart,
        hasStarted: this.hasStarted,
        container,
        signal: startController.signal,
        isCurrent: () => this.isCurrent(generation),
        shouldTerminateLateStart: () => this.terminateLateStart,
        admitBulkStart: this.admitBulkStart,
        updateSnapshot: (snapshot) => this.updateSnapshot(snapshot),
        installPane: (pane, id, target) => {
          this.pane = pane
          const bound = bindTerminalRuntimePaneAndPtyEvents({
            sessionId: id,
            pane,
            target,
            surface: this.surface,
            interactions: this.interactions,
            router: this.terminalEvents(),
            options: () => this.options,
            snapshot: () => this.currentSnapshot,
            isStarted: () => this.started,
            updateSnapshot: (snapshot) => this.updateSnapshot(snapshot),
            onExit: () => {
              this.sessionsSurface.revoke('terminal-unavailable')
              this.started = false
              this.activePtyInstanceId = undefined
              this.interactions.revoke(false)
            },
            onDetached: (_reason, revocation) => {
              this.awaitingVisibleReattach = false
              this.releaseSurface(false, revocation)
            },
          })
          this.paneDisposers = bound.paneDisposers
          this.eventRoute = bound.eventRoute
        },
        commitStarted: async (pane, result) => {
          this.started = true
          this.hasStarted = true
          this.boundPtyId = result.id
          this.activePtyInstanceId = result.instanceId
          await pane.bind(result.id)
          if (
            !this.isCurrent(generation) ||
            !this.started ||
            this.boundPtyId !== result.id
          ) {
            return false
          }
          this.interactions.bind(pane, result.id)
          this.starting = false
          if (replacement) {
            this.pendingReplacementId = undefined
            this.replaceSessionId(replacement.replacesSessionId, result.id, this)
          }
          return true
        },
        onCommitted: () => {
          if (this.options.active) this.focus()
        },
        releaseSurface: (kill) => this.releaseSurface(kill, 'terminal-unavailable'),
        failStart: (status, recoveryFailure) => this.failStart(status, recoveryFailure),
      })
    } finally {
      if (this.startController === startController) this.startController = undefined
      if (generation === this.startGeneration) {
        this.starting = false
        if (replacement && this.pendingReplacementId === replacement.sessionId) {
          this.pendingReplacementId = undefined
        }
      }
    }
  }

  private releaseSurface(
    kill: boolean,
    revocationReason: SessionsTerminalSurfaceRevocationReason = 'terminal-unavailable',
  ): void {
    this.sessionsSurface.revoke(revocationReason)
    const wasStarting = this.starting
    this.startController?.abort()
    this.startController = undefined
    this.startGeneration++
    this.starting = false
    this.surface.hide()
    this.eventRoute?.dispose()
    for (const dispose of this.paneDisposers) void dispose()
    this.eventRoute = undefined
    this.paneDisposers = []
    this.interactions.revoke(true)
    this.pane?.dispose()
    this.pane = undefined
    this.surface.releaseResources()
    if (kill && (this.boundPtyId || wasStarting)) {
      window.hvir.send('pty:kill', {
        id: this.boundPtyId ?? this.pendingReplacementId ?? this.options.sessionId,
      })
    }
    this.started = false
    this.boundPtyId = undefined
    this.activePtyInstanceId = undefined
  }

  private failStart(
    status: string,
    recoveryFailure?: TerminalRuntimeSnapshot['recoveryFailure'],
  ): void {
    const failed = terminalStartFailureSnapshot(
      this.currentSnapshot,
      status,
      recoveryFailure,
    )
    this.updateSnapshot({ ...failed, exited: !this.started })
    if (this.options.forkRequest) this.options.onStartFailed?.(status)
  }

  private updateSnapshot(snapshot: TerminalRuntimeSnapshot): void {
    if (terminalRuntimeSnapshotEquals(snapshot, this.currentSnapshot)) return
    this.currentSnapshot = snapshot
    this.options.onStatus(snapshot.status)
    for (const listener of this.listeners) listener()
  }

  private syncPaneInputGate(): void {
    const state = this.currentSnapshot.persistenceState
    const persistence = state
      ? { ...this.options.persistence, state }
      : this.options.persistence
    synchronizePersistentPaneInputGate(this.pane, {
      persistence,
      attached: this.started && Boolean(this.boundPtyId) && !this.starting,
      attaching: this.starting,
      connectionState: this.options.connectionState,
    })
  }

  private isCurrent(generation: number): boolean {
    return !this.disposed && generation === this.startGeneration
  }
}
