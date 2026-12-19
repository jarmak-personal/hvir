import { createHash } from 'node:crypto'

import {
  isProjectFileEntryName,
  joinHostPath,
  type DirEntry,
  type HostPath,
  type Stat,
} from '../../shared'
import type { ProjectFileMode } from '../project-host'
import type { ProjectFileCopyLimits } from './project-file-copy-limits'
import { normalizeVerifiedProjectEntryMetadata } from './verified-project-entry-metadata'

export const VERIFIED_COPY_YIELD_INTERVAL = 64

export interface PlannedEntry {
  readonly relativePath: string
  readonly type: 'file' | 'directory'
  readonly size: number
  readonly mode: ProjectFileMode
  readonly mtimeSeconds: number
}

export interface PlannedTree {
  readonly entries: readonly PlannedEntry[]
}

export interface ManifestRow extends PlannedEntry {
  readonly sha256?: string
}

export interface TreeReadPort {
  stat(path: HostPath): Promise<Stat>
  readdir(path: HostPath): Promise<readonly DirEntry[]>
  readFileChunks(path: HostPath, signal: AbortSignal): AsyncIterable<Uint8Array>
}

export class UnsupportedSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedSourceError'
  }
}

/** Streaming SHA-256 accumulator over canonical sorted manifest records (O(1) memory). */
export class ManifestDigestBuilder {
  private readonly hash = createHash('sha256')
  private count = 0

  append(row: ManifestRow): void {
    this.count += 1
    const relativeBytes = Buffer.byteLength(row.relativePath, 'utf8')
    this.hash.update(
      `${relativeBytes}:${row.relativePath}\0${row.type}\0${row.size}\0${row.mode}\0${row.mtimeSeconds}\0${row.sha256 ?? ''}\n`,
    )
  }

  finish(): string {
    this.hash.update(`count:${this.count}\n`)
    return this.hash.digest('hex')
  }
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

export async function preflight(
  source: TreeReadPort,
  root: HostPath,
  signal: AbortSignal,
  limits: ProjectFileCopyLimits,
  options: { readonly onProgress?: (scannedEntries: number) => void } = {},
): Promise<PlannedTree> {
  const entries: PlannedEntry[] = []
  const stack: {
    readonly path: HostPath
    readonly relativePath: string
    readonly depth: number
  }[] = [{ path: root, relativePath: '', depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()!
    signal.throwIfAborted()
    if (entries.length > 0 && entries.length % VERIFIED_COPY_YIELD_INTERVAL === 0) {
      await yieldToEventLoop()
      signal.throwIfAborted()
    }
    if (limits.maxDepth !== undefined && current.depth > limits.maxDepth) {
      throw new UnsupportedSourceError('The source exceeds the depth limit')
    }
    if (limits.maxEntries !== undefined && entries.length >= limits.maxEntries) {
      throw new UnsupportedSourceError('The source exceeds the entry limit')
    }
    const stat = await source.stat(current.path)
    if (stat.type === 'symlink') {
      throw new UnsupportedSourceError(
        `Symbolic links are unsupported${current.relativePath ? ` at ${current.relativePath}` : ''}`,
      )
    }
    if (stat.type !== 'file' && stat.type !== 'dir') {
      throw new UnsupportedSourceError(
        `Unsupported filesystem entry${current.relativePath ? ` at ${current.relativePath}` : ''}`,
      )
    }
    const entry = plannedEntry(current.relativePath, stat)
    entries.push(entry)
    options.onProgress?.(entries.length)
    if (entry.type === 'directory') {
      const children = [...(await source.readdir(current.path))].sort((a, b) =>
        a.name.localeCompare(b.name, 'en'),
      )
      for (const child of children) {
        if (!isProjectFileEntryName(child.name)) {
          throw new UnsupportedSourceError('A source contains an invalid entry name')
        }
      }
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index]!
        const relative = current.relativePath
          ? `${current.relativePath}/${child.name}`
          : child.name
        stack.push({
          path: joinHostPath(current.path, child.name),
          relativePath: relative,
          depth: current.depth + 1,
        })
      }
    }
  }
  return { entries }
}

/** Verify every planned entry incrementally into a canonical digest without copying the manifest. */
export async function digestManifestTree(
  source: TreeReadPort,
  root: HostPath,
  signal: AbortSignal,
  plan: PlannedTree,
  options: {
    readonly onEntry?: (verifiedEntries: number, totalEntries: number) => void
  } = {},
): Promise<string> {
  const childrenByParent = new Map<string, string[]>()
  for (const entry of plan.entries) {
    if (!entry.relativePath) continue
    const parent = parentRelative(entry.relativePath)
    const base = basenameRelative(entry.relativePath)
    const siblings = childrenByParent.get(parent)
    if (siblings) siblings.push(base)
    else childrenByParent.set(parent, [base])
  }
  for (const siblings of childrenByParent.values()) siblings.sort()

  const digest = new ManifestDigestBuilder()
  let verified = 0
  for (const expected of plan.entries) {
    signal.throwIfAborted()
    if (verified > 0 && verified % VERIFIED_COPY_YIELD_INTERVAL === 0) {
      await yieldToEventLoop()
      signal.throwIfAborted()
    }
    const path = relativeHostPath(root, expected.relativePath)
    const stat = await source.stat(path)
    const actual = plannedEntry(expected.relativePath, stat)
    if (!sameMetadata(expected, actual)) {
      throw new Error('A manifest entry changed type, size, mode, or modification time')
    }
    if (actual.type === 'directory') {
      const expectedChildren = childrenByParent.get(expected.relativePath) ?? []
      const actualChildren = (await source.readdir(path))
        .map((entry) => entry.name)
        .sort()
      if (!stringArraysEqual(expectedChildren, actualChildren)) {
        throw new Error('A directory manifest contains a missing or extra entry')
      }
      digest.append(actual)
      verified += 1
      options.onEntry?.(verified, plan.entries.length)
      continue
    }
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of source.readFileChunks(path, signal)) {
      bytes += chunk.byteLength
      if (bytes > actual.size) throw new Error('A manifest file grew while hashing')
      hash.update(chunk)
    }
    if (bytes !== actual.size) throw new Error('A manifest file changed while hashing')
    digest.append({ ...actual, sha256: hash.digest('hex') })
    verified += 1
    options.onEntry?.(verified, plan.entries.length)
  }
  return digest.finish()
}

export function relativeHostPath(root: HostPath, relativePath: string): HostPath {
  return relativePath ? joinHostPath(root, ...relativePath.split('/')) : root
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function plannedEntry(relativePath: string, stat: Stat): PlannedEntry {
  const normalized = normalizeVerifiedProjectEntryMetadata(stat)
  if (!normalized.ok) {
    throw new UnsupportedSourceError(
      normalized.reason === 'unsupported-entry'
        ? 'A manifest contains an unsupported entry'
        : 'A source has unusable metadata',
    )
  }
  return { relativePath, ...normalized.value }
}

function sameMetadata(left: PlannedEntry, right: PlannedEntry): boolean {
  return (
    left.relativePath === right.relativePath &&
    left.type === right.type &&
    left.size === right.size &&
    left.mode === right.mode &&
    left.mtimeSeconds === right.mtimeSeconds
  )
}

function parentRelative(path: string): string {
  const at = path.lastIndexOf('/')
  return at < 0 ? '' : path.slice(0, at)
}

function basenameRelative(path: string): string {
  const at = path.lastIndexOf('/')
  return at < 0 ? path : path.slice(at + 1)
}
