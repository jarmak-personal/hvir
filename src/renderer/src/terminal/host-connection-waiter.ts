import type { ProjectState } from '../../../shared'

export const HOST_CONNECTION_STATE_TIMEOUT_MS = 1500

/**
 * Waits for an authoritative `'connected'` state for `hostId` in `ProjectState`.
 * Rejects on timeout or abort rather than treating a timeout as connected,
 * while never cancelling any shared host-connection attempt.
 */
export function waitForHostConnectionState(input: {
  readonly hostId: string
  readonly getState: () => ProjectState | undefined
  readonly waiters: Set<() => void>
  readonly connectorConfirmedConnected?: boolean
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}): Promise<void> {
  const {
    hostId,
    getState,
    waiters,
    connectorConfirmedConnected = false,
    signal,
    timeoutMs = HOST_CONNECTION_STATE_TIMEOUT_MS,
  } = input
  const isConnected = (): boolean => {
    const projects = getState()?.projects.filter(
      (project) => project.registeredRoot.hostId === hostId,
    )
    if (!projects || projects.length === 0) return connectorConfirmedConnected
    return projects.every((project) => project.connectionState === 'connected')
  }
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Connect cancelled'),
    )
  }
  if (isConnected()) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      waiters.delete(check)
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const finishResolve = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const finishReject = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const check = (): void => {
      if (isConnected()) finishResolve()
    }
    const onAbort = (): void => {
      finishReject(
        signal?.reason instanceof Error ? signal.reason : new Error('Connect cancelled'),
      )
    }
    const timer = setTimeout(() => {
      finishReject(
        new Error('Timed out waiting for SSH host connection to become ready. Retry.'),
      )
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    waiters.add(check)
  })
}
