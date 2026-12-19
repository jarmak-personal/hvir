import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'

import {
  hostPath,
  hostPathEquals,
  containsHostPath,
  LOCAL_HOST_ID,
  unwrapOperation,
  type FileOpenContext,
  type FileType,
  type HostPath,
  type ProjectFileConflictDecision,
  type ProjectFileCreateKind,
  type ProjectFileOperationProgress,
  type ProjectFileOperationResult,
} from '../../../shared'
import type { PathCopyKind } from '../path-copy/path-copy'
import type {
  DirectoryTreeEntryActions,
  DirectoryTreeRevealRequest,
} from './DirectoryTree'
import { fileActionDestination } from './file-action-destination'
import {
  deletionFeedback,
  FILE_OPERATION_NOTICE_AUTO_DISMISS_MS,
  organizationFeedback,
  projectFileResultHasEffect,
  shouldAutoDismissFileFeedback,
  type FileActionFeedback,
} from './file-operation-feedback'
import { projectFileEntryNameError } from './project-file-entry-name'
import { useFileDownload } from './use-file-download'
import { useExternalFileActions } from './use-external-file-actions'
import type { ExternalFileMoveController } from './use-external-file-move'
import {
  canOrganizeAction,
  useFileOrganizationActions,
  type FileOrganizationAction,
  type FileOrganizationActionsController,
} from './use-file-organization-actions'
import { projectFileOwnerKey } from './project-file-owner-key'
import {
  useFileDeletionActions,
  type FileDeletionActionsController,
} from './use-file-deletion-actions'
import type { ViewerPathRemovalCapability } from '../viewer/viewer-path-removal'
import { useFileManagerReveal } from './use-file-manager-reveal'
import { usePathCopyAction } from './use-path-copy-action'

import type { FileActionMenuRequest } from './file-action-menu'
export type { FileActionMenuRequest } from './file-action-menu'

export interface FileCreateDialogRequest {
  readonly id: number
  readonly workspaceRoot: HostPath
  readonly destinationDirectory: HostPath
  readonly kind: ProjectFileCreateKind
}

export interface FileCreateActionsController {
  readonly entryActions: DirectoryTreeEntryActions
  readonly menu?: FileActionMenuRequest
  readonly dialog?: FileCreateDialogRequest
  readonly dialogError?: string
  readonly pending: boolean
  readonly feedback?: FileActionFeedback
  readonly selectedDirectory?: HostPath
  readonly revealRequest?: DirectoryTreeRevealRequest
  readonly refreshVersion: number
  readonly copyProgress?: ProjectFileOperationProgress
  readonly resolvingConflict: boolean
  readonly organization: FileOrganizationActionsController
  readonly deletion: FileDeletionActionsController
  readonly externalMove: ExternalFileMoveController
  readonly canRevealInFileManager: boolean
  canOrganizeMenu(action: FileOrganizationAction): boolean
  openRootFromPointer(event: MouseEvent<HTMLElement>): void
  beginCreate(kind: ProjectFileCreateKind): void
  beginOrganization(action: FileOrganizationAction): void
  beginDeletion(): void
  beginExternalMove(): void
  readonly canDownloadMenu: boolean
  beginDownload(): void
  revealInFileManager(): void
  submitCreate(name: string): void
  copyPath(kind: PathCopyKind): void
  pasteFiles(target: HostPath, targetType: FileType): void
  pasteFilesFromMenu(): void
  dropFiles(files: readonly File[], target: HostPath, targetType: FileType): void
  resolveConflict(decision: ProjectFileConflictDecision): void
  cancelCopy(): void
  dismissFeedback(): void
  dismissMenu(restoreFocus?: boolean): void
  dismissDialog(): void
  clearCreatedSelection(): void
}

export function useFileCreateActions(
  options: {
    readonly root: HostPath
    readonly onCreatedFile: (
      path: HostPath,
      pinned: boolean,
      context?: FileOpenContext,
    ) => void
    readonly canRebindPath: (source: HostPath, destination: HostPath) => boolean
    readonly onRebindPath: (source: HostPath, destination: HostPath) => boolean
    readonly onWorkspaceContentChanged: () => void
  } & ViewerPathRemovalCapability,
): FileCreateActionsController {
  const { root, onCreatedFile, onWorkspaceContentChanged } = options
  const [menu, setMenu] = useState<FileActionMenuRequest>()
  const [dialog, setDialog] = useState<FileCreateDialogRequest>()
  const [dialogError, setDialogError] = useState<string>()
  const [pending, setPending] = useState(false)
  const [feedbackNotice, setFeedbackNotice] = useState<{
    readonly id: number
    readonly feedback: FileActionFeedback
  }>()
  const [selectedDirectory, setSelectedDirectory] = useState<HostPath>()
  const [revealRequest, setRevealRequest] = useState<DirectoryTreeRevealRequest>()
  const [refreshVersion, setRefreshVersion] = useState(0)
  const nextRequestId = useRef(0)
  const nextFeedbackId = useRef(0)
  const nextRevealToken = useRef(0)
  const activeDialogId = useRef<number | undefined>(undefined)
  const alive = useRef(true)
  const ownerKey = projectFileOwnerKey(root)
  const latestOwnerKey = useRef(ownerKey)
  latestOwnerKey.current = ownerKey
  const setFeedback = useCallback((next: FileActionFeedback | undefined) => {
    setFeedbackNotice(
      next ? { id: (nextFeedbackId.current += 1), feedback: next } : undefined,
    )
  }, [])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    activeDialogId.current = undefined
    setMenu(undefined)
    setDialog(undefined)
    setDialogError(undefined)
    setPending(false)
    setFeedbackNotice(undefined)
    setSelectedDirectory(undefined)
    setRevealRequest(undefined)
  }, [ownerKey])
  useEffect(() => {
    if (!feedbackNotice || !shouldAutoDismissFileFeedback(feedbackNotice.feedback)) return
    const { id } = feedbackNotice
    const timeout = window.setTimeout(() => {
      setFeedbackNotice((current) => (current?.id === id ? undefined : current))
    }, FILE_OPERATION_NOTICE_AUTO_DISMISS_MS)
    return () => window.clearTimeout(timeout)
  }, [feedbackNotice])
  const handleCopyStart = useCallback(() => {
    setMenu(undefined)
    setFeedback(undefined)
  }, [setFeedback])
  const handleCopyError = useCallback(
    (message: string) => {
      setFeedback({ kind: 'error', message })
    },
    [setFeedback],
  )
  const handleExternalRefresh = useCallback(
    () => setRefreshVersion((value) => value + 1),
    [],
  )
  const externalFiles = useExternalFileActions({
    root,
    onStart: handleCopyStart,
    onRefresh: handleExternalRefresh,
    onFeedback: setFeedback,
    onWorkspaceContentChanged,
  })
  const handleOrganizationComplete = useCallback(
    (
      result: ProjectFileOperationResult | undefined,
      completionFeedback: 'all' | 'errors-only',
    ) => {
      setRefreshVersion((value) => value + 1)
      const resultFeedback = organizationFeedback(result)
      if (completionFeedback === 'all' || resultFeedback.kind === 'error') {
        setFeedback(resultFeedback)
      }
      if (projectFileResultHasEffect(result)) onWorkspaceContentChanged()
      const item = result?.outcome === 'completed' ? result.items[0] : undefined
      if (item?.status === 'completed') {
        setSelectedDirectory(item.destination)
        setRevealRequest({
          path: item.destination,
          token: (nextRevealToken.current += 1),
        })
      }
    },
    [onWorkspaceContentChanged, setFeedback],
  )
  const organization = useFileOrganizationActions({
    root,
    canRebindPath: options.canRebindPath,
    onRebindPath: options.onRebindPath,
    onStart: handleCopyStart,
    onComplete: handleOrganizationComplete,
    onError: handleCopyError,
  })
  const deletion = useFileDeletionActions({
    root,
    reviewPathRemoval: options.reviewPathRemoval,
    closeCleanPath: options.closeCleanPath,
    onStart: handleCopyStart,
    onComplete(result, viewerCleanup) {
      setRefreshVersion((value) => value + 1)
      setFeedback(deletionFeedback(result, viewerCleanup))
      if (projectFileResultHasEffect(result)) onWorkspaceContentChanged()
      setSelectedDirectory(undefined)
      setRevealRequest(undefined)
    },
    onError: handleCopyError,
  })
  const download = useFileDownload({
    root,
    onStart: handleCopyStart,
    onFeedback: setFeedback,
  })
  const operationPending =
    pending ||
    externalFiles.pending ||
    organization.pending ||
    deletion.pending ||
    download.pending

  const canDownloadMenu = Boolean(
    menu &&
    root.hostId !== LOCAL_HOST_ID &&
    containsHostPath(root, menu.target) &&
    !hostPathEquals(root, menu.target) &&
    (menu.targetType === 'file' || menu.targetType === 'dir'),
  )

  const openMenu = useCallback(
    (
      target: HostPath,
      targetType: FileType,
      label: string,
      x: number,
      y: number,
      focusMenu: boolean,
      returnFocus?: HTMLElement,
    ) => {
      deletion.inspect(hostPathEquals(target, root) ? undefined : target)
      setMenu({
        id: (nextRequestId.current += 1),
        target: hostPath(target.hostId, target.path),
        targetType,
        label,
        x,
        y,
        focusMenu,
        returnFocus,
      })
    },
    [deletion, root],
  )
  const entryActions = useMemo<DirectoryTreeEntryActions>(
    () => ({
      openFromPointer(event, target, label, type) {
        event.preventDefault()
        event.stopPropagation()
        openMenu(
          target,
          type,
          label,
          event.clientX,
          event.clientY,
          false,
          focusedElement(),
        )
      },
      openFromKeyboard(event, target, label, type) {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) {
          return false
        }
        event.preventDefault()
        event.stopPropagation()
        const bounds = event.currentTarget.getBoundingClientRect()
        openMenu(
          target,
          type,
          label,
          bounds.left + Math.min(bounds.width, 24),
          bounds.bottom,
          true,
          event.currentTarget,
        )
        return true
      },
    }),
    [openMenu],
  )

  const dismissMenu = useCallback(
    (restoreFocus = false) => {
      setMenu(undefined)
      deletion.inspect(undefined)
      if (restoreFocus) menu?.returnFocus?.focus({ preventScroll: true })
    },
    [deletion, menu],
  )
  const beginCreate = useCallback(
    (kind: ProjectFileCreateKind) => {
      if (!menu || operationPending) return
      const id = (nextRequestId.current += 1)
      activeDialogId.current = id
      setDialog({
        id,
        workspaceRoot: hostPath(root.hostId, root.path),
        destinationDirectory: fileActionDestination(root, menu.target, menu.targetType),
        kind,
      })
      setDialogError(undefined)
      setFeedback(undefined)
      setMenu(undefined)
    },
    [menu, operationPending, root, setFeedback],
  )

  const submitCreate = useCallback(
    (name: string) => {
      if (!dialog || operationPending) return
      const validation = projectFileEntryNameError(name)
      if (validation) {
        setDialogError(validation)
        return
      }
      const request = dialog
      const requestOwnerKey = projectFileOwnerKey(request.workspaceRoot)
      const requestIsCurrent = (): boolean =>
        alive.current &&
        latestOwnerKey.current === requestOwnerKey &&
        activeDialogId.current === request.id
      setPending(true)
      setDialogError(undefined)
      void window.hvir
        .invoke('fs:create-entry', {
          workspaceRoot: request.workspaceRoot,
          destinationDirectory: request.destinationDirectory,
          name,
          kind: request.kind,
        })
        .then(unwrapOperation)
        .then(
          (result) => {
            if (!requestIsCurrent()) return
            if (result.outcome === 'busy') {
              setDialogError(result.reason)
              return
            }
            const item = result.items[0]
            if (!item || item.status !== 'completed') {
              setDialogError(item?.reason ?? 'The entry could not be created')
              return
            }
            const destination = hostPath(item.destination.hostId, item.destination.path)
            activeDialogId.current = undefined
            setDialog(undefined)
            setPending(false)
            setRefreshVersion((value) => value + 1)
            onWorkspaceContentChanged()
            setFeedback({
              kind: 'success',
              message:
                item.effect === 'created-file' ? 'File created.' : 'Folder created.',
              autoDismiss: true,
            })
            if (item.effect === 'created-file') {
              setSelectedDirectory(undefined)
              setRevealRequest(undefined)
              onCreatedFile(destination, true, 'created-file')
            } else {
              setSelectedDirectory(destination)
              setRevealRequest({
                path: destination,
                token: (nextRevealToken.current += 1),
              })
            }
          },
          (reason: unknown) => {
            if (requestIsCurrent()) {
              setDialogError(
                reason instanceof Error
                  ? reason.message
                  : 'The entry could not be created',
              )
            }
          },
        )
        .finally(() => {
          if (requestIsCurrent()) setPending(false)
        })
    },
    [dialog, onCreatedFile, onWorkspaceContentChanged, operationPending, setFeedback],
  )

  const copyPath = usePathCopyAction(
    root,
    menu,
    operationPending,
    setPending,
    setMenu,
    setFeedback,
  )
  const fileManagerReveal = useFileManagerReveal(
    root,
    menu,
    operationPending,
    setPending,
    setMenu,
    setFeedback,
  )

  return {
    entryActions,
    menu,
    dialog,
    dialogError,
    pending: operationPending,
    feedback: feedbackNotice?.feedback,
    organization,
    deletion,
    externalMove: externalFiles.move,
    canRevealInFileManager: fileManagerReveal.available,
    selectedDirectory,
    revealRequest,
    refreshVersion,
    copyProgress:
      externalFiles.progress ??
      organization.progress ??
      deletion.progress ??
      download.progress,
    resolvingConflict: externalFiles.resolvingConflict || download.resolvingConflict,
    canOrganizeMenu(action) {
      return canOrganizeAction(root, menu?.target, menu?.targetType, action)
    },
    openRootFromPointer(event) {
      if (event.target !== event.currentTarget) return
      event.preventDefault()
      openMenu(
        root,
        'dir',
        root.path,
        event.clientX,
        event.clientY,
        false,
        focusedElement(),
      )
    },
    beginCreate,
    beginOrganization(action) {
      if (
        !menu ||
        operationPending ||
        !canOrganizeAction(root, menu.target, menu.targetType, action)
      )
        return
      organization.begin(action, menu.target, menu.targetType)
      setMenu(undefined)
      setFeedback(undefined)
    },
    beginDeletion() {
      if (!menu || operationPending) return
      if (deletion.menu.state === 'available') {
        setMenu(undefined)
        setFeedback(undefined)
        deletion.begin()
      }
    },
    beginExternalMove() {
      if (!menu || operationPending) return
      externalFiles.beginMove(menu.target, menu.targetType)
    },
    canDownloadMenu,
    beginDownload() {
      if (menu && canDownloadMenu && !operationPending) download.download(menu.target)
    },
    revealInFileManager: fileManagerReveal.run,
    submitCreate,
    copyPath,
    pasteFiles(target, targetType) {
      externalFiles.copyClipboard(target, targetType)
    },
    pasteFilesFromMenu() {
      if (!menu) return
      externalFiles.copyClipboard(menu.target, menu.targetType)
    },
    dropFiles(files, target, targetType) {
      externalFiles.copyDropped(files, target, targetType)
    },
    resolveConflict(decision) {
      if (externalFiles.progress?.phase === 'awaiting-conflict') {
        externalFiles.resolveConflict(decision)
      } else if (download.progress?.phase === 'awaiting-conflict') {
        download.resolveConflict(decision)
      }
    },
    cancelCopy() {
      if (externalFiles.pending) externalFiles.cancel()
      else if (organization.pending) organization.cancel()
      else if (download.pending) download.cancel()
      else deletion.cancel()
    },
    dismissFeedback() {
      setFeedback(undefined)
    },
    dismissMenu,
    dismissDialog() {
      activeDialogId.current = undefined
      setDialog(undefined)
      setDialogError(undefined)
      setPending(false)
    },
    clearCreatedSelection() {
      setSelectedDirectory(undefined)
      setRevealRequest(undefined)
    },
  }
}

function focusedElement(): HTMLElement | undefined {
  const active = document.activeElement
  return active instanceof HTMLElement ? active : undefined
}
