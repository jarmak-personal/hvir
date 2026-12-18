/**
 * Pure tmux command validation and composition for SSH-only persistent terminals
 * (ADR-097, ADR-098). Contains no SSH I/O or mutable state.
 */

import { createHash } from 'node:crypto'

import type { HostId } from '../../shared/host-path'
import {
  PERSISTENT_TERMINAL_CAPTURE_MAX_LINES,
  PERSISTENT_TERMINAL_HISTORY_LIMIT,
  type PersistentTerminalCreateSpec,
  type PersistentTerminalLaunchOpQuery,
  type PersistentTerminalTarget,
} from './persistent-terminal-port'
import { quoteSshArgument } from './ssh-command'

export const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]{1,128}$/
export const SESSION_ID_RE = /^\$\d+$/
export const PANE_ID_RE = /^%\d+$/
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const CLIENT_TTY_RE = /^\/dev\/[A-Za-z0-9/_.-]{1,120}$/

export const ATTACH_START_PREFIX = '__HVIR_ATTACH_START__:'
export const ATTACH_ERR_PREFIX = '__HVIR_ATTACH_ERR__:'
export const ATTACH_MISMATCH_MARKER = '__HVIR_ATTACH_MISMATCH__'
export const CAPTURE_MISMATCH_MARKER = '__HVIR_CAPTURE_MISMATCH__'
export const CAPTURE_BEGIN_MARKER = 'HVIR_CAPTURE_BEGIN'
export const REFRESH_DONE_MARKER = 'HVIR_REFRESH_DONE'
/**
 * Printable ASCII delimiter for tmux format strings.
 * tmux 3.5a sanitizes literal tabs (`\t`) to `_` under non-UTF-8 SSH `C`
 * locales (such as non-interactive macOS `sshd`); `|` is always preserved
 * verbatim and cannot appear in any validated identity or numeric field.
 */
export const TMUX_FIELD_SEP = '|'
export const META_LINE_PREFIX = `HVIR_META${TMUX_FIELD_SEP}`

export interface ResolvedTmuxEndpoint {
  readonly tmuxPath: string
  readonly socketPath: string
  readonly namespaceDir: string
  readonly remoteUid: number
  readonly tmuxVersion: string
  readonly defaultTerminal: 'tmux-256color' | 'xterm-256color'
}

export function assertHostMatch(expected: HostId, actual: HostId, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label} belongs to host '${actual}', expected '${expected}'`)
  }
}

export function assertSafeToken(value: string, label: string): void {
  if (!SAFE_TOKEN_RE.test(value)) {
    throw new Error(`Invalid persistent terminal ${label}`)
  }
}

export function assertSessionId(value: string): void {
  if (!SESSION_ID_RE.test(value)) {
    throw new Error('Invalid persistent terminal sessionId')
  }
}

export function assertPaneId(value: string): void {
  if (!PANE_ID_RE.test(value)) {
    throw new Error('Invalid persistent terminal paneId')
  }
}

export function assertPositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid persistent terminal ${label}`)
  }
}

export function assertSafeClientTty(value: string): void {
  if (!CLIENT_TTY_RE.test(value)) {
    throw new Error('Invalid persistent terminal client TTY')
  }
}

export function normalizeDimensions(
  cols?: number,
  rows?: number,
): { readonly cols: number; readonly rows: number } {
  const c = cols ?? 80
  const r = rows ?? 24
  if (!Number.isInteger(c) || c < 1 || c > 1000) {
    throw new Error('Invalid terminal column count')
  }
  if (!Number.isInteger(r) || r < 1 || r > 1000) {
    throw new Error('Invalid terminal row count')
  }
  return { cols: c, rows: r }
}

export function validateCreateSpec(
  hostId: HostId,
  spec: PersistentTerminalCreateSpec,
): { readonly cols: number; readonly rows: number } {
  assertHostMatch(hostId, spec.hostId, 'Persistent terminal request')
  assertHostMatch(hostId, spec.cwd.hostId, 'Working directory')
  if (spec.pathPrefix)
    assertHostMatch(hostId, spec.pathPrefix.hostId, 'Command directory')
  assertSafeToken(spec.ownerLineage, 'ownerLineage')
  assertSafeToken(spec.terminalId, 'terminalId')
  assertSafeToken(spec.launchOperationId, 'launchOperationId')
  assertSafeToken(spec.incarnation, 'incarnation')
  if (!spec.file || spec.file.includes('\0')) {
    throw new Error('Invalid persistent terminal executable')
  }
  for (const arg of spec.args ?? []) {
    if (arg.includes('\0')) throw new Error('Invalid persistent terminal argument')
  }
  if (!spec.cwd.path.startsWith('/') || spec.cwd.path.includes('\0')) {
    throw new Error('Invalid persistent terminal working directory')
  }
  if (
    spec.pathPrefix &&
    (!spec.pathPrefix.path.startsWith('/') || spec.pathPrefix.path.includes('\0'))
  ) {
    throw new Error('Invalid persistent terminal command directory')
  }
  for (const key of spec.unsetEnv ?? []) {
    if (!ENV_KEY_RE.test(key))
      throw new Error(`Invalid environment variable name: ${key}`)
  }
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (!ENV_KEY_RE.test(key))
      throw new Error(`Invalid environment variable name: ${key}`)
    if (value.includes('\0')) throw new Error(`Invalid environment value for ${key}`)
  }
  return normalizeDimensions(spec.cols, spec.rows)
}

export function validateLaunchOpQuery(
  hostId: HostId,
  query: PersistentTerminalLaunchOpQuery,
): void {
  assertHostMatch(hostId, query.hostId, 'Launch operation query')
  assertSafeToken(query.ownerLineage, 'ownerLineage')
  assertSafeToken(query.launchOperationId, 'launchOperationId')
}

export function validateTarget(hostId: HostId, target: PersistentTerminalTarget): void {
  assertHostMatch(hostId, target.hostId, 'Persistent terminal target')
  assertSafeToken(target.ownerLineage, 'ownerLineage')
  assertSafeToken(target.terminalId, 'terminalId')
  assertSafeToken(target.incarnation, 'incarnation')
  assertPositiveInt(target.serverPid, 'serverPid')
  assertPositiveInt(target.serverStartTime, 'serverStartTime')
  assertSessionId(target.sessionId)
  assertPaneId(target.paneId)
}

export function tmuxSessionNameForLaunchOp(
  ownerLineage: string,
  launchOperationId: string,
): string {
  const digest = createHash('sha256')
    .update(`${ownerLineage}\0${launchOperationId}`)
    .digest('hex')
    .slice(0, 24)
  return `hvir-${digest}`
}

/**
 * Single-concatenated equality over all authoritative identity fields.
 * Avoids multi-argument `#{&&:...}` which differs between tmux 3.4/3.5a and 3.6.
 */
export function buildIncarnationCondition(target: PersistentTerminalTarget): string {
  const expected = [
    String(target.serverPid),
    String(target.serverStartTime),
    target.sessionId,
    target.paneId,
    target.ownerLineage,
    target.terminalId,
    target.incarnation,
  ].join(':')
  return `#{==:#{pid}:#{start_time}:#{session_id}:#{pane_id}:#{@hvir_owner_lineage}:#{@hvir_session_id}:#{@hvir_incarnation},${expected}}`
}

export function buildPaneShellCommand(spec: PersistentTerminalCreateSpec): string {
  const parts: string[] = [`cd -- ${quoteSshArgument(spec.cwd.path)}`]
  if (spec.unsetEnv && spec.unsetEnv.length > 0) {
    parts.push(`unset -v ${spec.unsetEnv.join(' ')}`)
  }
  const envEntries = Object.entries(spec.env ?? {}).filter(
    ([key]) => !spec.pathPrefix || key !== 'PATH',
  )
  for (const [key, value] of envEntries) {
    parts.push(`export ${key}=${quoteSshArgument(value)}`)
  }
  if (spec.pathPrefix) {
    const basePath =
      spec.env?.['PATH'] !== undefined ? quoteSshArgument(spec.env['PATH']) : '"$PATH"'
    parts.push(`PATH=${quoteSshArgument(spec.pathPrefix.path)}:${basePath}; export PATH`)
  }
  const argv = [spec.file, ...(spec.args ?? [])].map(quoteSshArgument).join(' ')
  parts.push(`exec -- ${argv}`)
  return parts.join(' && ')
}

function namespaceCheckSnippet(createIfMissing: boolean): string {
  return [
    'hvir_uid=$(id -u 2>/dev/null || true)',
    'case "$hvir_uid" in ""|*[!0-9]*) printf "HVIR_ERR:namespace-unsafe:invalid-uid\\n"; exit 0 ;; esac',
    'hvir_dir="/tmp/hvir-${hvir_uid}"',
    'hvir_sock="${hvir_dir}/tmux.sock"',
    ...(createIfMissing
      ? [
          'if [ ! -e "$hvir_dir" ] && [ ! -L "$hvir_dir" ]; then (umask 077 && mkdir "$hvir_dir") 2>/dev/null || true; fi',
        ]
      : [
          'if [ ! -e "$hvir_dir" ] && [ ! -L "$hvir_dir" ]; then printf "HVIR_NO_SERVER\\n"; exit 0; fi',
        ]),
    'if [ -L "$hvir_dir" ] || [ ! -d "$hvir_dir" ]; then printf "HVIR_ERR:namespace-unsafe:dir-not-real\\n"; exit 0; fi',
    'hvir_meta=$(stat -c "%u:%a" "$hvir_dir" 2>/dev/null || stat -f "%u:%Lp" "$hvir_dir" 2>/dev/null || true)',
    'if [ "$hvir_meta" != "${hvir_uid}:700" ]; then printf "HVIR_ERR:namespace-unsafe:dir-mode-or-owner\\n"; exit 0; fi',
    'if [ -e "$hvir_sock" ] || [ -L "$hvir_sock" ]; then',
    '  if [ -L "$hvir_sock" ] || [ ! -S "$hvir_sock" ]; then printf "HVIR_ERR:namespace-unsafe:socket-not-socket\\n"; exit 0; fi',
    '  hvir_sowner=$(stat -c "%u" "$hvir_sock" 2>/dev/null || stat -f "%u" "$hvir_sock" 2>/dev/null || true)',
    '  if [ "$hvir_sowner" != "$hvir_uid" ]; then printf "HVIR_ERR:namespace-unsafe:socket-owner\\n"; exit 0; fi',
    'fi',
  ].join('\n')
}

function runTmuxVar(endpoint: ResolvedTmuxEndpoint): string {
  return `env -u TMUX -u TMUX_PANE ${quoteSshArgument(endpoint.tmuxPath)} -f /dev/null -S ${quoteSshArgument(endpoint.socketPath)}`
}

export function buildProbeScript(): string {
  return [
    namespaceCheckSnippet(true),
    'hvir_tmux=$(command -v tmux 2>/dev/null || true)',
    'if [ -z "$hvir_tmux" ] || [ ! -x "$hvir_tmux" ]; then',
    '  for c in /opt/homebrew/bin/tmux /usr/local/bin/tmux /usr/bin/tmux; do',
    '    if [ -x "$c" ]; then hvir_tmux="$c"; break; fi',
    '  done',
    'fi',
    'if [ -z "$hvir_tmux" ] || [ ! -x "$hvir_tmux" ]; then printf "HVIR_ERR:tmux-missing\\n"; exit 0; fi',
    'hvir_ver=$("$hvir_tmux" -V 2>&1 || true)',
    'hvir_has_ti() { infocmp "$1" >/dev/null 2>&1 || tput -T "$1" colors >/dev/null 2>&1; }',
    'hvir_term=""',
    'if hvir_has_ti tmux-256color; then',
    '  hvir_term="tmux-256color"',
    'elif hvir_has_ti xterm-256color; then',
    '  hvir_term="xterm-256color"',
    'fi',
    'hvir_srv_state="none"; hvir_srv_info=""',
    'if [ -S "$hvir_sock" ]; then',
    '  hvir_srv_out=$(env -u TMUX -u TMUX_PANE "$hvir_tmux" -f /dev/null -S "$hvir_sock" display-message -p "#{version}" 2>&1)',
    '  hvir_srv_rc=$?',
    '  if [ "$hvir_srv_rc" -eq 0 ]; then hvir_srv_state="running"; hvir_srv_info="$hvir_srv_out"; else hvir_srv_state="error"; hvir_srv_info="$hvir_srv_out"; fi',
    'fi',
    'hvir_linger=""; hvir_kup=""',
    'if command -v loginctl >/dev/null 2>&1; then',
    '  hvir_linger=$(loginctl show-user "$hvir_uid" -p Linger --value 2>/dev/null || true)',
    '  hvir_kup=$(loginctl show-manager -p KillUserProcesses --value 2>/dev/null || true)',
    'fi',
    'printf "HVIR_PROBE_UID=%s\\n" "$hvir_uid"',
    'printf "HVIR_PROBE_DIR=%s\\n" "$hvir_dir"',
    'printf "HVIR_PROBE_SOCK=%s\\n" "$hvir_sock"',
    'printf "HVIR_PROBE_TMUX=%s\\n" "$hvir_tmux"',
    'printf "HVIR_PROBE_VER=%s\\n" "$hvir_ver"',
    'printf "HVIR_PROBE_TERM=%s\\n" "$hvir_term"',
    'printf "HVIR_PROBE_SRV_STATE=%s\\n" "$hvir_srv_state"',
    'printf "HVIR_PROBE_SRV_INFO=%s\\n" "$(printf "%s" "$hvir_srv_info" | tr "\\r\\n" "  ")"',
    'printf "HVIR_PROBE_LINGER=%s\\n" "$hvir_linger"',
    'printf "HVIR_PROBE_KUP=%s\\n" "$hvir_kup"',
  ].join('\n')
}

function serverConfigChain(defaultTerminal: 'tmux-256color' | 'xterm-256color'): string {
  return [
    `set-option -s default-terminal ${defaultTerminal}`,
    'set-option -sa terminal-features ,xterm-256color:RGB',
    'set-option -sa terminal-features ,xterm-256color:extkeys',
    'set-option -sa terminal-features ,xterm-256color:hyperlinks',
    'set-option -sa terminal-features ,xterm-256color:clipboard',
    'set-option -sa terminal-features ,xterm-256color:sync',
    'set-option -sa terminal-overrides ,xterm-256color:smcup@:rmcup@',
    'set-option -s set-clipboard on',
    'set-option -s extended-keys always',
    'set-option -s extended-keys-format csi-u',
    'set-option -s focus-events on',
    'set-option -s escape-time 0',
    'set-option -s exit-empty on',
    'set-option -gw allow-passthrough on',
    'set-option -g set-titles on',
    "set-option -g set-titles-string '#T'",
    'set-option -gw window-size latest',
    'set-option -g status off',
    'set-option -g mouse off',
    `set-option -g history-limit ${PERSISTENT_TERMINAL_HISTORY_LIMIT}`,
    'set-option -gw remain-on-exit on',
    'set-option -g destroy-unattached off',
    'set-option -g update-environment ""',
    'set-option -g @hvir_server_configured 1',
  ].join(' ; ')
}

const IDENTITY_LIST_FORMAT = [
  '#{pid}',
  '#{start_time}',
  '#{session_id}',
  '#{pane_id}',
  '#{pane_pid}',
  '#{@hvir_owner_lineage}',
  '#{@hvir_session_id}',
  '#{@hvir_launch_op}',
  '#{@hvir_incarnation}',
].join(TMUX_FIELD_SEP)

const TAGGED_IDENTITY_LIST_FORMAT = `#{@hvir_owner_lineage}:#{@hvir_launch_op}${TMUX_FIELD_SEP}${IDENTITY_LIST_FORMAT}`

export function buildCreateScript(
  endpoint: ResolvedTmuxEndpoint,
  spec: PersistentTerminalCreateSpec,
  dims: { readonly cols: number; readonly rows: number },
): string {
  const tmux = runTmuxVar(endpoint)
  const sessionName = tmuxSessionNameForLaunchOp(
    spec.ownerLineage,
    spec.launchOperationId,
  )
  const paneCommand = buildPaneShellCommand(spec)
  const cfgChain = serverConfigChain(endpoint.defaultTerminal)
  const opPrefix = `${spec.ownerLineage}:${spec.launchOperationId}${TMUX_FIELD_SEP}`
  return [
    namespaceCheckSnippet(true),
    `if [ ! -d ${quoteSshArgument(spec.cwd.path)} ]; then printf "HVIR_ERR:cwd-missing\\n"; exit 0; fi`,
    'hvir_find_existing() {',
    `  ${tmux} list-panes -a -F ${quoteSshArgument(TAGGED_IDENTITY_LIST_FORMAT)} 2>/dev/null | while IFS= read -r line; do`,
    `    case "$line" in ${quoteSshArgument(opPrefix)}*) printf "HVIR_EXISTING\\t%s\\n" "\${line#*${TMUX_FIELD_SEP}}" ;; esac`,
    '  done',
    '}',
    'hvir_found=$(hvir_find_existing)',
    'if [ -n "$hvir_found" ]; then printf "%s\\n" "$hvir_found"; exit 0; fi',
    `hvir_created=$(${tmux} start-server \\; if-shell -F '#{!=:#{@hvir_server_configured},1}' ${quoteSshArgument(cfgChain)} '' \\; new-session -d -s ${quoteSshArgument(sessionName)} -c / -x ${dims.cols} -y ${dims.rows} ${quoteSshArgument(paneCommand)} \\; set-option -t ${quoteSshArgument(sessionName)} @hvir_owner_lineage ${quoteSshArgument(spec.ownerLineage)} \\; set-option -t ${quoteSshArgument(sessionName)} @hvir_session_id ${quoteSshArgument(spec.terminalId)} \\; set-option -t ${quoteSshArgument(sessionName)} @hvir_launch_op ${quoteSshArgument(spec.launchOperationId)} \\; set-option -t ${quoteSshArgument(sessionName)} @hvir_incarnation ${quoteSshArgument(spec.incarnation)} \\; display-message -t ${quoteSshArgument(sessionName)} -p ${quoteSshArgument(IDENTITY_LIST_FORMAT)} 2>&1)`,
    'hvir_rc=$?',
    'if [ "$hvir_rc" -eq 0 ]; then',
    `  hvir_sid=$(printf "%s" "$hvir_created" | cut -d'${TMUX_FIELD_SEP}' -f3)`,
    '  case "$hvir_sid" in',
    `    \\$[0-9]*) ${tmux} set-hook -t "$hvir_sid" pane-died "if-shell -t $hvir_sid -F '#{!=:#{session_attached},0}' 'detach-client -s $hvir_sid'" >/dev/null 2>&1 || true ;;`,
    '  esac',
    '  printf "HVIR_CREATED\\t%s\\n" "$hvir_created"',
    '  exit 0',
    'fi',
    'hvir_found=$(hvir_find_existing)',
    'if [ -n "$hvir_found" ]; then printf "%s\\n" "$hvir_found"; exit 0; fi',
    'printf "HVIR_ERR:create-failed:%s\\n" "$(printf "%s" "$hvir_created" | tr "\\r\\n" "  ")"',
  ].join('\n')
}

const QUERY_PANE_FORMAT = [
  '#{pid}',
  '#{start_time}',
  '#{session_id}',
  '#{pane_id}',
  '#{pane_pid}',
  '#{@hvir_owner_lineage}',
  '#{@hvir_session_id}',
  '#{@hvir_launch_op}',
  '#{@hvir_incarnation}',
  '#{history_size}',
  '#{history_limit}',
  '#{alternate_on}',
  '#{pane_width}',
  '#{pane_height}',
  '#{pane_dead}',
  '#{pane_dead_status}',
  '#{pane_dead_signal}',
  '#{pane_title}',
].join(TMUX_FIELD_SEP)

export function buildQueryByLaunchOpScript(
  endpoint: ResolvedTmuxEndpoint,
  query: PersistentTerminalLaunchOpQuery,
): string {
  const tmux = runTmuxVar(endpoint)
  return [
    namespaceCheckSnippet(false),
    'if [ ! -S "$hvir_sock" ]; then printf "HVIR_NO_SERVER\\n"; exit 0; fi',
    `hvir_out=$(${tmux} list-panes -a -F ${quoteSshArgument(QUERY_PANE_FORMAT)} 2>&1)`,
    'hvir_rc=$?',
    'if [ "$hvir_rc" -ne 0 ]; then printf "HVIR_TMUX_ERR:%s\\n" "$(printf "%s" "$hvir_out" | tr "\\r\\n" "  ")"; exit 0; fi',
    'printf "%s\\n" "$hvir_out" | while IFS= read -r line; do',
    '  printf "HVIR_PANE\\t%s\\n" "$line"',
    'done',
    `printf "HVIR_QUERY_DONE:%s:%s\\n" ${quoteSshArgument(query.ownerLineage)} ${quoteSshArgument(query.launchOperationId)}`,
  ].join('\n')
}

export function buildQueryExactScript(
  endpoint: ResolvedTmuxEndpoint,
  target: PersistentTerminalTarget,
): string {
  const tmux = runTmuxVar(endpoint)
  return [
    namespaceCheckSnippet(false),
    'if [ ! -S "$hvir_sock" ]; then printf "HVIR_NO_SERVER\\n"; exit 0; fi',
    `hvir_srv=$(${tmux} display-message -p "#{pid}:#{start_time}" 2>&1)`,
    'hvir_rc=$?',
    'if [ "$hvir_rc" -ne 0 ]; then printf "HVIR_TMUX_ERR:%s\\n" "$(printf "%s" "$hvir_srv" | tr "\\r\\n" "  ")"; exit 0; fi',
    'printf "HVIR_SRV:%s\\n" "$hvir_srv"',
    `hvir_out=$(${tmux} list-panes -a -F ${quoteSshArgument(QUERY_PANE_FORMAT)} 2>&1)`,
    'hvir_rc2=$?',
    'if [ "$hvir_rc2" -ne 0 ]; then printf "HVIR_TMUX_ERR:%s\\n" "$(printf "%s" "$hvir_out" | tr "\\r\\n" "  ")"; exit 0; fi',
    'printf "%s\\n" "$hvir_out" | while IFS= read -r line; do',
    '  printf "HVIR_PANE\\t%s\\n" "$line"',
    'done',
    `printf "HVIR_EXACT_DONE:%s\\n" ${quoteSshArgument(target.sessionId)}`,
  ].join('\n')
}

export function buildAttachChannelCommand(
  endpoint: ResolvedTmuxEndpoint,
  target: PersistentTerminalTarget,
): string {
  const cond = buildIncarnationCondition(target)
  const attachBranch = `attach-session -t ${target.sessionId}`
  const mismatchBranch = `display-message -p ${ATTACH_MISMATCH_MARKER}`
  return [
    'hvir_uid=$(id -u 2>/dev/null || true)',
    'case "$hvir_uid" in ""|*[!0-9]*) printf "__HVIR_ATTACH_ERR__:namespace-unsafe\\n"; exit 1 ;; esac',
    'hvir_dir="/tmp/hvir-${hvir_uid}"',
    'hvir_sock="${hvir_dir}/tmux.sock"',
    'if [ ! -e "$hvir_dir" ] && [ ! -L "$hvir_dir" ]; then printf "__HVIR_ATTACH_ERR__:absent\\n"; exit 1; fi',
    'if [ -L "$hvir_dir" ] || [ ! -d "$hvir_dir" ]; then printf "__HVIR_ATTACH_ERR__:namespace-unsafe\\n"; exit 1; fi',
    'hvir_meta=$(stat -c "%u:%a" "$hvir_dir" 2>/dev/null || stat -f "%u:%Lp" "$hvir_dir" 2>/dev/null || true)',
    'if [ "$hvir_meta" != "${hvir_uid}:700" ]; then printf "__HVIR_ATTACH_ERR__:namespace-unsafe\\n"; exit 1; fi',
    'if [ ! -e "$hvir_sock" ] && [ ! -L "$hvir_sock" ]; then printf "__HVIR_ATTACH_ERR__:absent\\n"; exit 1; fi',
    'if [ -L "$hvir_sock" ] || [ ! -S "$hvir_sock" ]; then printf "__HVIR_ATTACH_ERR__:namespace-unsafe\\n"; exit 1; fi',
    'hvir_sowner=$(stat -c "%u" "$hvir_sock" 2>/dev/null || stat -f "%u" "$hvir_sock" 2>/dev/null || true)',
    'if [ "$hvir_sowner" != "$hvir_uid" ]; then printf "__HVIR_ATTACH_ERR__:namespace-unsafe\\n"; exit 1; fi',
    'hvir_tty=$(tty 2>/dev/null || true)',
    `printf "${ATTACH_START_PREFIX}%s:%s\\n" "$$" "$hvir_tty"`,
    `exec env -u TMUX -u TMUX_PANE ${quoteSshArgument(endpoint.tmuxPath)} -f /dev/null -S "$hvir_sock" if-shell -t ${quoteSshArgument(target.paneId)} -F ${quoteSshArgument(cond)} ${quoteSshArgument(attachBranch)} ${quoteSshArgument(mismatchBranch)}`,
  ].join('\n')
}

export function buildAtomicCaptureAndRefreshScript(
  endpoint: ResolvedTmuxEndpoint,
  target: PersistentTerminalTarget,
  clientPid: number,
  clientTty: string,
): string {
  assertPositiveInt(clientPid, 'clientPid')
  assertSafeClientTty(clientTty)
  const tmux = runTmuxVar(endpoint)
  const cond = buildIncarnationCondition(target)
  const metaFmt = [
    'HVIR_META',
    '#{history_size}',
    '#{history_limit}',
    '#{alternate_on}',
    '#{pane_width}',
    '#{pane_height}',
    '#{pane_dead}',
    '#{pane_dead_status}',
    '#{pane_dead_signal}',
    '#{pane_title}',
  ].join(TMUX_FIELD_SEP)
  const captureChain = [
    `display-message -t ${target.paneId} -p "${metaFmt}"`,
    `display-message -p "${CAPTURE_BEGIN_MARKER}"`,
    `if-shell -t ${target.paneId} -F "#{!=:#{history_size},0}" "capture-pane -t ${target.paneId} -p -e -J -S -${PERSISTENT_TERMINAL_CAPTURE_MAX_LINES} -E -1"`,
    `refresh-client -t ${clientTty}`,
    `display-message -p "${REFRESH_DONE_MARKER}"`,
  ].join(' ; ')
  const mismatchBranch = `display-message -p ${CAPTURE_MISMATCH_MARKER}`
  return [
    namespaceCheckSnippet(false),
    'if [ ! -S "$hvir_sock" ]; then printf "HVIR_NO_SERVER\\n"; exit 0; fi',
    'hvir_ready=0; hvir_i=0',
    'while [ "$hvir_i" -lt 100 ]; do',
    `  if ${tmux} list-clients -F '#{client_pid}:#{client_tty}:#{session_id}' 2>/dev/null | grep -Fqx ${quoteSshArgument(`${clientPid}:${clientTty}:${target.sessionId}`)}; then`,
    '    hvir_ready=1; break',
    '  fi',
    '  hvir_i=$((hvir_i + 1))',
    '  sleep 0.03',
    'done',
    'if [ "$hvir_ready" -ne 1 ]; then printf "HVIR_CLIENT_NOT_REGISTERED\\n"; exit 0; fi',
    `${tmux} if-shell -t ${quoteSshArgument(target.paneId)} -F ${quoteSshArgument(cond)} ${quoteSshArgument(captureChain)} ${quoteSshArgument(mismatchBranch)}`,
  ].join('\n')
}

export function buildTerminateExactScript(
  endpoint: ResolvedTmuxEndpoint,
  target: PersistentTerminalTarget,
): string {
  const tmux = runTmuxVar(endpoint)
  const cond = buildIncarnationCondition(target)
  const killBranch = `kill-session -t ${target.sessionId} ; display-message -p HVIR_TERMINATED`
  const notMatchedBranch = 'display-message -p HVIR_NOT_MATCHED'
  return [
    namespaceCheckSnippet(false),
    'if [ ! -S "$hvir_sock" ]; then printf "HVIR_ABSENT\\n"; exit 0; fi',
    `hvir_out=$(${tmux} if-shell -t ${quoteSshArgument(target.paneId)} -F ${quoteSshArgument(cond)} ${quoteSshArgument(killBranch)} ${quoteSshArgument(notMatchedBranch)} 2>&1)`,
    'hvir_rc=$?',
    'if [ "$hvir_rc" -eq 0 ]; then',
    '  case "$hvir_out" in *HVIR_TERMINATED*) printf "HVIR_TERMINATED\\n"; exit 0 ;; esac',
    'else',
    '  case "$hvir_out" in',
    '    *"no server running"*|*"No such file or directory"*|*"Connection refused"*|*"failed to connect to server"*)',
    '      printf "HVIR_ABSENT\\n"; exit 0 ;;',
    `    *"can't find session"*|*"can't find pane"*|*"can't find window"*|*"session not found"*)`,
    '      ;;',
    '    *)',
    '      printf "HVIR_TMUX_ERR:%s\\n" "$(printf "%s" "$hvir_out" | tr "\\r\\n" "  ")"; exit 0 ;;',
    '  esac',
    'fi',
    `hvir_srv=$(${tmux} display-message -p "#{pid}:#{start_time}" 2>&1)`,
    'hvir_srv_rc=$?',
    'if [ "$hvir_srv_rc" -ne 0 ]; then printf "HVIR_TMUX_ERR:%s\\n" "$(printf "%s" "$hvir_srv" | tr "\\r\\n" "  ")"; exit 0; fi',
    `if [ "$hvir_srv" != ${quoteSshArgument(`${target.serverPid}:${target.serverStartTime}`)} ]; then printf "HVIR_MISMATCH\\n"; exit 0; fi`,
    `if ${tmux} has-session -t ${quoteSshArgument(target.sessionId)} 2>/dev/null; then printf "HVIR_MISMATCH\\n"; else printf "HVIR_ABSENT\\n"; fi`,
  ].join('\n')
}
