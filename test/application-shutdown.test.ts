import { describe, expect, it, vi } from 'vitest'

import {
  ApplicationShutdownController,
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

    expect(events).toEqual([
      'application-shutdown-starting',
      'application-shutdown-failed',
    ])
    expect(errors).toHaveLength(1)
    expect(disposeDiagnostics).toHaveBeenCalledOnce()
  })
})
