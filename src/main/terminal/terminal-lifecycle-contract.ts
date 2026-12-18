/**
 * Leaf terminal-lifecycle subscriber contract (ADR-097, ADR-098, ADR-099).
 *
 * Carries only host-qualified terminal/remote-incarnation identity, relevant
 * connection/attachment generations, and authoritative lifecycle transitions.
 * Conveys no bridge grants, credentials, raw tmux handles, provider launch
 * policy, or session mutation authority.
 *
 * Imports no concrete publisher, supervisor, registry, host, provider, or
 * agent-access owner.
 */

import type { Disposer } from '../../shared/disposer'
import type { HostId, HostPath } from '../../shared/host-path'

export type TerminalLifecyclePhase =
  | 'attached'
  | 'detached'
  | 'confirmed-exited'
  | 'confirmed-absent'
  | 'terminated'
  | 'termination-pending'
  | 'workspace-removed'
  | 'host-removed'

export interface TerminalLifecycleIdentity {
  readonly hostId: HostId
  readonly terminalId: string
  readonly ownerLineage: string
  /** Opaque hvir incarnation token; never a raw tmux socket or target handle. */
  readonly remoteIncarnation: string
  readonly workspaceRoot: HostPath
  readonly connectionGeneration?: string
  readonly attachmentGeneration?: number
}

export interface TerminalLifecycleEvent extends TerminalLifecycleIdentity {
  readonly phase: TerminalLifecyclePhase
  readonly occurredAt: number
  readonly exitCode?: number
  readonly signal?: string
}

export interface TerminalLifecycleSnapshot {
  readonly revision: number
  readonly sessions: readonly TerminalLifecycleEvent[]
}

export type TerminalLifecycleSubscriber = (event: TerminalLifecycleEvent) => void

export interface TerminalLifecycleSource {
  snapshot(): TerminalLifecycleSnapshot
  subscribe(subscriber: TerminalLifecycleSubscriber): Disposer
}
