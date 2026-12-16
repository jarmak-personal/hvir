import type { StartPtyRequest, StartPtyResponse } from '../../../shared'
import type { TerminalRuntimeOptions } from './terminal-runtime-options'
export function publishTerminalIdentity(
  options: Pick<TerminalRuntimeOptions, 'onIdentity'>,
  harnessSessionId: string | undefined,
  status: Parameters<TerminalRuntimeOptions['onIdentity']>[1],
  identityDiverged?: true,
): void {
  if (identityDiverged) options.onIdentity(harnessSessionId, status, true)
  else options.onIdentity(harnessSessionId, status)
}

/** Emit the existing provider-neutral launch result only after runtime admission. */
export function publishTerminalStarted(
  options: Pick<
    TerminalRuntimeOptions,
    'onFreshStarted' | 'onIdentity' | 'onCapabilities' | 'onStarted'
  >,
  result: Extract<StartPtyResponse, { outcome: 'started' }>,
  status: string,
  replacement: boolean,
): void {
  if (replacement) {
    options.onFreshStarted({
      sessionId: result.id,
      status,
      harnessSessionId: result.harnessSessionId,
      identityStatus: result.identityStatus,
      capabilities: result.capabilities,
    })
  } else {
    publishTerminalIdentity(
      options,
      result.harnessSessionId,
      result.identityStatus,
      result.identityDiverged,
    )
    options.onCapabilities(result.capabilities)
    options.onStarted()
  }
}

interface TerminalReplacement {
  readonly sessionId: string
  readonly replacesSessionId: string
}

interface TerminalLaunchStatusContext {
  readonly replacement?: TerminalReplacement
  readonly fork: boolean
  readonly resume: boolean
  readonly manualRestart: boolean
  readonly reconnect: boolean
}

export function terminalStartRequest(
  options: TerminalRuntimeOptions,
  sessionId: string,
  replacement: TerminalReplacement | undefined,
  nativeViewport: NonNullable<StartPtyRequest['nativeViewport']>,
  title: string,
  resume: boolean,
  firstStart = true,
): StartPtyRequest {
  const fork = !replacement && !resume ? options.forkRequest : undefined
  return {
    sessionId,
    nativeViewport,
    ...(firstStart && !replacement && !resume && !fork
      ? {
          commandTicket: options.commandTicket,
          commandWorkspaceId: options.commandWorkspaceId,
        }
      : {}),
    replacesSessionId: replacement?.replacesSessionId,
    profileId: options.profileId,
    launchRevision: options.launchRevision,
    workspaceRoot: options.workspaceRoot,
    cwd: options.cwd,
    cols: 80,
    rows: 24,
    title,
    position: options.position,
    active: options.active,
    composerSubmitMode: options.composerSubmitMode,
    admission: options.startMode,
    ...(fork ? { launchMode: 'fork' as const } : {}),
    resume,
    harnessSessionId: resume ? options.harnessSessionId : undefined,
    forkSourceSessionId: fork?.sourceSessionId,
    parentHarnessSessionId: fork?.parentHarnessSessionId,
  }
}

export function terminalStartedStatus(
  result: Extract<StartPtyResponse, { outcome: 'started' }>,
  context: TerminalLaunchStatusContext,
): string {
  if (result.reattached) return `Reattached · pid ${result.pid}`
  if (result.resumed) return `Resumed · pid ${result.pid}`
  if (context.replacement) return `New session · pid ${result.pid}`
  if (context.fork) return `Forked · pid ${result.pid}`
  if (context.resume) return `New session · pid ${result.pid}`
  if (context.manualRestart) return `Restarted · pid ${result.pid}`
  if (context.reconnect) return `New shell · pid ${result.pid}`
  return `pid ${result.pid}`
}
