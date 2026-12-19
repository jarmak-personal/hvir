import { FILENAME_SEARCH_RESULT_LIMIT, type FilenameSearchResult } from '../../shared'

export type IndexedFilename = FilenameSearchResult

export interface RankedFilenameSearch {
  readonly results: readonly FilenameSearchResult[]
  readonly truncated: boolean
}

export interface TimedFilenameMatch {
  readonly file: IndexedFilename
  readonly mtimeMs?: number
}

/** Fixed basename-only, case-insensitive literal and `*` wildcard policy. */
export function rankFilenameMatches(
  files: readonly IndexedFilename[],
  query: string,
  limit = FILENAME_SEARCH_RESULT_LIMIT,
): RankedFilenameSearch {
  const needle = query.toLowerCase()
  if (needle.length === 0) return { results: [], truncated: false }
  const wildcard = needle.includes('*')
  const ranked = files
    .map((file) => ({
      file,
      rank: wildcard
        ? matchesWildcard(file.name.toLowerCase(), needle)
          ? 3
          : undefined
        : matchRank(file.name.toLowerCase(), needle),
    }))
    .filter(
      (candidate): candidate is { file: IndexedFilename; rank: number } =>
        candidate.rank !== undefined,
    )
    .sort((left, right) => {
      if (left.rank !== right.rank) return left.rank - right.rank
      return compareFileOrder(left.file, right.file)
    })
  return {
    results: ranked.slice(0, limit).map(({ file }) => file),
    truncated: ranked.length > limit,
  }
}

/** Exact case-insensitive bare filename policy; no fuzzy, substring, or wildcard expansion. */
export function matchExactFilename(
  files: readonly IndexedFilename[],
  query: string,
  limit = FILENAME_SEARCH_RESULT_LIMIT,
): RankedFilenameSearch {
  const needle = query.toLowerCase()
  if (needle.length === 0 || needle.includes('/') || needle === '.' || needle === '..') {
    return { results: [], truncated: false }
  }
  const matched = files
    .filter((file) => file.name.toLowerCase() === needle)
    .sort(compareFileOrder)
  return {
    results: matched.slice(0, limit),
    truncated: matched.length > limit,
  }
}

/** Sort multi-match candidates by modification time descending with deterministic path tie-breaks. */
export function sortFilenameMatchesByMtime(
  entries: readonly TimedFilenameMatch[],
): readonly FilenameSearchResult[] {
  return [...entries]
    .sort((left, right) => {
      const leftTime = finiteMtime(left.mtimeMs)
      const rightTime = finiteMtime(right.mtimeMs)
      if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) {
        return rightTime - leftTime
      }
      if (leftTime !== undefined && rightTime === undefined) return -1
      if (leftTime === undefined && rightTime !== undefined) return 1
      return comparePathOrder(left.file, right.file)
    })
    .map(({ file, mtimeMs }) => {
      const finite = finiteMtime(mtimeMs)
      return finite === undefined ? file : { ...file, mtimeMs: finite }
    })
}

function matchesWildcard(name: string, pattern: string): boolean {
  let nameIndex = 0
  let patternIndex = 0
  let starIndex = -1
  let starMatchIndex = 0

  while (nameIndex < name.length) {
    if (pattern[patternIndex] === name[nameIndex]) {
      nameIndex += 1
      patternIndex += 1
    } else if (pattern[patternIndex] === '*') {
      starIndex = patternIndex
      starMatchIndex = nameIndex
      patternIndex += 1
    } else if (starIndex >= 0) {
      starMatchIndex += 1
      nameIndex = starMatchIndex
      patternIndex = starIndex + 1
    } else {
      return false
    }
  }

  while (pattern[patternIndex] === '*') patternIndex += 1
  return patternIndex === pattern.length
}

function matchRank(name: string, query: string): number | undefined {
  if (name === query) return 0
  if (name.startsWith(query)) return 1
  return name.includes(query) ? 2 : undefined
}

function compareFileOrder(left: IndexedFilename, right: IndexedFilename): number {
  const nameOrder = left.name.toLowerCase().localeCompare(right.name.toLowerCase())
  if (nameOrder !== 0) return nameOrder
  return comparePathOrder(left, right)
}

function comparePathOrder(left: IndexedFilename, right: IndexedFilename): number {
  const parentOrder = compareText(left.parentPath, right.parentPath)
  if (parentOrder !== 0) return parentOrder
  const nameOrder = compareText(left.name, right.name)
  if (nameOrder !== 0) return nameOrder
  return compareText(left.path.path, right.path.path)
}

function finiteMtime(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined
}

function compareText(left: string, right: string): number {
  const folded = left.toLowerCase().localeCompare(right.toLowerCase())
  return folded || left.localeCompare(right)
}
