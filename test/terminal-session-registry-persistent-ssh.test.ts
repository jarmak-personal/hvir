import { describe, expect, it, vi } from 'vitest'

import {
  asHarnessProfileId,
  asHarnessProviderId,
  asHostId,
  hostPath,
  localPath,
} from '../src/shared'
import type { ProjectHost } from '../src/main/project-host'
import {
  MAX_PROTECTED_SSH_SESSIONS,
  PersistentSshCapacityError,
  TerminalSessionRegistry,
} from '../src/main/terminal/session-registry'
import { trimStoredSessions } from '../src/main/terminal/session-persistence-format'

const STORAGE_FILE = localPath('/user-data/terminal-sessions.json')
const SSH_HOST = asHostId('ssh-dev')
const SSH_WORKSPACE = hostPath(SSH_HOST, '/srv/app')
const LOCAL_WORKSPACE = localPath('/Users/dev/app')
const PROVIDER_CLAUDE = asHarnessProviderId('claude-code')
const PROFILE_DEFAULT = asHarnessProfileId('claude-code-default')

function createMemoryHost(initial?: string): {
  readonly host: ProjectHost
  readonly reads: () => string | undefined
  readonly setFailNextWrite: (error: Error | undefined) => void
  readonly writeCount: () => number
} {
  let content = initial
  let failNextWrite: Error | undefined
  let writes = 0
  const host = {
    hostId: asHostId('local'),
    connectionState: 'connected',
    watchTier: 'native',
    fileDeletion: { capability: 'unavailable' },
    readTextFile: vi.fn(() => {
      if (content === undefined) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        return Promise.reject(err)
      }
      return Promise.resolve(content)
    }),
    writeFile: vi.fn((_path, data: string | Uint8Array) => {
      if (failNextWrite) {
        const err = failNextWrite
        failNextWrite = undefined
        return Promise.reject(err)
      }
      writes += 1
      content = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
      return Promise.resolve()
    }),
  } as unknown as ProjectHost
  return {
    host,
    reads: () => content,
    setFailNextWrite: (err) => {
      failNextWrite = err
    },
    writeCount: () => writes,
  }
}

function sshSpawnRequest(
  id: string,
  overrides: Partial<{
    launchOperationId: string
    incarnation: string
    harnessSessionId: string
    workspaceRoot: ReturnType<typeof hostPath>
    cwd: ReturnType<typeof hostPath>
    profileId: ReturnType<typeof asHarnessProfileId>
    launchRevision: number
  }> = {},
) {
  return {
    id,
    providerId: PROVIDER_CLAUDE,
    profileId: overrides.profileId ?? PROFILE_DEFAULT,
    launchRevision: overrides.launchRevision ?? 1,
    harnessSessionId: overrides.harnessSessionId,
    workspaceRoot: overrides.workspaceRoot ?? SSH_WORKSPACE,
    cwd: overrides.cwd ?? SSH_WORKSPACE,
    title: `SSH ${id}`,
    position: 0,
    active: true,
    launchOperationId: overrides.launchOperationId ?? `op-${id}`,
    incarnation: overrides.incarnation ?? `inc-${id}`,
  }
}

describe('TerminalSessionRegistry persistent SSH v7 lifecycle and bounds', () => {
  it('migrates v6 local and raw-SSH records cleanly with persistence undefined and durable ownerLineage', async () => {
    const legacyV6 = JSON.stringify({
      version: 6,
      sessions: [
        {
          id: 'local-1',
          providerId: 'claude-code',
          profileId: 'claude-code-default',
          launchRevision: 1,
          recoverySkipCount: 0,
          harnessSessionId: 'conv-local',
          hostId: 'local',
          workspaceRoot: { hostId: 'local', path: '/Users/dev/app' },
          cwd: { hostId: 'local', path: '/Users/dev/app' },
          title: 'Local',
          position: 0,
          active: true,
          updatedAt: 100,
        },
        {
          id: 'raw-ssh-1',
          providerId: 'claude-code',
          profileId: 'claude-code-default',
          launchRevision: 1,
          recoverySkipCount: 0,
          harnessSessionId: 'conv-raw-ssh',
          hostId: 'ssh-dev',
          workspaceRoot: { hostId: 'ssh-dev', path: '/srv/app' },
          cwd: { hostId: 'ssh-dev', path: '/srv/app' },
          title: 'Legacy Raw SSH',
          position: 0,
          active: true,
          updatedAt: 200,
        },
      ],
    })
    const mem = createMemoryHost(legacyV6)
    const registry = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)

    expect(registry.ownerLineage).toMatch(/^[A-Za-z0-9._-]{1,128}$/)
    expect(registry.get('local-1')?.persistence).toBeUndefined()
    expect(registry.get('raw-ssh-1')?.persistence).toBeUndefined()
    expect(registry.protectedPersistentSshCount()).toBe(0)

    const saved = JSON.parse(mem.reads()!) as { version: number; ownerLineage: string }
    expect(saved.version).toBe(7)
    expect(saved.ownerLineage).toBe(registry.ownerLineage)

    const reloaded = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)
    expect(reloaded.ownerLineage).toBe(registry.ownerLineage)
  })

  it('persists launching before dispatch, rolls back on write failure, and keeps launching on disk if post-create write fails', async () => {
    const mem = createMemoryHost()
    const registry = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)

    // Pre-dispatch write failure rolls back reservation completely.
    mem.setFailNextWrite(new Error('disk full'))
    await expect(
      registry.reservePersistentSshLaunch(sshSpawnRequest('ssh-fail-pre')),
    ).rejects.toThrow('disk full')
    expect(registry.get('ssh-fail-pre')).toBeUndefined()
    expect(registry.protectedPersistentSshCount()).toBe(0)

    // Pre-dispatch success writes durable 'launching'.
    const reserved = await registry.reservePersistentSshLaunch(
      sshSpawnRequest('ssh-1', { launchOperationId: 'op-1', incarnation: 'inc-1' }),
    )
    expect(reserved.persistence.state).toBe('launching')
    expect(registry.get('ssh-1')?.persistence).toEqual({ state: 'launching' })

    // Post-create write failure MUST leave durable 'launching' on disk for @hvir_launch_op recovery.
    mem.setFailNextWrite(new Error('post-create disk error'))
    await expect(
      registry.confirmPersistentSshCreated('ssh-1', 'op-1', {
        serverPid: 1001,
        serverStartTime: 1700000000,
        sessionId: '$1',
        paneId: '%1',
      }),
    ).rejects.toThrow('post-create disk error')

    const reloaded = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)
    const afterCrash = reloaded.getPersistentSession('ssh-1')
    expect(afterCrash?.persistence.state).toBe('launching')
    expect(afterCrash?.persistence.launchOperationId).toBe('op-1')
    expect(afterCrash?.persistence.incarnation).toBe('inc-1')
  })

  it('normalizes live SSH records to unknown on restart while preserving launching and termination-pending', async () => {
    const mem = createMemoryHost()
    const registry = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)

    await registry.reservePersistentSshLaunch(sshSpawnRequest('ssh-live'))
    await registry.confirmPersistentSshCreated('ssh-live', 'op-ssh-live', {
      serverPid: 1001,
      serverStartTime: 1700000000,
      sessionId: '$1',
      paneId: '%1',
    })
    await registry.reservePersistentSshLaunch(sshSpawnRequest('ssh-launching'))
    await registry.reservePersistentSshLaunch(sshSpawnRequest('ssh-stopping'))
    await registry.confirmPersistentSshCreated('ssh-stopping', 'op-ssh-stopping', {
      serverPid: 1001,
      serverStartTime: 1700000000,
      sessionId: '$2',
      paneId: '%2',
    })
    await registry.requestPersistentSshTermination('ssh-stopping', 'stop-1')

    const reloaded = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)
    expect(reloaded.getPersistentSession('ssh-live')?.persistence.state).toBe('unknown')
    expect(reloaded.getPersistentSession('ssh-launching')?.persistence.state).toBe(
      'launching',
    )
    expect(reloaded.getPersistentSession('ssh-stopping')?.persistence.state).toBe(
      'termination-pending',
    )
    expect(
      reloaded.getPersistentSession('ssh-stopping')?.persistence.stopOperationId,
    ).toBe('stop-1')
  })

  it('enforces the 128 protected SSH ceiling inside 500 total records and never evicts protected SSH records on local growth or reload', async () => {
    const mem = createMemoryHost()
    const registry = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)

    // Reserve 128 protected persistent SSH records.
    for (let i = 0; i < MAX_PROTECTED_SSH_SESSIONS; i += 1) {
      const id = `ssh-${i}`
      await registry.reservePersistentSshLaunch(sshSpawnRequest(id))
      await registry.confirmPersistentSshCreated(id, `op-${id}`, {
        serverPid: 2000,
        serverStartTime: 1700000000,
        sessionId: `$${i}`,
        paneId: `%${i}`,
      })
    }
    expect(registry.protectedPersistentSshCount()).toBe(128)

    // 129th persistent SSH launch refuses visibly without evicting any protected SSH record.
    await expect(
      registry.reservePersistentSshLaunch(sshSpawnRequest('ssh-overflow')),
    ).rejects.toBeInstanceOf(PersistentSshCapacityError)
    expect(registry.protectedPersistentSshCount()).toBe(128)
    expect(registry.get('ssh-0')).toBeDefined()

    // Add 375 local records (total 503 > 500): trimming must evict ONLY the oldest local records,
    // pinning all 128 protected SSH records intact.
    for (let i = 0; i < 375; i += 1) {
      await registry.recordSpawn({
        id: `local-${i}`,
        providerId: PROVIDER_CLAUDE,
        profileId: PROFILE_DEFAULT,
        launchRevision: 1,
        workspaceRoot: LOCAL_WORKSPACE,
        cwd: LOCAL_WORKSPACE,
        title: `Local ${i}`,
        position: i % 50,
        active: false,
      })
    }
    await registry.flush()

    const reloaded = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)
    expect(reloaded.protectedPersistentSshCount()).toBe(128)
    for (let i = 0; i < MAX_PROTECTED_SSH_SESSIONS; i += 1) {
      expect(reloaded.get(`ssh-${i}`)).toBeDefined()
    }
    // Oldest 3 local records evicted (local-0, local-1, local-2); local-3..local-374 retained.
    expect(reloaded.get('local-0')).toBeUndefined()
    expect(reloaded.get('local-2')).toBeUndefined()
    expect(reloaded.get('local-3')).toBeDefined()
    expect(reloaded.get('local-374')).toBeDefined()
    expect(reloaded.observationSnapshot().length).toBe(500)
  })

  it('protects live/unknown/launching/termination-pending SSH records from recovery skips, forget, resume, and replacement until confirmed loss', async () => {
    const mem = createMemoryHost()
    const registry = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)

    await registry.reservePersistentSshLaunch(
      sshSpawnRequest('ssh-1', { harnessSessionId: 'conv-1' }),
    )
    await registry.confirmPersistentSshCreated('ssh-1', 'op-ssh-1', {
      serverPid: 1001,
      serverStartTime: 1700000000,
      sessionId: '$1',
      paneId: '%1',
    })
    await registry.markPersistentSshUnknown('ssh-1', 'inc-ssh-1')

    // Two explicit recovery skips MUST NOT forget an unknown persistent SSH record (ADR-020 / ADR-097).
    await registry.recordRecoveryDecision(SSH_WORKSPACE, {
      restoredIds: [],
      skippedIds: ['ssh-1'],
    })
    await registry.recordRecoveryDecision(SSH_WORKSPACE, {
      restoredIds: [],
      skippedIds: ['ssh-1'],
    })
    expect(registry.get('ssh-1')?.recoverySkipCount).toBe(0)

    // Direct forget() cannot silently erase a protected persistent SSH record.
    await registry.forget(SSH_WORKSPACE, 'ssh-1')
    expect(registry.get('ssh-1')).toBeDefined()

    // Unknown remote existence never admits Resume or Restart/Replacement.
    expect(
      registry.authorizeResume({
        id: 'ssh-1',
        providerId: PROVIDER_CLAUDE,
        profileId: PROFILE_DEFAULT,
        launchRevision: 1,
        harnessSessionId: 'conv-1',
        workspaceRoot: SSH_WORKSPACE,
        cwd: SSH_WORKSPACE,
      }),
    ).toBe(false)
    expect(
      registry.authorizeReplacement({
        replacedId: 'ssh-1',
        replacementId: 'ssh-replacement',
        providerId: PROVIDER_CLAUDE,
        profileId: PROFILE_DEFAULT,
        launchRevision: 1,
        workspaceRoot: SSH_WORKSPACE,
        cwd: SSH_WORKSPACE,
      }),
    ).toBe(false)

    // Exact persistent reattachment IS authorized without requiring launch profile match (ADR-012 / ADR-097).
    expect(
      registry.authorizePersistentReattach({
        id: 'ssh-1',
        workspaceRoot: SSH_WORKSPACE,
      }),
    ).toBe(true)

    // Published projections NEVER expose raw tmux handles or incarnation strings.
    const serialized = JSON.stringify(registry.list(SSH_WORKSPACE))
    expect(serialized).not.toContain('$1')
    expect(serialized).not.toContain('%1')
    expect(serialized).not.toContain('inc-ssh-1')
    expect(serialized).not.toContain('op-ssh-1')
    expect(serialized).not.toContain(registry.ownerLineage)

    // Stale incarnation cannot mark a current session lost.
    expect(
      await registry.markPersistentSshConfirmedLoss(
        'ssh-1',
        { status: 'confirmed-exited', exitCode: 0 },
        'stale-incarnation',
      ),
    ).toBe('ignored')
    expect(registry.get('ssh-1')?.persistence?.state).toBe('unknown')

    // Confirmed loss with exact incarnation leaves the protected set and admits provider recovery + two-skip forgetting.
    expect(
      await registry.markPersistentSshConfirmedLoss(
        'ssh-1',
        { status: 'confirmed-exited', exitCode: 0 },
        'inc-ssh-1',
      ),
    ).toBe('updated')
    expect(registry.protectedPersistentSshCount()).toBe(0)
    expect(
      registry.authorizeResume({
        id: 'ssh-1',
        providerId: PROVIDER_CLAUDE,
        profileId: PROFILE_DEFAULT,
        launchRevision: 1,
        harnessSessionId: 'conv-1',
        workspaceRoot: SSH_WORKSPACE,
        cwd: SSH_WORKSPACE,
      }),
    ).toBe(true)
    expect(
      registry.authorizeReplacement({
        replacedId: 'ssh-1',
        replacementId: 'ssh-replacement',
        providerId: PROVIDER_CLAUDE,
        profileId: PROFILE_DEFAULT,
        launchRevision: 1,
        workspaceRoot: SSH_WORKSPACE,
        cwd: SSH_WORKSPACE,
      }),
    ).toBe(true)

    // Two skips now forget the confirmed-lost record under ADR-020.
    await registry.recordRecoveryDecision(SSH_WORKSPACE, {
      restoredIds: [],
      skippedIds: ['ssh-1'],
    })
    expect(registry.get('ssh-1')?.recoverySkipCount).toBe(1)
    await registry.recordRecoveryDecision(SSH_WORKSPACE, {
      restoredIds: [],
      skippedIds: ['ssh-1'],
    })
    expect(registry.get('ssh-1')).toBeUndefined()
  })

  it('preserves termination-pending across pre/post write failures and settles on confirmed completion', async () => {
    const mem = createMemoryHost()
    const registry = await TerminalSessionRegistry.load(mem.host, STORAGE_FILE)

    await registry.reservePersistentSshLaunch(sshSpawnRequest('ssh-stop'))
    await registry.confirmPersistentSshCreated('ssh-stop', 'op-ssh-stop', {
      serverPid: 1001,
      serverStartTime: 1700000000,
      sessionId: '$9',
      paneId: '%9',
    })

    // Pre-terminate write failure rolls back to live.
    mem.setFailNextWrite(new Error('storage offline'))
    await expect(
      registry.requestPersistentSshTermination('ssh-stop', 'stop-op-1'),
    ).rejects.toThrow('storage offline')
    expect(registry.getPersistentSession('ssh-stop')?.persistence.state).toBe('live')

    // Pre-terminate write succeeds -> termination-pending persisted.
    await registry.requestPersistentSshTermination('ssh-stop', 'stop-op-1')
    expect(registry.getPersistentSession('ssh-stop')?.persistence.state).toBe(
      'termination-pending',
    )
    expect(
      registry.authorizePersistentReattach({
        id: 'ssh-stop',
        workspaceRoot: SSH_WORKSPACE,
      }),
    ).toBe(false)

    // Post-terminate removal write failure restores termination-pending in memory.
    mem.setFailNextWrite(new Error('removal write failed'))
    await expect(
      registry.completePersistentSshTermination('ssh-stop', 'inc-ssh-stop'),
    ).rejects.toThrow('removal write failed')
    expect(registry.getPersistentSession('ssh-stop')?.persistence.state).toBe(
      'termination-pending',
    )

    // Confirmed completion succeeds cleanly.
    expect(
      await registry.completePersistentSshTermination('ssh-stop', 'inc-ssh-stop'),
    ).toBe(true)
    expect(registry.get('ssh-stop')).toBeUndefined()
  })

  it('rejects v7 registry files exceeding MAX_PROTECTED_SSH_SESSIONS at load time and enforces bounds in trimStoredSessions', async () => {
    const makeProtectedStored = (i: number) => ({
      id: `ssh-over-${i}`,
      providerId: PROVIDER_CLAUDE,
      profileId: PROFILE_DEFAULT,
      launchRevision: 1,
      recoverySkipCount: 0,
      hostId: SSH_HOST,
      workspaceRoot: SSH_WORKSPACE,
      cwd: SSH_WORKSPACE,
      title: `Remote ${i}`,
      position: i % 500,
      active: false,
      updatedAt: 1000 + i,
      persistence: {
        kind: 'ssh-tmux' as const,
        ownerLineage: 'lineage-over-cap',
        launchOperationId: `op-${i}`,
        incarnation: `inc-${i}`,
        state: 'unknown' as const,
        remote: {
          serverPid: 1000 + i,
          serverStartTime: 1700000000,
          sessionId: `$${i}`,
          paneId: `%${i}`,
        },
        updatedAt: 1000 + i,
      },
    })

    // 129 protected persistent SSH records (> MAX_PROTECTED_SSH_SESSIONS = 128) rejected at load.
    const diagnostics129: Array<{ kind: string; reason?: string }> = []
    const over128Host = createMemoryHost(
      JSON.stringify({
        version: 7,
        ownerLineage: 'lineage-over-cap',
        sessions: Array.from({ length: MAX_PROTECTED_SSH_SESSIONS + 1 }, (_, i) =>
          makeProtectedStored(i),
        ),
      }),
    )
    const loaded129 = await TerminalSessionRegistry.load(
      over128Host.host,
      STORAGE_FILE,
      (event) => diagnostics129.push(event),
    )
    expect(loaded129.observationSnapshot()).toHaveLength(0)
    expect(diagnostics129).toContainEqual({
      kind: 'load-failed',
      reason: 'invalid-schema',
    })

    // 501 protected records (> MAX_SESSIONS = 500) also rejected at load.
    const diagnostics501: Array<{ kind: string; reason?: string }> = []
    const over500Host = createMemoryHost(
      JSON.stringify({
        version: 7,
        ownerLineage: 'lineage-over-cap',
        sessions: Array.from({ length: 501 }, (_, i) => makeProtectedStored(i)),
      }),
    )
    const loaded501 = await TerminalSessionRegistry.load(
      over500Host.host,
      STORAGE_FILE,
      (event) => diagnostics501.push(event),
    )
    expect(loaded501.observationSnapshot()).toHaveLength(0)
    expect(diagnostics501).toContainEqual({
      kind: 'load-failed',
      reason: 'invalid-schema',
    })

    // 128 protected + 400 unprotected (528 total) is valid and trims cleanly to 500 preserving all 128 protected.
    const diagnosticsValid: Array<{ kind: string; reason?: string }> = []
    const validMixedHost = createMemoryHost(
      JSON.stringify({
        version: 7,
        ownerLineage: 'lineage-valid-mixed',
        sessions: [
          ...Array.from({ length: 128 }, (_, i) => makeProtectedStored(i)),
          ...Array.from({ length: 400 }, (_, i) => ({
            id: `local-mix-${i}`,
            providerId: PROVIDER_CLAUDE,
            profileId: PROFILE_DEFAULT,
            launchRevision: 1,
            recoverySkipCount: 0,
            hostId: 'local',
            workspaceRoot: LOCAL_WORKSPACE,
            cwd: LOCAL_WORKSPACE,
            title: `Local ${i}`,
            position: i,
            active: false,
            updatedAt: 2000 + i,
          })),
        ],
      }),
    )
    const loadedMixed = await TerminalSessionRegistry.load(
      validMixedHost.host,
      STORAGE_FILE,
      (event) => diagnosticsValid.push(event),
    )
    expect(diagnosticsValid).toEqual([])
    expect(loadedMixed.protectedPersistentSshCount()).toBe(128)
    expect(loadedMixed.observationSnapshot()).toHaveLength(500)

    // Direct trimStoredSessions never emits more than maxSessions entries.
    expect(() =>
      trimStoredSessions(
        Array.from({ length: 6 }, (_, i) => makeProtectedStored(i)),
        5,
      ),
    ).toThrow(PersistentSshCapacityError)
  })
})
