import { EventEmitter } from 'node:events'
import type { Client } from 'ssh2'
import { describe, expect, it, vi } from 'vitest'

import {
  PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES,
  PERSISTENT_TERMINAL_PRE_HYDRATION_MAX_BYTES,
  PtyWriteResourceSettlementError,
  type PersistentTerminalCreateSpec,
  type PersistentTerminalPort,
  type PersistentTerminalTarget,
  type ProjectHost,
} from '../src/main/project-host'
import {
  ATTACH_MISMATCH_MARKER,
  ATTACH_START_PREFIX,
  CAPTURE_BEGIN_MARKER,
  META_LINE_PREFIX,
  REFRESH_DONE_MARKER,
} from '../src/main/project-host/ssh-tmux-commands'
import { asHostId, hostPath } from '../src/shared'
import { createTestSshHost } from './ssh-host-test-fixture'

const HOST = asHostId('work')

function persistentPort(host: ProjectHost): PersistentTerminalPort {
  // eslint-disable-next-line no-restricted-syntax -- adapter test exercises the public ProjectHost.persistentTerminals port
  const port = host.persistentTerminals
  if (!port) throw new Error('Expected SSH persistentTerminals port')
  return port
}

interface FakeChannel extends EventEmitter {
  stderr: EventEmitter
  closed: boolean
  destroyed: boolean
  paused: boolean
  writes: Buffer[]
  windowResizes: Array<{ rows: number; cols: number }>
  close: ReturnType<typeof vi.fn<() => void>>
  end: ReturnType<typeof vi.fn<() => void>>
  write: ReturnType<
    typeof vi.fn<(data: Buffer | string, cb?: (err?: Error | null) => void) => boolean>
  >
  pause: ReturnType<typeof vi.fn<() => void>>
  resume: ReturnType<typeof vi.fn<() => void>>
  setWindow: ReturnType<typeof vi.fn<(rows: number, cols: number) => void>>
}

function createFakeChannel(opts: { autoCloseOnEnd?: boolean } = {}): FakeChannel {
  const ch = new EventEmitter() as FakeChannel
  ch.stderr = new EventEmitter()
  ch.closed = false
  ch.destroyed = false
  ch.paused = false
  ch.writes = []
  ch.windowResizes = []
  ch.close = vi.fn(() => {
    if (ch.closed) return
    ch.closed = true
    queueMicrotask(() => ch.emit('close'))
  })
  ch.end = vi.fn(() => {
    if (opts.autoCloseOnEnd) {
      queueMicrotask(() => {
        ch.emit('exit', 0)
        ch.close()
      })
    }
  })
  ch.write = vi.fn((data: Buffer | string, cb?: (err?: Error | null) => void) => {
    ch.writes.push(typeof data === 'string' ? Buffer.from(data) : data)
    cb?.(null)
    return true
  })
  ch.pause = vi.fn(() => {
    ch.paused = true
  })
  ch.resume = vi.fn(() => {
    ch.paused = false
  })
  ch.setWindow = vi.fn((rows: number, cols: number) => {
    ch.windowResizes.push({ rows, cols })
  })
  return ch
}

type ExecHandler = (
  command: string,
  execOpts: unknown,
  callback: (err: Error | undefined, channel: FakeChannel) => void,
) => void

function createFakeClient(handler: ExecHandler) {
  const client = Object.assign(new EventEmitter(), {
    connect: vi.fn(() => queueMicrotask(() => client.emit('ready'))),
    end: vi.fn(() => queueMicrotask(() => client.emit('close'))),
    destroy: vi.fn(() => queueMicrotask(() => client.emit('close'))),
    exec: vi.fn(
      (
        command: string,
        optsOrCb: unknown,
        maybeCb?: (err: Error | undefined, channel: FakeChannel) => void,
      ) => {
        const callback =
          typeof optsOrCb === 'function'
            ? (optsOrCb as (err: Error | undefined, channel: FakeChannel) => void)
            : maybeCb!
        const execOpts = typeof optsOrCb === 'function' ? undefined : optsOrCb
        handler(command, execOpts, callback)
      },
    ),
  })
  return client
}

function finishExec(
  callback: (err: Error | undefined, ch: FakeChannel) => void,
  stdout: string,
  code = 0,
  stderr = '',
): FakeChannel {
  const ch = createFakeChannel()
  ch.end = vi.fn(() => {
    queueMicrotask(() => {
      if (stdout) ch.emit('data', Buffer.from(stdout))
      if (stderr) ch.stderr.emit('data', Buffer.from(stderr))
      ch.emit('exit', code)
      ch.closed = true
      ch.emit('close')
    })
  })
  callback(undefined, ch)
  return ch
}

const OK_PROBE_STDOUT = [
  'HVIR_PROBE_UID=1000',
  'HVIR_PROBE_DIR=/tmp/hvir-1000',
  'HVIR_PROBE_SOCK=/tmp/hvir-1000/tmux.sock',
  'HVIR_PROBE_TMUX=/usr/bin/tmux',
  'HVIR_PROBE_VER=tmux 3.6',
  'HVIR_PROBE_TERM=tmux-256color',
  'HVIR_PROBE_SRV_STATE=none',
  'HVIR_PROBE_SRV_INFO=',
].join('\n')

function baseSpec(
  overrides: Partial<PersistentTerminalCreateSpec> = {},
): PersistentTerminalCreateSpec {
  return {
    hostId: HOST,
    ownerLineage: 'lin-1',
    terminalId: 'term-1',
    launchOperationId: 'op-1',
    incarnation: 'inc-1',
    file: '/bin/sh',
    args: ['-c', 'sleep 60'],
    cwd: hostPath(HOST, '/srv/app'),
    cols: 100,
    rows: 30,
    ...overrides,
  }
}

function baseTarget(
  overrides: Partial<PersistentTerminalTarget> = {},
): PersistentTerminalTarget {
  return {
    hostId: HOST,
    ownerLineage: 'lin-1',
    terminalId: 'term-1',
    incarnation: 'inc-1',
    serverPid: 1001,
    serverStartTime: 1_700_000_000,
    sessionId: '$0',
    paneId: '%0',
    ...overrides,
  }
}

function aliasConfig() {
  return {
    alias: 'work',
    hostname: '127.0.0.1',
    port: 22,
    user: 'dev',
    identityFiles: [],
  }
}

describe('SshHost persistentTerminals adapter', () => {
  it('probes once per connection generation, invalidates on reconnect, and never falls back to raw PTY on missing tmux', async () => {
    let probeCount = 0
    let probeStdout = 'HVIR_ERR:tmux-missing\n'
    const clients: ReturnType<typeof createFakeClient>[] = []
    const host = createTestSshHost({
      config: aliasConfig(),
      prompter: { prompt: () => Promise.resolve(undefined) },
      clientFactory: () => {
        const c = createFakeClient((cmd, opts, cb) => {
          if (cmd.includes('inotifywait')) return finishExec(cb, '', 1)
          if (cmd.includes('HVIR_PROBE_UID')) {
            probeCount++
            return finishExec(cb, probeStdout)
          }
          // Any unexpected PTY spawn would indicate silent raw-PTY fallback!
          if (opts && typeof opts === 'object' && 'pty' in opts) {
            throw new Error('Unexpected raw SSH PTY fallback')
          }
          finishExec(cb, '')
        })
        clients.push(c)
        return c as unknown as Client
      },
    })

    await host.connect()
    const port = persistentPort(host)

    const p1 = await port.probe()
    const p2 = await port.probe()
    expect(p1).toMatchObject({ available: false, code: 'tmux-missing' })
    expect(p2).toEqual(p1)
    expect(probeCount).toBe(1)

    const unavailDispatched = vi.fn()
    const created = await port.create(baseSpec({ onDispatched: unavailDispatched }))
    expect(created).toMatchObject({ status: 'unavailable', code: 'tmux-missing' })
    expect(unavailDispatched).not.toHaveBeenCalled()
    expect(probeCount).toBe(1)

    // Dispose and reconnect: new generation must re-probe cleanly.
    await host.dispose()
    probeStdout = OK_PROBE_STDOUT
    await host.connect()
    const p3 = await port.probe()
    expect(p3).toEqual({
      available: true,
      tmuxVersion: 'tmux 3.6',
      defaultTerminal: 'tmux-256color',
      diagnostics: { remoteUid: 1000 },
    })
    expect(probeCount).toBe(2)
    await host.dispose()
  })

  it('coalesces concurrent duplicate creates, rejects contradictory creates, and reports uncertain on lost ack without killing', async () => {
    let createCalls = 0
    let killCalls = 0
    let releaseProbe: (() => void) | undefined
    let holdFirstProbe = true
    let releaseCreate!: () => void
    let dropNextCreate = false
    const host = createTestSshHost({
      config: aliasConfig(),
      prompter: { prompt: () => Promise.resolve(undefined) },
      clientFactory: () =>
        createFakeClient((cmd, _opts, cb) => {
          if (cmd.includes('inotifywait')) return finishExec(cb, '', 1)
          if (cmd.includes('HVIR_PROBE_UID')) {
            if (holdFirstProbe) {
              holdFirstProbe = false
              const ch = createFakeChannel()
              ch.end = vi.fn(() => {
                releaseProbe = () => {
                  ch.emit('data', Buffer.from(OK_PROBE_STDOUT))
                  ch.emit('exit', 0)
                  ch.closed = true
                  ch.emit('close')
                }
              })
              return cb(undefined, ch)
            }
            return finishExec(cb, OK_PROBE_STDOUT)
          }
          if (cmd.includes('kill-session')) {
            killCalls++
            return finishExec(cb, 'HVIR_TERMINATED\n')
          }
          if (cmd.includes('HVIR_CREATED')) {
            createCalls++
            if (dropNextCreate) {
              const ch = createFakeChannel()
              ch.end = vi.fn(() => {
                queueMicrotask(() => {
                  ch.emit('error', new Error('SSH connection reset'))
                  ch.closed = true
                  ch.emit('close')
                })
              })
              cb(undefined, ch)
              return
            }
            const ch = createFakeChannel()
            ch.end = vi.fn(() => {
              releaseCreate = () => {
                ch.emit(
                  'data',
                  Buffer.from(
                    'HVIR_CREATED\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-1\tinc-1\n',
                  ),
                )
                ch.emit('exit', 0)
                ch.closed = true
                ch.emit('close')
              }
            })
            cb(undefined, ch)
            return
          }
          finishExec(cb, '')
        }) as unknown as Client,
    })

    await host.connect()
    const port = persistentPort(host)

    // Pre-dispatch abort never sends remote create and never fires onDispatched.
    const preAborted = new AbortController()
    preAborted.abort()
    const preDispatchSpy = vi.fn()
    await expect(
      port.create(baseSpec({ onDispatched: preDispatchSpy }), preAborted.signal),
    ).rejects.toThrow(/aborted/i)
    expect(createCalls).toBe(0)
    expect(preDispatchSpy).not.toHaveBeenCalled()

    // Abort between probe resolution and dispatchCreate also never fires onDispatched.
    const midAbort = new AbortController()
    const midDispatchSpy = vi.fn()
    const midPending = port.create(
      baseSpec({ launchOperationId: 'op-mid', onDispatched: midDispatchSpy }),
      midAbort.signal,
    )
    await vi.waitFor(() => expect(releaseProbe).toBeDefined())
    releaseProbe!()
    midAbort.abort()
    await expect(midPending).rejects.toThrow(/aborted/i)
    expect(midDispatchSpy).not.toHaveBeenCalled()
    expect(createCalls).toBe(0)

    // Host mismatch rejects synchronously.
    await expect(port.create(baseSpec({ hostId: asHostId('other') }))).rejects.toThrow(
      /belongs to host/,
    )

    // Two concurrent identical creates coalesce to ONE remote dispatch; both observe onDispatched.
    const dispatchOrder: string[] = []
    const first = port.create(
      baseSpec({ onDispatched: () => dispatchOrder.push(`first:${createCalls}`) }),
    )
    const second = port.create(
      baseSpec({ onDispatched: () => dispatchOrder.push(`second:${createCalls}`) }),
    )
    // A contradictory create for the same launchOperationId fails closed.
    const conflict = await port.create(
      baseSpec({ terminalId: 'term-different', incarnation: 'inc-different' }),
    )
    expect(conflict).toMatchObject({ status: 'conflict' })

    await vi.waitFor(() => expect(createCalls).toBe(1))
    // Joining an already-dispatched in-flight create also fires onDispatched immediately.
    const thirdDispatched = vi.fn()
    const third = port.create(baseSpec({ onDispatched: thirdDispatched }))
    expect(thirdDispatched).toHaveBeenCalledOnce()
    expect(dispatchOrder).toEqual(['first:0', 'second:0'])
    releaseCreate()
    const [r1, r2, r3] = await Promise.all([first, second, third])
    expect(r1).toMatchObject({
      status: 'created',
      identity: { sessionId: '$0', paneId: '%0' },
    })
    expect(r2).toEqual(r1)
    expect(r3).toEqual(r1)
    expect(createCalls).toBe(1)

    // Lost ack after dispatch returns uncertain and never kills remote session.
    dropNextCreate = true
    const lost = await port.create(
      baseSpec({ launchOperationId: 'op-lost', incarnation: 'inc-2' }),
    )
    expect(lost).toMatchObject({ status: 'uncertain' })
    expect(killCalls).toBe(0)
    await host.dispose()
  })

  it('opens terminal attach channel before atomic capture+refresh, bounds pre-hydration buffer, separates detach from remote exit, and cleans up pool capacity', async () => {
    const order: string[] = []
    let attachChannel!: FakeChannel
    let queryStatus: 'live' | 'exited' = 'live'
    const host = createTestSshHost({
      config: aliasConfig(),
      prompter: { prompt: () => Promise.resolve(undefined) },
      clientFactory: () =>
        createFakeClient((cmd, opts, cb) => {
          if (cmd.includes('inotifywait')) return finishExec(cb, '', 1)
          if (cmd.includes('HVIR_PROBE_UID')) return finishExec(cb, OK_PROBE_STDOUT)
          if (opts && typeof opts === 'object' && 'pty' in opts) {
            order.push('attach-pty-open')
            attachChannel = createFakeChannel()
            cb(undefined, attachChannel)
            queueMicrotask(() => {
              attachChannel.emit(
                'data',
                Buffer.from(`${ATTACH_START_PREFIX}5555:/dev/pts/4\r\n`),
              )
              // Burst >128 KiB before hydration completes to prove pre-hydration cap & pause!
              attachChannel.emit(
                'data',
                Buffer.alloc(PERSISTENT_TERMINAL_PRE_HYDRATION_MAX_BYTES + 4096, 'A'),
              )
              attachChannel.emit('data', Buffer.from('TAIL_LIVE_FRAME'))
            })
            return
          }
          if (cmd.includes('refresh-client')) {
            order.push('atomic-capture-refresh')
            return finishExec(
              cb,
              `${META_LINE_PREFIX}12\t5000\t0\t100\t30\t0\t\t\tcodex\n${CAPTURE_BEGIN_MARKER}\nhist-line-1\nhist-line-2\n${REFRESH_DONE_MARKER}\n`,
            )
          }
          if (cmd.includes('HVIR_EXACT_DONE')) {
            const dead = queryStatus === 'exited' ? '1\t17\t' : '0\t\t'
            return finishExec(
              cb,
              [
                'HVIR_SRV:1001:1700000000',
                `HVIR_PANE\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-1\tinc-1\t12\t5000\t0\t100\t30\t${dead}\tcodex`,
                'HVIR_EXACT_DONE:$0',
              ].join('\n'),
            )
          }
          finishExec(cb, '')
        }) as unknown as Client,
    })

    await host.connect()
    const port = persistentPort(host)

    const res = await port.attach(baseTarget(), { cols: 100, rows: 30 })
    expect(order).toEqual(['attach-pty-open', 'atomic-capture-refresh'])
    expect(res.status).toBe('attached')
    if (res.status !== 'attached') throw new Error('Expected attached')

    // Terminal channel uses terminal transport role, control uses primary control transport!
    expect(
      host.transportDiagnostics().some((t) => t.role === 'terminal' && t.channels === 1),
    ).toBe(true)

    expect(res.attachment.metadata.title).toBe('codex')
    expect(res.attachment.hydration).toEqual({
      available: true,
      scrollback: 'hist-line-1\nhist-line-2\n',
      historyTruncated: true, // overflowed 128 KiB pre-hydration buffer
    })
    // Channel paused at pre-hydration cap before live onData subscription!
    expect(attachChannel.paused).toBe(true)

    let received = ''
    res.attachment.pty.onData((chunk) => {
      received += chunk
    })
    // Subscribing onData flushes bounded buffer and resumes the channel.
    expect(attachChannel.paused).toBe(false)
    expect(Buffer.byteLength(received, 'utf8')).toBeLessThanOrEqual(
      PERSISTENT_TERMINAL_PRE_HYDRATION_MAX_BYTES,
    )
    expect(received.endsWith('TAIL_LIVE_FRAME')).toBe(true)

    // Input, confirmed write, resize, pause/resume work on attachment.
    res.attachment.pty.resize(132, 42)
    expect(attachChannel.windowResizes).toEqual([{ rows: 42, cols: 132 }])
    await res.attachment.pty.writeConfirmed('echo hi\n')
    expect(attachChannel.writes.map((b) => b.toString('utf8'))).toContain('echo hi\n')

    const detachedEvents: unknown[] = []
    const exitEvents: unknown[] = []
    res.attachment.onDetached((e) => detachedEvents.push(e))
    res.attachment.onRemoteExit((e) => exitEvents.push(e))

    // Detach closes ONLY the SSH channel and never emits remote exit.
    res.attachment.detach()
    expect(detachedEvents).toEqual([
      { attachmentId: res.attachment.attachmentId, reason: 'detached' },
    ])
    expect(exitEvents).toEqual([])
    await expect(res.attachment.pty.writeConfirmed('late')).rejects.toBeInstanceOf(
      PtyWriteResourceSettlementError,
    )

    // Now test clean remote exit (exit code 0 -> queryExact confirms pane_dead=1 -> onRemoteExit).
    const res2 = await port.attach(baseTarget(), { cols: 100, rows: 30 })
    if (res2.status !== 'attached') throw new Error('Expected second attach')
    const exits2: unknown[] = []
    const detaches2: unknown[] = []
    res2.attachment.onRemoteExit((e) => exits2.push(e))
    res2.attachment.onDetached((e) => detaches2.push(e))
    queryStatus = 'exited'
    attachChannel.emit('exit', 0)
    attachChannel.closed = true
    attachChannel.emit('close')
    await vi.waitFor(() => expect(exits2).toHaveLength(1))
    expect(exits2).toEqual([
      { attachmentId: res2.attachment.attachmentId, exitCode: 17, signal: undefined },
    ])
    expect(detaches2).toEqual([])

    // Verify pool channel count returned to 0 after settlement.
    for (const diag of host.transportDiagnostics()) {
      expect(diag.channels).toBe(0)
      expect(diag.pendingChannels).toBe(0)
    }
    await host.dispose()
  })

  it('reports transport loss as detached(transport-lost) never remote exit, and rejects late cancelled attach without stale delivery', async () => {
    const channels: FakeChannel[] = []
    let transportClient!: ReturnType<typeof createFakeClient>
    let holdSecondCapture!: () => void
    let attachAttempt = 0

    const host = createTestSshHost({
      config: aliasConfig(),
      prompter: { prompt: () => Promise.resolve(undefined) },
      clientFactory: () => {
        const c = createFakeClient((cmd, opts, cb) => {
          if (cmd.includes('inotifywait')) return finishExec(cb, '', 1)
          if (cmd.includes('HVIR_PROBE_UID')) return finishExec(cb, OK_PROBE_STDOUT)
          if (opts && typeof opts === 'object' && 'pty' in opts) {
            attachAttempt++
            const ch = createFakeChannel()
            channels.push(ch)
            cb(undefined, ch)
            queueMicrotask(() => {
              ch.emit(
                'data',
                Buffer.from(
                  `${ATTACH_START_PREFIX}${6000 + attachAttempt}:/dev/pts/${attachAttempt}\r\n`,
                ),
              )
            })
            return
          }
          if (cmd.includes('refresh-client')) {
            if (attachAttempt === 2) {
              const ch = createFakeChannel()
              ch.end = vi.fn(() => {
                holdSecondCapture = () => {
                  ch.emit(
                    'data',
                    Buffer.from(
                      `${META_LINE_PREFIX}0\t5000\t0\t80\t24\t0\t\t\tsh\n${CAPTURE_BEGIN_MARKER}\n${REFRESH_DONE_MARKER}\n`,
                    ),
                  )
                  ch.emit('exit', 0)
                  ch.closed = true
                  ch.emit('close')
                }
              })
              cb(undefined, ch)
              return
            }
            return finishExec(
              cb,
              `${META_LINE_PREFIX}0\t5000\t0\t80\t24\t0\t\t\tsh\n${CAPTURE_BEGIN_MARKER}\n${REFRESH_DONE_MARKER}\n`,
            )
          }
          finishExec(cb, '')
        })
        transportClient = c
        return c as unknown as Client
      },
    })

    await host.connect()
    const port = persistentPort(host)

    // 1. Live attachment whose auxiliary terminal transport fails -> transport-lost, NEVER onRemoteExit.
    const a1 = await port.attach(baseTarget())
    if (a1.status !== 'attached') throw new Error('Expected attached')
    const detaches: unknown[] = []
    const exits: unknown[] = []
    a1.attachment.onDetached((e) => detaches.push(e))
    a1.attachment.onRemoteExit((e) => exits.push(e))

    // Drop the terminal auxiliary transport!
    transportClient.emit('close')
    channels[0]!.closed = true
    channels[0]!.emit('close')
    expect(detaches).toEqual([
      { attachmentId: a1.attachment.attachmentId, reason: 'transport-lost' },
    ])
    expect(exits).toEqual([])

    // 2. Cancelled attach whose capture finishes late detaches ONLY its own channel.
    const abort2 = new AbortController()
    const a2Promise = port.attach(baseTarget(), { cols: 80, rows: 24 }, abort2.signal)
    await vi.waitFor(() => expect(holdSecondCapture).toBeDefined())
    abort2.abort()
    await expect(a2Promise).rejects.toThrow(/aborted/i)
    holdSecondCapture()
    expect(channels[1]!.close).toHaveBeenCalled()

    // Replacement attach receives only its own data, never stale data from channel[1].
    const a3 = await port.attach(baseTarget())
    if (a3.status !== 'attached') throw new Error('Expected replacement attach')
    let a3Data = ''
    a3.attachment.pty.onData((d) => {
      a3Data += d
    })
    channels[1]!.emit('data', Buffer.from('STALE_FROM_CANCELLED'))
    channels[2]!.emit('data', Buffer.from('FRESH_FROM_A3'))
    expect(a3Data).toBe('FRESH_FROM_A3')
    a3.attachment.detach()
    await host.dispose()
  })

  it('fails closed on mismatch for attach and terminateExact, and reports already-absent or terminated truthfully', async () => {
    let terminateStdout = 'HVIR_MISMATCH\n'
    const host = createTestSshHost({
      config: aliasConfig(),
      prompter: { prompt: () => Promise.resolve(undefined) },
      clientFactory: () =>
        createFakeClient((cmd, opts, cb) => {
          if (cmd.includes('inotifywait')) return finishExec(cb, '', 1)
          if (cmd.includes('HVIR_PROBE_UID')) return finishExec(cb, OK_PROBE_STDOUT)
          if (opts && typeof opts === 'object' && 'pty' in opts) {
            const ch = createFakeChannel()
            cb(undefined, ch)
            queueMicrotask(() => {
              ch.emit('data', Buffer.from(`${ATTACH_START_PREFIX}7777:/dev/pts/9\r\n`))
              ch.emit('data', Buffer.from(`${ATTACH_MISMATCH_MARKER}\r\n`))
              ch.emit('exit', 0)
              ch.closed = true
              ch.emit('close')
            })
            return
          }
          if (cmd.includes('HVIR_EXACT_DONE')) {
            return finishExec(cb, 'HVIR_SRV:9999:1700009999\nHVIR_EXACT_DONE:$0\n')
          }
          if (cmd.includes('HVIR_TERMINATED')) {
            return finishExec(cb, terminateStdout)
          }
          finishExec(cb, '')
        }) as unknown as Client,
    })

    await host.connect()
    const port = persistentPort(host)

    const mismatchedAttach = await port.attach(baseTarget())
    expect(mismatchedAttach).toMatchObject({ status: 'mismatch' })

    const mismatchedTerminate = await port.terminateExact(baseTarget())
    expect(mismatchedTerminate).toMatchObject({ status: 'mismatch' })

    terminateStdout = 'HVIR_ABSENT\n'
    expect(await port.terminateExact(baseTarget())).toEqual({ status: 'already-absent' })

    terminateStdout = 'HVIR_TERMINATED\n'
    expect(await port.terminateExact(baseTarget())).toEqual({ status: 'terminated' })
    await host.dispose()
  })

  it('distinguishes queryByLaunchOp, queryExact, unavailable capture, exited attach, uncertain terminate, and repeated interruption cleanup', async () => {
    let exactStdout = [
      'HVIR_SRV:1001:1700000000',
      'HVIR_PANE\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-1\tinc-1\t3\t5000\t1\t90\t28\t0\t\t\tvim',
      'HVIR_EXACT_DONE:$0',
    ].join('\n')
    let launchOpStdout = [
      'HVIR_PANE\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-1\tinc-1\t3\t5000\t1\t90\t28\t0\t\t\tvim',
      'HVIR_QUERY_DONE:lin-1:op-1',
    ].join('\n')
    let captureStdout = `${META_LINE_PREFIX}5\t5000\t0\t80\t24\t0\t\t\tsh\nbroken-payload\n`
    let failTerminate = false

    const host = createTestSshHost({
      config: aliasConfig(),
      prompter: { prompt: () => Promise.resolve(undefined) },
      clientFactory: () =>
        createFakeClient((cmd, opts, cb) => {
          if (cmd.includes('inotifywait')) return finishExec(cb, '', 1)
          if (cmd.includes('HVIR_PROBE_UID')) return finishExec(cb, OK_PROBE_STDOUT)
          if (cmd.includes('HVIR_QUERY_DONE')) return finishExec(cb, launchOpStdout)
          if (cmd.includes('HVIR_EXACT_DONE')) return finishExec(cb, exactStdout)
          if (cmd.includes('HVIR_TERMINATED')) {
            if (failTerminate) {
              const ch = createFakeChannel()
              ch.end = vi.fn(() => {
                queueMicrotask(() => {
                  ch.emit('error', new Error('transport reset'))
                  ch.closed = true
                  ch.emit('close')
                })
              })
              cb(undefined, ch)
              return
            }
            return finishExec(cb, 'HVIR_TERMINATED\n')
          }
          if (opts && typeof opts === 'object' && 'pty' in opts) {
            const ch = createFakeChannel()
            cb(undefined, ch)
            queueMicrotask(() => {
              ch.emit('data', Buffer.from(`${ATTACH_START_PREFIX}8888:/dev/pts/8\r\n`))
            })
            return
          }
          if (cmd.includes('refresh-client')) return finishExec(cb, captureStdout)
          finishExec(cb, '')
        }) as unknown as Client,
    })

    await host.connect()
    const port = persistentPort(host)

    // queryByLaunchOp: found -> absent -> ambiguous
    expect(
      await port.queryByLaunchOp({
        hostId: HOST,
        ownerLineage: 'lin-1',
        launchOperationId: 'op-1',
      }),
    ).toMatchObject({
      status: 'found',
      identity: { sessionId: '$0' },
      metadata: { alternateScreen: true },
    })

    launchOpStdout = 'HVIR_NO_SERVER\n'
    expect(
      await port.queryByLaunchOp({
        hostId: HOST,
        ownerLineage: 'lin-1',
        launchOperationId: 'op-1',
      }),
    ).toEqual({ status: 'absent' })

    launchOpStdout = [
      'HVIR_PANE\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-1\tinc-1\t0\t5000\t0\t80\t24\t0\t\t\ta',
      'HVIR_PANE\t1001\t1700000000\t$1\t%1\t2003\tlin-1\tterm-1\top-1\tinc-1\t0\t5000\t0\t80\t24\t0\t\t\tb',
      'HVIR_QUERY_DONE:lin-1:op-1',
    ].join('\n')
    expect(
      await port.queryByLaunchOp({
        hostId: HOST,
        ownerLineage: 'lin-1',
        launchOperationId: 'op-1',
      }),
    ).toMatchObject({ status: 'ambiguous' })

    // queryExact: live -> reused session ID mismatch -> exited -> absent
    expect(await port.queryExact(baseTarget())).toMatchObject({
      status: 'live',
      metadata: { title: 'vim', alternateScreen: true },
    })
    exactStdout = [
      'HVIR_SRV:1001:1700000000',
      'HVIR_PANE\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-1\tinc-REUSED\t0\t5000\t0\t80\t24\t0\t\t\tother',
      'HVIR_EXACT_DONE:$0',
    ].join('\n')
    expect(await port.queryExact(baseTarget())).toMatchObject({ status: 'mismatch' })

    exactStdout = [
      'HVIR_SRV:1001:1700000000',
      'HVIR_PANE\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-1\tinc-1\t0\t5000\t0\t80\t24\t1\t0\tSIGTERM\tsh',
      'HVIR_EXACT_DONE:$0',
    ].join('\n')
    expect(await port.queryExact(baseTarget())).toMatchObject({
      status: 'exited',
      exitCode: 0,
      signal: 'SIGTERM',
    })

    exactStdout = 'HVIR_SRV:1001:1700000000\nHVIR_EXACT_DONE:$0\n'
    expect(await port.queryExact(baseTarget())).toEqual({ status: 'absent' })

    // Attach with unavailable scrollback payload discloses hydration.available === false.
    const unavailAttach = await port.attach(baseTarget())
    expect(unavailAttach.status).toBe('attached')
    if (unavailAttach.status === 'attached') {
      expect(unavailAttach.attachment.hydration).toMatchObject({
        available: false,
        scrollback: '',
        historyTruncated: true,
      })
      unavailAttach.attachment.detach()
    }

    // Attach to dead pane returns exited cleanly without leaking an open attachment.
    captureStdout = `${META_LINE_PREFIX}0\t5000\t0\t80\t24\t1\t9\t\tsh\n${CAPTURE_BEGIN_MARKER}\n${REFRESH_DONE_MARKER}\n`
    expect(await port.attach(baseTarget())).toMatchObject({
      status: 'exited',
      exitCode: 9,
    })

    // Uncertain terminate when transport drops after dispatch.
    failTerminate = true
    expect(await port.terminateExact(baseTarget())).toMatchObject({ status: 'uncertain' })

    // Repeated attach/detach cycles settle with 0 retained channels.
    captureStdout = `${META_LINE_PREFIX}0\t5000\t0\t80\t24\t0\t\t\tsh\n${CAPTURE_BEGIN_MARKER}\n${REFRESH_DONE_MARKER}\n`
    for (let i = 0; i < 6; i++) {
      const a = await port.attach(baseTarget())
      expect(a.status).toBe('attached')
      if (a.status === 'attached') a.attachment.detach()
    }
    await vi.waitFor(() => {
      for (const diag of host.transportDiagnostics()) {
        expect(diag.channels).toBe(0)
        expect(diag.pendingChannels).toBe(0)
      }
    })
    await host.dispose()
  })

  it('streams >1 MiB scrollback keeping the newest UTF-8 tail and confirms refresh-client completion', async () => {
    let omitRefreshDone = false
    const host = createTestSshHost({
      config: aliasConfig(),
      prompter: { prompt: () => Promise.resolve(undefined) },
      clientFactory: () =>
        createFakeClient((cmd, opts, cb) => {
          if (cmd.includes('inotifywait')) return finishExec(cb, '', 1)
          if (cmd.includes('HVIR_PROBE_UID')) return finishExec(cb, OK_PROBE_STDOUT)
          if (opts && typeof opts === 'object' && 'pty' in opts) {
            const ch = createFakeChannel()
            cb(undefined, ch)
            queueMicrotask(() => {
              ch.emit('data', Buffer.from(`${ATTACH_START_PREFIX}9100:/dev/pts/3\r\n`))
            })
            return
          }
          if (cmd.includes('refresh-client')) {
            const ch = createFakeChannel()
            ch.end = vi.fn(() => {
              queueMicrotask(() => {
                ch.emit(
                  'data',
                  Buffer.from(
                    `${META_LINE_PREFIX}900\t5000\t0\t120\t30\t0\t\t\tagent\n${CAPTURE_BEGIN_MARKER}\n`,
                  ),
                )
                // Stream ~1.4 MiB in chunks so the collector drops oldest bytes and retains newest tail.
                const pad = 'é'.repeat(1000) // 2000 UTF-8 bytes
                for (let i = 1; i <= 700; i++) {
                  ch.emit(
                    'data',
                    Buffer.from(`TAIL_ROW_${String(i).padStart(4, '0')}_${pad}\n`),
                  )
                }
                if (!omitRefreshDone) {
                  ch.emit('data', Buffer.from(`${REFRESH_DONE_MARKER}\n`))
                }
                ch.emit('exit', 0)
                ch.closed = true
                ch.emit('close')
              })
            })
            cb(undefined, ch)
            return
          }
          finishExec(cb, '')
        }) as unknown as Client,
    })

    await host.connect()
    const port = persistentPort(host)

    const attached = await port.attach(baseTarget(), { cols: 120, rows: 30 })
    expect(attached.status).toBe('attached')
    if (attached.status !== 'attached') throw new Error('Expected attached')
    expect(attached.attachment.hydration.available).toBe(true)
    expect(attached.attachment.hydration.historyTruncated).toBe(true)
    expect(
      Buffer.byteLength(attached.attachment.hydration.scrollback, 'utf8'),
    ).toBeLessThanOrEqual(PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES)
    expect(attached.attachment.hydration.scrollback).toContain('TAIL_ROW_0700_')
    expect(attached.attachment.hydration.scrollback).not.toContain('TAIL_ROW_0001_')
    expect(attached.attachment.hydration.scrollback).not.toContain('\uFFFD')
    attached.attachment.detach()

    // Missing HVIR_REFRESH_DONE fails closed so truncated refresh-client is never ignored.
    omitRefreshDone = true
    expect(await port.attach(baseTarget())).toMatchObject({ status: 'unreachable' })
    await host.dispose()
  })

  it('aborts and rejects stale control confirmations across connection-generation reset', async () => {
    const held: Array<{
      kind: 'create' | 'queryExact' | 'queryOp' | 'terminate'
      channel: FakeChannel
      resolveLate: () => void
    }> = []
    let primaryClient!: ReturnType<typeof createFakeClient>
    let generation = 0

    const host = createTestSshHost({
      config: aliasConfig(),
      prompter: { prompt: () => Promise.resolve(undefined) },
      clientFactory: () => {
        generation++
        const currentGen = generation
        const c = createFakeClient((cmd, _opts, cb) => {
          if (cmd.includes('inotifywait')) return finishExec(cb, '', 1)
          if (cmd.includes('HVIR_PROBE_UID')) return finishExec(cb, OK_PROBE_STDOUT)
          if (currentGen === 1) {
            const ch = createFakeChannel()
            const kind = cmd.includes('HVIR_CREATED')
              ? 'create'
              : cmd.includes('HVIR_TERMINATED')
                ? 'terminate'
                : cmd.includes('HVIR_EXACT_DONE')
                  ? 'queryExact'
                  : 'queryOp'
            const payload =
              kind === 'create'
                ? 'HVIR_CREATED\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-gen\tinc-1\n'
                : kind === 'terminate'
                  ? 'HVIR_TERMINATED\n'
                  : kind === 'queryExact'
                    ? 'HVIR_SRV:1001:1700000000\nHVIR_PANE\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-gen\tinc-1\t0\t5000\t0\t80\t24\t0\t\t\tsh\nHVIR_EXACT_DONE:$0\n'
                    : 'HVIR_PANE\t1001\t1700000000\t$0\t%0\t2002\tlin-1\tterm-1\top-gen\tinc-1\t0\t5000\t0\t80\t24\t0\t\t\tsh\nHVIR_QUERY_DONE:lin-1:op-gen\n'
            ch.end = vi.fn(() => {
              held.push({
                kind,
                channel: ch,
                resolveLate: () => {
                  ch.emit('data', Buffer.from(payload))
                  ch.emit('exit', 0)
                  ch.closed = true
                  ch.emit('close')
                },
              })
            })
            cb(undefined, ch)
            return
          }
          if (cmd.includes('HVIR_CREATED')) {
            return finishExec(
              cb,
              'HVIR_CREATED\t2001\t1700000555\t$0\t%0\t3003\tlin-1\tterm-1\top-gen\tinc-1\n',
            )
          }
          finishExec(cb, '')
        })
        primaryClient = c
        return c as unknown as Client
      },
    })

    await host.connect()
    const port = persistentPort(host)
    // Prime probe on generation 1 so all 4 control operations enter dispatch concurrently.
    expect((await port.probe()).available).toBe(true)

    const createP = port.create(baseSpec({ launchOperationId: 'op-gen' }))
    const queryExactP = port.queryExact(baseTarget())
    const queryOpP = port.queryByLaunchOp({
      hostId: HOST,
      ownerLineage: 'lin-1',
      launchOperationId: 'op-gen',
    })
    const terminateP = port.terminateExact(baseTarget())

    await vi.waitFor(() => expect(held).toHaveLength(4))

    // Drop generation 1 connection -> triggers resetConnectionGeneration() while ops are in flight!
    primaryClient.emit('close')

    // Even if old channels emit late confirmations, they MUST NOT return stale success.
    for (const item of held) item.resolveLate()

    expect(await createP).toMatchObject({ status: 'uncertain' })
    expect(await terminateP).toMatchObject({ status: 'uncertain' })
    expect(await queryExactP).toMatchObject({ status: 'unreachable' })
    expect(await queryOpP).toMatchObject({ status: 'unreachable' })

    // Reconnect on generation 2: cleared inflightCreates allows fresh operation with same launchOp.
    await host.dispose()
    await host.connect()
    const gen2Create = await port.create(baseSpec({ launchOperationId: 'op-gen' }))
    expect(gen2Create).toMatchObject({
      status: 'created',
      identity: { serverPid: 2001 },
    })
    await host.dispose()
  })
})
