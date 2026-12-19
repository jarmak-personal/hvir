import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { setImmediate as nextTurn } from 'node:timers/promises'

import type { Client, ClientChannel } from 'ssh2'
import { describe, expect, it, vi } from 'vitest'

import {
  HarnessTelemetryHub,
  type HarnessTelemetrySubscription,
} from '../src/main/harness/harness-telemetry-hub'
import {
  asHarnessProviderId,
  contextHarnessSnapshot,
  type HarnessTelemetry,
} from '../src/shared'
import { createTestSshHost } from './ssh-host-test-fixture'

// Use ssh2's real Channel and ChannelManager classes; only the immediate protocol
// sink is fake so window exhaustion, socket-loss cleanup, and channel close stay real.
const requireSsh2 = createRequire(import.meta.url)
const { Channel, MAX_WINDOW, PACKET_SIZE } = requireSsh2('ssh2/lib/Channel.js') as {
  Channel: new (
    client: unknown,
    info: {
      type: string
      incoming: { id: number; window: number; packetSize: number; state: string }
      outgoing: { id: number; window: number; packetSize: number; state: string }
    },
    opts?: { allowHalfOpen?: boolean },
  ) => RealSsh2Channel
  MAX_WINDOW: number
  PACKET_SIZE: number
}
const { ChannelManager } = requireSsh2('ssh2/lib/utils.js') as {
  ChannelManager: new (client: unknown) => {
    add(channel: unknown): number
    cleanup(error: Error): void
  }
}

interface RealSsh2Channel extends ClientChannel {
  incoming: { id: number; window: number; packetSize: number; state: string }
  outgoing: { id: number; window: number; packetSize: number; state: string }
  _chunkcb?: (error?: Error | null) => void
  _exit: { code?: number | null; signal?: string | null }
}

interface ControlledSshClient {
  readonly client: Client
  readonly protocol: {
    readonly channelData: ReturnType<typeof vi.fn>
    readonly channelEOF: ReturnType<typeof vi.fn>
    readonly channelClose: ReturnType<typeof vi.fn>
    readonly channelWindowAdjust: ReturnType<typeof vi.fn>
  }
  readonly exec: ReturnType<typeof vi.fn>
  openRealChannel(options?: { outgoingWindow?: number }): RealSsh2Channel
  dropSocket(error?: Error): void
}

describe('SshHost exec and telemetry stream lifecycle', () => {
  it('settles a window-stalled SSH streaming write exactly once on socket-loss cleanup', async () => {
    const ssh = createControlledClient()
    const channel = ssh.openRealChannel({ outgoingWindow: 0 })
    ssh.exec.mockImplementationOnce(
      (_command: string, done: (error: Error | undefined, value: unknown) => void) =>
        done(undefined, channel),
    )
    const host = await connectedHost(ssh.client)
    try {
      const stream = host.execStream('cat', [], { keepStdinOpen: true })
      const writing = observe(stream.write('blocked payload'))
      await vi.waitFor(() => expect(channel._chunkcb).toBeTypeOf('function'))

      ssh.dropSocket()

      const outcome = await writing.promise
      expect('error' in outcome && outcome.error instanceof Error).toBe(true)
      stream.dispose()
      channel._chunkcb?.()
      await nextTurn()
      expect(writing.settled).toHaveBeenCalledOnce()
    } finally {
      await host.dispose()
    }
  })

  it('settles pending SSH streaming write and end operations once on error, close, or disposal', async () => {
    for (const trigger of ['error', 'close', 'dispose'] as const) {
      const ssh = createControlledClient()
      const channel = ssh.openRealChannel({ outgoingWindow: 0 })
      ssh.exec.mockImplementationOnce(
        (_command: string, done: (error: Error | undefined, value: unknown) => void) =>
          done(undefined, channel),
      )
      const host = await connectedHost(ssh.client)
      try {
        const stream = host.execStream('cat', [], { keepStdinOpen: true })
        const errors: Error[] = []
        stream.onError((error) => errors.push(error))
        const writing = observe(stream.write('first'))
        const ending = observe(stream.end('final'))
        await vi.waitFor(() => expect(channel._chunkcb).toBeTypeOf('function'))

        if (trigger === 'error') {
          channel.emit('error', new Error('channel write error'))
        } else if (trigger === 'close') {
          ssh.dropSocket()
        } else {
          stream.dispose()
        }

        const [writeOutcome, endOutcome] = await Promise.all([
          writing.promise,
          ending.promise,
        ])
        expect('error' in writeOutcome && writeOutcome.error instanceof Error).toBe(true)
        expect('error' in endOutcome && endOutcome.error instanceof Error).toBe(true)
        if (trigger === 'error') {
          expect(errors).toHaveLength(1)
          expect(errors[0]?.message).toBe('channel write error')
        }

        ssh.dropSocket()
        stream.dispose()
        channel._chunkcb?.()
        await nextTurn()
        expect(writing.settled).toHaveBeenCalledOnce()
        expect(ending.settled).toHaveBeenCalledOnce()
      } finally {
        await host.dispose()
      }
    }
  })

  it('reconciles a replacement telemetry helper after a stalled SSH write closes on socket loss', async () => {
    const ssh = createControlledClient()
    const firstChannel = ssh.openRealChannel({ outgoingWindow: 0 })
    let secondChannel: RealSsh2Channel | undefined
    const epochs: string[] = []
    const secondWrites: string[] = []
    ssh.protocol.channelData.mockImplementation((id: number, data: Buffer) => {
      if (secondChannel && id === secondChannel.outgoing.id) {
        secondWrites.push(data.toString('utf8'))
      }
    })
    ssh.exec
      .mockImplementationOnce(
        (command: string, done: (error: Error | undefined, value: unknown) => void) => {
          epochs.push(extractTelemetryEpoch(command))
          done(undefined, firstChannel)
        },
      )
      .mockImplementationOnce(
        (command: string, done: (error: Error | undefined, value: unknown) => void) => {
          epochs.push(extractTelemetryEpoch(command))
          secondChannel = ssh.openRealChannel({ outgoingWindow: MAX_WINDOW })
          done(undefined, secondChannel)
        },
      )

    const host = await connectedHost(ssh.client)
    const hub = new HarnessTelemetryHub(host, {
      providerId: 'ssh-test',
      remoteScript: 'ssh-helper',
      parse: (record) => {
        const value = JSON.parse(record) as { used: number }
        return contextHarnessSnapshot({
          providerId: asHarnessProviderId('ssh-test'),
          provenance: 'ssh-test fixture',
          context: { usedTokens: value.used },
          observedAt: 1,
        })
      },
    })
    const emitted: Array<HarnessTelemetry | undefined> = []
    const subscriptionId = '00000000-0000-4000-8000-000000000001'
    const sessionId = '00000000-0000-4000-8000-000000000002'
    const sub: HarnessTelemetrySubscription = {
      subscriptionId,
      sessionId,
      resource: '/remote/session.jsonl',
      signal: new AbortController().signal,
      emit: (value) => emitted.push(value),
    }

    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const stop = hub.subscribe(sub)
    try {
      await vi.waitFor(() => expect(firstChannel._chunkcb).toBeTypeOf('function'))
      ssh.dropSocket()

      await vi.waitFor(() => expect(secondWrites.join('')).toContain('R\t2\t1\n'), {
        timeout: 3_000,
      })
      const snapshotText = secondWrites.join('')
      expect(snapshotText).toContain(`S\t2\t${subscriptionId}\t${sessionId}\t`)

      const payload = Buffer.from(JSON.stringify({ used: 42 }), 'utf8').toString('base64')
      secondChannel!.push(
        Buffer.from(`E\t${epochs[1]}\t2\t${subscriptionId}\t${sessionId}\t${payload}\n`),
      )

      await vi.waitFor(() =>
        expect(emitted.at(-1)?.facets.context).toEqual({
          status: 'available',
          value: { usedTokens: 42 },
        }),
      )
      expect(warning).toHaveBeenCalledOnce()
    } finally {
      void stop()
      warning.mockRestore()
      secondChannel?.push(null)
      secondChannel?.emit('close')
      await host.dispose()
    }
  })

  it('rejects cancelled SSH exec during channel acquisition, releases admission, and closes a late channel', async () => {
    const ssh = createControlledClient()
    let completeFirstOpen!: (error: Error | undefined, value: unknown) => void
    const secondChannel = ssh.openRealChannel({ outgoingWindow: MAX_WINDOW })
    ssh.exec
      .mockImplementationOnce(
        (_command: string, done: (error: Error | undefined, value: unknown) => void) => {
          completeFirstOpen = done
        },
      )
      .mockImplementationOnce(
        (_command: string, done: (error: Error | undefined, value: unknown) => void) => {
          done(undefined, secondChannel)
          setImmediate(() => {
            secondChannel.push(Buffer.from('admitted'))
            secondChannel.emit('exit', 0)
            secondChannel.push(null)
            secondChannel.emit('close')
          })
        },
      )
    const host = await connectedHost(ssh.client, { maxConcurrentExecs: 1 })
    try {
      const controller = new AbortController()
      const firstExec = observe(
        host.exec('echo', ['cancelled'], { signal: controller.signal }),
      )
      await vi.waitFor(() => expect(completeFirstOpen).toBeTypeOf('function'))

      // A second buffered exec waits behind the single admission slot.
      const secondExec = host.exec('echo', ['admitted'])
      await nextTurn()
      expect(ssh.exec).toHaveBeenCalledTimes(1)

      controller.abort()

      // First exec rejects immediately without waiting for the channel-open callback,
      // and releasing its buffered exec slot unblocks the queued second exec.
      await expect(firstExec.promise).resolves.toMatchObject({
        error: { name: 'AbortError' },
      })
      await expect(secondExec).resolves.toMatchObject({ code: 0, stdout: 'admitted' })
      expect(host.transportDiagnostics()).toEqual([
        expect.objectContaining({ channels: 0, pendingChannels: 0 }),
      ])

      // Deliver a late channel that completes with exit code 0; it must be closed
      // and cannot change the cancelled result or leak an unhandled error.
      const lateChannel = ssh.openRealChannel({ outgoingWindow: MAX_WINDOW })
      completeFirstOpen(undefined, lateChannel)
      await nextTurn()

      expect(ssh.protocol.channelClose).toHaveBeenCalledWith(lateChannel.outgoing.id)
      expect(() =>
        lateChannel.emit('error', new Error('late channel failure')),
      ).not.toThrow()
      lateChannel.emit('exit', 0)
      lateChannel.push(null)
      lateChannel.emit('close')
      await nextTurn()
      expect(firstExec.settled).toHaveBeenCalledOnce()
      expect(host.transportDiagnostics()).toEqual([
        expect.objectContaining({ channels: 0, pendingChannels: 0 }),
      ])
    } finally {
      await host.dispose()
    }
  })

  it('aborts SSH execStream during channel acquisition and closes a late channel', async () => {
    const ssh = createControlledClient()
    let completeOpen!: (error: Error | undefined, value: unknown) => void
    ssh.exec.mockImplementationOnce(
      (_command: string, done: (error: Error | undefined, value: unknown) => void) => {
        completeOpen = done
      },
    )
    const host = await connectedHost(ssh.client)
    try {
      const controller = new AbortController()
      const stream = host.execStream('cat', [], {
        keepStdinOpen: true,
        signal: controller.signal,
      })
      const errors: Error[] = []
      stream.onError((error) => errors.push(error))
      const writing = observe(stream.write('never-sent'))
      await vi.waitFor(() => expect(completeOpen).toBeTypeOf('function'))

      controller.abort()

      await expect(writing.promise).resolves.toMatchObject({
        error: { name: 'AbortError' },
      })
      expect(errors).toHaveLength(1)
      expect(errors[0]?.name).toBe('AbortError')

      const lateChannel = ssh.openRealChannel({ outgoingWindow: MAX_WINDOW })
      completeOpen(undefined, lateChannel)
      await nextTurn()
      expect(ssh.protocol.channelClose).toHaveBeenCalledWith(lateChannel.outgoing.id)
      stream.dispose()
    } finally {
      await host.dispose()
    }
  })

  it('delivers streaming stdin and EOF cleanly over a healthy real ssh2 channel', async () => {
    const ssh = createControlledClient()
    const channel = ssh.openRealChannel({ outgoingWindow: MAX_WINDOW })
    const written: string[] = []
    ssh.protocol.channelData.mockImplementation((id: number, data: Buffer) => {
      if (id === channel.outgoing.id) written.push(data.toString('utf8'))
    })
    ssh.exec.mockImplementationOnce(
      (_command: string, done: (error: Error | undefined, value: unknown) => void) =>
        done(undefined, channel),
    )
    const host = await connectedHost(ssh.client)
    try {
      const stream = host.execStream('cat', [], { keepStdinOpen: true })
      await stream.write('hello ')
      await stream.end('world')

      expect(written.join('')).toBe('hello world')
      expect(ssh.protocol.channelEOF).toHaveBeenCalledWith(channel.outgoing.id)

      const exited = new Promise<{ code: number | null; signal: string | null }>(
        (resolve) => stream.onExit(resolve),
      )
      channel.emit('exit', 0)
      channel.push(null)
      channel.emit('close')
      await expect(exited).resolves.toEqual({ code: 0, signal: null })
      stream.dispose()
    } finally {
      await host.dispose()
    }
  })
})

function createControlledClient(): ControlledSshClient {
  const protocol = {
    channelData: vi.fn(),
    channelEOF: vi.fn(),
    channelClose: vi.fn(),
    channelWindowAdjust: vi.fn(),
  }
  const emitter = new EventEmitter()
  const exec = vi.fn()
  const rawClient = Object.assign(emitter, {
    _protocol: protocol,
    connect: vi.fn(() => queueMicrotask(() => emitter.emit('ready'))),
    end: vi.fn(() => emitter.emit('close')),
    destroy: vi.fn(() => emitter.emit('close')),
    exec,
  })
  const chanMgr = new ChannelManager(rawClient)
  Object.assign(rawClient, { _chanMgr: chanMgr })
  let nextOutgoingId = 100
  return {
    client: rawClient as unknown as Client,
    protocol,
    exec,
    openRealChannel(options = {}) {
      const outgoingId = nextOutgoingId++
      const info = {
        type: 'session',
        incoming: {
          id: 0,
          window: MAX_WINDOW,
          packetSize: PACKET_SIZE,
          state: 'open',
        },
        outgoing: {
          id: outgoingId,
          window: options.outgoingWindow ?? MAX_WINDOW,
          packetSize: PACKET_SIZE,
          state: 'open',
        },
      }
      const channel = new Channel(rawClient, info)
      channel.subtype = 'exec'
      info.incoming.id = chanMgr.add(channel)
      return channel
    },
    dropSocket(error = new Error('No response from server')) {
      chanMgr.cleanup(error)
    },
  }
}

async function connectedHost(
  client: Client,
  options: { maxConcurrentExecs?: number } = {},
) {
  const host = createTestSshHost({
    config: {
      alias: 'ssh:exec-lifecycle',
      hostname: 'test.invalid',
      user: 'test',
      port: 22,
      identityFiles: [],
    },
    prompter: { prompt: () => Promise.resolve(undefined) },
    clientFactory: () => client,
    maxConcurrentExecs: options.maxConcurrentExecs,
  })
  const probe = vi.spyOn(host, 'exec').mockResolvedValueOnce({
    code: 1,
    signal: null,
    stdout: '',
    stderr: '',
  })
  await host.connect()
  probe.mockRestore()
  return host
}

function extractTelemetryEpoch(command: string): string {
  const match = command.match(
    /'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'\s*$/i,
  )
  if (!match?.[1]) throw new Error(`Expected telemetry epoch in command: ${command}`)
  return match[1]
}

function observe<T>(operation: Promise<T>) {
  const settled = vi.fn()
  const promise = operation.then(
    (value) => {
      settled()
      return { value }
    },
    (error: unknown) => {
      settled()
      return { error }
    },
  )
  return { promise, settled }
}
