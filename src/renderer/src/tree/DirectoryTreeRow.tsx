import type { KeyboardEvent, MouseEvent, ReactElement } from 'react'

import { hostPathEquals, type FileType, type HostPath } from '../../../shared'
import { splitFileName } from './file-name'
import {
  treeRowDomKey,
  type DirectoryTreeRow,
  type FileTreeRow,
  type TreeRowItem,
} from './directory-tree-model'
import {
  treeGitPathKey,
  type TreeDirectoryGitDecoration,
  type TreeFileGitDecoration,
  type TreeGitDecorations,
} from './git-status-decoration'

export interface DirectoryTreeEntryActions {
  readonly openFromPointer: (
    event: MouseEvent<HTMLElement>,
    target: HostPath,
    label: string,
    type: FileType,
  ) => void
  readonly openFromKeyboard: (
    event: KeyboardEvent<HTMLElement>,
    target: HostPath,
    label: string,
    type: FileType,
  ) => boolean
}

export interface DirectoryTreeDropTarget {
  readonly path: HostPath
  readonly effect: 'copy' | 'move'
}

export interface DirectoryTreeRowViewProps {
  readonly row: TreeRowItem
  readonly selected?: HostPath
  readonly gitDecorations?: TreeGitDecorations
  readonly dropTarget?: DirectoryTreeDropTarget
  readonly isDraggable?: (path: HostPath, type: FileType) => boolean
  readonly actions?: DirectoryTreeEntryActions
  readonly registerRowElement: (domKey: string, element: HTMLButtonElement | null) => void
  readonly toggleDirectory: (
    path: HostPath,
    currentlyOpen: boolean,
    isSelected: boolean,
  ) => void
  readonly onOpenFile?: (
    path: HostPath,
    pinned: boolean,
    source: 'pointer' | 'keyboard',
  ) => void
  readonly onPointerActivate?: () => void
  readonly handleRowKeyDown: (
    event: KeyboardEvent<HTMLButtonElement>,
    row: DirectoryTreeRow | FileTreeRow,
  ) => void
}

export function DirectoryTreeRowView({
  row,
  selected,
  gitDecorations,
  dropTarget,
  isDraggable,
  actions,
  registerRowElement,
  toggleDirectory,
  onOpenFile,
  onPointerActivate,
  handleRowKeyDown,
}: DirectoryTreeRowViewProps): ReactElement {
  if (row.kind === 'error') {
    return (
      <div
        className="tree-error tree-error-row"
        style={{ paddingLeft: 24 + row.depth * 14 }}
        title={row.message}
      >
        {row.message}
      </div>
    )
  }

  const domKey = treeRowDomKey(row.path)
  if (row.kind === 'directory') {
    const isSelected = Boolean(selected && hostPathEquals(selected, row.path))
    const gitDecoration = gitDecorations?.directories.get(treeGitPathKey(row.path))
    const isDropTarget = Boolean(dropTarget && hostPathEquals(dropTarget.path, row.path))
    const fileType: FileType = row.linked ? 'symlink' : 'dir'
    return (
      <div
        className={`tree-directory${row.isRoot ? ' tree-root-directory' : ''}`}
        role="none"
      >
        <button
          ref={(node) => registerRowElement(domKey, node)}
          type="button"
          role="treeitem"
          aria-level={row.depth + 1}
          aria-posinset={row.siblingIndex + 1}
          aria-setsize={row.siblingCount}
          aria-expanded={row.open}
          aria-selected={isSelected}
          data-file-host={row.path.hostId}
          data-file-path={row.path.path}
          data-file-type={fileType}
          data-project-file-unavailable={row.pathTraversesSymlink ? 'true' : undefined}
          data-file-drop-target={isDropTarget ? dropTarget?.effect : undefined}
          draggable={
            !row.pathTraversesSymlink && (isDraggable?.(row.path, fileType) ?? false)
          }
          className={
            `tree-row directory-row${isSelected ? ' selected' : ''}${row.linked ? ' symlink-row' : ''}${row.gitIgnored ? ' gitignored' : ''}${gitDecoration ? ` git-status-${gitDecoration.tone}` : ''}${isDropTarget ? ' file-drop-target-row' : ''}` +
            ' hvir-button hvir-row'
          }
          style={{ paddingLeft: 10 + row.depth * 14, zIndex: row.depth + 1 }}
          onContextMenu={(event) =>
            actions?.openFromPointer(event, row.path, row.label, fileType)
          }
          onClick={(event) => {
            toggleDirectory(row.path, row.open, isSelected)
            if (event.detail !== 0) onPointerActivate?.()
          }}
          onKeyDown={(event) => handleRowKeyDown(event, row)}
          title={`${
            row.linked
              ? `${row.path.path} · symbolic link to directory (target confined to project)`
              : row.path.path
          }${row.gitIgnored ? ' · Git ignored' : ''}`}
        >
          <TreeDepthGuides depth={row.depth} />
          <span className="tree-chevron">{row.open ? '⌄' : '›'}</span>
          {row.linked ? (
            <span className="tree-symlink" aria-hidden="true">
              ↗
            </span>
          ) : null}
          <span className="tree-name">{row.label}</span>
          {row.gitIgnoredRoot ? <span className="tree-gitignored">ignored</span> : null}
          {gitDecoration ? <DirectoryGitStatus decoration={gitDecoration} /> : null}
          {isDropTarget ? <TreeDropTargetMarker effect={dropTarget!.effect} /> : null}
          {row.loading && !row.loadedOnce ? (
            <span className="tree-loading">…</span>
          ) : null}
        </button>
      </div>
    )
  }

  const isSymlink = row.entryType === 'symlink'
  const isSymlinkFile = isSymlink && row.symlinkStatus === 'file'
  const isUnresolvedSymlink = isSymlink && !isSymlinkFile
  const openable = row.entryType === 'file' || isSymlinkFile
  const fileSelected =
    !isUnresolvedSymlink && Boolean(selected && hostPathEquals(selected, row.path))
  const fileGitDecoration = isUnresolvedSymlink
    ? undefined
    : gitDecorations?.files.get(treeGitPathKey(row.path))
  const title = isSymlinkFile
    ? `${row.path.path} · symbolic link to file (target confined to project)${row.gitIgnored ? ' · Git ignored' : ''}`
    : isUnresolvedSymlink
      ? row.symlinkStatus === 'error'
        ? `${row.path.path} · ${row.symlinkError}${row.gitIgnored ? ' · Git ignored' : ''}`
        : row.symlinkStatus === 'unsupported'
          ? `${row.path.path} · unsupported symbolic link target${row.gitIgnored ? ' · Git ignored' : ''}`
          : `${row.path.path} · resolving link…${row.gitIgnored ? ' · Git ignored' : ''}`
      : `${row.path.path}${row.gitIgnored ? ' · Git ignored' : ''}`

  return (
    <button
      ref={(node) => registerRowElement(domKey, node)}
      type="button"
      role="treeitem"
      aria-level={row.depth + 1}
      aria-posinset={row.siblingIndex + 1}
      aria-setsize={row.siblingCount}
      aria-selected={isUnresolvedSymlink ? undefined : fileSelected}
      aria-disabled={openable ? undefined : true}
      data-file-host={row.path.hostId}
      data-file-path={row.path.path}
      data-file-type={row.entryType}
      data-project-file-unavailable={
        !isUnresolvedSymlink && row.pathTraversesSymlink ? 'true' : undefined
      }
      draggable={
        !isUnresolvedSymlink &&
        !row.pathTraversesSymlink &&
        (isDraggable?.(row.path, row.entryType) ?? false)
      }
      className={
        `tree-row file-row${isSymlink ? ' symlink-row' : ''}${fileSelected ? ' selected' : ''}${row.gitIgnored ? ' gitignored' : ''}${fileGitDecoration ? ` git-status-${fileGitDecoration.tone}` : ''}` +
        ' hvir-button hvir-row'
      }
      style={{ paddingLeft: 24 + row.depth * 14 }}
      onContextMenu={(event) =>
        actions?.openFromPointer(event, row.path, row.label, row.entryType)
      }
      onClick={
        openable
          ? (event) =>
              onOpenFile?.(row.path, false, event.detail === 0 ? 'keyboard' : 'pointer')
          : undefined
      }
      onDoubleClick={openable ? () => onOpenFile?.(row.path, true, 'pointer') : undefined}
      onKeyDown={(event) => handleRowKeyDown(event, row)}
      title={title}
    >
      <TreeDepthGuides depth={row.depth} />
      {isSymlink ? (
        <span className="tree-symlink" aria-hidden="true">
          ↗
        </span>
      ) : null}
      <FileTreeName name={row.label} />
      {fileGitDecoration ? <FileGitStatus decoration={fileGitDecoration} /> : null}
      {row.gitIgnoredRoot ? <span className="tree-gitignored">ignored</span> : null}
      {isUnresolvedSymlink && row.symlinkStatus === 'resolving' ? (
        <span className="tree-loading">…</span>
      ) : null}
    </button>
  )
}

export function FileTreeName({ name }: { readonly name: string }): ReactElement {
  const { stem, extension } = splitFileName(name)
  return (
    <span className="tree-name tree-file-name">
      <span className="tree-file-stem">{stem}</span>
      {extension ? <span className="tree-file-extension">{extension}</span> : null}
    </span>
  )
}

function TreeDropTargetMarker({
  effect,
}: {
  readonly effect: DirectoryTreeDropTarget['effect']
}): ReactElement {
  return (
    <span className="tree-drop-target-marker">
      <span aria-hidden="true">↳</span> {effect === 'move' ? 'Move here' : 'Copy here'}
    </span>
  )
}

function TreeDepthGuides({ depth }: { readonly depth: number }): ReactElement | null {
  if (depth <= 0) return null
  return (
    <span className="tree-depth-guides" aria-hidden="true">
      {Array.from({ length: depth }, (_, index) => (
        <span className="tree-depth-guide" key={index} />
      ))}
    </span>
  )
}

function FileGitStatus({
  decoration,
}: {
  readonly decoration: TreeFileGitDecoration
}): ReactElement {
  return (
    <span
      className={`tree-git-status file ${decoration.tone}`}
      aria-label={decoration.label}
      title={decoration.label}
    >
      {decoration.marker}
    </span>
  )
}

function DirectoryGitStatus({
  decoration,
}: {
  readonly decoration: TreeDirectoryGitDecoration
}): ReactElement {
  return (
    <span
      className={`tree-git-status directory ${decoration.tone}`}
      aria-label={decoration.label}
      title={decoration.label}
    >
      <span aria-hidden="true" />
    </span>
  )
}
