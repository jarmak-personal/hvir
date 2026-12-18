import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { asHarnessProfileId, hostPath, type HostPath } from '../src/shared/index.ts'
import { plainShellProvider } from '../src/main/harness/harness-provider.ts'
import type { SshHost } from '../src/main/project-host/ssh-host.ts'
import {
  type RealHostSshConfiguration,
  type RealHostSshPersistenceEvidence,
  type RealHostSshPhase,
  type RealHostSshScenarioOutcome,
} from './real-host-ssh-contract.mts'
import {
  createPersonalTmuxFixture,
  verifyLogoutPolicySurvival,
  verifyRealHostTerminalFidelity,
  verifyTmuxServerLoss,
  type PersonalTmuxFixture,
} from './real-host-ssh-fidelity.mts'
import {
  PERSISTENCE_OWNER_ID,
  PERSISTENCE_TIMEOUT_MS,
  RealHostCleanupBlockedError,
  RealHostPrerequisiteRefusedError,
  assertRemoteProcessesAlive,
  openPersistenceStack,
  readRemoteEpoch,
  readTicks,
  removeRegistryDirectory,
  sleep,
  spawnPersistentShell,
  startParentChildTickWorkload,
  stopTickWorkload,
  waitForTerminalOutput,
  waitUntil,
  withDeadline,
} from './real-host-ssh-persistence-helpers.mts'
import { RealHostSshOutageRelay } from './real-host-ssh-relay.mts'

export interface PersistenceRunContext {
  readonly configuration: RealHostSshConfiguration
  readonly projectRoot: HostPath
  readonly createHost: (override?: {
    readonly hostname: string
    readonly port: number
  }) => SshHost
  readonly inlinePrivateKey: Buffer | undefined
  readonly passphrase: string | undefined
  readonly runPhase: (phase: RealHostSshPhase, task: () => Promise<void>) => Promise<void>
  readonly updatePersistence: (patch: Partial<RealHostSshPersistenceEvidence>) => void
  readonly setScenarioOutcome: (
    scenario: keyof RealHostSshPersistenceEvidence['scenarios'],
    outcome: RealHostSshScenarioOutcome,
  ) => void
  readonly setOwnedSessionCount: (count: number) => void
}

export async function runOptedInPersistenceSuite(
  ctx: PersistenceRunContext,
): Promise<{ readonly prerequisiteRefusedExpected: boolean }> {
  const { configuration, projectRoot } = ctx
  const capabilities = new Set(configuration.capabilities)
  if (!capabilities.has('persistence')) {
    return { prerequisiteRefusedExpected: false }
  }

  let activeHost = ctx.createHost()
  let stack = await openPersistenceStack({
    getHost: (hostId) => (hostId === activeHost.hostId ? activeHost : undefined),
  })
  const registryDirs = new Set<string>([stack.registryDir])
  const ownedSessionIds = new Set<string>()
  const trackOwned = (id: string): void => {
    ownedSessionIds.add(id)
    ctx.setOwnedSessionCount(ownedSessionIds.size)
  }
  const untrackOwned = (id: string): void => {
    ownedSessionIds.delete(id)
    ctx.setOwnedSessionCount(ownedSessionIds.size)
  }
  let personalFixture: PersonalTmuxFixture | undefined
  let outageRelay: RealHostSshOutageRelay | undefined
  let outcome: { readonly prerequisiteRefusedExpected: boolean } = {
    prerequisiteRefusedExpected: false,
  }
  let primaryError: Error | undefined
  let cleanupBlockedError: RealHostCleanupBlockedError | undefined

  const reconnectFreshHost = async (override?: {
    readonly hostname: string
    readonly port: number
  }): Promise<SshHost> => {
    await activeHost.dispose().catch(() => undefined)
    activeHost = ctx.createHost(override)
    await withDeadline(activeHost.connect(), PERSISTENCE_TIMEOUT_MS)
    return activeHost
  }

  try {
    await withDeadline(activeHost.connect(), PERSISTENCE_TIMEOUT_MS)

    // 1. Prerequisite gate through production PtySupervisor + PersistentSshLifecycleCoordinator.
    let prerequisiteRefusedExpected = false
    await ctx.runPhase('persistence-prerequisite', async () => {
      try {
        const probeSession = await spawnPersistentShell(stack, activeHost, projectRoot, {
          title: 'Real-host prerequisite check',
        })
        trackOwned(probeSession.id)
        if (configuration.expectPrerequisiteRefusal) {
          await stack.coordinator
            .terminate(probeSession.id, projectRoot)
            .catch(() => undefined)
          untrackOwned(probeSession.id)
          throw new Error(
            'Expected tmux prerequisite refusal, but persistent launch succeeded',
          )
        }
        const terminated = await withDeadline(
          stack.coordinator.terminate(probeSession.id, projectRoot),
          PERSISTENCE_TIMEOUT_MS,
        )
        if (
          terminated.outcome !== 'terminated' &&
          terminated.outcome !== 'already-absent'
        ) {
          throw new Error(`Prerequisite session cleanup returned ${terminated.outcome}`)
        }
        untrackOwned(probeSession.id)
      } catch (error) {
        if (error instanceof RealHostPrerequisiteRefusedError) {
          ctx.setScenarioOutcome('persistence', 'prerequisite-refused')
          ctx.updatePersistence({ prerequisiteCode: error.code })
          if (configuration.expectPrerequisiteRefusal) {
            prerequisiteRefusedExpected = true
            return
          }
          throw error
        }
        throw error
      }
    })

    if (prerequisiteRefusedExpected) {
      outcome = { prerequisiteRefusedExpected: true }
      return outcome
    }

    // 2. Continuous execution (parent + child), clean quit/restart, competing lineage, personal tmux.
    await ctx.runPhase('persistence-continuous-execution', async () => {
      personalFixture = await createPersonalTmuxFixture(activeHost, projectRoot)
      const spawned = await spawnPersistentShell(stack, activeHost, projectRoot, {
        title: 'Real-host continuous shell',
      })
      trackOwned(spawned.id)
      const originalTarget = spawned.record.target!
      const originalLineage = stack.sessions.ownerLineage
      const registryDir = stack.registryDir

      const workload = await startParentChildTickWorkload(
        stack,
        activeHost,
        spawned.managed,
        projectRoot,
        'continuous',
      )
      const beforeQuitEpoch = await readRemoteEpoch(activeHost)

      try {
        // Clean hvir quit: dispose local coordinator/supervisor/registry/SSH without terminating remote tmux.
        await stack.disposeRuntime()
        await withDeadline(activeHost.dispose(), PERSISTENCE_TIMEOUT_MS)
        await sleep(3_000)

        // Fresh hvir startup: reload the exact persisted registry & reconnect a fresh SshHost.
        activeHost = ctx.createHost()
        await withDeadline(activeHost.connect(), PERSISTENCE_TIMEOUT_MS)
        stack = await openPersistenceStack({
          getHost: (hostId) => (hostId === activeHost.hostId ? activeHost : undefined),
          registryDir,
        })
        if (stack.sessions.ownerLineage !== originalLineage) {
          throw new Error('Reloaded session registry lost ownerLineage')
        }
        await withDeadline(
          stack.coordinator.reconcileHost(activeHost),
          PERSISTENCE_TIMEOUT_MS,
        )
        const reattached = await withDeadline(
          stack.coordinator.reattach({
            id: spawned.id,
            workspaceRoot: projectRoot,
            ownerId: PERSISTENCE_OWNER_ID,
            ownerGeneration: 2,
            cols: 80,
            rows: 24,
          }),
          PERSISTENCE_TIMEOUT_MS,
        )
        if (reattached.outcome !== 'started') {
          throw new Error(`Clean restart reattach returned ${reattached.outcome}`)
        }
        const afterRestartRecord = stack.sessions.getPersistentSession(spawned.id)
        if (!targetsMatch(originalTarget, afterRestartRecord?.target)) {
          throw new Error('Clean restart did not preserve exact remote incarnation')
        }
        const afterQuitEpoch = await readRemoteEpoch(activeHost)
        await assertRemoteProcessesAlive(activeHost, [
          workload.parentPid,
          workload.childPid,
        ])
        const parentTicks = await readTicks(activeHost, workload.parentLog)
        const childTicks = await readTicks(activeHost, workload.childLog)
        const duringQuitParent = parentTicks.filter(
          (s) =>
            s.pid === workload.parentPid &&
            s.epoch > beforeQuitEpoch &&
            s.epoch < afterQuitEpoch,
        )
        const duringQuitChild = childTicks.filter(
          (s) =>
            s.pid === workload.childPid &&
            s.epoch > beforeQuitEpoch &&
            s.epoch < afterQuitEpoch,
        )
        if (duringQuitParent.length === 0 || duringQuitChild.length === 0) {
          throw new Error('Parent/child did not advance during clean hvir quit/restart')
        }

        // Competing hvir instance with distinct ownerLineage cannot claim or terminate owned session.
        const competingStack = await openPersistenceStack({
          getHost: (hostId) => (hostId === activeHost.hostId ? activeHost : undefined),
        })
        registryDirs.add(competingStack.registryDir)
        try {
          const foreignOp = await withDeadline(
            competingStack.supervisor.reconcilePersistentLaunch(activeHost, {
              hostId: activeHost.hostId,
              ownerLineage: competingStack.sessions.ownerLineage,
              launchOperationId: spawned.record.persistence.launchOperationId,
            }),
            PERSISTENCE_TIMEOUT_MS,
          )
          if (foreignOp.status !== 'absent') {
            throw new Error(
              `Competing lineage launch reconciliation unexpectedly returned ${foreignOp.status}`,
            )
          }
          const foreignTerm = await withDeadline(
            competingStack.supervisor.terminatePersistent(activeHost, {
              ...originalTarget,
              ownerLineage: competingStack.sessions.ownerLineage,
              incarnation: randomUUID(),
            }),
            PERSISTENCE_TIMEOUT_MS,
          )
          if (foreignTerm.status === 'terminated') {
            throw new Error('Competing lineage unexpectedly terminated owned session')
          }
          await assertRemoteProcessesAlive(activeHost, [
            workload.parentPid,
            workload.childPid,
          ])
        } finally {
          await competingStack.disposeRuntime()
        }

        await personalFixture.verifyAlive(activeHost)
        ctx.updatePersistence({
          parentChildContinuous: true,
          exactIncarnationPreserved: true,
          competingLineageRejected: true,
          personalTmuxPreserved: true,
        })
      } finally {
        if (activeHost.connectionState === 'connected') {
          await stopTickWorkload(activeHost, workload).catch(() => undefined)
          const done = await stack.coordinator
            .terminate(spawned.id, projectRoot)
            .catch(() => undefined)
          if (
            done &&
            (done.outcome === 'terminated' || done.outcome === 'already-absent')
          ) {
            untrackOwned(spawned.id)
          }
        }
      }
    })

    // 3. Controlled outage exceeding 30s keepalive/teardown + repeated abrupt TCP reset.
    if (capabilities.has('outage')) {
      await ctx.runPhase('persistence-outage', async () => {
        outageRelay = await RealHostSshOutageRelay.start(
          configuration.hostname,
          configuration.port,
        )
        await reconnectFreshHost({ hostname: '127.0.0.1', port: outageRelay.port })
        const spawned = await spawnPersistentShell(stack, activeHost, projectRoot, {
          title: 'Real-host outage shell',
        })
        trackOwned(spawned.id)
        const originalTarget = spawned.record.target!
        const workload = await startParentChildTickWorkload(
          stack,
          activeHost,
          spawned.managed,
          projectRoot,
          'outage',
        )
        const beforeOutageEpoch = await readRemoteEpoch(activeHost)

        try {
          const outageStartedAt = performance.now()
          outageRelay.blackhole()

          // Wait for SshHost's genuine 30s keepalive/teardown to detect the blackhole.
          await waitUntil(
            () =>
              Promise.resolve(
                activeHost.connectionState !== 'connected' &&
                  !stack.supervisor.get(spawned.id)
                  ? true
                  : undefined,
              ),
            50_000,
            'SshHost did not tear down during controlled blackhole outage',
            250,
          )

          const remainingMs =
            configuration.outageMs - (performance.now() - outageStartedAt)
          if (remainingMs > 0) await sleep(remainingMs)
          const outageDurationMs = Math.round(performance.now() - outageStartedAt)

          outageRelay.restore()
          await reconnectFreshHost({ hostname: '127.0.0.1', port: outageRelay.port })
          await withDeadline(
            stack.coordinator.reconcileHost(activeHost),
            PERSISTENCE_TIMEOUT_MS,
          )
          const reattached = await withDeadline(
            stack.coordinator.reattach({
              id: spawned.id,
              workspaceRoot: projectRoot,
              ownerId: PERSISTENCE_OWNER_ID,
              ownerGeneration: 3,
              cols: 80,
              rows: 24,
            }),
            PERSISTENCE_TIMEOUT_MS,
          )
          if (reattached.outcome !== 'started') {
            throw new Error(`Post-outage reattach returned ${reattached.outcome}`)
          }
          if (
            !targetsMatch(
              originalTarget,
              stack.sessions.getPersistentSession(spawned.id)?.target,
            )
          ) {
            throw new Error('Post-outage reattach did not preserve exact incarnation')
          }

          const afterOutageEpoch = await readRemoteEpoch(activeHost)
          await assertRemoteProcessesAlive(activeHost, [
            workload.parentPid,
            workload.childPid,
          ])
          const parentTicks = await readTicks(activeHost, workload.parentLog)
          const childTicks = await readTicks(activeHost, workload.childLog)
          const offlineParent = parentTicks.filter(
            (s) =>
              s.pid === workload.parentPid &&
              s.epoch >= beforeOutageEpoch + 5 &&
              s.epoch <= afterOutageEpoch - 1,
          )
          const offlineChild = childTicks.filter(
            (s) =>
              s.pid === workload.childPid &&
              s.epoch >= beforeOutageEpoch + 5 &&
              s.epoch <= afterOutageEpoch - 1,
          )
          if (offlineParent.length < 3 || offlineChild.length < 3) {
            throw new Error(
              'Parent and child did not both advance continuously during the keepalive outage',
            )
          }

          // Second break: abrupt TCP reset + rapid reconnect + reattach.
          outageRelay.abruptReset()
          await waitUntil(
            () => Promise.resolve(!stack.supervisor.get(spawned.id) ? true : undefined),
            15_000,
            'Attachment did not detach after abrupt TCP reset',
            150,
          )
          await sleep(1_500)
          outageRelay.restore()
          await reconnectFreshHost({ hostname: '127.0.0.1', port: outageRelay.port })
          const secondAttach = await withDeadline(
            stack.coordinator.reattach({
              id: spawned.id,
              workspaceRoot: projectRoot,
              ownerId: PERSISTENCE_OWNER_ID,
              ownerGeneration: 4,
              cols: 80,
              rows: 24,
            }),
            PERSISTENCE_TIMEOUT_MS,
          )
          if (secondAttach.outcome !== 'started') {
            throw new Error(`Repeated-break reattach returned ${secondAttach.outcome}`)
          }
          await assertRemoteProcessesAlive(activeHost, [
            workload.parentPid,
            workload.childPid,
          ])

          ctx.updatePersistence({
            outageExceededKeepalive: outageDurationMs >= 32_000,
            outageDurationMs,
          })
          ctx.setScenarioOutcome('outage', 'passed')
        } finally {
          outageRelay.restore()
          await reconnectFreshHost().catch(() => undefined)
          if (activeHost.connectionState === 'connected') {
            await stopTickWorkload(activeHost, workload).catch(() => undefined)
            const done = await stack.coordinator
              .terminate(spawned.id, projectRoot)
              .catch(() => undefined)
            if (
              done &&
              (done.outcome === 'terminated' || done.outcome === 'already-absent')
            ) {
              untrackOwned(spawned.id)
            }
          }
          await outageRelay.close().catch(() => undefined)
          outageRelay = undefined
        }
      })
    }

    // 4. Real abrupt hvir process termination (SIGKILL) recovery.
    await ctx.runPhase('persistence-sigkill-recovery', async () => {
      const childRegistryDir = await mkdtemp(join(tmpdir(), 'hvir-real-ssh-sigkill-'))
      registryDirs.add(childRegistryDir)
      const childResult = await runSigkillChildAndKill({
        configuration,
        projectRoot,
        registryDir: childRegistryDir,
        inlinePrivateKey: ctx.inlinePrivateKey,
        passphrase: ctx.passphrase,
      })

      // Wait while the killed hvir process is completely dead.
      await sleep(3_000)

      const recoveryStack = await openPersistenceStack({
        getHost: (hostId) => (hostId === activeHost.hostId ? activeHost : undefined),
        registryDir: childRegistryDir,
      })
      trackOwned(childResult.sessionId)
      try {
        await withDeadline(
          recoveryStack.coordinator.reconcileHost(activeHost),
          PERSISTENCE_TIMEOUT_MS,
        )
        const reattached = await withDeadline(
          recoveryStack.coordinator.reattach({
            id: childResult.sessionId,
            workspaceRoot: projectRoot,
            ownerId: PERSISTENCE_OWNER_ID,
            ownerGeneration: 2,
            cols: 80,
            rows: 24,
          }),
          PERSISTENCE_TIMEOUT_MS,
        )
        if (reattached.outcome !== 'started') {
          throw new Error(`SIGKILL recovery reattach returned ${reattached.outcome}`)
        }
        const afterEpoch = await readRemoteEpoch(activeHost)
        await assertRemoteProcessesAlive(activeHost, [
          childResult.parentPid,
          childResult.childPid,
        ])
        const parentTicks = await readTicks(
          activeHost,
          hostPath(projectRoot.hostId, `${projectRoot.path}/sigkill-parent.ticks`),
        )
        const childTicks = await readTicks(
          activeHost,
          hostPath(projectRoot.hostId, `${projectRoot.path}/sigkill-child.ticks`),
        )
        const postKillParent = parentTicks.filter(
          (s) =>
            s.pid === childResult.parentPid &&
            s.epoch > childResult.remoteEpoch &&
            s.epoch <= afterEpoch,
        )
        const postKillChild = childTicks.filter(
          (s) =>
            s.pid === childResult.childPid &&
            s.epoch > childResult.remoteEpoch &&
            s.epoch <= afterEpoch,
        )
        if (postKillParent.length === 0 || postKillChild.length === 0) {
          throw new Error('Remote parent/child did not advance across hvir SIGKILL')
        }
        ctx.updatePersistence({ sigkillRecovered: true })
      } finally {
        if (activeHost.connectionState === 'connected') {
          await activeHost
            .writeFile(
              hostPath(projectRoot.hostId, `${projectRoot.path}/sigkill-stop`),
              'stop\n',
            )
            .catch(() => undefined)
          const done = await recoveryStack.coordinator
            .terminate(childResult.sessionId, projectRoot)
            .catch(() => undefined)
          if (
            done &&
            (done.outcome === 'terminated' || done.outcome === 'already-absent')
          ) {
            untrackOwned(childResult.sessionId)
          }
        }
        await recoveryStack.disposeRuntime()
      }
    })

    // 5. Interrupted operations: lost create ack reconciliation, offline stop retention/settlement, exit while offline.
    await ctx.runPhase('persistence-interrupted-ops', async () => {
      // 5a. Lost create acknowledgement reconciliation via @hvir_launch_op (zero duplicate launch).
      const spawned = await spawnPersistentShell(stack, activeHost, projectRoot, {
        title: 'Real-host interrupted-op shell',
      })
      trackOwned(spawned.id)
      const originalTarget = spawned.record.target!
      const lostAckStack = await openPersistenceStack({
        getHost: (hostId) => (hostId === activeHost.hostId ? activeHost : undefined),
        defaultOwnerLineage: stack.sessions.ownerLineage,
      })
      registryDirs.add(lostAckStack.registryDir)
      try {
        await lostAckStack.sessions.reservePersistentSshLaunch({
          id: spawned.id,
          providerId: plainShellProvider.manifest.id,
          profileId: asHarnessProfileId('plain-shell-default'),
          launchRevision: 1,
          workspaceRoot: projectRoot,
          cwd: projectRoot,
          title: 'Lost-ack session',
          position: 0,
          active: true,
          launchOperationId: spawned.record.persistence.launchOperationId,
          incarnation: spawned.record.persistence.incarnation,
        })
        await withDeadline(
          lostAckStack.coordinator.reconcileHost(activeHost),
          PERSISTENCE_TIMEOUT_MS,
        )
        const bound = lostAckStack.sessions.getPersistentSession(spawned.id)
        if (!targetsMatch(originalTarget, bound?.target)) {
          throw new Error(
            'Lost launch ack reconciliation did not bind exact remote session',
          )
        }
      } finally {
        await lostAckStack.disposeRuntime()
      }

      // 5b. Offline termination stays unresolved across restart, then settles on reconnect.
      stack.supervisor.disposeSessions()
      await withDeadline(activeHost.dispose(), PERSISTENCE_TIMEOUT_MS)
      const offlineTerm = await stack.coordinator.terminate(spawned.id, projectRoot)
      if (offlineTerm.outcome !== 'termination-pending') {
        throw new Error(
          `Expected termination-pending offline, got ${offlineTerm.outcome}`,
        )
      }
      await stack.sessions.flush()
      const reloadedDir = stack.registryDir
      await stack.disposeRuntime()

      stack = await openPersistenceStack({
        getHost: (hostId) => (hostId === activeHost.hostId ? activeHost : undefined),
        registryDir: reloadedDir,
      })
      const stillPending = stack.sessions.getPersistentSession(spawned.id)
      if (stillPending?.persistence.state !== 'termination-pending') {
        throw new Error('Offline termination-pending state did not survive restart')
      }
      await reconnectFreshHost()
      await withDeadline(
        stack.coordinator.reconcileHost(activeHost),
        PERSISTENCE_TIMEOUT_MS,
      )
      if (stack.sessions.getPersistentSession(spawned.id)) {
        throw new Error('Offline termination did not settle after host reconnect')
      }
      untrackOwned(spawned.id)

      // 5c. Exit while offline reports truthful confirmed-exited with exact exit code.
      const shortSession = await spawnPersistentShell(stack, activeHost, projectRoot, {
        title: 'Real-host offline-exit shell',
      })
      trackOwned(shortSession.id)
      const exitArmed = waitForTerminalOutput(
        stack.supervisor,
        shortSession.managed,
        'HVIR_EXIT_ARMED',
      )
      await withDeadline(
        stack.supervisor.writeConfirmed(
          shortSession.id,
          PERSISTENCE_OWNER_ID,
          `printf 'HVIR_%s_ARMED\\n' EXIT; sleep 2; exit 42\r`,
          shortSession.managed.ownerGeneration,
        ),
        PERSISTENCE_TIMEOUT_MS,
      )
      await exitArmed
      stack.supervisor.disposeSessions()
      await withDeadline(activeHost.dispose(), PERSISTENCE_TIMEOUT_MS)
      await sleep(4_000)
      await reconnectFreshHost()
      await withDeadline(
        stack.coordinator.reconcileHost(activeHost),
        PERSISTENCE_TIMEOUT_MS,
      )
      const exitCheck = await withDeadline(
        stack.coordinator.reattach({
          id: shortSession.id,
          workspaceRoot: projectRoot,
          ownerId: PERSISTENCE_OWNER_ID,
          ownerGeneration: 2,
          cols: 80,
          rows: 24,
        }),
        PERSISTENCE_TIMEOUT_MS,
      )
      if (
        exitCheck.outcome !== 'persistent-loss' ||
        exitCheck.status !== 'confirmed-exited' ||
        exitCheck.exitCode !== 42
      ) {
        throw new Error(
          `Expected confirmed-exited(42) after offline exit, got ${exitCheck.outcome}`,
        )
      }
      await withDeadline(
        stack.supervisor.terminatePersistent(activeHost, shortSession.record.target!),
        PERSISTENCE_TIMEOUT_MS,
      ).catch(() => undefined)
      await stack.sessions.forget(projectRoot, shortSession.id)
      untrackOwned(shortSession.id)
      ctx.updatePersistence({ interruptedOpsReconciled: true })
    })

    // 6. Terminal fidelity: burst beyond capture cap with no reader, title, resize, alt-screen, live input.
    await ctx.runPhase('persistence-fidelity', async () => {
      const outcome = await verifyRealHostTerminalFidelity(
        stack,
        activeHost,
        projectRoot,
        trackOwned,
        untrackOwned,
      )
      if (personalFixture) await personalFixture.verifyAlive(activeHost)
      ctx.updatePersistence({
        fidelityVerified:
          outcome.titlePreserved &&
          outcome.resizeVerified &&
          outcome.alternateScreenVerified &&
          outcome.liveInputAfterReattach,
        historyTruncatedObserved: outcome.historyTruncatedObserved,
        personalTmuxPreserved: true,
      })
    })

    ctx.setScenarioOutcome('persistence', 'passed')

    // 7. Opted-in logout-policy check (requires disposableHost).
    if (capabilities.has('logout-policy')) {
      await ctx.runPhase('persistence-logout-policy', async () => {
        await verifyLogoutPolicySurvival({
          stack,
          host: activeHost,
          workspaceRoot: projectRoot,
          reconnectHost: () => reconnectFreshHost(),
          trackOwnedSession: trackOwned,
          untrackOwnedSession: untrackOwned,
        })
        ctx.setScenarioOutcome('logoutPolicy', 'passed')
      })
    }

    // 8. Opted-in destructive isolated tmux server replacement (requires disposableHost).
    if (capabilities.has('tmux-server-loss')) {
      await ctx.runPhase('persistence-tmux-server-loss', async () => {
        await verifyTmuxServerLoss({
          stack,
          host: activeHost,
          workspaceRoot: projectRoot,
          trackOwnedSession: trackOwned,
          untrackOwnedSession: untrackOwned,
        })
        ctx.setScenarioOutcome('tmuxServerLoss', 'passed')
      })
    }

    // 9. Opted-in destructive disposable VM host reboot (requires disposableHost + explicit controller).
    if (capabilities.has('host-reboot')) {
      await ctx.runPhase('persistence-host-reboot', () =>
        Promise.reject(
          new Error(
            'Automated host-reboot requires an explicitly provisioned disposable VM reboot controller outside shared host acceptance.',
          ),
        ),
      )
    }

    outcome = { prerequisiteRefusedExpected: false }
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error))
  } finally {
    await outageRelay?.close().catch(() => undefined)
    let cleanupBlocked = false
    if (ownedSessionIds.size > 0) {
      try {
        if (activeHost.connectionState !== 'connected') {
          await reconnectFreshHost()
        }
        for (const id of [...ownedSessionIds]) {
          const result = await withDeadline(
            stack.coordinator.terminate(id, projectRoot),
            PERSISTENCE_TIMEOUT_MS,
          )
          if (result.outcome === 'terminated' || result.outcome === 'already-absent') {
            untrackOwned(id)
          }
        }
      } catch {
        cleanupBlocked = ownedSessionIds.size > 0
      }
    }
    if (personalFixture) {
      if (activeHost.connectionState === 'connected') {
        await personalFixture.cleanup(activeHost).catch(() => undefined)
      }
    }
    await stack.disposeRuntime().catch(() => undefined)
    await activeHost.dispose().catch(() => undefined)
    for (const dir of registryDirs) {
      await removeRegistryDirectory(dir).catch(() => undefined)
    }
    if (cleanupBlocked || ownedSessionIds.size > 0) {
      ctx.updatePersistence({
        cleanupBlocked: true,
        remainingOwnedSessions: ownedSessionIds.size,
      })
      console.error(
        '[real-host:ssh] cleanup-blocked: host unreachable while owned persistent sessions remained. Manual recovery: inspect `tmux -S /tmp/hvir-$(id -u)/tmux.sock list-sessions` and terminate only the hvir-owned test sessions before removing the disposable acceptance directory.',
      )
      cleanupBlockedError = new RealHostCleanupBlockedError(
        ownedSessionIds.size,
        'Unreachable host prevented exact cleanup of owned persistent SSH sessions',
      )
    }
  }
  if (primaryError) throw primaryError
  if (cleanupBlockedError) throw cleanupBlockedError
  return outcome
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

async function runSigkillChildAndKill(options: {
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

function targetsMatch(
  left:
    | {
        readonly serverPid: number
        readonly serverStartTime: number
        readonly sessionId: string
        readonly paneId: string
        readonly incarnation: string
      }
    | undefined,
  right:
    | {
        readonly serverPid: number
        readonly serverStartTime: number
        readonly sessionId: string
        readonly paneId: string
        readonly incarnation: string
      }
    | undefined,
): boolean {
  if (!left || !right) return false
  return (
    left.serverPid === right.serverPid &&
    left.serverStartTime === right.serverStartTime &&
    left.sessionId === right.sessionId &&
    left.paneId === right.paneId &&
    left.incarnation === right.incarnation
  )
}
