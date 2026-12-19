import { terminalTitle } from '../../../shared'
import type { ReactElement } from 'react'

import type {
  ComposerSubmitMode,
  HarnessProviderDescriptor,
  HostConnectionState,
  HostPath,
  TerminalIdentityStatus,
} from '../../../shared'
import type { TerminalThemeOverride } from '../settings/settings'
import type {
  TerminalCursorDefaults,
  TerminalLinkActivation,
  TerminalTypography,
} from './terminal-pane'
import type { TerminalRuntimeRegistry } from './terminal-runtime-registry'
import type { FreshTerminalStart } from './terminal-runtime-options'
import { TerminalView } from './TerminalView'
import type { TerminalSession } from './terminal-workspace-model'

export interface TerminalSessionRuntimesProps {
  readonly sessions: readonly TerminalSession[]
  readonly providers: readonly HarnessProviderDescriptor[]
  readonly activeId?: string
  readonly primaryActiveId?: string
  readonly secondaryActiveId?: string
  readonly presented: boolean
  readonly presentationVisible: boolean
  readonly terminalTheme: TerminalThemeOverride
  readonly terminalLightThemeId: string
  readonly terminalDarkThemeId: string
  readonly terminalTypography: TerminalTypography
  readonly cursorDefaults: TerminalCursorDefaults
  readonly ligatures: boolean
  readonly composerSubmitMode: ComposerSubmitMode
  readonly workspaceRoot: HostPath
  readonly connectionState: HostConnectionState
  readonly onUpdateSession: (
    id: string,
    update: (session: TerminalSession) => TerminalSession,
  ) => void
  readonly onFreshStarted: (id: string, started: FreshTerminalStart) => void
  readonly onForkIdentity: (
    id: string,
    harnessSessionId: string | undefined,
    identityStatus: TerminalIdentityStatus,
    identityDiverged?: true,
  ) => void
  readonly onForkStartFailed: (id: string, reason: string) => void
  readonly onExit: (id: string, exitCode: number) => void
  readonly onDetached?: (id: string) => void
  readonly onReattached?: (id: string) => void
  readonly onReconnectSession?: (id: string) => void
  readonly onRetryTermination?: (id: string) => void
  readonly onAbandonSession?: (id: string) => void
  readonly onInput: (id: string, data: string) => void
  readonly onOutput: (id: string) => void
  readonly onBell: (id: string) => void
  readonly onFocus: (id: string) => void
  readonly onLink: (session: TerminalSession, activation: TerminalLinkActivation) => void
  readonly onSplit: () => void
  readonly onFork: (id: string) => void
  readonly onOpenTerminalSettings: () => void
  readonly runtimes: TerminalRuntimeRegistry
}

/** Keeps live session bindings owned even when their workspace view is absent. */
export function TerminalSessionRuntimes({
  sessions,
  providers,
  activeId,
  primaryActiveId,
  secondaryActiveId,
  presented,
  presentationVisible,
  terminalTheme,
  terminalLightThemeId,
  terminalDarkThemeId,
  terminalTypography,
  cursorDefaults,
  ligatures,
  composerSubmitMode,
  workspaceRoot,
  connectionState,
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
  runtimes,
}: TerminalSessionRuntimesProps): ReactElement {
  return (
    <>
      {sessions.map((session, position) => {
        if (session.dormant) return null
        const provider = providers.find(
          (candidate) => candidate.id === session.providerId,
        )
        if (!provider) return null
        return (
          <TerminalView
            key={session.id}
            commandTicket={session.commandTicket}
            commandWorkspaceId={session.commandWorkspaceId}
            sessionId={session.id}
            displayTitle={terminalTitle(session.title, session.customName)}
            profileId={session.profileId}
            launchRevision={session.launchRevision}
            supportsResume={session.capabilities.exactResume}
            capabilities={session.capabilities}
            exactForkLaunch={provider.exactForkLaunch}
            fallbackTitle={session.fallbackTitle}
            harnessSessionId={session.harnessSessionId}
            identityStatus={session.identityStatus}
            identityDiverged={session.identityDiverged}
            forkRequest={session.forkRequest}
            forkPending={session.forkPending}
            resumeOnStart={session.resumeOnStart}
            persistence={session.persistence}
            persistentDemanded={session.persistentDemanded}
            startMode={session.startMode ?? 'interactive'}
            position={position}
            slot={session.pane}
            presented={presented}
            visible={
              presented &&
              presentationVisible &&
              session.id ===
                (session.pane === 'primary' ? primaryActiveId : secondaryActiveId)
            }
            active={presented && session.id === activeId}
            themeOverride={terminalTheme}
            lightThemeId={terminalLightThemeId}
            darkThemeId={terminalDarkThemeId}
            typography={terminalTypography}
            cursorDefaults={cursorDefaults}
            ligatures={ligatures}
            composerSubmitMode={composerSubmitMode}
            cwd={session.cwd}
            workspaceRoot={workspaceRoot}
            runtimes={runtimes}
            connectionState={connectionState}
            onTitle={(title) =>
              onUpdateSession(session.id, (current) => ({ ...current, title }))
            }
            onStatus={(status) =>
              onUpdateSession(session.id, (current) => ({ ...current, status }))
            }
            onTelemetry={(telemetry) =>
              onUpdateSession(session.id, (current) =>
                current.telemetry === telemetry ? current : { ...current, telemetry },
              )
            }
            onIdentity={(harnessSessionId, identityStatus, identityDiverged) => {
              onUpdateSession(session.id, (current) => ({
                ...current,
                harnessSessionId: harnessSessionId ?? current.harnessSessionId,
                identityStatus,
                ...(identityDiverged || current.identityDiverged
                  ? { identityDiverged: true as const }
                  : {}),
              }))
              onForkIdentity(
                session.id,
                harnessSessionId,
                identityStatus,
                identityDiverged,
              )
            }}
            onStartFailed={(reason) => onForkStartFailed(session.id, reason)}
            onExit={(exitCode) => onExit(session.id, exitCode)}
            onDetached={() => onDetached?.(session.id)}
            onReattached={() => onReattached?.(session.id)}
            onPersistence={(persistence) =>
              onUpdateSession(session.id, (current) => ({ ...current, persistence }))
            }
            onReconnect={
              onReconnectSession ? () => onReconnectSession(session.id) : undefined
            }
            onRetryTermination={
              onRetryTermination ? () => onRetryTermination(session.id) : undefined
            }
            onAbandon={onAbandonSession ? () => onAbandonSession(session.id) : undefined}
            onStarted={() =>
              onUpdateSession(session.id, (current) =>
                current.commandTicket ||
                current.resumeOnStart ||
                current.startMode === 'bulk'
                  ? {
                      ...current,
                      commandTicket: undefined,
                      commandWorkspaceId: undefined,
                      resumeOnStart: false,
                      startMode: 'interactive',
                    }
                  : current,
              )
            }
            onFreshStarted={(started: FreshTerminalStart) =>
              onFreshStarted(session.id, started)
            }
            onCapabilities={(capabilities) =>
              onUpdateSession(session.id, (current) =>
                current.capabilities === capabilities
                  ? current
                  : { ...current, capabilities },
              )
            }
            onInput={(data) => onInput(session.id, data)}
            onOutput={() => onOutput(session.id)}
            onBell={() => onBell(session.id)}
            onFocus={() => onFocus(session.id)}
            onLink={(activation) => onLink(session, activation)}
            onSplit={onSplit}
            onFork={onFork}
            onOpenTerminalSettings={onOpenTerminalSettings}
          />
        )
      })}
    </>
  )
}
