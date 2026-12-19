import { invoke, payload, type IpcFeatureContract } from '../ipc-contract'
import { type ComposerSubmitMode } from '../composer-submit'
import { type HostPath } from '../host-path'
import { type HarnessTelemetry } from '../harness-telemetry'
import { type HarnessProviderId } from '../harness-provider'
import { type HarnessProfileId } from '../harness-profile'
import { type ProjectState } from '../workspace-types'
import { type OperationResult } from '../operation-result'
import type { TerminalName } from '../terminal-title'
import type { TerminalAttentionState } from '../terminal-attention'
import type {
  NativeTerminalPresentationAcknowledgement,
  NativeTerminalViewGrant,
  NativeTerminalPixelFrame,
  NativeTerminalPresentationStatus,
} from '../native-terminal-presentation'

export type TerminalClipboardImagePasteResult =
  | 'inserted'
  | 'no-image'
  | 'busy'
  | 'image-too-large'
  | 'target-changed'
  | 'transfer-failed'

export interface TerminalCommandRequest {
  readonly ticket: string
  readonly terminalId: string
  readonly workspaceId: string
  readonly root: HostPath
}

export interface StartPtyRequest {
  /** Main-issued one-use command admission; transient and absent during recovery. */
  readonly commandTicket?: string
  readonly commandWorkspaceId?: string
  readonly sessionId: string
  /**
   * Retained recovery record retired only after this fresh session starts and
   * its replacement record is durably committed.
   */
  readonly replacesSessionId?: string
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
  /** Mutable terminal ownership, distinct from its immutable provider launch context. */
  readonly workspaceRoot: HostPath
  readonly cwd: HostPath
  readonly cols: number
  readonly rows: number
  readonly nativeViewport?: {
    readonly width: number
    readonly height: number
    readonly backingScale: number
    readonly appearance?: import('../native-terminal-appearance').NativeTerminalAppearance
  }
  readonly title: string
  readonly position: number
  readonly active: boolean
  readonly composerSubmitMode: ComposerSubmitMode
  /** Explicit bulk recovery is admitted through the bounded per-host start queue. */
  readonly admission?: 'interactive' | 'bulk'
  /** Omitted by legacy fresh/resume callers; new provider-derived starts name the mode. */
  readonly launchMode?: import('../harness-profile').HarnessLaunchMode
  readonly resume?: boolean
  readonly harnessSessionId?: string
  /** Exact registered source terminal and provider-owned parent identity for a fork. */
  readonly forkSourceSessionId?: string
  readonly parentHarnessSessionId?: string
}

export type TerminalPersistenceState =
  | 'launching'
  | 'live'
  | 'unknown'
  | 'confirmed-exited'
  | 'confirmed-absent'
  | 'termination-pending'

/** Bounded, provider-neutral persistence facts. Never carries raw tmux handles or tokens. */
export interface TerminalPersistenceSummary {
  readonly state: TerminalPersistenceState
  readonly exitCode?: number
  readonly signal?: string
}

export type PersistentTerminalFailureReason =
  | 'tmux-missing'
  | 'tmux-unsupported-version'
  | 'terminfo-unavailable'
  | 'namespace-unsafe'
  | 'server-incompatible'
  | 'transport-unavailable'
  | 'capacity-full'
  | 'launch-uncertain'
  | 'termination-pending'
  | 'incarnation-mismatch'
  | 'persistence-failed'

export type StartPtyResponse =
  | {
      readonly outcome: 'started'
      readonly id: string
      /** Exact live spawn identity, distinct from the retained terminal id. */
      readonly instanceId: string
      readonly pid: number
      readonly resumed: boolean
      readonly reattached: boolean
      readonly harnessSessionId?: string
      readonly identityStatus: TerminalIdentityStatus
      readonly identityDiverged?: true
      readonly capabilities: import('../harness-provider').HarnessProviderCapabilities
      readonly persistence?: TerminalPersistenceSummary
      /** Discloses bounded scrollback truncation during persistent SSH hydration (ADR-098). */
      readonly historyTruncated?: true
      /** Discloses unavailable pre-attach scrollback capture without implying process exit. */
      readonly hydrationUnavailable?: true
    }
  | {
      readonly outcome: 'resume-unavailable'
      readonly reason: 'artifact-missing'
    }
  | {
      readonly outcome: 'fork-unavailable'
      readonly reason: 'parent-artifact-missing'
    }
  | {
      readonly outcome: 'launch-unavailable'
      readonly reason: 'identity-baseline-unavailable'
      readonly retryable: true
    }
  | {
      readonly outcome: 'persistent-unavailable'
      readonly reason: PersistentTerminalFailureReason
      readonly message: string
      readonly retryable: boolean
      readonly detectedVersion?: string
    }
  | {
      readonly outcome: 'persistent-loss'
      readonly status: 'confirmed-exited' | 'confirmed-absent'
      readonly exitCode?: number
      readonly signal?: string
    }

export type TerminalIdentityStatus =
  'none' | 'discovering' | 'identified' | 'ambiguous' | 'unavailable'

export interface TerminalRecoverySession extends TerminalName {
  readonly id: string
  readonly providerId: HarnessProviderId
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
  readonly recoverySkipCount: 0 | 1
  readonly artifactIdentity?: string
  readonly harnessSessionId?: string
  readonly hostId: string
  readonly cwd: HostPath
  readonly title: string
  readonly position: number
  readonly active: boolean
  readonly attention?: TerminalAttentionState
  readonly persistence?: TerminalPersistenceSummary
  readonly updatedAt: number
}

export interface TerminalLayoutEntry {
  readonly id: string
  readonly title: string
  readonly position: number
  readonly active: boolean
  readonly attention?: TerminalAttentionState
}

export interface TerminalRecoveryRequest {
  readonly root: HostPath
}

export interface RecordTerminalRecoveryDecisionRequest {
  readonly root: HostPath
  readonly restoredIds: readonly string[]
  readonly skippedIds: readonly string[]
}

export interface TerminalLayoutRequest {
  readonly root: HostPath
  readonly sessions: readonly TerminalLayoutEntry[]
}

export interface ForgetTerminalRequest {
  readonly root: HostPath
  readonly id: string
}

export interface PlanTerminalMoveRequest {
  /** Optional exact live process qualifier for commands originating in Sessions. */
  readonly expectedInstanceId?: string
  readonly terminalId: string
  readonly sourceWorkspaceId: string
  readonly targetWorkspaceId: string
}

export interface TerminalMovePlan {
  readonly terminalId: string
  readonly terminalTitle: string
  readonly sourceProjectId: string
  readonly sourceWorkspaceId: string
  readonly sourceWorkspaceName: string
  readonly sourceRoot: HostPath
  readonly targetWorkspaceId: string
  readonly targetWorkspaceName: string
  readonly targetRoot: HostPath
  readonly webPaneIds: readonly string[]
}

export interface MoveTerminalRequest extends PlanTerminalMoveRequest {
  /** Exact route set shown in the confirmation dialog. */
  readonly expectedWebPaneIds: readonly string[]
}

export interface MoveTerminalResponse {
  readonly state: ProjectState
  readonly workspaceRoot: HostPath
}

export interface RebindTerminalProfileRequest {
  readonly root: HostPath
  readonly id: string
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
}

/**
 * Upper UTF-8 byte bound on text a terminal may place on the application host's
 * clipboard. The terminal parser bounds the encoded OSC payload it parses; this is the
 * independent bound main applies to decoded text that crosses IPC.
 */
export const MAX_CLIPBOARD_WRITE_BYTES = 64 * 1024

export interface RenameTerminalRequest {
  readonly id: string
  readonly expectedNameRevision: number
  readonly customName: string
}

export interface TerminalNameChanged extends TerminalName {
  readonly id: string
  readonly root: HostPath
}

export interface ReattachPersistentTerminalRequest {
  readonly id: string
  readonly workspaceRoot: HostPath
  readonly cols: number
  readonly rows: number
  readonly nativeViewport?: StartPtyRequest['nativeViewport']
}

export interface TerminatePersistentTerminalRequest {
  readonly id: string
  readonly workspaceRoot: HostPath
}

export type TerminatePersistentTerminalResponse =
  | { readonly outcome: 'terminated' }
  | { readonly outcome: 'already-absent' }
  | { readonly outcome: 'termination-pending'; readonly message?: string }

export interface AbandonPersistentTerminalRequest {
  readonly id: string
}

export interface UnresolvedPersistentTerminal extends TerminalRecoverySession {
  readonly workspaceRoot: HostPath
  readonly persistence: TerminalPersistenceSummary
}

export type PersistentTerminalDetachedReason =
  'detached' | 'transport-lost' | 'remote-detached'

export interface TerminalPersistenceChanged {
  readonly id: string
  readonly root: HostPath
  readonly persistence?: TerminalPersistenceSummary
}

export const terminalIpc = {
  invoke: {
    'terminal:rename': invoke<
      RenameTerminalRequest,
      OperationResult<TerminalNameChanged>
    >(),
    'terminal:recovery': invoke<
      TerminalRecoveryRequest,
      readonly TerminalRecoverySession[]
    >(),
    'terminal:record-recovery-decision': invoke<
      RecordTerminalRecoveryDecisionRequest,
      void
    >(),
    'terminal:update-layout': invoke<TerminalLayoutRequest, void>(),
    'terminal:forget': invoke<ForgetTerminalRequest, void>(),
    'terminal:plan-move': invoke<
      PlanTerminalMoveRequest,
      OperationResult<TerminalMovePlan>
    >(),
    'terminal:move': invoke<MoveTerminalRequest, OperationResult<MoveTerminalResponse>>(),
    'terminal:rebind-profile': invoke<
      RebindTerminalProfileRequest,
      TerminalRecoverySession
    >(),
    'terminal:reattach-persistent': invoke<
      ReattachPersistentTerminalRequest,
      StartPtyResponse
    >(),
    'terminal:terminate-persistent': invoke<
      TerminatePersistentTerminalRequest,
      TerminatePersistentTerminalResponse
    >(),
    'terminal:abandon-persistent': invoke<AbandonPersistentTerminalRequest, void>(),
    'terminal:unresolved-persistent': invoke<
      Record<string, never>,
      readonly UnresolvedPersistentTerminal[]
    >(),
    'terminal:resolve-file-clipboard': invoke<
      Record<string, never>,
      string | undefined
    >(),
    'terminal:paste-clipboard-image': invoke<
      { readonly id: string; readonly requestId: string },
      TerminalClipboardImagePasteResult
    >(),
    'native-terminal:attach': invoke<
      { id: string },
      {
        viewId: string
        instanceId?: string
        inputUnavailable?: boolean
        title?: { title: string; eventSerial: number }
      }
    >(),
    'native-terminal:metadata': invoke<
      { id: string },
      import('../native-terminal-effects').NativeTerminalMetadata
    >(),
    'native-terminal:appearance': invoke<
      {
        viewId: string
        appearance: import('../native-terminal-appearance').NativeTerminalAppearance
      },
      boolean
    >(),
    'native-terminal:update': invoke<
      {
        viewId: string
        width: number
        height: number
        backingScale: number
        visible: boolean
      },
      void
    >(),
    'native-terminal:demand': invoke<{ viewId: string }, boolean>(),
    'native-terminal:detach': invoke<{ viewId: string }, void>(),
    'native-terminal:key': invoke<
      { viewId: string; key: number; modifiers: number; action: number; text: string },
      void
    >(),
    'native-terminal:input': invoke<
      {
        viewId: string
        input: import('../native-terminal-input').NativeTerminalInputOperation
      },
      import('../native-terminal-input').NativeTerminalInputCompletion
    >(),
    'native-terminal:selection': invoke<
      import('../native-terminal-selection').NativeTerminalSelectionRequest,
      import('../native-terminal-selection').NativeTerminalSelectionResponse
    >(),
    'native-terminal:query': invoke<
      import('../native-terminal-query').NativeTerminalQueryRequest,
      import('../native-terminal-query').NativeTerminalQueryResponse
    >(),
    'native-terminal:selection-read': invoke<
      import('../native-terminal-selection').NativeTerminalSelectionReadRequest,
      import('../native-terminal-selection').NativeTerminalSelectionResponse
    >(),
    'native-terminal:link': invoke<
      import('../native-terminal-link').NativeTerminalLinkIntent,
      import('../native-terminal-link').NativeTerminalLinkCapture
    >(),
    'native-terminal:link-read': invoke<
      import('../native-terminal-selection').NativeTerminalSelectionReadRequest,
      import('../native-terminal-link').NativeTerminalLinkActivation | undefined
    >(),
    'pty:start': invoke<StartPtyRequest, StartPtyResponse>(),
  },
  send: {
    'native-terminal:query-cancel':
      payload<import('../native-terminal-query').NativeTerminalQueryCancellation>(),
    'native-terminal:selection-cancel':
      payload<
        import('../native-terminal-selection').NativeTerminalSelectionCancellation
      >(),
    'native-terminal:presentation-ack':
      payload<NativeTerminalPresentationAcknowledgement>(),
    'pty:kill': payload<{ readonly id: string }>(),
    'terminal:paste-image': payload<{
      readonly id: string
      readonly fallbackData: string
    }>(),
    'terminal:paste-clipboard-image-cancel': payload<{
      readonly requestId: string
    }>(),
    'terminal:clipboard-write': payload<{ readonly text: string }>(),
  },
  event: {
    'native-terminal:query-update':
      payload<import('../native-terminal-query').NativeTerminalQueryUpdate>(),
    'native-terminal:effect':
      payload<import('../native-terminal-effects').NativeTerminalProductEvent>(),
    'native-terminal:presentation-grant': payload<{
      viewId: string
      grant?: NativeTerminalViewGrant
    }>(),
    'native-terminal:presentation-pixels': payload<{
      ticket: string
      frame: NativeTerminalPixelFrame
    }>(),
    'native-terminal:presentation-status': payload<NativeTerminalPresentationStatus>(),
    'terminal:name-changed': payload<TerminalNameChanged>(),
    'terminal:persistence-changed': payload<TerminalPersistenceChanged>(),
    'terminal:command-requested': payload<TerminalCommandRequest>(),
    'terminal:command-revoked': payload<{ readonly ticket: string }>(),
    'pty:data': payload<{ readonly id: string; readonly data: string }>(),
    'pty:detached': payload<{
      readonly id: string
      readonly reason: PersistentTerminalDetachedReason
    }>(),
    'pty:exit': payload<{
      readonly id: string
      readonly exitCode: number
      readonly signal?: number
    }>(),
    'pty:telemetry': payload<{
      readonly id: string
      readonly telemetry: HarnessTelemetry | undefined
    }>(),
    'pty:identity': payload<{
      readonly id: string
      readonly harnessSessionId?: string
      readonly identityStatus: TerminalIdentityStatus
      readonly identityDiverged?: true
    }>(),
  },
} satisfies IpcFeatureContract
