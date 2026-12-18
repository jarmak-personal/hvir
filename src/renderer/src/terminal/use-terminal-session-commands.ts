import type { TerminalCommandRequest } from '../../../shared/ipc/terminal'
import { useEffect, type RefObject } from 'react'

import { hostPathEquals } from '../../../shared'
import type {
  HarnessProfile,
  HarnessProfileId,
  HarnessProfileProbe,
  HarnessProviderDescriptor,
  HostConnectionState,
  HostPath,
  TerminalIdentityStatus,
} from '../../../shared'
import {
  isConfirmedPersistentLossState,
  isProtectedPersistentSshState,
  persistentSshStatusLabel,
} from './persistent-ssh-policy'
import { profileProbe } from './terminal-probe-policy'
import { terminalForkAvailability } from './terminal-fork-policy'
import type { FreshTerminalStart } from './terminal-runtime-options'
import type { TerminalRuntimeRegistry } from './terminal-runtime-registry'
import {
  createTerminalSession,
  createTerminalForkSession,
  nextTerminalSplitPane,
  terminalWorkspaceSplit,
  type TerminalWorkspaceAction,
  type TerminalWorkspaceModel,
} from './terminal-workspace-model'

export function useTerminalSessionCommands({
  available,
  connectionState = 'connected',
  workspaceRoot,
  profiles,
  providers,
  probes,
  defaultProfile,
  defaultProvider,
  modelRef,
  send,
  closeLaunchMenu,
  focusAttention,
  forgetAttention,
  runtimes,
  onConnectHost,
  onError,
}: {
  readonly available: boolean
  readonly connectionState?: HostConnectionState
  readonly workspaceRoot: HostPath
  readonly profiles: readonly HarnessProfile[]
  readonly providers: readonly HarnessProviderDescriptor[]
  readonly probes: readonly HarnessProfileProbe[]
  readonly defaultProfile?: HarnessProfile
  readonly defaultProvider?: HarnessProviderDescriptor
  readonly modelRef: RefObject<TerminalWorkspaceModel>
  readonly send: (action: TerminalWorkspaceAction) => void
  readonly closeLaunchMenu: () => void
  readonly focusAttention: (id: string) => void
  readonly forgetAttention: (id: string) => void
  readonly runtimes: TerminalRuntimeRegistry
  readonly onConnectHost?: (hostId: string) => Promise<void>
  readonly onError: (message: string) => void
}) {
  useEffect(() => {
    const disposeName = window.hvir.on('terminal:name-changed', (name) => {
      if (!hostPathEquals(name.root, workspaceRoot)) return
      const current = modelRef.current.sessions.find((session) => session.id === name.id)
      if (!current || (name.nameRevision ?? 0) <= (current.nameRevision ?? 0)) return
      send({
        type: 'session-updated',
        session: {
          ...current,
          customName: name.customName,
          nameRevision: name.nameRevision,
        },
      })
    })
    const disposePersistence = window.hvir.on('terminal:persistence-changed', (event) => {
      if (!hostPathEquals(event.root, workspaceRoot)) return
      const current = modelRef.current.sessions.find((session) => session.id === event.id)
      if (!current) return
      if (!event.persistence) {
        if (current.persistence) {
          forgetAttention(event.id)
          runtimes.detachSession(event.id)
          send({ type: 'session-closed', id: event.id })
        }
        return
      }
      const nextStatus = persistentSshStatusLabel(event.persistence, {
        attached: runtimes.isSessionLive(event.id),
        attaching: runtimes.sessionSnapshot(event.id)?.attaching === true,
        connectionState,
      })
      send({
        type: 'session-updated',
        session: {
          ...current,
          persistence: event.persistence,
          status:
            event.persistence.state === 'live' && runtimes.isSessionLive(event.id)
              ? current.status
              : nextStatus,
          ...(event.persistence.state !== 'live' && current.attention === 'working'
            ? { attention: undefined }
            : {}),
        },
      })
    })
    return () => {
      void disposeName()
      void disposePersistence()
    }
  }, [connectionState, forgetAttention, modelRef, runtimes, send, workspaceRoot])
  const launch = (
    profile: HarnessProfile,
    provider: HarnessProviderDescriptor,
    command?: TerminalCommandRequest,
  ): string => {
    const id = command?.terminalId ?? crypto.randomUUID()
    const current = modelRef.current
    const pane = terminalWorkspaceSplit(current) ? current.activePane : 'primary'
    send({
      type: 'session-added',
      session: {
        ...createTerminalSession(
          id,
          profile,
          provider,
          workspaceRoot,
          pane,
          profileProbe(probes, profile)?.capabilities,
        ),
        ...(command
          ? { commandTicket: command.ticket, commandWorkspaceId: command.workspaceId }
          : {}),
      },
    })
    closeLaunchMenu()
    return id
  }

  const add = (
    profileId: HarnessProfileId,
    expectedLaunchRevision?: number,
    command?: TerminalCommandRequest,
  ): string | undefined => {
    if (
      !available ||
      (command &&
        (!hostPathEquals(workspaceRoot, command.root) ||
          profileId !== 'plain-shell-default' ||
          modelRef.current.sessions.some((session) => session.id === command.terminalId)))
    )
      return
    const profile = profiles.find((candidate) => candidate.id === profileId)
    const provider = profile
      ? providers.find((candidate) => candidate.id === profile.providerId)
      : undefined
    if (
      !provider ||
      !profile ||
      (expectedLaunchRevision !== undefined &&
        profile.launchRevision !== expectedLaunchRevision)
    )
      return
    return launch(profile, provider, command)
  }

  const failForkStart = (id: string, reason: string): void => {
    const fork = modelRef.current.sessions.find(
      (session) => session.id === id && session.forkRequest,
    )
    if (!fork?.forkRequest) return
    runtimes.disposeSession(id)
    void window.hvir
      .invoke('terminal:forget', { root: workspaceRoot, id })
      .catch(() => undefined)
    send({
      type: 'session-fork-failed',
      sourceId: fork.forkRequest.sourceSessionId,
      id,
    })
    onError(`Conversation fork failed: ${reason}`)
  }

  const acceptForkIdentity = (
    id: string,
    harnessSessionId: string | undefined,
    identityStatus: TerminalIdentityStatus,
    identityDiverged?: true,
  ): void => {
    const fork = modelRef.current.sessions.find(
      (session) => session.id === id && session.forkRequest,
    )
    if (!fork?.forkRequest) {
      const pendingChild = modelRef.current.sessions.find(
        (session) => session.forkRequest?.sourceSessionId === id,
      )
      if (
        pendingChild?.forkRequest &&
        (identityDiverged ||
          identityStatus !== 'identified' ||
          harnessSessionId !== pendingChild.forkRequest.parentHarnessSessionId)
      ) {
        failForkStart(
          pendingChild.id,
          'The source conversation identity changed while its sibling was starting.',
        )
      }
      return
    }
    const source = modelRef.current.sessions.find(
      (session) => session.id === fork.forkRequest?.sourceSessionId,
    )
    const provider = source
      ? providers.find((candidate) => candidate.id === source.providerId)
      : undefined
    if (
      !source ||
      !provider ||
      !source.forkPending ||
      source.harnessSessionId !== fork.forkRequest.parentHarnessSessionId ||
      source.providerId !== fork.providerId ||
      source.profileId !== fork.profileId ||
      source.launchRevision !== fork.launchRevision ||
      !hostPathEquals(source.cwd, fork.cwd) ||
      !terminalForkAvailability(
        { ...source, forkPending: undefined },
        provider,
        runtimes.isSessionLive(source.id),
      ).available
    ) {
      failForkStart(
        id,
        'The source terminal changed or exited before the fork completed.',
      )
      return
    }
    if (identityDiverged) {
      failForkStart(id, 'The sibling conversation identity diverged during launch.')
      return
    }
    if (identityStatus === 'discovering') return
    if (
      identityStatus !== 'identified' ||
      !harnessSessionId ||
      harnessSessionId === fork.forkRequest.parentHarnessSessionId
    ) {
      failForkStart(id, 'The sibling conversation could not be identified exactly.')
      return
    }
    send({
      type: 'session-fork-succeeded',
      sourceId: fork.forkRequest.sourceSessionId,
      session: {
        ...fork,
        harnessSessionId,
        identityStatus,
        forkRequest: undefined,
      },
    })
  }

  return {
    add,
    fork: (sourceId: string) => {
      const source = modelRef.current.sessions.find((session) => session.id === sourceId)
      const provider = source
        ? providers.find((candidate) => candidate.id === source.providerId)
        : undefined
      if (!source || !provider) return
      const availability = terminalForkAvailability(
        source,
        provider,
        available && runtimes.isSessionLive(source.id),
      )
      if (!availability.available) return
      const fork = createTerminalForkSession(crypto.randomUUID(), source)
      if (!fork) return
      send({ type: 'session-fork-requested', sourceId, session: fork })
    },
    acceptForkIdentity,
    failForkStart,
    handleExit: (id: string, exitCode: number) => {
      const pendingChild = modelRef.current.sessions.find(
        (session) => session.forkRequest?.sourceSessionId === id,
      )
      if (pendingChild) {
        failForkStart(
          pendingChild.id,
          `The source terminal exited before the fork completed (${exitCode}).`,
        )
      }
    },
    startDefault: () => {
      if (
        !available ||
        modelRef.current.sessions.length > 0 ||
        !defaultProvider ||
        !defaultProfile
      ) {
        return
      }
      launch(defaultProfile, defaultProvider)
    },
    acceptFreshStart: (id: string, started: FreshTerminalStart) => {
      const session = modelRef.current.sessions.find((candidate) => candidate.id === id)
      if (!session) return
      send({
        type: 'session-replaced',
        id,
        session: {
          ...session,
          id: started.sessionId,
          customName: undefined,
          nameRevision: undefined,
          status: started.status,
          telemetry: undefined,
          attention: undefined,
          harnessSessionId: started.harnessSessionId,
          identityStatus: started.identityStatus,
          capabilities: started.capabilities,
          resumeOnStart: false,
        },
      })
    },
    focus: (id: string) => {
      focusAttention(id)
      send({ type: 'session-focused', id })
    },
    split: () => {
      if (!available || !defaultProvider || !defaultProfile) return
      const current = modelRef.current
      send({
        type: 'session-added',
        session: createTerminalSession(
          crypto.randomUUID(),
          defaultProfile,
          defaultProvider,
          workspaceRoot,
          current.sessions.length === 0 ? 'primary' : nextTerminalSplitPane(current),
        ),
      })
    },
    moveToOtherPane: (id: string) => send({ type: 'session-moved', id }),
    reconnectSession: async (id: string) => {
      const session = modelRef.current.sessions.find((candidate) => candidate.id === id)
      if (!session || session.persistence?.state === 'termination-pending') return
      try {
        if (connectionState !== 'connected' && onConnectHost) {
          await onConnectHost(workspaceRoot.hostId)
        }
        send({ type: 'session-focused', id })
        await runtimes.reattachSession(id)
      } catch (reason) {
        onError(reason instanceof Error ? reason.message : String(reason))
      }
    },
    retryTermination: async (id: string) => {
      const session = modelRef.current.sessions.find((candidate) => candidate.id === id)
      if (!session?.persistence) return
      try {
        if (connectionState !== 'connected' && onConnectHost) {
          await onConnectHost(workspaceRoot.hostId)
        }
        const result = await window.hvir.invoke('terminal:terminate-persistent', {
          id,
          workspaceRoot,
        })
        if (result.outcome === 'terminated' || result.outcome === 'already-absent') {
          forgetAttention(id)
          runtimes.detachSession(id)
          send({ type: 'session-closed', id })
        } else {
          send({
            type: 'session-updated',
            session: {
              ...session,
              persistence: { state: 'termination-pending' },
              status: result.message ?? 'Termination pending · remote state unconfirmed',
              attention: undefined,
            },
          })
        }
      } catch (reason) {
        onError(reason instanceof Error ? reason.message : String(reason))
      }
    },
    abandonSession: async (id: string) => {
      try {
        await window.hvir.invoke('terminal:abandon-persistent', { id })
        forgetAttention(id)
        runtimes.detachSession(id)
        send({ type: 'session-closed', id })
      } catch (reason) {
        onError(reason instanceof Error ? reason.message : String(reason))
      }
    },
    close: (id: string) => {
      const session = modelRef.current.sessions.find((candidate) => candidate.id === id)
      if (session?.forkRequest) {
        forgetAttention(id)
        failForkStart(id, 'The pending sibling was closed before launch completed.')
        return
      }
      const pendingChild = modelRef.current.sessions.find(
        (candidate) => candidate.forkRequest?.sourceSessionId === id,
      )
      if (pendingChild) {
        failForkStart(
          pendingChild.id,
          'The source terminal was closed before the fork completed.',
        )
      }
      if (
        session?.persistence &&
        isProtectedPersistentSshState(session.persistence.state) &&
        !isConfirmedPersistentLossState(session.persistence.state)
      ) {
        forgetAttention(id)
        runtimes.detachSession(id)
        send({
          type: 'session-updated',
          session: {
            ...session,
            persistence: { state: 'termination-pending' },
            status: 'Terminating remote session…',
            attention: undefined,
          },
        })
        void window.hvir
          .invoke('terminal:terminate-persistent', { id, workspaceRoot })
          .then(
            (result) => {
              if (
                result.outcome === 'terminated' ||
                result.outcome === 'already-absent'
              ) {
                send({ type: 'session-closed', id })
                return
              }
              const latest = modelRef.current.sessions.find(
                (candidate) => candidate.id === id,
              )
              if (!latest) return
              send({
                type: 'session-updated',
                session: {
                  ...latest,
                  persistence: { state: 'termination-pending' },
                  status:
                    result.message ?? 'Termination pending · remote state unconfirmed',
                  attention: undefined,
                },
              })
            },
            (reason: unknown) => {
              const latest = modelRef.current.sessions.find(
                (candidate) => candidate.id === id,
              )
              if (!latest) return
              send({
                type: 'session-updated',
                session: {
                  ...latest,
                  persistence: { state: 'termination-pending' },
                  status: 'Termination pending · remote state unconfirmed',
                  attention: undefined,
                },
              })
              onError(reason instanceof Error ? reason.message : String(reason))
            },
          )
        return
      }
      forgetAttention(id)
      const pendingReplacementId = runtimes.disposeSession(id)
      if (pendingReplacementId) {
        void window.hvir
          .invoke('terminal:forget', { root: workspaceRoot, id: pendingReplacementId })
          .catch(() => undefined)
      }
      void window.hvir
        .invoke('terminal:forget', { root: workspaceRoot, id })
        .catch(() => undefined)
      send({ type: 'session-closed', id })
    },
  }
}
