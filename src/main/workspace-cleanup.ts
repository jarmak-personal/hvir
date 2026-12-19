import type { HostPath } from '../shared'
import type { PtySupervisor } from './pty/pty-supervisor'
import type { RendererResourceScopes } from './renderer-resource-scopes'
import type { PersistentSshLifecycleCoordinator } from './terminal/persistent-ssh-lifecycle'
import type { TerminalSessionStore } from './terminal/session-registry'
import type { WebPaneRouteRegistry } from './web-pane/web-pane-route-registry'

export function createWorkspaceCleanup({
  ptys,
  resources,
  sessions,
  webPanes,
  releaseHtmlPreviews,
  persistentSsh,
}: {
  readonly ptys: PtySupervisor
  readonly resources: RendererResourceScopes
  readonly sessions: Pick<TerminalSessionStore, 'list' | 'forget'>
  readonly webPanes: WebPaneRouteRegistry
  readonly releaseHtmlPreviews: (root: HostPath) => void
  readonly persistentSsh?: Pick<
    PersistentSshLifecycleCoordinator,
    'terminateWorkspace' | 'notifyWorkspaceRemoved'
  >
}) {
  return {
    revokeWorkspace: (root: HostPath): Promise<void> => resources.revokeWorkspace(root),
    closeWorkspaceWebPanes: (root: HostPath): Promise<void> =>
      webPanes.closeWorkspace(root),
    releaseHtmlPreviews,
    workspaceTerminalIds: (root: HostPath): readonly string[] => [
      ...new Set([
        ...sessions.list(root).map((session) => session.id),
        ...ptys.workspaceSessionIds(root),
      ]),
    ],
    closeWorkspaceTerminals: async (root: HostPath): Promise<void> => {
      ptys.disposeWorkspace(root)
      await persistentSsh?.terminateWorkspace(root)
    },
    forgetWorkspaceSessions: async (root: HostPath): Promise<void> => {
      await Promise.all(
        sessions.list(root).map((session) => sessions.forget(root, session.id)),
      )
      persistentSsh?.notifyWorkspaceRemoved(root)
    },
  }
}
