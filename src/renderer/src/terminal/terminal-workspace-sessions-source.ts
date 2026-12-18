import {
  asSessionsTerminalHandle,
  sessionsProjectionDisplayTitle,
  type HarnessProfile,
  type HarnessProviderDescriptor,
  type HostPath,
  type SessionsWorkspaceQualifier,
} from '../../../shared'
import type { SessionsRendererSession } from '../sessions/sessions-renderer-observation'
import type { TerminalRuntimeRegistry } from './terminal-runtime-registry'
import { settledTerminalSessions, type TerminalSession } from './terminal-workspace-model'

/** Builds the renderer-side Sessions observation snapshot for one workspace. */
export function terminalWorkspaceSessionsSnapshot(input: {
  readonly sessions: readonly TerminalSession[]
  readonly runtimes: TerminalRuntimeRegistry
  readonly providers: readonly HarnessProviderDescriptor[]
  readonly profiles: readonly HarnessProfile[]
  readonly qualifier: SessionsWorkspaceQualifier
  readonly workspaceRoot: HostPath
  readonly label: string
}): readonly SessionsRendererSession[] {
  const { sessions, runtimes, providers, profiles, qualifier, workspaceRoot, label } =
    input
  return settledTerminalSessions(sessions).map((session) => {
    const runtime = runtimes.sessionSnapshot(session.id)
    const handle = asSessionsTerminalHandle(session.id)
    const providerName =
      providers.find((provider) => provider.id === session.providerId)?.displayName ??
      String(session.providerId)
    return {
      handle,
      workspaceQualifier: qualifier,
      providerId: session.providerId,
      profileId: session.profileId,
      profileDisplayName: profiles.find((profile) => profile.id === session.profileId)
        ?.displayName,
      title: sessionsProjectionDisplayTitle(
        session.title,
        handle,
        `${providerName} · ${label}`,
        [workspaceRoot.path, session.cwd.path, session.harnessSessionId ?? ''],
      ),
      dormant: session.dormant === true,
      resumeOnStart: session.resumeOnStart,
      exited: runtime?.exited === true,
      recoveryUnavailable: runtime?.recoveryFailure !== undefined,
      attaching: runtime?.attaching === true,
      detached: runtime?.detached === true,
      persistence: session.persistence,
      attention: session.attention,
    }
  })
}
