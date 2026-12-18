import {
  LOCAL_HOST_ID,
  type HostConnectionState,
  type HostPath,
  type TerminalPersistenceState,
  type TerminalPersistenceSummary,
} from '../../../shared'

export function isPersistentSshPersistence(
  persistence?: TerminalPersistenceSummary,
): persistence is TerminalPersistenceSummary {
  return persistence !== undefined
}

export function isProtectedPersistentSshState(
  state?: TerminalPersistenceState,
): state is 'launching' | 'live' | 'unknown' | 'termination-pending' {
  return (
    state === 'launching' ||
    state === 'live' ||
    state === 'unknown' ||
    state === 'termination-pending'
  )
}

export function isAttachablePersistentSshState(
  state?: TerminalPersistenceState,
): state is 'launching' | 'live' | 'unknown' {
  return state === 'launching' || state === 'live' || state === 'unknown'
}

export function isConfirmedPersistentLossState(
  state?: TerminalPersistenceState,
): state is 'confirmed-exited' | 'confirmed-absent' {
  return state === 'confirmed-exited' || state === 'confirmed-absent'
}

export function isPersistentSshTarget(
  cwd: HostPath,
  persistence?: TerminalPersistenceSummary,
): boolean {
  return cwd.hostId !== LOCAL_HOST_ID && persistence !== undefined
}

/**
 * Input and mutations requiring a current attachment are admitted only when
 * the session is actively attached and not in a disconnected, attaching,
 * termination-pending, or confirmed-loss state.
 */
export function persistentSshAllowsInput(input: {
  readonly persistence?: TerminalPersistenceSummary
  readonly attached: boolean
  readonly attaching: boolean
  readonly connectionState: HostConnectionState
}): boolean {
  if (!input.persistence) return input.attached && input.connectionState === 'connected'
  return (
    input.attached &&
    !input.attaching &&
    input.connectionState === 'connected' &&
    input.persistence.state === 'live'
  )
}

export function persistentSshStatusLabel(
  persistence: TerminalPersistenceSummary,
  context: {
    readonly attached: boolean
    readonly attaching: boolean
    readonly connectionState: HostConnectionState
    readonly unavailableMessage?: string
  },
): string {
  if (persistence.state === 'termination-pending') {
    return context.connectionState === 'connected'
      ? 'Termination pending · retry to confirm'
      : 'Termination pending · remote state unconfirmed'
  }
  if (persistence.state === 'confirmed-exited') {
    if (persistence.exitCode !== undefined) {
      return `Remote process exited (${persistence.exitCode})`
    }
    if (persistence.signal) {
      return `Remote process exited (${persistence.signal})`
    }
    return 'Remote process exited'
  }
  if (persistence.state === 'confirmed-absent') {
    return 'Remote session ended'
  }
  if (context.attaching) {
    return context.connectionState === 'connected'
      ? 'Reattaching…'
      : 'Connecting host · remote state unknown'
  }
  if (context.attached && context.connectionState === 'connected') {
    return 'Attached'
  }
  if (context.unavailableMessage) return context.unavailableMessage
  if (
    context.connectionState === 'connecting' ||
    context.connectionState === 'reconnecting'
  ) {
    return 'Reconnecting host · remote state unknown'
  }
  if (context.connectionState !== 'connected') {
    return 'Disconnected · remote state unknown'
  }
  if (persistence.state === 'launching') {
    return 'Launch unconfirmed · remote state unknown'
  }
  return 'Detached · remote state unknown'
}

export function persistentSshRailAllowsWorking(input: {
  readonly persistence?: TerminalPersistenceSummary
  readonly connectionState: HostConnectionState
  readonly dormant?: boolean
  readonly attached?: boolean
}): boolean {
  if (!input.persistence) return true
  if (input.dormant || input.connectionState !== 'connected') return false
  if (input.attached === false) return false
  return input.persistence.state === 'live'
}
