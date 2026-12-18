/**
 * Pure tmux output parsers and scrollback bounds for SSH-only persistent
 * terminals (ADR-097, ADR-098). Contains no SSH I/O or mutable state.
 */

import type { ExecResult } from '../../shared/fs-types'
import type { HostId } from '../../shared/host-path'
import {
  PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES,
  PERSISTENT_TERMINAL_CAPTURE_MAX_LINES,
  PERSISTENT_TERMINAL_MIN_TMUX_MAJOR,
  PERSISTENT_TERMINAL_MIN_TMUX_MINOR,
  type PersistentTerminalCreateResult,
  type PersistentTerminalCreateSpec,
  type PersistentTerminalHostDiagnostics,
  type PersistentTerminalHydration,
  type PersistentTerminalLaunchOpQuery,
  type PersistentTerminalLaunchOpResult,
  type PersistentTerminalProbeResult,
  type PersistentTerminalQueryResult,
  type PersistentTerminalRemoteIdentity,
  type PersistentTerminalSessionMetadata,
  type PersistentTerminalTarget,
  type PersistentTerminalTerminateResult,
} from './persistent-terminal-port'
import {
  CAPTURE_BEGIN_MARKER,
  CAPTURE_MISMATCH_MARKER,
  META_LINE_PREFIX,
  PANE_ID_RE,
  REFRESH_DONE_MARKER,
  SAFE_TOKEN_RE,
  SESSION_ID_RE,
  TMUX_FIELD_SEP,
  type ResolvedTmuxEndpoint,
} from './ssh-tmux-commands'

const MAX_UNIX_SOCKET_PATH_BYTES = 103

export interface ParsedTmuxVersion {
  readonly raw: string
  readonly major: number
  readonly minor: number
  readonly supported: boolean
}

export interface ParsedProbeOutput {
  readonly result: PersistentTerminalProbeResult
  readonly endpoint?: ResolvedTmuxEndpoint
}

export type ParsedAtomicCapture =
  | {
      readonly status: 'ok'
      readonly metadata: PersistentTerminalSessionMetadata
      readonly hydration: PersistentTerminalHydration
    }
  | { readonly status: 'mismatch' }
  | { readonly status: 'absent' }
  | { readonly status: 'not-registered' }
  | { readonly status: 'unavailable'; readonly reason: string }

export function parseTmuxVersion(rawOutput: string): ParsedTmuxVersion | undefined {
  const line = rawOutput.trim().split(/\r?\n/)[0]?.trim() ?? ''
  const match = /^tmux\s+(?:next-)?(\d+)\.(\d+)[A-Za-z0-9._-]*$/.exec(line)
  if (!match) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return undefined
  const supported =
    major > PERSISTENT_TERMINAL_MIN_TMUX_MAJOR ||
    (major === PERSISTENT_TERMINAL_MIN_TMUX_MAJOR &&
      minor >= PERSISTENT_TERMINAL_MIN_TMUX_MINOR)
  return { raw: line, major, minor, supported }
}

export function isTmuxNoServerMessage(text: string): boolean {
  return /no server running|no such file or directory|connection refused|failed to connect to server/i.test(
    text,
  )
}

export function isTmuxProtocolMismatchMessage(text: string): boolean {
  return /protocol version mismatch/i.test(text)
}

export function parseProbeOutput(execResult: ExecResult): ParsedProbeOutput {
  const lines = execResult.stdout.split(/\r?\n/)
  const errLine = lines.find((line) => line.startsWith('HVIR_ERR:'))
  if (errLine) {
    if (errLine.startsWith('HVIR_ERR:namespace-unsafe')) {
      return {
        result: {
          available: false,
          code: 'namespace-unsafe',
          message:
            'Remote persistent terminal directory /tmp/hvir-<uid> failed ownership, symlink, or 0700 permission verification.',
        },
      }
    }
    if (errLine.startsWith('HVIR_ERR:tmux-missing')) {
      return {
        result: {
          available: false,
          code: 'tmux-missing',
          message:
            'Persistent SSH terminals require tmux >= 3.4 on the remote host, but tmux was not found in PATH or standard locations.',
        },
      }
    }
  }
  const fields = new Map<string, string>()
  for (const line of lines) {
    const eq = line.indexOf('=')
    if (eq > 0 && line.startsWith('HVIR_PROBE_')) {
      fields.set(line.slice(0, eq), line.slice(eq + 1))
    }
  }
  const uidStr = fields.get('HVIR_PROBE_UID') ?? ''
  const remoteUid = /^\d+$/.test(uidStr) ? Number(uidStr) : undefined
  const diagnostics: PersistentTerminalHostDiagnostics | undefined =
    remoteUid !== undefined ||
    fields.get('HVIR_PROBE_LINGER') ||
    fields.get('HVIR_PROBE_KUP')
      ? {
          ...(remoteUid !== undefined ? { remoteUid } : {}),
          ...(fields.get('HVIR_PROBE_LINGER') === 'yes'
            ? { lingerEnabled: true }
            : fields.get('HVIR_PROBE_LINGER') === 'no'
              ? { lingerEnabled: false }
              : {}),
          ...(fields.get('HVIR_PROBE_KUP') === 'yes'
            ? { killUserProcesses: true }
            : fields.get('HVIR_PROBE_KUP') === 'no'
              ? { killUserProcesses: false }
              : {}),
        }
      : undefined

  const tmuxPath = fields.get('HVIR_PROBE_TMUX') ?? ''
  const socketPath = fields.get('HVIR_PROBE_SOCK') ?? ''
  const namespaceDir = fields.get('HVIR_PROBE_DIR') ?? ''
  const rawVersion = fields.get('HVIR_PROBE_VER') ?? ''
  if (
    !tmuxPath.startsWith('/') ||
    remoteUid === undefined ||
    !socketPath.startsWith('/')
  ) {
    return {
      result: {
        available: false,
        code: 'transport-unavailable',
        message: 'Could not determine remote tmux capabilities.',
        diagnostics,
      },
    }
  }
  if (Buffer.byteLength(socketPath, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES) {
    return {
      result: {
        available: false,
        code: 'namespace-unsafe',
        message:
          'Remote persistent terminal socket path exceeds Unix socket length bounds.',
        diagnostics,
      },
    }
  }
  const parsedVersion = parseTmuxVersion(rawVersion)
  if (!parsedVersion || !parsedVersion.supported) {
    return {
      result: {
        available: false,
        code: 'tmux-unsupported-version',
        detectedVersion: rawVersion || undefined,
        message: `Persistent SSH terminals require tmux >= ${PERSISTENT_TERMINAL_MIN_TMUX_MAJOR}.${PERSISTENT_TERMINAL_MIN_TMUX_MINOR}, found ${rawVersion || 'unknown version'}.`,
        diagnostics,
      },
    }
  }
  const term = fields.get('HVIR_PROBE_TERM') ?? ''
  if (term !== 'tmux-256color' && term !== 'xterm-256color') {
    return {
      result: {
        available: false,
        code: 'terminfo-unavailable',
        message:
          'Remote host lacks usable tmux-256color and xterm-256color terminfo entries required for persistent SSH terminals.',
        diagnostics,
      },
    }
  }
  const srvState = fields.get('HVIR_PROBE_SRV_STATE') ?? 'none'
  const srvInfo = fields.get('HVIR_PROBE_SRV_INFO') ?? ''
  if (srvState === 'running') {
    const runningVersion = parseTmuxVersion(
      srvInfo.startsWith('tmux ') ? srvInfo : `tmux ${srvInfo}`,
    )
    if (!runningVersion || !runningVersion.supported) {
      return {
        result: {
          available: false,
          code: 'server-incompatible',
          detectedVersion: srvInfo || undefined,
          message:
            'The running remote tmux server on hvir’s socket is an unsupported version. Stop the stale remote tmux server before launching new sessions.',
          diagnostics,
        },
      }
    }
  } else if (srvState === 'error' && !isTmuxNoServerMessage(srvInfo)) {
    return {
      result: {
        available: false,
        code: 'server-incompatible',
        message: isTmuxProtocolMismatchMessage(srvInfo)
          ? 'The running remote tmux server on hvir’s socket has a protocol version mismatch with tmux. Stop the stale remote tmux server before launching new sessions.'
          : `The existing remote tmux server on hvir’s socket is unusable: ${srvInfo || 'unknown error'}`,
        diagnostics,
      },
    }
  }

  return {
    result: {
      available: true,
      tmuxVersion: parsedVersion.raw,
      defaultTerminal: term,
      diagnostics,
    },
    endpoint: {
      tmuxPath,
      socketPath,
      namespaceDir,
      remoteUid,
      tmuxVersion: parsedVersion.raw,
      defaultTerminal: term,
    },
  }
}

export function parseCreateOutput(
  execResult: ExecResult,
  spec: PersistentTerminalCreateSpec,
): PersistentTerminalCreateResult {
  const lines = execResult.stdout.split(/\r?\n/).filter((line) => line.length > 0)
  for (const line of lines) {
    if (line.startsWith('HVIR_ERR:namespace-unsafe')) {
      return {
        status: 'unavailable',
        code: 'namespace-unsafe',
        message: 'Remote persistent terminal namespace failed safety verification.',
      }
    }
    if (line.startsWith('HVIR_ERR:cwd-missing')) {
      return {
        status: 'conflict',
        message: `Remote working directory does not exist: ${spec.cwd.path}`,
      }
    }
    if (line.startsWith('HVIR_ERR:create-failed:')) {
      const detail = line.slice('HVIR_ERR:create-failed:'.length)
      if (isTmuxProtocolMismatchMessage(detail)) {
        return {
          status: 'unavailable',
          code: 'server-incompatible',
          message:
            'The running remote tmux server on hvir’s socket has a protocol version mismatch.',
        }
      }
      return {
        status: 'uncertain',
        message: detail || 'Remote tmux session creation did not confirm.',
      }
    }
  }
  const existingLines = lines.filter((line) => line.startsWith('HVIR_EXISTING\t'))
  if (existingLines.length > 0) {
    const parsed = uniqueIdentities(
      existingLines.map((line) => line.slice('HVIR_EXISTING\t'.length)),
      spec.hostId,
    )
    if (parsed.length !== 1) {
      return {
        status: 'conflict',
        message: 'Launch operation matched multiple or malformed remote tmux sessions.',
      }
    }
    const identity = parsed[0]!
    if (
      identity.ownerLineage !== spec.ownerLineage ||
      identity.terminalId !== spec.terminalId ||
      identity.launchOperationId !== spec.launchOperationId ||
      identity.incarnation !== spec.incarnation
    ) {
      return {
        status: 'conflict',
        message:
          'Existing remote tmux session for this launch operation has conflicting identity.',
      }
    }
    return { status: 'already-exists', identity }
  }
  const createdLine = lines.find((line) => line.startsWith('HVIR_CREATED\t'))
  if (createdLine) {
    const identity = parseIdentityLine(
      createdLine.slice('HVIR_CREATED\t'.length),
      spec.hostId,
    )
    if (!identity) {
      return {
        status: 'uncertain',
        message: 'Remote tmux session creation returned malformed identity.',
      }
    }
    return { status: 'created', identity }
  }
  return {
    status: 'uncertain',
    message: 'Remote tmux session creation produced no confirmation.',
  }
}

export function parseQueryByLaunchOpOutput(
  execResult: ExecResult,
  query: PersistentTerminalLaunchOpQuery,
): PersistentTerminalLaunchOpResult {
  const lines = execResult.stdout.split(/\r?\n/).filter((line) => line.length > 0)
  for (const line of lines) {
    if (line.startsWith('HVIR_ERR:namespace-unsafe')) {
      return {
        status: 'unreachable',
        message: 'Remote persistent terminal namespace failed safety verification.',
      }
    }
    if (line === 'HVIR_NO_SERVER') return { status: 'absent' }
    if (line.startsWith('HVIR_TMUX_ERR:')) {
      const detail = line.slice('HVIR_TMUX_ERR:'.length)
      if (isTmuxNoServerMessage(detail)) return { status: 'absent' }
      return { status: 'unreachable', message: detail || 'Remote tmux query failed.' }
    }
  }
  const matches = new Map<
    string,
    {
      readonly identity: PersistentTerminalRemoteIdentity
      readonly metadata: PersistentTerminalSessionMetadata
    }
  >()
  for (const line of lines) {
    if (!line.startsWith('HVIR_PANE\t')) continue
    const parsed = parseQueryPaneRow(line.slice('HVIR_PANE\t'.length), query.hostId)
    if (!parsed) continue
    if (
      parsed.identity.ownerLineage === query.ownerLineage &&
      parsed.identity.launchOperationId === query.launchOperationId &&
      !matches.has(parsed.identity.sessionId)
    ) {
      matches.set(parsed.identity.sessionId, parsed)
    }
  }
  if (matches.size === 0) {
    return lines.some((line) => line.startsWith('HVIR_QUERY_DONE:'))
      ? { status: 'absent' }
      : {
          status: 'unreachable',
          message: 'Remote tmux launch-operation query was incomplete.',
        }
  }
  if (matches.size > 1) {
    return {
      status: 'ambiguous',
      message: 'Multiple remote tmux sessions matched the same launch operation.',
    }
  }
  const [match] = matches.values()
  return { status: 'found', identity: match!.identity, metadata: match!.metadata }
}

export function parseQueryExactOutput(
  execResult: ExecResult,
  target: PersistentTerminalTarget,
): PersistentTerminalQueryResult {
  const lines = execResult.stdout.split(/\r?\n/).filter((line) => line.length > 0)
  for (const line of lines) {
    if (line.startsWith('HVIR_ERR:namespace-unsafe')) {
      return {
        status: 'unreachable',
        message: 'Remote persistent terminal namespace failed safety verification.',
      }
    }
    if (line === 'HVIR_NO_SERVER') return { status: 'absent' }
    if (line.startsWith('HVIR_TMUX_ERR:')) {
      const detail = line.slice('HVIR_TMUX_ERR:'.length)
      if (isTmuxNoServerMessage(detail)) return { status: 'absent' }
      return { status: 'unreachable', message: detail || 'Remote tmux query failed.' }
    }
  }
  const srvLine = lines.find((line) => line.startsWith('HVIR_SRV:'))
  if (!srvLine) {
    return {
      status: 'unreachable',
      message: 'Remote tmux server incarnation was not reported.',
    }
  }
  if (
    srvLine.slice('HVIR_SRV:'.length) !== `${target.serverPid}:${target.serverStartTime}`
  ) {
    return {
      status: 'mismatch',
      message: 'Remote tmux server incarnation changed on the isolated socket.',
    }
  }
  for (const line of lines) {
    if (!line.startsWith('HVIR_PANE\t')) continue
    const parsed = parseQueryPaneRow(line.slice('HVIR_PANE\t'.length), target.hostId)
    if (!parsed || parsed.identity.sessionId !== target.sessionId) continue
    const matchesTarget =
      parsed.identity.paneId === target.paneId &&
      parsed.identity.ownerLineage === target.ownerLineage &&
      parsed.identity.terminalId === target.terminalId &&
      parsed.identity.incarnation === target.incarnation
    if (!matchesTarget) {
      return {
        status: 'mismatch',
        message: 'Remote tmux session identity or incarnation did not match.',
      }
    }
    if (parsed.metadata.paneDead) {
      return {
        status: 'exited',
        metadata: parsed.metadata,
        exitCode: parsed.metadata.exitCode,
        signal: parsed.metadata.signal,
      }
    }
    return { status: 'live', metadata: parsed.metadata }
  }
  return lines.some((line) => line.startsWith('HVIR_EXACT_DONE:'))
    ? { status: 'absent' }
    : { status: 'unreachable', message: 'Remote tmux exact query was incomplete.' }
}

export function parseAtomicCaptureOutput(
  execResult: ExecResult,
  preHydrationTruncated: boolean,
): ParsedAtomicCapture {
  const stdout = execResult.stdout
  if (stdout.startsWith('HVIR_ERR:namespace-unsafe')) {
    return {
      status: 'unavailable',
      reason: 'Remote persistent terminal namespace failed safety verification.',
    }
  }
  if (stdout.trim() === 'HVIR_NO_SERVER' || isTmuxNoServerMessage(execResult.stderr)) {
    return { status: 'absent' }
  }
  if (stdout.trim() === 'HVIR_CLIENT_NOT_REGISTERED') {
    return { status: 'not-registered' }
  }
  if (stdout.includes(CAPTURE_MISMATCH_MARKER)) {
    return { status: 'mismatch' }
  }
  const metaIndex = stdout.indexOf(META_LINE_PREFIX)
  if (metaIndex < 0) {
    return {
      status: 'unavailable',
      reason:
        execResult.stderr.trim() || 'Remote scrollback capture metadata was unavailable.',
    }
  }
  const metaEnd = stdout.indexOf('\n', metaIndex)
  if (metaEnd < 0) {
    return { status: 'unavailable', reason: 'Remote metadata header was truncated.' }
  }
  const metaLine = stdout.slice(metaIndex + META_LINE_PREFIX.length, metaEnd)
  const metaSep = fieldSeparator(metaLine)
  const metadata = parseMetadataFields(metaLine.split(metaSep), metaSep)
  if (!metadata) {
    return { status: 'unavailable', reason: 'Remote metadata header was malformed.' }
  }
  const rest = stdout.slice(metaEnd + 1)
  const beginSentinel = `${CAPTURE_BEGIN_MARKER}\n`
  if (!rest.startsWith(beginSentinel)) {
    return {
      status: 'ok',
      metadata,
      hydration: {
        available: false,
        scrollback: '',
        historyTruncated: true,
        reason: 'Remote scrollback capture payload was unavailable.',
      },
    }
  }
  const rawBody = rest.slice(beginSentinel.length)
  const refreshSuffix = `${REFRESH_DONE_MARKER}\n`
  const refreshTrimmed = rawBody.endsWith(refreshSuffix)
    ? rawBody.slice(0, -refreshSuffix.length)
    : rawBody.endsWith(REFRESH_DONE_MARKER)
      ? rawBody.slice(0, -REFRESH_DONE_MARKER.length)
      : undefined
  if (refreshTrimmed === undefined) {
    return {
      status: 'unavailable',
      reason: 'Atomic capture ended before refresh-client completed.',
    }
  }
  const bounded = boundCapturedScrollback(
    refreshTrimmed,
    Boolean(execResult.outputTruncated) ||
      preHydrationTruncated ||
      metadata.historySize > PERSISTENT_TERMINAL_CAPTURE_MAX_LINES,
  )
  return {
    status: 'ok',
    metadata,
    hydration: {
      available: true,
      scrollback: bounded.scrollback,
      historyTruncated: bounded.truncated,
    },
  }
}

export function parseTerminateOutput(
  execResult: ExecResult,
): PersistentTerminalTerminateResult {
  const lines = execResult.stdout.split(/\r?\n/).filter((line) => line.length > 0)
  for (const line of lines) {
    if (line.startsWith('HVIR_ERR:namespace-unsafe')) {
      return {
        status: 'uncertain',
        message: 'Remote persistent terminal namespace failed safety verification.',
      }
    }
    if (line === 'HVIR_TERMINATED') return { status: 'terminated' }
    if (line === 'HVIR_ABSENT' || line === 'HVIR_NO_SERVER') {
      return { status: 'already-absent' }
    }
    if (line === 'HVIR_MISMATCH') {
      return {
        status: 'mismatch',
        message:
          'Remote tmux server or session incarnation did not match; session was not killed.',
      }
    }
    if (line.startsWith('HVIR_TMUX_ERR:')) {
      const detail = line.slice('HVIR_TMUX_ERR:'.length)
      if (isTmuxNoServerMessage(detail)) return { status: 'already-absent' }
      return { status: 'uncertain', message: detail || 'Remote tmux terminate failed.' }
    }
  }
  return {
    status: 'uncertain',
    message: 'Remote tmux termination produced no confirmation.',
  }
}

export function boundCapturedScrollback(
  raw: string,
  alreadyTruncated: boolean,
): { readonly scrollback: string; readonly truncated: boolean } {
  let truncated = alreadyTruncated
  let text = raw
  const lines = text.split('\n')
  const hasTrailingNewline = text.endsWith('\n')
  const logicalLines = hasTrailingNewline ? lines.slice(0, -1) : lines
  if (logicalLines.length > PERSISTENT_TERMINAL_CAPTURE_MAX_LINES) {
    truncated = true
    text =
      logicalLines.slice(-PERSISTENT_TERMINAL_CAPTURE_MAX_LINES).join('\n') +
      (hasTrailingNewline ? '\n' : '')
  }
  if (Buffer.byteLength(text, 'utf8') > PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES) {
    truncated = true
    text = sliceUtf8TailWithinBytes(text, PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES)
  }
  return { scrollback: text, truncated }
}

/** Keeps the newest `<= maxBytes` UTF-8 tail cleanly aligned to UTF-8 and line boundaries. */
export function sliceUtf8TailWithinBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let start = buf.length - maxBytes
  // Advance past any UTF-8 continuation bytes (0x80..0xBF) so decoding never splits a code point.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++
  const sliced = buf.subarray(start).toString('utf8')
  const firstNewline = sliced.indexOf('\n')
  // Drop the partial oldest line when a later complete newline boundary exists.
  if (firstNewline >= 0 && firstNewline + 1 < sliced.length) {
    return sliced.slice(firstNewline + 1)
  }
  return sliced
}

function fieldSeparator(line: string): string {
  return line.includes(TMUX_FIELD_SEP) ? TMUX_FIELD_SEP : '\t'
}

function parseIdentityLine(
  line: string,
  hostId: HostId,
): PersistentTerminalRemoteIdentity | undefined {
  const parts = line.split(fieldSeparator(line))
  if (parts.length < 9) return undefined
  const [sp, st, sid, pid, ppid, lin, tid, lop, inc] = parts
  const serverPid = Number(sp)
  const serverStartTime = Number(st)
  const panePid = Number(ppid)
  if (
    !Number.isSafeInteger(serverPid) ||
    serverPid <= 0 ||
    !Number.isSafeInteger(serverStartTime) ||
    serverStartTime <= 0 ||
    !Number.isSafeInteger(panePid) ||
    panePid <= 0 ||
    !SESSION_ID_RE.test(sid ?? '') ||
    !PANE_ID_RE.test(pid ?? '') ||
    !SAFE_TOKEN_RE.test(lin ?? '') ||
    !SAFE_TOKEN_RE.test(tid ?? '') ||
    !SAFE_TOKEN_RE.test(lop ?? '') ||
    !SAFE_TOKEN_RE.test(inc ?? '')
  ) {
    return undefined
  }
  return {
    hostId,
    ownerLineage: lin!,
    terminalId: tid!,
    launchOperationId: lop!,
    incarnation: inc!,
    serverPid,
    serverStartTime,
    sessionId: sid!,
    paneId: pid!,
    panePid,
  }
}

function uniqueIdentities(
  lines: readonly string[],
  hostId: HostId,
): PersistentTerminalRemoteIdentity[] {
  const bySession = new Map<string, PersistentTerminalRemoteIdentity>()
  for (const line of lines) {
    const parsed = parseIdentityLine(line, hostId)
    if (!parsed) return []
    if (!bySession.has(parsed.sessionId)) bySession.set(parsed.sessionId, parsed)
  }
  return [...bySession.values()]
}

export function parseMetadataFields(
  fields: readonly string[],
  separator = TMUX_FIELD_SEP,
): PersistentTerminalSessionMetadata | undefined {
  if (fields.length < 9) return undefined
  const [
    histSize,
    histLimit,
    altOn,
    colsRaw,
    rowsRaw,
    deadRaw,
    deadStatus,
    deadSig,
    ...titleParts
  ] = fields
  const historySize = Number(histSize)
  const historyLimit = Number(histLimit)
  const cols = Number(colsRaw)
  const rows = Number(rowsRaw)
  if (
    !Number.isSafeInteger(historySize) ||
    historySize < 0 ||
    !Number.isSafeInteger(historyLimit) ||
    historyLimit < 0 ||
    !Number.isSafeInteger(cols) ||
    cols <= 0 ||
    !Number.isSafeInteger(rows) ||
    rows <= 0
  ) {
    return undefined
  }
  const paneDead = deadRaw === '1'
  const exitCode =
    deadStatus !== undefined && /^\d+$/.test(deadStatus) ? Number(deadStatus) : undefined
  const signal = deadSig && deadSig.length > 0 ? deadSig : undefined
  return {
    title: titleParts.join(separator),
    alternateScreen: altOn === '1',
    historySize,
    historyLimit,
    cols,
    rows,
    paneDead,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal !== undefined ? { signal } : {}),
  }
}

function parseQueryPaneRow(
  line: string,
  hostId: HostId,
):
  | {
      readonly identity: PersistentTerminalRemoteIdentity
      readonly metadata: PersistentTerminalSessionMetadata
    }
  | undefined {
  const sep = fieldSeparator(line)
  const parts = line.split(sep)
  if (parts.length < 18) return undefined
  const identity = parseIdentityLine(parts.slice(0, 9).join(sep), hostId)
  if (!identity) return undefined
  const metadata = parseMetadataFields(parts.slice(9), sep)
  if (!metadata) return undefined
  return { identity, metadata }
}
