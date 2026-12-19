// @vitest-environment happy-dom

import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ElectronClipboardPngSource } from '../src/main/harness/electron-clipboard-image'
import {
  RemoteImagePasteCoordinator,
  type RemoteImagePasteStoragePort,
} from '../src/main/harness/remote-image-paste'
import type { IpcRegistrar } from '../src/main/ipc/authority-router'
import { registerImagePasteIpc } from '../src/main/ipc/features/image-paste'
import type { ProjectHost, PtyExit } from '../src/main/project-host'
import type { ManagedPty } from '../src/main/pty/pty-supervisor'
import type { RendererOwner } from '../src/main/renderer-resource-scopes'
import { TerminalContextMenu } from '../src/renderer/src/terminal/TerminalContextMenu'
import {
  TerminalContextMenuOwner,
  type TerminalContextMenuTarget,
} from '../src/renderer/src/terminal/terminal-context-menu-target'
import { useTerminalContextMenu } from '../src/renderer/src/terminal/use-terminal-context-menu'
import {
  asHarnessProviderId,
  asHostId,
  hostPath,
  type HostPath,
  type TerminalClipboardImagePasteResult,
} from '../src/shared'
import { terminalPane } from './fixtures/terminal-pane'

let hostElement: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  hostElement = document.createElement('div')
  document.body.append(hostElement)
  root = createRoot(hostElement)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function MenuHarness({
  target,
  readText,
}: {
  readonly target: TerminalContextMenuTarget
  readonly readText: () => Promise<string>
}): ReactElement {
  const controller = useTerminalContextMenu(() => target)
  return (
    <>
      <div
        className="terminal-test-target"
        tabIndex={0}
        onContextMenu={controller.openFromPointer}
      />
      <TerminalContextMenu
        controller={controller}
        onSearch={vi.fn()}
        onSplit={vi.fn()}
        onFork={vi.fn()}
        forkAvailability={{
          available: false,
          reason: 'This terminal does not support exact conversation forks.',
        }}
        onOpenSettings={vi.fn()}
        readText={readText}
      />
    </>
  )
}

async function openAndClickPaste(): Promise<void> {
  const target = hostElement.querySelector<HTMLDivElement>('.terminal-test-target')
  if (!target) throw new Error('Missing terminal target')
  await act(async () => {
    await Promise.resolve()
    target.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 20,
      }),
    )
  })
  const pasteButton = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((candidate) => candidate.textContent?.startsWith('Paste'))
  if (!pasteButton) throw new Error('Missing Paste menu item')
  await act(async () => {
    pasteButton.click()
    await Promise.resolve()
  })
}

function wireImagePasteIpc(coordinator: RemoteImagePasteCoordinator) {
  let invokePaste!: (
    req: { readonly id: string; readonly requestId: string },
    ctx: { owner: () => RendererOwner },
  ) => Promise<TerminalClipboardImagePasteResult>
  let sendCancel!: (
    req: { readonly requestId: string },
    ctx: { owner: () => RendererOwner },
  ) => void
  registerImagePasteIpc(
    {
      handle: (ch: string, fn: typeof invokePaste) => {
        if (ch === 'terminal:paste-clipboard-image') invokePaste = fn
      },
      handleSend: (ch: string, fn: typeof sendCancel) => {
        if (ch === 'terminal:paste-clipboard-image-cancel') sendCancel = fn
      },
    } as unknown as IpcRegistrar,
    { remoteImagePaste: coordinator },
  )
  return { invokePaste, sendCancel }
}

describe('terminal context-menu SSH image paste integration', () => {
  it.each(['codex', 'claude-code'] as const)(
    'wires right-click Paste end to end through IPC, coordinator, clipboard PNG, staging, and %s PTY path insertion',
    async (providerName) => {
      const ownerId: RendererOwner = { id: 7, generation: 3 }
      const remoteId = asHostId('ssh:ubuntu-2604')
      const remoteRoot = hostPath(remoteId, '/srv/project')
      const stagedPath = hostPath(
        remoteId,
        `/run/user/1000/hvir/image-paste/paste.${providerName.replace('-', '')}/image.png`,
      )
      const ptyId = `term-${providerName}`
      const managed: ManagedPty = {
        id: ptyId,
        instanceId: `inst-${providerName}`,
        hostId: remoteId,
        workspaceRoot: remoteRoot,
        cwd: remoteRoot,
        ownerId: ownerId.id,
        ownerGeneration: ownerId.generation,
        providerId: asHarnessProviderId(providerName),
        capabilities: {
          sessionIdentity: 'none',
          exactResume: false,
          contextPresentation: 'none',
        },
        resumed: false,
        identityStatus: 'discovering',
        pid: 4242,
        startedAt: 1,
      }
      const exitListeners = new Set<(info: ManagedPty, exit: PtyExit) => void>()
      const ptyWrites: string[] = []
      const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
      const clipboardSource = new ElectronClipboardPngSource(
        {
          read: () =>
            Promise.resolve([
              {
                types: ['text/plain', 'image/png'],
                getType: () =>
                  Promise.resolve(new Blob([pngBytes], { type: 'image/png' })) as never,
              },
            ]),
        },
        () =>
          ({
            isEmpty: () => false,
            getSize: () => ({ width: 32, height: 32 }),
            toPNG: () => pngBytes,
          }) as unknown as Electron.NativeImage,
      )
      const remove = vi.fn<RemoteImagePasteStoragePort['remove']>(() => Promise.resolve())
      const stage = vi.fn<RemoteImagePasteStoragePort['stage']>(() =>
        Promise.resolve(stagedPath),
      )
      const host = {
        hostId: remoteId,
        connectionState: 'connected',
        onConnectionState: () => () => undefined,
      } as unknown as ProjectHost
      const coordinator = new RemoteImagePasteCoordinator({
        clipboard: clipboardSource,
        ptys: {
          get: (id) => (id === ptyId ? managed : undefined),
          isOwnedBy: (id, oid, gen) =>
            id === ptyId && oid === ownerId.id && gen === ownerId.generation,
          write: (_id, _oid, data) => {
            ptyWrites.push(data)
          },
          onExit: (cb) => {
            exitListeners.add(cb)
            return () => {
              exitListeners.delete(cb)
            }
          },
        },
        resources: {
          assertCurrent: () => undefined,
          register: (_owner, _descriptor, dispose) => ({
            dispose: () => Promise.resolve(dispose()),
            release: () => undefined,
          }),
        },
        getHost: (id) => (id === remoteId ? host : undefined),
        storage: { stage, remove },
      })

      const { invokePaste, sendCancel } = wireImagePasteIpc(coordinator)
      const menuOwner = new TerminalContextMenuOwner(() => true)
      let reqCounter = 0
      const pane = terminalPane({
        pasteClipboardImage: (signal) => {
          const requestId = `e2e-${++reqCounter}`
          const onAbort = () => sendCancel({ requestId }, { owner: () => ownerId })
          signal?.addEventListener('abort', onAbort, { once: true })
          return invokePaste({ id: ptyId, requestId }, { owner: () => ownerId }).finally(
            () => signal?.removeEventListener('abort', onAbort),
          )
        },
      })
      menuOwner.bind(pane, ptyId, vi.fn())
      const readText = vi
        .fn<() => Promise<string>>()
        .mockResolvedValue('https://example.com/image-url.png')

      act(() => {
        root.render(<MenuHarness target={menuOwner.target()!} readText={readText} />)
      })
      await openAndClickPaste()

      await vi.waitFor(() => expect(ptyWrites).toHaveLength(1))
      expect(ptyWrites[0]).toBe(`\x1b[200~${stagedPath.path}\x1b[201~`)
      // No auto-submission newline; staged image remains readable until terminal exit.
      expect(ptyWrites[0]).not.toMatch(/[\r\n]/)
      expect(readText).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
      expect(document.querySelector('[role="alert"]')).toBeNull()

      for (const cb of exitListeners) cb(managed, { exitCode: 0, signal: undefined })
      await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(host, stagedPath))
      await coordinator.dispose()
    },
  )

  it('cancels an in-flight SSH image paste through IPC on mid-transfer target revocation without writing to PTY', async () => {
    const ownerId: RendererOwner = { id: 9, generation: 2 }
    const remoteId = asHostId('ssh:ubuntu-2604')
    const remoteRoot = hostPath(remoteId, '/srv/project')
    const stagedPath = hostPath(
      remoteId,
      '/run/user/1000/hvir/image-paste/paste.revoked1/image.png',
    )
    const ptyId = 'term-codex-revoke'
    const managed: ManagedPty = {
      id: ptyId,
      instanceId: 'inst-revoke',
      hostId: remoteId,
      workspaceRoot: remoteRoot,
      cwd: remoteRoot,
      ownerId: ownerId.id,
      ownerGeneration: ownerId.generation,
      providerId: asHarnessProviderId('codex'),
      capabilities: {
        sessionIdentity: 'none',
        exactResume: false,
        contextPresentation: 'none',
      },
      resumed: false,
      identityStatus: 'discovering',
      pid: 4243,
      startedAt: 1,
    }
    const ptyWrite = vi.fn()
    let resolveStage!: (path: HostPath) => void
    const stage = vi.fn<RemoteImagePasteStoragePort['stage']>(
      () =>
        new Promise<HostPath>((resolve) => {
          resolveStage = resolve
        }),
    )
    const remove = vi.fn<RemoteImagePasteStoragePort['remove']>(() => Promise.resolve())
    const host = {
      hostId: remoteId,
      connectionState: 'connected',
      onConnectionState: () => () => undefined,
    } as unknown as ProjectHost
    const coordinator = new RemoteImagePasteCoordinator({
      clipboard: {
        read: () => ({ width: 8, height: 8, bytes: new Uint8Array([1, 2, 3, 4]) }),
      },
      ptys: {
        get: (id) => (id === ptyId ? managed : undefined),
        isOwnedBy: (id, oid, gen) =>
          id === ptyId && oid === ownerId.id && gen === ownerId.generation,
        write: ptyWrite,
        onExit: () => () => undefined,
      },
      resources: {
        assertCurrent: () => undefined,
        register: (_owner, _descriptor, dispose) => ({
          dispose: () => Promise.resolve(dispose()),
          release: () => undefined,
        }),
      },
      getHost: (id) => (id === remoteId ? host : undefined),
      storage: { stage, remove },
    })

    const { invokePaste, sendCancel } = wireImagePasteIpc(coordinator)
    const menuOwner = new TerminalContextMenuOwner(() => true)
    const pane = terminalPane({
      pasteClipboardImage: (signal) => {
        const requestId = 'revoke-req-1'
        const onAbort = () => sendCancel({ requestId }, { owner: () => ownerId })
        signal?.addEventListener('abort', onAbort, { once: true })
        return invokePaste({ id: ptyId, requestId }, { owner: () => ownerId }).finally(
          () => signal?.removeEventListener('abort', onAbort),
        )
      },
    })
    menuOwner.bind(pane, ptyId, vi.fn())
    const readText = vi.fn<() => Promise<string>>().mockResolvedValue('fallback text')

    act(() => {
      root.render(<MenuHarness target={menuOwner.target()!} readText={readText} />)
    })
    await openAndClickPaste()
    await vi.waitFor(() => expect(stage).toHaveBeenCalledOnce())

    // Revoke target while remote staging is still in flight.
    act(() => menuOwner.revoke())
    await act(async () => {
      resolveStage(stagedPath)
      await Promise.resolve()
    })

    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(host, stagedPath))
    expect(ptyWrite).not.toHaveBeenCalled()
    expect(readText).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')).toBeNull()
    await coordinator.dispose()
  })
})
