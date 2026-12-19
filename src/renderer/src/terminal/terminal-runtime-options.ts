import type {
  ComposerSubmitMode,
  HarnessProfileId,
  HarnessProviderCapabilities,
  HarnessTelemetry,
  HostConnectionState,
  HostPath,
  PersistentTerminalDetachedReason,
  TerminalIdentityStatus,
  TerminalPersistenceSummary,
} from '../../../shared'
import type {
  TerminalColorTheme,
  TerminalCursorDefaults,
  TerminalLinkActivation,
  TerminalPresentation,
  TerminalTypography,
} from './terminal-pane'
import type { TerminalForkRequest } from './terminal-workspace-model'

export interface FreshTerminalStart {
  readonly sessionId: string
  readonly status: string
  readonly harnessSessionId?: string
  readonly identityStatus: TerminalIdentityStatus
  readonly capabilities: HarnessProviderCapabilities
}

export interface TerminalRuntimeOptions {
  readonly commandTicket?: string
  readonly commandWorkspaceId?: string
  readonly sessionId: string
  readonly profileId: HarnessProfileId
  readonly launchRevision: number
  readonly supportsResume: boolean
  readonly fallbackTitle: string
  readonly harnessSessionId?: string
  readonly forkRequest?: TerminalForkRequest
  readonly resumeOnStart: boolean
  readonly persistence?: TerminalPersistenceSummary
  readonly persistentDemanded?: boolean
  readonly startMode: 'interactive' | 'bulk'
  readonly position: number
  readonly active: boolean
  readonly presentation: TerminalPresentation
  readonly composerSubmitMode: ComposerSubmitMode
  readonly theme: TerminalColorTheme
  readonly typography: TerminalTypography
  readonly cursorDefaults: TerminalCursorDefaults
  readonly ligatures: boolean
  readonly cwd: HostPath
  readonly workspaceRoot: HostPath
  readonly connectionState: HostConnectionState
  readonly onTitle: (title: string) => void
  readonly onStatus: (status: string) => void
  readonly onTelemetry: (telemetry: HarnessTelemetry | undefined) => void
  readonly onIdentity: (
    harnessSessionId: string | undefined,
    status: TerminalIdentityStatus,
    identityDiverged?: true,
  ) => void
  readonly onStartFailed?: (reason: string) => void
  readonly onExit?: (exitCode: number) => void
  readonly onDetached?: (reason: PersistentTerminalDetachedReason) => void
  readonly onPersistence?: (persistence: TerminalPersistenceSummary) => void
  readonly onReattached?: () => void
  readonly onStarted: () => void
  readonly onFreshStarted: (started: FreshTerminalStart) => void
  readonly onCapabilities: (capabilities: HarnessProviderCapabilities) => void
  readonly onInput: (data: string) => void
  readonly onOutput: () => void
  readonly onBell: () => void
  readonly onFocus: () => void
  readonly onLink: (activation: TerminalLinkActivation) => void
}
