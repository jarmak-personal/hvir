import { useCallback, useEffect, useRef, useState } from 'react'

import type {
  SessionsProjectionRow,
  SessionsProjectionSnapshot,
  SessionsTerminalHandle,
} from '../../../shared'
import type {
  SessionsCommandPort,
  SessionsPersistentCommandResult,
  SessionsTerminationResolutionAction,
} from './sessions-command-port'

export function useSessionsPersistentCommands({
  commands,
  snapshot,
  foreground,
  onAttachedForInteract,
  onFeedback,
}: {
  readonly commands?: SessionsCommandPort
  readonly snapshot: SessionsProjectionSnapshot
  readonly foreground: boolean
  readonly onAttachedForInteract: (handle: SessionsTerminalHandle) => void
  readonly onFeedback: (message: string | undefined) => void
}) {
  const [pendingHandle, setPendingHandle] = useState<SessionsTerminalHandle>()
  const [pendingAction, setPendingAction] = useState<
    'reconnect' | 'interact' | 'terminate' | 'abandon'
  >()
  const [confirmAbandonHandle, setConfirmAbandonHandle] =
    useState<SessionsTerminalHandle>()
  const controllerRef = useRef<AbortController | undefined>(undefined)
  const interactDemandRef = useRef<(() => void) | undefined>(undefined)

  const releaseInteractDemand = useCallback((): void => {
    const release = interactDemandRef.current
    interactDemandRef.current = undefined
    release?.()
  }, [])

  const cancel = useCallback((): void => {
    controllerRef.current?.abort()
    controllerRef.current = undefined
    releaseInteractDemand()
    setPendingHandle(undefined)
    setPendingAction(undefined)
    setConfirmAbandonHandle(undefined)
  }, [releaseInteractDemand])

  useEffect(() => {
    if (!foreground) cancel()
  }, [cancel, foreground])

  useEffect(() => cancel, [cancel])

  const execute = useCallback(
    async (
      handle: SessionsTerminalHandle,
      action: 'reconnect' | 'interact' | 'terminate' | 'abandon',
      run: (signal: AbortSignal) => Promise<SessionsPersistentCommandResult>,
    ): Promise<void> => {
      if (!foreground) return
      controllerRef.current?.abort()
      if (action === 'interact') releaseInteractDemand()
      const controller = new AbortController()
      controllerRef.current = controller
      setPendingHandle(handle)
      setPendingAction(action)
      setConfirmAbandonHandle(undefined)
      onFeedback(undefined)
      try {
        const result = await run(controller.signal)
        if (controller.signal.aborted) {
          if (result.outcome === 'attached') result.releaseDemand?.()
          return
        }
        if (result.outcome === 'attached') {
          if (action === 'interact') {
            releaseInteractDemand()
            interactDemandRef.current = result.releaseDemand
            onAttachedForInteract(result.handle)
          } else {
            result.releaseDemand?.()
            onFeedback('Reattached to remote SSH session.')
          }
        } else if (result.outcome === 'terminated') {
          onFeedback('Remote SSH session terminated.')
        } else if (result.outcome === 'already-absent') {
          onFeedback('Remote SSH session had already ended.')
        } else if (result.outcome === 'abandoned') {
          onFeedback('Removed unresolved SSH session record from hvir.')
        } else if (result.outcome === 'termination-pending') {
          onFeedback(result.message)
        } else if (result.outcome === 'confirmed-loss') {
          onFeedback(
            result.status === 'confirmed-exited'
              ? result.exitCode !== undefined
                ? `Remote SSH process exited (${result.exitCode}). Open its workspace to resume or start fresh.`
                : 'Remote SSH process exited. Open its workspace to resume or start fresh.'
              : 'Remote SSH session ended. Open its workspace to resume or start fresh.',
          )
        } else if (result.outcome === 'unavailable') {
          onFeedback(result.message)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          onFeedback(
            error instanceof Error ? error.message : 'Persistent SSH action failed.',
          )
        }
      } finally {
        if (controllerRef.current === controller) {
          controllerRef.current = undefined
          setPendingHandle(undefined)
          setPendingAction(undefined)
        }
      }
    },
    [foreground, onAttachedForInteract, onFeedback, releaseInteractDemand],
  )

  const reconnect = useCallback(
    (row: SessionsProjectionRow): void => {
      if (!commands?.reconnectPersistent) return
      void execute(row.handle, 'reconnect', (signal) =>
        commands.reconnectPersistent!(row, snapshot, signal),
      )
    },
    [commands, execute, snapshot],
  )

  const interact = useCallback(
    (row: SessionsProjectionRow): void => {
      if (!commands?.interactPersistent) return
      void execute(row.handle, 'interact', (signal) =>
        commands.interactPersistent!(row, snapshot, signal),
      )
    },
    [commands, execute, snapshot],
  )

  const resolveTermination = useCallback(
    (row: SessionsProjectionRow, action: SessionsTerminationResolutionAction): void => {
      if (!commands?.resolvePersistentTermination) return
      void execute(row.handle, action === 'retry' ? 'terminate' : 'abandon', (signal) =>
        commands.resolvePersistentTermination!(row, snapshot, action, signal),
      )
    },
    [commands, execute, snapshot],
  )

  return {
    pendingHandle,
    pendingAction,
    confirmAbandonHandle,
    requestAbandon: setConfirmAbandonHandle,
    cancelAbandon: () => setConfirmAbandonHandle(undefined),
    releaseInteractDemand,
    reconnect,
    interact,
    resolveTermination,
    cancel,
  }
}
