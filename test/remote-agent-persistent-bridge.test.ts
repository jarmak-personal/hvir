import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StreamLocalForward } from '../src/main/project-host/project-host'
import { LOCAL_HOST_ID, localPath } from '../src/shared/host-path'
import {
  createBridgeHarness,
  deferred,
  FakeLifecycleSource,
  makeAsset,
} from './fixtures/remote-agent-bridge-fixture'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.restoreAllMocks()
}, 25_000)

describe('persistent SSH hvir-agent bridge (ADR-099)', () => {
  it('keeps one surviving process environment usable across SSH breaks, hvir restart, and supported client upgrades', async () => {
    const h = await createBridgeHarness({ enabled: true, assetVersion: 'v1' })
    cleanups.push(h.cleanup)

    const target = {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-survive',
      remoteIncarnation: 'inc-survive',
    }
    const ptyTarget = {
      instanceId: 'launch-inst-1',
      ownerId: 1,
      ownerGeneration: 1,
      workspaceRoot: h.workspaceRoot,
      sessionId: target.terminalId,
      persistent: true as const,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.remoteIncarnation,
    }
    const defaults = h.contexts.launchTarget(ptyTarget)!
    const launched = await h.owner.environment(
      h.host,
      new AbortController().signal,
      target,
    )
    const originalEnv: Readonly<Record<string, string>> = Object.freeze({
      ...launched.env,
      HVIR_AGENT_WORKSPACE: defaults.workspace,
      HVIR_AGENT_SESSION: defaults.session,
    })
    expect(originalEnv.HVIR_AGENT_DISCOVERY).toBeDefined()
    expect(originalEnv.HVIR_AGENT_CLIENT).toMatch(/\/bin\/hvir-agent$/)
    expect(launched.pathPrefix?.path).toMatch(/\/bin$/)
    expect(originalEnv.HVIR_AGENT_ENDPOINT).toBeUndefined()
    expect(originalEnv.HVIR_AGENT_SESSION).toMatch(/^pssh-/)

    const v1BinaryPath = await readlink(originalEnv.HVIR_AGENT_CLIENT!)
    h.registerAttachedPty(target.terminalId, target.remoteIncarnation, 1, 1)
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: target.terminalId,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 1,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()

    const r1 = await h.callViaDiscovery(originalEnv, ['workspaces'])
    expect(r1.exitStatus).toBe(0)
    expect(r1.body.ok).toBe(true)

    for (const attachGen of [2, 3]) {
      h.disconnect()
      h.lifecycle.emit({
        hostId: h.sshHostId,
        terminalId: target.terminalId,
        ownerLineage: target.ownerLineage,
        remoteIncarnation: target.remoteIncarnation,
        workspaceRoot: h.workspaceRoot,
        attachmentGeneration: attachGen - 1,
        phase: 'detached',
        occurredAt: Date.now(),
      })
      await h.owner.settle()

      h.reconnect()
      h.registerAttachedPty(target.terminalId, target.remoteIncarnation, 1, attachGen)
      h.lifecycle.emit({
        hostId: h.sshHostId,
        terminalId: target.terminalId,
        ownerLineage: target.ownerLineage,
        remoteIncarnation: target.remoteIncarnation,
        workspaceRoot: h.workspaceRoot,
        attachmentGeneration: attachGen,
        phase: 'attached',
        occurredAt: Date.now(),
      })
      await h.owner.settle()

      const res = await h.callViaDiscovery(originalEnv, ['workspaces'])
      expect(res.exitStatus).toBe(0)
      expect(res.body.ok).toBe(true)
    }

    await h.owner.dispose()
    h.setAssetVersion('v2')
    const restartedLifecycle = new FakeLifecycleSource()
    h.owner = h.makeOwner('app-inst-restarted', restartedLifecycle)
    h.registerAttachedPty(
      target.terminalId,
      target.remoteIncarnation,
      7,
      1,
      'restarted-inst',
    )
    restartedLifecycle.emit({
      hostId: h.sshHostId,
      terminalId: target.terminalId,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 1,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()

    const v2BinaryPath = await readlink(originalEnv.HVIR_AGENT_CLIENT!)
    expect(v2BinaryPath).not.toBe(v1BinaryPath)
    expect((await lstat(v1BinaryPath)).isFile()).toBe(true)
    expect((await lstat(v2BinaryPath)).isFile()).toBe(true)

    const afterRestart = await h.callViaDiscovery(originalEnv, ['workspaces'])
    expect(afterRestart.exitStatus).toBe(0)
    expect(afterRestart.body.ok).toBe(true)
  }, 25_000)

  it('handles Off-at-launch -> Off-to-On without new launch, and unavailable-at-launch when cache is full of leased revisions', async () => {
    const h = await createBridgeHarness({ enabled: false, assetVersion: 'v1' })
    cleanups.push(h.cleanup)

    const target = {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-off',
      remoteIncarnation: 'inc-off',
    }
    const ptyTarget = {
      instanceId: 'inst-off',
      ownerId: 1,
      ownerGeneration: 1,
      workspaceRoot: h.workspaceRoot,
      sessionId: target.terminalId,
      persistent: true as const,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.remoteIncarnation,
    }
    const defaults = h.contexts.launchTarget(ptyTarget)!
    const launched = await h.owner.environment(
      h.host,
      new AbortController().signal,
      target,
    )
    const originalEnv: Readonly<Record<string, string>> = Object.freeze({
      ...launched.env,
      HVIR_AGENT_WORKSPACE: defaults.workspace,
      HVIR_AGENT_SESSION: defaults.session,
    })

    expect(originalEnv.HVIR_AGENT_DISCOVERY).toBeDefined()
    expect(originalEnv.HVIR_AGENT_UNAVAILABLE).toContain('Agent access is off')
    expect(launched.pathPrefix?.path).toMatch(/\/bin$/)
    expect(await readdir(launched.pathPrefix!.path)).toEqual([])
    expect(h.forwardCallCount).toBe(0)
    expect(h.assets).not.toHaveBeenCalled()

    h.registerAttachedPty(target.terminalId, target.remoteIncarnation)
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: target.terminalId,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 1,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()
    expect(h.forwardCallCount).toBe(0)

    await h.setAccessEnabled(true)
    await h.owner.settle()
    expect(h.forwardCallCount).toBe(1)
    expect(await readdir(launched.pathPrefix!.path)).toEqual(['hvir-agent'])
    const okRes = await h.callViaDiscovery(originalEnv, ['workspaces'])
    expect(okRes.exitStatus).toBe(0)
    expect(okRes.body.ok).toBe(true)

    const base = localPath(h.rootDir)
    const sig = new AbortController().signal
    for (const [ver, tid] of [
      ['pin-2', 't-pin-2'],
      ['pin-3', 't-pin-3'],
    ] as const) {
      const c = await h.cache.acquire(h.host, base, makeAsset(ver), 'i', ver, sig)
      await h.cache.recordSessionLease(
        h.host,
        base,
        c.directory,
        {
          ownerLineage: h.ownerLineage,
          terminalId: tid,
          remoteIncarnation: `inc-${tid}`,
        },
        sig,
      )
      await c.release()
    }
    await h.owner.revoke()
    h.setAssetVersion('v4-overflow')
    const overflowEnv = await h.owner.environment(h.host, new AbortController().signal, {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-overflow',
      remoteIncarnation: 'inc-overflow',
    })
    expect(overflowEnv.env.HVIR_AGENT_UNAVAILABLE).toContain('capacity')
    expect(overflowEnv.env.HVIR_AGENT_DISCOVERY).toBeDefined()
    expect(overflowEnv.pathPrefix?.path).toMatch(/\/bin$/)
    expect(await readdir(join(h.rootDir, 'agent-client'))).toHaveLength(3)
  }, 25_000)

  it('enforces preparation demand triggers, coalesces multi-session Off-to-On, skips passive reconnects, and prevents late publication on withdrawal', async () => {
    const h = await createBridgeHarness({ enabled: true, assetVersion: 'v1' })
    cleanups.push(h.cleanup)

    h.disconnect()
    h.reconnect()
    await h.owner.settle()
    expect(h.forwardCallCount).toBe(0)
    expect(h.assets).not.toHaveBeenCalled()

    await h.setAccessEnabled(false)
    await h.setAccessEnabled(true)
    await h.owner.settle()
    expect(h.forwardCallCount).toBe(0)

    await h.setAccessEnabled(false)
    for (const tid of ['s1', 's2']) {
      h.lifecycle.emit({
        hostId: h.sshHostId,
        terminalId: tid,
        ownerLineage: h.ownerLineage,
        remoteIncarnation: `inc-${tid}`,
        workspaceRoot: h.workspaceRoot,
        attachmentGeneration: 1,
        phase: 'attached',
        occurredAt: Date.now(),
      })
    }
    await h.setAccessEnabled(true)
    await h.owner.settle()
    expect(h.forwardCallCount).toBe(1)
    expect(h.assets).toHaveBeenCalledTimes(1)

    h.disconnect()
    for (const tid of ['s1', 's2']) {
      h.lifecycle.emit({
        hostId: h.sshHostId,
        terminalId: tid,
        ownerLineage: h.ownerLineage,
        remoteIncarnation: `inc-${tid}`,
        workspaceRoot: h.workspaceRoot,
        attachmentGeneration: 1,
        phase: 'detached',
        occurredAt: Date.now(),
      })
    }
    await h.owner.settle()

    const gate = deferred<StreamLocalForward>()
    h.setNextForwardPromise(gate.promise)
    h.reconnect()
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: 's1',
      ownerLineage: h.ownerLineage,
      remoteIncarnation: 'inc-s1',
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 2,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await vi.waitFor(() => expect(h.forwardCallCount).toBe(2))
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: 's1',
      ownerLineage: h.ownerLineage,
      remoteIncarnation: 'inc-s1',
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 2,
      phase: 'detached',
      occurredAt: Date.now(),
    })
    gate.resolve({
      signal: new AbortController().signal,
      dispose: vi.fn(() => Promise.resolve()),
    })
    await h.owner.settle()

    expect(h.owner.snapshot()).toEqual([])
    expect(h.scopes.grantStates()).toEqual([])
    const revDirs = await readdir(join(h.rootDir, 'agent-client'))
    expect(revDirs).toHaveLength(1)
    expect(
      (await readdir(join(h.rootDir, 'agent-client', revDirs[0]!))).filter((n) =>
        n.startsWith('slease.'),
      ),
    ).toHaveLength(2)
  }, 25_000)

  it('revokes grants on Off without resurrecting them on Off->On, isolates competing instances, and blocks late old-generation prep', async () => {
    const h = await createBridgeHarness({ enabled: true, assetVersion: 'v1' })
    cleanups.push(h.cleanup)

    const target = {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-auth',
      remoteIncarnation: 'inc-auth',
    }
    const ptyInfo = h.registerAttachedPty(target.terminalId, target.remoteIncarnation)
    const defaults = h.contexts.launchTarget(ptyInfo)!
    const launched = await h.owner.environment(
      h.host,
      new AbortController().signal,
      target,
    )
    const env: Readonly<Record<string, string>> = {
      ...launched.env,
      HVIR_AGENT_WORKSPACE: defaults.workspace,
      HVIR_AGENT_SESSION: defaults.session,
    }
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: target.terminalId,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 1,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()

    const runArgv = [
      'run',
      '--extension',
      'ext-a',
      '--action',
      'local-exec',
      '--input',
      '{}',
    ]
    expect((await h.callViaDiscovery(env, runArgv)).exitStatus).toBe(69)
    const g1 = h.owner.snapshot()[0]!.generation
    h.scopes.configure(
      {
        host: h.sshHostId,
        generation: g1,
        installation: 'ext-a',
        revision: 'rev-hash-1',
        action: 'local-exec',
        capability: 'connector.execute',
        executionHost: LOCAL_HOST_ID,
        workspace: h.workspaceId,
      },
      true,
    )
    const allowed = await h.callViaDiscovery(env, runArgv)
    expect(allowed.exitStatus).toBe(0)
    expect(allowed.body.ok).toBe(true)

    await h.setAccessEnabled(false)
    await h.owner.settle()
    expect(h.scopes.grants(h.sshHostId)).toEqual([])
    await expect(readFile(env.HVIR_AGENT_DISCOVERY!, 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })

    await h.setAccessEnabled(true)
    await h.owner.settle()
    const g2 = h.owner.snapshot()[0]!.generation
    expect(g2).not.toBe(g1)
    expect((await h.callViaDiscovery(env, ['workspaces'])).exitStatus).toBe(0)
    expect((await h.callViaDiscovery(env, runArgv)).exitStatus).toBe(69)

    const competingLifecycle = new FakeLifecycleSource()
    const competing = h.makeOwner('competing-instance', competingLifecycle)
    try {
      const compEnv = await competing.environment(h.host, new AbortController().signal, {
        ownerLineage: 'lineage-competing',
        terminalId: target.terminalId,
        remoteIncarnation: 'inc-other',
      })
      expect(compEnv.env.HVIR_AGENT_DISCOVERY).not.toBe(env.HVIR_AGENT_DISCOVERY)
      const ourRecord = JSON.parse(await readFile(env.HVIR_AGENT_DISCOVERY!, 'utf8')) as {
        ownerLineage: string
        generation: string
      }
      expect(ourRecord.ownerLineage).toBe(h.ownerLineage)
      expect(ourRecord.generation).toBe(g2)
    } finally {
      await competing.dispose()
    }
  }, 25_000)

  it('disposes lifecycle subscription, rejects stale events, queues offline lease releases, protects replacement incarnations, and fails closed on unsafe discovery objects', async () => {
    const h = await createBridgeHarness({ enabled: true, assetVersion: 'v1' })
    cleanups.push(h.cleanup)

    const inc1 = {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-life',
      remoteIncarnation: 'inc-1',
    }
    const inc2 = {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-life',
      remoteIncarnation: 'inc-2',
    }
    const env1 = await h.owner.environment(h.host, new AbortController().signal, inc1)
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: inc1.terminalId,
      ownerLineage: inc1.ownerLineage,
      remoteIncarnation: inc1.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 2,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()

    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: inc1.terminalId,
      ownerLineage: inc1.ownerLineage,
      remoteIncarnation: inc1.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 1,
      phase: 'detached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()
    expect(h.owner.snapshot()[0]?.availability).toBe('ready')

    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: inc1.terminalId,
      ownerLineage: inc1.ownerLineage,
      remoteIncarnation: inc1.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      phase: 'termination-pending',
      occurredAt: Date.now(),
    })
    await h.owner.settle()
    expect(h.owner.snapshot()).toEqual([])
    const revDirs1 = await readdir(join(h.rootDir, 'agent-client'))
    expect(revDirs1).toHaveLength(1)

    const env2 = await h.owner.environment(h.host, new AbortController().signal, inc2)
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: inc2.terminalId,
      ownerLineage: inc2.ownerLineage,
      remoteIncarnation: inc2.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 1,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()

    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: inc1.terminalId,
      ownerLineage: inc1.ownerLineage,
      remoteIncarnation: inc1.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      phase: 'confirmed-absent',
      occurredAt: Date.now(),
    })
    await h.owner.settle()
    expect(await readFile(env2.env.HVIR_AGENT_DISCOVERY!, 'utf8')).toContain(
      h.ownerLineage,
    )
    expect(await readdir(join(h.rootDir, 'agent-client'))).toHaveLength(1)

    h.disconnect()
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: inc2.terminalId,
      ownerLineage: inc2.ownerLineage,
      remoteIncarnation: inc2.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      phase: 'terminated',
      occurredAt: Date.now(),
    })
    await h.owner.settle()
    const forwardsBeforeReconnect = h.forwardCallCount
    h.reconnect()
    await h.owner.settle()
    expect(h.forwardCallCount).toBe(forwardsBeforeReconnect)
    expect(await readdir(join(h.rootDir, 'agent-client'))).toEqual([])

    const foreignTarget = join(h.rootDir, 'foreign-file')
    await writeFile(foreignTarget, 'keep-me')
    await rm(env1.env.HVIR_AGENT_DISCOVERY!, { force: true })
    await symlink(foreignTarget, env1.env.HVIR_AGENT_DISCOVERY!)
    const unsafeResult = await h.owner.environment(h.host, new AbortController().signal, {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-life',
      remoteIncarnation: 'inc-3',
    })
    expect(unsafeResult.env.HVIR_AGENT_UNAVAILABLE).toBeDefined()
    expect((await lstat(env1.env.HVIR_AGENT_DISCOVERY!)).isSymbolicLink()).toBe(true)
    expect(await readFile(foreignTarget, 'utf8')).toBe('keep-me')

    const forwardsBeforeDispose = h.forwardCallCount
    await h.owner.dispose()
    expect(h.lifecycle.unsubscribe).toHaveBeenCalledOnce()
    expect(h.lifecycle.subscribers.size).toBe(0)
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: 'late-term',
      ownerLineage: h.ownerLineage,
      remoteIncarnation: 'inc-late',
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 1,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()
    expect(h.forwardCallCount).toBe(forwardsBeforeDispose)
  }, 25_000)

  it('supplies stable HVIR_AGENT_DISCOVERY and pathPrefix even when lineage directory setup fails at launch, enabling later recovery without restart', async () => {
    const h = await createBridgeHarness({ enabled: true, assetVersion: 'v1' })
    cleanups.push(h.cleanup)

    // Pre-create <rootDir>/a with unsafe 0755 mode so ensurePersistentLineageDirs fails closed at launch.
    const aDir = join(h.rootDir, 'a')
    await mkdir(aDir, { mode: 0o755 })
    await chmod(aDir, 0o755)

    const target = {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-dirfail',
      remoteIncarnation: 'inc-dirfail',
    }
    const ptyInfo = h.registerAttachedPty(target.terminalId, target.remoteIncarnation)
    const defaults = h.contexts.launchTarget(ptyInfo)!
    const launched = await h.owner.environment(
      h.host,
      new AbortController().signal,
      target,
    )
    const originalEnv: Readonly<Record<string, string>> = Object.freeze({
      ...launched.env,
      HVIR_AGENT_WORKSPACE: defaults.workspace,
      HVIR_AGENT_SESSION: defaults.session,
    })

    // Even though directory preparation failed, stable HVIR_AGENT_DISCOVERY and pathPrefix are preserved!
    expect(originalEnv.HVIR_AGENT_UNAVAILABLE).toBeDefined()
    expect(originalEnv.HVIR_AGENT_DISCOVERY).toMatch(/\/d\/term-dirfail$/)
    expect(launched.pathPrefix?.path).toMatch(/\/bin$/)
    expect(h.forwardCallCount).toBe(0)

    // Once directory permissions are repaired and session attaches, the original immutable env works without restart.
    await chmod(aDir, 0o700)
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: target.terminalId,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 1,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()

    const res = await h.callViaDiscovery(originalEnv, ['workspaces'])
    expect(res.exitStatus).toBe(0)
    expect(res.body.ok).toBe(true)
  }, 25_000)

  it('requeues a transient session-lease release failure while still connected and reclaims it on subsequent reconciliation', async () => {
    const h = await createBridgeHarness({ enabled: true, assetVersion: 'v1' })
    cleanups.push(h.cleanup)

    const target = {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-transient-rel',
      remoteIncarnation: 'inc-transient-rel',
    }
    await h.owner.environment(h.host, new AbortController().signal, target)
    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: target.terminalId,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      attachmentGeneration: 1,
      phase: 'attached',
      occurredAt: Date.now(),
    })
    await h.owner.settle()
    expect(await readdir(join(h.rootDir, 'agent-client'))).toHaveLength(1)

    // Inject one transient error during releaseSessionLease while host remains connected.
    const releaseSpy = vi
      .spyOn(h.cache, 'releaseSessionLease')
      .mockRejectedValueOnce(new Error('transient control timeout'))

    h.lifecycle.emit({
      hostId: h.sshHostId,
      terminalId: target.terminalId,
      ownerLineage: target.ownerLineage,
      remoteIncarnation: target.remoteIncarnation,
      workspaceRoot: h.workspaceRoot,
      phase: 'terminated',
      occurredAt: Date.now(),
    })
    await h.owner.settle()

    // Failed release while connected was requeued (not silently dropped); revision still present.
    expect(releaseSpy).toHaveBeenCalledTimes(1)
    expect(await readdir(join(h.rootDir, 'agent-client'))).toHaveLength(1)

    // Subsequent bounded reconciliation drains the requeued lease release and reclaims the obsolete revision.
    h.owner.reconcilePendingReleases(h.host)
    await h.owner.settle()
    expect(releaseSpy).toHaveBeenCalledTimes(2)
    expect(await readdir(join(h.rootDir, 'agent-client'))).toEqual([])
  }, 25_000)

  it('awaits abort-triggered close and cached.release before owner.dispose() or owner.settle() resolves', async () => {
    const h = await createBridgeHarness({ enabled: true, assetVersion: 'v1' })
    cleanups.push(h.cleanup)

    const releaseGate = deferred<void>()
    let releaseStarted = false
    let releaseFinished = false
    const origAcquire = h.cache.acquire.bind(h.cache)
    vi.spyOn(h.cache, 'acquire').mockImplementation(async (...args) => {
      const client = await origAcquire(...args)
      return {
        ...client,
        release: async () => {
          releaseStarted = true
          await releaseGate.promise
          await client.release()
          releaseFinished = true
        },
      }
    })

    const target = {
      ownerLineage: h.ownerLineage,
      terminalId: 'term-abort-dispose',
      remoteIncarnation: 'inc-abort-dispose',
    }
    await h.owner.environment(h.host, new AbortController().signal, target)

    // Abort binding + disconnect triggers close() from listener immediately before dispose().
    h.disconnect()
    let disposeResolved = false
    const disposing = h.owner.dispose().then(() => {
      disposeResolved = true
    })

    await vi.waitFor(() => expect(releaseStarted).toBe(true))
    await new Promise<void>((done) => setTimeout(done, 25))
    expect(disposeResolved).toBe(false)
    expect(releaseFinished).toBe(false)

    releaseGate.resolve()
    await disposing
    expect(releaseFinished).toBe(true)
    expect(disposeResolved).toBe(true)
  }, 25_000)
})
