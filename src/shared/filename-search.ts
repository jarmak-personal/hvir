import type { HostPath } from './host-path'

export const FILENAME_SEARCH_RESULT_LIMIT = 100

export type FilenameSearchConsumer = 'tree' | 'terminal-link'

export interface FilenameSearchRequest {
  readonly root: HostPath
  readonly query: string
  readonly includeIgnored: boolean
  readonly refreshVersion: number
  /** Renderer-generation monotonic token used to reject out-of-order IPC completion. */
  readonly requestId: number
  /** Independent consumer scope sharing one bounded workspace index per owner. */
  readonly consumer?: FilenameSearchConsumer
  /** Match exact basenames case-insensitively without substring or wildcard matching. */
  readonly exactName?: boolean
  /** Sort multi-match results by modification time descending using bounded `stat`. */
  readonly sortByMtime?: boolean
}

export interface FilenameSearchResult {
  readonly path: HostPath
  readonly name: string
  /** POSIX path relative to the active workspace, or `.` for a root file. */
  readonly parentPath: string
  readonly mtimeMs?: number
}

export interface FilenameSearchResponse {
  readonly results: readonly FilenameSearchResult[]
  readonly traversalTruncated: boolean
  readonly resultsTruncated: boolean
}
