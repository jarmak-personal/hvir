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
}

interface ConsumerState {
  sequence: number
  latestRequestId: number
  inFlight: number
  statController?: AbortController
}

interface OwnerState {
  readonly consumers: Map<FilenameSearchConsumer, ConsumerState>
  cache?: CachedIndex
  active?: ActiveIndex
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
    }
    this.owners.set(ownerKey, state)
    const consumerState: ConsumerState = state.consumers.get(consumer) ?? {
      sequence: 0,
      latestRequestId: 0,
      inFlight: 0,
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
    consumerState.inFlight++
    const isCurrent = (): boolean =>
      consumerState.sequence === sequence && this.owners.get(ownerKey) === state
    try {
      const canonicalRoot = await canonicalRootPromise
      if (!isCurrent()) {
        throw new Error('Filename search request was superseded')
      }
      if (canonicalRoot.hostId !== input.host.hostId) {
        throw new Error('Invalid filename search request')
      }
      const resolved = { ...input, canonicalRoot }
      const key = indexKey(resolved)
      let indexed = await this.index(state, key, resolved, false)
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
        indexed = await this.index(state, key, resolved, true)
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
    } finally {
      consumerState.inFlight = Math.max(0, consumerState.inFlight - 1)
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
    if (consumerState) {
      consumerState.latestRequestId = Math.max(consumerState.latestRequestId, requestId)
      consumerState.sequence++
      consumerState.statController?.abort(new Error('Filename search workspace changed'))
      consumerState.statController = undefined
    }
    const otherActive = [...state.consumers.entries()].some(
      ([name, entry]) => name !== consumer && entry.inFlight > 0,
    )
    if (!otherActive) {
      state.active?.controller.abort(new Error('Filename search workspace changed'))
      state.active = undefined
      state.cache = undefined
    }
  }

  revoke(owner: RendererOwner): void {
    const state = this.owners.get(keyOwner(owner))
    if (!state) return
    for (const consumerState of state.consumers.values()) {
      consumerState.sequence++
      consumerState.statController?.abort(new Error('Filename search owner was revoked'))
      consumerState.statController = undefined
    }
    state.active?.controller.abort(new Error('Filename search owner was revoked'))
    this.owners.delete(keyOwner(owner))
  }

  dispose(): void {
    for (const state of this.owners.values()) {
      for (const consumerState of state.consumers.values()) {
        consumerState.sequence++
        consumerState.statController?.abort(new Error('Filename search was disposed'))
        consumerState.statController = undefined
      }
      state.active?.controller.abort(new Error('Filename search was disposed'))
    }
    this.owners.clear()
  }

  private async index(
    state: OwnerState,
    key: string,
    input: ResolvedFilenameSearchInput,
    bypassCache: boolean,
  ): Promise<{ readonly enumeration: FilenameEnumeration; readonly fromCache: boolean }> {
    const now = Date.now()
    if (!bypassCache && state.cache?.key === key && state.cache.expiresAt > now) {
      return { enumeration: state.cache, fromCache: true }
    }
    if (state.active?.key === key) {
      return { enumeration: await state.active.promise, fromCache: false }
    }
    state.active?.controller.abort(new Error('Filename search workspace changed'))
    state.active = undefined
    state.cache = undefined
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
    const active = { key, controller, promise }
    state.active = active
    try {
      const result = await promise
      if (state.active !== active || controller.signal.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error('Filename search was cancelled')
      }
      state.cache = { ...result, key, expiresAt: Date.now() + CACHE_LIFETIME_MS }
      return { enumeration: result, fromCache: false }
    } finally {
      if (state.active === active) state.active = undefined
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
