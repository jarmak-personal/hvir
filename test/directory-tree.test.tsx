// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DirectoryTree } from '../src/renderer/src/tree/DirectoryTree'
import { TREE_ROW_HEIGHT } from '../src/renderer/src/tree/directory-tree-model'
import {
  asHostId,
  hostPath,
  localPath,
  type DirEntry,
  type FileType,
  type HostPath,
} from '../src/shared'

let host: HTMLDivElement
let scrollBox: HTMLDivElement
let reactRoot: Root
let originalScrollIntoView: PropertyDescriptor | undefined
const scrollIntoView = vi.fn()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  originalScrollIntoView = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollIntoView',
  )
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: scrollIntoView,
  })
  scrollIntoView.mockReset()
  host = document.createElement('div')
  scrollBox = document.createElement('div')
  scrollBox.style.overflowY = 'auto'
  host.append(scrollBox)
  document.body.append(host)
  reactRoot = createRoot(scrollBox)
})

afterEach(async () => {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  })
  act(() => reactRoot.unmount())
  host.remove()
  if (originalScrollIntoView) {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('DirectoryTree wide directory responsiveness and lifecycle', () => {
  it('bounds mounted rows for a 10,000-entry directory and supports scrolling, End/Home/ArrowLeft navigation, and demand-scoped ignore checks', async () => {
    const root = localPath('/repo')
    const wideEntries: readonly DirEntry[] = Array.from(
      { length: 10_000 },
      (_, index) => ({
        name: `file-${9_999 - index}.ts`,
        type: 'file',
      }),
    )
    const loadIgnoredEntries = vi.fn((_dir: HostPath, names: readonly string[]) =>
      Promise.resolve(new Set(names.filter((name) => name === 'file-9999.ts'))),
    )
    const onOpenFile = vi.fn()

    act(() => {
      reactRoot.render(
        <DirectoryTree
          root={root}
          rootLabel="repo"
          loadEntries={() => Promise.resolve(wideEntries)}
          loadIgnoredEntries={loadIgnoredEntries}
          onOpenFile={onOpenFile}
        />,
      )
    })

    await waitFor(() => rowByPath('/repo/file-0.ts') !== undefined)

    // Mounted DOM rows must remain bounded far below 10,000.
    const initialRows = allTreeRows()
    expect(initialRows.length).toBeGreaterThan(10)
    expect(initialRows.length).toBeLessThan(100)
    expect(initialRows[1]?.dataset.filePath).toBe('/repo/file-0.ts')
    expect(initialRows[2]?.dataset.filePath).toBe('/repo/file-1.ts')
    expect(initialRows[11]?.dataset.filePath).toBe('/repo/file-10.ts')
    expect(rowByPath('/repo/file-9999.ts')).toBeUndefined()

    // Ignore lookup must only inspect the rendered window, not all 10,000 names.
    await waitFor(() => loadIgnoredEntries.mock.calls.length > 0)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const totalCheckedInitially = loadIgnoredEntries.mock.calls.reduce(
      (sum, [, names]) => sum + names.length,
      0,
    )
    expect(totalCheckedInitially).toBeLessThan(120)

    // Keyboard End jumps across 10,000 entries to mount and focus file-9999.ts.
    const rootRow = rowByPath('/repo')!
    rootRow.focus()
    await act(async () => {
      rootRow.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => rowByPath('/repo/file-9999.ts') !== undefined)
    const lastRow = rowByPath('/repo/file-9999.ts')!
    expect(document.activeElement).toBe(lastRow)
    expect(allTreeRows().length).toBeLessThan(100)

    // Demand-scoped ignore check marks file-9999.ts once scrolled into view.
    await waitFor(() => lastRow.classList.contains('gitignored'))

    // Users can still open the last entry.
    await act(async () => {
      lastRow.click()
      await Promise.resolve()
    })
    expect(onOpenFile).toHaveBeenCalledWith(
      localPath('/repo/file-9999.ts'),
      false,
      'keyboard',
    )

    // ArrowLeft from row 10,000 returns focus to its off-screen parent directory (/repo).
    await act(async () => {
      lastRow.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowLeft',
          bubbles: true,
          cancelable: true,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => rowByPath('/repo') !== undefined)
    expect(document.activeElement).toBe(rowByPath('/repo'))
  })

  it('bounds mounted rows when several wide directories are expanded simultaneously', async () => {
    const root = localPath('/repo')
    const wideA: readonly DirEntry[] = Array.from({ length: 5_000 }, (_, i) => ({
      name: `a-${i}.ts`,
      type: 'file',
    }))
    const wideB: readonly DirEntry[] = Array.from({ length: 5_000 }, (_, i) => ({
      name: `b-${i}.ts`,
      type: 'file',
    }))

    act(() => {
      reactRoot.render(
        <DirectoryTree
          root={root}
          rootLabel="repo"
          loadEntries={(path) => {
            if (path.path === '/repo') {
              return Promise.resolve([
                { name: 'alpha', type: 'dir' },
                { name: 'beta', type: 'dir' },
              ])
            }
            if (path.path === '/repo/alpha') return Promise.resolve(wideA)
            if (path.path === '/repo/beta') return Promise.resolve(wideB)
            return Promise.resolve([])
          }}
        />,
      )
    })

    await waitFor(() => rowByPath('/repo/beta') !== undefined)
    act(() => {
      rowByPath('/repo/alpha')!.click()
      rowByPath('/repo/beta')!.click()
    })
    await waitFor(() => rowByPath('/repo/alpha/a-0.ts') !== undefined)

    // Scroll to the boundary between alpha and beta (~row 5002 * 25px = 125050px)
    act(() => {
      scrollBox.scrollTop = 5_000 * 25
      scrollBox.dispatchEvent(new Event('scroll'))
    })

    await waitFor(() => rowByPath('/repo/beta/b-0.ts') !== undefined)
    expect(rowByPath('/repo/alpha/a-4999.ts')).toBeDefined()
    expect(allTreeRows().length).toBeLessThan(100)
  })

  it('supports explicit reveal and folder-picker selection for wide SSH directories', async () => {
    const sshHost = asHostId('ssh:prod')
    const root = hostPath(sshHost, '/')
    const wideDirs: readonly DirEntry[] = Array.from({ length: 4_000 }, (_, i) => ({
      name: `service-${i}`,
      type: 'dir',
    }))
    const onSelectDirectory = vi.fn()
    const target = hostPath(sshHost, '/srv/service-3500')

    act(() => {
      reactRoot.render(
        <DirectoryTree
          root={root}
          rootLabel="/"
          showFiles={false}
          selected={target}
          revealRequest={{ path: target, token: 1 }}
          onSelectDirectory={onSelectDirectory}
          loadEntries={(path) => {
            if (path.path === '/') {
              return Promise.resolve([
                { name: 'srv', type: 'dir' },
                { name: 'README.md', type: 'file' },
              ])
            }
            if (path.path === '/srv') return Promise.resolve(wideDirs)
            return Promise.resolve([])
          }}
        />,
      )
    })

    await waitFor(() => rowByPath('/srv/service-3500') !== undefined)
    const revealed = rowByPath('/srv/service-3500')!
    expect(revealed.dataset.fileHost).toBe('ssh:prod')
    expect(revealed.getAttribute('aria-selected')).toBe('true')
    expect(revealed.getAttribute('aria-expanded')).toBe('true')
    expect(scrollIntoView.mock.instances).toContain(revealed)
    expect(allTreeRows().length).toBeLessThan(100)
    expect(rowByPath('/README.md')).toBeUndefined()

    act(() => {
      revealed.click()
    })
    expect(onSelectDirectory).toHaveBeenCalledWith(target)
    expect(revealed.getAttribute('aria-expanded')).toBe('false')
  })

  it('rejects late listing and symlink results and notifies onExpandedChange when closing or replacing a directory', async () => {
    const rootA = localPath('/repo-a')
    const rootB = hostPath(asHostId('ssh:remote'), '/repo-b')
    let resolveWide: ((entries: readonly DirEntry[]) => void) | undefined
    let resolveLink: ((type: FileType) => void) | undefined
    const expandedEvents: [string, boolean][] = []

    const renderWithRoot = (currentRoot: HostPath) => {
      act(() => {
        reactRoot.render(
          <DirectoryTree
            root={currentRoot}
            onExpandedChange={(path, expanded) => {
              expandedEvents.push([`${path.hostId}:${path.path}`, expanded])
            }}
            loadEntries={(path) => {
              if (path.path === '/repo-a') {
                return Promise.resolve([
                  { name: 'slow', type: 'dir' },
                  { name: 'link', type: 'symlink' },
                ])
              }
              if (path.path === '/repo-a/slow') {
                return new Promise<readonly DirEntry[]>((resolve) => {
                  resolveWide = resolve
                })
              }
              if (path.path === '/repo-b') {
                return Promise.resolve([{ name: 'remote.ts', type: 'file' }])
              }
              return Promise.resolve([])
            }}
            resolveEntry={() =>
              new Promise<FileType>((resolve) => {
                resolveLink = resolve
              })
            }
          />,
        )
      })
    }

    renderWithRoot(rootA)
    await waitFor(() => rowByPath('/repo-a/slow') !== undefined)

    // Expand 'slow', then immediately close it before its load resolves
    act(() => {
      rowByPath('/repo-a/slow')!.click()
    })
    await waitFor(() => resolveWide !== undefined)
    expect(expandedEvents).toContainEqual(['local:/repo-a/slow', true])

    act(() => {
      rowByPath('/repo-a/slow')!.click()
    })
    expect(expandedEvents).toContainEqual(['local:/repo-a/slow', false])

    // Resolve the late listing: must be ignored and must not mount rows
    await act(async () => {
      resolveWide?.([{ name: 'ghost.ts', type: 'file' }])
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
    expect(rowByPath('/repo-a/slow/ghost.ts')).toBeUndefined()
    expect(rowByPath('/repo-a/slow')?.getAttribute('aria-expanded')).toBe('false')

    // Now replace rootA with rootB while rootA's symlink resolution is still pending
    renderWithRoot(rootB)
    await waitFor(() => rowByPath('/repo-b/remote.ts') !== undefined)
    expect(expandedEvents).toContainEqual(['local:/repo-a', false])
    expect(expandedEvents).toContainEqual(['ssh:remote:/repo-b', true])

    await act(async () => {
      resolveLink?.('dir')
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
    expect(rowByPath('/repo-a/link')).toBeUndefined()
    expect(rowByPath('/repo-b/remote.ts')?.dataset.fileHost).toBe('ssh:remote')
  })

  it('constrains virtualized error rows to the fixed row height and preserves downstream row offsets and navigation', async () => {
    const root = localPath('/repo')
    const longError =
      'Permission denied while opening /repo/restricted over ssh:prod — ' +
      'ensure remote directory permissions allow listing this subtree and retry.'
    const siblingFiles: readonly DirEntry[] = Array.from({ length: 200 }, (_, i) => ({
      name: `item-${i}.ts`,
      type: 'file',
    }))

    act(() => {
      reactRoot.render(
        <DirectoryTree
          root={root}
          rootLabel="repo"
          loadEntries={(path) => {
            if (path.path === '/repo') {
              return Promise.resolve([
                { name: 'restricted', type: 'dir' },
                { name: 'siblings', type: 'dir' },
              ])
            }
            if (path.path === '/repo/restricted') {
              return Promise.reject(new Error(longError))
            }
            if (path.path === '/repo/siblings') {
              return Promise.resolve(siblingFiles)
            }
            return Promise.resolve([])
          }}
        />,
      )
    })

    await waitFor(() => rowByPath('/repo/restricted') !== undefined)
    act(() => {
      rowByPath('/repo/restricted')!.click()
      rowByPath('/repo/siblings')!.click()
    })

    await waitFor(() => scrollBox.querySelector('.tree-error-row') !== null)
    await waitFor(() => rowByPath('/repo/siblings/item-0.ts') !== undefined)

    const errorRow = scrollBox.querySelector<HTMLDivElement>('.tree-error.tree-error-row')
    expect(errorRow).not.toBeNull()
    expect(errorRow?.textContent).toBe(longError)
    expect(errorRow?.getAttribute('title')).toBe(longError)

    // Keyboard ArrowDown from the failed directory skips the non-focusable error row
    // directly to the next sibling directory.
    const restrictedRow = rowByPath('/repo/restricted')!
    restrictedRow.focus()
    await act(async () => {
      restrictedRow.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      )
      await Promise.resolve()
    })
    expect(document.activeElement).toBe(rowByPath('/repo/siblings'))

    // Virtual height accounts for: root (1) + restricted (1) + error (1) + siblings (1) + 200 files = 204 rows.
    // Scrolling near the end mounts the exact tail row and computes the expected top spacer offset.
    await act(async () => {
      rowByPath('/repo/siblings')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => rowByPath('/repo/siblings/item-199.ts') !== undefined)
    expect(document.activeElement).toBe(rowByPath('/repo/siblings/item-199.ts'))

    const spacers = [
      ...scrollBox.querySelectorAll<HTMLDivElement>('.tree-virtual-spacer'),
    ]
    expect(spacers.length).toBeGreaterThanOrEqual(1)
    const totalSpacerHeight = spacers.reduce(
      (sum, spacer) => sum + Number.parseInt(spacer.style.height, 10),
      0,
    )
    const mountedCount = scrollBox.querySelectorAll(
      '[role="treeitem"], .tree-error-row',
    ).length
    expect(totalSpacerHeight + mountedCount * TREE_ROW_HEIGHT).toBe(204 * TREE_ROW_HEIGHT)
  })
})

function allTreeRows(): HTMLButtonElement[] {
  return [...scrollBox.querySelectorAll<HTMLButtonElement>('[role="treeitem"]')]
}

function rowByPath(path: string): HTMLButtonElement | undefined {
  return allTreeRows().find((row) => row.dataset.filePath === path)
}

async function waitFor(
  condition: () => boolean,
  describeState?: () => string,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
    })
  }
  throw new Error(
    `Timed out waiting for DirectoryTree state${describeState ? `: ${describeState()}` : ''}`,
  )
}
