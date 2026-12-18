import { useState, type ReactElement } from 'react'

import type { HostConnectionState, TerminalPersistenceSummary } from '../../../shared'
import {
  isAttachablePersistentSshState,
  isConfirmedPersistentLossState,
} from './persistent-ssh-policy'

export function PersistentSshStatusBar({
  title,
  status,
  persistence,
  connectionState,
  live,
  attaching,
  onReconnect,
  onRetryTermination,
  onAbandon,
}: {
  readonly title: string
  readonly status: string
  readonly persistence?: TerminalPersistenceSummary
  readonly connectionState: HostConnectionState
  readonly live: boolean
  readonly attaching: boolean
  readonly onReconnect?: () => void
  readonly onRetryTermination?: () => void
  readonly onAbandon?: () => void
}): ReactElement | null {
  const [confirmAbandon, setConfirmAbandon] = useState(false)
  if (!persistence || live) return null

  const state = persistence.state
  const isTerminationPending = state === 'termination-pending'
  const isAttachable = isAttachablePersistentSshState(state)
  const isConfirmedLossOffline =
    isConfirmedPersistentLossState(state) && connectionState !== 'connected'
  if (!isTerminationPending && !isAttachable && !isConfirmedLossOffline) return null

  const connecting =
    attaching || connectionState === 'connecting' || connectionState === 'reconnecting'

  return (
    <div
      className="terminal-recovery-actions terminal-persistent-ssh-actions"
      role="group"
      aria-label={`Persistent SSH actions for ${title}`}
      data-persistent-state={state}
    >
      <span className="terminal-recovery-status" role="status">
        {status}
      </span>
      {isTerminationPending ? (
        confirmAbandon ? (
          <>
            <span className="terminal-recovery-status">
              Forget from hvir? The remote process may still be running.
            </span>
            <button
              type="button"
              className="terminal-abandon-confirm hvir-button"
              onClick={() => {
                setConfirmAbandon(false)
                onAbandon?.()
              }}
            >
              Confirm forget
            </button>
            <button
              type="button"
              className="hvir-button"
              onClick={() => setConfirmAbandon(false)}
            >
              Cancel
            </button>
          </>
        ) : (
          <>
            {onRetryTermination ? (
              <button
                type="button"
                className="terminal-retry-termination hvir-button"
                disabled={connecting}
                aria-label={`Retry termination for ${title}`}
                onClick={onRetryTermination}
              >
                {connectionState === 'connected'
                  ? 'Retry termination'
                  : 'Reconnect & terminate'}
              </button>
            ) : null}
            {onAbandon ? (
              <button
                type="button"
                className="terminal-abandon-session hvir-button"
                aria-label={`Forget ${title} from hvir`}
                onClick={() => setConfirmAbandon(true)}
              >
                Forget from hvir
              </button>
            ) : null}
          </>
        )
      ) : onReconnect ? (
        <button
          type="button"
          className="terminal-reconnect hvir-button"
          disabled={connecting}
          aria-label={`${connectionState === 'connected' ? 'Reattach' : 'Reconnect'} ${title}`}
          onClick={onReconnect}
        >
          {connecting
            ? connectionState === 'connected'
              ? 'Reattaching…'
              : 'Reconnecting…'
            : connectionState === 'connected'
              ? 'Reattach'
              : 'Reconnect'}
        </button>
      ) : null}
    </div>
  )
}
