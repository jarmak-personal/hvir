import { describe, expect, it, vi } from 'vitest'

import { registerIpcHandlers, type IpcDeps } from '../src/main/ipc'
import {
  IpcAuthorityRouter,
  type IpcContractDiagnostic,
  type IpcMainRegistrationPort,
} from '../src/main/ipc/authority-router'
import type { ProjectHost } from '../src/main/project-host'
import {
  RendererOwnerRevokedError,
  type RendererResourceScopes,
} from '../src/main/renderer-resource-scopes'
import { WorkerClientDisposedError } from '../src/main/worker-host'
import { localPath, type ProjectState } from '../src/shared'

type InvokeListener = (event: Electron.IpcMainInvokeEvent, request: unknown) => unknown
type SendListener = (event: Electron.IpcMainEvent, payload: unknown) => void

class FakeIpcMain implements IpcMainRegistrationPort {
  readonly invokes = new Map<string, InvokeListener[]>()
  readonly sends = new Map<string, SendListener[]>()
  readonly removedInvokes: string[] = []
  readonly removedSends: string[] = []

  handle(channel: string, listener: InvokeListener): void {
    const listeners = this.invokes.get(channel) ?? []
    listeners.push(listener)
    this.invokes.set(channel, listeners)
  }

  removeHandler(channel: string): void {
    this.removedInvokes.push(channel)
    this.invokes.delete(channel)
  }

  on(channel: string, listener: SendListener): void {
    const listeners = this.sends.get(channel) ?? []
    listeners.push(listener)
    this.sends.set(channel, listeners)
  }

  removeListener(channel: string, listener: SendListener): void {
    this.removedSends.push(channel)
    const remaining = (this.sends.get(channel) ?? []).filter(
      (candidate) => candidate !== listener,
    )
    if (remaining.length > 0) this.sends.set(channel, remaining)
    else this.sends.delete(channel)
  }
}

const root = localPath('/project')
const owner = { id: 7, generation: 3 }

function projectState(): ProjectState {
  return {
    revision: 0,
    root,
    connectionState: 'connected',
    watchTier: 'native',
    activeProjectId: 'project-1',
    activeWorkspaceId: 'workspace-1',
    projects: [
      {
        id: 'project-1',
        registeredRoot: root,
        displayName: 'project',
        connectionState: 'connected',
        watchTier: 'native',
        activeWorkspaceId: 'workspace-1',
        workspaces: [
          {
            id: 'workspace-1',
            root,
            name: 'project',
            main: true,
            closed: false,
            missing: false,
            repository: true,
            changedFiles: 0,
          },
        ],
      },
    ],
  }
}

function fixture() {
  const projectHost = {
    hostId: root.hostId,
    connectionState: 'connected',
    watchTier: 'native',
    realpath: vi.fn((path: typeof root) => Promise.resolve(path)),
  } as unknown as ProjectHost
  const rendererResources = {
    currentIpcOwner: vi.fn(() => owner),
    assertCurrent: vi.fn(),
  } as unknown as RendererResourceScopes
  const deps = {
    rendererResources,
    recordIpcContractDiagnostic: vi.fn<(event: IpcContractDiagnostic) => void>(),
    getProjectState: () => projectState(),
    getRegisteredWorkspaceRoot: (candidate: typeof root) =>
      candidate.path === root.path && candidate.hostId === root.hostId ? root : undefined,
    getProject: () => ({ root, host: projectHost }),
    getHost: (hostId: string) => (hostId === root.hostId ? projectHost : undefined),
  } as unknown as IpcDeps
  return { deps, transport: new FakeIpcMain() }
}

function ipcEvent(destroyed = false): Electron.IpcMainInvokeEvent {
  const frame = {}
  return {
    sender: {
      id: owner.id,
      mainFrame: frame,
      isDestroyed: () => destroyed,
      send: vi.fn(),
    },
    senderFrame: frame,
  } as unknown as Electron.IpcMainInvokeEvent
}

describe('IPC shutdown quiescing and Git/extension cancellation', () => {
  it('quiesces late requests at the transport boundary without swallowing feature errors', async () => {
    const { deps, transport } = fixture()
    const router = new IpcAuthorityRouter(deps, transport)
    let rejectPending: ((error: Error) => void) | undefined
    const pendingHandler = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectPending = reject
        }),
    )
    const contextHandler = vi.fn()
    const demandHandler = vi.fn()
    const sendHandler = vi.fn()
    router.handle('project:connect-host', pendingHandler)
    router.handle('extensions:context', contextHandler)
    router.handle('extensions:demand', demandHandler)
    router.handleSend('extensions:presentation', sendHandler)

    const inFlight = transport.invokes.get('project:connect-host')?.[0]?.(ipcEvent(), {})
    expect(pendingHandler).toHaveBeenCalledOnce()

    router.beginShutdown()
    // Router transport never silently converts unrelated feature/SSH rejections.
    rejectPending?.(new Error('SSH disconnected'))
    await expect(inFlight).rejects.toThrow('SSH disconnected')

    // Late requests after shutdown begin cannot invoke or restart disposed handlers.
    expect(
      transport.invokes.get('extensions:context')?.[0]?.(ipcEvent(), undefined),
    ).toBeUndefined()
    expect(
      transport.invokes.get('extensions:demand')?.[0]?.(ipcEvent(), []),
    ).toBeUndefined()
    transport.sends.get('extensions:presentation')?.[0]?.(
      ipcEvent() as unknown as Electron.IpcMainEvent,
      {},
    )
    expect(contextHandler).not.toHaveBeenCalled()
    expect(demandHandler).not.toHaveBeenCalled()
    expect(sendHandler).not.toHaveBeenCalled()

    // Disposing after beginShutdown retains quiesced invoke stubs until released.
    router.dispose()
    expect(transport.removedInvokes).toEqual([])
    expect(
      transport.invokes.get('extensions:context')?.[0]?.(ipcEvent(), undefined),
    ).toBeUndefined()
    router.releaseShutdownHandlers()
    expect(transport.removedInvokes).toEqual([
      'project:connect-host',
      'extensions:context',
      'extensions:demand',
    ])

    // Destroyed senders settle at transport without invoking handlers.
    const activeRouter = new IpcAuthorityRouter(deps, transport)
    const activeHandler = vi.fn()
    activeRouter.handle('extensions:context', activeHandler)
    expect(
      transport.invokes.get('extensions:context')?.[0]?.(ipcEvent(true), undefined),
    ).toBeUndefined()
    expect(activeHandler).not.toHaveBeenCalled()
  })

  it('settles expected Git worker disposal and extension revocation only during shutdown', async () => {
    const { deps, transport } = fixture()
    const gitRejects: Array<(error: Error) => void> = []
    const demandRejects: Array<(error: Error) => void> = []
    const gitRequest = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          gitRejects.push(reject)
        }),
    )
    const demand = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          demandRejects.push(reject)
        }),
    )
    const router = registerIpcHandlers(
      {
        ...deps,
        gitWorker: { request: gitRequest, pid: 1, dispose: vi.fn() },
        extensions: {
          contributions: { demand },
        } as unknown as IpcDeps['extensions'],
      },
      transport,
    )

    // Normal-operation failures remain visible even for disposal error types.
    const normalGit = transport.invokes.get('git:changes')?.[0]?.(ipcEvent(), { root })
    await vi.waitFor(() => expect(gitRejects).toHaveLength(1))
    gitRejects[0]?.(new WorkerClientDisposedError())
    await expect(normalGit).rejects.toThrow('worker client disposed')

    // In-flight Git and extension requests settle cleanly once shutdown begins.
    const shutdownGit = transport.invokes.get('git:changes')?.[0]?.(ipcEvent(), { root })
    const shutdownDemand = transport.invokes.get('extensions:demand')?.[0]?.(
      ipcEvent(),
      [],
    )
    await vi.waitFor(() => {
      expect(gitRejects).toHaveLength(2)
      expect(demandRejects).toHaveLength(1)
    })
    router.beginShutdown()
    gitRejects[1]?.(new WorkerClientDisposedError())
    demandRejects[0]?.(new RendererOwnerRevokedError('Renderer owner 7 has been revoked'))
    await expect(shutdownGit).resolves.toBeUndefined()
    await expect(shutdownDemand).resolves.toBeUndefined()

    // Non-disposal Git failures still surface visibly even during shutdown.
    const bugRejects: Array<(error: Error) => void> = []
    const bugTransport = new FakeIpcMain()
    const bugRouter = registerIpcHandlers(
      {
        ...deps,
        gitWorker: {
          request: () =>
            new Promise<never>((_resolve, reject) => {
              bugRejects.push(reject)
            }),
          pid: 2,
          dispose: vi.fn(),
        },
      },
      bugTransport,
    )
    const gitBug = bugTransport.invokes.get('git:branches')?.[0]?.(ipcEvent(), { root })
    await vi.waitFor(() => expect(bugRejects).toHaveLength(1))
    bugRouter.beginShutdown()
    bugRejects[0]?.(new TypeError('unexpected programmer bug'))
    await expect(gitBug).rejects.toThrow('unexpected programmer bug')
  })
})
