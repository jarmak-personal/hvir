/**
 * Narrow SSH-only persistent terminal capability port (ADR-097, ADR-098).
 *
 * Exposed optionally on `ProjectHost` (`undefined` on `LocalHost`, implemented
 * behind `SshHost` by a private collaborator).
 * Imports no concrete host, SSH, provider, supervisor, or renderer owners.
 */

import type { Disposer } from '../../shared/disposer'
import type { HostId, HostPath } from '../../shared/host-path'

export const PERSISTENT_TERMINAL_MIN_TMUX_MAJOR = 3
export const PERSISTENT_TERMINAL_MIN_TMUX_MINOR = 4
export const PERSISTENT_TERMINAL_HISTORY_LIMIT = 5_000
export const PERSISTENT_TERMINAL_CAPTURE_MAX_LINES = 2_000
export const PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES = 1024 * 1024
export const PERSISTENT_TERMINAL_PRE_HYDRATION_MAX_BYTES = 128 * 1024
export const PERSISTENT_TERMINAL_CONTROL_TIMEOUT_MS = 10_000

export type PersistentTerminalUnavailableCode =
  | 'tmux-missing'
  | 'tmux-unsupported-version'
  | 'terminfo-unavailable'
  | 'namespace-unsafe'
  | 'server-incompatible'
  | 'transport-unavailable'

export interface PersistentTerminalHostDiagnostics {
  readonly remoteUid?: number
  readonly lingerEnabled?: boolean
  readonly killUserProcesses?: boolean
}

export type PersistentTerminalProbeResult =
  | {
      readonly available: true
      readonly tmuxVersion: string
      readonly defaultTerminal: 'tmux-256color' | 'xterm-256color'
      readonly diagnostics?: PersistentTerminalHostDiagnostics
    }
  | {
      readonly available: false
      readonly code: PersistentTerminalUnavailableCode
      readonly message: string
      readonly detectedVersion?: string
      readonly diagnostics?: PersistentTerminalHostDiagnostics
    }

export interface PersistentTerminalCreateSpec {
  readonly hostId: HostId
  readonly ownerLineage: string
  readonly terminalId: string
  readonly launchOperationId: string
  readonly incarnation: string
  readonly file: string
  readonly args?: readonly string[]
  readonly cwd: HostPath
  readonly env?: Readonly<Record<string, string>>
  readonly unsetEnv?: readonly string[]
  /** Trusted, same-host command directory prepended before command startup (ADR-099). */
  readonly pathPrefix?: HostPath
  readonly cols?: number
  readonly rows?: number
  /** Invoked immediately before remote create dispatch; never called on pre-dispatch abort or unavailability. */
  readonly onDispatched?: () => void
}

export interface PersistentTerminalRemoteIdentity {
  readonly hostId: HostId
  readonly ownerLineage: string
  readonly terminalId: string
  readonly launchOperationId: string
  readonly incarnation: string
  readonly serverPid: number
  readonly serverStartTime: number
  readonly sessionId: string
  readonly paneId: string
  readonly panePid: number
}

export type PersistentTerminalCreateResult =
  | {
      readonly status: 'created' | 'already-exists'
      readonly identity: PersistentTerminalRemoteIdentity
    }
  | {
      readonly status: 'unavailable'
      readonly code: PersistentTerminalUnavailableCode
      readonly message: string
      readonly detectedVersion?: string
    }
  | {
      readonly status: 'conflict'
      readonly message: string
    }
  | {
      readonly status: 'uncertain'
      readonly message: string
    }

export interface PersistentTerminalLaunchOpQuery {
  readonly hostId: HostId
  readonly ownerLineage: string
  readonly launchOperationId: string
}

export interface PersistentTerminalSessionMetadata {
  readonly title: string
  readonly alternateScreen: boolean
  readonly historySize: number
  readonly historyLimit: number
  readonly cols: number
  readonly rows: number
  readonly paneDead: boolean
  readonly exitCode?: number
  readonly signal?: string
}

export type PersistentTerminalLaunchOpResult =
  | {
      readonly status: 'found'
      readonly identity: PersistentTerminalRemoteIdentity
      readonly metadata: PersistentTerminalSessionMetadata
    }
  | { readonly status: 'absent' }
  | { readonly status: 'ambiguous'; readonly message: string }
  | { readonly status: 'unreachable'; readonly message: string }

export interface PersistentTerminalTarget {
  readonly hostId: HostId
  readonly ownerLineage: string
  readonly terminalId: string
  readonly incarnation: string
  readonly serverPid: number
  readonly serverStartTime: number
  readonly sessionId: string
  readonly paneId: string
}

export type PersistentTerminalQueryResult =
  | {
      readonly status: 'live'
      readonly metadata: PersistentTerminalSessionMetadata
    }
  | {
      readonly status: 'exited'
      readonly metadata: PersistentTerminalSessionMetadata
      readonly exitCode: number | undefined
      readonly signal: string | undefined
    }
  | { readonly status: 'absent' }
  | { readonly status: 'mismatch'; readonly message: string }
  | { readonly status: 'unreachable'; readonly message: string }

export interface PersistentTerminalAttachOptions {
  readonly cols?: number
  readonly rows?: number
  /** Invoked immediately before remote create dispatch; never called on pre-dispatch abort or unavailability. */
  readonly onDispatched?: () => void
}

export interface PersistentTerminalHydration {
  readonly available: boolean
  readonly scrollback: string
  readonly historyTruncated: boolean
  readonly reason?: string
}

export interface PersistentTerminalAttachmentPty {
  readonly pid: number
  readonly inputClosed?: boolean
  onData(cb: (data: string) => void): Disposer
  write(data: string | Uint8Array): void
  writeConfirmed(data: string | Uint8Array): Promise<void>
  pause(): void
  resume(): void
  resize(cols: number, rows: number): void
}

export type PersistentTerminalDetachReason =
  'detached' | 'transport-lost' | 'remote-detached' | 'session-ended'

export interface PersistentTerminalDetachedEvent {
  readonly attachmentId: string
  readonly reason: PersistentTerminalDetachReason
}

export interface PersistentTerminalRemoteExitEvent {
  readonly attachmentId: string
  readonly exitCode: number | undefined
  readonly signal: string | undefined
}

export interface PersistentTerminalAttachment {
  readonly attachmentId: string
  readonly target: PersistentTerminalTarget
  readonly hydration: PersistentTerminalHydration
  readonly metadata: PersistentTerminalSessionMetadata
  readonly pty: PersistentTerminalAttachmentPty
  /** Close only this SSH attachment channel; the remote tmux session keeps running. */
  detach(): void
  onDetached(cb: (event: PersistentTerminalDetachedEvent) => void): Disposer
  onRemoteExit(cb: (event: PersistentTerminalRemoteExitEvent) => void): Disposer
}

export type PersistentTerminalAttachResult =
  | {
      readonly status: 'attached'
      readonly attachment: PersistentTerminalAttachment
    }
  | {
      readonly status: 'exited'
      readonly metadata: PersistentTerminalSessionMetadata
      readonly exitCode: number | undefined
      readonly signal: string | undefined
    }
  | { readonly status: 'absent' }
  | { readonly status: 'mismatch'; readonly message: string }
  | {
      readonly status: 'unavailable'
      readonly code: PersistentTerminalUnavailableCode
      readonly message: string
      readonly detectedVersion?: string
    }
  | { readonly status: 'unreachable'; readonly message: string }

export type PersistentTerminalTerminateResult =
  | { readonly status: 'terminated' }
  | { readonly status: 'already-absent' }
  | { readonly status: 'mismatch'; readonly message: string }
  | { readonly status: 'uncertain'; readonly message: string }

/**
 * Authoritative persistent SSH terminal operations behind `ProjectHost`.
 *
 * DO NOT ACCESS OUTSIDE `src/main/pty/pty-supervisor.ts` (enforced by lint).
 */
export interface PersistentTerminalPort {
  probe(signal?: AbortSignal): Promise<PersistentTerminalProbeResult>
  create(
    spec: PersistentTerminalCreateSpec,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalCreateResult>
  queryByLaunchOp(
    query: PersistentTerminalLaunchOpQuery,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalLaunchOpResult>
  queryExact(
    target: PersistentTerminalTarget,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalQueryResult>
  attach(
    target: PersistentTerminalTarget,
    opts?: PersistentTerminalAttachOptions,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalAttachResult>
  terminateExact(
    target: PersistentTerminalTarget,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalTerminateResult>
}
