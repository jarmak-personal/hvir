import { describe, expect, it, vi } from 'vitest'

import {
  ApplicationShutdownController,
  shutdownWorkbenchOperations,
  type ShutdownDiagnosticKind,
} from '../src/main/application-shutdown'

function fixture() {
  let shuttingDown = false
  let shutdownDone = false
  const events: ShutdownDiagnosticKind[] = []
  const errors: unknown[] = []
  let finishShutdown: (() => void) | undefined
  let failShutdown: ((error: Error) => void) | undefined
  const shutdown = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        shuttingDown = true
        finishShutdown = () => {
          shutdownDone = true
          resolve()
        }
        failShutdown = (error: Error) => {
          shutdownDone = true
          reject(error)
        }
      }),
  )
  const disposeDiagnostics = vi.fn(() => Promise.resolve())
  const quit = vi.fn()
  const controller = new ApplicationShutdownController({
    isShutdown: () => shutdownDone,
    isShuttingDown: () => shuttingDown,
    shutdown,
    recordEvent: (kind) => events.push(kind),
    disposeDiagnostics,
    quit,
    reportError: (message, error) => errors.push([message, error]),
  })
  return {
    controller,
    events,
    errors,
    shutdown,
    disposeDiagnostics,
    quit,
    finishShutdown: () => finishShutdown?.(),
    failShutdown: (error: Error) => failShutdown?.(error),
  }
}

describe('ApplicationShutdownController', () => {
  it('lets windows close on before-quit, then runs idempotent teardown on will-quit', async () => {
    const { controller, events, shutdown, disposeDiagnostics, quit, finishShutdown } =
      fixture()
    const firstWillQuit = { preventDefault: vi.fn() }
    const duplicateWillQuit = { preventDefault: vi.fn() }
    const finalWillQuit = { preventDefault: vi.fn() }

    expect(controller.isQuitting).toBe(false)
    expect(controller.outcome).toBe('idle')
    controller.handleBeforeQuit()
    expect(controller.isQuitting).toBe(true)

    controller.handleWillQuit(firstWillQuit)
    controller.handleWillQuit(duplicateWillQuit)
    expect(firstWillQuit.preventDefault).toHaveBeenCalledOnce()
    expect(duplicateWillQuit.preventDefault).toHaveBeenCalledOnce()
    expect(shutdown).toHaveBeenCalledOnce()
    expect(events).toEqual(['application-shutdown-starting'])

    finishShutdown()
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())

    expect(controller.outcome).toBe('completed')
    expect(events).toEqual([
      'application-shutdown-starting',
      'application-shutdown-completed',
    ])
    expect(disposeDiagnostics).toHaveBeenCalledOnce()

    controller.handleBeforeQuit()
    controller.handleWillQuit(finalWillQuit)
    expect(finalWillQuit.preventDefault).not.toHaveBeenCalled()
  })

  it('restores macOS window-close suspend semantics when a dirty window cancels quit', () => {
    const { controller } = fixture()

    controller.handleBeforeQuit()
    expect(controller.isQuitting).toBe(true)

    controller.handleQuitCancelled()
    expect(controller.isQuitting).toBe(false)
  })

  it('does not clear quitting once will-quit teardown has started', () => {
    const { controller, finishShutdown } = fixture()
    const event = { preventDefault: vi.fn() }

    controller.handleWillQuit(event)
    controller.handleQuitCancelled()
    expect(controller.isQuitting).toBe(true)
    finishShutdown()
  })

  it('records shutdown failure, disposes diagnostics, and still finishes quitting', async () => {
    const { controller, events, errors, disposeDiagnostics, quit, failShutdown } =
      fixture()
    const event = { preventDefault: vi.fn() }

    controller.handleWillQuit(event)
    failShutdown(new Error('watcher close failed'))
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())

    expect(controller.outcome).toBe('failed')
    expect(events).toEqual([
      'application-shutdown-starting',
      'application-shutdown-failed',
    ])
    expect(errors).toHaveLength(1)
    expect(disposeDiagnostics).toHaveBeenCalledOnce()
  })

  it('reports diagnostic-disposal rejection and still finishes quitting', async () => {
    const { controller, events, errors, disposeDiagnostics, quit, finishShutdown } =
      fixture()
    disposeDiagnostics.mockRejectedValueOnce(new Error('diagnostics flush failed'))
    const event = { preventDefault: vi.fn() }

    controller.handleWillQuit(event)
    finishShutdown()
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())

    expect(controller.outcome).toBe('completed')
    expect(events).toEqual([
      'application-shutdown-starting',
      'application-shutdown-completed',
    ])
    expect(errors).toEqual([
      [
        '[shutdown] diagnostics cleanup failed',
        expect.objectContaining({ message: 'diagnostics flush failed' }),
      ],
    ])
    expect(disposeDiagnostics).toHaveBeenCalledOnce()
  })

  it('marks workspace coordination disposed before disposing the Git worker during shutdown', async () => {
    const order: string[] = []
    let finishWorkspaceDispose: (() => void) | undefined
    const workspaceCoordinator = {
      dispose: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            order.push('workspace-dispose-started')
            finishWorkspaceDispose = () => {
              order.push('workspace-dispose-settled')
              resolve()
            }
          }),
      ),
    }
    const gitWorker = {
      dispose: vi.fn(() => {
        order.push('git-worker-disposed')
        finishWorkspaceDispose?.()
      }),
    }

    await shutdownWorkbenchOperations(
      {
        beginShutdown: () => {
          order.push('ipc-shutdown')
        },
      },
      {
        closeAllWindows: () => {
          order.push('windows-closed')
        },
      },
      workspaceCoordinator,
      gitWorker,
    )

    expect(order).toEqual([
      'ipc-shutdown',
      'windows-closed',
      'workspace-dispose-started',
      'git-worker-disposed',
      'workspace-dispose-settled',
    ])
  })
})
