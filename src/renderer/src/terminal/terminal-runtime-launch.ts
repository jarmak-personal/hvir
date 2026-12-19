import type {
  Disposer,
  PersistentTerminalDetachedReason,
  ReattachPersistentTerminalRequest,
  StartPtyRequest,
  StartPtyResponse,
} from '../../../shared'
import type { SessionsTerminalSurfaceRevocationReason } from '../sessions/sessions-terminal-surface'
import { isAttachablePersistentSshState } from './persistent-ssh-policy'
import type { TerminalEventRoute, TerminalEventRouter } from './terminal-event-router'
import type { TerminalPane } from './terminal-pane'
import { createTerminalRuntimePane } from './terminal-pane-factory'
import { paneListeners, terminalRuntimeEffectListener } from './terminal-runtime-effects'
import type { TerminalRuntimeInteractions } from './terminal-runtime-interactions'
import { synchronizePanePresentationOptions } from './terminal-runtime-live-settings'
import type { TerminalRuntimeOptions } from './terminal-runtime-options'
import {
  handlePersistentNonStartedOutcome,
  persistentDetachedEventSnapshot,
  persistentStartErrorOutcome,
  synchronizePersistentPaneInputGate,
} from './terminal-runtime-persistent'
import {
  exitedTerminalRuntimeSnapshot,
  pendingForkExitStatus,
  startedTerminalRuntimeSnapshot,
  terminalUnavailablePresentation,
  type TerminalReattachOutcome,
  type TerminalRuntimeSnapshot,
} from './terminal-runtime-presentation'
import type { TerminalSurfaceAttachment } from './terminal-surface-attachment'
export function publishTerminalIdentity(
  options: Pick<TerminalRuntimeOptions, 'onIdentity'>,
  harnessSessionId: string | undefined,
  status: Parameters<TerminalRuntimeOptions['onIdentity']>[1],
  identityDiverged?: true,
): void {
  if (identityDiverged) options.onIdentity(harnessSessionId, status, true)
  else options.onIdentity(harnessSessionId, status)
}

/** Emit the existing provider-neutral launch result only after runtime admission. */
export function publishTerminalStarted(
  options: Pick<
    TerminalRuntimeOptions,
    | 'onFreshStarted'
    | 'onIdentity'
    | 'onCapabilities'
    | 'onStarted'
    | 'onPersistence'
    | 'onReattached'
  >,
  result: Extract<StartPtyResponse, { outcome: 'started' }>,
  status: string,
  replacement: boolean,
): void {
  if (result.persistence) options.onPersistence?.(result.persistence)
  if (replacement) {
    options.onFreshStarted({
      sessionId: result.id,
      status,
      harnessSessionId: result.harnessSessionId,
      identityStatus: result.identityStatus,
      capabilities: result.capabilities,
    })
  } else {
    publishTerminalIdentity(
      options,
      result.harnessSessionId,
      result.identityStatus,
      result.identityDiverged,
    )
    options.onCapabilities(result.capabilities)
    options.onStarted()
    if (result.reattached) options.onReattached?.()
  }
}

interface TerminalReplacement {
  readonly sessionId: string
  readonly replacesSessionId: string
}

interface TerminalLaunchStatusContext {
  readonly replacement?: TerminalReplacement
  readonly fork: boolean
  readonly resume: boolean
  readonly manualRestart: boolean
  readonly reconnect: boolean
}

export function terminalStartRequest(
  options: TerminalRuntimeOptions,
  sessionId: string,
  replacement: TerminalReplacement | undefined,
  nativeViewport: NonNullable<StartPtyRequest['nativeViewport']>,
  title: string,
  resume: boolean,
  firstStart = true,
): StartPtyRequest {
  const fork = !replacement && !resume ? options.forkRequest : undefined
  return {
    sessionId,
    nativeViewport,
    ...(firstStart && !replacement && !resume && !fork
      ? {
          commandTicket: options.commandTicket,
          commandWorkspaceId: options.commandWorkspaceId,
        }
      : {}),
    replacesSessionId: replacement?.replacesSessionId,
    profileId: options.profileId,
    launchRevision: options.launchRevision,
    workspaceRoot: options.workspaceRoot,
    cwd: options.cwd,
    cols: 80,
    rows: 24,
    title,
    position: options.position,
    active: options.active,
    composerSubmitMode: options.composerSubmitMode,
    admission: options.startMode,
    ...(fork ? { launchMode: 'fork' as const } : {}),
    resume,
    harnessSessionId: resume ? options.harnessSessionId : undefined,
    forkSourceSessionId: fork?.sourceSessionId,
    parentHarnessSessionId: fork?.parentHarnessSessionId,
  }
}

export function shouldReattachPersistentSession(
  options: Pick<TerminalRuntimeOptions, 'persistence'>,
  replacement: TerminalReplacement | undefined,
  manualRestart: boolean,
): boolean {
  return (
    !replacement &&
    !manualRestart &&
    isAttachablePersistentSshState(options.persistence?.state)
  )
}

export function persistentReattachRequest(
  options: Pick<TerminalRuntimeOptions, 'workspaceRoot'>,
  sessionId: string,
  nativeViewport: NonNullable<StartPtyRequest['nativeViewport']>,
): ReattachPersistentTerminalRequest {
  return {
    id: sessionId,
    workspaceRoot: options.workspaceRoot,
    cols: 80,
    rows: 24,
    nativeViewport,
  }
}

export function invokeTerminalStartOrReattach(input: {
  readonly persistentReattach: boolean
  readonly options: TerminalRuntimeOptions
  readonly sessionId: string
  readonly replacement: TerminalReplacement | undefined
  readonly nativeViewport: NonNullable<StartPtyRequest['nativeViewport']>
  readonly title: string
  readonly resume: boolean
  readonly firstStart: boolean
}): Promise<StartPtyResponse> {
  if (input.persistentReattach) {
    return window.hvir.invoke(
      'terminal:reattach-persistent',
      persistentReattachRequest(input.options, input.sessionId, input.nativeViewport),
    )
  }
  return window.hvir.invoke(
    'pty:start',
    terminalStartRequest(
      input.options,
      input.sessionId,
      input.replacement,
      input.nativeViewport,
      input.title,
      input.resume,
      input.firstStart,
    ),
  )
}

export function terminalStartedStatus(
  result: Extract<StartPtyResponse, { outcome: 'started' }>,
  context: TerminalLaunchStatusContext,
): string {
  if (result.reattached) {
    const base = `Reattached · pid ${result.pid}`
    if (result.hydrationUnavailable) return `${base} · history unavailable`
    if (result.historyTruncated) return `${base} · history truncated`
    return base
  }
  if (result.resumed) return `Resumed · pid ${result.pid}`
  if (context.replacement) return `New session · pid ${result.pid}`
  if (context.fork) return `Forked · pid ${result.pid}`
  if (context.resume) return `New session · pid ${result.pid}`
  if (context.manualRestart) return `Restarted · pid ${result.pid}`
  if (context.reconnect) return `New shell · pid ${result.pid}`
  return `pid ${result.pid}`
}

const CANCELLED: TerminalReattachOutcome = {
  outcome: 'unavailable',
  message: 'Attachment cancelled.',
  retryable: true,
}

export async function runTerminalStartOrReattach(context: {
  readonly options: () => TerminalRuntimeOptions
  readonly snapshot: () => TerminalRuntimeSnapshot
  readonly sessionId: string
  readonly replacement?: TerminalReplacement
  readonly persistentReattach: boolean
  readonly reconnect: boolean
  readonly manualRestart: boolean
  readonly hasStarted: boolean
  readonly container: HTMLElement
  readonly signal: AbortSignal
  readonly isCurrent: () => boolean
  readonly shouldTerminateLateStart: () => boolean
  readonly admitBulkStart: (hostId: string, signal: AbortSignal) => Promise<() => void>
  readonly updateSnapshot: (snapshot: TerminalRuntimeSnapshot) => void
  readonly installPane: (
    pane: TerminalPane,
    sessionId: string,
    container: HTMLElement,
  ) => void
  readonly commitStarted: (
    pane: TerminalPane,
    result: Extract<StartPtyResponse, { outcome: 'started' }>,
  ) => Promise<boolean>
  readonly onCommitted: (
    pane: TerminalPane,
    result: Extract<StartPtyResponse, { outcome: 'started' }>,
    status: string,
  ) => void
  readonly releaseSurface: (kill: boolean) => void
  readonly failStart: (
    status: string,
    recoveryFailure?: TerminalRuntimeSnapshot['recoveryFailure'],
  ) => void
}): Promise<TerminalReattachOutcome> {
  const {
    options,
    snapshot,
    sessionId,
    replacement,
    persistentReattach,
    reconnect,
    manualRestart,
    hasStarted,
    container,
    signal,
    isCurrent,
  } = context
  let releaseAdmission: (() => void) | undefined
  try {
    const initial = options()
    if (!persistentReattach && initial.startMode === 'bulk') {
      releaseAdmission = await context.admitBulkStart(initial.cwd.hostId, signal)
      if (!isCurrent()) return CANCELLED
      context.updateSnapshot({
        ...snapshot(),
        status: options().resumeOnStart ? 'Resuming…' : 'Starting…',
      })
    }
    if (
      !persistentReattach &&
      reconnect &&
      options().supportsResume &&
      !options().harnessSessionId
    ) {
      throw new Error('Exact harness session id unavailable; start a new terminal')
    }
    const pane = await createTerminalRuntimePane()
    if (!isCurrent()) {
      pane.dispose()
      return CANCELLED
    }
    synchronizePanePresentationOptions(pane, options())
    context.installPane(pane, sessionId, container)
    const current = options()
    const resume =
      !persistentReattach &&
      !replacement &&
      current.supportsResume &&
      Boolean(current.harnessSessionId) &&
      (current.resumeOnStart || reconnect || manualRestart)
    const fork =
      !persistentReattach && !replacement && !resume ? current.forkRequest : undefined
    const result = await invokeTerminalStartOrReattach({
      persistentReattach,
      options: current,
      sessionId,
      replacement,
      nativeViewport: pane.viewport(),
      title: snapshot().title,
      resume,
      firstStart: !manualRestart && !reconnect && !hasStarted,
    })
    if (!isCurrent()) {
      if (
        !persistentReattach &&
        context.shouldTerminateLateStart() &&
        result.outcome === 'started'
      ) {
        window.hvir.send('pty:kill', { id: result.id })
      }
      return CANCELLED
    }
    if (result.outcome !== 'started') {
      const persistent = handlePersistentNonStartedOutcome(snapshot(), options(), result)
      if (persistent) {
        context.releaseSurface(false)
        context.updateSnapshot(persistent.snapshot)
        return persistent.outcome
      }
      const failure = terminalUnavailablePresentation(result)
      context.failStart(failure.status, failure.recoveryFailure)
      return { outcome: 'unavailable', message: failure.status, retryable: false }
    }
    const status = terminalStartedStatus(result, {
      replacement,
      fork: Boolean(fork),
      resume,
      manualRestart,
      reconnect,
    })
    const bound = await context.commitStarted(pane, result)
    if (!bound) return CANCELLED
    synchronizePersistentPaneInputGate(pane, {
      persistence: result.persistence ?? options().persistence,
      attached: true,
      attaching: false,
      connectionState: options().connectionState,
    })
    context.updateSnapshot(
      startedTerminalRuntimeSnapshot(
        snapshot(),
        status,
        result.persistence?.state ?? options().persistence?.state,
        result.historyTruncated,
      ),
    )
    publishTerminalStarted(options(), result, status, Boolean(replacement))
    context.onCommitted(pane, result, status)
    return { outcome: 'attached', instanceId: result.instanceId }
  } catch (error) {
    const status = error instanceof Error ? error.message : String(error)
    if (isCurrent()) {
      if (persistentReattach && options().persistence) {
        context.releaseSurface(false)
        const failed = persistentStartErrorOutcome(snapshot(), options(), status)
        context.updateSnapshot(failed.snapshot)
        return failed.outcome
      }
      context.failStart(status)
    }
    return { outcome: 'unavailable', message: status, retryable: true }
  } finally {
    releaseAdmission?.()
  }
}

export function bindTerminalRuntimePaneAndPtyEvents(input: {
  readonly sessionId: string
  readonly pane: TerminalPane
  readonly target: HTMLElement
  readonly surface: TerminalSurfaceAttachment
  readonly interactions: TerminalRuntimeInteractions
  readonly router: TerminalEventRouter
  readonly options: () => TerminalRuntimeOptions
  readonly snapshot: () => TerminalRuntimeSnapshot
  readonly isStarted: () => boolean
  readonly updateSnapshot: (snapshot: TerminalRuntimeSnapshot) => void
  readonly onExit: (exitCode: number) => void
  readonly onDetached: (
    reason: PersistentTerminalDetachedReason,
    revocation: SessionsTerminalSurfaceRevocationReason,
  ) => void
}): { readonly paneDisposers: Disposer[]; readonly eventRoute: TerminalEventRoute } {
  const { pane, surface, interactions, options, snapshot, updateSnapshot } = input
  const onEvent = terminalRuntimeEffectListener(interactions.paneEvents, {
    title: (title) => {
      updateSnapshot({ ...snapshot(), title })
      options().onTitle(title)
    },
    bell: () => options().onBell(),
    live: input.isStarted,
  })
  const paneDisposers = paneListeners(pane, options, onEvent, surface)
  surface.mountPane(pane, input.target)
  const eventRoute = input.router.register(input.sessionId, surface.presentation, {
    onData: () => {
      if (input.isStarted()) options().onOutput()
    },
    onExit: (exitCode) => {
      pane.setReadonly()
      input.onExit(exitCode)
      updateSnapshot(exitedTerminalRuntimeSnapshot(snapshot(), exitCode))
      options().onExit?.(exitCode)
      if (options().forkRequest) {
        options().onStartFailed?.(pendingForkExitStatus(exitCode))
      }
    },
    onDetached: (reason) => {
      input.onDetached(
        reason,
        reason === 'transport-lost' ? 'connection-unavailable' : 'terminal-unavailable',
      )
      options().onTelemetry(undefined)
      options().onDetached?.(reason)
      updateSnapshot(persistentDetachedEventSnapshot(snapshot(), options(), reason))
    },
    onTelemetry: (telemetry) => options().onTelemetry(telemetry),
    onIdentity: (harnessSessionId, identityStatus, identityDiverged) =>
      publishTerminalIdentity(
        options(),
        harnessSessionId,
        identityStatus,
        identityDiverged,
      ),
  })
  surface.installRoute(eventRoute)
  synchronizePersistentPaneInputGate(pane, {
    persistence: options().persistence,
    attached: input.isStarted(),
    attaching: !input.isStarted(),
    connectionState: options().connectionState,
  })
  surface.synchronize(options().presentation)
  return { paneDisposers, eventRoute }
}
