import { EventEmitter } from 'node:events'
import { frame, status } from './fixtures/native-terminal-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runNativeTerminalHost } from '../src/workers/native-terminal-runtime'
import type { NativeTerminalHostMessage } from '../src/shared/native-terminal'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<(...args: unknown[]) => unknown>(),
  sendFrame: vi.fn<(...args: unknown[]) => Promise<void>>(),
}))
vi.mock('node:worker_threads', () => ({
  Worker: function (...args: unknown[]) {
    return mocks.spawn(...args)
  },
}))
vi.mock('@hvir/native-terminal/resource', () => ({
  default: { sendFrame: mocks.sendFrame },
}))
interface Call {
  id: number
  operation: string
  args: unknown[]
}
class Engine extends EventEmitter {
  readonly calls: Call[] = []
  postMessage(call: Call): void {
    this.calls.push(structuredClone(call))
  }
}
class Port extends EventEmitter {
  readonly messages: NativeTerminalHostMessage[] = []
  postMessage(message: NativeTerminalHostMessage): void {
    this.messages.push(structuredClone(message))
  }
  send(id: number, command: unknown, epoch = 'epoch'): void {
    this.emit('message', { data: { kind: 'request', epoch, id, command } })
  }
  cancel(id: number): void {
    this.emit('message', { data: { kind: 'cancel', epoch: 'epoch', id } })
  }
  result(id: number) {
    return this.messages.find((message) => message.kind === 'result' && message.id === id)
  }
}
class UtilityExit extends Error {}
let engine: Engine
let port: Port
let exited: boolean
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}
function last(): Call {
  return engine.calls.at(-1)!
}
async function complete(value: unknown, call = last()): Promise<void> {
  engine.emit('message', { id: call.id, value })
  await flush()
}
async function create(): Promise<void> {
  port.send(1, { kind: 'create', width: 800, height: 600 })
  expect(last().operation).toBe('create')
  await complete({ result: 0, id: 7n })
  expect(last()).toMatchObject({ operation: 'inspect', args: ['7'] })
  await complete({ result: 0, status: status() })
  expect(port.result(1)).toMatchObject({ ok: true, value: { state: '7' } })
}
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('__dirname', '/native-worker')
  engine = new Engine()
  port = new Port()
  exited = false
  mocks.spawn.mockReturnValue(engine)
  mocks.sendFrame.mockResolvedValue(undefined)
  vi.spyOn(process, 'exit').mockImplementation((): never => {
    exited = true
    throw new UtilityExit()
  })
  runNativeTerminalHost(port, {
    epoch: 'epoch',
    library: '/trusted/libghostty',
    resourceAddress: '/private/resource',
    mainPid: 456,
  })
  engine.emit('message', { kind: 'ready' })
})
afterEach(async () => {
  if (!exited) expect(() => engine.emit('exit', 0)).toThrow(UtilityExit)
  await flush()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('native utility owner', () => {
  it('relays a bounded frame wakeup only from an engine that negotiated notifications', async () => {
    engine.emit('message', { kind: 'frame-ready' })
    expect(port.messages).toEqual([{ kind: 'ready', epoch: 'epoch', pid: process.pid }])

    const notifyingEngine = new Engine()
    const notifyingPort = new Port()
    mocks.spawn.mockReturnValueOnce(notifyingEngine)
    runNativeTerminalHost(notifyingPort, {
      epoch: 'notifying',
      library: '/trusted/libghostty',
      resourceAddress: '/private/resource',
      mainPid: 456,
    })
    notifyingEngine.emit('message', { kind: 'ready', frameNotifications: true })
    expect(notifyingPort.messages[0]).toMatchObject({
      kind: 'ready',
      frameNotifications: true,
    })

    notifyingEngine.emit('message', { kind: 'frame-ready' })
    notifyingEngine.emit('message', { kind: 'frame-ready' })
    notifyingEngine.emit('message', { kind: 'frame-ready' })
    expect(notifyingPort.messages.slice(1)).toEqual([
      { kind: 'frame-ready', epoch: 'notifying' },
    ])
    await vi.advanceTimersByTimeAsync(8)
    expect(notifyingPort.messages.slice(1)).toEqual([
      { kind: 'frame-ready', epoch: 'notifying' },
      { kind: 'frame-ready', epoch: 'notifying' },
    ])
  })

  it('keeps late selection cleanup owned through known-unsent BUSY before cancellation', async () => {
    await create()
    port.send(2, {
      kind: 'selection',
      state: '7',
      operation: {
        kind: 'begin',
        selectionSerial: 7,
        context: { screen: 0, geometrySerial: 1 },
      },
    })
    port.cancel(2)
    await complete({ result: 0, cursor: 71n })
    expect(last()).toMatchObject({
      operation: 'selection',
      args: ['7', { kind: 'close', cursor: '71' }],
    })
    await complete({ result: 6, stale: false })
    expect(port.result(2)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(last()).toMatchObject({
      operation: 'selection',
      args: ['7', { kind: 'close', cursor: '71' }],
    })
    await complete({ result: 0 })
    expect(exited).toBe(false)
    expect(port.result(2)).toMatchObject({ ok: false, error: 'cancelled' })
    expect(engine.calls.filter((call) => call.operation === 'selection')).toHaveLength(3)
  })
  it('closes the exact late selection cursor after state destruction and keeps another state usable', async () => {
    await create()
    port.send(2, { kind: 'create', width: 800, height: 600 })
    await complete({ result: 0, id: 9n })
    await complete({ result: 0, status: status() })
    port.send(3, {
      kind: 'selection',
      state: '7',
      operation: {
        kind: 'begin',
        selectionSerial: 7,
        context: { screen: 0, geometrySerial: 1 },
      },
    })
    const acquisition = last()
    port.cancel(3)
    port.send(4, { kind: 'destroy', state: '7' })
    await complete({ result: 0, cursor: 71n }, acquisition)
    expect(last()).toMatchObject({ operation: 'destroy', args: ['7'] })
    await complete({ result: 0 })
    expect(port.result(4)).toMatchObject({ ok: true })
    expect(last()).toMatchObject({
      operation: 'selection',
      args: ['7', { kind: 'close', cursor: '71' }],
    })
    // extract_close returns OK after that exact state's Surface is destroyed.
    await complete({ result: 0 })
    expect(port.result(3)).toMatchObject({ ok: false, error: 'cancelled' })
    expect(exited).toBe(false)
    port.send(5, { kind: 'feed', state: '9', sequence: 1, bytes: Uint8Array.of(65) })
    expect(last()).toMatchObject({ operation: 'feed', args: ['9', 1, Uint8Array.of(65)] })
    await complete({ result: 0 })
    expect(port.result(5)).toMatchObject({ ok: true })
    expect(engine.calls.filter((call) => call.operation === 'selection')).toEqual([
      acquisition,
      expect.objectContaining({ args: ['7', { kind: 'close', cursor: '71' }] }),
    ])
  })
  it('keeps ordinary no-resource selection refusal nonfatal', async () => {
    await create()
    port.send(2, {
      kind: 'selection',
      state: '7',
      operation: {
        kind: 'begin',
        selectionSerial: 7,
        context: { screen: 0, geometrySerial: 1 },
      },
    })
    await complete({ result: 7, stale: false, cursor: 0n })
    expect(port.result(2)).toMatchObject({
      ok: true,
      value: { unavailable: 7, stale: false },
    })
    expect(exited).toBe(false)
    port.send(3, { kind: 'feed', state: '7', sequence: 1, bytes: Uint8Array.of(65) })
    await complete({ result: 0 })
    expect(port.result(3)).toMatchObject({ ok: true })
    expect(engine.calls.filter((call) => call.operation === 'selection')).toHaveLength(1)
  })
  it.each([false, true])(
    'fences only unprovable late selection cleanup (refused=%s)',
    async (refused) => {
      await create()
      port.send(2, {
        kind: 'selection',
        state: '7',
        operation: {
          kind: 'begin',
          selectionSerial: 7,
          context: { screen: 0, geometrySerial: 1 },
        },
      })
      port.cancel(2)
      await complete({ result: 0, cursor: 71n })
      expect(last()).toMatchObject({
        operation: 'selection',
        args: ['7', { kind: 'close', cursor: '71' }],
      })
      await complete({ result: refused ? 7 : 0 })
      expect(exited).toBe(refused)
      if (!refused) {
        expect(port.result(2)).toMatchObject({ ok: false, error: 'cancelled' })
        port.send(3, { kind: 'feed', state: '7', sequence: 1, bytes: Uint8Array.of(65) })
        await complete({ result: 0 })
        expect(port.result(3)).toMatchObject({ ok: true })
      }
      expect(engine.calls.filter((call) => call.operation === 'selection')).toHaveLength(
        2,
      )
    },
  )
  it('accepts idempotent late query cleanup after destroying its state and keeps another state usable', async () => {
    await create()
    port.send(2, { kind: 'create', width: 800, height: 600 })
    await complete({ result: 0, id: 9n })
    expect(last()).toMatchObject({ operation: 'inspect', args: ['9'] })
    await complete({ result: 0, status: status() })
    expect(port.result(2)).toMatchObject({ ok: true, value: { state: '9' } })

    port.send(3, {
      kind: 'query',
      state: '7',
      operation: { kind: 'query-begin', text: 'hit', caseSensitive: false },
    })
    const acquisition = last()
    port.cancel(3)
    port.send(4, { kind: 'destroy', state: '7' })
    await complete({ result: 0, query: 71n }, acquisition)
    expect(last()).toMatchObject({ operation: 'destroy', args: ['7'] })
    await complete({ result: 0 })
    expect(port.result(4)).toMatchObject({ ok: true, value: { result: 0 } })
    expect(last()).toMatchObject({
      operation: 'query',
      args: ['7', { kind: 'query-close', query: '71' }],
    })
    // The native close contract returns OK when destruction already removed
    // this Surface; cleanup still targets the original acquired identity.
    await complete({ result: 0 })
    expect(port.result(3)).toMatchObject({ ok: false, error: 'cancelled' })
    expect(exited).toBe(false)

    port.send(5, { kind: 'feed', state: '9', sequence: 1, bytes: Uint8Array.of(65) })
    expect(last()).toMatchObject({ operation: 'feed', args: ['9', 1, Uint8Array.of(65)] })
    await complete({ result: 0, consumed: 1 })
    expect(port.result(5)).toMatchObject({ ok: true, value: 1 })
    expect(exited).toBe(false)
    expect(engine.calls.filter((call) => call.operation === 'query')).toEqual([
      acquisition,
      expect.objectContaining({ args: ['7', { kind: 'query-close', query: '71' }] }),
    ])
  })
  it('keeps physical late-query cleanup owned through BUSY before ordinary cancellation', async () => {
    await create()
    port.send(2, {
      kind: 'query',
      state: '7',
      operation: { kind: 'query-begin', text: 'hit', caseSensitive: false },
    })
    port.cancel(2)
    await complete({ result: 0, query: 71n })
    expect(last()).toMatchObject({
      operation: 'query',
      args: ['7', { kind: 'query-close', query: '71' }],
    })
    await complete({ result: 6, stale: false })
    await vi.advanceTimersByTimeAsync(1)
    expect(last()).toMatchObject({
      operation: 'query',
      args: ['7', { kind: 'query-close', query: '71' }],
    })
    await complete({ result: 0 })
    expect(exited).toBe(false)
    expect(port.result(2)).toMatchObject({ ok: false, error: 'cancelled' })
    expect(engine.calls.filter((call) => call.operation === 'query')).toHaveLength(3)
  })
  it.each([
    [6, true],
    [7, false],
  ] as const)(
    'fences the host when late physical cleanup is unprovable (%s/stale=%s)',
    async (result, stale) => {
      await create()
      port.send(2, {
        kind: 'query',
        state: '7',
        operation: { kind: 'query-begin', text: 'hit', caseSensitive: false },
      })
      port.cancel(2)
      await complete({ result: 0, query: 71n })
      expect(last()).toMatchObject({
        operation: 'query',
        args: ['7', { kind: 'query-close', query: '71' }],
      })
      await complete({ result, stale })
      expect(exited).toBe(true)
      expect(vi.spyOn(process, 'exit')).toHaveBeenCalledWith(1)
      expect(engine.calls.filter((call) => call.operation === 'query')).toHaveLength(2)
    },
  )
  it('does not fence the host for ordinary query allocation refusal with no acquisition', async () => {
    await create()
    port.send(2, {
      kind: 'query',
      state: '7',
      operation: { kind: 'query-begin', text: 'hit', caseSensitive: false },
    })
    await complete({ result: 7, stale: false })
    expect(exited).toBe(false)
    expect(port.result(2)).toMatchObject({
      ok: true,
      value: { unavailable: 7, stale: false },
    })
    expect(engine.calls.filter((call) => call.operation === 'query')).toHaveLength(1)
  })
  it('admits a closed selection command through the real utility request boundary', async () => {
    const operation = {
      kind: 'command',
      action: 'state',
      context: { screen: 1, geometrySerial: 3 },
    }
    port.send(1, { kind: 'selection', state: '7', operation })
    expect(last()).toMatchObject({ operation: 'selection', args: ['7', operation] })
    await complete({
      result: 0,
      stale: false,
      hasSelection: false,
      selectionSerial: 0n,
      screen: 1,
      geometrySerial: 3n,
      requestedMutation: 0n,
    })
    expect(port.result(1)).toMatchObject({
      ok: true,
      value: { hasSelection: false, screen: 1, geometrySerial: 3 },
    })
    expect(() =>
      port.send(2, {
        kind: 'selection',
        state: '7',
        operation: { ...operation, context: { ...operation.context, extra: true } },
      }),
    ).toThrow(UtilityExit)
  })
  it.each([
    { observed: 3n, failure: 0, expected: 3 },
    { observed: 2n, failure: 0, expected: undefined },
    { observed: 3n, failure: 1, expected: undefined },
  ])('returns an applied key mutation only with matching producer proof ($observed,$failure)', async ({
    observed,
    failure,
    expected,
  }) => {
    port.send(1, {
      kind: 'input',
      state: '7',
      readOnly: false,
      input: {
        kind: 'key',
        key: 0,
        modifiers: 0,
        consumedModifiers: 0,
        action: 1,
        text: 'a',
        unshiftedCodepoint: 0,
        composing: false,
        optionAsAlt: false,
      },
    })
    expect(last().operation).toBe('input')
    await complete({
      result: 0,
      requestedMutation: 3n,
      capacity: 1,
      data: Uint8Array.of(97),
      source: 'user',
    })
    expect(last()).toMatchObject({ operation: 'inspect', args: ['7'] })
    expect(port.result(1)).toBeUndefined()
    await complete({
      result: 0,
      status: { ...status(), ioAppliedMutation: observed, inputFailure: failure },
    })
    const result = port.result(1)
    expect(result).toMatchObject({
      ok: true,
      value: { requestedMutation: 3, bytes: Uint8Array.of(97) },
    })
    if (result?.kind !== 'result' || !result.ok) throw new Error('Expected key result')
    expect((result.value as { appliedMutation?: number }).appliedMutation).toEqual(expected)
  })

  it('reports only premutation native capacity refusal as recoverable admission', async () => {
    port.send(1, {
      kind: 'input',
      state: '7',
      readOnly: false,
      input: {
        kind: 'wheel',
        x: 1,
        y: 2,
        deltaX: 0,
        deltaY: 1,
        precision: true,
        modifiers: 0,
      },
    })
    await complete({ result: 6, requestedMutation: 0n })
    expect(port.result(1)).toMatchObject({ ok: false, error: 'native-admission-bound' })
    port.send(2, { kind: 'input', state: '7', readOnly: false, input: { kind: 'caret' } })
    await complete({ result: 6, requestedMutation: 0n })
    expect(port.result(2)).toMatchObject({ ok: true, value: { busy: true } })
    port.send(3, {
      kind: 'input',
      state: '7',
      readOnly: false,
      input: { kind: 'focus', focused: true },
    })
    await complete({ result: 6, requestedMutation: 1n })
    expect(port.result(3)).toMatchObject({ ok: false, error: 'native-operation-failed' })
  })

  it('forwards validated Linux initialization before any engine work', () => {
    const linux = {
      device: { kind: 'default' as const },
      presentationMode: 'pixels' as const,
    }
    runNativeTerminalHost(new Port(), {
      epoch: 'other',
      library: '/trusted/libghostty',
      mainPid: 456,
      resourceAddress: '/private/resource',
      linux,
    })
    expect(mocks.spawn).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/native-terminal-engine\.js$/),
      { workerData: { library: '/trusted/libghostty', linux } },
    )
    const count = mocks.spawn.mock.calls.length
    expect(() =>
      runNativeTerminalHost(new Port(), {
        epoch: 'invalid',
        library: '/trusted/libghostty',
        mainPid: 456,
        resourceAddress: '/private/resource',
        linux: { ...linux, eglDisplay: 7 } as unknown as typeof linux,
      }),
    ).toThrow('native-linux-config-invalid')
    expect(mocks.spawn).toHaveBeenCalledTimes(count)
  })
  it('uses the existing single caller for mode requests and safe renderer information', async () => {
    await create()
    port.send(2, { kind: 'presentation-mode', state: '7', mode: 'pixels' })
    expect(last()).toMatchObject({
      operation: 'presentation-mode',
      args: ['7', 'pixels'],
    })
    await complete({ result: 0 })
    expect(port.result(2)).toMatchObject({ ok: true, value: { result: 0 } })
    port.send(3, { kind: 'renderer-info', state: '7' })
    await complete({
      result: 0,
      info: { available: true, pixelFrames: 2n, dmaBufFrames: 3n },
    })
    expect(port.result(3)).toMatchObject({
      ok: true,
      value: { available: true, pixelFrames: 2, dmaBufFrames: 3 },
    })
    expect(mocks.sendFrame).not.toHaveBeenCalled()
  })
  it('derives copy geometry from the held frame and rejects a stale lease before dispatch', async () => {
    await create()
    port.send(2, { kind: 'frame', state: '7', ticket: 'ticket' })
    const held = { ...frame(), kind: 3, width: 5120, height: 2880, surface: undefined }
    await complete({ result: 0, frame: held })
    const calls = engine.calls.length
    port.send(3, { kind: 'pixels', state: '7', lease: '99' })
    await flush()
    expect(engine.calls).toHaveLength(calls)
    expect(port.result(3)).toMatchObject({ ok: false })
    port.send(4, { kind: 'pixels', state: '7', lease: held.lease.toString() })
    expect(last()).toMatchObject({
      operation: 'pixels',
      args: ['7', held.lease.toString(), held.origin, 5120, 2880],
    })
    await complete({ result: 7 })
    expect(port.result(4)).toMatchObject({ ok: false })
    port.send(5, { kind: 'release', state: '7', lease: held.lease.toString() })
    await complete({ result: 0 })
    port.send(6, { kind: 'pixels', state: '7', lease: held.lease.toString() })
    await flush()
    expect(port.result(6)).toMatchObject({ ok: false })
    expect(exited).toBe(false)
  })
  it.each(['valid', 'short', 'stride', 'shared'] as const)(
    'validates %s copied image against its exact held layout',
    async (kind) => {
      await create()
      port.send(2, { kind: 'frame', state: '7', ticket: 'ticket' })
      const held = { ...frame(), kind: 3, width: 2, height: 2, surface: undefined }
      await complete({ result: 0, frame: held })
      port.send(3, { kind: 'pixels', state: '7', lease: held.lease.toString() })
      const data =
        kind === 'shared'
          ? new Uint8Array(new SharedArrayBuffer(16))
          : new Uint8Array(kind === 'short' ? 12 : 16)
      await complete({ result: 0, data, stride: kind === 'stride' ? 4 : 8 })
      expect(port.result(3)).toMatchObject({ ok: kind === 'valid' })
      if (kind === 'valid')
        expect(port.result(3)).toMatchObject({ value: { bytes: data, stride: 8 } })
      expect(exited).toBe(false)
    },
  )

  it('reports exact modifier/plane facts without passing process-local descriptors to main', async () => {
    await create()
    port.send(2, { kind: 'frame', state: '7', ticket: 'ticket' })
    await complete({
      result: 0,
      frame: {
        ...frame(),
        kind: 2,
        fourcc: 0x34324241,
        modifier: 0x123456789abcdef0n,
        planeCount: 1,
        planes: [{ fd: 9, stride: 3200, offset: 0, size: 1920000n }],
        surface: undefined,
      },
    })
    expect(port.result(2)).toMatchObject({
      ok: true,
      value: {
        resource: {
          fourcc: 0x34324241,
          modifier: '1311768467463790320',
          planes: [{ stride: 3200, offset: 0, size: 1920000 }],
        },
      },
    })
    expect(JSON.stringify(port.result(2))).not.toContain('"fd"')
    expect(JSON.stringify(port.result(2))).not.toContain('"surface"')
  })
  it('refuses unknown mode control before the engine boundary', () => {
    expect(() =>
      port.send(1, { kind: 'presentation-mode', state: '7', mode: 'gpu' }),
    ).toThrow(UtilityExit)
    expect(engine.calls).toEqual([])
  })

  it('rejects parent work before the engine is ready', () => {
    const unreadyEngine = new Engine()
    const unreadyPort = new Port()
    mocks.spawn.mockReturnValue(unreadyEngine)
    runNativeTerminalHost(unreadyPort, {
      epoch: 'unready',
      library: '/trusted/libghostty',
      resourceAddress: '/private/resource',
      mainPid: 456,
    })
    expect(() => unreadyPort.send(1, { kind: 'read', state: '7' }, 'unready')).toThrow(
      UtilityExit,
    )
    expect(unreadyEngine.calls).toEqual([])
  })

  it('rejects a duplicate native completion after its original result settled', async () => {
    port.send(1, { kind: 'read', state: '7' })
    const call = last()
    await complete({ result: 0, data: Uint8Array.of(65) }, call)
    expect(port.result(1)).toMatchObject({ ok: true })
    expect(() => engine.emit('message', { id: call.id, value: { result: 0 } })).toThrow(
      UtilityExit,
    )
  })

  it('dispatches bounded appearance settings on the designated native caller and preserves its mutation fence', async () => {
    await create()
    const appearance = {
      fontFamily: 'monospace',
      fontSize: 13,
      ligatures: true,
      cursorShape: 'hollow-block',
      cursorBlink: 'terminal',
      appearance: 'dark',
      colors: Array(22).fill(0x123456),
    }
    port.send(2, { kind: 'appearance', state: '7', serial: 1, appearance })
    expect(last()).toMatchObject({ operation: 'appearance', args: ['7', 1, appearance] })
    await complete({ result: 0, requestedMutation: 71n })
    expect(port.result(2)).toMatchObject({
      ok: true,
      value: { result: 0, requestedMutation: 71 },
    })
  })

  it('runs the native key encoder on the caller worker and returns exact bytes', async () => {
    await create()
    port.send(2, { kind: 'key', state: '7', key: 22, modifiers: 2, action: 1, text: 'c' })
    expect(last()).toMatchObject({ operation: 'key', args: ['7', 22, 2, 1, 'c'] })
    await complete({ result: 0, data: new Uint8Array([0, 128, 255]) })
    expect(port.result(2)).toMatchObject({
      ok: true,
      value: new Uint8Array([0, 128, 255]),
    })
  })

  it.each([
    { kind: 'key', state: '7', key: 176, modifiers: 0, action: 1, text: '' },
    { kind: 'key', state: '7', key: 0, modifiers: 1024, action: 1, text: '' },
    { kind: 'key', state: '7', key: 0, modifiers: 0, action: 3, text: '' },
    { kind: 'key', state: '7', key: 0, modifiers: 0, action: 1, text: '\0' },
    { kind: 'key', state: '7', key: 0, modifiers: 0, action: 1, text: 'é'.repeat(2049) },
    { kind: 'appearance', state: '7', serial: 0, appearance: {} },
    { kind: 'appearance', state: '7', serial: 1, appearance: { command: 'untrusted' } },
    { kind: 'read' },
    { kind: 'read', state: 7 },
    { kind: 'read', state: '0' },
    { kind: 'resize', state: '7', width: 31, height: 600, serial: 1 },
    { kind: 'feed', state: '7', sequence: 1, bytes: new Uint8Array(16385) },
    {
      kind: 'feed',
      state: '7',
      sequence: 1,
      bytes: new Uint8Array(new SharedArrayBuffer(1)),
    },
    { kind: 'transfer', state: '7', ticket: 't', lease: '0' },
    { kind: 'release', state: '7', lease: 1 },
    { kind: 'transfer', state: '7', ticket: 't', lease: 1 },
    { kind: 'frame', state: '7', ticket: '' },
    { kind: 'transfer', state: '7', ticket: '', lease: '1' },
    { kind: 'frame', state: '7', ticket: 'bad\nrecord' },
    { kind: 'unknown', state: '7' },
  ])('rejects malformed same-epoch commands before native dispatch: %j', (command) => {
    expect(() => port.send(1, command)).toThrow(UtilityExit)
    expect(engine.calls).toEqual([])
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid request ID %s',
    (id) => {
      expect(() => port.send(id, { kind: 'read', state: '7' })).toThrow(UtilityExit)
      expect(engine.calls).toEqual([])
    },
  )

  it('ignores stale epochs, including stale malformed messages', async () => {
    port.send(0, { kind: 'unknown' }, 'retired')
    expect(engine.calls).toEqual([])
    port.send(1, { kind: 'read', state: '7' })
    await complete({ result: 0, data: Uint8Array.of(0, 255) })
    expect(port.result(1)).toMatchObject({ ok: true, value: Uint8Array.of(0, 255) })
    expect(exited).toBe(false)
  })

  it('rejects a duplicate pending request without dispatching it twice', () => {
    port.send(1, { kind: 'read', state: '7' })
    expect(() => port.send(1, { kind: 'read', state: '7' })).toThrow(UtilityExit)
    expect(engine.calls).toHaveLength(1)
  })

  it('rejects forged engine completions and engine loss', () => {
    port.send(1, { kind: 'read', state: '7' })
    expect(() =>
      engine.emit('message', { id: last().id + 1, value: { result: 0 } }),
    ).toThrow(UtilityExit)
    expect(exited).toBe(true)
  })

  it('fails pending work when the engine exits', async () => {
    port.send(1, { kind: 'read', state: '7' })
    expect(() => engine.emit('exit', 1)).toThrow(UtilityExit)
    await flush()
    expect(port.result(1)).toMatchObject({ ok: false, error: 'native-operation-failed' })
  })

  it('destroys the actual returned state after cancelled creation', async () => {
    port.send(1, { kind: 'create', width: 800, height: 600 })
    port.cancel(1)
    await complete({ result: 0, id: 987n })
    expect(last()).toMatchObject({ operation: 'destroy', args: ['987'] })
    await complete({ result: 0 })
    expect(port.result(1)).toMatchObject({ ok: false, error: 'cancelled' })
    port.send(2, { kind: 'shutdown' })
    expect(last().operation).toBe('close')
    await complete({ result: 0 })
    expect(port.result(2)).toMatchObject({ ok: true })
  })

  it('cleans up failed initial geometry without publishing the state', async () => {
    port.send(1, { kind: 'create', width: 800, height: 600 })
    await complete({ result: 0, id: 44n })
    await complete({ result: 0, status: { ...status(), failure: 17 } })
    expect(last()).toMatchObject({ operation: 'destroy', args: ['44'] })
    await complete({ result: 0 })
    expect(port.result(1)).toMatchObject({ ok: false })
  })

  it('releases a late cancelled frame using its exact lease and keeps the owner usable', async () => {
    await create()
    port.send(2, { kind: 'frame', state: '7', ticket: 'ticket' })
    port.cancel(2)
    await complete({ result: 0, frame: frame() })
    expect(last()).toMatchObject({
      operation: 'release',
      args: ['7', '9007199254740993'],
    })
    await complete({ result: 9 })
    expect(port.result(2)).toMatchObject({ ok: false, error: 'cancelled' })
    port.send(3, {
      kind: 'transfer',
      state: '7',
      lease: '9007199254740993',
      ticket: 'forged',
    })
    await flush()
    expect(port.result(3)).toMatchObject({ ok: false })
    expect(mocks.sendFrame).not.toHaveBeenCalled()
    port.send(4, { kind: 'read', state: '7' })
    await complete({ result: 0, data: Uint8Array.of(65) })
    expect(port.result(4)).toMatchObject({ ok: true })
    expect(exited).toBe(false)
  })

  it('loses the owner when cancelled frame cleanup cannot prove release', async () => {
    await create()
    port.send(2, { kind: 'frame', state: '7', ticket: 'ticket' })
    port.cancel(2)
    await complete({ result: 0, frame: frame() })
    expect(last()).toMatchObject({
      operation: 'release',
      args: ['7', '9007199254740993'],
    })
    await complete({ result: 4 })
    expect(exited).toBe(true)
  })

  it('loses the owner when failed creation cleanup cannot prove destruction', async () => {
    port.send(1, { kind: 'create', width: 800, height: 600 })
    port.cancel(1)
    await complete({ result: 0, id: 987n })
    expect(last()).toMatchObject({ operation: 'destroy', args: ['987'] })
    await complete({ result: 6 })
    expect(exited).toBe(true)
  })

  it('keeps OS handles local, checks transfer leases, and retires release result 9', async () => {
    await create()
    port.send(2, { kind: 'frame', state: '7', ticket: 'ticket' })
    await complete({ result: 0, frame: frame() })
    expect(port.result(2)).toMatchObject({
      ok: true,
      value: { lease: '9007199254740993' },
    })
    const published = port.result(2)
    expect(
      published && 'value' in published ? published.value : undefined,
    ).not.toHaveProperty('surface')
    port.send(3, {
      kind: 'transfer',
      state: '7',
      lease: '9007199254740993',
      ticket: 'ticket',
    })
    await flush()
    expect(mocks.sendFrame).toHaveBeenCalledWith(
      '/private/resource',
      456,
      'ticket',
      expect.objectContaining({ surface: Buffer.from([1, 2, 3, 4]) }),
    )
    port.send(4, { kind: 'release', state: '7', lease: '9007199254740993' })
    await complete({ result: 9 })
    expect(port.result(4)).toMatchObject({ ok: true, value: { result: 9 } })
    port.send(5, {
      kind: 'transfer',
      state: '7',
      lease: '9007199254740993',
      ticket: 'late',
    })
    await flush()
    expect(port.result(5)).toMatchObject({ ok: false })
    expect(mocks.sendFrame).toHaveBeenCalledTimes(1)
  })

  it('refuses shutdown during creation and while a live state remains', async () => {
    port.send(1, { kind: 'create', width: 800, height: 600 })
    port.send(2, { kind: 'shutdown' })
    await flush()
    expect(port.result(2)).toMatchObject({ ok: false })
    expect(engine.calls.map((call) => call.operation)).toEqual(['create'])
    await complete({ result: 0, id: 7n })
    await complete({ result: 0, status: status() })
    port.send(3, { kind: 'shutdown' })
    await flush()
    expect(port.result(3)).toMatchObject({ ok: false })
    port.send(4, { kind: 'destroy', state: '7' })
    await complete({ result: 0 })
    port.send(5, { kind: 'shutdown' })
    expect(last().operation).toBe('close')
    await complete({ result: 0 })
    expect(port.result(5)).toMatchObject({ ok: true })
  })

  it('admits exactly 64 physical jobs across states and serializes their completion', async () => {
    for (let id = 1; id <= 64; id++) {
      port.send(id, {
        kind: 'feed',
        state: String(Math.ceil(id / 8)),
        sequence: id,
        bytes: new Uint8Array(16384),
      })
      port.cancel(id)
    }
    expect(engine.calls).toHaveLength(1)
    expect(exited).toBe(false)
    expect(port.messages.filter((message) => message.kind === 'result')).toHaveLength(0)
    for (let index = 0; index < 64; index++) {
      expect(engine.calls).toHaveLength(index + 1)
      await complete({ result: 0 })
    }
    expect(engine.calls).toHaveLength(64)
    expect(new Set(engine.calls.map((call) => call.id)).size).toBe(64)
    expect(port.messages.filter((message) => message.kind === 'result')).toHaveLength(64)
    expect(exited).toBe(false)
  })

  it('treats a forged 65th outstanding parent request as owner loss', () => {
    for (let id = 1; id <= 64; id++) {
      port.send(id, { kind: 'read', state: String(Math.ceil(id / 8)) })
    }
    expect(() => port.send(65, { kind: 'read', state: '9' })).toThrow(UtilityExit)
    expect(engine.calls).toHaveLength(1)
  })

  it('retains physical scheduler credits after cancellation and rejects unsent overflow', async () => {
    for (let id = 1; id <= 8; id++) {
      port.send(id, {
        kind: 'feed',
        state: '7',
        sequence: id,
        bytes: new Uint8Array(16384),
      })
      port.cancel(id)
    }
    expect(engine.calls).toHaveLength(1)
    port.send(9, { kind: 'feed', state: '7', sequence: 9, bytes: Uint8Array.of(9) })
    await flush()
    expect(port.result(9)).toMatchObject({ ok: false, error: 'native-admission-bound' })
    expect(engine.calls).toHaveLength(1)
    for (let id = 1; id <= 8; id++) await complete({ result: 0 })
    expect(engine.calls).toHaveLength(8)
    port.send(10, { kind: 'feed', state: '7', sequence: 10, bytes: Uint8Array.of(10) })
    await complete({ result: 0 })
    expect(port.result(10)).toMatchObject({ ok: true })
  })
  it.each([5, 7])(
    'returns premutation native code%s as an immediate resource refusal without allocator retry',
    async (result) => {
      port.send(1, {
        kind: 'input',
        state: '7',
        readOnly: false,
        input: { kind: 'paste', text: 'fixed' },
      })
      await complete({ result, requestedMutation: 0n, capacity: 0 })
      expect(port.result(1)).toMatchObject({
        ok: false,
        error: 'native-input-resource-refused',
      })
      expect(engine.calls).toHaveLength(1)
      port.send(2, { kind: 'inspect', state: '7' })
      await complete({ result: 0, status: status() })
      expect(port.result(2)).toMatchObject({ ok: true })
    },
  )
  it.each([
    { result: 2, requestedMutation: 0n },
    { result: 7, requestedMutation: 1n },
    { result: 7 },
  ])(
    'never labels unproven native failure as unsent resource refusal',
    async (result) => {
      port.send(1, {
        kind: 'input',
        state: '7',
        readOnly: false,
        input: { kind: 'paste', text: 'fixed' },
      })
      await complete(result)
      expect(port.result(1)).toMatchObject({
        ok: false,
        error: 'native-operation-failed',
      })
    },
  )
  it('keeps oversized paste physical queue credit after cancellation and admits normal queued work', async () => {
    port.send(1, {
      kind: 'input',
      state: '7',
      readOnly: false,
      input: { kind: 'paste', text: 'p'.repeat(33 * 1024 * 1024) },
    })
    expect(last().operation).toBe('input')
    port.cancel(1)
    port.send(2, {
      kind: 'input',
      state: '8',
      readOnly: false,
      input: { kind: 'paste', text: 'other' },
    })
    await flush()
    expect(port.result(1)).toBeUndefined()
    expect(port.result(2)).toMatchObject({ ok: false, error: 'native-admission-bound' })
    port.send(3, {
      kind: 'input',
      state: '8',
      readOnly: false,
      input: { kind: 'focus', focused: true },
    })
    expect(engine.calls).toHaveLength(1)
    await complete({
      result: 0,
      data: Buffer.from([1]),
      capacity: 2 * 33 * 1024 * 1024 + 12,
      requestedMutation: 1n,
      source: 'user',
    })
    expect(port.result(1)).toMatchObject({
      ok: true,
      value: { requestedMutation: 1, capacity: 2 * 33 * 1024 * 1024 + 12 },
    })
    expect(engine.calls).toHaveLength(2)
    await complete({
      result: 0,
      data: Buffer.alloc(0),
      capacity: 0,
      requestedMutation: 1n,
      source: 'terminal-response',
    })
    expect(port.result(3)).toMatchObject({ ok: true })
    port.send(4, {
      kind: 'input',
      state: '8',
      readOnly: false,
      input: { kind: 'paste', text: 'fresh' },
    })
    await complete({
      result: 0,
      data: Buffer.from([1]),
      capacity: 22,
      requestedMutation: 2n,
      source: 'user',
    })
    expect(port.result(4)).toMatchObject({ ok: true })
  })
})
