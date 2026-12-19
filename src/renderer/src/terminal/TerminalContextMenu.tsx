import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react'
import { createPortal } from 'react-dom'

import type { TerminalClipboardImagePasteResult } from '../../../shared'
import { boundTerminalContextMenuPosition } from './terminal-context-menu-position'
import { readApplicationClipboard, writeApplicationClipboard } from './terminal-clipboard'
import type {
  TerminalContextMenuController,
  TerminalContextMenuRequest,
} from './use-terminal-context-menu'
import type { TerminalForkAvailability } from './terminal-fork-policy'

type TerminalMenuAction = 'copy' | 'paste' | 'select-all' | 'clear' | 'reset'

interface TerminalContextMenuProps {
  readonly controller: TerminalContextMenuController
  readonly onSplit: () => void
  readonly onFork: () => void
  readonly forkAvailability: TerminalForkAvailability
  readonly onSearch: () => void
  readonly onOpenSettings: () => void
  readonly readText?: () => Promise<string>
  readonly writeText?: (value: string) => Promise<void>
}

export function TerminalContextMenu({
  controller,
  onSplit,
  onFork,
  forkAvailability,
  onSearch,
  onOpenSettings,
  readText = readApplicationClipboard,
  writeText = writeApplicationClipboard,
}: TerminalContextMenuProps): ReactElement | null {
  const { request } = controller
  const menuRef = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  const operation = useRef<AbortController | undefined>(undefined)
  const currentRequest = useRef(request)
  const [pending, setPending] = useState<TerminalMenuAction>()
  const [feedback, setFeedback] = useState<string>()
  currentRequest.current = request

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      operation.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (!feedback) return
    const timeout = window.setTimeout(() => setFeedback(undefined), 4_000)
    return () => window.clearTimeout(timeout)
  }, [feedback])

  useLayoutEffect(() => {
    const request = currentRequest.current
    operation.current?.abort()
    operation.current = undefined
    setPending(undefined)
    if (request) setFeedback(undefined)
    if (!request || !menuRef.current) return
    const menu = menuRef.current
    const bounds = menu.getBoundingClientRect()
    const position = boundTerminalContextMenuPosition(
      { x: request.x, y: request.y },
      { width: window.innerWidth, height: window.innerHeight },
      { width: bounds.width, height: bounds.height },
    )
    menu.style.left = `${position.x}px`
    menu.style.top = `${position.y}px`
    menu.style.visibility = 'visible'
    if (request.focusMenu) {
      if (request.selectionPending) menu.focus()
      else firstEnabledMenuItem(menu)?.focus()
    }
  }, [request?.id])

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (
      request?.focusMenu &&
      !request.selectionPending &&
      menu &&
      document.activeElement === menu
    )
      firstEnabledMenuItem(menu)?.focus()
  }, [request?.id, request?.selectionPending, request?.focusMenu])

  useEffect(() => {
    if (!request) return
    const dismissOnPointer = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) controller.dismiss()
    }
    const handleKeyboard = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        controller.dismiss(true)
        return
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      const menu = menuRef.current
      if (!menu?.contains(document.activeElement)) return
      event.preventDefault()
      focusRelativeMenuItem(menu, event.key)
    }
    document.addEventListener('pointerdown', dismissOnPointer)
    document.addEventListener('keydown', handleKeyboard, true)
    return () => {
      document.removeEventListener('pointerdown', dismissOnPointer)
      document.removeEventListener('keydown', handleKeyboard, true)
    }
  }, [controller, request])

  const acceptAsyncResult = (actionRequest: TerminalContextMenuRequest): boolean =>
    alive.current &&
    currentRequest.current?.id === actionRequest.id &&
    actionRequest.target.isCurrent()

  const copy = (): void => {
    if (!request || pending || !request.copyAvailable) return
    const actionRequest = request
    const cancellation = new AbortController()
    operation.current = cancellation
    setPending('copy')
    void (async () => {
      const selection = await actionRequest.target.getSelection(cancellation.signal)
      if (cancellation.signal.aborted || !acceptAsyncResult(actionRequest)) return
      if (selection === undefined) {
        controller.dismiss()
        return
      }
      // No await between the source/request fence and the clipboard invocation.
      await writeText(selection)
      if (acceptAsyncResult(actionRequest)) controller.dismiss(true)
    })().catch(() => {
      if (cancellation.signal.aborted || !acceptAsyncResult(actionRequest)) return
      setFeedback('Could not copy the selection to the clipboard.')
      controller.dismiss(true)
    })
  }

  const paste = (): void => {
    if (!request || pending) return
    const actionRequest = request
    const cancellation = new AbortController()
    operation.current = cancellation
    setPending('paste')
    const stopRevoked = actionRequest.target.onRevoked(() => cancellation.abort())
    const active = (): boolean =>
      !cancellation.signal.aborted && acceptAsyncResult(actionRequest)
    void (async () => {
      if (actionRequest.target.pasteImage) {
        let outcome: TerminalClipboardImagePasteResult
        try {
          outcome = await actionRequest.target.pasteImage(cancellation.signal)
        } catch {
          if (!active()) return
          setFeedback('Could not paste the clipboard image into the remote terminal.')
          controller.dismiss(true)
          return
        }
        if (!active()) return
        if (outcome === 'inserted') {
          controller.dismiss(true)
          return
        }
        if (outcome === 'target-changed') return
        if (outcome !== 'no-image') {
          setFeedback(imagePasteFeedback(outcome))
          controller.dismiss(true)
          return
        }
      }
      let value: string
      try {
        value = await readText()
      } catch {
        if (!active()) return
        setFeedback('Could not read plain text from the clipboard.')
        controller.dismiss(true)
        return
      }
      if (!active()) return
      // Native input requires the terminal focus event to precede paste.
      controller.dismiss(true)
      if (value.length === 0) {
        setFeedback('Clipboard does not contain plain text.')
      } else {
        actionRequest.target.paste(value)
      }
    })().finally(() => {
      void stopRevoked()
    })
  }

  const act = (
    action: Exclude<TerminalMenuAction, 'copy' | 'paste'>,
    invoke: (
      actionRequest: TerminalContextMenuRequest,
      signal: AbortSignal,
    ) => Promise<boolean>,
  ): void => {
    if (!request || pending) return
    const actionRequest = request,
      cancellation = new AbortController()
    operation.current = cancellation
    setPending(action)
    void invoke(actionRequest, cancellation.signal).then(
      (current) => {
        if (!acceptAsyncResult(actionRequest)) return
        controller.dismiss(current)
      },
      () => {
        if (!acceptAsyncResult(actionRequest) || cancellation.signal.aborted) return
        setFeedback('Could not complete the terminal action.')
        controller.dismiss(true)
      },
    )
  }

  const runWorkspaceAction = (callback: () => void): void => {
    if (!request || pending || !request.target.isCurrent()) {
      controller.dismiss()
      return
    }
    callback()
    controller.dismiss()
  }

  if (!request && !feedback) return null
  return createPortal(
    <>
      {request ? (
        <div
          ref={menuRef}
          className="terminal-context-menu"
          role="menu"
          tabIndex={-1}
          aria-label="Terminal actions"
          style={{ left: 0, top: 0, visibility: 'hidden' }}
          onClick={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            disabled={!request.copyAvailable || pending !== undefined}
            onPointerDown={retainTerminalFocus}
            onClick={copy}
            className="hvir-button"
          >
            Copy Selection
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={pending !== undefined}
            onPointerDown={retainTerminalFocus}
            onClick={paste}
            className="hvir-button"
          >
            Paste
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={pending !== undefined}
            onPointerDown={retainTerminalFocus}
            onClick={() => runWorkspaceAction(onSearch)}
            className="hvir-button"
          >
            Search Terminal…
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={pending !== undefined}
            onPointerDown={retainTerminalFocus}
            onClick={() =>
              act('select-all', ({ target }, signal) => target.selectAll(signal))
            }
            className="hvir-button"
          >
            Select All
          </button>
          <div className="terminal-context-menu-separator" role="separator" />
          <button
            type="button"
            role="menuitem"
            disabled={pending !== undefined}
            onPointerDown={retainTerminalFocus}
            onClick={() => act('clear', ({ target }, signal) => target.clear(signal))}
            className="hvir-button"
          >
            Clear Screen and Scrollback
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={pending !== undefined}
            onPointerDown={retainTerminalFocus}
            onClick={() => act('reset', ({ target }, signal) => target.reset(signal))}
            className="hvir-button"
          >
            Reset Terminal
          </button>
          <div className="terminal-context-menu-separator" role="separator" />
          <button
            type="button"
            role="menuitem"
            disabled={pending !== undefined}
            onPointerDown={retainTerminalFocus}
            onClick={() => runWorkspaceAction(onSplit)}
            className="hvir-button"
          >
            Split Terminal
          </button>
          <button
            type="button"
            role="menuitem"
            className="terminal-context-menu-explained hvir-button"
            disabled={!forkAvailability.available || pending !== undefined}
            title={forkAvailability.available ? undefined : forkAvailability.reason}
            onPointerDown={retainTerminalFocus}
            onClick={() => runWorkspaceAction(onFork)}
          >
            <span>Fork Conversation to New Terminal</span>
            {!forkAvailability.available ? (
              <span className="terminal-context-menu-reason">
                {forkAvailability.reason}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={pending !== undefined}
            onPointerDown={retainTerminalFocus}
            onClick={() => runWorkspaceAction(onOpenSettings)}
            className="hvir-button"
          >
            Terminal Settings…
          </button>
        </div>
      ) : null}
      {feedback ? (
        <div className="terminal-context-feedback" role="alert" aria-live="assertive">
          {feedback}
        </div>
      ) : null}
    </>,
    document.body,
  )
}

function imagePasteFeedback(
  outcome: Exclude<
    TerminalClipboardImagePasteResult,
    'inserted' | 'no-image' | 'target-changed'
  >,
): string {
  switch (outcome) {
    case 'image-too-large':
      return 'Clipboard image exceeds the remote image-paste limit.'
    case 'busy':
      return 'Another remote image paste is already in progress or host capacity is full.'
    case 'transfer-failed':
      return 'Could not paste the clipboard image into the remote terminal.'
  }
}

function retainTerminalFocus(event: ReactPointerEvent<HTMLButtonElement>): void {
  event.preventDefault()
}

function enabledMenuItems(menu: HTMLElement): HTMLButtonElement[] {
  return [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].filter(
    (item) => !item.disabled,
  )
}

function firstEnabledMenuItem(menu: HTMLElement): HTMLButtonElement | undefined {
  return enabledMenuItems(menu)[0]
}

function focusRelativeMenuItem(menu: HTMLElement, key: string): void {
  const items = enabledMenuItems(menu)
  if (items.length === 0) return
  const index = items.indexOf(document.activeElement as HTMLButtonElement)
  const next =
    key === 'Home'
      ? 0
      : key === 'End'
        ? items.length - 1
        : key === 'ArrowUp'
          ? index < 0
            ? items.length - 1
            : (index - 1 + items.length) % items.length
          : (index + 1) % items.length
  items[next]?.focus()
}
