import { randomUUID } from 'node:crypto'
import type { AgentForwardState } from '../../shared/agent/contract'
import type { HostPath } from '../../shared/host-path'
import {
  StreamLocalForwardUnusedError,
  type ProjectHost,
  type StreamLocalBinding,
  type StreamLocalForward,
} from '../project-host/project-host'
import type { PtyAgentEnvironment } from '../pty/pty-contract'
import type {
  TerminalLifecycleEvent,
  TerminalLifecycleSource,
} from '../terminal/terminal-lifecycle-contract'
import type { AgentStreamAdmission } from './stream-admission'
import type { AgentForwardScopeOwner } from './forward-scope'
import {
  RemoteClientCache,
  type CachedRemoteClient,
  type RemoteClientAsset,
} from './remote-client-cache'
import { identity as remoteFileIdentity } from './remote-client-cache-control'
import {
  buildLineagePaths,
  ensurePersistentLineageDirs,
  invalidateDiscoveryPointer,
  publishClientSymlink,
  publishDiscoveryPointer,
  resolvePersistentBase,
  type PersistentLineagePaths,
  type PublishedDiscoveryPointer,
  type RemoteSessionLeaseIdentity,
} from './remote-agent-discovery'
import {
  RemoteSessionDemand,
  type ActivePersistentSession,
} from './remote-session-demand'

export type PersistentAgentLaunchTarget = RemoteSessionLeaseIdentity

interface Entry {
  readonly host: ProjectHost
  readonly binding: StreamLocalBinding
  readonly generation: string
  readonly persistent: boolean
  readonly availability: AbortController
  readonly controller: AbortController
  readonly signal: AbortSignal
  readonly disposeState: () => void | Promise<void>
  base?: HostPath
  readonly publishedLineages: Map<string, Promise<void>>
  work?: Promise<PtyAgentEnvironment>
  settled?: boolean
  cached?: CachedRemoteClient
  forwardUncertain?: boolean
  forward?: StreamLocalForward
  closeWork?: Promise<void>
  releaseWork?: Promise<void>
  state: AgentForwardState
}

/** Terminal-demand scoped detection/cache/forward lifetime; failure does not own ordinary SSH use. */
export class RemoteAgentClientOwner {
  private readonly entries = new Map<string, Entry>()
  private readonly demand = new RemoteSessionDemand()
  private readonly persistentBaseByHost = new Map<string, HostPath>()
  private readonly preparations = new Set<Promise<PtyAgentEnvironment>>()
  private readonly backgroundWork = new Set<Promise<void>>()
  private readonly disposeLifecycle?: () => void | Promise<void>
  private stopped = false

  constructor(
    private readonly ports: {
      readonly instance: string
      readonly enabled: () => boolean
      readonly assets: (target: string) => Promise<RemoteClientAsset>
      readonly admission: AgentStreamAdmission
      readonly scopes: AgentForwardScopeOwner
      readonly changed: () => void
      readonly lifecycle?: TerminalLifecycleSource
      readonly hostById?: (hostId: string) => ProjectHost | undefined
      readonly persistentBase?: (host: ProjectHost) => HostPath | undefined
    },
    private readonly cache = new RemoteClientCache(),
  ) {
    if (ports.lifecycle) {
      for (const event of ports.lifecycle.snapshot().sessions) {
        if (event.phase === 'attached') this.demand.apply(event)
      }
      this.disposeLifecycle = ports.lifecycle.subscribe((event) =>
        this.handleLifecycleEvent(event),
      )
    }
  }

  snapshot(): readonly AgentForwardState[] {
    return [...this.entries.values()].map((entry) => ({
      ...entry.state,
      grants: this.ports.scopes.grants(entry.host.hostId),
    }))
  }

  async environment(
    host: ProjectHost,
    launch: AbortSignal,
    persistent?: PersistentAgentLaunchTarget,
  ): Promise<PtyAgentEnvironment> {
    if (persistent) {
      return this.persistentEnvironment(host, launch, persistent)
    }
    if (this.stopped || !this.ports.enabled())
      return unavailable('Agent access is off; enable it in Settings > Extensions')
    const binding = host.streamLocal
    if (!binding || host.connectionState !== 'connected')
      return unavailable(
        'hvir-agent is unavailable: the SSH host is disconnected or forwarding is unsupported',
      )
    const entry = await this.ensureEntry(host, binding, false)
    if (!entry)
      return unavailable(
        'SSH agent preparation capacity is full; unfinished host operations remain charged',
      )
    return awaitWithLaunchCancel(entry.work!, launch)
  }

  onAccessEnabled(): void {
    if (this.stopped || !this.ports.enabled()) return
    for (const hostId of this.demand.hostsWithAttachedDemand()) {
      const host = this.ports.hostById?.(hostId)
      if (!host || host.connectionState !== 'connected' || !host.streamLocal) continue
      for (const session of this.demand.attachedForHost(hostId)) {
        this.trackBackground(this.prepareForAttachedSession(host, session))
      }
    }
  }

  onHostConnected(host: ProjectHost): void {
    if (this.stopped || host.connectionState !== 'connected') return
    this.reconcilePendingReleases(host)
    if (!this.ports.enabled() || !host.streamLocal) return
    const attached = this.demand.attachedForHost(host.hostId)
    for (const session of attached) {
      this.trackBackground(this.prepareForAttachedSession(host, session))
    }
  }

  reconcilePendingReleases(host: ProjectHost): void {
    if (this.stopped || host.connectionState !== 'connected') return
    const pendingReleases = this.demand.takePendingLeaseReleases(host.hostId)
    if (pendingReleases.length) {
      this.trackBackground(this.flushPendingReleases(host, pendingReleases))
    }
  }

  async settle(): Promise<void> {
    while (this.backgroundWork.size) {
      await Promise.all([...this.backgroundWork])
    }
  }

  private async persistentEnvironment(
    host: ProjectHost,
    launch: AbortSignal,
    target: PersistentAgentLaunchTarget,
  ): Promise<PtyAgentEnvironment> {
    if (launch.aborted) return unavailable('SSH agent setup was cancelled')
    const dirSignal = AbortSignal.any([launch, AbortSignal.timeout(8_000)])
    let base: HostPath | undefined =
      this.ports.persistentBase?.(host) ?? this.persistentBaseByHost.get(host.hostId)
    if (!base && host.connectionState === 'connected') {
      try {
        base = await resolvePersistentBase(host, dirSignal)
        this.persistentBaseByHost.set(host.hostId, base)
      } catch {
        base = undefined
      }
    }
    let paths: PersistentLineagePaths | undefined
    let discoveryPath: string | undefined
    if (base) {
      try {
        paths = buildLineagePaths(base, target.ownerLineage)
        discoveryPath = paths.discoveryFile(target.terminalId).path
      } catch (reason) {
        return unavailable(
          reason instanceof Error
            ? reason.message.slice(0, 240)
            : 'hvir-agent persistent namespace is unavailable',
        )
      }
    }
    const baseEnv: Readonly<Record<string, string>> = discoveryPath
      ? { HVIR_AGENT_DISCOVERY: discoveryPath }
      : {}
    const withPaths = (env: Readonly<Record<string, string>>): PtyAgentEnvironment => ({
      env: { ...baseEnv, ...env },
      ...(paths ? { pathPrefix: paths.binDir } : {}),
    })
    if (host.connectionState === 'connected') {
      try {
        paths = await ensurePersistentLineageDirs(
          host,
          target.ownerLineage,
          dirSignal,
          base,
        )
        this.persistentBaseByHost.set(host.hostId, paths.base)
      } catch (reason) {
        return withPaths({
          HVIR_AGENT_UNAVAILABLE:
            reason instanceof Error
              ? reason.message.slice(0, 240)
              : 'hvir-agent persistent namespace is unavailable',
        })
      }
    }
    if (this.stopped || !this.ports.enabled()) {
      return withPaths({
        HVIR_AGENT_UNAVAILABLE: 'Agent access is off; enable it in Settings > Extensions',
      })
    }
    const binding = host.streamLocal
    if (!binding || !paths || host.connectionState !== 'connected') {
      return withPaths({
        HVIR_AGENT_UNAVAILABLE:
          'hvir-agent is unavailable: the SSH host is disconnected or forwarding is unsupported',
      })
    }
    const launchToken = randomUUID()
    this.demand.beginLaunch(host.hostId, launchToken)
    const onLaunchAbort = (): void => {
      const empty = this.demand.endLaunch(host.hostId, launchToken)
      if (empty) {
        const current = this.entries.get(host.hostId)
        if (current?.persistent) this.trackBackground(this.close(current))
      }
    }
    launch.addEventListener('abort', onLaunchAbort, { once: true })
    try {
      const entry = await this.ensureEntry(host, binding, true)
      if (!entry) {
        return withPaths({
          HVIR_AGENT_UNAVAILABLE:
            'SSH agent preparation capacity is full; unfinished host operations remain charged',
        })
      }
      const prepared = await awaitWithLaunchCancel(entry.work!, launch)
      if (prepared.env.HVIR_AGENT_UNAVAILABLE) {
        return withPaths({ HVIR_AGENT_UNAVAILABLE: prepared.env.HVIR_AGENT_UNAVAILABLE })
      }
      if (
        launch.aborted ||
        this.stopped ||
        !this.ports.enabled() ||
        this.entries.get(host.hostId) !== entry ||
        entry.signal.aborted ||
        !entry.cached ||
        !entry.base ||
        this.demand.isSettled(target.terminalId, target.remoteIncarnation)
      ) {
        return withPaths({
          HVIR_AGENT_UNAVAILABLE: 'SSH agent setup was cancelled or revoked',
        })
      }
      const publishSignal = AbortSignal.any([
        entry.signal,
        launch,
        AbortSignal.timeout(15_000),
      ])
      await this.publishSessionArtifacts(
        entry,
        paths,
        target,
        publishSignal,
        () =>
          !launch.aborted &&
          !this.stopped &&
          this.ports.enabled() &&
          this.entries.get(host.hostId) === entry &&
          !entry.signal.aborted &&
          !this.demand.isSettled(target.terminalId, target.remoteIncarnation),
      )
      return withPaths({ HVIR_AGENT_CLIENT: paths.clientSymlink.path })
    } catch (reason) {
      return withPaths({
        HVIR_AGENT_UNAVAILABLE:
          reason instanceof Error
            ? reason.message.slice(0, 240)
            : 'SSH agent access is unavailable',
      })
    } finally {
      launch.removeEventListener('abort', onLaunchAbort)
      this.demand.endLaunch(host.hostId, launchToken)
    }
  }

  private async ensureEntry(
    host: ProjectHost,
    binding: StreamLocalBinding,
    persistent: boolean,
  ): Promise<Entry | undefined> {
    let entry = this.entries.get(host.hostId)
    if (
      entry &&
      (entry.host !== host ||
        entry.binding.generation !== binding.generation ||
        entry.persistent !== persistent ||
        (entry.state.availability === 'unavailable' && entry.settled))
    ) {
      await this.close(entry)
      entry = undefined
    }
    if (entry) return entry
    if (this.preparations.size >= 4) return undefined
    const controller = new AbortController(),
      availability = new AbortController(),
      lifecycle = AbortSignal.any([controller.signal, binding.signal]),
      signal = AbortSignal.any([lifecycle, availability.signal])
    const generation = `${binding.generation}:${randomUUID()}`
    let disposeState: () => void | Promise<void> = () => undefined
    entry = {
      host,
      binding,
      generation,
      persistent,
      availability,
      controller,
      signal,
      disposeState: () => disposeState(),
      publishedLineages: new Map(),
      state: {
        host: host.hostId,
        generation,
        availability: 'preparing',
        grants: [],
      },
    }
    this.entries.set(host.hostId, entry)
    const created = entry
    disposeState = host.onConnectionState((state) => {
      if (state !== 'connected') this.trackBackground(this.close(created))
    })
    lifecycle.addEventListener(
      'abort',
      () => {
        this.trackBackground(this.close(created))
      },
      { once: true },
    )
    const preparationSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    const physical = this.prepare(entry, preparationSignal)
    this.preparations.add(physical)
    void physical
      .finally(() => {
        created.settled = true
        this.preparations.delete(physical)
      })
      .catch(() => undefined)
    entry.work = boundedPreparation(physical, preparationSignal).catch(
      (reason: unknown) => {
        created.availability.abort()
        this.ports.scopes.revoke(host.hostId, created.generation)
        if (this.entries.get(host.hostId) === created) {
          created.state = {
            ...created.state,
            availability: 'unavailable',
            explanation:
              reason instanceof Error
                ? reason.message.slice(0, 240)
                : 'SSH agent access is unavailable',
          }
          this.ports.changed()
        }
        return unavailable(created.state.explanation ?? 'SSH agent access was revoked')
      },
    )
    return entry
  }

  private async prepare(entry: Entry, signal: AbortSignal): Promise<PtyAgentEnvironment> {
    const current = (): void => {
      signal.throwIfAborted()
      entry.binding.assertCurrent()
      if (
        this.stopped ||
        !this.ports.enabled() ||
        this.entries.get(entry.host.hostId) !== entry
      )
        throw new Error('SSH agent access was revoked')
    }
    const detected = await this.cache.detect(entry.host, signal, {
      persistent: entry.persistent,
    })
    current()
    const base =
      (entry.persistent ? this.ports.persistentBase?.(entry.host) : undefined) ??
      detected.base
    entry.base = base
    if (entry.persistent) {
      this.persistentBaseByHost.set(entry.host.hostId, base)
      const pending = this.demand.takePendingLeaseReleases(entry.host.hostId)
      if (pending.length) {
        await this.flushPendingReleases(entry.host, pending)
        current()
      }
    }
    const asset = await this.ports.assets(detected.target)
    current()
    entry.cached = await this.cache.acquire(
      entry.host,
      base,
      asset,
      this.ports.instance,
      entry.generation,
      signal,
    )
    try {
      current()
      this.ports.scopes.register(entry.host.hostId, entry.generation)
      entry.forwardUncertain = true
      entry.forward = await entry.binding.forward(entry.cached.socket, (stream) => {
        try {
          entry.signal.throwIfAborted()
          entry.binding.assertCurrent()
          this.ports.admission.accept(
            stream,
            {
              origin: 'ssh-forward',
              host: entry.binding.host,
              generation: entry.generation,
              lifetime: entry.signal,
              current: () => {
                entry.signal.throwIfAborted()
                entry.binding.assertCurrent()
                if (
                  !this.ports.enabled() ||
                  this.entries.get(entry.host.hostId) !== entry
                )
                  throw new Error('SSH agent access was revoked')
              },
            },
            entry.signal,
          )
        } catch {
          stream.destroy()
        }
      })
      entry.forwardUncertain = false
      await entry.cached.recordSocket(signal)
      current()
      entry.state = { ...entry.state, availability: 'ready' }
      this.ports.changed()
      return {
        env: {
          HVIR_AGENT_ENDPOINT: entry.cached.socket.path,
          HVIR_AGENT_CLIENT: entry.cached.client.path,
        },
        pathPrefix: entry.cached.directory,
      }
    } catch (reason) {
      if (reason instanceof StreamLocalForwardUnusedError) entry.forwardUncertain = false
      this.ports.scopes.revoke(entry.host.hostId, entry.generation)
      await this.release(entry)
      throw reason
    }
  }

  private async publishSessionArtifacts(
    entry: Entry,
    paths: PersistentLineagePaths,
    session: RemoteSessionLeaseIdentity,
    signal: AbortSignal,
    isStillValid: () => boolean,
  ): Promise<void> {
    const assertValid = (): void => {
      signal.throwIfAborted()
      entry.binding.assertCurrent()
      if (!isStillValid()) throw new Error('SSH agent bridge demand was withdrawn')
    }
    assertValid()
    const cached = entry.cached
    const base = entry.base
    if (!cached || !base) throw new Error('SSH agent bridge is not ready')
    await this.cache.recordSessionLease(
      entry.host,
      base,
      cached.directory,
      session,
      signal,
    )
    assertValid()
    let symlinkWork = entry.publishedLineages.get(session.ownerLineage)
    if (!symlinkWork) {
      const work = (async () => {
        const clientIdentity =
          cached.clientIdentity ??
          (await remoteFileIdentity(entry.host, cached.client, signal))
        assertValid()
        await publishClientSymlink(
          entry.host,
          paths,
          cached.client,
          clientIdentity,
          signal,
        )
      })()
      entry.publishedLineages.set(session.ownerLineage, work)
      symlinkWork = work
      void work.catch(() => {
        if (entry.publishedLineages.get(session.ownerLineage) === work) {
          entry.publishedLineages.delete(session.ownerLineage)
        }
      })
    }
    await symlinkWork
    assertValid()
    const pointer = await publishDiscoveryPointer(
      entry.host,
      paths,
      {
        ownerLineage: session.ownerLineage,
        sessionId: session.terminalId,
        generation: entry.generation,
        endpoint: cached.socket.path,
      },
      session.remoteIncarnation,
      signal,
    )
    if (!isStillValid()) {
      await invalidateDiscoveryPointer(
        entry.host,
        pointer,
        AbortSignal.timeout(8_000),
      ).catch(() => undefined)
      throw new Error('SSH agent bridge demand was withdrawn')
    }
    this.demand.recordPointer(entry.host.hostId, session.terminalId, pointer)
  }

  private async prepareForAttachedSession(
    host: ProjectHost,
    session: ActivePersistentSession,
  ): Promise<void> {
    if (
      this.stopped ||
      !this.ports.enabled() ||
      host.connectionState !== 'connected' ||
      !host.streamLocal ||
      !this.demand.isSessionAttached(
        host.hostId,
        session.terminalId,
        session.remoteIncarnation,
      )
    ) {
      return
    }
    const entry = await this.ensureEntry(host, host.streamLocal, true)
    if (!entry) return
    const result = await entry.work!
    if (result.env.HVIR_AGENT_UNAVAILABLE) return
    const isStillValid = (): boolean =>
      !this.stopped &&
      this.ports.enabled() &&
      this.entries.get(host.hostId) === entry &&
      !entry.signal.aborted &&
      this.demand.isSessionAttached(
        host.hostId,
        session.terminalId,
        session.remoteIncarnation,
      )
    if (!isStillValid() || !entry.base) return
    const signal = AbortSignal.any([entry.signal, AbortSignal.timeout(15_000)])
    const paths = await ensurePersistentLineageDirs(
      host,
      session.ownerLineage,
      signal,
      entry.base,
    )
    if (!isStillValid()) return
    await this.publishSessionArtifacts(entry, paths, session, signal, isStillValid)
  }

  private handleLifecycleEvent(event: TerminalLifecycleEvent): void {
    if (this.stopped) return
    const action = this.demand.apply(event)
    if (action.kind === 'ignore') return
    if (action.kind === 'attached') {
      if (!this.ports.enabled()) return
      const host = this.ports.hostById?.(action.session.hostId)
      if (!host || host.connectionState !== 'connected' || !host.streamLocal) return
      this.trackBackground(this.prepareForAttachedSession(host, action.session))
      return
    }
    const host = this.ports.hostById?.(action.hostId)
    if (action.pointer && host && host.connectionState === 'connected') {
      this.trackBackground(this.safeInvalidatePointer(host, action.pointer))
    }
    const closeWork =
      action.hostDemandEmpty && this.entries.get(action.hostId)?.persistent
        ? this.close(this.entries.get(action.hostId)!)
        : undefined
    if (closeWork) {
      this.trackBackground(closeWork)
    }
    if (action.kind === 'session-ended') {
      const afterClose = closeWork ? closeWork.catch(() => undefined) : Promise.resolve()
      this.trackBackground(
        afterClose.then(() => {
          const currentHost = this.ports.hostById?.(action.hostId)
          if (currentHost && currentHost.connectionState === 'connected') {
            return this.releaseSessionLeaseOnHost(currentHost, action.session)
          }
          if (!action.hostRemoved) {
            this.demand.enqueueLeaseRelease(action.hostId, action.session)
          }
          return undefined
        }),
      )
    }
  }

  private async releaseSessionLeaseOnHost(
    host: ProjectHost,
    session: RemoteSessionLeaseIdentity,
  ): Promise<void> {
    if (host.connectionState !== 'connected') {
      this.demand.enqueueLeaseRelease(host.hostId, session)
      return
    }
    const signal = AbortSignal.timeout(15_000)
    try {
      const base =
        this.ports.persistentBase?.(host) ??
        this.persistentBaseByHost.get(host.hostId) ??
        (await this.cache.detect(host, signal, { persistent: true })).base
      this.persistentBaseByHost.set(host.hostId, base)
      await this.cache.releaseSessionLease(host, base, session, signal)
    } catch {
      if (!this.stopped) {
        this.demand.enqueueLeaseRelease(host.hostId, session)
      }
    }
  }

  private async flushPendingReleases(
    host: ProjectHost,
    sessions: readonly RemoteSessionLeaseIdentity[],
  ): Promise<void> {
    for (let index = 0; index < sessions.length; index++) {
      if (this.stopped || host.connectionState !== 'connected') {
        for (let rest = index; rest < sessions.length; rest++) {
          this.demand.enqueueLeaseRelease(host.hostId, sessions[rest]!)
        }
        return
      }
      await this.releaseSessionLeaseOnHost(host, sessions[index]!)
    }
  }

  private async safeInvalidatePointer(
    host: ProjectHost,
    pointer: PublishedDiscoveryPointer,
  ): Promise<void> {
    if (host.connectionState !== 'connected') return
    await invalidateDiscoveryPointer(host, pointer, AbortSignal.timeout(8_000)).catch(
      () => undefined,
    )
  }

  private trackBackground(promise: Promise<void>): void {
    const settled = promise.catch(() => undefined)
    this.backgroundWork.add(settled)
    void settled.finally(() => this.backgroundWork.delete(settled))
  }

  private close(entry: Entry): Promise<void> {
    if (entry.closeWork) return entry.closeWork
    if (this.entries.get(entry.host.hostId) !== entry) return Promise.resolve()
    this.entries.delete(entry.host.hostId)
    this.ports.scopes.revoke(entry.host.hostId, entry.generation)
    entry.controller.abort()
    const work = (async () => {
      await entry.disposeState()
      this.ports.changed()
      const pointers = this.demand.takeHostPointers(entry.host.hostId)
      await entry.work?.catch(() => undefined)
      if (pointers.length && entry.host.connectionState === 'connected') {
        await Promise.all(
          pointers.map((pointer) => this.safeInvalidatePointer(entry.host, pointer)),
        )
      }
      await this.release(entry)
    })()
    entry.closeWork = work
    this.trackBackground(work)
    return work
  }

  private release(entry: Entry): Promise<void> {
    // Uncertain physical startup keeps its lease for later bounded liveness reconciliation.
    if (entry.forwardUncertain || (!entry.cached && !entry.forward))
      return Promise.resolve()
    return (entry.releaseWork ??= (async () => {
      try {
        await entry.forward?.dispose()
        await entry.cached?.release()
      } catch {
        // An uncertain physical close keeps its lease. Later cache reconciliation probes liveness.
      }
    })())
  }

  async revoke(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => this.close(entry)))
  }

  async dispose(): Promise<void> {
    this.stopped = true
    await this.disposeLifecycle?.()
    await this.revoke()
    await this.settle()
    this.persistentBaseByHost.clear()
    this.demand.clear()
  }
}

function unavailable(message: string): PtyAgentEnvironment {
  return { env: { HVIR_AGENT_UNAVAILABLE: message } }
}

function awaitWithLaunchCancel(
  work: Promise<PtyAgentEnvironment>,
  launch: AbortSignal,
): Promise<PtyAgentEnvironment> {
  // Cancel this launch independently: other terminals may share the same bounded preparation.
  return Promise.race([
    work,
    new Promise<PtyAgentEnvironment>((resolve) => {
      const cancelled = (): void => resolve(unavailable('SSH agent setup was cancelled'))
      launch.addEventListener('abort', cancelled, { once: true })
      void work.finally(() => launch.removeEventListener('abort', cancelled))
      if (launch.aborted) cancelled()
    }),
  ])
}

function boundedPreparation(
  work: Promise<PtyAgentEnvironment>,
  signal: AbortSignal,
): Promise<PtyAgentEnvironment> {
  return new Promise((resolve, reject) => {
    const cancelled = (): void =>
      reject(
        new Error(
          'SSH agent setup was revoked or exceeded its 30 second preparation limit',
        ),
      )
    signal.addEventListener('abort', cancelled, { once: true })
    if (signal.aborted) cancelled()
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', cancelled))
  })
}
