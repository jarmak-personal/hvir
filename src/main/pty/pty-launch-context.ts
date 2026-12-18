/**
 * Pure spawn-request normalization, launch-spec composition, and ManagedPty
 * construction helpers for `PtySupervisor` (ADR-006, ADR-097).
 *
 * Contains no mutable supervisor state and performs no PTY spawning.
 */

import {
  LOCAL_HOST_ID,
  type HarnessLaunchMode,
  type HarnessProviderCapabilities,
  type HostPath,
} from '../../shared'
import { harnessProviderCapabilities } from '../harness/harness-provider-capabilities'
import { harnessShellCommandArgs } from '../harness/harness-shell-environment'
import { AGENT_TERMINAL_ENVIRONMENT } from '../harness/protected-terminal-environment'
import type {
  PersistentTerminalAttachment,
  PersistentTerminalCreateSpec,
  PersistentTerminalTarget,
  ProjectHost,
  PtyProcess,
  PtyWriteData,
} from '../project-host/project-host'
import type {
  HarnessSessionIdentityStatus,
  ManagedPty,
  PtyAgentEnvironment,
  PtyAgentTarget,
  PtyPersistentSpawnCallbacks,
  PtyPreparedTerminal,
  PtySpawnRequest,
} from './pty-contract'

export function buildPtyAgentTarget(
  req: PtySpawnRequest,
  sessionId: string,
  instanceId: string,
): PtyAgentTarget {
  return {
    instanceId,
    ownerId: req.ownerId,
    ownerGeneration: req.ownerGeneration ?? 0,
    workspaceRoot: req.workspaceRoot ?? req.cwd,
    sessionId,
    ...(req.persistent
      ? {
          persistent: true as const,
          ownerLineage: req.persistent.ownerLineage,
          remoteIncarnation: req.persistent.incarnation,
        }
      : {}),
  }
}

export interface InstallPtyEntryInput {
  readonly sessionId: string
  readonly instanceId: string
  readonly ownerId: number
  readonly ownerGeneration: number
  readonly host: ProjectHost
  readonly cwd: HostPath
  readonly workspaceRoot: HostPath
  readonly provider: PtySpawnRequest['provider']
  readonly effectiveCapabilities: HarnessProviderCapabilities
  readonly artifact: NonNullable<PtySpawnRequest['artifact']>
  readonly profileId?: ManagedPty['profileId']
  readonly launchRevision?: number
  readonly providerContractVersion?: number
  readonly composerSubmitMode?: ManagedPty['composerSubmitMode']
  readonly startedAt: number
  readonly resumed: boolean
  readonly harnessSessionId?: string
  readonly discovery?: PtySpawnRequest['provider']['sessionDiscovery']
  readonly discoverySnapshot?: unknown
  readonly discoveryReady: boolean
  readonly localPty?: PtyProcess
  readonly persistent?: {
    readonly target: PersistentTerminalTarget
    readonly attachment: PersistentTerminalAttachment
    readonly attachmentGeneration: number
  }
  readonly prepared?: PtyPreparedTerminal
  readonly diagnosticContext: {
    readonly hostKind: 'local' | 'ssh'
    readonly launchMode: HarnessLaunchMode
  }
  readonly onClassifiedLaunchFailure?: () => void
}

export function connectPreparedPtyTerminal(
  prepared: PtyPreparedTerminal | undefined,
  callbacks: {
    readonly canReply: () => boolean
    readonly parsed: (bytes: number) => void
    readonly repliesDispatched: (bytes: number) => void
    readonly writeConfirmed: (bytes: PtyWriteData) => Promise<void>
    readonly hydrating?: boolean
  },
): void {
  prepared?.connect(
    {
      get live() {
        return callbacks.canReply()
      },
      parsed: callbacks.parsed,
      repliesDispatched: callbacks.repliesDispatched,
      writeReply: async (bytes) => {
        if (!callbacks.canReply()) return
        try {
          await callbacks.writeConfirmed(bytes)
        } catch (error) {
          if (callbacks.canReply()) throw error
        }
      },
      writeControl: async (bytes) => {
        if (!callbacks.canReply()) return
        await callbacks.writeConfirmed(bytes)
      },
    },
    callbacks.hydrating ? { hydrating: true } : undefined,
  )
}

export function assertValidPreparedGeometry(prepared: PtyPreparedTerminal): void {
  if (
    ![prepared.columns, prepared.rows].every(
      (n) => Number.isInteger(n) && n > 0 && n <= 65535,
    )
  ) {
    throw new Error('pty-native-initial-geometry-invalid')
  }
}

export function buildPersistentAttachEntryInput(
  req: import('./pty-contract').PtyPersistentAttachRequest,
  instanceId: string,
  attached: {
    readonly attachment: PersistentTerminalAttachment
    readonly attachmentGeneration: number
    readonly prepared?: PtyPreparedTerminal
  },
): InstallPtyEntryInput {
  return {
    sessionId: req.target.terminalId,
    instanceId,
    ownerId: req.ownerId,
    ownerGeneration: req.ownerGeneration ?? 0,
    host: req.host,
    cwd: req.cwd,
    workspaceRoot: req.workspaceRoot,
    provider: req.provider,
    effectiveCapabilities:
      req.effectiveCapabilities ?? harnessProviderCapabilities(req.provider),
    artifact: req.artifact ?? {
      identity: `${req.host.hostId}:${req.provider.manifest.id}:default`,
      environment: {},
      unsetEnvironment: [],
    },
    profileId: req.profileId,
    launchRevision: req.launchRevision,
    providerContractVersion: req.providerContractVersion,
    composerSubmitMode: req.composerSubmitMode,
    startedAt: Date.now(),
    resumed: false,
    harnessSessionId: req.harnessSessionId,
    discoveryReady: false,
    persistent: {
      target: req.target,
      attachment: attached.attachment,
      attachmentGeneration: attached.attachmentGeneration,
    },
    prepared: attached.prepared,
    diagnosticContext: { hostKind: 'ssh', launchMode: 'fresh' },
  }
}

export interface ResolvedSpawnRequest {
  readonly effectiveCapabilities: HarnessProviderCapabilities
  readonly launchMode: HarnessLaunchMode
  readonly resumed: boolean
  readonly diagnosticContext: {
    readonly hostKind: 'local' | 'ssh'
    readonly launchMode: HarnessLaunchMode
  }
  readonly artifact: NonNullable<PtySpawnRequest['artifact']>
  readonly harnessSessionId?: string
  readonly discovery: PtySpawnRequest['provider']['sessionDiscovery']
}

export function resolveSpawnRequest(
  req: PtySpawnRequest,
  sessionId: string,
): ResolvedSpawnRequest {
  const effectiveCapabilities =
    req.effectiveCapabilities ?? harnessProviderCapabilities(req.provider)
  const requestedLaunchMode = req.launchMode ?? (req.resume === true ? 'resume' : 'fresh')
  const resumed = requestedLaunchMode === 'resume' && effectiveCapabilities.exactResume
  const forked = requestedLaunchMode === 'fork'
  if (
    forked &&
    (effectiveCapabilities.exactFork !== true ||
      !req.provider.fork ||
      !req.parentHarnessSessionId)
  ) {
    throw new Error(`Harness '${req.provider.manifest.id}' fork is not available`)
  }
  const launchMode: HarnessLaunchMode = forked ? 'fork' : resumed ? 'resume' : 'fresh'
  const diagnosticContext = {
    hostKind: req.host.hostId === LOCAL_HOST_ID ? ('local' as const) : ('ssh' as const),
    launchMode,
  }
  const artifact = req.artifact ?? {
    identity: `${req.host.hostId}:${req.provider.manifest.id}:default`,
    environment: {},
    unsetEnvironment: [],
  }
  const harnessSessionId = resumed
    ? (req.harnessSessionId ??
      (effectiveCapabilities.sessionIdentity === 'preassigned' ? sessionId : undefined))
    : effectiveCapabilities.sessionIdentity === 'preassigned'
      ? sessionId
      : undefined
  const discovery =
    !resumed && effectiveCapabilities.sessionIdentity === 'discovered'
      ? req.provider.sessionDiscovery
      : undefined
  return {
    effectiveCapabilities,
    launchMode,
    resumed,
    diagnosticContext,
    artifact,
    harnessSessionId,
    discovery,
  }
}

export function composeSpawnEnvironment(input: {
  readonly req: PtySpawnRequest
  readonly sessionId: string
  readonly harnessSessionId?: string
  readonly effectiveCapabilities: HarnessProviderCapabilities
  readonly launchMode: HarnessLaunchMode
  readonly defaultShell: string
  readonly resolved?: PtySpawnRequest['launchSpec']
  readonly agent?: PtyAgentEnvironment
  readonly cols?: number
  readonly rows?: number
}): {
  readonly file: string
  readonly args: readonly string[] | undefined
  readonly env: Record<string, string>
  readonly unsetEnv: readonly string[]
  readonly pathPrefix?: HostPath
} {
  const { req, sessionId, harnessSessionId, effectiveCapabilities, launchMode } = input
  const ctx = {
    sessionId: harnessSessionId ?? sessionId,
    cwd: req.cwd,
    cols: input.cols,
    rows: input.rows,
    defaultShell: input.defaultShell,
    composerSubmitMode: req.composerSubmitMode,
    effectiveCapabilities,
    parentSessionId: req.parentHarnessSessionId,
  }
  const spec =
    input.resolved ??
    req.launchSpec ??
    (launchMode === 'resume'
      ? req.provider.resume(ctx)
      : launchMode === 'fork'
        ? req.provider.fork!(ctx)
        : req.provider.launch(ctx))
  const launch = spec.shellEnvironment
    ? {
        file: input.defaultShell,
        args: harnessShellCommandArgs(spec.file, spec.args),
      }
    : spec
  return {
    file: launch.file,
    args: launch.args,
    env: {
      ...spec.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'hvir',
      ...input.agent?.env,
    },
    unsetEnv: [...(req.unsetEnvironment ?? []), ...AGENT_TERMINAL_ENVIRONMENT],
    pathPrefix: input.agent?.pathPrefix,
  }
}

export function buildPersistentCreateSpec(input: {
  readonly host: ProjectHost
  readonly sessionId: string
  readonly cwd: HostPath
  readonly callbacks: PtyPersistentSpawnCallbacks
  readonly launch: ReturnType<typeof composeSpawnEnvironment>
  readonly cols?: number
  readonly rows?: number
}): PersistentTerminalCreateSpec {
  return {
    hostId: input.host.hostId,
    ownerLineage: input.callbacks.ownerLineage,
    terminalId: input.sessionId,
    launchOperationId: input.callbacks.launchOperationId,
    incarnation: input.callbacks.incarnation,
    file: input.launch.file,
    args: input.launch.args,
    cwd: input.cwd,
    env: input.launch.env,
    unsetEnv: input.launch.unsetEnv,
    pathPrefix: input.launch.pathPrefix,
    cols: input.cols,
    rows: input.rows,
  }
}

export function buildSpawnEntryInput(input: {
  readonly req: PtySpawnRequest
  readonly sessionId: string
  readonly instanceId: string
  readonly resolved: ReturnType<typeof resolveSpawnRequest>
  readonly startedAt: number
  readonly discoverySnapshot: unknown
  readonly discoveryReady: boolean
  readonly localPty?: PtyProcess
  readonly persistent?: InstallPtyEntryInput['persistent']
  readonly prepared?: PtyPreparedTerminal
}): InstallPtyEntryInput {
  const { req, resolved } = input
  return {
    sessionId: input.sessionId,
    instanceId: input.instanceId,
    ownerId: req.ownerId,
    ownerGeneration: req.ownerGeneration ?? 0,
    host: req.host,
    cwd: req.cwd,
    workspaceRoot: req.workspaceRoot ?? req.cwd,
    provider: req.provider,
    effectiveCapabilities: resolved.effectiveCapabilities,
    artifact: resolved.artifact,
    profileId: req.profileId,
    launchRevision: req.launchRevision,
    providerContractVersion: req.providerContractVersion,
    composerSubmitMode: req.composerSubmitMode,
    startedAt: input.startedAt,
    resumed: resolved.resumed,
    harnessSessionId: resolved.harnessSessionId,
    discovery: resolved.discovery,
    discoverySnapshot: input.discoverySnapshot,
    discoveryReady: input.discoveryReady,
    localPty: input.localPty,
    persistent: input.persistent,
    prepared: input.prepared,
    diagnosticContext: resolved.diagnosticContext,
    onClassifiedLaunchFailure: req.onClassifiedLaunchFailure,
  }
}

export function buildManagedPtyInfo(input: {
  readonly sessionId: string
  readonly instanceId: string
  readonly ownerId: number
  readonly ownerGeneration: number
  readonly host: ProjectHost
  readonly cwd: HostPath
  readonly workspaceRoot: HostPath
  readonly providerId: ManagedPty['providerId']
  readonly effectiveCapabilities: HarnessProviderCapabilities
  readonly profileId?: ManagedPty['profileId']
  readonly launchRevision?: number
  readonly providerContractVersion?: number
  readonly composerSubmitMode?: ManagedPty['composerSubmitMode']
  readonly pid: number
  readonly startedAt: number
  readonly resumed: boolean
  readonly harnessSessionId?: string
  readonly discoveryReady: boolean
  readonly persistent?: {
    readonly target: PersistentTerminalTarget
    readonly attachmentGeneration: number
  }
}): ManagedPty {
  return {
    instanceId: input.instanceId,
    id: input.sessionId,
    ownerId: input.ownerId,
    ownerGeneration: input.ownerGeneration,
    hostId: input.host.hostId,
    cwd: input.cwd,
    workspaceRoot: input.workspaceRoot,
    providerId: input.providerId,
    capabilities: input.effectiveCapabilities,
    profileId: input.profileId,
    launchRevision: input.launchRevision,
    providerContractVersion: input.providerContractVersion,
    composerSubmitMode: input.composerSubmitMode,
    pid: input.pid,
    startedAt: input.startedAt,
    resumed: input.resumed,
    harnessSessionId: input.harnessSessionId,
    identityStatus: resolveIdentityStatus(
      input.effectiveCapabilities.sessionIdentity,
      input.harnessSessionId,
      input.discoveryReady,
    ),
    ...(input.persistent
      ? {
          persistent: true as const,
          ownerLineage: input.persistent.target.ownerLineage,
          remoteIncarnation: input.persistent.target.incarnation,
          attachmentGeneration: input.persistent.attachmentGeneration,
          connectionGeneration: input.host.streamLocal?.generation,
        }
      : {}),
  }
}

function resolveIdentityStatus(
  sessionIdentity: HarnessProviderCapabilities['sessionIdentity'],
  harnessSessionId: string | undefined,
  discoveryReady: boolean,
): HarnessSessionIdentityStatus {
  if (sessionIdentity === 'none') return 'none'
  if (harnessSessionId) return 'identified'
  return discoveryReady ? 'discovering' : 'unavailable'
}
