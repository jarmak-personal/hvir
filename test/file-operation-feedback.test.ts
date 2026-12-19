import { describe, expect, it } from 'vitest'

import {
  copyFeedback,
  deletionFeedback,
  externalMoveFeedback,
  FILE_OPERATION_NOTICE_AUTO_DISMISS_MS,
  organizationFeedback,
  shouldAutoDismissFileFeedback,
} from '../src/renderer/src/tree/file-operation-feedback'
import {
  asHostId,
  hostPath,
  localPath,
  type ProjectFileOperationResult,
} from '../src/shared'

const sshPath = (path: string) => hostPath(asHostId('ssh:devbox'), path)

describe('file operation feedback auto-dismiss policy', () => {
  it('uses an eight-second auto-dismiss duration and fails closed', () => {
    expect(FILE_OPERATION_NOTICE_AUTO_DISMISS_MS).toBe(8_000)
    expect(shouldAutoDismissFileFeedback(undefined)).toBe(false)
    expect(
      shouldAutoDismissFileFeedback({
        kind: 'error',
        message: 'Failed.',
        autoDismiss: true,
      }),
    ).toBe(false)
    expect(
      shouldAutoDismissFileFeedback({
        kind: 'success',
        message: 'Completed without explicit opt-in.',
      }),
    ).toBe(false)
    expect(
      shouldAutoDismissFileFeedback({
        kind: 'success',
        message: '1 entry copied.',
        details: ['copy.txt: completed'],
        autoDismiss: true,
      }),
    ).toBe(true)
  })

  it('auto-dismisses routine successful copies and SSH downloads even with detail lines', () => {
    const localCopy = copyFeedback({
      outcome: 'completed',
      operationId: 'copy-local',
      generation: 1,
      items: [
        {
          itemId: 'external:0',
          destination: localPath('/repo/copy.txt'),
          status: 'completed',
          effect: 'copied-file',
        },
        {
          itemId: 'external:1',
          destination: localPath('/repo/folder'),
          status: 'completed',
          effect: 'copied-directory',
        },
      ],
    })
    expect(localCopy.kind).toBe('success')
    expect(localCopy.details).toHaveLength(2)
    expect(shouldAutoDismissFileFeedback(localCopy)).toBe(true)

    const sshCopy = copyFeedback({
      outcome: 'completed',
      operationId: 'copy-ssh',
      generation: 1,
      items: [
        {
          itemId: 'external:0',
          destination: sshPath('/srv/repo/copy.txt'),
          status: 'completed',
          effect: 'copied-file',
        },
      ],
    })
    expect(sshCopy.kind).toBe('success')
    expect(sshCopy.details).toEqual(['copy.txt: completed'])
    expect(shouldAutoDismissFileFeedback(sshCopy)).toBe(true)

    const sshDownload = copyFeedback(
      {
        outcome: 'completed',
        operationId: 'download-ssh',
        generation: 1,
        items: [
          {
            itemId: 'download:0',
            source: sshPath('/srv/repo/report.md'),
            destination: localPath('/Users/test/Downloads/report.md'),
            status: 'completed',
            effect: 'copied-file',
            sourceDisposition: {
              outcome: 'retained',
              path: sshPath('/srv/repo/report.md'),
            },
          },
        ],
      },
      'download',
    )
    expect(sshDownload.kind).toBe('success')
    expect(shouldAutoDismissFileFeedback(sshDownload)).toBe(true)
  })

  it('retains error, partial, uncertain, and empty copy results until dismissal', () => {
    const cases: readonly (ProjectFileOperationResult | undefined)[] = [
      undefined,
      { outcome: 'busy', reason: 'Another operation is active', items: [] },
      { outcome: 'completed', operationId: 'empty', generation: 1, items: [] },
      {
        outcome: 'completed',
        operationId: 'partial',
        generation: 1,
        items: [
          {
            itemId: 'external:0',
            destination: localPath('/repo/a.txt'),
            status: 'completed',
            effect: 'copied-file',
          },
          {
            itemId: 'external:1',
            destination: localPath('/repo/b.txt'),
            status: 'conflicted',
            effect: 'none',
            reason: 'The destination already exists',
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'skipped',
        generation: 1,
        items: [
          {
            itemId: 'external:0',
            destination: sshPath('/srv/repo/link'),
            status: 'skipped',
            effect: 'none',
            reason: 'Symbolic links are not copied',
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'uncertain-source',
        generation: 1,
        items: [
          {
            itemId: 'download:0',
            destination: localPath('/Downloads/a.txt'),
            status: 'completed',
            effect: 'copied-file',
            sourceDisposition: { outcome: 'unknown' },
          },
        ],
      },
    ]

    for (const result of cases) {
      expect(shouldAutoDismissFileFeedback(copyFeedback(result))).toBe(false)
    }
  })

  it('auto-dismisses routine rename, move, and duplicate while keeping retained-source and failure notices', () => {
    const routineCases: readonly ProjectFileOperationResult[] = [
      {
        outcome: 'completed',
        operationId: 'rename-1',
        generation: 1,
        items: [
          {
            itemId: 'organize:0',
            source: localPath('/repo/a.md'),
            destination: localPath('/repo/b.md'),
            status: 'completed',
            effect: 'renamed-entry',
            sourceDisposition: { outcome: 'removed' },
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'move-1',
        generation: 1,
        items: [
          {
            itemId: 'organize:0',
            source: sshPath('/srv/repo/a.md'),
            destination: sshPath('/srv/repo/src/a.md'),
            status: 'completed',
            effect: 'moved-entry',
            sourceDisposition: { outcome: 'removed' },
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'duplicate-1',
        generation: 1,
        items: [
          {
            itemId: 'organize:0',
            source: localPath('/repo/a.md'),
            destination: localPath('/repo/a-copy.md'),
            status: 'completed',
            effect: 'duplicated-file',
            sourceDisposition: { outcome: 'retained', path: localPath('/repo/a.md') },
          },
        ],
      },
    ]
    for (const result of routineCases) {
      const feedback = organizationFeedback(result)
      expect(feedback.kind).toBe('success')
      expect(shouldAutoDismissFileFeedback(feedback)).toBe(true)
    }

    const retainedCases: readonly (ProjectFileOperationResult | undefined)[] = [
      undefined,
      {
        outcome: 'completed',
        operationId: 'xdev-retained-failed',
        generation: 1,
        items: [
          {
            itemId: 'organize:0',
            source: localPath('/repo/a.md'),
            destination: localPath('/repo/mnt/a.md'),
            status: 'failed',
            effect: 'copied-file',
            sourceDisposition: { outcome: 'retained', path: localPath('/repo/a.md') },
            reason: 'The destination was copied, but the source was retained',
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'xdev-retained-defensive',
        generation: 1,
        items: [
          {
            itemId: 'organize:0',
            source: localPath('/repo/a.md'),
            destination: localPath('/repo/mnt/a.md'),
            status: 'completed',
            effect: 'copied-file',
            sourceDisposition: { outcome: 'retained', path: localPath('/repo/a.md') },
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'xdev-partial-removal',
        generation: 1,
        items: [
          {
            itemId: 'organize:0',
            source: localPath('/repo/dir'),
            destination: localPath('/repo/mnt/dir'),
            status: 'failed',
            effect: 'copied-directory',
            sourceDisposition: {
              outcome: 'partially-removed',
              path: localPath('/repo/dir'),
              removedEntries: 1,
              totalEntries: 3,
            },
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'case-rename-recovery',
        generation: 1,
        items: [
          {
            itemId: 'organize:0',
            source: localPath('/repo/file.md'),
            destination: localPath('/repo/File.md'),
            status: 'failed',
            effect: 'none',
            sourceDisposition: {
              outcome: 'retained',
              path: localPath('/repo/.hvir-rename-tmp'),
            },
            reason: 'Could not restore original name',
          },
        ],
      },
    ]
    for (const result of retainedCases) {
      expect(shouldAutoDismissFileFeedback(organizationFeedback(result))).toBe(false)
    }
  })

  it('auto-dismisses fully moved external items while retaining partial, uncertain, and retained-source moves', () => {
    const routine = externalMoveFeedback({
      outcome: 'completed',
      operationId: 'ext-move-1',
      generation: 1,
      items: [
        {
          itemId: 'external:0',
          destination: sshPath('/srv/repo/moved.txt'),
          status: 'completed',
          effect: 'moved-external-file',
          sourceDisposition: { outcome: 'removed' },
        },
      ],
    })
    expect(routine.kind).toBe('success')
    expect(shouldAutoDismissFileFeedback(routine)).toBe(true)

    const retainedCases: readonly (ProjectFileOperationResult | undefined)[] = [
      undefined,
      { outcome: 'completed', operationId: 'empty', generation: 1, items: [] },
      {
        outcome: 'completed',
        operationId: 'source-retained',
        generation: 1,
        items: [
          {
            itemId: 'external:0',
            destination: localPath('/repo/a.txt'),
            status: 'completed',
            effect: 'copied-file',
            sourceDisposition: { outcome: 'retained' },
            reason: 'Trash failed',
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'source-unknown',
        generation: 1,
        items: [
          {
            itemId: 'external:0',
            destination: localPath('/repo/a.txt'),
            status: 'completed',
            effect: 'copied-file',
            sourceDisposition: { outcome: 'unknown' },
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'state-unknown',
        generation: 1,
        items: [
          {
            itemId: 'external:0',
            destination: localPath('/repo/a.txt'),
            status: 'failed',
            effect: 'external-move-state-unknown',
            sourceDisposition: { outcome: 'unknown' },
          },
        ],
      },
      {
        outcome: 'completed',
        operationId: 'partial',
        generation: 1,
        items: [
          {
            itemId: 'external:0',
            destination: localPath('/repo/a.txt'),
            status: 'completed',
            effect: 'moved-external-file',
            sourceDisposition: { outcome: 'removed' },
          },
          {
            itemId: 'external:1',
            destination: localPath('/repo/b.txt'),
            status: 'completed',
            effect: 'copied-file',
            sourceDisposition: { outcome: 'retained' },
          },
        ],
      },
    ]
    for (const result of retainedCases) {
      expect(shouldAutoDismissFileFeedback(externalMoveFeedback(result))).toBe(false)
    }
  })

  it('auto-dismisses routine deletions while retaining partial, uncertain, failed, and dirty-tab results', () => {
    const trashed = deletionFeedback(
      {
        outcome: 'completed',
        operationId: 'del-local',
        generation: 1,
        items: [
          {
            itemId: 'delete:0',
            source: localPath('/repo/old.md'),
            destination: localPath('/repo/old.md'),
            status: 'completed',
            effect: 'trashed-entry',
            sourceDisposition: { outcome: 'removed', removedEntries: 1, totalEntries: 1 },
          },
        ],
      },
      { openCount: 1, dirtyPaths: [], closedCount: 1 },
    )
    expect(trashed.kind).toBe('success')
    expect(shouldAutoDismissFileFeedback(trashed)).toBe(true)

    const sshPermanent = deletionFeedback({
      outcome: 'completed',
      operationId: 'del-ssh',
      generation: 1,
      items: [
        {
          itemId: 'delete:0',
          source: sshPath('/srv/repo/old.md'),
          destination: sshPath('/srv/repo/old.md'),
          status: 'completed',
          effect: 'permanently-deleted-entry',
          sourceDisposition: { outcome: 'removed', removedEntries: 1, totalEntries: 1 },
        },
      ],
    })
    expect(sshPermanent.kind).toBe('success')
    expect(shouldAutoDismissFileFeedback(sshPermanent)).toBe(true)

    const retainedDirtyTab = deletionFeedback(
      {
        outcome: 'completed',
        operationId: 'del-dirty-tab',
        generation: 1,
        items: [
          {
            itemId: 'delete:0',
            source: localPath('/repo/old.md'),
            destination: localPath('/repo/old.md'),
            status: 'completed',
            effect: 'trashed-entry',
            sourceDisposition: { outcome: 'removed', removedEntries: 1, totalEntries: 1 },
          },
        ],
      },
      { openCount: 1, dirtyPaths: [localPath('/repo/old.md')], closedCount: 0 },
    )
    expect(retainedDirtyTab.kind).toBe('success')
    expect(shouldAutoDismissFileFeedback(retainedDirtyTab)).toBe(false)

    const partial = deletionFeedback({
      outcome: 'completed',
      operationId: 'del-partial',
      generation: 1,
      items: [
        {
          itemId: 'delete:0',
          source: sshPath('/srv/repo/dir'),
          destination: sshPath('/srv/repo/dir'),
          status: 'failed',
          effect: 'partially-deleted-entry',
          sourceDisposition: {
            outcome: 'partially-removed',
            path: sshPath('/srv/repo/dir'),
            removedEntries: 2,
            totalEntries: 5,
          },
          reason: 'Permission denied',
        },
      ],
    })
    expect(shouldAutoDismissFileFeedback(partial)).toBe(false)

    const uncertain = deletionFeedback({
      outcome: 'completed',
      operationId: 'del-unknown',
      generation: 1,
      items: [
        {
          itemId: 'delete:0',
          source: localPath('/repo/old.md'),
          destination: localPath('/repo/old.md'),
          status: 'failed',
          effect: 'deletion-state-unknown',
          sourceDisposition: {
            outcome: 'unknown',
            path: localPath('/repo/old.md'),
            totalEntries: 1,
          },
          reason: 'Trash callback rejected',
        },
      ],
    })
    expect(shouldAutoDismissFileFeedback(uncertain)).toBe(false)

    const failedRetained = deletionFeedback({
      outcome: 'completed',
      operationId: 'del-failed',
      generation: 1,
      items: [
        {
          itemId: 'delete:0',
          source: localPath('/repo/old.md'),
          destination: localPath('/repo/old.md'),
          status: 'failed',
          effect: 'none',
          sourceDisposition: { outcome: 'retained', path: localPath('/repo/old.md') },
          reason: 'Trash unavailable',
        },
      ],
    })
    expect(shouldAutoDismissFileFeedback(failedRetained)).toBe(false)
  })
})
