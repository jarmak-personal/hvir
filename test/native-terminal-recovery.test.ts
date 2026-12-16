import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NativeTerminalProcess } from '../src/main/terminal/native-terminal-process'
import { NativeTerminalHost } from '../src/main/terminal/native-terminal-host'
import { NativeTerminalSessions } from '../src/main/terminal/native-terminal-sessions'
import {
  NATIVE_TERMINAL_LIMITS,
  type NativeTerminalCommand,
} from '../src/shared/native-terminal'
import { NativeTerminalInputPhysicalFailure } from '../src/shared/native-terminal-input'
import { nativeTerminalHostFixture } from './fixtures/native-terminal-host'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  closeEndpoint: vi.fn(),
  createEndpoint: vi.fn(),
}))
vi.mock('../src/main/worker-host', () => ({
  spawnUtilityWorker: mocks.spawn,
  workerPath: () => '/worker',
}))
vi.mock('@hvir/native-terminal/resource', () => ({ default: mocks }))

/** One new worker per spawn. Its local state and lease numbers deliberately restart at 1. */
class Child extends EventEmitter {
  readonly request = nativeTerminalHostFixture().request
  readonly kill = vi.fn(() => true)
  constructor(readonly pid: number) {
    super()
  }
  postMessage({
    command,
    epoch,
    id,
  }: {
    epoch: string
    id?: number
    command?: NativeTerminalCommand
  }) {
    if (!command) {
      this.emit('message', {
        kind: 'ready',
        epoch,
        pid: this.pid,
        frameNotifications: this.pid === 1 ? true : undefined,
      })
      return
    }
    void this.request(command).then((value) =>
      this.emit('message', { kind: 'result', id, epoch, value, ok: true }),
    )
  }
}
const children: Child[] = []
const create = { kind: 'create', width: 32, height: 32 } as const
let utility: NativeTerminalProcess
beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  children.length = 0
  mocks.spawn.mockImplementation(() => {
    const child = new Child(children.length + 1)
    children.push(child)
    queueMicrotask(() => child.emit('spawn'))
    return child
  })
  mocks.createEndpoint.mockResolvedValue({})
  mocks.closeEndpoint.mockResolvedValue(undefined)
  utility = new NativeTerminalProcess('/trusted/library')
})
afterEach(() => {
  utility.dispose()
  vi.useRealTimers()
})

it('leaves lost sessions unavailable, even when two later utilities reuse their state and lease IDs', async () => {
  const host = new NativeTerminalHost(utility, {
    resolve: (id) => sessions.resolve(id),
    isRendererCurrent: () => true,
  })
  const unavailable = vi.fn()
  const sessions: NativeTerminalSessions = new NativeTerminalSessions(
    host,
    () => true,
    unavailable,
  )
  async function launch(i: number) {
    const reservation = nativeTerminalHostFixture().session(i)
    const prepared = await sessions.prepare(reservation, new AbortController().signal, {
      width: 32,
      height: 32,
      backingScale: 1,
    })
    prepared.connect({
      live: true,
      writeReply: vi.fn(),
      writeControl: vi.fn(),
      parsed: vi.fn(),
      repliesDispatched: vi.fn(),
    })
    const { handle, session } = sessions.get(reservation.sessionId)!
    const attachment = host.attach(handle, session)
    const frame = await host.takeFrame(handle, 1, 1, attachment)
    return { prepared, session, handle, frame: frame! }
  }
  const first = await launch(1)
  const firstEpoch = utility.epoch
  expect(utility.supportsFrameNotifications).toBe(true)
  children[0]!.emit('exit', 1)
  expect(unavailable).toHaveBeenCalledExactlyOnceWith('session-1', 'instance-1')
  expect(sessions.get(first.session.sessionId)).toMatchObject({
    unavailable: true,
    readonly: true,
    inputClosed: true,
  })
  expect(children).toHaveLength(1)
  const second = await launch(2)
  expect(utility.epoch).not.toBe(firstEpoch)
  expect(utility.supportsFrameNotifications).toBe(false)
  children[1]!.emit('exit', 1)
  const third = await launch(3)
  const current = children[2]!
  const before = current.request.mock.calls.length
  expect(first.frame.metadata.lease).toBe(third.frame.metadata.lease)
  expect(() => first.frame.assertCurrent()).toThrow('native-host-lost')
  await expect(host.readProducer(first.handle, first.session.instanceId)).rejects.toThrow(
    'native-host-lost',
  )
  await first.prepared.dispose()
  await expect(first.frame.retireProducer!()).resolves.toBe('actor-ended')
  await second.frame.release()
  await second.prepared.dispose()
  expect(current.request.mock.calls).toHaveLength(before)
  expect(current.kill).not.toHaveBeenCalled()
  third.frame.assertCurrent()
  await third.frame.release()
  expect(current.request).toHaveBeenLastCalledWith({
    kind: 'release',
    state: '1',
    lease: '1',
  })
  expect(sessions.get(third.session.sessionId)?.unavailable).toBe(false)
  host.dispose()
})

it('fences creation behind physical input exit and endpoint close, coalesces creates and ignores retired callbacks', async () => {
  let closed!: () => void
  mocks.closeEndpoint.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      closed = resolve
    }),
  )
  await utility.request(create)
  const child = children[0]!
  const epoch = utility.epoch
  const address = utility.resourceAddress
  child.request.mockReturnValueOnce(new Promise(() => {}))
  const input = utility.request(
    {
      kind: 'input',
      state: '1',
      input: { kind: 'paste', text: 'input' },
      readOnly: false,
    },
    undefined,
    undefined,
    true,
  )
  await vi.advanceTimersByTimeAsync(0)
  child.emit('message', { kind: 'invalid', epoch })
  const error = await input.catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(NativeTerminalInputPhysicalFailure)
  const settled = vi.fn()
  void (error as NativeTerminalInputPhysicalFailure).resourceSettlement!.then(settled)
  const launches = Promise.all([utility.request(create), utility.request(create)])
  await expect(utility.request({ kind: 'inspect', state: '1' })).rejects.toThrow(
    'native-result-invalid',
  )
  await vi.advanceTimersByTimeAsync(1)
  expect(children).toHaveLength(1)
  expect(settled).not.toHaveBeenCalled()
  child.emit('exit', 1)
  await vi.advanceTimersByTimeAsync(1)
  expect(settled).toHaveBeenCalledOnce()
  expect(children).toHaveLength(1)
  closed()
  await launches
  expect(children).toHaveLength(2)
  expect(children[1]!.request.mock.calls.map(([command]) => command)).toEqual([
    create,
    create,
  ])
  expect(utility.resourceAddress).not.toBe(address)
  child.emit('message', { kind: 'invalid', epoch })
  child.emit('error', new Error('late transport failure'))
  utility.invalidate(epoch)
  expect(utility.available).toBe(true)
  expect(children[1]!.kill).not.toHaveBeenCalled()
})

it('never rotates on a kill request alone and never revives a disposed owner', async () => {
  await utility.request(create)
  const old = utility.epoch
  children[0]!.emit('error', new Error('transport failed'))
  const timedOut = expect(utility.request(create)).rejects.toThrow('native-stop-timeout')
  await vi.advanceTimersByTimeAsync(NATIVE_TERMINAL_LIMITS.requestMs)
  await timedOut
  expect(utility.epoch).toBe(old)
  expect(children).toHaveLength(1)
  children[0]!.emit('exit', 1)
  await utility.request(create)
  expect(children).toHaveLength(2)
  utility.dispose()
  children[1]!.emit('exit', 1)
  await expect(utility.request(create)).rejects.toThrow('native-host-closed')
  expect(children).toHaveLength(2)
})

it('recovers once after a request deadline and does not dispatch an aborted launch', async () => {
  await utility.request(create)
  const child = children[0]!
  child.request.mockReturnValueOnce(new Promise(() => {}))
  const timeout = expect(
    utility.request({ kind: 'inspect', state: '1' }),
  ).rejects.toThrow('native-request-timeout')
  await vi.advanceTimersByTimeAsync(NATIVE_TERMINAL_LIMITS.requestMs)
  await timeout
  const cancel = new AbortController()
  const abandoned = expect(utility.request(create, cancel.signal)).rejects.toThrow(
    'cancelled',
  )
  const fresh = utility.request(create)
  cancel.abort()
  child.emit('exit', 1)
  await Promise.all([fresh, abandoned])
  expect(children).toHaveLength(2)
  expect(children[1]!.request).toHaveBeenCalledExactlyOnceWith(create)
})
