export type ShutdownDiagnosticKind =
  | 'application-shutdown-starting'
  | 'application-shutdown-completed'
  | 'application-shutdown-failed'

export interface ApplicationShutdownPorts {
  readonly isShutdown: () => boolean
  readonly isShuttingDown: () => boolean
  readonly shutdown: () => Promise<void>
  readonly recordEvent: (kind: ShutdownDiagnosticKind) => void
  readonly disposeDiagnostics: () => Promise<void>
  readonly quit: () => void
  readonly reportError?: (message: string, error: unknown) => void
}

export interface WorkbenchSuspendTargets {
  readonly workspaceCoordinator: {
    stopWatch(): Promise<void>
    settle(): Promise<void>
  } | null
  readonly projectRegistry: {
    state(): {
      readonly projects: readonly {
        readonly workspaces: readonly { readonly root: import('../shared').HostPath }[]
      }[]
    }
  } | null
  readonly rendererScopes: {
    revokeWorkspace(root: import('../shared').HostPath): Promise<void>
  }
  readonly ptySupervisor: { disposeSessions(): void } | null
  readonly htmlPreviews: { clear(): void }
  readonly webPaneRoutes: { closeAll(): Promise<void> }
  readonly sshPrompter: { cancelAll(): void } | null
  readonly terminalSessionRegistry: { flush(): Promise<void> } | null
  readonly harnessProfileStore: { flush(): Promise<void> } | null
  readonly documentReview: { flush(): Promise<void> } | null
  readonly hostCatalog: { disconnectSshHosts(): Promise<void> } | null
}

/** Suspend live workbench sessions when the last macOS window closes without quitting. */
export async function suspendWorkbenchOperations(
  targets: WorkbenchSuspendTargets,
): Promise<void> {
  await targets.workspaceCoordinator?.stopWatch()
  await targets.workspaceCoordinator?.settle()
  const roots =
    targets.projectRegistry
      ?.state()
      .projects.flatMap((project) =>
        project.workspaces.map((workspace) => workspace.root),
      ) ?? []
  await Promise.all(roots.map((root) => targets.rendererScopes.revokeWorkspace(root)))
  targets.ptySupervisor?.disposeSessions()
  targets.htmlPreviews.clear()
  await targets.webPaneRoutes
    .closeAll()
    .catch((error) => console.error('[web-pane] suspend cleanup failed', error))
  targets.sshPrompter?.cancelAll()
  await targets.terminalSessionRegistry?.flush()
  await targets.harnessProfileStore?.flush()
  await targets.documentReview?.flush()
  await targets.hostCatalog?.disconnectSshHosts()
}

export interface WorkbenchShutdownTargets {
  readonly ipcRouter: { beginShutdown(): void } | null
  readonly windowManager: { closeAllWindows(): void }
  readonly workspaceCoordinator: { dispose(): Promise<void> } | null
  readonly gitWorker: { dispose(): void } | null
  readonly reportError?: (message: string, error: unknown) => void
}

/**
 * Quiesce IPC, close any remaining windows, mark workspace coordination disposed
 * before cancelling pending Git worker requests, then await workspace settlement.
 */
export async function shutdownWorkbenchOperations(
  ipcRouter: WorkbenchShutdownTargets['ipcRouter'],
  windowManager: WorkbenchShutdownTargets['windowManager'],
  workspaceCoordinator: WorkbenchShutdownTargets['workspaceCoordinator'],
  gitWorker: WorkbenchShutdownTargets['gitWorker'],
  reportError?: WorkbenchShutdownTargets['reportError'],
): Promise<void> {
  ipcRouter?.beginShutdown()
  windowManager.closeAllWindows()
  const disposing = workspaceCoordinator?.dispose().catch((error) => {
    if (reportError) {
      reportError('[shutdown] workspace cleanup failed', error)
    } else {
      console.error('[shutdown] workspace cleanup failed', error)
    }
  })
  gitWorker?.dispose()
  await disposing
}

export function attachApplicationShutdown(
  target: {
    on(event: 'before-quit', listener: () => void): unknown
    on(event: 'will-quit', listener: (event: { preventDefault(): void }) => void): unknown
    quit(): void
  },
  runtime: {
    readonly isShutdown: boolean
    readonly isShuttingDown: boolean
    shutdown(): Promise<void>
  },
  diagnostics: {
    recordApplication(kind: ShutdownDiagnosticKind): void
    dispose(): Promise<void>
  },
): ApplicationShutdownController {
  return new ApplicationShutdownController({
    isShutdown: () => runtime.isShutdown,
    isShuttingDown: () => runtime.isShuttingDown,
    shutdown: () => runtime.shutdown(),
    recordEvent: (kind) => diagnostics.recordApplication(kind),
    disposeDiagnostics: () => diagnostics.dispose(),
    quit: () => target.quit(),
  }).attach(target)
}

/** Coordinates Electron's before-quit / will-quit sequence with workbench shutdown. */
export class ApplicationShutdownController {
  private quitRequested = false
  private lastOutcome: 'idle' | 'completed' | 'failed' = 'idle'

  constructor(private readonly ports: ApplicationShutdownPorts) {}

  get isQuitting(): boolean {
    return this.quitRequested || this.ports.isShuttingDown()
  }

  get outcome(): 'idle' | 'completed' | 'failed' {
    return this.lastOutcome
  }

  /** Bind Electron's quit lifecycle events to this controller. */
  attach(target: {
    on(event: 'before-quit', listener: () => void): unknown
    on(event: 'will-quit', listener: (event: { preventDefault(): void }) => void): unknown
  }): this {
    target.on('before-quit', () => this.handleBeforeQuit())
    target.on('will-quit', (event) => this.handleWillQuit(event))
    return this
  }

  /** Let Electron close windows cleanly before teardown; skip macOS suspend while quitting. */
  handleBeforeQuit(): void {
    if (this.ports.isShutdown()) return
    this.quitRequested = true
  }

  /** Restore macOS window-close suspend behavior when a dirty window cancels quit. */
  handleQuitCancelled(): void {
    if (!this.ports.isShuttingDown()) this.quitRequested = false
  }

  /** Run idempotent workbench teardown after windows close, then complete application exit. */
  handleWillQuit(event: { preventDefault(): void }): void {
    if (this.ports.isShutdown()) return
    event.preventDefault()
    if (this.ports.isShuttingDown()) return
    this.quitRequested = true
    this.ports.recordEvent('application-shutdown-starting')
    void this.ports
      .shutdown()
      .then(() => {
        this.lastOutcome = 'completed'
        this.ports.recordEvent('application-shutdown-completed')
      })
      .catch((error) => {
        this.lastOutcome = 'failed'
        this.ports.recordEvent('application-shutdown-failed')
        if (this.ports.reportError) {
          this.ports.reportError('[shutdown] workbench cleanup failed', error)
        } else {
          console.error('[shutdown] workbench cleanup failed', error)
        }
      })
      .finally(async () => {
        try {
          await this.ports.disposeDiagnostics()
        } catch (error) {
          if (this.ports.reportError) {
            this.ports.reportError('[shutdown] diagnostics cleanup failed', error)
          } else {
            console.error('[shutdown] diagnostics cleanup failed', error)
          }
        } finally {
          this.ports.quit()
        }
      })
  }
}
