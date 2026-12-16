import type { Disposer } from '../../shared'
import type { PtyStreamHandlers } from '../pty/pty-supervisor'

const CAPACITY_TERMINAL_COUNT = 12
const OUTPUT_ACK_TIMEOUT_MS = 10_000
const START_MARKER_PREFIX = '__HVIR_CAPACITY_OUTPUT_STARTED_'
const STOP_MARKER_PREFIX = '__HVIR_CAPACITY_OUTPUT_STOPPED_'

interface CapacityOutputTerminal {
  readonly id: string
  readonly ownerId: number
  readonly ownerGeneration: number
}

export interface CapacityOutputFixtureSupervisor {
  list(): readonly CapacityOutputTerminal[]
  attach(
    id: string,
    ownerId: number,
    handlers: PtyStreamHandlers,
    ownerGeneration?: number,
  ): Disposer
  write(id: string, ownerId: number, data: string, ownerGeneration?: number): void
}

export interface CapacityOutputFixtures {
  /** Wait for the standalone load producers to acknowledge startup. */
  started(): Promise<void>
  /** Stop every owned producer and await its terminal shutdown acknowledgement. */
  stop(): Promise<void>
}

/** Start the real-PTY output load and retain ownership of its bounded shutdown lifecycle. */
export function startCapacityOutputFixtures(
  supervisor: CapacityOutputFixtureSupervisor,
  comparison?: { readonly taggedTerminalId: string },
): CapacityOutputFixtures {
  const terminals = supervisor.list()
  if (terminals.length !== CAPACITY_TERMINAL_COUNT) {
    throw new Error(
      `capacity fixtures expected ${CAPACITY_TERMINAL_COUNT} terminals, found ${terminals.length}`,
    )
  }

  if (comparison && terminals[0]?.id !== comparison.taggedTerminalId)
    throw new Error('capacity tagged producer must occupy first terminal')

  // Split standalone semantic output into 64-event groups so the native queue can drain.
  const semanticPause = comparison
    ? ''
    : 'if [ "$((i % 16))" -eq 0 ]; then sleep 0.075; fi; '
  const semanticFixture =
    `i=0; while [ "$i" -lt 300 ]; do ` +
    `printf '\\033]133;A\\007p\\r\\n\\033]133;B\\007c\\r\\n` +
    `\\033]133;C\\007o\\r\\n\\033]133;D;0\\007'; ` +
    `i=$((i+1)); ${semanticPause}done\n`

  const cycles = [
    `printf 'plain-visible-%06d abcdefghijklmnopqrstuvwxyz\\r\\n' "$i"; i=$((i+1)); sleep 0.01`,
    `printf 'plain-hidden-%06d abcdefghijklmnopqrstuvwxyz\\r\\n' "$i"; i=$((i+1)); sleep 0.01`,
    `printf '\\r\\033[2K\\033[36mThinking %04d…\\033[0m' "$i"; i=$((i+1)); sleep 0.01`,
    ...Array.from(
      { length: 9 },
      () =>
        `printf '\\033[?2026h\\033[33msync-%04d\\033[0m\\r\\nline-a\\r\\nline-b' "$i"; i=$((i+1)); sleep 0.2`,
    ),
  ]
  const producers = terminals
    .map((terminal, index) => ({
      terminal,
      marker: `${STOP_MARKER_PREFIX}${String(index).padStart(2, '0')}__`,
      startSuffix: `${String(index).padStart(2, '0')}__`,
      cycle: cycles[index]!,
    }))
    .filter(({ terminal }) => terminal.id !== comparison?.taggedTerminalId)
  const startup = comparison ? undefined : observeProducerStartup(supervisor, producers)
  if (startup && !startup.attached)
    return new CapacityOutputFixtureLifecycle(supervisor, [], startup)

  const submitted: typeof producers = []
  let launchFailure: { error: unknown } | undefined
  try {
    for (const terminal of terminals) {
      if (terminal.id === comparison?.taggedTerminalId) continue
      supervisor.write(
        terminal.id,
        terminal.ownerId,
        semanticFixture,
        terminal.ownerGeneration,
      )
    }
    for (const producer of producers) {
      const { terminal, marker, cycle, startSuffix } = producer
      // Keep the expected marker out of the echoed command.
      const acknowledgeStart = startup
        ? `printf '\\r\\n%s%s\\r\\n' '${START_MARKER_PREFIX}' '${startSuffix}'; `
        : ''
      const script =
        `hvir_capacity_running=1; ` +
        `trap 'hvir_capacity_running=0' INT; ` +
        acknowledgeStart +
        `i=0; while [ "$hvir_capacity_running" -eq 1 ]; do ${cycle}; done; ` +
        `trap - INT; printf '\\r\\n${marker}\\r\\n'`
      supervisor.write(
        terminal.id,
        terminal.ownerId,
        `sh -c ${shellQuote(script)}\n`,
        terminal.ownerGeneration,
      )
      submitted.push(producer)
    }
  } catch (error) {
    if (!startup) throw error
    launchFailure = { error }
  }

  startup?.expect(submitted.map(({ terminal }) => terminal.id))
  return new CapacityOutputFixtureLifecycle(supervisor, submitted, startup, launchFailure)
}

function observeProducerStartup(
  supervisor: CapacityOutputFixtureSupervisor,
  producers: readonly { terminal: CapacityOutputTerminal; startSuffix: string }[],
) {
  const disposers: Disposer[] = []
  const observations = new Map<string, CapacityOutputMarkerObservation>()
  let expected: readonly CapacityOutputMarkerObservation[] | undefined
  let resolveStarted: () => void = () => undefined
  let rejectStarted: (reason: unknown) => void = () => undefined
  const started = new Promise<void>((resolve, reject) => {
    resolveStarted = resolve
    rejectStarted = reject
  })
  const settle = () => {
    if (!expected || expected.some((item) => !item.acknowledged && !item.exited)) return
    if (expected.some((item) => !item.acknowledged))
      rejectStarted(
        new Error('capacity output producer exited before startup acknowledgement'),
      )
    else resolveStarted()
  }
  let attached = false
  try {
    for (const { terminal, startSuffix } of producers) {
      const observation = new CapacityOutputMarkerObservation(
        START_MARKER_PREFIX + startSuffix,
      )
      observations.set(terminal.id, observation)
      disposers.push(
        supervisor.attach(
          terminal.id,
          terminal.ownerId,
          {
            onData: (data) => {
              if (observation.consume(data)) settle()
            },
            onExit: () => {
              observation.exited = true
              settle()
            },
          },
          terminal.ownerGeneration,
        ),
      )
    }
    attached = true
  } catch (error) {
    rejectStarted(error)
  }
  const completion = (async () => {
    try {
      await withOutputTimeout(
        started,
        () =>
          `capacity output producers did not acknowledge startup (${expected?.filter((item) => item.acknowledged).length ?? 0}/${expected?.length ?? producers.length})`,
      )
    } catch (error) {
      const cleanupFailures = await disposeOutputSubscriptions(disposers)
      if (cleanupFailures)
        throw new AggregateError(
          [error],
          'capacity output startup subscription cleanup failed',
          { cause: error },
        )
      throw error
    }
    if (await disposeOutputSubscriptions(disposers))
      throw new Error('capacity output startup subscription cleanup failed')
  })()
  // The caller may fail before it reaches the startup barrier.
  void completion.catch(() => undefined)
  return {
    attached,
    completion,
    expect(submitted: readonly string[]) {
      expected = submitted.map((id) => observations.get(id)!)
      settle()
    },
  }
}

async function disposeOutputSubscriptions(disposers: Disposer[]): Promise<number> {
  let failures = 0
  for (const dispose of disposers.reverse()) {
    try {
      await dispose()
    } catch {
      failures++
    }
  }
  return failures
}

class CapacityOutputFixtureLifecycle implements CapacityOutputFixtures {
  private stopPromise: Promise<void> | undefined

  constructor(
    private readonly supervisor: CapacityOutputFixtureSupervisor,
    private readonly producers: readonly {
      readonly terminal: CapacityOutputTerminal
      readonly marker: string
    }[],
    private readonly startup?: ReturnType<typeof observeProducerStartup>,
    private readonly launchFailure?: { error: unknown },
  ) {}

  async started(): Promise<void> {
    try {
      await this.startup?.completion
    } catch (error) {
      if (this.launchFailure)
        throw new AggregateError(
          [this.launchFailure.error, error],
          'capacity output startup failed',
          { cause: error },
        )
      throw error
    }
    if (this.launchFailure) throw this.launchFailure.error
  }

  stop(): Promise<void> {
    this.stopPromise ??= this.startup
      ? this.startup.completion.then(
          () => this.stopOnce(),
          () => this.stopOnce(),
        )
      : this.stopOnce()
    return this.stopPromise
  }

  private async stopOnce(): Promise<void> {
    if (this.producers.length === 0) return
    const observations = this.producers.map(
      ({ marker }) => new CapacityOutputMarkerObservation(marker),
    )
    const disposers: Disposer[] = []
    let acknowledged = 0
    let exited = 0
    let settled = false
    let resolveShutdown: () => void = () => undefined
    let rejectShutdown: (reason: Error) => void = () => undefined
    const shutdown = new Promise<void>((resolve, reject) => {
      resolveShutdown = resolve
      rejectShutdown = reject
    })
    let interrupts = 0
    let primaryFailure: Error | undefined

    try {
      for (const [index, producer] of this.producers.entries()) {
        const observation = observations[index]!
        disposers.push(
          this.supervisor.attach(
            producer.terminal.id,
            producer.terminal.ownerId,
            {
              onData: (data) => {
                if (!observation.consume(data)) return
                acknowledged++
                if (acknowledged === this.producers.length && !settled) {
                  settled = true
                  resolveShutdown()
                }
              },
              onExit: () => {
                if (observation.exited || observation.acknowledged) return
                observation.exited = true
                exited++
                if (!settled) {
                  settled = true
                  rejectShutdown(
                    new Error(
                      `capacity output producer exited before shutdown acknowledgement ` +
                        this.status(observations, acknowledged, exited, interrupts),
                    ),
                  )
                }
              },
            },
            producer.terminal.ownerGeneration,
          ),
        )
      }

      for (const { terminal } of this.producers) {
        this.supervisor.write(
          terminal.id,
          terminal.ownerId,
          '\u0003',
          terminal.ownerGeneration,
        )
        interrupts++
      }

      await withOutputTimeout(
        shutdown,
        () =>
          `capacity output producers did not acknowledge shutdown ` +
          this.status(observations, acknowledged, exited, interrupts),
      )
    } catch (reason) {
      primaryFailure =
        reason instanceof Error
          ? reason
          : new Error(
              `capacity output shutdown failed ` +
                this.status(observations, acknowledged, exited, interrupts),
            )
    }

    const cleanupFailures = await disposeOutputSubscriptions(disposers)

    if (primaryFailure) {
      if (cleanupFailures === 0) throw primaryFailure
      throw new Error(`${primaryFailure.message}; cleanupFailures=${cleanupFailures}`)
    }
    if (cleanupFailures > 0) {
      throw new Error(
        `capacity output shutdown subscription cleanup failed ` +
          `(cleanupFailures=${cleanupFailures}, subscriptions=${disposers.length})`,
      )
    }
  }

  private status(
    observations: readonly CapacityOutputMarkerObservation[],
    acknowledged: number,
    exited: number,
    interrupts: number,
  ): string {
    return (
      `(acknowledged=${acknowledged}/${this.producers.length}, ` +
      `dataCallbacks=${observations.filter((observation) => observation.sawData).length}, ` +
      `exited=${exited}, interrupts=${interrupts}/${this.producers.length})`
    )
  }
}

class CapacityOutputMarkerObservation {
  private tail = ''
  acknowledged = false
  exited = false
  sawData = false

  constructor(private readonly marker: string) {}

  consume(data: string): boolean {
    if (this.acknowledged) return false
    this.sawData = true
    const candidate = this.tail + data
    if (candidate.includes(this.marker)) {
      this.acknowledged = true
      this.tail = ''
      return true
    }
    this.tail = candidate.slice(-(this.marker.length - 1))
    return false
  }
}

async function withOutputTimeout(
  shutdown: Promise<void>,
  timeoutMessage: () => string,
): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      shutdown,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(timeoutMessage())),
          OUTPUT_ACK_TIMEOUT_MS,
        )
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}
