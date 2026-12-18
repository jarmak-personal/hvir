/**
 * Private SSH collaborator implementing `PersistentTerminalPort` over isolated
 * remote `tmux >= 3.4` (ADR-097, ADR-098).
 *
 * `SshHost` delegates all tmux discovery, command composition, exact targeting,
 * capture, and attachment mechanics here while retaining host identity,
 * authentication, connection state, and transport-pool ownership.
 */

import { randomUUID } from 'node:crypto'
import type { ClientChannel } from 'ssh2'

import type { Disposer } from '../../shared/disposer'
import type { ExecResult } from '../../shared/fs-types'
import type { HostId } from '../../shared/host-path'
import {
  PERSISTENT_TERMINAL_CONTROL_TIMEOUT_MS,
  type PersistentTerminalAttachOptions,
  type PersistentTerminalAttachResult,
  type PersistentTerminalCreateResult,
  type PersistentTerminalCreateSpec,
  type PersistentTerminalLaunchOpQuery,
  type PersistentTerminalLaunchOpResult,
  type PersistentTerminalPort,
  type PersistentTerminalProbeResult,
  type PersistentTerminalQueryResult,
  type PersistentTerminalTarget,
  type PersistentTerminalTerminateResult,
} from './persistent-terminal-port'
import type { ExecStreamHandle } from './project-host'
import { abortError, withAbort } from './ssh-abort'
import {
  SshTmuxAttachmentChannel,
  type AttachHandshakeOutcome,
} from './ssh-tmux-attachment'
import { collectAtomicCaptureStream } from './ssh-tmux-capture-stream'
import {
  buildAttachChannelCommand,
  buildAtomicCaptureAndRefreshScript,
  buildCreateScript,
  buildProbeScript,
  buildQueryByLaunchOpScript,
  buildQueryExactScript,
  buildTerminateExactScript,
  normalizeDimensions,
  validateCreateSpec,
  validateLaunchOpQuery,
  validateTarget,
} from './ssh-tmux-commands'
import {
  isTmuxNoServerMessage,
  parseCreateOutput,
  parseProbeOutput,
  parseQueryByLaunchOpOutput,
  parseQueryExactOutput,
  parseTerminateOutput,
  type ParsedAtomicCapture,
  type ParsedProbeOutput,
} from './ssh-tmux-parsers'

const CONTROL_SMALL_MAX_BUFFER = 512 * 1024

export interface SshTmuxSessionsOwner {
  readonly hostId: HostId
  connectionGeneration(): number
  lifecycleSignal(): AbortSignal
  execControl(
    command: string,
    opts: {
      readonly signal?: AbortSignal
      readonly maxBuffer?: number
      readonly allowTruncatedOutput?: boolean
    },
  ): Promise<ExecResult>
  execControlStream(
    command: string,
    opts: { readonly signal?: AbortSignal },
  ): ExecStreamHandle
  openAttachChannel(
    command: string,
    opts: {
      readonly cols: number
      readonly rows: number
      readonly signal?: AbortSignal
    },
    onOpened: (channel: ClientChannel) => void,
  ): Promise<ClientChannel>
  onChannelTransportFailure(channel: ClientChannel, cb: () => void): Disposer
  allocatePid(): number
}

interface InflightProbe {
  readonly generation: number
  readonly abort: AbortController
  readonly waiters: Set<symbol>
  readonly promise: Promise<ParsedProbeOutput>
}

interface InflightCreate {
  readonly generation: number
  readonly terminalId: string
  readonly incarnation: string
  dispatched: boolean
  readonly dispatchListeners: Set<() => void>
  promise: Promise<PersistentTerminalCreateResult>
}

export class SshTmuxSessions implements PersistentTerminalPort {
  private cachedProbe?: {
    readonly generation: number
    readonly parsed: ParsedProbeOutput
  }
  private inflightProbe?: InflightProbe
  private readonly inflightCreates = new Map<string, InflightCreate>()
  private readonly activeAttachments = new Set<SshTmuxAttachmentChannel>()
  private generationAbort = new AbortController()

  constructor(private readonly owner: SshTmuxSessionsOwner) {}

  resetConnectionGeneration(): void {
    const previousAbort = this.generationAbort
    this.generationAbort = new AbortController()
    previousAbort.abort(new Error('SSH connection generation changed'))
    this.cachedProbe = undefined
    if (this.inflightProbe) {
      this.inflightProbe.abort.abort()
      this.inflightProbe = undefined
    }
    this.inflightCreates.clear()
    this.detachAllLocalAttachments()
  }

  dispose(): void {
    this.resetConnectionGeneration()
  }

  async probe(signal?: AbortSignal): Promise<PersistentTerminalProbeResult> {
    if (signal?.aborted) throw abortError()
    const opGen = this.owner.connectionGeneration()
    const genSignal = this.generationAbort.signal
    const parsed = await this.resolveProbe(opGen, genSignal, signal)
    if (!this.isGenerationCurrent(opGen, genSignal)) {
      return {
        available: false,
        code: 'transport-unavailable',
        message: 'SSH connection generation changed during tmux capability probe.',
      }
    }
    return parsed.result
  }

  async create(
    spec: PersistentTerminalCreateSpec,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalCreateResult> {
    const dims = validateCreateSpec(this.owner.hostId, spec)
    if (signal?.aborted) throw abortError()
    const opGen = this.owner.connectionGeneration()
    const genSignal = this.generationAbort.signal

    const opKey = `${spec.ownerLineage}:${spec.launchOperationId}`
    const existing = this.inflightCreates.get(opKey)
    if (existing && existing.generation === opGen) {
      if (
        existing.terminalId !== spec.terminalId ||
        existing.incarnation !== spec.incarnation
      ) {
        return {
          status: 'conflict',
          message:
            'A different persistent terminal create is already in progress for this launch operation.',
        }
      }
      let listener: (() => void) | undefined
      if (spec.onDispatched) {
        if (existing.dispatched) {
          spec.onDispatched()
        } else {
          listener = spec.onDispatched
          existing.dispatchListeners.add(listener)
        }
      }
      try {
        const result = await withAbort(existing.promise, signal)
        if (!this.isGenerationCurrent(opGen, genSignal)) {
          return {
            status: 'uncertain',
            message:
              'SSH connection generation changed before create confirmation completed.',
          }
        }
        return result
      } catch (reason) {
        if (isAbortError(reason) && signal?.aborted) {
          return {
            status: 'uncertain',
            message: 'Create request was cancelled while remote dispatch was in flight.',
          }
        }
        return {
          status: 'uncertain',
          message: errorMessage(reason, 'Remote create outcome is uncertain.'),
        }
      } finally {
        if (listener) existing.dispatchListeners.delete(listener)
      }
    }

    const dispatchListeners = new Set<() => void>()
    if (spec.onDispatched) dispatchListeners.add(spec.onDispatched)
    const entry: InflightCreate = {
      generation: opGen,
      terminalId: spec.terminalId,
      incarnation: spec.incarnation,
      dispatched: false,
      dispatchListeners,
      promise: Promise.resolve({ status: 'uncertain', message: '' }),
    }
    const run = this.executeCreate(spec, dims, opGen, genSignal, entry, signal)
    entry.promise = run
    this.inflightCreates.set(opKey, entry)
    try {
      return await run
    } finally {
      if (this.inflightCreates.get(opKey) === entry) {
        this.inflightCreates.delete(opKey)
      }
    }
  }

  private async executeCreate(
    spec: PersistentTerminalCreateSpec,
    dims: { readonly cols: number; readonly rows: number },
    opGen: number,
    genSignal: AbortSignal,
    entry: InflightCreate,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalCreateResult> {
    const probe = await this.resolveProbe(opGen, genSignal, signal)
    if (!this.isGenerationCurrent(opGen, genSignal)) {
      return {
        status: 'uncertain',
        message: 'SSH connection generation changed before create completed.',
      }
    }
    if (!probe.result.available || !probe.endpoint) {
      return {
        status: 'unavailable',
        code: probe.result.available ? 'transport-unavailable' : probe.result.code,
        message: probe.result.available
          ? 'Remote tmux endpoint is unavailable.'
          : probe.result.message,
        ...(!probe.result.available && probe.result.detectedVersion
          ? { detectedVersion: probe.result.detectedVersion }
          : {}),
      }
    }
    if (signal?.aborted) throw abortError()
    if (!this.isGenerationCurrent(opGen, genSignal)) {
      return {
        status: 'uncertain',
        message: 'SSH connection generation changed before create completed.',
      }
    }
    const script = buildCreateScript(probe.endpoint, spec, dims)
    entry.dispatched = true
    for (const notify of [...entry.dispatchListeners]) notify()
    entry.dispatchListeners.clear()
    return this.dispatchCreate(script, spec, opGen, genSignal, signal)
  }

  async queryByLaunchOp(
    query: PersistentTerminalLaunchOpQuery,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalLaunchOpResult> {
    validateLaunchOpQuery(this.owner.hostId, query)
    if (signal?.aborted) throw abortError()
    const opGen = this.owner.connectionGeneration()
    const genSignal = this.generationAbort.signal
    const probe = await this.resolveProbe(opGen, genSignal, signal)
    if (!this.isGenerationCurrent(opGen, genSignal)) {
      return {
        status: 'unreachable',
        message: 'SSH connection generation changed during launch-operation query.',
      }
    }
    if (!probe.result.available || !probe.endpoint) {
      return {
        status: 'unreachable',
        message: probe.result.available
          ? 'Remote tmux endpoint is unavailable.'
          : probe.result.message,
      }
    }
    try {
      const execResult = await this.runTimedControl(
        buildQueryByLaunchOpScript(probe.endpoint, query),
        genSignal,
        { signal, maxBuffer: CONTROL_SMALL_MAX_BUFFER },
      )
      if (!this.isGenerationCurrent(opGen, genSignal)) {
        return {
          status: 'unreachable',
          message: 'SSH connection generation changed during launch-operation query.',
        }
      }
      return parseQueryByLaunchOpOutput(execResult, query)
    } catch (reason) {
      if (signal?.aborted && isAbortError(reason)) throw reason
      return {
        status: 'unreachable',
        message: errorMessage(reason, 'Remote launch-operation query failed.'),
      }
    }
  }

  async queryExact(
    target: PersistentTerminalTarget,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalQueryResult> {
    validateTarget(this.owner.hostId, target)
    if (signal?.aborted) throw abortError()
    const opGen = this.owner.connectionGeneration()
    const genSignal = this.generationAbort.signal
    const probe = await this.resolveProbe(opGen, genSignal, signal)
    if (!this.isGenerationCurrent(opGen, genSignal)) {
      return {
        status: 'unreachable',
        message: 'SSH connection generation changed during exact session query.',
      }
    }
    if (!probe.result.available || !probe.endpoint) {
      return {
        status: 'unreachable',
        message: probe.result.available
          ? 'Remote tmux endpoint is unavailable.'
          : probe.result.message,
      }
    }
    try {
      const execResult = await this.runTimedControl(
        buildQueryExactScript(probe.endpoint, target),
        genSignal,
        { signal, maxBuffer: CONTROL_SMALL_MAX_BUFFER },
      )
      if (!this.isGenerationCurrent(opGen, genSignal)) {
        return {
          status: 'unreachable',
          message: 'SSH connection generation changed during exact session query.',
        }
      }
      return parseQueryExactOutput(execResult, target)
    } catch (reason) {
      if (signal?.aborted && isAbortError(reason)) throw reason
      return {
        status: 'unreachable',
        message: errorMessage(reason, 'Remote exact session query failed.'),
      }
    }
  }

  async attach(
    target: PersistentTerminalTarget,
    opts?: PersistentTerminalAttachOptions,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalAttachResult> {
    validateTarget(this.owner.hostId, target)
    const dims = normalizeDimensions(opts?.cols, opts?.rows)
    if (signal?.aborted) throw abortError()
    const attachGen = this.owner.connectionGeneration()
    const genSignal = this.generationAbort.signal

    const probe = await this.resolveProbe(attachGen, genSignal, signal)
    if (!this.isGenerationCurrent(attachGen, genSignal)) {
      return {
        status: 'unreachable',
        message: 'SSH connection changed during attachment.',
      }
    }
    if (!probe.result.available || !probe.endpoint) {
      return {
        status: 'unavailable',
        code: probe.result.available ? 'transport-unavailable' : probe.result.code,
        message: probe.result.available
          ? 'Remote tmux endpoint is unavailable.'
          : probe.result.message,
        ...(!probe.result.available && probe.result.detectedVersion
          ? { detectedVersion: probe.result.detectedVersion }
          : {}),
      }
    }
    if (signal?.aborted) throw abortError()

    const endpoint = probe.endpoint
    const attachmentId = randomUUID()
    const openSignal = signal ? AbortSignal.any([signal, genSignal]) : genSignal
    let wrapper: SshTmuxAttachmentChannel | undefined
    let openedChannel: ClientChannel
    try {
      openedChannel = await this.owner.openAttachChannel(
        buildAttachChannelCommand(endpoint, target),
        { cols: dims.cols, rows: dims.rows, signal: openSignal },
        (channel) => {
          const created = new SshTmuxAttachmentChannel(
            attachmentId,
            channel,
            this.owner.allocatePid(),
            {
              queryOnCleanClose: (qSignal) => this.queryExact(target, qSignal),
              onRelease: () => {
                this.activeAttachments.delete(created)
              },
            },
          )
          wrapper = created
          this.activeAttachments.add(created)
        },
      )
    } catch (reason) {
      wrapper?.abortBeforePromote()
      if (signal?.aborted && isAbortError(reason)) throw reason
      return {
        status: 'unreachable',
        message: errorMessage(reason, 'Could not open SSH terminal attachment channel.'),
      }
    }
    if (!wrapper) {
      openedChannel.close()
      return {
        status: 'unreachable',
        message: 'SSH attachment channel did not initialize.',
      }
    }
    wrapper.bindTransportFailure((cb) =>
      this.owner.onChannelTransportFailure(openedChannel, cb),
    )

    if (signal?.aborted || !this.isGenerationCurrent(attachGen, genSignal)) {
      wrapper.abortBeforePromote()
      if (signal?.aborted) throw abortError()
      return {
        status: 'unreachable',
        message: 'SSH connection changed during attachment.',
      }
    }

    let handshake: AttachHandshakeOutcome
    try {
      handshake = await this.awaitWithTimeoutAndAbort(
        wrapper.handshake,
        genSignal,
        signal,
      )
    } catch (reason) {
      wrapper.abortBeforePromote()
      if (signal?.aborted && isAbortError(reason)) throw reason
      return {
        status: 'unreachable',
        message: errorMessage(reason, 'SSH attachment handshake timed out.'),
      }
    }

    if (handshake.status === 'error') {
      wrapper.abortBeforePromote()
      if (handshake.code === 'absent') return { status: 'absent' }
      return {
        status: 'unreachable',
        message:
          handshake.code === 'namespace-unsafe'
            ? 'Remote persistent terminal namespace failed safety verification.'
            : `Remote attachment handshake failed (${handshake.code}).`,
      }
    }
    if (handshake.status === 'closed') {
      wrapper.abortBeforePromote()
      if (!this.isGenerationCurrent(attachGen, genSignal)) {
        return {
          status: 'unreachable',
          message: 'SSH connection changed during attachment.',
        }
      }
      return this.classifyClosedAttach(
        target,
        handshake.mismatch,
        handshake.output,
        handshake.transportLost,
        signal,
      )
    }

    // Channel opened and registered; run one atomic single-turn metadata + bounded
    // tail scrollback capture + refresh-client over streaming control capacity.
    const captureAbort = new AbortController()
    const stopEarlyClose = wrapper.onEarlyClose(() => captureAbort.abort())
    const combinedSignal = signal
      ? AbortSignal.any([signal, captureAbort.signal])
      : captureAbort.signal

    let parsedCapture: ParsedAtomicCapture
    try {
      parsedCapture = await this.runTimedAtomicCapture(
        buildAtomicCaptureAndRefreshScript(
          endpoint,
          target,
          handshake.clientPid,
          handshake.clientTty,
        ),
        genSignal,
        {
          signal: combinedSignal,
          preHydrationTruncated: wrapper.isPreHydrationTruncated,
        },
      )
    } catch (reason) {
      void stopEarlyClose()
      if (signal?.aborted) {
        wrapper.abortBeforePromote()
        throw abortError()
      }
      if (!this.isGenerationCurrent(attachGen, genSignal)) {
        wrapper.abortBeforePromote()
        return {
          status: 'unreachable',
          message: 'SSH connection changed during attachment.',
        }
      }
      if (wrapper.isClosed) {
        wrapper.abortBeforePromote()
        return this.classifyClosedAttach(
          target,
          wrapper.sawMismatchMarker,
          wrapper.bufferedDiagnosticOutput,
          wrapper.wasTransportLost,
          signal,
        )
      }
      wrapper.abortBeforePromote()
      return {
        status: 'unreachable',
        message: errorMessage(
          reason,
          'Atomic scrollback capture failed during attachment.',
        ),
      }
    }
    void stopEarlyClose()

    if (signal?.aborted || !this.isGenerationCurrent(attachGen, genSignal)) {
      wrapper.abortBeforePromote()
      if (signal?.aborted) throw abortError()
      return {
        status: 'unreachable',
        message: 'SSH connection changed during attachment.',
      }
    }
    if (wrapper.isClosed) {
      wrapper.abortBeforePromote()
      return this.classifyClosedAttach(
        target,
        wrapper.sawMismatchMarker,
        wrapper.bufferedDiagnosticOutput,
        wrapper.wasTransportLost,
        signal,
      )
    }

    if (parsedCapture.status === 'mismatch') {
      wrapper.abortBeforePromote()
      return {
        status: 'mismatch',
        message: 'Remote tmux server or session incarnation did not match.',
      }
    }
    if (parsedCapture.status === 'absent') {
      wrapper.abortBeforePromote()
      return { status: 'absent' }
    }
    if (parsedCapture.status === 'not-registered') {
      wrapper.abortBeforePromote()
      return {
        status: 'unreachable',
        message: 'Remote tmux attach client did not register within the bounded window.',
      }
    }
    if (parsedCapture.status === 'unavailable') {
      wrapper.abortBeforePromote()
      return { status: 'unreachable', message: parsedCapture.reason }
    }
    if (parsedCapture.metadata.paneDead) {
      wrapper.abortBeforePromote()
      return {
        status: 'exited',
        metadata: parsedCapture.metadata,
        exitCode: parsedCapture.metadata.exitCode,
        signal: parsedCapture.metadata.signal,
      }
    }

    const attachment = wrapper.promoteToAttachment(
      target,
      parsedCapture.metadata,
      parsedCapture.hydration,
    )
    return { status: 'attached', attachment }
  }

  async terminateExact(
    target: PersistentTerminalTarget,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalTerminateResult> {
    validateTarget(this.owner.hostId, target)
    if (signal?.aborted) throw abortError()
    const opGen = this.owner.connectionGeneration()
    const genSignal = this.generationAbort.signal
    const probe = await this.resolveProbe(opGen, genSignal, signal)
    if (!this.isGenerationCurrent(opGen, genSignal)) {
      return {
        status: 'uncertain',
        message: 'SSH connection generation changed before termination completed.',
      }
    }
    if (!probe.result.available || !probe.endpoint) {
      return {
        status: 'uncertain',
        message: probe.result.available
          ? 'Remote tmux endpoint is unavailable.'
          : probe.result.message,
      }
    }
    if (signal?.aborted) throw abortError()
    try {
      const execResult = await this.runTimedControl(
        buildTerminateExactScript(probe.endpoint, target),
        genSignal,
        { signal, maxBuffer: CONTROL_SMALL_MAX_BUFFER },
      )
      if (!this.isGenerationCurrent(opGen, genSignal)) {
        return {
          status: 'uncertain',
          message:
            'SSH connection generation changed before termination confirmation completed.',
        }
      }
      return parseTerminateOutput(execResult)
    } catch (reason) {
      // Once dispatched, cancellation or transport loss leaves termination uncertain.
      return {
        status: 'uncertain',
        message: errorMessage(reason, 'Remote termination outcome is uncertain.'),
      }
    }
  }

  private async dispatchCreate(
    script: string,
    spec: PersistentTerminalCreateSpec,
    opGen: number,
    genSignal: AbortSignal,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalCreateResult> {
    try {
      const execResult = await this.runTimedControl(script, genSignal, {
        signal,
        maxBuffer: CONTROL_SMALL_MAX_BUFFER,
      })
      if (!this.isGenerationCurrent(opGen, genSignal)) {
        return {
          status: 'uncertain',
          message:
            'SSH connection generation changed before create confirmation completed.',
        }
      }
      return parseCreateOutput(execResult, spec)
    } catch (reason) {
      // Never kill an unacknowledged session after dispatch; #1083 reconciles via launchOperationId.
      return {
        status: 'uncertain',
        message: errorMessage(reason, 'Remote create acknowledgement was lost.'),
      }
    }
  }

  private async classifyClosedAttach(
    target: PersistentTerminalTarget,
    mismatch: boolean,
    output: string,
    transportLost: boolean,
    signal?: AbortSignal,
  ): Promise<PersistentTerminalAttachResult> {
    if (transportLost) {
      return { status: 'unreachable', message: 'SSH transport closed during attachment.' }
    }
    if (isTmuxNoServerMessage(output)) {
      return { status: 'absent' }
    }
    if (mismatch) {
      const exact = await this.queryExact(target, signal)
      if (exact.status === 'absent') return { status: 'absent' }
      if (exact.status === 'exited') {
        return {
          status: 'exited',
          metadata: exact.metadata,
          exitCode: exact.exitCode,
          signal: exact.signal,
        }
      }
      return {
        status: 'mismatch',
        message: 'Remote tmux server or session incarnation did not match.',
      }
    }
    const exact = await this.queryExact(target, signal)
    if (exact.status === 'exited') {
      return {
        status: 'exited',
        metadata: exact.metadata,
        exitCode: exact.exitCode,
        signal: exact.signal,
      }
    }
    if (exact.status === 'absent') return { status: 'absent' }
    if (exact.status === 'mismatch') return { status: 'mismatch', message: exact.message }
    return {
      status: 'unreachable',
      message: 'SSH attachment closed before completing handshake.',
    }
  }

  private async resolveProbe(
    generation: number,
    genSignal: AbortSignal,
    signal?: AbortSignal,
  ): Promise<ParsedProbeOutput> {
    if (signal?.aborted) throw abortError()
    if (!this.isGenerationCurrent(generation, genSignal)) {
      return {
        result: {
          available: false,
          code: 'transport-unavailable',
          message: 'SSH connection generation changed before tmux probe completed.',
        },
      }
    }
    if (this.cachedProbe && this.cachedProbe.generation === generation) {
      return this.cachedProbe.parsed
    }
    let inflight = this.inflightProbe
    if (!inflight || inflight.generation !== generation) {
      const abort = new AbortController()
      const waiters = new Set<symbol>()
      const promise = this.runProbeForGeneration(generation, genSignal, abort.signal)
      inflight = { generation, abort, waiters, promise }
      this.inflightProbe = inflight
      void promise.finally(() => {
        if (this.inflightProbe === inflight) this.inflightProbe = undefined
      })
    }
    const token = Symbol()
    inflight.waiters.add(token)
    const onCallerAbort = (): void => {
      inflight.waiters.delete(token)
      if (inflight.waiters.size === 0) inflight.abort.abort()
    }
    signal?.addEventListener('abort', onCallerAbort, { once: true })
    try {
      return await withAbort(inflight.promise, signal)
    } finally {
      signal?.removeEventListener('abort', onCallerAbort)
      inflight.waiters.delete(token)
    }
  }

  private async runProbeForGeneration(
    generation: number,
    genSignal: AbortSignal,
    signal: AbortSignal,
  ): Promise<ParsedProbeOutput> {
    try {
      const execResult = await this.runTimedControl(buildProbeScript(), genSignal, {
        signal,
        maxBuffer: 64 * 1024,
      })
      if (!this.isGenerationCurrent(generation, genSignal)) {
        return {
          result: {
            available: false,
            code: 'transport-unavailable',
            message: 'SSH connection generation changed during tmux probe.',
          },
        }
      }
      const parsed = parseProbeOutput(execResult)
      const cacheable =
        parsed.result.available || parsed.result.code !== 'transport-unavailable'
      if (cacheable && this.isGenerationCurrent(generation, genSignal)) {
        this.cachedProbe = { generation, parsed }
      }
      return parsed
    } catch (reason) {
      return {
        result: {
          available: false,
          code: 'transport-unavailable',
          message: errorMessage(reason, 'Could not probe remote tmux capabilities.'),
        },
      }
    }
  }

  private isGenerationCurrent(generation: number, genSignal: AbortSignal): boolean {
    return (
      !genSignal.aborted &&
      !this.owner.lifecycleSignal().aborted &&
      this.owner.connectionGeneration() === generation
    )
  }

  private async runTimedControl(
    script: string,
    genSignal: AbortSignal,
    opts: {
      readonly signal?: AbortSignal
      readonly maxBuffer?: number
      readonly allowTruncatedOutput?: boolean
    },
  ): Promise<ExecResult> {
    const timeout = new AbortController()
    const timer = setTimeout(() => {
      timeout.abort(new Error('Remote tmux control command timed out'))
    }, PERSISTENT_TERMINAL_CONTROL_TIMEOUT_MS)
    const signals = [this.owner.lifecycleSignal(), genSignal, timeout.signal]
    if (opts.signal) signals.push(opts.signal)
    const combined = AbortSignal.any(signals)
    try {
      return await this.owner.execControl(script, {
        signal: combined,
        maxBuffer: opts.maxBuffer,
        allowTruncatedOutput: opts.allowTruncatedOutput,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  private async runTimedAtomicCapture(
    script: string,
    genSignal: AbortSignal,
    opts: {
      readonly signal?: AbortSignal
      readonly preHydrationTruncated: boolean
    },
  ): Promise<ParsedAtomicCapture> {
    const timeout = new AbortController()
    const timer = setTimeout(() => {
      timeout.abort(new Error('Remote tmux scrollback capture timed out'))
    }, PERSISTENT_TERMINAL_CONTROL_TIMEOUT_MS)
    const signals = [this.owner.lifecycleSignal(), genSignal, timeout.signal]
    if (opts.signal) signals.push(opts.signal)
    const combined = AbortSignal.any(signals)
    try {
      const stream = this.owner.execControlStream(script, { signal: combined })
      return await collectAtomicCaptureStream(stream, {
        signal: combined,
        preHydrationTruncated: opts.preHydrationTruncated,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  private awaitWithTimeoutAndAbort<T>(
    task: Promise<T>,
    genSignal: AbortSignal,
    signal?: AbortSignal,
  ): Promise<T> {
    const timeout = new AbortController()
    const timer = setTimeout(() => {
      timeout.abort(new Error('Remote tmux attach handshake timed out'))
    }, PERSISTENT_TERMINAL_CONTROL_TIMEOUT_MS)
    const signals = [this.owner.lifecycleSignal(), genSignal, timeout.signal]
    if (signal) signals.push(signal)
    const combined = AbortSignal.any(signals)
    return withAbort(task, combined).finally(() => clearTimeout(timer))
  }

  private detachAllLocalAttachments(): void {
    for (const attachment of [...this.activeAttachments]) {
      attachment.detach()
    }
    this.activeAttachments.clear()
  }
}

function isAbortError(reason: unknown): boolean {
  return (
    reason instanceof Error &&
    (reason.name === 'AbortError' || reason.message === 'The operation was aborted')
  )
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}
