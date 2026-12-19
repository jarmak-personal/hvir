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

export async function preflight(
  source: TreeReadPort,
  root: HostPath,
  signal: AbortSignal,
  limits: ProjectFileCopyLimits,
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

export async function manifestTree(
  source: TreeReadPort,
  root: HostPath,
  signal: AbortSignal,
  plan: PlannedTree,
): Promise<readonly ManifestRow[]> {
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

  const rows: ManifestRow[] = []
  for (const expected of plan.entries) {
    signal.throwIfAborted()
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
      if (JSON.stringify(expectedChildren) !== JSON.stringify(actualChildren)) {
        throw new Error('A directory manifest contains a missing or extra entry')
      }
      rows.push(actual)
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
    rows.push({ ...actual, sha256: hash.digest('hex') })
  }
  return rows
}

export function relativeHostPath(root: HostPath, relativePath: string): HostPath {
  return relativePath ? joinHostPath(root, ...relativePath.split('/')) : root
}

export function manifestsEqual(
  left: readonly ManifestRow[],
  right: readonly ManifestRow[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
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
