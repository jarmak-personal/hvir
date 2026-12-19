import { describe, expect, it, vi } from 'vitest'
import { NATIVE_TERMINAL_LIMITS } from '../src/shared/native-terminal'
import {
  PtyTerminalOutput,
  PtyTerminalOutputBudget,
} from '../src/main/pty/pty-terminal-output'
import type { PtyPreparedTerminal } from '../src/main/pty/pty-contract'

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((accept, refuse) => {
    resolve = accept
    reject = refuse
  })
  return { promise, resolve, reject }
}
function fixture(budget = new PtyTerminalOutputBudget()) {
  const source = { pause: vi.fn<() => void>(), resume: vi.fn<() => void>() }
  const terminal = {
    columns: 80,
    rows: 24,
    connect: vi.fn<PtyPreparedTerminal['connect']>(),
    output: vi.fn<PtyPreparedTerminal['output']>().mockResolvedValue(),
    exited: vi.fn<PtyPreparedTerminal['exited']>().mockResolvedValue(),
    failed: vi.fn<PtyPreparedTerminal['failed']>(),
    dispose: vi.fn<PtyPreparedTerminal['dispose']>().mockResolvedValue(),
  }
  return {
    source,
    terminal,
    budget,
    stream: new PtyTerminalOutput(source, terminal, budget),
  }
}
async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

describe('supervisor-owned native PTY output ingress', () => {
  it('separates parsed and reply-dispatched progress without freeing physical tail credit', async () => {
    const f = fixture(),
      physical = deferred()
    f.terminal.output.mockReturnValueOnce(physical.promise)
    f.stream.output('tail')
    await flush()
    const prefix = f.stream.capturePrefix()
    const replyDone = vi.fn()
    const replying = prefix.replies(new AbortController().signal).then(replyDone)
    f.stream.parsed(4)
    await prefix.parsed(new AbortController().signal)
    expect(replyDone).not.toHaveBeenCalled()
    f.stream.repliesDispatched(4)
    await replying
    expect(f.budget.queuedBytes).toBe(4)
    const exited = f.stream.exited({ exitCode: 0, signal: undefined })
    expect(f.terminal.exited).not.toHaveBeenCalled()
    physical.resolve()
    await exited
    expect(f.terminal.exited).toHaveBeenCalledOnce()
    expect(f.budget.queuedBytes).toBe(0)
    await f.stream.dispose()
  })
  it('waits for a captured finite parsed prefix, including admitted coalesced output', async () => {
    const f = fixture(),
      first = deferred(),
      second = deferred()
    f.terminal.output
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    f.stream.output('é')
    await flush()
    f.stream.output('🙂')
    const captured = f.stream.capturePrefix()
    const complete = vi.fn()
    const waiting = captured.parsed(new AbortController().signal).then(complete)
    f.stream.parsed(2)
    first.resolve()
    await flush()
    expect(complete).not.toHaveBeenCalled()
    f.stream.output('future')
    f.stream.parsed(4)
    await waiting
    expect(complete).toHaveBeenCalledOnce()
    expect(f.stream.queuedBytes).toBeGreaterThan(0)
    second.resolve()
    await f.stream.dispose()
  })
  it('revokes prefix subscribers on cancellation and disposal without releasing active output', async () => {
    const f = fixture(),
      active = deferred(),
      abort = new AbortController()
    f.terminal.output.mockReturnValueOnce(active.promise)
    f.stream.output('tail')
    await flush()
    const cancelled = f.stream.capturePrefix().parsed(abort.signal)
    const cancelledResult = expect(cancelled).rejects.toThrow('cancelled')
    abort.abort()
    await cancelledResult
    const closing = f.stream.capturePrefix().parsed(new AbortController().signal)
    const closed = expect(closing).rejects.toThrow('pty-native-output-closed')
    const disposed = f.stream.dispose()
    await closed
    expect(f.budget.queuedBytes).toBe(4)
    active.resolve()
    await disposed
    expect(f.budget.queuedBytes).toBe(0)
  })
  it('pauses physical delivery and serializes decoded text with active byte credit', async () => {
    const f = fixture(),
      first = deferred(),
      second = deferred()
    f.terminal.output
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    f.stream.output('a')
    expect(f.source.pause).toHaveBeenCalledOnce()
    await flush()
    f.stream.output('é')
    f.stream.output('🙂')
    expect(f.terminal.output.mock.calls).toEqual([['a']])
    expect(f.stream.queuedBytes).toBe(7)
    expect(f.budget.queuedBytes).toBe(7)
    first.resolve()
    await flush()
    expect(f.terminal.output.mock.calls).toEqual([['a'], ['é🙂']])
    expect(f.stream.queuedBytes).toBe(6)
    expect(f.source.resume).not.toHaveBeenCalled()
    second.resolve()
    await flush()
    expect(f.source.resume).toHaveBeenCalledOnce()
    expect(f.budget.queuedBytes).toBe(0)
    await f.stream.dispose()
  })
  it('marks native output unavailable on overrun without replaying or freeing active credit', async () => {
    const f = fixture(),
      active = deferred()
    f.terminal.output.mockReturnValueOnce(active.promise)
    f.stream.output('a'.repeat(65536))
    await flush()
    f.stream.output('b'.repeat(65536))
    expect(f.stream.queuedBytes).toBe(131072)
    f.stream.output('overflow')
    expect(f.terminal.failed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'pty-native-output-bound' }),
    )
    expect(f.source.resume).toHaveBeenCalledOnce()
    expect(f.budget.queuedBytes).toBe(65536)
    f.stream.output('ignored')
    active.resolve()
    await flush()
    expect(f.terminal.output).toHaveBeenCalledOnce()
    expect(f.budget.queuedBytes).toBe(0)
    await f.stream.dispose()
  })
  it('retains aggregate credit until physical calls settle even after disposal', async () => {
    const budget = new PtyTerminalOutputBudget()
    const owners = Array.from({ length: 8 }, () => ({
      f: fixture(budget),
      active: deferred(),
    }))
    for (const { f, active } of owners) {
      f.terminal.output.mockReturnValueOnce(active.promise)
      f.stream.output('x'.repeat(131072))
    }
    await flush()
    expect(budget.queuedBytes).toBe(1048576)
    const waiting = fixture(budget)
    waiting.stream.output('x')
    expect(waiting.source.pause).toHaveBeenCalledOnce()
    expect(waiting.terminal.failed).not.toHaveBeenCalled()
    expect(waiting.terminal.output).not.toHaveBeenCalled()
    const exiting = waiting.stream.exited({ exitCode: 0, signal: undefined })
    await Promise.all([waiting.stream.dispose(), exiting])
    expect(waiting.terminal.exited).not.toHaveBeenCalled()
    expect(waiting.source.resume).toHaveBeenCalledOnce()
    const disposing = owners[0]!.f.stream.dispose()
    expect(budget.queuedBytes).toBe(1048576)
    expect(owners[0]!.f.terminal.dispose).not.toHaveBeenCalled()
    for (const { active } of owners) active.resolve()
    await disposing
    await flush()
    expect(budget.queuedBytes).toBe(0)
    expect(waiting.terminal.output).not.toHaveBeenCalled()
    const replacement = fixture(budget)
    replacement.stream.output('new')
    await flush()
    expect(replacement.terminal.output).toHaveBeenCalledExactlyOnceWith('new')
    await Promise.all([
      ...owners.map(({ f }) => f.stream.dispose()),

      replacement.stream.dispose(),
    ])
  })
  it('bounds paused and active text together across retiring and new sources', async () => {
    const budget = new PtyTerminalOutputBudget()
    const streams = Array.from({ length: NATIVE_TERMINAL_LIMITS.states }, () =>
      fixture(budget),
    )
    const chunk = 'x'.repeat(128 * 1024)
    for (const f of streams) f.stream.output(chunk)
    expect(budget.queuedBytes).toBe(streams.length * chunk.length)
    const excess = fixture(budget)
    excess.stream.output('x')
    expect(excess.terminal.failed).toHaveBeenCalledOnce()
    await Promise.all([...streams, excess].map((f) => f.stream.dispose()))
    expect(budget.queuedBytes).toBe(0)
  })
  it('drains simultaneous paused transports in order before publishing exit', async () => {
    const budget = new PtyTerminalOutputBudget()
    const blocked = deferred()
    const streams = Array.from({ length: NATIVE_TERMINAL_LIMITS.states }, () =>
      fixture(budget),
    )
    const chunk = 'é'.repeat(32768)
    for (const f of streams) {
      f.terminal.output.mockReturnValueOnce(blocked.promise)
      f.stream.output(chunk)
    }
    await flush()
    expect(streams.filter((f) => f.terminal.output.mock.calls.length)).toHaveLength(16)
    const waiting = streams.at(-1)!
    waiting.stream.output('tail')
    const ended = waiting.stream.exited({ exitCode: 0, signal: undefined })
    expect(waiting.terminal.exited).not.toHaveBeenCalled()
    for (const f of streams) {
      expect(f.terminal.failed).not.toHaveBeenCalled()
      expect(f.source.resume).not.toHaveBeenCalled()
    }
    blocked.resolve()
    await ended
    for (const f of streams) {
      expect(f.terminal.output).toHaveBeenCalledExactlyOnceWith(
        f === waiting ? chunk + 'tail' : chunk,
      )
      expect(f.source.resume).toHaveBeenCalledOnce()
      await f.stream.dispose()
    }
    expect(budget.queuedBytes).toBe(0)
  })
  it('drains only admitted text before publishing natural exit and retaining parser history', async () => {
    const f = fixture(),
      first = deferred(),
      last = deferred()
    f.terminal.output.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
    f.stream.output('first')
    await flush()
    f.stream.output('admitted tail')
    const exit = { exitCode: 0, signal: undefined }
    const ended = f.stream.exited(exit)
    f.stream.output('not admitted after physical exit')
    expect(f.terminal.exited).not.toHaveBeenCalled()
    first.resolve()
    await flush()
    expect(f.terminal.output.mock.calls).toEqual([['first'], ['admitted tail']])
    expect(f.terminal.exited).not.toHaveBeenCalled()
    last.resolve()
    await ended
    expect(f.terminal.exited).toHaveBeenCalledExactlyOnceWith(exit)
    expect(f.terminal.dispose).not.toHaveBeenCalled()
    expect(f.budget.queuedBytes).toBe(0)
    await f.stream.dispose()
  })
  it('coalesces exit/dispose drain fences and disposes once after physical completion', async () => {
    const f = fixture(),
      active = deferred()
    f.terminal.output.mockReturnValueOnce(active.promise)
    f.stream.output('active')
    await flush()
    f.stream.output('queued')
    const ended = f.stream.exited({ exitCode: 0, signal: undefined })
    const disposing = f.stream.dispose()
    expect(f.stream.dispose()).toBe(disposing)
    expect(f.budget.queuedBytes).toBe(6)
    expect(f.terminal.dispose).not.toHaveBeenCalled()
    active.resolve()
    await Promise.all([ended, disposing])
    expect(f.terminal.output).toHaveBeenCalledOnce()
    expect(f.terminal.exited).not.toHaveBeenCalled()
    expect(f.terminal.dispose).toHaveBeenCalledOnce()
    expect(f.budget.queuedBytes).toBe(0)
  })
  it('isolates a failed native sink and resumes the original source without replay', async () => {
    const f = fixture(),
      active = deferred()
    f.terminal.output.mockReturnValueOnce(active.promise)
    f.stream.output('first')
    await flush()
    f.stream.output('queued')
    active.reject(new Error('native feed failed'))
    await flush()
    expect(f.terminal.failed).toHaveBeenCalledOnce()
    expect(f.source.resume).toHaveBeenCalledOnce()
    expect(f.budget.queuedBytes).toBe(0)
    f.stream.output('later')
    expect(f.terminal.output).toHaveBeenCalledOnce()
    await f.stream.dispose()
  })
  it('requires physical flow control and does not let a failed observer hold source pause', async () => {
    const f = fixture()
    expect(() => new PtyTerminalOutput({}, f.terminal, f.budget)).toThrow(
      'flow-control-unavailable',
    )
    f.terminal.failed.mockImplementation(() => {
      throw new Error('retired observer')
    })
    expect(() => f.stream.output('x'.repeat(131073))).not.toThrow()
    expect(f.budget.queuedBytes).toBe(0)
    await f.stream.dispose()
  })
  it('serializes persistent hydration ahead of live output and rejects out-of-order hydration', async () => {
    const budget = new PtyTerminalOutputBudget()
    const source = { pause: vi.fn<() => void>(), resume: vi.fn<() => void>() }
    const hydrationGate = deferred()
    const terminal = {
      columns: 80,
      rows: 24,
      connect: vi.fn<PtyPreparedTerminal['connect']>(),
      hydrate: vi
        .fn<NonNullable<PtyPreparedTerminal['hydrate']>>()
        .mockReturnValueOnce(hydrationGate.promise),
      output: vi.fn<PtyPreparedTerminal['output']>().mockResolvedValue(),
      exited: vi.fn<PtyPreparedTerminal['exited']>().mockResolvedValue(),
      failed: vi.fn<PtyPreparedTerminal['failed']>(),
      dispose: vi.fn<PtyPreparedTerminal['dispose']>().mockResolvedValue(),
    }
    const stream = new PtyTerminalOutput(source, terminal, budget)

    const hydrating = stream.hydrate({
      scrollback: 'history\n',
      title: 'Title',
      historyTruncated: false,
    })
    expect(stream.hydrating).toBe(true)
    // Concurrent live output queues behind hydration under backpressure.
    stream.output('live-after-hydration')
    await flush()
    expect(terminal.output).not.toHaveBeenCalled()
    expect(source.pause).toHaveBeenCalledOnce()

    hydrationGate.resolve()
    await hydrating
    await flush()
    expect(stream.hydrating).toBe(false)
    expect(terminal.output).toHaveBeenCalledExactlyOnceWith('live-after-hydration')
    expect(source.resume).toHaveBeenCalledOnce()
    await expect(
      stream.hydrate({ scrollback: 'late', historyTruncated: false }),
    ).rejects.toThrow('pty-native-hydration-order')
    await stream.dispose()
  })
})
