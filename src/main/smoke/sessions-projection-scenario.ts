import { localPath, type HostPath, type ProjectState } from '../../shared'
import type { IpcDeps } from '../ipc/deps'
import type { ProjectHost } from '../project-host'
import {
  createPersistentSshSmokeHarness,
  type PersistentSshSmokeHarness,
} from './persistent-ssh-surface'
import { createSessionsProjectState } from './sessions-project-fixture'
import { sessionsPresentationSmokeProvider } from './sessions-presentation-provider'
import { verifySessionsProjectionSmoke } from './sessions-projection'
import type { SmokeRendererReadiness } from './renderer-readiness-observer'

export function createSessionsProjectionSmokeFixture(
  enabled: boolean,
  options: Omit<
    Parameters<typeof createPersistentSshSmokeHarness>[0],
    'sessions' | 'getProjectState' | 'publishState'
  > & {
    readonly sessionHarness: {
      readonly registry?: Parameters<
        typeof createPersistentSshSmokeHarness
      >[0]['sessions']
      readonly add: Parameters<typeof verifySessionsProjectionSmoke>[0]['addRetained']
    }
    readonly projectFixture: {
      readonly get: () => ProjectState
      readonly base: () => ProjectState
      readonly set: (state: ProjectState) => ProjectState
    }
    readonly localHost: ProjectHost
    readonly smokeRoot: HostPath
    readonly localRoots: readonly [HostPath, HostPath]
  },
  cleanup: { defer(name: string, dispose: () => void): void },
): {
  readonly remoteHost: ProjectHost
  readonly ipcOverrides: (
    base: Pick<IpcDeps, 'connectHost' | 'switchWorkspace'>,
  ) => Partial<Pick<IpcDeps, 'persistentSsh' | 'connectHost' | 'switchWorkspace'>>
  readonly run: (
    args: Pick<
      Parameters<typeof verifySessionsProjectionScenario>[0],
      'native' | 'win' | 'initialOwner' | 'resources' | 'readiness'
    >,
  ) => Promise<boolean>
} {
  const publishState = (state: ProjectState): void =>
    options.emit('project:state', options.projectFixture.set(state))
  const harness =
    enabled && options.sessionHarness.registry
      ? createPersistentSshSmokeHarness({
          ...options,
          sessions: options.sessionHarness.registry,
          getProjectState: () => options.projectFixture.get(),
          publishState,
        })
      : undefined
  if (harness) cleanup.defer('persistent SSH smoke harness', () => harness.dispose())
  return {
    remoteHost: harness?.host ?? options.baseHost,
    ipcOverrides: (base) =>
      harness
        ? {
            persistentSsh: harness.coordinator,
            connectHost: (hostId, owner) =>
              hostId === harness.host.hostId
                ? harness.connectRemoteHost()
                : base.connectHost(hostId, owner),
            switchWorkspace: (projectId, workspaceId) =>
              projectId.includes(harness.host.hostId)
                ? Promise.resolve(harness.switchToRemoteWorkspace())
                : base.switchWorkspace(projectId, workspaceId),
          }
        : {},
    run: async (args) => {
      if (!enabled) return false
      const result = await verifySessionsProjectionScenario({
        ...args,
        smokeRoot: options.smokeRoot,
        smokeProjectState: options.projectFixture.base,
        roots: [options.localRoots[0], options.localRoots[1], options.remoteRoot],
        addRetained: options.sessionHarness.add,
        host: options.localHost,
        provider: sessionsPresentationSmokeProvider,
        providerId: options.providerId,
        supervisor: options.supervisor,
        publishState,
        persistentSsh: harness,
      })
      console.log(`[smoke] Sessions projection OK (${result})`)
      console.log('HVIR_SMOKE_OK')
      return true
    },
  }
}

export async function verifySessionsProjectionScenario(
  options: Omit<
    Parameters<typeof verifySessionsProjectionSmoke>[0],
    'replacementReady' | 'captureDirectory' | 'state'
  > & {
    readonly readiness: SmokeRendererReadiness
    readonly smokeRoot: HostPath
    readonly smokeProjectState: () => ProjectState
    readonly persistentSsh?: PersistentSshSmokeHarness
  },
): Promise<string> {
  const { readiness, smokeRoot, smokeProjectState, persistentSsh, ...projection } =
    options
  const state = createSessionsProjectState(
    projection.host,
    smokeRoot,
    projection.roots[0],
    projection.roots[1],
    projection.roots[2],
    smokeProjectState,
  )
  const result = await readiness.withReplacement(
    projection.initialOwner,
    (replacementReady) =>
      verifySessionsProjectionSmoke({
        ...projection,
        state,
        replacementReady,
        captureDirectory: process.env.HVIR_SESSIONS_CAPTURE_DIR
          ? localPath(process.env.HVIR_SESSIONS_CAPTURE_DIR)
          : undefined,
      }),
  )
  if (!persistentSsh) return result
  return `${result} ${await persistentSsh.verify(projection.win, state)}`
}
