import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import {
  ALL_REAL_HOST_SSH_ENVIRONMENT_KEYS,
  REAL_HOST_SSH_DEFAULT_OUTAGE_MS,
  createRealHostSshFailureEvidence,
  initialPersistenceEvidence,
  readRealHostSshConfiguration,
  writeRealHostSshFailureEvidence,
  writeRealHostSshResultEvidence,
} from '../scripts/real-host-ssh-contract.mts'
import { RealHostSshOutageRelay } from '../scripts/real-host-ssh-relay.mts'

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
      expect(
        readRealHostSshConfiguration(
          baseTargetEnv({ HVIR_REAL_SSH_CAPABILITIES: `persistence,${cap}` }),
        ),
      ).toEqual({ kind: 'invalid', fields: ['HVIR_REAL_SSH_DISPOSABLE_HOST'] })
      const admitted = readRealHostSshConfiguration(
        baseTargetEnv({
          HVIR_REAL_SSH_CAPABILITIES: `persistence,${cap}`,
          HVIR_REAL_SSH_DISPOSABLE_HOST: '1',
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
})
