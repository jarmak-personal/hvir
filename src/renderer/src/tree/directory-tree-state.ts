import {
  basenameHostPath,
  containsHostPath,
  dirnameHostPath,
  hostPath,
  hostPathEquals,
  joinHostPath,
  type DirEntry,
  type FileType,
  type HostPath,
} from '../../../shared'
import { compareDirectoryEntryNames } from './directory-entry-sort'
import { directoryEntriesEqual } from './git-ignore-refresh'
import { treeGitPathKey } from './git-status-decoration'

export type DirectoryKey = string

export interface DirectoryNodeState {
  readonly path: HostPath
  readonly open: boolean
  readonly entries: readonly DirEntry[]
  readonly directoryLikeCount: number
  readonly dirOnlyEntries: readonly DirEntry[]
  readonly loading: boolean
  readonly loadedOnce: boolean
  readonly error?: string
  readonly loadGeneration: number
  readonly ignoredNames: ReadonlySet<string>
  readonly ignoredChecked: ReadonlySet<string>
  readonly ignoredVersion: number
  readonly ignoredGeneration: number
}

export interface SymlinkNodeState {
  readonly path: HostPath
  readonly targetType?: FileType
  readonly error?: string
  readonly resolved: boolean
  readonly refreshVersion: number
  readonly generation: number
}

export interface DirectoryTreeState {
  readonly root: HostPath
  readonly directories: ReadonlyMap<DirectoryKey, DirectoryNodeState>
  readonly symlinks: ReadonlyMap<DirectoryKey, SymlinkNodeState>
}

const EMPTY_ENTRIES: readonly DirEntry[] = []
const EMPTY_STRINGS: ReadonlySet<string> = new Set()

export function treePathKey(path: HostPath): DirectoryKey {
  return treeGitPathKey(path)
}

export function treeRowDomKey(path: HostPath): string {
  return `${path.hostId}:${path.path}`
}

export function createDirectoryNodeState(
  path: HostPath,
  open: boolean,
  loadGeneration = 0,
  ignoredVersion = 0,
  ignoredGeneration = 0,
): DirectoryNodeState {
  const stable = hostPath(path.hostId, path.path)
  return {
    path: stable,
    open,
    entries: EMPTY_ENTRIES,
    directoryLikeCount: 0,
    dirOnlyEntries: EMPTY_ENTRIES,
    loading: false,
    loadedOnce: false,
    error: undefined,
    loadGeneration,
    ignoredNames: EMPTY_STRINGS,
    ignoredChecked: EMPTY_STRINGS,
    ignoredVersion,
    ignoredGeneration,
  }
}

export function createInitialTreeState(
  root: HostPath,
  ignoredVersion = 0,
): DirectoryTreeState {
  const stableRoot = hostPath(root.hostId, root.path)
  const rootKey = treePathKey(stableRoot)
  return {
    root: stableRoot,
    directories: new Map([
      [rootKey, createDirectoryNodeState(stableRoot, true, 0, ignoredVersion)],
    ]),
    symlinks: new Map(),
  }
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

export function extractDirOnlyEntries(
  sortedEntries: readonly DirEntry[],
  directoryLikeCount: number,
): readonly DirEntry[] {
  if (directoryLikeCount === 0) return EMPTY_ENTRIES
  let allDirs = true
  for (let index = 0; index < directoryLikeCount; index += 1) {
    if (sortedEntries[index]!.type !== 'dir') {
      allDirs = false
      break
    }
  }
  if (allDirs) {
    return directoryLikeCount === sortedEntries.length
      ? sortedEntries
      : sortedEntries.slice(0, directoryLikeCount)
  }
  const result: DirEntry[] = []
  for (let index = 0; index < directoryLikeCount; index += 1) {
    const entry = sortedEntries[index]!
    if (entry.type === 'dir') result.push(entry)
  }
  return result
}

export function openDirectoryState(
  state: DirectoryTreeState,
  target: HostPath,
  ignoredVersion: number,
  loadGeneration?: number,
  ignoredGeneration?: number,
): DirectoryTreeState {
  const stable = hostPath(target.hostId, target.path)
  const key = treePathKey(stable)
  const existing = state.directories.get(key)
  if (existing?.open) return state
  const nextDirs = new Map(state.directories)
  nextDirs.set(
    key,
    createDirectoryNodeState(
      stable,
      true,
      loadGeneration ?? (existing?.loadGeneration ?? 0) + 1,
      ignoredVersion,
      ignoredGeneration ?? (existing?.ignoredGeneration ?? 0) + 1,
    ),
  )
  return { ...state, directories: nextDirs }
}

/**
 * Collapses a directory, revokes in-flight work for it and its descendants,
 * and releases cached entries, ignore maps, and descendant states.
 */
export function closeDirectorySubtree(
  state: DirectoryTreeState,
  target: HostPath,
  ignoredVersion: number,
): DirectoryTreeState {
  const stable = hostPath(target.hostId, target.path)
  const key = treePathKey(stable)
  const existing = state.directories.get(key)
  if (!existing?.open) return state

  const nextDirs = new Map<DirectoryKey, DirectoryNodeState>()
  for (const [entryKey, dirState] of state.directories) {
    if (entryKey === key) {
      if (hostPathEquals(stable, state.root)) {
        nextDirs.set(
          key,
          createDirectoryNodeState(
            stable,
            false,
            existing.loadGeneration + 1,
            ignoredVersion,
            existing.ignoredGeneration + 1,
          ),
        )
      }
      continue
    }
    if (containsHostPath(stable, dirState.path)) continue
    nextDirs.set(entryKey, dirState)
  }

  let nextSymlinks = state.symlinks
  if (state.symlinks.size > 0) {
    const filtered = new Map<DirectoryKey, SymlinkNodeState>()
    for (const [symKey, symState] of state.symlinks) {
      if (
        containsHostPath(stable, symState.path) &&
        !hostPathEquals(stable, symState.path)
      ) {
        continue
      }
      filtered.set(symKey, symState)
    }
    nextSymlinks = filtered
  }

  return { ...state, directories: nextDirs, symlinks: nextSymlinks }
}

export function markDirectoryLoading(
  state: DirectoryTreeState,
  target: HostPath,
  generation: number,
): DirectoryTreeState {
  const key = treePathKey(target)
  const existing = state.directories.get(key)
  if (!existing?.open) return state
  const nextDirs = new Map(state.directories)
  nextDirs.set(key, { ...existing, loading: true, loadGeneration: generation })
  return { ...state, directories: nextDirs }
}

export function applyDirectoryEntries(
  state: DirectoryTreeState,
  dirPath: HostPath,
  expectedGeneration: number,
  sortedEntries: readonly DirEntry[],
): DirectoryTreeState {
  const key = treePathKey(dirPath)
  const existing = state.directories.get(key)
  if (!existing?.open || existing.loadGeneration !== expectedGeneration) return state

  const unchanged = directoryEntriesEqual(existing.entries, sortedEntries)
  const entries = unchanged ? existing.entries : sortedEntries
  const directoryLikeCount = unchanged
    ? existing.directoryLikeCount
    : countDirectoryLikePrefix(entries)
  const dirOnlyEntries = unchanged
    ? existing.dirOnlyEntries
    : extractDirOnlyEntries(entries, directoryLikeCount)

  const nextDirs = new Map(state.directories)
  nextDirs.set(key, {
    ...existing,
    entries,
    directoryLikeCount,
    dirOnlyEntries,
    loading: false,
    loadedOnce: true,
    error: undefined,
  })

  if (!unchanged) {
    for (const [entryKey, dirState] of nextDirs) {
      if (entryKey === key || !containsHostPath(existing.path, dirState.path)) continue
      const directChildName = directChildSegment(existing.path, dirState.path)
      if (!directChildName) continue
      const childEntry = findEntryInRange(entries, 0, directoryLikeCount, directChildName)
      if (!childEntry) nextDirs.delete(entryKey)
    }
  }

  let nextSymlinks = state.symlinks
  if (!unchanged && state.symlinks.size > 0) {
    const filtered = new Map<DirectoryKey, SymlinkNodeState>()
    for (const [symKey, symState] of state.symlinks) {
      if (
        containsHostPath(existing.path, symState.path) &&
        !hostPathEquals(existing.path, symState.path)
      ) {
        const directChildName = directChildSegment(existing.path, symState.path)
        if (directChildName) {
          const direct = hostPathEquals(dirnameHostPath(symState.path), existing.path)
          const childEntry = findEntryInRange(
            entries,
            0,
            directoryLikeCount,
            directChildName,
          )
          if (!childEntry || (direct && childEntry.type !== 'symlink')) continue
        }
      }
      filtered.set(symKey, symState)
    }
    nextSymlinks = filtered
  }

  return { ...state, directories: nextDirs, symlinks: nextSymlinks }
}

export function applyDirectoryError(
  state: DirectoryTreeState,
  dirPath: HostPath,
  expectedGeneration: number,
  message: string,
): DirectoryTreeState {
  const key = treePathKey(dirPath)
  const existing = state.directories.get(key)
  if (!existing?.open || existing.loadGeneration !== expectedGeneration) return state
  const nextDirs = new Map(state.directories)
  nextDirs.set(key, { ...existing, loading: false, loadedOnce: true, error: message })
  return { ...state, directories: nextDirs }
}

export function resetIgnoredCache(
  state: DirectoryTreeState,
  ignoredVersion: number,
): DirectoryTreeState {
  const nextDirs = new Map<DirectoryKey, DirectoryNodeState>()
  for (const [key, dirState] of state.directories) {
    nextDirs.set(key, {
      ...dirState,
      ignoredChecked: EMPTY_STRINGS,
      ignoredVersion,
      ignoredGeneration: dirState.ignoredGeneration + 1,
    })
  }
  return { ...state, directories: nextDirs }
}

export function applyIgnoredBatch(
  state: DirectoryTreeState,
  dirPath: HostPath,
  expectedGeneration: number,
  checkedNames: readonly string[],
  ignoredResult: ReadonlySet<string>,
): DirectoryTreeState {
  const key = treePathKey(dirPath)
  const existing = state.directories.get(key)
  if (!existing?.open || existing.ignoredGeneration !== expectedGeneration) return state

  const nextChecked = new Set(existing.ignoredChecked)
  const nextIgnored = new Set(existing.ignoredNames)
  let changed = false
  for (const name of checkedNames) {
    if (!nextChecked.has(name)) {
      nextChecked.add(name)
      changed = true
    }
    const isIgnored = ignoredResult.has(name)
    if (isIgnored && !nextIgnored.has(name)) {
      nextIgnored.add(name)
      changed = true
    } else if (!isIgnored && nextIgnored.has(name)) {
      nextIgnored.delete(name)
      changed = true
    }
  }
  if (!changed) return state

  const nextDirs = new Map(state.directories)
  nextDirs.set(key, {
    ...existing,
    ignoredChecked: nextChecked,
    ignoredNames: nextIgnored,
  })
  return { ...state, directories: nextDirs }
}

export function applySymlinkResolution(
  state: DirectoryTreeState,
  path: HostPath,
  refreshVersion: number,
  generation: number,
  outcome:
    | { readonly ok: true; readonly targetType: FileType }
    | { readonly ok: false; readonly error: string },
): DirectoryTreeState {
  const stable = hostPath(path.hostId, path.path)
  if (!containsHostPath(state.root, stable) || hostPathEquals(state.root, stable)) {
    return state
  }
  const parentState = state.directories.get(treePathKey(dirnameHostPath(stable)))
  if (!parentState?.open) return state
  const entry = findEntryInRange(
    parentState.entries,
    0,
    parentState.directoryLikeCount,
    basenameHostPath(stable),
  )
  if (entry?.type !== 'symlink') return state

  const key = treePathKey(stable)
  const existing = state.symlinks.get(key)
  if (existing && existing.generation > generation) return state

  const nextSymlinks = new Map(state.symlinks)
  nextSymlinks.set(key, {
    path: stable,
    targetType: outcome.ok ? outcome.targetType : undefined,
    error: outcome.ok ? undefined : outcome.error,
    resolved: true,
    refreshVersion,
    generation,
  })
  return { ...state, symlinks: nextSymlinks }
}

export function visibleDirectoryEntries(
  dirState: DirectoryNodeState,
  symlinks: ReadonlyMap<DirectoryKey, SymlinkNodeState>,
  showFiles: boolean,
  hasResolveEntry: boolean,
): readonly DirEntry[] {
  if (showFiles) return dirState.entries
  if (!hasResolveEntry) return dirState.dirOnlyEntries
  if (dirState.directoryLikeCount === 0) return EMPTY_ENTRIES

  let hasHiddenSymlink = false
  for (const sym of symlinks.values()) {
    if (
      sym.targetType === 'file' &&
      hostPathEquals(dirnameHostPath(sym.path), dirState.path)
    ) {
      hasHiddenSymlink = true
      break
    }
  }
  if (!hasHiddenSymlink) {
    return dirState.directoryLikeCount === dirState.entries.length
      ? dirState.entries
      : dirState.entries.slice(0, dirState.directoryLikeCount)
  }
  const result: DirEntry[] = []
  for (let index = 0; index < dirState.directoryLikeCount; index += 1) {
    const entry = dirState.entries[index]!
    if (entry.type === 'symlink') {
      const childKey = treePathKey(joinHostPath(dirState.path, entry.name))
      if (symlinks.get(childKey)?.targetType === 'file') continue
    }
    result.push(entry)
  }
  return result
}

export function relativeSegments(
  root: HostPath,
  target: HostPath,
): readonly string[] | undefined {
  if (!containsHostPath(root, target)) return undefined
  if (hostPathEquals(root, target)) return []
  const remainder =
    root.path === '/' ? target.path.slice(1) : target.path.slice(root.path.length + 1)
  return remainder.length === 0 ? [] : remainder.split('/')
}

export function findEntryInDirectory(
  dirState: DirectoryNodeState,
  name: string,
): DirEntry | undefined {
  return (
    findEntryInRange(dirState.entries, 0, dirState.directoryLikeCount, name) ??
    findEntryInRange(
      dirState.entries,
      dirState.directoryLikeCount,
      dirState.entries.length,
      name,
    )
  )
}

export function findVisibleEntryIndex(
  visibleEntries: readonly DirEntry[],
  directoryLikeEnd: number,
  name: string,
  searchFiles: boolean,
): number {
  const dirMatch = findEntryIndexInRange(visibleEntries, 0, directoryLikeEnd, name)
  if (dirMatch >= 0 || !searchFiles) return dirMatch
  return findEntryIndexInRange(
    visibleEntries,
    directoryLikeEnd,
    visibleEntries.length,
    name,
  )
}

export function findEntryInRange(
  entries: readonly DirEntry[],
  start: number,
  end: number,
  name: string,
): DirEntry | undefined {
  const index = findEntryIndexInRange(entries, start, end, name)
  return index >= 0 ? entries[index] : undefined
}

export function findEntryIndexInRange(
  entries: readonly DirEntry[],
  start: number,
  end: number,
  name: string,
): number {
  let low = start
  let high = end
  while (low < high) {
    const mid = (low + high) >>> 1
    const entry = entries[mid]!
    const cmp = compareDirectoryEntryNames(entry.name, name)
    if (cmp < 0) low = mid + 1
    else if (cmp > 0) high = mid
    else {
      if (entry.name === name) return mid
      for (let left = mid - 1; left >= start; left -= 1) {
        const candidate = entries[left]!
        if (compareDirectoryEntryNames(candidate.name, name) !== 0) break
        if (candidate.name === name) return left
      }
      for (let right = mid + 1; right < end; right += 1) {
        const candidate = entries[right]!
        if (compareDirectoryEntryNames(candidate.name, name) !== 0) break
        if (candidate.name === name) return right
      }
      return -1
    }
  }
  return -1
}

function directChildSegment(root: HostPath, descendant: HostPath): string | undefined {
  if (!containsHostPath(root, descendant) || hostPathEquals(root, descendant)) {
    return undefined
  }
  const remainder =
    root.path === '/'
      ? descendant.path.slice(1)
      : descendant.path.slice(root.path.length + 1)
  const slash = remainder.indexOf('/')
  return slash < 0 ? remainder : remainder.slice(0, slash)
}
