import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  asHarnessProfileId,
  hostPath,
  joinHostPath,
  localPath,
  type Disposer,
  type HostPath,
} from '../src/shared/index.ts'
import { plainShellProvider } from '../src/main/harness/harness-provider.ts'
import { LocalHost } from '../src/main/project-host/local-host.ts'
import type { PersistentTerminalUnavailableCode } from '../src/main/project-host/persistent-terminal-port.ts'
import type { SshHost } from '../src/main/project-host/ssh-host.ts'
import {
  PtyPersistentUnavailableError,
  PtySupervisor,
  type ManagedPty,
} from '../src/main/pty/pty-supervisor.ts'
import { PersistentSshLifecycleCoordinator } from '../src/main/terminal/persistent-ssh-lifecycle.ts'
import {
  TerminalSessionRegistry,
  type PersistentTerminalSessionRecord,
} from '../src/main/terminal/session-registry.ts'
import { TerminalLifecyclePublication } from '../src/main/terminal/terminal-lifecycle-publication.ts'
import type {
  RealHostSshConfiguration,
  RealHostSshPhase,
} from './real-host-ssh-contract.mts'

export const PERSISTENCE_OWNER_ID = 1
export const PERSISTENCE_TIMEOUT_MS = 20_000
export const PERSISTENCE_DISPOSE_TIMEOUT_MS = 15_000

export class RealHostPrerequisiteRefusedError extends Error {
  constructor(
    readonly code: PersistentTerminalUnavailableCode,
    message: string,
  ) {
    super(message)
    this.name = 'RealHostPrerequisiteRefusedError'
  }
}

export class RealHostCleanupBlockedError extends Error {
  readonly primaryPhase?: RealHostSshPhase
  readonly primaryError?: Error

  constructor(
    readonly remainingOwnedSessions: number,
    message: string,
    primary?: { readonly phase?: RealHostSshPhase; readonly error?: Error },
  ) {
    super(message)
    this.name = 'RealHostCleanupBlockedError'
    this.primaryPhase = primary?.phase
    this.primaryError = primary?.error
  }
}

export interface PersistenceStack {
  readonly localHost: LocalHost
  readonly registryDir: string
  readonly registryPath: HostPath
  readonly sessions: TerminalSessionRegistry
  readonly supervisor: PtySupervisor
  readonly lifecycle: TerminalLifecyclePublication
  readonly coordinator: PersistentSshLifecycleCoordinator
  disposeRuntime(): Promise<void>
}

export async function openPersistenceStack(options: {
  readonly getHost: (hostId: string) => SshHost | undefined
  readonly registryDir?: string
  readonly defaultOwnerLineage?: string
}): Promise<PersistenceStack> {
  const localHost = new LocalHost()
  await localHost.connect()
  const registryDir =
    options.registryDir ?? (await mkdtemp(join(tmpdir(), 'hvir-real-ssh-reg-')))
  const registryPath = localPath(join(registryDir, 'terminal-sessions.json'))
  const sessions = await TerminalSessionRegistry.load(
    localHost,
    registryPath,
    undefined,
    options.defaultOwnerLineage,
  )
  const supervisor = new PtySupervisor()
  const lifecycle = new TerminalLifecyclePublication()
  const coordinator = new PersistentSshLifecycleCoordinator({
    ptySupervisor: supervisor,
    sessions,
    lifecycle,
    getHost: options.getHost,
  })
  return {
    localHost,
    registryDir,
    registryPath,
    sessions,
    supervisor,
    lifecycle,
    coordinator,
    async disposeRuntime(): Promise<void> {
      coordinator.dispose()
      lifecycle.dispose()
      await withDeadline(
        (async () => {
          await supervisor.disposeAllAndWait(5_000)
          await sessions.flush()
          await localHost.dispose()
        })(),
        PERSISTENCE_DISPOSE_TIMEOUT_MS,
        'Persistent SSH acceptance runtime disposal timed out',
      )
    },
  }
}

/**
 * Terminates a tracked owned persistent SSH session and untracks it ONLY after
 * exact remote termination (`terminated`) or confirmed absence (`already-absent`).
 * Any error, timeout, or pending/unavailable outcome keeps the session tracked so
 * outer cleanup retries it and classifies `cleanup-blocked` if still unresolved.
 */
export async function terminateAndUntrackIfConfirmed(options: {
  readonly terminate: (id: string) => Promise<{ readonly outcome: string }>
  readonly id: string
  readonly untrackOwnedSession: (id: string) => void
  readonly timeoutMs?: number
}): Promise<boolean> {
  try {
    const result = await withDeadline(
      options.terminate(options.id),
      options.timeoutMs ?? PERSISTENCE_TIMEOUT_MS,
    )
    if (result.outcome === 'terminated' || result.outcome === 'already-absent') {
      options.untrackOwnedSession(options.id)
      return true
    }
    return false
  } catch {
    return false
  }
}

export async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('Real-host SSH operation aborted')
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error('Real-host SSH operation aborted'),
      )
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function removeRegistryDirectory(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

export interface SpawnedPersistentSession {
  readonly id: string
  readonly managed: ManagedPty
  readonly record: PersistentTerminalSessionRecord
}

export async function spawnPersistentShell(
  stack: PersistenceStack,
  host: SshHost,
  workspaceRoot: HostPath,
  options?: {
    readonly sessionId?: string
    readonly title?: string
    readonly cols?: number
    readonly rows?: number
  },
): Promise<SpawnedPersistentSession> {
  const id = options?.sessionId ?? randomUUID()
  const preSpawn = {
    id,
    providerId: plainShellProvider.manifest.id,
    profileId: asHarnessProfileId('plain-shell-default'),
    launchRevision: 1,
    workspaceRoot,
    cwd: workspaceRoot,
    title: options?.title ?? 'Real-host persistent shell',
    position: 0,
    active: true,
  }
  const callbacks = stack.coordinator.buildSpawnCallbacks(preSpawn)
  let managed: ManagedPty
  try {
    managed = await withDeadline(
      stack.supervisor.spawn({
        host,
        provider: plainShellProvider,
        persistent: callbacks,
        cwd: workspaceRoot,
        workspaceRoot,
        ownerId: PERSISTENCE_OWNER_ID,
        ownerGeneration: 1,
        sessionId: id,
        cols: options?.cols ?? 80,
        rows: options?.rows ?? 24,
      }),
      PERSISTENCE_TIMEOUT_MS,
      'Persistent SSH shell launch timed out',
    )
  } catch (error) {
    if (error instanceof PtyPersistentUnavailableError) {
      const code = normalizeUnavailableCode(error.reason)
      throw new RealHostPrerequisiteRefusedError(code, error.message)
    }
    throw error
  }
  await stack.sessions.flush()
  const record = stack.sessions.getPersistentSession(id)
  if (!record?.target) {
    throw new Error('Persistent SSH session record lacked confirmed remote identity')
  }
  return { id, managed, record }
}

export interface TickWorkloadHandle {
  readonly parentPid: number
  readonly childPid: number
  readonly parentLog: HostPath
  readonly childLog: HostPath
  readonly stopFlag: HostPath
}

/**
 * Starts a POSIX parent + independent child workload inside an attached
 * persistent SSH terminal. Both processes write `<remoteEpoch>:<tick>:<pid>`
 * lines every ~500ms so we can prove continuous execution strictly inside an
 * offline window without relying on buffered terminal output.
 */
export async function startParentChildTickWorkload(
  stack: PersistenceStack,
  host: SshHost,
  managed: ManagedPty,
  workspaceRoot: HostPath,
  prefix: string,
): Promise<TickWorkloadHandle> {
  const parentLog = joinHostPath(workspaceRoot, `${prefix}-parent.ticks`)
  const childLog = joinHostPath(workspaceRoot, `${prefix}-child.ticks`)
  const pidFile = joinHostPath(workspaceRoot, `${prefix}-pids.txt`)
  const stopFlag = joinHostPath(workspaceRoot, `${prefix}-stop`)
  const scriptFile = joinHostPath(workspaceRoot, `${prefix}-runner.sh`)

  const script = [
    '#!/bin/sh',
    'set -u',
    `PARENT_LOG=${shellQuote(parentLog.path)}`,
    `CHILD_LOG=${shellQuote(childLog.path)}`,
    `PID_FILE=${shellQuote(pidFile.path)}`,
    `STOP_FLAG=${shellQuote(stopFlag.path)}`,
    'sh -c \'t=0; while [ ! -f "$2" ]; do t=$((t + 1)); printf "%s:%s:%s\\n" "$(date +%s)" "$t" "$$" >> "$1"; sleep 0.5; done\' hvir-child "$CHILD_LOG" "$STOP_FLAG" &',
    'CHILD_PID=$!',
    'PARENT_PID=$$',
    'printf "%s:%s\\n" "$PARENT_PID" "$CHILD_PID" > "$PID_FILE"',
    't=0',
    'while [ ! -f "$STOP_FLAG" ]; do',
    '  t=$((t + 1))',
    '  printf "%s:%s:%s\\n" "$(date +%s)" "$t" "$PARENT_PID" >> "$PARENT_LOG"',
    '  sleep 0.5',
    'done',
    'wait "$CHILD_PID" 2>/dev/null || true',
    '',
  ].join('\n')

  await withDeadline(host.writeFile(scriptFile, script), PERSISTENCE_TIMEOUT_MS)
  await withDeadline(host.exec('chmod', ['700', scriptFile.path]), PERSISTENCE_TIMEOUT_MS)

  await withDeadline(
    stack.supervisor.writeConfirmed(
      managed.id,
      PERSISTENCE_OWNER_ID,
      `sh ${shellQuote(scriptFile.path)} &\r`,
      managed.ownerGeneration,
    ),
    PERSISTENCE_TIMEOUT_MS,
  )

  const pids = await waitUntil(
    async () => {
      try {
        const text = (await host.readTextFile(pidFile)).trim()
        const match = /^([1-9][0-9]*):([1-9][0-9]*)$/.exec(text)
        if (!match) return undefined
        return { parentPid: Number(match[1]), childPid: Number(match[2]) }
      } catch {
        return undefined
      }
    },
    PERSISTENCE_TIMEOUT_MS,
    'Parent/child workload did not report PIDs',
  )

  await waitUntil(
    async () => {
      const parentTicks = await readTicks(host, parentLog)
      const childTicks = await readTicks(host, childLog)
      return parentTicks.length >= 2 && childTicks.length >= 2 ? true : undefined
    },
    PERSISTENCE_TIMEOUT_MS,
    'Parent/child workload did not emit initial ticks',
  )

  return {
    parentPid: pids.parentPid,
    childPid: pids.childPid,
    parentLog,
    childLog,
    stopFlag,
  }
}

export interface TickSample {
  readonly epoch: number
  readonly tick: number
  readonly pid: number
}

export async function readTicks(
  host: SshHost,
  file: HostPath,
): Promise<readonly TickSample[]> {
  try {
    const content = await host.readTextFile(file)
    const samples: TickSample[] = []
    for (const line of content.split('\n')) {
      const match = /^([0-9]+):([0-9]+):([0-9]+)$/.exec(line.trim())
      if (!match) continue
      samples.push({
        epoch: Number(match[1]),
        tick: Number(match[2]),
        pid: Number(match[3]),
      })
    }
    return samples
  } catch {
    return []
  }
}

export async function readRemoteEpoch(host: SshHost): Promise<number> {
  const result = await withDeadline(host.exec('date', ['+%s']), PERSISTENCE_TIMEOUT_MS)
  const parsed = Number(result.stdout.trim())
  if (result.code !== 0 || !Number.isSafeInteger(parsed)) {
    throw new Error('Could not read remote epoch clock')
  }
  return parsed
}

export async function assertRemoteProcessesAlive(
  host: SshHost,
  pids: readonly number[],
): Promise<void> {
  for (const pid of pids) {
    const check = await withDeadline(
      host.exec('kill', ['-0', String(pid)]),
      PERSISTENCE_TIMEOUT_MS,
    )
    if (check.code !== 0) {
      throw new Error('Expected remote workload process did not survive')
    }
  }
}

export async function stopTickWorkload(
  host: SshHost,
  workload: TickWorkloadHandle,
): Promise<void> {
  await withDeadline(host.writeFile(workload.stopFlag, 'stop\n'), PERSISTENCE_TIMEOUT_MS)
}

export async function waitForTerminalOutput(
  supervisor: PtySupervisor,
  managed: ManagedPty,
  marker: string,
  timeoutMs = PERSISTENCE_TIMEOUT_MS,
): Promise<string> {
  let buffer = ''
  let dispose: Disposer = () => undefined
  try {
    await withDeadline(
      new Promise<void>((resolve) => {
        dispose = supervisor.attach(
          managed.id,
          PERSISTENCE_OWNER_ID,
          {
            onData: (chunk) => {
              buffer = `${buffer}${chunk}`.slice(-65_536)
              const plain = stripAnsi(buffer)
              if (buffer.includes(marker) || plain.includes(marker)) resolve()
            },
          },
          managed.ownerGeneration,
        )
      }),
      timeoutMs,
      'Timed out waiting for persistent SSH terminal output',
    )
    return buffer
  } finally {
    await dispose()
  }
}

function stripAnsi(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) !== 0x1b) {
      out += value[i]
      continue
    }
    const next = value[i + 1]
    if (next === '[') {
      i += 2
      while (i < value.length) {
        const code = value.charCodeAt(i)
        if (code >= 0x40 && code <= 0x7e) break
        i++
      }
      continue
    }
    if (next === ']') {
      i += 2
      while (i < value.length) {
        const code = value.charCodeAt(i)
        if (code === 0x07) break
        if (code === 0x1b && value[i + 1] === '\\') {
          i++
          break
        }
        i++
      }
      continue
    }
    out += value[i]
  }
  return out
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export async function waitUntil<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
  timeoutMessage: string,
  pollMs = 200,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value !== undefined) return value
    await sleep(pollMs)
  }
  throw new Error(timeoutMessage)
}

export async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message = 'Real-host SSH operation timed out',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeUnavailableCode(reason: string): PersistentTerminalUnavailableCode {
  switch (reason) {
    case 'tmux-missing':
    case 'tmux-unsupported-version':
    case 'terminfo-unavailable':
    case 'namespace-unsafe':
    case 'server-incompatible':
    case 'transport-unavailable':
      return reason
    default:
      return 'transport-unavailable'
  }
}

export async function runSigkillChildMode(options: {
  readonly configuration: RealHostSshConfiguration
  readonly createHost: () => SshHost
}): Promise<number> {
  const registryDir = process.env.HVIR_REAL_SSH_SIGKILL_REGISTRY_DIR
  const rootPath = process.env.HVIR_REAL_SSH_SIGKILL_ROOT
  if (!registryDir || !rootPath) {
    console.error('[real-host:ssh] sigkill child missing required state parameters')
    return 1
  }
  const host = options.createHost()
  await withDeadline(host.connect(), PERSISTENCE_TIMEOUT_MS)
  const stack = await openPersistenceStack({
    getHost: (hostId) => (hostId === host.hostId ? host : undefined),
    registryDir,
  })
  const workspaceRoot = hostPath(host.hostId, rootPath)
  const spawned = await spawnPersistentShell(stack, host, workspaceRoot, {
    title: 'Real-host SIGKILL shell',
  })
  const workload = await startParentChildTickWorkload(
    stack,
    host,
    spawned.managed,
    workspaceRoot,
    'sigkill',
  )
  const remoteEpoch = await readRemoteEpoch(host)
  await stack.sessions.flush()
  console.log(
    `HVIR_SIGKILL_CHILD_READY ${JSON.stringify({
      sessionId: spawned.id,
      parentPid: workload.parentPid,
      childPid: workload.childPid,
      remoteEpoch,
    })}`,
  )
  // Stay alive in steady state until the parent delivers SIGKILL.
  await new Promise<void>(() => undefined)
  return 0
}

export async function runSigkillChildAndKill(options: {
  readonly configuration: RealHostSshConfiguration
  readonly projectRoot: HostPath
  readonly registryDir: string
  readonly inlinePrivateKey: Buffer | undefined
  readonly passphrase: string | undefined
}): Promise<{
  readonly sessionId: string
  readonly parentPid: number
  readonly childPid: number
  readonly remoteEpoch: number
}> {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HVIR_REAL_SSH_HOST: options.configuration.hostname,
    HVIR_REAL_SSH_PORT: String(options.configuration.port),
    HVIR_REAL_SSH_USER: options.configuration.user,
    HVIR_REAL_SSH_HOST_KEY: options.configuration.trustedHostKey,
    HVIR_REAL_SSH_ROOT_PARENT: options.configuration.rootParent,
    HVIR_REAL_SSH_CAPABILITIES: 'persistence',
    HVIR_REAL_SSH_SIGKILL_REGISTRY_DIR: options.registryDir,
    HVIR_REAL_SSH_SIGKILL_ROOT: options.projectRoot.path,
  }
  delete childEnv.HVIR_REAL_SSH_OUTAGE_MS
  delete childEnv.HVIR_REAL_SSH_REBOOT_COMMAND
  delete childEnv.HVIR_REAL_SSH_REBOOT_TIMEOUT_MS
  delete childEnv.HVIR_REAL_SSH_EXPECT_PREREQUISITE_REFUSAL
  if (options.configuration.credential.kind === 'file') {
    childEnv.HVIR_REAL_SSH_IDENTITY_FILE = options.configuration.credential.path
    delete childEnv.HVIR_REAL_SSH_PRIVATE_KEY
  } else if (options.inlinePrivateKey) {
    childEnv.HVIR_REAL_SSH_PRIVATE_KEY = options.inlinePrivateKey.toString('utf8')
    delete childEnv.HVIR_REAL_SSH_IDENTITY_FILE
  }
  if (options.passphrase) {
    childEnv.HVIR_REAL_SSH_PASSPHRASE = options.passphrase
  }

  const child = spawn(process.execPath, [process.argv[1]!, '--sigkill-child'], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let stdout = ''
  const ready = new Promise<{
    readonly sessionId: string
    readonly parentPid: number
    readonly childPid: number
    readonly remoteEpoch: number
  }>((resolve, reject) => {
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      for (const line of stdout.split('\n')) {
        if (!line.startsWith('HVIR_SIGKILL_CHILD_READY ')) continue
        try {
          resolve(
            JSON.parse(line.slice('HVIR_SIGKILL_CHILD_READY '.length)) as {
              readonly sessionId: string
              readonly parentPid: number
              readonly childPid: number
              readonly remoteEpoch: number
            },
          )
        } catch (error) {
          reject(
            error instanceof Error ? error : new Error('Invalid SIGKILL child payload'),
          )
        }
      }
    })
    child.once('exit', (code, signal) => {
      reject(
        new Error(
          `SIGKILL child exited before ready (code=${code ?? 'null'} signal=${signal ?? 'null'})`,
        ),
      )
    })
    child.once('error', reject)
  })

  try {
    const info = await withDeadline(ready, 30_000, 'SIGKILL child did not become ready')
    const killed = new Promise<NodeJS.Signals | null>((resolve) => {
      child.once('exit', (_code, signal) => resolve(signal))
    })
    child.kill('SIGKILL')
    const exitSignal = await withDeadline(
      killed,
      10_000,
      'SIGKILL child did not terminate after SIGKILL',
    )
    if (exitSignal !== 'SIGKILL') {
      throw new Error(`Expected child exit signal SIGKILL, got ${exitSignal ?? 'none'}`)
    }
    return info
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
    throw error
  }
}
