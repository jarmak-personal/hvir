import { hostPath, type HostId, type HostPath } from '../../shared'
import type { ProjectHost } from '../project-host/project-host'

const MAX_COMMAND_OUTPUT = 4 * 1024
const MAX_RECONCILE_OUTPUT = 64 * 1024
const MAX_LEASE_METADATA_BYTES = 2 * 1024
const MAX_LEASE_BASE64_CHARS = 3_072
const CONTROL_TIMEOUT_MS = 8_000
const RECONCILE_LINE_PREFIX = 'HVIR_IMG\t'
const LEASE_FILENAME = 'lease.json'

export interface RemoteImagePasteLeaseMetadata {
  readonly hostId: HostId
  readonly terminalId: string
  readonly remoteIncarnation: string
  readonly workspaceRoot: HostPath
}

export interface RemoteImagePasteStageOptions {
  readonly persistent?: boolean
  readonly lease?: RemoteImagePasteLeaseMetadata
}

export interface RemoteImagePasteReconcileEntry {
  readonly path: HostPath
  readonly byteLength: number
  readonly mtimeMs: number
  readonly lease?: RemoteImagePasteLeaseMetadata
}

export interface RemoteImagePasteReconcileSummary {
  readonly entries: readonly RemoteImagePasteReconcileEntry[]
}

export interface RemoteImagePasteStoragePort {
  reconcile?(
    host: ProjectHost,
    signal: AbortSignal,
    options?: RemoteImagePasteStageOptions,
  ): Promise<RemoteImagePasteReconcileSummary>
  stage(
    host: ProjectHost,
    bytes: Uint8Array,
    signal: AbortSignal,
    options?: RemoteImagePasteStageOptions,
  ): Promise<HostPath>
  remove(host: ProjectHost, path: HostPath): Promise<void>
}

/** Private, collision-safe remote materialization behind ProjectHost. */
export class RemoteImagePasteStorage implements RemoteImagePasteStoragePort {
  private readonly reconciledHosts = new Set<string>()

  async reconcile(
    host: ProjectHost,
    signal: AbortSignal,
    options?: RemoteImagePasteStageOptions,
  ): Promise<RemoteImagePasteReconcileSummary> {
    const persistent = options?.persistent === true
    const key = reconcileHostKey(host.hostId, persistent)
    const script = persistent ? PERSISTENT_RECONCILE_SCRIPT : RECONCILE_SCRIPT
    const result = await boundedExec(host, script, [], signal, MAX_RECONCILE_OUTPUT)
    if (result.code !== 0) throw new Error('Remote image cleanup unavailable')
    this.reconciledHosts.add(key)
    return { entries: parseReconcileEntries(host.hostId, result.stdout) }
  }

  async stage(
    host: ProjectHost,
    bytes: Uint8Array,
    signal: AbortSignal,
    options?: RemoteImagePasteStageOptions,
  ): Promise<HostPath> {
    const persistent = options?.persistent === true
    const leaseBytes =
      persistent && options?.lease
        ? encodeLeaseMetadata(host.hostId, options.lease)
        : undefined
    const key = reconcileHostKey(host.hostId, persistent)
    if (!this.reconciledHosts.has(key)) {
      await this.reconcile(host, signal, options)
    }
    const createScript = persistent ? PERSISTENT_CREATE_SCRIPT : CREATE_SCRIPT
    const createArgs = leaseBytes ? ['lease'] : []
    const created = await boundedExec(host, createScript, createArgs, signal)
    if (created.code !== 0) throw new Error('Remote image staging unavailable')
    const rawPath = created.stdout.trim()
    if (!safeStagedPath(rawPath)) throw new Error('Remote image staging returned no path')
    const path = hostPath(host.hostId, rawPath)
    try {
      await host.writeFile(path, bytes, { signal })
      signal.throwIfAborted()
      const stat = await host.stat(path)
      signal.throwIfAborted()
      if (
        stat.type !== 'file' ||
        stat.size !== bytes.byteLength ||
        (stat.mode & 0o777) !== 0o600
      ) {
        throw new Error('Remote image staging verification failed')
      }
      if (leaseBytes) {
        const leasePath = leasePathFor(path)
        await host.writeFile(leasePath, leaseBytes, { signal })
        signal.throwIfAborted()
        const leaseStat = await host.stat(leasePath)
        signal.throwIfAborted()
        if (
          leaseStat.type !== 'file' ||
          leaseStat.size !== leaseBytes.byteLength ||
          (leaseStat.mode & 0o777) !== 0o600
        ) {
          throw new Error('Remote image staging verification failed')
        }
      }
      return path
    } catch (error) {
      await this.remove(host, path).catch(() => undefined)
      throw error
    }
  }

  async remove(host: ProjectHost, path: HostPath): Promise<void> {
    if (path.hostId !== host.hostId || !safeStagedPath(path.path)) return
    await host.removeFile(path, { ignoreMissing: true })
    await host.removeFile(leasePathFor(path), { ignoreMissing: true })
    const result = await boundedExec(host, CLEANUP_SCRIPT, [path.path])
    if (result.code !== 0) throw new Error('Remote image cleanup failed')
  }
}

export function parseReconcileEntries(
  hostId: ProjectHost['hostId'],
  stdout: string,
): RemoteImagePasteReconcileEntry[] {
  const entries: RemoteImagePasteReconcileEntry[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.startsWith(RECONCILE_LINE_PREFIX)) continue
    const parts = rawLine.slice(RECONCILE_LINE_PREFIX.length).split('\t')
    if (parts.length !== 3 && parts.length !== 4) continue
    const [sizeRaw, mtimeRaw, rawPath, leaseRaw] = parts
    if (!sizeRaw || !mtimeRaw || !rawPath || !safeStagedPath(rawPath)) continue
    if (!/^\d+$/.test(sizeRaw) || !/^\d+$/.test(mtimeRaw)) continue
    const byteLength = Number(sizeRaw)
    const mtimeSec = Number(mtimeRaw)
    if (
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      !Number.isSafeInteger(mtimeSec) ||
      mtimeSec <= 0
    ) {
      continue
    }
    if (seen.has(rawPath)) continue
    seen.add(rawPath)
    const lease = leaseRaw ? parseLeaseMetadata(hostId, leaseRaw) : undefined
    entries.push({
      path: hostPath(hostId, rawPath),
      byteLength,
      mtimeMs: mtimeSec * 1000,
      ...(lease ? { lease } : {}),
    })
  }
  return entries
}

export function leasePathFor(imagePath: HostPath): HostPath {
  return hostPath(
    imagePath.hostId,
    `${imagePath.path.slice(0, -'/image.png'.length)}/${LEASE_FILENAME}`,
  )
}

function encodeLeaseMetadata(
  expectedHostId: HostId,
  lease: RemoteImagePasteLeaseMetadata,
): Uint8Array {
  if (
    lease.hostId !== expectedHostId ||
    lease.workspaceRoot.hostId !== expectedHostId ||
    !isSafeTerminalId(lease.terminalId) ||
    !isSafeRemoteIncarnation(lease.remoteIncarnation) ||
    !isSafeWorkspacePath(lease.workspaceRoot.path)
  ) {
    throw new Error('Invalid remote image lease metadata')
  }
  const encoded = Buffer.from(
    JSON.stringify({
      hostId: lease.hostId,
      terminalId: lease.terminalId,
      remoteIncarnation: lease.remoteIncarnation,
      workspaceRoot: {
        hostId: lease.workspaceRoot.hostId,
        path: lease.workspaceRoot.path,
      },
    }),
    'utf8',
  )
  if (encoded.byteLength === 0 || encoded.byteLength > MAX_LEASE_METADATA_BYTES) {
    throw new Error('Remote image lease metadata exceeds size limit')
  }
  return encoded
}

function parseLeaseMetadata(
  expectedHostId: HostId,
  base64: string,
): RemoteImagePasteLeaseMetadata | undefined {
  if (
    base64.length === 0 ||
    base64.length > MAX_LEASE_BASE64_CHARS ||
    !/^[A-Za-z0-9+/=]+$/.test(base64)
  ) {
    return undefined
  }
  let decoded: Buffer
  try {
    decoded = Buffer.from(base64, 'base64')
  } catch {
    return undefined
  }
  if (decoded.byteLength === 0 || decoded.byteLength > MAX_LEASE_METADATA_BYTES) {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(decoded.toString('utf8'))
  } catch {
    return undefined
  }
  if (!isPlainObject(parsed)) return undefined
  const { hostId, terminalId, remoteIncarnation, workspaceRoot } = parsed
  if (
    hostId !== expectedHostId ||
    !isSafeTerminalId(terminalId) ||
    !isSafeRemoteIncarnation(remoteIncarnation) ||
    !isPlainObject(workspaceRoot) ||
    workspaceRoot['hostId'] !== expectedHostId ||
    !isSafeWorkspacePath(workspaceRoot['path'])
  ) {
    return undefined
  }
  return {
    hostId: expectedHostId,
    terminalId,
    remoteIncarnation,
    workspaceRoot: hostPath(expectedHostId, workspaceRoot['path']),
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeTerminalId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(value)
}

function isSafeRemoteIncarnation(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !hasControl(value)
  )
}

function isSafeWorkspacePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    value.length <= 1_024 &&
    !hasControl(value)
  )
}

function reconcileHostKey(hostId: string, persistent: boolean): string {
  return `${hostId}:${persistent ? 'persistent' : 'default'}`
}

function safeStagedPath(path: string): boolean {
  return (
    path.startsWith('/') &&
    !hasControl(path) &&
    /^[A-Za-z0-9_./-]+$/.test(path) &&
    /\/image-paste\/paste\.[A-Za-z0-9]+\/image\.png$/.test(path)
  )
}

function hasControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0)
    return code <= 31 || code === 127
  })
}

async function boundedExec(
  host: ProjectHost,
  script: string,
  args: readonly string[],
  parentSignal?: AbortSignal,
  maxBuffer = MAX_COMMAND_OUTPUT,
): Promise<Awaited<ReturnType<ProjectHost['exec']>>> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (parentSignal?.aborted) abort()
  else parentSignal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(), CONTROL_TIMEOUT_MS)
  try {
    return await host.exec('sh', ['-c', script, 'hvir-image-paste', ...args], {
      signal: controller.signal,
      maxBuffer,
    })
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', abort)
  }
}

const SAFE_PARENT_SNIPPET = `
uid=$(id -u)
safe_parent() {
  candidate=$1
  case "$candidate" in /*) ;; *) return 1 ;; esac
  case "$candidate" in *[!/]*) ;; *) return 1 ;; esac
  case "$candidate" in *[!A-Za-z0-9_./-]*) return 1 ;; esac
  [ -d "$candidate" ] && [ -w "$candidate" ] && [ -x "$candidate" ] || return 1
  return 0
}
normalize_parent() {
  value=$1
  while [ "$value" != "/" ] && [ "\${value%/}" != "$value" ]; do
    value=\${value%/}
  done
  printf '%s' "$value"
}
`

const ROOT_SCRIPT = `${SAFE_PARENT_SNIPPET}
runtime=\${XDG_RUNTIME_DIR-}
if safe_parent "$runtime"; then
  parent=$(normalize_parent "$runtime")
  base=$parent/hvir
else
  parent=\${TMPDIR:-/tmp}
  safe_parent "$parent" || parent=/tmp
  parent=$(normalize_parent "$parent")
  base=$parent/hvir-$uid
fi
root=$base/image-paste
`

/**
 * ADR-098: persistent SSH staged images avoid $XDG_RUNTIME_DIR so files
 * survive Linux Linger=no teardown when the last SSH connection closes.
 */
const PERSISTENT_ROOT_SCRIPT = `${SAFE_PARENT_SNIPPET}
parent=\${TMPDIR:-/tmp}
safe_parent "$parent" || parent=/tmp
parent=$(normalize_parent "$parent")
base=$parent/hvir-$uid
root=$base/image-paste
`

function buildCreateScript(rootScript: string): string {
  return `set -eu
umask 077
${rootScript}
[ -d "$parent" ] || exit 70
private_dir() {
  dir=$1
  if [ -e "$dir" ]; then
    [ -d "$dir" ] && [ ! -L "$dir" ] || exit 71
  else
    mkdir "$dir"
  fi
  owner=$(stat -c %u "$dir" 2>/dev/null || stat -f %u "$dir")
  [ "$owner" = "$uid" ] || exit 72
  chmod 700 "$dir"
}
private_dir "$base"
private_dir "$root"
leaf=$(mktemp -d "$root/paste.XXXXXXXX")
chmod 700 "$leaf"
image=$leaf/image.png
: > "$image"
chmod 600 "$image"
if [ "\${1-}" = "lease" ]; then
  lease=$leaf/${LEASE_FILENAME}
  : > "$lease"
  chmod 600 "$lease"
fi
printf '%s\\n' "$image"
`
}

function buildReconcileScript(rootScript: string, readLease: boolean): string {
  const emitEntry = readLease
    ? `        lease_b64=""
        lease="$leaf/${LEASE_FILENAME}"
        if [ -f "$lease" ] && [ ! -L "$lease" ]; then
          lowner=$(stat -c %u "$lease" 2>/dev/null || stat -f %u "$lease" 2>/dev/null || true)
          lmode=$(stat -c %a "$lease" 2>/dev/null || stat -f %Lp "$lease" 2>/dev/null || true)
          lsize=$(stat -c %s "$lease" 2>/dev/null || stat -f %z "$lease" 2>/dev/null || true)
          case "$lsize" in
            ''|*[!0-9]*) lsize=9999 ;;
          esac
          case "$lmode" in
            600|0600) lmode_ok=1 ;;
            *) lmode_ok=0 ;;
          esac
          if [ "$lowner" = "$uid" ] && [ "$lmode_ok" = "1" ] && [ "$lsize" -gt 0 ] && [ "$lsize" -le ${MAX_LEASE_METADATA_BYTES} ]; then
            lease_b64=$(base64 < "$lease" 2>/dev/null | tr -d '\\r\\n' || true)
          fi
        fi
        printf 'HVIR_IMG\\t%s\\t%s\\t%s\\t%s\\n' "$size" "$mtime" "$img" "$lease_b64"`
    : `        printf 'HVIR_IMG\\t%s\\t%s\\t%s\\n' "$size" "$mtime" "$img"`
  return `set -eu
${rootScript}
[ -e "$root" ] || exit 0
for dir in "$base" "$root"; do
  [ -d "$dir" ] && [ ! -L "$dir" ] || exit 71
  owner=$(stat -c %u "$dir" 2>/dev/null || stat -f %u "$dir")
  [ "$owner" = "$uid" ] || exit 72
done
now=$(date +%s)
count=0
remove_owned_lease() {
  lease="$1/${LEASE_FILENAME}"
  if [ -f "$lease" ] && [ ! -L "$lease" ]; then
    lowner=$(stat -c %u "$lease" 2>/dev/null || stat -f %u "$lease" 2>/dev/null || true)
    if [ "$lowner" = "$uid" ]; then
      rm -f "$lease"
    fi
  fi
}
for leaf in "$root"/paste.*; do
  [ -e "$leaf" ] || continue
  [ -d "$leaf" ] && [ ! -L "$leaf" ] || continue
  name=\${leaf##*/}
  case "$name" in
    paste.|paste.*[!A-Za-z0-9]*) continue ;;
  esac
  owner=$(stat -c %u "$leaf" 2>/dev/null || stat -f %u "$leaf" 2>/dev/null || true)
  [ "$owner" = "$uid" ] || continue
  img="$leaf/image.png"
  if [ -f "$img" ] && [ ! -L "$img" ]; then
    iowner=$(stat -c %u "$img" 2>/dev/null || stat -f %u "$img" 2>/dev/null || true)
    [ "$iowner" = "$uid" ] || continue
    meta=$(stat -c '%s %Y' "$img" 2>/dev/null || stat -f '%z %m' "$img" 2>/dev/null || true)
    size=\${meta%% *}
    mtime=\${meta#* }
    case "$size:$mtime" in
      ''|*[!0-9:]*) continue ;;
    esac
    age=$((now - mtime))
    if [ "$age" -ge 86400 ]; then
      rm -f "$img"
      remove_owned_lease "$leaf"
      rmdir "$leaf" 2>/dev/null || true
    else
      count=$((count + 1))
      if [ "$count" -le 64 ]; then
${emitEntry}
      fi
    fi
  else
    lmeta=$(stat -c %Y "$leaf" 2>/dev/null || stat -f %m "$leaf" 2>/dev/null || true)
    case "$lmeta" in
      ''|*[!0-9]*) ;;
      *)
        if [ $((now - lmeta)) -ge 86400 ]; then
          remove_owned_lease "$leaf"
          rmdir "$leaf" 2>/dev/null || true
        fi
        ;;
    esac
  fi
done
`
}

const CREATE_SCRIPT = buildCreateScript(ROOT_SCRIPT)
const PERSISTENT_CREATE_SCRIPT = buildCreateScript(PERSISTENT_ROOT_SCRIPT)
const RECONCILE_SCRIPT = buildReconcileScript(ROOT_SCRIPT, false)
const PERSISTENT_RECONCILE_SCRIPT = buildReconcileScript(PERSISTENT_ROOT_SCRIPT, true)

const CLEANUP_SCRIPT = `set -eu
file=$1
case "$file" in
  /*/image-paste/paste.*/image.png) ;;
  *) exit 64 ;;
esac
dir=\${file%/image.png}
rmdir "$dir" 2>/dev/null || true
`
