import { randomUUID } from 'node:crypto'

import { hostPathEquals, LOCAL_HOST_ID, type HostPath } from '../../shared'
import type { Disposer, ProjectHost, PtyExit } from '../project-host/project-host'
import type { ManagedPty } from '../pty/pty-contract'
import type {
  RendererOwner,
  RendererResourceLease,
  RendererResourceScopes,
} from '../renderer-resource-scopes'
import type {
  TerminalLifecycleEvent,
  TerminalLifecyclePhase,
  TerminalLifecycleSource,
} from '../terminal/terminal-lifecycle-contract'
import { harnessProvider } from './bundled-harness-providers'
import type { HarnessRemoteImagePasteContract } from './harness-provider-contract'
import {
  RemoteImagePasteStorage,
  type RemoteImagePasteLeaseMetadata,
  type RemoteImagePasteReconcileEntry,
  type RemoteImagePasteStageOptions,
  type RemoteImagePasteStoragePort,
} from './remote-image-paste-storage'

export {
  RemoteImagePasteStorage,
  type RemoteImagePasteLeaseMetadata,
  type RemoteImagePasteReconcileEntry,
  type RemoteImagePasteReconcileSummary,
  type RemoteImagePasteStageOptions,
  type RemoteImagePasteStoragePort,
} from './remote-image-paste-storage'

export const REMOTE_IMAGE_PASTE_MAX_BYTES = 20 * 1024 * 1024
export const REMOTE_IMAGE_PASTE_MAX_PIXELS = 32 * 1024 * 1024
export const REMOTE_IMAGE_PASTE_MAX_DIMENSION = 8_192
export const REMOTE_IMAGE_PASTE_MAX_CONCURRENT = 2
export const REMOTE_IMAGE_PASTE_MAX_HOST_ITEMS = 16
export const REMOTE_IMAGE_PASTE_MAX_HOST_BYTES = 64 * 1024 * 1024
export const REMOTE_IMAGE_PASTE_TRANSFER_TIMEOUT_MS = 15_000
export const REMOTE_IMAGE_PASTE_TTL_MS = 24 * 60 * 60_000
const REMOTE_IMAGE_PASTE_SHUTDOWN_TIMEOUT_MS = 2_000
const MAX_RETIRED_EVENTS_PER_HOST = 256

export interface ClipboardPng {
  readonly width: number
  readonly height: number
  readonly bytes: Uint8Array
}

export interface ClipboardPngSource {
  read():
    | ClipboardPng
    | 'too-large'
    | undefined
    | Promise<ClipboardPng | 'too-large' | undefined>
}

export interface ImagePastePtys {
  get(id: string): ManagedPty | undefined
  isOwnedBy(id: string, ownerId: number, ownerGeneration?: number): boolean
  write(id: string, ownerId: number, data: string, ownerGeneration?: number): void
  onExit(cb: (info: ManagedPty, exit: PtyExit) => void): Disposer
}
type ImagePasteResources = Pick<RendererResourceScopes, 'assertCurrent' | 'register'>

export interface RemoteImagePasteCoordinatorOptions {
  readonly clipboard: ClipboardPngSource
  readonly ptys: ImagePastePtys
  readonly resources: ImagePasteResources
  readonly getHost: (hostId: string) => ProjectHost | undefined
  readonly lifecycle?: TerminalLifecycleSource
  readonly storage?: RemoteImagePasteStoragePort
  readonly setTimer?: typeof setTimeout
  readonly clearTimer?: typeof clearTimeout
  readonly now?: () => number
}

export type RemoteImagePasteOutcome =
  | { readonly outcome: 'forward-key' }
  | { readonly outcome: 'path-inserted' }
  | {
      readonly outcome: 'failed'
      readonly reason: 'busy' | 'image-too-large' | 'target-changed' | 'transfer-failed'
    }

interface ImagePasteTarget {
  readonly instanceId: string
  readonly terminalId: string
  readonly owner: RendererOwner
  readonly host: ProjectHost
  readonly workspaceRoot: HostPath
  readonly providerId: string
  readonly capabilityRevision: number
  readonly contract: HarnessRemoteImagePasteContract
  readonly persistent: boolean
  readonly ownerLineage?: string
  readonly remoteIncarnation?: string
  readonly attachmentGeneration?: number
}

interface ImagePasteState {
  readonly id: string
  readonly target: ImagePasteTarget
  readonly controller: AbortController
  readonly byteLength: number
  resource?: RendererResourceLease
  stageTask?: Promise<HostPath>
  cleanupTask?: Promise<void>
  path?: HostPath
  timer?: ReturnType<typeof setTimeout>
  retired: boolean
  retained: boolean
}

interface ReconciledImageRecord {
  readonly host: ProjectHost
  readonly entry: RemoteImagePasteReconcileEntry
  timer?: ReturnType<typeof setTimeout>
}

/**
 * Owns explicit local-clipboard to SSH-composer image paste (ADR-026, ADR-098).
 * Never watches the clipboard, parses terminal output, or submits the composer.
 */
export class RemoteImagePasteCoordinator {
  private readonly storage: RemoteImagePasteStoragePort
  private readonly setTimer: typeof setTimeout
  private readonly clearTimer: typeof clearTimeout
  private readonly now: () => number
  private readonly states = new Set<ImagePasteState>()
  private readonly activeTerminals = new Set<string>()
  private readonly reconciledHosts = new Set<string>()
  private readonly reconcileTasks = new Map<string, Promise<void>>()
  private readonly reconciledEntries = new Map<
    string,
    Map<string, ReconciledImageRecord>
  >()
  private readonly retiredEvents = new Map<string, Map<string, TerminalLifecycleEvent>>()
  private readonly pendingLifecycleReconcile = new Set<ProjectHost>()
  private readonly pendingCleanup = new Map<ProjectHost, Set<HostPath>>()
  private readonly hostDisposers = new Map<ProjectHost, () => void | Promise<void>>()
  private readonly disposePtyExit: () => void | Promise<void>
  private readonly disposeLifecycle?: () => void | Promise<void>
  private disposed = false

  constructor(private readonly options: RemoteImagePasteCoordinatorOptions) {
    this.storage = options.storage ?? new RemoteImagePasteStorage()
    this.setTimer = options.setTimer ?? setTimeout
    this.clearTimer = options.clearTimer ?? clearTimeout
    this.now = options.now ?? Date.now
    this.disposePtyExit = options.ptys.onExit((info) => this.retireTerminal(info))
    this.disposeLifecycle = options.lifecycle?.subscribe((event) =>
      this.handleLifecycleEvent(event),
    )
    const snapshot = options.lifecycle?.snapshot()
    if (snapshot) {
      for (const event of snapshot.sessions) {
        if (isReleaseLifecyclePhase(event.phase)) {
          this.handleLifecycleEvent(event)
        }
      }
    }
  }

  async paste(
    terminalId: string,
    owner: RendererOwner,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RemoteImagePasteOutcome> {
    const signal = options?.signal
    if (this.disposed || signal?.aborted || !isTerminalId(terminalId)) {
      return { outcome: 'failed', reason: 'target-changed' }
    }
    const target = this.resolveTarget(terminalId, owner)
    if (target === 'forward-key') return { outcome: 'forward-key' }
    if (!target) return { outcome: 'failed', reason: 'target-changed' }
    if (
      this.activeTerminals.has(terminalId) ||
      this.activeTerminals.size >= REMOTE_IMAGE_PASTE_MAX_CONCURRENT
    ) {
      return { outcome: 'failed', reason: 'busy' }
    }

    this.activeTerminals.add(terminalId)
    let image: ClipboardPng | 'too-large' | undefined
    try {
      image = await this.options.clipboard.read()
    } catch {
      return { outcome: 'failed', reason: 'transfer-failed' }
    } finally {
      this.activeTerminals.delete(terminalId)
    }
    if (this.disposed || signal?.aborted) {
      return { outcome: 'failed', reason: 'target-changed' }
    }
    const currentTarget = this.resolveTarget(terminalId, owner)
    if (
      !currentTarget ||
      currentTarget === 'forward-key' ||
      currentTarget.instanceId !== target.instanceId ||
      currentTarget.host !== target.host ||
      currentTarget.providerId !== target.providerId ||
      currentTarget.capabilityRevision !== target.capabilityRevision ||
      currentTarget.persistent !== target.persistent ||
      currentTarget.remoteIncarnation !== target.remoteIncarnation ||
      currentTarget.attachmentGeneration !== target.attachmentGeneration
    ) {
      return { outcome: 'failed', reason: 'target-changed' }
    }
    if (!image) return { outcome: 'forward-key' }
    if (image === 'too-large') return { outcome: 'failed', reason: 'image-too-large' }
    if (!boundedImage(image)) return { outcome: 'failed', reason: 'image-too-large' }
    if (
      this.activeTerminals.has(terminalId) ||
      this.activeTerminals.size >= REMOTE_IMAGE_PASTE_MAX_CONCURRENT
    ) {
      return { outcome: 'failed', reason: 'busy' }
    }

    const hostKey = reconcileKey(target.host.hostId, target.persistent)
    const needsReconcile =
      this.storage.reconcile !== undefined && !this.reconciledHosts.has(hostKey)
    if (!needsReconcile && !this.hasHostCapacity(target.host, image.bytes.byteLength)) {
      return { outcome: 'failed', reason: 'busy' }
    }

    const state: ImagePasteState = {
      id: randomUUID(),
      target,
      controller: new AbortController(),
      byteLength: image.bytes.byteLength,
      retired: false,
      retained: false,
    }
    try {
      state.resource = this.options.resources.register(
        owner,
        {
          lifetime: 'workspace',
          type: 'image-paste',
          root: target.workspaceRoot,
          id: state.id,
        },
        () => this.retire(state),
      )
    } catch {
      return { outcome: 'failed', reason: 'target-changed' }
    }
    this.states.add(state)
    this.activeTerminals.add(terminalId)
    const onAbort = () => {
      if (!state.retained) void this.retire(state)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      if (signal?.aborted) return { outcome: 'failed', reason: 'target-changed' }
      void this.drainPendingCleanup(target.host)
      if (needsReconcile && this.storage.reconcile) {
        const inflight = this.reconcileTasks.get(hostKey)
        if (inflight) {
          await withTimeout(
            inflight,
            REMOTE_IMAGE_PASTE_TRANSFER_TIMEOUT_MS,
            () => state.controller.abort(),
            this.setTimer,
            this.clearTimer,
          )
        }
        if (!this.reconciledHosts.has(hostKey)) {
          const summary = await withTimeout(
            this.storage.reconcile(target.host, state.controller.signal, {
              persistent: target.persistent,
            }),
            REMOTE_IMAGE_PASTE_TRANSFER_TIMEOUT_MS,
            () => state.controller.abort(),
            this.setTimer,
            this.clearTimer,
          )
          this.reconciledHosts.add(hostKey)
          this.pendingLifecycleReconcile.delete(target.host)
          this.recordReconciledEntries(target.host, summary.entries)
        }
        if (!this.isCurrent(state)) {
          return { outcome: 'failed', reason: 'target-changed' }
        }
        if (!this.hasHostCapacity(target.host, image.bytes.byteLength, state)) {
          return { outcome: 'failed', reason: 'busy' }
        }
      }
      const stageOptions: RemoteImagePasteStageOptions | undefined = target.persistent
        ? {
            persistent: true,
            ...(target.remoteIncarnation
              ? {
                  lease: {
                    hostId: target.host.hostId,
                    terminalId: target.terminalId,
                    remoteIncarnation: target.remoteIncarnation,
                    workspaceRoot: target.workspaceRoot,
                  },
                }
              : {}),
          }
        : undefined
      state.stageTask = (
        stageOptions
          ? this.storage.stage(
              target.host,
              image.bytes,
              state.controller.signal,
              stageOptions,
            )
          : this.storage.stage(target.host, image.bytes, state.controller.signal)
      ).then((path) => {
        state.path = path
        return path
      })
      const path = await withTimeout(
        state.stageTask,
        REMOTE_IMAGE_PASTE_TRANSFER_TIMEOUT_MS,
        () => state.controller.abort(),
        this.setTimer,
        this.clearTimer,
      )
      if (signal?.aborted || !this.isCurrent(state)) {
        return { outcome: 'failed', reason: 'target-changed' }
      }
      const input = target.contract.terminalInput(path)
      this.options.ptys.write(terminalId, owner.id, input, owner.generation)
      state.retained = true
      if (target.persistent) {
        // ADR-098: post-insertion lease binds to the remote session incarnation
        // via terminal-lifecycle-contract, surviving renderer/workspace revocation.
        state.resource?.release()
        state.resource = undefined
      }
      state.timer = this.setTimer(() => {
        if (state.resource) void state.resource.dispose()
        else void this.retire(state)
      }, REMOTE_IMAGE_PASTE_TTL_MS)
      return { outcome: 'path-inserted' }
    } catch {
      return {
        outcome: 'failed',
        reason: this.isCurrent(state) ? 'transfer-failed' : 'target-changed',
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.activeTerminals.delete(terminalId)
      if (!state.retained) await this.retire(state)
    }
  }

  async pasteOrForward(
    terminalId: string,
    owner: RendererOwner,
    fallbackData: string,
  ): Promise<void> {
    if (fallbackData !== '\x16' && fallbackData !== '\x1b\x16') return
    try {
      const result = await this.paste(terminalId, owner)
      if (
        result.outcome === 'forward-key' &&
        this.options.ptys.isOwnedBy(terminalId, owner.id, owner.generation)
      ) {
        this.options.ptys.write(terminalId, owner.id, fallbackData, owner.generation)
      }
    } catch {
      // A failed image path never degrades into unrelated prompt input.
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    void this.disposePtyExit()
    void this.disposeLifecycle?.()
    const shutdownTasks: Promise<void>[] = []
    for (const state of [...this.states]) {
      if (state.retained && state.target.persistent) {
        // ADR-098: surviving persistent SSH composers keep staged images across quit.
        if (state.timer) this.clearTimer(state.timer)
        state.resource?.release()
        state.resource = undefined
        this.states.delete(state)
      } else {
        shutdownTasks.push(this.retire(state, true))
      }
    }
    for (const records of this.reconciledEntries.values()) {
      for (const record of records.values()) {
        if (record.timer) this.clearTimer(record.timer)
      }
    }
    this.reconciledEntries.clear()
    for (const host of [...this.pendingCleanup.keys()]) {
      if (host.connectionState === 'connected') {
        shutdownTasks.push(this.drainPendingCleanup(host))
      }
    }
    await withTimeout(
      Promise.all(shutdownTasks),
      REMOTE_IMAGE_PASTE_SHUTDOWN_TIMEOUT_MS,
      () => undefined,
      this.setTimer,
      this.clearTimer,
    ).catch(() => undefined)
    for (const dispose of this.hostDisposers.values()) void dispose()
    this.hostDisposers.clear()
    this.pendingCleanup.clear()
    this.pendingLifecycleReconcile.clear()
    this.reconcileTasks.clear()
    this.retiredEvents.clear()
  }

  private resolveTarget(
    terminalId: string,
    owner: RendererOwner,
  ): ImagePasteTarget | 'forward-key' | undefined {
    if (!this.options.ptys.isOwnedBy(terminalId, owner.id, owner.generation)) {
      return undefined
    }
    const terminal = this.options.ptys.get(terminalId)
    if (!terminal) return undefined
    if (terminal.hostId === LOCAL_HOST_ID) return 'forward-key'
    const provider = harnessProvider(terminal.providerId)
    if (!provider.remoteImagePaste) return 'forward-key'
    const host = this.options.getHost(terminal.hostId)
    if (!host || host.connectionState !== 'connected') return undefined
    return {
      instanceId: terminal.instanceId,
      terminalId,
      owner,
      host,
      workspaceRoot: terminal.workspaceRoot,
      providerId: terminal.providerId,
      capabilityRevision: provider.remoteImagePaste.revision,
      contract: provider.remoteImagePaste,
      persistent: terminal.persistent === true,
      ownerLineage: terminal.ownerLineage,
      remoteIncarnation: terminal.remoteIncarnation,
      attachmentGeneration: terminal.attachmentGeneration,
    }
  }

  private isCurrent(state: ImagePasteState): boolean {
    if (
      this.disposed ||
      state.retired ||
      state.target.host.connectionState !== 'connected'
    ) {
      return false
    }
    try {
      this.options.resources.assertCurrent(state.target.owner)
    } catch {
      return false
    }
    const current = this.options.ptys.get(state.target.terminalId)
    if (!current || !sameTarget(current, state.target)) return false
    try {
      const provider = harnessProvider(current.providerId)
      return (
        provider.remoteImagePaste?.revision === state.target.capabilityRevision &&
        this.options.ptys.isOwnedBy(
          current.id,
          state.target.owner.id,
          state.target.owner.generation,
        )
      )
    } catch {
      return false
    }
  }

  private handleLifecycleEvent(event: TerminalLifecycleEvent): void {
    if (this.disposed) return
    if (event.phase === 'attached') {
      const host = this.options.getHost(event.hostId)
      if (host?.connectionState === 'connected') {
        if (this.pendingLifecycleReconcile.has(host)) {
          void this.reconcilePersistentForLifecycle(host)
        }
        void this.drainPendingCleanup(host)
      }
      return
    }
    if (event.phase === 'detached') {
      // Attachment loss revokes in-flight staging, never already-inserted persistent images.
      for (const state of [...this.states]) {
        if (
          !state.retained &&
          state.target.persistent &&
          matchesIncarnation(state.target, event) &&
          (event.attachmentGeneration === undefined ||
            state.target.attachmentGeneration === undefined ||
            state.target.attachmentGeneration <= event.attachmentGeneration)
        ) {
          void this.retire(state)
        }
      }
      return
    }
    // termination-pending | terminated | confirmed-exited | confirmed-absent |
    // workspace-removed | host-removed
    this.rememberRetiredEvent(event)
    for (const state of [...this.states]) {
      if (state.target.persistent && matchesIncarnation(state.target, event)) {
        void this.retire(state, false, event.phase === 'host-removed')
      }
    }
    this.retireReconciledForEvent(event)
    const hostKey = reconcileKey(event.hostId, true)
    if (this.storage.reconcile !== undefined && !this.reconciledHosts.has(hostKey)) {
      const host = this.options.getHost(event.hostId)
      if (host?.connectionState === 'connected') {
        void this.reconcilePersistentForLifecycle(host)
      } else if (host && event.phase !== 'host-removed') {
        this.pendingLifecycleReconcile.add(host)
        this.observeHost(host)
      }
    }
    if (event.phase === 'host-removed') {
      this.clearHostObserversIfRemoved(event.hostId)
    }
  }

  private rememberRetiredEvent(event: TerminalLifecycleEvent): void {
    let byIncarnation = this.retiredEvents.get(event.hostId)
    if (!byIncarnation) {
      byIncarnation = new Map()
      this.retiredEvents.set(event.hostId, byIncarnation)
    }
    const key = `${event.terminalId}:${event.remoteIncarnation}`
    byIncarnation.set(key, event)
    if (byIncarnation.size > MAX_RETIRED_EVENTS_PER_HOST) {
      const oldest = byIncarnation.keys().next().value
      if (oldest !== undefined) byIncarnation.delete(oldest)
    }
  }

  private retireReconciledForEvent(event: TerminalLifecycleEvent): void {
    const records = this.reconciledEntries.get(event.hostId)
    if (!records) return
    const hostRemoved = event.phase === 'host-removed'
    for (const [rawPath, record] of [...records.entries()]) {
      if (!record.entry.lease || !matchesLeaseEvent(record.entry.lease, event)) {
        continue
      }
      if (record.timer) this.clearTimer(record.timer)
      records.delete(rawPath)
      const host = this.options.getHost(event.hostId) ?? record.host
      if (!hostRemoved || host.connectionState === 'connected') {
        void this.cleanupPath(host, record.entry.path, !hostRemoved)
      }
    }
    if (records.size === 0) this.reconciledEntries.delete(event.hostId)
  }

  private reconcilePersistentForLifecycle(host: ProjectHost): Promise<void> {
    if (
      this.disposed ||
      !this.storage.reconcile ||
      host.connectionState !== 'connected'
    ) {
      return Promise.resolve()
    }
    const hostKey = reconcileKey(host.hostId, true)
    if (this.reconciledHosts.has(hostKey)) {
      this.pendingLifecycleReconcile.delete(host)
      this.releaseIdleHostObserver(host)
      return Promise.resolve()
    }
    const existing = this.reconcileTasks.get(hostKey)
    if (existing) return existing
    const controller = new AbortController()
    const task = withTimeout(
      this.storage.reconcile(host, controller.signal, { persistent: true }),
      REMOTE_IMAGE_PASTE_TRANSFER_TIMEOUT_MS,
      () => controller.abort(),
      this.setTimer,
      this.clearTimer,
    )
      .then((summary) => {
        if (this.disposed) return
        this.reconciledHosts.add(hostKey)
        this.pendingLifecycleReconcile.delete(host)
        this.recordReconciledEntries(host, summary.entries)
        this.releaseIdleHostObserver(host)
      })
      .catch(() => {
        // Keep pending lifecycle reconciliation for a subsequent reconnect or paste.
      })
      .finally(() => {
        if (this.reconcileTasks.get(hostKey) === task) {
          this.reconcileTasks.delete(hostKey)
        }
      })
    this.reconcileTasks.set(hostKey, task)
    return task
  }

  private findMatchingReleaseEvent(
    lease: RemoteImagePasteLeaseMetadata | undefined,
  ): TerminalLifecycleEvent | undefined {
    if (!lease) return undefined
    const remembered = this.retiredEvents.get(lease.hostId)
    if (remembered) {
      for (const event of remembered.values()) {
        if (matchesLeaseEvent(lease, event)) return event
      }
    }
    const snapshot = this.options.lifecycle?.snapshot()
    if (snapshot) {
      for (const event of snapshot.sessions) {
        if (isReleaseLifecyclePhase(event.phase) && matchesLeaseEvent(lease, event)) {
          return event
        }
      }
    }
    return undefined
  }

  private clearHostObserversIfRemoved(hostId: string): void {
    const currentHost = this.options.getHost(hostId)
    if (currentHost) return
    for (const [host, dispose] of [...this.hostDisposers.entries()]) {
      if (host.hostId !== hostId) continue
      this.hostDisposers.delete(host)
      this.pendingCleanup.delete(host)
      this.pendingLifecycleReconcile.delete(host)
      void dispose()
    }
    for (const host of [...this.pendingLifecycleReconcile]) {
      if (host.hostId === hostId) this.pendingLifecycleReconcile.delete(host)
    }
    const records = this.reconciledEntries.get(hostId)
    if (records) {
      for (const record of records.values()) {
        if (record.timer) this.clearTimer(record.timer)
      }
      this.reconciledEntries.delete(hostId)
    }
    this.retiredEvents.delete(hostId)
  }

  private retireTerminal(info: ManagedPty): void {
    for (const state of [...this.states]) {
      if (state.target.terminalId !== info.id) continue
      if (state.target.persistent) {
        if (
          info.remoteIncarnation !== undefined &&
          state.target.remoteIncarnation !== info.remoteIncarnation
        ) {
          continue
        }
        void this.retire(state)
      } else {
        if (state.resource) void state.resource.dispose()
        else void this.retire(state)
      }
    }
  }

  private recordReconciledEntries(
    host: ProjectHost,
    entries: readonly RemoteImagePasteReconcileEntry[],
  ): void {
    if (entries.length === 0) return
    const trackedPaths = new Set<string>()
    for (const state of this.states) {
      if (!state.retired && state.path && state.target.host.hostId === host.hostId) {
        trackedPaths.add(state.path.path)
      }
    }
    let records = this.reconciledEntries.get(host.hostId)
    if (!records) {
      records = new Map()
      this.reconciledEntries.set(host.hostId, records)
    }
    const now = this.now()
    for (const entry of entries) {
      if (trackedPaths.has(entry.path.path) || records.has(entry.path.path)) continue
      const releaseEvent = this.findMatchingReleaseEvent(entry.lease)
      if (releaseEvent) {
        const retryOnReconnect = releaseEvent.phase !== 'host-removed'
        if (retryOnReconnect || host.connectionState === 'connected') {
          void this.cleanupPath(host, entry.path, retryOnReconnect)
        }
        continue
      }
      const remainingMs = Math.min(
        REMOTE_IMAGE_PASTE_TTL_MS,
        Math.max(0, entry.mtimeMs + REMOTE_IMAGE_PASTE_TTL_MS - now),
      )
      if (remainingMs === 0) {
        void this.cleanupPath(host, entry.path)
        continue
      }
      const record: ReconciledImageRecord = { host, entry }
      record.timer = this.setTimer(() => {
        this.expireReconciledEntry(host.hostId, entry.path.path)
      }, remainingMs)
      records.set(entry.path.path, record)
    }
    if (records.size === 0) this.reconciledEntries.delete(host.hostId)
  }

  private expireReconciledEntry(hostId: string, rawPath: string): void {
    const records = this.reconciledEntries.get(hostId)
    const record = records?.get(rawPath)
    if (!record) return
    if (record.timer) this.clearTimer(record.timer)
    records!.delete(rawPath)
    if (records!.size === 0) this.reconciledEntries.delete(hostId)
    if (this.disposed) return
    const currentHost = this.options.getHost(hostId) ?? record.host
    void this.cleanupPath(currentHost, record.entry.path)
  }

  private pruneExpiredReconciled(hostId: string): void {
    const records = this.reconciledEntries.get(hostId)
    if (!records) return
    const now = this.now()
    for (const [rawPath, record] of [...records.entries()]) {
      if (record.entry.mtimeMs + REMOTE_IMAGE_PASTE_TTL_MS <= now) {
        this.expireReconciledEntry(hostId, rawPath)
      }
    }
  }

  private hasHostCapacity(
    host: ProjectHost,
    byteLength: number,
    excluding?: ImagePasteState,
  ): boolean {
    this.pruneExpiredReconciled(host.hostId)
    const trackedPaths = new Set<string>()
    let count = 0
    let bytes = byteLength
    for (const state of this.states) {
      if (
        state === excluding ||
        state.retired ||
        state.target.host.hostId !== host.hostId
      ) {
        continue
      }
      count += 1
      bytes += state.byteLength
      if (state.path) trackedPaths.add(state.path.path)
    }
    const reconciled = this.reconciledEntries.get(host.hostId)
    if (reconciled) {
      for (const [rawPath, record] of reconciled) {
        if (trackedPaths.has(rawPath)) continue
        count += 1
        bytes += record.entry.byteLength
      }
    }
    return (
      count < REMOTE_IMAGE_PASTE_MAX_HOST_ITEMS &&
      bytes <= REMOTE_IMAGE_PASTE_MAX_HOST_BYTES
    )
  }

  private retire(
    state: ImagePasteState,
    awaitPending = false,
    hostRemoved = false,
  ): Promise<void> {
    if (state.retired) {
      return awaitPending && state.cleanupTask ? state.cleanupTask : Promise.resolve()
    }
    state.retired = true
    state.controller.abort()
    if (state.timer) this.clearTimer(state.timer)
    state.resource?.release()
    state.resource = undefined
    const host = this.options.getHost(state.target.host.hostId) ?? state.target.host
    const canDelete = !hostRemoved || host.connectionState === 'connected'
    const removePath = (path: HostPath) =>
      canDelete ? this.cleanupPath(host, path, !hostRemoved) : Promise.resolve()
    const cleanupTask = state.path
      ? removePath(state.path)
      : state.stageTask?.then(
          (path) => removePath(path),
          () => undefined,
        )
    if (!cleanupTask) {
      this.states.delete(state)
      return Promise.resolve()
    }
    state.cleanupTask = cleanupTask.finally(() => this.states.delete(state))
    return awaitPending || state.path ? state.cleanupTask : Promise.resolve()
  }

  private async cleanupPath(
    host: ProjectHost,
    path: HostPath,
    retryOnReconnect = true,
  ): Promise<void> {
    try {
      await this.storage.remove(host, path)
    } catch {
      if (this.disposed || !retryOnReconnect) return
      let paths = this.pendingCleanup.get(host)
      if (!paths) {
        paths = new Set()
        this.pendingCleanup.set(host, paths)
      }
      paths.add(path)
      this.observeHost(host)
    }
  }

  private observeHost(host: ProjectHost): void {
    if (this.disposed || this.hostDisposers.has(host)) return
    this.hostDisposers.set(
      host,
      host.onConnectionState((state) => {
        if (state !== 'connected') return
        if (this.pendingLifecycleReconcile.has(host)) {
          void this.reconcilePersistentForLifecycle(host)
        }
        void this.drainPendingCleanup(host)
      }),
    )
  }

  private async drainPendingCleanup(host: ProjectHost): Promise<void> {
    const paths = this.pendingCleanup.get(host)
    if (!paths || host.connectionState !== 'connected') return
    for (const path of [...paths]) {
      try {
        await this.storage.remove(host, path)
        paths.delete(path)
      } catch {
        break
      }
    }
    if (paths.size === 0) {
      this.pendingCleanup.delete(host)
      this.releaseIdleHostObserver(host)
    }
  }

  private releaseIdleHostObserver(host: ProjectHost): void {
    if (this.pendingCleanup.has(host) || this.pendingLifecycleReconcile.has(host)) return
    const dispose = this.hostDisposers.get(host)
    if (!dispose) return
    this.hostDisposers.delete(host)
    void Promise.resolve(dispose()).catch(() => undefined)
  }
}

function isReleaseLifecyclePhase(phase: TerminalLifecyclePhase): boolean {
  return (
    phase === 'termination-pending' ||
    phase === 'terminated' ||
    phase === 'confirmed-exited' ||
    phase === 'confirmed-absent' ||
    phase === 'workspace-removed' ||
    phase === 'host-removed'
  )
}

function matchesLeaseEvent(
  lease: RemoteImagePasteLeaseMetadata,
  event: TerminalLifecycleEvent,
): boolean {
  if (
    lease.hostId !== event.hostId ||
    lease.terminalId !== event.terminalId ||
    lease.remoteIncarnation !== event.remoteIncarnation
  ) {
    return false
  }
  if (event.phase === 'workspace-removed') {
    return hostPathEquals(lease.workspaceRoot, event.workspaceRoot)
  }
  return true
}

function reconcileKey(hostId: string, persistent: boolean): string {
  return `${hostId}:${persistent ? 'persistent' : 'default'}`
}

function matchesIncarnation(
  target: ImagePasteTarget,
  event: TerminalLifecycleEvent,
): boolean {
  if (target.host.hostId !== event.hostId || target.terminalId !== event.terminalId) {
    return false
  }
  if (target.remoteIncarnation !== undefined) {
    return target.remoteIncarnation === event.remoteIncarnation
  }
  return true
}

function boundedImage(image: ClipboardPng): boolean {
  return (
    Number.isSafeInteger(image.width) &&
    Number.isSafeInteger(image.height) &&
    image.width > 0 &&
    image.height > 0 &&
    image.width <= REMOTE_IMAGE_PASTE_MAX_DIMENSION &&
    image.height <= REMOTE_IMAGE_PASTE_MAX_DIMENSION &&
    image.width * image.height <= REMOTE_IMAGE_PASTE_MAX_PIXELS &&
    image.bytes.byteLength > 0 &&
    image.bytes.byteLength <= REMOTE_IMAGE_PASTE_MAX_BYTES
  )
}

function sameTarget(current: ManagedPty | undefined, target: ImagePasteTarget): boolean {
  return Boolean(
    current &&
    current.instanceId === target.instanceId &&
    current.id === target.terminalId &&
    current.ownerId === target.owner.id &&
    current.ownerGeneration === target.owner.generation &&
    current.hostId === target.host.hostId &&
    current.providerId === target.providerId &&
    hostPathEquals(current.workspaceRoot, target.workspaceRoot) &&
    (current.persistent === true) === target.persistent &&
    current.remoteIncarnation === target.remoteIncarnation &&
    current.attachmentGeneration === target.attachmentGeneration,
  )
}

function isTerminalId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(value)
}

function withTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  schedule: typeof setTimeout,
  cancel: typeof clearTimeout,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    task,
    new Promise<T>((_resolve, reject) => {
      timer = schedule(() => {
        onTimeout()
        reject(new Error('Remote image transfer timed out'))
      }, timeoutMs)
    }),
  ]).finally(() => {
    if (timer) cancel(timer)
  })
}
