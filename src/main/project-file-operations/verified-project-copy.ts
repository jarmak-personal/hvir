import { createHash, randomUUID } from 'node:crypto'

import {
  containsHostPath,
  hostPathEquals,
  joinHostPath,
  type FileType,
  type HostPath,
  type ProjectFileConflictDecision,
  type ProjectFileItemResult,
} from '../../shared'
import {
  isProjectPathExistsError,
  type ProjectFileTransferPort,
  type ProjectHost,
} from '../project-host'
import {
  PROJECT_FILE_COPY_LIMITS,
  UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
  type ProjectFileCopyLimits,
} from './project-file-copy-limits'
import {
  manifestTree,
  manifestsEqual,
  preflight,
  relativeHostPath,
  UnsupportedSourceError,
  type ManifestRow,
  type PlannedTree,
  type TreeReadPort,
} from './verified-project-copy-manifest'
import { publishVerifiedCopy, statIfExists } from './publish-verified-copy'

export {
  PROJECT_FILE_COPY_LIMITS,
  UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
  type ProjectFileCopyLimits,
}
export type VerifiedProjectCopyDestination = Pick<
  ProjectHost,
  'stat' | 'readdir' | 'createDirectoryExclusive' | 'fileTransfer'
>

export interface VerifiedProjectCopyConflict {
  readonly itemId: string
  readonly name: string
  readonly destination: HostPath
  readonly sourceType: 'file' | 'directory'
  readonly existingType: FileType
}

export interface VerifiedProjectCopySource extends TreeReadPort {
  readonly root: HostPath
}

export interface VerifiedProjectCopyOutcome {
  readonly result: ProjectFileItemResult
  readonly entryCount: number
  readonly receipt?: VerifiedProjectCopyReceipt
}

export interface VerifiedProjectCopyReceipt {
  readonly plan: PlannedTree
  readonly manifest: readonly ManifestRow[]
}

export async function copyVerifiedProjectEntry(options: {
  readonly itemId: string
  readonly name: string
  readonly source: VerifiedProjectCopySource
  readonly sourceType: 'file' | 'directory'
  readonly visibleDestinationDirectory: HostPath
  readonly canonicalDestinationDirectory: HostPath
  readonly destinationHost: VerifiedProjectCopyDestination
  readonly signal: AbortSignal
  readonly assertCurrent: () => void
  readonly revalidateDestinationDirectory: () => Promise<HostPath>
  readonly limits?: ProjectFileCopyLimits
  readonly createStagingId?: () => string
  readonly cleanupStaging: (path: HostPath) => Promise<void>
  readonly cleanupBackup?: (path: HostPath) => Promise<void>
  readonly resolveConflict?: (
    conflict: VerifiedProjectCopyConflict,
  ) => Promise<ProjectFileConflictDecision>
  readonly onReplaceApproved?: () => void
  readonly onEntryProgress?: (completedEntries: number, totalEntries: number) => void
}): Promise<VerifiedProjectCopyOutcome> {
  const limits = options.limits ?? PROJECT_FILE_COPY_LIMITS
  const destination = joinHostPath(options.visibleDestinationDirectory, options.name)
  if (options.signal.aborted) {
    return { result: cancelledItem(options), entryCount: 0 }
  }
  try {
    options.assertCurrent()
    const canonicalDestination = joinHostPath(
      options.canonicalDestinationDirectory,
      options.name,
    )
    const overlapReason = sameHostOverlapReason(
      options.source.root,
      options.sourceType,
      options.canonicalDestinationDirectory,
      canonicalDestination,
    )
    if (overlapReason) {
      return {
        result: {
          itemId: options.itemId,
          destination,
          status: 'skipped',
          effect: 'none',
          reason: overlapReason,
        },
        entryCount: 0,
      }
    }
    let replaceApproved = false
    const existing = await statIfExists(options.destinationHost, canonicalDestination)
    if (existing) {
      if (!options.resolveConflict) {
        return {
          result: conflict(options.itemId, destination),
          entryCount: 0,
        }
      }
      const decision = await options.resolveConflict({
        itemId: options.itemId,
        name: options.name,
        destination,
        sourceType: options.sourceType,
        existingType: existing.type,
      })
      if (decision === 'skip') {
        return {
          result: skippedConflict(options.itemId, destination),
          entryCount: 0,
        }
      }
      if (decision === 'cancel' || options.signal.aborted) {
        return { result: cancelledItem(options), entryCount: 0 }
      }
      replaceApproved = true
      options.onReplaceApproved?.()
    }
    const plan = await preflight(
      options.source,
      options.source.root,
      options.signal,
      limits,
    )
    if (plan.entries[0]?.type !== options.sourceType) {
      throw new UnsupportedSourceError(
        'The top-level source type changed after acquisition',
      )
    }
    const copied = await copyOne(options, plan, replaceApproved)
    return {
      ...copied,
      entryCount: plan.entries.length,
    }
  } catch (reason) {
    return {
      result:
        options.signal.aborted || isAbortError(reason)
          ? cancelledItem(options)
          : {
              itemId: options.itemId,
              destination,
              status: reason instanceof UnsupportedSourceError ? 'skipped' : 'failed',
              effect: 'none',
              reason: boundedReason(reason, 'The source could not be inspected'),
            },
      entryCount: 0,
    }
  }
}

async function copyOne(
  options: Parameters<typeof copyVerifiedProjectEntry>[0],
  plan: PlannedTree,
  replaceApproved: boolean,
): Promise<{
  readonly result: ProjectFileItemResult
  readonly receipt?: VerifiedProjectCopyReceipt
}> {
  const destination = joinHostPath(options.visibleDestinationDirectory, options.name)
  const canonicalDestination = joinHostPath(
    options.canonicalDestinationDirectory,
    options.name,
  )
  const stagingId = options.createStagingId?.() ?? randomUUID()
  const staging = joinHostPath(
    options.canonicalDestinationDirectory,
    `.hvir-import-${stagingId}`,
  )
  const backup = joinHostPath(
    options.canonicalDestinationDirectory,
    `.hvir-import-replace-${stagingId}`,
  )
  let stagingCreated = false
  try {
    options.assertCurrent()
    const expected = await stageTree(
      options,
      options.source,
      options.source.root,
      staging,
      plan,
      () => {
        stagingCreated = true
      },
    )
    options.assertCurrent()
    const sourceManifest = await manifestTree(
      options.source,
      options.source.root,
      options.signal,
      plan,
    )
    const destinationManifest = await manifestTree(
      destinationReadPort(options.destinationHost),
      staging,
      options.signal,
      plan,
    )
    if (
      !manifestsEqual(expected, sourceManifest) ||
      !manifestsEqual(expected, destinationManifest)
    ) {
      throw new Error('The complete staged entry did not match its source')
    }
    const published = await publishVerifiedCopy({
      staging,
      backup,
      canonicalDestination,
      canonicalDestinationDirectory: options.canonicalDestinationDirectory,
      destinationHost: options.destinationHost,
      signal: options.signal,
      assertCurrent: options.assertCurrent,
      revalidateDestinationDirectory: options.revalidateDestinationDirectory,
      replaceApproved,
      resolveConflict: options.resolveConflict
        ? (existingType) =>
            options.resolveConflict!({
              itemId: options.itemId,
              name: options.name,
              destination,
              sourceType: options.sourceType,
              existingType,
            })
        : undefined,
      onReplaceApproved: options.onReplaceApproved,
      cleanupBackup: options.cleanupBackup ?? options.cleanupStaging,
    })
    if (published.outcome === 'published') {
      stagingCreated = false
      return {
        result: {
          itemId: options.itemId,
          destination,
          status: 'completed',
          effect: options.sourceType === 'directory' ? 'copied-directory' : 'copied-file',
        },
        receipt: { plan, manifest: expected },
      }
    }
    if (stagingCreated) {
      await options.cleanupStaging(staging).catch(() => undefined)
      stagingCreated = false
    }
    if (published.outcome === 'conflicted') {
      return { result: conflict(options.itemId, destination) }
    }
    if (published.outcome === 'skipped') {
      return { result: skippedConflict(options.itemId, destination, published.reason) }
    }
    if (published.outcome === 'cancelled') {
      return { result: cancelledItem(options) }
    }
    return {
      result: {
        itemId: options.itemId,
        destination,
        status: 'failed',
        effect: 'none',
        reason: published.reason,
      },
    }
  } catch (reason) {
    if (stagingCreated) {
      await options.cleanupStaging(staging).catch(() => undefined)
    }
    if (isProjectPathExistsError(reason)) {
      return { result: conflict(options.itemId, destination) }
    }
    if (options.signal.aborted || isAbortError(reason)) {
      return { result: cancelledItem(options) }
    }
    return {
      result: {
        itemId: options.itemId,
        destination,
        status: reason instanceof UnsupportedSourceError ? 'skipped' : 'failed',
        effect: 'none',
        reason: boundedReason(reason, 'The source could not be copied'),
      },
    }
  }
}

export async function verifyProjectCopyReceipt(options: {
  readonly receipt: VerifiedProjectCopyReceipt
  readonly source: VerifiedProjectCopySource
  readonly destinationHost: ProjectHost
  readonly destination: HostPath
  readonly signal: AbortSignal
}): Promise<void> {
  const [sourceManifest, destinationManifest] = await Promise.all([
    readProjectCopySourceReceipt(options),
    manifestTree(
      destinationReadPort(options.destinationHost),
      options.destination,
      options.signal,
      options.receipt.plan,
    ),
  ])
  if (
    !manifestsEqual(options.receipt.manifest, sourceManifest) ||
    !manifestsEqual(options.receipt.manifest, destinationManifest)
  ) {
    throw new Error('The source or published destination changed after copy')
  }
}

export async function verifyProjectCopySourceReceipt(options: {
  readonly receipt: VerifiedProjectCopyReceipt
  readonly source: VerifiedProjectCopySource
  readonly signal: AbortSignal
}): Promise<void> {
  if (
    !manifestsEqual(options.receipt.manifest, await readProjectCopySourceReceipt(options))
  ) {
    throw new Error('The source changed after copy')
  }
}

function readProjectCopySourceReceipt(options: {
  readonly receipt: VerifiedProjectCopyReceipt
  readonly source: VerifiedProjectCopySource
  readonly signal: AbortSignal
}): Promise<readonly ManifestRow[]> {
  return manifestTree(
    options.source,
    options.source.root,
    options.signal,
    options.receipt.plan,
  )
}

export function projectHostCopySource(
  host: ProjectHost,
  root: HostPath,
): VerifiedProjectCopySource {
  const transfer = requireTransfer(host)
  return {
    root,
    stat: (path) => host.stat(path),
    readdir: (path) => host.readdir(path),
    readFileChunks: (path, signal) => transfer.readFileChunks(path, { signal }),
  }
}

async function stageTree(
  options: Parameters<typeof copyVerifiedProjectEntry>[0],
  sourceTransfer: TreeReadPort,
  sourceRoot: HostPath,
  stagingRoot: HostPath,
  plan: PlannedTree,
  created: () => void,
): Promise<readonly ManifestRow[]> {
  const destinationTransfer = requireTransfer(options.destinationHost)
  const rows: ManifestRow[] = []
  const root = plan.entries[0]!
  if (root.type === 'directory') {
    await options.destinationHost.createDirectoryExclusive(stagingRoot, {
      mode: 0o755,
      signal: options.signal,
      onCreated: created,
    })
  }
  for (const entry of plan.entries) {
    options.assertCurrent()
    const source = relativeHostPath(sourceRoot, entry.relativePath)
    const destination = relativeHostPath(stagingRoot, entry.relativePath)
    if (entry.type === 'directory') {
      if (entry.relativePath) {
        await options.destinationHost.createDirectoryExclusive(destination, {
          mode: 0o755,
          signal: options.signal,
        })
      }
      rows.push(entry)
      options.onEntryProgress?.(rows.length, plan.entries.length)
      continue
    }
    let streamedBytes = 0
    const hash = createHash('sha256')
    const chunks = (async function* (): AsyncIterable<Uint8Array> {
      for await (const chunk of sourceTransfer.readFileChunks(source, options.signal)) {
        streamedBytes += chunk.byteLength
        if (streamedBytes > entry.size) {
          throw new UnsupportedSourceError('The source file grew during transfer')
        }
        hash.update(chunk)
        yield chunk
      }
      if (streamedBytes !== entry.size) {
        throw new UnsupportedSourceError('The source file changed during transfer')
      }
    })()
    await destinationTransfer.writeFileChunksExclusive(destination, chunks, {
      mode: entry.mode,
      signal: options.signal,
      ...(root.type === 'file' ? { onCreated: created } : {}),
    })
    await destinationTransfer.setMetadata(destination, {
      mode: entry.mode,
      mtimeSeconds: entry.mtimeSeconds,
      signal: options.signal,
    })
    rows.push({ ...entry, sha256: hash.digest('hex') })
    options.onEntryProgress?.(rows.length, plan.entries.length)
  }
  for (const entry of [...plan.entries].reverse()) {
    if (entry.type !== 'directory') continue
    await destinationTransfer.setMetadata(
      relativeHostPath(stagingRoot, entry.relativePath),
      {
        mode: 0o755,
        mtimeSeconds: entry.mtimeSeconds,
        signal: options.signal,
      },
    )
  }
  return rows
}

function requireTransfer(
  host: Pick<ProjectHost, 'fileTransfer'>,
): ProjectFileTransferPort {
  if (!host.fileTransfer)
    throw new Error('This project host cannot stream file transfers')
  return host.fileTransfer
}

function destinationReadPort(host: VerifiedProjectCopyDestination): TreeReadPort {
  const transfer = requireTransfer(host)
  return {
    stat: (path) => host.stat(path),
    readdir: (path) => host.readdir(path),
    readFileChunks: (path, signal) => transfer.readFileChunks(path, { signal }),
  }
}

function sameHostOverlapReason(
  sourceRoot: HostPath,
  sourceType: 'file' | 'directory',
  canonicalDestinationDirectory: HostPath,
  canonicalDestination: HostPath,
): string | undefined {
  if (hostPathEquals(sourceRoot, canonicalDestination)) {
    return 'A file or folder cannot be copied onto itself'
  }
  if (
    sourceType === 'directory' &&
    containsHostPath(sourceRoot, canonicalDestinationDirectory)
  ) {
    return 'A folder cannot be copied into itself or one of its descendants'
  }
  if (containsHostPath(canonicalDestination, sourceRoot)) {
    return 'The destination contains the selected source'
  }
  return undefined
}

function conflict(itemId: string, destination: HostPath): ProjectFileItemResult {
  return {
    itemId,
    destination,
    status: 'conflicted',
    effect: 'none',
    reason: 'The destination already exists',
  }
}

function skippedConflict(
  itemId: string,
  destination: HostPath,
  reason = 'Skipped existing destination',
): ProjectFileItemResult {
  return {
    itemId,
    destination,
    status: 'skipped',
    effect: 'none',
    reason,
  }
}

function cancelledItem(
  options: Parameters<typeof copyVerifiedProjectEntry>[0],
): ProjectFileItemResult {
  return {
    itemId: options.itemId,
    destination: joinHostPath(options.visibleDestinationDirectory, options.name),
    status: 'cancelled',
    effect: 'none',
    reason: boundedReason(options.signal.reason, 'The operation was cancelled'),
  }
}

function isAbortError(reason: unknown): boolean {
  return reason instanceof Error && reason.name === 'AbortError'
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
