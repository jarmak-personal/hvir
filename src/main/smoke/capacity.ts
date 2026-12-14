import { arch, cpus, platform, release, totalmem } from 'node:os'

import type { BrowserWindow } from 'electron'

import {
  asHarnessProfileId,
  type HarnessProviderId,
  type HostPath,
  type TerminalRecoverySession,
} from '../../shared'
import { LocalHost } from '../project-host'
import type { PtySupervisor } from '../pty/pty-supervisor'
import type { NativeTerminalApplication } from '../terminal/native-terminal-application'
import {
  createNativeCapacityTerminals,
  type NativeCapacityActivityReport,
} from './capacity-native-terminals'
import { startCapacityOutputFixtures } from './capacity-output-fixtures'
import { observeCapacityNativeEffects } from './capacity-native-effects-observation'
import { verifyCapacityLivePresentationUpdate } from './capacity-live-presentation'
import {
  CAPACITY_REFLOW_HEIGHT,
  CAPACITY_REFLOW_WIDTHS,
  measureCapacityReflow,
} from './capacity-reflow'
import {
  activateCapacityTerminal,
  addCapacityTerminals,
  readTerminalPresentation,
  verifyHiddenPresentationSettles,
  verifyCapacityTerminalSearch,
  verifyCapacitySessionsTerminalDetail,
  verifyCapacityPaletteUpdate,
  verifyTerminalActivity,
  type TerminalActivityReport,
} from './capacity-terminals'
import {
  measureAdditionalTerminalReadiness,
  type TerminalReadinessSampleReport,
} from './capacity-terminal-readiness'
import {
  median,
  sampleElectronProcessMetrics,
  type ElectronProcessMetricReport,
} from './electron-process-metrics'
import {
  CAPACITY_PERFORMANCE_BUDGETS,
  CAPACITY_PERFORMANCE_GATE_ENV,
  capacityPerformanceViolations,
  formatCapacityPerformanceViolation,
  parseCapacityPerformanceMode,
  type CapacityPerformanceMeasurements,
  type CapacityPerformanceMode,
} from './capacity-performance'

const CPU_SAMPLE_DURATION_MS = 30_000
const CPU_SAMPLE_COUNT = 3
const TERMINAL_READINESS_SAMPLE_COUNT = 10

interface CapacityCpuComparison {
  readonly baseline: readonly ElectronProcessMetricReport[]
  readonly twelveTerminals: readonly ElectronProcessMetricReport[]
  readonly baselineMedianRendererPlusGpu: number
  readonly twelveTerminalMedianRendererPlusGpu: number
  readonly ratio: number
}

interface CapacityTerminalReadinessComparison {
  readonly baseline: TerminalReadinessSampleReport
  readonly loaded: TerminalReadinessSampleReport
  readonly ratio: number
}

interface CapacitySmokeReport {
  readonly durationMs: number
  readonly frameGapsMs: readonly number[]
  readonly clickLatenciesMs: readonly number[]
  readonly p99Ms: number
  readonly maxMs: number
  readonly memoryStartKiB?: number
  readonly memoryEndKiB?: number
  readonly memoryPeakKiB?: number
  readonly memoryGrowthKiB?: number
  readonly processMetrics?: ElectronProcessMetricReport
  readonly idleCpu?: CapacityCpuComparison
  readonly terminalReadiness?: CapacityTerminalReadinessComparison
  readonly terminalActivity?: TerminalActivityReport
  readonly nativeTerminalActivity?: NativeCapacityActivityReport
}

interface CapacitySourceEvidence {
  readonly commit: string
  readonly dirty: boolean | 'unknown'
}

export function capacityRecoverySessions(
  supervisor: PtySupervisor,
  providerId: HarnessProviderId,
): readonly TerminalRecoverySession[] {
  const template = supervisor.list()[0]
  if (!template) throw new Error('capacity recovery requires a terminal template')
  return Array.from({ length: 20 }, (_, position) => ({
    id: `capacity-recovery-${position}`,
    providerId,
    profileId: asHarnessProfileId('plain-shell-default'),
    launchRevision: 1,
    recoverySkipCount: 0,
    hostId: template.hostId,
    cwd: template.cwd,
    title: `Recovered capacity shell ${position + 1}`,
    position,
    active: position === 0,
    updatedAt: Date.now(),
  }))
}

export async function runCapacityRecoverySmoke(
  win: BrowserWindow,
  supervisor: PtySupervisor,
): Promise<void> {
  await win.webContents.executeJavaScript(
    `localStorage.setItem('hvir:terminal-recovery-mode', 'prompt')`,
  )
  const loaded = new Promise<void>((resolve) =>
    win.webContents.once('did-finish-load', () => resolve()),
  )
  win.webContents.reload()
  await withTimeout(loaded, 'capacity recovery reload timed out')
  const restored = (await withTimeout(
    win.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 20000;
        const snapshot = () => {
          const rows = [...document.querySelectorAll('.terminal-list-row')];
          const surfaces = [...document.querySelectorAll('.terminal-surface')];
          return {
            dialog: Boolean(document.querySelector('.terminal-recovery-dialog')),
            rows: rows.length,
            surfaces: surfaces.length,
            dormant: document.querySelectorAll(
              '.terminal-list-row[data-terminal-dormant="true"]'
            ).length,
            activeStatus: document.querySelector('.terminal-surface.active')
              ?.getAttribute('data-terminal-status') || ''
          };
        };
        const fail = (message) => reject(
          new Error(message + ': ' + JSON.stringify(snapshot()))
        );
        const waitForDialog = () => {
          const dialog = document.querySelector('.terminal-recovery-dialog');
          const restore = [...(dialog?.querySelectorAll('button') || [])]
            .find((node) => node.textContent?.trim() === 'Restore selected');
          if (restore) {
            restore.click();
            return waitForTerminals();
          }
          if (Date.now() > deadline) return fail('capacity recovery dialog missing');
          setTimeout(waitForDialog, 25);
        };
        const waitForTerminals = () => {
          const current = snapshot();
          if (
            current.rows === 20 &&
            current.surfaces === 1 &&
            current.dormant === 19 &&
            current.activeStatus.startsWith('pid ')
          ) {
            return resolve(
              '20 restored rows · 1 activated PTY · 19 dormant'
            );
          }
          if (Date.now() > deadline) return fail('capacity terminals did not restore');
          setTimeout(waitForTerminals, 25);
        };
        waitForDialog();
      })
    `),
    'capacity recovery interaction timed out',
    25_000,
  )) as string
  await waitForSupervisorCount(supervisor, 1, 'lazy capacity recovery')

  const activated = (await withTimeout(
    win.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const row = [...document.querySelectorAll(
          '.terminal-list-row[data-terminal-dormant="true"]'
        )].at(-1);
        const terminalId = row?.querySelector('.terminal-list-main')
          ?.getAttribute('data-terminal-session');
        if (!row || !terminalId) return reject(new Error('dormant recovery row missing'));
        row.querySelector('.terminal-list-main')?.click();
        document.querySelector('.rail-nav button:nth-child(2)')?.click();
        const snapshot = () => ({
          rowDormant: row.hasAttribute('data-terminal-dormant'),
          dormant: document.querySelectorAll(
            '.terminal-list-row[data-terminal-dormant="true"]'
          ).length,
          surfaces: document.querySelectorAll('.terminal-surface').length,
          surfaceStatus: document.querySelector(
            '.terminal-surface[data-terminal-session="' + CSS.escape(terminalId) + '"]'
          )?.getAttribute('data-terminal-status') || '',
          changesReady: [...document.querySelectorAll('.git-tabs button')]
            .some((node) => /^Changes \\(\\d+\\)$/.test(node.textContent?.trim() || '')),
          resumeAll: Boolean(document.querySelector('.terminal-resume-all-button'))
        });
        const poll = () => {
          const current = snapshot();
          if (
            !current.rowDormant &&
            current.dormant === 18 &&
            current.surfaces === 2 &&
            current.surfaceStatus.startsWith('pid ') &&
            current.changesReady &&
            !current.resumeAll
          ) return resolve(
            'dormant selection started exactly one PTY · 18 remained lazy · Changes ready'
          );
          if (Date.now() > deadline) {
            return reject(new Error(
              'dormant activation did not settle: ' + JSON.stringify(current)
            ));
          }
          setTimeout(poll, 25);
        };
        poll();
      })
    `),
    'capacity dormant activation timed out',
    12_000,
  )) as string
  await waitForSupervisorCount(supervisor, 2, 'dormant capacity activation')
  console.log(
    `[smoke] multi-terminal lazy recovery under load OK (${restored} · ${activated})`,
  )
}

export async function runCapacityLoadSmoke(
  win: BrowserWindow,
  supervisor: PtySupervisor,
  host: LocalHost,
  churnPath: HostPath,
  native?: NativeTerminalApplication,
) {
  const nativeCapacity = native && createNativeCapacityTerminals(win, supervisor, native)
  try {
    return await runCapacityLoad(
      win,
      supervisor,
      host,
      churnPath,
      nativeCapacity,
      native?.effects,
    )
  } finally {
    nativeCapacity?.dispose()
  }
}

async function runCapacityLoad(
  win: BrowserWindow,
  supervisor: PtySupervisor,
  host: LocalHost,
  churnPath: HostPath,
  native?: ReturnType<typeof createNativeCapacityTerminals>,
  effects?: NativeTerminalApplication['effects'],
) {
  const performanceMode = parseCapacityPerformanceMode(
    process.env[CAPACITY_PERFORMANCE_GATE_ENV],
  )
  const source = capacitySourceEvidence()
  const reflow = process.env['HVIR_CAPACITY_REFLOW'] === '1'
  if (
    performanceMode === 'controlled' &&
    (source.commit === 'unknown' || source.dirty !== false)
  ) {
    throw new Error(
      'controlled capacity performance gate requires a clean checkout at a known commit',
    )
  }
  await addCapacityTerminals(win, 1)
  const baselineReadiness = await measureAdditionalTerminalReadiness(
    win,
    supervisor,
    'baseline',
    TERMINAL_READINESS_SAMPLE_COUNT,
  )
  const baselineCpu = await sampleCapacityCpuSeries(win, 'one-terminal baseline')
  await addCapacityTerminals(win, 12)
  if (supervisor.list().length !== 12) {
    throw new Error(
      `capacity smoke expected 12 terminals, found ${supervisor.list().length}`,
    )
  }
  await activateCapacityTerminal(win, 0)
  if (native) await native.hiddenSettles()
  else await verifyHiddenPresentationSettles(win)
  const sessionsTerminal = supervisor.list()[0]!
  if (native) {
    console.log(
      '[smoke:capacity:native-sessions] ' +
        JSON.stringify(await native.sessions(sessionsTerminal.id)),
    )
    console.log(
      '[smoke:capacity:native-appearance] ' + JSON.stringify(await native.appearance()),
    )
  } else {
    const sessionsCapacity = await verifyCapacitySessionsTerminalDetail(
      win,
      supervisor,
      sessionsTerminal.id,
    )
    console.log(
      `[smoke:capacity:contract] one Sessions surface among twelve live terminals OK ` +
        `(${sessionsCapacity.ghosttyInstances} constant Ghostty instances · ` +
        `${sessionsCapacity.sessionsPresented} presented · quiet release)`,
    )
    const paletteCapacity = await verifyCapacityPaletteUpdate(win)
    console.log(
      `[smoke:capacity:contract] 12 retained palette updates + hidden paint suppression OK ` +
        `(${paletteCapacity.synchronousMs.toFixed(1)}ms sync · ` +
        `${paletteCapacity.eventLoopDelayMs.toFixed(1)}ms event loop · ` +
        `${paletteCapacity.hiddenPanes} hidden · ${paletteCapacity.visibleFrames} visible frames)`,
    )
  }
  const twelveTerminalCpu = await sampleCapacityCpuSeries(
    win,
    'one-visible-eleven-hidden',
  )
  const idleCpu = compareCapacityCpu(baselineCpu, twelveTerminalCpu)
  console.log(`[smoke:performance:sample:idle-cpu] ${JSON.stringify(idleCpu)}`)
  if (!native) {
    const presentationCapacity = await verifyCapacityLivePresentationUpdate(
      win,
      supervisor,
    )
    console.log(
      `[smoke:capacity:contract] 12 retained cursor/shaping updates + hidden reveal OK ` +
        `(${presentationCapacity.synchronousMs.toFixed(1)}ms sync · ` +
        `${presentationCapacity.eventLoopDelayMs.toFixed(1)}ms event loop · ` +
        `${presentationCapacity.hiddenPanes} hidden · ` +
        `${presentationCapacity.shapedRuns} runs/${presentationCapacity.shapedCells} cells · ` +
        `max ${presentationCapacity.maxRunCells})`,
    )
  }
  if (reflow) {
    await activateCapacityTerminal(win, 0)
    win.setContentSize(CAPACITY_REFLOW_WIDTHS[0], CAPACITY_REFLOW_HEIGHT)
    const retained = native
      ? await native.retainedHistory(true)
      : await verifyCapacityTerminalSearch(win, supervisor, true)
    console.log(`[smoke:capacity:reflow-history] ${JSON.stringify(retained)}`)
  }
  const effectObservation =
    process.env['HVIR_CAPACITY_OBSERVATION'] === 'native-effects-diagnostic' && effects
      ? observeCapacityNativeEffects(effects)
      : undefined
  let outputFixtures: ReturnType<typeof startCapacityOutputFixtures>
  try {
    outputFixtures = startCapacityOutputFixtures(supervisor)
  } catch (error) {
    effectObservation?.stop()
    throw error
  }
  let churning = true
  const watchChurn = (async (): Promise<void> => {
    let generation = 0
    while (churning) {
      await host.writeFile(churnPath, `capacity churn ${generation++}\n`)
      await new Promise<void>((resolve) => setTimeout(resolve, 200))
    }
  })()

  let report: CapacitySmokeReport | undefined
  let loadFailure: unknown
  let loadFailed = false
  try {
    let loadedReadiness: TerminalReadinessSampleReport
    try {
      await outputFixtures.started()
      loadedReadiness = await measureAdditionalTerminalReadiness(
        win,
        supervisor,
        'loaded',
        TERMINAL_READINESS_SAMPLE_COUNT,
      )
    } finally {
      if (effectObservation) {
        const observed = effectObservation.stop()
        try {
          console.log('HVIR_CAPACITY_NATIVE_EFFECTS ' + JSON.stringify(observed))
        } catch {
          /* Diagnostics must preserve readiness failure and cleanup. */
        }
      }
    }
    const terminalReadiness = compareTerminalReadiness(baselineReadiness, loadedReadiness)
    console.log(
      `[smoke:performance:sample:terminal-readiness] ${JSON.stringify(terminalReadiness)}`,
    )
    console.log(
      `[smoke:capacity:contract] 10 loaded terminal launches ready + exact echo OK ` +
        `(p95 ${loadedReadiness.p95Ms.toFixed(1)}ms / baseline ` +
        `${baselineReadiness.p95Ms.toFixed(1)}ms · max ${loadedReadiness.maxMs.toFixed(1)}ms)`,
    )
    await activateCapacityTerminal(win, 0)
    const nativeBefore = native ? await native.snapshot() : undefined
    const presentationBefore = native ? undefined : await readTerminalPresentation(win)
    const [rendererResult, processResult, reflowResult] = await Promise.allSettled([
      withTimeout(
        win.webContents.executeJavaScript(`
        new Promise((resolve, reject) => {
          const durationMs = 30000;
          const started = performance.now();
          const frameGapsMs = [];
          const clickLatenciesMs = [];
          let previousFrame;
          let clickPending = false;
          let clickTimer;
          const percentile = (values, fraction) => {
            if (!values.length) return 0;
            const sorted = [...values].sort((a, b) => a - b);
            return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
          };
          const measureClick = () => {
            if (clickPending) return;
            const buttons = [...document.querySelectorAll('.rail-nav button:not(:disabled)')];
            const current = buttons.find((button) => button.classList.contains('active'));
            const target = buttons.find((button) => button !== current);
            if (!target) return;
            clickPending = true;
            const clickStarted = performance.now();
            target.click();
            const waitForState = (now) => {
              if (target.classList.contains('active')) {
                clickLatenciesMs.push(Math.max(0, now - clickStarted));
                clickPending = false;
              } else {
                requestAnimationFrame(waitForState);
              }
            };
            requestAnimationFrame(waitForState);
          };
          clickTimer = setInterval(measureClick, 400);
          const frame = (now) => {
            if (previousFrame !== undefined) frameGapsMs.push(now - previousFrame);
            previousFrame = now;
            if (now - started < durationMs) {
              requestAnimationFrame(frame);
              return;
            }
            clearInterval(clickTimer);
            const finish = () => {
              if (clickPending) {
                requestAnimationFrame(finish);
                return;
              }
              const samples = [...frameGapsMs, ...clickLatenciesMs];
              const rounded = (values) => values.map((value) => Math.round(value * 10) / 10);
              resolve({
                durationMs: now - started,
                frameGapsMs: rounded(frameGapsMs),
                clickLatenciesMs: rounded(clickLatenciesMs),
                p99Ms: Math.round(percentile(samples, 0.99) * 10) / 10,
                maxMs: Math.round(Math.max(0, ...samples) * 10) / 10,
              });
            };
            finish();
          };
          requestAnimationFrame(frame);
        })
      `),
        '30-second renderer responsiveness probe timed out',
        40_000,
      ) as Promise<CapacitySmokeReport>,
      sampleElectronProcessMetrics(
        win.webContents.getOSProcessId(),
        CPU_SAMPLE_DURATION_MS,
      ),
      reflow
        ? measureCapacityReflow(win, native ? () => native.columns() : undefined)
        : Promise.resolve(undefined),
    ])
    // Let every finite measurement release its resources before load cleanup.
    if (rendererResult.status === 'rejected') throw rendererResult.reason
    if (processResult.status === 'rejected') throw processResult.reason
    if (reflowResult.status === 'rejected') throw reflowResult.reason
    const rendererReport = rendererResult.value
    const processMetrics = processResult.value
    if (reflowResult.value) {
      console.log(`[smoke:capacity:reflow] ${JSON.stringify(reflowResult.value)}`)
    }
    const fixtureIds = supervisor
      .list()
      .slice(1)
      .map((terminal) => terminal.id)
    const nativeTerminalActivity = native
      ? native.activity(nativeBefore!, await native.snapshot(), fixtureIds)
      : undefined
    const terminalActivity = native
      ? undefined
      : verifyTerminalActivity(
          presentationBefore!,
          await readTerminalPresentation(win),
          fixtureIds,
        )
    report = {
      ...rendererReport,
      processMetrics,
      idleCpu,
      terminalReadiness,
      terminalActivity,
      nativeTerminalActivity,
      memoryStartKiB: processMetrics.memoryStartKiB,
      memoryEndKiB: processMetrics.memoryEndKiB,
      memoryPeakKiB: processMetrics.memoryPeakKiB,
      memoryGrowthKiB: processMetrics.memoryGrowthKiB,
    }
  } catch (reason) {
    loadFailed = true
    loadFailure = reason
  }

  churning = false
  const cleanupFailures: unknown[] = []
  try {
    await watchChurn
  } catch (reason) {
    cleanupFailures.push(reason)
  }
  try {
    await outputFixtures.stop()
  } catch (reason) {
    cleanupFailures.push(reason)
  }
  if (loadFailed) {
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        [loadFailure, ...cleanupFailures],
        'capacity load failed and fixture cleanup was incomplete',
      )
    }
    throw loadFailure
  }
  if (cleanupFailures.length === 1) throw cleanupFailures[0]
  if (cleanupFailures.length > 1) {
    throw new AggregateError(cleanupFailures, 'capacity fixture cleanup was incomplete')
  }
  console.log('[smoke:capacity:contract] 12 output producers acknowledged shutdown')

  if (!report) throw new Error('capacity report was not produced')
  if (native) {
    console.log(
      '[smoke:capacity:native-retained-history] ' +
        JSON.stringify(await native.retainedHistory(false)),
    )
    console.log(
      '[smoke:capacity:native-query] ' +
        JSON.stringify(await native.search(performanceMode)),
    )
    console.log(
      '[smoke:capacity:native-synchronized-output] ' +
        JSON.stringify(await native.synchronizedOutput()),
    )
  } else {
    const capacitySearch = await verifyCapacityTerminalSearch(win, supervisor)
    console.log(
      `[smoke:capacity:terminal-search] 10MB retained cap · ` +
        `${capacitySearch.retainedRows} retained rows · 12 live terminals · ` +
        `${capacitySearch.durationMs.toFixed(1)}ms`,
    )
  }
  const evidence = capacityPerformanceEvidence(report, performanceMode, source)
  console.log(`[smoke:performance:evidence] ${JSON.stringify(evidence)}`)
  if (report.nativeTerminalActivity) {
    console.log(
      '[smoke:capacity:native-contracts] ' +
        JSON.stringify(report.nativeTerminalActivity),
    )
  } else
    console.log(
      `[smoke:capacity:contracts] load passed ` +
        `(${report.terminalActivity!.hiddenPanes} hidden panes · ` +
        `${report.terminalActivity!.nativeDataEvents} native events → ` +
        `${report.terminalActivity!.deliveryCallbacks} bounded deliveries · ` +
        `${report.terminalActivity!.peakBufferedBytes} byte peak buffer · ` +
        `${report.terminalActivity!.synchronizedPanes} synchronized panes)`,
    )
  if (performanceMode === 'controlled' && evidence.violations.length > 0) {
    throw new Error(
      `controlled capacity performance gate failed: ${evidence.violations
        .map(formatCapacityPerformanceViolation)
        .join('; ')}`,
    )
  }
  console.log(
    performanceMode === 'controlled'
      ? '[smoke:performance:gate] controlled budgets passed'
      : `[smoke:performance:gate] evidence only; run npm run performance:capacity on a controlled machine to enforce ${evidence.violations.length} observed crossing(s)`,
  )
  return evidence
}

export type CapacityLoadEvidence = Awaited<ReturnType<typeof runCapacityLoadSmoke>>

export async function sampleCapacityCpuSeries(
  win: BrowserWindow,
  label: string,
): Promise<readonly ElectronProcessMetricReport[]> {
  const samples: ElectronProcessMetricReport[] = []
  for (let index = 0; index < CPU_SAMPLE_COUNT; index += 1) {
    const sample = await sampleElectronProcessMetrics(
      win.webContents.getOSProcessId(),
      CPU_SAMPLE_DURATION_MS,
    )
    samples.push(sample)
    console.log(
      `[smoke:capacity:cpu] ${label} ${index + 1}/${CPU_SAMPLE_COUNT} ` +
        `renderer=${sample.cpu.renderer.toFixed(3)}% ` +
        `gpu=${sample.cpu.gpu.toFixed(3)}% ` +
        `main=${sample.cpu.main.toFixed(3)}% ` +
        `aggregate-children=${sample.cpu.aggregateChildren.toFixed(3)}%`,
    )
  }
  return samples
}

export function compareCapacityCpu(
  baseline: readonly ElectronProcessMetricReport[],
  twelveTerminals: readonly ElectronProcessMetricReport[],
): CapacityCpuComparison {
  const baselineMedianRendererPlusGpu = median(
    baseline.map((sample) => sample.cpu.rendererPlusGpu),
  )
  const twelveTerminalMedianRendererPlusGpu = median(
    twelveTerminals.map((sample) => sample.cpu.rendererPlusGpu),
  )
  const ratio =
    baselineMedianRendererPlusGpu === 0
      ? twelveTerminalMedianRendererPlusGpu === 0
        ? 1
        : Number.POSITIVE_INFINITY
      : twelveTerminalMedianRendererPlusGpu / baselineMedianRendererPlusGpu
  return {
    baseline,
    twelveTerminals,
    baselineMedianRendererPlusGpu,
    twelveTerminalMedianRendererPlusGpu,
    ratio,
  }
}

export function compareTerminalReadiness(
  baseline: TerminalReadinessSampleReport,
  loaded: TerminalReadinessSampleReport,
): CapacityTerminalReadinessComparison {
  return {
    baseline,
    loaded,
    ratio:
      baseline.p95Ms === 0
        ? loaded.p95Ms === 0
          ? 1
          : Number.POSITIVE_INFINITY
        : loaded.p95Ms / baseline.p95Ms,
  }
}

function capacityPerformanceEvidence(
  report: CapacitySmokeReport,
  mode: CapacityPerformanceMode,
  source: CapacitySourceEvidence,
) {
  if (
    !report.idleCpu ||
    !report.terminalReadiness ||
    (!report.terminalActivity && !report.nativeTerminalActivity) ||
    !report.processMetrics
  ) {
    throw new Error('capacity performance evidence was incomplete')
  }
  const measurements: CapacityPerformanceMeasurements = {
    idleRendererPlusGpuRatio: report.idleCpu.ratio,
    terminalReadinessP95Ratio: report.terminalReadiness.ratio,
    terminalReadinessMaxMs: report.terminalReadiness.loaded.maxMs,
    responsivenessP99Ms: report.p99Ms,
    responsivenessMaxMs: report.maxMs,
    workingSetGrowthKiB: report.memoryGrowthKiB ?? 0,
  }
  const cpu = cpus()
  return {
    schemaVersion: 1,
    classification: 'machine-dependent-performance-evidence',
    mode,
    source,
    environment: {
      platform: platform(),
      architecture: arch(),
      release: release(),
      cpuModel: cpu[0]?.model ?? 'unknown',
      logicalCpuCount: cpu.length,
      totalMemoryMiB: Math.round(totalmem() / (1024 * 1024)),
      node: process.versions.node,
      electron: process.versions.electron ?? 'unknown',
      chrome: process.versions.chrome ?? 'unknown',
    },
    sampling: {
      idleCpu: {
        durationMs: CPU_SAMPLE_DURATION_MS,
        samplesPerTopology: CPU_SAMPLE_COUNT,
        baseline: report.idleCpu.baseline,
        twelveTerminals: report.idleCpu.twelveTerminals,
      },
      terminalReadiness: report.terminalReadiness,
      loadedInterval: {
        durationMs: report.durationMs,
        frameSamples: report.frameGapsMs.length,
        clickSamples: report.clickLatenciesMs.length,
        processMetrics: report.processMetrics,
      },
    },
    measurements,
    budgets: CAPACITY_PERFORMANCE_BUDGETS,
    violations: capacityPerformanceViolations(measurements),
  }
}

function capacitySourceEvidence(): CapacitySourceEvidence {
  const commit = process.env['HVIR_SMOKE_SOURCE_COMMIT']
  const dirty = process.env['HVIR_SMOKE_SOURCE_DIRTY']
  return {
    commit: commit && /^[0-9a-f]{40}$/.test(commit) ? commit : 'unknown',
    dirty: dirty === '0' ? false : dirty === '1' ? true : 'unknown',
  }
}

async function waitForSupervisorCount(
  supervisor: PtySupervisor,
  expected: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 10_000
  while (supervisor.list().length !== expected) {
    if (Date.now() > deadline) {
      throw new Error(
        `${label} expected ${expected} supervised terminals, found ${supervisor.list().length}`,
      )
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  message: string,
  timeoutMs = 15_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
