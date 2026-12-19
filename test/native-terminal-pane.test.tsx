// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nativePaneAppearance } from '../src/renderer/src/terminal/terminal-runtime-live-settings'
import { terminalLifecycleRuntimeOptions } from './fixtures/terminal-lifecycle-runtime-options'
import type { TerminalEvent } from '../src/renderer/src/terminal/terminal-pane'
import { localPath } from '../src/shared/host-path'
import {
  createNativeTerminalPane,
  NativeTerminalPane,
} from '../src/renderer/src/terminal/native-terminal-pane'
import type { NativeTerminalProductEvent } from '../src/shared/native-terminal-effects'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const panes: NativeTerminalPane[] = []
function fixture(
  overrides: Pick<
    ConstructorParameters<typeof NativeTerminalPane>[1],
    'metadata' | 'effects' | 'query' | 'cancelQuery' | 'queryUpdates'
  > = {},
) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 640, 400),
  )
  const api = {
    mount: vi.fn(),
    unmount: vi.fn(),
    setEligible: vi.fn(),
    onStatus: vi.fn(() => vi.fn()),
  }
  const port = {
    appearance: vi.fn<ConstructorParameters<typeof NativeTerminalPane>[1]['appearance']>(
      () => Promise.resolve(true),
    ),
    attach: vi.fn<ConstructorParameters<typeof NativeTerminalPane>[1]['attach']>(() =>
      Promise.resolve({ viewId: 'native-view' }),
    ),
    update: vi.fn<ConstructorParameters<typeof NativeTerminalPane>[1]['update']>(() =>
      Promise.resolve(),
    ),
    demand: vi.fn(() => Promise.resolve()),
    detach: vi.fn(() => Promise.resolve()),
    input: vi.fn<ConstructorParameters<typeof NativeTerminalPane>[1]['input']>(() =>
      Promise.resolve({ requestedMutation: 1 }),
    ),
    clipboardPaste: vi.fn(),
    pasteClipboardImage: vi.fn<
      NonNullable<
        ConstructorParameters<typeof NativeTerminalPane>[1]['pasteClipboardImage']
      >
    >(() => Promise.resolve('no-image')),
    cancelPasteClipboardImage:
      vi.fn<
        NonNullable<
          ConstructorParameters<typeof NativeTerminalPane>[1]['cancelPasteClipboardImage']
        >
      >(),
    selection: vi.fn<ConstructorParameters<typeof NativeTerminalPane>[1]['selection']>(
      () => Promise.resolve({ hasSelection: false, selectionSerial: 0 }),
    ),
    readSelection: vi.fn<
      ConstructorParameters<typeof NativeTerminalPane>[1]['readSelection']
    >(() => Promise.resolve({ hasSelection: false, selectionSerial: 0 })),
    link: vi.fn<ConstructorParameters<typeof NativeTerminalPane>[1]['link']>(() =>
      Promise.resolve({ pending: false }),
    ),
    readLink: vi.fn<ConstructorParameters<typeof NativeTerminalPane>[1]['readLink']>(() =>
      Promise.resolve(undefined),
    ),
    cancelSelection: vi.fn(),
    ...overrides,
  }
  const pane = new NativeTerminalPane(api, port)
  panes.push(pane)
  const workspace = document.createElement('div')
  const detail = document.createElement('div')
  document.body.append(workspace, detail)
  pane.mount(workspace)
  pane.setPresentation('visible')
  const element = workspace.firstElementChild as HTMLElement
  const key = (code: string, value: string, modifiers: KeyboardEventInit = {}) =>
    element.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        code,
        key: value,
        ...modifiers,
      }),
    )
  const ready = async () => {
    await pane.bind('session')
    await vi.waitFor(() => expect(port.update).toHaveBeenCalled())
  }
  return { pane, api, port, workspace, detail, element, key, ready }
}
afterEach(() => {
  for (const pane of panes.splice(0)) pane.dispose()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('native retained pane adapter', () => {
  it('shares the effect bridge across panes and unsubscribes after the last pane', async () => {
    const stop = vi.fn()
    const on = vi.fn(
      (channel: string, _receive: (effect: NativeTerminalProductEvent) => void) =>
        channel === 'native-terminal:effect' ? stop : vi.fn(),
    )
    vi.stubGlobal('hvir', {
      on,
      nativeTerminalPresentation: {
        mount: vi.fn(),
        unmount: vi.fn(),
        setEligible: vi.fn(),
        onStatus: vi.fn(() => vi.fn()),
      },
      invoke: vi.fn((channel: string, { id }: { id: string }) => {
        if (channel === 'native-terminal:attach')
          return Promise.resolve({ viewId: id, instanceId: id })
        if (channel === 'native-terminal:metadata')
          return Promise.resolve({ instanceId: id })
        return Promise.resolve(undefined)
      }),
    })
    const first = createNativeTerminalPane()
    const second = createNativeTerminalPane()
    panes.push(first, second)

    const effectCalls = () =>
      on.mock.calls.filter(([channel]) => channel === 'native-terminal:effect')
    expect(effectCalls()).toHaveLength(1)
    const receive = effectCalls()[0]![1]
    const firstEffects = vi.fn()
    const secondEffects = vi.fn()
    first.onEffect(firstEffects)
    second.onEffect(secondEffects)
    await first.bind('first')
    await second.bind('second')
    receive({
      id: 'first',
      instanceId: 'first',
      eventSerial: 1,
      effect: { kind: 'title', title: 'First shell' },
    })
    expect(firstEffects).toHaveBeenCalledExactlyOnceWith({
      type: 'title',
      title: 'First shell',
    })
    expect(secondEffects).not.toHaveBeenCalled()

    first.dispose()
    expect(stop).not.toHaveBeenCalled()
    receive({
      id: 'second',
      instanceId: 'second',
      eventSerial: 1,
      effect: { kind: 'bell' },
    })
    expect(secondEffects).toHaveBeenCalledExactlyOnceWith({ type: 'bell' })
    expect(firstEffects).toHaveBeenCalledTimes(1)

    second.dispose()
    expect(stop).toHaveBeenCalledTimes(1)
    const replacement = createNativeTerminalPane()
    panes.push(replacement)
    expect(effectCalls()).toHaveLength(2)
    replacement.dispose()
    expect(stop).toHaveBeenCalledTimes(2)
  })

  it('publishes captured-root native links to typed listeners and opens only explicit external links', async () => {
    if (!MouseEvent.prototype.getModifierState)
      Object.defineProperty(MouseEvent.prototype, 'getModifierState', {
        configurable: true,
        value: () => false,
      })
    const f = fixture(),
      receive = vi.fn(),
      open = vi.spyOn(window, 'open').mockReturnValue(null)
    f.pane.onLink(receive)
    await f.ready()
    const link = {
      kind: 'file' as const,
      target: 'file:///synthetic.ts',
      workspaceRoot: localPath('/synthetic'),
    }
    f.port.input.mockImplementation(() =>
      Promise.resolve({ requestedMutation: 1, linkCandidate: true, captured: false }),
    )
    f.port.link.mockResolvedValueOnce({ pending: false, link })
    const release = () =>
      f.element.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          button: 0,
          clientX: 10,
          clientY: 20,
        }),
      )
    release()
    await vi.waitFor(() => expect(receive).toHaveBeenCalledExactlyOnceWith(link))
    expect(open).not.toHaveBeenCalled()
    f.port.link.mockResolvedValueOnce({
      pending: false,
      link: {
        kind: 'external-http',
        target: 'https://example.com/',
        workspaceRoot: link.workspaceRoot,
      },
    })
    release()
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledExactlyOnceWith(
        'https://example.com/',
        '_blank',
        'noopener,noreferrer',
      ),
    )
    expect(receive).toHaveBeenCalledTimes(1)
  })
  it('exposes retained readonly selection through the exact native view and cancels a hidden copy', async () => {
    const f = fixture()
    await f.ready()
    f.port.selection.mockResolvedValue({ hasSelection: true, selectionSerial: 5 })
    f.port.readSelection.mockResolvedValue({
      hasSelection: true,
      selectionSerial: 5,
      text: 'retained',
    })
    f.pane.setReadonly()
    await expect(f.pane.selection.read()).resolves.toBe('retained')
    const first = f.port.selection.mock.calls[0]![0]
    expect(first.viewId).toBe('native-view')
    expect(first.action).toBe('copy')
    expect(first.requestId).toEqual(expect.any(String))
    f.pane.paste('must not write')
    expect(
      f.port.input.mock.calls.some(([request]) => request.input.kind === 'paste'),
    ).toBe(false)
    const pending = deferred<{
      hasSelection: boolean
      selectionSerial: number
      text?: string
    }>()
    f.port.selection.mockImplementationOnce(() => pending.promise)
    const capability = f.pane.selection,
      copying = capability.read()
    const rejected = expect(copying).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(f.port.selection).toHaveBeenCalledTimes(2))
    const request = f.port.selection.mock.calls[1]![0]
    f.pane.setPresentation('hidden')
    expect(f.port.cancelSelection).toHaveBeenCalledWith('native-view', request.requestId)
    pending.resolve({ hasSelection: true, selectionSerial: 5, text: 'stale' })
    await rejected
    expect(f.pane.selection).not.toBe(capability)
  })
  it('routes live semantic batches and restores authenticated metadata before newer attach-time batches', async () => {
    const metadata =
      deferred<import('../src/shared/native-terminal-effects').NativeTerminalMetadata>()
    let accept!: (
      value: import('../src/shared/native-terminal-effects').NativeTerminalProductEvent,
    ) => void
    const f = fixture({
      metadata: () => metadata.promise,
      effects: (listener) => {
        accept = listener
        return () => undefined
      },
    })
    const event = (eventSerial: number) => ({
      id: 'session',
      instanceId: 'instance',
      eventSerial,
      effect: {
        kind: 'semantic' as const,
        action: 3,
        options: '',
        screen: 'normal' as const,
        row: eventSerial,
        column: 0,
        boundaryId: `00000000-0000-4000-8000-00000000000${eventSerial}`,
      },
    })
    f.port.attach.mockImplementationOnce(() => {
      accept({ effects: [event(1)] })
      return Promise.resolve({ viewId: 'native-view', instanceId: 'instance' })
    })
    const listener = vi.fn<(event: TerminalEvent) => void>()
    f.pane.onEffect(listener)
    const binding = f.pane.bind('session')
    await vi.waitFor(() => expect(f.port.attach).toHaveBeenCalled())
    accept({ effects: [event(2), event(3)] })
    metadata.resolve({
      instanceId: 'instance',
      semanticSnapshot: { throughSerial: 2, effects: [event(1), event(2)] },
    })
    await binding
    expect(listener.mock.calls.map(([value]) => value.type)).toEqual([
      'semantic',
      'semantic',
      'semantic',
    ])
    expect(
      listener.mock.calls.map(([value]) =>
        value.type === 'semantic' ? value.provenance.id : undefined,
      ),
    ).toEqual([1, 2, 3])
    accept({ effects: [event(3), event(4)] })
    expect(
      listener.mock.calls.map(([value]) =>
        value.type === 'semantic' ? value.provenance.id : undefined,
      ),
    ).toEqual([1, 2, 3, 4])
  })

  it('cancels a native query begin on reparent and closes a late acquired query without starting reads', async () => {
    const begin =
      deferred<
        import('../src/shared/native-terminal-query').NativeTerminalQueryResponse
      >()
    const query = vi.fn<
      NonNullable<ConstructorParameters<typeof NativeTerminalPane>[1]['query']>
    >((request) =>
      request.kind === 'begin' ? begin.promise : Promise.resolve({ kind: 'done' }),
    )
    const cancel = vi.fn()
    const f = fixture({ query, cancelQuery: cancel, queryUpdates: () => () => undefined })
    await f.ready()
    const pending = f.pane.retained!.search('x', { caseSensitive: false })
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    const request = query.mock.calls[0]![0]
    f.pane.reparent(f.detail)
    expect(cancel).toHaveBeenCalledWith('native-view', request.requestId)
    begin.resolve({
      kind: 'query',
      queryId: '00000000-0000-4000-8000-000000000002',
      snapshot: { revision: 1, matchCount: 1, pending: false, invalidated: false },
    })
    await rejected
    expect(query.mock.calls.map(([value]) => value.kind)).toEqual(['begin', 'close'])
  })

  it('keeps a newer live title when metadata bootstrap settles with an older snapshot', async () => {
    const metadata =
      deferred<import('../src/shared/native-terminal-effects').NativeTerminalMetadata>()
    let receive!: (
      effect: import('../src/shared/native-terminal-effects').NativeTerminalProductEffect,
    ) => void
    const f = fixture({
      metadata: () => metadata.promise,
      effects: (listener) => {
        receive = listener
        return vi.fn()
      },
    })
    f.port.attach.mockResolvedValueOnce({ viewId: 'native-view', instanceId: 'instance' })
    const events = vi.fn()
    f.pane.onEffect(events)
    const binding = f.pane.bind('session')
    await vi.waitFor(() => expect(f.port.attach).toHaveBeenCalled())
    receive({
      id: 'session',
      instanceId: 'instance',
      eventSerial: 9,
      effect: { kind: 'title', title: 'new live title' },
    })
    metadata.resolve({
      instanceId: 'instance',
      title: { title: 'older bootstrap', eventSerial: 8 },
    })
    await binding
    expect(events).toHaveBeenCalledExactlyOnceWith({
      type: 'title',
      title: 'new live title',
    })
  })
  it('delivers retained pre-attach title metadata only after exact instance binding', async () => {
    const f = fixture(),
      listener = vi.fn()
    f.pane.onEffect(listener)
    f.port.attach.mockResolvedValueOnce({
      viewId: 'native-view',
      instanceId: 'instance',
      title: { title: 'x'.repeat(600), eventSerial: 5 },
    })
    await f.ready()
    expect(listener).toHaveBeenCalledExactlyOnceWith({
      type: 'title',
      title: 'x'.repeat(600),
    })
  })
  it('stops frame demand immediately while captured input cleanup still awaits acknowledgement', async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let next = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++next, callback)
      return next
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id)
    })
    const f = fixture(),
      demand = deferred<void>(),
      cleanup =
        deferred<
          import('../src/shared/native-terminal-input').NativeTerminalInputCompletion
        >()
    f.port.demand.mockReturnValue(demand.promise)
    f.port.input.mockImplementation(({ input }) =>
      input.kind === 'focus' && !input.focused
        ? cleanup.promise
        : Promise.resolve({ requestedMutation: 1 }),
    )
    await f.pane.bind('session')
    const frame = frames.entries().next().value!
    frames.delete(frame[0])
    frame[1](0)
    await vi.waitFor(() => expect(f.port.demand).toHaveBeenCalledOnce())
    f.pane.focus()
    await vi.waitFor(() =>
      expect(f.port.input).toHaveBeenCalledWith(
        expect.objectContaining({ input: { kind: 'focus', focused: true } }),
      ),
    )
    f.pane.dispose()
    expect(frames.size).toBe(0)
    expect(f.api.unmount).not.toHaveBeenCalled()
    demand.resolve()
    await vi.waitFor(() =>
      expect(f.port.input).toHaveBeenCalledWith(
        expect.objectContaining({ input: { kind: 'focus', focused: false } }),
      ),
    )
    expect(frames.size).toBe(0)
    expect(f.port.demand).toHaveBeenCalledOnce()
    cleanup.resolve({ requestedMutation: 2 })
    await vi.waitFor(() => expect(f.api.unmount).toHaveBeenCalledOnce())
    expect(frames.size).toBe(0)
  })
  it('retains display and navigation while a main-issued instance input block disables typing', async () => {
    const f = fixture()
    f.port.attach.mockResolvedValue({ viewId: 'native-view', inputUnavailable: true })
    await f.ready()
    expect(f.api.mount).toHaveBeenCalledOnce()
    const textarea = f.element.querySelector('textarea')!
    expect(textarea.disabled).toBe(false)
    expect(textarea.readOnly).toBe(true)
    expect(f.element.textContent).toContain('Native input unavailable')
    const refit = deferred<void>()
    f.port.update.mockReturnValueOnce(refit.promise)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 800, 400),
    )
    await vi.waitFor(() =>
      expect(f.port.update).toHaveBeenCalledWith(
        'native-view',
        expect.objectContaining({ width: 800, visible: true }),
      ),
    )
    f.key('KeyA', 'a')
    refit.resolve()
    await vi.waitFor(() => expect(f.port.demand.mock.calls.length).toBeGreaterThan(1))
    expect(textarea.readOnly).toBe(true)
    expect(f.element.getAttribute('aria-readonly')).toBe('true')
    f.key('KeyB', 'b')
    expect(
      f.port.input.mock.calls.some(([request]) => request.input.kind === 'key'),
    ).toBe(false)
  })
  it('does not latch a focus rejection from geometry withdrawn by a pending visible refit', async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let next = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++next, callback)
      return next
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    const frame = () => {
      const entry = frames.entries().next().value!
      frames.delete(entry[0])
      entry[1](0)
    }
    const f = fixture()
    await f.pane.bind('session')
    frame()
    await vi.waitFor(() => expect(f.port.demand).toHaveBeenCalledOnce())
    const focus = deferred<{ requestedMutation: number }>()
    f.port.input.mockReturnValueOnce(focus.promise)
    f.pane.focus()
    const textarea = f.element.querySelector('textarea')!
    expect(document.activeElement).toBe(textarea)
    await vi.waitFor(() =>
      expect(f.port.input).toHaveBeenCalledWith({
        viewId: 'native-view',
        input: { kind: 'focus', focused: true },
      }),
    )
    const refit = deferred<void>()
    f.port.update.mockReturnValueOnce(refit.promise)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 800, 400),
    )
    frame()
    await vi.waitFor(() =>
      expect(f.port.update).toHaveBeenCalledWith(
        'native-view',
        expect.objectContaining({ width: 800, visible: true }),
      ),
    )
    const obsolete = new Error('native-presentation-unavailable')
    focus.reject(obsolete)
    await expect(focus.promise).rejects.toBe(obsolete)
    await Promise.resolve()
    expect(f.element.getAttribute('aria-readonly')).not.toBe('true')
    expect(textarea.readOnly).toBe(false)
    f.key('KeyB', 'b')
    expect(
      f.port.input.mock.calls.filter(([request]) => request.input.kind === 'key'),
    ).toHaveLength(0)
    refit.resolve()
    await vi.waitFor(() =>
      expect(
        f.port.input.mock.calls.filter(([request]) => request.input.kind === 'key'),
      ).toHaveLength(1),
    )
    expect(
      f.port.input.mock.calls.filter(([request]) => request.input.kind === 'key')[0]![0]
        .input,
    ).toMatchObject({ text: 'b' })
    expect(
      f.port.input.mock.calls.filter(
        ([request]) => request.input.kind === 'focus' && request.input.focused,
      ),
    ).toHaveLength(1)
    expect(textarea.readOnly).toBe(false)
  })

  it('keeps input writable when focus leaves during initial harness attachment', async () => {
    const f = fixture()
    const attached = deferred<{ viewId: string }>()
    f.port.attach.mockReturnValueOnce(attached.promise)
    const binding = f.pane.bind('session')
    f.pane.focus()
    const textarea = f.element.querySelector('textarea')!
    expect(document.activeElement).toBe(textarea)
    textarea.blur()
    await Promise.resolve()
    expect(textarea.readOnly).toBe(false)
    attached.resolve({ viewId: 'native-view' })
    await binding
    await vi.waitFor(() => expect(f.port.update).toHaveBeenCalled())
    expect(f.port.input).not.toHaveBeenCalled()
    f.pane.focus()
    f.key('KeyA', 'a')
    await vi.waitFor(() =>
      expect(
        f.port.input.mock.calls.find(([request]) => request.input.kind === 'key')?.[0],
      ).toMatchObject({ viewId: 'native-view', input: { kind: 'key', text: 'a' } }),
    )
  })

  it('keeps a genuine focus failure in the current geometry fatal', async () => {
    const f = fixture()
    await f.ready()
    f.port.input.mockRejectedValueOnce(new Error('native-presentation-unavailable'))
    f.pane.focus()
    await vi.waitFor(() => expect(f.element.getAttribute('aria-readonly')).toBe('true'))
    expect(f.element.querySelector('textarea')!.readOnly).toBe(true)
    expect(f.element.textContent).toContain('Native terminal input unavailable')
    f.key('KeyB', 'b')
    expect(
      f.port.input.mock.calls.some(([request]) => request.input.kind === 'key'),
    ).toBe(false)
  })

  it('measures physical initial geometry and binds one retained view after launch', async () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2)
    const f = fixture()
    vi.spyOn(f.element, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 640, 400),
    )
    expect(f.pane.viewport()).toEqual({ width: 1280, height: 800, backingScale: 2 })
    expect(f.port.attach).not.toHaveBeenCalled()
    await f.ready()
    expect(f.port.attach).toHaveBeenCalledExactlyOnceWith('session')
    expect(f.api.mount).toHaveBeenCalledTimes(1)
    f.pane.setPresentation('hidden')
    f.pane.reparent(f.detail)
    f.pane.setPresentation('visible')
    expect(f.detail.firstElementChild).toBe(f.element)
    expect(f.port.attach).toHaveBeenCalledTimes(1)
    expect(f.api.mount).toHaveBeenCalledTimes(1)
    f.pane.focus()
    expect(document.activeElement).toBe(f.element.querySelector('textarea'))
    expect(f.element.querySelector('[role=status]')?.textContent).toBe('')
    expect('write' in f.pane).toBe(false)
    expect('searchRetainedBuffer' in f.pane).toBe(false)
  })

  it('starts a hidden Sessions launch before the detail surface can be borrowed', () => {
    const f = fixture()
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2)
    vi.spyOn(f.element, 'getBoundingClientRect').mockReturnValue(new DOMRect())
    f.pane.setPresentation('hidden')
    expect(f.pane.viewport()).toEqual({ width: 1280, height: 768, backingScale: 2 })
    f.pane.setPresentation('visible')
    expect(() => f.pane.viewport()).toThrow('measurable')
  })

  it('rejects zero geometry and cleans a late attachment after disposal', async () => {
    const f = fixture()
    vi.spyOn(f.element, 'getBoundingClientRect').mockReturnValue(new DOMRect())
    expect(() => f.pane.viewport()).toThrow('measurable')
    const pending = deferred<{ viewId: string }>()
    f.port.attach.mockReturnValue(pending.promise)
    const binding = f.pane.bind('session')
    f.pane.dispose()
    pending.resolve({ viewId: 'late' })
    await binding
    expect(f.api.mount).not.toHaveBeenCalled()
    expect(f.port.detach).toHaveBeenCalledExactlyOnceWith('late')
  })

  it('routes simple keys through native encoding and notifies submission only after accepted input', async () => {
    const f = fixture()
    const input = vi.fn()
    f.pane.onInput(input)
    await f.ready()
    f.key('KeyC', 'c', { ctrlKey: true })
    f.key('Enter', 'Enter')
    f.key('ArrowUp', 'ArrowUp')
    await vi.waitFor(() =>
      expect(
        f.port.input.mock.calls.filter(([request]) => request.input.kind === 'key'),
      ).toHaveLength(3),
    )
    expect(
      f.port.input.mock.calls
        .filter(([request]) => request.input.kind === 'key')
        .map(([request]) => request.input),
    ).toEqual([
      expect.objectContaining({ key: 22, modifiers: 2, action: 1, text: 'c' }),
      expect.objectContaining({ key: 58, modifiers: 0, action: 1, text: '' }),
      expect.objectContaining({ key: 78, modifiers: 0, action: 1, text: '' }),
    ])
    expect(input.mock.calls).toEqual([['c'], ['\r'], ['']])
    f.pane.setReadonly()
    f.key('KeyA', 'a')
    expect(
      f.port.input.mock.calls.filter(([request]) => request.input.kind === 'key'),
    ).toHaveLength(3)
    expect(f.element.getAttribute('aria-readonly')).toBe('true')
  })

  it('bounds pending keys with a visible recoverable refusal', async () => {
    const f = fixture()
    await f.ready()
    const pending = deferred<{ requestedMutation: number }>()
    f.port.input.mockReturnValue(pending.promise)
    for (let i = 0; i < 35; i++) f.key('KeyA', 'a')
    expect(f.port.input).toHaveBeenCalledTimes(1)
    expect(f.element.textContent).toContain('input capacity')
    pending.resolve({ requestedMutation: 1 })
    await vi.waitFor(() =>
      expect(
        f.port.input.mock.calls.filter(([request]) => request.input.kind === 'key'),
      ).toHaveLength(30),
    )
    expect(f.element.getAttribute('aria-readonly')).not.toBe('true')
  })

  it('holds initial input until visible native geometry is acknowledged', async () => {
    const f = fixture()
    const geometry = deferred<void>()
    f.port.update.mockReturnValueOnce(geometry.promise)
    await f.pane.bind('session')
    f.key('KeyA', 'a')
    await vi.waitFor(() => expect(f.port.update).toHaveBeenCalledTimes(1))
    expect(f.port.input).not.toHaveBeenCalled()
    geometry.resolve()
    await vi.waitFor(() =>
      expect(
        f.port.input.mock.calls.filter(([request]) => request.input.kind === 'key'),
      ).toHaveLength(1),
    )
  })

  it('revokes queued keys on hide and blocks hidden clipboard gestures', async () => {
    const f = fixture()
    await f.ready()
    const pending = deferred<{ requestedMutation: number }>()
    f.port.input.mockReturnValueOnce(pending.promise)
    f.key('KeyA', 'a')
    f.key('KeyB', 'b')
    f.pane.setPresentation('hidden')
    pending.resolve({ requestedMutation: 1 })
    await Promise.resolve()
    expect(f.port.input).toHaveBeenCalledTimes(1)
    const paste = new Event('paste', { cancelable: true })
    f.element.dispatchEvent(paste)
    expect(f.port.clipboardPaste).not.toHaveBeenCalled()
  })

  it('routes explicit context-menu image paste to the bound session and cancels on abort, hide, disallow, or disposal', async () => {
    const f = fixture()
    await expect(f.pane.pasteClipboardImage()).resolves.toBe('target-changed')

    await f.ready()
    f.port.pasteClipboardImage.mockResolvedValueOnce('inserted')
    await expect(f.pane.pasteClipboardImage()).resolves.toBe('inserted')
    expect(f.port.pasteClipboardImage).toHaveBeenCalledWith('session', expect.any(String))

    const inflight = deferred<'inserted'>()
    f.port.pasteClipboardImage.mockReturnValueOnce(inflight.promise)
    const controller = new AbortController()
    const aborted = f.pane.pasteClipboardImage(controller.signal)
    const requestId = f.port.pasteClipboardImage.mock.calls[1]![1]
    controller.abort()
    expect(f.port.cancelPasteClipboardImage).toHaveBeenCalledExactlyOnceWith(requestId)
    inflight.resolve('inserted')
    await expect(aborted).resolves.toBe('target-changed')

    const hiddenInflight = deferred<'inserted'>()
    f.port.pasteClipboardImage.mockReturnValueOnce(hiddenInflight.promise)
    const hiddenPaste = f.pane.pasteClipboardImage()
    const hiddenRequestId = f.port.pasteClipboardImage.mock.calls[2]![1]
    f.pane.setPresentation('hidden')
    expect(f.port.cancelPasteClipboardImage).toHaveBeenLastCalledWith(hiddenRequestId)
    hiddenInflight.resolve('inserted')
    await expect(hiddenPaste).resolves.toBe('target-changed')

    f.pane.setPresentation('visible')
    f.pane.setInputAllowed(false)
    await expect(f.pane.pasteClipboardImage()).resolves.toBe('target-changed')

    f.pane.setInputAllowed(true)
    f.pane.dispose()
    await expect(f.pane.pasteClipboardImage()).resolves.toBe('target-changed')
    expect(f.port.pasteClipboardImage).toHaveBeenCalledTimes(3)
  })

  it('withdraws eligibility without sending queued geometry after disposal', async () => {
    const f = fixture()
    await f.ready()
    f.port.update.mockClear()
    f.pane.setPresentation('hidden')
    f.pane.dispose()
    await vi.waitFor(() => expect(f.port.detach).toHaveBeenCalledOnce())
    expect(f.api.setEligible).toHaveBeenLastCalledWith('native-view', false)
    expect(f.port.update).not.toHaveBeenCalled()
  })

  it('keeps failed native input explicit and releases the view once on disposal', async () => {
    const f = fixture()
    await f.ready()
    f.port.input.mockRejectedValueOnce(new Error('revoked'))
    f.key('Enter', 'Enter')
    await vi.waitFor(() => expect(f.element.textContent).toContain('input unavailable'))
    f.pane.dispose()
    f.pane.dispose()
    await vi.waitFor(() =>
      expect(f.api.unmount).toHaveBeenCalledExactlyOnceWith('native-view'),
    )
    expect(f.port.detach).toHaveBeenCalledExactlyOnceWith('native-view')
  })

  it('ignores a revoked old key failure and flushes only fresh keys after reveal acknowledgement', async () => {
    const f = fixture()
    await f.ready()
    const input = vi.fn()
    f.pane.onInput(input)
    const pending = deferred<{ requestedMutation: number }>()
    f.port.input.mockReturnValueOnce(pending.promise)
    f.key('KeyA', 'a')
    f.key('KeyB', 'b')
    f.pane.setPresentation('hidden')
    f.pane.reparent(f.detail)
    f.pane.setPresentation('visible')
    await vi.waitFor(() =>
      expect(
        f.port.update.mock.calls.filter(([, geometry]) => geometry.visible),
      ).toHaveLength(2),
    )
    f.key('KeyC', 'c')
    expect(f.port.input).toHaveBeenCalledTimes(1)
    pending.reject(new Error('native-view-hidden'))
    await vi.waitFor(() =>
      expect(
        f.port.input.mock.calls.filter(([request]) => request.input.kind === 'key'),
      ).toHaveLength(2),
    )
    expect(
      f.port.input.mock.calls
        .filter(([request]) => request.input.kind === 'key')
        .map(([request]) => (request.input.kind === 'key' ? request.input.text : '')),
    ).toEqual(['a', 'c'])
    expect(input.mock.calls).toEqual([['c']])
    expect(f.element.getAttribute('aria-readonly')).not.toBe('true')
    expect(f.element.textContent).not.toContain('input unavailable')
  })
})

describe('native retained appearance settings', () => {
  it('applies initial settings before geometry and carries the same snapshot to pre-spawn preparation', async () => {
    const f = fixture()
    const appearance = nativePaneAppearance(terminalLifecycleRuntimeOptions())
    f.pane.setAppearance(appearance)
    expect(f.pane.viewport()).toMatchObject({ appearance })
    const applied = deferred<boolean>()
    f.port.appearance.mockReturnValueOnce(applied.promise)
    const binding = f.pane.bind('session')
    await vi.waitFor(() => expect(f.port.appearance).toHaveBeenCalledOnce())
    expect(f.port.update).not.toHaveBeenCalled()
    applied.resolve(true)
    await binding
    await vi.waitFor(() => expect(f.port.update).toHaveBeenCalled())
  })
  it('detaches a view disposed during its initial configuration fence', async () => {
    const f = fixture()
    f.pane.setAppearance(nativePaneAppearance(terminalLifecycleRuntimeOptions()))
    const applied = deferred<boolean>()
    f.port.appearance.mockReturnValueOnce(applied.promise)
    const binding = f.pane.bind('session')
    await vi.waitFor(() => expect(f.port.appearance).toHaveBeenCalledOnce())
    f.pane.dispose()
    applied.resolve(true)
    await binding
    expect(f.port.detach).toHaveBeenCalledExactlyOnceWith('native-view')
    expect(f.api.mount).not.toHaveBeenCalled()
  })
  it('applies hidden font changes to the retained view and reveals without another attachment', async () => {
    const f = fixture()
    f.pane.setAppearance(nativePaneAppearance(terminalLifecycleRuntimeOptions()))
    await f.ready()
    f.pane.setPresentation('hidden')
    const latest = {
      ...nativePaneAppearance(terminalLifecycleRuntimeOptions()),
      fontSize: 19,
    }
    f.pane.setAppearance(latest)
    await vi.waitFor(() =>
      expect(f.port.appearance).toHaveBeenLastCalledWith('native-view', latest),
    )
    f.pane.setPresentation('visible')
    await vi.waitFor(() =>
      expect(f.port.update).toHaveBeenLastCalledWith(
        'native-view',
        expect.objectContaining({ visible: true }),
      ),
    )
    expect(f.port.attach).toHaveBeenCalledOnce()
    expect(f.api.mount).toHaveBeenCalledOnce()
  })
  it('keeps reveal input blocked until visible geometry acknowledges a hidden appearance change', async () => {
    const f = fixture()
    const appearance = nativePaneAppearance(terminalLifecycleRuntimeOptions())
    f.pane.setAppearance(appearance)
    await f.ready()
    f.pane.setPresentation('hidden')
    const applied = deferred<boolean>()
    f.port.appearance.mockReturnValueOnce(applied.promise)
    f.pane.setAppearance({ ...appearance, fontSize: 18 })
    const shown = deferred<void>()
    f.port.update.mockImplementation((_id, geometry) =>
      geometry.visible ? shown.promise : Promise.resolve(),
    )
    f.port.input.mockClear()
    f.pane.setPresentation('visible')
    f.pane.focus()
    applied.resolve(false)
    await vi.waitFor(() =>
      expect(f.port.update).toHaveBeenLastCalledWith(
        'native-view',
        expect.objectContaining({ visible: true }),
      ),
    )
    expect(
      f.port.input.mock.calls.some(
        ([request]) => request.input.kind === 'focus' && request.input.focused,
      ),
    ).toBe(false)
    shown.resolve()
    await vi.waitFor(() =>
      expect(
        f.port.input.mock.calls.some(
          ([request]) => request.input.kind === 'focus' && request.input.focused,
        ),
      ).toBe(true),
    )
  })
  it('flushes a palette snapshot arriving during native apply settlement', async () => {
    const f = fixture()
    await f.ready()
    const appearance = nativePaneAppearance(terminalLifecycleRuntimeOptions())
    const applied = deferred<boolean>()
    f.port.appearance.mockReturnValueOnce(applied.promise)
    f.pane.setAppearance(appearance)
    const latest = { ...appearance, colors: Array(22).fill(0xeeeeee) }
    const submitted = applied.promise.then(() => f.pane.setAppearance(latest))
    applied.resolve(true)
    await submitted
    await vi.waitFor(() => expect(f.port.appearance).toHaveBeenCalledTimes(2))
    expect(f.port.appearance).toHaveBeenLastCalledWith('native-view', latest)
  })
  it('coalesces replaced settings while a native apply is pending and never revives a disposed pane', async () => {
    const f = fixture()
    await f.ready()
    const appearance = nativePaneAppearance(terminalLifecycleRuntimeOptions())
    const applied = deferred<boolean>()
    f.port.appearance.mockReturnValueOnce(applied.promise)
    f.pane.setAppearance(appearance)
    f.pane.setAppearance({ ...appearance, fontSize: 17 })
    const latest = { ...appearance, fontSize: 21 }
    f.pane.setAppearance(latest)
    applied.resolve(true)
    await vi.waitFor(() => expect(f.port.appearance).toHaveBeenCalledTimes(2))
    expect(f.port.appearance).toHaveBeenLastCalledWith('native-view', latest)
    const pending = deferred<boolean>()
    f.port.appearance.mockReturnValueOnce(pending.promise)
    f.pane.setAppearance({ ...appearance, fontSize: 23 })
    f.pane.dispose()
    pending.resolve(true)
    await Promise.resolve()
    expect(f.element.isConnected).toBe(false)
  })
})
