/**
 * Projection publisher over authoritative main terminal lifecycle facts
 * (ADR-097, ADR-098, ADR-099).
 *
 * Owns only its subscription set, monotonic revision, per-incarnation stale
 * event fence, and disposal lifetime. Never owns session existence, durable
 * identity, bridge state, or image leases.
 */

import type { Disposer } from '../../shared/disposer'
import { hostPath } from '../../shared/host-path'
import type {
  TerminalLifecycleEvent,
  TerminalLifecyclePhase,
  TerminalLifecycleSnapshot,
  TerminalLifecycleSource,
  TerminalLifecycleSubscriber,
} from './terminal-lifecycle-contract'

const TERMINAL_OUTCOMES: ReadonlySet<TerminalLifecyclePhase> = new Set([
  'confirmed-exited',
  'confirmed-absent',
  'terminated',
  'host-removed',
])

interface TrackedIncarnation {
  readonly remoteIncarnation: string
  readonly highestAttachmentGeneration: number
  readonly settled: boolean
  readonly event: TerminalLifecycleEvent
}

export class TerminalLifecyclePublication implements TerminalLifecycleSource {
  private readonly subscribers = new Set<TerminalLifecycleSubscriber>()
  private readonly tracked = new Map<string, TrackedIncarnation>()
  private readonly settledIncarnations = new Set<string>()
  private revision = 0
  private disposed = false

  snapshot(): TerminalLifecycleSnapshot {
    return {
      revision: this.revision,
      sessions: [...this.tracked.values()].map((entry) => freezeEvent(entry.event)),
    }
  }

  subscribe(subscriber: TerminalLifecycleSubscriber): Disposer {
    if (this.disposed) return () => undefined
    this.subscribers.add(subscriber)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.subscribers.delete(subscriber)
    }
  }

  publish(rawEvent: TerminalLifecycleEvent): boolean {
    if (this.disposed) return false
    const event = freezeEvent(rawEvent)
    const incarnationKey = `${event.terminalId}:${event.remoteIncarnation}`
    if (this.settledIncarnations.has(incarnationKey)) {
      return false
    }

    const previous = this.tracked.get(event.terminalId)
    const incomingGen = event.attachmentGeneration ?? 0
    if (previous && previous.remoteIncarnation === event.remoteIncarnation) {
      if (
        !TERMINAL_OUTCOMES.has(event.phase) &&
        event.phase !== 'termination-pending' &&
        event.phase !== 'workspace-removed' &&
        incomingGen < previous.highestAttachmentGeneration
      ) {
        return false
      }
      if (previous.event.phase === 'termination-pending' && event.phase === 'attached') {
        return false
      }
    }

    const settled = TERMINAL_OUTCOMES.has(event.phase)
    const highestAttachmentGeneration =
      previous && previous.remoteIncarnation === event.remoteIncarnation
        ? Math.max(previous.highestAttachmentGeneration, incomingGen)
        : incomingGen

    this.revision += 1
    if (settled) {
      this.settledIncarnations.add(incarnationKey)
      if (this.settledIncarnations.size > 1_000) {
        const oldest = this.settledIncarnations.values().next().value
        if (oldest !== undefined) this.settledIncarnations.delete(oldest)
      }
      if (!previous || previous.remoteIncarnation === event.remoteIncarnation) {
        this.tracked.delete(event.terminalId)
      }
    } else {
      this.tracked.set(event.terminalId, {
        remoteIncarnation: event.remoteIncarnation,
        highestAttachmentGeneration,
        settled: false,
        event,
      })
    }

    for (const subscriber of [...this.subscribers]) {
      if (this.disposed || !this.subscribers.has(subscriber)) continue
      try {
        subscriber(event)
      } catch (error) {
        console.warn('[terminal] lifecycle subscriber failed', error)
      }
    }
    return true
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.subscribers.clear()
    this.tracked.clear()
    this.settledIncarnations.clear()
  }
}

function freezeEvent(event: TerminalLifecycleEvent): TerminalLifecycleEvent {
  return {
    hostId: event.hostId,
    terminalId: event.terminalId,
    ownerLineage: event.ownerLineage,
    remoteIncarnation: event.remoteIncarnation,
    workspaceRoot: hostPath(event.workspaceRoot.hostId, event.workspaceRoot.path),
    ...(event.connectionGeneration !== undefined
      ? { connectionGeneration: event.connectionGeneration }
      : {}),
    ...(event.attachmentGeneration !== undefined
      ? { attachmentGeneration: event.attachmentGeneration }
      : {}),
    phase: event.phase,
    occurredAt: event.occurredAt,
    ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
    ...(event.signal !== undefined ? { signal: event.signal } : {}),
  }
}
