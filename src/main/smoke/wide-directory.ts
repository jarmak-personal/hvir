import type { BrowserWindow } from 'electron'

import { dirnameHostPath, joinHostPath, type HostPath } from '../../shared'
import { UI_RESPONSIVENESS_BUDGET } from '../../shared/ui-responsiveness-budget'
import type { ProjectHost } from '../project-host'
import { FIND_VIRTUAL_TREE_ROW_SCRIPT } from './tree-smoke'

const WIDE_DIR_A_NAME = '.hvir-smoke-wide-a'
const WIDE_DIR_B_NAME = '.hvir-smoke-wide-b'
const WIDE_DIR_A_COUNT = 10_000
const WIDE_DIR_B_COUNT = 2_000
const MAX_MOUNTED_ROWS = 120
const MAX_MOUNTED_ELEMENTS = 1_500

interface WideDirectoryEvidence {
  readonly maxRows: number
  readonly maxElements: number
  readonly afterCollapseRows: number
  readonly gaps: readonly number[]
  readonly inputs: readonly number[]
}

/**
 * Focused Electron evidence with 10,000 + 2,000 real files through the production
 * ProjectHost -> fs:readdir -> FileTree -> DirectoryTree path. Measures frame gaps
 * and input latency through listing application, scrolling, keyboard navigation,
 * multi-directory expansion, and collapse cleanup, and enforces the shared
 * `UI_RESPONSIVENESS_BUDGET` on both frame-gap and input-latency distributions.
 */
export async function verifyWideDirectoryResponsiveness(
  win: BrowserWindow,
  host: ProjectHost,
  root: HostPath,
): Promise<string> {
  const stagingRoot = joinHostPath(
    dirnameHostPath(root),
    `.hvir-smoke-wide-stage-${process.pid}-${Date.now()}`,
  )
  const stagedA = joinHostPath(stagingRoot, WIDE_DIR_A_NAME)
  const stagedB = joinHostPath(stagingRoot, WIDE_DIR_B_NAME)
  const targetA = joinHostPath(root, WIDE_DIR_A_NAME)
  const targetB = joinHostPath(root, WIDE_DIR_B_NAME)
  const excludeFile = joinHostPath(root, '.git', 'info', 'exclude')
  let previousExclude: string | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const sent: number[] = []

  try {
    await host.createDirectoryExclusive(stagingRoot, { mode: 0o755 })
    await populateStagedDirectories(host, stagedA.path, stagedB.path)

    try {
      previousExclude = await host.readTextFile(excludeFile)
      const suffix = `${previousExclude.endsWith('\n') || previousExclude.length === 0 ? '' : '\n'}${WIDE_DIR_A_NAME}/\n${WIDE_DIR_B_NAME}/\n`
      await host.writeFile(excludeFile, previousExclude + suffix)
    } catch {
      previousExclude = undefined
    }

    if (!host.fileTransfer) {
      throw new Error(
        'ProjectHost does not expose fileTransfer for wide directory fixture',
      )
    }
    await host.fileTransfer.renameNoReplace(stagedA, targetA)
    await host.fileTransfer.renameNoReplace(stagedB, targetB)

    await win.webContents.executeJavaScript(`(() => {
      const state = { gaps: [], inputs: [], last: performance.now(), frame: 0 };
      const frame = (now) => {
        state.gaps.push(now - state.last);
        state.last = now;
        state.frame = requestAnimationFrame(frame);
      };
      state.frame = requestAnimationFrame(frame);
      state.key = (event) => {
        if (event.key === 'F6') {
          event.preventDefault();
          state.inputs.push(Date.now());
        }
      };
      document.addEventListener('keydown', state.key, true);
      window.__wideDirectoryEvidence = state;
    })()`)

    timer = setInterval(() => {
      if (win.isDestroyed()) return
      sent.push(Date.now())
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F6' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F6' })
    }, 40)

    const result = (await win.webContents.executeJavaScript(`(async () => {
      ${FIND_VIRTUAL_TREE_ROW_SCRIPT}
      const waitFor = async (test, name) => {
        const deadline = Date.now() + 25000;
        while (Date.now() < deadline) {
          const value = await test();
          if (value) return value;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error('wide directory timeout: ' + name);
      };
      const waitFrames = async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      };

      let maxRows = 0;
      let maxElements = 0;
      const sampleDom = () => {
        const tree = document.querySelector('.files-panel .directory-tree');
        const rows = tree ? tree.querySelectorAll('.tree-row').length : 0;
        const elements = tree ? tree.querySelectorAll('*').length : 0;
        if (rows > maxRows) maxRows = rows;
        if (elements > maxElements) maxElements = elements;
        return { rows, elements };
      };

      const scroller = document.querySelector('.files-panel .tree-scroll');
      if (!scroller) throw new Error('Files tree scroll container missing');
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll'));
      await waitFrames();

      const wideA = await waitFor(
        () => findVirtualTreeRow(
          '.files-panel .directory-row',
          (node) => node.dataset.filePath === ${JSON.stringify(targetA.path)},
        ),
        'wide directory A missing',
      );
      wideA.click();

      // Wait for sorted wide listing (10,000 entries) to apply.
      await waitFor(
        () => document.querySelector(
          '.files-panel [data-file-path=' + ${JSON.stringify(JSON.stringify(joinHostPath(targetA, 'file-0.ts').path))} + ']'
        ),
        'file-0.ts did not appear after opening 10,000-entry directory',
      );
      sampleDom();

      const visibleOrder = [...document.querySelectorAll('.files-panel .file-row')]
        .filter((node) => node.dataset.filePath?.startsWith(${JSON.stringify(`${targetA.path}/`)}))
        .slice(0, 12)
        .map((node) => node.dataset.filePath?.split('/').at(-1));
      if (
        visibleOrder[0] !== 'file-0.ts' ||
        visibleOrder[1] !== 'file-1.ts' ||
        visibleOrder[10] !== 'file-10.ts'
      ) {
        throw new Error('wide directory natural order broken: ' + JSON.stringify(visibleOrder));
      }

      // Scroll to middle (~5,000th entry) and sample bounded DOM.
      scroller.scrollTop = 5_000 * 25;
      scroller.dispatchEvent(new Event('scroll'));
      await waitFrames();
      await waitFor(
        () => document.querySelector(
          '.files-panel [data-file-path=' + ${JSON.stringify(JSON.stringify(joinHostPath(targetA, 'file-5000.ts').path))} + ']'
        ),
        'file-5000.ts did not mount when scrolled to middle',
      );
      sampleDom();

      // Keyboard navigation: End jumps past all 10,000 entries to the last tree row.
      const midRow = document.querySelector(
        '.files-panel [data-file-path=' + ${JSON.stringify(JSON.stringify(joinHostPath(targetA, 'file-5000.ts').path))} + ']'
      );
      midRow.focus();
      midRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
      await waitFor(
        () => document.activeElement instanceof HTMLElement &&
          document.activeElement.classList.contains('tree-row') &&
          document.activeElement !== midRow,
        'End key did not move focus to the tail of the tree',
      );
      sampleDom();

      // Locate and open file-9999.ts at the end of the 10,000-entry directory.
      const tailFile = await waitFor(
        () => findVirtualTreeRow(
          '.files-panel .file-row',
          (node) => node.dataset.filePath === ${JSON.stringify(joinHostPath(targetA, 'file-9999.ts').path)},
        ),
        'file-9999.ts did not mount near end of wide directory',
      );
      sampleDom();
      tailFile.click();
      await waitFor(
        () => document.querySelector('.viewer-tab.active .tab-main')?.getAttribute('title') ===
          ${JSON.stringify(joinHostPath(targetA, 'file-9999.ts').path)},
        'file-9999.ts did not open in viewer',
      );
      document.querySelector('.viewer-tab.active .tab-close')?.click();

      // ArrowLeft from file-9999.ts jumps back 10,000 rows to off-screen parent wideA.
      const tailFileForKey = await waitFor(
        () => findVirtualTreeRow(
          '.files-panel .file-row',
          (node) => node.dataset.filePath === ${JSON.stringify(joinHostPath(targetA, 'file-9999.ts').path)},
        ),
        'file-9999.ts missing before ArrowLeft',
      );
      tailFileForKey.focus();
      tailFileForKey.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      await waitFor(
        () => {
          const row = document.querySelector(
            '.files-panel [data-file-path=' + ${JSON.stringify(JSON.stringify(targetA.path))} + ']'
          );
          return row && document.activeElement === row ? row : undefined;
        },
        'ArrowLeft from file-9999.ts did not return focus to parent directory',
      );
      sampleDom();

      // Open a second wide directory simultaneously (10,000 + 2,000 = 12,000 entries).
      const wideB = await waitFor(
        () => findVirtualTreeRow(
          '.files-panel .directory-row',
          (node) => node.dataset.filePath === ${JSON.stringify(targetB.path)},
        ),
        'wide directory B missing',
      );
      wideB.click();
      await waitFor(
        () => document.querySelector(
          '.files-panel [data-file-path=' + ${JSON.stringify(JSON.stringify(joinHostPath(targetB, 'extra-0.ts').path))} + ']'
        ),
        'extra-0.ts did not mount with both wide directories expanded',
      );
      sampleDom();

      // Collapse both directories and verify mounted rows release cleanly.
      wideB.click();
      await waitFrames();
      const wideAToClose = await waitFor(
        () => findVirtualTreeRow(
          '.files-panel .directory-row',
          (node) => node.dataset.filePath === ${JSON.stringify(targetA.path)},
        ),
        'wide directory A missing before collapse',
      );
      wideAToClose.click();
      await waitFrames();
      if (document.querySelector('.files-panel [data-file-path=' + ${JSON.stringify(JSON.stringify(joinHostPath(targetA, 'file-0.ts').path))} + ']')) {
        throw new Error('collapsed wide directory retained mounted child rows');
      }
      const afterCollapseRows = sampleDom().rows;
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll'));
      await waitFrames();

      return { maxRows, maxElements, afterCollapseRows };
    })()`)) as Pick<
      WideDirectoryEvidence,
      'maxRows' | 'maxElements' | 'afterCollapseRows'
    >

    clearInterval(timer)
    timer = undefined

    const timing = (await win.webContents.executeJavaScript(
      `new Promise((resolve) => requestAnimationFrame(() => {
        const state = window.__wideDirectoryEvidence;
        resolve({ gaps: state.gaps, inputs: state.inputs });
      }))`,
    )) as Pick<WideDirectoryEvidence, 'gaps' | 'inputs'>

    if (result.maxRows > MAX_MOUNTED_ROWS) {
      throw new Error(
        `Wide directory mounted too many rows: ${result.maxRows} > ${MAX_MOUNTED_ROWS}`,
      )
    }
    if (result.maxElements > MAX_MOUNTED_ELEMENTS) {
      throw new Error(
        `Wide directory mounted too many DOM elements: ${result.maxElements} > ${MAX_MOUNTED_ELEMENTS}`,
      )
    }
    if (
      timing.inputs.length < 3 ||
      timing.gaps.length < 5 ||
      timing.inputs.length !== sent.length
    ) {
      throw new Error(
        `Wide directory input/frame evidence incomplete: inputs=${timing.inputs.length} sent=${sent.length} gaps=${timing.gaps.length}`,
      )
    }

    const latencies = timing.inputs.map((received, index) =>
      Math.max(0, received - sent[index]!),
    )
    const rawP99GapMs = percentile99(timing.gaps)
    const rawMaxGapMs = Math.max(...timing.gaps)
    const rawP99LatencyMs = percentile99(latencies)
    const rawMaxLatencyMs = Math.max(...latencies)
    const budgetViolations: string[] = []
    if (rawP99GapMs >= UI_RESPONSIVENESS_BUDGET.responsivenessP99Ms) {
      budgetViolations.push(
        `frame-gap-p99=${Math.round(rawP99GapMs)}ms >= ${UI_RESPONSIVENESS_BUDGET.responsivenessP99Ms}ms`,
      )
    }
    if (rawMaxGapMs >= UI_RESPONSIVENESS_BUDGET.responsivenessMaxMs) {
      budgetViolations.push(
        `frame-gap-max=${Math.round(rawMaxGapMs)}ms >= ${UI_RESPONSIVENESS_BUDGET.responsivenessMaxMs}ms`,
      )
    }
    if (rawP99LatencyMs >= UI_RESPONSIVENESS_BUDGET.responsivenessP99Ms) {
      budgetViolations.push(
        `input-latency-p99=${Math.round(rawP99LatencyMs)}ms >= ${UI_RESPONSIVENESS_BUDGET.responsivenessP99Ms}ms`,
      )
    }
    if (rawMaxLatencyMs >= UI_RESPONSIVENESS_BUDGET.responsivenessMaxMs) {
      budgetViolations.push(
        `input-latency-max=${Math.round(rawMaxLatencyMs)}ms >= ${UI_RESPONSIVENESS_BUDGET.responsivenessMaxMs}ms`,
      )
    }
    if (budgetViolations.length > 0) {
      throw new Error(
        `Wide directory exceeded UI responsiveness budget: ${budgetViolations.join(', ')} (samples=${latencies.length}, frames=${timing.gaps.length})`,
      )
    }

    const summary = `10000+2000 entries · max-rows=${result.maxRows} · max-elements=${result.maxElements} · frame-gap-p99=${Math.round(rawP99GapMs)}ms · frame-gap-max=${Math.round(rawMaxGapMs)}ms · input-latency-p99=${Math.round(rawP99LatencyMs)}ms · input-latency-max=${Math.round(rawMaxLatencyMs)}ms · samples=${latencies.length}`
    console.log(`[smoke] wide directory OK (${summary})`)
    return summary
  } finally {
    if (timer) clearInterval(timer)
    await win.webContents
      .executeJavaScript(
        `(() => {
        const state = window.__wideDirectoryEvidence;
        if (state) {
          cancelAnimationFrame(state.frame);
          document.removeEventListener('keydown', state.key, true);
          delete window.__wideDirectoryEvidence;
        }
      })()`,
      )
      .catch(() => undefined)
    await host
      .exec('rm', ['-rf', '--', targetA.path, targetB.path, stagingRoot.path])
      .catch(() => undefined)
    if (previousExclude !== undefined) {
      await host.writeFile(excludeFile, previousExclude).catch(() => undefined)
    }
  }
}

async function populateStagedDirectories(
  host: ProjectHost,
  dirA: string,
  dirB: string,
): Promise<void> {
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const fill = (dir, prefix, count) => {
      fs.mkdirSync(dir, { recursive: true });
      for (let index = 0; index < count; index += 1) {
        fs.closeSync(fs.openSync(path.join(dir, prefix + '-' + index + '.ts'), 'w'));
      }
    };
    fill(process.argv[1], 'file', ${WIDE_DIR_A_COUNT});
    fill(process.argv[2], 'extra', ${WIDE_DIR_B_COUNT});
  `
  const result = await host.exec(process.execPath, ['-e', script, dirA, dirB], {
    env: { ELECTRON_RUN_AS_NODE: '1' },
  })
  if (result.code !== 0) {
    throw new Error(`Failed to stage wide directory fixtures: ${result.stderr}`)
  }
}

function percentile99(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.99) - 1)]!
}
