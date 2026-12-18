import { app, dialog } from 'electron'
import { nativeStartupFailure } from '../diagnostics/native-terminal-startup'
import { PtySupervisor } from '../pty/pty-supervisor'
import type { RuntimeDiagnostics } from '../diagnostics/runtime-diagnostics'
import type { ProjectHostCatalog } from '../project-host/project-host-catalog'
import type { RendererEventPublisher } from '../renderer-event-publisher'
import type { TerminalSessionRegistry } from './session-registry'
import type { WorkbenchRuntime } from '../workbench-runtime'
import type { RendererResourceScopes } from '../renderer-resource-scopes'
import { createNativeTerminalApplication } from './native-terminal-application'
import { installTerminalIdentityPublication } from './terminal-identity-publication'
import { TerminalLifecyclePublication } from './terminal-lifecycle-publication'
import { PersistentSshLifecycleCoordinator } from './persistent-ssh-lifecycle'

/** Constructs the existing supervised terminal lifetime and its selected engine.
 * Session/launch/presentation policy stays behind their domain ports. */
export async function installTerminalApplication(
  runtime: Pick<WorkbenchRuntime, 'own'>,
  diagnostics: Pick<RuntimeDiagnostics, 'recordPty' | 'recordNativeStartupFailure'>,
  sessions:
    | TerminalSessionRegistry
    | Pick<TerminalSessionRegistry, 'recordIdentity' | 'cancelIdentityRegistration'>,
  scopes: Pick<RendererResourceScopes, 'isCurrent'>,
  hosts?: Pick<ProjectHostCatalog, 'hostById' | 'connectedHosts' | 'onHostStateChange'>,
  events?: Pick<RendererEventPublisher, 'toWindows' | 'toRenderer'>,
) {
  const ptySupervisor = runtime.own(
    'PTY supervisor',
    new PtySupervisor({
      onDiagnostic: (event) => diagnostics.recordPty(event),
      registerSessionIdentity: (id, harnessSessionId) =>
        sessions.recordIdentity(id, harnessSessionId),
      cancelSessionIdentityRegistration: (id) => sessions.cancelIdentityRegistration(id),
    }),
    (supervisor) => supervisor.disposeAllAndWait(),
  )
  const terminalLifecycle = runtime.own(
    'terminal lifecycle publication',
    new TerminalLifecyclePublication(),
    (publication) => publication.dispose(),
  )
  const persistentSsh =
    'ownerLineage' in sessions
      ? runtime.own(
          'persistent SSH lifecycle',
          new PersistentSshLifecycleCoordinator({
            ptySupervisor,
            sessions,
            lifecycle: terminalLifecycle,
            getHost: (hostId) => hosts?.hostById(hostId),
            onPersistenceChanged: events
              ? (event) => events.toWindows('terminal:persistence-changed', event)
              : undefined,
          }),
          (coordinator) => coordinator.dispose(),
        )
      : undefined
  if (hosts && persistentSsh) {
    const knownStates = new Map<string, string>()
    const syncHostStates = (): void => {
      for (const host of hosts.connectedHosts()) {
        if (knownStates.get(host.hostId) !== 'connected') {
          knownStates.set(host.hostId, 'connected')
          void persistentSsh.reconcileHost(host).catch((error) => {
            console.warn('[terminal] persistent SSH host reconcile failed', error)
          })
        }
      }
      for (const [hostId, state] of knownStates) {
        if (state !== 'connected') continue
        const host = hosts.hostById(hostId)
        if (!host || host.connectionState !== 'connected') {
          knownStates.set(hostId, host?.connectionState ?? 'disconnected')
          void persistentSsh.handleHostDisconnected(hostId).catch(() => undefined)
        }
      }
    }
    runtime.own(
      'persistent SSH host state observer',
      hosts.onHostStateChange(syncHostStates),
      (dispose) => dispose(),
    )
    syncHostStates()
  }
  const native = await createNativeTerminalApplication(ptySupervisor, (owner) =>
    scopes.isCurrent(owner),
  ).catch((error: unknown) => {
    const facts = nativeStartupFailure(error, app)
    diagnostics.recordNativeStartupFailure(facts)
    if (app.isPackaged) {
      dialog.showErrorBox(
        'hvir could not start the terminal',
        `Startup failed at ${facts.stage} (hvir ${facts.appVersion}, Electron ${facts.electron}, GPU compositing ${facts.compositing}).\n\nReinstall hvir or restore the previous verified package using your package manager. Keep your settings and session data.`,
      )
    }
    throw new Error(facts.stage)
  })
  const nativeTerminals = runtime.own('Native terminals', native, (owner) =>
    owner.dispose(),
  )
  if (events) installTerminalIdentityPublication(runtime, ptySupervisor, events)
  return {
    ptys: ptySupervisor,
    ptySupervisor,
    nativeTerminals,
    nativeTerminalPresentation: nativeTerminals.targets,
    terminalLifecycle,
    persistentSsh,
  }
}
