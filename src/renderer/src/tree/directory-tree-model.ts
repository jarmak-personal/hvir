import {
  basenameHostPath,
  containsHostPath,
  dirnameHostPath,
  hostPathEquals,
  joinHostPath,
  type DirEntry,
  type FileType,
  type HostPath,
} from '../../../shared'
import {
  findEntryInDirectory,
  findEntryIndexInRange,
  findVisibleEntryIndex,
  relativeSegments,
  treePathKey,
  treeRowDomKey,
  visibleDirectoryEntries,
  type DirectoryKey,
  type DirectoryNodeState,
  type DirectoryTreeState,
} from './directory-tree-state'

export {
  applyDirectoryEntries,
  applyDirectoryError,
  applyIgnoredBatch,
  applySymlinkResolution,
  closeDirectorySubtree,
  createInitialTreeState,
  markDirectoryLoading,
  openDirectoryState,
  resetIgnoredCache,
  treePathKey,
  treeRowDomKey,
  type DirectoryKey,
  type DirectoryNodeState,
  type DirectoryTreeState,
  type SymlinkNodeState,
} from './directory-tree-state'

export const TREE_ROW_HEIGHT = 25
export const TREE_OVERSCAN_ROWS = 12
export const DEFAULT_TREE_VIEWPORT_HEIGHT = 600

export interface DirectoryTreeRow {
  readonly kind: 'directory'
  readonly key: string
  readonly flatIndex: number
  readonly path: HostPath
  readonly parentPath?: HostPath
  readonly label: string
  readonly depth: number
  readonly isRoot: boolean
  readonly linked: boolean
  readonly open: boolean
  readonly loading: boolean
  readonly loadedOnce: boolean
  readonly gitIgnored: boolean
  readonly gitIgnoredRoot: boolean
  readonly pathTraversesSymlink: boolean
  readonly siblingIndex: number
  readonly siblingCount: number
}

export interface ErrorTreeRow {
  readonly kind: 'error'
  readonly key: string
  readonly flatIndex: number
  readonly parentPath: HostPath
  readonly depth: number
  readonly message: string
}

export interface FileTreeRow {
  readonly kind: 'file'
  readonly key: string
  readonly flatIndex: number
  readonly path: HostPath
  readonly parentPath: HostPath
  readonly label: string
  readonly depth: number
  readonly entryType: FileType
  readonly symlinkStatus?: 'file' | 'resolving' | 'error' | 'unsupported'
  readonly symlinkError?: string
  readonly gitIgnored: boolean
  readonly gitIgnoredRoot: boolean
  readonly pathTraversesSymlink: boolean
  readonly siblingIndex: number
  readonly siblingCount: number
}

export type TreeRowItem = DirectoryTreeRow | ErrorTreeRow | FileTreeRow

export interface ExpandedChildSpan {
  readonly childIndex: number
  readonly childKey: DirectoryKey
  readonly extraRows: number
  readonly cumulativeExtraRows: number
}

export interface OpenDirectoryMetrics {
  readonly key: DirectoryKey
  readonly visibleEntries: readonly DirEntry[]
  readonly hasErrorRow: boolean
  readonly expandedChildren: readonly ExpandedChildSpan[]
  readonly totalRows: number
}

export interface TreeMetrics {
  readonly totalRows: number
  readonly openDirectories: ReadonlyMap<DirectoryKey, OpenDirectoryMetrics>
}

export interface VirtualWindow {
  readonly start: number
  readonly end: number
}

export type TreeKeyboardAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'expand'; readonly path: HostPath }
  | { readonly kind: 'collapse'; readonly path: HostPath }
  | { readonly kind: 'focus'; readonly flatIndex: number; readonly rowKey: string }

export type RevealStep =
  | { readonly kind: 'open-directory'; readonly path: HostPath }
  | { readonly kind: 'resolve-symlink'; readonly path: HostPath }
  | { readonly kind: 'wait' }
  | { readonly kind: 'ready'; readonly targetPath: HostPath }
  | { readonly kind: 'missing' }

export interface UncheckedIgnoreBatch {
  readonly directory: HostPath
  readonly directoryKey: DirectoryKey
  readonly generation: number
  readonly names: readonly string[]
}

export function buildTreeMetrics(
  state: DirectoryTreeState,
  showFiles: boolean,
  hasResolveEntry: boolean,
): TreeMetrics {
  const openByParent = new Map<DirectoryKey, DirectoryNodeState[]>()
  for (const dirState of state.directories.values()) {
    if (!dirState.open || hostPathEquals(dirState.path, state.root)) continue
    const parentKey = treePathKey(dirnameHostPath(dirState.path))
    const bucket = openByParent.get(parentKey)
    if (bucket) bucket.push(dirState)
    else openByParent.set(parentKey, [dirState])
  }

  const openDirectories = new Map<DirectoryKey, OpenDirectoryMetrics>()
  const rootKey = treePathKey(state.root)

  const measure = (dirKey: DirectoryKey): number => {
    const dirState = state.directories.get(dirKey)
    if (!dirState?.open) return 1
    const visibleEntries = visibleDirectoryEntries(
      dirState,
      state.symlinks,
      showFiles,
      hasResolveEntry,
    )
    const hasErrorRow = Boolean(dirState.error)
    const openChildren = openByParent.get(dirKey)
    const indexedChildren: {
      readonly childIndex: number
      readonly childKey: DirectoryKey
      readonly extraRows: number
    }[] = []

    if (openChildren && visibleEntries.length > 0) {
      const searchEnd = showFiles ? dirState.directoryLikeCount : visibleEntries.length
      for (const childDir of openChildren) {
        const name = basenameHostPath(childDir.path)
        const childIndex = findEntryIndexInRange(visibleEntries, 0, searchEnd, name)
        if (childIndex < 0) continue
        const entry = visibleEntries[childIndex]!
        const childKey = treePathKey(childDir.path)
        if (
          entry.type === 'symlink' &&
          state.symlinks.get(childKey)?.targetType !== 'dir'
        ) {
          continue
        }
        const childRows = measure(childKey)
        const extraRows = childRows - 1
        if (extraRows > 0) {
          indexedChildren.push({ childIndex, childKey, extraRows })
        }
      }
      indexedChildren.sort((left, right) => left.childIndex - right.childIndex)
    }

    let cumulative = 0
    const expandedChildren: ExpandedChildSpan[] = indexedChildren.map((item) => {
      cumulative += item.extraRows
      return {
        childIndex: item.childIndex,
        childKey: item.childKey,
        extraRows: item.extraRows,
        cumulativeExtraRows: cumulative,
      }
    })

    const totalRows = 1 + (hasErrorRow ? 1 : 0) + visibleEntries.length + cumulative
    openDirectories.set(dirKey, {
      key: dirKey,
      visibleEntries,
      hasErrorRow,
      expandedChildren,
      totalRows,
    })
    return totalRows
  }

  return { totalRows: measure(rootKey), openDirectories }
}

export function computeVirtualWindow(
  totalRows: number,
  visibleTop: number,
  viewportHeight: number,
  rowHeight = TREE_ROW_HEIGHT,
  overscan = TREE_OVERSCAN_ROWS,
): VirtualWindow {
  if (totalRows <= 0) return { start: 0, end: 0 }
  const effectiveHeight =
    viewportHeight > 0 ? viewportHeight : DEFAULT_TREE_VIEWPORT_HEIGHT
  const safeTop = Math.max(0, visibleTop)
  const start = Math.max(0, Math.floor(safeTop / rowHeight) - overscan)
  const end = Math.min(
    totalRows,
    Math.ceil((safeTop + effectiveHeight) / rowHeight) + overscan,
  )
  return { start: Math.min(start, end), end }
}

export function sliceTreeRows(
  state: DirectoryTreeState,
  metrics: TreeMetrics,
  options: {
    readonly rootLabel: string
    readonly showFiles: boolean
    readonly hasResolveEntry: boolean
    readonly start: number
    readonly end: number
  },
): readonly TreeRowItem[] {
  const start = Math.max(0, options.start)
  const end = Math.min(metrics.totalRows, options.end)
  if (start >= end) return []

  const rows: TreeRowItem[] = []
  const rootKey = treePathKey(state.root)

  const collectDirectory = (
    dirKey: DirectoryKey,
    path: HostPath,
    parentPath: HostPath | undefined,
    label: string,
    depth: number,
    flatIndex: number,
    isRoot: boolean,
    linked: boolean,
    gitIgnored: boolean,
    gitIgnoredRoot: boolean,
    pathTraversesSymlink: boolean,
    siblingIndex: number,
    siblingCount: number,
  ): void => {
    const dirState = state.directories.get(dirKey)
    const open = Boolean(dirState?.open)

    if (flatIndex >= start && flatIndex < end) {
      rows.push({
        kind: 'directory',
        key: `dir:${treeRowDomKey(path)}`,
        flatIndex,
        path,
        parentPath,
        label,
        depth,
        isRoot,
        linked,
        open,
        loading: Boolean(dirState?.loading),
        loadedOnce: Boolean(dirState?.loadedOnce),
        gitIgnored,
        gitIgnoredRoot,
        pathTraversesSymlink,
        siblingIndex,
        siblingCount,
      })
    }

    if (!open || !dirState) return
    const dirMetrics = metrics.openDirectories.get(dirKey)
    if (!dirMetrics) return

    let cursor = flatIndex + 1
    if (dirMetrics.hasErrorRow && dirState.error) {
      if (cursor >= start && cursor < end) {
        rows.push({
          kind: 'error',
          key: `err:${treeRowDomKey(path)}`,
          flatIndex: cursor,
          parentPath: path,
          depth,
          message: dirState.error,
        })
      }
      cursor += 1
    }

    const childrenStart = cursor
    const childrenEnd = flatIndex + dirMetrics.totalRows
    if (childrenEnd <= start || childrenStart >= end) return

    const relStart = Math.max(0, start - childrenStart)
    const { visibleEntries, expandedChildren } = dirMetrics
    const childCount = visibleEntries.length
    const childTraversesSymlink = pathTraversesSymlink || linked

    let ecIndex = findFirstExpandedSpanEndingAfter(expandedChildren, relStart)
    const prevExtra = ecIndex > 0 ? expandedChildren[ecIndex - 1]!.cumulativeExtraRows : 0
    const firstSpan = expandedChildren[ecIndex]
    const firstSpanRelStart = firstSpan ? firstSpan.childIndex + prevExtra : Infinity

    let childIndex: number
    let currentFlatIndex: number
    if (firstSpan && relStart >= firstSpanRelStart) {
      childIndex = firstSpan.childIndex
      currentFlatIndex = childrenStart + firstSpanRelStart
    } else {
      childIndex = relStart - prevExtra
      currentFlatIndex = childrenStart + relStart
    }

    while (childIndex < childCount && currentFlatIndex < end) {
      const entry = visibleEntries[childIndex]!
      const childPath = joinHostPath(path, entry.name)
      const childKey = treePathKey(childPath)
      const directlyIgnored = !gitIgnored && dirState.ignoredNames.has(entry.name)
      const childGitIgnored = gitIgnored || directlyIgnored
      const span = expandedChildren[ecIndex]
      const isExpandedSpan = span?.childIndex === childIndex

      if (entry.type === 'dir') {
        collectDirectory(
          childKey,
          childPath,
          path,
          entry.name,
          depth + 1,
          currentFlatIndex,
          false,
          false,
          childGitIgnored,
          directlyIgnored,
          childTraversesSymlink,
          childIndex,
          childCount,
        )
        currentFlatIndex += 1 + (isExpandedSpan ? span.extraRows : 0)
        if (isExpandedSpan) ecIndex += 1
        childIndex += 1
        continue
      }

      if (entry.type === 'symlink') {
        const symState = state.symlinks.get(childKey)
        if (symState?.targetType === 'dir') {
          collectDirectory(
            childKey,
            childPath,
            path,
            entry.name,
            depth + 1,
            currentFlatIndex,
            false,
            true,
            childGitIgnored,
            directlyIgnored,
            childTraversesSymlink,
            childIndex,
            childCount,
          )
          currentFlatIndex += 1 + (isExpandedSpan ? span.extraRows : 0)
          if (isExpandedSpan) ecIndex += 1
          childIndex += 1
          continue
        }
        if (currentFlatIndex >= start && currentFlatIndex < end) {
          rows.push({
            kind: 'file',
            key: `file:${treeRowDomKey(childPath)}`,
            flatIndex: currentFlatIndex,
            path: childPath,
            parentPath: path,
            label: entry.name,
            depth: depth + 1,
            entryType: 'symlink',
            symlinkStatus:
              symState?.targetType === 'file'
                ? 'file'
                : symState?.error
                  ? 'error'
                  : symState?.targetType
                    ? 'unsupported'
                    : 'resolving',
            symlinkError: symState?.error,
            gitIgnored: childGitIgnored,
            gitIgnoredRoot: directlyIgnored,
            pathTraversesSymlink: childTraversesSymlink,
            siblingIndex: childIndex,
            siblingCount: childCount,
          })
        }
        currentFlatIndex += 1
        childIndex += 1
        continue
      }

      if (currentFlatIndex >= start && currentFlatIndex < end) {
        rows.push({
          kind: 'file',
          key: `file:${treeRowDomKey(childPath)}`,
          flatIndex: currentFlatIndex,
          path: childPath,
          parentPath: path,
          label: entry.name,
          depth: depth + 1,
          entryType: entry.type,
          gitIgnored: childGitIgnored,
          gitIgnoredRoot: directlyIgnored,
          pathTraversesSymlink: childTraversesSymlink,
          siblingIndex: childIndex,
          siblingCount: childCount,
        })
      }
      currentFlatIndex += 1
      childIndex += 1
    }
  }

  collectDirectory(
    rootKey,
    state.root,
    undefined,
    options.rootLabel,
    0,
    0,
    true,
    false,
    false,
    false,
    false,
    0,
    1,
  )
  return rows
}

export function findPathFlatIndex(
  state: DirectoryTreeState,
  metrics: TreeMetrics,
  target: HostPath,
  showFiles: boolean,
): number | undefined {
  if (!containsHostPath(state.root, target)) return undefined
  if (hostPathEquals(state.root, target)) return 0

  const segments = relativeSegments(state.root, target)
  if (!segments) return undefined

  let currentPath = state.root
  let flatIndex = 0
  for (let depth = 0; depth < segments.length; depth += 1) {
    const dirKey = treePathKey(currentPath)
    const dirState = state.directories.get(dirKey)
    const dirMetrics = metrics.openDirectories.get(dirKey)
    if (!dirState?.open || !dirMetrics) return undefined

    const segment = segments[depth]!
    const isLast = depth === segments.length - 1
    const childIndex = findVisibleEntryIndex(
      dirMetrics.visibleEntries,
      showFiles ? dirState.directoryLikeCount : dirMetrics.visibleEntries.length,
      segment,
      isLast && showFiles,
    )
    if (childIndex < 0) return undefined

    const prevExtra = extraRowsBeforeChild(dirMetrics.expandedChildren, childIndex)
    flatIndex += 1 + (dirMetrics.hasErrorRow ? 1 : 0) + childIndex + prevExtra
    currentPath = joinHostPath(currentPath, segment)
  }
  return flatIndex
}

export function nextRevealStep(
  state: DirectoryTreeState,
  revealPath: HostPath,
  showFiles: boolean,
  hasResolveEntry: boolean,
): RevealStep {
  if (!containsHostPath(state.root, revealPath)) return { kind: 'missing' }
  const rootState = state.directories.get(treePathKey(state.root))
  if (!rootState?.open) return { kind: 'open-directory', path: state.root }
  if (hostPathEquals(state.root, revealPath)) {
    return { kind: 'ready', targetPath: state.root }
  }

  const segments = relativeSegments(state.root, revealPath)
  if (!segments) return { kind: 'missing' }

  let currentPath = state.root
  for (let index = 0; index < segments.length; index += 1) {
    const dirState = state.directories.get(treePathKey(currentPath))
    if (!dirState?.open) return { kind: 'open-directory', path: currentPath }
    if (!dirState.loadedOnce) return { kind: 'wait' }

    const segment = segments[index]!
    const isLast = index === segments.length - 1
    const childPath = joinHostPath(currentPath, segment)
    const entry = findEntryInDirectory(dirState, segment)
    if (!entry) return { kind: 'missing' }

    if (entry.type === 'dir') {
      const childState = state.directories.get(treePathKey(childPath))
      if (!childState?.open) return { kind: 'open-directory', path: childPath }
      if (isLast) return { kind: 'ready', targetPath: childPath }
      currentPath = childPath
      continue
    }

    if (entry.type === 'symlink') {
      if (!hasResolveEntry) {
        return isLast && showFiles
          ? { kind: 'ready', targetPath: childPath }
          : { kind: 'missing' }
      }
      const symState = state.symlinks.get(treePathKey(childPath))
      if (!symState?.resolved) return { kind: 'resolve-symlink', path: childPath }
      if (symState.targetType === 'dir') {
        const childState = state.directories.get(treePathKey(childPath))
        if (!childState?.open) return { kind: 'open-directory', path: childPath }
        if (isLast) return { kind: 'ready', targetPath: childPath }
        currentPath = childPath
        continue
      }
      if (symState.targetType === 'file') {
        return isLast && showFiles
          ? { kind: 'ready', targetPath: childPath }
          : { kind: 'missing' }
      }
      return isLast ? { kind: 'ready', targetPath: childPath } : { kind: 'missing' }
    }

    return isLast && showFiles
      ? { kind: 'ready', targetPath: childPath }
      : { kind: 'missing' }
  }
  return { kind: 'missing' }
}

export function resolveTreeKeyboardTarget(
  state: DirectoryTreeState,
  metrics: TreeMetrics,
  current: DirectoryTreeRow | FileTreeRow,
  key: string,
  options: {
    readonly rootLabel: string
    readonly showFiles: boolean
    readonly hasResolveEntry: boolean
  },
): TreeKeyboardAction {
  const focusRowAt = (flatIndex: number): TreeKeyboardAction => {
    const [row] = sliceTreeRows(state, metrics, {
      ...options,
      start: flatIndex,
      end: flatIndex + 1,
    })
    if (!row || row.kind === 'error') return { kind: 'none' }
    return { kind: 'focus', flatIndex: row.flatIndex, rowKey: treeRowDomKey(row.path) }
  }

  const findNextFocusable = (fromIndex: number, step: 1 | -1): TreeKeyboardAction => {
    for (
      let candidate = fromIndex;
      candidate >= 0 && candidate < metrics.totalRows;
      candidate += step
    ) {
      const action = focusRowAt(candidate)
      if (action.kind === 'focus') return action
    }
    return { kind: 'none' }
  }

  if (key === 'ArrowRight' && current.kind === 'directory') {
    if (!current.open) return { kind: 'expand', path: current.path }
    const dirMetrics = metrics.openDirectories.get(treePathKey(current.path))
    if (!dirMetrics || dirMetrics.visibleEntries.length === 0) return { kind: 'none' }
    return focusRowAt(current.flatIndex + 1 + (dirMetrics.hasErrorRow ? 1 : 0))
  }

  if (key === 'ArrowLeft') {
    if (current.kind === 'directory' && current.open) {
      return { kind: 'collapse', path: current.path }
    }
    if (!current.parentPath) return { kind: 'none' }
    const parentIndex = findPathFlatIndex(
      state,
      metrics,
      current.parentPath,
      options.showFiles,
    )
    return parentIndex === undefined ? { kind: 'none' } : focusRowAt(parentIndex)
  }

  if (key === 'ArrowDown') return findNextFocusable(current.flatIndex + 1, 1)
  if (key === 'ArrowUp') return findNextFocusable(current.flatIndex - 1, -1)
  if (key === 'Home') return findNextFocusable(0, 1)
  if (key === 'End') return findNextFocusable(metrics.totalRows - 1, -1)
  return { kind: 'none' }
}

/**
 * Collects unchecked entry names for non-gitignored open directories whose entries
 * are either in the rendered window or ancestors of the rendered window.
 */
export function collectUncheckedIgnoreBatches(
  state: DirectoryTreeState,
  visibleRows: readonly TreeRowItem[],
  ignoredVersion: number,
): readonly UncheckedIgnoreBatch[] {
  const namesByDir = new Map<DirectoryKey, Set<string>>()

  const recordChild = (parentPath: HostPath, name: string): void => {
    const parentKey = treePathKey(parentPath)
    const parentState = state.directories.get(parentKey)
    if (!parentState?.open || parentState.ignoredVersion !== ignoredVersion) return
    if (parentState.ignoredChecked.has(name)) return
    let bucket = namesByDir.get(parentKey)
    if (!bucket) {
      bucket = new Set()
      namesByDir.set(parentKey, bucket)
    }
    bucket.add(name)
  }

  const visitedAncestors = new Set<DirectoryKey>()
  const recordAncestorChain = (path: HostPath): void => {
    let cursor = path
    while (containsHostPath(state.root, cursor) && !hostPathEquals(state.root, cursor)) {
      const key = treePathKey(cursor)
      if (visitedAncestors.has(key)) break
      visitedAncestors.add(key)
      const parent = dirnameHostPath(cursor)
      recordChild(parent, basenameHostPath(cursor))
      cursor = parent
    }
  }

  for (const row of visibleRows) {
    if (row.kind === 'error' || !row.parentPath) continue
    const parentIgnored = row.gitIgnored && !row.gitIgnoredRoot
    if (!parentIgnored) {
      recordChild(row.parentPath, basenameHostPath(row.path))
    }
    recordAncestorChain(row.parentPath)
  }

  const batches: UncheckedIgnoreBatch[] = []
  for (const [directoryKey, names] of namesByDir) {
    const dirState = state.directories.get(directoryKey)
    if (!dirState?.open || names.size === 0) continue
    if (isDirectoryInheritedIgnored(state, dirState.path)) continue
    batches.push({
      directory: dirState.path,
      directoryKey,
      generation: dirState.ignoredGeneration,
      names: [...names],
    })
  }
  return batches
}

function isDirectoryInheritedIgnored(
  state: DirectoryTreeState,
  dirPath: HostPath,
): boolean {
  let cursor = dirPath
  while (containsHostPath(state.root, cursor) && !hostPathEquals(state.root, cursor)) {
    const parent = dirnameHostPath(cursor)
    const parentState = state.directories.get(treePathKey(parent))
    if (parentState?.ignoredNames.has(basenameHostPath(cursor))) return true
    cursor = parent
  }
  return false
}

function findFirstExpandedSpanEndingAfter(
  spans: readonly ExpandedChildSpan[],
  relStart: number,
): number {
  let low = 0
  let high = spans.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const span = spans[mid]!
    const prevExtra = mid > 0 ? spans[mid - 1]!.cumulativeExtraRows : 0
    if (span.childIndex + prevExtra + 1 + span.extraRows > relStart) high = mid
    else low = mid + 1
  }
  return low
}

function extraRowsBeforeChild(
  spans: readonly ExpandedChildSpan[],
  childIndex: number,
): number {
  let low = 0
  let high = spans.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (spans[mid]!.childIndex < childIndex) low = mid + 1
    else high = mid
  }
  return low > 0 ? spans[low - 1]!.cumulativeExtraRows : 0
}
