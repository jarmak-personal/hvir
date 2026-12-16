import { paneListeners, terminalRuntimeEffectListener } from './terminal-runtime-effects'
import { hostPathEquals, type HostConnectionState, type HostPath } from '../../../shared'
import type { TerminalEventRouter } from './terminal-event-router'
import type { TerminalPane } from './terminal-pane'
import { createTerminalRuntimePane } from './terminal-pane-factory'
import {
  applyLivePaneOptions,
  runtimeCanInteract,
  synchronizePanePresentationOptions,
} from './terminal-runtime-live-settings'
import {
  pendingForkExitStatus,
  terminalRuntimeSnapshotEquals,
  terminalStartFailureSnapshot,
  terminalUnavailablePresentation,
  type TerminalRuntimeSnapshot,
} from './terminal-runtime-presentation'
import type { TerminalRuntimeOptions } from './terminal-runtime-options'
import { TerminalRuntimeInteractions } from './terminal-runtime-interactions'
import { TerminalSurfaceAttachment } from './terminal-surface-attachment'
import type {
  SessionsTerminalSurfaceRequest,
  SessionsTerminalSurfaceRevocationReason,
} from '../sessions/sessions-terminal-surface'
import { TerminalSessionsSurfaceOwner } from './terminal-sessions-surface-owner'
import {
  publishTerminalIdentity,
  publishTerminalStarted,
  terminalStartedStatus,
  terminalStartRequest,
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
    // Connected is the neutral initial value; the first synchronization must still
    // publish a disconnected/connecting state without requiring a mounted pane.
    this.appliedConnectionState = 'connected'
    this.currentSnapshot = {
      title: options.fallbackTitle,
      status: 'Starting…',
      exited: false,
    }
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
    if (
      options.profileId !== this.options.profileId ||
      options.launchRevision !== this.options.launchRevision ||
      !hostPathEquals(options.cwd, this.options.cwd)
    ) {
      throw new Error('Live terminal launch context cannot change')
    }
    applyLivePaneOptions(this.pane, this.options, options)
    if (!hostPathEquals(options.workspaceRoot, this.options.workspaceRoot)) {
      this.sessionsSurface.revoke('workspace-unavailable')
    }
    this.options = options
    this.interactions.updateAvailability(runtimeCanInteract(options))
  }

  synchronizeLifecycle(): void {
    this.surface.synchronize(this.options.presentation)
    this.interactions.synchronizeAvailability()
    const connectionState = this.options.connectionState
    if (this.appliedConnectionState === connectionState) return
    this.appliedConnectionState = connectionState
    if (connectionState === 'connected') {
      if (this.started) this.disconnected = false
      else {
        if (this.pane) this.releaseSurface(false)
        void this.ensureStarted()
      }
      return
    }
    this.sessionsSurface.revoke('connection-unavailable')
    this.disconnected = true
    if (this.started && connectionState !== 'disconnected') return
    this.releaseSurface(this.starting)
    this.updateSnapshot({
      title: this.options.fallbackTitle,
      status: connectionState,
      exited: false,
      recoveryFailure: undefined,
    })
    this.options.onTelemetry(undefined)
  }

  attach(container: HTMLElement): void {
    if (this.disposed) return
    const changed = this.surface.attach(container, this.options.presentation)
    this.interactions.attachSurface(container)
    if (this.pane) {
      if (changed && this.options.active) this.focus()
      return
    }
    if (this.options.connectionState === 'connected') void this.ensureStarted()
  }

  detach(container: HTMLElement): void {
    this.surface.detach(container)
    this.interactions.detachSurface(container)
  }

  focus(): void {
    if (
      this.disposed ||
      !this.surface.currentContainer ||
      this.options.presentation !== 'visible'
    ) {
      return
    }
    if (!this.surface.isWorkspaceCurrent()) return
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

  restart(): void {
    if (this.disposed || this.starting || this.started || !this.currentSnapshot.exited) {
      return
    }
    this.restartRequested = true
    this.releaseSurface(true)
    this.updateSnapshot({
      title: this.options.fallbackTitle,
      status: 'Starting…',
      exited: false,
      recoveryFailure: undefined,
    })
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
    this.releaseSurface(true)
    this.updateSnapshot({
      title: this.options.fallbackTitle,
      status: 'Starting fresh…',
      exited: false,
      recoveryFailure: undefined,
    })
    void this.ensureStarted({
      sessionId,
      replacesSessionId: this.options.sessionId,
    })
  }

  dispose(): void {
    this.disposeOwnedResources(true)
  }

  disposeForRendererRollover(): void {
    this.disposeOwnedResources(false)
  }

  private disposeOwnedResources(terminatePty: boolean): void {
    if (this.disposed) return
    this.disposed = true
    this.terminateLateStart = terminatePty
    this.releaseSurface(terminatePty, 'owner-disposed')
    this.surface.dispose()
    this.listeners.clear()
  }

  cancelPendingReplacement(): string | undefined {
    const id = this.pendingReplacementId
    this.pendingReplacementId = undefined
    return id
  }

  private async ensureStarted(
    replacement?: Readonly<{
      sessionId: string
      replacesSessionId: string
    }>,
  ): Promise<void> {
    const reconnect = this.disconnected && this.hasStarted
    const container =
      this.surface.currentContainer ??
      (reconnect ? this.surface.retainedContainer : undefined)
    if (
      this.disposed ||
      this.starting ||
      this.started ||
      !container ||
      this.options.connectionState !== 'connected'
    ) {
      return
    }
    this.starting = true
    const generation = ++this.startGeneration
    const manualRestart = !replacement && this.restartRequested
    const sessionId = replacement?.sessionId ?? this.options.sessionId
    const startController = new AbortController()
    this.startController = startController
    let releaseAdmission: (() => void) | undefined
    this.disconnected = false
    this.restartRequested = false
    this.updateSnapshot({
      ...this.currentSnapshot,
      exited: false,
      recoveryFailure: undefined,
    })
    this.options.onTelemetry(undefined)
    try {
      if (this.options.startMode === 'bulk') {
        releaseAdmission = await this.admitBulkStart(
          this.options.cwd.hostId,
          startController.signal,
        )
        if (!this.isCurrent(generation)) return
        this.updateSnapshot({
          ...this.currentSnapshot,
          status: this.options.resumeOnStart ? 'Resuming…' : 'Starting…',
        })
      }
      if (reconnect && this.options.supportsResume && !this.options.harnessSessionId) {
        throw new Error('Exact harness session id unavailable; start a new terminal')
      }
      const pane = await createTerminalRuntimePane()
      if (!this.isCurrent(generation)) {
        pane.dispose()
        return
      }
      this.pane = pane
      synchronizePanePresentationOptions(pane, this.options)
      this.installPaneListeners(pane)
      this.surface.mountPane(pane, container)
      this.installPtyListeners(sessionId, pane)
      this.surface.synchronize(this.options.presentation)
      const resume =
        !replacement &&
        this.options.supportsResume &&
        Boolean(this.options.harnessSessionId) &&
        (this.options.resumeOnStart || reconnect || manualRestart)
      const fork = !replacement && !resume ? this.options.forkRequest : undefined
      const result = await window.hvir.invoke(
        'pty:start',
        terminalStartRequest(
          this.options,
          sessionId,
          replacement,
          pane.viewport(),
          this.currentSnapshot.title,
          resume,
          !manualRestart && !reconnect && !this.hasStarted,
        ),
      )
      if (!this.isCurrent(generation)) {
        if (this.terminateLateStart && result.outcome === 'started') {
          window.hvir.send('pty:kill', { id: result.id })
        }
        return
      }
      if (result.outcome !== 'started') {
        const failure = terminalUnavailablePresentation(result)
        this.failStart(failure.status, failure.recoveryFailure)
        return
      }
      this.started = true
      this.hasStarted = true
      this.boundPtyId = result.id
      this.activePtyInstanceId = result.instanceId
      await pane.bind(result.id)
      if (!this.isCurrent(generation) || !this.started || this.boundPtyId !== result.id)
        return
      this.interactions.bind(pane, result.id)
      const status = terminalStartedStatus(result, {
        replacement,
        fork: Boolean(fork),
        resume,
        manualRestart,
        reconnect,
      })
      this.updateSnapshot({
        ...this.currentSnapshot,
        status,
        recoveryFailure: undefined,
      })
      if (replacement) {
        this.pendingReplacementId = undefined
        this.replaceSessionId(replacement.replacesSessionId, result.id, this)
      }
      publishTerminalStarted(this.options, result, status, Boolean(replacement))
      if (this.options.active) this.focus()
    } catch (error) {
      if (this.isCurrent(generation)) {
        const status = error instanceof Error ? error.message : String(error)
        this.failStart(status)
      }
    } finally {
      releaseAdmission?.()
      if (this.startController === startController) this.startController = undefined
      if (generation === this.startGeneration) {
        this.starting = false
        if (replacement && this.pendingReplacementId === replacement.sessionId) {
          this.pendingReplacementId = undefined
        }
      }
    }
  }

  private installPaneListeners(pane: TerminalPane): void {
    const onEvent = terminalRuntimeEffectListener(this.interactions.paneEvents, {
      title: (title) => {
        this.updateSnapshot({ ...this.currentSnapshot, title })
        this.options.onTitle(title)
      },
      bell: () => this.options.onBell(),
      live: () => this.started,
    })
    this.paneDisposers = paneListeners(pane, () => this.options, onEvent, this.surface)
  }

  private installPtyListeners(sessionId: string, pane: TerminalPane): void {
    this.eventRoute = this.terminalEvents().register(
      sessionId,
      this.surface.presentation,
      {
        onData: () => this.options.onOutput(),
        onExit: (exitCode) => {
          pane.setReadonly()
          this.sessionsSurface.revoke('terminal-unavailable')
          this.started = false
          // The read-only surface still owns the retained session until release.
          this.activePtyInstanceId = undefined
          this.interactions.revoke(false)
          this.updateSnapshot({
            ...this.currentSnapshot,
            status: `Exited (${exitCode})`,
            exited: true,
            recoveryFailure: undefined,
          })
          this.options.onExit?.(exitCode)
          if (this.options.forkRequest) {
            this.options.onStartFailed?.(pendingForkExitStatus(exitCode))
          }
        },
        onTelemetry: (telemetry) => this.options.onTelemetry(telemetry),
        onIdentity: (harnessSessionId, identityStatus, identityDiverged) =>
          publishTerminalIdentity(
            this.options,
            harnessSessionId,
            identityStatus,
            identityDiverged,
          ),
      },
    )
    this.surface.installRoute(this.eventRoute)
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

  private isCurrent(generation: number): boolean {
    return !this.disposed && generation === this.startGeneration
  }
}
