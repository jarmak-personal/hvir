import type { BrowserWindow } from 'electron'

import type { PtySupervisor } from '../pty/pty-supervisor'
import { verifyStreamingTerminalSearch } from './terminal-search-streaming'
import { verifyHighMatchTerminalSearch } from './terminal-search-high-match'
import { focusSmokeWindow } from './window-focus'

export interface TerminalRenderStats {
  readonly parsedWrites: number
  readonly renderRequests: number
  readonly renderFrames: number
  readonly fullRenderFrames: number
  readonly paused: boolean
  readonly pendingFrame: boolean
  readonly synchronizedOutput: boolean
  readonly synchronizedOutputRecoveries: number
  readonly retainedRows: number
  readonly retainedByteLimit: number
}

export interface TerminalPresentationSample extends TerminalRenderStats {
  readonly sessionId: string
  readonly visible: boolean
  readonly delivery: TerminalDeliverySample
  readonly semanticRegions: number
  readonly semanticRegionLimit: number
}

export interface TerminalDeliverySample {
  readonly nativeDataEvents: number
  readonly deliveryCallbacks: number
  readonly receivedBytes: number
  readonly deliveredBytes: number
  readonly peakBufferedBytes: number
  readonly bufferedBytes: number
  readonly pending: boolean
  readonly presentation: 'visible' | 'hidden'
}

export interface TerminalActivityReport {
  readonly hiddenPanes: number
  readonly hiddenParsedWrites: number
  readonly hiddenPresentationFrames: number
  readonly visiblePresentationFrames: number
  readonly nativeDataEvents: number
  readonly deliveryCallbacks: number
  readonly terminalWrites: number
  readonly peakBufferedBytes: number
  readonly synchronizedPanes: number
}

export interface TerminalSearchCapacityReport {
  readonly durationMs: number
  readonly retainedRows: number
}

export const CAPACITY_RETAINED_HISTORY_ROWS = 120_000

/** Shared deterministic retained-cap producer for either engine's real PTY. */
export function capacityRetainedHistoryProducer(unicodeWrapped: boolean): string {
  return (
    `awk 'BEGIN { for (i=0; i<${CAPACITY_RETAINED_HISTORY_ROWS}; i++) ` +
    `printf "capacity-retained-fill-%06d-` +
    `${unicodeWrapped ? '界é🙂'.repeat(40) : 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqr'}\\r\\n", i }'; ` +
    `printf '\\033]0;Capacity retained ready\\007'; ` +
    `IFS= read -r hvir_capacity_search\n`
  )
}

export interface TerminalPaletteCapacityReport {
  readonly synchronousMs: number
  readonly eventLoopDelayMs: number
  readonly paneCount: number
  readonly hiddenPanes: number
  readonly visibleFrames: number
}

export interface SessionsTerminalCapacityReport {
  readonly liveTerminals: number
  readonly ghosttyInstances: number
  readonly sessionsPresented: number
  readonly hiddenRenderFrameDelta: number
}

export async function waitForCapacityTerminalCount(
  win: BrowserWindow,
  expected: number,
): Promise<void> {
  await withTimeout(
    win.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const expected = ${expected};
        const deadline = Date.now() + 20000;
        const snapshot = () => ({
          rows: document.querySelectorAll('.terminal-list-row').length,
          surfaces: document.querySelectorAll('.terminal-surface').length,
          activeStatus: document.querySelector('.terminal-surface.active')
            ?.getAttribute('data-terminal-status') || ''
        });
        const poll = () => {
          const current = snapshot();
          if (
            current.rows === expected &&
            current.surfaces === expected &&
            current.activeStatus.startsWith('pid ')
          ) return resolve(undefined);
          if (Date.now() > deadline) {
            return reject(new Error(
              'capacity terminals did not settle: ' + JSON.stringify(current)
            ));
          }
          setTimeout(poll, 25);
        };
        poll();
      })
    `),
    `capacity did not reach ${expected} terminals`,
    25_000,
  )
}

export interface CapacityTerminalAddPhases {
  readonly shellFoundAtMs: number
  readonly shellClickAtMs: number
  readonly domPidObservedAtMs: number
  readonly domPidLastUnsuccessfulPollAtMs?: number
  readonly domPidSuccessfulPollAtMs: number
}
export async function addCapacityTerminals(
  win: BrowserWindow,
  targetCount: number,
  observe?: (phases: readonly CapacityTerminalAddPhases[]) => void,
): Promise<readonly number[]> {
  const result = (await withTimeout(
    win.webContents.executeJavaScript(`
      (async () => {
        const targetCount = ${targetCount};
        const deadline = Date.now() + 30000;
        const actionStartedAtMs = [];
        const phases = [];
        const waitFor = (predicate, message) =>
          new Promise((resolve, reject) => {
            const poll = () => {
              const value = predicate();
              if (value) return resolve(value);
              if (Date.now() > deadline) return reject(new Error(message));
              setTimeout(poll, 25);
            };
            poll();
          });
        for (
          let expected = document.querySelectorAll('.terminal-list-row').length + 1;
          expected <= targetCount;
          expected++
        ) {
          const add = await waitFor(
            () => document.querySelector(
              'button[aria-label="New terminal"]:not(:disabled)'
            ),
            'new-terminal button unavailable at ' + expected
          );
          actionStartedAtMs.push(Date.now());
          add.click();
          const shell = await waitFor(
            () => [...document.querySelectorAll('.terminal-new-menu button')]
              .find((node) => node.querySelector('strong')?.textContent?.trim() === 'Shell'),
            'shell menu item unavailable at ' + expected
          );
          const phase={shellFoundAtMs:Date.now(),shellClickAtMs:Date.now(),domPidObservedAtMs:undefined,
            domPidLastUnsuccessfulPollAtMs:undefined,domPidSuccessfulPollAtMs:undefined};
          phases.push(phase);
          shell.click();
          await waitFor(() => {
            const active = document.querySelector('.terminal-surface.active');
            const settled = document.querySelectorAll('.terminal-list-row').length === expected &&
              document.querySelectorAll('.terminal-surface').length === expected &&
              (active?.getAttribute('data-terminal-status') || '').startsWith('pid ');
            if(settled)phase.domPidSuccessfulPollAtMs=Date.now();
            else phase.domPidLastUnsuccessfulPollAtMs=Date.now();
            return settled;
          }, 'terminal did not settle at ' + expected);
          phase.domPidObservedAtMs=Date.now();
        }
        return {actions:actionStartedAtMs,phases};
      })()
    `),
    `capacity terminal setup timed out at ${targetCount}`,
    35_000,
  )) as { actions: readonly number[]; phases: readonly CapacityTerminalAddPhases[] }
  try {
    observe?.(result.phases)
  } catch {
    /* Observation must not change launch behavior. */
  }
  return result.actions
}

export async function activateCapacityTerminal(
  win: BrowserWindow,
  position: number,
): Promise<void> {
  await withTimeout(
    win.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const position = ${position};
        const deadline = Date.now() + 5000;
        const rows = [...document.querySelectorAll('.terminal-list-row')];
        const row = rows[position];
        const button = row?.querySelector('.terminal-list-main');
        if (!row || !button) return reject(new Error('terminal row missing at ' + position));
        button.click();
        const poll = () => {
          const visible = [...document.querySelectorAll('.terminal-surface')]
            .filter((surface) => getComputedStyle(surface).visibility === 'visible');
          if (row.classList.contains('active') && visible.length === 1) {
            return resolve(undefined);
          }
          if (Date.now() > deadline) {
            return reject(new Error('terminal did not activate at ' + position));
          }
          setTimeout(poll, 25);
        };
        poll();
      })
    `),
    `capacity terminal ${position} activation timed out`,
  )
}

/** Move one of twelve live panes through Sessions without allocating presentation work. */
export async function verifyCapacitySessionsTerminalDetail(
  win: BrowserWindow,
  supervisor: PtySupervisor,
  sessionId: string,
): Promise<SessionsTerminalCapacityReport> {
  if (supervisor.list().length !== 12) {
    throw new Error('Sessions capacity detail requires twelve live terminals')
  }
  await focusSmokeWindow(win)
  return (await withTimeout(
    win.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 20000;
        const fail = (message) => reject(new Error(message));
        const engines = [...document.querySelectorAll('.terminal-engine-host')];
        if (engines.length !== 12) return fail('capacity Ghostty topology missing');
        const sessionId = ${JSON.stringify(sessionId)};
        const expected = document.querySelector(
          '.terminal-surface[data-terminal-session="' + CSS.escape(sessionId) + '"] .terminal-engine-host'
        );
        if (!(expected instanceof HTMLElement)) return fail('capacity Sessions terminal missing');
        const original = new Set(engines);
        const sameEngines = () => {
          const current = [...document.querySelectorAll('.terminal-engine-host')];
          return current.length === original.size && current.every((node) => original.has(node));
        };
        const sessions = document.querySelector('.sessions-destination');
        if (!(sessions instanceof HTMLButtonElement)) {
          return fail('Sessions destination unavailable');
        }
        sessions.click();
        let detailEngine;
        const overviewSnapshot = () => ({
          destinationActive: document.querySelector('.sessions-destination')
            ?.classList.contains('active') ?? false,
          overview: Boolean(document.querySelector('.sessions-overview')),
          cards: document.querySelectorAll('.session-card').length,
          interact: [...document.querySelectorAll('.session-card button')]
            .filter((button) => button.textContent?.trim() === 'Interact').length,
          notices: [...document.querySelectorAll('.sessions-notice')]
            .map((notice) => notice.textContent?.trim() || '')
        });
        const waitForOverview = () => {
          const cards = [...document.querySelectorAll('.session-card')];
          const interact = [...document.querySelectorAll('.session-card button')]
            .filter((button) => button.textContent?.trim() === 'Interact');
          const target = interact.find((button) =>
            button.closest('.session-card')?.dataset.hvirSmokeSession === sessionId);
          if (cards.length >= 12 && interact.length === 12 && target instanceof HTMLButtonElement) {
            target.click();
            return waitForDetail();
          }
          if (Date.now() > deadline) {
            return fail('twelve Sessions rows did not settle: ' + JSON.stringify(overviewSnapshot()));
          }
          setTimeout(waitForOverview, 25);
        };
        const waitForDetail = () => {
          const container = document.querySelector('.sessions-detail-terminal-container');
          const current = container?.querySelector('.terminal-engine-host');
          const delivery = container?.__hvirTerminalDelivery;
          const stats = current?.__hvirTerminalPerformance;
          const presented = [...document.querySelectorAll('.terminal-engine-host')]
            .filter((engine) => engine.parentElement?.__hvirTerminalDelivery?.presentation === 'visible');
          if (
            current instanceof HTMLElement &&
            current === expected &&
            sameEngines() &&
            delivery?.presentation === 'visible' &&
            stats?.paused === false &&
            presented.length === 1 &&
            presented[0] === current
          ) {
            detailEngine = current;
            const back = [...document.querySelectorAll('.sessions-detail-actions button')]
              .find((button) => button.textContent?.trim() === 'Close');
            if (!(back instanceof HTMLButtonElement)) return fail('Sessions back control missing');
            back.click();
            return waitForRelease();
          }
          if (Date.now() > deadline) return fail('Sessions detail surface did not settle');
          setTimeout(waitForDetail, 25);
        };
        const waitForRelease = () => {
          const parent = detailEngine?.parentElement;
          const stats = detailEngine?.__hvirTerminalPerformance;
          const delivery = parent?.__hvirTerminalDelivery;
          if (
            !document.querySelector('.sessions-terminal-detail') &&
            detailEngine instanceof HTMLElement &&
            sameEngines() &&
            parent?.classList.contains('terminal-container') &&
            !parent.classList.contains('sessions-detail-terminal-container') &&
            delivery?.presentation === 'hidden' &&
            stats?.paused === true &&
            stats?.pendingFrame === false
          ) {
            const renderFrames = stats.renderFrames;
            return setTimeout(() => finishHidden(renderFrames), 300);
          }
          if (Date.now() > deadline) return fail('Sessions detail surface did not restore');
          setTimeout(waitForRelease, 25);
        };
        const finishHidden = (renderFrames) => {
          const parent = detailEngine?.parentElement;
          const stats = detailEngine?.__hvirTerminalPerformance;
          const delivery = parent?.__hvirTerminalDelivery;
          if (
            !sameEngines() ||
            stats?.paused !== true ||
            stats?.pendingFrame !== false ||
            delivery?.presentation !== 'hidden' ||
            stats.renderFrames !== renderFrames
          ) return fail('released Sessions surface retained recurring presentation work');
          const project = document.querySelector('.project-tab-main');
          if (!(project instanceof HTMLButtonElement)) return fail('project navigation missing');
          project.click();
          return waitForWorkspace(renderFrames);
        };
        const waitForWorkspace = (hiddenFrames) => {
          const stats = detailEngine?.__hvirTerminalPerformance;
          const parent = detailEngine?.parentElement;
          if (
            !document.querySelector('.sessions-overview') &&
            sameEngines() &&
            parent?.__hvirTerminalDelivery?.presentation === 'visible' &&
            stats?.paused === false
          ) {
            return resolve({
              liveTerminals: 12,
              ghosttyInstances: original.size,
              sessionsPresented: 1,
              hiddenRenderFrameDelta: 0
            });
          }
          if (Date.now() > deadline) return fail('workspace surface did not return');
          setTimeout(() => waitForWorkspace(hiddenFrames), 25);
        };
        waitForOverview();
      })
    `),
    'Sessions terminal capacity detail timed out',
    25_000,
  )) as SessionsTerminalCapacityReport
}

export async function readTerminalPresentation(
  win: BrowserWindow,
): Promise<readonly TerminalPresentationSample[]> {
  return (await win.webContents.executeJavaScript(`
    (() => [...document.querySelectorAll('.terminal-surface')].map((surface) => {
      const engine = surface.querySelector('.terminal-engine-host');
      const stats = engine?.__hvirTerminalPerformance;
      const delivery = surface.querySelector('.terminal-container')
        ?.__hvirTerminalDelivery;
      if (!stats) throw new Error('terminal presentation telemetry missing');
      if (!delivery) throw new Error('terminal delivery telemetry missing');
      return {
        sessionId: surface.getAttribute('data-terminal-session') || '',
        visible: getComputedStyle(surface).visibility === 'visible',
        ...stats,
        delivery,
        semanticRegions: Number(
          surface.querySelector('.terminal-container')
            ?.dataset.terminalSemanticRegions ?? -1
        ),
        semanticRegionLimit: Number(
          surface.querySelector('.terminal-container')
            ?.dataset.terminalSemanticRegionLimit ?? -1
        )
      };
    }))()
  `)) as readonly TerminalPresentationSample[]
}

export async function verifyHiddenPresentationSettles(win: BrowserWindow): Promise<void> {
  await delay(1_500)
  const before = await readTerminalPresentation(win)
  assertPresentationTopology(before)
  await delay(1_200)
  const after = await readTerminalPresentation(win)
  assertPresentationTopology(after)
  const previousById = new Map(before.map((sample) => [sample.sessionId, sample]))
  for (const sample of after.filter((candidate) => !candidate.visible)) {
    const previous = previousById.get(sample.sessionId)
    if (!previous || sample.renderFrames !== previous.renderFrames) {
      throw new Error(`hidden terminal ${sample.sessionId} presented a frame while idle`)
    }
  }
}

/** Prove one appearance change updates twelve retained palettes without hidden paint. */
export async function verifyCapacityPaletteUpdate(
  win: BrowserWindow,
): Promise<TerminalPaletteCapacityReport> {
  return (await withTimeout(
    win.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 8000;
        const surfaces = [...document.querySelectorAll('.terminal-surface')];
        const toggle = document.querySelector('.theme-toggle');
        const initialTheme = document.documentElement.dataset.theme;
        const alternateTheme = initialTheme === 'light' ? 'dark' : 'light';
        if (
          surfaces.length !== 12 ||
          !(toggle instanceof HTMLButtonElement) ||
          (initialTheme !== 'dark' && initialTheme !== 'light')
        ) return reject(new Error('capacity palette fixtures missing'));
        const samples = surfaces.map((surface) => {
          const engine = surface.querySelector('.terminal-engine-host');
          const canvas = engine?.querySelector('canvas');
          const stats = engine?.__hvirTerminalPerformance;
          if (
            !(engine instanceof HTMLElement) ||
            !(canvas instanceof HTMLCanvasElement) ||
            !stats?.palette
          ) throw new Error('capacity palette telemetry missing');
          return {
            surface,
            engine,
            canvas,
            background: stats.palette.background,
            renderFrames: stats.renderFrames,
            fullRenderFrames: stats.fullRenderFrames,
            hidden: getComputedStyle(surface).visibility !== 'visible'
          };
        });
        const started = performance.now();
        toggle.click();
        const synchronousMs = performance.now() - started;
        let eventLoopDelayMs;
        setTimeout(() => {
          eventLoopDelayMs = performance.now() - started;
        }, 0);
        const restored = (sample) => {
          const stats = sample.engine.__hvirTerminalPerformance;
          return stats?.palette?.background === sample.background &&
            (sample.hidden
              ? stats.paused && stats.renderFrames === sample.renderFrames
              : !stats.paused && stats.fullRenderFrames > sample.fullRenderFrames) &&
            sample.engine.querySelector('canvas') === sample.canvas;
        };
        const changed = (sample) => {
          const stats = sample.engine.__hvirTerminalPerformance;
          return stats?.palette?.background !== sample.background &&
            sample.engine.querySelector('canvas') === sample.canvas &&
            (sample.hidden
              ? stats.paused && stats.renderFrames === sample.renderFrames
              : !stats.paused && stats.fullRenderFrames > sample.fullRenderFrames);
        };
        const waitForChanged = () => {
          if (
            eventLoopDelayMs !== undefined &&
            document.documentElement.dataset.theme === alternateTheme &&
            samples.every(changed)
          ) {
            if (synchronousMs > 100 || eventLoopDelayMs > 250) {
              return reject(new Error(
                'capacity palette update blocked the renderer: ' +
                JSON.stringify({ synchronousMs, eventLoopDelayMs })
              ));
            }
            toggle.click();
            return waitForRestored();
          }
          if (Date.now() > deadline) {
            return reject(new Error('capacity palettes did not update across retained panes'));
          }
          setTimeout(waitForChanged, 20);
        };
        const waitForRestored = () => {
          if (
            document.documentElement.dataset.theme === initialTheme &&
            samples.every(restored)
          ) {
            const hiddenPanes = samples.filter((sample) => sample.hidden).length;
            const visibleFrames = samples
              .filter((sample) => !sample.hidden)
              .reduce((total, sample) => {
                const stats = sample.engine.__hvirTerminalPerformance;
                return total + stats.renderFrames - sample.renderFrames;
              }, 0);
            return resolve({
              synchronousMs,
              eventLoopDelayMs,
              paneCount: samples.length,
              hiddenPanes,
              visibleFrames
            });
          }
          if (Date.now() > deadline) {
            return reject(new Error('capacity palettes did not restore'));
          }
          setTimeout(waitForRestored, 20);
        };
        waitForChanged();
      })
    `),
    'capacity palette update timed out',
    10_000,
  )) as TerminalPaletteCapacityReport
}

/** Prove saved cursor and shaping changes stay bounded across twelve retained panes. */

/** Prove bounded search after saturating the accepted retained-byte cap with twelve panes. */
export async function verifyCapacityTerminalSearch(
  win: BrowserWindow,
  supervisor: PtySupervisor,
  unicodeWrapped = false,
): Promise<TerminalSearchCapacityReport> {
  const emittedRows = CAPACITY_RETAINED_HISTORY_ROWS
  if (supervisor.list().length !== 12) {
    throw new Error('capacity terminal search requires twelve live terminals')
  }
  const sessionId = (await win.webContents.executeJavaScript(`
    document.querySelector('.terminal-surface.active')?.dataset.terminalSession || ''
  `)) as string
  const terminal = supervisor.list().find((candidate) => candidate.id === sessionId)
  if (!terminal) throw new Error('capacity terminal search has no selected PTY')
  if (unicodeWrapped && terminal.id !== supervisor.list()[0]?.id) {
    throw new Error('capacity reflow history must target the first load terminal')
  }
  supervisor.write(
    terminal.id,
    terminal.ownerId,
    capacityRetainedHistoryProducer(unicodeWrapped),
  )
  let report: TerminalSearchCapacityReport
  try {
    report = (await withTimeout(
      win.webContents.executeJavaScript(`
        new Promise((resolve, reject) => {
          const deadline = Date.now() + 60000;
          const surface = document.querySelector(
            '.terminal-surface.active[data-terminal-session=${JSON.stringify(sessionId)}]'
          );
          const engine = surface?.querySelector('.terminal-engine-host');
          const stats = engine?.__hvirTerminalPerformance;
          if (!(surface instanceof HTMLElement) || !(engine instanceof HTMLElement) || !stats) {
            return reject(new Error('capacity search fixtures missing'));
          }
          if (stats.retainedByteLimit !== 10000000) {
            return reject(new Error(
              'capacity retained-byte limit changed: ' + stats.retainedByteLimit
            ));
          }
          const waitForCap = () => {
            const title = document.querySelector(
              '.terminal-list-main[data-terminal-session=${JSON.stringify(sessionId)}] ' +
              '.terminal-list-title'
            )?.textContent?.trim();
            const current = engine.__hvirTerminalPerformance;
            const delivery = surface.querySelector('.terminal-container')
              ?.__hvirTerminalDelivery;
            if (
              title === 'Capacity retained ready' &&
              current.retainedRows > 0 &&
              current.retainedRows < ${emittedRows} &&
              delivery && !delivery.pending &&
              delivery.receivedBytes === delivery.deliveredBytes
            ) return openSearch();
            if (Date.now() > deadline) {
              return reject(new Error(
                'capacity retained-byte cap did not settle: ' +
                JSON.stringify({ title, current, delivery })
              ));
            }
            setTimeout(waitForCap, 20);
          };
          const openSearch = () => {
            const primary = /Mac/.test(navigator.platform)
              ? { metaKey: true }
              : { ctrlKey: true };
            const shortcut = new KeyboardEvent('keydown', {
              key: 'f',
              code: 'KeyF',
              shiftKey: true,
              ...primary,
              bubbles: true,
              cancelable: true
            });
            const started = performance.now();
            engine.dispatchEvent(shortcut);
            waitForSearch(started);
          };
          const waitForSearch = (started) => {
            const search = surface.querySelector('.terminal-search');
            const input = search?.querySelector('[aria-label="Find in terminal"]');
            if (input instanceof HTMLInputElement) {
              const setter = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                'value'
              )?.set;
              setter?.call(input, 'capacity-retained-fill-119999');
              input.dispatchEvent(new Event('input', { bubbles: true }));
              const waitForResult = () => {
                const status = search.querySelector('.terminal-search-status')
                  ?.textContent?.trim();
                const current = engine.__hvirTerminalPerformance;
                const delivery = surface.querySelector('.terminal-container')
                  ?.__hvirTerminalDelivery;
                if (status === '1 of 1' && delivery && !delivery.pending) {
                  if (
                    current.retainedRows <= 0 ||
                    current.retainedRows >= ${emittedRows} ||
                    delivery.receivedBytes !== delivery.deliveredBytes ||
                    document.querySelectorAll('.terminal-search').length !== 1 ||
                    document.querySelectorAll('.terminal-surface').length !== 12
                  ) {
                    return reject(new Error(
                      'capacity search lost bounded ownership: ' + JSON.stringify({
                        retainedRows: current.retainedRows,
                        delivery
                      })
                    ));
                  }
                  search.querySelector(
                    'button[aria-label="Close terminal search"]'
                  )?.click();
                  return resolve({
                    durationMs: performance.now() - started,
                    retainedRows: current.retainedRows
                  });
                }
                if (Date.now() > deadline) {
                  return reject(new Error(
                    'capacity search did not settle at retained cap: ' +
                    JSON.stringify({ status, current, delivery })
                  ));
                }
                setTimeout(waitForResult, 20);
              };
              return waitForResult();
            }
            if (Date.now() > deadline) {
              return reject(new Error('capacity terminal search did not open'));
            }
            setTimeout(() => waitForSearch(started), 20);
          };
          waitForCap();
        })
      `),
      'capacity terminal search timed out',
      65_000,
    )) as TerminalSearchCapacityReport
  } finally {
    supervisor.write(terminal.id, terminal.ownerId, '\n')
  }
  if (!unicodeWrapped) {
    const highMatch = await verifyHighMatchTerminalSearch(win, supervisor, terminal.id)
    console.log(`[smoke:capacity:high-match-search] ${highMatch}`)
  }
  const streaming = await verifyStreamingTerminalSearch(win, supervisor, terminal.id)
  console.log(`[smoke:capacity:streaming-search] ${streaming}`)
  return report
}

export function verifyTerminalActivity(
  before: readonly TerminalPresentationSample[],
  after: readonly TerminalPresentationSample[],
  activeFixtureIds: readonly string[],
): TerminalActivityReport {
  assertPresentationTopology(after)
  const beforeById = new Map(before.map((sample) => [sample.sessionId, sample]))
  let hiddenParsedWrites = 0
  let hiddenPresentationFrames = 0
  let visiblePresentationFrames = 0
  let nativeDataEvents = 0
  let deliveryCallbacks = 0
  let terminalWrites = 0
  let peakBufferedBytes = 0
  let synchronizedPanes = 0

  for (const current of after) {
    const previous = beforeById.get(current.sessionId)
    if (!previous)
      throw new Error(`terminal ${current.sessionId} lacked an activity baseline`)
    const parsedDelta = current.parsedWrites - previous.parsedWrites
    const frameDelta = current.renderFrames - previous.renderFrames
    const eventDelta =
      current.delivery.nativeDataEvents - previous.delivery.nativeDataEvents
    const deliveryDelta =
      current.delivery.deliveryCallbacks - previous.delivery.deliveryCallbacks
    nativeDataEvents += eventDelta
    deliveryCallbacks += deliveryDelta
    terminalWrites += parsedDelta
    peakBufferedBytes = Math.max(peakBufferedBytes, current.delivery.peakBufferedBytes)
    if (current.synchronizedOutput) synchronizedPanes += 1
    if (current.synchronizedOutputRecoveries !== previous.synchronizedOutputRecoveries) {
      throw new Error(
        `terminal ${current.sessionId} unexpectedly recovered synchronized output`,
      )
    }
    if (
      current.semanticRegionLimit <= 0 ||
      current.semanticRegions < 0 ||
      current.semanticRegions > current.semanticRegionLimit
    ) {
      throw new Error(
        `terminal ${current.sessionId} exceeded its semantic-region cap: ` +
          `${current.semanticRegions}/${current.semanticRegionLimit}`,
      )
    }
    if (current.semanticRegions !== current.semanticRegionLimit) {
      throw new Error(
        `terminal ${current.sessionId} did not exercise its semantic-region cap: ` +
          `${current.semanticRegions}/${current.semanticRegionLimit}`,
      )
    }
    if (
      current.delivery.bufferedBytes > 64 * 1024 ||
      current.delivery.peakBufferedBytes > 64 * 1024
    ) {
      throw new Error(`terminal ${current.sessionId} exceeded its delivery byte cap`)
    }
    if (current.visible) {
      visiblePresentationFrames += frameDelta
      continue
    }
    hiddenParsedWrites += parsedDelta
    hiddenPresentationFrames += frameDelta
    if (frameDelta !== 0 || current.pendingFrame || !current.paused) {
      throw new Error(
        `hidden terminal ${current.sessionId} presented work: frames=${frameDelta} ` +
          `pending=${current.pendingFrame} paused=${current.paused}`,
      )
    }
    if (activeFixtureIds.includes(current.sessionId) && parsedDelta <= 0) {
      throw new Error(`hidden output fixture ${current.sessionId} did not parse PTY data`)
    }
  }
  if (visiblePresentationFrames <= 0) {
    throw new Error('visible output fixture did not present any frames')
  }
  if (deliveryCallbacks >= nativeDataEvents) {
    throw new Error(
      `terminal output was not coalesced: events=${nativeDataEvents} deliveries=${deliveryCallbacks}`,
    )
  }
  if (synchronizedPanes !== 9) {
    throw new Error(
      `capacity synchronized-output topology was ${synchronizedPanes}/9 panes`,
    )
  }
  return {
    hiddenPanes: after.filter((sample) => !sample.visible).length,
    hiddenParsedWrites,
    hiddenPresentationFrames,
    visiblePresentationFrames,
    nativeDataEvents,
    deliveryCallbacks,
    terminalWrites,
    peakBufferedBytes,
    synchronizedPanes,
  }
}

function assertPresentationTopology(
  samples: readonly TerminalPresentationSample[],
): void {
  const visible = samples.filter((sample) => sample.visible)
  const hidden = samples.filter((sample) => !sample.visible)
  if (samples.length !== 12 || visible.length !== 1 || hidden.length !== 11) {
    throw new Error(
      `capacity presentation topology was ${samples.length}/${visible.length}/${hidden.length}`,
    )
  }
  if (visible[0]!.paused)
    throw new Error('visible capacity terminal presentation was paused')
  for (const sample of hidden) {
    if (!sample.paused || sample.pendingFrame) {
      throw new Error(
        `hidden terminal ${sample.sessionId} did not settle: ` +
          `paused=${sample.paused} pending=${sample.pendingFrame}`,
      )
    }
  }
}

function delay(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs))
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

export {
  delay as pauseCapacityTerminalReadiness,
  withTimeout as withCapacityTerminalReadinessTimeout,
}
