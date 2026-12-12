import { createHash, randomUUID } from 'node:crypto'
import { screen, type BrowserWindow } from 'electron'
import {
  dirnameHostPath,
  joinHostPath,
  localPath,
  type HostPath,
} from '../../shared/host-path'
import type { LocalHost } from '../project-host'
import type { PtySupervisor } from '../pty/pty-supervisor'
import type { NativeTerminalApplication } from '../terminal/native-terminal-application'
import { runCapacityTerminalPairedProcess } from './capacity-terminal-pair'
import {
  CAPACITY_TERMINAL_COMPARISON_COUNTS,
  CAPACITY_TERMINAL_COMPARISON_GRID,
  CAPACITY_TERMINAL_COMPARISON_ORDER,
  type CapacityTerminalPassedProcess,
} from './capacity-terminal-comparison'

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('capacity-pair-identity-object')
  return value as Record<string, unknown>
}
const text = (value: unknown): string => {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200)
    throw new Error('capacity-pair-identity-text')
  return value
}
const sha = (value: unknown): string => {
  const result = text(value)
  if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(result))
    throw new Error('capacity-pair-identity-sha')
  return result
}

/** Closed contributor-only protocol; application I/O stays behind ProjectHost. */
export async function runCapacityTerminalComparisonScenario(
  win: BrowserWindow,
  supervisor: PtySupervisor,
  host: LocalHost,
  liveReloadPath: HostPath,
  native?: NativeTerminalApplication,
): Promise<boolean> {
  const rawIndex = process.env['HVIR_CAPACITY_COMPARISON_INDEX']
  const keys = ['RUN_ID', 'INDEX', 'RESULT', 'REFRESH_HZ']
  if (keys.every((key) => process.env['HVIR_CAPACITY_COMPARISON_' + key] === undefined))
    return false
  const runId = process.env['HVIR_CAPACITY_COMPARISON_RUN_ID']
  const resultPath = process.env['HVIR_CAPACITY_COMPARISON_RESULT']
  const refreshHz = Number(process.env['HVIR_CAPACITY_COMPARISON_REFRESH_HZ'])
  if (
    !rawIndex ||
    !/^[0-7]$/.test(rawIndex) ||
    !runId ||
    !/^[a-f0-9-]{36}$/.test(runId) ||
    !resultPath?.startsWith('/') ||
    !Number.isFinite(refreshHz) ||
    refreshHz <= 0 ||
    process.env['HVIR_CAPACITY_PERFORMANCE_GATE'] !== 'controlled' ||
    process.env['HVIR_CAPACITY_OBSERVATION'] !== undefined
  )
    throw new Error('capacity-pair-invocation-contract')
  const index = Number(rawIndex)
  const destination = localPath(resultPath)
  const parent = object(
    JSON.parse(
      (
        await host.readFile(
          joinHostPath(dirnameHostPath(destination), 'source-identity.json'),
        )
      ).toString(),
    ) as unknown,
  )
  const runtime = object(parent.runtimeBuild)
  const sourceSha = sha(parent.sourceSha)
  if (
    process.env['HVIR_SMOKE_SOURCE_DIRTY'] !== '0' ||
    process.env['HVIR_SMOKE_SOURCE_COMMIT'] !== sourceSha
  )
    throw new Error('capacity-pair-clean-source-identity')
  const frontendSha = sha(runtime.frontendSha256)
  const lockfileSha = sha(parent.lockfileSha256)
  const artifact = native
    ? {
        sha256: sha(parent.nativeLibrarySha256),
        coreVersion:
          text(object(parent.nativeSdk).applicationVersion) +
          '/vt-' +
          text(object(parent.nativeSdk).vtVersion),
        build: text(object(parent.nativeSdk).source),
      }
    : {
        sha256: frontendSha,
        coreVersion: text(parent.webVersion),
        build: sourceSha,
      }
  const waylandOutput = parent.waylandOutput ? object(parent.waylandOutput) : undefined
  const observed = await runCapacityTerminalPairedProcess({
    win,
    supervisor,
    host,
    liveReloadPath,
    native,
    index,
    runId,
    refreshHz,
    waylandOutput: waylandOutput && {
      width: Number(waylandOutput.width),
      height: Number(waylandOutput.height),
      refreshHz: Number(waylandOutput.refreshHz),
    },
    retainObservations: (observations) =>
      host.writeFile(
        localPath(resultPath + '.observations.json'),
        JSON.stringify(observations, null, 2) + '\n',
      ),
  })
  const layout = observed.layout
  const result = {
    ...observed,
    status: 'passed' as const,
    engine: CAPACITY_TERMINAL_COMPARISON_ORDER[index]!,
    artifact,
    runtimeEnvironment: {
      versions: {
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        node: process.versions.node,
      },
      platform: process.platform,
      architecture: process.arch,
      buildChannel: 'smoke',
      requestedRefreshHz: refreshHz,
      launchFlags: process.argv.filter(
        (value) =>
          value === '--no-sandbox' ||
          value === '--ozone-platform=x11' ||
          value === '--ozone-platform=wayland',
      ),
      productionSandboxQualified: false,
    },
    identity: {
      sourceSha,
      configurationSha: digest({
        frontendSha,
        lockfileSha,
        paneWidth: 820,
        window: [1283, 800],
        fontSize: layout.fontSize,
        refreshHz: observed.refreshHz,
        backingScale: layout.scale,
        presentation: parent.presentation,
        ozone: parent.ozone,
      }),
      workloadSha: digest({
        rows: 3000,
        viewportGrid: CAPACITY_TERMINAL_COMPARISON_GRID,
        counts: CAPACITY_TERMINAL_COMPARISON_COUNTS,
        warmups: 10,
        observer: 'compositor-tags-v3',
        scrollCompletion: 'whole-page-state-and-compositor',
        readinessLabels: ['baseline', 'loaded'],
        bitsPerPayloadCell: 2,
        tagCells: 27,
        semanticRounds: 300,
      }),
      topologySha: digest({
        steadyLive: 12,
        taggedActor: 0,
        hiddenPlain: 1,
        ansi: 2,
        synchronized: 9,
        temporaryReadinessProbes: 10,
      }),
      observationMethod: 'BrowserWindow.capturePage:synthetic-terminal-tag-v3' as const,
      refreshHz: observed.refreshHz,
      rows: layout.rows,
      columns: layout.columns,
      fontSize: layout.fontSize,
      cssWidth: layout.paneWidth,
      cssHeight: layout.paneHeight,
      backingScale: layout.scale,
    },
  }
  result satisfies CapacityTerminalPassedProcess
  await host.writeFile(destination, JSON.stringify(result, null, 2) + '\n')
  return true
}

/** One separately labelled fault run through the identical paired workload owner.
 * Its receipts cannot be submitted as an accepted comparative process. */
export async function diagnoseCapacityNativePairedProcess(
  win: BrowserWindow,
  supervisor: PtySupervisor,
  host: LocalHost,
  liveReloadPath: HostPath,
  native?: NativeTerminalApplication,
): Promise<void> {
  const output = process.env['HVIR_CAPACITY_DIAGNOSTIC_OUTPUT']
  if (!native || !output?.startsWith('/'))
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
      index: 1,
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
