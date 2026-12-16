import { vi } from 'vitest'
import type {
  TerminalRetainedQueryCapability,
  TerminalRetainedOccurrence,
} from '../../src/renderer/src/terminal/terminal-pane'

export interface TerminalRetainedBufferRange {
  /** Opaque occurrence identity scoped to one query; coordinates are never identity. */
  readonly id: number
  /** First-materialization endpoints; resolve through the query before using coordinates. */
  readonly start: Readonly<{ row: number; column: number }>
  readonly end: Readonly<{ row: number; column: number }>
}

/** One pane-owned live query with finite result updates and authenticated ranges. */
export interface TerminalRetainedBufferSearch {
  readonly query: string
  readonly caseSensitive: boolean
  readonly matches: readonly TerminalRetainedBufferRange[]
  readonly pending: boolean
  /** Revoked by reflow/reset; an engine unable to preserve identity must set this. */
  readonly invalidated: boolean
  /** Query-owned subscription, revoked with the result. */
  onUpdate(listener: () => void): () => void
  /** Resolve current coordinates, or fail after overwrite/eviction/revocation. */
  resolve(match: TerminalRetainedBufferRange): TerminalRetainedBufferRange | undefined
  clearReveal(): void
  /** Reveal a current match without mutating terminal selection. */
  reveal(match: TerminalRetainedBufferRange): boolean
  /** Extract exact plain text, or fail closed for stale/foreign ranges. */
  extract(match: TerminalRetainedBufferRange): string | undefined
  dispose(): void
}

export type SearchBuffer = (
  text: string,
  options: { caseSensitive: boolean; signal?: AbortSignal },
) => Promise<TerminalRetainedBufferSearch>
export function retainedFixture(search: SearchBuffer): TerminalRetainedQueryCapability {
  return {
    cancelSearch: vi.fn(),
    cancelExtraction: vi.fn(),
    activeScreen: () => Promise.resolve('normal' as const),
    resolveBoundary: vi.fn(),
    revealBoundary: vi.fn(),
    readRange: vi.fn(),
    async search(text, options) {
      const result = await search(text, options)
      if (options.signal?.aborted) {
        result.dispose()
        options.signal.throwIfAborted()
      }
      let revision = 0
      const entries = new WeakMap<
        TerminalRetainedOccurrence,
        TerminalRetainedBufferRange
      >()
      return {
        snapshot: () => ({
          revision,
          matchCount: result.matches.length,
          initialComplete: true,
          pending: result.pending,
          invalidated: result.invalidated,
        }),
        onUpdate(listener) {
          return result.onUpdate(() => {
            revision++
            listener()
          })
        },
        at(index) {
          const range = result.matches[index]
          if (!range) return Promise.resolve(undefined)
          const item = { id: String(range.id) }
          entries.set(item, range)
          return Promise.resolve(item)
        },
        resolve(item) {
          const range = entries.get(item)
          if (!range || !result.resolve(range)) return Promise.resolve(undefined)
          const index = result.matches.findIndex((m) => m.id === range.id)
          return Promise.resolve(index < 0 ? undefined : { index })
        },
        reveal(item) {
          const range = entries.get(item)
          return Promise.resolve(!!range && result.reveal(range))
        },
        read(item) {
          const range = entries.get(item)
          return Promise.resolve(range ? result.extract(range) : undefined)
        },
        clearReveal: () => result.clearReveal(),
        dispose: () => result.dispose(),
      }
    },
  }
}
