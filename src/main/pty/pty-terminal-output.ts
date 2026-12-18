import { NATIVE_TERMINAL_LIMITS } from '../../shared/native-terminal'
import type { PtyExit, PtyProcess } from '../project-host/project-host'
import type {
  PtyPreparedTerminal,
  PtyTerminalHydrationInput,
  PtyTerminalInputPrefix,
} from './pty-contract'

const SESSION_BYTES = 128 * 1024
const TOTAL_BYTES = SESSION_BYTES * NATIVE_TERMINAL_LIMITS.states
const ACTIVE_BYTES = 1024 * 1024

/** Credits include the physically active native call, even after logical removal. */
export class PtyTerminalOutputBudget {
  private bytes = 0
  private active = 0
  private readonly pending = new Map<() => void, number>()
  get queuedBytes(): number {
    return this.bytes
  }
  hold(bytes: number): boolean {
    if (bytes > TOTAL_BYTES - this.bytes) return false
    this.bytes += bytes
    return true
  }
  schedule(bytes: number, send: () => void): void {
    // Updating a paused source's coalesced batch preserves its FIFO position.
    this.pending.set(send, bytes)
    this.dispatch()
  }
  cancel(bytes: number, send: () => void): void {
    this.pending.delete(send)
    this.bytes -= bytes
    this.dispatch()
  }
  release(bytes: number): void {
    this.active -= bytes
    this.bytes -= bytes
    this.dispatch()
  }
  private dispatch(): void {
    for (const [send, bytes] of this.pending) {
      if (bytes > ACTIVE_BYTES - this.active) break
      this.pending.delete(send)
      this.active += bytes
      send()
    }
  }
}

/** One source-owned ingress: active output plus one coalesced pending text batch.
 * Renderer replay/listeners never drive native parsing. Transport close must
 * preserve paused unread output before this owner settles its admitted tail. */
export class PtyTerminalOutput {
  private accepting = true
  private failed = false
  private disposing = false
  private paused = false
  private isHydrating = false
  private bytes = 0
  private text = ''
  private textBytes = 0
  private active?: Promise<void>
  private idle?: () => void
  private draining?: Promise<void>
  private disposed?: Promise<void>
  private ended?: Promise<void>
  private accepted = 0
  private parsedBytes = 0
  private repliedBytes = 0
  private readonly prefixes = new Set<{
    offset: number
    phase: 'parsed' | 'replies'
    settle(error?: Error): void
  }>()
  constructor(
    private readonly source: Pick<PtyProcess, 'pause' | 'resume'>,
    private readonly terminal: PtyPreparedTerminal,
    private readonly budget: PtyTerminalOutputBudget,
  ) {
    if (!source.pause || !source.resume)
      throw new Error('pty-native-flow-control-unavailable')
  }
  get queuedBytes(): number {
    return this.bytes
  }
  get hydrating(): boolean {
    return this.isHydrating
  }
  /** Feeds bounded persistent-SSH hydration under serialized ingress before live output. */
  hydrate(input: PtyTerminalHydrationInput): Promise<void> {
    if (!this.accepting || this.failed || this.disposing) {
      return Promise.reject(new Error('pty-native-output-closed'))
    }
    if (this.active || this.isHydrating || this.accepted > 0) {
      return Promise.reject(new Error('pty-native-hydration-order'))
    }
    if (!this.terminal.hydrate) return Promise.resolve()
    this.isHydrating = true
    const task = Promise.resolve().then(() =>
      this.disposing ? undefined : this.terminal.hydrate!(input),
    )
    this.active = task
      .catch((error: unknown) => this.fail(error))
      .finally(() => {
        this.isHydrating = false
        this.active = undefined
        this.start()
        if (!this.active && !this.text) this.resume()
        this.settleIdle()
      })
    return task
  }
  output(decoded: string): void {
    if (!this.accepting || this.failed || !decoded) return
    const bytes = Buffer.byteLength(decoded, 'utf8')
    if (bytes > SESSION_BYTES - this.bytes || !this.budget.hold(bytes)) {
      this.fail(new Error('pty-native-output-bound'))
      return
    }
    this.bytes += bytes
    this.accepted += bytes
    this.text += decoded
    this.textBytes += bytes
    if (!this.paused) {
      this.paused = true
      try {
        this.source.pause!()
      } catch (error) {
        this.fail(error)
        return
      }
    }
    this.start()
  }
  exited(exit: PtyExit): Promise<void> {
    this.accepting = false
    this.ended ??= (async () => {
      await this.drain()
      if (!this.disposing) {
        try {
          await this.terminal.exited(exit)
        } catch (error) {
          this.fail(error)
        }
      }
    })()
    return this.ended
  }
  dispose(): Promise<void> {
    if (this.disposed) return this.disposed
    this.disposing = true
    this.rejectPrefixes(new Error('pty-native-output-closed'))
    this.accepting = false
    this.clearPending()
    this.resume()
    this.disposed = (async () => {
      await this.drain()
      await this.terminal.dispose()
    })()
    return this.disposed
  }
  /** A finite source-admitted prefix; only an already-reserved input waits here. */
  capturePrefix(): PtyTerminalInputPrefix {
    const offset = this.accepted
    return {
      parsed: (signal) => this.waitPrefix(offset, 'parsed', signal),
      replies: (signal) => this.waitPrefix(offset, 'replies', signal),
    }
  }
  private waitPrefix(
    offset: number,
    phase: 'parsed' | 'replies',
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted || this.disposing || this.failed)
      return Promise.reject(new Error('pty-native-output-closed'))
    if ((phase === 'parsed' ? this.parsedBytes : this.repliedBytes) >= offset)
      return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const cancel = () => waiter.settle(new Error('cancelled'))
      const waiter = {
        offset,
        phase,
        settle: (error?: Error) => {
          if (!this.prefixes.delete(waiter)) return
          signal.removeEventListener('abort', cancel)
          if (error) reject(error)
          else resolve()
        },
      }
      this.prefixes.add(waiter)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
  parsed(bytes: number): void {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > this.accepted - this.parsedBytes
    )
      throw new Error('pty-native-progress-invalid')
    this.parsedBytes += bytes
    for (const prefix of this.prefixes)
      if (prefix.phase === 'parsed' && prefix.offset <= this.parsedBytes) prefix.settle()
  }
  repliesDispatched(bytes: number): void {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > this.parsedBytes - this.repliedBytes
    )
      throw new Error('pty-native-reply-progress-invalid')
    this.repliedBytes += bytes
    for (const prefix of this.prefixes)
      if (prefix.phase === 'replies' && prefix.offset <= this.repliedBytes)
        prefix.settle()
  }
  private rejectPrefixes(error: Error): void {
    for (const prefix of this.prefixes) prefix.settle(error)
  }
  private start(): void {
    if (this.active || !this.text || this.failed || this.disposing) return
    this.budget.schedule(this.textBytes, this.send)
  }
  private readonly send = (): void => {
    const text = this.text,
      bytes = this.textBytes
    this.text = ''
    this.textBytes = 0
    this.active = Promise.resolve()
      .then(() => (this.disposing ? undefined : this.terminal.output(text)))
      .catch((error: unknown) => this.fail(error))
      .finally(() => {
        this.bytes -= bytes
        this.budget.release(bytes)
        this.active = undefined
        this.start()
        if (!this.active && !this.text) this.resume()
        this.settleIdle()
      })
  }
  private settleIdle(): void {
    if (this.active || this.text) return
    const settled = this.idle
    this.idle = undefined
    this.draining = undefined
    settled?.()
  }
  private clearPending(): void {
    this.bytes -= this.textBytes
    this.budget.cancel(this.textBytes, this.send)
    this.text = ''
    this.textBytes = 0
    this.settleIdle()
  }
  private fail(error: unknown): void {
    if (this.failed || this.disposing) return
    this.failed = true
    this.rejectPrefixes(new Error('pty-native-output-failed'))
    this.accepting = false
    this.clearPending()
    try {
      this.terminal.failed(error)
    } catch {
      // A retired status observer cannot own source flow control.
    }
    this.resume()
  }
  private resume(): void {
    if (!this.paused) return
    this.paused = false
    try {
      this.source.resume!()
    } catch (error) {
      this.fail(error)
    }
  }
  private drain(): Promise<void> {
    if (!this.active && !this.text) return Promise.resolve()
    this.draining ??= new Promise<void>((resolve) => {
      this.idle = resolve
    })
    return this.draining
  }
}
