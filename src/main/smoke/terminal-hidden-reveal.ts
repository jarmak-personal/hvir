import type { BrowserWindow } from 'electron'
import type { ManagedPty, PtySupervisor } from '../pty/pty-supervisor'
import type { NativeTerminalApplication } from '../terminal/native-terminal-application'
import { activateCapacityTerminal } from './capacity-terminals'
import { nativeSelectionBrowser } from './native-terminal-selection-browser'
import { waitForTerminalBackground } from './terminal-renderer-lifecycle'

export async function verifyHiddenTerminalReveal(
  win: BrowserWindow,
  supervisor: PtySupervisor,
  terminal: ManagedPty,
  quiet: ManagedPty,
  native: NativeTerminalApplication,
): Promise<string> {
  const browser = nativeSelectionBrowser(win, native, terminal)
  const hidden = async (ids: string[]) =>
    win.webContents.executeJavaScript(`
 ${JSON.stringify(ids)}.every(id=>{
 const surface=document.querySelector('.terminal-surface[data-terminal-session="'+CSS.escape(id)+'"]')
 const engine=surface?.querySelector('.terminal-engine-host')
 return engine?.__hvirNativeTerminalAppearance?.visible===false && !engine.querySelector('canvas') &&
 surface.querySelector('.terminal-container')?.__hvirTerminalDelivery?.presentation==='hidden'
 })`) as Promise<boolean>
  await browser.wait(() => hidden([terminal.id, quiet.id]), 'hidden-surfaces-released')
  await supervisor.writeConfirmed(
    terminal.id,
    terminal.ownerId,
    "printf '\\033[41m\\033[2J\\033[H\\110IDDEN_READY\\033[0m'; IFS= read -r hvir_input; printf 'input:%s\\n' \"$hvir_input\"\r",
    terminal.ownerGeneration,
  )
  await browser.wait(
    async () =>
      new TextDecoder()
        .decode(await native.readRetained(terminal.id, browser.owner))
        .includes('HIDDEN_READY'),
    'hidden-output-parsed',
  )
  if (!(await hidden([terminal.id, quiet.id])))
    throw new Error('Hidden output allocated a presentation surface')
  await activateCapacityTerminal(win, 1)
  await browser.ready()
  await waitForTerminalBackground(win, 'red')
  if (!(await hidden([quiet.id]))) throw new Error('Reveal activated a sibling')
  return 'hidden output retained + revealed native frame'
}
