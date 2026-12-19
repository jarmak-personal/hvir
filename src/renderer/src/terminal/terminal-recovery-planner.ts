import type {
  HarnessProfile,
  HarnessProfileProbe,
  HarnessProviderCapabilities,
  HarnessProviderDescriptor,
  HostConnectionState,
  TerminalRecoverySession,
} from '../../../shared'
import type { TerminalRecoveryMode } from '../settings/settings'
import {
  isAttachablePersistentSshState,
  isProtectedPersistentSshState,
  persistentSshStatusLabel,
} from './persistent-ssh-policy'
import { probeAllowsAutoRestore, recoverableProfile } from './terminal-profile-recovery'
import {
  probeLaunchUnavailable,
  profileProbe,
  recoveryProbe,
} from './terminal-probe-policy'
import type { StoredTerminalSplitLayout } from './terminal-split-persistence'
import type { TerminalSession } from './terminal-workspace-model'
import type { TerminalSplitPane } from './terminal-workspace-model'

export type TerminalAutomaticRecoveryPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'wait-for-probes' }
  | { readonly kind: 'manual' }
  | {
      readonly kind: 'restore'
      readonly result: TerminalRestorationResult
      readonly residual: readonly TerminalRecoverySession[]
    }

export interface TerminalRestorationResult {
  readonly sessions: readonly TerminalSession[]
  readonly activeId?: string
  readonly activeByPane: Readonly<Record<TerminalSplitPane, string | undefined>>
}

export type TerminalManualRecoveryPlan =
  | {
      readonly kind: 'discard'
      readonly decision: TerminalManualRecoveryDecision
    }
  | {
      readonly kind: 'restore'
      readonly decision: TerminalManualRecoveryDecision
      readonly result: TerminalRestorationResult
    }

export interface TerminalManualRecoveryDecision {
  readonly restoredIds: readonly string[]
  readonly skippedIds: readonly string[]
}

export interface PersistentRecoveryPartition {
  readonly protectedPersistent: readonly TerminalRecoverySession[]
  readonly recoverable: readonly TerminalRecoverySession[]
}

/**
 * Separates protected persistent SSH sessions (`launching`, `live`, `unknown`,
 * `termination-pending`) from ordinary recovery candidates. Protected records
 * reconstruct directly without a provider-recovery decision or profile-revision
 * match; confirmed-loss and local records keep existing recovery rules.
 */
export function partitionPersistentRecoveryRecords(
  records: readonly TerminalRecoverySession[],
): PersistentRecoveryPartition {
  const protectedPersistent: TerminalRecoverySession[] = []
  const recoverable: TerminalRecoverySession[] = []
  for (const record of records) {
    if (isProtectedPersistentSshState(record.persistence?.state)) {
      protectedPersistent.push(record)
    } else {
      recoverable.push(record)
    }
  }
  return { protectedPersistent, recoverable }
}

export function reconstructPersistentSshSessions({
  records,
  providers,
  profiles,
  probes,
  splitLayout,
  connectionState,
  visible,
}: {
  readonly records: readonly TerminalRecoverySession[]
  readonly providers: readonly HarnessProviderDescriptor[]
  readonly profiles: readonly HarnessProfile[]
  readonly probes: readonly HarnessProfileProbe[]
  readonly splitLayout: StoredTerminalSplitLayout
  readonly connectionState: HostConnectionState
  readonly visible: boolean
}): TerminalRestorationResult {
  const ordered = [...records].sort(
    (left, right) => left.position - right.position || left.updatedAt - right.updatedAt,
  )
  const dormantSessions = ordered.flatMap<TerminalSession>((record) => {
    const persistence = record.persistence
    if (!persistence || !isProtectedPersistentSshState(persistence.state)) return []
    const provider = providerDescriptor(providers, record.providerId)
    const profile = profiles.find((candidate) => candidate.id === record.profileId)
    const capabilities: HarnessProviderCapabilities = (profile
      ? profileProbe(probes, profile)?.capabilities
      : undefined) ??
      provider?.capabilities ?? {
        sessionIdentity: 'none',
        exactResume: false,
        contextPresentation: 'none',
      }
    const resumable = capabilities.exactResume && Boolean(record.harnessSessionId)
    const hasHarnessIdentity = capabilities.sessionIdentity !== 'none'
    return {
      id: record.id,
      providerId: record.providerId,
      profileId: record.profileId,
      launchRevision: record.launchRevision,
      capabilities,
      fallbackTitle: record.title,
      title: record.title,
      customName: record.customName,
      nameRevision: record.nameRevision,
      status: persistentSshStatusLabel(persistence, {
        attached: false,
        attaching: false,
        connectionState,
      }),
      // ADR-098: after restart, unavailable in-memory turn evidence starts quiet.
      attention: undefined,
      harnessSessionId: record.harnessSessionId,
      identityStatus: !hasHarnessIdentity
        ? 'none'
        : resumable
          ? 'identified'
          : 'unavailable',
      resumeOnStart: false,
      persistence,
      dormant: true,
      startMode: 'interactive',
      pane: splitLayout.secondaryIds.includes(record.id) ? 'secondary' : 'primary',
      cwd: record.cwd,
    }
  })
  const persistedActiveId = ordered.find(
    (record) =>
      record.active && dormantSessions.some((session) => session.id === record.id),
  )?.id
  const activeByPane = {
    primary: restoredPaneActiveId(
      'primary',
      dormantSessions,
      splitLayout,
      persistedActiveId,
    ),
    secondary: restoredPaneActiveId(
      'secondary',
      dormantSessions,
      splitLayout,
      persistedActiveId,
    ),
  }
  const visibleIds = visible
    ? new Set(
        [activeByPane.primary, activeByPane.secondary].filter(
          (id): id is string => id !== undefined,
        ),
      )
    : new Set<string>()
  const sessions = dormantSessions.map((session) => {
    if (!visibleIds.has(session.id)) return session
    if (session.persistence?.state === 'termination-pending') {
      return { ...session, dormant: false }
    }
    if (
      connectionState === 'connected' &&
      isAttachablePersistentSshState(session.persistence?.state)
    ) {
      return { ...session, dormant: false, status: 'Reattaching…' }
    }
    return { ...session, dormant: false }
  })
  return {
    sessions,
    activeId: persistedActiveId ?? activeByPane.primary ?? activeByPane.secondary,
    activeByPane,
  }
}

export function planManualTerminalRecovery({
  selectedIds,
  records,
  providers,
  profiles,
  probes,
  splitLayout,
}: {
  readonly selectedIds: ReadonlySet<string>
  readonly records: readonly TerminalRecoverySession[]
  readonly providers: readonly HarnessProviderDescriptor[]
  readonly profiles: readonly HarnessProfile[]
  readonly probes: readonly HarnessProfileProbe[]
  readonly splitLayout: StoredTerminalSplitLayout
}): TerminalManualRecoveryPlan {
  const eligible = records.filter(
    (record) =>
      terminalRecoveryCandidateDecision(record, providers, profiles, probes).action !==
        'unavailable' && !probeLaunchUnavailable(recoveryProbe(probes, record)),
  )
  const selected = eligible.filter((record) => selectedIds.has(record.id))
  const decision = {
    restoredIds: selected.map(({ id }) => id),
    skippedIds: eligible
      .filter((record) => !selectedIds.has(record.id))
      .map(({ id }) => id),
  }
  return selected.length === 0
    ? { kind: 'discard', decision }
    : {
        kind: 'restore',
        decision,
        result: restoreTerminalSessions(
          selected,
          providers,
          profiles,
          probes,
          splitLayout,
        ),
      }
}

export function planAutomaticTerminalRecovery({
  records,
  providers,
  profiles,
  probes,
  splitLayout,
  mode,
  probesReady,
}: {
  readonly records: readonly TerminalRecoverySession[]
  readonly providers: readonly HarnessProviderDescriptor[]
  readonly profiles: readonly HarnessProfile[]
  readonly probes: readonly HarnessProfileProbe[]
  readonly splitLayout: StoredTerminalSplitLayout
  readonly mode: TerminalRecoveryMode
  readonly probesReady: boolean
}): TerminalAutomaticRecoveryPlan {
  if (records.length === 0) return { kind: 'none' }
  if (mode !== 'auto') return { kind: 'manual' }
  if (!probesReady) return { kind: 'wait-for-probes' }
  const automatic = records.filter((record) => {
    const profile = recoverableProfile(profiles, record)
    return Boolean(
      providerDescriptor(providers, record.providerId) &&
      profile &&
      probeAllowsAutoRestore(probes, record, profile),
    )
  })
  if (automatic.length === 0) return { kind: 'manual' }
  const automaticIds = new Set(automatic.map(({ id }) => id))
  return {
    kind: 'restore',
    result: restoreTerminalSessions(automatic, providers, profiles, probes, splitLayout),
    residual: records.filter(({ id }) => !automaticIds.has(id)),
  }
}

export function mergeTerminalRestorations(
  existing: TerminalRestorationResult,
  restored: TerminalRestorationResult,
  records: readonly TerminalRecoverySession[],
): TerminalRestorationResult {
  const sessionsById = new Map(
    restored.sessions.map((session) => [session.id, session] as const),
  )
  for (const session of existing.sessions) sessionsById.set(session.id, session)

  const orderedRecords = [...records].sort(
    (left, right) => left.position - right.position || left.updatedAt - right.updatedAt,
  )
  const sessions = orderedRecords.flatMap<TerminalSession>(({ id }) => {
    const session = sessionsById.get(id)
    if (!session) return []
    sessionsById.delete(id)
    return [session]
  })
  for (const session of [...existing.sessions, ...restored.sessions]) {
    if (!sessionsById.delete(session.id)) continue
    sessions.push(session)
  }

  const intendedActiveId = orderedRecords.find(
    ({ id, active }) => active && sessions.some((session) => session.id === id),
  )?.id
  const availableActiveId = [
    intendedActiveId,
    existing.activeId,
    restored.activeId,
    sessions[0]?.id,
  ].find(
    (id): id is string =>
      id !== undefined && sessions.some((session) => session.id === id),
  )
  const activeByPane = {
    primary: mergedPaneActiveId('primary', sessions, restored, existing),
    secondary: mergedPaneActiveId('secondary', sessions, restored, existing),
  }
  return { sessions, activeId: availableActiveId, activeByPane }
}

export function restoreTerminalSessions(
  records: readonly TerminalRecoverySession[],
  providers: readonly HarnessProviderDescriptor[],
  profiles: readonly HarnessProfile[],
  probes: readonly HarnessProfileProbe[],
  splitLayout: StoredTerminalSplitLayout,
): TerminalRestorationResult {
  const ordered = [...records].sort(
    (left, right) => left.position - right.position || left.updatedAt - right.updatedAt,
  )
  const dormantSessions = ordered.flatMap<TerminalSession>((record) => {
    const provider = providerDescriptor(providers, record.providerId)
    const profile = recoverableProfile(profiles, record)
    if (!provider || !profile) return []
    const capabilities =
      profileProbe(probes, profile)?.capabilities ?? provider.capabilities
    const resumable = capabilities.exactResume && Boolean(record.harnessSessionId)
    const hasHarnessIdentity = capabilities.sessionIdentity !== 'none'
    return {
      id: record.id,
      providerId: record.providerId,
      profileId: record.profileId,
      launchRevision: record.launchRevision,
      capabilities,
      fallbackTitle: record.title,
      title: record.title,
      customName: record.customName,
      nameRevision: record.nameRevision,
      status: !hasHarnessIdentity
        ? 'Ready to start'
        : resumable
          ? 'Ready to resume'
          : 'Ready to start',
      attention: record.attention,
      harnessSessionId: record.harnessSessionId,
      identityStatus: !hasHarnessIdentity
        ? 'none'
        : resumable
          ? 'identified'
          : 'unavailable',
      resumeOnStart: resumable,
      dormant: true,
      startMode: 'interactive',
      pane: splitLayout.secondaryIds.includes(record.id) ? 'secondary' : 'primary',
      cwd: record.cwd,
    }
  })
  const persistedActiveId = ordered.find(
    (record) =>
      record.active && dormantSessions.some((session) => session.id === record.id),
  )?.id
  const activeByPane = {
    primary: restoredPaneActiveId(
      'primary',
      dormantSessions,
      splitLayout,
      persistedActiveId,
    ),
    secondary: restoredPaneActiveId(
      'secondary',
      dormantSessions,
      splitLayout,
      persistedActiveId,
    ),
  }
  const visibleIds = new Set(
    [activeByPane.primary, activeByPane.secondary].filter(
      (id): id is string => id !== undefined,
    ),
  )
  const sessions = dormantSessions.map((session) =>
    visibleIds.has(session.id)
      ? {
          ...session,
          dormant: false,
          status: session.resumeOnStart ? 'Resuming…' : 'Starting…',
        }
      : session,
  )
  return {
    sessions,
    activeId: persistedActiveId ?? activeByPane.primary ?? activeByPane.secondary,
    activeByPane,
  }
}

export type TerminalRecoveryCandidateDecision =
  | { readonly action: 'new-shell' }
  | { readonly action: 'resume' }
  | { readonly action: 'restart' }
  | { readonly action: 'unavailable'; readonly reason: string }

export function terminalRecoveryCandidateDecision(
  record: TerminalRecoverySession,
  providers: readonly HarnessProviderDescriptor[],
  profiles: readonly HarnessProfile[],
  probes: readonly HarnessProfileProbe[],
): TerminalRecoveryCandidateDecision {
  const provider = providerDescriptor(providers, record.providerId)
  if (!provider) {
    return {
      action: 'unavailable',
      reason: `Provider '${record.providerId}' is missing`,
    }
  }
  const profile = recoverableProfile(profiles, record)
  if (!profile) {
    const current = profiles.find((candidate) => candidate.id === record.profileId)
    if (!current) {
      return {
        action: 'unavailable',
        reason: `Profile '${record.profileId}' is missing`,
      }
    }
    if (current.providerId !== record.providerId) {
      return { action: 'unavailable', reason: 'Profile provider changed' }
    }
    return {
      action: 'unavailable',
      reason: `Launch revision changed (${record.launchRevision} → ${current.launchRevision})`,
    }
  }
  if (profile.builtIn) return { action: 'new-shell' }
  const capabilities =
    recoveryProbe(probes, record)?.capabilities ?? provider.capabilities
  return restoreAction(record, capabilities)
}

function restoreAction(
  record: TerminalRecoverySession,
  capabilities: HarnessProviderCapabilities,
): TerminalRecoveryCandidateDecision {
  return capabilities.exactResume && record.harnessSessionId
    ? { action: 'resume' }
    : { action: 'restart' }
}

function providerDescriptor(
  providers: readonly HarnessProviderDescriptor[],
  id: TerminalRecoverySession['providerId'],
): HarnessProviderDescriptor | undefined {
  return providers.find((provider) => provider.id === id)
}

function restoredPaneActiveId(
  pane: TerminalSplitPane,
  sessions: readonly TerminalSession[],
  splitLayout: StoredTerminalSplitLayout,
  persistedActiveId?: string,
): string | undefined {
  const preferred = splitLayout.activeByPane?.[pane]
  return (
    sessions.find((session) => session.pane === pane && session.id === preferred)?.id ??
    sessions.find((session) => session.pane === pane && session.id === persistedActiveId)
      ?.id ??
    sessions.find((session) => session.pane === pane)?.id
  )
}

function mergedPaneActiveId(
  pane: TerminalSplitPane,
  sessions: readonly TerminalSession[],
  restored: TerminalRestorationResult,
  existing: TerminalRestorationResult,
): string | undefined {
  return (
    [restored.activeByPane[pane], existing.activeByPane[pane]].find(
      (id): id is string =>
        id !== undefined &&
        sessions.some((session) => session.pane === pane && session.id === id),
    ) ?? sessions.find((session) => session.pane === pane)?.id
  )
}
