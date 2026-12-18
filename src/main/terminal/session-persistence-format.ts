/**
 * Cohesive registry-owned persistent SSH v7 record validation, mixed-record
 * retention, and opaque projection helpers (ADR-097).
 *
 * Keeps `TerminalSessionRegistry` as the sole durable terminal registry while
 * isolating persistent SSH schema rules and bounded retention policy.
 */

import {
  asHostId,
  type HarnessProfileId,
  type HarnessProviderId,
  type HostId,
  type HostPath,
  type TerminalPersistenceState,
  type TerminalPersistenceSummary,
  type TerminalRecoverySession,
} from '../../shared'
import type { PersistentTerminalTarget } from '../project-host/persistent-terminal-port'

export interface OwnedTerminalSession extends TerminalRecoverySession {
  readonly workspaceRoot: HostPath
}

export interface PersistentTerminalSessionRecord {
  readonly session: OwnedTerminalSession
  readonly persistence: StoredPersistentSshState
  readonly target?: PersistentTerminalTarget
}

export interface ReservePersistentSshLaunchRequest {
  readonly id: string
  readonly providerId: HarnessProviderId
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
  readonly artifactIdentity?: string
  readonly harnessSessionId?: string
  readonly workspaceRoot: HostPath
  readonly cwd: HostPath
  readonly title: string
  readonly position: number
  readonly active: boolean
  readonly launchOperationId: string
  readonly incarnation: string
}

export interface AuthorizePersistentSshReattach {
  readonly id: string
  readonly workspaceRoot: HostPath
  readonly cwd?: HostPath
}

export const MAX_PROTECTED_SSH_SESSIONS = 128

const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]{1,128}$/
const SESSION_ID_RE = /^\$\d+$/
const PANE_ID_RE = /^%\d+$/
const SIGNAL_RE = /^[A-Za-z0-9_-]{1,32}$/

export type PersistentSshSessionState = TerminalPersistenceState

export interface StoredPersistentSshRemote {
  readonly serverPid: number
  readonly serverStartTime: number
  readonly sessionId: string
  readonly paneId: string
  readonly panePid?: number
}

export interface StoredPersistentSshState {
  readonly kind: 'ssh-tmux'
  readonly ownerLineage: string
  readonly launchOperationId: string
  readonly incarnation: string
  readonly state: PersistentSshSessionState
  readonly remote?: StoredPersistentSshRemote
  readonly stopOperationId?: string
  readonly exitCode?: number
  readonly signal?: string
  readonly updatedAt: number
}

export class PersistentSshCapacityError extends Error {
  readonly code = 'capacity-full' as const

  constructor(limit = MAX_PROTECTED_SSH_SESSIONS) {
    super(
      `Persistent SSH session capacity reached (${limit} active or unresolved SSH sessions). Close or resolve an existing SSH session before starting another.`,
    )
    this.name = 'PersistentSshCapacityError'
  }
}

export function isValidOwnerLineage(value: unknown): value is string {
  return typeof value === 'string' && SAFE_TOKEN_RE.test(value)
}

export function isProtectedPersistentSshState(
  state: PersistentSshSessionState | undefined,
): boolean {
  return (
    state === 'launching' ||
    state === 'live' ||
    state === 'unknown' ||
    state === 'termination-pending'
  )
}

export function isProtectedPersistentSsh(
  session: { readonly persistence?: StoredPersistentSshState } | undefined,
): boolean {
  return isProtectedPersistentSshState(session?.persistence?.state)
}

export function countProtectedPersistentSsh(
  sessions: Iterable<{ readonly persistence?: StoredPersistentSshState }>,
): number {
  let count = 0
  for (const session of sessions) {
    if (isProtectedPersistentSsh(session)) count += 1
  }
  return count
}

/**
 * Bounded mixed-record retention (ADR-097):
 * Protected persistent SSH records (`launching`, `live`, `unknown`,
 * `termination-pending`) are pinned and never evicted during load/save trimming.
 * Trimming evicts only the oldest unprotected records (local, legacy raw-SSH,
 * or confirmed-lost SSH), matching `slice(-maxSessions)` exactly when no
 * protected records are present.
 */
export function trimStoredSessions<
  T extends { readonly persistence?: StoredPersistentSshState },
>(sessions: readonly T[], maxSessions: number): T[] {
  if (countProtectedPersistentSsh(sessions) > maxSessions) {
    throw new PersistentSshCapacityError(maxSessions)
  }
  if (sessions.length <= maxSessions) return [...sessions]
  let excess = sessions.length - maxSessions
  const kept: T[] = []
  for (const session of sessions) {
    if (excess > 0 && !isProtectedPersistentSsh(session)) {
      excess -= 1
      continue
    }
    kept.push(session)
  }
  return kept
}

/**
 * On application restart/reload, any persisted `'live'` SSH session transitions
 * to `'unknown'` until reconciled against the remote host. `'launching'` and
 * `'termination-pending'` remain preserved for exact reconciliation.
 */
export function normalizeLoadedPersistentSsh<
  T extends { readonly persistence?: StoredPersistentSshState },
>(session: T): T {
  if (!session.persistence || session.persistence.state !== 'live') return session
  return {
    ...session,
    persistence: {
      ...session.persistence,
      state: 'unknown',
    },
  }
}

export function parseStoredPersistentSsh(
  value: unknown,
): StoredPersistentSshState | undefined {
  if (!isPlainRecord(value)) return undefined
  const kind = value['kind']
  const ownerLineage = value['ownerLineage']
  const launchOperationId = value['launchOperationId']
  const incarnation = value['incarnation']
  const state = value['state']
  const remoteRaw = value['remote']
  const stopOperationId = value['stopOperationId']
  const exitCode = value['exitCode']
  const signal = value['signal']
  const updatedAt = value['updatedAt']

  if (
    kind !== 'ssh-tmux' ||
    !isValidOwnerLineage(ownerLineage) ||
    typeof launchOperationId !== 'string' ||
    !SAFE_TOKEN_RE.test(launchOperationId) ||
    typeof incarnation !== 'string' ||
    !SAFE_TOKEN_RE.test(incarnation) ||
    !isPersistentSshSessionState(state) ||
    (stopOperationId !== undefined &&
      (typeof stopOperationId !== 'string' || !SAFE_TOKEN_RE.test(stopOperationId))) ||
    (exitCode !== undefined &&
      (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode))) ||
    (signal !== undefined && (typeof signal !== 'string' || !SIGNAL_RE.test(signal))) ||
    typeof updatedAt !== 'number' ||
    !Number.isFinite(updatedAt) ||
    updatedAt < 0
  ) {
    return undefined
  }

  let remote: StoredPersistentSshRemote | undefined
  if (remoteRaw !== undefined) {
    remote = parseStoredRemote(remoteRaw)
    if (!remote) return undefined
  }

  if ((state === 'live' || state === 'unknown') && !remote) {
    return undefined
  }
  if (state === 'termination-pending' && !stopOperationId) {
    return undefined
  }

  return {
    kind: 'ssh-tmux',
    ownerLineage,
    launchOperationId,
    incarnation,
    state,
    ...(remote ? { remote } : {}),
    ...(stopOperationId !== undefined ? { stopOperationId } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal !== undefined ? { signal } : {}),
    updatedAt,
  }
}

function parseStoredRemote(value: unknown): StoredPersistentSshRemote | undefined {
  if (!isPlainRecord(value)) return undefined
  const serverPid = value['serverPid']
  const serverStartTime = value['serverStartTime']
  const sessionId = value['sessionId']
  const paneId = value['paneId']
  const panePid = value['panePid']
  if (
    typeof serverPid !== 'number' ||
    !Number.isSafeInteger(serverPid) ||
    serverPid <= 0 ||
    typeof serverStartTime !== 'number' ||
    !Number.isSafeInteger(serverStartTime) ||
    serverStartTime <= 0 ||
    typeof sessionId !== 'string' ||
    !SESSION_ID_RE.test(sessionId) ||
    typeof paneId !== 'string' ||
    !PANE_ID_RE.test(paneId) ||
    (panePid !== undefined &&
      (typeof panePid !== 'number' || !Number.isSafeInteger(panePid) || panePid <= 0))
  ) {
    return undefined
  }
  return {
    serverPid,
    serverStartTime,
    sessionId,
    paneId,
    ...(panePid !== undefined ? { panePid } : {}),
  }
}

export function toTerminalPersistenceSummary(
  persistence: StoredPersistentSshState | undefined,
): TerminalPersistenceSummary | undefined {
  if (!persistence) return undefined
  return {
    state: persistence.state,
    ...(persistence.exitCode !== undefined ? { exitCode: persistence.exitCode } : {}),
    ...(persistence.signal !== undefined ? { signal: persistence.signal } : {}),
  }
}

export function toPersistentTerminalTarget(
  hostId: HostId | string,
  terminalId: string,
  persistence: StoredPersistentSshState | undefined,
): PersistentTerminalTarget | undefined {
  if (!persistence?.remote) return undefined
  return {
    hostId: asHostId(String(hostId)),
    ownerLineage: persistence.ownerLineage,
    terminalId,
    incarnation: persistence.incarnation,
    serverPid: persistence.remote.serverPid,
    serverStartTime: persistence.remote.serverStartTime,
    sessionId: persistence.remote.sessionId,
    paneId: persistence.remote.paneId,
  }
}

export interface ReservePersistentSshInput {
  readonly ownerLineage: string
  readonly launchOperationId: string
  readonly incarnation: string
  readonly now: number
}

export type PersistentSshLossOutcome =
  | {
      readonly status: 'confirmed-exited'
      readonly exitCode?: number
      readonly signal?: string
    }
  | { readonly status: 'confirmed-absent' }

export function createLaunchingPersistentSsh(
  input: ReservePersistentSshInput,
): StoredPersistentSshState {
  if (
    !isValidOwnerLineage(input.ownerLineage) ||
    !SAFE_TOKEN_RE.test(input.launchOperationId) ||
    !SAFE_TOKEN_RE.test(input.incarnation)
  ) {
    throw new Error('Invalid persistent SSH launch identity')
  }
  return {
    kind: 'ssh-tmux',
    ownerLineage: input.ownerLineage,
    launchOperationId: input.launchOperationId,
    incarnation: input.incarnation,
    state: 'launching',
    updatedAt: input.now,
  }
}

export function applyPersistentSshCreated(
  current: StoredPersistentSshState,
  launchOperationId: string,
  remote: StoredPersistentSshRemote,
  now: number,
): StoredPersistentSshState | undefined {
  if (current.launchOperationId !== launchOperationId) return undefined
  if (current.state === 'termination-pending') {
    return { ...current, remote, updatedAt: now }
  }
  if (current.state !== 'launching') return undefined
  return {
    ...current,
    state: 'live',
    remote,
    updatedAt: now,
  }
}

export function applyPersistentSshLive(
  current: StoredPersistentSshState,
  remote: StoredPersistentSshRemote,
  expectedIncarnation: string,
  now: number,
): StoredPersistentSshState | undefined {
  if (current.incarnation !== expectedIncarnation) return undefined
  if (current.state === 'termination-pending') return undefined
  if (
    current.state !== 'launching' &&
    current.state !== 'live' &&
    current.state !== 'unknown'
  ) {
    return undefined
  }
  return {
    ...current,
    state: 'live',
    remote,
    updatedAt: now,
  }
}

export function applyPersistentSshUnknown(
  current: StoredPersistentSshState,
  expectedIncarnation: string | undefined,
  now: number,
): StoredPersistentSshState | undefined {
  if (expectedIncarnation !== undefined && current.incarnation !== expectedIncarnation) {
    return undefined
  }
  if (current.state !== 'live') return undefined
  return {
    ...current,
    state: 'unknown',
    updatedAt: now,
  }
}

export function applyPersistentSshConfirmedLoss(
  current: StoredPersistentSshState,
  outcome: PersistentSshLossOutcome,
  expectedIncarnation: string | undefined,
  now: number,
):
  | { readonly action: 'remove' }
  | { readonly action: 'update'; readonly next: StoredPersistentSshState }
  | undefined {
  if (expectedIncarnation !== undefined && current.incarnation !== expectedIncarnation) {
    return undefined
  }
  if (current.state === 'termination-pending') {
    return { action: 'remove' }
  }
  return {
    action: 'update',
    next: {
      ...current,
      state: outcome.status,
      ...(outcome.status === 'confirmed-exited' && outcome.exitCode !== undefined
        ? { exitCode: outcome.exitCode }
        : { exitCode: undefined }),
      ...(outcome.status === 'confirmed-exited' && outcome.signal !== undefined
        ? { signal: outcome.signal }
        : { signal: undefined }),
      updatedAt: now,
    },
  }
}

export function applyPersistentSshTerminationRequest(
  current: StoredPersistentSshState,
  stopOperationId: string,
  now: number,
): StoredPersistentSshState | undefined {
  if (!SAFE_TOKEN_RE.test(stopOperationId)) {
    throw new Error('Invalid persistent SSH stop operation id')
  }
  if (current.state === 'termination-pending') {
    return current
  }
  if (!isProtectedPersistentSshState(current.state)) {
    return undefined
  }
  return {
    ...current,
    state: 'termination-pending',
    stopOperationId,
    updatedAt: now,
  }
}

function isPersistentSshSessionState(value: unknown): value is PersistentSshSessionState {
  return (
    value === 'launching' ||
    value === 'live' ||
    value === 'unknown' ||
    value === 'confirmed-exited' ||
    value === 'confirmed-absent' ||
    value === 'termination-pending'
  )
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
