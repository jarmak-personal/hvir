import type {
  HarnessProfile,
  HarnessProfileProbe,
  HarnessProviderDescriptor,
  SessionsLivePtyQualifier,
  SessionsProjectionRow,
  SessionsProjectionSnapshot,
  SessionsProjectHandle,
  SessionsTerminalHandle,
  SessionsWorkspaceQualifier,
  SessionsWorkspaceRuntimeId,
  TerminalMovePlan,
} from '../../../shared'

export interface SessionsLaunchChoices {
  readonly profiles: readonly HarnessProfile[]
  readonly providers: readonly HarnessProviderDescriptor[]
  readonly probes: readonly HarnessProfileProbe[]
  refresh(signal: AbortSignal): Promise<SessionsLaunchChoices>
  start(profile: HarnessProfile, signal: AbortSignal): Promise<SessionsTerminalHandle>
}

export interface SessionsMoveChoice {
  readonly id: string
  readonly name: string
}

export type SessionsTerminationResolutionAction = 'retry' | 'abandon'

export type SessionsPersistentCommandResult =
  | {
      readonly outcome: 'attached'
      readonly handle: SessionsTerminalHandle
      readonly workspaceQualifier: SessionsWorkspaceQualifier
      readonly workspaceRuntimeId: SessionsWorkspaceRuntimeId
      readonly livePty?: SessionsLivePtyQualifier
      readonly releaseDemand?: () => void
    }
  | { readonly outcome: 'terminated' | 'already-absent' | 'abandoned' }
  | { readonly outcome: 'termination-pending'; readonly message: string }
  | {
      readonly outcome: 'confirmed-loss'
      readonly status: 'confirmed-exited' | 'confirmed-absent'
      readonly exitCode?: number
      readonly signal?: string
    }
  | {
      readonly outcome: 'unavailable'
      readonly message: string
      readonly retryable?: boolean
    }

/** Explicit commands are separate from the immutable observation projection. */
export interface SessionsCommandPort {
  launchChoices(
    project: SessionsProjectHandle,
    snapshot: SessionsProjectionSnapshot,
    signal: AbortSignal,
  ): Promise<SessionsLaunchChoices>
  moveChoices(
    row: SessionsProjectionRow,
    snapshot: SessionsProjectionSnapshot,
  ): readonly SessionsMoveChoice[]
  planMove(
    row: SessionsProjectionRow,
    snapshot: SessionsProjectionSnapshot,
    targetId: string,
    signal: AbortSignal,
  ): Promise<TerminalMovePlan>
  move(
    row: SessionsProjectionRow,
    plan: TerminalMovePlan,
    signal: AbortSignal,
  ): Promise<void>
  reconnectPersistent?(
    row: SessionsProjectionRow,
    snapshot: SessionsProjectionSnapshot,
    signal: AbortSignal,
  ): Promise<SessionsPersistentCommandResult>
  interactPersistent?(
    row: SessionsProjectionRow,
    snapshot: SessionsProjectionSnapshot,
    signal: AbortSignal,
  ): Promise<SessionsPersistentCommandResult>
  resolvePersistentTermination?(
    row: SessionsProjectionRow,
    snapshot: SessionsProjectionSnapshot,
    action: SessionsTerminationResolutionAction,
    signal: AbortSignal,
  ): Promise<SessionsPersistentCommandResult>
}
