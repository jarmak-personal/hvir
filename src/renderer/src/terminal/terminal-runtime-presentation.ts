import type {
  HostConnectionState,
  StartPtyResponse,
  TerminalPersistenceState,
  TerminalPersistenceSummary,
} from '../../../shared'
import {
  isAttachablePersistentSshState,
  isConfirmedPersistentLossState,
  persistentSshStatusLabel,
} from './persistent-ssh-policy'

export type TerminalRecoveryFailure = {
  readonly kind: 'resume-unavailable'
  readonly reason: 'artifact-missing'
}

export interface TerminalRuntimeSnapshot {
  readonly title: string
  readonly status: string
  readonly exited: boolean
  readonly detached?: boolean
  readonly attaching?: boolean
  readonly persistenceState?: TerminalPersistenceState
  readonly historyTruncated?: boolean
  readonly unavailableRetryable?: boolean
  readonly recoveryFailure?: TerminalRecoveryFailure
}

export type TerminalReattachOutcome =
  | { readonly outcome: 'attached'; readonly instanceId: string }
  | {
      readonly outcome: 'confirmed-loss'
      readonly status: 'confirmed-exited' | 'confirmed-absent'
      readonly exitCode?: number
      readonly signal?: string
    }
  | {
      readonly outcome: 'unavailable'
      readonly message: string
      readonly retryable: boolean
    }

export function terminalRecoveryFailureEquals(
  left: TerminalRecoveryFailure | undefined,
  right: TerminalRecoveryFailure | undefined,
): boolean {
  return left?.kind === right?.kind && left?.reason === right?.reason
}

export function terminalRuntimeSnapshotEquals(
  left: TerminalRuntimeSnapshot,
  right: TerminalRuntimeSnapshot,
): boolean {
  return (
    left.title === right.title &&
    left.status === right.status &&
    left.exited === right.exited &&
    left.detached === right.detached &&
    left.attaching === right.attaching &&
    left.persistenceState === right.persistenceState &&
    left.historyTruncated === right.historyTruncated &&
    left.unavailableRetryable === right.unavailableRetryable &&
    terminalRecoveryFailureEquals(left.recoveryFailure, right.recoveryFailure)
  )
}

export function initialTerminalRuntimeSnapshot(
  fallbackTitle: string,
  connectionState: HostConnectionState,
  persistence?: TerminalPersistenceSummary,
): TerminalRuntimeSnapshot {
  if (!persistence) {
    return { title: fallbackTitle, status: 'Starting…', exited: false }
  }
  return {
    title: fallbackTitle,
    status: persistentSshStatusLabel(persistence, {
      attached: false,
      attaching: false,
      connectionState,
    }),
    exited: isConfirmedPersistentLossState(persistence.state),
    detached: isAttachablePersistentSshState(persistence.state),
    attaching: false,
    persistenceState: persistence.state,
  }
}

export function persistentSshDetachedSnapshot(
  current: TerminalRuntimeSnapshot,
  persistence: TerminalPersistenceSummary,
  connectionState: HostConnectionState,
  unavailableMessage?: string,
  retryable = true,
): TerminalRuntimeSnapshot {
  return {
    ...current,
    status: persistentSshStatusLabel(persistence, {
      attached: false,
      attaching: false,
      connectionState,
      unavailableMessage,
    }),
    exited: false,
    detached: true,
    attaching: false,
    persistenceState: persistence.state,
    unavailableRetryable: retryable,
    recoveryFailure: undefined,
  }
}

export function persistentSshLossSnapshot(
  current: TerminalRuntimeSnapshot,
  persistence: TerminalPersistenceSummary,
  connectionState: HostConnectionState,
): TerminalRuntimeSnapshot {
  return {
    ...current,
    status: persistentSshStatusLabel(persistence, {
      attached: false,
      attaching: false,
      connectionState,
    }),
    exited: true,
    detached: false,
    attaching: false,
    persistenceState: persistence.state,
    unavailableRetryable: undefined,
    recoveryFailure: undefined,
  }
}

export function terminalStartFailureSnapshot(
  current: TerminalRuntimeSnapshot,
  status: string,
  recoveryFailure?: TerminalRecoveryFailure,
): TerminalRuntimeSnapshot {
  return {
    ...current,
    status,
    exited: true,
    ...(current.attaching !== undefined ? { attaching: false } : {}),
    recoveryFailure,
  }
}

export function startedTerminalRuntimeSnapshot(
  current: TerminalRuntimeSnapshot,
  status: string,
  persistenceState?: TerminalPersistenceState,
  historyTruncated?: boolean,
): TerminalRuntimeSnapshot {
  const persistent =
    persistenceState !== undefined ||
    current.persistenceState !== undefined ||
    current.detached !== undefined ||
    current.attaching !== undefined
  return {
    ...current,
    status,
    ...(persistent
      ? {
          detached: false,
          attaching: false,
          persistenceState,
          historyTruncated: historyTruncated ? true : undefined,
          unavailableRetryable: undefined,
        }
      : {}),
    recoveryFailure: undefined,
  }
}

export function exitedTerminalRuntimeSnapshot(
  current: TerminalRuntimeSnapshot,
  exitCode: number,
): TerminalRuntimeSnapshot {
  const persistent =
    current.persistenceState !== undefined ||
    current.detached !== undefined ||
    current.attaching !== undefined
  return {
    ...current,
    status: `Exited (${exitCode})`,
    exited: true,
    ...(persistent ? { detached: false, attaching: false } : {}),
    recoveryFailure: undefined,
  }
}

export function resetTerminalRuntimeSnapshot(
  title: string,
  status: string,
): TerminalRuntimeSnapshot {
  return { title, status, exited: false, recoveryFailure: undefined }
}

export function startingTerminalRuntimeSnapshot(
  current: TerminalRuntimeSnapshot,
  persistentReattach: boolean,
): TerminalRuntimeSnapshot {
  return {
    ...current,
    ...(persistentReattach
      ? { status: 'Reattaching…', attaching: true, detached: false }
      : {}),
    exited: false,
    recoveryFailure: undefined,
  }
}

export function pendingForkExitStatus(exitCode: number): string {
  return `The sibling terminal exited before its conversation was identified (${exitCode}).`
}

export function terminalUnavailablePresentation(
  result: Exclude<StartPtyResponse, { outcome: 'started' }>,
): Readonly<{ status: string; recoveryFailure?: TerminalRecoveryFailure }> {
  switch (result.outcome) {
    case 'launch-unavailable':
      return {
        status: 'Launch unavailable · session recovery baseline could not be read',
      }
    case 'resume-unavailable':
      return {
        status: 'Resume unavailable · session data is missing',
        recoveryFailure: { kind: 'resume-unavailable', reason: result.reason },
      }
    case 'fork-unavailable':
      return { status: 'Fork unavailable · source conversation data is missing' }
    case 'persistent-unavailable':
      return { status: result.message }
    case 'persistent-loss':
      return {
        status:
          result.status === 'confirmed-exited'
            ? result.exitCode !== undefined
              ? `Remote process exited (${result.exitCode})`
              : result.signal
                ? `Remote process exited (${result.signal})`
                : 'Remote process exited'
            : 'Remote session ended',
      }
  }
}
