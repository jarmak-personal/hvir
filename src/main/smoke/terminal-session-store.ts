import type {
  TerminalSessionObservationSource,
  TerminalSessionStore,
} from '../terminal/session-registry'
import {
  hostPathEquals,
  joinHostPath,
  type HostPath,
  type TerminalRecoverySession,
} from '../../shared'
import { TerminalSessionRegistry } from '../terminal/session-registry'
import type { ProjectHost } from '../project-host/project-host'

export async function createSmokeTerminalSessionStore(
  defaultRoot: HostPath,
  resources: {
    readonly host: ProjectHost
    readonly cleanup: { defer(name: string, dispose: () => Promise<void>): void }
  },
) {
  let sessions: readonly TerminalRecoverySession[] = []
  const roots = new Map<string, HostPath>()
  const listeners = new Set<() => void>()
  const publish = (): void => {
    for (const listener of listeners) listener()
  }
  const sessionRoot = (id: string): HostPath => roots.get(id) ?? defaultRoot
  const store: TerminalSessionStore & TerminalSessionObservationSource = {
    list: (root) =>
      sessions.filter((session) => hostPathEquals(sessionRoot(session.id), root)),
    get: (id) => {
      const session = sessions.find((candidate) => candidate.id === id)
      return session ? { ...session, workspaceRoot: sessionRoot(id) } : undefined
    },
    observationSnapshot: () =>
      sessions.map((session) => ({ ...session, workspaceRoot: sessionRoot(session.id) })),
    observe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    recordRecoveryDecision: () => Promise.resolve(),
    rename: () => Promise.reject(new Error('Smoke recovery is read-only')),
    recordSpawn: () => Promise.resolve(),
    recordReplacement: () => Promise.resolve(),
    recordIdentity: () => Promise.resolve(true),
    cancelIdentityRegistration: () => undefined,
    updateLayout: () => Promise.resolve(),
    forget: (root, id) => {
      if (hostPathEquals(sessionRoot(id), root)) {
        sessions = sessions.filter((session) => session.id !== id)
        roots.delete(id)
        publish()
      }
      return Promise.resolve()
    },
    rebindProfile: () => Promise.reject(new Error('Smoke recovery is read-only')),
    authorizeReattach: (request) => {
      const stored = sessions.find((session) => session.id === request.id)
      return Boolean(
        stored &&
        stored.providerId === request.providerId &&
        stored.profileId === request.profileId &&
        stored.launchRevision === request.launchRevision &&
        stored.harnessSessionId === request.harnessSessionId &&
        hostPathEquals(request.workspaceRoot, sessionRoot(stored.id)) &&
        hostPathEquals(stored.cwd, request.cwd),
      )
    },
    authorizeResume: () => false,
    authorizeFork: () => false,
    authorizeReplacement: () => false,
    flush: () => Promise.resolve(),
  }
  const isSessionsProjection =
    process.env['HVIR_SMOKE_SCENARIO'] === 'sessions-projection'
  const useRegistry =
    process.env['HVIR_EXTENSION_TERMINAL_PROBE'] === '1' ||
    process.env['HVIR_SMOKE_SCENARIO'] === 'terminal-presentation' ||
    process.env['HVIR_SMOKE_SCENARIO'] === 'native-terminal-workbench'
  const persistentRegistryPath = joinHostPath(
    defaultRoot,
    '.sessions-projection-persistent-ssh.json',
  )
  let persistentRegistry: TerminalSessionRegistry | undefined
  if (isSessionsProjection) {
    await resources.host.removeFile(persistentRegistryPath, { ignoreMissing: true })
    resources.cleanup.defer('sessions-projection persistent SSH file', () =>
      resources.host.removeFile(persistentRegistryPath, { ignoreMissing: true }),
    )
    persistentRegistry = await TerminalSessionRegistry.load(
      resources.host,
      persistentRegistryPath,
    )
    resources.cleanup.defer('sessions-projection persistent registry', () =>
      persistentRegistry!.flush(),
    )
  }
  const compositeSessionsStore: TerminalSessionStore & TerminalSessionObservationSource =
    persistentRegistry
      ? {
          ...store,
          list: (root) => [...store.list(root), ...persistentRegistry.list(root)],
          get: (id) => persistentRegistry.get(id) ?? store.get(id),
          observationSnapshot: () => [
            ...store.observationSnapshot(),
            ...persistentRegistry.observationSnapshot(),
          ],
          observe: (listener) => {
            const stopBase = store.observe(listener)
            const stopPersistent = persistentRegistry.observe(listener)
            return () => {
              void stopBase()
              void stopPersistent()
            }
          },
          forget: async (root, id) => {
            await store.forget(root, id)
            await persistentRegistry.forget(root, id)
          },
          flush: async () => {
            await store.flush()
            await persistentRegistry.flush()
          },
        }
      : store
  const selected = useRegistry
    ? await TerminalSessionRegistry.load(
        resources.host,
        joinHostPath(defaultRoot, '.terminal-command-recovery.json'),
      )
    : compositeSessionsStore
  resources.cleanup.defer('smoke terminal session store', () => selected.flush())
  return {
    store: selected,
    registry: persistentRegistry,
    set: (next: readonly TerminalRecoverySession[]): void => {
      sessions = next
      roots.clear()
      publish()
    },
    add: (root: HostPath, session: TerminalRecoverySession): void => {
      sessions = [...sessions.filter((candidate) => candidate.id !== session.id), session]
      roots.set(session.id, root)
      publish()
    },
    has: (root: HostPath, sessionId: string): boolean =>
      selected.list(root).some((session) => session.id === sessionId),
  }
}
