import { randomUUID } from 'node:crypto'
import {
  TERMINAL_SESSION_FILE_VERSION,
  parseSessionRegistryFile,
  cleanTitle,
  cleanPosition,
  isHarnessSessionId,
  type StoredTerminalSession,
  TERMINAL_ID,
  MAX_SESSIONS,
} from './session-record-format'
import {
  MAX_PROTECTED_SSH_SESSIONS,
  PersistentSshCapacityError,
  isProtectedPersistentSsh,
  isValidOwnerLineage,
  toTerminalPersistenceSummary,
  trimStoredSessions,
  type AuthorizePersistentSshReattach,
  type OwnedTerminalSession,
  type PersistentSshLossOutcome,
  type PersistentTerminalSessionRecord,
  type ReservePersistentSshLaunchRequest,
  type StoredPersistentSshRemote,
  type StoredPersistentSshState,
} from './session-persistence-format'
import { PersistentSessionStore } from './session-persistence-store'

import {
  isTerminalTitleText,
  hostPathEquals,
  type HostId,
  type TerminalName,
  type HarnessProviderId,
  type HarnessProfileId,
  type HostPath,
  type TerminalLayoutEntry,
  type TerminalRecoverySession,
} from '../../shared'
import type { Disposer, ProjectHost } from '../project-host'
import type { HarnessRecoveryProfileReference } from '../harness/harness-profile-store'

interface StoredFile {
  readonly version: typeof TERMINAL_SESSION_FILE_VERSION
  readonly ownerLineage: string
  readonly sessions: readonly StoredTerminalSession[]
}

export { MAX_PROTECTED_SSH_SESSIONS, PersistentSshCapacityError }
export type {
  AuthorizePersistentSshReattach,
  OwnedTerminalSession,
  PersistentSshLossOutcome,
  PersistentTerminalSessionRecord,
  ReservePersistentSshLaunchRequest,
  StoredPersistentSshRemote,
  StoredPersistentSshState,
}

export interface RecordTerminalSpawn {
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
}

export interface AuthorizeTerminalResume {
  readonly id: string
  readonly providerId: HarnessProviderId
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
  readonly harnessSessionId: string
  readonly workspaceRoot: HostPath
  readonly cwd: HostPath
}

export interface AuthorizeTerminalFork {
  readonly sourceId: string
  readonly childId: string
  readonly providerId: HarnessProviderId
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
  readonly parentHarnessSessionId: string
  readonly workspaceRoot: HostPath
  readonly cwd: HostPath
}

export interface AuthorizeTerminalReattach {
  readonly id: string
  readonly providerId: HarnessProviderId
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
  readonly harnessSessionId?: string
  readonly workspaceRoot: HostPath
  readonly cwd: HostPath
}

export interface AuthorizeTerminalReplacement {
  readonly replacedId: string
  readonly replacementId: string
  readonly providerId: HarnessProviderId
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
  readonly workspaceRoot: HostPath
  readonly cwd: HostPath
}

export interface RecordTerminalReplacement {
  readonly replacedId: string
  readonly spawn: RecordTerminalSpawn
}

export interface RebindTerminalProfile {
  readonly id: string
  readonly providerId: HarnessProviderId
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
  readonly workspaceRoot: HostPath
}

export interface MoveTerminalSession {
  readonly id: string
  readonly sourceRoot: HostPath
  readonly targetRoot: HostPath
}

interface PendingIdentityRegistration {
  readonly harnessSessionId: string
  readonly acceptance: Promise<boolean>
  readonly resolve: (accepted: boolean) => void
}

export interface TerminalSessionStore {
  list(workspaceRoot: HostPath): readonly TerminalRecoverySession[]
  /** Exact persisted presentation for one terminal; liveness remains PTY-owned. */
  get(id: string): OwnedTerminalSession | undefined
  recordRecoveryDecision(
    workspaceRoot: HostPath,
    decision: {
      readonly restoredIds: readonly string[]
      readonly skippedIds: readonly string[]
    },
  ): Promise<void>
  recordSpawn(spawn: RecordTerminalSpawn): Promise<void>
  recordReplacement(replacement: RecordTerminalReplacement): Promise<void>
  recordIdentity(id: string, harnessSessionId: string): Promise<boolean>
  cancelIdentityRegistration(id: string): void
  updateLayout(
    workspaceRoot: HostPath,
    layout: readonly TerminalLayoutEntry[],
  ): Promise<void>
  forget(workspaceRoot: HostPath, id: string): Promise<void>
  rebindProfile(request: RebindTerminalProfile): Promise<TerminalRecoverySession>
  authorizeReattach(request: AuthorizeTerminalReattach): boolean
  authorizeResume(request: AuthorizeTerminalResume): boolean
  authorizeFork(request: AuthorizeTerminalFork): boolean
  authorizeReplacement(request: AuthorizeTerminalReplacement): boolean
  rename(
    id: string,
    root: HostPath,
    expectedRevision: number,
    customName: string,
    assertCurrent: () => void,
  ): Promise<OwnedTerminalSession>
  flush(): Promise<void>
}

/** Main-internal read-only observation seam; sensitive fields never cross IPC directly. */
export interface TerminalSessionObservationSource {
  observationSnapshot(): readonly OwnedTerminalSession[]
  observe(listener: () => void): Disposer
}

export interface TerminalMoveSessionStore {
  get(id: string): OwnedTerminalSession | undefined
  move(request: MoveTerminalSession): Promise<TerminalRecoverySession>
}

export type TerminalSessionRegistryDiagnostic =
  | {
      readonly kind: 'load-failed'
      readonly reason: 'read-failed' | 'invalid-json' | 'invalid-schema'
    }
  | { readonly kind: 'persist-failed' }

export class TerminalSessionRegistry implements TerminalSessionStore {
  private readonly sessions = new Map<string, StoredTerminalSession>()
  private readonly pendingNames = new Map<string, TerminalName>()
  private readonly forgotten = new Set<string>()
  private readonly pendingIdentities = new Map<string, PendingIdentityRegistration>()
  private pendingWrite: Promise<void> = Promise.resolve()
  private readonly observationListeners = new Set<() => void>()
  private readonly persistentStore: PersistentSessionStore

  private constructor(
    private readonly host: ProjectHost,
    private readonly file: HostPath,
    private readonly lineage: string,
    sessions: readonly StoredTerminalSession[],
    private readonly onDiagnostic?: (event: TerminalSessionRegistryDiagnostic) => void,
  ) {
    for (const session of trimStoredSessions(sessions, MAX_SESSIONS)) {
      this.sessions.set(session.id, session)
    }
    this.persistentStore = new PersistentSessionStore({
      lineage: this.lineage,
      sessions: this.sessions,
      forgotten: this.forgotten,
      publishSession: (session) => this.publishedSession(session),
      persist: () => this.persist(),
      publishObservation: () => this.publishObservation(),
      cancelIdentityRegistration: (id) => this.cancelIdentityRegistration(id),
    })
  }

  get ownerLineage(): string {
    return this.lineage
  }

  static async load(
    host: ProjectHost,
    file: HostPath,
    onDiagnostic?: (event: TerminalSessionRegistryDiagnostic) => void,
    defaultOwnerLineage?: string,
  ): Promise<TerminalSessionRegistry> {
    let sessions: StoredTerminalSession[] = []
    let ownerLineage = isValidOwnerLineage(defaultOwnerLineage)
      ? defaultOwnerLineage
      : randomUUID()
    let migrated = false
    let content: string | undefined
    try {
      content = await host.readTextFile(file)
    } catch (error) {
      if (!isMissingFile(error)) {
        reportDiagnostic(onDiagnostic, { kind: 'load-failed', reason: 'read-failed' })
      }
    }
    if (content !== undefined) {
      let value: unknown
      try {
        value = JSON.parse(content)
      } catch {
        reportDiagnostic(onDiagnostic, { kind: 'load-failed', reason: 'invalid-json' })
      }
      if (value !== undefined) {
        const parsedFile = parseSessionRegistryFile(value)
        sessions = [...parsedFile.sessions]
        if (parsedFile.ownerLineage) ownerLineage = parsedFile.ownerLineage
        migrated = parsedFile.migrated
        if (parsedFile.invalidSchema) {
          reportDiagnostic(onDiagnostic, {
            kind: 'load-failed',
            reason: 'invalid-schema',
          })
        }
      }
    }
    const registry = new TerminalSessionRegistry(
      host,
      file,
      ownerLineage,
      sessions,
      onDiagnostic,
    )
    if (migrated) {
      await registry
        .persist()
        .catch((error) =>
          console.warn('[terminal] session registry migration write failed', error),
        )
    }
    return registry
  }

  list(workspaceRoot: HostPath): readonly TerminalRecoverySession[] {
    return [...this.sessions.values()]
      .filter((session) => hostPathEquals(session.workspaceRoot, workspaceRoot))
      .sort(
        (left, right) =>
          left.position - right.position || left.updatedAt - right.updatedAt,
      )
      .map((stored) => {
        const { workspaceRoot: _workspaceRoot, ...session } =
          this.publishedSession(stored)
        return session
      })
  }

  get(id: string): OwnedTerminalSession | undefined {
    const session = this.sessions.get(id)
    return session ? this.publishedSession(session) : undefined
  }

  observationSnapshot(): readonly OwnedTerminalSession[] {
    return [...this.sessions.values()].map((session) => this.publishedSession(session))
  }

  observe(listener: () => void): Disposer {
    this.observationListeners.add(listener)
    return () => {
      this.observationListeners.delete(listener)
    }
  }

  profileReferences(): readonly HarnessRecoveryProfileReference[] {
    return [...this.sessions.values()].map((session) => ({
      providerId: session.providerId,
      profileId: session.profileId,
      launchRevision: session.launchRevision,
    }))
  }

  async recordRecoveryDecision(
    workspaceRoot: HostPath,
    decision: {
      readonly restoredIds: readonly string[]
      readonly skippedIds: readonly string[]
    },
  ): Promise<void> {
    const previous = new Map<string, StoredTerminalSession>()
    const applied = new Map<string, StoredTerminalSession | undefined>()
    const newlyForgotten = new Set<string>()
    const restore = new Set(decision.restoredIds)
    const skip = new Set(decision.skippedIds)

    for (const id of restore) {
      const current = this.sessions.get(id)
      if (
        !current ||
        !hostPathEquals(current.workspaceRoot, workspaceRoot) ||
        current.recoverySkipCount === 0
      ) {
        continue
      }
      const updated: StoredTerminalSession = {
        ...current,
        recoverySkipCount: 0,
      }
      previous.set(id, current)
      applied.set(id, updated)
      this.sessions.set(id, updated)
    }

    for (const id of skip) {
      if (restore.has(id)) continue
      const current = this.sessions.get(id)
      if (!current || !hostPathEquals(current.workspaceRoot, workspaceRoot)) continue
      // ADR-020 / ADR-097: recovery skips never forget protected persistent SSH records.
      if (isProtectedPersistentSsh(current)) continue
      previous.set(id, current)
      if (current.recoverySkipCount === 1) {
        applied.set(id, undefined)
        this.sessions.delete(id)
        if (!this.forgotten.has(id)) {
          this.forgotten.add(id)
          newlyForgotten.add(id)
        }
      } else {
        const updated: StoredTerminalSession = {
          ...current,
          recoverySkipCount: 1,
        }
        applied.set(id, updated)
        this.sessions.set(id, updated)
      }
    }

    if (previous.size === 0) return
    try {
      await this.persist()
      this.publishObservation()
    } catch (error) {
      for (const [id, prior] of previous) {
        const attempted = applied.get(id)
        if (
          (attempted === undefined && !this.sessions.has(id)) ||
          this.sessions.get(id) === attempted
        ) {
          this.sessions.set(id, prior)
        }
        if (newlyForgotten.has(id)) this.forgotten.delete(id)
      }
      await this.persist().catch(() => undefined)
      throw error
    }
  }

  async recordSpawn(spawn: RecordTerminalSpawn): Promise<void> {
    const pendingIdentity = this.pendingIdentities.get(spawn.id)
    if (this.forgotten.has(spawn.id)) {
      this.pendingIdentities.delete(spawn.id)
      pendingIdentity?.resolve(false)
      return Promise.resolve()
    }
    const harnessSessionId = spawn.harnessSessionId ?? pendingIdentity?.harnessSessionId
    const previous = this.sessions.get(spawn.id)
    const retainedAttention = previous?.attention
    this.pendingIdentities.delete(spawn.id)
    const now = Date.now()
    const recorded: StoredTerminalSession = {
      id: spawn.id,
      providerId: spawn.providerId,
      profileId: spawn.profileId,
      launchRevision: spawn.launchRevision,
      recoverySkipCount: 0,
      artifactIdentity: spawn.artifactIdentity,
      harnessSessionId,
      hostId: spawn.cwd.hostId,
      workspaceRoot: spawn.workspaceRoot,
      cwd: spawn.cwd,
      title: cleanTitle(spawn.title),
      position: cleanPosition(spawn.position),
      active: spawn.active,
      attention: retainedAttention,
      customName: previous?.customName,
      nameRevision: previous?.nameRevision,
      updatedAt: now,
    }
    this.sessions.set(spawn.id, recorded)
    try {
      await this.persist()
      this.publishObservation()
      pendingIdentity?.resolve(
        recorded.harnessSessionId === pendingIdentity.harnessSessionId,
      )
    } catch (error) {
      if (this.sessions.get(spawn.id) === recorded) {
        this.sessions.set(spawn.id, {
          ...recorded,
          harnessSessionId:
            recorded.harnessSessionId === pendingIdentity?.harnessSessionId
              ? spawn.harnessSessionId
              : recorded.harnessSessionId,
        })
      }
      pendingIdentity?.resolve(false)
      await this.persist().catch(() => undefined)
      throw error
    }
  }

  async recordReplacement({
    replacedId,
    spawn,
  }: RecordTerminalReplacement): Promise<void> {
    if (
      !this.authorizeReplacement({
        replacedId,
        replacementId: spawn.id,
        providerId: spawn.providerId,
        profileId: spawn.profileId,
        launchRevision: spawn.launchRevision,
        workspaceRoot: spawn.workspaceRoot,
        cwd: spawn.cwd,
      })
    ) {
      throw new Error('Terminal replacement is no longer authorized')
    }
    const replaced = this.sessions.get(replacedId)!
    const pendingIdentity = this.pendingIdentities.get(spawn.id)
    const harnessSessionId = spawn.harnessSessionId ?? pendingIdentity?.harnessSessionId
    const replacement: StoredTerminalSession = {
      id: spawn.id,
      providerId: spawn.providerId,
      profileId: spawn.profileId,
      launchRevision: spawn.launchRevision,
      recoverySkipCount: 0,
      artifactIdentity: spawn.artifactIdentity,
      harnessSessionId,
      hostId: spawn.cwd.hostId,
      workspaceRoot: spawn.workspaceRoot,
      cwd: spawn.cwd,
      title: cleanTitle(spawn.title),
      position: cleanPosition(spawn.position),
      active: spawn.active,
      updatedAt: Date.now(),
    }
    this.pendingIdentities.delete(spawn.id)
    this.sessions.delete(replacedId)
    this.sessions.set(spawn.id, replacement)
    this.forgotten.add(replacedId)
    try {
      await this.persist()
      if (this.forgotten.has(spawn.id)) {
        throw new Error('Terminal replacement was cancelled')
      }
      pendingIdentity?.resolve(
        replacement.harnessSessionId === pendingIdentity.harnessSessionId,
      )
      this.publishObservation()
    } catch (error) {
      pendingIdentity?.resolve(false)
      if (this.forgotten.has(spawn.id)) throw error
      this.sessions.delete(spawn.id)
      this.sessions.set(replacedId, replaced)
      this.forgotten.delete(replacedId)
      this.forgotten.add(spawn.id)
      // A discovery callback may have queued a replacement snapshot after the
      // failed write. Persist the rollback last so reload observes the source.
      await this.persist().catch(() => undefined)
      throw error
    }
  }

  async recordIdentity(id: string, harnessSessionId: string): Promise<boolean> {
    if (
      this.forgotten.has(id) ||
      !TERMINAL_ID.test(id) ||
      !isHarnessSessionId(harnessSessionId)
    ) {
      return false
    }
    const current = this.sessions.get(id)
    if (!current) {
      const existing = this.pendingIdentities.get(id)
      if (existing?.harnessSessionId === harnessSessionId) return existing.acceptance
      existing?.resolve(false)
      if (this.pendingIdentities.size >= MAX_SESSIONS) {
        const oldest = this.pendingIdentities.keys().next().value
        if (oldest !== undefined) {
          this.pendingIdentities.get(oldest)?.resolve(false)
          this.pendingIdentities.delete(oldest)
        }
      }
      let resolve = (_accepted: boolean): void => undefined
      const acceptance = new Promise<boolean>((accept) => {
        resolve = accept
      })
      this.pendingIdentities.set(id, { harnessSessionId, acceptance, resolve })
      return acceptance
    }
    const recorded: StoredTerminalSession = {
      ...current,
      harnessSessionId,
      updatedAt: Date.now(),
    }
    this.sessions.set(id, recorded)
    try {
      await this.persist()
      this.publishObservation()
      return true
    } catch (error) {
      const retained = this.sessions.get(id)
      if (retained === recorded) {
        this.sessions.set(id, current)
      } else if (retained?.harnessSessionId === harnessSessionId) {
        this.sessions.set(id, {
          ...retained,
          harnessSessionId: current.harnessSessionId,
        })
      }
      await this.persist().catch(() => undefined)
      throw error
    }
  }

  cancelIdentityRegistration(id: string): void {
    const pending = this.pendingIdentities.get(id)
    if (!pending) return
    this.pendingIdentities.delete(id)
    pending.resolve(false)
  }

  updateLayout(
    workspaceRoot: HostPath,
    layout: readonly TerminalLayoutEntry[],
  ): Promise<void> {
    let changed = false
    for (const item of layout.slice(0, MAX_SESSIONS)) {
      const current = this.sessions.get(item.id)
      if (!current || !hostPathEquals(current.workspaceRoot, workspaceRoot)) continue
      const next = {
        ...current,
        title: cleanTitle(item.title),
        position: cleanPosition(item.position),
        active: item.active,
        attention: item.attention,
        updatedAt: Date.now(),
      }
      this.sessions.set(item.id, next)
      changed = true
    }
    return changed
      ? this.persist().then(() => this.publishObservation())
      : Promise.resolve()
  }

  forget(workspaceRoot: HostPath, id: string): Promise<void> {
    const current = this.sessions.get(id)
    if (current && !hostPathEquals(current.workspaceRoot, workspaceRoot)) {
      return Promise.resolve()
    }
    if (isProtectedPersistentSsh(current)) return Promise.resolve()
    this.forgotten.add(id)
    this.cancelIdentityRegistration(id)
    if (!current) return Promise.resolve()
    this.sessions.delete(id)
    return this.persist().then(() => this.publishObservation())
  }

  async move(request: MoveTerminalSession): Promise<TerminalRecoverySession> {
    const current = this.sessions.get(request.id)
    if (!current || !hostPathEquals(current.workspaceRoot, request.sourceRoot)) {
      throw new Error('Terminal no longer belongs to the source workspace')
    }
    if (request.sourceRoot.hostId !== request.targetRoot.hostId) {
      throw new Error('Terminal cannot move to another host')
    }
    const updated: StoredTerminalSession = {
      ...current,
      workspaceRoot: request.targetRoot,
      updatedAt: Date.now(),
    }
    this.sessions.set(request.id, updated)
    try {
      await this.persist()
      this.publishObservation()
    } catch (error) {
      if (this.sessions.get(request.id) === updated)
        this.sessions.set(request.id, current)
      throw error
    }
    const { workspaceRoot: _workspaceRoot, ...result } = this.publishedSession(
      this.sessions.get(request.id) ?? updated,
    )
    return result
  }

  async rebindProfile(request: RebindTerminalProfile): Promise<TerminalRecoverySession> {
    const current = this.sessions.get(request.id)
    if (!current || !hostPathEquals(current.workspaceRoot, request.workspaceRoot)) {
      throw new Error('Unknown terminal recovery record')
    }
    if (current.providerId !== request.providerId) {
      throw new Error('Terminal profiles can only be rebound within the same provider')
    }
    const updated: StoredTerminalSession = {
      ...current,
      profileId: request.profileId,
      launchRevision: request.launchRevision,
      artifactIdentity: undefined,
      updatedAt: Date.now(),
    }
    this.sessions.set(request.id, updated)
    try {
      await this.persist()
      this.publishObservation()
    } catch (error) {
      if (this.sessions.get(request.id) === updated) {
        this.sessions.set(request.id, current)
      }
      throw error
    }
    const { workspaceRoot: _workspaceRoot, ...result } = this.publishedSession(
      this.sessions.get(request.id) ?? updated,
    )
    return result
  }

  authorizeResume(request: AuthorizeTerminalResume): boolean {
    const stored = this.sessions.get(request.id)
    return Boolean(
      stored &&
      !isProtectedPersistentSsh(stored) &&
      stored.providerId === request.providerId &&
      stored.profileId === request.profileId &&
      stored.launchRevision === request.launchRevision &&
      stored.harnessSessionId === request.harnessSessionId &&
      hostPathEquals(stored.workspaceRoot, request.workspaceRoot) &&
      hostPathEquals(stored.cwd, request.cwd),
    )
  }

  authorizeFork(request: AuthorizeTerminalFork): boolean {
    const stored = this.sessions.get(request.sourceId)
    return Boolean(
      request.sourceId !== request.childId &&
      !this.sessions.has(request.childId) &&
      !this.forgotten.has(request.childId) &&
      stored &&
      stored.providerId === request.providerId &&
      stored.profileId === request.profileId &&
      stored.launchRevision === request.launchRevision &&
      stored.harnessSessionId === request.parentHarnessSessionId &&
      hostPathEquals(stored.workspaceRoot, request.workspaceRoot) &&
      hostPathEquals(stored.cwd, request.cwd),
    )
  }

  authorizeReattach(request: AuthorizeTerminalReattach): boolean {
    const stored = this.sessions.get(request.id)
    return Boolean(
      stored &&
      stored.providerId === request.providerId &&
      stored.profileId === request.profileId &&
      stored.launchRevision === request.launchRevision &&
      stored.harnessSessionId === request.harnessSessionId &&
      hostPathEquals(stored.workspaceRoot, request.workspaceRoot) &&
      hostPathEquals(stored.cwd, request.cwd),
    )
  }

  authorizeReplacement(request: AuthorizeTerminalReplacement): boolean {
    const stored = this.sessions.get(request.replacedId)
    return Boolean(
      request.replacedId !== request.replacementId &&
      !this.sessions.has(request.replacementId) &&
      !this.forgotten.has(request.replacementId) &&
      stored?.harnessSessionId &&
      !isProtectedPersistentSsh(stored) &&
      stored.providerId === request.providerId &&
      stored.profileId === request.profileId &&
      stored.launchRevision === request.launchRevision &&
      hostPathEquals(stored.workspaceRoot, request.workspaceRoot) &&
      hostPathEquals(stored.cwd, request.cwd),
    )
  }

  /** ADR-097 / ADR-012: exact surviving SSH reattachment requires host/workspace authority, not profile match. */
  authorizePersistentReattach(request: AuthorizePersistentSshReattach): boolean {
    return this.persistentStore.authorizeReattach(request)
  }

  protectedPersistentSshCount(): number {
    return this.persistentStore.protectedCount()
  }

  getPersistentSession(id: string): PersistentTerminalSessionRecord | undefined {
    return this.persistentStore.get(id)
  }

  listUnresolvedPersistentSsh(filter?: {
    readonly hostId?: HostId | string
    readonly workspaceRoot?: HostPath
  }): readonly PersistentTerminalSessionRecord[] {
    return this.persistentStore.listUnresolved(filter)
  }

  reservePersistentSshLaunch(
    request: ReservePersistentSshLaunchRequest,
  ): Promise<PersistentTerminalSessionRecord> {
    return this.persistentStore.reserveLaunch(request)
  }

  cancelUnstartedPersistentSshLaunch(
    id: string,
    launchOperationId: string,
  ): Promise<void> {
    return this.persistentStore.cancelUnstartedLaunch(id, launchOperationId)
  }

  confirmPersistentSshCreated(
    id: string,
    launchOperationId: string,
    remote: StoredPersistentSshRemote,
  ): Promise<PersistentTerminalSessionRecord | undefined> {
    return this.persistentStore.confirmCreated(id, launchOperationId, remote)
  }

  markPersistentSshLive(
    id: string,
    remote: StoredPersistentSshRemote,
    expectedIncarnation: string,
  ): Promise<PersistentTerminalSessionRecord | undefined> {
    return this.persistentStore.markLive(id, remote, expectedIncarnation)
  }

  markPersistentSshUnknown(
    id: string,
    expectedIncarnation?: string,
  ): Promise<PersistentTerminalSessionRecord | undefined> {
    return this.persistentStore.markUnknown(id, expectedIncarnation)
  }

  markPersistentSshConfirmedLoss(
    id: string,
    outcome: PersistentSshLossOutcome,
    expectedIncarnation?: string,
  ): Promise<'removed' | 'updated' | 'ignored'> {
    return this.persistentStore.markConfirmedLoss(id, outcome, expectedIncarnation)
  }

  requestPersistentSshTermination(
    id: string,
    stopOperationId: string,
  ): Promise<PersistentTerminalSessionRecord | undefined> {
    return this.persistentStore.requestTermination(id, stopOperationId)
  }

  completePersistentSshTermination(
    id: string,
    expectedIncarnation?: string,
  ): Promise<boolean> {
    return this.persistentStore.completeTermination(id, expectedIncarnation)
  }

  abandonPersistentSsh(id: string, expectedIncarnation?: string): Promise<boolean> {
    return this.persistentStore.completeTermination(id, expectedIncarnation)
  }

  async rename(
    id: string,
    root: HostPath,
    expectedRevision: number,
    customName: string,
    assertCurrent: () => void,
  ): Promise<OwnedTerminalSession> {
    assertCurrent()
    const prior = this.sessions.get(id)
    if (
      !prior ||
      !hostPathEquals(prior.workspaceRoot, root) ||
      (prior.nameRevision ?? 0) !== expectedRevision
    ) {
      throw new Error('The session or its name changed. Reopen Rename and try again.')
    }
    if (!isTerminalTitleText(customName, true)) throw new Error('Invalid session name')
    if (this.pendingNames.has(id))
      throw new Error('A name is already being saved. Try again shortly.')
    this.pendingNames.set(id, {
      customName: prior.customName,
      nameRevision: prior.nameRevision,
    })
    const nameRevision = expectedRevision + 1
    this.sessions.set(id, {
      ...prior,
      customName: customName.trim() || undefined,
      nameRevision,
    })
    try {
      await this.persist(() => {
        assertCurrent()
        const current = this.sessions.get(id)
        if (
          !current ||
          !hostPathEquals(current.workspaceRoot, root) ||
          current.nameRevision !== nameRevision
        ) {
          throw new Error('The session changed before its name could be saved.')
        }
      })
    } catch (error) {
      const current = this.sessions.get(id)
      if (current?.nameRevision === nameRevision) {
        this.sessions.set(id, {
          ...current,
          customName: prior.customName,
          nameRevision: prior.nameRevision,
        })
        try {
          await this.persist()
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'The session name could not be saved or restored on disk. Check storage and try again.',
            { cause: rollbackError },
          )
        } finally {
          this.pendingNames.delete(id)
          this.publishObservation()
        }
      } else {
        this.pendingNames.delete(id)
        this.publishObservation()
      }
      throw error
    }
    // A completed write is authoritative. Renderer revocation rejects its reply in
    // IPC, but cannot undo the committed metadata with another fallible disk write.
    this.pendingNames.delete(id)
    this.publishObservation()
    const current = this.sessions.get(id)
    if (!current || current.nameRevision !== nameRevision)
      throw new Error('The session changed before Rename completed.')
    return this.publishedSession(current)
  }

  flush(): Promise<void> {
    return this.pendingWrite
  }

  private persist(beforeWrite?: () => void): Promise<void> {
    const snapshot: StoredFile = {
      version: TERMINAL_SESSION_FILE_VERSION,
      ownerLineage: this.lineage,
      sessions: trimStoredSessions([...this.sessions.values()], MAX_SESSIONS),
    }
    const write = this.pendingWrite
      .catch(() => undefined)
      .then(() => {
        beforeWrite?.()
        return this.host
          .writeFile(this.file, JSON.stringify(snapshot, null, 2))
          .catch((error: unknown) => {
            reportDiagnostic(this.onDiagnostic, { kind: 'persist-failed' })
            throw error
          })
      })
    this.pendingWrite = write
    return write
  }

  private publishedSession(session: StoredTerminalSession): OwnedTerminalSession {
    const pending = this.pendingNames.get(session.id)
    const { persistence, ...base } = session
    const summary = toTerminalPersistenceSummary(persistence)
    const publishedBase: OwnedTerminalSession = {
      ...base,
      ...(summary ? { persistence: summary } : {}),
    }
    return pending
      ? {
          ...publishedBase,
          customName: pending.customName,
          nameRevision: pending.nameRevision,
        }
      : publishedBase
  }

  private publishObservation(): void {
    for (const listener of this.observationListeners) listener()
  }
}

function reportDiagnostic(
  observer: ((event: TerminalSessionRegistryDiagnostic) => void) | undefined,
  event: TerminalSessionRegistryDiagnostic,
): void {
  try {
    observer?.(event)
  } catch {
    // Diagnostics is best-effort and never owns session recovery or persistence.
  }
}

function isMissingFile(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    value.code === 'ENOENT'
  )
}
