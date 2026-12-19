import { randomUUID } from 'node:crypto'

import { joinHostPath, type HostPath } from '../src/shared/index.ts'
import { plainShellProvider } from '../src/main/harness/harness-provider.ts'
import { PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES } from '../src/main/project-host/persistent-terminal-port.ts'
import type { SshHost } from '../src/main/project-host/ssh-host.ts'
import {
  PERSISTENCE_OWNER_ID,
  PERSISTENCE_TIMEOUT_MS,
  assertRemoteProcessesAlive,
  readRemoteEpoch,
  readTicks,
  shellQuote,
  sleep,
  spawnPersistentShell,
  startParentChildTickWorkload,
  stopTickWorkload,
  terminateAndUntrackIfConfirmed,
  waitUntil,
  withDeadline,
  type PersistenceStack,
} from './real-host-ssh-persistence-helpers.mts'

export interface PersonalTmuxFixture {
  readonly socketPath: string
  readonly sessionName: string
  readonly tmuxPath: string
  verifyAlive(host: SshHost): Promise<void>
  cleanup(host: SshHost): Promise<void>
}

export async function resolveRemoteTmuxBinary(host: SshHost): Promise<string> {
  const probe = await withDeadline(
    host.exec('sh', [
      '-c',
      'for p in "$(command -v tmux 2>/dev/null || true)" /opt/homebrew/bin/tmux /usr/local/bin/tmux /usr/bin/tmux; do [ -n "$p" ] && [ -x "$p" ] && printf "%s\\n" "$p" && exit 0; done; exit 1',
    ]),
    PERSISTENCE_TIMEOUT_MS,
  )
  const found = probe.stdout.trim()
  if (probe.code !== 0 || !found) {
    throw new Error(
      'Could not resolve remote tmux executable for personal-session fixture',
    )
  }
  return found
}

export async function createPersonalTmuxFixture(
  host: SshHost,
  workspaceRoot: HostPath,
): Promise<PersonalTmuxFixture> {
  const tmuxPath = await resolveRemoteTmuxBinary(host)
  const socketPath = `/tmp/hvir-personal-${randomUUID().slice(0, 12)}.sock`
  const sessionName = `personal-${randomUUID().slice(0, 8)}`
  const created = await withDeadline(
    host.exec(tmuxPath, [
      '-f',
      '/dev/null',
      '-S',
      socketPath,
      'new-session',
      '-d',
      '-s',
      sessionName,
      '-c',
      workspaceRoot.path,
      'sh',
      '-c',
      'sleep 600',
    ]),
    PERSISTENCE_TIMEOUT_MS,
  )
  if (created.code !== 0) {
    throw new Error('Could not create disposable personal tmux fixture')
  }
  return {
    socketPath,
    sessionName,
    tmuxPath,
    async verifyAlive(currentHost: SshHost): Promise<void> {
      const check = await withDeadline(
        currentHost.exec(tmuxPath, [
          '-f',
          '/dev/null',
          '-S',
          socketPath,
          'has-session',
          '-t',
          sessionName,
        ]),
        PERSISTENCE_TIMEOUT_MS,
      )
      if (check.code !== 0) {
        throw new Error('Personal tmux session was unexpectedly disturbed')
      }
    },
    async cleanup(currentHost: SshHost): Promise<void> {
      await withDeadline(
        currentHost.exec(tmuxPath, ['-f', '/dev/null', '-S', socketPath, 'kill-server']),
        PERSISTENCE_TIMEOUT_MS,
      ).catch(() => undefined)
      await withDeadline(
        currentHost.exec('rm', ['-f', '--', socketPath]),
        PERSISTENCE_TIMEOUT_MS,
      ).catch(() => undefined)
    },
  }
}

export interface FidelityOutcome {
  readonly historyTruncatedObserved: boolean
  readonly titlePreserved: boolean
  readonly resizeVerified: boolean
  readonly alternateScreenVerified: boolean
  readonly liveInputAfterReattach: boolean
}

export async function verifyRealHostTerminalFidelity(
  stack: PersistenceStack,
  host: SshHost,
  workspaceRoot: HostPath,
  trackOwnedSession: (id: string) => void,
  untrackOwnedSession: (id: string) => void,
): Promise<FidelityOutcome> {
  const spawned = await spawnPersistentShell(stack, host, workspaceRoot, {
    title: 'Real-host fidelity shell',
    cols: 80,
    rows: 24,
  })
  trackOwnedSession(spawned.id)

  const target = spawned.record.target!
  const armedFile = joinHostPath(workspaceRoot, 'fidelity-burst-armed')
  const doneFile = joinHostPath(workspaceRoot, 'fidelity-burst-done')
  const sttyFile = joinHostPath(workspaceRoot, 'fidelity-stty.txt')
  const altFile = joinHostPath(workspaceRoot, 'fidelity-alt-entered')
  const liveFile = joinHostPath(workspaceRoot, 'fidelity-live-ok')
  const burstScript = joinHostPath(workspaceRoot, 'fidelity-burst.sh')
  const titleText = 'HVIR_FIDELITY_TITLE'

  await withDeadline(
    host.writeFile(
      burstScript,
      [
        '#!/bin/sh',
        `printf '\\033]0;${titleText}\\007'`,
        `printf 'armed\\n' > ${shellQuote(armedFile.path)}`,
        'sleep 1',
        'i=1',
        'while [ "$i" -le 2600 ]; do',
        '  printf "HVIR_BURST_LINE_%04d\\n" "$i"',
        '  i=$((i + 1))',
        'done',
        `printf '\\033]0;${titleText}\\007'`,
        `printf 'done\\n' > ${shellQuote(doneFile.path)}`,
        '',
      ].join('\n'),
    ),
    PERSISTENCE_TIMEOUT_MS,
  )
  await withDeadline(
    host.exec('chmod', ['700', burstScript.path]),
    PERSISTENCE_TIMEOUT_MS,
  )

  const waitForFile = (
    file: HostPath,
    label: string,
    timeoutMs = PERSISTENCE_TIMEOUT_MS,
  ) =>
    waitUntil(
      async () => {
        try {
          const stat = await host.stat(file)
          return stat.type === 'file' ? true : undefined
        } catch {
          return undefined
        }
      },
      timeoutMs,
      `Timed out waiting for fidelity marker (${label})`,
    )

  let stage = 'burst-armed'
  try {
    // Clear bash/zsh prompt title overwrites and launch the 2,600-line burst.
    await withDeadline(
      stack.supervisor.writeConfirmed(
        spawned.id,
        PERSISTENCE_OWNER_ID,
        `unset PROMPT_COMMAND; PS1='$ '; sh ${shellQuote(burstScript.path)}\r`,
        spawned.managed.ownerGeneration,
      ),
      PERSISTENCE_TIMEOUT_MS,
    )
    await waitForFile(armedFile, 'burst-armed')
    // Detach local attachment while burstScript sleeps 1s so all 2,600 lines
    // emit with zero attached reader.
    stack.supervisor.disposeSessions()

    stage = 'burst-done'
    await waitForFile(doneFile, 'burst-done', 30_000)

    stage = 'hydration'
    const reattached = await withDeadline(
      stack.supervisor.attachPersistent({
        host,
        target,
        provider: plainShellProvider,
        profileId: spawned.record.session.profileId,
        launchRevision: spawned.record.session.launchRevision,
        cwd: workspaceRoot,
        workspaceRoot,
        ownerId: PERSISTENCE_OWNER_ID,
        ownerGeneration: 2,
        cols: 80,
        rows: 24,
      }),
      PERSISTENCE_TIMEOUT_MS,
      'Fidelity reattach after burst timed out',
    )
    if (reattached.status !== 'attached') {
      throw new Error(`Fidelity reattach failed with status ${reattached.status}`)
    }
    const { hydration, metadata, info } = reattached
    if (
      !hydration.available ||
      !hydration.historyTruncated ||
      Buffer.byteLength(hydration.scrollback, 'utf8') >
        PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES
    ) {
      throw new Error('Fidelity hydration did not report bounded truncated scrollback')
    }
    if (!hydration.scrollback.includes('HVIR_BURST_LINE_25')) {
      throw new Error('Fidelity hydration omitted recent burst lines above viewport')
    }

    stage = 'title'
    const titlePreserved = metadata.title.includes(titleText)
    if (!titlePreserved) {
      throw new Error('Fidelity reattach did not preserve OSC 0 pane title')
    }

    stage = 'resize'
    stack.supervisor.resize(info.id, PERSISTENCE_OWNER_ID, 112, 34, info.ownerGeneration)
    await sleep(300)
    await withDeadline(
      stack.supervisor.writeConfirmed(
        info.id,
        PERSISTENCE_OWNER_ID,
        `stty size > ${shellQuote(sttyFile.path)}\r`,
        info.ownerGeneration,
      ),
      PERSISTENCE_TIMEOUT_MS,
    )
    await waitForFile(sttyFile, 'stty')
    const sttyOutput = (
      await withDeadline(host.readTextFile(sttyFile), PERSISTENCE_TIMEOUT_MS)
    ).trim()
    if (sttyOutput !== '34 112') {
      throw new Error(`Expected remote stty size '34 112', got '${sttyOutput}'`)
    }

    stage = 'alt-screen-enter'
    await withDeadline(
      stack.supervisor.writeConfirmed(
        info.id,
        PERSISTENCE_OWNER_ID,
        `printf '\\033[?1049h' && printf 'alt\\n' > ${shellQuote(altFile.path)}\r`,
        info.ownerGeneration,
      ),
      PERSISTENCE_TIMEOUT_MS,
    )
    await waitForFile(altFile, 'alt-screen-enter')
    stack.supervisor.disposeSessions()

    stage = 'alt-screen-reattach'
    const altAttach = await withDeadline(
      stack.supervisor.attachPersistent({
        host,
        target,
        provider: plainShellProvider,
        profileId: spawned.record.session.profileId,
        launchRevision: spawned.record.session.launchRevision,
        cwd: workspaceRoot,
        workspaceRoot,
        ownerId: PERSISTENCE_OWNER_ID,
        ownerGeneration: 3,
        cols: 112,
        rows: 34,
      }),
      PERSISTENCE_TIMEOUT_MS,
      'Alternate-screen reattach timed out',
    )
    if (altAttach.status !== 'attached' || !altAttach.metadata.alternateScreen) {
      throw new Error('Alternate-screen state was not preserved across reattachment')
    }

    stage = 'live-input'
    await withDeadline(
      stack.supervisor.writeConfirmed(
        altAttach.info.id,
        PERSISTENCE_OWNER_ID,
        `printf '\\033[?1049l' && printf 'live\\n' > ${shellQuote(liveFile.path)}\r`,
        altAttach.info.ownerGeneration,
      ),
      PERSISTENCE_TIMEOUT_MS,
    )
    await waitForFile(liveFile, 'live-input')

    const terminated = await withDeadline(
      stack.coordinator.terminate(spawned.id, workspaceRoot),
      PERSISTENCE_TIMEOUT_MS,
    )
    if (terminated.outcome !== 'terminated' && terminated.outcome !== 'already-absent') {
      throw new Error(`Fidelity session termination returned ${terminated.outcome}`)
    }
    untrackOwnedSession(spawned.id)

    return {
      historyTruncatedObserved: hydration.historyTruncated,
      titlePreserved,
      resizeVerified: true,
      alternateScreenVerified: true,
      liveInputAfterReattach: true,
    }
  } catch (error) {
    console.error(`[real-host:ssh] fidelity stage failed (${stage})`)
    await terminateAndUntrackIfConfirmed({
      terminate: (id) => stack.coordinator.terminate(id, workspaceRoot),
      id: spawned.id,
      untrackOwnedSession,
    })
    throw error
  }
}

export async function verifyLogoutPolicySurvival(options: {
  readonly stack: PersistenceStack
  readonly host: SshHost
  readonly workspaceRoot: HostPath
  readonly reconnectHost: () => Promise<SshHost>
  readonly trackOwnedSession: (id: string) => void
  readonly untrackOwnedSession: (id: string) => void
}): Promise<void> {
  const { stack, workspaceRoot, trackOwnedSession, untrackOwnedSession } = options
  let currentHost = options.host
  const spawned = await spawnPersistentShell(stack, currentHost, workspaceRoot, {
    title: 'Real-host logout-policy shell',
  })
  trackOwnedSession(spawned.id)
  const workload = await startParentChildTickWorkload(
    stack,
    currentHost,
    spawned.managed,
    workspaceRoot,
    'logout',
  )
  const beforeEpoch = await readRemoteEpoch(currentHost)
  try {
    // Close ALL hvir SSH connections cleanly and wait past last-connection teardown.
    stack.supervisor.disposeSessions()
    await withDeadline(currentHost.dispose(), PERSISTENCE_TIMEOUT_MS)
    await sleep(8_000)

    currentHost = await options.reconnectHost()
    await withDeadline(
      stack.coordinator.reconcileHost(currentHost),
      PERSISTENCE_TIMEOUT_MS,
    )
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
    if (reattached.outcome !== 'started') {
      throw new Error(`Logout-policy reattach returned ${reattached.outcome}`)
    }
    const afterEpoch = await readRemoteEpoch(currentHost)
    await assertRemoteProcessesAlive(currentHost, [workload.parentPid, workload.childPid])
    const parentTicks = await readTicks(currentHost, workload.parentLog)
    const childTicks = await readTicks(currentHost, workload.childLog)
    const offlineParent = parentTicks.filter(
      (s) =>
        s.pid === workload.parentPid && s.epoch > beforeEpoch + 1 && s.epoch < afterEpoch,
    )
    const offlineChild = childTicks.filter(
      (s) =>
        s.pid === workload.childPid && s.epoch > beforeEpoch + 1 && s.epoch < afterEpoch,
    )
    if (offlineParent.length === 0 || offlineChild.length === 0) {
      throw new Error(
        'Parent/child did not advance while all hvir SSH connections were closed',
      )
    }
  } finally {
    if (currentHost.connectionState === 'connected') {
      await stopTickWorkload(currentHost, workload).catch(() => undefined)
      await terminateAndUntrackIfConfirmed({
        terminate: (id) => stack.coordinator.terminate(id, workspaceRoot),
        id: spawned.id,
        untrackOwnedSession,
      })
    }
  }
}

export async function verifyTmuxServerLoss(options: {
  readonly stack: PersistenceStack
  readonly host: SshHost
  readonly workspaceRoot: HostPath
  readonly trackOwnedSession: (id: string) => void
  readonly untrackOwnedSession: (id: string) => void
}): Promise<void> {
  const { stack, host, workspaceRoot, trackOwnedSession, untrackOwnedSession } = options
  const tmuxPath = await resolveRemoteTmuxBinary(host)
  const uidRes = await withDeadline(host.exec('id', ['-u']), PERSISTENCE_TIMEOUT_MS)
  const uid = uidRes.stdout.trim()
  if (uidRes.code !== 0 || !/^[0-9]+$/.test(uid)) {
    throw new Error('Could not resolve remote UID for isolated tmux socket loss check')
  }
  const isolatedSocket = `/tmp/hvir-${uid}/tmux.sock`

  const spawned = await spawnPersistentShell(stack, host, workspaceRoot, {
    title: 'Real-host server-loss shell',
  })
  trackOwnedSession(spawned.id)
  const originalTarget = spawned.record.target!

  // Kill the isolated hvir tmux server and immediately start an unrelated
  // replacement session on the same socket so session ID `$0` is reused!
  const replacementName = `foreign-replace-${randomUUID().slice(0, 8)}`
  try {
    await withDeadline(
      host.exec(tmuxPath, ['-f', '/dev/null', '-S', isolatedSocket, 'kill-server']),
      PERSISTENCE_TIMEOUT_MS,
    )
    const startedReplacement = await withDeadline(
      host.exec(tmuxPath, [
        '-f',
        '/dev/null',
        '-S',
        isolatedSocket,
        'new-session',
        '-d',
        '-s',
        replacementName,
        'sh',
        '-c',
        'sleep 300',
      ]),
      PERSISTENCE_TIMEOUT_MS,
    )
    if (startedReplacement.code !== 0) {
      throw new Error('Could not start replacement session on isolated socket')
    }

    // Reconcile and reattach MUST fail closed (never attach to the replacement).
    await withDeadline(stack.coordinator.reconcileHost(host), PERSISTENCE_TIMEOUT_MS)
    const mismatchReattach = await withDeadline(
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
    if (
      mismatchReattach.outcome === 'started' ||
      (mismatchReattach.outcome !== 'persistent-unavailable' &&
        mismatchReattach.outcome !== 'persistent-loss')
    ) {
      throw new Error(
        `Expected fail-closed mismatch or loss after tmux server replacement, got ${mismatchReattach.outcome}`,
      )
    }

    // Attempt terminatePersistent with the old incarnation -> MUST NOT kill replacement!
    const mismatchTerm = await withDeadline(
      stack.supervisor.terminatePersistent(host, originalTarget),
      PERSISTENCE_TIMEOUT_MS,
    )
    if (mismatchTerm.status === 'terminated') {
      throw new Error(
        'Stale incarnation terminate unexpectedly killed replacement session',
      )
    }

    const replacementStillAlive = await withDeadline(
      host.exec(tmuxPath, [
        '-f',
        '/dev/null',
        '-S',
        isolatedSocket,
        'has-session',
        '-t',
        replacementName,
      ]),
      PERSISTENCE_TIMEOUT_MS,
    )
    if (replacementStillAlive.code !== 0) {
      throw new Error('Replacement session was disturbed by stale incarnation checks')
    }

    // Remove replacement session so isolated server is gone -> reconcile proves confirmed-absent.
    await withDeadline(
      host.exec(tmuxPath, [
        '-f',
        '/dev/null',
        '-S',
        isolatedSocket,
        'kill-session',
        '-t',
        replacementName,
      ]),
      PERSISTENCE_TIMEOUT_MS,
    )
    await withDeadline(stack.coordinator.reconcileHost(host), PERSISTENCE_TIMEOUT_MS)
    const absentReattach = await withDeadline(
      stack.coordinator.reattach({
        id: spawned.id,
        workspaceRoot,
        ownerId: PERSISTENCE_OWNER_ID,
        ownerGeneration: 3,
        cols: 80,
        rows: 24,
      }),
      PERSISTENCE_TIMEOUT_MS,
    )
    if (
      absentReattach.outcome !== 'persistent-loss' ||
      absentReattach.status !== 'confirmed-absent'
    ) {
      throw new Error(
        `Expected confirmed-absent after isolated tmux server stopped, got ${absentReattach.outcome}`,
      )
    }
    await stack.sessions.forget(workspaceRoot, spawned.id)
    untrackOwnedSession(spawned.id)
  } finally {
    await withDeadline(
      host.exec(tmuxPath, [
        '-f',
        '/dev/null',
        '-S',
        isolatedSocket,
        'kill-session',
        '-t',
        replacementName,
      ]),
      PERSISTENCE_TIMEOUT_MS,
    ).catch(() => undefined)
  }
}
