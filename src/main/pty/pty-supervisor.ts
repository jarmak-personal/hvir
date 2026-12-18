/**
 * Single public authority for live PTYs, renderer generations and workspace binding.
 * Only this facade may call ProjectHost.spawnPty.
 */
import { randomUUID } from 'node:crypto'
import type { TerminalInputSource } from '../../shared/terminal-input'
import {
  hostPathEquals,
  type HarnessTerminalInputCapabilities,
  type HostPath,
} from '../../shared'
import {
  PtyWriteConfirmedRevokedError,
  type Disposer,
  type PersistentTerminalAttachment,
  type PersistentTerminalLaunchOpQuery,
  type PersistentTerminalLaunchOpResult,
  type PersistentTerminalQueryResult,
  type PersistentTerminalTarget,
  type PersistentTerminalTerminateResult,
  type ProjectHost,
  type PtyExit,
  type PtyProcess,
  type PtyWriteData,
} from '../project-host/project-host'
import { harnessTerminalInputCapabilities } from '../harness/harness-provider-capabilities'
import {
  PtyStartUnavailableError,
  type PtyPersistentAttachOutcome,
  type PtyPersistentAttachRequest,
  type PtyPersistentLifecycleNotification,
  type PtySpawnRequest,
  type PtyPreparedTerminal,
  type ManagedPty,
  type ObservedManagedPty,
  type PtyStreamHandlers,
  type PtySupervisorDiagnostic,
  type PtySupervisorOptions,
  type PtyAgentEnvironmentProvider,
} from './pty-contract'
import { PtyLaunchAdmission } from './pty-launch-admission'
import { PtyTerminalOutput, PtyTerminalOutputBudget } from './pty-terminal-output'
import { PtyStreamAttachment } from './pty-stream-attachment'
import { PtySessionObservation } from './pty-session-observation'
import {
  PtySessionLifetime,
  waitForPendingPtyExits,
  type PendingPtyExit,
} from './pty-session-lifetime'
import {
  assertValidPreparedGeometry,
  buildManagedPtyInfo,
  buildPersistentAttachEntryInput,
  buildPersistentCreateSpec,
  buildSpawnEntryInput,
  composeSpawnEnvironment,
  connectPreparedPtyTerminal,
  resolveSpawnRequest,
  type InstallPtyEntryInput,
} from './pty-launch-context'
import {
  PersistentAttachTracker,
  PtyPersistentLifetime,
  createAndAttachPersistentSession,
  isClassifiedEarlyPtyExit,
  missingPersistentPortError,
  missingPersistentPortOutcome,
  ptyLifetimeBucket,
  supersededPersistentAttachError,
  supersededPersistentAttachOutcome,
  type PersistentAttachLease,
} from './pty-persistent-lifetime'

export * from './pty-contract'

interface Entry {
  info: ManagedPty
  readonly lifetime: PtySessionLifetime | PtyPersistentLifetime
  readonly persistentTarget?: PersistentTerminalTarget
  readonly stream: PtyStreamAttachment
  readonly observation: PtySessionObservation
  readonly terminal?: PtyTerminalOutput
  readonly terminalInput: HarnessTerminalInputCapabilities
  rendererReattachPending: boolean
}

export class PtySupervisor {
  private agentTargetEnvironment?: PtyAgentEnvironmentProvider
  agentEnvironment(provider: PtyAgentEnvironmentProvider): () => void {
    this.agentTargetEnvironment = provider
    return () => {
      if (this.agentTargetEnvironment === provider)
        this.agentTargetEnvironment = undefined
    }
  }
  private readonly terminalOutputBudget = new PtyTerminalOutputBudget()
  private readonly entries = new Map<string, Entry>()
  private readonly globalExitListeners = new Set<
    (info: ManagedPty, exit: PtyExit) => void
  >()
  private readonly identityListeners = new Set<(info: ManagedPty) => void>()
  private readonly observationListeners = new Set<() => void>()
  private readonly persistentLifecycleListeners = new Set<
    (event: PtyPersistentLifecycleNotification) => void
  >()
  private readonly identityAcceptances = new Set<Promise<boolean>>()
  private readonly persistentAttaches = new PersistentAttachTracker()
  private readonly admission: PtyLaunchAdmission

  constructor(private readonly options: PtySupervisorOptions = {}) {
    this.admission = new PtyLaunchAdmission(options.bulkStartConcurrencyPerHost ?? 2)
  }

  /** Spawn a PTY. The one and only site that calls `host.spawnPty` or `host.persistentTerminals`. */
  async spawn(req: PtySpawnRequest): Promise<ManagedPty> {
    const sessionId = req.sessionId ?? randomUUID()
    const instanceId = randomUUID()
    const resolvedSpawn = resolveSpawnRequest(req, sessionId)
    const {
      effectiveCapabilities,
      launchMode,
      resumed,
      diagnosticContext,
      artifact,
      harnessSessionId,
      discovery,
    } = resolvedSpawn
    if (this.entries.has(sessionId) || this.admission.has(sessionId)) {
      this.reportDiagnostic({ kind: 'pty-spawn-failed', ...diagnosticContext })
      throw new Error(`PTY session '${sessionId}' is already active`)
    }
    const pending = this.admission.reserve(
      sessionId,
      {
        ownerId: req.ownerId,
        ownerGeneration: req.ownerGeneration ?? 0,
        workspaceRoot: req.workspaceRoot ?? req.cwd,
      },
      req.signal,
    )
    if (resumed && !harnessSessionId) {
      pending.release()
      this.reportDiagnostic({ kind: 'pty-spawn-failed', ...diagnosticContext })
      throw new Error(
        `Harness '${req.provider.manifest.id}' resume requires an exact session id`,
      )
    }
    let discoverySnapshot: unknown
    let discoveryReady = false
    let releaseDiscoveryLaunch: Disposer | undefined
    let releaseStartAdmission: Disposer | undefined
    let pty: PtyProcess | undefined
    let persistentCreated:
      | {
          readonly target: PersistentTerminalTarget
          readonly attachment: PersistentTerminalAttachment
          readonly attachmentGeneration: number
        }
      | undefined
    let persistentLease: PersistentAttachLease | undefined
    let prepared: PtyPreparedTerminal | undefined
    let columns = req.cols,
      rows = req.rows
    let launchedAtMs: number
    const persistentPort = req.host.persistentTerminals
    try {
      if (req.persistent && !persistentPort) throw missingPersistentPortError()
      if (req.persistent) {
        persistentLease = this.persistentAttaches.begin(sessionId, pending.signal)
      }
      if (req.admission === 'bulk') {
        releaseStartAdmission = await this.admission.acquireBulk(
          req.host.hostId,
          pending.signal,
        )
        pending.assertCurrent()
      }
      if (discovery) {
        releaseDiscoveryLaunch = await this.admission.reserveDiscoveryLaunch(
          `${req.host.hostId}:${req.provider.manifest.id}`,
        )
        pending.assertCurrent()
        try {
          discoverySnapshot = await discovery.snapshot(req.host, artifact)
          discoveryReady = true
        } catch (error) {
          throw new PtyStartUnavailableError('identity-baseline-unavailable', error)
        }
      }

      pending.assertCurrent()
      const defaultShell = await req.host.defaultShell()
      pending.assertCurrent()
      if (req.prepareTerminal) {
        prepared = await req.prepareTerminal(
          {
            sessionId,
            instanceId,
            ownerId: req.ownerId,
            ownerGeneration: req.ownerGeneration ?? 0,
            workspaceRoot: req.workspaceRoot ?? req.cwd,
          },
          pending.signal,
        )
        pending.assertCurrent()
        assertValidPreparedGeometry(prepared)
        columns = prepared.columns
        rows = prepared.rows
      }
      const resolved = req.resolveLaunchSpec
        ? await req.resolveLaunchSpec({ cols: columns ?? 80, rows: rows ?? 24 })
        : undefined
      pending.assertCurrent()
      const agent = this.agentTargetEnvironment
        ? await this.agentTargetEnvironment(
            {
              instanceId,
              ownerId: req.ownerId,
              ownerGeneration: req.ownerGeneration ?? 0,
              workspaceRoot: req.workspaceRoot ?? req.cwd,
            },
            pending.signal,
          )
        : undefined
      pending.assertCurrent()
      const launch = composeSpawnEnvironment({
        req,
        sessionId,
        harnessSessionId,
        effectiveCapabilities,
        launchMode,
        defaultShell,
        resolved,
        agent,
        cols: columns,
        rows,
      })
      if (req.persistent) {
        const callbacks = req.persistent
        launchedAtMs = Date.now()
        persistentCreated = await createAndAttachPersistentSession({
          port: persistentPort!,
          spec: buildPersistentCreateSpec({
            host: req.host,
            sessionId,
            cwd: req.cwd,
            callbacks,
            launch,
            cols: columns,
            rows,
          }),
          callbacks,
          signal: pending.signal,
          attachLease: persistentLease!,
          beforeDispatch: req.beforeDispatch,
          onDispatch: req.onDispatch,
          cols: columns,
          rows,
        })
      } else {
        if (req.beforeDispatch) await req.beforeDispatch()
        pending.assertCurrent()
        launchedAtMs = Date.now()
        req.onDispatch?.()
        pty = await req.host.spawnPty({
          file: launch.file,
          args: launch.args,
          cwd: req.cwd,
          env: launch.env,
          unsetEnv: launch.unsetEnv,
          pathPrefix: launch.pathPrefix,
          cols: columns,
          rows,
        })
      }
      // Keep same-provider baselines ordered through PTY creation, but never
      // hold a later terminal behind the bounded post-launch identity scan.
      void releaseDiscoveryLaunch?.()
      releaseDiscoveryLaunch = undefined
    } catch (error) {
      persistentLease?.release()
      try {
        await prepared?.dispose()
      } catch {
        /* Preserve the launch failure. */
      }
      void releaseDiscoveryLaunch?.()
      if (!(error instanceof PtyStartUnavailableError) && !pending.cancelled) {
        this.reportDiagnostic({ kind: 'pty-spawn-failed', ...diagnosticContext })
      }
      throw error
    } finally {
      void releaseStartAdmission?.()
      pending.release()
    }

    try {
      if (pending.cancelled) {
        if (persistentCreated) persistentCreated.attachment.detach()
        else pty?.kill()
        await prepared?.dispose().catch(() => undefined)
        throw new Error(`PTY session '${sessionId}' was cancelled before it started`)
      }
      if (persistentCreated && !persistentLease!.isCurrent()) {
        persistentCreated.attachment.detach()
        await prepared?.dispose().catch(() => undefined)
        throw supersededPersistentAttachError()
      }
      const info = await this.installEntry(
        buildSpawnEntryInput({
          req,
          sessionId,
          instanceId,
          resolved: resolvedSpawn,
          startedAt: launchedAtMs,
          discoverySnapshot,
          discoveryReady,
          localPty: pty,
          persistent: persistentCreated,
          prepared,
        }),
      )
      this.reportDiagnostic({ kind: 'pty-spawned', ...diagnosticContext })
      this.publishObservation()
      return info
    } finally {
      persistentLease?.release()
    }
  }

  /** Reattach to an exact surviving persistent SSH session without provider launch composition. */
  async attachPersistent(
    req: PtyPersistentAttachRequest,
  ): Promise<PtyPersistentAttachOutcome> {
    const port = req.host.persistentTerminals
    if (!port) return missingPersistentPortOutcome()
    const sessionId = req.target.terminalId
    const instanceId = randomUUID()
    const lease = this.persistentAttaches.begin(sessionId, req.signal)
    try {
      const attached = await this.persistentAttaches.attachWithLease(
        port,
        req,
        instanceId,
        lease,
      )
      if (attached.status !== 'attached') return attached
      if (!lease.isCurrent()) {
        attached.attachment.detach()
        await attached.prepared?.dispose().catch(() => undefined)
        return supersededPersistentAttachOutcome()
      }
      const existing = this.entries.get(sessionId)
      if (existing) this.disposeEntry(sessionId, existing)
      const info = await this.installEntry(
        buildPersistentAttachEntryInput(req, instanceId, attached),
      )
      this.publishObservation()
      return {
        status: 'attached',
        info,
        hydration: attached.attachment.hydration,
        metadata: attached.attachment.metadata,
      }
    } finally {
      lease.release()
    }
  }

  reconcilePersistentLaunch(
    host: ProjectHost,
    query: PersistentTerminalLaunchOpQuery,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalLaunchOpResult> {
    const port = host.persistentTerminals
    if (!port)
      return Promise.resolve({
        status: 'unreachable',
        message: 'Host has no persistent SSH capability',
      })
    return port.queryByLaunchOp(query, signal)
  }

  queryPersistent(
    host: ProjectHost,
    target: PersistentTerminalTarget,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalQueryResult> {
    const port = host.persistentTerminals
    if (!port)
      return Promise.resolve({
        status: 'unreachable',
        message: 'Host has no persistent SSH capability',
      })
    return port.queryExact(target, signal)
  }

  terminatePersistent(
    host: ProjectHost,
    target: PersistentTerminalTarget,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalTerminateResult> {
    const existing = this.entries.get(target.terminalId)
    if (existing?.persistentTarget?.incarnation === target.incarnation) {
      this.disposeEntry(target.terminalId, existing)
      this.publishObservation()
    }
    const port = host.persistentTerminals
    if (!port)
      return Promise.resolve({
        status: 'uncertain',
        message: 'Host has no persistent SSH capability',
      })
    return port.terminateExact(target, signal)
  }

  onPersistentLifecycle(
    cb: (event: PtyPersistentLifecycleNotification) => void,
  ): Disposer {
    this.persistentLifecycleListeners.add(cb)
    return () => {
      this.persistentLifecycleListeners.delete(cb)
    }
  }

  /** Attach renderer stream handlers. Returns a disposer that detaches them. */
  attach(
    id: string,
    ownerId: number,
    handlers: PtyStreamHandlers,
    ownerGeneration?: number,
  ): Disposer {
    const entry = this.requireOwned(id, ownerId, ownerGeneration)
    const detach = entry.stream.attach(handlers)
    if (handlers.onData) entry.rendererReattachPending = false
    return detach
  }

  /**
   * Preserve an attached live PTY while replacing only its renderer document.
   * Detached output returns to the bounded replay buffer until the new document attaches.
   */
  transferRendererSession(
    id: string,
    ownerId: number,
    ownerGeneration: number,
    nextOwnerId: number,
    nextOwnerGeneration: number,
  ): boolean {
    const entry = this.entries.get(id)
    if (
      !entry ||
      !entry.lifetime.current ||
      entry.info.ownerId !== ownerId ||
      entry.info.ownerGeneration !== ownerGeneration ||
      (!entry.stream.attached && !entry.rendererReattachPending)
    ) {
      return false
    }
    entry.stream.detachForTransfer()
    entry.rendererReattachPending = true
    entry.info = {
      ...entry.info,
      ownerId: nextOwnerId,
      ownerGeneration: nextOwnerGeneration,
    }
    this.publishObservation()
    return true
  }

  isAwaitingRendererAttachment(
    id: string,
    ownerId: number,
    ownerGeneration: number,
  ): boolean {
    const entry = this.entries.get(id)
    return Boolean(
      entry &&
      entry.lifetime.current &&
      entry.info.ownerId === ownerId &&
      entry.info.ownerGeneration === ownerGeneration &&
      entry.rendererReattachPending &&
      !entry.stream.attached,
    )
  }

  write(
    id: string,
    ownerId: number,
    data: PtyWriteData,
    ownerGeneration?: number,
    source: TerminalInputSource = 'user',
  ): void {
    const entry = this.requireOwned(id, ownerId, ownerGeneration)
    entry.lifetime.write(data)
    if (source === 'user') entry.observation.retryAfterInput()
  }

  /** Captures source admission, not an unbounded future stream drain. */
  inputPrefix(id: string, instanceId: string) {
    const entry = this.entries.get(id)
    if (
      !entry?.lifetime.current ||
      entry.info.instanceId !== instanceId ||
      !entry.terminal
    )
      throw new Error('pty-native-prefix-stale')
    return entry.terminal.capturePrefix()
  }

  inputPolicy(id: string, ownerId: number, generation: number) {
    const entry = this.requireOwned(id, ownerId, generation)
    return {
      ...entry.terminalInput,
      composerSubmitMode: entry.info.composerSubmitMode ?? ('enter' as const),
    }
  }

  /** Confirm one complete write at the immediate PTY transport boundary. */
  async writeConfirmed(
    id: string,
    ownerId: number,
    data: PtyWriteData,
    ownerGeneration?: number,
    source: TerminalInputSource = 'user',
  ): Promise<void> {
    const entry = this.requireOwned(id, ownerId, ownerGeneration)
    await entry.lifetime.writeConfirmed(data)
    if (
      !entry.lifetime.current ||
      this.entries.get(id) !== entry ||
      entry.info.ownerId !== ownerId ||
      (ownerGeneration !== undefined && entry.info.ownerGeneration !== ownerGeneration)
    ) {
      throw new PtyWriteConfirmedRevokedError(
        `PTY session '${id}' exited before write completion`,
      )
    }
    if (source === 'user') entry.observation.retryAfterInput()
  }

  resize(
    id: string,
    ownerId: number,
    cols: number,
    rows: number,
    ownerGeneration?: number,
  ): void {
    this.requireOwned(id, ownerId, ownerGeneration).lifetime.resize(cols, rows)
  }

  kill(id: string, ownerId: number, signal?: string, ownerGeneration?: number): void {
    if (this.admission.cancelSession(id, ownerId, ownerGeneration)) return
    this.requireOwned(id, ownerId, ownerGeneration).lifetime.kill(signal)
  }

  get(id: string): ManagedPty | undefined {
    return this.entries.get(id)?.info
  }

  reassignWorkspace(
    id: string,
    ownerId: number,
    sourceRoot: HostPath,
    targetRoot: HostPath,
    ownerGeneration?: number,
  ): ManagedPty {
    const entry = this.requireOwned(id, ownerId, ownerGeneration)
    if (!hostPathEquals(entry.info.workspaceRoot, sourceRoot)) {
      throw new Error('PTY no longer belongs to the source workspace')
    }
    if (
      sourceRoot.hostId !== targetRoot.hostId ||
      entry.info.hostId !== targetRoot.hostId
    ) {
      throw new Error('PTY cannot move to another host')
    }
    entry.info = { ...entry.info, workspaceRoot: targetRoot }
    this.publishObservation()
    return entry.info
  }

  list(): ManagedPty[] {
    return [...this.entries.values()].map((e) => e.info)
  }

  observationSnapshot(): readonly ObservedManagedPty[] {
    return [...this.entries.values()].map((entry) => ({
      info: entry.info,
      telemetry: entry.stream.telemetry,
    }))
  }

  observe(listener: () => void): Disposer {
    this.observationListeners.add(listener)
    return () => {
      this.observationListeners.delete(listener)
    }
  }

  workspaceSessionIds(root: HostPath): readonly string[] {
    return [
      ...this.admission.workspaceSessionIds(root),
      ...[...this.entries.entries()]
        .filter(([, entry]) => hostPathEquals(entry.info.workspaceRoot, root))
        .map(([id]) => id),
    ]
  }

  /** Cancel every pending/live PTY owned by one host-qualified workspace. */
  disposeWorkspace(root: HostPath): void {
    this.admission.cancelWorkspace(root)
    let changed = false
    for (const [id, entry] of this.entries) {
      if (hostPathEquals(entry.info.workspaceRoot, root)) {
        changed = this.disposeEntry(id, entry) || changed
      }
    }
    if (changed) this.publishObservation()
  }

  isOwnedBy(id: string, ownerId: number, ownerGeneration?: number): boolean {
    const info = this.entries.get(id)?.info
    return (
      (info?.ownerId === ownerId &&
        (ownerGeneration === undefined || info.ownerGeneration === ownerGeneration)) ||
      this.admission.isOwnedBy(id, ownerId, ownerGeneration)
    )
  }

  /** Subscribe to exits across all sessions. Returns an unsubscribe fn. */
  onExit(cb: (info: ManagedPty, exit: PtyExit) => void): Disposer {
    this.globalExitListeners.add(cb)
    return () => {
      this.globalExitListeners.delete(cb)
    }
  }

  /** Subscribe when a post-launch harness identity resolves or fails closed. */
  onSessionIdentity(cb: (info: ManagedPty) => void): Disposer {
    this.identityListeners.add(cb)
    return () => {
      this.identityListeners.delete(cb)
    }
  }

  /** Kill every session while retaining supervisor-lifetime subscriptions. */
  disposeSessions(): void {
    this.beginSessionDisposal(false)
  }

  /** Kill every session and release supervisor-lifetime listeners. */
  disposeAll(): void {
    this.beginSessionDisposal(false)
    this.clearLifetimeListeners()
  }

  /**
   * Kill every session and let native PTY exit callbacks drain before the app
   * process ends. A short bound keeps an unresponsive remote PTY from holding
   * shutdown indefinitely.
   */
  async disposeAllAndWait(timeoutMs = 2_000): Promise<void> {
    const pendingExits = this.beginSessionDisposal(true)
    const identityAcceptances = [...this.identityAcceptances]
    this.clearLifetimeListeners()
    await Promise.all(
      identityAcceptances.map((acceptance) => acceptance.catch(() => false)),
    )
    await waitForPendingPtyExits(pendingExits, timeoutMs)
  }

  private beginSessionDisposal(waitForExit: boolean): PendingPtyExit[] {
    this.admission.cancelAll()
    this.persistentAttaches.abortAll()
    const pendingExits: PendingPtyExit[] = []
    for (const entry of this.entries.values()) {
      const wasPersistent = entry.persistentTarget !== undefined && entry.lifetime.current
      const pending = entry.lifetime.terminate(waitForExit)
      void entry.terminal?.dispose().catch(() => undefined)
      if (wasPersistent && entry.persistentTarget) {
        this.publishPersistentLifecycle({
          kind: 'detached',
          info: entry.info,
          target: entry.persistentTarget,
          reason: 'detached',
        })
      }
      if (pending) pendingExits.push(pending)
    }
    this.entries.clear()
    this.publishObservation()
    return pendingExits
  }

  private reportDiagnostic(event: PtySupervisorDiagnostic): void {
    try {
      this.options.onDiagnostic?.(event)
    } catch {
      // Diagnostics is a droppable observer and never owns PTY behavior.
    }
  }

  private clearLifetimeListeners(): void {
    this.globalExitListeners.clear()
    this.identityListeners.clear()
    this.observationListeners.clear()
    this.persistentLifecycleListeners.clear()
  }

  /** Kill only the sessions and pending spawns owned by one renderer. */
  disposeOwner(ownerId: number, ownerGeneration?: number): void {
    this.admission.cancelOwner(ownerId, ownerGeneration)
    let changed = false
    for (const [id, entry] of this.entries) {
      if (
        entry.info.ownerId !== ownerId ||
        (ownerGeneration !== undefined && entry.info.ownerGeneration !== ownerGeneration)
      ) {
        continue
      }
      changed = this.disposeEntry(id, entry) || changed
    }
    if (changed) this.publishObservation()
  }

  /** Cancel one pending/live session when its narrow renderer lease is revoked. */
  disposeSession(id: string, ownerId: number, ownerGeneration?: number): void {
    this.admission.cancelSession(id, ownerId, ownerGeneration)
    const entry = this.entries.get(id)
    if (
      entry?.info.ownerId === ownerId &&
      (ownerGeneration === undefined || entry.info.ownerGeneration === ownerGeneration)
    ) {
      if (this.disposeEntry(id, entry)) this.publishObservation()
    }
  }

  private require(id: string): Entry {
    const entry = this.entries.get(id)
    if (!entry) throw new Error(`No PTY session '${id}'`)
    return entry
  }

  private requireOwned(id: string, ownerId: number, ownerGeneration?: number): Entry {
    const entry = this.require(id)
    if (
      entry.info.ownerId !== ownerId ||
      (ownerGeneration !== undefined && entry.info.ownerGeneration !== ownerGeneration)
    ) {
      throw new Error(`PTY session '${id}' belongs to another renderer`)
    }
    return entry
  }

  private disposeEntry(id: string, entry: Entry): boolean {
    const wasPersistent = entry.persistentTarget !== undefined && entry.lifetime.current
    entry.lifetime.terminate()
    void entry.terminal?.dispose().catch(() => undefined)
    if (this.entries.get(id) !== entry) return false
    this.entries.delete(id)
    if (wasPersistent && entry.persistentTarget) {
      this.publishPersistentLifecycle({
        kind: 'detached',
        info: entry.info,
        target: entry.persistentTarget,
        reason: 'detached',
      })
    }
    return true
  }

  private async installEntry(input: InstallPtyEntryInput): Promise<ManagedPty> {
    const { sessionId, prepared, persistent, localPty } = input
    const ptySource = persistent ? persistent.attachment.pty : localPty!
    const info = buildManagedPtyInfo({
      ...input,
      providerId: input.provider.manifest.id,
      pid: ptySource.pid,
      persistent: persistent
        ? {
            target: persistent.target,
            attachmentGeneration: persistent.attachmentGeneration,
          }
        : undefined,
    })
    const lifetime = persistent
      ? new PtyPersistentLifetime(
          persistent.attachment,
          persistent.target,
          persistent.attachmentGeneration,
        )
      : new PtySessionLifetime(localPty!)
    const stream = new PtyStreamAttachment()
    const isCurrent = (): boolean =>
      lifetime.current && this.entries.get(sessionId) === entry
    const canReply = (): boolean => isCurrent() && ptySource.inputClosed !== true
    const identityChanged = (): void => {
      if (!isCurrent()) return
      for (const cb of this.identityListeners) cb(entry.info)
      this.publishObservation()
    }
    const telemetry = input.provider.telemetry
    const observation = new PtySessionObservation(
      {
        terminalId: sessionId,
        providerId: info.providerId,
        cwd: input.cwd,
        artifact: input.artifact,
        effectiveCapabilities: input.effectiveCapabilities,
        observe: telemetry ? (ctx) => telemetry.observe(input.host, ctx) : undefined,
      },
      {
        isCurrent,
        identityStatus: () => entry.info.identityStatus,
        acceptCandidate: async (harnessSessionId) => {
          let accepted = false
          try {
            accepted = await this.registerIdentity(sessionId, harnessSessionId)
          } finally {
            if (isCurrent()) {
              entry.info = {
                ...entry.info,
                harnessSessionId: accepted ? harnessSessionId : undefined,
                identityStatus: accepted ? 'identified' : 'unavailable',
              }
            }
          }
          return accepted && isCurrent()
        },
        setDiscoveryStatus: (status) => {
          if (isCurrent()) entry.info = { ...entry.info, identityStatus: status }
        },
        identityChanged,
        publishTelemetry: (value) => {
          if (!isCurrent()) return
          stream.publishTelemetry(value)
          this.publishObservation()
        },
        identityDiverged: () => {
          if (!isCurrent() || entry.info.identityDiverged) return
          entry.info = { ...entry.info, identityDiverged: true }
          identityChanged()
        },
      },
    )
    let terminal: PtyTerminalOutput | undefined
    try {
      if (prepared)
        terminal = new PtyTerminalOutput(ptySource, prepared, this.terminalOutputBudget)
    } catch (error) {
      if (persistent) persistent.attachment.detach()
      else localPty!.kill()
      await prepared?.dispose().catch(() => undefined)
      throw error
    }
    const entry: Entry = {
      info,
      lifetime,
      persistentTarget: persistent?.target,
      stream,
      observation,
      terminal,
      terminalInput: harnessTerminalInputCapabilities(input.provider),
      rendererReattachPending: false,
    }
    this.entries.set(sessionId, entry)
    lifetime.own(() => stream.dispose())
    lifetime.own(() => observation.dispose())
    lifetime.own(() => this.cancelPendingIdentity(sessionId))
    const handleExit = (exit: PtyExit, launchOutput: string): void => {
      if (isClassifiedEarlyPtyExit(exit, launchOutput, Date.now() - info.startedAt)) {
        input.onClassifiedLaunchFailure?.()
      }
      this.reportDiagnostic({
        kind: 'pty-exited',
        ...input.diagnosticContext,
        exitKind:
          exit.signal !== undefined ? 'signal' : exit.exitCode === 0 ? 'clean' : 'error',
        lifetime: ptyLifetimeBucket(Date.now() - info.startedAt),
      })
      void terminal?.exited(exit)
      stream.publishExit(exit)
      for (const cb of this.globalExitListeners) cb(entry.info, exit)
    }
    const afterClose = (): void => {
      if (this.entries.get(sessionId) === entry) this.entries.delete(sessionId)
      this.publishObservation()
    }
    try {
      connectPreparedPtyTerminal(prepared, {
        canReply,
        parsed: (bytes) => terminal!.parsed(bytes),
        repliesDispatched: (bytes) => terminal!.repliesDispatched(bytes),
        writeConfirmed: (bytes) => entry.lifetime.writeConfirmed(bytes),
      })
      stream.start(
        ptySource,
        (data) => lifetime.recordLaunchOutput(data),
        terminal ? (data) => terminal.output(data) : undefined,
      )
      if (lifetime instanceof PtyPersistentLifetime) {
        const target = persistent!.target
        lifetime.start({
          onRemoteExit: (exit, rawSignal, launchOutput) => {
            handleExit(exit, launchOutput)
            this.publishPersistentLifecycle({
              kind: 'confirmed-exited',
              info: entry.info,
              target,
              exitCode: exit.exitCode,
              signal: rawSignal,
            })
          },
          onDetached: (reason) => {
            void terminal?.dispose().catch(() => undefined)
            stream.publishDetached(reason)
            this.publishPersistentLifecycle({
              kind: 'detached',
              info: entry.info,
              target,
              reason,
            })
          },
          onSessionEnded: () => {
            void terminal?.dispose().catch(() => undefined)
            this.publishPersistentLifecycle({
              kind: 'confirmed-absent',
              info: entry.info,
              target,
            })
          },
          afterClose,
        })
      } else {
        lifetime.start(handleExit, afterClose)
      }
    } catch (error) {
      this.disposeEntry(sessionId, entry)
      throw error
    }
    if (input.discovery && input.discoveryReady) {
      observation.discover(
        (ctx) => input.discovery!.identify(input.host, input.discoverySnapshot, ctx),
        input.startedAt,
      )
    } else if (input.harnessSessionId) {
      observation.startTelemetry(input.harnessSessionId)
    }
    if (persistent) {
      this.publishPersistentLifecycle({
        kind: 'attached',
        info: entry.info,
        target: persistent.target,
      })
    }
    return info
  }

  private publishPersistentLifecycle(event: PtyPersistentLifecycleNotification): void {
    try {
      this.options.onPersistentLifecycle?.(event)
    } catch (error) {
      console.warn('[pty] persistent lifecycle option callback failed', error)
    }
    for (const listener of [...this.persistentLifecycleListeners]) {
      try {
        listener(event)
      } catch (error) {
        console.warn('[pty] persistent lifecycle listener failed', error)
      }
    }
  }

  private registerIdentity(
    terminalId: string,
    harnessSessionId: string,
  ): Promise<boolean> {
    const acceptance = Promise.resolve().then(
      () => this.options.registerSessionIdentity?.(terminalId, harnessSessionId) ?? true,
    )
    this.identityAcceptances.add(acceptance)
    void acceptance
      .catch(() => false)
      .finally(() => this.identityAcceptances.delete(acceptance))
    return acceptance
  }

  private cancelPendingIdentity(terminalId: string): void {
    this.options.cancelSessionIdentityRegistration?.(terminalId)
  }

  private publishObservation(): void {
    for (const listener of this.observationListeners) listener()
  }
}
