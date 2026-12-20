import { basenameHostPath, joinHostPath, type HostPath, type Stat } from '../../shared'
import type { Disposer, ProjectHost } from '../project-host'
import { isMissingProjectPathError } from './project-file-path-errors'

const MAX_RETAINED_STAGING_PATHS_PER_HOST = 256
const CLEANUP_YIELD_INTERVAL = 64

interface PendingCleanup {
  readonly host: ProjectHost
  readonly path: HostPath
  readonly provePath?: (path: HostPath) => Promise<void>
}

export interface ProjectFileStagingReservation {
  cleanup(path: HostPath): Promise<void>
  /** Hand off an exact backup/staging path to bounded async cleanup without blocking settlement. */
  scheduleCleanup(path: HostPath): void
  release(): void
}

interface StagingReservationState {
  readonly host: ProjectHost
  readonly provePath?: (path: HostPath) => Promise<void>
  remaining: number
  active: boolean
}

/** Exact hidden-staging cleanup with bounded reconnect retention. */
export class ProjectFileStagingCleanup {
  private readonly pending = new Map<string, PendingCleanup>()
  private readonly stopConnection = new Map<string, Disposer>()
  private readonly drains = new Map<string, Promise<void>>()
  private readonly reservations = new Map<string, number>()
  private disposed = false

  reserve(
    host: ProjectHost,
    capacity = 1,
    provePath?: (path: HostPath) => Promise<void>,
  ): ProjectFileStagingReservation | undefined {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error('Staging cleanup capacity must be a positive integer')
    }
    const retained = this.retainedForHost(host.hostId)
    const reserved = this.reservations.get(host.hostId) ?? 0
    if (retained + reserved + capacity > MAX_RETAINED_STAGING_PATHS_PER_HOST) {
      return undefined
    }
    this.reservations.set(host.hostId, reserved + capacity)
    const reservation: StagingReservationState = {
      host,
      provePath,
      remaining: capacity,
      active: true,
    }
    return {
      cleanup: (path) => this.cleanupReserved(reservation, path),
      scheduleCleanup: (path) => this.scheduleReservedCleanup(reservation, path),
      release: () => this.releaseReservation(reservation),
    }
  }

  private scheduleReservedCleanup(
    reservation: StagingReservationState,
    path: HostPath,
  ): void {
    assertStagingPath(reservation.host, path)
    if (!reservation.active || reservation.remaining < 1) {
      throw new Error('Staging cleanup reservation is unavailable')
    }
    reservation.remaining -= 1
    this.releaseCapacity(reservation.host.hostId, 1)
    if (this.disposed) return
    this.pending.set(pathKey(path), {
      host: reservation.host,
      path,
      provePath: reservation.provePath,
    })
    this.observe(reservation.host)
    if (reservation.host.connectionState === 'connected') {
      queueMicrotask(() => this.scheduleDrain(reservation.host))
    }
  }

  private async cleanupReserved(
    reservation: StagingReservationState,
    path: HostPath,
  ): Promise<void> {
    assertStagingPath(reservation.host, path)
    if (!reservation.active || reservation.remaining < 1) {
      throw new Error('Staging cleanup reservation is unavailable')
    }
    reservation.remaining -= 1
    try {
      await removeExactStagingTree(reservation.host, path, reservation.provePath)
      this.pending.delete(pathKey(path))
    } catch {
      if (this.disposed) return
      this.pending.set(pathKey(path), {
        host: reservation.host,
        path,
        provePath: reservation.provePath,
      })
      this.observe(reservation.host)
    } finally {
      this.releaseCapacity(reservation.host.hostId, 1)
    }
  }

  private releaseReservation(reservation: StagingReservationState): void {
    if (!reservation.active) return
    reservation.active = false
    this.releaseCapacity(reservation.host.hostId, reservation.remaining)
    reservation.remaining = 0
  }

  private releaseCapacity(hostId: string, capacity: number): void {
    if (capacity < 1) return
    const remaining = (this.reservations.get(hostId) ?? 0) - capacity
    if (remaining > 0) this.reservations.set(hostId, remaining)
    else this.reservations.delete(hostId)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await Promise.allSettled([...this.drains.values()])
    await Promise.allSettled(
      [...this.pending.values()]
        .filter(({ host }) => host.connectionState === 'connected')
        .map(({ host, path, provePath }) =>
          removeExactStagingTree(host, path, provePath),
        ),
    )
    for (const stop of this.stopConnection.values()) await stop()
    this.stopConnection.clear()
    this.pending.clear()
    this.reservations.clear()
  }

  private observe(host: ProjectHost): void {
    if (this.stopConnection.has(host.hostId)) return
    const stop = host.onConnectionState((state) => {
      if (state === 'connected') queueMicrotask(() => this.scheduleDrain(host))
    })
    this.stopConnection.set(host.hostId, stop)
  }

  private scheduleDrain(host: ProjectHost): void {
    if (this.disposed || this.drains.has(host.hostId)) return
    const drain = this.drain(host).finally(() => this.drains.delete(host.hostId))
    this.drains.set(host.hostId, drain)
  }

  private async drain(host: ProjectHost): Promise<void> {
    while (!this.disposed && host.connectionState === 'connected') {
      const batch = [...this.pending.values()].filter((cleanup) => cleanup.host === host)
      if (batch.length === 0) break
      let progressed = false
      for (const cleanup of batch) {
        if (this.disposed || host.connectionState !== 'connected') return
        try {
          await removeExactStagingTree(host, cleanup.path, cleanup.provePath)
          this.pending.delete(pathKey(cleanup.path))
          progressed = true
        } catch {
          return
        }
      }
      if (!progressed) break
    }
    if (this.retainedForHost(host.hostId) === 0) {
      const stop = this.stopConnection.get(host.hostId)
      this.stopConnection.delete(host.hostId)
      await stop?.()
    }
  }

  private retainedForHost(hostId: string): number {
    return [...this.pending.values()].filter(({ host }) => host.hostId === hostId).length
  }
}

export async function removeExactStagingTree(
  host: ProjectHost,
  root: HostPath,
  provePath?: (path: HostPath) => Promise<void>,
): Promise<void> {
  assertStagingPath(host, root)
  await removeTree(host, root, provePath, { visited: 0 })
}

async function removeTree(
  host: ProjectHost,
  root: HostPath,
  provePath: ((path: HostPath) => Promise<void>) | undefined,
  counter: { visited: number },
): Promise<void> {
  if (host.connectionState !== 'connected') {
    throw new Error('The project host disconnected during staging cleanup')
  }
  counter.visited += 1
  if (counter.visited % CLEANUP_YIELD_INTERVAL === 0) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  await provePath?.(root)
  let stat: Stat
  try {
    stat = await host.stat(root)
  } catch (reason) {
    if (isMissingProjectPathError(reason)) return
    throw reason
  }
  if (stat.type === 'dir') {
    for (const entry of await host.readdir(root)) {
      await removeTree(host, joinHostPath(root, entry.name), provePath, counter)
    }
    await provePath?.(root)
    await requireTransfer(host).removeDirectory(root, { ignoreMissing: true })
  } else {
    await provePath?.(root)
    await host.removeFile(root, { ignoreMissing: true })
  }
}

function assertStagingPath(host: ProjectHost, path: HostPath): void {
  if (
    path.hostId !== host.hostId ||
    !basenameHostPath(path).startsWith('.hvir-import-')
  ) {
    throw new Error('Refusing cleanup outside an exact hvir import staging path')
  }
}

function requireTransfer(host: ProjectHost) {
  if (!host.fileTransfer) throw new Error('This project host cannot clean staging paths')
  return host.fileTransfer
}

function pathKey(path: HostPath): string {
  return `${path.hostId}\0${path.path}`
}
