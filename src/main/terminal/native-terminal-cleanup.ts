import {
  NATIVE_TERMINAL_LIMITS as limits,
  NativeTerminalAdmissionError,
  type NativeTerminalCommand,
} from '../../shared/native-terminal'

export interface NativeTerminalProcessPort {
  request(
    command: NativeTerminalCommand,
    signal?: AbortSignal,
    eligible?: (signal: AbortSignal) => Promise<void>,
    physicalInput?: true,
  ): Promise<unknown>
  /** A new epoch may replace a launched utility only after its observed OS exit. */
  readonly epoch: string
  onLoss?(listener: (epoch: string) => void): void
  invalidate?(epoch: string): void
  readonly available: boolean
  dispose(): void
  idle?(): Promise<void>
  /** Observed exit of the owned utility for this exact native generation. */
  hasExited?(epoch: string): boolean
}

/** A held frame can outlive multiple utilities. Epoch rotation is itself evidence
 * of exit for a previously captured binding, without an unbounded exit history. */
export function generationEnded(
  process: NativeTerminalProcessPort,
  epoch: string,
): boolean {
  return process.epoch !== epoch || process.hasExited?.(epoch) === true
}

export function invalidateGeneration(
  process: NativeTerminalProcessPort,
  epoch: string,
): void {
  if (process.epoch !== epoch) return
  if (process.invalidate) process.invalidate(epoch)
  else process.dispose()
}
/** Ownership-affecting work is coalesced per state/lease, never forgotten on
 * proven-unsent pressure. The process reserves cleanup credit within 64/8;
 * remaining contenders yield with bounded admission time before host failure. */
export async function cleanupNativeTerminal(
  process: NativeTerminalProcessPort,
  command:
    | { kind: 'destroy'; state: string }
    | { kind: 'release'; state: string; lease: string },
  epoch: string,
  mayKeepHeldRecord: () => boolean,
): Promise<'complete' | 'held'> {
  const deadline = Date.now() + limits.requestMs
  let failure: unknown
  let terminationDeadline = deadline
  for (;;) {
    // An owned, epoch-qualified OS exit is physical evidence, not a C reply.
    if (generationEnded(process, epoch)) return 'complete'
    if (failure) {
      if (Date.now() >= terminationDeadline)
        throw new Error('native-cleanup-failed', { cause: failure })
      await new Promise<void>((resolve) => setTimeout(resolve, 16))
      continue
    }
    try {
      const value = await process.request(command)
      if (!value || typeof value !== 'object' || !('result' in value))
        throw new Error('native-cleanup-invalid')
      if (value.result === 0 || (command.kind === 'release' && value.result === 9))
        return 'complete'
      if (command.kind === 'destroy' && value.result === 6) {
        if (mayKeepHeldRecord()) return 'held'
        if (Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 16))
          continue
        }
      }
      throw new Error('native-cleanup-unconfirmed')
    } catch (error) {
      if (
        error instanceof NativeTerminalAdmissionError &&
        process.available &&
        Date.now() < deadline
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 16))
        continue
      }
      invalidateGeneration(process, epoch)
      if (process.hasExited) {
        failure = error
        terminationDeadline = Date.now() + limits.requestMs
        continue
      }
      throw new Error('native-cleanup-failed', { cause: error })
    }
  }
}
