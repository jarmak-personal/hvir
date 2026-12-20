// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FileTree } from '../src/renderer/src/tree/FileTree'
import { FILE_OPERATION_NOTICE_AUTO_DISMISS_MS } from '../src/renderer/src/tree/file-operation-feedback'
import {
  asHostId,
  hostPath,
  localPath,
  type DirEntry,
  type HostPath,
  type ProjectFileOperationProgress,
  type ProjectFileOperationResult,
} from '../src/shared'
import type { ViewerPathRebindCapability } from '../src/renderer/src/viewer/viewer-path-rebind'
import type { ViewerPathRemovalCapability } from '../src/renderer/src/viewer/viewer-path-removal'

const sshHost = asHostId('ssh:devbox')
const localRoot = localPath('/repo')
const sshRoot = hostPath(sshHost, '/srv/repo')

const viewerPaths: ViewerPathRebindCapability & ViewerPathRemovalCapability = {
  canRebindPath: () => true,
  rebindPath: () => true,
  reviewPathRemoval: () => ({ openCount: 0, dirtyPaths: [] }),
  closeCleanPath: () => ({ openCount: 0, dirtyPaths: [], closedCount: 0 }),
}

let container: HTMLDivElement
let reactRoot: Root
let projectFileEvents: Array<(event: ProjectFileOperationProgress) => void>
let nextOperationSequence: number
let invoke: ReturnType<typeof vi.fn>
let pendingResults: Array<{
  readonly workspaceRoot: HostPath
  readonly operationId: string
  readonly generation: number
  readonly result?: ProjectFileOperationResult
}>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  projectFileEvents = []
  nextOperationSequence = 0
  pendingResults = []
  invoke = vi.fn((channel: string, request?: { readonly path?: HostPath }) => {
    if (channel === 'fs:readdir') {
      const target = request?.path?.path
      const items: readonly DirEntry[] =
        target === '/repo' || target === '/srv/repo'
          ? [{ name: 'existing.md', type: 'file' }]
          : []
      return Promise.resolve({ ok: true, value: items })
    }
    if (channel === 'fs:deletion-disclosure') {
      return Promise.resolve({
        ok: true,
        value: {
          outcome: 'available',
          workspaceRoot: (request as { readonly workspaceRoot: HostPath }).workspaceRoot,
          source: (request as { readonly source: HostPath }).source,
          recovery: 'recoverable',
        },
      })
    }
    if (channel === 'fs:acquire-clipboard-files') {
      return Promise.resolve({
        ok: true,
        value: {
          outcome: 'available',
          grant: {
            grantId: 'grant-1',
            generation: 1,
            items: [{ itemId: 'external:0', name: 'copy.txt', type: 'file' }],
          },
        },
      })
    }
    if (
      channel === 'fs:copy-external' ||
      channel === 'fs:download-entry' ||
      channel === 'fs:delete-entry' ||
      channel === 'fs:move-external'
    ) {
      const seq = (nextOperationSequence += 1)
      const operationId = `op-${seq}`
      const workspaceRoot = (request as { readonly workspaceRoot: HostPath })
        .workspaceRoot
      const entry = { workspaceRoot, operationId, generation: seq }
      pendingResults.push(entry)
      return Promise.resolve({
        ok: true,
        value: {
          outcome: 'started',
          operationId,
          generation: seq,
          itemCount: 1,
        },
      })
    }
    if (channel === 'fs:external-move-disclosure') {
      return Promise.resolve({
        ok: true,
        value: {
          outcome: 'available',
          picker: { kind: 'mixed-multiple', limitation: 'Mixed picker' },
          recovery: 'recoverable',
        },
      })
    }
    if (channel === 'fs:acquire-external-move-files') {
      return Promise.resolve({
        ok: true,
        value: {
          outcome: 'available',
          grant: {
            grantId: 'move-grant',
            generation: 1,
            items: [{ itemId: 'external:0', name: 'moved.txt', type: 'file' }],
          },
        },
      })
    }
    if (channel === 'fs:release-external-move-grant') {
      return Promise.resolve({ ok: true, value: true })
    }
    throw new Error(`Unexpected channel: ${channel}`)
  })
  Object.defineProperty(window, 'hvir', {
    configurable: true,
    value: {
      invoke,
      send: vi.fn(),
      externalFiles: { acquireDropped: vi.fn() },
      on: vi.fn(
        (channel: string, callback: (event: ProjectFileOperationProgress) => void) => {
          if (channel === 'fs:project-file-operation') projectFileEvents.push(callback)
          return () => {
            projectFileEvents = projectFileEvents.filter(
              (candidate) => candidate !== callback,
            )
          }
        },
      ),
    },
  })
  container = document.createElement('div')
  document.body.append(container)
  reactRoot = createRoot(container)
})

afterEach(async () => {
  await act(settle)
  act(() => reactRoot.unmount())
  document
    .querySelectorAll(
      '.file-action-menu, .file-create-backdrop, .file-operation-feedback, .file-copy-progress',
    )
    .forEach((node) => node.remove())
  container.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Files rail completion notice auto-dismissal', () => {
  it.each([
    ['local', localRoot, localPath('/repo/existing.md'), localPath('/repo/copy.txt')],
    [
      'SSH',
      sshRoot,
      hostPath(sshHost, '/srv/repo/existing.md'),
      hostPath(sshHost, '/srv/repo/copy.txt'),
    ],
  ])(
    'auto-dismisses a routine %s copy with detail lines after eight seconds',
    async (_label, root, existingFile, copiedFile) => {
      renderTree(root)
      await waitFor(() => treeRow(existingFile.path) !== undefined)

      await startPasteCopy(existingFile.path)
      await completeLatestOperation({
        items: [
          {
            itemId: 'external:0',
            destination: copiedFile,
            status: 'completed',
            effect: 'copied-file',
          },
        ],
      })

      expect(feedbackNode()?.textContent).toContain('1 entry copied.')
      expect(feedbackNode()?.textContent).toContain('copy.txt: completed')
      expect(dismissButton()).toBeDefined()

      act(() => {
        vi.advanceTimersByTime(FILE_OPERATION_NOTICE_AUTO_DISMISS_MS - 1)
      })
      expect(feedbackNode()).not.toBeNull()

      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(feedbackNode()).toBeNull()
    },
  )

  it('gives each new completion notice its own full eight-second display period', async () => {
    renderTree(localRoot)
    await waitFor(() => treeRow('/repo/existing.md') !== undefined)

    await startPasteCopy('/repo/existing.md')
    await completeLatestOperation({
      items: [
        {
          itemId: 'external:0',
          destination: localPath('/repo/first.txt'),
          status: 'completed',
          effect: 'copied-file',
        },
      ],
    })
    expect(feedbackNode()?.textContent).toContain('first.txt: completed')

    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(feedbackNode()).not.toBeNull()

    await startPasteCopy('/repo/existing.md')
    await completeLatestOperation({
      items: [
        {
          itemId: 'external:0',
          destination: localPath('/repo/second.txt'),
          status: 'completed',
          effect: 'copied-file',
        },
      ],
    })
    expect(feedbackNode()?.textContent).toContain('second.txt: completed')

    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(feedbackNode()?.textContent).toContain('second.txt: completed')

    act(() => {
      vi.advanceTimersByTime(2_999)
    })
    expect(feedbackNode()?.textContent).toContain('second.txt: completed')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(feedbackNode()).toBeNull()
  })

  it('resets the full eight-second period for consecutive identical notices without clearing', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    renderTree(localRoot)
    await waitFor(() => treeRow('/repo/existing.md') !== undefined)

    openPointerMenu('/repo/existing.md')
    await act(settle)
    clickMenuItem('Copy Relative Path')
    await waitFor(
      () =>
        document.querySelector('.file-action-menu') === null &&
        feedbackNode()?.textContent?.includes('Relative Path copied.') === true,
    )

    act(() => {
      vi.advanceTimersByTime(6_000)
    })
    expect(feedbackNode()).not.toBeNull()

    openPointerMenu('/repo/existing.md')
    await act(settle)
    clickMenuItem('Copy Relative Path')
    await waitFor(
      () =>
        writeText.mock.calls.length === 2 &&
        document.querySelector('.file-action-menu') === null,
    )
    await act(settle)

    act(() => {
      vi.advanceTimersByTime(FILE_OPERATION_NOTICE_AUTO_DISMISS_MS - 1)
    })
    expect(feedbackNode()?.textContent).toContain('Relative Path copied.')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(feedbackNode()).toBeNull()
  })

  it('allows manual dismissal of a routine detailed notice while it is visible', async () => {
    renderTree(sshRoot)
    await waitFor(() => treeRow('/srv/repo/existing.md') !== undefined)

    openPointerMenu('/srv/repo/existing.md')
    await act(settle)
    clickMenuItem('Download…')
    await waitFor(() => pendingResults.length === 1)
    await completeLatestOperation({
      items: [
        {
          itemId: 'download:0',
          source: hostPath(sshHost, '/srv/repo/existing.md'),
          destination: localPath('/Downloads/existing.md'),
          status: 'completed',
          effect: 'copied-file',
          sourceDisposition: {
            outcome: 'retained',
            path: hostPath(sshHost, '/srv/repo/existing.md'),
          },
        },
      ],
    })
    expect(feedbackNode()?.textContent).toContain('1 entry downloaded.')
    expect(dismissButton()).toBeDefined()

    act(() => {
      dismissButton()!.click()
    })
    expect(feedbackNode()).toBeNull()

    act(() => {
      vi.advanceTimersByTime(FILE_OPERATION_NOTICE_AUTO_DISMISS_MS * 2)
    })
    expect(feedbackNode()).toBeNull()
  })

  it('keeps partial, uncertain, retained-source, and dirty-tab results visible until dismissed', async () => {
    const closeCleanPath = vi.fn(() => ({
      openCount: 1,
      dirtyPaths: [localPath('/repo/existing.md')],
      closedCount: 0,
    }))
    renderTree(localRoot, { ...viewerPaths, closeCleanPath })
    await waitFor(() => treeRow('/repo/existing.md') !== undefined)

    // 1. Partial copy result stays visible until dismissed.
    await startPasteCopy('/repo/existing.md')
    await completeLatestOperation({
      items: [
        {
          itemId: 'external:0',
          destination: localPath('/repo/a.txt'),
          status: 'completed',
          effect: 'copied-file',
        },
        {
          itemId: 'external:1',
          destination: localPath('/repo/b.txt'),
          status: 'skipped',
          effect: 'none',
          reason: 'Symbolic link skipped',
        },
      ],
    })
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(feedbackNode()?.textContent).toContain('1 copied; 1 not copied.')
    act(() => dismissButton()!.click())
    expect(feedbackNode()).toBeNull()

    // 2. Retained-source external move stays visible until dismissed.
    openPointerMenu('/repo/existing.md')
    await act(settle)
    clickMenuItem('Move External Items Here…')
    await waitFor(() => dialogButton('Choose Files or Folders…') !== undefined)
    act(() => dialogButton('Choose Files or Folders…')!.click())
    await waitFor(() => dialogButton('Move Selected Items') !== undefined)
    act(() => dialogButton('Move Selected Items')!.click())
    await waitFor(() => pendingResults.length === 2)
    await completeLatestOperation({
      items: [
        {
          itemId: 'external:0',
          destination: localPath('/repo/moved.txt'),
          status: 'completed',
          effect: 'copied-file',
          sourceDisposition: { outcome: 'retained' },
          reason: 'Trash failed',
        },
      ],
    })
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(feedbackNode()?.textContent).toContain('1 copied with source retained.')
    act(() => dismissButton()!.click())
    expect(feedbackNode()).toBeNull()

    // 3. Deletion with a dirty tab retained after confirmation stays visible until dismissed.
    openPointerMenu('/repo/existing.md')
    await waitFor(() => menuItem('Move to Trash…') !== undefined)
    clickMenuItem('Move to Trash…')
    act(() =>
      document.querySelector<HTMLFormElement>('.file-deletion-dialog')!.requestSubmit(),
    )
    await waitFor(() => pendingResults.length === 3)
    await completeLatestOperation({
      items: [
        {
          itemId: 'delete:0',
          source: localPath('/repo/existing.md'),
          destination: localPath('/repo/existing.md'),
          status: 'completed',
          effect: 'trashed-entry',
          sourceDisposition: { outcome: 'removed', removedEntries: 1, totalEntries: 1 },
        },
      ],
    })
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(feedbackNode()?.textContent).toContain('retained with unsaved content')
    act(() => dismissButton()!.click())
    expect(feedbackNode()).toBeNull()

    // 4. Uncertain deletion stays visible until dismissed.
    openPointerMenu('/repo/existing.md')
    await waitFor(() => menuItem('Move to Trash…') !== undefined)
    clickMenuItem('Move to Trash…')
    act(() =>
      document.querySelector<HTMLFormElement>('.file-deletion-dialog')!.requestSubmit(),
    )
    await waitFor(() => pendingResults.length === 4)
    await completeLatestOperation({
      items: [
        {
          itemId: 'delete:0',
          source: localPath('/repo/existing.md'),
          destination: localPath('/repo/existing.md'),
          status: 'failed',
          effect: 'deletion-state-unknown',
          sourceDisposition: {
            outcome: 'unknown',
            path: localPath('/repo/existing.md'),
            totalEntries: 1,
          },
          reason: 'Trash outcome could not be verified',
        },
      ],
    })
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(feedbackNode()?.textContent).toContain(
      'Deletion outcome could not be verified.',
    )
    act(() => dismissButton()!.click())
    expect(feedbackNode()).toBeNull()
  })

  it('does not auto-dismiss confirmation dialogs or active copy progress', async () => {
    renderTree(localRoot)
    await waitFor(() => treeRow('/repo/existing.md') !== undefined)

    openPointerMenu('/repo/existing.md')
    await act(settle)
    clickMenuItem('New File…')
    expect(document.querySelector('.file-create-dialog')).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(document.querySelector('.file-create-dialog')).not.toBeNull()
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      document
        .querySelector<HTMLFormElement>('.file-create-dialog')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.querySelector('.file-create-dialog')).toBeNull()

    await startPasteCopy('/repo/existing.md')
    expect(document.querySelector('.file-copy-progress')).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(document.querySelector('.file-copy-progress')).not.toBeNull()
  })
})

function renderTree(
  root: HostPath,
  viewer: ViewerPathRebindCapability & ViewerPathRemovalCapability = viewerPaths,
): void {
  act(() => {
    reactRoot.render(
      <FileTree
        root={root}
        refreshVersion={0}
        searchRefreshVersion={0}
        ignoredRefreshVersion={0}
        onOpen={vi.fn()}
        viewerPathRebind={viewer}
        onWorkspaceContentChanged={vi.fn()}
        gitEnabled={false}
      />,
    )
  })
}

async function startPasteCopy(rowPath: string): Promise<void> {
  const before = pendingResults.length
  const row = treeRow(rowPath)!
  row.focus()
  act(() => {
    row.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true }),
    )
  })
  await waitFor(() => pendingResults.length === before + 1)
}

async function completeLatestOperation(
  payload: Pick<
    Extract<ProjectFileOperationResult, { readonly outcome: 'completed' }>,
    'items'
  >,
): Promise<void> {
  const op = pendingResults.at(-1)!
  const event: ProjectFileOperationProgress = {
    workspaceRoot: op.workspaceRoot,
    operationId: op.operationId,
    generation: op.generation,
    phase: 'completed',
    completedItems: payload.items.length,
    totalItems: payload.items.length,
    result: {
      outcome: 'completed',
      operationId: op.operationId,
      generation: op.generation,
      items: payload.items,
    },
  }
  act(() => {
    for (const listener of projectFileEvents) listener(event)
  })
  await act(settle)
}

function openPointerMenu(path: string): void {
  act(() => {
    treeRow(path)!.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, clientX: 18, clientY: 22 }),
    )
  })
}

function clickMenuItem(label: string): void {
  act(() => menuItem(label)!.click())
}

function menuItem(label: string): HTMLButtonElement | undefined {
  return [
    ...document.querySelectorAll<HTMLButtonElement>('.file-action-menu button'),
  ].find((button) => button.textContent?.trim() === label)
}

function dialogButton(label: string): HTMLButtonElement | undefined {
  return [
    ...document.querySelectorAll<HTMLButtonElement>('.file-external-move-dialog button'),
  ].find((button) => button.textContent?.trim() === label)
}

function treeRow(path: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('[role="treeitem"]')].find(
    (row) => row.dataset.filePath === path,
  )
}

function feedbackNode(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.file-operation-feedback')
}

function dismissButton(): HTMLButtonElement | undefined {
  return [
    ...document.querySelectorAll<HTMLButtonElement>('.file-operation-feedback button'),
  ].find((button) => button.textContent?.trim() === 'Dismiss')
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (condition()) return
    await act(async () => Promise.resolve())
  }
  throw new Error('Timed out waiting for Files rail notice state')
}

async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}
