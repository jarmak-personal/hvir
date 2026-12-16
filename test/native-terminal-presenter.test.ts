import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  NativeTerminalAdmissionError,
  type NativeTerminalStatus,
} from '../src/shared/native-terminal'
import {
  NativeTerminalGpuImportUnavailable,
  NativeTerminalImportQuarantined,
} from '../src/main/terminal/native-terminal-import'
import {
  nativeTerminalPresenterFixture as fixture,
  deferred,
} from './fixtures/native-terminal-presenter'
afterEach(() => vi.useRealTimers())
describe('main native presentation attachment', () => {
  it('publishes actual backing geometry only after acknowledgement, including equal-size changes', async () => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target)
    expect(f.target.publishGrant).not.toHaveBeenCalled()
    const first = await f.owner.update(id, {
      width: 64,
      height: 32,
      backingScale: 2,
      visible: true,
    })
    expect(first).toMatchObject({
      width: 128,
      height: 64,
      backingScale: 2,
      geometrySerial: 2,
      nativeEpoch: f.live.epoch,
    })
    const second = await f.owner.update(id, {
      width: 64,
      height: 32,
      backingScale: 2,
      visible: true,
    })
    expect(second!.geometrySerial).toBe(3)
    expect(f.host.resize.mock.calls[0]!.slice(4)).toEqual([2, 128, 64, 2])
  })
  it('rejects invalid layout before revoking current authority or native admission', async () => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    const grants = f.target.publishGrant.mock.calls.length
    expect(() =>
      f.owner.update(id, { width: 0, height: 32, backingScale: 1, visible: true }),
    ).toThrow('geometry-invalid')
    expect(f.host.resize).toHaveBeenCalledTimes(1)
    expect(f.target.publishGrant).toHaveBeenCalledTimes(grants)
  })
  it('accepts parser wakeups only for the visible attachment and current instance', async () => {
    const f = fixture()
    const id = await f.owner.attach('state', f.session, f.target)
    f.owner.outputParsed('state', f.session.instanceId, 1)
    await Promise.resolve()
    expect(f.host.takeFrame).not.toHaveBeenCalled()

    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    f.owner.outputParsed('foreign-state', f.session.instanceId, 1)
    f.owner.outputParsed('state', 'foreign-instance', 1)
    await Promise.resolve()
    expect(f.host.takeFrame).not.toHaveBeenCalled()

    f.owner.outputParsed('state', f.session.instanceId, 1)
    const hidden = f.owner.update(id, {
      width: 64,
      height: 32,
      backingScale: 1,
      visible: false,
    })
    await hidden
    expect(f.host.takeFrame).not.toHaveBeenCalled()
  })

  it('coalesces newer output behind the active frame and keeps the physical release fence', async () => {
    const f = fixture()
    const id = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    f.owner.outputParsed('state', f.session.instanceId, 1)
    f.owner.outputParsed('state', f.session.instanceId, 1)
    await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalledOnce())
    const active = f.owner.demand(id)

    f.owner.outputParsed('state', f.session.instanceId, 2)
    f.owner.outputParsed('state', f.session.instanceId, 3)
    expect(f.host.takeFrame).toHaveBeenCalledOnce()
    const nextSource = deferred<undefined>()
    f.host.takeFrame.mockImplementationOnce(() => nextSource.promise)
    f.consumed.resolve()
    await active
    await vi.waitFor(() => expect(f.host.takeFrame).toHaveBeenCalledTimes(2))
    const followup = f.owner.demand(id)
    nextSource.resolve(undefined)
    await followup
    expect(f.host.takeFrame).toHaveBeenCalledTimes(2)
  })
  it('coalesces notifications for the next producer frame until the old consumer releases', async () => {
    const f = fixture()
    const id = await f.owner.attach('state', f.session, f.target)
    f.owner.producerFrameReady()
    expect(f.host.takeFrame).not.toHaveBeenCalled()
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    f.owner.producerFrameReady()
    const active = f.owner.demand(id)
    await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalledOnce())
    f.owner.producerFrameReady()
    f.owner.producerFrameReady()
    const next = deferred<undefined>()
    f.host.takeFrame.mockImplementationOnce(() => next.promise)
    expect(f.host.takeFrame).toHaveBeenCalledOnce()
    f.consumed.resolve()
    await active
    await vi.waitFor(() => expect(f.host.takeFrame).toHaveBeenCalledTimes(2))
    const pending = f.owner.demand(id)
    next.resolve(undefined)
    await pending
    expect(f.host.takeFrame).toHaveBeenCalledTimes(2)
  })
  it('holds one source lease through slow physical consumption and coalesces demands', async () => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    const first = f.owner.demand(id),
      second = f.owner.demand(id)
    expect(first).toBe(second)
    await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalledOnce())
    expect(f.host.takeFrame).toHaveBeenCalledOnce()
    expect(f.sources[0]!.copyPixels).not.toHaveBeenCalled()
    f.consumed.resolve()
    await first
    expect(f.sources[0]!.release).not.toHaveBeenCalled() // Importer owns physical release.
    expect(f.target.publishStatus).toHaveBeenLastCalledWith({
      viewId: id,
      mode: 'native-gpu',
    })
  })
  it('hides promptly while a successful GPU consumer retains its immutable lease', async () => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target)
    const first = await f.owner.update(id, {
      width: 64,
      height: 32,
      backingScale: 1,
      visible: true,
    })
    const active = f.owner.demand(id)
    await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalled())
    const hidden = f.owner.update(id, {
      width: 64,
      height: 32,
      backingScale: 1,
      visible: false,
    })
    expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined)
    await f.owner.demand(id)
    expect(f.host.takeFrame).toHaveBeenCalledOnce()
    await expect(hidden).resolves.toBeUndefined()
    expect(f.host.setVisible).toHaveBeenLastCalledWith('state', 1, 1, 1, false)
    expect(f.sources[0]!.release).not.toHaveBeenCalled()
    expect(f.host.setVisible.mock.calls.at(-1)?.at(-1)).toBe(false)
    f.consumed.resolve()
    await active
    await f.owner.demand(id)
    expect(f.host.takeFrame).toHaveBeenCalledOnce()
    const revealed = await f.owner.update(id, {
      width: 64,
      height: 32,
      backingScale: 1,
      visible: true,
    })
    expect(revealed!.geometrySerial).toBeGreaterThan(first!.geometrySerial)
  })
  it('copies only the safely retained GPU-unavailable source and paces compatibility requests', async () => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    f.imports.acquire.mockRejectedValue(
      new NativeTerminalGpuImportUnavailable(new Error('GPU unavailable')),
    )
    await f.owner.demand(id)
    expect(f.sources[0]!.copyPixels).toHaveBeenCalledOnce()
    expect(f.sources[0]!.release).toHaveBeenCalledOnce()
    expect(f.target.sendPixels.mock.calls[0]![0]).toMatchObject({
      nativeTerminal: { viewId: id, geometrySerial: 2 },
      stride: 256,
      origin: 1,
      premultiplied: false,
    })
    expect(f.owner.isInputCurrent(id)).toBe(true)
    expect(f.target.publishStatus).toHaveBeenLastCalledWith({
      viewId: id,
      mode: 'native-pixels',
      reason: 'import-unavailable',
    })
    await f.owner.demand(id)
    expect(f.host.takeFrame).toHaveBeenCalledOnce()
  })
  it('retains copied source ownership until the bounded receiver upload acknowledgement', async () => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target),
      uploaded = deferred<void>()
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    f.imports.acquire.mockRejectedValue(
      new NativeTerminalGpuImportUnavailable(new Error('GPU unavailable')),
    )
    f.target.sendPixels.mockReturnValue(uploaded.promise)
    const pending = f.owner.demand(id)
    await vi.waitFor(() => expect(f.target.sendPixels).toHaveBeenCalled())
    expect(f.sources[0]!.release).not.toHaveBeenCalled()
    uploaded.resolve()
    await pending
    expect(f.sources[0]!.release).toHaveBeenCalledOnce()
  })
  it('never copies pixels or reuses a quarantined source after an indeterminate send failure', async () => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    f.imported.send.mockRejectedValue(
      new NativeTerminalImportQuarantined(new Error('send timeout')),
    )
    await expect(f.owner.demand(id)).rejects.toThrow('send timeout')
    expect(f.host.setVisible.mock.calls.at(-1)?.at(-1)).toBe(false)
    expect(f.sources[0]!.copyPixels).not.toHaveBeenCalled()
    expect(f.sources[0]!.release).not.toHaveBeenCalled()
    await expect(f.owner.demand(id)).resolves.toBe(false)
    expect(f.host.takeFrame).toHaveBeenCalledOnce()
    f.consumed.resolve()
    await f.owner.detach(id)
    const replacement = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(replacement, {
      width: 64,
      height: 32,
      backingScale: 1,
      visible: true,
    })
    expect(f.host.setVisible.mock.calls.at(-1)?.at(-1)).toBe(false)
    await expect(f.owner.demand(replacement)).resolves.toBe(false)
    expect(f.target.publishStatus.mock.calls.at(-1)?.[0]).toMatchObject({
      mode: 'unavailable',
    })
    await f.owner.detach(replacement)
  })
  it('rejects stale native geometry before GPU import or compatibility copy', async () => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    const frame = f.source()
    frame.metadata.geometrySerial--
    f.host.takeFrame.mockResolvedValue(frame)
    await expect(f.owner.demand(id)).rejects.toThrow('frame-stale')
    expect(f.imports.acquire).not.toHaveBeenCalled()
    expect(frame.copyPixels).not.toHaveBeenCalled()
    expect(frame.release).toHaveBeenCalledOnce()
  })
  it('revokes old attachment before reparenting without ending the retained parser', async () => {
    const f = fixture(),
      old = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(old, { width: 64, height: 32, backingScale: 1, visible: true })
    const current = await f.owner.attach('state', f.session, f.target)
    expect(current).not.toBe(old)
    expect(f.host.detach).toHaveBeenCalledOnce()
    expect(() => f.owner.demand(old)).toThrow('view-stale')
    await f.owner.update(current, {
      width: 64,
      height: 32,
      backingScale: 1,
      visible: true,
    })
    expect(f.target.publishGrant.mock.calls.at(-1)![0]).toMatchObject({
      viewId: current,
      attachment: 2,
    })
  })
  it('rejects stale target and native generations before any frame demand', async () => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    f.live.epoch = '22222222-2222-4222-8222-222222222222'
    expect(() => f.owner.demand(id)).toThrow('view-stale')
    expect(f.host.takeFrame).not.toHaveBeenCalled()
  })
})

it('coalesces a resize burst to one active and one latest geometry request', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target),
    ack = deferred<NativeTerminalStatus>()
  f.host.resize.mockReturnValueOnce(ack.promise)
  const first = f.owner.update(id, {
    width: 64,
    height: 32,
    backingScale: 1,
    visible: true,
  })
  let latest = first
  for (let i = 0; i < 25; i++)
    latest = f.owner.update(id, {
      width: 80 + i,
      height: 32,
      backingScale: 1,
      visible: true,
    })
  expect(first).toBe(latest)
  expect(f.host.resize).toHaveBeenCalledTimes(1)
  ack.resolve({ ...f.status(), geometry: { ...f.status().geometry, serial: 2 } })
  const grant = await latest
  expect(f.host.resize).toHaveBeenCalledTimes(2)
  expect(grant).toMatchObject({ geometrySerial: 27, width: 104, height: 32 })
})
it('replaces attachment authority while the previous successful consumer retains its physical lease', async () => {
  const f = fixture(),
    old = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(old, { width: 64, height: 32, backingScale: 1, visible: true })
  const demand = f.owner.demand(old)
  await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalled())
  const fresh = await f.owner.attach('state', f.session, f.target)
  expect(f.host.attach).toHaveBeenCalledTimes(2)
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined)
  await f.owner.update(fresh, { width: 64, height: 32, backingScale: 1, visible: true })
  f.host.takeFrame.mockRejectedValueOnce(new Error('native-frame-bound'))
  await expect(f.owner.demand(fresh)).resolves.toBe(false)
  expect(f.sources[0]!.release).not.toHaveBeenCalled()
  f.consumed.resolve()
  await demand
  await expect(f.owner.demand(fresh)).resolves.toBe(true)
})

it('reports no completed frame for an unready native producer without readback', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  f.host.takeFrame.mockResolvedValue(undefined)
  await expect(f.owner.demand(id)).resolves.toBe(false)
  expect(f.imports.acquire).not.toHaveBeenCalled()
  expect(f.target.sendPixels).not.toHaveBeenCalled()
})
it('keeps an unknown importer failure unavailable without retiring or releasing its parser source', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  f.imports.acquire.mockRejectedValue(
    new NativeTerminalImportQuarantined(new Error('unknown import ownership')),
  )
  await expect(f.owner.demand(id)).rejects.toThrow('unknown import ownership')
  expect(f.sources[0]!.release).not.toHaveBeenCalled()
  expect(f.sources[0]!.copyPixels).not.toHaveBeenCalled()
  await expect(f.owner.demand(id)).resolves.toBe(false)
  expect(f.host.takeFrame).toHaveBeenCalledOnce()
})

it('keeps an uncertain prepared handle unavailable across a new attachment', async () => {
  const f = fixture(),
    old = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(old, { width: 64, height: 32, backingScale: 1, visible: true })
  f.imports.acquire.mockRejectedValue(
    new NativeTerminalImportQuarantined(new Error('unknown import')),
  )
  await expect(f.owner.demand(old)).rejects.toThrow('unknown import')
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined)
  const fresh = await f.owner.attach('state', f.session, f.target)
  await expect(
    f.owner.update(fresh, { width: 64, height: 32, backingScale: 1, visible: true }),
  ).resolves.toBeUndefined()
  await expect(f.owner.demand(fresh)).resolves.toBe(false)
  expect(f.host.takeFrame).toHaveBeenCalledOnce()
  expect(f.target.publishStatus).toHaveBeenLastCalledWith({
    viewId: fresh,
    mode: 'unavailable',
    reason: 'import-unavailable',
  })
})
it('publishes the actual acknowledged fractional backing scale rather than an echo', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  f.host.resize.mockResolvedValueOnce({
    ...f.status(),
    geometry: {
      ...f.status().geometry,
      serial: 2,
      width: 83,
      height: 42,
      backingScale: Math.fround(1.3),
    },
  })
  const grant = await f.owner.update(id, {
    width: 64,
    height: 32,
    backingScale: 1.3,
    visible: true,
  })
  expect(grant!.backingScale).toBe(Math.fround(1.3))
  expect(grant).toMatchObject({ width: 83, height: 42, geometrySerial: 2 })
})

it('hides exact native attachment before detach despite a destroyed receiver notification', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target),
    hidden = deferred<void>()
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  f.target.publishGrant.mockImplementationOnce(() => {
    throw new Error('receiver destroyed')
  })
  f.host.setVisible.mockReturnValueOnce(hidden.promise)
  const closing = f.owner.detach(id)
  expect(f.host.setVisible).toHaveBeenLastCalledWith('state', 1, 1, 1, false)
  expect(f.host.detach).not.toHaveBeenCalled()
  hidden.resolve()
  await closing
  expect(f.host.detach).toHaveBeenCalledWith('state', 1, 1, 1)
})
it('waits an old pending hide before renewing and showing a replacement attachment', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target),
    hidden = deferred<void>()
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  f.host.setVisible.mockReturnValueOnce(hidden.promise)
  const closing = f.owner.detach(id),
    replacing = f.owner.attach('state', f.session, f.target)
  await Promise.resolve()
  expect(f.host.attach).toHaveBeenCalledTimes(1)
  hidden.resolve()
  await closing
  const fresh = await replacing
  await f.owner.update(fresh, { width: 64, height: 32, backingScale: 1, visible: true })
  expect(f.host.setVisible.mock.calls.map((call) => call.slice(3))).toEqual([
    [1, false],
    [1, true],
    [1, false],
    [2, false],
    [2, true],
  ])
})
it('copies compatibility pixels from valid large backing geometry', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 3000, height: 2000, backingScale: 1, visible: true })
  f.imports.acquire.mockRejectedValue(
    new NativeTerminalGpuImportUnavailable(new Error('GPU unavailable')),
  )
  await expect(f.owner.demand(id)).resolves.toBe(true)
  expect(f.sources[0]!.copyPixels).toHaveBeenCalledOnce()
  expect(f.sources[0]!.release).toHaveBeenCalledOnce()
  expect(f.target.sendPixels.mock.calls[0]![0].bytes.byteLength).toBe(24000000)
  expect(f.target.sendPixels.mock.calls[0]![0].stride).toBe(12000)
})

it('reserves upload capacity before copying and retries without poisoning the view', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  f.imports.acquire.mockRejectedValue(
    new NativeTerminalGpuImportUnavailable(new Error('GPU unavailable')),
  )
  f.target.reservePixels.mockImplementationOnce(() => {
    throw new NativeTerminalAdmissionError('native-pixel-upload-bound')
  })
  await expect(f.owner.demand(id)).resolves.toBe(false)
  expect(f.sources[0]!.copyPixels).not.toHaveBeenCalled()
  expect(f.sources[0]!.release).toHaveBeenCalledOnce()
  expect(f.target.publishStatus).not.toHaveBeenCalledWith(
    expect.objectContaining({ mode: 'unavailable' }),
  )
  await expect(f.owner.demand(id)).resolves.toBe(true)
  expect(f.target.reservePixels.mock.invocationCallOrder[1]!).toBeLessThan(
    f.sources[1]!.copyPixels.mock.invocationCallOrder[0]!,
  )
  expect(f.cancelPixels).toHaveBeenCalledOnce()
})

it.each([true, false])(
  'supersedes pending acquisition without blocking visible=%s geometry',
  async (visible) => {
    const f = fixture(),
      id = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    const oldFrame = f.source(),
      pending = deferred<ReturnType<typeof f.source> | undefined>()
    f.host.takeFrame.mockReturnValueOnce(pending.promise)
    const stale = f.owner.demand(id)
    const geometry = f.owner.update(id, {
      width: 96,
      height: 48,
      backingScale: 1,
      visible,
    })
    const grant = await geometry
    expect(f.host.resize).toHaveBeenCalledTimes(2)
    if (visible) expect(grant).toMatchObject({ width: 96, height: 48, geometrySerial: 3 })
    else expect(grant).toBeUndefined()
    pending.resolve(oldFrame)
    await expect(stale).resolves.toBe(false)
    expect(oldFrame.release).toHaveBeenCalledOnce()
    expect(f.imports.acquire).not.toHaveBeenCalled()
    expect(f.target.publishStatus).not.toHaveBeenCalled()
    if (visible) {
      f.consumed.resolve()
      await expect(f.owner.demand(id)).resolves.toBe(true)
      expect(f.host.takeFrame).toHaveBeenCalledTimes(2)
    }
  },
)
it('treats Host-cleaned stale acquisition as supersession but preserves a genuine native error', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  const pending = deferred<ReturnType<typeof f.source> | undefined>()
  f.host.takeFrame.mockReturnValueOnce(pending.promise)
  const stale = f.owner.demand(id)
  await f.owner.update(id, { width: 96, height: 48, backingScale: 1, visible: true })
  pending.reject(new Error('native-frame-stale'))
  await expect(stale).resolves.toBe(false)
  const failure = deferred<ReturnType<typeof f.source> | undefined>()
  f.host.takeFrame.mockReturnValueOnce(failure.promise)
  const failed = f.owner.demand(id)
  await f.owner.update(id, { width: 128, height: 64, backingScale: 1, visible: true })
  failure.reject(new Error('native-renderer-operation-failed'))
  await expect(failed).rejects.toThrow('native-renderer-operation-failed')
})
it('acknowledges newer geometry before a prior successful consumer physically releases', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  const old = f.owner.demand(id)
  await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalled())
  const grant = await f.owner.update(id, {
    width: 96,
    height: 48,
    backingScale: 2,
    visible: true,
  })
  expect(grant).toMatchObject({
    width: 192,
    height: 96,
    geometrySerial: 3,
    backingScale: 2,
  })
  expect(f.sources[0]!.release).not.toHaveBeenCalled()
  expect(f.imported.release).toHaveBeenCalledOnce()
  f.consumed.resolve()
  await old
  await expect(f.owner.demand(id)).resolves.toBe(true)
})

it('occludes an ungranted attachment before returning it to its main owner', async () => {
  const f = fixture()
  const id = await f.owner.attach('state', f.session, f.target)
  expect(f.host.setVisible).toHaveBeenCalledExactlyOnceWith('state', 1, 1, 1, false)
  expect(f.target.publishGrant).not.toHaveBeenCalled()
  await expect(f.owner.demand(id)).resolves.toBe(false)
  expect(f.host.takeFrame).not.toHaveBeenCalled()
})

it('revokes a healthy view and stops polling on native presentation failure while busy remains no-frame', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  f.host.takeFrame.mockResolvedValueOnce(undefined)
  await expect(f.owner.demand(id)).resolves.toBe(false)
  expect(f.target.publishStatus).not.toHaveBeenCalled()
  f.host.takeFrame.mockRejectedValueOnce(new Error('native-presentation-unavailable'))
  await expect(f.owner.demand(id)).rejects.toThrow('native-presentation-unavailable')
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined)
  expect(f.target.publishStatus).toHaveBeenLastCalledWith({
    viewId: id,
    mode: 'unavailable',
    reason: 'native-lost',
  })
  await expect(f.owner.demand(id)).resolves.toBe(false)
  expect(f.host.takeFrame).toHaveBeenCalledTimes(2)
  expect(f.imports.acquire).not.toHaveBeenCalled()
  expect(f.target.sendPixels).not.toHaveBeenCalled()
})

it('propagates a late old-view quarantine to the current replacement of the same native epoch', async () => {
  const f = fixture(),
    old = await f.owner.attach('state', f.session, f.target),
    send = deferred<void>()
  await f.owner.update(old, { width: 64, height: 32, backingScale: 1, visible: true })
  f.imported.send.mockReturnValue(send.promise)
  const prior = f.owner.demand(old)
  await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalled())
  await f.owner.detach(old)
  const fresh = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(fresh, { width: 96, height: 48, backingScale: 1, visible: true })
  send.reject(new NativeTerminalImportQuarantined(new Error('late old send')))
  await expect(prior).resolves.toBe(false)
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined)
  expect(f.target.publishStatus).toHaveBeenLastCalledWith({
    viewId: fresh,
    mode: 'unavailable',
    reason: 'import-unavailable',
  })
  expect(f.host.setVisible).toHaveBeenLastCalledWith('state', 1, 1, 2, false)
  await expect(f.owner.demand(fresh)).resolves.toBe(false)
  await expect(
    f.owner.update(fresh, { width: 96, height: 48, backingScale: 1, visible: true }),
  ).resolves.toBeUndefined()
  expect(f.host.setVisible).toHaveBeenLastCalledWith('state', 1, 1, 2, false)
  expect(f.host.takeFrame).toHaveBeenCalledOnce()
  expect(f.sources[0]!.release).not.toHaveBeenCalled()
})
it('does not carry an old quarantine into a replacement native epoch', async () => {
  const f = fixture(),
    old = await f.owner.attach('state', f.session, f.target),
    send = deferred<void>()
  await f.owner.update(old, { width: 64, height: 32, backingScale: 1, visible: true })
  f.imported.send.mockReturnValueOnce(send.promise)
  const prior = f.owner.demand(old)
  await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalled())
  await f.owner.detach(old)
  f.live.epoch = '22222222-2222-4222-8222-222222222222'
  const fresh = await f.owner.attach('state', f.session, f.target)
  const grant = await f.owner.update(fresh, {
    width: 96,
    height: 48,
    backingScale: 1,
    visible: true,
  })
  const notifications = f.target.publishStatus.mock.calls.length
  send.reject(new NativeTerminalImportQuarantined(new Error('old generation')))
  await prior
  expect(f.target.publishStatus).toHaveBeenCalledTimes(notifications)
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(grant)
  f.consumed.resolve()
  await expect(f.owner.demand(fresh)).resolves.toBe(true)
})
it('rechecks an already updating replacement before it can show after late quarantine', async () => {
  const f = fixture(),
    old = await f.owner.attach('state', f.session, f.target),
    send = deferred<void>(),
    geometry = deferred<NativeTerminalStatus>()
  await f.owner.update(old, { width: 64, height: 32, backingScale: 1, visible: true })
  f.imported.send.mockReturnValue(send.promise)
  const prior = f.owner.demand(old)
  await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalled())
  await f.owner.detach(old)
  const fresh = await f.owner.attach('state', f.session, f.target)
  f.host.resize.mockReturnValueOnce(geometry.promise)
  const updating = f.owner.update(fresh, {
    width: 96,
    height: 48,
    backingScale: 1,
    visible: true,
  })
  send.reject(new NativeTerminalImportQuarantined(new Error('late old send')))
  await prior
  geometry.resolve({
    ...f.status(),
    geometry: { ...f.status().geometry, serial: 3, width: 96, height: 48 },
  })
  await expect(updating).resolves.toBeUndefined()
  expect(
    f.host.setVisible.mock.calls
      .filter((call) => call[3] === 2)
      .every((call) => call[4] === false),
  ).toBe(true)
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined)
})
it('handles exact current receiver loss promptly without requiring frame demand', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  const grant = (await f.owner.update(id, {
    width: 64,
    height: 32,
    backingScale: 1,
    visible: true,
  }))!
  f.live.current = false
  f.unavailableCallbacks[0]!(grant)
  await vi.waitFor(() =>
    expect(f.host.setVisible).toHaveBeenLastCalledWith('state', 1, 1, 1, false),
  )
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined)
  expect(f.target.publishStatus).toHaveBeenLastCalledWith({
    viewId: id,
    mode: 'unavailable',
    reason: 'renderer-lost',
  })
  expect(f.host.takeFrame).not.toHaveBeenCalled()
  await expect(f.owner.demand(id)).resolves.toBe(false)
})
it('ignores stale grant loss and unbinds a detached view callback', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  const old = (await f.owner.update(id, {
    width: 64,
    height: 32,
    backingScale: 1,
    visible: true,
  }))!
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  const calls = f.target.publishStatus.mock.calls.length
  f.unavailableCallbacks[0]!(old)
  expect(f.target.publishStatus).toHaveBeenCalledTimes(calls)
  await f.owner.detach(id)
  expect(f.unbindUnavailable).toHaveBeenCalledOnce()
  f.unavailableCallbacks[0]!(old)
  expect(f.target.publishStatus).toHaveBeenCalledTimes(calls)
})
it('does not let failed loss notifications prevent native occlusion cleanup', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  const grant = (await f.owner.update(id, {
    width: 64,
    height: 32,
    backingScale: 1,
    visible: true,
  }))!
  f.target.publishGrant.mockImplementationOnce(() => {
    throw new Error('renderer gone')
  })
  f.target.publishStatus.mockImplementationOnce(() => {
    throw new Error('renderer gone')
  })
  f.live.current = false
  expect(() => f.unavailableCallbacks[0]!(grant)).not.toThrow()
  await vi.waitFor(() =>
    expect(f.host.setVisible).toHaveBeenLastCalledWith('state', 1, 1, 1, false),
  )
})

it('retains only a visible refit resource identity while rejecting old input authority until acknowledgement', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  const ack = deferred<NativeTerminalStatus>()
  f.host.resize.mockReturnValueOnce(ack.promise)
  const pending = f.owner.update(id, {
    width: 64,
    height: 32,
    backingScale: 1,
    visible: true,
  })
  expect(f.owner.isInputCurrent(id)).toBe(false)
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined, {
    attachment: 1,
    nativeEpoch: f.live.epoch,
  })
  ack.resolve({ ...f.status(), geometry: { ...f.status().geometry, serial: 3 } })
  await expect(pending).resolves.toMatchObject({ geometrySerial: 3 })
  expect(f.owner.isInputCurrent(id)).toBe(true)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: false })
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined)
  await f.owner.detach(id)
})
it('strongly revokes and occludes a rejected visible refit without issuing a replacement grant', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  const before = f.target.publishGrant.mock.calls.length
  const failure = new Error('resize refused')
  f.host.resize.mockRejectedValueOnce(failure)
  await expect(
    f.owner.update(id, { width: 96, height: 48, backingScale: 1, visible: true }),
  ).rejects.toBe(failure)
  expect(f.target.publishGrant.mock.calls.slice(before)).toEqual([
    [undefined, { attachment: 1, nativeEpoch: f.live.epoch }],
    [undefined],
  ])
  expect(f.host.setVisible).toHaveBeenLastCalledWith('state', 1, 1, 1, false)
  expect(f.owner.isInputCurrent(id)).toBe(false)
  expect(f.target.publishStatus).toHaveBeenLastCalledWith(
    expect.objectContaining({ mode: 'unavailable', reason: 'geometry-failed' }),
  )
  await f.owner.detach(id)
})

it('strongly revokes and occludes if publishing a refit hint throws before native resize admission', async () => {
  const f = fixture(),
    id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  f.host.resize.mockClear()
  const failure = new Error('hint delivery failed')
  f.target.publishGrant.mockImplementationOnce(() => {
    throw failure
  })
  await expect(
    f.owner.update(id, { width: 96, height: 48, backingScale: 1, visible: true }),
  ).rejects.toBe(failure)
  expect(f.target.publishGrant).toHaveBeenLastCalledWith(undefined)
  expect(f.host.resize).not.toHaveBeenCalled()
  expect(f.host.setVisible).toHaveBeenLastCalledWith('state', 1, 1, 1, false)
  expect(f.owner.isInputCurrent(id)).toBe(false)
  await f.owner.detach(id)
})

it('joins the old active task, retires its exact fault and draws before renewing input', async () => {
  const f = fixture(),
    retirement = deferred<boolean>()
  const retire = vi.fn(() => retirement.promise)
  const fault = new NativeTerminalImportQuarantined(new Error('send timeout'), retire)
  const id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  f.imports.acquire.mockRejectedValueOnce(fault)
  await expect(f.owner.demand(id)).rejects.toBe(fault)
  await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce())
  expect(f.owner.isInputCurrent(id)).toBe(false)
  retirement.resolve(true)
  await vi.waitFor(() => expect(f.imported.send).toHaveBeenCalledOnce())
  expect(f.owner.isInputCurrent(id)).toBe(false)
  f.consumed.resolve()
  await vi.waitFor(() => expect(f.owner.isInputCurrent(id)).toBe(true))
  expect(f.target.publishStatus).toHaveBeenLastCalledWith({
    viewId: id,
    mode: 'native-gpu',
  })
  expect(f.sources.every((source) => !source.copyPixels.mock.calls.length)).toBe(true)
})

it.each(['hidden', 'detached', 'new-epoch'] as const)(
  'does not resurrect %s presentation after retirement',
  async (change) => {
    const f = fixture(),
      retirement = deferred<boolean>()
    const fault = new NativeTerminalImportQuarantined(
      new Error('send timeout'),
      () => retirement.promise,
    )
    const id = await f.owner.attach('state', f.session, f.target)
    await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
    f.imports.acquire.mockRejectedValueOnce(fault)
    await expect(f.owner.demand(id)).rejects.toBe(fault)
    if (change === 'hidden')
      await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: false })
    if (change === 'detached') await f.owner.detach(id)
    if (change === 'new-epoch') f.live.epoch = '22222222-2222-4222-8222-222222222222'
    const resizes = f.host.resize.mock.calls.length
    retirement.resolve(true)
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
    expect(f.host.resize).toHaveBeenCalledTimes(resizes)
    expect(f.host.takeFrame).toHaveBeenCalledOnce()
    if (change === 'hidden') {
      await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
      f.consumed.resolve()
      await f.owner.demand(id)
      expect(f.owner.isInputCurrent(id)).toBe(true)
    }
  },
)

it('keeps a newer quarantine blocked when an older retirement completes', async () => {
  const f = fixture(),
    firstSend = deferred<typeof f.imported>(),
    secondSend = deferred<typeof f.imported>()
  const firstRetire = deferred<boolean>(),
    secondRetire = deferred<boolean>()
  const firstFault = new NativeTerminalImportQuarantined(
    new Error('old send'),
    () => firstRetire.promise,
  )
  const secondFault = new NativeTerminalImportQuarantined(
    new Error('new send'),
    () => secondRetire.promise,
  )
  f.imports.acquire
    .mockReturnValueOnce(firstSend.promise)
    .mockReturnValueOnce(secondSend.promise)
  const old = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(old, { width: 64, height: 32, backingScale: 1, visible: true })
  const first = f.owner.demand(old)
  await vi.waitFor(() => expect(f.imports.acquire).toHaveBeenCalledOnce())
  const current = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(current, { width: 64, height: 32, backingScale: 1, visible: true })
  const second = f.owner.demand(current)
  await vi.waitFor(() => expect(f.imports.acquire).toHaveBeenCalledTimes(2))
  firstSend.reject(firstFault)
  await first
  secondSend.reject(secondFault)
  await expect(second).rejects.toBe(secondFault)
  firstRetire.resolve(true)
  await new Promise<void>((resolve) => setTimeout(resolve, 25))
  expect(f.owner.isInputCurrent(current)).toBe(false)
  expect(f.host.takeFrame).toHaveBeenCalledTimes(2)
  f.consumed.resolve()
  secondRetire.resolve(true)
  await vi.waitFor(() => expect(f.owner.isInputCurrent(current)).toBe(true))
  expect(f.host.takeFrame).toHaveBeenCalledTimes(3)
})

it('retains unavailable presentation on an unknown writer fence', async () => {
  const f = fixture(),
    retirement = deferred<boolean>()
  const fault = new NativeTerminalImportQuarantined(
    new Error('send timeout'),
    () => retirement.promise,
  )
  const id = await f.owner.attach('state', f.session, f.target)
  await f.owner.update(id, { width: 64, height: 32, backingScale: 1, visible: true })
  f.imports.acquire.mockRejectedValueOnce(fault)
  await expect(f.owner.demand(id)).rejects.toBe(fault)
  retirement.reject(new Error('retirement unknown'))
  await new Promise<void>((resolve) => setTimeout(resolve, 25))
  expect(f.owner.isInputCurrent(id)).toBe(false)
  await expect(f.owner.demand(id)).resolves.toBe(false)
  expect(f.host.takeFrame).toHaveBeenCalledOnce()
})
