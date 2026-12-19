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

  constructor(private readonly ports: ApplicationShutdownPorts) {}

  get isQuitting(): boolean {
    return this.quitRequested || this.ports.isShuttingDown()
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
      .then(() => this.ports.recordEvent('application-shutdown-completed'))
      .catch((error) => {
        this.ports.recordEvent('application-shutdown-failed')
        if (this.ports.reportError) {
          this.ports.reportError('[shutdown] workbench cleanup failed', error)
        } else {
          console.error('[shutdown] workbench cleanup failed', error)
        }
      })
      .finally(async () => {
        await this.ports.disposeDiagnostics()
        this.ports.quit()
      })
  }
}
