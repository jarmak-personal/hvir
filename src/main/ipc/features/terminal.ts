import {
  LOCAL_HOST_ID,
  hostPathEquals,
  isTerminalTitleText,
  type HostPath,
  type StartPtyResponse,
} from '../../../shared'
import type { WebContents } from 'electron'
import { resolveHarnessLaunch } from '../../harness/harness-launch'
import { harnessProvider, selectHarnessLaunch } from '../../harness/harness-provider'
import {
  attachRendererPty,
  canAttachRetainedPersistentRendererPty,
  canAttachRetainedRendererPty,
  registerRendererPty,
  rendererPtyQualifier,
} from '../../terminal/renderer-pty-lifecycle'
import type { RendererOwner } from '../../renderer-resource-scopes'
import {
  isAuthorizedTerminalFork,
  isHarnessSessionId,
  isTerminalId,
  terminalLaunchMode,
} from '../../terminal/terminal-launch-admission'
import { terminalStartedResponse } from '../../terminal/terminal-start-response'
import { PersistentSshCapacityError } from '../../terminal/session-registry'
import {
  PtyPersistentLossError,
  PtyPersistentUnavailableError,
  PtyStartUnavailableError,
} from '../../pty/pty-supervisor'
import type { IpcRegistrar } from '../authority-router'
import type { IpcDeps } from '../deps'
import { operationResult } from '../operation-result'
type TerminalIpcDeps = Pick<
  IpcDeps,
  | 'nativeTerminals'
  | 'getHost'
  | 'emit'
  | 'terminalSessions'
  | 'harnessProfiles'
  | 'harnessProbes'
  | 'rendererResources'
  | 'ptySupervisor'
  | 'persistentSsh'
  | 'terminalMoves'
  | 'terminalHandoffs'
>

export function registerTerminalIpc(ipc: IpcRegistrar, deps: TerminalIpcDeps): void {
  ipc.handle('terminal:rename', (req, context) =>
    operationResult(async () => {
      const owner = context.owner()
      if (
        !isTerminalId(req.id) ||
        !isTerminalTitleText(req.customName, true) ||
        !Number.isSafeInteger(req.expectedNameRevision) ||
        req.expectedNameRevision < 0 ||
        req.expectedNameRevision >= Number.MAX_SAFE_INTEGER
      ) {
        throw new Error('Use a plain-text session name of at most 512 characters.')
      }
      const retained = deps.terminalSessions.get(req.id)
      if (!retained) throw new Error('This retained session is no longer available.')
      const root = ipc.authority.workspaceRoot(retained.workspaceRoot)
      const assertCurrent = () => {
        deps.rendererResources.assertCurrent(owner)
        ipc.authority.workspaceRoot(root)
      }
      const renamed = await deps.terminalSessions.rename(
        req.id,
        root,
        req.expectedNameRevision,
        req.customName,
        assertCurrent,
      )
      const changed = {
        id: renamed.id,
        root,
        customName: renamed.customName,
        nameRevision: renamed.nameRevision,
      }
      deps.emit('terminal:name-changed', changed)
      assertCurrent()
      return changed
    }),
  )

  ipc.handle('terminal:recovery', (req) => {
    const root = ipc.authority.workspaceRoot(req.root)
    return deps.terminalSessions.list(root)
  })

  ipc.handle('terminal:record-recovery-decision', async (req, context) => {
    const root = ipc.authority.workspaceRoot(req.root)
    const restoredIds = recoveryDecisionIds(req.restoredIds)
    const skippedIds = recoveryDecisionIds(req.skippedIds)
    if (restoredIds.length + skippedIds.length > 500) {
      throw new Error('Invalid terminal recovery decision')
    }
    const decided = new Set(restoredIds)
    if (skippedIds.some((id) => decided.has(id))) {
      throw new Error('Invalid terminal recovery decision')
    }
    await deps.terminalSessions.recordRecoveryDecision(root, {
      restoredIds,
      skippedIds,
    })
    const owner = context.owner()
    for (const id of skippedIds) {
      const qualifier = rendererPtyQualifier(root, id)
      if (deps.rendererResources.hasTransferredResource(owner, qualifier)) {
        await deps.rendererResources.disposeResource(owner, 'pty-session', id)
      }
    }
  })
  ipc.handle('terminal:update-layout', async (req) => {
    const root = ipc.authority.workspaceRoot(req.root)
    const rawSessions: unknown = req.sessions
    if (!Array.isArray(rawSessions) || rawSessions.length > 500) {
      throw new Error('Invalid terminal layout')
    }
    const sessions = rawSessions.map((value: unknown) => {
      if (!isUnknownRecord(value)) throw new Error('Invalid terminal layout entry')
      const id = value['id']
      const title = value['title']
      const position = value['position']
      const active = value['active']
      const attention = value['attention']
      if (
        !isTerminalId(id) ||
        !isTerminalTitle(title) ||
        !Number.isSafeInteger(position) ||
        typeof position !== 'number' ||
        position < 0 ||
        position >= 500 ||
        typeof active !== 'boolean' ||
        (attention !== undefined && !isTerminalAttention(attention))
      ) {
        throw new Error('Invalid terminal layout entry')
      }
      return { id, title, position, active, attention }
    })
    await deps.terminalSessions.updateLayout(root, sessions)
  })
  ipc.handle('terminal:forget', async (req, context) => {
    const root = ipc.authority.workspaceRoot(req.root)
    if (!isTerminalId(req.id)) throw new Error('Invalid terminal session id')
    const owner = context.owner()
    const native = deps.nativeTerminals?.sessions.get(req.id)
    if (
      native &&
      (native.session.ownerId !== owner.id ||
        native.session.ownerGeneration !== owner.generation ||
        !hostPathEquals(native.session.workspaceRoot, root))
    )
      throw new Error('Native terminal removal is not authorized')
    const existing = deps.terminalSessions.get(req.id)
    const persistenceState = existing?.persistence?.state
    if (
      deps.persistentSsh &&
      (persistenceState === 'launching' ||
        persistenceState === 'live' ||
        persistenceState === 'unknown' ||
        persistenceState === 'termination-pending')
    ) {
      await deps.persistentSsh.terminate(req.id, root)
    } else {
      await deps.terminalSessions.forget(root, req.id)
    }
    if (native) {
      await deps.rendererResources.disposeResource(owner, 'pty-session', req.id)
      await deps.nativeTerminals!.remove(req.id, native.session.instanceId)
    }
  })

  ipc.handle('terminal:reattach-persistent', async (req, context) => {
    if (!deps.persistentSsh) {
      return {
        outcome: 'persistent-unavailable',
        reason: 'transport-unavailable',
        message: 'Persistent SSH lifecycle is unavailable.',
        retryable: false,
      }
    }
    if (!isTerminalId(req.id)) throw new Error('Invalid terminal session id')
    const owner = context.owner()
    const root = ipc.authority.workspaceRoot(req.workspaceRoot)
    if (req.nativeViewport && !deps.nativeTerminals) {
      throw new Error('Native terminal runtime is unavailable')
    }
    const cols = terminalDimension(req.cols)
    const rows = terminalDimension(req.rows)
    const qualifier = rendererPtyQualifier(root, req.id)
    if (deps.rendererResources.hasTransferredResource(owner, qualifier)) {
      const claimed = tryClaimRetainedPersistentRendererPty(deps, {
        owner,
        sender: context.sender,
        root,
        sessionId: req.id,
        qualifier,
      })
      if (claimed) return claimed
      if (
        !deps.ptySupervisor.get(req.id) &&
        deps.persistentSsh.authorizeReattach({ id: req.id, workspaceRoot: root })
      ) {
        const stale = deps.rendererResources.claimTransferredResource(owner, qualifier)
        stale?.release()
      }
    }
    const ptyLease = registerRendererPty(deps, owner, root, req.id)
    let result
    try {
      result = await deps.persistentSsh.reattach({
        id: req.id,
        workspaceRoot: root,
        ownerId: owner.id,
        ownerGeneration: owner.generation,
        cols,
        rows,
        prepareTerminal: req.nativeViewport
          ? deps.nativeTerminals!.preparation(req.nativeViewport)
          : undefined,
      })
    } catch (error) {
      await ptyLease.dispose()
      throw error
    }
    if (result.outcome !== 'started') {
      await ptyLease.dispose()
      return result
    }
    try {
      deps.rendererResources.assertCurrent(owner)
    } catch (error) {
      await ptyLease.dispose()
      throw error
    }
    const managed = deps.ptySupervisor.get(req.id)
    if (!managed) {
      await ptyLease.dispose()
      throw new Error('Persistent SSH attachment ended before binding')
    }
    attachRendererPty(deps, managed, ptyLease, owner, context.sender)
    return result
  })

  ipc.handle('terminal:terminate-persistent', async (req) => {
    if (!isTerminalId(req.id)) throw new Error('Invalid terminal session id')
    const root = ipc.authority.workspaceRoot(req.workspaceRoot)
    if (!deps.persistentSsh) return { outcome: 'already-absent' }
    return deps.persistentSsh.terminate(req.id, root)
  })

  ipc.handle('terminal:abandon-persistent', async (req) => {
    if (!isTerminalId(req.id)) throw new Error('Invalid terminal session id')
    await deps.persistentSsh?.abandon(req.id)
  })

  ipc.handle('terminal:unresolved-persistent', () => {
    return deps.persistentSsh?.listUnresolved() ?? []
  })
  ipc.handle('terminal:plan-move', (req, context) =>
    operationResult(() => Promise.resolve(deps.terminalMoves.plan(req, context.owner()))),
  )

  ipc.handle('terminal:move', (req, context) =>
    operationResult(() => deps.terminalMoves.move(req, context.owner())),
  )

  ipc.handle('terminal:rebind-profile', async (req) => {
    const root = ipc.authority.workspaceRoot(req.root)
    const projectRoot = ipc.authority.projectRoot(root)
    if (!isTerminalId(req.id)) throw new Error('Invalid terminal session id')
    const profile = deps.harnessProfiles.get(req.profileId)
    if (!profile || profile.launchRevision !== req.launchRevision) {
      throw new Error('Harness profile launch configuration changed')
    }
    if (
      profile.scope.kind === 'project' &&
      !hostPathEquals(profile.scope.projectRoot, projectRoot)
    ) {
      throw new Error('Harness profile is scoped to another project')
    }
    return deps.terminalSessions.rebindProfile({
      id: req.id,
      providerId: profile.providerId,
      profileId: profile.id,
      launchRevision: profile.launchRevision,
      workspaceRoot: root,
    })
  })

  ipc.handle('pty:start', async (req, context) => {
    if (!isTerminalId(req.sessionId)) throw new Error('Invalid PTY session id')
    if (
      (req.commandTicket !== undefined &&
        (!isTerminalId(req.commandTicket) ||
          typeof req.commandWorkspaceId !== 'string' ||
          !req.commandWorkspaceId ||
          req.commandWorkspaceId.length > 160)) ||
      (req.commandTicket === undefined && req.commandWorkspaceId !== undefined)
    )
      throw new Error('Invalid terminal command admission')
    const requestedMode = terminalLaunchMode(req)
    if (
      req.replacesSessionId !== undefined &&
      (!isTerminalId(req.replacesSessionId) ||
        req.replacesSessionId === req.sessionId ||
        requestedMode !== 'fresh')
    ) {
      throw new Error('Invalid terminal replacement request')
    }
    const owner = context.owner()
    const root = ipc.authority.workspaceRoot(req.workspaceRoot)
    const projectRoot = ipc.authority.projectRoot(root)
    const cwd = ipc.authority.workspaceRoot(req.cwd)
    if (
      cwd.hostId !== root.hostId ||
      !hostPathEquals(ipc.authority.projectRoot(cwd), projectRoot)
    ) {
      throw new Error('Terminal launch context belongs to another project')
    }
    const host = deps.getHost(root.hostId)
    if (!host) throw new Error('Terminal launch host is unavailable')
    if (req.nativeViewport && !deps.nativeTerminals)
      throw new Error('Native terminal runtime is unavailable')
    if (deps.nativeTerminals && !req.nativeViewport)
      throw new Error('Native terminal runtime requires an initial viewport')
    const cols = terminalDimension(req.cols)
    const rows = terminalDimension(req.rows)
    const qualifier = rendererPtyQualifier(root, req.sessionId)
    let hasTransferred: boolean | undefined
    if (
      !req.commandTicket &&
      !req.replacesSessionId &&
      requestedMode !== 'fork' &&
      deps.persistentSsh
    ) {
      hasTransferred = deps.rendererResources.hasTransferredResource(owner, qualifier)
      if (hasTransferred) {
        const claimed = tryClaimRetainedPersistentRendererPty(deps, {
          owner,
          sender: context.sender,
          root,
          cwd,
          sessionId: req.sessionId,
          qualifier,
        })
        if (claimed) return claimed
      }
    }
    const profile = deps.harnessProfiles.get(req.profileId)
    if (!profile) throw new Error(`Unknown harness profile '${req.profileId}'`)
    if (
      !Number.isSafeInteger(req.launchRevision) ||
      req.launchRevision <= 0 ||
      profile.launchRevision !== req.launchRevision
    ) {
      throw new Error('Harness profile launch configuration changed')
    }
    const provider = harnessProvider(profile.providerId)
    if (
      !isTerminalTitle(req.title) ||
      !Number.isSafeInteger(req.position) ||
      req.position < 0 ||
      req.position >= 500 ||
      typeof req.active !== 'boolean' ||
      (req.composerSubmitMode !== 'enter' && req.composerSubmitMode !== 'ctrl-enter') ||
      (req.admission !== undefined &&
        req.admission !== 'interactive' &&
        req.admission !== 'bulk') ||
      (req.resume !== undefined && typeof req.resume !== 'boolean')
    ) {
      throw new Error('Invalid PTY session metadata')
    }
    if (
      profile.scope.kind === 'project' &&
      !hostPathEquals(profile.scope.projectRoot, projectRoot)
    ) {
      throw new Error('Harness profile is scoped to another project')
    }
    const handoff = req.commandTicket
      ? deps.terminalHandoffs?.consume(req.commandTicket, {
          owner,
          terminalId: req.sessionId,
          workspaceId: req.commandWorkspaceId ?? '',
          root,
        })
      : undefined
    if (
      req.commandTicket &&
      (!handoff ||
        requestedMode !== 'fresh' ||
        profile.id !== 'plain-shell-default' ||
        !hostPathEquals(cwd, root) ||
        req.replacesSessionId ||
        req.harnessSessionId ||
        req.forkSourceSessionId)
    ) {
      handoff?.finish(false)
      throw new Error('Command handoff requires its exact new default-shell terminal')
    }
    let handedOff = false
    try {
      handoff?.current()
      const availabilityRequest = {
        host,
        projectRoot,
        workspaceRoot: cwd,
        profiles: [profile],
        store: deps.harnessProfiles,
      } as const
      let effectiveCapabilities =
        requestedMode === 'fork'
          ? await deps.harnessProbes.resolveLaunchCapabilities(
              availabilityRequest,
              profile,
              req.composerSubmitMode,
            )
          : deps.harnessProbes.effectiveLaunchCapabilities(
              availabilityRequest,
              profile,
              req.composerSubmitMode,
            )
      if (requestedMode === 'resume') {
        if (
          !effectiveCapabilities.exactResume ||
          !isHarnessSessionId(req.harnessSessionId) ||
          !deps.terminalSessions.authorizeResume({
            id: req.sessionId,
            providerId: profile.providerId,
            profileId: profile.id,
            launchRevision: profile.launchRevision,
            harnessSessionId: req.harnessSessionId,
            workspaceRoot: root,
            cwd,
          })
        ) {
          throw new Error('Terminal resume is not authorized for this project')
        }
      }
      if (requestedMode === 'fork') {
        if (
          !isAuthorizedTerminalFork({
            request: req,
            capabilities: effectiveCapabilities,
            providerSupportsFork: provider.fork !== undefined,
            source: isTerminalId(req.forkSourceSessionId)
              ? deps.ptySupervisor.get(req.forkSourceSessionId)
              : undefined,
            profile,
            sessions: deps.terminalSessions,
            workspaceRoot: root,
            cwd,
          })
        ) {
          throw new Error('Terminal fork is not authorized for this project')
        }
      } else if (
        req.forkSourceSessionId !== undefined ||
        req.parentHarnessSessionId !== undefined
      ) {
        throw new Error('Invalid terminal fork request')
      }
      if (
        req.replacesSessionId &&
        (!effectiveCapabilities.exactResume ||
          !deps.terminalSessions.authorizeReplacement({
            replacedId: req.replacesSessionId,
            replacementId: req.sessionId,
            providerId: profile.providerId,
            profileId: profile.id,
            launchRevision: profile.launchRevision,
            workspaceRoot: root,
            cwd,
          }))
      ) {
        throw new Error('Terminal replacement is not authorized for this project')
      }
      if (
        hasTransferred ??
        deps.rendererResources.hasTransferredResource(owner, qualifier)
      ) {
        if (
          !deps.terminalSessions.authorizeReattach({
            id: req.sessionId,
            providerId: profile.providerId,
            profileId: profile.id,
            launchRevision: profile.launchRevision,
            harnessSessionId: req.harnessSessionId,
            workspaceRoot: root,
            cwd,
          })
        ) {
          throw new Error('Terminal reattachment is not authorized for this project')
        }
        const retained = deps.ptySupervisor.get(req.sessionId)
        if (retained) {
          if (
            !canAttachRetainedRendererPty(deps, retained, {
              owner,
              root,
              cwd,
              profile,
              request: req,
            })
          ) {
            throw new Error('Retained terminal identity changed during reattachment')
          }
          const ptyLease = deps.rendererResources.claimTransferredResource(
            owner,
            qualifier,
          )
          if (!ptyLease) throw new Error('Retained terminal was already reattached')
          deps.rendererResources.assertCurrent(owner)
          // If a concurrent rollover has already transferred this lease again,
          // attachment fails closed without disposing the newer owner's PTY.
          attachRendererPty(deps, retained, ptyLease, owner, context.sender)
          return terminalStartedResponse(retained, true)
        }
        // The PTY exited after rollover but before recovery was accepted. Retire
        // its transferred lease and continue through the existing exact-resume path.
        const ptyLease = deps.rendererResources.claimTransferredResource(owner, qualifier)
        if (!ptyLease) throw new Error('Retained terminal was already reattached')
        ptyLease.release()
      }
      if (requestedMode !== 'fork') {
        effectiveCapabilities = await deps.harnessProbes.resolveLaunchCapabilities(
          availabilityRequest,
          profile,
          req.composerSubmitMode,
        )
      }
      const defaultShell = await host.defaultShell()
      handoff?.current()
      const resolveForSize = (cols: number, rows: number) =>
        resolveHarnessLaunch({
          profile,
          expectedLaunchRevision: req.launchRevision,
          projectRoot,
          workspaceRoot: cwd,
          host,
          store: deps.harnessProfiles,
          mode: requestedMode,
          context: {
            sessionId: requestedMode === 'resume' ? req.harnessSessionId! : req.sessionId,
            parentSessionId:
              requestedMode === 'fork' ? req.parentHarnessSessionId : undefined,
            cwd,
            cols,
            rows,
            defaultShell,
            composerSubmitMode: req.composerSubmitMode,
            effectiveCapabilities,
            ...(handoff ? { commandOnce: handoff.command } : {}),
          },
        })
      const resolved = await resolveForSize(cols, rows)
      handoff?.current()
      const launchDecision = await selectHarnessLaunch(
        host,
        provider,
        requestedMode,
        {
          sessionId:
            requestedMode === 'fork'
              ? req.parentHarnessSessionId!
              : requestedMode === 'resume'
                ? req.harnessSessionId!
                : req.sessionId,
          cwd,
          artifact: resolved.artifact,
        },
        effectiveCapabilities,
      )
      if (launchDecision.outcome !== 'launch') return launchDecision
      const launchMode = launchDecision.mode
      const refreshAfterClassifiedLaunchFailure = (): void =>
        deps.harnessProbes.refreshProfile(availabilityRequest, profile)
      const previousNative = deps.nativeTerminals?.sessions.get(req.sessionId)
      if (req.nativeViewport && previousNative?.readonly) {
        if (
          previousNative.session.ownerId !== owner.id ||
          previousNative.session.ownerGeneration !== owner.generation ||
          !hostPathEquals(previousNative.session.workspaceRoot, root)
        )
          throw new Error('Native terminal restart is not authorized')
        await deps.rendererResources.disposeResource(owner, 'pty-session', req.sessionId)
        await deps.nativeTerminals!.remove(
          req.sessionId,
          previousNative.session.instanceId,
        )
      }
      const ptyLease = registerRendererPty(deps, owner, root, req.sessionId)
      const preSpawnRecord = {
        id: req.sessionId,
        providerId: profile.providerId,
        profileId: profile.id,
        launchRevision: profile.launchRevision,
        artifactIdentity: resolved.artifactIdentity,
        harnessSessionId: launchMode === 'resume' ? req.harnessSessionId : undefined,
        workspaceRoot: root,
        cwd,
        title: req.title,
        position: req.position,
        active: req.active,
      }
      let managed
      try {
        managed = await deps.ptySupervisor.spawn({
          host,
          provider,
          signal: handoff?.signal,
          beforeDispatch: handoff?.prepareDispatch,
          onDispatch: handoff?.dispatched,
          persistent:
            host.hostId !== LOCAL_HOST_ID
              ? deps.persistentSsh?.buildSpawnCallbacks(preSpawnRecord)
              : undefined,
          prepareTerminal: req.nativeViewport
            ? deps.nativeTerminals!.preparation(req.nativeViewport)
            : undefined,
          resolveLaunchSpec: req.nativeViewport
            ? async (size) => (await resolveForSize(size.cols, size.rows)).spec
            : undefined,
          launchSpec: resolved.spec,
          unsetEnvironment: resolved.unsetEnvironment,
          artifact: resolved.artifact,
          effectiveCapabilities,
          profileId: profile.id,
          launchRevision: profile.launchRevision,
          providerContractVersion: profile.providerContractVersion,
          composerSubmitMode: req.composerSubmitMode,
          cwd,
          workspaceRoot: root,
          ownerId: owner.id,
          ownerGeneration: owner.generation,
          sessionId: req.sessionId,
          harnessSessionId: launchMode === 'resume' ? req.harnessSessionId : undefined,
          launchMode,
          parentHarnessSessionId:
            launchMode === 'fork' ? req.parentHarnessSessionId : undefined,
          resume: launchMode === 'resume',
          admission: req.admission,
          cols,
          rows,
          onClassifiedLaunchFailure: refreshAfterClassifiedLaunchFailure,
        })
      } catch (reason) {
        await ptyLease.dispose()
        if (reason instanceof PtyStartUnavailableError)
          return {
            outcome: 'launch-unavailable',
            reason: reason.reason,
            retryable: reason.retryable,
          }
        if (reason instanceof PersistentSshCapacityError)
          return {
            outcome: 'persistent-unavailable',
            reason: reason.code,
            message: reason.message,
            retryable: false,
          }
        if (reason instanceof PtyPersistentLossError)
          return {
            outcome: 'persistent-loss',
            status: reason.status,
            exitCode: reason.exitCode,
            signal: reason.signal,
          }
        if (reason instanceof PtyPersistentUnavailableError)
          return {
            outcome: 'persistent-unavailable',
            reason: reason.reason,
            message: reason.message,
            retryable: reason.retryable,
            detectedVersion: reason.detectedVersion,
          }
        if (isClassifiedHarnessLaunchFailure(reason)) {
          refreshAfterClassifiedLaunchFailure()
        }
        throw reason
      }
      deps.harnessProbes.recordSuccessfulLaunch(
        availabilityRequest,
        profile,
        managed.capabilities,
      )
      try {
        deps.rendererResources.assertCurrent(owner)
        handoff?.current()
      } catch (error) {
        await ptyLease.dispose()
        throw error
      }
      const spawnRecord = {
        id: managed.id,
        providerId: profile.providerId,
        profileId: profile.id,
        launchRevision: profile.launchRevision,
        artifactIdentity: resolved.artifactIdentity,
        harnessSessionId: managed.harnessSessionId,
        workspaceRoot: root,
        cwd,
        title: req.title,
        position: req.position,
        active: req.active,
      }
      let detach: () => void | Promise<void> = () => undefined
      try {
        detach = attachRendererPty(deps, managed, ptyLease, owner, context.sender)
        if (req.replacesSessionId) {
          await deps.terminalSessions.recordReplacement({
            replacedId: req.replacesSessionId,
            spawn: spawnRecord,
          })
        } else if (!managed.persistent) {
          void deps.terminalSessions
            .recordSpawn(spawnRecord)
            .catch((error) =>
              console.error('[terminal] session persistence failed', error),
            )
        }
      } catch (error) {
        await detach()
        await ptyLease.dispose()
        throw error
      }
      handedOff = true
      return terminalStartedResponse(managed, false)
    } finally {
      handoff?.finish(handedOff)
    }
  })

  ipc.handleSend('pty:kill', ({ id }, context) => {
    const owner = context.owner()
    const live = deps.ptySupervisor.get(id)
    const native = deps.nativeTerminals?.sessions.get(id)
    if (
      native &&
      native.session.ownerId === owner.id &&
      native.session.ownerGeneration === owner.generation
    ) {
      void deps.rendererResources
        .disposeResource(owner, 'pty-session', id)
        .finally(() => deps.nativeTerminals!.remove(id, native.session.instanceId))
        .catch(() => undefined)
    }
    if (deps.ptySupervisor.isOwnedBy(id, owner.id, owner.generation)) {
      if (live?.persistent && deps.persistentSsh) {
        void deps.persistentSsh.terminate(id).catch((error) => {
          console.error('[terminal] persistent SSH termination failed', error)
        })
      } else {
        deps.ptySupervisor.kill(id, owner.id, undefined, owner.generation)
      }
    }
  })
}

function tryClaimRetainedPersistentRendererPty(
  deps: Pick<
    TerminalIpcDeps,
    'rendererResources' | 'ptySupervisor' | 'persistentSsh' | 'nativeTerminals'
  >,
  input: {
    readonly owner: RendererOwner
    readonly sender: WebContents
    readonly root: HostPath
    readonly cwd?: HostPath
    readonly sessionId: string
    readonly qualifier: ReturnType<typeof rendererPtyQualifier>
  },
): StartPtyResponse | undefined {
  const { owner, sender, root, cwd, sessionId, qualifier } = input
  const retained = deps.ptySupervisor.get(sessionId)
  if (!retained?.persistent) return undefined
  if (
    !deps.persistentSsh?.authorizeReattach({
      id: sessionId,
      workspaceRoot: root,
      cwd,
    })
  ) {
    throw new Error('Terminal reattachment is not authorized for this project')
  }
  if (!canAttachRetainedPersistentRendererPty(deps, retained, { owner, root, cwd })) {
    throw new Error('Retained terminal identity changed during reattachment')
  }
  const ptyLease = deps.rendererResources.claimTransferredResource(owner, qualifier)
  if (!ptyLease) throw new Error('Retained terminal was already reattached')
  deps.rendererResources.assertCurrent(owner)
  attachRendererPty(deps, retained, ptyLease, owner, sender)
  return terminalStartedResponse(retained, true)
}

function recoveryDecisionIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 500) {
    throw new Error('Invalid terminal recovery decision')
  }
  const ids = value.filter(isTerminalId)
  if (ids.length !== value.length || new Set(ids).size !== ids.length) {
    throw new Error('Invalid terminal recovery decision')
  }
  return ids
}

function isTerminalTitle(value: unknown): value is string {
  return isTerminalTitleText(value)
}

function isTerminalAttention(value: unknown): value is 'working' | 'bell' | 'idle' {
  return value === 'working' || value === 'bell' || value === 'idle'
}

function isClassifiedHarnessLaunchFailure(reason: unknown): boolean {
  const message = reason instanceof Error ? reason.message : String(reason)
  return /\bENOENT\b|command not found|unknown option|unrecognized option|unsupported option/i.test(
    message,
  )
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function terminalDimension(value: number): number {
  if (!Number.isFinite(value)) return 80
  return Math.max(2, Math.min(1000, Math.floor(value)))
}
