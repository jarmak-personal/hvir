import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
} from 'react'

import {
  dirnameHostPath,
  hostPath,
  hostPathEquals,
  type DirEntry,
  type FileType,
  type HostPath,
} from '../../../shared'
import type { DirectoryTreeRevealRequest } from './directory-tree-reveal'
import {
  prepareDirectoryListingChunked,
  prepareDirectoryListingSync,
  SYNC_DIRECTORY_SORT_LIMIT,
  type PreparedDirectoryListing,
} from './directory-entry-sort'
import {
  applyDirectoryEntries,
  applyDirectoryError,
  applyIgnoredBatch,
  applySymlinkResolution,
  buildTreeMetrics,
  closeDirectorySubtree,
  collectUncheckedIgnoreBatches,
  computeVirtualWindow,
  createInitialTreeState,
  DEFAULT_TREE_VIEWPORT_HEIGHT,
  findPathFlatIndex,
  markDirectoryLoading,
  nextRevealStep,
  openDirectoryState,
  resetIgnoredCache,
  resolveTreeKeyboardTarget,
  sliceTreeRows,
  TREE_OVERSCAN_ROWS,
  TREE_ROW_HEIGHT,
  treePathKey,
  treeRowDomKey,
  type DirectoryKey,
  type DirectoryTreeRow,
  type DirectoryTreeState,
  type FileTreeRow,
} from './directory-tree-model'
import type { TreeGitDecorations } from './git-status-decoration'
import {
  DirectoryTreeRowView,
  type DirectoryTreeDropTarget,
  type DirectoryTreeEntryActions,
} from './DirectoryTreeRow'
import { PathCopyMenu } from '../path-copy/PathCopyMenu'
import { usePathCopyMenu } from '../path-copy/use-path-copy-menu'

export type {
  DirectoryTreeDropTarget,
  DirectoryTreeEntryActions,
} from './DirectoryTreeRow'
export { FileTreeName } from './DirectoryTreeRow'
export type { DirectoryTreeRevealRequest } from './directory-tree-reveal'

export interface DirectoryTreeProps {
  readonly root: HostPath
  readonly rootLabel?: string
  readonly loadEntries: (path: HostPath) => Promise<readonly DirEntry[]>
  readonly loadIgnoredEntries?: (
    directory: HostPath,
    names: readonly string[],
  ) => Promise<ReadonlySet<string>>
  readonly resolveEntry?: (path: HostPath) => Promise<FileType>
  readonly refreshVersion?: number
  readonly ignoredRefreshVersion?: number
  readonly gitDecorations?: TreeGitDecorations
  readonly selected?: HostPath
  readonly revealRequest?: DirectoryTreeRevealRequest
  readonly pathCopyRoot?: HostPath
  readonly entryActions?: DirectoryTreeEntryActions
  readonly isDraggable?: (path: HostPath, type: FileType) => boolean
  readonly dropTarget?: DirectoryTreeDropTarget
  readonly showFiles?: boolean
  readonly onSelectDirectory?: (path: HostPath) => void
  readonly onOpenFile?: (
    path: HostPath,
    pinned: boolean,
    source: 'pointer' | 'keyboard',
  ) => void
  readonly onPointerActivate?: () => void
  readonly onExpandedChange?: (path: HostPath, expanded: boolean) => void
}

interface ViewportMetrics {
  readonly visibleTop: number
  readonly viewportHeight: number
}

interface ActiveLoadRecord {
  readonly generation: number
  readonly signature: string
}

interface ActiveIgnoreRecord {
  readonly generation: number
  readonly pending: Set<string>
}

interface ActiveSymlinkRecord {
  readonly generation: number
  readonly signature: string
  readonly parentKey: DirectoryKey
}

const EMPTY_IGNORED: ReadonlySet<string> = new Set()

/**
 * Lazy, virtualized host-qualified tree presentation shared by the active Files
 * rail and the pre-project folder picker. Callers own transport, confinement,
 * and what selecting a node means; the tree bounds mounted rows and synchronous
 * listing work, owns expansion/loading/error lifetimes, and scrolls only for
 * keyboard navigation or an explicit reveal request.
 */
export function DirectoryTree({
  root,
  rootLabel = root.path,
  loadEntries,
  loadIgnoredEntries,
  resolveEntry,
  refreshVersion = 0,
  ignoredRefreshVersion = 0,
  gitDecorations,
  selected,
  revealRequest,
  pathCopyRoot,
  entryActions,
  isDraggable,
  dropTarget,
  showFiles = true,
  onSelectDirectory,
  onOpenFile,
  onPointerActivate,
  onExpandedChange,
}: DirectoryTreeProps): ReactElement {
  const stableRoot = useMemo(
    () => hostPath(root.hostId, root.path),
    [root.hostId, root.path],
  )
  const rootKey = treePathKey(stableRoot)
  const pathCopyMenu = usePathCopyMenu(pathCopyRoot)
  const actions = useMemo<DirectoryTreeEntryActions | undefined>(
    () =>
      entryActions ??
      (pathCopyRoot
        ? {
            openFromPointer: (
              event: MouseEvent<HTMLElement>,
              target: HostPath,
              label: string,
            ) => pathCopyMenu.openFromPointer(event, target, label),
            openFromKeyboard: (
              event: KeyboardEvent<HTMLElement>,
              target: HostPath,
              label: string,
            ) => pathCopyMenu.openFromKeyboard(event, target, label),
          }
        : undefined),
    [entryActions, pathCopyMenu, pathCopyRoot],
  )

  const [treeState, setTreeState] = useState<DirectoryTreeState>(() =>
    createInitialTreeState(stableRoot, ignoredRefreshVersion),
  )
  const [viewport, setViewport] = useState<ViewportMetrics>({
    visibleTop: 0,
    viewportHeight: DEFAULT_TREE_VIEWPORT_HEIGHT,
  })

  const treeRef = useRef<HTMLDivElement>(null)
  const lastRootRef = useRef(stableRoot)
  const scrollContainerRef = useRef<HTMLElement | null>(null)
  const rowElementsRef = useRef(new Map<string, HTMLButtonElement>())
  const treeGenerationRef = useRef(1)
  const nextOperationGenerationRef = useRef(1)
  const activeLoadsRef = useRef(new Map<DirectoryKey, ActiveLoadRecord>())
  const activeIgnoresRef = useRef(new Map<DirectoryKey, ActiveIgnoreRecord>())
  const activeSymlinksRef = useRef(new Map<DirectoryKey, ActiveSymlinkRecord>())
  const reportedExpandedRef = useRef(new Map<DirectoryKey, HostPath>())
  const pendingFocusKeyRef = useRef<string | undefined>(undefined)
  const satisfiedRevealRef = useRef<string | undefined>(undefined)
  const loadFnVersionRef = useRef({ fn: loadEntries, version: 0 })
  if (loadFnVersionRef.current.fn !== loadEntries) {
    loadFnVersionRef.current = {
      fn: loadEntries,
      version: loadFnVersionRef.current.version + 1,
    }
  }
  const resolveFnVersionRef = useRef({ fn: resolveEntry, version: 0 })
  if (resolveFnVersionRef.current.fn !== resolveEntry) {
    resolveFnVersionRef.current = {
      fn: resolveEntry,
      version: resolveFnVersionRef.current.version + 1,
    }
  }
  const loadSignature = `${loadFnVersionRef.current.version}:${refreshVersion}`
  const resolveSignature = `${resolveFnVersionRef.current.version}:${refreshVersion}`
  const ignoredVersionRef = useRef(ignoredRefreshVersion)
  const onExpandedChangeRef = useRef(onExpandedChange)
  onExpandedChangeRef.current = onExpandedChange

  const effectiveState = hostPathEquals(treeState.root, stableRoot)
    ? treeState
    : createInitialTreeState(stableRoot, ignoredRefreshVersion)

  useEffect(() => {
    if (hostPathEquals(lastRootRef.current, stableRoot)) return
    lastRootRef.current = stableRoot
    treeGenerationRef.current += 1
    activeLoadsRef.current.clear()
    activeIgnoresRef.current.clear()
    activeSymlinksRef.current.clear()
    pendingFocusKeyRef.current = undefined
    satisfiedRevealRef.current = undefined
    setTreeState(createInitialTreeState(stableRoot, ignoredRefreshVersion))
    setViewport((prev) => (prev.visibleTop === 0 ? prev : { ...prev, visibleTop: 0 }))
  }, [ignoredRefreshVersion, rootKey, stableRoot])

  useEffect(() => {
    const reported = reportedExpandedRef.current
    const loads = activeLoadsRef.current
    const ignores = activeIgnoresRef.current
    const symlinks = activeSymlinksRef.current
    return () => {
      treeGenerationRef.current += 1
      loads.clear()
      ignores.clear()
      symlinks.clear()
      for (const path of reported.values()) onExpandedChangeRef.current?.(path, false)
      reported.clear()
    }
  }, [])

  useEffect(() => {
    if (ignoredVersionRef.current === ignoredRefreshVersion) return
    ignoredVersionRef.current = ignoredRefreshVersion
    activeIgnoresRef.current.clear()
    setTreeState((prev) => resetIgnoredCache(prev, ignoredRefreshVersion))
  }, [ignoredRefreshVersion])

  useEffect(() => {
    const reported = reportedExpandedRef.current
    const currentlyOpen = new Map<DirectoryKey, HostPath>()
    for (const [key, dirState] of effectiveState.directories) {
      if (dirState.open) currentlyOpen.set(key, dirState.path)
    }
    for (const [key, path] of reported) {
      if (!currentlyOpen.has(key)) {
        onExpandedChange?.(path, false)
        reported.delete(key)
      }
    }
    for (const [key, path] of currentlyOpen) {
      if (!reported.has(key)) {
        onExpandedChange?.(path, true)
        reported.set(key, path)
      }
    }
  }, [effectiveState.directories, onExpandedChange])

  useEffect(() => {
    const activeLoads = activeLoadsRef.current
    for (const key of activeLoads.keys()) {
      if (!effectiveState.directories.get(key)?.open) activeLoads.delete(key)
    }
    const activeIgnores = activeIgnoresRef.current
    for (const key of activeIgnores.keys()) {
      if (!effectiveState.directories.get(key)?.open) activeIgnores.delete(key)
    }
    const activeSymlinks = activeSymlinksRef.current
    for (const [key, record] of activeSymlinks) {
      if (!effectiveState.directories.get(record.parentKey)?.open) {
        activeSymlinks.delete(key)
      }
    }

    const toLoad: {
      readonly key: DirectoryKey
      readonly path: HostPath
      readonly generation: number
      readonly previous?: PreparedDirectoryListing
    }[] = []
    for (const [key, dirState] of effectiveState.directories) {
      if (!dirState.open) continue
      if (activeLoads.get(key)?.signature === loadSignature) continue
      const generation = ++nextOperationGenerationRef.current
      activeLoads.set(key, { generation, signature: loadSignature })
      toLoad.push({
        key,
        path: dirState.path,
        generation,
        previous: dirState.loadedOnce
          ? {
              entries: dirState.entries,
              directoryLikeCount: dirState.directoryLikeCount,
              dirOnlyEntries: dirState.dirOnlyEntries,
            }
          : undefined,
      })
    }
    if (toLoad.length === 0) return

    const treeGeneration = treeGenerationRef.current
    setTreeState((prev) => {
      let next = prev
      for (const item of toLoad)
        next = markDirectoryLoading(next, item.path, item.generation)
      return next
    })

    for (const item of toLoad) {
      const isCancelled = (): boolean =>
        treeGenerationRef.current !== treeGeneration ||
        activeLoadsRef.current.get(item.key)?.generation !== item.generation

      void loadEntries(item.path).then(
        (rawEntries) => {
          if (isCancelled()) return
          if (rawEntries.length <= SYNC_DIRECTORY_SORT_LIMIT) {
            const prepared = prepareDirectoryListingSync(rawEntries)
            if (isCancelled()) return
            setTreeState((prev) =>
              applyDirectoryEntries(prev, item.path, item.generation, prepared),
            )
            return
          }
          void prepareDirectoryListingChunked(rawEntries, {
            isCancelled,
            previous: item.previous,
          }).then((prepared) => {
            if (!prepared || isCancelled()) return
            setTreeState((prev) =>
              applyDirectoryEntries(prev, item.path, item.generation, prepared),
            )
          })
        },
        (reason: unknown) => {
          if (isCancelled()) return
          const message = reason instanceof Error ? reason.message : String(reason)
          setTreeState((prev) =>
            applyDirectoryError(prev, item.path, item.generation, message),
          )
        },
      )
    }
  }, [effectiveState.directories, loadEntries, loadSignature])

  const hasResolveEntry = Boolean(resolveEntry)
  const metrics = useMemo(
    () => buildTreeMetrics(effectiveState, showFiles, hasResolveEntry),
    [effectiveState, hasResolveEntry, showFiles],
  )
  const windowRange = useMemo(
    () =>
      computeVirtualWindow(
        metrics.totalRows,
        viewport.visibleTop,
        viewport.viewportHeight,
        TREE_ROW_HEIGHT,
        TREE_OVERSCAN_ROWS,
      ),
    [metrics.totalRows, viewport.viewportHeight, viewport.visibleTop],
  )
  const visibleRows = useMemo(
    () =>
      sliceTreeRows(effectiveState, metrics, {
        rootLabel,
        showFiles,
        hasResolveEntry,
        start: windowRange.start,
        end: windowRange.end,
      }),
    [
      effectiveState,
      hasResolveEntry,
      metrics,
      rootLabel,
      showFiles,
      windowRange.end,
      windowRange.start,
    ],
  )

  useEffect(() => {
    const treeElement = treeRef.current
    if (!treeElement) return
    const scrollContainer = findScrollContainer(treeElement)
    scrollContainerRef.current = scrollContainer

    const syncViewport = (): void => {
      const measured = measureViewport(treeElement, scrollContainer)
      if (measured.hidden) return
      setViewport((current) =>
        Math.abs(current.visibleTop - measured.visibleTop) < 1 &&
        Math.abs(current.viewportHeight - measured.viewportHeight) < 1
          ? current
          : { visibleTop: measured.visibleTop, viewportHeight: measured.viewportHeight },
      )
    }

    syncViewport()
    const scrollTarget: EventTarget = scrollContainer ?? window
    scrollTarget.addEventListener('scroll', syncViewport, { passive: true })
    window.addEventListener('resize', syncViewport, { passive: true })

    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncViewport)
      observer.observe(treeElement)
      if (scrollContainer && scrollContainer !== treeElement) {
        observer.observe(scrollContainer)
      }
    }
    return () => {
      scrollTarget.removeEventListener('scroll', syncViewport)
      window.removeEventListener('resize', syncViewport)
      observer?.disconnect()
    }
  }, [rootKey])

  const scrollFlatIndexIntoView = useCallback(
    (flatIndex: number): void => {
      const treeElement = treeRef.current
      if (!treeElement) return
      const scrollContainer =
        scrollContainerRef.current ?? findScrollContainer(treeElement)
      const measured = measureViewport(treeElement, scrollContainer)
      const rowTop = flatIndex * TREE_ROW_HEIGHT
      const rowBottom = rowTop + TREE_ROW_HEIGHT
      const currentTop = measured.hidden ? viewport.visibleTop : measured.visibleTop
      const currentHeight = measured.hidden
        ? viewport.viewportHeight
        : measured.viewportHeight

      let nextVisibleTop = currentTop
      if (rowTop < currentTop) nextVisibleTop = rowTop
      else if (rowBottom > currentTop + currentHeight) {
        nextVisibleTop = Math.max(0, rowBottom - currentHeight)
      }
      if (nextVisibleTop === currentTop) return

      const delta = nextVisibleTop - currentTop
      if (scrollContainer) {
        scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop + delta)
      } else if (typeof window.scrollBy === 'function') {
        window.scrollBy(0, delta)
      }
      setViewport((prev) => ({
        visibleTop: nextVisibleTop,
        viewportHeight: currentHeight || prev.viewportHeight,
      }))
    },
    [viewport.viewportHeight, viewport.visibleTop],
  )

  const openDirectory = useCallback(
    (path: HostPath): void => {
      const loadGen = ++nextOperationGenerationRef.current
      const ignoredGen = ++nextOperationGenerationRef.current
      setTreeState((prev) =>
        openDirectoryState(prev, path, ignoredRefreshVersion, loadGen, ignoredGen),
      )
    },
    [ignoredRefreshVersion],
  )

  const closeDirectory = useCallback(
    (path: HostPath): void => {
      setTreeState((prev) => closeDirectorySubtree(prev, path, ignoredRefreshVersion))
    },
    [ignoredRefreshVersion],
  )

  const toggleDirectory = useCallback(
    (path: HostPath, currentlyOpen: boolean, isSelected: boolean): void => {
      if (onSelectDirectory) {
        onSelectDirectory(path)
        if (isSelected && currentlyOpen) closeDirectory(path)
        else if (!currentlyOpen) openDirectory(path)
      } else if (currentlyOpen) {
        closeDirectory(path)
      } else {
        openDirectory(path)
      }
    },
    [closeDirectory, onSelectDirectory, openDirectory],
  )

  const revealStep = useMemo(
    () =>
      revealRequest
        ? nextRevealStep(effectiveState, revealRequest.path, showFiles, hasResolveEntry)
        : undefined,
    [effectiveState, hasResolveEntry, revealRequest, showFiles],
  )

  useEffect(() => {
    if (!revealRequest || !revealStep) return
    const revealKey = `${revealRequest.token}:${treePathKey(revealRequest.path)}`
    if (satisfiedRevealRef.current === revealKey) return

    if (revealStep.kind === 'open-directory') {
      openDirectory(revealStep.path)
      return
    }
    if (revealStep.kind !== 'ready') return

    const flatIndex = findPathFlatIndex(
      effectiveState,
      metrics,
      revealStep.targetPath,
      showFiles,
    )
    if (flatIndex === undefined) return

    scrollFlatIndexIntoView(flatIndex)
    const rowElement = rowElementsRef.current.get(treeRowDomKey(revealStep.targetPath))
    if (rowElement) {
      rowElement.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      satisfiedRevealRef.current = revealKey
    }
  }, [
    effectiveState,
    metrics,
    openDirectory,
    revealRequest,
    revealStep,
    scrollFlatIndexIntoView,
    showFiles,
    visibleRows,
  ])

  useEffect(() => {
    if (!resolveEntry) return
    const activeSymlinks = activeSymlinksRef.current
    const candidates: HostPath[] = []
    for (const row of visibleRows) {
      if (
        (row.kind === 'file' && row.entryType === 'symlink') ||
        (row.kind === 'directory' && row.linked)
      ) {
        candidates.push(row.path)
      }
    }
    if (revealStep?.kind === 'resolve-symlink') candidates.push(revealStep.path)

    const treeGeneration = treeGenerationRef.current
    for (const candidate of candidates) {
      const key = treePathKey(candidate)
      if (activeSymlinks.get(key)?.signature === resolveSignature) continue
      const generation = ++nextOperationGenerationRef.current
      activeSymlinks.set(key, {
        generation,
        signature: resolveSignature,
        parentKey: treePathKey(dirnameHostPath(candidate)),
      })

      const isCancelled = (): boolean =>
        treeGenerationRef.current !== treeGeneration ||
        activeSymlinksRef.current.get(key)?.generation !== generation

      void resolveEntry(candidate).then(
        (targetType) => {
          if (isCancelled()) return
          setTreeState((prev) =>
            applySymlinkResolution(prev, candidate, refreshVersion, generation, {
              ok: true,
              targetType,
            }),
          )
        },
        (reason: unknown) => {
          if (isCancelled()) return
          setTreeState((prev) =>
            applySymlinkResolution(prev, candidate, refreshVersion, generation, {
              ok: false,
              error: reason instanceof Error ? reason.message : String(reason),
            }),
          )
        },
      )
    }
  }, [refreshVersion, resolveEntry, resolveSignature, revealStep, visibleRows])

  useEffect(() => {
    if (!loadIgnoredEntries) {
      activeIgnoresRef.current.clear()
      return
    }
    const batches = collectUncheckedIgnoreBatches(
      effectiveState,
      visibleRows,
      ignoredRefreshVersion,
    )
    if (batches.length === 0) return

    const treeGeneration = treeGenerationRef.current
    for (const batch of batches) {
      let record = activeIgnoresRef.current.get(batch.directoryKey)
      if (!record || record.generation !== batch.generation) {
        record = { generation: batch.generation, pending: new Set() }
        activeIgnoresRef.current.set(batch.directoryKey, record)
      }
      const namesToFetch = batch.names.filter((name) => !record.pending.has(name))
      if (namesToFetch.length === 0) continue
      for (const name of namesToFetch) record.pending.add(name)

      const isCancelled = (): boolean =>
        treeGenerationRef.current !== treeGeneration ||
        activeIgnoresRef.current.get(batch.directoryKey)?.generation !== batch.generation

      const clearPending = (): void => {
        const current = activeIgnoresRef.current.get(batch.directoryKey)
        if (current?.generation !== batch.generation) return
        for (const name of namesToFetch) current.pending.delete(name)
      }

      void loadIgnoredEntries(batch.directory, namesToFetch).then(
        (ignoredResult) => {
          clearPending()
          if (isCancelled()) return
          setTreeState((prev) =>
            applyIgnoredBatch(
              prev,
              batch.directory,
              batch.generation,
              namesToFetch,
              ignoredResult,
            ),
          )
        },
        () => {
          clearPending()
          if (isCancelled()) return
          setTreeState((prev) =>
            applyIgnoredBatch(
              prev,
              batch.directory,
              batch.generation,
              namesToFetch,
              EMPTY_IGNORED,
            ),
          )
        },
      )
    }
  }, [effectiveState, ignoredRefreshVersion, loadIgnoredEntries, visibleRows])

  useLayoutEffect(() => {
    const pendingKey = pendingFocusKeyRef.current
    if (!pendingKey) return
    const element = rowElementsRef.current.get(pendingKey)
    if (!element) return
    pendingFocusKeyRef.current = undefined
    element.focus({ preventScroll: true })
  }, [visibleRows])

  const registerRowElement = useCallback(
    (domKey: string, element: HTMLButtonElement | null): void => {
      if (element) rowElementsRef.current.set(domKey, element)
      else rowElementsRef.current.delete(domKey)
    },
    [],
  )

  const handleRowKeyDown = useCallback(
    (
      event: KeyboardEvent<HTMLButtonElement>,
      row: DirectoryTreeRow | FileTreeRow,
    ): void => {
      const actionType: FileType =
        row.kind === 'directory' ? (row.linked ? 'symlink' : 'dir') : row.entryType
      if (actions?.openFromKeyboard(event, row.path, row.label, actionType)) return
      const action = resolveTreeKeyboardTarget(effectiveState, metrics, row, event.key, {
        rootLabel,
        showFiles,
        hasResolveEntry,
      })
      if (action.kind === 'none') return
      event.preventDefault()
      if (action.kind === 'expand') {
        openDirectory(action.path)
        return
      }
      if (action.kind === 'collapse') {
        closeDirectory(action.path)
        return
      }
      scrollFlatIndexIntoView(action.flatIndex)
      const mounted = rowElementsRef.current.get(action.rowKey)
      if (mounted) {
        pendingFocusKeyRef.current = undefined
        mounted.focus({ preventScroll: true })
      } else {
        pendingFocusKeyRef.current = action.rowKey
      }
    },
    [
      actions,
      closeDirectory,
      effectiveState,
      hasResolveEntry,
      metrics,
      openDirectory,
      rootLabel,
      scrollFlatIndexIntoView,
      showFiles,
    ],
  )

  const topSpacerHeight = windowRange.start * TREE_ROW_HEIGHT
  const bottomSpacerHeight =
    Math.max(0, metrics.totalRows - windowRange.end) * TREE_ROW_HEIGHT

  return (
    <>
      <div ref={treeRef} className="directory-tree" role="tree">
        {topSpacerHeight > 0 ? (
          <div
            className="tree-virtual-spacer"
            aria-hidden="true"
            style={{ height: topSpacerHeight }}
          />
        ) : null}
        {visibleRows.map((row) => (
          <DirectoryTreeRowView
            key={row.key}
            row={row}
            selected={selected}
            gitDecorations={gitDecorations}
            dropTarget={dropTarget}
            isDraggable={isDraggable}
            actions={actions}
            registerRowElement={registerRowElement}
            toggleDirectory={toggleDirectory}
            onOpenFile={onOpenFile}
            onPointerActivate={onPointerActivate}
            handleRowKeyDown={handleRowKeyDown}
          />
        ))}
        {bottomSpacerHeight > 0 ? (
          <div
            className="tree-virtual-spacer"
            aria-hidden="true"
            style={{ height: bottomSpacerHeight }}
          />
        ) : null}
      </div>
      {pathCopyRoot && !entryActions ? (
        <PathCopyMenu workspaceRoot={pathCopyRoot} controller={pathCopyMenu} />
      ) : null}
    </>
  )
}

function findScrollContainer(element: HTMLElement): HTMLElement | null {
  let current: HTMLElement | null = element
  while (current) {
    const overflowY = getComputedStyle(current).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return current
    }
    current = current.parentElement
  }
  return null
}

function measureViewport(
  treeElement: HTMLElement,
  scrollContainer: HTMLElement | null,
): {
  readonly visibleTop: number
  readonly viewportHeight: number
  readonly hidden: boolean
} {
  if (
    treeElement.closest('[hidden]') !== null ||
    getComputedStyle(treeElement).display === 'none' ||
    (scrollContainer && getComputedStyle(scrollContainer).display === 'none')
  ) {
    return { visibleTop: 0, viewportHeight: 0, hidden: true }
  }

  if (scrollContainer === treeElement) {
    return {
      visibleTop: Math.max(0, treeElement.scrollTop),
      viewportHeight:
        treeElement.clientHeight > 0
          ? treeElement.clientHeight
          : DEFAULT_TREE_VIEWPORT_HEIGHT,
      hidden: false,
    }
  }

  if (scrollContainer) {
    const containerRect = scrollContainer.getBoundingClientRect()
    const treeRect = treeElement.getBoundingClientRect()
    if (containerRect.height > 0) {
      const visibleTop = Math.max(0, containerRect.top - treeRect.top)
      const visibleBottom = Math.max(visibleTop, containerRect.bottom - treeRect.top)
      return {
        visibleTop,
        viewportHeight: Math.max(TREE_ROW_HEIGHT, visibleBottom - visibleTop),
        hidden: false,
      }
    }
    return {
      visibleTop: Math.max(0, scrollContainer.scrollTop),
      viewportHeight: DEFAULT_TREE_VIEWPORT_HEIGHT,
      hidden: false,
    }
  }

  const treeRect = treeElement.getBoundingClientRect()
  const windowHeight =
    typeof window !== 'undefined' && window.innerHeight > 0
      ? window.innerHeight
      : DEFAULT_TREE_VIEWPORT_HEIGHT
  if (treeRect.height > 0) {
    const visibleTop = Math.max(0, -treeRect.top)
    const visibleBottom = Math.max(visibleTop, windowHeight - treeRect.top)
    return {
      visibleTop,
      viewportHeight: Math.max(TREE_ROW_HEIGHT, visibleBottom - visibleTop),
      hidden: false,
    }
  }
  return {
    visibleTop: typeof window !== 'undefined' ? Math.max(0, window.scrollY) : 0,
    viewportHeight: DEFAULT_TREE_VIEWPORT_HEIGHT,
    hidden: false,
  }
}
