import { spawn } from 'node:child_process'

import type { HostPath } from '../src/shared/index.ts'
import type { SshHost } from '../src/main/project-host/ssh-host.ts'
import {
  PERSISTENCE_OWNER_ID,
  PERSISTENCE_TIMEOUT_MS,
  sleepWithSignal,
  spawnPersistentShell,
  terminateAndUntrackIfConfirmed,
  withDeadline,
  type PersistenceStack,
} from './real-host-ssh-persistence-helpers.mts'

export interface HostRebootVerificationOptions {
  readonly stack: PersistenceStack
  readonly host: SshHost
  readonly workspaceRoot: HostPath
  readonly rebootCommand: string
  readonly rebootTimeoutMs: number
  readonly signal?: AbortSignal
  readonly reconnectHost: () => Promise<SshHost>
  readonly trackOwnedSession: (id: string) => void
  readonly untrackOwnedSession: (id: string) => void
  readonly invokeRebootCommand?: (command: string, signal?: AbortSignal) => Promise<void>
  readonly initialWaitMs?: number
  readonly pollIntervalMs?: number
}

/**
 * Disposable-VM host reboot proof (ADR-097):
 * - Spawns an owned persistent SSH session and detaches cleanly.
 * - Invokes the operator-supplied external reboot command (zero production hooks).
 * - Waits within a bounded deadline for SSH connectivity to return.
 * - Reconciles the persisted record and verifies truthful `confirmed-absent` loss
 *   without claiming process continuity across host reboot.
 */
export async function verifyHostRebootLoss(
  options: HostRebootVerificationOptions,
): Promise<SshHost> {
  const {
    stack,
    workspaceRoot,
    rebootCommand,
    rebootTimeoutMs,
    signal,
    reconnectHost,
    trackOwnedSession,
    untrackOwnedSession,
  } = options
  const invokeReboot = options.invokeRebootCommand ?? runExternalRebootCommand
  const initialWaitMs = options.initialWaitMs ?? 5_000
  const pollIntervalMs = options.pollIntervalMs ?? 3_000

  let currentHost = options.host
  const spawned = await spawnPersistentShell(stack, currentHost, workspaceRoot, {
    title: 'Real-host disposable VM reboot shell',
  })
  trackOwnedSession(spawned.id)

  await withDeadline(stack.sessions.flush(), PERSISTENCE_TIMEOUT_MS)
  stack.supervisor.disposeSessions()
  await withDeadline(currentHost.dispose(), PERSISTENCE_TIMEOUT_MS)

  await invokeReboot(rebootCommand, signal)

  const deadlineAt = Date.now() + rebootTimeoutMs
  if (initialWaitMs > 0) {
    await sleepWithSignal(Math.min(initialWaitMs, rebootTimeoutMs), signal)
  }

  let reconnected: SshHost | undefined
  while (Date.now() < deadlineAt) {
    signal?.throwIfAborted()
    try {
      reconnected = await withDeadline(
        reconnectHost(),
        Math.min(PERSISTENCE_TIMEOUT_MS, Math.max(1_000, deadlineAt - Date.now())),
      )
      break
    } catch {
      const remaining = deadlineAt - Date.now()
      if (remaining <= 0) break
      await sleepWithSignal(Math.min(pollIntervalMs, remaining), signal)
    }
  }
  if (!reconnected) {
    throw new Error('Disposable SSH host did not return before host-reboot deadline')
  }
  currentHost = reconnected

  await withDeadline(stack.coordinator.reconcileHost(currentHost), PERSISTENCE_TIMEOUT_MS)
  const reattached = await withDeadline(
    stack.coordinator.reattach({
      id: spawned.id,
      workspaceRoot,
      ownerId: PERSISTENCE_OWNER_ID,
      ownerGeneration: 2,
      cols: 80,
      rows: 24,
    }),
    PERSISTENCE_TIMEOUT_MS,
  )
  if (reattached.outcome === 'started') {
    throw new Error(
      'Host reboot proof unexpectedly claimed live process continuity after VM reboot',
    )
  }
  if (
    reattached.outcome !== 'persistent-loss' ||
    reattached.status !== 'confirmed-absent'
  ) {
    throw new Error(
      `Expected confirmed-absent loss after VM reboot, got ${reattached.outcome}`,
    )
  }

  const confirmed = await terminateAndUntrackIfConfirmed({
    terminate: (id) => stack.coordinator.terminate(id, workspaceRoot),
    id: spawned.id,
    untrackOwnedSession,
  })
  if (!confirmed) {
    throw new Error('Could not confirm removal of reboot-absent persistent SSH record')
  }
  return currentHost
}

async function runExternalRebootCommand(
  command: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const child = spawn('/bin/sh', ['-c', command], {
    stdio: ['ignore', 'ignore', 'ignore'],
  })
  const onAbort = (): void => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
    }
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await withDeadline(
      new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (code, exitSignal) => {
          if (code === 0) {
            resolve()
            return
          }
          reject(
            new Error(
              `External host-reboot command failed (code=${code ?? 'null'} signal=${exitSignal ?? 'null'})`,
            ),
          )
        })
      }),
      60_000,
      'External host-reboot command timed out',
    )
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
    }
  }
}
