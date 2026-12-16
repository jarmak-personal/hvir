import { randomUUID } from 'node:crypto'
import { screen, type BrowserWindow } from 'electron'
import { localPath, type HostPath } from '../../shared/host-path'
import type { LocalHost } from '../project-host'
import type { PtySupervisor } from '../pty/pty-supervisor'
import type { NativeTerminalApplication } from '../terminal/native-terminal-application'
import { runCapacityTerminalPairedProcess } from './capacity-terminal-pair'

/** Observe a single native process under the tagged load and record phase timings. */
export async function diagnoseCapacityNativePairedProcess(
  win: BrowserWindow,
  supervisor: PtySupervisor,
  host: LocalHost,
  liveReloadPath: HostPath,
  native: NativeTerminalApplication,
): Promise<void> {
  const output = process.env['HVIR_CAPACITY_DIAGNOSTIC_OUTPUT']
  if (!output?.startsWith('/'))
    throw new Error('capacity-native-paired-diagnostic-contract')
  const destination = localPath(output),
    observationsPath = localPath(output + '.observations.json')
  const metadata = {
    diagnosticOnly: true,
    comparativeQualified: false,
    runId: randomUUID(),
    source: {
      commit: process.env['HVIR_SMOKE_SOURCE_COMMIT'],
      dirty: process.env['HVIR_SMOKE_SOURCE_DIRTY'],
    },
    requestedLibrary: process.env['HVIR_NATIVE_TERMINAL_LIBRARY'],
    artifactQualified: false,
  }
  await host.createFileExclusive(destination, { mode: 0o600 })
  await host.createFileExclusive(observationsPath, { mode: 0o600 })
  await host.writeFile(
    destination,
    JSON.stringify({ ...metadata, status: 'started' }) + '\n',
  )
  try {
    const result = await runCapacityTerminalPairedProcess({
      win,
      supervisor,
      host,
      liveReloadPath,
      native,
      runId: metadata.runId,
      refreshHz: screen.getDisplayMatching(win.getBounds()).displayFrequency,
      retainObservations: (observations) =>
        host.writeFile(
          observationsPath,
          JSON.stringify({ ...metadata, observations }) + '\n',
        ),
    })
    await host.writeFile(
      destination,
      JSON.stringify({ ...metadata, status: 'completed', result }) + '\n',
    )
  } catch (error) {
    try {
      await host.writeFile(
        destination,
        JSON.stringify({ ...metadata, status: 'failed' }) + '\n',
      )
    } catch {
      // Diagnostic persistence must not replace the original workload failure.
    }
    throw error
  }
}
