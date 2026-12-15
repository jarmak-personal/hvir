// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  TerminalEventHandlers,
  TerminalEventRoute,
  TerminalEventRouter,
} from '../src/renderer/src/terminal/terminal-event-router'
import type { TerminalPane } from '../src/renderer/src/terminal/terminal-pane'
import { terminalPane } from './fixtures/terminal-pane'
import { retainedFixture } from './fixtures/terminal-retained-query'
import { nativePaneAppearance } from '../src/renderer/src/terminal/terminal-runtime-live-settings'
import { TerminalRuntime } from '../src/renderer/src/terminal/terminal-runtime'
import type { TerminalRuntimeOptions } from '../src/renderer/src/terminal/terminal-runtime-options'
import { terminalThemeForAppearance } from '../src/renderer/src/terminal/terminal-palette'
import { searchTerminalThemes } from '../src/renderer/src/terminal/terminal-theme-catalog'
import {
  asHarnessProfileId,
  asHostId,
  hostPath,
  localPath,
  type HostPath,
} from '../src/shared'

const paneState = vi.hoisted(() => ({
  deferNextCreation: false,
  releaseNextCreation: undefined as (() => void) | undefined,
  panes: [] as Array<{
    presentations: string[]
    pastes: string[]
    terminalActions: string[]
    searches: Array<{ query: string; caseSensitive: boolean }>
    themes: unknown[]
    cursorDefaults: unknown[]
    ligatures: boolean[]
    emitInput(data: string): void
    disposed: boolean
  }>,
}))

const BUNDLED_THEME = searchTerminalThemes('Catppuccin Mocha').entries[0]!

vi.mock('../src/renderer/src/terminal/terminal-pane-factory', () => ({
  createTerminalRuntimePane: vi.fn(() => {
    const pane = createPane()
    if (!paneState.deferNextCreation) return Promise.resolve(pane)
    paneState.deferNextCreation = false
    return new Promise<TerminalPane>((resolve) => {
      paneState.releaseNextCreation = () => resolve(pane)
    })
  }),
}))

describe('terminal output host parity', () => {
  afterEach(() => {
    paneState.deferNextCreation = false
    paneState.releaseNextCreation = undefined
    paneState.panes.splice(0)
    Reflect.deleteProperty(window, 'hvir')
    document.body.replaceChildren()
  })

  it('accounts for identical output activity for local and SSH terminals', async () => {
    const chunks = ['\u001b[?20', '26hpartial\u001b]2;parsed\u0007', 'final\u001b[?2026l']

    const local = await deliver(localPath('/repo'), 'local-terminal', chunks)
    const ssh = await deliver(
      hostPath(asHostId('ssh-parity'), '/srv/repo'),
      'ssh-terminal',
      chunks,
    )

    expect(local.outputEvents).toBe(chunks.length)
    expect(ssh.outputEvents).toBe(chunks.length)
    expect(local.disposed).toBe(true)
    expect(ssh.disposed).toBe(true)
    expect(local.presentations).toEqual(['hidden', 'visible', 'hidden'])
    expect(ssh.presentations).toEqual(local.presentations)
    expect(local.pastes).toEqual(['line one\nline two'])
    expect(ssh.pastes).toEqual(local.pastes)
    expect(local.terminalActions).toEqual(['select-all', 'clear', 'reset'])
    expect(ssh.terminalActions).toEqual(local.terminalActions)
    expect(local.searchText).toBe('local and SSH exact text')
    expect(ssh.searchText).toBe(local.searchText)
    expect(ssh.searches).toEqual(local.searches)
    expect(ssh.themes).toEqual(local.themes)
    expect(ssh.cursorDefaults).toEqual(local.cursorDefaults)
    expect(ssh.ligatures).toEqual(local.ligatures)
    expect(local.cursorDefaults.at(-1)).toEqual({ shape: 'bar', blink: 'steady' })
    expect(local.themes.at(-1)).toEqual(
      nativePaneAppearance({
        ...runtimeOptionsForStartupRace(),
        theme: BUNDLED_THEME.palette,
      }).colors,
    )
    expect(local.ligatures.at(-1)).toBe(false)
    expect(local.ptyWrites).toEqual([])
    expect(ssh.ptyWrites).toEqual(local.ptyWrites)
  })

  it.each([
    ['local', localPath('/repo')],
    ['SSH', hostPath(asHostId('ssh-parity'), '/srv/repo')],
  ] as const)(
    'accounts for native user input once without writing to the PTY for %s',
    async (_host, root) => {
      const { runtime, options, send } = await startRuntime(root, 'source-routing')
      try {
        const pane = paneState.panes.at(-1)!
        pane.emitInput('\r')
        expect(send).not.toHaveBeenCalledWith('pty:write', expect.anything())
        expect(options.onInput).toHaveBeenCalledExactlyOnceWith('\r')
      } finally {
        runtime.dispose()
      }
    },
  )

  it('applies the latest palette when pane construction finishes', async () => {
    const runtimeOptions = runtimeOptionsForStartupRace()
    const route = {
      setPresentation: () => undefined,
      snapshot: () => ({
        nativeDataEvents: 0,
        deliveryCallbacks: 0,
        receivedBytes: 0,
        deliveredBytes: 0,
        peakBufferedBytes: 0,
        bufferedBytes: 0,
        pending: false,
        presentation: 'visible' as const,
      }),
      exposeStats: () => undefined,
      dispose: () => undefined,
    }
    const router = {
      register: () => route,
    } as unknown as TerminalEventRouter
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke: vi.fn(() => new Promise(() => undefined)),
        send: vi.fn(),
        on: vi.fn(() => () => undefined),
      },
    })
    paneState.deferNextCreation = true
    const runtime = new TerminalRuntime(
      runtimeOptions,
      () => router,
      () => undefined,
      () => Promise.resolve(() => undefined),
    )

    runtime.attach(document.createElement('div'))
    expect(paneState.panes).toHaveLength(1)
    runtime.update({
      ...runtimeOptions,
      theme: terminalThemeForAppearance('light'),
      cursorDefaults: { shape: 'underline', blink: 'blinking' },
      ligatures: false,
    })
    paneState.releaseNextCreation!()

    await vi.waitFor(() =>
      expect(paneState.panes[0]!.themes).toEqual([
        nativePaneAppearance({
          ...runtimeOptions,
          theme: terminalThemeForAppearance('light'),
        }).colors,
      ]),
    )
    expect(paneState.panes[0]!.cursorDefaults).toEqual([
      { shape: 'underline', blink: 'blinking' },
    ])
    expect(paneState.panes[0]!.ligatures).toEqual([false])
    runtime.dispose()
  })
})

function runtimeOptionsForStartupRace(): TerminalRuntimeOptions {
  return runtimeOptions(localPath('/repo'), 'startup-race')
}

async function deliver(
  root: HostPath,
  sessionId: string,
  chunks: readonly string[],
): Promise<{
  readonly outputEvents: number
  readonly presentations: readonly string[]
  readonly pastes: readonly string[]
  readonly terminalActions: readonly string[]
  readonly searches: readonly { query: string; caseSensitive: boolean }[]
  readonly themes: readonly unknown[]
  readonly cursorDefaults: readonly unknown[]
  readonly ligatures: readonly boolean[]
  readonly searchText: string
  readonly ptyWrites: readonly string[]
  readonly disposed: boolean
}> {
  const { runtime, options, send, handlers, routeDisposed } = await startRuntime(
    root,
    sessionId,
  )

  const target = runtime.interactions.contextMenuTarget()!
  expect(target.paste('line one\nline two')).toBe(true)
  expect(await target.selectAll()).toBe(true)
  expect(await target.clear()).toBe(true)
  expect(await target.reset()).toBe(true)

  expect(runtime.interactions.search.open()).toBe(true)
  runtime.interactions.search.setQuery('exact text')
  await vi.waitFor(() =>
    expect(runtime.interactions.search.snapshot()).toMatchObject({
      matchCount: 1,
      matchIndex: 0,
    }),
  )
  const searchText = await runtime.interactions.search.currentMatchText()
  runtime.interactions.search.close()
  runtime.update({
    ...options,
    theme: BUNDLED_THEME.palette,
    cursorDefaults: { shape: 'bar', blink: 'steady' },
    ligatures: false,
  })

  for (const chunk of chunks) handlers.onData(chunk)
  const pane = paneState.panes.at(-1)!
  runtime.dispose()

  expect(routeDisposed()).toBe(true)
  return {
    outputEvents: vi.mocked(options.onOutput).mock.calls.length,
    presentations: pane.presentations,
    pastes: pane.pastes,
    terminalActions: pane.terminalActions,
    searches: pane.searches,
    themes: pane.themes,
    cursorDefaults: pane.cursorDefaults,
    ligatures: pane.ligatures,
    searchText,
    ptyWrites: send.mock.calls
      .filter(([channel]) => channel === 'pty:write')
      .map(([, payload]) => (payload as { readonly data: string }).data),
    disposed: pane.disposed,
  }
}

async function startRuntime(root: HostPath, sessionId: string) {
  let handlers: TerminalEventHandlers | undefined
  let routeDisposed = false
  const route: TerminalEventRoute = {
    setPresentation: () => undefined,
    snapshot: () => ({
      nativeDataEvents: 0,
      deliveryCallbacks: 0,
      receivedBytes: 0,
      deliveredBytes: 0,
      peakBufferedBytes: 0,
      bufferedBytes: 0,
      pending: false,
      presentation: 'visible',
    }),
    exposeStats: () => undefined,
    dispose: () => {
      routeDisposed = true
    },
  }
  const router = {
    register: (
      registeredId: string,
      _presentation: 'visible' | 'hidden',
      registeredHandlers: TerminalEventHandlers,
    ) => {
      expect(registeredId).toBe(sessionId)
      handlers = registeredHandlers
      return route
    },
  } as unknown as TerminalEventRouter
  const options = runtimeOptions(root, sessionId)
  const invoke = vi.fn(() =>
    Promise.resolve({
      outcome: 'started' as const,
      id: sessionId,
      pid: 42,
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
    value: { invoke, send, on: vi.fn(() => () => undefined) },
  })
  const runtime = new TerminalRuntime(
    options,
    () => router,
    () => undefined,
    () => Promise.resolve(() => undefined),
  )
  const container = document.createElement('div')
  document.body.append(container)
  runtime.attach(container)
  try {
    await vi.waitFor(() => expect(handlers).toBeDefined())
    await vi.waitFor(() => expect(runtime.interactions.contextMenuTarget()).toBeDefined())
    expect(invoke).toHaveBeenCalledWith(
      'pty:start',
      expect.objectContaining({ cwd: root, sessionId }),
    )
    return {
      runtime,
      options,
      send,
      handlers: handlers!,
      routeDisposed: () => routeDisposed,
    }
  } catch (error) {
    runtime.dispose()
    throw error
  }
}

function createPane(): TerminalPane {
  const state: (typeof paneState.panes)[number] = {
    presentations: [],
    pastes: [],
    terminalActions: [],
    searches: [],
    themes: [],
    cursorDefaults: [],
    ligatures: [],
    disposed: false,
    emitInput: () => {},
  }
  paneState.panes.push(state)
  return terminalPane({
    dispose() {
      state.disposed = true
    },
    setPresentation(value) {
      state.presentations.push(value)
    },
    setAppearance(value) {
      state.themes.push(value.colors)
      state.cursorDefaults.push({ shape: value.cursorShape, blink: value.cursorBlink })
      state.ligatures.push(value.ligatures)
    },
    retained: retainedFixture((query, options) => {
      state.searches.push({ query, caseSensitive: options.caseSensitive })
      const match = { id: 1, start: { row: 0, column: 0 }, end: { row: 0, column: 9 } }
      return Promise.resolve({
        query,
        caseSensitive: options.caseSensitive,
        matches: [match],
        pending: false,
        invalidated: false,
        onUpdate: () => () => undefined,
        resolve: (range) => (range === match ? match : undefined),
        clearReveal: vi.fn(),
        reveal: (candidate) => candidate === match,
        extract: (candidate) =>
          candidate === match ? 'local and SSH exact text' : undefined,
        dispose: () => undefined,
      })
    }),
    paste(data) {
      state.pastes.push(data)
      state.emitInput(data)
    },
    selection: {
      status: () => Promise.resolve({ hasSelection: false }),
      read: () => Promise.resolve(undefined),
      selectAll: () => Promise.resolve(void state.terminalActions.push('select-all')),
      clear: () => Promise.resolve(void state.terminalActions.push('clear')),
      reset: () => Promise.resolve(void state.terminalActions.push('reset')),
    },
    onInput(listener) {
      state.emitInput = listener
      return () => {
        state.emitInput = () => {}
      }
    },
  })
}
function runtimeOptions(root: HostPath, sessionId: string): TerminalRuntimeOptions {
  return {
    sessionId,
    profileId: asHarnessProfileId('bare-shell'),
    launchRevision: 1,
    supportsResume: false,
    fallbackTitle: 'Shell',
    resumeOnStart: false,
    startMode: 'interactive',
    position: 0,
    active: true,
    presentation: 'visible',
    modifiedKeyProtocol: 'none',
    metaEnterAliasesControl: false,
    composerSubmitMode: 'enter',
    theme: terminalThemeForAppearance('dark'),
    typography: { fontFamily: 'monospace', fontSize: 13 },
    cursorDefaults: { shape: 'block', blink: 'terminal' },
    ligatures: true,
    cwd: root,
    workspaceRoot: root,
    connectionState: 'connected',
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
  }
}
