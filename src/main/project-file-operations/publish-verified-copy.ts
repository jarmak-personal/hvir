import {
  hostPathEquals,
  type FileType,
  type HostPath,
  type ProjectFileConflictDecision,
  type Stat,
} from '../../shared'
import {
  isProjectPathExistsError,
  type ProjectFileTransferPort,
  type ProjectHost,
} from '../project-host'
import { isMissingProjectPathError } from './project-file-path-errors'

export type VerifiedCopyPublishDestination = Pick<
  ProjectHost,
  'stat' | 'readdir' | 'createDirectoryExclusive' | 'fileTransfer'
>

export type PublishVerifiedCopyOutcome =
  | { readonly outcome: 'published' }
  | { readonly outcome: 'conflicted' }
  | { readonly outcome: 'skipped'; readonly reason: string }
  | { readonly outcome: 'cancelled' }
  | { readonly outcome: 'failed'; readonly reason: string }

/** Publish a verified staged tree, replacing an existing entry cleanly only when approved. */
export async function publishVerifiedCopy(options: {
  readonly staging: HostPath
  readonly backup: HostPath
  readonly canonicalDestination: HostPath
  readonly canonicalDestinationDirectory: HostPath
  readonly destinationHost: VerifiedCopyPublishDestination
  readonly signal: AbortSignal
  readonly assertCurrent: () => void
  readonly revalidateDestinationDirectory: () => Promise<HostPath>
  readonly replaceApproved: boolean
  readonly resolveConflict?: (
    existingType: FileType,
  ) => Promise<ProjectFileConflictDecision>
  readonly onReplaceApproved?: () => void
  /** Hand off the displaced backup path to bounded async cleanup without blocking settlement. */
  readonly scheduleBackupCleanup: (path: HostPath) => void
}): Promise<PublishVerifiedCopyOutcome> {
  const transfer = requireTransfer(options.destinationHost)

  const revalidate = async (): Promise<void> => {
    options.assertCurrent()
    const currentDirectory = await options.revalidateDestinationDirectory()
    options.assertCurrent()
    if (!hostPathEquals(currentDirectory, options.canonicalDestinationDirectory)) {
      throw new Error('The destination directory changed during transfer')
    }
  }

  await revalidate()

  if (!options.replaceApproved) {
    try {
      await transfer.renameNoReplace(options.staging, options.canonicalDestination, {
        signal: options.signal,
      })
      return { outcome: 'published' }
    } catch (reason) {
      if (!isProjectPathExistsError(reason)) throw reason
      if (!options.resolveConflict) return { outcome: 'conflicted' }
      const existing = await statIfExists(
        options.destinationHost,
        options.canonicalDestination,
      )
      if (!existing) {
        await transfer.renameNoReplace(options.staging, options.canonicalDestination, {
          signal: options.signal,
        })
        return { outcome: 'published' }
      }
      const decision = await options.resolveConflict(existing.type)
      if (decision === 'skip') {
        return { outcome: 'skipped', reason: 'Skipped existing destination' }
      }
      if (decision === 'cancel') return { outcome: 'cancelled' }
      options.onReplaceApproved?.()
      await revalidate()
    }
  }

  // Approved clean replacement: move existing entry aside atomically, publish
  // verified staging, and only then remove the backup (never merge directories).
  const existing = await statIfExists(
    options.destinationHost,
    options.canonicalDestination,
  )
  if (!existing) {
    try {
      await transfer.renameNoReplace(options.staging, options.canonicalDestination, {
        signal: options.signal,
      })
      return { outcome: 'published' }
    } catch (reason) {
      if (!isProjectPathExistsError(reason)) throw reason
    }
  }

  options.assertCurrent()
  try {
    await transfer.renameNoReplace(options.canonicalDestination, options.backup, {
      signal: options.signal,
    })
  } catch (reason) {
    if (isMissingProjectPathError(reason)) {
      await transfer.renameNoReplace(options.staging, options.canonicalDestination, {
        signal: options.signal,
      })
      return { outcome: 'published' }
    }
    throw reason
  }

  try {
    await transfer.renameNoReplace(options.staging, options.canonicalDestination)
  } catch (publishError) {
    try {
      await transfer.renameNoReplace(options.backup, options.canonicalDestination)
      return {
        outcome: 'failed',
        reason: boundedReason(
          publishError,
          'The destination could not be replaced; the original entry was restored',
        ),
      }
    } catch {
      return {
        outcome: 'failed',
        reason: boundedReason(
          `The destination could not be replaced or restored; the previous entry remains at ${options.backup.path}`,
          'The destination could not be replaced or restored',
        ),
      }
    }
  }

  options.scheduleBackupCleanup(options.backup)
  return { outcome: 'published' }
}

export async function statIfExists(
  host: Pick<ProjectHost, 'stat'>,
  path: HostPath,
): Promise<Stat | undefined> {
  try {
    return await host.stat(path)
  } catch (reason) {
    if (isMissingProjectPathError(reason)) return undefined
    throw reason
  }
}

function requireTransfer(
  host: Pick<ProjectHost, 'fileTransfer'>,
): ProjectFileTransferPort {
  if (!host.fileTransfer) {
    throw new Error('This project host cannot stream file transfers')
  }
  return host.fileTransfer
}

function boundedReason(reason: unknown, fallback: string): string {
  return (
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : fallback
  ).slice(0, 240)
}
