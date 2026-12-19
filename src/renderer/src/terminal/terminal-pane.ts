import type {
  Disposer,
  HostPath,
  TerminalClipboardImagePasteResult,
} from '../../../shared'
import type { TerminalRetainedQueryCapability } from './terminal-retained-query'
export type {
  TerminalRetainedQueryCapability,
  TerminalRetainedQuery,
  TerminalRetainedOccurrence,
  TerminalRetainedQuerySnapshot,
} from './terminal-retained-query'
export interface TerminalColorTheme {
  readonly background: string
  readonly foreground: string
  readonly cursor: string
  readonly cursorText: string
  readonly selectionBackground: string
  readonly selectionForeground: string
  readonly black: string
  readonly red: string
  readonly green: string
  readonly yellow: string
  readonly blue: string
  readonly magenta: string
  readonly cyan: string
  readonly white: string
  readonly brightBlack: string
  readonly brightRed: string
  readonly brightGreen: string
  readonly brightYellow: string
  readonly brightBlue: string
  readonly brightMagenta: string
  readonly brightCyan: string
  readonly brightWhite: string
}

export interface TerminalTypography {
  readonly fontFamily: string
  readonly fontSize: number
}

export type TerminalCursorShape = 'block' | 'hollow-block' | 'bar' | 'underline'
export type TerminalCursorBlinkPolicy = 'terminal' | 'blinking' | 'steady'

/** Engine-neutral local defaults; parser-owned application requests remain authoritative. */
export interface TerminalCursorDefaults {
  readonly shape: TerminalCursorShape
  readonly blink: TerminalCursorBlinkPolicy
}

export type TerminalPresentation = 'visible' | 'hidden'

export type TerminalEventScreen = 'normal' | 'alternate'

export interface TerminalEventProvenance {
  readonly id: number
  readonly boundaryId?: string
  readonly screen: TerminalEventScreen
  readonly row: number
  readonly column: number
}

export interface TerminalEventLocation {
  readonly screen: TerminalEventScreen
  readonly row: number
  readonly column: number
}

export type TerminalSemanticAction =
  | 'fresh-line'
  | 'fresh-line-new-prompt'
  | 'new-command'
  | 'prompt-start'
  | 'end-prompt-start-input'
  | 'end-prompt-start-input-terminate-eol'
  | 'end-input-start-output'
  | 'end-command'

export type TerminalProgressState = 'remove' | 'set' | 'error' | 'indeterminate' | 'pause'

export type TerminalNotificationSource = 'osc-9' | 'osc-777'

export type TerminalPaletteTarget =
  | { readonly kind: 'palette'; readonly index: number }
  | {
      readonly kind: 'special'
      readonly name: 'bold' | 'underline' | 'blink' | 'reverse' | 'italic'
    }
  | {
      readonly kind: 'dynamic'
      readonly name:
        | 'foreground'
        | 'background'
        | 'cursor'
        | 'pointer-foreground'
        | 'pointer-background'
        | 'tektronix-foreground'
        | 'tektronix-background'
        | 'highlight-background'
        | 'tektronix-cursor'
        | 'highlight-foreground'
    }

export interface TerminalEventColor {
  readonly r: number
  readonly g: number
  readonly b: number
}

export type TerminalPaletteRequest =
  | {
      readonly type: 'set'
      readonly target: TerminalPaletteTarget
      readonly color: TerminalEventColor
    }
  | { readonly type: 'query'; readonly target: TerminalPaletteTarget }
  | { readonly type: 'reset'; readonly target: TerminalPaletteTarget }
  | { readonly type: 'reset-palette' }
  | { readonly type: 'reset-special' }

/** Closed, engine-neutral events produced by the terminal parser/state owner. */
export type TerminalEvent =
  | { readonly type: 'title'; readonly title: string }
  | { readonly type: 'working-directory'; readonly uri: string }
  | { readonly type: 'bell' }
  | { readonly type: 'semantic-gap'; readonly controlCutoff?: number }
  | {
      readonly type: 'notification'
      readonly source: TerminalNotificationSource
      readonly title: string
      readonly body: string
    }
  | {
      readonly type: 'progress'
      readonly state: TerminalProgressState
      readonly progress?: number
    }
  | {
      readonly type: 'semantic'
      readonly action: TerminalSemanticAction
      readonly options: string
      readonly provenance: TerminalEventProvenance
    }
  | {
      readonly type: 'palette'
      readonly operation: number
      readonly request: TerminalPaletteRequest
    }
  | {
      readonly type: 'clipboard'
      readonly operation: 'read'
      readonly selection: string
    }
  | {
      readonly type: 'clipboard'
      readonly operation: 'write'
      readonly selection: string
      readonly data: string
    }

export type TerminalLinkActivation = { readonly workspaceRoot?: HostPath } & (
  | { readonly kind: 'file'; readonly target: string }
  | { readonly kind: 'loopback-http'; readonly target: string }
)

/** Async selection capability; engine text stays at the command-time owner. */
export interface TerminalSelectionCapability {
  status(signal?: AbortSignal): Promise<{ hasSelection: boolean }>
  read(signal?: AbortSignal): Promise<string | undefined>
  selectAll(signal?: AbortSignal): Promise<void>
  clear(signal?: AbortSignal): Promise<void>
  reset(signal?: AbortSignal): Promise<void>
}

/** Retained terminal surface. The PTY and parser stay with their process owners. */
export interface TerminalPane {
  setAppearance(
    appearance: import('../../../shared/native-terminal-appearance').NativeTerminalAppearance,
  ): void
  readonly retained?: TerminalRetainedQueryCapability
  readonly selection: TerminalSelectionCapability
  paste(data: string): void
  pasteClipboardImage?(signal?: AbortSignal): Promise<TerminalClipboardImagePasteResult>
  mount(container: HTMLElement): void
  reparent(container: HTMLElement): void
  setPresentation(presentation: TerminalPresentation): void
  focus(): void
  dispose(): void
  viewport(): {
    width: number
    height: number
    backingScale: number
    appearance?: import('../../../shared/native-terminal-appearance').NativeTerminalAppearance
  }
  bind(sessionId: string): Promise<void>
  setInputAllowed?(allowed: boolean): void
  setReadonly(): void
  onInput(listener: (text: string) => void): Disposer
  onLink?(listener: (link: TerminalLinkActivation) => void): Disposer
  onEffect?(listener: (event: TerminalEvent) => void): Disposer
}
