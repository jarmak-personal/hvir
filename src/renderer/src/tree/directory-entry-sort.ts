import type { DirEntry } from '../../../shared'

const fileNameCollator = new Intl.Collator(undefined, { numeric: true })

export const SYNC_DIRECTORY_SORT_LIMIT = 256
const DEFAULT_MAX_COMPARISONS_PER_SLICE = 1024
const DEFAULT_MAX_SLICE_MS = 4
const SLICE_TIME_CHECK_MASK = 63

export interface ChunkedSortOptions {
  readonly isCancelled?: () => boolean
  readonly maxComparisonsPerSlice?: number
  readonly maxSliceMs?: number
  readonly now?: () => number
  readonly yieldSlice?: () => Promise<void>
}

export function compareDirectoryEntryNames(left: string, right: string): number {
  return fileNameCollator.compare(left, right) || left.localeCompare(right)
}

export function compareDirectoryEntries(left: DirEntry, right: DirEntry): number {
  const leftDirectoryLike = left.type === 'dir' || left.type === 'symlink'
  const rightDirectoryLike = right.type === 'dir' || right.type === 'symlink'
  const typeOrder = Number(rightDirectoryLike) - Number(leftDirectoryLike)
  if (typeOrder !== 0) return typeOrder

  return compareDirectoryEntryNames(left.name, right.name)
}

export function sortDirectoryEntriesSync(
  entries: readonly DirEntry[],
): readonly DirEntry[] {
  return [...entries].sort(compareDirectoryEntries)
}

/**
 * Stable bottom-up merge sort that bounds synchronous main-thread work per slice
 * for wide directories while preserving exact `compareDirectoryEntries` order.
 * Returns `undefined` when cancelled before completion.
 */
export async function sortDirectoryEntriesChunked(
  entries: readonly DirEntry[],
  options: ChunkedSortOptions = {},
): Promise<readonly DirEntry[] | undefined> {
  const {
    isCancelled = () => false,
    maxComparisonsPerSlice = DEFAULT_MAX_COMPARISONS_PER_SLICE,
    maxSliceMs = DEFAULT_MAX_SLICE_MS,
    now = defaultNow,
    yieldSlice = defaultYieldSlice,
  } = options

  if (isCancelled()) return undefined
  const length = entries.length
  if (length <= SYNC_DIRECTORY_SORT_LIMIT) {
    return sortDirectoryEntriesSync(entries)
  }

  let source: DirEntry[] = [...entries]
  let scratch: DirEntry[] = new Array<DirEntry>(length)
  let sliceComparisons = 0
  let sliceStart = now()

  for (let width = 1; width < length; width *= 2) {
    for (let left = 0; left < length; left += width * 2) {
      const mid = Math.min(left + width, length)
      const right = Math.min(left + width * 2, length)
      let leftIndex = left
      let rightIndex = mid
      let outIndex = left

      while (leftIndex < mid && rightIndex < right) {
        const leftEntry = source[leftIndex]!
        const rightEntry = source[rightIndex]!
        if (compareDirectoryEntries(leftEntry, rightEntry) <= 0) {
          scratch[outIndex++] = leftEntry
          leftIndex += 1
        } else {
          scratch[outIndex++] = rightEntry
          rightIndex += 1
        }
        sliceComparisons += 1
        if (
          sliceComparisons >= maxComparisonsPerSlice ||
          ((sliceComparisons & SLICE_TIME_CHECK_MASK) === 0 &&
            now() - sliceStart >= maxSliceMs)
        ) {
          await yieldSlice()
          if (isCancelled()) return undefined
          sliceComparisons = 0
          sliceStart = now()
        }
      }

      while (leftIndex < mid) {
        scratch[outIndex++] = source[leftIndex++]!
      }
      while (rightIndex < right) {
        scratch[outIndex++] = source[rightIndex++]!
      }
    }

    const previous = source
    source = scratch
    scratch = previous
  }

  return isCancelled() ? undefined : source
}

function defaultNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function defaultYieldSlice(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}
