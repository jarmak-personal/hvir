import type { IpcRegistrar } from '../authority-router'
import type { IpcDeps } from '../deps'

type ImagePasteIpcDeps = Pick<IpcDeps, 'remoteImagePaste'>

export function registerImagePasteIpc(ipc: IpcRegistrar, deps: ImagePasteIpcDeps): void {
  ipc.handle('terminal:paste-clipboard-image', async (request, context) => {
    const result = await deps.remoteImagePaste.paste(request.id, context.owner())
    if (result.outcome === 'path-inserted') return 'inserted'
    if (result.outcome === 'forward-key') return 'no-image'
    return result.reason
  })

  ipc.handleSend('terminal:paste-image', (request, context) => {
    void deps.remoteImagePaste.pasteOrForward(
      request.id,
      context.owner(),
      request.fallbackData,
    )
  })
}
