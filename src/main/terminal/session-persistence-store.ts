/**
 * Registry-owned persistent SSH mutation and query collaborator (ADR-097).
 *
 * Operates exclusively on `TerminalSessionRegistry`'s single in-memory map and
 * durable persist pipeline. Never owns a second file, cache, or registry.
 */

import { hostPathEquals, type HostId, type HostPath } from '../../shared'
import type { PersistentTerminalTarget } from '../project-host/persistent-terminal-port'
import {
  MAX_PROTECTED_SSH_SESSIONS,
  PersistentSshCapacityError,
  applyPersistentSshConfirmedLoss,
  applyPersistentSshCreated,
  applyPersistentSshLive,
  applyPersistentSshTerminationRequest,
  applyPersistentSshUnknown,
  countProtectedPersistentSsh,
  createLaunchingPersistentSsh,
  isProtectedPersistentSsh,
  toPersistentTerminalTarget,
  type AuthorizePersistentSshReattach,
  type OwnedTerminalSession,
  type PersistentSshLossOutcome,
  type PersistentTerminalSessionRecord,
  type ReservePersistentSshLaunchRequest,
  type StoredPersistentSshRemote,
  type StoredPersistentSshState,
} from './session-persistence-format'
import {
  TERMINAL_ID,
  cleanPosition,
  cleanTitle,
  type StoredTerminalSession,
} from './session-record-format'

export interface PersistentSessionStoreHost {
  readonly lineage: string
  readonly sessions: Map<string, StoredTerminalSession>
  readonly forgotten: Set<string>
  readonly publishSession: (session: StoredTerminalSession) => OwnedTerminalSession
  readonly persist: () => Promise<void>
  readonly publishObservation: () => void
  readonly cancelIdentityRegistration: (id: string) => void
}

export class PersistentSessionStore {
  constructor(private readonly store: PersistentSessionStoreHost) {}

  protectedCount(): number {
    return countProtectedPersistentSsh(this.store.sessions.values())
  }

  authorizeReattach(request: AuthorizePersistentSshReattach): boolean {
    const stored = this.store.sessions.get(request.id)
    const state = stored?.persistence?.state
    return Boolean(
      stored &&
      (state === 'launching' || state === 'live' || state === 'unknown') &&
      hostPathEquals(stored.workspaceRoot, request.workspaceRoot) &&
      (request.cwd === undefined || hostPathEquals(stored.cwd, request.cwd)),
    )
  }

  get(id: string): PersistentTerminalSessionRecord | undefined {
    const stored = this.store.sessions.get(id)
    if (!stored?.persistence) return undefined
    return this.toRecord(stored, stored.persistence)
  }

  listUnresolved(filter?: {
    readonly hostId?: HostId | string
    readonly workspaceRoot?: HostPath
  }): readonly PersistentTerminalSessionRecord[] {
    const records: PersistentTerminalSessionRecord[] = []
    for (const stored of this.store.sessions.values()) {
      if (!stored.persistence || !isProtectedPersistentSsh(stored)) continue
      if (filter?.hostId !== undefined && stored.hostId !== String(filter.hostId))
        continue
      if (
        filter?.workspaceRoot &&
        !hostPathEquals(stored.workspaceRoot, filter.workspaceRoot)
      ) {
        continue
      }
      records.push(this.toRecord(stored, stored.persistence))
    }
    return records
  }

  async reserveLaunch(
    request: ReservePersistentSshLaunchRequest,
  ): Promise<PersistentTerminalSessionRecord> {
    if (!TERMINAL_ID.test(request.id)) throw new Error('Invalid terminal session id')
    const previous = this.store.sessions.get(request.id)
    if (isProtectedPersistentSsh(previous)) {
      throw new Error(`Persistent SSH session '${request.id}' is already protected`)
    }
    if (this.protectedCount() >= MAX_PROTECTED_SSH_SESSIONS) {
      throw new PersistentSshCapacityError()
    }
    const now = Date.now()
    const persistence = createLaunchingPersistentSsh({
      ownerLineage: this.store.lineage,
      launchOperationId: request.launchOperationId,
      incarnation: request.incarnation,
      now,
    })
    const reserved: StoredTerminalSession = {
      id: request.id,
      providerId: request.providerId,
      profileId: request.profileId,
      launchRevision: request.launchRevision,
      recoverySkipCount: 0,
      artifactIdentity: request.artifactIdentity,
      harnessSessionId: request.harnessSessionId,
      hostId: request.cwd.hostId,
      workspaceRoot: request.workspaceRoot,
      cwd: request.cwd,
      title: cleanTitle(request.title),
      position: cleanPosition(request.position),
      active: request.active,
      attention: previous?.attention,
      customName: previous?.customName,
      nameRevision: previous?.nameRevision,
      persistence,
      updatedAt: now,
    }
    this.store.forgotten.delete(request.id)
    this.store.sessions.set(request.id, reserved)
    try {
      await this.store.persist()
      this.store.publishObservation()
    } catch (error) {
      if (this.store.sessions.get(request.id) === reserved) {
        if (previous) this.store.sessions.set(request.id, previous)
        else this.store.sessions.delete(request.id)
      }
      throw error
    }
    return this.toRecord(reserved, persistence)
  }

  async cancelUnstartedLaunch(id: string, launchOperationId: string): Promise<void> {
    const current = this.store.sessions.get(id)
    if (
      !current?.persistence ||
      current.persistence.state !== 'launching' ||
      current.persistence.launchOperationId !== launchOperationId
    ) {
      return
    }
    this.store.sessions.delete(id)
    try {
      await this.store.persist()
      this.store.publishObservation()
    } catch (error) {
      if (!this.store.sessions.has(id)) this.store.sessions.set(id, current)
      throw error
    }
  }

  async confirmCreated(
    id: string,
    launchOperationId: string,
    remote: StoredPersistentSshRemote,
  ): Promise<PersistentTerminalSessionRecord | undefined> {
    const current = this.store.sessions.get(id)
    if (!current?.persistence) return undefined
    const next = applyPersistentSshCreated(
      current.persistence,
      launchOperationId,
      remote,
      Date.now(),
    )
    if (!next) return undefined
    const updated: StoredTerminalSession = {
      ...current,
      persistence: next,
      updatedAt: next.updatedAt,
    }
    this.store.sessions.set(id, updated)
    // Post-create write failure keeps the durable 'launching' record intact on disk
    // while retaining the bound remote identity in memory for reconciliation.
    await this.store.persist()
    this.store.publishObservation()
    return this.toRecord(updated, next)
  }

  markLive(
    id: string,
    remote: StoredPersistentSshRemote,
    expectedIncarnation: string,
  ): Promise<PersistentTerminalSessionRecord | undefined> {
    return this.mutate(id, (persistence, now) =>
      applyPersistentSshLive(persistence, remote, expectedIncarnation, now),
    )
  }

  markUnknown(
    id: string,
    expectedIncarnation?: string,
  ): Promise<PersistentTerminalSessionRecord | undefined> {
    return this.mutate(id, (persistence, now) =>
      applyPersistentSshUnknown(persistence, expectedIncarnation, now),
    )
  }

  async markConfirmedLoss(
    id: string,
    outcome: PersistentSshLossOutcome,
    expectedIncarnation?: string,
  ): Promise<'removed' | 'updated' | 'ignored'> {
    const current = this.store.sessions.get(id)
    if (!current?.persistence) return 'ignored'
    const result = applyPersistentSshConfirmedLoss(
      current.persistence,
      outcome,
      expectedIncarnation,
      Date.now(),
    )
    if (!result) return 'ignored'
    if (result.action === 'remove') {
      await this.removeRecord(id, current)
      return 'removed'
    }
    const updated: StoredTerminalSession = {
      ...current,
      persistence: result.next,
      updatedAt: result.next.updatedAt,
    }
    this.store.sessions.set(id, updated)
    try {
      await this.store.persist()
      this.store.publishObservation()
      return 'updated'
    } catch (error) {
      if (this.store.sessions.get(id) === updated) this.store.sessions.set(id, current)
      throw error
    }
  }

  async requestTermination(
    id: string,
    stopOperationId: string,
  ): Promise<PersistentTerminalSessionRecord | undefined> {
    const current = this.store.sessions.get(id)
    if (!current?.persistence) return undefined
    const next = applyPersistentSshTerminationRequest(
      current.persistence,
      stopOperationId,
      Date.now(),
    )
    if (!next) return undefined
    if (next === current.persistence) return this.toRecord(current, next)
    const updated: StoredTerminalSession = {
      ...current,
      persistence: next,
      updatedAt: next.updatedAt,
    }
    this.store.sessions.set(id, updated)
    try {
      await this.store.persist()
      this.store.publishObservation()
    } catch (error) {
      if (this.store.sessions.get(id) === updated) this.store.sessions.set(id, current)
      throw error
    }
    return this.toRecord(updated, next)
  }

  async completeTermination(id: string, expectedIncarnation?: string): Promise<boolean> {
    const current = this.store.sessions.get(id)
    if (!current?.persistence) return false
    if (
      expectedIncarnation !== undefined &&
      current.persistence.incarnation !== expectedIncarnation
    ) {
      return false
    }
    await this.removeRecord(id, current)
    return true
  }

  private async mutate(
    id: string,
    transition: (
      current: StoredPersistentSshState,
      now: number,
    ) => StoredPersistentSshState | undefined,
  ): Promise<PersistentTerminalSessionRecord | undefined> {
    const current = this.store.sessions.get(id)
    if (!current?.persistence) return undefined
    const next = transition(current.persistence, Date.now())
    if (!next) return undefined
    const updated: StoredTerminalSession = {
      ...current,
      persistence: next,
      updatedAt: next.updatedAt,
    }
    this.store.sessions.set(id, updated)
    try {
      await this.store.persist()
      this.store.publishObservation()
    } catch (error) {
      if (this.store.sessions.get(id) === updated) this.store.sessions.set(id, current)
      throw error
    }
    return this.toRecord(updated, next)
  }

  private async removeRecord(id: string, current: StoredTerminalSession): Promise<void> {
    this.store.sessions.delete(id)
    this.store.cancelIdentityRegistration(id)
    try {
      await this.store.persist()
      this.store.publishObservation()
    } catch (error) {
      if (!this.store.sessions.has(id)) this.store.sessions.set(id, current)
      throw error
    }
  }

  private toRecord(
    stored: StoredTerminalSession,
    persistence: StoredPersistentSshState,
  ): PersistentTerminalSessionRecord {
    const target: PersistentTerminalTarget | undefined = toPersistentTerminalTarget(
      stored.hostId,
      stored.id,
      persistence,
    )
    return {
      session: this.store.publishSession(stored),
      persistence,
      ...(target ? { target } : {}),
    }
  }
}
