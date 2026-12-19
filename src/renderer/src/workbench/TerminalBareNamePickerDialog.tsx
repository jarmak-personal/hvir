import { useId, useRef, type KeyboardEvent, type ReactElement } from 'react'

import type { HostPath } from '../../../shared'
import { useModalKeyboard } from './use-modal-keyboard'
import type { TerminalBareNamePickerRequest } from './use-terminal-path-activation'

interface TerminalBareNamePickerDialogProps {
  readonly request: TerminalBareNamePickerRequest
  readonly onSelect: (path: HostPath) => void
  readonly onCancel: () => void
}

export function TerminalBareNamePickerDialog({
  request,
  onSelect,
  onCancel,
}: TerminalBareNamePickerDialogProps): ReactElement {
  const titleId = useId()
  const dialogRef = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useModalKeyboard(dialogRef, onCancel)

  const moveFocus = (
    current: HTMLButtonElement,
    delta: number | 'home' | 'end',
  ): void => {
    const buttons = matchButtons(listRef.current)
    if (buttons.length === 0) return
    if (delta === 'home') {
      buttons[0]?.focus()
      return
    }
    if (delta === 'end') {
      buttons[buttons.length - 1]?.focus()
      return
    }
    const index = buttons.indexOf(current)
    const next = Math.max(0, Math.min(buttons.length - 1, index + delta))
    buttons[next]?.focus()
  }

  const handleRowKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveFocus(event.currentTarget, 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(event.currentTarget, -1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      moveFocus(event.currentTarget, 'home')
    } else if (event.key === 'End') {
      event.preventDefault()
      moveFocus(event.currentTarget, 'end')
    }
  }

  const locationSuffix =
    request.position === undefined
      ? ''
      : request.position.column === undefined
        ? `:${request.position.line}`
        : `:${request.position.line}:${request.position.column}`

  return (
    <div className="modal-backdrop">
      <section
        ref={dialogRef}
        className="project-dialog confirmation-dialog terminal-bare-name-picker"
        data-terminal-bare-name-picker
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="confirmation-dialog-content">
          <h2 id={titleId}>
            Open <code>{`${request.bareName}${locationSuffix}`}</code>
          </h2>
          {request.incomplete ? (
            <p
              className="terminal-bare-name-incomplete"
              data-terminal-bare-name-incomplete
              role="status"
            >
              {request.matches.length === 0
                ? 'Workspace search was incomplete and found no matching files in the scanned portion of this workspace.'
                : 'Workspace search was incomplete; results may be partial. Select a file to open.'}
            </p>
          ) : (
            <p>Multiple matches found in this workspace, most recently modified first.</p>
          )}
          {request.matches.length > 0 ? (
            <div
              ref={listRef}
              className="terminal-bare-name-list"
              role="list"
              aria-label={`Matching files for ${request.bareName}`}
            >
              {request.matches.map((match, index) => (
                <button
                  key={`${match.path.hostId}:${match.path.path}`}
                  type="button"
                  role="listitem"
                  className="terminal-bare-name-row hvir-button"
                  data-terminal-bare-name-match={match.relativePath}
                  data-modal-initial={index === 0 ? true : undefined}
                  title={match.path.path}
                  onClick={() => onSelect(match.path)}
                  onKeyDown={handleRowKeyDown}
                >
                  <code>{match.relativePath}</code>
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="dialog-actions confirmation-dialog-actions">
          <button
            type="button"
            className="confirmation-action confirmation-action-cancel hvir-button hvir-control"
            data-modal-initial={request.matches.length === 0 ? true : undefined}
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </section>
    </div>
  )
}

function matchButtons(container: HTMLElement | null): HTMLButtonElement[] {
  return container
    ? [...container.querySelectorAll<HTMLButtonElement>('.terminal-bare-name-row')]
    : []
}
