import { vi } from 'vitest'
import type { NativeTerminalEffectPolicy } from '../../src/main/terminal/native-terminal-effect-policy'
import { NativeTerminalSessions } from '../../src/main/terminal/native-terminal-sessions'
import { hostPath, LOCAL_HOST_ID } from '../../src/shared/host-path'
import { completeNativeTerminalFeed, nativeTerminalStatus } from './native-terminal-host'

export function nativeTerminalSessionsFixture(effectPolicy?: NativeTerminalEffectPolicy) {
  const reservation = {
    sessionId: 'session',
    instanceId: 'instance',
    ownerId: 1,
    ownerGeneration: 1,
    workspaceRoot: hostPath(LOCAL_HOST_ID, '/project'),
  }
  const initial = nativeTerminalStatus()
  const status = {
    ...initial,
    geometry: { ...initial.geometry, width: 640, height: 400, columns: 80, rows: 25 },
  }
  const host = {
    prepare: vi.fn(() => Promise.resolve('handle')),
    appearanceProducer: vi.fn(() => Promise.resolve(status)),
    inspectProducer: vi.fn(() => Promise.resolve(status)),
    resizeProducer: vi.fn(
      (
        _handle: string,
        _instance: string,
        serial: number,
        width: number,
        height: number,
        backingScale: number,
      ) =>
        Promise.resolve({
          ...status,
          geometry: { ...status.geometry, serial, width, height, backingScale },
        }),
    ),
    feed: vi.fn(completeNativeTerminalFeed),
    drainEffectsProducer: vi.fn<
      () => Promise<
        import('../../src/shared/native-terminal-effects').NativeTerminalEffectBatch
      >
    >(() => Promise.resolve({ effects: [], droppedEffects: 0, semanticGeneration: 0 })),
    drainReplies: vi.fn(() => Promise.resolve(new Uint8Array())),
    end: vi.fn(() => Promise.resolve()),
  }
  const current = vi.fn(() => true)
  const sessions = new NativeTerminalSessions(host, current, undefined, effectPolicy)
  const signal = new AbortController()
  const writer = {
    live: true,
    parsed: vi.fn<(bytes: number) => void>(),
    repliesDispatched: vi.fn<(bytes: number) => void>(),
    writeReply: vi.fn((_bytes: Uint8Array) => Promise.resolve()),
    writeControl: vi.fn((_bytes: Uint8Array) => Promise.resolve()),
  }
  const prepare = () =>
    sessions.prepare(reservation, signal.signal, {
      width: 640,
      height: 400,
      backingScale: 1,
    })
  return { reservation, host, sessions, signal, writer, prepare, current }
}
