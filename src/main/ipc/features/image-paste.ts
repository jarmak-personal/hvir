import type { IpcRegistrar } from '../authority-router'
import type { IpcDeps } from '../deps'

type ImagePasteIpcDeps = Pick<IpcDeps, 'remoteImagePaste'>

function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 80
}

export function registerImagePasteIpc(ipc: IpcRegistrar, deps: ImagePasteIpcDeps): void {
  const inflight = new Map<string, AbortController>()

  ipc.handle('terminal:paste-clipboard-image', async (request, context) => {
    const owner = context.owner()
    if (!isRequestId(request.requestId)) return 'target-changed'
    const key = `${owner.id}:${owner.generation}:${request.requestId}`
    if (inflight.has(key)) return 'target-changed'
    const controller = new AbortController()
    inflight.set(key, controller)
    try {
      const result = await deps.remoteImagePaste.paste(request.id, owner, {
        signal: controller.signal,
      })
      if (result.outcome === 'path-inserted') return 'inserted'
      if (result.outcome === 'forward-key') return 'no-image'
      return result.reason
    } finally {
      if (inflight.get(key) === controller) inflight.delete(key)
    }
  })

  ipc.handleSend('terminal:paste-clipboard-image-cancel', (request, context) => {
    const owner = context.owner()
    if (!isRequestId(request.requestId)) return
    inflight.get(`${owner.id}:${owner.generation}:${request.requestId}`)?.abort()
  })

  ipc.handleSend('terminal:paste-image', (request, context) => {
    void deps.remoteImagePaste.pasteOrForward(
      request.id,
      context.owner(),
      request.fallbackData,
    )
  })
}
