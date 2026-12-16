import { app, dialog } from 'electron'
import { nativeStartupFailure } from '../diagnostics/native-terminal-startup'
import { PtySupervisor } from '../pty/pty-supervisor'
import type { RuntimeDiagnostics } from '../diagnostics/runtime-diagnostics'
import type { TerminalSessionRegistry } from './session-registry'
import type { WorkbenchRuntime } from '../workbench-runtime'
import type { RendererResourceScopes } from '../renderer-resource-scopes'
import { createNativeTerminalApplication } from './native-terminal-application'

/** Constructs the existing supervised terminal lifetime and its selected engine.
 * Session/launch/presentation policy stays behind their domain ports. */
export async function installTerminalApplication(
  runtime: Pick<WorkbenchRuntime, 'own'>,
  diagnostics: Pick<RuntimeDiagnostics, 'recordPty' | 'recordNativeStartupFailure'>,
  sessions: Pick<
    TerminalSessionRegistry,
    'recordIdentity' | 'cancelIdentityRegistration'
  >,
  scopes: Pick<RendererResourceScopes, 'isCurrent'>,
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
  return {
    ptySupervisor,
    nativeTerminals,
    nativeTerminalPresentation: nativeTerminals.targets,
  }
}
