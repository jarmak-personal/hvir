import {
  containsHostPath,
  joinHostPath,
  type FilenameSearchConsumer,
  type FilenameSearchResponse,
  type FilenameSearchResult,
  type HostPath,
} from '../../shared'
import type { ProjectHost } from '../project-host'
import type { RendererOwner } from '../renderer-resource-scopes'
import {
  enumerateFilenames,
  type FilenameEnumeration,
  type GitIgnorePort,
} from './filename-enumerator'
import {
  matchExactFilename,
  rankFilenameMatches,
  sortFilenameMatchesByMtime,
  type IndexedFilename,
  type TimedFilenameMatch,
} from './filename-search-policy'

const CACHE_LIFETIME_MS = 10_000
const MAX_CACHED_INDEXES_PER_OWNER = 4
const STAT_CONCURRENCY = 8
const STAT_TIME_LIMIT_MS = 5_000

export interface FilenameSearchInput {
  readonly owner: RendererOwner
  readonly host: ProjectHost
  readonly root: HostPath
  readonly canonicalRoot: HostPath | Promise<HostPath>
  readonly query: string
  readonly includeIgnored: boolean
  readonly gitIgnoreAvailable: boolean
  readonly refreshVersion: number
  readonly requestId: number
  readonly consumer?: FilenameSearchConsumer
  readonly exactName?: boolean
  readonly sortByMtime?: boolean
}

type ResolvedFilenameSearchInput = Omit<FilenameSearchInput, 'canonicalRoot'> & {
  readonly canonicalRoot: HostPath
}

interface CachedIndex extends FilenameEnumeration {
  readonly key: string
  readonly expiresAt: number
}

interface ActiveIndex {
  readonly key: string
  readonly controller: AbortController
  readonly promise: Promise<FilenameEnumeration>
  readonly waiters: Set<symbol>
}

interface ConsumerState {
  sequence: number
  latestRequestId: number
  activeKey?: string
  waitToken?: symbol
  lastCacheKey?: string
  statController?: AbortController
}

interface OwnerState {
  readonly consumers: Map<FilenameSearchConsumer, ConsumerState>
  readonly caches: Map<string, CachedIndex>
  readonly active: Map<string, ActiveIndex>
}

export class FilenameSearchCoordinator {
  private readonly owners = new Map<string, OwnerState>()

  constructor(private readonly gitIgnore: GitIgnorePort) {}

  async search(input: FilenameSearchInput): Promise<FilenameSearchResponse> {
    const canonicalRootPromise = Promise.resolve(input.canonicalRoot)
    void canonicalRootPromise.catch(() => undefined)
    validateInput(input)
    if (input.host.connectionState !== 'connected') {
      throw new Error('Reconnect to search this host.')
    }
    const consumer: FilenameSearchConsumer = input.consumer ?? 'tree'
    const ownerKey = keyOwner(input.owner)
    const state: OwnerState = this.owners.get(ownerKey) ?? {
      consumers: new Map<FilenameSearchConsumer, ConsumerState>(),
      caches: new Map<string, CachedIndex>(),
      active: new Map<string, ActiveIndex>(),
    }
    this.owners.set(ownerKey, state)
    const consumerState: ConsumerState = state.consumers.get(consumer) ?? {
      sequence: 0,
      latestRequestId: 0,
    }
    state.consumers.set(consumer, consumerState)
    if (input.requestId <= consumerState.latestRequestId) {
      throw new Error('Filename search request was superseded')
    }
    consumerState.latestRequestId = input.requestId
    const sequence = ++consumerState.sequence
    consumerState.statController?.abort(
      new Error('Filename search request was superseded'),
    )
    consumerState.statController = undefined
    const isCurrent = (): boolean =>
      consumerState.sequence === sequence && this.owners.get(ownerKey) === state
    const canonicalRoot = await canonicalRootPromise
    if (!isCurrent()) {
      throw new Error('Filename search request was superseded')
    }
    if (canonicalRoot.hostId !== input.host.hostId) {
      throw new Error('Invalid filename search request')
    }
    const resolved = { ...input, canonicalRoot }
    const key = indexKey(resolved)
    let indexed = await this.index(state, consumerState, key, resolved, false)
    if (!isCurrent()) {
      throw new Error('Filename search request was superseded')
    }
    if (input.host.connectionState !== 'connected') {
      throw new Error('Reconnect to search this host.')
    }
    let matched = input.exactName
      ? matchExactFilename(indexed.enumeration.files, input.query)
      : rankFilenameMatches(indexed.enumeration.files, input.query)
    if (input.exactName && indexed.fromCache && matched.results.length === 0) {
      indexed = await this.index(state, consumerState, key, resolved, true)
      if (!isCurrent()) {
        throw new Error('Filename search request was superseded')
      }
      if (input.host.connectionState !== 'connected') {
        throw new Error('Reconnect to search this host.')
      }
      matched = matchExactFilename(indexed.enumeration.files, input.query)
    }
    let results: readonly FilenameSearchResult[] = matched.results
    if (input.sortByMtime && matched.results.length > 1) {
      results = await this.sortMatchesByMtime(
        consumerState,
        input.host,
        canonicalRoot,
        matched.results,
        isCurrent,
      )
      if (!isCurrent()) {
        throw new Error('Filename search request was superseded')
      }
      if (input.host.connectionState !== 'connected') {
        throw new Error('Reconnect to search this host.')
      }
    }
    return {
      results,
      traversalTruncated: indexed.enumeration.truncated,
      resultsTruncated: matched.truncated,
    }
  }

  cancel(
    owner: RendererOwner,
    requestId: number,
    consumer: FilenameSearchConsumer = 'tree',
  ): void {
    if (!Number.isSafeInteger(requestId) || requestId < 1 || !isConsumer(consumer)) return
    const ownerKey = keyOwner(owner)
    const state = this.owners.get(ownerKey)
    if (!state) return
    const consumerState = state.consumers.get(consumer)
    if (!consumerState) return
    consumerState.latestRequestId = Math.max(consumerState.latestRequestId, requestId)
    consumerState.sequence++
    consumerState.statController?.abort(new Error('Filename search workspace changed'))
    consumerState.statController = undefined
    this.releaseConsumerWait(state, consumerState, 'Filename search workspace changed')
    if (consumerState.lastCacheKey !== undefined) {
      const cacheKey = consumerState.lastCacheKey
      consumerState.lastCacheKey = undefined
      const otherUsingKey = [...state.consumers.entries()].some(
        ([name, entry]) =>
          name !== consumer &&
          (entry.activeKey === cacheKey || entry.lastCacheKey === cacheKey),
      )
      if (!otherUsingKey) state.caches.delete(cacheKey)
    }
  }

  revoke(owner: RendererOwner): void {
    const state = this.owners.get(keyOwner(owner))
    if (!state) return
    for (const consumerState of state.consumers.values()) {
      consumerState.sequence++
      consumerState.activeKey = undefined
      consumerState.waitToken = undefined
      consumerState.lastCacheKey = undefined
      consumerState.statController?.abort(new Error('Filename search owner was revoked'))
      consumerState.statController = undefined
    }
    for (const active of state.active.values()) {
      active.waiters.clear()
      active.controller.abort(new Error('Filename search owner was revoked'))
    }
    state.active.clear()
    state.caches.clear()
    this.owners.delete(keyOwner(owner))
  }

  dispose(): void {
    for (const state of this.owners.values()) {
      for (const consumerState of state.consumers.values()) {
        consumerState.sequence++
        consumerState.activeKey = undefined
        consumerState.waitToken = undefined
        consumerState.lastCacheKey = undefined
        consumerState.statController?.abort(new Error('Filename search was disposed'))
        consumerState.statController = undefined
      }
      for (const active of state.active.values()) {
        active.waiters.clear()
        active.controller.abort(new Error('Filename search was disposed'))
      }
      state.active.clear()
      state.caches.clear()
    }
    this.owners.clear()
  }

  private async index(
    state: OwnerState,
    consumerState: ConsumerState,
    key: string,
    input: ResolvedFilenameSearchInput,
    bypassCache: boolean,
  ): Promise<{ readonly enumeration: FilenameEnumeration; readonly fromCache: boolean }> {
    const now = Date.now()
    const cached = state.caches.get(key)
    if (!bypassCache && cached && cached.expiresAt > now) {
      this.releaseConsumerWait(state, consumerState, 'Filename search workspace changed')
      consumerState.lastCacheKey = key
      return { enumeration: cached, fromCache: true }
    }
    if (cached && cached.expiresAt <= now) state.caches.delete(key)

    const token = Symbol('filename-search-waiter')
    const priorKey = consumerState.activeKey
    const priorToken = consumerState.waitToken
    let active = state.active.get(key)
    if (active) {
      active.waiters.add(token)
    } else {
      const controller = new AbortController()
      const stopConnection = input.host.onConnectionState((connection) => {
        if (connection !== 'connected') {
          controller.abort(new Error('Reconnect to search this host.'))
        }
      })
      const promise = enumerateFilenames({
        host: input.host,
        root: input.root,
        canonicalRoot: input.canonicalRoot,
        includeIgnored: input.includeIgnored,
        gitIgnore: input.gitIgnoreAvailable ? this.gitIgnore : undefined,
        signal: controller.signal,
      }).finally(stopConnection)
      active = { key, controller, promise, waiters: new Set([token]) }
      state.active.set(key, active)
    }
    consumerState.activeKey = key
    consumerState.waitToken = token
    consumerState.lastCacheKey = key
    if (priorKey !== undefined && priorToken !== undefined) {
      this.detachWaiter(state, priorKey, priorToken, 'Filename search workspace changed')
    }
    try {
      const result = await active.promise
      if (active.controller.signal.aborted) {
        throw active.controller.signal.reason instanceof Error
          ? active.controller.signal.reason
          : new Error('Filename search was cancelled')
      }
      this.cacheIndex(state, key, result)
      return { enumeration: result, fromCache: false }
    } finally {
      if (consumerState.waitToken === token) {
        consumerState.activeKey = undefined
        consumerState.waitToken = undefined
      }
      active.waiters.delete(token)
      if (state.active.get(key) === active && active.waiters.size === 0) {
        state.active.delete(key)
      }
    }
  }

  private releaseConsumerWait(
    state: OwnerState,
    consumerState: ConsumerState,
    reason: string,
  ): void {
    const activeKey = consumerState.activeKey
    const waitToken = consumerState.waitToken
    consumerState.activeKey = undefined
    consumerState.waitToken = undefined
    if (activeKey !== undefined && waitToken !== undefined) {
      this.detachWaiter(state, activeKey, waitToken, reason)
    }
  }

  private detachWaiter(
    state: OwnerState,
    key: string,
    token: symbol,
    reason: string,
  ): void {
    const active = state.active.get(key)
    if (!active) return
    active.waiters.delete(token)
    if (active.waiters.size === 0) {
      state.active.delete(key)
      active.controller.abort(new Error(reason))
    }
  }

  private cacheIndex(state: OwnerState, key: string, result: FilenameEnumeration): void {
    const now = Date.now()
    for (const [cachedKey, entry] of state.caches) {
      if (entry.expiresAt <= now) state.caches.delete(cachedKey)
    }
    state.caches.delete(key)
    state.caches.set(key, { ...result, key, expiresAt: now + CACHE_LIFETIME_MS })
    while (state.caches.size > MAX_CACHED_INDEXES_PER_OWNER) {
      const oldest = state.caches.keys().next().value
      if (oldest === undefined) break
      state.caches.delete(oldest)
    }
  }

  private async sortMatchesByMtime(
    consumerState: ConsumerState,
    host: ProjectHost,
    canonicalRoot: HostPath,
    matches: readonly IndexedFilename[],
    isCurrent: () => boolean,
  ): Promise<readonly FilenameSearchResult[]> {
    const controller = new AbortController()
    consumerState.statController = controller
    const stopConnection = host.onConnectionState((connection) => {
      if (connection !== 'connected') {
        controller.abort(new Error('Reconnect to search this host.'))
      }
    })
    const deadline = Date.now() + STAT_TIME_LIMIT_MS
    const timed: TimedFilenameMatch[] = matches.map((file) => ({ file }))
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        if (controller.signal.aborted || !isCurrent()) return
        const index = cursor++
        const file = matches[index]
        if (!file) return
        if (Date.now() >= deadline) return
        const relative =
          file.parentPath === '.' ? file.name : `${file.parentPath}/${file.name}`
        const target = joinHostPath(canonicalRoot, relative)
        const mtimeMs = await readBoundedMtime(
          host,
          canonicalRoot,
          target,
          controller.signal,
          deadline,
        )
        if (controller.signal.aborted || !isCurrent()) return
        timed[index] = mtimeMs === undefined ? { file } : { file, mtimeMs }
      }
    }
    try {
      const workers = Math.min(STAT_CONCURRENCY, matches.length)
      await Promise.all(Array.from({ length: workers }, () => worker()))
    } finally {
      void stopConnection()
      if (consumerState.statController === controller) {
        consumerState.statController = undefined
      }
    }
    return sortFilenameMatchesByMtime(timed)
  }
}

async function readBoundedMtime(
  host: Pick<ProjectHost, 'stat' | 'realpath'>,
  canonicalRoot: HostPath,
  target: HostPath,
  signal: AbortSignal,
  deadline: number,
): Promise<number | undefined> {
  try {
    const stat = await waitWithBudget(host.stat(target), signal, deadline)
    if (stat.type === 'symlink') {
      const resolved = await waitWithBudget(host.realpath(target), signal, deadline)
      if (!containsHostPath(canonicalRoot, resolved)) return undefined
      const resolvedStat = await waitWithBudget(host.stat(resolved), signal, deadline)
      return resolvedStat.mtimeMs
    }
    return stat.mtimeMs
  } catch {
    return undefined
  }
}

function waitWithBudget<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  deadline: number,
): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Filename search stat aborted'))
  const remaining = deadline - Date.now()
  if (remaining <= 0) return Promise.reject(new Error('Filename search stat timed out'))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      action()
    }
    const onAbort = (): void =>
      finish(() => reject(new Error('Filename search stat aborted')))
    const timer = setTimeout(
      () => finish(() => reject(new Error('Filename search stat timed out'))),
      remaining,
    )
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) =>
        finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
    )
  })
}

function isConsumer(value: unknown): value is FilenameSearchConsumer {
  return value === 'tree' || value === 'terminal-link'
}

function validateInput(input: FilenameSearchInput): void {
  if (
    input.query.length > 1_024 ||
    !Number.isSafeInteger(input.refreshVersion) ||
    input.refreshVersion < 0 ||
    !Number.isSafeInteger(input.requestId) ||
    input.requestId < 1 ||
    input.root.hostId !== input.host.hostId ||
    (input.consumer !== undefined && !isConsumer(input.consumer)) ||
    (input.exactName !== undefined && typeof input.exactName !== 'boolean') ||
    (input.sortByMtime !== undefined && typeof input.sortByMtime !== 'boolean')
  ) {
    throw new Error('Invalid filename search request')
  }
}

function indexKey(input: ResolvedFilenameSearchInput): string {
  return [
    input.root.hostId,
    input.root.path,
    input.canonicalRoot.path,
    input.includeIgnored ? 'ignored' : 'default',
    input.gitIgnoreAvailable ? 'git' : 'plain',
    input.refreshVersion,
  ].join('\0')
}

function keyOwner(owner: RendererOwner): string {
  return `${owner.id}:${owner.generation}`
}
