// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'

import { TerminalRuntimeRegistry } from '../src/renderer/src/terminal/terminal-runtime-registry'
import {
  asSessionsPtyHandle,
  asSessionsTerminalHandle,
  asSessionsWorkspaceRuntimeId,
} from '../src/shared'
import { terminalLifecycleRuntimeOptions } from './fixtures/terminal-lifecycle-runtime-options'
import { paneState } from './fixtures/terminal-pane'

vi.mock(
  '../src/renderer/src/terminal/terminal-pane-factory',
  () => import('./fixtures/terminal-pane'),
)

describe('TerminalSessionsSurfaceOwner', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    Reflect.deleteProperty(window, 'hvir')
    document.body.replaceChildren()
    paneState.instances.splice(0)
  })

  it('retains the exact surface, focus, and input owner across a projection revision', async () => {
    vi.useFakeTimers()
    const send = vi.fn()
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke: vi.fn(() =>
          Promise.resolve({
            outcome: 'started' as const,
            id: 'terminal-1',
            instanceId: 'instance-1',
            pid: 4321,
            resumed: false,
            reattached: false,
            harnessSessionId: undefined,
            identityStatus: 'unsupported' as const,
            capabilities: {
              sessionIdentity: 'none' as const,
              exactResume: false,
              contextPresentation: 'none' as const,
            },
          }),
        ),
        send,
        on: vi.fn(() => () => undefined),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const options = terminalLifecycleRuntimeOptions()
    const runtime = registry.acquire(options)
    const workspace = document.createElement('div')
    const detail = document.createElement('div')
    document.body.append(workspace, detail)
    runtime.attach(workspace)
    await vi.runAllTimersAsync()
    await Promise.resolve()
    const surface = workspace.querySelector('.terminal-engine-host')
    const acquisition = registry.acquireSessionsSurface({
      handle: asSessionsTerminalHandle('terminal-1'),
      workspaceRuntimeId: asSessionsWorkspaceRuntimeId('workspace-runtime'),
      livePty: {
        handle: asSessionsPtyHandle('instance-1'),
        rendererOwnerId: 7,
        rendererGeneration: 2,
      },
      demandGeneration: 1,
      projectionRevision: 4,
      sourceRevision: 8,
    })
    expect(acquisition.outcome).toBe('acquired')
    if (acquisition.outcome !== 'acquired') throw new Error('Expected surface lease')
    const lease = acquisition.lease
    expect(lease.attach(detail)).toBe(true)
    expect(lease.focus(detail)).toBe(true)
    send.mockClear()
    vi.mocked(options.onFocus).mockClear()

    expect(
      lease.renew({
        handle: asSessionsTerminalHandle('terminal-1'),
        workspaceRuntimeId: asSessionsWorkspaceRuntimeId('workspace-runtime'),
        livePty: {
          handle: asSessionsPtyHandle('instance-1'),
          rendererOwnerId: 7,
          rendererGeneration: 2,
        },
        demandGeneration: 1,
        projectionRevision: 5,
        sourceRevision: 9,
      }),
    ).toBe(true)
    expect(
      lease.renew({
        handle: asSessionsTerminalHandle('terminal-1'),
        workspaceRuntimeId: asSessionsWorkspaceRuntimeId('workspace-replaced'),
        livePty: {
          handle: asSessionsPtyHandle('instance-1'),
          rendererOwnerId: 7,
          rendererGeneration: 2,
        },
        demandGeneration: 1,
        projectionRevision: 6,
        sourceRevision: 10,
      }),
    ).toBe(false)
    expect(detail.querySelector('.terminal-engine-host')).toBe(surface)
    expect(options.onFocus).not.toHaveBeenCalled()
    const onInput = vi.fn()
    runtime.update({ ...options, onInput })
    paneState.instances[0]!.emitInput('input after unrelated revision')
    expect(options.onInput).not.toHaveBeenCalled()
    expect(onInput).toHaveBeenCalledExactlyOnceWith('input after unrelated revision')
    expect(send).not.toHaveBeenCalled()
    registry.dispose()
  })
})
