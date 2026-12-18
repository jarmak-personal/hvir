/**
 * Focused application-level lifecycle scenario proving shutdown, renderer-resource
 * separation, terminal IPC persistent SSH authority, and AgentApplicationRuntime
 * leaf-port wiring (ADR-097).
 */

import { describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'

import {
  asHarnessProfileId,
  asHarnessProviderId,
  asHostId,
  hostPath,
  localPath,
  type HostConnectionState,
  type HostPath,
} from '../src/shared'
import type {
  PersistentTerminalAttachment,
  PersistentTerminalCreateResult,
  PersistentTerminalCreateSpec,
  PersistentTerminalDetachedEvent,
  PersistentTerminalPort,
  PersistentTerminalRemoteExitEvent,
  PersistentTerminalTarget,
  ProjectHost,
  PtyExit,
  PtyProcess,
} from '../src/main/project-host'
import { PtySupervisor } from '../src/main/pty/pty-supervisor'
import { TerminalSessionRegistry } from '../src/main/terminal/session-registry'
import { TerminalLifecyclePublication } from '../src/main/terminal/terminal-lifecycle-publication'
import { PersistentSshLifecycleCoordinator } from '../src/main/terminal/persistent-ssh-lifecycle'
import { RendererResourceScopes } from '../src/main/renderer-resource-scopes'
import { registerTerminalIpc } from '../src/main/ipc/features/terminal'
import type { IpcRegistrar } from '../src/main/ipc/authority-router'
import type { IpcDeps } from '../src/main/ipc/deps'
import { HarnessProbeManager } from '../src/main/harness/harness-probe'
import { HarnessProfileStore } from '../src/main/harness/harness-profile-store'
import type { PtyAgentEnvironmentRegistrar } from '../src/main/pty/pty-contract'

const STORAGE_FILE = localPath('/user-data/terminal-sessions.json')
const PROFILES_FILE = localPath('/user-data/harness-profiles.json')
const SSH_HOST = asHostId('ssh-prod')
const SSH_ROOT = hostPath(SSH_HOST, '/srv/work')
const LOCAL_ROOT = localPath('/Users/dev/work')
const PROFILE_SHELL = asHarnessProfileId('plain-shell-default')

function createMemoryStorageHost(): ProjectHost {
  const files = new Map<string, string>()
  return {
    hostId: asHostId('local'),
    connectionState: 'connected',
    watchTier: 'native',
    fileDeletion: { capability: 'unavailable' },
    readTextFile: vi.fn((p: HostPath) => {
      const value = files.get(p.path)
      if (value === undefined) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        return Promise.reject(err)
      }
      return Promise.resolve(value)
    }),
    writeFile: vi.fn((p: HostPath, data: string | Uint8Array) => {
      files.set(
        p.path,
        typeof data === 'string' ? data : Buffer.from(data).toString('utf8'),
      )
      return Promise.resolve()
    }),
  } as unknown as ProjectHost
}

function createFakePersistentHost() {
  let state: HostConnectionState = 'connected'
  let sessionSeq = 1
  const detachSpies: Array<ReturnType<typeof vi.fn>> = []
  const detachedEmitters: Array<
    (reason: PersistentTerminalDetachedEvent['reason']) => void
  > = []

  const createSpy = vi.fn(
    (spec: PersistentTerminalCreateSpec): Promise<PersistentTerminalCreateResult> => {
      const n = sessionSeq++
      return Promise.resolve({
        status: 'created',
        identity: {
          hostId: spec.hostId,
          ownerLineage: spec.ownerLineage,
          terminalId: spec.terminalId,
          launchOperationId: spec.launchOperationId,
          incarnation: spec.incarnation,
          serverPid: 8080,
          serverStartTime: 1700000100,
          sessionId: `$${n}`,
          paneId: `%${n}`,
          panePid: 9000 + n,
        },
      })
    },
  )
  const terminateExactSpy = vi.fn(() =>
    Promise.resolve({ status: 'terminated' as const }),
  )
  const spawnPtySpy = vi.fn()

  const port: PersistentTerminalPort = {
    probe: vi.fn(() =>
      Promise.resolve({
        available: true as const,
        tmuxVersion: '3.6',
        defaultTerminal: 'tmux-256color' as const,
      }),
    ),
    create: createSpy,
    queryByLaunchOp: vi.fn(() => Promise.resolve({ status: 'absent' as const })),
    queryExact: vi.fn(() =>
      Promise.resolve({
        status: 'live' as const,
        metadata: {
          title: 'shell',
          alternateScreen: false,
          historySize: 0,
          historyLimit: 5000,
          cols: 80,
          rows: 24,
          paneDead: false,
        },
      }),
    ),
    attach: vi.fn((target: PersistentTerminalTarget) => {
      const dataListeners = new Set<(d: string) => void>()
      const detachedListeners = new Set<(e: PersistentTerminalDetachedEvent) => void>()
      const exitListeners = new Set<(e: PersistentTerminalRemoteExitEvent) => void>()
      const detachSpy = vi.fn()
      detachSpies.push(detachSpy)
      detachedEmitters.push((reason) => {
        for (const cb of [...detachedListeners]) cb({ attachmentId: 'att', reason })
      })
      const attachment: PersistentTerminalAttachment = {
        attachmentId: `att-${detachSpies.length}`,
        target,
        hydration: { available: true, scrollback: '', historyTruncated: false },
        metadata: {
          title: 'shell',
          alternateScreen: false,
          historySize: 0,
          historyLimit: 5000,
          cols: 80,
          rows: 24,
          paneDead: false,
        },
        pty: {
          pid: 9001,
          onData: (cb) => {
            dataListeners.add(cb)
            return () => {
              dataListeners.delete(cb)
            }
          },
          write: vi.fn(),
          writeConfirmed: vi.fn(() => Promise.resolve()),
          pause: vi.fn(),
          resume: vi.fn(),
          resize: vi.fn(),
        },
        detach: detachSpy,
        onDetached: (cb) => {
          detachedListeners.add(cb)
          return () => {
            detachedListeners.delete(cb)
          }
        },
        onRemoteExit: (cb) => {
          exitListeners.add(cb)
          return () => {
            exitListeners.delete(cb)
          }
        },
      }
      return Promise.resolve({ status: 'attached' as const, attachment })
    }),
    terminateExact: terminateExactSpy,
  }

  const host = {
    hostId: SSH_HOST,
    get connectionState() {
      return state
    },
    watchTier: 'polling' as const,
    fileDeletion: { capability: 'unavailable' as const },
    persistentTerminals: port,
    defaultShell: vi.fn(() => Promise.resolve('/bin/zsh')),
    spawnPty: spawnPtySpy,
    exec: vi.fn(() => Promise.resolve({ code: 0, stdout: '/bin/zsh\n', stderr: '' })),
    stat: vi.fn(() => Promise.resolve({ type: 'dir', size: 0, mtimeMs: 0 })),
    realpath: vi.fn((p: HostPath) => Promise.resolve(p)),
    onConnectionState: vi.fn(() => () => undefined),
  } as unknown as ProjectHost

  return {
    host,
    port,
    createSpy,
    terminateExactSpy,
    spawnPtySpy,
    detachSpies,
    detachedEmitters,
    setState: (next: HostConnectionState) => {
      state = next
    },
  }
}

function createFakeLocalPtyHost() {
  const killSpy = vi.fn()
  const spawnPty = vi.fn((): Promise<PtyProcess> => {
    const exitListeners = new Set<(e: PtyExit) => void>()
    return Promise.resolve({
      pid: 3001,
      onData: () => () => undefined,
      onExit: (cb) => {
        exitListeners.add(cb)
        return () => {
          exitListeners.delete(cb)
        }
      },
      write: vi.fn(),
      writeConfirmed: vi.fn(() => Promise.resolve()),
      resize: vi.fn(),
      kill: () => {
        killSpy()
        for (const cb of [...exitListeners]) cb({ exitCode: 0, signal: undefined })
      },
    })
  })
  const host = {
    hostId: asHostId('local'),
    connectionState: 'connected' as const,
    watchTier: 'native' as const,
    fileDeletion: { capability: 'unavailable' as const },
    persistentTerminals: undefined,
    defaultShell: vi.fn(() => Promise.resolve('/bin/zsh')),
    spawnPty,
    exec: vi.fn(() => Promise.resolve({ code: 0, stdout: '/bin/zsh\n', stderr: '' })),
    stat: vi.fn(() => Promise.resolve({ type: 'dir', size: 0, mtimeMs: 0 })),
    realpath: vi.fn((p: HostPath) => Promise.resolve(p)),
    onConnectionState: vi.fn(() => () => undefined),
  } as unknown as ProjectHost
  return { host, spawnPtySpy: spawnPty, killSpy }
}

describe('Persistent SSH application lifecycle and renderer-resource separation', () => {
  it('separates renderer disposal and shutdown detach from explicit termination across IPC, preserves profile-independent reattach, and wires leaf agent environment', async () => {
    const storageHost = createMemoryStorageHost()
    const sessions = await TerminalSessionRegistry.load(storageHost, STORAGE_FILE)
    const profiles = await HarnessProfileStore.load(storageHost, PROFILES_FILE)
    const probes = new HarnessProbeManager()
    const scopes = new RendererResourceScopes()
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()
    const ssh = createFakePersistentHost()
    const local = createFakeLocalPtyHost()
    const emitted: Array<{ channel: string; payload: unknown }> = []

    const persistentSsh = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions,
      lifecycle,
      getHost: (id) =>
        id === SSH_HOST ? ssh.host : id === 'local' ? local.host : undefined,
      onPersistenceChanged: (payload) =>
        emitted.push({ channel: 'terminal:persistence-changed', payload }),
    })

    // Verify leaf-port agentEnvironment registration works without concrete PtySupervisor import.
    const envRegistrar: PtyAgentEnvironmentRegistrar = supervisor
    const agentEnvSpy = vi.fn(() => ({ env: { HVIR_TEST_LEAF: '1' } }))
    const disposeAgentEnv = envRegistrar.agentEnvironment(agentEnvSpy)

    const handlers = new Map<string, (req: unknown, ctx: unknown) => unknown>()
    const sendHandlers = new Map<string, (req: unknown, ctx: unknown) => void>()
    const ipc = {
      authority: {
        workspaceRoot: (root: HostPath) => root,
        projectRoot: (root: HostPath) => root,
      },
      handle: (channel: string, handler: (req: unknown, ctx: unknown) => unknown) => {
        handlers.set(channel, handler)
      },
      handleSend: (channel: string, handler: (req: unknown, ctx: unknown) => void) => {
        sendHandlers.set(channel, handler)
      },
    } as unknown as IpcRegistrar

    const sentRendererEvents: Array<{ channel: string; payload: unknown }> = []
    const fakeSender = {
      isDestroyed: () => false,
      mainFrame: {
        isDestroyed: () => false,
        postMessage: (channel: string, payload: unknown) => {
          sentRendererEvents.push({ channel, payload })
        },
      },
      send: (channel: string, payload: unknown) => {
        sentRendererEvents.push({ channel, payload })
      },
    } as unknown as WebContents

    registerTerminalIpc(ipc, {
      getHost: (id) =>
        id === SSH_HOST ? ssh.host : id === 'local' ? local.host : undefined,
      emit: (channel, payload) => {
        emitted.push({ channel, payload })
      },
      terminalSessions: sessions,
      harnessProfiles: profiles,
      harnessProbes: probes,
      rendererResources: scopes,
      ptySupervisor: supervisor,
      persistentSsh,
      terminalMoves: {} as IpcDeps['terminalMoves'],
    })

    const owner1 = scopes.activateOwner(100)
    const ctx1 = { owner: () => owner1, sender: fakeSender }

    // 1. Start both a persistent SSH terminal and a local terminal via IPC.
    const startHandler = handlers.get('pty:start')!
    const sshStart = (await startHandler(
      {
        sessionId: 'ssh-app-1',
        profileId: PROFILE_SHELL,
        launchRevision: 1,
        workspaceRoot: SSH_ROOT,
        cwd: SSH_ROOT,
        cols: 80,
        rows: 24,
        title: 'Remote Shell',
        position: 0,
        active: true,
        composerSubmitMode: 'enter',
      },
      ctx1,
    )) as { outcome: string; persistence?: { state: string } }
    expect(sshStart.outcome).toBe('started')
    expect(sshStart.persistence).toEqual({ state: 'live' })
    expect(agentEnvSpy).toHaveBeenCalled()
    expect(ssh.createSpy).toHaveBeenCalledOnce()
    expect(ssh.spawnPtySpy).not.toHaveBeenCalled()

    const localStart = (await startHandler(
      {
        sessionId: 'local-app-1',
        profileId: PROFILE_SHELL,
        launchRevision: 1,
        workspaceRoot: LOCAL_ROOT,
        cwd: LOCAL_ROOT,
        cols: 80,
        rows: 24,
        title: 'Local Shell',
        position: 0,
        active: true,
        composerSubmitMode: 'enter',
      },
      ctx1,
    )) as { outcome: string; persistence?: unknown }
    expect(localStart.outcome).toBe('started')
    expect(localStart.persistence).toBeUndefined()
    expect(local.spawnPtySpy).toHaveBeenCalledOnce()

    // 2. Renderer disposal revokes owner1: kills local PTY, DETACHES persistent SSH without terminateExact!
    await scopes.revokeOwner(100)
    expect(local.killSpy).toHaveBeenCalledOnce()
    expect(ssh.detachSpies[0]).toHaveBeenCalledOnce()
    expect(ssh.terminateExactSpy).not.toHaveBeenCalled()
    expect(sessions.get('ssh-app-1')?.persistence?.state).toBe('unknown')

    // 3. Reattach via terminal:reattach-persistent on a new renderer owner (no profile revision check!).
    const owner2 = scopes.activateOwner(200)
    const ctx2 = { owner: () => owner2, sender: fakeSender }
    const reattachHandler = handlers.get('terminal:reattach-persistent')!
    const reattached = (await reattachHandler(
      {
        id: 'ssh-app-1',
        workspaceRoot: SSH_ROOT,
        cols: 120,
        rows: 36,
      },
      ctx2,
    )) as { outcome: string; reattached?: boolean }
    expect(reattached.outcome).toBe('started')
    expect(reattached.reattached).toBe(true)

    // 4. Transport loss emits pty:detached (NEVER pty:exit!) to renderer.
    ssh.detachedEmitters[1]!('transport-lost')
    await Promise.resolve()
    expect(sentRendererEvents.some((e) => e.channel === 'pty:detached')).toBe(true)
    expect(sentRendererEvents.some((e) => e.channel === 'pty:exit')).toBe(false)

    // 5. Application shutdown detaches without terminating remote tmux session.
    await supervisor.disposeAllAndWait()
    expect(ssh.terminateExactSpy).not.toHaveBeenCalled()

    // 6. Explicit offline termination persists termination-pending and survives renderer crash!
    ssh.setState('disconnected')
    const terminateHandler = handlers.get('terminal:terminate-persistent')!
    const termRes = (await terminateHandler(
      { id: 'ssh-app-1', workspaceRoot: SSH_ROOT },
      ctx2,
    )) as { outcome: string }
    expect(termRes.outcome).toBe('termination-pending')
    await scopes.revokeOwner(200)
    expect(sessions.getPersistentSession('ssh-app-1')?.persistence.state).toBe(
      'termination-pending',
    )

    // Unresolved IPC list exposes the pending termination record for resolution.
    const unresolvedHandler = handlers.get('terminal:unresolved-persistent')!
    const unresolved = (await unresolvedHandler({}, ctx2)) as Array<{ id: string }>
    expect(unresolved.map((u) => u.id)).toEqual(['ssh-app-1'])

    // Explicit informed abandonment clears the offline record.
    const abandonHandler = handlers.get('terminal:abandon-persistent')!
    await abandonHandler({ id: 'ssh-app-1' }, ctx2)
    expect(sessions.get('ssh-app-1')).toBeUndefined()

    disposeAgentEnv()
    persistentSsh.dispose()
    probes.dispose()
    await scopes.dispose()
    expect(asHarnessProviderId('plain-shell')).toBe('plain-shell')
  })
})
