/**
 * Persistent SSH agent-bridge demand, incarnation fence, published pointer
 * receipts, and pending offline lease releases (ADR-099).
 *
 * Consumes only the leaf `TerminalLifecycleEvent` contract. Never imports
 * concrete terminal publishers, supervisors, registries, or SSH hosts.
 */

import type {
  TerminalLifecycleEvent,
  TerminalLifecyclePhase,
} from '../terminal/terminal-lifecycle-contract'
import type {
  PublishedDiscoveryPointer,
  RemoteSessionLeaseIdentity,
} from './remote-agent-discovery'

export interface ActivePersistentSession extends RemoteSessionLeaseIdentity {
  readonly hostId: string
  readonly attachmentGeneration: number
  readonly connectionGeneration?: string
}

export type LifecycleTransitionAction =
  | { readonly kind: 'ignore' }
  | {
      readonly kind: 'attached'
      readonly session: ActivePersistentSession
    }
  | {
      readonly kind: 'demand-withdrawn'
      readonly hostId: string
      readonly terminalId: string
      readonly remoteIncarnation: string
      readonly pointer?: PublishedDiscoveryPointer
      readonly hostDemandEmpty: boolean
    }
  | {
      readonly kind: 'session-ended'
      readonly hostId: string
      readonly session: RemoteSessionLeaseIdentity
      readonly hostRemoved: boolean
      readonly pointer?: PublishedDiscoveryPointer
      readonly hostDemandEmpty: boolean
    }

const TERMINAL_PHASES: ReadonlySet<TerminalLifecyclePhase> = new Set([
  'confirmed-exited',
  'confirmed-absent',
  'terminated',
  'host-removed',
])

const MAX_SETTLED_INCARNATIONS = 1_000
const MAX_PENDING_LEASE_RELEASES_PER_HOST = 256

interface IncarnationFence {
  readonly highestAttachmentGeneration: number
  readonly terminationPending: boolean
}

export class RemoteSessionDemand {
  private readonly attachedByHost = new Map<
    string,
    Map<string, ActivePersistentSession>
  >()
  private readonly launchesByHost = new Map<string, Set<string>>()
  private readonly fences = new Map<string, IncarnationFence>()
  private readonly settled = new Set<string>()
  private readonly pointers = new Map<string, PublishedDiscoveryPointer>()
  private readonly pendingReleases = new Map<
    string,
    Map<string, RemoteSessionLeaseIdentity>
  >()

  beginLaunch(hostId: string, token: string): void {
    let set = this.launchesByHost.get(hostId)
    if (!set) {
      set = new Set()
      this.launchesByHost.set(hostId, set)
    }
    set.add(token)
  }

  endLaunch(hostId: string, token: string): boolean {
    const set = this.launchesByHost.get(hostId)
    if (set) {
      set.delete(token)
      if (!set.size) this.launchesByHost.delete(hostId)
    }
    return !this.hasDemand(hostId)
  }

  hasDemand(hostId: string): boolean {
    return (
      (this.attachedByHost.get(hostId)?.size ?? 0) > 0 ||
      (this.launchesByHost.get(hostId)?.size ?? 0) > 0
    )
  }

  attachedForHost(hostId: string): readonly ActivePersistentSession[] {
    return [...(this.attachedByHost.get(hostId)?.values() ?? [])]
  }

  hostsWithAttachedDemand(): readonly string[] {
    return [...this.attachedByHost.entries()]
      .filter(([, map]) => map.size > 0)
      .map(([hostId]) => hostId)
  }

  isSessionAttached(
    hostId: string,
    terminalId: string,
    remoteIncarnation: string,
  ): boolean {
    const current = this.attachedByHost.get(hostId)?.get(terminalId)
    return current?.remoteIncarnation === remoteIncarnation
  }

  isSettled(terminalId: string, remoteIncarnation: string): boolean {
    return this.settled.has(incarnationKey(terminalId, remoteIncarnation))
  }

  recordPointer(
    hostId: string,
    terminalId: string,
    pointer: PublishedDiscoveryPointer,
  ): void {
    this.pointers.set(pointerKey(hostId, terminalId), pointer)
  }

  takeHostPointers(hostId: string): PublishedDiscoveryPointer[] {
    const prefix = `${hostId}\0`
    const taken: PublishedDiscoveryPointer[] = []
    for (const [key, pointer] of [...this.pointers.entries()]) {
      if (!key.startsWith(prefix)) continue
      this.pointers.delete(key)
      taken.push(pointer)
    }
    return taken
  }

  private takeMatchingPointer(
    hostId: string,
    terminalId: string,
    remoteIncarnation: string,
  ): PublishedDiscoveryPointer | undefined {
    const key = pointerKey(hostId, terminalId)
    const existing = this.pointers.get(key)
    if (!existing || existing.remoteIncarnation !== remoteIncarnation) return undefined
    this.pointers.delete(key)
    return existing
  }

  enqueueLeaseRelease(hostId: string, session: RemoteSessionLeaseIdentity): void {
    let queue = this.pendingReleases.get(hostId)
    if (!queue) {
      queue = new Map()
      this.pendingReleases.set(hostId, queue)
    }
    const key = `${session.ownerLineage}\0${session.terminalId}\0${session.remoteIncarnation}`
    queue.set(key, session)
    if (queue.size > MAX_PENDING_LEASE_RELEASES_PER_HOST) {
      const oldest = queue.keys().next().value
      if (oldest !== undefined) queue.delete(oldest)
    }
  }

  takePendingLeaseReleases(hostId: string): RemoteSessionLeaseIdentity[] {
    const queue = this.pendingReleases.get(hostId)
    if (!queue) return []
    this.pendingReleases.delete(hostId)
    return [...queue.values()]
  }

  apply(event: TerminalLifecycleEvent): LifecycleTransitionAction {
    const hostId = String(event.hostId)
    const key = incarnationKey(event.terminalId, event.remoteIncarnation)
    if (this.settled.has(key)) {
      return { kind: 'ignore' }
    }

    const incomingGen = event.attachmentGeneration ?? 0
    const fence = this.fences.get(key)
    if (
      fence &&
      !TERMINAL_PHASES.has(event.phase) &&
      event.phase !== 'termination-pending' &&
      event.phase !== 'workspace-removed' &&
      incomingGen < fence.highestAttachmentGeneration
    ) {
      return { kind: 'ignore' }
    }
    if (fence?.terminationPending && event.phase === 'attached') {
      return { kind: 'ignore' }
    }

    const highestAttachmentGeneration = fence
      ? Math.max(fence.highestAttachmentGeneration, incomingGen)
      : incomingGen

    if (TERMINAL_PHASES.has(event.phase)) {
      this.settled.add(key)
      if (this.settled.size > MAX_SETTLED_INCARNATIONS) {
        const oldest = this.settled.values().next().value
        if (oldest !== undefined) this.settled.delete(oldest)
      }
      this.fences.delete(key)
      this.removeAttachedIfMatching(hostId, event.terminalId, event.remoteIncarnation)
      const pointer = this.takeMatchingPointer(
        hostId,
        event.terminalId,
        event.remoteIncarnation,
      )
      return {
        kind: 'session-ended',
        hostId,
        session: {
          ownerLineage: event.ownerLineage,
          terminalId: event.terminalId,
          remoteIncarnation: event.remoteIncarnation,
        },
        hostRemoved: event.phase === 'host-removed',
        pointer,
        hostDemandEmpty: !this.hasDemand(hostId),
      }
    }

    this.fences.set(key, {
      highestAttachmentGeneration,
      terminationPending:
        (fence?.terminationPending ?? false) || event.phase === 'termination-pending',
    })

    if (event.phase === 'attached') {
      const session: ActivePersistentSession = {
        hostId,
        terminalId: event.terminalId,
        ownerLineage: event.ownerLineage,
        remoteIncarnation: event.remoteIncarnation,
        attachmentGeneration: incomingGen,
        connectionGeneration: event.connectionGeneration,
      }
      let map = this.attachedByHost.get(hostId)
      if (!map) {
        map = new Map()
        this.attachedByHost.set(hostId, map)
      }
      map.set(event.terminalId, session)
      return { kind: 'attached', session }
    }

    // detached | termination-pending | workspace-removed:
    // withdraw bridge demand & discovery pointer, while preserving client file leases.
    this.removeAttachedIfMatching(hostId, event.terminalId, event.remoteIncarnation)
    const pointer = this.takeMatchingPointer(
      hostId,
      event.terminalId,
      event.remoteIncarnation,
    )
    return {
      kind: 'demand-withdrawn',
      hostId,
      terminalId: event.terminalId,
      remoteIncarnation: event.remoteIncarnation,
      pointer,
      hostDemandEmpty: !this.hasDemand(hostId),
    }
  }

  clear(): void {
    this.attachedByHost.clear()
    this.launchesByHost.clear()
    this.fences.clear()
    this.settled.clear()
    this.pointers.clear()
    this.pendingReleases.clear()
  }

  private removeAttachedIfMatching(
    hostId: string,
    terminalId: string,
    remoteIncarnation: string,
  ): void {
    const map = this.attachedByHost.get(hostId)
    if (!map) return
    const existing = map.get(terminalId)
    if (existing?.remoteIncarnation === remoteIncarnation) {
      map.delete(terminalId)
      if (!map.size) this.attachedByHost.delete(hostId)
    }
  }
}

function incarnationKey(terminalId: string, remoteIncarnation: string): string {
  return `${terminalId}\0${remoteIncarnation}`
}

function pointerKey(hostId: string, terminalId: string): string {
  return `${hostId}\0${terminalId}`
}
