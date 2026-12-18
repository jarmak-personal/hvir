import type {
  ComposerSubmitMode,
  HarnessTelemetry,
  HarnessProfileId,
  HarnessLaunchMode,
  HarnessProviderId,
  HarnessProviderCapabilities,
  HostId,
  HostPath,
  PersistentTerminalDetachedReason,
  PersistentTerminalFailureReason,
  TerminalIdentityStatus,
} from '../../shared'
import type {
  Disposer,
  PersistentTerminalHydration,
  PersistentTerminalRemoteIdentity,
  PersistentTerminalSessionMetadata,
  PersistentTerminalTarget,
  ProjectHost,
  PtyExit,
} from '../project-host/project-host'
import type {
  HarnessArtifactContext,
  HarnessLaunchSpec,
  HarnessProvider,
} from '../harness/harness-provider-contract'

/** Native preparation consumes the supervisor's existing reserved identity. */
export interface PtyTerminalReservation {
  readonly sessionId: string
  readonly instanceId: string
  readonly ownerId: number
  readonly ownerGeneration: number
  readonly workspaceRoot: HostPath
}
/** Two completion phases for one finite source-admitted UTF8 prefix. */
export interface PtyTerminalInputPrefix {
  parsed(this: void, signal: AbortSignal): Promise<void>
  /** Response transport calls have been invoked, not necessarily confirmed. */
  replies(this: void, signal: AbortSignal): Promise<void>
}
export interface PtyTerminalHydrationInput {
  readonly scrollback: string
  readonly title?: string
  readonly historyTruncated: boolean
}
export interface PtyPreparedTerminal {
  readonly columns: number
  readonly rows: number
  connect(
    writer: {
      readonly live: boolean
      writeReply(bytes: Uint8Array): Promise<void>
      /** Captured native input cleanup retains the exact physical write outcome. */
      writeControl(bytes: Uint8Array): Promise<void>
      /** Real parser acknowledgement, before reply/effect housekeeping. */
      parsed(bytes: number): void
      repliesDispatched(bytes: number): void
    },
    options?: { readonly hydrating?: boolean },
  ): void
  hydrate?(input: PtyTerminalHydrationInput): Promise<void>
  output(decoded: string): Promise<void>
  exited(exit: PtyExit): Promise<void>
  failed(error: unknown): void
  dispose(): Promise<void>
}

export interface PtySpawnRequest {
  readonly prepareTerminal?: (
    reservation: PtyTerminalReservation,
    signal: AbortSignal,
  ) => Promise<PtyPreparedTerminal>
  readonly resolveLaunchSpec?: (size: {
    cols: number
    rows: number
  }) => Promise<HarnessLaunchSpec>
  readonly signal?: AbortSignal
  /** Async final inspection, followed by the supervisor's cancellation fence. */
  readonly beforeDispatch?: () => void | Promise<void>
  /** Synchronous irreversible boundary immediately before ProjectHost.spawnPty. */
  readonly onDispatch?: () => void
  readonly host: ProjectHost
  readonly provider: HarnessProvider
  /** Precomposed profile launch; tests/legacy callers may omit it. */
  readonly launchSpec?: HarnessLaunchSpec
  readonly unsetEnvironment?: readonly string[]
  readonly artifact?: HarnessArtifactContext
  readonly effectiveCapabilities?: HarnessProviderCapabilities
  /** Exact active profile contract for provider-owned delivery capabilities. */
  readonly profileId?: HarnessProfileId
  readonly launchRevision?: number
  readonly providerContractVersion?: number
  readonly composerSubmitMode?: ComposerSubmitMode
  readonly cwd: HostPath
  /** Mutable presentation/authority owner; launch cwd remains immutable. */
  readonly workspaceRoot?: HostPath
  /** Electron webContents id that owns and may control this PTY. */
  readonly ownerId: number
  /** Main-owned document generation for the renderer attachment. */
  readonly ownerGeneration?: number
  /** hvir's PTY registry id; generated if omitted. */
  readonly sessionId?: string
  /** Exact harness-owned session id, when distinct from the PTY id. */
  readonly harnessSessionId?: string
  /** Resume `harnessSessionId` via the provider rather than launching fresh. */
  readonly resume?: boolean
  /** Provider-neutral launch path. Omitted only by legacy fresh/resume callers. */
  readonly launchMode?: HarnessLaunchMode
  /** Exact provider-owned identity from which a fork is derived. */
  readonly parentHarnessSessionId?: string
  /** Only explicit bulk recovery enters the bounded per-host admission queue. */
  readonly admission?: 'interactive' | 'bulk'
  readonly cols?: number
  readonly rows?: number
  /** Re-probe once when the login-interactive shell reports a missing executable. */
  readonly onClassifiedLaunchFailure?: () => void
  /** Persistent SSH pre-dispatch reservation and identity callbacks (ADR-097). */
  readonly persistent?: PtyPersistentSpawnCallbacks
}

export interface PtyPersistentSpawnCallbacks {
  readonly ownerLineage: string
  readonly launchOperationId: string
  readonly incarnation: string
  /** Persist durable 'launching' intent before irreversible remote create(). */
  readonly reserveBeforeDispatch: () => Promise<void>
  /** Roll back unstarted 'launching' reservation if cancelled or refused before create. */
  readonly cancelBeforeCreate?: () => Promise<void>
  /** Bind confirmed remote tmux identity after create() returns created/already-exists. */
  readonly confirmCreated: (
    identity: PersistentTerminalRemoteIdentity,
  ) => Promise<{ readonly terminationPending: boolean }>
  /** Durably transition and publish authoritative exit/absence observed during initial attach. */
  readonly confirmLostDuringAttach?: (
    outcome:
      | {
          readonly status: 'confirmed-exited'
          readonly exitCode?: number
          readonly signal?: string
        }
      | { readonly status: 'confirmed-absent' },
  ) => Promise<void>
}

export interface PtyPersistentAttachRequest {
  readonly host: ProjectHost
  readonly target: PersistentTerminalTarget
  readonly provider: HarnessProvider
  readonly effectiveCapabilities?: HarnessProviderCapabilities
  readonly artifact?: HarnessArtifactContext
  readonly profileId?: HarnessProfileId
  readonly launchRevision?: number
  readonly providerContractVersion?: number
  readonly composerSubmitMode?: ComposerSubmitMode
  readonly cwd: HostPath
  readonly workspaceRoot: HostPath
  readonly ownerId: number
  readonly ownerGeneration?: number
  readonly harnessSessionId?: string
  readonly cols?: number
  readonly rows?: number
  readonly signal?: AbortSignal
  readonly prepareTerminal?: (
    reservation: PtyTerminalReservation,
    signal: AbortSignal,
  ) => Promise<PtyPreparedTerminal>
}

export type PtyPersistentAttachOutcome =
  | {
      readonly status: 'attached'
      readonly info: ManagedPty
      readonly hydration: PersistentTerminalHydration
      readonly metadata: PersistentTerminalSessionMetadata
    }
  | {
      readonly status: 'exited'
      readonly exitCode?: number
      readonly signal?: string
    }
  | { readonly status: 'absent' }
  | {
      readonly status: 'unavailable'
      readonly reason: PersistentTerminalFailureReason
      readonly message: string
      readonly retryable: boolean
      readonly detectedVersion?: string
    }

export interface PtyPersistentLifecycleNotification {
  readonly kind: 'attached' | 'detached' | 'confirmed-exited' | 'confirmed-absent'
  readonly info: ManagedPty
  readonly target: PersistentTerminalTarget
  readonly reason?: PersistentTerminalDetachedReason
  readonly exitCode?: number
  readonly signal?: string
}

export class PtyPersistentUnavailableError extends Error {
  constructor(
    readonly reason: PersistentTerminalFailureReason,
    message: string,
    readonly retryable: boolean,
    readonly detectedVersion?: string,
  ) {
    super(message)
    this.name = 'PtyPersistentUnavailableError'
  }
}

export class PtyPersistentLossError extends Error {
  constructor(
    readonly status: 'confirmed-exited' | 'confirmed-absent',
    message: string,
    readonly exitCode?: number,
    readonly signal?: string,
  ) {
    super(message)
    this.name = 'PtyPersistentLossError'
  }
}

/** Immutable, serializable description of a managed PTY session. */
export interface ManagedPty {
  /** Unique to this live spawn even when a persisted terminal id is reused. */
  readonly instanceId: string
  readonly id: string
  readonly ownerId: number
  readonly ownerGeneration: number
  readonly hostId: HostId
  readonly cwd: HostPath
  readonly workspaceRoot: HostPath
  readonly providerId: HarnessProviderId
  readonly capabilities: HarnessProviderCapabilities
  readonly profileId?: HarnessProfileId
  readonly launchRevision?: number
  readonly providerContractVersion?: number
  readonly composerSubmitMode?: ComposerSubmitMode
  readonly pid: number
  readonly startedAt: number
  readonly resumed: boolean
  readonly harnessSessionId?: string
  readonly identityStatus: HarnessSessionIdentityStatus
  /** Sticky once provider-owned observation contradicts the registered identity. */
  readonly identityDiverged?: true
  /** Present only for persistent SSH tmux-backed attachments (ADR-097). */
  readonly persistent?: true
  readonly ownerLineage?: string
  readonly remoteIncarnation?: string
  readonly attachmentGeneration?: number
  readonly connectionGeneration?: string
}

export interface ObservedManagedPty {
  readonly info: ManagedPty
  readonly telemetry?: HarnessTelemetry
}

export interface PtyObservationSource {
  observationSnapshot(): readonly ObservedManagedPty[]
  observe(listener: () => void): Disposer
}

export type HarnessSessionIdentityStatus = TerminalIdentityStatus

export interface PtyStreamHandlers {
  onData?: (data: string) => void
  onExit?: (exit: PtyExit) => void
  onDetached?: (reason: PersistentTerminalDetachedReason) => void
  onTelemetry?: (telemetry: HarnessTelemetry | undefined) => void
}

export type PtySupervisorDiagnostic =
  | {
      readonly kind: 'pty-spawned' | 'pty-spawn-failed'
      readonly hostKind: 'local' | 'ssh'
      readonly launchMode: HarnessLaunchMode
    }
  | {
      readonly kind: 'pty-exited'
      readonly hostKind: 'local' | 'ssh'
      readonly launchMode: HarnessLaunchMode
      readonly exitKind: 'clean' | 'error' | 'signal'
      readonly lifetime: 'under-30s' | 'under-5m' | '5m-or-more'
    }

export interface PtySupervisorOptions {
  readonly onDiagnostic?: (event: PtySupervisorDiagnostic) => void
  readonly bulkStartConcurrencyPerHost?: number
  readonly registerSessionIdentity?: (
    terminalId: string,
    harnessSessionId: string,
  ) => Promise<boolean>
  readonly cancelSessionIdentityRegistration?: (terminalId: string) => void
  readonly onPersistentLifecycle?: (event: PtyPersistentLifecycleNotification) => void
}

export type PtyAgentTarget = Pick<
  ManagedPty,
  'instanceId' | 'ownerId' | 'ownerGeneration' | 'workspaceRoot'
> & {
  readonly sessionId?: string
  readonly persistent?: true
  readonly ownerLineage?: string
  readonly remoteIncarnation?: string
}

export type PtyStartUnavailableReason = 'identity-baseline-unavailable'

export class PtyStartUnavailableError extends Error {
  readonly retryable = true

  constructor(
    readonly reason: PtyStartUnavailableReason,
    cause?: unknown,
  ) {
    super('Harness launch identity baseline is unavailable', { cause })
  }
}

export interface PtyAgentEnvironment {
  readonly env: Readonly<Record<string, string>>
  readonly pathPrefix?: HostPath
}
export type PtyAgentEnvironmentProvider = (
  target: PtyAgentTarget,
  signal: AbortSignal,
) => PtyAgentEnvironment | undefined | Promise<PtyAgentEnvironment | undefined>

/** Narrow leaf port for registering agent terminal environment providers without importing PtySupervisor. */
export interface PtyAgentEnvironmentRegistrar {
  agentEnvironment(provider: PtyAgentEnvironmentProvider): () => void
}
