import { app, BrowserWindow } from 'electron'

import type { ExtensionApplicationRuntime } from '../extensions/extension-application'
import type { ProductionWorkbenchShutdownPort } from './bootstrap-contract'
import { verifyRendererReadiness } from './renderer-readiness'

const EXTENSIONS_READY_TIMEOUT_MS = 10_000
const EXTENSIONS_POLL_MS = 25

/**
 * Drive Electron's real production app.quit() -> before-quit -> window-close ->
 * will-quit -> ApplicationShutdownController -> WorkbenchRuntime.shutdown() path
 * while Git refreshes and extension IPC requests are pending and fired on unload.
 */
export async function verifyProductionAppQuitShutdown(options: {
  readonly startProductionWorkbench: () => Promise<ProductionWorkbenchShutdownPort>
  readonly extensions: ExtensionApplicationRuntime
}): Promise<void> {
  const workbench = await options.startProductionWorkbench()
  const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed())
  if (!win) {
    throw new Error('Production workbench startup did not create a BrowserWindow')
  }
  if (win.webContents.isLoadingMainFrame()) {
    await new Promise<void>((resolve) =>
      win.webContents.once('did-finish-load', () => resolve()),
    )
  }
  await verifyRendererReadiness(win)
  await waitForExtensionsReady(options.extensions)

  const normalOutcome = (await win.webContents.executeJavaScript(`
    (async () => {
      const root = ${JSON.stringify(workbench.root)};
      const changes = await window.hvir.invoke('git:changes', { root });
      if (!changes || !Array.isArray(changes.workingTree)) {
        throw new Error('git:changes did not return a valid changes payload');
      }
      const extContext = await window.hvir.invoke('extensions:context', undefined);
      if (!extContext || extContext.surface !== 'viewer') {
        throw new Error('extensions:context did not return viewer context');
      }
      await window.hvir.invoke('extensions:demand', []);

      let outsideError = '';
      try {
        await window.hvir.invoke('git:changes', {
          root: { hostId: root.hostId, path: '/outside-project-shutdown-probe' },
        });
      } catch (reason) {
        outsideError = reason instanceof Error ? reason.message : String(reason);
      }
      if (!outsideError.includes('escapes the project root')) {
        throw new Error('Normal git:changes failure was not visible: ' + outsideError);
      }
      return 'normal-ok · genuine-error-visible';
    })()
  `)) as string

  await win.webContents.executeJavaScript(`
    (() => {
      const root = ${JSON.stringify(workbench.root)};
      const triggerRequests = () => {
        void window.hvir.invoke('git:changes', { root }).catch(() => undefined);
        void window.hvir.invoke('git:branches', { root }).catch(() => undefined);
        void window.hvir.invoke('git:history', { root, limit: 20 }).catch(() => undefined);
        void window.hvir.invoke('extensions:context', undefined).catch(() => undefined);
        void window.hvir.invoke('extensions:demand', []).catch(() => undefined);
      };
      window.addEventListener('beforeunload', triggerRequests, { once: true });
      window.addEventListener('pagehide', triggerRequests, { once: true });
      window.addEventListener('unload', triggerRequests, { once: true });
      triggerRequests();
    })()
  `)
  void workbench.refreshWorkspace()?.catch(() => undefined)

  app.once('quit', () => {
    if (workbench.shutdownOutcome() === 'completed') {
      console.log(
        `[smoke] production app.quit shutdown OK (${normalOutcome} · pending+late-git+extensions)`,
      )
      console.log('HVIR_SMOKE_OK')
    }
  })
  app.quit()
}

async function waitForExtensionsReady(
  extensions: ExtensionApplicationRuntime,
): Promise<void> {
  const deadline = Date.now() + EXTENSIONS_READY_TIMEOUT_MS
  while (!extensions.contributions) {
    if (Date.now() > deadline) {
      throw new Error('Production extensions runtime did not become ready before quit')
    }
    await new Promise((resolve) => setTimeout(resolve, EXTENSIONS_POLL_MS))
  }
}
