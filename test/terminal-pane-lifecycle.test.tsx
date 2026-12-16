// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TerminalView } from '../src/renderer/src/terminal/TerminalView'
import type { TerminalRuntimeOptions } from '../src/renderer/src/terminal/terminal-runtime-options'
import { TerminalRuntimeRegistry } from '../src/renderer/src/terminal/terminal-runtime-registry'
import {
  asSessionsPtyHandle,
  asSessionsTerminalHandle,
  asSessionsWorkspaceRuntimeId,
} from '../src/shared'
import { runtimeOptions } from './fixtures/terminal-lifecycle-runtime-options'
import { paneState } from './fixtures/terminal-pane'

vi.mock(
  '../src/renderer/src/terminal/terminal-pane-factory',
  () => import('./fixtures/terminal-pane'),
)
describe('TerminalPane lifecycle', () => {
  beforeEach(() => {
    paneState.instances.splice(0)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        disconnect(): void {}
      },
    )
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(window, 'hvir')
    document.body.replaceChildren()
  })
  it('follows React presentation independently from keyboard focus', async () => {
    const invoke = vi.fn(() =>
      Promise.resolve({
        outcome: 'started' as const,
        id: 'terminal-1',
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
    )
    const send = vi.fn()
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send,
        on: vi.fn(() => () => undefined),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)

    act(() => {
      root.render(
        <TerminalView
          {...runtimeOptions()}
          active={false}
          slot="primary"
          visible={false}
          themeOverride="app"
          runtimes={registry}
        />,
      )
    })
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    })
    const state = paneState.instances[0]!
    expect(state.appearances.at(-1)?.cursorBlink).toBe('terminal')

    act(() => {
      root.render(
        <TerminalView
          {...runtimeOptions()}
          active={false}
          slot="primary"
          visible
          themeOverride="app"
          runtimes={registry}
        />,
      )
    })
    expect(state.appearances.at(-1)?.cursorBlink).toBe('terminal')

    act(() => {
      root.render(
        <TerminalView
          {...runtimeOptions()}
          active={false}
          slot="primary"
          visible={false}
          themeOverride="app"
          runtimes={registry}
        />,
      )
    })
    expect(state.appearances.at(-1)?.cursorBlink).toBe('terminal')
    expect(invoke).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalledWith('pty:kill', expect.anything())

    act(() => {
      root.unmount()
      registry.dispose()
    })
  })

  it('updates typography on the retained surface without a renderer-side PTY resize', async () => {
    const invoke = vi.fn(() =>
      Promise.resolve({
        outcome: 'started' as const,
        id: 'terminal-1',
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
    )
    const send = vi.fn()
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send,
        on: vi.fn(() => () => undefined),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const render = (fontSize: number) => (
      <TerminalView
        {...runtimeOptions()}
        typography={{ fontFamily: 'Example Mono, monospace', fontSize }}
        slot="primary"
        visible
        themeOverride="app"
        runtimes={registry}
      />
    )

    act(() => root.render(render(13)))
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    })
    const state = paneState.instances[0]!
    const surface = host.querySelector<HTMLElement>('.terminal-engine-host')!
    const canvas = surface.querySelector('canvas')
    Object.defineProperties(surface, {
      clientWidth: { configurable: true, value: 800 },
      clientHeight: { configurable: true, value: 320 },
    })

    act(() => root.render(render(18)))
    await act(async () => {
      await settleTerminalFit(180)
    })

    expect(host.querySelector('.terminal-engine-host')).toBe(surface)
    expect(surface.querySelector('canvas')).toBe(canvas)
    expect(state.disposed).toBe(false)
    expect(state.appearances.at(-1)).toMatchObject({
      fontFamily: 'Example Mono, monospace',
      fontSize: 18,
    })
    expect(send).not.toHaveBeenCalledWith('pty:resize', expect.anything())
    expect(send).not.toHaveBeenCalledWith('pty:kill', expect.anything())

    act(() => {
      root.unmount()
      registry.dispose()
    })
  })

  it('retains a live pane and output route while its workspace view is absent', async () => {
    const onOutput = vi.fn()
    let emitData: ((event: { id: string; data: string }) => void) | undefined
    const invoke = vi.fn(() =>
      Promise.resolve({
        outcome: 'started' as const,
        id: 'terminal-1',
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
    )
    const send = vi.fn()
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send,
        on: vi.fn((channel: string, listener: typeof emitData) => {
          if (channel === 'pty:data') emitData = listener
          return () => undefined
        }),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const render = (
      presented: boolean,
      connectionState: TerminalRuntimeOptions['connectionState'] = 'connected',
    ) => (
      <TerminalView
        {...runtimeOptions()}
        onOutput={onOutput}
        active={presented}
        slot="primary"
        presented={presented}
        visible={presented}
        connectionState={connectionState}
        themeOverride="app"
        runtimes={registry}
      />
    )

    act(() => root.render(render(true)))
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    })
    const state = paneState.instances[0]!
    const surface = host.querySelector('.terminal-engine-host')

    act(() => root.render(render(false)))
    expect(host.querySelector('.terminal-panel')).toBeNull()
    expect(state.disposed).toBe(false)
    expect(send).not.toHaveBeenCalledWith('pty:kill', expect.anything())

    act(() => {
      emitData?.({ id: 'terminal-1', data: 'background output' })
    })
    await vi.waitFor(() => expect(onOutput).toHaveBeenCalledOnce())

    act(() => root.render(render(false, 'disconnected')))
    expect(state.disposed).toBe(true)
    expect(send).not.toHaveBeenCalledWith('pty:kill', expect.anything())

    act(() => root.render(render(false, 'connected')))
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
    })
    expect(paneState.instances[1]?.disposed).toBe(false)
    act(() => {
      emitData?.({ id: 'terminal-1', data: 'reconnected background output' })
    })
    await vi.waitFor(() => expect(onOutput).toHaveBeenCalledTimes(2))

    act(() => root.render(render(true)))
    expect(host.querySelector('.terminal-engine-host')).not.toBe(surface)
    expect(paneState.instances).toHaveLength(2)
    expect(invoke).toHaveBeenCalledTimes(2)

    act(() => {
      root.unmount()
      registry.dispose()
    })
  })

  it('retains the live terminal surface and event route across a control reconnect', async () => {
    const onOutput = vi.fn()
    const invoke = vi.fn(() =>
      Promise.resolve({
        outcome: 'started' as const,
        id: 'terminal-1',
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
    )
    const send = vi.fn()
    const events = new Map<string, (event: never) => void>()
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send,
        on: vi.fn((channel: string, listener: (event: never) => void) => {
          events.set(channel, listener)
          return () => events.delete(channel)
        }),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const render = (connectionState: TerminalRuntimeOptions['connectionState']) => (
      <TerminalView
        {...runtimeOptions()}
        onOutput={onOutput}
        supportsResume={false}
        harnessSessionId={undefined}
        resumeOnStart={false}
        connectionState={connectionState}
        slot="primary"
        visible
        themeOverride="app"
        runtimes={registry}
      />
    )

    act(() => root.render(render('connected')))
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    })
    const state = paneState.instances[0]!
    const surface = host.querySelector('.terminal-engine-host')

    act(() => root.render(render('reconnecting')))
    expect(state.disposed).toBe(false)
    expect(host.querySelector('.terminal-engine-host')).toBe(surface)
    expect(invoke).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalledWith('pty:kill', expect.anything())

    act(() => {
      events.get('pty:data')?.({
        id: 'terminal-1',
        data: 'output during reconnect',
      } as never)
    })
    await vi.waitFor(() => expect(onOutput).toHaveBeenCalledOnce())

    act(() => root.render(render('connected')))
    expect(host.querySelector('.terminal-engine-host')).toBe(surface)
    expect(invoke).toHaveBeenCalledOnce()

    act(() => root.render(render('reconnecting')))
    act(() => {
      events.get('pty:exit')?.({
        id: 'terminal-1',
        exitCode: 255,
      } as never)
      events.get('pty:exit')?.({
        id: 'terminal-1',
        exitCode: 255,
      } as never)
    })
    act(() => root.render(render('connected')))
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
    })
    expect(state.disposed).toBe(true)
    expect(paneState.instances).toHaveLength(2)
    expect(host.querySelectorAll('.terminal-engine-host')).toHaveLength(1)

    act(() => root.render(render('disconnected')))
    expect(paneState.instances[1]?.disposed).toBe(true)
    expect(host.querySelectorAll('.terminal-engine-host')).toHaveLength(0)
    expect(
      host.querySelector('.terminal-panel')?.getAttribute('data-terminal-status'),
    ).toBe('disconnected')

    act(() => {
      root.unmount()
      registry.dispose()
    })
  })

  it('retries unavailable resume without removing the React-owned container', async () => {
    const invoke = vi.fn(() =>
      Promise.resolve({
        outcome: 'resume-unavailable' as const,
        reason: 'artifact-missing' as const,
      }),
    )
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        on: vi.fn(() => () => undefined),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => {
      root.render(
        <TerminalView
          {...runtimeOptions()}
          slot="primary"
          visible
          themeOverride="app"
          runtimes={registry}
        />,
      )
    })
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
      await Promise.resolve()
    })
    expect(host.querySelector('.terminal-start-fresh')?.textContent).toBe('Start fresh')
    expect(host.querySelector('.terminal-restart')?.textContent).toBe('Retry recovery')
    const container = host.querySelector('.terminal-container')
    const firstSurface = container?.querySelector('.terminal-engine-host')

    await act(async () => {
      host.querySelector<HTMLButtonElement>('.terminal-restart')?.click()
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
      await Promise.resolve()
    })
    expect(host.querySelector('.terminal-restart')?.textContent).toBe('Retry recovery')
    expect(container?.isConnected).toBe(true)
    expect(host.querySelector('.terminal-container')).toBe(container)
    expect(container?.querySelector('.terminal-engine-host')).not.toBe(firstSurface)

    act(() => {
      root.unmount()
      registry.dispose()
    })
    Reflect.deleteProperty(window, 'hvir')
  })

  it('hands a retained runtime between React owners while hidden', async () => {
    const invoke = vi.fn(() =>
      Promise.resolve({
        outcome: 'started' as const,
        id: 'terminal-1',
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
    )
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        on: vi.fn(() => () => undefined),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const renderOwner = (owner: string) => (
      <TerminalView
        key={owner}
        {...runtimeOptions()}
        slot="primary"
        visible
        themeOverride="app"
        runtimes={registry}
      />
    )

    act(() => root.render(renderOwner('source')))
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    })
    const state = paneState.instances[0]!

    await act(async () => {
      await settleTerminalFit()
      root.render(renderOwner('target'))
      await Promise.resolve()
    })
    await settleTerminalFit()

    expect(state.presentationPausedValues).toEqual([true, false, true, false])
    expect(host.querySelectorAll('.terminal-engine-host')).toHaveLength(1)

    act(() => {
      root.unmount()
      registry.dispose()
    })
  })

  it('orders retained attachment, detachment, and focus through the current owner', async () => {
    const invoke = vi.fn(() =>
      Promise.resolve({
        outcome: 'started' as const,
        id: 'terminal-1',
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
    )
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        on: vi.fn(() => () => undefined),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const options = runtimeOptions()
    const runtime = registry.acquire(options)
    const first = document.createElement('div')
    const second = document.createElement('div')
    const third = document.createElement('div')
    document.body.append(first, second, third)

    runtime.attach(first)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    await settleTerminalFit()
    const state = paneState.instances[0]!
    const surface = first.querySelector('.terminal-engine-host')
    expect(state.presentationPausedValues).toEqual([true, false])
    expect(deliveryPresentation(first)).toBe('visible')

    // New-owner attachment may run before stale old-owner cleanup.
    runtime.attach(second)
    runtime.detach(first)
    await settleTerminalFit()
    expect(second.querySelector('.terminal-engine-host')).toBe(surface)
    expect(state.presentationPausedValues).toEqual([true, false, true, false])
    expect(deliveryPresentation(second)).toBe('visible')

    runtime.attach(second)
    runtime.detach(first)
    expect(state.presentationPausedValues).toEqual([true, false, true, false])

    // Old-owner cleanup may also run before the replacement attaches.
    runtime.detach(second)
    runtime.detach(second)
    const focusCallsWhileAttached = state.focusCalls
    const focusEventsWhileAttached = vi.mocked(options.onFocus).mock.calls.length
    runtime.focus()
    runtime.synchronizeLifecycle()
    expect(state.presentationPausedValues).toEqual([true, false, true, false, true])
    expect(deliveryPresentation(second)).toBe('hidden')
    expect(state.focusCalls).toBe(focusCallsWhileAttached)
    expect(options.onFocus).toHaveBeenCalledTimes(focusEventsWhileAttached)

    runtime.attach(third)
    await settleTerminalFit()
    expect(third.querySelector('.terminal-engine-host')).toBe(surface)
    expect(state.presentationPausedValues).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
    ])
    expect(deliveryPresentation(third)).toBe('visible')

    registry.dispose()
  })

  it('borrows the one actual pane for Sessions and gates input, focus, and restoration by its lease', async () => {
    vi.useFakeTimers()
    const invoke = vi.fn(() =>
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
    )
    const send = vi.fn()
    const events = new Map<string, (event: never) => void>()
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send,
        on: vi.fn((channel: string, listener: (event: never) => void) => {
          events.set(channel, listener)
          return () => events.delete(channel)
        }),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const options = runtimeOptions()
    const runtime = registry.acquire(options)
    const workspace = document.createElement('div')
    const detail = document.createElement('div')
    document.body.append(workspace, detail)
    runtime.attach(workspace)
    await vi.runAllTimersAsync()
    await Promise.resolve()
    const state = paneState.instances[0]!
    const surface = workspace.querySelector('.terminal-engine-host')
    const acquisition = registry.acquireSessionsSurface(sessionsSurfaceRequest(4))

    expect(acquisition.outcome).toBe('acquired')
    if (acquisition.outcome !== 'acquired') throw new Error('Expected surface lease')
    const lease = acquisition.lease
    expect(registry.acquireSessionsSurface(sessionsSurfaceRequest(4))).toEqual({
      outcome: 'unavailable',
      reason: 'lease-conflict',
    })
    const focusCountBeforeDetail = vi.mocked(options.onFocus).mock.calls.length
    expect(lease.attach(detail)).toBe(true)
    expect(detail.querySelector('.terminal-engine-host')).toBe(surface)
    expect(document.querySelectorAll('.terminal-engine-host')).toHaveLength(1)
    expect(options.onFocus).toHaveBeenCalledTimes(focusCountBeforeDetail)
    runtime.focus()
    expect(options.onFocus).toHaveBeenCalledTimes(focusCountBeforeDetail)

    state.emitInput('direct input')
    expect(options.onInput).toHaveBeenCalledExactlyOnceWith('direct input')
    expect(send).not.toHaveBeenCalledWith('pty:write', expect.anything())
    expect(lease.focus(detail)).toBe(true)
    expect(options.onFocus).toHaveBeenCalledTimes(focusCountBeforeDetail + 1)

    send.mockClear()
    vi.mocked(options.onInput).mockClear()
    lease.setVisible(detail, false)
    await vi.advanceTimersByTimeAsync(75)
    state.emitInput('hidden input')
    await vi.advanceTimersByTimeAsync(75)
    expect(send).not.toHaveBeenCalled()
    expect(options.onInput).not.toHaveBeenCalled()

    events.get('pty:data')?.({ id: 'terminal-1', data: '\x1b[6n' } as never)
    await vi.advanceTimersByTimeAsync(40)
    expect(send).not.toHaveBeenCalled()
    expect(options.onInput).not.toHaveBeenCalled()

    lease.release()
    expect(workspace.querySelector('.terminal-engine-host')).toBe(surface)
    expect(invoke).toHaveBeenCalledOnce()
    expect(lease.focus(detail)).toBe(false)
    const successorResult = registry.acquireSessionsSurface(sessionsSurfaceRequest(5))
    if (successorResult.outcome !== 'acquired') throw new Error('Expected successor')
    const successor = successorResult.lease
    const disconnected = vi.fn()
    successor.subscribe(disconnected)
    successor.attach(detail)
    runtime.update({ ...options, connectionState: 'connecting' })
    runtime.synchronizeLifecycle()
    expect(disconnected).toHaveBeenCalledExactlyOnceWith('connection-unavailable')
    expect(successor.focus(detail)).toBe(false)

    runtime.update(options)
    runtime.synchronizeLifecycle()
    const finalResult = registry.acquireSessionsSurface(sessionsSurfaceRequest(6))
    if (finalResult.outcome !== 'acquired') throw new Error('Expected final lease')
    const finalLease = finalResult.lease
    const revoked = vi.fn()
    finalLease.subscribe(revoked)
    finalLease.attach(detail)
    expect(invoke).toHaveBeenCalledOnce()
    registry.dispose()
    expect(send).toHaveBeenCalledWith('pty:kill', { id: 'terminal-1' })
    expect(revoked).toHaveBeenCalledExactlyOnceWith('owner-disposed')
    expect(finalLease.focus(detail)).toBe(false)
    vi.useRealTimers()
  })

  it('starts fresh once and keeps React ownership through the identity handoff', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('d33b09dd-bf6a-4fab-b198-446017d5f8c9')
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        outcome: 'resume-unavailable' as const,
        reason: 'artifact-missing' as const,
      })
      .mockResolvedValueOnce({
        outcome: 'started' as const,
        id: 'd33b09dd-bf6a-4fab-b198-446017d5f8c9',
        pid: 4321,
        resumed: false,
        reattached: false,
        harnessSessionId: 'd33b09dd-bf6a-4fab-b198-446017d5f8c9',
        identityStatus: 'identified' as const,
        capabilities: {
          sessionIdentity: 'preassigned' as const,
          exactResume: true,
          contextPresentation: 'count' as const,
        },
      })
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        on: vi.fn(() => () => undefined),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const onFreshStarted = vi.fn()
    act(() => {
      root.render(
        <TerminalView
          {...runtimeOptions()}
          slot="primary"
          visible
          themeOverride="app"
          runtimes={registry}
          onFreshStarted={onFreshStarted}
        />,
      )
    })
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    })
    const container = host.querySelector('.terminal-container')
    const action = host.querySelector<HTMLButtonElement>('.terminal-start-fresh')

    await act(async () => {
      action?.click()
      action?.click()
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
    })

    expect(invoke).toHaveBeenLastCalledWith(
      'pty:start',
      expect.objectContaining({
        sessionId: 'd33b09dd-bf6a-4fab-b198-446017d5f8c9',
        replacesSessionId: 'terminal-1',
        resume: false,
        harnessSessionId: undefined,
      }),
    )
    expect(onFreshStarted).toHaveBeenCalledOnce()
    expect(container?.isConnected).toBe(true)
    expect(host.querySelector('.terminal-container')).toBe(container)
    expect(container?.querySelectorAll('.terminal-engine-host')).toHaveLength(1)

    act(() => {
      root.unmount()
      registry.dispose()
    })
  })

  it('offers both recovery choices when a retained harness exits', async () => {
    let emitExit: ((event: { id: string; exitCode: number }) => void) | undefined
    const invoke = vi.fn(() =>
      Promise.resolve({
        outcome: 'started' as const,
        id: 'terminal-1',
        pid: 4321,
        resumed: true,
        reattached: false,
        harnessSessionId: '05ea41ff-026f-4ab6-b930-64eb3b497806',
        identityStatus: 'identified' as const,
        capabilities: {
          sessionIdentity: 'preassigned' as const,
          exactResume: true,
          contextPresentation: 'count' as const,
        },
      }),
    )
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        on: vi.fn((channel: string, listener: unknown) => {
          if (channel === 'pty:exit') {
            emitExit = listener as typeof emitExit
          }
          return () => undefined
        }),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => {
      root.render(
        <TerminalView
          {...runtimeOptions()}
          slot="primary"
          visible
          themeOverride="app"
          runtimes={registry}
        />,
      )
    })
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
      emitExit?.({ id: 'terminal-1', exitCode: 1 })
    })

    expect(host.querySelector('.terminal-start-fresh')?.textContent).toBe('Start fresh')
    expect(host.querySelector('.terminal-restart')?.textContent).toBe('Retry recovery')

    act(() => {
      root.unmount()
      registry.dispose()
    })
  })

  it('keeps plain-shell failures on the existing restart path', async () => {
    const invoke = vi.fn(() => Promise.reject(new Error('shell failed')))
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        on: vi.fn(() => () => undefined),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => {
      root.render(
        <TerminalView
          {...runtimeOptions()}
          supportsResume={false}
          harnessSessionId={undefined}
          resumeOnStart={false}
          slot="primary"
          visible
          themeOverride="app"
          runtimes={registry}
        />,
      )
    })
    await act(async () => {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    })

    expect(host.querySelector('.terminal-start-fresh')).toBeNull()
    expect(host.querySelector('.terminal-restart')?.textContent).toBe('Restart')

    act(() => {
      root.unmount()
      registry.dispose()
    })
  })
})

function sessionsSurfaceRequest(projectionRevision: number) {
  return {
    handle: asSessionsTerminalHandle('terminal-1'),
    workspaceRuntimeId: asSessionsWorkspaceRuntimeId('workspace-runtime'),
    livePty: {
      handle: asSessionsPtyHandle('instance-1'),
      rendererOwnerId: 7,
      rendererGeneration: 2,
    },
    demandGeneration: 1,
    projectionRevision,
    sourceRevision: 8,
  }
}

function settleTerminalFit(delay = 100): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, delay))
}

function deliveryPresentation(container: HTMLElement): 'visible' | 'hidden' | undefined {
  return (
    container as HTMLElement & {
      readonly __hvirTerminalDelivery?: { readonly presentation: 'visible' | 'hidden' }
    }
  ).__hvirTerminalDelivery?.presentation
}
