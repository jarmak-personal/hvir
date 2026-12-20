import type { Disposer, TerminalClipboardImagePasteResult } from '../../../shared'
import {
  nativeTerminalTypographyChanged,
  nativeTerminalAppearanceEquals,
  type NativeTerminalAppearance,
} from '../../../shared/native-terminal-appearance'
import {
  NativeTerminalRetained,
  type NativeTerminalRetainedPort,
} from './native-terminal-retained'
import { NativeTerminalLinks } from './native-terminal-links'
import type {
  NativeTerminalLinkIntent,
  NativeTerminalLinkCapture,
  NativeTerminalLinkActivation,
} from '../../../shared/native-terminal-link'
import { NativeTerminalSelection } from './native-terminal-selection'
import { writeApplicationClipboard } from './terminal-clipboard'
import { resolveTerminalFilePaste } from './terminal-file-paste'
import type {
  NativeTerminalSelectionRequest,
  NativeTerminalSelectionReadRequest,
  NativeTerminalSelectionResponse,
} from '../../../shared/native-terminal-selection'
import { NativeTerminalPaneEffects } from './native-terminal-pane-effects'
import type { NativeTerminalProductEvent } from '../../../shared/native-terminal-effects'
import type { TerminalEvent, TerminalLinkActivation } from './terminal-pane'
import type {
  NativeTerminalInputOperation,
  NativeTerminalInputCompletion,
} from '../../../shared/native-terminal-input'
import { NativeTerminalDomInput } from './native-terminal-dom-input'
import type { NativeTerminalPresentationApi } from '../../../shared/native-terminal-presentation'
import {
  NativeTerminalSurface,
  type NativeTerminalSurfacePort,
} from './native-terminal-surface'
import type { TerminalPane, TerminalPresentation } from './terminal-pane'

interface NativePanePort extends NativeTerminalSurfacePort {
  appearance(viewId: string, appearance: NativeTerminalAppearance): Promise<boolean>
  attach(sessionId: string): Promise<{
    viewId: string
    instanceId?: string
    inputUnavailable?: boolean
    title?: { title: string; eventSerial: number }
  }>
  input(request: {
    viewId: string
    input: NativeTerminalInputOperation
  }): Promise<NativeTerminalInputCompletion>
  clipboardPaste(sessionId: string, fallback: string): void
  pasteClipboardImage?(
    sessionId: string,
    requestId: string,
  ): Promise<TerminalClipboardImagePasteResult>
  cancelPasteClipboardImage?(requestId: string): void
  selection(
    request: NativeTerminalSelectionRequest,
  ): Promise<NativeTerminalSelectionResponse>
  readSelection(
    request: NativeTerminalSelectionReadRequest,
  ): Promise<NativeTerminalSelectionResponse>
  link(request: NativeTerminalLinkIntent): Promise<NativeTerminalLinkCapture>
  readLink(
    viewId: string,
    requestId: string,
  ): Promise<NativeTerminalLinkActivation | undefined>
  cancelSelection(viewId: string, requestId: string): void
  resolveFilePaste?(
    file: File | undefined,
  ): string | undefined | Promise<string | undefined>
  metadata?(
    id: string,
  ): Promise<import('../../../shared/native-terminal-effects').NativeTerminalMetadata>
  query?: NativeTerminalRetainedPort['invoke']
  cancelQuery?: NativeTerminalRetainedPort['cancel']
  queryUpdates?: NativeTerminalRetainedPort['updates']
  effects?(listener: (effect: NativeTerminalProductEvent) => void): () => void
}

/** Retains one DOM/presentation surface without a renderer parser or output mirror. */
export class NativeTerminalPane implements TerminalPane {
  private readonly element = document.createElement('div')
  private readonly notice = document.createElement('div')
  private readonly inputListeners = new Set<(text: string) => void>()
  private surface?: NativeTerminalSurface
  private presentation: TerminalPresentation = 'hidden'
  private disposed = false
  private binding = false
  private viewId?: string
  private surfaceReady = false
  private inputReady = false
  private inputAllowed = true
  private inputRevision = 0
  private appearance?: NativeTerminalAppearance
  private appearanceApplied?: NativeTerminalAppearance
  private appearanceWork?: Promise<void>
  private appearanceBlocksInput = false
  private sessionId?: string
  private readonly effectEvents = new NativeTerminalPaneEffects(() => ({
    sessionId: this.sessionId,
    instanceId: this.instanceId,
    disposed: this.disposed,
  }))
  private instanceId?: string
  private readonly stopEffects?: () => void
  readonly retained?: NativeTerminalRetained
  private readonly input: NativeTerminalDomInput
  private readonly links: NativeTerminalLinks
  private readonly linkListeners = new Set<(link: TerminalLinkActivation) => void>()
  private readonly selectionOwner: NativeTerminalSelection
  private readonly activeImagePastes = new Set<() => void>()
  private nextImagePasteRequest = 0
  get selection() {
    return this.selectionOwner.capability
  }

  constructor(
    private readonly api: NativeTerminalPresentationApi,
    private readonly port: NativePanePort,
  ) {
    if (port.query && port.cancelQuery && port.queryUpdates) {
      this.retained = new NativeTerminalRetained({
        view: () =>
          !this.disposed && this.inputReady && this.presentation === 'visible'
            ? this.viewId
            : undefined,
        invoke: port.query,
        cancel: port.cancelQuery,
        updates: port.queryUpdates,
      })
    }
    this.stopEffects = this.port.effects?.((effect) => {
      if ('effects' in effect) this.effectEvents.acceptBatch(effect)
      else this.effectEvents.accept(effect)
    })
    this.element.className = 'terminal-engine-host native-terminal-pane'
    this.element.style.cssText =
      'position:relative;width:100%;height:100%;overflow:hidden'
    if (typeof __HVIR_SMOKE_BUILD__ !== 'undefined' && __HVIR_SMOKE_BUILD__)
      Object.defineProperty(this.element, '__hvirNativeTerminalAppearance', {
        get: () =>
          this.appearance && {
            ...this.appearance,
            visible: this.presentation === 'visible',
            inputReady: this.inputReady,
            viewId: this.viewId,
            applied:
              !this.appearanceBlocksInput && !this.appearanceWork && this.inputReady,
          },
      })
    this.element.setAttribute('role', 'textbox')
    this.element.setAttribute('aria-label', 'Terminal')
    this.element.setAttribute('aria-multiline', 'true')
    this.notice.style.cssText =
      'position:absolute;top:2px;left:4px;right:4px;z-index:2;font-size:10px;pointer-events:none'
    this.notice.setAttribute('role', 'status')
    this.element.appendChild(this.notice)
    this.selectionOwner = new NativeTerminalSelection({
      view: () =>
        !this.disposed && this.inputReady && this.presentation === 'visible'
          ? this.viewId
          : undefined,
      perform: (action, requestId, signal) =>
        this.input.selection(action, requestId, signal),
      readSelection: (viewId, requestId) =>
        this.port.readSelection({ viewId, requestId }),
      cancel: (viewId, requestId) => this.port.cancelSelection(viewId, requestId),
    })
    this.links = new NativeTerminalLinks({
      view: () =>
        !this.disposed && this.inputReady && this.presentation === 'visible'
          ? this.viewId
          : undefined,
      capture: (request) => this.port.link(request),
      read: (viewId, requestId) => this.port.readLink(viewId, requestId),
      cancel: (viewId, requestId) => this.port.cancelSelection(viewId, requestId),
      activate: (link) => {
        if (link.kind === 'external-http')
          window.open(link.target, '_blank', 'noopener,noreferrer')
        else
          for (const listener of this.linkListeners)
            listener({
              kind: link.kind,
              target: link.target,
              workspaceRoot: link.workspaceRoot,
            })
      },
      refused: () => {
        this.notice.textContent = 'Could not open the terminal link'
      },
    })
    this.input = new NativeTerminalDomInput(this.element, {
      input: (input) => {
        if (!this.viewId) return Promise.reject(new Error('native-pane-unbound'))
        return this.port.input({ viewId: this.viewId, input })
      },
      selection: (action, requestId) => {
        if (!this.viewId) return Promise.reject(new Error('native-pane-unbound'))
        return this.port.selection({
          viewId: this.viewId,
          action,
          ...(requestId ? { requestId } : {}),
        })
      },
      activateLink: (x, y) => this.links.begin(x, y),
      copySelection: () => this.selectionOwner.copy(writeApplicationClipboard),
      resolveFilePaste: (file) => this.port.resolveFilePaste?.(file),
      clipboardPaste: (fallback) => {
        if (this.sessionId) this.port.clipboardPaste(this.sessionId, fallback)
      },
      accepted: (text) => {
        for (const listener of this.inputListeners) listener(text)
      },
      failed: (message) => this.fail(message),
      refused: (message) => {
        this.notice.textContent = message
      },
    })
  }
  mount(container: HTMLElement): void {
    if (this.disposed) throw new Error('native-pane-closed')
    container.appendChild(this.element)
  }
  reparent(container: HTMLElement): void {
    this.setPresentation('hidden')
    container.appendChild(this.element)
  }
  setPresentation(presentation: TerminalPresentation): void {
    this.presentation = presentation
    if (presentation === 'hidden') {
      this.cancelActiveImagePastes()
      this.retained?.revoke()
      this.selectionOwner.revoke()
      this.links.revoke()
      this.surfaceReady = false
      this.inputReady = false
      this.input.setReady(false)
      this.inputRevision++
    }
    this.input.setEnabled(presentation === 'visible' && this.inputAllowed)
    this.surface?.setPresentation(presentation)
  }
  setInputAllowed(allowed: boolean): void {
    if (this.disposed || this.inputAllowed === allowed) return
    this.inputAllowed = allowed
    if (!allowed) {
      this.cancelActiveImagePastes()
      this.inputReady = false
      this.input.setReady(false)
    }
    this.input.setEnabled(this.presentation === 'visible' && this.inputAllowed)
    if (
      allowed &&
      this.presentation === 'visible' &&
      this.surfaceReady &&
      !this.appearanceBlocksInput
    ) {
      this.inputReady = true
      this.input.setReady(true)
    }
  }
  viewport(): {
    width: number
    height: number
    backingScale: number
    appearance?: NativeTerminalAppearance
  } {
    const bounds = this.element.getBoundingClientRect()
    const backingScale = window.devicePixelRatio
    // Sessions borrows the surface only after the PTY starts. A hidden workspace
    // has no layout yet. Use a provisional 640×384 CSS pixel extent until
    // the first visible layout supplies measured dimensions to the same view.
    const hidden =
      this.presentation === 'hidden' && bounds.width === 0 && bounds.height === 0
    const width = Math.round((hidden ? 80 * 8 : bounds.width) * backingScale)
    const height = Math.round((hidden ? 24 * 16 : bounds.height) * backingScale)
    if (
      !Number.isFinite(backingScale) ||
      backingScale < 1 ||
      backingScale > 4 ||
      width < 32 ||
      height < 32 ||
      width > 8192 ||
      height > 8192
    )
      throw new Error('Native terminal requires a measurable visible pane')
    return {
      width,
      height,
      backingScale,
      ...(this.appearance ? { appearance: this.appearance } : {}),
    }
  }
  async bind(sessionId: string): Promise<void> {
    if (this.disposed || this.binding || this.viewId)
      throw new Error('native-pane-bind-stale')
    this.binding = true
    this.effectEvents.beginBootstrap(sessionId)
    try {
      const { viewId, instanceId, inputUnavailable, title } =
        await this.port.attach(sessionId)
      if (this.disposed) {
        await this.port.detach(viewId)
        return
      }
      this.instanceId = instanceId
      this.viewId = viewId
      this.sessionId = sessionId
      this.effectEvents.restoreTitle(title)
      let semanticSnapshot:
        | import('../../../shared/native-terminal-effects').NativeTerminalSemanticSnapshot
        | undefined
      if (this.port.metadata && instanceId) {
        const metadata = await this.port.metadata(sessionId)
        if (this.disposed) {
          this.viewId = undefined
          await this.port.detach(viewId)
          return
        }
        if (this.viewId !== viewId || metadata.instanceId !== instanceId)
          throw new Error('native-pane-binding-stale')
        this.effectEvents.restoreTitle(metadata.title)
        semanticSnapshot = metadata.semanticSnapshot
      }
      this.effectEvents.restoreSemantics(semanticSnapshot)
      if (inputUnavailable)
        this.fail('Native input unavailable; terminal output remains visible')
      await this.applyAppearance()
      if (this.disposed || this.viewId !== viewId) {
        this.viewId = undefined
        await this.port.detach(viewId)
        return
      }
      this.surface = new NativeTerminalSurface(viewId, this.api, {
        demand: (id) => this.port.demand(id),
        detach: (id) => this.port.detach(id),
        update: async (id, geometry) => {
          const revision = ++this.inputRevision
          this.surfaceReady = false
          this.inputReady = false
          this.input.setReady(false)
          await this.applyAppearance()
          // Detach owns teardown once the pane closes, even during an appearance wait.
          if (this.disposed) return
          await this.port.update(id, geometry)
          if (!this.disposed && revision === this.inputRevision) {
            this.appearanceBlocksInput = false
            this.surfaceReady = geometry.visible && this.presentation === 'visible'
            this.inputReady = this.surfaceReady && this.inputAllowed
            this.input.setReady(this.inputReady)
          }
        },
      })
      this.surface.mount(this.element)
      this.surface.setPresentation(this.presentation)
    } catch (error) {
      if (this.viewId && !this.surface) {
        const view = this.viewId
        this.viewId = undefined
        try {
          await this.port.detach(view)
        } catch (cleanup) {
          throw new AggregateError(
            [error, cleanup],
            'Native terminal binding cleanup failed',
            { cause: cleanup },
          )
        }
      }
      this.fail('Native terminal unavailable')
      throw error
    } finally {
      this.binding = false
    }
  }
  setAppearance(appearance: NativeTerminalAppearance): void {
    if (this.disposed || nativeTerminalAppearanceEquals(this.appearance, appearance))
      return
    if (nativeTerminalTypographyChanged(this.appearance, appearance)) {
      this.appearanceBlocksInput = true
      this.inputReady = false
      this.input.setReady(false)
      this.inputRevision++
      this.selectionOwner.revoke()
      this.links.revoke()
    }
    this.appearance = appearance
    if (this.viewId)
      void this.applyAppearance().catch(() => this.fail('Native appearance unavailable'))
  }
  private applyAppearance(): Promise<void> {
    if (this.appearanceWork) return this.appearanceWork
    if (
      this.disposed ||
      !this.viewId ||
      !this.appearance ||
      this.appearance === this.appearanceApplied
    )
      return Promise.resolve()
    const applying = (async () => {
      while (
        !this.disposed &&
        this.viewId &&
        this.appearance !== this.appearanceApplied
      ) {
        const appearance = this.appearance
        if (!appearance) return
        const viewId = this.viewId
        const revision = this.inputRevision
        const ready = await this.port.appearance(viewId, appearance)
        if (this.disposed || this.viewId !== viewId) return
        this.appearanceApplied = appearance
        if (
          ready &&
          this.appearanceBlocksInput &&
          this.appearance === appearance &&
          this.surface &&
          revision === this.inputRevision
        ) {
          this.appearanceBlocksInput = false
          this.inputReady =
            this.surfaceReady && this.presentation === 'visible' && this.inputAllowed
          this.input.setReady(this.inputReady)
        }
      }
    })()
    const work: Promise<void> = applying.then(
      () => {
        if (this.appearanceWork === work) this.appearanceWork = undefined
        // A new snapshot can arrive between the final loop check and settlement.
        if (!this.disposed && this.appearance !== this.appearanceApplied)
          return this.applyAppearance()
      },
      (error: unknown) => {
        if (this.appearanceWork === work) this.appearanceWork = undefined
        throw error
      },
    )
    this.appearanceWork = work
    return work
  }
  paste(data: string): void {
    if (!this.inputAllowed) return
    this.input.pasteText(data)
  }
  pasteClipboardImage(signal?: AbortSignal): Promise<TerminalClipboardImagePasteResult> {
    if (this.disposed || !this.inputAllowed || !this.sessionId || signal?.aborted) {
      return Promise.resolve('target-changed')
    }
    if (!this.port.pasteClipboardImage) return Promise.resolve('no-image')
    const sessionId = this.sessionId
    const requestId = `img-${++this.nextImagePasteRequest}-${Math.random().toString(36).slice(2, 10)}`
    let cancelled = false
    const cancel = (): void => {
      if (cancelled) return
      cancelled = true
      this.port.cancelPasteClipboardImage?.(requestId)
    }
    this.activeImagePastes.add(cancel)
    signal?.addEventListener('abort', cancel, { once: true })
    return this.port
      .pasteClipboardImage(sessionId, requestId)
      .then((result) => (cancelled ? 'target-changed' : result))
      .finally(() => {
        signal?.removeEventListener('abort', cancel)
        this.activeImagePastes.delete(cancel)
      })
  }
  setReadonly(): void {
    this.cancelActiveImagePastes()
    this.selectionOwner.revoke()
    this.links.revoke()
    this.input.setReadonly()
    this.element.setAttribute('aria-readonly', 'true')
  }
  onInput(listener: (text: string) => void): () => void {
    this.inputListeners.add(listener)
    return () => this.inputListeners.delete(listener)
  }
  onLink(listener: (link: TerminalLinkActivation) => void): () => void {
    this.linkListeners.add(listener)
    return () => this.linkListeners.delete(listener)
  }
  onEffect(listener: (event: TerminalEvent) => void): () => void {
    return this.effectEvents.subscribe(listener)
  }
  focus(): void {
    if (!this.disposed) this.input.focus()
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelActiveImagePastes()
    this.retained?.dispose()
    this.selectionOwner.revoke()
    this.links.revoke()
    // Logical occlusion stops demand now; physical input/resource cleanup may wait.
    this.surface?.setPresentation('hidden')
    this.inputListeners.clear()
    this.linkListeners.clear()
    this.stopEffects?.()
    this.effectEvents.clear()
    void this.input.dispose().finally(() => this.surface?.dispose())
    this.element.remove()
  }
  private cancelActiveImagePastes(): void {
    for (const cancel of [...this.activeImagePastes]) cancel()
    this.activeImagePastes.clear()
  }
  private fail(message: string): void {
    this.setReadonly()
    this.notice.textContent = message
  }
}

type NativeEffectListener = (effect: NativeTerminalProductEvent) => void
const nativeEffectListeners = new Set<NativeEffectListener>()
let stopNativeEffects: Disposer | undefined

function subscribeToNativeEffects(listener: NativeEffectListener): () => void {
  // Transfer each envelope across the isolated bridge once per document.
  stopNativeEffects ??= window.hvir.on('native-terminal:effect', (effect) => {
    for (const receive of [...nativeEffectListeners]) {
      if (!nativeEffectListeners.has(receive)) continue
      try {
        receive(effect)
      } catch (error) {
        globalThis.reportError(error)
      }
    }
  })
  nativeEffectListeners.add(listener)
  return () => {
    if (nativeEffectListeners.delete(listener) && !nativeEffectListeners.size) {
      void stopNativeEffects?.()
      stopNativeEffects = undefined
    }
  }
}

export function createNativeTerminalPane(): NativeTerminalPane {
  return new NativeTerminalPane(window.hvir.nativeTerminalPresentation, {
    appearance: (viewId, appearance) =>
      window.hvir.invoke('native-terminal:appearance', { viewId, appearance }),
    metadata: (id) => window.hvir.invoke('native-terminal:metadata', { id }),
    query: (request) => window.hvir.invoke('native-terminal:query', request),
    cancelQuery: (viewId, requestId) =>
      window.hvir.send('native-terminal:query-cancel', { viewId, requestId }),
    queryUpdates: (listener) => window.hvir.on('native-terminal:query-update', listener),
    effects: subscribeToNativeEffects,
    attach: (id) => window.hvir.invoke('native-terminal:attach', { id }),
    update: (viewId, geometry) =>
      window.hvir.invoke('native-terminal:update', { viewId, ...geometry }),
    demand: async (viewId) => {
      await window.hvir.invoke('native-terminal:demand', { viewId })
    },
    detach: (viewId) => window.hvir.invoke('native-terminal:detach', { viewId }),
    input: (request) => window.hvir.invoke('native-terminal:input', request),
    selection: (request) => window.hvir.invoke('native-terminal:selection', request),
    link: (request) => window.hvir.invoke('native-terminal:link', request),
    readLink: (viewId, requestId) =>
      window.hvir.invoke('native-terminal:link-read', { viewId, requestId }),
    readSelection: (request) =>
      window.hvir.invoke('native-terminal:selection-read', request),
    cancelSelection: (viewId, requestId) =>
      window.hvir.send('native-terminal:selection-cancel', { viewId, requestId }),
    resolveFilePaste: (file) => resolveTerminalFilePaste(window.hvir, file),
    clipboardPaste: (id, fallbackData) =>
      window.hvir.send('terminal:paste-image', { id, fallbackData }),
    pasteClipboardImage: (id, requestId) =>
      window.hvir.invoke('terminal:paste-clipboard-image', { id, requestId }),
    cancelPasteClipboardImage: (requestId) =>
      window.hvir.send('terminal:paste-clipboard-image-cancel', { requestId }),
  })
}
