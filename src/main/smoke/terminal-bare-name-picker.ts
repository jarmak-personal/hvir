import { randomBytes } from 'node:crypto'
import type { BrowserWindow } from 'electron'

import { joinHostPath, type HostPath } from '../../shared'
import type { ProjectHost } from '../project-host'
import type { PtySupervisor } from '../pty/pty-supervisor'
import { ensureExplicitBareShellLaunch } from './terminal-explicit-launch'
import { terminalLinkGesture } from './terminal-link-gesture'

/** Real terminal bare-name click -> FilenameSearchCoordinator -> picker -> viewer tab. */
export async function verifyTerminalBareNamePicker(
  win: BrowserWindow,
  host: ProjectHost,
  supervisor: PtySupervisor,
  workspaceRoot: HostPath,
): Promise<string> {
  win.setContentSize(800, 800)
  await ensureExplicitBareShellLaunch(win, supervisor)
  const terminal = supervisor.list().find((entry) => entry.ownerId === win.webContents.id)
  if (!terminal) throw new Error('Bare-name smoke source terminal missing')

  const folder = `hvir-bare-name-${randomBytes(6).toString('hex')}`
  const fixtureRoot = joinHostPath(workspaceRoot, folder)
  const uniqueDir = joinHostPath(fixtureRoot, 'unique')
  const olderDir = joinHostPath(fixtureRoot, 'older')
  const newerDir = joinHostPath(fixtureRoot, 'newer')
  const uniqueFile = joinHostPath(uniqueDir, 'hvir-unique-bare.md')
  const olderFile = joinHostPath(olderDir, 'hvir-multi-bare.md')
  const newerFile = joinHostPath(newerDir, 'hvir-multi-bare.md')

  await host.exec('mkdir', ['-p', '--', uniqueDir.path, olderDir.path, newerDir.path])
  try {
    await host.writeFile(uniqueFile, '# Unique bare file\n')
    await host.writeFile(olderFile, '# Older bare file\n')
    await host.writeFile(newerFile, '# Newer bare file\n')
    await host.exec('touch', ['-t', '202001010000', '--', olderFile.path])
    await host.exec('touch', ['-t', '202501010000', '--', newerFile.path])

    // Print a bare filename at row 0 and wait for the PTY to emit it.
    await writeAndWaitForOutput(
      supervisor,
      terminal,
      `printf '\\033[2J\\033[H%s\\n' 'hvir-unique-bare.md'\r`,
      'hvir-unique-bare.md',
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 250))
    const beforeClick = (await win.webContents.executeJavaScript(`({
      picker: Boolean(document.querySelector('[data-terminal-bare-name-picker]')),
      activeTitle: document.querySelector('.viewer-tab.active .tab-main')?.getAttribute('title') || ''
    })`)) as { readonly picker: boolean; readonly activeTitle: string }
    if (beforeClick.picker || beforeClick.activeTitle === uniqueFile.path) {
      throw new Error('Printing a bare filename triggered activation before click')
    }

    // Click once (allowing time for workspace search without cancelling it mid-flight).
    await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 15000;
      let lastClick = 0;
      const poll = () => {
        if (Date.now() > deadline) return reject(new Error('Unique bare-name activation timed out'));
        const activeTitle = document.querySelector('.viewer-tab.active .tab-main')?.getAttribute('title');
        if (activeTitle === ${JSON.stringify(uniqueFile.path)}) return resolve();
        const now = Date.now();
        if (now - lastClick >= 2500) {
          lastClick = now;
          ${terminalLinkGesture}
        }
        setTimeout(poll, 50);
      };
      poll();
    })`)

    // Print a colliding bare filename and verify the mtime-sorted picker opens.
    await writeAndWaitForOutput(
      supervisor,
      terminal,
      `printf '\\033[2J\\033[H%s\\n' 'hvir-multi-bare.md'\r`,
      'hvir-multi-bare.md',
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 150))
    const newerRelative = `${folder}/newer/hvir-multi-bare.md`
    const olderRelative = `${folder}/older/hvir-multi-bare.md`
    await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 15000;
      let lastClick = 0;
      let clickedRow = false;
      const poll = () => {
        if (Date.now() > deadline) {
          return reject(new Error('Multi-match bare-name picker timed out'));
        }
        const picker = document.querySelector('[data-terminal-bare-name-picker]');
        if (!clickedRow) {
          if (picker) {
            if (picker.querySelector('[data-terminal-bare-name-incomplete]')) {
              return reject(new Error('Unexpected incomplete-search notice in picker'));
            }
            const rows = [...picker.querySelectorAll('[data-terminal-bare-name-match]')];
            const labels = rows.map((row) => row.getAttribute('data-terminal-bare-name-match'));
            if (
              labels.length !== 2 ||
              labels[0] !== ${JSON.stringify(newerRelative)} ||
              labels[1] !== ${JSON.stringify(olderRelative)}
            ) {
              return reject(new Error('Picker rows not sorted by mtime descending: ' + JSON.stringify(labels)));
            }
            clickedRow = true;
            rows[1].click();
          } else {
            const now = Date.now();
            if (now - lastClick >= 2500) {
              lastClick = now;
              ${terminalLinkGesture}
            }
          }
          return setTimeout(poll, 50);
        }
        const activeTitle = document.querySelector('.viewer-tab.active .tab-main')?.getAttribute('title');
        const heading = document.querySelector('.markdown-body h1')?.textContent?.trim();
        if (!picker && activeTitle === ${JSON.stringify(olderFile.path)} && heading === 'Older bare file') {
          return resolve();
        }
        setTimeout(poll, 50);
      };
      poll();
    })`)

    console.log(
      '[smoke] bare filename terminal activation OK (no read on print · unique auto-open · mtime-sorted picker selection)',
    )
    return 'bare filename unique + mtime picker'
  } finally {
    await host.exec('rm', ['-rf', '--', fixtureRoot.path])
  }
}

async function writeAndWaitForOutput(
  supervisor: PtySupervisor,
  terminal: ReturnType<PtySupervisor['list']>[number],
  command: string,
  expectedOutput: string,
): Promise<void> {
  let buffer = ''
  let settled = false
  let resolveWait!: () => void
  let rejectWait!: (error: Error) => void
  const done = new Promise<void>((resolve, reject) => {
    resolveWait = resolve
    rejectWait = reject
  })
  const timer = setTimeout(() => {
    if (settled) return
    settled = true
    rejectWait(new Error(`Timed out waiting for terminal output ${expectedOutput}`))
  }, 10_000)
  const detach = supervisor.attach(terminal.id, terminal.ownerId, {
    onData: (data) => {
      if (settled) return
      buffer = (buffer + data).slice(-4_096)
      if (buffer.includes(expectedOutput)) {
        settled = true
        clearTimeout(timer)
        resolveWait()
      }
    },
    onExit: (exit) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectWait(new Error(`Terminal exited early (${exit.exitCode})`))
    },
  })
  try {
    supervisor.write(terminal.id, terminal.ownerId, command)
    await done
  } finally {
    clearTimeout(timer)
    void detach()
  }
}
