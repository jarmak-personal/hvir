import type { BrowserWindow } from 'electron'

import type { GitWorkerProtocol, HostPath } from '../../shared'
import type { ExtensionApplicationRuntime } from '../extensions/extension-application'
import { dispatchWorkerHostCall } from '../git/worker-host-broker'
import type { ProjectHost } from '../project-host'
import type { RendererResourceScopes } from '../renderer-resource-scopes'
import type { LiveSessionMetadataSources } from '../terminal/live-session-metadata'
import { createWorkerClient, workerPath, type WorkerClient } from '../worker-host'
import type { SmokeCleanup } from './cleanup'
import type { SmokeFailureCheckpoint } from './failure-evidence.mts'
import { verifyRendererAuthorityLifecycle } from './renderer-authority'

export interface GitHostCallPause {
  readonly reached: Promise<void>
  readonly release: () => void
}

export interface SmokeGitHostCallGate {
  readonly pauseNext: () => GitHostCallPause
  readonly wrap: <T>(operation: () => Promise<T>) => Promise<T>
  readonly release: () => void
}

/** Deterministic one-shot pause for a real git-worker host call during smoke teardown. */
export function createSmokeGitHostCallGate(): SmokeGitHostCallGate {
  let active:
    { readonly hit: () => void; readonly releasePromise: Promise<void> } | undefined
  let releasePending: (() => void) | undefined
  return {
    pauseNext() {
      let hit: () => void = () => undefined
      let release: () => void = () => undefined
      const reached = new Promise<void>((resolve) => {
        hit = resolve
      })
      const releasePromise = new Promise<void>((resolve) => {
        release = resolve
      })
      active = { hit, releasePromise }
      releasePending = release
      return { reached, release }
    },
    async wrap<T>(operation: () => Promise<T>): Promise<T> {
      if (active) {
        const pause = active
        active = undefined
        pause.hit()
        await pause.releasePromise
      }
      return operation()
    },
    release() {
      releasePending?.()
    },
  }
}

export function acquireSmokeGitWorker(
  host: ProjectHost,
  projectRoot: HostPath,
  cleanup: SmokeCleanup,
): {
  readonly worker: WorkerClient<GitWorkerProtocol>
  readonly gate: SmokeGitHostCallGate
} {
  const gate = createSmokeGitHostCallGate()
  const worker = cleanup.acquire(
    'Git worker',
    () =>
      createWorkerClient<GitWorkerProtocol>(
        workerPath('git-worker.js'),
        'hvir-git-smoke',
        (call) =>
          gate.wrap(() => dispatchWorkerHostCall(call, { host, root: projectRoot })),
      ),
    (client) => {
      client.dispose()
      gate.release()
    },
  )
  return { worker, gate }
}

/**
 * Exercise real renderer->preload->IPC router->git-worker and extension IPC paths
 * before teardown so normal failures remain visible while pending and late
 * shutdown requests settle cleanly without delaying exit.
 */
export async function verifyShutdownIpcLifecycle(options: {
  readonly win: BrowserWindow
  readonly root: HostPath
  readonly host: ProjectHost
  readonly extensions: ExtensionApplicationRuntime
  readonly context: LiveSessionMetadataSources
  readonly cleanup: SmokeCleanup
  readonly pauseNextGitHostCall: () => GitHostCallPause
}): Promise<string> {
  const { win, root, host, extensions, context, cleanup, pauseNextGitHostCall } = options

  await extensions.start(host, context, {
    local: host,
    hostById: (id) => (id === host.hostId ? host : undefined),
    listHosts: () => [
      {
        hostId: host.hostId,
        label: 'Local',
        kind: 'local',
        connectionState: host.connectionState,
        watchTier: host.watchTier,
      },
    ],
    materializeHost: (id) => {
      if (id !== host.hostId) throw new Error('Unknown host')
      return Promise.resolve(host)
    },
    onHostStateChange: (listener) => host.onConnectionState(listener),
  })
  cleanup.defer('extensions', () => extensions.dispose())

  const normalOutcome = (await win.webContents.executeJavaScript(`
    (async () => {
      const root = ${JSON.stringify(root)};
      const changes = await window.hvir.invoke('git:changes', { root });
      if (!changes || !Array.isArray(changes.workingTree)) {
        throw new Error('git:changes did not return a valid changes payload');
      }
      const extContext = await window.hvir.invoke('extensions:context', undefined);
      if (!extContext || extContext.surface !== 'viewer') {
        throw new Error('extensions:context did not return viewer context');
      }
      await window.hvir.invoke('extensions:demand', []);

      let outsideError = '';
      try {
        await window.hvir.invoke('git:changes', {
          root: { hostId: root.hostId, path: '/outside-project-shutdown-probe' },
        });
      } catch (reason) {
        outsideError = reason instanceof Error ? reason.message : String(reason);
      }
      if (!outsideError.includes('escapes the project root')) {
        throw new Error('Normal git:changes failure was not visible: ' + outsideError);
      }
      return 'normal-ok · genuine-error-visible';
    })()
  `)) as string

  const pausedGit = pauseNextGitHostCall()
  await win.webContents.executeJavaScript(`
    (() => {
      const root = ${JSON.stringify(root)};
      const triggerLateRequests = () => {
        void window.hvir.invoke('git:changes', { root }).catch(() => undefined);
        void window.hvir.invoke('extensions:context', undefined).catch(() => undefined);
        void window.hvir.invoke('extensions:demand', []).catch(() => undefined);
      };
      window.addEventListener('pagehide', triggerLateRequests, { once: true });
      window.addEventListener('unload', triggerLateRequests, { once: true });
      void window.hvir.invoke('git:changes', { root }).catch(() => undefined);
      void window.hvir.invoke('extensions:context', undefined).catch(() => undefined);
      void window.hvir.invoke('extensions:demand', []).catch(() => undefined);
    })()
  `)
  await pausedGit.reached

  return `${normalOutcome} · pending-git+extensions-armed`
}

export async function runRendererAuthorityScenario(options: {
  readonly win: BrowserWindow
  readonly root: HostPath
  readonly host: ProjectHost
  readonly extensions: ExtensionApplicationRuntime
  readonly context: LiveSessionMetadataSources
  readonly cleanup: SmokeCleanup
  readonly resources: RendererResourceScopes
  readonly checkpoint: (checkpoint: SmokeFailureCheckpoint) => void
  readonly pauseNextGitHostCall: () => GitHostCallPause
}): Promise<string> {
  const shutdownProbe = await verifyShutdownIpcLifecycle(options)
  const result = await verifyRendererAuthorityLifecycle({
    win: options.win,
    resources: options.resources,
    checkpoint: options.checkpoint,
  })
  return `${result} · ${shutdownProbe}`
}
