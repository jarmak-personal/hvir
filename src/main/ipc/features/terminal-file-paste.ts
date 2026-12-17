import type { ElectronClipboardFilePaste } from '../../terminal/electron-clipboard-file-paste'
import type { IpcRegistrar } from '../authority-router'

type TerminalFileClipboard = Pick<ElectronClipboardFilePaste, 'read'>

export function registerTerminalFilePasteIpc(
  ipc: IpcRegistrar,
  terminalFileClipboard: TerminalFileClipboard,
): void {
  ipc.handle('terminal:resolve-file-clipboard', async (_request, context) => {
    context.owner()
    const resolved = await terminalFileClipboard.read()
    context.owner()
    return resolved
  })
}
