import { createHash, randomUUID } from 'node:crypto'
import { AGENT_CONTRACT } from '../../shared/agent/contract'
import { hostPath, joinHostPath, type HostPath } from '../../shared/host-path'
import type { ProjectHost } from '../project-host/project-host'
import { control, REMOVE_EXACT_FILE, STAT } from './remote-client-cache-control'

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/
const SAFE_OWNER_LINEAGE = /^[A-Za-z0-9._:-]{1,128}$/
const MAX_BIN_ENTRIES = 64
const MAX_DISCOVERY_ENTRIES = 256

export interface RemoteSessionLeaseIdentity {
  readonly ownerLineage: string
  readonly terminalId: string
  readonly remoteIncarnation: string
}

export interface PersistentLineagePaths {
  readonly base: HostPath
  readonly lineageShort: string
  readonly lineageDir: HostPath
  readonly binDir: HostPath
  readonly clientSymlink: HostPath
  readonly discoveryDir: HostPath
  discoveryFile(sessionId: string): HostPath
}

export interface DiscoveryPointerRecord {
  readonly ownerLineage: string
  readonly sessionId: string
  readonly generation: string
  readonly endpoint: string
}

export interface PublishedDiscoveryPointer {
  readonly file: HostPath
  readonly receipt: string
  readonly generation: string
  readonly remoteIncarnation: string
}

export function assertSafeSessionId(sessionId: string): void {
  if (!SAFE_SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new Error('SSH agent session identifier is invalid for discovery storage')
  }
}

export function assertSafeOwnerLineage(ownerLineage: string): void {
  if (!SAFE_OWNER_LINEAGE.test(ownerLineage)) {
    throw new Error('SSH agent owner lineage is invalid')
  }
}

export function lineageShort(ownerLineage: string): string {
  assertSafeOwnerLineage(ownerLineage)
  return createHash('sha256').update(ownerLineage).digest('hex').slice(0, 16)
}

export function sessionLeaseFileName(session: RemoteSessionLeaseIdentity): string {
  assertSafeOwnerLineage(session.ownerLineage)
  assertSafeSessionId(session.terminalId)
  if (
    !session.remoteIncarnation ||
    session.remoteIncarnation.length > 128 ||
    session.remoteIncarnation.includes('\0')
  ) {
    throw new Error('SSH agent remote incarnation is invalid')
  }
  const digest = createHash('sha256')
    .update(
      `${session.ownerLineage}\0${session.terminalId}\0${session.remoteIncarnation}`,
    )
    .digest('hex')
    .slice(0, 32)
  return `slease.${digest}`
}

export function validateSessionLeaseContent(
  content: string,
  expectedFileName: string,
): RemoteSessionLeaseIdentity {
  const parsed = JSON.parse(content) as Partial<RemoteSessionLeaseIdentity>
  if (
    typeof parsed.ownerLineage !== 'string' ||
    typeof parsed.terminalId !== 'string' ||
    typeof parsed.remoteIncarnation !== 'string'
  ) {
    throw new Error('hvir-agent session lease is malformed; preserved')
  }
  const identity: RemoteSessionLeaseIdentity = {
    ownerLineage: parsed.ownerLineage,
    terminalId: parsed.terminalId,
    remoteIncarnation: parsed.remoteIncarnation,
  }
  if (sessionLeaseFileName(identity) !== expectedFileName) {
    throw new Error('hvir-agent session lease identity mismatch; preserved')
  }
  return identity
}

export function buildLineagePaths(
  base: HostPath,
  ownerLineage: string,
): PersistentLineagePaths {
  const short = lineageShort(ownerLineage)
  const lineageDir = joinHostPath(base, 'a', short)
  const binDir = joinHostPath(lineageDir, 'bin')
  const discoveryDir = joinHostPath(lineageDir, 'd')
  return {
    base,
    lineageShort: short,
    lineageDir,
    binDir,
    clientSymlink: joinHostPath(binDir, 'hvir-agent'),
    discoveryDir,
    discoveryFile: (sessionId: string) => {
      assertSafeSessionId(sessionId)
      return joinHostPath(discoveryDir, sessionId)
    },
  }
}

const RESOLVE_PERSISTENT_BASE = `
uid=$(id -u)
case "$uid" in ""|*[!0-9]*) exit 70 ;; esac
printf '/tmp/hvir-%s\\n' "$uid"
`

const ENSURE_LINEAGE_DIRS = `${STAT}
ensure() { if [ ! -e "$1" ] && [ ! -L "$1" ]; then mkdir "$1" 2>/dev/null || true; fi; private "$1"; }
if [ -n "$2" ]; then
  base="$2"
else
  base="/tmp/hvir-$(id -u)"
fi
ensure "$base"
ensure "$base/a"
ensure "$base/a/$1"
ensure "$base/a/$1/bin"
ensure "$base/a/$1/d"
printf '%s\\n' "$base"
`

const PUBLISH_CLIENT_SYMLINK = `${STAT}
private "$1" && private "$2"
[ -f "$3" ] && [ ! -L "$3" ] && [ "$(owner "$3")" = "$(id -u)" ] && [ "$(mode "$3")" = 755 ] && [ "$(key "$3")" = "$4" ] || exit 71
count=0
for entry in "$2"/* "$2"/.[!.]* "$2"/..?*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  name=\${entry##*/}
  case "$name" in
    hvir-agent) [ -L "$entry" ] || exit 71 ;;
    .hvir-agent.*.tmp) [ -L "$entry" ] || exit 71 ;;
    *) exit 71 ;;
  esac
  count=$((count + 1))
done
[ "$count" -lt ${MAX_BIN_ENTRIES} ] || exit 71
dest="$2/hvir-agent"
if [ -e "$dest" ] || [ -L "$dest" ]; then [ -L "$dest" ] || exit 71; fi
tmp="$2/.hvir-agent.$5.tmp"
[ ! -e "$tmp" ] && [ ! -L "$tmp" ] || exit 71
ln -s "$3" "$tmp"
mv -f "$tmp" "$dest"
[ -L "$dest" ] || exit 71
`

const PUBLISH_DISCOVERY_POINTER = `${STAT}
private "$1" && private "$2"
count=0
for entry in "$2"/* "$2"/.[!.]* "$2"/..?*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  count=$((count + 1))
done
[ "$count" -lt ${MAX_DISCOVERY_ENTRIES} ] || exit 71
dest="$2/$3"
if [ -e "$dest" ] || [ -L "$dest" ]; then
  [ -f "$dest" ] && [ ! -L "$dest" ] && [ "$(owner "$dest")" = "$(id -u)" ] && [ "$(mode "$dest")" = 600 ] || exit 71
fi
tmp="$2/.tmp.$4"
[ ! -e "$tmp" ] && [ ! -L "$tmp" ] || exit 71
(set -C; printf '%s\\n' "$5" > "$tmp")
[ -f "$tmp" ] && [ ! -L "$tmp" ] && [ "$(owner "$tmp")" = "$(id -u)" ] && [ "$(mode "$tmp")" = 600 ] || exit 71
mv -f "$tmp" "$dest"
[ -f "$dest" ] && [ ! -L "$dest" ] && [ "$(owner "$dest")" = "$(id -u)" ] && [ "$(mode "$dest")" = 600 ] || exit 71
key "$dest"
`

export async function resolvePersistentBase(
  host: ProjectHost,
  signal: AbortSignal,
  explicitBase?: HostPath,
): Promise<HostPath> {
  if (explicitBase) return explicitBase
  const resolvedBase = await control(host, RESOLVE_PERSISTENT_BASE, [], signal)
  if (!resolvedBase || !/^\/[A-Za-z0-9_./-]+$/.test(resolvedBase)) {
    throw new Error('hvir-agent persistent namespace base is unsafe')
  }
  return hostPath(host.hostId, resolvedBase)
}

export async function ensurePersistentLineageDirs(
  host: ProjectHost,
  ownerLineage: string,
  signal: AbortSignal,
  explicitBase?: HostPath,
): Promise<PersistentLineagePaths> {
  const short = lineageShort(ownerLineage)
  const resolvedBase = await control(
    host,
    ENSURE_LINEAGE_DIRS,
    [short, explicitBase?.path ?? ''],
    signal,
  )
  if (!resolvedBase || !/^\/[A-Za-z0-9_./-]+$/.test(resolvedBase)) {
    throw new Error('hvir-agent persistent namespace directory is unsafe')
  }
  return buildLineagePaths(hostPath(host.hostId, resolvedBase), ownerLineage)
}

export async function publishClientSymlink(
  host: ProjectHost,
  paths: PersistentLineagePaths,
  targetClient: HostPath,
  targetClientIdentity: string,
  signal: AbortSignal,
): Promise<void> {
  await control(
    host,
    PUBLISH_CLIENT_SYMLINK,
    [
      paths.lineageDir.path,
      paths.binDir.path,
      targetClient.path,
      targetClientIdentity,
      randomUUID(),
    ],
    signal,
  )
}

export async function publishDiscoveryPointer(
  host: ProjectHost,
  paths: PersistentLineagePaths,
  record: DiscoveryPointerRecord,
  remoteIncarnation: string,
  signal: AbortSignal,
): Promise<PublishedDiscoveryPointer> {
  assertSafeOwnerLineage(record.ownerLineage)
  assertSafeSessionId(record.sessionId)
  if (
    !record.endpoint.startsWith('/') ||
    Buffer.byteLength(record.endpoint) >= 104 ||
    record.endpoint.includes('\0')
  ) {
    throw new Error('SSH agent discovery endpoint is invalid')
  }
  const payload = JSON.stringify({
    contract: AGENT_CONTRACT,
    ownerLineage: record.ownerLineage,
    sessionId: record.sessionId,
    generation: record.generation,
    endpoint: record.endpoint,
  })
  if (Buffer.byteLength(payload) > 4000) {
    throw new Error('SSH agent discovery record exceeds its bound')
  }
  const receipt = await control(
    host,
    PUBLISH_DISCOVERY_POINTER,
    [
      paths.lineageDir.path,
      paths.discoveryDir.path,
      record.sessionId,
      randomUUID(),
      payload,
    ],
    signal,
  )
  return {
    file: paths.discoveryFile(record.sessionId),
    receipt,
    generation: record.generation,
    remoteIncarnation,
  }
}

export async function invalidateDiscoveryPointer(
  host: ProjectHost,
  pointer: PublishedDiscoveryPointer,
  signal?: AbortSignal,
): Promise<void> {
  await control(host, REMOVE_EXACT_FILE, [pointer.file.path, pointer.receipt], signal)
}
