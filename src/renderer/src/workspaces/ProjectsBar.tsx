import { useEffect, useRef, useState, type ReactElement } from 'react'

import {
  displayHostPath,
  type ProjectState,
  type RegisteredProjectState,
  type HostWatchTier,
  type WorkspaceState,
  type WorkspaceClosePlan,
} from '../../../shared'
import { useAgentReportSummaries } from '../viewer/use-agent-reports'
import { useExtensionContributions } from '../extensions/extension-contribution-context'
import { ExtensionTopRail } from '../extensions/ExtensionContributions'
import { RemoteConnectionBadge } from './ConnectionStatus'
import { connectionStateLabel } from './connection-status'
import type { WorkspaceAttentionRollups } from './project-session-model'
import {
  aggregateActionableWorkspaceAttention,
  aggregateWorkingWorkspaceTerminals,
  workspaceActionableAttention,
} from './workspace-attention'
import type { AppTheme } from '../theme'
import { ConfirmationDialog } from '../workbench/ConfirmationDialog'
import {
  closeOnMiddleClick,
  guardMiddleClickClosePointerDown,
} from '../workbench/middle-click-close'
import { WorkbenchHealthControl } from '../health/WorkbenchHealthControl'
import { ClosedWorktreesDialog, CloseWorkspaceDialog } from './WorkspaceCatalogDialogs'

interface ProjectsBarProps {
  readonly state: ProjectState
  readonly rollups: WorkspaceAttentionRollups
  readonly busy: boolean
  readonly onAdd: () => void
  readonly onSwitch: (projectId: string, workspaceId: string) => void
  readonly onRefresh: (projectId: string) => void
  readonly onCloseProject: (projectId: string) => void
  readonly onPrune: (projectId: string) => void
  readonly onDismiss: (projectId: string, workspaceId: string) => void
  readonly onPlanCloseWorkspace: (
    projectId: string,
    workspaceId: string,
  ) => Promise<WorkspaceClosePlan | undefined>
  readonly onCloseWorkspace: (
    projectId: string,
    workspaceId: string,
    plan: WorkspaceClosePlan,
    terminateTerminals: boolean,
  ) => void
  readonly onReopenWorkspace: (projectId: string, workspaceId: string) => void
  readonly watchTier: HostWatchTier
  readonly statusError?: string
  readonly onChangeConnection: () => void
  readonly onDisconnect: () => void
  readonly onReconnect: () => void
  readonly theme: AppTheme
  readonly onTheme: (theme: AppTheme) => void
  readonly onSettings: () => void
  readonly sessionsActive: boolean
  readonly onSessions: () => void
}

export function ProjectsBar({
  state,
  rollups,
  busy,
  onAdd,
  onSwitch,
  onRefresh,
  onCloseProject,
  onPrune,
  onDismiss,
  onPlanCloseWorkspace,
  onCloseWorkspace,
  onReopenWorkspace,
  watchTier,
  statusError,
  onChangeConnection,
  onDisconnect,
  onReconnect,
  theme,
  onTheme,
  onSettings,
  sessionsActive,
  onSessions,
}: ProjectsBarProps): ReactElement {
  const agentReports = useAgentReportSummaries()
  const extensionDestination = useExtensionContributions()?.topActive
  const workspaceActive = !sessionsActive && !extensionDestination
  const [pruneProjectId, setPruneProjectId] = useState<string>()
  const [closeProjectId, setCloseProjectId] = useState<string>()
  const [catalogProjectId, setCatalogProjectId] = useState<string>()
  const [planningWorkspaceId, setPlanningWorkspaceId] = useState<string>()
  const [closeWorkspaceRequest, setCloseWorkspaceRequest] = useState<{
    readonly projectId: string
    readonly workspaceId: string
    readonly plan: WorkspaceClosePlan
  }>()
  const [connectionMenu, setConnectionMenu] = useState<{
    readonly projectId: string
    readonly left: number
    readonly top: number
  }>()
  const connectionMenuRef = useRef<HTMLElement>(null)
  const activeProject = state.projects.find(
    (project) => project.id === state.activeProjectId,
  )
  const prunable =
    activeProject?.workspaces.filter(
      (workspace) => workspace.prunableReason !== undefined,
    ) ?? []
  const openWorkspaces =
    activeProject?.workspaces.filter((workspace) => !workspace.closed) ?? []
  const closedWorkspaces =
    activeProject?.workspaces.filter((workspace) => workspace.closed) ?? []
  // A single-checkout project has nothing to switch between; reclaim the row.
  // Errors and prune prompts still force the bar because it is their only home.
  const showWorkspacesBar =
    activeProject !== undefined &&
    (openWorkspaces.length > 1 ||
      closedWorkspaces.length > 0 ||
      Boolean(statusError) ||
      prunable.length > 0)
  const pruneProject = state.projects.find((project) => project.id === pruneProjectId)
  const closeProject = state.projects.find((project) => project.id === closeProjectId)
  const catalogProject = state.projects.find((project) => project.id === catalogProjectId)
  const catalogWorkspaces =
    catalogProject?.workspaces.filter((workspace) => workspace.closed) ?? []
  const closeWorkspace = closeWorkspaceRequest
    ? state.projects
        .find((project) => project.id === closeWorkspaceRequest.projectId)
        ?.workspaces.find(
          (workspace) => workspace.id === closeWorkspaceRequest.workspaceId,
        )
    : undefined
  const pruneTargets =
    pruneProject?.workspaces.filter(
      (workspace) => workspace.prunableReason !== undefined,
    ) ?? []
  const connectionProject =
    activeProject?.id === connectionMenu?.projectId ? activeProject : undefined
  useEffect(() => {
    setConnectionMenu((current) =>
      current && current.projectId !== state.activeProjectId ? undefined : current,
    )
  }, [state.activeProjectId])
  useEffect(() => {
    setCatalogProjectId((current) =>
      current === state.activeProjectId ? current : undefined,
    )
    setCloseWorkspaceRequest((current) =>
      current?.projectId === state.activeProjectId ? current : undefined,
    )
  }, [state.activeProjectId])
  useEffect(() => {
    if (!connectionMenu) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setConnectionMenu(undefined)
    }
    window.addEventListener('keydown', handleKeyDown)
    connectionMenuRef.current?.focus()
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [connectionMenu])
  const canCloseWorkspace = (workspace: WorkspaceState): boolean =>
    !busy &&
    !workspace.missing &&
    workspace.id !== state.activeWorkspaceId &&
    planningWorkspaceId !== workspace.id
  const requestWorkspaceClose = (projectId: string, workspace: WorkspaceState): void => {
    if (!canCloseWorkspace(workspace)) return
    setPlanningWorkspaceId(workspace.id)
    void onPlanCloseWorkspace(projectId, workspace.id)
      .then((plan) => {
        if (!plan) return
        if (plan.terminalCount > 0) {
          setCloseWorkspaceRequest({
            projectId,
            workspaceId: workspace.id,
            plan,
          })
        } else {
          onCloseWorkspace(projectId, workspace.id, plan, false)
        }
      })
      .finally(() => setPlanningWorkspaceId(undefined))
  }
  return (
    <>
      <header className="projects-shell">
        <nav
          className="projects-bar"
          aria-label="Projects"
          data-diagnostic-capture="project-navigation"
        >
          <button
            type="button"
            className={
              `sessions-destination${sessionsActive ? ' active' : ''}` + ' hvir-button'
            }
            aria-current={sessionsActive ? 'page' : undefined}
            onClick={onSessions}
          >
            Sessions
          </button>
          <ExtensionTopRail />
          {state.projects.map((project) => {
            const active = workspaceActive && project.id === state.activeProjectId
            const remote = project.registeredRoot.hostId !== 'local'
            const workspaceIds = project.workspaces.map((workspace) => workspace.id)
            const actionable = aggregateActionableWorkspaceAttention(
              workspaceIds,
              rollups,
            )
            const working = aggregateWorkingWorkspaceTerminals(workspaceIds, rollups)
            const showWorking = working > 0 && actionable === 0
            const title = projectTabTitle(project, working)
            const target = activeWorkspace(project)
            return (
              <div
                className={`project-tab${active ? ' active' : ''}`}
                key={project.id}
                title={title}
              >
                <button
                  type="button"
                  className="project-tab-main hvir-button"
                  aria-current={active ? 'page' : undefined}
                  aria-label={projectTabLabel(project, actionable, working)}
                  disabled={busy || !target}
                  onClick={() => target && onSwitch(project.id, target.id)}
                  title={title}
                >
                  <strong className={showWorking ? 'project-name-working' : undefined}>
                    {project.displayName}
                    {agentReports.some(
                      (report) =>
                        report.unread &&
                        project.workspaces.some(
                          (workspace) => workspace.id === report.workspace,
                        ),
                    ) ? (
                      <small
                        className="hvir-meta agent-report-badge"
                        aria-label="Unread agent report"
                      >
                        Agent
                      </small>
                    ) : null}
                  </strong>
                  {remote && !active ? (
                    <RemoteConnectionBadge
                      state={project.connectionState}
                      hostLabel={`ssh:${project.registeredRoot.hostId}`}
                      compact
                    />
                  ) : null}
                  {actionable > 0 ? <AttentionCount count={actionable} /> : null}
                </button>
                {remote && active ? (
                  <button
                    type="button"
                    className="project-connection-trigger hvir-button"
                    disabled={busy}
                    aria-haspopup="dialog"
                    aria-expanded={connectionMenu?.projectId === project.id}
                    aria-label={`Connection controls for ssh:${project.registeredRoot.hostId} · ${connectionStateLabel(project.connectionState)}`}
                    title="Connection controls"
                    onClick={(event) => {
                      if (connectionMenu?.projectId === project.id) {
                        setConnectionMenu(undefined)
                        return
                      }
                      const bounds = event.currentTarget.getBoundingClientRect()
                      setConnectionMenu({
                        projectId: project.id,
                        left: Math.max(8, Math.min(bounds.left, window.innerWidth - 248)),
                        top: bounds.bottom + 4,
                      })
                    }}
                  >
                    <RemoteConnectionBadge
                      state={project.connectionState}
                      hostLabel={`ssh:${project.registeredRoot.hostId}`}
                      compact
                    />
                    <span className="project-connection-chevron" aria-hidden="true">
                      ▾
                    </span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="project-close hvir-button"
                  disabled={busy || state.projects.length <= 1}
                  onClick={() => setCloseProjectId(project.id)}
                  aria-label={`Close project ${project.displayName}`}
                  title={
                    state.projects.length <= 1
                      ? 'Register another project before closing this one'
                      : `Close project ${project.displayName}`
                  }
                >
                  <span aria-hidden="true">×</span>
                </button>
              </div>
            )
          })}
          <button
            type="button"
            className="project-add hvir-button"
            aria-label="Register project"
            title="Register project"
            disabled={busy}
            onClick={onAdd}
          >
            +
          </button>
          <WorkbenchHealthControl />
          <button
            type="button"
            className="theme-toggle hvir-button"
            aria-label={`Use ${theme === 'dark' ? 'light' : 'dark'} theme`}
            title={`Use ${theme === 'dark' ? 'light' : 'dark'} theme`}
            onClick={() => onTheme(theme === 'dark' ? 'light' : 'dark')}
          >
            <span aria-hidden="true">{theme === 'dark' ? '☼' : '☾'}</span>
          </button>
          <button
            type="button"
            className="settings-toggle hvir-button"
            aria-label="Open settings"
            title="Settings"
            onClick={onSettings}
          >
            <span aria-hidden="true">⚙</span>
          </button>
          <span className="projects-bar-spacer" />
        </nav>
        {activeProject && showWorkspacesBar && workspaceActive ? (
          <nav
            className="workspaces-bar"
            aria-label="Workspaces"
            data-diagnostic-capture="project-navigation"
          >
            {openWorkspaces.map((workspace) => (
              <div
                className={`workspace-tab${workspaceActive && workspace.id === state.activeWorkspaceId ? ' active' : ''}${workspace.missing ? ' missing' : ''}`}
                key={workspace.id}
                title={workspaceStatusTitle(workspace)}
                onMouseDown={(event) => {
                  if (canCloseWorkspace(workspace)) {
                    guardMiddleClickClosePointerDown(event)
                  }
                }}
                onAuxClick={(event) => {
                  if (!canCloseWorkspace(workspace)) return
                  closeOnMiddleClick(event, () =>
                    requestWorkspaceClose(activeProject.id, workspace),
                  )
                }}
              >
                <button
                  type="button"
                  disabled={busy || workspace.missing}
                  onClick={() => onSwitch(activeProject.id, workspace.id)}
                  title={workspaceStatusTitle(workspace)}
                  className="hvir-button"
                >
                  <span>{workspace.name}</span>
                  {agentReports.some(
                    (report) => report.unread && report.workspace === workspace.id,
                  ) ? (
                    <small
                      className="hvir-meta agent-report-badge"
                      aria-label="Unread agent report"
                    >
                      Agent
                    </small>
                  ) : null}
                  {workspace.main ? <small>project root</small> : null}
                  {workspace.prunableReason ? <small>prunable</small> : null}
                  {workspaceActionableAttention(workspace.id, rollups) > 0 ? (
                    <AttentionCount
                      count={workspaceActionableAttention(workspace.id, rollups)}
                    />
                  ) : null}
                </button>
                {!workspace.missing ? (
                  <button
                    type="button"
                    className="workspace-close hvir-button"
                    disabled={!canCloseWorkspace(workspace)}
                    onClick={() => requestWorkspaceClose(activeProject.id, workspace)}
                    aria-label={`Close workspace ${workspace.name}`}
                    title={
                      workspace.id === state.activeWorkspaceId
                        ? 'Select another workspace before closing this one'
                        : `Close workspace ${workspace.name}`
                    }
                  >
                    <span aria-hidden="true">×</span>
                  </button>
                ) : !workspace.prunableReason ? (
                  <button
                    type="button"
                    className="workspace-dismiss hvir-button"
                    disabled={busy}
                    onClick={() => onDismiss(activeProject.id, workspace.id)}
                    aria-label={`Dismiss removed workspace ${workspace.name}`}
                    title="Forget removed worktree from hvir"
                  >
                    ×
                  </button>
                ) : null}
              </div>
            ))}
            <div className="workspaces-actions">
              {statusError ? (
                <span className="workspace-status-error" title={statusError}>
                  {statusError}
                </span>
              ) : null}
              {prunable.length > 0 ? (
                <button
                  type="button"
                  className="workspaces-prune hvir-button"
                  disabled={busy || activeProject.connectionState !== 'connected'}
                  onClick={() => setPruneProjectId(activeProject.id)}
                  title="Remove Git's stale worktree administrative records"
                >
                  Prune {prunable.length}
                </button>
              ) : null}
              {closedWorkspaces.length > 0 ? (
                <button
                  type="button"
                  className="workspaces-catalog hvir-button"
                  disabled={busy}
                  onClick={() => setCatalogProjectId(activeProject.id)}
                >
                  Worktrees {closedWorkspaces.length}
                </button>
              ) : null}
              <button
                type="button"
                className="workspaces-refresh hvir-button"
                disabled={busy || activeProject.connectionState !== 'connected'}
                onClick={() => onRefresh(activeProject.id)}
              >
                Refresh
              </button>
            </div>
          </nav>
        ) : null}
      </header>
      {connectionProject ? (
        <>
          <div
            className="project-connection-backdrop"
            aria-hidden="true"
            onMouseDown={() => setConnectionMenu(undefined)}
          />
          <section
            ref={connectionMenuRef}
            className="project-connection-menu"
            role="dialog"
            aria-modal="true"
            aria-label={`Connection controls for ssh:${connectionProject.registeredRoot.hostId}`}
            tabIndex={-1}
            style={{ left: connectionMenu?.left, top: connectionMenu?.top }}
          >
            <header>
              <strong>ssh:{connectionProject.registeredRoot.hostId}</strong>
              <span>{connectionStateLabel(connectionProject.connectionState)}</span>
            </header>
            <small>{watchTierLabel(watchTier)}</small>
            {statusError ? <p className="error">{statusError}</p> : null}
            <div className="project-connection-actions">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setConnectionMenu(undefined)
                  onChangeConnection()
                }}
                className="hvir-button"
              >
                Change
              </button>
              <button
                type="button"
                disabled={
                  busy ||
                  (connectionProject.connectionState !== 'connected' &&
                    connectionProject.connectionState !== 'disconnected' &&
                    connectionProject.connectionState !== 'failed')
                }
                onClick={() => {
                  setConnectionMenu(undefined)
                  if (
                    connectionProject.connectionState === 'disconnected' ||
                    connectionProject.connectionState === 'failed'
                  ) {
                    onReconnect()
                  } else {
                    onDisconnect()
                  }
                }}
                className="hvir-button"
              >
                {busy
                  ? 'Working…'
                  : connectionProject.connectionState === 'disconnected' ||
                      connectionProject.connectionState === 'failed'
                    ? 'Reconnect'
                    : 'Disconnect'}
              </button>
            </div>
          </section>
        </>
      ) : null}
      {pruneProject && pruneTargets.length > 0 ? (
        <PruneWorktreesDialog
          project={pruneProject}
          workspaces={pruneTargets}
          busy={busy}
          onCancel={() => setPruneProjectId(undefined)}
          onConfirm={() => {
            setPruneProjectId(undefined)
            onPrune(pruneProject.id)
          }}
        />
      ) : null}
      {closeProject ? (
        <CloseProjectDialog
          project={closeProject}
          busy={busy}
          onCancel={() => setCloseProjectId(undefined)}
          onConfirm={() => {
            setCloseProjectId(undefined)
            onCloseProject(closeProject.id)
          }}
        />
      ) : null}
      {catalogProject && catalogWorkspaces.length > 0 ? (
        <ClosedWorktreesDialog
          project={catalogProject}
          workspaces={catalogWorkspaces}
          busy={busy}
          onCancel={() => setCatalogProjectId(undefined)}
          onReopen={(workspaceId) => {
            setCatalogProjectId(undefined)
            onReopenWorkspace(catalogProject.id, workspaceId)
          }}
          onDismiss={(workspaceId) => onDismiss(catalogProject.id, workspaceId)}
        />
      ) : null}
      {closeWorkspace && closeWorkspaceRequest ? (
        <CloseWorkspaceDialog
          workspace={closeWorkspace}
          plan={closeWorkspaceRequest.plan}
          busy={busy}
          onCancel={() => setCloseWorkspaceRequest(undefined)}
          onConfirm={() => {
            setCloseWorkspaceRequest(undefined)
            onCloseWorkspace(
              closeWorkspaceRequest.projectId,
              closeWorkspaceRequest.workspaceId,
              closeWorkspaceRequest.plan,
              true,
            )
          }}
        />
      ) : null}
    </>
  )
}

function CloseProjectDialog({
  project,
  busy,
  onCancel,
  onConfirm,
}: {
  readonly project: RegisteredProjectState
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}): ReactElement {
  const remote = project.registeredRoot.hostId !== 'local'
  return (
    <ConfirmationDialog
      labelledBy="close-project-title"
      actions={[
        { label: 'Cancel', kind: 'cancel', onSelect: onCancel },
        {
          label: 'Close project',
          kind: 'destructive',
          onSelect: onConfirm,
        },
      ]}
      busy={busy}
      className="close-project-dialog"
    >
      <h2 id="close-project-title">Close {project.displayName}?</h2>
      <p>
        {remote
          ? 'This removes the project from hvir and detaches its local terminal views. Surviving or unresolved remote SSH sessions remain running on the remote host and stay reachable in Sessions until explicitly terminated or abandoned. Files, Git branches, and worktrees are not changed.'
          : 'This removes the project from hvir and closes its live terminals. Files, Git branches, and worktrees are not changed.'}
      </p>
      <code>{displayHostPath(project.registeredRoot)}</code>
      <p className="dialog-note">
        {remote
          ? 'Re-registering this project restores access to its workspaces, and unresolved SSH sessions remain manageable from Sessions.'
          : 'Terminal recovery metadata is retained, so re-registering this project can restore its sessions.'}
      </p>
    </ConfirmationDialog>
  )
}

function AttentionCount({ count }: { readonly count: number }): ReactElement {
  const label = actionableTerminalLabel(count)
  return (
    <span className="terminal-attention-count" aria-label={label} title={label}>
      <span aria-hidden="true">!</span>
      {count}
    </span>
  )
}

function projectTabTitle(project: RegisteredProjectState, working: number): string {
  return [
    project.registeredRoot.path,
    project.connectionState,
    working > 0 ? workingTerminalLabel(working) : undefined,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ')
}

function projectTabLabel(
  project: RegisteredProjectState,
  actionable: number,
  working: number,
): string {
  const remote = project.registeredRoot.hostId !== 'local'
  return [
    project.displayName,
    remote ? `ssh:${project.registeredRoot.hostId}` : undefined,
    remote ? connectionStateLabel(project.connectionState) : undefined,
    actionable > 0 ? actionableTerminalLabel(actionable) : undefined,
    working > 0 ? workingTerminalLabel(working) : undefined,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ')
}

function actionableTerminalLabel(count: number): string {
  return `${count} terminal${count === 1 ? '' : 's'} needing attention`
}

function workingTerminalLabel(count: number): string {
  return `${count} terminal${count === 1 ? '' : 's'} working`
}

function PruneWorktreesDialog({
  project,
  workspaces,
  busy,
  onCancel,
  onConfirm,
}: {
  readonly project: RegisteredProjectState
  readonly workspaces: readonly WorkspaceState[]
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}): ReactElement {
  return (
    <ConfirmationDialog
      labelledBy="worktree-prune-title"
      actions={[
        { label: 'Cancel', kind: 'cancel', onSelect: onCancel },
        {
          label: 'Prune stale records',
          kind: 'destructive',
          onSelect: onConfirm,
        },
      ]}
      busy={busy}
      className="worktree-prune-dialog"
    >
      <h2 id="worktree-prune-title">
        Prune {workspaces.length} stale worktree
        {workspaces.length === 1 ? '' : 's'}?
      </h2>
      <p>
        Git will remove stale administrative records from {project.displayName}. It will
        not delete existing worktree directories.
      </p>
      <div className="worktree-prune-list">
        {workspaces.map((workspace) => (
          <div key={workspace.id}>
            <code>{displayHostPath(workspace.root)}</code>
            <small>
              {workspace.prunableReason}
              {workspace.head ? ` · HEAD ${workspace.head.slice(0, 8)}` : ''}
            </small>
          </div>
        ))}
      </div>
      <p className="worktree-prune-warning">
        A detached commit without another reference may eventually become eligible for Git
        garbage collection.
      </p>
    </ConfirmationDialog>
  )
}

function workspaceStatusTitle(workspace: WorkspaceState): string {
  if (workspace.prunableReason) {
    return `${workspace.root.path}\nGit reports this worktree as prunable: ${workspace.prunableReason}`
  }
  if (workspace.missing) {
    return `${workspace.root.path}\nThis worktree was absent from Git's last successful discovery.`
  }
  return workspace.root.path
}

function watchTierLabel(watchTier: HostWatchTier): string {
  if (watchTier === 'inotify') return 'File watching: inotify'
  if (watchTier === 'native') return 'File watching: native'
  return 'File watching: polling'
}

function activeWorkspace(project: RegisteredProjectState) {
  return (
    project.workspaces.find(
      (workspace) =>
        workspace.id === project.activeWorkspaceId &&
        !workspace.missing &&
        !workspace.closed,
    ) ?? project.workspaces.find((workspace) => !workspace.missing && !workspace.closed)
  )
}
