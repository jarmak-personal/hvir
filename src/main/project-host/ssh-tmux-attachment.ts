/**
 * Single SSH `tmux attach-session` channel lifecycle (ADR-097, ADR-098).
 *
 * Owns pre-hydration handshake framing, bounded 128 KiB pre-hydration buffering,
 * live UTF-8 streaming with flow control, confirmed writes, and strict
 * separation between local/transport detachment and confirmed remote exit.
 */

import { StringDecoder } from 'node:string_decoder'
import type { ClientChannel } from 'ssh2'

import type { Disposer } from '../../shared/disposer'
import {
  PERSISTENT_TERMINAL_PRE_HYDRATION_MAX_BYTES,
  type PersistentTerminalAttachment,
  type PersistentTerminalDetachedEvent,
  type PersistentTerminalHydration,
  type PersistentTerminalQueryResult,
  type PersistentTerminalRemoteExitEvent,
  type PersistentTerminalSessionMetadata,
  type PersistentTerminalTarget,
} from './persistent-terminal-port'
import { writeConfirmedToSshChannel } from './ssh-pty-process'
import {
  ATTACH_ERR_PREFIX,
  ATTACH_MISMATCH_MARKER,
  ATTACH_START_PREFIX,
  assertPositiveInt,
  assertSafeClientTty,
} from './ssh-tmux-commands'

const MAX_HANDSHAKE_HEADER_BYTES = 4096
const MAX_DIAGNOSTIC_TAIL_BYTES = 1024

export type AttachHandshakeOutcome =
  | { readonly status: 'started'; readonly clientPid: number; readonly clientTty: string }
  | { readonly status: 'error'; readonly code: string }
  | {
      readonly status: 'closed'
      readonly mismatch: boolean
      readonly output: string
      readonly transportLost: boolean
    }

export interface TmuxAttachmentChannelCallbacks {
  readonly queryOnCleanClose: (
    signal: AbortSignal,
  ) => Promise<PersistentTerminalQueryResult>
  readonly onRelease: () => void
}

export class SshTmuxAttachmentChannel {
  private readonly dataListeners = new Set<(value: string) => void>()
  private readonly detachedListeners = new Set<
    (event: PersistentTerminalDetachedEvent) => void
  >()
  private readonly remoteExitListeners = new Set<
    (event: PersistentTerminalRemoteExitEvent) => void
  >()
  private readonly inputClosures = new Set<() => void>()
  private readonly earlyCloseListeners = new Set<() => void>()
  private readonly decoder = new StringDecoder('utf8')
  private readonly preHydrationChunks: Buffer[] = []
  private preHydrationBytes = 0
  private preHydrationTruncated = false
  private headerBuf: Buffer = Buffer.alloc(0)
  private diagnosticTail = ''
  private phase: 'awaiting-start' | 'buffering' | 'live' | 'closed' = 'awaiting-start'
  private promoted = false
  private localDetached = false
  private transportLost = false
  private inputClosed = false
  private channelClosed = false
  private decoderEnded = false
  private pausedByPreHydration = false
  private pausedByConsumer = false
  private exitCode: number | undefined
  private settledDetached: PersistentTerminalDetachedEvent | undefined
  private settledRemoteExit: PersistentTerminalRemoteExitEvent | undefined
  private stopTransportFailure: Disposer = () => undefined
  private postCloseAbort: AbortController | undefined
  private resolveHandshake!: (outcome: AttachHandshakeOutcome) => void
  private handshakeSettled = false
  readonly handshake: Promise<AttachHandshakeOutcome>

  constructor(
    readonly attachmentId: string,
    private readonly channel: ClientChannel,
    private readonly pid: number,
    private readonly callbacks: TmuxAttachmentChannelCallbacks,
  ) {
    this.handshake = new Promise<AttachHandshakeOutcome>((resolve) => {
      this.resolveHandshake = resolve
    })
    this.channel.on('data', this.onData)
    this.channel.on('end', this.onEnd)
    this.channel.on('exit', this.onExit)
    this.channel.on('error', this.onError)
    this.channel.on('close', this.onClose)
    if (this.channel.closed || this.channel.destroyed) {
      this.onClose()
    }
  }

  get isPreHydrationTruncated(): boolean {
    return this.preHydrationTruncated
  }

  get isClosed(): boolean {
    return this.channelClosed
  }

  get sawMismatchMarker(): boolean {
    return this.diagnosticTail.includes(ATTACH_MISMATCH_MARKER)
  }

  get bufferedDiagnosticOutput(): string {
    return this.diagnosticTail
  }

  get wasTransportLost(): boolean {
    return this.transportLost
  }

  bindTransportFailure(register: (callback: () => void) => Disposer): void {
    if (this.channelClosed) return
    const stop = register(() => {
      this.transportLost = true
      this.closeInput()
    })
    if (this.channelClosed) void stop()
    else this.stopTransportFailure = stop
  }

  onEarlyClose(callback: () => void): Disposer {
    if (this.channelClosed) {
      callback()
      return () => undefined
    }
    this.earlyCloseListeners.add(callback)
    return () => {
      this.earlyCloseListeners.delete(callback)
    }
  }

  /** Abort an unpromoted attachment cleanly without emitting public lifecycle events. */
  abortBeforePromote(): void {
    if (this.promoted) {
      this.detach()
      return
    }
    this.localDetached = true
    this.closeInput()
    this.preHydrationChunks.length = 0
    this.preHydrationBytes = 0
    this.settleHandshake({
      status: 'closed',
      mismatch: this.sawMismatchMarker,
      output: this.diagnosticTail,
      transportLost: this.transportLost,
    })
    this.detachChannelListeners()
    this.callbacks.onRelease()
    try {
      this.channel.close()
    } catch {
      // Channel already closed.
    }
  }

  promoteToAttachment(
    target: PersistentTerminalTarget,
    metadata: PersistentTerminalSessionMetadata,
    hydration: PersistentTerminalHydration,
  ): PersistentTerminalAttachment {
    if (this.promoted) {
      throw new Error('Persistent terminal attachment was already promoted')
    }
    this.promoted = true
    const isInputClosed = (): boolean => this.inputClosed || this.localDetached
    return {
      attachmentId: this.attachmentId,
      target,
      hydration,
      metadata,
      pty: {
        pid: this.pid,
        get inputClosed() {
          return isInputClosed()
        },
        onData: (cb) => this.subscribeData(cb),
        write: (data) => {
          if (isInputClosed()) {
            throw new Error('Persistent SSH attachment input already closed')
          }
          this.channel.write(typeof data === 'string' ? data : Buffer.from(data))
        },
        writeConfirmed: (data) =>
          writeConfirmedToSshChannel(
            this.channel,
            data,
            isInputClosed,
            (callback) => subscribe(this.inputClosures, callback),
            'Persistent SSH attachment',
          ),
        pause: () => {
          this.pausedByConsumer = true
          if (!this.channelClosed) this.channel.pause()
        },
        resume: () => {
          this.pausedByConsumer = false
          if (
            !this.channelClosed &&
            this.phase === 'live' &&
            !this.pausedByPreHydration
          ) {
            this.channel.resume()
          }
        },
        resize: (cols, rows) => {
          if (isInputClosed() || this.channelClosed) return
          if (
            !Number.isInteger(cols) ||
            cols < 1 ||
            !Number.isInteger(rows) ||
            rows < 1
          ) {
            return
          }
          this.channel.setWindow(rows, cols, 0, 0)
        },
      },
      detach: () => this.detach(),
      onDetached: (cb) => {
        if (this.settledDetached) {
          cb(this.settledDetached)
          return () => undefined
        }
        return subscribe(this.detachedListeners, cb)
      },
      onRemoteExit: (cb) => {
        if (this.settledRemoteExit) {
          cb(this.settledRemoteExit)
          return () => undefined
        }
        return subscribe(this.remoteExitListeners, cb)
      },
    }
  }

  detach(): void {
    if (this.localDetached) return
    this.localDetached = true
    this.closeInput()
    this.postCloseAbort?.abort()
    this.postCloseAbort = undefined
    this.dataListeners.clear()
    this.preHydrationChunks.length = 0
    this.preHydrationBytes = 0
    this.detachChannelListeners()
    this.callbacks.onRelease()
    try {
      if (!this.channelClosed) this.channel.close()
    } catch {
      // Best-effort close on already-ended channel.
    }
    if (this.promoted) {
      this.publishDetached('detached')
    }
  }

  private subscribeData(cb: (data: string) => void): Disposer {
    if (this.localDetached || this.settledDetached || this.settledRemoteExit) {
      return () => undefined
    }
    const stop = subscribe(this.dataListeners, cb)
    if (this.phase === 'buffering' || this.preHydrationChunks.length > 0) {
      if (this.phase === 'buffering') this.phase = 'live'
      const queued = this.preHydrationChunks.splice(0)
      this.preHydrationBytes = 0
      for (const chunk of queued) {
        this.emitDecoded(this.decoder.write(chunk))
      }
      if (this.channelClosed && !this.decoderEnded) {
        this.decoderEnded = true
        this.emitDecoded(this.decoder.end())
      }
      if (this.pausedByPreHydration) {
        this.pausedByPreHydration = false
        if (!this.pausedByConsumer && !this.channelClosed) {
          this.channel.resume()
        }
      }
    }
    return stop
  }

  private readonly onData = (chunk: Buffer): void => {
    if (this.localDetached || chunk.length === 0) return
    if (this.phase === 'awaiting-start') {
      this.consumeHandshakeBytes(chunk)
      return
    }
    if (this.phase === 'buffering') {
      this.bufferPreHydrationBytes(chunk)
      return
    }
    if (this.phase === 'live') {
      this.emitDecoded(this.decoder.write(chunk))
    }
  }

  private consumeHandshakeBytes(chunk: Buffer): void {
    this.headerBuf =
      this.headerBuf.length === 0 ? chunk : Buffer.concat([this.headerBuf, chunk])
    while (this.phase === 'awaiting-start') {
      const nl = this.headerBuf.indexOf(0x0a)
      if (nl < 0) {
        if (this.headerBuf.length > MAX_HANDSHAKE_HEADER_BYTES) {
          this.appendDiagnostic(this.headerBuf.toString('utf8'))
          this.headerBuf = Buffer.alloc(0)
          this.settleHandshake({
            status: 'error',
            code: 'handshake-overflow',
          })
          this.channel.close()
        }
        return
      }
      const line = this.headerBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '')
      const rest = this.headerBuf.subarray(nl + 1)
      this.headerBuf = rest
      if (line.startsWith(ATTACH_ERR_PREFIX)) {
        const code = line.slice(ATTACH_ERR_PREFIX.length).trim() || 'unknown'
        this.settleHandshake({ status: 'error', code })
        this.channel.close()
        return
      }
      if (line.startsWith(ATTACH_START_PREFIX)) {
        const payload = line.slice(ATTACH_START_PREFIX.length)
        const colon = payload.indexOf(':')
        const pidNum = colon > 0 ? Number(payload.slice(0, colon)) : NaN
        const tty = colon > 0 ? payload.slice(colon + 1) : ''
        try {
          assertPositiveInt(pidNum, 'clientPid')
          assertSafeClientTty(tty)
        } catch {
          this.settleHandshake({ status: 'error', code: 'invalid-handshake' })
          this.channel.close()
          return
        }
        this.phase = 'buffering'
        if (this.headerBuf.length > 0) {
          const initial = this.headerBuf
          this.headerBuf = Buffer.alloc(0)
          this.bufferPreHydrationBytes(initial)
        }
        this.settleHandshake({ status: 'started', clientPid: pidNum, clientTty: tty })
        return
      }
      this.appendDiagnostic(`${line}\n`)
    }
  }

  private bufferPreHydrationBytes(chunk: Buffer): void {
    if (!this.promoted) {
      this.appendDiagnostic(chunk.toString('utf8'))
    }
    this.preHydrationChunks.push(chunk)
    this.preHydrationBytes += chunk.length
    if (this.preHydrationBytes > PERSISTENT_TERMINAL_PRE_HYDRATION_MAX_BYTES) {
      this.preHydrationTruncated = true
      let excess = this.preHydrationBytes - PERSISTENT_TERMINAL_PRE_HYDRATION_MAX_BYTES
      while (excess > 0 && this.preHydrationChunks.length > 0) {
        const first = this.preHydrationChunks[0]!
        if (first.length <= excess) {
          this.preHydrationChunks.shift()
          this.preHydrationBytes -= first.length
          excess -= first.length
        } else {
          this.preHydrationChunks[0] = first.subarray(excess)
          this.preHydrationBytes -= excess
          excess = 0
        }
      }
      if (!this.pausedByPreHydration && !this.channelClosed) {
        this.pausedByPreHydration = true
        this.channel.pause()
      }
    }
  }

  private readonly onEnd = (): void => {
    if (this.decoderEnded) return
    this.decoderEnded = true
    if (this.phase === 'live' && !this.localDetached) {
      this.emitDecoded(this.decoder.end())
    }
  }

  private readonly onExit = (code: number | null): void => {
    this.exitCode ??= code ?? undefined
    this.closeInput()
  }

  private readonly onError = (): void => {
    this.transportLost = true
    this.closeInput()
  }

  private readonly onClose = (): void => {
    if (this.channelClosed) return
    this.channelClosed = true
    this.closeInput()
    if (this.headerBuf.length > 0) {
      this.appendDiagnostic(this.headerBuf.toString('utf8'))
      this.headerBuf = Buffer.alloc(0)
    }
    this.onEnd()
    this.phase = 'closed'
    this.detachChannelListeners()
    this.callbacks.onRelease()
    for (const cb of [...this.earlyCloseListeners]) cb()
    this.earlyCloseListeners.clear()
    this.settleHandshake({
      status: 'closed',
      mismatch: this.sawMismatchMarker,
      output: this.diagnosticTail,
      transportLost: this.transportLost,
    })
    if (!this.promoted || this.localDetached) return
    if (this.transportLost || this.exitCode !== 0) {
      this.publishDetached('transport-lost')
      return
    }
    // Clean exit (code 0) from `tmux attach-session`: confirm whether the remote
    // process exited (`pane_dead=1`) vs detached vs session ended.
    const abort = new AbortController()
    this.postCloseAbort = abort
    void this.callbacks
      .queryOnCleanClose(abort.signal)
      .then((query) => {
        if (this.localDetached || abort.signal.aborted) return
        if (query.status === 'exited') {
          this.publishRemoteExit(query.exitCode, query.signal)
        } else if (query.status === 'live') {
          this.publishDetached('remote-detached')
        } else if (query.status === 'absent') {
          this.publishDetached('session-ended')
        } else {
          this.publishDetached('transport-lost')
        }
      })
      .catch(() => {
        if (!this.localDetached && !abort.signal.aborted) {
          this.publishDetached('transport-lost')
        }
      })
      .finally(() => {
        if (this.postCloseAbort === abort) this.postCloseAbort = undefined
      })
  }

  private emitDecoded(value: string): void {
    if (!value || this.localDetached) return
    for (const cb of [...this.dataListeners]) cb(value)
  }

  private appendDiagnostic(text: string): void {
    if (!text) return
    const combined = this.diagnosticTail + text
    this.diagnosticTail =
      combined.length > MAX_DIAGNOSTIC_TAIL_BYTES
        ? combined.slice(-MAX_DIAGNOSTIC_TAIL_BYTES)
        : combined
  }

  private closeInput(): void {
    if (this.inputClosed) return
    this.inputClosed = true
    for (const cb of [...this.inputClosures]) cb()
  }

  private detachChannelListeners(): void {
    this.channel.removeListener('data', this.onData)
    this.channel.removeListener('end', this.onEnd)
    this.channel.removeListener('exit', this.onExit)
    this.channel.removeListener('error', this.onError)
    this.channel.removeListener('close', this.onClose)
    void this.stopTransportFailure()
    this.stopTransportFailure = () => undefined
  }

  private settleHandshake(outcome: AttachHandshakeOutcome): void {
    if (this.handshakeSettled) return
    this.handshakeSettled = true
    this.resolveHandshake(outcome)
  }

  private publishDetached(reason: PersistentTerminalDetachedEvent['reason']): void {
    if (this.settledDetached || this.settledRemoteExit) return
    this.settledDetached = { attachmentId: this.attachmentId, reason }
    this.dataListeners.clear()
    for (const cb of [...this.detachedListeners]) cb(this.settledDetached)
    this.detachedListeners.clear()
    this.remoteExitListeners.clear()
  }

  private publishRemoteExit(
    exitCode: number | undefined,
    signal: string | undefined,
  ): void {
    if (this.settledDetached || this.settledRemoteExit) return
    this.settledRemoteExit = { attachmentId: this.attachmentId, exitCode, signal }
    this.dataListeners.clear()
    for (const cb of [...this.remoteExitListeners]) cb(this.settledRemoteExit)
    this.detachedListeners.clear()
    this.remoteExitListeners.clear()
  }
}

function subscribe<T>(
  listeners: Set<(value: T) => void>,
  callback: (value: T) => void,
): Disposer {
  listeners.add(callback)
  return () => {
    listeners.delete(callback)
  }
}
