import { useEffect, useRef, type ReactElement } from 'react'

import {
  displayHostPath,
  type FileType,
  type ProjectFileConflictDecision,
  type ProjectFileOperationProgress,
} from '../../../shared'

export function FileConflictDialog({
  progress,
  resolving,
  onResolve,
}: {
  readonly progress?: ProjectFileOperationProgress
  readonly resolving: boolean
  readonly onResolve: (decision: ProjectFileConflictDecision) => void
}): ReactElement | null {
  const conflict = progress?.phase === 'awaiting-conflict' ? progress.conflict : undefined
  const conflictId = conflict?.conflictId
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!conflictId) return
    cancelRef.current?.focus()
  }, [conflictId])
  if (!conflict) return null
  return (
    <div className="modal-backdrop">
      <section
        className="project-dialog confirmation-dialog file-create-dialog file-conflict-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-conflict-title"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !resolving) {
            event.preventDefault()
            onResolve('cancel')
          }
        }}
      >
        <div className="confirmation-dialog-content">
          <h2 id="file-conflict-title">Replace Existing Entry?</h2>
          <p>
            An entry named <code>{conflict.name}</code> already exists at the destination.
          </p>
          <dl>
            <div>
              <dt>Destination</dt>
              <dd>
                <code>{displayHostPath(conflict.destination)}</code>
              </dd>
            </div>
            <div>
              <dt>Existing</dt>
              <dd>{existingTypeLabel(conflict.existingType)}</dd>
            </div>
            <div>
              <dt>Incoming</dt>
              <dd>{conflict.sourceType === 'directory' ? 'Folder' : 'File'}</dd>
            </div>
          </dl>
          <p>
            {conflict.existingType === 'dir'
              ? 'Replacing removes the existing folder and all of its contents cleanly rather than merging.'
              : 'Replacing overwrites the existing entry cleanly after verifying the transfer.'}
          </p>
        </div>
        <div className="dialog-actions confirmation-dialog-actions">
          <button
            ref={cancelRef}
            className="confirmation-action confirmation-action-cancel hvir-button hvir-control"
            type="button"
            disabled={resolving}
            onClick={() => onResolve('cancel')}
          >
            Cancel
          </button>
          <button
            className="confirmation-action hvir-button hvir-control"
            type="button"
            disabled={resolving}
            onClick={() => onResolve('skip')}
          >
            Skip
          </button>
          <button
            className="confirmation-action confirmation-action-destructive hvir-button hvir-control"
            type="button"
            disabled={resolving}
            onClick={() => onResolve('replace')}
          >
            Replace
          </button>
        </div>
      </section>
    </div>
  )
}

function existingTypeLabel(type: FileType): string {
  switch (type) {
    case 'dir':
      return 'Folder'
    case 'file':
      return 'File'
    case 'symlink':
      return 'Symbolic link'
    default:
      return 'Entry'
  }
}
