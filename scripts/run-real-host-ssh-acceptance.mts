import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Duplex } from 'node:stream'

import {
  hostPath,
  joinHostPath,
  type Disposer,
  type HostPath,
} from '../src/shared/index.ts'
import type {
  ExecStreamHandle,
  ProjectHost,
} from '../src/main/project-host/project-host.ts'
import { SshHost } from '../src/main/project-host/ssh-host.ts'
import {
  LocalSshIdentitySource,
  type SshIdentitySource,
} from '../src/main/project-host/ssh-identity-source.ts'
import { PtySupervisor } from '../src/main/pty/pty-supervisor.ts'
import {
  verifyLoopbackStream,
  verifyPtyAndProviderObservation,
  verifyTransportCapacity,
} from './real-host-ssh-base-exercises.mts'
import {
  REAL_HOST_SSH_BASE_PHASES,
  REAL_HOST_SSH_CLEANUP_RESERVE_MS,
  REAL_HOST_SSH_DEFAULT_PHASE_TIMEOUT_MS,
  REAL_HOST_SSH_RUN_DEADLINE_MS,
  RealHostPhaseTimeoutError,
  createRealHostSshFailureEvidence,
  initialPersistenceEvidence,
  readRealHostSshConfiguration,
  runWithPhaseDeadline,
  selectCleanupFailureOutcome,
  writeRealHostSshFailureEvidence,
  writeRealHostSshResultEvidence,
  type RealHostSshConfiguration,
  type RealHostSshFailureEvidence,
  type RealHostSshFailureReason,
  type RealHostSshPersistenceEvidence,
  type RealHostSshPhase,
  type RealHostSshResourceEvidence,
  type RealHostSshScenarioOutcome,
} from './real-host-ssh-contract.mts'
import {
  runOptedInPersistenceSuite,
  runSigkillChildMode,
} from './real-host-ssh-persistence.mts'
import {
  RealHostCleanupBlockedError,
  RealHostPrerequisiteRefusedError,
} from './real-host-ssh-persistence-helpers.mts'

const OPERATION_TIMEOUT_MS = 15_000

interface MutableResources {
  rootRegistered: boolean
  watcherActive: boolean
  providerObserverActive: boolean
  loopbackActive: boolean
  streamCount: number
  ownedPersistentSessionCount: number
}

interface AcceptanceState {
  phase: RealHostSshPhase
  interrupted: boolean
  readonly startedAt: number
  readonly runDeadlineAtMs: number
  readonly runAbort: AbortController
  readonly completed: { phase: RealHostSshPhase; durationMs: number }[]
  readonly resources: MutableResources
  readonly supervisor: PtySupervisor
  readonly capacityStreams: ExecStreamHandle[]
  persistence: RealHostSshPersistenceEvidence
  prerequisiteRefusedExpected: boolean
  stopWatch?: Disposer
  loopbackServer?: ExecStreamHandle
  loopbackSocket?: Duplex
  project?: DisposableRemoteProject
}

class DisposableRemoteProject {
  readonly root: HostPath
  readonly markerValue: string
  readonly marker: HostPath

  constructor(root: HostPath, markerValue: string) {
    this.root = root
    this.markerValue = markerValue
    this.marker = this.file('.hvir-real-host-owner')
  }

  file(name: string): HostPath {
    if (!/^(?!\.{1,2}$)[a-z0-9._-]{1,128}$/i.test(name)) {
      throw new Error('Disposable project file name was invalid')
    }
    const value = joinHostPath(this.root, name)
    this.assertContains(value)
    return value
  }

  assertContains(value: HostPath): void {
    if (
      value.hostId !== this.root.hostId ||
      (value.path !== this.root.path && !value.path.startsWith(`${this.root.path}/`))
    ) {
      throw new Error('Remote acceptance path escaped its registered root')
    }
  }
}

async function main(): Promise<number> {
  const configuration = readRealHostSshConfiguration(process.env)
  const inlinePrivateKey = process.env.HVIR_REAL_SSH_PRIVATE_KEY
    ? Buffer.from(process.env.HVIR_REAL_SSH_PRIVATE_KEY, 'utf8')
    : undefined
  const passphrase = process.env.HVIR_REAL_SSH_PASSPHRASE
  delete process.env.HVIR_REAL_SSH_PRIVATE_KEY
  delete process.env.HVIR_REAL_SSH_PASSPHRASE

  if (configuration.kind === 'unavailable') {
    inlinePrivateKey?.fill(0)
    console.error('[real-host:ssh] unavailable: explicit target configuration is absent')
    return 2
  }
  if (configuration.kind === 'invalid') {
    inlinePrivateKey?.fill(0)
    console.error(
      `[real-host:ssh] invalid explicit configuration (${configuration.fields.join(', ')})`,
    )
    const evidence = createRealHostSshFailureEvidence({
      phase: 'configuration',
      reason: 'configuration-invalid',
      durationMs: 0,
      connectionState: 'disconnected',
      watchTier: 'polling',
      resources: emptyResourceEvidence(),
      transports: [],
    })
    await retainFailureEvidence(evidence)
    return 1
  }

  try {
    if (process.argv.includes('--sigkill-child')) {
      return await runSigkillChildMode({
        configuration: configuration.value,
        createHost: () =>
          buildAcceptanceSshHost(
            configuration.value,
            inlinePrivateKey,
            configuration.value.hasPassphrase ? passphrase : undefined,
          ),
      })
    }
    return await runConfiguredAcceptance(
      configuration.value,
      inlinePrivateKey,
      configuration.value.hasPassphrase ? passphrase : undefined,
    )
  } finally {
    inlinePrivateKey?.fill(0)
  }
}

async function runConfiguredAcceptance(
  configuration: RealHostSshConfiguration,
  inlinePrivateKey: Buffer | undefined,
  passphrase: string | undefined,
): Promise<number> {
  const state: AcceptanceState = {
    phase: 'configuration',
    interrupted: false,
    startedAt: performance.now(),
    runDeadlineAtMs: Date.now() + REAL_HOST_SSH_RUN_DEADLINE_MS,
    runAbort: new AbortController(),
    completed: [],
    resources: {
      rootRegistered: false,
      watcherActive: false,
      providerObserverActive: false,
      loopbackActive: false,
      streamCount: 0,
      ownedPersistentSessionCount: 0,
    },
    supervisor: new PtySupervisor(),
    capacityStreams: [],
    persistence: initialPersistenceEvidence(configuration.capabilities),
    prerequisiteRefusedExpected: false,
  }
  let host: SshHost | undefined
  let failure: RealHostSshFailureEvidence | undefined
  const interrupt = (): void => {
    state.interrupted = true
    state.runAbort.abort(new Error('Real-host SSH acceptance was interrupted'))
    state.supervisor.disposeSessions()
    void host?.dispose().catch(() => undefined)
  }
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
    process.on(signal, interrupt)
  }

  try {
    await runPhase(state, 'configuration', () => Promise.resolve())
    await runPhase(state, 'credentials-loaded', async () => {
      const loaded =
        configuration.credential.kind === 'inline'
          ? inlinePrivateKey
          : await readFile(configuration.credential.path)
      try {
        if (!loaded || loaded.length === 0) {
          throw new Error('Explicit SSH identity was empty')
        }
      } finally {
        if (loaded !== inlinePrivateKey) loaded?.fill(0)
      }
    })

    host = buildAcceptanceSshHost(configuration, inlinePrivateKey, passphrase)

    await exerciseRealHost(configuration, host, state, inlinePrivateKey, passphrase)
  } catch (error) {
    if (error instanceof RealHostCleanupBlockedError) {
      const primaryFailurePhase = error.primaryError
        ? (error.primaryPhase ?? state.phase)
        : undefined
      const primaryFailureReason = error.primaryError
        ? classifyFailure(state, error.primaryError)
        : undefined
      state.phase = 'cleanup'
      failure = captureFailure(state, host, 'cleanup-blocked', {
        primaryFailurePhase,
        primaryFailureReason,
      })
    } else {
      failure = captureFailure(state, host, classifyFailure(state, error))
    }
  } finally {
    state.phase = 'cleanup'
    const cleanupStartedAt = performance.now()
    try {
      await withTimeout(cleanupAcceptance(host, state), REAL_HOST_SSH_CLEANUP_RESERVE_MS)
      if (!failure) {
        state.completed.push({
          phase: 'cleanup',
          durationMs: performance.now() - cleanupStartedAt,
        })
        console.log(
          `[real-host:ssh] cleanup OK (${Math.round(performance.now() - cleanupStartedAt)}ms)`,
        )
      }
    } catch {
      const merged = selectCleanupFailureOutcome({
        existingFailure: failure,
        cleanupReason: 'cleanup-failed',
      })
      if (!merged.keepExisting) {
        failure = captureFailure(state, host, merged.reason, {
          primaryFailurePhase: merged.primaryFailurePhase,
          primaryFailureReason: merged.primaryFailureReason,
        })
      }
    } finally {
      try {
        await withTimeout(host?.dispose() ?? Promise.resolve(), OPERATION_TIMEOUT_MS)
      } catch {
        const merged = selectCleanupFailureOutcome({
          existingFailure: failure,
          cleanupReason: 'dispose-failed',
        })
        if (!merged.keepExisting) {
          failure = captureFailure(state, host, merged.reason, {
            primaryFailurePhase: merged.primaryFailurePhase,
            primaryFailureReason: merged.primaryFailureReason,
          })
        }
      }
      for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
        process.removeListener(signal, interrupt)
      }
    }
  }

  if (failure) {
    await retainFailureEvidence(failure)
    console.error(`[real-host:ssh] failed ${JSON.stringify(failure)}`)
    return 1
  }

  const completedPhases = state.completed.map(({ phase }) => phase)
  const expectedBase = REAL_HOST_SSH_BASE_PHASES
  if (!expectedBase.every((phase) => completedPhases.includes(phase))) {
    const incomplete = captureFailure(state, host, 'incomplete')
    await retainFailureEvidence(incomplete)
    console.error(`[real-host:ssh] failed ${JSON.stringify(incomplete)}`)
    return 1
  }
  const resultPayload = {
    schema: 1 as const,
    status: state.prerequisiteRefusedExpected
      ? ('prerequisite-refused' as const)
      : ('passed' as const),
    phases: state.completed.map(({ phase, durationMs }) => ({
      phase,
      durationMs: Math.round(durationMs),
    })),
    totalDurationMs: Math.round(performance.now() - state.startedAt),
    persistence: state.persistence,
  }
  await writeRealHostSshResultEvidence(
    process.env.HVIR_REAL_SSH_ARTIFACT_DIR,
    resultPayload,
  ).catch(() => undefined)
  console.log(`[real-host:ssh] ${resultPayload.status} ${JSON.stringify(resultPayload)}`)
  return 0
}

function buildAcceptanceSshHost(
  configuration: RealHostSshConfiguration,
  inlinePrivateKey: Buffer | undefined,
  passphrase: string | undefined,
  override?: { readonly hostname: string; readonly port: number },
): SshHost {
  return new SshHost({
    config: {
      alias: configuration.alias,
      hostname: override?.hostname ?? configuration.hostname,
      user: configuration.user,
      port: override?.port ?? configuration.port,
      identityFiles: [],
    },
    identitySource: acceptanceIdentitySource(configuration, inlinePrivateKey),
    trust: {
      trustedHostKey: () => configuration.trustedHostKey,
      rememberHostKey: () =>
        Promise.reject(new Error('Real-host acceptance trust is pinned')),
    },
    prompter: {
      prompt: (request) => {
        if (request.kind === 'passphrase' && passphrase) {
          return Promise.resolve([passphrase])
        }
        return Promise.resolve(undefined)
      },
    },
    pollIntervalMs: 100,
    watchdogIntervalMs: 500,
    refreshPulseIntervalMs: 1_000,
    slowScanIntervalMs: 100,
    maxSlowScanIntervalMs: 500,
    maxConcurrentExecs: 8,
  })
}

function acceptanceIdentitySource(
  configuration: RealHostSshConfiguration,
  inlinePrivateKey: Buffer | undefined,
): SshIdentitySource {
  if (configuration.credential.kind === 'file') {
    const path = configuration.credential.path
    const local: Pick<ProjectHost, 'readFile'> = {
      readFile: (qualifiedPath) => readFile(qualifiedPath.path),
    }
    return new LocalSshIdentitySource(local, [path])
  }
  const path = 'explicit-real-host-identity'
  return {
    candidatePaths: [path],
    acquire(candidate, signal) {
      if (candidate !== path || signal.aborted) return Promise.resolve(undefined)
      let privateKey = inlinePrivateKey ? Buffer.from(inlinePrivateKey) : undefined
      if (!privateKey) return Promise.resolve(undefined)
      if (signal.aborted) {
        privateKey.fill(0)
        return Promise.resolve(undefined)
      }
      return Promise.resolve({
        path,
        get privateKey() {
          if (!privateKey) throw new Error('SSH identity lease is released')
          return privateKey
        },
        release() {
          privateKey?.fill(0)
          privateKey = undefined
        },
      })
    },
  }
}

async function exerciseRealHost(
  configuration: RealHostSshConfiguration,
  host: SshHost,
  state: AcceptanceState,
  inlinePrivateKey: Buffer | undefined,
  passphrase: string | undefined,
): Promise<void> {
  await runPhase(state, 'connected', () => withTimeout(host.connect()))

  await runPhase(state, 'root-registered', async () => {
    const configuredParent = hostPath(host.hostId, configuration.rootParent)
    const parent = await withTimeout(host.realpath(configuredParent))
    const parentStat = await withTimeout(host.stat(parent))
    if (parentStat.type !== 'dir')
      throw new Error('Configured root parent is not a directory')
    const root = joinHostPath(parent, `hvir-real-host-${randomUUID()}`)
    const project = new DisposableRemoteProject(root, randomUUID())
    state.project = project
    state.resources.rootRegistered = true
    const created = await withTimeout(
      host.exec('sh', [
        '-c',
        'umask 077; mkdir "$1" && { printf "%s" "$2" > "$3" || { rmdir "$1"; exit 1; }; }',
        'hvir-real-host-root',
        root.path,
        project.markerValue,
        project.marker.path,
      ]),
    )
    if (created.code !== 0)
      throw new Error('Disposable project root could not be created')
    const canonicalRoot = await withTimeout(host.realpath(root))
    if (canonicalRoot.hostId !== root.hostId || canonicalRoot.path !== root.path) {
      throw new Error('Disposable project root canonicalized outside its expected path')
    }
  })

  const project = requireProject(state)
  await runPhase(state, 'exec', async () => {
    const result = await withTimeout(host.exec('pwd', [], { cwd: project.root }))
    if (result.code !== 0 || result.stdout.trim() !== project.root.path) {
      throw new Error('Remote exec did not preserve the registered root')
    }
    const nonzero = await withTimeout(
      host.exec('sh', ['-c', 'exit 23'], { cwd: project.root }),
    )
    if (nonzero.code !== 23) throw new Error('Remote exec lost its exit status')
  })

  const sftpFile = project.file('sftp-contract.txt')
  await runPhase(state, 'sftp', async () => {
    const value = `sftp-${randomUUID()}`
    await withTimeout(host.writeFile(sftpFile, value))
    if ((await withTimeout(host.readTextFile(sftpFile))) !== value) {
      throw new Error('SFTP round-trip did not preserve exact bytes')
    }
    const stat = await withTimeout(host.stat(sftpFile))
    const entries = await withTimeout(host.readdir(project.root))
    if (
      stat.type !== 'file' ||
      !entries.some(({ name }) => name === 'sftp-contract.txt')
    ) {
      throw new Error('SFTP stat/readdir contract failed')
    }
  })

  await runPhase(state, 'watch', async () => {
    const changed = new Promise<void>((resolve) => {
      state.stopWatch = host.watch(
        project.root,
        (event) => {
          if (
            event.synthetic === undefined &&
            event.path.hostId === sftpFile.hostId &&
            event.path.path === sftpFile.path
          ) {
            resolve()
          }
        },
        { recursive: true },
      )
    })
    state.resources.watcherActive = true
    await delay(300)
    await withTimeout(host.writeFile(sftpFile, `watch-${randomUUID()}`))
    await withTimeout(changed)
    await state.stopWatch?.()
    state.stopWatch = undefined
    state.resources.watcherActive = false
  })

  await runPhase(state, 'pty-provider-observation', async () => {
    await verifyPtyAndProviderObservation(host, project.root, state, withTimeout)
  })

  await runPhase(state, 'loopback-stream', async () => {
    await verifyLoopbackStream(host, project.root, state, withTimeout)
  })

  await runPhase(state, 'transport-capacity', async () => {
    await verifyTransportCapacity(host, project.root, state, withTimeout)
  })

  await runPhase(state, 'reconnected', async () => {
    await withTimeout(host.dispose())
    if (host.connectionState !== 'disconnected') {
      throw new Error('Explicit SSH disconnect did not settle')
    }
    await withTimeout(host.connect())
    if ((await withTimeout(host.readTextFile(project.marker))) !== project.markerValue) {
      throw new Error('Reconnect did not recover the registered project root')
    }
  })

  if (configuration.capabilities.includes('persistence')) {
    const outcome = await runOptedInPersistenceSuite({
      configuration,
      projectRoot: project.root,
      createHost: (override) =>
        buildAcceptanceSshHost(configuration, inlinePrivateKey, passphrase, override),
      inlinePrivateKey,
      passphrase,
      runPhase: (phase, task, timeoutMs) => runPhase(state, phase, task, timeoutMs),
      updatePersistence: (patch) => {
        state.persistence = {
          ...state.persistence,
          ...patch,
          scenarios: patch.scenarios ?? state.persistence.scenarios,
        }
      },
      setScenarioOutcome: (
        scenario: keyof RealHostSshPersistenceEvidence['scenarios'],
        value: RealHostSshScenarioOutcome,
      ) => {
        state.persistence = {
          ...state.persistence,
          scenarios: { ...state.persistence.scenarios, [scenario]: value },
        }
      },
      setOwnedSessionCount: (count) => {
        state.resources.ownedPersistentSessionCount = count
      },
    })
    state.prerequisiteRefusedExpected = outcome.prerequisiteRefusedExpected
  }
}

async function cleanupAcceptance(
  host: SshHost | undefined,
  state: AcceptanceState,
): Promise<void> {
  await state.stopWatch?.()
  state.stopWatch = undefined
  state.resources.watcherActive = false

  state.loopbackSocket?.destroy()
  state.loopbackSocket = undefined
  state.loopbackServer?.dispose()
  state.loopbackServer = undefined
  state.resources.loopbackActive = false

  const openCapacityStreams = state.capacityStreams.splice(0)
  for (const stream of openCapacityStreams) stream.dispose()
  state.resources.streamCount = Math.max(
    0,
    state.resources.streamCount - openCapacityStreams.length,
  )
  await state.supervisor.disposeAllAndWait(5_000)
  state.resources.providerObserverActive = false
  state.resources.streamCount = 0

  const project = state.project
  if (host) {
    await withTimeout(host.dispose())
    // The acceptance commands never background work. Give the SSH server one
    // bounded turn to reap any channel closed by the old client generation.
    await delay(250)
  }
  if (host && project && state.resources.rootRegistered) {
    await withTimeout(host.connect())
    let rootExists = false
    try {
      const stat = await withTimeout(host.stat(project.root))
      if (stat.type !== 'dir') throw new Error('Disposable project root changed type')
      rootExists = true
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw new Error('Disposable root state was unreadable', { cause: error })
      }
    }
    if (!rootExists) {
      state.resources.rootRegistered = false
      await withTimeout(host.dispose())
      return
    }
    if ((await withTimeout(host.readTextFile(project.marker))) !== project.markerValue) {
      throw new Error('Disposable root ownership marker did not match')
    }
    const removed = await withTimeout(
      host.exec('sh', [
        '-c',
        'expected=$1; marker=$2; root=$3; [ -f "$marker" ] && [ "$(cat -- "$marker")" = "$expected" ] && rm -rf -- "$root"',
        'hvir-real-host-cleanup',
        project.markerValue,
        project.marker.path,
        project.root.path,
      ]),
    )
    if (removed.code !== 0) throw new Error('Disposable project cleanup failed')
    let absent = false
    try {
      await withTimeout(host.stat(project.root))
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw new Error('Removed root state was unreadable', { cause: error })
      }
      absent = true
    }
    if (!absent) throw new Error('Disposable project root remained after cleanup')
    state.resources.rootRegistered = false
  }
  await withTimeout(host?.dispose() ?? Promise.resolve())
}

async function runPhase(
  state: AcceptanceState,
  phase: RealHostSshPhase,
  task: (signal: AbortSignal) => Promise<void>,
  phaseTimeoutMs = REAL_HOST_SSH_DEFAULT_PHASE_TIMEOUT_MS,
): Promise<void> {
  state.phase = phase
  if (state.interrupted) throw new Error('Real-host SSH acceptance was interrupted')
  const startedAt = performance.now()
  await runWithPhaseDeadline({
    phase,
    phaseTimeoutMs,
    runDeadlineAtMs: state.runDeadlineAtMs,
    cleanupReserveMs: REAL_HOST_SSH_CLEANUP_RESERVE_MS,
    parentSignal: state.runAbort.signal,
    task,
  })
  if (state.interrupted) throw new Error('Real-host SSH acceptance was interrupted')
  const durationMs = performance.now() - startedAt
  state.completed.push({ phase, durationMs })
  console.log(`[real-host:ssh] ${phase} OK (${Math.round(durationMs)}ms)`)
}

function requireProject(state: AcceptanceState): DisposableRemoteProject {
  if (!state.project) throw new Error('Disposable project root was not registered')
  return state.project
}

function captureFailure(
  state: AcceptanceState,
  host: SshHost | undefined,
  reason: RealHostSshFailureReason,
  primary?: {
    readonly primaryFailurePhase?: RealHostSshPhase
    readonly primaryFailureReason?: RealHostSshFailureReason
  },
): RealHostSshFailureEvidence {
  return createRealHostSshFailureEvidence({
    phase: state.phase,
    reason,
    ...(primary?.primaryFailurePhase
      ? { primaryFailurePhase: primary.primaryFailurePhase }
      : {}),
    ...(primary?.primaryFailureReason
      ? { primaryFailureReason: primary.primaryFailureReason }
      : {}),
    durationMs: performance.now() - state.startedAt,
    connectionState: host?.connectionState ?? 'disconnected',
    watchTier: host?.watchTier ?? 'polling',
    resources: resourceEvidence(state),
    transports: host?.transportDiagnostics() ?? [],
    persistence: state.persistence,
  })
}

function classifyFailure(
  state: AcceptanceState,
  error: unknown,
): RealHostSshFailureReason {
  if (state.interrupted) return 'interrupted'
  if (error instanceof RealHostPrerequisiteRefusedError) return 'prerequisite-refused'
  if (error instanceof RealHostCleanupBlockedError) return 'cleanup-blocked'
  if (
    error instanceof RealHostPhaseTimeoutError ||
    (error instanceof Error && error.message === 'Real-host SSH operation timed out')
  ) {
    return 'operation-timeout'
  }
  return 'operation-failed'
}

function resourceEvidence(state: AcceptanceState): RealHostSshResourceEvidence {
  return {
    rootRegistered: state.resources.rootRegistered,
    watcherActive: state.resources.watcherActive,
    ptyCount: state.supervisor.list().length,
    providerObserverActive: state.resources.providerObserverActive,
    loopbackActive: state.resources.loopbackActive,
    streamCount: state.resources.streamCount,
    ownedPersistentSessionCount: state.resources.ownedPersistentSessionCount,
  }
}

function emptyResourceEvidence(): RealHostSshResourceEvidence {
  return {
    rootRegistered: false,
    watcherActive: false,
    ptyCount: 0,
    providerObserverActive: false,
    loopbackActive: false,
    streamCount: 0,
  }
}

async function retainFailureEvidence(
  evidence: RealHostSshFailureEvidence,
): Promise<void> {
  try {
    if (
      await writeRealHostSshFailureEvidence(
        process.env.HVIR_REAL_SSH_ARTIFACT_DIR,
        evidence,
      )
    ) {
      console.error('[real-host:ssh] retained bounded failure evidence')
    }
  } catch {
    console.error('[real-host:ssh] failed to retain bounded failure evidence')
  }
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs = OPERATION_TIMEOUT_MS,
): Promise<T> {
  return withOverallTimeout(operation, timeoutMs)
}

async function withOverallTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Real-host SSH operation timed out')),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code
  return code === 2 || code === 'ENOENT'
}

void main().then(
  (exitCode) => {
    process.exitCode = exitCode
  },
  async () => {
    const evidence = createRealHostSshFailureEvidence({
      phase: 'configuration',
      reason: 'launcher-failed',
      durationMs: 0,
      connectionState: 'disconnected',
      watchTier: 'polling',
      resources: emptyResourceEvidence(),
      transports: [],
    })
    await retainFailureEvidence(evidence)
    console.error(`[real-host:ssh] failed ${JSON.stringify(evidence)}`)
    process.exitCode = 1
  },
)
