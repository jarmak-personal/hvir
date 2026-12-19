import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  app,
  BrowserWindow,
  dialog,
  session,
  shell,
  webContents,
  type Session,
  type WebContents,
} from 'electron'

import type { ElectronExtensionGuestSurface } from '../extensions/electron-guest-surface'
import type { HtmlPreviewProtocol } from '../html-preview-protocol'
import type { WindowHealthDiagnostic } from '../health/workbench-health-events'
import { isSafeExternalUrl, isWorkbenchDocument } from '../navigation-policy'
import { sendRendererEvent } from '../renderer-event-delivery'
import type { RendererOwner } from '../renderer-resource-scopes'
import { installGuestWorkbenchKeys } from './electron-guest-keybindings'
import { installRendererDocumentLifecycle } from './electron-renderer-document-lifecycle'
import { ElectronRendererRecovery } from './electron-renderer-recovery'
import { WindowHealthTracker } from './window-health-tracker'
import {
  ownsRendererReadiness,
  ownsUnresponsiveRecovery,
  workbenchWindowOptions,
} from './window-policy'
import {
  WEB_PANE_PARTITION_PREFIX,
  WebPaneRouteRegistry,
} from '../web-pane/web-pane-route-registry'
import {
  DEFAULT_KEYBINDINGS,
  type KeybindingMap,
  type RendererDiagnosticSession,
  type WebPaneCommandAction,
} from '../../shared'

export interface ElectronWindowManagerDependencies {
  readonly extensionGuests?: ElectronExtensionGuestSurface
  readonly htmlPreviews: HtmlPreviewProtocol
  readonly activateRenderer: (ownerId: number) => RendererOwner
  readonly rolloverRenderer: (owner: RendererOwner) => RendererOwner
  readonly revokeRenderer: (owner: RendererOwner) => void
  readonly isRendererCurrent: (owner: RendererOwner) => boolean
  readonly resumeRendererIpc: (owner: RendererOwner) => void
  readonly setOwnerFocused: (owner: RendererOwner, focused: boolean) => void
  readonly startRendererDiagnostics: (owner: RendererOwner) => RendererDiagnosticSession
  readonly rendererReady: (owner: RendererOwner) => void
  readonly recordWindowHealth: (event: WindowHealthDiagnostic) => void
  readonly onLastWindowClosed: () => void
  readonly onQuitCancelled?: () => void
  readonly isShuttingDown: () => boolean
}

export interface ElectronWindowManager {
  readonly routes: WebPaneRouteRegistry
  readonly createWindow: (
    discardRendererResources?: (ownerId: number) => void,
  ) => BrowserWindow
  readonly closeAllWindows: () => void
  readonly updateWebPaneBindings: (ownerId: number, bindings: KeybindingMap) => void
  readonly updateWebPaneFullPage: (ownerId: number, paneId?: string) => void
  readonly rendererReady: (owner: RendererOwner, reportedGeneration: number) => boolean
  readonly dispose: () => Promise<void>
}

export function createElectronWindowManager(
  dependencies: ElectronWindowManagerDependencies,
): ElectronWindowManager {
  const { htmlPreviews } = dependencies
  const webPaneSessionPartitions = new WeakMap<Session, string>()
  const webPaneBindings = new Map<number, KeybindingMap>()
  const fullPageWebPanes = new Map<number, string>()
  const rendererReadyHandlers = new Map<
    number,
    (owner: RendererOwner, reportedGeneration: number) => boolean
  >()
  const windowRecoveryDisposers = new Map<number, () => void>()
  const webPaneRoutes = new WebPaneRouteRegistry({
    prepareSession: prepareWebPaneSession,
    destroyGuest: (guestId) => {
      const guest = webContents.fromId(guestId)
      if (guest && !guest.isDestroyed()) guest.close({ waitForBeforeUnload: false })
    },
    emitDiagnostic: (ownerId, ownerGeneration, paneId, event) => {
      const rendererOwner = { id: ownerId, generation: ownerGeneration }
      if (!dependencies.isRendererCurrent(rendererOwner)) return
      const owner = webContents.fromId(ownerId)
      if (owner && !owner.isDestroyed()) {
        sendRendererEvent(owner, 'web-pane:diagnostic', { paneId, event })
      }
    },
  })

  async function prepareWebPaneSession({
    partition,
    proxyPort,
    primaryUrl,
  }: {
    readonly partition: string
    readonly proxyPort: number
    readonly primaryUrl: string
  }): Promise<() => Promise<void>> {
    const paneSession = session.fromPartition(partition, { cache: true })
    webPaneSessionPartitions.set(paneSession, partition)
    paneSession.setPermissionCheckHandler(() => false)
    paneSession.setPermissionRequestHandler((_contents, _permission, callback) => {
      callback(false)
    })
    paneSession.setDevicePermissionHandler(() => false)
    paneSession.setDisplayMediaRequestHandler((_request, callback) => callback({}))
    const denyDownload = (event: Electron.Event): void => event.preventDefault()
    paneSession.on('will-download', denyDownload)
    await paneSession.setProxy({
      mode: 'fixed_servers',
      proxyRules: `http://127.0.0.1:${proxyPort}`,
      proxyBypassRules: '<-loopback>',
    })
    await paneSession.forceReloadProxyConfig()
    const resolvedProxy = await paneSession.resolveProxy(primaryUrl)
    if (
      !resolvedProxy
        .split(';')
        .some((rule) => rule.trim() === `PROXY 127.0.0.1:${proxyPort}`)
    ) {
      paneSession.off('will-download', denyDownload)
      await paneSession.setProxy({ mode: 'direct' })
      throw new Error(`Chromium did not select the pane proxy (${resolvedProxy})`)
    }
    return async () => {
      paneSession.off('will-download', denyDownload)
      paneSession.setPermissionCheckHandler(null)
      paneSession.setPermissionRequestHandler(null)
      paneSession.setDevicePermissionHandler(null)
      paneSession.setDisplayMediaRequestHandler(null)
      await paneSession.closeAllConnections()
      await paneSession.clearStorageData()
      await paneSession.clearCache()
      await paneSession.setProxy({ mode: 'direct' })
    }
  }

  const handleLogin = (
    event: Electron.Event,
    contents: WebContents | null | undefined,
    _details: Electron.AuthenticationResponseDetails,
    authInfo: Electron.AuthInfo,
    callback: (username?: string, password?: string) => void,
  ): void => {
    // Background Chromium requests have no live guest authority; keep default denial.
    if (!contents || contents.isDestroyed()) return
    const credentials = webPaneRoutes.proxyCredentials(contents.id, authInfo)
    if (credentials) {
      event.preventDefault()
      callback(credentials.username, credentials.password)
      return
    }
    if (authInfo.isProxy && webPaneRoutes.paneIdForGuest(contents.id)) {
      event.preventDefault()
      callback()
    }
  }

  function configureWebPaneGuest(
    rendererOwner: RendererOwner,
    paneId: string,
    guest: WebContents,
  ): void {
    const ownerId = rendererOwner.id
    const notifyBlocked = (kind: 'loopback' | 'external', url: string): void => {
      if (!dependencies.isRendererCurrent(rendererOwner)) return
      const owner = webContents.fromId(ownerId)
      if (!owner || owner.isDestroyed()) return
      sendRendererEvent(owner, 'web-pane:navigation-blocked', { paneId, kind, url })
    }
    const enforceNavigation = (event: Electron.Event, url: string): void => {
      const decision = webPaneRoutes.navigation(guest.id, url)
      if (decision.kind === 'allow') return
      event.preventDefault()
      if (decision.kind === 'loopback' || decision.kind === 'external') {
        notifyBlocked(decision.kind, decision.url)
      }
    }

    guest.setWindowOpenHandler(({ url }) => {
      const decision = webPaneRoutes.navigation(guest.id, url)
      if (decision.kind === 'allow') {
        void guest
          .loadURL(decision.url)
          .catch((error) =>
            console.warn('[web-pane] same-origin window navigation failed', error),
          )
      } else if (decision.kind === 'loopback' || decision.kind === 'external') {
        notifyBlocked(decision.kind, decision.url)
      }
      return { action: 'deny' }
    })
    guest.on('will-navigate', enforceNavigation)
    guest.on('will-redirect', enforceNavigation)
    guest.on('will-prevent-unload', (event) => event.preventDefault())
    guest.on('devtools-opened', () => guest.closeDevTools())
    installGuestWorkbenchKeys(guest, {
      bindings: () => webPaneBindings.get(ownerId) ?? DEFAULT_KEYBINDINGS,
      escapeFullPage: () => fullPageWebPanes.get(ownerId) === paneId,
      command: (command) => {
        if (!dependencies.isRendererCurrent(rendererOwner)) return
        const owner = webContents.fromId(ownerId)
        const action: WebPaneCommandAction =
          command === 'closeGuest'
            ? 'closeWebPane'
            : command === 'escapeGuestFocus'
              ? 'escapeWebPaneFocus'
              : command
        if (owner && !owner.isDestroyed())
          sendRendererEvent(owner, 'web-pane:command', { paneId, action })
      },
    })
  }

  function createWindow(
    // Electron smoke injects an observer for resources outside the production scopes.
    discardExternalResources: (ownerId: number) => void = () => undefined,
  ): BrowserWindow {
    const win = new BrowserWindow({
      ...workbenchWindowOptions(join(__dirname, '../preload/index.js')),
      // This explicit smoke profile must exercise actual DOM-sized 4K/5K panes
      // even on a smaller Mac display. Ordinary windows retain the OS bounds.
      ...(typeof __HVIR_SMOKE_BUILD__ !== 'undefined' &&
      __HVIR_SMOKE_BUILD__ &&
      process.env['HVIR_SMOKE'] === '1' &&
      process.platform === 'darwin' &&
      process.env['HVIR_SMOKE_SCENARIO'] === 'capacity' &&
      process.env['HVIR_CAPACITY_OBSERVATION'] === 'compatibility-large-viewport'
        ? { enableLargerThanScreen: true }
        : {}),
    })
    const rendererUrl = process.env['ELECTRON_RENDERER_URL']
    const packagedEntry = join(__dirname, '../renderer/index.html')
    const entryUrl = rendererUrl ?? pathToFileURL(packagedEntry).href
    const ownerId = win.webContents.id
    let rendererOwner = dependencies.activateRenderer(ownerId)
    let rendererRevoked = false
    let committedDocument = false
    let hadUsableDocument = false
    const windowHealth = new WindowHealthTracker(dependencies.recordWindowHealth)

    dependencies.extensionGuests?.installWindowLifecycle(win, () => rendererOwner)
    win.on('focus', () => dependencies.setOwnerFocused(rendererOwner, true))
    win.on('blur', () => dependencies.setOwnerFocused(rendererOwner, false))

    win.on('ready-to-show', () => win.show())
    const rolloverRendererResources = (
      expectedOwner: RendererOwner,
    ): RendererOwner | undefined => {
      if (rendererRevoked || !dependencies.isRendererCurrent(expectedOwner)) {
        return undefined
      }
      discardExternalResources(ownerId)
      htmlPreviews.releaseOwner(expectedOwner)
      webPaneBindings.delete(ownerId)
      fullPageWebPanes.delete(ownerId)
      void webPaneRoutes
        .closeOwner(expectedOwner.id, expectedOwner.generation)
        .catch((error) => console.error('[web-pane] renderer cleanup failed', error))
      rendererOwner = dependencies.rolloverRenderer(expectedOwner)
      committedDocument = false
      return rendererOwner
    }
    const revokeRendererResources = (): void => {
      if (rendererRevoked) return
      rendererRevoked = true
      discardExternalResources(ownerId)
      htmlPreviews.releaseOwner(rendererOwner)
      webPaneBindings.delete(ownerId)
      fullPageWebPanes.delete(ownerId)
      void webPaneRoutes
        .closeOwner(rendererOwner.id, rendererOwner.generation)
        .catch((error) => console.error('[web-pane] renderer cleanup failed', error))
      dependencies.revokeRenderer(rendererOwner)
    }
    const recovery = new ElectronRendererRecovery({
      win,
      health: windowHealth,
      currentOwner: () => rendererOwner,
      rollover: rolloverRendererResources,
      isShuttingDown: dependencies.isShuttingDown,
    })
    rendererReadyHandlers.set(ownerId, (owner, reportedGeneration) => {
      if (
        !ownsRendererReadiness(owner, reportedGeneration) ||
        !committedDocument ||
        !ownsUnresponsiveRecovery(rendererOwner, owner) ||
        !dependencies.isRendererCurrent(owner)
      ) {
        return false
      }
      hadUsableDocument = true
      dependencies.rendererReady(owner)
      recovery.rendererReady(owner)
      return true
    })
    windowRecoveryDisposers.set(ownerId, () => recovery.dispose())
    // Renderer reload/crash cannot run React cleanup for its main-owned resources.
    installRendererDocumentLifecycle(win.webContents, entryUrl, {
      started: () => {
        if (!recovery.owns(rendererOwner)) windowHealth.documentStarted()
      },
      committed: () => {
        if (!recovery.owns(rendererOwner) && committedDocument)
          rolloverRendererResources(rendererOwner)
        dependencies.resumeRendererIpc(rendererOwner)
      },
      loaded: () => {
        committedDocument = true
        windowHealth.documentReady()
        sendRendererEvent(
          win.webContents,
          'diagnostics:session',
          dependencies.startRendererDiagnostics(rendererOwner),
        )
        recovery.documentLoaded(rendererOwner)
      },
      failed: (code, description, url) => {
        windowHealth.documentFailed(
          rendererOwner,
          code,
          hadUsableDocument && !recovery.owns(rendererOwner),
        )
        console.error(
          `[window] main document failed to load (${code}): ${description} ${url}`,
        )
        if (code !== -3) recovery.documentFailed(rendererOwner)
      },
    })
    win.webContents.on('will-navigate', (event, url) => {
      if (isWorkbenchDocument(url, entryUrl)) return
      event.preventDefault()
      console.warn(`[navigation] blocked workbench replacement: ${url}`)
      if (isSafeExternalUrl(url)) void shell.openExternal(url)
    })
    win.webContents.on('render-process-gone', (_event, details) => {
      const exitedOwner = rendererOwner
      console.error(`[window] renderer process gone: ${JSON.stringify(details)}`)
      if (recovery.rendererGone(exitedOwner, details.reason)) return
      windowHealth.rendererGone(exitedOwner, details.reason)
      const replacement = rolloverRendererResources(exitedOwner)
      if (replacement && !win.isDestroyed() && details.reason !== 'clean-exit') {
        recovery.reloadUnexpected(replacement)
      }
    })
    win.webContents.once('destroyed', revokeRendererResources)
    win.webContents.on('will-prevent-unload', () => {
      dependencies.onQuitCancelled?.()
    })
    let handlingUnresponsive = false
    win.webContents.on('unresponsive', () => {
      if (handlingUnresponsive || win.isDestroyed() || recovery.owns(rendererOwner))
        return
      handlingUnresponsive = true
      const episode = recovery.unresponsive(rendererOwner)
      console.error('[window] renderer became unresponsive')
      void dialog
        .showMessageBox(win, {
          type: 'warning',
          title: 'hvir is not responding',
          message: 'The hvir window stopped responding.',
          detail:
            'Reloading will recover the window but may discard unsaved source edits.',
          buttons: ['Wait', 'Reload hvir'],
          defaultId: 0,
          cancelId: 0,
        })
        .then(({ response }) =>
          recovery.resolveUnresponsiveChoice(episode, response === 1),
        )
        .finally(() => {
          handlingUnresponsive = false
        })
    })
    win.webContents.on('responsive', () => recovery.responsive(rendererOwner))
    win.on('closed', () => {
      recovery.close()
      rendererReadyHandlers.delete(ownerId)
      windowRecoveryDisposers.delete(ownerId)
      revokeRendererResources()
      if (
        process.platform === 'darwin' &&
        rendererReadyHandlers.size === 0 &&
        !dependencies.isShuttingDown()
      ) {
        dependencies.onLastWindowClosed()
      }
    })

    // Open external links in the OS browser, never in-app (security posture).
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })

    // A one-use main-owned route controls each guest and its security preferences.
    win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
      if (params['partition']?.startsWith('hvir-extension-')) {
        if (!dependencies.extensionGuests?.claim(rendererOwner, webPreferences, params))
          event.preventDefault()
        return
      }
      const partition = params['partition'] ?? ''
      const paneId =
        params['name'] ||
        (partition.startsWith(WEB_PANE_PARTITION_PREFIX)
          ? partition.slice(WEB_PANE_PARTITION_PREFIX.length)
          : '')
      const route = webPaneRoutes.claimAttachment({
        ownerId,
        ownerGeneration: rendererOwner.generation,
        paneId,
        partition,
        initialUrl: params['src'] ?? '',
      })
      if (!route) {
        console.warn('[web-pane] blocked unregistered or duplicate guest attachment')
        event.preventDefault()
        return
      }
      delete webPreferences.preload
      webPreferences.nodeIntegration = false
      webPreferences.contextIsolation = true
      webPreferences.sandbox = true
      webPreferences.webSecurity = true
      webPreferences.devTools = false
      webPreferences.safeDialogs = true
      webPreferences.safeDialogsMessage =
        'hvir stopped this page from opening additional dialogs.'
      params['src'] = route.url
      params['partition'] = route.partition
    })
    win.webContents.on('did-attach-webview', (_event, guest) => {
      if (
        dependencies.extensionGuests?.attached(rendererOwner, guest, (close) => {
          installGuestWorkbenchKeys(guest, {
            bindings: () => webPaneBindings.get(ownerId) ?? DEFAULT_KEYBINDINGS,
            command: (action) => {
              if (!dependencies.isRendererCurrent(rendererOwner)) return
              if (action === 'closeGuest') {
                close()
                return
              }
              if (action !== 'escapeGuestFocus')
                sendRendererEvent(win.webContents, 'extensions:command', action)
            },
          })
        })
      )
        return
      const partition = webPaneSessionPartitions.get(guest.session)
      const paneId = partition
        ? webPaneRoutes.bindGuestForPartition(
            ownerId,
            partition,
            guest.id,
            rendererOwner.generation,
          )
        : undefined
      if (!paneId) {
        console.warn('[web-pane] destroying a guest without an authorized route')
        guest.close({ waitForBeforeUnload: false })
        return
      }
      configureWebPaneGuest(rendererOwner, paneId, guest)
    })

    if (rendererUrl) {
      void win
        .loadURL(rendererUrl)
        .catch((error) => console.error('[window] failed to load renderer URL', error))
    } else {
      void win
        .loadFile(packagedEntry)
        .catch((error) => console.error('[window] failed to load renderer file', error))
    }

    return win
  }

  const closeAllWindows = (): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.destroy()
    }
  }

  app.on('login', handleLogin)
  return {
    routes: webPaneRoutes,
    createWindow,
    closeAllWindows,
    updateWebPaneBindings: (ownerId, bindings) => webPaneBindings.set(ownerId, bindings),
    updateWebPaneFullPage: (ownerId, paneId) => {
      if (paneId) fullPageWebPanes.set(ownerId, paneId)
      else fullPageWebPanes.delete(ownerId)
    },
    rendererReady: (owner, reportedGeneration) =>
      rendererReadyHandlers.get(owner.id)?.(owner, reportedGeneration) ?? false,
    dispose: async () => {
      app.off('login', handleLogin)
      closeAllWindows()
      for (const disposeRecovery of windowRecoveryDisposers.values()) disposeRecovery()
      windowRecoveryDisposers.clear()
      rendererReadyHandlers.clear()
      webPaneBindings.clear()
      fullPageWebPanes.clear()
      await webPaneRoutes.closeAll()
    },
  }
}
