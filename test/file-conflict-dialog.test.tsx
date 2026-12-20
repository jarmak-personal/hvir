// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FileTree } from '../src/renderer/src/tree/FileTree'
import {
  asHostId,
  hostPath,
  localPath,
  type HostPath,
  type ProjectFileOperationProgress,
} from '../src/shared'

const sshRoot = hostPath(asHostId('ssh:conflict-fixture'), '/srv/repo')

describe('FileConflictDialog through Files rail', () => {
  let container: HTMLDivElement
  let reactRoot: Root
  let invoke: ReturnType<typeof vi.fn>
  let listeners: Set<(event: ProjectFileOperationProgress) => void>

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    listeners = new Set()
    invoke = vi.fn(async (channel: string, request?: { readonly path?: HostPath }) => {
      if (channel === 'fs:readdir') {
        return {
          ok: true,
          value:
            request?.path?.path === '/srv/repo'
              ? [
                  { name: 'report.html', type: 'file' },
                  { name: 'assets', type: 'dir' },
                ]
              : [],
        }
      }
      if (channel === 'fs:download-entry') {
        return {
          ok: true,
          value: {
            outcome: 'started',
            operationId: 'op-1',
            generation: 2,
            itemCount: 1,
          },
        }
      }
      if (channel === 'fs:acquire-clipboard-files') {
        return {
          ok: true,
          value: {
            outcome: 'available',
            grant: { grantId: 'g-1', generation: 1, items: [] },
          },
        }
      }
      if (channel === 'fs:copy-external') {
        return {
          ok: true,
          value: {
            outcome: 'started',
            operationId: 'op-upload',
            generation: 3,
            itemCount: 1,
          },
        }
      }
      if (channel === 'fs:resolve-file-conflict') return { ok: true, value: true }
      if (channel === 'fs:deletion-disclosure') return new Promise(() => undefined)
      throw new Error(`Unexpected IPC channel: ${channel}`)
    })
    Object.defineProperty(window, 'hvir', {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        externalFiles: { acquireDropped: vi.fn() },
        on(_channel: string, listener: (event: ProjectFileOperationProgress) => void) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      },
    })
    container = document.createElement('div')
    document.body.append(container)
    reactRoot = createRoot(container)
  })

  afterEach(() => {
    act(() => reactRoot.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  async function render() {
    await act(async () => {
      reactRoot.render(
        <FileTree
          root={sshRoot}
          refreshVersion={0}
          searchRefreshVersion={0}
          ignoredRefreshVersion={0}
          gitEnabled={false}
          viewerPathRebind={{
            canRebindPath: () => true,
            rebindPath: () => true,
            reviewPathRemoval: () => ({ openCount: 0, dirtyPaths: [] }),
            closeCleanPath: () => ({ openCount: 0, dirtyPaths: [], closedCount: 0 }),
          }}
          onWorkspaceContentChanged={() => undefined}
          onOpen={() => undefined}
        />,
      )
      await Promise.resolve()
    })
  }

  async function emit(event: ProjectFileOperationProgress) {
    await act(async () => {
      for (const listener of listeners) listener(event)
      await Promise.resolve()
    })
  }

  it.each(['replace', 'skip', 'cancel'] as const)(
    'prompts for an existing download entry, focuses Cancel safely, and dispatches %s',
    async (decision) => {
      await render()
      const row = container.querySelector<HTMLElement>(
        '[data-file-path="/srv/repo/assets"]',
      )!
      await act(async () => {
        row.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
        )
        await Promise.resolve()
      })
      const downloadItem = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find((button) => button.textContent === 'Download…')!
      await act(async () => {
        downloadItem.click()
        await Promise.resolve()
      })

      await emit({
        workspaceRoot: sshRoot,
        operationId: 'op-1',
        generation: 2,
        phase: 'awaiting-conflict',
        completedItems: 0,
        totalItems: 1,
        currentName: 'assets',
        conflict: {
          conflictId: 'conflict-1',
          itemId: 'download:0',
          name: 'assets',
          destination: localPath('/local-project/assets'),
          sourceType: 'directory',
          existingType: 'dir',
        },
      })

      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
      expect(dialog).not.toBeNull()
      expect(dialog!.textContent).toContain('local:/local-project/assets')
      expect(dialog!.textContent).toContain('rather than merging')

      const buttons = [...dialog!.querySelectorAll<HTMLButtonElement>('button')]
      const cancelBtn = buttons.find((button) => button.textContent === 'Cancel')!
      expect(document.activeElement).toBe(cancelBtn)

      const label =
        decision === 'replace' ? 'Replace' : decision === 'skip' ? 'Skip' : 'Cancel'
      const chosen = buttons.find((button) => button.textContent === label)!
      await act(async () => {
        chosen.click()
        chosen.click() // duplicate click must be ignored
        await Promise.resolve()
      })

      expect(
        invoke.mock.calls.filter(([channel]) => channel === 'fs:resolve-file-conflict'),
      ).toEqual([
        [
          'fs:resolve-file-conflict',
          {
            operationId: 'op-1',
            generation: 2,
            conflictId: 'conflict-1',
            decision,
          },
        ],
      ])

      await emit({
        workspaceRoot: sshRoot,
        operationId: 'op-1',
        generation: 2,
        phase: 'downloading',
        completedItems: 0,
        totalItems: 1,
        transferStage: 'transferring',
        completedEntries: 120,
        totalEntries: 5000,
        currentName: 'assets',
      })
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(document.querySelector('.file-copy-progress')?.textContent).toContain(
        'transferring · 120 / 5,000 entries',
      )

      await emit({
        workspaceRoot: sshRoot,
        operationId: 'op-1',
        generation: 2,
        phase: 'downloading',
        completedItems: 0,
        totalItems: 1,
        transferStage: 'verifying',
        completedEntries: 4000,
        totalEntries: 10000,
        currentName: 'assets',
      })
      expect(document.querySelector('.file-copy-progress')?.textContent).toContain(
        'verifying · 4,000 / 10,000 entries',
      )
    },
  )

  it('cancels an upload conflict dialog on Escape', async () => {
    await render()
    const row = container.querySelector<HTMLElement>(
      '[data-file-path="/srv/repo/assets"]',
    )!
    await act(async () => {
      row.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'v',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
      await Promise.resolve()
    })

    await emit({
      workspaceRoot: sshRoot,
      operationId: 'op-upload',
      generation: 3,
      phase: 'awaiting-conflict',
      completedItems: 0,
      totalItems: 1,
      currentName: 'report.html',
      conflict: {
        conflictId: 'conflict-upload',
        itemId: 'external:0',
        name: 'report.html',
        destination: hostPath(sshRoot.hostId, '/srv/repo/assets/report.html'),
        sourceType: 'file',
        existingType: 'file',
      },
    })

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    await act(async () => {
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
      await Promise.resolve()
    })

    expect(invoke).toHaveBeenCalledWith('fs:resolve-file-conflict', {
      operationId: 'op-upload',
      generation: 3,
      conflictId: 'conflict-upload',
      decision: 'cancel',
    })
  })
})
