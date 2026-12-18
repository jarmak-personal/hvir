import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:net'
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import { expect, vi } from 'vitest'
import { LocalHost } from '../../src/main/project-host/local-host'
import { RemoteAgentClientOwner } from '../../src/main/agent/remote-client-owner'
import { RemoteClientCache } from '../../src/main/agent/remote-client-cache'
import { AgentStreamAdmission } from '../../src/main/agent/stream-admission'
import { AgentForwardScopeOwner } from '../../src/main/agent/forward-scope'
import { AgentWorkbenchCommandOwner } from '../../src/main/agent/command-owner'
import { LocalAgentAccessOwner } from '../../src/main/agent/access-owner'
import { AgentReportOwner } from '../../src/main/viewer/agent-report-owner'
import { ExtensionContextOwner } from '../../src/main/extensions/context-owner'
import type { ExtensionActivation } from '../../src/main/extensions/activation'
import type {
  ProjectHost,
  StreamLocalBinding,
  StreamLocalForward,
} from '../../src/main/project-host/project-host'
import type {
  TerminalLifecycleEvent,
  TerminalLifecycleSource,
  TerminalLifecycleSubscriber,
} from '../../src/main/terminal/terminal-lifecycle-contract'
import type { ManagedPty } from '../../src/main/pty/pty-contract'
import { plainShellProvider } from '../../src/main/harness/harness-provider'
import { harnessProviderCapabilities } from '../../src/main/harness/harness-provider-capabilities'
import {
  asHostId,
  hostPath,
  LOCAL_HOST_ID,
  localPath,
  type HostPath,
} from '../../src/shared/host-path'
import type { ProjectState } from '../../src/shared/workspace-types'

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

/** Pure leaf fake implementing only TerminalLifecycleSource (zero concrete terminal imports). */
export class FakeLifecycleSource implements TerminalLifecycleSource {
  readonly subscribers = new Set<TerminalLifecycleSubscriber>()
  readonly unsubscribe = vi.fn()
  private revision = 0
  private readonly current = new Map<string, TerminalLifecycleEvent>()

  snapshot() {
    return { revision: this.revision, sessions: [...this.current.values()] }
  }

  subscribe(subscriber: TerminalLifecycleSubscriber) {
    this.subscribers.add(subscriber)
    return () => {
      this.subscribers.delete(subscriber)
      this.unsubscribe()
    }
  }

  emit(event: TerminalLifecycleEvent): void {
    this.revision += 1
    if (event.phase === 'attached') this.current.set(event.terminalId, event)
    else this.current.delete(event.terminalId)
    for (const sub of [...this.subscribers]) sub(event)
  }
}

export function makeAsset(version: string) {
  const bytes = Buffer.from(
    `#!/bin/sh\n# ${version}\ncase "$1" in --hvir-client-probe) printf 'hvir-agent transport 1.0\\n';; --hvir-client-probe-socket) printf stale;; *) exit 69;; esac\n`,
  )
  return {
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    target: 'macos-arm64',
  }
}

interface ActiveForward {
  readonly socketPath: string
  readonly onStream: (stream: Duplex) => void
  readonly disposed: ReturnType<typeof vi.fn>
}

export async function createBridgeHarness(options?: {
  enabled?: boolean
  ownerLineage?: string
  assetVersion?: string
}) {
  const rootDir = await mkdtemp(join('/tmp', 'hvir-pb-'))
  await chmod(rootDir, 0o700)
  const localHost = new LocalHost()
  const sshHostId = asHostId('ssh:remote-a')
  const workspaceRoot = hostPath(sshHostId, '/srv/repo')
  const workspaceId = 'ws-remote-a'
  const ownerLineage = options?.ownerLineage ?? 'lineage-primary'
  let accessEnabled = options?.enabled ?? true
  let currentAsset = makeAsset(options?.assetVersion ?? 'v1')
  let connectionState: 'connected' | 'disconnected' = 'connected'
  let sshGeneration = 1
  let bindingController = new AbortController()
  const stateListeners = new Set<(state: 'connected' | 'disconnected') => void>()
  const forwards = new Map<string, ActiveForward>()
  let forwardCallCount = 0
  let nextForwardPromise: Promise<StreamLocalForward> | undefined

  const servers = new Set<Server>()
  const makeBinding = (): StreamLocalBinding => {
    const gen = `ssh-gen:${sshGeneration}`
    const controller = bindingController
    return {
      host: sshHostId,
      generation: gen,
      signal: controller.signal,
      assertCurrent: () => controller.signal.throwIfAborted(),
      forward: vi.fn(async (socket: HostPath, onStream: (stream: Duplex) => void) => {
        forwardCallCount += 1
        const pending = nextForwardPromise
        nextForwardPromise = undefined
        if (pending) await pending
        controller.signal.throwIfAborted()
        const server = createServer()
        await new Promise<void>((done, fail) => {
          server.once('error', fail)
          server.listen(socket.path, done)
        })
        servers.add(server)
        const fwdController = new AbortController()
        const disposed = vi.fn(async () => {
          fwdController.abort()
          forwards.delete(socket.path)
          servers.delete(server)
          await new Promise<void>((done) =>
            server.listening ? server.close(() => done()) : done(),
          )
        })
        forwards.set(socket.path, {
          socketPath: socket.path,
          onStream,
          disposed,
        })
        return { signal: fwdController.signal, dispose: disposed }
      }),
    }
  }

  const toLocalArg = (arg: unknown): unknown => {
    if (
      arg &&
      typeof arg === 'object' &&
      'hostId' in arg &&
      'path' in arg &&
      typeof (arg as HostPath).path === 'string' &&
      (arg as HostPath).hostId === sshHostId
    ) {
      return localPath((arg as HostPath).path)
    }
    return arg
  }
  const wrapTransfer = new Proxy(localHost.fileTransfer, {
    get(target, prop, receiver): unknown {
      const value: unknown = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]): unknown =>
        (value as (...params: unknown[]) => unknown).apply(target, args.map(toLocalArg))
    },
  })
  let currentBinding = makeBinding()
  const host = new Proxy(localHost, {
    get(target, prop, receiver): unknown {
      if (prop === 'hostId') return sshHostId
      if (prop === 'connectionState') return connectionState
      if (prop === 'streamLocal') return currentBinding
      if (prop === 'fileTransfer') return wrapTransfer
      if (prop === 'onConnectionState') {
        return (listener: (state: 'connected' | 'disconnected') => void) => {
          stateListeners.add(listener)
          return () => stateListeners.delete(listener)
        }
      }
      const value: unknown = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]): unknown =>
        (value as (...params: unknown[]) => unknown).apply(target, args.map(toLocalArg))
    },
  }) as unknown as ProjectHost

  const livePtys: ManagedPty[] = []
  const projectState: ProjectState = {
    revision: 1,
    root: workspaceRoot,
    activeProjectId: 'p1',
    activeWorkspaceId: workspaceId,
    connectionState: 'connected',
    watchTier: 'polling',
    projects: [
      {
        id: 'p1',
        displayName: 'Remote',
        registeredRoot: workspaceRoot,
        activeWorkspaceId: workspaceId,
        connectionState: 'connected',
        watchTier: 'polling',
        workspaces: [
          {
            id: workspaceId,
            root: workspaceRoot,
            name: 'Remote',
            main: true,
            closed: false,
            missing: false,
            repository: false,
            changedFiles: 0,
          },
        ],
      },
    ],
  }
  const contexts = new ExtensionContextOwner({
    projectState: () => projectState,
    observeProjects: () => () => undefined,
    sessions: { observationSnapshot: () => [], observe: () => () => undefined },
    ptys: {
      observationSnapshot: () => livePtys.map((info) => ({ info })),
      observe: () => () => undefined,
    },
  })
  const scopes = new AgentForwardScopeOwner(() => undefined)
  const lifetime = new AbortController()
  const access = new LocalAgentAccessOwner(
    () => undefined,
    () => Promise.resolve(),
    { allowed: () => ['ext-a'], writable: () => true, signal: () => lifetime.signal },
  )
  await access.configure({ enabled: accessEnabled, confirmDestructive: false })
  const activation = {
    installationId: 'ext-a',
    generation: 'gen-1',
    revision: {
      hash: 'rev-hash-1',
      manifest: {
        name: 'ExtA',
        views: [{ id: 'v1', title: 'V1', placement: 'workspace' }],
        actions: [
          {
            id: 'local-exec',
            title: 'Local Exec',
            view: 'v1',
            agents: true,
            effects: { delete: false, replace: false },
          },
        ],
      },
    },
  } as unknown as ExtensionActivation

  const invokeAction = vi.fn(
    (
      _owner: unknown,
      _act: unknown,
      _actionId: string,
      _input: unknown,
      _ctx: unknown,
      _origin: unknown,
      _auth: unknown,
      _current: () => void,
      _signal: AbortSignal,
      authority?: {
        assertCapability: (cap: string, hostId: string, ws?: string) => void
      },
    ) => {
      authority?.assertCapability('connector.execute', LOCAL_HOST_ID, workspaceId)
      return Promise.resolve({ ranOnLocal: true })
    },
  )
  const reports = new AgentReportOwner(() => undefined)
  const commands = new AgentWorkbenchCommandOwner({
    forwardScopes: scopes,
    contexts: () => contexts,
    activeInstallations: () => [activation],
    activeInstallation: (id) => (id === 'ext-a' ? activation : undefined),
    openView: () => Promise.reject(new Error('unused')),
    invokeAction,
    access,
    reports,
    presentationOwner: () => ({ id: 1, generation: 1 }),
    assertOwner: () => undefined,
    host: (id) => (id === sshHostId ? host : undefined),
    openDocument: () => undefined,
  })
  const admission = new AgentStreamAdmission((req, conn) => commands.run(req, conn))
  const cache = new RemoteClientCache()
  const lifecycle = new FakeLifecycleSource()
  const assets = vi.fn(() => Promise.resolve(currentAsset))

  const makeOwner = (
    instanceId = 'app-inst-1',
    lc: TerminalLifecycleSource = lifecycle,
  ) =>
    new RemoteAgentClientOwner(
      {
        instance: instanceId,
        enabled: () => accessEnabled,
        assets,
        admission,
        scopes,
        changed: () => undefined,
        lifecycle: lc,
        hostById: (id) => (id === sshHostId ? host : undefined),
        persistentBase: () => hostPath(sshHostId, rootDir),
      },
      cache,
    )

  let owner = makeOwner()

  async function callViaDiscovery(
    env: Readonly<Record<string, string>>,
    argv: readonly string[],
  ): Promise<{ exitStatus: number; body: Record<string, unknown> }> {
    const discPath = env.HVIR_AGENT_DISCOVERY
    if (!discPath) throw new Error('Missing HVIR_AGENT_DISCOVERY')
    const raw = await readFile(discPath, 'utf8')
    const record = JSON.parse(raw) as { endpoint: string }
    const active = forwards.get(record.endpoint)
    if (!active) throw new Error(`No active forward for ${record.endpoint}`)
    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const serverDuplex = new Duplex({
      read() {
        const chunk = clientToServer.read() as Buffer | null
        if (chunk !== null) this.push(chunk)
      },
      write(chunk, encoding, callback) {
        serverToClient.write(chunk, encoding, callback)
      },
      final(callback) {
        serverToClient.end(callback)
      },
    })
    clientToServer.on('data', (chunk: Buffer) => serverDuplex.push(chunk))
    clientToServer.on('end', () => serverDuplex.push(null))
    let output = ''
    serverToClient.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    active.onStream(serverDuplex)
    clientToServer.write(
      `${JSON.stringify({
        contract: '1.0',
        argv,
        stdin: '',
        defaults: {
          ...(env.HVIR_AGENT_WORKSPACE ? { workspace: env.HVIR_AGENT_WORKSPACE } : {}),
          ...(env.HVIR_AGENT_SESSION ? { session: env.HVIR_AGENT_SESSION } : {}),
        },
      })}\n`,
    )
    await vi.waitFor(() => expect(output.includes('\n')).toBe(true))
    const response = JSON.parse(output.trim()) as { exitStatus: number; stdout: string }
    return {
      exitStatus: response.exitStatus,
      body: JSON.parse(response.stdout) as Record<string, unknown>,
    }
  }

  function registerAttachedPty(
    terminalId: string,
    remoteIncarnation: string,
    ownerId = 1,
    ownerGeneration = 1,
    instanceId = `inst-${ownerId}-${ownerGeneration}`,
  ) {
    const idx = livePtys.findIndex((p) => p.id === terminalId)
    const info: ManagedPty = {
      instanceId,
      id: terminalId,
      ownerId,
      ownerGeneration,
      hostId: sshHostId,
      cwd: workspaceRoot,
      workspaceRoot,
      providerId: plainShellProvider.manifest.id,
      capabilities: harnessProviderCapabilities(plainShellProvider),
      pid: 1234,
      startedAt: Date.now(),
      resumed: false,
      identityStatus: 'none',
      persistent: true,
      ownerLineage,
      remoteIncarnation,
    }
    if (idx >= 0) livePtys[idx] = info
    else livePtys.push(info)
    return info
  }

  const cleanup = async () => {
    lifetime.abort()
    bindingController.abort()
    await owner.dispose()
    for (const server of [...servers]) {
      await new Promise<void>((done) =>
        server.listening ? server.close(() => done()) : done(),
      )
    }
    servers.clear()
    access.dispose()
    admission.dispose()
    reports.dispose()
    await localHost.dispose()
    await rm(rootDir, { recursive: true, force: true })
  }

  return {
    rootDir,
    sshHostId,
    workspaceRoot,
    workspaceId,
    ownerLineage,
    host,
    cache,
    scopes,
    access,
    contexts,
    lifecycle,
    assets,
    forwards,
    get owner() {
      return owner
    },
    set owner(next: RemoteAgentClientOwner) {
      owner = next
    },
    makeOwner,
    get forwardCallCount() {
      return forwardCallCount
    },
    setNextForwardPromise(promise: Promise<StreamLocalForward>) {
      nextForwardPromise = promise
    },
    setAssetVersion(version: string) {
      currentAsset = makeAsset(version)
      return currentAsset
    },
    async setAccessEnabled(next: boolean) {
      accessEnabled = next
      await access.configure({ enabled: next, confirmDestructive: false })
      if (!next) await owner.revoke()
      else owner.onAccessEnabled()
    },
    disconnect() {
      connectionState = 'disconnected'
      bindingController.abort()
      for (const listener of [...stateListeners]) listener('disconnected')
    },
    reconnect() {
      sshGeneration += 1
      bindingController = new AbortController()
      currentBinding = makeBinding()
      connectionState = 'connected'
      for (const listener of [...stateListeners]) listener('connected')
      owner.onHostConnected(host)
    },
    registerAttachedPty,
    callViaDiscovery,
    cleanup,
  }
}
