import type { Disposer } from '../../../shared'
import type {
  TerminalEventLocation,
  TerminalEventProvenance,
  TerminalEventScreen,
} from './terminal-pane'

export interface TerminalRetainedOccurrence {
  readonly id: string
}
export interface TerminalRetainedQuerySnapshot {
  readonly revision: number
  readonly matchCount: number
  readonly pending: boolean
  readonly invalidated: boolean
  readonly unavailable?: true
  /** Sticky completion of the finite initial pass, independent of later streaming work. */
  readonly initialComplete?: boolean
}
export interface TerminalRetainedQuery {
  snapshot(): TerminalRetainedQuerySnapshot
  onUpdate(listener: () => void): Disposer
  at(index: number, signal?: AbortSignal): Promise<TerminalRetainedOccurrence | undefined>
  resolve(
    occurrence: TerminalRetainedOccurrence,
    signal?: AbortSignal,
  ): Promise<{ index: number } | undefined>
  reveal(occurrence: TerminalRetainedOccurrence, signal?: AbortSignal): Promise<boolean>
  read(
    occurrence: TerminalRetainedOccurrence,
    signal?: AbortSignal,
  ): Promise<string | undefined>
  clearReveal(): void
  dispose(): void
}
export interface TerminalRetainedQueryCapability {
  search(
    text: string,
    options: { caseSensitive: boolean; signal?: AbortSignal },
  ): Promise<TerminalRetainedQuery>
  cancelSearch(): void
  activeScreen(signal?: AbortSignal): Promise<TerminalEventScreen>
  resolveBoundary(
    boundary: TerminalEventProvenance,
    signal?: AbortSignal,
  ): Promise<TerminalEventLocation | undefined>
  revealBoundary(
    boundary: TerminalEventProvenance,
    signal?: AbortSignal,
  ): Promise<boolean>
  readRange(
    start: TerminalEventProvenance,
    end?: TerminalEventProvenance,
    signal?: AbortSignal,
  ): Promise<string>
  cancelExtraction(): void
}
