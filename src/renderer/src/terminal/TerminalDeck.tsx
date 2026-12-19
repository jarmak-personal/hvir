import type { CSSProperties, ReactElement, RefObject } from 'react'

import type {
  ComposerSubmitMode,
  HarnessProviderDescriptor,
  HostConnectionState,
  HostPath,
} from '../../../shared'
import { PaneResizer } from '../layout/PaneResizer'
import type { TerminalThemeOverride } from '../settings/settings'
import type {
  TerminalCursorDefaults,
  TerminalLinkActivation,
  TerminalTypography,
} from './terminal-pane'
import type { TerminalSession } from './terminal-workspace-model'
import type { FreshTerminalStart } from './terminal-runtime-options'
import type { TerminalRuntimeRegistry } from './terminal-runtime-registry'
import {
  TerminalSessionRuntimes,
  type TerminalSessionRuntimesProps,
} from './TerminalSessionRuntimes'

export function TerminalDeck({
  deckRef,
  label,
  visible,
  presentationVisible,
  available,
  ready,
  sessions,
  providers,
  activeId,
  primaryActiveId,
  secondaryActiveId,
  split,
  primaryWidth,
  terminalTheme,
  terminalLightThemeId,
  terminalDarkThemeId,
  terminalTypography,
  cursorDefaults,
  ligatures,
  composerSubmitMode,
  workspaceRoot,
  connectionState,
  onCreateDefault,
  onUpdateSession,
  onFreshStarted,
  onForkIdentity,
  onForkStartFailed,
  onExit,
  onDetached,
  onReattached,
  onReconnectSession,
  onRetryTermination,
  onAbandonSession,
  onInput,
  onOutput,
  onBell,
  onFocus,
  onLink,
  onSplit,
  onFork,
  onOpenTerminalSettings,
  onSetPrimaryWidth,
  onResetPrimaryWidth,
  runtimes,
}: {
  readonly deckRef: RefObject<HTMLDivElement | null>
  readonly label: string
  readonly visible: boolean
  readonly presentationVisible: boolean
  readonly available: boolean
  readonly ready: boolean
  readonly sessions: readonly TerminalSession[]
  readonly providers: readonly HarnessProviderDescriptor[]
  readonly activeId?: string
  readonly primaryActiveId?: string
  readonly secondaryActiveId?: string
  readonly split: boolean
  readonly primaryWidth?: number
  readonly terminalTheme: TerminalThemeOverride
  readonly terminalLightThemeId: string
  readonly terminalDarkThemeId: string
  readonly terminalTypography: TerminalTypography
  readonly cursorDefaults: TerminalCursorDefaults
  readonly ligatures: boolean
  readonly composerSubmitMode: ComposerSubmitMode
  readonly workspaceRoot: HostPath
  readonly connectionState: HostConnectionState
  readonly onCreateDefault?: () => void
  readonly onUpdateSession: (
    id: string,
    update: (session: TerminalSession) => TerminalSession,
  ) => void
  readonly onFreshStarted: (id: string, started: FreshTerminalStart) => void
  readonly onForkIdentity: TerminalSessionRuntimesProps['onForkIdentity']
  readonly onForkStartFailed: TerminalSessionRuntimesProps['onForkStartFailed']
  readonly onExit: TerminalSessionRuntimesProps['onExit']
  readonly onDetached?: TerminalSessionRuntimesProps['onDetached']
  readonly onReattached?: TerminalSessionRuntimesProps['onReattached']
  readonly onReconnectSession?: TerminalSessionRuntimesProps['onReconnectSession']
  readonly onRetryTermination?: TerminalSessionRuntimesProps['onRetryTermination']
  readonly onAbandonSession?: TerminalSessionRuntimesProps['onAbandonSession']
  readonly onInput: (id: string, data: string) => void
  readonly onOutput: (id: string) => void
  readonly onBell: (id: string) => void
  readonly onFocus: (id: string) => void
  readonly onLink: (session: TerminalSession, activation: TerminalLinkActivation) => void
  readonly onSplit: () => void
  readonly onFork: (id: string) => void
  readonly onOpenTerminalSettings: () => void
  readonly onSetPrimaryWidth: (width: number) => void
  readonly onResetPrimaryWidth: () => void
  readonly runtimes: TerminalRuntimeRegistry
}): ReactElement {
  const style = primaryWidth
    ? ({ '--terminal-primary-track': `${primaryWidth}px` } as CSSProperties)
    : undefined
  const sessionRuntimes = (
    <TerminalSessionRuntimes
      sessions={sessions}
      providers={providers}
      activeId={activeId}
      primaryActiveId={primaryActiveId}
      secondaryActiveId={secondaryActiveId}
      presented={visible}
      presentationVisible={presentationVisible}
      terminalTheme={terminalTheme}
      terminalLightThemeId={terminalLightThemeId}
      terminalDarkThemeId={terminalDarkThemeId}
      terminalTypography={terminalTypography}
      cursorDefaults={cursorDefaults}
      ligatures={ligatures}
      composerSubmitMode={composerSubmitMode}
      workspaceRoot={workspaceRoot}
      connectionState={connectionState}
      onUpdateSession={onUpdateSession}
      onFreshStarted={onFreshStarted}
      onForkIdentity={onForkIdentity}
      onForkStartFailed={onForkStartFailed}
      onExit={onExit}
      onDetached={onDetached}
      onReattached={onReattached}
      onReconnectSession={onReconnectSession}
      onRetryTermination={onRetryTermination}
      onAbandonSession={onAbandonSession}
      onInput={onInput}
      onOutput={onOutput}
      onBell={onBell}
      onFocus={onFocus}
      onLink={onLink}
      onSplit={onSplit}
      onFork={onFork}
      onOpenTerminalSettings={onOpenTerminalSettings}
      runtimes={runtimes}
    />
  )
  if (!visible) return sessionRuntimes
  return (
    <div
      className={`terminal-deck${split ? ' split' : ''}`}
      ref={deckRef}
      style={style}
      aria-label={`${label} terminal workspace`}
      data-diagnostic-capture="terminal"
      hidden={!visible}
    >
      {ready && sessions.length === 0 ? (
        <div className="terminal-empty">
          {available && onCreateDefault ? (
            <button type="button" onClick={onCreateDefault} className="hvir-button">
              New terminal
            </button>
          ) : (
            <span>No retained terminals</span>
          )}
        </div>
      ) : null}
      {sessionRuntimes}
      {split ? (
        <PaneResizer
          orientation="vertical"
          className="terminal-split-resizer"
          label="Resize split terminals"
          onDrag={(clientX) => {
            const left = deckRef.current?.getBoundingClientRect().left ?? 0
            onSetPrimaryWidth(clientX - left)
          }}
          onNudge={(delta) => {
            const primary = deckRef.current?.querySelector<HTMLElement>(
              '[data-terminal-slot="primary"].visible',
            )
            if (primary) {
              onSetPrimaryWidth(primary.getBoundingClientRect().width + delta)
            }
          }}
          onReset={onResetPrimaryWidth}
        />
      ) : null}
    </div>
  )
}
