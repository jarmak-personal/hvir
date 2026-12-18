import { vi } from 'vitest'
import type { TerminalPane } from '../../src/renderer/src/terminal/terminal-pane'
import type { NativeTerminalAppearance } from '../../src/shared/native-terminal-appearance'

export function terminalPane(overrides: Partial<TerminalPane> = {}) {
  let element: HTMLElement | undefined
  let input: ((data: string) => void) | undefined
  const pane = {
    disposed: false as boolean,
    focusCalls: 0,
    appearances: [] as NativeTerminalAppearance[],
    presentationPausedValues: [] as boolean[],
    emitInput(data: string) {
      input?.(data)
    },
    selection: {
      status: () => Promise.resolve({ hasSelection: false }),
      read: () => Promise.resolve(undefined),
      selectAll: () => Promise.resolve(),
      clear: () => Promise.resolve(),
      reset: () => Promise.resolve(),
    },
    mount(container) {
      element = document.createElement('div')
      element.className = 'terminal-engine-host'
      element.tabIndex = 0
      element.append(document.createElement('canvas'))
      container.append(element)
    },
    reparent(container) {
      if (element) container.append(element)
    },
    dispose() {
      element?.remove()
      pane.disposed = true
    },
    bind: vi.fn(async (_id: string) => {}),
    viewport: () => ({ width: 640, height: 400, backingScale: 1 }),
    focus() {
      pane.focusCalls++
      element?.focus()
    },
    setInputAllowed: vi.fn(),
    setReadonly: vi.fn(),
    paste: vi.fn(),
    setPresentation(value) {
      pane.presentationPausedValues.push(value === 'hidden')
    },
    setAppearance(value) {
      pane.appearances.push(value)
    },
    onInput(listener) {
      input = listener
      return () => {
        input = undefined
      }
    },
    ...overrides,
  } satisfies TerminalPane & {
    disposed: boolean
    focusCalls: number
    appearances: NativeTerminalAppearance[]
    presentationPausedValues: boolean[]
    emitInput(data: string): void
  }
  return pane
}

export const paneState = { instances: [] as ReturnType<typeof terminalPane>[] }
export function createTerminalRuntimePane() {
  const pane = terminalPane()
  paneState.instances.push(pane)
  return pane
}
