import {
  hostPathEquals,
  type HostConnectionState,
  type PersistentTerminalDetachedReason,
  type StartPtyResponse,
  type TerminalPersistenceSummary,
} from '../../../shared'
import type { TerminalRuntimeOptions } from './terminal-runtime-options'
import {
  persistentSshDetachedSnapshot,
  persistentSshLossSnapshot,
  type TerminalReattachOutcome,
  type TerminalRuntimeSnapshot,
} from './terminal-runtime-presentation'
import {
  isAttachablePersistentSshState,
  isConfirmedPersistentLossState,
  persistentSshAllowsInput,
  persistentSshStatusLabel,
} from './persistent-ssh-policy'
import type { TerminalPane } from './terminal-pane'

export function synchronizePersistentPaneInputGate(
  pane: TerminalPane | undefined,
  input: {
    readonly persistence?: TerminalPersistenceSummary
    readonly attached: boolean
    readonly attaching: boolean
    readonly connectionState: HostConnectionState
  },
): void {
  if (!pane?.setInputAllowed) return
  if (!input.persistence) {
    pane.setInputAllowed(true)
    return
  }
  pane.setInputAllowed(persistentSshAllowsInput(input))
}

export function assertCompatibleRuntimeOptions(
  current: TerminalRuntimeOptions,
  next: TerminalRuntimeOptions,
): void {
  const persistent = next.persistence !== undefined || current.persistence !== undefined
  if (
    !hostPathEquals(next.cwd, current.cwd) ||
    (!persistent &&
      (next.profileId !== current.profileId ||
        next.launchRevision !== current.launchRevision))
  ) {
    throw new Error('Live terminal launch context cannot change')
  }
}

export function persistentPersistenceUpdateSnapshot(
  current: TerminalRuntimeSnapshot,
  options: Pick<TerminalRuntimeOptions, 'persistence' | 'connectionState'>,
  previousState: TerminalPersistenceSummary['state'] | undefined,
): TerminalRuntimeSnapshot | undefined {
  const persistence = options.persistence
  if (!persistence || persistence.state === previousState) return undefined
  if (persistence.state === 'termination-pending') {
    return {
      ...current,
      status: persistentSshStatusLabel(persistence, {
        attached: false,
        attaching: false,
        connectionState: options.connectionState,
      }),
      exited: false,
      detached: false,
      attaching: false,
      persistenceState: 'termination-pending',
      unavailableRetryable: undefined,
    }
  }
  if (isConfirmedPersistentLossState(persistence.state)) {
    return persistentSshLossSnapshot(current, persistence, options.connectionState)
  }
  return undefined
}

export function persistentReattachPreflight(
  options: Pick<TerminalRuntimeOptions, 'persistence' | 'connectionState'>,
): TerminalReattachOutcome | undefined {
  const persistence = options.persistence
  if (persistence?.state === 'termination-pending') {
    return {
      outcome: 'unavailable',
      message: 'Terminal termination is pending for this SSH session.',
      retryable: false,
    }
  }
  if (persistence && isConfirmedPersistentLossState(persistence.state)) {
    return {
      outcome: 'confirmed-loss',
      status: persistence.state,
      exitCode: persistence.exitCode,
      signal: persistence.signal,
    }
  }
  if (options.connectionState !== 'connected') {
    return {
      outcome: 'unavailable',
      message: 'Connect to the SSH host before reattaching.',
      retryable: true,
    }
  }
  return undefined
}

export function persistentShouldAutoAttach(
  options: Pick<
    TerminalRuntimeOptions,
    'persistence' | 'presentation' | 'persistentDemanded'
  >,
): boolean {
  return Boolean(
    options.persistence &&
    isAttachablePersistentSshState(options.persistence.state) &&
    (options.presentation === 'visible' || options.persistentDemanded),
  )
}

export function persistentDetachedEventSnapshot(
  current: TerminalRuntimeSnapshot,
  options: Pick<TerminalRuntimeOptions, 'persistence' | 'connectionState'>,
  reason: PersistentTerminalDetachedReason,
): TerminalRuntimeSnapshot {
  const persistence = options.persistence ?? { state: 'unknown' as const }
  const failureNote =
    options.connectionState === 'connected' && reason === 'transport-lost'
      ? 'Terminal transport lost · remote state unknown'
      : undefined
  return persistentSshDetachedSnapshot(
    current,
    persistence,
    options.connectionState,
    failureNote,
    true,
  )
}

export function persistentConnectionPlan(input: {
  readonly current: TerminalRuntimeSnapshot
  readonly options: Pick<
    TerminalRuntimeOptions,
    'persistence' | 'connectionState' | 'presentation' | 'persistentDemanded'
  >
  readonly started: boolean
  readonly starting: boolean
}):
  | { readonly action: 'none' }
  | { readonly action: 'reattach'; readonly allowDemandContainer: boolean }
  | {
      readonly action: 'defer-hidden'
      readonly snapshot: TerminalRuntimeSnapshot
    }
  | {
      readonly action: 'disconnect'
      readonly awaitingVisibleReattach: boolean
      readonly notifyDetached: boolean
      readonly snapshot: TerminalRuntimeSnapshot
    } {
  const { current, options, started, starting } = input
  const persistence = options.persistence
  if (!persistence) return { action: 'none' }
  if (options.connectionState === 'connected') {
    if (started) return { action: 'none' }
    if (persistentShouldAutoAttach(options)) {
      return {
        action: 'reattach',
        allowDemandContainer: Boolean(options.persistentDemanded),
      }
    }
    if (isAttachablePersistentSshState(persistence.state)) {
      return {
        action: 'defer-hidden',
        snapshot: persistentSshDetachedSnapshot(
          current,
          persistence,
          options.connectionState,
        ),
      }
    }
    return { action: 'none' }
  }
  return {
    action: 'disconnect',
    awaitingVisibleReattach: isAttachablePersistentSshState(persistence.state),
    notifyDetached: started || starting,
    snapshot: persistentSshDetachedSnapshot(
      current,
      persistence,
      options.connectionState,
    ),
  }
}

export function persistentReattachImmediateOutcome(input: {
  readonly disposed: boolean
  readonly started: boolean
  readonly activePtyInstanceId?: string
  readonly options: Pick<TerminalRuntimeOptions, 'connectionState' | 'persistence'>
}): TerminalReattachOutcome | undefined {
  if (input.disposed) {
    return {
      outcome: 'unavailable',
      message: 'Terminal runtime is no longer available.',
      retryable: false,
    }
  }
  if (input.started && input.activePtyInstanceId) {
    return { outcome: 'attached', instanceId: input.activePtyInstanceId }
  }
  return persistentReattachPreflight(input.options)
}

export function applyPersistentRuntimeConnectionChange(input: {
  readonly connectionState: HostConnectionState
  readonly current: TerminalRuntimeSnapshot
  readonly options: TerminalRuntimeOptions
  readonly started: boolean
  readonly starting: boolean
  readonly hasPane: boolean
  readonly setDisconnected: (disconnected: boolean) => void
  readonly setAwaitingVisibleReattach: (awaiting: boolean) => void
  readonly revokeSessionsSurface: () => void
  readonly releaseSurface: (kill: boolean, reason?: 'connection-unavailable') => void
  readonly updateSnapshot: (snapshot: TerminalRuntimeSnapshot) => void
  readonly startReattach: (allowDemandContainer: boolean) => void
}): void {
  if (input.options.persistence) {
    const plan = persistentConnectionPlan(input)
    if (input.connectionState === 'connected') input.setDisconnected(false)
    else {
      input.revokeSessionsSurface()
      input.setDisconnected(true)
    }
    if (plan.action === 'reattach') {
      if (input.hasPane) input.releaseSurface(false)
      input.startReattach(plan.allowDemandContainer)
    } else if (plan.action === 'defer-hidden') {
      input.setAwaitingVisibleReattach(true)
      input.updateSnapshot(plan.snapshot)
    } else if (plan.action === 'disconnect') {
      input.setAwaitingVisibleReattach(plan.awaitingVisibleReattach)
      input.releaseSurface(false, 'connection-unavailable')
      if (plan.notifyDetached) input.options.onDetached?.('transport-lost')
      input.updateSnapshot(plan.snapshot)
      input.options.onTelemetry(undefined)
    }
    return
  }
  if (input.connectionState === 'connected') {
    if (input.started) input.setDisconnected(false)
    else {
      if (input.hasPane) input.releaseSurface(false)
      input.startReattach(false)
    }
    return
  }
  input.revokeSessionsSurface()
  input.setDisconnected(true)
  if (input.started && input.connectionState !== 'disconnected') return
  input.releaseSurface(input.starting)
  input.updateSnapshot({
    title: input.options.fallbackTitle,
    status: input.connectionState,
    exited: false,
    recoveryFailure: undefined,
  })
  input.options.onTelemetry(undefined)
}

export function persistentStartErrorOutcome(
  current: TerminalRuntimeSnapshot,
  options: Pick<TerminalRuntimeOptions, 'persistence' | 'connectionState'>,
  message: string,
): {
  readonly snapshot: TerminalRuntimeSnapshot
  readonly outcome: TerminalReattachOutcome
} {
  return {
    snapshot: persistentSshDetachedSnapshot(
      current,
      options.persistence ?? { state: 'unknown' },
      options.connectionState,
      message,
      true,
    ),
    outcome: { outcome: 'unavailable', message, retryable: true },
  }
}

export function handlePersistentNonStartedOutcome(
  current: TerminalRuntimeSnapshot,
  options: Pick<
    TerminalRuntimeOptions,
    'persistence' | 'connectionState' | 'onPersistence'
  >,
  result: Exclude<StartPtyResponse, { outcome: 'started' }>,
):
  | {
      readonly snapshot: TerminalRuntimeSnapshot
      readonly outcome: TerminalReattachOutcome
    }
  | undefined {
  if (result.outcome === 'persistent-loss') {
    const summary: TerminalPersistenceSummary = {
      state: result.status,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.signal !== undefined ? { signal: result.signal } : {}),
    }
    options.onPersistence?.(summary)
    return {
      snapshot: persistentSshLossSnapshot(current, summary, options.connectionState),
      outcome: {
        outcome: 'confirmed-loss',
        status: result.status,
        exitCode: result.exitCode,
        signal: result.signal,
      },
    }
  }
  if (result.outcome === 'persistent-unavailable' && options.persistence) {
    return {
      snapshot: persistentSshDetachedSnapshot(
        current,
        options.persistence,
        options.connectionState,
        result.message,
        result.retryable,
      ),
      outcome: {
        outcome: 'unavailable',
        message: result.message,
        retryable: result.retryable,
      },
    }
  }
  return undefined
}
