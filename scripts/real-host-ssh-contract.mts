import { mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import type { HostConnectionState, HostWatchTier } from '../src/shared/index.ts'
import type { PersistentTerminalUnavailableCode } from '../src/main/project-host/persistent-terminal-port.ts'
import type { SshTransportDiagnostic } from '../src/main/project-host/ssh-host.ts'

export const REAL_HOST_SSH_ENVIRONMENT_KEYS = [
  'HVIR_REAL_SSH_HOST',
  'HVIR_REAL_SSH_PORT',
  'HVIR_REAL_SSH_USER',
  'HVIR_REAL_SSH_HOST_KEY',
  'HVIR_REAL_SSH_ROOT_PARENT',
  'HVIR_REAL_SSH_PRIVATE_KEY',
  'HVIR_REAL_SSH_IDENTITY_FILE',
  'HVIR_REAL_SSH_PASSPHRASE',
] as const

export const REAL_HOST_SSH_OPT_IN_ENVIRONMENT_KEYS = [
  'HVIR_REAL_SSH_CAPABILITIES',
  'HVIR_REAL_SSH_DISPOSABLE_HOST',
  'HVIR_REAL_SSH_EXPECT_PREREQUISITE_REFUSAL',
  'HVIR_REAL_SSH_OUTAGE_MS',
  'HVIR_REAL_SSH_REBOOT_COMMAND',
  'HVIR_REAL_SSH_REBOOT_TIMEOUT_MS',
] as const

export const ALL_REAL_HOST_SSH_ENVIRONMENT_KEYS = [
  ...REAL_HOST_SSH_ENVIRONMENT_KEYS,
  ...REAL_HOST_SSH_OPT_IN_ENVIRONMENT_KEYS,
] as const

export const REAL_HOST_SSH_CAPABILITIES = [
  'persistence',
  'outage',
  'logout-policy',
  'tmux-server-loss',
  'host-reboot',
] as const

export type RealHostSshCapability = (typeof REAL_HOST_SSH_CAPABILITIES)[number]

/** Minimum controlled outage strictly exceeding SshHost's 30s keepalive/teardown interval. */
export const REAL_HOST_SSH_MIN_OUTAGE_MS = 32_000
export const REAL_HOST_SSH_DEFAULT_OUTAGE_MS = 36_000
export const REAL_HOST_SSH_MAX_OUTAGE_MS = 180_000

/** Bounded disposable-VM reboot wait limits (only used when host-reboot is explicitly opted in). */
export const REAL_HOST_SSH_MIN_REBOOT_TIMEOUT_MS = 30_000
export const REAL_HOST_SSH_DEFAULT_REBOOT_TIMEOUT_MS = 240_000
export const REAL_HOST_SSH_MAX_REBOOT_TIMEOUT_MS = 600_000

/**
 * Overall acceptance run budget inside the 20-minute CI workflow limit, reserving
 * dedicated cleanup time so timed-out phases always leave room for teardown.
 */
export const REAL_HOST_SSH_RUN_DEADLINE_MS = 18 * 60 * 1_000
export const REAL_HOST_SSH_CLEANUP_RESERVE_MS = 120_000
export const REAL_HOST_SSH_DEFAULT_PHASE_TIMEOUT_MS = 90_000

export const REAL_HOST_SSH_BASE_PHASES = [
  'configuration',
  'credentials-loaded',
  'connected',
  'root-registered',
  'exec',
  'sftp',
  'watch',
  'pty-provider-observation',
  'loopback-stream',
  'transport-capacity',
  'reconnected',
  'cleanup',
] as const

export const REAL_HOST_SSH_PERSISTENCE_PHASES = [
  'persistence-prerequisite',
  'persistence-continuous-execution',
  'persistence-outage',
  'persistence-sigkill-recovery',
  'persistence-interrupted-ops',
  'persistence-fidelity',
  'persistence-logout-policy',
  'persistence-tmux-server-loss',
  'persistence-host-reboot',
] as const

export const REAL_HOST_SSH_PHASES = [
  ...REAL_HOST_SSH_BASE_PHASES.slice(0, -1),
  ...REAL_HOST_SSH_PERSISTENCE_PHASES,
  'cleanup',
] as const

export type RealHostSshPhase = (typeof REAL_HOST_SSH_PHASES)[number]

export const REAL_HOST_SSH_FAILURE_REASONS = [
  'configuration-invalid',
  'prerequisite-refused',
  'interrupted',
  'operation-timeout',
  'operation-failed',
  'cleanup-blocked',
  'cleanup-failed',
  'dispose-failed',
  'incomplete',
  'launcher-failed',
] as const

export type RealHostSshFailureReason = (typeof REAL_HOST_SSH_FAILURE_REASONS)[number]

export type RealHostSshScenarioOutcome =
  'passed' | 'opted-out' | 'prerequisite-refused' | 'failed'

export interface RealHostSshConfiguration {
  readonly alias: 'real-host-acceptance'
  readonly hostname: string
  readonly port: number
  readonly user: string
  readonly trustedHostKey: string
  readonly rootParent: string
  readonly credential:
    { readonly kind: 'inline' } | { readonly kind: 'file'; readonly path: string }
  readonly hasPassphrase: boolean
  readonly capabilities: readonly RealHostSshCapability[]
  readonly disposableHost: boolean
  readonly expectPrerequisiteRefusal: boolean
  readonly outageMs: number
  readonly rebootCommand?: string
  readonly rebootTimeoutMs: number
}

export type RealHostSshConfigurationResult =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'invalid'; readonly fields: readonly string[] }
  | { readonly kind: 'configured'; readonly value: RealHostSshConfiguration }

export interface RealHostSshResourceEvidence {
  readonly rootRegistered: boolean
  readonly watcherActive: boolean
  readonly ptyCount: number
  readonly providerObserverActive: boolean
  readonly loopbackActive: boolean
  readonly streamCount: number
  readonly ownedPersistentSessionCount?: number
}

export interface RealHostSshPersistenceEvidence {
  readonly scenarios: {
    readonly persistence: RealHostSshScenarioOutcome
    readonly outage: RealHostSshScenarioOutcome
    readonly logoutPolicy: RealHostSshScenarioOutcome
    readonly tmuxServerLoss: RealHostSshScenarioOutcome
    readonly hostReboot: RealHostSshScenarioOutcome
  }
  readonly prerequisiteCode?: PersistentTerminalUnavailableCode
  readonly parentChildContinuous?: boolean
  readonly exactIncarnationPreserved?: boolean
  readonly outageExceededKeepalive?: boolean
  readonly outageDurationMs?: number
  readonly sigkillRecovered?: boolean
  readonly interruptedOpsReconciled?: boolean
  readonly competingLineageRejected?: boolean
  readonly fidelityVerified?: boolean
  readonly historyTruncatedObserved?: boolean
  readonly personalTmuxPreserved?: boolean
  readonly cleanupBlocked?: boolean
  readonly remainingOwnedSessions?: number
}

export interface RealHostSshFailureEvidence {
  readonly schema: 1
  readonly status: 'failed'
  readonly phase: RealHostSshPhase
  readonly reason: RealHostSshFailureReason
  readonly primaryFailurePhase?: RealHostSshPhase
  readonly primaryFailureReason?: RealHostSshFailureReason
  readonly durationMs: number
  readonly connection: {
    readonly state: HostConnectionState
    readonly watchTier: HostWatchTier
  }
  readonly resources: RealHostSshResourceEvidence
  readonly transports: readonly {
    readonly role: SshTransportDiagnostic['role']
    readonly primary: boolean
    readonly channels: number
    readonly pendingChannels: number
    readonly channelBudget: number
    readonly refusedChannels: number
  }[]
  readonly persistence?: RealHostSshPersistenceEvidence
}

export interface RealHostSshResultEvidence {
  readonly schema: 1
  readonly status: 'passed' | 'prerequisite-refused'
  readonly phases: readonly {
    readonly phase: RealHostSshPhase
    readonly durationMs: number
  }[]
  readonly totalDurationMs: number
  readonly persistence: RealHostSshPersistenceEvidence
}

const HOST_KEY = /^SHA256:[A-Za-z0-9+/]{43}$/
const MAX_FAILURE_ARTIFACT_BYTES = 4_096
const MAX_RESULT_ARTIFACT_BYTES = 8_192
const CAPABILITY_SET: ReadonlySet<string> = new Set(REAL_HOST_SSH_CAPABILITIES)
const DISPOSABLE_HOST_CAPABILITIES: ReadonlySet<RealHostSshCapability> = new Set([
  'logout-policy',
  'tmux-server-loss',
  'host-reboot',
])

export function readRealHostSshConfiguration(
  environment: NodeJS.ProcessEnv,
): RealHostSshConfigurationResult {
  const present = ALL_REAL_HOST_SSH_ENVIRONMENT_KEYS.filter((key) =>
    hasValue(environment[key]),
  )
  if (present.length === 0) return { kind: 'unavailable' }

  const fields: string[] = []
  const hostname = trimmed(environment.HVIR_REAL_SSH_HOST)
  const rawPort = trimmed(environment.HVIR_REAL_SSH_PORT)
  const user = trimmed(environment.HVIR_REAL_SSH_USER)
  const trustedHostKey = trimmed(environment.HVIR_REAL_SSH_HOST_KEY)
  const rootParent = trimmed(environment.HVIR_REAL_SSH_ROOT_PARENT)
  const inlineKey = hasValue(environment.HVIR_REAL_SSH_PRIVATE_KEY)
  const identityFile = trimmed(environment.HVIR_REAL_SSH_IDENTITY_FILE)

  if (!validName(hostname, 253)) fields.push('HVIR_REAL_SSH_HOST')
  const port = Number(rawPort)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    fields.push('HVIR_REAL_SSH_PORT')
  }
  if (!validName(user, 128)) fields.push('HVIR_REAL_SSH_USER')
  if (!HOST_KEY.test(trustedHostKey)) fields.push('HVIR_REAL_SSH_HOST_KEY')
  if (!validRemoteRootParent(rootParent)) {
    fields.push('HVIR_REAL_SSH_ROOT_PARENT')
  }
  if (inlineKey === Boolean(identityFile)) {
    fields.push('HVIR_REAL_SSH_PRIVATE_KEY|HVIR_REAL_SSH_IDENTITY_FILE')
  } else if (identityFile && (!isAbsolute(identityFile) || hasControl(identityFile))) {
    fields.push('HVIR_REAL_SSH_IDENTITY_FILE')
  }

  const parsedCapabilities = parseCapabilities(
    trimmed(environment.HVIR_REAL_SSH_CAPABILITIES),
  )
  if (!parsedCapabilities.valid) fields.push('HVIR_REAL_SSH_CAPABILITIES')
  const capabilities = parsedCapabilities.values

  const rawDisposable = trimmed(environment.HVIR_REAL_SSH_DISPOSABLE_HOST)
  const disposableHost = rawDisposable === '1'
  if (rawDisposable && rawDisposable !== '1') {
    fields.push('HVIR_REAL_SSH_DISPOSABLE_HOST')
  }

  const rawExpectRefusal = trimmed(environment.HVIR_REAL_SSH_EXPECT_PREREQUISITE_REFUSAL)
  const expectPrerequisiteRefusal = rawExpectRefusal === '1'
  if (rawExpectRefusal && rawExpectRefusal !== '1') {
    fields.push('HVIR_REAL_SSH_EXPECT_PREREQUISITE_REFUSAL')
  }

  const rawOutage = trimmed(environment.HVIR_REAL_SSH_OUTAGE_MS)
  let outageMs = REAL_HOST_SSH_DEFAULT_OUTAGE_MS
  if (rawOutage) {
    const parsedOutage = Number(rawOutage)
    if (
      !Number.isSafeInteger(parsedOutage) ||
      parsedOutage < REAL_HOST_SSH_MIN_OUTAGE_MS ||
      parsedOutage > REAL_HOST_SSH_MAX_OUTAGE_MS
    ) {
      fields.push('HVIR_REAL_SSH_OUTAGE_MS')
    } else {
      outageMs = parsedOutage
    }
  }

  const rawRebootCommand = trimmed(environment.HVIR_REAL_SSH_REBOOT_COMMAND)
  if (rawRebootCommand && hasControl(rawRebootCommand)) {
    fields.push('HVIR_REAL_SSH_REBOOT_COMMAND')
  }

  const rawRebootTimeout = trimmed(environment.HVIR_REAL_SSH_REBOOT_TIMEOUT_MS)
  let rebootTimeoutMs = REAL_HOST_SSH_DEFAULT_REBOOT_TIMEOUT_MS
  if (rawRebootTimeout) {
    const parsedRebootTimeout = Number(rawRebootTimeout)
    if (
      !Number.isSafeInteger(parsedRebootTimeout) ||
      parsedRebootTimeout < REAL_HOST_SSH_MIN_REBOOT_TIMEOUT_MS ||
      parsedRebootTimeout > REAL_HOST_SSH_MAX_REBOOT_TIMEOUT_MS
    ) {
      fields.push('HVIR_REAL_SSH_REBOOT_TIMEOUT_MS')
    } else {
      rebootTimeoutMs = parsedRebootTimeout
    }
  }

  const hasPersistence = capabilities.includes('persistence')
  const hasHostReboot = capabilities.includes('host-reboot')
  if (capabilities.some((cap) => cap !== 'persistence') && !hasPersistence) {
    pushUnique(fields, 'HVIR_REAL_SSH_CAPABILITIES')
  }
  if (
    capabilities.some((cap) => DISPOSABLE_HOST_CAPABILITIES.has(cap)) &&
    !disposableHost
  ) {
    pushUnique(fields, 'HVIR_REAL_SSH_DISPOSABLE_HOST')
  }
  if (hasHostReboot && !rawRebootCommand) {
    pushUnique(fields, 'HVIR_REAL_SSH_REBOOT_COMMAND')
  }
  if (rawRebootCommand && !hasHostReboot) {
    pushUnique(fields, 'HVIR_REAL_SSH_REBOOT_COMMAND')
  }
  if (rawRebootTimeout && !hasHostReboot) {
    pushUnique(fields, 'HVIR_REAL_SSH_REBOOT_TIMEOUT_MS')
  }
  if (
    expectPrerequisiteRefusal &&
    (!hasPersistence || capabilities.some((cap) => cap !== 'persistence'))
  ) {
    pushUnique(fields, 'HVIR_REAL_SSH_EXPECT_PREREQUISITE_REFUSAL')
  }
  if (rawOutage && !capabilities.includes('outage')) {
    pushUnique(fields, 'HVIR_REAL_SSH_OUTAGE_MS')
  }

  if (fields.length > 0) return { kind: 'invalid', fields }
  return {
    kind: 'configured',
    value: {
      alias: 'real-host-acceptance',
      hostname,
      port,
      user,
      trustedHostKey,
      rootParent,
      credential: inlineKey ? { kind: 'inline' } : { kind: 'file', path: identityFile },
      hasPassphrase: hasValue(environment.HVIR_REAL_SSH_PASSPHRASE),
      capabilities,
      disposableHost,
      expectPrerequisiteRefusal,
      outageMs,
      ...(rawRebootCommand ? { rebootCommand: rawRebootCommand } : {}),
      rebootTimeoutMs,
    },
  }
}

export function initialPersistenceEvidence(
  capabilities: readonly RealHostSshCapability[],
): RealHostSshPersistenceEvidence {
  const status = (cap: RealHostSshCapability): RealHostSshScenarioOutcome =>
    capabilities.includes(cap) ? 'failed' : 'opted-out'
  return {
    scenarios: {
      persistence: status('persistence'),
      outage: status('outage'),
      logoutPolicy: status('logout-policy'),
      tmuxServerLoss: status('tmux-server-loss'),
      hostReboot: status('host-reboot'),
    },
  }
}

export function createRealHostSshFailureEvidence(options: {
  readonly phase: RealHostSshPhase
  readonly reason: RealHostSshFailureReason
  readonly primaryFailurePhase?: RealHostSshPhase
  readonly primaryFailureReason?: RealHostSshFailureReason
  readonly durationMs: number
  readonly connectionState: HostConnectionState
  readonly watchTier: HostWatchTier
  readonly resources: RealHostSshResourceEvidence
  readonly transports: readonly SshTransportDiagnostic[]
  readonly persistence?: RealHostSshPersistenceEvidence
}): RealHostSshFailureEvidence {
  return {
    schema: 1,
    status: 'failed',
    phase: options.phase,
    reason: options.reason,
    ...(options.primaryFailurePhase
      ? { primaryFailurePhase: options.primaryFailurePhase }
      : {}),
    ...(options.primaryFailureReason
      ? { primaryFailureReason: options.primaryFailureReason }
      : {}),
    durationMs: boundedDuration(options.durationMs),
    connection: {
      state: options.connectionState,
      watchTier: options.watchTier,
    },
    resources: {
      rootRegistered: options.resources.rootRegistered,
      watcherActive: options.resources.watcherActive,
      ptyCount: boundedCount(options.resources.ptyCount),
      providerObserverActive: options.resources.providerObserverActive,
      loopbackActive: options.resources.loopbackActive,
      streamCount: boundedCount(options.resources.streamCount),
      ...(options.resources.ownedPersistentSessionCount !== undefined
        ? {
            ownedPersistentSessionCount: boundedCount(
              options.resources.ownedPersistentSessionCount,
            ),
          }
        : {}),
    },
    transports: options.transports.slice(0, 8).map((transport) => ({
      role: transport.role,
      primary: transport.primary,
      channels: boundedCount(transport.channels),
      pendingChannels: boundedCount(transport.pendingChannels),
      channelBudget: boundedCount(transport.channelBudget),
      refusedChannels: boundedCount(transport.refusedChannels),
    })),
    ...(options.persistence
      ? { persistence: sanitizePersistence(options.persistence) }
      : {}),
  }
}

export async function writeRealHostSshFailureEvidence(
  directory: string | undefined,
  evidence: RealHostSshFailureEvidence,
): Promise<boolean> {
  if (!directory) return false
  await mkdir(directory, { recursive: true })
  const contents = `${JSON.stringify(evidence, null, 2)}\n`
  if (Buffer.byteLength(contents) > MAX_FAILURE_ARTIFACT_BYTES) {
    throw new Error('Real-host SSH evidence exceeded its closed-schema byte bound')
  }
  await writeFile(join(directory, 'real-host-ssh-failure.json'), contents, 'utf8')
  return true
}

export async function writeRealHostSshResultEvidence(
  directory: string | undefined,
  evidence: RealHostSshResultEvidence,
): Promise<boolean> {
  if (!directory) return false
  await mkdir(directory, { recursive: true })
  const sanitized: RealHostSshResultEvidence = {
    schema: 1,
    status: evidence.status,
    phases: evidence.phases.slice(0, 32).map(({ phase, durationMs }) => ({
      phase,
      durationMs: boundedDuration(durationMs),
    })),
    totalDurationMs: boundedDuration(evidence.totalDurationMs),
    persistence: sanitizePersistence(evidence.persistence),
  }
  const contents = `${JSON.stringify(sanitized, null, 2)}\n`
  if (Buffer.byteLength(contents) > MAX_RESULT_ARTIFACT_BYTES) {
    throw new Error('Real-host SSH result evidence exceeded its closed-schema byte bound')
  }
  await writeFile(join(directory, 'real-host-ssh-result.json'), contents, 'utf8')
  return true
}

function sanitizePersistence(
  evidence: RealHostSshPersistenceEvidence,
): RealHostSshPersistenceEvidence {
  return {
    scenarios: {
      persistence: evidence.scenarios.persistence,
      outage: evidence.scenarios.outage,
      logoutPolicy: evidence.scenarios.logoutPolicy,
      tmuxServerLoss: evidence.scenarios.tmuxServerLoss,
      hostReboot: evidence.scenarios.hostReboot,
    },
    ...(evidence.prerequisiteCode ? { prerequisiteCode: evidence.prerequisiteCode } : {}),
    ...(evidence.parentChildContinuous !== undefined
      ? { parentChildContinuous: evidence.parentChildContinuous }
      : {}),
    ...(evidence.exactIncarnationPreserved !== undefined
      ? { exactIncarnationPreserved: evidence.exactIncarnationPreserved }
      : {}),
    ...(evidence.outageExceededKeepalive !== undefined
      ? { outageExceededKeepalive: evidence.outageExceededKeepalive }
      : {}),
    ...(evidence.outageDurationMs !== undefined
      ? { outageDurationMs: boundedDuration(evidence.outageDurationMs) }
      : {}),
    ...(evidence.sigkillRecovered !== undefined
      ? { sigkillRecovered: evidence.sigkillRecovered }
      : {}),
    ...(evidence.interruptedOpsReconciled !== undefined
      ? { interruptedOpsReconciled: evidence.interruptedOpsReconciled }
      : {}),
    ...(evidence.competingLineageRejected !== undefined
      ? { competingLineageRejected: evidence.competingLineageRejected }
      : {}),
    ...(evidence.fidelityVerified !== undefined
      ? { fidelityVerified: evidence.fidelityVerified }
      : {}),
    ...(evidence.historyTruncatedObserved !== undefined
      ? { historyTruncatedObserved: evidence.historyTruncatedObserved }
      : {}),
    ...(evidence.personalTmuxPreserved !== undefined
      ? { personalTmuxPreserved: evidence.personalTmuxPreserved }
      : {}),
    ...(evidence.cleanupBlocked !== undefined
      ? { cleanupBlocked: evidence.cleanupBlocked }
      : {}),
    ...(evidence.remainingOwnedSessions !== undefined
      ? { remainingOwnedSessions: boundedCount(evidence.remainingOwnedSessions) }
      : {}),
  }
}

function parseCapabilities(raw: string): {
  readonly valid: boolean
  readonly values: readonly RealHostSshCapability[]
} {
  if (!raw) return { valid: true, values: [] }
  const seen = new Set<RealHostSshCapability>()
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token || !CAPABILITY_SET.has(token)) {
      return { valid: false, values: [] }
    }
    seen.add(token as RealHostSshCapability)
  }
  const ordered = REAL_HOST_SSH_CAPABILITIES.filter((cap) => seen.has(cap))
  return { valid: true, values: ordered }
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value)
}

function hasValue(value: string | undefined): boolean {
  return typeof value === 'string' && value.length > 0
}

function trimmed(value: string | undefined): string {
  return value?.trim() ?? ''
}

function validName(value: string, maximum: number): boolean {
  return value.length > 0 && value.length <= maximum && !hasControl(value)
}

function hasControl(value: string): boolean {
  return /[\0\r\n\t]/.test(value)
}

function validRemoteRootParent(value: string): boolean {
  if (!value.startsWith('/') || value === '/' || hasControl(value)) return false
  if (value.endsWith('/') || value.includes('//')) return false
  return value
    .split('/')
    .slice(1)
    .every((segment) => segment !== '.' && segment !== '..')
}

function boundedCount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) return 0
  return Math.min(value, 1_000)
}

function boundedDuration(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return Math.min(Math.round(value), 86_400_000)
}

export class RealHostPhaseTimeoutError extends Error {
  readonly phase: RealHostSshPhase

  constructor(phase: RealHostSshPhase, message = 'Real-host SSH operation timed out') {
    super(message)
    this.name = 'RealHostPhaseTimeoutError'
    this.phase = phase
  }
}

/**
 * Runs a single acceptance phase under both an explicit per-phase timeout and the
 * overall run deadline (preserving a dedicated cleanup reserve), passing a phase
 * AbortSignal and settling timed-out work briefly before returning control.
 */
export async function runWithPhaseDeadline<T>(options: {
  readonly phase: RealHostSshPhase
  readonly phaseTimeoutMs: number
  readonly runDeadlineAtMs: number
  readonly cleanupReserveMs?: number
  readonly settleMs?: number
  readonly now?: () => number
  readonly parentSignal?: AbortSignal
  readonly task: (signal: AbortSignal) => Promise<T>
}): Promise<T> {
  const now = options.now ?? Date.now
  const reserveMs = options.cleanupReserveMs ?? REAL_HOST_SSH_CLEANUP_RESERVE_MS
  const remainingRunMs = options.runDeadlineAtMs - reserveMs - now()
  const effectiveTimeoutMs = Math.min(options.phaseTimeoutMs, remainingRunMs)
  if (!Number.isFinite(effectiveTimeoutMs) || effectiveTimeoutMs <= 0) {
    throw new RealHostPhaseTimeoutError(
      options.phase,
      'Real-host SSH run deadline exhausted before cleanup reserve',
    )
  }

  const controller = new AbortController()
  const onParentAbort = (): void => {
    controller.abort(options.parentSignal?.reason ?? new Error('Parent run aborted'))
  }
  if (options.parentSignal) {
    if (options.parentSignal.aborted) {
      onParentAbort()
    } else {
      options.parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const timeoutError = new RealHostPhaseTimeoutError(options.phase)
  const taskPromise = Promise.resolve().then(() => options.task(controller.signal))
  // Prevent unhandled rejection if the task settles after timeout.
  const settledTask = taskPromise.then(
    () => undefined,
    () => undefined,
  )

  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort(timeoutError)
        reject(timeoutError)
      }, effectiveTimeoutMs)
      taskPromise.then(
        (value) => {
          if (!timedOut) resolve(value)
        },
        (error) => {
          if (!timedOut) {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        },
      )
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (options.parentSignal) {
      options.parentSignal.removeEventListener('abort', onParentAbort)
    }
    if (timedOut) {
      const settleMs = Math.max(0, options.settleMs ?? 1_500)
      if (settleMs > 0) {
        let settleTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          settledTask,
          new Promise<void>((resolve) => {
            settleTimer = setTimeout(resolve, settleMs)
          }),
        ])
        if (settleTimer !== undefined) clearTimeout(settleTimer)
      }
    }
  }
}

/**
 * Ensures `cleanup-blocked` always takes precedence as the final failure reason
 * when owned remote sessions could not be confirmed cleaned, without losing
 * the original failing exercise phase/reason or letting generic cleanup errors
 * overwrite `cleanup-blocked`.
 */
export function selectCleanupFailureOutcome(options: {
  readonly existingFailure: RealHostSshFailureEvidence | undefined
  readonly cleanupReason: 'cleanup-blocked' | 'cleanup-failed' | 'dispose-failed'
}): {
  readonly keepExisting: boolean
  readonly reason: RealHostSshFailureReason
  readonly primaryFailurePhase?: RealHostSshPhase
  readonly primaryFailureReason?: RealHostSshFailureReason
} {
  const { existingFailure, cleanupReason } = options
  if (existingFailure?.reason === 'cleanup-blocked') {
    return {
      keepExisting: true,
      reason: 'cleanup-blocked',
      ...(existingFailure.primaryFailurePhase
        ? { primaryFailurePhase: existingFailure.primaryFailurePhase }
        : {}),
      ...(existingFailure.primaryFailureReason
        ? { primaryFailureReason: existingFailure.primaryFailureReason }
        : {}),
    }
  }
  if (cleanupReason === 'cleanup-blocked') {
    return {
      keepExisting: false,
      reason: 'cleanup-blocked',
      ...(existingFailure
        ? {
            primaryFailurePhase: existingFailure.phase,
            primaryFailureReason: existingFailure.reason,
          }
        : {}),
    }
  }
  if (existingFailure && cleanupReason === 'dispose-failed') {
    return {
      keepExisting: true,
      reason: existingFailure.reason,
    }
  }
  return {
    keepExisting: false,
    reason: cleanupReason,
    ...(existingFailure
      ? {
          primaryFailurePhase: existingFailure.phase,
          primaryFailureReason: existingFailure.reason,
        }
      : {}),
  }
}
