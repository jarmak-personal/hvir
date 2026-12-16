// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { TerminalEvent } from '../src/renderer/src/terminal/terminal-pane'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TerminalRuntimeRegistry } from '../src/renderer/src/terminal/terminal-runtime-registry'
import { TerminalView } from '../src/renderer/src/terminal/TerminalView'
import { asHarnessProfileId, localPath } from '../src/shared'

const terminalState = vi.hoisted(() => ({
  instances: [] as Array<{
    emit(event: TerminalEvent): void
    resolved: Set<number>
    screen: 'normal' | 'alternate'
    revealedRows: number[]
    disposed: boolean
  }>,
}))

vi.mock('../src/renderer/src/terminal/terminal-pane-factory', async () => {
  const { terminalPane } = await import('./fixtures/terminal-pane')
  return {
    createTerminalRuntimePane() {
      const state: (typeof terminalState.instances)[number] = {
        emit: () => {},
        resolved: new Set(),
        screen: 'normal',
        revealedRows: [],
        disposed: false,
      }
      terminalState.instances.push(state)
      const pane = terminalPane({
        onEffect(listener) {
          state.emit = listener
          return () => {
            state.emit = () => {}
          }
        },
        retained: {
          activeScreen: () => Promise.resolve(state.screen),
          resolveBoundary: (p) =>
            Promise.resolve(state.resolved.has(p.id) ? p : undefined),
          revealBoundary: (p) => {
            if (!state.resolved.has(p.id) || p.screen !== state.screen)
              return Promise.resolve(false)
            state.revealedRows.push(p.row)
            return Promise.resolve(true)
          },
          cancelSearch: vi.fn(),
          search: vi.fn(),
          readRange: vi.fn(),
          cancelExtraction: vi.fn(),
        },
      })
      return {
        ...pane,
        dispose() {
          pane.dispose()
          state.disposed = true
        },
      }
    },
  }
})
describe('semantic transcript navigation', () => {
  beforeEach(() => {
    terminalState.instances.splice(0)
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

  it('navigates only the selected visible pane without changing its canvas or PTY', async () => {
    const send = vi.fn()
    const invoke = vi.fn(() => Promise.resolve(started()))
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: { invoke, send, on: vi.fn(() => () => undefined) },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)

    act(() => root.render(<TerminalView {...viewProps(registry)} />))
    await act(async () => {
      await vi.waitFor(() =>
        expect(
          host
            .querySelector('[data-terminal-status]')
            ?.getAttribute('data-terminal-status'),
        ).toBe('pid 4321'),
      )
      expect(invoke).toHaveBeenCalledOnce()
    })
    const state = terminalState.instances[0]!
    const surface = host.querySelector<HTMLElement>('.terminal-engine-host')
    const canvas = surface?.querySelector('canvas')
    emitTranscript(state, 'normal', 10)

    const previous = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Previous transcript region"]',
    )
    expect(previous).toBeInstanceOf(HTMLButtonElement)
    surface?.focus()
    const focused = document.activeElement
    act(() => {
      previous?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      previous?.click()
    })

    await act(async () => {
      await vi.waitFor(() =>
        expect(host.querySelector('.terminal-semantic-region')?.textContent).toBe(
          'Output 3 of 3',
        ),
      )
    })
    expect(state.revealedRows).toEqual([14])
    expect(document.activeElement).toBe(focused)
    expect(host.querySelector('.terminal-engine-host')).toBe(surface)
    expect(surface?.querySelector('canvas')).toBe(canvas)
    expect(invoke).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalledWith('pty:write', expect.anything())
    expect(send).not.toHaveBeenCalledWith('pty:kill', expect.anything())

    act(() => previous?.click())
    await act(async () => {
      await vi.waitFor(() =>
        expect(host.querySelector('.terminal-semantic-region')?.textContent).toBe(
          'Command 2 of 3',
        ),
      )
    })
    expect(state.revealedRows.at(-1)).toBe(12)

    act(() => {
      root.unmount()
      registry.dispose()
    })
  })

  it('skips the non-presented screen and releases invalidated reset provenance', async () => {
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke: vi.fn(() => Promise.resolve(started())),
        send: vi.fn(),
        on: vi.fn(() => () => undefined),
      },
    })
    const registry = new TerminalRuntimeRegistry()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => root.render(<TerminalView {...viewProps(registry)} />))
    await act(async () => {
      await vi.waitFor(() => expect(terminalState.instances).toHaveLength(1))
    })
    const state = terminalState.instances[0]!
    emitTranscript(state, 'normal', 10)
    act(() => {
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Previous transcript region"]',
        )
        ?.click()
    })
    await act(async () => {
      await vi.waitFor(() =>
        expect(host.querySelector('.terminal-semantic-region')?.textContent).toBe(
          'Output 3 of 3',
        ),
      )
    })
    expect(state.revealedRows).toEqual([14])

    state.screen = 'alternate'
    emitTranscript(state, 'alternate', 2, 100)

    act(() => {
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Previous transcript region"]',
        )
        ?.click()
    })
    await act(async () => {
      await vi.waitFor(() =>
        expect(host.querySelector('.terminal-semantic-region')?.textContent).toBe(
          'Output 3 of 3',
        ),
      )
    })
    await act(async () => {
      await vi.waitFor(() => expect(state.revealedRows).toEqual([14, 6]))
    })

    state.resolved.clear()
    act(() => {
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Previous transcript region"]',
        )
        ?.click()
    })
    await act(async () => {
      await vi.waitFor(() =>
        expect(host.querySelector('.terminal-semantic-region')?.textContent).toBe(
          'Transcript regions',
        ),
      )
    })
    expect(state.revealedRows).toEqual([14, 6])
    // Lazy navigation retains the other screen's unvisited provenance until encountered.
    state.screen = 'normal'
    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Previous transcript region"]',
        )
        ?.click(),
    )
    await act(async () => {
      await vi.waitFor(() =>
        expect(host.querySelector('.terminal-semantic-navigation')).toBeNull(),
      )
    })

    emitTranscript(state, 'alternate', 4, 200)
    act(() =>
      root.render(
        <TerminalView {...viewProps(registry)} connectionState="disconnected" />,
      ),
    )
    expect(state.disposed).toBe(true)
    expect(host.querySelector('.terminal-semantic-navigation')).toBeNull()
    act(() => root.render(<TerminalView {...viewProps(registry)} />))
    await act(async () => {
      await vi.waitFor(() => expect(terminalState.instances).toHaveLength(2))
    })
    expect(host.querySelector('.terminal-semantic-navigation')).toBeNull()

    act(() => {
      root.unmount()
      registry.dispose()
    })
    expect(terminalState.instances[1]?.disposed).toBe(true)
  })
})

function emitTranscript(
  state: (typeof terminalState.instances)[number],
  screen: 'normal' | 'alternate',
  row: number,
  firstId = 1,
): void {
  const actions = [
    'fresh-line-new-prompt',
    'end-prompt-start-input',
    'end-input-start-output',
    'end-command',
  ] as const
  act(() => {
    actions.forEach((action, index) => {
      const id = firstId + index
      state.resolved.add(id)
      state.emit({
        type: 'semantic',
        action,
        options: '',
        provenance: { id, screen, row: row + index * 2, column: 0 },
      })
    })
  })
}

function viewProps(registry: TerminalRuntimeRegistry) {
  return {
    sessionId: 'terminal-1',
    profileId: asHarnessProfileId('shell'),
    launchRevision: 1,
    supportsResume: false,
    capabilities: {
      sessionIdentity: 'none' as const,
      exactResume: false,
      contextPresentation: 'none' as const,
    },
    fallbackTitle: 'Shell · repo',
    harnessSessionId: undefined,
    resumeOnStart: false,
    startMode: 'interactive' as const,
    position: 0,
    slot: 'primary' as const,
    presented: true,
    visible: true,
    active: true,
    modifiedKeyProtocol: 'none' as const,
    metaEnterAliasesControl: false,
    themeOverride: 'app' as const,
    lightThemeId: 'hvir-default-light',
    darkThemeId: 'hvir-default-dark',
    typography: { fontFamily: 'monospace', fontSize: 13 },
    cursorDefaults: { shape: 'block', blink: 'terminal' } as const,
    ligatures: true,
    composerSubmitMode: 'enter' as const,
    cwd: localPath('/repo'),
    workspaceRoot: localPath('/repo'),
    runtimes: registry,
    connectionState: 'connected' as const,
    onTitle: vi.fn(),
    onStatus: vi.fn(),
    onTelemetry: vi.fn(),
    onIdentity: vi.fn(),
    onStarted: vi.fn(),
    onFreshStarted: vi.fn(),
    onCapabilities: vi.fn(),
    onInput: vi.fn(),
    onOutput: vi.fn(),
    onBell: vi.fn(),
    onFocus: vi.fn(),
    onLink: vi.fn(),
    onSplit: vi.fn(),
    onFork: vi.fn(),
    onOpenTerminalSettings: vi.fn(),
  }
}

function started() {
  return {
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
  }
}
