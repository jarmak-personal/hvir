import type {
  SessionsFact,
  SessionsProjectionRow,
  SessionsTerminalHandle,
  SessionsWorkspaceProjection,
} from '../../../shared'

export type SessionsOverviewFilter =
  'all' | 'harnesses' | 'shells' | 'attention' | 'working'
export type SessionsOverviewGroup = 'project' | 'workspace' | 'none'
export type SessionsOverviewSort = 'priority' | 'title' | 'project'

export interface SessionsOverviewPolicy {
  readonly filter: SessionsOverviewFilter
  readonly group: SessionsOverviewGroup
  readonly sort: SessionsOverviewSort
}

export interface SessionsOverviewGroupModel {
  readonly key: string
  readonly project?: SessionsWorkspaceProjection
  readonly label?: string
  readonly rows: readonly SessionsProjectionRow[]
}

export const SESSIONS_OVERVIEW_PAGE_SIZE = 40

export interface SessionsOverviewPageModel {
  readonly pageIndex: number
  readonly pageCount: number
  readonly start: number
  readonly end: number
  readonly totalRows: number
  readonly groups: readonly SessionsOverviewGroupModel[]
  readonly rows: readonly SessionsProjectionRow[]
}

export type SessionsOverviewCardFactTone =
  'available' | 'actionable' | 'pending' | 'stale'

export interface SessionsOverviewCardFact {
  readonly label: string
  readonly value: string
  readonly tone: SessionsOverviewCardFactTone
}

export interface SessionsOverviewCardFacts {
  readonly facts: readonly SessionsOverviewCardFact[]
}

export interface SessionsOverviewCardIdentity {
  readonly label: string
  readonly title: string
  readonly accessibleName: string
}

export const DEFAULT_SESSIONS_OVERVIEW_POLICY: SessionsOverviewPolicy = {
  filter: 'all',
  group: 'workspace',
  sort: 'priority',
}

/** Combines projected provider and title facts without duplicating an existing prefix. */
export function sessionsOverviewCardIdentity(
  row: SessionsProjectionRow,
  group: SessionsOverviewGroup,
): SessionsOverviewCardIdentity {
  const kind = row.provider.kind === 'agent' ? 'session' : 'terminal'
  const sourceTitle = row.title.trim() || `${row.provider.name} ${kind}`
  const title =
    group === 'workspace'
      ? sourceTitle
      : group === 'project'
        ? `${sourceTitle} · ${row.workspace.name}`
        : `${sourceTitle} · ${row.project.name} / ${row.workspace.name}`
  const label =
    row.provider.kind === 'agent'
      ? row.provider.name
      : row.provider.kind === 'shell'
        ? 'Shell'
        : 'Terminal'
  return {
    label,
    title,
    accessibleName: titleCarriesIdentity(title, label) ? title : `${label} · ${title}`,
  }
}

function titleCarriesIdentity(title: string, identity: string): boolean {
  const normalizedTitle = title.trim().toLowerCase()
  const normalizedIdentity = identity.trim().toLowerCase()
  if (normalizedTitle === normalizedIdentity) return true
  if (!normalizedTitle.startsWith(normalizedIdentity)) return false
  const boundary = normalizedTitle.at(normalizedIdentity.length)
  return (
    boundary === ' ' ||
    boundary === '·' ||
    boundary === ':' ||
    boundary === '—' ||
    boundary === '–' ||
    boundary === '-'
  )
}

export function sessionsOverviewCardFacts(
  row: SessionsProjectionRow,
): SessionsOverviewCardFacts {
  const activity = [
    fact(
      'Attention',
      row.attention,
      sentenceCase,
      (value) => value !== 'none',
      (value) => value !== 'none',
    ),
    fact(
      'Working',
      row.working,
      () => 'Working',
      () => false,
      Boolean,
    ),
  ].filter((candidate): candidate is SessionsOverviewCardFact => candidate !== undefined)
  const candidates = [
    ...(activity.length === 0 ||
    row.lifecycle !== 'live' ||
    row.connectionState !== 'connected'
      ? [sessionLifecycleFact(row)]
      : []),
    ...activity,
    fact(
      'Provider turn',
      row.turn,
      (value) => sentenceCase(value.state),
      (value) =>
        value.state === 'waiting-for-user' || value.state === 'waiting-for-approval',
      (value) => value.state !== 'idle',
    ),
    fact('Model', row.model, (value) => value.displayName ?? value.id),
  ].filter((candidate): candidate is SessionsOverviewCardFact => candidate !== undefined)
  return { facts: candidates }
}

export interface SessionsPersistentCardActions {
  readonly canReconnect: boolean
  readonly canInteractPersistent: boolean
  readonly canRetryTermination: boolean
  readonly canTerminateRemote: boolean
  readonly canAbandon: boolean
}

export function sessionsPersistentCardActions(
  row: SessionsProjectionRow,
): SessionsPersistentCardActions {
  const none: SessionsPersistentCardActions = {
    canReconnect: false,
    canInteractPersistent: false,
    canRetryTermination: false,
    canTerminateRemote: false,
    canAbandon: false,
  }
  const persistence = row.persistence
  if (!persistence) return none
  if (row.lifecycle === 'live' && row.connectionState === 'connected' && row.livePty) {
    return none
  }
  if (persistence.state === 'termination-pending') {
    return { ...none, canRetryTermination: true, canAbandon: true }
  }
  if (
    persistence.state === 'confirmed-exited' ||
    persistence.state === 'confirmed-absent'
  ) {
    return none
  }
  if (row.lifecycleReason === 'workspace-unavailable') {
    return { ...none, canTerminateRemote: true, canAbandon: true }
  }
  return { ...none, canReconnect: true, canInteractPersistent: true }
}

/** Neutral presence/availability is not actionable attention or provider readiness. */
function sessionLifecycleFact(row: SessionsProjectionRow): SessionsOverviewCardFact {
  const persistence = row.persistence
  if (persistence) {
    if (persistence.state === 'termination-pending') {
      return {
        label: 'Status',
        value:
          row.connectionState === 'connected'
            ? 'Termination pending'
            : 'Termination pending · remote state unconfirmed',
        tone: 'actionable',
      }
    }
    if (persistence.state === 'confirmed-exited') {
      const value =
        persistence.exitCode !== undefined
          ? `Remote process exited (${persistence.exitCode})`
          : persistence.signal
            ? `Remote process exited (${persistence.signal})`
            : 'Remote process exited'
      return { label: 'Status', value, tone: 'available' }
    }
    if (persistence.state === 'confirmed-absent') {
      return { label: 'Status', value: 'Remote session ended', tone: 'available' }
    }
    if (row.lifecycle === 'live' && row.connectionState === 'connected') {
      return { label: 'Status', value: 'Attached', tone: 'available' }
    }
    if (
      row.lifecycleReason === 'attaching' ||
      row.connectionState === 'connecting' ||
      row.connectionState === 'reconnecting'
    ) {
      return {
        label: 'Status',
        value:
          row.connectionState === 'connected'
            ? 'Reattaching'
            : 'Reconnecting · remote state unknown',
        tone: 'pending',
      }
    }
    if (row.connectionState !== 'connected') {
      return {
        label: 'Status',
        value:
          row.connectionState === 'failed'
            ? 'Connection failed · remote state unknown'
            : 'Disconnected · remote state unknown',
        tone: 'stale',
      }
    }
    if (persistence.state === 'launching') {
      return {
        label: 'Status',
        value: 'Launch unconfirmed · remote state unknown',
        tone: 'stale',
      }
    }
    return {
      label: 'Status',
      value: 'Detached · remote state unknown',
      tone: 'available',
    }
  }
  const value =
    row.connectionState !== 'connected'
      ? row.connectionState === 'failed'
        ? 'Connection failed'
        : sentenceCase(row.connectionState)
      : row.lifecycle === 'retained'
        ? 'Inactive'
        : sentenceCase(row.lifecycle)
  return { label: 'Status', value, tone: 'available' }
}

function fact<T>(
  label: string,
  projected: SessionsFact<T>,
  available: (value: T) => string,
  actionable: (value: T) => boolean = () => false,
  visible: (value: T) => boolean = () => true,
): SessionsOverviewCardFact | undefined {
  switch (projected.status) {
    case 'available': {
      if (!visible(projected.value)) return undefined
      return {
        label,
        value: available(projected.value),
        tone: actionable(projected.value) ? 'actionable' : 'available',
      }
    }
    case 'stale':
      return {
        label,
        value: `Stale · ${available(projected.value)}`,
        tone: 'stale',
      }
    case 'pending':
    case 'unavailable':
    case 'unsupported':
      return undefined
  }
}

function sentenceCase(value: string): string {
  const spaced = value.replaceAll('-', ' ')
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

export function sessionsOverviewGroups(
  rows: readonly SessionsProjectionRow[],
  policy: SessionsOverviewPolicy,
  workspaces: readonly SessionsWorkspaceProjection[] = [],
): readonly SessionsOverviewGroupModel[] {
  const ordered = rows
    .filter((row) => sessionsOverviewMatchesFilter(row, policy.filter))
    .sort(sorter(policy.sort))
  if (policy.group === 'none') return [{ key: 'all', rows: ordered }]
  const groups = new Map<string, SessionsOverviewGroupModel>()
  for (const row of ordered) {
    const key = `project:${row.project.id}`
    const current = groups.get(key)
    if (current) {
      groups.set(key, { ...current, rows: [...current.rows, row] })
      continue
    }
    groups.set(key, {
      key,
      label: row.project.name,
      rows: [row],
    })
  }
  for (const workspace of workspaces) {
    const key = `project:${workspace.projectId}`
    const existing = groups.get(key)
    groups.set(
      key,
      existing
        ? { ...existing, project: workspace }
        : { key, label: workspace.projectName, project: workspace, rows: [] },
    )
  }
  return [...groups.values()].map((group) =>
    policy.group === 'workspace'
      ? { ...group, rows: sessionsOverviewRows(sessionsOverviewWorkspaces(group.rows)) }
      : group,
  )
}

/** Workspace order follows the first matching session, within its owning project. */
export function sessionsOverviewWorkspaces(
  rows: readonly SessionsProjectionRow[],
): readonly SessionsOverviewGroupModel[] {
  const workspaces = new Map<string, SessionsOverviewGroupModel>()
  for (const row of rows) {
    const key = row.workspace.id
    const current = workspaces.get(key)
    workspaces.set(key, {
      key,
      label: row.workspace.name,
      rows: [...(current?.rows ?? []), row],
    })
  }
  return [...workspaces.values()]
}

export function sessionsOverviewRows(
  groups: readonly SessionsOverviewGroupModel[],
): readonly SessionsProjectionRow[] {
  return groups.flatMap((group) => group.rows)
}

export function sessionsOverviewPage(
  groups: readonly SessionsOverviewGroupModel[],
  requestedPage: number,
): SessionsOverviewPageModel {
  const allRows = sessionsOverviewRows(groups)
  const pageCount = Math.max(1, Math.ceil(allRows.length / SESSIONS_OVERVIEW_PAGE_SIZE))
  const pageIndex = Math.min(Math.max(requestedPage, 0), pageCount - 1)
  const start = pageIndex * SESSIONS_OVERVIEW_PAGE_SIZE
  const end = Math.min(start + SESSIONS_OVERVIEW_PAGE_SIZE, allRows.length)
  const visibleHandles = new Set(allRows.slice(start, end).map((row) => row.handle))
  const visibleGroups = groups.flatMap((group) => {
    const rows = group.rows.filter((row) => visibleHandles.has(row.handle))
    return rows.length > 0 || (group.rows.length === 0 && pageIndex === 0)
      ? [{ ...group, rows }]
      : []
  })
  return {
    pageIndex,
    pageCount,
    start,
    end,
    totalRows: allRows.length,
    groups: visibleGroups,
    rows: allRows.slice(start, end),
  }
}

export function sessionsOverviewFocusFallback(
  previous: readonly SessionsTerminalHandle[],
  next: readonly SessionsTerminalHandle[],
  selected: SessionsTerminalHandle | undefined,
): SessionsTerminalHandle | undefined {
  if (selected && next.includes(selected)) return selected
  if (next.length === 0) return undefined
  const previousIndex = selected ? previous.indexOf(selected) : -1
  return next[Math.min(Math.max(previousIndex, 0), next.length - 1)]
}

export function sessionsOverviewPolicyLabel(policy: SessionsOverviewPolicy): string {
  return `${filterLabel(policy.filter)} · Grouped by ${groupLabel(policy.group)} · Sorted by ${sortLabel(policy.sort)}`
}

export function filterLabel(filter: SessionsOverviewFilter): string {
  switch (filter) {
    case 'all':
      return 'All sessions'
    case 'harnesses':
      return 'Harnesses'
    case 'shells':
      return 'Shells'
    case 'attention':
      return 'Needs attention'
    case 'working':
      return 'Working'
  }
}

function groupLabel(group: SessionsOverviewGroup): string {
  switch (group) {
    case 'project':
      return 'project'
    case 'workspace':
      return 'project → worktree'
    case 'none':
      return 'none'
  }
}

function sortLabel(sort: SessionsOverviewSort): string {
  switch (sort) {
    case 'priority':
      return 'attention and activity'
    case 'title':
      return 'title'
    case 'project':
      return 'project and workspace'
  }
}

export function sessionsOverviewMatchesFilter(
  row: SessionsProjectionRow,
  filter: SessionsOverviewFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'harnesses':
      return row.provider.kind === 'agent'
    case 'shells':
      return row.provider.kind === 'shell'
    case 'attention':
      return row.attention.status === 'available' && row.attention.value !== 'none'
    case 'working':
      return row.working.status === 'available' && row.working.value
  }
}

function sorter(
  sort: SessionsOverviewSort,
): (left: SessionsProjectionRow, right: SessionsProjectionRow) => number {
  return (left, right) => {
    const policyOrder =
      sort === 'priority'
        ? sessionPriority(left) - sessionPriority(right)
        : sort === 'project'
          ? compareProject(left, right)
          : compareText(left.title, right.title)
    return (
      policyOrder ||
      compareProject(left, right) ||
      compareText(left.title, right.title) ||
      String(left.handle).localeCompare(String(right.handle))
    )
  }
}

function sessionPriority(row: SessionsProjectionRow): number {
  if (row.attention.status === 'available' && row.attention.value !== 'none') return 0
  if (row.working.status === 'available' && row.working.value) return 1
  if (row.lifecycle === 'live') return 2
  return 3
}

function compareProject(
  left: SessionsProjectionRow,
  right: SessionsProjectionRow,
): number {
  return (
    compareText(left.project.name, right.project.name) ||
    compareText(left.workspace.name, right.workspace.name)
  )
}

function compareText(left: string, right: string): number {
  return left.localeCompare(right, undefined, { sensitivity: 'base', numeric: true })
}
