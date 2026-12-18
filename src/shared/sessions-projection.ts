import type { TerminalName } from './terminal-title'
import type { HostConnectionState } from './fs-types'
import type { HarnessProfileId } from './harness-profile'
import type { HarnessContextPressurePolicy, HarnessProviderId } from './harness-provider'
import type { HarnessCompactionFacet, HarnessTelemetry } from './harness-telemetry'
import type { HarnessUsageValue } from './harness-usage'
import type { ProjectState } from './workspace-types'

export const SESSIONS_PROJECTION_VERSION = 1
export const MAX_SESSIONS_PROJECTION_ROWS = 500
export const MAX_SESSIONS_PROJECTION_WORKSPACES = 1_000
export const MAX_SESSIONS_PROJECTION_PROVIDERS = 128

declare const sessionsTerminalHandleBrand: unique symbol
declare const sessionsPtyHandleBrand: unique symbol
declare const sessionsProjectHandleBrand: unique symbol
declare const sessionsWorkspaceHandleBrand: unique symbol
declare const sessionsWorkspaceQualifierBrand: unique symbol
declare const sessionsWorkspaceRuntimeIdBrand: unique symbol

/** Opaque hvir identity. Consumers may compare or route it, but never present it. */
export type SessionsTerminalHandle = string & {
  readonly [sessionsTerminalHandleBrand]: 'SessionsTerminalHandle'
}

/** Opaque identity for one exact live PTY instance. */
export type SessionsPtyHandle = string & {
  readonly [sessionsPtyHandleBrand]: 'SessionsPtyHandle'
}

/** Projection-owned identity with no host or path content. */
export type SessionsProjectHandle = string & {
  readonly [sessionsProjectHandleBrand]: 'SessionsProjectHandle'
}

/** Projection-owned identity with no host or path content. */
export type SessionsWorkspaceHandle = string & {
  readonly [sessionsWorkspaceHandleBrand]: 'SessionsWorkspaceHandle'
}

/** Path-free qualifier for matching one ProjectState workspace revision in the renderer. */
export type SessionsWorkspaceQualifier = string & {
  readonly [sessionsWorkspaceQualifierBrand]: 'SessionsWorkspaceQualifier'
}

/** Renderer workspace owner selected by main; never present this internal routing value. */
export type SessionsWorkspaceRuntimeId = string & {
  readonly [sessionsWorkspaceRuntimeIdBrand]: 'SessionsWorkspaceRuntimeId'
}

export type SessionsReasonCode =
  | 'not-materialized'
  | 'not-live'
  | 'telemetry-pending'
  | 'source-unavailable'
  | 'source-stale'
  | 'connection-unavailable'
  | 'workspace-unavailable'
  | 'stopped'
  | 'recovery-unavailable'
  | 'transport-unavailable'
  | 'remote-state-unknown'
  | 'termination-pending'
  | 'confirmed-loss'
  | 'attaching'

export type SessionsUsageReasonCode =
  | 'not-live'
  | 'identity-pending'
  | 'observation-pending'
  | 'identity-unavailable'
  | 'connection-unavailable'
  | 'source-unavailable'
  | 'observation-capacity'

/** Content-free cumulative usage projected from the provider-owned observer. */
export type SessionsUsageFact =
  | { readonly status: 'unsupported' }
  | { readonly status: 'pending'; readonly reason: SessionsUsageReasonCode }
  | { readonly status: 'unavailable'; readonly reason: SessionsUsageReasonCode }
  | { readonly status: 'reset'; readonly reason: SessionsUsageReasonCode }
  | {
      readonly status: 'stale'
      readonly value: HarnessUsageValue
      readonly observedAt: number
      readonly reason: SessionsUsageReasonCode
    }
  | {
      readonly status: 'exact' | 'partial'
      readonly value: HarnessUsageValue
      readonly observedAt: number
    }

export type SessionsFact<T> =
  | { readonly status: 'unsupported' }
  | { readonly status: 'pending'; readonly reason: SessionsReasonCode }
  | { readonly status: 'unavailable'; readonly reason: SessionsReasonCode }
  | {
      readonly status: 'stale'
      readonly value: T
      readonly observedAt: number
      readonly reason: SessionsReasonCode
    }
  | { readonly status: 'available'; readonly value: T; readonly observedAt?: number }

export interface SessionsModelFact {
  readonly id: string
  readonly displayName?: string
}

export interface SessionsContextFact {
  readonly usedTokens: number
  readonly windowTokens?: number
  readonly usedPercent?: number
}

export interface SessionsCompactionFact {
  readonly observedCount: number
  readonly periodStartedAt: number
  readonly lastObservedAt?: number
  readonly coverage: 'continuous' | 'gapped'
}

export interface SessionsTurnFact {
  readonly state: 'working' | 'waiting-for-user' | 'waiting-for-approval' | 'idle'
}

export interface SessionsFreshnessFact {
  readonly staleAfterMs: number
}

export interface SessionsTelemetryFacts {
  readonly model: SessionsFact<SessionsModelFact>
  readonly context: SessionsFact<SessionsContextFact>
  readonly compactions?: SessionsFact<SessionsCompactionFact>
  readonly turn: SessionsFact<SessionsTurnFact>
  readonly freshness: SessionsFact<SessionsFreshnessFact>
}

/** Normalize one provider compaction facet for every Sessions-backed surface. */
export function sessionsCompactionFact(
  supported: boolean,
  live: boolean,
  telemetry: HarnessTelemetry | undefined,
  providerId: HarnessProviderId,
  connectionState: HostConnectionState,
): SessionsFact<SessionsCompactionFact> {
  if (!supported) return { status: 'unsupported' }
  if (!live) return { status: 'unavailable', reason: 'not-live' }
  if (!telemetry) return { status: 'pending', reason: 'telemetry-pending' }
  if (
    telemetry.version !== 1 ||
    telemetry.source.providerId !== providerId ||
    !sessionsCompactionTimestamp(telemetry.observedAt)
  ) {
    return { status: 'unavailable', reason: 'source-unavailable' }
  }
  const facet = telemetry.facets.compactions ?? { status: 'unsupported' }
  if (facet.status === 'unsupported') return { status: 'unsupported' }
  if (facet.status === 'pending') {
    return { status: 'pending', reason: 'telemetry-pending' }
  }
  if (facet.status === 'unavailable') {
    return { status: 'unavailable', reason: 'source-unavailable' }
  }
  const value = sessionsCompactionValue(facet.value)
  if (!value) return { status: 'unavailable', reason: 'source-unavailable' }
  const observedAt =
    facet.status === 'stale' && sessionsCompactionTimestamp(facet.observedAt)
      ? facet.observedAt
      : telemetry.observedAt
  const disconnected = connectionState !== 'connected'
  if (disconnected || telemetry.freshness.state === 'stale' || facet.status === 'stale') {
    return {
      status: 'stale',
      value,
      observedAt,
      reason: disconnected ? 'connection-unavailable' : 'source-stale',
    }
  }
  return { status: 'available', value, observedAt }
}

function sessionsCompactionValue(
  value: HarnessCompactionFacet,
): SessionsCompactionFact | undefined {
  if (
    !Number.isSafeInteger(value.observedCount) ||
    value.observedCount < 0 ||
    !sessionsCompactionTimestamp(value.periodStartedAt) ||
    (value.lastObservedAt !== undefined &&
      !sessionsCompactionTimestamp(value.lastObservedAt)) ||
    (value.coverage !== 'continuous' && value.coverage !== 'gapped')
  ) {
    return undefined
  }
  return {
    observedCount: value.observedCount,
    periodStartedAt: value.periodStartedAt,
    ...(value.lastObservedAt === undefined
      ? {}
      : { lastObservedAt: value.lastObservedAt }),
    coverage: value.coverage,
  }
}

function sessionsCompactionTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

export interface SessionsProviderProjection {
  readonly id: HarnessProviderId
  readonly displayName: string
  readonly telemetrySupported: boolean
  readonly usageSupported: boolean
  readonly sessionKind: 'agent' | 'shell'
  readonly contextPressure?: HarnessContextPressurePolicy
}

export interface SessionsWorkspaceProjection {
  readonly projectId: SessionsProjectHandle
  readonly projectName: string
  readonly workspaceId: SessionsWorkspaceHandle
  readonly qualifier: SessionsWorkspaceQualifier
  readonly workspaceName: string
  readonly main: boolean
  readonly closed: boolean
  readonly missing: boolean
  readonly host: {
    readonly id: string
    readonly label: string
    readonly kind: 'local' | 'ssh'
    readonly connectionState: HostConnectionState
  }
}

export interface SessionsLivePtyQualifier {
  readonly handle: SessionsPtyHandle
  readonly rendererOwnerId: number
  readonly rendererGeneration: number
}

export type SessionsPersistenceState =
  | 'launching'
  | 'live'
  | 'unknown'
  | 'confirmed-exited'
  | 'confirmed-absent'
  | 'termination-pending'

/** Opaque persistent SSH state summary for Sessions projection; never carries raw targets. */
export interface SessionsPersistenceSummary {
  readonly state: SessionsPersistenceState
  readonly exitCode?: number
  readonly signal?: string
}

/** Main-safe facts before renderer runtime/attention state is joined. */
export interface SessionsObservedSession extends TerminalName {
  readonly handle: SessionsTerminalHandle
  readonly workspaceId: SessionsWorkspaceHandle
  readonly providerId: HarnessProviderId
  readonly profile: SessionsFact<{
    readonly id: HarnessProfileId
    readonly displayName?: string
  }>
  readonly title: string
  readonly lifecycle: 'retained' | 'live'
  readonly persistence?: SessionsPersistenceSummary
  readonly livePty?: SessionsLivePtyQualifier
  readonly telemetry: SessionsTelemetryFacts
}

export interface SessionsObservationSnapshot {
  readonly version: typeof SESSIONS_PROJECTION_VERSION
  readonly demandGeneration: number
  readonly revision: number
  readonly activeProject?: SessionsProjectHandle
  readonly workspaces: readonly SessionsWorkspaceProjection[]
  readonly providers: readonly SessionsProviderProjection[]
  readonly sessions: readonly SessionsObservedSession[]
}

export interface SessionsProjectionChange {
  readonly demandGeneration: number
  readonly revision: number
}

export interface SessionsDemandRequest {
  readonly demandGeneration: number
}

export interface SessionsOpenRequest extends SessionsDemandRequest {
  readonly sourceRevision: number
  readonly handle: SessionsTerminalHandle
  readonly projectId: SessionsProjectHandle
  readonly workspaceId: SessionsWorkspaceHandle
  readonly workspaceQualifier: SessionsWorkspaceQualifier
  readonly livePty?: SessionsLivePtyQualifier
}

export type SessionsOpenUnavailableReason =
  | 'stale-projection'
  | 'session-unavailable'
  | 'workspace-unavailable'
  | 'connection-unavailable'
  | 'terminal-unavailable'

export type SessionsOpenResponse =
  | {
      readonly outcome: 'opened'
      readonly state: ProjectState
      readonly handle: SessionsTerminalHandle
      readonly workspaceQualifier: SessionsWorkspaceQualifier
      readonly livePty: SessionsLivePtyQualifier
    }
  | {
      readonly outcome: 'unavailable'
      readonly reason: SessionsOpenUnavailableReason
    }

/** Exact read-only resolution for borrowing an existing renderer terminal surface. */
export type SessionsTerminalResolutionResponse =
  | {
      readonly outcome: 'resolved'
      readonly handle: SessionsTerminalHandle
      readonly workspaceQualifier: SessionsWorkspaceQualifier
      readonly workspaceRuntimeId: SessionsWorkspaceRuntimeId
      readonly livePty: SessionsLivePtyQualifier
    }
  | {
      readonly outcome: 'unavailable'
      readonly reason: SessionsOpenUnavailableReason
    }

export type SessionsPersistentAction = 'reconnect' | 'interact' | 'terminate' | 'abandon'

export interface SessionsPersistentActionRequest extends SessionsDemandRequest {
  readonly sourceRevision: number
  readonly handle: SessionsTerminalHandle
  readonly projectId: SessionsProjectHandle
  readonly workspaceId: SessionsWorkspaceHandle
  readonly workspaceQualifier: SessionsWorkspaceQualifier
  readonly action: SessionsPersistentAction
}

export type SessionsPersistentActionUnavailableReason =
  | SessionsOpenUnavailableReason
  | 'not-persistent'
  | 'termination-pending'
  | 'confirmed-loss'
  | 'action-unavailable'

/** Opaque main-admitted resolution or termination outcome for persistent SSH rows. */
export type SessionsPersistentActionResponse =
  | {
      readonly outcome: 'resolved'
      readonly handle: SessionsTerminalHandle
      readonly workspaceQualifier: SessionsWorkspaceQualifier
      readonly workspaceRuntimeId: SessionsWorkspaceRuntimeId
      readonly hostId: string
      readonly persistence: SessionsPersistenceSummary
    }
  | { readonly outcome: 'terminated' | 'already-absent' | 'abandoned' }
  | { readonly outcome: 'termination-pending'; readonly message?: string }
  | {
      readonly outcome: 'unavailable'
      readonly reason: SessionsPersistentActionUnavailableReason
    }

export type SessionsLifecycle =
  'retained' | 'starting' | 'resuming' | 'live' | 'stopped' | 'unavailable'

export interface SessionsProjectionRow extends TerminalName {
  readonly automaticTitle?: string
  readonly handle: SessionsTerminalHandle
  readonly project: { readonly id: SessionsProjectHandle; readonly name: string }
  readonly workspace: {
    readonly id: SessionsWorkspaceHandle
    readonly name: string
    readonly main: boolean
    readonly qualifier: SessionsWorkspaceQualifier
  }
  readonly host: SessionsWorkspaceProjection['host']
  readonly provider: {
    readonly id: HarnessProviderId
    readonly name: string
    readonly kind: 'agent' | 'shell' | 'unknown'
    readonly contextPressure?: HarnessContextPressurePolicy
  }
  readonly profile: SessionsFact<{
    readonly id: HarnessProfileId
    readonly displayName?: string
  }>
  readonly title: string
  readonly lifecycle: SessionsLifecycle
  readonly lifecycleReason?: SessionsReasonCode
  readonly persistence?: SessionsPersistenceSummary
  readonly connectionState: HostConnectionState
  readonly attention: SessionsFact<'none' | 'ready' | 'bell'>
  readonly working: SessionsFact<boolean>
  readonly model: SessionsFact<SessionsModelFact>
  readonly context: SessionsFact<SessionsContextFact>
  readonly compactions?: SessionsFact<SessionsCompactionFact>
  readonly turn: SessionsFact<SessionsTurnFact>
  readonly telemetryFreshness: SessionsFact<SessionsFreshnessFact>
  /** Capability baseline; the active Usage lens overlays demanded observations. */
  readonly usage: SessionsUsageFact
  readonly livePty?: SessionsLivePtyQualifier
}

export interface SessionsProjectionSnapshot {
  readonly version: typeof SESSIONS_PROJECTION_VERSION
  readonly demandGeneration: number
  readonly revision: number
  /** Main-owned observation revision used only for exact actions. */
  readonly sourceRevision: number
  readonly activeProject?: SessionsProjectHandle
  readonly status: 'inactive' | 'pending' | 'available' | 'unavailable'
  readonly unavailableReason?: 'source-unavailable'
  readonly rows: readonly SessionsProjectionRow[]
  readonly workspaces: readonly SessionsWorkspaceProjection[]
}

export function asSessionsTerminalHandle(value: string): SessionsTerminalHandle {
  return value as SessionsTerminalHandle
}

export function asSessionsPtyHandle(value: string): SessionsPtyHandle {
  return value as SessionsPtyHandle
}

export function asSessionsProjectHandle(value: string): SessionsProjectHandle {
  return value as SessionsProjectHandle
}

export function asSessionsWorkspaceHandle(value: string): SessionsWorkspaceHandle {
  return value as SessionsWorkspaceHandle
}

export function asSessionsWorkspaceRuntimeId(value: string): SessionsWorkspaceRuntimeId {
  return value as SessionsWorkspaceRuntimeId
}

export function sessionsWorkspaceQualifier(
  projectStateRevision: number,
  projectIndex: number,
  workspaceIndex: number,
): SessionsWorkspaceQualifier {
  if (
    !Number.isSafeInteger(projectStateRevision) ||
    projectStateRevision < 0 ||
    !Number.isSafeInteger(projectIndex) ||
    projectIndex < 0 ||
    !Number.isSafeInteger(workspaceIndex) ||
    workspaceIndex < 0
  ) {
    throw new Error('Invalid Sessions workspace qualifier')
  }
  return `${projectStateRevision}:${projectIndex}:${workspaceIndex}` as SessionsWorkspaceQualifier
}

export function sessionsProjectionText(
  value: string | undefined,
  max: number,
  fallback: string,
): string {
  return sessionsProjectionOptionalText(value, max) ?? fallback
}

export function sessionsProjectionOptionalText(
  value: string | undefined,
  max: number,
): string | undefined {
  if (typeof value !== 'string' || !Number.isSafeInteger(max) || max <= 0) {
    return undefined
  }
  const clean = [...value]
    .map((character) => {
      const code = character.charCodeAt(0)
      return code <= 31 || code === 127 ? ' ' : character
    })
    .join('')
    .trim()
    .slice(0, max)
  return clean || undefined
}

export function sessionsProjectionTitle(value: string | undefined): string {
  return sessionsProjectionText(value, 512, 'Terminal')
}

/** Keeps exact private routing and path values from crossing a display boundary. */
export function sessionsProjectionDisplayTitle(
  value: string | undefined,
  handle: SessionsTerminalHandle,
  fallback: string,
  exactPrivateValues: readonly string[] = [],
): string {
  const title = sessionsProjectionTitle(value)
  const privateValues = [String(handle), ...exactPrivateValues].filter(
    (privateValue) => privateValue.length > 0,
  )
  if (!containsExactPrivateValue(value, title, privateValues)) return title
  const safeFallback = sessionsProjectionTitle(fallback)
  if (!containsExactPrivateValue(fallback, safeFallback, privateValues)) {
    return safeFallback
  }
  return 'Terminal'
}

function containsExactPrivateValue(
  rawValue: string | undefined,
  projectedValue: string,
  privateValues: readonly string[],
): boolean {
  return privateValues.some(
    (privateValue) =>
      rawValue?.includes(privateValue) === true || projectedValue.includes(privateValue),
  )
}
