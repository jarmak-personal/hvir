import { afterEach, describe, expect, it, vi } from 'vitest'

import type { PtyStreamHandlers } from '../src/main/pty/pty-supervisor'
import {
  startCapacityOutputFixtures,
  type CapacityOutputFixtureSupervisor,
} from '../src/main/smoke/capacity-output-fixtures'
import type { Disposer } from '../src/shared'

describe('capacity output fixture lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('waits for exact startup acknowledgements from all twelve running producers', async () => {
    const supervisor = new FakeCapacitySupervisor()
    supervisor.autoStart = false
    const fixtures = startCapacityOutputFixtures(supervisor)
    let started = false
    const ready = fixtures.started().then(() => {
      started = true
    })

    expect(supervisor.startSubscriptionsAtFirstWrite).toBe(12)
    expect(supervisor.commands).toHaveLength(12)
    for (const command of supervisor.commands) {
      expect(command).toContain('__HVIR_CAPACITY_OUTPUT_STARTED_')
      expect(command).not.toMatch(/__HVIR_CAPACITY_OUTPUT_STARTED_\d{2}__/)
    }
    for (let index = 0; index < 11; index++) supervisor.acknowledgeStart(index)
    supervisor.acknowledgeStart(10)
    await Promise.resolve()
    expect(started).toBe(false)

    supervisor.acknowledgeStart(11)
    await ready
    expect(supervisor.disposals).toBe(12)
    expect(supervisor.handlers.size).toBe(0)
  })

  it('bounds startup and releases its subscriptions on timeout', async () => {
    vi.useFakeTimers()
    const supervisor = new FakeCapacitySupervisor()
    supervisor.autoStart = false
    const fixtures = startCapacityOutputFixtures(supervisor)
    const rejection = expect(fixtures.started()).rejects.toThrow(
      'capacity output producers did not acknowledge startup (0/12)',
    )
    await vi.advanceTimersByTimeAsync(10_000)
    await rejection
    expect(supervisor.disposals).toBe(12)
  })

  it('cleans partial startup subscriptions before failing and starts no producers', async () => {
    const supervisor = new FakeCapacitySupervisor()
    supervisor.failAttachmentAt = 5
    const fixtures = startCapacityOutputFixtures(supervisor)
    await expect(fixtures.started()).rejects.toThrow('capacity fixture attachment failed')
    await fixtures.stop()
    expect(supervisor.disposals).toBe(5)
    expect(supervisor.semanticCommands).toHaveLength(0)
    expect(supervisor.commands).toHaveLength(0)
    expect(supervisor.interrupts).toBe(0)
  })

  it('drains startup and shuts down admitted producers when a later write fails', async () => {
    const supervisor = new FakeCapacitySupervisor()
    supervisor.autoStart = false
    supervisor.failProducerWriteAt = 2
    const fixtures = startCapacityOutputFixtures(supervisor)
    const rejected = expect(fixtures.started()).rejects.toThrow(
      'capacity producer write failed',
    )
    const stopped = fixtures.stop()

    supervisor.acknowledgeStart(0)
    expect(supervisor.interrupts).toBe(0)
    supervisor.acknowledgeStart(1)
    await rejected
    expect(supervisor.interrupts).toBe(2)
    supervisor.acknowledge(0, true)
    supervisor.acknowledge(1, true)
    await stopped
    expect(supervisor.handlers.size).toBe(0)
    expect(supervisor.disposals).toBe(14)
  })

  it('waits for pending startup before interrupting a requested early stop', async () => {
    const supervisor = new FakeCapacitySupervisor()
    supervisor.autoStart = false
    const fixtures = startCapacityOutputFixtures(supervisor)
    const stopped = fixtures.stop()
    await Promise.resolve()
    expect(supervisor.interrupts).toBe(0)

    for (let index = 0; index < 12; index++) supervisor.acknowledgeStart(index)
    await fixtures.started()
    expect(supervisor.interrupts).toBe(12)
    for (let index = 0; index < 12; index++) supervisor.acknowledge(index, true)
    await stopped
    expect(supervisor.handlers.size).toBe(0)
  })

  it('subscribes before interruption and waits for every split shutdown marker', async () => {
    const supervisor = new FakeCapacitySupervisor()
    const fixtures = startCapacityOutputFixtures(supervisor)
    await fixtures.started()

    expect(supervisor.semanticCommands).toHaveLength(12)
    for (const command of supervisor.semanticCommands) {
      expect(command).toContain('[ "$i" -lt 300 ]')
      expect(command).toContain('[ "$((i % 16))" -eq 0 ]; then sleep 0.075; fi')
    }
    expect(supervisor.producerMarkers).toHaveLength(12)
    expect(new Set(supervisor.producerMarkers).size).toBe(12)

    let settled = false
    const stopped = fixtures.stop().finally(() => {
      settled = true
    })

    await Promise.resolve()
    expect(supervisor.subscriptionsAtFirstInterrupt).toBe(12)
    expect(supervisor.interrupts).toBe(12)
    for (let index = 0; index < 11; index += 1) supervisor.acknowledge(index, true)
    await Promise.resolve()
    expect(settled).toBe(false)

    supervisor.acknowledge(11, true)
    await stopped
    expect(supervisor.disposals).toBe(24)

    await fixtures.stop()
    expect(supervisor.interrupts).toBe(12)
    expect(supervisor.attachments).toBe(24)
  })

  it('times out with count-only state and releases every subscription', async () => {
    vi.useFakeTimers()
    const supervisor = new FakeCapacitySupervisor()
    const fixtures = startCapacityOutputFixtures(supervisor)
    await fixtures.started()
    const stopped = fixtures.stop()
    await Promise.resolve()
    for (let index = 0; index < 4; index += 1) supervisor.acknowledge(index, false)

    const rejection = expect(stopped).rejects.toThrow(
      'capacity output producers did not acknowledge shutdown ' +
        '(acknowledged=4/12, dataCallbacks=4, exited=0, interrupts=12/12)',
    )
    await vi.advanceTimersByTimeAsync(10_000)
    await rejection
    expect(supervisor.disposals).toBe(24)
  })

  it('cleans partial subscriptions when attachment fails before interruption', async () => {
    const supervisor = new FakeCapacitySupervisor()
    const fixtures = startCapacityOutputFixtures(supervisor)
    await fixtures.started()
    supervisor.failAttachmentAt = 17

    await expect(fixtures.stop()).rejects.toThrow('capacity fixture attachment failed')
    expect(supervisor.attachments).toBe(17)
    expect(supervisor.disposals).toBe(17)
    expect(supervisor.interrupts).toBe(0)
  })

  it('releases every subscription when a producer exits during partial shutdown', async () => {
    const supervisor = new FakeCapacitySupervisor()
    const fixtures = startCapacityOutputFixtures(supervisor)
    await fixtures.started()
    const stopped = fixtures.stop()
    await Promise.resolve()
    for (let index = 0; index < 3; index += 1) supervisor.acknowledge(index, false)
    supervisor.exit(3)

    await expect(stopped).rejects.toThrow(
      'capacity output producer exited before shutdown acknowledgement ' +
        '(acknowledged=3/12, dataCallbacks=3, exited=1, interrupts=12/12)',
    )
    expect(supervisor.disposals).toBe(24)
  })
})

interface FakeTerminal {
  readonly id: string
  readonly ownerId: number
  readonly ownerGeneration: number
}

class FakeCapacitySupervisor implements CapacityOutputFixtureSupervisor {
  readonly terminals: readonly FakeTerminal[] = Array.from(
    { length: 12 },
    (_, index) => ({
      id: `terminal-${index}`,
      ownerId: 7,
      ownerGeneration: 3,
    }),
  )
  readonly semanticCommands: string[] = []
  readonly commands: string[] = []
  autoStart = true
  startSubscriptionsAtFirstWrite = 0
  readonly producerMarkers: string[] = []
  readonly handlers = new Map<string, PtyStreamHandlers>()
  attachments = 0
  disposals = 0
  interrupts = 0
  subscriptionsAtFirstInterrupt = 0
  failAttachmentAt: number | undefined
  failProducerWriteAt: number | undefined

  list(): readonly FakeTerminal[] {
    return this.terminals
  }

  attach(
    id: string,
    _ownerId: number,
    handlers: PtyStreamHandlers,
    _ownerGeneration?: number,
  ): Disposer {
    if (this.failAttachmentAt === this.attachments) {
      throw new Error('capacity fixture attachment failed')
    }
    this.attachments++
    this.handlers.set(id, handlers)
    return () => {
      this.disposals++
      this.handlers.delete(id)
    }
  }

  write(id: string, _ownerId: number, data: string, _ownerGeneration?: number): void {
    const marker = data.match(/__HVIR_CAPACITY_OUTPUT_STOPPED_\d{2}__/)?.[0]
    if (marker) {
      if (this.commands.length === this.failProducerWriteAt)
        throw new Error('capacity producer write failed')
      this.producerMarkers.push(marker)
      this.commands.push(data)
      this.handlers.get(id)?.onData?.(data)
      if (this.autoStart) this.acknowledgeStart(this.producerMarkers.length - 1)
    }
    if (data.includes('133;A')) {
      if (this.semanticCommands.length === 0)
        this.startSubscriptionsAtFirstWrite = this.handlers.size
      this.semanticCommands.push(data)
    }
    if (data !== '\u0003') return
    if (this.interrupts === 0) this.subscriptionsAtFirstInterrupt = this.handlers.size
    this.interrupts++
  }

  acknowledgeStart(index: number): void {
    const handler = this.handlers.get(`terminal-${index}`)?.onData
    const marker =
      '__HVIR_CAPACITY_OUTPUT_STARTED_' + String(index).padStart(2, '0') + '__'
    handler?.(marker.slice(0, 12))
    handler?.(marker.slice(12))
  }

  acknowledge(index: number, split: boolean): void {
    const marker = this.producerMarkers[index]!
    const handler = this.handlers.get(`terminal-${index}`)?.onData
    if (!handler) throw new Error(`terminal ${index} has no data handler`)
    if (!split) {
      handler(marker)
      return
    }
    const boundary = Math.floor(marker.length / 2)
    handler(`unrelated-${marker.slice(0, boundary)}`)
    handler(`${marker.slice(boundary)}-unrelated`)
  }

  exit(index: number): void {
    this.handlers.get(`terminal-${index}`)?.onExit?.({ exitCode: 1, signal: undefined })
  }
}
