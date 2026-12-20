// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TerminalBareNamePickerDialog } from '../src/renderer/src/workbench/TerminalBareNamePickerDialog'
import { localPath } from '../src/shared'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('TerminalBareNamePickerDialog', () => {
  it('lists workspace-relative paths in order, navigates with arrows, and selects a row', () => {
    const onSelect = vi.fn()
    const onCancel = vi.fn()
    const first = localPath('/repo/packages/web/design.md')
    const second = localPath('/repo/docs/design.md')

    act(() => {
      root.render(
        <TerminalBareNamePickerDialog
          request={{
            bareName: 'design.md',
            root: localPath('/repo'),
            incomplete: false,
            position: { line: 18, column: 2 },
            matches: [
              { path: first, relativePath: 'packages/web/design.md' },
              { path: second, relativePath: 'docs/design.md' },
            ],
          }}
          onSelect={onSelect}
          onCancel={onCancel}
        />,
      )
    })

    expect(container.querySelector('[data-terminal-bare-name-picker]')).not.toBeNull()
    expect(container.querySelector('[data-terminal-bare-name-incomplete]')).toBeNull()
    expect(container.textContent).toContain('design.md:18:2')

    const rows = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-terminal-bare-name-match]'),
    ]
    expect(rows.map((row) => row.textContent?.trim())).toEqual([
      'packages/web/design.md',
      'docs/design.md',
    ])

    act(() => {
      rows[0]!.focus()
      rows[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      )
    })
    expect(document.activeElement).toBe(rows[1])

    act(() => {
      rows[1]!.click()
    })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(second)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('shows the incomplete-search note and dismisses on Escape and Cancel', () => {
    const onSelect = vi.fn()
    const onCancel = vi.fn()

    act(() => {
      root.render(
        <TerminalBareNamePickerDialog
          request={{
            bareName: 'design.md',
            root: localPath('/repo'),
            incomplete: true,
            matches: [
              { path: localPath('/repo/docs/design.md'), relativePath: 'docs/design.md' },
            ],
          }}
          onSelect={onSelect}
          onCancel={onCancel}
        />,
      )
    })

    const note = container.querySelector('[data-terminal-bare-name-incomplete]')
    expect(note?.textContent).toContain('incomplete')

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(onCancel).toHaveBeenCalledTimes(1)

    const cancel = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Cancel',
    )
    act(() => {
      cancel?.click()
    })
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('renders an empty partial-results state with the incomplete note and focuses Cancel', () => {
    const onSelect = vi.fn()
    const onCancel = vi.fn()

    act(() => {
      root.render(
        <TerminalBareNamePickerDialog
          request={{
            bareName: 'design.md',
            root: localPath('/repo'),
            incomplete: true,
            matches: [],
          }}
          onSelect={onSelect}
          onCancel={onCancel}
        />,
      )
    })

    const note = container.querySelector('[data-terminal-bare-name-incomplete]')
    expect(note?.textContent).toContain('incomplete')
    expect(note?.textContent).toContain('no matching files')
    expect(container.querySelector('.terminal-bare-name-list')).toBeNull()
    expect(container.querySelectorAll('[data-terminal-bare-name-match]')).toHaveLength(0)

    const cancel = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Cancel',
    )
    expect(cancel?.hasAttribute('data-modal-initial')).toBe(true)
    act(() => {
      cancel?.click()
    })
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onSelect).not.toHaveBeenCalled()
  })
})
