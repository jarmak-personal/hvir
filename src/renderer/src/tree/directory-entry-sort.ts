import type { DirEntry } from '../../../shared'

const fileNameCollator = new Intl.Collator(undefined, { numeric: true })

export const SYNC_DIRECTORY_SORT_LIMIT = 256
const DEFAULT_MAX_WORK_PER_SLICE = 1024
const DEFAULT_MAX_SLICE_MS = 4
const SLICE_TIME_CHECK_MASK = 63
const EMPTY_ENTRIES: readonly DirEntry[] = []

export interface ChunkedSortOptions {
  readonly isCancelled?: () => boolean
  readonly maxWorkPerSlice?: number
  readonly maxComparisonsPerSlice?: number
  readonly maxSliceMs?: number
  readonly now?: () => number
  readonly yieldSlice?: () => Promise<void>
}

export interface PreparedDirectoryListing {
  readonly entries: readonly DirEntry[]
  readonly directoryLikeCount: number
  readonly dirOnlyEntries: readonly DirEntry[]
}

interface SliceBudget {
  readonly isCancelled: () => boolean
  tick(units?: number): Promise<boolean>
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

export function countDirectoryLikePrefix(sortedEntries: readonly DirEntry[]): number {
  let low = 0
  let high = sortedEntries.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const type = sortedEntries[mid]!.type
    if (type === 'dir' || type === 'symlink') low = mid + 1
    else high = mid
  }
  return low
}

export function extractDirOnlyEntriesSync(
  sortedEntries: readonly DirEntry[],
  directoryLikeCount: number,
): readonly DirEntry[] {
  if (directoryLikeCount === 0) return EMPTY_ENTRIES
  const result: DirEntry[] = []
  for (let index = 0; index < directoryLikeCount; index += 1) {
    const entry = sortedEntries[index]!
    if (entry.type === 'dir') result.push(entry)
  }
  return result
}

export function prepareDirectoryListingSync(
  entries: readonly DirEntry[],
): PreparedDirectoryListing {
  const sorted = sortDirectoryEntriesSync(entries)
  const directoryLikeCount = countDirectoryLikePrefix(sorted)
  const dirOnlyEntries = extractDirOnlyEntriesSync(sorted, directoryLikeCount)
  return { entries: sorted, directoryLikeCount, dirOnlyEntries }
}

/**
 * Stable bottom-up merge sort that bounds synchronous main-thread work across
 * array initialization, merge comparisons, and remainder copying while preserving
 * exact `compareDirectoryEntries` order. Returns `undefined` when cancelled.
 */
export async function sortDirectoryEntriesChunked(
  entries: readonly DirEntry[],
  options: ChunkedSortOptions = {},
): Promise<readonly DirEntry[] | undefined> {
  const budget = createSliceBudget(options)
  if (budget.isCancelled()) return undefined
  const length = entries.length
  if (length <= SYNC_DIRECTORY_SORT_LIMIT) {
    return sortDirectoryEntriesSync(entries)
  }

  let source: DirEntry[] = []
  let scratch: DirEntry[] = []
  for (let index = 0; index < length; index += 1) {
    const entry = entries[index]!
    source.push(entry)
    scratch.push(entry)
    if (!(await budget.tick(1))) return undefined
  }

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
        if (!(await budget.tick(1))) return undefined
      }

      while (leftIndex < mid) {
        scratch[outIndex++] = source[leftIndex++]!
        if (!(await budget.tick(1))) return undefined
      }
      while (rightIndex < right) {
        scratch[outIndex++] = source[rightIndex++]!
        if (!(await budget.tick(1))) return undefined
      }
    }

    const previous = source
    source = scratch
    scratch = previous
  }

  return budget.isCancelled() ? undefined : source
}

/**
 * Projects `type === 'dir'` entries from the sorted directory-like prefix in
 * bounded slices for folder-picker mode. Returns `undefined` when cancelled.
 */
export async function extractDirOnlyEntriesChunked(
  sortedEntries: readonly DirEntry[],
  directoryLikeCount: number,
  options: ChunkedSortOptions = {},
): Promise<readonly DirEntry[] | undefined> {
  const budget = createSliceBudget(options)
  if (budget.isCancelled()) return undefined
  if (directoryLikeCount === 0) return EMPTY_ENTRIES
  if (directoryLikeCount <= SYNC_DIRECTORY_SORT_LIMIT) {
    return extractDirOnlyEntriesSync(sortedEntries, directoryLikeCount)
  }

  const result: DirEntry[] = []
  for (let index = 0; index < directoryLikeCount; index += 1) {
    const entry = sortedEntries[index]!
    if (entry.type === 'dir') result.push(entry)
    if (!(await budget.tick(1))) return undefined
  }
  return budget.isCancelled() ? undefined : result
}

/**
 * Compares two sorted listings in bounded slices so refreshing an open wide
 * directory never performs an unbounded synchronous equality scan.
 * Returns `undefined` when cancelled.
 */
export async function directoryEntriesEqualChunked(
  left: readonly DirEntry[],
  right: readonly DirEntry[],
  options: ChunkedSortOptions = {},
): Promise<boolean | undefined> {
  const budget = createSliceBudget(options)
  if (budget.isCancelled()) return undefined
  if (left.length !== right.length) return false
  if (left === right) return true

  for (let index = 0; index < left.length; index += 1) {
    const leftEntry = left[index]!
    const rightEntry = right[index]!
    if (leftEntry.name !== rightEntry.name || leftEntry.type !== rightEntry.type) {
      return false
    }
    if (left.length > SYNC_DIRECTORY_SORT_LIMIT && !(await budget.tick(1))) {
      return undefined
    }
  }
  return budget.isCancelled() ? undefined : true
}

/**
 * Prepares a sorted listing plus its directory-only projection in bounded
 * cancellable slices, reusing `previous` when identical on refresh.
 */
export async function prepareDirectoryListingChunked(
  rawEntries: readonly DirEntry[],
  options: ChunkedSortOptions & {
    readonly previous?: PreparedDirectoryListing
  } = {},
): Promise<PreparedDirectoryListing | undefined> {
  const sorted = await sortDirectoryEntriesChunked(rawEntries, options)
  if (!sorted) return undefined

  if (options.previous && options.previous.entries.length === sorted.length) {
    const equal = await directoryEntriesEqualChunked(
      options.previous.entries,
      sorted,
      options,
    )
    if (equal === undefined) return undefined
    if (equal) return options.previous
  }

  const directoryLikeCount = countDirectoryLikePrefix(sorted)
  const dirOnlyEntries = await extractDirOnlyEntriesChunked(
    sorted,
    directoryLikeCount,
    options,
  )
  if (!dirOnlyEntries) return undefined
  return { entries: sorted, directoryLikeCount, dirOnlyEntries }
}

function createSliceBudget(options: ChunkedSortOptions): SliceBudget {
  const isCancelled = options.isCancelled ?? (() => false)
  const maxWork =
    options.maxWorkPerSlice ??
    options.maxComparisonsPerSlice ??
    DEFAULT_MAX_WORK_PER_SLICE
  const maxSliceMs = options.maxSliceMs ?? DEFAULT_MAX_SLICE_MS
  const now = options.now ?? defaultNow
  const yieldSlice = options.yieldSlice ?? defaultYieldSlice
  let sliceWork = 0
  let sliceStart = now()

  return {
    isCancelled,
    async tick(units = 1): Promise<boolean> {
      sliceWork += units
      if (
        sliceWork >= maxWork ||
        ((sliceWork & SLICE_TIME_CHECK_MASK) === 0 && now() - sliceStart >= maxSliceMs)
      ) {
        await yieldSlice()
        if (isCancelled()) return false
        sliceWork = 0
        sliceStart = now()
      }
      return true
    },
  }
}

function defaultNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function defaultYieldSlice(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}
