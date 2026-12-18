import { hostPathEquals, TerminalStartAdmission, type HostPath } from '../../../shared'
import { TerminalEventRouter } from './terminal-event-router'
import { TerminalRuntime } from './terminal-runtime'
import type { TerminalRuntimeOptions } from './terminal-runtime-options'
import type { TerminalRuntimeSnapshot } from './terminal-runtime-presentation'
import type { SessionsTerminalSurfaceRequest } from '../sessions/sessions-terminal-surface'

export class TerminalRuntimeRegistry {
  private readonly runtimes = new Map<string, TerminalRuntime>()
  private readonly runtimeWaiters = new Map<
    string,
    Set<{
      readonly resolve: (runtime: TerminalRuntime) => void
      readonly reject: (reason: Error) => void
    }>
  >()
  private eventRouter?: TerminalEventRouter
  private readonly startAdmission = new TerminalStartAdmission(2)

  acquire(options: TerminalRuntimeOptions): TerminalRuntime {
    const existing = this.runtimes.get(options.sessionId)
    if (existing) {
      existing.update(options)
      return existing
    }
    const runtime = new TerminalRuntime(
      options,
      () => (this.eventRouter ??= new TerminalEventRouter(window.hvir)),
      (previousId, nextId, value) => {
        if (this.runtimes.get(previousId) !== value) {
          throw new Error('Terminal runtime identity changed while it was not registered')
        }
        const collision = this.runtimes.get(nextId)
        if (collision && collision !== value) {
          throw new Error(`Terminal runtime '${nextId}' is already registered`)
        }
        this.runtimes.delete(previousId)
        this.runtimes.set(nextId, value)
      },
      (hostId, signal) => this.startAdmission.acquire(hostId, signal),
    )
    this.runtimes.set(options.sessionId, runtime)
    const waiters = this.runtimeWaiters.get(options.sessionId)
    if (waiters) {
      this.runtimeWaiters.delete(options.sessionId)
      for (const waiter of waiters) waiter.resolve(runtime)
    }
    return runtime
  }

  waitForRuntime(id: string, signal?: AbortSignal): Promise<TerminalRuntime> {
    const existing = this.runtimes.get(id)
    if (existing) return Promise.resolve(existing)
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error('Terminal runtime wait cancelled'),
      )
    }
    return new Promise<TerminalRuntime>((resolve, reject) => {
      const waiters = this.runtimeWaiters.get(id) ?? new Set()
      const cleanup = (): void => signal?.removeEventListener('abort', onAbort)
      const waiter = {
        resolve: (runtime: TerminalRuntime) => {
          cleanup()
          resolve(runtime)
        },
        reject: (reason: Error) => {
          cleanup()
          reject(reason)
        },
      }
      const onAbort = (): void => {
        waiters.delete(waiter)
        if (waiters.size === 0) this.runtimeWaiters.delete(id)
        cleanup()
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error('Terminal runtime wait cancelled'),
        )
      }
      waiters.add(waiter)
      this.runtimeWaiters.set(id, waiters)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  disposeSession(id: string): string | undefined {
    const runtime = this.runtimes.get(id)
    if (!runtime) return undefined
    this.runtimes.delete(id)
    const pendingReplacementId = runtime.cancelPendingReplacement()
    runtime.dispose()
    return pendingReplacementId
  }

  detachSession(id: string): void {
    const runtime = this.runtimes.get(id)
    if (!runtime) return
    this.runtimes.delete(id)
    runtime.detachOnly()
  }

  reattachSession(id: string, allowDemandContainer = false) {
    return this.runtimes.get(id)?.reattach(allowDemandContainer)
  }

  disposeMissingWorkspaces(roots: readonly HostPath[]): void {
    for (const [id, runtime] of this.runtimes) {
      if (roots.some((root) => hostPathEquals(root, runtime.workspaceRoot))) continue
      this.runtimes.delete(id)
      runtime.dispose()
    }
  }

  openSearch(): boolean {
    for (const runtime of this.runtimes.values()) {
      if (runtime.interactions.search.open()) return true
    }
    return false
  }

  sessionSnapshot(id: string): TerminalRuntimeSnapshot | undefined {
    return this.runtimes.get(id)?.snapshot()
  }

  isSessionLive(id: string): boolean {
    return this.runtimes.get(id)?.live === true
  }

  focusLiveInstance(id: string, instanceId: string): boolean {
    return this.runtimes.get(id)?.focusLiveInstance(instanceId) === true
  }

  acquireSessionsSurface(
    request: SessionsTerminalSurfaceRequest,
  ): ReturnType<TerminalRuntime['acquireSessionsSurface']> {
    return (
      this.runtimes.get(request.handle)?.acquireSessionsSurface(request) ?? {
        outcome: 'unavailable',
        reason: 'runtime-not-ready',
      }
    )
  }

  dispose(): void {
    for (const runtime of this.runtimes.values()) runtime.dispose()
    this.disposeRendererResources()
  }

  disposeForRendererRollover(): void {
    for (const runtime of this.runtimes.values()) runtime.disposeForRendererRollover()
    this.disposeRendererResources()
  }

  private disposeRendererResources(): void {
    for (const waiters of this.runtimeWaiters.values()) {
      for (const waiter of waiters) {
        waiter.reject(new Error('Terminal runtime registry was disposed'))
      }
    }
    this.runtimeWaiters.clear()
    this.runtimes.clear()
    this.eventRouter?.dispose()
    this.eventRouter = undefined
  }
}
