/**
 * Persistent SSH attachment lifetime and port-level helpers (ADR-097).
 *
 * Strictly separates local attachment disposal (`detach()`) from confirmed
 * remote process exit and explicit remote termination. Imports only leaf
 * contracts, never `PtySupervisor` or sibling PTY owners.
 */

import type {
  HarnessProviderCapabilities,
  PersistentTerminalDetachedReason,
} from '../../shared'
import type {
  PersistentTerminalAttachResult,
  PersistentTerminalAttachment,
  PersistentTerminalCreateSpec,
  PersistentTerminalDetachReason,
  PersistentTerminalPort,
  PersistentTerminalRemoteIdentity,
  PersistentTerminalTarget,
  ProjectHost,
} from '../project-host/project-host'
import {
  PtyWriteConfirmedRevokedError,
  type Disposer,
  type PtyExit,
  type PtyWriteData,
} from '../project-host/project-host'
import {
  PtyPersistentLossError,
  PtyPersistentUnavailableError,
  type HarnessSessionIdentityStatus,
  type PtyPersistentAttachOutcome,
  type PtyPersistentSpawnCallbacks,
} from './pty-contract'

export interface PersistentLifetimeHandlers {
  readonly onRemoteExit: (
    exit: PtyExit,
    rawSignal: string | undefined,
    launchOutput: string,
  ) => void
  readonly onDetached: (reason: PersistentTerminalDetachedReason) => void
  readonly onSessionEnded: () => void
  readonly afterClose: () => void
}

/**
 * Monotonic attachment lifetime for one persistent SSH attachment generation.
 *
 * `detach()` revokes local authority, releases child disposers, and closes
 * ONLY the SSH attachment channel while leaving the remote tmux session alive.
 */
export class PtyPersistentLifetime {
  readonly persistent = true as const
  private closed = false
  private hydrating = false
  private launchDiagnostic = ''
  private readonly disposers: Disposer[] = []

  constructor(
    private readonly attachment: PersistentTerminalAttachment,
    readonly target: PersistentTerminalTarget,
    readonly attachmentGeneration: number,
  ) {}

  get current(): boolean {
    return !this.closed
  }

  get inputClosed(): boolean {
    return this.closed || this.hydrating || this.attachment.pty.inputClosed === true
  }

  setHydrating(hydrating: boolean): void {
    this.hydrating = hydrating
  }

  own(dispose: Disposer): void {
    if (!this.current) void dispose()
    else this.disposers.push(dispose)
  }

  recordLaunchOutput(data: string): void {
    if (this.launchDiagnostic.length < 4_096) {
      this.launchDiagnostic = `${this.launchDiagnostic}${data}`.slice(0, 4_096)
    }
  }

  start(handlers: PersistentLifetimeHandlers): void {
    this.own(
      this.attachment.onRemoteExit((event) => {
        if (!this.current) return
        this.closed = true
        const exit: PtyExit = {
          exitCode: event.exitCode ?? 1,
          signal: parseSignalCode(event.signal),
        }
        try {
          handlers.onRemoteExit(exit, event.signal, this.launchDiagnostic)
        } finally {
          this.releaseChildren()
          handlers.afterClose()
        }
      }),
    )
    this.own(
      this.attachment.onDetached((event) => {
        if (!this.current) return
        this.closed = true
        try {
          if (event.reason === 'session-ended') {
            handlers.onSessionEnded()
          } else {
            handlers.onDetached(normalizeDetachReason(event.reason))
          }
        } finally {
          this.releaseChildren()
          handlers.afterClose()
        }
      }),
    )
  }

  write(data: PtyWriteData): void {
    if (!this.current || this.hydrating)
      throw new Error('Persistent SSH terminal attachment is not ready for input')
    this.attachment.pty.write(data)
  }

  writeConfirmed(data: PtyWriteData): Promise<void> {
    if (!this.current || this.hydrating) {
      return Promise.reject(
        new PtyWriteConfirmedRevokedError(
          'Persistent SSH terminal attachment is not ready for input',
        ),
      )
    }
    return this.attachment.pty.writeConfirmed(data)
  }

  resize(cols: number, rows: number): void {
    if (!this.current || this.hydrating) return
    this.attachment.pty.resize(cols, rows)
  }

  /** Detaches ONLY this local attachment channel; remote tmux session survives. */
  detach(): void {
    if (this.closed) return
    this.closed = true
    this.releaseChildren()
    this.attachment.detach()
  }

  /** Compatibility alias: local lifetime disposal always detaches persistent SSH. */
  terminate(): undefined {
    this.detach()
    return undefined
  }

  kill(): void {
    this.detach()
  }

  private releaseChildren(): void {
    for (const dispose of this.disposers.splice(0).reverse()) void dispose()
  }
}

export async function startPersistentPtyLifetime(input: {
  readonly lifetime: PtyPersistentLifetime
  readonly target: PersistentTerminalTarget
  readonly attachment: PersistentTerminalAttachment
  readonly info: () => import('./pty-contract').ManagedPty
  readonly terminal?: {
    hydrate(input: import('./pty-contract').PtyTerminalHydrationInput): Promise<void>
    dispose(): Promise<void>
  }
  readonly stream: { publishDetached(reason: PersistentTerminalDetachedReason): void }
  readonly handleExit: (exit: PtyExit, launchOutput: string) => void
  readonly publishPersistentLifecycle: (
    event: import('./pty-contract').PtyPersistentLifecycleNotification,
  ) => void
  readonly afterClose: () => void
  readonly isCurrent: () => boolean
}): Promise<void> {
  const { lifetime, target, attachment, terminal, stream } = input
  lifetime.start({
    onRemoteExit: (exit, rawSignal, launchOutput) => {
      input.handleExit(exit, launchOutput)
      input.publishPersistentLifecycle({
        kind: 'confirmed-exited',
        info: input.info(),
        target,
        exitCode: exit.exitCode,
        signal: rawSignal,
      })
    },
    onDetached: (reason) => {
      void terminal?.dispose().catch(() => undefined)
      stream.publishDetached(reason)
      input.publishPersistentLifecycle({
        kind: 'detached',
        info: input.info(),
        target,
        reason,
      })
    },
    onSessionEnded: () => {
      void terminal?.dispose().catch(() => undefined)
      input.publishPersistentLifecycle({
        kind: 'confirmed-absent',
        info: input.info(),
        target,
      })
    },
    afterClose: input.afterClose,
  })
  if (!terminal) return
  lifetime.setHydrating(true)
  try {
    await terminal.hydrate({
      scrollback: attachment.hydration.available ? attachment.hydration.scrollback : '',
      title: attachment.metadata.title,
      historyTruncated: attachment.hydration.historyTruncated,
    })
    if (!input.isCurrent()) {
      throw new Error('Persistent SSH attachment ended during hydration')
    }
  } finally {
    lifetime.setHydrating(false)
  }
}

export function targetFromRemoteIdentity(
  identity: PersistentTerminalRemoteIdentity,
): PersistentTerminalTarget {
  return {
    hostId: identity.hostId,
    ownerLineage: identity.ownerLineage,
    terminalId: identity.terminalId,
    incarnation: identity.incarnation,
    serverPid: identity.serverPid,
    serverStartTime: identity.serverStartTime,
    sessionId: identity.sessionId,
    paneId: identity.paneId,
  }
}

export interface PersistentAttachLease {
  readonly attachmentGeneration: number
  readonly signal: AbortSignal
  isCurrent(): boolean
  release(): void
}

export async function createAndAttachPersistentSession(input: {
  readonly port: PersistentTerminalPort
  readonly spec: PersistentTerminalCreateSpec
  readonly callbacks: PtyPersistentSpawnCallbacks
  readonly signal: AbortSignal
  readonly attachLease: PersistentAttachLease
  readonly beforeDispatch?: () => void | Promise<void>
  readonly onDispatch?: () => void
  readonly cols?: number
  readonly rows?: number
}): Promise<{
  readonly target: PersistentTerminalTarget
  readonly attachment: PersistentTerminalAttachment
  readonly attachmentGeneration: number
}> {
  const {
    port,
    spec,
    callbacks,
    signal,
    attachLease,
    beforeDispatch,
    onDispatch,
    cols,
    rows,
  } = input
  // Durable reservation MUST succeed on disk before irreversible remote dispatch.
  await callbacks.reserveBeforeDispatch()
  let dispatched = false
  const markDispatched = (): void => {
    if (dispatched) return
    dispatched = true
    onDispatch?.()
  }
  try {
    if (signal.aborted) {
      throw new Error(`PTY session '${spec.terminalId}' was cancelled before it started`)
    }
    if (beforeDispatch) await beforeDispatch()
    if (signal.aborted) {
      throw new Error(`PTY session '${spec.terminalId}' was cancelled before it started`)
    }
    const created = await port.create(
      {
        ...spec,
        onDispatched: () => {
          spec.onDispatched?.()
          markDispatched()
        },
      },
      signal,
    )
    if (created.status === 'unavailable') {
      throw new PtyPersistentUnavailableError(
        created.code,
        created.message,
        created.code === 'transport-unavailable',
        created.detectedVersion,
      )
    }
    if (created.status === 'conflict') {
      throw new PtyPersistentUnavailableError('launch-uncertain', created.message, true)
    }
    markDispatched()
    if (created.status === 'uncertain') {
      throw new PtyPersistentUnavailableError('launch-uncertain', created.message, true)
    }

    const target = targetFromRemoteIdentity(created.identity)
    let terminationPending = false
    try {
      const confirmed = await callbacks.confirmCreated(created.identity)
      terminationPending = confirmed.terminationPending
    } catch {
      // Durable 'launching' record remains on disk for exact @hvir_launch_op reconciliation.
    }
    if (terminationPending) {
      void port.terminateExact(target).catch(() => undefined)
      throw new PtyPersistentUnavailableError(
        'termination-pending',
        'Terminal termination was requested while the SSH session was starting.',
        false,
      )
    }
    if (signal.aborted) {
      // Renderer cancellation after remote creation MUST NOT kill the remote tmux session.
      throw new Error(`PTY session '${spec.terminalId}' was cancelled before it attached`)
    }
    if (!attachLease.isCurrent()) {
      throw new PtyPersistentUnavailableError(
        'transport-unavailable',
        'Persistent SSH attachment was superseded before completing.',
        true,
      )
    }

    const attached = await port.attach(target, { cols, rows }, attachLease.signal)
    if (attached.status === 'attached') {
      if (!attachLease.isCurrent()) {
        attached.attachment.detach()
        throw new PtyPersistentUnavailableError(
          'transport-unavailable',
          'Persistent SSH attachment was superseded before completing.',
          true,
        )
      }
      return {
        target,
        attachment: attached.attachment,
        attachmentGeneration: attachLease.attachmentGeneration,
      }
    }
    if (attached.status === 'exited') {
      await callbacks
        .confirmLostDuringAttach?.({
          status: 'confirmed-exited',
          exitCode: attached.exitCode,
          signal: attached.signal,
        })
        .catch(() => undefined)
      throw new PtyPersistentLossError(
        'confirmed-exited',
        'Remote SSH process exited before attachment completed.',
        attached.exitCode,
        attached.signal,
      )
    }
    if (attached.status === 'absent') {
      await callbacks
        .confirmLostDuringAttach?.({ status: 'confirmed-absent' })
        .catch(() => undefined)
      throw new PtyPersistentLossError(
        'confirmed-absent',
        'Remote SSH session ended before attachment completed.',
      )
    }
    if (attached.status === 'mismatch') {
      throw new PtyPersistentUnavailableError(
        'incarnation-mismatch',
        attached.message,
        false,
      )
    }
    if (attached.status === 'unavailable') {
      throw new PtyPersistentUnavailableError(
        attached.code,
        attached.message,
        attached.code === 'transport-unavailable',
        attached.detectedVersion,
      )
    }
    throw new PtyPersistentUnavailableError(
      'transport-unavailable',
      attached.message,
      true,
    )
  } catch (error) {
    if (!dispatched) {
      await callbacks.cancelBeforeCreate?.().catch(() => undefined)
    }
    throw error
  }
}

export interface PersistentAttachRunResult {
  readonly status: 'attached'
  readonly attachment: PersistentTerminalAttachment
  readonly attachmentGeneration: number
  readonly prepared?: import('./pty-contract').PtyPreparedTerminal
}

interface ActivePersistentAttach {
  readonly generation: number
  readonly controller: AbortController
}

export class PersistentAttachTracker {
  private readonly active = new Map<string, ActivePersistentAttach>()
  private nextGeneration = 0

  get activeCount(): number {
    return this.active.size
  }

  begin(sessionId: string, parentSignal?: AbortSignal): PersistentAttachLease {
    const generation = ++this.nextGeneration
    this.active.get(sessionId)?.controller.abort()
    const controller = new AbortController()
    const cancel = () => controller.abort()
    parentSignal?.addEventListener('abort', cancel, { once: true })
    if (parentSignal?.aborted) controller.abort()
    const record: ActivePersistentAttach = { generation, controller }
    this.active.set(sessionId, record)
    let released = false
    return {
      attachmentGeneration: generation,
      signal: controller.signal,
      isCurrent: () =>
        !released && !controller.signal.aborted && this.active.get(sessionId) === record,
      release: () => {
        if (released) return
        released = true
        parentSignal?.removeEventListener('abort', cancel)
        if (this.active.get(sessionId) === record) {
          this.active.delete(sessionId)
        }
      },
    }
  }

  abortAll(): void {
    for (const entry of this.active.values()) entry.controller.abort()
    this.active.clear()
  }

  async attachWithLease(
    port: PersistentTerminalPort,
    req: import('./pty-contract').PtyPersistentAttachRequest,
    instanceId: string,
    lease: PersistentAttachLease,
  ): Promise<
    | PersistentAttachRunResult
    | Exclude<PtyPersistentAttachOutcome, { status: 'attached' }>
  > {
    const sessionId = req.target.terminalId
    let prepared: import('./pty-contract').PtyPreparedTerminal | undefined
    let columns = req.cols
    let rows = req.rows
    try {
      if (req.prepareTerminal) {
        prepared = await req.prepareTerminal(
          {
            sessionId,
            instanceId,
            ownerId: req.ownerId,
            ownerGeneration: req.ownerGeneration ?? 0,
            workspaceRoot: req.workspaceRoot,
          },
          lease.signal,
        )
        columns = prepared.columns
        rows = prepared.rows
      }
      const result = await port.attach(req.target, { cols: columns, rows }, lease.signal)
      if (result.status !== 'attached') {
        await prepared?.dispose().catch(() => undefined)
        return mapPersistentAttachNonAttached(result)
      }
      if (!lease.isCurrent()) {
        result.attachment.detach()
        await prepared?.dispose().catch(() => undefined)
        return {
          status: 'unavailable',
          reason: 'transport-unavailable',
          message: 'Persistent SSH attachment was superseded before completing.',
          retryable: true,
        }
      }
      return {
        status: 'attached',
        attachment: result.attachment,
        attachmentGeneration: lease.attachmentGeneration,
        prepared,
      }
    } catch (error) {
      await prepared?.dispose().catch(() => undefined)
      throw error
    }
  }
}

export function missingPersistentPortError(): PtyPersistentUnavailableError {
  return new PtyPersistentUnavailableError(
    'transport-unavailable',
    'Host does not expose persistent SSH terminals.',
    false,
  )
}

export function supersededPersistentAttachError(): PtyPersistentUnavailableError {
  return new PtyPersistentUnavailableError(
    'transport-unavailable',
    'Persistent SSH attachment was superseded before completing.',
    true,
  )
}

export function supersededPersistentAttachOutcome(): Exclude<
  PtyPersistentAttachOutcome,
  { status: 'attached' }
> {
  return {
    status: 'unavailable',
    reason: 'transport-unavailable',
    message: 'Persistent SSH attachment was superseded before completing.',
    retryable: true,
  }
}

export function missingPersistentPortOutcome(): Exclude<
  PtyPersistentAttachOutcome,
  { status: 'attached' }
> {
  return {
    status: 'unavailable',
    reason: 'transport-unavailable',
    message: 'Host does not expose persistent SSH terminals.',
    retryable: false,
  }
}

export function connectionGenerationForHost(host: ProjectHost): string | undefined {
  return host.streamLocal?.generation
}

export function mapPersistentAttachNonAttached(
  result: Exclude<PersistentTerminalAttachResult, { status: 'attached' }>,
): Exclude<PtyPersistentAttachOutcome, { status: 'attached' }> {
  if (result.status === 'exited') {
    return { status: 'exited', exitCode: result.exitCode, signal: result.signal }
  }
  if (result.status === 'absent') {
    return { status: 'absent' }
  }
  if (result.status === 'mismatch') {
    return {
      status: 'unavailable',
      reason: 'incarnation-mismatch',
      message: result.message,
      retryable: false,
    }
  }
  if (result.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: result.code,
      message: result.message,
      retryable: result.code === 'transport-unavailable',
      detectedVersion: result.detectedVersion,
    }
  }
  return {
    status: 'unavailable',
    reason: 'transport-unavailable',
    message: result.message,
    retryable: true,
  }
}

export function parseSignalCode(signal: string | undefined): number | undefined {
  if (!signal) return undefined
  const parsed = Number.parseInt(signal, 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

export function ptyLifetimeBucket(
  elapsedMs: number,
): 'under-30s' | 'under-5m' | '5m-or-more' {
  if (elapsedMs < 30_000) return 'under-30s'
  if (elapsedMs < 5 * 60_000) return 'under-5m'
  return '5m-or-more'
}

export function isClassifiedEarlyPtyExit(
  exit: PtyExit,
  output: string,
  elapsedMs: number,
): boolean {
  if (elapsedMs > 30_000) return false
  return (
    exit.exitCode === 126 ||
    exit.exitCode === 127 ||
    /unknown option|unrecognized option|unsupported option|unsupported version|requires (?:a )?newer version/i.test(
      output,
    )
  )
}

export function resolvePtyIdentityStatus(
  sessionIdentity: HarnessProviderCapabilities['sessionIdentity'],
  harnessSessionId: string | undefined,
  discoveryReady: boolean,
): HarnessSessionIdentityStatus {
  if (sessionIdentity === 'none') return 'none'
  if (harnessSessionId) return 'identified'
  return discoveryReady ? 'discovering' : 'unavailable'
}

function normalizeDetachReason(
  reason: Exclude<PersistentTerminalDetachReason, 'session-ended'>,
): PersistentTerminalDetachedReason {
  return reason
}
