import type { ReactElement } from 'react'

import { terminalTitleTooltip, type SessionsProjectionRow } from '../../../shared'
import { ProviderContextMeter } from '../harness/ProviderContextMeter'
import { CompactionMarkers } from '../harness/CompactionMarkers'
import {
  sessionsOverviewCardFacts,
  sessionsOverviewCardIdentity,
  type SessionsOverviewGroup,
  type SessionsOverviewCardFact,
} from './sessions-overview-model'

export function SessionsOverviewCard({
  row,
  group,
  opening,
  pendingAction,
  confirmAbandon,
  onOpen,
  onInteract,
  onReconnect,
  onRetryTermination,
  onTerminateRemote,
  onRequestAbandon,
  onConfirmAbandon,
  onCancelAbandon,
}: {
  readonly row: SessionsProjectionRow
  readonly group: SessionsOverviewGroup
  readonly opening: boolean
  readonly pendingAction?: 'reconnect' | 'interact' | 'terminate' | 'abandon'
  readonly confirmAbandon?: boolean
  readonly onOpen?: () => void
  readonly onInteract?: () => void
  readonly onReconnect?: () => void
  readonly onRetryTermination?: () => void
  readonly onTerminateRemote?: () => void
  readonly onRequestAbandon?: () => void
  readonly onConfirmAbandon?: () => void
  readonly onCancelAbandon?: () => void
}): ReactElement {
  const presentation = sessionsOverviewCardFacts(row)
  const identity = sessionsOverviewCardIdentity(row, group)
  const busy = opening || pendingAction !== undefined
  return (
    <>
      <header>
        <div className="session-card-identity">
          <span className={`session-kind ${row.provider.kind}`}>{identity.label}</span>
          <h3
            title={terminalTitleTooltip(row.automaticTitle ?? row.title, row.customName)}
          >
            {identity.title}
          </h3>
        </div>
      </header>
      {row.context.status === 'available' || row.context.status === 'stale' ? (
        <ProviderContextMeter
          contextFacet={row.context}
          pressurePolicy={row.provider.contextPressure}
        />
      ) : null}
      <CompactionMarkers fact={row.compactions} className="session-card-compactions" />
      <footer className="session-card-footer">
        <dl className="session-facts">
          {presentation.facts.map((fact) => (
            <Fact key={fact.label} fact={fact} />
          ))}
        </dl>
        <div className="session-card-actions">
          {confirmAbandon && onConfirmAbandon ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={onConfirmAbandon}
                className="hvir-button"
              >
                {pendingAction === 'abandon' ? 'Forgetting…' : 'Confirm forget'}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={onCancelAbandon}
                className="hvir-button"
              >
                Cancel
              </button>
            </>
          ) : (
            <>
              {onInteract ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onInteract}
                  className="hvir-button"
                >
                  {pendingAction === 'interact' ? 'Attaching…' : 'Interact'}
                </button>
              ) : null}
              {onReconnect ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onReconnect}
                  className="hvir-button"
                >
                  {pendingAction === 'reconnect'
                    ? row.connectionState === 'connected'
                      ? 'Reattaching…'
                      : 'Reconnecting…'
                    : row.connectionState === 'connected'
                      ? 'Reattach'
                      : 'Reconnect'}
                </button>
              ) : null}
              {onRetryTermination ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onRetryTermination}
                  className="hvir-button"
                >
                  {pendingAction === 'terminate'
                    ? 'Terminating…'
                    : row.connectionState === 'connected'
                      ? 'Retry termination'
                      : 'Reconnect & terminate'}
                </button>
              ) : null}
              {onTerminateRemote ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onTerminateRemote}
                  className="hvir-button"
                >
                  {pendingAction === 'terminate' ? 'Terminating…' : 'Terminate remote'}
                </button>
              ) : null}
              {onRequestAbandon ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onRequestAbandon}
                  className="hvir-button"
                >
                  Forget from hvir
                </button>
              ) : null}
              {onOpen ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onOpen}
                  className="hvir-button"
                >
                  {opening ? 'Opening…' : 'Open'}
                </button>
              ) : null}
            </>
          )}
        </div>
      </footer>
    </>
  )
}

function Fact({ fact }: { readonly fact: SessionsOverviewCardFact }): ReactElement {
  return (
    <div
      className={`session-fact ${fact.tone}${fact.label === 'Status' ? ' status activity' : fact.label === 'Attention' || fact.label === 'Working' ? ' activity' : ''}`}
    >
      <dt>{fact.label}</dt>
      <dd>{fact.value}</dd>
    </div>
  )
}
