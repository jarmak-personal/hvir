import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  nativeSelectionBrowser,
  nativeSelectionReadinessScript,
  paneScript,
  nativeSelectionHitCensusScript,
  nativeSelectionPointerObservation,
} from '../src/main/smoke/native-terminal-selection-browser'
import {
  nativeSelectionFixture,
  nativeSelectionLargeExpected,
  nativeSelectionLargeRow,
  nativeSelectionRecorderSource,
} from '../src/main/smoke/native-terminal-selection-fixture'
/** Only the recorder's protocol and synthetic goldens; not a native formatter/TTY proof. */
function recorder(block = false) {
  const stdin = Object.assign(new EventEmitter(), {
      setRawMode: vi.fn(),
      resume: vi.fn(),
      pause: vi.fn(),
    }),
    writes: string[] = [],
    exit = vi.fn()
  const stdout = Object.assign(new EventEmitter(), {
    write: (text: string, done?: () => void) => {
      writes.push(text)
      done?.()
      return !(block && (text.includes('unrelated-output') || /^L[0-9]{4}:/.test(text)))
    },
  })
  runInNewContext(
    nativeSelectionRecorderSource(
      80,
      30,
      'file:///fixture/package.json',
      'http://127.0.0.1:12345/native-selection',
    ),
    { process: { stdin, stdout, exit }, Buffer, setTimeout, clearTimeout },
  )
  const emit = (data: string) => stdin.emit('data', Buffer.from(data))
  return {
    stdin,
    stdout,
    writes,
    exit,
    emit,
    command: (name: string) => emit('\x1d' + name + '\x1d'),
    text: () => writes.join(''),
  }
}
function selectionNativeState() {
  return {
    handle: 'same-native-surface',
    session: {
      sessionId: 's',
      instanceId: 'instance',
      ownerId: 7,
      ownerGeneration: 1,
    },
  }
}
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})
describe('same-PTY native selection qualification protocol', () => {
  it('times the actual capture await on success and rejection with bounded spans and a retained worst', async () => {
    let now = 100
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const image = { syntheticImage: true },
      rect = { x: 1, y: 2, width: 30, height: 40 }
    let resolve: (value: typeof image) => void = () => undefined
    const capturePage = vi.fn(
      () =>
        new Promise<typeof image>((yes) => {
          resolve = yes
        }),
    )
    const browser = nativeSelectionBrowser(
      { webContents: { capturePage } } as unknown as Parameters<
        typeof nativeSelectionBrowser
      >[0],
      {} as Parameters<typeof nativeSelectionBrowser>[1],
      { id: 's' } as Parameters<typeof nativeSelectionBrowser>[2],
    )
    try {
      const pending = browser.capture(rect, 'query-highlight')
      expect(capturePage).toHaveBeenCalledExactlyOnceWith(rect)
      expect(browser.captureTiming()).toMatchObject({ count: 1, spans: [] })
      now = 650
      resolve(image)
      await expect(pending).resolves.toBe(image)
      expect(browser.captureTiming().spans[0]).toEqual({
        phase: 'query-highlight',
        fromMs: 100,
        toMs: 650,
        fromEpochMs: performance.timeOrigin + 100,
        toEpochMs: performance.timeOrigin + 650,
        completed: true,
      })
      const failure = new Error('capture-refused')
      let reject: (reason: unknown) => void = () => undefined
      capturePage.mockImplementationOnce(
        () =>
          new Promise<typeof image>((_, no) => {
            reject = no
          }),
      )
      now = 1000
      const refused = browser.capture(rect, 'selection-painted')
      now = 1650
      reject(failure)
      await expect(refused).rejects.toBe(failure)
      expect(browser.captureTiming().worst).toMatchObject({
        phase: 'selection-painted',
        fromMs: 1000,
        toMs: 1650,
        completed: false,
      })
      capturePage.mockResolvedValue(image)
      for (let n = 0; n < 17; n++) {
        now++
        await browser.capture(rect, 'query-highlight')
      }
      capturePage.mockImplementationOnce(() => {
        now += 2000
        return Promise.resolve(image)
      })
      await browser.capture(rect, 'query-highlight')
      expect(capturePage).toHaveBeenCalledTimes(20)
      const timing = browser.captureTiming()
      expect(timing).toMatchObject({ count: 20, truncated: true, unavailable: false })
      expect(timing.spans).toHaveLength(16)
      expect(timing.worst!.toMs - timing.worst!.fromMs).toBe(2000)
      expect(timing.worst).toMatchObject({ phase: 'query-highlight', completed: true })
    } finally {
      clock.mockRestore()
    }
  })

  it.each(['readiness', 'strict'] as const)(
    'refuses a different applied normalized scale in a direct %s layout observation',
    async (mode) => {
      const win = {
        webContents: {
          executeJavaScript: () =>
            Promise.resolve({
              x: 0,
              y: 0,
              width: 100,
              height: 40,
              viewId: 'view',
              dpr: 1.2,
              canvasWidth: 120,
              canvasHeight: 48,
              canvasCssWidth: 100,
              canvasCssHeight: 40,
            }),
        },
      } as unknown as Parameters<typeof nativeSelectionBrowser>[0]
      const native = {
        sessions: { get: selectionNativeState },
        inspectRetained: () =>
          Promise.resolve({
            geometry: { width: 120, height: 48, backingScale: 1 },
          }),
      } as unknown as Parameters<typeof nativeSelectionBrowser>[1]
      const browser = nativeSelectionBrowser(win, native, {
        id: 's',
        instanceId: 'instance',
        ownerId: 7,
        ownerGeneration: 1,
      } as Parameters<typeof nativeSelectionBrowser>[2])
      if (mode === 'readiness')
        await expect(browser.layoutWhenReady()).resolves.toBeUndefined()
      else
        await expect(browser.layout()).rejects.toThrow(
          'native-selection-layout-not-current',
        )
    },
  )

  it('does not complete a finite menu action while its dispatched DOM menu remains present', async () => {
    let present = true,
      settled = false
    const rect = () => ({ x: 0, y: 0, width: 80, height: 40 })
    const button = {
      textContent: 'Select All',
      disabled: false,
      getBoundingClientRect: rect,
    }
    const input = {}
    const canvas = { width: 80, height: 40, getBoundingClientRect: rect }
    const surface = { id: 'native-terminal-view', querySelector: () => canvas }
    const pane = {
      getBoundingClientRect: rect,
      querySelector: (selector: string) => (selector === 'textarea' ? input : surface),
    }
    const panel = { getAttribute: () => 's', querySelector: () => pane }
    const document = {
      querySelector: () => (present ? {} : null),
      querySelectorAll: (selector: string) =>
        selector === '.terminal-surface' ? [panel] : [button],
    }
    const sendInputEvent = vi.fn()
    const win = {
      webContents: {
        getZoomFactor: () => 1,
        executeJavaScript: (script: string) =>
          Promise.resolve(
            runInNewContext(script, { document, devicePixelRatio: 1 }) as unknown,
          ),
        sendInputEvent,
      },
    } as unknown as Parameters<typeof nativeSelectionBrowser>[0]
    const native = {
      sessions: { get: selectionNativeState },
      inspectRetained: () =>
        Promise.resolve({
          geometry: {
            width: 80,
            height: 40,
            backingScale: 1,
            paddingLeft: 0,
            paddingTop: 0,
            cellWidth: 8,
            cellHeight: 10,
          },
        }),
    } as unknown as Parameters<typeof nativeSelectionBrowser>[1]
    const managed = {
      id: 's',
      instanceId: 'instance',
      ownerId: 7,
      ownerGeneration: 1,
    } as Parameters<typeof nativeSelectionBrowser>[2]
    const action = nativeSelectionBrowser(win, native, managed)
      .menu('Select All')
      .then(() => {
        settled = true
      })
    await vi.advanceTimersByTimeAsync(100)
    expect(
      sendInputEvent.mock.calls.map(([event]) => (event as { type: string }).type),
    ).toEqual(['mouseDown', 'mouseUp', 'mouseDown', 'mouseUp'])
    expect(settled).toBe(false)
    present = false
    await vi.advanceTimersByTimeAsync(25)
    await action
    expect(settled).toBe(true)
    expect(sendInputEvent).toHaveBeenCalledTimes(4)
  })

  it.each([1, 2])(
    'uses one finite ordinary separator drag at DPR%s and waits for actual new geometry and drawn current canvas',
    async (scale) => {
      let serial = 3,
        rows = 17,
        missingCanvas = false,
        missingObservations = 0
      let finishDraw!: () => void
      const drawn = new Promise<void>((resolve) => {
        finishDraw = resolve
      })
      const events: { type: string; x?: number; y?: number }[] = []
      const geometry = () => ({
        serial,
        rows,
        columns: 69,
        width: 561 * scale,
        height: (rows * 17 + 6) * scale,
        cellWidth: 8 * scale,
        cellHeight: 17 * scale,
        backingScale: scale,
      })
      const win = {
        webContents: {
          getZoomFactor: () => 1,
          executeJavaScript: (script: string) => {
            if (script.includes('const separator='))
              return Promise.resolve({ x: 265, y: 390 })
            if (script.includes("action:'state'")) return drawn.then(() => true)
            if (missingCanvas) {
              missingObservations++
              return Promise.resolve(undefined)
            }
            return Promise.resolve({
              x: 241,
              y: 400,
              width: 561,
              height: rows * 17 + 6,
              canvasWidth: geometry().width,
              canvasHeight: geometry().height,
              canvasCssWidth: 561,
              canvasCssHeight: rows * 17 + 6,
              dpr: scale,
              viewId: serial === 3 ? 'old' : 'replacement',
            })
          },
          sendInputEvent: (event: (typeof events)[number]) => {
            events.push(event)
            if (event.type === 'mouseUp') {
              serial = 4
              rows = 21
              missingCanvas = true
            }
          },
        },
      } as unknown as Parameters<typeof nativeSelectionBrowser>[0]
      const native = {
        sessions: { get: selectionNativeState },
        inspectRetained: () => Promise.resolve({ geometry: geometry() }),
      } as unknown as Parameters<typeof nativeSelectionBrowser>[1]
      const managed = {
        id: 's',
        instanceId: 'instance',
        ownerId: 7,
        ownerGeneration: 1,
      } as unknown as Parameters<typeof nativeSelectionBrowser>[2]
      const browser = nativeSelectionBrowser(win, native, managed)
      let settled = false
      const proof = browser
        .accommodateGrid(() => true)
        .then((value) => {
          settled = true
          return value
        })
      await vi.waitFor(() => expect(events).toHaveLength(4))
      expect(settled).toBe(false)
      expect(events.map((value) => value.type)).toEqual([
        'mouseMove',
        'mouseDown',
        'mouseMove',
        'mouseUp',
      ])
      expect(events.at(-1)?.y).toBe(322)
      expect(missingObservations).toBeGreaterThan(0)
      missingCanvas = false
      await vi.advanceTimersByTimeAsync(25)
      expect(settled).toBe(false)
      finishDraw()
      expect(await proof).toMatchObject({
        action: true,
        before: { rows: 17 },
        after: { rows: 21 },
        sameNativeState: true,
        currentDraw: true,
      })
      expect(events).toHaveLength(4)
    },
  )

  it('classifies absent or disconnected current elements and known drawn-state refusals inside the renderer, preserving unexpected errors', async () => {
    let connected = false,
      missing = true,
      refusal: string | undefined
    const input = {
        get isConnected() {
          return connected
        },
      },
      canvas = {
        get isConnected() {
          return connected
        },
      },
      surface = {
        id: 'native-terminal-replacement',
        get isConnected() {
          return connected
        },
        querySelector: () => (missing ? undefined : canvas),
      },
      pane = {
        get isConnected() {
          return connected
        },
        querySelector: (selector: string) => (selector === 'textarea' ? input : surface),
      },
      panel = { getAttribute: () => 's', querySelector: () => pane },
      invoke = vi.fn(() =>
        refusal ? Promise.reject(new Error(refusal)) : Promise.resolve({}),
      ),
      context = {
        document: { querySelectorAll: () => [panel] },
        window: { hvir: { invoke } },
      },
      observe = () =>
        runInNewContext(nativeSelectionReadinessScript('s'), context) as Promise<
          boolean | undefined
        >
    expect(await observe()).toBeUndefined()
    expect(invoke).not.toHaveBeenCalled()
    expect(
      () =>
        runInNewContext(`(()=>{${paneScript('s')}return true})()`, context) as unknown,
    ).toThrow('native-selection-elements')
    missing = false
    expect(await observe()).toBeUndefined()
    connected = true
    for (refusal of [
      'cancelled',
      'native-selection-source-stale',
      'native-selection-not-drawn',
      'native-selection-stale',
      'native-selection-unavailable',
    ])
      expect(await observe()).toBe(false)
    refusal = undefined
    expect(await observe()).toBe(true)
    expect(invoke).toHaveBeenLastCalledWith('native-terminal:selection', {
      viewId: 'replacement',
      action: 'state',
    })
    refusal = 'unexpected-native-error'
    await expect(observe()).rejects.toThrow('unexpected-native-error')
  })

  it('never resends the resize gesture when authority is lost before acknowledgement', async () => {
    let current = true
    const events: string[] = []
    const win = {
      webContents: {
        getZoomFactor: () => 1,
        executeJavaScript: (script: string) =>
          Promise.resolve(
            script.includes('const separator=')
              ? { x: 265, y: 390 }
              : { x: 0, y: 0, width: 561, height: 295, dpr: 1 },
          ),
        sendInputEvent: (event: { type: string }) => {
          events.push(event.type)
          if (event.type === 'mouseUp') current = false
        },
      },
    } as unknown as Parameters<typeof nativeSelectionBrowser>[0]
    const native = {
      sessions: { get: selectionNativeState },
      inspectRetained: () =>
        Promise.resolve({
          geometry: {
            serial: 3,
            rows: 17,
            width: 561,
            columns: 69,
            backingScale: 1,
            cellHeight: 17,
          },
        }),
    } as unknown as Parameters<typeof nativeSelectionBrowser>[1]
    const browser = nativeSelectionBrowser(win, native, {
      id: 's',
      instanceId: 'instance',
      ownerId: 7,
      ownerGeneration: 1,
    } as unknown as Parameters<typeof nativeSelectionBrowser>[2])
    await expect(browser.accommodateGrid(() => current)).rejects.toThrow('resize-owner')
    expect(events).toEqual(['mouseMove', 'mouseDown', 'mouseMove', 'mouseUp'])
  })

  it('dismisses an existing menu with Escape before the unchanged independent Ctrl-click, and refuses a non-native hit', async () => {
    let menu = true,
      nativeHit = true
    const events: { type: string; keyCode?: string; modifiers?: string[] }[] = []
    const win = {
      webContents: {
        getZoomFactor: () => 1,
        executeJavaScript: (script: string) =>
          Promise.resolve(
            script.includes('const menus=')
              ? { menus: Number(menu), nativeHit }
              : script.includes('getBoundingClientRect')
                ? { x: 0, y: 0, width: 100, height: 100, dpr: 1 }
                : {},
          ),
        sendInputEvent: (event: (typeof events)[number]) => {
          events.push(event)
          if (event.keyCode === 'Escape') menu = false
        },
      },
    } as unknown as Parameters<typeof nativeSelectionBrowser>[0]
    const native = {
      sessions: { get: selectionNativeState },
      inspectRetained: () =>
        Promise.resolve({
          geometry: {
            width: 100,
            backingScale: 1,
            paddingLeft: 0,
            paddingTop: 0,
            cellWidth: 5,
            cellHeight: 10,
          },
        }),
    } as unknown as Parameters<typeof nativeSelectionBrowser>[1]
    const browser = nativeSelectionBrowser(win, native, {
      id: 's',
      instanceId: 'instance',
      ownerId: 7,
      ownerGeneration: 1,
    } as unknown as Parameters<typeof nativeSelectionBrowser>[2])
    await browser.clicks(4.5, 2.5, 1, ['control'])
    expect(events.map((event) => event.keyCode ?? event.type)).toEqual([
      'Escape',
      'Escape',
      'mouseDown',
      'mouseUp',
    ])
    expect(events.at(-1)?.modifiers).toEqual(['control'])
    expect(browser.menuDismissals).toEqual([
      { visible: true, dismissed: true, nativeHit: true },
    ])
    nativeHit = false
    await expect(browser.clicks(4.5, 2.5, 1, ['control'])).rejects.toThrow(
      'link-hit-not-native',
    )
    expect(events).toHaveLength(4)
  })
  it('observes actual hit order and menu bounds without serializing element text or paths', () => {
    const node = {
      tagName: 'DIV',
      className: 'terminal-context-menu',
      textContent: 'private',
      getAttribute: (name: string) => (name === 'role' ? 'menu' : null),
      getBoundingClientRect: () => ({ x: 1, y: 2, width: 3, height: 4 }),
    }
    const document = {
      querySelectorAll: (selector: string) =>
        selector === '.terminal-context-menu' ? [node] : [],
      elementsFromPoint: vi.fn(() => [node]),
      activeElement: node,
    }
    const value: unknown = runInNewContext(
      nativeSelectionHitCensusScript('session', 12, 34),
      {
        document,
      },
    )
    expect(document.elementsFromPoint).toHaveBeenCalledWith(12, 34)
    expect(value).toMatchObject({
      point: { x: 12, y: 34 },
      menus: 1,
      menuBounds: [{ x: 1, y: 2, width: 3, height: 4 }],
      pane: false,
      canvas: false,
    })
    expect(JSON.stringify(value)).not.toContain('private')
  })
  it('retains numeric viewport, pane, canvas and backing metrics without terminal content', () => {
    const canvas = {
      width: 1600,
      height: 600,
      getBoundingClientRect: () => ({ x: 2, y: 3, width: 800, height: 300 }),
    }
    const pane = {
      hidden: false,
      getAttribute: () => null,
      querySelector: () => canvas,
      querySelectorAll: () => [],
      contains: () => false,
      getBoundingClientRect: () => ({ x: 2, y: 3, width: 800, height: 300 }),
    }
    const panel = { hidden: false, getAttribute: () => 's', querySelector: () => pane }
    const document = {
      querySelectorAll: (selector: string) =>
        selector === '.terminal-surface' ? [panel] : [],
      elementsFromPoint: () => [],
      activeElement: null,
    }
    const value: unknown = runInNewContext(nativeSelectionHitCensusScript('s', 0, 0), {
      document,
      innerWidth: 1000,
      innerHeight: 500,
      devicePixelRatio: 2,
    })
    expect(value).toMatchObject({
      viewport: { width: 1000, height: 500, dpr: 2 },
      canvasBacking: { width: 1600, height: 600 },
      canvasBounds: { width: 800, height: 300 },
      paneBounds: { width: 800, height: 300 },
    })
  })
  it('records only closed pointer/link completion metadata, excluding arbitrary payload fields', () => {
    const observation = nativeSelectionPointerObservation(
      { kind: 'pointer', x: 12, y: 34, button: 1, action: 0, modifiers: 2 },
      { requestedMutation: 9, captured: false, selectionResult: 0, linkCandidate: true },
      'link-external',
    )
    expect(observation).toEqual({
      phase: 'link-external',
      x: 12,
      y: 34,
      button: 1,
      action: 0,
      modifiers: 2,
      captured: false,
      selectionResult: 0,
      linkCandidate: true,
    })
    expect(Object.keys(observation)).not.toContain('requestedMutation')
  })
  it('emits fixed Unicode/whitespace/softwrap goldens and invisible marker controls, accepting only the actual split DSR reply', () => {
    const f = recorder(),
      fixture = nativeSelectionFixture(80)
    expect(f.text()).toBe('\x1b]0;__HVIR_NATIVE_SELECTION_READY__\x07')
    f.command('grid')
    expect(f.text()).toContain('\x1b[?1049h')
    expect(f.text()).toContain('\x1b[48;2;0;0;255;97m' + fixture.word + '\x1b[0m')
    expect(f.text()).toContain('\x1b[7;1H' + fixture.unicode)
    expect(fixture.unicode).toBe('  A界e\u0301B  ')
    expect(fixture.wrap).toBe('w'.repeat(80) + 'tail')
    expect(f.text()).toContain(
      '\x1b]8;;file:///fixture/package.json\x1b\\OSC8-file\x1b]8;;\x1b\\',
    )
    f.emit('\x1b[')
    expect(f.text()).not.toContain('GRID_READY__')
    f.emit('0n')
    expect(f.text()).toContain('GRID_READY__')
    f.command('quit')
    expect(f.exit).toHaveBeenCalledExactlyOnceWith(0)
    expect(f.stdin.setRawMode.mock.calls).toEqual([[true], [false]])
  })
  it('honors backpressure and requires at least64KiB ALREADYwritten before its live selection trigger', async () => {
    const f = recorder(true)
    f.command('continuous-warmup')
    f.emit('\x1b[0n')
    const body = () => f.writes.filter((text) => text.includes('unrelated-output'))
    expect(body()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(20)
    expect(body()).toHaveLength(1)
    for (let n = 0; n < 200 && !f.text().includes('CONTINUOUS_TRIGGER_'); n++)
      f.stdout.emit('drain')
    const index = f.writes.findIndex((text) => text.includes('CONTINUOUS_TRIGGER_'))
    expect(index).toBeGreaterThan(0)
    expect(
      f.writes
        .slice(0, index)
        .filter((text) => text.includes('unrelated-output'))
        .reduce((count, text) => count + Buffer.byteLength(text), 0),
    ).toBeGreaterThanOrEqual(65536)
    expect(
      body().every(
        (text) =>
          text.includes('\x1b7\x1b[29;1H\r\x1b[2Kunrelated-output\x1b8') &&
          !text.includes('\n'),
      ),
    ).toBe(true)
    f.emit('\x03')
    expect(f.text()).toContain('CONTINUOUS_INTERRUPTED_')
    expect(f.stdout.listenerCount('drain')).toBe(0)
  })
  it('streams4096 exact full-width hard rows with no final newline and keeps source/body out of receipt markers', () => {
    const f = recorder(true)
    f.command('large')
    expect(f.writes.filter((text) => /^L[0-9]{4}:/.test(text))).toHaveLength(1)
    for (let n = 0; n < 4096; n++) f.stdout.emit('drain')
    const rows = f.writes.filter((text) => /^L[0-9]{4}:/.test(text))
    expect(rows).toHaveLength(4096)
    expect(rows[0]).toBe(nativeSelectionLargeRow(80, 0) + '\r\n')
    expect(rows.at(-1)).toBe(nativeSelectionLargeRow(80, 4095))
    expect(rows.slice(0, -1).every((text) => text.length === 82)).toBe(true)
    expect(nativeSelectionLargeExpected(80).bytes).toBe(4096 * 81 - 1)
    f.emit('\x1b[0n')
    expect(f.text()).toContain('LARGE_READY__')
    f.emit('\x03')
    expect(f.text()).toContain('\x1b[Hchanged')
    expect(f.text()).toContain('LARGE_INTERRUPTED__')
    f.emit('a')
    expect(f.text()).toContain('LARGE_KEY__')
  })
  it('fails rather than accepting an unexpected raw byte or an unbounded producer', async () => {
    const bad = recorder()
    bad.command('grid')
    bad.emit('xxxx')
    expect(bad.exit).toHaveBeenCalledExactlyOnceWith(2)
    const live = recorder(true)
    live.command('continuous-warmup')
    live.emit('\x1b[0n')
    await vi.advanceTimersByTimeAsync(2000)
    expect(live.exit).toHaveBeenCalledExactlyOnceWith(2)
    expect(live.text()).toContain('FAILED_continuous-deadline')
  })
})
