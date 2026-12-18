import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import {
  ALL_REAL_HOST_SSH_ENVIRONMENT_KEYS,
  REAL_HOST_SSH_DEFAULT_OUTAGE_MS,
  REAL_HOST_SSH_DEFAULT_REBOOT_TIMEOUT_MS,
  RealHostPhaseTimeoutError,
  createRealHostSshFailureEvidence,
  initialPersistenceEvidence,
  readRealHostSshConfiguration,
  runWithPhaseDeadline,
  selectCleanupFailureOutcome,
  writeRealHostSshFailureEvidence,
  writeRealHostSshResultEvidence,
} from '../scripts/real-host-ssh-contract.mts'
import { terminateAndUntrackIfConfirmed } from '../scripts/real-host-ssh-persistence-helpers.mts'
import { verifyHostRebootLoss } from '../scripts/real-host-ssh-reboot.mts'
import { RealHostSshOutageRelay } from '../scripts/real-host-ssh-relay.mts'
import {
  PersistentAgentCleanupBlockedError,
  finalizePersistentAgentProbeTeardown,
  verifyRemoteSessionLeaseState,
} from '../scripts/probe-agent-ssh-persistent.mts'
import { asHostId, hostPath } from '../src/shared'

const HOST_KEY = `SHA256:${'A'.repeat(43)}`

function baseTargetEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HVIR_REAL_SSH_HOST: 'acceptance.example.test',
    HVIR_REAL_SSH_PORT: '2222',
    HVIR_REAL_SSH_USER: 'hvir-acceptance',
    HVIR_REAL_SSH_HOST_KEY: HOST_KEY,
    HVIR_REAL_SSH_ROOT_PARENT: '/srv/hvir-acceptance',
    HVIR_REAL_SSH_PRIVATE_KEY: 'PRIVATE-KEY-MUST-NOT-ESCAPE',
    HVIR_REAL_SSH_PASSPHRASE: 'PASSPHRASE-MUST-NOT-ESCAPE',
    ...overrides,
  }
}

describe('real-host SSH acceptance contract', () => {
  it('reports an absent explicit target as unavailable without ambient fallback', () => {
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: '/ambient-home-must-not-be-read',
      SSH_AUTH_SOCK: '/ambient-agent-must-not-be-read',
      SSH_CONNECTION: 'ambient-connection-must-not-be-read',
    }
    for (const key of ALL_REAL_HOST_SSH_ENVIRONMENT_KEYS) delete environment[key]

    const result = spawnSync('npm', ['run', 'acceptance:ssh:real-host'], {
      cwd: new URL('..', import.meta.url),
      env: environment,
      encoding: 'utf8',
      timeout: 30_000,
    })

    expect(result.status).toBe(2)
    expect(result.stderr).toContain(
      'unavailable: explicit target configuration is absent',
    )
    expect(result.stderr).not.toContain('ambient')
  })

  it('fails closed on partial configuration without retaining supplied secret material', () => {
    const result = readRealHostSshConfiguration({
      HVIR_REAL_SSH_HOST: 'acceptance.example.test',
      HVIR_REAL_SSH_PRIVATE_KEY: 'PRIVATE-KEY-MUST-NOT-ESCAPE',
    })

    expect(result.kind).toBe('invalid')
    expect(JSON.stringify(result)).not.toContain('PRIVATE-KEY-MUST-NOT-ESCAPE')
    if (result.kind === 'invalid') {
      expect(result.fields).toContain('HVIR_REAL_SSH_PORT')
      expect(result.fields).toContain('HVIR_REAL_SSH_HOST_KEY')
    }
  })

  it('keeps persistence, outage, logout, and destructive capabilities opted out by default', () => {
    const result = readRealHostSshConfiguration(baseTargetEnv())

    expect(result).toEqual({
      kind: 'configured',
      value: {
        alias: 'real-host-acceptance',
        hostname: 'acceptance.example.test',
        port: 2222,
        user: 'hvir-acceptance',
        trustedHostKey: HOST_KEY,
        rootParent: '/srv/hvir-acceptance',
        credential: { kind: 'inline' },
        hasPassphrase: true,
        capabilities: [],
        disposableHost: false,
        expectPrerequisiteRefusal: false,
        outageMs: REAL_HOST_SSH_DEFAULT_OUTAGE_MS,
        rebootTimeoutMs: REAL_HOST_SSH_DEFAULT_REBOOT_TIMEOUT_MS,
      },
    })
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE-KEY|PASSPHRASE/)
    expect(initialPersistenceEvidence([])).toEqual({
      scenarios: {
        persistence: 'opted-out',
        outage: 'opted-out',
        logoutPolicy: 'opted-out',
        tmuxServerLoss: 'opted-out',
        hostReboot: 'opted-out',
      },
    })
  })

  it('enforces explicit capability opt-ins, disposable-host gates, and keepalive outage bounds', () => {
    // Opt-in flag alone without base target is invalid, not unavailable.
    expect(
      readRealHostSshConfiguration({ HVIR_REAL_SSH_CAPABILITIES: 'persistence' }).kind,
    ).toBe('invalid')

    // Unknown capability token rejected.
    expect(
      readRealHostSshConfiguration(
        baseTargetEnv({ HVIR_REAL_SSH_CAPABILITIES: 'persistence,bogus' }),
      ),
    ).toEqual({ kind: 'invalid', fields: ['HVIR_REAL_SSH_CAPABILITIES'] })

    // Outage requires persistence.
    expect(
      readRealHostSshConfiguration(
        baseTargetEnv({ HVIR_REAL_SSH_CAPABILITIES: 'outage' }),
      ),
    ).toEqual({ kind: 'invalid', fields: ['HVIR_REAL_SSH_CAPABILITIES'] })

    // Outage duration must strictly exceed 30s keepalive and stay within automated deadline.
    expect(
      readRealHostSshConfiguration(
        baseTargetEnv({
          HVIR_REAL_SSH_CAPABILITIES: 'persistence,outage',
          HVIR_REAL_SSH_OUTAGE_MS: '25000',
        }),
      ),
    ).toEqual({ kind: 'invalid', fields: ['HVIR_REAL_SSH_OUTAGE_MS'] })
    expect(
      readRealHostSshConfiguration(
        baseTargetEnv({
          HVIR_REAL_SSH_CAPABILITIES: 'persistence',
          HVIR_REAL_SSH_OUTAGE_MS: '40000',
        }),
      ),
    ).toEqual({ kind: 'invalid', fields: ['HVIR_REAL_SSH_OUTAGE_MS'] })

    // Destructive and logout-policy exercises require explicit disposable-host confirmation.
    for (const cap of ['logout-policy', 'tmux-server-loss', 'host-reboot']) {
      const rebootEnv =
        cap === 'host-reboot'
          ? { HVIR_REAL_SSH_REBOOT_COMMAND: 'virsh reboot disposable-vm' }
          : {}
      expect(
        readRealHostSshConfiguration(
          baseTargetEnv({
            HVIR_REAL_SSH_CAPABILITIES: `persistence,${cap}`,
            ...rebootEnv,
          }),
        ),
      ).toEqual({ kind: 'invalid', fields: ['HVIR_REAL_SSH_DISPOSABLE_HOST'] })
      const admitted = readRealHostSshConfiguration(
        baseTargetEnv({
          HVIR_REAL_SSH_CAPABILITIES: `persistence,${cap}`,
          HVIR_REAL_SSH_DISPOSABLE_HOST: '1',
          ...rebootEnv,
        }),
      )
      expect(admitted.kind).toBe('configured')
      if (admitted.kind === 'configured') {
        expect(admitted.value.disposableHost).toBe(true)
        expect(admitted.value.capabilities).toEqual(['persistence', cap])
      }
    }

    // Negative prerequisite refusal requires persistence only.
    expect(
      readRealHostSshConfiguration(
        baseTargetEnv({
          HVIR_REAL_SSH_CAPABILITIES: 'persistence,outage',
          HVIR_REAL_SSH_EXPECT_PREREQUISITE_REFUSAL: '1',
        }),
      ),
    ).toEqual({ kind: 'invalid', fields: ['HVIR_REAL_SSH_EXPECT_PREREQUISITE_REFUSAL'] })

    const negative = readRealHostSshConfiguration(
      baseTargetEnv({
        HVIR_REAL_SSH_CAPABILITIES: 'persistence',
        HVIR_REAL_SSH_EXPECT_PREREQUISITE_REFUSAL: '1',
      }),
    )
    expect(negative.kind).toBe('configured')
    if (negative.kind === 'configured') {
      expect(negative.value.expectPrerequisiteRefusal).toBe(true)
    }
  })

  it('writes bounded, content-free failure and result artifacts including prerequisite-refused and cleanup-blocked', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hvir-real-host-evidence-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const evidence = createRealHostSshFailureEvidence({
      phase: 'persistence-prerequisite',
      reason: 'prerequisite-refused',
      durationMs: 1234.6,
      connectionState: 'connected',
      watchTier: 'polling',
      resources: {
        rootRegistered: true,
        watcherActive: false,
        ptyCount: 0,
        providerObserverActive: false,
        loopbackActive: false,
        streamCount: 0,
        ownedPersistentSessionCount: 0,
      },
      transports: [
        {
          id: 1,
          role: 'control',
          primary: true,
          channels: 1,
          pendingChannels: 0,
          channelBudget: 6,
          refusedChannels: 0,
        },
      ],
      persistence: {
        scenarios: {
          persistence: 'prerequisite-refused',
          outage: 'opted-out',
          logoutPolicy: 'opted-out',
          tmuxServerLoss: 'opted-out',
          hostReboot: 'opted-out',
        },
        prerequisiteCode: 'tmux-missing',
      },
    })

    expect(await writeRealHostSshFailureEvidence(directory, evidence)).toBe(true)
    const contents = await readFile(join(directory, 'real-host-ssh-failure.json'), 'utf8')
    expect(Buffer.byteLength(contents)).toBeLessThanOrEqual(4_096)
    expect(JSON.parse(contents)).toEqual(evidence)
    expect(contents).not.toMatch(
      /hostname|username|fingerprint|private|passphrase|terminal|cookie|header|path/,
    )

    const resultPayload = {
      schema: 1 as const,
      status: 'passed' as const,
      phases: [{ phase: 'persistence-outage' as const, durationMs: 36_200.4 }],
      totalDurationMs: 45_000.2,
      persistence: {
        scenarios: {
          persistence: 'passed' as const,
          outage: 'passed' as const,
          logoutPolicy: 'opted-out' as const,
          tmuxServerLoss: 'opted-out' as const,
          hostReboot: 'opted-out' as const,
        },
        parentChildContinuous: true,
        exactIncarnationPreserved: true,
        outageExceededKeepalive: true,
        outageDurationMs: 36_100,
        sigkillRecovered: true,
        interruptedOpsReconciled: true,
        competingLineageRejected: true,
        fidelityVerified: true,
        historyTruncatedObserved: true,
        personalTmuxPreserved: true,
      },
    }
    expect(await writeRealHostSshResultEvidence(directory, resultPayload)).toBe(true)
    const resultText = await readFile(
      join(directory, 'real-host-ssh-result.json'),
      'utf8',
    )
    expect(Buffer.byteLength(resultText)).toBeLessThanOrEqual(8_192)
    expect(JSON.parse(resultText)).toMatchObject({
      schema: 1,
      status: 'passed',
      totalDurationMs: 45_000,
      persistence: {
        scenarios: {
          persistence: 'passed',
          outage: 'passed',
          logoutPolicy: 'opted-out',
        },
        outageExceededKeepalive: true,
      },
    })
    expect(resultText).not.toMatch(
      /hostname|username|fingerprint|private|passphrase|terminal|cookie|header|path/,
    )
  })

  it('blackholes active TCP connections without closing them and restores cleanly via RealHostSshOutageRelay', async () => {
    const echoServer = createServer((socket) => {
      socket.on('data', (chunk) => socket.write(chunk))
    })
    await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => echoServer.close(() => resolve())),
    )
    const address = echoServer.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP address')

    const relay = await RealHostSshOutageRelay.start('127.0.0.1', address.port)
    onTestFinished(() => relay.close())

    const client = createConnection({ host: '127.0.0.1', port: relay.port })
    onTestFinished(() => {
      client.destroy()
    })
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve)
      client.once('error', reject)
    })

    // Normal echo works through the transparent relay.
    const echoed = new Promise<string>((resolve) => {
      client.once('data', (chunk) => resolve(chunk.toString('utf8')))
    })
    client.write('ping')
    expect(await echoed).toBe('ping')

    // Blackhole holds existing client silently open while rejecting new TCP connections.
    let closedDuringBlackhole = false
    client.once('close', () => {
      closedDuringBlackhole = true
    })
    relay.blackhole()
    const rejectedNew = await new Promise<boolean>((resolve) => {
      const probe = createConnection({ host: '127.0.0.1', port: relay.port })
      probe.once('close', () => resolve(true))
      probe.once('error', () => resolve(true))
    })
    expect(rejectedNew).toBe(true)
    expect(closedDuringBlackhole).toBe(false)

    // Restore allows new connections cleanly.
    relay.restore()
    const fresh = createConnection({ host: '127.0.0.1', port: relay.port })
    onTestFinished(() => {
      fresh.destroy()
    })
    await new Promise<void>((resolve, reject) => {
      fresh.once('connect', resolve)
      fresh.once('error', reject)
    })
    const freshEcho = new Promise<string>((resolve) => {
      fresh.once('data', (chunk) => resolve(chunk.toString('utf8')))
    })
    fresh.write('pong')
    expect(await freshEcho).toBe('pong')
  })

  it('untracks owned sessions only after confirmed terminated or already-absent outcomes', async () => {
    const tracked = new Set(['s-term', 's-absent', 's-pending', 's-throw'])
    const untrack = (id: string) => tracked.delete(id)

    expect(
      await terminateAndUntrackIfConfirmed({
        terminate: () => Promise.resolve({ outcome: 'terminated' }),
        id: 's-term',
        untrackOwnedSession: untrack,
      }),
    ).toBe(true)
    expect(tracked.has('s-term')).toBe(false)

    expect(
      await terminateAndUntrackIfConfirmed({
        terminate: () => Promise.resolve({ outcome: 'already-absent' }),
        id: 's-absent',
        untrackOwnedSession: untrack,
      }),
    ).toBe(true)
    expect(tracked.has('s-absent')).toBe(false)

    expect(
      await terminateAndUntrackIfConfirmed({
        terminate: () => Promise.resolve({ outcome: 'pending' }),
        id: 's-pending',
        untrackOwnedSession: untrack,
      }),
    ).toBe(false)
    expect(tracked.has('s-pending')).toBe(true)

    expect(
      await terminateAndUntrackIfConfirmed({
        terminate: () => Promise.reject(new Error('SSH disconnected')),
        id: 's-throw',
        untrackOwnedSession: untrack,
      }),
    ).toBe(false)
    expect(tracked.has('s-throw')).toBe(true)
  })

  it('enforces finite per-phase deadlines and reserves overall cleanup time with AbortSignal cancellation', async () => {
    let observedAbort = false
    let settledAfterAbort = false
    await expect(
      runWithPhaseDeadline({
        phase: 'persistence-fidelity',
        phaseTimeoutMs: 40,
        runDeadlineAtMs: Date.now() + 60_000,
        cleanupReserveMs: 1_000,
        settleMs: 100,
        task: (signal) =>
          new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => {
              observedAbort = true
              setTimeout(() => {
                settledAfterAbort = true
                resolve()
              }, 10)
            })
          }),
      }),
    ).rejects.toThrow(RealHostPhaseTimeoutError)
    expect(observedAbort).toBe(true)
    expect(settledAfterAbort).toBe(true)

    // Exhausted run budget before cleanup reserve fails immediately without invoking task.
    let invoked = false
    await expect(
      runWithPhaseDeadline({
        phase: 'persistence-outage',
        phaseTimeoutMs: 60_000,
        runDeadlineAtMs: 10_000,
        cleanupReserveMs: 5_000,
        now: () => 5_500,
        task: () => {
          invoked = true
          return Promise.resolve()
        },
      }),
    ).rejects.toThrow(RealHostPhaseTimeoutError)
    expect(invoked).toBe(false)
  })

  it('validates host-reboot configuration fail-closed and proves confirmed-absent loss across external reboot', async () => {
    expect(
      readRealHostSshConfiguration(
        baseTargetEnv({
          HVIR_REAL_SSH_CAPABILITIES: 'persistence,host-reboot',
          HVIR_REAL_SSH_DISPOSABLE_HOST: '1',
        }),
      ),
    ).toEqual({
      kind: 'invalid',
      fields: ['HVIR_REAL_SSH_REBOOT_COMMAND'],
    })

    expect(
      readRealHostSshConfiguration(
        baseTargetEnv({
          HVIR_REAL_SSH_CAPABILITIES: 'persistence',
          HVIR_REAL_SSH_REBOOT_COMMAND: 'virsh reboot disposable-vm',
        }),
      ),
    ).toEqual({
      kind: 'invalid',
      fields: ['HVIR_REAL_SSH_REBOOT_COMMAND'],
    })

    const validReboot = readRealHostSshConfiguration(
      baseTargetEnv({
        HVIR_REAL_SSH_CAPABILITIES: 'persistence,host-reboot',
        HVIR_REAL_SSH_DISPOSABLE_HOST: '1',
        HVIR_REAL_SSH_REBOOT_COMMAND: 'virsh reboot disposable-vm',
      }),
    )
    expect(validReboot).toMatchObject({
      kind: 'configured',
      value: {
        capabilities: ['persistence', 'host-reboot'],
        disposableHost: true,
        rebootCommand: 'virsh reboot disposable-vm',
        rebootTimeoutMs: REAL_HOST_SSH_DEFAULT_REBOOT_TIMEOUT_MS,
      },
    })

    // Exercise verifyHostRebootLoss with stubbed host, reboot command, and coordinator.
    const hostId = asHostId('ssh:disposable-vm')
    const root = hostPath(hostId, '/srv/hvir-acceptance/run')
    const tracked = new Set<string>()
    let rebootInvokedWith = ''
    let reconnectAttempts = 0
    let disposedCount = 0
    const stubHost = {
      hostId,
      connectionState: 'connected',
      dispose: () => {
        disposedCount++
        return Promise.resolve()
      },
    } as unknown as import('../src/main/project-host/ssh-host.ts').SshHost
    const stubStack = {
      sessions: {
        flush: () => Promise.resolve(),
        getPersistentSession: (id: string) => ({
          id,
          target: {
            hostId,
            ownerLineage: 'lineage-1',
            terminalId: id,
            launchOperationId: 'op-1',
            incarnation: 'inc-1',
            serverPid: 100,
            serverStartTime: 1000,
            sessionId: '$0',
            paneId: '%0',
            panePid: 101,
          },
        }),
      },
      supervisor: {
        spawn: () => Promise.resolve({ id: 'reboot-session-1' }),
        disposeSessions: () => undefined,
      },
      coordinator: {
        buildSpawnCallbacks: () => ({}),
        reconcileHost: () => Promise.resolve(),
        reattach: () =>
          Promise.resolve({ outcome: 'persistent-loss', status: 'confirmed-absent' }),
        terminate: () => Promise.resolve({ outcome: 'already-absent' }),
      },
    } as unknown as import('../scripts/real-host-ssh-persistence-helpers.mts').PersistenceStack

    const returnedHost = await verifyHostRebootLoss({
      stack: stubStack,
      host: stubHost,
      workspaceRoot: root,
      rebootCommand: 'virsh reboot disposable-vm',
      rebootTimeoutMs: 5_000,
      initialWaitMs: 0,
      pollIntervalMs: 5,
      invokeRebootCommand: (cmd) => {
        rebootInvokedWith = cmd
        return Promise.resolve()
      },
      reconnectHost: () => {
        reconnectAttempts++
        if (reconnectAttempts < 2) {
          return Promise.reject(new Error('ECONNREFUSED while rebooting'))
        }
        return Promise.resolve(stubHost)
      },
      trackOwnedSession: (id) => {
        tracked.add(id)
      },
      untrackOwnedSession: (id) => {
        tracked.delete(id)
      },
    })
    expect(returnedHost).toBe(stubHost)
    expect(rebootInvokedWith).toBe('virsh reboot disposable-vm')
    expect(disposedCount).toBe(1)
    expect(reconnectAttempts).toBe(2)
    expect(tracked.size).toBe(0)
  })

  it('gives cleanup-blocked precedence over earlier failures and prevents cleanup-failed overwrites', () => {
    const priorOperationFailure = createRealHostSshFailureEvidence({
      phase: 'persistence-outage',
      reason: 'operation-failed',
      durationMs: 12_000,
      connectionState: 'disconnected',
      watchTier: 'polling',
      resources: {
        rootRegistered: true,
        watcherActive: false,
        ptyCount: 0,
        providerObserverActive: false,
        loopbackActive: false,
        streamCount: 0,
        ownedPersistentSessionCount: 1,
      },
      transports: [],
    })

    const elevated = selectCleanupFailureOutcome({
      existingFailure: priorOperationFailure,
      cleanupReason: 'cleanup-blocked',
    })
    expect(elevated).toEqual({
      keepExisting: false,
      reason: 'cleanup-blocked',
      primaryFailurePhase: 'persistence-outage',
      primaryFailureReason: 'operation-failed',
    })

    const blockedEvidence = createRealHostSshFailureEvidence({
      phase: 'cleanup',
      reason: 'cleanup-blocked',
      primaryFailurePhase: 'persistence-outage',
      primaryFailureReason: 'operation-failed',
      durationMs: 15_000,
      connectionState: 'disconnected',
      watchTier: 'polling',
      resources: {
        rootRegistered: true,
        watcherActive: false,
        ptyCount: 0,
        providerObserverActive: false,
        loopbackActive: false,
        streamCount: 0,
        ownedPersistentSessionCount: 1,
      },
      transports: [],
    })
    expect(
      selectCleanupFailureOutcome({
        existingFailure: blockedEvidence,
        cleanupReason: 'cleanup-failed',
      }),
    ).toMatchObject({ keepExisting: true, reason: 'cleanup-blocked' })
    expect(
      selectCleanupFailureOutcome({
        existingFailure: blockedEvidence,
        cleanupReason: 'dispose-failed',
      }),
    ).toMatchObject({ keepExisting: true, reason: 'cleanup-blocked' })
  })

  it('physically verifies remote session lease removal and preserves local registry on persistent probe cleanup-blocked', async () => {
    const hostId = asHostId('ssh:agent-probe')
    const base = hostPath(hostId, '/tmp/hvir-1000')
    const revDir = `c.${'a'.repeat(64)}.11111111-2222-3333-4444-555555555555`
    const leaseFileName = `slease.${'b'.repeat(32)}`
    let leasePresent = true

    const fakeHost = {
      readdir: (dir: { readonly path: string }) => {
        if (dir.path === '/tmp/hvir-1000/agent-client') {
          return Promise.resolve([{ name: revDir, type: 'dir' as const }])
        }
        if (dir.path === `/tmp/hvir-1000/agent-client/${revDir}`) {
          return Promise.resolve(
            leasePresent
              ? [
                  { name: 'owned.json', type: 'file' as const },
                  { name: leaseFileName, type: 'file' as const },
                ]
              : [{ name: 'owned.json', type: 'file' as const }],
          )
        }
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
      },
    }

    await expect(
      verifyRemoteSessionLeaseState({
        host: fakeHost,
        persistentBase: base,
        leaseFileName,
        expectedPresent: true,
      }),
    ).resolves.toBeUndefined()

    await expect(
      verifyRemoteSessionLeaseState({
        host: fakeHost,
        persistentBase: base,
        leaseFileName,
        expectedPresent: false,
      }),
    ).rejects.toThrow(/remained present/)

    leasePresent = false
    await expect(
      verifyRemoteSessionLeaseState({
        host: fakeHost,
        persistentBase: base,
        leaseFileName,
        expectedPresent: false,
      }),
    ).resolves.toBeUndefined()

    // Disconnected failure -> reconnect fails -> registry preserved & cleanup-blocked reported.
    let registryRemoved = false
    let reconnected = false
    const reported: string[] = []
    await expect(
      finalizePersistentAgentProbeTeardown({
        remainingSessionId: 'session-1',
        isConnected: () => false,
        reconnect: () => {
          reconnected = true
          return Promise.reject(new Error('host unreachable'))
        },
        terminate: () => Promise.resolve({ outcome: 'terminated' }),
        settleRemote: () => Promise.resolve(),
        disposeRuntime: () => Promise.resolve(),
        removeRegistryDir: () => {
          registryRemoved = true
          return Promise.resolve()
        },
        primaryError: new Error('command failed'),
        reportCleanupBlocked: (line) => reported.push(line),
      }),
    ).rejects.toThrow(PersistentAgentCleanupBlockedError)
    expect(reconnected).toBe(true)
    expect(registryRemoved).toBe(false)
    expect(reported[0]).toContain('cleanup-blocked')

    // Confirmed termination -> registry removed cleanly and primaryError rethrown.
    await expect(
      finalizePersistentAgentProbeTeardown({
        remainingSessionId: 'session-2',
        isConnected: () => true,
        reconnect: () => Promise.resolve(),
        terminate: () => Promise.resolve({ outcome: 'terminated' }),
        settleRemote: () => Promise.resolve(),
        disposeRuntime: () => Promise.resolve(),
        removeRegistryDir: () => {
          registryRemoved = true
          return Promise.resolve()
        },
        primaryError: new Error('original assertion failure'),
      }),
    ).rejects.toThrow('original assertion failure')
    expect(registryRemoved).toBe(true)
  })
})
