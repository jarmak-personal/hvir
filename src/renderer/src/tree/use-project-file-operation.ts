import { useCallback, useEffect, useRef, useState } from 'react'

import {
  unwrapOperation,
  type HostPath,
  type OperationResult,
  type ProjectFileConflictDecision,
  type ProjectFileOperationProgress,
  type ProjectFileOperationResult,
  type ProjectFileDownloadStartResult,
} from '../../../shared'
import { projectFileOwnerKey } from './project-file-owner-key'

export interface StartedProjectFileOperationController {
  readonly pending: boolean
  readonly progress?: ProjectFileOperationProgress
  readonly resolvingConflict: boolean
  start(
    launch: () => Promise<OperationResult<ProjectFileDownloadStartResult>>,
    phase: ProjectFileOperationProgress['phase'],
    errorFallback: string,
  ): boolean
  resolveConflict(decision: ProjectFileConflictDecision): void
  cancel(): void
}

export function useProjectFileOperation(options: {
  readonly root: HostPath
  readonly onStart: () => void
  readonly onComplete: (result: ProjectFileOperationResult | undefined) => void
  readonly onError: (message: string) => void
}): StartedProjectFileOperationController {
  const { root, onStart, onComplete, onError } = options
  const [pending, setPending] = useState(false)
  const [progress, setProgress] = useState<ProjectFileOperationProgress>()
  const [resolvingConflict, setResolvingConflict] = useState(false)
  const active = useRef<
    { readonly operationId: string; readonly generation: number } | undefined
  >(undefined)
  const launching = useRef(false)
  const earlyEvent = useRef<ProjectFileOperationProgress | undefined>(undefined)
  const pendingConflictId = useRef<string | undefined>(undefined)
  const alive = useRef(true)
  const ownerKey = projectFileOwnerKey(root)
  const latestOwnerKey = useRef(ownerKey)
  latestOwnerKey.current = ownerKey

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    active.current = undefined
    launching.current = false
    earlyEvent.current = undefined
    pendingConflictId.current = undefined
    setPending(false)
    setProgress(undefined)
    setResolvingConflict(false)
  }, [ownerKey])
  const acceptEvent = useCallback(
    (event: ProjectFileOperationProgress) => {
      const operation = active.current
      if (projectFileOwnerKey(event.workspaceRoot) !== latestOwnerKey.current) return
      if (!operation) {
        if (launching.current) earlyEvent.current = event
        return
      }
      if (
        operation.operationId !== event.operationId ||
        operation.generation !== event.generation
      ) {
        return
      }
      if (event.phase === 'completed') {
        active.current = undefined
        launching.current = false
        pendingConflictId.current = undefined
        setProgress(undefined)
        setPending(false)
        setResolvingConflict(false)
        onComplete(event.result)
      } else {
        if (
          event.phase !== 'awaiting-conflict' ||
          event.conflict?.conflictId !== pendingConflictId.current
        ) {
          pendingConflictId.current = undefined
          setResolvingConflict(false)
        }
        setProgress(event)
      }
    },
    [onComplete],
  )
  useEffect(() => {
    const dispose = window.hvir.on('fs:project-file-operation', acceptEvent)
    return () => void dispose()
  }, [acceptEvent])

  const start = useCallback(
    (
      launch: () => Promise<OperationResult<ProjectFileDownloadStartResult>>,
      phase: ProjectFileOperationProgress['phase'],
      errorFallback: string,
    ) => {
      if (launching.current || active.current) return false
      launching.current = true
      const requestOwnerKey = ownerKey
      onStart()
      setPending(true)
      void Promise.resolve()
        .then(launch)
        .then(unwrapOperation)
        .then((started) => {
          if (!alive.current || latestOwnerKey.current !== requestOwnerKey) return
          if (started.outcome === 'cancelled') {
            launching.current = false
            earlyEvent.current = undefined
            setProgress(undefined)
            setPending(false)
            return
          }
          if (started.outcome === 'busy') throw new Error(started.reason)
          active.current = {
            operationId: started.operationId,
            generation: started.generation,
          }
          launching.current = false
          const early = earlyEvent.current
          earlyEvent.current = undefined
          if (
            early?.operationId === started.operationId &&
            early.generation === started.generation
          ) {
            acceptEvent(early)
            return
          }
          setProgress({
            workspaceRoot: root,
            operationId: started.operationId,
            generation: started.generation,
            phase,
            completedItems: 0,
            totalItems: started.itemCount,
          })
        })
        .catch((reason: unknown) => {
          if (!alive.current || latestOwnerKey.current !== requestOwnerKey) return
          active.current = undefined
          launching.current = false
          earlyEvent.current = undefined
          setProgress(undefined)
          setPending(false)
          onError(reason instanceof Error ? reason.message : errorFallback)
        })
      return true
    },
    [acceptEvent, onError, onStart, ownerKey, root],
  )

  const resolveConflict = useCallback(
    (decision: ProjectFileConflictDecision) => {
      if (progress?.phase !== 'awaiting-conflict' || !progress.conflict) return
      const { operationId, generation, conflict } = progress
      if (pendingConflictId.current === conflict.conflictId) return
      pendingConflictId.current = conflict.conflictId
      const requestOwnerKey = ownerKey
      setResolvingConflict(true)
      void window.hvir
        .invoke('fs:resolve-file-conflict', {
          operationId,
          generation,
          conflictId: conflict.conflictId,
          decision,
        })
        .then(unwrapOperation)
        .catch((reason: unknown) => {
          if (!alive.current || latestOwnerKey.current !== requestOwnerKey) return
          if (pendingConflictId.current === conflict.conflictId) {
            pendingConflictId.current = undefined
            setResolvingConflict(false)
          }
          onError(
            reason instanceof Error
              ? reason.message
              : 'The conflict decision could not be applied',
          )
        })
    },
    [onError, ownerKey, progress],
  )

  return {
    pending,
    progress,
    resolvingConflict,
    start,
    resolveConflict,
    cancel() {
      if (!active.current) return
      void window.hvir
        .invoke('fs:cancel-file-operation', active.current)
        .catch(() => undefined)
    },
  }
}
