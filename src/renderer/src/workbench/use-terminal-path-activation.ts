import { useCallback, useEffect, useRef, useState } from 'react'
import { useWorkspaceDirectoryReveal } from './use-workspace-directory-reveal'
import type { DirectoryTreeRevealRequest } from '../tree/directory-tree-reveal'

import {
  containsHostPath,
  hostPathEquals,
  unwrapOperation,
  type FilenameSearchResponse,
  type FilenameSearchResult,
  type HvirApi,
  type HostPath,
  type ResolveEntryResponse,
} from '../../../shared'
import type { ResolvedTerminalFileTarget } from '../terminal/terminal-file-link'
import type { ViewerNavigationPosition } from '../viewer/tab-state'

let nextTerminalBareNameSearchRequestId = 0

export interface TerminalBareNamePickerCandidate {
  readonly path: HostPath
  /** POSIX path relative to the active workspace, e.g. `docs/design.md`. */
  readonly relativePath: string
}

export interface TerminalBareNamePickerRequest {
  readonly bareName: string
  readonly root: HostPath
  readonly matches: readonly TerminalBareNamePickerCandidate[]
  readonly incomplete: boolean
  readonly position?: Omit<ViewerNavigationPosition, 'serial'>
}

export interface TerminalPathActivationPorts {
  readonly resolveEntry: (path: HostPath) => Promise<ResolveEntryResponse>
  readonly searchBareName?: (
    root: HostPath,
    bareName: string,
    requestId: number,
  ) => Promise<FilenameSearchResponse>
  readonly cancelBareNameSearch?: (requestId: number) => void
  readonly openFile: (
    path: HostPath,
    position?: Omit<ViewerNavigationPosition, 'serial'>,
  ) => void
  readonly revealDirectory: (path: HostPath) => void
  readonly showBareNamePicker?: (request: TerminalBareNamePickerRequest) => void
  readonly clearBareNamePicker?: () => void
}

/**
 * Routes an already-authorized terminal path without giving the terminal or
 * composition root filesystem policy. Workspace generations reject late
 * classification and bare-name search completions after navigation.
 */
export class TerminalPathActivationCoordinator {
  private root: HostPath | undefined
  private generation = 0
  private pendingSearchRequestId: number | undefined
  private activePicker:
    | {
        readonly generation: number
        readonly request: TerminalBareNamePickerRequest
      }
    | undefined

  constructor(private ports: TerminalPathActivationPorts) {}

  update(root: HostPath | undefined, ports: TerminalPathActivationPorts): void {
    const changed = !sameOptionalPath(this.root, root)
    this.ports = ports
    if (changed) {
      this.generation += 1
      this.cancelPendingSearch()
      this.clearPicker()
    }
    this.root = root
  }

  invalidate(): void {
    this.generation += 1
    this.cancelPendingSearch()
    this.clearPicker()
  }

  selectBareNameMatch(path: HostPath): void {
    const picker = this.activePicker
    if (
      !picker ||
      picker.generation !== this.generation ||
      !sameOptionalPath(this.root, picker.request.root)
    ) {
      return
    }
    const chosen = picker.request.matches.find((candidate) =>
      hostPathEquals(candidate.path, path),
    )
    if (!chosen) return
    const position = picker.request.position
    this.clearPicker()
    this.ports.openFile(chosen.path, position)
  }

  dismissBareNamePicker(): void {
    this.clearPicker()
  }

  async activate(target: ResolvedTerminalFileTarget): Promise<void> {
    const root = this.root
    if (!root || target.path.hostId !== root.hostId) return
    const external = !containsHostPath(root, target.path)
    const generation = (this.generation += 1)
    this.cancelPendingSearch()
    this.clearPicker()
    const position = targetPosition(target)
    // Opening first lets the viewer show missing/unreadable document errors.
    if (external) {
      this.ports.openFile(target.path, position)
      return
    }
    const resolveEntry = this.ports.resolveEntry
    let entry: ResolveEntryResponse
    try {
      entry = await resolveEntry(target.path)
    } catch (reason) {
      if (generation !== this.generation || !sameOptionalPath(root, this.root)) return
      if (target.bareName && this.ports.searchBareName && isMissingEntryError(reason)) {
        await this.resolveBareName(root, target, target.bareName, position, generation)
        return
      }
      this.ports.openFile(target.path, position)
      return
    }
    if (
      generation !== this.generation ||
      !sameOptionalPath(root, this.root) ||
      !hostPathEquals(entry.path, target.path)
    ) {
      return
    }
    if (entry.type === 'dir') this.ports.revealDirectory(entry.path)
    else {
      this.ports.openFile(target.path, position)
    }
  }

  private async resolveBareName(
    root: HostPath,
    target: ResolvedTerminalFileTarget,
    bareName: string,
    position: Omit<ViewerNavigationPosition, 'serial'> | undefined,
    generation: number,
  ): Promise<void> {
    const search = this.ports.searchBareName
    if (!search) {
      this.ports.openFile(target.path, position)
      return
    }
    const requestId = ++nextTerminalBareNameSearchRequestId
    this.pendingSearchRequestId = requestId
    let response: FilenameSearchResponse
    try {
      response = await search(root, bareName, requestId)
    } catch {
      if (generation === this.generation && sameOptionalPath(root, this.root)) {
        this.ports.openFile(target.path, position)
      }
      return
    } finally {
      if (this.pendingSearchRequestId === requestId) {
        this.pendingSearchRequestId = undefined
      }
    }
    if (generation !== this.generation || !sameOptionalPath(root, this.root)) return
    const matches = response.results
      .filter((item) => containsHostPath(root, item.path))
      .map((item) => ({
        path: item.path,
        relativePath: relativeMatchPath(item),
      }))
    const incomplete = response.traversalTruncated || response.resultsTruncated
    if (!incomplete && matches.length === 0) {
      this.ports.openFile(target.path, position)
      return
    }
    if (!incomplete && matches.length === 1) {
      this.ports.openFile(matches[0]!.path, position)
      return
    }
    const request: TerminalBareNamePickerRequest = {
      bareName,
      root,
      matches,
      incomplete,
      ...(position ? { position } : {}),
    }
    this.activePicker = { generation, request }
    this.ports.showBareNamePicker?.(request)
  }

  private cancelPendingSearch(): void {
    const requestId = this.pendingSearchRequestId
    if (requestId === undefined) return
    this.pendingSearchRequestId = undefined
    this.ports.cancelBareNameSearch?.(requestId)
  }

  private clearPicker(): void {
    if (!this.activePicker) return
    this.activePicker = undefined
    this.ports.clearBareNamePicker?.()
  }
}

interface UseTerminalPathActivationOptions {
  readonly root?: HostPath
  readonly workspaceId?: string
  readonly selectedFile?: HostPath
  readonly searchRefreshVersion?: number
  readonly openFile: (
    path: HostPath,
    position?: Omit<ViewerNavigationPosition, 'serial'>,
  ) => void
  readonly revealDirectory: () => void
}

export function useTerminalPathActivation({
  root,
  workspaceId,
  selectedFile,
  searchRefreshVersion = 0,
  openFile,
  revealDirectory,
}: UseTerminalPathActivationOptions): {
  readonly activate: (target: ResolvedTerminalFileTarget) => void
  readonly revealRequest?: DirectoryTreeRevealRequest
  readonly bareNamePicker?: TerminalBareNamePickerRequest
  readonly selectBareNameMatch: (path: HostPath) => void
  readonly dismissBareNamePicker: () => void
} {
  const mounted = useRef(false)
  const rendering = useRef(false)
  const callbacks = useRef({ openFile, searchRefreshVersion })
  const [bareNamePicker, setBareNamePicker] = useState<TerminalBareNamePickerRequest>()
  const directoryReveal = useWorkspaceDirectoryReveal(
    root,
    selectedFile,
    workspaceId,
    revealDirectory,
  )
  callbacks.current = { openFile, searchRefreshVersion }
  const ports: TerminalPathActivationPorts = {
    resolveEntry,
    searchBareName: (searchRoot, bareName, requestId) =>
      searchBareName(
        searchRoot,
        bareName,
        callbacks.current.searchRefreshVersion,
        requestId,
      ),
    cancelBareNameSearch,
    openFile: (path, position) => {
      if (!mounted.current) return
      directoryReveal.clear()
      callbacks.current.openFile(path, position)
    },
    revealDirectory: directoryReveal.reveal,
    showBareNamePicker: (request) => {
      if (!mounted.current) return
      setBareNamePicker(request)
    },
    clearBareNamePicker: () => {
      if (!mounted.current || rendering.current) return
      setBareNamePicker(undefined)
    },
  }
  const coordinator = useRef<TerminalPathActivationCoordinator | undefined>(undefined)
  coordinator.current ??= new TerminalPathActivationCoordinator(ports)
  rendering.current = true
  coordinator.current.update(root, ports)
  rendering.current = false

  const rootKey = root ? `${root.hostId}:${root.path}` : undefined
  useEffect(() => {
    setBareNamePicker(undefined)
  }, [rootKey])

  useEffect(() => {
    mounted.current = true
    const active = coordinator.current
    return () => {
      mounted.current = false
      active?.invalidate()
    }
  }, [])

  const activate = useCallback((target: ResolvedTerminalFileTarget): void => {
    void coordinator.current?.activate(target)
  }, [])
  const selectBareNameMatch = useCallback((path: HostPath): void => {
    coordinator.current?.selectBareNameMatch(path)
  }, [])
  const dismissBareNamePicker = useCallback((): void => {
    coordinator.current?.dismissBareNamePicker()
  }, [])

  const visiblePicker =
    bareNamePicker && root && hostPathEquals(bareNamePicker.root, root)
      ? bareNamePicker
      : undefined
  return {
    activate,
    revealRequest: directoryReveal.request,
    bareNamePicker: visiblePicker,
    selectBareNameMatch,
    dismissBareNamePicker,
  }
}

async function resolveEntry(path: HostPath): Promise<ResolveEntryResponse> {
  const api = (globalThis as unknown as { readonly window: { readonly hvir: HvirApi } })
    .window.hvir
  return api.invoke('fs:resolve-entry', { path }).then(unwrapOperation)
}

async function searchBareName(
  root: HostPath,
  bareName: string,
  refreshVersion: number,
  requestId: number,
): Promise<FilenameSearchResponse> {
  const api = (globalThis as unknown as { readonly window: { readonly hvir: HvirApi } })
    .window.hvir
  return api
    .invoke('fs:filename-search', {
      root,
      query: bareName,
      includeIgnored: false,
      refreshVersion,
      requestId,
      consumer: 'terminal-link',
      exactName: true,
      sortByMtime: true,
    })
    .then(unwrapOperation)
}

function cancelBareNameSearch(requestId: number): void {
  const api = (globalThis as unknown as { readonly window?: { readonly hvir?: HvirApi } })
    .window?.hvir
  api?.send('fs:filename-search-cancel', { requestId, consumer: 'terminal-link' })
}

function relativeMatchPath(item: FilenameSearchResult): string {
  return item.parentPath === '.' ? item.name : `${item.parentPath}/${item.name}`
}

function isMissingEntryError(reason: unknown): boolean {
  const message = reason instanceof Error ? reason.message : String(reason)
  return /\bENOENT\b|no such file|not found/i.test(message)
}

function targetPosition(
  target: ResolvedTerminalFileTarget,
): Omit<ViewerNavigationPosition, 'serial'> | undefined {
  return target.line === undefined
    ? undefined
    : { line: target.line, column: target.column }
}

function sameOptionalPath(
  left: HostPath | undefined,
  right: HostPath | undefined,
): boolean {
  if (!left || !right) return left === right
  return hostPathEquals(left, right)
}
