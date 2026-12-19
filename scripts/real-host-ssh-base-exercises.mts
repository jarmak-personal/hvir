import { randomUUID } from 'node:crypto'
import type { Duplex } from 'node:stream'

import {
  asHarnessProviderId,
  contextStatusHarnessSnapshot,
  type Disposer,
  type HostPath,
} from '../src/shared/index.ts'
import {
  plainShellProvider,
  type HarnessProvider,
  type HarnessTelemetryContext,
} from '../src/main/harness/harness-provider.ts'
import type {
  ExecStreamHandle,
  ProjectHost,
} from '../src/main/project-host/project-host.ts'
import type { SshHost } from '../src/main/project-host/ssh-host.ts'
import type { PtySupervisor } from '../src/main/pty/pty-supervisor.ts'

const OWNER_ID = 1
const PTY_MARKER = 'HVIR_REAL_HOST_PTY_OK'
const PROVIDER_MARKER = 'HVIR_REAL_HOST_PROVIDER_OBSERVER_OK'
const HTTP_STATUS = 'HTTP/1.1 204 No Content'
const LOOPBACK_SERVER = String.raw`
import socket

server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("127.0.0.1", 0))
server.listen(1)
server.settimeout(15)
print("PORT %d" % server.getsockname()[1], flush=True)
try:
    connection, _ = server.accept()
    connection.settimeout(5)
    connection.recv(4096)
    connection.sendall(b"HTTP/1.1 204 No Content\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    connection.close()
finally:
    server.close()
`.trim()

export interface BaseExerciseResources {
  providerObserverActive: boolean
  loopbackActive: boolean
  streamCount: number
}

export interface BaseExerciseContext {
  readonly resources: BaseExerciseResources
  readonly supervisor: PtySupervisor
  readonly capacityStreams: ExecStreamHandle[]
  loopbackServer?: ExecStreamHandle
  loopbackSocket?: Duplex
}

export async function verifyPtyAndProviderObservation(
  host: SshHost,
  projectRoot: HostPath,
  ctx: BaseExerciseContext,
  withTimeout: <T>(operation: Promise<T>) => Promise<T>,
): Promise<void> {
  const provider = acceptanceProvider(ctx.resources)
  const terminal = await withTimeout(
    ctx.supervisor.spawn({
      host,
      provider,
      cwd: projectRoot,
      workspaceRoot: projectRoot,
      ownerId: OWNER_ID,
      sessionId: randomUUID(),
      cols: 80,
      rows: 24,
    }),
  )
  let outputSuffix = ''
  let disposeAttachment: Disposer = () => undefined
  const output = new Promise<void>((resolve) => {
    disposeAttachment = ctx.supervisor.attach(
      terminal.id,
      OWNER_ID,
      {
        onData: (chunk) => {
          const combined = `${outputSuffix}${chunk}`
          if (combined.includes(PTY_MARKER)) resolve()
          outputSuffix = combined.slice(-(PTY_MARKER.length - 1))
        },
      },
      terminal.ownerGeneration,
    )
  })
  const telemetry = new Promise<void>((resolve) => {
    const previous = disposeAttachment
    const telemetryAttachment = ctx.supervisor.attach(
      terminal.id,
      OWNER_ID,
      {
        onTelemetry: (snapshot) => {
          if (
            snapshot?.source.providerId === provider.manifest.id &&
            snapshot.facets.session.status === 'available'
          ) {
            resolve()
          }
        },
      },
      terminal.ownerGeneration,
    )
    disposeAttachment = async () => {
      await previous()
      await telemetryAttachment()
    }
  })
  const exited = new Promise<void>((resolve, reject) => {
    const stop = ctx.supervisor.onExit((info, exit) => {
      if (info.id !== terminal.id) return
      void stop()
      if (exit.exitCode === 0) resolve()
      else reject(new Error('Remote PTY exited unsuccessfully'))
    })
  })
  void exited.catch(() => undefined)

  try {
    await withTimeout(telemetry)
    ctx.supervisor.resize(terminal.id, OWNER_ID, 96, 30, terminal.ownerGeneration)
    ctx.supervisor.write(
      terminal.id,
      OWNER_ID,
      `printf '${PTY_MARKER}\\n'; exit\n`,
      terminal.ownerGeneration,
    )
    await withTimeout(Promise.all([output, exited]))
    if (ctx.supervisor.get(terminal.id)) {
      throw new Error('Exited remote PTY remained supervised')
    }
  } finally {
    await disposeAttachment()
  }
}

export async function verifyLoopbackStream(
  host: SshHost,
  projectRoot: HostPath,
  ctx: BaseExerciseContext,
  withTimeout: <T>(operation: Promise<T>) => Promise<T>,
): Promise<void> {
  const server = host.execStream('python3', ['-u', '-c', LOOPBACK_SERVER], {
    cwd: projectRoot,
  })
  ctx.loopbackServer = server
  ctx.resources.loopbackActive = true
  ctx.resources.streamCount++
  let partial = ''
  let portReported = false
  const serverExit = new Promise<void>((resolve, reject) => {
    server.onError(() => reject(new Error('Remote loopback server failed')))
    server.onExit(({ code }) => {
      if (code === 0) resolve()
      else reject(new Error('Remote loopback server exited unsuccessfully'))
    })
  })
  void serverExit.catch(() => undefined)
  const port = await withTimeout(
    new Promise<number>((resolve, reject) => {
      server.onStdout((chunk) => {
        partial = `${partial}${chunk}`.slice(-128)
        const match = /(?:^|\n)PORT ([0-9]{1,5})(?:\r?\n|$)/.exec(partial)
        if (!match) return
        const value = Number(match[1])
        if (!Number.isInteger(value) || value < 1 || value > 65_535) {
          reject(new Error('Remote loopback server reported an invalid port'))
          return
        }
        portReported = true
        resolve(value)
      })
      server.onError(() => reject(new Error('Remote loopback server failed')))
      server.onExit(() => {
        if (!portReported) reject(new Error('Remote loopback server exited before ready'))
      })
    }),
  )
  const socket = await withTimeout(host.connectLoopback({ hostname: '127.0.0.1', port }))
  ctx.loopbackSocket = socket
  ctx.resources.streamCount++
  let response = ''
  const received = new Promise<void>((resolve, reject) => {
    socket.on('data', (chunk: Buffer) => {
      response = `${response}${chunk.toString('utf8')}`
      if (response.length > 2_048) {
        reject(new Error('Loopback response exceeded its acceptance bound'))
      }
    })
    socket.on('end', () => {
      if (response.includes(HTTP_STATUS)) resolve()
      else reject(new Error('Loopback response did not match the semantic contract'))
    })
    socket.on('error', () => reject(new Error('Loopback stream failed')))
  })
  socket.end('GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
  await withTimeout(Promise.all([received, serverExit]))
  socket.destroy()
  ctx.loopbackSocket = undefined
  ctx.loopbackServer = undefined
  ctx.resources.streamCount = Math.max(0, ctx.resources.streamCount - 2)
  ctx.resources.loopbackActive = false
}

export async function verifyTransportCapacity(
  host: SshHost,
  projectRoot: HostPath,
  ctx: BaseExerciseContext,
  withTimeout: <T>(operation: Promise<T>) => Promise<T>,
): Promise<void> {
  const exits: Promise<void>[] = []
  for (let index = 0; index < 7; index++) {
    const handle = host.execStream(
      'sh',
      ['-c', 'IFS= read -r _', `hvir-real-host-capacity-${index}`],
      { keepStdinOpen: true, cwd: projectRoot },
    )
    ctx.capacityStreams.push(handle)
    ctx.resources.streamCount++
    const exited = new Promise<void>((resolve, reject) => {
      handle.onError(() => reject(new Error('Capacity stream failed')))
      handle.onExit(({ code }) => {
        if (code === 0) resolve()
        else reject(new Error('Capacity stream exited unsuccessfully'))
      })
    })
    void exited.catch(() => undefined)
    exits.push(exited)
    await withTimeout(handle.write(''))
  }
  const diagnostics = host.transportDiagnostics().filter(({ role }) => role === 'control')
  if (
    diagnostics.length < 2 ||
    diagnostics.reduce((total, item) => total + item.channels, 0) < 7
  ) {
    throw new Error('Real SSH transport did not expose bounded pooled capacity')
  }
  await Promise.all(ctx.capacityStreams.map((handle) => handle.end('\n')))
  await withTimeout(Promise.all(exits))
  ctx.resources.streamCount = Math.max(
    0,
    ctx.resources.streamCount - ctx.capacityStreams.length,
  )
  ctx.capacityStreams.splice(0)
}

function acceptanceProvider(resources: BaseExerciseResources): HarnessProvider {
  const providerId = asHarnessProviderId('real-host-acceptance')
  return {
    ...plainShellProvider,
    manifest: {
      ...plainShellProvider.manifest,
      id: providerId,
      displayName: 'Real-host acceptance observer',
      default: false,
    },
    sessionIdentity: 'preassigned',
    telemetry: {
      observe: (host, context) => observeProviderStream(host, context, resources),
    },
  }
}

async function observeProviderStream(
  host: ProjectHost,
  context: HarnessTelemetryContext,
  resources: BaseExerciseResources,
): Promise<Disposer> {
  const handle = host.execStream(
    'sh',
    [
      '-c',
      `printf '${PROVIDER_MARKER}\\n'; cat >/dev/null`,
      'hvir-real-host-provider-observer',
    ],
    { keepStdinOpen: true, signal: context.signal, cwd: context.cwd },
  )
  resources.streamCount++
  resources.providerObserverActive = true
  let suffix = ''
  let settled = false
  let disposed = false
  const disposers: Disposer[] = []
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    resources.providerObserverActive = false
    resources.streamCount = Math.max(0, resources.streamCount - 1)
    for (const stop of disposers.splice(0)) void stop()
    void handle.end().catch(() => handle.dispose())
  }
  await new Promise<void>((resolve, reject) => {
    const fail = (): void => {
      if (settled) return
      settled = true
      dispose()
      reject(new Error('Provider observer stream did not become ready'))
    }
    disposers.push(
      handle.onStdout((chunk) => {
        if (settled) return
        const combined = `${suffix}${chunk}`
        if (combined.includes(PROVIDER_MARKER)) {
          settled = true
          context.emit(
            contextStatusHarnessSnapshot({
              providerId: asHarnessProviderId('real-host-acceptance'),
              provenance: 'Real-host SSH provider observation',
              sessionId: context.sessionId,
              context: { status: 'pending', reason: 'Observer stream available' },
            }),
          )
          resolve()
        }
        suffix = combined.slice(-(PROVIDER_MARKER.length - 1))
      }),
      handle.onStderr(() => undefined),
      handle.onError(fail),
      handle.onExit(fail),
    )
    context.signal.addEventListener('abort', dispose, { once: true })
    disposers.push(() => context.signal.removeEventListener('abort', dispose))
  })
  return dispose
}
