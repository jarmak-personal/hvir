import { ipcMain } from 'electron'
import {
  EVENT_CHANNELS,
  INVOKE_CHANNELS,
  SEND_CHANNELS,
  asHostId,
  dirnameHostPath,
  hostPath,
  hostPathEquals,
  type HostPath,
  type IpcEventChannel,
  type IpcInvokeChannel,
  type IpcRequest,
  type IpcResponse,
  type IpcSendChannel,
  type IpcSendPayload,
} from '../../shared'
import type { ProjectHost } from '../project-host'
import {
  isRendererOwnerRevokedError,
  type RendererOwner,
} from '../renderer-resource-scopes'
import { isWorkerClientDisposedError } from '../worker-host'
import type {
  IpcContractDiagnostic,
  IpcProjectAuthorityPort,
  IpcRouterAuthorityPort,
} from './authority-port'
export type { IpcContractDiagnostic } from './authority-port'
import { reconstructIpcHostPath } from './host-path-authority'
import {
  OWNER_SCOPED_INVOKE_CHANNELS,
  OWNER_SCOPED_SEND_CHANNELS,
} from './authority-channel-policy'

export {
  AUTHORITY_SCOPED_INVOKE_CHANNELS,
  OWNER_SCOPED_INVOKE_CHANNELS,
  OWNER_SCOPED_SEND_CHANNELS,
} from './authority-channel-policy'
export interface IpcInvokeContext {
  readonly sender: Electron.WebContents
  readonly authority: IpcAuthority
  owner(): RendererOwner
}
export interface IpcSendContext {
  readonly sender: Electron.WebContents
  readonly authority: IpcAuthority
  owner(): RendererOwner
}
export type IpcInvokeHandler<C extends IpcInvokeChannel> = (
  req: IpcRequest<C>,
  context: IpcInvokeContext,
) => IpcResponse<C> | Promise<IpcResponse<C>>
export type IpcSendHandler<C extends IpcSendChannel> = (
  payload: IpcSendPayload<C>,
  context: IpcSendContext,
) => void
/** Narrow capability given to feature registrars; transport and lifecycle stay private. */
export interface IpcRegistrar {
  readonly authority: IpcAuthority
  handle<C extends IpcInvokeChannel>(channel: C, handler: IpcInvokeHandler<C>): void
  handleSend<C extends IpcSendChannel>(channel: C, handler: IpcSendHandler<C>): void
}
export interface IpcMainRegistrationPort {
  handle(
    channel: string,
    listener: (event: Electron.IpcMainInvokeEvent, request: unknown) => unknown,
  ): void
  removeHandler(channel: string): void
  on(
    channel: string,
    listener: (event: Electron.IpcMainEvent, payload: unknown) => void,
  ): unknown
  removeListener(
    channel: string,
    listener: (event: Electron.IpcMainEvent, payload: unknown) => void,
  ): unknown
}
const electronIpcMainPort = ipcMain as unknown as IpcMainRegistrationPort
export interface EffectiveIpcManifest {
  readonly invoke: readonly IpcInvokeChannel[]
  readonly send: readonly IpcSendChannel[]
  readonly event: readonly IpcEventChannel[]
}

export class IpcAuthorityRouter {
  readonly authority: IpcAuthority
  private readonly invokeChannels = new Set<IpcInvokeChannel>()
  private readonly invokeHandlers = new Map<
    IpcInvokeChannel,
    (request: unknown, context: IpcInvokeContext) => unknown
  >()
  private readonly sendChannels = new Set<IpcSendChannel>()
  private readonly sendListeners = new Map<
    IpcSendChannel,
    (event: Electron.IpcMainEvent, payload: unknown) => void
  >()
  private shuttingDown = false
  private disposed = false

  constructor(
    private readonly deps: IpcRouterAuthorityPort,
    private readonly transport: IpcMainRegistrationPort = electronIpcMainPort,
  ) {
    this.authority = new IpcAuthority(deps)
  }

  /** Stop admitting new renderer requests and settle expected teardown cancellations. */
  beginShutdown(): void {
    this.shuttingDown = true
  }

  handle<C extends IpcInvokeChannel>(channel: C, handler: IpcInvokeHandler<C>): void {
    this.assertCanRegister(channel, this.invokeChannels, 'invoke')
    this.invokeChannels.add(channel)
    this.invokeHandlers.set(channel, (request, context) =>
      handler(request as IpcRequest<C>, context),
    )
    const ownerScoped = includes(OWNER_SCOPED_INVOKE_CHANNELS, channel)
    this.transport.handle(channel, (event, request) => {
      if (this.shuttingDown || this.disposed || isDestroyedSender(event.sender)) {
        return undefined
      }
      const activeHandler = this.invokeHandlers.get(channel)
      if (!activeHandler) return undefined
      const startedAt = performance.now()
      try {
        assertMainFrame(event)
      } catch (error) {
        this.reportDiagnostic(channel, 'non-main-frame', startedAt)
        throw error
      }
      const result = activeHandler(
        request,
        this.context(event.sender, ownerScoped, channel, startedAt),
      )
      if (!isPromiseLike(result)) return result
      return Promise.resolve(result).catch((error: unknown) => {
        if (
          (this.shuttingDown || this.disposed || isDestroyedSender(event.sender)) &&
          isExpectedShutdownCancellation(error)
        ) {
          return undefined
        }
        throw error
      })
    })
  }

  handleSend<C extends IpcSendChannel>(channel: C, handler: IpcSendHandler<C>): void {
    this.assertCanRegister(channel, this.sendChannels, 'send')
    this.sendChannels.add(channel)
    const ownerScoped = includes(OWNER_SCOPED_SEND_CHANNELS, channel)
    const listener = (event: Electron.IpcMainEvent, payload: unknown): void => {
      if (this.shuttingDown || isDestroyedSender(event.sender)) return
      const startedAt = performance.now()
      try {
        assertMainFrame(event)
      } catch (reason) {
        this.reportDiagnostic(channel, 'non-main-frame', startedAt)
        console.warn(
          `[ipc] ignored invalid ${channel} message: ${reason instanceof Error ? reason.message : String(reason)}`,
        )
        return
      }
      try {
        handler(
          payload as IpcSendPayload<C>,
          this.context(event.sender, ownerScoped, channel, startedAt),
        )
      } catch (reason) {
        console.warn(
          `[ipc] ignored invalid ${channel} message: ${reason instanceof Error ? reason.message : String(reason)}`,
        )
      }
    }
    this.sendListeners.set(channel, listener)
    this.transport.on(channel, listener)
  }

  assertComplete(): void {
    assertExactChannels('invoke', INVOKE_CHANNELS, this.invokeChannels)
    assertExactChannels('send', SEND_CHANNELS, this.sendChannels)
  }

  effectiveManifest(): EffectiveIpcManifest {
    return {
      invoke: [...this.invokeChannels],
      send: [...this.sendChannels],
      event: EVENT_CHANNELS,
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.invokeHandlers.clear()
    // When shutdown was entered explicitly, retain the quiesced invoke stubs
    // until process exit so already-queued Mojo invokes do not log missing
    // handler errors while remaining services finish disposing.
    if (!this.shuttingDown) {
      for (const channel of this.invokeChannels) this.transport.removeHandler(channel)
    }
    for (const [channel, listener] of this.sendListeners) {
      this.transport.removeListener(channel, listener)
    }
    this.invokeChannels.clear()
    this.sendChannels.clear()
    this.sendListeners.clear()
  }

  private context(
    sender: Electron.WebContents,
    ownerScoped: boolean,
    channel: IpcInvokeChannel | IpcSendChannel,
    startedAt: number,
  ): IpcInvokeContext & IpcSendContext {
    let owner: RendererOwner | undefined
    return {
      sender,
      authority: this.authority,
      owner: () => {
        if (!ownerScoped) throw new Error('IPC channel is not owner-scoped')
        try {
          owner ??= this.deps.rendererResources.currentIpcOwner(sender.id)
          this.deps.rendererResources.assertCurrent(owner)
          return owner
        } catch (error) {
          this.reportDiagnostic(channel, 'renderer-revoked', startedAt)
          throw error
        }
      },
    }
  }

  private reportDiagnostic(
    channel: IpcContractDiagnostic['channel'],
    outcome: IpcContractDiagnostic['outcome'],
    startedAt: number,
  ): void {
    try {
      this.deps.recordIpcContractDiagnostic({
        channel,
        outcome,
        timing: timingBucket(performance.now() - startedAt),
      })
    } catch {
      // Diagnostics is a droppable observer and never owns IPC behavior.
    }
  }

  private assertCanRegister<C extends IpcInvokeChannel | IpcSendChannel>(
    channel: C,
    registered: ReadonlySet<C>,
    direction: 'invoke' | 'send',
  ): void {
    if (this.disposed) throw new Error('IPC authority router is disposed')
    const declared = direction === 'invoke' ? INVOKE_CHANNELS : SEND_CHANNELS
    if (!(declared as readonly string[]).includes(channel)) {
      throw new Error(`Cannot register undeclared ${direction} channel '${channel}'`)
    }
    if (registered.has(channel)) {
      throw new Error(`IPC ${direction} channel '${channel}' is already registered`)
    }
  }
}

function timingBucket(elapsedMs: number): IpcContractDiagnostic['timing'] {
  if (elapsedMs < 1) return 'under-1ms'
  if (elapsedMs < 10) return 'under-10ms'
  return '10ms-or-more'
}

export class IpcAuthority {
  private readonly canonicalRoots = new WeakMap<
    ProjectHost,
    Map<string, Promise<HostPath>>
  >()

  constructor(private readonly deps: IpcProjectAuthorityPort) {}

  workspaceRoot(candidate: HostPath): HostPath {
    if (
      !candidate ||
      typeof candidate.hostId !== 'string' ||
      typeof candidate.path !== 'string'
    ) {
      throw new Error('Workspace belongs to another project or is no longer registered')
    }
    const decoded = hostPath(asHostId(candidate.hostId), candidate.path)
    const root = this.deps.getRegisteredWorkspaceRoot(decoded)
    if (!root || !hostPathEquals(decoded, root)) {
      throw new Error('Workspace belongs to another project or is no longer registered')
    }
    return root
  }

  reconstructHostPath(candidate: HostPath): HostPath {
    return reconstructIpcHostPath(candidate)
  }

  projectRoot(workspaceRoot: HostPath): HostPath {
    const project = this.deps
      .getProjectState()
      .projects.find((candidate) =>
        candidate.workspaces.some((workspace) =>
          hostPathEquals(workspace.root, workspaceRoot),
        ),
      )
    if (!project) throw new Error('Workspace does not belong to a registered project')
    return project.registeredRoot
  }

  worktreeRoots(root: HostPath): readonly HostPath[] {
    const project = this.deps
      .getProjectState()
      .projects.find((candidate) =>
        candidate.workspaces.some((workspace) => hostPathEquals(workspace.root, root)),
      )
    return (
      project?.workspaces
        .filter((workspace) => !workspace.missing)
        .map((workspace) => workspace.root) ?? []
    )
  }

  activeProject(): { readonly host: ProjectHost; readonly root: HostPath } {
    return this.deps.getProject()
  }

  assertActiveWorkspace(candidate: HostPath): HostPath {
    const active = this.deps.getProject().root
    if (!hostPathEquals(candidate, active)) {
      throw new Error('Watch interests do not belong to the active workspace')
    }
    return active
  }

  async canonicalHostPath(
    candidate: HostPath,
    expectedHostId: string,
    host: ProjectHost,
  ): Promise<HostPath> {
    if (
      !candidate ||
      typeof candidate.hostId !== 'string' ||
      typeof candidate.path !== 'string' ||
      candidate.hostId !== expectedHostId ||
      !candidate.path.startsWith('/')
    ) {
      throw new Error('Invalid host-qualified harness path')
    }
    return host.realpath(hostPath(asHostId(candidate.hostId), candidate.path))
  }

  /** Cache canonical root identity for path authority; eligibility stays with the caller. */
  canonicalRoot(root: HostPath, host: ProjectHost): Promise<HostPath> {
    let roots = this.canonicalRoots.get(host)
    if (!roots) {
      roots = new Map()
      this.canonicalRoots.set(host, roots)
    }
    const rootKey = `${root.hostId}:${root.path}`
    let canonicalRootPromise = roots.get(rootKey)
    if (!canonicalRootPromise) {
      canonicalRootPromise = host.realpath(root)
      roots.set(rootKey, canonicalRootPromise)
      void canonicalRootPromise.catch(() => roots?.delete(rootKey))
    }
    return canonicalRootPromise
  }

  /** Rebuild the opaque path at the IPC trust boundary and keep it in-project. */
  async projectPath(
    candidate: HostPath,
    root?: HostPath,
    host?: ProjectHost,
    options: {
      readonly allowMissingLeaf?: boolean
      readonly returnCanonical?: boolean
    } = {},
  ): Promise<HostPath> {
    const active = this.deps.getProject()
    const projectRoot = root ?? active.root
    const projectHost = host ?? active.host
    if (
      !candidate ||
      typeof candidate.path !== 'string' ||
      typeof candidate.hostId !== 'string'
    ) {
      throw new Error('Invalid host-qualified path')
    }
    const decoded = hostPath(asHostId(candidate.hostId), candidate.path)
    if (decoded.hostId !== projectRoot.hostId) {
      throw new Error('Path belongs to another host')
    }
    const prefix = projectRoot.path === '/' ? '/' : `${projectRoot.path}/`
    if (decoded.path !== projectRoot.path && !decoded.path.startsWith(prefix)) {
      throw new Error('Path escapes the project root')
    }
    const canonicalRoot = await this.canonicalRoot(projectRoot, projectHost)
    let canonicalPath: HostPath
    try {
      canonicalPath = await projectHost.realpath(decoded)
    } catch (reason) {
      if (!options.allowMissingLeaf || !isMissingPathError(reason)) throw reason
      let ancestor = dirnameHostPath(decoded)
      for (;;) {
        try {
          canonicalPath = await projectHost.realpath(ancestor)
          break
        } catch (ancestorReason) {
          if (!isMissingPathError(ancestorReason) || ancestor.path === projectRoot.path) {
            throw ancestorReason
          }
          const parent = dirnameHostPath(ancestor)
          if (parent.path === ancestor.path || !isLexicallyInside(parent, projectRoot)) {
            throw reason
          }
          ancestor = parent
        }
      }
    }
    const canonicalPrefix = canonicalRoot.path === '/' ? '/' : `${canonicalRoot.path}/`
    if (
      canonicalPath.path !== canonicalRoot.path &&
      !canonicalPath.path.startsWith(canonicalPrefix)
    ) {
      throw new Error('Path escapes the project root through a symlink')
    }
    return options.returnCanonical ? canonicalPath : decoded
  }
}
function assertMainFrame(
  event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
): void {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('IPC is available only to the workbench main frame')
  }
}
function assertExactChannels<C extends string>(
  direction: string,
  expected: readonly C[],
  actual: ReadonlySet<C>,
): void {
  const missing = expected.filter((channel) => !actual.has(channel))
  const extra = [...actual].filter((channel) => !expected.includes(channel))
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `IPC ${direction} manifest mismatch (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'})`,
    )
  }
}

function includes<C extends string>(
  channels: readonly C[],
  channel: string,
): channel is C {
  return (channels as readonly string[]).includes(channel)
}

function isLexicallyInside(candidate: HostPath, root: HostPath): boolean {
  const prefix = root.path === '/' ? '/' : `${root.path}/`
  return candidate.path === root.path || candidate.path.startsWith(prefix)
}

function isMissingPathError(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false
  const code = (reason as { code?: unknown }).code
  const message = reason instanceof Error ? reason.message : ''
  return code === 'ENOENT' || code === 2 || /no such file|not found/i.test(message)
}

const EXPECTED_SHUTDOWN_ERROR_MESSAGES = new Set([
  'Extensions have stopped',
  'Extensions are unavailable',
  'Extension state write ownership was revoked',
  'Extension activation was revoked',
  'Extension action context was revoked',
  'Action context was revoked',
  'Updater demand was revoked',
  'Native approvals ended',
  'Local host disposed during buffered exec',
  'Project host catalog is disposed',
  'SSH file operation was disposed',
  'SSH host is disconnected; reconnect explicitly before retrying',
  'SSH disconnected',
])

function isExpectedShutdownCancellation(error: unknown): boolean {
  if (isWorkerClientDisposedError(error) || isRendererOwnerRevokedError(error)) {
    return true
  }
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || EXPECTED_SHUTDOWN_ERROR_MESSAGES.has(error.message))
  )
}

function isDestroyedSender(sender: Electron.WebContents | undefined): boolean {
  return Boolean(
    sender && typeof sender.isDestroyed === 'function' && sender.isDestroyed(),
  )
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  )
}
