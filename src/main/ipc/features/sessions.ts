import type { IpcRegistrar } from '../authority-router'
import type { IpcDeps } from '../deps'
import { asSessionsWorkspaceRuntimeId } from '../../../shared'

type SessionsIpcDeps = Pick<
  IpcDeps,
  'rendererResources' | 'sessionsObservation' | 'switchWorkspace' | 'persistentSsh'
>

export function registerSessionsIpc(ipc: IpcRegistrar, deps: SessionsIpcDeps): void {
  ipc.handle('sessions:observe', (request, context) => {
    const owner = context.owner()
    deps.rendererResources.assertCurrent(owner)
    const snapshot = deps.sessionsObservation.acquire(owner, request.demandGeneration)
    try {
      deps.rendererResources.register(
        owner,
        { lifetime: 'renderer', type: 'sessions-observation' },
        () => {
          deps.sessionsObservation.release(owner, request.demandGeneration)
        },
        { duplicate: 'reuse' },
      )
      return snapshot
    } catch (error) {
      deps.sessionsObservation.release(owner, request.demandGeneration)
      throw error
    }
  })

  ipc.handle('sessions:snapshot', (request, context) =>
    deps.sessionsObservation.snapshot(context.owner(), request.demandGeneration),
  )

  ipc.handle('sessions:release', async (request, context) => {
    const owner = context.owner()
    // Qualify the release at the observation owner before touching the renderer
    // resource. A duplicate from an older demand must not revoke a newer lease.
    if (!deps.sessionsObservation.release(owner, request.demandGeneration)) return
    await deps.rendererResources.disposeResource(owner, 'sessions-observation')
  })

  ipc.handle('sessions:open', async (request, context) => {
    const owner = context.owner()
    deps.rendererResources.assertCurrent(owner)
    const target = deps.sessionsObservation.resolveOpen(owner, request)
    if (target.outcome === 'unavailable') return target
    const state = await deps.switchWorkspace(target.projectId, target.workspaceId)
    deps.rendererResources.assertCurrent(owner)
    return {
      outcome: 'opened' as const,
      state,
      handle: target.handle,
      workspaceQualifier: target.workspaceQualifier,
      livePty: target.livePty,
    }
  })

  ipc.handle('sessions:resolve-terminal', (request, context) => {
    const owner = context.owner()
    deps.rendererResources.assertCurrent(owner)
    const target = deps.sessionsObservation.resolveOpen(owner, request)
    if (target.outcome === 'unavailable') return target
    return {
      outcome: 'resolved' as const,
      handle: target.handle,
      workspaceQualifier: target.workspaceQualifier,
      workspaceRuntimeId: asSessionsWorkspaceRuntimeId(target.workspaceId),
      livePty: target.livePty,
    }
  })

  ipc.handle('sessions:persistent-action', async (request, context) => {
    const owner = context.owner()
    deps.rendererResources.assertCurrent(owner)
    const target = deps.sessionsObservation.resolvePersistentAction(owner, request)
    if (target.outcome === 'unavailable') return target
    if (request.action === 'terminate') {
      if (!deps.persistentSsh) {
        return { outcome: 'unavailable' as const, reason: 'action-unavailable' as const }
      }
      const result = await deps.persistentSsh.terminate(
        target.handle,
        target.workspaceRoot,
      )
      return result
    }
    if (request.action === 'abandon') {
      if (!deps.persistentSsh) {
        return { outcome: 'unavailable' as const, reason: 'action-unavailable' as const }
      }
      await deps.persistentSsh.abandon(target.handle)
      return { outcome: 'abandoned' as const }
    }
    if (!target.workspaceId) {
      return { outcome: 'unavailable' as const, reason: 'workspace-unavailable' as const }
    }
    return {
      outcome: 'resolved' as const,
      handle: target.handle,
      workspaceQualifier: target.workspaceQualifier,
      workspaceRuntimeId: asSessionsWorkspaceRuntimeId(target.workspaceId),
      hostId: target.hostId,
      persistence: target.persistence,
    }
  })
}
