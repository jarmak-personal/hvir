import type { BrowserWindow } from 'electron'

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

export const CAPACITY_RETAINED_HISTORY_ROWS = 120_000

/** Shared deterministic retained-cap producer for the real PTY. */
export function capacityRetainedHistoryProducer(unicodeWrapped: boolean): string {
  return (
    `awk 'BEGIN { for (i=0; i<${CAPACITY_RETAINED_HISTORY_ROWS}; i++) ` +
    `printf "capacity-retained-fill-%06d-` +
    `${unicodeWrapped ? '界é🙂'.repeat(40) : 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqr'}\\r\\n", i }'; ` +
    `printf '\\033]0;Capacity retained ready\\007'; ` +
    `IFS= read -r hvir_capacity_search\n`
  )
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
