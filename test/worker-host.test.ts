import { describe, expect, it, vi } from 'vitest'

import {
  createWorkerClient,
  isWorkerClientDisposedError,
  type UtilityWorkerProcessPort,
} from '../src/main/worker-host'
import {
  ECHO_REQUEST_TYPE,
  type EchoWorkerProtocol,
  type WorkerHostCall,
  type WorkerHostResult,
  type WorkerHostValue,
  type WorkerRequest,
  type WorkerResponse,
} from '../src/shared'

class FakeUtilityWorkerProcess implements UtilityWorkerProcessPort {
  readonly posted: Array<WorkerRequest | WorkerHostResult> = []
  readonly kill = vi.fn(() => true)
  pid: number | undefined = 4242
  private spawnListeners: Array<() => void> = []
  private messageListeners: Array<(msg: WorkerResponse | WorkerHostCall) => void> = []
  private errorListeners: Array<
    (type: string, location: string, report: string) => void
  > = []
  private exitListeners: Array<(code: number) => void> = []

  once(event: 'spawn', listener: () => void): this {
    if (event === 'spawn') this.spawnListeners.push(listener)
    return this
  }

  on(
    event: 'message' | 'error' | 'exit',
    listener:
      | ((msg: WorkerResponse | WorkerHostCall) => void)
      | ((type: string, location: string, report: string) => void)
      | ((code: number) => void),
  ): this {
    if (event === 'message') {
      this.messageListeners.push(
        listener as (msg: WorkerResponse | WorkerHostCall) => void,
      )
    } else if (event === 'error') {
      this.errorListeners.push(
        listener as (type: string, location: string, report: string) => void,
      )
    } else {
      this.exitListeners.push(listener as (code: number) => void)
    }
    return this
  }

  postMessage(message: WorkerRequest | WorkerHostResult): void {
    this.posted.push(message)
  }

  emitSpawn(): void {
    for (const listener of this.spawnListeners.splice(0)) listener()
  }

  emitMessage(message: WorkerResponse | WorkerHostCall): void {
    for (const listener of this.messageListeners) listener(message)
  }

  emitExit(code: number): void {
    for (const listener of this.exitListeners) listener(code)
  }
}

describe('createWorkerClient lifecycle', () => {
  it('rejects pending and late requests with WorkerClientDisposedError and disposes idempotently', async () => {
    const proc = new FakeUtilityWorkerProcess()
    const client = createWorkerClient<EchoWorkerProtocol>(
      '/fake/echo-worker.js',
      'test-echo',
      undefined,
      () => proc,
    )
    proc.emitSpawn()

    const pending = client.request(ECHO_REQUEST_TYPE, { text: 'pending' })
    await vi.waitFor(() => expect(proc.posted).toHaveLength(1))

    client.dispose()
    client.dispose()
    expect(proc.kill).toHaveBeenCalledOnce()

    const pendingError = await pending.catch((reason: unknown) => reason)
    expect(isWorkerClientDisposedError(pendingError)).toBe(true)
    expect(pendingError).toMatchObject({ message: 'worker client disposed' })

    const lateError = await client
      .request(ECHO_REQUEST_TYPE, { text: 'late' })
      .catch((reason: unknown) => reason)
    expect(isWorkerClientDisposedError(lateError)).toBe(true)
    expect(proc.posted).toHaveLength(1)
  })

  it('drops late host-call completions after disposal without posting to the process', async () => {
    const proc = new FakeUtilityWorkerProcess()
    let finishHostCall: ((value: WorkerHostValue) => void) | undefined
    const client = createWorkerClient<EchoWorkerProtocol>(
      '/fake/git-worker.js',
      'test-git',
      () =>
        new Promise((resolve) => {
          finishHostCall = resolve
        }),
      () => proc,
    )
    proc.emitSpawn()

    proc.emitMessage({
      kind: 'host-call',
      callId: 1,
      hostId: 'local',
      operation: 'exec',
      command: 'git',
      args: ['status'],
    })
    await vi.waitFor(() => expect(finishHostCall).toBeTypeOf('function'))

    client.dispose()
    finishHostCall?.({ code: 0, signal: null, stdout: '', stderr: '' })
    await Promise.resolve()
    await Promise.resolve()

    expect(proc.posted).toEqual([])
  })

  it('keeps unexpected worker exits distinct from deliberate disposal', async () => {
    const proc = new FakeUtilityWorkerProcess()
    const client = createWorkerClient<EchoWorkerProtocol>(
      '/fake/echo-worker.js',
      'test-echo',
      undefined,
      () => proc,
    )
    proc.emitSpawn()

    const pending = client.request(ECHO_REQUEST_TYPE, { text: 'boom' })
    await vi.waitFor(() => expect(proc.posted).toHaveLength(1))
    proc.emitExit(1)

    const error = await pending.catch((reason: unknown) => reason)
    expect(isWorkerClientDisposedError(error)).toBe(false)
    expect(error).toMatchObject({ message: 'worker exited (code 1)' })
  })
})
