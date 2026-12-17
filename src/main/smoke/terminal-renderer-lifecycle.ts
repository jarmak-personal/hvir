import type { BrowserWindow } from 'electron'

import type { HostPath, ProjectState } from '../../shared'
import type { PtySupervisor } from '../pty/pty-supervisor'
import type { RendererResourceScopes } from '../renderer-resource-scopes'

/** Prove a live Ghostty surface remounts through the production workspace lifecycle. */
export async function verifyTerminalReconnectRemount(options: {
  readonly win: BrowserWindow
  readonly supervisor: PtySupervisor
  readonly resources: RendererResourceScopes
  readonly root: HostPath
  readonly connectedState: ProjectState
  readonly disconnectedState: ProjectState
  readonly emitProjectState: (state: ProjectState) => void
}): Promise<string> {
  const {
    win,
    supervisor,
    resources,
    root,
    connectedState,
    disconnectedState,
    emitProjectState,
  } = options
  const terminal = supervisor
    .list()
    .find((candidate) => candidate.ownerId === win.webContents.id)
  if (!terminal) throw new Error('terminal reconnect fixture was not supervised')

  let outputCallbackFired = false
  let retainedOutputBytes = 0
  const detachProbe = supervisor.attach(terminal.id, terminal.ownerId, {
    onData: (data) => {
      outputCallbackFired = true
      retainedOutputBytes = Math.min(
        4_096,
        retainedOutputBytes + Buffer.byteLength(data, 'utf8'),
      )
    },
  })
  try {
    supervisor.write(
      terminal.id,
      terminal.ownerId,
      "printf '\\033[41m\\033[2J\\033[H\\033[0m'; sleep 1\n",
    )
    await waitForTerminalBackground(win, 'red')
  } catch (error) {
    console.error(
      `[smoke] PTY probe: ${JSON.stringify({
        outputCallbackFired,
        retainedOutputBytes,
      })}`,
    )
    throw error
  } finally {
    void detachProbe()
  }

  await win.webContents.executeJavaScript(`
    window.__hvirSmokeTerminalCanvas = document.querySelector('.terminal-container canvas');
    window.__hvirSmokeTerminalHost = document.querySelector('.terminal-container');
    void 0;
  `)
  await resources.revokeWorkspace(root)
  emitProjectState(disconnectedState)
  await win.webContents.executeJavaScript(`
    new Promise((resolve, reject) => {
      const poll = () => {
        const container = document.querySelector('.terminal-container');
        const status = document.querySelector('.terminal-panel')
          ?.getAttribute('data-terminal-status') || '';
        if (container?.childElementCount === 0 && status === 'disconnected') {
          return resolve(true);
        }

        setTimeout(poll, 25);
      };
      poll();
    })
  `)

  emitProjectState(connectedState)
  const status: unknown = await win.webContents.executeJavaScript(`
    new Promise((resolve, reject) => {
      let lastState = 'not mounted';
      const poll = () => {
        const canvas = document.querySelector('.terminal-container canvas');
        const host = document.querySelector('.terminal-container');
        const status = document.querySelector('.terminal-panel')
          ?.getAttribute('data-terminal-status') || '';
        lastState = 'status=' + status +
          ' canvas=' + Boolean(canvas) +
          ' host=' + Boolean(host) +
          ' hostRetained=' + (host === window.__hvirSmokeTerminalHost) +
          ' hostConnected=' + Boolean(window.__hvirSmokeTerminalHost?.isConnected);
        if (
          canvas &&
          host &&
          canvas !== window.__hvirSmokeTerminalCanvas &&
          host === window.__hvirSmokeTerminalHost &&
          window.__hvirSmokeTerminalHost?.isConnected &&
          status.startsWith('New shell · pid ')
        ) {
          return resolve(status);
        }

        setTimeout(poll, 25);
      };
      poll();
    })
  `)
  if (typeof status !== 'string') throw new Error('terminal reconnect returned no status')
  await waitForTerminalBackground(win, 'dark')
  return status
}

// A native WebGL surface must be sampled after composition. Reading its canvas
// as 2D would fail and cannot establish what the user actually sees.
export async function waitForTerminalBackground(
  win: BrowserWindow,
  expected: 'red' | 'dark',
): Promise<void> {
  for (;;) {
    const bounds = (await win.webContents.executeJavaScript(`(()=>{
 const canvas=document.querySelector('.terminal-surface.active canvas')
 const rect=canvas?.getBoundingClientRect()
 if(!rect?.width||!rect.height)return
 return {x:Math.floor(rect.x+rect.width/2),y:Math.floor(rect.y+rect.height/2),width:2,height:2}
 })()`)) as Electron.Rectangle | undefined
    if (bounds) {
      const image = await win.webContents.capturePage(bounds)
      const [blue, green, red] = image.toBitmap()
      if (
        red !== undefined &&
        green !== undefined &&
        blue !== undefined &&
        (expected === 'red'
          ? red > 120 && green < 160 && red > blue * 1.3
          : red < 50 && green < 50 && blue < 60)
      )
        return
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
  }
}
