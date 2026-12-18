import { hostPath, type HostPath } from '../../shared'
import type { ProjectHost } from '../project-host/project-host'

const MAX_COMMAND_OUTPUT = 4 * 1024
const MAX_RECONCILE_OUTPUT = 16 * 1024
const CONTROL_TIMEOUT_MS = 8_000
const RECONCILE_LINE_PREFIX = 'HVIR_IMG\t'

export interface RemoteImagePasteStageOptions {
  readonly persistent?: boolean
}

export interface RemoteImagePasteReconcileEntry {
  readonly path: HostPath
  readonly byteLength: number
  readonly mtimeMs: number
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
    const key = reconcileHostKey(host.hostId, persistent)
    if (!this.reconciledHosts.has(key)) {
      await this.reconcile(host, signal, options)
    }
    const createScript = persistent ? PERSISTENT_CREATE_SCRIPT : CREATE_SCRIPT
    const created = await boundedExec(host, createScript, [], signal)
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
      return path
    } catch (error) {
      await this.remove(host, path).catch(() => undefined)
      throw error
    }
  }

  async remove(host: ProjectHost, path: HostPath): Promise<void> {
    if (path.hostId !== host.hostId || !safeStagedPath(path.path)) return
    await host.removeFile(path, { ignoreMissing: true })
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
    if (parts.length !== 3) continue
    const [sizeRaw, mtimeRaw, rawPath] = parts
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
    entries.push({
      path: hostPath(hostId, rawPath),
      byteLength,
      mtimeMs: mtimeSec * 1000,
    })
  }
  return entries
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
  case "$candidate" in *[!A-Za-z0-9_./-]*) return 1 ;; esac
  return 0
}
`

const ROOT_SCRIPT = `${SAFE_PARENT_SNIPPET}
runtime=\${XDG_RUNTIME_DIR-}
if safe_parent "$runtime"; then
  parent=$runtime
  base=$parent/hvir
else
  parent=\${TMPDIR:-/tmp}
  safe_parent "$parent" || parent=/tmp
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
printf '%s\\n' "$image"
`
}

function buildReconcileScript(rootScript: string): string {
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
      rmdir "$leaf" 2>/dev/null || true
    else
      count=$((count + 1))
      if [ "$count" -le 64 ]; then
        printf 'HVIR_IMG\\t%s\\t%s\\t%s\\n' "$size" "$mtime" "$img"
      fi
    fi
  else
    lmeta=$(stat -c %Y "$leaf" 2>/dev/null || stat -f %m "$leaf" 2>/dev/null || true)
    case "$lmeta" in
      ''|*[!0-9]*) ;;
      *)
        if [ $((now - lmeta)) -ge 86400 ]; then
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
const RECONCILE_SCRIPT = buildReconcileScript(ROOT_SCRIPT)
const PERSISTENT_RECONCILE_SCRIPT = buildReconcileScript(PERSISTENT_ROOT_SCRIPT)

const CLEANUP_SCRIPT = `set -eu
file=$1
case "$file" in
  /*/image-paste/paste.*/image.png) ;;
  *) exit 64 ;;
esac
dir=\${file%/image.png}
rmdir "$dir" 2>/dev/null || true
`
