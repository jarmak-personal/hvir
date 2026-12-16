import { join } from 'node:path'
import type { EventEmitter } from 'node:events'
import {
  app,
  BrowserWindow,
  session,
  webContents,
  type Session,
  type WebContents,
} from 'electron'
import { EXTENSION_LIMITS, type ExtensionReply } from '../../shared/extensions/contract'
import type { ExtensionView } from '../../shared/extensions/workbench'
import type { RendererOwner } from '../renderer-resource-scopes'
import type { ExtensionGuestOwner, ExtensionGuestSurfacePort } from './guest-owner'
import type { ExtensionRevision } from './package-store'
import { ExtensionGuestLifecycle } from './guest-lifecycle'
import { sendRendererEvent } from '../renderer-event-delivery'

export const EXTENSION_GUEST_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; media-src 'self'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

interface SurfaceRecord {
  readonly view: ExtensionView
  readonly session: Session
  readonly revision: ExtensionRevision
  readonly denyDownload: (event: Electron.Event) => void
  readonly engineReady: Promise<void>
  readonly settleEngine: (error?: Error) => void
  readonly revoked: Promise<never>
  readonly revoke: () => void
  guest?: WebContents
  visible: boolean
  admittedWork: boolean
  owner?: RendererOwner
  lifecycle?: ExtensionGuestLifecycle
  withdrawActiveDrawing?: () => void
  presentation?: Extract<ExtensionReply, { kind: 'presentation' }>
}

type EngineFailureStage =
  | 'attach'
  | 'observer-setup'
  | 'bootstrap-target'
  | 'observer-command'
  | 'engine-ready'
  | 'initial-commit'
  | 'load-before-freeze'
  | 'transition-target'
  | 'state-command'
  | 'complete'
  | 'isolated-observer'

/** Replaceable Electron webview edge. Sessions and URLs are never borrowed from loopback panes. */
export class ElectronExtensionGuestSurface implements ExtensionGuestSurfacePort {
  private readonly surfaces = new Map<string, SurfaceRecord>()
  private readonly partitions = new WeakMap<Session, string>()
  private readonly cleanups = new Map<string, Promise<void>>()
  private owner?: ExtensionGuestOwner

  static configureEngine(): void {
    // Chromium 150 requires its browser-side origin-trial override; enabling
    // only Blink does not activate policy-container enforcement.
    const features = new Set(
      app.commandLine.getSwitchValue('enable-features').split(',').filter(Boolean),
    )
    features.add('ConnectionAllowlists')
    features.add('OverrideConnectionAllowlistOriginTrial')
    app.commandLine.appendSwitch('enable-features', [...features].join(','))
  }

  static readonly privilegedScheme: Electron.CustomScheme = {
    scheme: 'hvir-extension',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  }

  connect(owner: ExtensionGuestOwner): void {
    this.owner = owner
  }

  prepare(view: ExtensionView, revision: ExtensionRevision): Promise<void> {
    if (this.surfaces.size + this.cleanups.size >= EXTENSION_LIMITS.views)
      return Promise.reject(
        new Error(
          'Extension views are still closing or cleanup failed. If this continues, restart hvir.',
        ),
      )
    const guestSession = session.fromPartition(view.partition, { cache: false })
    const denyDownload = (event: Electron.Event): void => event.preventDefault()
    let settleEngine!: SurfaceRecord['settleEngine']
    const engineReady = new Promise<void>((resolve, reject) => {
      settleEngine = (error) => (error ? reject(error) : resolve())
    })
    void engineReady.catch(() => undefined)
    let revoke!: () => void
    const revoked = new Promise<never>((_resolve, reject) => {
      revoke = () => reject(new Error('Extension view was closed'))
    })
    void revoked.catch(() => undefined)
    const record: SurfaceRecord = {
      view,
      session: guestSession,
      revision,
      denyDownload,
      engineReady,
      settleEngine,
      revoked,
      revoke,
      visible: false,
      admittedWork: false,
    }
    this.surfaces.set(view.id, record)
    this.partitions.set(guestSession, view.partition)
    guestSession.setPermissionCheckHandler(() => false)
    guestSession.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    )
    guestSession.setDevicePermissionHandler(() => false)
    guestSession.setDisplayMediaRequestHandler((_request, callback) => callback({}))
    guestSession.on('will-download', denyDownload)
    guestSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !this.assetName(record, details.url) })
    })
    guestSession.protocol.handle('hvir-extension', async (request) => {
      const name = this.assetName(record, request.url)
      const bytes = name && record.revision.files.get(name)
      if (!bytes || request.method !== 'GET') return new Response(null, { status: 404 })
      try {
        await record.engineReady
      } catch {
        return new Response(null, { status: 404 })
      }
      if (
        this.surfaces.get(view.id) !== record ||
        !record.guest ||
        record.guest.isDestroyed()
      )
        return new Response(null, { status: 404 })
      return new Response(new Uint8Array(bytes), {
        headers: {
          'Content-Type': contentType(name),
          'Content-Security-Policy': EXTENSION_GUEST_CSP,
          'Connection-Allowlist': '(response-origin);webrtc=block',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Permissions-Policy':
            'camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=(), bluetooth=()',
        },
      })
    })
    return Promise.resolve()
  }

  /** Invoked only by the workbench window attachment adapter with main-derived provenance. */
  claim(
    owner: RendererOwner,
    preferences: Electron.WebPreferences,
    params: Record<string, string>,
  ): boolean {
    const view = this.owner?.claim(
      owner,
      params['partition'] ?? '',
      params['src'] ?? '',
      params['name'] || (params['partition'] ?? '').slice('hvir-extension-'.length),
    )
    if (!view) return false
    // The renderer cannot select a different preload or widen preferences.
    delete preferences.preload
    Object.assign(preferences, {
      preload: join(app.getAppPath(), 'out/preload/extension-guest.js'),
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      devTools: false,
      webviewTag: false,
      safeDialogs: true,
      disableDialogs: true,
      navigateOnDragDrop: false,
      backgroundThrottling: true,
    })
    const record = this.surfaces.get(view.id)
    if (record) record.owner = owner
    params['src'] = view.url
    params['partition'] = view.partition
    return true
  }

  attached(
    owner: RendererOwner,
    guest: WebContents,
    reserveKeys: (close: () => void) => void,
  ): boolean {
    const partition = this.partitions.get(guest.session)
    const record = [...this.surfaces.values()].find(
      (entry) => entry.view.partition === partition,
    )
    if (!record) return false
    record.guest = guest
    const view = partition && this.owner?.bind(owner, partition, guest.id)
    if (!view) {
      record.guest = undefined
      return false
    }
    let setupStage: 'attach' | 'observer-setup' = 'attach'
    let bootstrapStage: 'bootstrap-target' | 'observer-command' | 'engine-ready' =
      'bootstrap-target'
    let transitionStage:
      | 'engine-ready'
      | 'initial-commit'
      | 'load-before-freeze'
      | 'transition-target'
      | 'state-command'
      | 'complete' = 'engine-ready'
    let attemptedState: 'active' | 'frozen' | undefined
    let nativeRefusal:
      'no-frame' | 'inactive-frame' | 'not-top-level' | 'other' | undefined
    let reported = false
    const reportFailure = (
      stage: EngineFailureStage,
      category: 'timeout' | 'refusal',
    ): void => {
      if (reported || this.surfaces.get(view.id) !== record) return
      reported = true
      try {
        const live = !guest.isDestroyed()
        console.warn(
          '[extensions:engine-lifecycle-failure]',
          JSON.stringify({
            stage,
            category,
            attemptedState: stage === 'state-command' ? attemptedState : undefined,
            nativeRefusal:
              stage === 'state-command' && category === 'refusal'
                ? nativeRefusal
                : undefined,
            role: view.role === 'updater' ? 'updater' : 'view',
            visible: record.visible,
            admittedWork: record.admittedWork,
            loading: live && guest.isLoading(),
            urlMatches: live && guest.getURL() === view.url,
            debuggerAttached: live && guest.debugger.isAttached(),
          }),
        )
      } catch {
        // Diagnostic collection cannot replace refusal or strand native cleanup.
      }
    }
    try {
      guest.debugger.attach('1.3')
      setupStage = 'observer-setup'
      guest.debugger.on(
        'message',
        (_event, method, params: { frame?: { id?: string; parentId?: string } }) => {
          if (
            method === 'Page.documentOpened' &&
            typeof params['frame']?.id === 'string' &&
            params['frame'].parentId === undefined &&
            this.surfaces.get(view.id) === record
          )
            this.owner?.failed(
              guest.id,
              'This extension replaced its page. Close it and use an updated extension that preserves its original document.',
            )
        },
      )
      // A lifecycle command requires a committed active native frame, not page load.
      // Observe before async engine setup; captured code still releases via engineReady.
      const committed = new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          guest.removeListener('did-navigate', ready)
          guest.removeListener('destroyed', closed)
        }
        const ready = (_event: Electron.Event, url: string): void => {
          if (url !== view.url || guest.getURL() !== view.url) return
          cleanup()
          resolve()
        }
        const closed = (): void => {
          cleanup()
          reject(new Error('Guest closed before initial commit'))
        }
        // did-navigate is only a successfully committed main-frame navigation.
        guest.on('did-navigate', ready)
        guest.once('destroyed', closed)
        if (guest.getURL() === view.url) {
          cleanup()
          resolve()
        }
      })
      void committed.catch(() => undefined)
      // Bootstrap may negotiate, but hidden capability admission remains denied.
      // Freezing before navigation can prevent the initial context from loading.
      const loaded = new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          guest.removeListener('did-finish-load', ready)
          guest.removeListener('destroyed', closed)
        }
        const ready = (): void => {
          if (guest.getURL() !== view.url) return
          cleanup()
          resolve()
        }
        const closed = (): void => {
          cleanup()
          reject(new Error('Guest closed during bootstrap'))
        }
        guest.on('did-finish-load', ready)
        guest.once('destroyed', closed)
        if (guest.getURL() === view.url && !guest.isLoading()) ready()
      })
      // A visible bootstrap need not await loaded in its first transition.
      void loaded.catch(() => undefined)
      // The captured response cannot release package code until this exact guest
      // has native observer-loss monitoring. This does not await commit or page load.
      void (async () => {
        await this.assertEngineTarget(record, guest)
        this.assertLiveGuest(record, guest)
        bootstrapStage = 'observer-command'
        await this.sendEngineCommand(record, guest, 'Page.enable')
        this.assertLiveGuest(record, guest)
        bootstrapStage = 'engine-ready'
        record.settleEngine()
      })().catch((error: unknown) => {
        record.settleEngine(error instanceof Error ? error : new Error(String(error)))
      })
      record.lifecycle = new ExtensionGuestLifecycle(
        async (state, renewed) => {
          transitionStage = 'engine-ready'
          await record.engineReady
          transitionStage = 'initial-commit'
          await Promise.race([committed, record.revoked])
          this.assertLiveGuest(record, guest)
          transitionStage = 'load-before-freeze'
          if (state === 'frozen') {
            // Renewal retires only this wait; issued transition commands stay awaited.
            if (renewed.aborted) return 'superseded'
            let resume!: () => void
            const resumed = new Promise<void>((resolve) => {
              resume = resolve
            })
            renewed.addEventListener('abort', resume, { once: true })
            try {
              await Promise.race([loaded, record.revoked, resumed])
            } finally {
              renewed.removeEventListener('abort', resume)
            }
            if (renewed.aborted) return 'superseded'
          }
          transitionStage = 'transition-target'
          await this.assertEngineTarget(record, guest)
          this.assertLiveGuest(record, guest)
          transitionStage = 'state-command'
          attemptedState = state
          try {
            // A late freeze can overtake native embedder show. In Electron 45 /
            // Chromium 156, Page.setWebLifecycleState('frozen') sets WebContents
            // visibility to hidden and 'active' only unfreezes without restoring
            // visibility, so re-sync child-frame visibility from the embedder.
            const restoreDrawing =
              state === 'active' &&
              record.visible &&
              record.view.role !== 'updater' &&
              record.owner &&
              this.windowVisible(record.owner)
            const command = this.sendEngineCommand(
              record,
              guest,
              'Page.setWebLifecycleState',
              { state },
            )
            void command.catch(() => undefined)
            let withdrawal: Promise<unknown> | undefined
            if (restoreDrawing) {
              record.withdrawActiveDrawing = () => {
                if (withdrawal) return
                // Chromium dispatches lifecycle commands in order. A withdrawn
                // window can freeze while the active reply is still pending.
                try {
                  withdrawal = this.sendEngineCommand(
                    record,
                    guest,
                    'Page.setWebLifecycleState',
                    { state: 'frozen' },
                  )
                } catch (error) {
                  withdrawal = Promise.reject(
                    error instanceof Error
                      ? error
                      : new Error('Extension window withdrawal failed'),
                  )
                }
                void withdrawal.catch(() => undefined)
              }
            }
            try {
              await command
              if (withdrawal) {
                attemptedState = 'frozen'
                await withdrawal
              } else if (
                restoreDrawing &&
                record.visible &&
                record.owner &&
                this.windowVisible(record.owner) &&
                !guest.isDestroyed() &&
                !guest.mainFrame.isDestroyed() &&
                !guest.mainFrame.detached &&
                guest.mainFrame.visibilityState !== 'visible'
              ) {
                await this.resyncEmbedderVisibility(record, guest)
              }
            } finally {
              record.withdrawActiveDrawing = undefined
            }
          } catch (error) {
            nativeRefusal = 'other'
            try {
              const message = error instanceof Error ? error.message : undefined
              // Electron forwards the pinned Chromium protocol message unchanged.
              if (message === 'Not attached to a page') nativeRefusal = 'no-frame'
              else if (message === 'Not attached to an active page')
                nativeRefusal = 'inactive-frame'
              else if (message === 'Command can only be executed on top-level targets')
                nativeRefusal = 'not-top-level'
            } catch {
              // Even an unreadable error must preserve the original native refusal.
            }
            throw error
          }
          this.assertLiveGuest(record, guest)
          transitionStage = 'complete'
          return 'applied'
        },
        () => this.flushPresentation(record),
        (category) => {
          reportFailure(
            transitionStage === 'engine-ready' ? bootstrapStage : transitionStage,
            category,
          )
          this.owner?.failed(
            guest.id,
            'Extension engine lifecycle control is unavailable. Close and reopen the view.',
          )
        },
      )
      guest.debugger.on('detach', () => {
        if (this.surfaces.get(view.id) === record && !guest.isDestroyed())
          this.owner?.failed(
            guest.id,
            'Extension engine lifecycle control was lost. Close and reopen the view.',
          )
      })
      if (record.admittedWork) record.lifecycle.setAdmittedWork(true)
      record.lifecycle.setVisible(record.visible)
    } catch {
      reportFailure(setupStage, 'refusal')
      this.owner?.failed(
        guest.id,
        'Extension engine lifecycle control is unavailable. Close and reopen the view.',
      )
      return true
    }
    guest.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    guest.setWindowOpenHandler(() => ({ action: 'deny' }))
    const denyNavigation = (event: Electron.Event): void => event.preventDefault()
    guest.on('will-navigate', denyNavigation)
    guest.on('will-frame-navigate', denyNavigation)
    guest.on('will-redirect', denyNavigation)
    guest.on('will-prevent-unload', (event) => event.preventDefault())
    guest.on('devtools-opened', () => guest.closeDevTools())
    guest.on('render-process-gone', () => this.owner?.failed(guest.id))
    guest.on('preload-error', () => {
      reportFailure('isolated-observer', 'refusal')
      this.owner?.failed(
        guest.id,
        'Extension isolated lifecycle observation is unavailable. Close and reopen the view.',
      )
    })
    guest.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) this.owner?.failed(guest.id)
    })
    guest.on('did-finish-load', () => this.reapplyWindow(owner))
    guest.once('destroyed', () => this.owner?.failed(guest.id))
    if (view.context?.surface === 'popup')
      guest.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'Escape') {
          event.preventDefault()
          void this.owner?.close(owner, view.id)
        }
      })
    reserveKeys(() => {
      void this.owner?.close(owner, view.id)
    })
    return true
  }

  /** Native window/guest visibility propagation invalidates earlier engine state. */
  private readonly foregroundObservers = new Set<() => void>()
  observeForeground(listener: () => void): () => void {
    this.foregroundObservers.add(listener)
    return () => {
      this.foregroundObservers.delete(listener)
    }
  }
  foreground(owner: RendererOwner): boolean {
    const contents = webContents.fromId(owner.id)
    const window =
      contents && !contents.isDestroyed()
        ? BrowserWindow.fromWebContents(contents)
        : undefined
    return (
      !!window &&
      !window.isDestroyed() &&
      window.isVisible() &&
      window.isFocused() &&
      !window.isMinimized()
    )
  }

  windowVisible(owner: RendererOwner): boolean {
    const contents = webContents.fromId(owner.id)
    const window =
      contents && !contents.isDestroyed()
        ? BrowserWindow.fromWebContents(contents)
        : undefined
    return (
      !!window && !window.isDestroyed() && window.isVisible() && !window.isMinimized()
    )
  }

  installWindowLifecycle(win: BrowserWindow, owner: () => RendererOwner): void {
    let pending: ReturnType<typeof setImmediate> | undefined
    const reapply = (): void => {
      if (pending) return
      pending = setImmediate(() => {
        pending = undefined
        this.reapplyWindow(owner())
      })
    }
    win.on('show', reapply)
    win.on('restore', reapply)
    win.on('focus', reapply)
    win.on('resize', reapply)
    const foreground = (): void => {
      this.owner?.foregroundChanged(owner())
      for (const listener of this.foregroundObservers) listener()
      sendRendererEvent(
        win.webContents,
        'extensions:foreground-changed',
        this.foreground(owner()),
      )
    }
    const foregroundEvents = [
      'show',
      'restore',
      'focus',
      'blur',
      'hide',
      'minimize',
    ] as const
    const events: Pick<EventEmitter, 'on' | 'removeListener'> = win
    for (const event of foregroundEvents) events.on(event, foreground)
    win.once('closed', () => {
      if (pending) clearImmediate(pending)
      win.removeListener('show', reapply)
      win.removeListener('restore', reapply)
      win.removeListener('focus', reapply)
      win.removeListener('resize', reapply)
      for (const event of foregroundEvents) events.removeListener(event, foreground)
    })
  }

  private reapplyWindow(owner: RendererOwner): void {
    for (const record of this.surfaces.values())
      if (record.owner?.id === owner.id && record.owner.generation === owner.generation)
        record.lifecycle?.setVisible(record.visible)
  }

  private assertLiveGuest(record: SurfaceRecord, guest: WebContents): void {
    if (
      this.surfaces.get(record.view.id) !== record ||
      record.guest !== guest ||
      guest.isDestroyed()
    )
      throw new Error('Extension view was closed')
  }

  private sendEngineCommand(
    record: SurfaceRecord,
    guest: WebContents,
    method: 'Target.getTargetInfo' | 'Page.enable' | 'Page.setWebLifecycleState',
    parameters?: { state: 'active' | 'frozen' },
  ): Promise<unknown> {
    this.assertLiveGuest(record, guest)
    return Promise.race([guest.debugger.sendCommand(method, parameters), record.revoked])
  }

  private async resyncEmbedderVisibility(
    record: SurfaceRecord,
    guest: WebContents,
  ): Promise<void> {
    this.assertLiveGuest(record, guest)
    const host = guest.hostWebContents
    if (!host || host.isDestroyed()) return
    const resync = host.executeJavaScript(`(() => {
      for (const element of document.querySelectorAll('webview')) {
        if (element.getAttribute('partition') !== ${JSON.stringify(record.view.partition)}) continue;
        const previous = element.style.visibility;
        element.style.visibility = 'hidden';
        void element.offsetHeight;
        element.style.visibility = previous;
      }
      return undefined;
    })()`)
    void resync.catch(() => undefined)
    await Promise.race([resync, record.revoked])
  }

  private async assertEngineTarget(
    record: SurfaceRecord,
    guest: WebContents,
  ): Promise<void> {
    this.assertLiveGuest(record, guest)
    const { targetInfo } = (await this.sendEngineCommand(
      record,
      guest,
      'Target.getTargetInfo',
    )) as {
      targetInfo: { targetId: string; type: string }
    }
    this.assertLiveGuest(record, guest)
    if (
      targetInfo.type !== 'webview' ||
      webContents.fromDevToolsTargetId(targetInfo.targetId)?.id !== guest.id
    )
      throw new Error('Extension engine target ownership changed')
  }

  send(guestId: number, reply: ExtensionReply): void {
    const guest = webContents.fromId(guestId)
    if (!guest || guest.isDestroyed()) return
    if (reply.kind === 'presentation') {
      const record = [...this.surfaces.values()].find((entry) => entry.guest === guest)
      if (!record) return
      record.presentation = reply
      this.flushPresentation(record)
    } else guest.send('extension-guest:reply', reply)
  }

  visibility(guestId: number, visible: boolean): void {
    const record = [...this.surfaces.values()].find(
      (entry) => entry.guest?.id === guestId,
    )
    if (!record || record.guest?.isDestroyed()) return
    record.visible = visible
    record.lifecycle?.setVisible(visible)
    if (
      !visible &&
      !record.admittedWork &&
      record.owner &&
      !this.windowVisible(record.owner)
    )
      record.withdrawActiveDrawing?.()
  }

  runnable(guestId: number, admitted: boolean): void {
    const record = [...this.surfaces.values()].find(
      (record) => record.guest?.id === guestId,
    )
    if (!record || record.guest?.isDestroyed()) return
    record.admittedWork = admitted
    record.lifecycle?.setAdmittedWork(admitted)
  }

  private flushPresentation(record: SurfaceRecord): void {
    if (
      this.surfaces.get(record.view.id) !== record ||
      !record.lifecycle?.isActive ||
      !record.presentation ||
      !record.guest ||
      record.guest.isDestroyed() ||
      record.guest.isCrashed()
    )
      return
    // Activation may finish after the renderer frame has gone away but before
    // WebContents destruction. A queued presentation belongs to that frame.
    const frame = record.guest.mainFrame
    if (frame.isDestroyed() || frame.detached) return
    frame.send('extension-guest:reply', record.presentation)
    record.presentation = undefined
  }

  destroy(viewId: string): Promise<void> {
    const pending = this.cleanups.get(viewId)
    if (pending) return pending
    const record = this.surfaces.get(viewId)
    if (!record) return Promise.resolve()
    this.surfaces.delete(viewId)
    record.revoke()
    record.settleEngine(new Error('Extension view was closed'))
    record.lifecycle?.dispose()
    record.presentation = undefined
    const guest = record.guest
    // Revocation above is synchronous. Native guest destruction must not reenter
    // the debugger/Chromium notification stack that reported a failed document.
    const destroyed = new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        if (!guest || guest.isDestroyed()) {
          resolve()
          return
        }
        const closed = (): void => resolve()
        guest.once('destroyed', closed)
        try {
          try {
            if (guest.debugger.isAttached()) guest.debugger.detach()
          } catch {
            // Detach refusal cannot veto closing a revoked guest.
          }
          if (!guest.isDestroyed()) guest.close({ waitForBeforeUnload: false })
        } catch (reason) {
          guest.removeListener('destroyed', closed)
          reject(
            reason instanceof Error
              ? reason
              : new Error('Native extension guest close failed', { cause: reason }),
          )
        }
      })
    })
    const cleanup = destroyed.then(async () => {
      record.session.protocol.unhandle('hvir-extension')
      record.session.off('will-download', record.denyDownload)
      await record.session.closeAllConnections()
      await record.session.clearStorageData()
      await record.session.clearCache()
      record.session.webRequest.onBeforeRequest(null)
    })
    this.cleanups.set(viewId, cleanup)
    void cleanup.then(
      () => this.cleanups.delete(viewId),
      () => undefined, // Uncertain teardown keeps its slot and rejected receipt.
    )
    return cleanup
  }

  async dispose(): Promise<void> {
    for (const id of [...this.surfaces.keys()]) void this.destroy(id)
    const settled = await Promise.allSettled([...this.cleanups.values()])
    const failures: unknown[] = []
    for (const result of settled)
      if (result.status === 'rejected') failures.push(result.reason as unknown)
    if (failures.length)
      throw new AggregateError(failures, 'Extension guest cleanup failed; restart hvir.')
  }

  private assetName(record: SurfaceRecord, url: string): string | undefined {
    if (this.surfaces.get(record.view.id) !== record) return undefined
    try {
      const parsed = new URL(url)
      if (
        parsed.protocol !== 'hvir-extension:' ||
        parsed.hostname !== record.view.id ||
        parsed.username ||
        parsed.password ||
        parsed.port ||
        parsed.search
      )
        return undefined
      const name = decodeURIComponent(parsed.pathname.slice(1))
      return record.revision.files.has(name) ? name : undefined
    } catch {
      return undefined
    }
  }
}

function contentType(name: string): string {
  const extension = name.split('.').at(-1)?.toLowerCase()
  return (
    (
      {
        html: 'text/html; charset=utf-8',
        js: 'text/javascript; charset=utf-8',
        mjs: 'text/javascript; charset=utf-8',
        css: 'text/css; charset=utf-8',
        json: 'application/json',
        svg: 'image/svg+xml',
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        woff2: 'font/woff2',
      } as Record<string, string>
    )[extension ?? ''] ?? 'application/octet-stream'
  )
}
