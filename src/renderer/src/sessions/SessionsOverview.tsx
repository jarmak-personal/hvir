import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from 'react'

import { SessionRenameTarget } from '../terminal/SessionRenameTarget'
import type {
  ProjectState,
  SessionsLivePtyQualifier,
  SessionsOpenUnavailableReason,
  SessionsProjectionRow,
  SessionsTerminalHandle,
  SessionsWorkspaceQualifier,
} from '../../../shared'
import type { SessionsCommandPort } from './sessions-command-port'
import { SessionsProjectLaunchers } from './SessionsProjectLaunchers'
import { SessionsLaunchDialog } from './SessionsLaunchDialog'
import { useSessionsLaunch } from './use-sessions-launch'
import { SessionsOverviewCard } from './SessionsOverviewCard'
import { SessionsOverviewNotice } from './SessionsOverviewNotice'
import { SessionsCollectionToolbar } from './SessionsCollectionToolbar'
import { SessionsTerminalDetail } from './SessionsTerminalDetail'
import type { SessionsProjectionCoordinator } from './sessions-projection-coordinator'
import { sessionsTerminalOverlayOrigin } from './sessions-terminal-overlay'
import {
  sessionsTerminalSurfaceEligible,
  type SessionsTerminalSurfacePort,
} from './sessions-terminal-surface'
import { useSessionsForeground } from './use-sessions-foreground'
import { useSessionsPersistentCommands } from './use-sessions-persistent-commands'
import { useSessionsTerminalDetail } from './use-sessions-terminal-detail'
import {
  DEFAULT_SESSIONS_OVERVIEW_POLICY,
  SESSIONS_OVERVIEW_PAGE_SIZE,
  sessionsOverviewFocusFallback,
  sessionsOverviewCardIdentity,
  sessionsOverviewGroups,
  sessionsOverviewPage,
  sessionsOverviewPolicyLabel,
  sessionsOverviewRows,
  sessionsOverviewWorkspaces,
  sessionsPersistentCardActions,
  type SessionsOverviewPolicy,
} from './sessions-overview-model'

interface SessionsOverviewProps {
  readonly commands?: SessionsCommandPort
  readonly projection: SessionsProjectionCoordinator
  readonly surface: SessionsTerminalSurfacePort
  readonly onOpened: (state: ProjectState) => void
  readonly onFocusOpened: (
    handle: SessionsTerminalHandle,
    workspaceQualifier: SessionsWorkspaceQualifier,
    livePty: SessionsLivePtyQualifier,
  ) => Promise<boolean>
  readonly onOpenFailed: (message: string) => void
}

export function SessionsOverview({
  commands,
  projection,
  surface,
  onOpened,
  onFocusOpened,
  onOpenFailed,
}: SessionsOverviewProps): ReactElement {
  const source = projection
  const foreground = useSessionsForeground()
  const snapshot = useSyncExternalStore(
    source.subscribe,
    source.snapshot,
    source.snapshot,
  )
  const { controller: detail, state: detailState } = useSessionsTerminalDetail({
    surface,
    snapshot,
    foreground,
  })
  const [startedHandle, setStartedHandle] = useState<SessionsTerminalHandle>()
  const launch = useSessionsLaunch(commands, snapshot, foreground, setStartedHandle)
  useEffect(() => {
    if (!foreground) {
      setStartedHandle(undefined)
      return
    }
    if (!startedHandle) return
    const row = snapshot.rows.find((candidate) => candidate.handle === startedHandle)
    if (!row) return
    if (row.lifecycle === 'live') {
      detail.open(row, snapshot, foreground)
      setStartedHandle(undefined)
    } else if (row.lifecycle === 'stopped' || row.lifecycle === 'unavailable') {
      setFeedback(
        'The new session could not be started. Check its workspace for details.',
      )
      setStartedHandle(undefined)
    }
  }, [detail, foreground, snapshot, startedHandle])
  const [policy, setPolicy] = useState<SessionsOverviewPolicy>(
    DEFAULT_SESSIONS_OVERVIEW_POLICY,
  )
  const [selected, setSelected] = useState<SessionsTerminalHandle>()
  const [feedback, setFeedback] = useState<string>()
  const [opening, setOpening] = useState<SessionsTerminalHandle>()
  const persistent = useSessionsPersistentCommands({
    commands,
    snapshot,
    foreground,
    onAttachedForInteract: setStartedHandle,
    onFeedback: setFeedback,
  })
  const { releaseInteractDemand } = persistent
  const detailOrigin = useRef<ReturnType<typeof sessionsTerminalOverlayOrigin>>(undefined)
  useEffect(() => {
    const activeDetail =
      detailState.status === 'resolving' || detailState.status === 'ready'
    if (!activeDetail && !startedHandle) {
      releaseInteractDemand()
    }
  }, [detailState.status, releaseInteractDemand, startedHandle])
  const [pageIndex, setPageIndex] = useState(0)
  const previousOrder = useRef<readonly SessionsTerminalHandle[]>([])
  const pendingFocus = useRef<SessionsTerminalHandle | undefined>(undefined)
  const rowElements = useRef(new Map<SessionsTerminalHandle, HTMLElement>())
  const collectionControl = useRef<HTMLButtonElement>(null)
  const openGeneration = useRef(0)

  useEffect(() => {
    if (!foreground) return
    const release = source.acquire()
    return release
  }, [foreground, source])
  useEffect(() => {
    if (foreground) return
    openGeneration.current += 1
    rowElements.current.clear()
    setOpening(undefined)
    detailOrigin.current = undefined
    setFeedback(undefined)
    pendingFocus.current = undefined
  }, [foreground])
  useEffect(
    () => () => {
      openGeneration.current += 1
    },
    [],
  )

  const allGroups = useMemo(
    () =>
      sessionsOverviewGroups(snapshot.rows, policy, commands ? snapshot.workspaces : []),
    [commands, policy, snapshot.rows, snapshot.workspaces],
  )
  const rows = useMemo(() => sessionsOverviewRows(allGroups), [allGroups])
  const handles = useMemo(() => rows.map((row) => row.handle), [rows])
  const page = useMemo(
    () => sessionsOverviewPage(allGroups, pageIndex),
    [allGroups, pageIndex],
  )
  useEffect(() => {
    if (!foreground || snapshot.status !== 'available') return
    if (page.pageIndex !== pageIndex) setPageIndex(page.pageIndex)
  }, [foreground, page.pageIndex, pageIndex, snapshot.status])
  useEffect(() => {
    if (!foreground || snapshot.status !== 'available') return
    const selectedDisappeared = selected !== undefined && !handles.includes(selected)
    const next = sessionsOverviewFocusFallback(previousOrder.current, handles, selected)
    previousOrder.current = handles
    const nextIndex = next ? handles.indexOf(next) : -1
    if (nextIndex >= 0) {
      const nextPage = Math.floor(nextIndex / SESSIONS_OVERVIEW_PAGE_SIZE)
      if (nextPage !== pageIndex) setPageIndex(nextPage)
    }
    if (next !== selected) {
      setSelected(next)
    }
    if (selectedDisappeared && document.activeElement === document.body) {
      if (next) pendingFocus.current = next
      else collectionControl.current?.focus()
    }
  }, [foreground, handles, pageIndex, selected, snapshot.status])
  useEffect(() => {
    const handle = pendingFocus.current
    if (!handle || !page.rows.some((row) => row.handle === handle)) return
    pendingFocus.current = undefined
    rowElements.current.get(handle)?.focus()
  }, [page.rows])
  useLayoutEffect(() => {
    if (detailState.status !== 'inactive') return
    const handle = pendingFocus.current
    if (!handle) return
    pendingFocus.current = undefined
    const row = rowElements.current.get(handle)
    if (row) row.focus()
    else collectionControl.current?.focus()
  }, [detailState.status])

  const updatePolicy = <K extends keyof SessionsOverviewPolicy>(
    key: K,
    value: SessionsOverviewPolicy[K],
  ): void => {
    setPolicy((current) => ({ ...current, [key]: value }))
    setSelected(undefined)
    setPageIndex(0)
    setFeedback(undefined)
  }

  const open = useCallback(
    async (row: SessionsProjectionRow): Promise<void> => {
      if (opening) return
      const captured = source.snapshot()
      const generation = (openGeneration.current += 1)
      setOpening(row.handle)
      setFeedback('Opening exact terminal…')
      try {
        const result = await window.hvir.invoke('sessions:open', {
          demandGeneration: captured.demandGeneration,
          sourceRevision: captured.sourceRevision,
          handle: row.handle,
          projectId: row.project.id,
          workspaceId: row.workspace.id,
          workspaceQualifier: row.workspace.qualifier,
          livePty: row.livePty,
        })
        if (generation !== openGeneration.current) return
        if (result.outcome === 'unavailable') {
          setFeedback(
            openUnavailableMessage(
              source.snapshot().revision !== captured.revision
                ? 'stale-projection'
                : result.reason,
            ),
          )
          return
        }
        onOpened(result.state)
        const focused = await onFocusOpened(
          result.handle,
          result.workspaceQualifier,
          result.livePty,
        )
        if (!focused)
          onOpenFailed('The exact terminal changed before it could receive focus')
      } catch {
        if (generation === openGeneration.current) {
          setFeedback('The exact terminal could not be opened')
        }
      } finally {
        if (generation === openGeneration.current) setOpening(undefined)
      }
    },
    [onFocusOpened, onOpenFailed, onOpened, opening, source],
  )

  const openDetailWorkspace = useCallback((): void => {
    const handle = detail.selectedHandle()
    if (handle) pendingFocus.current = handle
    releaseInteractDemand()
    detail.close()
    detailOrigin.current = undefined
    if (!handle) {
      setFeedback(openUnavailableMessage('session-unavailable'))
      return
    }
    const row = source.snapshot().rows.find((candidate) => candidate.handle === handle)
    if (!row) {
      setFeedback(openUnavailableMessage('session-unavailable'))
      return
    }
    void open(row)
  }, [detail, open, releaseInteractDemand, source])

  const moveFocus = (
    event: ReactKeyboardEvent<HTMLElement>,
    row: SessionsProjectionRow,
  ): void => {
    if (event.target !== event.currentTarget) return
    const index = handles.indexOf(row.handle)
    const nextIndex =
      event.key === 'ArrowDown'
        ? Math.min(index + 1, handles.length - 1)
        : event.key === 'ArrowUp'
          ? Math.max(index - 1, 0)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? handles.length - 1
              : undefined
    if (nextIndex === undefined) return
    event.preventDefault()
    const next = handles[nextIndex]
    if (!next) return
    setSelected(next)
    const nextPage = Math.floor(nextIndex / SESSIONS_OVERVIEW_PAGE_SIZE)
    if (nextPage === page.pageIndex) rowElements.current.get(next)?.focus()
    else {
      pendingFocus.current = next
      setPageIndex(nextPage)
    }
  }

  const showPage = (nextPage: number): void => {
    const next = sessionsOverviewPage(allGroups, nextPage)
    const target = next.rows[0]
    setPageIndex(next.pageIndex)
    if (!target) return
    setSelected(target.handle)
    pendingFocus.current = target.handle
  }

  const policyLabel = sessionsOverviewPolicyLabel(policy)
  const detailActive = detailState.status !== 'inactive'
  const emptyNotice = (
    <SessionsOverviewNotice
      title={snapshot.rows.length === 0 ? 'No hvir sessions' : 'No sessions match'}
      detail={
        snapshot.rows.length === 0
          ? commands
            ? 'Start a session from a project header.'
            : 'Start a terminal from a workspace to see it here.'
          : policyLabel
      }
      action={
        snapshot.rows.length > 0 ? (
          <button
            type="button"
            onClick={() => {
              setPolicy(DEFAULT_SESSIONS_OVERVIEW_POLICY)
              setSelected(undefined)
              setPageIndex(0)
              setFeedback(undefined)
            }}
            className="hvir-button"
          >
            Reset filters
          </button>
        ) : undefined
      }
    />
  )
  return (
    <>
      <main
        className={
          `sessions-overview${detailActive ? ' detail-active' : ''}` + ' hvir-panel'
        }
        aria-label={detailActive ? undefined : 'Sessions'}
        aria-hidden={detailActive || undefined}
        inert={detailActive || undefined}
      >
        <SessionsCollectionToolbar
          policy={policy}
          collectionControl={collectionControl}
          onFilter={(value) => updatePolicy('filter', value)}
          onGroup={(value) => updatePolicy('group', value)}
          onSort={(value) => updatePolicy('sort', value)}
        />
        {commands && policy.group === 'none' && snapshot.status === 'available' ? (
          <SessionsProjectLaunchers
            workspaces={snapshot.workspaces}
            onNew={launch.open}
          />
        ) : null}
        {feedback ? (
          <p className="sessions-feedback" role="status">
            {feedback}
          </p>
        ) : null}
        {!foreground ? (
          <SessionsOverviewNotice
            title="Updates paused"
            detail="Focus hvir to refresh Sessions."
          />
        ) : snapshot.status === 'pending' ? (
          <SessionsOverviewNotice
            title="Loading sessions"
            detail="Reading the current hvir-owned session projection."
          />
        ) : snapshot.status === 'unavailable' ? (
          <SessionsOverviewNotice
            title="Sessions unavailable"
            detail="The current projection could not be read."
            action={
              <button
                type="button"
                onClick={() => source.retry()}
                className="hvir-button"
              >
                Retry
              </button>
            }
          />
        ) : snapshot.status === 'available' &&
          rows.length === 0 &&
          allGroups.length === 0 ? (
          emptyNotice
        ) : (
          <>
            {rows.length === 0 ? emptyNotice : null}
            <nav className="sessions-pagination" aria-label="Sessions pages">
              <p aria-live="polite">
                {page.totalRows === 0
                  ? '0 sessions'
                  : `Showing ${page.start + 1}–${page.end} of ${page.totalRows} sessions`}
              </p>
              {page.pageCount > 1 ? (
                <div>
                  <button
                    type="button"
                    disabled={page.pageIndex === 0}
                    onClick={() => showPage(page.pageIndex - 1)}
                    className="hvir-button"
                  >
                    Previous page
                  </button>
                  <span>
                    Page {page.pageIndex + 1} of {page.pageCount}
                  </span>
                  <button
                    type="button"
                    disabled={page.pageIndex + 1 >= page.pageCount}
                    onClick={() => showPage(page.pageIndex + 1)}
                    className="hvir-button"
                  >
                    Next page
                  </button>
                </div>
              ) : null}
            </nav>
            <div className="sessions-groups" role="list" aria-label="hvir sessions">
              {page.groups.map((group, groupIndex) => {
                const headingId = group.label ? `sessions-group-${groupIndex}` : undefined
                const sections =
                  policy.group === 'workspace'
                    ? sessionsOverviewWorkspaces(group.rows)
                    : [{ key: group.key, rows: group.rows }]
                return (
                  <section
                    className={`sessions-group${group.label ? '' : ' ungrouped'}`}
                    key={group.key}
                    aria-labelledby={headingId}
                  >
                    {group.label ? (
                      <header className="sessions-project-header">
                        <h2 id={headingId}>{group.label}</h2>
                        <span>
                          {group.rows.length}{' '}
                          {group.rows.length === 1 ? 'session' : 'sessions'}
                        </span>
                        {(group.project?.host.kind ?? group.rows[0]?.host.kind) ===
                        'ssh' ? (
                          <span
                            className="sessions-project-host"
                            title={group.project?.host.label ?? group.rows[0]?.host.label}
                          >
                            SSH
                          </span>
                        ) : null}
                        {commands && group.project ? (
                          <button
                            type="button"
                            onClick={() =>
                              launch.open(
                                group.project!.projectId,
                                group.project!.projectName,
                              )
                            }
                            className="hvir-button"
                          >
                            New session
                          </button>
                        ) : null}
                      </header>
                    ) : null}
                    {sections.map((section) => (
                      <div className="sessions-workspace" key={section.key}>
                        {'label' in section ? (
                          <h3 className="sessions-worktree-heading">
                            <svg
                              className="sessions-branch-icon"
                              viewBox="0 0 24 24"
                              aria-hidden="true"
                            >
                              <circle cx="6" cy="4" r="2" />
                              <circle cx="6" cy="20" r="2" />
                              <circle cx="18" cy="6" r="2" />
                              <path d="M6 6v12M18 8v2a6 6 0 0 1-6 6H6" />
                            </svg>
                            {section.label}
                          </h3>
                        ) : null}
                        <div className="sessions-grid">
                          {section.rows.map((row) => {
                            const isSelected = selected === row.handle
                            const liveTerminal = sessionsTerminalSurfaceEligible(row)
                            const persistentActions = sessionsPersistentCardActions(row)
                            const cardIdentity = sessionsOverviewCardIdentity(
                              row,
                              policy.group,
                            )
                            return (
                              <SessionRenameTarget
                                key={row.handle}
                                id={row.handle}
                                customName={row.customName}
                                nameRevision={row.nameRevision}
                              >
                                <article
                                  className={
                                    `session-card${isSelected ? ' selected' : ''}` +
                                    ' hvir-row'
                                  }
                                  role="listitem"
                                  aria-current={isSelected ? 'true' : undefined}
                                  aria-label={cardIdentity.accessibleName}
                                  data-persistent-state={row.persistence?.state}
                                  data-hvir-smoke-session={
                                    typeof __HVIR_SMOKE_BUILD__ !== 'undefined' &&
                                    __HVIR_SMOKE_BUILD__
                                      ? row.handle
                                      : undefined
                                  }
                                  tabIndex={isSelected ? 0 : -1}
                                  ref={(element) => {
                                    if (element)
                                      rowElements.current.set(row.handle, element)
                                    else rowElements.current.delete(row.handle)
                                  }}
                                  onFocus={() => setSelected(row.handle)}
                                  onClick={() => setSelected(row.handle)}
                                  onKeyDown={(event) => {
                                    if (
                                      event.key === 'Enter' &&
                                      event.target === event.currentTarget
                                    ) {
                                      event.preventDefault()
                                      if (liveTerminal) void open(row)
                                      return
                                    }
                                    moveFocus(event, row)
                                  }}
                                >
                                  <SessionsOverviewCard
                                    row={row}
                                    group={policy.group}
                                    opening={opening === row.handle}
                                    pendingAction={
                                      persistent.pendingHandle === row.handle
                                        ? persistent.pendingAction
                                        : undefined
                                    }
                                    confirmAbandon={
                                      persistent.confirmAbandonHandle === row.handle
                                    }
                                    onOpen={
                                      liveTerminal ? () => void open(row) : undefined
                                    }
                                    onInteract={
                                      liveTerminal
                                        ? () => {
                                            detailOrigin.current =
                                              sessionsTerminalOverlayOrigin(
                                                rowElements.current.get(row.handle),
                                              )
                                            detail.open(
                                              row,
                                              source.snapshot(),
                                              foreground,
                                            )
                                          }
                                        : persistentActions.canInteractPersistent &&
                                            commands?.interactPersistent
                                          ? () => {
                                              detailOrigin.current =
                                                sessionsTerminalOverlayOrigin(
                                                  rowElements.current.get(row.handle),
                                                )
                                              persistent.interact(row)
                                            }
                                          : undefined
                                    }
                                    onReconnect={
                                      persistentActions.canReconnect &&
                                      commands?.reconnectPersistent
                                        ? () => persistent.reconnect(row)
                                        : undefined
                                    }
                                    onRetryTermination={
                                      persistentActions.canRetryTermination &&
                                      commands?.resolvePersistentTermination
                                        ? () =>
                                            persistent.resolveTermination(row, 'retry')
                                        : undefined
                                    }
                                    onTerminateRemote={
                                      persistentActions.canTerminateRemote &&
                                      commands?.resolvePersistentTermination
                                        ? () =>
                                            persistent.resolveTermination(row, 'retry')
                                        : undefined
                                    }
                                    onRequestAbandon={
                                      persistentActions.canAbandon &&
                                      commands?.resolvePersistentTermination
                                        ? () => persistent.requestAbandon(row.handle)
                                        : undefined
                                    }
                                    onConfirmAbandon={
                                      persistentActions.canAbandon &&
                                      commands?.resolvePersistentTermination
                                        ? () =>
                                            persistent.resolveTermination(row, 'abandon')
                                        : undefined
                                    }
                                    onCancelAbandon={persistent.cancelAbandon}
                                  />
                                </article>
                              </SessionRenameTarget>
                            )
                          })}
                        </div>
                      </div>
                    ))}
                  </section>
                )
              })}
            </div>
          </>
        )}
      </main>
      {detailState.status !== 'inactive' ? (
        <SessionsTerminalDetail
          commands={commands}
          row={snapshot.rows.find((row) => row.handle === detail.selectedHandle())}
          snapshot={snapshot}
          foreground={foreground}
          controller={detail}
          state={detailState}
          origin={detailOrigin.current}
          onBack={() => {
            pendingFocus.current = detail.selectedHandle()
            releaseInteractDemand()
            detail.close()
            detailOrigin.current = undefined
          }}
          onOpenWorkspace={openDetailWorkspace}
          onReconnect={
            commands?.interactPersistent
              ? (targetRow) => persistent.interact(targetRow)
              : undefined
          }
          reconnecting={
            persistent.pendingHandle !== undefined &&
            persistent.pendingHandle === detail.selectedHandle()
          }
        />
      ) : null}
      {launch.menu ? (
        <SessionsLaunchDialog
          projectName={launch.menu.projectName}
          choices={launch.menu.choices}
          busy={launch.busy}
          feedback={launch.feedback}
          onStart={launch.start}
          onRefresh={launch.refresh}
          onCancel={launch.cancel}
        />
      ) : null}
    </>
  )
}

function openUnavailableMessage(reason: SessionsOpenUnavailableReason): string {
  switch (reason) {
    case 'stale-projection':
      return 'Sessions changed. Review the refreshed row before opening it.'
    case 'session-unavailable':
      return 'This session is no longer available.'
    case 'workspace-unavailable':
      return 'The owning workspace is not available.'
    case 'connection-unavailable':
      return 'The host is disconnected. Reconnect from the workspace before opening it.'
    case 'terminal-unavailable':
      return 'This session does not have the same live terminal anymore.'
  }
}
