import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import type { ClientChannel } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { plainShellProvider } from '../src/main/harness/harness-provider'
import type {
  PersistentTerminalAttachment,
  PersistentTerminalPort,
  PersistentTerminalTarget,
  ProjectHost,
} from '../src/main/project-host/project-host'
import { SshTmuxAttachmentChannel } from '../src/main/project-host/ssh-tmux-attachment'
import { PtySupervisor } from '../src/main/pty/pty-supervisor'
import {
  PtyTerminalOutput,
  PtyTerminalOutputBudget,
} from '../src/main/pty/pty-terminal-output'
import { NativeTerminalEffectPolicy } from '../src/main/terminal/native-terminal-effect-policy'
import {
  formatPersistentHydrationPayload,
  NATIVE_HYDRATION_MAX_BYTES,
  sanitizeOscTitle,
} from '../src/main/terminal/native-terminal-hydration'
import { NativeTerminalSessions } from '../src/main/terminal/native-terminal-sessions'
import { asHostId, hostPath, localPath } from '../src/shared/host-path'
import type {
  NativeTerminalEffectBatch,
  NativeTerminalProductEffect,
} from '../src/shared/native-terminal-effects'
import { nativeTerminalKeyOperation } from '../src/shared/native-terminal-input'
import { nativeTerminalPackageLibrary } from '../src/shared/native-terminal-package'
import { drainNativeTerminalEffects } from '../src/workers/native-terminal-effects'
import { nativeTerminalStatus } from './fixtures/native-terminal-host'
import { nativeTerminalSessionsFixture } from './fixtures/native-terminal-sessions'

const REMOTE_HOST = asHostId('ssh:hydration-box')
const REMOTE_ROOT = hostPath(REMOTE_HOST, '/srv/work')

function persistentTarget(
  terminalId = 'term-hydr-1',
  incarnation = 'inc-1',
): PersistentTerminalTarget {
  return {
    hostId: REMOTE_HOST,
    ownerLineage: 'lineage-1',
    terminalId,
    incarnation,
    serverPid: 1001,
    serverStartTime: 1_700_000_000,
    sessionId: '$1',
    paneId: '%1',
  }
}

class FakeChannel extends EventEmitter {
  closed = false
  destroyed = false
  paused = false
  writes: string[] = []
  pauseCalls = 0
  resumeCalls = 0
  windowCalls: Array<{ rows: number; cols: number }> = []

  write(chunk: string | Buffer, cb?: (err?: Error | null) => void): boolean {
    this.writes.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    cb?.(null)
    return true
  }
  pause(): this {
    this.paused = true
    this.pauseCalls += 1
    return this
  }
  resume(): this {
    this.paused = false
    this.resumeCalls += 1
    return this
  }
  setWindow(rows: number, cols: number): void {
    this.windowCalls.push({ rows, cols })
  }
  close(): this {
    if (this.closed) return this
    this.closed = true
    this.destroyed = true
    this.emit('close')
    return this
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('formatPersistentHydrationPayload', () => {
  it('normalizes LF to CRLF, strips a single trailing newline, resets SGR, and scrolls above viewport', () => {
    const payload = formatPersistentHydrationPayload({
      scrollback: 'line-1\nline-2\n',
      rows: 4,
      title: 'Remote: Codex',
    })
    expect(payload).toBe(
      `line-1\r\nline-2\x1b\\\x1b[0m${'\r\n'.repeat(4)}\x1b[H\x1b]2;Remote: Codex\x07`,
    )
  })

  it('seeds only the sanitized title when scrollback is empty', () => {
    expect(
      formatPersistentHydrationPayload({
        scrollback: '',
        rows: 24,
        title: 'Build\x07\x1b[31mDone\x7f',
      }),
    ).toBe('\x1b]2;Build[31mDone\x07')
    expect(sanitizeOscTitle('  clean title \n\r ')).toBe('clean title')
    expect(
      formatPersistentHydrationPayload({ scrollback: '', rows: 24, title: '' }),
    ).toBe('')
  })

  it('bounds oversized UTF-8 scrollback at 1 MiB without splitting multi-byte code points', () => {
    const line = `${'é'.repeat(500)}\n`
    const huge = line.repeat(1200) // > 1.2 MiB
    const payload = formatPersistentHydrationPayload({ scrollback: huge, rows: 2 })
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(
      NATIVE_HYDRATION_MAX_BYTES + 128,
    )
    expect(payload).not.toContain('\uFFFD')
  })
})

describe('main-owned persistent SSH hydration provenance, reply fence, and input gate', () => {
  it('discards historical replies, suppresses historical OSC 52/BEL/OSC 9, preserves title/CWD, rejects input during hydration, then enables live dispatch', async () => {
    const clipboard = { writeText: vi.fn() }
    const published: NativeTerminalProductEffect[] = []
    const policy = new NativeTerminalEffectPolicy(clipboard, (_session, effect) => {
      published.push(effect)
    })
    const feedGate = deferred<void>()
    let feedCall = 0
    const effectsByFeed: NativeTerminalEffectBatch[] = [
      // Feed 1: hydration chunk produces historical clipboard, bell, osc-9, title, and cwd
      {
        droppedEffects: 0,
        semanticGeneration: 1,
        effects: [
          {
            kind: 'clipboard',
            protocol: 'osc-52',
            selection: 'c',
            data: Buffer.from('historical-clip').toString('base64'),
            sequence: 1,
            eventSerial: 1,
          },
          { kind: 'bell', sequence: 1, eventSerial: 2 },
          {
            kind: 'notification',
            source: 'osc-9',
            title: '',
            body: 'old',
            sequence: 1,
            eventSerial: 3,
          },
          { kind: 'title', title: 'Hydrated Title', sequence: 1, eventSerial: 4 },
          {
            kind: 'cwd',
            uri: 'file://remote/srv/work',
            sequence: 1,
            eventSerial: 5,
          },
        ],
      },
      // Feed 2: live output produces fresh clipboard, bell, and title
      {
        droppedEffects: 0,
        semanticGeneration: 2,
        effects: [
          {
            kind: 'clipboard',
            protocol: 'osc-52',
            selection: 'c',
            data: Buffer.from('live-clip').toString('base64'),
            sequence: 2,
            eventSerial: 6,
          },
          { kind: 'bell', sequence: 2, eventSerial: 7 },
          { kind: 'title', title: 'Live Title', sequence: 2, eventSerial: 8 },
        ],
      },
    ]
    const repliesByFeed = [
      new TextEncoder().encode('\x1b[?62;1;22c'), // historical DA reply -> must discard
      new TextEncoder().encode('\x1b[1;1R'), // live DSR reply -> must send
    ]
    const f = nativeTerminalSessionsFixture()
    const sessions = new NativeTerminalSessions(f.host, f.current, undefined, policy)
    f.host.feed.mockImplementation(async (_handle, _instance, bytes, afterPrefix) => {
      const idx = feedCall++
      if (idx === 0) await feedGate.promise
      await afterPrefix(bytes.byteLength, idx + 1)
    })
    f.host.drainReplies.mockImplementation(() =>
      Promise.resolve(repliesByFeed[feedCall - 1] ?? new Uint8Array()),
    )
    f.host.drainEffectsProducer.mockImplementation(() =>
      Promise.resolve(
        effectsByFeed[feedCall - 1] ?? {
          droppedEffects: 0,
          semanticGeneration: 2,
          effects: [],
        },
      ),
    )

    const channel = new FakeChannel()
    const wrapper = new SshTmuxAttachmentChannel(
      'att-1',
      channel as unknown as ClientChannel,
      501,
      {
        queryOnCleanClose: () => Promise.resolve({ status: 'absent' }),
        onRelease: () => undefined,
      },
    )
    channel.emit('data', Buffer.from('__HVIR_ATTACH_START__:501:/dev/pts/1\n'))
    await wrapper.handshake
    // Buffer live tmux attach bytes BEFORE hydration completes.
    channel.emit('data', Buffer.from('\x1b[H\x1b[2Jlive-screen'))

    const target = persistentTarget()
    const attachment: PersistentTerminalAttachment = wrapper.promoteToAttachment(
      target,
      {
        title: 'Hydrated Title',
        alternateScreen: false,
        historySize: 10,
        historyLimit: 5000,
        cols: 80,
        rows: 24,
        paneDead: false,
      },
      {
        available: true,
        scrollback: 'old-line-1\nold-line-2\n',
        historyTruncated: false,
      },
    )

    const port: PersistentTerminalPort = {
      probe: vi.fn(),
      create: vi.fn(),
      queryByLaunchOp: vi.fn(),
      queryExact: vi.fn(),
      attach: vi.fn(() => Promise.resolve({ status: 'attached' as const, attachment })),
      terminateExact: vi.fn(),
    }
    const host = {
      hostId: REMOTE_HOST,
      connectionState: 'connected',
      defaultShell: () => Promise.resolve('/bin/sh'),
      persistentTerminals: port,
    } as unknown as ProjectHost

    const supervisor = new PtySupervisor()
    const attachPromise = supervisor.attachPersistent({
      host,
      target,
      provider: plainShellProvider,
      cwd: REMOTE_ROOT,
      workspaceRoot: REMOTE_ROOT,
      ownerId: 1,
      ownerGeneration: 2,
      prepareTerminal: (reservation, signal) =>
        sessions.prepare(reservation, signal, {
          width: 640,
          height: 400,
          backingScale: 1,
        }),
    })

    // Wait until hydration feed has started.
    await vi.waitFor(() => expect(f.host.feed).toHaveBeenCalledTimes(1))

    // During hydration: native session is readonly/inputClosed and PTY writes/resizes fail closed.
    const duringHydration = sessions.get(target.terminalId)
    expect(duringHydration?.readonly).toBe(true)
    expect(duringHydration?.inputClosed).toBe(true)
    expect(() => supervisor.write(target.terminalId, 1, 'blocked', 2)).toThrow(
      'not ready for input',
    )
    await expect(
      supervisor.writeConfirmed(target.terminalId, 1, 'blocked', 2),
    ).rejects.toThrow('not ready for input')
    supervisor.resize(target.terminalId, 1, 100, 40, 2)
    expect(channel.windowCalls).toHaveLength(0)

    // Release hydration feed -> finishes hydration, then subscribes live stream and flushes buffered live bytes.
    feedGate.resolve()
    const outcome = await attachPromise
    expect(outcome.status).toBe('attached')

    await vi.waitFor(() => expect(f.host.drainReplies).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledTimes(1))

    // Historical reply was drained and discarded; ONLY live reply reached remote channel.
    expect(channel.writes).toEqual(['\x1b[1;1R'])

    // Historical OSC 52 was suppressed; ONLY live OSC 52 wrote to clipboard.
    expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith('live-clip')

    // Historical bell & OSC 9 were suppressed; title recovered during hydration; live bell then live title published in order.
    expect(published.map((e) => e.effect)).toEqual([
      { kind: 'title', title: 'Hydrated Title' },
      { kind: 'bell' },
      { kind: 'title', title: 'Live Title' },
    ])
    expect(sessions.get(target.terminalId)?.title).toEqual({
      title: 'Live Title',
      eventSerial: 8,
    })
    expect(sessions.get(target.terminalId)?.cwd).toEqual(
      hostPath(REMOTE_HOST, '/srv/work'),
    )
    expect(sessions.get(target.terminalId)?.readonly).toBe(false)

    // Live user input and resize now succeed on the exact current attachment.
    await supervisor.writeConfirmed(target.terminalId, 1, 'ls\r', 2)
    supervisor.resize(target.terminalId, 1, 100, 40, 2)
    expect(channel.writes).toEqual(['\x1b[1;1R', 'ls\r'])
    expect(channel.windowCalls).toEqual([{ rows: 40, cols: 100 }])

    // Detaching disposes native state and rejects further writes without killing remote tmux.
    channel.close()
    await vi.waitFor(() => expect(f.host.end).toHaveBeenCalledOnce())
    expect(() => supervisor.write(target.terminalId, 1, 'stale', 2)).toThrow()

    supervisor.disposeAll()
  })

  it('consumes bounded SshTmuxAttachmentChannel bursts via PtyTerminalOutput without stalling or exceeding budgets', async () => {
    const channel = new FakeChannel()
    const wrapper = new SshTmuxAttachmentChannel(
      'att-bp',
      channel as unknown as ClientChannel,
      502,
      {
        queryOnCleanClose: () => Promise.resolve({ status: 'absent' }),
        onRelease: () => undefined,
      },
    )
    channel.emit('data', Buffer.from('__HVIR_ATTACH_START__:502:/dev/pts/2\n'))
    await wrapper.handshake
    const attachment = wrapper.promoteToAttachment(
      persistentTarget('term-bp', 'inc-bp'),
      {
        title: '',
        alternateScreen: false,
        historySize: 0,
        historyLimit: 5000,
        cols: 80,
        rows: 24,
        paneDead: false,
      },
      { available: true, scrollback: 'hist-1\n', historyTruncated: false },
    )

    const budget = new PtyTerminalOutputBudget()
    const received: string[] = []
    const chunkGate = deferred<void>()
    let liveCalls = 0
    const output = new PtyTerminalOutput(
      attachment.pty,
      {
        columns: 80,
        rows: 24,
        connect: vi.fn(),
        hydrate: vi.fn(() => Promise.resolve()),
        output: vi.fn(async (decoded: string) => {
          liveCalls += 1
          received.push(decoded)
          if (liveCalls === 1) await chunkGate.promise
        }),
        exited: vi.fn(() => Promise.resolve()),
        failed: vi.fn(),
        dispose: vi.fn(() => Promise.resolve()),
      },
      budget,
    )

    await output.hydrate({ scrollback: 'hist-1\n', title: '', historyTruncated: false })
    attachment.pty.onData((chunk) => output.output(chunk))

    channel.emit('data', Buffer.from('A'.repeat(32 * 1024)))
    expect(channel.paused).toBe(true)
    expect(output.queuedBytes).toBe(32 * 1024)
    expect(budget.queuedBytes).toBe(32 * 1024)

    channel.emit('data', Buffer.from('B'.repeat(32 * 1024)))
    expect(output.queuedBytes).toBe(64 * 1024)

    chunkGate.resolve()
    await vi.waitFor(() => expect(channel.paused).toBe(false))
    expect(output.queuedBytes).toBe(0)
    expect(budget.queuedBytes).toBe(0)
    expect(received.join('')).toBe('A'.repeat(32 * 1024) + 'B'.repeat(32 * 1024))

    await output.dispose()
    attachment.detach()
  })

  it('keeps local terminals isolated with zero hydration or persistentTerminals access', async () => {
    const hydrate = vi.fn(() => Promise.resolve())
    const connect = vi.fn()
    let dataCb: ((data: string) => void) | undefined
    const localPty = {
      pid: 99,
      onData: (cb: (data: string) => void) => {
        dataCb = cb
        return () => undefined
      },
      onExit: () => () => undefined,
      write: vi.fn(),
      writeConfirmed: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      resume: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
    }
    const localHost = {
      hostId: 'local',
      connectionState: 'connected',
      defaultShell: () => Promise.resolve('/bin/sh'),
      spawnPty: vi.fn(() => Promise.resolve(localPty)),
    } as unknown as ProjectHost

    const supervisor = new PtySupervisor()
    const managed = await supervisor.spawn({
      host: localHost,
      provider: plainShellProvider,
      cwd: localPath('/repo'),
      ownerId: 1,
      ownerGeneration: 1,
      prepareTerminal: () =>
        Promise.resolve({
          columns: 80,
          rows: 24,
          connect,
          hydrate,
          output: vi.fn(() => Promise.resolve()),
          exited: vi.fn(() => Promise.resolve()),
          failed: vi.fn(),
          dispose: vi.fn(() => Promise.resolve()),
        }),
    })
    expect(managed.persistent).toBeUndefined()
    expect(hydrate).not.toHaveBeenCalled()
    expect(connect).toHaveBeenCalledWith(expect.anything(), undefined)
    dataCb?.('hello local')
    supervisor.disposeAll()
  })
})

function resolveBuiltNativeEngine():
  | {
      readonly engine: typeof import('@hvir/native-terminal/engine').default
      readonly library: string
    }
  | undefined {
  try {
    const metaPath = resolve('packages/native-terminal/build/development/runtime.json')
    if (!existsSync(metaPath)) return undefined
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      target?: string
      artifact?: string
    }
    if (!meta.target || !meta.artifact) return undefined
    const library = resolve(meta.artifact, nativeTerminalPackageLibrary(meta.target))
    if (!existsSync(library)) return undefined
    const localRequire = createRequire(import.meta.url)
    const engine = localRequire(
      '../packages/native-terminal/engine.js',
    ) as typeof import('@hvir/native-terminal/engine').default
    const probe = engine.open(
      library,
      process.platform === 'linux' ? { presentationMode: 'pixels' } : undefined,
    )
    if (probe.result !== 0 || !probe.host) return undefined
    engine.close(probe.host)
    return { engine, library }
  } catch {
    return undefined
  }
}

const realNative = resolveBuiltNativeEngine()

describe.runIf(Boolean(realNative))(
  'real libghostty engine hydration, effect suppression, scrollback, and live fidelity',
  () => {
    it('hydrates scrollback above viewport, suppresses historical replies/OSC52/bells, preserves Unicode/alt-screen/modes, and honors live events', async () => {
      const { engine, library } = realNative!
      const opened = engine.open(
        library,
        process.platform === 'linux' ? { presentationMode: 'pixels' } : undefined,
      )
      expect(opened.result).toBe(0)
      const nativeHost = opened.host!
      const handles = new Map<string, bigint>()
      const sequences = new Map<string, bigint>()

      const sessionHost = {
        appearanceProducer: () => Promise.resolve(nativeTerminalStatus()),
        prepare: async (_session: unknown, width: number, height: number) => {
          const created = engine.createBegin(nativeHost, width, height)
          if (created.result !== 0 || created.id === undefined) {
            throw new Error(`createBegin failed: ${created.result}`)
          }
          const handle = created.id.toString()
          handles.set(handle, created.id)
          sequences.set(handle, 0n)
          const deadline = Date.now() + 2_000
          while (Date.now() < deadline) {
            const st = engine.inspect(nativeHost, created.id).status
            if (
              st &&
              st.geometry.width === width &&
              st.geometry.height === height &&
              st.geometry.columns > 0
            ) {
              break
            }
            await new Promise((r) => setTimeout(r, 5))
          }
          return handle
        },
        inspectProducer: (handle: string) => {
          const id = handles.get(handle)!
          const inspected = engine.inspect(nativeHost, id)
          const st = inspected.status!
          return Promise.resolve({
            appliedAppearanceSerial: Number(st.appliedAppearanceSerial),
            appearanceFailureSerial: Number(st.appearanceFailureSerial),
            ioAppliedMutation: Number(st.ioAppliedMutation),
            ioAppliedSequence: Number(st.ioAppliedSequence),
            inputFailure: st.inputFailure,
            appliedSequence: Number(st.appliedSequence),
            frameCopies: Number(st.frameCopies),
            geometryFailureSerial: Number(st.geometryFailureSerial),
            replySequence: Number(st.replySequence),
            queuedReplyBytes: st.queuedReplyBytes,
            failure: st.failure,
            closing: st.closing,
            rendererHealth: st.rendererHealth,
            presentationFailure: st.presentationFailure,
            geometry: {
              serial: Number(st.geometry.serial),
              backingScale: st.geometry.backingScale,
              columns: st.geometry.columns,
              rows: st.geometry.rows,
              width: st.geometry.width,
              height: st.geometry.height,
              cellWidth: st.geometry.cellWidth,
              cellHeight: st.geometry.cellHeight,
              contentWidth: st.geometry.contentWidth,
              contentHeight: st.geometry.contentHeight,
              paddingLeft: st.geometry.paddingLeft,
              paddingTop: st.geometry.paddingTop,
            },
          })
        },
        resizeProducer: (
          handle: string,
          _instanceId: string,
          serial: number,
          width: number,
          height: number,
          backingScale: number,
        ) => {
          const id = handles.get(handle)!
          engine.resize(nativeHost, id, BigInt(serial), width, height, backingScale)
          return sessionHost.inspectProducer(handle)
        },
        feed: async (
          handle: string,
          _instanceId: string,
          bytes: Uint8Array,
          afterPrefix: (consumed: number, streamSequence: number) => Promise<void>,
        ) => {
          const id = handles.get(handle)!
          const nextSeq = (sequences.get(handle) ?? 0n) + 1n
          sequences.set(handle, nextSeq)
          const fed = engine.feed(nativeHost, id, nextSeq, bytes)
          if (fed.result !== 0) throw new Error(`feed failed: ${fed.result}`)
          await afterPrefix(fed.consumed ?? bytes.byteLength, Number(nextSeq))
        },
        drainReplies: (handle: string) => {
          const id = handles.get(handle)!
          const drained = engine.drain(nativeHost, id, 64 * 1024)
          return Promise.resolve(
            drained.data ? new Uint8Array(drained.data) : new Uint8Array(),
          )
        },
        drainEffectsProducer: (handle: string) => {
          const id = handles.get(handle)!
          const drained = drainNativeTerminalEffects(() => engine.event(nativeHost, id))
          return Promise.resolve({
            effects: drained.effects,
            droppedEffects: drained.droppedEffects,
            semanticGeneration: drained.semanticGeneration,
          })
        },
        end: (handle: string) => {
          const id = handles.get(handle)
          if (id !== undefined) {
            engine.destroy(nativeHost, id)
            handles.delete(handle)
          }
          return Promise.resolve()
        },
      }

      const clipboard = { writeText: vi.fn() }
      const published: NativeTerminalProductEffect[] = []
      const policy = new NativeTerminalEffectPolicy(clipboard, (_session, effect) => {
        published.push(effect)
      })
      const sessions = new NativeTerminalSessions(
        sessionHost,
        () => true,
        undefined,
        policy,
      )
      const repliesWritten: string[] = []
      try {
        const prepared = await sessions.prepare(
          {
            sessionId: 'real-ssh-1',
            instanceId: 'inst-1',
            ownerId: 1,
            ownerGeneration: 1,
            workspaceRoot: REMOTE_ROOT,
          },
          new AbortController().signal,
          { width: 640, height: 384, backingScale: 1 },
        )
        prepared.connect(
          {
            live: true,
            parsed: () => undefined,
            repliesDispatched: () => undefined,
            writeControl: () => Promise.resolve(),
            writeReply: (bytes) => {
              repliesWritten.push(Buffer.from(bytes).toString('utf8'))
              return Promise.resolve()
            },
          },
          { hydrating: true },
        )

        // Hydrate scrollback containing Unicode, ANSI color, historical OSC 52, BEL, OSC 9, DA, DSR.
        const historicalScrollback = [
          '\x1b[38;2;255;120;0mHYDRATED_HISTORY_ALPHA_é🙂\x1b[0m',
          'HYDRATED_HISTORY_WRAPPED_' + 'W'.repeat(100),
          // Historical side effects embedded in scrollback:
          `\x1b]52;c;${Buffer.from('stale-clipboard').toString('base64')}\x07\x07\x1b]9;stale-note\x07\x1b[c\x1b[6n`,
          'HYDRATED_HISTORY_TAIL',
        ].join('\n')

        await prepared.hydrate!({
          scrollback: historicalScrollback + '\n',
          title: 'Disconnected Agent Title',
          historyTruncated: false,
        })

        // Verify ALL historical side effects and replies were suppressed/discarded!
        expect(repliesWritten).toEqual([])
        expect(clipboard.writeText).not.toHaveBeenCalled()
        expect(published.some((e) => e.effect.kind === 'bell')).toBe(false)
        expect(sessions.get('real-ssh-1')?.title?.title).toBe('Disconnected Agent Title')

        // Now live `tmux attach-session` repaints viewport (\x1b[H\x1b[2J) + live screen + live DA + live OSC 52 write + OSC 52 read + live BEL + live title + bracketed paste mode.
        const liveRepaint =
          '\x1b[H\x1b[2J' +
          'LIVE_VIEWPORT_LINE_1\r\n' +
          'LIVE_VIEWPORT_LINE_2\r\n' +
          '\x1b[?2004h' +
          '\x1b[c' +
          `\x1b]52;c;${Buffer.from('fresh-live-clip').toString('base64')}\x07` +
          '\x1b]52;c;?\x07' +
          '\x07' +
          '\x1b]2;Live Updated Title\x07'

        await prepared.output(liveRepaint)

        // Live DA reply WAS sent; OSC 52 read produced no clipboard disclosure.
        expect(repliesWritten.join('')).toContain('\x1b[?')
        expect(repliesWritten.join('')).not.toContain('fresh-live-clip')

        // Live OSC 52 write & live bell & live title succeeded.
        expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith('fresh-live-clip')
        expect(published.some((e) => e.effect.kind === 'bell')).toBe(true)
        expect(sessions.get('real-ssh-1')?.title?.title).toBe('Live Updated Title')

        // Real libghostty viewport contains LIVE screen, NOT historical lines overwritten on screen.
        const nativeId = handles.get(sessions.get('real-ssh-1')!.handle)!
        const viewportText = engine
          .read(nativeHost, nativeId, 64 * 1024)
          .data!.toString('utf8')
        expect(viewportText).toContain('LIVE_VIEWPORT_LINE_1')
        expect(viewportText).toContain('LIVE_VIEWPORT_LINE_2')

        // Real libghostty scrollback search finds hydrated history strictly preserved above viewport!
        const searchCount = (needle: string): number => {
          const query = engine.queryBegin(nativeHost, nativeId, needle, true)
          expect(query.result).toBe(0)
          try {
            let status = engine.queryStep(nativeHost, nativeId, query.query!)
            for (let i = 0; i < 50 && status.status !== 2; i++) {
              status = engine.queryStep(nativeHost, nativeId, query.query!)
            }
            return status.count
          } finally {
            engine.queryClose(nativeHost, nativeId, query.query!)
          }
        }
        expect(searchCount('HYDRATED_HISTORY_ALPHA_é🙂')).toBe(1)
        expect(searchCount('HYDRATED_HISTORY_TAIL')).toBe(1)
        expect(searchCount('LIVE_VIEWPORT_LINE_1')).toBe(1)

        // Bracketed paste mode enabled on live attachment wraps pasted text with \x1b[200~...\x1b[201~.
        const pasteInput = engine.input(nativeHost, nativeId, {
          kind: 'paste',
          text: 'hello paste',
        })
        expect(pasteInput.result).toBe(0)
        expect(pasteInput.data?.toString('utf8')).toBe('\x1b[200~hello paste\x1b[201~')

        // Alternate-screen TUI repaint (e.g. inner app with smcup@:rmcup@ on outer tmux) and return
        // preserves the hydrated normal-screen scrollback above the viewport.
        await prepared.output('\x1b[H\x1b[2JALT_SCREEN_TUI_FRAME')
        expect(
          engine.read(nativeHost, nativeId, 64 * 1024).data!.toString('utf8'),
        ).toContain('ALT_SCREEN_TUI_FRAME')
        expect(searchCount('HYDRATED_HISTORY_ALPHA_é🙂')).toBe(1)
        expect(searchCount('HYDRATED_HISTORY_TAIL')).toBe(1)

        // Kitty CSI-u Shift+Enter encoding works after live attachment.
        await prepared.output('\x1b[>1u')
        const shiftEnter = engine.input(
          nativeHost,
          nativeId,
          nativeTerminalKeyOperation({
            key: 58,
            modifiers: 1,
            action: 1,
            text: '',
          }),
        )
        expect(shiftEnter.result).toBe(0)
        expect(shiftEnter.data?.toString('utf8')).toBe('\x1b[13;2u')

        await prepared.dispose()
      } finally {
        engine.close(nativeHost)
      }
    })
  },
)
