/**
 * Main-owned persistent SSH session lifecycle coordinator (ADR-097).
 *
 * Bridges `TerminalSessionRegistry`, `PtySupervisor`, and
 * `TerminalLifecyclePublication` for durable pre-dispatch reservation,
 * lost-launch reconciliation, profile-independent exact reattachment,
 * offline termination retention, and host-reconnect reconciliation.
 */

import { randomUUID } from 'node:crypto'
import {
  asHostId,
  hostPathEquals,
  type HostId,
  type HostPath,
  type StartPtyResponse,
  type TerminatePersistentTerminalResponse,
  type UnresolvedPersistentTerminal,
} from '../../shared'
import { harnessProvider } from '../harness/harness-provider'
import type { Disposer, PersistentTerminalTarget, ProjectHost } from '../project-host'
import type {
  PtyPersistentLifecycleNotification,
  PtyPersistentSpawnCallbacks,
  PtyPreparedTerminal,
  PtySupervisor,
  PtyTerminalReservation,
} from '../pty/pty-supervisor'
import type {
  AuthorizePersistentSshReattach,
  PersistentTerminalSessionRecord,
  RecordTerminalSpawn,
  TerminalSessionRegistry,
} from './session-registry'
import type { TerminalLifecyclePublication } from './terminal-lifecycle-publication'
import { terminalStartedResponse } from './terminal-start-response'

export interface PersistentSshLifecycleDeps {
  readonly ptySupervisor: PtySupervisor
  readonly sessions: TerminalSessionRegistry
  readonly lifecycle: TerminalLifecyclePublication
  readonly getHost: (hostId: string) => ProjectHost | undefined
  readonly onPersistenceChanged?: (event: {
    readonly id: string
    readonly root: HostPath
    readonly persistence?: PersistentTerminalSessionRecord['session']['persistence']
  }) => void
}

export interface PersistentSshReattachRequest {
  readonly id: string
  readonly workspaceRoot: HostPath
  readonly ownerId: number
  readonly ownerGeneration: number
  readonly cols: number
  readonly rows: number
  readonly signal?: AbortSignal
  readonly prepareTerminal?: (
    reservation: PtyTerminalReservation,
    signal: AbortSignal,
  ) => Promise<PtyPreparedTerminal>
}

interface ActiveReattach {
  readonly ownerId: number
  readonly ownerGeneration: number
  readonly controller: AbortController
  readonly promise: Promise<StartPtyResponse>
}

interface ActiveReconcile {
  connectionGeneration: string | undefined
  host: ProjectHost
  rerunRequested: boolean
  readonly controller: AbortController
  done: Promise<void>
}

export class PersistentSshLifecycleCoordinator {
  private readonly stopSupervisorSubscription: Disposer
  private readonly inflightReattaches = new Map<string, ActiveReattach>()
  private readonly inflightReconciles = new Map<string, ActiveReconcile>()
  private disposed = false

  constructor(private readonly deps: PersistentSshLifecycleDeps) {
    this.stopSupervisorSubscription = deps.ptySupervisor.onPersistentLifecycle(
      (event) => {
        void this.handleSupervisorLifecycle(event).catch((error) => {
          console.warn('[terminal] persistent SSH lifecycle sync failed', error)
        })
      },
    )
  }

  buildSpawnCallbacks(spawnRecord: RecordTerminalSpawn): PtyPersistentSpawnCallbacks {
    const launchOperationId = randomUUID()
    const incarnation = randomUUID()
    return {
      ownerLineage: this.deps.sessions.ownerLineage,
      launchOperationId,
      incarnation,
      reserveBeforeDispatch: async () => {
        const reserved = await this.deps.sessions.reservePersistentSshLaunch({
          ...spawnRecord,
          launchOperationId,
          incarnation,
        })
        this.emitPersistenceChanged(reserved)
      },
      cancelBeforeCreate: async () => {
        await this.deps.sessions.cancelUnstartedPersistentSshLaunch(
          spawnRecord.id,
          launchOperationId,
        )
        this.deps.onPersistenceChanged?.({
          id: spawnRecord.id,
          root: spawnRecord.workspaceRoot,
          persistence: undefined,
        })
        this.deps.lifecycle.publish({
          hostId: asHostId(spawnRecord.workspaceRoot.hostId),
          terminalId: spawnRecord.id,
          ownerLineage: this.deps.sessions.ownerLineage,
          remoteIncarnation: incarnation,
          workspaceRoot: spawnRecord.workspaceRoot,
          phase: 'confirmed-absent',
          occurredAt: Date.now(),
        })
      },
      confirmCreated: async (identity) => {
        const confirmed = await this.deps.sessions.confirmPersistentSshCreated(
          spawnRecord.id,
          launchOperationId,
          {
            serverPid: identity.serverPid,
            serverStartTime: identity.serverStartTime,
            sessionId: identity.sessionId,
            paneId: identity.paneId,
            panePid: identity.panePid,
          },
        )
        if (confirmed) this.emitPersistenceChanged(confirmed)
        return {
          terminationPending: confirmed?.persistence.state === 'termination-pending',
        }
      },
      confirmLostDuringAttach: async (outcome) => {
        const current = this.deps.sessions.getPersistentSession(spawnRecord.id)
        if (!current || current.persistence.incarnation !== incarnation) return
        await this.recordConfirmedLoss(current, outcome)
      },
    }
  }

  authorizeReattach(request: AuthorizePersistentSshReattach): boolean {
    return this.deps.sessions.authorizePersistentReattach(request)
  }

  reattach(request: PersistentSshReattachRequest): Promise<StartPtyResponse> {
    const existing = this.inflightReattaches.get(request.id)
    if (
      existing &&
      existing.ownerId === request.ownerId &&
      existing.ownerGeneration === request.ownerGeneration &&
      !existing.controller.signal.aborted
    ) {
      return existing.promise
    }
    if (existing) existing.controller.abort()

    const controller = new AbortController()
    const cancel = () => controller.abort()
    request.signal?.addEventListener('abort', cancel, { once: true })
    if (request.signal?.aborted) controller.abort()

    const promise = this.runReattach(request, controller.signal).finally(() => {
      request.signal?.removeEventListener('abort', cancel)
      if (this.inflightReattaches.get(request.id)?.promise === promise) {
        this.inflightReattaches.delete(request.id)
      }
    })
    this.inflightReattaches.set(request.id, {
      ownerId: request.ownerId,
      ownerGeneration: request.ownerGeneration,
      controller,
      promise,
    })
    return promise
  }

  async terminate(
    id: string,
    expectedWorkspaceRoot?: HostPath,
    signal?: AbortSignal,
  ): Promise<TerminatePersistentTerminalResponse> {
    if (this.disposed || signal?.aborted) {
      return { outcome: 'termination-pending' }
    }
    const record = this.deps.sessions.getPersistentSession(id)
    if (!record) return { outcome: 'already-absent' }
    if (
      expectedWorkspaceRoot &&
      !hostPathEquals(record.session.workspaceRoot, expectedWorkspaceRoot)
    ) {
      throw new Error('Persistent SSH termination is not authorized for this workspace')
    }
    const pending = await this.deps.sessions.requestPersistentSshTermination(
      id,
      record.persistence.stopOperationId ?? randomUUID(),
    )
    if (this.disposed || signal?.aborted) {
      return { outcome: 'termination-pending' }
    }
    if (!pending) return { outcome: 'already-absent' }
    this.emitPersistenceChanged(pending)

    this.detachLocalAttachmentIfSameIncarnation(id, pending.persistence.incarnation)
    this.deps.lifecycle.publish({
      hostId: asHostId(pending.session.hostId),
      terminalId: id,
      ownerLineage: pending.persistence.ownerLineage,
      remoteIncarnation: pending.persistence.incarnation,
      workspaceRoot: pending.session.workspaceRoot,
      phase: 'termination-pending',
      occurredAt: Date.now(),
    })

    const host = this.deps.getHost(pending.session.hostId)
    if (!host || host.connectionState !== 'connected') {
      return {
        outcome: 'termination-pending',
        message: 'Host is offline; termination will be confirmed once reconnected.',
      }
    }

    let target = pending.target
    if (!target) {
      const reconciled = await this.deps.ptySupervisor.reconcilePersistentLaunch(
        host,
        {
          hostId: host.hostId,
          ownerLineage: pending.persistence.ownerLineage,
          launchOperationId: pending.persistence.launchOperationId,
        },
        signal,
      )
      if (this.disposed || signal?.aborted) {
        return { outcome: 'termination-pending' }
      }
      if (reconciled.status === 'absent') {
        await this.deps.sessions.completePersistentSshTermination(
          id,
          pending.persistence.incarnation,
        )
        if (this.disposed || signal?.aborted) {
          return { outcome: 'termination-pending' }
        }
        this.publishRemovedTermination(pending, 'confirmed-absent')
        return { outcome: 'already-absent' }
      }
      if (reconciled.status !== 'found') {
        return { outcome: 'termination-pending', message: reconciled.message }
      }
      const bound = await this.deps.sessions.confirmPersistentSshCreated(
        id,
        pending.persistence.launchOperationId,
        {
          serverPid: reconciled.identity.serverPid,
          serverStartTime: reconciled.identity.serverStartTime,
          sessionId: reconciled.identity.sessionId,
          paneId: reconciled.identity.paneId,
          panePid: reconciled.identity.panePid,
        },
      )
      if (this.disposed || signal?.aborted) {
        return { outcome: 'termination-pending' }
      }
      target = bound?.target
      if (!target) return { outcome: 'termination-pending' }
    }

    const result = await this.deps.ptySupervisor.terminatePersistent(host, target, signal)
    if (this.disposed || signal?.aborted) {
      return { outcome: 'termination-pending' }
    }
    if (result.status === 'terminated' || result.status === 'already-absent') {
      await this.deps.sessions.completePersistentSshTermination(
        id,
        pending.persistence.incarnation,
      )
      if (this.disposed || signal?.aborted) {
        return { outcome: 'termination-pending' }
      }
      this.publishRemovedTermination(
        pending,
        result.status === 'terminated' ? 'terminated' : 'confirmed-absent',
      )
      return { outcome: result.status }
    }
    return { outcome: 'termination-pending', message: result.message }
  }

  async terminateWorkspace(root: HostPath): Promise<void> {
    const records = this.deps.sessions.listUnresolvedPersistentSsh({
      workspaceRoot: root,
    })
    for (const record of records) {
      await this.terminate(record.session.id, root)
    }
  }

  async abandon(id: string): Promise<boolean> {
    const record = this.deps.sessions.getPersistentSession(id)
    if (!record) return false
    this.detachLocalAttachmentIfSameIncarnation(id, record.persistence.incarnation)
    const removed = await this.deps.sessions.abandonPersistentSsh(
      id,
      record.persistence.incarnation,
    )
    if (removed) {
      this.publishRemovedTermination(record, 'host-removed')
    }
    return removed
  }

  listUnresolved(filter?: {
    readonly hostId?: HostId | string
    readonly workspaceRoot?: HostPath
  }): readonly UnresolvedPersistentTerminal[] {
    return this.deps.sessions.listUnresolvedPersistentSsh(filter).map((record) => ({
      ...record.session,
      persistence: record.session.persistence!,
    }))
  }

  async reconcileHost(host: ProjectHost): Promise<void> {
    if (this.disposed || host.connectionState !== 'connected') return
    const records = this.deps.sessions.listUnresolvedPersistentSsh({
      hostId: host.hostId,
    })
    for (const record of records) {
      if (this.disposed || host.connectionState !== 'connected') break
      await this.reconcileSingle(host, record.session.id)
    }
  }

  async handleHostDisconnected(hostId: string): Promise<void> {
    const records = this.deps.sessions.listUnresolvedPersistentSsh({ hostId })
    for (const record of records) {
      if (record.persistence.state !== 'live') continue
      const updated = await this.deps.sessions
        .markPersistentSshUnknown(record.session.id, record.persistence.incarnation)
        .catch(() => undefined)
      if (updated) this.emitPersistenceChanged(updated)
    }
  }

  notifyWorkspaceRemoved(root: HostPath): void {
    const records = this.deps.sessions.listUnresolvedPersistentSsh({
      workspaceRoot: root,
    })
    for (const record of records) {
      this.deps.lifecycle.publish({
        hostId: asHostId(record.session.hostId),
        terminalId: record.session.id,
        ownerLineage: record.persistence.ownerLineage,
        remoteIncarnation: record.persistence.incarnation,
        workspaceRoot: record.session.workspaceRoot,
        phase: 'workspace-removed',
        occurredAt: Date.now(),
      })
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    void this.stopSupervisorSubscription()
    for (const active of this.inflightReattaches.values()) active.controller.abort()
    this.inflightReattaches.clear()
    for (const active of this.inflightReconciles.values()) active.controller.abort()
    this.inflightReconciles.clear()
  }

  private async runReattach(
    request: PersistentSshReattachRequest,
    signal: AbortSignal,
  ): Promise<StartPtyResponse> {
    const record = this.deps.sessions.getPersistentSession(request.id)
    if (!record) {
      throw new Error('Persistent SSH session record was not found')
    }
    if (record.persistence.state === 'termination-pending') {
      return {
        outcome: 'persistent-unavailable',
        reason: 'termination-pending',
        message: 'Terminal termination is pending for this SSH session.',
        retryable: false,
      }
    }
    if (
      record.persistence.state === 'confirmed-exited' ||
      record.persistence.state === 'confirmed-absent'
    ) {
      return {
        outcome: 'persistent-loss',
        status: record.persistence.state,
        exitCode: record.persistence.exitCode,
        signal: record.persistence.signal,
      }
    }
    if (
      !this.deps.sessions.authorizePersistentReattach({
        id: request.id,
        workspaceRoot: request.workspaceRoot,
      })
    ) {
      throw new Error('Persistent SSH reattachment is not authorized for this workspace')
    }

    const host = this.deps.getHost(record.session.hostId)
    if (!host || host.connectionState !== 'connected') {
      return {
        outcome: 'persistent-unavailable',
        reason: 'transport-unavailable',
        message: 'Connect to the SSH host before reattaching.',
        retryable: true,
      }
    }

    let target: PersistentTerminalTarget | undefined = record.target
    if (record.persistence.state === 'launching' || !target) {
      const reconciled = await this.deps.ptySupervisor.reconcilePersistentLaunch(
        host,
        {
          hostId: host.hostId,
          ownerLineage: record.persistence.ownerLineage,
          launchOperationId: record.persistence.launchOperationId,
        },
        signal,
      )
      if (reconciled.status === 'absent') {
        await this.recordConfirmedLoss(record, { status: 'confirmed-absent' })
        return { outcome: 'persistent-loss', status: 'confirmed-absent' }
      }
      if (reconciled.status !== 'found') {
        return {
          outcome: 'persistent-unavailable',
          reason: 'launch-uncertain',
          message: reconciled.message,
          retryable: true,
        }
      }
      const bound = await this.deps.sessions.confirmPersistentSshCreated(
        record.session.id,
        record.persistence.launchOperationId,
        {
          serverPid: reconciled.identity.serverPid,
          serverStartTime: reconciled.identity.serverStartTime,
          sessionId: reconciled.identity.sessionId,
          paneId: reconciled.identity.paneId,
          panePid: reconciled.identity.panePid,
        },
      )
      if (bound) this.emitPersistenceChanged(bound)
      if (bound?.persistence.state === 'termination-pending') {
        return {
          outcome: 'persistent-unavailable',
          reason: 'termination-pending',
          message: 'Terminal termination is pending for this SSH session.',
          retryable: false,
        }
      }
      if (reconciled.metadata.paneDead) {
        await this.recordConfirmedLoss(bound ?? record, {
          status: 'confirmed-exited',
          exitCode: reconciled.metadata.exitCode,
          signal: reconciled.metadata.signal,
        })
        return {
          outcome: 'persistent-loss',
          status: 'confirmed-exited',
          exitCode: reconciled.metadata.exitCode,
          signal: reconciled.metadata.signal,
        }
      }
      target = bound?.target
      if (!target) {
        return {
          outcome: 'persistent-unavailable',
          reason: 'launch-uncertain',
          message: 'Remote session target could not be bound.',
          retryable: true,
        }
      }
    }

    const provider = harnessProvider(record.session.providerId)
    const outcome = await this.deps.ptySupervisor.attachPersistent({
      host,
      target,
      provider,
      profileId: record.session.profileId,
      launchRevision: record.session.launchRevision,
      cwd: record.session.cwd,
      workspaceRoot: record.session.workspaceRoot,
      ownerId: request.ownerId,
      ownerGeneration: request.ownerGeneration,
      harnessSessionId: record.session.harnessSessionId,
      cols: request.cols,
      rows: request.rows,
      signal,
      prepareTerminal: request.prepareTerminal,
    })

    if (outcome.status === 'attached') {
      const updated = await this.deps.sessions
        .markPersistentSshLive(
          record.session.id,
          {
            serverPid: target.serverPid,
            serverStartTime: target.serverStartTime,
            sessionId: target.sessionId,
            paneId: target.paneId,
          },
          target.incarnation,
        )
        .catch(() => undefined)
      if (updated) this.emitPersistenceChanged(updated)
      return {
        ...terminalStartedResponse(outcome.info, true),
        persistence: { state: 'live' },
        ...(outcome.hydration.historyTruncated
          ? { historyTruncated: true as const }
          : {}),
        ...(!outcome.hydration.available ? { hydrationUnavailable: true as const } : {}),
      }
    }
    if (outcome.status === 'exited') {
      await this.recordConfirmedLoss(record, {
        status: 'confirmed-exited',
        exitCode: outcome.exitCode,
        signal: outcome.signal,
      })
      return {
        outcome: 'persistent-loss',
        status: 'confirmed-exited',
        exitCode: outcome.exitCode,
        signal: outcome.signal,
      }
    }
    if (outcome.status === 'absent') {
      await this.recordConfirmedLoss(record, { status: 'confirmed-absent' })
      return { outcome: 'persistent-loss', status: 'confirmed-absent' }
    }
    return {
      outcome: 'persistent-unavailable',
      reason: outcome.reason,
      message: outcome.message,
      retryable: outcome.retryable,
      detectedVersion: outcome.detectedVersion,
    }
  }

  private reconcileSingle(host: ProjectHost, id: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const connectionGeneration = host.streamLocal?.generation
    const existing = this.inflightReconciles.get(id)
    if (existing) {
      if (
        existing.connectionGeneration !== connectionGeneration ||
        existing.host !== host
      ) {
        existing.host = host
        existing.connectionGeneration = connectionGeneration
        existing.rerunRequested = true
      }
      return existing.done
    }
    const controller = new AbortController()
    const state: ActiveReconcile = {
      connectionGeneration,
      host,
      rerunRequested: false,
      controller,
      done: Promise.resolve(),
    }
    this.inflightReconciles.set(id, state)
    state.done = (async () => {
      try {
        while (!this.disposed && !controller.signal.aborted) {
          const targetHost = state.host
          state.rerunRequested = false
          if (targetHost.connectionState !== 'connected') break
          try {
            await this.runReconcileSingle(targetHost, id, controller.signal)
          } catch (error) {
            if (this.disposed || controller.signal.aborted) break
            if (!state.rerunRequested) throw error
          }
          if (!state.rerunRequested || this.disposed || controller.signal.aborted) break
        }
      } finally {
        if (this.inflightReconciles.get(id) === state) {
          this.inflightReconciles.delete(id)
        }
      }
    })()
    return state.done
  }

  private async runReconcileSingle(
    host: ProjectHost,
    id: string,
    signal: AbortSignal,
  ): Promise<void> {
    const stopped = (): boolean => this.disposed || signal.aborted
    if (stopped()) return
    const record = this.deps.sessions.getPersistentSession(id)
    if (!record || record.session.hostId !== String(host.hostId)) return
    const { persistence } = record
    if (persistence.state === 'termination-pending') {
      await this.terminate(id, undefined, signal)
      return
    }
    if (persistence.state === 'launching') {
      const result = await this.deps.ptySupervisor.reconcilePersistentLaunch(
        host,
        {
          hostId: host.hostId,
          ownerLineage: persistence.ownerLineage,
          launchOperationId: persistence.launchOperationId,
        },
        signal,
      )
      if (stopped()) return
      if (result.status === 'found') {
        const bound = await this.deps.sessions.confirmPersistentSshCreated(
          id,
          persistence.launchOperationId,
          {
            serverPid: result.identity.serverPid,
            serverStartTime: result.identity.serverStartTime,
            sessionId: result.identity.sessionId,
            paneId: result.identity.paneId,
            panePid: result.identity.panePid,
          },
        )
        if (stopped() || !bound) return
        const current = this.deps.sessions.getPersistentSession(id)
        if (
          !current ||
          current.persistence.launchOperationId !== persistence.launchOperationId ||
          current.persistence.incarnation !== persistence.incarnation
        ) {
          return
        }
        this.emitPersistenceChanged(current)
        if (result.metadata.paneDead) {
          await this.recordConfirmedLoss(current, {
            status: 'confirmed-exited',
            exitCode: result.metadata.exitCode,
            signal: result.metadata.signal,
          })
          return
        }
        if (current.persistence.state === 'termination-pending') {
          await this.terminate(id, undefined, signal)
          return
        }
        const live = this.deps.ptySupervisor.get(id)
        if (
          live?.persistent &&
          live.remoteIncarnation === current.persistence.incarnation
        ) {
          return
        }
        if (
          current.persistence.state === 'live' ||
          current.persistence.state === 'unknown'
        ) {
          this.deps.lifecycle.publish({
            hostId: host.hostId,
            terminalId: id,
            ownerLineage: current.persistence.ownerLineage,
            remoteIncarnation: current.persistence.incarnation,
            workspaceRoot: current.session.workspaceRoot,
            connectionGeneration: host.streamLocal?.generation,
            phase: 'detached',
            occurredAt: Date.now(),
          })
        }
      } else if (result.status === 'absent') {
        const current = this.deps.sessions.getPersistentSession(id)
        if (
          current &&
          current.persistence.launchOperationId === persistence.launchOperationId &&
          current.persistence.incarnation === persistence.incarnation
        ) {
          await this.recordConfirmedLoss(current, { status: 'confirmed-absent' })
        }
      }
      return
    }
    if (
      (persistence.state === 'unknown' || persistence.state === 'live') &&
      record.target
    ) {
      const result = await this.deps.ptySupervisor.queryPersistent(
        host,
        record.target,
        signal,
      )
      if (stopped()) return
      if (result.status === 'live') {
        const updated = await this.deps.sessions
          .markPersistentSshLive(
            id,
            {
              serverPid: record.target.serverPid,
              serverStartTime: record.target.serverStartTime,
              sessionId: record.target.sessionId,
              paneId: record.target.paneId,
            },
            record.target.incarnation,
          )
          .catch(() => undefined)
        if (stopped()) return
        if (updated) this.emitPersistenceChanged(updated)
      } else if (result.status === 'exited') {
        this.detachLocalAttachmentIfSameIncarnation(id, persistence.incarnation)
        await this.recordConfirmedLoss(record, {
          status: 'confirmed-exited',
          exitCode: result.exitCode,
          signal: result.signal,
        })
      } else if (result.status === 'absent') {
        this.detachLocalAttachmentIfSameIncarnation(id, persistence.incarnation)
        await this.recordConfirmedLoss(record, { status: 'confirmed-absent' })
      }
    }
  }

  private async handleSupervisorLifecycle(
    event: PtyPersistentLifecycleNotification,
  ): Promise<void> {
    if (this.disposed) return
    const { info, target } = event
    const base = {
      hostId: info.hostId,
      terminalId: info.id,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.incarnation,
      workspaceRoot: info.workspaceRoot,
      connectionGeneration: info.connectionGeneration,
      attachmentGeneration: info.attachmentGeneration,
      occurredAt: Date.now(),
    }
    if (event.kind === 'attached') {
      this.deps.lifecycle.publish({ ...base, phase: 'attached' })
      return
    }
    if (event.kind === 'detached') {
      // Publish detachment synchronously so subscribers revoke connection-scoped
      // authority immediately before any concurrent reattachment generation begins.
      this.deps.lifecycle.publish({ ...base, phase: 'detached' })
      const updated = await this.deps.sessions
        .markPersistentSshUnknown(info.id, target.incarnation)
        .catch(() => undefined)
      if (updated) this.emitPersistenceChanged(updated)
      return
    }
    const outcome =
      event.kind === 'confirmed-exited'
        ? ({
            status: 'confirmed-exited',
            exitCode: event.exitCode,
            signal: event.signal,
          } as const)
        : ({ status: 'confirmed-absent' } as const)
    const transition = await this.deps.sessions
      .markPersistentSshConfirmedLoss(info.id, outcome, target.incarnation)
      .catch(() => 'ignored' as const)
    if (transition === 'removed') {
      this.deps.onPersistenceChanged?.({
        id: info.id,
        root: info.workspaceRoot,
        persistence: undefined,
      })
      this.deps.lifecycle.publish({
        ...base,
        phase: event.kind === 'confirmed-exited' ? 'confirmed-exited' : 'terminated',
        exitCode: event.exitCode,
        signal: event.signal,
      })
    } else if (transition === 'updated') {
      const refreshed = this.deps.sessions.getPersistentSession(info.id)
      if (refreshed) this.emitPersistenceChanged(refreshed)
      this.deps.lifecycle.publish({
        ...base,
        phase: event.kind,
        exitCode: event.exitCode,
        signal: event.signal,
      })
    }
  }

  private async recordConfirmedLoss(
    record: PersistentTerminalSessionRecord,
    outcome:
      | {
          readonly status: 'confirmed-exited'
          readonly exitCode?: number
          readonly signal?: string
        }
      | { readonly status: 'confirmed-absent' },
  ): Promise<void> {
    if (this.disposed) return
    const transition = await this.deps.sessions.markPersistentSshConfirmedLoss(
      record.session.id,
      outcome,
      record.persistence.incarnation,
    )
    if (this.disposed) return
    if (transition === 'removed') {
      this.publishRemovedTermination(record, outcome.status)
    } else if (transition === 'updated') {
      const refreshed = this.deps.sessions.getPersistentSession(record.session.id)
      if (refreshed) this.emitPersistenceChanged(refreshed)
      this.deps.lifecycle.publish({
        hostId: asHostId(record.session.hostId),
        terminalId: record.session.id,
        ownerLineage: record.persistence.ownerLineage,
        remoteIncarnation: record.persistence.incarnation,
        workspaceRoot: record.session.workspaceRoot,
        phase: outcome.status,
        occurredAt: Date.now(),
        ...(outcome.status === 'confirmed-exited'
          ? { exitCode: outcome.exitCode, signal: outcome.signal }
          : {}),
      })
    }
  }

  private publishRemovedTermination(
    record: PersistentTerminalSessionRecord,
    phase: 'terminated' | 'confirmed-absent' | 'confirmed-exited' | 'host-removed',
  ): void {
    this.deps.onPersistenceChanged?.({
      id: record.session.id,
      root: record.session.workspaceRoot,
      persistence: undefined,
    })
    this.deps.lifecycle.publish({
      hostId: asHostId(record.session.hostId),
      terminalId: record.session.id,
      ownerLineage: record.persistence.ownerLineage,
      remoteIncarnation: record.persistence.incarnation,
      workspaceRoot: record.session.workspaceRoot,
      phase,
      occurredAt: Date.now(),
    })
  }

  private detachLocalAttachmentIfSameIncarnation(id: string, incarnation: string): void {
    const live = this.deps.ptySupervisor.get(id)
    if (live?.persistent && live.remoteIncarnation === incarnation) {
      this.deps.ptySupervisor.disposeSession(id, live.ownerId, live.ownerGeneration)
    }
  }

  private emitPersistenceChanged(record: PersistentTerminalSessionRecord): void {
    this.deps.onPersistenceChanged?.({
      id: record.session.id,
      root: record.session.workspaceRoot,
      persistence: record.session.persistence,
    })
  }
}
